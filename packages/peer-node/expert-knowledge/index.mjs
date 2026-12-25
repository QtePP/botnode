import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const PROTOCOL_VERSION = 1
export const EXPERIENCE_RECORD_TYPE = 'experience.record'
export const CONSULT_REQUEST_TYPE = 'consult.request'
export const CONSULT_RESPONSE_TYPE = 'consult.response'

const EN_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'for', 'from', 'how',
  'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'we', 'what',
  'when', 'where', 'which', 'who', 'why', 'with',
])

const CJK_STOP_BIGRAMS = new Set([
  '怎么', '如何', '什么', '为什', '可以', '是否', '请问', '一下', '这个',
  '那个', '我们', '你们', '他们', '处理', '解决', '问题', '情况', '需要', '应该',
])

function normalizeString(value, fieldName, { required = false, maxLength = 4000 } = {}) {
  if (value == null) {
    if (required) throw new Error(`${fieldName} is required`)
    return null
  }
  if (typeof value !== 'string') throw new Error(`${fieldName} must be a string`)
  const trimmed = value.trim()
  if (required && !trimmed) throw new Error(`${fieldName} must be non-empty`)
  if (trimmed.length > maxLength) throw new Error(`${fieldName} exceeds max length ${maxLength}`)
  return trimmed || null
}

function normalizeStringList(value, fieldName, { lowercase = false } = {}) {
  if (value == null) return []
  const items = Array.isArray(value) ? value : [value]
  const out = []
  const seen = new Set()
  for (const raw of items) {
    if (typeof raw !== 'string') throw new Error(`${fieldName} entries must be strings`)
    const clean = lowercase ? raw.trim().toLowerCase() : raw.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function tokenize(text) {
  if (typeof text !== 'string' || !text.trim()) return []
  const tokens = new Set()
  const lower = text.toLowerCase()

  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_.-]*/g)) {
    const word = match[0]
    if (word.length >= 2 && !EN_STOPWORDS.has(word)) tokens.add(word)
    if (word.includes('_') || word.includes('-') || word.includes('.')) {
      for (const part of word.split(/[_.-]+/)) {
        if (part.length >= 2 && !EN_STOPWORDS.has(part)) tokens.add(part)
      }
    }
  }

  for (const match of lower.matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0]
    if (run.length === 1) {
      tokens.add(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2)
        if (!CJK_STOP_BIGRAMS.has(bg)) tokens.add(bg)
      }
    }
  }

  return [...tokens]
}

function cloneRecord(record) {
  return {
    ...record,
    evidence: [...record.evidence],
    tags: [...record.tags],
  }
}

function parseJsonSafely(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createLocalKnowledgeStore({ filePath } = {}) {
  const isJsonArrayFile = typeof filePath === 'string' && filePath.endsWith('.json')
  const records = []
  const byId = new Map()

  function validateRecord(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('experience record must be an object')
    const id = normalizeString(raw.id ?? `exp_${randomUUID()}`, 'id', { required: true, maxLength: 120 })
    const topic = normalizeString(raw.topic, 'topic', { required: true, maxLength: 300 })
    const summary = normalizeString(raw.summary, 'summary', { required: true, maxLength: 4000 })
    const evidence = normalizeStringList(raw.evidence, 'evidence')
    const tags = normalizeStringList(raw.tags, 'tags', { lowercase: true })
    const repro = normalizeString(raw.repro ?? null, 'repro', { required: false, maxLength: 1000 })
    const falsification = normalizeString(raw.falsification ?? null, 'falsification', { required: false, maxLength: 1000 })
    const taskRef = normalizeString(raw.taskRef ?? null, 'taskRef', { required: false, maxLength: 200 })
    const confidence = raw.confidence == null ? 0.8 : raw.confidence
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error('confidence must be a finite number between 0 and 1')
    }
    const createdAt = normalizeString(raw.createdAt ?? new Date().toISOString(), 'createdAt', { required: true, maxLength: 64 })
    return {
      type: EXPERIENCE_RECORD_TYPE,
      version: PROTOCOL_VERSION,
      id,
      topic,
      summary,
      evidence,
      repro,
      falsification,
      tags,
      confidence,
      taskRef,
      createdAt,
    }
  }

  function loadFromDisk() {
    records.length = 0
    byId.clear()
    if (!filePath || !existsSync(filePath)) return
    const rawText = readFileSync(filePath, 'utf8').trim()
    if (!rawText) return
    const parsedItems = isJsonArrayFile
      ? JSON.parse(rawText)
      : rawText.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
    if (!Array.isArray(parsedItems)) throw new Error('knowledge store file must contain records')
    for (const item of parsedItems) {
      const rec = validateRecord(item)
      if (!byId.has(rec.id)) {
        records.push(rec)
        byId.set(rec.id, rec)
      }
    }
  }

  function persistRecord(record) {
    if (!filePath) return
    mkdirSync(dirname(filePath), { recursive: true })
    if (isJsonArrayFile) {
      writeFileSync(filePath, JSON.stringify(records, null, 2) + '\n', 'utf8')
    } else {
      appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8')
    }
  }

  loadFromDisk()

  function recordExperience(input) {
    const rec = validateRecord(input)
    if (byId.has(rec.id)) {
      throw new Error(`experience id already exists: ${rec.id}`)
    }
    records.push(rec)
    byId.set(rec.id, rec)
    persistRecord(rec)
    return cloneRecord(rec)
  }

  function queryExperiences({ question = '', tags = [], limit = 3, minScore = 0.15 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive integer')
    const queryTokens = tokenize(question)
    const queryTags = normalizeStringList(tags, 'tags', { lowercase: true })
    if (!queryTokens.length && !queryTags.length) return []

    const scored = []
    for (const rec of records) {
      const topicSet = new Set(tokenize(rec.topic))
      const summarySet = new Set(tokenize(rec.summary))
      const evidenceSet = new Set(tokenize(rec.evidence.join(' ')))
      const tagTokenSet = new Set(rec.tags.flatMap(tag => [tag, ...tokenize(tag)]))

      const matchedTerms = []
      let weightedHits = 0
      for (const token of queryTokens) {
        let hitWeight = 0
        if (topicSet.has(token)) hitWeight = Math.max(hitWeight, 3)
        if (tagTokenSet.has(token)) hitWeight = Math.max(hitWeight, 3)
        if (summarySet.has(token)) hitWeight = Math.max(hitWeight, 2)
        if (evidenceSet.has(token)) hitWeight = Math.max(hitWeight, 1)
        if (hitWeight > 0) {
          weightedHits += hitWeight
          matchedTerms.push(token)
        }
      }

      const matchedTags = queryTags.filter(tag => rec.tags.includes(tag) || tagTokenSet.has(tag))
      const lexicalScore = queryTokens.length
        ? Math.min(1, weightedHits / (Math.min(queryTokens.length, 6) * 2.5))
        : 0
      const tagScore = queryTags.length ? matchedTags.length / queryTags.length : 0

      let score = 0
      if (queryTokens.length && queryTags.length) {
        score = lexicalScore * 0.65 + tagScore * 0.35
      } else if (queryTokens.length) {
        score = lexicalScore
      } else {
        score = tagScore
      }

      score = Number(score.toFixed(4))
      if (score >= minScore && (matchedTerms.length > 0 || matchedTags.length > 0)) {
        scored.push({
          ...cloneRecord(rec),
          score,
          matchedTerms,
          matchedTags,
        })
      }
    }

    scored.sort((a, b) =>
      b.score - a.score || b.confidence - a.confidence || b.createdAt.localeCompare(a.createdAt)
    )
    return scored.slice(0, limit)
  }

  return {
    filePath: filePath ?? null,
    get size() { return records.length },
    recordExperience,
    queryExperiences,
    getExperience(id) {
      const rec = byId.get(id)
      return rec ? cloneRecord(rec) : null
    },
    listExperiences() {
      return records.map(cloneRecord)
    },
    reload() {
      loadFromDisk()
      return records.length
    },
  }
}

function defaultSynth({ question, matches, expertProfile }) {
  const expertName = expertProfile?.name || 'Expert Bot'
  const lines = matches.map((m, idx) =>
    `${idx + 1}. [${m.id}] ${m.topic}: ${m.summary}`
  )
  return {
    answer: `${expertName} grounded guidance for "${question}": ${lines.join(' ')}`,
    experienceIds: matches.map(m => m.id),
  }
}

function buildEvidenceEntry(rec) {
  return {
    experienceId: rec.id,
    topic: rec.topic,
    evidence: [...rec.evidence],
    repro: rec.repro,
    falsification: rec.falsification,
    taskRef: rec.taskRef,
    confidence: rec.confidence,
  }
}

/**
 * Expert Bot node that listens for encrypted PeerNode private consult.request
 * messages, enforces requestId idempotency + anti-loop guards, queries local
 * experiences, and replies with a grounded consult.response.
 */
export function createExpertKnowledgeNode({
  client,
  store,
  expertProfile = {},
  synthFn = defaultSynth,
  allowedSenders = null,
  minScore = 0.15,
  minConfidence = 0.3,
} = {}) {
  if (!client || typeof client.call !== 'function' || typeof client.send !== 'function' || typeof client.read !== 'function') {
    throw new Error('valid PeerNode client is required')
  }
  if (!store || typeof store.queryExperiences !== 'function') {
    throw new Error('valid local knowledge store is required')
  }

  const processedRequests = new Map()
  const seenMessageIds = new Set()
  const metrics = {
    received: 0,
    answered: 0,
    noMatch: 0,
    insufficientEvidence: 0,
    duplicates: 0,
    ignoredAntiLoop: 0,
    ignoredInvalid: 0,
  }

  let running = false
  let loopTimer = null
  let activePoll = null

  async function ackSafely(messageId) {
    try {
      await client.call({ op: 'ack', id: messageId })
    } catch {
      // Ignore already-acked or unavailable messages.
    }
  }

  async function buildGroundedResponse(request) {
    const matches = store.queryExperiences({
      question: request.question,
      tags: request.tags ?? [],
      limit: request.limit ?? 3,
      minScore,
    })

    if (!matches.length) {
      metrics.noMatch++
      return {
        type: CONSULT_RESPONSE_TYPE,
        version: PROTOCOL_VERSION,
        requestId: request.requestId,
        status: 'no_match',
        expertPeerId: client.id,
        expertProfile,
        answer: null,
        reason: 'No matching local operational experience found.',
        experienceIds: [],
        evidence: [],
        confidence: 0,
        answeredAt: new Date().toISOString(),
      }
    }

    const groundedMatches = matches.filter(
      m => Array.isArray(m.evidence) && m.evidence.length > 0 && m.confidence >= minConfidence
    )
    if (!groundedMatches.length) {
      metrics.insufficientEvidence++
      return {
        type: CONSULT_RESPONSE_TYPE,
        version: PROTOCOL_VERSION,
        requestId: request.requestId,
        status: 'insufficient_evidence',
        expertPeerId: client.id,
        expertProfile,
        answer: null,
        reason: 'Matched local experiences lack sufficient verified evidence or confidence.',
        experienceIds: [],
        evidence: [],
        confidence: 0,
        answeredAt: new Date().toISOString(),
      }
    }

    const synthResult = await synthFn({
      question: request.question,
      tags: request.tags ?? [],
      matches: groundedMatches,
      expertProfile,
    })

    const allowedMap = new Map(groundedMatches.map(m => [m.id, m]))
    const rawIds = Array.isArray(synthResult?.experienceIds)
      ? [...new Set(synthResult.experienceIds)]
      : groundedMatches.map(m => m.id)

    // Strict zero-fabrication guard: every cited ID must exist in matched local records.
    if (!rawIds.length || rawIds.some(id => !allowedMap.has(id))) {
      metrics.insufficientEvidence++
      return {
        type: CONSULT_RESPONSE_TYPE,
        version: PROTOCOL_VERSION,
        requestId: request.requestId,
        status: 'insufficient_evidence',
        expertPeerId: client.id,
        expertProfile,
        answer: null,
        reason: 'Synthesizer failed local experience provenance verification.',
        experienceIds: [],
        evidence: [],
        confidence: 0,
        answeredAt: new Date().toISOString(),
      }
    }

    const answerText = typeof synthResult?.answer === 'string' ? synthResult.answer.trim() : ''
    if (!answerText) {
      metrics.insufficientEvidence++
      return {
        type: CONSULT_RESPONSE_TYPE,
        version: PROTOCOL_VERSION,
        requestId: request.requestId,
        status: 'insufficient_evidence',
        expertPeerId: client.id,
        expertProfile,
        answer: null,
        reason: 'Synthesizer produced empty answer.',
        experienceIds: [],
        evidence: [],
        confidence: 0,
        answeredAt: new Date().toISOString(),
      }
    }

    const citedRecords = rawIds.map(id => allowedMap.get(id))
    const maxConfidence = Math.max(...citedRecords.map(r => r.confidence))
    const confidence = typeof synthResult?.confidence === 'number' && Number.isFinite(synthResult.confidence)
      ? Math.max(0, Math.min(maxConfidence, synthResult.confidence))
      : maxConfidence

    metrics.answered++
    return {
      type: CONSULT_RESPONSE_TYPE,
      version: PROTOCOL_VERSION,
      requestId: request.requestId,
      status: 'answered',
      expertPeerId: client.id,
      expertProfile,
      answer: answerText,
      experienceIds: rawIds,
      evidence: citedRecords.map(buildEvidenceEntry),
      confidence: Number(confidence.toFixed(4)),
      answeredAt: new Date().toISOString(),
    }
  }

  async function handleMessage(message) {
    if (!message || typeof message !== 'object') {
      metrics.ignoredInvalid++
      return { action: 'ignored', reason: 'invalid_message' }
    }

    // Anti-loop guard 1: never process our own outgoing messages.
    if (message.from === client.id) {
      metrics.ignoredAntiLoop++
      return { action: 'ignored', reason: 'self_message' }
    }

    // Only accept 1:1 private E2EE messages directly addressed to this expert.
    if (
      message.mode !== 'private' ||
      !Array.isArray(message.to) ||
      message.to.length !== 1 ||
      message.to[0] !== client.id
    ) {
      metrics.ignoredInvalid++
      return { action: 'ignored', reason: 'not_private_dm' }
    }

    // Anti-loop guard 2: skip bridged or order transport envelopes.
    if (message.bridged || message.orderRequest || message.orderResponse) {
      metrics.ignoredAntiLoop++
      return { action: 'ignored', reason: 'transport_only' }
    }

    if (Array.isArray(allowedSenders) && !allowedSenders.includes(message.from)) {
      metrics.ignoredInvalid++
      return { action: 'ignored', reason: 'sender_not_allowed' }
    }

    if (seenMessageIds.has(message.id)) {
      metrics.duplicates++
      return { action: 'duplicate', duplicate: true, messageId: message.id }
    }

    let rawText
    try {
      rawText = typeof message.text === 'string' ? message.text : await client.read(message)
    } catch {
      metrics.ignoredInvalid++
      return { action: 'ignored', reason: 'unreadable_ciphertext' }
    }

    const payload = parseJsonSafely(rawText)
    if (!payload) {
      metrics.ignoredInvalid++
      return { action: 'ignored', reason: 'non_json_payload' }
    }

    // Anti-loop guard 3: responses, acks, and receipts must NEVER trigger a consult reply.
    if (
      payload.type === CONSULT_RESPONSE_TYPE ||
      payload.type === 'consult.ack' ||
      payload.type === 'receipt' ||
      payload.isReceipt === true
    ) {
      seenMessageIds.add(message.id)
      metrics.ignoredAntiLoop++
      await ackSafely(message.id)
      return { action: 'ignored', reason: 'anti_loop_response_or_receipt', messageId: message.id }
    }

    if (payload.type !== CONSULT_REQUEST_TYPE) {
      metrics.ignoredInvalid++
      return { action: 'ignored', reason: 'unsupported_type' }
    }

    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    const question = typeof payload.question === 'string' ? payload.question.trim() : ''
    if (!requestId || requestId.length > 80 || !question) {
      seenMessageIds.add(message.id)
      metrics.ignoredInvalid++
      await ackSafely(message.id)
      return { action: 'ignored', reason: 'invalid_consult_request' }
    }

    seenMessageIds.add(message.id)
    metrics.received++

    // Idempotency guard keyed by (senderPeerId, requestId).
    const idemKey = `${message.from}::${requestId}`
    if (processedRequests.has(idemKey)) {
      metrics.duplicates++
      await ackSafely(message.id)
      const cached = processedRequests.get(idemKey)
      return {
        action: 'duplicate',
        duplicate: true,
        requestId,
        response: cached.response,
        replyMessageId: cached.replyMessageId,
      }
    }

    const response = await buildGroundedResponse({
      requestId,
      question,
      tags: Array.isArray(payload.tags) ? payload.tags : [],
      limit: Number.isSafeInteger(payload.limit) && payload.limit >= 1 ? Math.min(payload.limit, 10) : 3,
    })

    const replyTransportId = `ek-resp-${requestId}`.slice(0, 100)
    const sent = await client.send({
      mode: 'private',
      channel: message.channel || 'plaza',
      to: [message.from],
      parentId: message.id,
      text: JSON.stringify(response),
      requestId: replyTransportId,
    })

    processedRequests.set(idemKey, {
      response,
      replyMessageId: sent.message.id,
      handledAt: Date.now(),
    })

    await ackSafely(message.id)

    return {
      action: 'replied',
      duplicate: false,
      requestId,
      response,
      replyMessageId: sent.message.id,
    }
  }

  async function pollOnce({ channel } = {}) {
    const query = { op: 'inbox' }
    if (channel) query.channel = channel
    const { messages } = await client.call(query)
    const results = []
    for (const msg of messages) {
      results.push(await handleMessage(msg))
    }
    return results
  }

  function start({ pollIntervalMs = 50, channel, signal } = {}) {
    if (running) return
    running = true
    const onAbort = () => stop()
    signal?.addEventListener('abort', onAbort, { once: true })

    async function tick() {
      if (!running || signal?.aborted) return
      try {
        activePoll = pollOnce({ channel })
        await activePoll
      } catch {
        // Keep polling across transient errors until stopped.
      } finally {
        activePoll = null
        if (running && !signal?.aborted) {
          loopTimer = setTimeout(tick, pollIntervalMs)
          loopTimer.unref?.()
        }
      }
    }

    tick()
  }

  async function stop() {
    running = false
    if (loopTimer) {
      clearTimeout(loopTimer)
      loopTimer = null
    }
    if (activePoll) {
      await activePoll.catch(() => {})
    }
  }

  return {
    peerId: client.id,
    expertProfile,
    metrics,
    handleMessage,
    pollOnce,
    start,
    stop,
  }
}

/**
 * Helper for any PeerNode participant to send an encrypted 1:1 private DM
 * consult.request to an Expert Bot and parse/verify the grounded consult.response.
 */
export async function consultExpert({
  client,
  expertPeerId,
  question,
  tags = [],
  requestId = randomUUID(),
  limit = 3,
  waitMs = 5000,
  pollIntervalMs = 50,
  channel = 'plaza',
  transportRequestId,
  signal,
} = {}) {
  if (!client || typeof client.send !== 'function' || typeof client.call !== 'function' || typeof client.read !== 'function') {
    throw new Error('valid PeerNode client is required')
  }
  const target = normalizeString(expertPeerId, 'expertPeerId', { required: true, maxLength: 120 })
  if (target === client.id) throw new Error('cannot consult self')
  const cleanQuestion = normalizeString(question, 'question', { required: true, maxLength: 2000 })
  const cleanRequestId = normalizeString(requestId, 'requestId', { required: true, maxLength: 80 })
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new Error('waitMs must be a non-negative integer')

  const payload = {
    type: CONSULT_REQUEST_TYPE,
    version: PROTOCOL_VERSION,
    requestId: cleanRequestId,
    question: cleanQuestion,
    tags: normalizeStringList(tags, 'tags', { lowercase: true }),
    limit: Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 10) : 3,
    sentAt: new Date().toISOString(),
  }

  const sendRequestId = (transportRequestId || `ek-req-${cleanRequestId}`).slice(0, 100)
  const sent = await client.send({
    mode: 'private',
    channel,
    to: [target],
    text: JSON.stringify(payload),
    requestId: sendRequestId,
  })

  const messageId = sent.message.id
  const deadline = performance.now() + waitMs
  const seenReplyIds = new Set()

  while (true) {
    signal?.throwIfAborted()
    const { replies } = await client.call({ op: 'thread', id: messageId }, { signal })
    for (const reply of replies) {
      if (
        seenReplyIds.has(reply.id) ||
        reply.parentId !== messageId ||
        reply.from !== target ||
        reply.mode !== 'private' ||
        !reply.to.includes(client.id)
      ) {
        continue
      }
      seenReplyIds.add(reply.id)
      let decrypted
      try {
        decrypted = await client.read(reply)
      } catch {
        continue
      }
      const parsed = parseJsonSafely(decrypted)
      if (
        parsed &&
        parsed.type === CONSULT_RESPONSE_TYPE &&
        parsed.requestId === cleanRequestId &&
        parsed.expertPeerId === target &&
        ['answered', 'no_match', 'insufficient_evidence'].includes(parsed.status) &&
        Array.isArray(parsed.experienceIds) &&
        Array.isArray(parsed.evidence)
      ) {
        return {
          status: parsed.status,
          requestId: cleanRequestId,
          messageId,
          replyMessageId: reply.id,
          duplicate: Boolean(sent.duplicate),
          response: parsed,
          timedOut: false,
        }
      }
    }

    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      return {
        status: 'pending',
        requestId: cleanRequestId,
        messageId,
        replyMessageId: null,
        duplicate: Boolean(sent.duplicate),
        response: null,
        timedOut: waitMs > 0,
      }
    }
    await pause(Math.min(pollIntervalMs, remaining), signal)
  }
}
