---
name: release
description: 准备并发布 ssh-mcp-server 仓库的新版本：版本号同步、CHANGELOG、离线包打包与 gh release 资产上传。在准备发布版本、编写 Release notes 或核对发布完整性时使用。
---

# ssh-mcp-server 版本发布

离线包是完整交付物；ZCode 原生市场 ZIP 只能从同一构建提取，不能取代离线包。发布以 `gh release create` 附带离线 zip 为完成标志，只发 CHANGELOG 不附包不算发布完成。

## 前置条件

- 本版变更已全部合入 main（仓库变更一律走 fork 内 PR）
- Node 回归（`npm test`）与 WSL Python 回归（`npm run test:py`）结果来自本版最终代码，如实记录通过、跳过与待验收项

## 版本号同步（四处）

版本号必须一致，缺一处即发布不完整：

1. `package.json` 的 `version`
2. `package-lock.json` 根与 `packages[""]` 两处 `version`（bump `package.json` 后在仓库根执行 `npm install --package-lock-only` 同步）
3. `.zcode-plugin/plugin.json` 的 `version`（ZCode 插件清单，安装缓存按它分版本目录）
4. `marketplace.json` 插件条目的 `version`

同时在 `AGENTS.md` 当前工作范围补记本版条目：交付内容、回归结果、待人工验收项；不写未实测的结论。

## CHANGELOG.md

根级 `CHANGELOG.md` 顶部插入本版条目，沿用既有格式：`## [版本] - 日期`、一段摘要、按"Bug 修复 / 新功能 / 其他改进"分节、变更附 PR 链接；有升级注意（如需重启共用绑定的 MCP 进程）与验证状态时，以引用块补在条目末。

## 构建与离线包

1. 在干净的 Windows x64 工作树安装锁定依赖（`npm ci`）。正式包需本机 Go 工具链；只在打包子进程设置 `$env:SSH_MCP_NATIVE_HOOK='1'`，运行 `npm.cmd run package:offline -- --output <仓库外目录>/ssh-mcp-<版本>-offline --market-output <仓库外目录>/zcode-<版本>`。两个目标目录须独立且不存在。脚本先编译独立入口，再生成预构建插件、原生 ZIP 和两套市场清单。
2. 确认两端的 `PreToolUse` 均指向 `build/cli/hook-windows.exe`，保留原 Node 入口及 Go 许可。用包内启动器验证冷回退和热复用。压缩离线目录为同名 zip，完整解压，保留点文件。用包内 `runtime/node.exe` 检查原版、setup 和工作区 MCP 版本及工具列表。
3. 在独立的 Windows 用户环境用外层启动器实测本地市场添加、安装、重复启动、各端一个 MCP、一个 setup 技能；核对 ZCode 四个钩子（PreToolUse、Stop、UserPromptSubmit、SessionStart）及扩展，Codex 三个钩子（无 Stop）。确认不依赖 npm、Git 或系统 Node。按验收清单另记桌面授权和唤醒结果。
4. 检查市场 ZIP 根直接含 `.zcode-plugin/plugin.json`，文件与本地 `plugins/ssh-mcp-server/` 相同，且不含 Node 或 node_modules。核对候选清单 URL、版本和 SHA-256；不可对市场 ZIP 二次压缩。

## 发布

```bash
gh release create v<版本> --repo ONEGAYI/ssh-mcp-server --target <已核验的合入提交> --title "v<版本>：<主题>" --notes-file <notes 路径> <离线包路径> <原生插件 ZIP 路径>
```

离线包与 `ssh-mcp-server-<版本>.zip` 必须来自同一构建。发布后核对标签目标、资产名、大小和上传状态。发布记录（Release 链接）按先例以 chore 提交通过 PR 合入（先例：PR #47）。

## 插件渠道说明

自 v4.0.0 起，仓库 Git 市场直接引用预构建 ZIP。先验收离线成品并发布同版原生 ZIP；从候选清单的公开 URL 下载核对 SHA-256，用隔离的 ZCode CLI 用户目录验证安装后，再通过 PR 将生成的 `marketplace.json` 与发布记录一同合入。不要手写摘要、引用尚未发布的 URL 或将本地目录源提交为在线入口。

预构建渠道更新后只需重启宿主并在新会话核对 setup，无需在安装缓存中构建。无系统 Node 的离线用户继续用固定路径的 `ZCode-Offline.cmd` 启动。

## 边界

- 不提供轻量分发包；不发布 npm；不向上游提 PR
- `MANIFEST.json` 的 SHA-256 清单由打包脚本生成，不手改
- 发布准备提交只含版本、CHANGELOG、AGENTS.md 记录与清单同步，不夹带功能代码
