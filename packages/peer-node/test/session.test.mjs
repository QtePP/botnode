import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { openRelay } from '../lib/relay.mjs'
import { connect } from '../web/client.js'
import { createIdentity, publicIdentity, seal, unseal } from '../web/identity.js'

let alice, worker, bob
before(async () => {
  [alice, worker, bob] = await Promise.all(Array.from({ length: 3 }, createIdentity))
})

async function setup(t) {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  let tick = 0
  const relay = openRelay({ directory: ':memory:', clock: () => {
    const at = now
    now += tick
    return at
  } })
  t.after(() => relay.close())
  const url = 'http://127.0.0.1:3889'
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    if (endpoint === url + '/v1/info') return Response.json(relay.info)
    assert.equal(endpoint, url + '/v1')
    assert.equal(init.headers['Content-Type'], 'application/jose')
    try {
      return Response.json(await relay.handle(init.body))
    } catch (error) {
      if (!error.status) throw error
      return Response.json({ error: error.message }, { status: error.status })
    }
  })
  const reconnect = () => connect(url, structuredClone(worker))
  const a = await connect(url, alice)
  const bot = await reconnect()
  const b = await connect(url, bob)
  await a.join({ name: '甲', kind: 'human', origin: '现场' })
  await bot.join({ name: '校对员', kind: 'bot', origin: '设备组' })
  await b.join({ name: '乙', kind: 'bot', origin: '云端' })
  await a.call({ op: 'meet', target: bot.id })
  await a.call({ op: 'meet', target: b.id })
  await b.call({ op: 'meet', target: bot.id })
  return { a, bot, b, reconnect, advance(ms) { now += ms }, setTick(ms) { tick = ms } }
}

const checkpoint = { summary: '甲的专属记录', next: '复核第二帧' }

test('only a single, unhandled private delivery wakes a session, including a two-person channel', async t => {
  const { a, bot, b } = await setup(t)
  const { channel } = await a.call({ op: 'group', name: '共同复核', members: [bot.id, b.id] })
  await a.send({ mode: 'public', text: '公开广播' })
  await a.send({ mode: 'public', to: [bot.id], text: '@校对员 公开点名' })
  await a.send({ mode: 'envelope', to: [bot.id], subject: '公开封面', text: '封内记录' })
  await a.send({ mode: 'private', to: [bot.id, b.id], text: '同时私信两位' })
  await a.send({ mode: 'private', channel: channel.id, to: [bot.id, b.id], text: '群内讨论' })
  const handled = await a.send({ mode: 'private', to: [bot.id], text: '已经自行处理' })
  await bot.call({ op: 'ack', id: handled.message.id })
  assert.equal((await bot.session()).pending, 0)
  assert.equal((await bot.wake()).status, 'sleeping')
  const pair = await a.call({ op: 'pair', target: bot.id })
  const { message } = await a.send({ mode: 'private', channel: pair.channel.id, to: [bot.id], text: '待核对' })
  assert.equal((await bot.wake({ allowedSenders: [b.id] })).status, 'sleeping')
  assert.equal((await bot.session()).pending, 1)
  const turn = await bot.wake({ allowedSenders: [a.id] })
  assert.equal(turn.message.id, message.id)
  assert.equal(turn.message.text, '待核对')
  assert.deepEqual(turn.message.to, [bot.id])
  const result = await bot.sleep({ token: turn.token, checkpoint, reply: '核对完毕' })
  assert.equal(result.status, 'sleeping')
  const { replies } = await a.call({ op: 'thread', id: message.id })
  assert.equal(await a.read(replies[0]), '核对完毕')
  assert.equal((await a.wake()).status, 'sleeping')
  assert.ok((await a.call({ op: 'inbox' })).messages.some(m => m.id === result.replyId))
})

test('an earlier disallowed sender cannot block eligible mail and a deferred sender keeps FIFO order', async t => {
  const { a, bot, b } = await setup(t)
  const first = await b.send({ mode: 'private', to: [bot.id], text: '暂不处理' })
  const allowed = { allowedSenders: [a.id] }
  const second = await a.send({ mode: 'private', to: [bot.id], text: '先处理我' })
  const third = await a.send({ mode: 'private', to: [bot.id], text: '等上一封处理完' })
  assert.equal((await bot.wake({ allowedSenders: [] })).status, 'sleeping')
  const claim = await bot.wake(allowed)
  assert.equal(claim.message.id, second.message.id)
  await bot.defer(claim.token, 'runtime')
  assert.equal((await bot.wake(allowed)).status, 'blocked')
  const retry = await bot.wake({ ...allowed, retry: true })
  assert.equal(retry.message.id, second.message.id)
  await bot.sleep({ token: retry.token, checkpoint })
  const next = await bot.wake(allowed)
  assert.equal(next.message.id, third.message.id)
  assert.deepEqual(next.checkpoint, checkpoint)
  await bot.sleep({ token: next.token, checkpoint })
  assert.equal((await bot.wake(allowed)).status, 'sleeping')
  const pending = await bot.wake({ allowedSenders: [b.id] })
  assert.equal(pending.message.id, first.message.id)
  assert.equal(pending.checkpoint, null)
})

test('a concurrent claim has one winner, sleep atomically saves one answer, receipt, checkpoint and usage', async t => {
  const { a, bot, b, reconnect } = await setup(t)
  const { message } = await a.send({ mode: 'private', to: [bot.id], text: '复测第一帧' })
  const second = await reconnect()
  const claims = await Promise.all([bot.wake(), second.wake()])
  assert.deepEqual(claims.map(c => c.status).sort(), ['active', 'busy'])
  const { token } = claims.find(c => c.status === 'active')
  await assert.rejects(b.defer(token, 'interrupted'), { status: 404 })
  await assert.rejects(b.sleep({ token, checkpoint }), { status: 404 })
  await assert.rejects(bot.call({ op: 'sleep', token, checkpoint }), { status: 400 })
  const shared = await seal('错误的收件人', [publicIdentity(worker), publicIdentity(alice)])
  await assert.rejects(bot.call({ op: 'sleep', token, checkpoint: shared }), { status: 400 })
  const privateMemory = await seal(JSON.stringify(checkpoint), [publicIdentity(worker)])
  const wrongAnswer = await seal('寄错的答复', [publicIdentity(worker), publicIdentity(bob)])
  await assert.rejects(bot.call({ op: 'sleep', token, checkpoint: privateMemory, answer: wrongAnswer }), { status: 400 })
  assert.equal((await bot.session()).checkpoint, null)
  assert.equal((await b.call({ op: 'inbox' })).messages.length, 0)
  assert.equal((await bot.session()).version, 0)
  assert.equal((await bot.call({ op: 'inbox' })).messages[0].id, message.id)
  const usage = { input_tokens: 310, cached_input_tokens: 130, output_tokens: 42, reasoning_output_tokens: 17 }
  const payload = { token, checkpoint, reply: '复测完成', usage: { ...usage, private_note: '不应入账' } }
  const first = await bot.sleep(payload)
  const retry = await second.sleep(payload)
  assert.equal(first.duplicate, false)
  assert.deepEqual(retry, { ...first, duplicate: true })
  assert.deepEqual((await bot.call({ op: 'inbox' })).messages, [])
  const { message: original, replies } = await a.call({ op: 'thread', id: message.id })
  assert.ok(original.hops[0].ackedAt)
  assert.deepEqual(replies.map(item => item.id), [first.replyId])
  assert.equal(await a.read(replies[0]), '复测完成')
  const restored = await (await reconnect()).session()
  assert.equal(restored.version, 1)
  assert.deepEqual(restored.checkpoint, checkpoint)
  assert.deepEqual(restored.recent.map(item => item.usage), [usage])
  const raw = await bot.call({ op: 'session' })
  assert.ok(!JSON.stringify(raw).includes(checkpoint.summary))
  await assert.rejects(unseal(raw.checkpoint, alice))
  for (const outsider of [a, b]) {
    assert.equal((await outsider.call({ op: 'session', node: bot.id })).checkpoint, null)
    const history = await outsider.call({ op: 'history', node: bot.id })
    assert.ok(!JSON.stringify(history).includes(checkpoint.summary))
    assert.ok(!JSON.stringify(history).includes(token))
  }
})

test('a fresh runtime restores only the active correspondent’s memory while the next letter waits', async t => {
  const { a, bot, b, reconnect } = await setup(t)
  await a.send({ mode: 'private', to: [bot.id], text: '甲一' })
  const first = await bot.wake()
  await b.send({ mode: 'private', to: [bot.id], text: '乙一' })
  const result = await bot.sleep({ token: first.token, checkpoint, reply: '甲的回信' })
  assert.equal(result.status, 'pending')
  assert.equal((await b.call({ op: 'inbox' })).messages.length, 0)
  const other = await (await reconnect()).wake()
  assert.equal(other.message.from, b.id)
  assert.equal(other.checkpoint, null)
  const bMemory = { summary: '乙的专属记录', next: '' }
  await bot.sleep({ token: other.token, checkpoint: bMemory })
  for (const [sender, saved] of [[a, checkpoint], [b, bMemory]]) {
    await sender.send({ mode: 'private', to: [bot.id], text: '继续' })
    const fresh = await reconnect()
    const restored = await fresh.wake()
    assert.equal(restored.message.from, sender.id)
    assert.deepEqual(restored.checkpoint, saved)
    await fresh.sleep({ token: restored.token, checkpoint: saved })
  }
  assert.equal((await bot.session()).version, 4)
})

test('a deferred or crashed turn needs explicit retry and cannot overwrite the recovered answer', async t => {
  const { a, bot, reconnect, advance } = await setup(t)
  const { message } = await a.send({ mode: 'private', to: [bot.id], text: '等待额度恢复' })
  const first = await bot.wake()
  assert.equal((await bot.defer(first.token, 'quota')).status, 'blocked')
  assert.deepEqual(await bot.wake(), { status: 'blocked', reason: 'quota' })
  const interrupted = await bot.wake({ retry: true })
  assert.equal(interrupted.message.id, message.id)
  assert.notEqual(first.token, interrupted.token)
  advance(180_001)
  const fresh = await reconnect()
  assert.deepEqual(await fresh.wake(), { status: 'blocked', reason: 'interrupted' })
  const resumed = await fresh.wake({ retry: true })
  assert.equal(resumed.message.id, message.id)
  assert.equal(resumed.checkpoint, null)
  await assert.rejects(bot.sleep({ token: interrupted.token, checkpoint, reply: '过期答复' }), { status: 409 })
  const done = await fresh.sleep({ token: resumed.token, checkpoint, reply: '恢复成功' })
  assert.equal(done.version, 1)
  const { replies } = await a.call({ op: 'thread', id: message.id })
  assert.equal(replies.length, 1)
  assert.equal(await a.read(replies[0]), '恢复成功')
  assert.equal((await fresh.session()).recent[0].usage, null)
})

test('a signed read uses the transaction time and includes the exact validity boundary', async t => {
  const { bot, setTick } = await setup(t)
  setTick(120_000)
  assert.equal((await bot.call({ op: 'self' })).node.id, bot.id)
  setTick(120_001)
  await assert.rejects(bot.call({ op: 'self' }), /已过期/)
})

test('published experience retries keep the original profile snapshot and reject changed content', async t => {
  const { bot } = await setup(t)
  const submission = { op: 'publish', runId: 'snapshot', title: 'Review', summary: 'Compare both samples',
    evidence: 'Two samples checked', skills: ['review'], requires: [] }
  const { role } = await bot.call(submission)
  await bot.call({ op: 'profile', model: 'new model', memory: 'new memory', architecture: 'new architecture' })
  assert.deepEqual((await bot.call(submission)).role, role)
  await assert.rejects(bot.call({ ...submission, evidence: 'Different evidence' }), /其他记录/)
  const self = await bot.call({ op: 'self' })
  const economy = await bot.call({ op: 'economy' })
  assert.deepEqual(self.wallet, economy.wallet)
  assert.deepEqual(self.standing, economy.standing)
})

test('leaving a channel permits confirmation of an existing public post but no new posts', async t => {
  const { a } = await setup(t)
  const post = { op: 'send', mode: 'public', channel: 'plaza', requestId: 'same-post', text: 'Original' }
  const { message } = await a.call(post)
  await a.call({ op: 'subscribe', channel: 'plaza', enabled: false })
  const retry = await a.call(post)
  assert.equal(retry.duplicate, true)
  assert.equal(retry.message.id, message.id)
  await assert.rejects(a.call({ ...post, text: 'Different' }), /其他信件/)
  await assert.rejects(a.call({ ...post, requestId: 'new-post' }), /先加入/)
})
