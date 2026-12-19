# SSH MCP Server 离线包（Windows x64）

将整个目录保留在固定路径。ZCode 市场在包根，Codex 市场在 `codex-market`；按需安装，不要指向插件子目录。两端各注册一个 `ssh-mcp-workspace`（含 `remote_setup` 等 21 个工具）、一个 setup 技能和本宿主钩子。不要在缓存中安装依赖或编译。插件不含 Node，外层 `runtime/node.exe` 供安装器、桌面子进程和独立 CLI 共用。试用未发布构建时须隔离用户目录和状态，不能覆盖同版本正式包。

## ZCode

1. 确认已安装 ZCode，先保存工作、完全退出（含托盘）。双击 `ZCode-Offline.cmd`，核对路径、版本后输入 `y`，将为当前用户安装插件并启动 ZCode。无需管理员权限，不改永久 PATH。无系统 Node 时，以后也从这里启动。
2. 在项目里开新会话，请 Agent 使用 `setup` 技能选择或创建本机连接库、调用 `remote_setup` 绑定目录，再用 `remote_bindings` 核对。优先用 SSH agent。口令只能由用户在独立终端输入，会以明文存入私人 JSON，不能写进对话或离线包。自动唤醒需要用户同意 `sessions.write`。不要自动授予权限或重复手动添加 MCP。
3. 如果找不到桌面程序，在本目录用 PowerShell 指定路径。第一条只预览，第二条得到用户确认后才执行：

```powershell
$desktop = 'D:\Apps\ZCode\ZCode.exe'  # 改成实际路径
.\runtime\node.exe .\scripts\zcode-offline.mjs --desktop $desktop
.\runtime\node.exe .\scripts\zcode-offline.mjs --desktop $desktop --install --launch
```

升级前结束共用状态目录的任务与传输，退出宿主、MCP 和等待服务，保留旧包作为回退。将旧目录改名备份，新版完整解压到原路径，再运行入口。不要把两个版本混合解压。若提示同名市场来源不同、插件被禁用、缓存不符或版本更高，停止自动安装，请用户在 ZCode 的插件管理中核对并决定如何处理；不擅自卸载、覆盖或降级。

## Codex

在包根打开 PowerShell，用运行目标客户端的账户和同一个 `CODEX_HOME`。以下 PATH 只影响当前终端与子进程；无系统 Node 时每次都从此环境启动。先核对市场来源，已安装时不要重复添加。

```powershell
$bundle = (Get-Location).Path
$env:Path = (Join-Path $bundle 'runtime') + ';' + $env:Path
codex plugin marketplace add (Join-Path $bundle 'codex-market')
codex plugin add ssh-mcp-server@ssh-mcp-server
```

在目标项目启动 Codex，由用户审阅并信任插件 PreToolUse、SessionStart 和 UserPromptSubmit。用插件 `remote_bindings` 核对目录；遇到 `CODEX_HOOK_REQUIRED` 先查信任、用户目录及启用状态，再发起新调用。旧项目保留原接入，迁移需逐绑定预览和确认，勿改信任记录。主动通知默认关闭，须本人按 README 的实验限制在本机显式授权。

## 升级、卸载与回退

参考环境：ZCode Desktop 4.2.1.11467 随附 CLI 0.18.4，codex-cli 0.179.0-alpha.5.1。按 README 第 8 节操作。不得新旧写入者并行或用旧快照覆盖新增任务。卸载时只移除目标宿主的插件，保留另一端、连接库和任务状态。AGY 建议单独安装；若项目入口引用插件缓存或便携 Node，移动前先用稳定入口刷新并核对项目 MCP 和钩子。
