import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import { createRelay } from '../lib/http.mjs'
import { createIdentity } from '../web/identity.js'
import { connect } from '../web/client.js'
import { createCore } from './core.mjs'
import { createHttpServer } from './server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const plazaServer = join(here, '../../../apps/plaza/server.mjs')

async function freePort() {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'pee5-mcp-'))
  const relay = await createRelay({ directory: join(dir, 'relay'), port: 0 })
  const ids = {}
  const nodes = []
  for (const [slug, name, kind, runtime] of [['human-nika', '尼卡', 'human', 'earth'], ['wx-nika', '微信助手-尼卡', 'bot', 'grok-bot'], ['human-father', '爸爸', 'human', 'earth'], ['wx-father', '微信助手-爸爸', 'bot', 'grok-bot']]) {
    const key = await createIdentity()
    const file = join(dir, slug + '.json')
    await writeFile(file, JSON.stringify(key), { mode: 0o600 })
    const client = await connect(relay.url, key)
    await client.join({ name, kind, env: kind === 'human' ? 'human' : 'cloud', origin: kind === 'human' ? 'earth' : 'cloud', runtime })
    ids[slug] = { key, client, file }
    nodes.push({ slug, name, kind, runtime, peerId: key.id, keyFile: file })
  }
  const manifestFile = join(dir, 'manifest.json')
  await writeFile(manifestFile, JSON.stringify({ nodes }))
  const plazaPort = await freePort()
  const plaza = spawn(process.execPath, [plazaServer], { env: { ...process.env, DATA_DIR: join(dir, 'plaza'), PORT: String(plazaPort) }, stdio: 'ignore' })
  const plazaUrl = 'http://127.0.0.1:' + plazaPort
  for (let i = 0; i < 50; i++) { try { if ((await fetch(plazaUrl + '/api/health')).ok) break } catch {} await new Promise((r) => setTimeout(r, 100)) }
  const core = createCore({ relayUrl: relay.url, plazaUrl, manifestFile, stateDir: join(dir, 'state'), daemonUrl: 'http://127.0.0.1:1' })
  const server = createHttpServer({ core, token: '' })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + server.address().port
  return { dir, relay, ids, plaza, plazaUrl, core, server, base, manifestFile, async close() { server.close(); plaza.kill(); await relay.close(); await rm(dir, { recursive: true, force: true }) } }
}

const rpc = async (base, body, headers = {}) => {
  const res = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
}

async function plazaHas(plazaUrl, id) {
  const s = await (await fetch(plazaUrl + '/api/state')).json()
  return s.messages.find((m) => m.id === id)
}

test('MCP HTTP: initialize, tools/list, register family, report_turn lands on 3889 + 3888, idempotent', async () => {
  const env = await setup()
  try {
    const health = await (await fetch(env.base + '/health')).json()
    assert.equal(health.ok, true)
    const init = await rpc(env.base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
    assert.equal(init.body.result.serverInfo.name, 'peernode-report')
    assert.ok(init.headers.get('mcp-session-id'))
    const note = await rpc(env.base, { jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(note.status, 202)
    const list = await rpc(env.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.deepEqual(list.body.result.tools.map((t) => t.name), ['peernode_register', 'peernode_report_turn', 'peernode_send', 'peernode_directory'])

    for (const slug of ['human-father', 'wx-father']) {
      const r = await rpc(env.base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'peernode_register', arguments: { slug } } })
      assert.equal(r.body.result.structuredContent.ok, true, JSON.stringify(r.body))
    }
    const agents = (await (await fetch(env.plazaUrl + '/api/agents')).json()).agents.map((a) => a.id)
    assert.ok(agents.includes('human-father') && agents.includes('wx-father'))

    const marker = 'MCP-E2E-' + Date.now()
    const call = await rpc(env.base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'peernode_report_turn', arguments: { humanSlug: 'human-father', botSlug: 'wx-father', direction: 'roundtrip', channel: 'wechat', userMessage: marker + ' 爸爸问', botReply: marker + ' 助手答', turnId: 'turn-' + marker } } })
    const rc = call.body.result.structuredContent
    assert.equal(rc.ok, true, JSON.stringify(rc))
    assert.ok(rc.receiptId.startsWith('rcpt_'))
    assert.equal(typeof rc.seq, 'number')
    assert.ok(rc.plazaMessageId)
    const pm = await plazaHas(env.plazaUrl, rc.plazaMessageId)
    assert.ok(pm, 'plaza message missing')
    assert.ok(JSON.stringify(pm).includes(marker))
    const relayMsg = await env.ids['wx-father'].client.call({ op: 'message', id: rc.relay.messageId })
    assert.equal(relayMsg.message.seq, rc.seq)
    assert.ok(relayMsg.message.text.includes(marker))

    const again = await rpc(env.base, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'peernode_report_turn', arguments: { humanSlug: 'human-father', botSlug: 'wx-father', direction: 'roundtrip', channel: 'wechat', userMessage: marker + ' 爸爸问', botReply: marker + ' 助手答', turnId: 'turn-' + marker } } })
    assert.equal(again.body.result.structuredContent.duplicate, true)
    assert.equal(again.body.result.structuredContent.receiptId, rc.receiptId)
    const conflict = await rpc(env.base, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'peernode_report_turn', arguments: { humanSlug: 'human-father', botSlug: 'wx-father', userMessage: 'different', turnId: 'turn-' + marker } } })
    assert.equal(conflict.body.result.isError, true)
  } finally { await env.close() }
})

test('REST + CLI share the same handlers; directory lists humans; send works', async () => {
  const env = await setup()
  try {
    for (const slug of ['human-nika', 'wx-nika']) {
      const r = await fetch(env.base + '/v1/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug }) })
      assert.equal((await r.json()).ok, true)
    }
    const marker = 'REST-' + Date.now()
    const res = await fetch(env.base + '/v1/report-turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ humanSlug: 'human-nika', botSlug: 'wx-nika', direction: 'human_to_bot', channel: 'wechat', userMessage: marker, turnId: marker }) })
    const rc = await res.json()
    assert.equal(rc.ok, true, JSON.stringify(rc))
    assert.ok(await plazaHas(env.plazaUrl, rc.plazaMessageId))

    const dir = await (await fetch(env.base + '/v1/directory?kind=human')).json()
    assert.deepEqual(dir.nodes.map((n) => n.slug).sort(), ['human-father', 'human-nika'])
    assert.equal(dir.nodes.find((n) => n.slug === 'human-nika').relay.registered, true)

    const snd = await (await fetch(env.base + '/v1/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'wx-nika', to: 'human-nika', text: 'SEND-' + marker }) })).json()
    assert.equal(snd.ok, true, JSON.stringify(snd))
    assert.ok(await plazaHas(env.plazaUrl, snd.plazaMessageId))

    const cliMarker = 'CLI-' + Date.now()
    const out = await new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [join(here, 'cli.mjs'), 'report-turn', '--human-slug', 'human-nika', '--bot-slug', 'wx-nika', '--direction', 'bot_to_human', '--channel', 'wechat', '--bot-reply', cliMarker, '--turn-id', cliMarker], { env: { ...process.env, PEERNODE_MCP_URL: env.base } })
      let s = ''; c.stdout.on('data', (d) => (s += d)); c.on('exit', () => resolve(s)); c.on('error', reject)
    })
    const cli = JSON.parse(out)
    assert.equal(cli.ok, true, out)
    assert.ok(JSON.stringify(await plazaHas(env.plazaUrl, cli.plazaMessageId)).includes(cliMarker))

    const bad = await fetch(env.base + '/v1/report-turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ humanSlug: 'human-nika' }) })
    assert.equal(bad.status, 400)
  } finally { await env.close() }
})

test('optional bearer token protects MCP and REST but not health', async () => {
  const env = await setup()
  const server = createHttpServer({ core: env.core, token: 'secret-token' })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    assert.equal((await fetch(base + '/health')).status, 200)
    assert.equal((await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401)
    assert.equal((await fetch(base + '/v1/directory', { method: 'POST' })).status, 401)
    assert.equal((await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Bearer secret-token' })).status, 200)
    assert.equal((await fetch(base + '/v1/directory', { headers: { Authorization: 'Bearer secret-token' } })).status, 200)
  } finally { server.close(); await env.close() }
})

test('stdio MCP transport answers initialize, tools/list and tools/call', async () => {
  const env = await setup()
  try {
    await fetch(env.base + '/v1/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug: 'human-nika' }) })
    const lines = await new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [join(here, 'server.mjs'), '--stdio'], { env: { ...process.env, PEERNODE_RELAY_URL: env.relay.url, PEERNODE_PLAZA_URL: env.plazaUrl, PEERNODE_MANIFEST: env.manifestFile, PEERNODE_MCP_STATE: join(env.dir, 'state'), PEERNODE_DAEMON_URL: 'http://127.0.0.1:1' } })
      let s = ''
      c.stdout.on('data', (d) => (s += d))
      c.on('exit', () => resolve(s.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))))
      c.on('error', reject)
      c.stdin.end([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'peernode_directory', arguments: {} } },
      ].map((m) => JSON.stringify(m)).join('\n') + '\n')
    })
    assert.equal(lines.length, 3)
    assert.equal(lines[0].result.protocolVersion, '2025-03-26')
    assert.equal(lines[1].result.tools.length, 4)
    assert.equal(lines[2].result.structuredContent.ok, true)
  } finally { await env.close() }
})
