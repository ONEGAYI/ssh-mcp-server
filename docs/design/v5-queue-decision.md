# V5-02：队列消息与回合无法可靠配对

**决策：阻塞 Codex 自动通知**。在本次验证的默认私有 stdio 路径上，等待服务能看见消息入队，也能借已获信任的 Hook 看见回合停止，但不能证明停止的就是这条消息。按[规格 S6.3](v5-dual-plugin-spec.md)，[V5-12](v5-dual-plugin-tickets.md#v5-12) 不解锁，依赖它的连续提醒和最终放行仍受阻。插件接入、文件操作、被动恢复、迁移及候选打包可以继续。

## 最小反例：入队成功后第一条 Stop 属于手工输入

Windows x64，Python 3.13.9，桌面包 26.1215.4371.0 中的 `codex-cli 0.179.0-alpha.5.1`，规格基线 `6bbc0eb`。真实 CLI 与 App Server；原客户端为协议探针，模型只在回环地址返回固定回复。下列 T、M、A、B 是脱敏代号。

| 时序 | 等待服务可见的信号 | 原客户端对照，不能用于放行 |
|---|---|---|
| 1 | `UserPromptSubmit(session_id=T, turn_id=A)` | 客户端用 `turn/start` 模拟手工输入固定通知原文；首个模型响应被暂扣，线程 active |
| 2 | `codex queue --thread T --message <同文>` 退出 0，标准输出报告消息 M、线程 T；此时无 Stop | 仅投一次，不再发言，随后放行模型响应 |
| 3 | `Stop(T,A)` | 手工轮 A 完成，队列轮尚未完成 |
| 4 | `UserPromptSubmit(T,B)`、`Stop(T,B)` | 第二轮 B 独立完成 |

逐项比较两次同类 Hook，唯一变化字段是 `turn_id`。共同字段还有 `session_id`、`hook_event_name`、`cwd`、`model`、`permission_mode`、`transcript_path`；提交另有 `prompt`，停止另有 `last_assistant_message`、`stop_hook_active`。四份载荷均不含 M。探针只比较 Hook 输入，未打开 transcript。即使允许可信 Hook 把全部字段交给服务，也只足够配对一次提交和停止，缺少 **M 对应哪个回合** 的宿主证明。

此例直接否决“入队后第一个 Stop 就释放”。即便排除早于入队的 A，也不能把下一次同文提交当作 M：手工输入能产生相同字段，回合 ID 由宿主另发，CLI 未给出映射。这里没有实测所有并发顺序，也未证明其他版本不存在关联接口。

## 复现和判读

在 Windows 上核对 PATH 中首个 `codex.exe` 为可信安装，使用 Python 3.13，从仓库根运行：

```powershell
python.exe -I -B test/v5-queue.test.py
```

[测试](../../test/v5-queue.test.py)单独调用[探针](../../scripts/probes/v5-queue.py)，不在默认回归中启动本机 Codex。每次使用临时用户目录和 CODEX_HOME，仅核准本次生成的两个用户级 Hook，显式选择本地模拟提供方，不传账户环境变量，不连接真实 SSH。实际插件 Hook 的安装与授权另验。测试不能用 `-O` 关闭断言。

本次退出 0，输出 `BLOCKED`，含义是**反例成立**。关键结果：`paired_turns=true`、`varying_fields=["turn_id"]`、`message_id_in_hooks=false`、`completed_turns_control=2`。最后一项只校验实验发生了手工轮和自动轮，并非两个自动批次。若命令格式、Hook 载荷或时序改变导致测试不通过，重新调查，不自动转为通过。

## 未决场景和恢复条件

- **可见范围**：规格要求调用 CLI 时使用同一用户、同一宿主环境及准确的原线程 UUID；真实投递还须绑定单独授权。实验中由原 stdio 客户端检查 active 和完成事件；`hooks/list` 只用于准备隔离夹具。等待服务没有这条私有连接。不能读取历史、启动第二个服务抢写，或把实验性 RPC 当默认可用接口。见[同版接口调查](wake-lab/desktop/README.md)。
- **未加载和退出 0**：复用[同版隔离实验](wake-lab/experiments.md)的 queue-cold、queue-offline。卸载后普通入队观察 2 秒无新请求，显式恢复后才执行；无 daemon 时带 `--resume` 的调用告警并退出 0，13 秒内无第二次模型请求。有限观察不能证明该消息以后不会执行。
- **未实测**：审批、中断、入队后崩溃与重启、错线程及迟到回执的产品处理、两项合并后再来一项的连续自动批次。缺少关联证据，无法构造合格的首批释放点，不能以原客户端观察或第二次强行投递补齐验收。
- **安全边界**：将来若有已提交或结果不明的批次，重启仍须保留持久化预占；没有同宿主、原线程、当前批次唯一匹配的终态就不释放、不重投。错线程、迟到旧批次、重复回执不能解锁当前批次。超时、提示文本、Stop、重新打开、业务 ack 均不够。取消、失败和中断保留待办，不自动续发。

**建议交用户裁决**：保留原目标，等宿主提供受支持、重启后可复核的消息到回合映射及终态，再按[票据](v5-dual-plugin-tickets.md#v5-02)补测上述场景。期间用被动恢复和 `remote_pending` / `remote_ack` 处理结果；这保证结果可查，不保证连续自动提醒。若需提前发布仅被动恢复的受限版本，须另行批准范围和验收标准，不把永久单次提醒或超时重发算作达标。
