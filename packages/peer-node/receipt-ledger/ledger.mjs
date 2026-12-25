import { DatabaseSync } from 'node:sqlite'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import {
  GENESIS_HASH,
  canonicalJson,
  sessionKeyFor,
  sha256Hex,
  signDigest,
  validateIdentifier,
} from './canonical.mjs'
import { LedgerError, assertLedger } from './errors.mjs'
import { computeAuditHash, computeReceiptHash, verifyLedgerDatabase } from './verify.mjs'

export const RECEIPT_KINDS = Object.freeze([
  'dispatch',
  'transport_ack',
  'verified_done',
  'receipt_ack',
  'rejected',
])

export const TERMINAL_RECEIPT_KINDS = Object.freeze([
  'transport_ack',
  'verified_done',
  'receipt_ack',
  'rejected',
])

function ensurePrivateEntry(info) {
  assertLedger(
    process.platform === 'win32' || (info.uid === process.getuid() && !(info.mode & 0o077)),
    'STORAGE_PERMISSION_ERROR',
    'Ledger storage must only be accessible by the current user',
    500
  )
}

function resolveDbPath(directory) {
  if (directory === ':memory:') return ':memory:'
  assertLedger(typeof directory === 'string' && directory.trim().length > 0, 'INVALID_INPUT', 'Invalid directory', 400)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dirStat = lstatSync(directory)
  assertLedger(dirStat.isDirectory(), 'INVALID_INPUT', 'Storage directory is not a directory', 400)
  ensurePrivateEntry(dirStat)
  const dbPath = join(directory, 'receipt-ledger.sqlite')
  const fd = openSync(
    dbPath,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600
  )
  try {
    const fileStat = fstatSync(fd)
    assertLedger(fileStat.isFile() && fileStat.nlink === 1, 'INVALID_INPUT', 'Invalid ledger database file', 400)
    ensurePrivateEntry(fileStat)
  } finally {
    closeSync(fd)
  }
  return dbPath
}

function formatReceiptRow(row) {
  if (!row) return null
  return {
    seq: row.seq,
    sessionKey: row.sessionKey,
    sessionSeq: row.sessionSeq,
    issueId: row.issueId,
    senderPeerId: row.senderPeerId,
    receiverPeerId: row.receiverPeerId,
    messageId: row.messageId,
    idempotencyKey: row.idempotencyKey,
    kind: row.kind,
    triggersDelivery: row.triggersDelivery === 1,
    causationId: row.causationId,
    payload: JSON.parse(row.payloadJson),
    payloadHash: row.payloadHash,
    prevHash: row.prevHash,
    sessionPrevHash: row.sessionPrevHash,
    entryHash: row.entryHash,
    signerPeerId: row.signerPeerId,
    signature: row.signature,
    createdAt: row.createdAt,
  }
}

function formatAuditRow(row) {
  if (!row) return null
  return {
    seq: row.seq,
    sessionKey: row.sessionKey,
    issueId: row.issueId,
    senderPeerId: row.senderPeerId,
    eventType: row.eventType,
    actorPeerId: row.actorPeerId,
    details: JSON.parse(row.detailsJson),
    prevHash: row.prevHash,
    entryHash: row.entryHash,
    createdAt: row.createdAt,
  }
}

function formatMessageState(row) {
  if (!row) return null
  return {
    sessionKey: row.sessionKey,
    messageId: row.messageId,
    stage: row.stage,
    transportAcked: row.transportAcked === 1,
    verifiedDone: row.verifiedDone === 1,
    dispatchReceiptSeq: row.dispatchReceiptSeq,
    transportAckReceiptSeq: row.transportAckReceiptSeq,
    verifiedDoneReceiptSeq: row.verifiedDoneReceiptSeq,
    verificationDigest: row.verificationDigest,
    verifierPeerId: row.verifierPeerId,
    updatedAt: row.updatedAt,
  }
}

const SCHEMA_SQL = `
  PRAGMA busy_timeout=5000;
  PRAGMA foreign_keys=ON;
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;

  CREATE TABLE IF NOT EXISTS sessions (
    sessionKey TEXT PRIMARY KEY,
    issueId TEXT NOT NULL,
    senderPeerId TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    lastSeq INTEGER NOT NULL DEFAULT 0,
    headHash TEXT NOT NULL,
    UNIQUE(issueId, senderPeerId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS receipts (
    seq INTEGER PRIMARY KEY,
    sessionKey TEXT NOT NULL REFERENCES sessions(sessionKey),
    sessionSeq INTEGER NOT NULL,
    issueId TEXT NOT NULL,
    senderPeerId TEXT NOT NULL,
    receiverPeerId TEXT NOT NULL,
    messageId TEXT NOT NULL,
    idempotencyKey TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('dispatch','transport_ack','verified_done','receipt_ack','rejected')),
    triggersDelivery INTEGER NOT NULL CHECK (
      (kind = 'dispatch' AND triggersDelivery = 1) OR
      (kind <> 'dispatch' AND triggersDelivery = 0)
    ),
    causationId TEXT,
    payloadJson TEXT NOT NULL,
    payloadHash TEXT NOT NULL,
    prevHash TEXT NOT NULL,
    sessionPrevHash TEXT NOT NULL,
    entryHash TEXT NOT NULL UNIQUE,
    signerPeerId TEXT,
    signature TEXT,
    createdAt INTEGER NOT NULL,
    UNIQUE(sessionKey, idempotencyKey),
    UNIQUE(sessionKey, sessionSeq)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_receipts_session_seq ON receipts(sessionKey, sessionSeq);
  CREATE INDEX IF NOT EXISTS idx_receipts_message ON receipts(sessionKey, messageId, kind);

  CREATE TABLE IF NOT EXISTS message_states (
    sessionKey TEXT NOT NULL REFERENCES sessions(sessionKey),
    messageId TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('dispatched','transport_acked','verified_done')),
    transportAcked INTEGER NOT NULL DEFAULT 0 CHECK (transportAcked IN (0, 1)),
    verifiedDone INTEGER NOT NULL DEFAULT 0 CHECK (verifiedDone IN (0, 1)),
    dispatchReceiptSeq INTEGER NOT NULL REFERENCES receipts(seq),
    transportAckReceiptSeq INTEGER REFERENCES receipts(seq),
    verifiedDoneReceiptSeq INTEGER REFERENCES receipts(seq),
    verificationDigest TEXT,
    verifierPeerId TEXT,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY(sessionKey, messageId)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS audit_log (
    seq INTEGER PRIMARY KEY,
    sessionKey TEXT,
    issueId TEXT,
    senderPeerId TEXT,
    eventType TEXT NOT NULL,
    actorPeerId TEXT,
    detailsJson TEXT NOT NULL,
    prevHash TEXT NOT NULL,
    entryHash TEXT NOT NULL UNIQUE,
    createdAt INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_audit_session ON audit_log(sessionKey, seq);

  CREATE TRIGGER IF NOT EXISTS receipts_no_update BEFORE UPDATE ON receipts
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_VIOLATION: receipts cannot be updated'); END;

  CREATE TRIGGER IF NOT EXISTS receipts_no_delete BEFORE DELETE ON receipts
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_VIOLATION: receipts cannot be deleted'); END;

  CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_VIOLATION: audit_log cannot be updated'); END;

  CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'APPEND_ONLY_VIOLATION: audit_log cannot be deleted'); END;
`

export function openReceiptLedger({
  directory = ':memory:',
  signingKeyPem = null,
  signerPeerId = null,
  clock = Date.now,
} = {}) {
  const dbPath = resolveDbPath(directory)
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA_SQL)

  function nowMs() {
    const t = clock()
    assertLedger(Number.isSafeInteger(t) && t >= 0, 'INVALID_CLOCK', 'Clock must return a non-negative safe integer', 500)
    return t
  }

  function inTx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  function appendAuditInternal({ sessionKey = null, issueId = null, senderPeerId = null, eventType, actorPeerId = null, details = {}, createdAt }) {
    const prev = db.prepare('SELECT seq, entryHash FROM audit_log ORDER BY seq DESC LIMIT 1').get()
    const seq = prev ? prev.seq + 1 : 1
    const prevHash = prev ? prev.entryHash : GENESIS_HASH
    const detailsJson = canonicalJson(details)
    const entryHash = computeAuditHash({
      seq, sessionKey, issueId, senderPeerId, eventType, actorPeerId, detailsJson, prevHash, createdAt,
    })
    db.prepare(`
      INSERT INTO audit_log(seq, sessionKey, issueId, senderPeerId, eventType, actorPeerId, detailsJson, prevHash, entryHash, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(seq, sessionKey, issueId, senderPeerId, eventType, actorPeerId, detailsJson, prevHash, entryHash, createdAt)
    return { seq, entryHash }
  }

  function logAudit(entry) {
    return inTx(() => appendAuditInternal({ ...entry, createdAt: nowMs() }))
  }

  function ensureSessionInternal(issueId, senderPeerId, createdAt) {
    const sessionKey = sessionKeyFor(issueId, senderPeerId)
    let session = db.prepare('SELECT * FROM sessions WHERE sessionKey=?').get(sessionKey)
    if (!session) {
      db.prepare('INSERT INTO sessions(sessionKey, issueId, senderPeerId, createdAt, lastSeq, headHash) VALUES (?, ?, ?, ?, 0, ?)')
        .run(sessionKey, issueId, senderPeerId, createdAt, GENESIS_HASH)
      appendAuditInternal({
        sessionKey, issueId, senderPeerId, eventType: 'session_created', actorPeerId: senderPeerId, details: { sessionKey }, createdAt,
      })
      session = db.prepare('SELECT * FROM sessions WHERE sessionKey=?').get(sessionKey)
    }
    return session
  }

  function appendReceipt({
    issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, kind,
    payload = {}, causationId = null, overrideSigningKeyPem = null, overrideSignerPeerId = null, onNewReceipt = null,
  }) {
    validateIdentifier(issueId, 'issueId')
    validateIdentifier(senderPeerId, 'senderPeerId')
    validateIdentifier(receiverPeerId, 'receiverPeerId')
    validateIdentifier(messageId, 'messageId')
    validateIdentifier(idempotencyKey, 'idempotencyKey')
    assertLedger(RECEIPT_KINDS.includes(kind), 'INVALID_INPUT', `Unsupported receipt kind: ${kind}`, 400)
    if (causationId !== null) validateIdentifier(causationId, 'causationId')

    const sessionKey = sessionKeyFor(issueId, senderPeerId)
    const payloadJson = canonicalJson(payload)
    const payloadHash = sha256Hex(payloadJson)
    const triggersDelivery = kind === 'dispatch' ? 1 : 0
    const createdAt = nowMs()
    let pendingAudit = null

    try {
      return inTx(() => {
        const session = ensureSessionInternal(issueId, senderPeerId, createdAt)
        const existing = db.prepare('SELECT * FROM receipts WHERE sessionKey=? AND idempotencyKey=?').get(sessionKey, idempotencyKey)

        if (existing) {
          const sameSemantic =
            existing.kind === kind &&
            existing.messageId === messageId &&
            existing.receiverPeerId === receiverPeerId &&
            existing.payloadHash === payloadHash &&
            (existing.causationId ?? null) === (causationId ?? null)

          if (!sameSemantic) {
            pendingAudit = {
              sessionKey, issueId, senderPeerId, eventType: 'idempotency_conflict', actorPeerId: senderPeerId,
              details: { idempotencyKey, existingKind: existing.kind, requestedKind: kind, existingPayloadHash: existing.payloadHash, requestedPayloadHash: payloadHash },
              createdAt,
            }
            throw new LedgerError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key '${idempotencyKey}' already used in session '${sessionKey}' with conflicting parameters`,
              409,
              { sessionKey, idempotencyKey, existingSeq: existing.seq }
            )
          }

          appendAuditInternal({
            sessionKey, issueId, senderPeerId, eventType: 'duplicate_idempotent', actorPeerId: senderPeerId,
            details: { idempotencyKey, kind, existingSeq: existing.seq, entryHash: existing.entryHash },
            createdAt,
          })
          const stateRow = db.prepare('SELECT * FROM message_states WHERE sessionKey=? AND messageId=?').get(sessionKey, messageId)
          return { duplicate: true, chainExtended: false, receipt: formatReceiptRow(existing), messageState: formatMessageState(stateRow) }
        }

        const lastGlobal = db.prepare('SELECT seq, entryHash FROM receipts ORDER BY seq DESC LIMIT 1').get()
        const seq = lastGlobal ? lastGlobal.seq + 1 : 1
        const prevHash = lastGlobal ? lastGlobal.entryHash : GENESIS_HASH
        const sessionSeq = session.lastSeq + 1
        const sessionPrevHash = session.headHash

        const entryHash = computeReceiptHash({
          seq, sessionKey, sessionSeq, issueId, senderPeerId, receiverPeerId, messageId,
          idempotencyKey, kind, triggersDelivery, causationId, payloadHash, prevHash, sessionPrevHash, createdAt,
        })

        const keyPem = overrideSigningKeyPem ?? signingKeyPem
        const signer = keyPem ? (overrideSignerPeerId ?? signerPeerId ?? senderPeerId) : null
        const signature = keyPem ? signDigest(entryHash, keyPem) : null

        db.prepare(`
          INSERT INTO receipts(
            seq, sessionKey, sessionSeq, issueId, senderPeerId, receiverPeerId,
            messageId, idempotencyKey, kind, triggersDelivery, causationId,
            payloadJson, payloadHash, prevHash, sessionPrevHash, entryHash,
            signerPeerId, signature, createdAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          seq, sessionKey, sessionSeq, issueId, senderPeerId, receiverPeerId,
          messageId, idempotencyKey, kind, triggersDelivery, causationId,
          payloadJson, payloadHash, prevHash, sessionPrevHash, entryHash,
          signer, signature, createdAt
        )

        db.prepare('UPDATE sessions SET lastSeq=?, headHash=? WHERE sessionKey=?').run(sessionSeq, entryHash, sessionKey)
        if (onNewReceipt) onNewReceipt({ seq, sessionKey, entryHash, createdAt })

        appendAuditInternal({
          sessionKey, issueId, senderPeerId, eventType: `receipt_${kind}`, actorPeerId: senderPeerId,
          details: { seq, sessionSeq, messageId, idempotencyKey, entryHash, triggersDelivery: triggersDelivery === 1 },
          createdAt,
        })

        const inserted = db.prepare('SELECT * FROM receipts WHERE seq=?').get(seq)
        const stateRow = db.prepare('SELECT * FROM message_states WHERE sessionKey=? AND messageId=?').get(sessionKey, messageId)
        return { duplicate: false, chainExtended: true, receipt: formatReceiptRow(inserted), messageState: formatMessageState(stateRow) }
      })
    } catch (err) {
      if (pendingAudit) inTx(() => appendAuditInternal(pendingAudit))
      throw err
    }
  }

  function recordDispatch({ issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, payload = {}, signingKeyPem: k = null, signerPeerId: s = null }) {
    return appendReceipt({
      issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, kind: 'dispatch', payload,
      overrideSigningKeyPem: k, overrideSignerPeerId: s,
      onNewReceipt({ seq, sessionKey, createdAt }) {
        const existingState = db.prepare('SELECT 1 FROM message_states WHERE sessionKey=? AND messageId=?').get(sessionKey, messageId)
        assertLedger(!existingState, 'INVALID_STATE_TRANSITION', `Message '${messageId}' already dispatched in session '${sessionKey}'`, 409)
        db.prepare(`
          INSERT INTO message_states(sessionKey, messageId, stage, transportAcked, verifiedDone, dispatchReceiptSeq, updatedAt)
          VALUES (?, ?, 'dispatched', 0, 0, ?, ?)
        `).run(sessionKey, messageId, seq, createdAt)
      },
    })
  }

  function recordTransportAck({ issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, causationId = null, transportMeta = {}, signingKeyPem: k = null, signerPeerId: s = null }) {
    return appendReceipt({
      issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, kind: 'transport_ack', causationId,
      payload: { ackType: 'transport', verifiesCompletion: false, transportMeta },
      overrideSigningKeyPem: k, overrideSignerPeerId: s,
      onNewReceipt({ seq, sessionKey, createdAt }) {
        const state = db.prepare('SELECT * FROM message_states WHERE sessionKey=? AND messageId=?').get(sessionKey, messageId)
        assertLedger(Boolean(state), 'INVALID_STATE_TRANSITION', `Cannot record transport_ack for unknown message '${messageId}' in session '${sessionKey}'`, 409)
        const nextStage = state.stage === 'verified_done' ? 'verified_done' : 'transport_acked'
        const ackSeq = state.transportAckReceiptSeq ?? seq
        db.prepare('UPDATE message_states SET stage=?, transportAcked=1, transportAckReceiptSeq=?, updatedAt=? WHERE sessionKey=? AND messageId=?')
          .run(nextStage, ackSeq, createdAt, sessionKey, messageId)
      },
    })
  }

  function recordVerifiedDone({ issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, causationId = null, proof, signingKeyPem: k = null, signerPeerId: s = null }) {
    validateIdentifier(issueId, 'issueId')
    validateIdentifier(senderPeerId, 'senderPeerId')
    const sessionKey = sessionKeyFor(issueId, senderPeerId)

    const proofValid =
      proof && typeof proof === 'object' &&
      proof.checksPassed === true &&
      typeof proof.proofDigest === 'string' && /^[a-f0-9]{64}$/i.test(proof.proofDigest) &&
      typeof proof.verifierPeerId === 'string' && proof.verifierPeerId.trim().length > 0

    if (!proofValid) {
      logAudit({
        sessionKey, issueId, senderPeerId, eventType: 'verification_rejected', actorPeerId: senderPeerId,
        details: { messageId, idempotencyKey, reason: 'missing_or_invalid_verification_proof' },
      })
      throw new LedgerError('INVALID_VERIFICATION_PROOF', 'verified_done requires proof with checksPassed=true, 64-hex proofDigest, and verifierPeerId', 422, { sessionKey, messageId })
    }
    validateIdentifier(proof.verifierPeerId, 'proof.verifierPeerId')

    return appendReceipt({
      issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, kind: 'verified_done', causationId,
      payload: {
        ackType: 'verified_done',
        verifiesCompletion: true,
        proof: {
          checksPassed: true,
          proofDigest: proof.proofDigest.toLowerCase(),
          verifierPeerId: proof.verifierPeerId,
          artifactRef: proof.artifactRef ?? null,
          summary: proof.summary ?? null,
        },
      },
      overrideSigningKeyPem: k, overrideSignerPeerId: s,
      onNewReceipt({ seq, createdAt }) {
        const state = db.prepare('SELECT * FROM message_states WHERE sessionKey=? AND messageId=?').get(sessionKey, messageId)
        assertLedger(Boolean(state), 'INVALID_STATE_TRANSITION', `Cannot record verified_done for unknown message '${messageId}' in session '${sessionKey}'`, 409)
        assertLedger(state.verifiedDone === 0, 'INVALID_STATE_TRANSITION', `Message '${messageId}' is already verified_done in session '${sessionKey}'`, 409)
        db.prepare(`
          UPDATE message_states
          SET stage='verified_done', verifiedDone=1, verifiedDoneReceiptSeq=?, verificationDigest=?, verifierPeerId=?, updatedAt=?
          WHERE sessionKey=? AND messageId=?
        `).run(seq, proof.proofDigest.toLowerCase(), proof.verifierPeerId, createdAt, sessionKey, messageId)
      },
    })
  }

  function recordReceiptObservation({ issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, causationId = null, payload = {}, kind = 'receipt_ack' }) {
    assertLedger(TERMINAL_RECEIPT_KINDS.includes(kind), 'INVALID_INPUT', `Observation kind must be a terminal receipt kind, got '${kind}'`, 400)
    return appendReceipt({ issueId, senderPeerId, receiverPeerId, messageId, idempotencyKey, kind, causationId, payload })
  }

  function getMessageStatus(issueId, senderPeerId, messageId) {
    const sessionKey = sessionKeyFor(issueId, senderPeerId)
    validateIdentifier(messageId, 'messageId')
    return formatMessageState(db.prepare('SELECT * FROM message_states WHERE sessionKey=? AND messageId=?').get(sessionKey, messageId))
  }

  function isVerifiedDone(issueId, senderPeerId, messageId) {
    const status = getMessageStatus(issueId, senderPeerId, messageId)
    return Boolean(status && status.verifiedDone === true && status.stage === 'verified_done')
  }

  function getSessionView(issueId, senderPeerId) {
    const sessionKey = sessionKeyFor(issueId, senderPeerId)
    const session = db.prepare('SELECT * FROM sessions WHERE sessionKey=?').get(sessionKey)
    const receipts = db.prepare('SELECT * FROM receipts WHERE sessionKey=? ORDER BY sessionSeq ASC').all(sessionKey).map(formatReceiptRow)
    const messages = db.prepare('SELECT * FROM message_states WHERE sessionKey=? ORDER BY dispatchReceiptSeq ASC').all(sessionKey).map(formatMessageState)
    const audit = db.prepare('SELECT * FROM audit_log WHERE sessionKey=? ORDER BY seq ASC').all(sessionKey).map(formatAuditRow)
    return { sessionKey, exists: Boolean(session), session: session ?? null, receipts, messages, audit }
  }

  function openSessionHandle(issueId, senderPeerId) {
    const boundKey = sessionKeyFor(issueId, senderPeerId)
    function guard(reqIssueId, reqSenderPeerId, action) {
      const requestedKey = sessionKeyFor(reqIssueId, reqSenderPeerId)
      if (requestedKey !== boundKey) {
        logAudit({
          sessionKey: boundKey, issueId, senderPeerId, eventType: 'cross_session_denied', actorPeerId: senderPeerId,
          details: { action, boundSessionKey: boundKey, requestedSessionKey: requestedKey },
        })
        throw new LedgerError('CROSS_SESSION_ACCESS', `Session '${boundKey}' cannot ${action} session '${requestedKey}'`, 403, { boundSessionKey: boundKey, requestedSessionKey: requestedKey })
      }
    }
    return {
      sessionKey: boundKey, issueId, senderPeerId,
      dispatch: (p) => { guard(p.issueId ?? issueId, p.senderPeerId ?? senderPeerId, 'dispatch'); return recordDispatch({ ...p, issueId, senderPeerId }) },
      transportAck: (p) => { guard(p.issueId ?? issueId, p.senderPeerId ?? senderPeerId, 'transportAck'); return recordTransportAck({ ...p, issueId, senderPeerId }) },
      verifiedDone: (p) => { guard(p.issueId ?? issueId, p.senderPeerId ?? senderPeerId, 'verifiedDone'); return recordVerifiedDone({ ...p, issueId, senderPeerId }) },
      getMessageStatus: (messageId, ti = issueId, ts = senderPeerId) => { guard(ti, ts, 'read_message_status'); return getMessageStatus(issueId, senderPeerId, messageId) },
      getView: (ti = issueId, ts = senderPeerId) => { guard(ti, ts, 'read_session_view'); return getSessionView(issueId, senderPeerId) },
    }
  }

  function getAuditLog({ issueId = null, senderPeerId = null } = {}) {
    if (issueId !== null || senderPeerId !== null) {
      const sessionKey = sessionKeyFor(issueId, senderPeerId)
      return db.prepare('SELECT * FROM audit_log WHERE sessionKey=? ORDER BY seq ASC').all(sessionKey).map(formatAuditRow)
    }
    return db.prepare('SELECT * FROM audit_log ORDER BY seq ASC').all().map(formatAuditRow)
  }

  function verifyChain({ verifySignatures = false, publicKeys = {}, recordAudit = false } = {}) {
    const result = verifyLedgerDatabase(db, { verifySignatures, publicKeys })
    if (recordAudit) {
      logAudit({
        eventType: result.ok ? 'tamper_check_passed' : 'tamper_check_failed',
        details: { ok: result.ok, receiptCount: result.receiptCount, errorCount: result.errors.length, headHash: result.headHash },
      })
    }
    return result
  }

  return {
    dbPath,
    recordDispatch,
    recordTransportAck,
    recordVerifiedDone,
    recordReceiptObservation,
    openSessionHandle,
    getMessageStatus,
    isVerifiedDone,
    getSessionView,
    getAuditLog,
    logAudit,
    verifyChain,
    close() { db.close() },
    // Exposed strictly for low-level tamper-simulation tests
    _rawDb: db,
  }
}
