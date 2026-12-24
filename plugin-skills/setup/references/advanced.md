# 调整范围、运行环境与策略

先 `remote_setup` → `inspect` 查看绑定的 `config` 和 `revision`。明确目标与影响后，用 `update` 只传变更字段；下例把远端配额改成 20 GiB，并在搜索时遵循 .gitignore：

```json
{
  "action": "update",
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

## 策略范围

通过 `remote_setup` 的 `catalog` 查本版本默认值和允许范围。只展开用户要改的分类：

- `search`：忽略规则、隐藏文件、扫描和分页预算。无论是否遵循 .gitignore，始终排除 .git 内部。
- `storage`：本机与远端配额、保留期。保留期为 0 表示立即到期。
- `maintenance`：维护间隔、每次处理项数和时间预算。

时间用整数毫秒，容量用整数字节。1 MiB = 1048576 字节，1 GiB = 1073741824 字节，1 天 = 86400000 毫秒。只改明确指定的叶字段。

策略从下一次操作或维护生效，不改变正在运行的操作快照；已有记录的过期时间不重算。要释放空间时先核对实际占用和未完成任务，不能把缩短保留期说成立即清空。
