# Codex 插件路由实验

**建议用插件 PreToolUse 核对本次调用**。固定 MCP 工作目录只能实现进程复用，不能表示项目。SessionStart 单独用会留下过期目录，UserPromptSubmit 单独用会漏掉后台轮。

## 实测与反例

2026-12-19，Windows x64，codex-cli 0.179.0-alpha.5.1，Python 3.13.9。按 [原始断言](assertions.md) 测试，真实 app-server stdio + 回环 Responses SSE 模拟模型 + 零依赖 echo MCP，无 SSH、无真实会话。隔离家目录中的本地市场用 marketplace/add、plugin/install 安装 route@lab 一次；重开宿主后 A、B 都发现插件，项目目录保持空白。插件配置指向实验固定目录的绝对路径，未测试可搬迁打包。

- **独立授权**：项目已信任、MCP 可见时，hooks/list 仍报 untrusted，首轮没有钩子记录，模型调用被 echo 拒绝。实验在临时家目录核对插件来源、缓存路径和命令后独立确认信任。生产须由用户确认，不自动写入。模型工具调用另有 elicitation，本探针只批准当前线程、当前轮、无参的本地 route.echo，不持久化。
- **进程与身份**：默认模式最终记录为一个 MCP PID，协议 2026-07-28。三线程依次 A → B → A；由首线程 thread/fork 到 B，独立新 ID 在首轮前 unknown，首轮后 B；第三线程 toolOutput 后仍 A；首线程再以 cwd=B 开轮得到 conflict。各次 callId 刻意相同，须同时校验线程和轮次。分叉线程不是实际 spawn_agent 子代理，未实测后者；不能据父会话或同目录继承操作权。
- **控制组**：仅 thread/start 再直调 MCP 不触发 SessionStart，首轮才触发；首线程下一轮改 cwd=B 时 SessionStart 不重跑，旧映射误选 A。UserPromptSubmit 能发现换目录，但 input=[] 加 toolOutput 不触发，若仅按线程会复用上轮映射。PreToolUse 在上述后台轮运行一次，准确获得 cwd。
- **配对**：模型经命名空间 mcp__route 调 echo。核对 hook 的 session_id、turn_id、tool_use_id、tool_name 与 MCP 的 _meta.threadId、_meta["x-codex-turn-metadata"].turn_id、_meta.callId、实际工具；另核对内层 thread_id。直调 mcpServer/tool/call 不触发 PreToolUse，伪造的 _meta.threadId 被宿主改回原线程，缺轮次配对被拒；参数冒充其他项目被拒。空身份、未知身份和错轮由本地负例覆盖。拒绝由探针实现，宿主本身仍会发调用。
- **配对源必须独立**：实验每轮只装一种钩子，探针按日志首行区分控制组。复核时混入首行为 SessionStart、后续为 PreToolUse 的记录，仅给 threadId、不给轮次和调用 ID 仍返回 A。产品必须单独存放 PreToolUse 配对记录，禁止混入其他钩子，禁止按首行选择校验策略。
- **实施边界**：实验日志只示范匹配，不防重放或本机恶意修改。产品应仅匹配自家工具，使用受保护、短时、原子消费的调用记录，未配对或目录冲突时不连接 SSH。直调 RPC 不能作为等价的授权入口。这里只验证路由，不证明桌面唤醒可见性、并发历史安全或真实 SSH 权限。

## 复核方法

在三个全新临时环境中分别只启用 PreToolUse、SessionStart、UserPromptSubmit。按相同顺序跑未信任、A/B/A、分叉、工具结果轮和同线程换目录，记录每个请求的项目、线程、轮次与调用编号。对照组复现错误路由说明该方案不可单独使用，不代表已具备隔离能力。后续按 [V5-04](../../v5-dual-plugin-tickets.md#v5-04) 检查重复认领和拒绝路径。
