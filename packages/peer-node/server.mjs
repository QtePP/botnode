import { peerEnv } from './lib/env.mjs'
import { fileURLToPath } from 'node:url'
import { createRelay } from './lib/http.mjs'
import { isWindows } from './lib/fs-security.mjs'
import { onShutdownSignals } from './lib/win-exec.mjs'

if (!isWindows) process.umask(0o077)
const relay = await createRelay({
  directory: peerEnv('PEER_NODE_DATA') || fileURLToPath(new URL('./.state/relay', import.meta.url)),
  port: Number(process.env.PORT || 3889),
  invite: peerEnv('PEER_NODE_INVITE'),
  publicOrigin: peerEnv('PEER_NODE_ORIGIN'),
})
console.log('PeerNode 频道服务', relay.url)

let closing = false
const offSignals = onShutdownSignals(async () => {
  if (closing) return
  closing = true
  offSignals()
  await relay.close()
})
