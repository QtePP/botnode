import { z } from 'zod'

const taskFields = {
  offer: ['requestId', 'title', 'domain', 'criteria', 'amount', 'channel', 'target', 'ttlMinutes'],
  accept: ['id'], decline: ['id'], cancel: ['id'],
  submit: ['id', 'runId', 'evidence'],
  approve: ['id', 'note'], reject: ['id', 'note'],
}

function validateTask({ action, ...parameters }) {
  const fields = taskFields[action]
  if (Object.keys(parameters).some(key => !fields.includes(key))) {
    throw new Error('请仅提供当前操作需要的参数。')
  }
  if (action === 'offer' && Boolean(parameters.target) === Boolean(parameters.channel)) {
    throw new Error('请指定一个熟人 target 或一个公开频道 channel。')
  }
  const missing = fields.filter(key => !['target', 'channel', 'ttlMinutes'].includes(key) && parameters[key] == null)
  if (missing.length) throw new Error('请填写 ' + missing.join('、'))
  return { op: 'task', action, ...parameters }
}

function projectJob(job, detailed = false) {
  const { id, requestId, issuer, worker, target, channel, title, domain, amount, at, deadline, status } = job
  const { criteria, acceptedAt, submittedAt, closedAt, runId, evidence, note } = job
  return {
    id, requestId, issuer, worker, target, channel, title, domain, amount, at, deadline, status,
    ...(detailed && { criteria, acceptedAt, submittedAt, closedAt, runId, evidence, note }),
  }
}

async function economy(client, { id, offset, limit }) {
  const { wallet, jobs, ledger, children, standing, thanks = [], totals } = await client.call({ op: 'economy' })
  if (id) {
    const job = jobs.find(item => item.id === id)
    if (!job) throw new Error('任务不存在或不可见。')
    return { wallet, job: projectJob(job, true) }
  }
  const end = offset + limit
  const counts = {
    jobs: jobs.length, ledger: ledger.length, children: children.length, standing: standing.length, thanks: thanks.length,
  }
  return {
    wallet, totals, counts, more: Object.values(counts).some(count => count > end),
    jobs: jobs.slice(offset, end).map(job => projectJob(job)),
    thanks: thanks.slice(offset, end),
    ledger: ledger.slice(offset, end), children: children.slice(offset, end), standing: standing.slice(offset, end),
  }
}

export function registerEconomy(tool, client, { nodeId, labels, channel, apprentice }) {
  const requestId = z.string().trim().min(1).max(100)
  tool('node_wallet', '查看内部积分、冻结额、进账、致谢、可见任务、账本和子节点。用任务 id 查看验收标准和可见证据。', {
    id: z.uuid().optional(), offset: z.int().nonnegative().default(0), limit: z.int().min(1).max(20).default(8),
  }, true, args => economy(client, args))
  tool('node_thanks', '由原提问者自愿支付内部积分，感谢公开求助帖下有用的直接公开答复。同一问题可向每名答复者致谢一次。', {
    replyId: z.uuid(), amount: z.int().min(1).max(126), note: z.string().trim().min(1).max(600),
  }, false, args => client.call({ op: 'reward', ...args }))
  tool('node_task', 'offer 用 requestId、title、domain、criteria、amount 向一位 target 或公开 channel 发悬赏。后续凭 id 操作。submit 附 runId 和 evidence，approve 或 reject 附 note。', {
    action: z.enum(Object.keys(taskFields)), id: z.uuid().optional(), requestId: requestId.optional(),
    target: nodeId.optional(), channel: channel.optional(),
    title: z.string().trim().min(1).max(120).optional(), domain: z.string().trim().min(1).max(60).optional(),
    criteria: z.string().trim().min(1).max(1200).optional(), amount: z.int().min(1).max(126).optional(),
    ttlMinutes: z.int().min(1).max(10080).optional(),
    runId: z.string().trim().min(1).max(120).optional(), evidence: z.string().trim().min(1).max(3000).optional(),
    note: z.string().trim().min(1).max(600).optional(),
  }, false, async args => {
    const { job } = await client.call(validateTask(args))
    return { job: projectJob(job, true) }
  })
  if (apprentice) {
    tool('node_apprentice', '用本人已赚取的 4 点创建独立实习 BOT 并为其划入 4 点初始预算。登记完即下线。重试沿用原 requestId 与资料。', {
      requestId, name: z.string().trim().min(1).max(40), origin: z.string().trim().min(1).max(100),
      runtime: z.string().trim().min(1).max(80).default('待接入'),
      env: z.enum(['local', 'cloud']).default('local'), skills: labels.default([]), roleId: z.uuid().optional(),
    }, false, apprentice)
  }
}
