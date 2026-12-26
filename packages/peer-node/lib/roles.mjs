import { check, field, record, tags } from './store.mjs'
import { remember } from './cards.mjs'

function project({ data, ...row }) {
  return { ...row, ...JSON.parse(data) }
}

export function roles(db) {
  return db.prepare('SELECT * FROM roles ORDER BY rowid DESC').all().map(project)
}

function getRole(db, id) {
  const row = db.prepare('SELECT * FROM roles WHERE id=?').get(field(id, '案例编号', 80, true))
  check(row, '找不到这份经验', 404)
  return project(row)
}

export function publish(db, author, body, at) {
  const runId = field(body.runId, '执行编号', 120, true)
  const old = body.previousId ? getRole(db, body.previousId) : null
  check(!old || old.author === author, '只能修订自己的经验')
  const submitted = {
    title: field(body.title, '角色名称', 64, true),
    summary: field(body.summary, '方法', 3000, true),
    evidence: field(body.evidence, '成功证据', 1200, true),
    skills: tags(body.skills, '专长'),
    requires: tags(body.requires ?? [], '所需工具'),
  }
  check(submitted.skills.length, '请至少列出一个专长')
  const prior = db.prepare('SELECT * FROM roles WHERE author=? AND runId=?').get(author, runId)
  if (prior) {
    const role = project(prior)
    check(prior.previousId === (old?.id ?? null) && Object.keys(submitted).every(
      key => JSON.stringify(role[key]) === JSON.stringify(submitted[key])),
      '该执行编号已有其他记录', 409)
    return { role }
  }
  check(!old || !db.prepare('SELECT id FROM roles WHERE previousId=?').get(old.id), '请基于最新版修订', 409)
  const { memory, architecture, model } = JSON.parse(db.prepare('SELECT profile FROM nodes WHERE id=?').get(author).profile)
  const data = { ...submitted, memory, architecture, model }
  const id = crypto.randomUUID()
  const version = (old?.version ?? 0) + 1
  db.prepare(`INSERT INTO roles (id,author,runId,previousId,version,root,at,data)
    VALUES (?,?,?,?,?,?,?,?)`).run(id, author, runId, old?.id ?? null, version, old?.root ?? id, at, JSON.stringify(data))
  record(db, at, author, 'publish', { id, title: data.title, version })
  return { role: getRole(db, id) }
}

export function review(db, reviewer, body, at) {
  const role = getRole(db, body.id)
  check(role.author !== reviewer, '请由另一位参与者复核这个案例')
  const note = field(body.note, '验收说明', 600, true)
  if (role.reviewer === reviewer && role.note === note) return { role }
  check(!role.reviewer, '该版本已有验收记录', 409)
  db.prepare('UPDATE roles SET reviewer=?,note=?,reviewedAt=? WHERE id=?').run(reviewer, note, at, role.id)
  record(db, at, role.author, 'accepted', { id: role.id, title: role.title, version: role.version, reviewer })
  return { role: getRole(db, role.id) }
}

export function fit(role, node) {
  const tools = new Set(node.tools.map(tool => tool.toLowerCase()))
  return {
    missing: role.requires.filter(tool => !tools.has(tool.toLowerCase())),
    memoryDiffers: !!role.memory && role.memory !== node.memory,
    architectureDiffers: !!role.architecture && role.architecture !== node.architecture,
  }
}

export function adopt(db, node, id, at) {
  const role = getRole(db, id)
  check(role.reviewer, '这份经验需要另一位参与者先验收')
  const profile = JSON.parse(db.prepare('SELECT profile FROM nodes WHERE id=?').get(node).profile)
  const compatibility = fit(role, profile)
  remember(db, node, role.author, 'case', at, null, id)
  if (profile.roleId !== id) {
    // Learning a method does not grant access, tools, or the author's expertise.
    profile.roleId = id
    db.prepare('UPDATE nodes SET profile=? WHERE id=?').run(JSON.stringify(profile), node)
    record(db, at, node, 'adopt', { id, title: role.title, version: role.version })
  }
  return { role, compatibility }
}
