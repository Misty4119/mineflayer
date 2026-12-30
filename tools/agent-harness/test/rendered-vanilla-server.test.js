'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const test = require('node:test')
const liveVanilla = require('../examples/live-vanilla-26.4.1')
const {
  RUNTIME_ROOT,
  buildPropertiesText,
  createRunId,
  isLoopbackResourcePackUrl,
  resolveTaskPaths,
  startRenderedVanillaServer,
  validateExtraProperties
} = require('../rendered-vanilla-server')

test('rendered server run IDs are unique safe path components', () => {
  const first = createRunId()
  const second = createRunId()
  assert.match(first, /^rendered-[A-Za-z0-9-]+$/)
  assert.match(second, /^rendered-[A-Za-z0-9-]+$/)
  assert.notEqual(first, second)
  assert.equal(first.includes('..'), false)
  assert.equal(first.includes(':'), false)
})

test('resource pack URLs are restricted to local HTTP endpoints', () => {
  assert.equal(isLoopbackResourcePackUrl('http://127.0.0.1:8123/pack.zip'), true)
  assert.equal(isLoopbackResourcePackUrl('http://localhost:8123/pack.zip'), true)
  assert.equal(isLoopbackResourcePackUrl('http://[::1]:8123/pack.zip'), true)
  assert.equal(isLoopbackResourcePackUrl('https://127.0.0.1/pack.zip'), false)
  assert.equal(isLoopbackResourcePackUrl('http://example.com/pack.zip'), false)
  assert.equal(isLoopbackResourcePackUrl('http://127.0.0.1.example.com/pack.zip'), false)
  assert.equal(isLoopbackResourcePackUrl('http://user:password@localhost/pack.zip'), false)
})

test('resource-pack settings require local URL, matching SHA-1, and bounded text', () => {
  const sha1 = 'a'.repeat(40)
  assert.deepEqual(validateExtraProperties({
    'resource-pack': 'http://127.0.0.1:8123/pack.zip',
    'resource-pack-sha1': sha1,
    'require-resource-pack': false,
    'resource-pack-prompt': '{"text":"Local visual QA"}',
    'resource-pack-id': '88888888-8888-4888-8888-888888888888'
  }), {
    'resource-pack': 'http://127.0.0.1:8123/pack.zip',
    'resource-pack-sha1': sha1,
    'require-resource-pack': 'false',
    'resource-pack-prompt': '{"text":"Local visual QA"}',
    'resource-pack-id': '88888888-8888-4888-8888-888888888888'
  })
  assert.throws(() => validateExtraProperties({ 'resource-pack': 'https://example.com/pack.zip', 'resource-pack-sha1': sha1 }), /only to localhost/)
  assert.throws(() => validateExtraProperties({ 'resource-pack': 'http://localhost/pack.zip' }), /40-character SHA-1/)
  assert.throws(() => validateExtraProperties({ 'resource-pack-sha1': sha1 }), /cannot be set without resource-pack/)
  assert.throws(() => validateExtraProperties({ 'resource-pack': 'http://localhost/p.zip', 'resource-pack-sha1': sha1, 'require-resource-pack': 'sometimes' }), /true or false/)
  assert.throws(() => validateExtraProperties({ 'resource-pack-prompt': 'line one\nline two' }), /invalid or oversized/)
})

test('fixture properties keep server binding and offline mode fixed', () => {
  const text = buildPropertiesText(25567, {
    'resource-pack': 'http://localhost:8123/test.zip',
    'resource-pack-sha1': 'b'.repeat(40),
    'require-resource-pack': false
  })
  assert.match(text, /server-ip=127\.0\.0\.1/)
  assert.match(text, /server-port=25567/)
  assert.match(text, /online-mode=false/)
  assert.match(text, /resource-pack=http:\/\/localhost:8123\/test\.zip/)
  assert.match(text, /require-resource-pack=false/)
  assert.throws(() => buildPropertiesText(25567, { 'server-ip': '0.0.0.0' }), /not allowed/)
  assert.throws(() => buildPropertiesText(25567, { 'server-port': 25568 }), /not allowed/)
  assert.throws(() => buildPropertiesText(0), /server port/)
})

test('debug resource-pack commands require an explicit boolean and do not accept extra JVM arguments', () => {
  const base = liveVanilla.buildServerJvmArgs('F:\\qa\\java-temp')
  const debug = liveVanilla.buildServerJvmArgs('F:\\qa\\java-temp', { enableDebugServerPackCommand: true })
  assert.equal(base.includes('-DMC_DEBUG_DEV_COMMANDS=true'), false)
  assert.equal(base.includes('-DMC_DEBUG_ENABLED=true'), false)
  assert.equal(debug.filter(argument => argument === '-DMC_DEBUG_ENABLED=true').length, 1)
  assert.equal(debug.filter(argument => argument === '-DMC_DEBUG_DEV_COMMANDS=true').length, 1)
  assert.throws(() => liveVanilla.buildServerJvmArgs('F:\\qa\\java-temp', { enableDebugServerPackCommand: 'true' }), /must be a boolean/)
  assert.throws(() => liveVanilla.buildServerJvmArgs('F:\\qa\\java-temp', { args: ['-Duser.home=elsewhere'] }), /unknown server JVM option/)
})

test('runtime directory is the task-local isolated server root', () => {
  assert.equal(RUNTIME_ROOT, path.win32.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime', 'rendered-vanilla-26.4.1'))
})

test('portable root resolution supports source worktrees, copied bundles, and E/F overrides', () => {
  const source = resolveTaskPaths({
    env: {},
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  })
  assert.equal(source.taskRoot, 'F:\\Mineflayer-Development\\rc2')
  assert.equal(source.serverDirectory, 'F:\\Mineflayer-Development\\servers\\vanilla-26.4.1')
  assert.equal(source.sourceKind, 'source-worktree')

  const bundle = resolveTaskPaths({
    env: {},
    repositoryRoot: 'E:\\qa\\Mineflayer-Bundle\\project',
    existsSync: candidate => candidate === 'E:\\qa\\Mineflayer-Bundle\\bundle-manifest.json'
  })
  assert.equal(bundle.taskRoot, 'E:\\qa\\Mineflayer-Bundle')
  assert.equal(bundle.serverDirectory, 'E:\\qa\\Mineflayer-Bundle\\servers\\vanilla-26.4.1')
  assert.equal(bundle.sourceKind, 'portable-bundle')

  const configured = resolveTaskPaths({
    env: {
      MINEFLAYER_AGENT_TASK_ROOT: 'E:\\qa\\acceptance-root',
      MC_SERVER_JAR_DIR: 'F:\\shared\\vanilla-26.4.1'
    },
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  })
  assert.equal(configured.taskRoot, 'E:\\qa\\acceptance-root')
  assert.equal(configured.serverDirectory, 'F:\\shared\\vanilla-26.4.1')
  assert.equal(configured.runtimeRoot, path.win32.join(configured.taskRoot, 'agent-harness-runtime', 'live-vanilla-26.4.1'))
})

test('portable root resolution rejects drive roots, non-E/F paths, and traversal', () => {
  for (const taskRoot of ['E:\\', 'F:\\', 'C:\\qa\\root', '\\\\server\\share\\root', 'E:\\qa\\..\\escape']) {
    assert.throws(() => resolveTaskPaths({
      env: { MINEFLAYER_AGENT_TASK_ROOT: taskRoot },
      repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
    }), /E: or F:|drive root|unsafe path/)
  }
  assert.throws(() => resolveTaskPaths({
    env: { MC_SERVER_JAR_DIR: 'C:\\servers\\vanilla' },
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  }), /E: or F:/)
  assert.throws(() => resolveTaskPaths({
    env: { MC_SERVER_JAR_DIR: 'E:\\' },
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  }), /drive root/)
})

test('rendered session and Vanilla server use the same resolved task root', () => {
  const clientRunner = require('../examples/rendered-client-26.4.1')
  assert.equal(clientRunner.TASK_ROOT, liveVanilla.TASK_ROOT)
  assert.equal(RUNTIME_ROOT, path.win32.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime', 'rendered-vanilla-26.4.1'))
  assert.equal(typeof startRenderedVanillaServer, 'function')
})

test('selected task roots reject reparse paths and output escapes', async () => {
  await fs.mkdir(path.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime'), { recursive: true })
  const base = await fs.mkdtemp(path.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime', 'root-safety-test-'))
  const target = path.join(base, 'real-target')
  const junction = path.join(base, 'junction')
  try {
    await fs.mkdir(target)
    await fs.symlink(target, junction, 'junction')
    await assert.rejects(liveVanilla.verifyTaskRoot(path.join(junction, 'selected-root')), /symlink\/reparse point|resolves unexpectedly/)
    await assert.rejects(liveVanilla.verifyServerPreconditions(junction), /symlink\/reparse point|resolves unexpectedly/)
    await liveVanilla.verifyTaskRoot(base)
    await assert.rejects(liveVanilla.ensureSafeDirectory(path.join(base, '..', 'outside-selected-root'), { createMissing: true }), /escaped the canonical task root/)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('server preflight rejects an unapproved jar in an E/F server directory', async () => {
  await fs.mkdir(path.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime'), { recursive: true })
  const base = await fs.mkdtemp(path.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime', 'jar-digest-test-'))
  const jarDirectory = path.join(base, 'vanilla-26.4.1')
  try {
    await fs.mkdir(jarDirectory)
    await fs.writeFile(path.join(jarDirectory, 'server-26.4.1.jar'), 'not the approved server jar', { flag: 'wx' })
    await fs.writeFile(path.join(jarDirectory, 'eula.txt'), 'eula=true\n', { flag: 'wx' })
    await assert.rejects(liveVanilla.verifyServerPreconditions(jarDirectory), /SHA-1 mismatch/)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
})
