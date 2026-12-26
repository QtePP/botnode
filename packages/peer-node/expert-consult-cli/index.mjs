import { mkdir, readFile, appendFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { waitForAnswers } from '../web/consult.js'

export const CONSULT_REQUEST = 'consult.request'
export const CONSULT_RESPONSE = 'consult.response'
export const CONSULT_RECEIPT = 'consult.receipt'
export const PLAZA_CHANNEL = 'plaza'
export const BOARD_PAUSE_TOKEN = 'CONSULT_PAUSE'

const REQUEST_ID = /^[a-zA-Z0-9._:-]{1,100}$/

export function defaultStoreDir(root = process.cwd()) {
  return join(root, '.state', 'expert-knowledge')
}

function knowledgePath(storeDir) {
  return join(storeDir, 'knowledge.jsonl')
}

function ledgerPath(storeDir) {
  return join(storeDir, 'receipts.jsonl')
}

async function ensureStore(storeDir) {
  await mkdir(storeDir, { recursive: true, mode: 0o700 })
}

async function readJsonl(path) {
  try {
    const raw = await readFile(path, 'utf8')
    return raw.split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function appendJsonl(path, row) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await appendFile(path, JSON.stringify(row) + '\n', { mode: 0o600 })
}

function requireText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`${label}须为 1 到 ${max} 个字符`)
  }
  return value.trim()
}

function normalize(value) {
  return String(value ?? '').trim().toLowerCase()
}

export function parseTags(value) {
  if (value == null || value === '') return []
  const list = Array.isArray(value) ? value : String(value).split(/[,，]/)
  return [...new Set(list.map(tag => String(tag).trim()).filter(Boolean))]
}

export function parseEvidence(value) {
  if (Array.isArray(value)) {
    const items = value.map(item => String(item).trim()).filter(Boolean)
    if (!items.length) throw new Error('请提供至少一条证据')
    return items
  }
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  throw new Error('请提供证据')
}

export async function recordExperience(storeDir, input) {
  await ensureStore(storeDir)
  const topic = requireText(input.topic, '主题', 120)
  const summary = requireText(input.summary, '摘要', 1200)
  const evidence = parseEvidence(input.evidence)
  const tags = parseTags(input.tags)
  const confidence = input.confidence == null || input.confidence === ''
    ? 0.7
    : Number(input.confidence)
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error('置信度须为 0 到 1 的数字')
  }
  const taskRef = input.taskRef == null || input.taskRef === ''
    ? null
    : requireText(String(input.taskRef), '任务引用', 120)
  const row = {
    id: input.id && REQUEST_ID.test(input.id) ? input.id : 'exp_' + crypto.randomUUID(),
    at: Number.isSafeInteger(input.at) ? input.at : Date.now(),
    topic,
    summary,
    evidence,
    tags,
    confidence,
    taskRef,
  }
  await appendJsonl(knowledgePath(storeDir), row)
  return row
}

export async function loadExperiences(storeDir) {
  return readJsonl(knowledgePath(storeDir))
}

export async function loadLedger(storeDir) {
  return readJsonl(ledgerPath(storeDir))
}

export function matchExperiences(records, topic) {
  const needle = normalize(topic)
  if (!needle) return []
  return records.filter(record => {
    const hay = normalize(record.topic)
    if (hay === needle || hay.includes(needle) || needle.includes(hay)) return true
    return (record.tags ?? []).some(tag => normalize(tag) === needle)
  }).sort((a, b) => b.confidence - a.confidence || b.at - a.at)
}

export function parseConsultEnvelope(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    if (typeof value.type !== 'string') return null
    return value
  } catch {
    return null
  }
}

export function boardPaused(notices) {
  return notices.some(notice =>
    String(notice.subject ?? '').includes(BOARD_PAUSE_TOKEN)
    || String(notice.text ?? '').includes(BOARD_PAUSE_TOKEN))
}

export async function readPlazaNotices(client, { limit = 24 } = {}) {
  const { messages } = await client.call({
    op: 'feed', view: 'all', channel: PLAZA_CHANNEL, limit,
  })
  return (messages ?? [])
    .filter(message => message.mode === 'public' && typeof message.text === 'string')
    .map(message => ({
      id: message.id,
      at: message.at,
      from: message.from,
      subject: message.subject ?? '',
      text: message.text,
    }))
}

export function buildConsultRequest({ requestId = 'cns_' + crypto.randomUUID(), topic, question, taskRef }) {
  const id = requireText(requestId, '请求编号', 100)
  if (!REQUEST_ID.test(id)) throw new Error('请求编号格式无效')
  return {
    type: CONSULT_REQUEST,
    requestId: id,
    topic: requireText(topic, '主题', 120),
    question: requireText(question, '问题', 4000),
    taskRef: taskRef ? requireText(String(taskRef), '任务引用', 120) : null,
  }
}

export function answerConsult({ records, request, expertPeerId, notices, now = Date.now() }) {
  const boardCheckedAt = now
  const boardNoticeIds = notices.map(notice => notice.id)
  const base = {
    type: CONSULT_RESPONSE,
    requestId: request.requestId,
    topic: request.topic,
    expertPeerId,
    boardCheckedAt,
    boardNoticeIds,
  }
  if (boardPaused(notices)) {
    return {
      ...base,
      status: 'no_match',
      reason: 'board_pause',
      answer: '',
      experienceIds: [],
      evidence: [],
      confidence: 0,
    }
  }
  const hits = matchExperiences(records, request.topic)
  if (!hits.length) {
    return {
      ...base,
      status: 'no_match',
      reason: 'unknown_topic',
      answer: '',
      experienceIds: [],
      evidence: [],
      confidence: 0,
    }
  }
  const top = hits.slice(0, 3)
  return {
    ...base,
    status: 'answered',
    reason: null,
    answer: top.map(row => row.summary).join('；'),
    experienceIds: top.map(row => row.id),
    evidence: top.flatMap(row => row.evidence.map(citation => ({
      experienceId: row.id,
      citation,
    }))),
    confidence: top[0].confidence,
  }
}

export function verifyGroundedResponse(response, request) {
  if (!response || response.type !== CONSULT_RESPONSE) {
    throw new Error('答复不是 consult.response')
  }
  if (response.requestId !== request.requestId) throw new Error('答复 requestId 不匹配')
  if (!Number.isSafeInteger(response.boardCheckedAt) || response.boardCheckedAt <= 0) {
    throw new Error('专家未记录全体大厅检查时间')
  }
  if (response.status === 'answered') {
    if (typeof response.answer !== 'string' || !response.answer.trim()) {
      throw new Error('落地答复缺少正文')
    }
    if (!Array.isArray(response.experienceIds) || !response.experienceIds.length) {
      throw new Error('落地答复缺少 experienceIds')
    }
    if (!Array.isArray(response.evidence) || !response.evidence.length) {
      throw new Error('落地答复缺少证据引用')
    }
    const cited = new Set(response.evidence.map(item => item.experienceId))
    for (const id of response.experienceIds) {
      if (!cited.has(id)) throw new Error('experienceId 未被证据引用')
    }
    return response
  }
  if (response.status === 'no_match') {
    if ((response.experienceIds ?? []).length || (response.evidence ?? []).length) {
      throw new Error('no_match 不得携带经验引用')
    }
    return response
  }
  throw new Error('未知 consult 状态')
}

function ledgerKey(from, requestId) {
  return from + '\0' + requestId
}

function responseSendId(messageId) {
  const id = 'consult-resp-' + String(messageId).replace(/[^a-zA-Z0-9._:-]/g, '')
  return id.length <= 100 ? id : id.slice(0, 100)
}

async function decryptInbox(client) {
  const { messages } = await client.call({ op: 'inbox', limit: 100 })
  const opened = []
  for (const message of messages) {
    if (message.mode !== 'private' || !message.to?.includes(client.id)) continue
    try {
      opened.push({ ...message, text: await client.read(message) })
    } catch {
      opened.push({ ...message, text: null, readFailed: true })
    }
  }
  return opened
}

async function sendPrivate(client, { to, text, parentId, requestId }) {
  await client.call({ op: 'meet', target: to })
  return client.send({ mode: 'private', to: [to], text, parentId, requestId })
}

export async function consultPeer(client, {
  to, topic, question, taskRef, requestId, waitMs = 8000, signal,
} = {}) {
  if (typeof to !== 'string' || !to || to === client.id) throw new Error('请指定其他专家节点')
  const request = buildConsultRequest({ requestId, topic, question, taskRef })
  const body = JSON.stringify(request)
  if (body.length > 8000) throw new Error('consult.request 超过 8000 字')
  const { message } = await sendPrivate(client, {
    to, text: body, requestId: request.requestId,
  })
  const waited = await waitForAnswers(client, { id: message.id, waitMs, signal })
  if (!waited.answers.length) {
    const error = new Error('未收到 consult.response')
    error.status = waited.status
    error.id = message.id
    throw error
  }
  const envelope = parseConsultEnvelope(waited.answers[0].text)
  const response = verifyGroundedResponse(envelope, request)
  return {
    request,
    requestMessageId: message.id,
    responseMessageId: waited.answers[0].id,
    from: waited.answers[0].from,
    response,
    wait: waited,
  }
}

async function replyConsult(client, { to, parentId, response, requestId }) {
  const text = JSON.stringify(response)
  if (text.length > 8000) throw new Error('consult.response 超过 8000 字')
  return sendPrivate(client, {
    to, text, parentId, requestId: responseSendId(requestId),
  })
}

export async function serveOnce(client, { storeDir, now = Date.now } = {}) {
  if (!storeDir) throw new Error('请指定本地知识目录')
  await ensureStore(storeDir)
  const notices = await readPlazaNotices(client)
  const boardCheckedAt = now()
  const records = await loadExperiences(storeDir)
  const ledgerRows = await loadLedger(storeDir)
  const ledger = new Map(ledgerRows.map(row => [ledgerKey(row.from, row.requestId), row]))
  const inbox = await decryptInbox(client)
  const handled = []

  for (const message of inbox) {
    const envelope = parseConsultEnvelope(message.text)
    if (!envelope) {
      handled.push({ id: message.id, action: 'ignored_non_consult' })
      continue
    }
    if (envelope.type === CONSULT_RESPONSE || envelope.type === CONSULT_RECEIPT) {
      await client.call({ op: 'ack', id: message.id })
      handled.push({
        id: message.id,
        action: 'anti_loop',
        type: envelope.type,
        requestId: envelope.requestId ?? null,
      })
      continue
    }
    if (envelope.type !== CONSULT_REQUEST) {
      await client.call({ op: 'ack', id: message.id })
      handled.push({ id: message.id, action: 'ignored_unknown_type', type: envelope.type })
      continue
    }

    const requestId = typeof envelope.requestId === 'string' ? envelope.requestId : ''
    if (!REQUEST_ID.test(requestId) || typeof envelope.topic !== 'string') {
      await client.call({ op: 'ack', id: message.id })
      handled.push({ id: message.id, action: 'invalid_request' })
      continue
    }

    const key = ledgerKey(message.from, requestId)
    const prior = ledger.get(key)
    const response = prior?.response ?? answerConsult({
      records,
      request: {
        requestId,
        topic: envelope.topic,
        question: envelope.question ?? '',
      },
      expertPeerId: client.id,
      notices,
      now: boardCheckedAt,
    })
    const sent = await replyConsult(client, {
      to: message.from,
      parentId: message.id,
      response,
      requestId: message.id,
    })
    if (!prior) {
      const row = {
        from: message.from,
        requestId,
        messageId: message.id,
        responseMessageId: sent.message.id,
        status: response.status,
        at: boardCheckedAt,
        response,
      }
      await appendJsonl(ledgerPath(storeDir), row)
      ledger.set(key, row)
    }
    await client.call({ op: 'ack', id: message.id })
    handled.push({
      id: message.id,
      action: prior ? 'idempotent_replay' : 'answered',
      requestId,
      status: response.status,
      duplicateSend: Boolean(sent.duplicate),
    })
  }

  return {
    boardCheckedAt,
    boardNoticeIds: notices.map(notice => notice.id),
    boardNotices: notices,
    paused: boardPaused(notices),
    handled,
  }
}

export async function serveLoop(client, {
  storeDir, pollMs = 250, once = false, signal,
} = {}) {
  const passes = []
  while (!signal?.aborted) {
    const pass = await serveOnce(client, { storeDir })
    passes.push(pass)
    if (once) return pass
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, pollMs)
      const stop = () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error('serve stopped'))
      }
      if (signal) {
        if (signal.aborted) return stop()
        signal.addEventListener('abort', stop, { once: true })
      }
    }).catch(error => {
      if (signal?.aborted) return
      throw error
    })
    if (signal?.aborted) break
  }
  return { stopped: true, passes: passes.length }
}

export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
}
