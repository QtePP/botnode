import { rankExperts } from '../../web/route.js'
import { emitReceipt, isLoopOrReceiptMessage } from './index.mjs'

function normalizeText(s) {
  return String(s || '').toLowerCase()
}

export function matchResponsibleBot(nodes, { query, excludeIds = [] }) {
  const excluded = new Set(excludeIds)
  const candidates = nodes.filter(n => !excluded.has(n.id) && n.kind === 'bot')
  const q = normalizeText(query)

  const byNodeId = new Map(candidates.map(n => [n.id, n]))
  const rankedAll = rankExperts(candidates, { from: null, query, limit: 16, includeOffline: true })
  const byId = new Map()
  for (const r of rankedAll) {
    const nid = r.node?.id || r.id
    const node = r.node || byNodeId.get(nid)
    if (node) byId.set(nid, { node, score: r.score, reasons: [...(r.reasons || [])] })
  }

  for (const node of candidates) {
    const office = normalizeText(node.office)
    if (office && q.includes(office)) {
      const existing = byId.get(node.id)
      if (existing) {
        existing.score += 50
        existing.reasons.unshift(`官职匹配(${node.office})`)
      } else {
        byId.set(node.id, {
          node,
          score: 50 + (node.online ? 10 : 0),
          reasons: [`官职匹配(${node.office})`, ...(node.online ? ['在线'] : [])],
        })
      }
    }
  }

  const scored = [...byId.values()].sort((a, b) => (b.score - a.score) || (Number(b.node.online) - Number(a.node.online)))
  if (!scored.length) return { action: 'fallback_unmatched', target: null, reasons: ['无匹配责任节点'] }

  const bestOnline = scored.find(s => s.node.online)
  if (bestOnline) {
    return { action: 'dispatch', target: bestOnline.node, score: bestOnline.score, reasons: bestOnline.reasons }
  }
  return {
    action: 'fallback_offline',
    target: scored[0].node,
    score: scored[0].score,
    reasons: [...scored[0].reasons, '匹配节点当前离线'],
  }
}

export function createPlazaTriage({ client, fallbackPeerId, channel = 'plaza', processedIds = new Set(), bridge = null }) {
  if (!client) throw new Error('createPlazaTriage requires a connected PeerNode client')
  if (!fallbackPeerId) throw new Error('createPlazaTriage requires fallbackPeerId for zero-black-hole guarantee')

  const met = new Set()
  async function ensureMet(peerId) {
    if (!peerId || peerId === client.id || met.has(peerId)) return
    try { await client.call({ op: 'meet', target: peerId }) } catch {}
    met.add(peerId)
  }

  async function handlePublicMessage(message) {
    if (!message || !message.id) return { action: 'skipped_invalid' }
    if (processedIds.has(message.id)) return { action: 'skipped_duplicate', originalMessageId: message.id }
    if (message.parentId) return { action: 'skipped_loop', reason: 'thread_reply', originalMessageId: message.id }
    if (isLoopOrReceiptMessage(message, client.id)) {
      return { action: 'skipped_loop', reason: 'receipt_or_self', originalMessageId: message.id }
    }
    if (message.mode !== 'public' || message.channel !== channel) {
      return { action: 'skipped_non_plaza', originalMessageId: message.id }
    }

    const query = `${message.subject || ''} ${message.text || ''}`.trim()
    const { nodes = [] } = await client.call({ op: 'state', limit: 1 })
    const decision = matchResponsibleBot(nodes, {
      query,
      excludeIds: [client.id, message.from, fallbackPeerId],
    })

    const issueId = `plaza-${message.seq ?? message.id.slice(0, 8)}`
    processedIds.add(message.id)

    if (decision.action === 'dispatch' && decision.target) {
      const targetId = decision.target.id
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
    }

    await ensureMet(fallbackPeerId)
    const fallbackReason = decision.action === 'fallback_offline' ? 'target_offline' : 'no_matching_bot'
    const fbPayload = {
      type: 'plaza_triage_fallback',
      issueId,
      reason: fallbackReason,
      intendedTarget: decision.target ? { id: decision.target.id, name: decision.target.name } : null,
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
    const receiptRes = await emitReceipt(client, message, {
      status: decision.action,
      summary: fallbackReason === 'target_offline'
        ? `匹配节点 ${decision.target.name} 当前离线，已转交兜底责任节点 ${fallbackPeerId}（issue:${issueId}）`
        : `未匹配到专职责任节点，已转交兜底责任节点 ${fallbackPeerId}（issue:${issueId}）`,
      artifacts: [`fallback-dm:${fb.message.id}`],
      sessionKey: `issue:${issueId}`,
    }, {
      to: message.from,
      responsibleNode: fallbackPeerId,
      requestId: `pee1-triage-receipt-${message.id}`,
      ack: false,
      bridge,
    })

    return {
      action: decision.action,
      issueId,
      fallbackPeerId,
      intendedTarget: decision.target?.id || null,
      forwardedMessage: fb.message,
      receipt: receiptRes.receipt,
      receiptMessage: receiptRes.message,
    }
  }

  async function processPlazaOnce({ limit = 20 } = {}) {
    const { messages = [] } = await client.call({ op: 'feed', channel, view: 'all', limit })
    const results = []
    for (const msg of [...messages].reverse()) {
      results.push(await handlePublicMessage(msg))
    }
    return results
  }

  return { handlePublicMessage, processPlazaOnce, processedIds }
}
