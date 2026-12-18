# ZCode 插件化共享等待服务规格

状态：2026-12-15 已在集成分支 `feat/plugin-wake-service` 实现（#62–#69，提交 `ff35d5e`、`3c573a9`、`d72f50a`、`ba06243`、`14f5a26`、`fb0c848`、`c5708ad`、`b8cc8f4`），#70 完成文档收尾、验收清单与本地全量回归；两轴代码审查已完成，发现项由 `bd5d093` 修复；待真实 ZCode Desktop 4.2.1 / CentOS 7 人工验收。本规格取代 [ADR-0002](../adr/0002-zcode-background-shell.md) 在 ZCode 插件路径上的做法，决策记录见 [ADR-0014](../adr/0014-zcode-plugin-shared-wait-service.md)；领域术语见根目录 [GLOSSARY.md](../../GLOSSARY.md)；真实验收步骤见 [plugin-wake-service-acceptance.md](plugin-wake-service-acceptance.md)。

### 实现落地摘要（2026-12-15）

- 实现票据与提交：#62 服务底座 `ff35d5e`；#63 插件全局 MCP/绑定发现/`remote_bash` `3c573a9`；#64 任务观察/完成事件账本/版本排空 `d72f50a`；#65 扩展唤醒 `ba06243`（合并 `8697559`）；#66 插件级 hook `14f5a26`；#67 ZCode setup 迁移 `fb0c848`（合并 `ac05801`）；#68 CLI 统一服务客户端 `c5708ad`；#69 传输等待与驱动迁入共享服务 `b8cc8f4`。
- 扩展不是推送订阅，而是每 1 秒轮询服务可投递事件，同会话按 2 秒合并窗合并后调用 `sessions.sendToSession`（带 `requestId` 队列投递）；扩展只做服务客户端，不 ensure/托管服务。
- 共享服务托管后台传输驱动（`managedBy: "service"`）；MCP 与 CLI 不再派生每任务等待器或每传输独立驱动。任务观察按 1 秒轮询（失败退避 500ms–8s）；完成事件即时投递窗口 5 分钟，最多 5 次有界退避尝试（1s–30s），超窗或不可重试结果转 `deferred` 待恢复。
- **事件账本只覆盖命令任务完成事件，不扩展传输完成唤醒**：传输终态仍由服务托管的驱动写传输记录，通过 CLI `transfer wait/status/ack`、MCP `remote_upload`/`remote_download` 与恢复提示处理。
- 迁移 action 固化为 `migrate_zcode`（`remote_setup` 与手动脚本 `--zcode-migration --local-root <dir> [--apply --revision <rev>]`）；无 revision 只预览，同 revision 一次原子写入按 hooks→MCP 顺序清理归属旧条目。
- `Stop`/`UserPromptSubmit` 覆盖待处理传输：离线发现未确认传输时写持久服务登记并 ensure 服务；`UserPromptSubmit` 同时注入待恢复任务/观察登记/完成事件/传输与服务状态。
- 请求元数据以 `_meta.session_id` 为归属（包括子代理调用），不使用 `root_session_id`；ZCode 4.2.1 实际字段（含 `root_session_id` 是否补齐）列为真实验收项。
- 服务状态目录除 `service.json`、`token`、`inbox/`、`events/` 外，还使用 `transfers/`（传输服务登记）、`waiters/`（旧版等待器兼容记录）与 `.start.lock`。
- 本地自动化与真实环境边界见 §11 与 [验收清单](plugin-wake-service-acceptance.md)；真实 ZCode Desktop 4.2.1、Windows 脱离服务存活、冷会话唤醒等仍未人工验收。

## 1. 背景与目标

现状下，ZCode 通过原生后台 Shell 运行 `ssh-mcp-job run` 来等待远端命令；工作区模式的会话身份、待恢复任务提示和启动指引依赖项目 `.zcode/config.json` 中的工作区 hook。该形态的问题：

- 每个长命令都依赖 Bash 后台命令一直挂着，等待器是本机逐个任务派生的进程；
- 工作区 hook 写在项目配置中，需要工作区信任；修改 hook 配置不会热更新，且项目文件承担 ZCode 专属接入；
- 会话去激活时 MCP stdio 进程被宿主整树（Windows 为 Job Object + `taskkill /T`）关闭，由 MCP 派生的等待进程不能可靠存活；
- 插件机制已经能提供全局 MCP、插件级 hook 和独立于会话的扩展进程；MCP 工具调用预期携带 `_meta.session_id`、`workspace_path` 等身份信息（`root_session_id` 是否在 4.2.1 提供待实测，实现不依赖它）。

目标：

- ZCode 侧改为插件机制承载：插件全局 MCP 暴露工具，插件级 hook 做恢复/服务确保，扩展进程负责唤醒。
- 用每用户一个的共享等待服务统一等待所有工作区、绑定和会话的远端任务，能识别、查询、停止和清理，不遗留孤儿等待进程。
- 工作区不再写 hook 和 MCP 条目，只保留绑定配置；去掉工作区 hook 信任与热更新问题。
- 不要求完全没有 hook：允许插件级 hook，但不再有工作区 hook。
- Codex、Antigravity（AGY）现有接入和 hook 行为不变；CLI 等待命令统一改为共享服务客户端。

非目标或后续：

- 不保留“每任务一个脱离等待器”的首版降级路径；共享服务直接作为唯一等待实现。
- 不引入 suian 网关作为唤醒后端；首版仅使用插件扩展 `sessions.sendToSession`，内部保留可替换的后端接口。
- 首版不把远端交互输入、PTY、自动重跑失败任务纳入范围。
- 传输（大文件）等待与驱动已由 #69 迁入同一共享服务模型（驱动在服务内托管，传输终态仍经传输工具/CLI 与恢复提示处理，不进入扩展唤醒完成事件账本）。

## 2. 组件与职责

```text
ZCode 插件包（ssh-mcp-server）
├─ 插件全局工作区 MCP 服务（stdio）
│    ├─ remote_bash / remote_wait / remote_output / remote_status /
│    │  remote_cancel / remote_ack / remote_pending / remote_workspace /
│    │  remote_read / ... / remote_bindings / remote_service
│    └─ 按工作区发现绑定配置，从 _meta 取会话身份，启动/查询远端任务
├─ 插件 hook（全局，无工作区信任）
│    ├─ Stop：薄入口，确保共享服务运行并登记当前会话
│    ├─ UserPromptSubmit：恢复提示与未确认任务注入
│    └─ SessionStart：可选的规则/技能注入（默认关闭）
└─ 扩展进程（extension host，全 App 唯一）
     ├─ 订阅共享服务的完成事件
     ├─ 短窗合并、调用 sessions.sendToSession 唤醒原会话
     └─ 把投递结果回报服务账本

共享等待服务（每用户单例，独立于 Desktop/MCP/会话）
├─ 等待所有绑定的远端任务，维护任务观察状态
├─ 持久化完成事件与唤醒账本，处理重试与补投
├─ 本机 IPC：命名管道/UDS + 每用户令牌 + 协议握手
└─ 空闲退出、版本排空、状态查询与清理

CLI ssh-mcp-job
├─ wait/run/start/status/cancel/pending/ack 等：共享服务客户端
└─ service ensure/status/list/stop/reap：启动与管理共享服务
```

职责边界：

- MCP 进程只做短操作（登记/启动远端任务、查状态、读输出、ack）与工具暴露；不承载长等待，也不启动共享服务（避免被 MCP 的 Job Object 连坐）。
- 共享服务不由扩展或 MCP 托管；由插件 hook 或 CLI `service ensure` 以脱离方式启动。扩展只做客户端。
- 插件 hook 保持薄入口；热更新敏感的逻辑放 MCP、扩展和服务二进制。插件 hook 在 resident session 中仍是创建时的 catalog（见 §5）。
- 绑定配置仍在项目内（见 §5.3）；工作区只保留配置文件，不写 `.zcode/config.json` 的 hook/MCP 条目。

## 3. 插件 MCP 工具面

### 3.1 插件全局注册与绑定发现

- 插件包通过插件清单/`.mcp.json` 全局提供工作区 MCP 服务，不再由 setup 为每个绑定写入项目 `.zcode/config.json` 的 MCP 条目。
- MCP 服务按请求元数据 `workspace_path`、环境变量 `ZCODE_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`、进程 `cwd` 的优先级定位工作区根，只发现选择了 `zcode` 的绑定（省略 `clients` 时默认选中）；新操作复核 profile 和 SSH 连接配置，不能仅按路径沿用旧连接：
  - 未命名绑定：`.ssh-mcp-workspace.json`
  - 命名绑定：`.ssh-mcp-workspace.<bindingName>.json`（文件名中的绑定名为权威名称；与 profile 声明冲突时报 `BINDING_NAME_CONFLICT`）
  - 无效 profile 列入摘要（`valid: false` 与结构化错误），不因单个损坏配置阻塞其他有效绑定，错误消息不泄漏凭据。
- 同一工作区只有一个有效绑定时自动选中。存在多个有效绑定时：
  - 需要选择绑定的工具接受可选 `binding` 参数（绑定名或 `workspaceId`，两者均匹配时拒绝歧义）；
  - 新增只读工具 `remote_bindings` 返回当前工作区可见绑定列表、默认选择与绑定摘要；
  - 多绑定且未传 `binding` 时返回结构化 `BINDING_REQUIRED` 错误（列出可选绑定），不静默择一；无绑定返回 `WORKSPACE_NOT_CONFIGURED`。
- 绑定身份继续由既有 `workspaceId`、连接配置、远端根等派生，任务与状态目录沿用各绑定的 `localStateDir`。

### 3.2 `remote_bash`

用途：模型在 ZCode 中发起远端命令的主入口，替代“用 Bash 后台命令挂 `ssh-mcp-job run`”。

入参 schema（字段顺序即模型可见顺序）：

1. `intent`（string，必填，短文本）：本次命令的目的说明。
2. `command`（string，必填）：远端 shell 命令。
3. `binding`（string，可选）：多绑定时指定目标绑定；单绑定省略。
4. `cwd`（string，可选）：相对 `remoteRoot` 的工作目录。
5. `env`（object<string,string>，可选）：环境变量。
6. `executionTimeoutMs`（integer，可选）：远端执行超时。
7. `maxOutputBytes`（integer，可选）：远端输出上限。
8. `sessionId`（string，可选）：由 `_meta.session_id` 推断，宿主未提供时兼容显式传入，二者冲突则拒绝，不作为第一必填参数。

语义：

- 校验绑定、命令白名单/黑名单（沿用现有 `assertCommandAllowed` 与远端策略）。
- 通过既有 `task_register`（协议 v2）/`task_start` 流程登记并启动持久远端任务，返回：
  - `jobId`、`state: "starting"`（返回时远端启动已提交，不是完成状态）、`binding`、`workspaceId`、`sessionId`（推断结果）、`intent`；
  - `registration`：登记状态（`recorded` 或 `failed`）、登记 id/路径，以及服务在线时经 IPC 注册的状态（`service.status` 或结构化失败原因）；服务在线注册失败但 inbox 已落盘时附 `warning`，任务仍可按 `jobId` 查询；
  - `message` 提示结果通过共享服务观察、扩展唤醒投递，并使用 `remote_output`/`remote_status`/`remote_ack` 处理。
- 立即返回，不等待任务完成、不占用主回合；完成等待由共享服务接管。短时间观察复用现有 `remote_wait`（上限 10 秒，只做观察，不替代完成投递）。
- 写入共享服务的任务观察登记（见 §4.4）；即使共享服务尚未运行，MCP 调用仍先落盘持久登记，后续 hook/CLI ensure 由服务接手。inbox 写入失败时不丢失已启动任务（返回 `warning` 并保留 `jobId`），命令启动失败时保留已生成的 `jobId`。
- 工具标注：`readOnlyHint: false`、`destructiveHint: true`、`idempotentHint: false`（ZCode 对该 MCP 工具风险等级为 high；ZCode 对所有 MCP 工具默认 `needsApproval: true`，继续经宿主审批流程）。命令白名单/黑名单校验保持生效。
- 不改变任务归属语义：`sessionId` 归属校验、跨会话拒绝、`remote_ack` 批量规则等沿用现有实现。子代理调用同样使用请求 `session_id`；`root_session_id` 不参与归属。

### 3.3 其他工具与只读服务状态

- 现有 `remote_read`、`remote_edit`、`remote_write`、`remote_upload`、`remote_download`、`remote_list`、`remote_find`、`remote_search`、`remote_workspace`、`remote_wait`、`remote_output`、`remote_status`、`remote_cancel`、`remote_ack`、`remote_pending`、`remote_transfer_pending`、`remote_help` 保留。
- 除 `remote_help` 等本地静态工具外，所有需要会话归属的工具都优先从 `_meta.session_id` 推断会话；仅在宿主未提供时接受 `sessionId` 作为后备；不一致返回 `SESSION_SCOPE_MISMATCH`。
- 新增只读工具 `remote_service`：
  - `action: "status"`：服务 pid、启动时间、协议/构建版本、服务状态（运行/已停止但存在账本/过期注册信息）、活跃任务与待投递事件数、问题计数；在线诊断明细和最近错误由本机 CLI 提供，避免跨会话暴露。CLI 状态只列有界样本，完整明细通过 `service list` 查看；
  - `action: "list"`：按当前绑定与会话范围列出服务观察中的任务摘要（jobId、intent、状态、开始时间、最近联系时间、事件投递状态）与事件摘要；单绑定可省略 `binding`，多绑定需显式指定；
  - 不提供 `stop`/`reap` 等写操作，也不启动或创建服务状态；管理写操作只经 CLI。

## 4. 共享等待服务

### 4.1 范围与单例

- 每用户全局单例：一个服务进程服务这台机器上当前用户的所有工作区、绑定、会话与宿主（ZCode 插件，以及走 CLI 客户端的 Codex/AGY）。不使用每工作区/每绑定多实例，也不保留每任务等待器降级。
- 服务状态目录：`~/.ssh-mcp-agent/service/`（可用 `SSH_MCP_SERVICE_STATE_DIR` 覆盖；跨宿主可见，不依赖 ZCode 插件数据目录环境变量）：
  - `service.json`（0600）：schemaVersion 1、serviceId、pid、进程启动时间、协议版本、构建版本、端点、令牌文件路径、启动时间、最后心跳、当前观察任务数；
  - `token`（0600）：每用户随机令牌（并发启动原子创建并复用胜者）；
  - `inbox/`：MCP/CLI 在服务未运行或崩溃时提交的待观察任务登记；
  - `events/`：完成事件与投递状态（唤醒账本），事件按稳定 `eventId` 幂等；
  - `transfers/`：服务托管的传输登记；
  - `waiters/`：旧版每任务等待器兼容记录（供 `reap` 清理）；
  - `.start.lock`：启动/切换/清理的跨进程短锁。
  POSIX 上目录 0700、文件 0600；Windows 上按当前用户主目录/命名管道访问控制运行（实现中 chmod 仅 POSIX 生效，真实 ACL 列入验收）。
- 任务和传输的持久状态仍保留在各绑定原有的 `localStateDir` 下，不把任务数据搬到服务目录；服务目录只放服务发现、IPC 与事件账本元数据。

### 4.2 IPC 与鉴权

- 传输：Windows 命名管道（`\\.\pipe\ssh-mcp-service-<用户名净化>-<状态目录哈希>`），POSIX 状态目录下 `service.sock` UDS；不监听 TCP/HTTP 端口。
- 协议：换行分隔 JSON RPC，首包握手 `hello` 带：
  - 客户端令牌（来自 `token` 文件，0600，timing-safe 比较）；
  - 协议版本（当前为 1）、客户端构建版本；
  - 客户端类型（`mcp`、`hook`、`cli`、`extension`）。
- 服务校验令牌、协议/构建版本兼容性与请求中的 `workspaceId`/`binding`/`sessionId` 归属；拒绝未知字段/越权会话；任务写操作仅接受 CLI 客户端，唤醒投递方法仅接受扩展客户端，MCP 仅可只读查询。
- 服务进程只以当前用户权限运行，不做提权；日志与 `service.json` 不写密码、私钥、完整命令敏感参数等秘密。
- 端点被占用视为已有实例；第二个启动者读取 `service.json` 并连接现有服务，不抢占、不并发写状态；由 ensure 派生的失败竞争者会被清理，不遗留可能稍后抢占端点的进程。

### 4.3 启动、租约与退出

- **懒启动**：服务不在 Desktop/扩展启动时常驻。以下路径在需要时调用 `service ensure`：
  - 插件 `Stop` hook：检测当前工作区/会话存在未确认任务、未完成观察登记、待恢复完成事件或待接管传输时确保服务运行并登记待接管传输；
  - 插件 `UserPromptSubmit` hook：需要恢复提示时离线读取并确保服务运行（无待处理工作时不 ensure，只读状态）；
  - CLI `ssh-mcp-job service ensure` 以及 `wait`/`run`/`start`/`status`/`cancel`/`ack` 与 `transfer start/wait/...` 等客户端命令；
  - Codex/AGY 既有命令入口调用 CLI 时自然同样触发。
- `ensure` 以脱离方式（`detached`、`stdio: ignore`、`unref`）启动服务，不在 MCP 进程或 hook 超时窗口内等待服务完成业务；MCP 进程本身不启动服务。`service ensure --idle-timeout <ms>` 可配置空闲窗口；并发 ensure 通过端点/注册锁与竞争者回收保证单例。
- **租约与空闲退出**：服务记录正在观察的活跃任务、活跃等待客户端、服务托管传输驱动与即时待投递事件。当这些活跃/即时工作都不存在后，进入默认 5 分钟空闲窗口（可配置）；窗口内新请求直接复用，到期优雅关闭连接并退出。`deferred` 事件不阻止空闲退出。服务退出不删除任务记录、完成事件与账本；下次 `ensure` 或扩展/恢复钩子可重新拉起并补投。心跳默认 30 秒更新一次，但不错误延长空闲计时。
- **等待上限**：单个任务只要远端未到终态且未被取消，服务持续观察（轮询 1 秒；网络断开时按 500ms–8s 指数退避，状态记录连接不可用与最近接触时间）；不设人为等待上限。任务启动时可由调用方设置 `executionTimeoutMs`；用户可通过 `remote_cancel`/CLI cancel 或 `service stop` 中止本机等待。
- **崩溃与重启**：服务崩溃后，下一个 `ensure`/CLI 命令重新拉起；启动时扫描 `inbox/`、事件账本与 `transfers/` 登记，核对已有 `jobId` 的远端状态并从 `TaskService` 恢复观察，不重复执行远端命令（沿用 register-then-execute 与幂等核对）；未回报的投递尝试按待恢复处理，不盲目重发。
- **停止**：`service stop` 默认优雅停止（不再接新任务，等待当前不在途的登记写入后退出）；`--drain` 等待观察中工作完成后退出；`--force` 立即退出但仍保留任务/事件账本，远端任务不受取消。停止会中止服务内活跃等待客户端与托管传输驱动，但不取消远端任务/传输。

### 4.4 任务登记、观察与完成事件

1. MCP `remote_bash` 或 CLI `run`/`start` 完成远端 `task_register` + `task_start` 并写本机任务记录后，向 `~/.ssh-mcp-agent/service/inbox/` 写一个任务观察登记（含绑定 profile 路径、`workspaceId`、`bindingName`（若有）、`sessionId`、`jobId`、`intent`、创建时间、稳定登记 id）；若服务正在运行，在同一操作中经 IPC 注册（失败或服务忙时依赖 inbox 持久文件并返回可观察 warning/状态）。
2. 插件 hook 或 CLI `ensure` 拉起服务；服务读取 inbox（每 1 秒扫描），按绑定加载配置并与既有 `TaskService`/远端执行器交互，轮询任务状态与输出偏移（复用现有 `TaskService.wait` 逻辑）；连接失败按 500ms–8s 指数退避。
3. 任务到达终态后，服务写本地完成记录与完成事件（含 schemaVersion、稳定 64 位十六进制 `eventId`、`jobId`、`workspaceId`、`binding`、`sessionId`、`intent`、最多 200 字符命令预览、状态、退出码/原因、耗时、完成时间、输出与 ack 提示），更新唤醒账本为 `pending`。事件按稳定 `eventId` 幂等，不重复生成。`eventId` 沿用 `TaskService.status()` 的派生 `sha256(JSON.stringify([workspaceId, jobId, state, completedAt]))`；其中派生首项历史上标记为 `workspaceId`，实际是绑定本地身份 `WorkspaceConfig.identity` 而非 profile 的 `workspaceId`，规则保持不变以兼容既有事件。
4. 扩展进程轮询服务可投递事件，服务将可投递事件按会话分组；扩展按 2 秒短窗合并后调用 `sessions.sendToSession`，投递前持久化尝试（`requestId`/`attemptAt`），接受后写 `delivered`（含 `inputId`/`commandId` 回执标识和 `queuedAt` 或 `startedAt`），同会话后续事件等待上一批释放，可重试拒绝按有界退避（1s–30s）重试，最多 5 次；未知结果/未回报尝试转为待恢复且不自动重发。
5. 等待上一批消费时暂停计时，释放后重开 5 分钟投递窗口。若窗口内无法送达（扩展未授权、会话不可达、会话已删除等），保留在账本并转为 `deferred` 待恢复；不阻止服务空闲退出，不向其他会话转发；下一次 `UserPromptSubmit` 或 `remote_pending` 读取账本并注入未确认结果。
6. 任务终态后的 `remote_ack` 仍由现有工具/CLI 完成；只有 ack 后才从待处理语义中移除并确认事件，避免“只打印结果不等于已处理”。任务在完成事件可投递前已被 ack 时抑制/确认对应唤醒事件。
7. 传输不写入上述完成事件账本：服务托管传输驱动并更新传输记录与 `transfers/` 登记，由传输工具/CLI 与恢复提示完成结果读取与确认；扩展不会因传输完成被唤醒。

### 4.5 版本协商与排空

- 握手携带 `protocolVersion`（当前为 1）与 `buildVersion`；实现要求两者与运行中服务严格匹配才复用，不兼容时返回结构化 `SERVICE_VERSION_INCOMPATIBLE`。
- 不兼容且服务空闲（无活跃观察任务、无活跃等待客户端/托管传输驱动、无即时待投递事件）：服务优雅退出，新客户端重新 `ensure` 启动新版本；客户端等待端点释放后连接新实例。
- 不兼容且仍有活跃任务/即时事件/传输：旧服务继续等待并完成交付，拒绝来自不兼容客户端的新任务登记（返回明确 `SERVICE_VERSION_BUSY` 结构化状态，带服务版本信息）；旧任务排空后旧服务退出，新客户端再启动新版本。旧服务不悄悄接受无法理解的协议字段；`status`/`reap` 等只读探测不会意外触发空闲不兼容退出。
- 服务版本切换不修改各绑定任务记录格式；事件账本带 schemaVersion（当前为 1），由新版本兼容读取。

### 4.6 CLI 管理与状态清理

- 子命令组（均已实现）：
  - `ssh-mcp-job service ensure [--idle-timeout <ms>]`：确保单例运行（无任务也可显式启动，随后空闲退出）；
  - `ssh-mcp-job service status`：读取服务/账本状态；
  - `ssh-mcp-job service list [--workspace-id <id>] [--binding <name>] [--session <id>]`：列出观察中任务、完成事件与投递状态，可按工作区/绑定/会话过滤；
  - `ssh-mcp-job service stop [--drain|--force]`：停止本机服务，默认不取消远端任务/传输；
  - `ssh-mcp-job service reap`：清理过期的 `service.json`、死端点（含 POSIX socket）、遗留旧版等待器记录、陈旧的旧版/失效传输驱动与登记、过期临时文件与启动锁；核对进程身份（启动时间/命令行）后才清理，避免 PID 复用误杀；存活服务、存活托管驱动与可恢复记录保留。
- CLI 的 `wait`/`run`/`start`/`status`/`cancel`/`pending`/`ack` 等均为共享服务客户端：`run`/`wait` 维持阻塞到终态/取消的 CLI 语义（供 Codex/AGY 现有并行机制与自动化使用），但等待由服务完成；`pending` 保持离线可读本地登记；服务未运行时 CLI 先 `ensure` 再连接；版本忙/断连返回结构化错误且不本地回退。
- **传输也已成为共享服务客户端**（#69）：`transfer start/wait/resume/status/cancel/ack` 经服务执行，服务托管后台传输驱动，恢复中断传输不重传已确认数据，`transfer pending` 仍离线可读；传输不写入扩展唤醒完成事件账本。

## 5. 插件 hook 与接入迁移

### 5.1 允许的插件 hook（仅插件级，非工作区）

- `Stop`：钩子脚本保持薄入口（wrapper 超时 12 秒）；读取当前 `cwd` 与 `session_id`，离线发现当前会话/绑定的未确认任务、未完成观察登记、待恢复完成事件或待处理传输；存在工作时写入待接管传输登记并调用 `ssh-mcp-job service ensure`，立即返回，不阻塞等待器，也不启动每任务进程；另向已运行的同版本服务报告本会话回合结束（`sessionStopped`），失败静默。没有待接管工作时不启动服务，不创建服务目录。输入非法/无绑定/状态不可读时退出 0，不阻塞主回合。
- `UserPromptSubmit`：恢复提示注入（wrapper 超时 15 秒）——由当前会话离线发现绑定的待确认任务、观察登记、未确认完成事件、待处理传输与服务状态，向模型注入真实会话标识、绑定列表与处理指引（`remote_bash`/`remote_wait`/`remote_output`/`remote_status`/`remote_ack`/`remote_bindings`/`remote_service` 与 CLI/传输指引）；离线可用的读取，不依赖 SSH；存在工作时 ensure 服务，否则只读状态。输出受 8 KiB 预算约束并提示截断后查询完整列表。
- `SessionStart`：可选远端规则/技能目录注入（wrapper 超时 65 秒），保留现有 profile `sessionStart` 开关语义，默认关闭；仅对启用的绑定执行并受总输出预算限制（16 KiB，超出截断并提示），不作为必需路径。
- 插件 hook 不需要工作区信任，自动启用 hook runner；不向项目 `.zcode/config.json` 写 hook。`hooks/entry.mjs` 是稳定、无依赖的包装器，动态导入 `build/cli/plugin-hook.js`，构建缺失或处理失败时静默退出 0。
- 注意 resident session 中插件 hook catalog 冻结在创建时：修改 hook 命令/脚本路径需要新会话、cold resume 或空闲会话运行时重启（插件激活变更路径）；因此 hook 只做薄确保/注入，热更新逻辑放 MCP/扩展/服务。

### 5.2 插件打包与 setup 变化

- 源码根保留开发者插件结构。离线包根仅作市场，`plugins/ssh-mcp-server/` 承载预构建双 MCP、插件 hook、扩展、setup 技能和 Python 辅助脚本。JS 依赖在构建机内联，插件不携带 Node。离线启动器为桌面子进程提供外层便携 Node；在线市场候选 ZIP 直接封装同一目录，验证并发布资产后才切换。
- 新 ZCode 绑定 setup：
  - 只生成项目内绑定配置（`.ssh-mcp-workspace.json` / `.ssh-mcp-workspace.<name>.json`）及连接配置；不再向 `.zcode/config.json` 写 hook/MCP 条目，也不需要工作区 hook 信任；全新项目不会创建 `.zcode` 目录。返回 `hooksInstalled: false`、`pluginManaged: true`、`zcode.configWritten: false`。
  - 保留既有 profile 字段、身份派生、`localStateDir` 语义与旧版本任务记录兼容；Codex/AGY 的 `.codex/` 与 `.agents/plugins/` 接入保持原样。
- 存量迁移：
  - 迁移 action 固定为 `remote_setup action="migrate_zcode" localRoot=<项目绝对路径>`；手动入口为 `node scripts/setup-workspace.mjs --zcode-migration --local-root <dir> [--apply --revision <rev>]`。
  - 检测项目 `.zcode/config.json` 中由旧 setup 生成且带归属标记的 ZCode hook/MCP 条目；无 `revision` 只返回预览（`revision`、`wouldRemove`、`conflicts`、`kept`），不写文件、不连 SSH。
  - 带同一 `revision` 确认后按归属检查一次原子写入移除这些条目（先摘 hook 再摘 MCP，空节点保留），Codex/AGY 条目保持不动；过期 revision 返回 `SETUP_CONFLICT`。
  - 无法确认归属或同一位置存在其他内容时不覆盖，返回冲突/提示人工处理；非法 JSON、结构异常或 `.zcode` 重定向到工作区外安全失败。
  - 旧 profile 文件、任务/传输状态、连接配置与 Codex/AGY 文件保留，由新插件 MCP/hook 自动发现继续使用。切换 `clients` 去掉 `zcode` 时仍按归属清理该绑定旧项目条目。

### 5.3 绑定配置与多绑定

- 项目内绑定配置文件是唯一工作区级绑定来源；插件 MCP、插件 hook、CLI 均按 `cwd`/工作区路径发现它。
- 多绑定继续使用命名绑定文件，`remote_bindings` 与 `binding` 参数按 §3.1 选择；工具侧 `sessionId` 不再作为首个必填项。
- 计划中的“用户级绑定回退”不纳入本次；项目内 profile 为主来源。

## 6. 扩展进程与唤醒

### 6.1 角色与授权

- 插件扩展进程是全 App 唯一的常驻 utilityProcess，不随会话去激活退出；只作为共享服务客户端与唤醒器，不托管服务、不承载等待循环，也不 ensure 或创建服务状态目录。
- 清单声明 `sessions.write` 并需要用户授权；扩展在启动时请求一次授权（`grants.request()`），未授权或请求失败时容忍并继续运行，不能唤醒（返回 `not-granted` 语义），但任务与完成事件仍在服务账本，不丢失。
- 扩展连接服务后每 1 秒轮询可投递事件（不是服务推送订阅）；连接失败/断开按 1s–30s 指数退避重连并补投；扩展只处理事件所属会话，不转发给其他会话。扩展崩溃或重载后由宿主重启并重连继续补投。
- 扩展入口包装器 `extension/index.js` 动态加载 `build/extension/main.js`；构建缺失时以 2s–30s 有界退避重试，不调用 `process.exit`；导出 `activate`/`deactivate` 生命周期幂等。

### 6.2 唤醒消息

- 对同一会话，在一个默认 2 秒合并窗口（可配置）内到达的完成事件合并为一条唤醒输入；通过 `sessions.sendToSession` 的队列投递（带 `requestId`，沿用宿主扩展发的 `queue` 语义），不中断当前轮。扩展每会话暂存最多 50 个事件。跨窗口按[同会话单飞](wake-single-flight.md)限制在途通知：宿主接受后区分排队与立即执行，等待整批确认、Stop 推断消费或超时再合并补投。期间待投事件暂停过期，释放后重新计算 5 分钟窗口。
- 消息为有界摘要（默认最多 10 条事件/批、总长度上限 4000 字符，超出截断并说明另有事件），不内嵌完整日志、stdout/stderr 或环境变量：
  - 开头标识“这是来自 ssh-mcp 插件/共享服务的自动完成通知，不是用户的新指令”，并带 `sessionId`；
  - 每个任务：`jobId`、`intent`（有界）、命令预览（有界）、状态、退出码/错误摘要、耗时、`eventId`、完成时间；
  - 说明：使用 `remote_output`/`remote_status` 读取日志与状态，处理结果后调用 `remote_ack`（多项可 `jobIds` 批量），不得改变任务归属或转发给其他会话。
- 投递回执只表示 Host 接受提交；扩展/服务记录接受的 `inputId`/`commandId` 或投递状态用于幂等去重；状态未知时不重复自动重发（沿用宿主 `accepted`/`unknown` 纪律），记为待确认由恢复路径处理。投递前先在服务账本持久化本次尝试，等待回执期间同会话不能再次认领。崩溃、断线或自认领起 5 分钟仍无回执的尝试，转为待恢复且不自动重发。
- 可重试结果（`rejected`/`not-granted`/`forbidden`/`unavailable`）按有界退避重试（默认最多 5 次，1s–30s），超过 5 分钟窗口或次数上限转 `deferred`；会话已删除、已归档或不可达不自动改投其他会话；下一次用户继续原会话时由恢复 hook 提示。
- 扩展冷会话唤醒（对已去激活/未驻留会话）在真实 ZCode 4.2.1 上尚未验证（见 §12 与验收清单），票据中列为实测验收门槛。

## 7. 非 ZCode 宿主

- Codex 与 AGY 不运行 ZCode 插件扩展，也不能假定有 `_meta.session_id` 约定：
  - 现有工作区 setup、`.codex/config.toml`/`.codex/hooks.json`、AGY 工作区插件与 hooks 保持不变；
  - 它们的命令行等待（任务 `run`/`wait`/... 与 `transfer ...`）由 `ssh-mcp-job` 客户端统一接入共享服务，行为对用户保持兼容（阻塞式 `run`/`wait` 结果格式与退出码保持既有契约）；旧工作区 MCP（`--workspace`）的传输驱动也由共享服务托管；
  - 不向 Codex/AGY 注入 ZCode 的插件级 hook/MCP 条目。
- 共享服务对它们而言只是工具后端，不要求 ZCode Desktop/扩展在线；没有 ZCode 插件时 CLI 仍自动 ensure 服务。Codex/AGY 专属绑定不参与 ZCode 发现；混合绑定只有明确标记来自插件的任务可唤醒 ZCode。缺少来源的旧记录仍可由 CLI 按原编号恢复。

## 8. 失败模式

| 场景 | 预期行为 |
| --- | --- |
| Desktop 退出/重启 | 服务独立运行，活跃任务继续等待并写账本；扩展不在时事件待恢复；重启后扩展重连补投；无任务时按空闲窗口退出。 |
| 会话去激活（空闲 10 分钟） | MCP 进程关闭不影响服务；服务继续观察；完成后事件待投递，扩展可唤醒会话（冷恢复能力待实测）。 |
| 服务崩溃/被杀 | 下一个 `ensure`/CLI 重启服务；从 inbox、任务记录与账本核对远端状态恢复观察；不重跑远端命令。 |
| 会话被删除/归档 | 事件保留为待恢复，不转发其他会话；`remote_pending`/恢复钩子可查。 |
| 扩展未授权/崩溃/重载 | 完成事件留在账本；重试窗口内退避重试（最多 5 次），超窗或不可重试后待恢复；扩展重连后补投；未知结果不自动重发。 |
| 传输服务托管 | 服务内托管后台驱动；服务停止/崩溃保留传输记录与已确认数据，下个 ensure 从已确认偏移续传，不取消远端、不重传已确认块；不写扩展完成事件账本。 |
| SSH 断线/凭据不可用 | 服务退避重试（500ms–8s），状态显示连接不可用与最近接触时间；任务保持；用户可取消或停止服务。 |
| 任务启动确认丢失 | `START_UNCONFIRMED` 按原 `jobId` 补写观察登记并幂等核对，不重新注册命令。 |
| 版本不兼容且忙 | 旧服务排空活跃任务/即时事件/传输并拒绝新登记返回 `SERVICE_VERSION_BUSY`；空闲后退出并由新客户端拉起新版。 |
| 重复 `ensure`/并发启动 | 单例端点/锁保证只有一个服务；失败方连接现有实例，ensure 派生的失败竞争者被清理。 |
| 残留 PID/端点/旧等待器/旧传输驱动 | `service reap` 核对进程启动时间与端点/命令行后清理；不按 PID 猜测；保留存活服务/驱动与可恢复记录。 |
| 插件 hook 失败 | 不影响主轮；MCP 任务登记仍在本地；下次 UserPromptSubmit/CLI ensure 修复；wrapper 在构建缺失或处理失败时静默退出 0。 |

## 9. 安全与隐私

- 本机 IPC 端点仅当前用户可访问；POSIX 状态目录 0700、`service.json`/`token` 等 0600（Windows 上 chmod 跳过，依赖用户主目录/命名管道访问控制，真实 ACL 待验收）；不监听网络端口。
- 服务只读取 profile 指定的 SSH 配置路径与连接引用；密码/私钥不写入 `service.json`、日志或命令行参数。
- 日志对命令与输出做必要脱敏；唤醒摘要中的命令预览与 intent/错误摘要均有界，不倾倒完整输出或环境变量；事件账本只存有界摘要字段。
- 每个请求校验令牌、协议/构建版本、客户端类型与会话/工作区/绑定归属；跨会话访问沿用现有拒绝语义；未知字段拒绝。
- `remote_bash` 保持命令白名单/黑名单与宿主 MCP 审批；风险标注为高（destructiveHint）。
- 扩展 `sessions.write` 授权是用户显式动作；未授权不视为服务故障，事件仍可恢复。

## 10. 兼容、迁移与热更新

- 既有 profile 字段、`workspaceId` 身份派生、任务/传输状态路径不变；旧任务/传输记录可由新服务/CLI 读取；旧 workspace MCP（`--workspace`）保留给 Codex/AGY 与尚未迁移的旧项目使用。
- 旧 setup 生成的 ZCode hook/MCP 条目按 §5.2 用 `migrate_zcode` 预览后清理；历史 Codex/AGY 条目不动；旧 profile/连接配置保留。
- 旧版独立传输驱动入口 `build/cli/transfer-worker.js` 仅保留用于兼容既有旧驱动记录/worker，不再由 MCP 或 CLI 派生；MCP/CLI 的传输均由共享服务托管。
- 热更新分层：
  - 插件 MCP/Skill：配置/插件提交点变化后下一次普通模型请求跟随即有动态目录规则；
  - 插件 hook：resident session 冻结，更新需新会话/cold resume/空闲运行时重启，因此薄入口；
  - 扩展进程：重新加载扩展/插件管理成功/崩溃自动重启，不监听文件变化；
  - 共享服务：协议/构建版本协商，空闲切换、忙时排空；
  - CLI/服务端代码：新进程下一次启动自然使用新版本，不要求重启 Desktop。

## 11. 验证与验收

### 11.1 自动化契约测试（本机）

- 插件 MCP：`remote_bash` 参数顺序与校验、`sessionId` 从 `_meta` 推断、缺失时补充与冲突拒绝、多绑定默认/歧义拒绝、`binding` 选择、高风险标注、超时/取消/ack 归属、`remote_service` 只读约束、工具定义 20 KiB 预算。
- 共享服务：单例竞争、命名管道/UDS 权限与令牌校验、状态文件/心跳、租约与 5 分钟空闲退出（可注入时钟）、任务登记 inbox 恢复、崩溃重启核对远端状态不重复执行、版本兼容/不兼容空闲/忙时行为、`service stop/reap` 清理与 PID 复用保护。
- 唤醒：完成事件生成与 `eventId` 幂等、2 秒短窗合并且有界摘要内容、会话隔离、投递失败有界重试与账本补投、会话删除不改投、`sessions.write` 拒绝/未知结果待恢复。
- 插件 hook：Stop 薄入口条件与幂等、UserPromptSubmit 离线恢复上下文、SessionStart 开关与预算、待处理传输登记/恢复提示、旧 ZCode hook/MCP 条目 `migrate_zcode` 预览后按归属清理且保留 Codex/AGY。
- CLI：`run`/`wait` 保持阻塞语义而等待走服务、服务未运行自动 ensure、`pending` 离线可读、`service` 子命令与 `transfer` 服务客户端输出/退出码兼容。
- 传输服务托管：MCP/CLI 启动经服务托管驱动、服务崩溃/停止后只续传未确认数据、paused/unknown 不自动驱动/确认、`service reap` 清理旧驱动且保留可恢复记录。
- 非 ZCode 回归：Codex/AGY setup 与 hook 文件不因本次变更而改写；旧工作区工具定义保持 16 KiB 预算。

**2026-12-15 本地回归（审查修复后最终记录，提交 `bd5d093`）**：`npm run build` 退出码 0；`npm test` 共 640 项（617 通过 / 2 失败 / 21 环境跳过），2 项失败为已知 AGY `--strict` 环境基线父/子计数；此前一次并行高负载时序抖动（`wait-service-drain.test.js`）单独重跑 6/6 通过且最终全量未复现；`remote/` 相对 `5e868b5` 零变更，复用 v3.0.0 的 WSL Python 222 项有效记录。详细日志路径、失败原因、注入式红绿检查与已知基线见 [验收清单第 7 节](plugin-wake-service-acceptance.md#7-2026-12-15-本地自动化回归记录)。

### 11.2 真实 ZCode 验收（待用户环境，尚未验收）

完整步骤、预期证据与记录栏见 [plugin-wake-service-acceptance.md](plugin-wake-service-acceptance.md)。关键项：

- 在 ZCode Desktop 4.2.1（Windows 本机）从预构建离线包安装插件并运行 setup 技能核对连接：全局 MCP 握手、工具列表、`remote_bash` 高风险审批与主回合返回、不产生后台 Bash 悬挂；Stop 钩子仅在有工作时确保服务且幂等。
- UserPromptSubmit 离线恢复提示、SessionStart 默认关闭/开启行为、会话去激活（>10 分钟）后服务继续观察、任务完成后扩展 2 秒合并窗经 `sessions.sendToSession` 唤醒、来源标识/摘要/`remote_ack` 去重。
- 扩展 `sessions.write` 授权弹窗与拒绝路径；扩展重载/崩溃重连补投；冷会话唤醒是否拉起新轮（此前未验证，需实测记录）；`root_session_id` 是否在 4.2.1 补齐（当前实现不依赖）。
- Windows 上 hook/CLI 派生的脱离服务进程在 Desktop 退出、Window Host 重启后的存活与 5 分钟空闲退出；服务崩溃/被杀后 ensure 恢复不重复执行命令/事件。
- 插件 hook catalog 冻结与新会话加载、插件升级/重启、共享服务版本排空/切换。
- 新 ZCode setup 只生成绑定配置、`migrate_zcode` 预览/确认清理后不再有工作区 hook 重复注入；旧 profile/任务状态/Codex/AGY 保留。
- 传输服务托管全链路（MCP start 由服务托管驱动、Stop/恢复提示接管、CLI transfer 经服务、服务崩溃恢复不重传已确认数据、`service reap` 清理且不误杀）。
- CentOS 7 远端真实操作（任务/传输/恢复）与真实 Windows 服务目录权限/ACL。

## 12. 未核实与待实测

- ZCode 桌面 4.2.1 无对应源码快照；本规格基于 4.2.0 源码快照推导的插件 hook、MCP `_meta`、扩展 `sendToSession`、插件热更新边界行为需在 4.2.1 实测确认。
- 扩展 `sessions.sendToSession` 对已去激活/冷会话是否确实拉起新轮及冷恢复行为；真实宿主是否展示来源标识/审计与 `sessions.write` 授权弹窗文案。
- ZCode 4.2.1 的 `_meta` 是否补齐 `root_session_id` 或其他会话字段；当前实现按请求 `session_id` 归属，不读取 `root_session_id`。
- Windows 上 Electron utilityProcess/Window Host 是否存在上层 Job Object 影响 hook/CLI 派生的脱离服务进程；服务由 hook/CLI 派生而非 MCP/扩展派生以规避已知 MCP Job，真实 Desktop 退出/Window Host 重启存活仍待实测。
- Windows 上服务状态目录/令牌/命名管道的真实 ACL 与敏感信息检查（POSIX chmod 在 win32 跳过）。
- 插件安装/更新触发空闲会话运行时重启的覆盖范围（是否所有插件更新入口均调 `requestPluginSessionReload`）。
- 从离线入口启动真实桌面后的 Node 解析、授权和会话唤醒。CLI 注册与桌面激活分开记录，见[验收清单](plugin-wake-service-acceptance.md)。
- 真实 ZCode Desktop 4.2.1 与 CentOS 7 的端到端操作、真实 AGY 桌面端与 Codex 无 ZCode 插件环境下的服务化等待。

## 13. 票据

实施票据、依赖关系与状态见 [plugin-wake-service-tickets.md](plugin-wake-service-tickets.md)；真实验收记录模板见 [plugin-wake-service-acceptance.md](plugin-wake-service-acceptance.md)。
