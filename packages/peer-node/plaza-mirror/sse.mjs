function matchesFilter(record, filter) {
  if (filter.channel && record.event.channel !== filter.channel) return false
  if (filter.kind && record.event.kind !== filter.kind) return false
  if (filter.actorId && record.event.actor.id !== filter.actorId) return false
  return true
}

function formatSseFrame(record) {
  return `id: ${record.seq}\nevent: plaza.observation\ndata: ${JSON.stringify(record)}\n\n`
}

export class SseHub {
  constructor({ heartbeatMs = 15_000 } = {}) {
    this._clients = new Set()
    this._heartbeatTimer = setInterval(() => {
      for (const client of this._clients) {
        if (client.res.writableEnded || client.res.destroyed) {
          this._clients.delete(client)
          continue
        }
        client.res.write(': keepalive\n\n')
      }
    }, heartbeatMs)
    this._heartbeatTimer.unref()
  }

  get subscriberCount() {
    return this._clients.size
  }

  subscribe(req, res, { filter = {}, replayRecords = [] } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    res.write(': connected\n\n')

    const client = { res, filter, lastSentSeq: 0 }

    for (const record of replayRecords) {
      if (record.seq <= client.lastSentSeq) continue
      if (!matchesFilter(record, filter)) continue
      res.write(formatSseFrame(record))
      client.lastSentSeq = record.seq
    }

    this._clients.add(client)

    const cleanup = () => {
      this._clients.delete(client)
    }
    req.once('close', cleanup)
    res.once('close', cleanup)
    res.once('error', cleanup)
  }

  publish(record) {
    const frame = formatSseFrame(record)
    for (const client of this._clients) {
      if (client.res.writableEnded || client.res.destroyed) {
        this._clients.delete(client)
        continue
      }
      if (record.seq <= client.lastSentSeq) continue
      if (!matchesFilter(record, client.filter)) continue
      try {
        client.res.write(frame)
        client.lastSentSeq = record.seq
      } catch {
        this._clients.delete(client)
      }
    }
  }

  closeAll() {
    clearInterval(this._heartbeatTimer)
    for (const client of this._clients) {
      try {
        client.res.end()
      } catch {
        // ignore already-closed sockets
      }
    }
    this._clients.clear()
  }
}
