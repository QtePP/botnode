#!/usr/bin/env node
import { performance } from 'node:perf_hooks'
import { runSwarmScenario } from './harness.mjs'

const args = process.argv.slice(2)
const jsonOnly = args.includes('--json')
const storageIdx = args.indexOf('--storage')
const storage = storageIdx >= 0 ? args[storageIdx + 1] : 'disk'
const countsIdx = args.indexOf('--counts')
const counts = countsIdx >= 0
  ? args[countsIdx + 1].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 2)
  : [10, 50, 100]

const benchStart = performance.now()
const results = []

for (const count of counts) {
  const res = await runSwarmScenario({ count, storage, verifyPrivacy: true, commandTimeoutMs: 45000 })
  results.push(res)
  if (!jsonOnly) {
    console.log(
      `[N=${String(count).padStart(3)}] passed=${res.passed} ` +
      `spawn=${res.timingsMs.spawnAndIdentityWallMs}ms ` +
      `reg=${res.timingsMs.registerWallMs}ms (p95=${res.latenciesMs.register.p95}ms) ` +
      `hb=${res.timingsMs.heartbeatWallMs}ms (p95=${res.latenciesMs.heartbeat.p95}ms) ` +
      `dm+rcpt=${res.timingsMs.dmAndReceiptWallMs}ms (${res.counts.dmPairsVerified}/${res.counts.dmPairsAttempted} pairs) ` +
      `total=${res.timingsMs.totalWallMs}ms tax=${res.timingsMs.harnessTaxPercent}% ` +
      `ops/s=${res.throughput.protocolOpsPerSec} aggRSS=${res.memory.aggregateRssMB}MB errors=${res.counts.errorCount}`,
    )
  }
}

const summary = {
  benchmarkWallMs: Math.round((performance.now() - benchStart) * 100) / 100,
  storage,
  counts,
  results,
}

if (jsonOnly) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log('\n--- RAW BENCHMARK JSON ---')
  console.log(JSON.stringify(summary, null, 2))
}
