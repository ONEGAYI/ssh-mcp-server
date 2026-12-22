# 迁移旧项目与升级插件

## Codex：逐绑定切换或撤销

1. 安装不改项目。旧 Codex 绑定缺少 `codexIntegration` 时按 `project` 处理，插件不接管。先在目标项目调用插件 `remote_setup({"action":"migrate_codex","bindingName":"lab"})`（无名绑定省略 bindingName）。核对移除、保留、冲突、模式变化、备份与恢复说明；全局手工注册由用户核对排重。
2. 停止旧项目写入者，先处理无法接续的任务和传输。由用户审阅插件钩子，在同一用户、同一 `CODEX_HOME`、同一项目成功调用 Codex 插件的 `remote_bindings`。保留插件进程，用户明确同意后在两分钟内给原请求增加 `"migration":"apply"` 和本次预览的 `revision`。过期重新探测；配置变化重新预览确认。
3. 重开项目核对插件绑定，按原编号查任务与传输。撤销或中断恢复时，在同一环境重新预览选中绑定，确认后用 `"migration":"rollback"` 和当前预览的 `revision`。若有后续编辑或未确认工作阻止恢复，保留备份，按提示人工比对或先处理结果；不要删除状态、重跑命令或强制覆盖。

同版离线包根目录的 CLI 预览：`node scripts/setup-workspace.mjs --codex-migration --local-root "<项目绝对路径>" [--binding-name lab]`。确认后追加 `--apply --revision <本次值>` 或 `--rollback --revision <当前值>`；应用同样需上述插件探测。

## ZCode：去掉重复的项目级接入

先确认插件已启用，`remote_setup`、`remote_bindings` 和四个插件钩子（含 `PreToolUse`、`Stop`）均可用，且 `remote_bindings` 能发现目标。项目仍依赖旧接入时，不要先删配置。旧版 setup 写入的 `ssh-workspace-*` 服务或 `recovery.js`、`session-start.js` 钩子可能重复执行。

1. 调 `remote_setup({"action":"migrate_zcode","localRoot":"D:/RemoteWork/chip"})`。不带 revision 只预览项目 `.zcode/config.json`，不写文件、不连 SSH。
2. 分别说明 `wouldRemove`、`conflicts`、`kept`。没有可移除项就结束；不要根据同名前缀自行判定归属。
3. 用户确认清理后，用同一 `action` 和 `localRoot` 加本次**迁移预览**的 `revision` 再调用。若冲突，重新预览并核对变化。不要拿绑定 inspect 的 revision 代替。
4. 核对 `removed`，重新预览并新开会话验证。保留空节点、外来或冲突条目、绑定、SSH 配置、任务与传输状态、Codex 和 AGY 文件。这个动作不解绑。

没有 MCP 时的手工预览：`node "<离线包根>/scripts/setup-workspace.mjs" --zcode-migration --local-root "<项目绝对路径>"`。确认后加 `--revision <本次值>` 即执行，`--apply` 可选，勿把带 revision 的命令当预览。

## 刷新 AGY 工作区注册

已有 AGY 绑定升级到 v4 时，先 `inspect`，再用 `update` 传回同一目标、当前 revision 和原有完整 clients。只刷新接入，不变更身份。重开项目，核对恢复提示的服务名。超过 17 字符的旧插件名会缩为 `ssh-` 加 13 位短标识，MCP 仍以 `_workspace` 结尾；提醒用户同步自定义工具引用。目录与钩子命名空间不改，不手动搬目录。

## 升级

先检查共用状态的任务和传输，保留编号、绑定配置和本机/远端状态。不要强停忙碌服务。`SERVICE_VERSION_BUSY` 表示旧服务正在排空，等待其退出后再重试。退出宿主（含托盘）、旧 MCP 和 CLI 后再切换版本。

备份原包、配置和状态，将新包完整解压到原路径。ZCode 从包根 `ZCode-Offline.cmd` 启动，Codex 从 `codex-market` 更新。遇到同名不同来源、禁用、版本更高或同版本缓存不符，让用户在插件管理页核对，不手改缓存或擅自卸载。重开会话检查插件版本、工具和钩子；回原会话接续原编号，不重复启动任务。降级须全套匹配；有新增任务、状态变化或兼容性不明时，停止降级，保留新状态与新版入口，禁止用旧快照覆盖。
