# SSH MCP：两阶段工作流优化

基线 8089d60。适用 v5 ZCode / Codex 插件；不修改已发布市场、旧入口回包、持久状态或远端任务协议。目标是减少一次任务所需的调用和上下文，不让精简妨碍恢复。现场问题：连续七次短等待；依赖目录淹没搜索结果，模型转用 Bash，需支持常规过滤和单次全量两种模式。

## 阶段一：停止习惯性等待

- tasks：插件启动回执保留 jobId、state、binding、观察状态；正常不回显内部 ID、路径、意图和操作教程。服务未接管、登记失败、启动未确认均须保留真实状态、错误与原编号恢复方式，禁止盲目重发。正常观察不等于主动唤醒获准。
- 同步插件工具说明、帮助、ZCode 恢复提示，避免重复教学。短等待仅限直接阻塞依赖的一次观察或启动核对，最多 10 秒；超时停止轮询，不改刷 status/pending；优先做其他工作。ZCode 空闲通知取决于授权，Codex 默认被动恢复。无通知不得承诺自动继续，不硬锁合法恢复。
- 正常 status/cancel/wait/pending 去内部字段；保留未知、终态、退出码、错误、取消是否生效、日志截断、分页和异常等关键事实。ack 保持原有单条、批量语义。标准成功示例预算：bash 160 B、wait/status 200 B、ack 100 B、pending 单条除命令预览 200 B；真实长字段、错误、恢复信息不得强行裁截。
- 验收：两宿主实注册、正常/失败/未确认分支、超时及终态，旧接口隔离。模型是否减少轮询须另外现场观察。

## 阶段二：结果优先与搜索范围

- payload：插件 output 文本优先，逐流无损处理非 UTF-8、二进制、跨页与尾读；保留原字节游标、截断和结果核对，不臆造退出码。普通单流非正文目标 200 B。文件与传输只收起冗余/诊断信息，保留读写授权、冲突、重读、换页、扫描不完整、传输续传/确认、完整性。workspace/bindings 突出工作边界及选择；setup/service/help 按需保留详情。
- search：v5 remote_search 和 remote_find 使用已有 respectGitignore，单次显式 true/false > 显式绑定 policy.search.respectGitignore > 未设置默认 true；false 全量仍守 .git、路径、隐藏项及扫描预算。尊重项目 .gitignore 而非硬编码排除 node_modules；保留旧入口未设置时原行为。核对从子目录搜索、嵌套规则、后端回退及分页。测试含忽略和未忽略的依赖目录、显式反转两种方向，检查真实策略传递。
- 集成：协调者负责 src/core/workspace-tools.ts 的接线、搜索与输出说明/参数、集成测试、文档。tasks 在 src/core/task-view.ts 导出 taskView(name: string, value: unknown): unknown；payload 在 src/core/payload-view.ts 导出 payloadView(name: string, value: unknown, input: Record<string, any>): unknown。非负责工具原样透传；协调者只在 v5（显式 hostSession=true）序列化前接两视图。tasks 直接在 plugin-workspace-server.ts 处理 v5 bash；bindings 由协调者接线。输出可传 format: "auto" | "base64"，仅 v5 公开，未传视为 auto。
- 验收：工具名称 21 项不变，tools/list 每宿主不超过 20,480 B，相关 Node / Python 测试与独立审查。先测后改，长命令首轮记日志和退出码，不以本机验证替代桌面与 CentOS 7 验收。

## 后续验证：在命令前接管（2026-12-22）

现场反馈：看到全局服务未运行时，模型改用 Shell sleep 维持回合，既延后 ZCode 的 Stop 补接，也可能让会话一直无法进入空闲。改为两端插件在 PreToolUse 按绑定预启动，任务仍由 MCP 登记、派发一次。接管与通知分开报告，[回执与恢复方式](usage.md#后台任务)以单任务为准。

- **ZCode**：本机随附 CLI 0.18.4 的 app-server（desktop surface）对接回环模型，在隔离用户安装测试插件。先用模拟 MCP 确认工具名为 `mcp__plugin_ssh-mcp-server_ssh-mcp-workspace__remote_bash`，精确匹配钩子触发且进程在宿主退出后存活。再用本分支打包的插件、回环 SSH 和非 root WSL 执行器实测：发送前服务未运行，首次 SSH 请求时已在线，模型收到 `observing=true`、`wake=if_granted_idle`、`nextAction=work_or_yield`。退出 app-server 后仍为同一服务进程，完成账本记录退出码 0。
- **Codex**：沿用单个 PreToolUse 配对并按需启动。服务端在验证任务归属并接管后才检查通知资格。登记预算为 1,500 ms，剩余不超过 300 ms 时跳过检查；否则最多用 200 ms 检查，给回执预留 100 ms。跳过或超时均返回 `wake=unconfirmed`，超时不改变已接管事实。检查结果只用于提示，不能作为投递授权。隔离 CLI 0.179.0 的本地模拟模型与合成远端探针验证了授权回执、两批入队（2+1）及重启恢复。
- **复测入口**：Windows 构建后运行 `node scripts/probes/v5-field.mjs`，用包内钩子和 MCP 在两端各自冷启动，核对接管、同会话取回、跨宿主隔离、取消、确认及传输。此探针构造宿主事件，不替代上面的实际 ZCode 调用。Codex 队列使用 `python -I -B scripts/probes/v5-queue.py service`。两端隔离安装核对 ZCode 四钩子、Codex 三钩子，工具各 21 个，分别为 19,394 B 和 19,471 B。
- **现场待验**：新开会话后执行长任务，观察真实模型是否让出回合、扩展授权与空闲投递是否正常，未授权时能否从原会话恢复。目标 CentOS 7 和真实桌面通知仍需人工验收。
