import { createRelay } from '../lib/http.mjs'

const directory = process.env.SWARM_RELAY_DIR || ':memory:'
const relay = await createRelay({ directory, port: 0 })

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  try {
    await relay.close()
  } finally {
    process.exit(0)
  }
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'stats') {
    process.send?.({
      type: 'stats',
      id: msg.id,
      pid: process.pid,
      memory: process.memoryUsage(),
      cpu: process.cpuUsage(),
    })
  } else if (msg.type === 'stop') {
    shutdown()
  }
})

const ready = { type: 'ready', url: relay.url, pid: process.pid, directory }
if (process.send) {
  process.send(ready)
} else {
  console.log(JSON.stringify(ready))
}
