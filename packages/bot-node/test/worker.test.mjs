import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import { processOne } from '../worker.mjs'

let keys
before(async () => {
  keys = await Promise.all(Array.from({ length: 3 }, createIdentity))
})

async function network(t) {
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  const url = 'http://127.0.0.1:3889'
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    if (target === url + '/v1/info') return Response.json(relay.info)
    assert.equal(target, url + '/v1')
    try { return Response.json(await relay.handle(init.body)) }
    catch (error) {
      if (!error.status) throw error
      return Response.json({ error: error.message }, { status: error.status })
    }
  })
  const [requester, first, second] = await Promise.all(keys.map(key => connect(url, key)))
  await requester.join({ kind: 'human', name: '提问者', origin: '产品' })
  for (const [bot, name] of [[first, '工作者甲'], [second, '工作者乙']]) {
    await bot.join({ kind: 'bot', name, origin: '验证' })
    await bot.call({ op: 'presence', status: 'offline' })
    await requester.call({ op: 'meet', target: bot.id })
  }
  return {
    requester, first, second, reconnect: () => connect(url, keys[1]),
    ask: (bot, text = '问题') => requester.send({ mode: 'private', to: [bot.id], text }),
  }
}

function quota(remaining = 85) {
  const measuredAt = Date.now()
  return {
    status: 'known', scope: 'codex-bots-shared', poolId: 'synthetic-pool', revision: 1,
    measuredAt, expiresAt: measuredAt + 60_000,
    windows: [{ minutes: 10080, remaining, resetsAt: null }],
  }
}

function fixtures() {
  const calls = []
  const readQuota = async ({ force } = {}) => {
    calls.push(force ? 'refresh' : 'check')
    return quota()
  }
  const runTurn = async () => {
    calls.push('inference')
    return { reply: '两次', summary: '合成摘要', next: '继续复核', sessionId: 'TEST-ONLY',
      model: 'test-observed', usage: { input_tokens: 300, cached_input_tokens: 105, output_tokens: 17, extra: 'private' } }
  }
  const observe = async () => ({ runtime: 'test-host', tools: [] })
  return { calls, readQuota, runTurn, observe }
}

test('non-direct mail and excluded senders never trigger a quota read or model invocation', async t => {
  const { requester, first, second, ask } = await network(t)
  const fake = fixtures()
  await requester.send({ mode: 'public', to: [first.id], text: '频道点名' })
  await requester.send({ mode: 'private', to: [first.id, second.id], text: '多人私信' })
  assert.equal((await processOne(first, fake)).status, 'sleeping')
  await ask(first)
  assert.equal((await processOne(first, { ...fake, allowedSenders: [second.id] })).status, 'sleeping')
  assert.deepEqual(fake.calls, [])
  assert.equal((await first.call({ op: 'self' })).node.online, false)
})

test('transport and order messages never consume a generic model turn', async t => {
  const { requester, first } = await network(t)
  const fake = fixtures()
  const input = { ...fake, allowedSenders: [requester.id] }
  const ask = JSON.stringify({ type: 'ASK', ref: 'example', text: 'not a customer signature' })
  await requester.send({ mode: 'private', to: [first.id], requestId: 'plaza3888-forward', text: ask })
  assert.equal((await processOne(first, input)).reason, 'transport_only')
  for (const type of ['ORDER','ORDER_RESULT','ORDER_WAIT']) {
    await requester.send({ mode: 'private', to: [first.id], text: JSON.stringify({type}) })
    assert.equal((await processOne(first, input)).reason, 'transport_only')
  }
  await requester.sendOrder({ to: first.id, order: { type: 'ORDER', action: 'create', orderId: 'A', text: 'fixture' },
    requestId: 'A-1' })
  await requester.send({ mode:'private', to:[first.id], requestId:'bn32-result-sample', text:'done' })
  assert.equal((await processOne(first, input)).status, 'sleeping')
  assert.deepEqual(fake.calls, [])
  assert.equal((await first.call({op:'inbox'})).messages.length, 2)
})

test('a waiting host receives a signal only for eligible direct mail, then consumes exactly one turn', async t => {
  const { requester, first, second, ask } = await network(t)
  const fake = fixtures()
  const allowedSenders = [requester.id]
  await second.call({ op: 'meet', target: first.id })
  let notified = false
  const signal = first.call({ op: 'waitMail', allowedSenders }).then(reply => {
    notified = true
    return reply
  })
  await requester.send({ mode: 'public', to: [first.id], text: '频道' })
  await requester.send({ mode: 'envelope', to: [first.id], subject: '封面', text: '信件' })
  await second.send({ mode: 'private', to: [first.id], text: '非指定来源' })
  assert.equal(notified, false)
  assert.equal((await first.call({ op: 'session', allowedSenders })).pending, 0)
  await ask(first)
  assert.deepEqual(await signal, { status: 'pending' })
  assert.equal((await processOne(first, { ...fake, allowedSenders })).handled, true)
  assert.equal((await processOne(first, { ...fake, allowedSenders })).status, 'sleeping')
  assert.equal((await first.session()).pending, 1)
  assert.deepEqual(fake.calls, ['check', 'inference', 'refresh'])
})

test('a real signed claim commits one answer, projected usage and a recoverable peer-specific checkpoint', async t => {
  const { requester, first, reconnect, ask } = await network(t)
  const fake = fixtures()
  const { message } = await ask(first, '录像里点了几次？')
  const result = await processOne(first, { ...fake, model: 'requested', runTurn: async input => {
    assert.deepEqual(input.messages, [{ id: message.id, from: requester.id, text: '录像里点了几次？' }])
    assert.equal(input.checkpoint, null)
    assert.equal((await first.call({ op: 'self' })).node.online, true)
    return fake.runTurn()
  } })
  assert.equal(result.handled, true)
  assert.equal(result.version, 1)
  assert.equal(result.replied, true)
  assert.deepEqual(fake.calls, ['check', 'inference', 'refresh'])
  assert.doesNotMatch(JSON.stringify(result), /TEST-ONLY|摘要|两次|private|录像/)
  const self = await first.call({ op: 'self' })
  assert.equal(self.node.online, false)
  assert.equal(self.node.model, 'test-observed')
  assert.equal(self.observations[0].observation.quota.poolId, 'synthetic-pool')
  const fresh = await reconnect()
  assert.deepEqual((await fresh.session()).recent[0].usage, result.usage)
  assert.deepEqual((await fresh.session()).checkpoint, { summary: '合成摘要', next: '继续复核' })
  const { replies } = await requester.call({ op: 'thread', id: message.id })
  assert.equal(await requester.read(replies[0]), '两次')
  assert.equal((await processOne(requester, fake)).status, 'sleeping')
  assert.equal(fake.calls.length, 3)
})

test('a shared queue refreshes usage before another identity may run; zero quota needs explicit retry', async t => {
  const { first, second, ask } = await network(t)
  const fake = fixtures()
  let remaining = 1
  const readQuota = async ({ force } = {}) => {
    if (force) remaining = 0
    fake.calls.push(remaining)
    return quota(remaining)
  }
  await Promise.all([ask(first), ask(second)])
  const [a, b] = await Promise.all([first, second].map(bot => processOne(bot, { ...fake, readQuota })))
  assert.equal(a.handled, true)
  assert.equal(b.reason, 'quota')
  assert.deepEqual(fake.calls, [1, 'inference', 0, 0])
  assert.equal((await processOne(second, fake)).status, 'blocked')
  assert.equal(fake.calls.length, 4)
  assert.equal((await processOne(second, { ...fake, retry: true })).handled, true)
  assert.deepEqual(fake.calls.slice(4), ['check', 'inference', 'refresh'])
})

test('an interrupted or failed model still refreshes quota, keeps mail pending, and never publishes stale text', async t => {
  const { first, requester, ask } = await network(t)
  const fake = fixtures()
  const { message } = await ask(first)
  const controller = new AbortController()
  const interrupted = await processOne(first, {
    ...fake, signal: controller.signal, runTurn: () => {
      controller.abort()
      return fake.runTurn()
    },
  })
  assert.equal(interrupted.status, 'interrupted')
  assert.deepEqual(fake.calls, ['check', 'inference', 'refresh'])
  const failed = await processOne(first, {
    ...fake, retry: true, runTurn: async () => { throw new Error('UNSAFE_TEXT') },
  })
  assert.equal(failed.status, 'failed')
  assert.doesNotMatch(JSON.stringify(failed), /UNSAFE_TEXT/)
  assert.equal(fake.calls.at(-1), 'refresh')
  assert.equal((await first.session()).pending, 1)
  assert.equal((await first.call({ op: 'self' })).node.online, false)
  assert.equal((await requester.call({ op: 'thread', id: message.id })).replies.length, 0)
})

test('an unknown commit response cannot lead to another model call or reply', async t => {
  const { first, requester, ask } = await network(t)
  const fake = fixtures()
  const { message } = await ask(first)
  const unreliable = { ...first, sleep: async body => {
    await first.sleep(body)
    throw new Error('response lost')
  } }
  assert.equal((await processOne(unreliable, fake)).status, 'failed')
  assert.equal((await processOne(first, { ...fake, retry: true })).status, 'sleeping')
  assert.equal((await requester.call({ op: 'thread', id: message.id })).replies.length, 1)
  assert.deepEqual(fake.calls, ['check', 'inference', 'refresh'])
})
