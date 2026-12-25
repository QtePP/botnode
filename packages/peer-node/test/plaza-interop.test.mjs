import { peerEnv } from '../lib/env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hardenWindowsAcl, isWindows, rmWithRetry } from '../lib/fs-security.mjs'
import { createRelay } from '../lib/http.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const sibling = fileURLToPath(new URL('../../../apps/plaza/server.mjs', import.meta.url))
const entry = resolve(peerEnv('PEER_NODE_PLAZA_ENTRY') || sibling)
const skip = !peerEnv('PEER_NODE_PLAZA_ENTRY') && !existsSync(sibling) && 'requires apps/plaza or PEER_NODE_PLAZA_ENTRY'
const skipStress = skip || (peerEnv('PEER_NODE_BRIDGE_STRESS') !== '1' && 'set PEER_NODE_BRIDGE_STRESS=1')

async function startPlaza(dir, identity, target, remote) {
  // Support older Plaza builds that print the requested port when PORT=0.
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  const key = join(dir, 'bridge.json')
  await writeFile(key, JSON.stringify(identity), { mode: 0o600 })
  if (isWindows) await hardenWindowsAcl(key)
  await mkdir(join(dir, 'lib'))
  await mkdir(join(dir, 'web'))
  for (const file of ['lib/key-file.mjs', 'web/client.js']) {
    const source = new URL('../' + file, import.meta.url).href
    await writeFile(join(dir, file), 'export * from ' + JSON.stringify(source))
  }
  // Never ask the host for account usage in this contract test.
  await writeFile(join(dir, 'lib/usage.mjs'), "export function codexQuota() { throw Error('unexpected fallback') }")
  await writeFile(join(dir, 'lib/pool.mjs'), "export const readPool = () => ({status:'unknown',scope:'isolated-test'})")
  const child = spawn(process.execPath, [entry], {
    cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: {
      HOST: '127.0.0.1', PORT: String(port), DATA_DIR: join(dir, 'data'),
      PEERNODE_3889_DIR: dir, PEERNODE_3889_IDENTITY: key,
      PEERNODE_3889_URL: remote, PEERNODE_3889_CODEX_ID: target,
      ...(isWindows ? {
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        USERPROFILE: process.env.USERPROFILE || dir,
        TEMP: process.env.TEMP || tmpdir(),
        TMP: process.env.TMP || tmpdir(),
      } : {}),
    },
  })
  const exited = once(child, 'close')
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }
  try {
    const started = once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) })
    const [line] = await Promise.race([started, exited])
    assert.ok(Buffer.isBuffer(line) && line.toString().includes('127.0.0.1:' + port), 'plaza failed to bind')
  } catch (error) {
    await stop()
    throw error
  }
  async function api(path, body) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
    })
    assert.ok(response.ok, path + ' HTTP ' + response.status)
    return response.json()
  }
  return { api, stop }
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-plaza-'))
  let relay, plaza
  t.after(async () => {
    await plaza?.stop()
    await relay?.close()
    await rmWithRetry(dir, { recursive: true, force: true })
  })
  relay = await createRelay({ directory: ':memory:', port: 0 })
  const identity = await createIdentity()
  const bridge = await connect(relay.url, identity)
  const worker = await connect(relay.url, await createIdentity())
  await bridge.join({ name: 'Bridge', kind: 'bot', origin: 'plaza' })
  await worker.join({ name: 'Worker', kind: 'bot', origin: 'edge' })
  await bridge.call({ op: 'meet', target: worker.id })
  plaza = await startPlaza(dir, identity, worker.id, relay.url)
  return { dir, worker, bridge, api: plaza.api, stop: plaza.stop }
}

test('plaza bridges a single encrypted DM, imports its reply once and keeps bridge records private', { skip }, async t => {
  const { dir, worker, bridge, api, stop } = await setup(t)
  const post = (visibility, text, to = ['local-codex']) =>
    api('a2a/envelopes', { from: 'human-nika', to, text, visibility })

  await post('public', '@Codex public mention', [])
  await post('encrypted', 'group test', ['local-codex', 'local-dsh'])
  await post('envelope', 'observable envelope')
  assert.equal((await worker.wake()).status, 'sleeping')
  assert.equal((await worker.call({ op: 'inbox' })).messages.length, 0)

  const ping = 'PING-' + crypto.randomUUID()
  const pong = 'PONG-' + crypto.randomUUID()
  const { envelope, bridgeResult } = await post('encrypted', ping)
  assert.equal(bridgeResult.bridged, true)
  const turn = await worker.wake({ allowedSenders: [bridge.id] })
  assert.equal(turn.status, 'active')
  assert.equal(turn.message.id, bridgeResult.remoteId)
  assert.equal(turn.message.mode, 'private')
  assert.ok(turn.message.text.includes(ping) && turn.message.text.includes(envelope.id))
  const { replyId } = await worker.sleep({ token: turn.token, checkpoint: { summary: 'done' }, reply: pong })
  assert.equal((await bridge.wake()).status, 'sleeping')

  const synced = await api('bridge/codex/sync', {})
  assert.equal(synced.importedCount, 1)
  assert.equal(synced.quota.scope, 'isolated-test')
  assert.equal(synced.imported[0].remoteId, replyId)
  const again = await api('bridge/codex/sync', {})
  assert.equal(again.importedCount, 0)
  const status = await api('bridge/codex/status')
  assert.equal(status.outboundCount, 1)
  assert.equal(status.inboundCount, 1)
  const path = 'a2a/envelopes/' + synced.imported[0].plazaMessageId
  const { envelope: reply } = await api(path + '?viewer=human-nika')
  assert.equal(reply.parentEnvelopeId, envelope.id)
  assert.equal(reply.visibility, 'encrypted')
  assert.equal(reply.senderId, 'local-codex')
  assert.deepEqual(reply.to, ['human-nika'])
  assert.equal(reply.text, pong)
  const observer = await api(path + '?viewer=local-dsh')
  assert.equal(observer.envelope.redacted, true)
  await stop()
  const log = await readFile(join(dir, 'data/events.jsonl'), 'utf8')
  const persisted = await readFile(join(dir, 'data/state.json'), 'utf8')
  const metadata = JSON.stringify([persisted, log, status, synced, again, observer])
  assert.ok(!metadata.includes(ping) && !metadata.includes(pong), 'bridge metadata contains a private body')
})

async function fillInbox(t, count) {
  const { bridge, worker, api } = await setup(t)
  await worker.call({ op: 'meet', target: bridge.id })
  const ids = new Set()
  for (let i = 0; i < count; i++) {
    const { message } = await worker.send({ mode: 'private', to: [bridge.id], text: 'synthetic ' + i })
    ids.add(message.id)
  }
  return { ids, api, sync: () => api('bridge/codex/sync', {}) }
}

test('plaza imports all 101 private deliveries across the inbox page boundary', { skip: skipStress }, async t => {
  const { ids, sync, api } = await fillInbox(t, 101)
  const result = await sync()
  assert.equal(result.importedCount, 101)
  assert.deepEqual(new Set(result.imported.map(row => row.remoteId)), ids)
  assert.equal((await sync()).importedCount, 0)
  assert.equal((await api('bridge/codex/status')).inboundCount, 101)
})

test('overlapping plaza syncs persist one local envelope per remote delivery', { skip: skipStress }, async t => {
  const { ids, sync, api } = await fillInbox(t, 12)
  await Promise.all([sync(), sync()])
  const status = await api('bridge/codex/status')
  assert.equal(status.inboundCount, 12)
  assert.deepEqual(new Set(status.inbound.map(row => row.remoteId)), ids)
  assert.equal(new Set(status.inbound.map(row => row.plazaMessageId)).size, 12)
  assert.equal((await sync()).importedCount, 0)
})
