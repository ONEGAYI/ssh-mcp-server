# 一个插件 MCP 能同时提供 setup 和工作区工具

**结论**：ZCode 可沿用 `ssh-mcp-workspace`，在同一 server 上增加 `remote_setup`，从插件清单删除独立 setup 注册。保留原 `--setup`、`--workspace` CLI 供独立使用。双宿主不能直接共用现有 ZCode 入口：身份、项目选择和项目级安装策略均需先拆分。

## 实测

基线 v4.0.2，Windows、Node 24.20.0、ZCode 自带 CLI 自报 0.18.4。原断言见 [hypotheses.md](hypotheses.md)。注册、安装及缓存握手三项退出码均为 0。注册比较在同一测试进程内依次启动三个 server，只有缓存入口实际跨进程。

- **真实注册与调用**：探针 在源码副本抽出原注册块，原版两入口与合并入口均用 SDK 的 StdioServerTransport，底层换成内存流。工具数组 UTF-8 长度分别为 1 项 / 7,165 B、20 项 / 18,979 B、21 项 / 26,143 B；排序后逐项深比较完全相同。合并后超出原工作区测试 20 KiB 上限 5,663 B，这是仓库预算而非宿主限额。合并版同一个 server 交替完成 setup、发现、工作区调用；仅 RemoteAgentClient.call 用假响应，拦截 Socket.connect。
- **实际安装**：探针 在空用户目录验证、添加本地市场、安装和列举。仅有 `plugin:ssh-mcp-server:ssh-mcp-workspace`，启用、无诊断、1 项技能、3 个可运行 hook。只验证 CLI 注册，未启动桌面。
- **缓存入口**：探针 按安装缓存的 .mcp.json 直接用 Node 启动一次，真实 stdio 返回 `ssh-mcp-workspace 4.0.2`、21 工具、setup=needs_input、bindings=0、workspace=WORKSPACE_NOT_CONFIGURED。请求 2026-07-28 协商为 2025-11-25，不能据此证明 Codex 共享进程。缓存样本从实验目录上层解析依赖，非自包含发布物。

## 怎样保留 20 KiB 工具预算

**建议先保留总额**。按 [现有测试](../../../../test/plugin-workspace-mcp.test.js#L175) 对 `JSON.stringify(tools)` 计 UTF-8 字节，工作区数组不变时，扣去分隔逗号，单个 setup 对象最多占 `20,480 − 18,979 − 1 = 1,500 B`。原 setup 对象占 7,163 B，直接合并不达标。

另一个静态草案保留 20 个 setup 顶层参数，将嵌套说明移出声明，估算合计 20,190 B。这不是 SDK 实测。最终优先选择[保留嵌套约束的目录投影](../experiments.md#合并入口的实际开销)，实测 19,764 B；仍需用分别安装的成品验收。

## 最小反例和改动边界

1. 空目录缺参、list_connections、inspect 缺绑定、绑定发现和工作区拒绝均无项目写入、无 socket 或远端调用。引用已有假连接库配置 ZCode 后只有绑定 JSON，当前 server 立即发现；第二个绑定加入后缺选择返回 BINDING_REQUIRED，明确指定成功。
2. 缺两个会话 ID 返回 SESSION_ID_REQUIRED；元数据 A 配显式 B 返回 SESSION_SCOPE_MISMATCH。但只有 workspace_path、工具参数给出 sessionId=B 时，**假 file_read 收到了 B**。此外，元数据为项目 A 的 setup 能把绑定写入实验项目 B。并非真实远端越权证据。插件入口应从可信宿主上下文取身份和项目，缺失或矛盾拒绝，移除显式身份兜底；setup 校验规范化 localRoot 与当前项目一致，独立 CLI 保留原约定。
3. ZCode 发现过滤掉 Codex 专属绑定；双端绑定可见，但 configure 仍把双端绑定写入 .codex/config.toml 和 .codex/hooks.json。发现和运行时复核分别在 src/services/plugin-bindings.ts、src/core/plugin-workspace-server.ts 写死 zcode；项目注册见 src/services/workspace-setup.ts:619。按宿主注入发现、运行时、说明与投递策略；插件管理模式应跳过项目注册，不能把旧 CLI/AGY 路径一起禁用。旧 Codex 自有条目另做显式预览迁移，用户条目不动。
4. 旧项目里手工放入旧格式 ZCode MCP、UserPromptSubmit 和用户 MCP，migrate_zcode 预览和错误 revision 均不改文件；匹配 revision 恰移除自有 1 hook、1 MCP，用户 MCP、绑定保留。该动作不处理用户全局独立 setup 或 Codex 条目。升级前列出重复来源，用户确认后清理，不能靠新清单覆盖旧项目。
5. scripts/build-zcode-plugin.mjs 已复制 .mcp.json 并构建插件入口，scripts/package-offline.mjs:48 复用它。但 scripts/zcode-offline.mjs:46 同时要求两个名称，单注册必被拒。改为检查单一精确名称及工具并集，联动 test/plugin-workspace-mcp.test.js、test/zcode-offline-installer.test.js、发布技能和启动说明。握手说明也要合并，避免无绑定时仍宣称当前项目为远端。真实 esbuild 构建在 spawn 处 EPERM；替代用 TypeScript transpileModule，未做类型检查、成品打包、升级或独立依赖验证。

## 复核方法

在隔离目录中比较两份原始工具清单与合并清单，断言排序后定义逐项相等。再通过临时本地市场安装，检查仅有一个 MCP 注册，并对安装缓存的实际入口做 stdio 握手。最后移除对上层依赖目录的依赖，使用打包脚本生成的独立成品重验；最后这一步属于 [V5-16](../../v5-dual-plugin-tickets.md#v5-16)，本次未完成。
