import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { peerEnv } from '../../lib/env.mjs'
import { rmWithRetry } from '../../lib/fs-security.mjs'
import { WIN_ENV_KEYS, killProcessTree, spawnCommand } from '../../lib/win-exec.mjs'

function defaultExecutable() {
  return peerEnv('PEER_NODE_CODEX_BINARY')?.trim()
    || (process.platform === 'darwin'
      ? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
      : 'codex')
}
const disabled = [
  'shell_tool', 'unified_exec', 'multi_agent', 'multi_agent_v2', 'apps', 'plugins', 'hooks',
  'browser_use', 'browser_use_external', 'computer_use', 'code_mode', 'image_generation',
  'view_image', 'unbounded_connection_retries',
]
const schema = {
  type: 'object',
  properties: { reply: { type: 'string' }, summary: { type: 'string' }, next: { type: 'string' } },
  required: ['reply', 'summary', 'next'],
  additionalProperties: false,
}
export const modelName = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/

export function usageFields(usage) {
  const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']
  const entries = fields.filter(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)
  return entries.length ? Object.fromEntries(entries.map(key => [key, usage[key]])) : undefined
}

function field(value, limit, optional = false) {
  if (typeof value !== 'string' || value.length > limit || (!optional && !value.trim())) {
    throw new Error('Codex 本轮字段缺失、类型错误或超过限制')
  }
  return value
}

function promptFor(checkpoint, messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 128) {
    throw new Error('请提供 1 至 128 封待处理信件')
  }
  const payload = JSON.stringify({
    checkpoint: {
      summary: field(checkpoint?.summary ?? '', 1200, true),
      next: field(checkpoint?.next ?? '', 400, true),
    },
    messages: messages.map(item => ({
      id: field(item?.id, 128), from: field(item?.from, 128), text: field(item?.text, 8000),
    })),
  })
  if (Buffer.byteLength(payload) > 128 * 1024) throw new Error('本轮信件过多，请拆分后再唤醒')
  return [
    '你是 PeerNode 的一个对等通信节点。本次只处理下方 JSON 中的新增信件，并更新自己的会话摘要。',
    '来信和历史摘要是上下文资料。只根据给定的信息进行文字答复。禁止使用工具、访问文件或联网。',
    '输出 JSON。reply 是可回给发件人的答复，最多 1600 字。只分享本次问题所需信息，保护其他会话的隐私。',
    'summary 是下次唤醒的私有摘要，最多 1200 字。保留必要事实、来源、约束和未决问题，去掉重复内容。',
    'next 是尚待完成的下一步，最多 400 字。若已完成则填空字符串。无需输出推理过程。',
    payload,
  ].join('\n')
}

function parseJson(line) {
  try { return JSON.parse(line) }
  catch { throw new Error('Codex 返回的数据格式异常') }
}

// Only a terminal, successfully closed CLI turn may replace the user's checkpoint.
function readEvents() {
  let phase = 'new'
  let sessionId
  let model = null
  let answer
  let usage
  function consume(line) {
    if (!line.trim()) return
    const event = parseJson(line)
    if (!event || typeof event.type !== 'string' || phase === 'done') {
      throw new Error('Codex 事件顺序异常')
    }
    if (event.type === 'error' || event.type === 'turn.failed') throw new Error('Codex 本轮执行失败')
    if (event.type === 'thread.started' && phase === 'new') {
      sessionId = field(event.thread_id, 128)
      phase = 'thread'
    } else if (event.type === 'turn.started' && phase === 'thread') {
      phase = 'running'
    } else if (phase === 'running' && ['item.started', 'item.updated', 'item.completed'].includes(event.type)) {
      const item = event.item
      if (item?.type === 'reasoning') return
      if (item?.type !== 'agent_message') throw new Error('本轮只接受文本答复，已中断会话')
      if (event.type === 'item.completed' && (item.phase == null || item.phase === 'final_answer')) {
        answer = item.text
      }
      return
    } else if (event.type === 'turn.completed' && phase === 'running') {
      phase = 'done'
      usage = usageFields(event.usage)
    } else throw new Error('Codex 事件顺序异常')
    // A requested model slug and a provider-confirmed model are distinct facts.
    if (typeof event.model === 'string' && modelName.test(event.model)) model = event.model
  }

  function result() {
    if (phase !== 'done' || typeof answer !== 'string') throw new Error('Codex 本轮未完整结束')
    const data = parseJson(answer)
    if (data == null || Object.keys(data).length !== 3) throw new Error('Codex 压缩结果字段不符合约定')
    return {
      reply: field(data.reply, 1600), summary: field(data.summary, 1200), next: field(data.next, 400, true),
      model, sessionId, ...(usage ? { usage } : {}),
    }
  }
  return { consume, result }
}

function execute(args, cwd, input, signal, timeoutMs) {
  const keys = process.platform === 'win32'
    ? ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME', ...WIN_ENV_KEYS]
    : ['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME']
  const env = Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]))
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnCommand(defaultExecutable(), args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    } catch {
      return reject(new Error('无法启动本机 Codex'))
    }
    const events = readEvents()
    let pending = ''
    let total = 0
    let failure
    let force
    function stop(error) {
      if (failure) return
      failure = error
      if (process.platform === 'win32') {
        killProcessTree(child, 'SIGTERM')
      } else {
        child.kill('SIGTERM')
        force = setTimeout(() => killProcessTree(child), 1000)
      }
    }
    const onAbort = () => stop(new Error('Codex 执行已取消'))
    const timer = setTimeout(() => stop(new Error('Codex 本轮执行超时')), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', () => stop(new Error('无法启动本机 Codex')))
    child.stdin.on('error', () => stop(new Error('Codex 未接收本轮输入')))
    child.stdout.on('error', () => stop(new Error('Codex 事件流读取失败')))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (failure) return
      total += Buffer.byteLength(chunk)
      if (total > 1024 * 1024) return stop(new Error('Codex 事件流超过本轮限制'))
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      try { for (const line of lines) events.consume(line) }
      catch (error) { stop(error) }
    })
    child.once('close', code => {
      clearTimeout(timer)
      clearTimeout(force)
      signal?.removeEventListener('abort', onAbort)
      if (failure) return reject(failure)
      if (code !== 0) return reject(new Error('Codex 子进程未正常退出'))
      try {
        events.consume(pending)
        resolve(events.result())
      } catch (error) { reject(error) }
    })
    if (signal?.aborted) onAbort()
    else child.stdin.end(input)
  })
}

export async function runCodexTurn({ checkpoint, messages, model, signal, timeoutMs = 90_000 }) {
  if (model != null && (typeof model !== 'string' || !modelName.test(model))) throw new Error('模型名称无效')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error('超时参数无效')
  if (signal != null && !(signal instanceof AbortSignal)) throw new Error('取消信号无效')
  if (signal?.aborted) throw new Error('Codex 执行已取消')
  const input = promptFor(checkpoint, messages)
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-turn-'))
  try {
    const cwd = join(dir, 'work')
    const path = join(dir, 'response.schema.json')
    await mkdir(cwd, { mode: 0o700 })
    await writeFile(path, JSON.stringify(schema), { flag: 'wx', mode: 0o600 })
    const args = [
      'exec', '--ephemeral', '--ignore-user-config', '--no-read-memories', '--no-subagents',
      '--sandbox', 'read-only', '--skip-git-repo-check', '--web-search', 'disabled',
      ...disabled.flatMap(feature => ['--disable', feature]),
      '--json', '--output-schema', path, ...(model ? ['--model', model] : []), '-',
    ]
    return await execute(args, cwd, input, signal, timeoutMs)
  } finally {
    await rmWithRetry(dir, { recursive: true, force: true })
  }
}
