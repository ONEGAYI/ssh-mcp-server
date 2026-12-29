# 双端插件的并行命令与结果取回

一次提交的独立命令各自登记、执行、恢复和确认，批次只用于组织本次调用。两个插件不建立父任务或 `batchId`，也无需迁移旧记录。旧工作区、旧插件、AGY 和 CLI 继续使用原有协议。

## 调用契约

```ts
type Command = { intent: string; command: string };
type BatchStart = { commands: Command[]; binding?: string; cwd?: string;
  env?: Record<string, string>; executionTimeoutMs?: number; maxOutputBytes?: number;
  background?: boolean; quick?: boolean };
type BatchOutput = { jobIds: string[]; binding?: string; format?: "auto" | "base64" };
type BatchWait = { jobIds: string[]; binding?: string; waitTimeoutMs?: number };
type ItemFailure = { index: number; jobId?: string; code: string; message: string;
  retriable: boolean; stage?: string; reason?: string; nextAction?: string };
// Receipt 和 Page 分别沿用单条启动回执和输出页的字段。
type StartResults<Receipt> = { binding: string;
  results: ({ index: number } & Omit<Receipt, "binding"> | ItemFailure)[] };
type OutputResults<Page> = {
  results: ({ index: number; exitCode?: number; reason?: string; errorCode?: string } & Page
    | (ItemFailure & { jobId: string }))[] };
```

- commands 与顶层 intent + command 严格二选一；每项仅允许上述二字段，约束与单条相同。公共字段仍在顶层。指令独立执行、各有 Shell、额度和执行超时；有依赖的操作请用单条或分步执行。不合并命令文本。所有命令保持完整可审、原有破坏性注解和逐条策略检查。一次 Hook 和身份配对；支持 ZCode Node 冷路径、Windows 原生热路径，不把命令或环境发送给常驻服务。
- 新批量入口每批 1–4 条、最多 4 路并发；即使只有一条也返回 results，按输入顺序，index 从 0 开始。启动回执沿用单条字段，binding 提到顶层。独立持久登记、jobId、观察、通知和恢复；每项独立记录派发进度、已派发编号、首屏和错误，不允许一条失败抹掉其他结果。未获编号不造号；同一命令出现两次也对应两个明确的调用。
- 整批输入、绑定、配置及所有本地命令策略在派发前校验，有违规整批拒绝。开始执行后按项返回成功或错误，不整体重试；保留退出码、警告、错误码与恢复动作，特别是 START_UNCONFIRMED 必带原 jobId，用 check_status；只能按 retry_once 重试对应的确定未发项。宿主取消或超时拦住未发请求。`record.json` 发布后保留原编号，即使在发送前中断仍为 `START_NOT_SENT`；临时 `assigned` 提示不能作为任务回执。保留已发任务和迟到的登记、交接。共享连接故障退出复用但不得提前关闭兄弟调用占用中的连接。
- 共用一次绑定配置和 inlineWaitMs（默认 10000），从第一条进入派发时开始计算首屏剩余额度，不分波重置。整批前台从发现起上限 25000 毫秒，包含连接、登记和交接；给超时及交接留余量。全部提前结束即返回，超窗仍按原 jobId 后台继续；background 优先于兼容 quick:false，后台跳过首屏等待和全局设置读取。
- remote_wait 支持 jobId 和 jobIds 二选一，后者为同绑定 1–4 个不重复的任务。各项先核实会话与宿主，再沿用单任务恢复和快照逻辑。批量调用从解析绑定起共用 waitTimeoutMs（0–10000 毫秒，默认 1000）。results 保留 index、jobId 和各自的 task、timedOut 或错误，超时时保留已核实的状态；宿主取消时保留完成项，禁止未发请求迟到启动。等待可能按原编号恢复派发、保存终态，不标为只读；不返回日志，也不自动确认。
- remote_output 保持原 jobId 单条格式；jobIds 批量只取第一页，不接受偏移、tail 或 maxBytes，拒绝重复编号。各项先按原有宿主、绑定、会话核权，未获授权的任务不发 SSH 读取。互不阻塞地取一次快照，不等完成；含 index、jobId、state、terminal、已有的 exitCode 和异常/截断信息，流沿用单条输出（字节游标、hasMore、文本/Base64）。已写入 `rejected.json` 的任务即使远端只知道登记，也按本机的 `interrupted` 终态返回。批量快照自解析绑定起最多等待 25 秒，已完成项照常返回，其余逐项报告超时或取消。长日志用单条 jobId 和对应流 nextOffset 续读。处理完的终态任务用原 remote_ack({jobIds}) 确认，单条取消、查状态和恢复沿用原语义。
- 批量启动和批量输出每项每流首屏最多 4096 原始字节；完整回包以 48 KiB UTF-8 JSON 为目标上限，转义成本较高时先将文本无损转为 Base64，必要时延后部分日志、保留从 0 续读的游标。不得丢 jobId、错误和终态，区分还有下一页与日志本身已截断。单条调用的默认值、字节上限和返回形状不变。
- 仅在 v5 插件为 remote_read、remote_list、remote_find、remote_search、remote_output、remote_pending 增加只读非破坏性注解。远端按路径保护读取凭据和已读范围；保留各查询游标与预算、跨会话隔离。不为并发修改 Bash 权限、状态工具、确认或写入工具的注解。

## 通道与恢复钩子

- 支持快速启动时，同一 SSH 连接按需复用最多四条独立执行流。每条只有一个在途请求，各自核对帧序号和任务号，空闲 30 秒后退出。四条都忙、大输入、命令模板或命令过滤仍走一次性 exec。确认只借空闲通道。断线或回包不明不改走另一路重发。
- Stop 和 UserPromptSubmit 仍枚举当前任务目录。达到 64 条时在该目录内维护可丢弃的 `.hook-index.json`，最多 16,384 条，仅含工作区标识、任务号、会话号和文件版本，不存命令、环境变量或日志。只有登记版本一致的其他会话，或登记和有效确认文件版本都一致的已处理任务，才跳过正文。新建、替换、撤销确认及缺损索引回到原始记录；索引不用于授权、确认、删除或发送提醒。当前会话待办继续实时读取。离线状态查询复用已完成的扫描，不重复读取事件和收件箱。


## 验收

- `test/batch-*.test.js` 用实际并发峰值和屏障验证调度。覆盖乱序完成、混合成功和超时、取消、失败不重跑、越权、独立分页、批量确认、同文件范围合并和跨会话隔离。
- 双端实际 tools/list 各 21 项且不超过 20480 B，保留必要约束、注解和指引；旧入口仍可单条使用。检查批量 Hook 预启动、一次配对和热/冷回退。用 [回环探针](../../scripts/probes/README.md) 在重连后按不同顺序取回并确认全部结果。真实桌面审批展示和 CentOS 7 仍需现场验收。
