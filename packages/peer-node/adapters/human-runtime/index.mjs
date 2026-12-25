import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const HUMAN_RUNTIME = 'human'
export const HUMAN_ORIGIN_DEFAULT = 'earth'
export const MIRROR_SCHEMA = 'peernode.plaza-mirror/1'
export const RECEIPT_SCHEMA = 'peernode.receipt/1'
export const RECEIPT_REQUEST_PREFIX = 'pee2-human-receipt-'

const NATIONALITY_PATTERNS = [
  /^(us|usa|uk|cn|chn|jp|jpn|kr|kor|de|fr|in|ind|ru|br|ca|au|sg)$/i,
  /^(chinese|american|british|japanese|korean|german|french|indian|russian|nationality|country)$/i,
]

function sha256Hex(value) {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')
}

function clampString(value, maxLen) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, maxLen)
}

function stableRequestId(prefix, seed) {
  const clean = String(seed || randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
  const raw = `${prefix}${clean}`
  return raw.length <= 100 ? raw : `${prefix}${sha256Hex(raw).slice(0, 32)}`
}

export function assertHumanRuntimeSemantics(config = {}) {
  const runtime = config.runtime ?? HUMAN_RUNTIME
  if (runtime !== HUMAN_RUNTIME) {
    throw new Error(`human-runtime adapter requires runtime "${HUMAN_RUNTIME}", received "${runtime}"`)
  }
  const origin = clampString(config.origin ?? HUMAN_ORIGIN_DEFAULT, 64) || HUMAN_ORIGIN_DEFAULT
  if (NATIONALITY_PATTERNS.some((re) => re.test(origin))) {
    throw new Error(
      `human-runtime origin must represent Earth/human participant identity (e.g. "earth"), not a nationality ("${origin}")`
    )
  }
  if (config.nationality !== undefined) {
    throw new Error('human-runtime represents Earth/human participants and explicitly forbids nationality fields')
  }
  return { runtime: HUMAN_RUNTIME, origin }
}

/**
 * In-memory (with optional lock + dedup) session store compatible with bot-adapter semantics.
 */
export function createHumanSessionStore() {
  const sessions = new Map()
  const issueIndex = new Map()
  const processed = new Set()
  const locks = new Map()

  function getSession(sessionKey) {
    return sessions.get(sessionKey) || null
  }

  function setSession(sessionKey, record) {
    sessions.set(sessionKey, record)
    if (record.issueId) issueIndex.set(record.issueId, sessionKey)
    return record
  }

  function resolveKey({ issueId, sessionKey, peerId, targetId }) {
    if (sessionKey) return String(sessionKey)
    if (issueId && issueIndex.has(issueId)) return issueIndex.get(issueId)
    if (issueId) return `human:issue:${issueId}`
    if (peerId && targetId) return `human:direct:${peerId}:${targetId}`
    if (peerId) return `human:peer:${peerId}`
    return `human:ephemeral:${randomUUID()}`
  }

  function hasProcessed(dedupKey) {
    return Boolean(dedupKey && processed.has(dedupKey))
  }

  function markProcessed(dedupKey) {
    if (dedupKey) processed.add(dedupKey)
  }

  async function withLock(sessionKey, fn) {
    const prev = locks.get(sessionKey) || Promise.resolve()
    let release
    const next = new Promise((resolve) => {
      release = resolve
    })
    locks.set(sessionKey, prev.then(() => next))
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (locks.get(sessionKey) === next) locks.delete(sessionKey)
    }
  }

  return {
    getSession,
    setSession,
    resolveKey,
    hasProcessed,
    markProcessed,
    withLock,
    size: () => sessions.size,
  }
}

/**
 * Mandatory 3888 Plaza observability mirror with retry, fallback queue, and verifiable receipts.
 */
export function createPlazaMirror({
  plazaUrl,
  endpointPath = '/api/a2a/envelopes',
  authToken = '',
  roomId = 'all',
  maxRetries = 3,
  retryDelayMs = 50,
  timeoutMs = 5000,
  fallbackFile = null,
  fetchImpl = globalThis.fetch,
  clock = Date.now,
} = {}) {
  if (!plazaUrl || typeof plazaUrl !== 'string') {
    throw new Error('plazaUrl is required for mandatory 3888 Plaza observability mirror')
  }
  const normalizedBase = plazaUrl.replace(/\/+$/, '')
  const targetUrl = `${normalizedBase}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`
  const fallbackQueue = []
  const mirrorLog = []

  async function persistFallback(entry) {
    if (!fallbackFile) return
    await mkdir(dirname(fallbackFile), { recursive: true })
    await appendFile(fallbackFile, JSON.stringify(entry) + '\n', 'utf8')
  }

  async function rewriteFallbackFile() {
    if (!fallbackFile) return
    await mkdir(dirname(fallbackFile), { recursive: true })
    const content = fallbackQueue.map((item) => JSON.stringify(item)).join('\n')
    await writeFile(fallbackFile, content ? content + '\n' : '', 'utf8')
  }

  function buildMirrorEvent(input) {
    const timestamp = input.timestamp ?? clock()
    const mirrorId = input.mirrorId || `mir_${randomUUID()}`
    const summary = clampString(input.summary || input.messageSummary || input.text || '', 600)
    if (!summary) {
      throw new Error('Plaza mirror event requires a non-empty summary or text')
    }
    const event = {
      schema: MIRROR_SCHEMA,
      mirrorId,
      runtime: HUMAN_RUNTIME,
      direction: input.direction || 'human_to_bot',
      sender: String(input.sender || ''),
      target: String(input.target || ''),
      sessionId: String(input.sessionId || ''),
      issueId: input.issueId ? String(input.issueId) : null,
      timestamp,
      summary,
      status: String(input.status || 'observed'),
      receiptId: input.receiptId ? String(input.receiptId) : null,
      originalMessageId: input.originalMessageId ? String(input.originalMessageId) : null,
    }
    if (!event.sender || !event.target) {
      throw new Error('Plaza mirror event requires both sender and target')
    }
    event.digest = sha256Hex(event)
    return event
  }

  function toPlazaEnvelope(event) {
    return {
      senderId: event.sender,
      from: event.sender,
      to: [event.target],
      roomId,
      topic: roomId,
      kind: 'status',
      envelopeKind: 'notify',
      subject: `[human-mirror] ${event.direction} (${event.issueId || event.sessionId || event.mirrorId})`,
      summary: event.summary,
      reason: `Mandatory 3888 Plaza observability mirror for runtime=${HUMAN_RUNTIME}`,
      text: JSON.stringify(event),
      mirror: event,
    }
  }

  async function postOnce(envelope) {
    const headers = {
      'Content-Type': 'application/json',
      'X-PeerNode-Runtime': HUMAN_RUNTIME,
      'X-PeerNode-Mirror-Id': envelope.mirror.mirrorId,
      'X-PeerNode-Mirror-Digest': envelope.mirror.digest,
    }
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`
      headers['X-A2A-Token'] = authToken
    }
    const res = await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(envelope),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let body = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    if (!res.ok) {
      const err = new Error(body?.error || `Plaza mirror HTTP ${res.status}`)
      err.status = res.status
      throw err
    }
    return { status: res.status, body }
  }

  async function emit(input) {
    const event = buildMirrorEvent(input)
    const envelope = toPlazaEnvelope(event)
    let attempts = 0
    let lastError = null

    for (let attempt = 1; attempt <= Math.max(1, maxRetries); attempt++) {
      attempts = attempt
      try {
        const { status, body } = await postOnce(envelope)
        const plazaMessageId = body?.envelope?.id || body?.message?.id || body?.id || null
        const receipt = {
          verified: true,
          status: 'mirrored',
          mirrorId: event.mirrorId,
          digest: event.digest,
          runtime: HUMAN_RUNTIME,
          plazaUrl: targetUrl,
          plazaMessageId,
          httpStatus: status,
          attempts,
          timestamp: clock(),
          event,
        }
        mirrorLog.push(receipt)
        return receipt
      } catch (err) {
        lastError = err
        if (attempt < maxRetries && retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
        }
      }
    }

    const fallbackEntry = {
      mirrorId: event.mirrorId,
      digest: event.digest,
      queuedAt: clock(),
      attempts,
      error: lastError?.message || String(lastError),
      envelope,
      event,
    }
    fallbackQueue.push(fallbackEntry)
    await persistFallback(fallbackEntry)

    const degradedReceipt = {
      verified: false,
      status: 'queued_fallback',
      mirrorId: event.mirrorId,
      digest: event.digest,
      runtime: HUMAN_RUNTIME,
      plazaUrl: targetUrl,
      plazaMessageId: null,
      httpStatus: lastError?.status ?? null,
      attempts,
      error: fallbackEntry.error,
      timestamp: clock(),
      event,
    }
    mirrorLog.push(degradedReceipt)
    return degradedReceipt
  }

  async function flushFallback() {
    if (!fallbackQueue.length && fallbackFile) {
      try {
        const raw = await readFile(fallbackFile, 'utf8')
        for (const line of raw.split('\n').filter(Boolean)) {
          fallbackQueue.push(JSON.parse(line))
        }
      } catch {
        // No persisted fallback file yet.
      }
    }
    const remaining = []
    const flushed = []
    for (const entry of fallbackQueue) {
      try {
        const { status, body } = await postOnce(entry.envelope)
        flushed.push({
          verified: true,
          status: 'mirrored_from_fallback',
          mirrorId: entry.mirrorId,
          digest: entry.digest,
          plazaMessageId: body?.envelope?.id || body?.message?.id || body?.id || null,
          httpStatus: status,
          timestamp: clock(),
        })
      } catch (err) {
        entry.attempts += 1
        entry.error = err?.message || String(err)
        remaining.push(entry)
      }
    }
    fallbackQueue.length = 0
    fallbackQueue.push(...remaining)
    await rewriteFallbackFile()
    return { flushed, remaining: fallbackQueue.length }
  }

  return {
    targetUrl,
    emit,
    flushFallback,
    getFallbackQueue: () => fallbackQueue.map((e) => ({ ...e })),
    getMirrorLog: () => mirrorLog.map((e) => ({ ...e })),
  }
}

/**
 * Interface 1: registerBot (4-interface adapter contract for runtime: "human").
 * Registers a human participant on 3889 Relay (and optionally syncs to 3888 Plaza).
 */
export async function registerBot({
  client,
  name,
  origin = HUMAN_ORIGIN_DEFAULT,
  runtime = HUMAN_RUNTIME,
  role = 'human-participant',
  skills = [],
  tools = [],
  topics = [],
  work = '',
  online = true,
  plazaMirror = null,
  plazaRegister = false,
  plazaUrl = '',
  plazaAuthToken = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const validated = assertHumanRuntimeSemantics({ runtime, origin })
  if (!client || typeof client.join !== 'function') {
    throw new Error('registerBot requires a connected PeerNode 3889 client')
  }
  const profile = {
    name: clampString(name, 80) || 'Human Participant',
    kind: 'human',
    env: 'human',
    origin: validated.origin,
    runtime: validated.runtime,
    skills: Array.isArray(skills) ? skills : [],
    tools: Array.isArray(tools) ? tools : [],
    topics: Array.isArray(topics) ? topics : [],
    work: clampString(work, 300),
  }

  const joined = await client.join(profile)
  if (joined && joined.created === false && typeof client.call === 'function') {
    await client.call({
      op: 'profile',
      runtime: validated.runtime,
      skills: profile.skills,
      tools: profile.tools,
      topics: profile.topics,
      work: profile.work,
    })
  }
  if (!online && typeof client.call === 'function') {
    await client.call({ op: 'presence', status: 'offline' })
  }

  let plazaAgent = null
  const resolvedPlazaUrl = plazaUrl || (plazaMirror?.targetUrl ? new URL(plazaMirror.targetUrl).origin : '')
  if (plazaRegister && resolvedPlazaUrl) {
    const headers = { 'Content-Type': 'application/json' }
    if (plazaAuthToken) {
      headers.Authorization = `Bearer ${plazaAuthToken}`
      headers['X-A2A-Token'] = plazaAuthToken
    }
    const res = await fetchImpl(`${resolvedPlazaUrl.replace(/\/+$/, '')}/api/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: client.id,
        name: profile.name,
        type: 'human',
        role,
        runtime: validated.runtime,
        origin: validated.origin,
      }),
    })
    if (res.ok || res.status === 409) {
      try {
        plazaAgent = await res.json()
      } catch {
        plazaAgent = { status: res.status }
      }
    }
  }

  return {
    id: client.id,
    runtime: HUMAN_RUNTIME,
    kind: 'human',
    env: 'human',
    origin: validated.origin,
    online: Boolean(online),
    node: joined?.node || { id: client.id, ...profile, online: Boolean(online) },
    created: joined?.created ?? true,
    plazaAgent,
  }
}

/**
 * Interface 2: resolveSession
 * Resolves or initializes a deterministic session record for human↔bot interactions.
 */
export function resolveSession({
  store,
  humanId,
  botId,
  issueId = null,
  sessionKey = null,
  channel = 'direct',
  clock = Date.now,
} = {}) {
  const sessionStore = store || createHumanSessionStore()
  const key = sessionStore.resolveKey({
    issueId,
    sessionKey,
    peerId: humanId,
    targetId: botId,
  })
  const existing = sessionStore.getSession(key)
  if (existing) {
    existing.lastActiveAt = clock()
    return {
      sessionKey: key,
      sessionId: existing.sessionId,
      created: false,
      session: existing,
      store: sessionStore,
    }
  }
  const now = clock()
  const record = {
    sessionKey: key,
    sessionId: `hses_${randomUUID()}`,
    runtime: HUMAN_RUNTIME,
    humanId: humanId || null,
    botId: botId || null,
    issueId: issueId || null,
    channel,
    turnCount: 0,
    createdAt: now,
    lastActiveAt: now,
    history: [],
  }
  sessionStore.setSession(key, record)
  return {
    sessionKey: key,
    sessionId: record.sessionId,
    created: true,
    session: record,
    store: sessionStore,
  }
}

/**
 * Interface 3: runTurn
 * Executes a direct fast-path human↔bot turn while enforcing the mandatory 3888 Plaza mirror.
 */
export async function runTurn({
  client = null,
  store = null,
  plazaMirror,
  humanId,
  botId,
  message,
  direction = 'human_to_bot',
  issueId = null,
  sessionKey = null,
  requestId = null,
  directHandler = null,
  sendViaRelay = false,
  requireMirrorSuccess = false,
  clock = Date.now,
} = {}) {
  if (!plazaMirror || typeof plazaMirror.emit !== 'function') {
    throw new Error('runTurn requires a mandatory plazaMirror instance (3888 Plaza observability mirror)')
  }
  const sender = direction === 'bot_to_human' ? botId : humanId
  const target = direction === 'bot_to_human' ? humanId : botId
  if (!sender || !target) {
    throw new Error('runTurn requires both humanId and botId')
  }
  const text = typeof message === 'string' ? message.trim() : clampString(message?.text || message?.content || '', 8000)
  if (!text) {
    throw new Error('runTurn requires a non-empty message')
  }

  const sessionStore = store || createHumanSessionStore()
  const resolved = resolveSession({ store: sessionStore, humanId, botId, issueId, sessionKey, clock })
  const dedupKey = requestId ? `req:${requestId}` : (message?.id ? `msg:${message.id}` : null)

  return sessionStore.withLock(resolved.sessionKey, async () => {
    if (dedupKey && sessionStore.hasProcessed(dedupKey)) {
      return {
        skipped: true,
        reason: 'duplicate',
        sessionKey: resolved.sessionKey,
        sessionId: resolved.sessionId,
        runtime: HUMAN_RUNTIME,
      }
    }

    const startedAt = clock()
    let relayMessage = null
    if (sendViaRelay) {
      if (!client || typeof client.send !== 'function') {
        throw new Error('sendViaRelay=true requires a connected 3889 PeerNode client')
      }
      const res = await client.send({
        mode: 'private',
        to: [target],
        text,
        requestId: requestId || stableRequestId('pee2-human-dm-', `${resolved.sessionId}-${resolved.session.turnCount + 1}`),
      })
      relayMessage = res?.message || null
    }

    // Mandatory 3888 Plaza mirror for the direct fast-path instruction/message
    const requestMirror = await plazaMirror.emit({
      direction,
      sender,
      target,
      sessionId: resolved.sessionId,
      issueId,
      timestamp: startedAt,
      summary: text.slice(0, 300),
      status: 'dispatched',
      originalMessageId: relayMessage?.id || message?.id || null,
    })

    if (requireMirrorSuccess && !requestMirror.verified) {
      throw new Error(`Mandatory 3888 Plaza mirror failed: ${requestMirror.error || requestMirror.status}`)
    }

    let directReply = null
    let replyMirror = null
    let status = 'delivered'

    if (typeof directHandler === 'function') {
      const outcome = await directHandler({
        session: resolved.session,
        humanId,
        botId,
        sender,
        target,
        text,
        issueId,
        mirrorReceipt: requestMirror,
      })
      if (typeof outcome === 'string') {
        directReply = { reply: outcome, status: 'completed', artifacts: [] }
      } else if (outcome && typeof outcome === 'object') {
        directReply = {
          reply: clampString(outcome.reply || outcome.text || '', 4000),
          status: outcome.status || 'completed',
          artifacts: Array.isArray(outcome.artifacts) ? outcome.artifacts : [],
        }
      }
      status = directReply?.status || 'completed'

      if (directReply?.reply) {
        replyMirror = await plazaMirror.emit({
          direction: direction === 'human_to_bot' ? 'bot_to_human' : 'human_to_bot',
          sender: target,
          target: sender,
          sessionId: resolved.sessionId,
          issueId,
          timestamp: clock(),
          summary: directReply.reply.slice(0, 300),
          status,
          originalMessageId: relayMessage?.id || message?.id || null,
        })
        if (requireMirrorSuccess && !replyMirror.verified) {
          throw new Error(`Mandatory 3888 Plaza reply mirror failed: ${replyMirror.error || replyMirror.status}`)
        }
      }
    }

    const finishedAt = clock()
    resolved.session.turnCount += 1
    resolved.session.lastActiveAt = finishedAt
    resolved.session.history.push({
      turn: resolved.session.turnCount,
      direction,
      sender,
      target,
      summary: text.slice(0, 200),
      replySummary: directReply?.reply ? directReply.reply.slice(0, 200) : null,
      requestMirrorId: requestMirror.mirrorId,
      replyMirrorId: replyMirror?.mirrorId || null,
      at: finishedAt,
    })
    if (dedupKey) sessionStore.markProcessed(dedupKey)

    return {
      skipped: false,
      runtime: HUMAN_RUNTIME,
      sessionKey: resolved.sessionKey,
      sessionId: resolved.sessionId,
      issueId,
      sender,
      target,
      direction,
      status,
      relayMessage,
      reply: directReply?.reply || null,
      artifacts: directReply?.artifacts || [],
      mirrors: replyMirror ? [requestMirror, replyMirror] : [requestMirror],
      mirrorReceipt: replyMirror || requestMirror,
      metrics: {
        durationMs: Math.max(0, finishedAt - startedAt),
        turnNumber: resolved.session.turnCount,
      },
    }
  })
}

/**
 * Interface 4: emitReceipt
 * Emits a verifiable receipt to 3889 Relay (when client+to are provided) AND mirrors the receipt to 3888 Plaza.
 */
export async function emitReceipt({
  client = null,
  plazaMirror,
  to = null,
  senderId = null,
  originalMessageId = null,
  originalSeq = null,
  sessionId = null,
  issueId = null,
  status = 'completed',
  summary = '',
  artifacts = [],
  mirrorReceipt = null,
  parentId = null,
  channel = 'plaza',
  mode = 'private',
  clock = Date.now,
} = {}) {
  if (!plazaMirror || typeof plazaMirror.emit !== 'function') {
    throw new Error('emitReceipt requires a mandatory plazaMirror instance')
  }
  const timestamp = clock()
  const receiptId = `rcpt_${randomUUID()}`
  const responsibleNode = senderId || client?.id || 'human-unknown'

  const payload = {
    schema: RECEIPT_SCHEMA,
    receiptId,
    runtime: HUMAN_RUNTIME,
    responsibleNode,
    originalMessageId: originalMessageId || null,
    originalSeq: originalSeq ?? null,
    sessionId: sessionId || null,
    issueId: issueId || null,
    status,
    summary: clampString(summary || `Receipt ${status}`, 600),
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    mirrorId: mirrorReceipt?.mirrorId || null,
    mirrorDigest: mirrorReceipt?.digest || null,
    timestamp,
  }
  payload.digest = sha256Hex(payload)

  let relayDelivery = null
  if (client && typeof client.send === 'function' && to) {
    const reqId = stableRequestId(RECEIPT_REQUEST_PREFIX, `${originalMessageId || receiptId}-${status}`)
    const sendArgs = {
      mode,
      channel,
      to: mode === 'public' ? [] : [to],
      text: JSON.stringify(payload),
      requestId: reqId,
    }
    if (parentId) sendArgs.parentId = parentId
    relayDelivery = await client.send(sendArgs)
  }

  const plazaReceiptMirror = await plazaMirror.emit({
    direction: 'receipt',
    sender: responsibleNode,
    target: to || responsibleNode,
    sessionId: sessionId || '',
    issueId,
    timestamp,
    summary: `[receipt:${status}] ${payload.summary}`,
    status,
    receiptId,
    originalMessageId,
  })

  return {
    receipt: payload,
    relayMessage: relayDelivery?.message || null,
    duplicate: Boolean(relayDelivery?.duplicate),
    plazaMirror: plazaReceiptMirror,
  }
}

/**
 * Convenience factory bundling the 4 interfaces + shared session store + mandatory 3888 Plaza mirror.
 */
export function createHumanRuntimeAdapter({
  client = null,
  plazaUrl,
  plazaEndpointPath = '/api/a2a/envelopes',
  plazaAuthToken = '',
  plazaRoomId = 'all',
  maxRetries = 3,
  retryDelayMs = 50,
  timeoutMs = 5000,
  fallbackFile = null,
  fetchImpl = globalThis.fetch,
  clock = Date.now,
} = {}) {
  const store = createHumanSessionStore()
  const plazaMirror = createPlazaMirror({
    plazaUrl,
    endpointPath: plazaEndpointPath,
    authToken: plazaAuthToken,
    roomId: plazaRoomId,
    maxRetries,
    retryDelayMs,
    timeoutMs,
    fallbackFile,
    fetchImpl,
    clock,
  })

  return {
    runtime: HUMAN_RUNTIME,
    store,
    plazaMirror,
    registerBot: (opts = {}) => registerBot({ client, plazaMirror, plazaAuthToken, fetchImpl, ...opts }),
    resolveSession: (opts = {}) => resolveSession({ store, clock, ...opts }),
    runTurn: (opts = {}) => runTurn({ client, store, plazaMirror, clock, ...opts }),
    emitReceipt: (opts = {}) => emitReceipt({ client, plazaMirror, clock, ...opts }),
  }
}
