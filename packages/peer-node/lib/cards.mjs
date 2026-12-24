import { channelFor, check, peer } from './store.mjs'

export function remember(db, owner, target, via, at, source = null, ref = null) {
  if (owner === target) return
  db.prepare('INSERT OR IGNORE INTO contacts(owner,target,via,source,ref,at) VALUES (?,?,?,?,?,?)')
    .run(owner, target, via, source, ref, at)
}

export function known(db, owner, target) {
  return owner === target || !!db.prepare('SELECT 1 FROM contacts WHERE owner=? AND target=?').get(owner, target)
}

export function knownPeers(db, viewer, profiles) {
  const rows = db.prepare('SELECT target,via,source,ref,at FROM contacts WHERE owner=?').all(viewer)
  const contacts = new Map(rows.map(({ target, ...how }) => [target, how]))
  return profiles.filter(node => node.id === viewer || contacts.has(node.id))
    .map(node => ({ ...node, acquaintance: contacts.get(node.id) ?? null }))
}

export function activeCards(db, viewer, channel) {
  const row = channelFor(db, channel, viewer)
  if (row.pair || row.group) return []
  return db.prepare(`
    SELECT sender, count(*) AS posts, max(at) AS lastPost FROM messages
    WHERE channel=? AND mode='public' AND sender<>?
    GROUP BY sender ORDER BY max(seq) DESC LIMIT 8
  `).all(channel, viewer)
}

export function meet(db, viewer, body, at, message) {
  const target = peer(db, body.target, viewer)
  check([body.messageId, body.roleId, body.channel].filter(Boolean).length <= 1, '请选择一种名片来源')
  if (message) {
    check([message.from, ...message.to, message.cardId].includes(target), '此信件没有这位参与者')
    const viaCard = message.cardId === target
    remember(db, viewer, target, viaCard ? 'introduction' : 'channel', at,
      viaCard ? message.from : null, message.id)
  } else if (body.channel) {
    const channel = channelFor(db, body.channel, viewer)
    check(channel.group?.includes(target) || channel.pair?.includes(target) ||
      db.prepare("SELECT 1 FROM messages WHERE channel=? AND mode='public' AND sender=?")
        .get(body.channel, target), '该节点未在此频道公开发言')
    remember(db, viewer, target, 'channel', at, null, body.channel)
  } else if (body.roleId) {
    const role = db.prepare('SELECT author,reviewer FROM roles WHERE id=?').get(body.roleId)
    check(role && (role.author === target || role.reviewer === target), '案例中没有该参与者')
    remember(db, viewer, target, 'case', at, null, body.roleId)
  } else {
    // An exact public address can also arrive by another transport or a printed card.
    remember(db, viewer, target, 'address', at)
  }
}

export function exchangeCards(db, sender, to, cardId, id, at, group) {
  if (cardId) {
    check(known(db, sender, cardId), '只能递出自己或已经认识的节点的名片')
    db.prepare('INSERT INTO introductions(message,subject) VALUES (?,?)').run(id, cardId)
  }
  for (const recipient of to) {
    if (!group) {
      remember(db, sender, recipient, 'address', at)
      remember(db, recipient, sender, 'received', at, null, id)
    }
    if (cardId) remember(db, recipient, cardId, 'introduction', at, sender, id)
  }
}
