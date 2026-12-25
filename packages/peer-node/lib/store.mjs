import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { assertNotSymlinkSync, hardenWindowsAclSync, isWindows } from './fs-security.mjs'

export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function check(condition, message, status) {
  if (!condition) throw new RequestError(message, status)
}

export function field(value, label, max, required = false) {
  check(typeof value === 'string' && value.length <= max && !value.includes('\0'),
    `${label}最多 ${max} 个字符`)
  const result = value.trim()
  if (required) check(result, `请填写${label}`)
  return result
}

export function tags(value, label, count = 24) {
  check(Array.isArray(value) && value.length <= count, `${label}最多 ${count} 项`)
  return [...new Set(value.map(tag => field(tag, label, 60, true)))]
}

export function page({ after, before, limit = 100 }) {
  check([after, before].every(n => n == null || (Number.isSafeInteger(n) && n >= 0))
    && Number.isSafeInteger(limit) && limit >= 1 && limit <= 300, '分页参数无效')
  return { after: after ?? 0, before: before ?? Number.MAX_SAFE_INTEGER, limit }
}

export function openStore(directory) {
  const memory = directory === ':memory:'
  if (!memory) {
    const dirBefore = assertNotSymlinkSync(directory, { allowMissing: true, expectDir: true })
    const createdDir = !dirBefore && Boolean(mkdirSync(directory, { recursive: true, mode: 0o700 }))
    if (isWindows && createdDir) hardenWindowsAclSync(directory, { isDir: true })
  }
  const db = new DatabaseSync(memory ? ':memory:' : join(directory, 'relay.sqlite'))
  db.exec(`
    PRAGMA busy_timeout=4000;
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY, identity TEXT NOT NULL, name TEXT UNIQUE NOT NULL COLLATE NOCASE,
      kind TEXT NOT NULL, origin TEXT NOT NULL, parent TEXT REFERENCES nodes(id),
      born INTEGER NOT NULL, profile TEXT NOT NULL,
      onlineSince INTEGER, totalMs INTEGER NOT NULL DEFAULT 0, lastSeen INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leases (
      node TEXT NOT NULL REFERENCES nodes(id), session TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY (node,session)
    );
    CREATE INDEX IF NOT EXISTS lease_expiry ON leases(expires);
    CREATE TABLE IF NOT EXISTS observations (
      node TEXT NOT NULL REFERENCES nodes(id), session TEXT NOT NULL, at INTEGER NOT NULL,
      sealed TEXT NOT NULL, PRIMARY KEY (node, session)
    );
    CREATE TABLE IF NOT EXISTS used (
      nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS nonce_expiry ON used(expires);
    CREATE TABLE IF NOT EXISTS tickets (
      digest TEXT PRIMARY KEY, issuer TEXT NOT NULL REFERENCES nodes(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ticket_targets (
      digest TEXT PRIMARY KEY REFERENCES tickets(digest) ON DELETE CASCADE, child TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL COLLATE NOCASE, description TEXT NOT NULL,
      owner TEXT REFERENCES nodes(id), pair TEXT UNIQUE, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_forms (
      channel TEXT PRIMARY KEY REFERENCES channels(id),
      kind TEXT NOT NULL CHECK(kind IN ('column','group')), title TEXT, members TEXT,
      CHECK((kind='group' AND title IS NOT NULL AND members IS NOT NULL)
         OR (kind='column' AND title IS NULL AND members IS NULL))
    );
    CREATE VIEW IF NOT EXISTS channel_directory AS
      SELECT c.rowid AS ordinal, c.id, coalesce(f.title,c.name) AS name, c.description, c.owner, c.created,
        coalesce(f.kind, CASE WHEN c.pair IS NULL THEN 'channel' ELSE 'pair' END) AS kind,
        coalesce(f.members,c.pair) AS audience
      FROM channels c LEFT JOIN channel_forms f ON f.channel=c.id;
    CREATE TABLE IF NOT EXISTS preferences (
      node TEXT PRIMARY KEY REFERENCES nodes(id), channel TEXT NOT NULL REFERENCES channels(id)
    );
    CREATE TABLE IF NOT EXISTS subscriptions (
      node TEXT NOT NULL REFERENCES nodes(id), channel TEXT NOT NULL REFERENCES channels(id),
      PRIMARY KEY (node,channel)
    );
    CREATE TABLE IF NOT EXISTS relations (
      node TEXT NOT NULL REFERENCES nodes(id), target TEXT NOT NULL REFERENCES nodes(id), kind TEXT NOT NULL,
      PRIMARY KEY (node,target,kind)
    );
    CREATE TABLE IF NOT EXISTS contacts (
      owner TEXT NOT NULL REFERENCES nodes(id), target TEXT NOT NULL REFERENCES nodes(id),
      via TEXT NOT NULL, source TEXT REFERENCES nodes(id), ref TEXT, at INTEGER NOT NULL,
      PRIMARY KEY(owner,target)
    );
    CREATE TABLE IF NOT EXISTS introductions (
      message TEXT PRIMARY KEY REFERENCES messages(id), subject TEXT NOT NULL REFERENCES nodes(id)
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, node TEXT NOT NULL REFERENCES nodes(id),
      kind TEXT NOT NULL, detail TEXT NOT NULL, scope TEXT REFERENCES channels(id)
    );
    CREATE TABLE IF NOT EXISTS event_channels (
      seq INTEGER NOT NULL REFERENCES events(seq), channel TEXT NOT NULL REFERENCES channels(id),
      PRIMARY KEY (channel,seq)
    );
    CREATE INDEX IF NOT EXISTS node_timeline ON events(node,seq);
    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY, author TEXT NOT NULL REFERENCES nodes(id), runId TEXT NOT NULL,
      previousId TEXT UNIQUE REFERENCES roles(id), version INTEGER NOT NULL, root TEXT NOT NULL,
      at INTEGER NOT NULL, data TEXT NOT NULL, reviewer TEXT REFERENCES nodes(id), note TEXT, reviewedAt INTEGER,
      UNIQUE (author,runId)
    );
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL,
      sender TEXT NOT NULL REFERENCES nodes(id), channel TEXT NOT NULL REFERENCES channels(id),
      mode TEXT NOT NULL, subject TEXT NOT NULL, text TEXT, sealed TEXT,
      parentId TEXT REFERENCES messages(id), requestId TEXT NOT NULL, UNIQUE(sender,requestId)
    );
    CREATE INDEX IF NOT EXISTS channel_feed ON messages(channel,seq);
    CREATE INDEX IF NOT EXISTS thread ON messages(parentId);
    CREATE TABLE IF NOT EXISTS delivery (
      message TEXT NOT NULL REFERENCES messages(id), target TEXT NOT NULL REFERENCES nodes(id), ackedAt INTEGER,
      PRIMARY KEY(message,target)
    );
    CREATE INDEX IF NOT EXISTS inbox ON delivery(target,ackedAt,message);
  `)
  db.prepare("INSERT OR IGNORE INTO settings VALUES('id',?)").run(crypto.randomUUID())
  db.prepare("INSERT OR IGNORE INTO channels VALUES ('plaza','全体大厅','跨工作区交流与公告',NULL,NULL,?)")
    .run(Date.now())
  return db
}

export function atomic(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function channelView({ ordinal, audience, ...row }) {
  return {
    ...row, pair: row.kind === 'pair' ? JSON.parse(audience) : null,
    group: row.kind === 'group' ? JSON.parse(audience) : null,
  }
}

export function channelFor(db, id, viewer) {
  const row = db.prepare(`SELECT * FROM channel_directory WHERE id=?
    AND (audience IS NULL OR EXISTS(SELECT 1 FROM json_each(audience) WHERE value=?))`)
    .get(field(id, '频道', 80, true), viewer)
  check(row, '频道不存在或不可见', 404)
  return channelView(row)
}

export function peer(db, id, from) {
  check(typeof id === 'string' && id !== from && db.prepare('SELECT id FROM nodes WHERE id=?').get(id),
    '请选择其他已登记的节点')
  return id
}

// Snapshot channel membership at event time. Joining tomorrow cannot backfill
// yesterday's heartbeat into a channel where this participant was not present.
export function record(db, at, node, kind, detail = {}, channel = null) {
  const { lastInsertRowid: seq } = db.prepare(
    'INSERT INTO events (at,node,kind,detail,scope) VALUES (?,?,?,?,?)'
  ).run(at, node, kind, JSON.stringify(detail), channel)
  if (channel) {
    db.prepare('INSERT INTO event_channels VALUES (?,?)').run(seq, channel)
  } else {
    db.prepare('INSERT INTO event_channels SELECT ?,channel FROM subscriptions WHERE node=?').run(seq, node)
  }
}

export function history(db, viewer, filter, contactsOnly = false) {
  const { before, after, limit } = page(filter)
  if (filter.channel) channelFor(db, filter.channel, viewer)
  if (filter.node) field(filter.node, '节点', 80, true)
  const first = filter.after != null
  const rows = db.prepare(`
    SELECT e.* FROM events e LEFT JOIN channel_directory c ON e.scope=c.id
    WHERE (c.audience IS NULL OR EXISTS(SELECT 1 FROM json_each(c.audience) WHERE value=?))
      AND (?=0 OR e.node=? OR e.node IN (SELECT target FROM contacts WHERE owner=?))
      AND (? IS NULL OR e.node=?) AND e.seq>? AND e.seq<?
      AND (? IS NULL OR e.seq IN (SELECT seq FROM event_channels WHERE channel=?))
    ORDER BY e.seq ${first ? 'ASC' : 'DESC'} LIMIT ?
  `).all(viewer, Number(contactsOnly), viewer, viewer, filter.node || null, filter.node || null, after, before,
    filter.channel || null, filter.channel || null, limit + 1)
  const more = rows.length > limit
  if (more) rows.pop()
  if (!first) rows.reverse()
  return { events: rows.map(row => ({ ...row, detail: JSON.parse(row.detail) })), more }
}
