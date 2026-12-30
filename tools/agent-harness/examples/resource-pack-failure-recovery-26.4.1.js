'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const renderedClient = require('./rendered-client-26.4.1')
const { TASK_ROOT, startRenderedVanillaServer, createRunId } = require('../rendered-vanilla-server')
const { createResourcePackFixture, serveResourcePackFixture } = require('../resource-pack-fixture')
const { createRenderedClientSession } = require('../rendered-client-session')

const VERSION = '26.4.1'
const DEFAULT_OUTPUT_ROOT = 'agent-harness-runtime/resource-pack-failure-recovery'
const DEFAULT_PACK_ID = '00000000-0000-4000-8000-000000000042'
const RESOURCE_PACK_SUCCESS_ACTIONS = new Set(['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'])
const ALLOWED_CONFIG_KEYS = new Set([
  'run',
  'version',
  'outputRoot',
  'bridgeJarPath',
  'javaPath',
  'minecraftRoot',
  'timeoutMs',
  'bridgeReadyTimeoutMs',
  'requestTimeoutMs',
  'pollIntervalMs',
  'resolution',
  'backgroundMode',
  'resourcePackId'
])

function isWithin (root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function wrongSha1 (expectedSha1) {
  if (typeof expectedSha1 !== 'string' || !/^[a-f0-9]{40}$/i.test(expectedSha1)) {
    throw new TypeError('expectedSha1 must be a 40-character SHA-1 digest')
  }
  const alternate = expectedSha1[0].toLowerCase() === '0' ? '1'.repeat(40) : '0'.repeat(40)
  if (alternate.toLowerCase() === expectedSha1.toLowerCase()) throw new Error('could not create a distinct fixture SHA-1')
  return alternate
}

function assertAllowedVersion (version, env = process.env) {
  if (version !== VERSION) throw new Error(`only Minecraft ${VERSION} is allowed for this example`)
  if (env.MC_TEST_VERSIONS !== VERSION) {
    throw new Error(`set MC_TEST_VERSIONS=${VERSION} explicitly before running this example`)
  }
  return true
}

function validateConfig (input, { env = process.env, taskRoot = TASK_ROOT, repositoryRoot = path.resolve(__dirname, '../../..') } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('config must be a JSON object')
  for (const key of Object.keys(input)) if (!ALLOWED_CONFIG_KEYS.has(key)) throw new Error(`unknown config property: ${key}`)
  if (input.run !== true) throw new Error('set run to true to explicitly opt in to the isolated Vanilla client/server test')
  assertAllowedVersion(input.version, env)
  if (input.minecraftRoot !== undefined && (typeof input.minecraftRoot !== 'string' || input.minecraftRoot.trim() === '')) {
    throw new TypeError('minecraftRoot must be a non-empty local path when provided')
  }
  if (input.backgroundMode !== undefined && typeof input.backgroundMode !== 'boolean') throw new TypeError('backgroundMode must be a boolean')
  if (input.resourcePackId !== undefined && (typeof input.resourcePackId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.resourcePackId))) {
    throw new TypeError('resourcePackId must be a UUID')
  }

  const clientConfig = renderedClient.validateConfig({
    outputRoot: input.outputRoot || DEFAULT_OUTPUT_ROOT,
    bridgeJarPath: input.bridgeJarPath,
    javaPath: input.javaPath,
    minecraftRoot: input.minecraftRoot,
    timeoutMs: input.timeoutMs,
    bridgeReadyTimeoutMs: input.bridgeReadyTimeoutMs,
    requestTimeoutMs: input.requestTimeoutMs,
    pollIntervalMs: input.pollIntervalMs,
    resolution: input.resolution,
    backgroundMode: input.backgroundMode ?? false
  }, { taskRoot, repositoryRoot })
  return Object.freeze({
    version: VERSION,
    run: true,
    resourcePackId: input.resourcePackId || DEFAULT_PACK_ID,
    ...clientConfig
  })
}

function eventsForPack (status, packId) {
  const events = status?.resourcePack?.events
  if (!Array.isArray(events)) return []
  return events.filter(event => event && event.id === packId && event.type === 'response' && typeof event.status === 'string')
}

function hasResponseActions (status, packId, actions) {
  const observed = new Set(eventsForPack(status, packId).map(event => event.status))
  for (const action of actions) if (!observed.has(action)) return false
  return true
}

function validatePackIdentity (status, packId) {
  const ids = status?.resourcePack?.activeServerPackIds
  return Array.isArray(ids) && ids.some(id => typeof id === 'string' && id.endsWith(packId))
}

function backgroundStatus (status) {
  return {
    enabled: status?.backgroundModeEnabled === true,
    nativeWindowFocused: status?.nativeWindowFocused ?? null,
    nativeWindowFocusable: status?.nativeWindowFocusable ?? null
  }
}

function requireBackgroundStatus (status, enabled, label) {
  if (!enabled) return
  if (status?.backgroundModeEnabled !== true || status.nativeWindowFocused !== false || status.nativeWindowFocusable !== false) {
    throw new Error(`${label} was not verified as unfocused and non-focusable in background mode`)
  }
}

async function createAndServeFixture (runDirectory, dependencies) {
  const createFixture = dependencies.createFixture || createResourcePackFixture
  const serveFixture = dependencies.serveFixture || serveResourcePackFixture
  const fixture = createFixture({ outputRoot: path.join(runDirectory, 'resource-pack-fixture') })
  const server = await serveFixture(fixture)
  return { fixture, server }
}

async function closeScenarioResources (scenario, report, dependencies) {
  if (scenario.client) {
    try {
      const result = await scenario.client.close()
      report.cleanup.client = { clientId: scenario.client.clientId, ...result }
      if (result.forced === true || !Number.isInteger(result.exitCode) || result.exitCode !== 0) {
        report.cleanup.client.ok = false
      } else {
        report.cleanup.client.ok = true
      }
    } catch (error) {
      report.cleanup.client = { ok: false, clientId: scenario.client.clientId, error: error.message }
    }
  }
  if (scenario.server) {
    try {
      const result = await scenario.server.stop()
      report.cleanup.server = result
      if (result.stopped !== true || result.runDirectoryRemoved !== true) report.cleanup.server.ok = false
      else report.cleanup.server.ok = true
    } catch (error) {
      report.cleanup.server = { ok: false, error: error.message }
    }
  }
  if (scenario.packServer) {
    try {
      await scenario.packServer.close()
      report.cleanup.resourcePackServer = { ok: true, getRequestCount: scenario.packServer.getRequestCount() }
    } catch (error) {
      report.cleanup.resourcePackServer = { ok: false, error: error.message }
    }
  }
}

async function runScenario (kind, config, runDirectory, dependencies) {
  const scenario = { client: null, server: null, packServer: null }
  const report = {
    kind,
    status: 'running',
    startedAt: new Date().toISOString(),
    packId: config.resourcePackId,
    cleanup: { client: null, server: null, resourcePackServer: null },
    error: null
  }
  try {
    const { fixture, server: packServer } = await createAndServeFixture(path.join(runDirectory, kind), dependencies)
    scenario.packServer = packServer
    const configuredSha1 = kind === 'checksum-failure' ? wrongSha1(fixture.sha1) : fixture.sha1
    report.pack = {
      format: fixture.resourcePackFormat,
      sizeBytes: fixture.sizeBytes,
      sha1: fixture.sha1,
      configuredSha1,
      expectedChecksumMatches: configuredSha1 === fixture.sha1,
      localUrl: packServer.url
    }

    const startServer = dependencies.startServer || startRenderedVanillaServer
    const createSession = dependencies.createSession || createRenderedClientSession
    const waitForStatus = dependencies.waitForStatus || renderedClient.waitForStatus
    const serverRunId = (dependencies.createServerRunId || createRunId)()
    scenario.server = await startServer({
      runId: serverRunId,
      extraProperties: {
        'resource-pack': packServer.url,
        'resource-pack-sha1': configuredSha1,
        'resource-pack-id': config.resourcePackId,
        'require-resource-pack': 'false'
      },
      enableDebugServerPackCommand: false,
      signal: dependencies.signal
    })
    report.server = {
      runId: scenario.server.runId,
      host: scenario.server.host,
      port: scenario.server.port,
      jarSha1: scenario.server.jarSha1,
      jarSizeBytes: scenario.server.jarSizeBytes,
      startedAt: scenario.server.startedAt
    }

    const serverPackPolicy = kind === 'prompt-decline' ? 'prompt' : 'enabled'
    const usernamePrefix = kind === 'checksum-failure'
      ? 'PFail'
      : kind === 'prompt-decline'
        ? 'PDecline'
        : 'PRcvry'
    const recoveryIdentity = kind === 'valid-pack-recovery' ? dependencies.recoveryIdentity : null
    const offlineUsername = recoveryIdentity?.username || `${usernamePrefix}${crypto.randomBytes(4).toString('hex')}`
    const clientIdPrefix = kind === 'checksum-failure' ? 'fail' : kind === 'prompt-decline' ? 'decline' : 'retry'
    const allocateBridgePort = dependencies.allocateBridgePort
    if (typeof allocateBridgePort !== 'function') throw new TypeError('allocateBridgePort dependency is required for isolated client identity separation')
    const bridgePort = await allocateBridgePort()
    scenario.client = await createSession({
      outputRoot: path.join(runDirectory, kind, 'clients'),
      bridgeJarPath: config.bridgeJarPath,
      javaPath: config.javaPath,
      minecraftRoot: config.minecraftRoot,
      clientId: `pack-${clientIdPrefix}-${crypto.randomBytes(5).toString('hex')}`,
      bridgePort,
      offlineUsername,
      serverPackPolicy,
      backgroundMode: config.backgroundMode,
      localServer: { host: scenario.server.host, port: scenario.server.port },
      resolution: config.resolution,
      bridgeReadyTimeoutMs: config.bridgeReadyTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs
    })

    const waitForConnectedStatus = async () => {
      const connectedStatus = await waitForStatus(scenario.client, value => value.connected === true, {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal: dependencies.signal,
        label: `${kind} client to connect to isolated Vanilla ${VERSION}`
      })
      requireBackgroundStatus(connectedStatus, config.backgroundMode, `${kind} connected client`)
      report.connected = {
        username: scenario.client.username,
        uuid: scenario.client.uuid,
        clientId: scenario.client.clientId,
        gameDir: scenario.client.gameDir,
        bridgePort: scenario.client.bridgePort,
        connected: connectedStatus.connected === true,
        background: backgroundStatus(connectedStatus)
      }
      return connectedStatus
    }

    if (kind === 'checksum-failure') {
      await waitForConnectedStatus()
      const failedStatus = await waitForStatus(scenario.client, value =>
        value.connected === true && eventsForPack(value, config.resourcePackId).some(event => event.status === 'FAILED_DOWNLOAD'), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal: dependencies.signal,
        label: 'client to report FAILED_DOWNLOAD for the deliberately incorrect resource-pack SHA-1'
      })
      requireBackgroundStatus(failedStatus, config.backgroundMode, 'checksum failure response')
      report.failure = {
        observed: true,
        action: 'FAILED_DOWNLOAD',
        requestCount: packServer.getRequestCount(),
        connectedAfterFailure: failedStatus.connected === true,
        activePack: validatePackIdentity(failedStatus, config.resourcePackId),
        background: backgroundStatus(failedStatus),
        events: eventsForPack(failedStatus, config.resourcePackId)
      }
      if (report.failure.requestCount < 1) throw new Error('the client reported a checksum failure without fetching the local resource pack')
      if (!report.failure.connectedAfterFailure) throw new Error('the optional pack checksum failure disconnected the client')
      if (report.failure.activePack) throw new Error('the client activated a resource pack whose expected SHA-1 was wrong')
    } else if (kind === 'prompt-decline') {
      const promptStatus = await waitForStatus(scenario.client, value =>
        /(?:ConfirmScreen|resource.?pack|server.?pack)/i.test(`${value.screen || ''} ${value.screenTitle || ''}`), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal: dependencies.signal,
        label: 'client to show the optional resource-pack prompt before rejection'
      })
      requireBackgroundStatus(promptStatus, config.backgroundMode, 'resource-pack prompt')
      report.prompt = {
        screen: promptStatus.screen,
        screenTitle: promptStatus.screenTitle,
        background: backgroundStatus(promptStatus)
      }
      await scenario.client.keyboard({ key: 'ESCAPE', action: 'tap' })
      const declinedStatus = await waitForStatus(scenario.client, value =>
        eventsForPack(value, config.resourcePackId).some(event => event.status === 'DECLINED'), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal: dependencies.signal,
        label: 'client to send a DECLINED response after dismissing the optional pack prompt'
      })
      requireBackgroundStatus(declinedStatus, config.backgroundMode, 'resource-pack decline response')
      const connectedStatus = await waitForConnectedStatus()
      report.decline = {
        observed: true,
        action: 'DECLINED',
        requestCount: packServer.getRequestCount(),
        connectedAfterDecline: connectedStatus.connected === true,
        activePack: validatePackIdentity(declinedStatus, config.resourcePackId),
        background: backgroundStatus(declinedStatus),
        events: eventsForPack(declinedStatus, config.resourcePackId)
      }
      if (report.decline.requestCount !== 0) throw new Error('the client downloaded the resource pack before an explicit prompt decline')
      if (!report.decline.connectedAfterDecline) throw new Error('the prompt decline disconnected the client')
      if (report.decline.activePack) throw new Error('the client activated a resource pack after reporting DECLINED')
    } else {
      await waitForConnectedStatus()
      const activeStatus = await waitForStatus(scenario.client, value =>
        value.connected === true && value.resourcePack?.state === 'active' &&
        validatePackIdentity(value, config.resourcePackId) &&
        hasResponseActions(value, config.resourcePackId, RESOURCE_PACK_SUCCESS_ACTIONS), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal: dependencies.signal,
        label: 'fresh client to download, validate, apply, and report the correct local resource pack'
      })
      requireBackgroundStatus(activeStatus, config.backgroundMode, 'valid-pack recovery response')
      report.recovery = {
        observed: true,
        actions: eventsForPack(activeStatus, config.resourcePackId).map(event => event.status),
        requestCount: packServer.getRequestCount(),
        connected: activeStatus.connected === true,
        state: activeStatus.resourcePack.state,
        activeServerPackIds: activeStatus.resourcePack.activeServerPackIds,
        background: backgroundStatus(activeStatus),
        events: eventsForPack(activeStatus, config.resourcePackId)
      }
      if (report.recovery.requestCount !== 1) throw new Error(`expected one resource-pack recovery download, observed ${report.recovery.requestCount}`)
    }
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = { name: error.name || 'Error', message: error.message, code: error.code || null }
  } finally {
    report.endedAt = new Date().toISOString()
    await closeScenarioResources(scenario, report, dependencies)
    if (Object.values(report.cleanup).some(value => value?.ok !== true)) report.status = 'failed'
  }
  return report
}

async function runResourcePackFailureRecovery (input, dependencies = {}) {
  const config = validateConfig(input, {
    env: dependencies.env || process.env,
    taskRoot: dependencies.taskRoot || TASK_ROOT,
    repositoryRoot: dependencies.repositoryRoot || path.resolve(__dirname, '../../..')
  })
  const createRunIdImpl = dependencies.createRunId || (() => `resource-pack-failure-recovery-${Date.now()}-${process.pid}-${crypto.randomBytes(5).toString('hex')}`)
  const runId = createRunIdImpl()
  if (typeof runId !== 'string' || !/^resource-pack-failure-recovery-[A-Za-z0-9-]{1,96}$/.test(runId)) throw new TypeError('run id must be a safe resource-pack-failure-recovery identifier')
  const outputRoot = config.outputRoot
  const runDirectory = path.join(outputRoot, runId)
  if (!isWithin(outputRoot, runDirectory) || path.resolve(runDirectory) === path.resolve(outputRoot)) throw new Error('resource-pack failure-recovery run directory escaped the configured output root')

  const report = {
    schemaVersion: 1,
    runId,
    status: 'running',
    version: VERSION,
    protocol: 779,
    authMode: 'offline-synthetic-identities',
    backgroundMode: config.backgroundMode,
    outputRoot: runDirectory,
    startedAt: new Date().toISOString(),
    scenarios: {},
    error: null
  }
  let runDirectoryCreated = false
  try {
    if (dependencies.verifyTaskRoot) await dependencies.verifyTaskRoot()
    else await require('../examples/live-vanilla-26.4.1').verifyTaskRoot()
    const liveVanilla = require('./live-vanilla-26.4.1')
    const ensureSafeDirectory = dependencies.ensureSafeDirectory || liveVanilla.ensureSafeDirectory
    await ensureSafeDirectory(outputRoot, { createMissing: true })
    await ensureSafeDirectory(runDirectory, { createMissing: true, exclusiveLeaf: true })
    runDirectoryCreated = true
    const scenarioDependencies = {
      ...dependencies,
      allocateBridgePort: dependencies.allocateBridgePort || renderedClient.createBridgePortAllocator()
    }
    report.scenarios.failure = await runScenario('checksum-failure', config, runDirectory, scenarioDependencies)
    if (report.scenarios.failure.status !== 'passed') throw new Error('checksum-failure scenario did not pass; valid-pack recovery was not started')
    const failedIdentity = report.scenarios.failure.connected
    report.scenarios.promptDecline = await runScenario('prompt-decline', config, runDirectory, scenarioDependencies)
    if (report.scenarios.promptDecline.status !== 'passed') throw new Error('prompt-policy decline scenario did not pass')
    report.scenarios.recovery = await runScenario('valid-pack-recovery', config, runDirectory, {
      ...scenarioDependencies,
      recoveryIdentity: failedIdentity
    })
    if (report.scenarios.recovery.status !== 'passed') throw new Error('valid-pack recovery scenario did not pass')
    const recoveredIdentity = report.scenarios.recovery.connected
    report.identityLinkage = {
      reusedFailedOfflineUsername: recoveredIdentity.username === failedIdentity.username,
      reusedOfflineUuid: recoveredIdentity.uuid === failedIdentity.uuid,
      freshClientId: recoveredIdentity.clientId !== failedIdentity.clientId,
      freshGameDirectory: recoveredIdentity.gameDir !== failedIdentity.gameDir,
      freshBridgePort: recoveredIdentity.bridgePort !== failedIdentity.bridgePort,
      failedIdentity: { username: failedIdentity.username, uuid: failedIdentity.uuid, clientId: failedIdentity.clientId, gameDir: failedIdentity.gameDir, bridgePort: failedIdentity.bridgePort },
      recoveryIdentity: { username: recoveredIdentity.username, uuid: recoveredIdentity.uuid, clientId: recoveredIdentity.clientId, gameDir: recoveredIdentity.gameDir, bridgePort: recoveredIdentity.bridgePort }
    }
    if (Object.values(report.identityLinkage).slice(0, 5).some(value => value !== true)) {
      throw new Error('resource-pack recovery did not reuse the failed offline identity in a fresh client, game directory, and bridge port')
    }
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = { name: error.name || 'Error', message: error.message, code: error.code || null }
  }
  report.endedAt = new Date().toISOString()
  report.cleanup = { runDirectoryPreservedForEvidence: true }
  const resultsPath = path.join(runDirectory, 'results.json')
  if (runDirectoryCreated) {
    try {
      await fs.writeFile(resultsPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      report.resultsPath = resultsPath
    } catch (error) {
      report.status = 'failed'
      report.error ||= { name: error.name || 'Error', message: `could not write result report: ${error.message}`, code: error.code || null }
    }
  }
  return report
}

function parseArgs (argv) {
  const result = { run: false, configPath: null, backgroundMode: null, help: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      result.help = true
      continue
    }
    if (arg === '--run') {
      result.run = true
      continue
    }
    if (arg === '--background') {
      if (result.backgroundMode === false) throw new Error('--background and --foreground cannot be used together')
      result.backgroundMode = true
      continue
    }
    if (arg === '--foreground') {
      if (result.backgroundMode === true) throw new Error('--background and --foreground cannot be used together')
      result.backgroundMode = false
      continue
    }
    if (arg === '--config') {
      const value = argv[++index]
      if (!value) throw new Error('--config requires a path')
      result.configPath = path.resolve(value)
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  if (!result.help && !result.run) throw new Error('use --run to explicitly opt in to the isolated failure/recovery test')
  if (!result.help && !result.configPath) throw new Error('--config is required with --run')
  return result
}

async function main (argv = process.argv.slice(2), dependencies = {}) {
  const args = parseArgs(argv)
  if (args.help) {
    process.stdout.write('Run the isolated 26.4.1 resource-pack checksum failure and recovery probe. Requires --run, --config, and MC_TEST_VERSIONS=26.4.1.\n')
    return 0
  }
  const text = await fs.readFile(args.configPath, 'utf8')
  if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('configuration file exceeds 1 MiB')
  let config
  try { config = JSON.parse(text) } catch { throw new Error('configuration file is not valid JSON') }
  if (args.backgroundMode !== null) config.backgroundMode = args.backgroundMode
  const controller = new AbortController()
  const abort = () => controller.abort(new Error('resource-pack failure/recovery probe interrupted'))
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  try {
    const report = await runResourcePackFailureRecovery(config, { ...dependencies, signal: controller.signal })
    process.stdout.write(`${JSON.stringify({ status: report.status, runId: report.runId, resultsPath: report.resultsPath, error: report.error }, null, 2)}\n`)
    return report.status === 'passed' ? 0 : 1
  } finally {
    process.removeListener('SIGINT', abort)
    process.removeListener('SIGTERM', abort)
  }
}

if (require.main === module) {
  main().then(code => { process.exitCode = code }).catch(error => {
    process.stderr.write(`resource-pack-failure-recovery-26.4.1: ${error.message}\n`)
    process.exitCode = 2
  })
}

module.exports = {
  VERSION,
  DEFAULT_OUTPUT_ROOT,
  DEFAULT_PACK_ID,
  RESOURCE_PACK_SUCCESS_ACTIONS,
  wrongSha1,
  assertAllowedVersion,
  validateConfig,
  eventsForPack,
  hasResponseActions,
  validatePackIdentity,
  runScenario,
  runResourcePackFailureRecovery,
  parseArgs,
  main
}
