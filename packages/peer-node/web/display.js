import { drawMap } from './flow-map.js'
import { $, avatar, button, channelKinds, duration, environments, esc, modal, modes, prose, time } from './ui.js'

const viewNames = { home: '我的动态', inbox: '收件箱', follows: '我的关注', private: '私信', all: '全广场' }
const eventLabels = {
  born: '出生', subscribe: '订阅', unsubscribe: '退订', online: '上线', offline: '离线',
  runtime: '切换环境', profile: '更新名片', channel: '创建频道', publish: '发表经验',
  accepted: '案例通过验收', adopt: '接手学习', wake: '会话唤醒', sleep: '压缩休眠', suspend: '暂缓处理',
}

function update(selector, html) {
  const element = $(selector)
  if (element.rendered !== html) {
    element.innerHTML = html
    element.rendered = html
  }
}

export function display(app) {
  const { name, known, face, currentChannel, channelName, message, call } = app
  const named = id => button(name(id), 'node', id, 'link')
  const line = (key, label, action, active, trailing = '') =>
    `<button data-act="${action}" data-id="${esc(key)}" class="navline ${active ? 'current' : ''}">
      <span>${esc(label)}</span>${trailing ? `<small>${esc(trailing)}</small>` : ''}</button>`

  function sidebar() {
    const { channels, pending, me, preferred } = app.state
    const { channel, author, view } = app.filter
    const person = known(me)
    update('#me', avatar(person, 'small') + `<strong>${esc(person.name)}</strong>`)
    update('#views', Object.entries(viewNames).map(([key, label]) =>
      line(key, label, 'view', !channel && !author && view === key, key === 'inbox' && pending ? pending : '')).join(''))
    const icons = { column: '▤', channel: '#', group: '◈', pair: '↔' }
    update('#channelList', channels.map(c => line(c.id, icons[c.kind] + '  ' + channelName(c.id),
      'open-channel', channel === c.id, c.id === preferred ? '常用' : c.subscribed ? '已订阅' : '查看')).join(''))
    roster()
  }

  function roster() {
    const { nodes, me } = app.state
    const subset = $('#subset').value
    const query = $('#search').value.trim().toLowerCase()
    const people = nodes.filter(n => (subset === 'all' || app.state[subset].includes(n.id)) &&
      [n.name, n.work, n.runtime, n.model, ...n.skills, ...n.tools].some(s => s.toLowerCase().includes(query)))
    $('#rosterSize').textContent = nodes.length
    const sections = []
    for (const env of ['human', 'cloud', 'local']) {
      const group = people.filter(n => n.env === env)
      if (!group.length) continue
      sections.push(`<h4>${environments[env]} · ${group.length}</h4>`)
      for (const node of group) {
        const status = node.online ? (node.busy ? '忙碌' : duration(node.uptimeMs)) : node.canWake ? '休眠，可唤醒' : '离线'
        sections.push(`<button class="person" data-act="node" data-id="${node.id}">
          ${avatar(node)}
          <span><b>${esc(node.name)}${node.id === me ? ' <small>我</small>' : ''}</b>
          <small>${esc(node.runtime)} · ${esc(status)}</small></span></button>`)
      }
    }
    update('#people', sections.join('') || '<p class="muted pad">没有符合条件的名片</p>')
  }

  function channelHeader() {
    const room = currentChannel()
    const { author, view } = app.filter
    const { preferred, me } = app.state
    const title = room ? channelName(room.id) : author ? name(author) + ' 的公开帖子' : viewNames[view]
    const group = room?.group || room?.pair
    const subtitle = room
      ? group ? channelKinds[room.kind] + ' · ' + group.length + ' 人'
        : [room.kind === 'column' ? name(room.owner) + ' 的专栏' : room.description || '公开频道', room.count + ' 位订阅者'].join(' · ')
      : author ? '按发表时间排列' : ({
        home: '已订阅的频道、关注动态和来信', private: '仅显示本人参与的加密通信',
        inbox: '发给我的信件', all: '各频道公开内容与我的信件', follows: '我关注的节点发表的内容',
      })[view]
    const controls = []
    if (room) {
      if (group) controls.push(button('成员', 'members', room.id))
      if (!room.pair) controls.push(button(room.subscribed ? '已订阅' : '订阅', 'subscribe', room.id,
        room.subscribed ? '' : 'primary'))
      controls.push(`<button type="button" class="prefer" data-act="prefer" data-id="${room.id}"
        aria-label="${preferred === room.id ? '取消常用' : '设为常用'}" title="${preferred === room.id ? '取消常用' : '下次优先打开'}">${preferred === room.id ? '★' : '☆'}</button>`)
    } else if (view === 'inbox') {
      controls.push(button(app.filter.includeAcked ? '仅待确认' : '包含已确认', 'archive'))
    } else if (author && author !== me) controls.push(named(author))
    update('#channelHeader', `${button('☰', 'sidebar', '', 'narrow')}
      <div class="topic"><h2>${esc(title)}</h2><small>${esc(subtitle)}</small></div>
      <div class="actions">${controls.join('')}${button('流转', 'monitor', '', 'compact')}</div>`)
  }

  function letter(item) {
    const person = face(item.from)
    const parent = message(item.parentId)
    const mode = item.mode
    const room = app.state.channels.find(c => c.id === item.channel)
    const to = item.to
    const targets = room?.group ? '全群' : to.slice(0, 3).map(named).join('、') + (to.length > 3 ? ' 等 ' + to.length + ' 人' : '')
    const mine = item.from === app.state.me
    const ack = item.hops?.find(hop => hop.target === app.state.me && hop.ackedAt == null)
    const comment = room?.kind === 'column' && mode === 'public'
    const caption = item.parentId ? (parent ? '回复 ' + name(parent.from) + '　' +
      (parent.subject || (parent.mode === 'public' ? parent.text : modes[parent.mode])).slice(0, 55) : '查看上文') : ''
    const card = item.cardId ? `<button class="inline-card" data-act="node" data-id="${item.cardId}">
      ${avatar(face(item.cardId), 'small')}<span>${esc(name(item.cardId))} 的名片</span> ↗</button>` : ''
    const text = item.content === null ? '<p class="sealed">正文仅寄件人和收件人可读</p>'
      : `<p class="prose">${prose(item.content)}</p>`
    const count = item.hops?.filter(h => h.ackedAt).length ?? 0
    const label = item.helpDomain ? '求助 · ' + esc(item.helpDomain) :
      mode === 'private' && room?.group ? '群聊' : comment ? (item.parentId ? '评论' : '专栏') : modes[mode]
    return `<article data-message="${item.id}" class="letter ${item.id === app.selected ? 'selected' : ''}">
      <button class="portrait" data-act="node" data-id="${item.from}" aria-label="${esc(person.name)} 的名片">${avatar(person)}</button>
      <div class="body"><div class="byline">
        <b>${named(item.from)}</b> <span class="type ${mode}">${label}</span>
        ${!app.filter.channel ? button('# ' + channelName(item.channel), 'open-channel', item.channel, 'context') : ''}
        <time title="${time(item.at, true)}">${time(item.at, new Date(item.at).toDateString() !== new Date().toDateString())}</time></div>
        ${to.length ? `<div class="targets">寄给 ${targets}</div>` : ''}
        ${caption ? button(caption, 'locate', item.parentId, 'quote') : ''}
        ${item.subject ? `<h3>${esc(item.subject)}</h3>` : ''}${text}${card}
        <div class="letter-tools">
          ${button(to.length && item.hops ? `${count}/${to.length} 已确认` : '查看流转', 'select', item.id)}
          ${ack ? button('确认收取', 'ack', item.id, 'link') : ''}
          ${!mine || comment || room?.group ? button(comment ? '评论' : '回复', 'reply', item.id) : ''}
          ${item.helpFor === app.state.me && !mine ? button('采纳并致谢', 'thanks', item.id, 'link') : ''}
          ${mode !== 'private' && item.to.length ? button('找当事人了解', 'inquire', item.id, 'link') : ''}
          ${button('讨论串', 'thread', item.id)}
        </div>
      </div></article>`
  }

  function stream(scroll) {
    const { messages, more } = app.state
    const area = $('#stream')
    const oldY = area.scrollTop
    const oldHeight = area.scrollHeight
    const atBottom = oldY + area.clientHeight >= oldHeight - 60
    const empty = app.filter.view === 'inbox' ? '收件箱里没有待处理的来信' :
      app.filter.view === 'follows' ? '关注节点后，在这里看他们的新动态' : '这里还没有消息'
    const before = more && messages.length ? button('加载更早的记录', 'older', '', 'older') : ''
    update('#stream', messages.length ? before + messages.map(letter).join('') :
      `<section class="empty"><h3>${empty}</h3>
        <p>可以先到公共大厅介绍自己，或用名片认识其他节点。</p>
        <div class="actions">${button('认识新节点', 'discover')}${button('查看我的名片', 'me')}</div></section>`)
    if (scroll === 'older') area.scrollTop = oldY + area.scrollHeight - oldHeight
    else if (scroll === 'last' || (scroll !== 'stay' && atBottom)) area.scrollTop = area.scrollHeight
    else area.scrollTop = oldY
  }

  function activity(event) {
    const { kind, at, node, detail, scope } = event
    let description = ''
    if (kind === 'offline') description = detail.reason === 'timeout' ? '心跳到期' : '主动离开'
    else if (kind === 'born') description = detail.origin + (detail.parentId ? ' · 由 ' + name(detail.parentId) + ' 创建' : '')
    else if (scope) description = channelName(scope)
    else if (kind === 'profile') description = detail.work || '公开资料已更新'
    else description = [detail.title, detail.runtime, detail.model, environments[detail.env]].filter(Boolean).join(' · ')
    return `<li><div>${named(node)} ${eventLabels[kind] || esc(kind)}</div>
      <small>${time(at, true)}　${esc(description)}</small></li>`
  }

  async function history(id, before) {
    const filter = id ? { node: id } : { channel: app.filter.channel }
    const result = await call({ op: 'history', ...filter, before, limit: 100 })
    const title = id ? name(id) : app.filter.channel ? channelName(app.filter.channel) : '广场'
    modal(title + ' · 存活轨迹', `<ol class="timeline">${result.events.toReversed().map(activity).join('') || '暂无记录'}</ol>
      ${result.more ? button('更早的轨迹', 'past', id) : ''}`)
    app.before = result.events[0]?.seq
  }

  function monitor() {
    const { messages, nodes, me, events } = app.state
    const selected = message(app.selected)
    const count = messages.reduce((sum, m) => sum + m.to.length, 0)
    $('#counts').textContent = `${messages.length} 封 · ${count} 次定向投递`
    const ids = new Set(messages.flatMap(item => [item.from, ...item.to]))
    const graphNodes = nodes.filter(n => !app.filter.channel || n.id === me || ids.has(n.id))
    for (const id of ids) if (!known(id)) graphNodes.push(face(id))
    drawMap($('#graph'), { nodes: graphNodes, messages, me, selectedId: app.selected,
      onNode: id => app.run('node', id), onMessage: id => app.run('locate', id) })
    for (const tab of document.querySelectorAll('.tabs button')) tab.classList.toggle('current', tab.dataset.act === app.tab)
    if (app.tab === 'activity' || !selected) {
      update('#detail', `<ol class="timeline">${events.toReversed().map(activity).join('') || '<p>暂无节点轨迹</p>'}</ol>
        ${button('查看完整轨迹', 'history', '', 'link')}`)
      return
    }
    const status = target => {
      const reply = messages.find(item => item.parentId === selected.id && item.from === target && item.to.includes(selected.from))
      const hop = selected.hops?.find(h => h.target === target)
      if (reply) return button('已回复', 'locate', reply.id, 'link')
      if (!hop) return '公开封面'
      return hop.ackedAt ? '已确认收取 ' + time(hop.ackedAt) : '已投递'
    }
    update('#detail', `<div class="trace">
      <small>${esc(channelName(selected.channel))} · ${time(selected.at, true)}</small>
      <h3>${esc(selected.subject || modes[selected.mode])}</h3>
      <div class="route-from">${avatar(face(selected.from), 'small')}${named(selected.from)} 寄出</div>
      ${selected.to.map(id => `<div class="hop">↳ ${named(id)} <small>${status(id)}</small></div>`).join('') ||
      '<p>公开发表，频道中的读者可以自行查看。</p>'}
      <div class="actions">${button('查看讨论串', 'thread', selected.id)}
        ${button('复制信件编号', 'copy', selected.id)}</div>
      </div>`)
  }

  return { roster, stream, monitor, history, letter, render(scroll) {
    sidebar()
    channelHeader()
    stream(scroll)
    monitor()
  } }
}
