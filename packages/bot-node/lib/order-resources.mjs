import { budgetGate } from './pool.mjs'
import { check } from './store.mjs'

// The order writer supplies one fresh lease ID per claim and owns BEGIN IMMEDIATE.
// No provider calls, commits or rollbacks take place in this module.
export function installResources(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_resource_limits (
      name TEXT PRIMARY KEY, capacity INTEGER NOT NULL CHECK(capacity >= 0),
      CHECK(name NOT GLOB 'screen:*' OR capacity <= 1)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS order_resource_holds (
      leaseId TEXT NOT NULL, name TEXT NOT NULL REFERENCES order_resource_limits(name),
      until INTEGER NOT NULL, PRIMARY KEY(leaseId,name)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS order_resource_usage ON order_resource_holds(name,until);
    CREATE INDEX IF NOT EXISTS order_resource_expiry ON order_resource_holds(until);
  `)
}

// A host maps each physical screen to one stable name. Only "inference" refers
// to the shared Codex account. A separate runtime must authorize its own pool.
function resourceName(name) {
  return typeof name === 'string' && /^[a-z][a-z0-9_.-]*(?::[\p{L}\p{N}][\p{L}\p{N}_.-]*)*$/u.test(name)
    && !/^inference:codex(:|$)/i.test(name)
}

function nonnegative(value) {
  return Number.isSafeInteger(value) && value >= 0
}

// Patch only the supplied pools. A reduction can temporarily leave used above
// capacity. Existing workers keep their leases while new claims are blocked.
export function configureResources(db, limits) {
  check(limits && typeof limits === 'object' && !Array.isArray(limits), '资源配置无效')
  const entries = Object.entries(limits)
  for (const [name, capacity] of entries) {
    check(resourceName(name) && nonnegative(capacity), '资源名或容量无效')
    check(!name.startsWith('screen:') || capacity <= 1, '同一屏幕最多分配一个执行位')
  }
  db.prepare(`INSERT INTO order_resource_limits(name,capacity)
    SELECT key,value FROM json_each(?) WHERE true
    ON CONFLICT(name) DO UPDATE SET capacity=excluded.capacity`)
    .run(JSON.stringify(Object.fromEntries(entries)))
}

function validLeaseId(id) {
  return typeof id === 'string' && id.length > 0 && id === id.trim() && !id.includes('\0') && id.isWellFormed()
}

function requireTransaction(db) {
  check(db.isTransaction, '请在工单写事务中分配、续期或归还资源', 500)
}

export function reserveResources(db, { leaseId, needs, until, quota, now = Date.now() }) {
  requireTransaction(db)
  if (!validLeaseId(leaseId) || !nonnegative(now) || !nonnegative(until) || until <= now) {
    return { ok: false, reason: '资源租约无效或已过期' }
  }
  const names = Array.isArray(needs) && [...new Set(needs)]
  if (!names || !names.every(resourceName)) return { ok: false, reason: '资源需求无效' }
  if (names.includes('inference')) {
    const gate = budgetGate(quota, now)
    if (!gate.allowed) return { ok: false, reason: gate.reason }
  }
  if (db.prepare('SELECT 1 FROM order_resource_holds WHERE leaseId=?').get(leaseId)) {
    return { ok: false, reason: '资源租约编号已使用' }
  }
  const requested = JSON.stringify(names)
  const blocked = db.prepare(`SELECT r.value AS name,l.capacity
    FROM json_each(?) r LEFT JOIN order_resource_limits l ON l.name=r.value
    WHERE l.name IS NULL OR l.capacity <= (
      SELECT count(*) FROM order_resource_holds h WHERE h.name=r.value AND h.until>?
    ) LIMIT 1`).get(requested, now)
  if (blocked) return { ok: false, reason: blocked.capacity == null ? '资源未配置' : `资源 ${blocked.name} 暂无空位` }

  // Refusals above are read-only. Insert the entire set in one statement so
  // the caller can never observe an order with only some requested resources.
  db.prepare('DELETE FROM order_resource_holds WHERE until<=?').run(now)
  db.prepare(`INSERT INTO order_resource_holds(leaseId,name,until)
    SELECT ?,value,? FROM json_each(?)`).run(leaseId, until, requested)
  return { ok: true }
}

export function releaseResources(db, leaseId) {
  requireTransaction(db)
  check(validLeaseId(leaseId), '资源租约编号无效')
  return db.prepare('DELETE FROM order_resource_holds WHERE leaseId=?').run(leaseId).changes
}

export function renewResources(db, leaseId, until, now = Date.now()) {
  requireTransaction(db)
  check(validLeaseId(leaseId) && nonnegative(now) && nonnegative(until) && until > now, '续期参数无效')
  return db.prepare('UPDATE order_resource_holds SET until=? WHERE leaseId=? AND until>?')
    .run(until, leaseId, now).changes
}

export function resourceSnapshot(db, now = Date.now()) {
  check(nonnegative(now), '统计时间无效')
  const rows = db.prepare(`SELECT l.name,l.capacity,count(h.name) AS used
    FROM order_resource_limits l LEFT JOIN order_resource_holds h ON l.name=h.name AND h.until>?
    GROUP BY l.name ORDER BY l.name`).all(now)
  return Object.fromEntries(rows.map(({ name, capacity, used }) =>
    [name, { capacity, used, available: Math.max(0, capacity - used) }]))
}
