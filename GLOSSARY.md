# SSH MCP Server

本术语表约定 ZCode、Codex 插件及共享等待服务的领域用语。

## Language

**工作区（Workspace）**：
承载一个或多个 SSH 绑定的本地项目目录。
_Avoid_: 项目根、远端工作区（会被误读为远端目录）

**绑定（Binding）**：
一个工作区访问某台 SSH 服务器某个目录的配置与身份单位；同一工作区可有多个命名绑定。
_Avoid_: 连接、profile、workspace

**绑定配置（Binding Profile）**：
工作区内声明绑定的文件；未命名绑定为 `.ssh-mcp-workspace.json`，命名绑定为 `.ssh-mcp-workspace.<名称>.json`。
_Avoid_: workspace 配置、remote 配置

**插件工作区 MCP**：
ZCode 和 Codex 各注册一个 `ssh-mcp-workspace`，包含 `remote_setup` 与 20 个日常工具。Codex 可在同一连接池内跨项目共享进程；两端不共用 stdio 连接。

**Codex 接入模式**：
绑定的 `codexIntegration` 为 `plugin` 时由插件发现；为 `project` 或旧 Codex 绑定省略该字段时沿用项目注册。切换走逐绑定迁移或回退。

**会话 Session**：
由宿主类型、本机宿主环境和原对话共同确定；任务、完成事件和唤醒还须核对工作区与绑定。插件不接受模型传入的 `sessionId`。
_Avoid_: 对话、聊天

**任务（Task）**：
远端命令的一次持久执行记录，以 `jobId` 标识；远端继续执行，不因本机等待退出或会话重启而取消。
_Avoid_: 作业、后台命令（后台命令仅指调用方式）

**完成事件（Completion Event）**：
任务到达终态后生成、等待投递给所属会话的事件，以稳定 `eventId` 标识并允许重复投递后去重。
_Avoid_: 通知、结果消息

**唤醒账本（Wake Ledger）**：
持久记录完成事件和投递状态。主动投递不可用或结果不明时，仍可在原会话恢复待办。
_Avoid_: 通知队列、待办文件

**唤醒（Wake）**：
请原会话处理积攒结果的短提示。ZCode 扩展只在空闲时发送；Codex 仅经用户本机逐绑定授权后实验性排队，默认关闭。任务摘要由插件 `UserPromptSubmit` 钩子提供。

**在途通知**：
已认领但尚未证实结束的宿主输入。排队、执行、等待审批以及结果不明均阻止同会话再次主动唤醒。

**已覆盖**：
任务已随 Prompt 展示或计入剩余数量，或属于一次已接受的唤醒快照。无需另发提醒，仍须处理并确认结果。

**已消费**：
宿主提供对应唤醒操作的结束证据。Codex 只在客户端消息 ID 唯一匹配原线程已完成回合时允许下一批。任务结果另用 `remote_ack` 确认，不能据此推断提醒已消费。

**共享等待服务（Wait Service）**：
同一用户、同一状态根按需启动的单例本机进程，统一观察命令、托管传输、维护完成事件和唤醒账本。默认空闲 5 分钟退出。
_Avoid_: 守护进程（泛称）、后台服务、daemon

**插件 hook**：
插件包声明的本宿主钩子。两端均有 SessionStart 和 UserPromptSubmit，ZCode 另有 Stop，Codex 另有 PreToolUse。Codex 插件钩子由用户审阅和信任。
_Avoid_: 全局钩子（易与用户级配置 hook 混淆）

**工作区 hook**：
写在项目配置中的 hook；由工作区内容声明，需要工作区信任。本方案的 ZCode 路径不再使用工作区 hook。
_Avoid_: 项目钩子、setup hook

**意图（Intent）**：
调用 `remote_bash` 时描述本次命令目的的人可读短文本，是该工具的第一个入参。
_Avoid_: 标题、备注、description（与内置 Bash 的 description 字段区分）
