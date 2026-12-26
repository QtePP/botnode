#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { connect } from '../web/client.js'
import { loadIdentity } from '../lib/key-file.mjs'
import {
  consultPeer, defaultStoreDir, recordExperience, serveLoop, serveOnce,
} from './index.mjs'

const help = `用法  node cli.mjs <命令> [选项]
record   --topic 主题 --summary 摘要 --evidence 证据 [--tags 标签,标签 --confidence 0.8 --taskRef 任务 --store 目录]
consult  --key 身份 --to 专家ID --topic 主题 --question 问题 [--requestId 编号 --taskRef 任务 --waitMs 毫秒 --server URL]
serve    --key 身份 [--store 目录 --server URL --once --pollMs 毫秒]

record 只写本地 JSONL，不连接中继。consult / serve 使用 PeerNode 签名私信。
默认中继 http://127.0.0.1:3889，默认知识目录 .state/expert-knowledge。`

const commands = {
  record: ['store', 'topic', 'summary', 'evidence', 'tags', 'confidence', 'taskRef'],
  consult: ['store', 'key', 'server', 'to', 'topic', 'question', 'requestId', 'taskRef', 'waitMs'],
  serve: ['store', 'key', 'server', 'once', 'pollMs'],
}

function fail(message) {
  const error = new Error(message)
  error.exitCode = 1
  throw error
}

function parse() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      store: { type: 'string' },
      key: { type: 'string' },
      server: { type: 'string' },
      topic: { type: 'string' },
      summary: { type: 'string' },
      evidence: { type: 'string' },
      tags: { type: 'string' },
      confidence: { type: 'string' },
      taskRef: { type: 'string' },
      to: { type: 'string' },
      question: { type: 'string' },
      requestId: { type: 'string' },
      waitMs: { type: 'string' },
      once: { type: 'boolean' },
      pollMs: { type: 'string' },
    },
    allowPositionals: true,
  })
  const [command] = positionals
  if (values.help || !command || command === 'help') return { command: 'help' }
  if (positionals.length !== 1 || !Object.hasOwn(commands, command)) fail('命令无效，请运行 --help')
  for (const name of Object.keys(values)) {
    if (name === 'help') continue
    if (!commands[command].includes(name)) fail(`${command} 不支持 --${name}`)
  }
  return { command, values }
}

async function clientFrom(values) {
  if (!values.key) fail('请指定 --key 身份文件')
  const identity = await loadIdentity(values.key)
  const server = values.server || process.env.PEER_NODE_SERVER || 'http://127.0.0.1:3889'
  return connect(server, identity)
}

async function main() {
  const { command, values } = parse()
  if (command === 'help') {
    console.log(help)
    return
  }
  const storeDir = values.store || defaultStoreDir()
  if (command === 'record') {
    const row = await recordExperience(storeDir, values)
    console.log(JSON.stringify(row))
    return
  }
  const client = await clientFrom(values)
  if (command === 'consult') {
    if (!values.to || !values.topic || !values.question) fail('consult 需要 --to --topic --question')
    const waitMs = values.waitMs == null ? 8000 : Number(values.waitMs)
    if (!Number.isSafeInteger(waitMs) || waitMs < 0) fail('--waitMs 须为非负整数')
    const result = await consultPeer(client, {
      to: values.to,
      topic: values.topic,
      question: values.question,
      taskRef: values.taskRef,
      requestId: values.requestId,
      waitMs,
    })
    console.log(JSON.stringify(result))
    return
  }
  const pollMs = values.pollMs == null ? 250 : Number(values.pollMs)
  if (!Number.isSafeInteger(pollMs) || pollMs < 20) fail('--pollMs 须为不小于 20 的整数')
  if (values.once) {
    console.log(JSON.stringify(await serveOnce(client, { storeDir })))
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  await serveLoop(client, { storeDir, pollMs, signal: controller.signal })
}

main().catch(error => {
  console.error(JSON.stringify({ error: error.message }))
  process.exit(error.exitCode || 1)
})
