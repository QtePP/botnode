import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  assertNotSymlinkSync,
  hardenWindowsAcl,
  hardenWindowsAclSync,
  isMainModule,
  isWindows,
  renameWithRetrySync,
  rmWithRetry,
  verifyWindowsAcl,
  verifyWindowsAclSync,
} from '../lib/fs-security.mjs'
import { openOrderDatabase } from '../lib/order-database.mjs'
import { readPool } from '../lib/pool.mjs'
import { killProcessTree, resolveCommand, spawnCommand } from '../lib/win-exec.mjs'

const ICACLS = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')

test('isMainModule matches exact path and is case-insensitive on Windows', () => {
  const selfPath = fileURLToPath(import.meta.url)
  assert.equal(isMainModule(import.meta.url, selfPath), true)
  assert.equal(isMainModule(import.meta.url, ''), false)
  assert.equal(isMainModule(import.meta.url, join(tmpdir(), 'not-this-file.mjs')), false)
  if (isWindows) {
    assert.equal(isMainModule(import.meta.url, selfPath.toUpperCase()), true)
    assert.equal(isMainModule(import.meta.url, selfPath.toLowerCase()), true)
  }
})

test('Windows ACL harden handles Unicode paths, rejects broad ACEs, allows Deny ACEs, and fails closed without Allow ACEs', { skip: !isWindows }, async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'peer-node-acl-'))
  t.after(() => rmWithRetry(baseDir, { recursive: true, force: true }))

  const chineseDir = join(baseDir, '中文路径')
  await mkdir(chineseDir, { recursive: true })
  const secretFile = join(chineseDir, '凭据.json')
  await writeFile(secretFile, '{"token":"secret"}')

  hardenWindowsAclSync(chineseDir, { isDir: true })
  verifyWindowsAclSync(chineseDir)
  await verifyWindowsAcl(chineseDir)

  await hardenWindowsAcl(secretFile)
  await verifyWindowsAcl(secretFile)
  verifyWindowsAclSync(secretFile)

  // Grant Everyone (S-1-1-0) and BUILTIN\Users (S-1-5-32-545) read access -> fail closed.
  for (const sid of ['*S-1-1-0', '*S-1-5-32-545']) {
    execFileSync(ICACLS, [secretFile, '/grant', `${sid}:R`], { shell: false, windowsHide: true })
    assert.throws(() => verifyWindowsAclSync(secretFile), /Insecure Windows ACL/i)
    await assert.rejects(() => verifyWindowsAcl(secretFile), /Insecure Windows ACL/i)
    execFileSync(ICACLS, [secretFile, '/remove:g', sid], { shell: false, windowsHide: true })
  }

  // Explicit Deny ACE for another SID alongside current user's Allow ACE must pass.
  await hardenWindowsAcl(secretFile)
  try {
    execFileSync(ICACLS, [secretFile, '/deny', '*S-1-5-32-545:R'], { shell: false, windowsHide: true })
    verifyWindowsAclSync(secretFile)
    await verifyWindowsAcl(secretFile)
  } finally {
    execFileSync(ICACLS, [secretFile, '/remove:d', '*S-1-5-32-545'], { shell: false, windowsHide: true })
  }

  // Re-harden restores clean state.
  hardenWindowsAclSync(secretFile)
  verifyWindowsAclSync(secretFile)
  await verifyWindowsAcl(secretFile)

  // DACL with zero Allow ACEs (only a Deny ACE) must fail closed.
  const emptyAllowFile = join(chineseDir, 'deny-only.json')
  await writeFile(emptyAllowFile, '{}')
  try {
    execFileSync(ICACLS, [emptyAllowFile, '/inheritance:r', '/deny', '*S-1-5-32-545:R'], { shell: false, windowsHide: true })
    assert.throws(() => verifyWindowsAclSync(emptyAllowFile), /Empty DACL/i)
  } finally {
    execFileSync(ICACLS, [emptyAllowFile, '/remove:d', '*S-1-5-32-545'], { shell: false, windowsHide: true })
    hardenWindowsAclSync(emptyAllowFile)
  }
})

test('renameWithRetrySync atomically replaces target files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-rename-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))

  const src = join(dir, 'src.txt')
  const dst = join(dir, 'dst.txt')
  await writeFile(src, 'first')
  await writeFile(dst, 'old')
  renameWithRetrySync(src, dst)
  assert.equal(await readFile(dst, 'utf8'), 'first')
})

test('assertNotSymlinkSync handles trailing separators and rejects symbolic links', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-sym-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))

  const missing = join(dir, 'missing.txt')
  assert.equal(assertNotSymlinkSync(missing, { allowMissing: true }), null)
  assert.throws(() => assertNotSymlinkSync(missing, { allowMissing: false }), { code: 'ENOENT' })

  const target = join(dir, 'target.txt')
  await writeFile(target, 'hello')
  assert.ok(assertNotSymlinkSync(target).isFile())
  assert.ok(assertNotSymlinkSync(dir + sep, { expectDir: true }).isDirectory())
  assert.throws(() => assertNotSymlinkSync(target, { expectDir: true }), /Expected directory/)

  const linkPath = join(dir, 'link.txt')
  try {
    await symlink(target, linkPath)
  } catch (err) {
    if (isWindows && err?.code === 'EPERM') return
    throw err
  }
  assert.throws(() => assertNotSymlinkSync(linkPath), /Refusing symbolic link/)
  assert.throws(() => assertNotSymlinkSync(linkPath + sep), /Refusing symbolic link/)
})

test('resolveCommand handles .exe preference, npm .cmd shims and plain .cmd scripts on Windows', async (t) => {
  if (!isWindows) {
    assert.deepEqual(resolveCommand('codex'), { command: 'codex', argsPrefix: [], viaCmd: false })
    return
  }

  const dir = await mkdtemp(join(tmpdir(), 'peer-node-exec-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))

  // 1. .exe is preferred over .cmd when both exist.
  const exePath = join(dir, 'mytool.exe')
  const cmdShadow = join(dir, 'mytool.cmd')
  await writeFile(exePath, '')
  await writeFile(cmdShadow, '@echo off\r\n')
  const env = { PATH: dir, PATHEXT: '.CMD;.EXE;.BAT', ComSpec: process.env.ComSpec || 'cmd.exe' }
  assert.deepEqual(resolveCommand('mytool', env), { command: exePath, argsPrefix: [], viaCmd: false })

  // 2. Standard npm .cmd shim resolves directly to node + target JS script without cmd.exe.
  const scriptDir = join(dir, 'node_modules', 'demo-pkg')
  await mkdir(scriptDir, { recursive: true })
  const scriptPath = join(scriptDir, 'cli.js')
  await writeFile(scriptPath, 'console.log("ok")\n')
  const npmShim = join(dir, 'demo.cmd')
  await writeFile(
    npmShim,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      '',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      '',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo-pkg\\cli.js" %*',
      '',
    ].join('\r\n')
  )
  assert.deepEqual(resolveCommand('demo', env), {
    command: process.execPath,
    argsPrefix: [resolve(scriptPath)],
    viaCmd: false,
  })

  // 3. Non-node .cmd script and custom batch wrapper with extra commands fall back to ComSpec /d /v:off /s /c.
  const batchPath = join(dir, 'plain.cmd')
  await writeFile(batchPath, '@echo off\r\necho hello\r\n')
  assert.deepEqual(resolveCommand('plain', env), {
    command: env.ComSpec,
    argsPrefix: ['/d', '/v:off', '/s', '/c', batchPath],
    viaCmd: true,
  })

  const customWrapper = join(dir, 'custom.cmd')
  await writeFile(customWrapper, '@echo off\r\nSET NODE_PATH=%~dp0\r\nnode "%~dp0\\node_modules\\demo-pkg\\cli.js" %*\r\n')
  assert.deepEqual(resolveCommand('custom', env), {
    command: env.ComSpec,
    argsPrefix: ['/d', '/v:off', '/s', '/c', customWrapper],
    viaCmd: true,
  })

  // 4. Unknown command returns unchanged.
  assert.deepEqual(resolveCommand('nonexistent-peer-node-bin', env), {
    command: 'nonexistent-peer-node-bin',
    argsPrefix: [],
    viaCmd: false,
  })
})

test('a relative batch stays bound to the lookup directory when the child changes cwd', { skip: !isWindows }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-relative-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))
  const childDir = join(dir, 'child')
  await mkdir(childDir)
  await writeFile(join(dir, 'tool.cmd'), '@echo off\r\necho original\r\n')
  await writeFile(join(childDir, 'tool.cmd'), '@echo off\r\necho different\r\n')
  const module = new URL('../lib/win-exec.mjs', import.meta.url).href
  const program = `
    import { resolveCommand, spawnCommand } from ${JSON.stringify(module)}
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    const env = { SystemRoot: process.env.SystemRoot }
    const resolved = resolveCommand('./tool.cmd', env)
    assert.equal(resolved.command, join(env.SystemRoot, 'System32', 'cmd.exe'))
    assert.equal(resolved.argsPrefix.at(-1), join(process.cwd(), 'tool.cmd'))
    const child = spawnCommand('./tool.cmd', [], { cwd: 'child', env, stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.pipe(process.stdout)
    child.once('error', err => { throw err })
    child.once('close', code => { process.exitCode = code ?? 1 })
  `
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: dir, encoding: 'utf8', timeout: 5000,
  }).trim(), 'original')
})

test('concurrent Windows cold starts share a private pool', { skip: !isWindows }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'peer-node-cold-'))
  t.after(() => rmWithRetry(base, { recursive: true, force: true }))
  const directory = join(base, 'new-pool')
  const module = new URL('../lib/pool.mjs', import.meta.url).href
  const program = `
    import { readPool } from ${JSON.stringify(module)}
    const snapshot = await readPool({ directory: process.argv[1], reader: async () => ({
      status: 'known', measuredAt: Date.now(), windows: [{ minutes: 5, remaining: 60, resetsAt: null }],
    }) })
    console.log(JSON.stringify(snapshot))
  `
  const peers = await Promise.all(Array.from({ length: 4 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, directory], { timeout: 12000 })
    return JSON.parse(stdout)
  }))
  assert.equal(peers[0].status, 'known')
  for (const peer of peers) assert.deepEqual(peer, peers[0])
  verifyWindowsAclSync(directory)
  verifyWindowsAclSync(join(directory, 'usage.sqlite'))
})

test('pool deadline stops the actual local quota-reader process', { skip: !isWindows }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'peer-node-usage-process-'))
  t.after(() => rmWithRetry(base, { recursive: true, force: true }))
  const pidFile = join(base, 'pid')
  const cmd = join(base, 'quota.cmd')
  await writeFile(cmd, '@echo off\r\nnode "%~dp0quota.cjs" %*\r\n')
  await writeFile(join(base, 'quota.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 15000)`)
  const module = new URL('../lib/pool.mjs', import.meta.url).href
  const program = `
    import { readPool } from ${JSON.stringify(module)}
    const value = await readPool({ directory: process.argv[1], timeoutMs: 1500 })
    console.log(value.status)
  `
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, join(base, 'pool')], {
    env: { ...process.env, PEER_NODE_CODEX_BINARY: cmd }, timeout: 9000,
  })
  assert.equal(stdout.trim(), 'unknown')
  const pid = Number(await readFile(pidFile, 'utf8'))
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('pool timeout aborts the reader and returns unknown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-pool-abort-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))
  if (isWindows) hardenWindowsAclSync(dir, { isDir: true })
  let signal
  const result = await readPool({ directory: dir, timeoutMs: 40, reader: options => {
    signal = options.signal
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  } })
  assert.equal(signal.aborted, true)
  assert.equal(result.status, 'unknown')
})
test('spawnCommand passes spaces, & and !PATH! literally to .cmd and rejects unsafe chars', { skip: !isWindows }, async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'peer-node-cmd-space-'))
  t.after(() => rmWithRetry(baseDir, { recursive: true, force: true }))

  const spacedDir = join(baseDir, 'dir with spaces')
  await mkdir(spacedDir, { recursive: true })
  const cmdFile = join(spacedDir, 'echo args.cmd')
  const markerFile = join(baseDir, 'injected-marker.txt')

  await writeFile(
    cmdFile,
    '@echo off\r\n"%PEER_NODE_TEST_NODE%" -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" -- %*\r\n'
  )

  const env = {
    ...process.env,
    PATH: `${spacedDir};${process.env.PATH || ''}`,
    PEER_NODE_TEST_NODE: process.execPath,
  }

  const resolved = resolveCommand(cmdFile, env)
  assert.equal(resolved.viaCmd, true)
  assert.equal(resolved.argsPrefix.at(-1), cmdFile)

  const literalArg = `alpha beta & echo PWNED > ${markerFile}`
  const secondArg = 'literal !PATH! & more'

  const child = spawnCommand(cmdFile, [literalArg, secondArg], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  const exitCode = await new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit)
    child.on('close', resolveExit)
  })

  assert.equal(exitCode, 0, `cmd exited with ${exitCode}, stderr: ${stderr}`)
  assert.equal(existsSync(markerFile), false, 'cmd.exe must not execute injected command after &')
  assert.deepEqual(JSON.parse(stdout), [literalArg, secondArg])

  // Unsafe batch characters must fail closed synchronously.
  for (const bad of ['has"quote', 'has%PATH%var', 'line\nbreak', 'cr\rbreak', 'nul\0byte']) {
    assert.throws(() => spawnCommand(cmdFile, [bad], { env, windowsHide: true }), /Unsafe character/i)
  }
})

test('killProcessTree skips already-exited child and terminates live Windows process tree', { skip: !isWindows }, async (t) => {
  // Already-exited child must be a safe no-op.
  killProcessTree({ pid: 999999, exitCode: 0, signalCode: null, kill() { throw new Error('should not kill') } })

  // Live parent + grandchild tree must both be terminated.
  const parent = spawnCommand(
    process.execPath,
    [
      '-e',
      'const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }); console.log(g.pid); setInterval(() => {}, 1000);',
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  )

  let grandchildPid = null
  t.after(() => {
    killProcessTree(parent)
    if (grandchildPid) {
      try {
        process.kill(grandchildPid)
      } catch {}
    }
  })

  grandchildPid = await new Promise((resolvePid, rejectPid) => {
    let buf = ''
    parent.once('error', rejectPid)
    parent.once('close', (code) => rejectPid(new Error(`parent exited early with code ${code}`)))
    parent.stdout.setEncoding('utf8')
    parent.stdout.on('data', (chunk) => {
      buf += chunk
      const line = buf.trim().split(/\r?\n/)[0]
      if (/^\d+$/.test(line)) resolvePid(Number(line))
    })
  })

  const closed = new Promise((r) => parent.once('close', r))
  killProcessTree(parent)
  await closed

  // Verify grandchild is also dead.
  let alive = true
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(grandchildPid, 0)
      await new Promise((r) => setTimeout(r, 100))
    } catch {
      alive = false
      break
    }
  }
  assert.equal(alive, false, 'grandchild process should be terminated by killProcessTree')
})

test('openPool and openOrderDatabase reject pre-existing insecure directories without rewriting ACL', { skip: !isWindows }, async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'peer-node-insecure-dir-'))
  t.after(() => rmWithRetry(baseDir, { recursive: true, force: true }))

  // 1. Pre-existing insecure directory for openOrderDatabase.
  const orderDir = join(baseDir, 'orders')
  await mkdir(orderDir, { recursive: true })
  hardenWindowsAclSync(orderDir, { isDir: true })
  execFileSync(ICACLS, [orderDir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], { shell: false, windowsHide: true })
  assert.throws(() => verifyWindowsAclSync(orderDir), /Insecure Windows ACL/i)

  assert.throws(() => openOrderDatabase(orderDir), /工单数据仅供当前用户访问/)
  assert.equal(existsSync(join(orderDir, 'orders.sqlite')), false)
  assert.throws(() => verifyWindowsAclSync(orderDir), /Insecure Windows ACL/i)

  // 2. Pre-existing insecure directory for openPool (exercised via readPool).
  const poolDir = join(baseDir, 'pool')
  await mkdir(poolDir, { recursive: true })
  hardenWindowsAclSync(poolDir, { isDir: true })
  execFileSync(ICACLS, [poolDir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], { shell: false, windowsHide: true })
  assert.throws(() => verifyWindowsAclSync(poolDir), /Insecure Windows ACL/i)

  let readerCalled = false
  const result = await readPool({
    directory: poolDir,
    reader: async () => {
      readerCalled = true
      return {
        status: 'known',
        measuredAt: Date.now(),
        windows: [{ minutes: 300, remaining: 80, resetsAt: Date.now() + 60_000 }],
      }
    },
  })
  assert.equal(readerCalled, false)
  assert.equal(result.status, 'unknown')
  assert.equal(result.poolId, null)
  assert.equal(result.revision, 0)
  assert.equal(existsSync(join(poolDir, 'usage.sqlite')), false)
  assert.throws(() => verifyWindowsAclSync(poolDir), /Insecure Windows ACL/i)
})
