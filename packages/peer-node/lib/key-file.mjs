import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { publicIdentity, verifyIdentity } from '../web/identity.js'
import { NOFOLLOW_FLAGS, isWindows, verifyWindowsAcl } from './fs-security.mjs'

export async function readPrivate(file) {
  if (!file) throw new Error('请指定本节点的身份文件')
  const entry = await lstat(file)
  if (!entry.isFile()) throw new Error('请使用普通身份文件')
  const handle = await open(file, constants.O_RDONLY | NOFOLLOW_FLAGS)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino || info.size > 16384 ||
        (!isWindows && (info.uid !== process.getuid() || info.mode & 0o077))) {
      throw new Error('请使用仅本人可读写的普通身份文件，macOS 和 Linux 可设置为 600')
    }
    if (isWindows) {
      const resolved = resolve(file)
      const [realFile, realDir] = await Promise.all([realpath(resolved), realpath(dirname(resolved))])
      if (realFile.toLowerCase() !== join(realDir, basename(resolved)).toLowerCase()) {
        throw new Error('请使用普通身份文件')
      }
      try {
        await verifyWindowsAcl(resolved, info)
      } catch {
        throw new Error('请使用仅本人可读写的普通身份文件，macOS 和 Linux 可设置为 600')
      }
    }
    const raw = await handle.readFile('utf8')
    try {
      return JSON.parse(raw)
    } catch {
      throw new Error('身份文件格式无效')
    }
  } finally {
    await handle.close()
  }
}

export async function loadIdentity(file) {
  const key = await readPrivate(file)
  try {
    await verifyIdentity(publicIdentity(key))
    if (!key.signPrivate?.d || !key.boxPrivate?.d || key.boxPrivate.n !== key.boxKey.n ||
      key.signPrivate.x !== key.signKey.x || key.signPrivate.y !== key.signKey.y) {
      throw new Error()
    }
  } catch {
    throw new Error('身份文件格式无效')
  }
  return key
}
