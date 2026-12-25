import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { createRelay } from '../lib/http.mjs'
import { leaseMs as RELAY_LEASE_MS } from '../lib/participants.mjs'
import { createIdentity } from '../web/identity.js'
import { KNOWN_RUNTIMES, MultiRuntimeNode } from './index.mjs'

async function runConcurrentFleetScenario(t, nodeCount, evictCount) {
  const totalStart = performance.now()

  // Always start an isolated ephemeral relay on port 0 (never live 3889).
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  const port = Number(new URL(relay.url).port)
  assert.ok(port > 0 && port !== 3889 && port !== 3888, `expected ephemeral port, got ${port}`)
  t.after(async () => {
    await relay.close().catch(() => {})
  })

  // 1. Pre-generate cryptographic identities (ES256 + RSA-2048).
  const idStart = performance.now()
  const identities = await Promise.all(Array.from({ length: nodeCount }, () => createIdentity()))
  const identityGenMs = +(performance.now() - idStart).toFixed(1)

  // 2. Construct heterogeneous multi-runtime fleet.
  const nodes = identities.map((identity, i) => {
    const runtime = KNOWN_RUNTIMES[i % KNOWN_RUNTIMES.length]
    const env = runtime === 'grok-bot' ? 'cloud' : 'local'
    return new MultiRuntimeNode({
      baseUrl: relay.url,
      identity,
      descriptor: {
        name: `stress-${nodeCount}-${runtime}-${i}`,
        runtime,
        env,
        model: `model-${runtime}`,
        tools: [`tool-${runtime}`, 'heartbeat-v1'],
        skills: [`skill-${i % 5}`],
        topics: ['stress-test'],
      },
      heartbeatOptions: {
        requestTimeoutMs: 10_000,
      },
    })
  })

  t.after(async () => {
    await Promise.all(nodes.map(n => n.stop({ sendOffline: false }).catch(() => {})))
  })

  // 3. Concurrent registration of all N nodes.
  const regStart = performance.now()
  const registrations = await Promise.all(nodes.map(n => n.start({ startHeartbeat: false })))
  const registrationMs = +(performance.now() - regStart).toFixed(1)
  assert.equal(registrations.length, nodeCount)
  for (const reg of registrations) {
    assert.equal(reg.created, true)
    assert.equal(reg.leaseMs, RELAY_LEASE_MS)
    assert.ok(reg.node.online)
  }

  // 4. Two concurrent adaptive heartbeat rounds across all N nodes.
  const hb1Start = performance.now()
  const round1 = await Promise.all(nodes.map(n => n.pulse()))
  const heartbeatRound1Ms = +(performance.now() - hb1Start).toFixed(1)
  for (const r of round1) {
    assert.equal(r.ok, true)
    assert.ok(r.nextIntervalMs > 0 && r.nextIntervalMs < RELAY_LEASE_MS)
  }

  const hb2Start = performance.now()
  const round2 = await Promise.all(nodes.map(n => n.pulse()))
  const heartbeatRound2Ms = +(performance.now() - hb2Start).toFixed(1)
  for (const r of round2) {
    assert.equal(r.ok, true)
    assert.ok(r.nextIntervalMs > 0 && r.nextIntervalMs < RELAY_LEASE_MS)
  }

  const rtts = [...round1, ...round2].map(r => r.rttMs)
  const avgRttMs = +(rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(1)
  const maxRttMs = Math.max(...rtts)

  // 5. Capability directory sync from observer node (index 0) across entire fleet.
  const observer = nodes[0]
  const allIds = nodes.map(n => n.id)
  const syncStart = performance.now()
  const sync1 = await observer.syncDirectory({ meetIds: allIds })
  const directorySyncMs = +(performance.now() - syncStart).toFixed(1)
  assert.equal(sync1.total, nodeCount)
  assert.equal(observer.directory.list({ onlineOnly: true }).length, nodeCount)

  const summary = observer.directory.runtimeSummary()
  const perRuntime = nodeCount / KNOWN_RUNTIMES.length
  for (const rt of KNOWN_RUNTIMES) {
    assert.equal(summary[rt]?.online, perRuntime, `expected ${perRuntime} online for ${rt}`)
  }
  assert.equal(observer.directory.findByCapability({ tool: 'heartbeat-v1' }).length, nodeCount)

  // 6. Stop `evictCount` nodes concurrently and verify dead-node eviction.
  const victims = nodes.slice(nodeCount - evictCount)
  const evictStart = performance.now()
  await Promise.all(victims.map(n => n.stop({ sendOffline: true })))
  const sync2 = await observer.syncDirectory()
  const evictionSyncMs = +(performance.now() - evictStart).toFixed(1)

  assert.equal(sync2.evicted.length, evictCount)
  assert.equal(observer.directory.list({ onlineOnly: true }).length, nodeCount - evictCount)
  for (const v of victims) {
    assert.equal(observer.directory.get(v.id), null)
  }

  const totalMs = +(performance.now() - totalStart).toFixed(1)
  const metrics = {
    nodeCount,
    ephemeralPort: port,
    relayLeaseMs: RELAY_LEASE_MS,
    identityGenMs,
    registrationMs,
    heartbeatRound1Ms,
    heartbeatRound2Ms,
    avgRttMs,
    maxRttMs,
    directorySyncMs,
    evictionCount: evictCount,
    evictionSyncMs,
    totalMs,
  }
  console.log(`[STRESS-${nodeCount}]`, JSON.stringify(metrics))
  return metrics
}

test('E2E stress: 50 concurrent multi-runtime nodes on ephemeral port-0 relay', async t => {
  const m = await runConcurrentFleetScenario(t, 50, 10)
  assert.equal(m.nodeCount, 50)
})

test('E2E stress: 100 concurrent multi-runtime nodes on ephemeral port-0 relay', async t => {
  const m = await runConcurrentFleetScenario(t, 100, 20)
  assert.equal(m.nodeCount, 100)
})
