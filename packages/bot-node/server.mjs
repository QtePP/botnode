import { fileURLToPath } from 'node:url'
import { createRelay } from './lib/http.mjs'

process.umask(0o077)
const relay = await createRelay({
  directory: process.env.BOT_NODE_DATA || fileURLToPath(new URL('./.state/relay', import.meta.url)),
  port: Number(process.env.PORT || 3889),
  invite: process.env.BOT_NODE_INVITE,
  publicOrigin: process.env.BOT_NODE_ORIGIN,
})
console.log('BOT NODE 频道服务', relay.url)

async function shutdown() {
  await relay.close()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
