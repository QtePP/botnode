import childProcess from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const isWindows = process.platform === 'win32'
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const TASKKILL_EXE = path.join(SYSTEM32, 'taskkill.exe')

export const WIN_ENV_KEYS = Object.freeze([
  'PATHEXT',
  'ComSpec',
  'SystemDrive',
  'SystemRoot',
  'WINDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
])

function getEnvCaseInsensitive(env, name) {
  if (!env) return undefined
  if (Object.hasOwn(env, name)) return env[name]
  const lower = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key]
  }
  return undefined
}

function stripQuotes(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function getOrderedPathExts(env) {
  const raw = getEnvCaseInsensitive(env, 'PATHEXT') || '.EXE;.CMD;.BAT;.COM'
  const seen = new Set()
  const exts = []
  for (const part of raw.split(';')) {
    const ext = part.trim().toLowerCase()
    if (!ext) continue
    const normalized = ext.startsWith('.') ? ext : `.${ext}`
    if (!seen.has(normalized)) {
      seen.add(normalized)
      exts.push(normalized)
    }
  }
  // Ensure .exe is preferred first, followed by remaining PATHEXT entries.
  const exeIndex = exts.indexOf('.exe')
  if (exeIndex > 0) {
    exts.splice(exeIndex, 1)
    exts.unshift('.exe')
  } else if (exeIndex === -1) {
    exts.unshift('.exe')
  }
  for (const fallback of ['.cmd', '.bat', '.com']) {
    if (!seen.has(fallback)) exts.push(fallback)
  }
  return exts
}

function resolveCandidateWithExts(basePath, exts) {
  const parsedExt = path.extname(basePath).toLowerCase()
  if (parsedExt && isRegularFile(basePath)) {
    return basePath
  }
  for (const ext of exts) {
    const candidate = `${basePath}${ext}`
    if (isRegularFile(candidate)) return candidate
  }
  if (!parsedExt && isRegularFile(basePath)) {
    return basePath
  }
  return null
}

function parseNpmNodeShim(shimPath) {
  let content
  try {
    content = readFileSync(shimPath, 'utf8')
  } catch {
    return null
  }
  // Match standard npm/pnpm/yarn .cmd shims that invoke node (or %_prog%) with a .js/.mjs/.cjs script.
  const invokesNode =
    /"%_prog%"/i.test(content) ||
    /(?:^|[\s&|])(?:"[^"]*\\node(?:\.exe)?"|node(?:\.exe)?)\s+/im.test(content)
  if (!invokesNode) return null

  const scriptMatch = content.match(/"(%~?dp0%?[\\/]?[^"]+\.(?:[cm]?js))"/i)
  if (!scriptMatch) return null

  const rawRel = scriptMatch[1].replace(/^%~?dp0%?[\\/]*/i, '')
  const scriptPath = path.resolve(path.dirname(shimPath), rawRel)
  return isRegularFile(scriptPath) ? scriptPath : null
}

export function resolveCommand(cmd, env = process.env) {
  if (!isWindows) {
    return { command: cmd, argsPrefix: [], viaCmd: false }
  }

  const cleaned = stripQuotes(cmd)
  if (!cleaned) {
    return { command: cmd, argsPrefix: [], viaCmd: false }
  }

  const exts = getOrderedPathExts(env)
  let resolvedPath = null

  if (/[\\/]/.test(cleaned) || /^[A-Za-z]:/.test(cleaned)) {
    resolvedPath = resolveCandidateWithExts(cleaned, exts)
  } else {
    const rawPath = getEnvCaseInsensitive(env, 'PATH') || ''
    for (const rawDir of rawPath.split(';')) {
      const dir = stripQuotes(rawDir)
      if (!dir) continue
      const match = resolveCandidateWithExts(path.join(dir, cleaned), exts)
      if (match) {
        resolvedPath = match
        break
      }
    }
  }

  if (!resolvedPath) {
    return { command: cleaned, argsPrefix: [], viaCmd: false }
  }

  const ext = path.extname(resolvedPath).toLowerCase()
  if (ext === '.cmd' || ext === '.bat') {
    const jsScript = parseNpmNodeShim(resolvedPath)
    if (jsScript) {
      return { command: process.execPath, argsPrefix: [jsScript], viaCmd: false }
    }
    const comSpec = getEnvCaseInsensitive(env, 'ComSpec') || 'cmd.exe'
    return { command: comSpec, argsPrefix: ['/d', '/s', '/c', resolvedPath], viaCmd: true }
  }

  return { command: resolvedPath, argsPrefix: [], viaCmd: false }
}

const UNSAFE_CMD_CHARS_RE = /[\r\n\0]/

function escapeCmdExe(cmdPath) {
  const str = String(cmdPath ?? '')
  if (UNSAFE_CMD_CHARS_RE.test(str)) {
    throw new Error('Command path contains unsafe control characters')
  }
  if (str.includes('"')) {
    throw new Error('Command path contains double quotes')
  }
  return `"${str.replace(/[%!]/g, '^$&')}"`
}

function escapeCmdArg(arg) {
  const str = String(arg)
  if (UNSAFE_CMD_CHARS_RE.test(str)) {
    throw new Error('Command argument contains unsafe control characters')
  }
  const quoted = `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  return quoted.replace(/[()%!^"<>&|]/g, '^$&')
}

export function spawnCommand(cmd, args = [], opts = {}) {
  const argList = Array.isArray(args) ? args : []
  const resolved = resolveCommand(cmd, opts?.env ?? process.env)
  if (isWindows && resolved.viaCmd) {
    if (UNSAFE_CMD_CHARS_RE.test(String(cmd ?? ''))) {
      throw new Error('Command contains unsafe control characters')
    }
    const targetCmd = resolved.argsPrefix[3]
    const inner = [escapeCmdExe(targetCmd), ...argList.map(escapeCmdArg)].join(' ')
    const outerQuotedCmd = `"${inner}"`
    return childProcess.spawn(resolved.command, ['/d', '/s', '/c', outerQuotedCmd], {
      ...opts,
      shell: false,
      windowsVerbatimArguments: true,
    })
  }
  return childProcess.spawn(resolved.command, [...resolved.argsPrefix, ...argList], opts)
}

export function killProcessTree(child) {
  if (!child) return
  if (!isWindows) {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore errors if the process has already exited.
    }
    return
  }

  try {
    child.kill('SIGTERM')
  } catch {
    // Ignore errors and proceed to taskkill fallback.
  }

  if (child.pid) {
    try {
      const killer = childProcess.spawn(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      })
      killer.on('error', () => {})
      killer.unref()
    } catch {
      // Ignore errors if taskkill cannot be spawned.
    }
  }
}

export function onShutdownSignals(handler) {
  const signals = isWindows ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
  for (const sig of signals) {
    process.on(sig, handler)
  }
  return () => {
    for (const sig of signals) {
      process.off(sig, handler)
    }
  }
}
