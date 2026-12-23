import { atomic, check } from './store.mjs'

// Give posts and help requests a shared, monotonic order. No per-recipient
// polling, routes or wake-ups run when a channel publishes a post.
export function installIdle(db) {
  function install() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS idle_order (
        seq INTEGER PRIMARY KEY,
        message TEXT UNIQUE REFERENCES messages(id), job TEXT UNIQUE REFERENCES jobs(id),
        CHECK ((message IS NULL) != (job IS NULL))
      );
      CREATE TABLE IF NOT EXISTS idle_readers (
        node TEXT PRIMARY KEY REFERENCES nodes(id), seen INTEGER NOT NULL DEFAULT 0,
        pending TEXT, cursor TEXT, lastAck TEXT
      );
      CREATE TABLE IF NOT EXISTS idle_scans (
        node TEXT PRIMARY KEY REFERENCES nodes(id), through INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS idle_new_subscription AFTER INSERT ON subscriptions
        BEGIN DELETE FROM idle_scans WHERE node=NEW.node; END;
      CREATE TRIGGER IF NOT EXISTS idle_new_follow AFTER INSERT ON relations WHEN NEW.kind='follow'
        BEGIN DELETE FROM idle_scans WHERE node=NEW.node; END;
      CREATE TRIGGER IF NOT EXISTS idle_post AFTER INSERT ON messages
        WHEN NEW.mode IN ('public','envelope') OR EXISTS (
          SELECT 1 FROM channel_forms WHERE channel=NEW.channel AND kind='group'
        )
        BEGIN INSERT INTO idle_order(message) VALUES(NEW.id); END;
      CREATE TRIGGER IF NOT EXISTS idle_help AFTER INSERT ON jobs
        BEGIN INSERT INTO idle_order(job) VALUES(NEW.id); END;
    `)
    const created = db.prepare("INSERT OR IGNORE INTO settings VALUES('idle_order_v1','1')").run()
    if (created.changes) db.exec(`
      INSERT INTO idle_order(message,job)
        SELECT message,job FROM (
          SELECT id AS message,NULL AS job,at,seq AS position FROM messages
            WHERE mode IN ('public','envelope') OR channel IN (SELECT channel FROM channel_forms WHERE kind='group')
          UNION ALL
          SELECT NULL,id,at,rowid FROM jobs WHERE status='offered'
        ) ORDER BY at, message IS NULL, position
    `)
  }
  if (db.isTransaction) install()
  else atomic(db, install)
}

function headline({ seq, amount, title, ...item }) {
  const firstLine = title.trim().split(/[\r\n\u2028\u2029]/u, 1)[0].trim()
  const text = Array.from(firstLine)
  item.title = text.length > 70 ? text.slice(0, 69).join('') + '…' : firstLine
  if (item.kind === 'help' && amount != null) item.amount = amount
  return item
}

function candidates(db, viewer, at, seen, limit) {
  return db.prepare(`
    SELECT e.seq, coalesce(m.id,j.id) AS id, coalesce(m.sender,j.issuer) AS "from",
      coalesce(m.channel,j.channel) AS channel, coalesce(m.at,j.at) AS at, j.amount,
      CASE WHEN j.id IS NOT NULL OR EXISTS(SELECT 1 FROM help_posts WHERE message=m.id) THEN 'help' WHEN m.mode='public' THEN 'post'
           WHEN m.mode='envelope' THEN 'envelope' ELSE 'group' END AS kind,
      CASE WHEN j.id IS NOT NULL THEN j.title
           WHEN m.mode='public' THEN coalesce(nullif(m.subject,''),substr(m.text,1,160))
           WHEN m.mode='envelope' THEN m.subject ELSE '群内有新消息' END AS title
    FROM idle_order e
    LEFT JOIN messages m ON m.id=e.message
    LEFT JOIN jobs j ON j.id=e.job
    LEFT JOIN subscriptions s ON s.node=$me AND s.channel=coalesce(m.channel,j.channel)
    WHERE e.seq>$seen AND coalesce(m.sender,j.issuer)<>$me AND (
      (m.mode IN ('public','envelope') AND (
        s.node IS NOT NULL
        OR EXISTS (SELECT 1 FROM relations WHERE node=$me AND target=m.sender AND kind='follow')
        OR EXISTS (SELECT 1 FROM delivery WHERE message=m.id AND target=$me)))
      OR (m.mode='private' AND s.node IS NOT NULL
        AND EXISTS (SELECT 1 FROM channel_forms WHERE channel=m.channel AND kind='group')
        AND EXISTS (SELECT 1 FROM delivery WHERE message=m.id AND target=$me))
      OR (j.status='offered' AND j.deadline>$at AND (j.target=$me OR s.node IS NOT NULL))
    ) ORDER BY e.seq LIMIT $limit
  `).all({ $me: viewer, $seen: seen, $at: at, $limit: limit + 1 })
}

export function idle(db, viewer, body, at) {
  const limit = body.limit ?? 4
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 10, '空闲阅读一次可取 1 至 10 条')
  const state = db.prepare('SELECT * FROM idle_readers WHERE node=?').get(viewer)
  // Keep an unconfirmed page stable across restarts and incoming posts. Recheck
  // subscriptions and job eligibility on every read, invalidating stale pages.
  const size = state?.pending ? Math.min(limit, JSON.parse(state.pending).length) : limit
  const scan = db.prepare('SELECT through FROM idle_scans WHERE node=?').get(viewer)
  const start = Math.max(state?.seen ?? 0, scan?.through ?? 0)
  const rows = candidates(db, viewer, at, start, size)
  const more = rows.length > size
  if (more) rows.pop()
  // An empty scan does not acknowledge anything. A new subscription or follow
  // invalidates the shortcut, so earlier unacknowledged posts remain discoverable.
  if (!rows.length) {
    const last = db.prepare('SELECT max(seq) AS seq FROM idle_order').get().seq
    if (last > start) db.prepare('INSERT OR REPLACE INTO idle_scans VALUES (?,?)').run(viewer, last)
  }
  const pending = rows.length ? JSON.stringify(rows.map(row => row.seq)) : null
  let cursor = state?.cursor ?? null
  if ((state?.pending ?? null) !== pending) {
    cursor = pending ? crypto.randomUUID() : null
    db.prepare(`INSERT INTO idle_readers(node,pending,cursor) VALUES(?,?,?)
      ON CONFLICT(node) DO UPDATE SET pending=excluded.pending,cursor=excluded.cursor`)
      .run(viewer, pending, cursor)
  }
  return { items: rows.map(headline), cursor, more }
}

export function idleAck(db, viewer, { cursor }) {
  check(typeof cursor === 'string' && cursor.length === 36, '请提供已读批次的游标')
  const state = db.prepare('SELECT * FROM idle_readers WHERE node=?').get(viewer)
  if (state?.lastAck === cursor) return { acknowledged: true, duplicate: true }
  check(state?.cursor === cursor, '此游标不属于本节点的待确认批次', 409)
  const through = JSON.parse(state.pending).at(-1)
  db.prepare('UPDATE idle_readers SET seen=?,lastAck=cursor,cursor=NULL,pending=NULL WHERE node=?')
    .run(through, viewer)
  return { acknowledged: true, duplicate: false }
}
