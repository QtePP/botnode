import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { atomic, openStore, RequestError } from '../lib/store.mjs'
import {
  assertHandbook, inspectLesson, installKnowledge, proposeLesson, readHandbook, reviewLesson,
} from '../lib/order-knowledge.mjs'

const clarify = { condition: 'ambiguous_order', action: 'clarify_order' }
const verify = { condition: 'missing_receipt', action: 'verify_effect' }
const expert = 'expert-1'
const worker = 'author-id-private'
const reviewer = 'reviewer-id-private'
const source = { expert, orderId: 'desk-A', revision: 1, worker, lesson: clarify, now: 10 }
const empty = { version: 0, lessons: [] }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  atomic(db, () => installKnowledge(db))
  return db
}

function propose(db, overrides = {}) {
  return atomic(db, () => proposeLesson(db, { ...source, ...overrides }))
}

function review(db, id, overrides = {}) {
  return atomic(db, () => reviewLesson(db, { expert, id, reviewer, accept: true, now: 20, ...overrides }))
}

function fails(status, operation) {
  assert.throws(operation, error => error instanceof RequestError && error.status === status)
}

test('a worker reads only the pinned, immutable edition for this expert', t => {
  const db = fixture(t)
  const first = propose(db)
  assert.deepEqual(first, { id: first.id, status: 'pending', version: null, duplicate: false })
  assert.deepEqual(readHandbook(db, expert), empty)
  assert.deepEqual(inspectLesson(db, expert, first.id), {
    id: first.id, orderId: source.orderId, revision: 1, lesson: clarify, status: 'pending', version: null,
  })
  fails(404, () => inspectLesson(db, 'other', first.id))
  fails(404, () => review(db, first.id, { expert: 'other' }))
  fails(403, () => review(db, first.id, { reviewer: worker }))
  assert.deepEqual(review(db, first.id), { id: first.id, status: 'accepted', version: 1, duplicate: false })
  const pinned = readHandbook(db, expert)
  assert.deepEqual(pinned, { version: 1, lessons: [clarify] })
  assert.throws(() => { pinned.version = 2 }, TypeError)
  assert.throws(() => { pinned.lessons[0].action = 'other' }, TypeError)
  assert.throws(() => pinned.lessons.push(verify), TypeError)
  const second = propose(db, { revision: 2, lesson: verify })
  assert.notEqual(second.id, first.id)
  assert.equal(review(db, second.id).version, 2)
  assert.deepEqual(readHandbook(db, expert), { version: 2, lessons: [clarify, verify] })
  assert.deepEqual(readHandbook(db, expert, 1), pinned)
  assert.deepEqual(readHandbook(db, expert, 0), empty)
  fails(404, () => readHandbook(db, expert, 3))
  assert.deepEqual(readHandbook(db, 'other'), empty)
  fails(404, () => readHandbook(db, 'other', 1))
  const other = propose(db, { expert: 'other', lesson: verify })
  assert.equal(review(db, other.id, { expert: 'other' }).version, 1)
  assert.deepEqual(readHandbook(db, 'other'), { version: 1, lessons: [verify] })
  assert.deepEqual(readHandbook(db, expert, 1), pinned)
})

test('source retries cannot replace proposals, rejection or an independent verdict', t => {
  const db = fixture(t)
  const pending = propose(db)
  assert.deepEqual(propose(db, { now: 11 }), { ...pending, duplicate: true })
  fails(409, () => propose(db, { lesson: verify }))
  fails(409, () => propose(db, { worker: 'impostor' }))
  fails(409, () => review(db, pending.id, { now: 9 }))
  const rejected = review(db, pending.id, { accept: false })
  assert.deepEqual(rejected, { id: pending.id, status: 'rejected', version: null, duplicate: false })
  assert.deepEqual(review(db, pending.id, { accept: false }), { ...rejected, duplicate: true })
  assert.deepEqual(propose(db), { ...rejected, duplicate: true })
  fails(409, () => review(db, pending.id))
  fails(409, () => review(db, pending.id, { reviewer: 'different', accept: false }))
  assert.deepEqual(readHandbook(db, expert), empty)
  const revised = propose(db, { revision: 2 })
  const accepted = review(db, revised.id)
  assert.equal(accepted.version, 1)
  assert.deepEqual(review(db, revised.id, { now: 21 }), { ...accepted, duplicate: true })
  fails(409, () => review(db, revised.id, { accept: false }))
  assert.deepEqual(propose(db, { revision: 2 }), { ...accepted, duplicate: true })
})

test('equal procedures on separate orders have independent IDs and one publication', t => {
  const db = fixture(t)
  const a = propose(db)
  const b = propose(db, { orderId: 'desk-B', worker: reviewer })
  assert.notEqual(b.id, a.id)
  assert.equal(review(db, a.id).version, 1)
  assert.equal(inspectLesson(db, expert, b.id).status, 'pending')
  fails(403, () => review(db, b.id))
  const c = propose(db, { orderId: 'desk-C', lesson: verify })
  assert.equal(review(db, c.id).version, 2)
  assert.equal(review(db, b.id, { reviewer: worker }).version, 1)
  assert.deepEqual(readHandbook(db, expert), { version: 2, lessons: [clarify, verify] })
})

test('a closed vocabulary prevents free text, identity and evidence from reaching the handbook', t => {
  const db = fixture(t)
  const secret = 'SYNTHETIC-ONLY-DO-NOT-COPY'
  let getterRead = false
  const bad = [
    null, [], secret, {}, { condition: secret, action: clarify.action },
    { ...clarify, action: secret }, { ...clarify, action: verify.action },
    { ...clarify, condition: 'toString' }, { ...clarify, toJSON: () => secret },
    Object.create(clarify), Object.defineProperty({ ...clarify }, 'hidden', { value: secret }),
    { ...clarify, get action() { getterRead = true; return clarify.action } },
    ...['credential', 'message', 'receipt', 'worker', 'reviewer', 'evidence', 'orderId', 'checkpoint']
      .map(key => ({ ...clarify, [key]: secret })),
  ]
  for (const lesson of bad) {
    assert.throws(() => propose(db, { lesson }), error => error.status === 400 && !error.message.includes(secret))
    fails(400, () => assertHandbook({ version: 1, lessons: [lesson] }))
  }
  assert.equal(getterRead, false)
  const input = { version: 1, lessons: [{ ...clarify }] }
  const copy = assertHandbook(input)
  input.lessons[0].condition = secret
  assert.deepEqual(copy, { version: 1, lessons: [clarify] })
  for (const invalid of [
    { ...empty, extra: secret }, { version: 1, lessons: [] },
    { version: 1, lessons: Array(1) }, { version: 2, lessons: [clarify, clarify] },
    { version: 1, lessons: Object.assign([clarify], { private: secret }) },
  ]) fails(400, () => assertHandbook(invalid))
  const { id } = propose(db, { evidence: secret, receipt: secret })
  review(db, id, { note: secret, token: secret })
  const privateRows = JSON.stringify(db.prepare('SELECT * FROM order_lesson_proposals').all())
  for (const value of [secret, worker, reviewer]) assert.equal(privateRows.includes(value), false)
  assert.deepEqual(readHandbook(db, expert), { version: 1, lessons: [clarify] })
  db.prepare('UPDATE order_handbook SET action=?').run(secret)
  fails(400, () => readHandbook(db, expert))
})

test('malformed metadata and unscoped writes fail closed', t => {
  const db = fixture(t)
  fails(500, () => proposeLesson(db, source))
  for (const invalid of [
    { worker: '' }, { worker: 'worker\0x' }, { worker: 'user text' }, { expert: null },
    { orderId: 'a'.repeat(161) }, { revision: 0 }, { revision: 1.1 }, { now: '10' },
  ]) fails(400, () => propose(db, invalid))
  for (const version of [-1, '1', null, NaN, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    fails(400, () => readHandbook(db, expert, version))
  }
  const { id } = propose(db)
  fails(500, () => reviewLesson(db, { expert, id, reviewer, accept: true, now: 20 }))
  for (const invalid of [{ accept: 'true' }, { accept: 1 }, { reviewer: worker + ' ' }, { now: Infinity }]) {
    fails(400, () => review(db, id, invalid))
  }
  assert.equal(inspectLesson(db, expert, id).status, 'pending')
})

test('two SQLite writers serialize publication, roll back on failure and recover after reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pn32-knowledge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const a = openStore(dir)
  const b = openStore(dir)
  try {
    installKnowledge(a)
    installKnowledge(b)
    b.exec('PRAGMA busy_timeout=1')
    const { id } = propose(a)
    const decision = { expert, id, reviewer, accept: true, now: 20 }
    assert.throws(() => atomic(a, () => {
      reviewLesson(a, decision)
      assert.equal(readHandbook(a, expert).version, 1)
      assert.deepEqual(readHandbook(b, expert), empty)
      assert.throws(() => review(b, id), error => error.errcode === 5)
      throw new Error('simulated order rollback')
    }), /simulated order rollback/)
    assert.deepEqual(readHandbook(b, expert), empty)
    assert.equal(inspectLesson(b, expert, id).status, 'pending')
    const published = review(b, id)
    assert.deepEqual(review(a, id), { ...published, duplicate: true })
    fails(409, () => review(a, id, { reviewer: 'late' }))
    const candidate = propose(a, { orderId: 'desk-B' })
    assert.equal(review(b, candidate.id).version, 1)
    for (const file of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, file))
      for (const value of [worker, reviewer]) assert.equal(bytes.includes(value), false)
    }
  } finally {
    a.close()
    b.close()
  }
  const db = openStore(dir)
  try {
    installKnowledge(db)
    assert.deepEqual(readHandbook(db, expert, 0), empty)
    assert.deepEqual(readHandbook(db, expert), { version: 1, lessons: [clarify] })
    assert.equal(propose(db).status, 'accepted')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    db.close()
  }
})

test('eight reviewers race on four orders, with one verdict per order and one edition', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pn32-review-'))
  const file = join(dir, 'orders.sqlite')
  const db = new DatabaseSync(file)
  const workers = []
  t.after(async () => {
    await Promise.all(workers.map(w => w.terminate()))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  db.exec('PRAGMA journal_mode=WAL')
  installKnowledge(db)
  const ids = Array.from({ length: 4 }, (_, i) => propose(db, { orderId: 'desk-' + i }).id)
  const program = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads'
    import { DatabaseSync } from 'node:sqlite'
    import { atomic } from '${new URL('../lib/store.mjs', import.meta.url)}'
    import { reviewLesson } from '${new URL('../lib/order-knowledge.mjs', import.meta.url)}'
    const db = new DatabaseSync(workerData.file)
    db.exec('PRAGMA busy_timeout=5000')
    parentPort.once('message', () => {
      try { parentPort.postMessage(atomic(db, () => reviewLesson(db, workerData.decision))) }
      catch (error) { parentPort.postMessage({ conflict: error.status }) }
      finally { db.close() }
    })
    parentPort.postMessage('ready')
  `))
  for (let i = 0; i < 8; i++) {
    const decision = { expert, id: ids[i % 4], reviewer: 'review-' + i, accept: true, now: 20 }
    workers.push(new Worker(program, { workerData: { file, decision } }))
  }
  await Promise.all(workers.map(w => once(w, 'message')))
  const results = Promise.all(workers.map(w => once(w, 'message')))
  for (const w of workers) w.postMessage('start')
  const rows = (await results).flat()
  const accepted = rows.filter(row => row.status === 'accepted' && row.version === 1)
  assert.deepEqual(accepted.map(row => row.id).sort(), ids.sort())
  assert.equal(rows.filter(row => row.conflict === 409).length, 4)
  assert.deepEqual(readHandbook(db, expert), { version: 1, lessons: [clarify] })
})
