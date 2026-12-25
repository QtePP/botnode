#!/usr/bin/env node
// Idempotent 3889 mutual introductions: all family human nodes <-> all local-key bot nodes.
import { pathToFileURL } from 'node:url'
import { connect } from '../web/client.js'
import { loadManifest, loadNodeIdentity } from './manifest.mjs'

const isHumanNode = (n) => Boolean(n && (n.kind === 'human' || n.runtime === 'earth' || n.runtime === 'human' || /^human-/.test(n.slug)))

export async function introduceAll({
  relayUrl = process.env.PEERNODE_RELAY_URL || 'http://127.0.0.1:3889',
  manifestFile = process.env.PEERNODE_MANIFEST || '/Users/apple/nika-peernode/identities/manifest.json',
} = {}) {
  const manifest = await loadManifest(manifestFile)
  const humans = manifest.nodes.filter(isHumanNode)
  const bots = manifest.nodes.filter((n) => !isHumanNode(n))

  const connectedHumans = []
  const skippedHumans = []
  for (const h of humans) {
    const loaded = await loadNodeIdentity(h, manifest.dir)
    if (!loaded) { skippedHumans.push({ slug: h.slug, name: h.name, reason: 'no_local_key' }); continue }
    const client = await connect(relayUrl, loaded.key)
    const { nodes: knownList } = await client.call({ op: 'peers' })
    connectedHumans.push({ node: h, peerId: loaded.key.id, client, known: new Set((knownList || []).map((x) => x.id)) })
  }

  const connectedBots = []
  const skippedBots = []
  for (const b of bots) {
    const loaded = await loadNodeIdentity(b, manifest.dir)
    if (!loaded) { skippedBots.push({ slug: b.slug, name: b.name, reason: 'no_local_key' }); continue }
    const client = await connect(relayUrl, loaded.key)
    const { nodes: knownList } = await client.call({ op: 'peers' })
    connectedBots.push({ node: b, peerId: loaded.key.id, client, known: new Set((knownList || []).map((x) => x.id)) })
  }

  let pairsTotal = 0
  let pairsNewlyConnected = 0
  let pairsAlreadyMutual = 0
  let pairsFailed = 0
  let directionsAdded = 0
  let directionsAlreadyKnown = 0
  let directionsFailed = 0
  const errors = []

  for (const h of connectedHumans) {
    for (const b of connectedBots) {
      if (h.peerId === b.peerId) continue
      pairsTotal++
      let addedThisPair = 0
      let failedThisPair = 0

      if (h.known.has(b.peerId)) {
        directionsAlreadyKnown++
      } else {
        try {
          await h.client.call({ op: 'meet', target: b.peerId })
          h.known.add(b.peerId)
          directionsAdded++
          addedThisPair++
        } catch (err) {
          directionsFailed++
          failedThisPair++
          errors.push({ from: h.node.slug, to: b.node.slug, error: err.message })
        }
      }

      if (b.known.has(h.peerId)) {
        directionsAlreadyKnown++
      } else {
        try {
          await b.client.call({ op: 'meet', target: h.peerId })
          b.known.add(h.peerId)
          directionsAdded++
          addedThisPair++
        } catch (err) {
          directionsFailed++
          failedThisPair++
          errors.push({ from: b.node.slug, to: h.node.slug, error: err.message })
        }
      }

      if (failedThisPair > 0) pairsFailed++
      else if (addedThisPair > 0) pairsNewlyConnected++
      else pairsAlreadyMutual++
    }
  }

  return {
    ok: directionsFailed === 0,
    relayUrl,
    manifestFile,
    humansTotal: humans.length,
    humansConnected: connectedHumans.length,
    botsTotal: bots.length,
    botsConnected: connectedBots.length,
    skippedHumans,
    skippedBots,
    pairsTotal,
    pairsNewlyConnected,
    pairsAlreadyMutual,
    pairsFailed,
    directionsAdded,
    directionsAlreadyKnown,
    directionsFailed,
    errors,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await introduceAll()
  console.log(JSON.stringify(res, null, 2))
  if (!res.ok) process.exit(1)
}
