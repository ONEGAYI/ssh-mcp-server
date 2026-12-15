# SSH MCP Server 离线包（Windows x64）

本目录是本地市场，保留在固定路径。不要把 `plugins/ssh-mcp-server` 当作市场，不要在缓存中安装依赖或编译。插件不含 Node，外层 `runtime/node.exe` 供安装器、桌面子进程和独立 CLI 共用。

1. 确认已安装 ZCode，先保存工作、完全退出（含托盘）。双击 `ZCode-Offline.cmd`，核对路径、版本后输入 `y`，将为当前用户安装插件并启动 ZCode。无需管理员权限，不改永久 PATH。无系统 Node 时，以后也从这里启动。
2. 在项目里开新会话，请 Agent 使用 `setup` 技能选择或创建本机连接库、调用 `remote_setup` 绑定目录，再用 `remote_bindings` 核对。优先用 SSH agent。口令只能由用户在独立终端输入，会以明文存入私人 JSON，不能写进对话或离线包。自动唤醒需要用户同意 `sessions.write`。不要自动授予权限或重复手动添加 MCP。
3. 如果找不到桌面程序，在本目录用 PowerShell 指定路径。第一条只预览，第二条得到用户确认后才执行：

```powershell
$desktop = 'D:\Apps\ZCode\ZCode.exe'  # 改成实际路径
.\runtime\node.exe .\scripts\zcode-offline.mjs --desktop $desktop
.\runtime\node.exe .\scripts\zcode-offline.mjs --desktop $desktop --install --launch
```

升级前结束共用状态目录的任务与传输，退出宿主、MCP 和等待服务，保留旧包作为回退。将旧目录改名备份，新版完整解压到原路径，再运行入口。不要把两个版本混合解压。若提示同名市场来源不同、插件被禁用、缓存不符或版本更高，停止自动安装，请用户在 ZCode 的插件管理中核对并决定如何处理；不擅自卸载、覆盖或降级。

只需要 CLI、Codex 或 AGY 时见 README.md，不必安装 ZCode 插件。
