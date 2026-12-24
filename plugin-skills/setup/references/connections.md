# 选择连接或新建连接库

## 能复用就不重建

- `remote_setup` 的 `list_connections` 只列 SSH MCP JSON 库的连接名与可选用途，不连 SSH。单一连接可自动选中，多条时让用户选 `connectionName`，无需再问主机和认证。显式指定的 `sshConfigFile` 在后续 `configure` 中也要传入。
- 这不是 OpenSSH 的 `~/.ssh/config`。不要搜索家目录或把该文本文件当 JSON。只接入一次且有 SSH agent 或私钥路径时，可以直接按工作区指引传入主机和认证，不必建库。
- 连接库是多个项目可能共享的文件。用户需选择已存在、只允许本人访问的本机私人目录，使用绝对 `.json` 路径；不要放进仓库、插件缓存、离线包或共享同步目录。不要让用户发文件原文。用途字段会展示给模型，不写敏感信息。

## 创建、追加与管理

用本技能的 `scripts/manage-connections.mjs`。以下是 PowerShell 示例，路径和值换成用户确认的信息。把参数作为独立参数传递，勿拼接执行字符串。若本机没有系统 Node，用户另开的终端需指定离线包的 `runtime/node.exe`。`$skill` 是实际安装的技能目录，不是本机项目目录。

```powershell
$node = 'D:/Tools/ssh-mcp/runtime/node.exe'
$skill = '<本技能 SKILL.md 所在的绝对目录>'
$manager = Join-Path $skill 'scripts/manage-connections.mjs'
$library = 'D:/Private/ssh-config.json'
$change = @('add', $library, '--name', 'lab', '--host', 'lab.example', '--username', 'dev', '--agent', 'pageant', '--description', '仿真机')
& $node $manager @change
```

`add` 对不存在的文件新建对象库，对已有对象库或数组库追加，默认端口 22，可加 `--port 2222`。同名拒绝覆盖。以下认证方式选一种，替换示例中的 `'--agent', 'pageant'`：

| 方式 | 参数 |
|---|---|
| SSH agent（推荐） | `'--agent', 'pageant'` 或用户指定的管道、套接字 |
| 私钥文件 | `'--private-key', 'D:/Private/id_ed25519'`，只用已有本机文件路径 |
| 登录密码 | `'--prompt-password'`，不附值 |
| 加密私钥 | 优先让用户在本机用 agent 解锁；否则在私钥路径后加 `'--prompt-passphrase'`，不附值 |

首次运行只预览。展示目标库、操作、连接名和认证方式，请用户确认；然后在**同一组参数**后追加 `--apply` 和预览返回的 `revision`。文件或操作变动需重新预览。只有 `status=saved` 才表示已写入。

```powershell
& $node $manager @change --apply '<本次预览的 revision>'
& $node $manager list $library
```

**出现 localPrompt 为 true 时**：先说明口令会以明文保存在本机 JSON，若不同意则改用 agent。将完整的非敏感命令和 revision 交给用户，用户自行在本机独立终端执行并输入，不回显；不能让 Agent 代填、用管道传入或把口令放进变量、聊天和命令参数。用户完成后只需告知已保存，再用 `list_connections` 核对。取消或失败不继续绑定。

其他操作同样先预览再确认，只替换 `$change`：

- 修改用途：`@('describe', $library, '--name', 'lab', '--description', '新版仿真环境')`。
- 移除连接：`@('remove', $library, '--name', 'lab')`。只在用户明确要删除库条目且确认各项目已不再引用它时执行；脚本无法查遍所有项目，拒绝删除最后一条。**解绑项目不等于删除连接**。先处理依赖该连接的旧绑定，否则后续清理可能失败。
- 更换主机、用户或认证：另取连接名新增，再为项目新建绑定，验证完成后再决定如何处理旧记录。遇到格式错误或重名先让用户在本机核对，不重建覆盖原文件。旧版为绕过空格路径建立的硬链接别名可列出连接，但脚本不替换多硬链接文件，以免其他别名仍指向旧内容。

## 记住默认连接库

```powershell
$defaults = Join-Path $skill 'scripts/set-default-config.mjs'
& $node $defaults --show
& $node $defaults $library
```

第一条脚本调用查询；第二条只在用户想保存或切换默认库时执行。写入 `~/.ssh-mcp-setup-defaults.json` 的只有路径。`SSH_MCP_SETUP_DEFAULTS` 可指定默认记录文件，不能指向连接库本身。脚本和宿主 MCP 应使用相同的用户目录和变量；若默认值未生效，先显式传 `sshConfigFile`，再核对两侧路径。`list_connections` 和 `configure` 使用显式库路径 > 本机默认 > 服务启动参数 `--config-file`；直接传主机与认证时不混用库。默认值变化不改既有绑定。

用户明确要忘记默认库时，先用 `--show` 核对，执行 `& $node $defaults --reset '<刚查到的完整路径>'`，再用 `--show` 确认 `sshConfigFile` 为 null。若原路径已变化则重新确认。只清除默认选择，不删除连接库文件。
