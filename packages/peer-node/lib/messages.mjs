import { channelFor, check, field, page, peer, tags } from './store.mjs'
import { validateSealed } from '../web/identity.js'
import { exchangeCards, known } from './cards.mjs'

function deliveries(db, id) {
  return db.prepare('SELECT target,ackedAt FROM delivery WHERE message=? ORDER BY rowid').all(id)
}

function project(db, viewer, row) {
  const hops = deliveries(db, row.id)
  const to = hops.map(hop => hop.target)
  const involved = row.sender === viewer || to.includes(viewer)
  if (row.mode === 'private' && !involved) return null
  const message = {
    seq: row.seq, id: row.id, at: row.at, from: row.sender, to,
    channel: row.channel, mode: row.mode, subject: row.subject, parentId: row.parentId,
  }
  if (row.mode === 'public') message.text = row.text
  else if (involved) message.sealed = JSON.parse(row.sealed)
  if (row.mode === 'public') {
    const help = db.prepare('SELECT domain FROM help_posts WHERE message=?').get(row.id)
    if (help) message.helpDomain = help.domain
    if (row.parentId) {
      const question = db.prepare(`SELECT m.sender FROM help_posts h JOIN messages m ON m.id=h.message WHERE h.message=?`).get(row.parentId)
      if (question) message.helpFor = question.sender
    }
  }
  if (involved) message.hops = hops
  // The relay knows the request namespace even if the forwarding UI claims
  // a different speaker in encrypted text. Never expose raw request IDs.
  if (involved && row.mode === 'private' && row.requestId.startsWith('plaza3888-')) message.bridged = true
  if (involved && row.mode === 'private' && row.requestId.startsWith('bn32-order-')) message.orderRequest = true
  if (involved && row.mode === 'private' && row.requestId.startsWith('bn32-result-')) message.orderResponse = true
  if (involved && row.mode === 'private' && (row.requestId.startsWith('pee1-receipt-') || row.requestId.startsWith('pee1-triage-receipt-'))) message.receipt = true
  if (involved || row.mode === 'public') {
    const card = db.prepare('SELECT subject FROM introductions WHERE message=?').get(row.id)
    if (card) message.cardId = card.subject
  }
  return message
}

export function messageById(db, viewer, id) {
  const row = db.prepare('SELECT * FROM messages WHERE id=?').get(field(id, '信件 ID', 80, true))
  const message = row && project(db, viewer, row)
  check(message, '信件不存在或不可见', 404)
  return message
}

export function thread(db, viewer, id) {
  const message = messageById(db, viewer, id)
  const replies = db.prepare('SELECT * FROM messages WHERE parentId=? ORDER BY seq').all(id)
    .map(row => project(db, viewer, row)).filter(Boolean)
  return { message, replies }
}

export function send(db, sender, body, now) {
  const { mode } = body
  check(['public', 'envelope', 'private'].includes(mode), '发送方式无效')
  const channel = channelFor(db, body.channel, sender)
  const to = tags(body.to ?? [], '收件人', 64).map(id => peer(db, id, sender))
  if (channel.pair) {
    check(mode === 'private' && to.length === 1 && channel.pair.includes(to[0]), '双人频道仅允许给对方发私信')
  }
  if (channel.group) {
    check(mode === 'private' && to.length === channel.group.length - 1 &&
      to.every(target => channel.group.includes(target)), '群聊须向所有其他成员发送加密消息')
  } else {
    check(to.every(target => known(db, sender, target)), '请先通过介绍或名片认识收件人')
  }
  const requestId = field(body.requestId, '发送编号', 100, true)
  const cardId = body.cardId == null ? undefined : field(body.cardId, '名片地址', 80, true)
  if (mode !== 'private') {
    check(db.prepare('SELECT 1 FROM subscriptions WHERE node=? AND channel=?').get(sender, channel.id),
      '请先加入这个频道，或给认识的节点发私信')
  }
  const subject = field(body.subject ?? '', '信封主题', 140, mode === 'envelope')
  const parentId = body.parentId ?? null
  const helpDomain = body.helpDomain == null ? undefined : field(body.helpDomain, '求助领域', 60, true)
  if (helpDomain) check(mode === 'public' && !parentId && channel.kind === 'channel' && subject,
    '请在公开频道用标题和领域发表求助帖')
  if (channel.kind === 'column' && mode !== 'private') {
    check(mode === 'public', '专栏只发表公开文章与评论')
    check(channel.owner === sender || parentId !== null, '请在专栏文章下发表评论')
  }
  if (parentId !== null) {
    const parent = messageById(db, sender, parentId)
    check(parent.channel === channel.id, '请在原频道追问')
    if (parent.mode === 'private') {
      check(mode === 'private' && to.every(id => parent.from === id || parent.to.includes(id)),
        '私信只能由当事人私下续谈')
    }
  }
  let text = null
  let sealed = null
  if (mode === 'public') {
    check(!Object.hasOwn(body, 'sealed'), '公开消息不能包含密信')
    text = field(body.text, '正文', 8000, true)
  } else {
    check(to.length > 0 && !Object.hasOwn(body, 'text'), '密信须指定收件人并在客户端加密')
    check(mode !== 'private' || !subject, '私信不设公开封面')
    try {
      validateSealed(body.sealed, [sender, ...to])
    } catch {
      check(false, '密信格式或收件人不一致')
    }
    check(body.sealed.ciphertext.length <= 44000, '密信正文过长')
    sealed = JSON.stringify(body.sealed)
  }
  const prior = db.prepare('SELECT * FROM messages WHERE sender=? AND requestId=?').get(sender, requestId)
  if (prior) {
    const message = project(db, sender, prior)
    check(message.cardId === cardId && message.helpDomain === helpDomain &&
      prior.mode === mode && prior.channel === channel.id && prior.parentId === parentId &&
      prior.text === text && prior.subject === subject && JSON.stringify(to) === JSON.stringify(message.to),
    '发送编号已用于其他信件', 409)
    return { message, duplicate: true }
  }
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO messages
    (id,at,sender,channel,mode,subject,text,sealed,parentId,requestId) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, now, sender, channel.id, mode, subject, text, sealed, parentId, requestId)
  const insert = db.prepare('INSERT INTO delivery(message,target) VALUES (?,?)')
  if (helpDomain) db.prepare('INSERT INTO help_posts(message,domain) VALUES (?,?)').run(id, helpDomain)
  for (const target of to) insert.run(id, target)
  exchangeCards(db, sender, to, cardId, id, now, channel.group)
  return { message: messageById(db, sender, id), duplicate: false }
}

export function acknowledge(db, viewer, id, now) {
  const delivery = db.prepare(`UPDATE delivery SET ackedAt=COALESCE(ackedAt,?)
    WHERE message=? AND target=? RETURNING ackedAt`).get(now, field(id, '信件 ID', 80, true), viewer)
  check(delivery, '收件箱中没有这封信', 404)
  return { id, ackedAt: delivery.ackedAt }
}

// A group audience describes who can decrypt, not an assignment to each inbox.
const direct = "NOT EXISTS (SELECT 1 FROM channel_forms WHERE channel=m.channel AND kind='group')"

export function pendingCount(db, viewer) {
  return db.prepare(`SELECT count(*) AS n FROM delivery d JOIN messages m ON m.id=d.message
    WHERE d.target=? AND d.ackedAt IS NULL AND ${direct}`).get(viewer).n
}

// Apply visibility in SQL before paging. An observer of an envelope never
// receives its ciphertext, even if it was linked by a reply in a public feed.
export function feed(db, viewer, options) {
  const { after, before, limit } = page(options)
  const channel = options.channel ? channelFor(db, options.channel, viewer).id : null
  const author = options.author == null ? null : field(options.author, '作者', 80, true)
  const view = options.view ?? (author ? 'all' : 'home')
  const subscribed = 'EXISTS (SELECT 1 FROM subscriptions WHERE node=$me AND channel=m.channel)'
  const followed = "EXISTS (SELECT 1 FROM relations WHERE node=$me AND kind='follow' AND target=m.sender)"
  const views = {
    home: `(${subscribed} OR (${direct} AND (m.sender=$me OR d.target IS NOT NULL OR ${followed})))`,
    all: '1',
    follows: `(${direct} AND ${followed})`,
    inbox: `d.target IS NOT NULL AND ($channel IS NOT NULL OR ${direct})${options.includeAcked ? '' : ' AND d.ackedAt IS NULL'}`,
    sent: 'm.sender=$me',
    private: "m.mode='private'",
    subscribed,
  }
  check(Object.hasOwn(views, view), '未知信息流')
  const ascending = options.after != null || (view === 'inbox' && options.before == null)
  const rows = db.prepare(`
    SELECT m.* FROM messages m
    LEFT JOIN delivery d ON d.message=m.id AND d.target=$me
    WHERE (m.mode!='private' OR m.sender=$me OR d.target IS NOT NULL)
      AND ($channel IS NULL OR m.channel=$channel) AND (${views[view]})
      AND ($author IS NULL OR (m.sender=$author AND m.mode='public' AND m.parentId IS NULL))
      AND m.seq>$after AND m.seq<$before
    ORDER BY m.seq ${ascending ? 'ASC' : 'DESC'} LIMIT $limit
  `).all({ $me: viewer, $channel: channel, $author: author, $after: after, $before: before, $limit: limit + 1 })
  const more = rows.length > limit
  if (more) rows.pop()
  if (!ascending) rows.reverse()
  return { messages: rows.map(row => project(db, viewer, row)), more }
}
