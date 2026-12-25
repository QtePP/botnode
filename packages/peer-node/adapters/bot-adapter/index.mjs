import crypto from 'node:crypto'

export const RECEIPT_SCHEMA = 'peernode.receipt/1'
export const LOOP_REQUEST_PREFIXES = ['pee1-receipt-', 'pee1-triage-receipt-', 'pee1-triage-fallback-', 'bn32-result-']

export function isLoopOrReceiptMessage(envelope, selfPeerId = null) {
  if (!envelope || typeof envelope !== 'object') return false
  if (selfPeerId && envelope.from === selfPeerId) return true
  const reqId = String(envelope.requestId || '')
  if (LOOP_REQUEST_PREFIXES.some(prefix => reqId.startsWith(prefix))) return true
  const text = String(envelope.text || '').trim()
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (parsed?.schema === RECEIPT_SCHEMA) return true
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

  const payload = {
    name, kind, env, origin, runtime,
    ...(profile.model ? { model: String(profile.model).trim() } : {}),
    ...(profile.office ? { office: String(profile.office).trim() } : {}),
    ...(profile.ownerPeerId ? { ownerPeerId: String(profile.ownerPeerId).trim() } : {}),
    ...(profile.work ? { work: String(profile.work).trim() } : {}),
    ...(profile.memory ? { memory: String(profile.memory).trim() } : {}),
    ...(profile.architecture ? { architecture: String(profile.architecture).trim() } : {}),
    ...(Array.isArray(profile.skills) ? { skills: profile.skills } : {}),
    ...(Array.isArray(profile.tools) ? { tools: profile.tools } : {}),
    ...(Array.isArray(profile.topics) ? { topics: profile.topics } : {}),
    ...(profile.invite ? { invite: profile.invite } : {}),
  }

  const joined = await client.join(payload)
  if (profile.online !== false) {
    await client.call({
      op: 'presence', status: 'online', env, runtime,
      ...(profile.model ? { model: String(profile.model).trim() } : {}),
    })
  } else {
    await client.call({ op: 'presence', status: 'offline' })
  }
  return {
    peerId: joined.node?.id || client.id,
    created: Boolean(joined.created),
    node: joined.node,
    runtime,
    office: payload.office || null,
    ownerPeerId: payload.ownerPeerId || null,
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

export function resolveSession(envelope, store, options = {}) {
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
      createdAt: Date.now(), turns: 0, history: [],
    }
    store.set(sessionKey, record)
  }
  return record
}

export function createStandardTools(client, envelope = null) {
  const met = new Set()
  async function ensureMet(peerId) {
    if (!peerId || peerId === client.id || met.has(peerId)) return
    try { await client.call({ op: 'meet', target: peerId }) } catch {}
    met.add(peerId)
  }

  return {
    async peernode_directory(filter = {}) {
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
      const recipients = Array.isArray(to) ? to : (to ? [to] : [])
      for (const peerId of recipients) await ensureMet(peerId)
      const reqId = requestId || crypto.randomUUID()
      const res = await client.send({ mode, channel, to: recipients, subject, text, parentId, requestId: reqId })
      return { message: res.message, duplicate: Boolean(res.duplicate), requestId: reqId }
    },
    async peernode_reply({ text, parentId, to, requestId, ack = true } = {}) {
      const targetParent = parentId || envelope?.id
      const targetPeer = to || envelope?.from || envelope?.senderPeerId
      if (!targetPeer) throw new Error('peernode_reply requires target peer (to or envelope.from)')
      await ensureMet(targetPeer)
      const reqId = requestId || (targetParent ? `pee1-reply-${targetParent}` : crypto.randomUUID())
      const res = await client.send({ mode: 'private', channel: 'plaza', to: [targetPeer], text, parentId: targetParent, requestId: reqId })
      if (ack && targetParent) { try { await client.call({ op: 'ack', id: targetParent }) } catch {} }
      return { message: res.message, duplicate: Boolean(res.duplicate), acked: Boolean(ack && targetParent), requestId: reqId }
    },
  }
}

export async function runTurn(session, envelope, options = {}) {
  const { client, executor, store, allowReceipts = false } = options
  if (!session || !session.sessionKey) throw new Error('runTurn requires a resolved session')
  if (!envelope || !envelope.id) throw new Error('runTurn requires an envelope with id')
  if (typeof executor !== 'function') throw new Error('runTurn requires an executor(ctx) function')

  if (!allowReceipts && isLoopOrReceiptMessage(envelope, client?.id)) {
    return { status: 'skipped_loop', skipped: true, reason: 'receipt_or_self_message', sessionKey: session.sessionKey }
  }

  const execBody = async () => {
    if (store?.hasProcessed?.(envelope.id)) return { ...store.getProcessed(envelope.id), duplicate: true }
    const tools = client ? createStandardTools(client, envelope) : {}
    const outcome = await executor({ session, envelope, tools })
    session.turns = (session.turns || 0) + 1
    session.history = session.history || []
    session.history.push({ envelopeId: envelope.id, seq: envelope.seq ?? null, at: Date.now(), status: outcome?.status || 'ok' })
    const normalized = {
      status: outcome?.status || 'ok',
      summary: String(outcome?.summary ?? outcome?.reply ?? '').trim() || 'completed',
      artifacts: Array.isArray(outcome?.artifacts) ? outcome.artifacts : [],
      reply: outcome?.reply ?? outcome?.summary ?? '',
      sessionKey: session.sessionKey, sessionId: session.sessionId, threadId: session.threadId, duplicate: false,
    }
    store?.markProcessed?.(envelope.id, normalized)
    return normalized
  }

  return typeof store?.withLock === 'function' ? store.withLock(session.sessionKey, execBody) : execBody()
}

export async function emitReceipt(client, envelope, outcome, options = {}) {
  if (!client || typeof client.send !== 'function') throw new Error('emitReceipt requires a PeerNode client')
  if (!envelope || !envelope.id) throw new Error('emitReceipt requires an envelope with id')

  const recipient = options.to || envelope.replyTo || envelope.from || envelope.senderPeerId
  if (!recipient) throw new Error('emitReceipt requires a recipient peerId')
  if (recipient !== client.id) { try { await client.call({ op: 'meet', target: recipient }) } catch {} }

  const requestId = options.requestId || `pee1-receipt-${envelope.id}`
  const receipt = {
    schema: RECEIPT_SCHEMA,
    originalMessageId: envelope.id,
    originalSeq: envelope.seq ?? null,
    responsibleNode: options.responsibleNode || client.id,
    status: outcome?.status || 'ok',
    summary: String(outcome?.summary ?? outcome?.reply ?? '').trim() || 'completed',
    artifacts: Array.isArray(outcome?.artifacts) ? outcome.artifacts : [],
    sessionKey: outcome?.sessionKey || null,
    at: new Date().toISOString(),
  }

  const wireParentId = options.parentId !== undefined
    ? options.parentId
    : (envelope.mode === 'private' && recipient !== envelope.from ? undefined : envelope.id)

  const sent = await client.send({
    mode: 'private', channel: 'plaza', to: [recipient],
    ...(wireParentId ? { parentId: wireParentId } : {}),
    text: JSON.stringify(receipt), requestId,
  })

  let acked = false
  if (options.ack !== false && envelope.mode === 'private' && envelope.from !== client.id) {
    try { await client.call({ op: 'ack', id: envelope.id }); acked = true } catch {}
  }

  const bridgeResult = typeof options.bridge === 'function' ? await options.bridge(receipt, sent.message) : null
  return { receipt, message: sent.message, duplicate: Boolean(sent.duplicate), acked, bridgeResult }
}
