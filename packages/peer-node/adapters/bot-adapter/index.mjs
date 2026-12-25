import crypto from 'node:crypto'
import { runCodexTurn } from '../codex/turn.mjs'
import { createExpertSessionResolver, createMemoryBotStateStore } from '../../session-expert/index.mjs'

export const RECEIPT_SCHEMA = 'peernode.receipt/1'
export const RECEIPT_REQUEST_PREFIXES = [
  'pee1-receipt-',
  'pee1-triage-receipt-',
  'bn32-result-',
  'pn32-result-',
]
export const TRIAGE_FORWARD_PREFIXES = [
  'pee1-triage-fwd-',
  'pee1-triage-fallback-',
]
export const LOOP_REQUEST_PREFIXES = [...RECEIPT_REQUEST_PREFIXES]

export const STANDARD_TOOL_ALIASES = Object.freeze({
  peernode_directory: 'node_list',
  peernode_send: 'node_send',
  peernode_reply: 'node_send + node_ack',
})

function boundRequestId(value, max = 100) {
  const s = String(value || '').trim()
  if (!s) return crypto.randomUUID()
  return s.length <= max ? s : s.slice(0, max)
}

export function isLoopOrReceiptMessage(envelope, selfPeerId = null, { includeTriageForwards = false } = {}) {
  if (!envelope || typeof envelope !== 'object') return false
  if (selfPeerId && envelope.from === selfPeerId) return true
  if (envelope.receipt === true || envelope.orderResponse === true) return true
  const reqId = String(envelope.requestId || '')
  if (RECEIPT_REQUEST_PREFIXES.some(prefix => reqId.startsWith(prefix))) return true
  if (includeTriageForwards && TRIAGE_FORWARD_PREFIXES.some(prefix => reqId.startsWith(prefix))) return true
  const text = String(envelope.text || '').trim()
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed?.schema === RECEIPT_SCHEMA) return true
      if (includeTriageForwards && ['plaza_triage_dispatch', 'plaza_triage_fallback'].includes(parsed?.type)) {
        return true
      }
    } catch {}
  }
  return false
}

export function extractIssueId(envelope) {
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

export async function registerBot(client, profile = {}) {
  if (!client || typeof client.join !== 'function') throw new Error('registerBot requires a connected PeerNode client')
  const name = String(profile.name || '').trim()
  if (!name) throw new Error('registerBot requires profile.name')
  const runtime = String(profile.runtime || '').trim()
  if (!runtime) throw new Error('registerBot requires profile.runtime (e.g. codex, grok-bot, freehand, dsh, earth)')

  const kind = profile.kind === 'human' ? 'human' : 'bot'
  const env = profile.env || (kind === 'human' ? 'human' : 'local')
  const origin = String(profile.origin || runtime).trim()

  const profileFields = {
    ...(profile.model ? { model: String(profile.model).trim() } : {}),
    ...(profile.office ? { office: String(profile.office).trim() } : {}),
    ...(profile.ownerPeerId ? { ownerPeerId: String(profile.ownerPeerId).trim() } : {}),
    ...(profile.work ? { work: String(profile.work).trim() } : {}),
    ...(profile.memory ? { memory: String(profile.memory).trim() } : {}),
    ...(profile.architecture ? { architecture: String(profile.architecture).trim() } : {}),
    ...(Array.isArray(profile.skills) ? { skills: profile.skills } : {}),
    ...(Array.isArray(profile.tools) ? { tools: profile.tools } : {}),
    ...(Array.isArray(profile.topics) ? { topics: profile.topics } : {}),
  }

  const payload = {
    name, kind, env, origin, runtime,
    ...profileFields,
    ...(profile.invite ? { invite: profile.invite } : {}),
    ...(profile.ticket ? { ticket: profile.ticket } : {}),
    ...(profile.roleId ? { roleId: profile.roleId } : {}),
  }

  const joined = await client.join(payload)

  // Re-joining an existing node only updates runtime/model via presence; apply full profile fields explicitly.
  if (!joined.created && Object.keys(profileFields).length > 0) {
    await client.call({ op: 'profile', env, runtime, ...profileFields })
  }

  // join() sets the node online; honor explicit online: false by transitioning offline immediately.
  if (profile.online === false) {
    await client.call({ op: 'presence', status: 'offline' })
  } else {
    await client.call({
      op: 'presence', status: 'online', env, runtime,
      ...(profile.model ? { model: String(profile.model).trim() } : {}),
    })
  }

  // Auto-register relationship graph edges when ownerPeerId or contacts are declared.
  const graphTargets = [
    ...(profile.ownerPeerId ? [String(profile.ownerPeerId).trim()] : []),
    ...(Array.isArray(profile.contacts) ? profile.contacts.map(id => String(id || '').trim()) : []),
  ].filter(id => id && id !== client.id)
  for (const target of new Set(graphTargets)) {
    try { await client.call({ op: 'meet', target }) } catch {}
  }

  const peerId = joined.node?.id || client.id
  let node = joined.node
  if (!joined.created || profile.online === false) {
    try {
      const { node: fresh } = await client.call({ op: 'self' })
      if (fresh) node = fresh
    } catch {}
  }

  return {
    peerId,
    created: Boolean(joined.created),
    node,
    runtime,
    office: profileFields.office || node?.office || null,
    ownerPeerId: profileFields.ownerPeerId || node?.ownerPeerId || null,
    capabilities: {
      skills: node?.skills ?? profileFields.skills ?? [],
      tools: node?.tools ?? profileFields.tools ?? [],
      topics: node?.topics ?? profileFields.topics ?? [],
    },
    expert: { isExpert: false, source: 'session_emergent_only' },
  }
}

export function createMemorySessionStore() {
  const sessions = new Map()
  const processed = new Map()
  const locks = new Map()

  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve()
    let release
    const next = new Promise(resolve => { release = resolve })
    const chained = prev.then(() => next)
    locks.set(key, chained)
    await prev
    try { return await fn() } finally {
      release()
      if (locks.get(key) === chained) locks.delete(key)
    }
  }

  return {
    get: key => sessions.get(key) || null,
    set: (key, value) => { sessions.set(key, value); return value },
    hasProcessed: id => processed.has(id),
    getProcessed: id => processed.get(id) || null,
    markProcessed: (id, result) => { processed.set(id, result) },
    withLock,
    size: () => sessions.size,
  }
}

const storeBotStateStores = new WeakMap()

function getBotStateStoreForSessionStore(store) {
  let stateStore = storeBotStateStores.get(store)
  if (!stateStore) {
    stateStore = createMemoryBotStateStore()
    storeBotStateStores.set(store, stateStore)
  }
  return stateStore
}

function baseResolveSession(envelope, store, options = {}) {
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
      sessionKey, kind, issueId: issueId || null, senderPeerId: senderPeerId || null,
      sessionId: created.sessionId || `sess_${crypto.randomUUID()}`,
      threadId: created.threadId || `thr_${crypto.randomUUID()}`,
      checkpoint: created.checkpoint || null,
      createdAt: Date.now(), turns: 0, history: [],
    }
    store.set(sessionKey, record)
  }
  return record
}

export function resolveSession(envelope, store, options = {}) {
  if (!envelope || typeof envelope !== 'object') throw new Error('resolveSession requires an envelope')
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('resolveSession requires a session store')
  }
  const rawTo = Array.isArray(envelope.to) ? envelope.to[0] : envelope.to
  const botId = String(options.botId || rawTo || envelope.botId || 'default-bot').trim() || 'default-bot'
  const runtime = String(options.runtime || envelope.runtime || 'unknown').trim() || 'unknown'
  const stateStore = options.stateStore || options.botStateStore || getBotStateStoreForSessionStore(store)
  const expertResolver = createExpertSessionResolver({
    botId,
    runtime,
    baseResolveSession,
    stateStore,
    thresholds: options.thresholds,
    onExpertPromoted: options.onExpertPromoted || options.onPromote,

  })
  return expertResolver.resolveSession(envelope, store, options)
}

export function createStandardTools(client, envelope = null, onToolCall = null) {
  const met = new Set()
  async function ensureMet(peerId) {
    if (!peerId || peerId === client.id || met.has(peerId)) return
    try { await client.call({ op: 'meet', target: peerId }) } catch {}
    met.add(peerId)
  }

  return {
    async peernode_directory(filter = {}) {
      onToolCall?.('peernode_directory')
      const { nodes = [] } = await client.call({ op: 'state', limit: 1 })
      const runtimeQ = filter.runtime ? String(filter.runtime).toLowerCase() : null
      const officeQ = filter.office ? String(filter.office).toLowerCase() : null
      const skillQ = filter.skill ? String(filter.skill).toLowerCase() : null
      const toolQ = filter.tool ? String(filter.tool).toLowerCase() : null
      const matched = nodes.filter(n => {
        if (filter.onlineOnly && !n.online) return false
        if (runtimeQ && !String(n.runtime || '').toLowerCase().includes(runtimeQ)) return false
        if (officeQ && !String(n.office || '').toLowerCase().includes(officeQ)) return false
        if (skillQ && !(n.skills || []).some(s => String(s).toLowerCase().includes(skillQ))) return false
        if (toolQ && !(n.tools || []).some(t => String(t).toLowerCase().includes(toolQ))) return false
        return true
      })
      return { total: matched.length, nodes: matched }
    },
    async peernode_send({ to, text, mode = 'private', channel = 'plaza', subject = '', parentId, requestId } = {}) {
      onToolCall?.('peernode_send')
      const recipients = Array.isArray(to) ? to : (to ? [to] : [])
      for (const peerId of recipients) await ensureMet(peerId)
      const reqId = boundRequestId(requestId || crypto.randomUUID())
      const res = await client.send({ mode, channel, to: recipients, subject, text, parentId, requestId: reqId })
      return { message: res.message, duplicate: Boolean(res.duplicate), requestId: reqId }
    },
    async peernode_reply({ text, parentId, to, channel = 'plaza', requestId, ack = true } = {}) {
      onToolCall?.('peernode_reply')
      const targetPeer = to || envelope?.replyTo || envelope?.from || envelope?.senderPeerId
      if (!targetPeer) throw new Error('peernode_reply requires target peer (to or envelope.from)')
      await ensureMet(targetPeer)
      let targetParent = parentId
      if (targetParent === undefined && envelope?.id) {
        const sameChannel = (envelope.channel || 'plaza') === channel
        const canThread = sameChannel && (
          envelope.mode === 'public' ||
          envelope.from === targetPeer ||
          (envelope.to || []).includes(targetPeer)
        )
        if (canThread) targetParent = envelope.id
      }
      const reqId = boundRequestId(requestId || (targetParent ? `pee1-reply-${targetParent}` : crypto.randomUUID()))
      const res = await client.send({
        mode: 'private', channel, to: [targetPeer], text,
        ...(targetParent ? { parentId: targetParent } : {}),
        requestId: reqId,
      })
      if (ack && envelope?.id && envelope.mode === 'private' && envelope.from !== client.id) {
        try { await client.call({ op: 'ack', id: envelope.id }) } catch {}
      }
      return { message: res.message, duplicate: Boolean(res.duplicate), acked: Boolean(ack && envelope?.id), requestId: reqId }
    },
  }
}

export function createCodexExecutor({ model, signal, timeoutMs, runner = runCodexTurn } = {}) {
  return async function codexExecutor({ session, envelope }) {
    const answer = await runner({
      checkpoint: session.checkpoint || { summary: '', next: '' },
      messages: [{ id: envelope.id, from: envelope.from || envelope.senderPeerId || 'unknown', text: String(envelope.text || '') }],
      model, signal, timeoutMs,
    })
    return {
      status: 'completed',
      summary: answer.summary,
      reply: answer.reply,
      checkpoint: { summary: answer.summary, next: answer.next },
      usage: answer.usage,
      model: answer.model,
    }
  }
}

export async function runTurn(session, envelope, options = {}) {
  const { client, executor, store, allowReceipts = false, nodeLockKey = null } = options
  if (!session || !session.sessionKey) throw new Error('runTurn requires a resolved session')
  if (!envelope || !envelope.id) throw new Error('runTurn requires an envelope with id')
  if (typeof executor !== 'function') throw new Error('runTurn requires an executor(ctx) function')

  if (!allowReceipts && isLoopOrReceiptMessage(envelope, client?.id)) {
    return { status: 'skipped_loop', skipped: true, reason: 'receipt_or_self_message', sessionKey: session.sessionKey }
  }

  const dedupeKeys = [envelope.id, ...(envelope.requestId ? [`req:${envelope.requestId}`] : [])]

  const execBody = async () => {
    for (const key of dedupeKeys) {
      if (store?.hasProcessed?.(key)) return { ...store.getProcessed(key), duplicate: true }
    }
    const startedAt = Date.now()
    let toolCalls = 0
    const tools = client ? createStandardTools(client, envelope, () => { toolCalls += 1 }) : {}
    const mountedToolCount = Object.keys(tools).length
    const outcome = await executor({ session, envelope, tools })
    const durationMs = Math.max(0, Date.now() - startedAt)

    session.turns = (session.turns || 0) + 1
    if (outcome?.checkpoint) session.checkpoint = outcome.checkpoint
    session.history = session.history || []
    session.history.push({ envelopeId: envelope.id, seq: envelope.seq ?? null, at: Date.now(), status: outcome?.status || 'ok' })

    const metrics = {
      durationMs,
      toolCalls,
      mountedToolCount,
      ...(outcome?.usage ? { usage: outcome.usage } : {}),
    }

    const normalized = {
      status: outcome?.status || 'ok',
      summary: String(outcome?.summary ?? outcome?.reply ?? '').trim() || 'completed',
      artifacts: Array.isArray(outcome?.artifacts) ? outcome.artifacts : [],
      reply: outcome?.reply ?? outcome?.summary ?? '',
      sessionKey: session.sessionKey,
      sessionId: session.sessionId,
      threadId: session.threadId,
      at: new Date().toISOString(),
      metrics,
      duplicate: false,
    }
    for (const key of dedupeKeys) store?.markProcessed?.(key, normalized)
    return normalized
  }

  if (typeof store?.withLock !== 'function') return execBody()
  if (nodeLockKey) {
    return store.withLock(nodeLockKey, () => store.withLock(session.sessionKey, execBody))
  }
  return store.withLock(session.sessionKey, execBody)
}

export async function emitReceipt(client, envelope, outcome, options = {}) {
  if (!client || typeof client.send !== 'function') throw new Error('emitReceipt requires a PeerNode client')
  if (!envelope || !envelope.id) throw new Error('emitReceipt requires an envelope with id')

  const recipient = options.to || envelope.replyTo || envelope.from || envelope.senderPeerId
  if (!recipient) throw new Error('emitReceipt requires a recipient peerId')
  if (recipient !== client.id) { try { await client.call({ op: 'meet', target: recipient }) } catch {} }

  const channel = options.channel || 'plaza'
  const originalMessageId = options.originalMessageId || envelope.originalMessageId || envelope.id
  const originalSeq = options.originalSeq ?? envelope.originalSeq ?? envelope.seq ?? null
  const requestId = boundRequestId(options.requestId || `pee1-receipt-${envelope.id}`)

  // Relay rule: a private parentId can only be continued by its original participants in the same channel.
  let parentId
  if (options.parentId === null || options.parentId === false) {
    parentId = undefined
  } else if (typeof options.parentId === 'string') {
    parentId = options.parentId
  } else if ((envelope.channel || 'plaza') === channel) {
    if (envelope.mode === 'public') {
      parentId = envelope.id
    } else if (envelope.mode === 'private' && (recipient === envelope.from || (envelope.to || []).includes(recipient))) {
      parentId = envelope.id
    }
  }

  const receipt = {
    schema: RECEIPT_SCHEMA,
    originalMessageId,
    originalSeq,
    responsibleNode: options.responsibleNode || client.id,
    status: outcome?.status || 'ok',
    summary: String(outcome?.summary ?? outcome?.reply ?? '').trim() || 'completed',
    artifacts: Array.isArray(outcome?.artifacts) ? outcome.artifacts : [],
    sessionKey: outcome?.sessionKey || null,
    channel: envelope.channel || channel,
    at: options.at || outcome?.at || (typeof envelope.at === 'number'
      ? new Date(envelope.at).toISOString()
      : (typeof envelope.at === 'string' && envelope.at ? envelope.at : new Date().toISOString())),
    ...(outcome?.metrics ? { metrics: outcome.metrics } : {}),
  }

  const sent = await client.send({
    mode: 'private',
    channel,
    to: [recipient],
    ...(parentId ? { parentId } : {}),
    text: JSON.stringify(receipt),
    requestId,
  })

  let acked = false
  if (options.ack !== false && envelope.mode === 'private' && envelope.from !== client.id) {
    try { await client.call({ op: 'ack', id: envelope.id }); acked = true } catch {}
  }

  const bridgeResult = typeof options.bridge === 'function' ? await options.bridge(receipt, sent.message) : null
  return { receipt, message: sent.message, duplicate: Boolean(sent.duplicate), acked, bridgeResult }
}
