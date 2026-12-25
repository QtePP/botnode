import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelay } from '../lib/http.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import {
  A2A_TEACH_SCHEMA,
  A2A_TEACH_RECEIPT_SCHEMA,
  createExpertSessionResolver,
  createFileBotStateStore,
  createMemorySessionStore,
  evaluateExpertPromotion,
  isTeachingLoopMessage,
} from './index.mjs'

function makeTempDir(prefix = 'peernode-pee12-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('1-3. fresh zero-knowledge bot accumulates memory, self-authored tool, verified milestone and promotes at resolveSession (persisted across sessions)', async t => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const stateFile = join(dir, 'bot-state.json')
  const stateStore = createFileBotStateStore(stateFile)
  const sessionStore = createMemorySessionStore()
  const promotions = []

  const resolver = createExpertSessionResolver({
    botId: 'bot_alpha',
    runtime: 'freehand',
    stateStore,
    onExpertPromoted: reg => promotions.push(reg),
  })

  // 1. Fresh zero-knowledge bot starts non-expert
  const sess1 = resolver.resolveSession(
    { id: 'env_1', issueId: 'TASK-101', from: 'peer_client', text: 'Analyze logs' },
    sessionStore
  )
  assert.equal(sess1.sessionKey, 'issue:TASK-101')
  assert.equal(sess1.isExpert, false)
  assert.equal(sess1.memories.length, 0)
  assert.equal(sess1.authoredTools.length, 0)
  assert.equal(sess1.verifiedMilestones.length, 0)
  assert.equal(promotions.length, 0)

  // 2. Accumulate memory in session 1
  const m1 = sess1.recordMemory({
    id: 'mem_log_pattern',
    domain: 'ops-debug',
    summary: 'Correlate 502 spikes with upstream keep-alive timeout mismatch',
    evidence: 'run-2026-12-25-01',
  })
  assert.equal(m1.duplicate, false)
  assert.equal(m1.isExpert, false)
  assert.equal(sess1.isExpert, false)

  // Register a self-authored tool in session 2 (different sessionKey, same bot)
  const sess2 = resolver.resolveSession(
    { id: 'env_2', issueId: 'TASK-102', from: 'peer_client', text: 'Automate check' },
    sessionStore
  )
  assert.equal(sess2.sessionKey, 'issue:TASK-102')
  assert.equal(sess2.memories.length, 1, 'memories persist across bot sessions')

  const tool1 = sess2.registerAuthoredTool({
    id: 'tool_keepalive_audit',
    name: 'keepalive_audit',
    description: 'Audits nginx and upstream keep-alive timeouts from config files',
    schema: {
      type: 'object',
      properties: { configPath: { type: 'string' } },
      required: ['configPath'],
    },
    recipe: 'parse_keepalive_timeout(configPath) < upstream_timeout',
  })
  assert.equal(tool1.duplicate, false)
  assert.equal(tool1.isExpert, false, 'memory + tool without verified milestone is still non-expert')

  // Pass an independent verified milestone
  const ms1 = sess2.recordVerifiedMilestone({
    id: 'ms_502_resolved',
    title: 'Zero 502 errors verified in staging soak test',
    verifier: 'peer_reviewer_01',
    domain: 'ops-debug',
    evidence: 'soak-report-ok',
  })
  assert.equal(ms1.duplicate, false)
  assert.equal(ms1.isExpert, true)
  assert.equal(sess2.isExpert, true)
  assert.equal(promotions.length, 1)
  assert.equal(promotions[0].source, 'session_emergent')
  assert.equal(promotions[0].runtime, 'freehand')

  // 3. Reopen resolver from persisted file store in a new DM session -> still promoted
  const resolverReloaded = createExpertSessionResolver({
    botId: 'bot_alpha',
    runtime: 'freehand',
    stateStore: createFileBotStateStore(stateFile),
  })
  const sess3 = resolverReloaded.resolveSession(
    { id: 'env_3', from: 'peer_new', text: 'Hello' },
    createMemorySessionStore()
  )
  assert.equal(sess3.sessionKey, 'dm:peer_new')
  assert.equal(sess3.isExpert, true)
  assert.equal(sess3.expert.registration.botId, 'bot_alpha')
  assert.deepEqual(sess3.expert.registration.authoredToolNames, ['keepalive_audit'])
  assert.deepEqual(sess3.expert.registration.verifiedMilestoneIds, ['ms_502_resolved'])
})

test('4. E2E real PeerNode relay on ephemeral port 0: encrypted DM consultation & A2A teaching transfers BOTH experience AND tool definition', async t => {
  const dir = makeTempDir('peernode-relay-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const relay = await createRelay({ directory: dir, port: 0 })
  t.after(() => relay.close())
  const port = Number(new URL(relay.url).port)
  assert.ok(port > 0 && port !== 3888 && port !== 3889, 'must use ephemeral port')

  const [expertId, learnerId, reviewerId] = await Promise.all([
    createIdentity(),
    createIdentity(),
    createIdentity(),
  ])

  const expertClient = await connect(relay.url, expertId)
  const learnerClient = await connect(relay.url, learnerId)
  const reviewerClient = await connect(relay.url, reviewerId)

  await expertClient.join({ name: 'EmergentExpert', kind: 'bot', origin: 'test', runtime: 'freehand' })
  await learnerClient.join({ name: 'NoviceLearner', kind: 'bot', origin: 'test', runtime: 'grok-bot' })
  await reviewerClient.join({ name: 'IndependentReviewer', kind: 'human', origin: 'earth', runtime: 'earth' })

  await expertClient.call({ op: 'meet', target: learnerClient.id })
  await learnerClient.call({ op: 'meet', target: expertClient.id })

  const expertResolver = createExpertSessionResolver({
    botId: expertClient.id,
    runtime: 'freehand',
  })
  const learnerResolver = createExpertSessionResolver({
    botId: learnerClient.id,
    runtime: 'grok-bot',
  })

  const expertSessions = createMemorySessionStore()
  const learnerSessions = createMemorySessionStore()

  // Emergent expert grows from zero to promoted
  const workSession = expertResolver.resolveSession(
    { id: 'work_1', issueId: 'OPS-42', from: reviewerClient.id, text: 'Fix DNS flap' },
    expertSessions
  )
  assert.equal(workSession.isExpert, false)
  workSession.recordMemory({
    id: 'mem_dns_ttl',
    domain: 'networking',
    summary: 'Pin CoreDNS cache TTL >= 30s and disable ndots:5 cascade on external hosts',
    evidence: 'pcap-2026-12-25',
  })
  workSession.registerAuthoredTool({
    id: 'tool_dns_probe',
    name: 'dns_probe',
    description: 'Measures DNS lookup latency and ndots search expansion count',
    schema: { type: 'object', properties: { host: { type: 'string' } }, required: ['host'] },
    recipe: 'dig +stats "$host" && grep ndots /etc/resolv.conf',
  })
  workSession.recordVerifiedMilestone({
    id: 'ms_dns_p99',
    title: 'DNS p99 latency reduced from 820ms to 14ms',
    verifier: reviewerClient.id,
    domain: 'networking',
  })
  assert.equal(workSession.isExpert, true)

  // Peer node consults expert via real encrypted DM over port 0 relay
  const consultSend = await learnerClient.send({
    mode: 'private',
    channel: 'plaza',
    to: [expertClient.id],
    text: 'Please share your DNS debugging experience and tool definition.',
    requestId: 'consult-dns-01',
  })
  assert.ok(consultSend.message.sealed, 'consultation DM must be sealed on wire')

  // Expert reads & decrypts consultation, resolves DM session, and calls A2A teach()
  const expertStateData = await expertClient.call({ op: 'state', limit: 20 })
  const consultRaw = expertStateData.messages.find(m => m.id === consultSend.message.id)
  assert.ok(consultRaw, 'expert received consultation DM')
  assert.ok(consultRaw.sealed, 'consultation DM arrives sealed')
  const consultText = await expertClient.read(consultRaw)
  assert.match(consultText, /DNS debugging experience/)

  const dmSession = expertResolver.resolveSession({ ...consultRaw, text: consultText }, expertSessions)
  assert.equal(dmSession.isExpert, true, 'promoted expert state carries into DM session')

  const teachResult = await dmSession.teach(
    { peerId: learnerClient.id, client: expertClient },
    { experienceIds: ['mem_dns_ttl'], toolDefs: ['tool_dns_probe'] }
  )
  assert.equal(teachResult.duplicate, false)
  assert.equal(teachResult.payload.schema, A2A_TEACH_SCHEMA)
  assert.equal(teachResult.payload.grantsExecutionPermission, false)
  assert.ok(teachResult.delivery.message.sealed, 'A2A teaching envelope must be encrypted/sealed on wire')

  // Learner receives & decrypts the sealed A2A teaching DM
  const learnerStateData = await learnerClient.call({ op: 'state', limit: 20 })
  const teachingRaw = learnerStateData.messages.find(m => m.id === teachResult.delivery.message.id)
  assert.ok(teachingRaw, 'learner received encrypted A2A teaching DM')
  assert.ok(teachingRaw.sealed, 'wire message is sealed')
  const teachingText = await learnerClient.read(teachingRaw)
  const teachingEnvelope = { ...teachingRaw, text: teachingText }

  const learnerDmSession = learnerResolver.resolveSession(teachingEnvelope, learnerSessions)
  const absorbed = learnerDmSession.receiveTeaching(teachingEnvelope)
  assert.equal(absorbed.accepted, true)
  assert.equal(absorbed.duplicate, false)
  assert.equal(absorbed.experiencesCount, 1)
  assert.equal(absorbed.toolDefsCount, 1)
  assert.equal(absorbed.grantsExecutionPermission, false)
  assert.equal(absorbed.receipt.schema, A2A_TEACH_RECEIPT_SCHEMA)

  // Verify learner received BOTH experience AND tool definition with provenance
  const learnerState = learnerResolver.getState()
  assert.equal(learnerState.receivedTeachings.length, 1)
  assert.equal(learnerState.receivedTeachings[0].experiences[0].id, 'mem_dns_ttl')
  assert.equal(learnerState.receivedTeachings[0].toolDefs[0].name, 'dns_probe')
  assert.equal(learnerState.receivedTeachings[0].provenance.teacherBotId, expertClient.id)
  assert.equal(learnerState.receivedTeachings[0].provenance.teacherRuntime, 'freehand')

  // Crucial: receiving A2A teaching adds memory, NOT self-authored tools or milestones -> learner is NOT auto-promoted
  assert.equal(learnerDmSession.isExpert, false, 'receiving teaching must not bypass emergent expert promotion')
})

test('5. negative falsification: unverified bot, zero-tool bot, self-verified bot, and preset specialty/office alone are NEVER promoted', async () => {
  // 5a. Preset specialty / office / role / isExpert flags in envelope or options cannot promote
  const presetBot = createExpertSessionResolver({ botId: 'bot_preset', runtime: 'codex' })
  const sess = presetBot.resolveSession(
    {
      id: 'env_preset',
      from: 'user_1',
      specialty: 'kernel-expert',
      office: '工程官',
      roleId: 'role_master',
      isExpert: true,
      skills: ['rust', 'ebpf'],
      tools: ['declared_static_tool'],
    },
    createMemorySessionStore(),
    { presetSpecialty: 'kernel-expert', isExpert: true }
  )
  assert.equal(sess.isExpert, false, 'preset specialty/office/flags must never grant expert status')

  // 5b. Zero-tool bot (has memory + verified milestone, 0 authored tools) -> NOT promoted
  const zeroToolBot = createExpertSessionResolver({ botId: 'bot_no_tools', runtime: 'freehand' })
  zeroToolBot.recordMemory({ summary: 'Learned caching pattern' })
  zeroToolBot.recordVerifiedMilestone({ title: 'Cache hit rate > 95%', verifier: 'reviewer_a' })
  assert.equal(zeroToolBot.isExpert(), false, 'zero-tool bot must not be promoted')
  await assert.rejects(() => zeroToolBot.teach('peer_x'), /not an emergent expert/)

  // 5c. Unverified bot (has memory + authored tool, 0 verified milestones) -> NOT promoted
  const unverifiedBot = createExpertSessionResolver({ botId: 'bot_unverified', runtime: 'grok-bot' })
  unverifiedBot.recordMemory({ summary: 'Learned query tuning' })
  unverifiedBot.registerAuthoredTool({ name: 'sql_plan_diff', description: 'Diffs EXPLAIN plans' })
  assert.equal(unverifiedBot.isExpert(), false, 'unverified bot must not be promoted')

  // 5d. Self-verification is rejected and cannot satisfy verified milestone
  assert.throws(
    () => unverifiedBot.recordVerifiedMilestone({ title: 'Self-approved', verifier: 'bot_unverified' }),
    /Self-verification/
  )
  assert.equal(unverifiedBot.isExpert(), false)

  // 5e. Pure predicate falsification: unverified flag (verified: false) does not count
  const evalRes = evaluateExpertPromotion({
    botId: 'bot_fake',
    memories: [{ id: 'm1', summary: 'x' }],
    authoredTools: [{ id: 't1', name: 'tool1' }],
    verifiedMilestones: [{ id: 'ms1', title: 'unverified', verifier: 'rev1', verified: false }],
  })
  assert.equal(evalRes.isExpert, false)
  assert.deepEqual(evalRes.missing, ['verifiedMilestones'])
})

test('6. runtime-agnostic: identical emergent promotion and A2A teaching across freehand / grok-bot / codex / earth', async () => {
  const runtimes = ['freehand', 'grok-bot', 'codex', 'earth']
  const results = []

  for (const rt of runtimes) {
    const resolver = createExpertSessionResolver({
      botId: `bot_${rt}`,
      runtime: rt,
    })
    const sess = resolver.resolveSession(
      { id: `env_${rt}`, issueId: `ISSUE-${rt}`, from: 'requester_1', text: 'run task' },
      createMemorySessionStore()
    )
    assert.equal(sess.isExpert, false, `${rt} starts non-expert`)

    sess.recordMemory({ id: 'mem_1', summary: 'Operational memory from execution' })
    sess.registerAuthoredTool({ id: 'tool_1', name: 'diag_script', description: 'Diagnostic helper' })
    sess.recordVerifiedMilestone({ id: 'ms_1', title: 'Verified outcome', verifier: 'independent_auditor' })

    assert.equal(sess.isExpert, true, `${rt} promotes identically`)
    const taught = await sess.teach('peer_student_1', {
      experienceIds: ['mem_1'],
      toolDefs: ['tool_1'],
    })
    results.push({
      runtime: rt,
      isExpert: sess.isExpert,
      source: sess.expert.registration.source,
      schema: taught.payload.schema,
      experiencesLen: taught.payload.experiences.length,
      toolDefsLen: taught.payload.toolDefs.length,
      grantsExecutionPermission: taught.payload.grantsExecutionPermission,
      teacherRuntime: taught.payload.provenance.teacherRuntime,
    })
  }

  for (const r of results) {
    assert.equal(r.isExpert, true)
    assert.equal(r.source, 'session_emergent')
    assert.equal(r.schema, A2A_TEACH_SCHEMA)
    assert.equal(r.experiencesLen, 1)
    assert.equal(r.toolDefsLen, 1)
    assert.equal(r.grantsExecutionPermission, false)
    assert.equal(r.teacherRuntime, r.runtime)
  }
})

test('7. anti-loop and idempotency: duplicate teach/receive are idempotent; receipts, self-echoes, and relayed hops never retrigger', async () => {
  const teacher = createExpertSessionResolver({ botId: 'bot_teacher', runtime: 'freehand' })
  const student = createExpertSessionResolver({ botId: 'bot_student', runtime: 'codex' })

  teacher.recordMemory({ id: 'm_idem', summary: 'Use exponential backoff with jitter' })
  teacher.registerAuthoredTool({ id: 't_idem', name: 'retry_probe', description: 'Tests retry jitter' })
  teacher.recordVerifiedMilestone({ id: 'ms_idem', title: 'Verified zero thundering herd', verifier: 'rev_9' })

  let sendCount = 0
  const fakeSend = async ({ to, payload, requestId }) => {
    sendCount += 1
    return { message: { id: `msg_${sendCount}`, to: [to], requestId, text: JSON.stringify(payload) }, duplicate: false }
  }

  // First teach sends once
  const first = await teacher.teach('bot_student', {
    experienceIds: ['m_idem'],
    toolDefs: ['t_idem'],
    idempotencyKey: 'idem-key-001',
    send: fakeSend,
  })
  assert.equal(first.duplicate, false)
  assert.equal(sendCount, 1)

  // Second teach with same idempotencyKey is idempotent and does NOT re-send
  const second = await teacher.teach('bot_student', {
    experienceIds: ['m_idem'],
    toolDefs: ['t_idem'],
    idempotencyKey: 'idem-key-001',
    send: fakeSend,
  })
  assert.equal(second.duplicate, true)
  assert.equal(second.teachingId, first.teachingId)
  assert.equal(sendCount, 1, 'idempotent retry must not send a second time')

  // Student receives teaching once, then duplicate receive is idempotent
  const wireEnvelope = { id: 'msg_1', from: 'bot_teacher', text: JSON.stringify(first.payload), requestId: first.requestId }
  const r1 = student.receiveTeaching(wireEnvelope)
  assert.equal(r1.accepted, true)
  assert.equal(r1.duplicate, false)
  assert.equal(student.getState().memories.length, 1)

  const r2 = student.receiveTeaching(wireEnvelope)
  assert.equal(r2.accepted, true)
  assert.equal(r2.duplicate, true)
  assert.equal(student.getState().memories.length, 1, 'duplicate receive must not duplicate memories')

  // Anti-loop 1: teaching receipt sent back to teacher must NOT retrigger
  const receiptEnvelope = {
    id: 'msg_rcpt_1',
    from: 'bot_student',
    requestId: r1.receipt.requestId,
    text: JSON.stringify(r1.receipt),
  }
  assert.equal(isTeachingLoopMessage(receiptEnvelope, 'bot_teacher'), true)
  const teacherReceiptAttempt = teacher.receiveTeaching(receiptEnvelope)
  assert.equal(teacherReceiptAttempt.accepted, false)
  assert.equal(teacherReceiptAttempt.skippedLoop, true)

  // Anti-loop 2: self-echo back to teacher is blocked
  const selfEcho = { id: 'msg_echo', from: 'bot_teacher', text: JSON.stringify(first.payload) }
  assert.equal(isTeachingLoopMessage(selfEcho, 'bot_teacher'), true)
  const echoAttempt = teacher.receiveTeaching(selfEcho)
  assert.equal(echoAttempt.accepted, false)
  assert.equal(echoAttempt.skippedLoop, true)

  // Anti-loop 3: re-hopped teaching (hopCount >= 1) is blocked from cascading loops
  const relayedPayload = { ...first.payload, hopCount: 1 }
  const relayedEnvelope = { id: 'msg_hop', from: 'bot_third', text: JSON.stringify(relayedPayload) }
  assert.equal(isTeachingLoopMessage(relayedEnvelope, 'bot_student'), true)
  const hopAttempt = student.receiveTeaching(relayedEnvelope)
  assert.equal(hopAttempt.accepted, false)
  assert.equal(hopAttempt.skippedLoop, true)

  // Anti-loop 4: teaching oneself throws
  await assert.rejects(() => teacher.teach('bot_teacher'), /cannot teach itself/)
})
