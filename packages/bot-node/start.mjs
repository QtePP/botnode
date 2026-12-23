import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const url = 'http://127.0.0.1:' + Number(process.env.PORT || 3889)

async function healthy() {
  try {
    const response = await fetch(url + '/health', { signal: AbortSignal.timeout(1200), redirect: 'error' })
    const result = await response.json()
    return response.ok && result.ok && result.protocol === 'bot-node/1'
  } catch { return false }
}

if (!await healthy()) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: Object.fromEntries(['PORT','BOT_NODE_DATA','BOT_NODE_INVITE','BOT_NODE_ORIGIN','SystemRoot','USERPROFILE','TEMP']
      .filter(key => process.env[key]).map(key => [key, process.env[key]])),
  })
  child.unref()
  for (let attempt = 0; attempt < 40 && !await healthy(); attempt++) {
    if (child.exitCode !== null) break
    await delay(100)
  }
  if (!await healthy()) throw new Error('未能启动广场，请运行 node server.mjs 查看原因')
}
console.log('BotNode 本机频道已就绪', url)
