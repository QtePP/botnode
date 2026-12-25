import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemorySessionStore, registerBot, resolveSession } from './index.mjs'
import { matchResponsibleBot } from './triage.mjs'
import { rankExperts } from '../../web/route.js'
import { standing } from '../../web/society.js'

test('resolveSession wires cross-session emergent expert promotion from zero knowledge', async () => {
  const store = createMemorySessionStore()
  const s1 = resolveSession(
    { from: 'n_user_1', to: 'n_bot_alpha', issueId: 'ISS-101', runtime: 'freehand', text: 'start' },
    store,
    { botId: 'n_bot_alpha', runtime: 'freehand' },
  )
  assert.equal(s1.sessionKey, 'issue:ISS-101')
  assert.equal(s1.expert.isExpert, false)
  assert.equal(s1.memories.length, 0)
  assert.equal(s1.authoredTools.length, 0)
  assert.equal(s1.verifiedMilestones.length, 0)

  s1.recordMemory({ topic: 'ffmpeg-hdr', summary: 'Fix BT.2020 tonemap clipping', evidence: 'run#1' })
  s1.registerAuthoredTool({ name: 'hdr-probe.mjs', description: 'Inspect HDR metadata via ffprobe', schema: { input: 'path' } })
  s1.recordVerifiedMilestone({ title: 'Rendered 4K HDR master', verifier: 'n_reviewer_1', evidence: 'sha256:abc', verified: true, _note: 'ok' })

  const s2 = resolveSession(
    { from: 'n_user_2', to: 'n_bot_alpha', issueId: 'ISS-102', runtime: 'grok-bot', text: 'follow up' },
    store,
    { botId: 'n_bot_alpha', runtime: 'grok-bot' },
  )
  assert.equal(s2.sessionKey, 'issue:ISS-102')
  assert.equal(s2.expert.isExpert, true)
  assert.equal(s2.memories.length, 1)
  assert.equal(s2.authoredTools.length, 1)
  assert.equal(s2.verifiedMilestones.length, 1)
})

test('registerBot never grants static expert status', async () => {
  const fakeClient = {
    id: 'n_bot_new',
    async join(payload) { return { created: true, node: { id: 'n_bot_new', ...payload } } },
    async call() { return { ok: true, node: { id: 'n_bot_new' } } },
  }
  const res = await registerBot(fakeClient, {
    name: 'BrandNewBot',
    runtime: 'freehand',
    office: '工程官',
    skills: ['ffmpeg'],
    tools: ['ffmpeg'],
  })
  assert.deepEqual(res.expert, { isExpert: false, source: 'session_emergent_only' })
})

test('rankExperts and matchResponsibleBot rank verified emergent expert above static self-declared bot', () => {
  const staticBot = {
    id: 'n_static',
    name: 'StaticDeclared',
    kind: 'bot',
    online: true,
    office: '工程官',
    skills: ['ffmpeg', 'video'],
    tools: ['ffmpeg'],
    topics: ['hdr'],
  }
  const emergentBot = {
    id: 'n_emergent',
    name: 'EmergentExpert',
    kind: 'bot',
    online: true,
    skills: [],
    tools: [],
    sessionExpert: {
      isExpert: true,
      memories: [{ topic: 'ffmpeg hdr', summary: 'hdr tonemap' }],
      authoredTools: [{ name: 'ffmpeg-hdr-tool', description: 'ffmpeg hdr pipeline' }],
      verifiedMilestones: [{ title: 'hdr verified' }],
    },
  }
  const ranked = rankExperts([staticBot, emergentBot], { from: null, query: 'ffmpeg hdr 工程官', limit: 5 })
  assert.equal(ranked[0].id, 'n_emergent')

  const matched = matchResponsibleBot([staticBot, emergentBot], { query: '工程官 ffmpeg hdr' })
  assert.equal(matched.action, 'dispatch')
  assert.equal(matched.target.id, 'n_emergent')
})

test('standing() enforces emergent criteria when sessionExpert is present and keeps legacy compatibility', () => {
  const basePerson = {
    record: {
      video: [
        { pass: true, source: 'a' },
        { pass: true, source: 'b' },
        { pass: true, source: 'c' },
        { pass: true, source: 'd' },
      ],
    },
    trained: { video: false },
  }
  assert.equal(standing(basePerson, 'video').grade, 2)
  const unpromoted = {
    ...basePerson,
    sessionExpert: { isExpert: false, memories: [{ id: 'm1' }], authoredTools: [], verifiedMilestones: [] },
  }
  const sBlocked = standing(unpromoted, 'video')
  assert.equal(sBlocked.grade, 1)
  assert.equal(sBlocked.emergentBlocked, true)
  const promoted = {
    ...basePerson,
    sessionExpert: { isExpert: true, memories: [{ id: 'm1' }], authoredTools: [{ id: 't1' }], verifiedMilestones: [{ id: 'v1' }] },
  }
  assert.equal(standing(promoted, 'video').grade, 2)
})
