import { peerEnv } from './env.mjs'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { codexQuota } from './usage.mjs'
import {
  NOFOLLOW_FLAGS,
  assertNotSymlinkSync,
  assertSameInode,
  hardenWindowsAclSync,
  isWindows,
  verifyWindowsAclSync,
} from './fs-security.mjs'

const localDir = fileURLToPath(new URL('../.state/codex-pool/', import.meta.url))
const scope = 'codex-bots-shared'
const source = 'Codex account/rateLimits/read'
const maxAge = 60_000

function privateEntry(entry, targetPath) {
  if (isWindows) {
    try {
      verifyWindowsAclSync(targetPath, entry)
    } catch {
      throw new Error('额度目录和文件须仅本人可访问')
    }
    return
  }
  if (entry.uid !== process.getuid() || (entry.mode & 0o077)) {
    throw new Error('额度目录和文件须仅本人可访问')
  }
}

function openPool(directory) {
  const dirBefore = assertNotSymlinkSync(directory, { allowMissing: true, expectDir: true })
  const createdDir = !dirBefore && Boolean(mkdirSync(directory, { recursive: true, mode: 0o700 }))
  if (isWindows && createdDir) hardenWindowsAclSync(directory, { isDir: true })
  const root = lstatSync(directory)
  if (!root.isDirectory()) throw new Error('额度目录无效')
  privateEntry(root, directory)
  const file = join(directory, 'usage.sqlite')
  let fileBefore = assertNotSymlinkSync(file, { allowMissing: true })
  let createdFile = false
  let fd
  if (!fileBefore) {
    try {
      fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAGS, 0o600)
      createdFile = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      fileBefore = assertNotSymlinkSync(file, { allowMissing: false })
      fd = openSync(file, constants.O_RDWR | NOFOLLOW_FLAGS, 0o600)
    }
  } else {
    fd = openSync(file, constants.O_RDWR | NOFOLLOW_FLAGS, 0o600)
  }
  try {
    const entry = fstatSync(fd)
    if (!entry.isFile() || entry.nlink !== 1) throw new Error('额度文件无效')
    if (fileBefore) {
      assertSameInode(fileBefore, entry)
    } else {
      const after = assertNotSymlinkSync(file, { allowMissing: false })
      assertSameInode(after, entry)
    }
    if (isWindows && createdFile) {
      hardenWindowsAclSync(file)
      privateEntry(fstatSync(fd), file)
    } else {
      privateEntry(entry, file)
    }
  } finally {
    closeSync(fd)
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS pool (
        slot INTEGER PRIMARY KEY CHECK (slot=1), id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0, snapshot TEXT,
        holder TEXT, leaseUntil INTEGER NOT NULL DEFAULT 0
      )`)
    db.prepare('INSERT OR IGNORE INTO pool(slot,id) VALUES (1,?)').run(randomUUID())
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function windowValid(window) {
  return Number.isFinite(window?.remaining) && window.remaining >= 0 && window.remaining <= 100
    && (window.minutes === null || (Number.isSafeInteger(window.minutes) && window.minutes > 0))
    && (window.resetsAt === null || (Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0))
}

function windowProblem(windows, now) {
  if (!Array.isArray(windows) || !windows.length || windows.length > 2 ||
      !windows.every(windowValid)) return '共享额度窗口无效'
  if (windows.some(w => w.resetsAt !== null && now >= w.resetsAt)) return '额度窗口已重置，需要重新读取'
}

export function budgetGate(snapshot, now = Date.now()) {
  if (snapshot?.scope !== scope || snapshot.status !== 'known' ||
      typeof snapshot.poolId !== 'string' || !snapshot.poolId ||
      !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) {
    return { allowed: false, reason: '共享额度未知，暂缓唤醒' }
  }
  const { measuredAt, expiresAt, windows } = snapshot
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(measuredAt) || !Number.isSafeInteger(expiresAt) ||
      measuredAt < 0 || measuredAt > now || now >= expiresAt || now - measuredAt >= maxAge) {
    return { allowed: false, reason: '共享额度快照已过期，需要重新读取' }
  }
  const problem = windowProblem(windows, now)
  if (problem) return { allowed: false, reason: problem }
  if (windows.some(window => window.remaining === 0)) return { allowed: false, reason: '共享额度已耗尽' }
  return { allowed: true, reason: '共享额度可用' }
}

function unavailable(reason, now, ttlMs) {
  return { status: 'unknown', source, scope, reason, measuredAt: now, expiresAt: now + Math.min(ttlMs, 5000) }
}

async function observe(reader, clock, ttlMs, timeoutMs) {
  let timer
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs) })
    const data = await Promise.race([reader(), timeout])
    const now = clock()
    if (!data) return unavailable('共享额度读取超时', now, ttlMs)
    const { measuredAt, windows } = data
    if (data.status !== 'known' || windowProblem(windows, now) ||
        !Number.isSafeInteger(measuredAt) || measuredAt < 0 || measuredAt > now || now - measuredAt >= ttlMs) {
      return unavailable('未取得有效的 Codex 共享窗口', now, ttlMs)
    }
    const expiresAt = Math.min(measuredAt + ttlMs, ...windows.map(w => w.resetsAt ?? Infinity))
    return { status: 'known', scope, source, measuredAt, expiresAt,
      windows: windows.map(({ minutes, remaining, resetsAt }) => ({ minutes, remaining, resetsAt })) }
  } catch {
    return unavailable('共享额度读取失败', clock(), ttlMs)
  } finally {
    clearTimeout(timer)
  }
}

// A refresh owns one expiring slot. Waiting BOTs reuse the winner's revision,
// including when several processes request a forced refresh at the same time.
export async function readPool({
  force = false, reader = codexQuota, directory = peerEnv('PEER_NODE_POOL_DIR') || localDir,
  clock = Date.now, ttlMs = maxAge, timeoutMs = 16_000,
} = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('额度快照和读取超时必须为正整数毫秒')
  }
  ttlMs = Math.min(maxAge, ttlMs)
  const holder = randomUUID()
  const deadline = performance.now() + timeoutMs + 2500
  let db, firstRevision, latest
  try {
    db = openPool(directory)
    const read = db.prepare('SELECT * FROM pool WHERE slot=1')
    const claim = db.prepare(`UPDATE pool SET holder=?,leaseUntil=?
      WHERE slot=1 AND revision=? AND leaseUntil<=?`)
    const publish = db.prepare(`UPDATE pool SET snapshot=?,revision=revision+1,holder=NULL,leaseUntil=0
      WHERE slot=1 AND holder=? AND leaseUntil>? RETURNING revision`)
    while (performance.now() < deadline) {
      latest = read.get()
      firstRevision ??= latest.revision
      const wall = Date.now()
      if (latest.holder && latest.leaseUntil > wall) {
        await delay(25)
        continue
      }
      if (!latest.holder && latest.snapshot && (!force || latest.revision !== firstRevision)) {
        const cached = JSON.parse(latest.snapshot)
        const now = clock()
        if (now >= cached.measuredAt && now < cached.expiresAt && now - cached.measuredAt < ttlMs) {
          return { ...cached, poolId: latest.id, revision: latest.revision }
        }
      }
      if (!claim.run(holder, wall + timeoutMs + 1000, latest.revision, wall).changes) continue
      // No SQLite transaction spans the provider call. Fence a delayed writer
      // if another process recovered its abandoned lease.
      const value = await observe(reader, clock, ttlMs, timeoutMs)
      const row = publish.get(JSON.stringify(value), holder, Date.now())
      if (row) return { ...value, poolId: latest.id, revision: row.revision }
    }
  } catch {
    // Neither a failed local store nor a failed provider justifies guessing a balance.
  } finally {
    db?.close()
  }
  return { ...unavailable('共享额度暂不可用', clock(), ttlMs),
    poolId: latest?.id ?? null, revision: latest?.revision ?? 0 }
}
