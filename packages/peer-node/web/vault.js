// Never export, copy or delete browser keys during a rename. Existing origins
// reopen the same vault. Older browsers without enumeration keep the v1 name.
export async function vaultName(factory) {
  const original = 'bot-node-identity'
  if (typeof factory.databases !== 'function') return original
  const names = (await factory.databases()).map(entry => entry.name)
  if (names.includes(original) && !names.includes('peer-node-identity')) return original
  return 'peer-node-identity'
}
