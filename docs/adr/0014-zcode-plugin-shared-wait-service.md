---
status: accepted
---

# ZCode 插件优先的共享等待服务与完成唤醒

ZCode 侧把远端命令的等待与唤醒从“工作区恢复 hook + 原生后台 Shell 挂 `ssh-mcp-job`”改为“插件全局 MCP + 插件 hook + 扩展唤醒 + 每用户单例共享等待服务”，并停止向项目 `.zcode/config.json` 写入工作区 hook 与工作区 MCP 条目。原因：工作区 hook 需要项目配置与信任、修改不热更新，而 ZCode 插件可全局提供 MCP/hook/扩展，MCP 工具调用已携带 `_meta` 会话身份，共享服务也能避免每任务派生等待进程带来的孤儿与版本错乱。

## 影响与边界

- 新增插件全局工作区 MCP 工具 `remote_bash`：第一入参 `intent`、第二入参 `command`，会话默认由 `_meta.session_id` 推断；登记并启动任务后立即返回 `jobId`，不阻塞主回合，完成由共享服务等待、扩展以有界摘要唤醒。短观察复用现有 `remote_wait`（上限 10 秒）。
- 共享等待服务为每用户全局单例，按需由插件 `Stop`/`UserPromptSubmit` hook 或 CLI `service ensure` 以脱离方式拉起；负责所有绑定/会话的任务等待、完成事件账本、有界重试和空闲 5 分钟退出；协议版本协商，空闲可切换、忙时排空。管理由 CLI `ssh-mcp-job service status|list|stop|reap` 提供，MCP 仅暴露只读 `remote_service`。
- 工作区只保留绑定配置（`.ssh-mcp-workspace*.json`）；新 setup 为 ZCode 只生成绑定配置，检测到旧 setup 生成的 hook/MCP 条目时预览并按归属标记清理，Codex/AGY 条目保持不动。Codex/AGY 不运行 ZCode 扩展，现有 setup/hook 路径不变；`ssh-mcp-job` 等待类命令统一改为共享服务客户端。
- 保留插件级 hook（`Stop` 确保服务运行、`UserPromptSubmit` 恢复提示、`SessionStart` 可选），但插件 hook 在 resident session 中仍冻结于创建时 catalog，因此 hook 只做薄入口；热更新依赖插件 MCP/Skill 配置跟随、扩展重载及服务版本排空。

## 被替代的选择

- 每个任务派生一个脱离等待器：进程数量、孤儿识别和版本一致性都难以保证，且 Windows 下脱离进程存活仍需实测；只保留共享服务单一路径，不保留首版降级。
- 扩展进程托管服务或由 MCP 进程派生：MCP 进程在 Windows 上被 Job Object 整树回收，会话去激活会连坐；扩展崩溃/重载会影响等待，且 Codex/AGY 没有扩展进程。
- 回环 HTTP 服务或引入 suian 网关：前者增加本机 TCP 端口面，后者给对外分发的插件增加可选生态依赖；首版采用命名管道/UDS + 每用户令牌和扩展 `sessions.sendToSession` 单后端，保留后端接口。

## 状态

本 ADR 替代 [ADR-0002](0002-zcode-background-shell.md) 对 ZCode 插件路径的决策；ADR-0004 的持久任务、ADR-0005 的恢复边界继续有效。实施状态与验收见 `docs/design/plugin-wake-service.md`。
