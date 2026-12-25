import { rankExperts } from '../../web/route.js'
import { emitReceipt, isLoopOrReceiptMessage, resolveSession, runTurn } from './index.mjs'

function normalizeText(s) {
  return String(s || '').toLowerCase()
}

export function matchResponsibleBot(nodes, { query, excludeIds = [] }) {
  const excluded = new Set(excludeIds)
  const candidates = nodes.filter(n => !excluded.has(n.id) && n.kind === 'bot')
  const nodeById = new Map(candidates.map(n => [n.id, n]))
  const q = normalizeText(query)

  const rankedAll = rankExperts(candidates, { from: null, query, limit: 16, includeOffline: true })
  const byId = new Map()
  for (const r of rankedAll) {
    const node = nodeById.get(r.id)
    if (!node) continue
    byId.set(r.id, { node, score: r.score, reasons: [...r.reasons] })
  }

  for (const node of candidates) {
    const office = normalizeText(node.office)
    const isEmergentExpert = Boolean(
      node.sessionExpert?.isExpert
      || node.sessionExpert?.expert?.isExpert
      || node.emergentExpert?.isExpert
      || node.expert?.isExpert
    )
    if (office && q.includes(office)) {
      const existing = byId.get(node.id)
      if (existing) {
        existing.score += 35
        existing.reasons.unshift(`官职权责匹配(${node.office})`)
      } else {
        byId.set(node.id, {
          node,
          score: 35 + (node.online ? 10 : (node.canWake ? 8 : 0)),
          reasons: [`官职权责匹配(${node.office})`, ...(node.online ? ['在线'] : (node.canWake ? ['可私信唤醒'] : ['离线']))],
        })
      }
    }
    if (isEmergentExpert && byId.has(node.id)) {
      const existing = byId.get(node.id)
      existing.score += 60
      existing.reasons.unshift('会话层涌现专家优先')
    }
  }

  const scored = [...byId.values()].sort((a, b) =>
    (b.score - a.score) ||
    (Number(Boolean(b.node.online || b.node.canWake)) - Number(Boolean(a.node.online || a.node.canWake))) ||
    (a.node.id < b.node.id ? -1 : 1)
  )
  if (!scored.length) return { action: 'fallback_unmatched', target: null, reasons: ['无匹配责任节点'] }

  const bestAvailable = scored.find(s => s.node.online || s.node.canWake)
  if (bestAvailable) {
    return { action: 'dispatch', target: bestAvailable.node, score: bestAvailable.score, reasons: bestAvailable.reasons }
  }
  return {
    action: 'fallback_offline',
    target: scored[0].node,
    score: scored[0].score,
    reasons: [...scored[0].reasons, '匹配节点当前离线'],
  }
}

export function createPlazaTriage({
  client,
  fallbackPeerId,
  channel = 'plaza',
  channels = null,
  processedIds = new Set(),
  bridge = null,
}) {
  if (!client) throw new Error('createPlazaTriage requires a connected PeerNode client')
  if (!fallbackPeerId) throw new Error('createPlazaTriage requires fallbackPeerId for zero-black-hole guarantee')

  const allowedChannels = channels ? new Set(channels) : new Set([channel])
  const met = new Set()

  async function ensureMet(peerId) {
    if (!peerId || peerId === client.id || met.has(peerId)) return
    try { await client.call({ op: 'meet', target: peerId }) } catch {}
    met.add(peerId)
  }

  async function dispatchFallback(message, issueId, reason, intendedTarget = null) {
    await ensureMet(fallbackPeerId)
    const action = reason === 'target_offline'
      ? 'fallback_offline'
      : reason === 'target_unreachable'
        ? 'fallback_unreachable'
        : 'fallback_unmatched'
    const fbPayload = {
      type: 'plaza_triage_fallback',
      issueId,
      reason,
      intendedTarget: intendedTarget ? { id: intendedTarget.id, name: intendedTarget.name } : null,
      originalMessageId: message.id,
      originalSeq: message.seq ?? null,
      originalSender: message.from,
      channel: message.channel,
      subject: message.subject || '',
      text: message.text || '',
    }
    const fb = await client.send({
      mode: 'private',
      channel: 'plaza',
      to: [fallbackPeerId],
      text: JSON.stringify(fbPayload),
      requestId: `pee1-triage-fallback-${message.id}`,
    })
    const summary = reason === 'target_offline'
      ? `匹配节点 ${intendedTarget?.name || intendedTarget?.id} 当前离线，已转交兜底责任节点 ${fallbackPeerId}（issue:${issueId}）`
      : reason === 'target_unreachable'
        ? `目标节点 ${intendedTarget?.name || intendedTarget?.id} 不可达，已转交兜底责任节点 ${fallbackPeerId}（issue:${issueId}）`
        : `未匹配到专职责任节点，已转交兜底责任节点 ${fallbackPeerId}（issue:${issueId}）`

    const receiptRes = await emitReceipt(client, message, {
      status: action,
      summary,
      artifacts: [`fallback-dm:${fb.message.id}`],
      sessionKey: `issue:${issueId}`,
    }, {
      to: message.from,
      channel: 'plaza',
      responsibleNode: fallbackPeerId,
      requestId: `pee1-triage-receipt-${message.id}`,
      ack: false,
      bridge,
    })

    return {
      action,
      issueId,
      fallbackPeerId,
      intendedTarget: intendedTarget?.id || null,
      forwardedMessage: fb.message,
      receipt: receiptRes.receipt,
      receiptMessage: receiptRes.message,
    }
  }

  async function handlePublicMessage(message, { acceptAnySubscribed = false } = {}) {
    if (!message || !message.id) return { action: 'skipped_invalid' }
    if (processedIds.has(message.id)) return { action: 'skipped_duplicate', originalMessageId: message.id }
    if (message.parentId) return { action: 'skipped_loop', reason: 'thread_reply', originalMessageId: message.id }
    if (isLoopOrReceiptMessage(message, client.id, { includeTriageForwards: true })) {
      return { action: 'skipped_loop', reason: 'receipt_or_self', originalMessageId: message.id }
    }
    if (message.mode !== 'public') {
      return { action: 'skipped_non_public', originalMessageId: message.id }
    }
    if (!acceptAnySubscribed && !allowedChannels.has(message.channel)) {
      return { action: 'skipped_non_plaza', originalMessageId: message.id }
    }

    const query = `${message.subject || ''} ${message.text || ''}`.trim()
    const { nodes = [] } = await client.call({ op: 'state', limit: 1 })
    const decision = matchResponsibleBot(nodes, {
      query,
      excludeIds: [client.id, message.from, fallbackPeerId],
    })

    const issuePrefix = message.channel === 'plaza' ? 'plaza' : `ch-${message.channel.slice(0, 8)}`
    const issueId = `${issuePrefix}-${message.seq ?? message.id.slice(0, 8)}`
    processedIds.add(message.id)

    if (decision.action === 'dispatch' && decision.target) {
      const targetId = decision.target.id
      try {
        await ensureMet(targetId)
        const fwdPayload = {
          type: 'plaza_triage_dispatch',
          issueId,
          originalMessageId: message.id,
          originalSeq: message.seq ?? null,
          originalSender: message.from,
          channel: message.channel,
          subject: message.subject || '',
          text: message.text || '',
          reasons: decision.reasons,
        }
        const fwd = await client.send({
          mode: 'private',
          channel: 'plaza',
          to: [targetId],
          text: JSON.stringify(fwdPayload),
          requestId: `pee1-triage-fwd-${message.id}`,
        })
        const receiptRes = await emitReceipt(client, message, {
          status: 'dispatched',
          summary: `已由大厅分拣节点派发给责任节点 ${decision.target.name} (${targetId})，工单 issue:${issueId}`,
          artifacts: [`dm:${fwd.message.id}`],
          sessionKey: `issue:${issueId}`,
        }, {
          to: message.from,
          channel: 'plaza',
          responsibleNode: targetId,
          requestId: `pee1-triage-receipt-${message.id}`,
          ack: false,
          bridge,
        })
        return {
          action: 'dispatched',
          issueId,
          targetPeerId: targetId,
          targetName: decision.target.name,
          forwardedMessage: fwd.message,
          receipt: receiptRes.receipt,
          receiptMessage: receiptRes.message,
        }
      } catch {
        return dispatchFallback(message, issueId, 'target_unreachable', decision.target)
      }
    }

    const fallbackReason = decision.action === 'fallback_offline' ? 'target_offline' : 'no_matching_bot'
    return dispatchFallback(message, issueId, fallbackReason, decision.target)
  }

  async function processPlazaOnce({ limit = 20, targetChannel = channel } = {}) {
    const { messages = [] } = await client.call({ op: 'feed', channel: targetChannel, view: 'all', limit })
    const results = []
    for (const msg of [...messages].reverse()) {
      results.push(await handlePublicMessage(msg, { acceptAnySubscribed: targetChannel !== channel }))
    }
    return results
  }

  async function processSubscribedChannelsOnce({ limit = 20 } = {}) {
    const { channels: visible = [] } = await client.call({ op: 'state', limit: 1 })
    const subscribed = visible.filter(c => c.subscribed && c.kind === 'channel')
    const results = []
    for (const ch of subscribed) {
      const { messages = [] } = await client.call({ op: 'feed', channel: ch.id, view: 'all', limit })
      for (const msg of [...messages].reverse()) {
        results.push(await handlePublicMessage(msg, { acceptAnySubscribed: true }))
      }
    }
    return results
  }

  return {
    handlePublicMessage,
    processPlazaOnce,
    processSubscribedChannelsOnce,
    processedIds,
  }
}

export async function handleDirectMessageOwner({
  client,
  envelope,
  store,
  executor,
  fallbackPeerId = null,
  bridge = null,
}) {
  if (!client || !envelope?.id) throw new Error('handleDirectMessageOwner requires client and envelope')
  if (isLoopOrReceiptMessage(envelope, client.id)) {
    return { status: 'skipped_loop', skipped: true }
  }
  const session = resolveSession(envelope, store)
  try {
    const outcome = await runTurn(session, envelope, { client, store, executor })
    if (outcome.skipped) return outcome
    const receiptRes = await emitReceipt(client, envelope, outcome, {
      responsibleNode: client.id,
      bridge,
    })
    return { status: outcome.status, session, outcome, ...receiptRes }
  } catch (err) {
    const targetOwner = fallbackPeerId && fallbackPeerId !== client.id ? fallbackPeerId : client.id
    if (fallbackPeerId && fallbackPeerId !== client.id) {
      try {
        await client.call({ op: 'meet', target: fallbackPeerId }).catch(() => {})
        await client.send({
          mode: 'private',
          channel: 'plaza',
          to: [fallbackPeerId],
          text: JSON.stringify({
            type: 'dm_owner_fallback',
            originalMessageId: envelope.id,
            originalSeq: envelope.seq ?? null,
            originalSender: envelope.from,
            error: String(err?.message || 'turn_failed'),
          }),
          requestId: `pee1-triage-fallback-${envelope.id}`,
        })
      } catch {}
    }
    const receiptRes = await emitReceipt(client, envelope, {
      status: 'fallback_failed',
      summary: `私信执行异常，已交由兜底责任节点 ${targetOwner} 承接：${String(err?.message || 'turn_failed')}`,
      artifacts: [],
      sessionKey: session.sessionKey,
    }, {
      responsibleNode: targetOwner,
      bridge,
    })
    return { status: 'fallback_failed', session, ...receiptRes }
  }
}
