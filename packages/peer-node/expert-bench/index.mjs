import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createRelay } from '../lib/http.mjs'
import { connect } from '../web/client.js'
import { consult, waitForAnswers } from '../web/consult.js'
import { createIdentity } from '../web/identity.js'
import { createDefaultOntologyAndWorkload } from './fixtures.mjs'

export { createDefaultOntologyAndWorkload }

export function summarizeLatencies(samples) {
  if (!samples.length) {
    return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const pick = p => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(3)),
    meanMs: Number(mean.toFixed(3)),
    p50Ms: Number(pick(50).toFixed(3)),
    p95Ms: Number(pick(95).toFixed(3)),
    p99Ms: Number(pick(99).toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  }
}

export function computeEvidenceHash(payload) {
  const canonical = JSON.stringify({
    domain: payload.domain,
    subject: payload.subject,
    answer: payload.answer,
    revision: payload.revision,
    evidenceRef: payload.evidenceRef,
    supersedes: payload.supersedes ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Baseline A: Static Ontology / OWL-style Knowledge Base.
 * Rigid class hierarchy, strict predicate domain/range schema, frozen T0 snapshot.
 */
export class StaticOntologyKB {
  constructor({ classes, predicates, triples, snapshotVersion = 'ontology-v1.0-T0', frozenAt = '2026-01-01T00:00:00Z' }) {
    this.classes = new Map(Object.entries(classes))
    this.predicates = new Map(Object.entries(predicates))
    this.snapshotVersion = snapshotVersion
    this.frozenAt = frozenAt
    this.triples = []
    for (const triple of triples) {
      this._validateTriple(triple)
      this.triples.push(Object.freeze({ ...triple }))
    }
  }

  _isSubClassOf(child, ancestor) {
    let cur = child
    const seen = new Set()
    while (cur) {
      if (cur === ancestor) return true
      if (seen.has(cur)) break
      seen.add(cur)
      cur = this.classes.get(cur) ?? null
    }
    return false
  }

  _validateTriple({ subjectClass, predicate, objectType }) {
    if (!this.classes.has(subjectClass)) {
      const err = new Error(`OWL_UNKNOWN_CLASS: ${subjectClass}`)
      err.code = 'OWL_UNKNOWN_CLASS'
      throw err
    }
    const spec = this.predicates.get(predicate)
    if (!spec) {
      const err = new Error(`OWL_UNKNOWN_PREDICATE: ${predicate}`)
      err.code = 'OWL_UNKNOWN_PREDICATE'
      throw err
    }
    if (!this._isSubClassOf(subjectClass, spec.domain)) {
      const err = new Error(`OWL_DOMAIN_VIOLATION: ${subjectClass} !<= ${spec.domain}`)
      err.code = 'OWL_DOMAIN_VIOLATION'
      throw err
    }
    if (objectType && spec.range && objectType !== spec.range) {
      const err = new Error(`OWL_RANGE_VIOLATION: ${objectType} != ${spec.range}`)
      err.code = 'OWL_RANGE_VIOLATION'
      throw err
    }
  }

  ingestLiveUpdate(update, { allowOnlineMutation = false } = {}) {
    if (!allowOnlineMutation) {
      return { accepted: false, reason: 'FROZEN_SNAPSHOT_REQUIRES_MIGRATION' }
    }
    try {
      this._validateTriple(update)
      this.triples.push(Object.freeze({ ...update }))
      return { accepted: true, reason: null }
    } catch (error) {
      return { accepted: false, reason: error.code || 'SCHEMA_ERROR' }
    }
  }

  query({ subject, subjectClass, predicate }) {
    const t0 = performance.now()
    if (!this.classes.has(subjectClass)) {
      return { matched: false, answer: null, schemaError: 'OWL_UNKNOWN_CLASS', provenance: this.snapshotVersion, latencyMs: performance.now() - t0 }
    }
    const spec = this.predicates.get(predicate)
    if (!spec) {
      return { matched: false, answer: null, schemaError: 'OWL_UNKNOWN_PREDICATE', provenance: this.snapshotVersion, latencyMs: performance.now() - t0 }
    }
    if (!this._isSubClassOf(subjectClass, spec.domain)) {
      return { matched: false, answer: null, schemaError: 'OWL_DOMAIN_VIOLATION', provenance: this.snapshotVersion, latencyMs: performance.now() - t0 }
    }
    const hit = this.triples.find(
      t => t.subject === subject && t.predicate === predicate && this._isSubClassOf(subjectClass, t.subjectClass),
    )
    const latencyMs = performance.now() - t0
    if (!hit) {
      return { matched: false, answer: null, schemaError: 'NO_TRIPLE_MATCH', provenance: this.snapshotVersion, latencyMs }
    }
    return {
      matched: true,
      answer: hit.object,
      schemaError: null,
      provenance: this.snapshotVersion,
      revision: hit.revision ?? 1,
      latencyMs,
    }
  }
}

/**
 * Schema-free local experience store held by each PeerNode Expert Bot.
 */
export class LocalExpertMemory {
  constructor(expertName, domain) {
    this.expertName = expertName
    this.domain = domain
    this.entries = new Map()
  }

  recordExperience({
    key,
    subject,
    answer,
    evidenceRef,
    supersedes = null,
    tags = [],
    extraFields = {},
    recordedAt = Date.now(),
  }) {
    const history = this.entries.get(key) ?? []
    const revision = history.length + 1
    const prev = history.length ? history[history.length - 1] : null
    const entry = {
      domain: this.domain,
      key,
      subject,
      answer,
      evidenceRef,
      supersedes: supersedes ?? (prev ? prev.answer : null),
      tags: [...tags],
      extraFields: { ...extraFields },
      revision,
      recordedAt,
    }
    entry.evidenceHash = computeEvidenceHash(entry)
    history.push(entry)
    this.entries.set(key, history)
    return entry
  }

  lookup({ key, subject, queryText = '' }) {
    const t0 = performance.now()
    if (key && this.entries.has(key)) {
      const history = this.entries.get(key)
      return { found: true, entry: history[history.length - 1], historyDepth: history.length, lookupMs: performance.now() - t0 }
    }
    const needle = (subject || queryText).toLowerCase()
    for (const history of this.entries.values()) {
      const latest = history[history.length - 1]
      const hay = [
        latest.key,
        latest.subject,
        ...latest.tags,
        ...Object.keys(latest.extraFields),
        ...Object.values(latest.extraFields).map(String),
      ]
        .join(' ')
        .toLowerCase()
      if (needle && hay.includes(needle)) {
        return { found: true, entry: latest, historyDepth: history.length, lookupMs: performance.now() - t0 }
      }
    }
    return { found: false, entry: null, historyDepth: 0, lookupMs: performance.now() - t0 }
  }
}

/**
 * Ephemeral PeerNode Local Expert Cluster on port 0 (never touches 3888/3889).
 */
export class PeerNodeExpertCluster {
  constructor({ storageMode = 'memory' } = {}) {
    this.storageMode = storageMode
    this.tempDir = null
    this.relay = null
    this.asker = null
    this.bystander = null
    this.experts = new Map()
    this.expertsById = new Map()
    this.timing = { relayBootMs: 0, peerSetupMs: 0, teardownMs: 0 }
    this.stats = { protocolCalls: 0, sealedMessages: 0 }
  }

  async start(expertsSpec) {
    const bootT0 = performance.now()
    let directory = ':memory:'
    if (this.storageMode === 'disk-wal') {
      this.tempDir = await mkdtemp(join(tmpdir(), 'peernode-expert-bench-'))
      directory = this.tempDir
    }
    this.relay = await createRelay({ directory, port: 0 })
    const port = new URL(this.relay.url).port
    if (port === '3888' || port === '3889') {
      throw new Error(`SAFETY_VIOLATION: relay bound forbidden port ${port}`)
    }
    this.timing.relayBootMs = performance.now() - bootT0

    const setupT0 = performance.now()
    this.asker = await connect(this.relay.url, await createIdentity())
    await this.asker.join({ name: '求助方Bot', kind: 'bot', origin: 'bench-asker', skills: ['协调'], tools: ['PeerNode'] })

    this.bystander = await connect(this.relay.url, await createIdentity())
    await this.bystander.join({ name: '旁观者Bot', kind: 'bot', origin: 'bench-bystander', skills: ['旁听'], tools: [] })

    for (const spec of expertsSpec) {
      const client = await connect(this.relay.url, await createIdentity())
      await client.join({
        name: spec.name,
        kind: 'bot',
        origin: `expert-${spec.key}`,
        skills: spec.skills,
        tools: spec.tools,
        topics: spec.topics,
      })
      const memory = new LocalExpertMemory(spec.name, spec.key)
      for (const exp of spec.initialExperiences) {
        memory.recordExperience(exp)
      }
      await this.asker.call({ op: 'meet', target: client.id })
      await client.call({ op: 'meet', target: this.asker.id })
      const entry = { key: spec.key, spec, client, memory, online: true }
      this.experts.set(spec.key, entry)
      this.expertsById.set(client.id, entry)
    }
    this.timing.peerSetupMs = performance.now() - setupT0
  }

  recordLiveExperience(expertKey, experience) {
    const expert = this.experts.get(expertKey)
    if (!expert) throw new Error(`Unknown expert: ${expertKey}`)
    return expert.memory.recordExperience(experience)
  }

  async setExpertOnline(expertKey, online) {
    const expert = this.experts.get(expertKey)
    if (!expert) throw new Error(`Unknown expert: ${expertKey}`)
    expert.online = online
    await expert.client.call({ op: 'presence', status: online ? 'online' : 'offline' })
  }

  /**
   * Perform a real E2EE P2P consult:
   * 1) Asker routes via PeerNode `consult()` (which calls `op: 'route'` then E2EE `send(mode: 'private')`)
   * 2) Targeted expert(s) read encrypted thread, decrypt locally, lookup local experience, and send E2EE reply
   * 3) Asker resumes via `waitForAnswers()` and decrypts + validates provenance hashes
   */
  async liveConsult({
    routeQuery,
    requiredTools = [],
    limit = 1,
    requestPayload,
    probeBystander = false,
  }) {
    const t0 = performance.now()
    const payloadText = JSON.stringify(requestPayload)

    // Step 1: route + E2EE private send (waitMs: 0 so we can drive the expert replies deterministically)
    const sent = await consult(this.asker, {
      query: routeQuery,
      requiredTools,
      limit,
      mode: 'private',
      text: payloadText,
      waitMs: 0,
    })
    this.stats.protocolCalls += 3 // peers/route + directory + send (+ initial thread read if matched)

    if (sent.status === 'no_match') {
      return {
        status: 'no_match',
        routedExperts: [],
        answers: [],
        bystanderBlocked: null,
        latencyMs: performance.now() - t0,
      }
    }
    this.stats.sealedMessages += 1

    let bystanderBlocked = null
    if (probeBystander) {
      try {
        await this.bystander.call({ op: 'thread', id: sent.id })
        bystanderBlocked = false
      } catch (err) {
        bystanderBlocked = err.status === 404 || err.status === 403
      }
    }

    // Step 2: Each routed expert reads the E2EE thread, decrypts, looks up local experience, and replies E2EE
    const routedExpertKeys = []
    await Promise.all(
      sent.to.map(async peerId => {
        const expert = this.expertsById.get(peerId)
        if (!expert || !expert.online) return
        routedExpertKeys.push(expert.key)
        const thread = await expert.client.call({ op: 'thread', id: sent.id })
        const decryptedText = await expert.client.read(thread.message)
        const req = JSON.parse(decryptedText)
        const lookupKey = req.keyByExpert ? req.keyByExpert[expert.key] : req.key
        const { found, entry, historyDepth } = expert.memory.lookup({
          key: lookupKey,
          subject: req.subject,
          queryText: req.queryText ?? '',
        })
        const replyBody = found
          ? {
              ok: true,
              expertKey: expert.key,
              expertId: expert.client.id,
              answer: entry.answer,
              revision: entry.revision,
              historyDepth,
              supersedes: entry.supersedes,
              evidenceRef: entry.evidenceRef,
              evidenceHash: entry.evidenceHash,
              extraFields: entry.extraFields,
            }
          : {
              ok: false,
              expertKey: expert.key,
              expertId: expert.client.id,
              answer: null,
            }
        await expert.client.send({
          mode: 'private',
          parentId: sent.id,
          to: [this.asker.id],
          text: JSON.stringify(replyBody),
        })
        this.stats.protocolCalls += 3 // thread + directory + send
        this.stats.sealedMessages += 1
      }),
    )

    // Step 3: Asker collects & decrypts E2EE answers
    const collected = await waitForAnswers(this.asker, { id: sent.id, waitMs: 500 })
    this.stats.protocolCalls += 1
    const parsedAnswers = collected.answers.map(a => {
      const body = JSON.parse(a.text)
      let provenanceValid = false
      if (body.ok) {
        const expectedHash = computeEvidenceHash({
          domain: body.expertKey,
          subject: requestPayload.subject ?? body.key ?? (requestPayload.keyByExpert ? requestPayload.keyByExpert[body.expertKey].split(':')[0] : ''),
          answer: body.answer,
          revision: body.revision,
          evidenceRef: body.evidenceRef,
          supersedes: body.supersedes,
        })
        provenanceValid = expectedHash === body.evidenceHash
      }
      return {
        ...body,
        messageId: a.id,
        from: a.from,
        provenanceValid,
      }
    })

    return {
      status: collected.status,
      threadId: sent.id,
      routedExperts: routedExpertKeys,
      answers: parsedAnswers,
      bystanderBlocked,
      latencyMs: performance.now() - t0,
    }
  }

  async close() {
    const t0 = performance.now()
    if (this.relay) {
      await this.relay.close()
      this.relay = null
    }
    if (this.tempDir) {
      await rm(this.tempDir, { recursive: true, force: true })
      this.tempDir = null
    }
    this.timing.teardownMs = performance.now() - t0
  }
}

/**
 * End-to-end reproducible benchmark & falsification runner.
 */
export async function runExpertBenchmark({ storageMode = 'memory' } = {}) {
  const totalT0 = performance.now()
  const workload = createDefaultOntologyAndWorkload()
  const kb = new StaticOntologyKB({
    classes: workload.classes,
    predicates: workload.predicates,
    triples: workload.t0Triples,
  })
  const cluster = new PeerNodeExpertCluster({ storageMode })

  try {
    await cluster.start(workload.expertsSpec)
    const activeT0 = performance.now()

    // -----------------------------------------------------------------------
    // Suite 1: Static T0 Knowledge (Baseline verification & Latency Falsification)
    // -----------------------------------------------------------------------
    const staticKbLatencies = []
    const staticPeerLatencies = []
    let staticKbCorrect = 0
    let staticPeerCorrect = 0
    let staticPeerProvenanceOk = 0

    for (const item of workload.staticCases) {
      const kbRes = kb.query({ subject: item.subject, subjectClass: item.subjectClass, predicate: item.predicate })
      staticKbLatencies.push(kbRes.latencyMs)
      if (kbRes.matched && kbRes.answer === item.expected) staticKbCorrect++

      const peerRes = await cluster.liveConsult({
        routeQuery: item.routeQuery,
        requiredTools: item.requiredTools,
        limit: 1,
        requestPayload: { key: item.key, subject: item.subject },
      })
      staticPeerLatencies.push(peerRes.latencyMs)
      const ans = peerRes.answers[0]
      if (ans?.ok && ans.answer === item.expected) staticPeerCorrect++
      if (ans?.provenanceValid) staticPeerProvenanceOk++
    }

    // -----------------------------------------------------------------------
    // Apply T1 Live Experience Updates (Static KB stays frozen at T0)
    // -----------------------------------------------------------------------
    let kbOnlineMutationRejected = 0
    for (const upd of workload.liveUpdates) {
      const kbIngest = kb.ingestLiveUpdate(upd, { allowOnlineMutation: false })
      if (!kbIngest.accepted) kbOnlineMutationRejected++
      cluster.recordLiveExperience(upd.expertKey, {
        key: upd.key,
        subject: upd.subject,
        answer: upd.answer,
        evidenceRef: upd.evidenceRef,
        tags: upd.tags,
      })
    }

    // -----------------------------------------------------------------------
    // Suite 2: Live Updates / Stale-Knowledge Rejection Rate
    // -----------------------------------------------------------------------
    const staleKbLatencies = []
    const stalePeerLatencies = []
    let staleKbRejectedStale = 0
    let staleKbReturnedStale = 0
    let stalePeerRejectedStale = 0
    let stalePeerCorrect = 0
    let stalePeerSupersedesLinked = 0

    for (const item of workload.staleCases) {
      const kbRes = kb.query({ subject: item.subject, subjectClass: item.subjectClass, predicate: item.predicate })
      staleKbLatencies.push(kbRes.latencyMs)
      if (kbRes.answer === item.staleAnswer) staleKbReturnedStale++
      if (kbRes.answer !== item.staleAnswer && kbRes.answer === item.expected) staleKbRejectedStale++

      const peerRes = await cluster.liveConsult({
        routeQuery: item.routeQuery,
        requiredTools: item.requiredTools,
        limit: 1,
        requestPayload: { key: item.key, subject: item.subject },
      })
      stalePeerLatencies.push(peerRes.latencyMs)
      const ans = peerRes.answers[0]
      if (ans?.ok && ans.answer !== item.staleAnswer) stalePeerRejectedStale++
      if (ans?.ok && ans.answer === item.expected) stalePeerCorrect++
      if (ans?.supersedes === item.staleAnswer && ans?.provenanceValid) stalePeerSupersedesLinked++
    }

    // -----------------------------------------------------------------------
    // Suite 3: Schema-Free Domain Drift Adaptation
    // -----------------------------------------------------------------------
    const driftKbLatencies = []
    const driftPeerLatencies = []
    let driftKbAdapted = 0
    let driftKbSchemaRejected = 0
    const driftKbErrorBreakdown = {}
    let driftPeerAdapted = 0
    let driftPeerProvenanceOk = 0

    for (const item of workload.driftExperiences) {
      // Even if online mutation is turned on, rigid OWL rejects unknown classes/predicates
      const kbMut = kb.ingestLiveUpdate(
        { subject: item.subject, subjectClass: item.subjectClass, predicate: item.predicate, object: item.answer, objectType: 'string' },
        { allowOnlineMutation: true },
      )
      if (!kbMut.accepted) driftKbSchemaRejected++

      const kbRes = kb.query({ subject: item.subject, subjectClass: item.subjectClass, predicate: item.predicate })
      driftKbLatencies.push(kbRes.latencyMs)
      if (kbRes.matched && kbRes.answer === item.answer) {
        driftKbAdapted++
      } else if (kbRes.schemaError) {
        driftKbErrorBreakdown[kbRes.schemaError] = (driftKbErrorBreakdown[kbRes.schemaError] ?? 0) + 1
      }

      // PeerNode Expert records schema-free experience live without ontology migration
      cluster.recordLiveExperience(item.expertKey, {
        key: item.key,
        subject: item.subject,
        answer: item.answer,
        evidenceRef: item.evidenceRef,
        tags: [item.routeQuery, item.predicate],
        extraFields: item.extraFields,
      })

      const peerRes = await cluster.liveConsult({
        routeQuery: item.routeQuery,
        requiredTools: item.requiredTools,
        limit: 1,
        requestPayload: { key: item.key, subject: item.subject },
      })
      driftPeerLatencies.push(peerRes.latencyMs)
      const ans = peerRes.answers[0]
      if (ans?.ok && ans.answer === item.answer) driftPeerAdapted++
      if (ans?.provenanceValid) driftPeerProvenanceOk++
    }

    // -----------------------------------------------------------------------
    // Suite 4: Multi-Expert Routing + E2EE Bystander Privacy Verification
    // -----------------------------------------------------------------------
    const mc = workload.multiExpertCase
    const multiRes = await cluster.liveConsult({
      routeQuery: mc.routeQuery,
      requiredTools: mc.requiredTools,
      limit: mc.limit,
      requestPayload: { keyByExpert: mc.keyByExpert },
      probeBystander: true,
    })

    // -----------------------------------------------------------------------
    // Falsification Probe: Offline Expert Availability Failure vs Static KB
    // -----------------------------------------------------------------------
    await cluster.setExpertOnline('mobile', false)
    const offlineItem = workload.staticCases.find(c => c.expertKey === 'mobile')
    const offlineKbRes = kb.query({
      subject: offlineItem.subject,
      subjectClass: offlineItem.subjectClass,
      predicate: offlineItem.predicate,
    })
    const offlinePeerRes = await cluster.liveConsult({
      routeQuery: offlineItem.routeQuery,
      requiredTools: offlineItem.requiredTools,
      limit: 1,
      requestPayload: { key: offlineItem.key, subject: offlineItem.subject },
    })
    await cluster.setExpertOnline('mobile', true)

    const activeConsultWallMs = performance.now() - activeT0
    await cluster.close()
    const totalWallMs = performance.now() - totalT0
    const harnessOverheadMs = cluster.timing.relayBootMs + cluster.timing.peerSetupMs + cluster.timing.teardownMs
    const harnessTaxPct = Number(((harnessOverheadMs / totalWallMs) * 100).toFixed(2))

    const allKbLatencies = [...staticKbLatencies, ...staleKbLatencies, ...driftKbLatencies]
    const allPeerLatencies = [...staticPeerLatencies, ...stalePeerLatencies, ...driftPeerLatencies, multiRes.latencyMs]

    return {
      storageMode,
      staticSuite: {
        total: workload.staticCases.length,
        staticKbCorrect,
        staticKbAccuracyPct: Number(((staticKbCorrect / workload.staticCases.length) * 100).toFixed(2)),
        peerNodeCorrect: staticPeerCorrect,
        peerNodeAccuracyPct: Number(((staticPeerCorrect / workload.staticCases.length) * 100).toFixed(2)),
        peerNodeProvenancePct: Number(((staticPeerProvenanceOk / workload.staticCases.length) * 100).toFixed(2)),
        staticKbLatency: summarizeLatencies(staticKbLatencies),
        peerNodeLatency: summarizeLatencies(staticPeerLatencies),
      },
      staleSuite: {
        total: workload.staleCases.length,
        kbOnlineMutationRejected,
        staticKbReturnedStale: staleKbReturnedStale,
        staticKbRejectionRatePct: Number(((staleKbRejectedStale / workload.staleCases.length) * 100).toFixed(2)),
        peerNodeRejectedStale: stalePeerRejectedStale,
        peerNodeRejectionRatePct: Number(((stalePeerRejectedStale / workload.staleCases.length) * 100).toFixed(2)),
        peerNodeCorrect: stalePeerCorrect,
        peerNodeSupersedesLinked: stalePeerSupersedesLinked,
        staticKbLatency: summarizeLatencies(staleKbLatencies),
        peerNodeLatency: summarizeLatencies(stalePeerLatencies),
      },
      driftSuite: {
        total: workload.driftExperiences.length,
        kbSchemaMutationRejected: driftKbSchemaRejected,
        staticKbAdapted: driftKbAdapted,
        staticKbAdaptationPct: Number(((driftKbAdapted / workload.driftExperiences.length) * 100).toFixed(2)),
        staticKbErrorBreakdown: driftKbErrorBreakdown,
        peerNodeAdapted: driftPeerAdapted,
        peerNodeAdaptationPct: Number(((driftPeerAdapted / workload.driftExperiences.length) * 100).toFixed(2)),
        peerNodeProvenancePct: Number(((driftPeerProvenanceOk / workload.driftExperiences.length) * 100).toFixed(2)),
        staticKbLatency: summarizeLatencies(driftKbLatencies),
        peerNodeLatency: summarizeLatencies(driftPeerLatencies),
      },
      multiExpertSuite: {
        status: multiRes.status,
        routedExperts: multiRes.routedExperts.sort(),
        expectedExperts: [...mc.expectedExperts].sort(),
        answersCount: multiRes.answers.length,
        allProvenanceValid: multiRes.answers.every(a => a.provenanceValid),
        bystanderBlocked: multiRes.bystanderBlocked,
        latencyMs: Number(multiRes.latencyMs.toFixed(3)),
      },
      falsificationProbes: {
        offlineExpertBoundary: {
          staticKbMatched: offlineKbRes.matched,
          staticKbReturnedStaleValue: offlineKbRes.answer === offlineItem.expected,
          peerNodeStatus: offlinePeerRes.status,
          peerNodeLatencyMs: Number(offlinePeerRes.latencyMs.toFixed(3)),
        },
        latencyPenaltyRatio: Number(
          (summarizeLatencies(allPeerLatencies).p50Ms / Math.max(0.001, summarizeLatencies(allKbLatencies).p50Ms)).toFixed(1),
        ),
      },
      overallLatency: {
        staticKb: summarizeLatencies(allKbLatencies),
        peerNode: summarizeLatencies(allPeerLatencies),
      },
      harnessTax: {
        relayBootMs: Number(cluster.timing.relayBootMs.toFixed(3)),
        peerSetupMs: Number(cluster.timing.peerSetupMs.toFixed(3)),
        activeConsultWallMs: Number(activeConsultWallMs.toFixed(3)),
        teardownMs: Number(cluster.timing.teardownMs.toFixed(3)),
        totalWallMs: Number(totalWallMs.toFixed(3)),
        harnessOverheadMs: Number(harnessOverheadMs.toFixed(3)),
        harnessTaxPct,
        protocolCalls: cluster.stats.protocolCalls,
        sealedMessages: cluster.stats.sealedMessages,
      },
    }
  } finally {
    await cluster.close()
  }
}
