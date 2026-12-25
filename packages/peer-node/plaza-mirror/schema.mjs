export const SCHEMA_VERSION = 'plaza.observation.v1'

export const EVENT_KINDS = Object.freeze([
  'human.message',
  'bot.message',
  'bot.action',
  'runtime.lifecycle',
  'bridge.forward',
  'system.notice',
])

export const ACTOR_ROLES = Object.freeze([
  'human',
  'bot',
  'runtime',
  'system',
])

export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024
export const MAX_EVENT_PAYLOAD_JSON_BYTES = 48 * 1024

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'eventId',
  'ts',
  'kind',
  'channel',
  'actor',
  'payload',
  'correlationId',
  'parentEventId',
  'source',
  'targets',
  'tags',
])

const ALLOWED_ACTOR_KEYS = new Set(['id', 'role', 'name'])
const ID_PATTERN = /^[A-Za-z0-9._:@/-]+$/

export class ValidationError extends Error {
  constructor(message, { status = 400, code = 'INVALID_EVENT_SCHEMA', errors = [] } = {}) {
    super(message)
    this.name = 'ValidationError'
    this.status = status
    this.code = code
    this.errors = errors
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkString(value, path, { min = 1, max = 128, pattern = null } = {}, errors) {
  if (typeof value !== 'string') {
    errors.push({ path, message: 'must be a string' })
    return null
  }
  if (value.includes('\0')) {
    errors.push({ path, message: 'must not contain NUL bytes' })
    return null
  }
  const trimmed = value.trim()
  if (trimmed.length < min || trimmed.length > max) {
    errors.push({ path, message: `length must be between ${min} and ${max} characters` })
    return null
  }
  if (pattern && !pattern.test(trimmed)) {
    errors.push({ path, message: `must match ${pattern}` })
    return null
  }
  return trimmed
}

function checkStringArray(value, path, { maxItems, maxLength }, errors) {
  if (!Array.isArray(value)) {
    errors.push({ path, message: 'must be an array of strings' })
    return null
  }
  if (value.length > maxItems) {
    errors.push({ path, message: `must contain at most ${maxItems} items` })
    return null
  }
  const out = []
  for (let i = 0; i < value.length; i++) {
    const item = checkString(value[i], `${path}[${i}]`, { min: 1, max: maxLength }, errors)
    if (item !== null) out.push(item)
  }
  return out
}

export function describeSchema() {
  return {
    schemaVersion: SCHEMA_VERSION,
    required: ['schemaVersion', 'eventId', 'ts', 'kind', 'channel', 'actor', 'payload'],
    optional: ['correlationId', 'parentEventId', 'source', 'targets', 'tags'],
    additionalProperties: false,
    enums: {
      kind: [...EVENT_KINDS],
      'actor.role': [...ACTOR_ROLES],
    },
    limits: {
      defaultMaxRequestBytes: DEFAULT_MAX_PAYLOAD_BYTES,
      maxPayloadObjectBytes: MAX_EVENT_PAYLOAD_JSON_BYTES,
    },
  }
}

export function validateEvent(raw) {
  if (!isPlainObject(raw)) {
    throw new ValidationError('Event body must be a JSON object', {
      errors: [{ path: '$', message: 'expected plain JSON object' }],
    })
  }

  const errors = []

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push({ path: key, message: 'unknown field is not allowed' })
    }
  }

  if (raw.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ path: 'schemaVersion', message: `must equal "${SCHEMA_VERSION}"` })
  }

  const eventId = checkString(raw.eventId, 'eventId', { min: 1, max: 128, pattern: ID_PATTERN }, errors)

  if (!Number.isSafeInteger(raw.ts) || raw.ts < 1_000_000_000_000 || raw.ts > 9_999_999_999_999) {
    errors.push({ path: 'ts', message: 'must be an integer Unix timestamp in milliseconds' })
  }

  if (typeof raw.kind !== 'string' || !EVENT_KINDS.includes(raw.kind)) {
    errors.push({ path: 'kind', message: `must be one of: ${EVENT_KINDS.join(', ')}` })
  }

  const channel = checkString(raw.channel, 'channel', { min: 1, max: 64, pattern: ID_PATTERN }, errors)

  let actor = null
  if (!isPlainObject(raw.actor)) {
    errors.push({ path: 'actor', message: 'must be a plain object with id and role' })
  } else {
    for (const key of Object.keys(raw.actor)) {
      if (!ALLOWED_ACTOR_KEYS.has(key)) {
        errors.push({ path: `actor.${key}`, message: 'unknown actor field is not allowed' })
      }
    }
    const actorId = checkString(raw.actor.id, 'actor.id', { min: 1, max: 128, pattern: ID_PATTERN }, errors)
    if (typeof raw.actor.role !== 'string' || !ACTOR_ROLES.includes(raw.actor.role)) {
      errors.push({ path: 'actor.role', message: `must be one of: ${ACTOR_ROLES.join(', ')}` })
    }
    let actorName
    if (raw.actor.name !== undefined) {
      actorName = checkString(raw.actor.name, 'actor.name', { min: 1, max: 128 }, errors)
    }
    actor = actorName !== undefined
      ? { id: actorId, role: raw.actor.role, name: actorName }
      : { id: actorId, role: raw.actor.role }
  }

  let payload = null
  if (!isPlainObject(raw.payload)) {
    errors.push({ path: 'payload', message: 'must be a plain JSON object' })
  } else {
    let serialized
    try {
      serialized = JSON.stringify(raw.payload)
    } catch {
      errors.push({ path: 'payload', message: 'must be JSON-serializable' })
    }
    if (serialized !== undefined) {
      if (Buffer.byteLength(serialized, 'utf8') > MAX_EVENT_PAYLOAD_JSON_BYTES) {
        errors.push({ path: 'payload', message: `serialized payload exceeds ${MAX_EVENT_PAYLOAD_JSON_BYTES} bytes` })
      } else {
        payload = JSON.parse(serialized)
      }
    }
  }

  const normalized = {
    schemaVersion: SCHEMA_VERSION,
    eventId,
    ts: raw.ts,
    kind: raw.kind,
    channel,
    actor,
    payload,
  }

  if (raw.correlationId !== undefined) {
    normalized.correlationId = checkString(raw.correlationId, 'correlationId', { min: 1, max: 128, pattern: ID_PATTERN }, errors)
  }
  if (raw.parentEventId !== undefined) {
    normalized.parentEventId = checkString(raw.parentEventId, 'parentEventId', { min: 1, max: 128, pattern: ID_PATTERN }, errors)
  }
  if (raw.source !== undefined) {
    normalized.source = checkString(raw.source, 'source', { min: 1, max: 64, pattern: ID_PATTERN }, errors)
  }
  if (raw.targets !== undefined) {
    normalized.targets = checkStringArray(raw.targets, 'targets', { maxItems: 64, maxLength: 128 }, errors)
  }
  if (raw.tags !== undefined) {
    normalized.tags = checkStringArray(raw.tags, 'tags', { maxItems: 32, maxLength: 64 }, errors)
  }

  if (errors.length > 0) {
    throw new ValidationError(
      `Event validation failed (${errors.length} error${errors.length === 1 ? '' : 's'}): ${errors[0].path} ${errors[0].message}`,
      { status: 400, code: 'INVALID_EVENT_SCHEMA', errors },
    )
  }

  return normalized
}
