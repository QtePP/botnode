// Browser and relay share the same wire identifiers. The negotiation header
// lets a pre-rename client continue to use its strict /v1/info version check.
export const protocol = 'peer-node/1'
export const legacyProtocol = 'bot-node/1'

export function orderPrefix(info) {
  return info?.orderNamespace === 'pn32' ? 'pn32-' : 'bn32-'
}

export function isOrderId(id) {
  return typeof id === 'string' && /^(?:pn32|bn32)-(?:order|result)-/.test(id.trim())
}

// Persist v1's original idempotency key, even across a mid-send upgrade.
// A rollback must still recognize these deliveries and exclude generic wake.
export function orderStorageId(id) {
  return id.replace(/^pn32-/, 'bn32-')
}
