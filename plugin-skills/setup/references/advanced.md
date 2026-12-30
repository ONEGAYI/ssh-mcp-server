# 调整范围、运行环境与策略

先 `remote_setup` → `inspect` 查看绑定的 `config` 和 `revision`。明确目标与影响后，用 `update` 只传变更字段；下例把本机配额改成 20 GiB，并在搜索时遵循 .gitignore：

```json
{
  "action": "update",
  "bindingName": "lab",
  "revision": "<本次 inspect 返回值>",
  "policy": {
    "limits": { "localWorkspaceBytes": 21474836480 },
    "search": { "respectGitignore": true }
  }
}
```

未命名绑定省略 `bindingName`。用 `changed` 和再次 `inspect` 核对，冲突时不盲目重放。创建时也能传以下字段，不需要先建后改。

## 工作区字段

- `pythonPath`：Linux Python 3.6+ 的绝对可执行路径，默认 `/usr/bin/python3`。变更后重启对应工作区 MCP 再验证。
- `directoryScope`：默认 `restricted`，文件工具只能访问 `remoteRoot` 内的路径。只问能否访问时用 `inspect` 查看，不试写。只有用户明确同意放宽整个绑定的范围时才改为 `unrestricted`，下次插件文件调用生效。读后写和版本检查不变。
- 遇到 `PATH_NOT_ALLOWED` 先看拒绝原因。如果是 SSH 的 `allowedRemotePaths`，更改 `directoryScope` 无效。不要用 Shell 绕过文件保护。
- 本机状态目录 `localStateDir` 仅新建时指定，已有绑定不能就地移动状态。

## 策略范围

通过 `remote_setup` 的 `catalog` 查本版本默认值和允许范围。只展开用户要改的分类：

- `search`：忽略规则、隐藏文件、扫描预算。无论是否遵循 .gitignore，始终排除 .git 内部。
- `storage`：本机配额、保留期。已有绑定只能保持或延长清理期限，恢复默认也受此限制。新建时将清理期限设为 0 表示立即到期，先向用户确认风险。
- `maintenance`：维护间隔、每次处理项数和时间预算。

时间用整数毫秒，容量用整数字节。1 MiB = 1048576 字节，1 GiB = 1073741824 字节，1 天 = 86400000 毫秒。只改明确指定的叶字段。

先看 `support`。`stored_only` 只保存记录，不影响执行：远端配额由远端账本决定，读取凭据有效期为 3 天，结果页上限为 64 KiB。不要用这些字段承诺调整实际限制。

其余策略从下一次操作或维护生效。维护按当前保留期判断历史记录是否到期，延长保留期可能推迟清理。
