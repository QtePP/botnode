import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import {
  NOFOLLOW_FLAGS,
  assertNotSymlinkSync,
  assertSameInode,
  hardenWindowsAcl,
  isWindows,
  verifyWindowsAcl,
} from '../lib/fs-security.mjs'
import { loadIdentity } from '../lib/key-file.mjs'

// Only explicit, redacted errors may leave this module. File and network errors
// can contain local paths, request details or other private host information.
class EnrollmentError extends Error {}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function ownerOnly(entry) {
  return process.platform === 'win32' || (entry.uid === process.getuid() && !(entry.mode & 0o077))
}

async function journal(directory) {
  if (!isAbsolute(directory)) throw new EnrollmentError('请由宿主配置独立的绝对目录。')
  let createdDir = false
  try {
    await mkdir(directory, { mode: 0o700 })
    createdDir = true
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (createdDir && isWindows) await hardenWindowsAcl(directory, { isDir: true })
  const entry = await lstat(directory)
  if (!entry.isDirectory() || !ownerOnly(entry)) throw new EnrollmentError('实习节点目录必须仅限本人访问。')
  if (isWindows) await verifyWindowsAcl(directory, entry)
  const file = join(directory, '.requests.sqlite')
  let before = assertNotSymlinkSync(file, { allowMissing: true })
  let createdFile = false
  let handle
  if (!before) {
    try {
      handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAGS, 0o600)
      createdFile = true
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      before = assertNotSymlinkSync(file, { allowMissing: false })
      handle = await open(file, constants.O_RDWR | NOFOLLOW_FLAGS, 0o600)
    }
  } else {
    handle = await open(file, constants.O_RDWR | NOFOLLOW_FLAGS, 0o600)
  }
  try {
    const info = await handle.stat()
    if (before) {
      assertSameInode(before, info)
    } else {
      const after = assertNotSymlinkSync(file, { allowMissing: false })
      assertSameInode(after, info)
    }
    if (!info.isFile() || !ownerOnly(info) || info.nlink !== 1) throw new EnrollmentError('创建记录权限不正确。')
    if (isWindows) {
      if (createdFile) await hardenWindowsAcl(file)
      await verifyWindowsAcl(file, createdFile ? await handle.stat() : info)
    }
  } finally {
    await handle.close()
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS requests (
        request TEXT PRIMARY KEY, spec TEXT NOT NULL, child TEXT UNIQUE NOT NULL
      )
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

async function prepareKey(db, directory, request, spec) {
  const lookup = db.prepare('SELECT * FROM requests WHERE request=?')
  let row = lookup.get(request)
  if (!row) {
    const key = await createIdentity()
    const file = join(directory, key.id + '.json')
    const handle = await open(file, 'wx', 0o600)
    let saved = false
    try {
      await handle.writeFile(JSON.stringify(key))
      await handle.sync()
      if (isWindows) {
        await hardenWindowsAcl(file)
        await verifyWindowsAcl(file)
      }
      // Two hosts using the same store may race. Only the winning key can
      // reach the issuer and claim a budget reservation.
      saved = Boolean(db.prepare('INSERT OR IGNORE INTO requests(request,spec,child) VALUES (?,?,?)')
        .run(request, spec, key.id).changes)
    } finally {
      await handle.close()
      if (!saved) await unlink(file)
    }
    row = lookup.get(request)
  }
  if (row.spec !== spec) throw new EnrollmentError('该创建编号已用于其他资料。')
  if (!/^n_[a-zA-Z0-9_-]{43}$/.test(row.child)) throw new EnrollmentError('实习节点登记记录无效。')
  const childFile = join(directory, row.child + '.json')
  if (isWindows) await verifyWindowsAcl(childFile)
  const identity = await loadIdentity(childFile)
  if (identity.id !== row.child) throw new EnrollmentError('实习节点身份与记录不符。')
  return identity
}

export function createApprenticeTool({ directory, url, invite, client }) {
  if (!directory) return undefined
  const inFlight = new Map()

  async function enroll(db, request, spec, profile) {
    const { wallet } = await client.call({ op: 'economy' })
    const existing = db.prepare('SELECT child FROM requests WHERE request=?').get(request)
    if (!existing && (wallet.childCost !== 4 || wallet.availableForChild < 4)) {
      throw new EnrollmentError('培养实习生需要 4 点可用的独立任务收入。')
    }
    if (client.info.inviteRequired && !invite) throw new EnrollmentError('请由宿主为新节点配置加入邀请码。')
    if (!existing && profile.roleId) {
      const { roles } = await client.call({ op: 'state', limit: 1 })
      if (!roles.some(role => role.id === profile.roleId && role.reviewer)) {
        throw new EnrollmentError('请指定已验收的经验版本。')
      }
    }
    const key = await prepareKey(db, directory, request, spec)
    const child = await connect(url, key, { session: 'register-' + request })
    if (child.info.serverId !== client.info.serverId) throw new EnrollmentError('频道服务已变化，请重新连接。')
    const { registered } = await child.join({ checkOnly: true })
    if (registered === false) {
      if (wallet.childCost !== 4 || wallet.availableForChild < 4) {
        throw new EnrollmentError('可用任务收入不足或积分仍在冻结中，请稍后按原编号重试。')
      }
      // The relay's childId constraint rejects concurrent reservations for this
      // same key, including a retry after a lost registration response.
      const { ticket } = await client.call({ op: 'birth', funded: true, childId: key.id })
      if (!ticket) throw new EnrollmentError('未取得登记凭证。')
      try {
        await child.join({ ...profile, kind: 'bot', ticket, invite })
      } catch (error) {
        // A lost response may still have created a lease.
        await child.call({ op: 'presence', status: 'offline' }).catch(() => {})
        throw error
      }
    } else if (registered !== true) {
      throw new EnrollmentError('频道服务不支持查询登记状态。')
    }
    const { online } = await child.call({ op: 'presence', status: 'offline' })
    const { children } = await client.call({ op: 'economy' })
    const receipt = children.find(item => item.id === key.id)
    if (receipt?.amount !== 4) throw new EnrollmentError('未查到此节点的培养回执，请沿用原编号核对。')
    return { id: key.id, parentId: client.id, amount: receipt.amount, online, duplicate: registered }
  }

  async function run(request, spec, profile) {
    const db = await journal(directory)
    try {
      return await enroll(db, request, spec, profile)
    } finally {
      db.close()
    }
  }

  return async ({ requestId, ...profile }) => {
    const request = fingerprint([client.info.serverId, client.id, requestId])
    const spec = fingerprint(profile)
    try {
      const pending = inFlight.get(request)
      if (pending) {
        if (pending.spec !== spec) throw new EnrollmentError('该创建编号正用于其他资料。')
        return { ...await pending.result, duplicate: true }
      }
      const result = run(request, spec, profile).finally(() => inFlight.delete(request))
      inFlight.set(request, { spec, result })
      return await result
    } catch (error) {
      if (error instanceof EnrollmentError) throw error
      throw new EnrollmentError('登记未确认，请检查本机目录、节点名和频道连接，沿用原编号重试。')
    }
  }
}
