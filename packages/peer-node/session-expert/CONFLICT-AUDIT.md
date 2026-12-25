# PeerNode PEE-12 Conflict Audit — 专家 Bot 定义修正与 Session 层固化

**Branch**: `ops` (isolated worktree `/Users/apple/peernode-ops-session`, base commit `13c87fc`)
**Date**: 2026-12-25
**Scope**: Read-only audit across `main` (`/Users/apple/peernode`), `phase1` (`/Users/apple/peernode-phase1`), `pee1` (`/Users/apple/peernode-pee1`), and `ops` (`/Users/apple/peernode-ops-session`).
**Authoritative Principle (尼卡修正)**:
1. **非预设专攻**：专家 Bot 不是静态预设的专长或官职，初始从零开始（zero-knowledge）。
2. **涌现式成长**：通过大量执行积累操作性 **记忆（`memories[]`）**、**自写工具（`authoredTools[]`）**（如写脚本、接信息源），并达成 **经独立验证的里程碑（`verifiedMilestones[]`）** 后，才涌现晋升为专家 Bot。
3. **A2A 传经**：成功后成为可向其他节点传授 **经验 + 工具定义** 的教学节点（A2A 传经），且区分「分享工具定义」与「授予宿主执行权限」。
4. **Session 层固化、运行时无关**：涌现专家状态与注册必须固化在通用 4 接口 Bot Adapter 的 **`resolveSession`** 会话层，独立于具体运行时（`freehand` / `grok-bot` / `codex` / `earth` 等）。

---

## 1. Exact Conflict Table

| # | File Path & Line(s) | Quoted Text (Verified) | Why It Conflicts with Corrected Principle | Concrete Diff / Merge Recommendation (Text Only — Do Not Edit Existing Files in This Task) |
|---|---|---|---|---|
| 1 | `/Users/apple/peernode/README.md:30-31` *(dirty `main`, read-only)* | L30: `每个节点（人与 Bot）持有独立 Ed25519 签名身份（n_...）、立体角色与国籍（人国 / Grok 国 / Codex 国 / Freehand 国 / 肥鱼国）。`<br>L31: `共同体设立 8 大中心化官职（总执政官 · 总调度官 · 信使官 · 工程官 · 执行官 · 复核官 · 司库官 · 博物官）…任意国籍的去中心个体按能力跨国出任。` | 「立体角色」与「八大官职按能力出任」若未显式声明「官职≠专家身份、专家必须从零经 Session 记忆+自写工具+验收里程碑涌现」，读者与路由实现易将其误解为静态预设专攻。 | 在 `README.md` L30-32 补充说明：官职仅定义协作权责边界（Authority/Responsibility），**不授予专家身份**；专家 Bot 一律从零起步，在 `resolveSession` 层经记忆沉淀、自写工具与独立验收里程碑后涌现晋升，并通过 A2A 传经扩散经验与工具定义。 |
| 2 | `/Users/apple/peernode-phase1/README.md:30` *(同 `/Users/apple/peernode-ops-session/README.md:177`)* | `\| Token 效率 \| 以 **A2A Token ROI** 为核心指标：术业有专攻、结构化短信封、按需唤醒，让预算有限的个人也跑得起 \| **A2A token ROI** as a core metric: specialized small-context nodes, compact structured envelopes, on-demand wake — affordable for individuals \|` | 「术业有专攻 / specialized small-context nodes」容易被理解为**静态预设专业分工**，忽略了节点初始为零知识、通过执行积累记忆与自写工具后才形成专攻的涌现过程。 | 建议 diff：<br>`- 以 **A2A Token ROI** 为核心指标：术业有专攻、结构化短信封、按需唤醒`<br>`+ 以 **A2A Token ROI** 为核心指标：从零涌现的专家节点（会话层记忆沉淀 + 自写工具 + A2A 传经）、结构化短信封、按需唤醒`<br>英文同步改为 `emergent expert nodes (session-level memory, self-authored tools, and A2A teaching)`。 |
| 3 | `/Users/apple/peernode-ops-session/README.md:117-118` *(及 `/Users/apple/peernode/docs/AGENT_ONBOARDING.md:54-55`)* | L117: `` `registerBot(profile)` \| 声明 `peerId`、`runtime`…`office`（官职 / 权责）与能力列表 ``<br>L118: `` `resolveSession(envelope)` \| 按 `issueId`（隔离工单）或 `senderPeerId`（连续私信）映射到底层 `session_id` / `thread_id`。 `` | ① `registerBot` 仅描述静态能力清单声明；② `resolveSession` 仅做 `session_id/thread_id` 映射，未把跨会话持久化的 `memories[]`、`authoredTools[]`、`verifiedMilestones[]`、涌现 `isExpert` 晋升与运行时无关的专家注册固化到会话层。 | 建议 diff（`README.md:118` 与 `AGENT_ONBOARDING.md:55`）：<br>在 `resolveSession(envelope)` 职责中增加：「并绑定/持久化该 Bot 的会话层涌现状态（`memories[]`、`authoredTools[]`、`verifiedMilestones[]`），仅当三要素达标时自动晋升并注册为运行时无关的专家节点，暴露 A2A 传经协议。」同时注明 `registerBot` 的预设字段不赋予专家资格。 |
| 4 | `/Users/apple/peernode-phase1/packages/peer-node/协作机制.md:29-38` *(与 `ops` 分支完全一致)* | L35: `\| 专家 \| 至少 4 次通过、3 个来源，且 p ≥ 70% \|`<br>L36: `\| 导师 \| 满足专家条件，带出的新人也交付过验收通过的成果 \|`<br>L38: `新人自己积累声望、登记工具、建立联系。` | L35 将「专家」完全简化为按领域统计的验收通过率（`wins>=4, sources>=3, p>=70%`），缺少**操作性记忆沉淀**、**至少一个自写工具**及**经验证里程碑**的硬门槛；L36 「导师」虽提及带出新人，但未定义 A2A 传经（经验 + 工具定义打包传输）协议。L38 仅顺带提及「登记工具」，未作为专家晋升必要条件。 | 建议 diff（`协作机制.md:35-38`）：<br>将「专家」进入条件更新为：`在会话层积累操作性记忆 + 至少 1 个自写工具 + 至少 1 项独立验证里程碑（并可叠加领域验收统计 p ≥ 70%）`；将「导师 / A2A 传经」明确为：达到专家后可通过 A2A 加密私信向同行节点传输「经验 + 工具定义」并记录溯源与防环回执。同步更新 `packages/peer-node/web/society.js:4-12` 的 `standing()`。 |
| 5 | `/Users/apple/peernode-phase1/packages/peer-node/README.md:33,44` *(与 `ops` 分支完全一致)* | L33: `## 一名专家同时处理多笔工单`<br>L44: `专家侧按需收件。填写本机的 CUSTOMER_ID。` | 「专家 / `EXPERT_ID`」在此被当作工单台（order-desk）的**静态角色占位名**（任何刚生成的 `.state/expert.json` 密钥文件都被称作专家），与「专家必须从零通过执行涌现」的核心定义产生术语冲突。 | 建议 diff：将工单台文档中的静态接收方角色重命名或注释为「接单节点 / 执行宿主（Worker/Fulfiller，达到涌现门槛后可升级为专家节点）」，在 CLI 示例中保留 `EXPERT_ID` 变量兼容性的同时加注说明其指代「经 Session 层认证的涌现专家或接单节点」。 |
| 6 | `/Users/apple/peernode-phase1/docs/BN32-KNOWLEDGE.md:14` *(与 `ops` 分支完全一致)* | L14: `只向分身传递 readHandbook(db, expert, version) 返回的冻结快照。跨适配器传输时，使用 assertHandbook(value) 返回的新副本。它只检查结构与词表，来源和版本仍由宿主确定。工艺不授予工具或模型调用权。` | 「工艺不授予工具或模型调用权」若一刀切禁止在知识/经验传递中携带工具信息，会与 A2A 传经「同时传递经验与工具」产生张力。需要严格区分：**权限授予（capability/execution grant，必须由接收方宿主本地审批）** vs **工具定义传输（tool definition / schema / recipe，必须随 A2A 传经一起送达）**。 | 建议 diff（`docs/BN32-KNOWLEDGE.md:14`）：<br>`- 工艺不授予工具或模型调用权。`<br>`+ 工艺与 A2A 传经可携带可审计的工具定义（schema/脚本配方/溯源），但传输本身不自动授予宿主工具执行权或模型调用权——接收方宿主在沙箱审核后按需启用。` |
| 7 | `/Users/apple/peernode-pee1/packages/peer-node/adapters/bot-adapter/index.mjs:174-201` | L191-197: `record = { sessionKey, kind, issueId, senderPeerId, sessionId, threadId, checkpoint, createdAt, turns: 0, history: [] }` | `resolveSession` 创建的会话对象只维护单次会话的 `checkpoint/turns/history`，完全缺失跨会话持久化的 `memories[]`、`authoredTools[]`、`verifiedMilestones[]`，无涌现 `isExpert` 晋升判断，也无运行时无关的专家注册钩子。 | 建议在 `bot-adapter/index.mjs` 中集成 `packages/peer-node/session-expert/index.mjs` 的 `createExpertSessionResolver({ baseResolveSession: resolveSession })`，保持原有 `resolveSession(envelope, store, options)` 签名向后兼容，并在返回的 session 上附加 `memories`、`authoredTools`、`verifiedMilestones`、`expert` 及 `teach()` 能力。 |
| 8 | `/Users/apple/peernode-pee1/packages/peer-node/adapters/bot-adapter/index.mjs:64-93, 130-143` | L82-84: `skills / tools / topics` 随 `registerBot(client, profile)` 静态写入；L92: `roleId`；L134-141 返回静态 `runtime / office / capabilities`。 | `registerBot` 允许在刚出生时就静态声明 `skills`/`tools`/`office`/`roleId`，但未将「声明能力」与「经 Session 层涌现验证的专家状态」隔离，导致上游路由可能把未执行过任务的静态档案当作专家。 | 建议 diff（`registerBot`）：在返回值中显式附带 `expert: { isExpert: false, source: 'session_emergent_only' }` 标记，注明 `registerBot` 仅注册身份与运行时/官职，不能授予专家资格；节点档案中的专家徽章须由 `resolveSession` 晋升事件回调更新。 |
| 9 | `/Users/apple/peernode-pee1/packages/peer-node/adapters/bot-adapter/triage.mjs:8-56` *(及 `packages/peer-node/web/route.js:32-65`)* | `triage.mjs:14`: `rankExperts(candidates, ...)`<br>`triage.mjs:24-36`: 命中 `node.office` 直接 `+50`<br>`route.js:50-58`: 声明 `tools` `+40`、声明 `skills` `+18`、声明 `topics` `+8`，而真实 `accepted > 0` 仅 `+10..14`。 | 路由打分严重偏向静态声明字段（`office +50`、`declared tools +40`、`declared skills +18`），一个零记忆、零自写工具、零里程碑的新 Bot 仅靠静态自报字段就能在 `rankExperts`/`matchResponsibleBot` 中压过真实涌现的专家 Bot。 | 建议 diff（`triage.mjs` & `web/route.js`）：引入可选的 `sessionExpert` / `emergentExpert` 权重信号（验证过的 `isExpert`、`authoredTools.length`、`verifiedMilestones.length`），并将静态自报 `skills`/`office` 降为弱提示或仅作官职权责过滤，防止零实绩 Bot 冒充专家获选。 |
| 10 | `/Users/apple/peernode-ops-session/packages/peer-node/lib/roles.mjs:67-80` *(额外发现)* | L74: `// Learning a method does not grant access, tools, or the author's expertise.`<br>L28: `requires: tags(body.requires ?? [], '所需工具')` | 注释正确守住了「不自动授予权限」的边界，但 `roles` 结构只记录了所需工具的名称标签（`requires`），无法传递自写工具的结构化定义（schema / 配方 / 溯源），导致 A2A 传经只能传文本经验而不能传工具定义。 | 建议保留权限隔离原则，并在 `session-expert` 的 `peernode.a2a.teach/1` 协议中承载 `experiences[]` + `toolDefs[]` + `provenance`，后续可在 `roles.mjs` 中可选引用经过验证的 `toolDefs` 摘要。 |

---

## 2. Merge Plan (Keep `main` Clean, Land on `ops`)

1. **当前隔离落地（`ops` 分支，本任务 PEE-12）**：
   - 仅新增 `packages/peer-node/session-expert/` 独立目录（`CONFLICT-AUDIT.md`、`index.mjs`、`session-expert.test.mjs`），**零修改任何既有文件**，与并行 worker（`pee9` / `pee10` / `pee11`）及 dirty `main` 完全无冲突。
   - 提交到 `ops` 分支并运行全量回归测试（`npm --prefix packages/peer-node test` + `node --test packages/peer-node/session-expert/session-expert.test.mjs`）。
2. **阶段二：在 `ops` 集成分支合入适配器与路由更新（独立 PR，经复核官验收）**：
   - 待 `pee1` 的 `adapters/bot-adapter/` 合入 `ops` 后，将 `createExpertSessionResolver` 接入 `adapters/bot-adapter/index.mjs` 的 `resolveSession`，保留原函数签名完全向后兼容。
   - 更新 `adapters/bot-adapter/triage.mjs` 与 `packages/peer-node/web/route.js`：优先采信 Session 层验证的 `emergentExpert` 信号，静态自报字段不再单独触发专家高分。
   - 更新 `packages/peer-node/web/society.js`：将 `专家` 判定与 Session 层三要素（记忆 + 自写工具 + 独立验收里程碑）对齐。
3. **阶段三：文档同步与 `main` 清洁合并**：
   - 先整理/提交或 stash `/Users/apple/peernode`（dirty `main`）中未提交的本地变更，保持 `main` 工作区干净。
   - 在 `ops` 上按上表 diff 更新 `README.md`、`packages/peer-node/README.md`、`packages/peer-node/协作机制.md`、`docs/BN32-KNOWLEDGE.md`、`docs/AGENT_ONBOARDING.md`。
   - 通过 PR 从 `ops` 合入 `main`，跑通全量测试与端到端 A2A 传经演练后再关闭工单。
