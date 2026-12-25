/**
 * Capability Directory Sync & Dead-Node Eviction.
 *
 * Maintains a local mirror of PeerNode capability profiles synced from the
 * relay (via `peers`, `discover`, `meet`, `card`), indexes nodes by runtime
 * and declared capabilities (tools, skills, topics), and evicts dead/expired
 * nodes based on relay online status and lease TTL.
 */

import { DEFAULT_RELAY_LEASE_MS } from './heartbeat.mjs'
import { normalizeRuntime } from './runtime.mjs'

function normTag(value) {
  return String(value ?? '').trim().toLowerCase()
}

export class CapabilityDirectory {
  constructor({
    selfId = null,
    leaseMs = DEFAULT_RELAY_LEASE_MS,
    graceMs = 0,
    evictMode = 'remove', // 'remove' | 'mark-offline'
    clock = Date.now,
    onSync,
    onEvict,
  } = {}) {
    if (!['remove', 'mark-offline'].includes(evictMode)) {
      throw new Error(`Invalid evictMode: "${evictMode}"`)
    }
    this.selfId = selfId
    this.leaseMs = leaseMs
    this.graceMs = Math.max(0, graceMs)
    this.evictMode = evictMode
    this.clock = clock
    this.onSync = onSync
    this.onEvict = onEvict

    this.nodes = new Map() // id -> node record
    this.evicted = [] // audit trail of evicted nodes
    this.lastSyncAt = null
    this.syncCount = 0
  }

  setLeaseMs(leaseMs) {
    if (Number.isFinite(leaseMs) && leaseMs > 0) this.leaseMs = leaseMs
  }

  /**
   * Ingest a snapshot of node profiles returned by the relay (`peers` / `state` / `discover`).
   */
  ingest(profiles, now = this.clock()) {
    const incomingIds = new Set()
    let added = 0
    let updated = 0

    for (const raw of profiles ?? []) {
      if (!raw?.id) continue
      incomingIds.add(raw.id)
      const prev = this.nodes.get(raw.id)
      const entry = {
        id: raw.id,
        name: raw.name ?? prev?.name ?? '',
        kind: raw.kind ?? prev?.kind ?? 'bot',
        origin: raw.origin ?? prev?.origin ?? '',
        env: raw.env ?? prev?.env ?? 'local',
        runtime: raw.runtime ?? prev?.runtime ?? 'unknown',
        model: raw.model ?? '',
        architecture: raw.architecture ?? '',
        memory: raw.memory ?? '',
        work: raw.work ?? '',
        tools: [...(raw.tools ?? [])],
        skills: [...(raw.skills ?? [])],
        topics: [...(raw.topics ?? [])],
        busy: Boolean(raw.busy),
        online: Boolean(raw.online),
        onlineSince: raw.onlineSince ?? null,
        lastSeen: raw.lastSeen ?? now,
        uptimeMs: raw.uptimeMs ?? 0,
        totalMs: raw.totalMs ?? 0,
        syncedAt: now,
        estimatedLeaseExpiresAt: raw.online ? (raw.lastSeen ?? now) + this.leaseMs : null,
      }
      if (!prev) added += 1
      else updated += 1
      this.nodes.set(raw.id, entry)
    }

    this.lastSyncAt = now
    this.syncCount += 1
    const evictedNow = this.evictDead(now)
    const summary = { added, updated, total: this.nodes.size, evicted: evictedNow, at: now }
    this.onSync?.(summary)
    return summary
  }

  /**
   * Sync known peers from a connected PeerNode client.
   * Optionally discovers active plaza/channel posters and meets new peer IDs.
   */
  async syncFromClient(client, { discoverChannel = null, meetIds = [] } = {}) {
    if (client.info?.leaseMs) this.setLeaseMs(client.info.leaseMs)
    if (!this.selfId && client.id) this.selfId = client.id

    const toMeet = new Set(meetIds.filter(id => id && id !== this.selfId))
    if (discoverChannel) {
      const discovered = await client.call({ op: 'discover', channel: discoverChannel })
      for (const peer of discovered.nodes ?? []) {
        if (peer?.id && peer.id !== this.selfId && !this.nodes.has(peer.id)) {
          toMeet.add(peer.id)
        }
      }
    }

    if (toMeet.size > 0) {
      await Promise.all([...toMeet].map(target =>
        client.call({ op: 'meet', target }).catch(() => null),
      ))
    }

    const { nodes } = await client.call({ op: 'peers' })
    return this.ingest(nodes, this.clock())
  }

  /**
   * Evict dead nodes whose relay status is offline or whose lease TTL has expired.
   */
  evictDead(now = this.clock(), { includeSelf = false } = {}) {
    const evictedNow = []
    for (const [id, node] of this.nodes.entries()) {
      if (!includeSelf && id === this.selfId) continue
      const leaseDeadline = (node.lastSeen ?? 0) + this.leaseMs + this.graceMs
      const expiredByClock = node.online && now >= leaseDeadline
      const dead = !node.online || expiredByClock

      if (!dead) continue

      const reason = !node.online ? 'relay-offline' : 'lease-expired'
      const record = {
        id: node.id,
        name: node.name,
        runtime: node.runtime,
        reason,
        lastSeen: node.lastSeen,
        evictedAt: now,
      }

      if (this.evictMode === 'remove') {
        this.nodes.delete(id)
        this.evicted.push(record)
        evictedNow.push(record)
        this.onEvict?.(record)
      } else if (node.online || expiredByClock) {
        node.online = false
        node.estimatedLeaseExpiresAt = null
        this.evicted.push(record)
        evictedNow.push(record)
        this.onEvict?.(record)
      }
    }
    return evictedNow
  }

  get(id) {
    return this.nodes.get(id) ?? null
  }

  list({ onlineOnly = false } = {}) {
    const all = [...this.nodes.values()]
    return onlineOnly ? all.filter(n => n.online) : all
  }

  findByRuntime(runtime, { onlineOnly = true } = {}) {
    const target = normalizeRuntime(runtime)
    return this.list({ onlineOnly }).filter(n => normTag(n.runtime) === target)
  }

  findByCapability({ runtime, tool, skill, topic, env, onlineOnly = true } = {}) {
    const targetRuntime = runtime ? normalizeRuntime(runtime) : null
    const targetTool = tool ? normTag(tool) : null
    const targetSkill = skill ? normTag(skill) : null
    const targetTopic = topic ? normTag(topic) : null
    const targetEnv = env ? normTag(env) : null

    return this.list({ onlineOnly }).filter(node => {
      if (targetRuntime && normTag(node.runtime) !== targetRuntime) return false
      if (targetEnv && normTag(node.env) !== targetEnv) return false
      if (targetTool && !node.tools.some(t => normTag(t) === targetTool)) return false
      if (targetSkill && !node.skills.some(s => normTag(s) === targetSkill)) return false
      if (targetTopic && !node.topics.some(t => normTag(t) === targetTopic)) return false
      return true
    })
  }

  runtimeSummary() {
    const summary = {}
    for (const node of this.nodes.values()) {
      const key = normTag(node.runtime) || 'unknown'
      if (!summary[key]) summary[key] = { total: 0, online: 0, offline: 0 }
      summary[key].total += 1
      if (node.online) summary[key].online += 1
      else summary[key].offline += 1
    }
    return summary
  }
}
