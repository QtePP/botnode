// This inference server uses a private socket, independent of any running Ollama service.
import { peerEnv } from '../lib/env.mjs'
import assert from 'node:assert/strict'
import { createReadStream, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join, basename, isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isWindows, rmWithRetry } from '../lib/fs-security.mjs'
import { killProcessTree } from '../lib/win-exec.mjs'

export async function withGGUF(run) {
  const executable = peerEnv('PEER_NODE_LLAMA_SERVER')
  assert.ok(executable && isAbsolute(executable), 'set PEER_NODE_LLAMA_SERVER to the llama-server executable')
  assert.ok(statSync(executable).isFile(), 'expected a local executable')
  const models = process.env.OLLAMA_MODELS || join(homedir(), '.ollama/models')
  assert.ok(isAbsolute(models), 'set OLLAMA_MODELS to an absolute directory')
  const manifest = join(models, 'manifests/registry.ollama.ai/library/qwen2.5/3b')
  const layer = JSON.parse(readFileSync(manifest, 'utf8')).layers.find((l) => l.mediaType.endsWith('.model'))
  assert.match(layer.digest, /^sha256:[a-f0-9]{64}$/)
  const modelFile = join(models, 'blobs', layer.digest.replace(':', '-'))
  assert.equal(layer.size, statSync(modelFile).size)
  const sum = createHash('sha256')
  for await (const chunk of createReadStream(modelFile)) sum.update(chunk)
  assert.equal('sha256:' + sum.digest('hex'), layer.digest)
  const temp = mkdtempSync(join(tmpdir(), 'bn35-'))
  let socketPath = null
  let port = null
  if (isWindows) {
    const probe = createServer()
    await new Promise((resolveListen, rejectListen) => {
      probe.once('error', rejectListen)
      probe.listen(0, '127.0.0.1', resolveListen)
    })
    port = probe.address().port
    await new Promise((resolveClose) => probe.close(resolveClose))
  } else {
    socketPath = join(temp, 'svc.sock')
  }
  const winEnv = isWindows
    ? Object.fromEntries(
        ['SystemRoot', 'PATH', 'ComSpec', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA']
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]])
      )
    : {}
  const serverEnv = isWindows
    ? { ...winEnv, HOME: temp, TMPDIR: temp, USERPROFILE: temp, TEMP: temp, TMP: temp, LANG: 'en_US.UTF-8' }
    : { HOME: temp, TMPDIR: temp, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
  const server = spawn(
    executable,
    [
      '--offline',
      ...(isWindows ? ['--host', '127.0.0.1', '--port', String(port)] : ['--host', socketPath]),
      '--model',
      modelFile,
      '--ctx-size',
      '4096',
      '--parallel',
      '1',
      '--threads',
      '4',
      '--threads-batch',
      '4',
      '--gpu-layers',
      '0',
      '--no-warmup',
      '--no-ui',
      '--no-ui-mcp-proxy',
      '--slots',
    ],
    {
      cwd: temp,
      env: serverEnv,
      stdio: 'ignore',
      windowsHide: true,
    }
  )
  let startupFailure = false
  const closed = new Promise((resolve) => {
    server.once('error', (error) => {
      startupFailure = true
      resolve({ code: error.code })
    })
    server.once('close', (code, signal) => resolve({ code, signal }))
  })
  const http = (path, body, signal) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          ...(isWindows ? { hostname: '127.0.0.1', port } : { socketPath }),
          path,
          agent: false,
          method: body ? 'POST' : 'GET',
          headers: { 'content-type': 'application/json' },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000),
        },
        (res) => {
          let raw = ''
          res.setEncoding('utf8').on('data', (chunk) => {
            raw += chunk
            if (raw.length > 2000000) req.destroy(Error('response size limit'))
          })
          res.once('end', () => {
            if (res.statusCode !== 200)
              return reject(
                Object.assign(Error('local API status ' + res.statusCode), { status: res.statusCode })
              )
            try {
              resolve(JSON.parse(raw))
            } catch (e) {
              reject(e)
            }
          })
          res.once('error', reject)
        }
      )
      req.once('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  try {
    let ready = false
    for (let n = 0; n < 200; n++) {
      if (startupFailure || server.exitCode !== null || server.signalCode !== null) break
      try {
        ready = (await http('/health')).status === 'ok'
        if (ready) break
      } catch (err) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(err.code) && err.status !== 503) throw err
      }
      await delay(100)
    }
    if (!ready) {
      throw Error('Local server did not start. Check the executable, supported flags and socket path length.')
    }
    if (!isWindows) assert.ok(statSync(socketPath).isSocket())
    const served = (await http('/v1/models')).data
    assert.equal(served.length, 1)
    const model = served[0].id
    const props = await http('/props')
    const slotInfo = await http('/slots')
    const meta = served[0].meta
    const samePath = (a, b) => {
      if (!a || !b) return false
      const na = resolve(a)
      const nb = resolve(b)
      return isWindows ? na.toLowerCase() === nb.toLowerCase() : na === nb
    }
    const observation = {
      model: basename(model),
      modelTag: 'qwen2.5:3b',
      digest: layer.digest,
      modelPathMatched: samePath(props.model_path, modelFile),
      apiModelMatchesBlob: basename(model) === basename(modelFile),
      parameters: meta?.n_params ?? null,
      slots: slotInfo.length,
      slotFields: Object.keys(slotInfo[0] ?? {}).filter((k) =>
        ['is_processing', 'n_ctx', 'id', 'state'].includes(k)
      ),
    }
    assert.ok(observation.modelPathMatched && observation.apiModelMatchesBlob)
    assert.equal(observation.slots, 1)
    return await run({ temp, http, model, observation })
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM')
    const timer = setTimeout(() => {
      if (server.exitCode === null && server.signalCode === null) killProcessTree(server)
    }, 3000)
    await closed
    clearTimeout(timer)
    await rmWithRetry(temp, { recursive: true, force: true })
  }
}
