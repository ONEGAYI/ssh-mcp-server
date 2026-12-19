# 绑定项目与管理多个目标

## 新建

`remote_setup` 的 `configure` 可能直接写入。只在用户要求接入时提交完整参数。缺项时根据返回的问题继续询问，不能从本机 cwd、用户名或 SSH 目录猜测。示例为一个**命名绑定**：

```json
{
  "action": "configure",
  "bindingName": "lab",
  "sshConfigFile": "D:/Private/ssh-config.json",
  "connectionName": "eda",
  "remoteRoot": "/work/chip",
  "remoteStateDir": "/home/dev/.local/state/ssh-mcp-agent"
}
```

- 合并插件使用当前可信项目，省略 `localRoot`。旧独立 setup 须为每次调用补上已确认的本机项目绝对路径。`remoteRoot` 是已有 Linux 工程的绝对路径，默认作为命令工作目录和受保护文件操作边界。`remoteStateDir` 是用户确认可写、持久的 Linux 绝对路径，不得为 `/`；保存辅助文件和任务状态，不要用会清空的临时目录。
- 选库时 `connectionName` 指服务器；已保存默认库可省略 `sshConfigFile`。不用库则替换这两个字段为 `host`、`username`、可选 `port`（默认 22）以及 `privateKey`（本机私钥绝对路径）或 `sshAgent`（管道、套接字或 pageant）。勿把两种方式混用。密码或加密密钥按连接指引处理。
- 单目标可省略 `bindingName`，写入 `.ssh-mcp-workspace.json`；新增目标用新名称（1–64 位，小写字母或数字开头，可含短横线），写入 `.ssh-mcp-workspace.<名称>.json`。不使用库时另生成对应的 `.ssh-mcp-connection*.json`。不要把这些本机文件提交到仓库。
- 合并插件新建默认仅当前宿主。用户要双端共享时传 `"clients":["codex","zcode"]`。两端都通过插件提供 MCP 和钩子，不新增项目 `.codex` 或 `.zcode` 注册。Codex 钩子由用户审阅。显式启用 `agy` 仍会生成对应项目插件。
- 旧独立入口默认仅 ZCode，新增 Codex 使用项目模式。检查时 `codexIntegration` 为 `plugin` 才由 Codex 插件发现；旧记录缺该字段按 `project` 处理。切换模式需迁移或回退，不能直接改字段或先禁用再添加。

## 选中、调整或解绑

1. `remote_bindings({})` 返回当前项目的 `workspaceRoot`、`bindings`、`defaultBinding`。一个有效目标可自动选中；多个目标时让用户选定，给日常工具传 `binding`（绑定名或 workspaceId）。例如 `remote_workspace({"binding":"lab"})` 会连接远端，先取得同意。不要把连接名当作绑定名。
2. 调整前用 `remote_setup({"action":"inspect","bindingName":"lab"})`。未命名绑定省略 `bindingName`，不要用 workspaceId 代替。读取 `config`、`updatable` 和 `revision`。
3. `update` 只传同一目标、当前 revision 及需要调整的 `policy`、`directoryScope`、`pythonPath`、`sessionStart` 或 `clients`。例如从仅 ZCode 增加 Codex 时传 `"clients":["zcode","codex"]`；这是**完整列表**，不要漏掉要保留的宿主。`inspect` 复核实际值。若 `SETUP_CONFLICT`，重新检查差异后再决定。更换服务器、认证、工程目录、持久状态位置或 workspaceId 应建新绑定，不就地改身份。
4. 只有明确要求解绑才执行 `remove`。先说明将删除本机 profile、自动生成的连接文件和绑定状态目录，清理归属明确的接入条目；外部连接库与远端状态保留。先结束共用该绑定的会话、任务和传输，处理未确认结果。需要精确预览时用同版离线包执行 `node "<离线包根>/scripts/setup-workspace.mjs" --workspace "<profile绝对路径>" --remove`（不带 revision）。核对范围获确认后再用 `remote_setup` 传 `action:"remove"`、相同目标及 `inspect` 的 revision；MCP 的 remove 不是预览。遇到 `SETUP_PENDING_OPERATIONS`，不代替用户确认或删除记录。

若未确认传输阻止解绑，在发起传输的宿主、原会话和原绑定用 `remote_transfer_pending` 找回编号，按方向用 `remote_upload` 或 `remote_download` 查 `status`、按需 `resume`，处理终态后再 `ack`。CLI `transfer wait` 只适用于 CLI 发起或无宿主归属的旧传输，不能接管插件编号。
