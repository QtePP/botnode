import { check, field } from './store.mjs'

export const opaque = /^[a-z0-9][a-z0-9_-]{0,47}$/i
export const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function directLetter(message, id, allowed) {
  return (
    message?.mode === 'private' &&
    message.to?.length === 1 &&
    message.to[0] === id &&
    message.from !== id &&
    allowed.has(message.from) &&
    message.orderRequest === true &&
    !message.bridged &&
    !message.orderResponse &&
    !!message.sealed
  )
}

// Only an explicit, typed order can alter the queue. No guessing by last customer or chat.
export function parseOrder(raw) {
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return { status: 'ignored' }
  }
  if (data?.type !== 'ORDER') return { status: 'ignored' }
  if (typeof data.orderId !== 'string' || !opaque.test(data.orderId)) {
    return { status: 'clarify', reason: 'orderId' }
  }
  const { action, orderId, revision, waitId } = data
  const keys = ['type', 'action', 'orderId']
  check(['create', 'revise', 'resume', 'cancel'].includes(action), '未识别的工单操作')
  if (action !== 'create') {
    check(Number.isSafeInteger(revision) && revision > 0, '需要工单版本')
    keys.push('revision')
  }
  if (action === 'resume') {
    check(typeof waitId === 'string' && uuid.test(waitId), '需要等待编号')
    keys.push('waitId')
  }
  if (action !== 'cancel') keys.push('text')
  check(
    Object.keys(data).every((k) => keys.includes(k)),
    '工单含不支持的字段'
  )
  // An initial specification plus one confirmation must fit one runtime turn.
  const text = action === 'cancel' ? null : field(data.text, '订单要求', 3900, true)
  return { action, orderId, revision, waitId, text }
}
