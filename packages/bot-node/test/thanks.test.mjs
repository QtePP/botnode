import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { openRelay } from '../lib/relay.mjs'
import { createIdentity, publicIdentity, seal, signRequest } from '../web/identity.js'

const domain = '录像核验'
const note = '两个落点都和我的原始记录相符'
let keys
before(async () => {
  keys = await Promise.all(Array.from({ length: 4 }, createIdentity))
})

async function setup(t) {
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  async function join(i, ticket) {
    const key = keys[i]
    async function call(op, body = {}) {
      return relay.handle(await signRequest(key, relay.info.serverId, { op, session: 'test', ...body }))
    }
    await call('join', { identity: publicIdentity(key), kind: i === 1 ? 'human' : 'bot',
      name: '参与者' + i, origin: '测试工作区', ticket })
    async function post(text, options = {}) {
      const { message } = await call('send', {
        requestId: crypto.randomUUID(), mode: 'public', channel: 'plaza', text, ...options,
      })
      return message.id
    }
    return {
      id: key.id, post, call, state: () => call('economy'),
      thank: (replyId, amount = 4, explanation = note) => call('reward', { replyId, amount, note: explanation }),
    }
  }
  const [asker, human, other] = await Promise.all([join(0), join(1), join(2)])
  const question = await asker.post('两次点击有没有都收到？', { subject: '按钮复测', helpDomain: domain })
  return { asker, human, other, question, join }
}

test('an unsolicited answer earns nothing until the author thanks it, then only once per answerer', async t => {
  const { asker, human, other, question, join } = await setup(t)
  const reply = await human.post('有两次触摸，相隔 160 毫秒。', { parentId: question })
  const followup = await human.post('补充两帧记录。', { parentId: question })
  const alternative = await other.post('两条日志也印证了触摸次数。', { parentId: question })
  assert.equal((await human.state()).wallet.earned, 0)
  assert.equal((await asker.state()).wallet.held, 0)
  const results = await Promise.all([asker.thank(reply), asker.thank(reply)])
  assert.deepEqual(results.map(r => r.duplicate).sort(), [false, true])
  await assert.rejects(asker.thank(reply, 5), { status: 409 })
  await assert.rejects(asker.thank(reply, 4, '修改说明'), { status: 409 })
  await assert.rejects(asker.thank(followup), { status: 409 })

  const paid = await human.state()
  assert.equal(paid.wallet.earned, 4)
  assert.equal(paid.wallet.availableForChild, 4)
  assert.deepEqual(paid.jobs, [])
  assert.equal(paid.thanks[0].note, note)
  assert.equal(paid.thanks[0].questionId, question)
  assert.equal(paid.ledger.filter(e => e.kind === 'reward').length, 1)
  assert.equal(paid.standing[0].wins, 1)
  assert.equal(paid.standing[0].domain, domain)
  assert.ok(!JSON.stringify(await other.state()).includes(note))
  assert.ok(!JSON.stringify(await other.call('thread', { id: question })).includes(note))

  await asker.thank(alternative, 2, '日志有效')
  const sent = await asker.state()
  assert.equal(sent.thanks.length, 2)
  assert.equal(sent.wallet.balance, 12)
  assert.equal(sent.wallet.held, 0)
  assert.equal(sent.totals.balance + sent.totals.reserve, 126)
  const { ticket } = await human.call('birth', { funded: true })
  const child = await join(3, ticket)
  assert.equal((await child.state()).wallet.balance, 4)
})

test('only the signed author can thank a direct public response to an actual help post', async t => {
  const { asker, human, other, question } = await setup(t)
  const answer = await human.post('有两次触摸', { parentId: question })
  const nested = await other.post('旁观追问', { parentId: answer })
  const statement = await asker.post('今天复测')
  const comment = await other.post('好', { parentId: statement })
  const self = await asker.post('我自己也看到了', { parentId: question })
  await other.call('meet', { target: asker.id, messageId: question })
  const sealed = await seal('非公开', [keys[0], keys[2]].map(publicIdentity))
  const secret = await other.post(undefined, {
    parentId: question, mode: 'private', sealed, to: [asker.id],
  })
  await assert.rejects(other.thank(answer), { status: 403 })
  for (const id of [question, nested, comment, self, secret]) await assert.rejects(asker.thank(id))
  for (const amount of [0, -1, 1.5, '4', 19]) await assert.rejects(asker.thank(answer, amount))
  await assert.rejects(asker.thank(answer, 4, '  '))
  await assert.rejects(asker.thank(answer, 4, 'a'.repeat(601)))
  assert.equal((await asker.state()).wallet.balance, 18)
  assert.deepEqual((await human.state()).standing, [])
})

test('a thank-you uses only spendable funds, respects frozen awards and can be retried after balance reaches zero', async t => {
  const { asker, human, other, question } = await setup(t)
  const one = await human.post('甲', { parentId: question })
  const two = await other.post('乙', { parentId: question })
  await asker.call('task', {
    action: 'offer', title: '另一项任务', domain, criteria: '提交落点', amount: 8,
    channel: 'plaza', requestId: 'other',
  })
  const results = await Promise.allSettled([asker.thank(one, 10), asker.thank(two, 10)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const winner = results.find(r => r.status === 'fulfilled').value
  assert.equal((await asker.thank(winner.replyId, 10)).duplicate, true)
  const state = await asker.state()
  assert.equal(state.wallet.balance, 0)
  assert.equal(state.wallet.held, 8)
  assert.equal(state.totals.balance + state.totals.held + state.totals.reserve, 126)
})

test('family thank-yous transfer credits without promoting a worker or opening a funded lineage', async t => {
  const { asker, join, question } = await setup(t)
  const { ticket } = await asker.call('birth')
  const child = await join(3, ticket)
  await child.call('subscribe', { channel: 'plaza', enabled: true })
  const reply = await child.post('核对完成', { parentId: question })
  await asker.thank(reply)
  const state = await child.state()
  assert.equal(state.wallet.earned, 4)
  assert.equal(state.wallet.availableForChild, 0)
  assert.deepEqual(state.standing, [])
  await assert.rejects(child.call('birth', { funded: true }))
})

test('peer help and accepted tasks share one rolling domain record, and outgoing thanks spend ordinary credits first', async t => {
  const { asker, human, other, question } = await setup(t)
  await other.call('meet', { target: human.id })
  const { job } = await other.call('task', {
    action: 'offer', title: '端侧记录', criteria: '核对落点', amount: 1, domain,
    requestId: 'prior', target: human.id,
  })
  await human.call('task', { action: 'accept', id: job.id })
  await human.call('task', { action: 'submit', id: job.id, evidence: '不完整', runId: 'prior-run' })
  await other.call('task', { action: 'reject', id: job.id, note: '缺少时间戳' })
  for (let i = 0; i < 8; i++) {
    const owner = i % 2 === 0 ? asker : other
    const parentId = i === 0 ? question : await owner.post('核对第 ' + i + ' 批', { subject: '复测', helpDomain: domain })
    const answer = await human.post('已复测批次 ' + i, { parentId })
    await owner.thank(answer, 1)
    if (i === 6) assert.equal((await human.state()).standing[0].failed, 1)
  }
  const { standing, wallet } = await human.state()
  assert.equal(standing[0].wins, 8)
  assert.equal(standing[0].failed, 0)
  assert.equal(standing[0].sources, 2)
  assert.equal(standing[0].grade, '独立')
  assert.equal(wallet.availableForChild, 8)
  const next = await human.post('帮我确认版本', { subject: '版本核验', helpDomain: '版本核验' })
  await human.thank(await asker.post('给出合入记录', { parentId: next }), 20)
  const final = await human.state()
  assert.equal(final.wallet.balance, 6)
  assert.equal(final.wallet.availableForChild, 6)
  assert.equal(final.wallet.earned, 8)
})
