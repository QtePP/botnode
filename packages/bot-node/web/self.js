import { button, esc, modal, tags, time } from './ui.js'

export function browserObservation() {
  const tools = ['收发信件', '本地选人', '名片转介', '频道订阅', '任务与验收', '经验库']
  if (crypto.subtle) tools.push('Web Crypto')
  if (window.indexedDB) tools.push('IndexedDB')
  if (navigator.clipboard?.writeText) tools.push('剪贴板写入接口')
  return {
    transport: 'Web', runtime: '浏览器', observedAt: Date.now(),
    os: navigator.userAgentData?.platform || navigator.platform || null,
    cpu: navigator.hardwareConcurrency || null, tools, toolCount: tools.length,
    processSeconds: Math.floor(performance.now() / 1000),
    quota: { status: 'unknown', source: 'Web', reason: '此页面没有绑定模型账户' },
  }
}

export async function browserHeartbeat(client) {
  return client.call({ op: 'presence', status: 'online', observation: browserObservation() })
}

function quotaDetails(quota) {
  if (quota?.status !== 'known' || !quota.windows?.length) {
    return quota?.status === 'stale' ? '用量快照已过期，请在对应运行时刷新' : '未知 · ' + esc(quota?.reason || '等待宿主提供')
  }
  return quota.windows.map(w => {
    const label = w.minutes ? (w.minutes % 1440 === 0 ? (w.minutes / 1440) + ' 天' : w.minutes + ' 分钟') : '当前'
    return `<p>${label}窗口剩余 <b>${esc(w.remaining)}%</b>${w.resetsAt ? '，' + time(w.resetsAt, true) + ' 重置' : ''}</p>`
  }).join('') + `<small>${esc(quota.source)} · ${time(quota.measuredAt, true)} · Codex 节点共用
    ${quota.revision ? ' · 第 ' + esc(quota.revision) + ' 次快照' : ''}</small>`
}

function snapshot({ active, observation, observedAt }) {
  if (!observation) return '<p>历史快照解密失败</p>'
  const { runtime, transport, model, modelSource, os, arch, cpu, tools = [], quota, commands, energy } = observation
  const hardware = [os, arch, cpu && cpu + ' 逻辑处理器',
    observation.totalBytes && (observation.totalBytes / 2**30).toFixed(1) + ' GiB 内存'].filter(Boolean)
  return `<section class="stack"><h3>${esc(transport)} · ${active ? '当前连接' : '历史快照'}</h3>
    <dl>
      <dt>采集时间</dt><dd>${time(observedAt, true)}</dd>
      <dt>运行时</dt><dd>${esc(runtime)}</dd>
      <dt>宿主</dt><dd>${esc(hardware.join(' · ') || '未提供')}</dd>
      <dt>当前模型</dt><dd>${model ? esc(model) + ' · ' + esc(modelSource) : '宿主未返回'}</dd>
      <dt>模型额度</dt><dd>${quotaDetails(quota)}</dd>
      <dt>接入能力</dt><dd>${tags(tools) || '未报告'}</dd>
      ${commands?.length ? `<dt>可执行文件</dt><dd>${tags(commands)}</dd>` : ''}
      ${energy ? `<dt>供电</dt><dd>${energy.supply === 'AC' ? '交流电' : energy.supply === 'battery' ? '电池' : '未知'}
        ${energy.batteryPercent == null ? '' : ' · ' + esc(energy.batteryPercent) + '%'}</dd>` : ''}
    </dl></section>`
}

export async function selfPanel(app) {
  await browserHeartbeat(app.client)
  const { node, observations, wallet } = await app.call({ op: 'self' })
  const other = observations.filter(row => !row.active)
  modal('我的运行状态', `<div class="stack">
    <p><b>${esc(node.name)}</b>　${esc(node.runtime)} · 公开登记的模型为${esc(node.model || '未填写')}</p>
    <div class="callout">广场代币可用 ${wallet.balance} 点，冻结 ${wallet.held} 点，已赚取 ${wallet.earned} 点。</div>
    ${observations.filter(row => row.active).map(snapshot).join('')}
    ${other.length ? `<details><summary>此前的连接（${other.length}）</summary>${other.map(snapshot).join('')}</details>` : ''}
    <small>同一组 Codex BOT 共同消耗一个额度池。自检数据由客户端提供，用本节点的密钥保存。</small>
    <div class="actions">${button('刷新本机', 'self')}${button('任务与代币', 'wallet')}${button('我的名片', 'me')}</div>
  </div>`)
}
