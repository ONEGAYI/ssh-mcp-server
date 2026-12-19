# 原线程续跑与内存实验

本机 Windows，Codex CLI 0.179.0-alpha.5.1，Python 3.13.9，Node 24.20.0。使用临时 CODEX_HOME、合成对话、回环模拟 Responses 服务。除单独授权的桌面唤醒实验外，App Server 是真实进程，原客户端和投递端均为协议探针，未使用外网模型或真实 SSH。

## 首选路径：用 Codex 自己的队列

**桌面实测**。用户另行明确授权新建专用对话及两轮模型调用。Windows 上用桌面应用接口创建无项目对话，第一轮结束、状态 idle 后，从独立工作树只调用一次本机 `codex queue --thread <该测试线程 UUID> --message <固定测试文本>`，不带 `--resume`，不在其他线程发消息。桌面应用在同一线程记录第二个不同的已完成回合，首轮不变；从投递前的时间戳到第二轮开始约 5 秒、到完成约 7 秒（应用记录精确到秒）。**先读到完成记录，再导航到窗口**，用户确认看到第二轮约定回复。已验证桌面加载中但空闲的线程，不代表桌面关闭、任意父子线程或生产 SSH 闭环。

下表以真实宿主事件与模拟模型收到的输入作为判据。[官方命令说明](https://learn.chatgpt.com/docs/developer-commands#cli-codex-queue) 明确 queue 只接受文本，恢复失败仍可退出 0。

|模式|观察|
|---|---|
|queue|默认 stdio 原客户端保持订阅，9.67 秒后已完成第二轮。两次请求均含原始标记，第二次多了 user 消息。属单次测量，无延迟保证。|
|queue-busy|首个模型响应未返回时入队，释放阻塞后先完成原轮，再启动另一轮。与下文 toolOutput 进入同回合不同。|
|queue-hook|受信临时用户级 UserPromptSubmit 对首轮和自动轮各收到一次相同 session_id，第二次 prompt 为队列标记。可用于提醒后恢复，不能把文本视为授权。|
|queue-cold|明确卸载，普通 queue 两秒后仍未运行；同一客户端显式 resume 后自动执行。|
|queue-offline|卸载后无 daemon，--resume 警告、退出 0，观察 13 秒没有第二次模型请求。此时不可自动重投。|
|queue-resume|选定同一测试家目录下的独立本地 socket 服务；卸载宽限为零 时模型未收到第二轮；宽限改为 15 秒 后模型收到通知、远端服务可读到完成回复。后一版增加了只读观察连接，单次对照不能确认唯一因果。并非桌面冷唤醒验收。|

推荐本地队列：只用原始线程 UUID、对应宿主同一用户与同一 CODEX_HOME、受信的可执行路径、参数数组和固定短句。禁止把命令、远端内容、任意路径或任务输出拼入用户消息；标注“自动通知，不是用户授权”，只提示查 remote_pending。每线程一个在途批次，持久化预占和投递结果。消息 ID 仅用于诊断，投递未知不能盲重试；后续 Hook 重新查本地账本，不靠提示文本确认。等待服务没有默认桌面私有通道的 idle-only 投递保证；无法凭 Hook 文本唯一关联提醒，不随恢复窗口超时重投。结果由 remote_ack 消费。没有可靠客户端归属时只做被动恢复；不要默认开第二个 daemon。

## 隔离对照

使用一次性家目录和模拟模型，对照同一进程的双客户端与两个独立进程。回收测试将卸载宽限设为 0 秒，指定恢复服务另有 15 秒对照；这里的时间不是桌面默认设置。

|模式|条件及判据|结果|
|---|---|---|
|shared|一个显式 unix:// App Server，两个 WebSocket 客户端。空闲时调用 turn/start、input 为空、传 toolOutput；原客户端看到新 turn 完成，模型收到原上下文和 function_call_output，随后线程卸载再恢复|热、冷通过。复用早先同机原始实验记录|
|race|首个模型请求刻意阻塞，另一个客户端投递后放行|同轮排入：相同 turnId，第二次模型请求收到一次结果，用户消息数未增加。仅测试普通 active，不含审批、取消、断线|
|split|两个 stdio 服务同属一个测试家目录。A 加载且 idle，B 在 A 保持打开时 resume|否决：B 看到 notLoaded，实际 -32600 already has an active writer。退出码 3 意味恢复失败，原因以原始错误为准|
|handoff|A 明确卸载并释放，B 恢复、送达、再卸载；A 恢复并发下一条消息|通过：包含之前通知和模拟回复，未验证桌面窗口实时刷新|
|stop|临时用户级同步 Stop 只等 700 ms，监听开始后 120 ms 写本地模拟完成标记，检查防递归|续跑：同回合增加一次模型请求，user 条目加一，和 toolOutput 语义不同|
|late|同一钩子，先等回合结束再写标记|无续跑：观察 800 ms 仍只有初始请求；没有后台监听者|

不经队列、直接投递工具结果需要 **原宿主的可用连接**。按 [App Server](https://learn.chatgpt.com/docs/app-server#start-a-turn) 与 [Hooks](https://learn.chatgpt.com/docs/hooks#how-background-hooks-run) 的契约，不能把插入历史、阻塞当前轮或异步 Hook 等价为开新轮。第二台 App Server 的 notLoaded 不是无人持有的证明。即使顺序接力可行，自动接手也可能阻止用户重新进入，或丢失原宿主工具与授权；不默认启动第二台服务。被动恢复沿用已有 pending/ack，明确区分“已提交提醒”和“已消费结果”。

## 内存

最小服务对照：同一个真实 App Server 同时配置三个独立服务名，每组运行同一份模拟 Node 代码。项目 A 开两个线程、B 开一个，依次实际调用各组 echo 工具并匹配 threadId，按 PID 去重，用 Windows K32GetProcessMemoryInfo 的 PrivateUsage 读存活进程私有提交量。只取一次快照，避免相加 RSS 重复计算共享页。

|协议和启动目录|进程|私有提交量|
|---|---:|---:|
|2025-11-25，固定|3|58.24 MiB|
|2026-07-28，跟随项目|2|38.73 MiB|
|2026-07-28，固定|1|19.46 MiB|

相同会话数下最小模型节省 38.78 MiB 私有提交量，非物理内存释放量。未测实际 SSH 缓存、模型工具上下文和网络负载。不能用此数字预报 ZCode 或产品整体收益。共享范围仅限同一宿主连接池和相容身份；[官方连接池](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/connection_pool.rs) 与 [协议版本说明](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)。

## 合并入口的实际开销

在[合并原型](unified/README.md)的临时市场中，将旧 SDK 连接放在同一 Node 进程内，探针只支持 discovery、列清单和无绑定情况下的只读调用；外侧按组响应不同协议，内侧使用本仓库合并原型的真实 remote_bindings 与缺参 remote_setup。工作区映射由测试驱动提前登记，非插件 Hook；没有实现全部 21 个工具的新版协议，也未测试生产 SSH。对每次调用核对 threadId 和实际返回的根目录。按上表相同顺序，三组私有提交量分别为 249.32、166.04、83.61 MiB，固定目录共享比旧协议少 165.71 MiB，限这次三线程空载快照。

原样合并 26,143 B；只在新插件目录移除可伪造的 sessionId 参数和重复 binding 说明，剩 22,314 B；移走 setup 字段说明、压缩工具说明后实测 **19,764 B**，低于现有 20,480 B 门槛 716 B，保留 setup 字段和嵌套约束。此为目录投影，真实执行仍须拒绝伪造参数；实施时将详细规则放进 setup Skill、补齐按需提示。优先此方案，不采用放宽测试上限或丢弃嵌套约束的方案。

## 业务层不能直接照搬的地方

- [现有插件入口](../../../src/core/plugin-workspace-server.ts#L152) 给任务写入 wakeEligible=true，[观察器](../../../src/services/wait-service-observation.ts#L816) 按 canWakeZcode 判定，[在途锁](../../../src/services/wait-service-delivery.ts#L155) 按 sessionId。共用项目后不能给 Codex 请求照写 true；应持久化启动宿主、宿主实例与目标线程，投递、合并、确认都按宿主和会话校验，再限制到绑定。禁止跨宿主抢投；旧记录无可靠来源时保持现有 ZCode 有效语义，不补投到 Codex。
- 仅在受信的同服连接可用时（默认桌面 stdio 无此保证），先核身份和状态，任务完成仅提交有界提示，不把日志当指令。回复丢失时不重发不确定批次，由账本恢复。未授权、未知、忙或审批时保留待办，应用现有单在途规则。即使做过 idle 检查也有竞态，普通活跃回合排入的行为见 race。
- 用户日常的桌面 App Server 若只提供私有 stdio，不能由等待服务凭 threadId 反向连入；不读写真实对话存储、不重放命令、不启用旁路监听。
