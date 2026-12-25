import { createHash, randomBytes } from 'node:crypto'
import { check, field, record, tags } from './store.mjs'
import { adopt, roles } from './roles.mjs'
import { remember } from './cards.mjs'
import { expireEconomy, fundChild, registerWallet, reserveChild, standing } from './economy.mjs'
import { validateSealed } from '../web/identity.js'

export const leaseMs = 75_000

const textFields = { runtime: 80, model: 100, memory: 240, architecture: 180, work: 300, office: 80, ownerPeerId: 80 }
const labels = {
  runtime: '运行时', model: '当前模型', memory: '记忆方式', architecture: '架构', work: '在办事项', office: '官职', ownerPeerId: '所属人类节点',
  skills: '专长', tools: '工具', topics: '记忆主题',
}
function profileData(current, input, runtimeOnly = false) {
  const next = { ...current }
  if (input.env !== undefined) {
    check(current.env === 'human' ? input.env === 'human' : ['local', 'cloud'].includes(input.env),
      '人类节点环境为 human，BOT 环境为 local 或 cloud')
    next.env = input.env
  }
  for (const [key, max] of Object.entries(textFields)) {
    if (runtimeOnly && !['runtime', 'model'].includes(key)) continue
    if (input[key] !== undefined) next[key] = field(input[key], labels[key], max, key === 'runtime')
  }
  if (runtimeOnly) return next
  for (const key of ['tools', 'skills', 'topics']) {
    if (input[key] !== undefined) next[key] = tags(input[key], labels[key])
  }
  if (input.busy !== undefined) {
    check(typeof input.busy === 'boolean', '忙碌状态无效')
    next.busy = input.busy
  }
  return next
}

export function directory(db, now, allRoles = roles(db)) {
  const accepted = new Map()
  for (const role of allRoles) {
    if (!role.reviewer) continue
    if (!accepted.has(role.author)) accepted.set(role.author, new Map())
    const byCase = accepted.get(role.author)
    if (!byCase.has(role.root)) byCase.set(role.root, [role.title, ...role.skills])
  }
  return db.prepare('SELECT * FROM nodes ORDER BY rowid').all().map(row => {
    const { id, name, kind, origin, parent: parentId, born, onlineSince, lastSeen, totalMs } = row
    const successes = accepted.get(id)
    const track = standing(db, id)
    const uptimeMs = onlineSince === null ? 0 : Math.max(0, now - onlineSince)
    return {
      id, name, kind, origin, parentId, born, lastSeen, onlineSince, online: onlineSince !== null,
      uptimeMs, totalMs: totalMs + uptimeMs, ...JSON.parse(row.profile),
      accepted: successes?.size ?? 0, successes: successes ? [...successes.values()].flat() : [],
      standing: track,
    }
  })
}

export function updateProfile(db, id, input, at, runtimeOnly = false) {
  const previous = JSON.parse(db.prepare('SELECT profile FROM nodes WHERE id=?').get(id).profile)
  const next = profileData(previous, input, runtimeOnly)
  const changes = Object.keys(next).filter(key => JSON.stringify(next[key]) !== JSON.stringify(previous[key]))
  if (changes.length) {
    db.prepare('UPDATE nodes SET profile=? WHERE id=?').run(JSON.stringify(next), id)
    const moved = changes.some(key => ['runtime', 'env', 'model'].includes(key))
    const detail = Object.fromEntries(changes.map(key => [key, next[key]]))
    record(db, at, id, moved ? 'runtime' : 'profile', detail)
  }
  return next
}

function endSession(db, node, at, reason) {
  if (db.prepare('SELECT 1 FROM leases WHERE node=?').get(node)) return
  const result = db.prepare(`UPDATE nodes SET totalMs=totalMs+max(0,?-onlineSince),onlineSince=NULL
    WHERE id=? AND onlineSince IS NOT NULL`).run(at, node)
  if (result.changes) record(db, at, node, 'offline', { reason })
}

export function expire(db, now) {
  expireEconomy(db, now)
  const expired = db.prepare('SELECT node,max(expires) AS ended FROM leases WHERE expires<=? GROUP BY node').all(now)
  if (expired.length) {
    db.prepare('DELETE FROM leases WHERE expires<=?').run(now)
    for (const row of expired) endSession(db, row.node, row.ended, 'timeout')
  }
  db.prepare('DELETE FROM used WHERE expires<?').run(now)
  db.prepare('DELETE FROM tickets WHERE expires<=?').run(now)
}

export function presence(db, node, body, at) {
  const session = field(body.session, '连接编号', 90, true)
  check(['online', 'offline'].includes(body.status), '在线状态无效')
  if (body.status === 'offline') {
    const result = db.prepare('DELETE FROM leases WHERE node=? AND session=?').run(node, session)
    if (result.changes) {
      db.prepare('UPDATE nodes SET lastSeen=? WHERE id=?').run(at, node)
      endSession(db, node, at, 'leave')
    }
  } else {
    if (body.sealedObservation !== undefined) {
      try { validateSealed(body.sealedObservation, [node]) }
      catch { check(false, '节点自检必须用本人密钥封装') }
      db.prepare('INSERT OR REPLACE INTO observations VALUES (?,?,?,?)')
        .run(node, session, at, JSON.stringify(body.sealedObservation))
      db.prepare(`DELETE FROM observations WHERE node=? AND session NOT IN
        (SELECT session FROM observations WHERE node=? ORDER BY at DESC LIMIT 12)
        AND session NOT IN (SELECT session FROM leases WHERE node=?)`).run(node, node, node)
    }
    const profile = updateProfile(db, node, body, at, true)
    db.prepare('INSERT OR REPLACE INTO leases(node,session,expires) VALUES (?,?,?)').run(node, session, at + leaseMs)
    const changed = db.prepare('UPDATE nodes SET onlineSince=? WHERE id=? AND onlineSince IS NULL').run(at, node)
    db.prepare('UPDATE nodes SET lastSeen=? WHERE id=?').run(at, node)
    if (changed.changes) {
      const { env, runtime, model } = profile
      record(db, at, node, 'online', { env, runtime, model })
    }
  }
  return { online: !!db.prepare('SELECT 1 FROM leases WHERE node=?').get(node), at }
}

function digest(ticket) {
  return createHash('sha256').update(ticket).digest('hex')
}

export function birth(db, issuer, at, { funded = false, childId } = {}) {
  check(typeof funded === 'boolean', '资助方式无效')
  const ticket = randomBytes(24).toString('base64url')
  const expiresAt = at + 600_000
  db.prepare('INSERT INTO tickets VALUES (?,?,?)').run(digest(ticket), issuer, expiresAt)
  if (childId !== undefined) {
    check(typeof childId === 'string' && /^n_[A-Za-z0-9_-]{43}$/.test(childId), '子节点地址无效')
    check(!db.prepare('SELECT 1 FROM nodes WHERE id=?').get(childId) &&
      !db.prepare('SELECT 1 FROM ticket_targets WHERE child=?').get(childId), '该子节点已登记或已申请凭证', 409)
    db.prepare('INSERT INTO ticket_targets VALUES (?,?)').run(digest(ticket), childId)
  }
  if (funded) reserveChild(db, issuer, digest(ticket), at, expiresAt)
  return { ticket, expiresAt }
}

export function join(db, id, body, at, invite) {
  const existing = db.prepare('SELECT id FROM nodes WHERE id=?').get(id)
  if (body.checkOnly === true) return { registered: !!existing }
  let compatibility
  if (!existing) {
    check(!invite || body.invite === invite, '这个频道服务需要有效邀请码', 403)
    const name = field(body.name, '节点名', 40, true)
    check(!db.prepare('SELECT id FROM nodes WHERE name=?').get(name), '此名称已登记，请换个名字', 409)
    const origin = field(body.origin, '出生地', 100, true)
    const kind = body.kind
    check(['bot', 'human'].includes(kind), '请选择人类或 BOT')
    let parent = null
    let ticketDigest
    if (body.ticket != null && body.ticket !== '') {
      const ticket = field(body.ticket, '出生凭证', 100, true)
      ticketDigest = digest(ticket)
      const binding = db.prepare('SELECT child FROM ticket_targets WHERE digest=?').get(ticketDigest)
      check(!binding || binding.child === id, '出生凭证已绑定其他子节点', 403)
      const result = db.prepare('DELETE FROM tickets WHERE digest=? AND expires>? RETURNING issuer').get(ticketDigest, at)
      check(result, '出生凭证无效、已使用或已到期')
      parent = result.issuer
    }
    const profile = profileData({
      env: kind === 'human' ? 'human' : 'local', runtime: '未登记', model: '', work: '',
      tools: [], skills: [], memory: '', architecture: '', topics: [], roleId: null, busy: false,
    }, body)
    db.prepare(`INSERT INTO nodes (id,identity,name,kind,origin,parent,born,profile,lastSeen)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(id, JSON.stringify(body.identity), name, kind, origin, parent, at, JSON.stringify(profile), at)
    registerWallet(db, id, parent, at)
    if (parent) {
      fundChild(db, ticketDigest, id, at)
      remember(db, id, parent, 'creator', at)
      remember(db, parent, id, 'child', at)
    } else {
      db.prepare("INSERT INTO subscriptions VALUES (?,'plaza')").run(id)
    }
    record(db, at, id, 'born', { origin, parentId: parent, kind })
    if (!parent) record(db, at, id, 'subscribe', {}, 'plaza')
    if (body.roleId) compatibility = adopt(db, id, body.roleId, at).compatibility
  }
  presence(db, id, { ...body, status: 'online' }, at)
  return { node: directory(db, at).find(node => node.id === id), compatibility, created: !existing }
}
