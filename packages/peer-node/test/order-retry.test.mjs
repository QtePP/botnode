import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { hardenWindowsAclSync } from '../lib/fs-security.mjs'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const order = { type: 'ORDER', action: 'create', orderId: 'A', text: 'fixture desk' }
const text = JSON.stringify(order)

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bot-order-retry-'))
  hardenWindowsAclSync(directory, { isDir: true })
  const relay = openRelay({ directory: ':memory:' })
  const desks = []
  const closeDesks = () => { while (desks.length) desks.pop().close() }
  t.after(() => {
    closeDesks()
    relay.close()
    rmSync(directory, { recursive: true, force: true })
  })
  // Exercise signed requests and the relay projection without opening a socket.
  const origin = 'https://order-retry.invalid'
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === origin + '/v1/info') return Response.json(relay.info)
    assert.equal(url, origin + '/v1')
    try { return Response.json(await relay.handle(options.body)) }
    catch (error) {
      if (!error.status) throw error
      return Response.json({ error: error.message }, { status: error.status })
    }
  })
  const identity = await createIdentity()
  const expert = await connect(origin, identity)
  const customer = await connect(origin, await createIdentity())
  await expert.join({ kind: 'bot', name: 'Builder', origin: 'fixture' })
  await customer.join({ kind: 'bot', name: 'Customer', origin: 'fixture' })
  await customer.call({ op: 'meet', target: expert.id })
  await expert.call({ op: 'meet', target: customer.id })
  const open = (client = expert, authorize) => {
    const desk = openOrderDesk({ directory, identity, client, allow: [customer.id], authorize })
    desks.push(desk)
    return desk
  }
  const desk = open()
  const send = requestId => customer.send({ mode: 'private', to: [expert.id], requestId, text })
  async function create() {
    const { message } = await send('bn32-order-fixture')
    return (await desk.intake(message.id)).order
  }
  return { desk, open, expert, customer, send, create, closeDesks, directory }
}

test('renamed and original order IDs share an outbox and neither wakes ordinary chat', async t => {
  const { expert, customer, send, desk } = await fixture(t)
  const old = await send('bn32-order-before')
  const retry = await customer.sendOrder({ to: expert.id, order, requestId: 'before' })
  assert.ok(retry.duplicate)
  assert.equal(retry.message.id, old.message.id)
  const created = await send('pn32-result-after')
  const legacyRetry = await send('bn32-result-after')
  assert.equal(legacyRetry.message.id, created.message.id)
  assert.equal(created.message.orderResponse, true)
  assert.equal((await expert.wake()).status, 'sleeping')
  assert.equal((await desk.intake(created.message.id)).status, 'ignored')
  for (const requestId of ['pn32-order-x', ' bn32-order-x', ' pn32-result-x ']) {
    await assert.rejects(customer.call({ op: 'send', requestId }), /专用投递/)
  }
  const result = await desk.intake(retry.message.id)
  assert.ok(result.order)
  assert.equal((await desk.intake(old.message.id)).duplicate, true)
  assert.equal(desk.list().length, 1)
})

test('a regular letter cannot also be processed by the order desk', async t => {
  const { desk, expert, customer, send } = await fixture(t)
  const { message } = await send('buy-A')
  const turn = await expert.wake({ allowedSenders: [customer.id] })
  assert.equal((await desk.intake(message.id)).status, 'ignored')
  if (turn.status === 'active') {
    assert.equal(turn.message.id, message.id)
    await expert.sleep({ token: turn.token, checkpoint: { summary: 'fixture' }, reply: 'received' })
  }
  assert.deepEqual(desk.list(), [])
})

test('an automatic session reply containing a complete order is still a reply', async t => {
  const { desk, expert, customer } = await fixture(t)
  await expert.send({ mode: 'private', to: [customer.id], text: 'fixture' })
  const turn = await customer.wake()
  assert.equal(turn.status, 'active')
  const { replyId } = await customer.sleep({ token: turn.token, checkpoint: { summary: 'fixture' }, reply: text })
  assert.equal((await desk.intake(replyId)).status, 'ignored')
  assert.deepEqual(desk.list(), [])
})

test('one explicit assignment survives duplicate sends and an ACK outage without a generic wake', async t => {
  const { desk, open, expert, customer } = await fixture(t)
  const request = { to: expert.id, order, requestId: 'ref' }
  const { message } = await customer.sendOrder(request)
  const retry = await customer.sendOrder(request)
  assert.equal(retry.duplicate, true)
  assert.equal(retry.message.id, message.id)
  const wake = () => expert.wake({ allowedSenders: [customer.id] })
  assert.equal((await wake()).status, 'sleeping')
  const disconnected = open({ ...expert, call(body) {
    if (body.op === 'ack') throw Error('fixture ACK outage')
    return expert.call(body)
  } })
  await assert.rejects(disconnected.intake(message.id), /fixture ACK outage/)
  assert.equal((await wake()).status, 'sleeping')
  assert.equal(await desk.recoverAcks(), 1)
  assert.equal((await desk.intake(message.id)).duplicate, true)
  assert.equal(desk.list().length, 1)
  assert.equal((await expert.call({ op: 'inbox' })).messages.length, 0)
})

test('an older relay without an explicit assignment marker cannot grant execution', async t => {
  const { open, expert, send } = await fixture(t)
  const { message } = await send('plaza3888-fixture')
  const legacy = open({ ...expert, async call(body) {
    const result = await expert.call(body)
    if (body.op === 'message') {
      const { id, from, to, mode, sealed, channel, parentId } = result.message
      return { message: { id, from, to, mode, sealed, channel, parentId } }
    }
    return result
  } })
  assert.equal((await legacy.intake(message.id)).status, 'ignored')
  assert.deepEqual(legacy.list(), [])
})

test('the client refuses an older relay before sending an assignment', async t => {
  const { customer, expert } = await fixture(t)
  delete customer.info.orderProtocol
  await assert.rejects(customer.sendOrder({ to: expert.id, order, requestId: 'ref' }), /升级/)
  assert.equal((await expert.call({ op: 'inbox', includeAcked: true })).messages.length, 0)
})

test('a revoked sender receives no recovered ACK until authorized again', async t => {
  const { expert, send, open } = await fixture(t)
  const { message } = await send('bn32-order-recover')
  const disconnected = open({ ...expert, call(body) {
    if (body.op === 'ack') throw Error('fixture ACK outage')
    return expert.call(body)
  } })
  await assert.rejects(disconnected.intake(message.id), /fixture ACK outage/)
  let allowed = false
  const restored = open(expert, () => allowed)
  assert.equal(await restored.recoverAcks(), 0)
  assert.equal((await expert.call({ op: 'inbox' })).messages.length, 1)
  allowed = true
  assert.equal(await restored.recoverAcks(), 1)
  assert.equal(await restored.recoverAcks(), 0)
})

test('a reply exceeding the encoded wire limit can be corrected before review', async t => {
  const { desk, create } = await fixture(t)
  const { key } = await create()
  const claim = desk.claim({ key, worker: 'builder', needs: [] })
  await assert.rejects(desk.submit(claim, { reply: '\u0001'.repeat(1500) }), { status: 400 })
  const result = await desk.submit(claim, { reply: 'x'.repeat(1600) })
  desk.accept({ ...result, reviewer: 'inspector' })
  assert.equal((await desk.deliver(key)).duplicate, false)
})

test('review of a returned draft cannot accept or return its replacement at the same revision', async t => {
  const { desk, open, create } = await fixture(t)
  const { key, revision } = await create()
  const claim = () => desk.claim({ key, worker: 'builder', needs: [] })
  const first = await desk.submit(claim(), { reply: 'first' })
  const stale = { key, revision, reviewId: (await desk.inspect(key)).reviewId, reviewer: 'inspector' }
  assert.ok(first.reviewId)
  assert.equal(stale.reviewId, first.reviewId)
  desk.return({ ...stale, reviewer: 'other' })
  const second = await desk.submit(claim(), { reply: 'second' })
  assert.equal(second.revision, revision)
  assert.notEqual(second.reviewId, first.reviewId)
  const peer = open()
  assert.throws(() => peer.accept(stale), { status: 409 })
  assert.throws(() => peer.return(stale), { status: 409 })
  const inspected = await peer.inspect(key)
  assert.equal(inspected.reply, 'second')
  assert.equal(inspected.reviewId, second.reviewId)
  assert.equal(peer.accept({ ...stale, reviewId: inspected.reviewId }).state, 'ready')
})

test('a late absent lookup cannot clear a second uncertain attempt with the same business ID', async t => {
  const { desk, open, create } = await fixture(t)
  const a = await create()
  const other = open()
  const args = { key: a.key, worker: 'builder', needs: [] }
  let businessId, applied = 0
  await assert.rejects(desk.effect(desk.claim(args), 'cut', id => {
    businessId = id
    throw Error('fixture not applied')
  }), /fixture not applied/)
  // The slow reader takes its snapshot first. A second host finishes its
  // lookup, retries the tool and loses the receipt before that snapshot returns.
  const late = desk.reconcile(a, async id => {
    assert.equal(id, businessId)
    await other.reconcile(a, () => 'absent')
    await assert.rejects(other.effect(other.claim(args), 'cut', retryId => {
      assert.equal(retryId, businessId)
      applied++
      throw Error('fixture lost receipt')
    }), /fixture lost receipt/)
    return 'absent'
  })
  await assert.rejects(late, { status: 409 })
  assert.equal(applied, 1)
  assert.equal(desk.list()[0].state, 'blocked')
  assert.equal(desk.claim(args), null)
  await desk.reconcile(a, id => {
    assert.equal(id, businessId)
    return 'applied'
  })
  const claim = desk.claim(args)
  const result = await desk.effect(claim, 'cut', () => assert.fail('repeated tool invocation'))
  assert.deepEqual(result, { id: businessId, duplicate: true })
  desk.release(claim)
})

test('migration preserves a pending review and an unresolved effect in the same host file', async t => {
  const { desk, create, customer, expert, directory, closeDesks, open } = await fixture(t)
  const a = await create()
  const { message } = await customer.sendOrder({ to: expert.id, requestId: 'B', order: { ...order, orderId: 'B' } })
  const b = (await desk.intake(message.id)).order
  const args = { worker: 'builder', needs: [] }
  const draft = await desk.submit(desk.claim({ ...args, key: a.key }), { reply: 'preserved' })
  let businessId
  await assert.rejects(desk.effect(desk.claim({ ...args, key: b.key }), 'cut', id => {
    businessId = id
    throw Error('fixture lost receipt')
  }), /fixture lost receipt/)
  closeDesks()
  // Recreate the pilot layout using only the temporary fixture database.
  const pilot = new DatabaseSync(join(directory, 'orders.sqlite'))
  try { pilot.exec('ALTER TABLE orders DROP COLUMN reviewId; ALTER TABLE order_effects DROP COLUMN attempt') }
  finally { pilot.close() }
  const restored = open()
  const inspected = await restored.inspect(a.key)
  assert.equal(inspected.reply, 'preserved')
  assert.ok(inspected.reviewId)
  assert.throws(() => restored.accept({ ...draft, reviewer: 'inspector' }), { status: 409 })
  restored.accept({ ...inspected, reviewer: 'inspector' })
  await restored.reconcile(b, id => {
    assert.equal(id, businessId)
    return 'applied'
  })
  const retry = restored.claim({ ...args, key: b.key })
  const effect = await restored.effect(retry, 'cut', () => assert.fail('repeated tool invocation'))
  assert.deepEqual(effect, { id: businessId, duplicate: true })
  restored.release(retry)
})
