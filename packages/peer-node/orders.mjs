// Explicit host entry point. No automatic inference, approvals or outbound retries.
import { peerEnv } from './lib/env.mjs'
import { parseArgs } from 'node:util'
import { connect } from './web/client.js'
import { isMainModule } from './lib/fs-security.mjs'
import { loadIdentity } from './lib/key-file.mjs'
import { openOrderDesk } from './lib/order-desk.mjs'
import { createOrderRuntime } from './lib/order-runtime.mjs'
import { parseOrder, uuid } from './lib/order-wire.mjs'
import { check } from './lib/store.mjs'
import { onShutdownSignals } from './lib/win-exec.mjs'

const help = `node orders.mjs <action> --key FILE [--server http://127.0.0.1:3889]
  send      --to NODE --request-id ID [--channel ID] [--parent ID]   (JSON on stdin)
Expert commands additionally require --directory DIR --allow NODE [--allow NODE...]
  collect   [--after SEQ]                   store authorized orders, no models
  list      [--view FILE.json] [--name NAME]
  run       --order KEY --worker ID --model MODEL --slots N    (one metered Codex turn)
  wait      --order KEY --worker ID          (checkpoint JSON on stdin)
  inspect   --order KEY                     PRIVATE output for host review
  accept    --order KEY --revision N --review-id ID --reviewer ID
  return    --order KEY --revision N --review-id ID --reviewer ID
  deliver   --order KEY                     send only an accepted result
A held order is resumed by the original sender via send with action=resume.
See docs/BN32.md for the order schema and resource policy.`

const fields = {
  send: ['to', 'request-id', 'channel', 'parent'],
  collect: ['after'],
  list: [],
  run: ['order', 'worker', 'model', 'slots'],
  wait: ['order', 'worker'],
  inspect: ['order'],
  accept: ['order', 'revision', 'review-id', 'reviewer'],
  return: ['order', 'revision', 'review-id', 'reviewer'],
  deliver: ['order'],
}

async function readObject(input) {
  check(!input.isTTY, '需要标准输入')
  let raw = ''
  for await (const chunk of input.setEncoding('utf8')) {
    raw += chunk
    check(raw.length <= 8000, '输入过长')
  }
  const parsed = JSON.parse(raw)
  check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '需要 JSON 对象')
  return parsed
}

function numeric(value, min = 0) {
  check(
    typeof value === 'string' &&
      /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value)) &&
      Number(value) >= min,
    '需要有效整数'
  )
  return Number(value)
}

export async function orderCommand(args, { input = process.stdin, signal } = {}) {
  const strings = ['server', 'key', 'directory', 'name', 'view', ...Object.values(fields).flat()]
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(strings.map((k) => [k, { type: 'string' }])),
      allow: { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (!args.length || v.help) return { help }
  const [action] = positionals
  check(positionals.length === 1 && Object.hasOwn(fields, action), '请核对工单操作')
  const options = ['key', 'server', ...fields[action]]
  if (action !== 'send') options.push('allow', 'directory', 'view', 'name')
  check(v.key && Object.keys(v).every((k) => options.includes(k)), '不支持此操作的参数组合')
  if (fields[action].includes('order')) check(uuid.test(v.order), '请指定订单 key')
  if (action !== 'send') {
    check(
      v.directory &&
        v.directory !== ':memory:' &&
        v.allow?.length &&
        v.allow.every((x) => /^n_[\w-]{43}$/.test(x)),
      '需要持久化工单目录和明确的发件人'
    )
  }
  const server = v.server || peerEnv('PEER_NODE_SERVER') || 'http://127.0.0.1:3889'
  const identity = await loadIdentity(v.key)
  const client = await connect(server, identity, { signal })
  check(client.info.orderProtocol === 1, '当前中继未启用独立工单')
  if (action === 'send') {
    const order = await readObject(input)
    check(parseOrder(JSON.stringify(order)).action, '请明确动作与业务单号')
    const { message, duplicate } = await client.sendOrder({
      to: v.to,
      requestId: v['request-id'],
      channel: v.channel,
      parentId: v.parent,
      order,
    })
    return { messageId: message.id, duplicate }
  }
  const limits = action === 'run' ? { inference: numeric(v.slots) } : undefined
  const desk = openOrderDesk({
    directory: v.directory,
    identity,
    client,
    allow: v.allow,
    limits,
    name: v.name,
  })
  const key = v.order
  try {
    switch (action) {
      case 'collect':
        return await desk.collect({ after: numeric(v.after ?? '0') })
      case 'list':
        return desk.snapshot()
      case 'inspect':
        return await desk.inspect(key)
      case 'run': {
        const runtime = createOrderRuntime({ name: 'codex', model: v.model, risk: 'text', authorized: true })
        return await desk.execute({ key, worker: v.worker, runtime, signal })
      }
      case 'wait': {
        const checkpoint = await readObject(input)
        const claim = desk.claim({ key, worker: v.worker, needs: [] })
        check(claim, '工单当前不可领取', 409)
        try {
          return await desk.wait(claim, checkpoint)
        } catch (error) {
          try {
            desk.release(claim)
          } catch {
            /* already fenced */
          }
          throw error
        }
      }
      case 'accept':
      case 'return':
        return desk[action]({
          key,
          revision: numeric(v.revision, 1),
          reviewId: v['review-id'],
          reviewer: v.reviewer,
        })
      case 'deliver':
        return await desk.deliver(key)
    }
  } finally {
    try {
      if (v.view) desk.writeView(v.view)
    } finally {
      desk.close()
    }
  }
}

if (isMainModule(import.meta.url)) {
  const controller = new AbortController()
  const offSignals = onShutdownSignals(() => {
    offSignals()
    controller.abort()
  })
  orderCommand(process.argv.slice(2), { signal: controller.signal })
    .then((result) => {
      console.log(result.help || JSON.stringify(result))
    })
    .catch((error) => {
      // Adapter failures and JSON parse errors can include private content.
      const code = /^[a-z_]+$/.test(error.code || '') ? error.code : undefined
      console.error(JSON.stringify({ error: code || 'order_failed', status: error.status || 1 }))
      process.exitCode = 1
    })
    .finally(offSignals)
}
