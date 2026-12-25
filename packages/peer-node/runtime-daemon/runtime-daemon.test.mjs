import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GEMINI_MODEL,
  RECEIPT_SCHEMA,
  createMemorySessionStore,
  resolveSession,
  runTurn,
} from './contract.mjs'
import { createDefaultAdapterRegistry } from './adapters/index.mjs'
import { createRuntimeDaemon, parseSpawnSpecs } from './daemon.mjs'
import { runHumanToAgentTurn } from './run-cli.mjs'

function startMockGeminiServer({ delayMs = 0 } = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk.toString('utf8') })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      requests.push({
        url: req.url,
        auth: req.headers.authorization || '',
        body,
      })
      const lastUser = [...(body.messages || [])].reverse().find(m => m.role === 'user')?.content || ''
      const reply = `mock-gemini[${body.model}]: ${lastUser} (turns=${(body.messages || []).length})`
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: `msg_mock_${requests.length}`,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
        }))
      }, delayMs)
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

function createMockRelayHub() {
  let seq = 0
  const nodes = new Map()
  const messages = []

  function connectMock(_url, identity) {
    const id = identity.id
    return Promise.resolve({
      id,
      info: { protocol: 'bot-node/1', serverId: 'mock-relay' },
      async join(profile) {
        const created = !nodes.has(id)
        const node = { id, ...profile, online: true }
        nodes.set(id, node)
        return { created, node }
      },
      async call(body) {
        if (body.op === 'presence') return { ok: true }
        if (body.op === 'profile') return { profile: nodes.get(id) }
        if (body.op === 'self') return { node: nodes.get(id), observations: [] }
        if (body.op === 'meet') return { ok: true }
        if (body.op === 'ack') return { ok: true }
        if (body.op === 'inbox') {
          const after = Number(body.after || 0)
          const inbox = messages.filter(m => m.seq > after && (m.to || []).includes(id))
          return { messages: inbox }
        }
        return { ok: true }
      },
      async send({ mode = 'private', channel = 'plaza', to = [], text, parentId, requestId }) {
        seq += 1
        const msg = {
          id: `m_${seq}`,
          seq,
          mode,
          channel,
          from: id,
          to,
          text,
          parentId: parentId || null,
          requestId: requestId || null,
          at: Date.now(),
        }
        messages.push(msg)
        return { message: msg, duplicate: false }
      },
      async read(message) {
        return message.text
      },
    })
  }

  function injectMessage({ from, to, text, channel = 'plaza' }) {
    seq += 1
    const msg = {
      id: `in_${seq}`,
      seq,
      mode: 'private',
      channel,
      from,
      to: Array.isArray(to) ? to : [to],
      text,
      at: Date.now(),
    }
    messages.push(msg)
    return msg
  }

  return { connectMock, injectMessage, messages, nodes }
}

test('GeminiAdapter: gateway mode calls NEON gateway and preserves per-session history', async () => {
  const gw = await startMockGeminiServer()
  try {
    const registry = createDefaultAdapterRegistry()
    const adapter = registry.create('gemini', {
      baseUrl: gw.baseUrl,
      apiKey: 'test-token-not-real',
      model: DEFAULT_GEMINI_MODEL,
    })
    const store = createMemorySessionStore()
    const env1 = { id: 'e1', from: 'peer-a', senderPeerId: 'peer-a', text: 'hello 1' }
    const session = resolveSession(env1, store, { botId: 'bot-g', runtime: 'gemini' })
    const out1 = await runTurn(session, env1, { executor: adapter.createExecutor(), store })
    assert.equal(out1.status, 'completed')
    assert.match(out1.reply, /gemini-neon-task/)
    assert.equal(gw.requests[0].auth, 'Bearer test-token-not-real')

    const env2 = { id: 'e2', from: 'peer-a', senderPeerId: 'peer-a', text: 'follow up 2' }
    const out2 = await runTurn(session, env2, { executor: adapter.createExecutor(), store })
    assert.match(out2.reply, /follow up 2/)
    // system + user1 + assistant1 + user2 = 4 messages
    assert.equal(gw.requests[1].body.messages.length, 4)
  } finally {
    await gw.close()
  }
})

test('FreehandAdapter: supports both Gemini NEON gateway mode and CLI env pass-through', async () => {
  const gw = await startMockGeminiServer()
  const dir = await mkdtemp(join(tmpdir(), 'pn-fh-'))
  try {
    const registry = createDefaultAdapterRegistry()
    // 1. Gateway mode
    const fhGw = registry.create('freehand', {
      mode: 'gateway',
      baseUrl: gw.baseUrl,
      apiKey: 'fh-test-key',
    })
    const r1 = await fhGw.executeTurn({ prompt: 'ping freehand gw', session: {} })
    assert.equal(r1.meta.mode, 'gateway')
    assert.match(r1.reply, /ping freehand gw/)

    // 2. CLI mode with env pass-through
    const mockBin = join(dir, 'mock-freehand.mjs')
    await writeFile(mockBin, `#!/usr/bin/env node
console.log(JSON.stringify({
  hasNeonKey: Boolean(process.env.GEMINI_NEON_GATEWAY_API_KEY),
  hasFreehandKey: Boolean(process.env.FREEHAND_LEONHART_API_KEY),
  hasOpenAiBase: process.env.OPENAI_BASE_URL,
  args: process.argv.slice(2),
}))
`, { mode: 0o755 })
    const fhCli = registry.create('freehand', {
      mode: 'cli',
      command: process.execPath,
      args: [mockBin, '{prompt}'],
      baseUrl: gw.baseUrl,
      apiKey: 'fh-test-key',
    })
    const r2 = await fhCli.executeTurn({ prompt: 'check env', session: {} })
    const parsed = JSON.parse(r2.reply)
    assert.equal(parsed.hasNeonKey, true)
    assert.equal(parsed.hasFreehandKey, true)
    assert.equal(parsed.hasOpenAiBase, gw.baseUrl)
    assert.deepEqual(parsed.args, ['check env'])
  } finally {
    await gw.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('DshAdapter: supports Gemini NEON gateway mode, external CLI mode, and blocks deprecated grok-pro', async () => {
  const gw = await startMockGeminiServer()
  const dir = await mkdtemp(join(tmpdir(), 'pn-dsh-'))
  try {
    const registry = createDefaultAdapterRegistry()
    // Guardrail: never allow grok-pro
    assert.throws(() => registry.create('dsh', { mode: 'cli', command: '/usr/local/bin/grok-pro' }), /deprecated binary/)

    // Gateway mode (default)
    const dshGw = registry.create('dsh', { baseUrl: gw.baseUrl, apiKey: 'dsh-test-key' })
    assert.equal(dshGw.mode, 'gateway')
    const r1 = await dshGw.executeTurn({ prompt: 'dsh gateway task', session: {} })
    assert.match(r1.reply, /dsh gateway task/)

    // External CLI mode
    const mockDsh = join(dir, 'mock-dsh.mjs')
    await writeFile(mockDsh, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const input = readFileSync(0, 'utf8').trim()
console.log('dsh-cli:' + input + ':gw=' + Boolean(process.env.GEMINI_NEON_GATEWAY_API_KEY))
`, { mode: 0o755 })
    const dshCli = registry.create('dsh', {
      mode: 'cli',
      command: process.execPath,
      args: [mockDsh],
      baseUrl: gw.baseUrl,
      apiKey: 'dsh-test-key',
    })
    const r2 = await dshCli.executeTurn({ prompt: 'hello dsh', session: {} })
    assert.equal(r2.reply, 'dsh-cli:hello dsh:gw=true')
  } finally {
    await gw.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('CodexAdapter, AcpAdapter (JSON-RPC stdio), and CustomCliAdapter all execute cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pn-adapters-'))
  try {
    const registry = createDefaultAdapterRegistry()

    // Mock Codex CLI
    const mockCodex = join(dir, 'mock-codex.mjs')
    await writeFile(mockCodex, `#!/usr/bin/env node
console.log('codex-ok:' + process.argv.slice(2).join('|'))
`, { mode: 0o755 })
    const codex = registry.create('codex', {
      mode: 'cli',
      command: process.execPath,
      args: [mockCodex, 'exec', '{prompt}'],
    })
    const rCodex = await codex.executeTurn({ prompt: 'build feature', session: {} })
    assert.equal(rCodex.reply, 'codex-ok:exec|build feature')

    // Mock ACP JSON-RPC 2.0 stdio agent
    const mockAcp = join(dir, 'mock-acp.mjs')
    await writeFile(mockAcp, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
let count = 0
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }))
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_sess_1' } }))
  } else if (msg.method === 'session/prompt') {
    count += 1
    const text = msg.params.prompt[0].text
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { reply: 'acp-reply#' + count + ':' + text, stopReason: 'end_turn' },
    }))
  }
})
`, { mode: 0o755 })
    const acp = registry.create('acp', { mode: 'acp', command: process.execPath, args: [mockAcp] })
    const acpSession = { sessionKey: 'dm:peer-1' }
    const rAcp1 = await acp.executeTurn({ prompt: 'first acp', session: acpSession })
    const rAcp2 = await acp.executeTurn({ prompt: 'second acp', session: acpSession })
    assert.equal(rAcp1.reply, 'acp-reply#1:first acp')
    assert.equal(rAcp2.reply, 'acp-reply#2:second acp')
    assert.equal(rAcp1.meta.acpSessionId, 'acp_sess_1')
    await acp.close()

    // Mock Custom CLI
    const mockCli = join(dir, 'mock-cli.mjs')
    await writeFile(mockCli, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
console.log('custom:' + readFileSync(0, 'utf8').trim())
`, { mode: 0o755 })
    const custom = registry.create('custom-cli', { mode: 'cli', command: process.execPath, args: [mockCli], promptVia: 'stdin' })
    const rCustom = await custom.executeTurn({ prompt: 'orca fleet', session: {} })
    assert.equal(rCustom.reply, 'custom:orca fleet')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RuntimeDaemon: activates 3 nodes and processes 3 concurrent A2A envelopes in parallel + dynamic POST /nodes', async () => {
  const gw = await startMockGeminiServer({ delayMs: 140 })
  const hub = createMockRelayHub()
  const dir = await mkdtemp(join(tmpdir(), 'pn-daemon-'))
  const daemon = await createRuntimeDaemon({
    relayUrl: 'http://127.0.0.1:3889',
    reportUrl: '',
    identitiesDir: dir,
    port: 0,
    autoPoll: false,
    maxConcurrency: 6,
    connectImpl: hub.connectMock,
    nodes: [
      { slug: 'gemini-alpha', name: 'Gemini · Alpha', adapter: 'gemini', runtime: 'gemini', baseUrl: gw.baseUrl, apiKey: 'k' },
      { slug: 'freehand-gemini', name: 'Freehand · Gemini', adapter: 'freehand', runtime: 'freehand', mode: 'gateway', baseUrl: gw.baseUrl, apiKey: 'k' },
      { slug: 'dsh-gemini', name: 'DSH · Gemini', adapter: 'dsh', runtime: 'dsh', mode: 'gateway', baseUrl: gw.baseUrl, apiKey: 'k' },
    ],
  })

  try {
    assert.equal(daemon.nodes.size, 3)
    const slugs = ['gemini-alpha', 'freehand-gemini', 'dsh-gemini']
    for (const s of slugs) {
      hub.injectMessage({ from: 'n_sender_peer', to: daemon.nodes.get(s).peerId, text: `parallel task for ${s}` })
    }

    const t0 = Date.now()
    const results = await daemon.pollOnce()
    const wallClockMs = Date.now() - t0
    assert.equal(results.length, 3)
    const sumDurationMs = results.reduce((acc, r) => acc + r.timing.durationMs, 0)
    // True parallel proof: 3 x ~140ms turns must finish much faster than serial (~420ms)
    assert.ok(wallClockMs < sumDurationMs * 0.75, `Expected parallel execution: wall=${wallClockMs}ms, sum=${sumDurationMs}ms`)

    // Verify replies and peernode.receipt/1 receipts on relay
    const receipts = hub.messages.filter(m => {
      try { return JSON.parse(m.text)?.schema === RECEIPT_SCHEMA } catch { return false }
    })
    assert.equal(receipts.length, 3)

    // Verify HTTP /health, /nodes, dynamic POST /nodes, and POST /dispatch
    const health = await (await fetch(`${daemon.url}/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.nodeCount, 3)
    assert.ok(health.maxObservedConcurrency >= 3)

    const createRes = await (await fetch(`${daemon.url}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'gemini-beta',
        name: 'Gemini · Beta',
        adapter: 'gemini',
        runtime: 'gemini',
        baseUrl: gw.baseUrl,
        apiKey: 'k',
      }),
    })).json()
    assert.equal(createRes.ok, true)
    assert.equal(createRes.activated[0].slug, 'gemini-beta')
    assert.equal(daemon.nodes.size, 4)

    const dispatchRes = await (await fetch(`${daemon.url}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: ['gemini-alpha', 'gemini-beta'], prompt: 'fanout ping' }),
    })).json()
    assert.equal(dispatchRes.ok, true)
    assert.equal(dispatchRes.results.length, 2)
    assert.ok(dispatchRes.wallClockMs < dispatchRes.sumDurationMs * 0.85)
  } finally {
    await daemon.close()
    await gw.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('run-cli: executes Gemini turn and auto-reports agent_observed turn to 3892 /v1/report-turn', async () => {
  const gw = await startMockGeminiServer()
  const reported = []
  const mock3892 = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c.toString('utf8') })
    req.on('end', () => {
      reported.push({ url: req.url, auth: req.headers.authorization || '', body: JSON.parse(raw) })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, seq: 999, plazaMessageId: 'pm_test_1', relay: { mode: 'envelope' } }))
    })
  })
  await new Promise(r => mock3892.listen(0, '127.0.0.1', r))
  const reportPort = mock3892.address().port

  try {
    const out = await runHumanToAgentTurn({
      adapter: 'gemini',
      prompt: 'summarize peer node',
      human: 'human-nika',
      agent: 'gemini-alpha',
      baseUrl: gw.baseUrl,
      apiKey: 'cli-test-key',
      reportUrl: `http://127.0.0.1:${reportPort}`,
      reportToken: 'report-bearer-secret',
    })
    assert.equal(out.ok, true)
    assert.match(out.reply, /summarize peer node/)
    assert.equal(out.report.seq, 999)
    assert.equal(reported.length, 1)
    assert.equal(reported[0].url, '/v1/report-turn')
    assert.equal(reported[0].auth, 'Bearer report-bearer-secret')
    assert.equal(reported[0].body.humanSlug, 'human-nika')
    assert.equal(reported[0].body.botSlug, 'gemini-alpha')
    assert.equal(reported[0].body.observerType, 'agent_observed')
    assert.equal(reported[0].body.visibility, 'envelope')

    // Also test parseSpawnSpecs helper
    const specs = parseSpawnSpecs('g1:gemini:gemini-neon-task,fh1:freehand')
    assert.equal(specs.length, 2)
    assert.equal(specs[0].slug, 'g1')
    assert.equal(specs[0].model, 'gemini-neon-task')
    assert.equal(specs[1].adapter, 'freehand')
  } finally {
    await new Promise(r => mock3892.close(r))
    await gw.close()
  }
})

test('Codex, ACP, and custom-cli default to Gemini NEON gateway instead of other model quotas', async () => {
  const gw = await startMockGeminiServer()
  try {
    const registry = createDefaultAdapterRegistry()
    for (const name of ['codex', 'acp', 'custom-cli', 'gemini', 'freehand', 'dsh']) {
      const adapter = registry.create(name, {
        baseUrl: gw.baseUrl,
        apiKey: 'default-gemini-key',
      })
      assert.equal(adapter.mode, 'gateway', name + ' should default to gateway')
      assert.equal(adapter.model, DEFAULT_GEMINI_MODEL, name + ' should default to gemini-neon-task')
      const out = await adapter.executeTurn({ prompt: 'default ' + name, session: {} })
      assert.equal(out.meta.mode, 'gateway')
      assert.match(out.reply, /gemini-neon-task/)
      assert.match(out.reply, new RegExp('default ' + name))
    }
    assert.equal(gw.requests.length, 6)
    for (const req of gw.requests) {
      assert.equal(req.body.model, DEFAULT_GEMINI_MODEL)
      assert.equal(req.auth, 'Bearer default-gemini-key')
    }
  } finally {
    await gw.close()
  }
})
