import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelay } from '../../lib/http.mjs'
import { connect } from '../../web/client.js'
import { createIdentity } from '../../web/identity.js'
import {
  RECEIPT_SCHEMA,
  createMemorySessionStore,
  emitReceipt,
  registerBot,
  resolveSession,
  runTurn,
} from './index.mjs'
import { createPlazaTriage } from './triage.mjs'

async function withIsolatedRelay(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pee1-relay-'))
  const relay = await createRelay({ directory: dir, port: 0 })
  try {
    await fn({ url: relay.url, dir })
  } finally {
    await relay.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('Entry A: 1:1 DM -> registerBot (runtime & v1 compat) -> resolveSession -> runTurn (3 tools) -> emitReceipt', async () => {
  await withIsolatedRelay(async ({ url }) => {
    const humanId = await createIdentity()
    const codexId = await createIdentity()
    const legacyId = await createIdentity()

    const human = await connect(url, humanId, { session: 'human-earth' })
    const codex = await connect(url, codexId, { session: 'codex-bot' })
    const legacy = await connect(url, legacyId, { session: 'legacy-v1' })

    // 1. registerBot with runtime='earth' (human) and runtime='codex' (bot) + office + ownerPeerId
    const hReg = await registerBot(human, {
      name: '尼卡', kind: 'human', runtime: 'earth', office: '总执政官',
    })
    assert.equal(hReg.runtime, 'earth')
    assert.equal(hReg.office, '总执政官')

    const cReg = await registerBot(codex, {
      name: 'Codex 工程官', kind: 'bot', runtime: 'codex', office: '工程官',
      ownerPeerId: hReg.peerId, skills: ['Node.js', '测试验证'], tools: ['git', 'npm'],
    })
    assert.equal(cReg.runtime, 'codex')
    assert.equal(cReg.office, '工程官')
    assert.equal(cReg.ownerPeerId, hReg.peerId)

    // v1 backward compatibility: legacy free-text runtime without office/ownerPeerId
    const legJoined = await legacy.join({
      name: '旧版平板节点', kind: 'bot', env: 'local', origin: '平板', runtime: 'Codex CLI',
    })
    assert.equal(legJoined.node.name, '旧版平板节点')
    assert.equal(legJoined.node.runtime, 'Codex CLI')

    // Meet peers and send 1:1 DM with issueId + continuous DM without issueId
    await human.call({ op: 'meet', target: cReg.peerId })
    await codex.call({ op: 'meet', target: hReg.peerId })
    await codex.call({ op: 'meet', target: legacyId.id })

    const dmIssue1 = await human.send({
      mode: 'private', channel: 'plaza', to: [cReg.peerId],
      text: JSON.stringify({ issueId: 'PEE-101', text: '请查目录并完成单测' }),
    })
    const dmIssue2 = await human.send({
      mode: 'private', channel: 'plaza', to: [cReg.peerId],
      text: JSON.stringify({ issueId: 'PEE-102', text: '独立工单不可串单' }),
    })
    const dmChat1 = await human.send({ mode: 'private', channel: 'plaza', to: [cReg.peerId], text: '日常私聊第一句' })
    const dmChat2 = await human.send({ mode: 'private', channel: 'plaza', to: [cReg.peerId], text: '日常私聊第二句' })

    const store = createMemorySessionStore()
    const env1 = { ...dmIssue1.message, text: await codex.read(dmIssue1.message) }
    const env2 = { ...dmIssue2.message, text: await codex.read(dmIssue2.message) }
    const chatEnv1 = { ...dmChat1.message, text: await codex.read(dmChat1.message) }
    const chatEnv2 = { ...dmChat2.message, text: await codex.read(dmChat2.message) }

    const s1 = resolveSession(env1, store)
    const s2 = resolveSession(env2, store)
    const sc1 = resolveSession(chatEnv1, store)
    const sc2 = resolveSession(chatEnv2, store)

    assert.equal(s1.sessionKey, 'issue:PEE-101')
    assert.equal(s2.sessionKey, 'issue:PEE-102')
    assert.notEqual(s1.sessionId, s2.sessionId, 'Different issueIds must have isolated sessions')
    assert.equal(sc1.sessionKey, `dm:${hReg.peerId}`)
    assert.equal(sc1.sessionId, sc2.sessionId, 'Consecutive DMs from same sender must reuse session')

    // 3. runTurn with injected 3 standard tools + concurrent serialization + idempotency
    let execCount = 0
    const orderLog = []
    const bridgeEvents = []

    const turnOutcome = await runTurn(s1, env1, {
      client: codex,
      store,
      executor: async ({ tools, session }) => {
        execCount++
        const dir = await tools.peernode_directory({ runtime: 'earth' })
        assert.ok(dir.nodes.some(n => n.id === hReg.peerId), 'peernode_directory should find earth node')
        const v1Dir = await tools.peernode_directory({ runtime: 'Codex CLI' })
        assert.ok(v1Dir.nodes.some(n => n.id === legacyId.id), 'v1 free-text runtime node must remain discoverable')
        return {
          status: 'completed',
          summary: `已完成 ${session.sessionKey} 核查`,
          artifacts: ['/tmp/pee1-report.txt'],
        }
      },
    })
    assert.equal(turnOutcome.status, 'completed')
    assert.equal(turnOutcome.duplicate, false)

    // Duplicate delivery of env1 must NOT execute executor again
    const dupOutcome = await runTurn(s1, env1, {
      client: codex, store, executor: async () => { execCount++; return { status: 'should_not_run' } },
    })
    assert.equal(dupOutcome.duplicate, true)
    assert.equal(execCount, 1, 'Duplicate message must not re-run executor')

    // Concurrent DMs on same session must serialize cleanly
    await Promise.all([
      runTurn(sc1, chatEnv1, {
        client: codex, store,
        executor: async () => { orderLog.push('start1'); await new Promise(r => setTimeout(r, 30)); orderLog.push('end1'); return { status: 'ok', summary: 'r1' } },
      }),
      runTurn(sc2, chatEnv2, {
        client: codex, store,
        executor: async () => { orderLog.push('start2'); orderLog.push('end2'); return { status: 'ok', summary: 'r2' } },
      }),
    ])
    assert.deepEqual(orderLog, ['start1', 'end1', 'start2', 'end2'], 'Same-session concurrent turns must serialize')

    // 4. emitReceipt -> verifiable receipt delivered to 3889 + bridge callback + ack
    const recRes = await emitReceipt(codex, env1, turnOutcome, {
      bridge: async receipt => { bridgeEvents.push(receipt); return { bridged: true } },
    })
    assert.equal(recRes.receipt.schema, RECEIPT_SCHEMA)
    assert.equal(recRes.receipt.originalMessageId, env1.id)
    assert.equal(recRes.receipt.responsibleNode, cReg.peerId)
    assert.deepEqual(recRes.receipt.artifacts, ['/tmp/pee1-report.txt'])
    assert.equal(recRes.acked, true)
    assert.equal(bridgeEvents.length, 1)

    // Verify human received and can decrypt the receipt, and feeding receipt back into runTurn does NOT loop
    const humanInbox = await human.call({ op: 'inbox', includeAcked: true })
    const receiptMsg = humanInbox.messages.find(m => m.id === recRes.message.id)
    assert.ok(receiptMsg, 'Human must receive receipt in 3889 inbox')
    const decryptedReceipt = JSON.parse(await human.read(receiptMsg))
    assert.equal(decryptedReceipt.originalMessageId, env1.id)

    const loopRes = await runTurn(s1, { ...receiptMsg, text: JSON.stringify(decryptedReceipt) }, {
      client: human, store, executor: async () => { throw new Error('Must not loop on receipt!') },
    })
    assert.equal(loopRes.status, 'skipped_loop')
  })
})

test('Entry B & Negative Cases: # 全体大厅 triage -> 1:1 DM -> runTurn -> emitReceipt + unmatched/offline fallback + anti-loop', async () => {
  await withIsolatedRelay(async ({ url }) => {
    const human = await connect(url, await createIdentity(), { session: 'human' })
    const triageBot = await connect(url, await createIdentity(), { session: 'triage' })
    const fallbackBot = await connect(url, await createIdentity(), { session: 'fallback' })
    const engBot = await connect(url, await createIdentity(), { session: 'eng' })
    const offlineSecBot = await connect(url, await createIdentity(), { session: 'sec' })
    const unrelatedBot = await connect(url, await createIdentity(), { session: 'unrelated' })

    const hReg = await registerBot(human, { name: '尼卡', kind: 'human', runtime: 'earth', office: '总执政官' })
    await registerBot(triageBot, { name: '大厅分拣官', runtime: 'freehand', office: '总调度官' })
    const fbReg = await registerBot(fallbackBot, { name: '兜底值班官', runtime: 'grok-bot', office: '信使官' })
    const engReg = await registerBot(engBot, {
      name: '后端工程官', runtime: 'codex', office: '工程官', skills: ['SQLite', 'Node.js'], tools: ['git'],
    })
    const secReg = await registerBot(offlineSecBot, {
      name: '安全复核官', runtime: 'claude-code', office: '复核官', skills: ['安全审计'], online: false,
    })
    const unReg = await registerBot(unrelatedBot, {
      name: '无关画画官', runtime: 'tobs', office: '博物官', skills: ['水彩画'],
    })

    // Ensure triageBot knows all peers in directory
    for (const peerId of [hReg.peerId, fbReg.peerId, engReg.peerId, secReg.peerId, unReg.peerId]) {
      await triageBot.call({ op: 'meet', target: peerId })
    }

    const triage = createPlazaTriage({ client: triageBot, fallbackPeerId: fbReg.peerId })

    // Case B1: Public # 全体大厅 message matching online 工程官 -> 1:1 DM only (no broadcast storm)
    const pub1 = await human.send({
      mode: 'public', channel: 'plaza', subject: '工程官排查 SQLite 锁表',
      text: '请工程官使用 git 排查 SQLite 写入锁问题',
    })
    const r1 = await triage.handlePublicMessage(pub1.message)
    assert.equal(r1.action, 'dispatched')
    assert.equal(r1.targetPeerId, engReg.peerId)
    assert.equal(r1.receipt.responsibleNode, engReg.peerId)

    // Unrelated bot received ZERO messages
    const unInbox = await unrelatedBot.call({ op: 'inbox', includeAcked: true })
    assert.equal(unInbox.messages.length, 0, 'Unrelated bot must NOT be woken by plaza broadcast')

    // Eng bot receives 1:1 DM -> runTurn -> emitReceipt back to original sender (human)
    const engInbox = await engBot.call({ op: 'inbox', includeAcked: false })
    assert.equal(engInbox.messages.length, 1)
    const fwdText = await engBot.read(engInbox.messages[0])
    const fwdParsed = JSON.parse(fwdText)
    assert.equal(fwdParsed.issueId, r1.issueId)

    const engStore = createMemorySessionStore()
    const engEnv = { ...engInbox.messages[0], text: fwdText, replyTo: fwdParsed.originalSender }
    const engSess = resolveSession(engEnv, engStore)
    assert.equal(engSess.sessionKey, `issue:${r1.issueId}`)
    const engOutcome = await runTurn(engSess, engEnv, {
      client: engBot, store: engStore,
      executor: async () => ({ status: 'resolved', summary: 'SQLite WAL 锁排查完成', artifacts: ['sqlite-fix.patch'] }),
    })
    const engReceipt = await emitReceipt(engBot, engEnv, engOutcome)
    assert.equal(engReceipt.receipt.status, 'resolved')
    assert.equal(engReceipt.acked, true)

    // Duplicate public message to triage must NOT re-dispatch
    const dupTriage = await triage.handlePublicMessage(pub1.message)
    assert.equal(dupTriage.action, 'skipped_duplicate')

    // Thread reply / receipt fed back into triage must NOT loop
    const loopTriage = await triage.handlePublicMessage({ ...pub1.message, id: 'reply-id-1', parentId: pub1.message.id })
    assert.equal(loopTriage.action, 'skipped_loop')

    // Case B2 (Negative): Matched bot (安全复核官) is OFFLINE -> fallbackPeerId + fallback_offline receipt
    const pubOffline = await human.send({
      mode: 'public', channel: 'plaza', subject: '复核官安全审计',
      text: '请复核官做一次安全审计检查',
    })
    const rOffline = await triage.handlePublicMessage(pubOffline.message)
    assert.equal(rOffline.action, 'fallback_offline')
    assert.equal(rOffline.intendedTarget, secReg.peerId)
    assert.equal(rOffline.fallbackPeerId, fbReg.peerId)
    assert.equal(rOffline.receipt.status, 'fallback_offline')

    // Case B3 (Negative): Completely unmatched public message -> fallbackPeerId + fallback_unmatched receipt
    const pubUnmatched = await human.send({
      mode: 'public', channel: 'plaza', subject: '火星殖民预算',
      text: '谁来算一下 2050 年火星土豆种植成本',
    })
    const rUnmatched = await triage.handlePublicMessage(pubUnmatched.message)
    assert.equal(rUnmatched.action, 'fallback_unmatched')
    assert.equal(rUnmatched.fallbackPeerId, fbReg.peerId)
    assert.equal(rUnmatched.receipt.status, 'fallback_unmatched')

    // Fallback bot actually received both fallback DMs
    const fbInbox = await fallbackBot.call({ op: 'inbox', includeAcked: false })
    assert.equal(fbInbox.messages.length, 2)
  })
})
