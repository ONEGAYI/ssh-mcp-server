# 查询、修改或恢复一项设置

只在用户询问 SSH MCP 配置或要求改设置时使用。通过本宿主插件的 `remote_setup` 操作。下面的 JSON 是工具参数，不是要用户填写的表单。

## 先分清问法

- **“哪些可以配置？”** 只发下面的只读请求。用返回顺序列出 `title` 和 `summary`，每类一行。到此结束，不读取当前配置、不列出服务器、不发起首次接入。
- **“搜索能调什么？”** 只取对应分类。用 `label`、`default`、`constraints`、`effect` 解释选项。标明哪些能代改，哪些需要本人操作。默认值不能当作当前值。
- **“我现在怎么设的？”** 仅查询相关范围。用户问完某项后说“改成 5 秒”，沿用刚才的对象和单位；若可能是启动等待、命令执行时限或搜索超时，先确认指哪一个。不要把秒直接写到毫秒字段。

```json
{ "action": "catalog" }
```

```json
{ "action": "catalog", "category": "search" }
```

已明确要改哪项就直接查询该项，不必展示菜单。用 `key` 定位值；`scope` 区分双端共用的全局偏好、项目绑定、连接库和宿主权限。只有明确请求修改时才写入。若工具不支持这些动作，提示更新插件并新开会话，不手改缓存。

## 全局：把命令等待改成 5 秒

无需项目绑定。先读 `config`（当前值）、`defaults` 和 `overrides`（显式设置的键）。只问当前值就在这一步结束。

```json
{ "action": "inspect_global" }
```

修改与恢复二选一，替换为同一次查询的 `revision`。这是启动后等待输出的时间；超窗原任务转后台，不会终止命令。设为 0 直接后台，仅这一次要后台则调用 `remote_bash` 时传 `background: true`，不改全局。

```json
{ "action": "update_global", "revision": "<当前全局版本>", "global": { "inlineWaitMs": 5000 } }
```

```json
{ "action": "reset_global", "revision": "<当前全局版本>", "setting": "inlineWaitMs" }
```

核对写入后回读的 `config`。恢复时还要确认 `overrides` 不含该键。示例答复：“命令等待从 10 秒改为 5 秒。Codex 和 ZCode 共用，下次调用生效，已启动的任务不变。”只在实际读数对应时这样报告。默认连接库另用连接指引里的脚本；不要把库路径或凭据传给 `update_global`。

## 绑定：让 lab 搜索时不再忽略依赖目录

先用 `remote_bindings` 确认项目和目标。多绑定未指定时先问；未命名绑定省略 `bindingName`，不要用 workspaceId 代填。只查选中的绑定：

```json
{ "action": "inspect", "bindingName": "lab" }
```

将 `config` 对应的键与分类默认值对照。只想搜这一次时，在 `remote_search` 或 `remote_find` 传 `respectGitignore: false`。用户希望以后都这样，才用 `update` 传一项补丁：

```json
{ "action": "update", "bindingName": "lab", "revision": "<当前绑定版本>", "policy": { "search": { "respectGitignore": false } } }
```

用户说“恢复默认”时，仅对目录标明 `reset` 的键移除覆盖，不能把整组默认值写回。不要把恢复默认理解成撤销到上一个自定义值。

```json
{ "action": "reset", "bindingName": "lab", "revision": "<当前绑定版本>", "setting": "policy.search.respectGitignore" }
```

用相同目标再次 `inspect`，核对生效值。报告项目、绑定、前后值和生效时机。若冲突，重新查询并说明差异，不自动覆盖。只要目标、范围或回读有一项不符，就不能报告配置成功。

## 权限边界

- 对标有 `access` 的选项，按目录说明走专用入口。改变宿主列表须确认完整列表；换服务器、认证或根目录要新建绑定；不要用“恢复全部”代替逐项确认。
- 目录中 `support: "stored_only"` 或回读中 `storedOnly` 列出的键只能保存，不能改变执行。先按 `effect` 说明实际限制；仅在用户明确要求保存记录时写入，不能报告已生效。
- 维护会按当前保留期清理旧记录。已有绑定可以延长，不能缩短。若恢复默认也会缩短，整次修改都会被拒绝；说明原因，不要改文件绕过。
- 放宽目录访问、开启远端上下文、解绑、迁移或删除连接前，说明影响并取得明确授权。宿主信任、口令和通知授权只由用户本人操作。
- 不发送 SSH 请求来验证本机设置。不展示凭据、原始配置、版本令牌或无关字段。
