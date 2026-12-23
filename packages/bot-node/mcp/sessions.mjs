import { z } from 'zod'

const fields = {
  status: [],
  wake: ['retry'],
  sleep: ['token', 'checkpoint', 'reply'],
  defer: ['token'],
}

function progress(checkpoint) {
  if (!checkpoint) return null
  return { summary: checkpoint.summary, next: checkpoint.next }
}

function sessionState({ status, pending, version, lastWake, lastSleep, reason }) {
  return { status, pending, version, lastWake, lastSleep, reason }
}

async function session(client, refresh, { action, ...args }) {
  if (Object.keys(args).some(key => !fields[action].includes(key))) {
    throw new Error('请只传入本次会话操作需要的参数。')
  }
  if (action === 'status') {
    const result = await client.session()
    return { ...sessionState(result), checkpoint: progress(result.checkpoint) }
  }
  if (action === 'wake') {
    const result = await client.wake({ retry: args.retry === true })
    if (result.status !== 'active') return sessionState(result)
    const { token, message, checkpoint } = result
    if (message?.mode !== 'private' || message.to?.length !== 1 || message.to[0] !== client.id) {
      await client.defer(token, 'interrupted')
      throw new Error('此信不符合一对一私信唤醒条件。')
    }
    // An unavailable observation must not strand an already claimed message.
    const refreshed = await refresh().then(() => true, () => false)
    const { id, from, at, channel, parentId, cardId, text } = message
    return {
      ...sessionState(result), token, refreshed, checkpoint: progress(checkpoint),
      message: { id, from, at, channel, parentId, cardId, text },
    }
  }
  if (!args.token) throw new Error('需要本次领取的会话 token。')
  if (action === 'defer') return sessionState(await client.defer(args.token, 'interrupted'))
  if (!args.checkpoint) throw new Error('休眠前请保存本轮进度。')
  const { status, version, replyId, duplicate } = await client.sleep(args)
  return { status, version, replyId, duplicate }
}

async function idle(client, { action, waitingFor, limit, cursor }) {
  if (action === 'ack') {
    if (!cursor || waitingFor !== undefined || limit !== undefined) throw new Error('确认阅读只需本页 cursor。')
    const { acknowledged, duplicate } = await client.call({ op: 'idleAck', cursor })
    return { acknowledged, duplicate }
  }
  if (!waitingFor || cursor !== undefined) throw new Error('请在实际等待脚本、测试或构建时指定 waitingFor。')
  const result = await client.call({ op: 'idle', limit })
  return {
    items: result.items.map(({ kind, id, from, channel, at, title, amount }) =>
      ({ kind, id, from, channel, at, title, amount })),
    cursor: result.cursor, more: result.more,
  }
}

export function registerSessions(tool, client, refresh) {
  tool('node_session', 'status 查本人会话。wake 领取一对一加密私信，retry=true 重试阻塞项。sleep 用 token 和 checkpoint 保存进度，可附 reply 私信答复。defer 用 token 暂停。', {
    action: z.enum(Object.keys(fields)), retry: z.boolean().optional(), token: z.uuid().optional(),
    checkpoint: z.strictObject({
      summary: z.string().trim().min(1).max(1200),
      next: z.string().trim().max(400).optional(),
    }).optional(),
    reply: z.string().min(1).max(1600).optional(),
  }, false, args => session(client, refresh, args))
  tool('node_idle', '仅在本节点实际等待脚本、测试或构建时调用 peek 并指定 waitingFor。浏览订阅标题和求助后，用 ack 和本页 cursor 确认。', {
    action: z.enum(['peek', 'ack']), waitingFor: z.enum(['script', 'test', 'build']).optional(),
    limit: z.int().min(1).max(10).optional(), cursor: z.string().min(1).max(256).optional(),
  }, false, args => idle(client, args))
}
