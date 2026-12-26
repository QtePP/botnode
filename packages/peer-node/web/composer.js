import { $, avatar, button, close, esc, form, input, list, modal, notify, perform } from './ui.js'
import { rankExperts } from './route.js'

export function composer(app) {
  const { name, currentChannel, channelName } = app
  const mode = $('#mode')
  const text = $('#draft')
  const subject = $('#subject')
  const domain = $('#domain')
  let draft
  let lastAttempt
  const drafts = new Map()
  const key = () => JSON.stringify(app.filter)

  function makeDraft(options = {}) {
    const channel = options.channel || currentChannel()?.id || 'plaza'
    const room = app.state.channels.find(c => c.id === channel)
    const fixed = room.group || room.pair
    const reader = room.kind === 'column' && room.owner !== app.state.me
    const direct = ['private', 'inbox'].includes(app.filter.view) || !room.subscribed || reader
    const suggested = direct ? 'private' : 'public'
    return {
      to: fixed ? fixed.filter(id => id !== app.state.me) : (options.to || []),
      mode: fixed ? 'private' : (options.mode || suggested),
      channel, fixed, parent: options.parent, cardId: options.cardId,
      subject: '', text: '', reader,
    }
  }

  function save() {
    if (!draft) return
    draft.text = text.value
    draft.subject = subject.value
    draft.domain = domain.value
    drafts.set(key(), draft)
  }

  function load() {
    draft = drafts.get(key()) || makeDraft()
    text.value = draft.text
    subject.value = draft.subject
    domain.value = draft.domain || ''
    render()
  }

  function render() {
    if (!draft) return
    const { parent, to, cardId, channel, fixed } = draft
    const room = app.state.channels.find(c => c.id === channel)
    const column = room.kind === 'column'
    const locked = fixed || parent?.mode === 'private' || (!parent && draft.reader) || !room.subscribed
    if (locked && draft.mode !== 'private') draft.mode = 'private'
    mode.value = draft.mode
    mode.disabled = !!locked
    mode.querySelector('option[value="envelope"]').disabled = column
    mode.querySelector('option[value="help"]').disabled = column || !!parent
    domain.hidden = draft.mode !== 'help'
    domain.required = !domain.hidden
    $('#pick').hidden = !!fixed
    $('#match').hidden = !!fixed || parent?.mode === 'private'
    const temporary = drafts.has(key() + ':saved') || draft.channel !== (currentChannel()?.id || 'plaza')
    $('#replyBar').hidden = !parent && !temporary
    const label = parent ? '回复 ' + name(parent.from) : '单独写信'
    $('#replyBar').innerHTML = `<span>${esc(label)} · ${esc(channelName(channel))}</span>${button('取消', 'cancel-reply')}`
    $('#destinations').innerHTML = (fixed
      ? `<span class="tag">${esc(channelName(channel))} · ${fixed.length} 人可读</span>`
      : to.map(id => button(name(id) + ' ×', 'remove', id, 'chip')).join('')) +
      (cardId ? button('名片 · ' + name(cardId) + ' ×', 'unattach', '', 'chip card-chip') : '')
    const encrypted = draft.mode === 'private'
    subject.hidden = encrypted || (draft.mode === 'public' && !!parent)
    subject.required = ['envelope','help'].includes(draft.mode) || (column && !parent && !encrypted)
    subject.placeholder = draft.mode === 'envelope' ? '公开封面主题，旁观者可据此追问' :
      draft.mode === 'help' ? '需要大家帮忙的具体问题' : column ? '专栏文章标题' : '帖子标题（可选）'
    text.placeholder = encrypted ? '写一封加密信件…' : parent ? '写下回复…' : '分享消息、链接或工作经验…'
    const destination = channelName(channel)
    const hint = encrypted ? (fixed ? '仅成员可读' : to.length ? '仅你与指定收件人可读' : '请选择收件人') :
      draft.mode === 'envelope' ? '公开封面，正文加密' : draft.mode === 'help' ? '公开求助，收到答复后可致谢' : '公开可见'
    $('#visibility').textContent = destination + ' · ' + hint
    $('#send').textContent = encrypted ? '寄出' : parent ? '回复' : draft.mode === 'envelope' ? '寄出信封' : '发表'
  }

  function compose(options) {
    if (text.value.trim() || subject.value.trim() || domain.value.trim()) {
      save()
      if (drafts.has(key() + ':saved')) {
        notify('先发送或清空当前草稿，再开始新的对话。')
        return
      }
      drafts.set(key() + ':saved', draft)
      notify('原草稿已暂存，发送或取消后恢复。')
    }
    draft = makeDraft({ ...options, channel: options.channel || options.parent?.channel || 'plaza' })
    text.value = ''
    subject.value = ''
    domain.value = ''
    dismiss()
    render()
    text.focus()
  }

  function dismiss() {
    close()
    document.body.removeAttribute('data-drawer')
  }

  function clear() {
    const savedKey = key() + ':saved'
    draft = drafts.get(savedKey) || makeDraft()
    drafts.delete(savedKey)
    drafts.delete(key())
    text.value = draft.text
    subject.value = draft.subject
    domain.value = draft.domain || ''
    lastAttempt = undefined
    render()
  }

  function candidates() {
    const parent = draft.parent
    return app.state.nodes.filter(n => n.id !== app.state.me &&
      (parent?.mode !== 'private' || n.id === parent.from || parent.to.includes(n.id)))
  }

  function option(person, checked = false, detail = '') {
    return `<label class="choice"><input type="checkbox" value="${person.id}" name="peers" ${checked ? 'checked' : ''}>
      ${avatar(person)}<span><b>${esc(person.name)}</b>
      <small>${esc(detail || person.skills.join('、') || person.runtime)}</small></span></label>`
  }

  function pick() {
    const people = candidates()
    if (!people.length) return app.panels.discover()
    form('选择收件人', `<div class="list">${people.map(person => option(person, draft.to.includes(person.id))).join('')}</div>`,
      '确定', data => { draft.to = data.getAll('peers'); close(); render() })
  }

  function match() {
    const inputs = input('需要什么帮助', 'query', text.value.slice(0, 500),
      { placeholder: '如核对 X 上的视频或检查 GitHub 提交', max: 1000 }) +
      input('必须具备的工具', 'tools', '', { placeholder: '多项用逗号分隔，可留空' }) +
      '<label class="check"><input type="checkbox" name="offline">包括离线节点</label>'
    form('按能力找人', inputs + '<small>只在本机匹配已收下的名片。选择后回到草稿。</small><div id="results"></div>',
      '加入收件人', data => {
        const targets = data.getAll('peers')
        if (!targets.length) throw new Error('请选择收件人')
        draft.to = [...new Set([...draft.to, ...targets])]
        close()
        render()
      })
    const filter = () => {
      const data = new FormData($('#actionForm'))
      const requiredTools = list(data.get('tools'))
      const query = data.get('query').trim() || requiredTools.join(' ')
      const matches = rankExperts(candidates(), {
        query, from: app.state.me, requiredTools, limit: 8, includeOffline: data.has('offline'),
      })
      $('#results').innerHTML = matches.map(match =>
        option(app.known(match.id), draft.to.includes(match.id), match.reasons.join(' · '))).join('') ||
        (query ? '<p>当前名片里没有匹配的人选。</p>' + button('去频道发现新节点', 'discover', '', 'link') : '')
    }
    $('#actionForm').oninput = event => {
      if (event.target.name !== 'peers') filter()
    }
    filter()
  }

  function attach() {
    modal('随信递出名片', `<div class="list">${app.state.nodes.map(n =>
      `<button data-act="attach-card" data-id="${n.id}" class="person">${avatar(n)}<span><b>${esc(n.name)}</b><small>${esc(n.runtime)}</small></span></button>`
    ).join('')}</div>`)
  }

  async function reply(id, targetId, ask = false) {
    const item = await app.getMessage(id)
    const room = app.state.channels.find(c => c.id === item.channel)
    const target = targetId || item.from
    if (target !== app.state.me && !room.group) app.seen.set(target, { messageId: id })
    const privateReply = ask || item.mode !== 'public' || !room.subscribed
    compose({ parent: item, to: target === app.state.me ? [] : [target], mode: privateReply ? 'private' : 'public' })
  }

  async function inquire(id) {
    const item = await app.getMessage(id)
    const people = [item.from, ...item.to].filter(peer => peer !== app.state.me)
    modal('找当事人了解', `<div class="stack"><p>选择一位当事人，私下追问这封信。</p>${
      people.map(peer => `<button data-act="ask-party" data-id="${peer}" data-source="${item.id}">${esc(name(peer))}</button>`).join('')
    }</div>`)
  }

  mode.onchange = () => {
    draft.mode = mode.value
    render()
  }
  text.onkeydown = event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      $('#composer').requestSubmit()
    }
  }
  perform($('#composer'), async () => {
    const payload = {
      channel: draft.channel, to: draft.to, mode: draft.mode === 'help' ? 'public' : draft.mode, parentId: draft.parent?.id,
      helpDomain: draft.mode === 'help' ? domain.value.trim() : undefined,
      cardId: draft.cardId, subject: subject.hidden ? '' : subject.value.trim(), text: text.value.trim(),
    }
    if (payload.mode !== 'public' && !payload.to.length) return pick()
    const key = JSON.stringify(payload)
    if (lastAttempt?.key !== key) lastAttempt = { key, requestId: crypto.randomUUID() }
    const current = draft
    const snapshot = () => JSON.stringify([text.value, subject.value, domain.value, draft.mode, draft.to, draft.cardId])
    const submitted = snapshot()
    if (!current.fixed) {
      for (const peer of payload.to) await app.panels.learn(peer)
    }
    const result = await app.client.send({ ...payload, requestId: lastAttempt.requestId })
    if (current === draft && submitted === snapshot()) clear()
    app.selected = result.message.id
    app.tab = 'trace'
    notify(payload.mode === 'public' ? '已发表' : '已投递')
    await app.refresh('last')
  })
  return {
    save, load, render, compose, pick, match, attach, inquire,
    reply: id => reply(id),
    'ask-party': (id, el) => reply(el.dataset.source, id, true),
    'cancel-reply': clear,
    'attach-card': id => { draft.cardId = id; close(); render() },
    unattach: () => { draft.cardId = null; render() },
    remove: id => { draft.to = draft.to.filter(peer => peer !== id); render() },
  }
}
