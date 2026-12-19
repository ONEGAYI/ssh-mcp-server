# Codex Desktop 能否在 SSH 完成时唤醒原线程

**结论**（2026-12-19）：推荐等待服务调用外部 CLI `codex queue --thread <UUID> --message <TEXT>`。默认 stdio 的原线程已实测自动消费；这条路不要求插件直接连接桌面服务器。随后原生桌面实验及用户目视确认均通过，见[主实验记录](../experiments.md)。未找到只靠插件内部 Hook/MCP 完成同一动作的公开契约。核对版本：桌面包 `26.1215.4371.0` 内的 `codex-cli 0.179.0-alpha.5.1`。

## 验证前断言（保留原文）

1. H1：Windows 桌面端公开提供接入指定共享 App Server 的参数或设置，或默认发布本机可供第二个客户端附着的共享端点。只找到独立 CLI 或另起服务的选项不算。
2. H2：普通第三方插件、Hook 或 MCP 服务至少有一种公开入口，可在桌面空闲时按完成事件向指定原线程提交新一轮。只在下一次输入时注入上下文、定时检查或显示通知不算。
3. H3：即使 H1、H2 不成立，官方仍有可单独控制的本地 App Server 传输与按线程发起新轮的协议；它不能单凭线程 ID 证明原窗口可见。

## 证据与判定

- **H1 未证实**。[App Server](https://learn.chatgpt.com/docs/app-server) 和本机帮助把 `--remote` 定义为 TUI 选项；`codex app` 接受工作区路径，未列出服务器地址。[桌面设置](https://learn.chatgpt.com/docs/reference/settings)和[远程连接](https://learn.chatgpt.com/docs/remote-connections)列出设备配对、经 SSH 启动远端服务器，未给出把本机窗口绑定到指定监听器的办法。`app-server proxy` 是把 stdio 转到**已有**控制套接字，不会给既有 stdio 进程增开监听。[daemon 说明](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/README.md)明确 Windows 自动附着受规范化套接字地址 108 字节（含终止符）限制，TUI 可回退内嵌服务器。daemon 在线不证明桌面已附着。
- **H2 未证实**。[手动安装的插件](https://developers.openai.com/plugins/build/plugins)可携带[生命周期 Hook](https://learn.chatgpt.com/docs/hooks)；本机 `HooksListResponse` 列出 14 个事件，没有通用外部完成事件。实验协议中 `mcpServer/event/stream/start` 是 **App Server 客户端请求**，需指定线程、服务器及订阅；返回流通知没有自动开轮契约。[MCP Events](https://developers.openai.com/plugins/build/mcp-events)要求符合条件的云端对话或 dot、HTTP 订阅和 webhook，不能外推到本机 stdio。[定时任务](https://learn.chatgpt.com/docs/automations?surface=app)可轮询；[深链接](https://learn.chatgpt.com/docs/reference/commands)可打开指定会话，都不等价于按完成事件向原线程提交。
- **H3 在协议层成立**。默认 `stdio://`；另可指定 Unix 套接字或实验性 WebSocket。[协议](https://learn.chatgpt.com/docs/app-server)和普通 schema 均有 `thread/resume`、`turn/start`，后者必填 `threadId`、`input`，另有可选 `toolOutput`。这要求能作为客户端连接到目标服务器。

### 为什么不能以排队成功验收

[codex queue](https://learn.chatgpt.com/docs/developer-commands) 只收文本。[公开源码](https://github.com/openai/codex/blob/main/codex-rs/tui/src/session_queue_commands.rs)先发 `thread/queue/add`。加 `--resume` 时，`resume_if_unloaded` 拒绝内嵌服务器；在本地 daemon 或 `--remote` 指定的服务器上先读线程状态，只有 `NotLoaded` 才发 `thread/resume`，已加载（含空闲）则直接返回。这个分支不显式调用 `turn/start` 或 `thread/queue/start`，恢复失败也只警告、仍可退出 0。本机实验 schema 中 `thread/queue/add` 返回 `queuedSubmission`，`thread/queue/start` 才返回 `turn`。已加载线程能自动消费，不代表已卸载线程一定能冷启动。

## 复核与放行条件

在隔离的 Codex 家目录中，分别用 `codex app-server generate-json-schema` 的默认模式和 `--experimental` 导出协议，对照 ClientRequest、ServerNotification 和 v2 参数定义。该版本仅在实验模式中列出队列操作和 MCP 事件流启停请求，普通版已列出相关通知。产品应优先使用公开 CLI，不依赖内部 RPC。

GitHub 源码链接指向公开 main，未核实与该 alpha 为同一提交。[实验范围](../contract.md)中的已加载对话已通过单批桌面实测。未加载时只验证了隔离环境的延迟消费，不能从入队成功推断恢复成功，更不能清除待确认任务。
