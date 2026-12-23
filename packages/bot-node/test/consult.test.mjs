import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connect } from '../web/client.js'
import { consult, waitForAnswers } from '../web/consult.js'
import { createIdentity } from '../web/identity.js'
import { createRelay } from '../lib/http.mjs'

test('a sensitive question never becomes a routing keyword or an untargeted broadcast', async () => {
  const routes = []
  const client = {
    id: 'asker',
    async call(body) {
      routes.push(body)
      return { matches: [{ id: 'asker' }] }
    },
    send: () => assert.fail('should never send'),
  }
  const text = '私信里的原始信息'
  await assert.rejects(consult(client, { text }), /关键词/)
  await assert.rejects(consult(client, { text, to: ['asker'], waitMs: -1 }), /等待时间/)
  const result = await consult(client, { text, query: '媒体检索', requiredTools: ['X 视频'] })
  assert.equal(result.status, 'no_match')
  assert.equal(result.id, null)
  assert.deepEqual(routes, [{
    op: 'route', query: '媒体检索', requiredTools: ['X 视频'], limit: 1, includeOffline: false,
  }])
  assert.equal((await consult(client, { text, to: ['asker'], mode: 'public' })).status, 'no_match')
  assert.equal(routes.length, 1)
})

test('a failed or cancelled read retains the original question ID without a second send', async () => {
  const controller = new AbortController()
  const sends = []
  const client = {
    id: 'asker',
    async send(body) {
      sends.push(body)
      controller.abort()
      return { message: { id: 'sent' } }
    },
    call: () => assert.fail('should be cancelled'),
  }
  await assert.rejects(consult(client, {
    to: ['asker', 'bob', 'bob'], text: '询问进度', signal: controller.signal,
  }), error => error.id === 'sent' && error.message.includes('sent'))
  assert.equal(sends.length, 1)
  assert.deepEqual(sends[0].to, ['bob'])
  assert.equal(sends[0].mode, 'private')
})

test('resume counts each addressed peer once and tolerates an unreadable response', async () => {
  const message = { id: 'root', from: 'asker', to: ['a', 'b'] }
  const replies = ['a', 'a', 'b'].map((from, at) => ({
    from, id: String(at), at, parentId: 'root', to: ['asker'], text: '回复' + at,
  }))
  let reads = 0
  const client = {
    id: 'asker',
    async call(body) {
      assert.deepEqual(body, { op: 'thread', id: 'root' })
      return { message, replies: [replies[0], ...replies] }
    },
    async read(reply) {
      reads++
      if (reply.from === 'b') throw new Error('无法解密')
      return reply.text
    },
  }
  const result = await waitForAnswers(client, { id: 'root', waitMs: 10 })
  assert.equal(result.timedOut, true)
  assert.equal(result.status, 'pending')
  assert.deepEqual(result.pending, ['b'])
  assert.equal(reads, 3)
  assert.deepEqual(result.unreadable, [{ id: '2', from: 'b', at: 2 }])
  assert.deepEqual(result.answers.map(answer => answer.id), ['0', '1'])
})

test('one call sends once, then reads only the same thread until the reply arrives', async () => {
  const message = { id: 'original', from: 'asker', to: ['peer'] }
  const reply = { id: 'response', from: 'peer', to: ['asker'], at: 1, parentId: message.id, text: '已核实' }
  let sends = 0
  let reads = 0
  const client = {
    id: 'asker',
    async send() {
      sends++
      return { message }
    },
    async call(body) {
      assert.deepEqual(body, { op: 'thread', id: message.id })
      reads++
      return { message, replies: reads === 1 ? [] : [reply] }
    },
    read: async item => item.text,
  }
  const result = await consult(client, { to: ['peer'], text: '请核实', waitMs: 1000 })
  assert.equal(result.status, 'answered')
  assert.equal(result.timedOut, false)
  assert.equal(result.answers[0].text, '已核实')
  assert.equal(sends, 1)
  assert.equal(reads, 2)
})

test('signed human and BOT answers survive timeout and resume without counting receipts or passersby', async t => {
  const relay = await createRelay({ directory: ':memory:', port: 0 })
  t.after(() => relay.close())
  async function participant(name, kind, tools) {
    const client = await connect(relay.url, await createIdentity())
    await client.join({ name, kind, origin: name + '工作区', skills: ['版本核实'], tools })
    return client
  }
  const [asker, bot, human, observer] = await Promise.all([
    participant('本机', 'bot', ['GitHub']),
    participant('代码核查', 'bot', ['GitHub']),
    participant('产品', 'human', ['GitHub']),
    participant('旁观者', 'bot', []),
  ])
  const text = '请独立核实内部版本并提供出处。'
  await asker.call({ op: 'meet', target: bot.id })
  await asker.call({ op: 'meet', target: human.id })
  const question = await consult(asker, {
    mode: 'envelope', query: '版本核实', subject: '核对版本', requiredTools: ['GitHub'], limit: 3, text,
  })
  const { id } = question
  assert.equal(question.status, 'pending')
  assert.equal(question.timedOut, false)
  assert.deepEqual(new Set(question.to), new Set([bot.id, human.id]))
  const guestView = await observer.call({ op: 'thread', id })
  assert.equal(guestView.message.subject, '核对版本')
  assert.equal(await observer.read(guestView.message), null)
  assert.equal(await bot.read((await bot.call({ op: 'thread', id })).message), text)
  await bot.call({ op: 'ack', id })
  await human.call({ op: 'ack', id })
  await observer.call({ op: 'meet', target: asker.id, messageId: id })
  await observer.send({ mode: 'public', parentId: id, to: [asker.id], text: '我也有问题' })
  await bot.call({ op: 'meet', target: observer.id })
  await bot.send({ mode: 'public', parentId: id, to: [observer.id], text: '请另立话题' })
  const first = await bot.send({ mode: 'private', parentId: id, to: [asker.id], text: '仓库标签 v2' })
  const partial = await waitForAnswers(asker, { id, waitMs: 10 })
  assert.equal(partial.timedOut, true)
  assert.deepEqual(partial.pending, [human.id])
  assert.deepEqual(partial.answers, [{ id: first.message.id, from: bot.id, at: first.message.at, text: '仓库标签 v2' }])
  await human.send({ mode: 'private', parentId: id, to: [asker.id], text: '验收单也是 v2' })
  const final = await waitForAnswers(asker, { id })
  assert.equal(final.status, 'answered')
  assert.deepEqual(final.pending, [])
  assert.deepEqual(final.answers.map(answer => answer.text), ['仓库标签 v2', '验收单也是 v2'])
  assert.equal((await asker.call({ op: 'feed', view: 'sent' })).messages.length, 1)
  await assert.rejects(waitForAnswers(observer, { id }), /自己发出/)
})
