# BN32-05 工艺提案与独立复核

一个专家的 A 单和 B 单都按第 0 版开工。A 单交付后，工蜂提出「尺寸不明确时先确认」。另一位有权复核的人通过后，该专家的第 1 版才出现这条工艺。恢复 B 单仍读第 0 版。下一张采用第 1 版的新单只会收到以下内容。

```json
{"version":1,"lessons":[{"condition":"unclear_dimensions","action":"confirm_dimensions"}]}
```

## 宿主接入

1. 调用 [installKnowledge](../packages/peer-node/lib/order-knowledge.mjs) 初始化工单库。宿主按已认证的专家地址调用 `readHandbook(db, expert)`，把返回的版本号与工单一起保存。恢复时显式传回固定版本，包含 0。找不到指定版本会报错。
2. 宿主在 [atomic](../packages/peer-node/lib/store.mjs) 的 `BEGIN IMMEDIATE` 事务内核对交付状态、订单版本和实际提交者，再调用 `proposeLesson(db, {expert, orderId, revision, worker, lesson, now})`。此处 `orderId` 传入 [工单](BN32.md) 的内部 `key`。客户自己填写的编号可能重名。
3. 复核时，在同一写事务内先用 `inspectLesson(db, expert, id)` 回查来源，核对对应交付仍有效及复核人有权限，再调用 `reviewLesson(db, {expert, id, reviewer, accept, now})`。提交和复核时都使用宿主核实的稳定身份，`accept` 为布尔值，`now` 为整数毫秒。出错由宿主回滚整个事务。
4. 只向分身传递 `readHandbook(db, expert, version)` 返回的冻结快照。跨适配器传输时，使用 `assertHandbook(value)` 返回的新副本。它只检查结构与词表，来源和版本仍由宿主确定。工艺与 A2A 传经可携带可审计的工具定义（schema / 脚本配方 / 溯源），但传输本身不自动授予宿主工具执行权或模型调用权——接收方宿主在沙箱审核后按需启用。

每个专家的同一工单版本只允许一份提案。重投同作者同建议或同复核者同结论会返回原记录并标记 `duplicate: true`。不同建议、改判、换复核者均冲突。拒绝后该版本不会发布。改单后的新版本可以另提。不同单即使建议相同，也各有独立的提案编号和复核结果，最终共用其首次通过的工艺版本。

## 可共享的内容

| 条件 | 建议动作 |
| --- | --- |
| `ambiguous_order` | `clarify_order` |
| `missing_receipt` | `verify_effect` |
| `stale_revision` | `reload_revision` |
| `unclear_dimensions` | `confirm_dimensions` |
| `expired_lease` | `stop_execution` |
| `unknown_quota` | `wait_for_capacity` |

每对条件与动作固定，新增流程使用新编码，保留已发布的旧编码。额外字段、未知组合、自由文本和重复步骤均被拒绝。私有提案表只保存关联、决策、时间和按每份提案计算的身份摘要。摘要用于判断自审与重试，不能替代身份认证。宿主须限制数据库访问，禁止把提案行、`inspectLesson` 的返回值或工单资料混入共享快照。

## 隔离复测

在仓库根目录执行 `node --test packages/peer-node/test/order-knowledge.test.mjs`。测试使用合成输入与临时 SQLite，覆盖多专家和固定版本、拒绝与重试、同一工艺跨单去重、私有字段拦截、事务回滚和恢复。8 个线程同时争用 4 份提案，预期 4 项通过、4 项冲突、1 个工艺版本。宿主对真实身份和交付状态的授权校验需要单独联调。
