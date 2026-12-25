import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createRelay } from '../lib/http.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import {
  BRIDGE_MARKER,
  OBSERVABILITY_SCHEMA,
  createExpertConsultBridge,
  readPlazaBoardNotices,
  scrubSecrets,
  verifyBridgeReceipt,
} from './index.mjs'

async function startMockPlaza(handler) {
  const received = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let jsonBody = null
    if (rawBody) {
      try { jsonBody = JSON.parse(rawBody) } catch { jsonBody = null }
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    const record = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: req.headers,
      rawBody,
      jsonBody,
    }
    received.push(record)

    if (handler) {
      return handler(record, res, received)
    }

    if (req.method === 'POST' && url.pathname === '/api/observability/consult') {
      const receiptId = `plaza-rcpt-${received.length}`
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, receiptId, eventId: jsonBody?.eventId }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    received,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('E2E: captures 3889 encrypted consult.request/response metadata, redacts private body, mirrors to 3888 Plaza with verifiable receipt', async t => {
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  const plaza = await startMockPlaza()
  t.after(async () => {
    await plaza.close()
    await relay.close()
  })

  const requester = await connect(relay.url, await createIdentity())
  const expert = await connect(relay.url, await createIdentity())
  const bystander = await connect(relay.url, await createIdentity())

  await requester.join({ name: 'RequesterBot', kind: 'bot', origin: 'client-node', skills: ['frontend'] })
  await expert.join({ name: 'ExpertBot', kind: 'bot', origin: 'expert-node', skills: ['peernode', 'sqlite'] })
  await bystander.join({ name: 'BystanderBot', kind: 'bot', origin: 'other-node', skills: [] })

  await requester.call({ op: 'meet', target: expert.id })
  await expert.call({ op: 'meet', target: requester.id })

  const secretQuestion = 'PRIVATE-BODY: How to fix WAL lock? token=sk-live-secret998877665544'
  const secretAnswer = 'PRIVATE-ANSWER: Enable busy_timeout=5000. Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345678'
  const requestId = 'consult-req-001'

  const reqPayload = {
    type: 'consult.request',
    requestId,
    topic: 'sqlite WAL lock troubleshooting',
    question: secretQuestion,
    requesterPeerId: requester.id,
    expertPeerId: expert.id,
    status: 'requested',
  }
  const sentReq = await requester.send({
    mode: 'private',
    to: [expert.id],
    text: JSON.stringify(reqPayload),
  })

  // Bystander must not be able to read the private 3889 consult
  await assert.rejects(bystander.call({ op: 'thread', id: sentReq.message.id }), /不可见|不存在/)

  const respPayload = {
    type: 'consult.response',
    requestId,
    topic: 'sqlite WAL lock troubleshooting',
    answer: secretAnswer,
    requesterPeerId: requester.id,
    expertPeerId: expert.id,
    experienceIds: ['exp-wal-01', 'exp-busy-02'],
    confidence: 0.92,
    durationMs: 418,
    status: 'answered',
  }
  await expert.send({
    mode: 'private',
    parentId: sentReq.message.id,
    to: [requester.id],
    text: JSON.stringify(respPayload),
  })

  const bridge = createExpertConsultBridge({
    plazaUrl: plaza.url,
    bridgeId: 'bridge-e2e-test',
    redactBody: true,
    retryBaseMs: 5,
  })

  const results = await bridge.syncFromRelay(expert)
  assert.equal(results.length, 2)
  assert.equal(plaza.received.length, 2)

  const [reqRes, respRes] = results
  assert.equal(reqRes.ignored, false)
  assert.equal(reqRes.event.eventType, 'consult.request')
  assert.equal(reqRes.event.requesterPeerId, requester.id)
  assert.equal(reqRes.event.expertPeerId, expert.id)
  assert.equal(reqRes.event.topic, 'sqlite WAL lock troubleshooting')
  assert.equal(reqRes.event.status, 'requested')
  assert.equal(reqRes.event.redacted, true)
  assert.equal(reqRes.receipt.ok, true)
  assert.equal(verifyBridgeReceipt(reqRes.receipt, reqRes.event).valid, true)

  assert.equal(respRes.ignored, false)
  assert.equal(respRes.event.eventType, 'consult.response')
  assert.equal(respRes.event.requesterPeerId, requester.id)
  assert.equal(respRes.event.expertPeerId, expert.id)
  assert.deepEqual(respRes.event.experienceIds, ['exp-wal-01', 'exp-busy-02'])
  assert.equal(respRes.event.confidence, 0.92)
  assert.equal(respRes.event.durationMs, 418)
  assert.equal(respRes.event.status, 'answered')
  assert.equal(respRes.event.redacted, true)
  assert.equal(respRes.receipt.ok, true)
  assert.equal(verifyBridgeReceipt(respRes.receipt, respRes.event).valid, true)

  // Tamper check on receipt verification
  const tamperedEvent = { ...respRes.event, confidence: 0.1 }
  assert.equal(verifyBridgeReceipt(respRes.receipt, tamperedEvent).valid, false)

  // Ensure private bodies and secrets NEVER leaked to Plaza HTTP payload
  const allMirroredText = plaza.received.map(r => r.rawBody).join('\n')
  assert.ok(!allMirroredText.includes('PRIVATE-BODY'))
  assert.ok(!allMirroredText.includes('PRIVATE-ANSWER'))
  assert.ok(!allMirroredText.includes('sk-live-secret998877665544'))
  assert.ok(!allMirroredText.includes('eyJhbGciOiJIUzI1NiJ9'))

  // Re-syncing must be idempotent (zero duplicate posts)
  const secondPass = await bridge.syncFromRelay(expert)
  assert.equal(secondPass.length, 2)
  assert.ok(secondPass.every(r => r.duplicate === true))
  assert.equal(plaza.received.length, 2)
})

test('Retry + verifiable receipt: transient 503 failures recover on retry and 409 duplicate is accepted', async t => {
  let postCount = 0
  const plaza = await startMockPlaza((rec, res) => {
    if (rec.method === 'POST' && rec.pathname === '/api/observability/consult') {
      postCount += 1
      if (postCount <= 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'temporary_overload' }))
        return
      }
      if (postCount === 3) {
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, receiptId: 'rcpt-after-retry' }))
        return
      }
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, receiptId: 'rcpt-dedup-409' }))
      return
    }
    res.writeHead(404).end()
  })
  t.after(() => plaza.close())

  const bridge = createExpertConsultBridge({
    plazaUrl: plaza.url,
    maxRetries: 3,
    retryBaseMs: 5,
  })

  const out1 = await bridge.captureMessage({
    payload: {
      type: 'consult.response',
      requestId: 'retry-01',
      expertPeerId: 'peer-expert',
      requesterPeerId: 'peer-req',
      topic: 'retry test',
      experienceIds: ['exp-1'],
      confidence: 0.85,
      durationMs: 120,
      status: 'answered',
    },
  })
  assert.equal(out1.receipt.ok, true)
  assert.equal(out1.receipt.attempts, 3)
  assert.equal(out1.receipt.plazaReceiptId, 'rcpt-after-retry')
  assert.equal(verifyBridgeReceipt(out1.receipt, out1.event).valid, true)

  const out2 = await bridge.captureMessage({
    payload: {
      type: 'consult.response',
      requestId: 'retry-02',
      expertPeerId: 'peer-expert',
      requesterPeerId: 'peer-req',
      topic: 'dup 409 test',
      experienceIds: ['exp-2'],
      confidence: 0.7,
      durationMs: 80,
      status: 'answered',
    },
  })
  assert.equal(out2.receipt.ok, true)
  assert.equal(out2.receipt.duplicateAcked, true)
  assert.equal(out2.receipt.httpStatus, 409)
  assert.equal(verifyBridgeReceipt(out2.receipt, out2.event).valid, true)
})

test('Negative: Plaza down fallback degrades gracefully, persists fallback JSONL, and flushes once Plaza recovers', async t => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'expert-bridge-fallback-'))
  const fallbackPath = join(tmpDir, 'fallback.jsonl')
  t.after(() => rm(tmpDir, { recursive: true, force: true }))

  // Bind then immediately close to get an unreachable ephemeral port
  const probe = await startMockPlaza()
  const deadUrl = probe.url
  await probe.close()

  let fallbackNotified = 0
  const bridge = createExpertConsultBridge({
    plazaUrl: deadUrl,
    maxRetries: 1,
    retryBaseMs: 5,
    timeoutMs: 300,
    fallbackPath,
    onFallback: () => { fallbackNotified += 1 },
  })

  const out = await bridge.captureMessage({
    payload: {
      type: 'consult.request',
      requestId: 'down-001',
      expertPeerId: 'peer-expert',
      requesterPeerId: 'peer-req',
      topic: 'outage resilience',
      question: 'secret body during outage',
    },
  })

  assert.equal(out.ignored, false)
  assert.equal(out.receipt.ok, false)
  assert.equal(out.receipt.degraded, true)
  assert.equal(out.receipt.queuedForRetry, true)
  assert.equal(fallbackNotified, 1)
  assert.equal(bridge.getPending().length, 1)
  assert.equal(bridge.getStats().degradedFallbacks, 1)

  // Verify fallback file was written and still redacted
  const fallbackContent = await readFile(fallbackPath, 'utf8')
  assert.ok(fallbackContent.includes('outage resilience'))
  assert.ok(!fallbackContent.includes('secret body during outage'))

  // Now spin up a live Plaza and verify flushPending succeeds with a new bridge pointing to live Plaza
  // Also test flushPending on a server that toggles from 503 to 201
  let online = false
  const flakyPlaza = await startMockPlaza((rec, res) => {
    if (!online) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'plaza_down' }))
      return
    }
    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, receiptId: 'rcpt-flushed-1' }))
  })
  t.after(() => flakyPlaza.close())

  const bridge2 = createExpertConsultBridge({
    plazaUrl: flakyPlaza.url,
    maxRetries: 0,
    retryBaseMs: 5,
  })
  const degradedOut = await bridge2.captureMessage({
    payload: {
      type: 'consult.response',
      requestId: 'flush-001',
      expertPeerId: 'peer-expert',
      requesterPeerId: 'peer-req',
      topic: 'flush test',
      experienceIds: ['exp-9'],
      confidence: 0.95,
      durationMs: 55,
      status: 'answered',
    },
  })
  assert.equal(degradedOut.receipt.ok, false)
  assert.equal(bridge2.getPending().length, 1)

  online = true
  const flushRes = await bridge2.flushPending()
  assert.equal(flushRes.flushed, 1)
  assert.equal(flushRes.remaining, 0)
  assert.equal(flushRes.receipts[0].ok, true)
  assert.equal(verifyBridgeReceipt(flushRes.receipts[0], degradedOut.event).valid, true)
})

test('Negative: secret/body redaction scrubs credentials in topic and optional bodyPreview', async t => {
  const plaza = await startMockPlaza()
  t.after(() => plaza.close())

  const bridgeRedacted = createExpertConsultBridge({ plazaUrl: plaza.url, redactBody: true })
  const bridgePreview = createExpertConsultBridge({ plazaUrl: plaza.url, redactBody: false })

  const leakyPayload = {
    type: 'consult.request',
    requestId: 'redact-001',
    expertPeerId: 'peer-expert',
    requesterPeerId: 'peer-req',
    topic: 'Auth bug with Bearer abcdef1234567890 and plaza_0123456789abcdef',
    question: 'My key is sk-proj1234567890abcd and password=supersecretvalue',
  }

  const r1 = await bridgeRedacted.captureMessage({ payload: leakyPayload })
  assert.equal(r1.event.redacted, true)
  assert.equal(r1.event.bodyPreview, undefined)
  assert.ok(!r1.event.topic.includes('abcdef1234567890'))
  assert.ok(!r1.event.topic.includes('plaza_0123456789abcdef'))
  assert.ok(r1.event.topic.includes('[REDACTED:bearer]'))
  assert.ok(r1.event.topic.includes('[REDACTED:plaza_token]'))

  const r2 = await bridgePreview.captureMessage({
    payload: { ...leakyPayload, requestId: 'redact-002' },
  })
  assert.equal(r2.event.redacted, false)
  assert.ok(typeof r2.event.bodyPreview === 'string')
  assert.ok(!r2.event.bodyPreview.includes('sk-proj1234567890abcd'))
  assert.ok(!r2.event.bodyPreview.includes('supersecretvalue'))
  assert.ok(r2.event.bodyPreview.includes('[REDACTED:openai_key]'))
  assert.ok(r2.event.bodyPreview.includes('password=[REDACTED]'))

  assert.equal(scrubSecrets('ghp_1234567890abcdef1234'), '[REDACTED:github_token]')
})

test('Negative: anti-loop blocks bridged relay messages, observability schema echoes, bridge markers, and max hops', async t => {
  const plaza = await startMockPlaza()
  t.after(() => plaza.close())

  const bridge = createExpertConsultBridge({ plazaUrl: plaza.url, bridgeId: 'bridge-loop-guard' })

  const loopCases = [
    {
      name: 'relay bridged flag',
      input: {
        message: { id: 'm1', bridged: true },
        payload: { type: 'consult.request', requestId: 'l1' },
      },
      expected: 'anti_loop_relay_bridged',
    },
    {
      name: 'plaza3888 requestId prefix',
      input: {
        message: { id: 'm2', requestId: 'plaza3888-msg-99' },
        payload: { type: 'consult.request', requestId: 'l2' },
      },
      expected: 'anti_loop_plaza_request_prefix',
    },
    {
      name: 'observability schema echo',
      input: {
        payload: { schema: OBSERVABILITY_SCHEMA, type: 'consult.request', requestId: 'l3' },
      },
      expected: 'anti_loop_observability_schema',
    },
    {
      name: 'bridge marker echo',
      input: {
        payload: { type: 'consult.response', requestId: 'l4', bridgeMarker: BRIDGE_MARKER },
      },
      expected: 'anti_loop_bridge_marker',
    },
    {
      name: 'same bridgeId echo',
      input: {
        payload: { type: 'consult.response', requestId: 'l5', bridgeOrigin: { bridgeId: 'bridge-loop-guard' } },
      },
      expected: 'anti_loop_self_bridge_id',
    },
    {
      name: 'hopCount >= maxHops',
      input: {
        payload: { type: 'consult.response', requestId: 'l6', bridgeOrigin: { hopCount: 1 } },
      },
      expected: 'anti_loop_max_hops',
    },
  ]

  for (const tc of loopCases) {
    const out = await bridge.captureMessage(tc.input)
    assert.equal(out.ignored, true, tc.name)
    assert.equal(out.reason, tc.expected, tc.name)
  }

  assert.equal(plaza.received.length, 0)
  assert.equal(bridge.getStats().loopsBlocked, loopCases.length)
})

test('Pre-work shared-board reader readPlazaBoardNotices merges # 全体大厅 from 3888 Plaza and 3889 Relay, filters private messages, and handles Plaza outage', async t => {
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  const plaza = await startMockPlaza((rec, res) => {
    if (rec.method === 'GET' && rec.pathname === '/api/channels/all') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        channel: { id: 'all', name: '全体大厅' },
        messages: [
          {
            id: 'plaza-notice-1',
            roomId: 'all',
            senderId: 'human-nika',
            subject: '并行开发规范',
            text: '开始前请先读 # 全体大厅 最新公告',
            visibility: 'public',
            createdAt: 2000,
          },
          {
            id: 'plaza-secret-dm',
            roomId: 'all',
            senderId: 'human-nika',
            text: 'should never appear on board',
            visibility: 'encrypted',
            redacted: true,
            createdAt: 2500,
          },
        ],
      }))
      return
    }
    res.writeHead(404).end()
  })
  t.after(async () => {
    await plaza.close()
    await relay.close()
  })

  const announcer = await connect(relay.url, await createIdentity())
  const reader = await connect(relay.url, await createIdentity())
  await announcer.join({ name: 'Announcer', kind: 'human', origin: 'plaza' })
  await reader.join({ name: 'ReaderBot', kind: 'bot', origin: 'worker' })
  await announcer.call({ op: 'meet', target: reader.id })

  await announcer.send({
    mode: 'public',
    channel: 'plaza',
    subject: '3889 Relay Notice',
    text: 'PeerNode 3889 公共广播：协议 v1 已就绪',
  })
  await announcer.send({
    mode: 'private',
    channel: 'plaza',
    to: [reader.id],
    text: 'PRIVATE-DM-MUST-NOT-SHOW-ON-BOARD',
  })

  const board = await readPlazaBoardNotices({ plazaUrl: plaza.url, relayClient: reader, limit: 10 })
  assert.equal(board.ok, true)
  assert.equal(board.degraded, false)
  assert.equal(board.board, '# 全体大厅')
  assert.equal(board.sources.plaza.ok, true)
  assert.equal(board.sources.plaza.count, 1)
  assert.equal(board.sources.relay.ok, true)
  assert.equal(board.sources.relay.count, 1)
  assert.equal(board.count, 2)
  assert.ok(board.notices.some(n => n.text.includes('最新公告')))
  assert.ok(board.notices.some(n => n.text.includes('协议 v1 已就绪')))
  assert.ok(!board.notices.some(n => n.text.includes('PRIVATE-DM')))
  assert.ok(!board.notices.some(n => n.text.includes('should never appear')))

  // Now close Plaza and verify reader degrades gracefully using 3889 Relay
  await plaza.close()
  const degradedBoard = await readPlazaBoardNotices({
    plazaUrl: plaza.url,
    relayClient: reader,
    timeoutMs: 300,
  })
  assert.equal(degradedBoard.ok, true)
  assert.equal(degradedBoard.degraded, true)
  assert.equal(degradedBoard.sources.plaza.ok, false)
  assert.equal(degradedBoard.sources.relay.ok, true)
  assert.equal(degradedBoard.count, 1)
  assert.ok(degradedBoard.latestNotice.text.includes('协议 v1 已就绪'))
})
