# SSH MCP Server — 自维护 fork

上游：https://github.com/classfang/ssh-mcp-server 。保留上游代码与贡献惯例，本地需求讨论使用中文。

维护仓库：https://github.com/ONEGAYI/ssh-mcp-server 。`origin` 指向本 fork，`upstream` 保留上游；默认向 `origin` 推送。

## 当前工作范围

- 为只能通过 SSH 使用的 CentOS 7 服务器提供接近远程原生 Agent 的操作体验。
- 下列演进已合入 main 并发布 v2.0.0（2026-09-13）：首版工作区（PR #1，用户人工验收通过）、三项扩展（PR #2）、大文件扩展总规格 16 张票据（PR #22，三轮代码审查 44 项修复收口）、轻量打包脚本（PR #27）。
- 绑定生命周期系列四张票据已全部合入：remote_help 按需指引（#30，PR #34）、configure 停止落盘加三代迁移清理（#31，PR #35）随 v2.1.0 发布；绑定移除动作（#32）与 CLI 收尾（#33）经三轮审查随 PR #36 合入并发布 v2.2.0（2026-09-15，机器审查通过、待用户人工验收）。票据见 `docs/design/binding-lifecycle-tickets.md`。
- v2.3.0 交付大文件快速启动、离线传输发现与恢复指引，以及 setup 只读连接列表（PR #37）；本机回归与独立复核通过，真实 ZCode / CentOS 7 仍待用户验收。规格见 `docs/design/transfer-start-spec.md`。
- v2.4.0 包含双宿主接入与可选会话规则、技能目录注入（PR #38），以及 Windows 传输状态保存暂停与恢复修复（PR #39）；本机回归及真实文件占用探针通过，客户端与内网现场仍待用户验收。
- v2.4.1 为会话上下文的小改进（PR #41）：每绑定可设 `sessionStart.maxBytes: 0`，以总读取时间约束不限大小的拉取，超时整批跳过；宿主大输出接收仍待用户验收。
- v2.5.0 包含已读范围 `replace_all` 与同会话不重叠并行编辑（PR #42）；本机回归与两轴独立审查通过，真实 ZCode / Codex 与 CentOS 7 仍待用户验收。规格见 `docs/design/scoped-edit-spec.md`。
- v2.5.1 将新读取凭据缩短为 14 字符，兼容旧 32 位编号并保留读后写校验（PR #44）；新增 6 项契约测试与两轴独立审查通过，真实客户端复制准确率仍待用户验收。升级须重启共用绑定的旧 MCP 进程；随机空间降为 60 位。规格见 `docs/design/short-read-token-spec.md`。
- v2.5.2 修复隐式读取凭据选择（PR #46）：remote_edit 省略 readToken 时按当前会话和规范文件路径使用最新凭据，原有范围、版本与有效期校验继续生效；显式错误凭据不自动回退。新增 6 项契约测试，Node 330 项、WSL Python 215 项通过；另一台电脑的真实客户端与 CentOS 7 仍待用户验收。
- ZCode 插件化已合入 main（PR #49，随 v2.5.3）：仓库根即插件根，根级 `marketplace.json` 作单插件市场，`plugin-skills/setup` 引导 npm 依赖与构建，`.agents/skills/release` 沉淀维护者发布流程；review-loops 两轮审查与官方清单校验通过，git 市场添加、插件安装、MCP 与技能注册已实测。因 ZCode 宿主自动发现根级 `skills/` 目录注册技能，上游 `ssh-mcp-helper` 配置向导已移除（上游仓库可考）。setup 技能另含 `set-default-config` 脚本与 remote_setup 默认配置读取（显式路径 > 已存默认 > 启动参数，写入入口仅在技能脚本，`SSH_MCP_SETUP_DEFAULTS` 两侧一致），新增 3 项契约测试，setup 套件 22 项、全量 Node 352 项通过；依赖构建与远端接入待用户验收。
- v2.5.3 发布 ZCode 插件化与默认 SSH 配置持久化（PR #49、#50、#51，Release 附 ssh-mcp-2.5.3-offline.zip）：review-loops 三轮审查收口（轮 3 无新问题，含协议面测试家目录隔离与空串环境变量归一）；Node 352 项（335 过 / 0 挂 / 17 跳）、WSL Python 215 项通过；插件渠道真实依赖构建、持久化日常使用与远端接入待用户验收。
- [v2.6.0](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v2.6.0) 发布 `remote_ack` 同会话批量确认（功能 PR #53、发布准备 PR #54）：共用 45 秒预算，超时或取消后不启动后续确认，保留单条调用。发布提交 Node 回归 339 项通过、17 项跳过，WSL Python 214 项通过、1 项跳过；Windows x64 离线 ZIP 可解压，包内工作区与 setup MCP 握手均返回 2.6.0。真实客户端和 CentOS 7 批量确认待人工验收。
- [v2.6.1](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v2.6.1) 修复本机与远端维护、Windows 状态锁及工作区搜索预算（PR #56，关联 #23–#26）。发布提交通过 Node 回归 347 项（20 项跳过）、WSL Python 回归 222 项；Windows x64 离线 ZIP 可解压，包内工作区与 setup 握手均返回 2.6.1。真实客户端和 CentOS 7 待人工验收。Windows 升级或回退前须停掉所有共用状态目录的 MCP、CLI 和传输驱动。
- [v3.0.0](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v3.0.0) 发布 Antigravity (AGY) 多宿主适配、自包含全局插件安装器与连接库描述展示（功能 PR #58、#59，发布准备 PR #60）：新增 `"agy"` client（每绑定独立 `.agents/plugins/<pluginName>/` 工作区插件、`<pluginName>_workspace` MCP、`PreInvocation` 按 `invocationNum === 0` 防刷屏恢复与 `SessionStart` 远端扫描）、`scripts/install-agy-plugin.mjs`（含绿色安全令牌 `assets/logo.svg` 与离线包单文件 `runtime/` 自包含复制，零破坏 ZCode/Codex 与 `~/.gemini/config/config.json`）及连接库可选 `description`。经多轮 Codex 双轴 `/code-review` 零阻断收口；功能提交通过 Node 回归 441 项中 420 项（20 项环境跳过，1 项并发负载抖动 `windows-state-locks.test.js` 单套件 3/3 通过，含 67 项 AGY 契约全过）、WSL Python 222 项复用有效记录（`remote/` 零变更）；Windows x64 离线 ZIP（`ssh-mcp-3.0.0-offline.zip`）可完整解压，包内 setup / workspace / 原版三入口 MCP 握手均返回 3.0.0，`agy plugin validate --strict` 零错误零警告零提示。真实 AGY 桌面端、ZCode/Codex 展示与 CentOS 7 远端工程仍待人工验收。设计见 `docs/design/agy-adapter.md`。
- [v4.0.0](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.0) 已发布（[PR #71](https://github.com/ONEGAYI/ssh-mcp-server/pull/71)，#62–#70）：ZCode 全局工作区 MCP、插件级钩子、扩展唤醒与每用户共享等待服务；新项目不写 ZCode 项目级 MCP 和 hook，旧项目可预览迁移。Windows x64 支持预构建离线市场、便携 Node 与连接库引导。AGY 工作区公开名限 17 位，保留 v3 目录和钩子命名空间。Node 661 项通过、21 项环境跳过、0 失败，WSL Python 222 项通过，过滤 ssh2 测试夹具后打包与 AGY 回归 3 项通过。工作区和全局 AGY 插件严格校验零错误零警告。Windows x64 离线包与原生插件 ZIP 已核验，Git 市场使用同版预构建 ZIP，ZCode 4.2.1 CLI 隔离安装及双 MCP 握手通过。真实 ZCode 桌面授权、冷唤醒和 CentOS 7 待人工验收。详见 `docs/design/plugin-wake-service-acceptance.md` 和 `docs/design/agy-adapter.md`。
- [v4.0.1](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.1) 已发布（功能 PR #73、发布准备 PR #74）：ZCode 同会话唤醒合并，整批确认、Stop 推断消费或 5 分钟兜底后再合并补投，无需新增授权。Node 全量 670 项通过、21 项跳过、1 项下载时序失败（单项复测通过），WSL Python 222 项通过。离线包与市场 ZIP 已核验，ZCode 4.2.1 CLI 隔离安装及双 MCP 握手通过。升级须同步更新插件、服务和 CLI。真实桌面队列、Stop 时序及 CentOS 7 仍待人工验收。
- [v4.0.2](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.2) 已发布（PR #76、#77，发布准备 #78）：修复远端续传清单替换；ZCode 只在空闲时主动提醒，按宿主操作追踪唯一在途输入，全局 Prompt 跨绑定合计最多 10 条、8 KiB。Node 全量 683 通过、21 跳过、1 项下载时序失败（单项复测通过），WSL Python 223 项通过。Windows x64 离线包、公开市场 ZIP 与 ZCode 4.2.1 CLI 隔离安装已核验。真实桌面队列、冷唤醒与 CentOS 7 待人工验收。
- [v4.0.3](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v4.0.3) 已发布（PR #101、#102，发布准备 #103）：并行批量确认、按需读取与轻量等待、启动保护与未启动任务取消、异步维护、搜索预算、状态索引和传输优化。Node 全量 703 通过、21 跳过、2 项时序失败（原样串行复测均通过），WSL Python 236 项通过。Windows x64 离线包、公开原生 ZIP 及两种来源的隔离安装已核验。共用状态目录的旧进程须同步停用更新，真实 ZCode 桌面与 CentOS 7 待人工验收。
- [v5.0.0](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.0.0) 已发布（PR #100、发布准备 #105）：双宿主各一个插件 MCP，按调用隔离，共享等待服务，旧项目可迁移和回退。Codex 主动通知默认关闭，按绑定显式授权，仅在本机核对回执。Node 814 通过、21 跳过、7 项并发回归失败（原断言串行复测 7/7 通过）；远端 Python 与测试输入未变，复用 v4.0.3 的 236 项通过记录。Windows x64 完整包、公开市场 ZIP、两端隔离安装及 AGY 已核验。真实桌面与 CentOS 7 仍待 #98 人工验收。
- [v5.1.0](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.0) 已发布（功能 PR #107、发布准备 #108）：插件精简任务回执和恢复提示，日志优先文本，搜索默认按 .gitignore 过滤，可按次切换全量。Node 838 通过、24 跳过、1 项离线上传接管超时（原断言单项复测通过），WSL Python 244 项通过。Windows x64 离线包、公开 ZIP、双端隔离安装与六入口握手已核验。真实桌面模型是否减少连续等待及 CentOS 7 仍待 #98 人工验收。
- [v5.1.1](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.1) 已发布（功能 PR #110、发布准备 #111）：双宿主在命令前预启动服务，区分任务接管和通知资格，ZCode 保留 Stop 兜底。Node 843 通过、24 跳过、1 项后台传输去重超时（原断言单项复测通过）；远端与测试输入未变，复用 v5.1.0 的 WSL Python 244 项通过记录。Windows x64 离线包、公开 ZIP、双端隔离安装与六入口握手已核验。真实桌面通知和 CentOS 7 仍待 #98 人工验收。
- [v5.1.2](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.2) 已发布（修复 PR #113、发布准备 #114）：故障连接立即退出复用，按启动阶段区分超时、取消与安全恢复。Node 全量 857 通过、22 项环境跳过、0 失败；远端和测试输入未变，复用 WSL Python 244 项通过记录。双端打包插件回环 SSH 登记超时后，各自重试换连接且仅派发一次。Windows x64 离线包、公开 ZIP、双端隔离安装、六入口握手和 AGY 运行时通过。真实桌面与 CentOS 7 待 #98 人工验收。
- [v5.1.3](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.3) 已发布（功能和审查修复 PR #116、发布准备 #117）：双端 `remote_bash quick=true` 可直接带回短命令结果，限时复用 SSH 通道内的 Python 执行器，精简热钩子与单条确认。日志按实测额度分块，追踪只在显式开启时写入 stderr。Node 876 通过、24 跳过、2 项时序失败（离线传输接管、Windows 维护锁原断言串行复测均通过）；WSL Python 261 项通过。Windows x64 离线包、公开原生 ZIP、双端隔离安装、六入口和 AGY 运行时通过。常驻钩子实验不在本版内；真实桌面与 CentOS 7 待 #98 人工验收。
- [v5.1.4](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.4) 已发布（功能和审查修复 PR #119、发布准备 #120）：双端命令默认尝试 200 毫秒首屏，`background: true` 直接后台。Windows x64 正式包启用原生热钩子与 Node 冷回退，登记与交接并行。Node 全量 889 通过、25 跳过、1 项 Codex 跨绑定回执超时（原断言单独复测通过），WSL Python 266 项通过。离线包、公开原生 ZIP、双端隔离安装、六入口及 WSL 任务恢复通过，正式包热态 18/20 低于 100 ms；真实桌面和 CentOS 7 仍待 #98 人工验收。
- [v5.1.5](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.1.5) 已发布（功能和审查修复 PR #122、发布准备 #123）：双端默认等候首屏最多 10 秒，setup 技能支持按分类查询、修改与恢复设置。Node 全量 902 通过、25 跳过、1 项 Windows 维护锁时序失败（原断言单独复测通过）；WSL Python 268 项通过。Windows x64 离线包、公开原生 ZIP、双端隔离安装、六入口握手与 WSL 回环 SSH 验证通过。双端均实测切换至 120 毫秒后恢复 10 秒，超窗沿用原任务。真实桌面与 CentOS 7 待 #98 人工验收。
- [v5.2.0](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.0) 已发布（功能及审查修复 PR #125、发布准备 #126）：双端插件一次并行启动 1–4 条独立命令，按各自 `jobId` 批量取回和确认，六项只读工具允许并行。Node 全量 929 通过、25 跳过、1 项离线上传接管超时（原断言单独复测通过）；WSL Python 270 项通过。Windows x64 离线包、公开原生 ZIP、双端隔离安装、六入口握手、原生热钩子与 AGY 通过。WSL 回环三条 2 秒命令共同执行时间 Codex 1.95 秒、ZCode 1.94 秒，重连后逆序取回与批量确认通过。真实桌面与 CentOS 7 仍待 #98 人工验收。
- [v5.2.1](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.1) 已发布（修复 PR #128、发布准备 #129）：双端插件默认引导同一绑定内的独立命令用一次 `commands` 并行提交，ZCode 的 `remote_help` 同步更新。Windows Node 首轮 830 通过、28 跳过，规范化临时目录后失败项串行复测 97/97 通过。Linux Python 270 项通过，补充 Node 检查剩一项旧版迁移断言在基线同样复现。Windows x64 离线包、公开市场 ZIP、双端隔离安装、六入口握手、原生冷热钩子与 AGY 运行时已核验。真实桌面与 CentOS 7 待 #98 人工验收。
- [v5.2.2](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.2) 已发布（修复及审查 PR #131、发布准备 #132）：ZCode 与 Codex 在项目普通子目录中沿用原会话绑定，拒绝跨工作树、独立绑定或无法核验的路径。Codex 检查子目录时不占用配对锁。Windows Node 全量 936 通过、25 跳过、2 项时序失败（后台传输、维护锁原断言串行复测均通过）；远端及 Python 测试输入未变，复用 WSL 270 项通过记录。Windows x64 离线包、公开市场 ZIP、双端隔离安装、六入口握手、子目录冷热钩子及 AGY 运行时通过。真实桌面和 CentOS 7 待 #98 人工验收。
- [v5.2.3](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.3) 已发布（修复及审查 PR #134、发布准备 #135）：ZCode 失联唤醒按批次隔离、回执补报与活跃事件索引，自动识别历史记录。Swarm 三路独立复审收口。Windows Node 全量 987 项：959 通过、25 跳过，Codex 冷启动、Python 测试夹具清理、Windows 维护锁 3 项失败，保持原断言串行复测 3/3 通过。远端代码、Python 测试及其运行器与 v5.2.2 相同，复用 WSL Python 270 项通过记录。Windows x64 离线包、公开市场 ZIP、双端隔离安装、六入口握手、原生冷热钩子与 AGY 运行时通过。真实桌面和 CentOS 7 待 #98 人工验收。
- [v5.2.4](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.4) 已发布（修复及审查 PR #137、发布准备 #138）：远端空间增量记账、历史锁外校准和同源任务耗时。Swarm 独立审查后两轮修复并复核。Windows Node 全量 987 项：961 通过、25 跳过，模拟传输完成等待 1 项超时，原断言单项串行复测通过。WSL Python 287 项通过；万条历史任务、四进程跨窗口和三条短命令合计仅一次锁外建账。 Windows x64 离线包、公开市场 ZIP、双端隔离安装、六入口握手、原生冷热钩子与 AGY 运行时通过。真实桌面和 CentOS 7 仍待 #98 人工验收。
- [v5.2.5](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.5) 已发布（优化 PR #140、发布准备 #141）：双端批量短等待、同连接四路任务通道与 Windows 钩子提速。Windows Node 全量 993 项：966 通过、25 跳过，Codex 回执等待和 Windows 维护锁两项失败，原断言串行复测 2/2 通过。远端代码、Python 测试及运行器与 v5.2.4 相同，复用 WSL Python 287 项通过记录。 Windows x64 离线包、公开市场 ZIP、双端隔离安装、六入口握手、原生冷热钩子与 AGY 运行时通过。WSL 回环验证三路复用、重连后的批等与隔离。真实桌面及 CentOS 7 待 #98 人工验收。
- [v5.2.6](https://github.com/ONEGAYI/ssh-mcp-server/releases/tag/v5.2.6) 已发布（修复 PR #143、#144，发布准备 #145）：双端目录范围提示、21 项工具错误与恢复动作、任务编号和启动拒绝状态一致性。Windows Node 全量 1,013 项：986 通过、25 跳过，ZCode 单条和批量命令预热 2 项失败，原断言串行复测 2/2 通过。WSL Python 全量 289 项：288 通过、1 项因文件系统复用 inode 跳过。 Windows x64 离线包、公开市场 ZIP、双端隔离安装、六入口握手、原生冷热钩子与 AGY 运行时通过。真实桌面对话与 CentOS 7 待 #98 人工验收。
- 保留边界：用户已人工验收通过（2026-09-14，覆盖 v2.0.0 全部功能）；审查记档项在 issues #23–#26 跟踪；远端 Windows 适配在 #4 跟踪；无 root 与旧 glibc 约束不变。
- 需求、术语和调查记录统一放在 `docs/design/`；已确认且难以逆转的架构决策放在 `docs/adr/`，按需创建。
- 未确认的建议必须标明待定；客户端支持、远端环境未经实测不得写成既成事实。
- **分发纪律**：对外分发一律使用 `scripts/package-offline.mjs` 生成的离线目录包（外层含 Node 与生产依赖，ZCode 插件内联 JS 依赖、不带 Node）。在线插件市场只使用该脚本从同一成品生成的原生 ZIP，离线验收和对应资产发布前不切换市场；不提供轻量分发包（package-dist 已于 2026-09-14 移除）。每次版本发布（`gh release create`）必须附带对应版本的离线包资产：先 `npm run build`，再打包输出到 `ssh-mcp-<版本>-offline` 目录并压缩为同名 zip 上传 Release（先例：v2.0.1、v2.1.0）；只发 CHANGELOG 不附包不算发布完成。版本号须在 `package.json`、`package-lock.json`、`.zcode-plugin/plugin.json`、`marketplace.json` 四处同步递增；完整发布流程与插件渠道说明见 `.agents/skills/release/SKILL.md`（维护者向）。
- **v5 本地集成检查**：V5-17 起默认生成两个本地市场，取代旧发布技能与 v4 验收清单中的 ZCode 双 MCP 检查。包根装 ZCode，`codex-market/` 装 Codex；各端隔离安装，核对一个 `ssh-mcp-workspace`、一个 setup 技能、本端钩子（ZCode 四个、Codex 三个），ZCode 另验扩展。实际 tools/list 为旧 20 项加 remote_setup，名称唯一、注解与约束齐全，完整数组各 ≤20,480 B。保留四个旧入口的独立握手与 sessionId 契约。Codex 插件清单从 package.json 生成，不另设版本源；核对两端清单、release.json 与握手版本。升级回退先排空、停写、备份；不得用旧快照覆盖新增任务。详见 `docs/design/usage.md` 离线交付。仅本地构建，不代表已发布或人工验收。
- 功能实施遵守测试先行。用户已授权创建个人 fork 并推送，变更通过 fork 内的 PR 审阅；未授权直接合并或向上游提交 PR。
- `AGENTS.md` 为通用规则入口；`CLAUDE.md` 仅导入并附加专属规则。

## 导航

- `docs/design/spec.md`：首版目标、用户故事、结构提案与范围。
- `docs/design/contracts.md`：文件读取/写入、任务状态、日志和完成恢复契约。
- `docs/design/implementation-plan.md`：分阶段实施、关键验证门槛及测试验收安排。
- `docs/design/progress.md`：当前实现进度、真实环境证据与未完成工作。
- `docs/design/usage.md`：工作区配置、Agent 使用、恢复边界与离线交付。
- `docs/design/CONTEXT.md`：用户已提供的背景、需求目标和领域术语。
- `docs/design/large-file-spec.md`：大文件读写、远端搜索、续传、状态清理与二次配置的扩展规格（票据 #6–#20 已实施，终验收尾见 #21）。
- `docs/design/large-file-tickets.md`：扩展实施票据、GitHub 链接、依赖和验收条件。
- `docs/design/discovery.md`：上游代码核实、候选方案与尚待回答的需求问题。
- `docs/design/interactive-assessment.md`：交互式功能复杂度、延期影响及首版扩展边界评估。
- `docs/design/binding-lifecycle-tickets.md`：按需指引（#29）与绑定移除（#28）的实施票据、依赖和验收条件。
- `docs/design/transfer-start-spec.md` / `transfer-start-tickets.md`：大文件快速启动、离线恢复、结果提示与后台驱动规格及实施票据。
- `docs/design/scoped-edit-spec.md`：已读范围全部替换、同会话不重叠并行编辑、10 分钟变更追踪与资源预算。
- `docs/design/short-read-token-spec.md`：14 字符读取凭据、原子防碰撞、旧 32 位凭据兼容及验收边界。
- `docs/design/setup-advanced-params.md`：setup 高级参数按需提供的独立设计方案，待评审，尚未实施。
- `docs/design/plugin-wake-service.md` / `plugin-wake-service-tickets.md` / `plugin-wake-service-acceptance.md`：ZCode 插件化共享等待服务规格（#62–#70 已在集成分支实现，待审查/真实环境验收/合入发布）、票据与集成状态快照、真实 ZCode Desktop 4.2.1 / CentOS 7 验收清单与本地回归记录。
- `docs/design/wake-single-flight.md`：ZCode 唯一主动唤醒、宿主操作追踪、全局 Prompt 摘要及被动恢复。
- `docs/design/v5-dual-plugin-spec.md` / `v5-dual-plugin-tickets.md`：v5.0.0 双宿主插件、共享 MCP 与原会话唤醒的目标规格和实施票据（#80–#98）；`docs/design/wake-lab/` 收录立项前的实验与反例，非成品验收。
- `docs/design/parallel-bash.md`：双端插件批量并行启动、独立任务恢复、批量等待与输出、只读注解和恢复索引契约；`src/core/batch-reply.ts` 处理批量首屏体积，回环验收见 `scripts/probes/v5-field.mjs --batch` 和 `--batch --channels`。
- `docs/design/lean-workflow-plan.md`：插件轻量回包、单次短观察和按绑定或单次切换的搜索忽略规则；`src/core/task-view.ts`、`src/core/payload-view.ts` 分别处理插件任务和文件、日志、传输视图。
- `GLOSSARY.md`：工作区、绑定、任务、完成事件、共享等待服务、唤醒账本与插件 hook 等领域术语。
- `docs/adr/`：已确认的远端兼容约束、ZCode 后台 Shell 回传（已被 ADR-0014 取代）、文件写保护范围，以及非交互任务断线恢复要求；`0014` 记录 ZCode 插件优先与共享等待服务决策（已实现，待验收）。
- `README.md`：本 fork 的中文入门、setup、日常使用与升级说明；每次离线打包放入包根目录。
- `README_EN.md`：保留的上游英文旧模式说明。
- `src/`：MCP 服务、工具、SSH 连接与配置实现。
- `src/config/inline-wait.ts`：Codex、ZCode 插件共用的用户级 `remote_bash` 首屏等待设置，默认 10 秒，见 `docs/design/usage.md`。
- `src/core/setup-server.ts`：通用 setup MCP，缺项询问与项目接入入口。
- `src/services/workspace-setup.ts`：MCP 与手工 CLI 共用的项目配置合并逻辑。
- `src/services/codex-integration.ts`：Codex 项目 MCP 与钩子合并、归属核对和移除规划。
- `src/services/agy-integration.ts`：AGY 项目工作区插件（`.agents/plugins/<storageName>/`）规划、对外短名兼容、冲突/symlink 防护、原子删除与移除统计。
- `src/services/session-context.ts`：可选的远端根规则与技能目录读取、宿主筛选和注入预算。
- `docs/design/session-start-context.md`：ZCode/Codex/AGY 会话注入、每绑定开关与验收边界。
- `docs/design/agy-adapter.md`：AGY 宿主适配、工作区插件隔离、`PreInvocation` 防刷屏与全局插件安装器设计。
- `src/cli/zcode-pretool.ts` / `src/cli/plugin-hook.ts` / `hooks/` / `extension/`：ZCode 轻量 PreToolUse 入口、Stop/UserPromptSubmit/SessionStart 与稳定包装器、扩展入口与唤醒引擎；`extension/index.js` 是跟踪包装入口，`build/extension/main.js` 由 setup 技能构建。
- `src/core/plugin-zcode.ts` / `src/core/codex-server.ts`：各端单注册入口，通过 `plugin-candidate.ts` 共用 setup 和工作区工具；`plugin-workspace-server.ts` 保留旧 ZCode 入口和工作区工具注册。旧 `--workspace` 供项目模式 Codex、AGY 和旧项目。
- `src/services/wait-service-*.ts`：共享等待服务协议/服务端/客户端/管理、任务观察、完成事件账本与投递状态机、传输托管；状态目录默认 `~/.ssh-mcp-agent/service/`。`src/cli/service-host.ts` 是服务宿主入口。
- `src/services/codex-identity.ts` / `windows-sid.ts` / `codex-migration.ts`：Codex 调用配对、Windows 进程 SID 查询、成功探测和旧项目逐绑定迁移。
- `src/services/warm-preflight.ts` / `plugin-preflight.ts`：ZCode 和 Codex 的 PreToolUse 分别走已绑定热服务握手或本地绑定选择和服务预启动；Codex 的身份配对保留在 `src/cli/codex-pretool.ts`。
- `hooks/launcher_windows.go` / `src/services/resident-hook.ts`：Windows x64 正式包的原生热钩子，复用现有 MCP 并保留 Node 冷回退；启动器还可向父进程提供其 Windows 创建时间。开发构建默认关闭，边界见 `docs/design/resident-hook.md`。
- `src/cli/codex-wake.ts`：本机用户逐绑定授权、查询和关闭实验提醒。
- `src/services/task-channel.ts` / `src/services/ssh-connection-manager.ts`：同一 SSH 连接按需复用最多四条任务通道，配合 `remote/agent.py` 的 `task_channel`；测量见 `docs/design/ssh-latency.md`。
- `src/services/local-state-index.ts`：任务摘要与完成事件的进程内只读索引、钩子跨进程任务筛选索引。按文件版本复用结果，限制并发读取。回归见 `test/wait-service-index.test.js`。
- `src/services/plugin-bindings.ts` / `src/services/workspace-setup.ts`：插件绑定发现与会话归属解析、ZCode/Codex/AGY 项目接入及 `migrate_zcode` 迁移预览/应用。
- `src/cli/transfer-worker.ts`：旧版独立本机传输驱动入口，仅兼容既有旧记录；当前任务与传输驱动由共享等待服务托管，不再由 MCP/CLI 派生，不是人工 CLI 入口。
- `src/services/transfer-driver.ts`：驱动、状态与维护共用的 IPC 执行权端点与存活判断。
- `src/services/windows-state-lock.ts`：按 Windows 目录身份划分的本机维护与账本进程锁。
- `src/services/transfer-state.ts`：传输 JSON 状态原子写入、Windows 有限重试及可恢复错误；规格见 `docs/design/windows-transfer-state.md`。
- `examples/`：标准 MCP 导入及 ZCode 原生配置的 setup 服务模板。
- `remote/`：Python 3.6 标准库执行器、持久任务、受保护文件操作与有界搜索。
- `test/` / `scripts/`：上游测试和构建脚本。
- `scripts/probes/`：ZCode 后台/恢复与 Linux 存活探针；可接正式工作区验证真实任务恢复，不是产品执行器。
- `scripts/probes/v5-latency.mjs`：本地终态文件时长读取、SSH 直连及双宿主冷暖与并发时延对照；用法见 `scripts/probes/README.md`。`src/services/performance-trace.ts` 仅在显式开启时向 stderr 写分段计时。
- `scripts/setup-workspace.mjs`：合并生成项目级接入配置（ZCode 只生成绑定/连接配置，Codex/AGY 保持原接入）及 `--zcode-migration` 旧 ZCode 条目预览/按 revision 清理；`--codex-migration` 预览、迁移或回退单个旧 Codex 绑定。
- `scripts/install-agy-plugin.mjs`：将自包含 AGY 全局插件（含生产依赖与 `build/`）安装到 `~/.gemini/config/plugins/ssh-mcp-server/`。
- `scripts/package-offline.mjs`：生成 ZCode 和 Codex 两个本地市场、便携 Node、独立入口、生产依赖及 SHA-256 清单；可另存同一插件的市场 ZIP 与候选清单。
- `scripts/build-zcode-plugin.mjs` / `scripts/build-codex-plugin.mjs`：通过 `scripts/build-plugin-runtime.mjs` 内联插件 JS 依赖，保留多入口与辅助文件；`src/services/ssh-libraries.cts` 保留 SSH 惰性加载。
- `offline/`、`scripts/zcode-offline.mjs`：外层离线包安装说明、Windows 双击入口与 ZCode CLI 本地安装/启动逻辑。
- `.agents/skills/release/`：维护者向的版本发布流程技能（版本同步、CHANGELOG、离线包与 Release 核对、插件渠道）。
- `plugin-skills/setup/`：两端配置技能（`SKILL.md` 用于 ZCode，`codex.md` 用于 Codex），`references/` 按需指导连接、工作区、策略、会话上下文、迁移及排障。`scripts/manage-connections.mjs` 管理本机连接库，`scripts/set-default-config.mjs` 只保存默认路径；`development.md` 只随源码提供。
- `images/`：上游说明文档图片。
