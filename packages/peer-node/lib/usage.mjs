import { peerEnv } from './env.mjs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { rmWithRetry } from './fs-security.mjs'
import { WIN_ENV_KEYS, killProcessTree, spawnCommand } from './win-exec.mjs'

const source = 'Codex account/rateLimits/read'
const macApp = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'

function unknown(reason, measuredAt) {
  return { status: 'unknown', source, reason, measuredAt }
}

// Project only the shared Codex bucket. Model-specific windows, account identity
// and reset credits are distinct and are not forwarded to the channel.
export function codexWindows(result, now = Date.now()) {
  const buckets = result?.rateLimitsByLimitId
  const single = result?.rateLimits
  const bucket = buckets?.codex ?? (single?.limitId === 'codex' ||
    (!single?.limitId && !Object.keys(buckets || {}).length) ? single : null)
  if (!bucket || (bucket.limitId != null && bucket.limitId !== 'codex')) {
    return unknown('客户端未返回 Codex 共享窗口', now)
  }
  const windows = []
  for (const window of [bucket.primary, bucket.secondary]) {
    if (window == null) continue
    const { usedPercent, windowDurationMins, resetsAt } = window
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        (windowDurationMins != null && (!Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0)) ||
        (resetsAt != null && (!Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > 8640000000000))) {
      return unknown('额度窗口字段不完整', now)
    }
    windows.push({ minutes: windowDurationMins ?? null, remaining: 100 - usedPercent,
      resetsAt: resetsAt == null ? null : resetsAt * 1000 })
  }
  if (!windows.length) return unknown('没有可读取的额度窗口', now)
  return { status: 'known', source, scope: 'account-shared', measuredAt: now, windows }
}

// Use the host's official stdio client. The protocol needs no inference turn,
// thread content, login operation or credential export.
export async function codexQuota({ signal } = {}) {
  const cancelled = () => unknown('读取账户用量已取消', Date.now())
  if (signal?.aborted) return cancelled()
  const cli = peerEnv('PEER_NODE_CODEX_BINARY') || (process.platform === 'darwin' ? macApp : 'codex')
  const cwd = await mkdtemp(join(tmpdir(), 'peer-node-usage-'))
  try {
    if (signal?.aborted) return cancelled()
    const envKeys = [...new Set(['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME', ...WIN_ENV_KEYS])]
    const env = Object.fromEntries(envKeys.filter(name => process.env[name]).map(name => [name, process.env[name]]))
    let child
    try {
      child = spawnCommand(cli, ['app-server', '--stdio'], {
        cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env,
      })
    } catch {
      return unknown('无法启动 Codex 客户端', Date.now())
    }
    const closed = new Promise(resolve => {
      child.once('close', resolve)
      child.once('error', resolve)
    })
    const lines = createInterface({ input: child.stdout })
    let failure = '客户端未提供可核验的用量'
    const stop = () => { lines.close(); killProcessTree(child) }
    const timeout = setTimeout(() => { failure = '读取账户用量超时'; stop() }, 12000)
    signal?.addEventListener('abort', stop, { once: true })
    child.on('error', () => { failure = '无法启动 Codex 客户端'; lines.close() })
    child.stdin.on('error', () => lines.close())
    const send = obj => child.stdin.write(JSON.stringify(obj) + '\n')
    try {
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'peer_node_quota', title: 'PeerNode usage reader', version: '1.0.0' },
        capabilities: { experimentalApi: false },
      } })
      let ready = false
      for await (const line of lines) {
        if (signal?.aborted) break
        let msg
        try { msg = JSON.parse(line) } catch { continue } // The CLI may interleave plain-text diagnostics.
        if (!msg || typeof msg !== 'object') continue
        if (msg.error && (msg.id === 1 || msg.id === 2)) break
        if (msg.id === 1 && !ready && msg.result?.userAgent) {
          ready = true
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read' })
        } else if (msg.id === 2 && ready) return codexWindows(msg.result)
      }
    } catch {
      failure = '客户端额度响应无效'
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', stop)
      lines.close()
      child.stdin.end()
      const terminate = setTimeout(
        () => (process.platform === 'win32' ? killProcessTree(child) : child.kill('SIGTERM')),
        1000
      )
      const force = setTimeout(() => killProcessTree(child), 3000)
      await closed
      clearTimeout(terminate)
      clearTimeout(force)
    }
    return signal?.aborted ? cancelled() : unknown(failure, Date.now())
  } finally {
    await rmWithRetry(cwd, { recursive: true, force: true })
  }
}
