import test from 'node:test'
import assert from 'node:assert/strict'
import { startEphemeralRelay, runSwarmScenario } from './harness.mjs'

test('ephemeral relay binds port 0 and never touches live ports 3888 or 3889', async (t) => {
  const relay = await startEphemeralRelay({ directory: ':memory:' })
  t.after(() => relay.close())

  assert.ok(relay.port > 0, 'relay should bind a positive ephemeral port')
  assert.notEqual(relay.port, 3888, 'must never bind live 3888')
  assert.notEqual(relay.port, 3889, 'must never bind live 3889')

  const health = await (await fetch(relay.url + '/health')).json()
  assert.equal(health.ok, true)
  assert.equal(health.protocol, 'peer-node/1')
})

test('N=10 isolated child-process swarm verifies registration, heartbeats, encrypted 1:1 DMs, privacy, and receipts', async () => {
  const res = await runSwarmScenario({ count: 10, storage: 'disk', verifyPrivacy: true, commandTimeoutMs: 30000 })

  assert.equal(res.passed, true, `N=10 failed with errors: ${JSON.stringify(res.errors)}`)
  assert.equal(res.isolation.sampleIdentityMode, '0600')
  assert.equal(res.isolation.ciphertextLeakCount, 0)
  assert.equal(res.isolation.thirdPartyDenied, true)
  assert.equal(res.counts.spawned, 10)
  assert.equal(res.counts.registered, 10)
  assert.equal(res.counts.heartbeatsOk, 10)
  assert.equal(res.counts.dmPairsVerified, 5)
  assert.equal(res.counts.errorCount, 0)
  assert.ok(res.timingsMs.totalWallMs > 0)
  assert.ok(res.memory.aggregateRssMB > 0)
})

test('Mac concurrency ceiling benchmark across N=10, 50, 100 isolated client-side node processes (disk WAL relay)', async () => {
  const counts = [10, 50, 100]
  const results = []

  for (const count of counts) {
    const res = await runSwarmScenario({ count, storage: 'disk', verifyPrivacy: true, commandTimeoutMs: 45000 })
    results.push(res)
    console.log(
      `[CEILING N=${count}] passed=${res.passed} ` +
      `spawn=${res.timingsMs.spawnAndIdentityWallMs}ms ` +
      `reg=${res.timingsMs.registerWallMs}ms(p95=${res.latenciesMs.register.p95}ms) ` +
      `hb=${res.timingsMs.heartbeatWallMs}ms(p95=${res.latenciesMs.heartbeat.p95}ms) ` +
      `dm+rcpt=${res.timingsMs.dmAndReceiptWallMs}ms(${res.counts.dmPairsVerified}/${res.counts.dmPairsAttempted}) ` +
      `total=${res.timingsMs.totalWallMs}ms tax=${res.timingsMs.harnessTaxPercent}% ` +
      `ops/s=${res.throughput.protocolOpsPerSec} aggRSS=${res.memory.aggregateRssMB}MB err=${res.counts.errorCount}`,
    )
  }

  for (const res of results) {
    assert.equal(res.passed, true, `N=${res.count} failed: ${JSON.stringify(res.errors.slice(0, 5))}`)
    assert.equal(res.counts.registered, res.count)
    assert.equal(res.counts.heartbeatsOk, res.count)
    assert.equal(res.counts.dmPairsVerified, res.count / 2)
    assert.equal(res.isolation.ciphertextLeakCount, 0)
    assert.equal(res.isolation.thirdPartyDenied, true)
  }
})
