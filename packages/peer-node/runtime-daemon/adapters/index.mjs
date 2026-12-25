import { createAdapterRegistry } from '../contract.mjs'
import { createGeminiAdapter } from './gemini-adapter.mjs'
import { createFreehandAdapter } from './freehand-adapter.mjs'
import { createDshAdapter } from './dsh-adapter.mjs'
import { createCodexAdapter } from './codex-adapter.mjs'
import { createAcpAdapter } from './acp-adapter.mjs'
import { createCustomCliAdapter } from './custom-cli-adapter.mjs'

export {
  createGeminiAdapter,
  createFreehandAdapter,
  createDshAdapter,
  createCodexAdapter,
  createAcpAdapter,
  createCustomCliAdapter,
}

export function createDefaultAdapterRegistry() {
  return createAdapterRegistry()
    .register('gemini', createGeminiAdapter)
    .register('freehand', createFreehandAdapter)
    .register('dsh', createDshAdapter)
    .register('codex', createCodexAdapter)
    .register('acp', createAcpAdapter)
    .register('custom-cli', createCustomCliAdapter)
}
