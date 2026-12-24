import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isMainThread, parentPort } from 'node:worker_threads'

if (!isMainThread) {
  // The host keeps all keys and correspondence. Each builder sees one measurement.
  parentPort.on('message', width => {
    assert.ok(Number.isSafeInteger(width))
    parentPort.postMessage(width - 2 * 18)
  })
} else if (process.argv[2] === '--lose-response') {
  const { openRelay } = await import('../../lib/relay.mjs')
  const relay = openRelay({ directory: process.argv[3] })
  const { duplicate, message } = await relay.handle(readFileSync(0, 'utf8'))
  assert.equal(duplicate, false)
  assert.equal(message.mode, 'private')
  assert.ok(message.parentId)
  // The signed send committed. Exit without returning a response or closing SQLite.
  process.exit(86)
}
