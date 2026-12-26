# 按失败阶段诊断

先记下用户从哪一目录、以哪种方式启动（离线入口、市场或开发树），核对真正加载的插件缓存路径和版本。只报告脱敏的错误码、阶段及下一步；不要索要整份配置、token、日志或凭据。

## 工具没出现

1. 插件根是本技能目录向上两级。预构建版的 `release.json` 中 `pluginVersion` 应匹配 `.zcode-plugin/plugin.json`。检查 `.mcp.json`、`hooks/hooks.json`、`extension/index.js`，以及 `build/` 内的 `index.js`、`core/plugin-workspace-server.js`、`cli/plugin-hook.js`、`cli/service-host.js`、`extension/main.js`、`remote/agent.py`。缺文件从原市场重装，不在缓存编译。仅当确属源码树（无 release.json 且含 src/ 和 scripts/build.js）才读技能目录下的 `development.md`。
2. 确认 ZCode 已启用插件、一个 setup 技能和四个可运行钩子（更新后新开会话）。合并版的 `ssh-mcp-workspace` 同时提供 `remote_setup` 和 `remote_bindings`；旧版另有 `ssh-mcp-setup`。仅有 `remote_setup` 可能是旧手工 MCP。不要再向项目写入重复服务或钩子。
3. 若进程找不到 `node`，完全退出含托盘的 ZCode，用外层离线包的 `ZCode-Offline.cmd` 打开，让新进程继承便携 Node。不要修改系统 PATH。离线包根运行 `.\runtime\node.exe .\scripts\zcode-offline.mjs` 可检查安装，默认不执行安装。
4. 新会话用 `remote_bindings` 做本地核对。需要授权时由用户决定；`sessions.write` 用于唤醒，不是创建绑定的前提。

## 工具可用但项目接不通

| 现象 | 排查顺序 |
|---|---|
| WORKSPACE_MISMATCH、CODEX_WORKSPACE_CONFLICT | 先回本机原项目根，用 `remote_bindings` 核对。已确认根的会话可在普通子目录继续；检查途中有无独立绑定、`.git` 或指向外部的链接。换项目或原根已被替换时再开新会话。不要重建绑定或改用 SSH 命令绕过 |
| WORKSPACE_NOT_CONFIGURED | 核对返回的 workspaceRoot 是否为用户选定项目；没有 profile 才新建 |
| BINDING_REQUIRED、BINDING_NOT_FOUND、BINDING_AMBIGUOUS | 重新列绑定，明确传唯一的 bindingName 或 workspaceId 作为工作区工具的 binding |
| BINDING_CONFIG_INVALID、SETUP_INVALID_SSH_CONFIG | 先 inspect 核对连接库路径，再 list_connections 核对名称。需要修正库时按连接指引处理，不猜测替代目标 |
| SETUP_INVALID_CONFIG | 检查默认路径记录与绑定是否混淆。用默认脚本的 --show，损坏时让用户在本机备份修复，不覆盖未知文件 |
| SETUP_CONFLICT、SETUP_IDENTITY_LOCKED | 重新 inspect 比较差异；目标或远端目录变化应新建绑定 |
| SSH 超时、认证失败 | 经同意只验证选定绑定。核对目标网络可达性、端口、用户、agent 是否可用、私钥文件路径和本机认证方式，勿盲试其他身份 |
| SSH 可用但远端初始化失败 | 检查 SSH exec、Bash、Python 3.6+ 绝对路径、工程目录存在性及持久状态目录写权限。不要默认使用 root 或联网下载 |

`remote_setup` 和 `remote_bindings` 不连 SSH。取得同意后用 `remote_workspace` 实测；修复后只复查失败阶段，不把本地列出连接当成已登录。

## 任务完成后没有唤醒

- `UserPromptSubmit` 在原会话恢复绑定与待处理事项，不连 SSH。先查 `remote_pending`、`remote_service` 的 `status` 和 `list`（后者按绑定与会话过滤），保留原 jobId。不要猜 sessionId 或重跑命令。
- `PreToolUse` 在本插件 `remote_bash` 前启动共享服务，`Stop` 和 `UserPromptSubmit` 有工作时补接。`observing=true` 是已接管；`if_granted_idle` 仍要求扩展授权和会话空闲。不要因启动前服务未运行就用 sleep 轮询。空闲约 5 分钟退出属正常。需要本机详情可用 `node "<插件根>/build/cli/job.js" service status` 或 `service list`。状态位于 `~/.ssh-mcp-agent/service/`，不展示 token。启动、停止、回收是 CLI 写操作，不在诊断中自动执行。
- 会话忙或等待审批时只积攒。全局 `UserPromptSubmit` 去重后最多注入 10 条，剩余按绑定查询。查 `service list` 看 `delivery`：`coveredAt` 代表无需另发，`wakePending` 表示未证实宿主操作结束，`wakeResult` 为操作终态。只有 `confirmed` 表示任务已确认。操作不明时不会靠超时再发，下一次输入仍可恢复。
- 核对扩展激活和用户授权。命令完成事件有约 2 秒合并窗；未授权或冷会话未拉起时从原会话恢复。上传和下载不产生这种唤醒，用 `remote_transfer_pending`、对应工具的 `status` 或 `resume` 按原 transferId 跟进，处理结果后才确认。
