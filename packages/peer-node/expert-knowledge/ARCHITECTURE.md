# PeerNode 专家节点本地知识沉淀与加密「取经」协议（PEE-9）

## 1. 核心架构洞察：为什么 PeerNode 优于传统 Ontology / OWL / 静态知识库（KB）

在多 Agent 与人机协作系统中，传统方案试图构建全局统一的 **Ontology（本体论）/ OWL（Web Ontology Language）/ 静态知识库（Wiki / RAG KB）** 来沉淀与共享知识。但在真实工程与业务演化中，静态知识范式存在结构性瓶颈：

| 维度 | 传统 Ontology / OWL / 静态 KB | PeerNode 本地专家节点 + 加密「取经」协议 |
| :--- | :--- | :--- |
| **世界模型** | 将领域冻结为刚性的类（Class）、属性（Property）与公理（Axiom） | 知识活在**本地专家 Bot（Expert Bot）**中，随真实任务持续演进 |
| **演化成本** | 业务或接口一变，需要全局 Schema 重构、迁移与文档重写 | 无需全局 Schema；单节点在本地追加新的 `experience.record` 即可生效 |
| **时效与腐化** | 静态文档与向量库迅速过期，缺乏验证与证伪闭环（Stale Doc Rot） | 每条经验绑定 `evidence`、`repro`、`falsification` 与 `taskRef`，可核验、可推翻 |
| **知识共享方式** | 复制、搬运、同步静态 Wiki/数据库，带来版本分叉与权限泄露 | 其他人/Bot 不拷贝静态库，而是通过 PeerNode 签名/E2EE 协议向专家节点**实时「取经」（Consult）** |
| **数据主权与隐私** | 集中式汇总迫使各节点交出原始日志与敏感上下文 | **本地数据主权（Local Data Sovereignty）**：原始经验留在本机，仅按需返回脱敏、有据可查的定向答复 |
| **组织与结构** | 先画组织/本体结构，再把任务硬塞进结构 | **结构跟随任务（Structure Follows Tasks）**：通信、所有权与运行时解耦为对等节点（Peer Nodes） |

### 关键设计原则

1. **知识即活体经验（Living Operational Experience）**
   专家节点的知识库不是静态百科，而是从真实工单/任务执行中持续沉淀的操作经验集合。每条 `experience.record` 记录：
   - 解决了什么问题（`topic` / `summary`）
   - 支撑结论的原始证据（`evidence`）
   - 可复现步骤或命令（`repro`）
   - 何种条件下该经验失效或被推翻（`falsification`）
   - 来源任务引用（`taskRef`）与置信度（`confidence`）

2. **「取经」而非「拷贝」（Consult Over Copy）**
   当其他人类或 Bot 遇到特定领域问题时，不下载专家的私有数据库，而是通过 PeerNode 3889 的**端到端加密私信（`mode: 'private'` + JWE 密封 + JWS 节点签名）**发送结构化的 `consult.request`。专家节点在本地检索经验并结合当前问题上下文生成有出处的 `consult.response`。

3. **零幻觉与可证伪契约（Zero-Fabrication & Falsifiable Grounding）**
   - 专家节点答复必须显式引用本地真实存在的 `experienceIds` 与 `evidence`。
   - 当本地无匹配经验或证据不足时，必须明确返回 `status: "no_match"` 或 `status: "insufficient_evidence"`，严禁编造结论或伪造引用 ID。

4. **防循环与幂等安全边界（Idempotency & Anti-Loop Guard）**
   - 每个 `consult.request` 携带全局唯一的 `requestId`，专家节点按 `(senderPeerId, requestId)` 保持幂等，避免重复触发综合推理或重复回信。
   - 显式区分 `consult.request` 与 `consult.response`（以及桥接/工单/回执消息），确保专家节点收到回复或回执时**绝不触发递归取经死循环**。

---

## 2. 系统架构图（Mermaid）

```mermaid
sequenceDiagram
    autonumber
    participant Peer as 求助节点 (Peer Human/Bot)
    participant Relay as PeerNode 3889 Relay<br/>(仅存密文 / 零明文可见)
    participant Expert as 本地专家节点 (Expert Bot)
    participant Store as 本地经验库<br/>(JSONL, Local Sovereignty)
    participant Third as 第三方旁观节点 (Third-Party)

    Note over Expert,Store: 持续从真实任务沉淀经验<br/>recordExperience(experience.record)
    Expert->>Store: 持久化写入经验 (evidence / repro / falsification)

    Peer->>Relay: JWS 签名 + JWE 加密私信<br/>consult.request (requestId, question, tags)
    Third--xRelay: 尝试读取 thread / feed / ciphertext
    Note right of Third: 404 不可见 & 无法解密 (E2EE)

    Relay-->>Expert: inbox 拉取密信 (mode=private)
    Expert->>Expert: 本地私钥 unseal 解密 +<br/>requestId 幂等校验 + 防循环守卫
    Expert->>Store: queryExperiences(question, tags)
    Store-->>Expert: 返回排序命中经验 + 证据链

    alt 命中有效经验且证据充分
        Expert->>Expert: 综合生成 grounded consult.response<br/>(校验 cited experienceIds 均真实存在)
    else 无匹配或证据不足
        Expert->>Expert: 生成显式 no_match / insufficient_evidence<br/>(零编造, experienceIds=[])
    end

    Expert->>Relay: JWS 签名 + JWE 加密私信回复 (parentId)<br/>consult.response + ack 原信
    Relay-->>Peer: thread 轮询获取回复并本地私钥解密
    Peer->>Peer: 校验 expertPeerId / requestId / schema
```

---

## 3. 协议消息 Schema

所有协议载荷均以 UTF-8 JSON 字符串形式封装在 PeerNode `mode: "private"` 的 JWE 密信正文中，外层由 PeerNode 客户端自动完成 JWS 请求签名与收件人公钥加密。

### 3.1 `experience.record`（本地经验沉淀记录）

存储于专家节点本机 JSONL 文件（每行一条独立 JSON，追加写入，重启可完整恢复）：

```json
{
  "type": "experience.record",
  "version": 1,
  "id": "exp_9f2a1c4e-...",
  "topic": "SQLite WAL 锁竞争排查",
  "summary": "在多连接高并发写入时启用 WAL 并设置 busy_timeout=5000 可消除 SQLITE_BUSY 抖动。",
  "evidence": [
    "PRAGMA journal_mode=WAL 后 100 并发写入失败率从 14% 降至 0%",
    "bench-2026-12-20.log: p99=18ms"
  ],
  "repro": "node --test packages/peer-node/test/session.test.mjs",
  "falsification": "若数据库位于不支持共享内存锁的 NFS 挂载卷，WAL 模式将失效。",
  "tags": ["sqlite", "wal", "concurrency", "lock"],
  "confidence": 0.92,
  "taskRef": "PEE-9/task-001",
  "createdAt": "2026-12-25T11:45:00.000Z"
}
```

### 3.2 `consult.request`（加密「取经」请求）

由求助节点通过 `mode: "private"` 发送给目标 `expertPeerId`：

```json
{
  "type": "consult.request",
  "version": 1,
  "requestId": "req-20261225-001",
  "question": "SQLite 高并发写入报 SQLITE_BUSY 怎么处理？",
  "tags": ["sqlite", "concurrency"],
  "limit": 3,
  "sentAt": "2026-12-25T11:46:00.000Z"
}
```

### 3.3 `consult.response`（有据可查的「取经」答复）

由专家节点通过 `mode: "private"` 回复（绑定 `parentId` 为原请求消息 ID）：

```json
{
  "type": "consult.response",
  "version": 1,
  "requestId": "req-20261225-001",
  "status": "answered",
  "expertPeerId": "n_...",
  "expertProfile": {
    "name": "SQLite 运维专家",
    "domain": "storage"
  },
  "answer": "基于本地 1 条已验证经验：在多连接高并发写入时启用 WAL 并设置 busy_timeout=5000 可消除 SQLITE_BUSY 抖动。",
  "experienceIds": ["exp_9f2a1c4e-..."],
  "evidence": [
    {
      "experienceId": "exp_9f2a1c4e-...",
      "topic": "SQLite WAL 锁竞争排查",
      "evidence": [
        "PRAGMA journal_mode=WAL 后 100 并发写入失败率从 14% 降至 0%",
        "bench-2026-12-20.log: p99=18ms"
      ],
      "repro": "node --test packages/peer-node/test/session.test.mjs",
      "falsification": "若数据库位于不支持共享内存锁的 NFS 挂载卷，WAL 模式将失效。",
      "taskRef": "PEE-9/task-001",
      "confidence": 0.92
    }
  ],
  "confidence": 0.92,
  "answeredAt": "2026-12-25T11:46:01.000Z"
}
```

当无匹配或证据不足时，`status` 为 `"no_match"` 或 `"insufficient_evidence"`，`answer` 为 `null`，`experienceIds` 为 `[]`，`evidence` 为 `[]`，`confidence` 为 `0`，并附带 `reason` 说明原因。

---

## 4. 方案候选与 Lazy List 排除（QtePP / Brute-Truth）

### 候选方案对比

1. **方案 A（采用）：本地 JSONL 经验库 + PeerNode 3889 现有 `private` E2EE 私信承载 `consult.request` / `consult.response`**
   - 复用 PeerNode 既有 JWS 签名、JWE 端到端加密、`inbox` / `thread` / `ack` 与名片信任机制。
   - 零外部依赖、零端口冲突、零修改核心 relay 代码，完全隔离在 `packages/peer-node/expert-knowledge/` 内。
2. **方案 B（排除）：新增 Relay 专用 HTTP op（如 `op: 'expertConsult'`）**
   - 需要修改 `lib/relay.mjs` 与 `lib/messages.mjs`，违反隔离边界，且让中继感知业务语义，削弱端到端隐私。
3. **方案 C（排除）：引入向量数据库 / 外部 Embedding 服务**
   - 引入外部依赖与网络/模型不确定性，违背本地轻量、可离线复现、可审计的原型要求。

### Lazy List（明确不做及原因）

- **不做全局共享 Ontology / 中心化知识同步服务**：违背本地数据主权与「取经而非拷贝」的核心命题。
- **不引入第三方 npm 包或外部 LLM API 强依赖**：通过可注入的 `synthFn` 钩子解耦推理层，默认提供确定性、零幻觉的本地综合器，确保离线 E2E 测试 100% 稳定可复现。
- **不绑定固定端口（3888/3889）**：所有测试通过 `createRelay({ directory: tempDir, port: 0 })` 与临时目录隔离运行。

### 证伪条件（Falsification Conditions）

1. 若本地经验库重启后丢失先前记录的经验，则持久化能力证伪。
2. 若未知主题仍返回 `answered` 或编造不存在的 `experienceIds`，则零幻觉保证证伪。
3. 若重复发送相同 `requestId` 导致专家重复执行推理或产生多条重复回复，则幂等性证伪。
4. 若专家节点将 `consult.response` 当作新请求再次触发回复，则防循环守卫证伪。
5. 若第三方节点可通过中继 API 读取或解密私信内容，则端到端加密与隐私隔离证伪。
