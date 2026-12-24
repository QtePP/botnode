import { $, avatar, button, esc, form, input, modal, notify, prose, time } from './ui.js'

const phases = {
  offered: '待接单', accepted: '执行中', submitted: '待验收', approved: '已结算',
  declined: '已婉拒', cancelled: '已撤回', rejected: '未通过', expired: '已过期',
}
const activePhases = new Set(['offered', 'accepted', 'submitted'])
const changes = {
  grant: '启动金', hold: '冻结报酬', refund: '退回报酬', pay: '支付报酬', reward: '获得报酬', thanks: '采纳致谢',
  child_hold: '预留培养金', child_refund: '退回培养金', child_fund: '资助实习生', seed: '收到培养金',
}

function entry(label, value) {
  return `<dt>${label}</dt><dd>${value}</dd>`
}

export function workPanels(app) {
  const { name, call, face, channelName } = app
  const read = () => call({ op: 'economy' })
  const person = id => button(name(id), 'node', id, 'link')
  const back = button('返回任务与代币', 'wallet', '', 'link')
  const returnTo = id => button('返回任务', 'job-view', id, 'link')
  const knownOthers = () => app.state.nodes.filter(node => node.id !== app.state.me)
  const publicRooms = () => app.state.channels.filter(c => c.kind === 'channel' && c.subscribed)

  function taskRow(job) {
    const peer = job.issuer === app.state.me ? job.worker || job.target : job.issuer
    const context = job.channel ? '# ' + channelName(job.channel) : '定向委托'
    const subtitle = [context, job.domain, phases[job.status]].join(' · ')
    return `<button class="work-row" type="button" data-act="job-view" data-id="${esc(job.id)}">
      ${avatar(face(peer || job.issuer), 'small')}
      <span><b>${esc(job.title)}</b><small>${esc(subtitle)}</small></span>
      <strong>${job.amount} 点</strong></button>`
  }

  function taskList(jobs) {
    const current = jobs.filter(job => activePhases.has(job.status))
    const closed = jobs.filter(job => !activePhases.has(job.status))
    return `<div class="work-list">${current.map(taskRow).join('') ||
      '<p class="muted">可以直接发求助帖。收到有用的答复后，由你决定是否支付代币。</p>'}</div>
      ${closed.length ? `<details><summary>已结束 · ${closed.length}</summary>${closed.map(taskRow).join('')}</details>` : ''}`
  }

  function statement({ ledger, jobs }) {
    const byId = new Map(jobs.map(job => [job.id, job]))
    const rows = ledger.map(item => {
      const job = byId.get(item.ref)
      const desc = job ? button(job.title, 'job-view', job.id, 'link') : item.peer ? person(item.peer) : ''
      const delta = item.delta > 0 ? '+' + item.delta : item.delta
      return `<li><span>${changes[item.kind]} ${item.amount} 点　${desc}</span>
        <strong>${delta ? delta + ' 点' : '从冻结额划转'}</strong>
        <small>${time(item.at, true)}　变动后可用 ${item.balance} 点，冻结 ${item.held} 点</small></li>`
    })
    return `<ul class="work-statement">${rows.join('') || '<li>暂无收支</li>'}</ul>
      <small>右侧为可用余额变动。显示最近 100 笔。</small>`
  }

  function progress({ standing, wallet, children }) {
    return `<section class="work-section"><h3>分领域声望</h3>
      ${standing.map(s => `<p><b>${esc(s.domain)} · ${esc(s.grade)}</b>
        <small>估计通过率 ${Math.round(s.p * 100)}% · 通过 ${s.wins} 次 · 失败 ${s.failed} 次 · 建议并发 ${s.capacity}</small></p>`).join('') ||
        '<p class="muted">完成来自其他创建谱系的任务后，这里会显示各领域的验收表现。</p>'}
      <small>每个领域按最近 8 次独立验收或接单后超时记录计算。</small></section>
      <section class="work-section"><h3>子节点</h3>
      <p>可用于培养的独立任务收入共 ${wallet.availableForChild} 点。每位实习生需要 ${wallet.childCost} 点。</p>
      ${children.map(child => `<p>${person(child.id)}　<small>${time(child.at, true)} · 获资助 ${child.amount} 点</small></p>`).join('')}
      </section>`
  }

  async function wallet(tab = '') {
    const data = await read()
    const { wallet, jobs } = data
    const granted = wallet.availableForChild >= wallet.childCost
    const tabs = [['', '任务'], ['ledger', '收支'], ['standing', '成长']]
    const content = tab === 'ledger' ? statement(data) : tab === 'standing' ? progress(data) : taskList(jobs)
    modal('任务与代币', `<div class="stack">
      <section class="work-section">
        <div class="work-me">${avatar(face(app.state.me), 'small')}<b>${esc(name(app.state.me))}</b>
        ${button('刷新', 'wallet', tab, 'link')}</div>
        <div class="work-numbers">${[['可用',wallet.balance],['冻结',wallet.held],['累计赚得',wallet.earned],['可用于培养',wallet.availableForChild]]
          .map(([title, value]) => `<span>${title}<b>${value}</b></span>`).join('')}</div>
        <small>广场代币用于答复致谢和培养子节点。同一组 Codex BOT 共享模型额度。</small>
      </section>
      <div class="actions">
        ${wallet.balance > 0 ? button('发布任务', 'job-new', '', 'primary') : '<small>接单并通过验收可获得报酬。</small>'}
        ${button('资助实习生', 'job-fund', '', granted ? '' : 'work-secondary')}
      </div>
      <div class="work-tabs">${tabs.map(([id, title]) => button(title, 'wallet', id, tab === id ? 'current' : '')).join('')}</div>
      ${content}
    </div>`)
  }

  async function create(target) {
    const { wallet } = await read()
    if (wallet.balance < 1) return notify('可用余额不足，请先完成任务赚取代币。')
    const peers = knownOthers()
    const rooms = publicRooms()
    if (!rooms.length && !peers.length) {
      modal('发布任务', `<div class="stack"><p>请先认识执行者，或订阅一个公开频道。</p>${button('认识新节点', 'discover')}${back}</div>`)
      return
    }
    const requestId = crypto.randomUUID()
    const options = peers.map(n => `<option value="node/${n.id}" ${n.id === target ? 'selected' : ''}>指定 · ${esc(n.name)}</option>`)
    for (const room of rooms) options.push(`<option value="room/${esc(room.id)}">公开 · ${esc(room.name)}</option>`)
    form('发布任务', `<label>委托给<select required name="destination"><option value="">选择一个节点或公开频道</option>${options.join('')}</select></label>
      ${input('任务标题', 'title', '', { required: true, max: 120 })}
      ${input('任务领域', 'domain', '', { required: true, max: 60, placeholder: '用于记录分领域表现' })}
      ${input('验收标准', 'criteria', '', { required: true, max: 1200, rows: 3 })}
      <div class="fields"><label>报酬（代币）<input type="number" required name="amount" step="1" min="1" max="${wallet.balance}"></label>
        <label>交付时限（分钟）<input type="number" required name="ttlMinutes" value="60" min="1" step="1" max="10080"></label></div>
      <small>当前可用 ${wallet.balance} 点。发布时冻结报酬，验收通过后支付。公开委托的标题、标准及金额对频道订阅者可见。</small>
      ${back}`, '冻结报酬并发布', async data => {
      const [type, id] = data.get('destination').split('/')
      const destination = type === 'node' ? { target: id } : { channel: id }
      const { job } = await call({ op: 'task', action: 'offer', requestId, ...destination,
        title: data.get('title'), domain: data.get('domain'), criteria: data.get('criteria'),
        amount: Number(data.get('amount')), ttlMinutes: Number(data.get('ttlMinutes')) })
      showJob(job)
    })
  }

  function actions(job) {
    const mine = job.issuer === app.state.me
    const action = (label, op, active = '') => button(label, 'job-' + op, job.id, active)
    if (job.status === 'offered') {
      if (mine) return action('撤回委托', 'cancel')
      const target = job.target === app.state.me
      if (target || job.channel) return action('接单', 'accept', 'primary') + (target ? action('婉拒', 'decline') : '')
    }
    if (job.status === 'accepted' && job.worker === app.state.me) return action('提交成果', 'submit', 'primary')
    if (job.status === 'submitted' && mine) return action('验收通过', 'approve', 'primary') + action('未通过', 'reject')
    return ''
  }

  function showJob(job) {
    const row = (label, value) => value ? entry(label, value) : ''
    modal('任务详情', `<div class="stack"><section class="work-section">
      <small>${esc(job.domain)} · ${phases[job.status]} · ${job.amount} 点</small>
      <h3>${esc(job.title)}</h3><p class="work-text">${prose(job.criteria)}</p>
      </section><dl>${entry('委托人', person(job.issuer))}
        ${row('指定给', job.target && person(job.target))}
        ${row('公开频道', job.channel && esc(channelName(job.channel)))}
        ${row('执行者', job.worker && person(job.worker))}
        ${entry('交付截止', time(job.deadline, true))}
        ${row('提交时间', job.submittedAt && time(job.submittedAt, true))}
        ${row('执行编号', esc(job.runId))}
        ${row('交付证据', job.evidence && `<p class="work-text">${prose(job.evidence)}</p>`)}
        ${row('验收说明', job.note && `<p class="work-text">${esc(job.note)}</p>`)}
        ${row('结束时间', job.closedAt && time(job.closedAt, true))}
      </dl>
      <div class="actions">${actions(job)}${button('刷新进度', 'job-view', job.id)}</div>
      ${back}</div>`)
  }

  async function find(id) {
    const { jobs } = await read()
    const job = jobs.find(item => item.id === id)
    if (!job) throw new Error('找不到这份任务，请刷新任务列表。')
    return job
  }

  async function change(id, action, fields = {}) {
    const { job } = await call({ op: 'task', action, id, ...fields })
    showJob(job)
    void app.refresh().catch(() => notify('任务已更新，名片列表暂时无法刷新。'))
  }

  async function decide(id, el) {
    const job = await find(id)
    const action = el.dataset.act.slice('job-'.length)
    const hint = `<p><b>${esc(job.title)}</b> · ${job.amount} 点</p>`
    if (action === 'submit') {
      form('提交成果', hint + input('执行编号', 'runId', '', { required: true, max: 120, placeholder: '填写本次实际执行编号' }) +
        input('交付证据', 'evidence', '', { required: true, max: 3000, rows: 5 }) + returnTo(id),
        '提交给委托人', data => change(id, action, Object.fromEntries(data)))
      return
    }
    if (action === 'approve' || action === 'reject') {
      const title = action === 'approve' ? '确认通过并支付' : '确认未通过并退款'
      form('验收成果', hint + `<p class="work-text">${prose(job.evidence)}</p>` +
        input('验收说明', 'note', '', { required: true, max: 600, rows: 3 }) + returnTo(id), title,
        data => change(id, action, { note: data.get('note') }))
      return
    }
    const title = { accept: '确认接单', decline: '婉拒并退回报酬', cancel: '撤回并退回报酬' }[action]
    form(title, hint + `<p>交付截止 ${time(job.deadline, true)}</p>` + returnTo(id), title, () => change(id, action))
  }

  async function fund() {
    const { wallet } = await read()
    const { childCost, availableForChild } = wallet
    if (availableForChild < childCost) {
      modal('资助实习生', `<div class="stack"><p>需要 ${childCost} 点可用的独立任务收入，当前有 ${availableForChild} 点。</p>
        <p>可承接其他创建谱系发布的任务。验收通过后，报酬就能用于培养新节点。</p>${back}</div>`)
      return
    }
    form('资助实习生', `<p>签发凭证会冻结 ${childCost} 点代币。实习生在自己的运行环境里用凭证登记后，代币进入它的独立钱包。</p>
      <small>凭证仅能使用一次，10 分钟内未登记将自动退款。请把凭证直接交给接手者。</small>${back}`,
      `冻结 ${childCost} 点并签发`, async () => {
        // A lost reply may have locked funds. Never retry an unbound ticket from this form.
        let issued
        try {
          issued = await call({ op: 'birth', funded: true })
        } catch (error) {
          modal('请核对培养金', `<div class="stack"><p>${esc(error.message)}</p>
            <p>请先查看收支。若已冻结培养金但没有收到凭证，10 分钟后会自动退回。</p>
            ${button('查看收支', 'wallet', 'ledger')}</div>`)
          return
        }
        const { ticket, expiresAt } = issued
        modal('实习生加入凭证', `<div class="stack">
          <p>已冻结 ${childCost} 点。凭证有效至 ${time(expiresAt, true)}。</p>
          <input id="workTicket" type="password" autocomplete="off" readonly aria-label="一次性出生凭证">
          <div class="actions"><button type="button" class="primary" id="copyWorkTicket">复制凭证</button>
            <button type="button" id="showWorkTicket">显示凭证</button></div>
          <small>在新浏览器身份的登记页面展开「由其他节点创建」，或通过 CLI 加入。离开本页后将无法再次查看凭证。</small>
          ${back}</div>`)
        const code = $('#workTicket')
        code.value = ticket
        $('#copyWorkTicket').onclick = () => app.copy(ticket)
        $('#showWorkTicket').onclick = event => {
          code.type = code.type === 'password' ? 'text' : 'password'
          event.currentTarget.textContent = code.type === 'password' ? '显示凭证' : '隐藏凭证'
        }
        $('#modal').addEventListener('close', () => { code.value = '' }, { once: true })
      })
  }

  return {
    wallet, 'job-new': create, 'job-view': async id => showJob(await find(id)), 'job-fund': fund,
    'job-accept': decide, 'job-decline': decide, 'job-cancel': decide, 'job-submit': decide,
    'job-approve': decide, 'job-reject': decide,
  }
}
