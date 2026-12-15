# Antigravity (AGY) 宿主适配与插件隔离设计

## 1. 背景与设计边界

`ssh-mcp-server` 原支持 `zcode` 与 `codex` 两类宿主客户端。为在 **Antigravity (AGY)** 下提供同等受保护的远端 Linux 开发体验，并避免与既有 ZCode 插件发现机制冲突，仓库采用“全局安装独立 AGY 插件 + 每绑定生成独立项目工作区插件”的隔离方案：

- **不改变既有 ZCode 插件结构**：仓库根级 `.zcode-plugin/`、`marketplace.json`、`.mcp.json`、`plugin-skills/` 保持原样，不在仓库根目录放置 `skills/`、`plugin.json` 或 `mcp_config.json`，避免 ZCode 自动发现重入冲突。
- **默认值与身份稳定**：`clients` 省略时仍默认 `["zcode"]`；`clients` 最多可同时配置 `["zcode", "codex", "agy"]` 三项；`clients` 不参与 `identity` 哈希，切换或增减宿主不改变既有任务与传输归属。

## 2. 项目级工作区插件接入（`src/services/agy-integration.ts`）

每个启用 `agy` 的绑定使用独立目录 `<localRoot>/.agents/plugins/<storageName>/`。目录名和钩子命名空间保持 v3 约定：`agyStorageNameForWorkspaceId` 逐字保留有效的原 MCP 服务名；含大写、下划线等时转为小写连字符形式，再追加原始 workspaceId 的 8 位短哈希。绑定身份、原始 ID 和 ZCode/Codex 服务名不变。

AGY 把工具注册为 `mcp_<pluginName>_workspace_<tool>`。严格校验要求 64 字符中为工具名预留至少 32 个，所以对外插件名最多 17 字符。未超限沿用目录名；超限时 `agyPluginNameForWorkspaceId` 取 `ssh-` 加原始 workspaceId 的 SHA-256 前 13 位十六进制。安装前检查其他插件清单是否占用该名称。

旧版项目首次刷新注册时原位更新清单，不搬目录，不重建任务身份。用 `inspect` 获取 revision 后 `update` 原 clients，或运行 setup-workspace 脚本。迁移前恢复钩子仍指向旧名，迁移后指向短名；自定义引用需相应更新。新旧清单均可停用和移除。

| 文件 | 内容与约束 |
|---|---|
| `plugin.json` | 生成 `name: pluginName`、`displayName`、`version`、`description`。 |
| `mcp_config.json` | 在 `mcpServers.workspace` 注册工作区 MCP（无 `type`/`enabled` 字段），AGY 暴露的服务名为 `<pluginName>_workspace`。 |
| `hooks.json` | 顶层键为 `storageName`，扁平数组定义 `SessionStart`（`timeout: 65` 秒）与 `PreInvocation`（`timeout: 15` 秒），不使用 `matcher`/`hooks` 分组。 |

### 安全与回滚边界

- **跨宿主冲突**：configure 核对三个宿主的同 ID 登记，包括本次切离的宿主。AGY 与移除预览和执行共用一套只读检查：分别检查 MCP 文件和各个钩子事件；一个事件损坏不跳过其他事件。无标记的自定义命令（包括 PowerShell `-EncodedCommand`）若调用 `recovery.js` 或 `session-start.js` 并传 `--workspace`，也计入登记。若指向另一 profile 或无法排除冲突，返回 `SETUP_CONFLICT`，不修改该钩子。
- **归属依据**：三宿主共用脚本入口、参数与 profile 规范路径的核对逻辑。MCP 入口必须是 `index.js`；命令型钩子必须带完整标记且整条命令匹配；AGY 另外核对 `--client agy`。只认领恰好一次的 `--workspace <路径>`；内联写法、重复参数或无法访问的外来路径均不认领。
- **存盘与回滚**：写入、删除和回滚前用 `lstat` 从项目根逐级检查父目录和目标，不穿过符号链接或 Windows 联接。AGY 将临时文件放在 `.agents/plugins/`，而非插件子目录内。链接或重命名完成后即记入回滚；临时文件清理失败时按逆序恢复，随后用非递归 `rmdir` 尝试移除本次新建的空目录。留在父目录的临时文件不妨碍重试，也不计入插件登记。
- **最后一个绑定**：预览按计划摘除后的文件计算，执行在清理旧文档前重新读取 `.zcode/config.json`、`.codex/config.toml` 和 `.agents/plugins/ssh-workspace-*/`。没有清单且仅剩普通用户文件的目录不算登记；仍能调用工作区的自定义 MCP 或钩子算登记。无法确定是否还有绑定（如登记文件损坏或不可读）时，报告 `lastBinding: false` 并保留旧版生成文档。

### 停用后，什么可以重新启用

- 若摘除自有条目后没有自定义 MCP 或钩子配置，删除 `plugin.json`、`mcp_config.json`、`hooks.json`。用户文件和子目录留在原位，`update` 或 `remove` 的 `note` 会提示。空目录可以直接重新启用；非空且无清单的目录视为外来目录，即使是上次停用留下的，也报 `SETUP_CONFLICT`。先移出用户文件再重试。
- 若还需承载自定义 MCP 或钩子配置，则保留 `plugin.json` 与非空配置。重新启用时，清单名匹配，且 `mcpServers.workspace` 和 `hooks[storageName]` 两个保留位置未被外来条目占用，即可合并回写；其他键原样保留。若用户钩子占用了整个同名命名空间，不会静默接管。

## 3. AGY Hooks 运行时与 Windows 编码

### Hook 命令编码（`src/services/client-hooks.ts`）

AGY 的 `hooks.json` 仅支持单个 `command` 字段且在 Windows 通过 `cmd /c` 执行。`agyCommandHook(argv)` 将 argv 标记与 `& '<arg>' ...` 一起以 UTF-16LE Base64 交给 `powershell.exe -NoProfile -NonInteractive -EncodedCommand`。参数中的 ASCII 单引号和 U+2018 至 U+201B 四种弯引号均逐字双写；路径如 `O’Brien 中文 工程` 到达 Node 时保持原样。Codex 新生成的 `commandWindows` 共用这一转义；更新或移除时也认领完全匹配旧版 ASCII 单引号转义的钩子。POSIX 仍使用标记加 `exec`。

### `PreInvocation` 防刷屏去重（`src/cli/recovery.ts`）

AGY 在同一用户回合内每轮模型调用都会触发 `PreInvocation`，且注入的 `systemMessage` 会保留在对话轨迹中。按实机探针验证，`initialNumSteps` 在单回合内随步数递增，而 `invocationNum` 在每轮用户输入首调模型时重置为 `0`，同回合后续 tool 回调递增 `1, 2...`：

1. 确认事件是 `PreInvocation` 后，若 `typeof input.invocationNum === "number" && input.invocationNum !== 0`，在查找或加载 profile 之前输出 `{}`。即使配置已移除，同回合后续步骤也不报错、不写状态。
2. 当 `invocationNum === 0`（或缺失该字段）时，读取 `<identityStateDir>/agy-hooks/<sha256(conversationId)>.json`，并结合以下条件判断是否输出 `{ injectSteps: [{ systemMessage: { systemMessage } }] }`：
   - 首次遇到该 `conversationId`；
   - 绑定配置摘要 `configDigest` 变化（身份、工作区路径、scope、构建根或插件名）；
   - 本对话存在未确认的任务、大文件传输或损坏登记项（`registryIssues`）；
   - `initialNumSteps <= prev.lastInitialNumSteps`（检测回退或上下文压缩重置）。
3. 首步读取状态失败、JSON 损坏或字段无效，均按首次调用正常注入。状态写入失败不改变本次输出：本应注入的仍注入；仅记录 `lastInitialNumSteps` 的静默步骤仍返回 `{}`，不额外注入错误。
4. 恢复引导标出 `<pluginName>_workspace` 和真实对话标识 `conversationId`，指导使用 AGY 原生 `run_command`（`WaitMsBeforeAsync` 与 `NotificationTimeoutSeconds`）及 `manage_task`，区分本机 `TaskId` 与远端 `jobId`。
5. 两个钩子都识别 `--client agy` 和 `--client=agy`；其他参数解析失败也返回 AGY 的 `injectSteps` 格式。恢复钩子仅在 AGY 分支对工作目录取真实路径；ZCode/Codex 沿用原有的词法相对路径判断。

### `SessionStart` 远端注入（`src/services/session-context.ts`、`src/cli/session-start.ts`）

`--client agy` 解析 camelCase 输入（`hookEventName === "SessionStart"`、`conversationId`、`cwd`），仅扫描远端根 `AGENTS.md` 与 `.agents/skills`（不扫描 `.zcode/skills` 或 `.codex/skills`），成功及异常兜底均返回 `{ injectSteps: [{ systemMessage: { systemMessage } }] }`。

## 4. 全局 AGY 插件安装器（`scripts/install-agy-plugin.mjs`）

安装源可以是已构建的工作树，也可以是解压的离线包。离线包的白名单和 `MANIFEST.json` 含安装器、`plugin-skills/setup/scripts/set-default-config.mjs` 和 `package-lock.json`；可直接用包内 Node 安装，无需 npm。默认目标为 `~/.gemini/config/plugins/ssh-mcp-server/`。

- 生成 `plugin.json`（含 `logo: "assets/logo.svg"`）、`assets/logo.svg`、`mcp_config.json`（server key `"setup"`，暴露 `ssh-mcp-server_setup`、`args` 使用 `${PLUGIN_ROOT}/build/index.js --setup`）、极简 `rules/AGENTS.md`（5 行以内）、`skills/ssh-mcp-setup/SKILL.md` 及同步复制的 `set-default-config.mjs`（共享 `~/.ssh-mcp-setup-defaults.json` 与 `SSH_MCP_SETUP_DEFAULTS`）。
- 复制 `build/`、`package.json`、`package-lock.json` 与过滤掉 `devDependencies`（按 `package-lock.json` 的 `dev: true` 标记）后的 `node_modules/`，避免开发分支切换影响已安装的全局插件；当直接通过离线包内 `runtime/` 的 Node 执行安装且未显式传入 `--node` 时，仅将该 Node 可执行文件作为单文件受管项复制到目标插件的 `runtime/`（不删除用户在该目录内自建的其他文件），并让 `mcp_config.json` 指向目标插件内的 Node，移走或删除离线包源目录后插件仍可独立运行。
- 预演与正式安装使用同一目标检查：源与目标不能相同或互相包含（含已有祖先的真实路径）；目标祖先链与自管路径均不得为符号链接或联接。非空目标必须有可读的 JSON 清单且 `name === "ssh-mcp-server"`。
- 在目标同卷暂存完整的新文件，再逐项备份旧项、用重命名切换，最后发布 MCP 配置与插件清单。任何一步报错则逆序恢复；若回滚也被占用阻止，保留备份并报告路径。技能目录只更新 `SKILL.md` 和 `scripts/set-default-config.mjs`；不动用户新增文件，也不改写 `~/.gemini/config/config.json`。

## 5. 验证与人工验收边界

- **本机自动化契约**：覆盖 PowerShell 5.1 路径实跑、钩子去重与降级、三宿主隔离与移除、配置和安装器回滚，以及从离线包安装后与 setup MCP 握手。检测到 `agy.exe` 时，测试对生成的 `Lab_1` 工作区插件和已安装的全局插件执行 `plugin validate <dir> --strict --json`，要求零错误、零警告；未安装 CLI 时只跳过这两项。
- **待人工验收范围**：真实 AGY 桌面端日常交互体验，以及真实 CentOS 7 远端环境上的完整构建/传输/恢复与 `SessionStart` 远端拉取仍待用户人工验收。
