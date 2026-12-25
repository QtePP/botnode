/**
 * Adaptive Heartbeat & Lease Manager for PeerNode relays.
 *
 * Guarantees:
 * - Heartbeat interval is strictly less than relay leaseMs (live relay TTL = 75,000 ms).
 * - Adapts interval using EWMA RTT, failure pressure, and jitter to avoid thundering herds.
 * - Reconnects with capped exponential backoff + jitter on transient failures or relay restarts.
 * - Single-flight guard prevents overlapping presence requests.
 */

export const DEFAULT_RELAY_LEASE_MS = 75_000

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function isNonRetryableError(error) {
  const status = error?.status
  // PeerNode returns 403 "此节点尚未加入" when a relay restarts with fresh state,
  // and 401 when serverId changes; both require reconnect + re-join.
  if (status === 403 && typeof error?.message === "string" && error.message.includes("尚未加入")) {
    return false
  }
  return status === 400 || status === 403 || status === 404 || status === 413 || status === 415
}

export function computeLeaseBounds(leaseMs, options = {}) {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new Error(`Invalid leaseMs: ${leaseMs}`)
  }
  // Hard invariant: heartbeat interval must always stay strictly below leaseMs.
  const hardCeiling = Math.max(1, Math.floor(leaseMs * 0.6))
  const defaultMin = Math.max(1, Math.min(hardCeiling, Math.floor(leaseMs * 0.1)))
  const defaultBase = Math.max(defaultMin, Math.min(hardCeiling, Math.floor(leaseMs / 3)))
  const defaultMax = Math.max(defaultBase, Math.min(hardCeiling, Math.floor(leaseMs * 0.5)))

  const maxIntervalMs = clamp(options.maxIntervalMs ?? defaultMax, 1, hardCeiling)
  const minIntervalMs = clamp(options.minIntervalMs ?? defaultMin, 1, maxIntervalMs)
  const baseIntervalMs = clamp(options.baseIntervalMs ?? defaultBase, minIntervalMs, maxIntervalMs)

  if (maxIntervalMs >= leaseMs) {
    throw new Error(`maxIntervalMs (${maxIntervalMs}) must be strictly less than leaseMs (${leaseMs})`)
  }
  return { leaseMs, minIntervalMs, baseIntervalMs, maxIntervalMs, hardCeiling }
}

export class AdaptiveHeartbeatManager {
  constructor({
    leaseMs = DEFAULT_RELAY_LEASE_MS,
    sendHeartbeat,
    sendOffline,
    reconnect,
    minIntervalMs,
    baseIntervalMs,
    maxIntervalMs,
    jitterRatio = 0.1,
    baseBackoffMs = 250,
    maxBackoffMs = 15_000,
    backoffFactor = 2,
    maxReconnectAttempts = Infinity,
    rttHighThresholdMs = 500,
    clock = Date.now,
    random = Math.random,
    onStateChange,
    onHeartbeat,
    onError,
    onReconnect,
  }) {
    if (typeof sendHeartbeat !== 'function') {
      throw new Error('sendHeartbeat callback is required')
    }
    this.bounds = computeLeaseBounds(leaseMs, { minIntervalMs, baseIntervalMs, maxIntervalMs })
    this.sendHeartbeat = sendHeartbeat
    this.sendOffline = sendOffline
    this.reconnect = reconnect
    this.jitterRatio = clamp(jitterRatio, 0, 0.35)
    this.baseBackoffMs = Math.max(1, baseBackoffMs)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, maxBackoffMs)
    this.backoffFactor = Math.max(1.2, backoffFactor)
    this.maxReconnectAttempts = maxReconnectAttempts
    this.rttHighThresholdMs = Math.max(1, rttHighThresholdMs)
    this.clock = clock
    this.random = random
    this.onStateChange = onStateChange
    this.onHeartbeat = onHeartbeat
    this.onError = onError
    this.onReconnect = onReconnect

    this.state = 'idle' // idle | online | degraded | reconnecting | stopped | failed
    this.currentIntervalMs = this.bounds.baseIntervalMs
    this.ewmaRttMs = null
    this.consecutiveFailures = 0
    this.reconnectAttempts = 0
    this.totalHeartbeats = 0
    this.totalFailures = 0
    this.totalReconnects = 0
    this.lastSuccessAt = null
    this.leaseExpiresAt = null
    this.backoffHistory = []

    this._timer = null
    this._inFlight = null
    this._stopped = false
  }

  _setState(next) {
    if (this.state === next) return
    const prev = this.state
    this.state = next
    this.onStateChange?.({ prev, next, at: this.clock() })
  }

  updateLeaseMs(newLeaseMs) {
    if (!Number.isFinite(newLeaseMs) || newLeaseMs <= 0) return
    this.bounds = computeLeaseBounds(newLeaseMs, {
      minIntervalMs: Math.min(this.bounds.minIntervalMs, Math.floor(newLeaseMs * 0.5)),
      baseIntervalMs: Math.min(this.bounds.baseIntervalMs, Math.floor(newLeaseMs / 3)),
      maxIntervalMs: Math.min(this.bounds.maxIntervalMs, Math.floor(newLeaseMs * 0.5)),
    })
    this.currentIntervalMs = clamp(this.currentIntervalMs, this.bounds.minIntervalMs, this.bounds.maxIntervalMs)
  }

  /**
   * Computes next heartbeat delay strictly < leaseMs.
   */
  computeNextIntervalMs() {
    const { minIntervalMs, baseIntervalMs, maxIntervalMs, leaseMs } = this.bounds
    let target = this.currentIntervalMs

    if (this.consecutiveFailures > 0) {
      // Tighten aggressively on failures to recover lease before expiry.
      target = Math.max(minIntervalMs, Math.floor(baseIntervalMs / (this.consecutiveFailures + 1)))
    } else if (this.ewmaRttMs !== null) {
      if (this.ewmaRttMs > this.rttHighThresholdMs) {
        // High latency: tighten heartbeat so renewal completes with safety margin.
        const pressure = clamp(this.ewmaRttMs / this.rttHighThresholdMs, 1, 4)
        target = Math.max(minIntervalMs, Math.floor(baseIntervalMs / pressure))
      } else {
        // Healthy low RTT: gently relax toward maxIntervalMs to reduce relay load.
        target = Math.min(maxIntervalMs, Math.round(this.currentIntervalMs * 1.15))
      }
    }

    this.currentIntervalMs = clamp(target, minIntervalMs, maxIntervalMs)

    // Apply bounded jitter while preserving strict < leaseMs invariant.
    const spread = this.currentIntervalMs * this.jitterRatio
    const jittered = Math.round(this.currentIntervalMs + (this.random() * 2 - 1) * spread)
    const maxSafe = Math.max(1, Math.min(this.bounds.hardCeiling, leaseMs - 1))
    return clamp(jittered, Math.min(minIntervalMs, maxSafe), maxSafe)
  }

  /**
   * Computes capped exponential backoff with jitter for reconnect attempts.
   */
  computeBackoffMs(attempt) {
    const exp = this.baseBackoffMs * Math.pow(this.backoffFactor, Math.max(0, attempt - 1))
    const capped = Math.min(this.maxBackoffMs, exp)
    // Equal jitter: [capped/2, capped] so backoff always progresses and avoids thundering herd.
    const delay = Math.max(1, Math.round(capped * (0.5 + 0.5 * this.random())))
    return Math.min(delay, this.maxBackoffMs)
  }

  start({ immediate = false } = {}) {
    if (!this._stopped && this.state !== 'idle' && this.state !== 'stopped') return
    this._stopped = false
    this._setState('online')
    if (immediate) {
      this._schedule(0)
    } else {
      // Initial jitter spreads fleet startup heartbeats.
      this._schedule(this.computeNextIntervalMs())
    }
  }

  async pulse() {
    if (this._stopped) return { skipped: true, reason: 'stopped' }
    if (this._inFlight) return this._inFlight

    const run = (async () => {
      const startedAt = this.clock()
      try {
        const res = await this.sendHeartbeat()
        const finishedAt = this.clock()
        const rttMs = Math.max(0, finishedAt - startedAt)
        this.ewmaRttMs = this.ewmaRttMs === null ? rttMs : 0.3 * rttMs + 0.7 * this.ewmaRttMs
        this.consecutiveFailures = 0
        this.reconnectAttempts = 0
        this.totalHeartbeats += 1
        this.lastSuccessAt = finishedAt
        this.leaseExpiresAt = (res?.at ?? finishedAt) + this.bounds.leaseMs
        this._setState('online')
        const nextIntervalMs = this.computeNextIntervalMs()
        this.onHeartbeat?.({ ok: true, rttMs, ewmaRttMs: this.ewmaRttMs, nextIntervalMs, leaseExpiresAt: this.leaseExpiresAt, at: finishedAt })
        return { ok: true, rttMs, nextIntervalMs, res }
      } catch (error) {
        this.consecutiveFailures += 1
        this.totalFailures += 1
        this.onError?.(error)

        if (isNonRetryableError(error)) {
          this._setState('failed')
          return { ok: false, error, fatal: true }
        }

        if (this.reconnect) {
          return this._attemptReconnect(error)
        }
        this._setState('degraded')
        return { ok: false, error, fatal: false }
      } finally {
        this._inFlight = null
      }
    })()

    this._inFlight = run
    return run
  }

  async _attemptReconnect(triggerError) {
    this._setState('reconnecting')
    this.reconnectAttempts += 1
    if (this.reconnectAttempts > this.maxReconnectAttempts) {
      this._setState('failed')
      return { ok: false, error: triggerError, fatal: true, exhausted: true }
    }

    const backoffMs = this.computeBackoffMs(this.reconnectAttempts)
    this.backoffHistory.push({ attempt: this.reconnectAttempts, backoffMs, at: this.clock() })

    try {
      const reconnected = await this.reconnect({ attempt: this.reconnectAttempts, backoffMs, error: triggerError })
      if (reconnected?.leaseMs) this.updateLeaseMs(reconnected.leaseMs)
      this.consecutiveFailures = 0
      this.reconnectAttempts = 0
      this.totalReconnects += 1
      this.lastSuccessAt = this.clock()
      this.leaseExpiresAt = this.lastSuccessAt + this.bounds.leaseMs
      this._setState('online')
      this.onReconnect?.({ attempt: this.totalReconnects, backoffMs, at: this.lastSuccessAt })
      return { ok: true, reconnected: true, backoffMs }
    } catch (reconnectError) {
      this.onError?.(reconnectError)
      if (isNonRetryableError(reconnectError)) {
        this._setState('failed')
        return { ok: false, error: reconnectError, fatal: true }
      }
      return { ok: false, error: reconnectError, backoffMs, fatal: false }
    }
  }

  _schedule(delayMs) {
    if (this._stopped) return
    clearTimeout(this._timer)
    this._timer = setTimeout(async () => {
      if (this._stopped) return
      const outcome = await this.pulse()
      if (this._stopped || outcome?.fatal) return
      const nextDelay = outcome?.ok
        ? (outcome.nextIntervalMs ?? this.computeNextIntervalMs())
        : (outcome?.backoffMs ?? this.computeBackoffMs(Math.max(1, this.reconnectAttempts)))
      this._schedule(nextDelay)
    }, Math.max(0, delayMs))
    this._timer.unref?.()
  }

  async stop({ sendOffline = true } = {}) {
    this._stopped = true
    clearTimeout(this._timer)
    this._timer = null
    if (this._inFlight) {
      try { await this._inFlight } catch { /* ignore */ }
    }
    if (sendOffline && typeof this.sendOffline === 'function') {
      try { await this.sendOffline() } catch { /* best-effort offline */ }
    }
    this._setState('stopped')
  }

  metrics() {
    return {
      state: this.state,
      leaseMs: this.bounds.leaseMs,
      currentIntervalMs: this.currentIntervalMs,
      minIntervalMs: this.bounds.minIntervalMs,
      maxIntervalMs: this.bounds.maxIntervalMs,
      ewmaRttMs: this.ewmaRttMs,
      consecutiveFailures: this.consecutiveFailures,
      reconnectAttempts: this.reconnectAttempts,
      totalHeartbeats: this.totalHeartbeats,
      totalFailures: this.totalFailures,
      totalReconnects: this.totalReconnects,
      lastSuccessAt: this.lastSuccessAt,
      leaseExpiresAt: this.leaseExpiresAt,
      backoffHistory: [...this.backoffHistory],
    }
  }
}
