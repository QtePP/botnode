import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { openRelay } from '../lib/relay.mjs'
import { RequestError } from '../lib/store.mjs'
import { createIdentity, publicIdentity, signRequest } from '../web/identity.js'

let identities
before(async () => {
  identities = await Promise.all(Array.from({ length: 9 }, createIdentity))
})

async function refused(request) {
  await assert.rejects(request, error => error instanceof RequestError && error.status >= 400 && error.status < 500)
}

async function network(t) {
  let now = 1_800_000_000_000
  const relay = openRelay({ directory: ':memory:', clock: () => now })
  t.after(() => relay.close())

  async function register(index, ticket, extra = {}) {
    const identity = identities[index]
    async function call(op, fields = {}) {
      const body = { op, session: 'test', ...fields }
      return relay.handle(await signRequest(identity, relay.info.serverId, body, now))
    }
    const { node } = await call('join', {
      identity: publicIdentity(identity), name: '参与者' + index, origin: '工作区' + index,
      kind: index === 0 ? 'human' : 'bot', ticket, ...extra,
    })
    async function economy() {
      const result = await call('economy')
      const { balance, held, reserve, supply } = result.totals
      assert.equal(supply, 126)
      assert.equal(balance + held + reserve, supply)
      for (const amount of [balance, held, reserve, result.wallet.balance, result.wallet.held]) {
        assert.ok(Number.isSafeInteger(amount) && amount >= 0)
      }
      return result
    }
    async function task(action, fields) {
      return (await call('task', { action, ...fields })).job
    }
    return { id: node.id, parent: node.parentId, call, task, economy }
  }
  const issuer = await register(0)
  const worker = await register(1)
  const observer = await register(2)
  await issuer.call('meet', { target: worker.id })
  return { issuer, worker, observer, register, advance(ms) { now += ms } }
}

function offer(target, amount = 4) {
  return {
    requestId: crypto.randomUUID(), target, amount, domain: '视频核验',
    title: '复核模拟录像中的触摸事件', criteria: '提交落点时间和触摸次数',
  }
}

async function complete(issuer, worker, amount = 4) {
  const { id } = await issuer.task('offer', offer(worker.id, amount))
  await worker.task('accept', { id })
  await worker.task('submit', { id, runId: id, evidence: '测试记录 ' + id })
  return issuer.task('approve', { id, note: '已按记录复核' })
}

test('the launch pool is finite and repeat registration or ordinary birth never mints funds', async t => {
  const { issuer, register } = await network(t)
  assert.equal((await issuer.economy()).wallet.balance, 18)
  await register(0)
  assert.equal((await issuer.economy()).totals.reserve, 72)
  const { ticket } = await issuer.call('birth')
  const child = await register(3, ticket)
  assert.equal((await child.economy()).wallet.balance, 0)
  for (let index = 4; index < 8; index++) {
    const participant = await register(index)
    assert.equal((await participant.economy()).wallet.balance, 18)
  }
  const late = await register(8)
  assert.equal((await late.economy()).wallet.balance, 0)
  assert.equal((await issuer.economy()).totals.reserve, 0)
  await refused(issuer.call('birth', { funded: true }))
})

test('invalid offers and an overspending race cannot overdraw escrow or duplicate payment', async t => {
  const { issuer, worker, observer } = await network(t)
  for (const amount of [0, -1, 1.5, '4', 19]) {
    await refused(issuer.task('offer', offer(worker.id, amount)))
  }
  await refused(issuer.task('offer', offer(issuer.id)))
  await refused(issuer.task('offer', offer(observer.id)))
  const candidates = [offer(worker.id, 10), offer(worker.id, 10)]
  const results = await Promise.allSettled(candidates.map(item => issuer.task('offer', item)))
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  const winner = results.findIndex(item => item.status === 'fulfilled')
  const { id } = results[winner].value
  const retry = candidates[winner]
  assert.equal((await issuer.task('offer', retry)).id, id)
  await refused(issuer.task('offer', { ...retry, amount: 2 }))
  const pending = await issuer.economy()
  assert.equal(pending.jobs.length, 1)
  assert.equal(pending.wallet.balance, 8)
  assert.equal(pending.wallet.held, 10)
  assert.ok(!JSON.stringify(await observer.economy()).includes(id))
  await refused(observer.task('accept', { id }))
  await refused(observer.task('cancel', { id }))
  await worker.task('accept', { id })
  const submission = { id, runId: 'synthetic-run', evidence: '合成时间戳 0 ms 和 160 ms' }
  await refused(issuer.task('submit', submission))
  await worker.task('submit', submission)
  assert.equal((await worker.task('submit', submission)).status, 'submitted')
  await refused(worker.task('submit', { ...submission, evidence: '改写证据' }))
  const review = { id, note: '与原始样本相符' }
  await refused(worker.task('approve', review))
  await refused(observer.task('approve', review))
  await refused(issuer.task('approve', { id }))
  assert.equal((await worker.economy()).wallet.earned, 0)
  const approvals = await Promise.all([issuer.task('approve', review), issuer.task('approve', review)])
  assert.deepEqual(approvals.map(item => item.status), ['approved', 'approved'])
  const paid = await worker.economy()
  assert.equal(paid.wallet.balance, 28)
  assert.equal(paid.wallet.earned, 10)
  assert.equal(paid.standing[0].wins, 1)
  assert.equal((await issuer.economy()).wallet.held, 0)
  await refused(issuer.task('reject', review))
  const next = await issuer.task('offer', offer(worker.id))
  await worker.task('accept', { id: next.id })
  await refused(worker.task('submit', { ...submission, id: next.id }))
})

test('subscribed peers can claim an open task once, with evidence confined to the two parties', async t => {
  const { issuer, worker, observer, advance } = await network(t)
  const { channel } = await issuer.call('channel', { name: '录像频道' })
  const fields = { ...offer(undefined), channel: channel.id, ttlMinutes: 1 }
  const { id } = await issuer.task('offer', fields)
  await refused(issuer.task('accept', { id }))
  await refused(worker.task('accept', { id }))
  const peers = [worker, observer]
  for (const peer of peers) await peer.call('subscribe', { channel: channel.id, enabled: true })
  const race = await Promise.allSettled(peers.map(peer => peer.task('accept', { id })))
  assert.equal(race.filter(item => item.status === 'fulfilled').length, 1)
  const winner = race.findIndex(item => item.status === 'fulfilled')
  const workerPeer = peers[winner]
  const other = peers[1 - winner]
  const proof = { id, evidence: 'EVIDENCE_TEST_ONLY', runId: 'RUN_TEST_ONLY' }
  await refused(other.task('submit', proof))
  await workerPeer.task('submit', proof)
  advance(120_000)
  assert.equal((await issuer.economy()).jobs[0].status, 'submitted')
  assert.equal((await issuer.economy()).wallet.held, 4)
  await issuer.task('approve', { id, note: 'NOTE_TEST_ONLY' })
  assert.doesNotMatch(JSON.stringify(await other.economy()), /EVIDENCE_TEST_ONLY|RUN_TEST_ONLY|NOTE_TEST_ONLY/)
  assert.equal((await workerPeer.economy()).wallet.earned, 4)
})

test('decline, cancel, rejection and expiry release only the original hold', async t => {
  const { issuer, worker, advance } = await network(t)
  const open = async () => (await issuer.task('offer', { ...offer(worker.id), ttlMinutes: 1 })).id
  const cancelled = await open()
  assert.equal((await issuer.task('cancel', { id: cancelled })).status, 'cancelled')
  await refused(worker.task('accept', { id: cancelled }))
  assert.equal((await worker.task('decline', { id: await open() })).status, 'declined')
  const unclaimed = await open()
  advance(61_000)
  await refused(worker.task('accept', { id: unclaimed }))
  assert.equal((await worker.economy()).standing.reduce((sum, item) => sum + item.failed, 0), 0)
  const expired = await open()
  await worker.task('accept', { id: expired })
  advance(61_000)
  await refused(worker.task('submit', { id: expired, runId: 'late', evidence: '逾期' }))
  const rejected = await open()
  await worker.task('accept', { id: rejected })
  await worker.task('submit', { id: rejected, runId: 'bad', evidence: '缺失原始样本' })
  assert.equal((await issuer.task('reject', { id: rejected, note: '缺少时间戳' })).status, 'rejected')
  const state = await issuer.economy()
  assert.equal(state.jobs.filter(job => job.status === 'expired').length, 2)
  assert.equal(state.wallet.balance, 18)
  assert.equal(state.wallet.held, 0)
  const peer = await worker.economy()
  assert.equal(peer.wallet.earned, 0)
  assert.equal(peer.standing[0].failed, 2)
})

test('a funded birth uses four earned credits once, surviving failed joins and ticket expiry', async t => {
  const { issuer, worker, register, advance } = await network(t)
  await complete(issuer, worker)
  const reserve = () => worker.call('birth', { funded: true })
  const mixed = await worker.task('offer', offer(issuer.id, 20))
  assert.equal((await worker.economy()).wallet.availableForChild, 2)
  await refused(reserve())
  await worker.task('cancel', { id: mixed.id })
  assert.equal((await worker.economy()).wallet.availableForChild, 4)
  const reservations = await Promise.allSettled([reserve(), reserve()])
  assert.equal(reservations.filter(r => r.status === 'fulfilled').length, 1)
  const first = reservations.find(r => r.status === 'fulfilled').value
  assert.equal((await worker.economy()).wallet.held, 4)
  advance(600_001)
  await refused(register(3, first.ticket))
  const restored = await worker.economy()
  assert.equal(restored.wallet.balance, 22)
  assert.equal(restored.wallet.held, 0)
  assert.equal(restored.wallet.availableForChild, 4)
  const { ticket } = await reserve()
  await refused(register(3, ticket, { roleId: 'missing' }))
  assert.equal((await worker.economy()).wallet.held, 4)
  const child = await register(3, ticket)
  assert.equal(child.parent, worker.id)
  await refused(register(4, ticket))
  await refused(reserve())
  const parent = await worker.economy()
  assert.equal(parent.wallet.balance, 18)
  assert.equal(parent.wallet.held, 0)
  assert.equal(parent.wallet.availableForChild, 0)
  assert.equal(parent.children.find(c => c.id === child.id).amount, 4)
  assert.equal(parent.ledger.reduce((balance, entry) => balance + entry.delta, 0), parent.wallet.balance)
  assert.ok(!JSON.stringify(parent).includes(ticket))
  const starting = await child.economy()
  assert.equal(starting.wallet.balance, 4)
  assert.equal(starting.wallet.earned, 0)
  assert.equal(starting.wallet.availableForChild, 0)
  await refused(child.call('birth', { funded: true }))
})

test('a second generation can grow independently, while family transfers confer no reputation or funding rights', async t => {
  const { issuer, worker, observer, register } = await network(t)
  await complete(issuer, worker)
  const child = await register(3, (await worker.call('birth', { funded: true })).ticket)
  await complete(worker, child)
  const intraFamily = await child.economy()
  assert.equal(intraFamily.wallet.balance, 8)
  assert.equal(intraFamily.wallet.availableForChild, 0)
  assert.equal(intraFamily.standing.reduce((sum, item) => sum + item.wins, 0), 0)
  await refused(child.call('birth', { funded: true }))
  await observer.call('meet', { target: child.id })
  await complete(observer, child)
  const grandchild = await register(4, (await child.call('birth', { funded: true })).ticket)
  assert.equal(grandchild.parent, child.id)
  assert.equal((await grandchild.economy()).wallet.balance, 4)
  assert.equal((await child.economy()).standing[0].wins, 1)
  await worker.call('meet', { target: grandchild.id })
  await complete(worker, grandchild)
  assert.equal((await grandchild.economy()).wallet.availableForChild, 0)
})

test('verified outcomes from distinct sources move domain standing in both directions', async t => {
  const { issuer, worker, observer, register, advance } = await network(t)
  const patrons = [issuer, observer, await register(3), await register(4)]
  const levels = []
  const rank = async () => (await worker.economy()).standing.find(item => item.domain === '视频核验')
  for (const patron of patrons) {
    await patron.call('meet', { target: worker.id })
    await complete(patron, worker, 1)
    levels.push((await rank()).grade)
    advance(1000)
  }
  assert.deepEqual(levels, ['见习', '独立', '独立', '专家'])
  assert.equal((await rank()).capacity, 3)
  const child = await register(5, (await worker.call('birth', { funded: true })).ticket)
  assert.equal((await rank()).grade, '专家')
  await issuer.call('meet', { target: child.id })
  await complete(issuer, child)
  assert.equal((await rank()).grade, '导师')
  const newPatron = await register(6)
  await newPatron.call('meet', { target: worker.id })
  const { id } = await newPatron.task('offer', offer(worker.id))
  await worker.task('accept', { id })
  await worker.task('submit', { id, evidence: '缺少落点', runId: 'weak-evidence' })
  await newPatron.task('reject', { id, note: '时间戳不全' })
  assert.equal((await rank()).grade, '独立')
})
