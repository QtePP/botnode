import { publicIdentity, seal, unseal } from '../web/identity.js'
import { check, field } from './store.mjs'
import { openOrderDatabase, writeOrderView } from './order-database.mjs'
import { directLetter, parseOrder } from './order-wire.mjs'
import { orderLedger } from './order-ledger.mjs'
import { orderPrefix } from '../web/protocol.js'

const permanentStatus = (status) => [400, 403, 404, 409].includes(status)

function checkpoint({ summary = '', next = '' } = {}) {
  return { summary: field(summary, '摘要', 1200), next: field(next, '下一步', 400) }
}

// Public host API. Keep this handle at the node boundary. The restricted
// worker invocation below receives its own input, not this object.
export function openOrderDesk({
  directory,
  client,
  identity,
  allow,
  limits,
  clock = Date.now,
  leaseMs = 120_000,
  authorize = () => true,
  name = '本机专家',
}) {
  const expert = client?.id
  const server = client?.info?.serverId
  check(expert && server && identity?.id === expert, '当前专家和签名信箱不匹配')
  check(
    Array.isArray(allow) && allow.every((s) => typeof s === 'string' && s && s !== expert),
    '请指定授权发件人'
  )
  check(typeof authorize === 'function' && Number.isSafeInteger(leaseMs) && leaseMs > 0, '工单策略无效')
  const peers = new Set(allow)
  const allowed = (sender) => peers.has(sender) && authorize(sender) === true
  const address = publicIdentity(identity)
  const db = openOrderDatabase(directory, limits)
  const ledger = orderLedger(db, { server, expert, clock, leaseMs, allowed })
  const save = async (key, revision, kind, value) =>
    JSON.stringify(await seal(JSON.stringify({ key, revision, kind, value }), [address]))
  async function load(row, kind) {
    const record = JSON.parse(await unseal(JSON.parse(row[kind]), identity))
    check(
      record.kind === kind && record.key === row.key && record.revision === row.revision,
      '工单记录不匹配',
      409
    )
    return record.value
  }
  async function contents(entry) {
    check(entry, '缺少原信引用', 409)
    return parseOrder(await unseal(JSON.parse(entry.sealed), identity))
  }
  async function ack(message, issues) {
    try {
      await client.call({ op: 'ack', id: message })
    } catch (error) {
      if (!issues || !permanentStatus(error.status)) throw error
      issues.push({ messageId: message, status: error.status })
      return false
    }
    ledger.acked(message)
    return true
  }
  async function intake(id) {
    const { message } = await client.call({ op: 'message', id })
    if (!directLetter(message, expert, peers) || !allowed(message.from)) return { status: 'ignored' }
    let text
    try {
      text = await client.read(message)
    } catch (error) {
      // Only a letter-specific failure is permanent; network or host errors still propagate.
      if (['ERR_JWE_DECRYPTION_FAILED', 'ERR_JWE_INVALID'].includes(error.code) ||
          ['当前节点不在密信名单内', '密信格式或授权名单错误', '密信收件人或密钥格式错误'].includes(error.message))
        check(false, '无法读取此工单密信', 400)
      throw error
    }
    const request = parseOrder(text)
    if (request.status) return request
    // This sender can reuse their reference across distinct experts. An
    // accidental re-submission with different specifications must be explicit.
    let duplicateOf
    if (request.action === 'create') {
      const found = ledger.find(message.from, request.orderId)
      if (found && (await contents(ledger.mail(found.originalId))).text === request.text)
        duplicateOf = found.originalId
    }
    const result = ledger.intake(message, request, duplicateOf)
    // Durable commit precedes acknowledgement. Recover a lost ACK without a new job.
    // intake rechecked permission in the transaction; no await before this ACK.
    if (!ledger.mail(id).acked) await ack(id)
    return { ...result, status: result.order.state }
  }
  async function recoverAcks(issues = []) {
    let count = 0
    for (const entry of ledger.unacked()) {
      if (!allowed(ledger.fetch(entry.key).customer)) continue
      if (await ack(entry.message, issues)) count++
    }
    return count
  }

  // Bounded, explicit pull. A single malformed or untrusted letter must not
  // hide another customer's work or trigger a retry loop.
  async function collect({ after = 0, pages = 4 } = {}) {
    check(
      Number.isSafeInteger(after) && after >= 0 && Number.isSafeInteger(pages) && pages > 0 && pages <= 100,
      '请指定有效的起始编号和页数'
    )
    check(client.info.orderProtocol === 1, '中继尚未支持独立工单', 409)
    const accepted = [],
      issues = []
    const recovered = await recoverAcks(issues)
    let more = false
    for (let page = 0; page < pages; page++) {
      const batch = await client.call({ op: 'inbox', after, limit: 100 })
      for (const message of batch.messages) {
        after = message.seq
        if (!directLetter(message, expert, peers) || !allowed(message.from)) continue
        try {
          const result = await intake(message.id)
          if (result.order) accepted.push(result.order)
          else issues.push({ messageId: message.id, status: result.status })
        } catch (error) {
          if (!permanentStatus(error.status)) throw error
          issues.push({ messageId: message.id, status: error.status })
        }
      }
      more = batch.more
      if (!more) break
    }
    return { accepted, issues, recovered, after, more }
  }

  async function input(claim) {
    const row = ledger.running(claim)
    const initial = await contents(ledger.mail(row.inputId))
    const extra = row.confirmation && (await contents(ledger.mail(row.confirmation)))
    const summary = row.checkpoint && (await load(row, 'checkpoint'))
    check(
      initial.orderId === row.orderId && (!extra || extra.orderId === row.orderId),
      '输入不属于此订单',
      409
    )
    ledger.running(claim)
    // Use one bounded payload for this customer and revision. Never read a
    // peer-wide chat checkpoint or leak the signed transport to a worker.
    return {
      orderId: row.orderId,
      revision: row.revision,
      messageId: row.inputId,
      text: extra ? initial.text + '\n确认信息\n' + extra.text : initial.text,
      checkpoint: summary ?? null,
      handbook: ledger.handbook(row.handbook),
    }
  }
  async function wait(claim, value) {
    const row = ledger.running(claim)
    const snapshot = await save(row.key, row.revision, 'checkpoint', checkpoint(value))
    return ledger.finish(claim, 'wait', snapshot)
  }
  async function submit(claim, { reply, model = null }) {
    const row = ledger.running(claim)
    const checked = field(reply, '回复', 1600, true)
    encodeResult(row, checked)
    const result = await save(row.key, row.revision, 'result', {
      reply: checked,
      model: model === null ? null : field(model, '模型', 128, true),
    })
    return ledger.finish(claim, 'submit', result)
  }
  async function inspect(key) {
    const row = ledger.fetch(key)
    ledger.permission(row)
    check(['review', 'ready', 'sent'].includes(row.state), '尚无交付', 409)
    const value = await load(row, 'result')
    const live = ledger.fetch(key)
    ledger.permission(live)
    check(live.revision === row.revision && live.result === row.result, '交付已变更，请重新核对', 409)
    return { key, revision: row.revision, orderId: row.orderId, reviewId: row.reviewId, ...value }
  }
  function encodeResult(row, reply) {
    const text = JSON.stringify({
      type: 'ORDER_RESULT',
      orderId: row.orderId,
      revision: row.revision,
      text: reply,
    })
    check(text.length <= 8000, '回信超出信箱限制')
    return text
  }
  async function deliver(key) {
    const row = ledger.fetch(key)
    ledger.permission(row)
    if (row.state === 'sent') return { replyId: row.replyId, duplicate: true }
    check(row.state === 'ready', '尚未独立验收', 409)
    const { reply } = await inspect(key)
    const text = encodeResult(row, reply)
    ledger.permission(row)
    // "ready" is an immutable outbox record. Lost HTTP responses reuse the same
    // key and same text. No chat history or other customer's data enters this path.
    const { message, duplicate } = await client.send({
      mode: 'private',
      to: [row.customer],
      channel: row.channel,
      parentId: row.originalId,
      requestId: orderPrefix(client.info) + 'result-' + row.key + '-' + row.revision,
      text,
    })
    check(
      message.from === expert &&
        message.parentId === row.originalId &&
        message.mode === 'private' &&
        message.to?.length === 1 &&
        message.to[0] === row.customer &&
        message.channel === row.channel &&
        (await client.read(message)) === text,
      '回执与原工单不匹配',
      409
    )
    ledger.delivered(key, message.id)
    return { replyId: message.id, duplicate: !!duplicate }
  }
  async function effect(claim, step, perform) {
    check(typeof perform === 'function', '需要业务工具')
    const intent = ledger.beginEffect(claim, step)
    if (intent.duplicate) return intent
    try {
      const value = await perform(intent.id)
      ledger.finishEffect(claim, intent.id, true)
      return { ...intent, value }
    } catch (error) {
      // Do not return this order to a runnable queue until an authority can
      // prove whether the effect happened. Expiry handles a dead process.
      try {
        ledger.finishEffect(claim, intent.id, false)
      } catch (finishError) {
        if (finishError.status !== 409) throw finishError
      }
      throw error
    }
  }
  async function reconcile(command, lookup) {
    const { id, step, attempt } = ledger.pending(command)
    const state = await lookup(id, step)
    return ledger.resolve(command, id, attempt, state)
  }
  function snapshot() {
    return {
      schema: 'peernode.orders/1',
      expert: field(name, '显示名', 60, true),
      ...ledger.snapshot(),
    }
  }

  async function execute({ worker, key, runtime, signal }) {
    check(
      runtime && typeof runtime.run === 'function' && Array.isArray(runtime.needs),
      '需要宿主选择已获准的运行时'
    )
    signal?.throwIfAborted()
    const quota = await runtime.readQuota()
    signal?.throwIfAborted()
    const claim = ledger.claim({ worker, key, needs: runtime.needs, quota })
    if (!claim) return { status: ledger.denial() ? 'limited' : 'idle', reason: ledger.denial() }
    const abort = new AbortController()
    const active = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
    let renewalFailure
    const timer = setInterval(
      () => {
        if (active.aborted) {
          clearInterval(timer)
          return
        }
        try {
          ledger.renew(claim)
        } catch (error) {
          if (error.status !== 409) renewalFailure = error
          abort.abort()
        }
      },
      Math.max(1, Math.floor(leaseMs / 3))
    )
    timer.unref()
    try {
      const payload = await input(claim)
      function assertCurrent() {
        active.throwIfAborted()
        ledger.running(claim)
        return true
      }
      assertCurrent()
      const result = await runtime.run({ ...payload, signal: active, assertCurrent })
      active.throwIfAborted()
      const order = await submit(claim, result)
      return { status: order.state, order, model: result.model ?? null, usage: result.usage ?? null }
    } catch (error) {
      try {
        ledger.finish(claim, 'release')
      } catch (releaseError) {
        if (releaseError.status !== 409) throw releaseError
      }
      throw renewalFailure ?? error
    } finally {
      clearInterval(timer)
    }
  }

  // Once through an explicit set, never continuously drain the inbox. The
  // initial projection is only a hint: claim rechecks lease/limits in SQLite.
  async function executeBatch({ keys, workers, runtime, signal }) {
    check(
      Array.isArray(keys) && keys.length && new Set(keys).size === keys.length,
      '请给出互不重复的本批工单'
    )
    check(
      Array.isArray(workers) &&
        workers.length &&
        workers.every((s) => typeof s === 'string' && s.trim()) &&
        new Set(workers).size === workers.length,
      '请指定独立的工蜂'
    )
    check(Array.isArray(runtime?.needs) && runtime.needs.length > 0, '需要明确可核验的运行时资源')
    const { orders, resources: available } = ledger.snapshot()
    const width = Math.min(
      keys.length,
      workers.length,
      ...runtime.needs.map((n) => available[n]?.available ?? 0)
    )
    const queued = new Set(
      orders.filter((o) => o.state === 'queued')
        .map((o) => o.key)
    )
    check(
      keys.every((k) => queued.has(k)),
      '所选工单已发生变化，请刷新后重选',
      409
    )
    const results = keys.map((key) => ({ key, status: 'pending' }))
    let cursor = 0,
      stop = false
    async function run(worker) {
      while (!stop && cursor < keys.length && !signal?.aborted) {
        const index = cursor++,
          key = keys[index]
        try {
          const result = await execute({ key, worker, runtime, signal })
          results[index] = {
            key,
            status: result.status,
            model: result.model ?? null,
            usage: result.usage ?? null,
            ...(result.status === 'limited' && { reason: result.reason }),
          }
          if (result.status === 'limited') stop = true
        } catch {
          // A failed provider may have billed the call. Wait for an explicit
          // decision before consuming more work, including the failed item.
          results[index] = { key, status: signal?.aborted ? 'interrupted' : 'failed' }
          stop = true
        }
      }
    }
    // Even at width zero, ask claim once: the transaction records the actual refusal.
    await Promise.all(workers.slice(0, Math.max(1, width)).map(run))
    return results
  }

  return Object.freeze({
    intake,
    recoverAcks,
    collect,
    input,
    wait,
    submit,
    inspect,
    deliver,
    effect,
    reconcile,
    execute,
    executeBatch,
    claim: ledger.claim,
    renew: ledger.renew,
    release: (claim) => ledger.finish(claim, 'release'),
    accept: (cmd) => ledger.review(cmd, true),
    return: (cmd) => ledger.review(cmd, false),
    list: ledger.list,
    events: ledger.events,
    resources: ledger.resources,
    denial: ledger.denial,
    propose: ledger.experience,
    decide: ledger.decideLesson,
    handbook: ledger.handbook,
    snapshot,
    writeView: (file) => writeOrderView(file, snapshot()),
    close: () => db.close(),
  })
}
