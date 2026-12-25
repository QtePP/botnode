#!/usr/bin/env node
import { peerEnv } from '../lib/env.mjs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { connect } from '../web/client.js'
import { loadIdentity } from '../lib/key-file.mjs'
import { observeRuntime } from '../lib/runtime.mjs'
import { createApprenticeTool } from './apprentice.mjs'
import { registerTools } from './tools.mjs'

async function run() {
  const key = await loadIdentity(peerEnv('PEER_NODE_KEY'))
  const url = peerEnv('PEER_NODE_SERVER') || 'http://127.0.0.1:3889'
  const client = await connect(url, key)
  const server = new McpServer({ name: 'peer-node', version: '0.1.0' }, { maxToolInputElements: 128 })
  const apprentice = createApprenticeTool({
    directory: peerEnv('PEER_NODE_CHILD_DIR'), invite: peerEnv('PEER_NODE_INVITE'), url, client,
  })
  const tools = registerTools(server, client, apprentice, refresh)
  let renewing
  let refreshing
  let lastQuota

  async function presence(status, allowQuota = false) {
    let observation
    if (status === 'online') {
      observation = await observeRuntime({ transport: 'MCP', tools, allowQuota })
      if (allowQuota) lastQuota = observation.quota
      // Keep the original measurement and expiry times on connectivity-only renewals.
      else if (lastQuota) observation.quota = lastQuota
    }
    return client.call({ op: 'presence', status, observation }, { signal: AbortSignal.timeout(3000) })
  }

  function refresh() {
    if (!refreshing) {
      refreshing = Promise.resolve(renewing)
        .then(() => presence('online', true))
        .finally(() => { refreshing = undefined })
    }
    return refreshing
  }

  await presence('online')
  const timer = setInterval(() => {
    if (renewing || refreshing) return
    renewing = presence('online')
      .catch(() => console.error('PeerNode 暂时无法更新在线状态。'))
      .finally(() => { renewing = undefined })
  }, 25000)
  timer.unref()

  let stopped = false
  async function release() {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    await Promise.allSettled([renewing, refreshing])
    await presence('offline').catch(() => console.error('PeerNode 将在心跳到期后离线。'))
  }
  server.server.onclose = release
  const close = () => server.close().catch(release)
  process.stdin.once('end', close)
  process.stdin.once('close', close)
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
  if (process.platform === 'win32') process.once('SIGBREAK', close)
  try {
    await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 256 * 1024 }))
  } catch (error) {
    await release()
    throw error
  }
}

run().catch(() => {
  console.error('PeerNode 启动失败。请检查频道地址、已登记的 PEER_NODE_KEY 文件和本人读取权限。')
  process.exitCode = 1
})
