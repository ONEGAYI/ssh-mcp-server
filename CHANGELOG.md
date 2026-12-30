# 更新日志

本仓库 [ONEGAYI/ssh-mcp-server](https://github.com/ONEGAYI/ssh-mcp-server) 是 [classfang/ssh-mcp-server](https://github.com/classfang/ssh-mcp-server) 的自维护 fork。上游 v1.9.2 及之前的变更见上游仓库。

## [5.2.6] - 2026-12-30

ZCode 和 Codex 的工具报错现在会说明原因和下一步，减少重复提示，避免把“没收到回包”当成“没执行”。

### Bug 修复

- 工作区外的路径被拒绝时，区分可调整的绑定范围和 SSH 白名单。只有用户明确同意，才会放宽文件工具的目录限制。[#143](https://github.com/ONEGAYI/ssh-mcp-server/pull/143)
- 下载目标是目录时改为提示补全文件名，不再建议覆盖。区分本机与远端配额、读写范围和游标失效；写入回包丢失或超限时，先核对目标，不盲目重放。[#144](https://github.com/ONEGAYI/ssh-mcp-server/pull/144)
- 单条任务报错保留原编号。启动已被拒绝时，单查和批查日志都返回中断终态，不再误报为准备中。[#144](https://github.com/ONEGAYI/ssh-mcp-server/pull/144)

> **升级提示**：先处理在途任务和传输，停止共用状态目录的旧进程并备份。同步更新插件、等待服务和 CLI，正常重启宿主后在新会话核对版本。

## [5.2.5] - 2026-12-29

ZCode 和 Codex 现在可以一次等待多个任务，不用按任务数累加等待时间。[专项优化 #140](https://github.com/ONEGAYI/ssh-mcp-server/pull/140)

### 性能与可靠性

- `remote_wait` 支持同绑定下 1–4 个不同的 `jobIds`，共用最多 10 秒。部分超时仍保留已观察的状态和已完成的结果。单条调用仍可传 `jobId`。
- 每条 SSH 连接按需复用最多四条任务通道。忙时保留一次性执行路径，不重发结果不明的请求。
- Windows x64 插件使用原生进程时间查询缩短冷启动。恢复钩子按文件版本跳过无关历史，减少重复读取；首次建立索引会有额外开销。

> **升级提示**：先排空旧任务并备份，更新共用状态目录的插件和工具。保存工作后正常重启宿主，在新会话核对版本。无需删除历史记录。

## [5.2.4] - 2026-12-29

远端不再为了写入几行日志，在账本锁内反复扫描全部历史任务。[修复与复审 #137](https://github.com/ONEGAYI/ssh-mcp-server/pull/137)

### 性能与可靠性

- 日志、临时文件和预留按同一份增量计量检查额度。任务、读取凭据、传输和维护的变更按文件结算，未写完的额度不会再分给另一个进程。
- 旧账本自动建账，保留历史任务、回执和已登记的资源。首次计量和显式空间报告仍需在锁外遍历一次；无法核实额度时停止保存新日志，标明截断，继续处理超时与取消。
- 完成事件优先使用远端自己的时间戳计算耗时，避免两台机器时钟不同造成误差。已有事件和任务 ID 不变。

> **升级提示**：先排空任务，停止共用同一状态目录的旧版进程并备份，再同步更新。不要让新旧写入端混跑。无需清空历史。慢盘上可先用 `remote_workspace(includeStorage=true)` 完成一次校准，再运行短命令。

## [5.2.3] - 2026-12-29

修复 ZCode 同一会话中旧提醒失联后，新任务完成却收不到提醒的问题。[修复与审查 #134](https://github.com/ONEGAYI/ssh-mcp-server/pull/134)

### Bug 修复

- 旧提醒无法追踪时，只对原批次及其溢出项去重。后来完成的任务在会话空闲时仍可提醒，不必清理已有账本。
- 断线后按原请求补报已知操作，迟到的回执不覆盖新任务。已知仍在排队、运行或等待审批的提醒不会被当成已结束。
- 账本暂时缺行时保留恢复依据，不误判投递或丢掉重试窗口。持续损坏的记录不再无限阻止旧服务排空。

### 性能改进

- 等待服务复用活跃事件索引，空闲轮询不再每秒重读全部历史。发送前仍复核目标文件、归属与确认状态。

> **升级提示** 请先排空任务与传输，停用共用状态目录的旧进程并备份。同步更新插件、共享等待服务和 CLI 后重启宿主。旧账本自动识别，不需要删除事件或重跑远端命令。真实桌面与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.2.2] - 2026-12-26

在 ZCode 和 Codex 中，确认项目根目录后，可以在同一会话直接 `cd` 到普通子目录，继续使用 SSH MCP。[修复 #131](https://github.com/ONEGAYI/ssh-mcp-server/pull/131)

### Bug 修复

- 修复进入项目子目录后误报 `WORKSPACE_MISMATCH` 或 `CODEX_WORKSPACE_CONFLICT` 的问题。原绑定和任务仍可用，远端命令的 `cwd` 不跟随本机切换。
- 遇到独立绑定、嵌套 Git 工作树、指向项目外的链接或无法核验的目录时，仍会停止。回到原项目根即可继续原会话；要操作其他项目，请另开会话。
- Codex 检查子目录时不再占用其他会话的配对锁。两端不再把子目录不可读误报为家目录权限问题。

> **升级提示** 请先排空任务与传输，停用共用状态目录的旧进程并备份。更新插件和配套工具后，重启宿主，在项目根用 `remote_bindings` 核对绑定，再进入子目录。无需删除会话记录或重新绑定。真实桌面与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.2.1] - 2026-12-25

Codex 和 ZCode 现在会优先提示 Agent 用一次 `remote_bash` 调用并行提交同一绑定下的独立命令。[修复 #128](https://github.com/ONEGAYI/ssh-mcp-server/pull/128)

### 使用提示

- 例如，同时查看当前分支和最近提交时，把两条命令放进同一个 `commands` 数组。每批最多 4 条，每条有独立的 `jobId`。
- 单条命令或需要上游输出的管道仍用 `intent` 和 `command`。有顺序依赖或写入冲突时分步执行。
- ZCode 的 `remote_help` 已同步更新。命令执行方式、等待时间和确认流程保持不变。任务结束并处理完输出后，再用 `remote_ack` 确认。

> **升级提示** 请先排空任务与传输，停用共用状态目录的旧进程并备份。统一更新后，重启宿主并新开会话，加载新版工具说明。真实桌面与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.2.0] - 2026-12-25

一次调用即可并行运行最多 4 条独立命令。Codex 和 ZCode 都能按输入顺序取回结果，长任务继续使用各自的 `jobId`，无需等最慢的任务结束再处理其他结果。[功能与审查修复 #125](https://github.com/ONEGAYI/ssh-mcp-server/pull/125)

### 并行启动

向 `remote_bash` 传入：

```json
{
  "commands": [
    { "intent": "查看当前分支", "command": "git branch --show-current" },
    { "intent": "查看最近提交", "command": "git log -1 --oneline" }
  ]
}
```

- 同一绑定内 1–4 条独立命令共用一次首屏窗口，默认最多 10 秒。整批传 `background: true` 可跳过等待。各项独立执行、取消、记录日志和恢复。
- 单条仍用顶层 `intent` 和 `command`。有依赖的步骤按顺序执行。批量失败时只处理对应项，不要整批重发；派发结果不确定时按原编号核实。

### 批量取回和确认

- 用 `remote_output({ "jobIds": ["job_A", "job_B"] })` 读取 1–4 个任务的状态和首屏，替换为实际编号。需要续读时传单个 `jobId` 和对应流的字节游标。只确认已处理的终态结果：`remote_ack({ "jobIds": ["job_A", "job_B"] })`。
- 远端读取、列目录、文件查找、内容搜索、任务输出与待办查询补充只读标记，允许宿主并发调度。命令仍保留原有审批和逐项策略检查。

> **升级提示**：先排空在途任务与传输，停用共用状态目录的旧插件、MCP、CLI 和等待服务，备份后统一更新。重启宿主并新开会话，核对钩子信任。真实桌面调用与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

[下载 Windows x64 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.0)

## [5.1.5] - 2026-12-24

Codex 和 ZCode 默认等候命令首屏最多 10 秒，省去短任务额外的等待和取日志调用。两个插件都可通过内置 `setup` 技能用自然语言管理设置。[功能与审查修复 #122](https://github.com/ONEGAYI/ssh-mcp-server/pull/122) · [发布准备 #123](https://github.com/ONEGAYI/ssh-mcp-server/pull/123) · [下载 v5.1.5 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.5)

### 直接告诉 Agent 要做什么

- 问“SSH MCP 哪些可以配置？”先看八类菜单。选定一类再看详细选项，后台不会连接服务器。
- 说“把命令转后台前的等待时间改成 5 秒”，两端共用，下次调用生效。也可以让 Agent 恢复默认，或只重置某个项目的一项搜索规则。
- 服务器身份、认证、扩大访问范围、迁移和通知授权仍有专门的确认流程。独立 setup 和旧工作区入口保持原有协议。

### 任务等待

- `remote_bash` 提前完成就返回退出码及首屏输出；未完成仍用原 `jobId` 在后台继续，不重复派发。已知长任务传 `background: true`，跳过窗口。
- 用户级 `inlineWaitMs` 默认 10000，可设 0–20000 毫秒，0 直接后台。受前台和 SSH 剩余预算限制，不改变 `executionTimeoutMs`。处理完结果再 `remote_ack`。

### 配置校验

- 构建自动检查配置目录、约束、默认值、写入示例和技能引用；`npm run check:settings` 在隔离环境核对配置读写、恢复与等待时间的实际生效值。
- 命令与配置工具共用严格的文件校验。仅保存的配置（远端配额、读取凭据期限、搜索页大小）不再显示为执行选项。已有绑定若缩短清理期限，插件拒绝整次修改，避免提前删除旧记录；恢复默认也受此保护。

> **升级提示**：先排空在途任务与传输，停用共用状态目录的旧插件、MCP、CLI 和等待服务，备份后统一更新。重启宿主并新开会话，核对钩子信任。真实桌面通知和 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.1.4] - 2026-12-24

Codex 和 ZCode 插件默认直接返回短命令结果，长任务可显式转到后台。[功能与审查修复 #119](https://github.com/ONEGAYI/ssh-mcp-server/pull/119) · [发布准备 #120](https://github.com/ONEGAYI/ssh-mcp-server/pull/120) · [下载 v5.1.4 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.4)

### 使用方式

- 直接调用 `remote_bash({ "intent": "查看当前目录", "command": "pwd" })`。新任务启动后最多给结果 200 毫秒；返回 `exited` 就处理退出码和输出，再 `remote_ack`。两路输出各最多 4096 字节，按 `hasMore` 和 `nextOffset` 续读。
- 超过窗口仍是同一任务，不终止、不重发。构建等长任务传 `background: true` 跳过等待。旧 `quick: false` 仍直接后台，同时提供时以 `background` 为准。200 毫秒不是建连或执行时限。

### 性能与可靠性

- Windows x64 正式包通过原生启动器复用现有插件 MCP，保留逐次身份验证和 Node 冷回退。配对发送后结果不明时不重发。
- 本机记录预写与远端持久登记并行，匹配确认后才允许派发；运行快照和日志额度并行提交。共享服务提前接管，避免与首屏竞争，断线后按原任务恢复。
- 修复迟到首屏重复展示已确认结果、慢盘租约阻塞回执和中文大输入配对问题。性能追踪仅在 `SSH_MCP_PERF_TRACE=1` 时写入 stderr。

> **升级提示**：先排空任务和传输，退出宿主，停止共用状态目录的 MCP、CLI 和等待服务，备份后统一升级。重启并新开会话，核对插件钩子授权。真实桌面与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.1.3] - 2026-12-24

短命令可以在一次 `remote_bash` 调用中拿到退出码和输出，长任务保留原有的持久登记与恢复流程。[功能与审查修复 #116](https://github.com/ONEGAYI/ssh-mcp-server/pull/116) · [发布准备 #117](https://github.com/ONEGAYI/ssh-mcp-server/pull/117) · [下载 v5.1.3 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.3)

### 使用方式

- Codex 和 ZCode 插件：例如 `remote_bash({ "intent": "查看当前目录", "command": "pwd", "quick": true })`。若返回 `exited`，直接处理结果，再调用 `remote_ack`。标准输出和错误流各最多 4096 字节，未读完按 `nextOffset` 续读。
- 远端仅在新启动时额外观察最多 200 毫秒。若返回 `starting`，沿用原 `jobId`，不要重复执行。构建等长任务省略 `quick`。

### 性能与可靠性

- 在现有 SSH 连接中短时复用 Python 解释器，无新增监听端口。已确认项目归属和服务状态的钩子不重复加载冷启动模块。单条确认减少一次 SSH 往返。
- 短日志共享实测额度。首次建立窗口仍需计量，后续减少历史文件扫描；并发写入不重复计费，额度耗尽仍可取消和执行超时。
- 加固断线退避、传输故障后的连接退役、短命令回执和异常交接提示。仅显式设置 `SSH_MCP_PERF_TRACE=1` 时向 stderr 写入耗时，不在普通回包中增加追踪信息。

> **升级提示**：先排空任务和传输，退出宿主、停止共用状态目录的 MCP、CLI 和等待服务，备份后统一升级。重启并新开会话。真实桌面与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.1.2] - 2026-12-22

ZCode 和 Codex 的 `remote_bash` 启动失败时，现在能看到卡在哪一步、命令是否已派发，以及能否重试。[修复与审查 #113](https://github.com/ONEGAYI/ssh-mcp-server/pull/113) · [发布准备 #114](https://github.com/ONEGAYI/ssh-mcp-server/pull/114) · [下载 v5.1.2 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.2)

### Bug 修复

- SSH 连接或远端执行器故障后，新调用不再复用故障连接。原有请求仍可完成，迟到的启动回执继续保存。
- 区分 SSH 建连、执行器部署、任务登记、启动派发等阶段。25 秒前台超时与宿主主动取消不再给出同一条提示；底层先超时时，`transportCode` 保留错误码。

### 恢复方式

- `retry_once`：已确认未派发，仍需要执行时可重试一次。插件不会自动重发。
- `stop`：宿主在派发前已取消，停止操作。`check_connection`：先核对绑定、认证及远端通路。
- `check_status`：已派发但结果未知，只用原 `jobId` 查 `remote_status`。不要再用 MCP 或 SSH CLI 执行同一命令。

> **升级提示**：排空任务和传输，退出宿主并停止共用状态的旧 MCP、CLI 和等待服务，备份后统一升级。重启宿主并新开会话。真实桌面和 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.1.1] - 2026-12-22

ZCode 和 Codex 在执行远端命令前按需启动共享等待服务。任务是否已接管，看本次回执的 `observing`；能否主动提醒，另看 `wake`。[PR #110](https://github.com/ONEGAYI/ssh-mcp-server/pull/110) · [发布准备 #111](https://github.com/ONEGAYI/ssh-mcp-server/pull/111) · [下载 v5.1.1 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.1)

### Bug 修复

- 修复 Codex 查询通知授权过慢时，已经接管的任务可能误报未接管的问题。授权记录不可读或来不及核实时返回 `unconfirmed`，不再等同于没有授权。
- ZCode 仅为有效绑定预启动服务。同一会话首次并发访问不同项目时，只有一个项目能取得归属。

### 其他改进

- ZCode 新增精确匹配 `remote_bash` 的 `PreToolUse`，保留 `Stop` 兜底；Codex 复用原有 `PreToolUse`，不重复注册钩子。命令仍由 MCP 派发一次。
- `work_or_yield` 表示有独立工作就继续，否则报告进度并结束本轮。不要用 sleep 或重复等待维持回合。Codex 的 `opted_in` 只表示接管时有授权，投递前会再次核验。

> **升级提示**：排空任务和传输，退出宿主，停止共用状态的旧 MCP、CLI 和等待服务，备份后统一升级。重启宿主并新开会话以加载新钩子。真实桌面通知与 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.1.0] - 2026-12-21

ZCode 和 Codex 插件默认按项目的 `.gitignore` 搜索。命令启动后不再反复提示等待，普通日志直接显示文本。[功能与审查修复 #107](https://github.com/ONEGAYI/ssh-mcp-server/pull/107) · [发布准备 #108](https://github.com/ONEGAYI/ssh-mcp-server/pull/108) · [下载 v5.1.0 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.0)

### 新功能

- `remote_search`、`remote_find` 按本次参数、绑定策略、默认值的顺序选择过滤方式。要查依赖或生成网表，传 `respectGitignore: false`；仍排除 `.git`，保留目录边界与扫描预算。
- `remote_output` 优先返回 UTF-8 `text`。二进制、跨字符分页或转义后超限时保留 Base64 `data`。需要原始双流时传 `format: "base64"`。

### Bug 修复

- 修复绑定过滤策略未生效、带 BOM 的首条忽略规则失效、子目录规则继承和转义匹配错误。避免隐藏路径或被忽略的依赖树提前耗尽候选上限。

### 其他改进

- 启动回执只在异常时展开恢复信息。短等待只用于直接依赖或核对启动，不要轮询；处理前先核对终态、退出码和截断情况。观察服务接管不代表宿主已授权通知。
- 精简日常回包和恢复提示，保留编辑区间、分页游标、传输恢复和确认信息。用 `remote_workspace` 的 `verbose: true` 查看完整能力。

> **升级提示**：解析插件回包的脚本请兼容省略的空流、可选诊断字段及上述日志格式。旧版独立入口保持原契约。排空在途工作，退出宿主，停止共用状态的 MCP、CLI 和等待服务，备份后统一升级。真实桌面模型行为和 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [5.0.0] - 2026-12-19

ZCode 和 Codex 现在各用一个插件完成配置、文件操作和任务恢复。新项目不再逐个安装 MCP 和钩子。两个插件可以使用同一份绑定，任务和传输只交还原宿主、原会话。[PR #100](https://github.com/ONEGAYI/ssh-mcp-server/pull/100) · [下载 v5.0.0 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.0.0)

### 新功能

- Codex 可在同一 App Server 的相容会话中共用业务 MCP。三线程交错读写实测，业务进程从 3 个降至 1 个，含辅助进程与等待服务的私有提交量从 388.97 降至 178.70 MiB。详见[测量条件](https://github.com/ONEGAYI/ssh-mcp-server/blob/v5.0.0/docs/design/v5-resource-acceptance.md)。
- Codex 实验性主动通知默认关闭，需本人按绑定授权。通知可能消耗模型额度；仅在本机核对消息编号和完成状态，不保存或外发会话正文。异常时暂停，仍可用 `remote_pending` 找回结果。
- `migrate_codex` 支持逐绑定预览、确认与回退。旧项目模式、AGY 和独立 CLI 继续可用。

### 其他改进

- 两端各提供 21 个工具，包含 `remote_setup`。首次后台任务按需拉起共享等待服务；切换项目或重启 MCP 后重新核对来源。
- Windows x64 完整包内含便携 Node、ZCode 本地市场和 `codex-market`。Codex 请下载完整包；原生插件 ZIP 仅供 ZCode 市场使用。

> **升级提示**：先处理在途任务和传输，退出宿主并停止共用状态目录的 MCP、CLI 和等待服务，备份状态后统一升级。旧 Codex 项目先预览迁移，不要直接删除配置。真实桌面唤醒、子代理和 CentOS 7 仍待[现场验收](https://github.com/ONEGAYI/ssh-mcp-server/issues/98)。

## [4.0.3] - 2026-12-19

本版修复 ZCode 批量确认容易碰到 30 秒超时的问题，并减少大文件读取、短等待和长时间传输的重复工作。[下载 v4.0.3 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.3)。

### Bug 修复

- [PR #101](https://github.com/ONEGAYI/ssh-mcp-server/pull/101)：`remote_ack` 将同一绑定、同一会话的多项确认合成一次远端请求，最多 4 个线程并行处理。整批共用 25 秒预算；若未收到确认回执，先用 `remote_pending` 核对，不要重跑原命令。
- [PR #102](https://github.com/ONEGAYI/ssh-mcp-server/pull/102)：`remote_bash` 在启动前检查取消信号。已发送但未收到回执时，按原 `jobId` 核对状态。异常退出后一直停留在 `prepared` 的任务可显式取消，再确认结果。
- 搜索时限覆盖目录枚举、过滤和后端退出。全局插件在选定绑定后最多等 25 秒；若续页无法推进，返回明确提示，避免反复重试同一游标。

### 其他改进

- `remote_read` 按需读取文本窗口；`remote_wait` 一次查询即可取得状态与日志长度，不再下载用不到的日志正文。
- 例行维护改在前台操作后异步触发。待办分页和等待服务复用未变化的任务摘要与事件，减少积压时的重复读取。
- 上传确认通常只需一次远端调用。后台驱动持续持有执行权时，不再每隔一轮软预算重读已传前缀；断线恢复和重新接管仍执行校验。

> **升级提示**：请先结束在途任务和传输，退出宿主，停止共用状态目录的 MCP、CLI 与等待服务，再统一更新。旧版本不识别新版的启动保护标记，不要混用。

## [4.0.2] - 2026-12-19

ZCode 会话忙碌时先积攒结果，空闲后只主动提醒一次。即使用户不再输入，也能继续处理远端任务。另修复了远端续传清单回退时可能覆盖已有临时文件的问题。[下载 v4.0.2 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.2)。

### Bug 修复

- [PR #77](https://github.com/ONEGAYI/ssh-mcp-server/pull/77)：按宿主操作编号追踪在途提醒。即使排队或等待审批超过 5 分钟，Stop、任务确认和超时都不会触发第二条提醒。若无法确认操作终态，保留结果供下次输入或工具查询。
- 插件全局 `UserPromptSubmit` 合并任务、完成事件和传输，按绑定与任务编号去重，失败优先、同类最新优先。所有绑定合计最多 10 条明细、8 KiB。超出部分只报数量和查询方式，不拆成多次提醒。
- [PR #76](https://github.com/ONEGAYI/ssh-mcp-server/pull/76)：截断远端续传清单时独占创建临时文件，原子替换失败只清理本次文件，保留旧清单和原始错误。

> **升级提示**：先结束共用状态目录的任务和传输，退出宿主、MCP 与等待服务，再同步更新插件和 CLI。已排入宿主的旧通知不会自动删除。

## [4.0.1] - 2026-12-18

ZCode 会话忙碌时，后续完成的任务先留在账本，等上一批通知处理结束再合并补投，不再每隔一个短窗口就占用一个新回合。无需新增会话读取权限。详见 [PR #73](https://github.com/ONEGAYI/ssh-mcp-server/pull/73)。[下载 v4.0.1 离线包及原生插件](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.1)。

### Bug 修复

- 按会话区分排队与立即执行。整批 `remote_ack` 确认或 Stop 信号表明该轮结束后，释放下一批；没有收到信号时，按 5 分钟兜底。等待中的任务保留重试窗口，其他会话可独立投递。
- 离线补投从认领时刻独立计算回执期限，避免旧任务在宿主响应前过期。断线或超时后不自动重发结果未知的通知。

> **升级提示**：先结束共用状态目录的任务和传输，退出宿主、MCP 与等待服务，再同步更新插件和 CLI。旧版不能识别新增的账本时间字段。已排入宿主的旧通知不会自动删除。

## [4.0.0] - 2026-12-15

ZCode 现在由插件全局提供工作区工具和恢复钩子。新项目不再写入项目级 ZCode MCP 或 hook，**只导入 setup 服务不能获得日常工具**。Windows x64 离线包带便携 Node，预构建插件不含 Node，不需要用户安装依赖。详见 [PR #71](https://github.com/ONEGAYI/ssh-mcp-server/pull/71)。

### 新功能

**插件全局工作区 MCP 与 `remote_bash`**（[#63](https://github.com/ONEGAYI/ssh-mcp-server/issues/63)）

- `.mcp.json` 新增插件全局 `ssh-mcp-workspace`（`build/core/plugin-workspace-server.js`），按工作区发现 `.ssh-mcp-workspace.json` / `.ssh-mcp-workspace.<名称>.json`，多绑定通过 `remote_bindings` 与 `binding` 参数选择并拒绝歧义；旧 `--workspace` 服务保留给 Codex/AGY 与未迁移旧项目。
- 新增主入口工具 `remote_bash`：第一参数 `intent`、第二参数 `command`，会话身份默认由请求 `_meta.session_id` 推断（包括子代理调用，不读取 `root_session_id`），`sessionId` 仅在宿主缺失时补充、与宿主冲突时拒绝；登记并启动持久任务后立即返回 `jobId` 与 `state=starting`，写入共享服务观察登记并返回登记/服务状态与失败 warning；保持命令白名单/黑名单、高风险注解（`readOnlyHint=false`、`destructiveHint=true`）与宿主审批。
- 新增只读 `remote_service`（`status`/`list`），既有工具支持会话推断与可选 `binding`，插件工具定义保持 20 KiB 预算；更新 `remote_help`、CLI 帮助与旧工作区指引，明确插件优先路径与旧项目/Codex/AGY 边界。

**插件级 hook**（[#66](https://github.com/ONEGAYI/ssh-mcp-server/issues/66)）

- 新增 `Stop`、`UserPromptSubmit` 与可选 `SessionStart` 插件级 hook（`hooks/hooks.json` + 稳定包装器 `hooks/entry.mjs`），不需要工作区信任、不写项目配置。
- `Stop` 为薄确保入口：仅当当前会话存在未确认任务、未完成观察登记、待恢复完成事件或待处理传输时写入待接管传输登记并脱离确保共享服务，立即返回且幂等；无工作时不创建状态。
- `UserPromptSubmit` 离线注入真实会话标识、绑定、待确认任务/注册/完成事件/传输与服务状态，给出 `remote_bash`/`remote_wait`/`remote_output`/`remote_status`/`remote_ack` 等指引，不连 SSH；`SessionStart` 复用每绑定 `sessionStart` 开关，默认关闭并受总输出预算限制。

**扩展进程唤醒**（[#65](https://github.com/ONEGAYI/ssh-mcp-server/issues/65)）

- `.zcode-plugin/plugin.json` 声明扩展入口 `./extension/index.js`、`sessions.write` 授权与 `onAvailable` 激活；扩展仅作为共享服务客户端，每 1 秒轮询可投递事件，按同会话 2 秒合并窗合并为有界摘要（`jobId`、`intent`、命令预览、状态、退出码/错误、耗时、`eventId`、自动通知来源标识与 ack 指引，不内嵌日志/环境变量），经 `sessions.sendToSession` 队列投递到原会话。
- 投递前持久化尝试，接受回执按 `inputId`/`commandId` 去重；可重试拒绝（`rejected`/`not-granted`/`forbidden`/`unavailable`）按 1s–30s 退避最多 5 次，超过 5 分钟窗口转 `deferred`；未知结果/未回报尝试不自动重发；扩展重连/重载可补投，未授权不视为服务故障。

**每用户单例共享等待服务与 CLI 服务化**（[#62](https://github.com/ONEGAYI/ssh-mcp-server/issues/62)、[#64](https://github.com/ONEGAYI/ssh-mcp-server/issues/64)、[#68](https://github.com/ONEGAYI/ssh-mcp-server/issues/68)、[#69](https://github.com/ONEGAYI/ssh-mcp-server/issues/69)）

- 新增共享等待服务（Windows 命名管道 / POSIX UDS，每用户令牌、JSON 行握手与客户端类型权限、无 TCP 监听），状态目录 `~/.ssh-mcp-agent/service/` 保存 `service.json`、`token`、`inbox/`、`events/`、`transfers/`、`waiters/` 与启动锁；默认 5 分钟空闲退出，活跃任务/等待客户端/托管传输/即时事件阻止退出，`deferred` 不阻止；POSIX 目录 0700、文件 0600。
- 服务轮询观察任务（1 秒；连接失败 500ms–8s 退避）、写幂等完成事件账本，崩溃/重启从 inbox、任务记录与传输登记恢复且不重复执行远端命令/事件；协议/构建版本严格协商，空闲切换、忙时 `SERVICE_VERSION_BUSY` 排空，旧账本新版本可读。
- CLI 新增 `ssh-mcp-job service ensure|status|list|stop|reap`：`list` 支持 `--workspace-id/--binding/--session` 过滤，`stop` 支持 `--drain/--force`，`reap` 核对进程启动时间/命令行清理陈旧注册、死端点、旧等待器与失效传输驱动并保护 PID 复用；`run`/`wait`/`start`/`status`/`cancel`/`ack` 与 `transfer start/wait/resume/status/cancel/ack` 统一改为服务客户端，服务未运行自动 ensure，`pending` 保持离线可读并保留既有阻塞语义、输出格式与退出码。
- MCP `remote_upload`/`remote_download` 的 start 只持久登记传输并返回 `preparing`，后台驱动由共享服务托管（不再由 MCP 派生独立驱动）；Stop/UserPromptSubmit 发现待接管传输并 ensure，服务停止/崩溃后从已确认偏移续传、不重传已确认数据、不取消远端，`paused`/`unknown` 与 ack 守卫保持既有语义。传输不写入扩展唤醒完成事件账本。

**ZCode setup 与旧项目迁移**（[#67](https://github.com/ONEGAYI/ssh-mcp-server/issues/67)）

- 新 ZCode `remote_setup` 只生成绑定配置与连接配置，不写项目 `.zcode/config.json` hook/MCP，全新项目不创建 `.zcode` 目录，返回 `hooksInstalled=false`、`pluginManaged=true`、`zcode.configWritten=false`；无需 ZCode 工作区 hook 信任。
- 新增 `remote_setup action="migrate_zcode"` 与手动入口 `scripts/setup-workspace.mjs --zcode-migration --local-root <dir> [--apply --revision <rev>]`：无 revision 只返回预览（`wouldRemove`/`conflicts`/`kept`/`revision`），确认后一次原子写入按 hooks→MCP 顺序清理归属旧条目，保留空节点、外来/Codex/AGY 条目、profile、任务/传输状态与 SSH 配置；过期 revision 与非法/越界配置安全失败。
- Codex 与 AGY 继续使用项目级接入和原有信任流程，保留已有绑定和任务状态。

**文档、离线打包与验收清单**（[#70](https://github.com/ONEGAYI/ssh-mcp-server/issues/70)）

- 更新 `README.md`、`docs/design/usage.md`、`plugin-skills/setup/SKILL.md`、`AGENTS.md`、规格与票据状态，新增 `docs/design/plugin-wake-service-acceptance.md`（真实 ZCode Desktop 4.2.1 / CentOS 7 验收步骤、证据栏、自动化覆盖与未验证项）。
- ZCode `setup` 技能支持从零建库与多项目复用，按需引导多绑定、配额、会话规则、迁移和排障。新增本机连接库管理脚本，修改前预览、校验版本，密码与密钥口令仅由用户在交互终端输入。默认路径助手不回显配置解析错误中的原文，拒绝将连接库覆盖为默认路径记录。
- Windows x64 离线包根目录提供本地市场与 `ZCode-Offline.cmd`。插件在构建机内联 JS 依赖，安装不运行 npm；便携 Node 仅留在外层，由启动器提供给新进程，不修改系统 PATH。安装器会检查市场来源、禁用状态、版本、注册结果和缓存内容。
- `scripts/package-offline.mjs --market-output` 可将同一预构建目录封装为 ZCode 市场 ZIP，生成带 SHA-256 的候选清单。在线市场只引用已发布并核对过的插件 ZIP。

### Bug 修复

- 重新核对绑定配置和宿主归属；修复具名绑定的观察登记、启动回执丢失后的核对及离线完成事件恢复。敏感命令预览不再原样发送。
- 修复旧版排空、强制停止、并发清理及大账本查询。下载停服后按原编号接续，确认前可补交远端完成状态；修复残缺的分块清单尾行。
- 4 轮双轴审查与后续回归结果见[验收记录第 7.3 节](docs/design/plugin-wake-service-acceptance.md#73-交接分支复修基于-64f61f9)。

### 兼容与升级注意

- AGY 公开插件名最长 17 字符，超限时缩为 `ssh-` 加 13 位短标识，避免长工具无法加载。旧绑定通过 `remote_setup` 的 `inspect` 获取 revision，再 `update` 原有完整 `clients`，重开项目。目录、钩子、绑定身份和历史任务不改；自定义工具引用需使用新的 `<插件名>_workspace`。
- 升级或切换版本前先退出共用本机状态目录的旧 MCP 进程、CLI 命令与传输任务；共享服务在空闲时切换到新版本，忙碌时旧服务排空并返回 `SERVICE_VERSION_BUSY`。Windows 上同样避免新旧进程同时写状态目录。
- 存量 ZCode 项目如仍含旧 setup 写入的 `.zcode/config.json` hook/MCP，先用 `migrate_zcode` 预览再确认清理；不要覆盖非归属条目。旧 profile、任务/传输状态、SSH 配置与 Codex/AGY 文件保留。
- 远端执行器 `remote/` 相对基线 `5e868b5` 零改动，旧远端协议与 CentOS 7/Python 3.6 约束不变；旧版每任务等待器与传输驱动记录可由 `service reap` 清理，旧传输驱动入口仅用于兼容。

### 验证状态

- AGY 工作区与全局插件均通过本机严格校验；离线市场、连接库、共享等待与任务恢复的测试结果见[验收清单](docs/design/plugin-wake-service-acceptance.md)。[v4.0.0 Release](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.0) 交付 Windows x64 离线包和市场原生插件 ZIP，两个渠道使用同一插件目录。
- ZCode 桌面授权、冷会话唤醒和真实 CentOS 7 操作仍待人工验收。

## [3.0.0] - 2026-12-04

正式扩展至 **Antigravity (AGY)** 生态，支持在 AGY 中通过项目级工作区插件与自包含全局 setup 插件使用受保护的 SSH 远端开发能力，同时为 SSH 连接库增加可选服务器描述展示。本次版本完全向后兼容存量 ZCode 与 Codex 绑定（默认 `clients` 仍为 `["zcode"]`）。变更见 PR [#58](https://github.com/ONEGAYI/ssh-mcp-server/pull/58)、[#59](https://github.com/ONEGAYI/ssh-mcp-server/pull/59)。

### 新功能

**Antigravity (AGY) 宿主适配**（PR [#59](https://github.com/ONEGAYI/ssh-mcp-server/pull/59)）

- `clients` 扩展支持 `["zcode", "codex", "agy"]` 三宿主组合，不参与绑定 `identity` 哈希，切换或增减宿主不改变既有任务与传输归属。
- 每个启用 AGY 的绑定在 `<localRoot>/.agents/plugins/<pluginName>/` 下生成独立工作区插件（`plugin.json`、`mcp_config.json`、`hooks.json`），暴露服务名为 `<pluginName>_workspace`，合法大写/下划线 `workspaceId` 自动规范化为无碰撞小写 kebab-case 插件名。
- 适配 AGY 的 camelCase 钩子输入与 `injectSteps` 输出：`PreInvocation` 基于 `invocationNum === 0` 与会话私有状态防同回合/无变化刷屏，并在首次对话、配置变更、存在未确认任务/传输或步数回退时自动恢复提示；`SessionStart` 扫描远端 `AGENTS.md` 与 `.agents/skills`。
- 引导文案（恢复钩子、`remote_help`、`job.js --help`）补充 AGY 原生 `run_command` 异步后台任务与 `manage_task` 跟进方式；跨三宿主统一校验同名服务冲突与 `lastBinding`，移除与停用严格保留用户自定义条目及额外文件。

**自包含 AGY 全局插件安装器**（PR [#59](https://github.com/ONEGAYI/ssh-mcp-server/pull/59)）

- 新增 `scripts/install-agy-plugin.mjs`（同步纳入离线包白名单），可从离线包或已构建工作树向 `~/.gemini/config/plugins/ssh-mcp-server/` 安装独立插件，不改写 `~/.gemini/config/config.json`，也不触碰仓库 ZCode 插件清单。
- 提供 `ssh-mcp-server_setup` MCP、`ssh-mcp-setup` 技能（复用 `~/.ssh-mcp-setup-defaults.json`）、精简规则与正翠绿安全令牌矢量图标 `assets/logo.svg`。
- 通过离线包自带 `runtime/` Node 默认安装时，将 Node 可执行文件作为单文件受管项复制到目标 `runtime/`，移走或删除离线包源目录后插件仍可独立启动；升级采用同卷暂存切换并支持失败回滚，拒绝源目标重叠、符号链接/联接与外来非空目录。

**SSH 连接库服务器描述展示**（PR [#58](https://github.com/ONEGAYI/ssh-mcp-server/pull/58)）

- SSH MCP JSON 连接库（对象与数组格式及 `--ssh` JSON 入口）支持每台服务器配置可选的 `description` 说明，省略、留空或 `null` 视为未填，非字符串类型按无效配置报错；描述不参与绑定身份计算。
- `remote_setup` 的 `list_connections` 与缺项询问返回 `descriptions` 映射，原版 `list-servers` 摘要行与结构化 JSON 同步展示服务器说明，且不泄露主机、用户名或认证凭据。

### 其他改进

- 修复 Windows PowerShell 5.1 钩子参数中 Unicode 弯撇号（U+2018–U+201B）路径转义，并保持对存量旧版 Codex 弯引号钩子的认领兼容。
- 抽取三宿主共用的归属核对（`ownsProfile`）与客户端参数解析（`detectCliClient`），消除多宿主重复实现并修复 `--client=agy` 异常兜底格式与外来不可访问路径 `EACCES` 容错。

> **升级注意**：离线安装请使用 `ssh-mcp-3.0.0-offline.zip` 完整新包，更新前退出共用同一本机状态目录的所有 MCP、CLI 与后台传输驱动；AGY 用户在离线包根目录运行 `.\runtime\node.exe .\scripts\install-agy-plugin.mjs` 即可安装或原地升级全局插件；ZCode 插件用户刷新市场、更新插件后在新任务中运行 `setup` 技能。

> **验收范围**：本版经多轮 Codex 双轴 `/code-review`（Standards + Spec）零阻断收口，覆盖 67 项 AGY 契约测试、离线包删源后 MCP 握手及 `agy plugin validate --strict` 零错误零警告零提示实机验证；真实 AGY 桌面端、ZCode/Codex 列表展示与 CentOS 7 远端工程操作仍待人工验收。

## [2.6.1] - 2026-11-18

修复状态回收、Windows 本机锁和搜索预算。远端连接失败时，本机不再随每次工具调用重复扫描；工作区已配置的搜索预算也会生效。变更见 PR [#56](https://github.com/ONEGAYI/ssh-mcp-server/pull/56)。

### Bug 修复

**维护节流、进度与保留期**（[#24](https://github.com/ONEGAYI/ssh-mcp-server/issues/24)、[#25](https://github.com/ONEGAYI/ssh-mcp-server/issues/25)）

- 本机扫描和远端重试独立节流；本机维护时间与计数来自同一轮扫描。
- 远端懒清理保留本轮游标和统计；损坏的持久化预算不阻断清理，损坏的读取凭据会提示重读。
- 旧式上传确认后按确认期限保留本机记录；单条损坏的确认记录不再阻断其余回收。

**Windows 状态锁**（[#23](https://github.com/ONEGAYI/ssh-mcp-server/issues/23)）

- 本机维护与账本锁由操作系统管理，持有进程退出后自动释放，不再依赖遗留锁文件中的 PID。非 Windows 继续使用原锁。

**工作区搜索预算**（[#26](https://github.com/ONEGAYI/ssh-mcp-server/issues/26)）

- `remote_search` 和 `remote_find` 读取工作区扫描字节及时长设置，未配置时沿用原默认值。
- setup 在写入前拒绝新的越界预算；旧配置仍可查看和修正。

### 其他改进

- 远端维护按批保存游标，减少落盘次数；本机额度扫描采用有界并行，保持精确计量。

> **Windows 升级与回退**：先退出所有共用同一状态目录的 MCP、CLI 和后台传输驱动，再启动目标版本。新旧版本不能同时写入该目录。

> **验收范围**：覆盖本机多进程争锁、崩溃恢复、维护与搜索预算回归；真实客户端和 CentOS 7 现场仍待人工验收。

## [2.6.0] - 2026-11-18

一次确认同一会话的多项远端任务结果，减少 Agent 逐条发起的工具调用。原有单条确认方式不变。

### 新功能

**批量确认远端任务结果**（PR [#53](https://github.com/ONEGAYI/ssh-mcp-server/pull/53)）

- 处理完终态结果后，调用 `remote_ack` 并传入同一会话的 `jobIds`（1–50 项）。回执区分已确认、失败和未尝试的任务。
- 整批共用 45 秒预算（含前置维护）。超时或收到 MCP 取消后，不再启动后续确认；已经发出的确认仍可能完成，可用 `remote_pending` 核对。
- 单条 `jobId` 和 CLI `ack` 继续可用，任务归属、恢复和清理规则不变。

> **升级注意**：离线安装请使用完整新包并重启 MCP 进程；ZCode 插件用户刷新市场、更新插件后，在新任务中运行 setup 技能。

> **验收范围**：新增 MCP 契约测试覆盖批次超时、取消和单条兼容；真实客户端与 CentOS 7 的批量确认待人工验收。

## [2.5.3] - 2026-10-17

本仓库可直接作为 ZCode 插件安装：仓库根即插件根，git 市场安装即得完整源码，安装后由插件 setup 技能引导完成 npm 依赖安装与构建；并新增本机默认 SSH 配置持久化，保存一次连接库路径后每个新项目接入不再重复提供。

### 新功能

**ZCode 插件化**（PR [#49](https://github.com/ONEGAYI/ssh-mcp-server/pull/49)）

- 根级 `.zcode-plugin/plugin.json` 与 `marketplace.json`：本仓库可作为单插件市场以 git URL 添加
- `.mcp.json` 声明 `ssh-mcp-setup` stdio MCP，插件安装并构建后即可用
- `plugin-skills/setup` 技能：定位插件根、`npm install`、`npm run build` 与版本冒烟验证
- `.agents/skills/release` 技能（维护者向）：版本四处同步、CHANGELOG、离线包与 Release 核对
- `package-lock.json` 入库，保证插件安装缓存内构建可复现

**默认 SSH 配置持久化**

- `plugin-skills/setup/scripts/set-default-config.mjs`：校验 SSH MCP JSON 连接库后仅保存其**路径**到 `~/.ssh-mcp-setup-defaults.json`（凭据永远留在连接库内），支持 `--show` 查询；`SSH_MCP_SETUP_DEFAULTS` 环境变量可覆盖保存位置
- `remote_setup`（list_connections 与 configure）省略 `sshConfigFile` 时自动使用已保存默认，取值顺序：显式传入路径 > 已保存默认 > `--config-file` 启动参数；默认值文件损坏时报 `SETUP_INVALID_CONFIG` 并指明修复方式
- 插件工具定义与对外接口保持不变（工具上下文零增长），写入入口仅在 setup 技能脚本

### 移除

- 上游 `skills/ssh-mcp-helper` 配置向导：面向上游 npm 包与旧客户端接入模式，且 ZCode 宿主会自动发现并注册根级 `skills/` 目录，使其误入插件技能列表（内容于上游仓库与本仓库历史可考）

> **验证状态**：插件清单经 `zcode.cjs plugins validate` 通过；review-loops 三轮审查收口（轮 3 无新问题）；git 市场添加、插件安装、MCP 与技能注册已实测。持久化新增 3 项契约测试（读取链优先级与损坏报告；脚本保存/查询/拒绝与数组连接库兼容；环境变量覆盖两侧一致），经两轴独立审查修复默认值文件错误分级、数组库兼容、协议面测试家目录隔离与写读一致后，setup 套件 22 项、全量 Node 回归 352 项（335 过 / 0 挂 / 17 跳）通过；工具定义 7 KiB 预算契约保持。setup 技能的依赖构建与远端接入待用户验收，离线包随本版 Release 提供。

## [2.5.2] - 2026-10-12

修复已读取文件后省略 `readToken` 仍被要求先读取的问题。读取范围、版本、会话和有效期保护继续生效。

### Bug 修复

**隐式读取凭据选择**（remote_edit）（PR [#46](https://github.com/ONEGAYI/ssh-mcp-server/pull/46)）

- 省略 `readToken` 时，在文件锁内按当前会话和规范文件路径选择最新读取凭据
- 分段读取和连续编辑均可省略凭据，仍只允许修改已经读取的范围
- 显式传入凭据时只使用该值，错误值不会自动回退；其他会话、过期凭据和外部修改仍被拒绝

### 其他改进

- MCP 参数说明、`remote_help`、README 和读写契约补全隐式凭据用法；并行请求需要基于同一已读版本时，显式传入同一凭据

> **升级注意**：使用完整新离线包并重启 MCP 进程。沿用同一绑定配置时无需迁移读取记录。

> **验证状态**：Node 回归 330 项通过、17 项跳过；WSL Python 八套共 215 项通过，新增 6 项远端契约测试。另一台电脑的真实客户端及 CentOS 7 现场仍待人工验收。本版附含 Node 运行时与完整依赖的 Windows x64 离线包。

## [2.5.1] - 2026-10-12

新签发的读取凭据缩短为 14 字符，便于 Agent 原样复制。继续接受旧编号，保留原有读后写校验。

### 其他改进

**短读取凭据与旧编号兼容**（PR [#44](https://github.com/ONEGAYI/ssh-mcp-server/pull/44)）

- 新 `readToken` 为 `r_` 加 12 个小写 Base32 随机字符；同版本有效续读复用凭据，成功编辑后换发短凭据
- 旧 32 位小写十六进制凭据无需批量迁移，续读、编辑、索引与回收继续识别两种格式
- 新记录完整写入后独占原子发布，碰撞时重新生成，避免覆盖既有凭据或暴露半写记录
- 完整匹配、会话、路径、文件版本、已读范围、有效期及并行编辑历史校验继续生效；工具说明要求完整原样回填凭据

> **升级注意**：重启共用同一绑定的旧版 MCP 进程。旧执行器不识别新短凭据，混用新旧进程可能使操作失败。

> **随机强度取舍**：新凭据随机空间为 60 位，低于旧 UUID 凭据约 122 位；本次保留的是既有校验，防猜强度有所降低。

> **验证状态**：Node 回归 330 项通过、17 项远端环境门控跳过；WSL Python 八套共 209 项通过，新增 6 项契约测试，Python 3.6 语法检查通过。需求与工程规范两轴独立复核通过。真实 ZCode + GLM 5.3 Flash、Codex 和 CentOS 7 仍待人工验收，Agent 复制准确率改善尚未验证。本版附含 Node 运行时与完整依赖的 Windows x64 离线包。

## [2.5.0] - 2026-10-10

精确编辑新增已读范围全部替换，同一会话可并行发起同文件中不重叠的修改。保留读后写保护和整批原子提交。

### 新功能

**已读范围全部替换**（remote_edit）（PR [#42](https://github.com/ONEGAYI/ssh-mcp-server/pull/42)）

- 每条 `edits` 项可设置 `replace_all: true`，替换该读取凭据已读范围内的全部完整命中；默认 `false` 仍要求全文件唯一匹配
- 一次调用可以混合两种模式，任一项校验失败则整批不提交
- 返回各项实际替换数量与字节范围；整次调用最多展示 128 个范围，截断时明确标记，计数仍准确
- 每次最多规划 65,536 个替换区间，超出时返回 `EDIT_LIMIT`，整批不提交

**同文件不重叠并行编辑**（同一 sessionId）（PR #42）

- 同一会话的多个调用可共享旧 `readToken` 并行发出；服务端持锁依次提交，自动调整前方增删造成的目标位置变化
- 按读取版本中的实际修改区间判断冲突；区间重叠即整次拒绝，即使两个调用希望写入相同结果
- 每个会话与文件保留最近 10 分钟、最多 128 次提交、最多 4 MiB 的变更记录；历史失效或断链时要求重新读取
- 返回 `rebased` 与 `concurrentReplayAvailable`，说明是否使用变更链以及本次修改是否可供后续旧凭据追踪

### 其他改进

- `remote_help`、README 和使用说明补全替换范围、并行调用、返回结果及重读指引

> **使用边界**：`replace_all` 仅覆盖凭据已读范围，未读命中不修改。同一会话的精确编辑之外，不同会话、Shell、整文件覆盖和上传仍使旧凭据失效；后续优先使用最新返回的凭据。

> **验证状态**：Node 回归 330 项通过、17 项远端环境门控跳过；WSL Python 八套共 203 项全部通过，Python 3.6 语法检查通过。工程规范与需求两轴独立复核通过，真实 ZCode / Codex 和 CentOS 7 人工验收仍待完成。本版附含 Node 运行时与完整依赖的 Windows x64 离线包。

## [2.4.1] - 2026-10-09

补全会话上下文的不限大小约定，以整批远端拉取时间控制等待；超时跳过已拉取的全部文件内容。

### 其他改进

- 每绑定可设 `sessionStart.maxBytes: 0`，取消本程序的上下文大小限制及固定 32 KiB JSON 输出上限；默认 8192 字节与原有限大小配置保持兼容（PR [#41](https://github.com/ONEGAYI/ssh-mcp-server/pull/41)）
- AGENTS.md 按同一文件版本分页读取；技能只访问 SKILL.md 入口，确认完整 frontmatter 后停止，仅注入名称、描述、路径和按需读取引导，不预读正文引用的文件
- `timeoutMs` 约束整批远端读取，每页不重新计时；超时返回 `CONTEXT_TIMEOUT`，丢弃整批已拉取内容，避免注入不完整规则或技能目录

> **使用边界**：`maxBytes: 0` 仅取消本程序的大小限制，宿主与模型的限制继续适用。ZCode 官网列出的默认钩子输出上限为 32 KiB，本程序不自动改写该设置；ZCode 3.14.x / Codex 大输出接收仍待实测。

> **验证状态**：构建通过，Node 回归 330 项通过、17 项环境跳过；WSL Python 回归 191 项通过、1 项环境跳过。需求与工程规范两轴独立复核通过，仍不等同于真实宿主或 CentOS 7 现场验收。本版附 Windows x64 离线包。

## [2.4.0] - 2026-10-08

新增 ZCode / Codex 双宿主接入与可选的会话规则、技能目录注入。Windows 传输状态保存持续受阻时保留编号和数据，解除占用后可恢复，不再误记为失败终态。

### 新功能

**双宿主接入与会话上下文（setup / 恢复钩子）（PR [#38](https://github.com/ONEGAYI/ssh-mcp-server/pull/38)）**

- 每绑定可选择 ZCode、Codex 或同时接入两端，初始化、更新、恢复与移除保留其他绑定和用户自有配置
- 新增默认关闭的 `sessionStart` 开关，会话启动时读取远端根规则与工作区技能目录，按绑定限定范围和注入预算
- 技能只注入名称、描述和远端路径，正文按需读取；ZCode 使用 `.agents/skills` 与 `.zcode/skills`，Codex 使用 `.agents/skills`
- 存量绑定通过 `inspect → update` 启用新能力，认证信息和任务、传输身份保持不变

### Bug 修复

**Windows 状态保存受阻后的传输恢复（MCP / CLI）（PR [#39](https://github.com/ONEGAYI/ssh-mcp-server/pull/39)）**

- 小型传输状态 JSON 的原子替换遇到 Windows `EPERM/EBUSY` 时有限重试；持续拒绝则退出驱动并返回 `paused`，保留原编号、数据和诊断
- 解除文件访问问题后按原编号恢复；CLI `transfer wait` 返回暂停结果，不无限等待，暂停记录不能确认
- 上传远端已经提交、本机完成结果尚未保存时拒绝 `ack`，按原编号对账终态后再确认
- 旧 `failed` 的 `resume` 明确返回已保存的失败结果，不启动新尝试；明确取消请求不被数据退避阻塞

### 其他改进

- 工具说明区分命令任务 `jobId` 与文件传输 `transferId` 的取消入口，并说明未完成传输中的 SHA-256 是预期摘要，不能证明接收文件已经完成整文件校验（PR #39）

> **升级注意**：使用完整新离线包，包含新增的 `yaml`、`smol-toml` 依赖。存量绑定仍默认接入 ZCode、关闭会话注入；增加宿主或启用注入需先 `inspect`，再带 `revision` 更新 `clients` / `sessionStart`。Codex 项目与钩子信任需用户完成，ZCode 项目钩子按已确认的 3.14.x 环境验收。

> **恢复边界**：新暂停记录保留数据，应解除访问问题后恢复原编号；旧失败记录保持终态，处理原因后按需创建新传输。现场持锁进程尚未确定。

> **验收状态**：本机 Node 回归 327 项通过、17 项环境跳过、0 失败；真实 Windows 文件句柄探针验证释放占用后原编号完成 32 MiB 下载且字节一致。SSH 边界模拟，真实 ZCode / Codex 与 CentOS 7 内网使用仍待用户验收。本版附 Windows x64 离线包。

## [2.3.0] - 2026-10-08

大文件启动改为先返回可恢复编号，再由独立进程传输；补全离线发现、后台等待和确认指引。setup 提供显式连接列表，初始化绑定时可直接选择预存服务器。

### 新功能

**快速启动与离线恢复（MCP / CLI）（PR [#37](https://github.com/ONEGAYI/ssh-mcp-server/pull/37)）**

- 上传、下载在整文件摘要和 SSH 操作前持久登记编号，MCP 返回 `preparing` 后由独立 Node 进程驱动
- 新增 `remote_transfer_pending`，按会话离线分页列出传输；错误响应保留 `transferId`，编号丢失时可找回原传输
- `transfer wait` 观察或接回同一后台驱动，MCP 退出与驱动中断后可继续恢复；同一传输的执行权由操作系统 IPC 独占
- 新下载尚未取得远端大小时明确标记 `totalBytesKnown=false`；新传输的 `status` 返回本机驱动快照、错误和接回提示

**初始化绑定时列出预存服务器（setup）（PR [#37](https://github.com/ONEGAYI/ssh-mcp-server/pull/37)）**

- `remote_setup(action="list_connections")` 只读列出启动 `--config-file` 或调用 `sshConfigFile` 指定的 SSH MCP JSON 连接库中的名字
- 列表不要求工程目录，不写配置或连接 SSH，不回传主机及认证字段
- 未提供配置路径时只询问 JSON 文件路径；工具说明明确入口及它与 OpenSSH `.ssh/config` 的区别

### Bug 修复

**大文件调用超时后的可观察性（MCP）（PR [#37](https://github.com/ONEGAYI/ssh-mcp-server/pull/37)）**

- 全文摘要与数据驱动不再占用 MCP 启动调用的等待窗口，后台初始化错误写回登记并保存在 `driver.log`
- 指定编号登记可按同一意图重放，登记响应丢失后不会创建另一传输
- 结果状态与后续操作明确展示，未知发布状态结束 CLI 等待并返回非成功，不能作为可确认结果处理

### 其他改进

- 本机路径拒绝说明 `localRoot` / `allowedLocalPaths` 的允许范围；`remote_help` 与文档补全后台启动、等待、找回编号、显式确认和 Windows GNU tar 路径说明（PR #37）
- 新增 `npm run test:py` 并行 Python 套件入口，并强化既有探针、命令白名单与断言覆盖（提交 [93969b7](https://github.com/ONEGAYI/ssh-mcp-server/commit/93969b7176604fe1f95ebcd6c70c92478f8fa7ad)、[f643714](https://github.com/ONEGAYI/ssh-mcp-server/commit/f643714b3305e62813e469f1fdffba0ef570a5b0)）

> **升级注意**：MCP `start` 返回编号不代表完成，应在 ZCode 原生后台 Shell 中对原编号执行 `transfer wait`。已有同步 CLI 与旧传输记录仍可使用；结果处理后显式 `ack`，`unknown` 须人工核实且不能确认。

> **验收状态**：本机 JS 与 WSL Python 回归通过，另一台机器的真实 ZCode / CentOS 7 和大文件网络表现仍待用户验收。本版分发为含 Windows Node 运行时与依赖的离线包。

## [2.2.0] - 2026-09-15

绑定生命周期收口：remote_setup 新增移除绑定动作（remove），手工 CLI 提供对等入口，绑定从此具备完整的接入—调整—退役闭环。

### 新功能

- **remote_setup 移除绑定（remove）**（PR [#36](https://github.com/ONEGAYI/ssh-mcp-server/pull/36)，#28 决策，票据 #32）：`action: "remove"` 按 revision 防并发（与 update 一致）、标注 `destructiveHint`；绑定存在任何未确认任务或传输时硬拒绝（SETUP_PENDING_OPERATIONS，按绑定全量统计、不限当前对话，无 force 参数）；通过后按"先摘钩子与 MCP 条目、再删 profile"的顺序摘除 `.zcode/config.json` 中本绑定的接入（空节点原样保留，外部 MCP/钩子不动），删除 profile、setup 生成的连接文件与本机 identity 状态目录；外部引用的 sshConfigFile 永不删除。仅当移除最后一个绑定时，复用 #31 的匹配逻辑回收仍与已知生成文本一致的存量文档并报告。全程零 SSH 连接，远端状态目录仅报告路径与手工清理指引。
- **手工 CLI 移除入口**（PR [#36](https://github.com/ONEGAYI/ssh-mcp-server/pull/36)，票据 #33）：`node scripts/setup-workspace.mjs --workspace <profile> --remove [--revision <token>]` 与 MCP 共用同一实现；不带 revision 先返回包含当前 revision 与待确认工作清单的预览，带 revision 执行；移除流程的拒绝与失败以 JSON 输出到 stderr 并以非零码退出（参数误用仍为 Node 直接抛错）。注解为工具级——含破坏性动作后 remote_setup 整体标注 destructiveHint: true、idempotentHint: false（MCP 注解无 action 粒度，保守方向）。

### 其他改进

- **绑定级待确认判定**：任务与传输服务新增 `pendingAcross()`（全对话、离线读本地登记），供移除校验复用；恢复钩子的会话级 `pending` 语义不变。
- **路径身份匹配**：摘除 MCP 条目与恢复钩子时按"执行器 + `--workspace` 指向同一 profile 文件"匹配（文本精确匹配或 realpath 同一文件），大小写拼写差异或链接引用也能正确摘除，且不会误删外部条目。
- **文档收尾**（PR [#36](https://github.com/ONEGAYI/ssh-mcp-server/pull/36)，票据 #33）：README、usage 补移除流程；CONTEXT.md 大文件访谈节时点口径更正（#6–#21 已随 v2.0.0 实施）；test/README.md 测试结构树补齐至当前全量文件。
- **版本号对齐**：package.json 版本随发布更新至 2.2.0；v2.1.0 发布时遗漏了版本号更新，MCP 握手版本串在 v2.1.0 期间停留为 2.0.1，本次起恢复随发布同步。

## [2.1.0] - 2026-09-14

按需指引起航版：工作区使用指引从落盘 markdown 迁移到 `remote_help` 工具，configure 不再向项目写任何文档文件，存量生成文档自动回收。

### 新功能

- **remote_help 按需指引**（PR [#34](https://github.com/ONEGAYI/ssh-mcp-server/pull/34)）：每个绑定的工作区 MCP 新增 `remote_help` 工具——零参数、纯本地静态文本、不连 SSH，返回完整使用指引（工作流顺序、后台任务、恢复与确认规则、SSH 不可达处置）；server instructions 附引导句。SSH 断连时指引依然可得。
- **configure 停止落盘文档**（PR [#35](https://github.com/ONEGAYI/ssh-mcp-server/pull/35)）：不再生成 `AGENTS.md` / `SSH-WORKSPACE-GUIDE.md` / `CLAUDE.md`，`remote_help` 成为唯一指引来源；项目 git 工作区不再被 setup 写入的文件污染。

### 其他改进

- **存量文档一次性迁移清理**（PR [#35](https://github.com/ONEGAYI/ssh-mcp-server/pull/35)）：重入 configure 时自动回收内容仍与已知生成文本（v1/v2/v3 三代）逐字一致的旧文档并在返回的 `legacyDocs` 中报告路径；用户修改过的文件保留不动、仅报告；`CLAUDE.md` 的一行导入仅随被回收的 `AGENTS.md` 联动删除；回收失败（如文件被编辑器锁定）不阻塞 configure，路径与原因进报告。清理逻辑独立导出，后续绑定移除动作复用。
- **gitignore 建议**（PR [#35](https://github.com/ONEGAYI/ssh-mcp-server/pull/35)）：configure 返回提示将 `.ssh-mcp-*.json` 加入项目 `.gitignore`（含主机与认证参数，不宜入库）；setup 不代改 `.gitignore`。
- 两项 PR 均经多轮独立代码审查修复收口（PR #34 三轮、PR #35 两轮 + 双轴审查），全部修复由未参与修复的审查者复核关闭。

## [2.0.1] - 2026-09-14

分发与验收口径修正版：确立「一律离线包」的分发纪律，并确认用户人工验收通过。

### 其他改进

- 确立分发纪律：对外分发一律使用离线目录包（`scripts/package-offline.mjs`，含 Node 运行时与全部依赖），移除轻量分发脚本 `package-dist`（PR #27 引入后按用户决策撤回）；v2.0.0 附带的轻量 tar.gz 资产已从 Release 移除。
- 用户人工验收通过（2026-09-14，覆盖 v2.0.0 全部功能）；相关文档口径同步更新。

## [2.0.0] - 2026-09-13

首个 fork 版本，覆盖上游 v1.9.2 之后合入 main 的全部演进（PR [#1](https://github.com/ONEGAYI/ssh-mcp-server/pull/1)、[#2](https://github.com/ONEGAYI/ssh-mcp-server/pull/2)、[#22](https://github.com/ONEGAYI/ssh-mcp-server/pull/22)、[#27](https://github.com/ONEGAYI/ssh-mcp-server/pull/27)）：从单一同步式 MCP 工具服务器演化为面向 CentOS 7 / Python 3.6 标准库 / 无 root / 离线内网的「远程原生 Agent 工作区」——远端只需 SSH 与 Python 3.6，本机 Agent 即可获得持久任务、断线恢复、流式大文件操作与有界状态管理的完整能力。

### 新功能

- **远程工作区与持久任务**（PR #1）：命令经 ZCode 原生后台 Shell 启动为持久任务，SSH 断线或客户端退出后远端继续，恢复钩子接回同一任务；读后写凭据与版本冲突检查保护文件编辑；`--setup` MCP 模式引导缺项询问并自动生成项目接入配置；提供含 Node 运行时与 SHA-256 清单的离线目录包。
- **预存 SSH 连接、多命名绑定与可选目录边界**（PR #2）：连接凭据库按名引用（缺项响应列出可用连接名、凭据不回传）；`bindingName` 命名绑定各自独立 profile、workspaceId、MCP 服务与恢复钩子；`directoryScope` 可选解除目录边界（restricted 缺省，unrestricted 不放松读后写保护）。
- **流式大文件读取与精确替换**（PR #22）：取消单文件 16 MiB 门槛，改为流式窗口读取与执行预算约束；元数据版本凭据（m1-/readToken）替代全文快照；跨块精确替换与显式版本绑定的整体覆盖。
- **可校验续传的流式传输事务**（PR #22）：上传/下载以 transferId 事务化（32 块清单、断点续传仅发未确认部分、提交对账自愈）；后台传输完成回传、恢复钩子离线列举待跟进、主动取消释放未提交数据；committing 窗口双证据裁决，结果未知不盲重做。
- **远端多后端搜索与可续扫分页**（PR #22）：rg → grep → python-walk 三后端按能力回退，文件名查找与内容搜索同规则；字节/时间双预算与游标续扫，不跳过大文件。
- **登记后执行协议**（PR #22）：任务与传输先登记后执行，旧标识重放一律 `REQUEST_EXPIRED_OR_UNKNOWN` 拒绝，不产生副作用。
- **空间额度与生命周期回收**（PR #22）：本机与远端每工作区各 10 GiB 可配额（状态、临时、预留同口径计量，预留与已写不双重计数）；3/30 天期限矩阵覆盖任务日志、结果记录、unknown 形态、中断传输、读取凭据、旧 helper 镜像与崩溃遗留（归属+占用+对象身份三重核实，无归属文件不删）；查询动作懒清理 + 每小时在线维护 + 离线重连补做；任务日志额度耗尽截断留因不杀子进程。
- **按需空间汇总与二次配置**（PR #22）：`remote_workspace` 的 `includeStorage` 返回两端用量/预留/限额与最近清理摘要（≤4 KiB，断线明确 unknown 不写零）；已有绑定增量配置与策略保存后下一操作自动生效，无需重启。
- **轻量分发打包**（PR #27）：`node scripts/package-dist.mjs` 一条命令产出含 README 与构建产物的 `tar.gz` 分发包，接收方 `npm install --omit=dev` 即可运行。

### 破坏性变更

- **移除 remote_move / remote_delete / remote_mkdir / remote_rmdir 四个文件管理工具**（PR #22，[ADR 0007](docs/adr/0007-file-management-through-shell.md)）：文件移动、删除与建目录改用远端 Shell 任务；Shell 路径不再拥有 readToken 保护，也不代表任何未来删除请求自动获授权。
- **文件大小约束模型变更**（PR #22）：16 MiB 门槛取消，改为流式处理 + 执行预算 + 空间额度的约束体系；旧行为中的全文快照与传输路径移除。
- **协议升级为 v2 登记后执行**（PR #22）：legacy「缺记录即启动」入口拒绝（`PROTOCOL_UPGRADE_REQUIRED`）；升级排空期间活动旧客户端阻止协议切换（`LOCK_SWITCH_BLOCKED`）。

### Bug 修复

- PR #22 范围内经三轮独立代码审查共修复 44 项确认缺陷（前半票据 23 项、后半票据 21 项），涵盖传输对账与取消窗口证据、维护轮类型防护闭合、上传记录生命周期收敛、空间汇总时间单位、本机锁自愈与失败退避等；全部修复经未参与修复的审查者独立复核关闭。
- PR #2 双轴（规范/需求）code-review 修复：恢复上下文补连接名、绑定名正则共享、helper 缺 directoryScope 字段的兼容缺陷等。

### 其他改进

- 建立中文文档体系：`docs/design/`（规格、契约、进度、使用指南、实施票据）与 `docs/adr/`（0003、0006–0011 共八项架构决策记录）；README 改为本 fork 中文入门。
- 建立三档测试体系：npm 全量（289 项）、WSL Python 远端套件（七套件）、CentOS 7.9 / Python 3.6.8 真实 VM SSH 门控；远端测试时钟可注入，无需真实等待期限。

<!-- 变更链接 -->
[3.0.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.6.1...v3.0.0
[2.6.1]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.5.3...v2.6.0
[2.5.3]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.5.2...v2.5.3
[2.5.2]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.5.1...v2.5.2
[2.5.1]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.4.1...v2.5.0
[2.4.1]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/ONEGAYI/ssh-mcp-server/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/ONEGAYI/ssh-mcp-server/commits/v2.0.0
