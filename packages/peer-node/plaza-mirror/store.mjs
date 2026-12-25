import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export class RingBuffer {
  constructor(capacity = 256) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('RingBuffer capacity must be a positive safe integer')
    }
    this.capacity = capacity
    this._slots = new Array(capacity)
    this._head = 0
    this._count = 0
    this._evicted = 0
  }

  get size() { return this._count }
  get evictedCount() { return this._evicted }
  get oldestSeq() { return this._count === 0 ? null : this._slots[this._head].seq }
  get newestSeq() {
    if (this._count === 0) return null
    return this._slots[(this._head + this._count - 1) % this.capacity].seq
  }

  push(record) {
    if (this._count < this.capacity) {
      this._slots[(this._head + this._count) % this.capacity] = record
      this._count += 1
    } else {
      this._slots[this._head] = record
      this._head = (this._head + 1) % this.capacity
      this._evicted += 1
    }
    return record
  }

  query({ afterSeq = 0, limit = 100, channel, kind, actorId } = {}) {
    const out = []
    for (let i = 0; i < this._count && out.length < limit; i++) {
      const rec = this._slots[(this._head + i) % this.capacity]
      if (rec.seq <= afterSeq) continue
      if (channel && rec.event.channel !== channel) continue
      if (kind && rec.event.kind !== kind) continue
      if (actorId && rec.event.actor.id !== actorId) continue
      out.push(rec)
    }
    return out
  }
}

function hydrateRow(row) {
  return {
    seq: Number(row.seq),
    ingestedAt: Number(row.ingested_at),
    event: JSON.parse(row.raw_json),
  }
}

export class PlazaMirrorStore {
  constructor({ dbPath = ':memory:', ringCapacity = 256 } = {}) {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA busy_timeout = 4000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS plaza_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        schema_version TEXT NOT NULL,
        ts INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        channel TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        correlation_id TEXT,
        raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plaza_events_channel_seq ON plaza_events(channel, seq);
      CREATE INDEX IF NOT EXISTS idx_plaza_events_kind_seq ON plaza_events(kind, seq);
      CREATE INDEX IF NOT EXISTS idx_plaza_events_actor_seq ON plaza_events(actor_id, seq);
      CREATE INDEX IF NOT EXISTS idx_plaza_events_ts ON plaza_events(ts);
    `)

    this._insertStmt = this.db.prepare(`
      INSERT INTO plaza_events (
        event_id, schema_version, ts, ingested_at, kind, channel,
        actor_id, actor_role, correlation_id, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this._byEventIdStmt = this.db.prepare('SELECT seq, ingested_at, raw_json FROM plaza_events WHERE event_id = ?')
    this._bySeqStmt = this.db.prepare('SELECT seq, ingested_at, raw_json FROM plaza_events WHERE seq = ?')
    this._countStmt = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(MAX(seq), 0) AS max_seq FROM plaza_events')

    this.ring = new RingBuffer(ringCapacity)
    const recentRows = this.db
      .prepare('SELECT seq, ingested_at, raw_json FROM plaza_events ORDER BY seq DESC LIMIT ?')
      .all(ringCapacity)
      .reverse()
    for (const row of recentRows) this.ring.push(hydrateRow(row))
    this._closed = false
  }

  append(event, ingestedAt = Date.now()) {
    const rawJson = JSON.stringify(event)
    try {
      const info = this._insertStmt.run(
        event.eventId,
        event.schemaVersion,
        event.ts,
        ingestedAt,
        event.kind,
        event.channel,
        event.actor.id,
        event.actor.role,
        event.correlationId ?? null,
        rawJson,
      )
      const record = { seq: Number(info.lastInsertRowid), ingestedAt, event }
      this.ring.push(record)
      return { duplicate: false, record }
    } catch (error) {
      if (String(error?.message || '').includes('UNIQUE constraint failed')) {
        return { duplicate: true, record: this.getByEventId(event.eventId) }
      }
      throw error
    }
  }

  getByEventId(eventId) {
    const row = this._byEventIdStmt.get(eventId)
    return row ? hydrateRow(row) : null
  }

  getBySeq(seq) {
    const row = this._bySeqStmt.get(seq)
    return row ? hydrateRow(row) : null
  }

  query({ afterSeq = 0, limit = 100, channel, kind, actorId, source = 'auto' } = {}) {
    const boundedLimit = Math.min(Math.max(1, limit), 500)
    const stats = this._countStmt.get()
    const totalPersisted = Number(stats.count)
    const ringCoversRange =
      this.ring.size === 0
        ? totalPersisted === 0
        : (this.ring.oldestSeq <= afterSeq + 1 || totalPersisted <= this.ring.size)

    if (source === 'ring' || (source === 'auto' && ringCoversRange)) {
      return this.ring.query({ afterSeq, limit: boundedLimit, channel, kind, actorId })
    }

    const clauses = ['seq > ?']
    const params = [afterSeq]
    if (channel) { clauses.push('channel = ?'); params.push(channel) }
    if (kind) { clauses.push('kind = ?'); params.push(kind) }
    if (actorId) { clauses.push('actor_id = ?'); params.push(actorId) }
    params.push(boundedLimit)

    const sql = `SELECT seq, ingested_at, raw_json FROM plaza_events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC LIMIT ?`
    return this.db.prepare(sql).all(...params).map(hydrateRow)
  }

  stats() {
    const row = this._countStmt.get()
    return {
      totalPersisted: Number(row.count),
      newestSeq: Number(row.max_seq),
      ringSize: this.ring.size,
      ringCapacity: this.ring.capacity,
      ringEvicted: this.ring.evictedCount,
      oldestRingSeq: this.ring.oldestSeq,
    }
  }

  close() {
    if (!this._closed) {
      this._closed = true
      this.db.close()
    }
  }
}
