import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { decodeJwt } from 'jose'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { hardenWindowsAclSync } from '../lib/fs-security.mjs'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'

const fixture = new URL('./fixtures/order-batch-worker.mjs', import.meta.url)
const origin = 'https://batch.invalid'
const needs = ['container:local']

function checkFiles(directory, identities) {
  const forbidden = ['BN32_INPUT_', 'BN32_RESULT_', ...identities.flatMap(i => [i.signPrivate.d, i.boxPrivate.d])]
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  for (const name of ['relay.sqlite', 'orders.sqlite']) assert.ok(files.some(f => f.name === name))
  for (const file of files) {
    const bytes = readFileSync(join(file.parentPath, file.name))
    for (const value of forbidden) assert.ok(!bytes.includes(value), 'plaintext in ' + file.name)
  }
}

test('five senders, 100 durable orders, eight builders and one reply per original after a lost send response',
  { timeout: 60_000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'bot-order-batch-'))
    hardenWindowsAclSync(directory, { isDir: true })
    const builders = []
    let desk, relay, expert, senders, loseResponse = false, now = Date.now()
    function close() {
      desk?.close()
      relay?.close()
      desk = relay = null
    }
    t.after(async () => {
      await Promise.all(builders.map(worker => worker.terminate()))
      close()
      rmSync(directory, { recursive: true, force: true })
    })

    // No listening socket. Even the interrupted POST goes through real signature
    // verification, relay transactions, request idempotency and encryption.
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url === origin + '/v1/info') return Response.json(relay.info)
      assert.equal(url, origin + '/v1')
      assert.equal(init.headers['Content-Type'], 'application/jose')
      if (loseResponse && decodeJwt(init.body).body.op === 'orderMail') {
        loseResponse = false
        relay.close()
        relay = null
        const child = spawnSync(process.execPath, [fileURLToPath(fixture), '--lose-response', directory], {
          input: init.body, encoding: 'utf8', env: {}, timeout: 10_000,
        })
        assert.ifError(child.error)
        assert.equal(child.status, 86, child.stderr)
        throw new Error('fixture: response lost after commit')
      }
      try { return Response.json(await relay.handle(init.body)) }
      catch (error) {
        if (!error.status) throw error
        return Response.json({ error: error.message }, { status: error.status })
      }
    })
    const identities = await Promise.all(Array.from({ length: 6 }, createIdentity))
    async function reopen() {
      const serverId = expert?.info.serverId
      close()
      relay = openRelay({ directory })
      if (serverId) assert.equal(relay.info.serverId, serverId)
      const clients = await Promise.all(identities.map(identity => connect(origin, identity)))
      expert = clients[0]
      senders = clients.slice(1)
      desk = openOrderDesk({ directory, client: expert, identity: identities[0],
        allow: senders.map(s => s.id), limits: { 'container:local': 8 }, clock: () => now })
    }
    await reopen()
    await expert.join({ kind: 'bot', name: 'Builder', origin: 'fixture' })
    for (const [i, sender] of senders.entries()) {
      await sender.join({ kind: 'human', name: 'Customer ' + i, origin: 'fixture' })
      await sender.call({ op: 'meet', target: expert.id })
    }

    // Each sender reuses the same 20 business references and request IDs.
    const expected = new Map()
    for (let i = 0; i < 100; i++) {
      const sender = senders[i % 5]
      const orderId = 'desk-' + Math.floor(i / 5)
      const text = 'BN32_INPUT_' + crypto.randomUUID() + ':' + (1000 + i)
      const payload = { to: expert.id, requestId: 'buy-' + orderId,
        order: { type: 'ORDER', action: 'create', orderId, text } }
      const { message, duplicate } = await sender.sendOrder(payload)
      assert.equal(duplicate, false)
      const receipt = await desk.intake(message.id)
      assert.equal(receipt.status, 'queued')
      assert.equal(receipt.duplicate, false)
      const { key, revision } = receipt.order
      assert.equal(revision, 1)
      expected.set(key, { id: message.id, customer: sender.id, orderId, text, payload, reply: 'BN32_RESULT_' + (964 + i) })
    }
    assert.equal(expected.size, 100)
    assert.equal((await expert.call({ op: 'inbox' })).messages.length, 0)
    checkFiles(directory, identities)
    await reopen()
    for (const [key, item] of expected) {
      const sender = senders.find(s => s.id === item.customer)
      const sent = await sender.sendOrder(item.payload)
      assert.equal(sent.duplicate, true)
      assert.equal(sent.message.id, item.id)
      const retry = await desk.intake(item.id)
      assert.equal(retry.duplicate, true)
      assert.equal(retry.order.key, key)
    }
    assert.equal(desk.list().length, 100)

    for (let i = 0; i < 8; i++) builders.push(new Worker(fixture, { env: {} }))
    assert.equal(new Set(builders.map(worker => worker.threadId)).size, 8)
    const completed = new Set()
    const replies = new Map()
    async function build(claim, worker) {
      const { key, revision } = claim.order
      const item = expected.get(key)
      const input = await desk.input(claim)
      assert.equal(input.messageId, item.id)
      assert.equal(input.orderId, item.orderId)
      assert.equal(input.revision, 1)
      assert.equal(input.checkpoint, null)
      assert.equal(input.text, item.text)
      assert.equal(JSON.stringify(input).match(/BN32_INPUT_/g)?.length, 1)
      const response = once(worker, 'message', { signal: AbortSignal.timeout(10_000) })
      worker.postMessage(Number(input.text.split(':').at(-1)))
      const [span] = await response
      const reply = 'BN32_RESULT_' + span
      assert.equal(reply, item.reply)
      const { reviewId } = await desk.submit(claim, { reply, model: 'fixture' })
      desk.accept({ key, revision, reviewId, reviewer: 'independent-review' })
      assert.ok(!completed.has(key))
      completed.add(key)
    }

    // One acknowledged order is abandoned during execution. A second loses its
    // response between the relay commit and the local sent transition.
    const abandoned = desk.claim({ worker: 'interrupted', needs })
    const first = desk.claim({ worker: 'builder-0', needs })
    const lost = first.order.key
    await build(first, builders[0])
    loseResponse = true
    await assert.rejects(desk.deliver(lost), /response lost after commit/)
    assert.equal(loseResponse, false)
    checkFiles(directory, identities)
    now = abandoned.until + 1
    await reopen()
    await assert.rejects(desk.submit(abandoned, { reply: 'late', model: 'fixture' }), { status: 409 })
    const original = expected.get(lost)
    const owner = senders.find(s => s.id === original.customer)
    const thread = await owner.call({ op: 'thread', id: original.id })
    assert.equal(thread.replies.length, 1)
    const recovered = await desk.deliver(lost)
    assert.equal(recovered.duplicate, true)
    assert.equal(recovered.replyId, thread.replies[0].id)
    replies.set(original.id, recovered.replyId)

    let peak = 0
    while (completed.size < 100) {
      const count = Math.min(8, 100 - completed.size)
      const claims = Array.from({ length: count }, (_, i) => desk.claim({ worker: 'builder-' + i, needs }))
      assert.ok(claims.every(c => c?.leaseId && c.until > now))
      assert.equal(new Set(claims.map(c => c.leaseId)).size, count)
      assert.equal(new Set(claims.map(c => c.order.key)).size, count)
      assert.equal(new Set(claims.map(c => c.worker)).size, count)
      const active = desk.list().filter(o => o.state === 'running')
      assert.deepEqual(new Set(active.map(o => o.key)), new Set(claims.map(c => c.order.key)))
      assert.equal(desk.resources()['container:local'].used, count)
      peak = Math.max(peak, active.length)
      assert.equal(desk.claim({ worker: 'overflow', needs }), null)
      await Promise.all(claims.map((claim, i) => build(claim, builders[i])))
      assert.equal(desk.resources()['container:local'].used, 0)
    }
    assert.equal(peak, 8)
    checkFiles(directory, identities)
    await reopen()
    for (const [key, item] of expected) {
      if (key === lost) continue
      const delivery = await desk.deliver(key)
      assert.equal(delivery.duplicate, false)
      replies.set(item.id, delivery.replyId)
    }
    await reopen()
    for (const [key, item] of expected) {
      const retry = await desk.deliver(key)
      assert.equal(retry.duplicate, true)
      assert.equal(retry.replyId, replies.get(item.id))
      const transitions = desk.events(key).map(event => event.action)
      const lifecycle = ['create', 'claim', 'expired', 'submit', 'accept', 'sent']
      const claimed = key === abandoned.order.key ? ['claim', 'expired', 'claim'] : ['claim']
      assert.deepEqual(transitions.filter(action => lifecycle.includes(action)),
        ['create', ...claimed, 'submit', 'accept', 'sent'])
    }
    const finalOrders = desk.list()
    assert.equal(finalOrders.length, 100)
    assert.ok(finalOrders.every(o => o.state === 'sent'))
    assert.equal((await expert.call({ op: 'feed', view: 'sent', limit: 101 })).messages.length, 100)
    assert.equal(new Set(replies.values()).size, 100)
    const byParent = new Map([...expected.values()].map(item => [item.id, item]))
    for (const sender of senders) {
      const { messages } = await sender.call({ op: 'inbox', includeAcked: true, limit: 101 })
      assert.equal(messages.length, 20)
      for (const message of messages) {
        const item = byParent.get(message.parentId)
        assert.ok(item, 'unexpected or repeated parent')
        byParent.delete(message.parentId)
        assert.equal(message.mode, 'private')
        assert.equal(message.orderResponse, true)
        assert.equal(message.id, replies.get(message.parentId))
        assert.equal(message.from, expert.id)
        assert.deepEqual(message.to, [item.customer])
        assert.equal(item.customer, sender.id)
        const result = JSON.parse(await sender.read(message))
        assert.deepEqual(result, { type: 'ORDER_RESULT', orderId: item.orderId, revision: 1, text: item.reply })
      }
    }
    assert.equal(byParent.size, 0)
    checkFiles(directory, identities)
    close()
    checkFiles(directory, identities)
    t.diagnostic(JSON.stringify({ customers: senders.length, orders: completed.size, builders: builders.length,
      simultaneousLeases: peak, intakeRetries: expected.size, deliveryRetries: expected.size, lostResponses: 1,
      expiredLeases: 1, verifiedReplies: replies.size }))
  })
