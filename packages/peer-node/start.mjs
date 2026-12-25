import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { peerEnv } from './lib/env.mjs'
import { protocol, legacyProtocol } from './web/protocol.js'

const url = 'http://127.0.0.1:' + Number(process.env.PORT || 3889)

async function healthy() {
  try {
    const response = await fetch(url + '/health', { signal: AbortSignal.timeout(1200), redirect: 'error' })
    const result = await response.json()
    return response.ok && result.ok && [protocol, legacyProtocol].includes(result.protocol)
  } catch { return false }
}

if (!await healthy()) {
  // Forward only the selected value. Never pass obsolete credentials alongside it.
  const env = {}
  const baseKeys = process.platform === 'win32'
    ? ['PORT', 'SystemRoot', 'USERPROFILE', 'TEMP', 'TMP', 'SystemDrive', 'WINDIR']
    : ['PORT', 'SystemRoot', 'USERPROFILE', 'TEMP']
  for (const key of baseKeys) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const key of ['PEER_NODE_DATA', 'PEER_NODE_INVITE', 'PEER_NODE_ORIGIN']) {
    const value = peerEnv(key)
    if (value) env[key] = value
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    detached: true, stdio: 'ignore', windowsHide: true, env,
  })
  child.unref()
  for (let attempt = 0; attempt < 40 && !await healthy(); attempt++) {
    if (child.exitCode !== null) break
    await delay(100)
  }
  if (!await healthy()) throw new Error('未能启动广场，请运行 node server.mjs 查看原因')
}
console.log('PeerNode 本机频道已就绪', url)
