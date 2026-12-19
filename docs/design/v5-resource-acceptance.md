# V5-18：Codex 资源对照与故障恢复

2026-12-19，Windows x64，候选基线 `74ff9325ca10f59d1ad14b57d8c839765573a296`（包内版本 4.0.3，尚未升版），Codex CLI 0.179.0-alpha.5.1、便携 Node v24.20.0、Python 3.13.9。对应 [#97](https://github.com/ONEGAYI/ssh-mcp-server/issues/97) 和[规格 S8](v5-dual-plugin-spec.md)。

**三线程读写后业务 MCP 从 3 个降为 1 个**。计入常驻辅助进程和单列的等待服务，私有提交量从 389.92 降至 179.02 MiB，按原始字节少 210.89 MiB（54.1%）。两个 A 线程关闭后，只有 B 工作，两组均只剩一个业务进程，合计相近。各阶段各采一次；这是给定负载下的 Windows PrivateUsage，不代表物理内存释放量或峰值。

| 阶段 | 协议 | 业务 Node | conhost | 等待服务 | 合计（MiB） |
|---|---|---:|---:|---:|---:|
| 空载 | initialize | 149.47 | 3.50 | 67.42 | 220.39 |
| 空载 | 2026-07-28 | 52.36 | 1.17 | 69.31 | 122.84 |
| 交错读写后 | initialize | 316.74 | 3.50 | 69.68 | 389.92 |
| 交错读写后 | 2026-07-28 | 106.71 | 1.17 | 71.14 | 179.02 |
| 仅 B 再读 | initialize | 105.98 | 1.17 | 61.53 | 168.67 |
| 仅 B 再读 | 2026-07-28 | 107.44 | 1.17 | 62.43 | 171.04 |

## 如何保证可比

- 每组用全新临时用户安装同一份离线市场插件，逐文件核对安装缓存，使用相同固定插件目录策略。每组一个 App Server，内部三个同时加载的 A/A/B 线程。切换 `features.mcp_connection_sharing=false/true`；以工具目录和调用结果中是否带有新版 `io.modelcontextprotocol/serverInfo` 核对协议分支。六个线程的宿主工具目录完整相等，均 21 项。空载点为每线程已取目录并调用 `remote_help`，尚未读写。
- 读写走回环 Responses 模型 → 真实 Codex 工具审批与 PreToolUse → 安装的 MCP → ssh2 回环夹具。只批准与预置线程、工具和参数一致的请求。两个工程同名绑定，A 和 B 使用同名文件、不同内容。先三线程各创建 1 KiB 文件；再让 A1 和 B 读、A2 写另一文件，夹具等三条请求全部到达才返回；A2 回读，卸载两个 A 后 B 再读。每组共 4 写 4 读，核对三份会话作用域、各次内容与最终四个文件。夹具仅在临时目录执行受限文件操作，不执行客户端命令，也不验证 Linux Python 执行器。
- 快照纳入 App Server 的全部常驻后代及同一用户单独启动的实际等待服务。宿主本身、驱动程序和充当外部服务的夹具不计。每次业务结束后等 0.5 秒，短命钩子另测。等待服务由 CLI 核对 PID，空闲无任务，最后显式停止，未计时默认空闲退出。
- 旧组进程树（App → Node → conhost）：74996 → 40188 → 64240、74996 → 21572 → 93640、74996 → 34460 → 73672；等待服务 22864。新版：61104 → 68732 → 13344；等待服务 34256。读写前后 PID 不变，回环连接峰值分别为 3、2；只保留 B 时业务 PID 分别为 34460、68732。卸载 B 后两组进程树均空，App 退出后以 Windows 进程退出信号核对已记录的后代均已结束，夹具连接数均为零。

### 钩子耗时

使用安装缓存内的真实命令，对各线程分别送入合成事件，串行计时从启动便携 Node 到命令退出，含冷启动、输入输出，不含桌面调度。下表为 A1 / A2 / B 三次耗时（毫秒），不据此推断长尾。

| 事件 | initialize | 2026-07-28 |
|---|---|---|
| SessionStart | 126.2 / 124.3 / 125.3 | 197.6 / 125.2 / 119.4 |
| UserPromptSubmit | 124.9 / 200.7 / 123.3 | 131.9 / 131.3 / 136.4 |
| PreToolUse | 106.8 / 112.7 / 114.7 | 113.7 / 107.4 / 106.9 |

## 复审后成品复测

`0481cb3` 调整了钩子启动逻辑和配置校验。用同一台机器、上述 A/A/B 负载、全新隔离安装重测。每组 4 写 4 读；业务 PID 分别为 20112、92332、94804 和 65424。关闭所有线程后均无子进程和连接残留。读写后两组总计分别为 407,863,296 和 187,379,712 B，差 210.27 MiB（54.1%）。

| 协议 | 空载合计（MiB） | 读写后合计（MiB） | 其中等待服务（MiB） | 仅 B 再读合计（MiB） |
|---|---:|---:|---:|---:|
| initialize | 221.47 | 388.97 | 70.58 | 150.73 |
| 2026-07-28 | 122.00 | 178.70 | 70.93 | 150.19 |

| 钩子耗时（毫秒） | initialize | 2026-07-28 |
|---|---|---|
| SessionStart | 159.2 / 158.2 / 158.3 | 166.4 / 176.6 / 286.0 |
| UserPromptSubmit | 256.9 / 168.2 / 161.3 | 181.3 / 181.1 / 184.4 |
| PreToolUse | 149.9 / 151.4 / 163.4 | 163.3 / 169.2 / 166.2 |

## 故障与恢复

| 范围 | 结果 |
|---|---|
| [等待服务骤停及 CLI 结果未知](../../test/v5-wake-crash.test.js) | 2 项通过。合成远端和入队交换，使用真实服务进程和持久账本。发送后、回执落盘前直接退出（预期子进程退出码 77），重启仅查原线程和原 clientId 的回执；发送抛错则保持 paused。两例都只注册、启动、发送各一次，原任务与事件 ID 均保留。 |
| 既有协议、文件、任务、等待服务和迁移专项 | 29 项通过、0 失败、1 跳过。含共享安装时取消与对端继续、一次性身份凭据竞争、混宿主同 ID、部分批次落盘、跨重启去重、迁移分别写入 config.toml 与 hooks.json 后中断及回滚。 |
| 首轮环境限制 | 本树 `wsl.exe --status` 返回 `Wsl/EnumerateDistros/Service/E_ACCESSDENIED`，故 `plugin-files.test.js` 的真实 Python 范围、编辑凭据重放和游标测试跳过。集成树已启用 `SSH_MCP_TEST_WSL_FILES=1`，见[回归、复测及安装结果](v5-dual-plugin-acceptance.md)；真实模型、桌面与 CentOS 7 归 V5-19。 |

## 复现

在独立 Windows 工作树运行。需要可执行的 `codex.exe`、Node、Python。可直接将 `$bundle` 指向已有的同版离线目录，跳过构建与打包。临时用户、插件缓存、合成账号和回环数据由探针清理；输出仅含脱敏测量。保留外部传入的包。

```powershell
New-Item -ItemType Directory -Force build | Out-Null
npm ci --ignore-scripts --no-audit --no-fund --cache build/npm-cache *> build/v18-install.log
"EXIT=$LASTEXITCODE" >> build/v18-install.log
$bundle = Join-Path $env:TEMP "v18-74ff9325-lab"  # 须为新目录，不能在 build/ 下
npm run build *> build/v18-bundle.log
if (!$LASTEXITCODE) { node scripts/package-offline.mjs --output $bundle *>> build/v18-bundle.log }
"EXIT=$LASTEXITCODE" >> build/v18-bundle.log
python -I -B test/v5-resources.test.py $bundle *> build/v18-probe7.log
"EXIT=$LASTEXITCODE" >> build/v18-probe7.log
node --test test/v5-wake-crash.test.js *> build/v18-crash.log
"EXIT=$LASTEXITCODE" >> build/v18-crash.log
node.exe --test --test-name-pattern='cancel|replay|same session|Codex groups|Codex prompt wins|two processes claim|replacement process|partially persisted|partial batch|recover interrupted|handles startup|lost start receipt|legacy initialize|interleaved SDK|retains at most|file grants|restarts from inbox|unknown outcomes|stale revisions' test/codex-mcp-protocol.test.js test/codex-routing.test.js test/plugin-files.test.js test/plugin-task-origin.test.js test/wait-service-task-ops.test.js test/wait-service-extension-protocol.test.js test/wait-service-observation-scenarios.test.js test/setup-codex-migration.test.js test/setup-zcode-migration.test.js *> build/v18-faults.log
"EXIT=$LASTEXITCODE" >> build/v18-faults.log
```

以上五份日志的末行均为 `EXIT=0`。资源契约由 [Python 测试](../../test/v5-resources.test.py) 调用[宿主探针](../../scripts/probes/v5-resources.py)和[回环文件夹具](../../scripts/probes/v5-resource-peer.mjs)。调试阶段曾因宿主拒绝写审批、夹具未识别工作区状态路径、关闭 A 时连接重置、退出后仍可读取 PID 的 PrivateUsage 而失败；修正探针并加入混合请求屏障后才采纳上表。
