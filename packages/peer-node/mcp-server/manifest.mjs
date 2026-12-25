// Manifest + identity loading for the unified PeerNode reporting gateway.
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { loadIdentity } from '../lib/key-file.mjs'

const PEER_ID = /^n_[A-Za-z0-9_-]{20,}$/

function pick(obj, keys) {
  for (const k of keys) if (obj && obj[k] != null && obj[k] !== '') return obj[k]
  return undefined
}

export function normalizeManifest(raw) {
  let list
  if (Array.isArray(raw)) list = raw
  else if (Array.isArray(raw?.nodes)) list = raw.nodes
  else if (Array.isArray(raw?.identities)) list = raw.identities
  else if (Array.isArray(raw?.bots)) list = [...raw.bots, ...(Array.isArray(raw.humans) ? raw.humans : [])]
  else if (raw && typeof raw === 'object') {
    const container = raw.nodes && typeof raw.nodes === 'object' ? raw.nodes
      : raw.identities && typeof raw.identities === 'object' ? raw.identities : raw
    list = Object.entries(container).filter(([, v]) => v && typeof v === 'object').map(([k, v]) => ({ slug: k, ...v }))
  } else list = []
  return list.map((entry) => {
    const slug = String(pick(entry, ['slug', 'id', 'nodeId', 'key', 'name']) ?? '')
    const peerId = pick(entry, ['peerId', 'peer_id', 'nodePeerId']) ?? (PEER_ID.test(String(entry.id || '')) ? entry.id : undefined)
    const keyFile = pick(entry, ['keyFile', 'keyPath', 'key_file', 'identityFile', 'identity', 'file', 'path'])
    return {
      slug,
      peerId: peerId ? String(peerId) : null,
      name: pick(entry, ['name', 'displayName', 'label']) ?? slug,
      runtime: pick(entry, ['runtime']) ?? null,
      role: pick(entry, ['role', 'office']) ?? null,
      kind: pick(entry, ['kind', 'type']) ?? null,
      agentId: pick(entry, ['agentId', 'botId', 'grokBotId']) ?? null,
      wechatId: pick(entry, ['wechatId', 'wechat_id', 'wxId']) ?? null,
      humanSlug: pick(entry, ['humanSlug', 'owner', 'serves']) ?? null,
      plazaId: pick(entry, ['plazaId', 'plazaAgentId']) ?? null,
      keyFile: typeof keyFile === 'string' ? keyFile : null,
      raw: entry,
    }
  }).filter((n) => n.slug || n.peerId)
}

export async function loadManifest(file) {
  if (!file) return { file: null, dir: null, nodes: [], error: 'manifest not configured' }
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'))
    return { file, dir: dirname(file), nodes: normalizeManifest(raw), error: null }
  } catch (err) {
    return { file, dir: dirname(file), nodes: [], error: err.message }
  }
}

export function findNode(nodes, ref) {
  if (ref == null) return null
  const s = String(ref).trim().replace(/^[@＠]/, '')
  if (!s) return null
  const lower = s.toLowerCase()
  return nodes.find((n) => n.slug === s)
    || nodes.find((n) => n.peerId === s)
    || nodes.find((n) => n.agentId === s)
    || nodes.find((n) => n.plazaId === s)
    || nodes.find((n) => n.name === s)
    || nodes.find((n) => n.wechatId === s)
    || nodes.find((n) => n.slug.toLowerCase() === lower || String(n.name).toLowerCase() === lower)
    || null
}

export async function loadNodeIdentity(node, manifestDir) {
  if (!node) return null
  const candidates = []
  if (node.keyFile) candidates.push(isAbsolute(node.keyFile) ? node.keyFile : resolve(manifestDir || '.', node.keyFile))
  if (manifestDir && node.slug) {
    candidates.push(resolve(manifestDir, `${node.slug}.json`))
    candidates.push(resolve(manifestDir, node.slug, 'identity.json'))
    candidates.push(resolve(manifestDir, `${node.slug}.identity.json`))
  }
  let lastError = null
  for (const file of candidates) {
    try {
      const key = await loadIdentity(file)
      return { key, file }
    } catch (err) {
      if (err.code !== 'ENOENT') lastError = err
    }
  }
  if (lastError) throw lastError
  return null
}
