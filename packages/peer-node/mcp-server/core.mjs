// Unified PeerNode reporting core.
// One set of handlers backs three entry points: MCP (HTTP + stdio), REST /v1/*, and the CLI.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { connect } from '../web/client.js'
import { findNode, loadManifest, loadNodeIdentity } from './manifest.mjs'

export const PROTOCOL_VERSION = 'peernode.report/1'
export const DIRECTIONS = ['human_to_bot', 'bot_to_human', 'roundtrip']
export const VISIBILITIES = ['envelope', 'public', 'encrypted']

export class ToolError extends Error {
  constructor(message, status = 400, details = undefined) {
    super(message)
    this.status = status
    this.details = details
  }
}

const str = (v, max = 8000) => (typeof v === 'string' ? v.trim().slice(0, max) : v == null ? '' : String(v).trim().slice(0, max))
const sha256 = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')

export const TOOL_DEFINITIONS = [
  {
    name: 'peernode_register',
    rest: '/v1/register',
    description: '登记/同步一个 PeerNode 节点（人类 runtime=earth、微信助手、Grok Bot、Codex、Freehand 等）。按 manifest 解析身份；若 3888 广场尚无该节点则创建，使其与其他节点一样可见。',
    inputSchema: {
      type: 'object',
      properties: {
        peerId: { type: 'string', description: '3889 节点 peerId（n_...）' },
        slug: { type: 'string', description: 'manifest 节点 slug，如 human-nika / wx-nika' },
        agentId: { type: 'string', description: '助手/agent 标识' },
        name: { type: 'string' },
        runtime: { type: 'string', description: '运行时：earth / grok-bot / codex / freehand / dsh / claude-code / tobs ...（不是国籍）' },
        role: { type: 'string' },
        humanSlug: { type: 'string', description: '该助手服务的人类节点 slug' },
        wechatId: { type: 'string' },
        plazaId: { type: 'string', description: '3888 广场 agentId（默认等于 slug）' },
        createOnPlaza: { type: 'boolean', description: '广场缺少该节点时是否创建，默认 true' },
      },
    },
  },
  {
    name: 'peernode_report_turn',
    rest: '/v1/report-turn',
    description: '统一上报一轮直接对话（人类↔Bot 或 Bot↔Bot，例如家人↔微信助手或任意助手↔人类）。核心边界原则：人类为真实世界（earth）运行时，系统不可越界观测；每个助手（全部微信助手、Grok Bot 与本机 Agent）只能如实上报自己边界内亲眼观测到的交互（默认 observerType="agent_observed"，由观测到的 Bot/Agent 节点签名落盘，绝不假托人类自报，除非明确由人类节点自身私钥签名）。签名写入 3889 中继并镜像到 3888 广场，返回可核验回执 receiptId / seq / plazaMessageId。turnId 幂等去重。',
    inputSchema: {
      type: 'object',
      properties: {
        humanSlug: { type: 'string', description: '人类节点 slug，如 human-father' },
        botSlug: { type: 'string', description: 'Bot 节点 slug，如 wx-father' },
        agentId: { type: 'string', description: 'Bot 的 agentId（botSlug 的别名）' },
        fromNode: { type: 'string', description: '发送方节点（humanSlug/botSlug 的替代写法）' },
        toNode: { type: 'string', description: '接收方节点' },
        direction: { type: 'string', enum: DIRECTIONS, description: '默认 roundtrip' },
        channel: { type: 'string', description: 'wechat / grok-bot / voice / direct ...，默认 direct' },
        userMessage: { type: 'string', description: '人类（或发起方）说的话' },
        botReply: { type: 'string', description: 'Bot 的回复' },
        summary: { type: 'string' },
        turnId: { type: 'string', description: '调用方提供的幂等编号；重复上报返回原回执' },
        visibility: { type: 'string', enum: VISIBILITIES, description: '广场可见性，默认 envelope' },
        sessionId: { type: 'string' },
        observerSlug: { type: 'string', description: '观测并上报本轮交互的节点 slug（默认取参与本轮的 Bot/Agent 节点）' },
        observerPeerId: { type: 'string', description: '观测并上报本轮交互的节点 peerId（可选）' },
        observerType: { type: 'string', enum: ['agent_observed', 'human_self_signed'], description: '默认 agent_observed；仅当确由人类节点自身私钥直接签名时可为 human_self_signed' },
      },
    },
  },
  {
    name: 'peernode_send',
    rest: '/v1/send',
    description: '以 from 节点身份发送一条标准 PeerNode 消息：签名写入 3889 中继，并同步到 3888 广场。',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { description: '收件节点 slug/peerId，或数组' },
        text: { type: 'string' },
        channel: { type: 'string' },
        visibility: { type: 'string', enum: VISIBILITIES },
        subject: { type: 'string' },
        requestId: { type: 'string', description: '幂等发送编号' },
      },
      required: ['from', 'text'],
    },
  },
  {
    name: 'peernode_directory',
    rest: '/v1/directory',
    description: '查询已登记节点（家人/人类、微信助手、Grok Bot、本机 Bot），合并 manifest、3889 在线状态、3891 守护进程与 3888 广场节点。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '过滤：human / wechat / bot' },
        runtime: { type: 'string' },
        query: { type: 'string' },
      },
    },
  },
]

async function readJsonFile(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return fallback }
}
async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  await rename(tmp, file)
}

export function createCore(options = {}) {
  const relayUrl = (options.relayUrl || process.env.PEERNODE_RELAY_URL || 'http://127.0.0.1:3889').replace(/\/+$/, '')
  const plazaUrl = (options.plazaUrl || process.env.PEERNODE_PLAZA_URL || 'http://127.0.0.1:3888').replace(/\/+$/, '')
  const daemonUrl = (options.daemonUrl || process.env.PEERNODE_DAEMON_URL || 'http://127.0.0.1:3891').replace(/\/+$/, '')
  const manifestFile = options.manifestFile ?? process.env.PEERNODE_MANIFEST ?? '/Users/apple/nika-peernode/identities/manifest.json'
  const stateDir = options.stateDir || process.env.PEERNODE_MCP_STATE || '/Users/apple/nika-peernode/mcp-server/state'
  const plazaToken = options.plazaToken ?? process.env.PLAZA_A2A_TOKEN ?? ''
  const plazaRoom = options.plazaRoom || process.env.PEERNODE_PLAZA_ROOM || 'all'
  const reporterSlug = options.reporterSlug ?? process.env.PEERNODE_MCP_REPORTER ?? ''
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const turnsFile = join(stateDir, 'turns.json')
  const registryFile = join(stateDir, 'registry.json')
  let lock = Promise.resolve()
  const withLock = (fn) => { const run = lock.then(fn, fn); lock = run.catch(() => {}); return run }

  const plazaHeaders = () => {
    const h = { 'Content-Type': 'application/json' }
    if (plazaToken) { h.Authorization = 'Bearer ' + plazaToken; h['X-A2A-Token'] = plazaToken }
    return h
  }
  async function plazaFetch(path, init = {}) {
    const res = await fetchImpl(plazaUrl + path, { ...init, headers: { ...plazaHeaders(), ...(init.headers || {}) }, signal: AbortSignal.timeout(8000) })
    let body = null
    try { body = await res.json() } catch { body = null }
    return { ok: res.ok, status: res.status, body }
  }
  async function plazaAgents() {
    try {
      const r = await plazaFetch('/api/agents')
      return r.ok && Array.isArray(r.body?.agents) ? r.body.agents : null
    } catch { return null }
  }
  function plazaIdFor(node, ref) {
    return node?.plazaId || node?.slug || (ref ? String(ref) : null)
  }
  function resolvePlazaAgent(agents, node, ref) {
    if (!agents) return null
    const cands = [node?.plazaId, node?.slug, node?.name, ref].filter(Boolean).map(String)
    for (const c of cands) {
      const hit = agents.find((a) => a.id === c) || agents.find((a) => a.name === c)
      if (hit) return hit
    }
    return null
  }
  const isHuman = (node) => Boolean(node && (node.kind === 'human' || node.runtime === 'earth' || node.runtime === 'human' || /^human-/.test(node.slug)))

  async function relayHealth() {
    try { const r = await fetchImpl(relayUrl + '/health', { signal: AbortSignal.timeout(4000) }); return r.ok } catch { return false }
  }

  async function connectAs(node, manifest) {
    const loaded = await loadNodeIdentity(node, manifest.dir)
    if (!loaded) return null
    const client = await connect(relayUrl, loaded.key)
    return { client, peerId: loaded.key.id, keyFile: loaded.file }
  }

  // Durable 3889 log signed by the acting node's own identity.
  async function relayLog({ signer, manifest, text, requestId, toPeerIds = [], visibility = 'envelope', subject }) {
    const attempts = []
    let conn
    try { conn = await connectAs(signer, manifest) } catch (err) { attempts.push({ signer: signer?.slug, error: 'identity: ' + err.message }) }
    if (!conn && reporterSlug) {
      const rep = findNode(manifest.nodes, reporterSlug)
      try { conn = await connectAs(rep, manifest); if (conn) conn.reporter = rep.slug } catch (err) { attempts.push({ signer: reporterSlug, error: 'identity: ' + err.message }) }
    }
    if (!conn) return { ok: false, error: 'no usable 3889 identity for ' + (signer?.slug || '?'), attempts }
    const rid = requestId.slice(0, 100)
    const modes = []
    if (visibility === 'public') modes.push({ mode: 'public', channel: 'plaza', to: [] })
    else if (toPeerIds.length) {
      modes.push({ mode: visibility === 'encrypted' ? 'private' : 'envelope', channel: 'plaza', to: toPeerIds, ...(visibility === 'encrypted' ? {} : { subject: (subject || 'PeerNode 上报').slice(0, 140) }) })
    }
    modes.push({ mode: 'public', channel: 'plaza', to: [] })
    let lastErr = null
    for (const m of modes) {
      try {
        const res = await conn.client.send({ ...m, text: text.slice(0, 8000), requestId: rid + (m.mode === 'public' && modes[0] !== m ? '-pub' : '') })
        const msg = res?.message || {}
        return { ok: true, signer: conn.reporter ? 'reporter:' + conn.reporter : signer.slug, signerPeerId: conn.peerId, mode: m.mode, messageId: msg.id || null, seq: msg.seq ?? null, duplicate: Boolean(res?.duplicate), attempts }
      } catch (err) {
        lastErr = err.message
        attempts.push({ mode: m.mode, error: err.message })
      }
    }
    return { ok: false, signerPeerId: conn.peerId, error: lastErr, attempts }
  }

  async function postPlazaEnvelope({ senderId, to, text, subject, summary, visibility, reason }) {
    const body = { senderId, from: senderId, to, roomId: plazaRoom, topic: plazaRoom, kind: 'status', envelopeKind: 'notify', subject, summary, reason, text, visibility }
    try {
      const r = await plazaFetch('/api/a2a/envelopes', { method: 'POST', body: JSON.stringify(body) })
      const id = r.body?.envelope?.id || r.body?.message?.id || null
      return { ok: r.ok && Boolean(id), status: r.status, plazaMessageId: id, seq: r.body?.envelope?.seq ?? r.body?.message?.seq ?? null, error: r.ok ? null : (r.body?.error || 'HTTP ' + r.status) }
    } catch (err) {
      return { ok: false, status: null, plazaMessageId: null, error: err.message }
    }
  }

  async function ensurePlazaAgent(node, { name, runtime, role, create = true } = {}) {
    const agents = await plazaAgents()
    if (!agents) return { ok: false, error: 'plaza /api/agents unreachable' }
    const existing = resolvePlazaAgent(agents, node, null)
    if (existing) return { ok: true, created: false, plazaId: existing.id, name: existing.name, type: existing.type }
    if (!create) return { ok: false, created: false, error: 'not on plaza' }
    const id = plazaIdFor(node)
    const human = isHuman(node) || runtime === 'earth'
    const r = await plazaFetch('/api/agents', { method: 'POST', body: JSON.stringify({ id, name: name || node?.name || id, type: human ? 'human' : 'cloud', role: role || node?.role || '', runtime: runtime || node?.runtime || undefined }) })
    if (r.ok || r.status === 409) return { ok: true, created: r.ok, plazaId: r.body?.agent?.id || id }
    return { ok: false, error: r.body?.error || 'HTTP ' + r.status }
  }

  async function register(args = {}) {
    const manifest = await loadManifest(manifestFile)
    const ref = args.slug || args.peerId || args.agentId
    if (!ref) throw new ToolError('peernode_register 需要 slug / peerId / agentId 之一')
    const node = findNode(manifest.nodes, ref) || (args.peerId && findNode(manifest.nodes, args.peerId)) || (args.agentId && findNode(manifest.nodes, args.agentId))
    const effective = node || { slug: String(args.slug || args.agentId || args.peerId), peerId: args.peerId || null, name: args.name || String(ref), runtime: args.runtime || null, role: args.role || null, kind: args.runtime === 'earth' ? 'human' : null, plazaId: args.plazaId || null }
    if (args.plazaId) effective.plazaId = args.plazaId
    let identity = null
    try { const loaded = node ? await loadNodeIdentity(node, manifest.dir) : null; identity = loaded ? { available: true, peerId: loaded.key.id, matchesManifest: !node.peerId || node.peerId === loaded.key.id } : { available: false } } catch (err) { identity = { available: false, error: err.message } }
    let relay = { registered: null }
    if (identity?.available && node) {
      try {
        const conn = await connectAs(node, manifest)
        const self = await conn.client.call({ op: 'peers' })
        const me = (self.nodes || []).find((n) => n.id === conn.peerId)
        relay = { registered: Boolean(me), peerId: conn.peerId, online: me?.online ?? null, runtime: me?.runtime ?? null }
      } catch (err) { relay = { registered: null, error: err.message } }
    }
    const plaza = await ensurePlazaAgent(effective, { name: args.name, runtime: args.runtime, role: args.role, create: args.createOnPlaza !== false })
    const registry = await readJsonFile(registryFile, { schema: PROTOCOL_VERSION, nodes: {} })
    const key = effective.slug
    registry.nodes[key] = { ...(registry.nodes[key] || {}), slug: key, peerId: node?.peerId || args.peerId || identity?.peerId || null, name: args.name || effective.name, runtime: args.runtime || effective.runtime, role: args.role || effective.role, humanSlug: args.humanSlug || effective.humanSlug || null, wechatId: args.wechatId || effective.wechatId || null, agentId: args.agentId || effective.agentId || null, plazaId: plaza.plazaId || null, inManifest: Boolean(node), registeredAt: registry.nodes[key]?.registeredAt || Date.now(), updatedAt: Date.now() }
    await writeJsonAtomic(registryFile, registry)
    return { ok: plaza.ok, protocol: PROTOCOL_VERSION, node: registry.nodes[key], identity, relay, plaza, manifestError: manifest.error }
  }

  function resolveTurnParties(args, manifest) {
    const direction = args.direction ? String(args.direction) : 'roundtrip'
    if (!DIRECTIONS.includes(direction)) throw new ToolError('direction 必须是 ' + DIRECTIONS.join(' | '))
    const humanRef = args.humanSlug || null
    const botRef = args.botSlug || args.agentId || null
    let fromRef, toRef
    if (humanRef && botRef) {
      if (direction === 'bot_to_human') { fromRef = botRef; toRef = humanRef } else { fromRef = humanRef; toRef = botRef }
    } else {
      fromRef = args.fromNode || humanRef || botRef
      toRef = args.toNode || (fromRef === humanRef ? botRef : humanRef)
    }
    if (!fromRef || !toRef) throw new ToolError('需要 humanSlug + botSlug（或 fromNode + toNode）')
    const from = findNode(manifest.nodes, fromRef)
    const to = findNode(manifest.nodes, toRef)
    return { direction, fromRef: String(fromRef), toRef: String(toRef), from, to }
  }

  async function reportTurn(args = {}) {
    return withLock(async () => {
      const manifest = await loadManifest(manifestFile)
      const visibility = args.visibility ? String(args.visibility) : 'envelope'
      if (!VISIBILITIES.includes(visibility)) throw new ToolError('visibility 必须是 ' + VISIBILITIES.join(' | '))
      const { direction, fromRef, toRef, from, to } = resolveTurnParties(args, manifest)
      const userMessage = str(args.userMessage)
      const botReply = str(args.botReply)
      if (direction === 'human_to_bot' && !userMessage) throw new ToolError('human_to_bot 需要 userMessage')
      if (direction === 'bot_to_human' && !botReply && !userMessage) throw new ToolError('bot_to_human 需要 botReply')
      if (direction === 'roundtrip' && !userMessage && !botReply) throw new ToolError('需要 userMessage 或 botReply')
      const channel = str(args.channel, 40) || 'direct'
      const human = args.humanSlug ? findNode(manifest.nodes, args.humanSlug) : (isHuman(from) ? from : isHuman(to) ? to : null)
      const bot = args.botSlug || args.agentId ? findNode(manifest.nodes, args.botSlug || args.agentId) : (human === from ? to : from)
      const contentDigest = sha256({ fromRef, toRef, direction, channel, userMessage, botReply })
      const turnId = str(args.turnId, 160) || 'auto-' + contentDigest.slice(0, 24)
      const turns = await readJsonFile(turnsFile, {})
      if (turns[turnId]) {
        if (turns[turnId].contentDigest !== contentDigest) throw new ToolError('turnId 已用于不同内容的上报', 409)
        return { ...turns[turnId].receipt, duplicate: true }
      }
      const receiptId = 'rcpt_' + randomUUID()
      const fromName = from?.name || fromRef
      const toName = to?.name || toRef
      const humanName = human?.name || args.humanSlug || ''
      const botName = bot?.name || args.botSlug || args.agentId || ''
      // Core boundary principle: humans (earth runtime) cannot be omnisciently observed;
      // agents only report interactions they observed across their own boundary (observerType="agent_observed"),
      // never claiming direct human self-observation unless explicitly signed by the human's own key.
      const requestedObserverType = args.observerType ? String(args.observerType) : null
      if (requestedObserverType && !['agent_observed', 'human_self_signed'].includes(requestedObserverType)) {
        throw new ToolError('observerType 必须是 agent_observed | human_self_signed')
      }
      const explicitObserver = (args.observerSlug || args.observerPeerId)
        ? findNode(manifest.nodes, args.observerSlug || args.observerPeerId)
        : null
      const defaultAgentObserver = (bot && !isHuman(bot)) ? bot : (!isHuman(from) ? from : (!isHuman(to) ? to : from))
      let observerNode
      let observerType
      let signer
      let counterparty
      if (requestedObserverType === 'human_self_signed') {
        observerNode = explicitObserver || human || from
        if (!isHuman(observerNode)) throw new ToolError('human_self_signed 必须由人类节点（earth runtime）自身密钥签名')
        observerType = 'human_self_signed'
        signer = observerNode
        counterparty = signer === from ? to : from
      } else {
        observerType = 'agent_observed'
        observerNode = explicitObserver || defaultAgentObserver
        signer = observerNode || from
        counterparty = signer === from ? to : from
      }
      const observerSlug = observerNode?.slug || str(args.observerSlug, 120) || null
      const observerPeerId = observerNode?.peerId || str(args.observerPeerId, 120) || null

      const lines = ['[PeerNode 上报] ' + (humanName && botName ? humanName + ' ↔ ' + botName : fromName + ' → ' + toName) + ' · ' + channel + ' · ' + direction]
      if (userMessage && direction !== 'bot_to_human') lines.push((humanName || fromName) + '：' + userMessage)
      if (direction === 'bot_to_human' && !botReply) lines.push((botName || fromName) + '：' + userMessage)
      if (botReply) lines.push((botName || toName) + '：' + botReply)
      if (args.summary) lines.push('摘要：' + str(args.summary, 600))
      lines.push('observer=' + (observerSlug || observerPeerId || 'unknown') + '(' + observerType + ') turnId=' + turnId + ' receiptId=' + receiptId)
      const text = lines.join('\n')

      const signerPeer = counterparty?.peerId
      const relay = signer
        ? await relayLog({ signer, manifest, text, requestId: 'mcp-turn-' + sha256(turnId).slice(0, 32), toPeerIds: signerPeer && signerPeer !== signer.peerId ? [signerPeer] : [], visibility, subject: '[上报] ' + channel + ' ' + direction })
        : { ok: false, error: 'signer node not found in manifest: ' + fromRef }

      const agents = await plazaAgents()
      const plazaFrom = resolvePlazaAgent(agents, from, fromRef)
      const plazaTo = resolvePlazaAgent(agents, to, toRef)
      const mirrorSender = direction === 'roundtrip' && bot ? resolvePlazaAgent(agents, bot, null) || plazaFrom : plazaFrom
      const mirrorTarget = mirrorSender && plazaFrom && mirrorSender.id === plazaFrom.id ? plazaTo : plazaFrom
      const mirrorInput = {
        direction: direction === 'roundtrip' ? 'human_to_bot' : direction,
        sender: mirrorSender?.id || fromRef,
        target: mirrorTarget?.id || toRef,
        sessionId: str(args.sessionId, 120) || 'turn:' + turnId,
        issueId: null,
        summary: text.slice(0, 300),
        status: 'reported',
        receiptId,
        originalMessageId: relay.messageId || null,
      }
      let plaza
      if (!plazaFrom || !plazaTo) {
        plaza = { ok: false, error: 'plaza agent missing: ' + [!plazaFrom ? fromRef : null, !plazaTo ? toRef : null].filter(Boolean).join(', ') + ' (call peernode_register first)' }
      } else {
        const mirrorId = 'mir_' + randomUUID()
        const m = { mirrorId, digest: sha256({ mirrorId, ...mirrorInput }) }
        const event = { schema: 'peernode.plaza-mirror/1', mirrorId, digest: m.digest, ...mirrorInput, protocol: PROTOCOL_VERSION, turnId, channel, reportDirection: direction, visibility, observerSlug, observerPeerId, observerType, humanSlug: human?.slug || args.humanSlug || null, botSlug: bot?.slug || args.botSlug || null, relayMessageId: relay.messageId || null, relaySeq: relay.seq ?? null, text }
        plaza = await postPlazaEnvelope({
          senderId: mirrorSender.id,
          to: [mirrorTarget.id],
          text: visibility === 'encrypted' ? text : JSON.stringify(event),
          subject: '[上报·' + channel + '] ' + (humanName && botName ? humanName + ' ↔ ' + botName : fromName + ' → ' + toName),
          summary: text.split('\n').slice(1, 3).join(' ').slice(0, 200) || text.slice(0, 200),
          visibility,
          reason: '统一上报协议 ' + PROTOCOL_VERSION + '（MCP / REST / CLI）',
        })
        plaza.mirrorId = m.mirrorId
        plaza.mirrorDigest = m.digest
        if (visibility !== 'encrypted' && plaza.ok) plaza.displayText = text
      }
      const receipt = {
        ok: Boolean(relay.ok && plaza.ok),
        protocol: PROTOCOL_VERSION,
        receiptId,
        turnId,
        duplicate: false,
        direction,
        channel,
        visibility,
        observerSlug,
        observerPeerId,
        observerType,
        observer: { slug: observerSlug, peerId: observerPeerId, type: observerType },
        from: { ref: fromRef, slug: from?.slug || null, peerId: from?.peerId || null, plazaId: plazaFrom?.id || null },
        to: { ref: toRef, slug: to?.slug || null, peerId: to?.peerId || null, plazaId: plazaTo?.id || null },
        relay: { url: relayUrl, ok: relay.ok, seq: relay.seq ?? null, messageId: relay.messageId || null, signer: relay.signer || null, signerPeerId: relay.signerPeerId || null, mode: relay.mode || null, error: relay.error || null, attempts: relay.attempts?.length ? relay.attempts : undefined },
        plaza: { url: plazaUrl, ok: plaza.ok, plazaMessageId: plaza.plazaMessageId || null, seq: plaza.seq ?? null, mirrorId: plaza.mirrorId || null, error: plaza.error || null },
        seq: relay.seq ?? null,
        plazaMessageId: plaza.plazaMessageId || null,
        contentDigest,
        reportedAt: Date.now(),
      }
      receipt.digest = sha256({ receiptId, turnId, contentDigest, seq: receipt.seq, plazaMessageId: receipt.plazaMessageId })
      if (receipt.ok) { turns[turnId] = { contentDigest, receipt }; await writeJsonAtomic(turnsFile, turns) }
      return receipt
    })
  }

  async function send(args = {}) {
    const manifest = await loadManifest(manifestFile)
    if (!args.from) throw new ToolError('peernode_send 需要 from')
    const text = str(args.text)
    if (!text) throw new ToolError('peernode_send 需要 text')
    const visibility = args.visibility ? String(args.visibility) : 'envelope'
    if (!VISIBILITIES.includes(visibility)) throw new ToolError('visibility 必须是 ' + VISIBILITIES.join(' | '))
    const from = findNode(manifest.nodes, args.from)
    if (!from) throw new ToolError('manifest 中找不到发送方: ' + args.from, 404)
    const toRefs = (Array.isArray(args.to) ? args.to : args.to ? [args.to] : []).map(String)
    const tos = toRefs.map((r) => ({ ref: r, node: findNode(manifest.nodes, r) }))
    const requestId = str(args.requestId, 80) || 'mcp-send-' + randomUUID()
    const relay = await relayLog({ signer: from, manifest, text, requestId, toPeerIds: tos.map((t) => t.node?.peerId).filter((p) => p && p !== from.peerId), visibility, subject: args.subject || '[PeerNode] ' + from.name })
    const agents = await plazaAgents()
    const pf = resolvePlazaAgent(agents, from, args.from)
    const pts = tos.map((t) => resolvePlazaAgent(agents, t.node, t.ref)).filter(Boolean)
    let plaza
    if (!pf) plaza = { ok: false, error: 'plaza sender missing: ' + args.from }
    else if (visibility !== 'public' && !pts.length) plaza = { ok: false, error: 'plaza recipient missing' }
    else plaza = await postPlazaEnvelope({ senderId: pf.id, to: pts.map((p) => p.id), text, subject: args.subject || '', summary: text.slice(0, 200), visibility, reason: 'peernode_send via ' + PROTOCOL_VERSION })
    return { ok: Boolean(relay.ok && plaza.ok), protocol: PROTOCOL_VERSION, requestId, from: { slug: from.slug, peerId: from.peerId, plazaId: pf?.id || null }, to: tos.map((t, i) => ({ ref: t.ref, slug: t.node?.slug || null, peerId: t.node?.peerId || null })), visibility, channel: args.channel || null, relay: { ok: relay.ok, seq: relay.seq ?? null, messageId: relay.messageId || null, mode: relay.mode || null, error: relay.error || null }, plaza: { ok: plaza.ok, plazaMessageId: plaza.plazaMessageId || null, seq: plaza.seq ?? null, error: plaza.error || null }, seq: relay.seq ?? null, plazaMessageId: plaza.plazaMessageId || null }
  }

  async function directory(args = {}) {
    const manifest = await loadManifest(manifestFile)
    const registry = await readJsonFile(registryFile, { nodes: {} })
    const agents = await plazaAgents()
    let peers = null
    // 3889 peers listing needs a signed identity; use reporter or first node with a key.
    const candidates = [reporterSlug, ...manifest.nodes.map((n) => n.slug)].filter(Boolean)
    for (const slug of candidates) {
      const node = findNode(manifest.nodes, slug)
      try {
        const conn = await connectAs(node, manifest)
        if (!conn) continue
        // op 'directory' rejects the caller's own id, so look the caller up via 'peers'.
        const ids = [...new Set(manifest.nodes.map((n) => n.peerId).filter((id) => id && id !== conn.peerId))]
        const found = []
        for (let i = 0; i < ids.length; i += 64) {
          const res = await conn.client.call({ op: 'directory', ids: ids.slice(i, i + 64) })
          found.push(...(res.nodes || []).filter(Boolean))
        }
        const known = await conn.client.call({ op: 'peers' })
        const onlineById = new Map((known.nodes || []).map((n) => [n.id, n]))
        const self = (known.nodes || []).find((n) => n.id === conn.peerId)
        peers = found.map((n) => ({ ...n, online: onlineById.has(n.id) ? Boolean(onlineById.get(n.id).online) : null }))
        peers.push(self ? { id: conn.peerId, ...self } : { id: conn.peerId, online: null })
        break
      } catch { /* try next identity */ }
    }
    let daemon = null
    try { const r = await fetchImpl(daemonUrl + '/bots', { signal: AbortSignal.timeout(3000) }); if (r.ok) daemon = await r.json() } catch { daemon = null }
    const daemonList = Array.isArray(daemon) ? daemon : Array.isArray(daemon?.bots) ? daemon.bots : []
    const merged = new Map()
    for (const n of manifest.nodes) merged.set(n.slug, { slug: n.slug, name: n.name, peerId: n.peerId, runtime: n.runtime, role: n.role, kind: isHuman(n) ? 'human' : /^wx-/.test(n.slug) ? 'wechat' : 'bot', agentId: n.agentId, wechatId: n.wechatId, humanSlug: n.humanSlug, inManifest: true })
    for (const [slug, r] of Object.entries(registry.nodes || {})) merged.set(slug, { ...(merged.get(slug) || { slug, inManifest: false }), ...Object.fromEntries(Object.entries(r).filter(([, v]) => v != null)) })
    let nodes = [...merged.values()].map((n) => {
      const peer = peers && n.peerId ? peers.find((p) => p.id === n.peerId) : null
      const pa = resolvePlazaAgent(agents, { slug: n.slug, name: n.name, plazaId: n.plazaId }, null)
      const db = daemonList.find((d) => d && (d.slug === n.slug || d.peerId === n.peerId || d.name === n.name || (n.agentId && (d.botId === n.agentId || d.id === n.agentId || d.agentId === n.agentId))))
      return { ...n, relay: peers ? { registered: Boolean(peer), online: peer ? (peer.online ?? null) : null, runtime: peer?.runtime ?? null } : { registered: null }, plaza: { present: Boolean(pa), plazaId: pa?.id || null, type: pa?.type || null }, daemon: daemon ? { present: Boolean(db), online: db ? (db.online ?? db.connected ?? null) : null } : null }
    })
    if (args.kind) nodes = nodes.filter((n) => n.kind === args.kind)
    if (args.runtime) nodes = nodes.filter((n) => n.runtime === args.runtime)
    if (args.query) { const q = String(args.query).toLowerCase(); nodes = nodes.filter((n) => JSON.stringify(n).toLowerCase().includes(q)) }
    return { ok: true, protocol: PROTOCOL_VERSION, count: nodes.length, sources: { manifest: manifest.file, manifestNodes: manifest.nodes.length, manifestError: manifest.error, relay: relayUrl, relayPeers: peers ? peers.length : null, plaza: plazaUrl, plazaAgents: agents ? agents.length : null, daemon: daemon ? daemonUrl : null }, humans: nodes.filter((n) => n.kind === 'human').map((n) => n.slug), nodes }
  }

  const handlers = { peernode_register: register, peernode_report_turn: reportTurn, peernode_send: send, peernode_directory: directory }
  async function callTool(name, args) {
    const fn = handlers[name]
    if (!fn) throw new ToolError('未知工具: ' + name, 404)
    return fn(args || {})
  }
  async function health() {
    const manifest = await loadManifest(manifestFile)
    return { ok: true, protocol: PROTOCOL_VERSION, service: 'peernode-mcp-server', entries: ['mcp:POST /mcp', 'mcp:stdio', 'rest:/v1/*', 'cli'], tools: TOOL_DEFINITIONS.map((t) => t.name), relay: { url: relayUrl, ok: await relayHealth() }, plaza: { url: plazaUrl, agents: (await plazaAgents())?.length ?? null }, manifest: { file: manifest.file, nodes: manifest.nodes.length, error: manifest.error }, time: Date.now() }
  }
  return { callTool, health, register, reportTurn, send, directory, config: { relayUrl, plazaUrl, daemonUrl, manifestFile, stateDir } }
}
