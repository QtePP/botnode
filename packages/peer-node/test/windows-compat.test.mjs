import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertNotSymlink,
  assertNotSymlinkSync,
  hardenWindowsAcl,
  hardenWindowsAclSync,
  isMainModule,
  isWindows,
  renameWithRetry,
  renameWithRetrySync,
  rmWithRetry,
  verifyWindowsAcl,
  verifyWindowsAclSync,
} from '../lib/fs-security.mjs'
import { openOrderDatabase } from '../lib/order-database.mjs'
import { readPool } from '../lib/pool.mjs'
import { resolveCommand, spawnCommand } from '../lib/win-exec.mjs'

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

test('Windows ACL harden passes verification and broad ACL fails closed', { skip: !isWindows }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-acl-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))
  const file = join(dir, 'secret.json')
  await writeFile(file, '{"ok":true}')

  hardenWindowsAclSync(dir, { isDir: true })
  verifyWindowsAclSync(dir)
  await verifyWindowsAcl(dir)

  await hardenWindowsAcl(file)
  await verifyWindowsAcl(file)
  verifyWindowsAclSync(file)

  const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')
  execFileSync(icacls, [file, '/grant', '*S-1-1-0:R'], { shell: false, windowsHide: true })
  assert.throws(() => verifyWindowsAclSync(file), /Insecure Windows ACL/i)
  await assert.rejects(() => verifyWindowsAcl(file), /Insecure Windows ACL/i)

  execFileSync(icacls, [file, '/remove:g', '*S-1-1-0'], { shell: false, windowsHide: true })
  hardenWindowsAclSync(file)
  verifyWindowsAclSync(file)
  await verifyWindowsAcl(file)
})

test('renameWithRetry and renameWithRetrySync atomically replace target files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-rename-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))

  const src1 = join(dir, 'src1.txt')
  const dst1 = join(dir, 'dst1.txt')
  await writeFile(src1, 'first')
  await writeFile(dst1, 'old')
  renameWithRetrySync(src1, dst1)
  assert.equal(await readFile(dst1, 'utf8'), 'first')

  const src2 = join(dir, 'src2.txt')
  const dst2 = join(dir, 'dst2.txt')
  await writeFile(src2, 'second')
  await writeFile(dst2, 'old')
  await renameWithRetry(src2, dst2)
  assert.equal(await readFile(dst2, 'utf8'), 'second')
})

test('assertNotSymlink and assertNotSymlinkSync reject symbolic links when supported', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'peer-node-sym-'))
  t.after(() => rmWithRetry(dir, { recursive: true, force: true }))

  const missing = join(dir, 'missing.txt')
  assert.equal(assertNotSymlinkSync(missing, { allowMissing: true }), null)
  assert.equal(await assertNotSymlink(missing, { allowMissing: true }), null)
  assert.throws(() => assertNotSymlinkSync(missing, { allowMissing: false }), { code: 'ENOENT' })

  const target = join(dir, 'target.txt')
  await writeFile(target, 'hello')
  assert.ok(assertNotSymlinkSync(target).isFile())
  assert.ok((await assertNotSymlink(dir, { expectDir: true })).isDirectory())
  assert.throws(() => assertNotSymlinkSync(target, { expectDir: true }), /Expected directory/)

  const linkPath = join(dir, 'link.txt')
  try {
    await symlink(target, linkPath)
  } catch (err) {
    if (isWindows && err?.code === 'EPERM') return
    throw err
  }
  assert.throws(() => assertNotSymlinkSync(linkPath), /Refusing symbolic link/)
  await assert.rejects(() => assertNotSymlink(linkPath), /Refusing symbolic link/)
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

  // 2. npm .cmd shim resolves directly to node + target JS script without cmd.exe.
  const scriptDir = join(dir, 'node_modules', 'demo-pkg')
  await mkdir(scriptDir, { recursive: true })
  const scriptPath = join(scriptDir, 'cli.js')
  await writeFile(scriptPath, 'console.log("ok")\n')
  const npmShim = join(dir, 'demo.cmd')
  await writeFile(
    npmShim,
    '@ECHO off\r\nSETLOCAL\r\n"%_prog%" "%dp0%\\node_modules\\demo-pkg\\cli.js" %*\r\n'
  )
  assert.deepEqual(resolveCommand('demo', env), {
    command: process.execPath,
    argsPrefix: [resolve(scriptPath)],
    viaCmd: false,
  })

  // 3. Non-node .cmd script falls back to ComSpec /d /s /c.
  const batchPath = join(dir, 'plain.cmd')
  await writeFile(batchPath, '@echo off\r\necho hello\r\n')
  assert.deepEqual(resolveCommand('plain', env), {
    command: env.ComSpec,
    argsPrefix: ['/d', '/s', '/c', batchPath],
    viaCmd: true,
  })

  // 4. Unknown command returns unchanged.
  assert.deepEqual(resolveCommand('nonexistent-peer-node-bin', env), {
    command: 'nonexistent-peer-node-bin',
    argsPrefix: [],
    viaCmd: false,
  })
})

test('verifyWindowsAcl handles Chinese directory paths and fails closed on BUILTIN\\Users ACE', { skip: !isWindows }, async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'peer-node-acl-unicode-'))
  t.after(() => rmWithRetry(baseDir, { recursive: true, force: true }))

  const chineseDir = join(baseDir, '中文路径')
  await mkdir(chineseDir, { recursive: true })
  const secretFile = join(chineseDir, '凭据.json')
  await writeFile(secretFile, '{"token":"secret"}')

  await hardenWindowsAcl(chineseDir, { isDir: true })
  await verifyWindowsAcl(chineseDir)
  verifyWindowsAclSync(chineseDir)

  await hardenWindowsAcl(secretFile)
  await verifyWindowsAcl(secretFile)
  verifyWindowsAclSync(secretFile)

  // Grant BUILTIN\Users (S-1-5-32-545) read access and verify fail-closed rejection.
  const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')
  execFileSync(icacls, [secretFile, '/grant', '*S-1-5-32-545:R'], { shell: false, windowsHide: true })
  assert.throws(() => verifyWindowsAclSync(secretFile), /Insecure Windows ACL/i)
  await assert.rejects(() => verifyWindowsAcl(secretFile), /Insecure Windows ACL/i)

  // Remove BUILTIN\Users ACE, re-harden, and verify it passes again.
  execFileSync(icacls, [secretFile, '/remove:g', '*S-1-5-32-545'], { shell: false, windowsHide: true })
  await hardenWindowsAcl(secretFile)
  await verifyWindowsAcl(secretFile)
  verifyWindowsAclSync(secretFile)
})

test('spawnCommand and resolveCommand pass spaces and & literally to .cmd in path with spaces', { skip: !isWindows }, async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'peer-node-cmd-space-'))
  t.after(() => rmWithRetry(baseDir, { recursive: true, force: true }))

  const spacedDir = join(baseDir, 'dir with spaces')
  await mkdir(spacedDir, { recursive: true })
  const cmdFile = join(spacedDir, 'echo args.cmd')
  const markerFile = join(baseDir, 'injected-marker.txt')

  // Plain .cmd (not an npm node shim) that forwards %* to node to print exact argv as JSON.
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
  assert.equal(resolved.argsPrefix[3], cmdFile)

  const literalArg = `alpha beta & echo PWNED > "${markerFile}"`
  const secondArg = 'two words & more'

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
})

test('openPool and openOrderDatabase reject pre-existing insecure directories without rewriting ACL', { skip: !isWindows }, async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'peer-node-insecure-dir-'))
  t.after(() => rmWithRetry(baseDir, { recursive: true, force: true }))

  const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')

  // 1. Pre-existing insecure directory for openOrderDatabase.
  const orderDir = join(baseDir, 'orders')
  await mkdir(orderDir, { recursive: true })
  hardenWindowsAclSync(orderDir, { isDir: true })
  execFileSync(icacls, [orderDir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], { shell: false, windowsHide: true })
  assert.throws(() => verifyWindowsAclSync(orderDir), /Insecure Windows ACL/i)

  assert.throws(() => openOrderDatabase(orderDir), /工单数据仅供当前用户访问/)
  assert.equal(existsSync(join(orderDir, 'orders.sqlite')), false)
  // ACL must remain unrewritten (still rejected).
  assert.throws(() => verifyWindowsAclSync(orderDir), /Insecure Windows ACL/i)

  // 2. Pre-existing insecure directory for openPool (exercised via readPool).
  const poolDir = join(baseDir, 'pool')
  await mkdir(poolDir, { recursive: true })
  hardenWindowsAclSync(poolDir, { isDir: true })
  execFileSync(icacls, [poolDir, '/grant', '*S-1-5-32-545:(OI)(CI)R'], { shell: false, windowsHide: true })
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
  // ACL must remain unrewritten (still rejected).
  assert.throws(() => verifyWindowsAclSync(poolDir), /Insecure Windows ACL/i)
})
