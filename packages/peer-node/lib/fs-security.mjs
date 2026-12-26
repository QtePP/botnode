import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { readFile, rm, unlink } from 'node:fs/promises'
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
const EXEC_OPTS = Object.freeze({ encoding: 'latin1', shell: false, windowsHide: true })

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_MAX_RETRIES = 5
const RENAME_BASE_DELAY_MS = 25

let cachedUserSid = null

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

const ALLOW_ACE_TYPES = new Set(['A', 'OA', 'XA'])
const DENY_ACE_TYPES = new Set(['D', 'OD', 'XD'])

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

function stripTrailingSep(filePath) {
  const root = path.parse(filePath).root
  let p = filePath
  while (p.length > root.length && (p.endsWith('/') || p.endsWith('\\'))) {
    p = p.slice(0, -1)
  }
  return p
}

export function assertNotSymlinkSync(filePath, { allowMissing = true, expectDir = false } = {}) {
  const normalized = stripTrailingSep(filePath)
  try {
    const entry = lstatSync(normalized)
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link: ${filePath}`)
    }
    if (expectDir && !entry.isDirectory()) {
      throw new Error(`Expected directory: ${filePath}`)
    }
    return entry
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

export function privateEntry(info, targetPath, check, message) {
  if (!isWindows) return check(info.uid === process.getuid() && !(info.mode & 0o077), message)
  try {
    verifyWindowsAclSync(targetPath)
  } catch {
    check(false, message)
  }
}

function createPrivateDirectory(directory) {
  if (!isWindows) return mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Publish only after hardening. Other processes never see a half-initialized root;
  // a directory that was already present is only verified, never repaired.
  const parent = path.dirname(path.resolve(directory))
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(path.join(parent, '.peer-db-'))
  let published = false
  try {
    hardenWindowsAclSync(staging, { isDir: true })
    try {
      renameSync(staging, directory)
      published = true
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) ||
          !assertNotSymlinkSync(directory, { expectDir: true })) throw error
    }
  } finally {
    if (!published) rmdirSync(staging)
  }
}

export function privateSqlitePath(directory, name, check, permissions, invalidFile) {
  if (!assertNotSymlinkSync(directory, { expectDir: true })) createPrivateDirectory(directory)
  const root = assertNotSymlinkSync(directory, { allowMissing: false, expectDir: true })
  privateEntry(root, directory, check, permissions)
  const file = path.join(directory, name)
  let original = assertNotSymlinkSync(file)
  let fd, createdFile = false
  if (!original) {
    try {
      fd = openSync(file, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAGS, 0o600)
      createdFile = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      original = assertNotSymlinkSync(file, { allowMissing: false })
    }
  }
  fd ??= openSync(file, fsConstants.O_RDWR | NOFOLLOW_FLAGS)
  try {
    const info = fstatSync(fd)
    check(info.isFile() && info.nlink === 1, invalidFile)
    assertSameInode(original ?? assertNotSymlinkSync(file, { allowMissing: false }), info)
    if (isWindows && createdFile) hardenWindowsAclSync(file)
    privateEntry(info, file, check, permissions)
  } finally {
    closeSync(fd)
  }
  return file
}

function parseWhoamiSid(stdout) {
  const line = stdout.trim().split(/\r?\n/, 1)[0].trim()
  const match = line.match(/,"(S-1-\d+(?:-\d+)+)"$/)
  if (!match) {
    throw new Error('Unable to parse whoami SID output')
  }
  return match[1]
}

export function getCurrentUserSidSync() {
  if (!isWindows) return null
  if (cachedUserSid) return cachedUserSid
  const stdout = execFileSync(WHOAMI_EXE, ['/user', '/fo', 'csv', '/nh'], EXEC_OPTS)
  cachedUserSid = parseWhoamiSid(stdout)
  return cachedUserSid
}

function buildHardenArgs(targetPath, sid, isDir) {
  const resolved = path.resolve(targetPath)
  const grantSpec = isDir ? `*${sid}:(OI)(CI)F` : `*${sid}:F`
  return [resolved, '/inheritance:r', '/grant:r', grantSpec]
}

export function hardenWindowsAclSync(targetPath, { isDir = false } = {}) {
  if (!isWindows) return
  const sid = getCurrentUserSidSync()
  execFileSync(ICACLS_EXE, buildHardenArgs(targetPath, sid, isDir), EXEC_OPTS)
}

export async function hardenWindowsAcl(targetPath, { isDir = false } = {}) {
  if (!isWindows) return
  const sid = getCurrentUserSidSync()
  await execFileAsync(ICACLS_EXE, buildHardenArgs(targetPath, sid, isDir), EXEC_OPTS)
}

function assertSddlSafe(sddlContent, resolvedPath, userSid) {
  const lines = String(sddlContent ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length !== 2) {
    throw new Error(`Unexpected icacls /save output for ${resolvedPath}`)
  }
  const sddl = lines[1]
  const header = sddl.match(/^(?:O:[^:()]*)?(?:G:[^:()]*)?D:([A-Z_]*)/)
  if (!header || header[1] === 'NO_ACCESS_CONTROL') {
    throw new Error(`Missing or unsafe DACL in SDDL for ${resolvedPath}`)
  }

  const expectedUserSid = userSid.toUpperCase()
  let allowCount = 0
  let i = header[0].length
  while (i < sddl.length) {
    const ch = sddl[i]
    if ((ch === 'S' || ch === 'O' || ch === 'G') && sddl[i + 1] === ':') {
      break
    }
    if (ch !== '(') {
      throw new Error(`Malformed SDDL DACL for ${resolvedPath}`)
    }
    let depth = 0
    let closeIdx = -1
    for (let j = i; j < sddl.length; j++) {
      if (sddl[j] === '(') depth++
      else if (sddl[j] === ')') {
        depth--
        if (depth === 0) {
          closeIdx = j
          break
        }
      }
    }
    if (closeIdx === -1) {
      throw new Error(`Unclosed ACE in SDDL DACL for ${resolvedPath}`)
    }
    const fields = sddl.slice(i + 1, closeIdx).split(';')
    if (fields.length < 6) {
      throw new Error(`Malformed SDDL ACE for ${resolvedPath}`)
    }
    const aceType = fields[0].trim().toUpperCase()
    if (ALLOW_ACE_TYPES.has(aceType)) {
      const accountSid = fields[5].trim().toUpperCase()
      if (!accountSid) {
        throw new Error(`Missing account SID in SDDL ACE for ${resolvedPath}`)
      }
      if (accountSid !== expectedUserSid && !ALLOWED_SYSTEM_SIDS.has(accountSid)) {
        throw new Error(`Insecure Windows ACL on ${resolvedPath}: SID "${accountSid}" is not permitted`)
      }
      allowCount++
    } else if (!DENY_ACE_TYPES.has(aceType)) {
      throw new Error(`Unsupported SDDL ACE type "${aceType}" on ${resolvedPath}`)
    }
    i = closeIdx + 1
  }

  if (allowCount < 1) {
    throw new Error(`Empty DACL in SDDL for ${resolvedPath}`)
  }
}

function tempSddlPath() {
  return path.join(tmpdir(), `peer-node-sddl-${process.pid}-${randomUUID()}.txt`)
}

export function verifyWindowsAclSync(targetPath) {
  if (!isWindows) return
  const resolved = path.resolve(targetPath)
  const userSid = getCurrentUserSidSync()
  const sddlFile = tempSddlPath()
  let sddlContent
  try {
    try {
      execFileSync(ICACLS_EXE, [resolved, '/save', sddlFile], EXEC_OPTS)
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
}

export async function verifyWindowsAcl(targetPath) {
  if (!isWindows) return
  const resolved = path.resolve(targetPath)
  const userSid = getCurrentUserSidSync()
  const sddlFile = tempSddlPath()
  let sddlContent
  try {
    try {
      await execFileAsync(ICACLS_EXE, [resolved, '/save', sddlFile], EXEC_OPTS)
    } catch (err) {
      throw new Error(`icacls /save failed for ${resolved}: ${err.message}`, { cause: err })
    }
    sddlContent = await readFile(sddlFile, 'utf16le')
  } finally {
    await unlink(sddlFile).catch(() => {})
  }
  assertSddlSafe(sddlContent, resolved, userSid)
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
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

export async function rmWithRetry(targetPath, opts = {}) {
  if (!isWindows) {
    return rm(targetPath, opts)
  }
  return rm(targetPath, { maxRetries: 5, retryDelay: 100, ...opts })
}
