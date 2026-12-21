# 调整范围、运行环境与策略

先 `remote_setup` → `inspect` 查看绑定的 `config` 和 `revision`。明确目标与影响后，用 `update` 只传变更字段；下例把远端配额改成 20 GiB，并在搜索时遵循 .gitignore：

```json
{
  "action": "update",
  "localRoot": "D:/RemoteWork/chip",
  "bindingName": "lab",
  "revision": "<本次 inspect 返回值>",
  "policy": {
    "limits": { "remoteWorkspaceBytes": 21474836480 },
    "search": { "respectGitignore": true }
  }
}
```

未命名绑定省略 `bindingName`。用 `changed` 和再次 `inspect` 核对，冲突时不盲目重放。创建时也能传以下字段，不需要先建后改。

## 工作区字段

- `pythonPath`：Linux Python 3.6+ 的绝对可执行路径，默认 `/usr/bin/python3`。变更后重启对应工作区 MCP 再验证。
- `directoryScope`：默认 `restricted`。只有用户明确同意扩大受保护文件工具的访问范围时才用 `unrestricted`。仍受 SSH 层允许路径、读后写和版本检查约束。此范围不是 Shell 沙箱。更改后重启对应工作区 MCP。
- 本机状态目录 `localStateDir` 仅新建时指定，已有绑定不能就地移动状态。

## policy 字段与默认值

所有字节数和时间均用整数。1 MiB = 1048576 字节，1 GiB = 1073741824 字节，1 天 = 86400000 毫秒。只写用户要改的叶字段；保留期可为零（立即到期），其余数值须为正。

| 分组 | 字段 | 默认值与约束 |
|---|---|---|
| limits | localWorkspaceBytes、remoteWorkspaceBytes | 两端每工作区各 10 GiB |
| retention | confirmedTaskLogMs、interruptedTransferDataMs、readTokenMs | 各 3 天，分别对应已确认任务日志、中断传输临时数据、读取凭据 |
| retention | confirmedResultMs、unconfirmedResultMs、unknownRecordMs | 各 30 天，分别对应已确认结果、未确认结果、未知记录 |
| search | respectGitignore、includeHidden | 插件默认 true、true；旧入口默认 false、true。单次 remote_search / remote_find 可传 respectGitignore=false 搜全量或 true 按 .gitignore 过滤；始终排除 .git 内部 |
| search | scanBudgetBytes | 每页扫描默认 512 MiB，范围 65536–2147483648 字节 |
| search | timeBudgetMs、pageSizeBytes | 每页扫描默认 10000 毫秒（1000–60000），序列化返回默认 65536 字节 |
| maintenance | intervalMs、maxItemsPerRun、timeBudgetMs | 每 3600000 毫秒在线维护一次，每次最多 100 项、2000 毫秒 |

策略从下一次操作或维护生效，不改变正在运行的操作快照；已有记录的过期时间不重算。要释放空间时先核对实际占用和未完成任务，不能把缩短保留期说成立即清空。
