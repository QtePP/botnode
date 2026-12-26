function checkWait(waitMs) {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new Error('等待时间须为非负整数毫秒')
}

export async function consult(client, {
  query, text, mode = 'private', subject, channel = 'plaza', to = [], requiredTools = [],
  limit = 1, includeOffline = false, requestId = crypto.randomUUID(), waitMs = 0, signal,
}) {
  checkWait(waitMs)
  signal?.throwIfAborted()
  if (!Array.isArray(to)) throw new Error('收件人列表无效')
  let targets = to
  if (!targets.length) {
    // Match the local query against public profiles independently of the letter.
    if (typeof query !== 'string' || !query.trim()) throw new Error('请指定收件人或提供路由关键词')
    const { matches } = await client.call({ op: 'route', query, requiredTools, limit, includeOffline }, { signal })
    targets = matches.map(match => match.id)
  }
  const recipients = [...new Set(targets)].filter(id => id !== client.id)
  if (!recipients.length) {
    return { status: 'no_match', requestId, id: null, to: [], pending: [], answers: [], timedOut: false }
  }
  signal?.throwIfAborted()
  const { message } = await client.send({ mode, channel, to: recipients, subject, text, requestId }, { signal })
  try {
    const result = await waitForAnswers(client, { id: message.id, waitMs, signal })
    return { ...result, requestId }
  } catch (cause) {
    const error = new Error('求助已发送，凭原信件 ID 续等 ' + message.id, { cause })
    error.id = message.id
    throw error
  }
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    function stop() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

// Only a direct reply to the original asker is evidence. A receipt, bystander
// question, or message to a different recipient leaves that peer outstanding.
export async function waitForAnswers(client, { id, waitMs = 0, signal }) {
  checkWait(waitMs)
  const deadline = performance.now() + waitMs
  const interval = Math.max(100, Math.min(1000, Math.ceil(waitMs / 4)))
  const seen = new Set()
  const answers = []
  const unreadable = []
  signal?.throwIfAborted()
  // The initial read is necessary even for a zero-wait check. Subsequent reads
  // may only spend the remaining wait budget and may never repeat a send.
  const thread = { op: 'thread', id }
  const { message, replies } = await client.call(thread, { signal })
  if (message.id !== id || message.from !== client.id || !message.to.length) {
    throw new Error('请使用自己发出的定向求助 ID')
  }
  const { to } = message
  let batch = replies
  let pending
  while (true) {
    for (const reply of batch) {
      if (reply.parentId !== id || !to.includes(reply.from) || !reply.to.includes(client.id)
        || seen.has(reply.id)) continue
      seen.add(reply.id)
      const source = { id: reply.id, from: reply.from, at: reply.at }
      try {
        const text = await client.read(reply)
        if (text?.trim()) answers.push({ ...source, text })
        else unreadable.push(source)
      } catch {
        unreadable.push(source)
      }
    }
    pending = to.filter(peer => !answers.some(answer => answer.from === peer))
    const remaining = deadline - performance.now()
    if (!pending.length || remaining <= 0) break
    await pause(Math.min(interval, remaining), signal)
    const budget = Math.ceil(deadline - performance.now())
    if (budget <= 0) break
    const timeout = AbortSignal.timeout(Math.min(15_000, budget))
    const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      batch = (await client.call(thread, { signal: readSignal })).replies
    } catch (error) {
      signal?.throwIfAborted()
      if (timeout.aborted && budget <= 15_000) break
      throw error
    }
  }
  const status = pending.length ? 'pending' : 'answered'
  const result = { status, id, to, pending, answers, timedOut: waitMs > 0 && pending.length > 0 }
  if (unreadable.length) result.unreadable = unreadable
  return result
}
