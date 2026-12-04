# SSH MCP 工作区

在 Windows 上运行 ZCode、Codex 或 Antigravity（AGY），通过 SSH 操作 Linux 工程。支持受保护文件编辑、后台任务完成回传，以及客户端重启后继续跟进原任务。下方以 ZCode 的首次接入为例，Codex、AGY 与多宿主配置见 setup 与会话注入说明。

这是 [ONEGAYI/ssh-mcp-server](https://github.com/ONEGAYI/ssh-mcp-server) 维护的 fork，基于 [classfang/ssh-mcp-server](https://github.com/classfang/ssh-mcp-server)。本文介绍本 fork 的离线预览包与 MCP 引导接入；上游 npm 发行版不代表包含这些新增能力。

## 大文件传输

MCP 的 `remote_upload` / `remote_download` 先在本机登记并返回 `preparing` 与 `transferId`，摘要计算和传输由独立后台进程执行。启动返回不代表传输完成；首次准备下载时 `totalBytesKnown=false`，不能把未知总量按零字节完成处理。

用恢复钩子提供的真实会话标识，执行 `ssh-mcp-job transfer wait --transfer-id {{原传输编号}} --workspace {{配置文件}} --session {{真实会话标识}}`，挂接完成通知。ZCode 使用原生后台 Shell；Codex 使用命令会话持续读取结果；AGY 使用 `run_command` 异步通知与 `manage_task`。CLI 的同步 `transfer start` 仍可使用，也应遵循当前宿主的后台等待流程。

MCP 上传、下载使用默认分块大小和驱动预算。需要自定义时，使用 CLI `transfer start` 的 `--chunk-size {{字节数}}` / `--budget {{毫秒数}}`，或 `transfer resume` 的 `--budget {{毫秒数}}`。MCP 不再接收 `chunkSize` / `budgetMs`，旧调用仍传这些参数时会提示改用 CLI。

启动超时或编号丢失时，调用 `remote_transfer_pending`（无需 SSH），或 CLI `transfer pending` 找回原编号；不要重复创建传输。结果处理完成后按返回的 `nextAction` 执行 `ack`。`pending` 表示尚未确认结果，已经完成的传输也会列出。

本机路径须位于工作区或 SSH 配置的 `allowedLocalPaths` 内。工作区外的临时包应移入工作区暂存目录，或配置明确的允许根目录。Windows Git Bash 的 GNU tar 归档路径用 `/c/...` 等 MSYS 路径，或加 `--force-local`，避免把盘符冒号识别成远端主机前缀。

v2.4.0 中，Windows 状态文件替换持续受阻会返回 `paused`，保留数据与原编号。解除访问问题后按原编号恢复，暂停结果不能 `ack`；旧 `failed` 的 `resume` 只返回原失败结果。取消文件传输使用对应上传/下载工具的 `action=cancel`，`remote_cancel` 用于命令任务。

详细流程与旧传输兼容说明见 [usage.md](docs/design/usage.md)。真实 ZCode / Codex 与 CentOS 7 内网验收待完成。

## 1. 使用前准备

| 位置 | 需要什么 |
|---|---|
| Windows | 已配置可用模型的 ZCode 或 Codex，以及本项目离线包；包内自带 Node.js 和运行依赖 |
| Linux | 可通过 SSH exec 连接，已有 Bash 和 Python 3.6+，工程目录及状态目录可写 |
| 网络 | Windows 能通过 SSH 访问 Linux；Linux 不需要访问外网 |

Linux 不需要安装 ZCode、Node.js 或手工部署本项目。首次远端操作时，Windows 会通过 SSH 自动上传 Python 辅助脚本、创建状态目录，无需 root。

**离线包不包含 ZCode、模型或 Linux Python。** 若 Linux 只有 Python 2.7，需要先准备兼容该机器的 Python 3.6+，再提供其绝对路径。

## 2. 解压到固定位置

例如将包内文件放到 `D:/Tools/ssh-mcp`。这个目录下应直接包含：

| 路径 | 用途 |
|---|---|
| `README.md` | 本使用说明 |
| `runtime/node.exe` | Windows Node.js |
| `build/index.js` | MCP 入口 |
| `examples/` | 可复制的 MCP 配置模板 |
| `docs/` | 详细使用说明和验证记录 |
| `MANIFEST.json` | 包内文件的 SHA-256 校验清单 |

另外选一个**已经存在的本机项目目录**，例如 `D:/RemoteWork/my-project`，用 ZCode 打开它。这个目录保存接入配置；真正的源码仍在 Linux，不会自动同步到 Windows。

## 3. 添加一份 setup MCP 配置

在 **ZCode → 设置 → MCP 服务 → 完整配置** 中添加下面的内容，按实际安装位置修改两处路径：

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

模板见 [examples/zcode-setup.json](examples/zcode-setup.json)。合并到已有配置中，保留其他服务和设置。

## 4. 让 Agent 完成首次 setup

在 ZCode 对话中发送：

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

使用密码或加密私钥口令时，在 Windows 本机的 SSH JSON 配置中填写，再告诉 Agent 配置文件路径和连接名。**不要把密码、口令或私钥内容发进对话。** 密码认证的最小配置示例：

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
- 默认合并 ZCode 项目 `.zcode/config.json`；指定 `clients: ["zcode", "codex"]` 时同时接入 Codex 的 `.codex/config.toml` 和 `.codex/hooks.json`。包含 `"agy"` 时，每个绑定在 `.agents/plugins/<插件名>/` 生成自己的工作区插件，MCP 服务名为 `<插件名>_workspace`。自动生成的名称不变；若显式 ID 含大写字母或下划线（如 `Lab_1`），AGY 插件名转为小写连字符形式并带短哈希，以 setup 返回和恢复提示中的服务名为准。每个绑定独立登记恢复钩子，会话规则注入默认关闭。
- 操作指引由工作区 MCP 的 `remote_help` 按需提供，不再生成本机 markdown。
- 在直接提供私钥路径／SSH agent 的模式下，生成 `.ssh-mcp-connection.json`（命名绑定为 `.ssh-mcp-connection.<名称>.json`）；只记录连接参数，不复制私钥。建议把 `.ssh-mcp-*.json` 与 `.agents/plugins/ssh-workspace-*/` 加入本项目 `.gitignore`——它们含本机路径或认证参数，不宜入库（setup 不代改 .gitignore）。旧版本曾生成的 AGENTS.md / CLAUDE.md / SSH-WORKSPACE-GUIDE.md，若内容仍与已知生成文本一致，会在重新 configure 时自动回收并在返回中报告；用户改过的文件保留不动。

不需要手工运行 setup 脚本。成功返回中的 `sshVerified=false` 表示**配置已准备好，但还没有验证远端连接**。

重新打开指定的本机项目（如果新工具尚未出现），并确认 ZCode 提示的**首次项目钩子信任**。随后让 Agent 调用 `remote_workspace` 验证 SSH、Python 和远端目录，再读取远端规则。

setup 服务负责绑定的创建与维护；日常文件和任务操作使用它生成的项目 MCP。

完成绑定并确认工作区工具可用后，可在宿主的 MCP 配置中停用 setup 服务，减少常驻工具上下文。需要新增绑定、查看或更新配置、移除绑定时再启用；保留已生成的项目 MCP 和恢复钩子。

**会话规则与技能注入**：已有绑定先 `inspect`，再带 `revision` 执行 `update`，传入 `sessionStart: { enabled: true }` 即开启远端 `AGENTS.md` 和 `.agents/skills` 目录注入；ZCode 还读取远端 `.zcode/skills`。技能只注入名称、描述和路径，使用时再读 `SKILL.md`。同一个开关可随时关闭，下一次 `SessionStart` 生效，已注入内容不会从旧对话撤回。每绑定独立设置；增加 Codex 或 AGY 接入时同次更新 `clients`（例如 `["zcode", "codex", "agy"]`）。Codex 需完成项目与钩子信任；ZCode 按用户已确认可用的 3.14.x 项目钩子验收；AGY 在项目重开或新开会话后自动发现 `.agents/plugins/ssh-workspace-*/`。预算、失败和版本边界见 [会话注入说明](docs/design/session-start-context.md) 与 [AGY 适配说明](docs/design/agy-adapter.md)。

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
- 每个绑定有独立的 MCP 服务名和恢复钩子；恢复信息只会列出属于当前对话、当前绑定的任务，不会串任务。

不提供 `bindingName` 的首次绑定保持原有文件名和行为，已有任务不受影响。

**移除绑定**：某个绑定不再使用时，让 Agent 先 `inspect` 拿到 revision，再执行 `action: "remove"`（或用 `node scripts/setup-workspace.mjs --workspace <profile> --remove`，先预览再带 revision 执行）。移除是纯本地操作、不连 SSH：该绑定仍有未确认任务或传输时会被硬拒绝，需先逐个确认；通过后摘除 MCP 条目与恢复钩子、删除 profile、生成的连接文件和本机状态目录，其他绑定与自有配置不受影响，外部 SSH 配置永不删除。远端状态目录只报告路径供手工清理。

**目录边界**默认开启：文件工具只能访问远端工程目录内的路径。如果明确希望让文件工具访问远端任意绝对路径（例如要同时改工程目录之外的配置文件），在 setup 时向 Agent 明确说明"不限制目录"，Agent 会以 `directoryScope: "unrestricted"` 记录该选择；无边界绑定的默认执行目录通常建议填远端 home（如 `/home/user`）。解除边界**不会**取消读取凭据、已读区间、外部变更检查等保护；SSH 配置中显式写明的 `allowedRemotePaths` 仍会继续生效。未说明时一律按默认受限处理，不会隐式放开。

## 6. 日常怎么用

每个绑定的工作区 MCP 都提供 `remote_help`：零参数返回该工作区的完整使用指引（工作流顺序、后台任务、恢复与确认规则）。它是纯本地静态文本，不连 SSH，连接异常时同样可调用；Agent 拿不准工作流规则时应先调它，server instructions 中也有引导。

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

> 请用后台任务在远端执行 `mv src/old.py src/new.py`，完成后核对结果。

**Shell 移动删除不设 readToken 保护**，也不检查已读范围或文件版本；防误操作依靠操作规范与 ZCode 的命令审查。这不代表任何未来删除请求自动获授权——实际操作仍需遵循当前任务范围和用户指令。文件读取、精确编辑与版本覆盖的保护不受影响。

### 后台构建与完成回传

> 请通过原生后台 Shell 在远端运行 make build，主回合先返回；收到完成通知后检查退出结果和日志，再确认处理。

Agent 使用恢复钩子提供的 job CLI，并设置 ZCode 原生 Shell 的 `run_in_background: true`。仅在命令后加 `&` 不等同于这条完成回传链路。

任务完成后，Agent 核对 `task-result`，必要时读取日志，再调用 `remote_ack`。一次处理了多项结果时，用 `jobIds` 批量确认。确认成功的任务会从 `remote_pending` 列表移除。

### 重启后继续原任务

关闭 ZCode 后，远端任务继续运行。重新进入**原对话**，发送：

> 继续。请检查恢复钩子中的任务，用原任务编号 wait 接回等待，不要重新 run 原命令。

恢复钩子会提供真实对话标识和未处理任务。只启动 ZCode、尚未继续原对话时，不保证自动唤醒。

### 停止任务

> 请取消这个远端任务，并核实它已结束。

取消需调用 `remote_cancel` 或 job CLI 的 cancel。关闭本机等待程序、SSH 断开和等待超时都不等于取消远端任务。

### 大文件传输的后台等待与取消

大文件上传/下载（`remote_upload` / `remote_download`，或 job CLI 的 `transfer start`）返回持久传输编号；单次预算内未传完时，用原生后台 Shell 运行等待器：

```text
node <安装目录>/build/cli/job.js transfer wait --transfer-id <传输编号> --workspace <配置文件> --session <会话标识>
```

等待器静默驱动至完成，只在结束时输出一行结果（不逐块报告进度）；断线自动退避重试。ZCode 重启后用同一编号继续（只补未确认数据），恢复钩子也会列出未确认的传输。

取消传输用 `action=cancel` 或 `transfer cancel`：确认停止后，未提交的临时数据立即释放；已完成的提交不回滚。处理完结果后同样用 `action=ack` / `transfer ack` 确认。

## 7. 常见问题

| 现象 | 处理方式 |
|---|---|
| 找不到 remote_move / remote_delete / remote_mkdir / remote_rmdir | 这些工具已移除，改用远端 Shell 命令（后台任务执行 mv、rm、mkdir 等）；Shell 侧不设 readToken 保护 |
| 只有 remote_setup，没有文件工具 | 完成 setup，打开它返回的本机项目；必要时重新打开项目，检查生成的项目 MCP 是否启用 |
| 首条消息没有恢复信息 | 先检查首次钩子信任是否确认，再继续原对话；不要让 Agent 猜 sessionId |
| 返回 SETUP_CONFLICT | 检查已有工作区配置是否指向另一个目标或存在同名服务；不要直接覆盖旧配置 |
| 返回 FILE_CONFLICT | 文件发生变化，重新读取；连续 edit 应使用最新返回的 readToken |
| 返回 READ_REQUIRED | 当前凭据没有覆盖要修改的内容；补读相应区间或整个文件 |
| 返回 unknown | 无法确认远端执行状态；检查状态与日志，不自动重跑可能有副作用的命令 |
| Python 不可用 | 核对远端 pythonPath；本项目要求 Python 3.6+，不会自动安装 Python |

## 8. 升级

1. 退出共用本机状态目录的所有相关 MCP 进程、job CLI 和后台传输驱动。关闭 ZCode 不一定会结束已分离的后台传输驱动；等待这些驱动退出后再切换版本。
2. 将新包中的程序文件更新到**原安装目录**。
3. 保留本机工作区配置、SSH 配置，以及本机和远端任务状态目录。
4. 重启 ZCode/MCP，在原对话中继续跟进任务。

安装目录不变时，现有入口路径可继续使用。若更换安装目录，需要同步更新 setup MCP、已生成的项目 MCP 和恢复钩子的程序路径。旧 ZIP 和已经解压的旧程序不会自动升级。

**Windows 升级**：新版使用操作系统管理的命名管道来串行执行本机维护和空间账本操作。旧版只认锁文件，新旧进程使用同一个状态目录时无法互斥。退出共用该目录的所有进程后再切换版本。新版可原样沿用状态目录，忽略遗留的锁文件。

**Windows 回退**：同样先退出共用状态目录的进程。若旧版被遗留锁文件阻塞，确认共用该目录的所有 MCP、job CLI 和传输驱动均已退出后，将遗留的 `maintenance.lock` 或 `ledger/ledger.lock` 移出该工作区的本机状态目录，再启动旧版。保留账本、维护记录和其他状态数据。

远端辅助程序会按内容摘要部署新版本；升级 Windows 包不要求手工覆盖 Linux 脚本。

## 9. 当前范围

- 首版是非交互式 Shell：不提供 stdin 交互或 PTY。
- 专用文件操作上限 16 MiB；文件读取有独立的输出截断保护。
- 内置搜索是 Python 字面量匹配，不模拟 rg 的正则与 .gitignore；远端 rg 需要目标机自行具备。
- 普通 Shell 一直不做工作区目录沙箱；文件工具的目录边界默认开启，只有用户显式选择才解除，解除后其余文件保护仍然生效。
- 多绑定共享同一对话上下文，但任务登记与恢复按绑定隔离。
- 已有本机 ZCode + CentOS 7 VM 的人工验收，以及新 setup、连续编辑的自动验证；用户已于 2026-09-14 人工验收通过 v2.0.0 全部功能。

进一步说明：[详细使用指南](docs/design/usage.md) · [接口契约](docs/design/contracts.md) · [验证进度](docs/design/progress.md)。

## 开发与打包

在与目标 Windows 架构一致的联网 Windows 开发机安装依赖后：

```powershell
npm install
npm test
node scripts/package-offline.mjs --output D:/Packages/ssh-mcp-preview
```

`npm test` 会先构建。打包脚本使用现有 build 和 node_modules，**生成新的目录包，不自动生成 ZIP**；随后可以压缩整个输出目录。已有目标目录会被拒绝，避免覆盖旧包。

以后每次离线打包都会把本 README 放在包根目录，连同 docs、examples 和运行程序一起写入校验清单。包中不复制工作区 profile、SSH 凭据或测试产物。

分发一律使用上述离线包（含 Node 运行时与全部依赖，目标机无需联网与 npm install）；不提供轻量分发包（2026-09-14 确立的分发纪律，package-dist 已移除）。

保留原版同步模式，可通过 `build/index.js --help` 查看入口；它不承担本工作区模式的持久任务保证。
