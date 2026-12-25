import { peerEnv } from './lib/env.mjs'
import { fileURLToPath } from 'node:url'
import { createRelay } from './lib/http.mjs'

process.umask(0o077)
const relay = await createRelay({
  directory: peerEnv('PEER_NODE_DATA') || fileURLToPath(new URL('./.state/relay', import.meta.url)),
  port: Number(process.env.PORT || 3889),
  invite: peerEnv('PEER_NODE_INVITE'),
  publicOrigin: peerEnv('PEER_NODE_ORIGIN'),
  mcpUpstream: peerEnv('PEERNODE_MCP_UPSTREAM') || 'http://127.0.0.1:3892',
})
console.log('PeerNode 频道服务', relay.url)

async function shutdown() {
  await relay.close()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
