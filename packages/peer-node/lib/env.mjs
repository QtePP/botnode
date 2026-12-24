// Read settings without copying credentials to process.env or child processes.
// An empty override must not silently remove an existing invite, key or origin.
export function peerEnv(name, env = process.env) {
  const legacy = name.replace(/^PEER_NODE_/, 'BOT_NODE_').replace(/^PEERNODE_/, 'BOTNODE_')
  if (legacy === name) throw new TypeError('Expected a PeerNode environment name')
  return env[name] || env[legacy] || undefined
}
