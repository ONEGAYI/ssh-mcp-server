# Codex 通知授权与恢复

`PreToolUse` 会在有效绑定的命令执行前尝试启动后台服务。`observing=true` 表示已接管，不等于授权。`wake=opted_in` 表示当时核对了授权；`passive` 或 `unconfirmed` 时按原线程恢复，不用 sleep 轮询。先用 `remote_setup` 的 `inspect` 查看选中绑定的 `codexWake`。通知默认关闭，与会话规则无关。只向用户说明下列步骤，不代为运行授权命令、输入确认码或修改钩子信任。

开启后，实验接口会向原线程排入一条用户角色消息，可能消耗模型额度，可能延迟到再次打开线程才执行。为核对通知是否处理完毕，等待服务会在本机读取原线程的回合摘要，可能接触同页其他消息正文，不保存、记录或外发正文。仅当消息 ID 唯一对应已完成回合时才允许下一批，异常即暂停，不改用 CLI 重投。通知不批准任何操作。关闭后停止新投递，已入队消息不能保证撤回。

用户在与 Codex 相同的本机账户和 `CODEX_HOME` 下，进入离线包根目录，按需在 PowerShell 执行一条命令。将占位符替换为 `inspect` 返回的 `profilePath` 和本人核实过的项目外 Codex 可执行文件路径：

```powershell
.\runtime\node.exe build/cli/codex-wake.js status  --profile "<绑定文件绝对路径>"
.\runtime\node.exe build/cli/codex-wake.js enable  --profile "<绑定文件绝对路径>" --cli "<可信 codex.exe 绝对路径>"
.\runtime\node.exe build/cli/codex-wake.js disable --profile "<绑定文件绝对路径>"
```

每个绑定单独确认。核对终端显示的服务器、用户、远端目录、Codex 家目录和 CLI 后再输入随机码；不符就取消。授权检查仅在隔离目录导出 CLI 协议定义，不会试发消息。切换机器、环境、重新创建或更新绑定文件、连接库或 CLI 后，先查状态，失效时需重新授权。缺少可信 CLI、线程身份不明或通知未到时，回原线程用 `remote_pending` 找回任务，核对 `remote_status` 和 `remote_output`，处理后再 `remote_ack`，不要重跑命令。
