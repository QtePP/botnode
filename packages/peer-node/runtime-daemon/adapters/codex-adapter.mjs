// Codex RuntimeAdapter for PeerNode (wraps non-interactive `codex exec`).
import { spawn } from 'node:child_process'
import {
  DEFAULT_TIMEOUT_MS,
  appendSessionExchange,
  buildGeminiGatewayEnv,
  getSessionMessages,
} from '../contract.mjs'

function runCodexProcess(command, args, { cwd, env, timeoutMs, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM') }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', err => { clearTimeout(timer); reject(err) })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) return reject(new Error(`Codex CLI timed out after ${timeoutMs}ms`))
      if (code !== 0) return reject(new Error(`Codex CLI exited with code ${code}: ${stderr.slice(0, 400)}`))
      resolve({ stdout: stdout.trim(), stderr: stderr.trim() })
    })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

export function createCodexAdapter(options = {}) {
  const command = options.command || 'codex'
  const model = options.model || process.env.CODEX_MODEL || 'gpt-5-codex'
  const cwd = options.cwd || process.cwd()
  const timeoutMs = Number(options.timeoutMs || 180_000)

  return {
    name: 'codex',
    runtime: options.runtime || 'codex',
    model,
    async executeTurn({ prompt, session }) {
      const userText = String(prompt || '').trim()
      if (!userText) throw new Error('CodexAdapter requires a non-empty prompt')

      const history = getSessionMessages(session, 10)
      const contextualPrompt = history.length > 0
        ? history.map(m => `[${m.role}] ${m.content}`).join('\n') + `\n[user] ${userText}`
        : userText

      const env = buildGeminiGatewayEnv(process.env, options)
      const args = Array.isArray(options.args)
        ? options.args.map(a => (a === '{prompt}' ? contextualPrompt : a))
        : ['exec', '--skip-git-repo-check', ...(model ? ['-m', model] : []), contextualPrompt]

      const { stdout } = await runCodexProcess(command, args, {
        cwd,
        env,
        timeoutMs,
        input: options.promptViaStdin ? contextualPrompt : undefined,
      })

      appendSessionExchange(session, userText, stdout)
      return {
        status: 'completed',
        reply: stdout,
        summary: stdout,
        model,
        meta: { command, cwd },
      }
    },
  }
}
