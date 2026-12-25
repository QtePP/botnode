import { sessionKeyFor } from './canonical.mjs'
import { TERMINAL_RECEIPT_KINDS } from './ledger.mjs'

const RECEIPT_REQUEST_PREFIX = /^(receipt-|ack-|done-|bn32-result-)/

export function isReceiptEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return false
  if (envelope.isReceipt === true) return true
  if (envelope.type === 'receipt') return true
  if (TERMINAL_RECEIPT_KINDS.includes(envelope.kind)) return true
  if (typeof envelope.requestId === 'string' && RECEIPT_REQUEST_PREFIX.test(envelope.requestId)) return true
  if (typeof envelope.receiptOf === 'string' && envelope.receiptOf.length > 0) return true
  return false
}

export function createReceiptDeliveryGuard(ledger) {
  const stats = {
    workDispatches: 0,
    receiptsObserved: 0,
    duplicatesCollapsed: 0,
    loopsSuppressed: 0,
    outboundDeliveriesTriggered: 0,
  }

  function processInbound(envelope) {
    const sessionKey = sessionKeyFor(envelope.issueId, envelope.senderPeerId)

    if (isReceiptEnvelope(envelope)) {
      let result
      if (envelope.kind === 'transport_ack') {
        result = ledger.recordTransportAck({
          issueId: envelope.issueId,
          senderPeerId: envelope.senderPeerId,
          receiverPeerId: envelope.receiverPeerId,
          messageId: envelope.messageId,
          idempotencyKey: envelope.idempotencyKey,
          causationId: envelope.causationId ?? null,
          transportMeta: envelope.transportMeta ?? envelope.payload ?? {},
        })
      } else if (envelope.kind === 'verified_done') {
        result = ledger.recordVerifiedDone({
          issueId: envelope.issueId,
          senderPeerId: envelope.senderPeerId,
          receiverPeerId: envelope.receiverPeerId,
          messageId: envelope.messageId,
          idempotencyKey: envelope.idempotencyKey,
          causationId: envelope.causationId ?? null,
          proof: envelope.proof,
        })
      } else {
        result = ledger.recordReceiptObservation({
          issueId: envelope.issueId,
          senderPeerId: envelope.senderPeerId,
          receiverPeerId: envelope.receiverPeerId,
          messageId: envelope.messageId,
          idempotencyKey: envelope.idempotencyKey,
          causationId: envelope.causationId ?? null,
          payload: envelope.payload ?? {},
          kind: TERMINAL_RECEIPT_KINDS.includes(envelope.kind) ? envelope.kind : 'receipt_ack',
        })
      }

      if (result.duplicate) {
        stats.duplicatesCollapsed += 1
      } else {
        stats.receiptsObserved += 1
      }
      stats.loopsSuppressed += 1

      ledger.logAudit({
        sessionKey,
        issueId: envelope.issueId,
        senderPeerId: envelope.senderPeerId,
        eventType: 'loop_suppressed',
        actorPeerId: envelope.senderPeerId,
        details: {
          reason: result.duplicate ? 'duplicate_receipt_idempotent' : 'receipt_is_terminal_no_redelivery',
          kind: result.receipt.kind,
          idempotencyKey: envelope.idempotencyKey,
          receiptSeq: result.receipt.seq,
        },
      })

      return {
        deliver: false,
        wakeSession: false,
        emitOutbound: false,
        loopSuppressed: true,
        duplicate: result.duplicate,
        chainExtended: result.chainExtended,
        receipt: result.receipt,
        messageState: result.messageState,
      }
    }

    const result = ledger.recordDispatch({
      issueId: envelope.issueId,
      senderPeerId: envelope.senderPeerId,
      receiverPeerId: envelope.receiverPeerId,
      messageId: envelope.messageId,
      idempotencyKey: envelope.idempotencyKey,
      payload: envelope.payload ?? {},
    })

    if (result.duplicate) {
      stats.duplicatesCollapsed += 1
      stats.loopsSuppressed += 1
      return {
        deliver: false,
        wakeSession: false,
        emitOutbound: false,
        loopSuppressed: true,
        duplicate: true,
        chainExtended: false,
        receipt: result.receipt,
        messageState: result.messageState,
      }
    }

    stats.workDispatches += 1
    stats.outboundDeliveriesTriggered += 1
    return {
      deliver: true,
      wakeSession: true,
      emitOutbound: true,
      loopSuppressed: false,
      duplicate: false,
      chainExtended: true,
      receipt: result.receipt,
      messageState: result.messageState,
    }
  }

  function verifyAntiLoopInvariant() {
    const rows = ledger._rawDb.prepare('SELECT seq, kind, triggersDelivery, causationId, entryHash FROM receipts ORDER BY seq ASC').all()
    const terminalHashes = new Set()
    const violations = []
    let dispatchReceipts = 0
    let terminalReceipts = 0

    for (const row of rows) {
      if (row.kind === 'dispatch') {
        dispatchReceipts += 1
        if (row.triggersDelivery !== 1) {
          violations.push({ seq: row.seq, code: 'DISPATCH_FLAG_MISMATCH' })
        }
        if (row.causationId && terminalHashes.has(row.causationId)) {
          violations.push({ seq: row.seq, code: 'RECEIPT_TRIGGERED_DISPATCH', causationId: row.causationId })
        }
      } else {
        terminalReceipts += 1
        terminalHashes.add(row.entryHash)
        if (row.triggersDelivery !== 0) {
          violations.push({ seq: row.seq, code: 'TERMINAL_RECEIPT_TRIGGERED_DELIVERY' })
        }
      }
    }

    return {
      holds: violations.length === 0,
      totalReceipts: rows.length,
      dispatchReceipts,
      terminalReceipts,
      violations,
      stats: { ...stats },
    }
  }

  return {
    processInbound,
    verifyAntiLoopInvariant,
    getStats() {
      return { ...stats }
    },
  }
}
