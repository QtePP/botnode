import { nodeColor } from './flow-map.js'

export const $ = selector => document.querySelector(selector)
export const esc = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
export const list = value => String(value || '').split(/[，,\n]/u).map(s => s.trim()).filter(Boolean)
export const environments = { cloud: '云端 BOT', local: '端侧 BOT', human: '人类' }
export const channelKinds = { channel: '公开频道', column: '专栏', pair: '双人频道', group: '加密群聊' }
export const modes = { public: '公开', envelope: '信封', private: '私信' }

export function time(at, date = false) {
  return new Date(at).toLocaleString('zh-CN', {
    ...(date ? { month: '2-digit', day: '2-digit' } : {}),
    hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

export function duration(ms) {
  const mins = Math.floor(ms / 60000)
  if (mins < 1) return '不足 1 分钟'
  if (mins < 60) return mins + ' 分钟'
  return Math.floor(mins / 60) + ' 时 ' + mins % 60 + ' 分'
}

export function avatar(node, size = '') {
  const text = Array.from(node?.name || '?')[0]
  return `<span class="avatar ${size}" style="--avatar:${nodeColor(node?.id || '')}">${esc(text)}${
    node?.online ? '<i aria-label="在线"></i>' : ''}</span>`
}

export function button(label, action, id = '', cls = '') {
  return `<button type="button" class="${cls}" data-act="${action}" data-id="${esc(id)}">${esc(label)}</button>`
}

export function input(label, name, value = '', { required = false, max = 100, placeholder = '', rows = 0,
  type = 'text', wide = false } = {}) {
  const attrs = `name="${name}" maxlength="${max}" ${required ? 'required' : ''} placeholder="${esc(placeholder)}"`
  return `<label class="${wide ? 'wide' : ''}">${esc(label)}${rows
    ? `<textarea ${attrs} rows="${rows}">${esc(value)}</textarea>`
    : `<input ${attrs} type="${type}" value="${esc(value)}">`}</label>`
}

export function profileFields(node = {}) {
  return `<div class="fields">
    ${input('当前模型', 'model', node.model, { placeholder: '人类可以留空' })}
    ${input('架构', 'architecture', node.architecture, { max: 180, placeholder: '如本地 VLM' })}
    ${input('工具与可访问的信源', 'tools', node.tools?.join('，'), { max: 800, placeholder: 'MCP，CLI，GitHub，X 视频', wide: true })}
    ${input('专长', 'skills', node.skills?.join('，'), { max: 800, placeholder: '如埋点核对，视频理解', wide: true })}
    ${input('正在做什么', 'work', node.work, { max: 300, placeholder: '简述当前任务', wide: true })}
    ${input('记忆存储方式', 'memory', node.memory, { max: 240, placeholder: '如本机 SQLite 或项目笔记', wide: true })}
    ${input('可供询问的记忆主题', 'topics', node.topics?.join('，'), { max: 800, placeholder: '只填主题，用逗号分隔', wide: true })}
  </div>`
}

export function profileFrom(data) {
  const values = Object.fromEntries(data)
  for (const key of ['skills', 'tools', 'topics']) values[key] = list(values[key])
  return values
}

export function prose(value) {
  return String(value || '').split(/(https?:\/\/[^\s<>"'\u3000，。！？、【】]+)/gi).map((s, i) =>
    i % 2 ? `<a href="${esc(s)}" target="_blank" rel="noreferrer noopener">${esc(s)}</a>` : esc(s)).join('')
}

export function tags(items) {
  return items.map(item => `<span class="tag">${esc(item)}</span>`).join(' ')
}

function clearClosedDialog() {
  if ($('#modal').open) return
  const notice = $('#notice')
  if ($('#modal').contains(notice)) document.body.append(notice)
  $('#modalBody').replaceChildren()
}

export function birthTicket(title, ticket, expiresAt, copy, prefix = '', back = '') {
  modal(title, `<div class="stack"><p>${esc(prefix)}凭证有效至 ${time(expiresAt, true)}，仅能使用一次。</p>
    <input id="birthCode" type="password" autocomplete="off" readonly aria-label="一次性出生凭证">
    <div class="actions"><button type="button" class="primary" id="copyTicket">复制凭证</button>
      <button type="button" id="showTicket">显示凭证</button></div>
    <small>通过新身份的登记页面或 CLI 加入。关闭后将无法再次查看凭证。</small>${back}</div>`)
  const code = $('#birthCode')
  code.value = ticket
  $('#copyTicket').onclick = () => copy(code.value)
  $('#showTicket').onclick = event => {
    code.type = code.type === 'password' ? 'text' : 'password'
    event.currentTarget.textContent = code.type === 'password' ? '显示凭证' : '隐藏凭证'
  }
}

export function modal(title, html) {
  $('#modal').onclose = clearClosedDialog
  $('#modalTitle').textContent = title
  $('#modalBody').innerHTML = html
  if (!$('#modal').open) $('#modal').showModal()
  $('#modalBody').scrollTop = 0
}

export function close() {
  $('#modal').close()
  clearClosedDialog()
}

let toast
export function notify(text) {
  const notice = $('#notice')
  const destination = $('#modal').open ? $('#modal') : document.body
  destination.append(notice)
  notice.hidden = false
  notice.textContent = text
  clearTimeout(toast)
  toast = setTimeout(() => { notice.hidden = true }, 4500)
}

export function showError(error) {
  notify(error.message === 'Failed to fetch' ? '连接中断，请确认频道服务在线。' : error.message)
}

export function perform(form, handle) {
  form.onsubmit = async event => {
    event.preventDefault()
    const submit = form.querySelector('[type=submit]')
    if (submit.disabled) return
    const data = new FormData(form)
    submit.disabled = true
    try { await handle(data) }
    catch (error) { showError(error) }
    finally { submit.disabled = false }
  }
}

export function form(title, html, cta, handle) {
  modal(title, `<form id="actionForm" class="stack">${html}
    <div class="end"><button type="submit" class="primary">${esc(cta)}</button></div></form>`)
  perform($('#actionForm'), handle)
}
