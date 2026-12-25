import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { lstat, readFile, rename, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const isWindows = process.platform === 'win32'

export const NOFOLLOW_FLAGS = (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const WHOAMI_EXE = path.join(SYSTEM32, 'whoami.exe')
const ICACLS_EXE = path.join(SYSTEM32, 'icacls.exe')

const SID_RE = /^S-1-\d+(?:-\d+)+$/
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_MAX_RETRIES = 5
const RENAME_BASE_DELAY_MS = 25

const ACL_CACHE_TTL_MS = 5000
const ACL_CACHE_MAX_ENTRIES = 256
const aclVerifyCache = new Map()

let cachedUserSid = null
let pendingUserSidPromise = null

// Locale-independent SDDL account SIDs allowed alongside the current user's exact SID:
// SYSTEM (SY / S-1-5-18), Administrators (BA / S-1-5-32-544),
// CREATOR OWNER (CO / S-1-3-0), OWNER RIGHTS (OW / S-1-3-4).
const ALLOWED_SYSTEM_SIDS = new Set([
  'SY',
  'S-1-5-18',
  'BA',
  'S-1-5-32-544',
  'CO',
  'S-1-3-0',
  'OW',
  'S-1-3-4',
])

function normalizeMainPath(targetPath) {
  let resolved
  try {
    resolved = realpathSync(targetPath)
  } catch {
    resolved = path.resolve(targetPath)
  }
  return isWindows ? resolved.toLowerCase() : resolved
}

export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (!importMetaUrl || !argv1) return false
  try {
    const modulePath = fileURLToPath(importMetaUrl)
    return normalizeMainPath(modulePath) === normalizeMainPath(argv1)
  } catch {
    return false
  }
}

function validateLstatEntry(filePath, entry, expectDir) {
  if (entry.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link: ${filePath}`)
  }
  if (expectDir && !entry.isDirectory()) {
    throw new Error(`Expected directory: ${filePath}`)
  }
  return entry
}

export function assertNotSymlinkSync(filePath, { allowMissing = true, expectDir = false } = {}) {
  try {
    const entry = lstatSync(filePath)
    return validateLstatEntry(filePath, entry, expectDir)
  } catch (err) {
    if (allowMissing && err?.code === 'ENOENT') return null
    throw err
  }
}

export async function assertNotSymlink(filePath, { allowMissing = true, expectDir = false } = {}) {
  try {
    const entry = await lstat(filePath)
    return validateLstatEntry(filePath, entry, expectDir)
  } catch (err) {
    if (allowMissing && err?.code === 'ENOENT') return null
    throw err
  }
}

export function assertSameInode(lstatEntry, fstatEntry) {
  if (!lstatEntry || !fstatEntry) {
    throw new Error('Missing stat entries for inode verification')
  }
  if (lstatEntry.dev !== fstatEntry.dev || lstatEntry.ino !== fstatEntry.ino) {
    throw new Error('File changed between lstat and open (dev/ino mismatch)')
  }
  if (fstatEntry.isFile?.() || lstatEntry.isFile?.()) {
    if (fstatEntry.nlink !== 1 || lstatEntry.nlink !== 1) {
      throw new Error(`Refusing file with unexpected hard link count (nlink=${fstatEntry.nlink})`)
    }
  }
}

function parseWhoamiSid(stdout) {
  const text = Buffer.isBuffer(stdout) ? stdout.toString('latin1') : String(stdout ?? '')
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? ''
  const match = line.match(/,"(S-1-\d+(?:-\d+)+)"$/)
  if (!match) {
    throw new Error('Unable to parse whoami SID output')
  }
  const sid = match[1].trim()
  if (!SID_RE.test(sid)) {
    throw new Error(`Invalid Windows SID: ${sid}`)
  }
  return sid
}

export function getCurrentUserSidSync() {
  if (!isWindows) return null
  if (cachedUserSid) return cachedUserSid
  const stdout = execFileSync(WHOAMI_EXE, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'latin1',
    shell: false,
    windowsHide: true,
  })
  cachedUserSid = parseWhoamiSid(stdout)
  return cachedUserSid
}

export async function getCurrentUserSid() {
  if (!isWindows) return null
  if (cachedUserSid) return cachedUserSid
  if (!pendingUserSidPromise) {
    pendingUserSidPromise = execFileAsync(WHOAMI_EXE, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'latin1',
      shell: false,
      windowsHide: true,
    })
      .then(({ stdout }) => {
        cachedUserSid = parseWhoamiSid(stdout)
        return cachedUserSid
      })
      .finally(() => {
        pendingUserSidPromise = null
      })
  }
  return pendingUserSidPromise
}

function invalidateAclCacheForPath(resolvedPath) {
  const prefix = `${resolvedPath.toLowerCase()}\0`
  for (const key of aclVerifyCache.keys()) {
    if (key.startsWith(prefix)) aclVerifyCache.delete(key)
  }
}

function buildHardenArgs(targetPath, sid, isDir) {
  const resolved = path.resolve(targetPath)
  const grantSpec = isDir ? `*${sid}:(OI)(CI)F` : `*${sid}:F`
  return { resolved, args: [resolved, '/inheritance:r', '/grant:r', grantSpec] }
}

export function hardenWindowsAclSync(targetPath, { isDir = false } = {}) {
  if (!isWindows) return
  const sid = getCurrentUserSidSync()
  if (!sid) throw new Error('Unable to resolve current Windows user SID')
  const { resolved, args } = buildHardenArgs(targetPath, sid, isDir)
  execFileSync(ICACLS_EXE, args, {
    encoding: 'latin1',
    shell: false,
    windowsHide: true,
  })
  invalidateAclCacheForPath(resolved)
}

export async function hardenWindowsAcl(targetPath, { isDir = false } = {}) {
  if (!isWindows) return
  const sid = await getCurrentUserSid()
  if (!sid) throw new Error('Unable to resolve current Windows user SID')
  const { resolved, args } = buildHardenArgs(targetPath, sid, isDir)
  await execFileAsync(ICACLS_EXE, args, {
    encoding: 'latin1',
    shell: false,
    windowsHide: true,
  })
  invalidateAclCacheForPath(resolved)
}

function extractDaclAces(sddl, resolvedPath) {
  if (typeof sddl !== 'string' || !sddl) {
    throw new Error(`Empty SDDL returned by icacls for ${resolvedPath}`)
  }
  const daclStart = sddl.search(/(?:^|[^A-Za-z])D:/)
  if (daclStart === -1) {
    throw new Error(`Missing DACL in SDDL for ${resolvedPath}`)
  }
  const afterD = sddl.slice(daclStart + (sddl[daclStart] === 'D' ? 2 : 3))
  let depth = 0
  let daclBody = ''
  for (let i = 0; i < afterD.length; i++) {
    const ch = afterD[i]
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
      if (depth < 0) throw new Error(`Malformed SDDL DACL for ${resolvedPath}`)
    } else if (depth === 0 && (ch === 'S' || ch === 'O' || ch === 'G') && afterD[i + 1] === ':') {
      break
    }
    daclBody += ch
  }
  if (depth !== 0) {
    throw new Error(`Unclosed ACE in SDDL DACL for ${resolvedPath}`)
  }

  const aces = []
  let i = 0
  while (i < daclBody.length) {
    const openIdx = daclBody.indexOf('(', i)
    if (openIdx === -1) break
    let level = 0
    let closeIdx = -1
    for (let j = openIdx; j < daclBody.length; j++) {
      if (daclBody[j] === '(') level++
      else if (daclBody[j] === ')') {
        level--
        if (level === 0) {
          closeIdx = j
          break
        }
      }
    }
    if (closeIdx === -1) {
      throw new Error(`Malformed ACE in SDDL DACL for ${resolvedPath}`)
    }
    aces.push(daclBody.slice(openIdx + 1, closeIdx))
    i = closeIdx + 1
  }

  if (aces.length === 0) {
    throw new Error(`Empty DACL in SDDL for ${resolvedPath}`)
  }
  return aces
}

function assertSddlSafe(sddlContent, resolvedPath, userSid) {
  const lines = String(sddlContent ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length < 2) {
    throw new Error(`Unexpected icacls /save output for ${resolvedPath}`)
  }
  const aces = extractDaclAces(lines[1], resolvedPath)
  const expectedUserSid = userSid.toUpperCase()
  for (const ace of aces) {
    const fields = ace.split(';')
    if (fields.length < 6) {
      throw new Error(`Malformed SDDL ACE for ${resolvedPath}`)
    }
    const accountSid = fields[5].trim().toUpperCase()
    if (!accountSid) {
      throw new Error(`Missing account SID in SDDL ACE for ${resolvedPath}`)
    }
    if (accountSid !== expectedUserSid && !ALLOWED_SYSTEM_SIDS.has(accountSid)) {
      throw new Error(`Insecure Windows ACL on ${resolvedPath}: SID "${accountSid}" is not permitted`)
    }
  }
}

function tempSddlPath() {
  return path.join(tmpdir(), `peer-node-sddl-${process.pid}-${randomUUID()}.txt`)
}

function buildAclCacheKey(resolvedPath, statInfo) {
  if (!statInfo || statInfo.ino == null || statInfo.ctimeMs == null || statInfo.mtimeMs == null) {
    return null
  }
  return `${resolvedPath.toLowerCase()}\0${statInfo.ino}\0${statInfo.ctimeMs}\0${statInfo.mtimeMs}`
}

function checkAclCache(cacheKey) {
  if (!cacheKey) return false
  const expiresAt = aclVerifyCache.get(cacheKey)
  if (expiresAt == null) return false
  if (Date.now() > expiresAt) {
    aclVerifyCache.delete(cacheKey)
    return false
  }
  return true
}

function recordAclCache(cacheKey) {
  if (!cacheKey) return
  if (aclVerifyCache.size >= ACL_CACHE_MAX_ENTRIES) {
    const oldestKey = aclVerifyCache.keys().next().value
    if (oldestKey !== undefined) aclVerifyCache.delete(oldestKey)
  }
  aclVerifyCache.set(cacheKey, Date.now() + ACL_CACHE_TTL_MS)
}

export function verifyWindowsAclSync(targetPath, statInfo) {
  if (!isWindows) return
  const resolved = path.resolve(targetPath)
  const info = statInfo ?? lstatSync(resolved)
  const cacheKey = buildAclCacheKey(resolved, info)
  if (checkAclCache(cacheKey)) return

  const userSid = getCurrentUserSidSync()
  if (!userSid) throw new Error('Unable to resolve current Windows user SID')

  const sddlFile = tempSddlPath()
  let sddlContent
  try {
    try {
      execFileSync(ICACLS_EXE, [resolved, '/save', sddlFile], {
        encoding: 'latin1',
        shell: false,
        windowsHide: true,
      })
    } catch (err) {
      throw new Error(`icacls /save failed for ${resolved}: ${err.message}`, { cause: err })
    }
    sddlContent = readFileSync(sddlFile, 'utf16le')
  } finally {
    try {
      unlinkSync(sddlFile)
    } catch {
      // Ignore cleanup errors if the temp SDDL file was not created.
    }
  }

  assertSddlSafe(sddlContent, resolved, userSid)
  recordAclCache(cacheKey)
}

export async function verifyWindowsAcl(targetPath, statInfo) {
  if (!isWindows) return
  const resolved = path.resolve(targetPath)
  const info = statInfo ?? (await lstat(resolved))
  const cacheKey = buildAclCacheKey(resolved, info)
  if (checkAclCache(cacheKey)) return

  const userSid = await getCurrentUserSid()
  if (!userSid) throw new Error('Unable to resolve current Windows user SID')

  const sddlFile = tempSddlPath()
  let sddlContent
  try {
    try {
      await execFileAsync(ICACLS_EXE, [resolved, '/save', sddlFile], {
        encoding: 'latin1',
        shell: false,
        windowsHide: true,
      })
    } catch (err) {
      throw new Error(`icacls /save failed for ${resolved}: ${err.message}`, { cause: err })
    }
    sddlContent = await readFile(sddlFile, 'utf16le')
  } finally {
    await unlink(sddlFile).catch(() => {})
  }

  assertSddlSafe(sddlContent, resolved, userSid)
  recordAclCache(cacheKey)
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function renameWithRetrySync(src, dest) {
  if (!isWindows) {
    renameSync(src, dest)
    return
  }
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(src, dest)
      return
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= RENAME_MAX_RETRIES) {
        throw err
      }
      sleepSync(RENAME_BASE_DELAY_MS * (attempt + 1))
    }
  }
}

export async function renameWithRetry(src, dest) {
  if (!isWindows) {
    await rename(src, dest)
    return
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(src, dest)
      return
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= RENAME_MAX_RETRIES) {
        throw err
      }
      await sleepAsync(RENAME_BASE_DELAY_MS * (attempt + 1))
    }
  }
}

export async function rmWithRetry(targetPath, opts = {}) {
  if (!isWindows) {
    return rm(targetPath, opts)
  }
  return rm(targetPath, { maxRetries: 5, retryDelay: 100, ...opts })
}
