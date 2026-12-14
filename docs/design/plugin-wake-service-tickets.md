# ZCode 插件化共享等待服务实施票据

状态：2026-12-15 拆票完成，#62–#70 共 9 张票据。#62–#69 已在集成分支 `feat/plugin-wake-service` 实现并合并到集成线（提交见下表）；#70 已完成文档收尾、验收清单、离线打包脚本与本地全量回归留证；两轴代码审查已完成，发现项由 `bd5d093` 修复。**待真实 ZCode Desktop 4.2.1 / CentOS 7 人工验收以及合入 main/发布**；GitHub issues #62–#70 保持 open，本文件不代表已关闭或用户已验收。功能票均含契约测试先行。

规格：[plugin-wake-service.md](plugin-wake-service.md)。真实验收清单：[plugin-wake-service-acceptance.md](plugin-wake-service-acceptance.md)。决策：[ADR-0014](../adr/0014-zcode-plugin-shared-wait-service.md)。术语：[GLOSSARY.md](../../GLOSSARY.md)。

## 集成状态快照（2026-12-15）

| 票据 | 状态 | 提交/合并 | 说明 |
|---|---|---|---|
| #62 | 已在集成分支实现 | `ff35d5e` | 共享等待服务底座、单例 IPC/令牌、`service ensure/status/list/stop/reap` |
| #63 | 已在集成分支实现 | `3c573a9` | 插件全局 MCP、绑定发现、`remote_bash`/`remote_bindings`/`remote_service` |
| #64 | 已在集成分支实现 | `d72f50a` | 任务观察、完成事件账本、版本排空、崩溃恢复 |
| #65 | 已在集成分支实现 | `ba06243`（合并 `8697559`） | 扩展轮询唤醒、2s 合并窗、`sessions.sendToSession`、有界重试 |
| #66 | 已在集成分支实现 | `14f5a26` | 插件级 Stop / UserPromptSubmit / SessionStart hook |
| #67 | 已在集成分支实现 | `fb0c848`（合并 `ac05801`） | 新 ZCode setup 只生成绑定配置、`migrate_zcode` 预览/确认清理 |
| #68 | 已在集成分支实现 | `c5708ad` | `ssh-mcp-job` 任务命令统一为共享服务客户端 |
| #69 | 已在集成分支实现 | `b8cc8f4` | 传输等待与后台驱动迁入共享服务，CLI transfer 走服务 |
| #70 | 文档/回归/验收清单完成（本地） | `6e79cc9` | README/usage/引导文案/AGENTS/CHANGELOG/验收清单、全量回归留证；真实 ZCode/CentOS 7 待人工验收 |
| 审查修复 | 已完成（两轴审查发现项） | `bd5d093` | 空闲退出、SessionStart 隔离、归属校验、传输摘要、启动 reconcile、reap、只读探测、drain、维护回归等修复；新增 21 项契约测试通过 |

- 本地自动化基线（2026-12-15，审查修复后最终记录）：`npm run build` 退出码 0；`npm test` 640 项中 617 通过 / 2 失败 / 21 环境跳过；2 项失败为已知 AGY `--strict` 环境基线（父/子计数）；此前一次 `wait-service-drain.test.js` 并行负载时序抖动单独重跑 6/6 通过且最终全量未复现；`remote/` 零改动，复用 v3.0.0 WSL Python 222 项记录。详见 [验收清单第 7 节](plugin-wake-service-acceptance.md#7-2026-12-15-本地自动化回归记录)。
- 尚未完成：真实 ZCode Desktop 4.2.1（Windows 本机）与 CentOS 7 人工验收、合入 main 与版本发布（版本号保持 3.0.0）。

## 依赖顺序

| 票据 | 交付 | Blocked by |
|---|---|---|
| [#62](https://github.com/ONEGAYI/ssh-mcp-server/issues/62) | feat: 共享等待服务底座（单例 IPC、令牌与 service 管理） | 无 |
| [#63](https://github.com/ONEGAYI/ssh-mcp-server/issues/63) | feat: ZCode 插件全局 MCP、绑定发现与 remote_bash | #62 |
| [#64](https://github.com/ONEGAYI/ssh-mcp-server/issues/64) | feat: 共享服务任务观察、完成事件账本与版本排空 | #62、#63 |
| [#65](https://github.com/ONEGAYI/ssh-mcp-server/issues/65) | feat: 插件扩展进程唤醒（短窗合并与 sendToSession） | #64 |
| [#66](https://github.com/ONEGAYI/ssh-mcp-server/issues/66) | feat: 插件级 hook（Stop / UserPromptSubmit / SessionStart） | #62、#63、#64 |
| [#67](https://github.com/ONEGAYI/ssh-mcp-server/issues/67) | feat: ZCode setup 迁移（只生成绑定配置与旧 hook/MCP 预览清理） | #63、#66 |
| [#68](https://github.com/ONEGAYI/ssh-mcp-server/issues/68) | feat: ssh-mcp-job 统一为共享服务客户端 | #62、#64 |
| [#69](https://github.com/ONEGAYI/ssh-mcp-server/issues/69) | feat: 传输等待与驱动迁入共享服务 | #64、#68 |
| [#70](https://github.com/ONEGAYI/ssh-mcp-server/issues/70) | chore: 文档收尾、全量回归与真实 ZCode 验收 | #65、#66、#67、#68 |

## 实施顺序说明

- 核心链路：#62 → #63 → #64 → #65，先打通“服务底座 → 插件 MCP/remote_bash → 服务观察与事件账本 → 扩展唤醒”。
- #66 可在 #64 后与 #65 并行（依赖 #62/#63/#64）；#67 依赖插件 MCP 与插件 hook 就绪；#68 可在 #64 后与 #65/#66 并行。
- #69 是后续阶段，依赖命令任务服务化与 CLI 客户端惯例；#70 不依赖 #69，核心与 CLI/迁移完成后即可进入收尾验收。
- 除 #62 外，其余票据需解除 Blocked by 后再开始；有标签不代表已实现或用户已验收。真实 ZCode Desktop 4.2.1 验收中未完成项必须记为待人工验收，不得写成既成事实。

## 票据内容快照

### #62 feat: 共享等待服务底座（单例 IPC、令牌与 service 管理）

- 每用户单例服务；`~/.ssh-mcp-agent/service/`（`service.json`、`token` 0600、`inbox/`、`events/`）。
- Windows 命名管道 / POSIX UDS；握手校验令牌、协议/构建版本；不开 TCP。
- `ssh-mcp-job service ensure|status|list|stop|reap`；detached 懒启动、单例竞争连接现有实例、5 分钟空闲退出（可配置）、PID 启动时间防误杀、不依赖 ZCode 插件数据目录。
- 验收：并发 ensure 单例、令牌/权限、空闲窗口时钟、status/list/stop/reap、版本握手、契约测试先行。

### #63 feat: ZCode 插件全局 MCP、绑定发现与 remote_bash

- 插件全局工作区 MCP；按 `cwd`/`_meta.workspace_path` 发现 `.ssh-mcp-workspace*.json`；单绑定自动/多绑定 `binding` 与 `remote_bindings`、歧义拒绝。
- `remote_bash` 第一 `intent` 第二 `command`，`sessionId` 默认 `_meta` 推断、显式可选；登记并启动持久任务，立即返回 `jobId` 并写观察登记；`readOnlyHint: false`、`destructiveHint: true`；命令白名单/黑名单保持。
- 现有工具会话推断兼容；新增只读 `remote_service`（status/list），无 stop/reap。
- 验收：插件加载无工作区配置、绑定发现、参数顺序/校验/高风险标注、会话推断与归属拒绝、立即返回与登记落盘、契约测试先行。

### #64 feat: 共享服务任务观察、完成事件账本与版本排空

- 服务消费 inbox/IPC 登记，轮询远端任务，断线退避重试；等至终态或取消，无等待上限。
- 终态写完成记录与 `eventId` 幂等完成事件账本；崩溃重启核对远端不重复执行；活跃任务/即时事件阻止空闲退出。
- 版本兼容复用、空闲切换、忙时旧服务排空并拒绝不兼容新登记；CLI status/list 展示任务与事件状态。
- 验收：事件生成/幂等、断线/取消、崩溃恢复不重复、空闲规则、版本切换、隔离、契约测试先行。

### #65 feat: 插件扩展进程唤醒（短窗合并与 sendToSession）

- 插件清单 extension + `sessions.write`；扩展仅客户端，连接订阅/重连。
- 同会话 2 秒短窗合并，有界摘要（jobId、intent、命令预览、状态、退出码、耗时、eventId、处理与 ack 指引），不内嵌完整日志；`sessions.sendToSession` 队列投递与来源标识。
- 接受回执/input_id 去重；失败/未授权/会话不可达有界退避并留账本补投，不转发其他会话；扩展/服务重启恢复。
- 验收：清单与连接重连、合并与摘要/会话隔离、ACK 不盲重发、退避与补投、真实 4.2.1 冷会话/授权证据、契约测试先行。

### #66 feat: 插件级 hook（Stop / UserPromptSubmit / SessionStart）

- 插件全局 hook、免工作区信任、不写项目配置；`Stop` 薄入口条件判断后 `service ensure` 快速退出且幂等，不产生每任务进程；`UserPromptSubmit` 离线恢复提示（真实会话、绑定、未确认任务/待恢复事件、处理指引，不连 SSH）；`SessionStart` 可选默认关闭。
- 明确 resident session hook catalog 冻结，hook 只做薄入口。
- 验收：插件 hook 加载自动启用、Stop 条件/幂等/超时、恢复上下文、SessionStart 开关、契约测试先行。

### #67 feat: ZCode setup 迁移（只生成绑定配置与旧 hook/MCP 预览清理）

- 新 ZCode setup 仅生成绑定配置/连接配置，不写 `.zcode/config.json` hook/MCP；Codex/AGY 不变。
- 检测旧 setup 归属标记条目，先预览，确认后按归属移除（先 hook 后 MCP，空节点保留）；冲突/外来/Codex/AGY 条目不动；旧 profile 和任务状态保留。
- 验收：新配置不写 ZCode 条目、迁移预览/仅清理归属条目、冲突不覆盖、多绑定保留发现、Codex/AGY 回归、契约测试先行与文档更新。

### #68 feat: ssh-mcp-job 统一为共享服务客户端

- `wait/run/start/status/cancel/pending/ack` 经共享服务；服务未运行自动 ensure；保持 `run`/`wait` 阻塞语义、结果/退出码格式；`pending` 离线可读；校验归属；版本忙时结构化错误；移除每任务本地轮询路径。
- 验收：阻塞与兼容输出、自动 ensure、归属与错误路径、离线 pending、Codex/AGY 回归、无每任务等待进程、契约测试先行。

### #69 feat: 传输等待与驱动迁入共享服务

- 后续阶段：共享服务托管传输等待/驱动/恢复/账本；transfer CLI 走服务客户端；保持预算、paused/unknown、确认、清理语义；服务崩溃恢复不重传已确认数据；`service reap` 清陈旧驱动。
- 验收：不依赖 MCP/会话存活、崩溃恢复不重复、CLI 兼容、既有传输与 Python/JS 回归、契约测试先行。

### #70 chore: 文档收尾、全量回归与真实 ZCode 验收

- 更新 README/usage/remote_help/WORKSPACE_GUIDE/AGENTS 导航/CHANGELOG 等；记录全量回归日志与退出码；真实 ZCode 4.2.1 验收清单（remote_bash 无后台悬挂、Stop 确保服务、去激活存活、扩展唤醒/ack、sessions.write、冷会话、插件 hook/扩展重载/版本排空、Windows 脱离服务存活/空闲退出）；未完成项记为待人工验收；同步票据与规格状态。
- 验收：文档一致、测试记录、真实验收或待验收清单、票据状态同步。
