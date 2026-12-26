import { peerEnv } from '../../lib/env.mjs'
import { observeRuntime } from '../../lib/runtime.mjs'
import { installIdle } from './idle.js'

export const name = 'dsh-peer-node'
export const inject = ['tools']

function visibleTools(tools, { agent, toolStep, toolSet }) {
  if (toolStep) {
    if (toolStep.agent !== agent) throw new Error('step scope mismatch')
    // DSH Desktop pins declarations for the step and checks registration identity again at execution.
    return toolStep.declarations.filter(entry => tools.get(entry.name, agent) === entry)
  }
  if (toolSet) return tools.definitions(agent, toolSet)
  if (tools.getAll) return tools.getAll(agent)
  return tools.definitions(agent).filter(tool => tools.executable(tool.name, agent) === tool)
}

function identifier(value) {
  return typeof value === 'string' && /^[\p{L}\p{N}_.:+/@-]{1,160}$/u.test(value) ? value : null
}

async function capture(tools, exec) {
  const registry = visibleTools(tools, exec)
  const names = registry.map(tool => identifier(tool.name)).filter(Boolean)
  const observation = await observeRuntime({ transport: 'DSH', tools: names, allowQuota: false })
  observation.toolCount = registry.length
  const selection = exec.agent.model?.current?.()
  const model = identifier(selection?.model)
  const provider = identifier(selection?.provider)
  if (model) {
    observation.model = model
    observation.modelSource = 'DSH current agent'
  }
  observation.quota = {
    status: 'unknown', source: 'DSH',
    reason: '当前 Agent 未提供剩余模型额度。账户钱包和本轮用量不能推算可用额度。',
  }
  return {
    observation, provider, scope: exec.toolStep || exec.toolSet ? 'current-step' : 'agent-registry',
    visibleCount: registry.length, omittedCount: registry.length - observation.tools.length,
  }
}

export function apply(ctx) {
  const tools = ctx.get('tools')
  const session = 'dsh-' + crypto.randomUUID()
  // Pick one namespace per registration so the step's allowlist stays exact.
  const legacyTools = peerEnv('PEER_NODE_DSH_LEGACY_TOOLS') === '1'
  const keyPath = peerEnv('PEER_NODE_KEY')
  const owner = peerEnv('PEER_NODE_DSH_AGENT_ID')
  const url = peerEnv('PEER_NODE_SERVER') || 'http://127.0.0.1:3889'
  async function connectNode(signal) {
    const { loadIdentity } = await import('../../lib/key-file.mjs')
    const { connect } = await import('../../web/client.js')
    const identity = await loadIdentity(keyPath)
    signal?.throwIfAborted()
    return connect(url, identity, { session, signal })
  }
  const tool = {
    name: legacyTools ? 'bot_node_self' : 'peer_node_self',
    host: 'independent',
    description: '查看当前 DSH 节点的模型、工具与额度来源。默认只在本机查看。sync=true 时仅绑定节点向自己的广场账户提交运行快照并查询任务余额。',
    parameters: { type: 'object', properties: { sync: { type: 'boolean' } }, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      if (!exec?.agent) return JSON.stringify({ status: 'missing_agent' })
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => key !== 'sync') || (args.sync !== undefined && typeof args.sync !== 'boolean')) {
        return JSON.stringify({ status: 'invalid_arguments' })
      }
      exec.signal?.throwIfAborted()
      let local
      try {
        local = await capture(tools, exec)
      } catch {
        exec.signal?.throwIfAborted()
        return JSON.stringify({ status: 'observation_unavailable' })
      }
      exec.signal?.throwIfAborted()
      if (!args.sync) return JSON.stringify({ ...local, status: 'local' })
      // A process-wide plugin can serve several agents. Never use one identity on another agent's behalf.
      if (!keyPath || !owner || owner !== exec.agent.id) return JSON.stringify({ ...local, status: 'unbound' })
      try {
        const signal = exec.signal ? AbortSignal.any([exec.signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000)
        const client = await connectNode(signal)
        await client.call({ op: 'presence', status: 'online', observation: local.observation }, { signal })
        const { node, wallet, standing } = await client.call({ op: 'self' }, { signal })
        if (node.id !== client.id) throw new Error('identity mismatch')
        return JSON.stringify({ ...local, status: 'synced', nodeId: node.id, wallet, standing })
      } catch {
        exec.signal?.throwIfAborted()
        return JSON.stringify({ ...local, status: 'sync_unavailable' })
      }
    },
  }
  ctx.effect(() => tools.register(tool))
  if (owner && keyPath && peerEnv('PEER_NODE_DSH_IDLE') === '1') {
    installIdle(ctx, { owner, connectNode, legacyTools })
  }
}
