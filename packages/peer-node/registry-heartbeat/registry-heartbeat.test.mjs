import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRelay } from '../lib/http.mjs'
import { leaseMs as RELAY_LEASE_MS } from '../lib/participants.mjs'
import { createIdentity } from '../web/identity.js'
import {
  KNOWN_RUNTIMES,
  normalizeRuntime,
  buildRegistrationPayload,
  computeLeaseBounds,
  AdaptiveHeartbeatManager,
  CapabilityDirectory,
  MultiRuntimeNode,
} from './index.mjs'

async function startEphemeralRelay(t, options = {}) {
  const relay = await createRelay({ directory: ':memory:', port: 0, ...options })
  const port = Number(new URL(relay.url).port)
  assert.ok(port > 0 && port !== 3889 && port !== 3888, `expected ephemeral port, got ${port}`)
  t.after(async () => {
    await relay.close().catch(() => {})
  })
  return { relay, port }
}

test('runtime normalization supports multi-runtime taxonomy and rejects nationality fields', () => {
  assert.deepEqual(KNOWN_RUNTIMES, ['earth', 'grok-bot', 'codex', 'freehand', 'dsh'])
  assert.equal(normalizeRuntime('Earth'), 'earth')
  assert.equal(normalizeRuntime('grok_bot'), 'grok-bot')
  assert.equal(normalizeRuntime('Codex CLI'), 'codex')
  assert.equal(normalizeRuntime('FH'), 'freehand')
  assert.equal(normalizeRuntime('DSH'), 'dsh')
  assert.equal(normalizeRuntime('custom-wasm-v2'), 'custom-wasm-v2')

  assert.throws(
    () => buildRegistrationPayload({ name: 'bad-node', runtime: 'codex', nationality: 'US' }),
    /not allowed; declare execution runtime instead/,
  )
  assert.throws(
    () => buildRegistrationPayload({ name: 'bad-node', runtime: 'codex', country: 'JP' }),
    /not allowed/,
  )
  assert.throws(
    () => buildRegistrationPayload({ name: 'x'.repeat(41), runtime: 'freehand' }),
    /exceeds max length 40/,
  )
  assert.throws(
    () => buildRegistrationPayload({ name: 'ok', runtime: 'freehand', kind: 'human', env: 'cloud' }),
    /env="human"/,
  )
})

test('adaptive heartbeat enforces interval < 75s relay TTL and adapts to RTT and failures', async () => {
  assert.equal(RELAY_LEASE_MS, 75_000)
  const bounds = computeLeaseBounds(RELAY_LEASE_MS)
  assert.ok(bounds.minIntervalMs < bounds.baseIntervalMs)
  assert.ok(bounds.baseIntervalMs <= bounds.maxIntervalMs)
  assert.ok(bounds.maxIntervalMs < RELAY_LEASE_MS)

  // Even if caller asks for maxIntervalMs >= leaseMs, it must be clamped strictly below leaseMs.
  const clamped = computeLeaseBounds(RELAY_LEASE_MS, { maxIntervalMs: 120_000, baseIntervalMs: 80_000 })
  assert.ok(clamped.maxIntervalMs < RELAY_LEASE_MS)
  assert.ok(clamped.baseIntervalMs < RELAY_LEASE_MS)

  let now = 1_000_000
  let simulatedRtt = 20
  let shouldFail = false
  let inFlightCount = 0
  let maxConcurrent = 0

  const mgr = new AdaptiveHeartbeatManager({
    leaseMs: RELAY_LEASE_MS,
    rttHighThresholdMs: 300,
    jitterRatio: 0,
    clock: () => now,
    random: () => 0.5,
    sendHeartbeat: async () => {
      inFlightCount += 1
      maxConcurrent = Math.max(maxConcurrent, inFlightCount)
      now += simulatedRtt
      inFlightCount -= 1
      if (shouldFail) throw Object.assign(new Error('transient timeout'), { status: 503 })
      return { online: true, at: now }
    },
  })

  // Healthy low-RTT pulses relax interval upward toward maxIntervalMs (< 75_000).
  const first = await mgr.pulse()
  assert.equal(first.ok, true)
  const afterLowRtt = first.nextIntervalMs
  assert.ok(afterLowRtt > bounds.baseIntervalMs && afterLowRtt <= bounds.maxIntervalMs)

  // High RTT tightens interval downward.
  simulatedRtt = 900
  await mgr.pulse()
  const afterHighRtt = (await mgr.pulse()).nextIntervalMs
  assert.ok(afterHighRtt < afterLowRtt, `expected ${afterHighRtt} < ${afterLowRtt}`)
  assert.ok(afterHighRtt >= bounds.minIntervalMs)

  // Failure tightens interval and marks degraded.
  shouldFail = true
  const failed = await mgr.pulse()
  assert.equal(failed.ok, false)
  assert.equal(mgr.state, 'degraded')
  assert.equal(mgr.consecutiveFailures, 1)
  assert.ok(mgr.computeNextIntervalMs() < afterLowRtt)
  assert.equal(maxConcurrent, 1)
})

test('multi-runtime registration, capability directory sync, and idempotent profile updates on ephemeral relay', async t => {
  const { relay } = await startEphemeralRelay(t)

  const specs = [
    { name: 'node-earth', runtime: 'earth', env: 'local', tools: ['shell', 'git'], skills: ['ops'], topics: ['infra'] },
    { name: 'node-grok', runtime: 'grok-bot', env: 'cloud', tools: ['search'], skills: ['analysis'], topics: ['news'] },
    { name: 'node-codex', runtime: 'codex', env: 'local', tools: ['git', 'node'], skills: ['coding'], topics: ['js'] },
    { name: 'node-freehand', runtime: 'freehand', env: 'local', tools: ['bash', 'mcp'], skills: ['coding'], topics: ['swarm'] },
    { name: 'node-dsh', runtime: 'dsh', env: 'local', tools: ['cua'], skills: ['desktop'], topics: ['ui'] },
  ]

  const nodes = await Promise.all(specs.map(async descriptor => {
    const n = new MultiRuntimeNode({ baseUrl: relay.url, descriptor })
    await n.start({ startHeartbeat: false })
    t.after(() => n.stop({ sendOffline: true }))
    return n
  }))

  const observer = nodes[0]
  const peerIds = nodes.map(n => n.id)
  const synced = await observer.syncDirectory({ meetIds: peerIds })
  assert.equal(synced.total, 5)
  assert.deepEqual(observer.directory.runtimeSummary(), {
    earth: { total: 1, online: 1, offline: 0 },
    'grok-bot': { total: 1, online: 1, offline: 0 },
    codex: { total: 1, online: 1, offline: 0 },
    freehand: { total: 1, online: 1, offline: 0 },
    dsh: { total: 1, online: 1, offline: 0 },
  })

  assert.equal(observer.directory.findByRuntime('freehand').length, 1)
  assert.equal(observer.directory.findByCapability({ skill: 'coding' }).length, 2)
  assert.equal(observer.directory.findByCapability({ tool: 'git', env: 'local' }).length, 2)

  // Profile update: real change sends to relay; identical patch is a no-op.
  const codexNode = nodes[2]
  const u1 = await codexNode.updateCapabilities({ tools: ['git', 'node', 'sqlite'], busy: true })
  assert.equal(u1.changed, true)
  const u2 = await codexNode.updateCapabilities({ tools: ['sqlite', 'node', 'git'], busy: true })
  assert.equal(u2.changed, false)

  await observer.syncDirectory()
  assert.equal(observer.directory.findByCapability({ tool: 'sqlite' }).length, 1)
  assert.equal(observer.directory.get(codexNode.id).busy, true)
})

test('dead-node eviction detects both relay lease expiry (75s TTL) and local clock expiry', async t => {
  let now = Date.now()
  const { relay } = await startEphemeralRelay(t, { clock: () => now })

  const observer = new MultiRuntimeNode({
    baseUrl: relay.url,
    descriptor: { name: 'obs-evict', runtime: 'freehand', tools: ['monitor'] },
    clock: () => now,
  })
  const workerDead = new MultiRuntimeNode({
    baseUrl: relay.url,
    descriptor: { name: 'worker-dead', runtime: 'codex', tools: ['build'] },
    clock: () => now,
  })
  const workerAlive = new MultiRuntimeNode({
    baseUrl: relay.url,
    descriptor: { name: 'worker-alive', runtime: 'earth', tools: ['build'] },
    clock: () => now,
  })

  await Promise.all([
    observer.start({ startHeartbeat: false }),
    workerDead.start({ startHeartbeat: false }),
    workerAlive.start({ startHeartbeat: false }),
  ])
  t.after(async () => {
    await Promise.all([
      observer.stop({ sendOffline: false }),
      workerDead.stop({ sendOffline: false }),
      workerAlive.stop({ sendOffline: false }),
    ])
  })

  await observer.syncDirectory({ meetIds: [workerDead.id, workerAlive.id] })
  assert.equal(observer.directory.list({ onlineOnly: true }).length, 3)

  // Advance 40s: workerAlive + observer renew lease; workerDead crashes silently (no offline call).
  now += 40_000
  await observer.pulse()
  await workerAlive.pulse()

  // Advance another 40s (total 80s > 75s TTL for workerDead, only 40s for workerAlive).
  now += 40_000
  const evicted = []
  observer.directory.onEvict = entry => evicted.push(entry)
  const syncRes = await observer.syncDirectory()

  assert.equal(syncRes.evicted.length, 1)
  assert.equal(evicted[0].id, workerDead.id)
  assert.equal(evicted[0].reason, 'relay-offline')
  assert.equal(observer.directory.get(workerDead.id), null)
  assert.equal(observer.directory.get(workerAlive.id).online, true)

  // Local mirror eviction without polling relay when clock advances past leaseMs.
  const localDir = new CapabilityDirectory({
    selfId: observer.id,
    leaseMs: RELAY_LEASE_MS,
    evictMode: 'mark-offline',
    clock: () => now,
  })
  localDir.ingest([{ id: workerAlive.id, name: 'worker-alive', runtime: 'earth', online: true, lastSeen: now }])
  assert.equal(localDir.get(workerAlive.id).online, true)
  now += RELAY_LEASE_MS + 1
  const localEvicted = localDir.evictDead(now)
  assert.equal(localEvicted.length, 1)
  assert.equal(localEvicted[0].reason, 'lease-expired')
  assert.equal(localDir.get(workerAlive.id).online, false)
})

test('reconnect with exponential backoff recovers after relay outage and serverId rotation', async t => {
  const first = await createRelay({ directory: ':memory:', port: 0 })
  const port = Number(new URL(first.url).port)
  const originalServerId = (await fetch(`${first.url}/v1/info`).then(r => r.json())).serverId
  let activeRelay = first
  t.after(async () => {
    await activeRelay?.close().catch(() => {})
  })

  const identity = await createIdentity()
  const stateTransitions = []
  const node = new MultiRuntimeNode({
    baseUrl: first.url,
    identity,
    descriptor: { name: 'reconnector', runtime: 'freehand', tools: ['retry'] },
    heartbeatOptions: {
      baseBackoffMs: 20,
      maxBackoffMs: 120,
      backoffFactor: 2,
      jitterRatio: 0,
      requestTimeoutMs: 1000,
      onStateChange: e => stateTransitions.push(`${e.prev}->${e.next}`),
    },
  })

  await node.start({ startHeartbeat: false })
  t.after(() => node.stop({ sendOffline: false }))

  // Shut down relay to simulate outage.
  await first.close()
  activeRelay = null

  // Two failed reconnect attempts should record increasing exponential backoff.
  const fail1 = await node.pulse()
  assert.equal(fail1.ok, false)
  const fail2 = await node.pulse()
  assert.equal(fail2.ok, false)
  assert.equal(node.heartbeat.reconnectAttempts, 2)
  assert.equal(node.heartbeat.backoffHistory.length, 2)
  assert.ok(node.heartbeat.backoffHistory[1].backoffMs >= node.heartbeat.backoffHistory[0].backoffMs)

  // Bring up a fresh ephemeral relay on the same port (new serverId).
  activeRelay = await createRelay({ directory: ':memory:', port })
  const newServerId = (await fetch(`${activeRelay.url}/v1/info`).then(r => r.json())).serverId
  assert.notEqual(newServerId, originalServerId)

  // Next pulse fails against stale serverId/connection and triggers reconnect -> join -> online.
  const recovered = await node.pulse()
  assert.equal(recovered.ok, true)
  assert.equal(recovered.reconnected, true)
  assert.equal(node.heartbeat.state, 'online')
  assert.equal(node.heartbeat.totalReconnects, 1)
  assert.equal(node.client.info.serverId, newServerId)

  // Subsequent normal heartbeat succeeds cleanly against the new relay.
  const steady = await node.pulse()
  assert.equal(steady.ok, true)
  assert.equal(steady.reconnected, undefined)
  assert.ok(stateTransitions.includes('reconnecting->online'))
})
