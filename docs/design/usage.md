# SSH 远端工作区使用与验收

Windows 上的 ZCode 和 Codex 各安装一个插件，使用同一套远端文件、持久任务和传输工具。AGY 和旧项目可继续使用项目入口。本文对应本地双宿主构建，真实宿主与 CentOS 7 验收见[集成记录](v5-dual-plugin-acceptance.md)。

## 运行条件

- Windows：本机 Node.js 或离线包内的 `runtime/node.exe`；历史版本在 ZCode 3.11.2 随附运行时做过集成验证，ZCode Desktop 4.2.1 插件路径待人工验收。
- Linux：SSH exec、`/bin/bash`、已有 Python 3.6 以上版本、可写的用户状态目录。实际 VM 是 glibc 2.17 / Python 3.6.8。
- Linux 无需访问外网、安装 Node.js 或拥有 root 权限。辅助 Python 文件通过现有 SSH 上传，以内容摘要区分版本。
- 不支持仅有交互式 shell transport 的连接；配置须使用 exec。原版 SSH 配置中的认证、代理与命令限制继续复用。

<a id="settings-menu"></a>

## 让 Agent 查看和调整设置

在 Codex 或 ZCode 的项目会话中问“SSH MCP 哪些可以配置？”。内置的 `setup` 技能按全局偏好、服务器连接、项目与绑定、搜索、存储与清理、会话上下文、通知与唤醒、维护与迁移分类。可以直接说“把 lab 的搜索时间改为 5 秒”，不必先看菜单。若问的是“把命令转后台前的等待改为 5 秒”，则影响当前用户的两个插件，不限于 lab。

| 需求 | 插件 `remote_setup` 操作 | 生效和边界 |
|---|---|---|
| 看分类或可选项 | `catalog`，可选 `category` | 只读，不要求先绑定，不读连接库 |
| 命令等待偏好 | `inspect_global` → `update_global` 或 `reset_global` | 用刚查到的全局版本写入并回读；不是单条命令的执行时限 |
| 项目设置 | `inspect` → `update` 或 `reset` → `inspect` | 使用目标绑定的版本，`reset` 仅移除 `setting` 指定的一项覆盖 |
| 默认连接库 | 技能脚本查看、设置或忘记路径 | 不删除库、不切换已有项目 |
| 身份与权限 | 新绑定、迁移或本人授权 | 不用普通重置修改服务器、认证或宿主授权 |

有多个绑定时请指出目标。若其他进程已经修改配置，先重新查看再决定如何处理。独立 `--setup` 和旧工作区沿用原有接口。

## 配置一个工作区

### ZCode 插件（推荐主流程）

ZCode 在线 Git 市场引用已发布的 ZIP，Codex 使用同版完整离线包中的本地市场。不要混用同名市场或在日常账户下覆盖同版缓存。

Windows x64 内网电脑请完整解压离线包到固定目录，退出 ZCode（含托盘）后双击 `ZCode-Offline.cmd`，确认安装并在新会话中调用 `remote_setup`。本地市场指向 `plugins/ssh-mcp-server/`，插件内联 JS 依赖，外层提供便携 Node。启动器只修改新进程的 PATH；若系统没有 Node，每次均从启动器打开桌面。只有开发者源码安装需要按 `plugin-skills/setup/development.md` 构建，不适合离线主机。

首次使用可说：“用 setup 帮我接入 Linux，没有连接库就引导我创建。”技能在 `plugin-skills/setup/`，按需读取 `references/` 下的连接、绑定、策略、会话上下文、迁移与排障指引。连接库与项目绑定是两件事：`scripts/manage-connections.mjs` 在本机创建、追加、列出、改用途或移除库条目；`remote_setup` 负责项目引用和工作区设置。更改库条目需先预览，再带本次 revision 确认。多硬链接文件仅可列出，不自动改写。使用密码时由用户在独立终端输入，口令明文保存在本机 JSON，建议优先使用 agent。

插件只注册 `ssh-mcp-workspace`，包含 `remote_setup` 和 20 个日常工具：

- `remote_setup` 管理项目绑定和迁移，新 ZCode 绑定只写绑定和必要连接配置，不写项目级 MCP 或钩子。
- `ssh-mcp-workspace`（`build/core/plugin-zcode.js`）按工作区发现绑定配置与请求 `_meta.session_id` 推断会话；主命令入口是 `remote_bash`（第一参数 `intent`，第二参数 `command`），默认在启动后最多等 10 秒返回结果，否则保留 `jobId` 转后台；每用户单例共享等待服务观察任务，插件扩展在原会话空闲时经 `sessions.sendToSession` 唤醒，处理结果后用 `remote_ack` 确认。
- `PreToolUse` 在本插件 `remote_bash` 前预启动共享服务。插件级 `Stop`/`UserPromptSubmit` 负责有待办时补接与离线恢复提示（不连 SSH，无需工作区信任）；`SessionStart` 按每绑定 `sessionStart` 开关注入远端规则/技能，默认关闭。
- 传输（`remote_upload`/`remote_download`）的后台驱动由共享等待服务托管，不进入扩展唤醒完成事件账本；在原会话用 `remote_transfer_pending` 找回编号，用原工具查 `status`、按需 `resume`，处理终态后 `ack`。
- 旧项目迁移：`remote_setup action="migrate_zcode"` 无 revision 只预览，带同一 revision 确认后按 hooks→MCP 顺序清理归属旧条目；Codex/AGY、外来条目、profile、任务/传输状态与 SSH 配置保留。手动入口见 `scripts/setup-workspace.mjs --zcode-migration`。

### Codex 插件

按 [README](../../README.md) 从包内 `codex-market` 安装，不要把包根或插件子目录当 Codex 市场。插件从固定目录启动，用户审阅并信任本端钩子后，PreToolUse 为每次调用提供当前项目和会话。插件仅注册 `ssh-mcp-workspace`；不应再手工添加 setup。不同项目即使共享一个进程，也不能互用会话或读凭据。

两个插件新建默认仅当前宿主，省略 `localRoot`，显式传入时必须与可信项目一致。双端共享时传 `clients:["zcode","codex"]`；这是完整列表，更新时保留仍需使用的宿主。Codex 插件模式为 `codexIntegration:"plugin"`，不写项目级 MCP 或钩子；旧 Codex 绑定缺该字段按 `project` 处理。普通更新不能切换模式。

### 手工 setup MCP（离线包 / Codex / AGY / 旧项目）

项目模式 Codex/AGY 或已有工作区 MCP 的旧项目可以单独添加 setup 服务。新 ZCode 项目仅添加 setup 只能管理绑定，日常工具和唤醒需要完整插件。以下示例假设解压后的根目录为 `D:/Tools/ssh-mcp`，其中包含 runtime、build 和 examples。

在 ZCode/Codex/AGY 的 MCP 配置（ZCode 为设置 → MCP 服务 → 完整配置）中导入 [examples/mcp-setup.json](../../examples/mcp-setup.json)，按实际解压位置修改两处路径：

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

如果直接编辑 ZCode 的 `.zcode/config.json` 或用户级 `.zcode/cli/config.json`（仅手工 setup MCP 配置或旧项目），其原生字段是 `mcp.servers`，使用 [examples/zcode-setup.json](../../examples/zcode-setup.json) 并合并现有字段。`mcpServers` 是完整配置导入格式，不是任意配置文件都使用的字段；不是单数 mcpServer。ZCode 插件模式下插件 `.mcp.json` 已注册含 setup 的工作区服务，不需要手工添加，也不要向项目 `.zcode/config.json` 写 `ssh-workspace-*` MCP 或恢复 hook。

setup 服务还支持 `--config-file <本机 SSH JSON 路径>` 启动参数，把已有连接库预存给 setup（模板见 [examples/mcp-setup-config.json](../../examples/mcp-setup-config.json) / [examples/zcode-setup-config.json](../../examples/zcode-setup-config.json)）。预存后 `remote_setup({})` 会在缺项响应中列出可用连接名（库中填了 `description` 的连接在提问里附带说明），Agent 只需向用户确认连接名；凭据始终留在本机文件，不进入对话。单次调用只要出现任一显式 SSH 字段（host/用户名/端口/私钥/agent），本次就整体改用显式信息，不与预存库做字段级合并。

只列服务器时，调用 `remote_setup({"action":"list_connections"})`，只返回连接名、按连接名给出的可选 `description`（`descriptions`，未填写的连接不出现）和后续指引，不要求 `localRoot`、远端目录，也不创建绑定或连接 SSH。可用 `sshConfigFile` 指定另一个 JSON 连接库；随后 configure 须复用同一路径与选定连接名。未提供启动库或调用路径时，先取本机已保存默认（`~/.ssh-mcp-setup-defaults.json`，由插件 setup 技能的 `set-default-config` 脚本写入，取值顺序为显式路径 > 已存默认 > 启动参数），都没有才询问 JSON 文件绝对路径，不去 `.ssh` 猜配置位置。SSH MCP JSON 与 OpenSSH `.ssh/config` 是两种配置格式。连接库中每台服务器可选填 `description` 说明用途：解析时去除首尾空白，留白视为未填；类型不是字符串时按无效连接库处理（setup 报 `SETUP_INVALID_SSH_CONFIG`）。它不参与绑定身份的计算，修改后不需要重新 configure。

已知客户端限制（ZCode 3.11.2 实测）：完整配置导入会把 `args` 数组中含空格的元素按空格拆分成多个参数，破坏带空格的文件路径。预存连接文件请放在无空格路径；已有带空格路径的文件可用同盘硬链接建一个无空格名称（`New-Item -ItemType HardLink`），内容改动自动同步、凭据不重复存放。

然后对 Agent 说：

> 请调用 remote_setup 帮我配置这个项目的 SSH 远端开发。先询问缺少的连接和目录信息，再生成接入配置。

`remote_setup({})` 返回供 Agent 询问的缺项清单，不写文件、不连接 SSH。Agent 收齐信息后再次调用同一工具，自动完成：

- 在指定本机项目创建 `.ssh-mcp-workspace.json`，你不必手写。
- **ZCode 路径**只生成绑定与连接配置，不向项目 `.zcode/config.json` 写 hook 或 MCP 条目，全新项目不创建 `.zcode` 目录，也不需要 ZCode 工作区 hook 信任；ZCode 的工具、恢复提示与唤醒由插件全局 MCP 和插件级 hook 提供（若暂未安装插件则需手工 setup MCP + 旧工作区接入或先安装插件）。返回 `hooksInstalled=false`、`pluginManaged=true`、`zcode.configWritten=false`。
- 独立 setup 默认 ZCode，显式新增 Codex 时合并项目 `.codex/config.toml` 和 `.codex/hooks.json`；启用 `agy` 时每绑定在 `.agents/plugins/ssh-workspace-*/` 生成工作区插件。项目接入需按宿主要求确认信任。
- 配置随包附带的 job CLI；旧项目恢复钩子会告诉 Agent 当前宿主的 CLI run/wait 入口（Codex 命令会话、AGY `run_command`/`manage_task`、旧 ZCode 原生后台 Shell）；CLI 自动接入共享等待服务。
- 私钥或 SSH agent 模式可直接提供主机、用户名和端口；工具生成只含连接参数/私钥路径的 `.ssh-mcp-connection.json`，不复制私钥。
- 密码或加密私钥口令留在本机已有原版 SSH MCP JSON 中，通过 `sshConfigFile` 引用，不在对话中询问或保存密码内容。
- 检测到旧 setup 写入的 ZCode 项目 hook/MCP 时，返回 `legacyEntriesDetected` 与 `legacyPreview` 提示，需显式调用 `remote_setup action="migrate_zcode"` 预览并确认清理。

所需信息包括已有本机项目绝对路径、Linux 工程目录和持久状态目录，以及 SSH 连接。Linux Python 默认 `/usr/bin/python3`，可指定其他已有的 Python 3.6+ 路径。

工具返回 `sshVerified=false` 只表示本机配置完成。用户同意连接后再用 `remote_workspace` 检查 SSH 与 Python。新插件不修改用户全局配置，不授予钩子信任。旧项目和 AGY 保留各自的工作区 MCP 与恢复钩子。

重复传入相同信息不会重复追加条目。已有不同工作区 profile、同名不相关 MCP 或重定向的 .zcode 目录会返回冲突，避免静默改动项目指向；根据错误检查配置后再继续。ZCode 插件模式下同名 MCP 冲突主要针对 项目模式 Codex/AGY 或旧遗留条目，新 ZCode 条目不再写入项目 `.zcode/config.json`。

<a id="codex-migration"></a>

### 旧 Codex 项目迁移和撤销

1. 先保留旧入口。调用插件 `remote_setup({"action":"migrate_codex","bindingName":"lab"})` 只读预览，或在同版离线包根运行 `node scripts/setup-workspace.mjs --codex-migration --local-root "<绝对路径>" --binding-name lab`。无名绑定省略绑定名。核对目标、模式、将移除和保留的项、冲突、备份与恢复说明；全局手工配置由用户自行排重。
2. 停止旧项目写入者，先处理不能接续的任务或传输。用户明确批准后，在同一项目和 `CODEX_HOME` 成功调用 Codex 插件的 `remote_bindings`，保持该插件进程存活，在两分钟内向原请求追加 `migration:"apply"` 和本次预览的 `revision`（CLI 追加 `--apply --revision <值>`）。过期重新探测；文件变化重新预览确认。只清理选中绑定的自有注册，重开项目核对，不重发任务。
3. 撤销或恢复中断：同一环境重做预览，确认后传 `migration:"rollback"` 和当前 revision（CLI 追加 `--rollback --revision <值>`）。有后续修改则停下人工比对，不能覆盖用户编辑。若有无法证明归属的任务或未确认工作，回原入口处理；不清空状态、不改模式绕过。

### 旧 ZCode 项目迁移（migrate_zcode）

若存量项目 `.zcode/config.json` 仍有旧 setup 写入的 `ssh-workspace-*` MCP 或 `recovery.js`/`session-start.js` hook：

1. 调用 `remote_setup({ "action": "migrate_zcode", "localRoot": "<项目绝对路径>" })`（或手动 `node scripts/setup-workspace.mjs --zcode-migration --local-root <项目绝对路径>`）。无 revision 时只返回预览：当前 `revision`、`wouldRemove`、`conflicts`、`kept`，不写文件、不连 SSH。
2. 用户确认后，带同一 `revision` 再次调用 `remote_setup action="migrate_zcode"`（或手动脚本加 `--revision <rev> [--apply]`）：一次原子写入按 hooks→MCP 顺序只移除归属确认的旧条目，空容器保留；冲突、外来条目、旧 profile、任务/传输状态、SSH 配置与 Codex/AGY 文件保持不动。
3. `revision` 过期返回 `SETUP_CONFLICT`，需重新预览；非法 JSON、结构异常或 `.zcode` 重定向到工作区外安全失败，不写文件。旧 profile 继续被插件全局 MCP/hook 与 CLI 自动发现。

### 多个绑定与目录边界

- 再次调用 `remote_setup` 并提供 `bindingName`（小写字母/数字/连字符，1–64 字符）即可接入第二个远端目标；同服务器多目录或跨服务器均可。命名绑定使用独立 profile 文件 `.ssh-mcp-workspace.<名称>.json`，自动 workspaceId 按本机项目与绑定名联合派生，与首个无名绑定不会冲突。
- 每个绑定各自选择连接、默认执行目录与状态目录（`localStateDir`），任务登记与恢复按绑定 identity 隔离。两端插件按工作区发现本宿主可见的 `.ssh-mcp-workspace*.json`：只有一个有效绑定时自动选中，多个绑定时必须显式传 `binding`（绑定名或 workspaceId），先调用 `remote_bindings` 查看列表，不会静默择一；项目模式 Codex 使用 `ssh-workspace-*`，AGY 使用 `<插件名>_workspace`，各绑定独立。旧 AGY 项目可用 `inspect` 后 `update` 原 `clients`（带 revision）原位刷新注册；插件名过长时缩为 `ssh-` 加 13 位标识，原目录和 hook 命名空间不变。重复 setup 同一绑定幂等；同名改目标返回 SETUP_CONFLICT。
- ZCode 插件恢复提示与旧工作区恢复上下文都会标明绑定名、连接名、远端工程根与目录边界模式，避免 Agent 混用目标；插件模式任务/事件/传输按会话与绑定作用域隔离。
- 文件工具的目录边界默认 `restricted`：受保护读写/查找/搜索只能访问 remoteRoot 内路径。仅当用户明确表示不限制目录时，Agent 才以 `directoryScope: "unrestricted"` 记录；该选择只解除目录边界，readToken、已读区间、外部变更检查与截断保护不变，SSH 配置中显式的 `allowedRemotePaths` 继续作为交集限制生效。未填写一律视为 restricted，不隐式放开。
- 只想知道文件工具能否访问工作区外的路径，用 `remote_setup` 的 `inspect` 查看绑定范围，无需试写。遇到 `PATH_NOT_ALLOWED` 时先看拒绝原因：若指向 SSH 的 `allowedRemotePaths`，放宽工作区范围也无法访问。不要用 Shell 绕过保护。
- 无边界绑定仍需 remoteRoot 作为默认执行目录与相对路径基点，建议填远端 home（如 `/home/user`）；不使用 `~` 记号。
- 显式同名 workspaceId 的两个绑定会在 MCP 服务名上冲突并被拒绝；旧无名绑定的 workspaceId 算法不变，已有任务归属不受影响。

已知边界：无边界绑定的搜索从 `/` 等挂载点根开始时，`/proc`、`/sys` 下的伪文件（如 environ、cmdline）同样会被扫描命中——这与文件工具可直读任意路径的 unrestricted 语义一致；如不希望搜索噪声，把搜索路径收窄到具体目录。手工运行 `build/cli/recovery.js` 不带 `--workspace` 时只向上寻找旧无名 profile，命名绑定依赖 setup 登记的显式钩子参数。新版生成的 profile 含 `bindingName`/`directoryScope` 字段，旧版本程序回退后不识别（解析报错）；无法证明兼容时停止回退，保留配置与最新状态。

### 调整已有绑定（inspect / update）

已有绑定无需重新填写 SSH 信息即可调整策略参数。对 Agent 说明：

> 请用 remote_setup 的 action=inspect 查看这个项目的绑定配置和 revision，然后按我要调整的字段执行 action=update。

- `action: "inspect"`（插件省略 `localRoot`，独立入口需提供，多绑定时加 `bindingName`）返回脱敏配置、生效策略（含默认值）、凭据来源说明和 `revision`。凭据永不回显，inspect 不连接 SSH。
- `action: "update"` 必须带上 inspect 返回的 `revision`：只改显式提供的字段，其余原样保留；revision 过期或配置已被并发修改会返回 SETUP_CONFLICT，重新 inspect 后再试。
- 可更新字段：`policy`（组内深合并，见下表）、`directoryScope`、`pythonPath`、`clients`、`sessionStart`。首次配置同样支持这些字段。
- 服务器连接、认证、remoteRoot、remoteStateDir、localStateDir、workspaceId 属身份字段，update 显式修改即拒绝（SETUP_IDENTITY_LOCKED）：换目标请用新 `bindingName` 新建绑定，旧绑定保留到任务和状态清理完成。

policy 组与默认值（未写的字段按默认生效）：

| 组 | 字段 | 默认值 |
|---|---|---|
| limits | localWorkspaceBytes / remoteWorkspaceBytes | 各 10737418240（10 GiB，两端每工作区） |
| retention | confirmedTaskLogMs | 259200000（3 天，自 ack 起） |
| retention | confirmedResultMs / unconfirmedResultMs / unknownRecordMs | 各 2592000000（30 天） |
| retention | interruptedTransferDataMs / readTokenMs | 各 259200000（3 天） |
| search | respectGitignore / includeHidden | 插件 true / true，旧入口 false / true（始终排除 .git 内部） |
| search | scanBudgetBytes / timeBudgetMs / pageSizeBytes | 536870912 / 10000 / 65536 |
| maintenance | intervalMs / maxItemsPerRun / timeBudgetMs | 3600000 / 100 / 2000 |

生效时点：策略保存后由消费方在下一次操作或维护周期读取新值，无需重启；运行中的操作沿用启动时快照。已写入的到期时间不重算，但按年龄清理时使用当前保留期，延长也会影响旧记录。为避免提前删除，双端插件拒绝缩短已有绑定的清理期限，恢复默认也一样。Codex 和 ZCode 插件从下一次文件调用开始使用新的 `directoryScope`。旧版固定配置的工作区 MCP 在启动时读取 `directoryScope` 和 `pythonPath`。额度预留（本机 SpaceLedger 自 #16 起每次额度检查经 loadPolicy 重读 `limits.localWorkspaceBytes`）与到期清理（见「到期回收与在线维护」）已接入强制执行。

**仅保存的配置**：目录标记为 `stored_only` 的三项可读写和恢复，但不控制执行。远端配额取自远端 `ledger/policy.json` 的 `spaceLimitBytes`，不取自 `limits.remoteWorkspaceBytes`；读取凭据有效期固定为 3 天，不随 `retention.readTokenMs` 改变；搜索结果页上限固定为 64 KiB。

调整搜索时，在 `policy.search` 中设置 `scanBudgetBytes`（64 KiB–2 GiB）和 `timeBudgetMs`（1000–60000），下一次 `remote_find` 或 `remote_search` 调用即使用新值。预算参与游标绑定，改完从第一页重新查询。例如要使用 128 MiB 扫描预算和 15.5 秒时限，可更新 `policy: { search: { scanBudgetBytes: 134217728, timeBudgetMs: 15500 } }`。setup 拒绝超出范围的新设置；若搜索提示旧设置越界，用 inspect 查看，再以 update 修正对应字段。

查找和内容搜索的时间预算都从枚举目录开始，包含过滤、扫描和等待外部搜索工具退出。ZCode 全局插件在选定绑定后最多等 25 秒，远端每页按策略值与 20 秒中的较小值执行。旧工作区仍可根据长预算延长默认 SSH 交换时限。显式 `commandTimeoutMs` 和客户端上限仍有效。

收到 `SCAN_TIME_LIMIT` 时，有 `nextCursor` 就用原条件继续；若连候选清单都未建成，首次游标会从头枚举。续页仍无法推进或宿主等待到期时，缩小 `path` 后重新查询。`pageSizeBytes` 仅保存，不改变页上限。两端插件读取绑定的 `respectGitignore` 和 `includeHidden`，本次显式参数优先。

手工编辑 profile 中的 policy 节同样受 schema 校验：未知字段、非正整数或布尔类型错误会让配置加载失败并明确报出字段位置。

### 会话开始时加载规则和技能

对现有绑定先 inspect，再携带 revision 更新 `clients: ["zcode", "codex"]` 和 `sessionStart: { enabled: true }`。每个绑定独立保存；更新省略 clients 保持原值，省略开关默认关闭。关闭用 `sessionStart: { enabled: false }`，其余预算字段保留。

各宿主均读取远端根 `AGENTS.md` 与 `.agents/skills`；ZCode 额外读取 `.zcode/skills`，不支持 `.codex/skills`。技能只访问入口 `SKILL.md`，注入名称、描述、远端路径和按需读取引导，使用前仍需读取正文，不预读引用文件。可配总读取等待 `timeoutMs`（默认 5000）和注入大小 `maxBytes`（默认 8192）。缺失与失败可见，超限或超时不会静默注入半份规则。

约定 `sessionStart: { enabled: true, maxBytes: 0, timeoutMs: 10000 }` 表示取消本程序的大小限制，以 10 秒约束整批远端拉取，超时返回 `CONTEXT_TIMEOUT` 并跳过全部已拉取内容。宿主输出限制继续适用；ZCode 插件 `SessionStart` hook 复用该开关，多绑定合并输出总预算 16 KiB，超过截断并提示用 `remote_read`/`remote_list` 读取完整内容；ZCode 真实 4.2.1 输出接收仍待人工验收。详见 [会话注入说明](session-start-context.md)。

新配置在下一次 SessionStart 生效，旧对话中已注入的内容不会撤回。ZCode 插件模式由插件级 `SessionStart` hook 注入，不需要项目 hook 信任（真实 ZCode Desktop 4.2.1 行为待人工验收；旧项目 hook 路径仅保留给未迁移旧项目）。Codex 需审阅插件钩子，项目模式另需信任项目配置（`/hooks`）；AGY 在项目重开或新开会话后自动发现工作区插件。详见 [范围、协议与验收](session-start-context.md)。

### 移除绑定（remove）

一个绑定不再使用时，对其做本地退役（decommission）。对 Agent 说明：

> 请用 remote_setup 的 action=inspect 拿到这个绑定的 revision，然后执行 action=remove 移除它。

- `action: "remove"`（提供 `revision`，独立入口另传 `localRoot`，多绑定时加 `bindingName`）摘除该绑定的全部本地接入痕迹：属于该绑定的旧 ZCode 项目 MCP/恢复钩子（先摘钩子再删 profile，避免恢复钩子带悬空参数运行）、Codex/AGY 工作区条目、profile 文件、setup 生成的 `.ssh-mcp-connection[.<绑定名>].json`，以及本机 identity 状态目录。ZCode 插件模式没有项目 hook/MCP 条目，删除 profile 后插件全局 MCP 自动不再发现该绑定。整个过程零 SSH 连接。
- **硬拒绝**：该绑定存在任何未确认任务或传输时返回 SETUP_PENDING_OPERATIONS（按绑定全量统计，不限当前对话），没有 force 参数；先逐个 ack/cancel 清完再移除。
- **外科手术边界**：只摘自己的条目，其他绑定与用户自有的 MCP/钩子不受影响；`.zcode/config.json` 摘空后的空节点原样保留；外部引用的 `sshConfigFile` 永不删除。ZCode 插件模式不写项目 ZCode 配置，因此不会因移除产生项目 ZCode 配置变更。
- **存量文档**：仅当移除的是最后一个绑定（config 中不再有 `ssh-workspace-*` 服务）时，才复用 #31 的匹配逻辑回收仍与已知生成文本一致的 AGENTS.md / CLAUDE.md / SSH-WORKSPACE-GUIDE.md 并报告；用户改过的保留。
- **远端收尾**：remove 不连 SSH，只在返回中报告远端状态目录绝对路径与手工清理指引；远端记录由维护轮按保留期自然回收。
- **移除前与中断后**：先关闭仍在使用该绑定的会话与 MCP 服务（重开本项目即可），避免移除期间新建的任务/传输登记被连带删除或成为孤儿。profile 删除后若清理步骤失败或进程中断，remove 无法重跑，按返回报告中的路径（connectionFile、localStateDir、legacyDocs）手工删除残留。
- 返回 `remoteStateDir` 与各步骤结果；若 profile 曾提交进 git，删除后由用户自行提交，remove 不执行任何 git 命令。

### 手工入口（保留兼容，项目模式 Codex/AGY/旧项目或离线包）

ZCode 插件模式不需要手写 profile，也不再生成本机 markdown；以下入口主要供 Codex/AGY、离线包或旧项目手工配置与排障。在本机为一个远端项目建立专用目录，例如 `D:\RemoteWork\example`。该目录保存接入配置和本机输出，Linux 源码不会自动同步到这里。

在目录内创建 `.ssh-mcp-workspace.json`：

```json
{
  "workspaceId": "example-linux",
  "connectionName": "my-linux",
  "sshConfigFile": "D:/Private/ssh-config.json",
  "remoteRoot": "/home/user/project",
  "remoteStateDir": "/home/user/.local/state/ssh-mcp-agent",
  "pythonPath": "/usr/bin/python3",
  "localStateDir": "./.ssh-mcp-state"
}
```

`sshConfigFile` 指向已有原版 SSH MCP 的 JSON，不复制密码或私钥。`remoteRoot` 必须已存在；状态目录可以自动在用户权限下创建。相对本机路径以配置文件所在目录解释。默认 `localRoot` 是配置文件目录，也可显式指定。多绑定时可加 `bindingName`；需要解除文件目录边界时显式加 `"directoryScope": "unrestricted"`，缺省为 restricted。

在源码目录运行（离线包则把 `node` 换成包内 `runtime/node.exe`）：

```powershell
node scripts/setup-workspace.mjs --workspace D:/RemoteWork/example/.ssh-mcp-workspace.json
node scripts/setup-workspace.mjs --workspace D:/RemoteWork/example/.ssh-mcp-workspace.json --apply
```

第一条展示具体变更；第二条写入本次接入所需的文件：ZCode 只准备绑定/连接配置，不写项目 `.zcode/config.json` 的 hook/MCP（旧项目按 `--zcode-migration` 另行清理）；Codex/AGY 选定时写入对应 `.codex/` 或 `.agents/plugins/` 文件，保留已有 MCP 与其他钩子。setup 不写任何 markdown（#31 起），操作指引由工作区 MCP 的 `remote_help` 与恢复钩子/插件 hook 注入提供；旧版本生成的 AGENTS.md / CLAUDE.md / SSH-WORKSPACE-GUIDE.md 若内容仍与已知生成文本一致会被自动回收并在返回中报告，用户改过的文件保留不动。

移除绑定走同一 CLI（两步：先预览拿 revision，再执行；与 MCP 行为一致，含拒绝路径）：

```powershell
node scripts/setup-workspace.mjs --workspace D:/RemoteWork/example/.ssh-mcp-workspace.json --remove
node scripts/setup-workspace.mjs --workspace D:/RemoteWork/example/.ssh-mcp-workspace.json --remove --revision <预览返回的revision>
```

用 ZCode 打开该本机目录时：ZCode 插件模式使用插件全局 MCP 与插件级 hook，不需要项目级恢复钩子或项目钩子信任；项目模式 Codex/AGY 或尚未迁移的旧项目才使用各自项目级恢复钩子/工作区插件，Codex 首次需在项目中信任配置与钩子，旧 ZCode 项目如仍有项目 hook 则保留到 `migrate_zcode` 清理。全局配置不被修改。官方文件路径说明见 [MCP 配置](https://zcode.z.ai/en/docs/mcp-services)，钩子输入与来源见 [Hooks](https://zcode.z.ai/en/docs/hooks)。

可先诊断连接：

```powershell
node build/cli/job.js doctor --workspace D:/RemoteWork/example/.ssh-mcp-workspace.json --session manual-diagnostic
```

诊断返回实际 Python 进程的 libc、工程根、规则文件和搜索能力。不会使用 PATH 中可能伪造的 getconf 标识作为兼容依据。

## Agent 日常工作

### 两端插件与旧工作区差异

- **本机切目录**：先在项目根调用 `remote_bindings` 核对 `workspaceRoot`。原会话执行 `cd src` 或进入更深的普通子目录后，工具、配置和任务恢复仍用这个根。远端命令的 `cwd` 仍相对于 `remoteRoot`。没有会话归属时，插件只认当前目录，不向上搜索绑定。
- 子目录或中间目录含 `.git`（包括工作树的文件）或自己的工作区配置，即使配置损坏，也不沿用外层绑定。链接按真实路径核验。遇到 `WORKSPACE_MISMATCH` 或 `CODEX_WORKSPACE_CONFLICT`，先回原项目根再查 `remote_bindings`；如果根目录被替换或要用另一个项目，才在目标根新开会话。
- 两端插件拒绝 `sessionId` 参数。ZCode 核对当前会话与工作区的两份请求上下文；Codex 按线程、回合、工具调用和工具名逐一配对。切换项目请开新会话，不能借用父会话。只有旧 `--workspace` 入口继续传恢复钩子提供的真实 `sessionId`。
- ZCode 远端命令统一使用 `remote_bash`（第一参数 `intent`，第二参数 `command`）：默认尝试首屏，指定 `background: true` 则启动后直接返回 `jobId` 与 `state=starting`；共享等待服务观察任务，插件扩展在原会话空闲时经 `sessions.sendToSession` 唤醒。处理结果后 `remote_ack`（多项 `jobIds` 批量），不要在启动后循环等待。
- 多绑定用 `remote_bindings` 查看列表，需要选择的工具传 `binding`（绑定名或 workspaceId）；`remote_service` 只读查询服务 `status`/`list`，服务写操作只经 CLI `ssh-mcp-job service ensure|status|list|stop|reap`。
- ZCode 与 Codex 均在 `PreToolUse` 验证本地绑定后尝试提前启动共享服务；ZCode `Stop` 和两端 `UserPromptSubmit` 在有待办时补接；`UserPromptSubmit` 离线注入恢复上下文（不连 SSH）；`SessionStart` 复用 `sessionStart` 开关默认关闭。
- 传输驱动由共享服务托管（`remote_upload`/`remote_download` start 只登记返回 `preparing`），传输不进入扩展唤醒完成事件账本；处理终态后 `ack`。
- 以下各节的文件保护、传输事务、维护与边界规则对 两端插件与旧工作区 MCP 同样适用；命令/恢复的宿主差异已分别注明。

### 指定读取区间与截断保护

`remote_read` 支持 `fromLine` / `toLine`（从 1 开始，两端包含），也支持 `offset` 字节续读。例如读取第 100–150 行：

```json
{
  "path": "src/example.py",
  "fromLine": 100,
  "toLine": 150,
  "maxBytes": 16384
}
```

- `maxBytes` 默认 65536，可设 1–1048576；它限制原始内容字节数，实际返回仍受独立的 64 KiB JSON 输出预算约束。文件本身无体积上限（#9 起流式交付）。 默认文本首页按字节窗口读取，不再为定位末行扫描全文。读取深处的行仍需定位起始行，连续阅读优先用 `nextOffset`。
- `truncated` 表示本次请求区间是否因上限未返回完整；`nextOffset` 给出可继续读取的字节位置，`startOffset` / `endOffset` 标出本次实际范围。
- `complete` 表示当前凭据的已知范围覆盖整个文件（来自实际读取及自身编辑后的继承）。局部区间读完可以同时出现 `truncated=false`、`complete=false`。
- 读取时仅实际返回的范围计入 readToken。未读完时允许编辑已知范围；整文件覆盖与上传覆盖绑定 metadataOnly 观察版本（#10/#13），无需完整已读；下载覆盖绑定本机目标观察版本（#14，见下）。同一文件版本变化后旧凭据失效。

### 移动、删除与目录管理（远端 Shell）

`remote_move` / `remote_delete` / `remote_mkdir` / `remote_rmdir` 已移除（ADR 0007 / #20）。这些操作通过远端 Shell 完成：

- 两端插件使用 `remote_bash`（`intent` 说明目的，`command` 为 `mv`、`rm`、`mkdir`、`rmdir` 等命令），由共享服务观察，回原会话核实并确认。
- 旧工作区/项目模式 Codex/AGY/自动化使用 job CLI（CLI 自动 ensure 共享服务）：

```text
node <安装目录>/build/cli/job.js run --workspace <配置文件> --session <会话标识> --command "mv old/name new/name"
```

**Shell 移动删除不再拥有 readToken 保护**：远端 Shell 不检查读取凭据、已读范围或文件版本，防误操作依靠操作规范与所在客户端的命令审查。这不代表任何未来删除请求自动获授权——实际操作仍需遵循当前任务范围和用户指令。文件工具的读取凭据、精确编辑与版本覆盖保护不受影响。

传入 `offset` 后按该位置读取至文件尾（再受单次上限限制），不再使用 fromLine/toLine 作为区间终点；它不是绑定原区间的游标。文本 offset 必须位于 UTF-8 字符边界，使用返回的 nextOffset 可避免手算。二进制使用 `encoding: "base64"` 与字节 offset。

### 连续编辑无需反复读取

新签发的 `readToken` 是 `r_` 加 12 个随机字符的 14 字符编号，例如 `r_7m4k9q2x6p8t`。编号只用于查找服务端的读取记录，必须原样复制；不能自行生成、删掉前缀、改大小写或截短。新版本继续接受 32 位旧凭据，同版本续读可以继续返回原旧编号；成功编辑后换发短编号。升级应重启共用同一绑定的旧版 MCP 进程，旧执行器不能处理新短编号。详见 [短读取凭据规格](short-read-token-spec.md)。

`remote_edit` 可以省略 `readToken`：服务按当前会话和规范文件路径查找最新读取凭据，仍校验已读范围、版本与到期时间。没有可用记录时需要先 read；显式传入凭据时只使用该值，错误凭据不会自动回退。并行请求需要基于同一已读版本时，应显式传入同一凭据。

成功的 `remote_edit` 返回新 `readToken`。下一次编辑可以省略凭据或使用这个新凭据，无需再次 read。原已读范围随编辑长度变化而调整，自己提交的替换文本成为已知内容，未读区间仍保持保护。

例如 `read → token A → edit → token B → edit → token C`。若初始只读了一部分文件，后续依然不能凭此覆盖整个文件；外部修改仍会使新凭据失效。

如果返回 `written=true`、`rereadRequired=true`、`readToken=null`，说明编辑已提交，但凭据更新未能确认（例如提交后发生外部替换或状态文件保存失败）。此时应重新 read 当前内容，不能直接重试同一编辑。该续期行为只适用于 edit，write/upload 不自动续期。

### 已读范围全部替换与同文件并行编辑

每条 `edits` 项独立设置 `replace_all`，默认 `false` 保持全文件唯一匹配；`true` 替换该凭据已读范围内的全部完整命中。一次调用可以混合两种模式：

```json
{
  "edits": [
    { "oldText": "settings mcp.%s", "newText": "settings next.%s", "replace_all": true },
    { "oldText": "const defaultPort = 22", "newText": "const defaultPort = 2222" }
  ]
}
```

**全部替换的范围由已读凭据决定**：未读命中不修改。`editResults` 按输入项返回 `scope`、`replacementsApplied` 与实际匹配的 `ranges`；区间是 `beforeVersion` 中的 UTF-8 字节偏移，左闭右开。整个请求最多展示 128 个区间，`rangesTruncated=true` 表示范围列表省略了部分条目，计数仍准确。`scope=readRanges` 不能表述为全文件已替换。每次最多规划 65,536 个替换区间，超出返回 `EDIT_LIMIT`，整次不提交；可采用更具体的原文缩小目标。

**同一会话的不重叠修改可以并行发出**：多个调用可使用同一旧凭据。服务端在文件锁内依次提交，通过同一 `sessionId` 的精确编辑历史还原读取版本并移动后方目标；重叠即拒绝，即使两个调用想写相同结果。每次调用保持原子性，任一项失败则整次不提交。

旧凭据的变更追踪保留最近 10 分钟，且每个会话/文件索引最多 128 次提交、4 MiB。`rebased=true` 表示本次使用了变更链；`concurrentReplayAvailable=false` 表示本次修改未进入可追踪记录，后续旧凭据需要重读。历史超期、超额、丢失、不同会话、Shell 或 write/upload 变更仍触发 `FILE_CONFLICT`。普通读取凭据的 3 天闲置期限不变，后续优先使用最新返回的凭据。

机制和验收项见 [精确编辑扩展规格](scoped-edit-spec.md)。

### 上传大文件（可续传传输事务）

`remote_upload` 使用默认 1 MiB 分块与两端 SHA-256，文件字节不经模型。当前 MCP `action=start` 先验证本机路径与源元数据，持久化编号，然后快速返回 `state=preparing` 与 `transferId`；摘要、远端登记和后台传输由共享等待服务托管的后台驱动完成（不是 MCP 派生的独立驱动），服务不可用时保留持久登记待插件 hook/CLI ensure 接管。启动调用不触发在线维护，也不等待全文传完。

- 两端插件在原宿主、原会话和原绑定用 `remote_upload` 的 `action=status` 查询，处理终态后用 `action=ack` 确认。MCP `status` 返回本机登记/驱动快照（`observation=local-driver-snapshot`），包括状态、已确认偏移与摘要；`completed` 结果要求确认。传输不进入扩展唤醒完成事件账本。
- 网络中断时保留原编号与已确认数据。`driverRunning=false`、`resumeRequired=true` 表示需要接回；用原工具执行 `action=resume` 会重启/接回原驱动（服务托管）。源文件在首次本机登记后变化则拒绝，不混合版本。
- Windows 状态文件替换在有限重试后仍被拒绝时，新驱动报告 `paused`，保留原编号和数据，返回 `error`、`diagnosticLog` 与 `retryAfter`。解除访问问题后按原编号接回；暂停不能 ack，CLI 等待返回 `transfer-wait-paused`（退出码 1）。实际目标发布拒绝及其他 I/O 错误仍为终态失败。
- `resumeAttempted` 表示本次是否派发新驱动，不表示已完成新的传输。对 `failed` 调用 resume 只返回已保存的失败结果，明确没有开始新尝试；重复错误和同一临时文件名不能证明仍在占用。
- MCP 错误响应保留已有编号；后台错误在登记的 `error` 字段中可查。编号丢失时用 `remote_transfer_pending` 离线查找，不再 start。
- `action=status` 不启动驱动，也不确认结果；本机登记列表属于快照，不等于实时远端状态。
- 覆盖已有远端目标须先 `remote_read metadataOnly` 拿版本，再带 `overwrite=true` 与 `expectedVersion`；默认目标必须不存在。
- 新传输的 `action=cancel` 可先返回 `cancelling`，只表示请求已保存；待驱动确认 `cancelled` / `completed` 后才算取消流程结束。未提交数据按原停止核实契约回收，已完成的提交不回滚，unknown 不猜。旧同步记录保留原取消行为。
- `action=ack` 在检查并处理完终态结果后确认消费（与 status 分离；`unknown` 结果不可确认）。

命令任务的 `remote_cancel` 使用 `jobId`，传输取消使用对应 `remote_upload` / `remote_download` 的 `action=cancel` 和 `transferId`。取消后仍需核实原驱动已停止；ack 不负责取消。

### 下载大文件（可续传传输事务）

`remote_download` 的远端源绑定 `m1-` 观察版本，每块校验并持久化后才确认，全文摘要匹配后原子提交。**不签发 readToken**，下载不授予已读范围。MCP `start` 同样先返回 `preparing` 与本机持久编号，远端摘要由共享服务托管的后台驱动准备。

- 准备期 `totalBytesKnown=false`，总量暂未知；登记远端源后变为 true。在原会话用 `remote_download` 携原编号查 `action=status` 获取终态与摘要，处理后再 `action=ack`。
- 未 completed 前的 `sha256` 是预期源文件摘要，不能证明接收文件已经完成整文件校验；须核对完成状态、总大小与回执。Windows 状态保存暂停及旧失败快照语义与上传一致，详见 [状态文件访问失败修复](windows-transfer-state.md)。
- 断线、驱动中断或本机进程退出后，在原会话用 `remote_download` 的 `action=resume` 接回原 `transferId`。接收临时文件与块清单持久化在本机，恢复时先重校验，只补未确认数据。
- 远端源文件在传输期间变化（`m1-` 版本不符）则拒绝原传输并置 `failed`（`TRANSFER_SOURCE_CHANGED`），需重新 start。
- 本机目标默认必须不存在；覆盖须带 `overwrite=true` 与本机目标观察版本 `l1-<size>:<mtimeMs>`（首次拒绝的 `FILE_CONFLICT` 消息会给出该值），提交前复核，目标变化拒绝覆盖。
- 本机磁盘写满（`STORAGE_FULL`）时清理接收临时文件后可重试，续传从零开始。
- `action=status` 只读查询进度，无副作用。
- `action=cancel` 可先返回 `cancelling`，待驱动沿原契约核实停止后再查询终态；先停发送方，再回收未提交接收数据。取消撞上提交窗口时仍按回执/意图核对，证据不足保持 unknown，正式文件不回滚。
- `action=ack` 在检查并处理完终态结果后确认消费（与 status 分离；`unknown` 结果不可确认）。

### 传输的后台等待与恢复（#15/#69）

插件的 `transferId` 跨进程有效，但不能跨宿主或会话使用。后台驱动由共享等待服务托管，服务停止或崩溃后可从已确认偏移续传。传输不触发任务唤醒。

**插件编号**：回到发起传输的宿主、原会话和原绑定，用 `remote_transfer_pending` 找回编号，按方向用 `remote_upload` 或 `remote_download` 查询 `status`、按需 `resume`。若共享服务未运行，可在同版离线包根执行 `node build/cli/job.js service ensure`，再回插件接续。即使指定相同会话标识，CLI 也不能接管插件编号（`TRANSFER_SCOPE_MISMATCH`）。

**CLI 编号和无宿主归属的旧编号**：仅这两类传输使用以下 CLI 命令。

```text
node <安装目录>/build/cli/job.js transfer start --direction download --remote <远端源> --local <本机目标> --workspace <配置文件> --session <会话标识> [--budget <毫秒>]
node <安装目录>/build/cli/job.js transfer wait --transfer-id <持久传输编号> --workspace <配置文件> --session <会话标识>
node <安装目录>/build/cli/job.js transfer status|resume|cancel|ack --transfer-id <持久传输编号> ...
node <安装目录>/build/cli/job.js transfer pending --workspace <配置文件> --session <会话标识>
```

- CLI `transfer start|wait|status|resume|cancel|ack` 均为共享服务客户端，服务未运行时自动 ensure；`transfer pending` 保持离线读取本机登记，不创建服务状态。`transfer start` 输出 `transfer-started`（未结束）或 `transfer-result`（终态），默认 55 秒 budget 是步骤间检查的软预算，前置摘要/登记及在途 SSH 交换可越过它，不是客户端等待时限。
- 同一个后台驱动连续持有执行权时，逐块记录进度，不因前台 55 秒预算重新校验整个前缀；断线恢复或接管仍执行恢复校验。
- 项目模式 Codex/AGY/旧项目：按恢复钩子与当前宿主后台流程运行同一 CLI（Codex 命令会话续读、AGY `run_command`/`manage_task`、旧 ZCode 原生后台 Shell）；CLI 自动接入服务，结果格式与退出码保持兼容。
- `transfer wait` 静默驱动/等待至终态，**期间不输出块级进度**，只在完成/失败/取消时输出一行 `transfer-result`（含 `acknowledgementRequired`；暂停输出 `transfer-wait-paused`）；`--wait-timeout` 到点输出 `transfer-wait-paused` 并以 0 退出（durable 进度保留，服务继续或可重新 wait 接续）。断线按有界退避重试。
- 等待客户端被结束不取消传输；MCP 进程、会话去激活或本机服务重启后，用同一 `transferId` 重挂/接续即可继续（只重传未确认数据），服务崩溃恢复/停止不重传已确认块。
- 继续原对话时，两端插件 `UserPromptSubmit` 提示与旧恢复钩子都会列出同会话未确认传输（离线读取本机登记），给出接续/重挂指引；不要对同一目标重新 start 创建新传输。
- 传输结果同样保持 pending 直到在原入口确认（插件用对应工具的 `action=ack`，CLI 用 `transfer ack`）；cancelled 结果也需要确认消费。`paused` 不能 ack；`unknown` 不可确认且不自动猜测。
- MCP 终态结果包含 `acknowledgementRequired=true` 与具体 `nextAction`；运行中及 unknown 不可确认。`remote_transfer_pending` 按会话分页（每页 50 条），不连接 SSH 或触发维护。 传输确认最多等待 25 秒；收到 `ACK_OUTCOME_UNKNOWN` 时先查 `remote_transfer_pending`，仅对仍待确认且已核实的原 `transferId` 重试确认。
- 服务崩溃/停止后 `service reap` 清理陈旧驱动与失效登记，但不误杀存活托管驱动/服务、不删除可恢复记录（含 paused 元数据）；核对启动时间/命令行防止 PID 复用误杀。
- 本机源/目标须处于工作区或 `allowedLocalPaths`；不自动允许 `%TEMP%`。GNU tar 的 Windows 归档路径使用 `/c/...` 等 MSYS 路径或 `--force-local`，该规则不泛化到其他 tar 实现。

<a id="search-scope"></a>

### 搜索与分页

ZCode / Codex 插件的 `remote_search` 和 `remote_find` 按以下优先级选择范围：本次 `respectGitignore` → 绑定的 `policy.search.respectGitignore` → 默认 `true`。旧入口未设置时仍按全量处理。用插件 `remote_setup` 的 `inspect` 查看绑定生效值。

例如项目在 `.gitignore` 中写了 `node_modules/`，查 `{"pattern":"createClient"}` 默认跳过依赖；要连依赖一起查，传 `{"pattern":"createClient","respectGitignore":false}`。这不是按目录名硬编码的黑名单。执行器只解析工作区内的分层 `.gitignore` 规则子集，不查询 Git 索引或全局排除配置。全量也不会搜索 `.git` 内部或越过文件访问边界。隐藏文件开关 `includeHidden` 与忽略规则独立。

检查 `reason`、`nextCursor` 和跳过的文件数；有后续页时用相同参数带上游标，改变过滤条件请从第一页重查。查运行能力用 `remote_workspace({ "verbose": true })`；`includeStorage` 仍单独查询空间。

### 后台任务

两端 v5 插件直接使用 `remote_bash({ "intent": "查看当前目录", "command": "pwd" })`。仍登记持久任务；仅在首次启动时，远端默认给 worker 最多 10 秒的完成窗口，命令结束即返回。这个窗口不包括建连、部署、登记、输出读取或本机交接，不是整次调用的时限。

- 返回 `state: "exited"`，直接看 `exitCode`、`stdout` 和 `stderr`，不再发起短观察。空流省略，文本与二进制规则同 `remote_output`，每个流最多带回 4096 字节。某流 `hasMore: true` 时才按该流 `nextOffset` 续读。例如标准输出未完且没有标准错误时可用 `remote_output({ "jobId": "...", "stdoutOffset": 4096 })`。`outputTruncated: true` 表示远端保存的日志本身不完整，检查 `reason`。处理后再 `remote_ack`，可合并多条确认。
- 返回 `state: "starting"`，按后台任务处理。窗口结束不终止命令；不要为拿到快速结果再执行一次。长任务或不希望首屏带回输出时传 `background: true`，跳过等待。
- 兼容 v5.1.3：只传 `quick: false` 仍直接后台，`quick: true` 与新默认行为相同。同时提供时以 `background` 为准。旧工作区入口的参数和回执不变。

<a id="parallel-commands"></a>

#### 一次提交多条独立命令

在同一个绑定下检查分支和工作区，可以只调一次 `remote_bash`：

```json
{
  "commands": [
    { "intent": "查看分支", "command": "git branch --show-current" },
    { "intent": "检查工作区", "command": "git status --short" }
  ]
}
```

`commands` 接受 1–4 项，每项只填 `intent` 和 `command`；不能再传顶层同名字段。可在顶层统一传 `binding`、`cwd`、`env`、`executionTimeoutMs`、`maxOutputBytes` 和 `background`。每条命令独立启动、单独计时和限额，不共享 Shell 状态。先生成再读取、修改同一文件等有依赖的操作请分步执行。单条调用仍使用顶层 `intent` 和 `command`，回执不变。

按输入顺序读取 `results`（`index` 从 0 开始），逐条保留 `jobId`。没有整批编号。所有命令共用一段首屏等待窗口，不按条数累加；长任务可整批传 `background: true`。一条仍在运行不影响处理其他终态结果。检查非零退出码和每项的 `code`、`nextAction`；即使有失败也不要整批重发。涉及不确定派发时只查原编号，丢失回执则在原会话用 `remote_pending` 找回。

- **一次短观察**：只在确有依赖或启动回执不明时，用 `remote_wait({ "jobIds": ["job_A", "job_B"], "waitTimeoutMs": 10000 })`。同绑定传 1–4 个不同编号，共用一次等待时间（默认 1 秒，最多 10 秒）。逐项看 `task.state`、`timedOut` 或 `code`；部分超时不抹掉已完成项。超时不取消任务，不轮询、不重发。单任务仍用 `jobId`，不要和 `jobIds` 一起传。
- **一次取回**：`remote_output({ "jobIds": ["job_A", "job_B"] })`，示例编号换成实际值。同一绑定、同一会话内传 1–4 个不同编号，按输入顺序读取一次快照。检查每项的状态、已有退出码和输出。允许 `format: "base64"`；指定偏移、尾读或页长时用单条 `jobId`。
- **续读与确认**：批量首屏每流最多 4096 字节。体积较大时可返回 Base64，或用 `hasMore: true` 和 `nextOffset: 0` 表示此流尚未读取；按各流字节游标单独续读。只确认已处理的终态：`remote_ack({ "jobIds": ["job_A", "job_B"] })`。若只想停止一条，用它自己的 `jobId` 调用 `remote_cancel`。

两端插件还将 `remote_read`、`remote_list`、`remote_find`、`remote_search`、`remote_output` 和 `remote_pending` 标为只读，允许宿主并行调度。读取凭据和搜索游标仍按原规则隔离。普通多次 `remote_bash` 调用仍可能被宿主串行调度。

<a id="inline-wait"></a>

#### 全局首屏等待窗口

直接告诉 Agent“把 SSH MCP 的默认命令等待改为 15 秒”即可。手工设置时，在本机用户目录创建 `~/.ssh-mcp-settings.json`（Windows 为 `%USERPROFILE%/.ssh-mcp-settings.json`）。例如要将窗口改为 15 秒：

```json
{ "inlineWaitMs": 15000 }
```

- 两端插件的所有绑定共用。每次自动模式启动时读取一次，不用重启；已经启动的任务按原窗口处理。不向远端同步配置文件。
- 允许 0–20000 的整数，单位毫秒。省略文件或字段恢复 10000；0 表示直接后台。设置文件必须是普通、非链接的 UTF-8 文件。链接、错误编码、无效 JSON 或越界值会在登记前报 `INVALID_CONFIG`，修正文件即可。显式 `background: true` 不依赖该设置。
- 25 秒前台总预算和连接的 `commandTimeoutMs` 仍有效。若剩余时间不足，会缩短或跳过首屏等待，为回包和服务交接留出时间。这个设置不会修改命令执行上限 `executionTimeoutMs` 或单次观察上限 `remote_wait`。

默认模式可复用当前 SSH 连接内的 Python 执行器，不额外监听端口。空闲 30 秒后本端释放通道，下次可能重新加载；已启动的后台命令不受影响。已有命令过滤、命令模板或并发占用时仍走单次执行。时间对照见[短命令延迟报告](ssh-latency.md)。

若命令很短但一直显示 `running`，先用[延迟探针](../../scripts/probes/README.md)离线检查原任务的 `completion.json`。远端 worker 完成日志与配额处理后才会记录终态。`remote_wait` 直接查询远端，和共享服务写入本地事件不是同一条路径。

两个插件都在 `remote_bash` 之前通过 `PreToolUse` 按需启动本机共享服务，不发 SSH 或执行命令。ZCode 精确匹配本插件的命令入口，选中有效绑定后先确认会话归属，再启动服务。同一会话不能切换项目，换项目请新开会话。Codex 沿用原钩子做身份配对和传输预启动。服务空闲退出后，不需要手工拉起。ZCode 更新后须新开会话使钩子目录生效。

两端插件的 `remote_bash` 从发现绑定起最多等 25 秒；这不限制远端命令运行时长。启动异常时先看 `nextAction`，不要因为 `remote_bindings` 能列出本地配置就判定 SSH 已连通。

| 恢复动作 | 怎么做 |
|---|---|
| `retry_once` | 已确认这次没有发送启动请求。仍需执行时可用原参数重试一次；再次失败就停止，保留阶段和错误码。 |
| `stop` | 宿主已取消且尚未派发，不自动重试。 |
| `check_status` | 已派发，结果未知。只用原 `jobId` 查 `remote_status`，不要重新执行或改用 SSH CLI 重发。 |
| `check_connection` | 未派发。核对绑定，使用 `remote_workspace` 检查远端通路，修复后再决定是否重试。 |

`START_NOT_SENT` 表示未派发，`START_UNCONFIRMED` 表示已派发但前台没有拿到完整回执。底层 SSH 或执行器交换先超时时，`transportCode` 保留底层错误码。`reason` 区分超时（`timeout`）、宿主取消（`cancelled`）和其他错误（`failure`）。`stage` 指明截止或失败时正在进行的步骤：`discovery` 发现绑定、`ssh_connect` 建连、`helper_install` 部署执行器、`task_register` 登记、`task_record` 本地保存、`task_start` 派发、`handoff` 交接观察。宿主取消后若没有收到回执，先查原会话的 `remote_pending`。

`remote_bash` 仅返回启动回执（`starting`）时，任务编号不代表执行完毕。以 `observing: true` 为本次任务的接管回执，不能用某次全局 `remote_service` 的进程快照代替。主动通知另看 `wake`：

| 回执 | 本轮怎么做 |
|---|---|
| `if_granted_idle` | ZCode 扩展需要授权和空闲会话。结束回合给扩展投递机会；此值不证明已授权。 |
| `passive` | Codex 接管时没有可用授权或通知目标，告知用户下次回原线程继续。 |
| `opted_in` | 接管的服务已核对 Codex 授权和目标；实际投递前重新验证，不能当作送达回执。 |
| `unconfirmed` | 先看 `observing`。为 `true` 时任务已接管，只是未能核实通知资格（例如授权记录不可读、检查超时或跳过），按被动恢复处理。为 `false` 且任务已登记时，ZCode 的 Stop 或任一宿主在原会话的下次输入可按原编号补接。 |

`nextAction: "inspect_result"` 表示已有完成结果，核实终态和输出再确认；`already_handled` 不重复处理。`work_or_yield` 表示有独立工作就继续，否则报告进度、结束本轮，不用 sleep 保持回合。仅在直接依赖短任务或需要核对启动时，用原编号做一次 `remote_wait`（≤10 秒）。超时仅结束这次观察，不要连续 wait、改刷 status/pending 或重复提交命令。未授权通知时，下次回原会话查结果。

`remote_output` 分别返回标准输出和错误流。默认优先读每条流的 `text`；二进制、非 UTF-8、字节切在字符中间或文本转义后超出回包预算时保留 Base64 `data`，空流可能省略。需要原始双流时传 `format: "base64"`。按各流 `nextOffset` 字节游标续读，不按字符数推进；`tail: true` 只取末尾。快速回执已含退出码；其他情况用 `remote_status` 核对。

<a id="codex-wake"></a>

#### Codex 插件：默认被动恢复，可选本机实验提醒

`remote_bash` 返回 jobId 后，回原线程用 `remote_pending` 查结果，核对 `remote_status`、`remote_output` 后再 `remote_ack`。传输用原 transferId 分别 status/ack，不触发任务提醒。

通知默认关闭，独立于 sessionStart。用户本人在同一账户和 `CODEX_HOME` 下从离线包根运行下列命令，按绑定选择一条；先用插件 `remote_setup` 的 inspect 核对 profilePath 和 codexWake。开启必须使用项目外可信 CLI 并在交互终端核对目标、输入随机确认码。不要由 Agent 代办。更新绑定、连接库或 CLI 后重新检查，失效需重新授权。

```powershell
.\runtime\node.exe build/cli/codex-wake.js status --profile "<绑定文件绝对路径>"
.\runtime\node.exe build/cli/codex-wake.js enable --profile "<绑定文件绝对路径>" --cli "<可信 codex.exe 绝对路径>"
.\runtime\node.exe build/cli/codex-wake.js disable --profile "<绑定文件绝对路径>"
```

实验接口向原线程排入用户角色消息，可能消耗模型额度，可能等到下次打开才执行。服务仅在本机读取回合摘要，可能接触同页其他消息，不保存、打印或外发正文。只有消息 ID 唯一对应已完成回合才允许下一批；异常即暂停，不用 CLI 重投，Stop、任务确认或退出码不算消费回执。关闭不保证撤回已入队消息，通知不等于操作授权。

#### ZCode 插件

- 长任务调用 `remote_bash` 并设置 `background: true`，登记并启动持久任务后立即返回 `jobId` 与 `state=starting`；主回合不被等待占用，不需要 ZCode 原生后台 Shell，也不需要 `ssh-mcp-job run` 等待器。未能正常登记时，按返回的警告和原 `jobId` 恢复。
- 若客户端异常退出后，任务一直为 `prepared`，先确认原任务是否仍需要执行。若要放弃，用原 `jobId` 调用 `remote_cancel`，核实状态变为 `cancelled` 后再 `remote_ack`。取消不会启动命令。
- 升级或回退前请停止共用同一状态目录的旧 MCP、CLI 和等待服务，再统一更新。旧版本不识别禁止补发启动请求的 `dispatchGuarded` 标记。
- `remote_wait` 不取日志正文。需要查看输出时用 `remote_output`，从你上次实际读取的位置继续；等待结束不等于日志已读。
- 共享等待服务观察命令任务并持久化完成事件。扩展通过会话摘要确认空闲后发一条短唤醒，按宿主返回的操作编号追踪。排队、运行和等待审批期间不再发送；Stop、任务确认和超时均不能证明提醒结束。旧提醒回执未知且缺少可追踪的操作编号时，原批次留给 Prompt 或工具恢复，不阻止新结果唤醒。新版服务直接识别旧账本，无需删除文件或手工确认任务。
- 全局 `UserPromptSubmit` 钩子从本机账本读取本会话的结果，按绑定和任务编号去重，失败优先、同类最新优先。完成结果、未完成任务和传输合计最多 10 条，整个提示最多 8 KiB。其余只报数量，按绑定查 `remote_pending`、`remote_service action=list` 或 `remote_transfer_pending`。若主动唤醒未附摘要，也用这些工具查询。[同会话唤醒规则](wake-single-flight.md)
- 收到唤醒后核对状态、读取日志并处理结果，再调用 `remote_ack`；一次处理多项结果时用 `jobIds`（1–50 个编号）批量确认。`remote_pending` 可离线查看本会话未确认任务；`remote_service` 只读查看服务观察摘要。
- 未授权 `sessions.write`、扩展离线或会话不可达时，事件在账本中按有界退避后转 `deferred` 待恢复，不无限占用空闲租约，也不转发其他会话；`UserPromptSubmit` 恢复提示与 `remote_pending` 接管。冷会话是否自动拉起新轮待真实 4.2.1 实测。

旧工作区/项目模式 Codex/AGY/自动化：

- 使用恢复钩子提供的真实 `sessionId`、工作区根与 job CLI 入口运行 `run`/`wait`；CLI 自动 ensure 共享等待服务并作为客户端等待（不再有每任务本地轮询等待器）。按当前宿主后台流程运行：Codex 命令会话续读，AGY `run_command` 异步通知与 `manage_task`，旧 ZCode 工作区原生后台 Shell（仅在未迁移旧项目中）。仅在命令末尾加 `&` 不提供原对话完成跟进。

```text
node <安装目录>/build/cli/job.js run --workspace <配置文件> --session <钩子提供的标识> --command "make build"
```

任务具有明确 cwd/env，不在不同任务间继承 `cd` 或 `export`。默认 stdin 关闭、无 PTY，未设置执行上限时不自动套用旧同步工具的 30 秒限制。CLI 任务结果按既有 `task-result`/`task-started` 格式与退出码输出；共享服务是唯一观察者，按 `eventId` 去重处理。

一次处理了多项结果时，调用 `remote_ack`，传入同一会话的 `sessionId` 和 `jobIds`（1–50 个编号）。单条仍可用 `jobId` 或 CLI `ack`；`jobId` 和 `jobIds` 只能传其中一个。

批量确认按输入顺序去重，在本机校验会话和宿主归属。通过校验的远端任务合并为一次请求，远端最多用 4 个线程并行检查终态、写入回执。启动时已明确拒绝的任务只在本机确认。批量确认不等待例行维护。

选定绑定后，整批共用 25 秒预算。返回的 `acknowledged` 是已确认的编号，`failed` 是逐项错误，`unattempted` 是尚未发起确认的编号。单项失败不影响其他任务。超时或取消后不会再发送新请求，但已发出的整批任务仍可能完成。

若失败项标为 `ACK_OUTCOME_UNKNOWN`，或客户端超时、取消后没有收到回执，先用原会话、原绑定的 `remote_pending` 核对，只对仍在列表中且已经处理完结果的任务重试确认，不要重跑原命令。

### 共享等待服务管理与排查

- 状态目录：`~/.ssh-mcp-agent/service/`（可用 `SSH_MCP_SERVICE_STATE_DIR` 覆盖），含 `service.json`、`token`、`inbox/`、`events/`、`transfers/`、`waiters/` 与 `.start.lock`；POSIX 上目录 0700、文件 0600，无 TCP 监听；令牌、日志与事件不写凭据或完整敏感命令。
- 启动与租约：插件 hook 或 CLI 按需把服务以 detached 方式拉起；单例，默认 5 分钟空闲退出（`service ensure --idle-timeout <毫秒>` 可配）；活跃任务、活跃等待客户端、托管传输与即时待投递事件阻止退出，`deferred` 不阻止；服务退出不删除任务/事件/传输账本。
- 管理命令：`ssh-mcp-job service ensure|status|list|stop|reap`（无需 workspace/session）；`service list` 支持 `--workspace-id`/`--binding`/`--session` 过滤；`service stop` 支持 `--drain`/`--force`，不取消远端任务/传输；`service reap` 清理陈旧注册、死端点、旧版等待器、失效传输驱动与过期临时文件并保护 PID 复用。
- 版本协商：协议版本 1 与构建版本严格匹配；空闲不兼容可切换，忙时拒绝新登记并返回 `SERVICE_VERSION_BUSY`，旧服务排空后退出；旧 ledger schemaVersion 1 由新版本兼容读取。
- 崩溃恢复：下一个 ensure/CLI 重新拉起服务，扫描 inbox、任务记录、事件账本与传输登记核对远端状态，不重复执行远端命令/事件；未回报投递尝试转待恢复而非自动重发。
- 扩展授权：插件清单申请 `sessions.write`；拒绝不视为服务故障，事件仍可恢复；扩展只作为服务客户端轮询，不 ensure/托管服务。

## 工具报错后怎么继续

- 任务或传输编号丢失：回原宿主、绑定和对话，用 `remote_pending` 或 `remote_transfer_pending` 找回。若列表提示记录不全，优先按已知编号查状态，不要重新启动。
- 写入回包丢失：先用 `remote_read` 核对内容。编辑缺少已读范围时，读取目标片段；`metadataOnly` 只能核对版本，不授权局部编辑。
- `WORKSPACE_QUOTA_EXCEEDED`：看报错指向本机还是远端，用 `remote_workspace({"includeStorage":true})` 查该端用量。`STORAGE_FULL` 则检查对应文件系统的可用空间。

## 断线、重启与恢复

- SSH 断开时，共享等待服务退避重试（任务 500ms–8s），状态记录连接不可用与最近接触时间；远端任务继续。
- ZCode 插件模式：ZCode 退出、会话去激活（>10 分钟）或 MCP 进程关闭时，共享等待服务仍可继续观察任务并写完成事件账本；扩展在线且确认空闲时唤醒原会话，已去激活/冷会话是否拉起新轮待真实 4.2.1 实测。重新进入原对话时，`UserPromptSubmit` 插件 hook 离线注入真实会话标识、绑定、未确认任务/完成事件/待处理传输与服务状态；按原 `jobId` 查询或接续，不要重新执行原命令；未自动唤醒的事件由恢复提示/`remote_pending` 接管。
- Codex 插件：在相同 Codex 家目录重开原线程，用 `remote_pending`、`remote_transfer_pending` 核对待处理结果；不要把通知排队视为任务确认。
- 旧工作区/项目模式 Codex/AGY：恢复钩子继续提供真实对话标识与待处理任务/传输；用原 `jobId` 执行 `wait` 接回任务，不能再次 run 原命令。CLI 自动 ensure 服务。
- 服务崩溃/被杀：下一个 ensure/CLI 重新拉起；启动时从 inbox、任务记录、事件账本与传输登记恢复，不重复执行远端命令、不重复生成完成事件、不重传已确认传输块；未知投递/结果不自动重发。
- 启动确认丢失时，服务/CLI 以原编号和原参数核对远端记录。已有执行意图不重跑，无法确认时返回 unknown。
- 原对话不再使用时，结果仍保留在账本/登记中。首版不自动检测会话是否已删除，也不把结果转发给其他会话；可用配置对应的本机登记目录核查归属。ZCode 插件模式的扩展冷会话唤醒尚未真实验证，不能据此承诺“仅启动 ZCode 自动唤醒原对话”。
- `service stop` 默认优雅停止、`--drain` 等待观察中工作、`--force` 立即退出；都不取消远端任务/传输，且保留账本供下次恢复。

`wait --wait-timeout <毫秒>` 只结束本次观察。`run --execution-timeout <毫秒>` 才设置远端执行上限。主动取消使用 `remote_cancel` / CLI cancel，并核实返回状态。

## 文件与输出边界

| 项目 | 首版行为 |
|---|---|
| 目录边界 | 默认限制在 remoteRoot 内；仅用户显式选择 unrestricted 后文件工具可按绝对路径访问远端任意位置，其余文件保护不变 |
| 文件大小 | 读取与编辑无上限（流式，#9/#10）；上传与下载均无上限，走可续传传输事务（#13/#14）。inline 写入（text/base64）解码后最大 16 MiB，更大内容走上传 |
| 读后写 | 服务签发凭据；局部编辑只准修改已知范围；覆盖须显式绑定观察版本。移动、删除与目录管理不属文件工具（#20 / ADR 0007），走远端 Shell，无 readToken 保护 |
| 冲突 | 内容、身份或元数据变化后拒绝旧凭据；自身精确 edit 成功后核对写入结果并续期，其余写入口不自动续期。已提交写入的簿记失败报 `COMMITTED_UNCONFIRMED`（文件已写入，须重读后再操作，不得当未写入盲重试） |
| 编码 | 文本 UTF-8/BOM，保留原 CRLF 约定、权限与组；混合换行不整体重排。其他编码按 base64 传输 |
| 链接 | 经过符号链接的修改、多硬链接和非自有文件的替换明确不支持 |
| 搜索 | 字面量、大小写敏感、UTF-8；Linux 按 rg → GNU grep → Python 分块搜索选择后端，三后端结果一致（#11）。插件默认按 .gitignore 过滤、包含未被忽略的隐藏文件，.git 内部始终排除；无单文件大小排除，200 MiB 网表可搜索；每页结果 64 KiB、默认扫描预算 512 MiB / 10 秒，预算耗尽返回 partial 与可续游标 |
| 查找 | 递归 glob 按文件名或相对路径匹配，目录分页；最多 50,000 个条目；按 .gitignore 过滤时由 Python 遍历并跳过被忽略的目录；全量时优先 rg 枚举，不可用、失败或原始候选超限时回退 Python（#12） |
| rg | VM 未安装；Shell 直接执行 rg 会按真实退出结果返回。可由用户另行提供兼容的离线 rg，不自动安装 |
| 工具返回 | 默认有界；read 只授权实际返回片段，edit 续期不扩大到未读间隔。文件文本输出按 JSON 序列化预算限制 |
| 命令日志 | stdout/stderr 分开持久保存。默认每任务合计 256 MiB，超限终止受管理命令并明确 OUTPUT_LIMIT；工作区额度耗尽时停止保存新日志并标注 STORAGE_LIMIT（命令继续运行） |
| 日志展示 | 本机最多展示 64 KiB 前缀，其余可用 remote_output 的字节游标或 tail=true 读取；不会为丢弃内容下载完整巨量日志 |

普通 Shell 命令仍可写文件。这套机制保护专用文件工具的开发操作，不拦截所有 Shell 写入。版本检查与原子替换之间，对不遵守协作锁的外部写入者仍有竞争窗口。文件工具的创建/覆盖提交使用同文件系统临时文件加原子替换；移动与目录管理属 Shell 命令（#20），本服务不约束其执行方式，操作前自行核对目标。

## 到期回收与在线维护

任务和传输的结果、日志、读取凭据、旧 helper 与遗留临时文件按保留规则自动回收，无需定期手工清理：

- **两级触发**：远端查询类动作（status/output/transfer_status 与文件查询）顺带做一次有界懒清理（60 秒节流）；工作区 MCP 在适用的在线操作结束后异步触发本机维护检查，同一工作区复用在途检查，不占用前台等待预算；job CLI 仍按原流程触发检查，距上一轮完成超过 `policy.maintenance.intervalMs`（默认 1 小时）才真正执行一轮——每轮先回收本机登记（任务与传输记录同规则），再驱动远端一轮，两端各自有互斥锁、持久游标与项数/时长双预算（默认 100 项/2 秒），预算中断下轮从游标续扫。
- **离线补做**：完成时间戳持久化在本机状态目录；客户端退出或 SSH 断连期间到期不保证立即删除，重连后第一次操作自动补做。没有远端守护进程或 cron。
- **期限**（policy.retention 可配，变更只影响新记录）：已确认任务日志自 ack 起 3 天；已确认任务/传输结果记录自 ack 起 30 天；已结束未确认结果自结束起 30 天；结果 unknown 的记录自首次观察起 30 天（查询不续期）；中断传输数据自最后实际进展（无进展则注册）起 3 天。
- **读取凭据**：readToken 连续 3 天无成功相关读取或编辑即失效，失效的凭据记录与索引由维护轮物理删除；被回收后编辑按 READ_REQUIRED 拒绝，重新读取需要的片段即可继续编辑（旧已读范围不会复活）。
- **旧 helper 镜像**：远端 helpers/ 只保留正在运行的版本和仍被运行中进程引用的版本，其余在下一轮维护删除。升级期间的旧版本客户端重启后会自动重装所需镜像；回退部署请使用对应的离线包。
- **遗留临时文件**：编辑、写入与传输自身产生的临时文件在操作成功或明确失败时立即清理；崩溃残留（如断线时同目录下的 `.ssh-mcp-*` 临时文件）在下一次维护轮按账本登记、对象身份与持有进程三重证据核实后回收。账本查不到归属的文件不属于本服务，永远不会被自动删除；证据不全的残留保留最小管理记录并计入空间额度，继续等待核实。
- **回收后的旧请求**：标识一旦回收即被拒绝（REQUEST_EXPIRED_OR_UNKNOWN），不会因记录不存在而重新执行命令、重复提交传输或再次覆盖文件；传输过期后需重新注册传输，不伪装可续传。
- **显式执行**：`node build/cli/job.js maintain --workspace <配置文件> --session manual-maintenance` 立即跑一轮（同样受 1 小时节流）并输出两端摘要。
- **按需查看用量（#19）**：`remote_workspace` 传 `includeStorage: true` 时，返回（且仅返回）两端空间汇总：各自 `usedBytes / reservedBytes / limitBytes`、分类用量（状态目录 + 已登记临时 + 预留）、资源计数与最近一轮清理的时间和计数，序列化后不超过 4 KiB。默认不传该参数时响应与之前完全一致（不含统计）。远端不可达或统计失败时该端返回 `status: "unknown"` 与原因，不给出任何数字（不写零），本机一侧仍正常报告。计量与额度检查同口径：目标同目录的传输/编辑临时文件计入，提交后的正式目标不计入。统计与清理都不调用模型。

任务日志同时受工作区空间额度约束（与 256 MiB 每任务上限独立）：额度耗尽时停止保存新日志并明确标注 `STORAGE_LIMIT` 截断，命令本身继续运行不受影响。

## 手动日志清理（首版入口，保留兼容）

```powershell
node build/cli/job.js cleanup --workspace <配置文件> --session manual-maintenance
```

默认只清理已确认至少 7 天的终态日志；`--retention-days` 可调整，0 表示立即清理已确认日志。运行中任务和未确认结果不被清理。请求、结果与去重记录继续保留，旧任务编号不会因此再次执行。清理过的日志返回 LOGS_PURGED，不伪装成空输出。自动维护（上一节）不使用该入口的 7 天默认值。

## 离线交付

在联网 Windows 完成依赖安装、构建与测试后：

```powershell
npm.cmd run package:offline -- --output D:/Packages/ssh-mcp-windows-preview --market-output D:/Packages/zcode-preview
```

一个构建生成包根 ZCode 市场、`codex-market` 本地市场、便携 Node、独立入口及生产依赖和 `MANIFEST.json`。`--market-output` 的另一个目录只保存同一 ZCode 插件的原生 ZIP 与在线市场候选清单，不是本地市场。离线验证与同版资产发布前不切换在线市场。发布前核对 package.json、package-lock.json、ZCode 清单和根市场条目；Codex 清单从 package.json 生成。以下检查取代旧发布技能和 v4 验收单的 ZCode 双 MCP 要求。各宿主隔离安装后核对插件清单、release.json 与握手版本、一个 MCP、一个 setup 技能、本端钩子（ZCode 四个、Codex 三个）及实际 tools/list：旧 20 项加 remote_setup，21 项唯一、参数与注解符合约定，完整数组各 ≤20,480 B。

找不到 ZCode 时，使用 `runtime/node.exe scripts/zcode-offline.mjs --desktop "D:/Apps/ZCode/ZCode.exe"` 预览，再加 `--install --launch` 确认安装并启动。若现有市场来源不同、插件被禁用或版本更高，请先核对原安装，脚本不会自动替换。Codex、AGY 或旧项目仍可用 `runtime/node.exe scripts/setup-workspace.mjs ... --apply` 生成路径。Linux 端需要已有 Python 3.6+。

升级与回退按 [README 第 8 节](../../README.md) 排空、停写、备份，共用状态的插件、服务和 CLI 必须匹配。旧版不能识别新记录或有新增任务时，保留新版和最新状态按原编号恢复，不能用旧快照覆盖。
