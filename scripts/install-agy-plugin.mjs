#!/usr/bin/env node
import { access, copyFile, cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const HELP = `Usage: node scripts/install-agy-plugin.mjs [options]

Options:
  --target <dir>         Target AGY plugin directory (default: ~/.gemini/config/plugins/ssh-mcp-server)
  --node <path>          Node.js executable for mcp_config.json (default: current node)
  --config-file <path>   Optional default SSH MCP JSON config library path passed via --config-file
  --dry-run              Validate inputs and print the planned manifest without writing files
  --help                 Print this help message`;

const SKILL_MD = `---
name: ssh-mcp-setup
description: 在 AGY 中使用 ssh-mcp-server_setup 初始化或管理 SSH 远端工作区绑定，并持久化本机默认 SSH JSON 配置库路径。在用户要求配置远端 Linux 工作区、列出已保存连接、切换宿主 clients、开启 SessionStart 注入或保存默认 SSH 配置路径时使用。
---

# SSH MCP Server (AGY) 接入指引

本插件注册了全局接入服务 \`ssh-mcp-server_setup\`，提供 \`remote_setup\` 工具用于在当前本机项目中创建、检查、更新或移除 SSH 远端工作区绑定。

## 在 AGY 中绑定工作区

1. **读取连接库（可选）**：若尚未指定 SSH 配置，先调用 \`remote_setup({ action: "list_connections" })\`；若未保存本机默认库，按下方说明保存或向用户索要绝对路径。不要搜索 \`~/.ssh\`，也不要把密码、口令或私钥内容发进对话。
2. **初始化绑定**：调用 \`remote_setup\` 时，**务必传入 \`clients: ["agy"]\`**（如需同时兼容 ZCode / Codex，传 \`["zcode", "agy"]\` 或 \`["zcode", "codex", "agy"]\`），并提供用户确认的 \`localRoot\`、\`remoteRoot\`、\`remoteStateDir\`、\`connectionName\`（或显式主机与密钥路径）、以及可选 \`bindingName\` / \`directoryScope\` / \`sessionStart\`。
3. **生效工作区插件**：绑定生成到 \`<localRoot>/.agents/plugins/ssh-workspace-*/\`。**创建或更新绑定后，需要重载工作区或开启新对话**，AGY 才会加载该工作区插件并暴露工作区 MCP（服务名为 \`<serverName>_workspace\`，工具含 \`remote_workspace\`、\`remote_read\`、\`remote_edit\`、\`remote_help\` 等）及自动恢复/启动钩子。
4. **沙盒与权限提示**：若 AGY 弹窗或策略提示确认执行工作区插件中的 \`SessionStart\` / \`PreInvocation\` 钩子或启动 \`ssh-mcp-job\` / MCP 进程，请允许受信任项目的本机脚本运行。日常操作请先调工作区 MCP 的 \`remote_workspace\` 与 \`remote_help\`。
5. **维护与移除**：调整 \`clients\`、\`sessionStart\`、\`directoryScope\` 或 \`policy\` 前先 \`inspect\` 获取 \`revision\` 再 \`update\`；\`remove\` 仅在用户明确要求且无未确认任务/传输时执行。

## SSH 配置默认值持久化

为避免每个新项目重复提供 SSH MCP JSON 配置库路径，使用随插件一起安装的脚本保存到 \`~/.ssh-mcp-setup-defaults.json\`：

\`\`\`bash
node "<本技能目录>/scripts/set-default-config.mjs" "D:/Private/ssh-config.json"   # 保存默认
node "<本技能目录>/scripts/set-default-config.mjs" --show                        # 查询当前默认
\`\`\`

- 脚本会验证 JSON 配置库格式并只写入**路径**（不复制任何凭据）；\`remote_setup\` 按“显式参数 > 已保存默认 > \`--config-file\` 启动参数”读取。
- 可通过环境变量 \`SSH_MCP_SETUP_DEFAULTS\` 覆盖默认值文件的读写位置（空字符串视为未设置）。
`;

const GLOBAL_RULE_MD = `# SSH MCP Server (AGY)

- 初始化或调整项目 SSH 远端工作区时，调用 \`ssh-mcp-server_setup\` 的 \`remote_setup\`，按当前宿主传入 \`clients: ["agy"]\`（或多端组合）。
- 绑定生成于 \`<localRoot>/.agents/plugins/ssh-workspace-*/\`，日常远端操作使用生成的工作区 MCP（\`ssh-workspace-*_workspace\`）与 \`remote_help\`，不混用本机与远端路径。
- 连接名与默认 SSH 配置库由 \`ssh-mcp-setup\` 技能与 \`remote_setup\` 管理；不搜查 \`~/.ssh\`、不索要密码或私钥原文。
`;

async function removeWithRetry(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY") && attempt < 4) {
        await delay(50 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

async function copyFileWithRetry(src, dst) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await copyFile(src, dst);
      return;
    } catch (error) {
      const code = error?.code;
      if ((code === "EPERM" || code === "EBUSY") && attempt < 4) {
        await delay(50 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

async function assertNotSymlink(path, expectDirectory) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link or junction: ${path}`);
    if (expectDirectory === true && !info.isDirectory()) throw new Error(`Expected directory at ${path}`);
    if (expectDirectory === false && info.isDirectory()) throw new Error(`Expected file at ${path}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      node: { type: "string" },
      "config-file": { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const buildEntry = join(repoRoot, "build", "index.js");
  try { await access(buildEntry); }
  catch { throw new Error("Missing build/index.js; run `npm run build` before installing the AGY plugin."); }

  const setupDefaultsScriptSrc = join(repoRoot, "plugin-skills", "setup", "scripts", "set-default-config.mjs");
  await access(setupDefaultsScriptSrc);

  const packageJsonPath = join(repoRoot, "package.json");
  const packageLockPath = join(repoRoot, "package-lock.json");
  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const packageLock = JSON.parse(await readFile(packageLockPath, "utf8"));
  if (typeof packageJson.version !== "string") throw new Error("package.json must include a string version");

  const nodeModulesSrc = join(repoRoot, "node_modules");
  await access(nodeModulesSrc);

  const targetDir = resolve(values.target ?? join(homedir(), ".gemini", "config", "plugins", "ssh-mcp-server"));
  const resolvedNode = values.node !== undefined ? values.node : process.execPath;
  if (!resolvedNode.trim()) throw new Error("--node must not be empty");
  let resolvedConfigFile;
  if (values["config-file"] !== undefined) {
    if (!values["config-file"].trim()) throw new Error("--config-file must not be empty");
    resolvedConfigFile = resolve(values["config-file"]);
  }

  // Validate target and all self-managed paths are not symlinks or mismatched types.
  await assertNotSymlink(targetDir, true);
  for (const [rel, isDir] of [
    ["plugin.json", false],
    ["mcp_config.json", false],
    ["package.json", false],
    ["package-lock.json", false],
    ["build", true],
    ["node_modules", true],
    ["rules", true],
    ["rules/AGENTS.md", false],
    ["skills", true],
    ["skills/ssh-mcp-setup", true],
    ["skills/ssh-mcp-setup/SKILL.md", false],
    ["skills/ssh-mcp-setup/scripts", true],
    ["skills/ssh-mcp-setup/scripts/set-default-config.mjs", false],
  ]) {
    await assertNotSymlink(join(targetDir, rel), isDir);
  }

  const packages = packageLock.packages ?? {};
  const devPackagePaths = new Set();
  const prodPaths = new Set();
  for (const [key, meta] of Object.entries(packages)) {
    if (!key.startsWith("node_modules/")) continue;
    if (meta?.dev === true) devPackagePaths.add(key);
    else prodPaths.add(key);
  }
  const hasProdTypesPackage = [...prodPaths].some(key => key.startsWith("node_modules/@types/"));

  const pluginManifest = {
    name: "ssh-mcp-server",
    displayName: "SSH MCP Server",
    version: packageJson.version,
    description: "通过 SSH 操作受保护 Linux 工程的 MCP 工作区与项目绑定向导",
    author: { name: "ONEGAYI" },
    homepage: packageJson.homepage ?? "https://github.com/ONEGAYI/ssh-mcp-server#readme",
    repository: "https://github.com/ONEGAYI/ssh-mcp-server",
    suggestedPrompts: [
      "查看已登记的 SSH 连接列表并初始化当前项目的 AGY 远端绑定",
      "检查当前项目 SSH 工作区配置并开启 SessionStart 远端规则注入",
      "保存本机默认 SSH 配置文件路径以便新项目免重复输入",
    ],
  };

  const mcpConfig = {
    mcpServers: {
      setup: {
        command: resolvedNode,
        args: [
          "${PLUGIN_ROOT}/build/index.js",
          "--setup",
          ...(resolvedConfigFile ? ["--config-file", resolvedConfigFile] : []),
        ],
      },
    },
  };

  const managedFiles = [
    "plugin.json",
    "mcp_config.json",
    "rules/AGENTS.md",
    "skills/ssh-mcp-setup/SKILL.md",
    "skills/ssh-mcp-setup/scripts/set-default-config.mjs",
    "package.json",
    "package-lock.json",
    "build/",
    "node_modules/",
  ];

  if (values["dry-run"]) {
    console.log(JSON.stringify({
      ok: true,
      dryRun: true,
      target: targetDir,
      version: packageJson.version,
      mcpServerName: "ssh-mcp-server_setup",
      node: resolvedNode,
      configFile: resolvedConfigFile ?? null,
      prodPackages: prodPaths.size,
      devPackagesExcluded: devPackagePaths.size,
      files: managedFiles,
    }, null, 2));
    return;
  }

  const staging = await mkdtemp(join(tmpdir(), "ssh-mcp-agy-stage-"));
  try {
    await writeFile(join(staging, "plugin.json"), JSON.stringify(pluginManifest, null, 2) + "\n", "utf8");
    await writeFile(join(staging, "mcp_config.json"), JSON.stringify(mcpConfig, null, 2) + "\n", "utf8");
    await mkdir(join(staging, "rules"), { recursive: true });
    await writeFile(join(staging, "rules", "AGENTS.md"), GLOBAL_RULE_MD, "utf8");
    await mkdir(join(staging, "skills", "ssh-mcp-setup", "scripts"), { recursive: true });
    await writeFile(join(staging, "skills", "ssh-mcp-setup", "SKILL.md"), SKILL_MD, "utf8");
    await copyFile(setupDefaultsScriptSrc, join(staging, "skills", "ssh-mcp-setup", "scripts", "set-default-config.mjs"));
    await copyFile(packageJsonPath, join(staging, "package.json"));
    await copyFile(packageLockPath, join(staging, "package-lock.json"));
    await cp(join(repoRoot, "build"), join(staging, "build"), { recursive: true, dereference: true });
    await cp(nodeModulesSrc, join(staging, "node_modules"), {
      recursive: true,
      dereference: true,
      filter: src => {
        const rel = relative(repoRoot, src).replaceAll("\\", "/");
        if (rel === "node_modules/.bin" || rel.startsWith("node_modules/.bin/")) return false;
        if (!hasProdTypesPackage && (rel === "node_modules/@types" || rel.startsWith("node_modules/@types/"))) return false;
        if (devPackagePaths.has(rel)) return false;
        for (const devPath of devPackagePaths) {
          if (rel.startsWith(devPath + "/")) return false;
        }
        return true;
      },
    });

    await mkdir(targetDir, { recursive: true });
    await mkdir(join(targetDir, "rules"), { recursive: true });
    await mkdir(join(targetDir, "skills"), { recursive: true });

    for (const dirRel of ["build", "node_modules", "skills/ssh-mcp-setup"]) {
      const dst = join(targetDir, dirRel);
      await removeWithRetry(dst);
      await cp(join(staging, dirRel), dst, { recursive: true, dereference: true });
    }
    // Write rules, package metadata, then mcp_config.json and plugin.json last so active watchers never see a half-installed plugin.
    for (const fileRel of ["rules/AGENTS.md", "package.json", "package-lock.json", "mcp_config.json", "plugin.json"]) {
      await copyFileWithRetry(join(staging, fileRel), join(targetDir, fileRel));
    }
  } finally {
    await removeWithRetry(staging).catch(() => undefined);
  }

  console.log(JSON.stringify({
    ok: true,
    dryRun: false,
    target: targetDir,
    version: packageJson.version,
    mcpServerName: "ssh-mcp-server_setup",
    node: resolvedNode,
    configFile: resolvedConfigFile ?? null,
    prodPackages: prodPaths.size,
    devPackagesExcluded: devPackagePaths.size,
    files: managedFiles,
  }, null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
