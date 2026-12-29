# ZCode 插件共享等待服务真实环境验收清单

状态：2026-12-15 文档收尾与本地自动化回归完成。实现票据 #62–#69 已在集成分支 `feat/plugin-wake-service` 落地，票据 #70 完成文档、验收清单与全量回归留证；**真实 ZCode Desktop 4.2.1（Windows 本机）与 CentOS 7 远端尚未人工验收**；两轴代码审查已完成，发现项已由 `bd5d093` 修复；后续审查修复与打包验证见第 7 节，发布状态以 CHANGELOG 和 GitHub Release 为准。

关联文档：[规格](plugin-wake-service.md)、[实施票据](plugin-wake-service-tickets.md)、[ADR-0014](../adr/0014-zcode-plugin-shared-wait-service.md)、[GLOSSARY](../../GLOSSARY.md)、[使用说明](usage.md)。

## 0. 验收方法与记录规范

- 每个验收项按“操作步骤 → 预期证据 → 实际结果/记录”执行。实际结果必须填写日期、环境版本、命令或操作、输出摘要、退出码与日志/截图路径；未执行的项保持“未执行”，不得勾选通过。
- 失败项保留原始错误码、消息与日志位置；涉及 `unknown`、paused、授权拒绝或超时的情况按实际观察到的事实记录，不推测为通过。
- 验收期间如出现与本清单无关的既有测试环境失败（如 `agy.exe --strict` 的环境基线），与本清单真实手动项分开记录。
- 推荐证据目录：本次验收的临时日志放在工作树外或有界目录，例如 `D:/验收证据/zcode-wake-<日期>/`；不要提交凭据、私钥、SSH 配置原文或完整环境变量。
- 涉及服务状态的文件位于 `~/.ssh-mcp-agent/service/`（可由 `SSH_MCP_SERVICE_STATE_DIR` 覆盖）。检查内容时只查看结构、权限和脱敏字段，避免泄漏令牌或凭据。

### 环境登记

| 项目 | 实际值（验收时填写） |
|---|---|
| 日期与验收人 | 待填写 |
| Windows 版本与架构 | 待填写（本机基线：Windows 10.0.26200 x64） |
| ZCode Desktop 版本 | 待填写（目标：4.2.1） |
| 插件安装方式与版本/路径 | 待填写（市场 / git 市场 / 本地目录 / 离线包） |
| Node / npm 版本（构建机） | 待填写（本机基线：Node v24.20.0 / npm 11.6.4） |
| CentOS 版本 / Python 版本 | 待填写（目标约束：Python >= 3.6，无 root） |
| 验收工作区与绑定 profile | 待填写 |
| 服务状态目录 | 默认 `~/.ssh-mcp-agent/service/`，或实际覆盖值：待填写 |
| 证据目录 | 待填写 |

## 1. 安装、构建与接入

### 1.1 插件安装与清单加载

- [ ] 在没有系统 Node、npm、Git 的 Windows x64 环境完整解压离线 ZIP，完全退出 ZCode 后双击 `ZCode-Offline.cmd` 确认安装。核对根 `marketplace.json`、`plugins/ssh-mcp-server/.zcode-plugin/plugin.json` 和插件缓存版本均与目标版本一致。
- [ ] 确认插件清单声明了 `skills: ./plugin-skills`、扩展入口 `./extension/index.js`、授权 `sessions.write` 与 `activationEvents: ["onAvailable"]`。
- [ ] 记录实际安装路径、插件缓存目录与是否出现加载/校验错误。

**预期证据**：插件管理页/日志中的插件名、版本、路径；`plugin.json`/`marketplace.json` 解析结果；无清单加载错误。\
**实际记录**：待填写。

### 1.2 预构建插件和启动环境

- [ ] 新开会话运行 setup 技能，不执行 npm。确认插件缓存含 `release.json`、`build/index.js`、`build/core/plugin-workspace-server.js`、`build/cli/plugin-hook.js`、`build/extension/main.js` 和 `build/cli/service-host.js`，无 `node_modules/`、`node.exe`。
- [ ] 从无默认连接库的本机账户触发 setup 技能，新建测试连接，核对预览、确认、默认路径及多项目复用。密码测试只用虚拟数据，核对本机终端不回显、取消不落盘，以及对话与日志均不含口令。
- [ ] 再次从启动器打开 ZCode，确认未重复安装。验证两个 MCP 与三个进程 hook 都能解析便携 Node，退出后系统 PATH 不变。
- [ ] 仅源码开发场景：按 `plugin-skills/setup/development.md` 构建。构建前 hook 应静默退出 0，扩展包装器有界重试，不调用 `process.exit`。

**预期证据**：命令输出、退出码、构建目录文件列表、版本号一致；安装/构建失败时的完整错误。\
**实际记录**：待填写。

### 1.3 全局工作区 MCP 握手与工具面

- [ ] 确认插件提供全局 `ssh-mcp-workspace`（`build/core/plugin-workspace-server.js`）与 `ssh-mcp-setup`（`build/index.js --setup`）MCP 服务，无需项目 `.zcode/config.json` 中的 MCP 条目即可列出工具。
- [ ] 核对工具列表包含 `remote_bash`、`remote_bindings`、`remote_service`、`remote_help` 与既有文件/任务/传输工具；项目未配置绑定时，工具应返回结构化 `WORKSPACE_NOT_CONFIGURED`/绑定错误而不是崩溃。
- [ ] 检查 `remote_bash` 入参顺序与注解：第一个参数 `intent`、第二个参数 `command`；`binding`/`cwd`/`env`/`executionTimeoutMs`/`maxOutputBytes`/`sessionId` 均为可选；`readOnlyHint=false`、`destructiveHint=true`、`idempotentHint=false`。
- [ ] 确认工具调用经过 ZCode 的高风险工具审批/确认流程；记录审批弹窗文案、拒绝后的调用结果（不应启动远端任务）。
- [ ] 观察请求元数据中的工作区路径与会话标识：工具应从 `_meta.session_id` 推断会话，宿主未提供时才以 `sessionId` 后备，两者冲突返回 `SESSION_SCOPE_MISMATCH`；不猜测、不借用其他会话标识。
- [ ] 多绑定时确认 `remote_bindings`/`binding` 行为：单绑定自动选中；多绑定省略 `binding` 返回歧义错误并列出可选绑定；无效 profile 以摘要形式报告且不泄漏凭据。

**预期证据**：工具列表输出摘要（可脱敏）、`remote_bash` schema、审批记录、会话推断结果、错误结构。\
**实际记录**：待填写。

### 1.4 新 ZCode setup 与项目配置边界

- [ ] 在已有 `.zcode/config.json` 的项目执行 `remote_setup` 配置绑定；确认只生成 `.ssh-mcp-workspace*.json` 与连接配置，`config.json` 字节保持不变，`hooksInstalled=false`、`pluginManaged=true`、`zcode.configWritten=false`。
- [ ] 在全新项目执行配置；确认不会创建 `.zcode` 目录，不写项目 hook/MCP 条目，不需要 ZCode 项目钩子信任。
- [ ] 确认既有 profile 字段（连接、远端目录、状态目录、`localStateDir`、`identity`）与旧任务/传输状态保留；`inspect`/`update`/`remove` 的 `revision` 与身份锁定行为无回归。
- [ ] 指定 `clients: ["zcode", "codex"]` 或含 `"agy"` 时，确认 Codex 的 `.codex/config.toml`、`.codex/hooks.json` 与 AGY 的 `.agents/plugins/<pluginName>/` 仍按原规则生成，ZCode 不写项目条目。
- [ ] 运行会话规则/技能注入开关：`sessionStart` 默认关闭；带 `revision` 开启后在下一次 `SessionStart` 生效，关闭后下一次不注入，历史已注入内容不撤回。

**预期证据**：`remote_setup` 返回的 `zcode`/`hooksInstalled`/`pluginManaged`/`configWritten` 字段、`config.json` 前后哈希、生成文件清单、`inspect` 摘要。\
**实际记录**：待填写。

### 1.5 旧项目迁移（`migrate_zcode`）

- [ ] 在含有旧 setup 生成的 `ssh-workspace-*` MCP 条目与 `recovery.js`/`session-start.js` project hook 的旧项目，调用 `remote_setup action="migrate_zcode" localRoot=...`（不带 `revision`）：确认只返回预览（`revision`、`wouldRemove`、`conflicts`、`kept`），不写文件、不连 SSH。
- [ ] 带同一 `revision` 再次调用：确认只移除归属确认的旧条目（先 hook 后 MCP，一次原子写入），空节点保留；外来条目、冲突项、旧 profile、任务/传输状态、SSH 配置、Codex/AGY 文件保持不动。
- [ ] 使用过期 `revision` 调用应返回 `SETUP_CONFLICT` 且不写文件；配置文件非法 JSON、结构异常或 `.zcode` 链接到工作区外时安全失败。
- [ ] 手动入口 `node scripts/setup-workspace.mjs --zcode-migration --local-root <dir> [--apply --revision <rev>]` 行为与结论一致；迁移后新会话不再被旧 ZCode 工作区 hook/MCP 重复注入。
- [ ] 旧 profile 迁移后继续被插件全局 MCP、插件 hook 与 CLI 自动发现；旧任务编号仍可在 `remote_pending`/恢复提示中出现。

**预期证据**：预览与确认返回 JSON、`config.json` 前后差异、保留/冲突条目清单、迁移后新会话 hook 输出与工具调用结果。\
**实际记录**：待填写。

## 2. 命令、hook 与唤醒主链路

### 2.1 `remote_bash` 主链路

- [ ] 在 ZCode Desktop 4.2.1 中调用 `remote_bash`（如 `intent="build"`、`command="sleep 5; echo done"`）；确认立即返回 `jobId`、`state=starting`、绑定/工作区/会话标识与登记状态，不占用主回合，不出现原生后台 Bash 等待悬挂。
- [ ] 记录返回中的 `registration` 状态（`recorded`、服务通知状态或 warning）；服务未运行时仍应落盘 inbox 登记，后续 Stop/CLI ensure 接手。
- [ ] 检查主回合结束后远端命令确实运行，未因本机等待进程退出而取消。
- [ ] 调用 `remote_wait` 做不超过 10 秒的短观察；确认它不替代完成等待，也不产生后台等待进程。
- [ ] 用 `remote_output`/`remote_status` 读取输出与状态；触发命令白名单/黑名单拒绝时确认未执行且返回结构化错误；命令策略与高风险审批生效。

**预期证据**：`remote_bash` 返回 JSON、耗时、远端副作用证据、ZCode 工具调用/审批记录、无悬挂 Bash 进程的进程检查结果。\
**实际记录**：待填写。

### 2.2 `Stop` 插件 hook

- [ ] 当前会话没有任何未确认任务、观察登记、待投递事件或待接管传输时，触发 `Stop`：确认 hook 快速退出、不创建服务状态目录、不拉起服务（读只读状态即可）。
- [ ] 存在上述任意待处理工作时触发 `Stop`：确认以脱离方式确保共享服务运行、登记当前会话/待接管传输，并立即返回，不阻塞等待任务；重复触发幂等，不产生每任务等待进程。
- [ ] 当前工作区无绑定、绑定文件无效、输入非法或服务状态不可读时，hook 退出码为 0 且不阻塞主回合、不泄漏凭据。
- [ ] 确认 hook 不需要工作区信任，且不向项目 `.zcode/config.json` 写入内容。

**预期证据**：hook 输入/输出摘要与退出码、服务 `service.json`/进程 pid、状态目录是否创建、调用耗时。\
**实际记录**：待填写。

### 2.3 `UserPromptSubmit` 离线恢复提示

- [ ] 在没有待处理工作时触发 `UserPromptSubmit`：确认只离线读取，不启动服务、不连 SSH；提示包含真实 `sessionId`、绑定列表/摘要与服务状态行。
- [ ] 存在未确认任务、未完成观察登记、未确认完成事件与待处理传输时触发：确认提示按绑定去重列出任务 `jobId` 和状态、传输 `transferId`/状态，并在预算允许时附事件编号与投递状态，并给出 `remote_bash`/`remote_wait`/`remote_output`/`remote_status`/`remote_ack`/`remote_bindings`/`remote_service` 与 CLI 指引。
- [ ] 确认提示明确要求不要重复执行原命令、不要对同一目标重新 start；隐藏其他会话/其他绑定的任务与传输。
- [ ] 在有工作时确认能 ensure 共享服务；工作区无绑定或输入无效时输出安全空响应；读取失败时给出“不可据此认定没有未完成任务”的安全降级。
- [ ] 大量任务/事件/传输时确认输出按预算截断并提示用 `remote_pending`/`remote_service`/`service list` 查询完整列表。

**预期证据**：hook 输出 JSON/文本摘要（脱敏）、服务是否 ensure、离线 SSH 不可达时的结果、截断提示。\
**实际记录**：待填写。

### 2.4 `SessionStart` 开关

- [ ] 默认（`sessionStart` 未启用）触发 `SessionStart`：快速返回空对象，不连 SSH、不创建服务状态。
- [ ] 对绑定开启 `sessionStart` 后触发：注入远端根 `AGENTS.md` 与技能目录元数据（ZCode 额外读取 `.zcode/skills`），只给名称/描述/路径，不预读引用内容；失败/超限可见并给出可读提示。
- [ ] 多绑定分别开启/关闭时确认只合并启用绑定，总输出受预算限制并带截断标记；关闭后下一次 `SessionStart` 不再注入。

**预期证据**：hook 输出、远端规则/技能列表、开关切换前后对比、失败兜底输出。\
**实际记录**：待填写。

### 2.5 会话去激活后服务继续观察

- [ ] 对一个运行超过 10 秒的远端任务调用 `remote_bash`，等待 ZCode 会话去激活（空闲超过 10 分钟）或主动使其退出/关闭窗口宿主；确认该绑定的 MCP stdio 进程关闭后共享服务仍运行并持续观察任务。
- [ ] 确认任务最终完成并写入完成事件账本、清理 inbox 登记；没有遗留的每任务等待器或孤儿进程。
- [ ] 检查 `ssh-mcp-job service status` 与 `service list` 中的观察任务、活跃任务与待投递事件状态。

**预期证据**：任务完成时间、`service.json`/`service list` 输出、进程树前后对比、账本事件文件摘要。\
**实际记录**：待填写。

### 2.6 任务完成后的扩展唤醒

- [ ] 同一忙碌会话中让 7 个短任务相隔 3 秒以上完成：队列应无新增插件输入。无需用户发消息，转为空闲后只发一条短提醒，其他会话可独立唤醒。
- [ ] 检查扩展输入是否触发全局 `UserPromptSubmit`。触发时确认跨绑定结果合并为一份；未触发时确认短提醒能引导模型查 `remote_pending` 与 `remote_service action=list`。
- [ ] 用户先输入时，确认随本轮带出结果，不再为这批另发提醒。在多绑定下混合 15 项以上记录，失败优先，最多 10 条、8 KiB，超出只报数量。核实同一任务不在多个类别重复出现。
- [ ] 在空闲检查与发送间让会话变忙，观测原操作的 `commandId`。队列或等待审批持续超过 5 分钟，穿插 Stop、任务确认、重载扩展，均不得产生第二条提醒。删除或中断后核查被动恢复路径。
- [ ] 扩展投递后处理任务并调用 `remote_ack`（单项或 `jobIds` 批量）；确认账本事件转为已确认，之后不再重复唤醒；若任务在完成事件投递前已被确认，确认事件被抑制或确认。
- [ ] 多次完成/重试场景下确认同一事件不重复发送；`accepted` 回执按 `inputId`/`commandId` 幂等去重。
- [ ] 用隔离账本模拟丢回执、无 `commandId` 的旧批次和跨页积压，重启新版服务后在原会话完成新任务。确认仅新批次触发一次提醒，原批次未被自动确认，迟到的失败或中断回执不覆盖后来完成的任务。

**预期证据**：会话中收到的唤醒消息原文/摘要、发送时间与合并批次、`service list` 中事件状态（`pending`/`delivered`/`confirmed`）、`remote_pending` 前后变化。\
**实际记录**：待填写。

### 2.7 扩展 `sessions.write` 授权弹窗与拒绝路径

- [ ] 插件安装/首次激活扩展时观察 `sessions.write` 授权弹窗文案；允许后确认扩展能投递唤醒并回报回执。
- [ ] 拒绝授权或授权被撤销时：确认扩展不崩溃、不阻塞宿主，无法读取会话状态时不提交，若提交被拒绝则为 `not-granted` 类；完成事件继续保留在账本（按有界重试后转 `deferred`），由恢复提示或 `remote_pending`/`service list` 可见。
- [ ] 重新授权后确认扩展重连/重试可在可投递窗口内补投；已 `unknown` 的投递不自动重发。

**预期证据**：授权弹窗截图/日志、拒绝后的 `service list`/账本事件状态、重新授权后的投递记录。\
**实际记录**：待填写。

### 2.8 冷会话唤醒（此前未验证，必须实测记录）

- [ ] 创建会话 A 发起长任务后关闭/去激活会话 A（超过 10 分钟或按宿主机制使之不再驻留），等待任务完成并触发扩展唤醒。
- [ ] **明确记录 ZCode Desktop 4.2.1 是否会将已去激活/未驻留会话 A 重新拉起并产生新一轮处理**；若会，记录新轮输入来源标识、上下文与 `remote_ack` 行为；若不会，记录事件在账本中保留为待恢复，并在下次用户继续会话 A 时由 `UserPromptSubmit` 恢复提示接管。
- [ ] 该项在此之前没有真实 ZCode 4.2.1 证据，不得依据自动化测试或 4.2.0 源码推定通过；无论结果如何均如实记录版本、时间、会话状态与证据。

**预期证据**：会话 A 状态截图/日志、服务账本事件状态、扩展日志、是否拉起新轮的明确结论。\
**实际记录**：待填写（未验证）。

### 2.9 `root_session_id` 元数据记录

- [ ] 在 ZCode Desktop 4.2.1 中观察主会话与子代理调用 `remote_bash`/`remote_workspace` 时 MCP `_meta` 实际携带的字段：是否包含 `session_id`、`root_session_id`、`workspace_path`、`runtime_scope` 以及嵌套 `com.zcode/request-context` 结构。
- [ ] 记录实现约定：当前插件 MCP 以请求 `session_id` 作为归属，包含子代理调用；**不使用 `root_session_id`**。确认 4.2.1 是否补齐/改变了 `root_session_id` 或会话字段；若实际行为与约定不符，记录差异并作为待评审问题，不临时猜测归属标识。

**预期证据**：脱敏后的 `_meta` 字段记录（至少字段名与示例值）、跨会话拒绝/子代理会话归属结果。\
**实际记录**：待填写（待核实 4.2.1 是否补齐该字段）。

### 2.10 扩展重载、崩溃与重连补投

- [ ] 在有待投递完成事件时触发“重新加载扩展”或终止扩展进程，确认 ZCode/扩展宿主按机制自动重启扩展；扩展作为客户端重新连接服务，不启动或托管服务。
- [ ] 重连后确认可投递事件继续投递；投递前已持久化尝试记录，崩溃/断线后同事件不盲目重发；未确认结果标为待恢复。
- [ ] 扩展连接失败时按有界退避重连且不创建服务状态目录。

**预期证据**：扩展日志、服务 `service list` 状态变化、重启前后事件只投递一次的证据。\
**实际记录**：待填写。

### 2.11 插件 hook catalog 冻结与新会话加载

- [ ] 在 resident 会话中修改插件 hook 脚本路径/命令或更新构建产物，确认旧会话的 hook catalog 仍冻结在创建时；新会话、cold resume 或空闲会话运行时重启后加载新 catalog。
- [ ] 确认 `hooks/entry.mjs` 是稳定薄包装器，动态导入 `build/cli/plugin-hook.js`，更新构建无需改写 hook 入口；hook 仅做薄确保/注入，热更新逻辑在 MCP/扩展/服务。
- [ ] 记录实际 ZCode 4.2.1 的 resident session 行为与生效边界。

**预期证据**：新旧会话 hook 日志/命令列表、修改前后插件清单与构建时间、生效观察。\
**实际记录**：待填写。

### 2.12 插件升级与服务版本切换

- [ ] 在插件缓存旧版本与新版本并存时，按升级流程停止/重启旧 MCP 进程与 CLI，刷新市场并更新插件，在新版本目录运行 setup 技能重建依赖；记录旧版服务与新版本客户端的版本握手结果。
- [ ] 服务空闲时确认不兼容版本可平滑切换（旧服务优雅退出，新客户端 ensure 启动新版本）；服务忙（活跃任务/即时事件）时确认返回结构化 `SERVICE_VERSION_BUSY`，旧服务排空后退出再切换。
- [ ] 旧账本事件与旧任务/传输记录在新版本服务下可读，不被静默丢弃或重复执行。

**预期证据**：`ssh-mcp-job service status` 中协议/构建版本、切换前后 `service list`、任务/事件连续性结果。\
**实际记录**：待填写。

## 3. 共享等待服务生命周期与安全

### 3.1 空闲退出与工作租约

- [ ] 无活跃任务、无活跃等待客户端、无托管传输驱动、无即时待投递事件时，服务在默认 5 分钟空闲窗口后优雅退出并移除/更新注册信息；空闲窗口内新请求复用现有实例。
- [ ] 存在活跃任务、活跃 `waitTask` 客户端或服务托管传输驱动时，确认不会空闲退出；存在 `pending` 即时待投递事件时保持运行，事件超窗转 `deferred` 后允许空闲退出且保留账本。
- [ ] 用 `service ensure --idle-timeout <ms>`（或测试配置）验证可配置窗口；服务退出后状态目录中的任务记录、完成事件与账本保留，下一次 `ensure` 可恢复。
- [ ] 检查心跳字段（`lastHeartbeatAt`）与状态文件更新，但心跳不错误地延续空闲计时的语义偏差。

**预期证据**：启动/退出时间、`service status` 输出、进程存活检查、退出后状态目录文件清单。\
**实际记录**：待填写。

### 3.2 `ssh-mcp-job service` 管理命令

- [ ] 无 `--workspace`/`--session` 运行 `ssh-mcp-job service ensure`、`status`、`list`、`stop`、`reap`，确认输出 JSON 结构与退出码符合契约。
- [ ] `service list` 支持并验证 `--workspace-id`、`--binding`、`--session` 过滤，且这些过滤仅对 `list` 有效；`service stop` 支持 `--force` 与 `--drain`，不能同时使用；`--idle-timeout` 仅对 `ensure` 有效；非法组合返回 `INVALID_OPTION`。
- [ ] 验证 `stop` 默认/排空/强制行为：不取消远端任务，保留 inbox 与账本；`--drain` 等待观察中工作完成；`--force` 立即退出但仍保留账本。
- [ ] 验证 `service reap`：清理过期 `service.json`、死端点、旧版 `waiters/` 等待器记录、陈旧临时文件与失效传输驱动/登记；不删除可恢复记录，不终止存活服务或正在运行的驱动；对 PID 复用给出保护结果而非误杀。

**预期证据**：各命令输出与退出码、`--help` 摘要、状态目录前后变化、无关进程 PID 未被终止的记录。\
**实际记录**：待填写。

### 3.3 PID 启动时间保护与残留清理

- [ ] 构造过期注册信息指向已被无关进程复用的 PID：运行 `service reap` 与 `service stop --force`，确认不终止无关进程，并将该 PID 记录为复用/跳过。
- [ ] 构造死端点/POSIX socket 残留、过期临时文件、旧版等待器进程：确认 `reap` 仅在进程启动时间或命令行归属验证通过时清理；超龄临时文件按阈值清理。
- [ ] 确认 `service.json` 中 `processStartTime` 为不可比较/缺失时的保守行为（跳过或报告身份不可用，不猜测杀进程）。

**预期证据**：`service reap` JSON 结果中的 `pidReused`/`skipped`/`terminated*` 字段、无关进程仍存活的检查。\
**实际记录**：待填写。

### 3.4 版本兼容、单例与并发

- [ ] 同时从多个进程/窗口调用 `service ensure` 或 CLI `run`/`transfer`：确认只存在一个服务实例，竞争者连接现有实例或退出，不并发写状态，不遗留竞争者进程。
- [ ] 协议版本或构建版本不兼容时：空闲服务收到握手拒绝并优雅退出，客户端重新 ensure 启动兼容版本；忙时拒绝新客户端并返回 `SERVICE_VERSION_BUSY`（带服务版本信息），旧服务排空后切换。
- [ ] 状态查询/`reap` 对不兼容但存活的旧服务保持只读探测，不因查询意外触发空闲退出。

**预期证据**：并发命令输出、实际服务进程数、版本字段、`SERVICE_VERSION_BUSY`/不兼容错误结构。\
**实际记录**：待填写。

### 3.5 服务崩溃/被杀后的恢复

- [ ] 在有运行中任务、inbox 登记、未投递完成事件或托管传输时强制终止服务进程；下一次 `Stop`/`UserPromptSubmit`/CLI ensure 重新拉起服务。
- [ ] 确认服务启动时扫描 `inbox/`、任务记录、事件账本与传输登记，核对已有 `jobId` 的远端状态并恢复观察，不重新执行远端命令、不重复生成完成事件。
- [ ] 服务被杀时处于 `unknown`/未回报的唤醒投递记录转为待恢复，不自动重发；恢复提示与 `service list` 可见。

**预期证据**：杀进程前后 `service status`/`service list`、远端副作用计数、事件 `eventId` 唯一性、恢复后任务终态与 ack 结果。\
**实际记录**：待填写。

### 3.6 Windows 上脱离服务进程存活

- [ ] 分别通过插件 hook（Stop/UserPromptSubmit）与 CLI `service ensure` 在 Windows 派生 detached 服务；确认服务不在 MCP 进程的 Job Object 内，Desktop 退出或 Window Host 重启后仍存活（有活跃任务时）。
- [ ] 在会话去激活、Desktop 关闭、Window Host 重启后观察服务进程与任务/账本；无任务后确认 5 分钟空闲退出；再次使用 CLI/插件能重新拉起。
- [ ] 记录是否发现上层 Job Object 或其他宿主机制影响 detached 服务存活；此场景真实 ZCode 4.2.1 行为需实测，自动化仅覆盖进程派生参数与契约。

**预期证据**：任务管理器/进程命令行的父子关系与存活时间、Desktop 退出前后 `service status`、空闲退出时间、日志。\
**实际记录**：待填写。

### 3.7 状态目录、权限与敏感信息

- [ ] 检查 `~/.ssh-mcp-agent/service/` 下 `service.json`、`token`、`inbox/`、`events/`、`transfers/`、`waiters/`（旧版兼容）与启动锁文件的存在与用途；确认各绑定任务/传输主数据仍在各自 `localStateDir`，未搬入服务目录。
- [ ] POSIX 上确认状态目录 0700、`service.json`/`token` 等 0600；Windows 上检查用户主目录/默认 ACL 与命名管道归属，记录实际权限（实现中 POSIX chmod 在 win32 跳过，需以本机观察为准）。
- [ ] 确认命名管道/UDS 仅当前用户可访问，不监听任何 TCP/HTTP 端口；握手校验每用户令牌、协议/构建版本与客户端类型，未知字段/越权请求被拒绝。
- [ ] 检查 `service.json`、事件账本、日志与命令行参数中不包含密码、私钥内容、完整敏感命令参数或环境变量；命令预览与摘要均为有界脱敏文本。

**预期证据**：目录树与权限输出、监听端口/管道检查、脱敏抽样输出、恶意/越权握手拒绝结果。\
**实际记录**：待填写。

## 4. 传输服务托管

### 4.1 MCP 传输由共享服务托管

- [ ] 调用 `remote_upload`/`remote_download` 的 `action=start`：确认快速返回 `preparing` 与 `transferId`，不等待摘要/全文完成；`totalBytesKnown` 等字段符合既有约定。
- [ ] 检查驱动由共享服务托管（`service list` 中显示活跃传输/`managed=true`/`driverRunning=true`），MCP 进程不派生 `transfer-worker.js`/独立驱动；MCP 退出或会话去激活后传输继续，调用方断开不取消传输。
- [ ] 服务不可用时确认 MCP 只持久化传输登记并返回可恢复提示（`resumeRequired=true` 等），不悄悄在 MCP 内派生长驱动；后续 hook/CLI ensure 接管。
- [ ] 确认传输完成不写入扩展唤醒完成事件账本；结果仍需通过 `remote_upload`/`remote_download` 的 `status`/`nextAction`/`ack` 或 CLI `transfer wait/status/ack` 读取与确认。

**预期证据**：`start` 返回、`service status/list` 中的传输摘要、进程检查（无 MCP 子驱动）、MCP 退出后传输进度与最终结果。\
**实际记录**：待填写。

### 4.2 Stop/UserPromptSubmit 对待接管传输的恢复

- [ ] 存在未确认传输登记时触发 `Stop`：确认离线发现待处理传输、写入持久服务登记并 ensure 服务，不阻塞主回合。
- [ ] 触发 `UserPromptSubmit`：确认恢复提示列出待处理 `transferId`/方向/状态/进度/本地与远端路径，并给出 `transfer wait`/`remote_upload`/`remote_download` 的接续与 ack 指引；其他会话/绑定的传输不出现。
- [ ] 对未完成传输确认不会自动重新 `start`；对 `paused` 保留原编号与数据，解除占用后按原编号恢复。

**预期证据**：hook 输出摘要、服务登记的传输文件、服务 `list`/`status` 变化。\
**实际记录**：待填写。

### 4.3 CLI `transfer` 走服务客户端

- [ ] 验证 `transfer start|wait|resume|status|cancel|ack` 均经共享服务（服务未运行自动 ensure），保持既有输出形态、阻塞语义与退出码：完成 `transfer-result` 退出 0，失败/取消/暂停等按既有契约返回非 0 或约定字段。
- [ ] 验证预算耗尽输出 `transfer-started`/`transfer-progress` 与编号，`transfer wait --wait-timeout` 超时输出 `transfer-wait-paused` 且保留后台驱动；`paused` 不可 ack、`unknown` 不可 ack，`ack` 只消费终态结果。
- [ ] 验证 `transfer pending` 仍离线可读，不创建服务状态、不连 SSH；CLI 服务版本忙/断连返回结构化错误且不本地回退。
- [ ] 验证既有覆盖/创建/`expectedVersion` 校验、分块与预算参数、本机允许路径边界保持生效。

**预期证据**：各命令标准输出/错误输出与退出码、服务状态/账本变化、离线 pending 检查。\
**实际记录**：待填写。

### 4.4 服务崩溃/重启/停止后的传输恢复

- [ ] 传输进行中强杀或停止共享服务（含 graceful/drain/force）：确认不取消远端传输，保留已确认偏移与临时数据；下一次 ensure 后只续传未确认数据，不重传已确认块。
- [ ] 服务重启恢复不重复执行已提交块/确认结果；`paused` 元数据与 `retryAfter` 保留，`unknown` 不自动猜测完成。
- [ ] 运行 `service reap`：清理陈旧/遗留传输驱动与失效登记，不误杀存活服务托管的驱动、存活独立端点或 PID 复用进程，不删除可续传记录；`driverRunning`/`resumeRequired` 等状态一致。

**预期证据**：杀服务/停止前后传输记录、已确认偏移曲线、最终摘要校验、`service reap` 输出与进程存活检查。\
**实际记录**：待填写。

## 5. 非 ZCode 宿主回归

### 5.1 Codex / AGY setup 与 hooks 保持不变

- [ ] 以 `clients: ["codex"]` / `["codex", "agy"]` 配置项目：确认 `.codex/config.toml`、`.codex/hooks.json` 与 AGY `.agents/plugins/<pluginName>/` 文件仍按既有规则生成，无需 ZCode 插件即可工作；Codex/AGY 的信任/重开项目流程保持原样。
- [ ] ZCode 新 setup 不写项目 `.zcode/config.json`，不向 Codex/AGY 注入 ZCode 插件 hook/MCP 条目；迁移只清理归属旧 ZCode 条目，Codex/AGY 文件字节不变。
- [ ] 检查 AGY 全局插件安装器与既有离线包脚本仍可用；在装有 ZCode 插件的机器上 AGY/Codex 行为不受影响。

**预期证据**：生成文件清单与内容差异、Codex/AGY 恢复钩子输出、AGY 校验结果。\
**实际记录**：待填写。

### 5.2 无 ZCode 插件时 CLI 等待仍经共享服务

- [ ] 在没有安装/启用 ZCode 插件的情况下使用 Codex/AGY 现有命令入口运行 `ssh-mcp-job run/wait/start/status/cancel/ack` 与 `transfer ...`：确认自动 ensure 共享服务并保持原有阻塞与结果格式。
- [ ] 验证 Codex/AGY 恢复钩子/工作区 MCP 仍能离线发现未确认任务与传输；不要求 ZCode Desktop 或扩展在线。
- [ ] 验证非 ZCode MCP 的旧工作区工具（`--workspace`）与新共享服务协作：传输驱动由服务托管，恢复提示指向正确工具，不要求工作区 hook 信任之外的 ZCode 入口。

**预期证据**：无 ZCode 插件环境下的 CLI 输出/退出码、服务状态、Codex/AGY hook 输出。\
**实际记录**：待填写。

### 5.3 本地脚本与迁移入口

- [ ] `scripts/setup-workspace.mjs` 的 configure、remove、`--zcode-migration` 预览/按 revision 应用路径与 MCP 工具一致；帮助输出准确。
- [ ] `scripts/install-agy-plugin.mjs` 与离线打包脚本仍能工作；离线根有本地市场与便携运行时，`plugins/ssh-mcp-server/` 有清单、两个 MCP、三个钩子、扩展和 setup 技能；包内不含 `.artifacts`、秘密、profile、缓存与临时文件。
- [ ] 核对市场 ZIP 与离线插件目录内文件逐项相同；桌面注册、扩展授权与激活需在真实 ZCode 4.2.1 中单独记录。

**预期证据**：脚本帮助/输出、离线包文件树与 MANIFEST、真实插件安装尝试记录。\
**实际记录**：待填写。

## 6. 自动化已覆盖与仍未验证项

### 6.1 本地自动化已覆盖范围（2026-12-15 回归）

| 主题 | 代表性测试文件 |
|---|---|
| 插件全局 MCP、`remote_bash`、绑定发现、会话推断、工具面与预算 | `test/plugin-workspace-mcp.test.js`、`test/plugin-workspace-service.test.js`、`test/plugin-workspace-inbox.test.js`、`test/wait-service-plugin-bash.test.js` |
| 共享服务单例、IPC/令牌/权限、生命周期、版本排空、reap | `test/wait-service-protocol.test.js`、`test/wait-service-lifecycle.test.js`、`test/wait-service-drain.test.js`、`test/wait-service-reap.test.js`、`test/job-service-cli.test.js` |
| 任务观察、完成事件账本、投递状态机、扩展协议 | `test/wait-service-observation.test.js`、`test/wait-service-observation-scenarios.test.js`、`test/wait-service-events.test.js`、`test/wait-service-task-ops.test.js`、`test/wait-service-extension-protocol.test.js` |
| 扩展唤醒、短窗合并、授权失败、重连与入口包装 | `test/extension-wake.test.js`、`test/extension-delivery.test.js`、`test/plugin-extension-manifest.test.js` |
| 插件级 Stop/UserPromptSubmit/SessionStart、传输恢复 | `test/plugin-hooks.test.js`、`test/plugin-hook-recovery.test.js`、`test/plugin-hook-session-start.test.js`、`test/plugin-hook-transfers.test.js`、`test/plugin-hooks-config.test.js` |
| ZCode setup 迁移与保留边界 | `test/setup-zcode-migration.test.js`、`test/setup-mcp.test.js`、`test/setup-workspace.test.js`、`test/remove-binding.test.js` |
| CLI 统一服务客户端与输出兼容 | `test/job-cli-service.test.js`、`test/job-service-cli.test.js`、`test/job-cli-transfer-service.test.js` |
| 传输服务托管与恢复 | `test/transfer-service-hosted.test.js`、`test/wait-service-transfer-ops.test.js`、`test/wait-service-reap-transfer.test.js`、`test/transfer-background.test.js`、`test/job-cli-transfer-service.test.js` |
| 既有文件/任务/传输/维护与 AGY/Codex 回归 | `test/workspace-mcp*.test.js`、`test/workspace-transfer-recovery.test.js`、`test/transfer-service.test.js`、`test/agy-integration.test.js`、`test/session-integration.test.js` 等 |

### 6.2 仍未验证项（不得凭自动化推定）

- 真实 ZCode Desktop 4.2.1 的插件安装/市场源（含从离线包目录安装）、清单校验、扩展实际激活与 `sessions.write` 授权弹窗文案。
- 真实 ZCode 4.2.1 的 MCP `_meta` 字段（尤其 `root_session_id` 是否补齐、子代理 `runtime_scope` 行为）、高风险审批与主回合不被后台等待占用。
- 扩展 `sessions.sendToSession` 对已去激活/冷会话是否拉起新轮、来源标识/审计展示、队列语义和 `inputId`/`commandId` 回执形态。
- Windows 上 Desktop 退出/Window Host 重启后由 hook/CLI 派生的 detached 共享服务实际存活及空闲退出。
- 插件 hook catalog 在 resident session 的冻结边界、插件更新/重新加载后的实际生效范围；插件升级时共享服务版本排空/切换。
- 真实 CentOS 7 远端上任务/传输/大文件与恢复全链路；真实 Windows 文件权限与 ACL 下的服务目录安全属性。
- 真实 AGY 桌面端与 Codex 宿主在无 ZCode 插件环境下的 CLI 服务化等待（仅自动化与边界模拟覆盖）。

## 7. 2026-12-15 本地自动化回归记录

### 7.1 命令与结果

| 项目 | 命令 | 日志与退出码 | 结果摘要 |
|---|---|---|---|
| 构建 | `npm run build` | `.artifacts/final-build.log`，退出码 `0` | TypeScript 构建完成；Windows 跳过 chmod；生成 `build/` |
| 全量测试 | `npm test` | `.artifacts/final-full-test.log`，退出码 `1` | `tests 619`、`pass 595`、`fail 3`、`skipped 21`、`duration_ms 57261.969` |
| 定向重跑（时序抖动） | `node --test test/wait-service-drain.test.js` | `.artifacts/retest-wait-service-drain.log`，退出码 `0` | 该套件 6 项全部通过（6/6） |
| 离线脚本检查 | `node --check scripts/package-offline.mjs`；`node scripts/package-offline.mjs --help` | `.artifacts/offline-script-check.log`（退出码 `0`）；`.artifacts/offline-help.log`（退出码 `0`） | 语法与帮助输出正常；插件文件清单已纳入打包脚本 |
| 引导文案红→绿检查 | `node --test test/plugin-workspace-mcp.test.js test/workspace-mcp.test.js` 等 | `.artifacts/tdd-guide-red.log` / `.artifacts/tdd-guide-green.log` | 新增断言先失败后通过；受影响测试 25 项通过 |
| 审查发现修复后本地回归（`fix/review-findings`） | `npm run build`；`npm test` | `.artifacts/final-build.log`（退出码 `0`）；`.artifacts/final-full-test.log`（退出码 `1`） | `tests 640`、`pass 617`、`fail 2`、`skipped 21`、`duration_ms 58737.5019`；2 项为既有 AGY `--strict` 环境基线（父/子计数），新增审查修复契约测试 21 项全部通过；真实 ZCode Desktop 4.2.1 / CentOS 7 仍待人工验收 |

### 7.2 环境与失败明细

- 环境：Windows（win32 10.0.26200 x64）、Git Bash、Node `v24.20.0`、npm `11.6.4`；`SSH_MCP_TEST_WORKSPACE` 未设置，VM 门控套件按环境跳过（包含在 21 项跳过中）。
- 已知环境基线失败 1 组（父/子计数共 2 个失败测试条目）：`test/agy-integration.test.js:174` 的 `AGY CLI strict validation of the generated Lab_1 workspace` 因本机 `agy.exe --strict` 对既有 AGY 测试生成的工作区插件给出告警（`mcp_config.json` 工具名长度提示与 `plugin.json` 缺少 logo 提示）而失败；与 #62–#70 改动无关，未修改断言、未跳过。
- 并发负载抖动 1 项：全量并行运行时 `test/wait-service-drain.test.js` 的 “keeps a busy incompatible service alive...” 在 5410ms 判定点超时；单独运行该文件 6/6 通过（退出码 0），确认为高负载时序抖动，不修改测试时限。
- 全量测试中既有离线包测试 `offline package installs a self-contained AGY global plugin that validates and shakes hands over MCP` 通过，覆盖打包脚本包含新增插件文件后的 MANIFEST 与 AGY 安装/握手冒烟；未执行或声明 ZCode 插件从离线包安装的真实宿主验证。
- 远端 `remote/` 相对基线 `5e868b5` 零改动；按仓库测试纪律复用 v3.0.0 的 WSL Python 有效记录（AGENTS.md 记载 WSL Python 222 项；该条目未单独列出跳过数），本轮未伪造新的 Python 运行记录，也未宣称真实 CentOS 7 验收通过。
- 测试结束后检查：未发现残留 `service-host.js`/`transfer-worker.js` 进程；未触碰用户主目录既有状态数据。

### 7.3 交接分支复修（基于 `64f61f9`）

在集成工作树上完成首批修复和 4 轮双轴审查修复，未以先前的通过记录代替新行为测试。针对性日志位于本地 `.artifacts/recheck-*.log`。

| 轮次 | Standards | Spec |
|---|---|---|
| 1 | 运行时换代与旧观察租约；传输初始化失败只能由发起方在取得执行权后写入 | 保留下载提交回执时间；排空时允许完成投递；多绑定确认指引带回绑定名 |
| 2 | 校验中断保留进度；清理跳过不可读和身份变化的记录；列表按帧传输 | 维护不阻塞任务编号返回；非 ZCode 任务隔离；领取唤醒前检查本地确认 |
| 3 | 启动请求持有租约；版本交接可接续传输；批量认领中途失败回滚 | CLI 启动沿用远端分阶段超时；混合绑定 hook 过滤；同协议旧服务可显式强停 |
| 4 | 清理竞争者不再按裸 PID 重复终止；状态诊断限量、列表保留明细 | 旧混合任务不误投；敏感命令预览隐藏；已受理启动完成登记；插件 pending 合并本地事件 |

- 第 3 轮集成回归复现旧版排空等待超时；可控时钟复现收件箱扫描先于窗口计时器的交错。改为账本真正离开 pending 后释放租约，相关用例通过（`recheck-r3-expire-durable.log`、`recheck-r4-drain-green.log`）。
- 第 4 轮后 `npm test`（`recheck-final-full.log`，退出码 1）：669 项，645 通过、21 跳过、3 失败。两项是上述 AGY Lab_1 的父子计数；另一项下载清单测试因墙钟预算在第 3 块前耗尽，尚未进入损坏恢复步骤。
- 将该测试改为按完成块推进时钟，保留完整性断言并增加清单内容和零重传检查，复现已确认块数不变时残缺尾行未被清理的问题。修复后构建及相关 8 项传输回归通过（`recheck-final-manifest-green.log`，退出码 0），未重复全量。远端 Python 无改动。

### 7.4 Windows x64 预构建分发

- `recheck-zcode-dist-full.log`：674 项，650 通过、21 跳过、3 失败。两个为既有 AGY Lab_1 严格校验及父测试，另一个为 Windows 维护并发测试替换 `maintenance.json` 时出现 EPERM，隔离复测通过（`recheck-zcode-lock-isolated.log`）。
- 五项分发与安装测试通过。覆盖独立插件双 MCP、钩子、扩展入口、服务启停、回环 SSH 传送辅助脚本、离线市场与市场 ZIP 内容一致、禁用/降级/来源冲突保护及同版本缓存不符。AGY 全局插件离线安装与握手测试通过。桌面验证仍按第 1 节记录。
- 在 Windows x64 用 `npm.cmd run package:offline` 生成本地候选，解压到含空格和中文的临时路径，使用独立用户目录。启动前 PATH 只含 Windows 和 System32；对 Node 子进程拦截 TCP 连接，安装与本地冒烟未触发该拦截。实际 ZCode 4.2.1 随附 CLI 通过预览、安装、重复运行、缓存清单校验，识别 2 个 MCP、3 个可运行钩子和 1 个技能。
- 市场 ZIP、解压出的插件与 ZCode 缓存的 53 个文件逐一相同。从缓存执行 setup 配置和工作区绑定查询成功（工作区 20 个工具），3 个钩子和等待服务启停通过。外层原版、setup、工作区 MCP 握手也通过。启动器的子进程用替身验证能解析外层 Node，未启动真实桌面。记录：`.artifacts/distribution-win-x64-preview/` 下的 `build-cmd.log`、`install.log`、`again.log`、`validate-cache.log`、`cache-smoke.log`、`launch-inheritance.log`。

### 7.5 setup 配置技能与连接库

- `recheck-skill-setup-suite.log`：35 项通过。覆盖连接库预览与确认、配置保留、默认路径、凭据不回显与硬链接保护，以及预构建插件从空库到创建绑定、修改策略和会话上下文。Windows 交互终端另以虚拟口令实测，输入未回显，值正确写入隔离 JSON。
- `recheck-skill-agy.log`：2 项通过，覆盖 AGY 全局插件安装、严格校验和握手。该测试与上文 Lab_1 项目插件的严格校验不同。
- 前向试用：仅根据插件内技能在隔离目录新建两条 Pageant 连接，列出并保存默认路径。未连接真实服务器。

### 7.6 AGY 工作区名称兼容修复

本机 `agy plugin validate --strict` 实测：保留 `workspace` 服务名时对外插件名 17 字符通过，18 字符告警。修复后 AGY 专项 69 项通过（`recheck-v4-agy-green.log`），含 Lab_1 严格校验、工具列表长度、v3 原地升级、同名冲突和旧版移除。此结果取代前面历史回归中该问题的失败状态。

### 7.7 v4.0.0 发布验证

- [PR #71](https://github.com/ONEGAYI/ssh-mcp-server/pull/71)：`d66a6d2` 的 Node 全量共 682 项，661 通过、21 环境跳过、0 失败；WSL Python 8 套共 222 项通过（`recheck-rel4-node.log`、`recheck-rel4-python.log`）。`f7277a7` 仅排除 ssh2 的测试目录并新增资产清单断言，离线打包与 AGY 安装相关 3 项通过（`recheck-rel4-fixtures-green.log`）。合并提交 `4a6eb39` 与该候选的受控文件一致。
- 最终 Windows x64 离线 ZIP 完整解压，在隔离用户目录用便携 Node 和 ZCode 4.2.1 CLI 安装与复查。两个 MCP、三个可运行钩子和一个 setup 技能注册成功，缓存双 MCP 及外层三种入口均报告 4.0.0。模拟上下文验证扩展激活与停用。
- [发布资产](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.0) 的大小与摘要核对通过。公开下载的原生 ZIP 与市场 SHA-256 一致。用候选清单在独立用户目录完成安装，原生 ZIP、离线源和缓存 61 个文件内容一致。两个渠道均完成建库、双绑定、策略修改、三个钩子与服务启停。

### 7.8 v4.0.1 发布验证

- [PR #73](https://github.com/ONEGAYI/ssh-mcp-server/pull/73) 修复同会话通知堆叠。模拟宿主、真实共享服务与 Stop 子进程，7 个任务相隔 3.2 秒完成：首次 Stop 前后都只投递了 1 项，第二次 Stop 后其余 6 项合并补投。真实桌面队列和 CentOS 7 验收仍按第 2.6 节执行。
- [发布准备 PR #74](https://github.com/ONEGAYI/ssh-mcp-server/pull/74) 的 `f8ea1ba` 与发布标签指向的合入提交 `f7bb9c4` 文件一致。Node 全量共 692 项：670 通过、21 环境跳过、1 项下载时序测试在第 3 块之前耗尽预算，同一构建单项复测通过。WSL Python 8 套共 222 项通过。
- [v4.0.1](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.1) 两项资产的大小和 SHA-256 已核对。Windows x64 离线 ZIP 完整解压，4,444 个清单文件校验通过。原生插件公开下载的 SHA-256 与候选市场清单一致。ZCode 4.2.1 CLI 分别在独立用户目录完成离线安装、重复运行与在线来源安装，两个缓存均与同版原生 ZIP 的 61 个文件一致。
- 插件双 MCP 及外层原版、setup、工作区入口均返回 4.0.1。setup 建库、双绑定、策略更新、三个钩子、服务启停和模拟上下文下的扩展激活与停用通过。

### 7.9 v4.0.2 发布验证

- 2026-12-19，[PR #77](https://github.com/ONEGAYI/ssh-mcp-server/pull/77) 用真实共享服务、全局钩子子进程和模拟宿主联测：会话忙碌时 7 项任务完成，未发送提醒；转为空闲后主动提醒一次。累计 18 项任务共 1 条提醒，两次 Prompt 各展开 10 条（4,256 / 4,265 字节）。真实桌面队列、冷唤醒和宿主是否对扩展输入触发全局钩子仍按第 2.6 节验收。
- [发布准备 PR #78](https://github.com/ONEGAYI/ssh-mcp-server/pull/78) 的 `5661a24` 与标签提交 `be6bb08` 文件一致。Windows x64、Node 24.20.0：`npm test` 共 705 项，683 通过、21 环境跳过、1 项失败（退出码 1，`node-full.log`）。下载恢复用例在 1 秒预算内持久化 2 块而非预期的 3 块；同构建单项复测通过（退出码 0，`transfer-isolated.log`）。`npm run test:py` 在 WSL 运行 8 套共 223 项通过（退出码 0，`wsl-python.log`）。
- [v4.0.2](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.2) 的两份资产与本地成品大小和 SHA-256 一致。离线包完整解压后校验 4,444 个清单文件；从候选市场 URL 重新下载的 ZIP 匹配清单摘要。ZCode 4.2.1 CLI 在独立用户目录完成离线安装、重复运行及公开来源安装，缓存、原生 ZIP 与离线插件 61 个文件逐一相符。插件双 MCP 和外层三个入口均返回 4.0.2；三个全局钩子、setup 建库和双绑定、服务启停及模拟扩展激活验证通过（`integrity.log`、`public-market.log`、`offline-install.log`、`online-install.log`，退出码均为 0）。

### 7.10 v4.0.3 发布验证

- [PR #101](https://github.com/ONEGAYI/ssh-mcp-server/pull/101) 与 [PR #102](https://github.com/ONEGAYI/ssh-mcp-server/pull/102) 的集成验证：本机 SSH 回环下，79 条登记分两批确认 10 条、50 条，共发出 2 个批量请求，两端 60 份回执一致，剩 19 条。模拟启动前异常退出，显式取消后 `prepared` 转为 `cancelled`，确认后待办清零，未发送启动请求。
- [发布准备 PR #103](https://github.com/ONEGAYI/ssh-mcp-server/pull/103) 的 `06d2e05` 与 [v4.0.3](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.3) 标签提交 `3cdfba1` 文件一致。Windows x64、Node 24.20.0：全量 726 项，703 通过、21 环境跳过、2 项失败（`node-full.log`，退出码 1）。下载恢复用例在 1 秒内持久化 2 块而非 3 块；Windows 维护锁的第二个竞争者命中间隔而非忙锁。同一构建两项原样串行复测均通过（`node-isolated.log`，退出码 0）。WSL Python 8 套 236 项全过（`wsl-python.log`，退出码 0）。
- 两项发布资产的名称、大小、上传状态与 SHA-256 已核对。完整解压后验证 4,455 个清单文件，原生 ZIP 直接包含插件根，与离线插件逐文件一致。公开 URL 下载的 ZIP 摘要与候选清单一致。
- ZCode Desktop 4.2.1 附带 CLI 0.18.4 使用独立用户目录、包内便携 Node 完成离线安装及重复运行。在线验证遇到网络断开，使用本机代理重试公开来源安装成功。两个缓存各 61 个文件与离线插件相同；两个渠道的插件 setup、工作区 MCP 和离线包的三个独立入口均报告 4.0.3。三个钩子、setup 测试连接建库和模拟扩展启停通过。真实桌面唤醒与 CentOS 7 仍需现场验收。

## 8. 验收结论（待填写）

| 项目 | 结论 |
|---|---|
| 真实 ZCode Desktop 4.2.1（Windows） | 未验收 / 待填写 |
| CentOS 7 远端 | 未验收 / 待填写 |
| 代码审查 | 交接后的 4 轮双轴审查修复与回归结果见第 7.3 节；AGY 严格校验修复见第 7.6 节 |
| 合入与发布 | v4.0.3 已发布，自动化证据见第 7.7–7.10 节，实机验收单独记录 |
| 阻塞项与备注 | 待填写 |
