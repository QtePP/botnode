import { DatabaseSync } from 'node:sqlite'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomic, check } from './store.mjs'
import { configureResources, installResources } from './order-resources.mjs'
import { installKnowledge } from './order-knowledge.mjs'
import {
  NOFOLLOW_FLAGS,
  assertNotSymlinkSync,
  assertSameInode,
  hardenWindowsAclSync,
  isWindows,
  renameWithRetrySync,
  verifyWindowsAclSync,
} from './fs-security.mjs'

function privateEntry(info, targetPath) {
  if (isWindows) {
    try {
      verifyWindowsAclSync(targetPath, info)
    } catch {
      check(false, '工单数据仅供当前用户访问')
    }
    return
  }
  check(info.uid === process.getuid() && !(info.mode & 0o077), '工单数据仅供当前用户访问')
}

function location(directory) {
  check(typeof directory === 'string' && directory.trim(), '请指定宿主工单目录')
  if (directory === ':memory:') return directory
  const dirBefore = assertNotSymlinkSync(directory, { allowMissing: true, expectDir: true })
  const createdDir = !dirBefore && Boolean(mkdirSync(directory, { recursive: true, mode: 0o700 }))
  if (isWindows && createdDir) hardenWindowsAclSync(directory, { isDir: true })
  const root = lstatSync(directory)
  check(root.isDirectory(), '工单目录无效')
  privateEntry(root, directory)
  const path = join(directory, 'orders.sqlite')
  let dbBefore = assertNotSymlinkSync(path, { allowMissing: true })
  let createdFile = false
  let fd
  if (!dbBefore) {
    try {
      fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAGS, 0o600)
      createdFile = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      dbBefore = assertNotSymlinkSync(path, { allowMissing: false })
      fd = openSync(path, constants.O_RDWR | NOFOLLOW_FLAGS, 0o600)
    }
  } else {
    fd = openSync(path, constants.O_RDWR | NOFOLLOW_FLAGS, 0o600)
  }
  try {
    const st = fstatSync(fd)
    check(st.isFile() && st.nlink === 1, '工单库文件无效')
    if (dbBefore) {
      assertSameInode(dbBefore, st)
    } else {
      const after = assertNotSymlinkSync(path, { allowMissing: false })
      assertSameInode(after, st)
    }
    if (isWindows && createdFile) {
      hardenWindowsAclSync(path)
      privateEntry(fstatSync(fd), path)
    } else {
      privateEntry(st, path)
    }
  } finally {
    closeSync(fd)
  }
  return path
}

// This host-owned file can be shared by multiple expert identities. No alterations
// to a relay's economy jobs, presence leases or correspondence checkpoints.
export function openOrderDatabase(directory, limits) {
  const db = new DatabaseSync(location(directory))
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;`)
    atomic(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS orders (
          key TEXT PRIMARY KEY, server TEXT NOT NULL, expert TEXT NOT NULL, customer TEXT NOT NULL,
          orderId TEXT NOT NULL, channel TEXT NOT NULL, originalId TEXT NOT NULL, inputId TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1, handbook INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('queued','running','waiting','blocked','review','ready','sent','cancelled')),
          holder TEXT, leaseId TEXT UNIQUE, until INTEGER, needs TEXT NOT NULL DEFAULT '[]',
          waitId TEXT, checkpoint TEXT, confirmation TEXT, result TEXT, author TEXT, reviewer TEXT,
          replyId TEXT, reviewId TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
          UNIQUE(server,expert,customer,orderId),
          CHECK ((state='running')=(holder IS NOT NULL AND leaseId IS NOT NULL AND until IS NOT NULL)),
          CHECK ((state='waiting')=(waitId IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS order_queue ON orders(server,expert,state,updatedAt);
        CREATE TABLE IF NOT EXISTS order_mail (
          server TEXT NOT NULL, expert TEXT NOT NULL, message TEXT NOT NULL, key TEXT NOT NULL REFERENCES orders(key),
          revision INTEGER NOT NULL, action TEXT NOT NULL, sealed TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(server,expert,message)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS order_effects (
          key TEXT NOT NULL REFERENCES orders(key), revision INTEGER NOT NULL, step TEXT NOT NULL,
          id TEXT UNIQUE NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','applied','absent')),
          attempt INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY(key,revision,step)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS order_events (
          seq INTEGER PRIMARY KEY, key TEXT NOT NULL REFERENCES orders(key), revision INTEGER NOT NULL,
          action TEXT NOT NULL, at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS order_events_by_key ON order_events(key,seq);`)
      // Keep existing private pilot queues readable without touching the relay.
      if (
        !db
          .prepare('PRAGMA table_info(orders)')
          .all()
          .some((c) => c.name === 'reviewId')
      ) {
        db.exec('ALTER TABLE orders ADD COLUMN reviewId TEXT')
        for (const { key } of db.prepare("SELECT key FROM orders WHERE state='review'").all()) {
          db.prepare('UPDATE orders SET reviewId=? WHERE key=?').run(randomUUID(), key)
        }
      }
      if (
        !db
          .prepare('PRAGMA table_info(order_effects)')
          .all()
          .some((c) => c.name === 'attempt')
      ) {
        db.exec('ALTER TABLE order_effects ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1')
      }
      installResources(db)
      if (limits !== undefined) {
        const existing = db.prepare('SELECT capacity FROM order_resource_limits WHERE name=?')
        for (const [name, capacity] of Object.entries(limits)) {
          const old = existing.get(name)
          check(!old || old.capacity === capacity, '资源池已有不同容量，请在宿主上明确变更', 409)
        }
        configureResources(db, limits)
      }
    })
    installKnowledge(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function writeOrderView(file, data) {
  const path = resolve(file)
  check(isWindows ? path.toLowerCase().endsWith('.json') : path.endsWith('.json'), '视图只可写入专用 JSON 文件')
  try {
    const previous = lstatSync(path)
    privateEntry(previous, path)
    check(previous.isFile() && previous.nlink === 1 && previous.size <= 1024 * 1024, '已有路径不是工单视图')
    const old = JSON.parse(readFileSync(path, 'utf8'))
    check(old?.schema === data.schema && old.expert === data.expert, '工单视图不能覆盖其他文件')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const temp = join(dirname(path), '.view-' + randomUUID())
  const content = JSON.stringify(data) + '\n'
  check(Buffer.byteLength(content) <= 1024 * 1024, '订单视图超过 1 MiB')
  let created = false
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    created = true
    if (isWindows) hardenWindowsAclSync(temp)
    renameWithRetrySync(temp, path)
    created = false
  } finally {
    if (created) unlinkSync(temp)
  }
}
