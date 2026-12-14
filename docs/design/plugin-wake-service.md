# ZCode 插件化共享等待服务规格

状态：2026-12-15 设计与票据拆分已确认，尚未实施。本规格取代 [ADR-0002](../adr/0002-zcode-background-shell.md) 在 ZCode 插件路径上的做法，决策记录见 [ADR-0014](../adr/0014-zcode-plugin-shared-wait-service.md)；领域术语见根目录 [GLOSSARY.md](../../GLOSSARY.md)。

## 1. 背景与目标

现状下，ZCode 通过原生后台 Shell 运行 `ssh-mcp-job run` 来等待远端命令；工作区模式的会话身份、待恢复任务提示和启动指引依赖项目 `.zcode/config.json` 中的工作区 hook。该形态的问题：

- 每个长命令都依赖 Bash 后台命令一直挂着，等待器是本机逐个任务派生的进程；
- 工作区 hook 写在项目配置中，需要工作区信任；修改 hook 配置不会热更新，且项目文件承担 ZCode 专属接入；
- 会话去激活时 MCP stdio 进程被宿主整树（Windows 为 Job Object + `taskkill /T`）关闭，由 MCP 派生的等待进程不能可靠存活；
- 插件机制已经能提供全局 MCP、插件级 hook 和独立于会话的扩展进程；MCP 工具调用携带 `_meta.session_id`、`root_session_id`、`workspace_path` 等身份信息。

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
- 传输（大文件）等待复用同一服务模型，但在后续票据迁入；首期先迁移命令任务的等待与唤醒（见票据拆分文档）。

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
- MCP 服务按 `cwd` 或 `_meta.workspace_path` 定位工作区根，发现其中的绑定配置：
  - 未命名绑定：`.ssh-mcp-workspace.json`
  - 命名绑定：`.ssh-mcp-workspace.<bindingName>.json`
- 同一工作区只有一个绑定时自动选中。存在多个绑定时：
  - 需要选择绑定的工具接受可选 `binding` 参数（绑定名或 `workspaceId`）；
  - 新增只读工具 `remote_bindings` 返回当前工作区可见绑定列表、默认选择与绑定摘要；
  - 多绑定且未传 `binding` 时返回结构化错误（列出可选绑定），不静默择一。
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
8. `sessionId`（string，可选）：兼容显式覆盖；默认由 `_meta.session_id` 推断，不作为第一必填参数。

语义：

- 校验绑定、命令白名单/黑名单（沿用现有 `assertCommandAllowed` 与远端策略）。
- 通过既有 `task_register`（协议 v2）/`task_start` 流程登记并启动持久远端任务，返回：
  - `jobId`、`state`（如 `running`）、`binding`、`workspaceId`、`sessionId`（推断结果）；
  - `message` 提示结果通过唤醒与 `remote_output`/`remote_status`/`remote_ack` 处理。
- 立即返回，不等待任务完成、不占用主回合；完成等待由共享服务接管。短时间观察复用现有 `remote_wait`（上限 10 秒，只做观察，不替代完成投递）。
- 写入共享服务的任务观察登记（见 §4.4）；即使共享服务尚未运行，MCP 调用仍先落盘持久登记，后续 hook/CLI ensure 由服务接手。
- 工具标注：`readOnlyHint: false`、`destructiveHint: true`（ZCode 对该 MCP 工具风险等级为 high；ZCode 对所有 MCP 工具默认 `needsApproval: true`，继续经宿主审批流程）。命令白名单/黑名单校验保持生效。
- 不改变任务归属语义：`sessionId` 归属校验、跨会话拒绝、`remote_ack` 批量规则等沿用现有实现。

### 3.3 其他工具与只读服务状态

- 现有 `remote_read`、`remote_edit`、`remote_write`、`remote_upload`、`remote_download`、`remote_list`、`remote_find`、`remote_search`、`remote_workspace`、`remote_wait`、`remote_output`、`remote_status`、`remote_cancel`、`remote_ack`、`remote_pending`、`remote_transfer_pending`、`remote_help` 保留。
- 除 `remote_help` 等本地静态工具外，所有需要会话归属的工具都优先从 `_meta.session_id` 推断会话；`sessionId` 入参保留为可选显式覆盖（兼容非 ZCode 调用）。
- 新增只读工具 `remote_service`：
  - `action: "status"`：服务 pid、启动时间、协议/构建版本、服务状态（运行/已停止但存在账本）、活跃任务数、最近错误；
  - `action: "list"`：按当前绑定/会话列出服务观察中的任务摘要（jobId、intent、状态、开始时间、最近联系时间、事件投递状态）；
  - 不提供 `stop`/`reap` 等写操作；管理写操作只经 CLI。

## 4. 共享等待服务

### 4.1 范围与单例

- 每用户全局单例：一个服务进程服务这台机器上当前用户的所有工作区、绑定、会话与宿主（ZCode 插件，以及走 CLI 客户端的 Codex/AGY）。不使用每工作区/每绑定多实例，也不保留每任务等待器降级。
- 服务状态目录：`~/.ssh-mcp-agent/service/`（跨宿主可见，不依赖 ZCode 插件数据目录环境变量）：
  - `service.json`（0600）：pid、进程启动时间、协议版本、构建版本、端点、令牌文件路径、启动时间、最后心跳、当前观察任务数；
  - `token`（0600）：每用户随机令牌；
  - `inbox/`：MCP/CLI 在服务未运行或崩溃时提交的待观察任务登记；
  - `events/`：完成事件与投递状态（唤醒账本），事件按稳定 `eventId` 幂等。
- 任务和传输的持久状态仍保留在各绑定原有的 `localStateDir` 下，不把任务数据搬到服务目录；服务目录只放服务发现、IPC 与事件账本元数据。

### 4.2 IPC 与鉴权

- 传输：Windows 命名管道（`\\.\pipe\ssh-mcp-service-<用户标识>`），POSIX 用户目录下 UDS；不监听 TCP/HTTP 端口。
- 协议：JSON 行或长度前缀 RPC，首包握手 `hello` 带：
  - 客户端令牌（来自 `token` 文件，0600）；
  - 协议版本、客户端构建版本；
  - 客户端类型（`mcp`、`hook`、`cli`、`extension`）。
- 服务校验令牌、协议兼容性与请求中的 `workspaceId`/`binding`/`sessionId` 归属；拒绝未知字段/越权会话。
- 服务进程只以当前用户权限运行，不做提权；日志与 `service.json` 不写密码、私钥、完整命令敏感参数等秘密。
- 端点被占用视为已有实例；第二个启动者读取 `service.json` 并连接现有服务，不抢占、不并发写状态。

### 4.3 启动、租约与退出

- **懒启动**：服务不在 Desktop/扩展启动时常驻。以下路径在需要时调用 `service ensure`：
  - 插件 `Stop` hook：检测当前工作区/会话存在未确认任务或未完成观察登记时确保服务运行；
  - 插件 `UserPromptSubmit` hook：需要恢复提示时确保服务运行（或离线读取账本）；
  - CLI `ssh-mcp-job service ensure` 以及 `wait`/`run`/`start` 等客户端命令；
  - Codex/AGY 既有命令入口调用 CLI 时自然同样触发。
- `ensure` 以脱离方式（`detached`、`stdio: ignore`、`unref`）启动服务，不在 MCP 进程或 hook 超时窗口内等待服务完成业务；MCP 进程本身不启动服务。
- **租约与空闲退出**：服务记录正在观察的活跃任务与即时待投递事件。当没有活跃任务、没有处于可投递重试窗口内的完成事件后，进入 5 分钟空闲窗口（可配置）；窗口内新请求直接复用，到期优雅关闭连接并退出。服务退出不删除任务记录、完成事件和账本；下次 `ensure` 或扩展/恢复钩子可重新拉起并补投。
- **等待上限**：单个任务只要远端未到终态且未被取消，服务持续观察（网络断开时退避重试，状态记录连接不可用与最近接触时间）；不设人为等待上限。任务启动时可由调用方设置 `executionTimeoutMs`；用户可通过 `remote_cancel`/CLI cancel 或 `service stop` 中止本机等待。
- **崩溃与重启**：服务崩溃后，下一个 `ensure`/CLI 命令重新拉起；启动时扫描 `inbox/` 与账本，核对已有 `jobId` 的远端状态并从 `TaskService` 恢复观察，不重复执行远端命令（沿用 register-then-execute 与幂等核对）。
- **停止**：`service stop` 默认优雅停止（不再接新任务，等待当前不在途的登记写入后退出或按参数排空）；`--force` 立即退出，保留任务/事件账本，远端任务不受取消。

### 4.4 任务登记、观察与完成事件

1. MCP `remote_bash` 或 CLI `run`/`start` 完成远端 `task_register` + `task_start` 并写本机任务记录后，向 `~/.ssh-mcp-agent/service/inbox/` 写一个任务观察登记（含绑定 profile 路径、`workspaceId`、`sessionId`、`jobId`、`intent`、`eventId` 预约/生成规则、创建时间）；若服务正在运行，在同一操作中经 IPC 注册（失败则依赖 inbox 持久文件）。
2. 插件 hook 或 CLI `ensure` 拉起服务；服务读取 inbox，按绑定加载配置并与既有 `TaskService`/远端执行器交互，轮询任务状态与输出偏移（复用现有 `TaskService.wait` 逻辑）。
3. 任务到达终态后，服务写本地完成记录与完成事件（含 `eventId`、`jobId`、`workspaceId`、`sessionId`、`intent`、状态、退出码、耗时、输出位置/读取提示），更新唤醒账本为待投递。
4. 扩展进程连接/订阅服务，服务将可投递事件按会话分组；投递成功后写已投递/已确认（按协议 ACK），失败按有界退避重试。
5. 若事件在重试窗口内无法送达（扩展未授权、会话不可达、会话已删除等），保留在账本并标记为待恢复；不无限占用服务空闲租约，不向其他会话转发；下一次 `UserPromptSubmit` 或 `remote_pending` 读取账本并注入未确认结果。
6. 任务终态后的 `remote_ack` 仍由现有工具/CLI 完成；只有 ack 后才从待处理语义中移除，避免“只打印结果不等于已处理”。

### 4.5 版本协商与排空

- 握手携带 `protocolVersion` 与 `buildVersion`；兼容版本直接复用同一服务。
- 不兼容且服务空闲（无活跃观察任务、无即时待投递重试）：服务优雅退出，新客户端重新 `ensure` 启动新版本。
- 不兼容且仍有活跃任务/即时事件：旧服务继续等待并完成交付，拒绝来自不兼容客户端的新任务登记（返回明确 `SERVICE_VERSION_BUSY` 类结构化状态）；旧任务排空后旧服务退出，新客户端再启动新版本。旧服务不悄悄接受无法理解的协议字段。
- 服务版本切换不修改各绑定任务记录格式；事件账本带 schema 版本，由新版本兼容读取。

### 4.6 CLI 管理与状态清理

- 新增子命令组（名称可微调，实施票据固化）：
  - `ssh-mcp-job service ensure`：确保单例运行（无任务也可显式启动，随后空闲退出）；
  - `ssh-mcp-job service status`：读取服务/账本状态；
  - `ssh-mcp-job service list`：列出观察中任务、完成事件与投递状态；
  - `ssh-mcp-job service stop [--drain|--force]`：停止本机服务，默认不取消远端任务；
  - `ssh-mcp-job service reap`：清理过期的 `service.json`、死端点、遗留旧版等待器/临时文件；核对进程身份（启动时间）后才清理，避免 PID 复用误杀。
- CLI 的 `wait`/`run`/`start`/`status`/`cancel`/`pending`/`ack` 等改为共享服务客户端：`run`/`wait` 维持阻塞到终态/取消的 CLI 语义（供 Codex/AGY 现有并行机制使用），但等待由服务完成；`pending` 保持离线可读本地登记与账本；服务未运行时 CLI 先 `ensure` 再连接。
- 传输等待的迁入作为后续票据：当前 transfer-driver/transfer wait 行为暂不改，后续复用同一服务生命周期与事件账本。

## 5. 插件 hook 与接入迁移

### 5.1 允许的插件 hook（仅插件级，非工作区）

- `Stop`：钩子脚本保持薄入口；读取当前 `cwd` 与 `session_id`，判断是否存在绑定、未确认任务或服务需要；调用 `ssh-mcp-job service ensure`（必要时写登记），立即返回，不阻塞等待器，也不启动每任务进程。
- `UserPromptSubmit`：恢复提示注入——由工作区/会话发现绑定、待确认任务、未确认完成事件与服务状态，向模型注入真实会话标识、绑定列表与处理指引；离线可用的读取，不依赖 SSH。逻辑复用/迁移现有恢复提示，但由插件全局 hook 提供。
- `SessionStart`：可选远端规则/技能目录注入，保留现有 profile `sessionStart` 开关语义，默认关闭；不作为必需路径。
- 插件 hook 不需要工作区信任，自动启用 hook runner；不向项目 `.zcode/config.json` 写 hook。
- 注意 resident session 中插件 hook catalog 冻结在创建时：修改 hook 命令/脚本路径需要新会话、cold resume 或空闲会话运行时重启（插件激活变更路径）；因此 hook 只做薄确保/注入，热更新逻辑放 MCP/扩展/服务。

### 5.2 插件打包与 setup 变化

- 插件包在既有仓库根插件结构上扩展：插件全局工作区 MCP（`remote_bash` 等工具）、插件 hook（`Stop`/`UserPromptSubmit`/可选 `SessionStart`）、扩展进程与配套 skill/构建。
- 新 ZCode 绑定 setup：
  - 只生成项目内绑定配置（`.ssh-mcp-workspace.json` / `.ssh-mcp-workspace.<name>.json`）及连接配置；不再向 `.zcode/config.json` 写 hook/MCP 条目，也不需要工作区 hook 信任。
  - 保留既有 profile 字段、身份派生、`localStateDir` 语义与旧版本任务记录兼容。
- 存量迁移：
  - 检测项目 `.zcode/config.json` 中由旧 setup 生成且带归属标记的 ZCode hook/MCP 条目；
  - 先返回迁移预览；经用户确认或显式迁移动作后按归属检查移除这些条目（先摘 hook 再摘 MCP，空节点保留），Codex/AGY 条目保持不动；
  - 无法确认归属或同一位置存在其他内容时不覆盖，返回冲突/提示人工处理；
  - 旧 profile 文件保留，由新插件 MCP/hook 自动发现继续使用。

### 5.3 绑定配置与多绑定

- 项目内绑定配置文件是唯一工作区级绑定来源；插件 MCP、插件 hook、CLI 均按 `cwd`/工作区路径发现它。
- 多绑定继续使用命名绑定文件，`remote_bindings` 与 `binding` 参数按 §3.1 选择；工具侧 `sessionId` 不再作为首个必填项。
- 计划中的“用户级绑定回退”不纳入本次；项目内 profile 为主来源。

## 6. 扩展进程与唤醒

### 6.1 角色与授权

- 插件扩展进程是全 App 唯一的常驻 utilityProcess，不随会话去激活退出；只作为共享服务客户端与唤醒器，不托管服务、不承载等待循环。
- 清单声明 `sessions.write` 并需要用户授权；未授权时扩展不能唤醒（返回 `not-granted` 语义），但任务与完成事件仍在服务账本，不丢失。
- 扩展连接服务（或重连）：订阅完成事件/读取账本，按会话投递给原会话；扩展崩溃或重载后重连继续补投。扩展只处理当前会话归属的事件，不转发给其他会话。

### 6.2 唤醒消息

- 对同一会话，在一个短窗口（默认 2 秒，可配置）内到达的完成事件合并为一条唤醒输入；通过 `sessions.sendToSession` 的队列投递（沿用宿主扩展发的 `queue` 语义），不中断当前轮。
- 消息为有界摘要，不内嵌完整日志：
  - 每个任务：`jobId`、`intent`、命令预览（有界）、状态、退出码/错误摘要、耗时、`eventId`；
  - 说明：使用 `remote_output`/`remote_status` 读取日志与状态，处理结果后调用 `remote_ack`（多项可 `jobIds` 批量）；
  - 提示这是来自插件/服务的完成通知，不是用户的新指令。
- 投递回执只表示 Host 接受提交；扩展/服务记录接受的 `input_id` 或投递状态用于幂等去重；状态未知时不重复自动重发（沿用宿主 `accepted`/`unknown` 纪律），记为待确认由恢复路径处理。
- 会话已删除、已归档或不可达：事件保留在账本，标记为待恢复；不自动改投其他会话；下一次用户继续原会话时由恢复 hook 提示。
- 扩展冷会话唤醒（对已去激活/未驻留会话）在真实 ZCode 4.2.1 上尚未验证（见 §12），票据中列为实测验收门槛。

## 7. 非 ZCode 宿主

- Codex 与 AGY 不运行 ZCode 插件扩展，也不能假定有 `_meta.session_id` 约定：
  - 现有工作区 setup、`.codex/config.json`/`.codex/hooks.json`、AGY 工作区插件与 hooks 保持不变；
  - 它们的命令行等待由 `ssh-mcp-job` 客户端统一接入共享服务，行为对用户保持兼容（阻塞式 `run`/`wait` 结果格式保持既有契约）；
  - 不向 Codex/AGY 注入 ZCode 的插件级 hook/MCP 条目。
- 共享服务对它们而言只是工具后端，不要求 ZCode Desktop/扩展在线。

## 8. 失败模式

| 场景 | 预期行为 |
| --- | --- |
| Desktop 退出/重启 | 服务独立运行，活跃任务继续等待并写账本；扩展不在时事件待恢复；重启后扩展重连补投；无任务时按空闲窗口退出。 |
| 会话去激活（空闲 10 分钟） | MCP 进程关闭不影响服务；服务继续观察；完成后事件待投递，扩展可唤醒会话（冷恢复能力待实测）。 |
| 服务崩溃/被杀 | 下一个 `ensure`/CLI 重启服务；从 inbox、任务记录与账本核对远端状态恢复观察；不重跑远端命令。 |
| 会话被删除/归档 | 事件保留为待恢复，不转发其他会话；`remote_pending`/恢复钩子可查。 |
| 扩展未授权/崩溃/重载 | 完成事件留在账本；重试窗口内退避重试，超窗后待恢复；扩展重连后补投。 |
| SSH 断线/凭据不可用 | 服务退避重试，状态显示连接不可用与最近接触时间；任务保持；用户可取消或停止服务。 |
| 任务启动确认丢失 | 沿用现有 register-then-execute/幂等核对，不自动二次执行。 |
| 版本不兼容且忙 | 旧服务排空活跃任务并拒绝新登记；空闲后退出并由新客户端拉起新版。 |
| 重复 `ensure`/并发启动 | 单例端点/锁保证只有一个服务；失败方连接现有实例。 |
| 残留 PID/端点/旧等待器 | `service reap` 核对进程启动时间与端点后清理；不按 PID 猜测。 |
| 插件 hook 失败 | 不影响主轮；MCP 任务登记仍在本地；下次 UserPromptSubmit/CLI ensure 修复。 |

## 9. 安全与隐私

- 本机 IPC 端点仅当前用户可访问；令牌文件 0600；不监听网络端口。
- 服务只读取 profile 指定的 SSH 配置路径与连接引用；密码/私钥不写入 `service.json`、日志或命令行参数。
- 日志对命令与输出做必要脱敏；唤醒摘要中的命令预览有界，不倾倒完整输出或环境变量。
- 每个请求校验会话/工作区/绑定归属；跨会话访问沿用现有拒绝语义。
- `remote_bash` 保持命令白名单/黑名单与宿主 MCP 审批；风险标注为高（destructiveHint）。
- 扩展 `sessions.write` 授权是用户显式动作；未授权不视为服务故障，事件仍可恢复。

## 10. 兼容、迁移与热更新

- 既有 profile 字段、`workspaceId` 身份派生、任务/传输状态路径不变；旧任务记录可由新服务/CLI 读取。
- 旧 setup 生成的 ZCode hook/MCP 条目按 §5.2 预览后清理；历史 Codex/AGY 条目不动。
- 热更新分层：
  - 插件 MCP/Skill：配置/插件提交点变化后下一次普通模型请求跟随即有动态目录规则；
  - 插件 hook：resident session 冻结，更新需新会话/cold resume/空闲运行时重启，因此薄入口；
  - 扩展进程：重新加载扩展/插件管理成功/崩溃自动重启，不监听文件变化；
  - 共享服务：协议/构建版本协商，空闲切换、忙时排空；
  - CLI/服务端代码：新进程下一次启动自然使用新版本，不要求重启 Desktop。

## 11. 验证与验收

### 11.1 自动化契约测试（本机）

- 插件 MCP：`remote_bash` 参数顺序与校验、`sessionId` 从 `_meta` 推断与显式覆盖、多绑定默认/歧义拒绝、`binding` 选择、高风险标注、超时/取消/ack 归属、`remote_service` 只读约束。
- 共享服务：单例竞争、命名管道/UDS 权限与令牌校验、状态文件/心跳、租约与 5 分钟空闲退出（可注入时钟）、任务登记 inbox 恢复、崩溃重启核对远端状态不重复执行、版本兼容/不兼容空闲/忙时行为、`service stop/reap` 清理与 PID 复用保护。
- 唤醒：完成事件生成与 `eventId` 幂等、2 秒短窗合并且有界摘要内容、会话隔离、投递失败有界重试与账本补投、会话删除不改投。
- 插件 hook：Stop 薄入口条件与幂等、UserPromptSubmit 离线恢复上下文、旧 ZCode hook/MCP 条目预览后按归属清理且保留 Codex/AGY。
- CLI：`run`/`wait` 保持阻塞语义而等待走服务、服务未运行自动 ensure、`pending` 离线可读。
- 非 ZCode 回归：Codex/AGY setup 与 hook 文件不因本次变更而改写。

### 11.2 真实 ZCode 验收（待用户环境）

- 在 ZCode Desktop 4.2.1（本机版本）安装插件：调用 `remote_bash` 后主回合返回、不产生后台 Bash 悬挂；Stop 钩子确保服务；服务在会话去激活后继续等待；完成后扩展唤醒新轮并 ack 成功。
- 扩展 `sessions.sendToSession` 对已去激活会话的唤醒、`sessions.write` 授权弹窗与拒绝路径。
- Windows 上 hook/CLI 派生的脱离服务进程在 Desktop 退出、Window Host 重启后的存活与空闲退出。
- 插件 hook 更新、扩展“重新加载扩展”、插件升级时共享服务排空/切换。
- 旧项目迁移预览与清理后不再有工作区 hook 重复注入。

## 12. 未核实与待实测

- ZCode 桌面 4.2.1 无对应源码快照；本规格基于 4.2.0 源码快照推导的插件 hook、MCP `_meta`、扩展 `sendToSession`、插件热更新边界行为需在 4.2.1 实测确认。
- 扩展 `sessions.sendToSession` 对已去激活会话是否确实拉起新轮及冷恢复行为。
- Windows 上 Electron utilityProcess/Window Host 是否存在上层 Job Object 影响 hook/CLI 派生的脱离服务进程；服务由 hook/CLI 派生而非 MCP/扩展派生以规避已知 MCP Job。
- 插件安装/更新触发空闲会话运行时重启的覆盖范围（是否所有插件更新入口均调 `requestPluginSessionReload`）。
- 本轮未修改任何代码；实施前需按仓库 TDD 约定先写契约测试。

## 13. 票据

实施票据、依赖关系与状态见 [plugin-wake-service-tickets.md](plugin-wake-service-tickets.md)。
