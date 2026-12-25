import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LocalExpertMemory,
  PeerNodeExpertCluster,
  StaticOntologyKB,
  computeEvidenceHash,
  createDefaultOntologyAndWorkload,
  runExpertBenchmark,
  summarizeLatencies,
} from './index.mjs'

test('StaticOntologyKB enforces rigid OWL class/predicate schema and rejects drift', () => {
  const w = createDefaultOntologyAndWorkload()
  const kb = new StaticOntologyKB({ classes: w.classes, predicates: w.predicates, triples: w.t0Triples })

  const valid = kb.query({ subject: 'stripe-webhook', subjectClass: 'PaymentService', predicate: 'usesHeader' })
  assert.equal(valid.matched, true)
  assert.equal(valid.answer, 'X-Stripe-Sig-V1')
  assert.equal(valid.schemaError, null)

  const unknownClass = kb.query({ subject: 'xdp-filter', subjectClass: 'KernelDataplane', predicate: 'ebpfDropReason' })
  assert.equal(unknownClass.matched, false)
  assert.equal(unknownClass.schemaError, 'OWL_UNKNOWN_CLASS')

  const unknownPred = kb.query({ subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'quic0RttReplayGuard' })
  assert.equal(unknownPred.matched, false)
  assert.equal(unknownPred.schemaError, 'OWL_UNKNOWN_PREDICATE')

  const domainViolation = kb.query({ subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'usesHeader' })
  assert.equal(domainViolation.matched, false)
  assert.equal(domainViolation.schemaError, 'OWL_DOMAIN_VIOLATION')

  const frozenReject = kb.ingestLiveUpdate({
    subject: 'stripe-webhook', subjectClass: 'PaymentService', predicate: 'usesHeader', object: 'X-Stripe-Sig-V2', objectType: 'string',
  })
  assert.equal(frozenReject.accepted, false)
  assert.equal(frozenReject.reason, 'FROZEN_SNAPSHOT_REQUIRES_MIGRATION')
})

test('LocalExpertMemory tracks live revisions, supersedes chain, schema-free fields, and evidence hashes', () => {
  const mem = new LocalExpertMemory('支付专家Bot', 'payments')
  const v1 = mem.recordExperience({
    key: 'stripe-webhook:usesHeader',
    subject: 'stripe-webhook',
    answer: 'X-Stripe-Sig-V1',
    evidenceRef: 'runbook://pay/v1',
  })
  assert.equal(v1.revision, 1)
  assert.equal(v1.supersedes, null)
  assert.equal(v1.evidenceHash, computeEvidenceHash(v1))

  const v2 = mem.recordExperience({
    key: 'stripe-webhook:usesHeader',
    subject: 'stripe-webhook',
    answer: 'X-Stripe-Sig-V2-Ed25519',
    evidenceRef: 'incident://pay/2026-12-25',
    extraFields: { rotationWindowSec: 300, rollout: 'global' },
  })
  assert.equal(v2.revision, 2)
  assert.equal(v2.supersedes, 'X-Stripe-Sig-V1')
  assert.deepEqual(v2.extraFields, { rotationWindowSec: 300, rollout: 'global' })

  const hit = mem.lookup({ key: 'stripe-webhook:usesHeader' })
  assert.equal(hit.found, true)
  assert.equal(hit.historyDepth, 2)
  assert.equal(hit.entry.answer, 'X-Stripe-Sig-V2-Ed25519')
})

test('PeerNodeExpertCluster binds ephemeral port 0 (never 3888/3889) and enforces E2EE bystander privacy', async t => {
  const w = createDefaultOntologyAndWorkload()
  const cluster = new PeerNodeExpertCluster({ storageMode: 'memory' })
  t.after(() => cluster.close())
  await cluster.start(w.expertsSpec)

  const boundPort = Number(new URL(cluster.relay.url).port)
  assert.ok(boundPort > 0 && boundPort !== 3888 && boundPort !== 3889)

  const res = await cluster.liveConsult({
    routeQuery: 'webhook E2EE',
    limit: 2,
    requestPayload: { keyByExpert: w.multiExpertCase.keyByExpert },
    probeBystander: true,
  })
  assert.equal(res.status, 'answered')
  assert.deepEqual(res.routedExperts.sort(), ['payments', 'security'])
  assert.equal(res.answers.length, 2)
  assert.equal(res.answers.every(a => a.provenanceValid), true)
  assert.equal(res.bystanderBlocked, true)
})

test('Full falsification & benchmark suite (in-memory ephemeral relay)', async () => {
  const report = await runExpertBenchmark({ storageMode: 'memory' })
  console.log('[BENCH_JSON:memory]', JSON.stringify(report))

  // Suite 1: Static T0 — both 100% accurate, Static KB faster on latency
  assert.equal(report.staticSuite.staticKbAccuracyPct, 100)
  assert.equal(report.staticSuite.peerNodeAccuracyPct, 100)
  assert.equal(report.staticSuite.peerNodeProvenancePct, 100)
  assert.ok(report.staticSuite.staticKbLatency.p50Ms < report.staticSuite.peerNodeLatency.p50Ms)

  // Suite 2: Live Updates / Stale-Knowledge Rejection — Static KB 0% vs PeerNode 100%
  assert.equal(report.staleSuite.kbOnlineMutationRejected, 10)
  assert.equal(report.staleSuite.staticKbRejectionRatePct, 0)
  assert.equal(report.staleSuite.staticKbReturnedStale, 10)
  assert.equal(report.staleSuite.peerNodeRejectionRatePct, 100)
  assert.equal(report.staleSuite.peerNodeCorrect, 10)
  assert.equal(report.staleSuite.peerNodeSupersedesLinked, 10)

  // Suite 3: Schema-Free Domain Drift — Static KB 0% vs PeerNode 100%
  assert.equal(report.driftSuite.kbSchemaMutationRejected, 10)
  assert.equal(report.driftSuite.staticKbAdaptationPct, 0)
  assert.equal(report.driftSuite.peerNodeAdaptationPct, 100)
  assert.equal(report.driftSuite.peerNodeProvenancePct, 100)

  // Suite 4: Multi-expert routing + E2EE privacy
  assert.equal(report.multiExpertSuite.status, 'answered')
  assert.deepEqual(report.multiExpertSuite.routedExperts, ['payments', 'security'])
  assert.equal(report.multiExpertSuite.allProvenanceValid, true)
  assert.equal(report.multiExpertSuite.bystanderBlocked, true)

  // Falsification Probe: Offline expert boundary
  assert.equal(report.falsificationProbes.offlineExpertBoundary.staticKbMatched, true)
  assert.equal(report.falsificationProbes.offlineExpertBoundary.peerNodeStatus, 'no_match')

  // Harness Tax sanity
  assert.ok(report.harnessTax.totalWallMs > 0)
  assert.ok(report.harnessTax.protocolCalls > 0)
  assert.ok(report.harnessTax.sealedMessages > 0)
})

test('Full falsification & benchmark suite (disk-wal ephemeral relay)', async () => {
  const report = await runExpertBenchmark({ storageMode: 'disk-wal' })
  console.log('[BENCH_JSON:disk-wal]', JSON.stringify(report))

  assert.equal(report.staticSuite.staticKbAccuracyPct, 100)
  assert.equal(report.staticSuite.peerNodeAccuracyPct, 100)
  assert.equal(report.staleSuite.staticKbRejectionRatePct, 0)
  assert.equal(report.staleSuite.peerNodeRejectionRatePct, 100)
  assert.equal(report.driftSuite.staticKbAdaptationPct, 0)
  assert.equal(report.driftSuite.peerNodeAdaptationPct, 100)
  assert.equal(report.multiExpertSuite.bystanderBlocked, true)
  assert.equal(report.falsificationProbes.offlineExpertBoundary.peerNodeStatus, 'no_match')
  assert.ok(summarizeLatencies([1, 2, 3]).p50Ms === 2)
})
