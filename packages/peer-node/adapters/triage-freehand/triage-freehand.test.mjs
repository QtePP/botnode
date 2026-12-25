import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelay } from '../../lib/http.mjs'
import { createIdentity } from '../../web/identity.js'
import { connect } from '../../web/client.js'
import {
  FREEHAND_RUNTIME,
  TRIAGE_DISPATCH_SCHEMA,
  TRIAGE_RECEIPT_SCHEMA,
  createFreehandReactRecognizer,
  extractJsonDecision,
  isLoopOrReceiptMessage,
} from './index.mjs'
import { startTriageServer } from './server.mjs'

async function startMockPlaza({ nodes = [], requiredToken = '' } = {}) {
  const registeredAgents = []
  const receivedEnvelopes = []

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : {}
    const url = new URL(req.url, `http://${req.headers.host}`)

    if ((url.pathname === '/api/nodes' || url.pathname === '/api/agents') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(url.pathname === '/api/nodes' ? { nodes } : { agents: nodes }))
      return
    }

    if (url.pathname === '/api/agents' && req.method === 'POST') {
      registeredAgents.push(body)
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, agent: body }))
      return
    }

    if (url.pathname === '/api/a2a/envelopes' && req.method === 'POST') {
      if (requiredToken && req.headers['x-a2a-token'] !== requiredToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      const id = `plaza_tr_${receivedEnvelopes.length + 1}`
      receivedEnvelopes.push({
        id,
        headers: {
          runtime: req.headers['x-peernode-runtime'],
          receiptId: req.headers['x-peernode-receipt-id'],
          digest: req.headers['x-peernode-receipt-digest'],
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
    registeredAgents,
    receivedEnvelopes,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('extractJsonDecision parses Freehand NDJSON, fenced JSON, and raw JSON cleanly', () => {
  const ndjson = [
    JSON.stringify({ type: 'text', text: 'Analyzing intent...' }),
    JSON.stringify({
      type: 'result',
      result: '```json\n{"intent":"db-audit","targetBotId":"n_db","confidence":0.92,"reason":"SQLite specialist"}\n```',
    }),
  ].join('\n')
  const parsed = extractJsonDecision(ndjson)
  assert.equal(parsed.intent, 'db-audit')
  assert.equal(parsed.targetBotId, 'n_db')
  assert.equal(parsed.confidence, 0.92)

  assert.equal(extractJsonDecision('not json at all'), null)
})

test('isLoopOrReceiptMessage blocks self-messages, thread replies, and receipt schemas', () => {
  assert.equal(isLoopOrReceiptMessage({ from: 'n_self', text: 'hello' }, 'n_self'), true)
  assert.equal(isLoopOrReceiptMessage({ from: 'n_other', receipt: true, text: 'hi' }, 'n_self'), true)
  assert.equal(isLoopOrReceiptMessage({ from: 'n_other', parentId: 'msg_1', text: 'reply' }, 'n_self'), true)
  assert.equal(
    isLoopOrReceiptMessage({ from: 'n_other', requestId: 'pee2-triage-receipt-1', text: 'hi' }, 'n_self'),
    true
  )
  assert.equal(
    isLoopOrReceiptMessage({ from: 'n_other', text: JSON.stringify({ schema: TRIAGE_RECEIPT_SCHEMA }) }, 'n_self'),
    true
  )
  assert.equal(isLoopOrReceiptMessage({ from: 'n_human', text: 'Need help with SQLite WAL' }, 'n_self'), false)
})

test('E2E: Freehand triage server discovers bots, routes #全体大厅 via ReAct + 1:1 DM, handles offline/unmatched fallback, and emits dual receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pee2-triage-e2e-'))
  const relay = await createRelay({ directory: dir, port: 0 })

  const humanId = await createIdentity()
  const dbBotId = await createIdentity()
  const secBotId = await createIdentity()
  const videoBotId = await createIdentity()
  const fallbackBotId = await createIdentity()

  const humanClient = await connect(relay.url, humanId)
  const dbClient = await connect(relay.url, dbBotId)
  const secClient = await connect(relay.url, secBotId)
  const videoClient = await connect(relay.url, videoBotId)
  const fallbackClient = await connect(relay.url, fallbackBotId)

  await humanClient.join({ name: 'Nika', kind: 'human', env: 'human', origin: 'earth', runtime: 'human' })
  await dbClient.join({
    name: 'SQLiteBot',
    kind: 'bot',
    env: 'local',
    origin: 'workspace',
    runtime: 'codex',
    skills: ['sqlite', 'database', 'migration'],
    tools: ['sqlite3'],
  })
  await secClient.join({
    name: 'SecBot',
    kind: 'bot',
    env: 'local',
    origin: 'workspace',
    runtime: 'claude-code',
    skills: ['security', 'audit'],
    tools: ['trivy'],
  })
  // Mark SecBot offline to test offline fallback
  await secClient.call({ op: 'presence', status: 'offline' })

  await videoClient.join({
    name: 'VideoBot',
    kind: 'bot',
    env: 'local',
    origin: 'workspace',
    runtime: 'codex',
    skills: ['ffmpeg', 'video'],
    tools: ['ffmpeg'],
  })
  await fallbackClient.join({
    name: 'DutyOwnerBot',
    kind: 'bot',
    env: 'cloud',
    origin: 'ops',
    runtime: 'freehand',
    skills: ['triage-fallback', 'ops'],
  })

  // Mock 3888 Plaza exposing bot manifests (including offline SecBot and online SQLiteBot)
  const plaza = await startMockPlaza({
    requiredToken: 'plaza-secret',
    nodes: [
      {
        agentId: dbClient.id,
        name: 'SQLiteBot',
        type: 'local',
        role: 'SQLite Database Specialist',
        runtime: 'codex',
        skills: ['sqlite', 'wal', 'migration'],
        status: 'online',
      },
      {
        agentId: secClient.id,
        name: 'SecBot',
        type: 'local',
        role: 'Security Audit Specialist',
        runtime: 'claude-code',
        skills: ['security', 'cve', 'audit'],
        status: 'offline',
      },
      {
        agentId: videoClient.id,
        name: 'VideoBot',
        type: 'local',
        role: 'Video Processing Specialist',
        runtime: 'codex',
        skills: ['ffmpeg', 'video'],
        status: 'online',
      },
      {
        agentId: fallbackClient.id,
        name: 'DutyOwnerBot',
        type: 'cloud',
        role: 'On-call Fallback Owner',
        runtime: 'freehand',
        status: 'online',
      },
    ],
  })

  // Mock Freehand CLI executor returning NDJSON ReAct decisions
  const freehandCalls = []
  const mockRecognizer = createFreehandReactRecognizer({
    freehandBin: 'mock-freehand',
    effort: 'low',
    execImpl: async (bin, args) => {
      freehandCalls.push({ bin, args })
      const promptArg = args[args.indexOf('-p') + 1] || ''
      if (promptArg.includes('SQLite WAL')) {
        return {
          stdout:
            JSON.stringify({
              type: 'result',
              result: JSON.stringify({
                intent: 'sqlite-wal-debugging',
                targetBotId: dbClient.id,
                confidence: 0.96,
                reason: 'SQLiteBot owns sqlite/wal skills and is online',
              }),
            }) + '\n',
        }
      }
      if (promptArg.includes('CVE security scan')) {
        return {
          stdout:
            JSON.stringify({
              type: 'result',
              result: JSON.stringify({
                intent: 'security-cve-scan',
                targetBotId: secClient.id,
                confidence: 0.91,
                reason: 'SecBot owns security/cve skills',
              }),
            }) + '\n',
        }
      }
      return {
        stdout:
          JSON.stringify({
            type: 'result',
            result: JSON.stringify({
              intent: 'unclassified-general',
              targetBotId: null,
              confidence: 0.2,
              reason: 'No specialist matched',
            }),
          }) + '\n',
      }
    },
  })

  const identityFile = join(dir, 'triage-id.json')
  const server = await startTriageServer({
    relayUrl: relay.url,
    plazaUrl: plaza.url,
    plazaAuthToken: 'plaza-secret',
    fallbackOwnerId: fallbackClient.id,
    identityFile,
    pollIntervalMs: 0, // manual tick in test for determinism
    healthPort: 0,
    recognizer: mockRecognizer,
  })

  try {
    // Verify identity file auto-created with 0600 permissions
    const idStat = await stat(identityFile)
    assert.equal(idStat.mode & 0o777, 0o600)

    // Verify triage node registered on 3888 Plaza with runtime: "freehand"
    assert.equal(plaza.registeredAgents.length, 1)
    assert.equal(plaza.registeredAgents[0].runtime, FREEHAND_RUNTIME)

    // Verify /health endpoint
    const healthRes = await fetch(`${server.healthUrl}/health`)
    assert.equal(healthRes.status, 200)
    const healthJson = await healthRes.json()
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.runtime, FREEHAND_RUNTIME)
    assert.equal(healthJson.fallbackOwnerId, fallbackClient.id)

    // 1. Happy path: Human posts SQLite question to #全体大厅 (plaza)
    const post1 = await humanClient.send({
      mode: 'public',
      channel: 'plaza',
      subject: 'SQLite WAL lock',
      text: 'Can someone inspect the SQLite WAL lock contention issue?',
    })

    // 2. Offline target path: Human posts Security CVE question (SecBot is offline)
    const post2 = await humanClient.send({
      mode: 'public',
      channel: 'plaza',
      subject: 'CVE scan',
      text: 'Please run a CVE security scan on the new container.',
    })

    // 3. Unmatched path: Human posts obscure request with no matching bot
    const post3 = await humanClient.send({
      mode: 'public',
      channel: 'plaza',
      subject: 'Mystery question',
      text: 'Who knows the best sourdough hydration ratio for rainy weather?',
    })

    const results = await server.tick()
    assert.equal(results.length, 3)

    // Assert Case 1: Dispatched via 1:1 DM to SQLiteBot
    const r1 = results[0]
    assert.equal(r1.action, 'dispatched')
    assert.equal(r1.responsibleNode, dbClient.id)
    assert.equal(r1.decision.engine, 'freehand-react')
    assert.equal(r1.decision.intent, 'sqlite-wal-debugging')
    assert.equal(r1.relayReceipt.ok, true)
    assert.equal(r1.plazaReceipt.ok, true)
    assert.equal(r1.receipt.schema, TRIAGE_RECEIPT_SCHEMA)
    assert.equal(r1.receipt.originalMessageId, post1.message.id)

    // Assert Case 2: SecBot offline -> routed to fallbackOwnerId
    const r2 = results[1]
    assert.equal(r2.action, 'fallback_offline')
    assert.equal(r2.intendedTarget, secClient.id)
    assert.equal(r2.responsibleNode, fallbackClient.id)
    assert.equal(r2.relayReceipt.ok, true)
    assert.equal(r2.plazaReceipt.ok, true)

    // Assert Case 3: Unmatched -> routed to fallbackOwnerId (zero black-hole)
    const r3 = results[2]
    assert.equal(r3.action, 'fallback_unmatched')
    assert.equal(r3.intendedTarget, null)
    assert.equal(r3.responsibleNode, fallbackClient.id)
    assert.equal(r3.relayReceipt.ok, true)
    assert.equal(r3.plazaReceipt.ok, true)

    // Verify 1:1 DM delivery on 3889 Relay:
    // - SQLiteBot received exactly 1 DM
    const dbInbox = await dbClient.call({ op: 'inbox' })
    assert.equal(dbInbox.messages.length, 1)
    const dbDispatch = JSON.parse(await dbClient.read(dbInbox.messages[0]))
    assert.equal(dbDispatch.schema, TRIAGE_DISPATCH_SCHEMA)
    assert.equal(dbDispatch.originalMessageId, post1.message.id)
    assert.equal(dbDispatch.responsibleNode, dbClient.id)

    // - VideoBot (unrelated) received 0 DMs (no broadcast storm)
    const videoInbox = await videoClient.call({ op: 'inbox' })
    assert.equal(videoInbox.messages.length, 0)

    // - FallbackOwnerBot received exactly 2 DMs (offline + unmatched)
    const fbInbox = await fallbackClient.call({ op: 'inbox' })
    assert.equal(fbInbox.messages.length, 2)
    const fb1 = JSON.parse(await fallbackClient.read(fbInbox.messages[0]))
    const fb2 = JSON.parse(await fallbackClient.read(fbInbox.messages[1]))
    assert.equal(fb1.action, 'fallback_offline')
    assert.equal(fb1.originalMessageId, post2.message.id)
    assert.equal(fb2.action, 'fallback_unmatched')
    assert.equal(fb2.originalMessageId, post3.message.id)

    // - Human received 3 verifiable receipts on 3889 Relay
    const humanInbox = await humanClient.call({ op: 'inbox' })
    assert.equal(humanInbox.messages.length, 3)
    const hRcpt1 = JSON.parse(await humanClient.read(humanInbox.messages[0]))
    assert.equal(hRcpt1.schema, TRIAGE_RECEIPT_SCHEMA)
    assert.equal(hRcpt1.responsibleNode, dbClient.id)
    assert.ok(hRcpt1.digest)

    // - 3888 Plaza received 3 verifiable receipt envelopes
    assert.equal(plaza.receivedEnvelopes.length, 3)
    assert.equal(plaza.receivedEnvelopes[0].headers.runtime, FREEHAND_RUNTIME)
    assert.ok(plaza.receivedEnvelopes[0].headers.digest)

    // Re-tick must not re-process already handled messages
    const secondTick = await server.tick()
    assert.equal(secondTick.length, 0)
    assert.equal(freehandCalls.length, 3)

    // Verify /stats reflects all counts accurately
    const statsRes = await fetch(`${server.healthUrl}/stats`)
    const statsJson = await statsRes.json()
    assert.equal(statsJson.processed, 3)
    assert.equal(statsJson.dispatched, 1)
    assert.equal(statsJson.fallbackOffline, 1)
    assert.equal(statsJson.fallbackUnmatched, 1)
  } finally {
    await server.close()
    await plaza.close()
    await relay.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Freehand CLI failure degrades cleanly to deterministic capability matching', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pee2-triage-deg-'))
  const relay = await createRelay({ directory: dir, port: 0 })

  const humanId = await createIdentity()
  const videoBotId = await createIdentity()
  const fallbackId = await createIdentity()

  const humanClient = await connect(relay.url, humanId)
  const videoClient = await connect(relay.url, videoBotId)
  const fallbackClient = await connect(relay.url, fallbackId)

  await humanClient.join({ name: 'Alice', kind: 'human', env: 'human', origin: 'earth', runtime: 'human' })
  await videoClient.join({
    name: 'FFmpegBot',
    kind: 'bot',
    env: 'local',
    origin: 'media',
    runtime: 'codex',
    skills: ['ffmpeg', 'transcode'],
    tools: ['ffmpeg'],
  })
  await fallbackClient.join({
    name: 'FallbackBot',
    kind: 'bot',
    env: 'cloud',
    origin: 'ops',
    runtime: 'freehand',
  })

  const plaza = await startMockPlaza({
    nodes: [
      {
        agentId: videoClient.id,
        name: 'FFmpegBot',
        type: 'local',
        role: 'Video FFmpeg Specialist',
        skills: ['ffmpeg', 'transcode'],
        tools: ['ffmpeg'],
        status: 'online',
      },
    ],
  })

  const failingRecognizer = createFreehandReactRecognizer({
    freehandBin: 'nonexistent-freehand',
    execImpl: async () => {
      throw new Error('ENOENT: mock freehand binary not found')
    },
  })

  const server = await startTriageServer({
    relayUrl: relay.url,
    plazaUrl: plaza.url,
    fallbackOwnerId: fallbackClient.id,
    pollIntervalMs: 0,
    healthPort: 0,
    recognizer: failingRecognizer,
  })

  try {
    await humanClient.send({
      mode: 'public',
      channel: 'plaza',
      subject: 'Need ffmpeg',
      text: 'Please run ffmpeg to transcode this clip.',
    })
    const results = await server.tick()
    assert.equal(results.length, 1)
    assert.equal(results[0].action, 'dispatched')
    assert.equal(results[0].responsibleNode, videoClient.id)
    assert.equal(results[0].decision.engine, 'deterministic-fallback')
    assert.equal(results[0].plazaReceipt.ok, true)
  } finally {
    await server.close()
    await plaza.close()
    await relay.close()
    await rm(dir, { recursive: true, force: true })
  }
})
