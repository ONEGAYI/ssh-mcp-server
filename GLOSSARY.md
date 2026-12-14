# SSH MCP Server

把远端 Linux 工作区当作本地项目操作的本机 SSH 工具集；本术语表约定 ZCode 插件化共享等待服务中的领域用语。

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

**会话（Session）**：
ZCode 中用户对话的会话身份；任务、完成事件和唤醒都归属该会话，不由模型猜测或借用。
_Avoid_: 对话、聊天

**任务（Task）**：
远端命令的一次持久执行记录，以 `jobId` 标识；远端继续执行，不因本机等待退出或会话重启而取消。
_Avoid_: 作业、后台命令（后台命令仅指调用方式）

**完成事件（Completion Event）**：
任务到达终态后生成、等待投递给所属会话的事件，以稳定 `eventId` 标识并允许重复投递后去重。
_Avoid_: 通知、结果消息

**唤醒账本（Wake Ledger）**：
持久记录完成事件及其投递状态的账本；扩展不可用、会话不可达或服务退出后仍可补投。
_Avoid_: 通知队列、待办文件

**唤醒（Wake）**：
把完成事件作为新的会话输入投递给原会话，使其继续处理结果的动作；不改变任务终态。
_Avoid_: 回调、通知

**共享等待服务（Wait Service）**：
每用户一个的单例常驻本机进程，统一等待所有工作区、绑定和会话的任务，并维护完成事件与唤醒账本。
_Avoid_: 守护进程（泛称）、后台服务、daemon

**插件 hook**：
由 ZCode 插件包声明的全局 hook，随已启用插件生效，不需要工作区信任。
_Avoid_: 全局钩子（易与用户级配置 hook 混淆）

**工作区 hook**：
写在项目配置中的 hook；由工作区内容声明，需要工作区信任。本方案的 ZCode 路径不再使用工作区 hook。
_Avoid_: 项目钩子、setup hook

**意图（Intent）**：
调用 `remote_bash` 时描述本次命令目的的人可读短文本，是该工具的第一个入参。
_Avoid_: 标题、备注、description（与内置 Bash 的 description 字段区分）
