import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelay } from '../../lib/http.mjs'
import { createIdentity } from '../../web/identity.js'
import { connect } from '../../web/client.js'
import {
  HUMAN_RUNTIME,
  MIRROR_SCHEMA,
  RECEIPT_SCHEMA,
  assertHumanRuntimeSemantics,
  createHumanRuntimeAdapter,
  createPlazaMirror,
  runTurn,
} from './index.mjs'

async function startMockPlaza({ failFirstN = 0, alwaysFail = false, requiredToken = '' } = {}) {
  const receivedEnvelopes = []
  const registeredAgents = []
  let envelopeAttempts = 0

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : {}
    const url = new URL(req.url, `http://${req.headers.host}`)

    if (url.pathname === '/api/agents' && req.method === 'POST') {
      registeredAgents.push(body)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, agent: body }))
      return
    }

    if (url.pathname === '/api/a2a/envelopes' && req.method === 'POST') {
      envelopeAttempts += 1
      if (requiredToken && req.headers['x-a2a-token'] !== requiredToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      if (alwaysFail || envelopeAttempts <= failFirstN) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'plaza temporarily unavailable' }))
        return
      }
      const id = `plaza_env_${receivedEnvelopes.length + 1}`
      receivedEnvelopes.push({
        id,
        headers: {
          runtime: req.headers['x-peernode-runtime'],
          mirrorId: req.headers['x-peernode-mirror-id'],
          digest: req.headers['x-peernode-mirror-digest'],
        },
        body,
      })
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, envelope: { id, roomId: body.roomId } }))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    receivedEnvelopes,
    registeredAgents,
    getAttempts: () => envelopeAttempts,
    setAlwaysFail: (v) => {
      alwaysFail = v
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('assertHumanRuntimeSemantics enforces runtime="human" and rejects nationality', () => {
  const ok = assertHumanRuntimeSemantics({ runtime: 'human', origin: 'earth' })
  assert.deepEqual(ok, { runtime: 'human', origin: 'earth' })

  assert.throws(() => assertHumanRuntimeSemantics({ runtime: 'codex', origin: 'earth' }), /runtime "human"/)
  assert.throws(() => assertHumanRuntimeSemantics({ runtime: 'human', origin: 'US' }), /not a nationality/)
  assert.throws(() => assertHumanRuntimeSemantics({ runtime: 'human', origin: 'chinese' }), /not a nationality/)
  assert.throws(
    () => assertHumanRuntimeSemantics({ runtime: 'human', origin: 'earth', nationality: 'SG' }),
    /forbids nationality/
  )
})

test('E2E: 4-interface human-runtime adapter with ephemeral 3889 relay + mandatory 3888 Plaza mirror', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pee2-human-rt-'))
  const relay = await createRelay({ directory: dir, port: 0 })
  const plaza = await startMockPlaza({ requiredToken: 'test-plaza-token' })

  try {
    const humanIdObj = await createIdentity()
    const botIdObj = await createIdentity()
    const humanClient = await connect(relay.url, humanIdObj)
    const botClient = await connect(relay.url, botIdObj)

    // Register bot on 3889 relay
    await botClient.join({
      name: 'EngBot',
      kind: 'bot',
      env: 'local',
      origin: 'workspace',
      runtime: 'codex',
      skills: ['sqlite', 'testing'],
    })

    const adapter = createHumanRuntimeAdapter({
      client: humanClient,
      plazaUrl: plaza.url,
      plazaAuthToken: 'test-plaza-token',
    })

    // 1. registerBot (runtime: "human")
    const reg = await adapter.registerBot({
      name: 'Nika',
      origin: 'earth',
      work: 'Reviewing PeerNode PEE-2',
      plazaRegister: true,
    })
    assert.equal(reg.runtime, HUMAN_RUNTIME)
    assert.equal(reg.kind, 'human')
    assert.equal(reg.env, 'human')
    assert.equal(reg.origin, 'earth')
    assert.equal(reg.online, true)
    assert.equal(plaza.registeredAgents.length, 1)
    assert.equal(plaza.registeredAgents[0].type, 'human')
    assert.equal(plaza.registeredAgents[0].runtime, 'human')

    // Re-register with updated profile & online: false check
    const reg2 = await adapter.registerBot({
      name: 'Nika',
      origin: 'earth',
      work: 'Updated work item',
      online: true,
    })
    assert.equal(reg2.created, false)

    // Exchange cards on 3889 relay before E2EE private messaging
    await humanClient.call({ op: "meet", target: botClient.id })
    await botClient.call({ op: "meet", target: humanClient.id })

    // 2. resolveSession
    const s1 = adapter.resolveSession({
      humanId: humanClient.id,
      botId: botClient.id,
      issueId: 'PEE2-101',
    })
    assert.equal(s1.created, true)
    const s2 = adapter.resolveSession({
      humanId: humanClient.id,
      botId: botClient.id,
      issueId: 'PEE2-101',
    })
    assert.equal(s2.created, false)
    assert.equal(s2.sessionId, s1.sessionId)

    // 3. runTurn: direct fast-path + 3889 relay DM + mandatory 3888 Plaza mirror
    const turn = await adapter.runTurn({
      humanId: humanClient.id,
      botId: botClient.id,
      issueId: 'PEE2-101',
      requestId: 'req-turn-1',
      message: 'Check the WAL checkpoint interval in SQLite.',
      sendViaRelay: true,
      requireMirrorSuccess: true,
      directHandler: async ({ text, mirrorReceipt }) => {
        assert.equal(mirrorReceipt.verified, true)
        assert.match(text, /WAL checkpoint/)
        return {
          reply: 'WAL checkpoint interval is 1000 pages; no lock contention found.',
          status: 'completed',
          artifacts: ['wal-audit.txt'],
        }
      },
    })

    assert.equal(turn.skipped, false)
    assert.equal(turn.runtime, 'human')
    assert.equal(turn.status, 'completed')
    assert.equal(turn.mirrors.length, 2) // request mirror + reply mirror
    assert.equal(turn.mirrors[0].verified, true)
    assert.equal(turn.mirrors[1].verified, true)
    assert.ok(turn.relayMessage?.id)

    // Verify 3888 Plaza received both structured mirror events
    assert.equal(plaza.receivedEnvelopes.length, 2)
    const reqEnv = plaza.receivedEnvelopes[0]
    assert.equal(reqEnv.headers.runtime, 'human')
    assert.ok(reqEnv.headers.mirrorId)
    assert.ok(reqEnv.headers.digest)
    const parsedReqMirror = JSON.parse(reqEnv.body.text)
    assert.equal(parsedReqMirror.schema, MIRROR_SCHEMA)
    assert.equal(parsedReqMirror.runtime, 'human')
    assert.equal(parsedReqMirror.sender, humanClient.id)
    assert.equal(parsedReqMirror.target, botClient.id)
    assert.equal(parsedReqMirror.issueId, 'PEE2-101')
    assert.equal(parsedReqMirror.sessionId, s1.sessionId)

    // Duplicate requestId must be skipped
    const dup = await adapter.runTurn({
      humanId: humanClient.id,
      botId: botClient.id,
      issueId: 'PEE2-101',
      requestId: 'req-turn-1',
      message: 'Check the WAL checkpoint interval in SQLite.',
    })
    assert.equal(dup.skipped, true)
    assert.equal(dup.reason, 'duplicate')
    assert.equal(plaza.receivedEnvelopes.length, 2)

    // 4. emitReceipt: 3889 E2EE receipt + 3888 Plaza mirror
    const receiptRes = await adapter.emitReceipt({
      to: botClient.id,
      originalMessageId: turn.relayMessage.id,
      originalSeq: turn.relayMessage.seq,
      sessionId: turn.sessionId,
      issueId: 'PEE2-101',
      status: 'completed',
      summary: 'Human verified WAL audit result',
      artifacts: ['wal-audit.txt'],
      mirrorReceipt: turn.mirrorReceipt,
    })

    assert.equal(receiptRes.receipt.schema, RECEIPT_SCHEMA)
    assert.equal(receiptRes.receipt.runtime, 'human')
    assert.ok(receiptRes.receipt.digest)
    assert.equal(receiptRes.plazaMirror.verified, true)
    assert.equal(plaza.receivedEnvelopes.length, 3)

    // Verify bot received both the direct DM and the receipt on 3889 relay
    const botInbox = await botClient.call({ op: 'inbox' })
    assert.equal(botInbox.messages.length, 2)
    const decryptedReceipt = JSON.parse(await botClient.read(botInbox.messages[1]))
    assert.equal(decryptedReceipt.schema, RECEIPT_SCHEMA)
    assert.equal(decryptedReceipt.originalMessageId, turn.relayMessage.id)
    assert.equal(decryptedReceipt.issueId, 'PEE2-101')
  } finally {
    await plaza.close()
    await relay.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Plaza mirror retries transient 503 and queues+flushes fallback file when Plaza is down', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pee2-human-fb-'))
  const fallbackFile = join(dir, 'mirror-fallback.jsonl')
  const plaza = await startMockPlaza({ failFirstN: 2 })

  try {
    // Missing plazaMirror must be rejected
    await assert.rejects(
      () => runTurn({ humanId: 'h1', botId: 'b1', message: 'hi' }),
      /mandatory plazaMirror/
    )

    const mirror = createPlazaMirror({
      plazaUrl: plaza.url,
      maxRetries: 3,
      retryDelayMs: 5,
      fallbackFile,
    })

    // First emit fails twice with 503, succeeds on 3rd attempt
    const retryReceipt = await mirror.emit({
      sender: 'human-1',
      target: 'bot-1',
      sessionId: 'ses-1',
      issueId: 'ISS-RETRY',
      summary: 'Retry test message',
    })
    assert.equal(retryReceipt.verified, true)
    assert.equal(retryReceipt.attempts, 3)
    assert.equal(plaza.receivedEnvelopes.length, 1)

    // Now force Plaza down -> should queue into fallback and persist to disk
    plaza.setAlwaysFail(true)
    const queued = await mirror.emit({
      sender: 'human-1',
      target: 'bot-1',
      sessionId: 'ses-1',
      issueId: 'ISS-FALLBACK',
      summary: 'Fallback test message',
    })
    assert.equal(queued.verified, false)
    assert.equal(queued.status, 'queued_fallback')
    assert.equal(mirror.getFallbackQueue().length, 1)

    const diskContent = await readFile(fallbackFile, 'utf8')
    assert.match(diskContent, /ISS-FALLBACK/)

    // Recover Plaza and flush fallback queue
    plaza.setAlwaysFail(false)
    const flushRes = await mirror.flushFallback()
    assert.equal(flushRes.flushed.length, 1)
    assert.equal(flushRes.remaining, 0)
    assert.equal(plaza.receivedEnvelopes.length, 2)
  } finally {
    await plaza.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Concurrent runTurn calls on the same session execute strictly serially', async () => {
  const plaza = await startMockPlaza()
  try {
    const adapter = createHumanRuntimeAdapter({ plazaUrl: plaza.url })
    const order = []

    const p1 = adapter.runTurn({
      humanId: 'h1',
      botId: 'b1',
      issueId: 'ISS-CONC',
      message: 'first',
      directHandler: async () => {
        order.push('start-1')
        await new Promise((r) => setTimeout(r, 30))
        order.push('end-1')
        return 'reply-1'
      },
    })
    const p2 = adapter.runTurn({
      humanId: 'h1',
      botId: 'b1',
      issueId: 'ISS-CONC',
      message: 'second',
      directHandler: async () => {
        order.push('start-2')
        order.push('end-2')
        return 'reply-2'
      },
    })

    await Promise.all([p1, p2])
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2'])
  } finally {
    await plaza.close()
  }
})
