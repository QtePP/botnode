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
  STANDARD_TOOL_ALIASES,
  createCodexExecutor,
  createMemorySessionStore,
  emitReceipt,
  registerBot,
  resolveSession,
  runTurn,
} from './index.mjs'
import { createPlazaTriage, handleDirectMessageOwner } from './triage.mjs'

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

test('Entry A: 1:1 DM -> registerBot (runtime & v1 compat) -> resolveSession -> runTurn (3 tools + metrics) -> emitReceipt + no relay wake loop', async () => {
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
    assert.deepEqual(cReg.capabilities.skills, ['Node.js', '测试验证'])

    // Re-registering existing bot updates office/skills without losing identity
    const cReReg = await registerBot(codex, {
      name: 'Codex 工程官', kind: 'bot', runtime: 'codex', office: '首席工程官',
      ownerPeerId: hReg.peerId, skills: ['Node.js', '测试验证', 'SQLite'], tools: ['git', 'npm'],
    })
    assert.equal(cReReg.created, false)
    assert.equal(cReReg.office, '首席工程官')
    assert.ok(cReReg.capabilities.skills.includes('SQLite'))

    // v1 backward compatibility: legacy free-text runtime without office/ownerPeerId
    const legJoined = await legacy.join({
      name: '旧版平板节点', kind: 'bot', env: 'local', origin: '平板', runtime: 'Codex CLI',
    })
    assert.equal(legJoined.node.name, '旧版平板节点')
    assert.equal(legJoined.node.runtime, 'Codex CLI')

    // Meet peers and send 1:1 DM with issueId + continuous DM without issueId
    await human.call({ op: 'meet', target: cReg.peerId })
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

    // 3. runTurn with injected 3 standard tools + Harness Tax metrics + concurrent serialization + idempotency
    let execCount = 0
    const orderLog = []
    const bridgeEvents = []

    assert.equal(STANDARD_TOOL_ALIASES.peernode_directory, 'node_list')

    const turnOutcome = await runTurn(s1, env1, {
      client: codex,
      store,
      executor: async ({ tools, session }) => {
        execCount++
        assert.equal(typeof tools.peernode_directory, 'function')
        assert.equal(typeof tools.peernode_send, 'function')
        assert.equal(typeof tools.peernode_reply, 'function')
        const dir = await tools.peernode_directory({ runtime: 'earth' })
        assert.ok(dir.nodes.some(n => n.id === hReg.peerId), 'peernode_directory should find earth node')
        const v1Dir = await tools.peernode_directory({ runtime: 'Codex CLI' })
        assert.ok(v1Dir.nodes.some(n => n.id === legacyId.id), 'v1 free-text runtime node must remain discoverable')
        return {
          status: 'completed',
          summary: `已完成 ${session.sessionKey} 核查`,
          artifacts: ['/tmp/pee1-report.txt'],
          usage: { input_tokens: 120, cached_input_tokens: 80, output_tokens: 45 },
        }
      },
    })
    assert.equal(turnOutcome.status, 'completed')
    assert.equal(turnOutcome.duplicate, false)
    assert.equal(turnOutcome.metrics.toolCalls, 2)
    assert.equal(turnOutcome.metrics.mountedToolCount, 3)
    assert.equal(turnOutcome.metrics.usage.input_tokens, 120)

    // createCodexExecutor seam reuses runCodexTurn contract
    const codexExec = createCodexExecutor({
      runner: async ({ messages }) => ({
        reply: `ack:${messages[0].id}`,
        summary: 'codex seam ok',
        next: '',
        model: 'gpt-5-codex',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    })
    const s2Outcome = await runTurn(s2, env2, { client: codex, store, executor: codexExec })
    assert.equal(s2Outcome.status, 'completed')
    assert.equal(s2.checkpoint.summary, 'codex seam ok')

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
    assert.equal(recRes.receipt.originalSeq, env1.seq)
    assert.equal(recRes.receipt.responsibleNode, cReg.peerId)
    assert.deepEqual(recRes.receipt.artifacts, ['/tmp/pee1-report.txt'])
    assert.equal(recRes.receipt.metrics.mountedToolCount, 3)
    assert.equal(recRes.acked, true)
    assert.equal(bridgeEvents.length, 1)

    // Verify human received and can decrypt the receipt, and relay wake() does NOT wake on receipt!
    const humanInbox = await human.call({ op: 'inbox', includeAcked: true })
    const receiptMsg = humanInbox.messages.find(m => m.id === recRes.message.id)
    assert.ok(receiptMsg, 'Human must receive receipt in 3889 inbox')
    assert.equal(receiptMsg.receipt, true, 'Relay must tag receipt delivery')
    assert.equal((await human.wake()).status, 'sleeping', 'Relay wake() must NEVER wake on a receipt')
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
    assert.equal(secReg.node.online, false, 'online: false must leave node genuinely offline on relay')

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
    assert.equal(r1.receipt.originalMessageId, pub1.message.id)
    assert.equal(r1.receipt.originalSeq, pub1.message.seq)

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
    const engEnv = {
      ...engInbox.messages[0],
      text: fwdText,
      replyTo: fwdParsed.originalSender,
      originalMessageId: fwdParsed.originalMessageId,
      originalSeq: fwdParsed.originalSeq,
    }
    const engSess = resolveSession(engEnv, engStore)
    assert.equal(engSess.sessionKey, `issue:${r1.issueId}`)
    const engOutcome = await runTurn(engSess, engEnv, {
      client: engBot, store: engStore,
      executor: async () => ({ status: 'resolved', summary: 'SQLite WAL 锁排查完成', artifacts: ['sqlite-fix.patch'] }),
    })
    const engReceipt = await emitReceipt(engBot, engEnv, engOutcome)
    assert.equal(engReceipt.receipt.status, 'resolved')
    assert.equal(engReceipt.receipt.originalMessageId, pub1.message.id)
    assert.equal(engReceipt.receipt.originalSeq, pub1.message.seq)
    assert.equal(engReceipt.receipt.responsibleNode, engReg.peerId)
    assert.equal(engReceipt.acked, true)

    // Human receives BOTH the triage dispatch receipt and the final execution receipt, and never wakes on either
    const humanInbox = await human.call({ op: 'inbox', includeAcked: false })
    assert.equal(humanInbox.messages.length, 2)
    assert.equal((await human.wake()).status, 'sleeping')

    // Duplicate public message to triage must NOT re-dispatch
    const dupTriage = await triage.handlePublicMessage(pub1.message)
    assert.equal(dupTriage.action, 'skipped_duplicate')

    // Thread reply / receipt / triage forward fed back into triage must NOT loop
    const loopReply = await triage.handlePublicMessage({ ...pub1.message, id: 'reply-id-1', parentId: pub1.message.id })
    assert.equal(loopReply.action, 'skipped_loop')
    const loopReceipt = await triage.handlePublicMessage({
      ...pub1.message, id: 'receipt-id-1', text: JSON.stringify(r1.receipt),
    })
    assert.equal(loopReceipt.action, 'skipped_loop')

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
    assert.equal(rOffline.receipt.responsibleNode, fbReg.peerId)

    // Case B3 (Negative): Completely unmatched public message -> fallbackPeerId + fallback_unmatched receipt
    const pubUnmatched = await human.send({
      mode: 'public', channel: 'plaza', subject: '火星殖民预算',
      text: '谁来算一下 2050 年火星土豆种植成本',
    })
    const rUnmatched = await triage.handlePublicMessage(pubUnmatched.message)
    assert.equal(rUnmatched.action, 'fallback_unmatched')
    assert.equal(rUnmatched.fallbackPeerId, fbReg.peerId)
    assert.equal(rUnmatched.receipt.status, 'fallback_unmatched')
    assert.equal(rUnmatched.receipt.responsibleNode, fbReg.peerId)

    // Fallback bot actually received both fallback DMs AND can runTurn on them without being loop-skipped
    const fbInbox = await fallbackBot.call({ op: 'inbox', includeAcked: false })
    assert.equal(fbInbox.messages.length, 2)
    const fbStore = createMemorySessionStore()
    const fbFirstText = await fallbackBot.read(fbInbox.messages[0])
    const fbFirstEnv = { ...fbInbox.messages[0], text: fbFirstText }
    const fbSess = resolveSession(fbFirstEnv, fbStore)
    const fbTurn = await runTurn(fbSess, fbFirstEnv, {
      client: fallbackBot, store: fbStore,
      executor: async () => ({ status: 'acknowledged_fallback', summary: '兜底值班官已登记并转人工跟踪' }),
    })
    assert.equal(fbTurn.status, 'acknowledged_fallback')
  })
})

test('Entry C: Subscribed public channel + E2EE DM owner fallback both close with verifiable receipts', async () => {
  await withIsolatedRelay(async ({ url }) => {
    const human = await connect(url, await createIdentity(), { session: 'human' })
    const triageBot = await connect(url, await createIdentity(), { session: 'triage' })
    const fallbackBot = await connect(url, await createIdentity(), { session: 'fallback' })
    const engBot = await connect(url, await createIdentity(), { session: 'eng' })

    const hReg = await registerBot(human, { name: '尼卡', kind: 'human', runtime: 'earth', office: '总执政官' })
    await registerBot(triageBot, { name: '调度节点', runtime: 'freehand', office: '总调度官' })
    const fbReg = await registerBot(fallbackBot, { name: '兜底节点', runtime: 'grok-bot', office: '信使官' })
    const engReg = await registerBot(engBot, {
      name: '前端工程官', runtime: 'codex', office: '工程官', skills: ['Playwright', 'CSS'],
    })

    for (const peerId of [hReg.peerId, fbReg.peerId, engReg.peerId]) {
      await triageBot.call({ op: 'meet', target: peerId })
    }
    await human.call({ op: 'meet', target: engReg.peerId })
    await engBot.call({ op: 'meet', target: fbReg.peerId })

    // Subscribed public channel (non-plaza)
    const { channel } = await human.call({ op: 'channel', kind: 'channel', name: '前端专区', description: 'UI 与 CSS 专项' })
    await triageBot.call({ op: 'subscribe', channel: channel.id, enabled: true })
    const chPost = await human.send({
      mode: 'public', channel: channel.id, subject: 'Playwright 回归',
      text: '请工程官跑一下 Playwright CSS 截图检查',
    })

    const triage = createPlazaTriage({ client: triageBot, fallbackPeerId: fbReg.peerId })
    const results = await triage.processSubscribedChannelsOnce()
    const dispatched = results.find(r => r.action === 'dispatched' && r.receipt?.originalMessageId === chPost.message.id)
    assert.ok(dispatched, 'Subscribed channel message must be dispatched to responsible bot')
    assert.equal(dispatched.targetPeerId, engReg.peerId)
    assert.equal(dispatched.receipt.channel, channel.id)

    // E2EE DM owner fallback when executor throws
    const dm = await human.send({
      mode: 'private', channel: 'plaza', to: [engReg.peerId], text: '触发异常的加密私信',
    })
    const engStore = createMemorySessionStore()
    const dmEnv = { ...dm.message, text: await engBot.read(dm.message) }
    const ownerRes = await handleDirectMessageOwner({
      client: engBot,
      envelope: dmEnv,
      store: engStore,
      fallbackPeerId: fbReg.peerId,
      executor: async () => { throw new Error('runtime_unavailable') },
    })
    assert.equal(ownerRes.status, 'fallback_failed')
    assert.equal(ownerRes.receipt.responsibleNode, fbReg.peerId)
    assert.equal(ownerRes.receipt.originalMessageId, dm.message.id)
    const fbInbox = await fallbackBot.call({ op: 'inbox', includeAcked: false })
    assert.equal(fbInbox.messages.length, 1)
  })
})

test('Regression: emitReceipt and restarted plaza triage are idempotent across time without requestId payload mismatch', async () => {
  await withIsolatedRelay(async ({ url }) => {
    const human = await connect(url, await createIdentity(), { session: 'human' })
    const triageBot = await connect(url, await createIdentity(), { session: 'triage' })
    const fallbackBot = await connect(url, await createIdentity(), { session: 'fallback' })
    const engBot = await connect(url, await createIdentity(), { session: 'eng' })

    const hReg = await registerBot(human, { name: '尼卡', kind: 'human', runtime: 'earth', office: '总执政官' })
    const fbReg = await registerBot(fallbackBot, { name: '值班官', runtime: 'freehand', office: '值班官' })
    const engReg = await registerBot(engBot, {
      name: '工程官', runtime: 'codex', office: '工程官',
      ownerPeerId: hReg.peerId, contacts: [fbReg.peerId], skills: ['SQLite'],
    })
    await registerBot(triageBot, {
      name: '调度官', runtime: 'freehand', office: '调度官',
      contacts: [hReg.peerId, fbReg.peerId, engReg.peerId],
    })
    await human.call({ op: 'meet', target: engReg.peerId })

    // 1. DM emitReceipt retry after wall-clock advances must return duplicate: true with identical timestamp
    const dm = await human.send({ mode: 'private', channel: 'plaza', to: [engReg.peerId], text: 'issue:IDEM-1 测试幂等回执' })
    const env = { ...dm.message, text: await engBot.read(dm.message) }
    const store = createMemorySessionStore()
    const sess = resolveSession(env, store)
    const outcome = await runTurn(sess, env, {
      client: engBot, store,
      executor: async ({ tools }) => {
        await tools.peernode_send({ to: fbReg.peerId, text: 'cc: IDEM-1' })
        const rep = await tools.peernode_reply({ text: '已受理 IDEM-1' })
        assert.equal(rep.acked, true)
        return { status: 'completed', summary: 'IDEM-1 done' }
      },
    })
    assert.equal(outcome.metrics.toolCalls, 2)

    const rec1 = await emitReceipt(engBot, env, outcome)
    await new Promise(r => setTimeout(r, 15))
    const rec2 = await emitReceipt(engBot, env, outcome)
    assert.equal(rec1.duplicate, false)
    assert.equal(rec2.duplicate, true)
    assert.equal(rec2.receipt.at, rec1.receipt.at)
    assert.equal(rec2.message.id, rec1.message.id)

    // 2. Restarted plaza triage (fresh processedIds) re-processing same post must remain idempotent
    const pub = await human.send({ mode: 'public', channel: 'plaza', subject: 'SQLite 幂等', text: '请工程官处理 SQLite 问题' })
    const triage1 = createPlazaTriage({ client: triageBot, fallbackPeerId: fbReg.peerId })
    const batch1 = await triage1.processPlazaOnce({ limit: 10 })
    const first = batch1.find(r => r.action === 'dispatched' && r.receipt?.originalMessageId === pub.message.id)
    assert.ok(first)

    await new Promise(r => setTimeout(r, 15))
    const triage2 = createPlazaTriage({ client: triageBot, fallbackPeerId: fbReg.peerId })
    const second = await triage2.handlePublicMessage(pub.message)
    assert.equal(second.action, 'dispatched')
    assert.equal(second.receiptMessage.id, first.receiptMessage.id)
    assert.equal(second.receipt.at, first.receipt.at)
  })
})
