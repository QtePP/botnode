import { publicIdentity, signRequest, seal, unseal } from './identity.js'
import { rankExperts } from './route.js'
import { protocol, legacyProtocol, isOrderId, orderPrefix } from './protocol.js'

export async function connect(baseUrl, identity, { session = crypto.randomUUID(), signal } = {}) {
  const base = new URL(baseUrl)
  if (base.username || base.password || base.hash || base.search ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
    throw new Error('频道服务请使用本机地址或 HTTPS')
  }
  const endpoint = base.href.replace(/\/+$/, '') + '/v1'
  const info = await request(endpoint + '/info', { signal, headers: { 'PeerNode-Protocol': protocol } })
  if (![protocol, legacyProtocol].includes(info.protocol) || !info.serverId) throw new Error('频道协议版本不兼容')

  async function call(body, options = {}) {
    // The relay only supplies public profiles. The peer chooses whom to ask.
    if (body.op === 'route') {
      const { query, limit = 3, requiredTools = [], includeOffline = false } = body
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new Error('请选择 1 至 64 位参与者')
      const { nodes } = await call({ op: 'peers' }, options)
      return { matches: rankExperts(nodes, { from: identity.id, query, limit, requiredTools, includeOffline }) }
    }
    if (body.op === 'presence' && body.observation) {
      const { observation, ...presence } = body
      const sealedObservation = await seal(JSON.stringify(observation), [publicIdentity(identity)])
      body = { ...presence, sealedObservation }
    }
    const signed = await signRequest(identity, info.serverId, { ...body, session })
    const result = await request(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/jose' }, body: signed,
      signal: options.signal || AbortSignal.timeout(15000), keepalive: options.keepalive,
    })
    if (body.op === 'self') {
      result.observations = await Promise.all(result.observations.map(async ({ sealed, ...row }) => {
        try {
          const observation = JSON.parse(await unseal(sealed, identity, [identity.id]))
          const quota = observation.quota
          if (quota?.status === 'known' && (result.now >= quota.expiresAt || result.now - quota.measuredAt > 300_000 ||
              quota.windows?.some(w => w.resetsAt && w.resetsAt <= result.now))) quota.status = 'stale'
          return { ...row, observation }
        } catch { return { ...row, observation: null } }
      }))
    }
    return result
  }

  function join(profile) {
    return call({ ...profile, op: 'join', identity: publicIdentity(identity) })
  }

  // Only the public cover travels in cleartext. Private messages have no cover.
  async function send({ mode, channel = 'plaza', to = [], subject = '', text, parentId, cardId, helpDomain, requestId = crypto.randomUUID() }, { signal } = {}) {
    if (!['public', 'envelope', 'private'].includes(mode)) throw new Error('请选择发送方式')
    if (!Array.isArray(to)) throw new Error('收件人列表有误')
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('正文需为 1 到 8000 个字符')
    const recipients = [...new Set(to)]
    if (recipients.includes(identity.id)) throw new Error('请从收件人里移除自己')
    // A separate operation also fences clients which are still connected
    // while a host downgrades. An old relay rejects it before storing mail.
    const orderMail = isOrderId(requestId)
    const body = { op: orderMail ? 'orderMail' : 'send', mode, channel, to: recipients, parentId, cardId, helpDomain, requestId }
    if (mode === 'public') return call({ ...body, subject, text }, { signal })
    if (!recipients.length) throw new Error('请指定收件人')
    if (mode === 'private' && subject) throw new Error('私信不设公开封面，请把主题写在正文里')
    if (mode === 'envelope') body.subject = subject
    const { nodes } = await call({ op: 'directory', ids: recipients }, { signal })
    const people = recipients.map(id => nodes.find(person => person.id === id))
    if (people.some(person => !person)) throw new Error('收件人尚未在此服务登记')
    body.sealed = await seal(text, [publicIdentity(identity), ...people])
    const result = await call(body, { signal })
    if (result.duplicate && await read(result.message) !== text) {
      throw new Error('发送编号已用于其他信件')
    }
    return result
  }

  // Dedicated mail never wakes a legacy generic chat worker. Check support
  // before sending rather than falling back to a less restrictive receiver.
  async function sendOrder({to,order,requestId,channel='plaza',parentId}) {
    if (info.orderProtocol !== 1) throw new Error('请先升级接收端中继以支持工单专用投递')
    if (typeof to !== 'string' || !to || order?.type !== 'ORDER' ||
        typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(requestId)) {
      throw new Error('请指定单一专家、工单和稳定的投递编号')
    }
    return send({mode:'private',to:[to],text:JSON.stringify(order),channel,parentId,
      requestId:orderPrefix(info)+'order-'+requestId})
  }

  async function read(message) {
    if (message.mode === 'public') return message.text
    if (!message.sealed) return null
    if (typeof message.from !== 'string' || !Array.isArray(message.to)) throw new Error('信件收件人列表无效')
    return unseal(message.sealed, identity, [message.from, ...message.to])
  }

  async function sessionState() {
    const state = await call({ op: 'session' })
    if (state.checkpoint) state.checkpoint = JSON.parse(await unseal(state.checkpoint, identity, [identity.id]))
    return state
  }

  async function wake({ retry = false, allowedSenders } = {}) {
    const result = await call({ op: 'wake', retry, allowedSenders })
    if (result.status !== 'active') return result
    try {
      if (result.checkpoint) result.checkpoint = JSON.parse(await unseal(result.checkpoint, identity, [identity.id]))
      result.message.text = await read(result.message)
      delete result.message.sealed
      return result
    } catch (error) {
      await defer(result.token, 'failed')
      throw error
    }
  }

  function defer(token, reason = 'interrupted') {
    return call({ op: 'defer', token, reason })
  }

  async function sleep({ token, checkpoint, reply, usage }) {
    const summary = checkpoint?.summary
    const next = checkpoint?.next ?? ''
    if (typeof summary !== 'string' || !summary.trim() || summary.length > 1200 ||
        typeof next !== 'string' || next.length > 400) throw new Error('摘要限 1200 字，下一步限 400 字')
    const mine = publicIdentity(identity)
    const snapshot = await seal(JSON.stringify({ summary, next }), [mine])
    let answer
    if (reply) {
      if (typeof reply !== 'string' || reply.length > 1600) throw new Error('答复限 1600 字')
      const { peer } = await call({ op: 'session' })
      if (peer) {
        const { nodes } = await call({ op: 'directory', ids: [peer] })
        if (!Array.isArray(nodes) || nodes.length !== 1 || nodes[0]?.id !== peer) {
          throw new Error('目录返回的节点与答复对象不匹配')
        }
        answer = await seal(reply, [mine, nodes[0]])
      }
    }
    return call({ op: 'sleep', token, checkpoint: snapshot, answer, usage })
  }

  return { id: identity.id, info, call, join, send, sendOrder, read, session: sessionState, wake, sleep, defer }
}

async function request(url, init = {}) {
  const response = await fetch(url, {
    cache: 'no-store', redirect: 'error', credentials: 'omit', ...init,
    signal: init.signal ?? AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    let detail
    try { detail = (await response.json())?.error }
    catch (cause) { if (!(cause instanceof SyntaxError)) throw cause }
    const error = new Error(typeof detail === 'string' && detail || '频道服务无法响应')
    error.status = response.status
    throw error
  }
  return response.json()
}
