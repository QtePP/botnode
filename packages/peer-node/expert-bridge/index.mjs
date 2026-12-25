import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

export const OBSERVABILITY_SCHEMA = 'peernode.consult.observability.v1'
export const BRIDGE_MARKER = 'peernode.expert_bridge.v1'
export const DEFAULT_FEED_PATH = '/api/observability/consult'
export const DEFAULT_LOBBY_CHANNEL_ID = 'all'
export const DEFAULT_RELAY_BOARD_CHANNEL = 'plaza'
export const LOBBY_ALIASES = new Set(['all', '全体大厅', '# 全体大厅', '#全体大厅', '公共大厅', 'plaza'])

const CONSULT_TYPES = new Set(['consult.request', 'consult.response'])
const SECRET_PATTERNS = [
  { name: 'bearer', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi },
  { name: 'openai_key', regex: /\bsk-[A-Za-z0-9_-]{12,}\b/g },
  { name: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g },
  { name: 'plaza_token', regex: /\bplaza_[a-f0-9]{16,}\b/gi },
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'private_key', regex: /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g },
  { name: 'kv_secret', regex: /\b(api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*["']?([^\s"',;}{]{6,})["']?/gi },
]

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item)).join(',') + ']'
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}'
}

export function scrubSecrets(input) {
  if (typeof input !== 'string' || !input) return ''
  let out = input
  for (const { name, regex } of SECRET_PATTERNS) {
    out = out.replace(regex, (match, key) => {
      if (name === 'kv_secret' && key) return `${key}=[REDACTED]`
      return `[REDACTED:${name}]`
    })
  }
  return out
}

function normalizeString(value, maxLen = 200) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLen)
}

function normalizeExperienceIds(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    const s = normalizeString(String(item ?? ''), 128)
    if (s && !seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

function normalizeConfidence(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return Math.max(0, Math.min(1, Math.round(num * 10000) / 10000))
}

function normalizeDurationMs(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) return null
  return Math.round(num)
}

function parseMaybeJson(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function detectLoopReason(message, payload, { bridgeId, maxHops = 1 } = {}) {
  if (message?.bridged === true) return 'anti_loop_relay_bridged'
  if (typeof message?.requestId === 'string' && message.requestId.startsWith('plaza3888-')) {
    return 'anti_loop_plaza_request_prefix'
  }
  const sources = [message, payload, payload?.meta, payload?.bridgeOrigin]
  for (const obj of sources) {
    if (!obj || typeof obj !== 'object') continue
    if (obj.schema === OBSERVABILITY_SCHEMA) return 'anti_loop_observability_schema'
    if (obj.type === 'consult.observability' || obj.eventType === 'consult.observability') {
      return 'anti_loop_observability_event'
    }
    if (obj.marker === BRIDGE_MARKER || obj.bridgeMarker === BRIDGE_MARKER) {
      return 'anti_loop_bridge_marker'
    }
    if (bridgeId && (obj.bridgeId === bridgeId || obj.originBridgeId === bridgeId)) {
      return 'anti_loop_self_bridge_id'
    }
    if (Number.isInteger(obj.hopCount) && obj.hopCount >= maxHops) {
      return 'anti_loop_max_hops'
    }
  }
  return null
}

function resolveRawPrivateBody(payload, rawText) {
  const candidates = [
    payload?.body,
    payload?.text,
    payload?.question,
    payload?.answer,
    payload?.prompt,
    payload?.content,
    typeof rawText === 'string' ? rawText : null,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c
  }
  return ''
}

export function extractConsultMetadata({ message = null, payload = null, rawText = null, receivedAt = Date.now() }, options = {}) {
  const {
    bridgeId = 'expert-bridge-default',
    redactBody = true,
    scrubSecretsEnabled = true,
    maxHops = 1,
    startedAtMs = null,
  } = options

  const parsed = payload && typeof payload === 'object'
    ? payload
    : parseMaybeJson(rawText ?? message?.text)

  const loopReason = detectLoopReason(message, parsed, { bridgeId, maxHops })
  if (loopReason) {
    return { ignored: true, reason: loopReason }
  }

  if (!parsed) {
    return { ignored: true, reason: 'not_structured_json' }
  }

  const eventType = normalizeString(parsed.type || parsed.eventType || parsed.kind, 64)
  if (!eventType || !CONSULT_TYPES.has(eventType)) {
    return { ignored: true, reason: 'not_consult_event' }
  }

  const msgFrom = normalizeString(message?.from, 160)
  const msgToFirst = Array.isArray(message?.to) && message.to.length ? normalizeString(message.to[0], 160) : null
  const isRequest = eventType === 'consult.request'

  const requesterPeerId = normalizeString(
    parsed.requesterPeerId || parsed.requesterId || (isRequest ? msgFrom : msgToFirst),
    160
  )
  const expertPeerId = normalizeString(
    parsed.expertPeerId || parsed.expertId || (isRequest ? msgToFirst : msgFrom),
    160
  )

  const requestId = normalizeString(parsed.requestId || message?.requestId || message?.parentId || message?.id, 160)
  const messageId = normalizeString(message?.id || parsed.messageId, 160)
  const parentId = normalizeString(message?.parentId || parsed.parentId, 160)

  const rawTopic = normalizeString(parsed.topic || parsed.subject || message?.subject || (Array.isArray(parsed.tags) ? parsed.tags.join(', ') : null), 200) || 'general'
  const topic = scrubSecretsEnabled ? scrubSecrets(rawTopic) : rawTopic

  const experienceIds = normalizeExperienceIds(parsed.experienceIds || parsed.citedExperienceIds)
  const confidence = normalizeConfidence(parsed.confidence)

  let durationMs = normalizeDurationMs(parsed.durationMs)
  if (durationMs === null && !isRequest && Number.isFinite(startedAtMs)) {
    const endTs = Number.isFinite(message?.at) ? message.at : receivedAt
    durationMs = Math.max(0, Math.round(endTs - startedAtMs))
  }

  const defaultStatus = isRequest ? 'requested' : (experienceIds.length > 0 ? 'answered' : 'completed')
  const status = normalizeString(parsed.status, 64) || defaultStatus

  const rawBody = resolveRawPrivateBody(parsed, rawText)
  const bodyDigest = rawBody ? sha256Hex(rawBody) : null
  const bodyLength = rawBody.length

  const dedupKey = `${eventType}:${requestId || messageId || 'unknown'}:${messageId || requestId || 'none'}`
  const eventId = 'obs-' + sha256Hex(dedupKey).slice(0, 24)

  const event = {
    schema: OBSERVABILITY_SCHEMA,
    eventId,
    eventType,
    requestId,
    messageId,
    parentId,
    expertPeerId,
    requesterPeerId,
    topic,
    experienceIds,
    confidence,
    durationMs,
    status,
    redacted: Boolean(redactBody),
    bodyDigest,
    bodyLength,
    capturedAt: Number.isFinite(receivedAt) ? receivedAt : Date.now(),
    bridgeOrigin: {
      bridgeId,
      source: 'peernode-3889',
      marker: BRIDGE_MARKER,
      hopCount: 1,
    },
  }

  if (!redactBody && rawBody) {
    event.bodyPreview = (scrubSecretsEnabled ? scrubSecrets(rawBody) : rawBody).slice(0, 400)
  }

  return { ignored: false, dedupKey, event }
}

export function computeReceiptHash({ eventId, payloadDigest, plazaReceiptId, mirroredAt }) {
  return sha256Hex(`${eventId}:${payloadDigest}:${plazaReceiptId || 'local-fallback'}:${mirroredAt}`)
}

export function verifyBridgeReceipt(receipt, event) {
  if (!receipt || typeof receipt !== 'object' || !event || typeof event !== 'object') {
    return { valid: false, reason: 'missing_receipt_or_event' }
  }
  if (receipt.eventId !== event.eventId) {
    return { valid: false, reason: 'event_id_mismatch' }
  }
  const expectedPayloadDigest = sha256Hex(canonicalJson(event))
  if (receipt.payloadDigest !== expectedPayloadDigest) {
    return { valid: false, reason: 'payload_digest_mismatch' }
  }
  const expectedReceiptHash = computeReceiptHash({
    eventId: receipt.eventId,
    payloadDigest: receipt.payloadDigest,
    plazaReceiptId: receipt.plazaReceiptId,
    mirroredAt: receipt.mirroredAt,
  })
  if (receipt.receiptHash !== expectedReceiptHash) {
    return { valid: false, reason: 'receipt_hash_mismatch' }
  }
  return { valid: true, reason: null }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function joinUrl(base, path) {
  const cleanBase = String(base || '').replace(/\/+$/, '')
  const cleanPath = String(path || '').startsWith('/') ? path : '/' + path
  return cleanBase + cleanPath
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

export async function mirrorEventToPlaza(event, {
  plazaUrl,
  plazaFeedUrl,
  feedPath = DEFAULT_FEED_PATH,
  plazaToken = null,
  bridgeId = 'expert-bridge-default',
  maxRetries = 3,
  retryBaseMs = 50,
  timeoutMs = 3000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const targetUrl = plazaFeedUrl || (plazaUrl ? joinUrl(plazaUrl, feedPath) : null)
  const serialized = canonicalJson(event)
  const payloadDigest = sha256Hex(serialized)

  if (!targetUrl) {
    const mirroredAt = Date.now()
    return {
      ok: false,
      degraded: true,
      eventId: event.eventId,
      attempts: 0,
      httpStatus: null,
      plazaReceiptId: null,
      payloadDigest,
      receiptHash: computeReceiptHash({ eventId: event.eventId, payloadDigest, plazaReceiptId: null, mirroredAt }),
      mirroredAt,
      error: 'plaza_url_not_configured',
    }
  }

  let attempts = 0
  let lastError = null
  let lastStatus = null
  const headers = {
    'Content-Type': 'application/json',
    'X-PeerNode-Bridge-Id': bridgeId,
    'X-PeerNode-Bridge-Marker': BRIDGE_MARKER,
    'X-PeerNode-Idempotency-Key': event.eventId,
  }
  if (plazaToken) headers.Authorization = `Bearer ${plazaToken}`

  while (attempts <= maxRetries) {
    attempts += 1
    try {
      const response = await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: serialized,
        signal: AbortSignal.timeout(timeoutMs),
      })
      lastStatus = response.status
      let bodyJson = null
      try {
        bodyJson = await response.json()
      } catch {
        bodyJson = null
      }

      if (response.ok || response.status === 409) {
        const mirroredAt = Date.now()
        const plazaReceiptId = String(
          bodyJson?.receiptId || bodyJson?.id || bodyJson?.eventId || bodyJson?.envelope?.id || bodyJson?.message?.id || `http-${response.status}-${event.eventId}`
        )
        return {
          ok: true,
          degraded: false,
          duplicateAcked: response.status === 409,
          eventId: event.eventId,
          attempts,
          httpStatus: response.status,
          plazaReceiptId,
          payloadDigest,
          receiptHash: computeReceiptHash({ eventId: event.eventId, payloadDigest, plazaReceiptId, mirroredAt }),
          mirroredAt,
          error: null,
        }
      }

      lastError = bodyJson?.error || `HTTP ${response.status}`
      if (!isRetryableStatus(response.status)) {
        break
      }
    } catch (error) {
      lastError = error?.message || String(error)
    }

    if (attempts <= maxRetries) {
      const delay = retryBaseMs * (2 ** (attempts - 1))
      await sleep(delay)
    }
  }

  const mirroredAt = Date.now()
  return {
    ok: false,
    degraded: true,
    duplicateAcked: false,
    eventId: event.eventId,
    attempts,
    httpStatus: lastStatus,
    plazaReceiptId: null,
    payloadDigest,
    receiptHash: computeReceiptHash({ eventId: event.eventId, payloadDigest, plazaReceiptId: null, mirroredAt }),
    mirroredAt,
    error: lastError || 'plaza_unreachable',
  }
}

export function createExpertConsultBridge({
  plazaUrl = null,
  plazaFeedUrl = null,
  feedPath = DEFAULT_FEED_PATH,
  plazaToken = null,
  bridgeId = `bridge-${randomUUID().slice(0, 8)}`,
  redactBody = true,
  scrubSecretsEnabled = true,
  maxHops = 1,
  maxRetries = 3,
  retryBaseMs = 50,
  timeoutMs = 3000,
  maxQueueSize = 500,
  maxSeenSize = 2000,
  fallbackPath = null,
  fetchImpl = globalThis.fetch,
  onFallback = null,
} = {}) {
  const seenKeys = new Set()
  const requestStartTimes = new Map()
  const pendingQueue = []
  const receipts = []
  const stats = {
    mirrored: 0,
    duplicatesSkipped: 0,
    loopsBlocked: 0,
    ignoredNonConsult: 0,
    degradedFallbacks: 0,
  }

  function rememberKey(key) {
    if (seenKeys.has(key)) return false
    seenKeys.add(key)
    if (seenKeys.size > maxSeenSize) {
      const oldest = seenKeys.values().next().value
      seenKeys.delete(oldest)
    }
    return true
  }

  function rememberRequestStart(requestId, at) {
    if (!requestId) return
    requestStartTimes.set(requestId, at)
    if (requestStartTimes.size > maxSeenSize) {
      const oldest = requestStartTimes.keys().next().value
      requestStartTimes.delete(oldest)
    }
  }

  async function persistFallback(event, receipt) {
    if (!fallbackPath) return
    await mkdir(dirname(fallbackPath), { recursive: true })
    await appendFile(fallbackPath, JSON.stringify({ event, receipt, queuedAt: Date.now() }) + '\n', 'utf8')
  }

  async function captureMessage({ message = null, payload = null, rawText = null, receivedAt = Date.now() } = {}) {
    const parsedForTiming = payload && typeof payload === 'object'
      ? payload
      : parseMaybeJson(rawText ?? message?.text)
    const candidateReqId = normalizeString(parsedForTiming?.requestId || message?.parentId || message?.id, 160)
    const startedAtMs = candidateReqId ? requestStartTimes.get(candidateReqId) ?? null : null

    const extracted = extractConsultMetadata(
      { message, payload, rawText, receivedAt },
      { bridgeId, redactBody, scrubSecretsEnabled, maxHops, startedAtMs }
    )

    if (extracted.ignored) {
      if (extracted.reason.startsWith('anti_loop_')) stats.loopsBlocked += 1
      else stats.ignoredNonConsult += 1
      return { ignored: true, reason: extracted.reason, event: null, receipt: null }
    }

    const { dedupKey, event } = extracted
    if (!rememberKey(dedupKey)) {
      stats.duplicatesSkipped += 1
      return { ignored: true, duplicate: true, reason: 'duplicate_event', dedupKey, event, receipt: null }
    }

    if (event.eventType === 'consult.request' && event.requestId) {
      const startTs = Number.isFinite(message?.at) ? message.at : receivedAt
      rememberRequestStart(event.requestId, startTs)
    }

    const receipt = await mirrorEventToPlaza(event, {
      plazaUrl,
      plazaFeedUrl,
      feedPath,
      plazaToken,
      bridgeId,
      maxRetries,
      retryBaseMs,
      timeoutMs,
      fetchImpl,
    })
    receipt.dedupKey = dedupKey

    if (receipt.ok) {
      stats.mirrored += 1
    } else {
      stats.degradedFallbacks += 1
      if (pendingQueue.length >= maxQueueSize) pendingQueue.shift()
      pendingQueue.push({ dedupKey, event, lastReceipt: receipt })
      receipt.queuedForRetry = true
      await persistFallback(event, receipt).catch(() => {})
      if (typeof onFallback === 'function') {
        try { onFallback(event, receipt) } catch {}
      }
    }

    receipts.push(receipt)
    return { ignored: false, duplicate: false, dedupKey, event, receipt }
  }

  async function syncFromRelay(relayClient, { views = ['inbox', 'sent'], limit = 100 } = {}) {
    if (!relayClient || typeof relayClient.call !== 'function') {
      throw new Error('syncFromRelay requires a valid PeerNode relayClient')
    }
    const collected = new Map()
    for (const view of views) {
      const res = await relayClient.call({ op: 'feed', view, limit })
      for (const msg of res?.messages || []) {
        if (msg?.id && !collected.has(msg.id)) collected.set(msg.id, msg)
      }
    }
    const ordered = [...collected.values()].sort((a, b) => (a.seq ?? a.at ?? 0) - (b.seq ?? b.at ?? 0))
    const results = []
    for (const msg of ordered) {
      let rawText = msg.text ?? null
      if (msg.mode !== 'public' && typeof relayClient.read === 'function') {
        try {
          rawText = await relayClient.read(msg)
        } catch {
          rawText = null
        }
      }
      if (!rawText) continue
      const outcome = await captureMessage({ message: msg, rawText, receivedAt: msg.at || Date.now() })
      results.push(outcome)
    }
    return results
  }

  async function flushPending() {
    if (!pendingQueue.length) return { flushed: 0, remaining: 0, receipts: [] }
    const snapshot = pendingQueue.splice(0, pendingQueue.length)
    const flushedReceipts = []
    let flushed = 0
    for (const item of snapshot) {
      const receipt = await mirrorEventToPlaza(item.event, {
        plazaUrl,
        plazaFeedUrl,
        feedPath,
        plazaToken,
        bridgeId,
        maxRetries,
        retryBaseMs,
        timeoutMs,
        fetchImpl,
      })
      receipt.dedupKey = item.dedupKey
      flushedReceipts.push(receipt)
      receipts.push(receipt)
      if (receipt.ok) {
        flushed += 1
        stats.mirrored += 1
      } else {
        pendingQueue.push({ ...item, lastReceipt: receipt })
      }
    }
    return { flushed, remaining: pendingQueue.length, receipts: flushedReceipts }
  }

  return {
    bridgeId,
    captureMessage,
    syncFromRelay,
    flushPending,
    verifyReceipt: verifyBridgeReceipt,
    getPending: () => pendingQueue.map(item => ({ dedupKey: item.dedupKey, event: item.event })),
    getStats: () => ({
      ...stats,
      pendingCount: pendingQueue.length,
      seenCount: seenKeys.size,
      receipts: receipts.slice(),
    }),
  }
}

function normalizeBoardNotice(raw, source, defaultChannelId, defaultChannelName) {
  if (!raw || typeof raw !== 'object') return null
  const text = typeof raw.text === 'string' ? raw.text.trim()
    : typeof raw.body === 'string' ? raw.body.trim()
    : typeof raw.summary === 'string' ? raw.summary.trim()
    : ''
  if (!text) return null
  const createdAt = Number(raw.createdAt ?? raw.at ?? raw.t ?? 0) || 0
  return {
    id: String(raw.id || sha256Hex(`${source}:${createdAt}:${text}`).slice(0, 16)),
    source,
    channelId: String(raw.roomId || raw.channelId || raw.channel || defaultChannelId),
    channelName: String(raw.channelName || defaultChannelName),
    senderId: String(raw.senderId || raw.from || raw.authorId || 'unknown'),
    subject: typeof raw.subject === 'string' ? raw.subject : (typeof raw.title === 'string' ? raw.title : ''),
    text,
    kind: String(raw.kind || raw.envelopeKind || raw.mode || 'notice'),
    createdAt,
    seq: Number.isFinite(raw.seq) ? raw.seq : null,
  }
}

export async function readPlazaBoardNotices({
  plazaUrl = null,
  relayClient = null,
  channelId = DEFAULT_LOBBY_CHANNEL_ID,
  relayChannel = DEFAULT_RELAY_BOARD_CHANNEL,
  limit = 20,
  timeoutMs = 3000,
  plazaToken = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const notices = []
  const sources = {
    plaza: { attempted: false, ok: false, count: 0, error: null },
    relay: { attempted: false, ok: false, count: 0, error: null },
  }

  if (plazaUrl) {
    sources.plaza.attempted = true
    const headers = {}
    if (plazaToken) headers.Authorization = `Bearer ${plazaToken}`
    const candidateUrls = [
      joinUrl(plazaUrl, `/api/channels/${encodeURIComponent(channelId)}`),
      joinUrl(plazaUrl, `/api/messages?roomId=${encodeURIComponent(channelId)}`),
    ]
    let fetched = false
    let lastErr = null
    for (const url of candidateUrls) {
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) {
          lastErr = `HTTP ${res.status}`
          continue
        }
        const data = await res.json()
        const chName = data?.channel?.name || '# 全体大厅'
        const list = Array.isArray(data?.messages) ? data.messages
          : Array.isArray(data?.envelopes) ? data.envelopes
          : Array.isArray(data?.notices) ? data.notices
          : []
        let count = 0
        for (const item of list) {
          // Only surface public/board notices, never encrypted private payloads.
          if (item?.visibility === 'encrypted' || item?.redacted === true) continue
          const norm = normalizeBoardNotice(item, 'plaza-3888', channelId, chName)
          if (norm) {
            notices.push(norm)
            count += 1
          }
        }
        sources.plaza.ok = true
        sources.plaza.count = count
        sources.plaza.error = null
        fetched = true
        break
      } catch (err) {
        lastErr = err?.message || String(err)
      }
    }
    if (!fetched) {
      sources.plaza.ok = false
      sources.plaza.error = lastErr || 'plaza_unreachable'
    }
  }

  if (relayClient && typeof relayClient.call === 'function') {
    sources.relay.attempted = true
    try {
      const res = await relayClient.call({ op: 'feed', channel: relayChannel, limit })
      const list = Array.isArray(res?.messages) ? res.messages : []
      let count = 0
      for (const item of list) {
        if (item?.mode === 'private') continue
        const norm = normalizeBoardNotice(item, 'relay-3889', relayChannel, '# 全体大厅')
        if (norm) {
          notices.push(norm)
          count += 1
        }
      }
      sources.relay.ok = true
      sources.relay.count = count
    } catch (err) {
      sources.relay.ok = false
      sources.relay.error = err?.message || String(err)
    }
  }

  // Deduplicate by (source + id) and sort newest first.
  const deduped = []
  const seen = new Set()
  for (const notice of notices) {
    const key = `${notice.source}:${notice.id}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(notice)
  }
  deduped.sort((a, b) => (b.createdAt - a.createdAt) || ((b.seq ?? 0) - (a.seq ?? 0)))
  const sliced = deduped.slice(0, Math.max(1, limit))

  const anyAttempted = sources.plaza.attempted || sources.relay.attempted
  const anyOk = sources.plaza.ok || sources.relay.ok
  const degraded = (sources.plaza.attempted && !sources.plaza.ok) || (sources.relay.attempted && !sources.relay.ok)

  return {
    ok: anyAttempted ? anyOk : true,
    degraded,
    board: '# 全体大厅',
    count: sliced.length,
    latestNotice: sliced[0] || null,
    notices: sliced,
    sources,
    readAt: Date.now(),
  }
}
