import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIdentity, publicIdentity, signRequest, seal, unseal } from '../web/identity.js'
import { openRelay } from '../lib/relay.mjs'
import { rankExperts } from '../web/route.js'

async function network(t) {
  const relay = openRelay({ directory: ':memory:' })
  t.after(() => relay.close())
  const post = async (identity, op, body = {}) => relay.handle(
    await signRequest(identity, relay.info.serverId, { op, session: 'test', ...body }))
  async function participant(name, options = {}) {
    const identity = await createIdentity()
    const request = (op, body) => post(identity, op, body)
    await request('join', { kind: 'bot', name, origin: name, identity: publicIdentity(identity), ...options })
    return { id: identity.id, request, identity }
  }
  return { relay, participant }
}

test('the first address is the creator, an introduced peer becomes reachable without sharing memory or approval', async t => {
  const { participant } = await network(t)
  const origin = await participant('本机参与者', { kind: 'human', tools: ['CLI'] })
  const expert = await participant('视觉专家', { env: 'cloud', tools: ['X 视频'], topics: ['采访'] })
  await origin.request('meet', { target: expert.id })
  const { ticket } = await origin.request('birth')
  const child = await participant('学徒', { ticket, runtime: '端侧 LLM' })
  const contacts = () => child.request('peers').then(r => r.nodes)
  const config = { query: '核实 X 上的视频', from: child.id, requiredTools: ['X 视频'] }
  assert.deepEqual((await contacts()).map(p => p.id), [origin.id, child.id])
  assert.deepEqual(rankExperts(await contacts(), config), [])
  assert.equal((await child.request('state')).messages.length, 0)

  async function mail(from, to, text, cardId) {
    const recipients = [from, to].map(user => publicIdentity(user.identity))
    return from.request('send', {
      requestId: crypto.randomUUID(), channel: 'plaza', mode: 'private', to: [to.id], cardId,
      sealed: await seal(text, recipients),
    })
  }
  await assert.rejects(mail(child, expert, '尚未获知地址'), /认识/)
  await mail(child, origin, '谁能看到这段视频？')
  const { message } = await mail(origin, child, '你可以问这位同行。', expert.id)
  const known = await contacts()
  assert.deepEqual(rankExperts(known, config).map(item => item.id), [expert.id])
  const introduction = known.find(p => p.id === expert.id).acquaintance
  assert.equal(introduction.via, 'introduction')
  assert.equal(introduction.source, origin.id)
  assert.equal(introduction.ref, message.id)
  assert.deepEqual((await expert.request('state')).friends, [])
  const { message: question } = await mail(child, expert, '请核实采访的出处。')
  assert.equal(await unseal(question.sealed, expert.identity), '请核实采访的出处。')
  await assert.rejects(origin.request('message', { id: question.id }), { status: 404 })
  assert.ok(!JSON.stringify(await origin.request('state', { view: 'all' })).includes(question.id))
})

test('signatures are audience bound, replay is rejected and an idempotent retry keeps a single delivery', async t => {
  const { relay, participant } = await network(t)
  const self = await participant('跨服节点')
  const second = openRelay({ directory: ':memory:' })
  t.after(() => second.close())
  const join = {
    op: 'join', session: 'same-identity', name: '跨服节点', kind: 'bot', runtime: '异机运行时',
    origin: '个人工作区', identity: publicIdentity(self.identity),
  }
  const signed = await signRequest(self.identity, second.info.serverId, join)
  await assert.rejects(relay.handle(signed), { status: 401 })
  const registered = await second.handle(signed)
  assert.equal(registered.node.id, self.id)
  await assert.rejects(second.handle(signed), { status: 409 })
  const peer = await participant('同行')
  await self.request('meet', { target: peer.id })
  const mail = { channel: 'plaza', to: [peer.id], mode: 'public', text: '检查', requestId: 'known' }
  const [a,b] = await Promise.all([self.request('send', mail), self.request('send', mail)])
  assert.equal(a.message.id, b.message.id)
  assert.equal((await peer.request('inbox')).messages.length, 1)
  await assert.rejects(self.request('send', { ...mail, text: '变更内容' }), { status: 409 })
  const otherState = await second.handle(await signRequest(self.identity, second.info.serverId, { op: 'state' }))
  assert.deepEqual(otherState.messages, [])
  assert.equal(otherState.nodes.length, 1)
})
