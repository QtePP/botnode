# BN32-04 工单资源预约

[资源模块](../packages/peer-node/lib/order-resources.mjs)使用与工单相同的 SQLite 连接。共享同一数据库文件的进程共享并发上限。各自持有独立数据库的设备仍需在宿主层协调。

## 配置和领取

宿主在启动时调用 `installResources(db)`，按需调用 `configureResources(db, limits)`。配置只修改传入的键。设为 0 可暂停新分配。缩容不会撤销现有租约，占用降至新上限以下才允许再领。

| 资源名示例 | 上限示例 | 使用条件 |
| --- | ---: | --- |
| `inference` | 8 | 所有使用同一 Codex 额度的执行端共用此键。先在事务外取得可信快照，领取时用 [budgetGate](../packages/peer-node/lib/pool.mjs) 核验。未知、过期、窗口重置、无效和耗尽分别拒绝。 |
| `inference:dsh` | 2 | 仅供有独立额度的运行时。宿主另行核验授权和额度。共用 Codex 账号时仍用 `inference`。`inference:codex` 不接受配置。 |
| `screen:main` | 1 | 每块物理屏幕由宿主映射到唯一、稳定的名字，同一屏幕最多一个持有者。 |
| `container:local` | 2 | 两个独立容器执行位，可与桌面同时工作。 |

资源名和需求由可信宿主指定。一次请求可同时需要多种资源，每种占一位，重复名称只计一次。`needs: []` 只用于无资源需求的步骤。未配置、容量不足或额度拒绝时整组不写入。额度窗口用于判断能否开始推理，资源计数只表示同时持有的执行位，不计费也不预扣令牌。

## 工单事务

1. 外层通过 [atomic](../packages/peer-node/lib/store.mjs) 开启 `BEGIN IMMEDIATE`。核对授权和订单版本，为本次领取生成从未使用过的 `leaseId`。所有时间均为宿主提供的整数毫秒。
2. 在写入领取状态前调用 `reserveResources(db, { leaseId, needs, until, quota, now })`。只有 `{ ok: true }` 才能继续。收到 `{ ok: false, reason }` 时保留待领取状态。后续写入出错交由外层回滚整个事务。
3. 续期前核对当前工单及持有者。调用 `renewResources(db, leaseId, until, now)`，核对更新行数等于去重后的需求数。到期时刻起不能续期。等待、失败、交付或撤销时在同一事务中调用 `releaseResources(db, leaseId)`，返回删除行数，重复归还为 0。
4. `resourceSnapshot(db, now)` 按资源名返回 `{ capacity, used, available }`。过期租约立即停止计数，下一次成功领取时清理。数据库只存资源名、容量、租约编号和截止时间。读取快照不会暴露租约编号或额度信息。

## 隔离复测

在仓库根目录执行 `node --test packages/peer-node/test/order-resources.test.mjs`。测试使用合成额度和临时 SQLite。双连接同时争用、事务回滚、第二项写入中止、重启和兼容性都有独立断言。

8 个 Node 工作线程通过 [openOrderDatabase](../packages/peer-node/lib/order-database.mjs) 打开同一临时工单库。每轮 8 个线程各申请一次。推理加主屏应有 1 个成功，推理加容器应有 2 个成功，单独推理应有 8 个成功。每轮核对所有池的实际占用，逐个归还后全部为 0。

等待和失败通过上层调用归还接口来模拟。真实工单状态切换、物理设备映射、实际模型与额度来源需在宿主联调时另验。
