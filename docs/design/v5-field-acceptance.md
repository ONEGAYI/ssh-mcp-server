# V5-19　双宿主现场验收（#98）

**现场待验**。已验证从两个 Windows 插件成品到 Linux 执行器的实际数据路径。两批结果是探针主动查询后确认的，不能据此认定桌面自动唤醒成功。验收依据：[V5-19](v5-dual-plugin-tickets.md#v5-19) 与[规格 S8](v5-dual-plugin-spec.md)。

## 2026-12-19　隔离回环结果

首轮产品输入 `69435e3bffce6100be2416dde09b08aba2e23608`（v5 集成分支，包内仍为 4.0.3，非发布版本）。Windows x64、Node 24.20.0；WSL2 Ubuntu 24.04.4、Python 3.12.3、普通用户 UID 1000。各模式用相同构建输入调用离线打包入口，单次运行两端共用一个成品目录、便携 Node 和隔离等待服务。

| 检查 | ZCode 插件 | Codex 插件 |
|---|---|---|
| 配置与发现 | 21 个工具，创建绑定 a | 21 个工具，创建绑定 b |
| 绑定选择 | 发现两项，漏选报 `BINDING_REQUIRED` | 同左 |
| 受保护读写 | a 新建、读后凭据编辑、复读；b 同名文件不同内容 | 同左 |
| 非阻塞命令 | 两次 `sleep 3` 后分别输出 field-1、field-2，第三次取消 | 同左 |
| 归属与恢复 | 第一批提交后重开 MCP，找回原 jobId；另一宿主同 ID 看不到任务，查状态报 `TASK_SCOPE_MISMATCH` | 同左，互换访问方向 |
| 事件与确认 | 逐批取得服务 eventId、核对输出或取消终态、ack 后 pending 为空 | 同左 |
| 二进制传输 | 131,085 B 上传再下载，每次重开 MCP 找回原 transferId，逐字节比对通过，确认后无待处理项 | 同左 |
| 断开 SSH | 1,048,589 B 文件，上下行均在第 2 块断开。上传按原编号从已确认的 1,048,576 B 显式 resume；下载无需显式 resume。比对及确认通过 | 同左 |
| 旧项目 | 本次未演练 ZCode 旧条目清理 | 独立 setup 创建项目绑定 old；只读预览识别 1 个 MCP、2 个钩子；按 revision 迁移后通过该绑定 SSH 读写，按 rollbackRevision 回退，TOML、hooks 和 3 份绑定与原件逐字节一致 |

新项目只生成两份绑定，不生成项目级 MCP 或钩子。迁移用的旧配置是在新项目检查后单独创建的；未覆盖已有在途任务的跨版本接续。

### 如何复现

在独立 Windows 工作树执行；需本机已有 WSL 发行版 `Ubuntu`，默认非 root 用户能运行 `/usr/bin/python3` 和 `/bin/bash`。无需 sshd、外部 SSH 连接或模型。

```powershell
New-Item -ItemType Directory -Force build | Out-Null
function RunLogged($name, [scriptblock]$run) {
    $log = "build/field-$name.log"
    & $run > $log 2>&1
    $ec = $LASTEXITCODE
    Add-Content $log "EXIT=$ec"
    if ($ec -ne 0) { throw "检查 $log" }
}
RunLogged ci { npm.cmd ci --no-audit --no-fund }
RunLogged build { npm.cmd run build }
RunLogged basic { node scripts/probes/v5-field.mjs }
RunLogged disconnect { node scripts/probes/v5-field.mjs --disconnect }
RunLogged migration { node scripts/probes/v5-field.mjs --migration }
```

首轮上述五项本机退出码均为 0。调试时曾因探针未识别工作区状态子目录而拒绝 exec、未启动等待服务而收不到事件、旧绑定未固定 workspaceId 导致预期名称不匹配。修正探针后按对应模式验证，未改产品。保留首次运行记录，日志不随仓库分发。

[探针](../../scripts/probes/v5-field.mjs) 从各自成品 `.mcp.json` 启动 MCP，构造 ZCode 请求上下文与 Codex 调用元数据，实际执行 Codex PreToolUse。首轮由离线 CLI 在专用状态目录预启服务；复审后改为下述冷启动验证。SSH 认证及传输在 Windows 的 127.0.0.1 随机端口完成；临时 ssh2 服务只接受本次随机认证，将匹配成品安装器和 helper 的指令转为 WSL 的 Python 参数，不开放通用 Shell。真实执行器安装、文件、任务和传输都在 WSL 临时目录内。未验证 OpenSSH 服务端、远端登录环境、内网链路或旧 glibc。

首轮清理：含调试在内的 9 次运行均记录了等待服务停止、SSH 监听关闭、代理子进程归零、WSL 任务退出及临时根删除；逐项复查 Windows 临时目录均已消失，WSL `/tmp/ssh-v19-*` 剩余 0 项。断连和迁移两项另核实了分别 7、4 个 MCP / 服务 PID 已退出。临时连接库、认证、工作区、离线目录和账本随专用目录移除，未安装系统服务。

## 复审后：从未运行服务的状态开始

撤掉 CLI 预启动后，首个命令和首个上传均复现了服务未运行。修复后在 `0481cb3` 的离线成品上再次运行以上三种模式，均退出 0：

- 普通模式先核实服务未运行。Codex 第一次 `remote_bash` 后、下一次调用前，已能查到专用服务；两端各两批完成、第三次取消、事件和确认无遗漏，重开 MCP 后仍按原编号操作。
- 断连模式的首个后台操作换为 `remote_upload`，同样从无服务启动。两端均在偏移 1,048,576 B 断开，上传从该处显式恢复；下载自动恢复，1,048,589 B 全文件比对一致。
- 迁移模式不预启服务，预览、应用、SSH 读写和回退通过，5 份文件与原件一致。

三次分别核实 9、7、3 个 MCP / 服务进程退出。加上两次故障复现，五次均已关闭回环监听、清空代理子进程、回收 WSL 任务和两侧临时根；复查 WSL 的 `ssh-v19-*`、`ssh-mcp-files-*` 和本次回归临时根均无残留。此处验证的是服务启动与完成事件；自动投递另见[隔离回环验证](v5-dual-plugin-acceptance.md)。

## 真实客户端验收单

以下每行两端分别留证。现场负责人先确认允许使用的测试工程、登录账号、模型额度、客户端版本和同一离线成品版本；没有授权时不操作实际工程。记录脱敏的任务/传输编号、事件次序、人工输入时点与观察结果，不记录密钥、会话正文或回合摘要。

| 步骤与通过条件 | ZCode | Codex |
|---|---|---|
| 从离线市场安装并分别检查未信任、信任；核对唯一 MCP、技能和钩子，在两个新项目配置双绑定，确认规则只注入对应项目，无新项目级注册 | 待验 | 待验 |
| 在无 root 的 CentOS 7 测试工程分别读写、读后编辑、启动长命令；交错切换项目、分叉、真实子代理不得继承无权访问的结果 | 待验 | 待验 |
| 热唤醒：确认 ZCode sessions.write 或显式授权 Codex 实验模式；在原对话空闲时连续完成两批不同任务，期间不手动输入。逐批观察自动续跑、结果读取、确认及 pending 清空；Codex 仅本机核对编号和终态，异常停止自动投递 | 待验 | 待验 |
| 用户抢先输入、拒绝授权、等待审批、取消分别演练。不能重复投递或误认手工回合；冷恢复另关窗重开原会话，记录是自动恢复还是用户发言后找回 | 待验 | 待验 |
| 真实断网后按原编号续传、核对文件及确认；旧项目迁移前后比较配置和在途编号，确认没有重复执行。检查旧入口和 AGY，演练回退，不覆盖新增状态 | 待验 | 待验 |

**用户验收意见**：待填写。未取得现场结果和用户结论前保持 #98 待验。
