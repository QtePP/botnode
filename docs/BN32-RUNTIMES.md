# BN32-06 工单运行时

[连接层](../packages/peer-node/lib/order-runtime.mjs)只接受宿主的本地策略。创建实例前，宿主先核实运行时、模型和额度来源的授权。客户正文、工艺和检查点都不能选择运行时、模型、工具、资源或回信对象。策略不匹配、适配器缺席或额度不可用时停止，保留原单供核对。

| 本机策略 | 预约的资源 | 执行边界 |
| --- | --- | --- |
| `codex` + `text` | `inference` | 复用 [Codex 文本适配器](../packages/peer-node/adapters/codex/turn.mjs)。临时会话、只读、禁搜索和工具，只接收完整的文本事件 |
| `dsh` + `guarded` | `inference:dsh` | 受信宿主提供当前步骤自查和执行器，限制模型、服务商与工具范围 |
| `dsh` + `desktop` | `inference:dsh`、`screen:main` | 同样的步骤核验。宿主把使用同一屏幕的执行器映射到同一资源 |
| `freehand` + `container` | `inference:freehand`、`container:local` | 单独加载 Freehand 适配器。强制 `sandbox: 'docker'`、`network: 'none'`、`passEnv: []`。每轮新建空目录，用完清理。拒绝目录模式回执 |

## 接入工单

下例中 `policy`、`worker` 和[工单宿主](../packages/peer-node/lib/order-desk.mjs)由本地管理。授权仅对应已核实的模型和用途。收到的信件只能作为本单输入。

```js
const runtime = createOrderRuntime({
  name: 'codex', risk: 'text', model: policy.model, authorized: policy.authorized,
})
const result = await desk.execute({ worker, key, runtime, signal })
```

1. 宿主在事务外调用 `runtime.readQuota()`，用快照和 `runtime.needs` 在事务内完成[资源预约](BN32-RESOURCES.md)，再解密本单并调用 `runtime.run(...)`。Codex 默认经 [readPool](../packages/peer-node/lib/pool.mjs) 读取。领取和实际执行前均调用 `budgetGate`。领取后又耗尽时，拒绝执行。
2. DSH 和 Freehand 只适用于宿主已核实的独立额度。须提供可信 `readQuota({ force })`，返回 `{ status: 'known', scope, source, model, measuredAt, expiresAt, remaining }`。DSH 还要给出匹配的 `provider`。范围等于表中推理资源名，来源非空，观测距今小于 60 秒且未过期，剩余额度大于零。时间单位为 Unix 毫秒。宿主核实来源和账户，不能把钱包、历史消耗、模型目录或 Codex 快照填成独立余额。独立资源键只限制并发。实际共用同一个账户的执行器须先统一额度池再接入。
3. 传递当前订单的 `text`、`summary`、`next` 和[固定版本的工艺](BN32-KNOWLEDGE.md)。可选 `from` 和 `messageId` 取自已核实的原信。工艺作为单独的结构化消息。只输出必要业务字段、数值用量和无路径的短会话编号。DSH 的选型和 Freehand 的 `result.model` 可能仅代表配置。只有受信驱动可以从同一次服务响应中取出真实标识，核验后通过 `providerModel` 返回。不得从客户文本或生成内容中填充。没有该证据时按 `null` 展示，明确报告其他模型时拒绝该回执。Codex 适配器只取 CLI 事件中实际出现的模型字段。
4. `assertCurrent()` 负责重核版本、租约和授权。成功返回 `true` 或无返回值，失效时抛错或返回 `false`。每次启动执行器后都会尝试强制刷新额度，包括取消和失败。刷新失败不会重放推理。回信前仍须按[工单协议](BN32.md)验收和关联原信。日志仅记录错误码和必要关联信息，私有输入及摘要不得进入公共状态。

## DSH 宿主接口

[现有 DSH 插件](../packages/peer-node/adapters/dsh/README.md)只提供自查。接入执行需显式配置 `provider`、工具名称白名单 `tools`、`readStep` 和 `runTurn`。每次调用都要提供 `assertCurrent`。

- `readStep({ orderId, revision, turnId, signal })` 从本轮实际 Agent 返回解析后的 `peer_node_self({})` 本地观察。按随机 `turnId` 绑定本次执行，不能仅凭客户自选的业务单号复用上下文。只接受 `local` 和 `current-step`，要求观测新鲜、无遗漏、工具数量一致、所有可见工具都在白名单内。
- `runTurn` 接收同一轮标识、模型、服务商、`messages`、`checkpoint`、`signal`、`timeoutMs` 和 `checkStep`。每次推理前调用 `await checkStep()`，在 `tools/pre-execute` 中异步调用 `await checkStep(name)`。只给本次调用对象一次授权。DSH 的原生 `tools.guard` 是同步接口，执行前消费该授权，并同步检查 `assertCurrent()`、工具实例和参数。回合结束撤销检查入口。见[真实内核验证](../packages/peer-node/test/order-dsh-host.test.mjs)。
- 宿主仍须在 DSH 强制绑定实际 Agent、工具注册实例、参数检查和副作用登记，并执行中止和超时。仅有工具名快照无法证明执行器遵守门禁。没有可信的步骤驱动时保持停用。

## 验证边界

从仓库根目录执行 `node --test packages/peer-node/test/order-runtime.test.mjs packages/peer-node/adapters/codex/turn.test.mjs`。测试使用合成额度和模型回执，拦截 Codex 子进程，注入 DSH 步骤和 Freehand 适配器。

内存签名信箱测试让三种运行时分别通过 `desk.execute` 领取工单。领取后额度失效时，执行次数为零，资源归还。额度恢复后只启动一次，交付进入独立复核，资源归零，公共视图不含原文。独立本机实验 `peernode-local/dsh-step-check.mjs` 的 `--source` 和 `--lib` 在 DSH 内核加合成模型上验证了同批撤权与参数拒绝。

设置 `PEER_NODE_DSH_CHECKOUT` 指向已编译的 DSH 源码，可运行 `node --test packages/peer-node/test/order-dsh-host.test.mjs`。真实 AgentLoop 配合合成模型与工具，覆盖成功交付、改单和授权撤销。授权在异步检查和同步门禁之间变化时，写操作仍会被阻断。

[BN33](BN33.md) 单独记录 Codex CLI 的真实推理和对端回执。Freehand 适配器须另外提供，当前禁网策略也不支持直连远端模型。Grok Build 仅为候选，模型目录不能证明实际调用、工具边界、额度或模型归属。Grok Bot 的通信回执不能替代 Grok Build 的模型证据。

[BN35 离线实测](BN35.md) 用本机 Qwen 2.5 3B 驱动实际 DSH 循环，核对工具注册、模型响应标识、本机推理位和签名回程。此项独立于合成回归，需要手动运行。
