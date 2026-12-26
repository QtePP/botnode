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
  const raw = getEnvCaseInsensitive(env, 'PATHEXT') || ''
  const exts = raw.split(';').map(ext => ext.trim().toLowerCase()).filter(Boolean)
  return new Set(['.exe', ...exts.map(ext => ext.startsWith('.') ? ext : '.' + ext), '.cmd', '.bat', '.com'])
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
  // Bypass cmd only when the entire shim is a plain Node forwarder.
  const normalized = content.trim().replace(/\r\n/g, '\n')
  const npmPrefix = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n\nIF EXIST "%dp0%\\node.exe" (\n  SET "_prog=%dp0%\\node.exe"\n) ELSE (\n  SET "_prog=node"\n  SET PATHEXT=%PATHEXT:;.JS;=;%\n)\n\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & '
  const forwarder = normalized.startsWith(npmPrefix) ? normalized.slice(npmPrefix.length) : normalized
  const match = forwarder.match(/^(?:@?echo[ \t]+off[ \t]*\n)?[ \t]*@?(?:node(?:\.exe)?|"%~dp0[\\/]?node(?:\.exe)?"|"%_prog%")[ \t]+"(?:%~dp0|%dp0%)[\\/]?([^"%\r\n]+\.[cm]?js)"[ \t]+%\*$/i)
  if (forwarder === normalized && /%_prog%|%dp0%/i.test(forwarder)) return null
  if (!match) return null
  const scriptPath = path.resolve(path.dirname(shimPath), match[1])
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
    const comSpec = getEnvCaseInsensitive(env, 'ComSpec') || path.join(SYSTEM32, 'cmd.exe')
    return { command: comSpec, argsPrefix: ['/d', '/v:off', '/s', '/c', path.resolve(resolvedPath)], viaCmd: true }
  }

  return { command: resolvedPath, argsPrefix: [], viaCmd: false }
}

function quoteCmd(value, argument = false) {
  const str = String(value)
  if (/[\r\n\0"%]/.test(str)) throw new Error('Unsafe character in batch command or argument')
  return '"' + (argument ? str.replace(/(\\+)$/, '$1$1') : str) + '"'
}

export function spawnCommand(cmd, args = [], opts = {}) {
  const argList = Array.isArray(args) ? args : []
  const resolved = resolveCommand(cmd, opts?.env ?? process.env)
  if (isWindows && resolved.viaCmd) {
    const targetCmd = resolved.argsPrefix.at(-1)
    const inner = [quoteCmd(targetCmd), ...argList.map(arg => quoteCmd(arg, true))].join(' ')
    const outerQuotedCmd = `"${inner}"`
    return childProcess.spawn(resolved.command, [...resolved.argsPrefix.slice(0, -1), outerQuotedCmd], {
      ...opts,
      shell: false,
      windowsVerbatimArguments: true,
    })
  }
  return childProcess.spawn(resolved.command, [...resolved.argsPrefix, ...argList], opts)
}

export function killProcessTree(child, signal = 'SIGKILL') {
  if (!child || child.exitCode != null || child.signalCode != null) return
  if (!isWindows || !child.pid) {
    child.kill(signal)
    return
  }
  let killer
  try {
    killer = childProcess.spawn(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore',
    })
  } catch {
    child.kill(signal)
    return
  }
  killer.once('error', () => child.kill(signal))
  killer.unref()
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
