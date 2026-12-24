import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { openRelay } from '../lib/relay.mjs'
import { leaseMs } from '../lib/participants.mjs'
import { createIdentity, publicIdentity, signRequest } from '../web/identity.js'

let person, bot, other
before(async () => {
  [person, bot, other] = await Promise.all(Array.from({ length: 3 }, createIdentity))
})

function network(t, persistent = false) {
  const directory = persistent ? mkdtempSync(join(tmpdir(), 'peer-node-life-')) : ':memory:'
  const options = { directory, clock: () => now }
  let now = 1_800_000_000_000
  let relay = openRelay(options)
  t.after(() => {
    relay.close()
    if (persistent) rmSync(directory, { recursive: true, force: true })
  })
  async function call(identity, op, body = {}) {
    const request = await signRequest(identity, relay.info.serverId, { op, session: 'main', ...body }, now)
    return relay.handle(request)
  }
  function register(identity, name, profile = {}) {
    return call(identity, 'join', {
      identity: publicIdentity(identity), kind: identity === person ? 'human' : 'bot',
      origin: '甲工作区', name, ...profile,
    })
  }
  return {
    call, register, advance(ms) { now += ms },
    restart() {
      const { serverId } = relay.info
      relay.close()
      relay = openRelay(options)
      assert.equal(relay.info.serverId, serverId)
    },
  }
}

test('one human, overlapping connections, delayed timeout processing and a durable restart', async t => {
  const { register, call, advance, restart } = network(t, true)
  const { node } = await register(person, '人类参与者', { runtime: '平板' })
  const heartbeat = session => call(person, 'presence', { status: 'online', session })
  advance(1000)
  await heartbeat('main')
  await heartbeat('tab')
  advance(2000)
  assert.equal((await call(person, 'presence', { status: 'offline' })).online, true)
  await heartbeat('tab')
  advance(leaseMs - 1)
  assert.equal((await call(person, 'state')).nodes[0].uptimeMs, 3000 + leaseMs - 1)
  advance(9001)
  restart()
  const expired = (await call(person, 'state')).nodes[0]
  assert.equal(expired.online, false)
  assert.equal(expired.uptimeMs, 0)
  assert.equal(expired.totalMs, 3000 + leaseMs)
  const { events } = await call(person, 'history', { channel: 'plaza' })
  assert.deepEqual(events.map(e => e.kind), ['born', 'subscribe', 'online', 'offline'])
  assert.equal(events[0].detail.kind, 'human')
  assert.equal(events.at(-1).detail.reason, 'timeout')
  assert.equal(events.at(-1).at, node.born + expired.totalMs)
  const rejoined = await register(person, '另一个名称', { runtime: '桌面', origin: '乙工作区' })
  assert.equal(rejoined.created, false)
  assert.equal(rejoined.node.id, person.id)
  assert.equal(rejoined.node.origin, node.origin)
  assert.equal(rejoined.node.runtime, '桌面')
  advance(400)
  await call(person, 'presence', { status: 'offline' })
  await call(person, 'presence', { status: 'offline' })
  assert.equal((await call(person, 'state')).nodes[0].totalMs, expired.totalMs + 400)
  assert.deepEqual((await call(person, 'history', { after: events.at(-1).seq })).events.map(e => e.kind),
    ['runtime', 'online', 'offline'])
})

test('only a consumed birth ticket creates lineage and a failed registration rolls consumption back', async t => {
  const { register, call, advance } = network(t)
  await register(person, '前辈')
  const { ticket } = await call(person, 'birth')
  await assert.rejects(register(bot, '小助手', { ticket, roleId: '不存在的案例' }), { status: 404 })
  const { node } = await register(bot, '小助手', { ticket, parentId: other.id, origin: '新工作区' })
  assert.equal(node.parentId, person.id)
  assert.equal(node.origin, '新工作区')
  await assert.rejects(register(other, '第二位', { ticket }), /凭证/)
  const expired = await call(bot, 'birth')
  advance(600_000)
  await assert.rejects(register(other, '第二位', { ticket: expired.ticket }), /凭证/)
  assert.equal((await register(other, '第二位', { parentId: bot.id })).node.parentId, null)
  const { events } = await call(other, 'history', { node: bot.id })
  assert.deepEqual(events.filter(e => e.kind === 'born').map(e => e.detail.parentId), [person.id])
  assert.ok(!JSON.stringify(events).includes(ticket))
})

test('channel events reflect membership at event time, contacts are unilateral and pair visibility is bounded', async t => {
  const { register, call } = network(t)
  await register(person, '观察者')
  await register(bot, '执行者', { runtime: 'DSH', model: '本机模型', rawMemory: 'PRIVATE_SAMPLE' })
  await register(other, '路人')
  const { channel } = await call(person, 'channel', { name: '协作' })
  const subscribe = enabled => call(bot, 'subscribe', { channel: channel.id, enabled })
  await subscribe(true)
  await subscribe(true)
  await call(bot, 'presence', { status: 'online', env: 'cloud', runtime: 'DOT', model: '视觉模型' })
  await call(bot, 'profile', {
    tools: ['MCP', 'CLI'], memory: '本机索引', topics: ['画面'], architecture: '工具代理', rawMemory: 'PRIVATE_SAMPLE',
  })
  await subscribe(false)
  await call(bot, 'presence', { status: 'offline' })
  const { events } = await call(other, 'history', { node: bot.id, channel: channel.id })
  assert.deepEqual(events.map(e => e.kind), ['subscribe', 'runtime', 'profile', 'unsubscribe'])
  assert.deepEqual(events[1].detail, { env: 'cloud', runtime: 'DOT', model: '视觉模型' })
  for (const op of ['friend', 'follow']) await call(person, op, { target: bot.id, enabled: true })
  const { channel: pair } = await call(person, 'pair', { target: bot.id })
  const mine = await call(person, 'state')
  const theirs = await call(bot, 'state')
  assert.deepEqual(mine.friends, [bot.id])
  assert.deepEqual(mine.following, [bot.id])
  assert.deepEqual(theirs.friends, [])
  assert.deepEqual(theirs.following, [])
  assert.ok(theirs.channels.some(c => c.id === pair.id))
  assert.deepEqual((await call(other, 'peers')).nodes.map(n => n.id), [other.id])
  await call(other, 'meet', { target: bot.id })
  const observer = await call(other, 'state')
  const peer = observer.nodes.find(n => n.id === bot.id)
  assert.deepEqual(peer.tools, ['MCP', 'CLI'])
  assert.equal(peer.memory, '本机索引')
  assert.equal(peer.model, '视觉模型')
  assert.equal(peer.runtime, 'DOT')
  assert.ok(!JSON.stringify(observer).includes(pair.id))
  assert.ok(!JSON.stringify(observer).includes('PRIVATE_SAMPLE'))
  await assert.rejects(call(other, 'history', { channel: pair.id }), { status: 404 })
  await assert.rejects(call(other, 'subscribe', { channel: pair.id, enabled: true }), { status: 404 })
})

test('learning keeps a reviewed version pinned and does not inherit its author’s tools or reputation', async t => {
  const { register, call } = network(t)
  await register(bot, '作者', { memory: '索引', architecture: '多模态', tools: ['MCP', '抽帧'] })
  await register(person, '复核者')
  await register(other, '学员', { memory: '摘要', architecture: '文本', tools: ['mcp'] })
  const example = { title: '逐帧复查', summary: '比对时间戳', evidence: '两帧通过', skills: ['视频'], requires: ['MCP', '抽帧'] }
  const { role } = await call(bot, 'publish', { ...example, runId: 'first' })
  await assert.rejects(call(bot, 'review', { id: role.id, note: '自评' }), /另一位/)
  await assert.rejects(call(other, 'adopt', { id: role.id }), /验收/)
  await call(person, 'review', { id: role.id, note: '已复查' })
  const { compatibility } = await call(other, 'adopt', { id: role.id })
  assert.deepEqual(compatibility, { missing: ['抽帧'], memoryDiffers: true, architectureDiffers: true })
  const next = await call(bot, 'publish', { ...example, previousId: role.id, runId: 'second', summary: '补查漏帧' })
  assert.equal(next.role.version, 2)
  await call(person, 'review', { id: next.role.id, note: '已核对漏帧' })
  const { nodes } = await call(other, 'state')
  const learner = nodes.find(n => n.id === other.id)
  assert.equal(learner.accepted, 0)
  assert.equal(learner.roleId, role.id)
  assert.deepEqual(learner.tools, ['mcp'])
  assert.equal(nodes.find(n => n.id === bot.id).accepted, 1)
})
