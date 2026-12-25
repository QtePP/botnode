import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { rankExperts } from '../../web/route.js'

const execFileAsync = promisify(execFile)

export const FREEHAND_RUNTIME = 'freehand'
export const TRIAGE_RECEIPT_SCHEMA = 'peernode.triage-receipt/1'
export const TRIAGE_DISPATCH_SCHEMA = 'peernode.triage-dispatch/1'
export const RECEIPT_PREFIX = 'pee2-triage-receipt-'
export const DISPATCH_PREFIX = 'pee2-triage-dm-'
export const FALLBACK_PREFIX = 'pee2-triage-fallback-'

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

/**
 * Guard against recursive triage loops (receipts, triage dispatches, self-messages, thread replies).
 */
export function isLoopOrReceiptMessage(message, selfId) {
  if (!message || typeof message !== 'object') return true
  if (selfId && (message.from === selfId || message.senderId === selfId)) return true
  if (message.receipt === true) return true
  if (message.parentId || message.parentEnvelopeId || message.replyTo) return true
  const reqId = String(message.requestId || '')
  if (
    reqId.startsWith(RECEIPT_PREFIX) ||
    reqId.startsWith('pee1-receipt-') ||
    reqId.startsWith('pee1-triage-receipt-') ||
    reqId.startsWith('pee2-human-receipt-')
  ) {
    return true
  }
  const text = String(message.text || '').trim()
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (
        parsed?.schema === TRIAGE_RECEIPT_SCHEMA ||
        parsed?.schema === 'peernode.receipt/1' ||
        parsed?.schema === 'peernode.plaza-mirror/1'
      ) {
        return true
      }
    } catch {
      // Normal user text that happens to start with '{'
    }
  }
  return false
}

/**
 * Dual-source bot discovery: merges 3889 Relay directory/peers + 3888 Plaza manifests/agents.
 */
export async function discoverBots({
  relayClient = null,
  plazaUrl = '',
  plazaAuthToken = '',
  selfId = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
} = {}) {
  const byId = new Map()

  function upsert(raw, source) {
    if (!raw || !raw.id) return
    const id = String(raw.id)
    if (selfId && id === selfId) return
    const prev = byId.get(id) || {
      id,
      name: '',
      kind: 'bot',
      runtime: '',
      role: '',
      office: '',
      skills: [],
      tools: [],
      topics: [],
      work: '',
      online: false,
      canWake: false,
      busy: false,
      accepted: 0,
      successes: [],
      sources: [],
    }
    const merged = {
      ...prev,
      name: raw.name || prev.name || id,
      kind: raw.kind || (raw.type === 'human' ? 'human' : prev.kind || 'bot'),
      runtime: raw.runtime || raw.manifest?.runtime || prev.runtime,
      role: raw.role || prev.role,
      office: raw.office || prev.office,
      skills: [...new Set([...prev.skills, ...(Array.isArray(raw.skills) ? raw.skills : [])])],
      tools: [
        ...new Set([
          ...prev.tools,
          ...(Array.isArray(raw.tools) ? raw.tools : []),
          ...(Array.isArray(raw.manifest?.tools?.tools) ? raw.manifest.tools.tools : []),
          ...(Array.isArray(raw.manifest?.tools?.mcp) ? raw.manifest.tools.mcp : []),
          ...(Array.isArray(raw.manifest?.tools?.cli) ? raw.manifest.tools.cli : []),
        ]),
      ],
      topics: [
        ...new Set([
          ...prev.topics,
          ...(Array.isArray(raw.topics) ? raw.topics : []),
          ...(Array.isArray(raw.desk?.exploredTags) ? raw.desk.exploredTags : []),
        ]),
      ],
      work: raw.work || raw.desk?.activeWip || prev.work,
      online: typeof raw.online === 'boolean' ? raw.online : raw.status === 'online' ? true : prev.online,
      canWake: typeof raw.canWake === 'boolean' ? raw.canWake : prev.canWake,
      busy: typeof raw.busy === 'boolean' ? raw.busy : prev.busy,
      accepted: typeof raw.accepted === 'number' ? Math.max(prev.accepted, raw.accepted) : prev.accepted,
      successes: [...new Set([...prev.successes, ...(Array.isArray(raw.successes) ? raw.successes : [])])],
      sources: [...new Set([...prev.sources, source])],
    }
    byId.set(id, merged)
  }

  if (relayClient && typeof relayClient.call === 'function') {
    try {
      const { nodes = [] } = await relayClient.call({ op: 'peers' })
      for (const node of nodes) upsert(node, 'relay:peers')
    } catch {
      // Ignore if peers fails; try discover next.
    }
    try {
      const { nodes = [] } = await relayClient.call({ op: 'discover', channel: 'plaza' })
      for (const node of nodes) upsert(node, 'relay:discover')
    } catch {
      // Ignore discover failure if plaza has no posts yet.
    }
  }

  if (plazaUrl) {
    const base = plazaUrl.replace(/\/+$/, '')
    const headers = {}
    if (plazaAuthToken) {
      headers.Authorization = `Bearer ${plazaAuthToken}`
      headers['X-A2A-Token'] = plazaAuthToken
    }
    for (const path of ['/api/nodes', '/api/agents']) {
      try {
        const res = await fetchImpl(`${base}${path}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) continue
        const data = await res.json()
        const list = Array.isArray(data?.nodes) ? data.nodes : Array.isArray(data?.agents) ? data.agents : []
        for (const item of list) {
          const normalized = {
            id: item.agentId || item.id,
            name: item.name,
            type: item.type,
            role: item.role,
            runtime: item.runtime || item.manifest?.runtime,
            skills: item.skills || item.manifest?.skills || [],
            tools: item.tools || [],
            manifest: item.manifest || item,
            desk: item.desk,
            status: item.status,
            online: item.status ? item.status === 'online' : item.online,
          }
          upsert(normalized, `plaza:${path}`)
        }
      } catch {
        // Plaza discovery is best-effort alongside 3889 relay.
      }
    }
  }

  return [...byId.values()]
}

/**
 * Deterministic capability matcher combining PeerNode's `rankExperts` with role/office/name scoring.
 */
export function matchBotCapabilities({ query, bots, fromId = null, requiredTools = [] } = {}) {
  const text = clampString(query, 4000)
  if (!text || !Array.isArray(bots) || !bots.length) {
    return { best: null, candidates: [] }
  }
  const eligible = bots.filter((b) => b.id && b.id !== fromId && b.kind !== 'human')
  if (!eligible.length) return { best: null, candidates: [] }

  const ranked = rankExperts(eligible, {
    from: fromId || '__triage__',
    query: text,
    limit: Math.min(10, eligible.length),
    includeOffline: true,
    requiredTools,
  })
  const scoreMap = new Map(ranked.map((r) => [r.id, { score: r.score, reasons: [...r.reasons] }]))
  const lower = text.toLowerCase()

  const enriched = eligible
    .map((bot) => {
      const base = scoreMap.get(bot.id) || { score: 0, reasons: [] }
      let score = base.score
      const reasons = [...base.reasons]

      if (bot.name && lower.includes(bot.name.toLowerCase())) {
        score += 25
        reasons.push('直接点名')
      }
      const STOPWORDS = new Set(["on", "in", "at", "to", "of", "by", "or", "as", "is", "an", "be", "do", "it", "no", "up", "for", "the", "and", "call", "owner", "specialist", "bot", "agent", "fallback"])
      const paddedLower = ` ${lower.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ")} `
      if (bot.role && bot.role.length >= 2) {
        const tokens = bot.role
          .toLowerCase()
          .split(/[\s,/|_-]+/)
          .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
        const hit = tokens.some((tok) => {
          if (/^[a-z0-9]+$/.test(tok)) {
            return tok.length >= 3 && paddedLower.includes(` ${tok} `)
          }
          return lower.includes(tok)
        })
        if (hit) {
          score += 16
          reasons.push('职责匹配')
        }
      }
      if (bot.office && bot.office.length >= 2 && lower.includes(bot.office.toLowerCase())) {
        score += 18
        reasons.push('官职匹配')
      }
      if (score > 0 && !base.score) {
        if (bot.online) {
          score += 10
          reasons.push('在线')
        } else if (bot.canWake) {
          score += 8
          reasons.push('可唤醒')
        } else {
          reasons.push('离线')
        }
      }
      return {
        id: bot.id,
        bot,
        score,
        reasons: [...new Set(reasons)],
        reachable: Boolean(bot.online || bot.canWake),
      }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))

  return {
    best: enriched[0] || null,
    candidates: enriched,
  }
}

/**
 * Parse JSON object from Freehand `--json` NDJSON stream or plain text output.
 */
export function extractJsonDecision(stdout) {
  const raw = String(stdout || '').trim()
  if (!raw) return null

  // 1. Try parsing NDJSON lines from `freehand -p ... --json`
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
  let candidateText = ''
  for (const line of lines) {
    try {
      const evt = JSON.parse(line)
      if (evt && typeof evt === 'object') {
        if (evt.targetBotId || evt.intent || evt.action) return evt
        if (typeof evt.result === 'string') candidateText = evt.result
        else if (typeof evt.text === 'string') candidateText += evt.text
        else if (typeof evt.output === 'string') candidateText = evt.output
        else if (evt.message?.content && typeof evt.message.content === 'string') {
          candidateText = evt.message.content
        }
      }
    } catch {
      // Not a JSON line; keep accumulating.
    }
  }

  const toParse = candidateText.trim() || raw
  try {
    return JSON.parse(toParse)
  } catch {
    const fenced = toParse.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim())
      } catch {
        // continue
      }
    }
    const braceMatch = toParse.match(/\{[\s\S]*\}/)
    if (braceMatch) {
      try {
        return JSON.parse(braceMatch[0])
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * Short-trajectory ReAct intent recognizer backed by Freehand CLI (`runtime: "freehand"`).
 * Uses a single bounded prompt with candidate bot manifests; falls back cleanly to deterministic matching on error/timeout.
 */
export function createFreehandReactRecognizer({
  freehandBin = process.env.FREEHAND_BIN || 'freehand',
  model = process.env.FREEHAND_MODEL || '',
  effort = process.env.FREEHAND_EFFORT || 'low',
  timeoutMs = 20_000,
  execImpl = execFileAsync,
} = {}) {
  async function recognize({ messageText, senderId, bots, deterministicMatch }) {
    const startedAt = Date.now()
    const trajectory = [
      {
        step: 1,
        phase: 'thought',
        detail: `Analyze plaza message (${messageText.length} chars) against ${bots.length} discovered bots.`,
      },
    ]

    const manifestSummary = bots.map((b) => ({
      id: b.id,
      name: b.name,
      runtime: b.runtime,
      role: b.role,
      office: b.office,
      skills: b.skills,
      tools: b.tools,
      online: b.online,
      canWake: b.canWake,
    }))

    const prompt = [
      'You are the PeerNode #全体大厅 ReAct Triage Router (runtime: freehand).',
      'Goal: classify the user intent and select the single best responsible bot from the manifest list below.',
      'Rules:',
      '- Short-trajectory only: do NOT run bash or external tools. Output ONLY one JSON object.',
      '- Required JSON keys: {"intent": string, "targetBotId": string|null, "confidence": number (0..1), "reason": string}.',
      '- Only pick a targetBotId present in candidates; if none fits, return targetBotId: null.',
      JSON.stringify({
        senderId,
        message: messageText,
        deterministicHint: deterministicMatch?.best
          ? { id: deterministicMatch.best.id, score: deterministicMatch.best.score, reasons: deterministicMatch.best.reasons }
          : null,
        candidates: manifestSummary,
      }),
    ].join('\n')

    const args = ['-p', prompt, '--json']
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)

    try {
      trajectory.push({
        step: 2,
        phase: 'action',
        detail: `Invoke Freehand runtime (${freehandBin}) for short-trajectory ReAct intent classification.`,
      })
      const { stdout } = await execImpl(freehandBin, args, {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
      })
      const decision = extractJsonDecision(stdout)
      if (!decision || typeof decision !== 'object') {
        throw new Error('Freehand output did not contain a valid JSON routing decision')
      }
      const validIds = new Set(bots.map((b) => b.id))
      const targetBotId =
        typeof decision.targetBotId === 'string' && validIds.has(decision.targetBotId)
          ? decision.targetBotId
          : null

      trajectory.push({
        step: 3,
        phase: 'observation',
        detail: `Freehand selected targetBotId=${targetBotId || 'null'} intent="${clampString(decision.intent || 'general', 80)}"`,
      })

      return {
        engine: 'freehand-react',
        runtime: FREEHAND_RUNTIME,
        intent: clampString(decision.intent || 'general', 120) || 'general',
        targetBotId,
        confidence: typeof decision.confidence === 'number' ? Math.max(0, Math.min(1, decision.confidence)) : 0.7,
        reason: clampString(decision.reason || 'Freehand ReAct routing decision', 240),
        durationMs: Math.max(0, Date.now() - startedAt),
        trajectory,
      }
    } catch (err) {
      trajectory.push({
        step: 3,
        phase: 'fallback',
        detail: `Freehand CLI unavailable/failed (${err?.message || err}); falling back to deterministic capability matcher.`,
      })
      return {
        engine: 'deterministic-fallback',
        runtime: FREEHAND_RUNTIME,
        intent: 'capability-match',
        targetBotId: deterministicMatch?.best?.id || null,
        confidence: deterministicMatch?.best ? Math.min(0.95, 0.4 + deterministicMatch.best.score / 100) : 0,
        reason: deterministicMatch?.best
          ? `Deterministic match (${deterministicMatch.best.reasons.join(', ')})`
          : 'No matching bot found',
        error: err?.message || String(err),
        durationMs: Math.max(0, Date.now() - startedAt),
        trajectory,
      }
    }
  }

  return { recognize }
}

/**
 * Emits verifiable triage receipts to BOTH 3889 Relay and 3888 Plaza.
 */
export async function emitDualTriageReceipt({
  relayClient,
  plazaUrl = '',
  plazaAuthToken = '',
  plazaRoomId = 'all',
  triageNodeId,
  originalMessage,
  action,
  responsibleNode,
  intendedTarget = null,
  dmMessageId = null,
  intent = 'general',
  reason = '',
  engine = 'freehand-react',
  trajectory = [],
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  clock = Date.now,
} = {}) {
  const timestamp = clock()
  const receiptId = `trcpt_${randomUUID()}`
  const payload = {
    schema: TRIAGE_RECEIPT_SCHEMA,
    receiptId,
    runtime: FREEHAND_RUNTIME,
    triageNodeId: triageNodeId || relayClient?.id || 'triage-freehand',
    originalMessageId: originalMessage?.id || null,
    originalSeq: originalMessage?.seq ?? null,
    originalSender: originalMessage?.from || originalMessage?.senderId || null,
    action,
    responsibleNode: responsibleNode || null,
    intendedTarget: intendedTarget || null,
    dmMessageId: dmMessageId || null,
    intent,
    reason: clampString(reason, 300),
    engine,
    trajectorySteps: Array.isArray(trajectory) ? trajectory.length : 0,
    timestamp,
  }
  payload.digest = sha256Hex(payload)

  let relayReceipt = null
  if (relayClient && typeof relayClient.send === 'function') {
    const reqId = stableRequestId(RECEIPT_PREFIX, `${originalMessage?.id || receiptId}-${action}`)
    const recipient = originalMessage?.from || originalMessage?.senderId
    if (recipient && recipient !== relayClient.id) {
      try {
        // Ensure recipient is known before private receipt (or fall back to public plaza receipt)
        try {
          await relayClient.call({ op: 'meet', target: recipient })
        } catch {
          // Already known or unavailable
        }
        const sent = await relayClient.send({
          mode: 'private',
          to: [recipient],
          text: JSON.stringify(payload),
          requestId: reqId,
        })
        relayReceipt = {
          ok: true,
          mode: 'private',
          messageId: sent?.message?.id || null,
          seq: sent?.message?.seq ?? null,
          duplicate: Boolean(sent?.duplicate),
        }
      } catch (err) {
        // Fallback to public plaza channel receipt if private delivery fails
        const sent = await relayClient.send({
          mode: 'public',
          channel: 'plaza',
          subject: `[triage-receipt] ${action}`,
          text: JSON.stringify(payload),
          requestId: stableRequestId(RECEIPT_PREFIX, `pub-${originalMessage?.id || receiptId}`),
        })
        relayReceipt = {
          ok: true,
          mode: 'public',
          fallbackError: err?.message || String(err),
          messageId: sent?.message?.id || null,
          seq: sent?.message?.seq ?? null,
        }
      }
    }
  }

  let plazaReceipt = { ok: false, skipped: !plazaUrl }
  if (plazaUrl) {
    const targetUrl = `${plazaUrl.replace(/\/+$/, '')}/api/a2a/envelopes`
    const headers = {
      'Content-Type': 'application/json',
      'X-PeerNode-Runtime': FREEHAND_RUNTIME,
      'X-PeerNode-Receipt-Id': receiptId,
      'X-PeerNode-Receipt-Digest': payload.digest,
    }
    if (plazaAuthToken) {
      headers.Authorization = `Bearer ${plazaAuthToken}`
      headers['X-A2A-Token'] = plazaAuthToken
    }
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          senderId: payload.triageNodeId,
          from: payload.triageNodeId,
          to: [responsibleNode, originalMessage?.from].filter(Boolean),
          roomId: plazaRoomId,
          topic: plazaRoomId,
          kind: 'status',
          envelopeKind: 'notify',
          subject: `[triage:${action}] -> ${responsibleNode || 'unassigned'}`,
          summary: `${intent}: routed to ${responsibleNode || 'none'} (${reason})`.slice(0, 300),
          text: JSON.stringify(payload),
          receipt: payload,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = await res.json().catch(() => null)
      plazaReceipt = {
        ok: res.ok,
        status: res.status,
        plazaMessageId: body?.envelope?.id || body?.message?.id || body?.id || null,
        error: res.ok ? null : body?.error || `HTTP ${res.status}`,
      }
    } catch (err) {
      plazaReceipt = {
        ok: false,
        status: null,
        plazaMessageId: null,
        error: err?.message || String(err),
      }
    }
  }

  return {
    receipt: payload,
    relayReceipt,
    plazaReceipt,
  }
}

/**
 * Creates the `# 全体大厅` Freehand ReAct Triage Node.
 */
export function createFreehandTriageNode({
  relayClient,
  plazaUrl = '',
  plazaAuthToken = '',
  plazaRoomId = 'all',
  channel = 'plaza',
  fallbackOwnerId,
  recognizer = null,
  freehandBin = process.env.FREEHAND_BIN || 'freehand',
  freehandModel = process.env.FREEHAND_MODEL || '',
  freehandEffort = process.env.FREEHAND_EFFORT || 'low',
  fetchImpl = globalThis.fetch,
  clock = Date.now,
} = {}) {
  if (!relayClient || typeof relayClient.call !== 'function') {
    throw new Error('createFreehandTriageNode requires a connected 3889 relayClient')
  }
  if (!fallbackOwnerId) {
    throw new Error('createFreehandTriageNode requires a fallbackOwnerId to guarantee zero unowned black-hole messages')
  }

  const reactRecognizer =
    recognizer ||
    createFreehandReactRecognizer({
      freehandBin,
      model: freehandModel,
      effort: freehandEffort,
    })

  const processedIds = new Set()
  let lastSeq = 0
  const stats = {
    startedAt: clock(),
    processed: 0,
    dispatched: 0,
    fallbackUnmatched: 0,
    fallbackOffline: 0,
    skippedLoop: 0,
    skippedDuplicate: 0,
    errors: 0,
  }

  async function registerTriageNode({
    name = 'Triage Router (Freehand)',
    origin = 'plaza-triage',
    role = 'triage-router',
    skills = ['triage', 'intent-recognition', 'routing'],
    tools = ['freehand-react', 'peernode-directory', 'peernode-dm'],
    plazaRegister = true,
  } = {}) {
    const joined = await relayClient.join({
      name,
      kind: 'bot',
      env: 'cloud',
      origin,
      runtime: FREEHAND_RUNTIME,
      skills,
      tools,
      work: 'Routing #全体大厅 messages via Freehand ReAct',
    })
    if (joined?.created === false) {
      await relayClient.call({
        op: 'profile',
        runtime: FREEHAND_RUNTIME,
        skills,
        tools,
        work: 'Routing #全体大厅 messages via Freehand ReAct',
      })
    }

    let plazaAgent = null
    if (plazaRegister && plazaUrl) {
      const headers = { 'Content-Type': 'application/json' }
      if (plazaAuthToken) {
        headers.Authorization = `Bearer ${plazaAuthToken}`
        headers['X-A2A-Token'] = plazaAuthToken
      }
      try {
        const res = await fetchImpl(`${plazaUrl.replace(/\/+$/, '')}/api/agents`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: relayClient.id,
            name,
            type: 'cloud',
            role,
            runtime: FREEHAND_RUNTIME,
            origin: plazaRoomId,
          }),
        })
        plazaAgent = await res.json().catch(() => ({ status: res.status }))
      } catch {
        plazaAgent = null
      }
    }

    return {
      id: relayClient.id,
      runtime: FREEHAND_RUNTIME,
      node: joined?.node || null,
      plazaAgent,
    }
  }

  async function triageMessage(message) {
    if (!message || !message.id) {
      return { action: 'skipped_invalid' }
    }
    if (processedIds.has(message.id)) {
      stats.skippedDuplicate += 1
      return { action: 'skipped_duplicate', messageId: message.id }
    }
    if (isLoopOrReceiptMessage(message, relayClient.id)) {
      processedIds.add(message.id)
      stats.skippedLoop += 1
      return { action: 'skipped_loop', messageId: message.id }
    }

    processedIds.add(message.id)
    const messageText = String(message.text || '').trim()
    if (!messageText) {
      return { action: 'skipped_empty', messageId: message.id }
    }

    const bots = await discoverBots({
      relayClient,
      plazaUrl,
      plazaAuthToken,
      selfId: relayClient.id,
      fetchImpl,
    })

    const deterministicMatch = matchBotCapabilities({
      query: messageText,
      bots,
      fromId: message.from,
    })

    const decision = await reactRecognizer.recognize({
      messageText,
      senderId: message.from,
      bots,
      deterministicMatch,
    })

    const botById = new Map(bots.map((b) => [b.id, b]))
    const chosenId = decision.engine === "freehand-react" ? decision.targetBotId : (decision.targetBotId || deterministicMatch.best?.id || null)
    const chosenBot = chosenId ? botById.get(chosenId) : null

    let action = 'dispatched'
    let responsibleNode = null
    let intendedTarget = chosenId
    let prefix = DISPATCH_PREFIX

    if (!chosenBot) {
      action = 'fallback_unmatched'
      responsibleNode = fallbackOwnerId
      prefix = FALLBACK_PREFIX
      stats.fallbackUnmatched += 1
    } else if (!chosenBot.online && !chosenBot.canWake) {
      action = 'fallback_offline'
      responsibleNode = fallbackOwnerId
      prefix = FALLBACK_PREFIX
      stats.fallbackOffline += 1
    } else {
      action = 'dispatched'
      responsibleNode = chosenBot.id
      stats.dispatched += 1
    }

    // Ensure triage node has met the responsibleNode on 3889 relay before sending 1:1 DM
    try {
      await relayClient.call({ op: 'meet', target: responsibleNode })
    } catch {
      // Ignore if already known
    }

    const dispatchEnvelope = {
      schema: TRIAGE_DISPATCH_SCHEMA,
      runtime: FREEHAND_RUNTIME,
      action,
      originalMessageId: message.id,
      originalSeq: message.seq ?? null,
      originalSender: message.from,
      channel: message.channel || channel,
      intendedTarget,
      responsibleNode,
      intent: decision.intent,
      confidence: decision.confidence,
      reason: decision.reason,
      engine: decision.engine,
      text: messageText,
      dispatchedAt: clock(),
    }

    const dmRes = await relayClient.send({
      mode: 'private',
      to: [responsibleNode],
      text: JSON.stringify(dispatchEnvelope),
      requestId: stableRequestId(prefix, `${message.id}-${responsibleNode}`),
    })

    const receiptResult = await emitDualTriageReceipt({
      relayClient,
      plazaUrl,
      plazaAuthToken,
      plazaRoomId,
      triageNodeId: relayClient.id,
      originalMessage: message,
      action,
      responsibleNode,
      intendedTarget,
      dmMessageId: dmRes?.message?.id || null,
      intent: decision.intent,
      reason: decision.reason,
      engine: decision.engine,
      trajectory: decision.trajectory,
      fetchImpl,
      clock,
    })

    stats.processed += 1

    return {
      action,
      messageId: message.id,
      responsibleNode,
      intendedTarget,
      dmMessage: dmRes?.message || null,
      decision,
      receipt: receiptResult.receipt,
      relayReceipt: receiptResult.relayReceipt,
      plazaReceipt: receiptResult.plazaReceipt,
    }
  }

  async function pollOnce() {
    const feed = await relayClient.call({
      op: 'feed',
      channel,
      after: lastSeq,
      limit: 50,
    })
    const messages = Array.isArray(feed?.messages) ? feed.messages : []
    const results = []
    for (const msg of messages) {
      if (typeof msg.seq === 'number' && msg.seq > lastSeq) {
        lastSeq = msg.seq
      }
      if (msg.mode !== 'public') continue
      try {
        const res = await triageMessage(msg)
        results.push(res)
      } catch (err) {
        stats.errors += 1
        results.push({ action: 'error', messageId: msg.id, error: err?.message || String(err) })
      }
    }
    return results
  }

  return {
    id: relayClient.id,
    runtime: FREEHAND_RUNTIME,
    registerTriageNode,
    triageMessage,
    pollOnce,
    getStats: () => ({ ...stats, lastSeq, processedCount: processedIds.size }),
  }
}
