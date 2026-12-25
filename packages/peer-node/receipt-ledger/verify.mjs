import {
  GENESIS_HASH,
  canonicalJson,
  sessionKeyFor,
  sha256Hex,
  verifyDigestSignature,
} from './canonical.mjs'

export function computeReceiptHash(fields) {
  return sha256Hex({
    seq: fields.seq,
    sessionKey: fields.sessionKey,
    sessionSeq: fields.sessionSeq,
    issueId: fields.issueId,
    senderPeerId: fields.senderPeerId,
    receiverPeerId: fields.receiverPeerId,
    messageId: fields.messageId,
    idempotencyKey: fields.idempotencyKey,
    kind: fields.kind,
    triggersDelivery: fields.triggersDelivery,
    causationId: fields.causationId ?? null,
    payloadHash: fields.payloadHash,
    prevHash: fields.prevHash,
    sessionPrevHash: fields.sessionPrevHash,
    createdAt: fields.createdAt,
  })
}

export function computeAuditHash(fields) {
  return sha256Hex({
    seq: fields.seq,
    sessionKey: fields.sessionKey ?? null,
    issueId: fields.issueId ?? null,
    senderPeerId: fields.senderPeerId ?? null,
    eventType: fields.eventType,
    actorPeerId: fields.actorPeerId ?? null,
    detailsJson: fields.detailsJson,
    prevHash: fields.prevHash,
    createdAt: fields.createdAt,
  })
}

export function verifyLedgerDatabase(db, { verifySignatures = false, publicKeys = {} } = {}) {
  const errors = []
  const receipts = db.prepare('SELECT * FROM receipts ORDER BY seq ASC').all()
  const sessionHeads = new Map()
  let expectedGlobalPrev = GENESIS_HASH
  let expectedGlobalSeq = 1

  for (const row of receipts) {
    if (row.seq !== expectedGlobalSeq) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'SEQ_GAP', message: `Expected seq ${expectedGlobalSeq}, found ${row.seq}` })
    }
    expectedGlobalSeq = row.seq + 1

    if (row.prevHash !== expectedGlobalPrev) {
      errors.push({
        table: 'receipts',
        seq: row.seq,
        code: row.seq === 1 ? 'GENESIS_BROKEN' : 'PREV_HASH_BROKEN',
        message: `Expected prevHash ${expectedGlobalPrev}, found ${row.prevHash}`,
      })
    }

    let expectedSessionKey = null
    try { expectedSessionKey = sessionKeyFor(row.issueId, row.senderPeerId) } catch {}
    if (expectedSessionKey !== row.sessionKey) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'SESSION_KEY_MISMATCH', message: `Session key mismatch for ${row.sessionKey}` })
    }

    const prevSession = sessionHeads.get(row.sessionKey) ?? { seq: 0, hash: GENESIS_HASH }
    if (row.sessionSeq !== prevSession.seq + 1) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'SESSION_SEQ_GAP', message: `Expected sessionSeq ${prevSession.seq + 1}, found ${row.sessionSeq}` })
    }
    if (row.sessionPrevHash !== prevSession.hash) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'SESSION_PREV_HASH_BROKEN', message: `Expected sessionPrevHash ${prevSession.hash}, found ${row.sessionPrevHash}` })
    }

    let recomputedPayloadHash = null
    try {
      const canonical = canonicalJson(JSON.parse(row.payloadJson))
      if (canonical !== row.payloadJson) {
        errors.push({ table: 'receipts', seq: row.seq, code: 'NON_CANONICAL_PAYLOAD', message: 'payloadJson is not canonical JSON' })
      }
      recomputedPayloadHash = sha256Hex(row.payloadJson)
    } catch {
      errors.push({ table: 'receipts', seq: row.seq, code: 'INVALID_PAYLOAD_JSON', message: 'payloadJson is not valid JSON' })
    }

    if (recomputedPayloadHash !== null && recomputedPayloadHash !== row.payloadHash) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'PAYLOAD_HASH_MISMATCH', message: `Expected payloadHash ${recomputedPayloadHash}, found ${row.payloadHash}` })
    }

    const expectedTriggers = row.kind === 'dispatch' ? 1 : 0
    if (row.triggersDelivery !== expectedTriggers) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'ANTI_LOOP_INVARIANT_BROKEN', message: `triggersDelivery=${row.triggersDelivery} invalid for kind=${row.kind}` })
    }

    const recomputedEntryHash = computeReceiptHash(row)
    if (recomputedEntryHash !== row.entryHash) {
      errors.push({ table: 'receipts', seq: row.seq, code: 'HASH_MISMATCH', message: `Expected entryHash ${recomputedEntryHash}, found ${row.entryHash}` })
    }

    if (verifySignatures || row.signature) {
      const pubKey = row.signerPeerId ? publicKeys[row.signerPeerId] : null
      if (!row.signature || !pubKey || !verifyDigestSignature(row.entryHash, row.signature, pubKey)) {
        errors.push({ table: 'receipts', seq: row.seq, code: 'SIGNATURE_INVALID', message: `Invalid or missing signature for signer ${row.signerPeerId}` })
      }
    }

    expectedGlobalPrev = row.entryHash
    sessionHeads.set(row.sessionKey, { seq: row.sessionSeq, hash: row.entryHash })
  }

  // Verify session head pointers match computed receipt chain heads
  const sessions = db.prepare('SELECT * FROM sessions').all()
  for (const s of sessions) {
    const computed = sessionHeads.get(s.sessionKey) ?? { seq: 0, hash: GENESIS_HASH }
    if (s.lastSeq !== computed.seq || s.headHash !== computed.hash) {
      errors.push({ table: 'sessions', seq: s.lastSeq, code: 'SESSION_HEAD_MISMATCH', message: `Session ${s.sessionKey} head mismatch` })
    }
  }

  // Verify audit_log hash chain
  const audits = db.prepare('SELECT * FROM audit_log ORDER BY seq ASC').all()
  let expectedAuditPrev = GENESIS_HASH
  let expectedAuditSeq = 1
  for (const row of audits) {
    if (row.seq !== expectedAuditSeq) {
      errors.push({ table: 'audit_log', seq: row.seq, code: 'AUDIT_SEQ_GAP', message: `Expected audit seq ${expectedAuditSeq}, found ${row.seq}` })
    }
    expectedAuditSeq = row.seq + 1
    if (row.prevHash !== expectedAuditPrev) {
      errors.push({ table: 'audit_log', seq: row.seq, code: 'AUDIT_PREV_HASH_BROKEN', message: `Expected audit prevHash ${expectedAuditPrev}, found ${row.prevHash}` })
    }
    const recomputed = computeAuditHash(row)
    if (recomputed !== row.entryHash) {
      errors.push({ table: 'audit_log', seq: row.seq, code: 'AUDIT_HASH_MISMATCH', message: `Expected audit entryHash ${recomputed}, found ${row.entryHash}` })
    }
    expectedAuditPrev = row.entryHash
  }

  return {
    ok: errors.length === 0,
    receiptCount: receipts.length,
    auditCount: audits.length,
    headHash: expectedGlobalPrev,
    auditHeadHash: expectedAuditPrev,
    errors,
  }
}
