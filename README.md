# SSH MCP 工作区

在 Windows 上运行 ZCode、Codex 或 Antigravity（AGY），通过 SSH 操作 Linux 工程。ZCode 主流程使用插件：插件全局工作区 MCP 的 `remote_bash` 发起持久远端任务并立即返回，每用户单例共享等待服务负责观察，插件扩展把完成事件唤醒回原会话；项目只保存绑定配置，不再写工作区 hook/MCP。Codex、AGY 与尚未迁移的旧工作区接入方式保持兼容。支持受保护文件编辑、后台任务完成回传，以及客户端重启或会话去激活后继续跟进原任务。

这是 [ONEGAYI/ssh-mcp-server](https://github.com/ONEGAYI/ssh-mcp-server) 维护的 fork，基于 [classfang/ssh-mcp-server](https://github.com/classfang/ssh-mcp-server)。本文介绍本 fork 的离线包、ZCode 插件与 MCP 引导接入；上游 npm 发行版不代表包含这些新增能力。

## ZCode 插件（推荐主流程）

两种安装方式使用同一份预构建插件，选一种即可。都需要已安装 ZCode 并配置可用的模型服务，无需安装 npm 依赖或编译。

- **联网安装**：在 ZCode 添加 Git 市场 `https://github.com/ONEGAYI/ssh-mcp-server.git`，安装 `ssh-mcp-server`。已添加过该市场的用户直接刷新并更新。插件从 GitHub Release 下载，不含 Node，宿主需能执行 `node`。
- **Windows x64 离线安装**：下载 [v4.0.2 完整离线包](https://github.com/ONEGAYI/ssh-mcp-server/releases/download/v4.0.2/ssh-mcp-4.0.2-offline.zip)，内含便携 Node，无需系统 Node、Git 或访问公网。

1. **启动**：在线安装后重开 ZCode。离线用户将离线包完整解压到固定目录（例如 `D:/Tools/ssh-mcp`），保存工作并完全退出 ZCode（含托盘），双击 `ZCode-Offline.cmd`。核对目录和版本后输入 `y`，它会安装到当前用户并打开 ZCode。没有系统 Node 时，以后也从这里启动。
2. **接入项目**：插件全局提供 `ssh-mcp-setup` 与 `ssh-mcp-workspace`。在项目对话中调用 `remote_setup`（或先让 setup 技能引导）；它只在项目根生成 `.ssh-mcp-workspace.json` / `.ssh-mcp-workspace.<名称>.json` 与连接配置，**不向项目 `.zcode/config.json` 写 hook/MCP 条目**，不需要 ZCode 工作区 hook 信任；全新项目不会创建 `.zcode` 目录。
3. **日常命令**：用 `remote_bash`（第一参数 `intent`，第二参数 `command`）发起远端命令，它登记并启动持久任务后立即返回 `jobId`，不占用主回合，也不需要原生后台 Bash 挂等待器。共享等待服务持续观察任务，完成结果先积攒，扩展只在原会话空闲时主动提醒；读取 `remote_output`/`remote_status` 并处理结果后用 `remote_ack` 确认（多项用 `jobIds` 批量）。`remote_wait` 只做最多 10 秒的短观察。
4. **授权与服务**：插件清单声明 `sessions.write` 扩展授权；首次使用按 ZCode 提示授权，拒绝时完成事件仍保留在账本，由恢复提示与 `remote_pending` 接管。共享等待服务按需由插件 `Stop`/`UserPromptSubmit` hook 或 CLI 脱离启动，状态目录为 `~/.ssh-mcp-agent/service/`，空闲 5 分钟自动退出；用 `ssh-mcp-job service status|list|stop|reap` 排查或管理，MCP 的 `remote_service` 只读。
5. **会话恢复**：`UserPromptSubmit` 插件 hook 离线注入真实会话标识、绑定、未确认任务/完成事件/传输与服务状态，不连 SSH；`SessionStart` 远端规则/技能注入沿用每绑定 `sessionStart` 开关，默认关闭。会话去激活后共享服务继续观察；冷会话唤醒是否拉起新轮仍待 ZCode 4.2.1 实测。
6. **旧项目迁移**：若项目 `.zcode/config.json` 仍有旧 setup 写入的 `ssh-workspace-*` MCP 与 `recovery.js`/`session-start.js` hook，先调用 `remote_setup action="migrate_zcode"` 获取预览，再用返回的 `revision` 确认清理；只移除归属旧条目，保留空节点、外来/Codex/AGY 条目、旧 profile、任务/传输状态与 SSH 配置。手动入口见 `node scripts/setup-workspace.mjs --zcode-migration --local-root <项目绝对路径>`（加 `--revision <rev> [--apply]` 确认执行）。
7. **传输**：`remote_upload` / `remote_download` 的后台驱动由共享等待服务托管，不由 MCP 派生；传输不进入扩展唤醒完成事件账本，仍需用对应工具的 `status`/`ack` 或 CLI `transfer ...` 读取终态并确认。

Codex、AGY 与尚未迁移的旧 ZCode 项目继续使用下文的 setup MCP 配置、宿主项目钩子与 CLI 等待流程；它们也会自动接入同一共享等待服务，无需 ZCode 插件即可工作。

## 大文件传输

MCP 的 `remote_upload` / `remote_download` 先在本机登记并返回 `preparing` 与 `transferId`，摘要计算和传输由共享等待服务托管的后台驱动执行（不是 MCP 派生进程）。启动返回不代表传输完成；首次准备下载时 `totalBytesKnown=false`，不能把未知总量按零字节完成处理。传输完成不会触发扩展唤醒，结果需通过上传/下载工具的 `status`/`nextAction`/`ack` 或 CLI 读取与确认。

ZCode 插件模式下，`Stop`/`UserPromptSubmit` 会发现待处理传输并 ensure 共享服务接管驱动；用插件全局 MCP 的 `remote_upload`/`remote_download` 或 CLI `ssh-mcp-job transfer wait --transfer-id {{原传输编号}} --workspace {{配置文件}} --session {{真实会话标识}}` 获取终态。Codex/AGY 与旧工作区项目继续使用各自恢复钩子与宿主后台流程运行同一 CLI（CLI 自动 ensure 服务，保持既有阻塞结果、输出格式与退出码）。

CLI `transfer start` 会经服务分段驱动并输出 `transfer-started`/`transfer-result` 等既有结果；需要自定义分块/预算时使用 `--chunk-size {{字节数}}` / `--budget {{毫秒数}}`，或 `transfer resume` 的 `--budget {{毫秒数}}`。MCP 不再接收 `chunkSize` / `budgetMs`，旧调用仍传这些参数时会提示改用 CLI。

启动超时或编号丢失时，调用 `remote_transfer_pending`（无需 SSH），或 CLI `transfer pending` 找回原编号；不要重复创建传输。结果处理完成后按返回的 `nextAction` 执行 `ack`。`pending` 表示尚未确认结果，已经完成的传输也会列出。

本机路径须位于工作区或 SSH 配置的 `allowedLocalPaths` 内。工作区外的临时包应移入工作区暂存目录，或配置明确的允许根目录。Windows Git Bash 的 GNU tar 归档路径用 `/c/...` 等 MSYS 路径，或加 `--force-local`，避免把盘符冒号识别成远端主机前缀。

Windows 状态文件替换持续受阻会返回 `paused`，保留数据与原编号。解除访问问题后按原编号恢复，暂停结果不能 `ack`；旧 `failed` 的 `resume` 只返回原失败结果。取消文件传输使用对应上传/下载工具的 `action=cancel`，`remote_cancel` 用于命令任务。共享服务停止/崩溃后从已确认偏移续传，不取消远端、不重传已确认数据。

详细流程、旧传输兼容与迁移说明见 [usage.md](docs/design/usage.md)。真实 ZCode Desktop 4.2.1 / Codex / AGY 与 CentOS 7 内网验收待完成。

## 1. 使用前准备

| 位置 | 需要什么 |
|---|---|
| Windows | 已配置可用模型的 ZCode 或 Codex，以及本项目离线包；包内自带 Node.js 和运行依赖 |
| Linux | 可通过 SSH exec 连接，已有 Bash 和 Python 3.6+，工程目录及状态目录可写 |
| 网络 | Windows 能通过 SSH 访问 Linux；Linux 不需要访问外网 |

Linux 不需要安装 ZCode、Node.js 或手工部署本项目。首次远端操作时，Windows 会通过 SSH 自动上传 Python 辅助脚本、创建状态目录，无需 root。

**离线包不包含 ZCode、模型或 Linux Python**。 若 Linux 只有 Python 2.7，需要先准备兼容该机器的 Python 3.6+，再提供其绝对路径。

## 2. 解压到固定位置

例如将包内文件放到 `D:/Tools/ssh-mcp`。这个目录下应直接包含：

| 路径 | 用途 |
|---|---|
| `README.md` | 本使用说明 |
| `runtime/node.exe` | Windows Node.js |
| `ZCode-Offline.cmd`、`scripts/zcode-offline.mjs` | 本地市场安装、检查和桌面启动入口 |
| `marketplace.json` | 本地单插件市场，指向 `./plugins/ssh-mcp-server` |
| `plugins/ssh-mcp-server/` | 插件清单、两个 MCP、钩子、扩展、setup 技能、内联依赖的 JS 与 Python 辅助脚本 |
| `build/`、`node_modules/` | 独立 MCP、CLI、Codex 和 AGY 使用的构建产物与生产依赖 |
| `examples/` | 可复制的 MCP 配置模板 |
| `docs/` | 详细使用说明和验证记录 |
| `MANIFEST.json` | 包内文件的 SHA-256 校验清单 |

插件本身不带 Node；安装器只为本次 ZCode 及其子进程把外层 `runtime/` 加到 PATH 最前面，不修改系统设置。若未找到 ZCode，在解压目录运行下面的第一条命令核对来源和版本，再用第二条安装并启动。只检查时省略 `--install --launch`。

```powershell
.\runtime\node.exe .\scripts\zcode-offline.mjs --desktop "D:\Apps\ZCode\ZCode.exe"
.\runtime\node.exe .\scripts\zcode-offline.mjs --desktop "D:\Apps\ZCode\ZCode.exe" --install --launch
```

也可把解压根目录作为本地市场手动添加；此时请自行确保宿主能执行 `node`。不要把 `plugins/ssh-mcp-server` 当作市场，也不要在包内或插件缓存中运行 npm。真实桌面授权和会话行为见[验收清单](docs/design/plugin-wake-service-acceptance.md)。

另外选一个**已经存在的本机项目目录**，例如 `D:/RemoteWork/my-project`，用 ZCode 打开它。这个目录保存接入配置；真正的源码仍在 Linux，不会自动同步到 Windows。

## 3. 手工添加 setup MCP 配置（离线包 / Codex / AGY / 旧项目）

ZCode 预构建插件安装后，插件 `.mcp.json` 已全局提供 `ssh-mcp-setup` 与 `ssh-mcp-workspace`，**不需要**在项目或用户 MCP 配置中重复添加；以下手工配置适用于 Codex、AGY 和已有工作区 MCP 的旧项目。全新 ZCode 项目仅导入 setup 只能配置绑定，不会获得日常工具、恢复钩子或唤醒能力。

在 **ZCode → 设置 → MCP 服务 → 完整配置**（或 Codex/AGY 的 MCP 配置）中添加下面的内容，按实际安装位置修改两处路径：

```json
{
  "mcpServers": {
    "ssh-mcp-setup": {
      "command": "D:/Tools/ssh-mcp/runtime/node.exe",
      "args": ["D:/Tools/ssh-mcp/build/index.js", "--setup"]
    }
  }
}
```

也可直接复制 [examples/mcp-setup.json](examples/mcp-setup.json)。

如果希望在 setup 对话中**复用已有 SSH 配置文件**（推荐），在启动参数中追加 `--config-file` 指向原版 SSH MCP 的 JSON 配置：

```json
{
  "mcpServers": {
    "ssh-mcp-setup": {
      "command": "D:/Tools/ssh-mcp/runtime/node.exe",
      "args": ["D:/Tools/ssh-mcp/build/index.js", "--setup", "--config-file", "D:/Private/ssh-config.json"]
    }
  }
}
```

配置一次后，Agent 在 setup 时只向你询问连接名（工具会列出可用的名字），不再需要每次提供地址、用户名或认证方式；文件中的凭据仍只留在本机文件里。两种配置结构的预存连接模板见 [examples/mcp-setup-config.json](examples/mcp-setup-config.json) 与 [examples/zcode-setup-config.json](examples/zcode-setup-config.json)。

要先查看已登记的服务器，请让 Agent 调用 `remote_setup({"action":"list_connections"})`。这是只读操作，不需要填写工程目录；未预存配置时，提供 `sshConfigFile` 的绝对路径即可。这里的 `ssh-config.json` 是 SSH MCP 的 JSON 连接库，与 OpenSSH 的 `.ssh/config` 格式不同，不能相互替代。返回的 `descriptions` 会按连接名带回连接库中各服务器可选的 `description`。

**如果直接编辑 ZCode 原生配置文件**（项目 `.zcode/config.json` 或用户 `.zcode/cli/config.json`），使用 `mcp.servers` 结构，而不是上面的导入结构：

```json
{
  "mcp": {
    "servers": {
      "ssh-mcp-setup": {
        "command": "D:/Tools/ssh-mcp/runtime/node.exe",
        "args": ["D:/Tools/ssh-mcp/build/index.js", "--setup"]
      }
    }
  }
}
```

模板见 [examples/zcode-setup.json](examples/zcode-setup.json)。合并到已有配置中，保留其他服务和设置。ZCode 插件模式下不要手工再向项目 `.zcode/config.json` 写入 `ssh-workspace-*` MCP 或恢复 hook；历史旧条目请用 `migrate_zcode` 预览清理。

## 4. 让 Agent 完成首次 setup

安装 ZCode 插件后，在要接入的项目里说：

> 用 setup 帮我配置 SSH 远程开发。我还没有连接库，请帮我新建，以后其他项目也能复用。

已有连接库时改成“用默认 SSH 连接库，列出服务器供我选择”。技能也可以管理多绑定、修改配额和搜索策略、开启远端规则与技能加载、迁移旧项目或排查连接。比如：“给这个项目再绑定一台仿真机，只给新绑定开启远端规则和技能。”

新建或管理连接库时，技能会先预览更改，再用本机脚本写入。默认记录只保存库路径。只用一次的私钥或 SSH agent 连接可以不建库。移除项目绑定不会删除外部连接库。

如果只有手工 setup MCP，没有插件技能，可以直接说：

> 请调用 remote_setup，询问缺少的 SSH 和目录信息，帮我初始化这个项目的远端开发工作区。

Agent 会先调用工具获取缺项，再向你询问：

| 信息 | 示例或说明 |
|---|---|
| 本机工作区 | `D:/RemoteWork/my-project`，需已存在 |
| SSH 连接 | 地址、端口（默认 22）、用户名；setup 配置了 `--config-file` 时只需从列出的名字中选连接名 |
| 认证 | 本机私钥文件路径或 SSH agent；也可引用已有原版 SSH MCP JSON 配置 |
| Linux 工程目录 | `/home/user/project`，需已存在；同时是文件工具的默认目录边界与命令默认执行目录 |
| Linux 持久状态目录 | `/home/user/.local/state/ssh-mcp-agent`，需有写入权限 |
| Python 路径 | 默认 `/usr/bin/python3`，可指定其他 Python 3.6+ |
| 绑定名（可选） | 同一项目接入第二个远端目标时提供，如 `eda-tests` |

优先使用 SSH agent 或私钥路径。需要保存密码或私钥口令时，插件技能会给出一条不含口令的命令，由你在自己的本机终端运行并输入，输入时不回显。**口令会明文写入本机 JSON**，请使用只有自己可访问、位于项目和同步目录之外的目录。不要把口令或私钥内容发进对话。

也可以自行在本机准备连接库。密码认证的最小配置示例：

```json
{
  "my-linux": {
    "host": "10.0.0.10",
    "port": 22,
    "username": "user",
    "password": "{{在本机填写密码}}"
  }
}
```

例如保存到 `D:/Private/ssh-config.json`，告诉 Agent 文件路径及连接名 `my-linux`。这是原版 SSH MCP 的 JSON 格式，不是 OpenSSH 的 `~/.ssh/config` 文本格式。

每台服务器还可以选填 `"description": "内网开发机"`，用一句话说明这台服务器的用途；省略或留空均可。填写后，`list_connections` 返回的 `descriptions` 会按连接名给出该说明，configure 需要你选择连接名时也会把说明跟在连接名后面，登记了多台服务器时更容易区分。

信息齐全后，Agent 再次调用 `remote_setup`，工具会自动：

- 生成本机工作区的 `.ssh-mcp-workspace.json`；提供 `bindingName` 时生成独立的 `.ssh-mcp-workspace.<名称>.json`。
- ZCode 路径只生成绑定与连接配置，**不写项目 `.zcode/config.json` 的 hook 或 MCP 条目**（全新项目不创建 `.zcode` 目录），也不要求项目钩子信任；ZCode 的工具、恢复提示与唤醒由插件全局 MCP（`ssh-mcp-workspace`）和插件级 hook 提供。插件全局 MCP 从请求 `workspace_path`/`cwd` 自动发现这些绑定配置。
- 指定 `clients: ["zcode", "codex"]` 时接入 Codex 的 `.codex/config.toml` 和 `.codex/hooks.json`；包含 `"agy"` 时，每个绑定在 `.agents/plugins/ssh-workspace-*/` 生成自己的工作区插件。AGY 对外名称超过 17 位时，改用 `ssh-` 加 13 位短标识，MCP 仍以 `_workspace` 结尾。目录和钩子命名空间保留原名，工具以 setup 和恢复提示中的服务名为准。会话规则注入默认关闭。
- 操作指引由工作区 MCP 的 `remote_help` 按需提供，不再生成本机 markdown。插件模式返回插件专用指引（`remote_bash`/共享等待服务/扩展唤醒/传输服务托管），旧工作区 MCP 指引保留 Codex/AGY 与未迁移旧项目流程。
- 在直接提供私钥路径／SSH agent 的模式下，生成 `.ssh-mcp-connection.json`（命名绑定为 `.ssh-mcp-connection.<名称>.json`）；只记录连接参数，不复制私钥。建议把 `.ssh-mcp-*.json` 与 `.agents/plugins/ssh-workspace-*/` 加入本项目 `.gitignore`——它们含本机路径或认证参数，不宜入库（setup 不代改 .gitignore）。旧版本曾生成的 AGENTS.md / CLAUDE.md / SSH-WORKSPACE-GUIDE.md，若内容仍与已知生成文本一致，会在重新 configure 时自动回收并在返回中报告；用户改过的文件保留不动。
- 如果检测到项目里仍有旧 setup 写入的 `ssh-workspace-*` MCP 或 `recovery.js`/`session-start.js` hook，返回会提示用 `remote_setup action="migrate_zcode"` 预览并确认清理；不会自动删除非归属条目。

不需要手工运行 setup 脚本。成功返回中的 `sshVerified=false` 表示**配置已准备好，但还没有验证远端连接**。

ZCode 插件模式下无需重新打开项目或确认项目钩子信任；新会话中让 Agent 调用 `remote_workspace` 验证 SSH、Python 和远端目录，再读取远端规则。Codex 需要重开项目并完成项目 MCP/钩子信任（`/hooks` 与项目信任）；AGY 在项目重开或新开会话后自动发现 `.agents/plugins/ssh-workspace-*/`，按其流程确认。

setup 服务负责绑定的创建与维护；ZCode 日常文件和任务操作使用插件全局 MCP（`remote_workspace`/`remote_bash`/`remote_read`/...），Codex/AGY 与旧项目使用各自工作区 MCP 与恢复钩子。

完成绑定并确认工作区工具可用后，可在 ZCode/Codex/AGY 的 MCP 配置中停用 setup 服务，减少常驻工具上下文。需要新增绑定、查看或更新配置、移除绑定时再启用；ZCode 保留插件全局工作区 MCP 与插件 hook，Codex/AGY 保留生成的项目 MCP 与恢复钩子。

**会话规则与技能注入**：已有绑定先 `inspect`，再带 `revision` 执行 `update`，传入 `sessionStart: { enabled: true }` 即开启远端 `AGENTS.md` 和 `.agents/skills` 目录注入；ZCode 还读取远端 `.zcode/skills`。技能只注入名称、描述和路径，使用时再读 `SKILL.md`。同一个开关可随时关闭，下一次 `SessionStart` 生效，已注入内容不会从旧对话撤回。每绑定独立设置；增加 Codex 或 AGY 接入时同次更新 `clients`（例如 `["zcode", "codex", "agy"]`）。Codex 需完成项目与钩子信任；ZCode 插件模式由插件级 `SessionStart` hook 注入（免项目信任，真实 ZCode Desktop 4.2.1 行为待人工验收，旧版项目 hook 路径仍存在）；AGY 在项目重开或新开会话后自动发现 `.agents/plugins/ssh-workspace-*/`。预算、失败和版本边界见 [会话注入说明](docs/design/session-start-context.md) 与 [AGY 适配说明](docs/design/agy-adapter.md)。

### 注册 AGY 全局 setup 插件

在解压后的 Windows 离线包根目录运行。第一行仅预览，第二行安装；不需要 npm 或联网：

```powershell
.\runtime\node.exe .\scripts\install-agy-plugin.mjs --dry-run
.\runtime\node.exe .\scripts\install-agy-plugin.mjs
```

默认安装到 `~/.gemini/config/plugins/ssh-mcp-server/`，提供 `ssh-mcp-server_setup`、`ssh-mcp-setup` 技能与绿色矢量图标，不改写全局 `config.json`。从离线包使用包内 `runtime/node.exe` 安装且未指定 `--node` 时，会将 Node 可执行文件一并复制到插件的 `runtime/`（只管理该可执行文件，不动目录内其他文件），移走或删除离线包源目录不影响已装插件启动；也可用 `--node <path>` 指定外部 Node，用 `--config-file <path>` 指定连接库。源码开发者可在已构建的工作树运行 `node scripts/install-agy-plugin.mjs`。

自选 `--target <dir>` 时，请使用与安装源互不包含的独立目录。安装器拒绝链接、联接和其他插件的非空目录。升级会替换插件的 `build/`、生产依赖和自管文件，保留用户在技能目录内新增的文件。安装后，让 AGY 调用 `remote_setup` 并传入 `clients: ["agy"]` 完成项目绑定。

**停用与重新启用**：从绑定的 `clients` 移除 `agy` 后，自定义 MCP 或钩子仍需清单时，插件会保留；再次启用会补回空闲的工作区服务和钩子位置。若只剩自己的文件，setup 会删掉三份生成配置，报告保留目录；再次启用前请先把这些文件移出，而不要覆盖非空的无清单目录。真实 AGY 桌面和 CentOS 7 的日常操作仍待人工验收。

## 5. 添加更多绑定与解除目录边界

同一个本机项目可以同时连接多个远端目标：

- 同一台服务器的不同目录（如主代码库和测试目录），或不同服务器各一个目录。
- 再次调用 `remote_setup` 时提供 `bindingName`（小写字母、数字、连字符，如 `eda-tests`），并为该绑定单独选择连接、远端目录和状态目录。
- ZCode 插件全局 MCP 按工作区发现所有绑定：只有一个有效绑定时自动选中，多个绑定时工具要求 `binding`（绑定名或 `workspaceId`）；先调用 `remote_bindings` 查看列表，服务状态与任务列表可通过 `remote_service` 查询。Codex/AGY 每个绑定仍有独立的 MCP 服务名和恢复钩子；恢复信息与任务归属按当前对话、当前绑定隔离，不会串任务。

不提供 `bindingName` 的首次绑定保持原有文件名和行为，已有任务不受影响。

**移除绑定**：某个绑定不再使用时，让 Agent 先 `inspect` 拿到 revision，再执行 `action: "remove"`（或用 `node scripts/setup-workspace.mjs --workspace <profile> --remove`，先预览再带 revision 执行）。移除是纯本地操作、不连 SSH：该绑定仍有未确认任务或传输时会被硬拒绝，需先逐个确认；通过后删除 profile、生成的连接文件和本机状态目录，并摘除属于该绑定的 Codex/AGY 工作区条目与旧版 ZCode 条目（ZCode 插件模式没有项目 hook/MCP 条目；插件全局 MCP 自动停止发现已删除 profile），其他绑定与自有配置不受影响，外部 SSH 配置永不删除。远端状态目录只报告路径供手工清理。

**目录边界**默认开启：文件工具只能访问远端工程目录内的路径。如果明确希望让文件工具访问远端任意绝对路径（例如要同时改工程目录之外的配置文件），在 setup 时向 Agent 明确说明"不限制目录"，Agent 会以 `directoryScope: "unrestricted"` 记录该选择；无边界绑定的默认执行目录通常建议填远端 home（如 `/home/user`）。解除边界**不会**取消读取凭据、已读区间、外部变更检查等保护；SSH 配置中显式写明的 `allowedRemotePaths` 仍会继续生效。未说明时一律按默认受限处理，不会隐式放开。

## 6. 日常怎么用

ZCode 插件全局工作区 MCP 与旧工作区 MCP（Codex/AGY/未迁移旧项目）都提供 `remote_help`：零参数返回当前工作区的完整使用指引（工作流顺序、后台任务、恢复与确认规则）。它是纯本地静态文本，不连 SSH，连接异常时同样可调用；Agent 拿不准工作流规则时应先调它，server instructions 中也有引导。插件模式指引使用 `remote_bash`、共享等待服务、扩展唤醒与传输服务托管；旧工作区指引保留各宿主的 CLI 后台等待流程。

ZCode 插件模式中，工具调用的会话身份由请求 `_meta.session_id` 自动推断（包括子代理），`sessionId` 只在宿主未提供时补充，冲突会被拒绝；旧工作区 MCP（Codex/AGY/旧项目）继续使用恢复钩子提供的真实会话标识，不要猜测或借用其他会话。

### 文件读取与连续编辑

可以直接告诉 Agent：

> 读取远端 src/example.py 的第 100–150 行，用 remote_edit 修改目标代码。后续编辑使用上次返回的新 readToken。

`remote_read` 支持指定行区间、字节续读和截断标记。**成功的 remote_edit 会返回新凭据，下一次编辑无需重复 read。**

`remote_edit` 省略 `readToken` 时，自动使用当前会话、当前文件的最新读取凭据；已读范围、版本和过期保护继续生效。显式传入凭据时必须原样复制，错误值不会自动回退。并行请求需要基于同一已读版本时，显式传入同一凭据。

每条 `edits` 项可设置 `replace_all: true`，只替换该凭据已读范围内的全部命中，返回实际替换数量与字节范围；默认仍要求全文件唯一匹配。同一会话对同一文件的不重叠编辑可以并行发出，旧凭据在 10 分钟有界历史内自动映射；重叠或历史失效时要求重读。后续优先使用最新凭据，具体参数与边界见 [使用说明](docs/design/usage.md#已读范围全部替换与同文件并行编辑)。

新签发的 `readToken` 使用 `r_` 加 12 个随机字符，共 14 个字符；已有的 32 位旧凭据仍可续用。Agent 显式传入凭据时必须原样复制，不根据示例自行生成或截短。升级时重启共用同一绑定的旧版 MCP 进程，避免旧执行器收到不支持的短编号。校验与兼容边界见 [短读取凭据规格](docs/design/short-read-token-spec.md)。

保护仍然有效：未读部分不能直接编辑，外部修改会使凭据失效，整文件覆盖须显式声明并绑定观察版本。若返回 `written=true` 且 `rereadRequired=true`，说明编辑已经提交但凭据更新未确认，应重新读取当前内容，不能盲目重复编辑。

### 移动、删除与目录管理

没有专用的移动/删除/建目录工具（remote_move 等已移除）。这些操作直接用远端 Shell 完成：

> 请用 remote_bash 在远端执行 `mv src/old.py src/new.py`（intent 说明目的），完成后核对结果。

旧工作区项目可用恢复钩子提供的 job CLI 在远端运行同一命令。**Shell 移动删除不设 readToken 保护**，也不检查已读范围或文件版本；防误操作依靠操作规范与宿主的命令审查。这不代表任何未来删除请求自动获授权——实际操作仍需遵循当前任务范围和用户指令。文件读取、精确编辑与版本覆盖的保护不受影响。

### 后台构建与完成回传

ZCode 插件模式（推荐）：

> 请用 remote_bash 在远端运行 make build，主回合先返回；收到完成唤醒后检查退出结果和日志，再确认处理。

Agent 调用 `remote_bash`（第一参数 `intent`，第二参数 `command`），登记并启动持久远端任务后立即返回 `jobId`，主回合结束，不需要设置原生后台 Shell `run_in_background: true`，也不启动 `ssh-mcp-job run` 等待器。共享等待服务观察任务；插件扩展在会话空闲时发送一条短提醒，不把任务明细写进输入队列。Agent 收到唤醒后核对状态、读取日志并处理结果，再调用 `remote_ack`；一次处理多项结果时用 `jobIds` 批量确认，确认成功后任务从 `remote_pending` 移除。`remote_wait` 仅用于最多 10 秒的短观察，不替代完成投递。

会话忙碌或等待审批时，结果先记入账本。你主动发消息时，插件全局 `UserPromptSubmit` 钩子将未确认结果随本轮带入，失败优先，跨绑定合计最多 10 条、8 KiB。超出部分只报数量，可用 `remote_pending` 和 `remote_service action=list` 查询。即使你不发消息，扩展也会在确认空闲后主动提醒。同一会话只允许一条提醒在途；若无法确认上一条的状态，就保留结果等下次输入，不盲目重发。

Codex、AGY 与未迁移旧项目：使用恢复钩子提供的真实 `sessionId` 与 job CLI 入口，按各自宿主后台流程运行 `run`/`wait`（Codex 本机命令会话续读，AGY `run_command` 异步通知与 `manage_task`，旧 ZCode 工作区原生后台 Shell）；CLI 自动 ensure 共享等待服务，结果仍按既有 `task-result` 格式交接并 `remote_ack`。旧工作区接入不再是 ZCode 的主流程，新项目请使用插件 `remote_bash`。

共享等待服务管理：`ssh-mcp-job service ensure|status|list|stop|reap` 可无 workspace/session 参数运行；`service list` 支持 `--workspace-id`/`--binding`/`--session` 过滤；`service stop` 支持 `--drain`/`--force`，不取消远端任务/传输；`service reap` 清理过期注册、死端点、旧等待器与失效传输驱动并保护 PID 复用。MCP 的 `remote_service` 只读查询 `status`/`list`。服务状态目录 `~/.ssh-mcp-agent/service/` 保存发现信息、令牌、观察登记、完成事件与传输登记；空闲 5 分钟自动退出，退出不删除任务与账本。

### 重启后继续原任务

ZCode 插件/共享服务：关闭 ZCode、会话去激活或 MCP 退出后，远端任务继续运行；共享等待服务在存活时继续观察并写完成事件账本，扩展在线时按原会话唤醒（已去激活/冷会话是否拉起新轮仍待 ZCode Desktop 4.2.1 实测）。重新进入**原对话**发送：

> 继续。请检查恢复信息中的未确认任务与传输，按原编号查询或接续，不要重新执行原命令。

`UserPromptSubmit` 插件 hook 会离线提供真实会话标识、绑定、未确认任务、待恢复完成事件与待处理传输（不连 SSH）；冷会话若未被自动唤醒，事件保留在账本并由该恢复提示或 `remote_pending` 接管。只启动 ZCode、尚未继续原对话时，不保证自动唤醒。

Codex/AGY/旧项目：恢复钩子继续提供真实对话标识与待处理任务/传输；用原 `jobId` 执行 `wait` 接回，不能重新 `run` 原命令。

### 停止任务

> 请取消这个远端任务，并核实它已结束。

取消需调用 `remote_cancel` 或 job CLI 的 cancel。关闭本机等待程序、停止共享服务、SSH 断开和等待超时都不等于取消远端任务。

### 大文件传输的后台等待与取消

大文件上传/下载（`remote_upload` / `remote_download`，或 job CLI 的 `transfer start`）返回持久传输编号；启动返回 `preparing`/`transferId` 不代表完成。后台传输驱动由共享等待服务托管，MCP 与 CLI 不再派生独立驱动进程；传输不进入扩展唤醒完成事件账本。

ZCode 插件模式中，用对应工具的 `action=status`/`resume`/`ack`，或按需运行 CLI（CLI 自动 ensure 服务，按当前宿主命令工具等待）：

```text
node <安装目录>/build/cli/job.js transfer wait --transfer-id <传输编号> --workspace <配置文件> --session <会话标识>
```

`Stop`/`UserPromptSubmit` 会发现待处理传输并写入服务登记、ensure 服务接管；恢复提示会列出未确认传输与接续指引。等待器静默驱动至完成，只在结束时输出一行结果（不逐块报告进度）；断线自动退避重试。ZCode 重启或服务恢复后用同一编号继续（只补未确认数据），不要对同一目标重新 `start`。Codex/AGY/旧项目继续按恢复钩子与当前宿主后台流程运行同一 CLI。

取消传输用 `action=cancel` 或 `transfer cancel`：确认停止后，未提交的临时数据立即释放；已完成的提交不回滚。处理完结果后同样用 `action=ack` / `transfer ack` 确认。

## 7. 常见问题

| 现象 | 处理方式 |
|---|---|
| 找不到 remote_move / remote_delete / remote_mkdir / remote_rmdir | 这些工具已移除，改用远端 Shell 命令（ZCode 插件用 `remote_bash` 执行 mv、rm、mkdir 等）；Shell 侧不设 readToken 保护 |
| 只有 remote_setup，没有文件工具 | ZCode 插件模式：完全退出后从 `ZCode-Offline.cmd` 启动，检查两个 MCP 的注册和插件启用状态，在新会话中调用 `remote_bindings`；Codex/AGY 模式：完成 setup，打开项目，检查生成的工作区 MCP 是否启用 |
| 主回合被后台等待挂住或没有完成唤醒 | ZCode 插件模式用 `remote_bash`（不要再用原生后台 Shell/`ssh-mcp-job run` 等待器）；检查共享服务 `ssh-mcp-job service status`、扩展是否已授权 `sessions.write`、完成事件是否在 `service list`/`remote_pending` 中待恢复 |
| 首条消息没有恢复信息 | ZCode 插件模式检查插件已启用、绑定配置在项目根存在、`UserPromptSubmit` 服务状态；旧工作区/Codex/AGY 检查项目钩子信任是否确认。不要让 Agent 猜 sessionId |
| 旧项目仍出现重复 hook/旧 ssh-workspace MCP | 用 `remote_setup action="migrate_zcode"` 先预览再按 revision 清理；只移除归属旧条目 |
| 返回 SETUP_CONFLICT | 检查已有工作区配置是否指向另一个目标或存在同名服务；迁移过期 revision 需重新预览，不要直接覆盖旧配置 |
| 返回 FILE_CONFLICT | 文件发生变化，重新读取；连续 edit 应使用最新返回的 readToken |
| 返回 READ_REQUIRED | 当前凭据没有覆盖要修改的内容；补读相应区间或整个文件 |
| 返回 unknown | 无法确认远端执行状态；检查状态与日志，不自动重跑可能有副作用的命令；唤醒/传输 unknown 结果由恢复提示处理，不自动重发 |
| 返回 SERVICE_VERSION_BUSY | 共享服务仍在排空旧版本的任务/事件/传输；等待排空后用新客户端再次 ensure，不要并行强杀或启动第二实例 |
| 服务注册/端点残留或不确定服务状态 | 运行 `ssh-mcp-job service status`、`service list`；确认无活跃工作后可 `service stop`/`service reap`，不要手工按 PID 杀进程 |
| Python 不可用 | 核对远端 pythonPath；本项目要求 Python 3.6+，不会自动安装 Python |

## 8. 升级

**ZCode 插件模式**：

1. 先停掉共用本机状态目录与绑定状态的旧 MCP 进程、CLI 命令和传输任务；共享等待服务空闲时会自动切换版本，忙碌时会排空并返回 `SERVICE_VERSION_BUSY`，排空后由新客户端拉起。关闭 ZCode 不保证结束脱离服务，升级前用 `ssh-mcp-job service status`/`service stop` 核实。
2. 在线用户刷新原 Git 市场并更新插件；若曾在同版本装过源码副本，核对来源后从原市场重装预构建版。离线用户退出 ZCode（含托盘），将旧解压目录改名备份，把新版完整解压到原路径，双击 `ZCode-Offline.cmd` 确认升级。遇到同名市场来自其他位置、已禁用、高版本或同版本缓存内容不符时，安装器停止；请在插件管理页核对来源，确认后再决定是否移除旧版和原市场。
3. 保留本机绑定配置、SSH 配置及本机/远端任务状态目录；旧 profile 与任务编号继续可用。若项目仍有旧版 `.zcode/config.json` 工作区 hook/MCP，按提示用 `migrate_zcode` 预览后清理。
4. 重启 ZCode/新会话加载新插件构建与 hook 目录；原对话中按恢复提示继续原任务/传输。

**离线包 / Codex / AGY / 旧项目**：

1. 先退出共用本机状态目录的所有相关 MCP 进程、job CLI、共享服务与传输任务，确认无活跃等待/驱动后再切换版本。
2. 备份旧包，将新版完整解压到**原安装目录**，不要在插件缓存中构建。
3. 保留本机工作区配置、SSH 配置，以及本机和远端任务状态目录。
4. **升级已有 AGY 项目**：对每个绑定调用 `remote_setup` 的 `inspect`，再用 `update` 传回相同的完整 `clients` 和当前 `revision`。也可在新离线包根目录运行 `runtime/node.exe scripts/setup-workspace.mjs --workspace "<绑定配置绝对路径>"` 预览，加 `--apply` 刷新注册。无需改名或搬迁目录。原来过长的插件名会缩短，若有自定义工具引用请同步更新。
5. 重启客户端/MCP，在原对话中继续跟进任务；旧版项目钩子/项目 MCP 若仍在，按宿主流程确认或迁移。

安装目录不变时，现有入口路径可继续使用。若更换安装目录，需要同步更新 setup MCP、已生成的项目 MCP 和恢复钩子的程序路径；ZCode 插件模式由插件根 `.mcp.json`/扩展包装器解析路径，无需改项目配置。旧 ZIP 和已经解压的旧程序不会自动升级。

**Windows 升级**：新版使用操作系统管理的命名管道来串行执行本机维护和空间账本操作。旧版只认锁文件，新旧进程使用同一个状态目录时无法互斥。退出共用该目录的所有进程与共享服务后再切换版本。新版可原样沿用状态目录，忽略遗留的锁文件；共享服务状态目录默认在 `~/.ssh-mcp-agent/service/`。

**Windows 回退**：同样先退出共用状态目录的进程与服务。若旧版被遗留锁文件阻塞，确认共用该目录的所有 MCP、job CLI、传输驱动与共享服务均已退出后，将遗留的 `maintenance.lock` 或 `ledger/ledger.lock` 移出该工作区的本机状态目录，再启动旧版。保留账本、维护记录和其他状态数据。

远端辅助程序会按内容摘要部署新版本；升级 Windows 包不要求手工覆盖 Linux 脚本。

## 9. 当前范围

- 首版是非交互式 Shell：不提供 stdin 交互或 PTY。
- 专用文件操作上限 16 MiB；文件读取有独立的输出截断保护。
- 内置搜索是 Python 字面量匹配，不模拟 rg 的正则与 .gitignore；远端 rg 需要目标机自行具备。
- 普通 Shell 一直不做工作区目录沙箱；文件工具的目录边界默认开启，只有用户显式选择才解除，解除后其余文件保护仍然生效。
- 多绑定共享同一对话上下文，但任务登记与恢复按绑定隔离；ZCode 插件全局 MCP 在单绑定时自动选中、多绑定时要求显式 `binding`。
- ZCode 4.2.1 随附 CLI 已验证插件安装和双 MCP 注册。真实桌面的扩展授权、冷会话唤醒与 CentOS 7 端到端操作仍待人工验收。详见 [规格](docs/design/plugin-wake-service.md) 与 [验收清单](docs/design/plugin-wake-service-acceptance.md)。
- 已有本机 ZCode + CentOS 7 VM 的人工验收，以及新 setup、连续编辑的自动验证；用户已于 2026-09-14 人工验收通过 v2.0.0 全部功能。

进一步说明：[详细使用指南](docs/design/usage.md) · [接口契约](docs/design/contracts.md) · [验证进度](docs/design/progress.md) · [ZCode 插件验收清单](docs/design/plugin-wake-service-acceptance.md)。

## 开发与打包

在 Windows x64 构建机的干净工作树，用当前维护版 Node 和 npm 执行（先创建 `D:/Packages`，下列两个输出目录必须不存在）：

```powershell
npm ci
npm test
npm.cmd run package:offline -- --output D:/Packages/ssh-mcp-preview --market-output D:/Packages/zcode-preview
```

`package:offline` 先构建独立入口，再用 esbuild 将插件依赖内联到共享 JS 文件。把 `ssh-mcp-preview` 的完整内容压缩为离线 ZIP，保留隐藏文件。外层含当前 Node、生产依赖、文档和 SHA-256 清单。插件内不含 Node、原生加速模块或 `node_modules`，保留 ssh2 在 Windows 使用的 Pageant 桥接程序。

可选的 `--market-output` 把本次离线包内的**同一个插件目录**封装成市场 ZIP，并在独立目录生成带 SHA-256 的候选 `marketplace.json`，不会上传或更改仓库市场。先验证离线成品，发布对应版本的 ZIP 并核对后才能切换在线市场。开发时可用 `npm.cmd run build:zcode -- --output <新目录>` 单独检查插件，不作为另一套发行包。

保留原版同步模式，可通过 `build/index.js --help` 查看入口；它不承担本工作区模式的持久任务保证。
