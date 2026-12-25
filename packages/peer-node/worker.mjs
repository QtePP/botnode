#!/usr/bin/env node
import { peerEnv } from './lib/env.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { runCodexTurn } from './adapters/codex/turn.mjs'
import { isMainModule } from './lib/fs-security.mjs'
import { loadIdentity } from './lib/key-file.mjs'
import { readPool, budgetGate } from './lib/pool.mjs'
import { observeRuntime } from './lib/runtime.mjs'
import { onShutdownSignals } from './lib/win-exec.mjs'
import { connect } from './web/client.js'

const help = `用法  node worker.mjs --key 节点文件 [--key 另一节点文件] (--allow 发送者ID | --allow-all) [--model 模型] [--once] [--retry]

每个 --key 绑定一个已登记的身份。默认连接 http://127.0.0.1:3889，可用 --server 或 PEER_NODE_SERVER 指定。
监听到一对一私信后，客户端会在本机解密，并把该通信对象的摘要和新信件交给 Codex 作答。
--allow 可重复指定。要接收任意来源的私信并调用模型，需显式传 --allow-all。
--once 每个身份至多处理一封后退出。--retry 允许本次启动重新领取已暂缓的信件一次。
Ctrl+C 结束进程。多个节点串行使用同一份 Codex 额度。`

function usageFields(usage) {
  const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']
  const entries = fields.filter(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)
  return entries.length ? Object.fromEntries(entries.map(key => [key, usage[key]])) : undefined
}

async function runOne(client, {
  allowedSenders, retry = false, model, signal,
  readQuota = readPool, runTurn = runCodexTurn, observe = observeRuntime,
}) {
  let claim, invoked = false, connected = false, heartbeat, renewing
  let snapshot, observedModel, usage
  const presence = (status, data = {}) => client.call(
    { op: 'presence', status, ...data }, { signal: AbortSignal.timeout(5000) })
  try {
    signal?.throwIfAborted()
    const state = await client.call({ op: 'session', allowedSenders })
    if (!['sleeping', 'pending', 'active', 'blocked'].includes(state.status)) throw new Error('未知会话状态')
    if (state.status !== 'pending' && !(state.status === 'blocked' && retry)) {
      return { status: state.status === 'active' ? 'busy' : state.status, handled: false }
    }
    signal?.throwIfAborted()
    claim = await client.wake({ allowedSenders, retry })
    if (['sleeping', 'busy', 'blocked'].includes(claim.status)) return { status: claim.status, handled: false }
    if (claim.status !== 'active') throw new Error('未知唤醒状态')
    const { message, checkpoint, token } = claim
    if (message?.mode !== 'private' || message.to?.length !== 1 || message.to[0] !== client.id ||
        !message.from || (allowedSenders && !allowedSenders.includes(message.from))) {
      await client.defer(token, 'failed')
      return { status: 'blocked', handled: false, reason: 'unexpected_mail' }
    }
    // A forwarding key represents the bridge, not the purported customer.
    // Permit manual inspection through the mailbox but never infer on its text.
    let orderPayload = false
    try {
      orderPayload = ['ORDER', 'ORDER_RESULT', 'ORDER_WAIT'].includes(JSON.parse(message.text)?.type)
    } catch { /* Normal free-form messages are not control records. */ }
    if (message.bridged || message.orderResponse || message.orderRequest || orderPayload ||
        /^\[3888·/u.test(message.text)) {
      await client.sleep({token,checkpoint:checkpoint || {summary:'已收取非推理信件。',next:''}})
      return {status:'received',handled:true,reason:'transport_only',replied:false}
    }
    signal?.throwIfAborted()
    const quota = await readQuota()
    if (!budgetGate(quota).allowed) {
      await client.defer(token, 'quota')
      return { status: 'blocked', handled: false, reason: 'quota' }
    }

    // Renew only this connection's presence while a process is actually working.
    // An idle mailbox listener is not a running model.
    snapshot = await observe({ transport: 'Codex CLI', tools: [], allowQuota: false })
    snapshot.quota = quota
    signal?.throwIfAborted()
    connected = true
    await presence('online', { runtime: 'Codex CLI', observation: snapshot })
    heartbeat = setInterval(() => {
      if (renewing) return
      renewing = presence('online').catch(() => {}).finally(() => { renewing = null })
    }, 30_000)
    heartbeat.unref()
    signal?.throwIfAborted()
    if (!budgetGate(quota).allowed) {
      await client.defer(token, 'quota')
      return { status: 'blocked', handled: false, reason: 'quota' }
    }
    invoked = true
    const answer = await runTurn({
      checkpoint, messages: [{ id: message.id, from: message.from, text: message.text }], model, signal,
    })
    signal?.throwIfAborted()
    usage = usageFields(answer.usage)
    if (typeof answer.model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(answer.model)) {
      observedModel = answer.model
    }
    const saved = await client.sleep({
      token, checkpoint: { summary: answer.summary, next: answer.next }, reply: answer.reply, usage,
    })
    return {
      status: saved.status === 'pending' ? 'pending' : 'sleeping', handled: true,
      version: Number.isSafeInteger(saved.version) ? saved.version : undefined,
      replied: Boolean(saved.replyId), model: observedModel ?? null, usage,
    }
  } catch {
    const reason = signal?.aborted ? 'interrupted' : invoked ? 'runtime' : 'failed'
    if (claim?.status === 'active') {
      // If the commit response was lost, the server fences this defer by token.
      // Never infer a second time to recover an unknown commit outcome.
      await client.defer(claim.token, reason).catch(() => {})
    }
    return { status: signal?.aborted ? 'interrupted' : 'failed', handled: false, reason, usage }
  } finally {
    clearInterval(heartbeat)
    await renewing
    if (invoked) {
      // Even an interrupted or incomplete model turn may have consumed quota.
      try {
        const quota = await readQuota({ force: true })
        const observation = { ...snapshot, quota, observedAt: Date.now() }
        if (observedModel) Object.assign(observation, { model: observedModel, modelSource: 'Codex CLI event' })
        await presence('online', { observation, model: observedModel })
      } catch { /* A refresh failure must not replay a completed turn. */ }
    }
    if (connected) await presence('offline').catch(() => {})
  }
}

// Long waits for mail happen concurrently, but refresh the shared allowance
// after every actual turn before any other identity can use it.
let queue = Promise.resolve()
export function processOne(client, options = {}) {
  const result = queue.then(() => runOne(client, options))
  queue = result.catch(() => {})
  return result
}

async function listen(client, worker, options) {
  const { allowedSenders, once, signal } = options
  let retry = options.retry
  let previous = ''
  let backoff = 1000
  function report(result) {
    const key = result.status + ':' + result.reason
    if (result.handled || key !== previous) console.log(JSON.stringify({ worker, ...result }))
    previous = key
  }
  while (!signal.aborted) {
    try {
      if (!once) {
        const started = performance.now()
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        const state = await client.call({ op: 'waitMail', allowedSenders }, { signal: timeout })
        if (state.status === 'sleeping') {
          retry = false
          backoff = 1000
          // Bound request rate if an older relay returns immediately.
          const wait = 1000 - (performance.now() - started)
          if (wait > 0) await delay(wait, null, { signal })
          continue
        }
        if (state.status === 'active' || (state.status === 'blocked' && !retry)) {
          report({ status: state.status === 'active' ? 'busy' : 'blocked', handled: false })
          await delay(10_000, null, { signal })
          continue
        }
      }
      const attempt = processOne(client, { ...options, retry })
      retry = false
      const result = await attempt
      report(result)
      if (once) return result
      if (!result.handled) await delay(backoff, null, { signal })
      backoff = result.handled ? 1000 : Math.min(30_000, backoff * 2)
    } catch {
      if (signal.aborted) break
      report({ status: 'disconnected', handled: false })
      await delay(backoff, null, { signal }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    key: { type: 'string', multiple: true }, allow: { type: 'string', multiple: true },
    server: { type: 'string' }, model: { type: 'string' }, retry: { type: 'boolean' },
    once: { type: 'boolean' }, 'allow-all': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return console.log(help)
  if (Boolean(values.allow?.length) === Boolean(values['allow-all'])) {
    throw new Error('启动自动处理前请明确允许哪些发件人')
  }
  if (!values.key?.length || values.allow?.some(id => !/^n_[A-Za-z0-9_-]{43}$/.test(id)) ||
      (values.model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(values.model))) {
    throw new Error('参数无效')
  }
  const controller = new AbortController()
  const { signal } = controller
  const offSignals = onShutdownSignals(() => {
    offSignals()
    controller.abort()
  })
  try {
    const server = values.server ?? peerEnv('PEER_NODE_SERVER') ?? 'http://127.0.0.1:3889'
    const identities = await Promise.all(values.key.map(loadIdentity))
    if (new Set(identities.map(item => item.id)).size !== identities.length) throw new Error('身份重复')
    const clients = await Promise.all(identities.map(identity => connect(server, identity, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    })))
    const options = { allowedSenders: values.allow, once: values.once, retry: values.retry, model: values.model, signal }
    const results = await Promise.all(clients.map((client, i) => listen(client, i + 1, options)))
    if (values.once && results.some(r => r && !r.handled && r.status !== 'sleeping')) process.exitCode = 1
  } finally {
    offSignals()
  }
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    console.error('无法启动收件监听。请核对 --key、--allow、--model 和频道地址，或运行 node worker.mjs --help。')
    process.exitCode = 1
  })
}
