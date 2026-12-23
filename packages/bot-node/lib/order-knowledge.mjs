import { createHash, randomUUID } from 'node:crypto'
import { atomic, check } from './store.mjs'

// Published pairs are permanent. New procedures get new codes so old snapshots
// always have the same meaning. None of these decisions grants a capability.
const procedures = new Map([
  ['ambiguous_order', 'clarify_order'],
  ['missing_receipt', 'verify_effect'],
  ['stale_revision', 'reload_revision'],
  ['unclear_dimensions', 'confirm_dimensions'],
  ['expired_lease', 'stop_execution'],
  ['unknown_quota', 'wait_for_capacity'],
])

function identifier(value) {
  check(typeof value === 'string' && value.length <= 160 && /^[\p{L}\p{N}_.:@-]+$/u.test(value),
    '工艺关联标识无效')
}

function counter(value) {
  return Number.isSafeInteger(value) && value >= 0
}

// Consume only plain data properties. Never serialize an untrusted input, even
// when its visible keys look like a preset.
function pair(value, left, right) {
  check(value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).length === 2, '工艺字段无效')
  return [left, right].map(key => Object.getOwnPropertyDescriptor(value, key)?.value)
}

function preset(value) {
  const [condition, action] = pair(value, 'condition', 'action')
  check(procedures.has(condition) && procedures.get(condition) === action, '请选择已定义的工艺步骤')
  return Object.freeze({ condition, action })
}

// This checks shape, not provenance. A worker's actual edition comes from the
// order's pinned expert/version, never from a caller-supplied replacement.
export function assertHandbook(value) {
  const [version, lessons] = pair(value, 'version', 'lessons')
  check(counter(version) && version <= procedures.size && Array.isArray(lessons)
    && lessons.length === version && Reflect.ownKeys(lessons).length === version + 1, '工艺快照无效')
  const clean = Array.from({ length: version }, (_, index) =>
    preset(Object.getOwnPropertyDescriptor(lessons, index)?.value))
  check(new Set(clean.map(item => item.condition)).size === version, '工艺步骤重复')
  return Object.freeze({ version, lessons: Object.freeze(clean) })
}

export function installKnowledge(db) {
  const install = () => db.exec(`
    CREATE TABLE IF NOT EXISTS order_handbook (
      expert TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
      condition TEXT NOT NULL, action TEXT NOT NULL,
      PRIMARY KEY(expert,version), UNIQUE(expert,condition)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS order_lesson_proposals (
      id TEXT PRIMARY KEY, expert TEXT NOT NULL, orderId TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>0), condition TEXT NOT NULL, action TEXT NOT NULL,
      workerDigest TEXT NOT NULL, proposedAt INTEGER NOT NULL, reviewerDigest TEXT, reviewedAt INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
      version INTEGER, UNIQUE(expert,orderId,revision),
      CHECK((status='pending')=(reviewerDigest IS NULL)),
      CHECK((status='pending')=(reviewedAt IS NULL)),
      CHECK((status='accepted')=(version IS NOT NULL)),
      CHECK(workerDigest<>reviewerDigest),
      FOREIGN KEY(expert,version) REFERENCES order_handbook(expert,version)
    ) STRICT;
  `)
  if (db.isTransaction) install()
  else atomic(db, install)
}

export function readHandbook(db, expert, version = undefined) {
  identifier(expert)
  check(version === undefined || counter(version), '工艺版本无效')
  const rows = db.prepare(`SELECT version,condition,action FROM order_handbook
    WHERE expert=? AND version<=? ORDER BY version`).all(expert, version ?? Number.MAX_SAFE_INTEGER)
  check(rows.every((row, index) => row.version === index + 1), '工艺版本不连续', 500)
  check(version === undefined || rows.length === version, '找不到该工艺版本', 404)
  return assertHandbook({ version: rows.length, lessons: rows.map(({ condition, action }) => ({ condition, action })) })
}

// The order service authenticates stable principals. A per-proposal digest lets
// us detect self-review and exact retries without copying those identities.
function digest(id, principal) {
  return createHash('sha256').update(id).update('\0').update(principal).digest('hex')
}

function result({ id, status, version }, duplicate) {
  return { id, status, version, duplicate }
}

function proposal(db, expert, id) {
  identifier(expert)
  identifier(id)
  const row = db.prepare('SELECT * FROM order_lesson_proposals WHERE expert=? AND id=?').get(expert, id)
  check(row, '找不到该工艺提案', 404)
  return row
}

// Internal to the order service. Use the source reference to recheck the
// delivery and reviewer authorization in the same transaction as review.
export function inspectLesson(db, expert, id) {
  const { orderId, revision, condition, action, status, version } = proposal(db, expert, id)
  return { id, orderId, revision, lesson: preset({ condition, action }), status, version }
}

export function proposeLesson(db, { expert, orderId, revision, worker, lesson, now }) {
  check(db.isTransaction, '工艺提案需要工单事务', 500)
  identifier(expert)
  identifier(orderId)
  identifier(worker)
  check(counter(revision) && revision > 0 && counter(now), '工单版本或提案时间无效')
  const { condition, action } = preset(lesson)
  const old = db.prepare(`SELECT * FROM order_lesson_proposals
    WHERE expert=? AND orderId=? AND revision=?`).get(expert, orderId, revision)
  if (old) {
    check(old.workerDigest === digest(old.id, worker) && old.condition === condition && old.action === action,
      '该工单版本已有其他工艺提案', 409)
    return result(old, true)
  }
  const id = randomUUID()
  db.prepare(`INSERT INTO order_lesson_proposals
    (id,expert,orderId,revision,condition,action,workerDigest,proposedAt) VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, expert, orderId, revision, condition, action, digest(id, worker), now)
  return result({ id, status: 'pending', version: null }, false)
}

export function reviewLesson(db, { expert, id, reviewer, accept, now }) {
  check(db.isTransaction, '工艺复核需要工单事务', 500)
  identifier(reviewer)
  check(typeof accept === 'boolean' && counter(now), '工艺复核结论或时间无效')
  const row = proposal(db, expert, id)
  const reviewerDigest = digest(id, reviewer)
  check(row.workerDigest !== reviewerDigest, '请由另一位参与者复核工艺', 403)
  const status = accept ? 'accepted' : 'rejected'
  if (row.status !== 'pending') {
    check(row.reviewerDigest === reviewerDigest && row.status === status, '该工艺提案已有复核结论', 409)
    return result(row, true)
  }
  check(now >= row.proposedAt, '复核时间早于提案', 409)
  let version = null
  if (accept) {
    const { condition, action } = preset({ condition: row.condition, action: row.action })
    // BEGIN IMMEDIATE serializes reviewers. A second order that arrived at the
    // same decision gets its own review but references the existing edition.
    db.prepare(`INSERT INTO order_handbook(expert,version,condition,action)
      SELECT ?,coalesce(max(version),0)+1,?,? FROM order_handbook WHERE expert=?
      ON CONFLICT(expert,condition) DO NOTHING`).run(expert, condition, action, expert)
    const published = db.prepare('SELECT version,action FROM order_handbook WHERE expert=? AND condition=?')
      .get(expert, condition)
    check(published?.action === action, '工艺步骤冲突', 409)
    version = published.version
  }
  const changed = db.prepare(`UPDATE order_lesson_proposals SET status=?,reviewerDigest=?,reviewedAt=?,version=?
    WHERE expert=? AND id=? AND status='pending'`).run(status, reviewerDigest, now, version, expert, id)
  check(changed.changes === 1, '该工艺提案已有复核结论', 409)
  return result({ id, status, version }, false)
}
