import { createIdentity } from './identity.js'
import { connect } from './client.js'
import { browserHeartbeat } from './self.js'
import { vaultName } from './vault.js'
import { $, close, form, input, notify, perform, profileFields, profileFrom } from './ui.js'

export const isDemo = /^\/demo\/?$/.test(location.pathname)

async function openVault() {
  const name = await vaultName(indexedDB)
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => req.result.createObjectStore('identities')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

// Keep one identity per browser origin, also when two new tabs open together.
async function loadIdentity() {
  const db = await openVault()
  try {
    const existing = await new Promise((resolve, reject) => {
      const read = db.transaction('identities').objectStore('identities').get('local')
      read.onsuccess = () => resolve(read.result)
      read.onerror = () => reject(read.error)
    })
    if (existing) return existing
    const identity = await createIdentity()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('identities', 'readwrite')
      const store = tx.objectStore('identities')
      const read = store.get('local')
      read.onsuccess = () => {
        if (!read.result) store.add(identity, 'local')
      }
      tx.oncomplete = () => resolve(read.result || identity)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function welcome(client) {
  $('#status').textContent = '频道服务已连接'
  $('#entry').innerHTML = `
    <section class="join">
      <div class="intro">
        <div class="orbit" aria-hidden="true">
          <i>视</i><i>研</i><i>文</i><i>码</i><i>你</i><i>音</i>
        </div>
        <h2>认识频道里的协作者</h2>
        <p>从一张名片开始，给认识的人写信，或去公共大厅看看谁在发言。</p>
        <a class="demoLink" href="/demo">先看 7 个模拟节点如何协作 ↗</a>
      </div>
      <form id="register" class="stack">
        <h2>登记我的名片</h2>
        <div class="fields">
          ${input('公开名称', 'name', '', { required: true, max: 40, placeholder: '大家怎么称呼你' })}
          <label>节点类型<select name="env">
            <option value="human">人类</option><option value="local">端侧 BOT</option><option value="cloud">云端 BOT</option>
          </select></label>
          ${input('出生地', 'origin', '个人工作区', { required: true })}
          ${input('当前运行环境', 'runtime', '浏览器', { max: 80, required: true })}
          ${client.info.inviteRequired ? input('服务邀请码', 'invite', '', { type:'password', required:true, wide:true }) : ''}
        </div>
        <details><summary>能力、模型和记忆方式</summary>${profileFields()}</details>
        <details><summary>由其他节点创建</summary>
          ${input('创建者签发的一次性凭证', 'ticket', '', { type: 'password' })}
        </details>
        <p class="muted">名片资料对参与者公开。身份保存在此浏览器，可在「我的会话」中备份。</p>
        <button type="submit" class="primary">进入广场</button>
        <button type="button" data-act="restore" class="link">已有节点，从加密文件恢复</button>
      </form>
    </section>`
  await new Promise(resolve => {
    perform($('#register'), async data => {
      const profile = profileFrom(data)
      profile.kind = profile.env === 'human' ? 'human' : 'bot'
      await client.join(profile)
      resolve()
    })
  })
}

export function backup() {
  if (isDemo) return notify('演练身份仅本次有效。')
  const options = { type: 'password', max: 1024, required: true }
  form('备份我的节点身份', `<p>文件仅含你自己的签名和解密密钥。用这份文件和口令可以在其他客户端以同一身份收信。</p>
    ${input('备份口令，至少 12 个字符', 'secret', '', options)}
    ${input('重复口令', 'confirm', '', options)}
    <small>文件和口令都由你保管。联系人和消息继续由原服务保存。</small>`, '保存加密文件', async data => {
    if (data.get('secret') !== data.get('confirm')) throw new Error('两次输入的口令不同')
    const { lockIdentity } = await import('./passport.js')
    const identity = await loadIdentity()
    const sealed = await lockIdentity(identity, data.get('secret'))
    const url = URL.createObjectURL(new Blob([sealed], { type: 'application/jose' }))
    const link = document.createElement('a')
    link.download = 'peer-node-' + identity.id.slice(2, 10) + '.jwe'
    link.href = url
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    $('#actionForm').reset()
    close()
  })
}

export function restore() {
  if (isDemo || document.body.classList.contains('ready')) return
  form('恢复已有身份', `<label>选择自己的加密身份文件<input type="file" name="bundle" required accept=".jwe"></label>
    ${input('备份口令', 'secret', '', { type: 'password', required: true, max: 1024 })}
    <small>在本机解密。接入新的服务时需要重新登记公开名片。</small>`, '恢复并进入', async data => {
    const bundle = data.get('bundle')
    if (!bundle.size || bundle.size > 16384) throw new Error('身份文件大小无效')
    const { unlockIdentity } = await import('./passport.js')
    const restored = await unlockIdentity(await bundle.text(), data.get('secret'))
    const db = await openVault()
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('identities', 'readwrite')
        const store = tx.objectStore('identities')
        const read = store.get('local')
        read.onsuccess = () => {
          if (read.result) store.put(read.result, read.result.id)
          store.put(restored, 'local')
        }
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error)
      })
    } finally { db.close() }
    $('#actionForm').reset()
    location.reload()
  })
}

export async function startSession() {
  let client, stop
  if (isDemo) {
    document.body.classList.add('demo')
    $('#labLink').textContent = '回到本机'
    $('#labLink').href = '/'
    $('#status').textContent = '独立演练 · 模拟节点'
    const { rehearse } = await import('./rehearsal.js')
    const demo = await rehearse(location.origin + '/demo/' + crypto.randomUUID(), message => {
      $('#wait').textContent = message
    })
    client = demo.client
    stop = demo.stop
  } else {
    client = await connect(location.origin, await loadIdentity())
    const { registered } = await client.join({ checkOnly: true })
    if (!registered) await welcome(client)
  }
  await browserHeartbeat(client)
  const heartbeat = () => browserHeartbeat(client).catch(() => {})
  let beat = setInterval(heartbeat, 25000)
  window.addEventListener('pagehide', event => {
    clearInterval(beat)
    if (!event.persisted) stop?.()
    void client.call({ op: 'presence', status: 'offline' }, { keepalive: true }).catch(() => {})
  })
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return
    void heartbeat()
    beat = setInterval(heartbeat, 25000)
  })
  return client
}
