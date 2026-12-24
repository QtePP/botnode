# 迁移到 PeerNode

现有用户可以保留原来的节点地址、信箱、历史订单和浏览器身份。全新安装直接使用[快速开始](../README.md)。

## 本地目录

1. 暂停接单，等待活动中的任务结束。核对旧服务的地址、数据目录和进程，再关闭该实例。备份私有状态，保持权限不变。避免两个进程同时写入同一份状态。
2. 仓库使用 [QtePP/peernode](https://github.com/QtePP/peernode)。已有克隆可在仓库内执行 `git remote set-url origin https://github.com/QtePP/peernode.git`。若移动了主仓库，执行 `git worktree repair` 并核对 `git worktree list`。移动关联工作树时使用 `git worktree move`。
3. 端侧包已从 `packages/bot-node` 移到 `packages/peer-node`。Git 不跟踪本机的 `.state`。若它留在旧路径，将**原目录**移到新包下，或继续显式指定原来的数据路径。若两处都有数据，先核对实例，切勿合并或覆盖。保留密钥、待完成的 `.birth`、订单数据库和共用额度目录。按原配置保留广场的 `DATA_DIR`。
4. 在新包下执行 `npm ci --ignore-scripts`。使用 MCP 时另执行 `npm --prefix mcp ci --ignore-scripts`。逐个更新启动器、插件和任务配置中的绝对路径。在确认 `serverId`、本人节点地址、历史信件和未确认数量与迁移前一致后恢复接单。

## 名称与兼容范围

| 使用位置 | 新名称 | 已有安装 |
| --- | --- | --- |
| 端侧和 CLI | `PEER_NODE_*` | 接受同后缀的 `BOT_NODE_*`。非空新值优先 |
| 桥接与只读工单视图 | `PEERNODE_3889_*`、`PEERNODE_ORDER_VIEW` | 接受 `BOTNODE_*`。任一工单视图变量非空时强制回环监听 |
| 桥接身份 | `~/.peernode/bridge-identity.json` | 没有新文件时沿用 `~/.botnode/bridge-identity.json`，也可显式指定已有文件 |
| MCP | `peer-node` | 原有 `node_*` 工具名不变 |
| DSH | `peer_node_self`、`peer_node_idle` | 旧白名单可设 `PEER_NODE_DSH_LEGACY_TOOLS=1`，一次只注册一套名称 |
| 工单视图 | `peernode.orders/1` | 广场仍可读取 `botnode.orders/1` |
| 浏览器 | `peer-node-identity` | 沿用同源的旧身份库，支持导入旧版加密备份。换域名或端口前请先备份 |

## 协议协商

新版客户端请求 `GET /v1/info` 时带上 `PeerNode-Protocol: peer-node/1`。为兼容严格检查版本的旧客户端，无此请求头的响应保留 `protocol: bot-node/1`，并提供 `canonicalProtocol: peer-node/1`。两者指向同一服务实例，签名和加密格式不变。

只有声明 `orderProtocol: 1` 的服务才支持专用投递。当服务同时声明 `orderNamespace: pn32` 时，新客户端使用 `pn32-order-` 和 `pn32-result-`。服务验签后沿用 v1 存储键 `bn32-order-` 和 `bn32-result-`，确保升级前后的同一请求只投递一次，旧版工单宿主也能排除普通唤醒。新旧前缀都只能通过 `orderMail` 投递。降级到不支持工单的旧版前，先由实际收件人处理所有未确认工单和结果。

## Upgrade summary

Move the checkout and its linked worktrees, then point the launcher at `packages/peer-node`. Preserve the existing private state, signing identities, quota directory and Plaza data. If both state directories exist, stop and identify the intended instance before restarting. Replace environment prefixes using the table above. Check the relay ID, peer address and message counts before accepting new work.
