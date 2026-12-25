import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { openOrderDatabase } from '../lib/order-database.mjs'
import { hardenWindowsAclSync } from '../lib/fs-security.mjs'
import { atomic } from '../lib/store.mjs'
import {
  installResources, configureResources, reserveResources, releaseResources,
  renewResources, resourceSnapshot,
} from '../lib/order-resources.mjs'

const now = 1_800_000_000_000
const quota = {
  status: 'known', scope: 'codex-bots-shared', poolId: 'test-pool', revision: 7,
  measuredAt: now, expiresAt: now + 60_000,
  windows: [{ minutes: 300, remaining: 40, resetsAt: null }],
}
const limits = { inference: 2, 'screen:main': 1, 'container:local': 2 }
const request = (leaseId, needs, options) => ({ leaseId, needs, now, until: now + 100, quota, ...options })
const take = (db, ...args) => atomic(db, () => reserveResources(db, request(...args)))
const ok = { ok: true }

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  atomic(db, () => {
    installResources(db)
    configureResources(db, limits)
  })
  return db
}

test('shared Codex quota blocks unknown, stale, reset, malformed and exhausted snapshots separately', t => {
  const db = setup(t)
  const empty = resourceSnapshot(db, now)
  for (const [sample, reason] of [
    [null, /未知/],
    [{ ...quota, status: 'unknown' }, /未知/],
    [{ ...quota, scope: 'account-shared' }, /未知/],
    [{ ...quota, expiresAt: now }, /过期/],
    [{ ...quota, measuredAt: now - 60_000 }, /过期/],
    [{ ...quota, windows: [{ ...quota.windows[0], resetsAt: now }] }, /重置/],
    [{ ...quota, windows: [] }, /无效/],
    [{ ...quota, windows: [...quota.windows, { minutes: 10080, remaining: 0, resetsAt: null }] }, /耗尽/],
  ]) {
    const result = take(db, 'denied', ['screen:main', 'inference'], { quota: sample })
    assert.equal(result.ok, false)
    assert.match(result.reason, reason)
    assert.deepEqual(resourceSnapshot(db, now), empty)
  }
  assert.deepEqual(take(db, 'accepted', ['inference']), ok)
  assert.deepEqual(resourceSnapshot(db, now).inference, { capacity: 2, used: 1, available: 1 })
})

test('one slot per distinct resource, independent pools and no partial reservation on refusal', t => {
  const db = setup(t)
  configureResources(db, { 'inference:dsh': 1, 'screen:other': 1 })
  assert.deepEqual(take(db, 'A', ['inference', 'inference', 'screen:main']), ok)
  const before = resourceSnapshot(db, now)
  assert.equal(before.inference.used, 1)
  assert.equal(take(db, 'B', ['container:local', 'inference', 'screen:main']).ok, false)
  assert.equal(take(db, 'C', ['container:local', 'unconfigured']).ok, false)
  assert.equal(take(db, 'A', ['container:local']).ok, false)
  assert.deepEqual(resourceSnapshot(db, now), before)
  assert.deepEqual(take(db, 'B', ['inference', 'container:local']), ok)
  assert.equal(take(db, 'C', ['inference']).ok, false)
  assert.deepEqual(take(db, 'D', ['inference:dsh', 'screen:other', 'container:local'], { quota: null }), ok)
  assert.equal(take(db, 'E', ['inference:dsh']).ok, false)
  assert.equal(take(db, 'F', ['container:local']).ok, false)
  assert.deepEqual(take(db, 'G', [], { quota: null }), ok)
  for (const value of Object.values(resourceSnapshot(db, now))) {
    assert.equal(value.available, 0)
    assert.equal(value.used, value.capacity)
  }
})

test('two file connections serialize claims, waiting and failure return all slots in the outer transaction', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-order-resources-'))
  const path = join(directory, 'orders.sqlite')
  const a = new DatabaseSync(path)
  const b = new DatabaseSync(path)
  t.after(() => {
    a.close()
    b.close()
    rmSync(directory, { recursive: true, force: true })
  })
  a.exec('PRAGMA journal_mode=WAL')
  b.exec('PRAGMA busy_timeout=0')
  installResources(a)
  configureResources(a, limits)
  const needs = ['screen:main', 'inference']
  a.exec('BEGIN IMMEDIATE')
  assert.deepEqual(reserveResources(a, request('first', needs)), ok)
  assert.equal(resourceSnapshot(b, now)['screen:main'].used, 0)
  assert.throws(() => b.exec('BEGIN IMMEDIATE'), error => error.errcode === 5)
  a.exec('COMMIT')
  assert.equal(take(b, 'second', needs).ok, false)
  assert.deepEqual(take(b, 'other', ['container:local']), ok)
  a.exec('BEGIN IMMEDIATE')
  assert.equal(releaseResources(a, 'first'), 2)
  assert.equal(resourceSnapshot(b, now)['screen:main'].used, 1)
  a.exec('ROLLBACK')
  assert.equal(take(b, 'second', needs).ok, false)
  // The outer order writer now commits a wait transition.
  assert.equal(atomic(a, () => releaseResources(a, 'first')), 2)
  assert.deepEqual(take(b, 'second', needs), ok)
  assert.equal(atomic(a, () => releaseResources(a, 'first')), 0)
  assert.equal(take(a, 'third', needs).ok, false)
  // A failed run uses the same release path. Unrelated work continues.
  assert.equal(atomic(b, () => releaseResources(b, 'second')), 2)
  assert.equal(resourceSnapshot(a, now)['container:local'].used, 1)
  assert.deepEqual(take(a, 'third', needs), ok)
})

test('renew all resources together, reclaim exactly at expiry and fence late releases and renewals', t => {
  const db = setup(t)
  const needs = ['inference', 'screen:main']
  assert.deepEqual(take(db, 'old', needs), ok)
  assert.equal(atomic(db, () => renewResources(db, 'old', now + 200, now + 99)), 2)
  assert.equal(take(db, 'next', needs, { now: now + 100, until: now + 300 }).ok, false)
  assert.equal(resourceSnapshot(db, now + 199)['screen:main'].used, 1)
  assert.equal(resourceSnapshot(db, now + 200)['screen:main'].used, 0)
  assert.equal(atomic(db, () => renewResources(db, 'old', now + 300, now + 200)), 0)
  assert.deepEqual(take(db, 'next', needs, { now: now + 200, until: now + 300 }), ok)
  assert.equal(atomic(db, () => releaseResources(db, 'old')), 0)
  assert.equal(atomic(db, () => renewResources(db, 'old', now + 400, now + 220)), 0)
  assert.equal(resourceSnapshot(db, now + 220)['screen:main'].used, 1)
  assert.equal(resourceSnapshot(db, now + 300).inference.used, 0)
})

test('a capacity decrease drains existing leases without evicting or silently resetting them', t => {
  const db = setup(t)
  for (const id of ['A', 'B']) assert.deepEqual(take(db, id, ['inference']), ok)
  installResources(db)
  configureResources(db, { inference: 1 })
  assert.deepEqual(resourceSnapshot(db, now).inference, { capacity: 1, used: 2, available: 0 })
  assert.equal(take(db, 'C', ['inference']).ok, false)
  atomic(db, () => releaseResources(db, 'A'))
  assert.equal(take(db, 'C', ['inference']).ok, false)
  atomic(db, () => releaseResources(db, 'B'))
  configureResources(db, { inference: 0 })
  assert.equal(take(db, 'C', ['inference']).ok, false)
  configureResources(db, { inference: 1 })
  assert.deepEqual(take(db, 'C', ['inference']), ok)
  assert.equal(resourceSnapshot(db, now)['screen:main'].capacity, 1)
})

test('invalid configuration, invalid requests and out-of-transaction writes cannot change reservations', t => {
  const db = setup(t)
  const before = resourceSnapshot(db, now)
  for (const patch of [
    { inference: 6, 'screen:main': 2 }, { inference: -1 }, { inference: 1.5 }, { inference: '2' },
    { 'screen:': 1 }, { 'inference:codex': 1 }, { 'screen:main\0alias': 1 }, null, [],
  ]) assert.throws(() => configureResources(db, patch))
  for (const options of [
    { leaseId: '' }, { leaseId: 'A\0B' }, { needs: 'inference' }, { needs: ['inference', null] },
    { needs: ['inference', ''] }, { now: NaN }, { until: now }, { until: Infinity },
  ]) assert.equal(take(db, 'A', ['inference'], options).ok, false)
  assert.throws(() => reserveResources(db, request('A', ['inference'])), /事务/)
  assert.throws(() => releaseResources(db, 'A'), /事务/)
  assert.throws(() => renewResources(db, 'A', now + 1, now), /事务/)
  assert.deepEqual(resourceSnapshot(db, now), before)
})

test('a caller rollback undoes the full claim, and a snapshot reveals only capacity and use', t => {
  const db = setup(t)
  const before = resourceSnapshot(db, now)
  assert.throws(() => atomic(db, () => {
    assert.deepEqual(reserveResources(db, request('rollback', ['inference', 'screen:main'])), ok)
    throw new Error('order transition failed')
  }), /order transition failed/)
  assert.deepEqual(resourceSnapshot(db, now), before)
  assert.deepEqual(take(db, 'private-lease-id', ['inference']), ok)
  assert.deepEqual(resourceSnapshot(db, now), {
    inference: { capacity: 2, used: 1, available: 1 },
    'screen:main': { capacity: 1, used: 0, available: 1 },
    'container:local': { capacity: 2, used: 0, available: 2 },
  })
})

test('an abort on the second resource leaves the first unreserved even if the caller catches it', t => {
  const db = setup(t)
  db.exec(`CREATE TEMP TRIGGER simulate_write_error BEFORE INSERT ON order_resource_holds
    WHEN NEW.name='screen:main' BEGIN SELECT RAISE(ABORT,'simulated write failure'); END`)
  const before = resourceSnapshot(db, now)
  atomic(db, () => {
    assert.throws(() => reserveResources(db, request('A', ['inference', 'screen:main'])), /simulated write failure/)
    assert.deepEqual(resourceSnapshot(db, now), before)
  })
  assert.deepEqual(resourceSnapshot(db, now), before)
})

test('reopening retains limits and unexpired holds, excludes quota data and preserves legacy tables', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-order-reopen-'))
  const file = join(directory, 'orders.sqlite')
  let db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TABLE jobs(id TEXT,amount INTEGER);
      CREATE TABLE leases(node TEXT,session TEXT,expires INTEGER);
      INSERT INTO jobs VALUES('legacy',17);
      INSERT INTO leases VALUES('bot','online',42)`)
    installResources(db)
    configureResources(db, limits)
    const id = "lease-with-'quoted'-id"
    assert.deepEqual(take(db, id, ['inference', 'screen:main'], {
      quota: { ...quota, extra: 'SYNTHETIC_QUOTA_FIELD' },
    }), ok)
    db.close()
    const bytes = readFileSync(file)
    assert.ok(!bytes.includes('SYNTHETIC_QUOTA_FIELD'))
    assert.ok(!bytes.includes(quota.poolId))
    db = new DatabaseSync(file)
    installResources(db)
    assert.equal(take(db, 'other', ['screen:main']).ok, false)
    assert.deepEqual(resourceSnapshot(db, now).inference, { capacity: 2, used: 1, available: 1 })
    assert.equal(atomic(db, () => releaseResources(db, id)), 2)
    assert.deepEqual(take(db, 'other', ['screen:main']), ok)
    assert.deepEqual({ ...db.prepare('SELECT * FROM jobs').get() }, { id: 'legacy', amount: 17 })
    assert.deepEqual({ ...db.prepare('SELECT * FROM leases').get() }, { node: 'bot', session: 'online', expires: 42 })
  } finally {
    if (db.isOpen) db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('eight order database workers respect the screen, container and inference limits in successive waves', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-order-workers-'))
  hardenWindowsAclSync(directory, { isDir: true })
  const db = openOrderDatabase(directory, { ...limits, inference: 8 })
  const root = new URL('../lib/', import.meta.url).href
  const script = `
    const { workerData: { directory, root }, parentPort } = require('node:worker_threads')
    parentPort.on('message', async request => {
      const { openOrderDatabase } = await import(root + 'order-database.mjs')
      const { atomic } = await import(root + 'store.mjs')
      const { reserveResources } = await import(root + 'order-resources.mjs')
      const db = openOrderDatabase(directory)
      let result
      try { result = atomic(db, () => reserveResources(db, request)) }
      finally { db.close() }
      parentPort.postMessage(result)
    })
  `
  const workers = []
  try {
    for (let i = 0; i < 8; i++) {
      workers.push(new Worker(script, { eval: true, execArgv: [], workerData: { directory, root } }))
    }
    for (const [extra, expected] of [['screen:main', 1], ['container:local', 2], [null, 8]]) {
      const needs = extra ? ['inference', extra] : ['inference']
      const claims = workers.map((_, i) => request(`wave-${expected}-worker-${i}`, needs))
      const results = await Promise.all(workers.map(async (worker, i) => {
        const reply = once(worker, 'message')
        worker.postMessage(claims[i])
        return (await reply)[0]
      }))
      assert.equal(results.filter(result => result.ok).length, expected)
      for (const [name, resource] of Object.entries(resourceSnapshot(db, now))) {
        assert.equal(resource.used, needs.includes(name) ? expected : 0)
      }
      atomic(db, () => claims.forEach(({ leaseId }, i) => {
        assert.equal(releaseResources(db, leaseId), results[i].ok ? needs.length : 0)
      }))
      assert.ok(Object.values(resourceSnapshot(db, now)).every(resource => resource.used === 0))
    }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
