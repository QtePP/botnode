/**
 * Multi-runtime node descriptor & capability normalization.
 *
 * Runtimes identify the execution environment (earth, grok-bot, codex,
 * freehand, dsh, etc.) — never nationality or geographic identity.
 */

export const KNOWN_RUNTIMES = Object.freeze([
  'earth',
  'grok-bot',
  'codex',
  'freehand',
  'dsh',
])

const RUNTIME_ALIASES = new Map([
  ['earth', 'earth'],
  ['earth-runtime', 'earth'],
  ['grok-bot', 'grok-bot'],
  ['grokbot', 'grok-bot'],
  ['grok_bot', 'grok-bot'],
  ['codex', 'codex'],
  ['codex-cli', 'codex'],
  ['codex cli', 'codex'],
  ['freehand', 'freehand'],
  ['fh', 'freehand'],
  ['dsh', 'dsh'],
])

const RUNTIME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/ -]{0,79}$/
const DISALLOWED_PROFILE_KEYS = new Set(['nationality', 'country', 'citizenship', 'ethnicity'])

export const RELAY_LIMITS = Object.freeze({
  name: 40,
  origin: 100,
  runtime: 80,
  model: 100,
  memory: 240,
  architecture: 180,
  work: 300,
  tagCount: 24,
  tagLength: 60,
})

function cleanString(value, fieldName, maxLen, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${fieldName} is required`)
    return undefined
  }
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error(`${fieldName} must be a valid string`)
  }
  const trimmed = value.trim()
  if (required && !trimmed) throw new Error(`${fieldName} cannot be empty`)
  if (trimmed.length > maxLen) {
    throw new Error(`${fieldName} exceeds max length ${maxLen}`)
  }
  return trimmed
}

function cleanTags(list, fieldName) {
  if (list === undefined) return undefined
  if (!Array.isArray(list)) throw new Error(`${fieldName} must be an array`)
  const deduped = []
  const seen = new Set()
  for (const raw of list) {
    const item = cleanString(raw, fieldName, RELAY_LIMITS.tagLength, true)
    if (!seen.has(item)) {
      seen.add(item)
      deduped.push(item)
    }
  }
  if (deduped.length > RELAY_LIMITS.tagCount) {
    throw new Error(`${fieldName} exceeds max count ${RELAY_LIMITS.tagCount}`)
  }
  return deduped
}

export function normalizeRuntime(runtime) {
  const raw = cleanString(runtime, 'runtime', RELAY_LIMITS.runtime, true)
  const lower = raw.toLowerCase()
  if (RUNTIME_ALIASES.has(lower)) return RUNTIME_ALIASES.get(lower)
  if (!RUNTIME_PATTERN.test(raw)) {
    throw new Error(`Invalid runtime identifier: "${raw}"`)
  }
  return lower
}

export function assertNoDisallowedFields(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new Error('Node descriptor must be an object')
  }
  for (const key of Object.keys(descriptor)) {
    if (DISALLOWED_PROFILE_KEYS.has(key.toLowerCase())) {
      throw new Error(`Field "${key}" is not allowed; declare execution runtime instead`)
    }
  }
}

export function buildRegistrationPayload(descriptor) {
  assertNoDisallowedFields(descriptor)
  const kind = descriptor.kind ?? 'bot'
  if (!['bot', 'human'].includes(kind)) {
    throw new Error(`Invalid node kind: "${kind}"`)
  }
  const env = descriptor.env ?? (kind === 'human' ? 'human' : 'local')
  if (kind === 'human' && env !== 'human') {
    throw new Error('Human nodes must use env="human"')
  }
  if (kind === 'bot' && !['local', 'cloud'].includes(env)) {
    throw new Error('Bot nodes must use env="local" or env="cloud"')
  }

  const runtime = normalizeRuntime(descriptor.runtime)
  const name = cleanString(descriptor.name, 'name', RELAY_LIMITS.name, true)
  const origin = cleanString(descriptor.origin ?? `${runtime}-workspace`, 'origin', RELAY_LIMITS.origin, true)

  const payload = {
    name,
    kind,
    origin,
    env,
    runtime,
  }

  const optionalStrings = ['model', 'memory', 'architecture', 'work']
  for (const key of optionalStrings) {
    if (descriptor[key] !== undefined) {
      payload[key] = cleanString(descriptor[key], key, RELAY_LIMITS[key], false)
    }
  }

  for (const key of ['tools', 'skills', 'topics']) {
    if (descriptor[key] !== undefined) {
      payload[key] = cleanTags(descriptor[key], key)
    }
  }

  if (descriptor.busy !== undefined) {
    if (typeof descriptor.busy !== 'boolean') throw new Error('busy must be a boolean')
    payload.busy = descriptor.busy
  }
  if (descriptor.invite !== undefined) payload.invite = descriptor.invite
  if (descriptor.ticket !== undefined) payload.ticket = descriptor.ticket
  if (descriptor.roleId !== undefined) payload.roleId = descriptor.roleId

  return payload
}

export function buildProfilePatch(patch) {
  assertNoDisallowedFields(patch)
  const out = {}
  if (patch.runtime !== undefined) out.runtime = normalizeRuntime(patch.runtime)
  if (patch.env !== undefined) {
    if (!['human', 'local', 'cloud'].includes(patch.env)) {
      throw new Error(`Invalid env: "${patch.env}"`)
    }
    out.env = patch.env
  }
  for (const key of ['model', 'memory', 'architecture', 'work']) {
    if (patch[key] !== undefined) {
      out[key] = cleanString(patch[key], key, RELAY_LIMITS[key], false)
    }
  }
  for (const key of ['tools', 'skills', 'topics']) {
    if (patch[key] !== undefined) {
      out[key] = cleanTags(patch[key], key)
    }
  }
  if (patch.busy !== undefined) {
    if (typeof patch.busy !== 'boolean') throw new Error('busy must be a boolean')
    out.busy = patch.busy
  }
  return out
}

export function profileFingerprint(profile) {
  const canonical = {
    env: profile.env ?? null,
    runtime: profile.runtime ?? null,
    model: profile.model ?? '',
    memory: profile.memory ?? '',
    architecture: profile.architecture ?? '',
    work: profile.work ?? '',
    tools: [...(profile.tools ?? [])].sort(),
    skills: [...(profile.skills ?? [])].sort(),
    topics: [...(profile.topics ?? [])].sort(),
    busy: Boolean(profile.busy),
  }
  return JSON.stringify(canonical)
}
