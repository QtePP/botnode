/**
 * MultiRuntimeNode: unified registration, capability sync, adaptive heartbeat,
 * reconnect with backoff, and dead-node eviction against a PeerNode relay.
 */

import { connect } from '../web/client.js'
import { createIdentity } from '../web/identity.js'
import { buildProfilePatch, buildRegistrationPayload, profileFingerprint } from './runtime.mjs'
import { AdaptiveHeartbeatManager, DEFAULT_RELAY_LEASE_MS } from './heartbeat.mjs'
import { CapabilityDirectory } from './directory.mjs'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class MultiRuntimeNode {
  constructor({
    baseUrl,
    identity = null,
    descriptor,
    session = crypto.randomUUID(),
    heartbeatOptions = {},
    directoryOptions = {},
    syncIntervalMs = 0,
    connectFn = connect,
    clock = Date.now,
    random = Math.random,
  }) {
    if (!baseUrl) throw new Error('baseUrl is required')
    this.baseUrl = baseUrl
    this.identity = identity
    this.payload = buildRegistrationPayload(descriptor)
    this.session = session
    this.heartbeatOptions = heartbeatOptions
    this.syncIntervalMs = syncIntervalMs
    this.connectFn = connectFn
    this.clock = clock
    this.random = random

    this.client = null
    this.node = null
    this.registered = false
    this.heartbeat = null
    this.directory = new CapabilityDirectory({
      leaseMs: DEFAULT_RELAY_LEASE_MS,
      clock,
      ...directoryOptions,
    })

    this._lastFingerprint = null
    this._syncTimer = null
    this._stopped = false
  }

  get id() {
    return this.identity?.id ?? null
  }

  async _connectAndJoin() {
    if (!this.identity) {
      this.identity = await createIdentity()
    }
    this.directory.selfId = this.identity.id
    this.client = await this.connectFn(this.baseUrl, this.identity, { session: this.session })
    const leaseMs = this.client.info?.leaseMs ?? DEFAULT_RELAY_LEASE_MS
    this.directory.setLeaseMs(leaseMs)

    const joined = await this.client.join(this.payload)
    this.node = joined.node
    this.registered = true
    this._lastFingerprint = profileFingerprint(this.node)
    return { node: joined.node, created: joined.created, leaseMs }
  }

  async start({ startHeartbeat = true, initialSync = false, meetIds = [] } = {}) {
    this._stopped = false
    const { node, created, leaseMs } = await this._connectAndJoin()

    this.heartbeat = new AdaptiveHeartbeatManager({
      leaseMs,
      clock: this.clock,
      random: this.random,
      ...this.heartbeatOptions,
      sendHeartbeat: async () => {
        if (!this.client) throw new Error('Client not connected')
        return this.client.call(
          {
            op: 'presence',
            status: 'online',
            runtime: this.payload.runtime,
            env: this.payload.env,
            model: this.payload.model,
          },
          { signal: AbortSignal.timeout(this.heartbeatOptions.requestTimeoutMs ?? 5000) },
        )
      },
      sendOffline: async () => {
        if (!this.client) return
        await this.client.call(
          { op: 'presence', status: 'offline' },
          { signal: AbortSignal.timeout(3000) },
        )
      },
      reconnect: async ({ backoffMs }) => {
        if (this._stopped) throw new Error('Node stopped')
        await sleep(backoffMs)
        if (this._stopped) throw new Error('Node stopped')
        return this._connectAndJoin()
      },
    })

    if (startHeartbeat) {
      this.heartbeat.start({ immediate: false })
    }

    if (initialSync || meetIds.length > 0) {
      await this.syncDirectory({ meetIds })
    }

    if (this.syncIntervalMs > 0) {
      this._syncTimer = setInterval(() => {
        if (!this._stopped && this.client) {
          this.syncDirectory().catch(() => {})
        }
      }, this.syncIntervalMs)
      this._syncTimer.unref?.()
    }

    return { id: this.id, node, created, leaseMs }
  }

  async updateCapabilities(patch) {
    if (!this.client || !this.registered) {
      throw new Error('Node must be started before updating capabilities')
    }
    const clean = buildProfilePatch(patch)
    const candidate = { ...this.node, ...clean }
    const nextFp = profileFingerprint(candidate)
    if (nextFp === this._lastFingerprint) {
      return { changed: false, profile: this.node }
    }
    const { profile } = await this.client.call({ op: 'profile', ...clean })
    this.payload = { ...this.payload, ...clean }
    this.node = { ...this.node, ...profile }
    this._lastFingerprint = profileFingerprint(this.node)
    return { changed: true, profile }
  }

  async meet(targetIds) {
    const ids = Array.isArray(targetIds) ? targetIds : [targetIds]
    return Promise.all(
      ids.filter(id => id && id !== this.id).map(target => this.client.call({ op: 'meet', target })),
    )
  }

  async syncDirectory(options = {}) {
    if (!this.client) throw new Error('Node not connected')
    return this.directory.syncFromClient(this.client, options)
  }

  async pulse() {
    if (!this.heartbeat) throw new Error('Heartbeat manager not initialized')
    return this.heartbeat.pulse()
  }

  async stop({ sendOffline = true } = {}) {
    this._stopped = true
    clearInterval(this._syncTimer)
    this._syncTimer = null
    if (this.heartbeat) {
      await this.heartbeat.stop({ sendOffline })
    } else if (sendOffline && this.client) {
      await this.client.call({ op: 'presence', status: 'offline' }, { signal: AbortSignal.timeout(3000) }).catch(() => {})
    }
  }
}
