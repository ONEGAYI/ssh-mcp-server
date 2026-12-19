# Windows 双宿主插件离线候选

仅在隔离测试用户和空项目中安装。候选与已发布插件可能同名同版本，不能覆盖日常环境。这里的安装步骤取代 README 中旧版双 MCP 入口；本包不带旧版双击安装器。

按需选择一端或两端。先把整个目录搬到固定位置，再从该目录打开 PowerShell。插件已预构建，不在缓存安装依赖；以下 PATH 只影响当前终端和它启动的宿主。没有系统 Node 时，每次都从这个环境启动宿主。

```powershell
$bundle = (Get-Location).Path
$env:Path = (Join-Path $bundle 'runtime') + ';' + $env:Path
node .\build\index.js --version
```

## ZCode

测试版本：ZCode Desktop 4.2.1.11467 附带的 CLI 0.18.4。退出桌面端和托盘进程，将示例路径换成实际安装路径，确认后执行：

```powershell
$cli = 'D:/Apps/ZCode/resources/glm/zcode.cjs'
node $cli plugins validate .\plugins\ssh-mcp-server --json
node $cli plugins marketplace add $bundle --scope user
node $cli plugins install ssh-mcp-server@ssh-mcp-server --scope user
node $cli plugins list --json
```

核对一个 `ssh-mcp-workspace`、一个 setup 技能及 Stop、UserPromptSubmit、SessionStart。只在信任插件且需要自动通知时由用户审阅并允许扩展的 `sessions.write`。

## Codex

测试版本：codex-cli 0.179.0-alpha.5.1。确认当前 Codex 用户目录为独立测试环境后执行：

```powershell
codex plugin marketplace add (Join-Path $bundle 'codex-market')
codex plugin add ssh-mcp-server@ssh-mcp-server
codex
```

重新打开目标项目，核对一个 `ssh-mcp-workspace` 和一个 setup 技能。在钩子管理中核对插件来源和命令，用户审阅后才能信任 PreToolUse 等插件钩子。出现 `CODEX_HOOK_REQUIRED` 时核对信任状态、Codex 用户目录及插件是否启用，然后发起新调用；不要手改信任记录。

## 排障与卸载

找不到市场时，ZCode 指向包根，Codex 指向 `codex-market`，都不要指向插件子目录。无法启动时，检查 `Get-Command node` 是否指向随包运行时。发现旧的 setup MCP、同名市场或版本不符，先停止安装并核对来源，不要自行覆盖、重复注册或迁移项目。

AGY 建议用独立的 `scripts/install-agy-plugin.mjs` 安装并从 AGY 配置。通过候选插件显式添加 AGY 时，生成的项目入口引用该插件缓存和当前 Node。移除缓存或移动运行时前，先用稳定的独立入口重新登记并核对该项目 MCP 和恢复钩子。

结束相关任务和传输、退出宿主与共享服务后，在对应宿主的插件管理中只卸载该端的 `ssh-mcp-server@ssh-mcp-server`。保留另一端、独立 AGY、离线目录、连接库和任务状态。
