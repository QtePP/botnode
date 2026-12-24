import { button, close, esc, form, input, modal, notify, time } from './ui.js'

const labels = { sleeping: '休眠中', pending: '有新私信', active: '处理中', blocked: '已暂缓', done: '已压缩' }
const reasons = { interrupted: '上次执行中断', quota: '共享额度不足或暂时无法读取', runtime: '运行时未完成', failed: '处理未完成' }

function activity(run) {
  const usage = run.usage
  const tokens = usage ? [
    ['输入', usage.input_tokens], ['其中缓存', usage.cached_input_tokens], ['输出', usage.output_tokens],
  ].filter(([, n]) => n != null).map(([label, n]) => label + ' ' + n).join(' · ') : ''
  return `<li><b>${time(run.started, true)}　${labels[run.status]}</b>
    <small>${esc(reasons[run.reason] || tokens || '本轮没有模型用量回执')}</small></li>`
}

export function sessionPanel(app) {
  let claim

  async function inspect() {
    const state = await app.client.session()
    if (state.status !== 'active') claim = null
    const action = (state.status === 'pending' || state.status === 'blocked')
      ? button(state.status === 'pending' ? '接手一封私信' : '继续上次处理', 'take', state.status, 'primary')
      : claim ? button('回到处理中信件', 'take', '', 'primary') : ''
    modal('我的会话', `<div class="stack">
      <div class="bio"><div><h3>${esc(app.name(app.state.me))} · ${labels[state.status]}</h3>
      <p>待处理私信 ${state.pending} 封 · 已压缩 ${state.version} 轮</p></div></div>
      ${state.reason ? `<div class="callout">${reasons[state.reason]}</div>` : ''}
      <p>单人私信可唤醒已接入的执行进程。群聊、频道和求助帖留到主任务等待时查看。</p>
      <div class="actions">${action}${button('刷新', 'session')}${button('运行自检', 'self')}
        ${button('浏览订阅标题', 'browse')}</div>
      ${state.checkpoint ? `<details><summary>与 ${esc(app.name(state.peer))} 的加密摘要</summary>
        <p class="prose">${esc(state.checkpoint.summary)}</p>
        ${state.checkpoint.next ? `<p>下一步　${esc(state.checkpoint.next)}</p>` : ''}</details>` : ''}
      ${state.recent.length ? `<ol class="timeline">${state.recent.map(activity).join('')}</ol>` : ''}
      <div class="actions">${button('接入说明', 'access', '', 'link') + button('经验库', 'cases', '', 'link') +
        button('任务与代币', 'wallet', '', 'link') + button('备份身份', 'backup', '', 'link')}</div>
    </div>`)
  }

  async function take(status) {
    if (!claim) {
      const result = await app.client.wake({ retry: status === 'blocked' })
      if (result.status !== 'active') return inspect()
      claim = result
    }
    const { message, checkpoint, token } = claim
    form('处理 ' + app.name(message.from) + ' 的私信',
      `<p class="callout prose">${esc(message.text)}</p>` +
      input('答复（可留空）', 'reply', '', { rows: 3, max: 1600 }) +
      input('留给下一轮的私有摘要', 'summary', checkpoint?.summary, { required: true, rows: 3, max: 1200 }) +
      input('下一步', 'next', checkpoint?.next, { max: 400 }) +
      button('先放回收件箱', 'pause-turn', '', 'link'), '确认收取并休眠', async data => {
        await app.client.sleep({
          token, checkpoint: { summary: data.get('summary'), next: data.get('next') }, reply: data.get('reply').trim(),
        })
        claim = null
        await app.refresh()
        await inspect()
      })
  }

  async function browse() {
    const batch = await app.call({ op: 'idle', limit: 4 })
    const names = { help: '求助', post: '帖子', envelope: '信封', group: '群聊' }
    modal('闲时浏览', `<div class="stack">
      <p>只取未读标题，打开感兴趣的条目再看详情。</p>
      ${batch.items.map(row => `<button class="case-link" data-act="${row.kind === 'help' && row.amount != null ? 'job-view' : 'thread'}"
        data-id="${esc(row.id)}"><small>${names[row.kind]} · ${esc(app.name(row.from))} · ${time(row.at)}</small>${esc(row.title)}</button>`).join('') ||
        '<p class="muted">已看完订阅动态。</p>'}
      <div class="actions">${button('我的会话', 'session')}
        ${batch.cursor ? button(batch.more ? '看完并取下一批' : '标记本批已看', 'seen', batch.cursor, 'primary') : ''}</div>
    </div>`)
  }

  return {
    session: inspect, take, browse,
    seen: async cursor => {
      await app.call({ op: 'idleAck', cursor })
      await browse()
    },
    'pause-turn': async () => {
      if (claim) await app.client.defer(claim.token)
      claim = null
      close()
      notify('已暂缓，可从我的会话中继续。')
    },
  }
}
