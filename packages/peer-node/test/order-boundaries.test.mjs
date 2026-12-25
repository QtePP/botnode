import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { hardenWindowsAclSync } from '../lib/fs-security.mjs'
import { createIdentity, publicIdentity, seal, unseal } from '../web/identity.js'

const now = 1_800_000_000_000
const quota = {
  status: 'known', scope: 'codex-bots-shared', poolId: 'fixture-pool', revision: 1,
  measuredAt: now, expiresAt: now + 60_000,
  windows: [{ minutes: 300, remaining: 40, resetsAt: null }],
}
const desktop = ['inference', 'screen:main']
const lesson = { condition: 'unclear_dimensions', action: 'confirm_dimensions' }

// Only the mailbox and quota provider are fixtures. The desk owns the actual
// order transactions, protected input, checkpoints, results and handbook.
async function fixture(t, clock = () => now) {
  const directory = mkdtempSync(join(tmpdir(), 'bot-order-boundaries-'))
  hardenWindowsAclSync(directory, { isDir: true })
  let desk
  t.after(() => {
    desk?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const identity = await createIdentity()
  const messages = new Map()
  const revoked = new Set()
  const client = {
    id: identity.id, info: { serverId: 'fixture' },
    read: message => unseal(message.sealed, identity),
    call({ op, id }) {
      assert.ok(messages.has(id))
      if (op === 'message') return { message: messages.get(id) }
      assert.equal(op, 'ack')
      return {}
    },
  }
  const reopen = () => {
    desk?.close()
    desk = openOrderDesk({ directory, client, identity, clock,
      allow: ['alice', 'bob'], authorize: from => !revoked.has(from),
      limits: { inference: 2, 'screen:main': 1, 'container:local': 1 } })
    return desk
  }
  async function receive(from, orderId, text, change = {}) {
    const id = crypto.randomUUID()
    const raw = JSON.stringify({ type: 'ORDER', action: 'create', orderId, text, ...change })
    messages.set(id, { id, from, channel: 'fixture', mode: 'private', orderRequest:true, to: [identity.id],
      sealed: await seal(raw, [publicIdentity(identity)]) })
    return (await desk.intake(id)).order
  }
  return { desk: reopen(), receive, revoked, reopen, directory }
}

test('waiting and failed orders return all resources without releasing a different order', async t => {
  const { desk, receive } = await fixture(t)
  const a = await receive('alice', 'A', 'desk')
  const b = await receive('alice', 'B', 'table')
  const c = await receive('bob', 'C', 'shelf')
  const claim = { worker: 'builder', key: a.key, needs: desktop, quota }
  const idle = desk.resources()
  for (const [sample, reason] of [
    [null, /未知/], [{ ...quota, expiresAt: now }, /过期/],
    [{ ...quota, windows: [{ ...quota.windows[0], remaining: 0 }] }, /耗尽/],
  ]) {
    assert.equal(desk.claim({ ...claim, quota: sample }), null)
    assert.match(desk.denial(), reason)
    assert.deepEqual(desk.resources(), idle)
  }
  const first = desk.claim(claim)
  assert.equal(desk.claim({ ...claim, key: b.key }), null)
  assert.match(desk.denial(), /screen:main/)
  const independent = desk.claim({ ...claim, key: c.key, needs: ['inference', 'container:local'] })
  assert.equal(desk.resources().inference.used, 2)
  const waiting = await desk.wait(first, { summary: 'fixture-summary' })
  assert.equal(waiting.state, 'waiting')
  const held = desk.resources()
  assert.equal(held.inference.used, 1)
  assert.equal(held['container:local'].used, 1)
  assert.equal(held['screen:main'].used, 0)
  const runtime = {
    needs: desktop, readQuota: () => quota,
    run() {
      assert.equal(desk.resources()['screen:main'].used, 1)
      assert.throws(() => desk.release(first), { status: 409 })
      throw Error('fixture-failure')
    },
  }
  await assert.rejects(desk.execute({ key: b.key, worker: 'other', runtime }), /fixture-failure/)
  assert.deepEqual(desk.resources(), held)
  assert.equal(desk.list().find(o => o.key === b.key).state, 'queued')
  desk.release(independent)
  assert.deepEqual(desk.resources(), idle)
})

test('revocation during execution stops publication and frees the screen for another customer', async t => {
  const { desk, receive, revoked } = await fixture(t)
  const a = await receive('alice', 'same', 'desk')
  const b = await receive('bob', 'same', 'table')
  const idle = desk.resources()
  const runtime = {
    needs: desktop, readQuota: () => quota,
    run() {
      assert.equal(desk.resources()['screen:main'].used, 1)
      revoked.add('alice')
      return { reply: 'late' }
    },
  }
  await assert.rejects(desk.execute({ key: a.key, worker: 'a', runtime }), { status: 403 })
  assert.deepEqual(desk.resources(), idle)
  assert.equal(desk.claim({ key: a.key, worker: 'a', needs: desktop, quota }), null)
  const other = desk.claim({ key: b.key, worker: 'b', needs: desktop, quota })
  assert.equal((await desk.input(other)).text, 'table')
  desk.release(other)
})

test('a stalled driver cannot renew a cancelled lease or release its successor', async t => {
  let time = now
  const { desk, receive } = await fixture(t, () => time)
  const a = await receive('alice', 'A', 'desk')
  const b = await receive('bob', 'B', 'table')
  t.mock.timers.enable({ apis: ['setInterval'] })
  const controller = new AbortController()
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const runtime = {
    needs: ['screen:main'], readQuota: () => null,
    run() { started.resolve(); return pending.promise },
  }
  const task = desk.execute({ key: a.key, worker: 'a', runtime, signal: controller.signal })
  await started.promise
  let successor
  try {
    controller.abort()
    for (let i = 0; i < 3; i++) {
      time += 40_000
      t.mock.timers.tick(40_000)
    }
    successor = desk.claim({ key: b.key, worker: 'b', needs: runtime.needs })
    assert.ok(successor, 'the initial 120s lease should have expired')
  } finally {
    pending.resolve({ reply: 'late' })
    await assert.rejects(task, { name: 'AbortError' })
  }
  assert.equal(desk.resources()['screen:main'].used, 1)
  desk.release(successor)
})

test('a tool failure after revocation frees capacity but retains its unresolved intent', async t => {
  const { desk, receive, revoked } = await fixture(t)
  const a = await receive('alice', 'A', 'desk')
  const b = await receive('bob', 'B', 'table')
  const idle = desk.resources()
  const claim = desk.claim({ key: a.key, worker: 'a', needs: desktop, quota })
  let intent
  await assert.rejects(desk.effect(claim, 'build', async id => {
    intent = id
    revoked.add('alice')
    assert.throws(() => desk.renew(claim), { status: 403 })
    assert.throws(() => desk.release({ ...claim, worker: 'b' }), { status: 409 })
    throw Error('lost-receipt')
  }), /lost-receipt/)
  assert.deepEqual(desk.resources(), idle)
  const other = desk.claim({ key: b.key, worker: 'b', needs: desktop, quota })
  assert.equal(other.order.key, b.key)
  await assert.rejects(desk.reconcile(a, () => assert.fail('revoked lookup')), { status: 403 })
  revoked.clear()
  assert.equal(desk.list().find(o => o.key === a.key).state, 'blocked')
  assert.equal(desk.claim({ key: a.key, worker: 'a', needs: [] }), null)
  await desk.reconcile(a, (id, step) => {
    assert.equal(id, intent)
    assert.equal(step, 'build')
    return 'applied'
  })
  desk.release(other)
  const retry = desk.claim({ key: a.key, worker: 'a', needs: desktop, quota })
  assert.deepEqual(await desk.effect(retry, 'build', () => assert.fail('duplicate tool call')),
    { id: intent, duplicate: true })
  desk.release(retry)
})

test('same business ID, two customers, one reviewed lesson and a pinned edition across restart', async t => {
  const { desk, receive, revoked, reopen, directory } = await fixture(t)
  const a = await receive('alice', 'same', 'PRIVATE_ALICE')
  const b = await receive('bob', 'same', 'PRIVATE_BOB')
  assert.notEqual(a.key, b.key)
  const claim = { worker: 'author', needs: [] }
  const first = desk.claim({ ...claim, key: a.key })
  const paused = await desk.wait(desk.claim({ ...claim, key: b.key }), { summary: 'PRIVATE_CHECKPOINT' })
  const proposal = { key: a.key, revision: 1, worker: 'author', lesson }
  const draft = await desk.submit(first, { reply: 'PRIVATE_RESULT' })
  assert.throws(() => desk.propose(proposal), { status: 403 })
  desk.accept({ key: a.key, revision: 1, reviewId: draft.reviewId, reviewer: 'checker' })
  assert.throws(() => desk.propose({ ...proposal, worker: 'other' }), { status: 403 })
  assert.throws(() => desk.propose({ ...proposal, lesson: { ...lesson, credential: 'PRIVATE_TOKEN' } }),
    { status: 400 })
  const pending = desk.propose(proposal)
  const decision = { id: pending.id, reviewer: 'reader', accept: true }
  assert.throws(() => desk.decide({ ...decision, reviewer: 'author' }), { status: 403 })
  revoked.add('alice')
  assert.throws(() => desk.decide(decision), { status: 403 })
  assert.deepEqual(desk.handbook(), { version: 0, lessons: [] })
  revoked.clear()
  assert.equal(desk.decide(decision).version, 1)
  const next = reopen()
  assert.equal(next.decide(decision).duplicate, true)
  const resumed = await receive('bob', 'same', 'PRIVATE_CONFIRM',
    { action: 'resume', revision: 1, waitId: paused.waitId })
  assert.equal(resumed.key, b.key)
  const old = next.claim({ ...claim, key: b.key })
  const input = await next.input(old)
  assert.deepEqual(input.handbook, { version: 0, lessons: [] })
  assert.equal(input.checkpoint.summary, 'PRIVATE_CHECKPOINT')
  assert.match(input.text, /PRIVATE_BOB[\s\S]*PRIVATE_CONFIRM/)
  assert.doesNotMatch(JSON.stringify(input), /PRIVATE_ALICE|PRIVATE_RESULT|PRIVATE_TOKEN/)
  const updated = await next.submit(old, { reply: 'PRIVATE_OTHER' })
  next.accept({ key: b.key, revision: 1, reviewId: updated.reviewId, reviewer: 'checker' })
  const second = next.propose({ ...proposal, key: b.key })
  assert.notEqual(second.id, pending.id)
  assert.equal(next.decide({ ...decision, id: second.id }).version, 1)
  const c = await receive('alice', 'new', 'shelf')
  const fresh = await next.input(next.claim({ ...claim, key: c.key }))
  assert.deepEqual(fresh.handbook, { version: 1, lessons: [lesson] })
  assert.doesNotMatch(JSON.stringify([fresh, next.snapshot()]), /PRIVATE_/)
  for (const file of readdirSync(directory)) {
    assert.equal(readFileSync(join(directory, file)).includes('PRIVATE_'), false, file)
  }
})
