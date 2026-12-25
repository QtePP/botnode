import crypto from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

export const A2A_TEACH_SCHEMA = 'peernode.a2a.teach/1'
export const A2A_TEACH_RECEIPT_SCHEMA = 'peernode.a2a.teach.receipt/1'
export const A2A_TEACH_REQUEST_PREFIX = 'pee12-teach-'
export const A2A_TEACH_RECEIPT_PREFIX = 'pee12-teach-receipt-'

export const DEFAULT_EXPERT_THRESHOLDS = Object.freeze({
  minMemories: 1,
  minAuthoredTools: 1,
  minVerifiedMilestones: 1,
})

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex')
}

function boundRequestId(value, max = 100) {
  const s = String(value || '').trim()
  if (!s) return crypto.randomUUID()
  return s.length <= max ? s : s.slice(0, max)
}

function extractIssueId(envelope) {
  if (!envelope || typeof envelope !== 'object') return null
  if (typeof envelope.issueId === 'string' && envelope.issueId.trim()) return envelope.issueId.trim()
  const text = String(envelope.text || '').trim()
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.issueId === 'string' && parsed.issueId.trim()) return parsed.issueId.trim()
    } catch {}
  }
  const hay = `${envelope.subject || ''}\n${text}`
  const m = hay.match(/\bissue:([A-Za-z0-9._-]{1,80})\b/i)
  return m ? m[1] : null
}

/**
 * Compatible fallback for adapters/bot-adapter/index.mjs resolveSession(envelope, store, options).
 */
export function defaultResolveSession(envelope, store, options = {}) {
  if (!envelope || typeof envelope !== 'object') throw new Error('resolveSession requires an envelope')
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('resolveSession requires a session store')
  }
  const issueId = extractIssueId(envelope)
  const senderPeerId = String(envelope.senderPeerId || envelope.from || '').trim()
  if (!issueId && !senderPeerId) throw new Error('resolveSession requires issueId or senderPeerId/from')

  const kind = issueId ? 'issue' : 'dm'
  const sessionKey = issueId ? `issue:${issueId}` : `dm:${senderPeerId}`
  let record = store.get(sessionKey)
  if (!record) {
    const factory = typeof options.createSession === 'function'
      ? options.createSession
      : () => ({ sessionId: `sess_${crypto.randomUUID()}`, threadId: `thr_${crypto.randomUUID()}` })
    const created = factory(sessionKey, envelope) || {}
    record = {
      sessionKey,
      kind,
      issueId: issueId || null,
      senderPeerId: senderPeerId || null,
      sessionId: created.sessionId || `sess_${crypto.randomUUID()}`,
      threadId: created.threadId || `thr_${crypto.randomUUID()}`,
      checkpoint: created.checkpoint || null,
      createdAt: Date.now(),
      turns: 0,
      history: [],
    }
    store.set(sessionKey, record)
  }
  return record
}

export function createMemoryBotStateStore() {
  const states = new Map()
  return {
    get: botId => states.get(botId) || null,
    set: (botId, state) => { states.set(botId, state); return state },
    list: () => [...states.values()],
  }
}

export function createFileBotStateStore(filePath) {
  function readAll() {
    if (!existsSync(filePath)) return {}
    try {
      return JSON.parse(readFileSync(filePath, 'utf8')) || {}
    } catch {
      return {}
    }
  }
  function writeAll(data) {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8')
  }
  return {
    get(botId) {
      const all = readAll()
      return all[botId] || null
    },
    set(botId, state) {
      const all = readAll()
      all[botId] = state
      writeAll(all)
      return state
    },
    list() {
      return Object.values(readAll())
    },
  }
}

export function createMemorySessionStore() {
  const sessions = new Map()
  return {
    get: key => sessions.get(key) || null,
    set: (key, value) => { sessions.set(key, value); return value },
    size: () => sessions.size,
  }
}

function createInitialBotState(botId, runtime) {
  return {
    botId,
    runtime,
    memories: [],
    authoredTools: [],
    verifiedMilestones: [],
    receivedTeachings: [],
    sentTeachings: [],
    expert: {
      isExpert: false,
      promotedAt: null,
      registration: null,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

/**
 * Pure emergent expert promotion predicate.
 * Preset specialty/role/office fields are intentionally ignored and cannot grant expert status.
 */
export function evaluateExpertPromotion(botState, thresholds = DEFAULT_EXPERT_THRESHOLDS) {
  const t = {
    minMemories: Number(thresholds?.minMemories ?? DEFAULT_EXPERT_THRESHOLDS.minMemories),
    minAuthoredTools: Number(thresholds?.minAuthoredTools ?? DEFAULT_EXPERT_THRESHOLDS.minAuthoredTools),
    minVerifiedMilestones: Number(thresholds?.minVerifiedMilestones ?? DEFAULT_EXPERT_THRESHOLDS.minVerifiedMilestones),
  }
  const memories = Array.isArray(botState?.memories) ? botState.memories : []
  const authoredTools = Array.isArray(botState?.authoredTools) ? botState.authoredTools : []
  const verifiedMilestones = (Array.isArray(botState?.verifiedMilestones) ? botState.verifiedMilestones : [])
    .filter(m =>
      m &&
      m.verified === true &&
      typeof m.verifier === 'string' &&
      m.verifier.trim().length > 0 &&
      m.verifier.trim() !== botState.botId
    )

  const hasEnoughMemories = memories.length >= t.minMemories
  const hasAuthoredTool = authoredTools.length >= t.minAuthoredTools
  const hasVerifiedMilestone = verifiedMilestones.length >= t.minVerifiedMilestones
  const isExpert = hasEnoughMemories && hasAuthoredTool && hasVerifiedMilestone

  return {
    isExpert,
    memoriesCount: memories.length,
    authoredToolsCount: authoredTools.length,
    verifiedMilestonesCount: verifiedMilestones.length,
    thresholds: t,
    missing: [
      ...(hasEnoughMemories ? [] : ['memories']),
      ...(hasAuthoredTool ? [] : ['authoredTools']),
      ...(hasVerifiedMilestone ? [] : ['verifiedMilestones']),
    ],
  }
}

/**
 * Anti-loop guard: detects teaching receipts, self-echoes, and already-relayed teaching envelopes
 * so teaching acknowledgements or echoes never retrigger another turn or teach() call.
 */
export function isTeachingLoopMessage(envelope, selfBotId = null) {
  if (!envelope || typeof envelope !== 'object') return false
  if (selfBotId && envelope.from === selfBotId) return true
  if (envelope.receipt === true || envelope.isTeachingReceipt === true) return true
  const reqId = String(envelope.requestId || '')
  if (reqId.startsWith(A2A_TEACH_RECEIPT_PREFIX)) return true
  const raw = typeof envelope.text === 'string' ? envelope.text.trim() : ''
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed?.schema === A2A_TEACH_RECEIPT_SCHEMA) return true
      if (parsed?.schema === A2A_TEACH_SCHEMA) {
        if (selfBotId && parsed?.provenance?.teacherBotId === selfBotId) return true
        if (Number(parsed?.hopCount || 0) >= 1) return true
      }
    } catch {}
  }
  return false
}

export function createExpertSessionResolver({
  botId,
  runtime = 'unknown',
  baseResolveSession = defaultResolveSession,
  stateStore = createMemoryBotStateStore(),
  thresholds = DEFAULT_EXPERT_THRESHOLDS,
  onExpertPromoted = null,
} = {}) {
  const normalizedBotId = String(botId || '').trim()
  if (!normalizedBotId) throw new Error('createExpertSessionResolver requires botId')
  const normalizedRuntime = String(runtime || '').trim()
  if (!normalizedRuntime) throw new Error('createExpertSessionResolver requires runtime')

  function loadState() {
    let state = stateStore.get(normalizedBotId)
    if (!state) {
      state = createInitialBotState(normalizedBotId, normalizedRuntime)
      stateStore.set(normalizedBotId, state)
    }
    state.runtime = normalizedRuntime
    return state
  }

  function saveState(state) {
    state.updatedAt = Date.now()
    return stateStore.set(normalizedBotId, state)
  }

  function reconcilePromotion(state) {
    const evalResult = evaluateExpertPromotion(state, thresholds)
    const wasExpert = Boolean(state.expert?.isExpert)
    if (evalResult.isExpert) {
      const promotedAt = state.expert?.promotedAt || Date.now()
      const registration = state.expert?.registration || {
        botId: normalizedBotId,
        runtime: normalizedRuntime,
        promotedAt,
        source: 'session_emergent',
        memoriesCount: evalResult.memoriesCount,
        authoredToolNames: state.authoredTools.map(t => t.name),
        verifiedMilestoneIds: state.verifiedMilestones.filter(m => m.verified).map(m => m.id),
      }
      registration.memoriesCount = evalResult.memoriesCount
      registration.authoredToolNames = state.authoredTools.map(t => t.name)
      registration.verifiedMilestoneIds = state.verifiedMilestones.filter(m => m.verified).map(m => m.id)
      state.expert = {
        isExpert: true,
        promotedAt,
        registration,
        criteria: evalResult,
      }
      if (!wasExpert && typeof onExpertPromoted === 'function') {
        onExpertPromoted(structuredClone(registration))
      }
    } else {
      state.expert = {
        isExpert: false,
        promotedAt: null,
        registration: null,
        criteria: evalResult,
      }
    }
    saveState(state)
    return state
  }

  function recordMemory(entry, sourceSessionKey = null) {
    if (!entry || typeof entry !== 'object') throw new Error('recordMemory requires an entry object')
    const summary = String(entry.summary || entry.content || '').trim()
    if (!summary) throw new Error('recordMemory requires non-empty summary')
    const state = loadState()
    const id = String(entry.id || `mem_${sha256Hex(`${normalizedBotId}:${summary}`).slice(0, 12)}`)
    const existing = state.memories.find(m => m.id === id)
    if (existing) {
      reconcilePromotion(state)
      return { memory: existing, duplicate: true, isExpert: state.expert.isExpert }
    }
    const memory = {
      id,
      summary,
      domain: entry.domain ? String(entry.domain).trim() : 'general',
      evidence: entry.evidence ? String(entry.evidence).trim() : '',
      sourceSessionKey: entry.sourceSessionKey || sourceSessionKey || null,
      createdAt: entry.createdAt || Date.now(),
    }
    state.memories.push(memory)
    reconcilePromotion(state)
    return { memory, duplicate: false, isExpert: state.expert.isExpert }
  }

  function registerAuthoredTool(toolDef, sourceSessionKey = null) {
    if (!toolDef || typeof toolDef !== 'object') throw new Error('registerAuthoredTool requires a tool definition')
    const name = String(toolDef.name || '').trim()
    if (!name) throw new Error('registerAuthoredTool requires toolDef.name')
    const description = String(toolDef.description || '').trim()
    if (!description) throw new Error('registerAuthoredTool requires toolDef.description')
    const state = loadState()
    const id = String(toolDef.id || `tool_${sha256Hex(`${normalizedBotId}:${name}`).slice(0, 12)}`)
    const existing = state.authoredTools.find(t => t.id === id || t.name === name)
    if (existing) {
      reconcilePromotion(state)
      return { tool: existing, duplicate: true, isExpert: state.expert.isExpert }
    }
    const tool = {
      id,
      name,
      description,
      schema: toolDef.schema && typeof toolDef.schema === 'object' ? structuredClone(toolDef.schema) : { type: 'object', properties: {} },
      recipe: toolDef.recipe ? String(toolDef.recipe) : '',
      version: String(toolDef.version || '1.0.0'),
      authoredBy: normalizedBotId,
      authoredRuntime: normalizedRuntime,
      sourceSessionKey: toolDef.sourceSessionKey || sourceSessionKey || null,
      createdAt: toolDef.createdAt || Date.now(),
    }
    state.authoredTools.push(tool)
    reconcilePromotion(state)
    return { tool, duplicate: false, isExpert: state.expert.isExpert }
  }

  function recordVerifiedMilestone(milestone, sourceSessionKey = null) {
    if (!milestone || typeof milestone !== 'object') throw new Error('recordVerifiedMilestone requires a milestone object')
    const title = String(milestone.title || '').trim()
    if (!title) throw new Error('recordVerifiedMilestone requires milestone.title')
    const verifier = String(milestone.verifier || '').trim()
    if (!verifier) throw new Error('recordVerifiedMilestone requires independent verifier')
    if (verifier === normalizedBotId) throw new Error('Self-verification cannot satisfy a verified milestone')
    const state = loadState()
    const id = String(milestone.id || `ms_${sha256Hex(`${normalizedBotId}:${title}:${verifier}`).slice(0, 12)}`)
    const existing = state.verifiedMilestones.find(m => m.id === id)
    if (existing) {
      reconcilePromotion(state)
      return { milestone: existing, duplicate: true, isExpert: state.expert.isExpert }
    }
    const record = {
      id,
      title,
      verifier,
      verified: milestone.verified !== false,
      domain: milestone.domain ? String(milestone.domain).trim() : 'general',
      evidence: milestone.evidence ? String(milestone.evidence).trim() : '',
      sourceSessionKey: milestone.sourceSessionKey || sourceSessionKey || null,
      verifiedAt: milestone.verifiedAt || Date.now(),
    }
    state.verifiedMilestones.push(record)
    reconcilePromotion(state)
    return { milestone: record, duplicate: false, isExpert: state.expert.isExpert }
  }

  async function teach(peer, { experienceIds = null, toolDefs = null, idempotencyKey = null, channel = 'plaza', send = null } = {}) {
    const state = reconcilePromotion(loadState())
    if (!state.expert.isExpert) {
      throw new Error(`Bot ${normalizedBotId} is not an emergent expert yet (missing: ${state.expert.criteria.missing.join(', ')})`)
    }

    const peerId = typeof peer === 'string' ? peer.trim() : String(peer?.peerId || peer?.id || '').trim()
    if (!peerId) throw new Error('teach requires a target peerId')
    if (peerId === normalizedBotId) throw new Error('Anti-loop guard: a bot cannot teach itself')

    const selectedExperiences = Array.isArray(experienceIds) && experienceIds.length > 0
      ? state.memories.filter(m => experienceIds.includes(m.id))
      : [...state.memories]
    if (selectedExperiences.length === 0) {
      throw new Error('teach requires at least one matching experience from bot memories')
    }

    let selectedTools = []
    if (Array.isArray(toolDefs) && toolDefs.length > 0) {
      for (const item of toolDefs) {
        if (typeof item === 'string') {
          const found = state.authoredTools.find(t => t.id === item || t.name === item)
          if (found) selectedTools.push(found)
        } else if (item && typeof item === 'object') {
          const found = state.authoredTools.find(t => (item.id && t.id === item.id) || (item.name && t.name === item.name))
          selectedTools.push(found ? { ...found, ...item, authoredBy: found.authoredBy } : { ...item, authoredBy: normalizedBotId })
        }
      }
    } else {
      selectedTools = [...state.authoredTools]
    }
    if (selectedTools.length === 0) {
      throw new Error('teach requires at least one tool definition')
    }

    const expIds = selectedExperiences.map(e => e.id).sort()
    const toolIds = selectedTools.map(t => t.id || t.name).sort()
    const contentHash = sha256Hex(JSON.stringify({ expIds, toolIds, teacher: normalizedBotId }))
    const idemKey = String(idempotencyKey || `teach_${sha256Hex(`${normalizedBotId}->${peerId}:${contentHash}`).slice(0, 16)}`)

    const existingSent = state.sentTeachings.find(s => s.idempotencyKey === idemKey)
    if (existingSent) {
      return {
        duplicate: true,
        teachingId: existingSent.teachingId,
        idempotencyKey: idemKey,
        payload: existingSent.payload,
        delivery: existingSent.delivery || null,
      }
    }

    const teachingId = `tch_${sha256Hex(`${idemKey}:${Date.now()}`).slice(0, 16)}`
    const payload = {
      schema: A2A_TEACH_SCHEMA,
      teachingId,
      idempotencyKey: idemKey,
      hopCount: 0,
      grantsExecutionPermission: false,
      experiences: selectedExperiences.map(e => ({
        id: e.id,
        summary: e.summary,
        domain: e.domain,
        evidence: e.evidence,
      })),
      toolDefs: selectedTools.map(t => ({
        id: t.id || `tool_${sha256Hex(t.name).slice(0, 12)}`,
        name: t.name,
        description: t.description,
        schema: t.schema,
        recipe: t.recipe || '',
        version: t.version || '1.0.0',
      })),
      provenance: {
        teacherBotId: normalizedBotId,
        teacherRuntime: normalizedRuntime,
        promotedAt: state.expert.promotedAt,
        verifiedMilestoneIds: state.verifiedMilestones.filter(m => m.verified).map(m => m.id),
        contentHash,
        issuedAt: Date.now(),
      },
    }

    const requestId = boundRequestId(`${A2A_TEACH_REQUEST_PREFIX}${idemKey}`)
    let delivery = null
    const senderClient = typeof peer === 'object' ? peer.client : null
    if (typeof send === 'function') {
      delivery = await send({ to: peerId, channel, payload, requestId })
    } else if (senderClient && typeof senderClient.send === 'function') {
      try { await senderClient.call({ op: 'meet', target: peerId }) } catch {}
      delivery = await senderClient.send({
        mode: 'private',
        channel,
        to: [peerId],
        text: JSON.stringify(payload),
        requestId,
      })
    }

    state.sentTeachings.push({
      teachingId,
      idempotencyKey: idemKey,
      toPeerId: peerId,
      experienceIds: expIds,
      toolIds,
      payload,
      delivery: delivery ? { messageId: delivery.message?.id || null, duplicate: Boolean(delivery.duplicate) } : null,
      sentAt: Date.now(),
    })
    saveState(state)

    return {
      duplicate: false,
      teachingId,
      idempotencyKey: idemKey,
      requestId,
      payload,
      delivery,
    }
  }

  function receiveTeaching(envelopeOrPayload) {
    if (isTeachingLoopMessage(envelopeOrPayload, normalizedBotId)) {
      return { accepted: false, skippedLoop: true, reason: 'loop_or_receipt_guard' }
    }
    let payload = envelopeOrPayload
    if (envelopeOrPayload && typeof envelopeOrPayload.text === 'string') {
      try {
        payload = JSON.parse(envelopeOrPayload.text)
      } catch {
        return { accepted: false, skippedLoop: false, reason: 'invalid_json' }
      }
    }
    if (!payload || payload.schema !== A2A_TEACH_SCHEMA) {
      return { accepted: false, skippedLoop: false, reason: 'not_a2a_teach_schema' }
    }
    if (payload.provenance?.teacherBotId === normalizedBotId) {
      return { accepted: false, skippedLoop: true, reason: 'self_echo_guard' }
    }
    if (!Array.isArray(payload.experiences) || payload.experiences.length === 0 ||
        !Array.isArray(payload.toolDefs) || payload.toolDefs.length === 0) {
      return { accepted: false, skippedLoop: false, reason: 'missing_experiences_or_toolDefs' }
    }

    const state = loadState()
    const idemKey = String(payload.idempotencyKey || payload.teachingId)
    const existing = state.receivedTeachings.find(r => r.idempotencyKey === idemKey)
    if (existing) {
      return {
        accepted: true,
        duplicate: true,
        teachingId: existing.teachingId,
        idempotencyKey: idemKey,
        receipt: buildTeachingReceipt(payload, normalizedBotId, normalizedRuntime, true),
      }
    }

    const record = {
      teachingId: payload.teachingId,
      idempotencyKey: idemKey,
      fromBotId: payload.provenance?.teacherBotId || null,
      fromRuntime: payload.provenance?.teacherRuntime || null,
      experiences: structuredClone(payload.experiences),
      toolDefs: structuredClone(payload.toolDefs),
      grantsExecutionPermission: false,
      provenance: structuredClone(payload.provenance),
      receivedAt: Date.now(),
    }
    state.receivedTeachings.push(record)
    // Absorbed experiences enter operational memory with provenance, but received toolDefs
    // do NOT count as self-authored tools and do NOT bypass emergent promotion.
    for (const exp of payload.experiences) {
      const memId = `a2a_${idemKey}_${exp.id}`
      if (!state.memories.some(m => m.id === memId)) {
        state.memories.push({
          id: memId,
          summary: exp.summary,
          domain: exp.domain || 'general',
          evidence: exp.evidence || '',
          provenance: { fromBotId: record.fromBotId, teachingId: record.teachingId },
          createdAt: Date.now(),
        })
      }
    }
    reconcilePromotion(state)

    return {
      accepted: true,
      duplicate: false,
      teachingId: record.teachingId,
      idempotencyKey: idemKey,
      experiencesCount: record.experiences.length,
      toolDefsCount: record.toolDefs.length,
      grantsExecutionPermission: false,
      receipt: buildTeachingReceipt(payload, normalizedBotId, normalizedRuntime, false),
    }
  }

  function buildTeachingReceipt(payload, receiverBotId, receiverRuntime, duplicate) {
    return {
      schema: A2A_TEACH_RECEIPT_SCHEMA,
      isTeachingReceipt: true,
      requestId: boundRequestId(`${A2A_TEACH_RECEIPT_PREFIX}${payload.idempotencyKey || payload.teachingId}`),
      teachingId: payload.teachingId,
      idempotencyKey: payload.idempotencyKey,
      teacherBotId: payload.provenance?.teacherBotId || null,
      receiverBotId,
      receiverRuntime,
      duplicate,
      acceptedAt: Date.now(),
    }
  }

  function resolveSession(envelope, store, options = {}) {
    const baseRecord = baseResolveSession(envelope, store, options)
    // Ignore any preset specialty/role/expert flags in envelope or options; only reconciled session state counts.
    const state = reconcilePromotion(loadState())

    baseRecord.botId = normalizedBotId
    baseRecord.runtime = normalizedRuntime
    baseRecord.memories = state.memories
    baseRecord.authoredTools = state.authoredTools
    baseRecord.verifiedMilestones = state.verifiedMilestones
    baseRecord.receivedTeachings = state.receivedTeachings
    baseRecord.expert = state.expert
    baseRecord.isExpert = Boolean(state.expert.isExpert)

    baseRecord.recordMemory = entry => {
      const res = recordMemory(entry, baseRecord.sessionKey)
      syncRecord(baseRecord, loadState())
      return res
    }
    baseRecord.registerAuthoredTool = toolDef => {
      const res = registerAuthoredTool(toolDef, baseRecord.sessionKey)
      syncRecord(baseRecord, loadState())
      return res
    }
    baseRecord.recordVerifiedMilestone = milestone => {
      const res = recordVerifiedMilestone(milestone, baseRecord.sessionKey)
      syncRecord(baseRecord, loadState())
      return res
    }
    baseRecord.teach = (peer, teachOpts) => teach(peer, teachOpts)
    baseRecord.receiveTeaching = incoming => {
      const res = receiveTeaching(incoming)
      syncRecord(baseRecord, loadState())
      return res
    }

    return baseRecord
  }

  function syncRecord(record, state) {
    record.memories = state.memories
    record.authoredTools = state.authoredTools
    record.verifiedMilestones = state.verifiedMilestones
    record.receivedTeachings = state.receivedTeachings
    record.expert = state.expert
    record.isExpert = Boolean(state.expert.isExpert)
  }

  return {
    botId: normalizedBotId,
    runtime: normalizedRuntime,
    resolveSession,
    recordMemory,
    registerAuthoredTool,
    recordVerifiedMilestone,
    teach,
    receiveTeaching,
    getState: () => structuredClone(reconcilePromotion(loadState())),
    isExpert: () => Boolean(reconcilePromotion(loadState()).expert.isExpert),
  }
}
