# Antigravity (AGY) 宿主适配与插件隔离设计

## 1. 背景与设计边界

`ssh-mcp-server` 原支持 `zcode` 与 `codex` 两类宿主客户端。为在 **Antigravity (AGY)** 下提供同等受保护的远端 Linux 开发体验，并避免与既有 ZCode 插件发现机制冲突，仓库采用“全局安装独立 AGY 插件 + 每绑定生成独立项目工作区插件”的隔离方案：

- **不改变既有 ZCode 插件结构**：仓库根级 `.zcode-plugin/`、`marketplace.json`、`.mcp.json`、`plugin-skills/` 保持原样，不在仓库根目录放置 `skills/`、`plugin.json` 或 `mcp_config.json`，避免 ZCode 自动发现重入冲突。
- **默认值与身份稳定**：`clients` 省略时仍默认 `["zcode"]`；`clients` 最多可同时配置 `["zcode", "codex", "agy"]` 三项；`clients` 不参与 `identity` 哈希，切换或增减宿主不改变既有任务与传输归属。

## 2. 项目级工作区插件接入（`src/services/agy-integration.ts`）

每个启用 `agy` 的绑定会在 `<localRoot>/.agents/plugins/<serverName>/` 下维护独立插件目录（其中 `serverName = serverNameForWorkspaceId(profile.workspaceId)`）：

| 文件 | 内容与约束 |
|---|---|
| `plugin.json` | 仅包含 AGY 官方字段（`name: serverName`、`displayName`、`version`、`description`），通过 `agy plugin validate --strict` 校验且避免多绑定同名冲突。 |
| `mcp_config.json` | 在 `mcpServers.workspace` 注册工作区 MCP（无 `type`/`enabled` 冗余字段），AGY 暴露的服务名为 `<serverName>_workspace`。 |
| `hooks.json` | 顶层 key 为 `serverName`，扁平数组定义 `SessionStart`（`timeout: 65` 秒）与 `PreInvocation`（`timeout: 15` 秒），不使用 `matcher`/`hooks` 分组包装。 |

### 安全与回滚边界

- **前置链接检查**：`lstat` 禁止 `.agents`、`.agents/plugins`、`<serverName>` 以及目标 3 个文件为符号链接或 Windows 目录联接（`SETUP_INVALID_PATH`）。
- **零越界**：绝不读写 `.agents/skills/`、`.agents/rules/`、`.agents/hooks.json`、`.agents/mcp_config.json` 或其他 `.agents/plugins/*` 目录。
- **归属与冲突防护**：`mcp_config.json` 通过 `--workspace` 规范路径核对归属；`hooks.json` 通过 `agyHookArgv` 解码并重算命令严格相等后核对 `--workspace` 与 `--client agy`。发现同名外来插件目录或被占用的 `workspace` 槽位时拒绝写入（`SETUP_CONFLICT`）。
- **原子删除与回滚**：`IntegrationWrite` 支持 `content: undefined` 原子删除与 CAS 回滚；关闭 `agy` 或移除绑定时仅摘除自有条目，保留用户添加的其他 MCP、钩子或额外文件/目录；仅当目录被彻底清空时在全部写入成功后执行非递归 `rmdir`。

## 3. AGY Hooks 运行时与 Windows 编码

### Hook 命令编码（`src/services/client-hooks.ts`）

AGY 的 `hooks.json` 仅支持单个 `command` 字段且在 Windows 通过 `cmd /c` 执行。`agyCommandHook(argv)` 在 Windows 下将 `# ssh-mcp-hook <base64(argv)>` 标记与 `& '<arg>' ...`（单引号 `''` 转义）打包进 `powershell.exe -NoProfile -NonInteractive -EncodedCommand <utf16le-base64>`，绕开 `cmd /c` 引号/空格解析并保留 OS UTF-8 stdin/stdout 管道；POSIX 下使用 `# ssh-mcp-hook ... \nexec ...`。

### `PreInvocation` 防刷屏去重（`src/cli/recovery.ts`）

AGY 在同一用户回合内每轮模型调用都会触发 `PreInvocation`，且注入的 `systemMessage` 会保留在对话轨迹中。按实机探针验证，`initialNumSteps` 在单回合内随步数递增，而 `invocationNum` 在每轮用户输入首调模型时重置为 `0`，同回合后续 tool 回调递增 `1, 2...`：

1. 当 `typeof input.invocationNum === "number" && input.invocationNum !== 0` 时，直接输出 `{}` 并退出（同回合后续步骤零刷屏、零状态写入）。
2. 当 `invocationNum === 0`（或缺失该字段）时，读取 `<identityStateDir>/agy-hooks/<sha256(conversationId)>.json`，并结合以下条件判断是否输出 `{ injectSteps: [{ systemMessage: { systemMessage } }] }`：
   - 首次遇到该 `conversationId`；
   - 绑定配置摘要 `configDigest` 变化（身份、工作区路径、scope、构建根或 `serverName`）；
   - 本对话存在未确认的任务、大文件传输或损坏登记项（`registryIssues`）；
   - `initialNumSteps <= prev.lastInitialNumSteps`（检测回退或上下文压缩重置）。
3. 每次 `invocationNum === 0` 原子更新状态文件中的 `lastInitialNumSteps`（及注入时的 `configDigest`、`updatedAt`）；状态文件损坏或读写异常时降级正常注入，不阻断恢复信息传递。
4. 恢复引导明确标出工作区 MCP 服务名 `<serverName>_workspace`、真实 `sessionId`（`conversationId`），并指导使用 AGY 原生 `run_command`（`WaitMsBeforeAsync` 与 `NotificationTimeoutSeconds`）及 `manage_task`，区分本机 `TaskId` 与远端 `jobId`。
5. `--client agy` 下任何参数或读取异常兜底均输出 `injectSteps` 格式。

### `SessionStart` 远端注入（`src/services/session-context.ts`、`src/cli/session-start.ts`）

`--client agy` 解析 camelCase 输入（`hookEventName === "SessionStart"`、`conversationId`、`cwd`），仅扫描远端根 `AGENTS.md` 与 `.agents/skills`（不扫描 `.zcode/skills` 或 `.codex/skills`），成功及异常兜底均返回 `{ injectSteps: [{ systemMessage: { systemMessage } }] }`。

## 4. 全局 AGY 插件安装器（`scripts/install-agy-plugin.mjs`）

从已构建的工作树（需先 `npm run build`）向目标插件目录（默认 `~/.gemini/config/plugins/ssh-mcp-server/`）安装自包含 AGY 插件：

- 生成 `plugin.json`、`mcp_config.json`（server key `"setup"`，暴露 `ssh-mcp-server_setup`、`args` 使用 `${PLUGIN_ROOT}/build/index.js --setup`）、极简 `rules/AGENTS.md`（5 行以内）、`skills/ssh-mcp-setup/SKILL.md` 及同步复制的 `set-default-config.mjs`（共享 `~/.ssh-mcp-setup-defaults.json` 与 `SSH_MCP_SETUP_DEFAULTS`）。
- 复制 `build/`、`package.json`、`package-lock.json` 与过滤掉 `devDependencies`（按 `package-lock.json` 的 `dev: true` 标记）后的 `node_modules/`，避免开发分支切换影响已安装的全局插件。
- 拒绝写入符号链接目标，支持幂等覆写自管文件且绝不修改 `~/.gemini/config/config.json`。

## 5. 验证与人工验收边界

- **本机自动化契约与 AGY 实机探针**：覆盖 Schema、Windows `cmd /c` UTF-8 hook 往返、`PreInvocation` 回合内/跨回合去重与重注、symlink/冲突/回滚防护、多绑定隔离清理、`install-agy-plugin.mjs` 握手以及 `agy plugin validate --strict` 与真实 `agy` CLI 交互。
- **待人工验收范围**：真实 AGY 桌面端日常交互体验，以及真实 CentOS 7 远端环境上的完整构建/传输/恢复与 `SessionStart` 远端拉取仍待用户人工验收。
