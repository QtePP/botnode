import { atomic, channelFor, check, field, peer } from './store.mjs'
import { known, remember } from './cards.mjs'
import { grades, standing as assess } from '../web/society.js'

const supply = 126
const initialGrant = 18
const childCost = 4

// Every write runs in the relay's signed-request transaction. The ledger stores
// only account changes. Evidence and ticket digests never go into ledger text.
export function installEconomy(db) {
  function install() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS wallets (
        node TEXT PRIMARY KEY REFERENCES nodes(id), family TEXT NOT NULL REFERENCES nodes(id),
        balance INTEGER NOT NULL DEFAULT 0 CHECK(balance>=0),
        held INTEGER NOT NULL DEFAULT 0 CHECK(held>=0),
        earned INTEGER NOT NULL DEFAULT 0 CHECK(earned>=0),
        availableForChild INTEGER NOT NULL DEFAULT 0 CHECK(availableForChild BETWEEN 0 AND balance)
      );
      CREATE TABLE IF NOT EXISTS credits (
        id INTEGER PRIMARY KEY, node TEXT NOT NULL REFERENCES wallets(node), at INTEGER NOT NULL,
        kind TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), delta INTEGER NOT NULL,
        ref TEXT NOT NULL, peer TEXT REFERENCES nodes(id), balance INTEGER NOT NULL, held INTEGER NOT NULL,
        UNIQUE(node,kind,ref)
      );
      CREATE INDEX IF NOT EXISTS credit_history ON credits(node,id);
      CREATE INDEX IF NOT EXISTS launch_grants ON credits(amount) WHERE kind='grant';
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, issuer TEXT NOT NULL REFERENCES wallets(node), requestId TEXT NOT NULL,
        target TEXT REFERENCES wallets(node), channel TEXT REFERENCES channels(id),
        title TEXT NOT NULL, domain TEXT NOT NULL, criteria TEXT NOT NULL, amount INTEGER NOT NULL,
        at INTEGER NOT NULL, deadline INTEGER NOT NULL, status TEXT NOT NULL,
        worker TEXT REFERENCES wallets(node), acceptedAt INTEGER, submittedAt INTEGER, closedAt INTEGER,
        runId TEXT, evidence TEXT, note TEXT, earnedHeld INTEGER NOT NULL, source TEXT,
        CHECK((target IS NULL) != (channel IS NULL)), CHECK(issuer!=worker AND issuer!=target),
        UNIQUE(issuer,requestId), UNIQUE(worker,runId)
      );
      CREATE INDEX IF NOT EXISTS job_expiry ON jobs(status,deadline);
      CREATE INDEX IF NOT EXISTS job_grades ON jobs(worker,domain,closedAt);
      CREATE TABLE IF NOT EXISTS help_posts (
        message TEXT PRIMARY KEY REFERENCES messages(id), domain TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thanks (
        id TEXT PRIMARY KEY, questionId TEXT NOT NULL REFERENCES help_posts(message),
        replyId TEXT UNIQUE NOT NULL REFERENCES messages(id),
        issuer TEXT NOT NULL REFERENCES wallets(node), worker TEXT NOT NULL REFERENCES wallets(node),
        amount INTEGER NOT NULL CHECK(amount>0), at INTEGER NOT NULL, note TEXT NOT NULL,
        source TEXT, CHECK(issuer!=worker), UNIQUE(questionId,worker)
      );
      CREATE INDEX IF NOT EXISTS thanks_worker ON thanks(worker,at);
      CREATE INDEX IF NOT EXISTS thanks_issuer ON thanks(issuer,at);
      CREATE VIEW IF NOT EXISTS work_receipts AS
        SELECT j.worker,j.domain,j.source,j.status='approved' AS pass,j.closedAt AS at,c.id AS seq
        FROM jobs j JOIN credits c ON c.node=j.issuer AND c.ref=j.id AND c.kind IN ('pay','refund')
        WHERE j.source IS NOT NULL AND j.closedAt IS NOT NULL
        UNION ALL
        SELECT t.worker,h.domain,t.source,1,t.at,c.id
        FROM thanks t JOIN help_posts h ON t.questionId=h.message
        JOIN credits c ON c.node=t.issuer AND c.ref=t.id AND c.kind='thanks'
        WHERE t.source IS NOT NULL;
      CREATE TABLE IF NOT EXISTS child_funds (
        digest TEXT PRIMARY KEY, ref TEXT UNIQUE NOT NULL, issuer TEXT NOT NULL REFERENCES wallets(node),
        expires INTEGER NOT NULL, child TEXT UNIQUE REFERENCES wallets(node), closedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS child_expiry ON child_funds(expires) WHERE closedAt IS NULL;
    `)
    const missing = db.prepare(`SELECT id,parent,born FROM nodes
      WHERE NOT EXISTS(SELECT 1 FROM wallets WHERE node=nodes.id) ORDER BY rowid`).all()
    for (const node of missing) registerWallet(db, node.id, node.parent, node.born)
  }
  if (db.isTransaction) install()
  else atomic(db, install)
}

function totals(db) {
  const { balance, held } = db.prepare(`
    SELECT coalesce(sum(balance),0) AS balance, coalesce(sum(held),0) AS held FROM wallets`).get()
  const { issued } = db.prepare("SELECT coalesce(sum(amount),0) AS issued FROM credits WHERE kind='grant'").get()
  check(issued <= supply && issued === balance + held, '代币账目不平', 500)
  return { supply, balance, held, reserve: supply - issued }
}

function account(db, id) {
  const wallet = db.prepare('SELECT * FROM wallets WHERE node=?').get(id)
  check(wallet, '找不到节点钱包', 404)
  return wallet
}

function post(db, node, at, kind, amount, ref, counterparty, { delta, held = 0, eligible = 0 }) {
  const earned = kind === 'reward' ? amount : 0
  const row = db.prepare(`UPDATE wallets SET balance=balance+?,held=held+?,earned=earned+?,
    availableForChild=availableForChild+? WHERE node=? RETURNING balance,held`)
    .get(delta, held, earned, eligible, node)
  db.prepare(`INSERT INTO credits (node,at,kind,amount,delta,ref,peer,balance,held)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(node, at, kind, amount, delta, ref, counterparty, row.balance, row.held)
}

export function registerWallet(db, node, parent, at) {
  const family = parent ? account(db, parent).family : node
  const created = db.prepare('INSERT OR IGNORE INTO wallets(node,family) VALUES (?,?)').run(node, family)
  if (!created.changes || parent) return
  const grant = Math.min(initialGrant, totals(db).reserve)
  if (grant) post(db, node, at, 'grant', grant, node, null, { delta: grant })
}

export function reserveChild(db, issuer, digest, at, expiresAt) {
  check(expiresAt > at, '出生凭证已过期')
  const previous = db.prepare('SELECT * FROM child_funds WHERE digest=?').get(digest)
  if (previous) {
    check(previous.issuer === issuer && previous.expires === expiresAt && previous.closedAt === null,
      '培养凭证已使用', 409)
    return
  }
  const wallet = account(db, issuer)
  check(wallet.availableForChild >= childCost, '培养实习生需要 4 点可用的独立任务收入', 409)
  const ref = crypto.randomUUID()
  db.prepare('INSERT INTO child_funds(digest,ref,issuer,expires) VALUES (?,?,?,?)').run(digest, ref, issuer, expiresAt)
  post(db, issuer, at, 'child_hold', childCost, ref, null,
    { delta: -childCost, held: childCost, eligible: -childCost })
}

export function fundChild(db, digest, child, at) {
  const fund = db.prepare('SELECT * FROM child_funds WHERE digest=?').get(digest)
  if (!fund || fund.child === child) return
  check(fund.closedAt === null && fund.expires > at, '培养凭证已失效', 409)
  check(db.prepare('SELECT 1 FROM nodes WHERE id=? AND parent=?').get(child, fund.issuer),
    '实习生与凭证的创建者不一致', 403)
  db.prepare('UPDATE child_funds SET child=?,closedAt=? WHERE digest=?').run(child, at, digest)
  post(db, fund.issuer, at, 'child_fund', childCost, fund.ref, child, { delta: 0, held: -childCost })
  post(db, child, at, 'seed', childCost, fund.ref, fund.issuer, { delta: childCost })
}

function closeJob(db, job, status, at, note = null) {
  const { id, issuer, worker, amount, source, earnedHeld } = job
  db.prepare('UPDATE jobs SET status=?,closedAt=?,note=? WHERE id=?').run(status, at, note, id)
  if (status === 'approved') {
    post(db, issuer, at, 'pay', amount, id, worker, { delta: 0, held: -amount })
    post(db, worker, at, 'reward', amount, id, issuer, { delta: amount, eligible: source ? amount : 0 })
  } else {
    post(db, issuer, at, 'refund', amount, id, worker || job.target,
      { delta: amount, held: -amount, eligible: earnedHeld })
  }
}

export function expireEconomy(db, at) {
  const overdue = db.prepare(`SELECT * FROM jobs WHERE status IN ('offered','accepted') AND deadline<=?`).all(at)
  for (const job of overdue) closeJob(db, job, 'expired', job.deadline)
  const unused = db.prepare('SELECT * FROM child_funds WHERE closedAt IS NULL AND expires<=?').all(at)
  for (const fund of unused) {
    db.prepare('UPDATE child_funds SET closedAt=expires WHERE digest=?').run(fund.digest)
    post(db, fund.issuer, fund.expires, 'child_refund', childCost, fund.ref, null,
      { delta: childCost, held: -childCost, eligible: childCost })
  }
}

// source is the paying lineage for an independent receipt. Peers from the same
// family can pay each other, but cannot confer reputation or a new seed budget.
export function standing(db, id) {
  const receipts = db.prepare(`
    SELECT domain,source,pass FROM (
      SELECT domain,source,pass,
        row_number() OVER (PARTITION BY domain ORDER BY at DESC,seq DESC) AS n
      FROM work_receipts WHERE worker=?
    ) WHERE n<=8 ORDER BY domain,n`).all(id)
  if (!receipts.length) return []
  const graduates = db.prepare(`SELECT DISTINCT r.domain FROM child_funds c JOIN work_receipts r ON r.worker=c.child
    WHERE c.issuer=? AND r.pass=1`).all(id)
  const trained = Object.create(null)
  for (const { domain } of graduates) trained[domain] = true
  const record = Object.groupBy(receipts, receipt => receipt.domain)
  return Object.keys(record).map(domain => {
    const result = assess({ record, trained }, domain)
    return { domain, ...result, grade: grades[result.grade] }
  })
}

function visibleJob(row, viewer) {
  const { source, earnedHeld, requestId, runId, evidence, note, ...job } = row
  if (viewer === job.issuer) job.requestId = requestId
  if (viewer === job.issuer || viewer === job.worker) Object.assign(job, { runId, evidence, note })
  return job
}

export function status(db, viewer) {
  const { balance, held, earned, availableForChild } = account(db, viewer)
  const jobs = db.prepare(`SELECT * FROM jobs WHERE issuer=? OR worker=? OR target=? OR
    channel IN (SELECT channel FROM subscriptions WHERE node=?) ORDER BY rowid DESC`)
    .all(viewer, viewer, viewer, viewer).map(job => visibleJob(job, viewer))
  const ledger = db.prepare(`SELECT id,at,kind,amount,delta,ref,peer,balance,held FROM credits
    WHERE node=? ORDER BY id DESC LIMIT 100`).all(viewer)
  const thanks = db.prepare(`SELECT t.id,t.questionId,t.replyId,h.domain,t.issuer,t.worker,t.amount,t.note,t.at
    FROM thanks t JOIN help_posts h ON h.message=t.questionId
    WHERE t.issuer=? OR t.worker=? ORDER BY t.rowid DESC LIMIT 100`).all(viewer, viewer)
  const children = db.prepare(`SELECT n.id,n.name,n.born AS at,CASE WHEN c.child IS NULL THEN 0 ELSE ? END AS amount
    FROM nodes n LEFT JOIN child_funds c ON n.id=c.child WHERE n.parent=? ORDER BY n.rowid DESC`).all(childCost, viewer)
  return { wallet: { balance, held, earned, availableForChild, childCost },
    jobs, thanks, ledger, children, standing: standing(db, viewer), totals: totals(db) }
}

// Spend ordinary credits first, preserving any remaining independent earnings.
function spendable(wallet, amount) {
  check(wallet.balance >= amount, '可用余额不足', 409)
  return Math.max(0, amount - (wallet.balance - wallet.availableForChild))
}

function checkAmount(amount) {
  check(Number.isSafeInteger(amount) && amount >= 1 && amount <= supply, '金额须为 1 至 126 个整数代币')
}

// A voluntary payment attests to an existing reply. Unpaid answers do not
// create obligations, reservations or failures in either party's history.
export function reward(db, viewer, body, at) {
  const replyId = field(body.replyId, '答复编号', 80, true)
  const note = field(body.note, '致谢说明', 600, true)
  const { amount } = body
  checkAmount(amount)
  const answer = db.prepare(`SELECT q.id AS questionId,q.sender AS issuer,r.sender AS worker
    FROM messages r JOIN messages q ON r.parentId=q.id AND r.channel=q.channel
    JOIN help_posts h ON h.message=q.id
    WHERE r.id=? AND r.mode='public' AND q.mode='public' AND q.parentId IS NULL`).get(replyId)
  check(answer, '请选择公开求助帖下的直接公开答复', 404)
  const { questionId, issuer, worker } = answer
  check(viewer === issuer, '只有原提问人可以为这条答复致谢', 403)
  check(worker !== issuer, '不能给自己的答复付款')
  const prior = db.prepare('SELECT replyId,amount,note FROM thanks WHERE questionId=? AND worker=?')
    .get(questionId, worker)
  if (prior) {
    check(prior.replyId === replyId && prior.amount === amount && prior.note === note,
      '这个问题已向该答复者致谢', 409)
    return { replyId, amount, duplicate: true }
  }
  const wallet = account(db, issuer)
  const spent = spendable(wallet, amount)
  const source = wallet.family === account(db, worker).family ? null : wallet.family
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO thanks (id,questionId,replyId,issuer,worker,amount,at,note,source)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id, questionId, replyId, issuer, worker, amount, at, note, source)
  post(db, issuer, at, 'thanks', amount, id, worker, { delta: -amount, eligible: -spent })
  post(db, worker, at, 'reward', amount, id, issuer, { delta: amount, eligible: source ? amount : 0 })
  return { replyId, amount, duplicate: false }
}

function subscribed(db, viewer, channel) {
  return !!db.prepare('SELECT 1 FROM subscriptions WHERE node=? AND channel=?').get(viewer, channel)
}

function offer(db, issuer, body, at) {
  const requestId = field(body.requestId, '委托编号', 100, true)
  const title = field(body.title, '任务标题', 120, true)
  const domain = field(body.domain, '任务领域', 60, true)
  const criteria = field(body.criteria, '验收标准', 1200, true)
  const { amount, ttlMinutes = 60, target = null } = body
  const channel = body.channel == null ? null : field(body.channel, '频道', 80, true)
  check((target === null) !== (channel === null), '请在指定执行者和公开频道中选择一项')
  checkAmount(amount)
  check(Number.isSafeInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 10080, '有效期为 1 至 10080 分钟')
  const duration = ttlMinutes * 60000
  const existing = db.prepare('SELECT * FROM jobs WHERE issuer=? AND requestId=?').get(issuer, requestId)
  if (existing) {
    check(existing.title === title && existing.criteria === criteria && existing.domain === domain &&
      existing.amount === amount && existing.channel === channel && existing.target === target &&
      existing.deadline - existing.at === duration, '委托编号已用于不同任务', 409)
    return existing.id
  }
  if (target !== null) {
    peer(db, target, issuer)
    check(known(db, issuer, target), '请先认识这位执行者')
  } else {
    const room = channelFor(db, channel, issuer)
    check(room.kind === 'channel' && subscribed(db, issuer, room.id), '请在已订阅的公开频道发布委托')
  }
  const wallet = account(db, issuer)
  const earnedHeld = spendable(wallet, amount)
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO jobs (id,issuer,requestId,target,channel,title,domain,criteria,amount,at,deadline,status,earnedHeld)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'offered',?)`)
    .run(id, issuer, requestId, target, channel, title, domain, criteria, amount, at, at + duration, earnedHeld)
  post(db, issuer, at, 'hold', amount, id, target, { delta: -amount, held: amount, eligible: -earnedHeld })
  if (target) remember(db, target, issuer, 'received', at, null, id)
  return id
}

function change(db, viewer, job, body, at) {
  const { id, issuer, worker, target, channel, status } = job
  const { action } = body
  if (action === 'accept') {
    check(issuer !== viewer, '不能承接本人发布的任务', 403)
    if (viewer === worker) return
    check(status === 'offered' && at < job.deadline, '任务已被承接或结束', 409)
    check(target === viewer || (channel && subscribed(db, viewer, channel)), '请先订阅任务频道', 403)
    const family = account(db, issuer).family
    const source = family === account(db, viewer).family ? null : family
    db.prepare("UPDATE jobs SET status='accepted',worker=?,acceptedAt=?,source=? WHERE id=?")
      .run(viewer, at, source, id)
    if (channel) {
      remember(db, viewer, issuer, 'channel', at, null, channel)
      remember(db, issuer, viewer, 'channel', at, null, channel)
    }
    return
  }
  if (action === 'cancel' || action === 'decline') {
    const cancel = action === 'cancel'
    check(viewer === (cancel ? issuer : target), '只有委托方能撤回，指定执行者能拒绝', 403)
    const next = cancel ? 'cancelled' : 'declined'
    if (status === next) return
    check(status === 'offered', '只能撤回或拒绝待接任务', 409)
    return closeJob(db, job, next, at)
  }
  if (action === 'submit') {
    check(worker === viewer, '只有接单者可以提交', 403)
    const runId = field(body.runId, '执行编号', 120, true)
    const evidence = field(body.evidence, '交付证据', 3000, true)
    if (job.runId === runId && job.evidence === evidence) return
    check(status === 'accepted' && at < job.deadline, '任务未承接、已提交或已过期', 409)
    check(!db.prepare('SELECT 1 FROM jobs WHERE worker=? AND runId=?').get(worker, runId),
      '该执行编号已提交过任务', 409)
    db.prepare("UPDATE jobs SET status='submitted',runId=?,evidence=?,submittedAt=? WHERE id=?")
      .run(runId, evidence, at, id)
    return
  }
  check(action === 'approve' || action === 'reject', '任务操作无效')
  check(viewer === issuer && viewer !== worker, '只有委托方可以验收', 403)
  const note = field(body.note, '验收说明', 600, true)
  const next = action === 'approve' ? 'approved' : 'rejected'
  if (status === next && job.note === note) return
  check(status === 'submitted', '只有已提交的任务可以验收', 409)
  closeJob(db, job, next, at, note)
}

export function task(db, viewer, body, at) {
  const read = db.prepare('SELECT * FROM jobs WHERE id=?')
  if (body.action === 'offer') return { job: visibleJob(read.get(offer(db, viewer, body, at)), viewer) }
  const id = field(body.id, '任务编号', 80, true)
  const job = read.get(id)
  check(job && ([job.issuer, job.target, job.worker].includes(viewer) ||
    (job.channel && subscribed(db, viewer, job.channel))), '任务不存在或不可见', 404)
  change(db, viewer, job, body, at)
  return { job: visibleJob(read.get(id), viewer) }
}
