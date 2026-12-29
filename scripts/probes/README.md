# 阶段 0 验证程序

这些程序验证接入条件，不是可直接用于开发工程的任务执行器。

## 双端并行任务回环

Windows 安装 WSL Ubuntu（普通用户）并在独立工作树构建后，运行 `node scripts/probes/v5-field.mjs --batch` 验证命令模板的一次性 exec 路径；再加 `--channels` 验证三路独立任务通道。探针临时打包，回环 SSH 对端只转发已校验的固定命令。Codex 和 ZCode 各执行两批三条命令，核对首批并发重叠，记录第二批的启动间隔和耗时；通道模式还核对第二批复用同三条执行流。重连后验证跨宿主拒绝、逆序批等、取回、退出码和批量确认。不要与 `--migration` 或 `--disconnect` 混用。

## SSH 延迟：先看已有任务，再做对照

[慢盘复现、各阶段开销与双端测量结果](../../docs/design/ssh-latency.md)

若已知某条慢任务的本机记录，优先离线检查，一次只读所选文件，不登录远端、不重跑命令。把 `v5-latency.mjs` 单独复制到有 Node 的电脑也能用。

```powershell
node .\scripts\probes\v5-latency.mjs --completion 'D:\诊断\completion.json'
```

本机终态文件在 `<localStateDir>/<绑定身份目录>/tasks/<jobId>/completion.json`，未配置 `localStateDir` 时从 `$HOME/.ssh-mcp-agent` 找。只需要两项毫秒数，不要分享完整文件。已清理或缺少时间戳的记录不能补算。

- `workerStartupMs` 是远端创建启动记录到 worker 标记运行的时长。
- `workerMs` 是运行到终态时间戳的时长，含进程启动、收集输出、配额检查等，不等于纯 Shell 时间。若这两项很小而客户端很晚才看到完成，再核对 SSH 状态读取、本地事件与宿主空闲投递。命令中打印的时间戳不能代替终态时间。

### 主动测试

仅在授权的测试绑定和可信的 Windows x64 完整离线包上运行。绑定需同时允许 ZCode 和 Codex 插件，支持非交互认证；OpenSSH 别名必须由操作者确认指向同一服务器和用户。脚本会启动包内程序，创建临时本地工作区、用户目录和独立服务，并在远端状态目录下用新的 workspaceId 部署执行器、产生小型任务和日志。不会改写原绑定或清理现有远端状态。重复测试会留下测试状态，宜使用专用远端状态目录。每组均为新身份，不会继承现场历史负载。

```powershell
$pack = 'D:\Tools\ssh-mcp'
$common = @('--bundle', $pack, '--workspace', 'D:\test\.ssh-mcp-workspace.json',
            '--ssh', 'centos7', '--list', 'unit_test_cases/', '--rounds', '3')
& "$pack\runtime\node.exe" .\scripts\probes\v5-latency.mjs @common > single.jsonl 2> single.err
"EXIT=$LASTEXITCODE"
& "$pack\runtime\node.exe" .\scripts\probes\v5-latency.mjs @common --background > background.jsonl 2> background.err
"EXIT=$LASTEXITCODE"
& "$pack\runtime\node.exe" .\scripts\probes\v5-latency.mjs @common --events > events.jsonl 2> events.err
"EXIT=$LASTEXITCODE"
```

- 固定执行 `echo ok` 和 `ls -1 -- <相对目录>`。可省略 `--list` 以列当前根目录；选小目录，不能有跨页、非文本文件名或两次不同的列表。可选 `--ssh-config` 指定 OpenSSH 配置。直连每次新建连接，禁用复用。用命令退出码和相同输出校验两条通路，报告不含目录内容。
- 单发：冷态为全新插件进程和等待服务的首次命令，热态在同一进程紧接着再次执行；`startupMs` 单列 MCP 握手。`toOutputMs` 从首次 PreToolUse 前到取得输出；`totalMs` 还包括确认。`hookMs` 已包含在全流程，勿再相加，按工具拆为 `bashHookMs`、`waitHookMs` 等。只短观察一次，若超时则改读本机服务事件，记录 `waitTimedOut`。
- v5.1.4 默认单发不传模式参数。`quickHit` 表示是否在启动回执中拿到退出码和输出；未命中时按原编号继续，计时不重置。`--background` 和 `--events` 在支持时传 `background: true`；旧包沿用其后台默认值。`--quick` 保留用于 v5.1.3 对照，不能和前两者合用。测试目录列表须不超过 4096 字节。
- [Windows 热钩子](../../docs/design/resident-hook.md)：清单选择轻量启动器时，`bashHookPath` 和适用的 `ackHookPath` 区分 `cold`（走原 Node 钩子）与 `resident`（复用现有 MCP）。未确认或缺失标记按失败处理，不把回退算成热钩子命中。
- `--events`：每端并发提交两条，直接观察私有服务账本，不发 `remote_wait`。从同一批提交开始到启动回执为 `receiptMs`，读到匹配事件为 `eventMs`，只计启动钩子。用远端自身时差和本地请求起止时间估算终态到本地可见的区间 `minLagMs`–`maxLagMs`。这不是桌面通知送达时间。若到 60 秒仍未见事件，样本失败，不自动重发。
- 使用真实插件入口和钩子，构造宿主事件；不请求模型，不含模型思考、窗口调度和桌面唤醒。脚本仅对子进程开启 `SSH_MCP_PERF_TRACE=1`。支持该开关的候选构建向 stderr 写 `SSH_MCP_PERF` 计时行，脚本整理进报告；已发布的 v5.1.2 可测外层但没有内层追踪。普通工具回包中不增加性能字段。
- 实验分支的 `recordSyncMs`（本机记录写入与同步）和 `handoffWallMs`（写入收件箱到服务交接结束）可分别与登记、首屏等待重叠，不与阶段时长相加。`ms.task_record`、`ms.handoff` 分别表示收到登记回执、启动调用结束后尚需等待的时间。

## ZCode 原生后台与恢复钩子

在 Windows 项目目录运行：

```powershell
node scripts/probes/zcode-background.mjs --cli 'D:\APP\_ForCoder\ZCode\resources\glm\zcode.cjs'
node scripts/probes/zcode-background.mjs --cli 'D:\APP\_ForCoder\ZCode\resources\glm\zcode.cjs' --recover
```

- 默认模式验证主回合结束后，后台 Shell 完成通知启动下一轮。
- `--recover` 强制结束测试 runtime，恢复原 session，发送普通继续请求，验证 UserPromptSubmit 的恢复信息和新后台等待的完成回传。
- `--restart` 是不安装恢复钩子的对照。没有观察到自动回传时返回非零，并输出缺口；它不是通过完整功能的产品测试。
- `--output <dir>` 指定诊断目录；默认 `.artifacts/`，每次创建独立配置和状态目录。无需也不会更改已安装 ZCode 的配置。
- 模型由只监听 `127.0.0.1` 的固定响应服务模拟，不调用真实模型账户。运行的是已安装 ZCode 的真实 app-server、Bash 工具与 hook 执行链路，没有操作真实桌面任务。

程序校验原会话身份、当前 waiter 的 ZCode 任务编号、完成状态、退出码和该 waiter 的日志标记。它证明本机后台等待与钩子可以接入，不证明真实远端任务已经完整接通，更不证明任务启动去重或模型会理解任意业务结果。

测试等待命令带有寿命上限，退出时释放门控文件并关闭测试 runtime 与本机模型服务。配置、日志和 `result.json` 保存在输出目录中供审阅。

## CentOS 7 远端任务生命周期

将 `remote-task-lifecycle.sh` 与 `test/remote-lifecycle-probe.test.py` 按仓库相对结构复制到专用用户测试目录，然后运行：

```sh
/usr/bin/python3 test/remote-lifecycle-probe.test.py
```

Python 3.6 标准库仅用于测试驱动，探针执行器本身使用 Bash 与基础系统命令。测试覆盖启动进程退出后任务继续、独立进程读到日志/退出码，以及 worker 意外结束后不能仅凭残留标记报运行中。

该探针没有生产级取消、配额、启动去重和崩溃恢复。真实 SSH 断开测试目前由原版 SSH MCP 分步执行：启动门控任务、只终止当前用户所属 SSH 会话、确认工具连接断开、重连释放门控并检查结果。不要停止 SSH 服务或其他用户会话。
# 正式任务恢复验收

增加 `--workspace <profile.json>` 可把 ZCode 恢复探针接到正式远端任务服务与正式 UserPromptSubmit 钩子；与固定本机门控模式的验证范围不同。

```powershell
node scripts/probes/zcode-background.mjs --cli <zcode.cjs绝对路径> --recover --workspace <profile.json>
```

`--output` 目录须位于 profile 的 localRoot 内，才能通过恢复钩子的工程归属检查。测试在真实远端执行一次门控命令，重启测试 runtime 后恢复同一对话、再次后台等待、读取结果并通过模型工具调用 ack；核对原 jobId、后台通知身份、远端副作用只执行一次及待处理列表清空。

模型响应仍由本机回环测试服务控制。隔离 runtime 的用户级钩子不等同于实际桌面项目级钩子已完成首次信任；后者按使用指南人工验收。

增加 `--setup-mcp` 会先以真实 MCP 调用 remote_setup 生成专用项目，再让 ZCode 从生成的项目配置加载远端 MCP 和恢复钩子，不注入用户级替代钩子。测试端仅信任自己刚生成、路径与命令均核对过的唯一项目钩子，然后运行相同的远端重启恢复流程。

```powershell
node scripts/probes/zcode-background.mjs --cli <zcode.cjs绝对路径> --recover --workspace <测试连接profile.json> --setup-mcp
```

测试中的 trustGrant 适配器按已验证的 CLI 0.16.5 canonical v1 摘要构建，仅存在于隔离探针。产品 remote_setup 不包含自动信任代码；真实用户仍通过 ZCode 确认首次信任。
