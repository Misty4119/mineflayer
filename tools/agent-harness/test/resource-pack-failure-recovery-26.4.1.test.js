'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  VERSION,
  DEFAULT_PACK_ID,
  wrongSha1,
  assertAllowedVersion,
  validateConfig,
  eventsForPack,
  hasResponseActions,
  validatePackIdentity,
  runScenario,
  runResourcePackFailureRecovery,
  parseArgs
} = require('../examples/resource-pack-failure-recovery-26.4.1')

function makeConfig (overrides = {}) {
  return {
    run: true,
    version: VERSION,
    outputRoot: 'agent-harness-runtime/resource-pack-failure-recovery',
    timeoutMs: 10000,
    bridgeReadyTimeoutMs: 10000,
    requestTimeoutMs: 1000,
    pollIntervalMs: 10,
    ...overrides
  }
}

function makeDependencies (statusForSession, requestCountForKind = kind => (kind === 'prompt-decline' ? 0 : 1)) {
  const startedServerPolicies = []
  const keyboardActions = []
  const stoppedServers = []
  const closedClients = []
  const closedPackServers = []
  const offlineUsernames = []
  let nextBridgePort = 41000
  return {
    startedServerPolicies,
    keyboardActions,
    stoppedServers,
    closedClients,
    closedPackServers,
    offlineUsernames,
    env: { MC_TEST_VERSIONS: VERSION },
    allocateBridgePort: async () => ++nextBridgePort,
    createRunId: () => 'resource-pack-failure-recovery-unit-test',
    createServerRunId: () => 'rendered-resource-pack-test',
    verifyTaskRoot: async () => {},
    ensureSafeDirectory: async (target, { createMissing, exclusiveLeaf } = {}) => {
      if (!createMissing) throw new Error('unit fixture expected directory creation')
      if (exclusiveLeaf) await fs.mkdir(target)
      else await fs.mkdir(target, { recursive: true })
    },
    createFixture: () => ({
      filePath: 'synthetic-resource-pack.zip',
      sha1: 'a'.repeat(40),
      sizeBytes: 96,
      resourcePackFormat: '104.0'
    }),
    serveFixture: async (fixture, options) => {
      assert.equal(fixture.sha1, 'a'.repeat(40))
      assert.deepEqual(options, undefined)
      let count = 0
      const kind = startedServerPolicies.length === 0 ? 'checksum-failure' : startedServerPolicies.length === 1 ? 'prompt-decline' : 'valid-pack-recovery'
      count = requestCountForKind(kind)
      return {
        url: 'http://127.0.0.1:43121/resource-pack.zip',
        getRequestCount: () => count,
        close: async () => { closedPackServers.push(kind) }
      }
    },
    startServer: async options => {
      const kind = startedServerPolicies.length === 0 ? 'checksum-failure' : startedServerPolicies.length === 1 ? 'prompt-decline' : 'valid-pack-recovery'
      startedServerPolicies.push(kind)
      assert.equal(options.extraProperties['resource-pack'], 'http://127.0.0.1:43121/resource-pack.zip')
      assert.equal(options.extraProperties['require-resource-pack'], 'false')
      return {
        runId: options.runId,
        host: '127.0.0.1',
        port: 25565 + startedServerPolicies.length,
        jarSha1: 'b'.repeat(40),
        jarSizeBytes: 100,
        startedAt: new Date(0).toISOString(),
        stop: async () => {
          stoppedServers.push(kind)
          return { stopped: true, runDirectoryRemoved: true, exitCode: 0 }
        }
      }
    },
    createSession: async options => {
      const kind = startedServerPolicies.at(-1)
      assert.equal(options.serverPackPolicy, kind === 'prompt-decline' ? 'prompt' : 'enabled')
      offlineUsernames.push(options.offlineUsername)
      const session = {
        clientId: options.clientId,
        username: options.offlineUsername,
        uuid: `offline-uuid:${options.offlineUsername}`,
        gameDir: path.join(os.tmpdir(), 'mineflayer-pack-recovery-client', options.clientId, String(options.bridgePort)),
        bridgePort: options.bridgePort,
        status: async () => statusForSession(kind),
        keyboard: async action => { keyboardActions.push({ kind, ...action }) },
        close: async () => {
          closedClients.push(kind)
          return { forced: false, exitCode: 0 }
        }
      }
      return session
    },
    waitForStatus: async (session, predicate, options) => {
      assert.ok(Number.isSafeInteger(options.timeoutMs))
      const value = await session.status()
      assert.equal(predicate(value), true, `synthetic status did not satisfy ${options.label}`)
      return value
    }
  }
}

function statusFor (packId, actions, { state = 'none', connected = true, screen = null, screenTitle = null, active = false } = {}) {
  return {
    connected,
    screen,
    screenTitle,
    resourcePack: {
      state,
      activeServerPackIds: active ? [`server/00000000/00000000-0000-4000-8000-${packId.slice(-12)}`] : [],
      events: actions.map((status, index) => ({ sequence: index + 1, type: 'response', id: packId, status }))
    }
  }
}

test('version and CLI gates require explicit opt-in and exact 26.4.1 allowlisting', () => {
  assert.equal(assertAllowedVersion('26.4.1', { MC_TEST_VERSIONS: '26.4.1' }), true)
  assert.throws(() => assertAllowedVersion('26.4', { MC_TEST_VERSIONS: '26.4.1' }), /only Minecraft 26\.4\.1/)
  assert.throws(() => assertAllowedVersion('26.4.1', { MC_TEST_VERSIONS: '26.4.1,26.4' }), /set MC_TEST_VERSIONS=26\.4\.1 explicitly/)
  assert.throws(() => validateConfig(makeConfig({ run: false }), { env: { MC_TEST_VERSIONS: VERSION } }), /explicitly opt in/)
  assert.throws(() => validateConfig(makeConfig({ version: '26.4' }), { env: { MC_TEST_VERSIONS: VERSION } }), /only Minecraft 26\.4\.1/)
  assert.throws(() => parseArgs([]), /use --run/)
  assert.throws(() => parseArgs(['--run']), /--config is required/)
  assert.deepEqual(parseArgs(['--run', '--config', 'probe.json']), { run: true, configPath: path.resolve('probe.json'), backgroundMode: null, help: false })
  assert.deepEqual(parseArgs(['--run', '--config', 'probe.json', '--background']), { run: true, configPath: path.resolve('probe.json'), backgroundMode: true, help: false })
  assert.throws(() => parseArgs(['--run', '--config', 'probe.json', '--background', '--foreground']), /cannot be used together/)
  assert.throws(() => validateConfig(makeConfig({ backgroundMode: 'yes' }), { env: { MC_TEST_VERSIONS: VERSION } }), /backgroundMode must be a boolean/)
})

test('background failure-recovery clients stay unfocused and fail closed on focus loss', async () => {
  const taskRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-pack-background-'))
  try {
    const activeStatus = {
      ...statusFor(DEFAULT_PACK_ID, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'], { state: 'active', active: true }),
      backgroundModeEnabled: true,
      nativeWindowFocused: false,
      nativeWindowFocusable: false
    }
    const dependencies = makeDependencies(() => activeStatus)
    let sessionOptions
    const createSession = dependencies.createSession
    dependencies.createSession = async options => {
      sessionOptions = options
      return await createSession(options)
    }
    const config = validateConfig(makeConfig({ backgroundMode: true }), { env: dependencies.env, taskRoot, repositoryRoot: path.resolve(__dirname, '../../..') })
    const report = await runScenario('valid-pack-recovery', config, path.join(taskRoot, 'run'), dependencies)
    assert.equal(report.status, 'passed', JSON.stringify(report))
    assert.equal(sessionOptions.backgroundMode, true)
    assert.deepEqual(report.connected.background, { enabled: true, nativeWindowFocused: false, nativeWindowFocusable: false })
    assert.deepEqual(report.recovery.background, { enabled: true, nativeWindowFocused: false, nativeWindowFocusable: false })

    const focusedDependencies = makeDependencies(() => ({ ...activeStatus, nativeWindowFocused: true }))
    const focusedConfig = validateConfig(makeConfig({ backgroundMode: true }), { env: focusedDependencies.env, taskRoot, repositoryRoot: path.resolve(__dirname, '../../..') })
    const focusedReport = await runScenario('valid-pack-recovery', focusedConfig, path.join(taskRoot, 'focused-run'), focusedDependencies)
    assert.equal(focusedReport.status, 'failed')
    assert.match(focusedReport.error.message, /unfocused and non-focusable/)
  } finally {
    await fs.rm(taskRoot, { recursive: true, force: true })
  }
})

test('wrong checksum is a valid distinct SHA-1 and event helpers match the exact pack', () => {
  const expected = 'a'.repeat(40)
  const wrong = wrongSha1(expected)
  assert.match(wrong, /^[a-f0-9]{40}$/)
  assert.notEqual(wrong, expected)
  const state = statusFor(DEFAULT_PACK_ID, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'], { state: 'active', active: true })
  assert.equal(eventsForPack(state, DEFAULT_PACK_ID).length, 3)
  assert.equal(hasResponseActions(state, DEFAULT_PACK_ID, ['ACCEPTED', 'SUCCESSFULLY_LOADED']), true)
  assert.equal(hasResponseActions(state, '00000000-0000-4000-8000-000000000099', ['ACCEPTED']), false)
  assert.equal(validatePackIdentity(state, DEFAULT_PACK_ID), true)
  assert.throws(() => wrongSha1('bad'), /40-character SHA-1/)
})

test('scenario runner distinguishes failed checksum, prompt DECLINED, and valid-pack recovery', async () => {
  const taskRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-pack-recovery-'))
  try {
    let promptStatusCalls = 0
    const statusForSession = kind => {
      if (kind === 'checksum-failure') return statusFor(DEFAULT_PACK_ID, ['FAILED_DOWNLOAD'])
      if (kind === 'prompt-decline') {
        promptStatusCalls++
        if (promptStatusCalls === 1) return statusFor(DEFAULT_PACK_ID, [], { connected: false, screen: 'net.minecraft.client.gui.screens.ConfirmScreen', screenTitle: 'Do you want to download the resource pack?' })
        if (promptStatusCalls === 2) return statusFor(DEFAULT_PACK_ID, ['DECLINED'], { connected: false })
        return statusFor(DEFAULT_PACK_ID, ['DECLINED'])
      }
      return statusFor(DEFAULT_PACK_ID, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'], { state: 'active', active: true })
    }
    const dependencies = makeDependencies(statusForSession)
    const config = validateConfig(makeConfig(), { env: dependencies.env, taskRoot, repositoryRoot: path.resolve(__dirname, '../../..') })
    const failure = await runScenario('checksum-failure', config, path.join(taskRoot, 'run'), dependencies)
    const decline = await runScenario('prompt-decline', config, path.join(taskRoot, 'run'), dependencies)
    const recovery = await runScenario('valid-pack-recovery', config, path.join(taskRoot, 'run'), {
      ...dependencies,
      recoveryIdentity: failure.connected
    })
    assert.equal(failure.status, 'passed', JSON.stringify(failure))
    assert.equal(failure.failure.action, 'FAILED_DOWNLOAD')
    assert.equal(failure.failure.connectedAfterFailure, true)
    assert.equal(failure.failure.activePack, false)
    assert.equal(decline.status, 'passed', JSON.stringify(decline))
    assert.equal(decline.decline.action, 'DECLINED')
    assert.equal(decline.prompt.screen, 'net.minecraft.client.gui.screens.ConfirmScreen')
    assert.equal(decline.decline.requestCount, 0)
    assert.equal(decline.decline.connectedAfterDecline, true)
    assert.equal(decline.decline.activePack, false)
    assert.deepEqual(dependencies.keyboardActions, [{ kind: 'prompt-decline', key: 'ESCAPE', action: 'tap' }])
    assert.equal(recovery.status, 'passed', JSON.stringify(recovery))
    assert.deepEqual(new Set(recovery.recovery.actions), new Set(['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED']))
    assert.equal(recovery.recovery.activeServerPackIds.length, 1)
    assert.equal(recovery.connected.username, failure.connected.username)
    assert.equal(recovery.connected.uuid, failure.connected.uuid)
    assert.notEqual(recovery.connected.clientId, failure.connected.clientId)
    assert.notEqual(recovery.connected.gameDir, failure.connected.gameDir)
    assert.notEqual(recovery.connected.bridgePort, failure.connected.bridgePort)
    assert.deepEqual(dependencies.stoppedServers, ['checksum-failure', 'prompt-decline', 'valid-pack-recovery'])
    assert.deepEqual(dependencies.closedClients, ['checksum-failure', 'prompt-decline', 'valid-pack-recovery'])
    assert.deepEqual(dependencies.closedPackServers, ['checksum-failure', 'prompt-decline', 'valid-pack-recovery'])
    assert.equal(dependencies.offlineUsernames.length, 3)
    for (const username of dependencies.offlineUsernames) {
      assert.ok(username.length >= 3 && username.length <= 16, `offline username length was invalid: ${username}`)
      assert.match(username, /^[A-Za-z0-9_]+$/)
    }
  } finally {
    await fs.rm(taskRoot, { recursive: true, force: true })
  }
})

test('end-to-end orchestration stops after a failed checksum and writes a bounded result report', async () => {
  const taskRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-pack-recovery-run-'))
  try {
    const dependencies = makeDependencies(kind => {
      if (kind === 'checksum-failure') return statusFor(DEFAULT_PACK_ID, ['FAILED_DOWNLOAD'])
      if (kind === 'prompt-decline') return statusFor(DEFAULT_PACK_ID, ['DECLINED'], { screen: 'ConfirmScreen', screenTitle: 'Resource Pack' })
      return statusFor(DEFAULT_PACK_ID, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'], { state: 'active', active: true })
    })
    dependencies.createRunId = () => 'resource-pack-failure-recovery-test-run'
    const report = await runResourcePackFailureRecovery(makeConfig(), {
      ...dependencies,
      taskRoot,
      repositoryRoot: path.resolve(__dirname, '../../..')
    })
    assert.equal(report.status, 'passed', JSON.stringify(report))
    assert.equal(report.scenarios.failure.status, 'passed')
    assert.equal(report.scenarios.promptDecline.status, 'passed')
    assert.equal(report.scenarios.recovery.status, 'passed')
    assert.deepEqual(report.identityLinkage, {
      reusedFailedOfflineUsername: true,
      reusedOfflineUuid: true,
      freshClientId: true,
      freshGameDirectory: true,
      freshBridgePort: true,
      failedIdentity: report.identityLinkage.failedIdentity,
      recoveryIdentity: report.identityLinkage.recoveryIdentity
    })
    assert.equal(report.identityLinkage.failedIdentity.username, report.identityLinkage.recoveryIdentity.username)
    assert.notEqual(report.identityLinkage.failedIdentity.clientId, report.identityLinkage.recoveryIdentity.clientId)
    assert.notEqual(report.identityLinkage.failedIdentity.gameDir, report.identityLinkage.recoveryIdentity.gameDir)
    assert.notEqual(report.identityLinkage.failedIdentity.bridgePort, report.identityLinkage.recoveryIdentity.bridgePort)
    const written = JSON.parse(await fs.readFile(report.resultsPath, 'utf8'))
    assert.equal(written.status, 'passed')
    assert.equal(written.authMode, 'offline-synthetic-identities')
  } finally {
    await fs.rm(taskRoot, { recursive: true, force: true })
  }
})
