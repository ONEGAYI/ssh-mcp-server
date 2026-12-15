# 在会话开始时加载远端规则与技能

默认关闭，每个绑定独立。开启后会在新会话开始时访问远端，把规则正文和技能目录带入模型上下文。先确认用户希望读取的绑定、宿主和范围。不要为了验证接入顺手开启。

已有绑定先用 `remote_setup` 的 `inspect` 核对当前值。下面只打开开关，保留用户原有预算：

```json
{
  "action": "update",
  "localRoot": "D:/RemoteWork/chip",
  "bindingName": "lab",
  "revision": "<本次 inspect 返回值>",
  "sessionStart": { "enabled": true }
}
```

- 未命名绑定省略 `bindingName`。创建绑定时直接在 `configure` 传 `sessionStart`。关闭只传 `enabled:false`，不会从旧对话撤回已注入的内容。
- `timeoutMs` 是整批读取的时间预算，默认 5000，允许 100–60000。`maxBytes` 默认 8192，允许 1024–16384；明确需要不限字节时才用 0，仍受总时间和宿主输出限制。超时或超限会跳过该批内容，不保证拿到前半段。
- 使用 `inspect` 核对保存值，新开会话检查该绑定的上下文。读取范围为远端工程根 `AGENTS.md` 和 `.agents/skills/`，ZCode 还包括 `.zcode/skills/`。技能只注入名称、描述和远端路径；需要使用时按正确绑定用 `remote_read` 读取对应 `SKILL.md`。
- 未出现时先核对目标绑定和 `clients`、SessionStart 钩子、远端文件是否存在及预算；经用户允许后再用 `remote_list` 或 `remote_read` 检查。不要因一个绑定失败给所有绑定解除限制。
