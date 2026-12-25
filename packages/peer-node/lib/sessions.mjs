import { check, field, record } from './store.mjs'
import { acknowledge, messageById, send } from './messages.mjs'
import { validateSealed } from '../web/identity.js'

const leaseMs = 180_000
export function installSessions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      token TEXT PRIMARY KEY, node TEXT NOT NULL REFERENCES nodes(id),
      incoming TEXT NOT NULL REFERENCES messages(id), peer TEXT NOT NULL REFERENCES nodes(id),
      status TEXT NOT NULL, reason TEXT, started INTEGER NOT NULL, until INTEGER NOT NULL, ended INTEGER,
      reply TEXT UNIQUE REFERENCES messages(id), version INTEGER, usage TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_turn ON turns(node) WHERE status='active';
    CREATE UNIQUE INDEX IF NOT EXISTS completed_turn ON turns(node,incoming) WHERE status='done';
    CREATE INDEX IF NOT EXISTS session_history ON turns(node,started);
    CREATE TABLE IF NOT EXISTS checkpoints (
      node TEXT NOT NULL REFERENCES nodes(id), peer TEXT NOT NULL REFERENCES nodes(id),
      version INTEGER NOT NULL, sealed TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(node,peer)
    );
  `)
}

export function expireSessions(db, now) {
  db.prepare(`UPDATE turns SET status='blocked',reason='interrupted',ended=until
    WHERE status='active' AND until<=?`).run(now)
}

// Only an individually addressed, still-unhandled private letter can start a
// turn. The generated answer is a delivery, never a recursive wake event.
const eligible = `FROM delivery d JOIN messages m ON m.id=d.message
  WHERE d.target=? AND d.ackedAt IS NULL AND m.mode='private'
    AND m.requestId NOT GLOB 'bn32-result-*'
    AND m.requestId NOT GLOB 'bn32-order-*'
    AND m.requestId NOT GLOB 'pee1-receipt-*'
    AND m.requestId NOT GLOB 'pee1-triage-receipt-*'
    AND NOT EXISTS (SELECT 1 FROM delivery other WHERE other.message=m.id AND other.target<>d.target)
    AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.reply=m.id)`

function nextLetter(db, node, allowedSenders = null) {
  check(allowedSenders === null || (Array.isArray(allowedSenders) &&
    allowedSenders.every(item => typeof item === 'string')), '来源名单无效')
  const allowed = allowedSenders && JSON.stringify(allowedSenders)
  return db.prepare(`SELECT m.id,m.sender ${eligible}
    AND (? IS NULL OR m.sender IN (SELECT value FROM json_each(?))) ORDER BY m.seq LIMIT 1`)
    .get(node, allowed, allowed)
}

function current(db, node, letter) {
  const active = db.prepare("SELECT * FROM turns WHERE node=? AND status='active'").get(node)
  if (active) return active
  if (!letter) return null
  return db.prepare(`SELECT * FROM turns WHERE node=? AND incoming=? AND status='blocked'
    ORDER BY rowid DESC LIMIT 1`).get(node, letter.id)
}

function memory(db, node, peer) {
  const row = peer && db.prepare('SELECT sealed FROM checkpoints WHERE node=? AND peer=?').get(node, peer)
  return row ? JSON.parse(row.sealed) : null
}

export function sessionState(db, node, allowedSenders) {
  const next = nextLetter(db, node, allowedSenders)
  const turn = current(db, node, next)
  const last = db.prepare('SELECT started FROM turns WHERE node=? ORDER BY rowid DESC LIMIT 1').get(node)
  const done = db.prepare(`SELECT ended,peer,version FROM turns WHERE node=? AND status='done'
    ORDER BY version DESC LIMIT 1`).get(node)
  const peer = turn?.peer || next?.sender || done?.peer
  const allowed = allowedSenders ? JSON.stringify(allowedSenders) : null
  const { count: pending } = db.prepare(`SELECT count(*) AS count ${eligible}
    AND (? IS NULL OR m.sender IN (SELECT value FROM json_each(?)))`).get(node, allowed, allowed)
  const recent = db.prepare(`SELECT started,ended,status,reason,usage FROM turns WHERE node=?
    ORDER BY rowid DESC LIMIT 12`).all(node).map(row => ({ ...row, usage: JSON.parse(row.usage || 'null') }))
  return {
    status: turn?.status || (pending ? 'pending' : 'sleeping'), pending, reason: turn?.reason,
    lastWake: last?.started ?? null, lastSleep: done?.ended ?? null, version: done?.version ?? 0,
    peer, checkpoint: memory(db, node, peer), recent,
  }
}

export function wake(db, node, body, now) {
  const next = nextLetter(db, node, body.allowedSenders)
  const running = current(db, node, next)
  if (running?.status === 'active') return { status: 'busy' }
  if (!next) return { status: 'sleeping' }
  if (running && body.retry !== true) return { status: 'blocked', reason: running.reason }
  const token = crypto.randomUUID()
  db.prepare(`INSERT INTO turns(token,node,incoming,peer,status,started,until)
    VALUES (?,?,?,?,'active',?,?)`).run(token, node, next.id, next.sender, now, now + leaseMs)
  record(db, now, node, 'wake')
  return {
    status: 'active', token, message: messageById(db, node, next.id),
    checkpoint: memory(db, node, next.sender),
  }
}

function findTurn(db, node, token) {
  const turn = db.prepare('SELECT * FROM turns WHERE token=? AND node=?').get(field(token, '唤醒编号', 64, true), node)
  check(turn, '没有对应的唤醒记录', 404)
  return turn
}

export function defer(db, node, { token, reason }, now) {
  const turn = findTurn(db, node, token)
  check(turn.status === 'active', '该轮已结束', 409)
  check(['interrupted','quota','runtime','failed'].includes(reason), '无效的暂缓原因')
  db.prepare("UPDATE turns SET status='blocked',reason=?,ended=? WHERE token=?").run(reason, now, token)
  record(db, now, node, 'suspend')
  return { status: 'blocked', reason }
}

function measuredUsage(input) {
  if (input == null) return null
  const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']
  const usage = {}
  for (const field of fields) {
    if (Number.isSafeInteger(input[field]) && input[field] >= 0) usage[field] = input[field]
  }
  return Object.keys(usage).length ? JSON.stringify(usage) : null
}

export function sleep(db, node, body, now) {
  const turn = findTurn(db, node, body.token)
  const result = (version, replyId, duplicate) => ({
    status: nextLetter(db, node) ? 'pending' : 'sleeping', version, replyId, duplicate,
  })
  if (turn.status === 'done') return result(turn.version, turn.reply, true)
  check(turn.status === 'active' && now < turn.until, '唤醒已结束，请先检查会话状态', 409)
  try { validateSealed(body.checkpoint, [node]) }
  catch { check(false, '会话摘要只允许本人加密保存') }
  check(body.checkpoint.ciphertext.length < 17000, '请进一步压缩会话摘要')
  const version = db.prepare('SELECT coalesce(max(version),0)+1 AS n FROM turns WHERE node=?').get(node).n
  const original = messageById(db, node, turn.incoming)
  let replyId = null
  if (body.answer) {
    const response = send(db, node, {
      mode: 'private', to: [turn.peer], channel: original.channel, parentId: original.id,
      sealed: body.answer, requestId: 'response-' + turn.token,
    }, now)
    replyId = response.message.id
  }
  // Commit the compact context, optional reply and inbox acknowledgement together.
  db.prepare('INSERT OR REPLACE INTO checkpoints VALUES (?,?,?,?,?)')
    .run(node, turn.peer, version, JSON.stringify(body.checkpoint), now)
  acknowledge(db, node, original.id, now)
  db.prepare(`UPDATE turns SET ended=?, status='done',reply=?,version=?,usage=? WHERE token=?`)
    .run(now, replyId, version, measuredUsage(body.usage), turn.token)
  record(db, now, node, 'sleep', { version })
  return result(version, replyId, false)
}
