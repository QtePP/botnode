import { verifyRequest } from '../web/identity.js'
import { protocol, isOrderId, orderStorageId } from '../web/protocol.js'
import { atomic, channelFor, channelView, check, field, history, openStore, peer, record, RequestError, tags } from './store.mjs'
import { birth, directory, expire, join, leaseMs, presence, updateProfile } from './participants.mjs'
import { acknowledge, feed, messageById, pendingCount, send, thread } from './messages.mjs'
import { adopt, publish, review, roles } from './roles.mjs'
import { activeCards, known, knownPeers, meet, remember } from './cards.mjs'
import { installEconomy, status, task, reward, walletView } from './economy.mjs'
import { installIdle, idle, idleAck } from './idle.mjs'
import { installSessions, expireSessions, sessionState, wake, sleep, defer } from './sessions.mjs'

function subscribe(db, id, channel, enabled, at) {
  check(typeof enabled === 'boolean', '请指定订阅状态')
  const result = enabled
    ? db.prepare('INSERT OR IGNORE INTO subscriptions VALUES (?,?)').run(id, channel)
    : db.prepare('DELETE FROM subscriptions WHERE node=? AND channel=?').run(id, channel)
  if (result.changes) record(db, at, id, enabled ? 'subscribe' : 'unsubscribe', {}, channel)
  return { channel, enabled }
}

function channels(db, id) {
  const rows = db.prepare(`
    SELECT c.*, EXISTS(SELECT 1 FROM subscriptions WHERE channel=c.id AND node=?) AS subscribed
    FROM channel_directory c WHERE c.audience IS NULL OR EXISTS (SELECT 1 FROM json_each(c.audience) WHERE value=?)
    ORDER BY c.ordinal`).all(id, id)
  const members = db.prepare('SELECT count(*) AS n FROM subscriptions WHERE channel=?')
  return rows.map(row => ({
    ...channelView(row), subscribed: Boolean(row.subscribed),
    count: members.get(row.id).n,
  }))
}

function channel(db, id, body, at) {
  const kind = body.op === 'channel' ? body.kind ?? 'channel' : body.op
  if (body.op === 'channel') check(['channel', 'column'].includes(kind), '请指定公开频道或专栏')
  const pair = body.op === 'pair' ? JSON.stringify([id, peer(db, body.target, id)].sort()) : null
  if (pair) remember(db, id, body.target, 'address', at)
  let channelId = pair && db.prepare('SELECT id FROM channels WHERE pair=?').get(pair)?.id
  if (!channelId) {
    channelId = crypto.randomUUID()
    const name = pair ? channelId : field(body.name, '频道名称', 48, true)
    const description = pair ? '' : field(body.description ?? '', '简介', 200)
    // Private titles never reserve a public name, even when two groups share a roster.
    const key = kind === 'group' ? channelId : name
    check(!db.prepare('SELECT 1 FROM channels WHERE name=?').get(key), '已有同名频道', 409)
    db.prepare('INSERT INTO channels VALUES (?,?,?,?,?,?)').run(channelId, key, description, id, pair, at)
    let members = []
    if (kind === 'column') {
      db.prepare("INSERT INTO channel_forms VALUES (?,'column',NULL,NULL)").run(channelId)
    } else if (kind === 'group') {
      members = tags(body.members, '群成员', 16)
      check(members.length >= 2 && members.every(target => target !== id && known(db, id, target)),
        '请选择 2 至 16 位已经认识的其他节点')
      db.prepare("INSERT INTO channel_forms VALUES (?,'group',?,?)")
        .run(channelId, name, JSON.stringify([id, ...members]))
    }
    record(db, at, id, 'channel', {}, channelId)
    for (const member of members) subscribe(db, member, channelId, true, at)
  }
  subscribe(db, id, channelId, true, at)
  return { channel: channels(db, id).find(item => item.id === channelId) }
}

function prefer(db, id, channelId) {
  if (channelId === null) db.prepare('DELETE FROM preferences WHERE node=?').run(id)
  else {
    const { id: channel } = channelFor(db, channelId, id)
    db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run(id, channel)
    return { preferred: channel }
  }
  return { preferred: null }
}

function relation(db, id, { target, op, enabled }, at) {
  peer(db, target, id)
  check(typeof enabled === 'boolean', '请选择添加或移除')
  if (enabled) {
    remember(db, id, target, 'address', at)
    db.prepare('INSERT OR IGNORE INTO relations VALUES (?,?,?)').run(id, target, op)
  }
  else db.prepare('DELETE FROM relations WHERE node=? AND target=? AND kind=?').run(id, target, op)
  return { target, enabled }
}

function state(db, me, body, now) {
  const links = db.prepare('SELECT target,kind FROM relations WHERE node=? ORDER BY rowid').all(me)
  const contacts = kind => links.filter(row => row.kind === kind).map(row => row.target)
  const cases = roles(db)
  const pending = pendingCount(db, me)
  const preferred = db.prepare('SELECT channel FROM preferences WHERE node=?').get(me)?.channel ?? null
  const visibleChannels = channels(db, me)
  const timeline = history(db, me, { channel: body.channel, limit: 24 }, true)
  const profiles = directory(db, now, cases)
  const result = feed(db, me, body)
  const nodes = knownPeers(db, me, profiles)
  const referenced = new Set(result.messages.flatMap(m => [m.from, ...m.to, m.cardId]))
  for (const channel of visibleChannels) {
    if (channel.kind === 'column') referenced.add(channel.owner)
    for (const member of channel.group ?? channel.pair ?? []) referenced.add(member)
  }
  for (const role of cases) {
    referenced.add(role.author)
    referenced.add(role.reviewer)
  }
  const faces = profiles.filter(p => referenced.has(p.id)).map(({ id, name, env }) => ({ id, name, env }))
  return {
    me, now, pending, preferred, nodes, faces, channels: visibleChannels,
    following: contacts('follow'), friends: contacts('friend'), roles: cases,
    events: timeline.events, ...result,
  }
}

function dispatch(db, id, body, at, invite) {
  switch (body.op) {
    case 'session': return sessionState(db, id, body.allowedSenders)
    case 'waitMail': return { status: sessionState(db, id, body.allowedSenders).status }
    case 'wake': return wake(db, id, body, at)
    case 'sleep': return sleep(db, id, body, at)
    case 'defer': return defer(db, id, body, at)
    case 'idle': return idle(db, id, body, at)
    case 'idleAck': return idleAck(db, id, body, at)
    case 'self': {
      const node = directory(db, at).find(n => n.id === id)
      const wallet = walletView(db, id)
      const rows = db.prepare(`SELECT o.at, o.sealed, l.expires FROM observations o
        LEFT JOIN leases l ON o.node=l.node AND o.session=l.session
        WHERE o.node=? ORDER BY l.expires IS NOT NULL DESC, o.at DESC LIMIT 12`).all(id)
      const observations = rows.map(row => ({
        active: row.expires != null && row.expires > at, observedAt: row.at, sealed: JSON.parse(row.sealed),
      }))
      return { node, wallet, standing: node.standing, observations, now: at }
    }
    case 'join': return join(db, id, body, at, invite)
    case 'birth': return birth(db, id, at, body)
    case 'economy': return status(db, id)
    case 'task': return task(db, id, body, at)
    case 'reward': return reward(db, id, body, at)
    case 'presence': return presence(db, id, body, at)
    case 'profile': return { profile: updateProfile(db, id, body, at) }
    case 'state': return state(db, id, body, at)
    case 'history': return history(db, id, body)
    case 'prefer': return prefer(db, id, body.channel)
    case 'channel':
    case 'group':
    case 'pair': return channel(db, id, body, at)
    case 'subscribe': return subscribe(db, id, channelFor(db, body.channel, id).id, body.enabled, at)
    case 'friend':
    case 'follow': return relation(db, id, body, at)
    case 'directory': {
      const lookup = db.prepare('SELECT identity FROM nodes WHERE id=?')
      const ids = tags(body.ids, '节点', 64)
      return { nodes: ids.map(key => {
        const row = key !== id && lookup.get(key)
        check(row, '请选择其他已登记的节点')
        return JSON.parse(row.identity)
      }) }
    }
    case 'peers': return { nodes: knownPeers(db, id, directory(db, at)) }
    case 'card': {
      const target = peer(db, body.target, id)
      return { node: directory(db, at).find(person => person.id === target) }
    }
    case 'discover': {
      const active = activeCards(db, id, body.channel || 'plaza')
      const profiles = new Map(directory(db, at).map(node => [node.id, node]))
      return { nodes: active.map(({ sender, posts, lastPost }) => ({ ...profiles.get(sender), posts, lastPost })) }
    }
    case 'meet': {
      const message = body.messageId && messageById(db, id, body.messageId)
      meet(db, id, body, at, message)
      return { node: knownPeers(db, id, directory(db, at)).find(node => node.id === body.target) }
    }
    case 'orderMail': {
      check(body.mode === 'private' && Array.isArray(body.to) && body.to.length === 1 &&
        typeof body.requestId === 'string' && /^(?:pn32|bn32)-(order|result)-[A-Za-z0-9_-]{1,80}$/.test(body.requestId),
        '工单只支持具有专用编号的一对一私信')
      return send(db, id, { ...body, requestId: orderStorageId(body.requestId) }, at)
    }
    case 'send': {
      check(!isOrderId(body.requestId), '请使用工单专用投递')
      return send(db, id, body, at)
    }
    case 'message': return { message: messageById(db, id, body.id) }
    case 'thread': return thread(db, id, body.id)
    case 'ack': return acknowledge(db, id, body.id, at)
    case 'inbox': return feed(db, id, { ...body, view: 'inbox' })
    case 'feed': return feed(db, id, body)
    case 'publish': return publish(db, id, body, at)
    case 'review': return review(db, id, body, at)
    case 'adopt': return adopt(db, id, body.id, at)
    default: throw new RequestError('操作不存在', 404)
  }
}

export function openRelay({ directory, invite = '', clock = Date.now }) {
  const db = openStore(directory)
  installEconomy(db)
  installIdle(db)
  installSessions(db)
  const serverId = db.prepare("SELECT value FROM settings WHERE key='id'").get().value
  const info = { protocol, orderProtocol: 1, orderNamespace: 'pn32', serverId, leaseMs, inviteRequired: Boolean(invite) }
  function lookup(id) {
    const row = db.prepare('SELECT identity FROM nodes WHERE id=?').get(id)
    return row && JSON.parse(row.identity)
  }
  function maintain(now) {
    expire(db, now)
    expireSessions(db, now)
  }
  function sweep() { atomic(db, () => maintain(clock())) }
  const listeners = new Map()
  function listen(node, allowed, signal) {
    return new Promise(resolve => {
      const waiting = listeners.get(node) || new Set()
      listeners.set(node, waiting)
      const finish = sender => {
        if (typeof sender === 'string' && allowed && !allowed.includes(sender)) return
        clearTimeout(timer)
        waiting.delete(finish)
        if (!waiting.size) listeners.delete(node)
        signal?.removeEventListener('abort', finish)
        resolve({ status: typeof sender === 'string' ? 'pending' : 'sleeping' })
      }
      finish.accepts = sender => !allowed || allowed.includes(sender)
      waiting.add(finish)
      const timer = setTimeout(finish, 10000)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }
  function releaseListeners() {
    for (const waiting of listeners.values()) for (const finish of waiting) finish()
  }
  async function handle(compact, signal) {
    let request
    try {
      request = await verifyRequest(compact, serverId, lookup, clock())
    } catch (error) {
      const missing = error.message === '此节点尚未加入'
      throw new RequestError(missing ? '此节点尚未加入' : '签名无效或已过期，请检查设备时间与目标服务', missing ? 403 : 401)
    }
    const result = atomic(db, () => {
      const now = clock()
      check(Math.abs(now - request.at) <= 120_000, '签名无效或已过期，请检查设备时间与目标服务', 401)
      maintain(now)
      const accepted = db.prepare('INSERT OR IGNORE INTO used VALUES (?,?)').run(request.nonce, Math.max(now, request.at) + 125_000)
      check(accepted.changes, '请求已处理，请用同一发送编号重新签名', 409)
      return dispatch(db, request.from, request.body, now, invite)
    })
    if (request.body.op === 'waitMail' && result.status === 'sleeping' && !signal?.aborted) {
      return listen(request.from, request.body.allowedSenders, signal)
    }
    if (['peers', 'state', 'card'].includes(request.body.op)) {
      for (const person of result.nodes ?? [result.node]) {
        const waiting = listeners.get(person.id)
        person.canWake = !!waiting && [...waiting].some(handler => handler.accepts(request.from))
      }
    }
    if (request.body.op === 'send' && !result.duplicate && result.message.mode === 'private'
        && !result.message.orderResponse && !result.message.orderRequest
        && result.message.to.length === 1) {
      for (const finish of listeners.get(result.message.to[0]) || []) finish(request.from)
    }
    return result
  }
  sweep()
  return { info, handle, sweep, releaseListeners, close() { releaseListeners(); db.close() } }
}
