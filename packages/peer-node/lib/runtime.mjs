import { peerEnv } from './env.mjs'
import { availableParallelism, freemem, totalmem, release, uptime } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, constants } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { readPool } from './pool.mjs'

const run = promisify(execFile)

function measure(read) {
  try { return read() } catch { return null }
}

async function power() {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await run('/usr/bin/pmset', ['-g', 'batt'], { timeout: 2000, maxBuffer: 2048 })
    const match = stdout.match(/(\d{1,3})%;/)
    return { supply: stdout.includes('AC Power') ? 'AC' : stdout.includes('Battery Power') ? 'battery' : 'unknown',
      batteryPercent: match ? Number(match[1]) : null }
  } catch { return null }
}

const isWindowsApps = dir => /[\\/]microsoft[\\/]windowsapps(?:[\\/]|$)/i.test(dir)

async function systemCommands() {
  const win = process.platform === 'win32'
  const paths = (process.env.PATH || '')
    .split(delimiter)
    .map(dir => (win ? dir.trim().replace(/^"(.*)"$/, '$1') : dir))
    .filter(Boolean)
  const exts = win
    ? [...new Set((process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.trim()).filter(Boolean))]
    : ['']
  const mode = win ? constants.F_OK : constants.X_OK
  const candidates = ['node', 'git', 'python3', 'hdc', 'ffmpeg', 'codex', 'gh']
  const detected = await Promise.all(candidates.map(async name => {
    const probes = win && name === 'python3' ? ['python3', 'python', 'py'] : [name]
    for (const dir of paths) {
      if (win && name === 'python3' && isWindowsApps(dir)) continue
      for (const probe of probes) {
        for (const ext of exts) {
          try {
            await access(join(dir, probe + ext), mode)
            return name
          } catch { /* Inspect only executability. Never run unknown tools as probes. */ }
        }
      }
    }
    return null
  }))
  return detected.filter(Boolean)
}

let machine
export async function observeRuntime({ transport, tools = [], readCodex = false, allowQuota = true } = {}) {
  machine ??= systemCommands()
  const [commands, energy] = await Promise.all([machine, power()])
  const sample = {
    transport, runtime: 'Node.js ' + process.version, os: process.platform + ' ' + release(),
    arch: process.arch, cpu: measure(availableParallelism), freeBytes: measure(freemem), totalBytes: measure(totalmem),
    processSeconds: Math.floor(process.uptime()), hostSeconds: measure(() => Math.floor(uptime())), energy,
    tools: [...new Set(tools)].filter(s => typeof s === 'string' && s.length <= 160).slice(0, 256),
    toolCount: tools.length, commands, observedAt: Date.now(),
    quota: { status: 'unknown', source: transport, reason: '当前运行时未提供账户额度' },
  }
  if (allowQuota && transport !== 'DSH' && (readCodex || peerEnv('PEER_NODE_QUOTA') === 'codex')) {
    sample.quota = await readPool()
  }
  return sample
}
