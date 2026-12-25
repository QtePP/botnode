import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  GENESIS_HASH,
  createReceiptDeliveryGuard,
  createReceiptLedgerServer,
  createSigningKeyPair,
  openReceiptLedger,
  sha256Hex,
} from './index.mjs'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const VALID_DIGEST = sha256Hex('verified-build-artifact-v1')

function makeClock(start = 1_800_000_000_000) {
  let now = start
  return {
    clock: () => now,
    tick(ms = 1000) {
      now += ms
      return now
    },
  }
}

test('session isolation keyed by (issueId, senderPeerId) blocks cross-session access and audits it', () => {
  const { clock, tick } = makeClock()
  const ledger = openReceiptLedger({ directory: ':memory:', clock })
  try {
    const s1 = ledger.openSessionHandle('issue-42', 'peer-alpha')
    const s2 = ledger.openSessionHandle('issue-42', 'peer-beta')
    const s3 = ledger.openSessionHandle('issue-99', 'peer-alpha')

    const d1 = s1.dispatch({ receiverPeerId: 'peer-hub', messageId: 'msg-1', idempotencyKey: 'idem-1', payload: { task: 'a' } })
    tick()
    const d2 = s2.dispatch({ receiverPeerId: 'peer-hub', messageId: 'msg-1', idempotencyKey: 'idem-1', payload: { task: 'b' } })
    tick()
    const d3 = s3.dispatch({ receiverPeerId: 'peer-hub', messageId: 'msg-1', idempotencyKey: 'idem-1', payload: { task: 'c' } })

    assert.equal(d1.receipt.sessionSeq, 1)
    assert.equal(d2.receipt.sessionSeq, 1)
    assert.equal(d3.receipt.sessionSeq, 1)
    assert.equal(d1.receipt.sessionPrevHash, GENESIS_HASH)
    assert.equal(d2.receipt.sessionPrevHash, GENESIS_HASH)
    assert.equal(d3.receipt.sessionPrevHash, GENESIS_HASH)
    // Global chain still links sequentially across sessions
    assert.equal(d2.receipt.prevHash, d1.receipt.entryHash)
    assert.equal(d3.receipt.prevHash, d2.receipt.entryHash)

    // Each session view contains ONLY its own receipts
    assert.equal(s1.getView().receipts.length, 1)
    assert.equal(s2.getView().receipts.length, 1)
    assert.equal(s3.getView().receipts.length, 1)
    assert.equal(s1.getView().receipts[0].payload.task, 'a')
    assert.equal(s2.getView().receipts[0].payload.task, 'b')
    assert.equal(s3.getView().receipts[0].payload.task, 'c')

    // Cross-session read/write via bound handle is rejected and audited
    assert.throws(
      () => s1.getView('issue-42', 'peer-beta'),
      err => err.code === 'CROSS_SESSION_ACCESS' && err.status === 403
    )
    assert.throws(
      () => s1.dispatch({ issueId: 'issue-99', senderPeerId: 'peer-alpha', receiverPeerId: 'peer-hub', messageId: 'msg-2', idempotencyKey: 'idem-2' }),
      err => err.code === 'CROSS_SESSION_ACCESS' && err.status === 403
    )

    const audit = ledger.getAuditLog({ issueId: 'issue-42', senderPeerId: 'peer-alpha' })
    const denied = audit.filter(e => e.eventType === 'cross_session_denied')
    assert.equal(denied.length, 2)
    assert.equal(ledger.verifyChain().ok, true)
  } finally {
    ledger.close()
  }
})

test('idempotency keys make duplicate receipts idempotent and reject conflicting re-use', () => {
  const { clock, tick } = makeClock()
  const ledger = openReceiptLedger({ directory: ':memory:', clock })
  try {
    const first = ledger.recordDispatch({
      issueId: 'iss-1',
      senderPeerId: 'peer-a',
      receiverPeerId: 'peer-b',
      messageId: 'm-100',
      idempotencyKey: 'k-dispatch-1',
      payload: { body: 'hello', order: 1 },
    })
    assert.equal(first.duplicate, false)
    assert.equal(first.chainExtended, true)
    tick()

    // Re-send with same key + semantically equivalent payload (different key ordering)
    const dup = ledger.recordDispatch({
      issueId: 'iss-1',
      senderPeerId: 'peer-a',
      receiverPeerId: 'peer-b',
      messageId: 'm-100',
      idempotencyKey: 'k-dispatch-1',
      payload: { order: 1, body: 'hello' },
    })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.chainExtended, false)
    assert.equal(dup.receipt.seq, first.receipt.seq)
    assert.equal(dup.receipt.entryHash, first.receipt.entryHash)

    // Re-send with same key + conflicting payload -> 409 IDEMPOTENCY_CONFLICT
    assert.throws(
      () =>
        ledger.recordDispatch({
          issueId: 'iss-1',
          senderPeerId: 'peer-a',
          receiverPeerId: 'peer-b',
          messageId: 'm-100',
          idempotencyKey: 'k-dispatch-1',
          payload: { body: 'tampered', order: 2 },
        }),
      err => err.code === 'IDEMPOTENCY_CONFLICT' && err.status === 409
    )

    const view = ledger.getSessionView('iss-1', 'peer-a')
    assert.equal(view.receipts.length, 1)
    assert.ok(view.audit.some(e => e.eventType === 'duplicate_idempotent'))
    assert.ok(view.audit.some(e => e.eventType === 'idempotency_conflict'))
    assert.equal(ledger.verifyChain().ok, true)
  } finally {
    ledger.close()
  }
})

test('transport_ack is strictly distinguished from verified_done and cannot fake completion', () => {
  const { clock, tick } = makeClock()
  const ledger = openReceiptLedger({ directory: ':memory:', clock })
  try {
    // Unknown message cannot be acked or marked done
    assert.throws(
      () =>
        ledger.recordTransportAck({
          issueId: 'iss-done',
          senderPeerId: 'peer-a',
          receiverPeerId: 'peer-b',
          messageId: 'unknown-msg',
          idempotencyKey: 'ack-unknown',
        }),
      err => err.code === 'INVALID_STATE_TRANSITION' && err.status === 409
    )

    ledger.recordDispatch({
      issueId: 'iss-done',
      senderPeerId: 'peer-a',
      receiverPeerId: 'peer-b',
      messageId: 'job-1',
      idempotencyKey: 'disp-job-1',
      payload: { cmd: 'build' },
    })
    assert.equal(ledger.getMessageStatus('iss-done', 'peer-a', 'job-1').stage, 'dispatched')
    assert.equal(ledger.isVerifiedDone('iss-done', 'peer-a', 'job-1'), false)
    tick()

    // Transport ack arrives: transportAcked=true, verifiedDone MUST remain false
    const tack = ledger.recordTransportAck({
      issueId: 'iss-done',
      senderPeerId: 'peer-a',
      receiverPeerId: 'peer-b',
      messageId: 'job-1',
      idempotencyKey: 'tack-job-1',
      transportMeta: { relaySeq: 77, hop: 'ephemeral' },
    })
    assert.equal(tack.receipt.payload.verifiesCompletion, false)
    assert.equal(tack.messageState.stage, 'transport_acked')
    assert.equal(tack.messageState.transportAcked, true)
    assert.equal(tack.messageState.verifiedDone, false)
    assert.equal(ledger.isVerifiedDone('iss-done', 'peer-a', 'job-1'), false)
    tick()

    // verified_done without valid proof is rejected (422)
    assert.throws(
      () =>
        ledger.recordVerifiedDone({
          issueId: 'iss-done',
          senderPeerId: 'peer-a',
          receiverPeerId: 'peer-b',
          messageId: 'job-1',
          idempotencyKey: 'done-invalid-1',
          proof: { checksPassed: false, proofDigest: VALID_DIGEST, verifierPeerId: 'peer-b' },
        }),
      err => err.code === 'INVALID_VERIFICATION_PROOF' && err.status === 422
    )
    assert.throws(
      () =>
        ledger.recordVerifiedDone({
          issueId: 'iss-done',
          senderPeerId: 'peer-a',
          receiverPeerId: 'peer-b',
          messageId: 'job-1',
          idempotencyKey: 'done-invalid-2',
          proof: { checksPassed: true, proofDigest: 'not-a-sha256', verifierPeerId: 'peer-b' },
        }),
      err => err.code === 'INVALID_VERIFICATION_PROOF' && err.status === 422
    )
    assert.equal(ledger.isVerifiedDone('iss-done', 'peer-a', 'job-1'), false)
    tick()

    // verified_done with valid proof succeeds
    const done = ledger.recordVerifiedDone({
      issueId: 'iss-done',
      senderPeerId: 'peer-a',
      receiverPeerId: 'peer-b',
      messageId: 'job-1',
      idempotencyKey: 'done-valid-1',
      causationId: tack.receipt.entryHash,
      proof: {
        checksPassed: true,
        proofDigest: VALID_DIGEST,
        verifierPeerId: 'peer-b',
        artifactRef: 'commit:abc1234',
      },
    })
    assert.equal(done.receipt.payload.verifiesCompletion, true)
    assert.equal(done.messageState.stage, 'verified_done')
    assert.equal(done.messageState.transportAcked, true)
    assert.equal(done.messageState.verifiedDone, true)
    assert.equal(done.messageState.verificationDigest, VALID_DIGEST)
    assert.equal(ledger.isVerifiedDone('iss-done', 'peer-a', 'job-1'), true)
    tick()

    // Late transport_ack with new idempotencyKey MUST NOT downgrade verified_done
    const lateAck = ledger.recordTransportAck({
      issueId: 'iss-done',
      senderPeerId: 'peer-a',
      receiverPeerId: 'peer-b',
      messageId: 'job-1',
      idempotencyKey: 'tack-late-2',
      transportMeta: { relaySeq: 78 },
    })
    assert.equal(lateAck.messageState.stage, 'verified_done')
    assert.equal(lateAck.messageState.verifiedDone, true)
    assert.equal(ledger.isVerifiedDone('iss-done', 'peer-a', 'job-1'), true)

    const audit = ledger.getAuditLog({ issueId: 'iss-done', senderPeerId: 'peer-a' })
    assert.equal(audit.filter(e => e.eventType === 'verification_rejected').length, 2)
    assert.equal(ledger.verifyChain({ recordAudit: true }).ok, true)
  } finally {
    ledger.close()
  }
})

test('append-only triggers, Ed25519 signatures, and on-disk tamper detection catch all mutations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pee7-receipt-ledger-'))
  const { clock, tick } = makeClock()
  const keys = createSigningKeyPair()

  try {
    const ledger = openReceiptLedger({
      directory: dir,
      signingKeyPem: keys.privateKeyPem,
      signerPeerId: 'peer-signer',
      clock,
    })

    ledger.recordDispatch({
      issueId: 'iss-sec',
      senderPeerId: 'peer-signer',
      receiverPeerId: 'peer-target',
      messageId: 'm-1',
      idempotencyKey: 'k-1',
      payload: { step: 1 },
    })
    tick()
    ledger.recordTransportAck({
      issueId: 'iss-sec',
      senderPeerId: 'peer-signer',
      receiverPeerId: 'peer-target',
      messageId: 'm-1',
      idempotencyKey: 'k-2',
      transportMeta: { ok: true },
    })
    tick()
    ledger.recordVerifiedDone({
      issueId: 'iss-sec',
      senderPeerId: 'peer-signer',
      receiverPeerId: 'peer-target',
      messageId: 'm-1',
      idempotencyKey: 'k-3',
      proof: { checksPassed: true, proofDigest: VALID_DIGEST, verifierPeerId: 'peer-target' },
    })

    // Normal SQL UPDATE and DELETE are blocked by SQLite append-only triggers
    assert.throws(
      () => ledger._rawDb.prepare("UPDATE receipts SET payloadJson='{}' WHERE seq=1").run(),
      /APPEND_ONLY_VIOLATION/
    )
    assert.throws(
      () => ledger._rawDb.prepare('DELETE FROM receipts WHERE seq=2').run(),
      /APPEND_ONLY_VIOLATION/
    )
    assert.throws(
      () => ledger._rawDb.prepare("UPDATE audit_log SET eventType='forged' WHERE seq=1").run(),
      /APPEND_ONLY_VIOLATION/
    )

    const okCheck = ledger.verifyChain({
      verifySignatures: true,
      publicKeys: { 'peer-signer': keys.publicKeyPem },
    })
    assert.equal(okCheck.ok, true)
    assert.equal(okCheck.receiptCount, 3)
    ledger.close()

    // Reopen from disk and verify persistence
    const reopened = openReceiptLedger({ directory: dir, clock })
    assert.equal(
      reopened.verifyChain({ verifySignatures: true, publicKeys: { 'peer-signer': keys.publicKeyPem } }).ok,
      true
    )

    // Simulate out-of-band DB tampering (drop triggers + mutate payload, signature, and audit_log)
    reopened._rawDb.exec('DROP TRIGGER receipts_no_update; DROP TRIGGER receipts_no_delete; DROP TRIGGER audit_log_no_update;')
    reopened._rawDb.prepare(`UPDATE receipts SET payloadJson='{"step":999}' WHERE seq=1`).run()
    reopened._rawDb.prepare(`UPDATE receipts SET signature='AAAA' WHERE seq=2`).run()
    reopened._rawDb.prepare(`UPDATE audit_log SET eventType='tampered_event' WHERE seq=1`).run()
    reopened.close()

    // Reopen again and verify tamper detection catches every corruption
    const audited = openReceiptLedger({ directory: dir, clock })
    const badCheck = audited.verifyChain({
      verifySignatures: true,
      publicKeys: { 'peer-signer': keys.publicKeyPem },
    })
    assert.equal(badCheck.ok, false)
    const codes = new Set(badCheck.errors.map(e => e.code))
    assert.ok(codes.has('PAYLOAD_HASH_MISMATCH'), `Expected PAYLOAD_HASH_MISMATCH in ${[...codes]}`)
    assert.ok(codes.has('SIGNATURE_INVALID'), `Expected SIGNATURE_INVALID in ${[...codes]}`)
    assert.ok(codes.has('AUDIT_HASH_MISMATCH'), `Expected AUDIT_HASH_MISMATCH in ${[...codes]}`)

    // Also test deletion / sequence gap detection
    audited._rawDb.exec('DROP TRIGGER receipts_no_delete;')
    audited._rawDb.prepare('PRAGMA foreign_keys=OFF;').run()
    audited._rawDb.prepare('DELETE FROM receipts WHERE seq=2').run()
    const gapCheck = audited.verifyChain()
    assert.equal(gapCheck.ok, false)
    const gapCodes = new Set(gapCheck.errors.map(e => e.code))
    assert.ok(gapCodes.has('SEQ_GAP'))
    assert.ok(gapCodes.has('PREV_HASH_BROKEN'))
    assert.ok(gapCodes.has('SESSION_SEQ_GAP'))
    audited.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('anti-loop proof: E2E two-peer HTTP ping-pong on ephemeral ports produces zero receipt re-delivery loops', async () => {
  const peerA = await createReceiptLedgerServer({ directory: ':memory:', port: 0 })
  const peerB = await createReceiptLedgerServer({ directory: ':memory:', port: 0 })

  try {
    assert.notEqual(peerA.port, 3888)
    assert.notEqual(peerA.port, 3889)
    assert.notEqual(peerB.port, 3888)
    assert.notEqual(peerB.port, 3889)

    const post = async (baseUrl, path, body) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, data: await res.json() }
    }

    // 1. Peer A dispatches 1 work item; Peer B receives it via /inbound
    const dispatchEnvelope = {
      issueId: 'iss-loop-1',
      senderPeerId: 'peer-A',
      receiverPeerId: 'peer-B',
      messageId: 'work-1',
      idempotencyKey: 'work-1-dispatch',
      kind: 'dispatch',
      payload: { action: 'compute' },
    }
    const rA = await post(peerA.baseUrl, '/dispatch', dispatchEnvelope)
    assert.equal(rA.status, 200)
    assert.equal(rA.data.receipt.triggersDelivery, true)

    const rB = await post(peerB.baseUrl, '/inbound', dispatchEnvelope)
    assert.equal(rB.status, 200)
    assert.equal(rB.data.deliver, true)
    assert.equal(rB.data.wakeSession, true)
    assert.equal(rB.data.loopSuppressed, false)

    // 2. Peer B emits a transport_ack receipt and a verified_done receipt
    const transportReceipt = {
      issueId: 'iss-loop-1',
      senderPeerId: 'peer-A',
      receiverPeerId: 'peer-B',
      messageId: 'work-1',
      idempotencyKey: 'work-1-tack',
      kind: 'transport_ack',
      isReceipt: true,
      requestId: 'receipt-tack-work-1',
      transportMeta: { status: 'received' },
    }
    const doneReceipt = {
      issueId: 'iss-loop-1',
      senderPeerId: 'peer-A',
      receiverPeerId: 'peer-B',
      messageId: 'work-1',
      idempotencyKey: 'work-1-done',
      kind: 'verified_done',
      isReceipt: true,
      requestId: 'receipt-done-work-1',
      proof: { checksPassed: true, proofDigest: VALID_DIGEST, verifierPeerId: 'peer-B' },
    }

    // 3. Adversarial echo storm: bounce both receipts between Peer A and Peer B for 10 rounds
    let deliveriesTriggeredByReceipts = 0
    for (let round = 0; round < 10; round++) {
      for (const receipt of [transportReceipt, doneReceipt]) {
        const resA = await post(peerA.baseUrl, '/inbound', receipt)
        const resB = await post(peerB.baseUrl, '/inbound', receipt)
        assert.equal(resA.status, 200)
        assert.equal(resB.status, 200)
        assert.equal(resA.data.deliver, false)
        assert.equal(resA.data.wakeSession, false)
        assert.equal(resA.data.emitOutbound, false)
        assert.equal(resA.data.loopSuppressed, true)
        assert.equal(resB.data.deliver, false)
        assert.equal(resB.data.wakeSession, false)
        assert.equal(resB.data.emitOutbound, false)
        assert.equal(resB.data.loopSuppressed, true)
        if (round > 0) {
          assert.equal(resA.data.duplicate, true)
          assert.equal(resA.data.chainExtended, false)
          assert.equal(resB.data.duplicate, true)
          assert.equal(resB.data.chainExtended, false)
        }
        if (resA.data.deliver || resB.data.deliver) deliveriesTriggeredByReceipts += 1
      }
    }

    assert.equal(deliveriesTriggeredByReceipts, 0)

    // Verify both servers have exact bounded receipt count (3: dispatch + transport_ack + verified_done)
    const verifyA = await (await fetch(`${peerA.baseUrl}/verify`)).json()
    const verifyB = await (await fetch(`${peerB.baseUrl}/verify`)).json()
    assert.equal(verifyA.verify.ok, true)
    assert.equal(verifyA.verify.receiptCount, 3)
    assert.equal(verifyA.antiLoop.holds, true)
    assert.equal(verifyB.verify.ok, true)
    assert.equal(verifyB.verify.receiptCount, 3)
    assert.equal(verifyB.antiLoop.holds, true)
    assert.equal(verifyB.antiLoop.stats.workDispatches, 1)
    assert.equal(verifyB.antiLoop.stats.duplicatesCollapsed, 18)
  } finally {
    await peerA.close()
    await peerB.close()
  }
})

test('E2E integration with ephemeral in-memory PeerNode relay verifies private message lifecycle', async t => {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  const relay = openRelay({ directory: ':memory:', clock: () => now })
  const ledger = openReceiptLedger({ directory: ':memory:', clock: () => now })
  const guard = createReceiptDeliveryGuard(ledger)
  t.after(() => {
    relay.close()
    ledger.close()
  })

  const url = 'http://127.0.0.1:0'
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    if (endpoint === url + '/v1/info') return Response.json(relay.info)
    try {
      return Response.json(await relay.handle(init.body))
    } catch (error) {
      if (!error.status) throw error
      return Response.json({ error: error.message }, { status: error.status })
    }
  })

  const [aliceId, workerId] = await Promise.all([createIdentity(), createIdentity()])
  const alice = await connect(url, aliceId)
  const worker = await connect(url, workerId)
  await alice.join({ name: 'Coordinator', kind: 'human', origin: 'test' })
  await worker.join({ name: 'Worker7', kind: 'bot', origin: 'test' })
  await alice.call({ op: 'meet', target: worker.id })

  // 1. Alice sends private message over PeerNode relay
  const sent = await alice.send({ mode: 'private', to: [worker.id], text: 'Verify build #7' })
  const d = guard.processInbound({
    issueId: 'peernode-issue-7',
    senderPeerId: alice.id,
    receiverPeerId: worker.id,
    messageId: sent.message.id,
    idempotencyKey: `dispatch-${sent.message.id}`,
    kind: 'dispatch',
    payload: { seq: sent.message.seq },
  })
  assert.equal(d.deliver, true)
  assert.equal(ledger.isVerifiedDone('peernode-issue-7', alice.id, sent.message.id), false)

  // 2. Worker wakes & transport-acks (still NOT verified_done)
  now += 1000
  const turn = await worker.wake({ allowedSenders: [alice.id] })
  assert.equal(turn.message.id, sent.message.id)
  const tack = guard.processInbound({
    issueId: 'peernode-issue-7',
    senderPeerId: alice.id,
    receiverPeerId: worker.id,
    messageId: sent.message.id,
    idempotencyKey: `tack-${sent.message.id}`,
    kind: 'transport_ack',
    transportMeta: { turnToken: turn.token },
  })
  assert.equal(tack.deliver, false)
  assert.equal(ledger.isVerifiedDone('peernode-issue-7', alice.id, sent.message.id), false)

  // 3. Worker finishes, sleeps with encrypted reply, and records verified_done with digest
  now += 1000
  const slept = await worker.sleep({
    token: turn.token,
    checkpoint: { summary: 'Build #7 verified' },
    reply: 'Build #7 passed all checks',
  })
  const proofDigest = sha256Hex({ replyId: slept.replyId, version: slept.version })
  const done = guard.processInbound({
    issueId: 'peernode-issue-7',
    senderPeerId: alice.id,
    receiverPeerId: worker.id,
    messageId: sent.message.id,
    idempotencyKey: `done-${sent.message.id}`,
    kind: 'verified_done',
    proof: { checksPassed: true, proofDigest, verifierPeerId: worker.id, artifactRef: slept.replyId },
  })
  assert.equal(done.deliver, false)
  assert.equal(done.loopSuppressed, true)
  assert.equal(ledger.isVerifiedDone('peernode-issue-7', alice.id, sent.message.id), true)
  assert.equal(ledger.verifyChain().ok, true)
  assert.equal(guard.verifyAntiLoopInvariant().holds, true)
})

test('anti-loop guard catches implicit receipt envelopes (requestId prefix / receiptOf / isReceipt) and rejects HTTP invalid transitions', async () => {
  const srv = await createReceiptLedgerServer({ directory: ':memory:', port: 0 })
  try {
    const post = async (path, body) => {
      const res = await fetch(`${srv.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, data: await res.json() }
    }

    // Dispatch one message via HTTP
    const disp = await post('/dispatch', {
      issueId: 'iss-http',
      senderPeerId: 'peer-1',
      receiverPeerId: 'peer-2',
      messageId: 'm-http-1',
      idempotencyKey: 'k-http-1',
      payload: { v: 1 },
    })
    assert.equal(disp.status, 200)

    // Conflicting idempotency key via HTTP returns 409
    const conflict = await post('/dispatch', {
      issueId: 'iss-http',
      senderPeerId: 'peer-1',
      receiverPeerId: 'peer-2',
      messageId: 'm-http-1',
      idempotencyKey: 'k-http-1',
      payload: { v: 999 },
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.data.code, 'IDEMPOTENCY_CONFLICT')

    // Invalid verified_done via HTTP returns 422
    const badDone = await post('/ack/verified-done', {
      issueId: 'iss-http',
      senderPeerId: 'peer-1',
      receiverPeerId: 'peer-2',
      messageId: 'm-http-1',
      idempotencyKey: 'k-bad-done',
      proof: { checksPassed: true, proofDigest: 'short' },
    })
    assert.equal(badDone.status, 422)
    assert.equal(badDone.data.code, 'INVALID_VERIFICATION_PROOF')

    // Implicit receipt via bn32-result- requestId prefix MUST NOT trigger delivery
    const implicit1 = await post('/inbound', {
      issueId: 'iss-http',
      senderPeerId: 'peer-1',
      receiverPeerId: 'peer-2',
      messageId: 'm-http-1',
      idempotencyKey: 'k-implicit-1',
      requestId: 'bn32-result-999',
      payload: { note: 'result echo' },
    })
    assert.equal(implicit1.status, 200)
    assert.equal(implicit1.data.deliver, false)
    assert.equal(implicit1.data.loopSuppressed, true)
    assert.equal(implicit1.data.receipt.kind, 'receipt_ack')
    assert.equal(implicit1.data.receipt.triggersDelivery, false)

    // Implicit receipt via receiptOf field MUST NOT trigger delivery
    const implicit2 = await post('/inbound', {
      issueId: 'iss-http',
      senderPeerId: 'peer-1',
      receiverPeerId: 'peer-2',
      messageId: 'm-http-1',
      idempotencyKey: 'k-implicit-2',
      receiptOf: disp.data.receipt.entryHash,
      payload: { note: 'ack of receipt' },
    })
    assert.equal(implicit2.status, 200)
    assert.equal(implicit2.data.deliver, false)
    assert.equal(implicit2.data.loopSuppressed, true)

    // Session view over HTTP is isolated
    const view1 = await (await fetch(`${srv.baseUrl}/sessions/iss-http/peer-1`)).json()
    const viewOther = await (await fetch(`${srv.baseUrl}/sessions/iss-http/peer-other`)).json()
    assert.equal(view1.exists, true)
    assert.equal(view1.receipts.length, 3)
    assert.equal(viewOther.exists, false)
    assert.equal(viewOther.receipts.length, 0)

    const ver = await (await fetch(`${srv.baseUrl}/verify`)).json()
    assert.equal(ver.verify.ok, true)
    assert.equal(ver.antiLoop.holds, true)
  } finally {
    await srv.close()
  }
})

test('tamper detection catches broken prevHash, sessionPrevHash, and entryHash rewriting', () => {
  const { clock, tick } = makeClock()
  const ledger = openReceiptLedger({ directory: ':memory:', clock })
  try {
    ledger.recordDispatch({
      issueId: 'iss-chain',
      senderPeerId: 'peer-x',
      receiverPeerId: 'peer-y',
      messageId: 'm-1',
      idempotencyKey: 'k-1',
      payload: { n: 1 },
    })
    tick()
    ledger.recordTransportAck({
      issueId: 'iss-chain',
      senderPeerId: 'peer-x',
      receiverPeerId: 'peer-y',
      messageId: 'm-1',
      idempotencyKey: 'k-2',
    })
    tick()
    ledger.recordVerifiedDone({
      issueId: 'iss-chain',
      senderPeerId: 'peer-x',
      receiverPeerId: 'peer-y',
      messageId: 'm-1',
      idempotencyKey: 'k-3',
      proof: { checksPassed: true, proofDigest: VALID_DIGEST, verifierPeerId: 'peer-y' },
    })

    assert.equal(ledger.verifyChain().ok, true)

    // Drop update trigger and corrupt entryHash on seq=2
    ledger._rawDb.exec('DROP TRIGGER receipts_no_update;')
    ledger._rawDb.prepare(`UPDATE receipts SET entryHash=? WHERE seq=2`).run('f'.repeat(64))

    const res = ledger.verifyChain()
    assert.equal(res.ok, false)
    const codes = new Set(res.errors.map(e => e.code))
    assert.ok(codes.has('HASH_MISMATCH'))
    assert.ok(codes.has('PREV_HASH_BROKEN'))
    assert.ok(codes.has('SESSION_PREV_HASH_BROKEN'))
  } finally {
    ledger.close()
  }
})
