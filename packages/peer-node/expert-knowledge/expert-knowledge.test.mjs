import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRelay } from '../lib/http.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import {
  CONSULT_RESPONSE_TYPE,
  createExpertKnowledgeNode,
  createLocalKnowledgeStore,
  consultExpert,
} from './index.mjs'

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peernode-pee9-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function setupEphemeralCluster(t) {
  const dir = makeTempDir(t)
  const relayDir = join(dir, 'relay-db')
  const relay = await createRelay({ directory: relayDir, port: 0 })
  t.after(() => relay.close())

  async function spawnPeer(name, skills = [], tools = []) {
    const client = await connect(relay.url, await createIdentity())
    await client.join({ name, kind: 'bot', origin: `${name}-workspace`, skills, tools })
    return client
  }

  const [expertClient, peerClient, thirdPartyClient] = await Promise.all([
    spawnPeer('SQLite专家Bot', ['sqlite', '并发排查'], ['sqlite3', 'node']),
    spawnPeer('业务协作Bot', ['后端开发'], ['node']),
    spawnPeer('第三方旁观Bot', ['观察'], []),
  ])

  // Establish mutual peer cards between expert and peer; third-party is outside the consult.
  await peerClient.call({ op: 'meet', target: expertClient.id })
  await expertClient.call({ op: 'meet', target: peerClient.id })
  await thirdPartyClient.call({ op: 'meet', target: expertClient.id })
  await expertClient.call({ op: 'meet', target: thirdPartyClient.id })

  return { dir, relay, expertClient, peerClient, thirdPartyClient }
}

test('1. local knowledge store persists operational experiences across reload and ranks by lexical + tag relevance', t => {
  const dir = makeTempDir(t)
  const storePath = join(dir, 'expert-knowledge.jsonl')

  const store1 = createLocalKnowledgeStore({ filePath: storePath })
  const expSqlite = store1.recordExperience({
    topic: 'SQLite WAL 锁竞争排查',
    summary: '多连接高并发写入时启用 PRAGMA journal_mode=WAL 并设置 busy_timeout=5000 可消除 SQLITE_BUSY 抖动。',
    evidence: [
      'PRAGMA journal_mode=WAL 后 100 并发写入失败率从 14% 降至 0%',
      'bench-2026-12-20.log: p99=18ms',
    ],
    repro: 'node --test packages/peer-node/test/session.test.mjs',
    falsification: '若数据库位于不支持共享内存锁的 NFS 挂载卷，WAL 模式会失效。',
    tags: ['sqlite', 'wal', 'concurrency', 'lock'],
    confidence: 0.94,
    taskRef: 'PEE-9/task-sqlite-wal',
  })

  const expDocker = store1.recordExperience({
    topic: 'Docker 多阶段构建缓存失效',
    summary: '将 package-lock.json 与 npm ci 放在源码 COPY 之前可稳定命中依赖层缓存。',
    evidence: ['CI 构建耗时从 4m12s 降至 38s'],
    tags: ['docker', 'cache', 'ci'],
    confidence: 0.88,
    taskRef: 'PEE-9/task-docker-cache',
  })

  assert.equal(store1.size, 2)

  // Reload from disk in a brand new store instance.
  const store2 = createLocalKnowledgeStore({ filePath: storePath })
  assert.equal(store2.size, 2)
  assert.deepEqual(store2.getExperience(expSqlite.id), expSqlite)
  assert.deepEqual(store2.getExperience(expDocker.id), expDocker)

  const hits = store2.queryExperiences({
    question: 'SQLite 高并发写入出现 SQLITE_BUSY 锁竞争怎么排查？',
    tags: ['sqlite'],
    limit: 2,
  })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, expSqlite.id)
  assert.ok(hits[0].score >= 0.4)
  assert.deepEqual(hits[0].matchedTags, ['sqlite'])
})

test('2. E2E signed/E2EE private consult.request returns grounded consult.response citing exact experienceIds + evidence', async t => {
  const { dir, expertClient, peerClient } = await setupEphemeralCluster(t)
  const store = createLocalKnowledgeStore({ filePath: join(dir, 'expert.jsonl') })
  const exp = store.recordExperience({
    topic: 'SQLite WAL 锁竞争排查',
    summary: '开启 WAL 模式并设置 busy_timeout=5000，避免多连接并发写入触发 SQLITE_BUSY。',
    evidence: [
      '实测 100 并发写入失败率由 14% 降至 0%',
      'session.test.mjs 压测 p99=18ms',
    ],
    repro: 'node --test packages/peer-node/test/session.test.mjs',
    falsification: '在无共享内存锁的 NFS 文件系统上 WAL 不适用。',
    tags: ['sqlite', 'wal', 'concurrency'],
    confidence: 0.93,
    taskRef: 'INC-2026-409',
  })

  const expertNode = createExpertKnowledgeNode({
    client: expertClient,
    store,
    expertProfile: { name: 'SQLite 运维专家', domain: 'storage' },
  })
  expertNode.start({ pollIntervalMs: 20 })
  t.after(() => expertNode.stop())

  const result = await consultExpert({
    client: peerClient,
    expertPeerId: expertClient.id,
    question: 'SQLite 并发写入报 SQLITE_BUSY 应该怎么处理？',
    tags: ['sqlite', 'concurrency'],
    requestId: 'req-e2e-sqlite-001',
    waitMs: 5000,
    pollIntervalMs: 20,
  })

  assert.equal(result.timedOut, false)
  assert.equal(result.status, 'answered')
  assert.equal(result.requestId, 'req-e2e-sqlite-001')
  assert.equal(result.response.type, CONSULT_RESPONSE_TYPE)
  assert.equal(result.response.expertPeerId, expertClient.id)
  assert.deepEqual(result.response.experienceIds, [exp.id])
  assert.equal(result.response.evidence.length, 1)
  assert.equal(result.response.evidence[0].experienceId, exp.id)
  assert.deepEqual(result.response.evidence[0].evidence, exp.evidence)
  assert.equal(result.response.evidence[0].taskRef, 'INC-2026-409')
  assert.equal(result.response.confidence, 0.93)
  assert.ok(result.response.answer.includes(exp.id))
})

test('3. falsification: unknown topic returns explicit no_match without hallucination, and fabricated synth IDs are rejected', async t => {
  const { dir, expertClient, peerClient } = await setupEphemeralCluster(t)
  const store = createLocalKnowledgeStore({ filePath: join(dir, 'expert-neg.jsonl') })
  store.recordExperience({
    topic: 'SQLite WAL 锁竞争排查',
    summary: '启用 WAL 与 busy_timeout=5000。',
    evidence: ['压测日志 verified'],
    tags: ['sqlite', 'wal'],
    confidence: 0.9,
    taskRef: 'TASK-1',
  })
  store.recordExperience({
    topic: 'Redis 热点 Key 拆分',
    summary: '对热点 Key 做分片前缀。',
    evidence: [], // Intentionally empty evidence -> insufficient_evidence
    tags: ['redis', 'hotkey'],
    confidence: 0.85,
    taskRef: 'TASK-2',
  })

  const expertNode = createExpertKnowledgeNode({
    client: expertClient,
    store,
    expertProfile: { name: '存储专家' },
  })
  expertNode.start({ pollIntervalMs: 20 })
  t.after(() => expertNode.stop())

  // 3a: Completely unknown topic -> explicit no_match, zero fabrication.
  const unknown = await consultExpert({
    client: peerClient,
    expertPeerId: expertClient.id,
    question: '量子力学中薛定谔方程如何计算氦原子基态波函数？',
    tags: ['quantum', 'physics'],
    requestId: 'req-unknown-001',
    waitMs: 5000,
    pollIntervalMs: 20,
  })
  assert.equal(unknown.status, 'no_match')
  assert.equal(unknown.response.answer, null)
  assert.deepEqual(unknown.response.experienceIds, [])
  assert.deepEqual(unknown.response.evidence, [])
  assert.equal(unknown.response.confidence, 0)

  // 3b: Matched record with empty evidence -> explicit insufficient_evidence.
  const weak = await consultExpert({
    client: peerClient,
    expertPeerId: expertClient.id,
    question: 'Redis 热点 Key 怎么拆分？',
    tags: ['redis'],
    requestId: 'req-weak-001',
    waitMs: 5000,
    pollIntervalMs: 20,
  })
  assert.equal(weak.status, 'insufficient_evidence')
  assert.equal(weak.response.answer, null)
  assert.deepEqual(weak.response.experienceIds, [])

  await expertNode.stop()

  // 3c: Rogue synthesizer fabricating a non-existent experienceId is blocked.
  const rogueNode = createExpertKnowledgeNode({
    client: expertClient,
    store,
    expertProfile: { name: '存储专家' },
    synthFn: async () => ({
      answer: '伪造结论',
      experienceIds: ['exp_hallucinated_999'],
    }),
  })
  rogueNode.start({ pollIntervalMs: 20 })
  t.after(() => rogueNode.stop())

  const blocked = await consultExpert({
    client: peerClient,
    expertPeerId: expertClient.id,
    question: 'SQLite WAL 锁竞争',
    tags: ['sqlite'],
    requestId: 'req-rogue-001',
    waitMs: 5000,
    pollIntervalMs: 20,
  })
  assert.equal(blocked.status, 'insufficient_evidence')
  assert.equal(blocked.response.answer, null)
  assert.deepEqual(blocked.response.experienceIds, [])
})

test('4. falsification: duplicate requestId is idempotent and consult.response does NOT trigger recursive loop', async t => {
  const { dir, expertClient, peerClient } = await setupEphemeralCluster(t)
  const store = createLocalKnowledgeStore({ filePath: join(dir, 'expert-idem.jsonl') })
  const exp = store.recordExperience({
    topic: 'PeerNode E2EE 密钥轮换',
    summary: '通过加密身份备份文件迁移私钥，保持节点 n_ 地址不变。',
    evidence: ['identity.test.mjs 密钥导出/恢复校验通过'],
    tags: ['peernode', 'e2ee', 'identity'],
    confidence: 0.95,
    taskRef: 'TASK-E2EE-1',
  })

  let synthCalls = 0
  const expertNode = createExpertKnowledgeNode({
    client: expertClient,
    store,
    expertProfile: { name: '安全专家' },
    synthFn: async ({ matches }) => {
      synthCalls++
      return {
        answer: `采用已验证方案 [${matches[0].id}]：${matches[0].summary}`,
        experienceIds: [matches[0].id],
      }
    },
  })

  // First consult request sent by peer.
  const reqPayload = {
    type: 'consult.request',
    version: 1,
    requestId: 'req-idem-001',
    question: 'PeerNode E2EE 私钥如何迁移而不改变节点地址？',
    tags: ['peernode', 'e2ee'],
    limit: 3,
    sentAt: new Date().toISOString(),
  }

  const firstSend = await peerClient.send({
    mode: 'private',
    to: [expertClient.id],
    text: JSON.stringify(reqPayload),
    requestId: 'transport-idem-a',
  })
  const firstPoll = await expertNode.pollOnce()
  assert.equal(firstPoll.length, 1)
  assert.equal(firstPoll[0].action, 'replied')
  assert.equal(firstPoll[0].response.experienceIds[0], exp.id)
  assert.equal(synthCalls, 1)

  // Duplicate protocol requestId arriving in a second distinct PeerNode message.
  await peerClient.send({
    mode: 'private',
    to: [expertClient.id],
    text: JSON.stringify(reqPayload),
    requestId: 'transport-idem-b',
  })
  const dupPoll = await expertNode.pollOnce()
  assert.equal(dupPoll.length, 1)
  assert.equal(dupPoll[0].action, 'duplicate')
  assert.equal(dupPoll[0].duplicate, true)
  assert.equal(synthCalls, 1, 'duplicate requestId must not re-run synthesizer')
  assert.equal(expertNode.metrics.duplicates, 1)

  const sentBeforeLoop = (await expertClient.call({ op: 'feed', view: 'sent' })).messages.length
  assert.equal(sentBeforeLoop, 1, 'expert must have sent exactly one reply')

  // Anti-loop test: send a consult.response and a receipt directly to the expert.
  await peerClient.send({
    mode: 'private',
    to: [expertClient.id],
    parentId: firstSend.message.id,
    text: JSON.stringify(firstPoll[0].response),
    requestId: 'transport-loop-resp',
  })
  await peerClient.send({
    mode: 'private',
    to: [expertClient.id],
    text: JSON.stringify({ type: 'consult.ack', requestId: 'req-idem-001', isReceipt: true }),
    requestId: 'transport-loop-ack',
  })

  const loopPoll = await expertNode.pollOnce()
  assert.equal(loopPoll.length, 2)
  assert.deepEqual(
    loopPoll.map(r => r.reason),
    ['anti_loop_response_or_receipt', 'anti_loop_response_or_receipt']
  )
  assert.equal(expertNode.metrics.ignoredAntiLoop, 2)
  assert.equal(synthCalls, 1, 'response/receipt must never trigger synthesis')

  const sentAfterLoop = (await expertClient.call({ op: 'feed', view: 'sent' })).messages.length
  assert.equal(sentAfterLoop, 1, 'response/receipt must never trigger an outgoing reply')
})

test('5. falsification: third-party node cannot read or decrypt the E2EE private consult', async t => {
  const { dir, expertClient, peerClient, thirdPartyClient } = await setupEphemeralCluster(t)
  const store = createLocalKnowledgeStore({ filePath: join(dir, 'expert-e2ee.jsonl') })
  store.recordExperience({
    topic: '内部发布回滚口令流程',
    summary: '仅在双人复核通过后执行 release-rollback.sh --verify。',
    evidence: ['ops-audit-2026-12.log'],
    tags: ['release', 'rollback'],
    confidence: 0.91,
    taskRef: 'SEC-88',
  })

  const expertNode = createExpertKnowledgeNode({
    client: expertClient,
    store,
    expertProfile: { name: '发布安全专家' },
  })
  expertNode.start({ pollIntervalMs: 20 })
  t.after(() => expertNode.stop())

  const consultResult = await consultExpert({
    client: peerClient,
    expertPeerId: expertClient.id,
    question: '内部发布回滚流程怎么执行？',
    tags: ['release', 'rollback'],
    requestId: 'req-secret-001',
    waitMs: 5000,
    pollIntervalMs: 20,
  })
  assert.equal(consultResult.status, 'answered')

  // 5a: Third-party cannot fetch the private thread or individual messages from the relay.
  await assert.rejects(
    thirdPartyClient.call({ op: 'thread', id: consultResult.messageId }),
    /不存在或不可见/
  )
  await assert.rejects(
    thirdPartyClient.call({ op: 'message', id: consultResult.replyMessageId }),
    /不存在或不可见/
  )

  // 5b: Third-party sees zero private consult messages in its feeds.
  const allFeed = await thirdPartyClient.call({ op: 'feed', view: 'all' })
  const privateFeed = await thirdPartyClient.call({ op: 'feed', view: 'private' })
  assert.equal(allFeed.messages.some(m => m.id === consultResult.messageId || m.id === consultResult.replyMessageId), false)
  assert.equal(privateFeed.messages.length, 0)

  // 5c: Even if raw JWE ciphertext leaks, third-party private key CANNOT decrypt it.
  const peerThread = await peerClient.call({ op: 'thread', id: consultResult.messageId })
  assert.ok(peerThread.message.sealed, 'request must be JWE-sealed')
  assert.ok(peerThread.replies[0].sealed, 'response must be JWE-sealed')

  await assert.rejects(thirdPartyClient.read(peerThread.message))
  await assert.rejects(thirdPartyClient.read(peerThread.replies[0]))
})
