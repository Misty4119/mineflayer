'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { createRenderedClientSession } = require('../rendered-client-session')
const { readDesktopState } = require('../desktop-state')
const { TASK_ROOT, SERVER_DIRECTORY, startRenderedVanillaServer, createRunId } = require('../rendered-vanilla-server')
const { compareRenderedImages, decodePng, encodeRgbaPng } = require('../rendered-image-compare')
const { createLocalResourceLimitProvider } = require('../resource-capacity')
const { createResourcePackFixture, serveResourcePackFixture } = require('../resource-pack-fixture')

const REPOSITORY_ROOT = path.resolve(__dirname, '../../..')
const DEFAULT_CONFIG_PATH = path.join(__dirname, 'rendered-client-26.4.1.json')
const DEFAULT_BRIDGE_JAR = path.join(__dirname, '..', 'fabric-client-bridge', 'build', 'libs', 'mineflayer-client-bridge-0.1.0-rc1.jar')
const MAX_RETRY_COUNT = 2
const RESOURCE_PACK_ID = '00000000-0000-4000-8000-000000000041'
const CLIENTS = [
  { id: 'client-a', clientId: 'rendered-client-a' },
  { id: 'client-b', clientId: 'rendered-client-b' }
]

class RunnerError extends Error {
  constructor (code, message, details = null) {
    super(message)
    this.name = 'RunnerError'
    this.code = code
    this.details = details
  }
}

function safeRunId () {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
  const id = `rendered-client-${stamp}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  if (!/^rendered-client-[A-Za-z0-9-]{1,57}$/.test(id) || id.length > 64) throw new Error('could not create a safe rendered-client run id')
  return id
}

function isWithin (root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function safeRelativePath (value, name) {
  if (typeof value !== 'string' || value.length < 1 || path.isAbsolute(value) || value.includes(':')) {
    throw new TypeError(`${name} must be a relative path under the task workspace`)
  }
  const parts = value.split(/[\\/]+/)
  if (parts.some(part => part === '' || part === '.' || part === '..')) throw new TypeError(`${name} contains an unsafe path component`)
  return value
}

function validateConfig (input, { taskRoot = TASK_ROOT, repositoryRoot = REPOSITORY_ROOT } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('config must be a JSON object')
  const allowedKeys = new Set([
    'outputRoot',
    'bridgeJarPath',
    'javaPath',
    'minecraftRoot',
    'resolution',
    'timeoutMs',
    'bridgeReadyTimeoutMs',
    'requestTimeoutMs',
    'pollIntervalMs',
    'hoverStableMs',
    'retryCount',
    'capacityWaitMs',
    'capacityPollMs',
    'renderedVramPerClientBytes',
    'renderedVramReserveBytes',
    'resourcePackTest',
    'backgroundMode',
    'serverProperties',
    'comparison'
  ])
  for (const key of Object.keys(input)) if (!allowedKeys.has(key)) throw new Error(`unknown config property: ${key}`)

  const outputRootValue = safeRelativePath(input.outputRoot || 'agent-harness-runtime/rendered-clients', 'outputRoot')
  const outputRoot = path.resolve(taskRoot, outputRootValue)
  if (!isWithin(taskRoot, outputRoot)) throw new Error('outputRoot escapes the task workspace')

  const bridgeJarValue = input.bridgeJarPath || path.relative(repositoryRoot, DEFAULT_BRIDGE_JAR)
  const bridgeJarPath = path.isAbsolute(bridgeJarValue) ? path.resolve(bridgeJarValue) : path.resolve(repositoryRoot, safeRelativePath(bridgeJarValue, 'bridgeJarPath'))
  if (!isWithin(repositoryRoot, bridgeJarPath)) throw new Error('bridgeJarPath must stay inside the Mineflayer repository')
  if (path.extname(bridgeJarPath).toLowerCase() !== '.jar') throw new Error('bridgeJarPath must point to a .jar file')
  let javaPath
  if (input.javaPath !== undefined) {
    if (typeof input.javaPath !== 'string' || input.javaPath.trim() === '') throw new TypeError('javaPath must be a non-empty local executable path')
    javaPath = path.isAbsolute(input.javaPath)
      ? path.resolve(input.javaPath)
      : path.resolve(repositoryRoot, safeRelativePath(input.javaPath, 'javaPath'))
  }

  const resolutionInput = input.resolution || {}
  if (!resolutionInput || typeof resolutionInput !== 'object' || Array.isArray(resolutionInput)) throw new TypeError('resolution must be an object')
  for (const key of Object.keys(resolutionInput)) if (!['width', 'height'].includes(key)) throw new Error(`unknown resolution property: ${key}`)
  const width = resolutionInput.width ?? 1280
  const height = resolutionInput.height ?? 720
  if (!Number.isSafeInteger(width) || width < 640 || width > 3840 || !Number.isSafeInteger(height) || height < 480 || height > 2160) {
    throw new Error('resolution must be an integer from 640x480 through 3840x2160')
  }

  const integerOptions = {
    timeoutMs: [input.timeoutMs ?? 120000, 5000, 300000],
    bridgeReadyTimeoutMs: [input.bridgeReadyTimeoutMs ?? 90000, 5000, 180000],
    requestTimeoutMs: [input.requestTimeoutMs ?? 5000, 500, 30000],
    pollIntervalMs: [input.pollIntervalMs ?? 100, 10, 2000],
    hoverStableMs: [input.hoverStableMs ?? 900, 100, 10000],
    retryCount: [input.retryCount ?? 1, 0, MAX_RETRY_COUNT],
    capacityWaitMs: [input.capacityWaitMs ?? 10000, 0, 60000],
    capacityPollMs: [input.capacityPollMs ?? 500, 100, 5000],
    renderedVramPerClientBytes: [input.renderedVramPerClientBytes ?? 1610612736, 536870912, 8589934592],
    renderedVramReserveBytes: [input.renderedVramReserveBytes ?? 1073741824, 536870912, 8589934592]
  }
  for (const [name, [value, min, max]] of Object.entries(integerOptions)) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`)
  }

  if (input.serverProperties !== undefined && (!input.serverProperties || typeof input.serverProperties !== 'object' || Array.isArray(input.serverProperties))) {
    throw new TypeError('serverProperties must be a JSON object')
  }
  const serverProperties = input.serverProperties || {}
  const resourcePackTest = input.resourcePackTest ?? false
  if (typeof resourcePackTest !== 'boolean') throw new TypeError('resourcePackTest must be a boolean')
  const backgroundMode = input.backgroundMode ?? false
  if (typeof backgroundMode !== 'boolean') throw new TypeError('backgroundMode must be a boolean')
  for (const key of Object.keys(serverProperties)) {
    if (!['resource-pack', 'resource-pack-sha1', 'resource-pack-prompt', 'require-resource-pack', 'resource-pack-id'].includes(key)) {
      throw new Error(`serverProperties.${key} is not allowed`)
    }
    const value = serverProperties[key]
    if (!['string', 'boolean', 'number'].includes(typeof value)) throw new TypeError(`serverProperties.${key} must be a string, boolean, or number`)
    if (String(value).length > 2048 || /[\r\n\0]/.test(String(value))) throw new Error(`serverProperties.${key} is invalid or too long`)
  }
  if (serverProperties['resource-pack'] !== undefined) {
    const url = new URL(serverProperties['resource-pack'])
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
      throw new Error('serverProperties.resource-pack must use loopback HTTP')
    }
    if (!/^[a-f0-9]{40}$/i.test(String(serverProperties['resource-pack-sha1'] || ''))) {
      throw new Error('serverProperties.resource-pack-sha1 is required with a loopback resource pack')
    }
  }

  const comparisonInput = input.comparison || {}
  if (!comparisonInput || typeof comparisonInput !== 'object' || Array.isArray(comparisonInput)) throw new TypeError('comparison must be an object')
  for (const key of Object.keys(comparisonInput)) if (!['pixelTolerance', 'minChangedPixelRatio', 'maxChangedPixelRatio', 'maskPath'].includes(key)) throw new Error(`unknown comparison property: ${key}`)
  const pixelTolerance = comparisonInput.pixelTolerance ?? 3
  const minChangedPixelRatio = comparisonInput.minChangedPixelRatio ?? 0.001
  const maxChangedPixelRatio = comparisonInput.maxChangedPixelRatio ?? 1
  if (!Number.isSafeInteger(pixelTolerance) || pixelTolerance < 0 || pixelTolerance > 255) throw new Error('comparison.pixelTolerance must be from 0 to 255')
  if (![minChangedPixelRatio, maxChangedPixelRatio].every(value => Number.isFinite(value) && value >= 0 && value <= 1) || minChangedPixelRatio > maxChangedPixelRatio) {
    throw new Error('comparison pixel ratios must satisfy 0 <= minChangedPixelRatio <= maxChangedPixelRatio <= 1')
  }
  const maskPath = comparisonInput.maskPath === undefined ? null : path.resolve(repositoryRoot, safeRelativePath(comparisonInput.maskPath, 'comparison.maskPath'))
  if (input.minecraftRoot !== undefined && (typeof input.minecraftRoot !== 'string' || input.minecraftRoot.trim() === '')) {
    throw new TypeError('minecraftRoot must be a non-empty path when provided')
  }

  return {
    outputRoot,
    bridgeJarPath,
    javaPath,
    minecraftRoot: input.minecraftRoot ? path.resolve(repositoryRoot, input.minecraftRoot) : undefined,
    resolution: { width, height },
    timeoutMs: integerOptions.timeoutMs[0],
    bridgeReadyTimeoutMs: integerOptions.bridgeReadyTimeoutMs[0],
    requestTimeoutMs: integerOptions.requestTimeoutMs[0],
    pollIntervalMs: integerOptions.pollIntervalMs[0],
    hoverStableMs: integerOptions.hoverStableMs[0],
    retryCount: integerOptions.retryCount[0],
    capacityWaitMs: integerOptions.capacityWaitMs[0],
    capacityPollMs: integerOptions.capacityPollMs[0],
    renderedVramPerClientBytes: integerOptions.renderedVramPerClientBytes[0],
    renderedVramReserveBytes: integerOptions.renderedVramReserveBytes[0],
    resourcePackTest,
    backgroundMode,
    serverProperties,
    comparison: { pixelTolerance, minChangedPixelRatio, maxChangedPixelRatio, maskPath }
  }
}

function parseArgs (argv) {
  const result = { configPath: DEFAULT_CONFIG_PATH, backgroundMode: null, help: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      result.help = true
      continue
    }
    if (arg === '--config') {
      const value = argv[++index]
      if (!value) throw new Error('--config requires a path')
      result.configPath = path.resolve(value)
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
    throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

function helpText () {
  return [
    'Run the isolated 26.4.1 dual-rendered-client acceptance scene.',
    '',
    'Usage:',
    '  node tools/agent-harness/examples/rendered-client-26.4.1.js [--config <json>] [--background | --foreground] [--help]',
    '',
    'The default config uses only the locally installed 26.4.1-Fabric profile and local Vanilla 26.4.1 server fixture.',
    'Use --background to make both client windows non-focusable; the runner requires fresh client framebuffer frames and never falls back to focusing a window.',
    'Minimized-window rendering is not claimed. A stalled render fails the screenshot request explicitly.',
    'Two clients must be admitted together. The command exits nonzero if renderer capacity, genuine overlap, reconnection, or cleanup fails.'
  ].join('\n')
}

async function ensureSafeOutputRoot (taskRoot, target) {
  const absoluteRoot = path.resolve(taskRoot)
  const absoluteTarget = path.resolve(target)
  if (!isWithin(absoluteRoot, absoluteTarget)) throw new RunnerError('unsafe_output_root', 'outputRoot escapes the task workspace')
  const rootRealPath = await fs.promises.realpath(absoluteRoot)
  if (path.resolve(rootRealPath).toLowerCase() !== absoluteRoot.toLowerCase()) throw new RunnerError('unsafe_task_root', 'task workspace resolves through a reparse point')
  const relativeParts = path.relative(absoluteRoot, absoluteTarget).split(path.sep).filter(Boolean)
  let current = absoluteRoot
  for (const part of relativeParts) {
    current = path.join(current, part)
    try {
      const stat = await fs.promises.lstat(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RunnerError('unsafe_output_root', `output path component is not a normal directory: ${current}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await fs.promises.mkdir(current)
    }
  }
  const realTarget = await fs.promises.realpath(absoluteTarget)
  if (!isWithin(rootRealPath, realTarget)) throw new RunnerError('unsafe_output_root', 'outputRoot resolves outside the task workspace')
  return realTarget
}

async function createRunDirectory (outputRoot, runId) {
  const runDirectory = path.join(outputRoot, runId)
  await fs.promises.mkdir(runDirectory)
  const stat = await fs.promises.lstat(runDirectory)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RunnerError('unsafe_run_directory', 'new run directory is not a normal directory')
  return runDirectory
}

async function writeJsonExclusive (filePath, value) {
  await fs.promises.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
}

async function writePngSidecarExclusive (filePath, { artifactKind, ...metadata }) {
  if (typeof artifactKind !== 'string' || artifactKind.length === 0) throw new TypeError('PNG sidecar artifactKind is required')
  const stat = await fs.promises.lstat(filePath)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 64 * 1024 * 1024) {
    throw new RunnerError('invalid_png_artifact', 'generated PNG is not a bounded regular file')
  }
  const bytes = await fs.promises.readFile(filePath)
  const decoded = decodePng(bytes)
  const metadataPath = filePath.replace(/\.png$/i, '.json')
  if (metadataPath === filePath) throw new RunnerError('invalid_png_artifact', 'generated PNG path must end in .png')
  const sidecar = {
    schemaVersion: 1,
    artifactKind,
    path: filePath,
    generatedAt: new Date().toISOString(),
    dimensions: { width: decoded.width, height: decoded.height },
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    ...metadata
  }
  await writeJsonExclusive(metadataPath, sidecar)
  return { metadataPath, metadata: sidecar }
}

async function delay (milliseconds, signal) {
  if (signal?.aborted) throw signal.reason || new Error('operation cancelled')
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(signal.reason || new Error('operation cancelled'))
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function getRendererCapacity (provider, config, { now = Date.now, sleep = delay } = {}) {
  const deadline = now() + config.capacityWaitMs
  let latest = null
  while (true) {
    try {
      latest = provider()
    } catch (error) {
      latest = { limits: { rendered: 0 }, snapshot: { reason: 'resource-provider-failed' }, providerError: error.message }
    }
    if (!latest || !latest.limits || !Number.isSafeInteger(latest.limits.rendered)) {
      latest = { limits: { rendered: 0 }, snapshot: { reason: 'resource-provider-invalid' } }
    }
    if (latest.limits.rendered >= 2) return latest
    if (now() >= deadline) break
    await sleep(Math.min(config.capacityPollMs, Math.max(1, deadline - now())))
  }
  throw new RunnerError('insufficient_renderer_capacity', 'renderer capacity is below two; dual-client acceptance will not fall back to serial execution', latest?.snapshot || latest)
}

function createBridgePortAllocator () {
  const claimed = new Set()
  let queue = Promise.resolve()
  return function allocateBridgePort () {
    const allocation = queue.then(async () => {
      for (let attempt = 0; attempt < 32; attempt++) {
        const server = net.createServer()
        const port = await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', () => resolve(server.address().port))
        })
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        if (claimed.has(port)) continue
        claimed.add(port)
        return port
      }
      throw new RunnerError('bridge_port_exhausted', 'could not allocate a distinct loopback bridge port for every rendered client session')
    })
    queue = allocation.catch(() => {})
    return allocation
  }
}

async function getPostLaunchResourceSnapshot (provider, config, { now = Date.now, sleep = delay, signal } = {}) {
  const deadline = now() + Math.min(config.capacityWaitMs, 10000)
  let latest = null
  while (true) {
    try {
      latest = provider()
    } catch (error) {
      latest = { snapshot: { reason: 'resource-provider-failed', error: error.message } }
    }
    const snapshot = latest?.snapshot
    const gpu = snapshot?.gpu
    const memory = snapshot?.memory
    const disk = snapshot?.disk
    const cpu = snapshot?.cpu
    const gpuReady = gpu?.available === true && gpu.status === 'fresh' && Number.isFinite(gpu.freeVramBytes)
    const memoryReady = memory?.available === true && Number.isFinite(memory.availableBytes)
    const diskReady = disk?.available === true && Number.isFinite(disk.availableBytes)
    const cpuReady = cpu?.available === true && Number.isFinite(cpu.utilizationPercent)
    const enoughReserve = gpuReady && gpu.freeVramBytes >= config.renderedVramReserveBytes &&
      memoryReady && memory.availableBytes >= 4 * 1024 ** 3 &&
      diskReady && disk.availableBytes >= 5 * 1024 ** 3 &&
      cpuReady && cpu.utilizationPercent < 95
    if (enoughReserve) {
      return {
        activeRenderedClients: 2,
        minimumFreeVramBytes: config.renderedVramReserveBytes,
        minimumFreeRamBytes: 4 * 1024 ** 3,
        minimumFreeDiskBytes: 5 * 1024 ** 3,
        passed: true,
        snapshot
      }
    }
    if (now() >= deadline) {
      return {
        activeRenderedClients: 2,
        minimumFreeVramBytes: config.renderedVramReserveBytes,
        minimumFreeRamBytes: 4 * 1024 ** 3,
        minimumFreeDiskBytes: 5 * 1024 ** 3,
        passed: false,
        reason: 'measured-resource-reserve-not-met-after-client-launch',
        snapshot: snapshot || null
      }
    }
    await sleep(Math.min(config.capacityPollMs, Math.max(1, deadline - now())), signal)
  }
}

function statusSummary (status) {
  return {
    connected: Boolean(status?.connected),
    server: status?.server ?? null,
    dimension: status?.dimension ?? null,
    position: status?.position && Number.isFinite(status.position.x) && Number.isFinite(status.position.y) && Number.isFinite(status.position.z)
      ? { x: status.position.x, y: status.position.y, z: status.position.z }
      : null,
    yaw: Number.isFinite(status?.yaw) ? status.yaw : null,
    pitch: Number.isFinite(status?.pitch) ? status.pitch : null,
    windowActive: typeof status?.windowActive === 'boolean' ? status.windowActive : null,
    nativeWindowFocused: typeof status?.nativeWindowFocused === 'boolean' ? status.nativeWindowFocused : null,
    nativeWindowFocusable: typeof status?.nativeWindowFocusable === 'boolean' ? status.nativeWindowFocusable : null,
    backgroundModeEnabled: typeof status?.backgroundModeEnabled === 'boolean' ? status.backgroundModeEnabled : null,
    actionId: typeof status?.actionId === 'string' ? status.actionId : null,
    frameSequence: Number.isSafeInteger(status?.frameSequence) ? status.frameSequence : Number.isSafeInteger(status?.clientFrameSequence) ? status.clientFrameSequence : null,
    lastRenderedAtEpochMs: Number.isSafeInteger(status?.lastRenderedAtEpochMs) ? status.lastRenderedAtEpochMs : null,
    screen: typeof status?.screen === 'string' ? status.screen : null,
    screenTitle: typeof status?.screenTitle === 'string' ? status.screenTitle : null,
    containerHover: status?.containerHover && typeof status.containerHover === 'object'
      ? {
          available: status.containerHover.available === true,
          widgetHovered: status.containerHover.widgetHovered === true,
          hoveredSlotIndex: Number.isSafeInteger(status.containerHover.hoveredSlotIndex) ? status.containerHover.hoveredSlotIndex : null,
          hoveredItemId: typeof status.containerHover.hoveredItemId === 'string' ? status.containerHover.hoveredItemId : null
        }
      : null,
    target: status?.target && typeof status.target === 'object' ? status.target : null,
    contentWidth: Number.isSafeInteger(status?.contentWidth) ? status.contentWidth : null,
    contentHeight: Number.isSafeInteger(status?.contentHeight) ? status.contentHeight : null,
    resourcePackState: status?.resourcePackState ?? status?.resourcePack ?? { observed: false, state: 'unavailable', reason: 'bridge-status-does-not-expose-resource-pack-state' }
  }
}

function isBackgroundClientUnfocused (status) {
  return status?.backgroundModeEnabled === true && status.nativeWindowFocused === false && status.nativeWindowFocusable === false
}

function resourcePackEvidence (status) {
  const pack = status?.resourcePack
  const events = Array.isArray(pack?.events)
    ? pack.events.map(event => ({
      sequence: Number.isSafeInteger(event?.sequence) ? event.sequence : null,
      atEpochMs: Number.isSafeInteger(event?.atEpochMs) ? event.atEpochMs : null,
      type: typeof event?.type === 'string' ? event.type : null,
      id: typeof event?.id === 'string' ? event.id : null,
      required: typeof event?.required === 'boolean' ? event.required : null,
      status: typeof event?.status === 'string' ? event.status : null
    }))
    : []
  const responseStatuses = events.filter(event => event.type === 'response' && event.status).map(event => event.status)
  const eventHistoryAvailable = pack?.eventHistoryAvailable === true
  const declinedResponseObserved = responseStatuses.some(value => value.toUpperCase() === 'DECLINED')
  return {
    observed: Boolean(pack && typeof pack === 'object'),
    state: typeof pack?.state === 'string' ? pack.state : 'unavailable',
    observationAvailable: pack?.observationAvailable === true,
    activeServerPackIds: Array.isArray(pack?.activeServerPackIds) ? [...pack.activeServerPackIds] : [],
    eventHistoryAvailable,
    eventHistoryLimit: Number.isSafeInteger(pack?.eventHistoryLimit) ? pack.eventHistoryLimit : null,
    eventHistoryDropped: Number.isSafeInteger(pack?.eventHistoryDropped) ? pack.eventHistoryDropped : null,
    events,
    responseStatuses,
    pushEvents: events.filter(event => event.type === 'push'),
    popEvents: events.filter(event => event.type === 'pop'),
    declinedResponseObserved,
    declinedResponseStatus: declinedResponseObserved ? 'declined-event-observed' : (eventHistoryAvailable ? 'not-observed' : 'unavailable')
  }
}

function hasResourcePackResponses (status, packId, requiredStatuses) {
  const evidence = resourcePackEvidence(status)
  if (!evidence.eventHistoryAvailable || evidence.eventHistoryDropped !== 0) return false
  const observedStatuses = new Set(evidence.events
    .filter(event => event.type === 'response' && event.id === packId && event.status)
    .map(event => event.status.toUpperCase()))
  return requiredStatuses.every(value => observedStatuses.has(value.toUpperCase()))
}

async function waitForStatus (session, predicate, { timeoutMs, pollIntervalMs, signal, label }) {
  const deadline = Date.now() + timeoutMs
  let lastStatus = null
  let lastError = null
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason || new Error('operation cancelled')
    try {
      lastStatus = await session.status()
      if (predicate(lastStatus)) return lastStatus
    } catch (error) {
      lastError = error
    }
    await delay(pollIntervalMs, signal)
  }
  throw new RunnerError('status_timeout', `timed out waiting for ${label}`, { lastStatus: statusSummary(lastStatus), lastError: lastError?.message || null })
}

async function focusAndCapturePair (sessionA, sessionB, runDirectory, captureImpl, {
  timeoutMs,
  pollIntervalMs,
  signal,
  maxRequestSkewMs = 250,
  initialSceneEvidence = null
} = {}) {
  const sessions = [
    { id: 'client-a', session: sessionA, other: sessionB },
    { id: 'client-b', session: sessionB, other: sessionA }
  ]
  const focusTransitions = []
  let latestStatuses = null
  for (const target of sessions) {
    const requestedAt = new Date().toISOString()
    const focusResult = await target.session.focus()
    const completedAt = new Date().toISOString()
    const [statusA, statusB] = await Promise.all([
      waitForStatus(sessionA, value => value.connected === true && (target.id !== 'client-a' || value.windowActive === true), {
        timeoutMs, pollIntervalMs, signal, label: `client A foreground state after focusing ${target.id}`
      }),
      waitForStatus(sessionB, value => value.connected === true && (target.id !== 'client-b' || value.windowActive === true), {
        timeoutMs, pollIntervalMs, signal, label: `client B foreground state after focusing ${target.id}`
      })
    ])
    const observedAt = new Date().toISOString()
    const targetWindowActive = target.id === 'client-a' ? statusA.windowActive === true : statusB.windowActive === true
    const clientReportedExclusive = statusA.windowActive === (target.id === 'client-a') &&
      statusB.windowActive === (target.id === 'client-b')
    const stage = {
      targetClient: target.id,
      requestedAt,
      completedAt,
      observedAt,
      focusResult: {
        focused: focusResult?.focused === true,
        pid: Number.isSafeInteger(focusResult?.pid) ? focusResult.pid : null,
        windowHandle: Number.isSafeInteger(focusResult?.windowHandle) ? focusResult.windowHandle : null
      },
      statuses: {
        clientA: statusSummary(statusA),
        clientB: statusSummary(statusB)
      },
      targetWindowActiveVerified: targetWindowActive,
      clientReportedExclusive,
      verified: focusResult?.focused === true && targetWindowActive
    }
    focusTransitions.push(stage)
    if (!stage.verified) {
      throw new RunnerError('window_focus_verification_failed', `rendered window focus did not switch to ${target.id}`, { focusTransitions })
    }
    latestStatuses = { clientA: statusA, clientB: statusB }
  }

  const clientAScreen = statusSummary(latestStatuses.clientA)
  const clientBScreen = statusSummary(latestStatuses.clientB)
  const clientASceneEvidence = initialSceneEvidence?.clientA || {}
  const clientBSceneEvidence = initialSceneEvidence?.clientB || {}
  const clientATooltipStatus = clientASceneEvidence.containerHover || clientAScreen.containerHover
  const clientAScreenTitle = clientASceneEvidence.screenTitle || clientAScreen.screenTitle
  const clientAScreenshotHash = clientASceneEvidence.screenshot?.sha256 || clientASceneEvidence.screenshot?.metadata?.sha256
  const clientAChestAndHoverVerified = /chest/i.test(clientAScreenTitle || '')
  const clientATooltipVerified = clientATooltipStatus?.available === true &&
    clientATooltipStatus.widgetHovered === true &&
    clientATooltipStatus.hoveredItemId === 'minecraft:diamond_sword'
  const clientATooltipCaptureAt = Date.parse(clientASceneEvidence.screenshot?.metadata?.capturedAt || '')
  const firstFocusRequestedAt = Date.parse(focusTransitions[0]?.requestedAt || '')
  const clientATooltipCapturedBeforeFocus = typeof clientASceneEvidence.screenshot?.path === 'string' &&
    /^[a-f0-9]{64}$/i.test(clientAScreenshotHash || '') &&
    Number.isFinite(clientATooltipCaptureAt) && Number.isFinite(firstFocusRequestedAt) &&
    clientATooltipCaptureAt <= firstFocusRequestedAt
  const clientBHudCaptureEvidence = {
    path: clientBSceneEvidence.screenshot?.path || null,
    metadataPath: clientBSceneEvidence.screenshot?.metadataPath || null,
    sha256: /^[a-f0-9]{64}$/i.test(clientBSceneEvidence.screenshot?.sha256 || clientBSceneEvidence.screenshot?.metadata?.sha256 || '')
      ? clientBSceneEvidence.screenshot.sha256 || clientBSceneEvidence.screenshot.metadata.sha256
      : null,
    movement: clientBSceneEvidence.movement || null
  }
  if (!clientAChestAndHoverVerified || !clientATooltipVerified || !clientATooltipCapturedBeforeFocus || latestStatuses.clientB.connected !== true) {
    throw new RunnerError('focus_capture_scene_not_preserved', 'the A chest tooltip and connected B HUD scene were not ready for the paired focus screenshots', {
      clientA: clientAScreen,
      clientB: clientBScreen,
      clientASceneEvidence: {
        screenTitle: clientAScreenTitle || null,
        containerHover: clientATooltipStatus || null,
        screenshot: clientASceneEvidence.screenshot || null
      },
      clientBHudCaptureEvidence
    })
  }

  const requestScreenshot = async (session, clientId, name) => {
    const requestStartedAt = new Date().toISOString()
    const monotonicStartedAt = process.hrtime.bigint()
    const screenshotResult = await session.screenshot({ name })
    const monotonicCompletedAt = process.hrtime.bigint()
    const requestCompletedAt = new Date().toISOString()
    if (!screenshotResult || typeof screenshotResult.path !== 'string' || !/^[a-f0-9]{64}$/i.test(screenshotResult.sha256 || '')) {
      throw new RunnerError('invalid_focus_screenshot', `${clientId} screenshot response did not include a path and SHA-256 digest`)
    }
    return { clientId, session, name, screenshotResult, requestStartedAt, requestCompletedAt, monotonicStartedAt, monotonicCompletedAt }
  }
  const [requestA, requestB] = await Promise.all([
    requestScreenshot(sessionA, 'client-a', 'focus-a-concurrent'),
    requestScreenshot(sessionB, 'client-b', 'focus-b-concurrent')
  ])
  if (path.resolve(requestA.screenshotResult.path) === path.resolve(requestB.screenshotResult.path)) {
    throw new RunnerError('focus_screenshot_isolation_failed', 'client A and client B returned the same screenshot path')
  }
  const requestSkewNs = requestA.monotonicStartedAt >= requestB.monotonicStartedAt
    ? requestA.monotonicStartedAt - requestB.monotonicStartedAt
    : requestB.monotonicStartedAt - requestA.monotonicStartedAt
  const requestSkewMs = Number(requestSkewNs) / 1e6
  const [captureA, captureB] = await Promise.all([
    captureImpl(sessionA, runDirectory, 'focus-switch-concurrent-screenshots', 1, requestA.name, {
      screenshotResult: requestA.screenshotResult,
      statusSnapshot: latestStatuses.clientA,
      requestStartedAt: requestA.requestStartedAt,
      capturedAt: requestA.requestCompletedAt
    }),
    captureImpl(sessionB, runDirectory, 'focus-switch-concurrent-screenshots', 1, requestB.name, {
      screenshotResult: requestB.screenshotResult,
      statusSnapshot: latestStatuses.clientB,
      requestStartedAt: requestB.requestStartedAt,
      capturedAt: requestB.requestCompletedAt
    })
  ])
  const captureEvidenceValid = captureA.metadata.clientId === sessionA.clientId &&
    captureB.metadata.clientId === sessionB.clientId &&
    captureA.metadata.sha256 === requestA.screenshotResult.sha256 &&
    captureB.metadata.sha256 === requestB.screenshotResult.sha256 &&
    path.resolve(captureA.path) !== path.resolve(captureB.path)
  if (!captureEvidenceValid) {
    throw new RunnerError('focus_screenshot_metadata_mismatch', 'paired screenshot metadata did not match the isolated client responses', {
      clientA: { captureClientId: captureA.metadata.clientId, screenshotSha256: requestA.screenshotResult.sha256, captureSha256: captureA.metadata.sha256 },
      clientB: { captureClientId: captureB.metadata.clientId, screenshotSha256: requestB.screenshotResult.sha256, captureSha256: captureB.metadata.sha256 }
    })
  }
  const captureRecord = (request, captured, status) => ({
    id: request.clientId,
    clientId: captured.metadata.clientId,
    player: captured.metadata.player,
    path: captured.path,
    metadataPath: captured.metadataPath,
    sha256: captured.metadata.sha256,
    requestStartedAt: request.requestStartedAt,
    requestCompletedAt: request.requestCompletedAt,
    durationMs: Number(request.monotonicCompletedAt - request.monotonicStartedAt) / 1e6,
    windowActiveAtCapture: status.windowActive === true,
    metadata: captured.metadata
  })
  return {
    verified: focusTransitions.length === 2 && requestSkewMs <= maxRequestSkewMs && captureEvidenceValid,
    focusTransitions,
    clientReportedFocusConsistency: {
      consistent: focusTransitions.every(stage => stage.clientReportedExclusive),
      mismatchStages: focusTransitions.filter(stage => !stage.clientReportedExclusive).map(stage => stage.targetClient)
    },
    sceneAfterCases: {
      clientAChestScreen: clientAChestAndHoverVerified,
      clientATooltipVisibleState: clientATooltipStatus,
      clientATooltipCapturedBeforeFocus,
      clientAPrefocusScreenshot: clientASceneEvidence.screenshot || null,
      clientAWindowActiveForPairedCapture: clientAScreen.windowActive === true,
      clientAContainerHoverForPairedCapture: clientAScreen.containerHover,
      clientBConnectedForHudScene: latestStatuses.clientB.connected === true,
      clientBHudScreenshot: clientBHudCaptureEvidence,
      clientBPosition: clientBScreen.position,
      clientBWindowActiveForCapture: clientBScreen.windowActive === true
    },
    concurrentScreenshots: {
      issuedWithPromiseAll: true,
      requestSkewMs,
      maxRequestSkewMs,
      withinSkewBudget: requestSkewMs <= maxRequestSkewMs,
      captures: [captureRecord(requestA, captureA, latestStatuses.clientA), captureRecord(requestB, captureB, latestStatuses.clientB)]
    }
  }
}

function sameDesktopState (expected, actual) {
  return sameDesktopFocus(expected, actual) && sameSystemCursor(expected, actual)
}

function sameDesktopFocus (expected, actual) {
  return expected?.foregroundWindowHandle === actual?.foregroundWindowHandle &&
    expected?.foregroundProcessId === actual?.foregroundProcessId
}

function sameSystemCursor (expected, actual) {
  return expected?.cursor?.x === actual?.cursor?.x && expected?.cursor?.y === actual?.cursor?.y
}

async function captureBackgroundPair (sessionA, sessionB, runDirectory, captureImpl, {
  timeoutMs,
  maxRequestSkewMs = 250,
  signal,
  desktopBaseline,
  readDesktopStateImpl,
  initialSceneEvidence,
  clientProcessIds = []
} = {}) {
  if (typeof readDesktopStateImpl !== 'function' || !desktopBaseline) {
    throw new RunnerError('background_desktop_evidence_unavailable', 'background mode requires a read-only desktop baseline')
  }
  const assertBackgroundEnvironment = async stage => {
    const actual = await readDesktopStateImpl()
    if (clientProcessIds.includes(actual.foregroundProcessId)) {
      throw new RunnerError('background_client_took_desktop_focus', `a rendered client owns the desktop foreground at ${stage}`, {
        stage,
        actual,
        clientProcessIds
      })
    }
    return actual
  }
  const [beforeA, beforeB] = await Promise.all([sessionA.status(), sessionB.status()])
  if (beforeA.connected !== true || beforeB.connected !== true || !isBackgroundClientUnfocused(beforeA) || !isBackgroundClientUnfocused(beforeB)) {
    throw new RunnerError('background_clients_not_inactive', 'both rendered clients must be connected and unfocused before background capture', {
      clientA: statusSummary(beforeA),
      clientB: statusSummary(beforeB)
    })
  }
  const desktopBeforeCapture = await assertBackgroundEnvironment('before-capture')

  const requestScreenshot = async (session, clientId, name) => {
    const status = await session.status()
    if (status.connected !== true || !isBackgroundClientUnfocused(status)) {
      throw new RunnerError('background_client_state_changed', `${clientId} is disconnected or focused before its background screenshot`, statusSummary(status))
    }
    if (!Number.isSafeInteger(status.frameSequence) || status.frameSequence < 0) {
      throw new RunnerError('render_frame_sequence_unavailable', `${clientId} did not report a rendered-frame sequence before screenshot capture`)
    }
    const requestStartedAt = new Date().toISOString()
    const monotonicStartedAt = process.hrtime.bigint()
    const screenshotResult = await session.screenshot({ name, afterFrameSequence: status.frameSequence })
    const monotonicCompletedAt = process.hrtime.bigint()
    const requestCompletedAt = new Date().toISOString()
    if (!screenshotResult || typeof screenshotResult.path !== 'string' || !/^[a-f0-9]{64}$/i.test(screenshotResult.sha256 || '') ||
      screenshotResult.frameSequence <= status.frameSequence || screenshotResult.nativeWindowFocused !== false ||
      screenshotResult.nativeWindowFocusable !== false || screenshotResult.backgroundModeEnabled !== true) {
      throw new RunnerError('background_screenshot_not_fresh', `${clientId} screenshot is not a new unfocused client frame`, {
        clientId,
        before: statusSummary(status),
        screenshot: screenshotResult && {
          actionId: screenshotResult.actionId || null,
          frameSequence: screenshotResult.frameSequence ?? null,
          minFrameSequence: screenshotResult.minFrameSequence ?? null,
          windowActive: screenshotResult.windowActive ?? null,
          nativeWindowFocused: screenshotResult.nativeWindowFocused ?? null,
          nativeWindowFocusable: screenshotResult.nativeWindowFocusable ?? null,
          backgroundModeEnabled: screenshotResult.backgroundModeEnabled ?? null
        }
      })
    }
    return {
      clientId,
      session,
      status,
      screenshotResult,
      requestStartedAt,
      requestCompletedAt,
      monotonicStartedAt,
      monotonicCompletedAt
    }
  }
  const [requestA, requestB] = await Promise.all([
    requestScreenshot(sessionA, 'client-a', 'background-pair-a'),
    requestScreenshot(sessionB, 'client-b', 'background-pair-b')
  ])
  if (path.resolve(requestA.screenshotResult.path) === path.resolve(requestB.screenshotResult.path)) {
    throw new RunnerError('background_screenshot_isolation_failed', 'background clients returned the same screenshot path')
  }
  const requestSkewNs = requestA.monotonicStartedAt >= requestB.monotonicStartedAt
    ? requestA.monotonicStartedAt - requestB.monotonicStartedAt
    : requestB.monotonicStartedAt - requestA.monotonicStartedAt
  const requestSkewMs = Number(requestSkewNs) / 1e6
  const [captureA, captureB] = await Promise.all([
    captureImpl(sessionA, runDirectory, 'background-paired-screenshots', 1, requestA.screenshotResult.relativePath.replace(/\.png$/i, ''), {
      screenshotResult: requestA.screenshotResult,
      statusSnapshot: requestA.status,
      requestStartedAt: requestA.requestStartedAt,
      capturedAt: new Date(requestA.screenshotResult.capturedAtEpochMs).toISOString()
    }),
    captureImpl(sessionB, runDirectory, 'background-paired-screenshots', 1, requestB.screenshotResult.relativePath.replace(/\.png$/i, ''), {
      screenshotResult: requestB.screenshotResult,
      statusSnapshot: requestB.status,
      requestStartedAt: requestB.requestStartedAt,
      capturedAt: new Date(requestB.screenshotResult.capturedAtEpochMs).toISOString()
    })
  ])
  const captureEvidenceValid = captureA.metadata.clientId === sessionA.clientId &&
    captureB.metadata.clientId === sessionB.clientId &&
    captureA.metadata.sha256 === requestA.screenshotResult.sha256 &&
    captureB.metadata.sha256 === requestB.screenshotResult.sha256 &&
    captureA.metadata.frameSequence === requestA.screenshotResult.frameSequence &&
    captureB.metadata.frameSequence === requestB.screenshotResult.frameSequence &&
    typeof requestA.screenshotResult.actionId === 'string' && requestA.screenshotResult.actionId.length > 0 &&
    typeof requestB.screenshotResult.actionId === 'string' && requestB.screenshotResult.actionId.length > 0 &&
    requestA.screenshotResult.minFrameSequence === requestA.status.frameSequence &&
    requestB.screenshotResult.minFrameSequence === requestB.status.frameSequence &&
    captureA.metadata.actionId === requestA.screenshotResult.actionId &&
    captureB.metadata.actionId === requestB.screenshotResult.actionId &&
    captureA.metadata.nativeWindowFocused === false && captureB.metadata.nativeWindowFocused === false &&
    captureA.metadata.nativeWindowFocusable === false && captureB.metadata.nativeWindowFocusable === false &&
    captureA.metadata.backgroundModeEnabled === true && captureB.metadata.backgroundModeEnabled === true
  if (!captureEvidenceValid) {
    throw new RunnerError('background_screenshot_metadata_mismatch', 'background screenshot sidecars do not match the isolated client action, frame, focus, and hash evidence')
  }
  const [afterA, afterB] = await Promise.all([sessionA.status(), sessionB.status()])
  const desktopAfterCapture = await assertBackgroundEnvironment('after-capture')
  const desktopFocusUnchanged = sameDesktopFocus(desktopBaseline, desktopAfterCapture)
  const desktopFocusUnchangedDuringCapturePair = sameDesktopFocus(desktopBeforeCapture, desktopAfterCapture)
  const systemCursorUnchanged = sameSystemCursor(desktopBeforeCapture, desktopAfterCapture)
  const latestStatusesVerified = afterA.connected === true && afterB.connected === true &&
    isBackgroundClientUnfocused(afterA) && isBackgroundClientUnfocused(afterB)
  const verified = latestStatusesVerified && requestSkewMs <= maxRequestSkewMs && captureEvidenceValid && desktopFocusUnchangedDuringCapturePair
  return {
    verified,
    mode: 'background-unfocused',
    desktop: {
      unchanged: desktopFocusUnchanged,
      focusUnchangedFromBaseline: desktopFocusUnchanged,
      focusUnchangedFromRunStart: desktopFocusUnchanged,
      focusUnchangedDuringCapturePair: desktopFocusUnchangedDuringCapturePair,
      foregroundOutsideClientsBeforeCapture: !clientProcessIds.includes(desktopBeforeCapture.foregroundProcessId),
      foregroundOutsideClientsAfterCapture: !clientProcessIds.includes(desktopAfterCapture.foregroundProcessId),
      clientProcessIds,
      cursorUnchangedDuringCapturePair: systemCursorUnchanged,
      baseline: desktopBaseline,
      beforeCapture: desktopBeforeCapture,
      afterCapture: desktopAfterCapture
    },
    clients: {
      clientA: { statusBeforeCapture: statusSummary(beforeA), statusAtCapture: statusSummary(requestA.status), statusAfterCapture: statusSummary(afterA) },
      clientB: { statusBeforeCapture: statusSummary(beforeB), statusAtCapture: statusSummary(requestB.status), statusAfterCapture: statusSummary(afterB) }
    },
    initialSceneEvidence,
    concurrentScreenshots: {
      issuedWithPromiseAll: true,
      requestSkewMs,
      maxRequestSkewMs,
      withinSkewBudget: requestSkewMs <= maxRequestSkewMs,
      captures: [requestA, requestB].map((request, index) => {
        const captured = index === 0 ? captureA : captureB
        return {
          id: request.clientId,
          clientId: captured.metadata.clientId,
          player: captured.metadata.player,
          path: captured.path,
          metadataPath: captured.metadataPath,
          sha256: captured.metadata.sha256,
          actionId: captured.metadata.actionId,
          frameSequence: captured.metadata.frameSequence,
          minFrameSequence: captured.metadata.minFrameSequence,
          windowActiveAtCapture: captured.metadata.windowActive,
          nativeWindowFocusedAtCapture: captured.metadata.nativeWindowFocused,
          nativeWindowFocusableAtCapture: captured.metadata.nativeWindowFocusable,
          capturedAt: captured.metadata.capturedAt,
          statusAtCapture: statusSummary(request.status)
        }
      })
    }
  }
}

async function capture (session, runDirectory, caseId, attempt, name, dependencies = {}) {
  const status = dependencies.statusSnapshot || await session.status()
  const startedAt = dependencies.requestStartedAt || dependencies.screenshotStability?.requestStartedAt || new Date().toISOString()
  const result = dependencies.screenshotResult || await session.screenshot({ name })
  const capturedAt = dependencies.capturedAt || dependencies.screenshotStability?.finalCapturedAt || (Number.isSafeInteger(result.capturedAtEpochMs) ? new Date(result.capturedAtEpochMs).toISOString() : new Date().toISOString())
  const stat = await fs.promises.stat(result.path)
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new RunnerError('invalid_screenshot', 'bridge screenshot is missing or too large')
  const bytes = await fs.promises.readFile(result.path)
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== result.sha256) throw new RunnerError('screenshot_hash_mismatch', 'bridge screenshot SHA-256 does not match the PNG on disk')
  const metadata = {
    schemaVersion: 1,
    caseId,
    attempt,
    clientId: session.clientId,
    actionId: result.actionId || null,
    player: session.username,
    capturedAt,
    requestStartedAt: startedAt,
    minecraftVersion: '26.4.1',
    clientProfile: '26.4.1-Fabric',
    resolution: { width: result.width, height: result.height },
    renderSettings: session.renderSettings || null,
    position: statusSummary(status).position,
    yaw: statusSummary(status).yaw,
    pitch: statusSummary(status).pitch,
    dimension: statusSummary(status).dimension,
    screen: statusSummary(status).screen,
    screenTitle: statusSummary(status).screenTitle,
    target: statusSummary(status).target,
    resourcePackState: statusSummary(status).resourcePackState,
    frameSequence: Number.isSafeInteger(result.frameSequence) ? result.frameSequence : null,
    minFrameSequence: Number.isSafeInteger(result.minFrameSequence) ? result.minFrameSequence : null,
    frameFresh: Number.isSafeInteger(result.frameSequence) && Number.isSafeInteger(result.minFrameSequence) && result.frameSequence > result.minFrameSequence,
    windowActive: typeof result.windowActive === 'boolean' ? result.windowActive : statusSummary(status).windowActive,
    nativeWindowFocused: typeof result.nativeWindowFocused === 'boolean' ? result.nativeWindowFocused : statusSummary(status).nativeWindowFocused,
    nativeWindowFocusable: typeof result.nativeWindowFocusable === 'boolean' ? result.nativeWindowFocusable : statusSummary(status).nativeWindowFocusable,
    backgroundModeEnabled: typeof result.backgroundModeEnabled === 'boolean' ? result.backgroundModeEnabled : statusSummary(status).backgroundModeEnabled,
    screenshotStability: dependencies.screenshotStability || null,
    sha256,
    decision: { status: 'captured', reason: 'authenticated bridge returned a new post-render client framebuffer frame' }
  }
  const metadataPath = result.path.replace(/\.png$/i, '.json')
  await writeJsonExclusive(metadataPath, metadata)
  return { ...result, metadata, metadataPath, caseId, attempt }
}

async function compareCapturePair (baselineCapture, actualCapture, runDirectory, name, config, compareImpl = compareRenderedImages, maskPathOverride, comparisonOverrides = {}) {
  const maskPath = maskPathOverride === null ? null : (maskPathOverride || config.comparison.maskPath)
  const diffPath = path.join(runDirectory, `${name}-diff.png`)
  const reportPath = path.join(runDirectory, `${name}-comparison.json`)
  let comparison
  let compareError
  try {
    comparison = compareImpl({
      baselinePath: baselineCapture.path,
      actualPath: actualCapture.path,
      diffPath,
      reportPath,
      metadataPath: actualCapture.metadataPath,
      expectedClientId: actualCapture.metadata.clientId,
      expectedScenarioId: undefined,
      capturedAfter: baselineCapture.metadata.capturedAt,
      maskPath,
      pixelTolerance: comparisonOverrides.pixelTolerance ?? config.comparison.pixelTolerance,
      minDifferentPixelRatio: comparisonOverrides.minChangedPixelRatio ?? config.comparison.minChangedPixelRatio,
      maxDifferentPixelRatio: comparisonOverrides.maxChangedPixelRatio ?? config.comparison.maxChangedPixelRatio,
      requireVisualChange: true
    })
  } catch (error) {
    compareError = error
  }
  let diffMetadataPath = null
  try {
    await fs.promises.lstat(diffPath)
    const sidecar = await writePngSidecarExclusive(diffPath, {
      artifactKind: 'diff',
      comparisonReportPath: reportPath,
      sources: {
        baseline: {
          path: baselineCapture.path,
          metadataPath: baselineCapture.metadataPath,
          clientId: baselineCapture.metadata.clientId,
          caseId: baselineCapture.caseId,
          attempt: baselineCapture.attempt,
          capturedAt: baselineCapture.metadata.capturedAt
        },
        actual: {
          path: actualCapture.path,
          metadataPath: actualCapture.metadataPath,
          clientId: actualCapture.metadata.clientId,
          caseId: actualCapture.caseId,
          attempt: actualCapture.attempt,
          capturedAt: actualCapture.metadata.capturedAt
        }
      }
    })
    diffMetadataPath = sidecar.metadataPath
  } catch (error) {
    if (error.code !== 'ENOENT' || compareError) compareError ||= error
  }
  if (compareError) throw compareError
  return { comparison, diffPath, diffMetadataPath, reportPath }
}

function redPixelRatio (rgba) {
  let redPixels = 0
  for (let offset = 0; offset < rgba.length; offset += 4) {
    if (rgba[offset] > 180 && rgba[offset + 1] < 100 && rgba[offset + 2] < 120) redPixels++
  }
  return redPixels / (rgba.length / 4)
}

function changedPixelRatio (left, right, tolerance = 3) {
  if (left.width !== right.width || left.height !== right.height) return 1
  let changedPixels = 0
  const totalPixels = left.width * left.height
  for (let offset = 0; offset < left.rgba.length; offset += 4) {
    if (Math.abs(left.rgba[offset] - right.rgba[offset]) > tolerance ||
      Math.abs(left.rgba[offset + 1] - right.rgba[offset + 1]) > tolerance ||
      Math.abs(left.rgba[offset + 2] - right.rgba[offset + 2]) > tolerance ||
      Math.abs(left.rgba[offset + 3] - right.rgba[offset + 3]) > tolerance) changedPixels++
  }
  return changedPixels / totalPixels
}

async function waitForStableScreenshot (session, {
  name,
  timeoutMs,
  intervalMs = 1500,
  sampleCount = 3,
  maxFrameChangedPixelRatio = 0.002,
  maxRedPixelRatio = 0.35,
  screenPredicate = () => true,
  signal,
  sleep = delay
} = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,42}$/.test(name)) throw new TypeError('stable screenshot name must match [A-Za-z0-9_-]{1,42}')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('stable screenshot timeoutMs must be a positive integer')
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) throw new TypeError('stable screenshot intervalMs must be a non-negative integer')
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 2 || sampleCount > 5) throw new TypeError('stable screenshot sampleCount must be between 2 and 5')
  if (typeof screenPredicate !== 'function') throw new TypeError('stable screenshot screenPredicate must be a function')
  if (!Number.isFinite(maxFrameChangedPixelRatio) || maxFrameChangedPixelRatio < 0 || maxFrameChangedPixelRatio > 1) throw new TypeError('maxFrameChangedPixelRatio must be between 0 and 1')
  if (!Number.isFinite(maxRedPixelRatio) || maxRedPixelRatio < 0 || maxRedPixelRatio > 1) throw new TypeError('maxRedPixelRatio must be between 0 and 1')

  const deadline = Date.now() + timeoutMs
  const history = []
  const ownedPaths = new Set()
  let stableSamples = []
  let previousFrame = null
  let retainedPath = null
  let index = 0
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason || new Error('operation cancelled')
      index++
      const status = await session.status()
      const sampleName = `${name}-stability-${String(index).padStart(3, '0')}`
      const requestStartedAt = new Date().toISOString()
      const screenshot = await session.screenshot({ name: sampleName })
      const capturedAt = new Date().toISOString()
      const samplePath = path.resolve(screenshot.path)
      if (path.basename(samplePath) !== `${sampleName}.png`) throw new RunnerError('invalid_stability_screenshot', 'bridge screenshot filename did not match its requested stability sample')
      ownedPaths.add(samplePath)
      const bytes = await fs.promises.readFile(samplePath)
      const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex')
      if (actualSha256 !== String(screenshot.sha256 || '').toLowerCase()) throw new RunnerError('stability_screenshot_hash_mismatch', 'stability screenshot SHA-256 does not match the PNG on disk')
      const decoded = decodePng(bytes)
      if (decoded.width !== screenshot.width || decoded.height !== screenshot.height) throw new RunnerError('invalid_stability_screenshot', 'stability screenshot dimensions did not match its PNG')
      const redRatio = redPixelRatio(decoded.rgba)
      const screenMatches = screenPredicate(status) === true
      const previousDeltaRatio = previousFrame ? changedPixelRatio(previousFrame, decoded) : null
      const equivalentToPrevious = previousFrame !== null && previousDeltaRatio <= maxFrameChangedPixelRatio
      const frameAccepted = screenMatches && redRatio <= maxRedPixelRatio
      const sample = {
        index,
        requestStartedAt,
        capturedAt,
        screen: statusSummary(status).screen,
        screenTitle: statusSummary(status).screenTitle,
        resourcePackState: statusSummary(status).resourcePackState,
        connected: status?.connected === true,
        screenMatches,
        redPixelRatio: Number(redRatio.toFixed(6)),
        changedPixelRatioFromPrevious: previousDeltaRatio === null ? null : Number(previousDeltaRatio.toFixed(6)),
        sha256: actualSha256,
        accepted: frameAccepted,
        reason: !screenMatches ? 'expected-screen-not-active' : redRatio > maxRedPixelRatio ? 'resource-reload-splash-detected' : null
      }
      history.push(sample)

      if (!frameAccepted) {
        stableSamples = []
        previousFrame = null
      } else if (equivalentToPrevious && stableSamples.length > 0) {
        stableSamples.push(sample)
        previousFrame = decoded
      } else {
        stableSamples = [sample]
        previousFrame = decoded
      }

      if (stableSamples.length >= sampleCount) {
        const destinationPath = path.join(path.dirname(samplePath), `${name}.png`)
        try {
          await fs.promises.lstat(destinationPath)
          throw new RunnerError('stability_screenshot_name_conflict', `stable screenshot destination already exists: ${destinationPath}`)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        await fs.promises.rename(samplePath, destinationPath)
        ownedPaths.delete(samplePath)
        retainedPath = destinationPath
        const screenshotResult = { ...screenshot, relativePath: `${name}.png`, path: destinationPath }
        const proof = {
          stable: true,
          sampleCount,
          maxFrameChangedPixelRatio,
          maxRedPixelRatio,
          totalSamples: history.length,
          requestStartedAt: stableSamples[stableSamples.length - sampleCount].requestStartedAt,
          finalCapturedAt: stableSamples[stableSamples.length - 1].capturedAt,
          finalStatus: statusSummary(status),
          acceptedSamples: stableSamples.slice(-sampleCount),
          rejectedSamples: history.filter(value => !value.accepted)
        }
        return { screenshotResult, proof }
      }

      if (Date.now() < deadline) await sleep(intervalMs, signal)
    }
    throw new RunnerError('screenshot_not_stable', `timed out waiting for ${name} to produce ${sampleCount} stable, non-splash frames`, {
      stableSampleCount: stableSamples.length,
      requiredSampleCount: sampleCount,
      maxRedPixelRatio,
      maxFrameChangedPixelRatio,
      samples: history
    })
  } finally {
    for (const ownedPath of ownedPaths) {
      if (ownedPath === retainedPath) continue
      try { await fs.promises.unlink(ownedPath) } catch {}
    }
  }
}

function createMaskBuffer (width, height, regions) {
  const rgba = Buffer.alloc(width * height * 4)
  for (const region of regions) {
    const left = Math.max(0, Math.floor(width * region.left))
    const top = Math.max(0, Math.floor(height * region.top))
    const right = Math.min(width, Math.ceil(width * region.right))
    const bottom = Math.min(height, Math.ceil(height * region.bottom))
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const offset = (y * width + x) * 4
        rgba[offset] = 255
        rgba[offset + 1] = 255
        rgba[offset + 2] = 255
        rgba[offset + 3] = 255
      }
    }
  }
  return rgba
}

async function createCaptureMasks (runDirectory, resolution, configuredMaskPath) {
  if (configuredMaskPath) return { chest: configuredMaskPath, hud: configuredMaskPath, generated: false }
  const maskDirectory = path.join(runDirectory, 'masks')
  await fs.promises.mkdir(maskDirectory, { recursive: false })
  const chestPath = path.join(maskDirectory, 'chest-gui-mask.png')
  const hudPath = path.join(maskDirectory, 'hud-mask.png')
  const chestRegions = [{ left: 0.2, top: 0.14, right: 0.8, bottom: 0.86 }]
  const hudRegions = [
    { left: 0.2, top: 0.04, right: 0.8, bottom: 0.16 },
    { left: 0.12, top: 0.32, right: 0.88, bottom: 0.6 },
    { left: 0.72, top: 0.08, right: 0.99, bottom: 0.82 },
    { left: 0.15, top: 0.78, right: 0.85, bottom: 0.98 }
  ]
  await fs.promises.writeFile(chestPath, encodeRgbaPng(resolution.width, resolution.height, createMaskBuffer(resolution.width, resolution.height, chestRegions)), { flag: 'wx' })
  let chestSidecar
  try {
    chestSidecar = await writePngSidecarExclusive(chestPath, {
      artifactKind: 'mask',
      source: { type: 'generated-normalized-region-mask', clientId: CLIENTS[0].clientId, caseId: 'A-chest', resolution, regions: chestRegions }
    })
  } catch (error) {
    try { await fs.promises.unlink(chestPath) } catch {}
    throw error
  }
  let hudCreated = false
  try {
    await fs.promises.writeFile(hudPath, encodeRgbaPng(resolution.width, resolution.height, createMaskBuffer(resolution.width, resolution.height, hudRegions)), { flag: 'wx' })
    hudCreated = true
    const hudSidecar = await writePngSidecarExclusive(hudPath, {
      artifactKind: 'mask',
      source: { type: 'generated-normalized-region-mask', clientId: CLIENTS[1].clientId, caseId: 'B-hud-move', resolution, regions: hudRegions }
    })
    return {
      chest: chestPath,
      chestMetadataPath: chestSidecar.metadataPath,
      hud: hudPath,
      hudMetadataPath: hudSidecar.metadataPath,
      generated: true,
      chestRegions,
      hudRegions
    }
  } catch (error) {
    if (hudCreated) {
      try { await fs.promises.unlink(hudPath) } catch {}
    }
    throw error
  }
}

async function createResourcePackModelMask (runDirectory, resolution, hoverPosition, guiScale, clientId = CLIENTS[0].clientId) {
  if (!resolution || !Number.isSafeInteger(resolution.width) || resolution.width < 1 || !Number.isSafeInteger(resolution.height) || resolution.height < 1) {
    throw new TypeError('resource-pack model mask requires positive integer resolution dimensions')
  }
  if (!hoverPosition || !Number.isSafeInteger(hoverPosition.x) || !Number.isSafeInteger(hoverPosition.y)) {
    throw new TypeError('resource-pack model mask requires an integer GUI hover position')
  }
  if (!Number.isSafeInteger(guiScale) || guiScale < 1) throw new TypeError('resource-pack model mask requires a positive integer GUI scale')

  // Compare only the hovered inventory slot. Toasts, the world, and tooltip layout
  // can change between resource-pack reload frames without being model evidence.
  const halfSlot = 9 * guiScale
  const pixelBounds = {
    left: Math.max(0, hoverPosition.x - halfSlot),
    top: Math.max(0, hoverPosition.y - halfSlot),
    right: Math.min(resolution.width, hoverPosition.x + halfSlot),
    bottom: Math.min(resolution.height, hoverPosition.y + halfSlot)
  }
  if (pixelBounds.right <= pixelBounds.left || pixelBounds.bottom <= pixelBounds.top) {
    throw new RunnerError('resource_pack_model_mask_out_of_bounds', 'the hovered item slot is outside the client framebuffer', { hoverPosition, resolution })
  }
  const region = {
    left: pixelBounds.left / resolution.width,
    top: pixelBounds.top / resolution.height,
    right: pixelBounds.right / resolution.width,
    bottom: pixelBounds.bottom / resolution.height
  }
  const maskDirectory = path.join(runDirectory, 'masks')
  await fs.promises.mkdir(maskDirectory, { recursive: true })
  const maskPath = path.join(maskDirectory, 'resource-pack-model-mask.png')
  await fs.promises.writeFile(maskPath, encodeRgbaPng(resolution.width, resolution.height, createMaskBuffer(resolution.width, resolution.height, [region])), { flag: 'wx' })
  try {
    const sidecar = await writePngSidecarExclusive(maskPath, {
      artifactKind: 'mask',
      source: {
        type: 'generated-hovered-inventory-slot-mask',
        clientId,
        caseId: 'A-resource-pack-model-change',
        resolution,
        hoverPosition,
        guiScale,
        pixelBounds,
        regions: [region]
      }
    })
    return { path: maskPath, metadataPath: sidecar.metadataPath, pixelBounds, region, guiScale }
  } catch (error) {
    try { await fs.promises.unlink(maskPath) } catch {}
    throw error
  }
}

async function pulseForward (session, durationMs, signal) {
  const before = await session.status()
  const startPosition = statusSummary(before).position
  let pressed = false
  try {
    await session.key({ key: 'forward', action: 'press' })
    pressed = true
    await delay(durationMs, signal)
  } finally {
    if (pressed) await session.key({ key: 'forward', action: 'release' })
  }
  const after = await session.status()
  const endPosition = statusSummary(after).position
  const distance = startPosition && endPosition
    ? Math.hypot(endPosition.x - startPosition.x, endPosition.z - startPosition.z)
    : 0
  if (distance < 0.25) throw new RunnerError('movement_not_observed', 'forward key did not produce a measurable client position change', { startPosition, endPosition, distance })
  return { startPosition, endPosition, distance }
}

async function attemptCase (caseId, retryCount, runAttempt, { signal } = {}) {
  const attempts = []
  let value
  for (let attempt = 1; attempt <= retryCount + 1; attempt++) {
    if (signal?.aborted) throw signal.reason || new RunnerError('cancelled', 'rendered-client case was cancelled')
    const startedAt = new Date().toISOString()
    try {
      value = await runAttempt(attempt)
      attempts.push({ attempt, status: 'passed', startedAt, endedAt: new Date().toISOString() })
      return { caseId, status: 'passed', attempts, value }
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error
      attempts.push({ attempt, status: 'failed', startedAt, endedAt: new Date().toISOString(), error: { code: error.code || 'case_failed', message: error.message } })
      if (attempt > retryCount) break
    }
  }
  return { caseId, status: 'failed', attempts, value: null }
}

async function waitForReconnectWhileOtherOnline (reconnectPromise, otherSession, { pollIntervalMs, signal, sleep = delay } = {}) {
  let pending = true
  let value
  let reconnectError
  let onlineSamples = 0
  const completion = Promise.resolve(reconnectPromise).then(
    result => ({ result }),
    error => ({ error })
  )
  while (pending) {
    const outcome = await Promise.race([
      completion,
      sleep(Math.min(pollIntervalMs, 250), signal).then(() => null)
    ])
    if (outcome) {
      pending = false
      value = outcome.result
      reconnectError = outcome.error
      continue
    }
    const status = await otherSession.status()
    if (status.connected !== true) throw new RunnerError('other_client_disconnected', 'client B disconnected while client A was reconnecting')
    onlineSamples++
  }
  if (reconnectError) throw new RunnerError('client_reconnect_failed', `client A could not restart: ${reconnectError.message}`)
  return { value, onlineSamples }
}

async function createSessionCancellable (createSession, options, allSessions, pendingStarts, signal) {
  const pending = Promise.resolve().then(() => createSession(options)).then(async session => {
    allSessions.push(session)
    if (signal?.aborted) {
      try { await session.close() } catch {}
      throw signal.reason || new RunnerError('cancelled', 'client launch was cancelled')
    }
    return session
  })
  pendingStarts.add(pending)
  pending.then(() => pendingStarts.delete(pending), () => pendingStarts.delete(pending))
  if (!signal) return await pending

  let removeAbortListener
  const aborted = new Promise((resolve, reject) => {
    const rejectAbort = () => reject(signal.reason || new RunnerError('cancelled', 'client launch was cancelled'))
    if (signal.aborted) {
      rejectAbort()
      return
    }
    signal.addEventListener('abort', rejectAbort, { once: true })
    removeAbortListener = () => signal.removeEventListener('abort', rejectAbort)
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    removeAbortListener?.()
  }
}

function setHudForClient (server, username) {
  const objective = 'mfqa'
  const team = 'mfqa_b'
  const bossbar = 'mineflayer:client_b'
  server.server.sendCommand(`bossbar remove ${bossbar}`)
  server.server.sendCommand(`team remove ${team}`)
  server.server.sendCommand(`scoreboard objectives remove ${objective}`)
  server.server.sendCommand(`scoreboard objectives add ${objective} dummy {"text":"RC2 client QA"}`)
  server.server.sendCommand(`scoreboard players set ${username} ${objective} 26`)
  server.server.sendCommand(`team add ${team} {"text":"Client B"}`)
  server.server.sendCommand(`team modify ${team} color blue`)
  server.server.sendCommand(`team join ${team} ${username}`)
  server.server.sendCommand(`scoreboard objectives setdisplay sidebar.team.blue ${objective}`)
  server.server.sendCommand(`bossbar add ${bossbar} {"text":"CLIENT B • 26.4.1"}`)
  server.server.sendCommand(`bossbar set ${bossbar} players ${username}`)
  server.server.sendCommand(`bossbar set ${bossbar} max 100`)
  server.server.sendCommand(`bossbar set ${bossbar} value 26`)
  server.server.sendCommand(`title ${username} title {"text":"CLIENT B","color":"aqua"}`)
  server.server.sendCommand(`title ${username} subtitle {"text":"parallel rendered acceptance"}`)
  server.server.sendCommand(`title ${username} actionbar {"text":"B ONLY • 26.4.1"}`)
}

function resourcePackSwordCommand () {
  const customName = `{text:${JSON.stringify('MINEFLAYER 26.4 QA')},color:${JSON.stringify('#ff37be')},italic:false}`
  const lore = [
    { text: 'RESOURCE PACK FIXTURE', color: 'aqua', italic: false },
    { text: 'model: mineflayer:item/fixture_marker', color: 'gray', italic: false }
  ].map(line => `{text:${JSON.stringify(line.text)},color:${JSON.stringify(line.color)},italic:false}`).join(',')
  return `item replace block 0 64 3 container.0 with minecraft:diamond_sword[minecraft:custom_model_data={strings:["mineflayer-26.4-qa"]},minecraft:custom_name=${customName},minecraft:lore=[${lore}]]`
}

function tooltipPaperCommand (slotIndex) {
  const customName = `{text:${JSON.stringify('BACKGROUND SLOT SWITCH')},color:${JSON.stringify('#ffca55')},italic:false}`
  const lore = `{text:${JSON.stringify('Virtual cursor proof')},color:${JSON.stringify('gray')},italic:false}`
  return `item replace block 0 64 3 container.${slotIndex} with minecraft:paper[minecraft:custom_name=${customName},minecraft:lore=[${lore}]]`
}

function setupWorld (server, { resourcePackTest = false } = {}) {
  server.server.sendCommand('difficulty peaceful')
  server.server.sendCommand('forceload add -6 -6 6 6')
  server.server.sendCommand('forceload add 26 -6 38 6')
  server.server.sendCommand('gamerule advance_time false')
  server.server.sendCommand('time set noon')
  server.server.sendCommand('weather clear')
  server.server.sendCommand('fill -6 63 -6 6 63 6 minecraft:smooth_stone')
  server.server.sendCommand('fill 26 63 -6 38 63 6 minecraft:smooth_stone')
  server.server.sendCommand('setblock 0 64 3 minecraft:chest[facing=north,type=single]')
  server.server.sendCommand(resourcePackTest
    ? resourcePackSwordCommand()
    : 'item replace block 0 64 3 container.13 with minecraft:diamond_sword')
  server.server.sendCommand(tooltipPaperCommand(resourcePackTest ? 1 : 9))
  if (resourcePackTest) {
    server.server.sendCommand('summon minecraft:text_display 0.5 65.5 3.0 {text:{text:"M",font:"mineflayer:qa_marker"},billboard:"center",background:0,shadow:1b,see_through:1b}')
  }
  server.server.sendCommand('forceload remove -6 -6 6 6')
  server.server.sendCommand('forceload remove 26 -6 38 6')
}

async function hoverChestItem (session, config, { signal, label = 'client A chest item', resourcePackTest = false, slotIndex, expectedItemId } = {}) {
  const scale = Math.max(1, Math.floor(Math.min(config.resolution.width / 320, config.resolution.height / 240)))
  const warmupPosition = { x: 0, y: 0 }
  const guiWidth = Math.ceil(config.resolution.width / scale)
  const guiHeight = Math.ceil(config.resolution.height / scale)
  const firstSlotIndex = resourcePackTest ? 0 : 13
  const firstSlotX = resourcePackTest ? Math.floor((guiWidth / 2 - 72) * scale) : Math.floor(config.resolution.width / 2)
  const hoverPosition = {
    x: firstSlotX + (slotIndex - firstSlotIndex) * 18 * scale,
    y: resourcePackTest
      ? Math.floor((guiHeight / 2 - 57) * scale)
      : Math.max(0, Math.min(config.resolution.height - 1, Math.floor(config.resolution.height / 2 - 39 * scale)))
  }
  await session.mouse({ ...warmupPosition, button: 'none', action: 'move' })
  await session.status()
  await session.mouse({ ...hoverPosition, button: 'none', action: 'move' })
  const hoverStatus = await waitForStatus(session, value =>
    value.containerHover?.available === true &&
    value.containerHover.widgetHovered === true &&
    value.containerHover.hoveredSlotIndex === slotIndex &&
    value.containerHover.hoveredItemId === expectedItemId, {
    timeoutMs: config.timeoutMs,
    pollIntervalMs: config.pollIntervalMs,
    signal,
    label
  })
  if (config.backgroundMode && !isBackgroundClientUnfocused(hoverStatus)) {
    throw new RunnerError('background_gui_input_focused_client', `${label} GUI hover was not processed while the client was unfocused`, statusSummary(hoverStatus))
  }
  return {
    warmupPosition,
    hoverPosition,
    hoverStatus: {
      available: hoverStatus.containerHover.available,
      widgetHovered: hoverStatus.containerHover.widgetHovered,
      hoveredSlotIndex: hoverStatus.containerHover.hoveredSlotIndex,
      hoveredItemId: hoverStatus.containerHover.hoveredItemId,
      windowActive: hoverStatus.windowActive,
      nativeWindowFocused: hoverStatus.nativeWindowFocused,
      nativeWindowFocusable: hoverStatus.nativeWindowFocusable,
      backgroundModeEnabled: hoverStatus.backgroundModeEnabled
    }
  }
}

async function hoverChestSword (session, config, { signal, label = 'client A chest sword', resourcePackTest = false } = {}) {
  return await hoverChestItem(session, config, {
    signal,
    label,
    resourcePackTest,
    slotIndex: resourcePackTest ? 0 : 13,
    expectedItemId: 'minecraft:diamond_sword'
  })
}

async function runRenderedAcceptance (rawConfig, dependencies = {}) {
  const taskRoot = dependencies.taskRoot ?? TASK_ROOT
  const config = validateConfig(rawConfig, { taskRoot, repositoryRoot: dependencies.repositoryRoot || REPOSITORY_ROOT })
  const runId = dependencies.runId || (dependencies.createRunId || safeRunId)()
  if (typeof runId !== 'string' || !/^rendered-client-[A-Za-z0-9-]{1,57}$/.test(runId) || runId.length > 64) {
    throw new RunnerError('invalid_run_id', 'runId must be a safe rendered-client identifier')
  }
  const outputRoot = await (dependencies.ensureSafeOutputRoot || ensureSafeOutputRoot)(taskRoot, config.outputRoot)
  const runDirectory = await (dependencies.createRunDirectory || createRunDirectory)(outputRoot, runId)
  const report = {
    schemaVersion: 1,
    runId,
    version: '26.4.1',
    clientProfile: '26.4.1-Fabric',
    authMode: 'offline-synthetic-identities',
    status: 'running',
    taskRoot,
    startedAt: new Date().toISOString(),
    outputRoot: runDirectory,
    clients: [],
    cases: [],
    captures: [],
    comparisons: [],
    masks: null,
    coverage: {
      renderedDualClient: { status: 'not-tested' },
      focusSwitchAndConcurrentScreenshots: { status: 'not-tested' },
      chestGui: { status: 'not-tested' },
      itemTooltip: { status: 'not-tested' },
      hud: { status: 'not-tested' },
      reconnectWhileOtherClientOnline: { status: 'not-tested' },
      resourcePackAcceptRejectRemoveFailureRecovery: {
        status: 'not-tested',
        reason: 'resourcePackTest is disabled; no local resource pack is requested.'
      },
      backgroundRenderedOperations: {
        status: config.backgroundMode ? 'running' : 'not-requested',
        reason: config.backgroundMode ? null : 'backgroundMode is disabled in the selected config.'
      },
      customLoreModelFontAndDisplayEntity: {
        status: 'not-tested',
        reason: 'The initial scene uses a vanilla diamond sword and does not install a custom resource pack.'
      }
    },
    overlap: null,
    focus: null,
    background: null,
    reconnect: null,
    resourceCapacity: null,
    bridgeJar: null,
    server: null,
    resourcePack: null,
    cleanup: { clients: [], server: null, resourcePackServer: null },
    error: null
  }
  const allSessions = []
  const pendingStarts = new Set()
  const sessions = new Map()
  let server = null
  let resourcePackFixture = null
  let resourcePackServer = null
  let desktopBaseline = null
  let desktopPreflight = null
  const createSession = dependencies.createSession || createRenderedClientSession
  const startServer = dependencies.startServer || startRenderedVanillaServer
  const capacityProvider = dependencies.capacityProvider || createLocalResourceLimitProvider({
    outputDir: runDirectory,
    gpuPollIntervalMs: 500,
    gpuStaleAfterMs: 5000,
    policy: {
      renderedVramPerCaseBytes: config.renderedVramPerClientBytes,
      renderedVramReserveBytes: config.renderedVramReserveBytes
    }
  })
  const compareImpl = dependencies.compareImpl || compareRenderedImages
  const waitForStableScreenshotImpl = dependencies.waitForStableScreenshot || waitForStableScreenshot
  const captureImpl = dependencies.captureImpl || capture
  const readDesktopStateImpl = dependencies.readDesktopState || readDesktopState
  const sleep = dependencies.sleep || delay
  const signal = dependencies.signal

  try {
    if (!(dependencies.bridgeJarExists || fs.existsSync)(config.bridgeJarPath)) {
      throw new RunnerError('missing_bridge_jar', `local Fabric client bridge JAR was not found: ${config.bridgeJarPath}`)
    }
    const bridgeStat = await fs.promises.lstat(config.bridgeJarPath)
    if (bridgeStat.isSymbolicLink() || !bridgeStat.isFile()) throw new RunnerError('invalid_bridge_jar', 'local Fabric client bridge path is not a regular file')
    const bridgeBytes = await fs.promises.readFile(config.bridgeJarPath)
    report.bridgeJar = {
      path: config.bridgeJarPath,
      sizeBytes: bridgeStat.size,
      sha256: crypto.createHash('sha256').update(bridgeBytes).digest('hex')
    }
    const capacity = await getRendererCapacity(capacityProvider, config, { now: dependencies.now || Date.now, sleep })
    capacity.policy = {
      renderedVramPerClientBytes: config.renderedVramPerClientBytes,
      renderedVramReserveBytes: config.renderedVramReserveBytes,
      note: 'estimated per-client VRAM budget for fixed 1280x720-class QA rendering without shaders; actual usage is observed after launch'
    }
    report.resourceCapacity = capacity

    if (config.backgroundMode) {
      desktopPreflight = await readDesktopStateImpl()
      if (typeof desktopPreflight?.foregroundWindowHandle !== 'string' || !Number.isSafeInteger(desktopPreflight.foregroundProcessId) ||
        !Number.isSafeInteger(desktopPreflight.cursor?.x) || !Number.isSafeInteger(desktopPreflight.cursor?.y)) {
        throw new RunnerError('background_desktop_evidence_invalid', 'read-only desktop baseline is missing its foreground identity or cursor coordinates')
      }
      report.background = {
        mode: 'background-unfocused',
        requirements: {
          noWindowFocusRequests: true,
          noGlobalKeyboardOrMouseInjection: true,
          noSystemCursorMovement: true,
          screenshotsFromClientFramebuffer: true
        },
        desktopPreflight,
        desktopBaseline: null,
        desktopCheckpoints: [],
        clientsInactiveBeforeActions: null,
        actionLog: null,
        pairedCapture: null
      }
    }
    const verifyDesktopCheckpoint = async stage => {
      if (!config.backgroundMode) return null
      const state = await readDesktopStateImpl()
      const unchanged = sameDesktopFocus(desktopBaseline, state)
      const clientProcessIds = [...sessions.values()]
        .filter(session => session.closed !== true && Number.isSafeInteger(session.child?.pid))
        .map(session => session.child.pid)
      const foregroundIsClient = clientProcessIds.includes(state.foregroundProcessId)
      report.background.desktopCheckpoints.push({
        stage,
        at: new Date().toISOString(),
        state,
        unchanged,
        foregroundIsClient,
        clientProcessIds,
        cursorUnchangedFromBaseline: sameSystemCursor(desktopBaseline, state)
      })
      if (foregroundIsClient) {
        throw new RunnerError('background_client_took_desktop_focus', `a rendered client owns the desktop foreground at ${stage}`, {
          stage,
          actual: state,
          clientProcessIds
        })
      }
      return state
    }

    let serverProperties = { ...config.serverProperties }
    if (config.resourcePackTest) {
      const createFixture = dependencies.createResourcePackFixture || createResourcePackFixture
      const serveFixture = dependencies.serveResourcePackFixture || serveResourcePackFixture
      resourcePackFixture = createFixture({ outputRoot: path.join(runDirectory, 'resource-pack-fixture') })
      resourcePackServer = await serveFixture(resourcePackFixture)
      serverProperties = {
        ...serverProperties,
        'resource-pack': resourcePackServer.url,
        'resource-pack-sha1': resourcePackFixture.sha1,
        'resource-pack-id': RESOURCE_PACK_ID,
        'require-resource-pack': 'false'
      }
      report.resourcePack = {
        packId: RESOURCE_PACK_ID,
        packFormat: resourcePackFixture.resourcePackFormat,
        sizeBytes: resourcePackFixture.sizeBytes,
        sha1: resourcePackFixture.sha1,
        localUrl: resourcePackServer.url,
        initialClients: null,
        reconnect: null,
        removal: null
      }
    }

    const serverRunId = dependencies.serverRunId || (dependencies.createServerRunId || createRunId)()
    server = await startServer({
      runId: serverRunId,
      taskRoot,
      serverJarDir: dependencies.serverJarDir ?? SERVER_DIRECTORY,
      extraProperties: serverProperties,
      enableDebugServerPackCommand: config.resourcePackTest,
      signal
    })
    report.server = {
      runId: server.runId,
      host: server.host,
      port: server.port,
      jarSha1: server.jarSha1,
      jarSizeBytes: server.jarSizeBytes,
      startedAt: server.startedAt,
      worldDirectory: server.runDirectory
    }

    if (config.backgroundMode) {
      desktopBaseline = await readDesktopStateImpl()
      if (typeof desktopBaseline?.foregroundWindowHandle !== 'string' || !Number.isSafeInteger(desktopBaseline.foregroundProcessId) ||
        !Number.isSafeInteger(desktopBaseline.cursor?.x) || !Number.isSafeInteger(desktopBaseline.cursor?.y)) {
        throw new RunnerError('background_desktop_evidence_invalid', 'read-only desktop baseline is missing its foreground identity or cursor coordinates')
      }
      report.background.desktopBaseline = desktopBaseline
      report.background.desktopCheckpoints.push({
        stage: 'background-baseline-before-client-launch',
        at: new Date().toISOString(),
        state: desktopBaseline,
        unchangedSincePreflight: sameDesktopFocus(desktopPreflight, desktopBaseline),
        cursorUnchangedSincePreflight: sameSystemCursor(desktopPreflight, desktopBaseline)
      })
    }
    await verifyDesktopCheckpoint('after-server-start-before-client-launch')

    setupWorld(server, { resourcePackTest: config.resourcePackTest })
    const allocateBridgePort = createBridgePortAllocator()
    const launchResults = await Promise.allSettled(CLIENTS.map(async spec => {
      return await createSessionCancellable(createSession, {
        outputRoot: path.join(runDirectory, 'clients'),
        bridgeJarPath: config.bridgeJarPath,
        javaPath: config.javaPath,
        minecraftRoot: config.minecraftRoot,
        clientId: spec.clientId,
        bridgePort: await allocateBridgePort(),
        serverPackPolicy: config.resourcePackTest
          ? (spec.id === 'client-b' ? 'disabled' : 'enabled')
          : 'prompt',
        localServer: { host: server.host, port: server.port },
        resolution: config.resolution,
        backgroundMode: config.backgroundMode,
        bridgeReadyTimeoutMs: config.bridgeReadyTimeoutMs,
        requestTimeoutMs: config.requestTimeoutMs
      }, allSessions, pendingStarts, signal)
    }))
    for (let index = 0; index < CLIENTS.length; index++) {
      const result = launchResults[index]
      if (result.status === 'fulfilled') {
        const session = result.value
        const spec = CLIENTS[index]
        sessions.set(spec.id, session)
      }
    }
    const launchError = launchResults.find(result => result.status === 'rejected')
    if (launchError) throw new RunnerError('client_launch_failed', `a rendered client failed to start: ${launchError.reason?.message || 'unknown error'}`)

    const connectionResults = await Promise.all(CLIENTS.map(async spec => {
      const session = sessions.get(spec.id)
      const status = await waitForStatus(session, value => value.connected === true && (!config.backgroundMode || isBackgroundClientUnfocused(value)), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: config.backgroundMode
          ? `${spec.id} to join the isolated Vanilla server without taking desktop focus`
          : `${spec.id} to join the isolated Vanilla server`
      })
      const connectedAtMs = Date.now()
      return { spec, session, status, connectedAtMs }
    }))
    for (const connection of connectionResults) {
      report.clients.push({
        id: connection.spec.id,
        clientId: connection.session.clientId,
        username: connection.session.username,
        gameDir: connection.session.gameDir,
        backgroundMode: config.backgroundMode,
        windowActiveAtConnect: connection.status.windowActive,
        nativeWindowFocusedAtConnect: connection.status.nativeWindowFocused,
        nativeWindowFocusableAtConnect: connection.status.nativeWindowFocusable,
        connectedAt: new Date(connection.connectedAtMs).toISOString(),
        initialStatus: statusSummary(connection.status)
      })
    }
    if (config.backgroundMode) {
      const inactiveStatuses = await Promise.all(CLIENTS.map(spec => sessions.get(spec.id).status()))
      report.background.clientsInactiveBeforeActions = inactiveStatuses.every(status => status.connected === true && isBackgroundClientUnfocused(status))
      report.background.clientStatusesBeforeActions = inactiveStatuses.map(statusSummary)
      if (!report.background.clientsInactiveBeforeActions) {
        throw new RunnerError('background_clients_not_inactive', 'both clients must remain unfocused before the first background input action', {
          clients: inactiveStatuses.map(statusSummary)
        })
      }
    }
    await verifyDesktopCheckpoint('after-client-launch-and-connect')
    if (new Set(connectionResults.map(value => value.session.username)).size !== 2 || new Set(connectionResults.map(value => value.session.gameDir)).size !== 2) {
      throw new RunnerError('client_isolation_failed', 'the two rendered clients share an identity or game directory')
    }
    const postLaunchCapacity = await getPostLaunchResourceSnapshot(capacityProvider, config, { sleep, signal })
    report.resourceCapacity.afterClientLaunch = postLaunchCapacity
    if (!postLaunchCapacity.passed) {
      throw new RunnerError('renderer_resource_reserve_not_met', 'measured resource reserve was not maintained with two rendered clients active', postLaunchCapacity)
    }

    const sessionA = sessions.get('client-a')
    const sessionB = sessions.get('client-b')
    if (config.resourcePackTest) {
      const packAStatus = await waitForStatus(sessionA, value => value.connected === true &&
        value.resourcePack?.state === 'active' &&
        value.resourcePack.activeServerPackIds?.some(id => id.includes(RESOURCE_PACK_ID)) &&
        hasResourcePackResponses(value, RESOURCE_PACK_ID, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED']), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'client A to accept and apply the local server resource pack'
      })
      await waitForStatus(sessionB, value => value.connected === true && value.resourcePack?.state === 'none', {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'client B to remain connected with server packs disabled'
      })
      await sleep(500, signal)
      const stableBStatus = await sessionB.status()
      const getRequestCount = resourcePackServer.getRequestCount()
      if (stableBStatus.connected !== true || stableBStatus.resourcePack?.state !== 'none' || getRequestCount !== 1) {
        throw new RunnerError('resource_pack_policy_observation_failed', 'enabled and disabled client policies did not produce one applied pack and one connected no-download client', {
          clientA: packAStatus.resourcePack,
          clientB: stableBStatus.resourcePack,
          clientBConnected: stableBStatus.connected === true,
          localGetRequestCount: getRequestCount
        })
      }
      report.resourcePack.initialClients = {
        clientA: {
          policy: 'enabled',
          connected: packAStatus.connected === true,
          state: packAStatus.resourcePack.state,
          activeServerPackIds: packAStatus.resourcePack.activeServerPackIds,
          evidence: resourcePackEvidence(packAStatus)
        },
        clientB: {
          policy: 'disabled',
          connected: stableBStatus.connected === true,
          state: stableBStatus.resourcePack.state,
          activeServerPackIds: stableBStatus.resourcePack.activeServerPackIds,
          eventEvidence: {
            ...resourcePackEvidence(stableBStatus),
            disabledPolicyNoDownload: getRequestCount === 1
          },
          evidence: 'client stayed connected, no server pack became active, and it caused no local HTTP GET'
        },
        localGetRequestCount: getRequestCount
      }
      const clientBEvidence = resourcePackEvidence(stableBStatus)
      report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.disabledPolicyNoDownload = getRequestCount === 1
      report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.declinedResponseObserved = clientBEvidence.declinedResponseObserved
      report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.rejectionStatus = clientBEvidence.declinedResponseStatus
    }
    const captureMasks = await createCaptureMasks(runDirectory, config.resolution, config.comparison.maskPath)
    report.masks = captureMasks
    const usernameA = sessionA.username
    const usernameB = sessionB.username
    if (!/^MF[a-f0-9]{10}$/.test(usernameA) || !/^MF[a-f0-9]{10}$/.test(usernameB)) throw new RunnerError('unsafe_client_identity', 'rendered session did not use a synthetic offline identity')

    server.server.sendCommand(`gamemode creative ${usernameA}`)
    server.server.sendCommand(`gamemode creative ${usernameB}`)
    server.server.sendCommand(`tp ${usernameA} 0.5 64 0.5 0 20`)
    server.server.sendCommand(`tp ${usernameB} 32.5 64 0.5 0 0`)

    let fontDisplayEvidence = null
    if (config.resourcePackTest) {
      await sessionA.look({ yaw: 0, pitch: 0 })
      const displayReadyStatus = await waitForStatus(sessionA, value => value.connected === true &&
        value.resourcePack?.state === 'active' && value.screen == null &&
        value.position && Math.abs(value.position.x - 0.5) < 2 && Math.abs(value.position.z - 0.5) < 2, {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'client A to render the resource-pack font on the Text Display in the world'
      })
      const stableDisplayFrame = await waitForStableScreenshotImpl(sessionA, {
        name: 'a-custom-font-text-display',
        timeoutMs: config.timeoutMs,
        intervalMs: 250,
        sampleCount: 3,
        maxFrameChangedPixelRatio: 0.002,
        maxRedPixelRatio: 0.35,
        screenPredicate: value => value.connected === true && value.screen == null,
        signal,
        sleep
      })
      const displayCapture = await captureImpl(sessionA, runDirectory, 'A-custom-font-text-display', 1, 'a-custom-font-text-display', {
        screenshotResult: stableDisplayFrame.screenshotResult,
        screenshotStability: stableDisplayFrame.proof,
        statusSnapshot: displayReadyStatus
      })
      if (displayCapture.metadata.clientId !== sessionA.clientId || displayCapture.caseId !== 'A-custom-font-text-display' ||
        stableDisplayFrame.proof?.stable !== true || stableDisplayFrame.proof?.sampleCount !== 3) {
        throw new RunnerError('font_display_capture_evidence_invalid', 'the custom-font Text Display screenshot did not come from three stable frames of client A', {
          clientId: displayCapture.metadata.clientId,
          expectedClientId: sessionA.clientId,
          caseId: displayCapture.caseId,
          stability: stableDisplayFrame.proof
        })
      }
      const captureRecord = {
        path: displayCapture.path,
        metadataPath: displayCapture.metadataPath,
        sha256: displayCapture.metadata.sha256,
        clientId: displayCapture.metadata.clientId,
        actionId: displayCapture.metadata.actionId || null,
        frameSequence: displayCapture.metadata.frameSequence || null,
        caseId: displayCapture.caseId,
        attempt: displayCapture.attempt
      }
      report.captures.push(captureRecord)
      report.coverage.customLoreModelFontAndDisplayEntity = {
        status: 'captured-for-visual-review',
        capture: displayCapture.path,
        customNameAndLore: 'captured in the client A chest tooltip case',
        customModelData: 'captured in the client A active and removed resource-pack model comparison',
        customFont: { status: 'captured-for-visual-review', capture: displayCapture.path },
        textDisplay: { status: 'captured-for-visual-review', entityType: 'minecraft:text_display', capture: displayCapture.path },
        resourcePackActive: displayReadyStatus.resourcePack?.state === 'active',
        stableFrameCount: stableDisplayFrame.proof.sampleCount,
        reason: 'A real client framebuffer capture was collected after the local resource pack became active; inspect this PNG before marking rendered glyph visibility as passed.'
      }
      fontDisplayEvidence = {
        caseId: 'A-custom-font-text-display',
        status: 'captured-for-visual-review',
        attempts: [{ attempt: 1, status: 'captured-for-visual-review' }],
        value: { capture: captureRecord, resourcePackState: displayReadyStatus.resourcePack?.state, stability: stableDisplayFrame.proof }
      }
    }

    const caseAPromise = attemptCase('A-chest', config.retryCount, async attempt => {
      await sessionA.closeScreen().catch(() => {})
      const beforeStatus = await waitForStatus(sessionA, value => value.position && Math.abs(value.position.x - 0.5) < 2 && Math.abs(value.position.z - 0.5) < 2, {
        timeoutMs: config.timeoutMs, pollIntervalMs: config.pollIntervalMs, signal, label: 'client A at chest staging position'
      })
      await sessionA.look({ yaw: 0, pitch: 20 })
      const targetStatus = await waitForStatus(sessionA, value => value.target?.type === 'block' && value.target.x === 0 && value.target.y === 64 && value.target.z === 3, {
        timeoutMs: config.timeoutMs, pollIntervalMs: config.pollIntervalMs, signal, label: 'client A crosshair on the chest'
      })
      const baselineCapture = await captureImpl(sessionA, runDirectory, 'A-chest', attempt, `a-before-${attempt}`)
      await sessionA.interact()
      const openStatus = await waitForStatus(sessionA, value => /chest/i.test(value.screenTitle || '') || /chest/i.test(value.screen || ''), {
        timeoutMs: config.timeoutMs, pollIntervalMs: config.pollIntervalMs, signal, label: 'client A chest screen'
      })
      if (openStatus.connected !== true) throw new RunnerError('client_disconnected', 'client A disconnected while opening the chest')
      const hover = await hoverChestSword(sessionA, config, {
        signal,
        resourcePackTest: config.resourcePackTest,
        label: config.resourcePackTest
          ? 'client A GUI hover on the custom diamond sword in chest slot 0'
          : 'client A GUI hover on the diamond sword in chest slot 13'
      })
      await sleep(config.hoverStableMs, signal)
      const actualCapture = await captureImpl(sessionA, runDirectory, 'A-chest', attempt, `a-chest-open-${attempt}`)
      const compared = await compareCapturePair(baselineCapture, actualCapture, runDirectory, `a-chest-${attempt}`, config, compareImpl, captureMasks.chest)
      let slotSwitch = null
      if (config.backgroundMode) {
        const secondSlotIndex = config.resourcePackTest ? 1 : 9
        const secondHover = await hoverChestItem(sessionA, config, {
          signal,
          resourcePackTest: config.resourcePackTest,
          slotIndex: secondSlotIndex,
          expectedItemId: 'minecraft:paper',
          label: 'client A background virtual cursor switch to the second chest item'
        })
        await sleep(config.hoverStableMs, signal)
        const secondCapture = await captureImpl(sessionA, runDirectory, 'A-chest-slot-switch', attempt, `a-chest-slot-${secondSlotIndex}-${attempt}`)
        const slotComparison = await compareCapturePair(actualCapture, secondCapture, runDirectory, `a-chest-slot-switch-${attempt}`, config, compareImpl, captureMasks.chest)
        if (slotComparison.comparison?.passed !== true) {
          throw new RunnerError('background_slot_switch_visual_not_observed', 'A virtual GUI cursor moved to the second item, but the tooltip screenshot difference was not verified', {
            firstHover: hover.hoverStatus,
            secondHover: secondHover.hoverStatus,
            comparison: slotComparison
          })
        }
        slotSwitch = {
          fromSlotIndex: config.resourcePackTest ? 0 : 13,
          fromItemId: 'minecraft:diamond_sword',
          toSlotIndex: secondSlotIndex,
          toItemId: 'minecraft:paper',
          hoverStatus: secondHover.hoverStatus,
          screenshot: secondCapture,
          comparison: slotComparison
        }
      }
      return {
        baselineCapture,
        actualCapture,
        comparison: compared,
        position: statusSummary(beforeStatus).position,
        target: targetStatus.target,
        screen: openStatus.screen,
        screenTitle: openStatus.screenTitle || null,
        warmupPosition: hover.warmupPosition,
        hoverPosition: hover.hoverPosition,
        hoverStatus: hover.hoverStatus,
        slotSwitch
      }
    }, { signal })

    const caseBPromise = attemptCase('B-hud-move', config.retryCount, async attempt => {
      const beforeStatus = await waitForStatus(sessionB, value => value.position && Math.abs(value.position.x - 32.5) < 2, {
        timeoutMs: config.timeoutMs, pollIntervalMs: config.pollIntervalMs, signal, label: 'client B at HUD staging position'
      })
      const baselineCapture = await captureImpl(sessionB, runDirectory, 'B-hud-move', attempt, `b-before-${attempt}`)
      setHudForClient(server, usernameB)
      const movement = await pulseForward(sessionB, 800, signal)
      server.server.sendCommand(`scoreboard players set ${usernameB} mfqa 27`)
      server.server.sendCommand('bossbar set mineflayer:client_b value 27')
      server.server.sendCommand(`title ${usernameB} actionbar {"text":"B BACKGROUND MOVE","color":"gold"}`)
      await sleep(500, signal)
      const afterHudStatus = await sessionB.status()
      if (afterHudStatus.connected !== true) throw new RunnerError('client_disconnected', 'client B disconnected while showing its HUD')
      if (config.backgroundMode && !isBackgroundClientUnfocused(afterHudStatus)) {
        throw new RunnerError('background_hud_update_focused_client', 'client B HUD update was not rendered while client B was unfocused', statusSummary(afterHudStatus))
      }
      await sleep(config.hoverStableMs, signal)
      const actualCapture = await captureImpl(sessionB, runDirectory, 'B-hud-move', attempt, `b-hud-move-${attempt}`)
      const compared = await compareCapturePair(baselineCapture, actualCapture, runDirectory, `b-hud-${attempt}`, config, compareImpl, captureMasks.hud)
      return { baselineCapture, actualCapture, comparison: compared, movement, before: statusSummary(beforeStatus), after: statusSummary(afterHudStatus) }
    }, { signal })

    const [caseA, caseB] = await Promise.all([caseAPromise, caseBPromise])
    report.cases.push(caseA, caseB)
    for (const caseResult of [caseA, caseB]) {
      if (caseResult.value) {
        report.captures.push(...[caseResult.value.baselineCapture, caseResult.value.actualCapture].map(value => ({ path: value.path, metadataPath: value.metadataPath, sha256: value.metadata.sha256, caseId: value.caseId, attempt: value.attempt })))
        report.comparisons.push(caseResult.value.comparison)
        if (caseResult.value.slotSwitch) {
          const value = caseResult.value.slotSwitch.screenshot
          report.captures.push({ path: value.path, metadataPath: value.metadataPath, sha256: value.metadata.sha256, actionId: value.metadata.actionId, frameSequence: value.metadata.frameSequence, caseId: value.caseId, attempt: value.attempt })
          report.comparisons.push(caseResult.value.slotSwitch.comparison)
        }
      }
    }

    const initialSceneEvidence = {
      clientA: {
        screenTitle: caseA.value.screenTitle || caseA.value.screen || null,
        containerHover: caseA.value.hoverStatus,
        screenshot: caseA.value.actualCapture,
        slotSwitch: caseA.value.slotSwitch
      },
      clientB: {
        movement: caseB.value.movement,
        screenshot: caseB.value.actualCapture
      }
    }
    if (config.backgroundMode) {
      await verifyDesktopCheckpoint('after-background-actions-before-paired-capture')
      report.background.actionLog = [sessionA, sessionB].map(session => ({
        clientId: session.clientId,
        player: session.username,
        backgroundMode: session.backgroundMode === true,
        actions: session.metadata?.actions || []
      }))
      report.background.pairedCapture = await captureBackgroundPair(sessionA, sessionB, runDirectory, captureImpl, {
        timeoutMs: config.timeoutMs,
        signal,
        desktopBaseline,
        readDesktopStateImpl,
        initialSceneEvidence,
        clientProcessIds: [sessionA, sessionB].map(session => session.child?.pid).filter(Number.isSafeInteger)
      })
      report.cases.push({
        caseId: 'background-unfocused-concurrent-screenshots',
        status: report.background.pairedCapture.verified ? 'passed' : 'failed',
        attempts: [{ attempt: 1, status: report.background.pairedCapture.verified ? 'passed' : 'failed' }],
        value: report.background.pairedCapture
      })
      report.captures.push(...report.background.pairedCapture.concurrentScreenshots.captures.map(value => ({
        path: value.path,
        metadataPath: value.metadataPath,
        sha256: value.sha256,
        actionId: value.actionId,
        frameSequence: value.frameSequence,
        caseId: 'background-unfocused-concurrent-screenshots',
        attempt: 1
      })))
      report.coverage.backgroundRenderedOperations = {
        status: report.background.pairedCapture.verified
          ? (report.background.pairedCapture.desktop.focusUnchangedFromRunStart ? 'passed' : 'partially-verified')
          : 'failed',
        clientsInactiveBeforeActions: report.background.clientsInactiveBeforeActions,
        desktopFocusUnchangedDuringCapture: report.background.pairedCapture.desktop.focusUnchangedDuringCapturePair,
        desktopFocusUnchangedFromRunStart: report.background.pairedCapture.desktop.focusUnchangedFromRunStart,
        foregroundOutsideClientsDuringCapture: report.background.pairedCapture.desktop.foregroundOutsideClientsBeforeCapture &&
          report.background.pairedCapture.desktop.foregroundOutsideClientsAfterCapture,
        systemCursorUnchangedDuringCapturePair: report.background.pairedCapture.desktop.cursorUnchangedDuringCapturePair,
        actionsHaveClientActionIds: allSessions.filter(session => [sessionA, sessionB].includes(session)).every(session => (session.metadata?.actions || []).some(action => ['mouse', 'key', 'look', 'interact'].includes(action.operation) && typeof action.actionId === 'string' && action.actionId.length > 0)),
        screenshotsHaveFreshFrames: report.background.pairedCapture.concurrentScreenshots.captures.every(value => value.frameSequence > value.minFrameSequence),
        clientActions: report.background.actionLog,
        concurrentScreenshots: report.background.pairedCapture.concurrentScreenshots
      }
      report.coverage.focusSwitchAndConcurrentScreenshots = {
        status: 'not-applicable',
        reason: 'Background mode keeps both client windows unfocused and preserves the unrelated desktop foreground window.'
      }
      if (!report.background.pairedCapture.verified) {
        throw new RunnerError('background_screenshot_pair_failed', 'background client actions and paired fresh-frame screenshots did not meet their verification criteria', report.background.pairedCapture)
      }
    } else {
      report.focus = await focusAndCapturePair(sessionA, sessionB, runDirectory, captureImpl, {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        initialSceneEvidence
      })
      report.cases.push({
        caseId: 'focus-switch-concurrent-screenshots',
        status: report.focus.verified ? 'passed' : 'failed',
        attempts: [{ attempt: 1, status: report.focus.verified ? 'passed' : 'failed' }],
        value: report.focus
      })
      report.captures.push(...report.focus.concurrentScreenshots.captures.map(value => ({
        path: value.path,
        metadataPath: value.metadataPath,
        sha256: value.sha256,
        caseId: 'focus-switch-concurrent-screenshots',
        attempt: 1
      })))
      report.coverage.focusSwitchAndConcurrentScreenshots = {
        status: report.focus.verified ? 'passed' : 'failed',
        targetOrder: report.focus.focusTransitions.map(value => value.targetClient),
        clientReportedFocusConsistency: report.focus.clientReportedFocusConsistency,
        requestSkewMs: report.focus.concurrentScreenshots.requestSkewMs,
        maxRequestSkewMs: report.focus.concurrentScreenshots.maxRequestSkewMs,
        sceneAfterCases: report.focus.sceneAfterCases
      }
      if (!report.focus.verified) throw new RunnerError('focus_screenshot_pair_failed', 'focus switching and concurrent paired screenshots did not meet their verification criteria', report.focus)
    }
    if (fontDisplayEvidence) report.cases.push(fontDisplayEvidence)

    const overlapStartMs = Math.max(...connectionResults.map(value => value.connectedAtMs))
    const [clientAStillOnline, clientBStillOnline] = await Promise.all([sessionA.status(), sessionB.status()])
    const initialOverlapEndMs = Date.now()
    report.overlap = {
      verified: clientAStillOnline.connected === true && clientBStillOnline.connected === true && initialOverlapEndMs > overlapStartMs,
      startedAt: new Date(overlapStartMs).toISOString(),
      endedAt: new Date(initialOverlapEndMs).toISOString(),
      durationMs: Math.max(0, initialOverlapEndMs - overlapStartMs),
      clients: connectionResults.map(value => value.session.clientId),
      simultaneousConnectedSampleAt: new Date(initialOverlapEndMs).toISOString(),
      simultaneousConnectedSample: { clientA: clientAStillOnline.connected === true, clientB: clientBStillOnline.connected === true }
    }
    if (!report.overlap.verified || report.overlap.durationMs <= 0) throw new RunnerError('no_rendered_overlap', 'the two rendered clients did not have a positive measured online overlap')

    const bBeforeReconnect = await sessionB.status()
    const oldASession = sessionA
    const oldAClose = await oldASession.close()
    report.reconnect = { clientId: oldASession.clientId, disconnectedAt: new Date().toISOString(), oldClose: oldAClose }
    const reconnectedAPromise = createSessionCancellable(createSession, {
      outputRoot: path.join(runDirectory, 'clients'),
      bridgeJarPath: config.bridgeJarPath,
      javaPath: config.javaPath,
      minecraftRoot: config.minecraftRoot,
      clientId: 'rendered-client-a-reconnect',
      bridgePort: await allocateBridgePort(),
      offlineUsername: oldASession.username,
      serverPackPolicy: config.resourcePackTest ? 'enabled' : 'prompt',
      localServer: { host: server.host, port: server.port },
      resolution: config.resolution,
      backgroundMode: config.backgroundMode,
      bridgeReadyTimeoutMs: config.bridgeReadyTimeoutMs,
      requestTimeoutMs: config.requestTimeoutMs
    }, allSessions, pendingStarts, signal)
    const reconnectWait = await waitForReconnectWhileOtherOnline(reconnectedAPromise, sessionB, { pollIntervalMs: config.pollIntervalMs, signal, sleep })
    const reconnectedA = reconnectWait.value
    sessions.set('client-a-reconnected', reconnectedA)
    const reconnectedStatus = await waitForStatus(reconnectedA, value => value.connected === true && (!config.backgroundMode || isBackgroundClientUnfocused(value)), {
      timeoutMs: config.timeoutMs, pollIntervalMs: config.pollIntervalMs, signal, label: config.backgroundMode ? 'client A reconnect without desktop focus' : 'client A reconnect'
    })
    let reconnectedPackStatus = null
    if (config.resourcePackTest) {
      reconnectedPackStatus = await waitForStatus(reconnectedA, value => value.connected === true &&
        value.resourcePack?.state === 'active' &&
        value.resourcePack.activeServerPackIds?.some(id => id.includes(RESOURCE_PACK_ID)) &&
        hasResourcePackResponses(value, RESOURCE_PACK_ID, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED']), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'reconnected client A to accept and apply the local server resource pack'
      })
    }
    const bAfterReconnect = await sessionB.status()
    await verifyDesktopCheckpoint('after-client-a-reconnect')
    report.reconnect.reconnectedAt = new Date().toISOString()
    report.reconnect.sameOfflineIdentity = reconnectedA.username === oldASession.username
    report.reconnect.newClientId = reconnectedA.clientId !== oldASession.clientId
    report.reconnect.newGameDirectory = reconnectedA.gameDir !== oldASession.gameDir
    report.reconnect.newBridgePort = reconnectedA.bridgePort !== oldASession.bridgePort
    report.reconnect.otherClientStayedConnected = bBeforeReconnect.connected === true && bAfterReconnect.connected === true &&
      (!config.backgroundMode || (isBackgroundClientUnfocused(bBeforeReconnect) && isBackgroundClientUnfocused(bAfterReconnect)))
    report.reconnect.otherClientOnlineSamplesDuringReconnect = reconnectWait.onlineSamples
    report.reconnect.status = statusSummary(reconnectedStatus)
    if (!report.reconnect.sameOfflineIdentity || !report.reconnect.newClientId || !report.reconnect.newGameDirectory || !report.reconnect.newBridgePort || !report.reconnect.otherClientStayedConnected) {
      throw new RunnerError('reconnect_failed', 'client A did not reconnect in isolation while client B stayed online')
    }

    const reconnectCapture = await captureImpl(reconnectedA, runDirectory, 'A-reconnect', 1, 'a-after-reconnect')
    report.captures.push({ path: reconnectCapture.path, metadataPath: reconnectCapture.metadataPath, sha256: reconnectCapture.metadata.sha256, caseId: reconnectCapture.caseId, attempt: reconnectCapture.attempt })
    report.cases.push({ caseId: 'A-reconnect-capture', status: 'passed', attempts: [{ attempt: 1, status: 'passed' }], value: { status: statusSummary(reconnectedStatus) } })

    if (config.resourcePackTest) {
      server.server.sendCommand(`tp ${reconnectedA.username} 0.5 64 0.5 0 20`)
      await reconnectedA.look({ yaw: 0, pitch: 20 })
      await waitForStatus(reconnectedA, value => value.target?.type === 'block' && value.target.x === 0 && value.target.y === 64 && value.target.z === 3, {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'reconnected client A crosshair on the fixture chest before pack removal'
      })
      await reconnectedA.interact()
      await waitForStatus(reconnectedA, value => /chest/i.test(value.screenTitle || '') || /chest/i.test(value.screen || ''), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'reconnected client A fixture chest screen before pack removal'
      })
      const activePackHover = await hoverChestSword(reconnectedA, config, {
        signal,
        resourcePackTest: true,
        label: 'reconnected client A GUI hover on the custom diamond sword before pack removal'
      })
      await sleep(config.hoverStableMs, signal)
      const activePackCapture = await captureImpl(reconnectedA, runDirectory, 'A-resource-pack', 1, 'a-resource-pack-active')

      server.server.sendCommand(`serverpack pop ${RESOURCE_PACK_ID}`)
      const [removedStatus, disabledClientStatus] = await Promise.all([
        waitForStatus(reconnectedA, value => value.connected === true && value.resourcePack?.state === 'none', {
          timeoutMs: config.timeoutMs,
          pollIntervalMs: config.pollIntervalMs,
          signal,
          label: 'server resource pack removal from reconnected client A'
        }),
        waitForStatus(sessionB, value => value.connected === true && value.resourcePack?.state === 'none', {
          timeoutMs: config.timeoutMs,
          pollIntervalMs: config.pollIntervalMs,
          signal,
          label: 'disabled client B to stay connected after server resource pack removal'
        })
      ])
      // Resource-pack reloads can leave a chest screen visible with stale slot hitboxes.
      // Reopen it so the next virtual hover is dispatched to the newly laid out screen.
      await reconnectedA.closeScreen()
      await reconnectedA.look({ yaw: 0, pitch: 20 })
      await waitForStatus(reconnectedA, value => value.target?.type === 'block' && value.target.x === 0 && value.target.y === 64 && value.target.z === 3, {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'reconnected client A crosshair on the fixture chest after pack removal'
      })
      await reconnectedA.interact()
      await waitForStatus(reconnectedA, value => /chest/i.test(value.screenTitle || '') || /chest/i.test(value.screen || ''), {
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        signal,
        label: 'reconnected client A fixture chest screen after pack removal'
      })
      const removedPackHover = await hoverChestSword(reconnectedA, config, {
        signal,
        resourcePackTest: true,
        label: 'reconnected client A GUI hover on the diamond sword after pack removal'
      })
      await sleep(config.hoverStableMs, signal)
      const removedPackFrameStability = await waitForStableScreenshotImpl(reconnectedA, {
        name: 'a-resource-pack-removed',
        timeoutMs: config.timeoutMs,
        intervalMs: 1500,
        sampleCount: 3,
        maxFrameChangedPixelRatio: 0.002,
        maxRedPixelRatio: 0.35,
        screenPredicate: value => /chest/i.test(value.screenTitle || '') || /chest/i.test(value.screen || ''),
        signal,
        sleep
      })
      const removedPackCapture = await captureImpl(reconnectedA, runDirectory, 'A-resource-pack', 1, 'a-resource-pack-removed', {
        screenshotResult: removedPackFrameStability.screenshotResult,
        screenshotStability: removedPackFrameStability.proof,
        statusSnapshot: removedPackFrameStability.proof.finalStatus
      })
      const resourcePackModelMask = await createResourcePackModelMask(
        runDirectory,
        config.resolution,
        activePackHover.hoverPosition,
        Math.max(1, Math.floor(Math.min(config.resolution.width / 320, config.resolution.height / 240))),
        activePackCapture.metadata.clientId
      )
      report.masks.resourcePackModel = resourcePackModelMask
      const packVisualComparison = await compareCapturePair(activePackCapture, removedPackCapture, runDirectory, 'resource-pack-model-change', config, compareImpl, resourcePackModelMask.path, {
        minChangedPixelRatio: Math.max(config.comparison.minChangedPixelRatio, 0.01),
        maxChangedPixelRatio: 1
      })
      report.captures.push(...[activePackCapture, removedPackCapture].map(value => ({
        path: value.path,
        metadataPath: value.metadataPath,
        sha256: value.metadata.sha256,
        caseId: value.caseId,
        attempt: value.attempt
      })))
      report.comparisons.push(packVisualComparison)
      if (packVisualComparison.comparison?.passed !== true) {
        throw new RunnerError('resource_pack_visual_change_not_observed', 'the custom sword screenshot did not change after the server pack was removed', {
          comparison: packVisualComparison,
          activePackHover: activePackHover.hoverStatus,
          removedPackHover: removedPackHover.hoverStatus
        })
      }
      const finalGetRequestCount = resourcePackServer.getRequestCount()
      if (finalGetRequestCount !== 2) {
        throw new RunnerError('resource_pack_request_count_mismatch', 'expected one verified resource pack download per enabled client launch', {
          expected: 2,
          actual: finalGetRequestCount
        })
      }
      report.resourcePack.reconnect = {
        policy: 'enabled',
        connected: reconnectedPackStatus.connected === true,
        state: reconnectedPackStatus.resourcePack.state,
        activeServerPackIds: reconnectedPackStatus.resourcePack.activeServerPackIds,
        eventEvidence: resourcePackEvidence(reconnectedPackStatus)
      }
      report.resourcePack.removal = {
        command: `serverpack pop ${RESOURCE_PACK_ID}`,
        clientAConnected: removedStatus.connected === true,
        clientAState: removedStatus.resourcePack.state,
        clientAActiveServerPackIds: removedStatus.resourcePack.activeServerPackIds,
        clientAEventEvidence: resourcePackEvidence(removedStatus),
        clientBConnected: disabledClientStatus.connected === true,
        clientBState: disabledClientStatus.resourcePack.state,
        clientBEventEvidence: resourcePackEvidence(disabledClientStatus),
        finalGetRequestCount,
        activePackCapture: activePackCapture.path,
        activePackCaptureMetadata: activePackCapture.metadataPath,
        activePackHover: activePackHover.hoverStatus,
        removedPackCapture: removedPackCapture.path,
        removedPackCaptureMetadata: removedPackCapture.metadataPath,
        removedPackHover: removedPackHover.hoverStatus,
        postRemovalFrameStability: removedPackFrameStability.proof,
        visualComparison: packVisualComparison
      }
      const disabledPolicyRejectionStatus = report.resourcePack.initialClients.clientB.eventEvidence.declinedResponseStatus
      const disabledPolicyReason = disabledPolicyRejectionStatus === 'declined-event-observed'
        ? 'The local pack was accepted by client A, a DECLINED response event was observed for the disabled client, and serverpack pop removed the pack. A corrupted-pack recovery case was not part of this run.'
        : disabledPolicyRejectionStatus === 'not-observed'
          ? 'The local pack was accepted by client A. Client B stayed connected with no active pack and no local GET; the available event history contains no DECLINED response, so this is recorded as disabled-policy no-download evidence rather than a rejection. Serverpack pop removed the active pack; corrupted-pack recovery was not tested.'
          : 'The local pack was accepted by client A. Client B stayed connected with no active pack and no local GET, but resource-pack event history was unavailable, so a DECLINED response could not be verified. Serverpack pop removed the active pack; corrupted-pack recovery was not tested.'
      report.coverage.resourcePackAcceptRejectRemoveFailureRecovery = {
        status: 'partially-verified',
        accepted: true,
        disabledPolicyNoDownload: report.resourcePack.initialClients.clientB.eventEvidence.disabledPolicyNoDownload,
        declinedResponseObserved: report.resourcePack.initialClients.clientB.eventEvidence.declinedResponseObserved,
        rejectionStatus: disabledPolicyRejectionStatus,
        removed: true,
        clientStayedConnectedAfterRemoval: removedStatus.connected === true && disabledClientStatus.connected === true,
        visualModelChange: packVisualComparison.comparison.passed === true,
        failureRecovery: 'not-tested',
        reason: disabledPolicyReason
      }
    }

    report.coverage.renderedDualClient = { status: 'passed', clients: report.clients.map(client => client.clientId), overlapMs: report.overlap.durationMs }
    report.coverage.chestGui = { status: caseA.status === 'passed' ? 'passed' : 'failed', screen: caseA.value?.screen || null, screenTitle: caseA.value?.screenTitle || null }
    report.coverage.itemTooltip = {
      status: caseA.status === 'passed' ? 'captured-for-visual-review' : 'failed',
      item: config.resourcePackTest ? 'custom diamond sword with name, lore, and custom model data' : 'vanilla diamond sword',
      capture: caseA.value?.actualCapture?.path || null,
      warmupPosition: caseA.value?.warmupPosition || null,
      hoverPosition: caseA.value?.hoverPosition || null,
      widgetState: caseA.value?.hoverStatus || null,
      backgroundSlotSwitch: caseA.value?.slotSwitch
        ? {
            fromSlotIndex: caseA.value.slotSwitch.fromSlotIndex,
            fromItemId: caseA.value.slotSwitch.fromItemId,
            toSlotIndex: caseA.value.slotSwitch.toSlotIndex,
            toItemId: caseA.value.slotSwitch.toItemId,
            hoverStatus: caseA.value.slotSwitch.hoverStatus,
            capture: caseA.value.slotSwitch.screenshot.path,
            comparison: caseA.value.slotSwitch.comparison
          }
        : null,
      visualReviewRequired: true
    }
    report.coverage.hud = { status: caseB.status === 'passed' ? 'captured-for-visual-review' : 'failed', elements: ['title', 'subtitle', 'actionbar', 'team sidebar', 'bossbar'] }
    report.coverage.reconnectWhileOtherClientOnline = { status: report.reconnect.otherClientStayedConnected ? 'passed' : 'failed' }
    if (config.resourcePackTest && report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.status !== 'partially-verified') {
      throw new RunnerError('resource_pack_accept_reject_remove_failed', 'resource pack lifecycle checks were incomplete')
    }
    if (caseA.status !== 'passed' || caseB.status !== 'passed') throw new RunnerError('acceptance_case_failed', 'one or more rendered-client cases failed after bounded retries', { cases: report.cases })
    if (report.comparisons.some(item => item.comparison?.passed !== true)) throw new RunnerError('visual_comparison_failed', 'one or more paired before/after image comparisons failed', { comparisons: report.comparisons })
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = { code: error.code || 'rendered_acceptance_failed', name: error.name || 'Error', message: error.message, details: error.details || null }
  } finally {
    await Promise.allSettled([...pendingStarts])
    for (const session of allSessions) {
      try {
        const result = await session.close()
        report.cleanup.clients.push({ clientId: session.clientId, gameDir: session.gameDir, ...result })
      } catch (error) {
        report.cleanup.clients.push({ clientId: session.clientId, gameDir: session.gameDir, closed: false, error: error.message })
        report.status = 'failed'
        report.error ||= { code: 'client_cleanup_failed', name: error.name || 'Error', message: error.message }
      }
    }
    if (resourcePackServer) {
      try {
        await resourcePackServer.close()
        report.cleanup.resourcePackServer = { closed: true, getRequestCount: resourcePackServer.getRequestCount() }
      } catch (error) {
        report.cleanup.resourcePackServer = { closed: false, error: error.message }
        report.status = 'failed'
        report.error ||= { code: 'resource_pack_server_cleanup_failed', name: error.name || 'Error', message: error.message }
      }
    }
    if (server) {
      try {
        report.cleanup.server = await server.stop()
        if (report.cleanup.server.stopped !== true || report.cleanup.server.runDirectoryRemoved !== true) {
          report.status = 'failed'
          report.error ||= { code: 'server_cleanup_failed', name: 'CleanupError', message: 'server exit or owned run directory cleanup was not confirmed' }
        }
      } catch (error) {
        report.cleanup.server = { stopped: false, error: error.message }
        report.status = 'failed'
        report.error ||= { code: 'server_cleanup_failed', name: error.name || 'Error', message: error.message }
      }
    }
    report.clientActions = allSessions.map(session => ({
      clientId: session.clientId,
      player: session.username,
      backgroundMode: session.backgroundMode === true,
      actions: session.metadata?.actions || []
    }))
    if (config.backgroundMode && desktopBaseline && report.background) {
      report.background.actionLog = report.clientActions
      try {
        const finalDesktopState = await readDesktopStateImpl()
        const unchanged = sameDesktopFocus(desktopBaseline, finalDesktopState)
        const cursorUnchanged = sameSystemCursor(desktopBaseline, finalDesktopState)
        report.background.desktopFinal = finalDesktopState
        report.background.desktopFocusUnchangedThroughCleanup = unchanged
        report.background.desktopCursorUnchangedThroughCleanup = cursorUnchanged
        report.background.desktopCheckpoints.push({
          stage: 'after-client-and-server-cleanup',
          at: new Date().toISOString(),
          state: finalDesktopState,
          unchanged,
          cursorUnchangedFromBaseline: cursorUnchanged,
          clientsAlreadyClosed: true
        })
      } catch (error) {
        report.status = 'failed'
        report.error ||= { code: 'background_desktop_snapshot_failed', name: error.name || 'Error', message: error.message }
      }
      if (report.coverage.backgroundRenderedOperations) {
        report.coverage.backgroundRenderedOperations.clientActions = report.clientActions
        const activeClientFocusCheckpoints = report.background.desktopCheckpoints
          .filter(checkpoint => checkpoint.stage !== 'background-baseline-before-client-launch' && checkpoint.clientsAlreadyClosed !== true)
        report.coverage.backgroundRenderedOperations.desktopFocusPreservedWhileClientsRunning = activeClientFocusCheckpoints
          .every(checkpoint => checkpoint.unchanged === true)
        report.background.desktopFocusUnchangedWhileClientsRunning = report.coverage.backgroundRenderedOperations.desktopFocusPreservedWhileClientsRunning
        report.background.foregroundStayedOutsideClientProcesses = activeClientFocusCheckpoints
          .every(checkpoint => checkpoint.foregroundIsClient !== true)
        report.coverage.backgroundRenderedOperations.systemCursorMovementObserved = report.background.desktopCheckpoints
          .some(checkpoint => checkpoint.cursorUnchangedFromBaseline === false)
      }
    }
    if (report.status === 'passed' && config.backgroundMode && report.background.desktopFocusUnchangedWhileClientsRunning === false) {
      report.status = 'partially-verified'
      report.error = {
        code: 'background_external_desktop_focus_changed',
        name: 'RunnerError',
        message: 'rendered clients stayed outside the foreground, but the unrelated desktop foreground changed during the run',
        details: {
          foregroundStayedOutsideClientProcesses: report.background.foregroundStayedOutsideClientProcesses,
          changedCheckpoints: report.background.desktopCheckpoints.filter(checkpoint => checkpoint.stage !== 'background-baseline-before-client-launch' && checkpoint.clientsAlreadyClosed !== true && checkpoint.unchanged === false)
        }
      }
      if (report.coverage.backgroundRenderedOperations) report.coverage.backgroundRenderedOperations.status = 'partially-verified'
    }
    report.endedAt = new Date().toISOString()
    try {
      await writeJsonExclusive(path.join(runDirectory, 'results.json'), report)
    } catch (error) {
      report.status = 'failed'
      report.error ||= { code: 'report_write_failed', name: error.name || 'Error', message: error.message }
    }
  }
  return report
}

async function readConfig (filePath) {
  const text = await fs.promises.readFile(filePath, 'utf8')
  if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('configuration file exceeds 1 MiB')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('configuration file is not valid JSON')
  }
}

async function main (argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) {
    process.stdout.write(`${helpText()}\n`)
    return 0
  }
  const config = await readConfig(args.configPath)
  if (args.backgroundMode !== null) config.backgroundMode = args.backgroundMode
  const controller = new AbortController()
  const abort = () => controller.abort(new RunnerError('cancelled', 'rendered-client acceptance was interrupted'))
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  try {
    const report = await runRenderedAcceptance(config, { signal: controller.signal })
    process.stdout.write(`${JSON.stringify({ status: report.status, runId: report.runId, outputRoot: report.outputRoot, overlap: report.overlap, reconnect: report.reconnect, background: report.background, error: report.error }, null, 2)}\n`)
    return report.status === 'passed' ? 0 : 1
  } finally {
    process.removeListener('SIGINT', abort)
    process.removeListener('SIGTERM', abort)
  }
}

if (require.main === module) {
  main().then(code => {
    process.exitCode = code
  }).catch(error => {
    process.stderr.write(`rendered-client-26.4.1: ${error.message}\n`)
    process.exitCode = 2
  })
}

module.exports = {
  TASK_ROOT,
  SERVER_DIRECTORY,
  REPOSITORY_ROOT,
  DEFAULT_CONFIG_PATH,
  DEFAULT_BRIDGE_JAR,
  RunnerError,
  resourcePackEvidence,
  createBridgePortAllocator,
  validateConfig,
  parseArgs,
  getRendererCapacity,
  getPostLaunchResourceSnapshot,
  waitForStatus,
  focusAndCapturePair,
  captureBackgroundPair,
  sameDesktopState,
  sameDesktopFocus,
  sameSystemCursor,
  capture,
  compareCapturePair,
  redPixelRatio,
  changedPixelRatio,
  waitForStableScreenshot,
  createMaskBuffer,
  createCaptureMasks,
  createResourcePackModelMask,
  pulseForward,
  attemptCase,
  waitForReconnectWhileOtherOnline,
  createSessionCancellable,
  resourcePackSwordCommand,
  setupWorld,
  tooltipPaperCommand,
  hoverChestItem,
  hoverChestSword,
  setHudForClient,
  runRenderedAcceptance,
  readConfig,
  main
}
