'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fsSync = require('node:fs')
const { spawn } = require('node:child_process')
const { createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const mineflayer = require('../../../')
const { AgentHarnessManager } = require('../manager')
const {
  aggregateJavaProcessUsage,
  assessRootIdentity,
  buildUnconfirmedServerCleanup,
  findUntrackedDescendants,
  normalizeProcessSnapshot,
  processIdentityKey,
  processIdentityMatches
} = require('./live-vanilla-26.4.1-process-tree')
const {
  approachObservedItem,
  currentObservedItemPosition,
  positionSnapshot,
  pulsePickupJump,
  shouldObserveHandoffItemSpawn,
  summarizeDroppedItemStack,
  confirmsObservedItemPickup
} = require('./live-vanilla-26.4.1-item-handoff')
const { RuntimeTelemetry, stopTelemetrySafely } = require('./live-vanilla-26.4.1-telemetry')

const EXPECTED_SERVER_JAR_SHA1 = '20079a472e74225dc17f924ae69eb7710b372f58'
const REPOSITORY_ROOT = path.resolve(__dirname, '../../..')
function validatePortableDirectoryPath (value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || /[\0\r\n]/.test(value)) {
    throw new TypeError(`${name} must be an absolute E: or F: directory path`)
  }
  if (!path.win32.isAbsolute(value)) throw new TypeError(`${name} must be an absolute E: or F: directory path`)
  const components = value.split(/[\\/]+/).filter(Boolean)
  if (components.some(component => component === '.' || component === '..')) {
    throw new TypeError(`${name} contains an unsafe path component`)
  }
  const absolute = path.win32.resolve(value)
  const drive = path.win32.parse(absolute).root.slice(0, 2).toUpperCase()
  if (drive !== 'E:' && drive !== 'F:') throw new Error(`${name} must be on E: or F:`)
  if (path.win32.resolve(path.win32.parse(absolute).root).toLowerCase() === absolute.toLowerCase()) {
    throw new Error(`${name} cannot be a drive root`)
  }
  return absolute
}

function resolveTaskPaths ({ env = process.env, repositoryRoot = REPOSITORY_ROOT, existsSync = fsSync.existsSync } = {}) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new TypeError('env must be an object')
  if (typeof repositoryRoot !== 'string' || repositoryRoot.length === 0) throw new TypeError('repositoryRoot must be a non-empty path')
  if (typeof existsSync !== 'function') throw new TypeError('existsSync must be a function')
  const repositoryPath = path.win32.resolve(repositoryRoot)
  const bundleRoot = path.win32.dirname(repositoryPath)
  const portableBundle = path.win32.basename(repositoryPath).toLowerCase() === 'project' &&
    existsSync(path.win32.join(bundleRoot, 'bundle-manifest.json'))
  const configuredTaskRoot = Object.hasOwn(env, 'MINEFLAYER_AGENT_TASK_ROOT')
  const sourceKind = configuredTaskRoot ? 'environment' : portableBundle ? 'portable-bundle' : 'source-worktree'
  const taskRootValue = configuredTaskRoot
    ? env.MINEFLAYER_AGENT_TASK_ROOT
    : portableBundle ? bundleRoot : path.win32.resolve(repositoryPath, '..', '..')
  const taskRoot = validatePortableDirectoryPath(taskRootValue, 'MINEFLAYER_AGENT_TASK_ROOT')
  const configuredServerDirectory = Object.hasOwn(env, 'MC_SERVER_JAR_DIR')
  const defaultServerDirectory = sourceKind === 'source-worktree'
    ? path.win32.resolve(taskRoot, '..', 'servers', 'vanilla-26.4.1')
    : path.win32.join(taskRoot, 'servers', 'vanilla-26.4.1')
  const serverDirectory = validatePortableDirectoryPath(
    configuredServerDirectory ? env.MC_SERVER_JAR_DIR : defaultServerDirectory,
    'MC_SERVER_JAR_DIR'
  )
  return {
    taskRoot,
    serverDirectory,
    serverJar: path.win32.join(serverDirectory, 'server-26.4.1.jar'),
    runtimeRoot: path.win32.join(taskRoot, 'agent-harness-runtime', 'live-vanilla-26.4.1'),
    sourceKind
  }
}

const PATH_CONFIGURATION = process.platform === 'win32'
  ? resolveTaskPaths()
  : {
      taskRoot: path.resolve(REPOSITORY_ROOT, '..', '..'),
      serverDirectory: path.resolve(REPOSITORY_ROOT, '..', '..', 'servers', 'vanilla-26.4.1'),
      serverJar: path.resolve(REPOSITORY_ROOT, '..', '..', 'servers', 'vanilla-26.4.1', 'server-26.4.1.jar'),
      runtimeRoot: path.resolve(REPOSITORY_ROOT, '..', '..', 'agent-harness-runtime', 'live-vanilla-26.4.1'),
      sourceKind: 'source-worktree'
    }
const SERVER_DIRECTORY = PATH_CONFIGURATION.serverDirectory
const SERVER_JAR = PATH_CONFIGURATION.serverJar
const TASK_ROOT = PATH_CONFIGURATION.taskRoot
const RUNTIME_ROOT = PATH_CONFIGURATION.runtimeRoot
const RUNS_ROOT = path.join(RUNTIME_ROOT, 'runs')
const WORLDS_ROOT = path.join(RUNTIME_ROOT, 'worlds')
const CASE_TIMEOUT_MS = 120000
const ENDURANCE_SAMPLE_INTERVAL_MS = 60000
const ENDURANCE_RECONNECT_INTERVAL_MS = 10 * 60 * 1000
const MAX_ENDURANCE_MINUTES = 180
const SERVER_START_TIMEOUT_MS = 120000
const SERVER_STOP_TIMEOUT_MS = 10000
const PROCESS_TREE_POLL_MS = 1000
const PROCESS_QUERY_TIMEOUT_MS = 10000
const PROCESS_TREE_KILL_TIMEOUT_MS = 15000
const MAX_TRACKED_SERVER_DESCENDANTS = 128
const ROOT_IDENTITY_CAPTURE_WINDOW_MS = 5000
const RUN_ID = createRunId()
const RUN_DIRECTORY = path.join(RUNS_ROOT, RUN_ID)
const OUTPUT_DIRECTORY = path.join(RUN_DIRECTORY, 'evidence')
const JAVA_TEMP_DIRECTORY = path.join(RUN_DIRECTORY, 'java-temp')
let canonicalTaskRoot = null

function createRunId () {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
  const runId = `${timestamp}-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  if (runId.length > 48 || !/^[A-Za-z0-9-]+$/.test(runId)) throw new Error('Could not create a bounded safe run ID')
  return runId
}

function isPathWithin (root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function samePath (first, second) {
  return path.resolve(first).toLowerCase() === path.resolve(second).toLowerCase()
}

function rejectReparsePoint (stat, target) {
  if (stat.isSymbolicLink()) throw new Error(`Refusing to use symlink/reparse point: ${target}`)
}

async function inspectDirectory (target, root = null) {
  const absolute = path.resolve(target)
  const before = await fs.lstat(absolute)
  rejectReparsePoint(before, absolute)
  if (!before.isDirectory()) throw new Error(`Expected a real directory: ${absolute}`)
  const firstRealPath = await fs.realpath(absolute)
  if (root && !isPathWithin(root, firstRealPath)) throw new Error(`Directory resolves outside the canonical task root: ${absolute}`)
  const after = await fs.lstat(absolute)
  rejectReparsePoint(after, absolute)
  if (!after.isDirectory()) throw new Error(`Directory changed while validating: ${absolute}`)
  const realPath = await fs.realpath(absolute)
  if (root && !isPathWithin(root, realPath)) throw new Error(`Directory resolves outside the canonical task root: ${absolute}`)
  return realPath
}

async function inspectAbsoluteDirectoryPath (target) {
  const absolute = path.resolve(target)
  const root = path.parse(absolute).root
  let current = root
  await inspectDirectory(current)
  if (!samePath(await fs.realpath(current), current)) throw new Error(`Drive root resolves unexpectedly: ${current}`)
  const components = absolute.slice(root.length).split(path.sep).filter(Boolean)
  for (const component of components) {
    current = path.join(current, component)
    const realPath = await inspectDirectory(current)
    if (!samePath(realPath, current)) throw new Error(`Path component resolves unexpectedly: ${current}`)
  }
  return await fs.realpath(absolute)
}

async function ensureSafeDirectory (target, { createMissing = false, exclusiveLeaf = false } = {}) {
  if (!canonicalTaskRoot) throw new Error('Canonical task root has not been validated')
  const absolute = path.resolve(target)
  if (!isPathWithin(canonicalTaskRoot, absolute)) throw new Error(`Runtime path escaped the canonical task root: ${absolute}`)
  const relative = path.relative(canonicalTaskRoot, absolute)
  const components = relative ? relative.split(path.sep).filter(Boolean) : []
  let current = canonicalTaskRoot
  await inspectDirectory(current, canonicalTaskRoot)

  for (let index = 0; index < components.length; index++) {
    await inspectDirectory(current, canonicalTaskRoot)
    const next = path.join(current, components[index])
    let exists = false
    try {
      await fs.lstat(next)
      exists = true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }

    if (exists) {
      await inspectDirectory(next, canonicalTaskRoot)
      if (exclusiveLeaf && index === components.length - 1) throw new Error(`Run path already exists; refusing to overwrite: ${next}`)
    } else {
      if (!createMissing) throw new Error(`Required runtime directory is missing: ${next}`)
      await inspectDirectory(current, canonicalTaskRoot)
      try {
        await fs.mkdir(next)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        await inspectDirectory(next, canonicalTaskRoot)
        if (exclusiveLeaf && index === components.length - 1) throw new Error(`Run path was claimed concurrently; refusing to overwrite: ${next}`)
      }
      await inspectDirectory(next, canonicalTaskRoot)
    }
    current = next
  }
  return await inspectDirectory(current, canonicalTaskRoot)
}

async function inspectRegularFile (target, root) {
  const absolute = path.resolve(target)
  if (root && !isPathWithin(root, absolute)) throw new Error(`File path escaped its canonical parent root: ${absolute}`)
  const before = await fs.lstat(absolute)
  rejectReparsePoint(before, absolute)
  if (!before.isFile()) throw new Error(`Expected a regular file: ${absolute}`)
  const realPath = await fs.realpath(absolute)
  if (root && !isPathWithin(root, realPath)) throw new Error(`File resolves outside its canonical parent root: ${absolute}`)
  const after = await fs.lstat(absolute)
  rejectReparsePoint(after, absolute)
  if (!after.isFile()) throw new Error(`File changed while validating: ${absolute}`)
  const finalRealPath = await fs.realpath(absolute)
  if (root && !isPathWithin(root, finalRealPath)) throw new Error(`File resolves outside its canonical parent root: ${absolute}`)
  return { stat: after, realPath: finalRealPath }
}

async function verifyRegularFile (target) {
  const absolute = path.resolve(target)
  if (!isPathWithin(canonicalTaskRoot, absolute)) throw new Error(`Runtime file escaped the canonical task root: ${absolute}`)
  await ensureSafeDirectory(path.dirname(absolute))
  return inspectRegularFile(absolute, canonicalTaskRoot)
}

async function hashRegularFileSha1 (target, root) {
  const before = await inspectRegularFile(target, root)
  const hash = crypto.createHash('sha1')
  const stream = createReadStream(target, { flags: 'r' })
  for await (const chunk of stream) hash.update(chunk)
  const after = await inspectRegularFile(target, root)
  if (
    before.stat.size !== after.stat.size ||
    before.stat.mtimeMs !== after.stat.mtimeMs ||
    before.stat.ctimeMs !== after.stat.ctimeMs ||
    before.stat.ino !== after.stat.ino
  ) {
    throw new Error(`Server jar changed while its digest was being calculated: ${target}`)
  }
  return { sha1: hash.digest('hex'), stat: after.stat }
}

async function writeNewFile (directory, filename, contents) {
  await ensureSafeDirectory(directory)
  const target = path.join(directory, filename)
  if (!isPathWithin(canonicalTaskRoot, target)) throw new Error(`Runtime file escaped the canonical task root: ${target}`)
  await ensureSafeDirectory(directory)
  await fs.writeFile(target, contents, { encoding: 'utf8', flag: 'wx' })
  await verifyRegularFile(target)
}

async function verifyTaskRoot (selectedTaskRoot = TASK_ROOT) {
  if (process.platform !== 'win32') throw new Error('This acceptance runner requires Windows and an E: or F: task workspace')
  const taskRoot = validatePortableDirectoryPath(selectedTaskRoot, 'MINEFLAYER_AGENT_TASK_ROOT')
  await inspectAbsoluteDirectoryPath(taskRoot)
  canonicalTaskRoot = await fs.realpath(taskRoot)
  if (!samePath(canonicalTaskRoot, taskRoot)) throw new Error('Canonical task root did not resolve to the selected E:/F: task root')
  await inspectDirectory(canonicalTaskRoot, canonicalTaskRoot)
  return canonicalTaskRoot
}

const CASES = [
  { id: 'A-movement-world', identity: 'HarnessMover', class: 'headless', timeoutMs: CASE_TIMEOUT_MS },
  { id: 'B-inventory-craft', identity: 'HarnessCrafter', class: 'headless', timeoutMs: CASE_TIMEOUT_MS },
  { id: 'C-hud-packets', identity: 'HarnessHud', class: 'headless', timeoutMs: CASE_TIMEOUT_MS }
]

function deferred () {
  let fulfill
  let fail
  const promise = new Promise((resolve, reject) => {
    fulfill = resolve
    fail = reject
  })
  return { promise, resolve: fulfill, reject: fail }
}

function abortError (signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('Live acceptance run was aborted')
  error.name = 'AbortError'
  return error
}

function raceAbort (promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(abortError(signal))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      value => {
        cleanup()
        resolve(value)
      },
      error => {
        cleanup()
        reject(error)
      }
    )
  })
}

function delay (milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal))
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(abortError(signal))
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function waitForEvent (emitter, eventName, { signal, timeoutMs, predicate = () => true } = {}) {
  return new Promise((resolve, reject) => {
    let timer
    const cleanup = () => {
      emitter.removeListener(eventName, onEvent)
      signal?.removeEventListener('abort', onAbort)
      if (timer) clearTimeout(timer)
    }
    const onEvent = (...args) => {
      if (!predicate(...args)) return
      cleanup()
      resolve(args)
    }
    const onAbort = () => {
      cleanup()
      reject(abortError(signal))
    }
    if (signal?.aborted) return reject(abortError(signal))
    emitter.on(eventName, onEvent)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs) {
      timer = setTimeout(() => {
        cleanup()
        reject(new Error(`Timed out waiting for ${eventName} after ${timeoutMs} ms`))
      }, timeoutMs)
    }
  })
}

function waitForSpawn (bot, signal, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let spawned = false
    const cleanup = () => {
      bot.removeListener('spawn', onSpawn)
      bot.removeListener('error', onError)
      bot.removeListener('end', onEnd)
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
    }
    const onSpawn = () => {
      spawned = true
      cleanup()
      resolve(bot)
    }
    const onError = (error) => {
      if (spawned) return
      cleanup()
      reject(error)
    }
    const onEnd = (reason) => {
      if (spawned) return
      cleanup()
      reject(new Error(`Client ended before spawn: ${String(reason)}`))
    }
    const onAbort = () => {
      cleanup()
      reject(abortError(signal))
    }
    if (signal.aborted) return reject(abortError(signal))
    bot.on('spawn', onSpawn)
    bot.on('error', onError)
    bot.on('end', onEnd)
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Client did not spawn within ${timeoutMs} ms`))
    }, timeoutMs)
  })
}

async function waitForCondition (predicate, { signal, timeoutMs = 15000, label = 'condition', pollMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal.aborted) throw abortError(signal)
    const value = predicate()
    if (value) return value
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())), signal)
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs} ms`)
}

async function queryServerDiagnostic (server, command, signal) {
  const requestedAt = new Date().toISOString()
  const afterSequence = server.outputSequence
  server.sendCommand(command)
  const output = await waitForCondition(() => {
    const afterCommand = server.outputRecords
      .filter(record => record.sequence > afterSequence)
      .map(record => record.text)
      .join('')
    const responseStart = afterCommand.lastIndexOf('System chat:')
    return responseStart >= 0 ? afterCommand.slice(responseStart).trim() : null
  }, {
    signal,
    timeoutMs: 3000,
    label: `Vanilla response to diagnostic command: ${command}`
  })
  return {
    command,
    requestedAt,
    responseAt: new Date().toISOString(),
    outputSequence: server.outputSequence,
    response: output.slice(-2000)
  }
}

async function collectServerDiagnostics (server, commands, signal, query = queryServerDiagnostic) {
  const diagnostics = { requestedAt: new Date().toISOString(), commands, responses: [], errors: [], skippedCommands: [] }
  for (const [index, command] of commands.entries()) {
    if (signal.aborted) {
      diagnostics.errors.push({ command, message: abortError(signal).message })
      diagnostics.skippedCommands = commands.slice(index + 1)
      break
    }
    try {
      diagnostics.responses.push(await query(server, command, signal))
    } catch (error) {
      diagnostics.errors.push({ command, message: error.message })
      diagnostics.skippedCommands = commands.slice(index + 1)
      break
    }
  }
  return diagnostics
}

function makeBarrier (ids) {
  const expected = new Set(ids)
  const arrived = new Set()
  const ready = deferred()
  return {
    promise: ready.promise,
    arrive (id) {
      if (!expected.has(id)) throw new Error(`Unexpected barrier participant: ${id}`)
      if (arrived.has(id)) throw new Error(`Duplicate barrier arrival: ${id}`)
      arrived.add(id)
      if (arrived.size === expected.size) ready.resolve([...arrived])
      return ready.promise
    }
  }
}

function parseEnduranceDurationMs (argv) {
  if (argv.length === 0) return 0
  let minutes
  if (argv.length === 2 && argv[0] === '--endurance-minutes') {
    minutes = Number(argv[1])
  } else if (argv.length === 1 && argv[0].startsWith('--endurance-minutes=')) {
    minutes = Number(argv[0].slice('--endurance-minutes='.length))
  } else {
    throw new Error('Usage: node live-vanilla-26.4.1.js [--endurance-minutes 1..180]')
  }
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_ENDURANCE_MINUTES) {
    throw new Error(`Endurance duration must be a whole number of minutes between 1 and ${MAX_ENDURANCE_MINUTES}`)
  }
  return minutes * 60 * 1000
}

function makeSharedState (enduranceDurationMs = 0) {
  const caseIds = CASES.map(spec => spec.id)
  return {
    abortController: new AbortController(),
    allSpawned: makeBarrier(caseIds),
    handoffReady: makeBarrier(caseIds),
    handoffFinished: makeBarrier(caseIds),
    beforeReconnect: makeBarrier(caseIds),
    enduranceReady: makeBarrier(caseIds),
    reconnectStarted: deferred(),
    reconnectFinished: deferred(),
    itemObserved: deferred(),
    itemTossStarted: null,
    endurance: {
      durationMs: enduranceDurationMs,
      sampleIntervalMs: ENDURANCE_SAMPLE_INTERVAL_MS,
      reconnectIntervalMs: ENDURANCE_RECONNECT_INTERVAL_MS,
      startedAt: null,
      startedAtMs: null,
      endedAt: null,
      elapsedMs: 0,
      reconnects: [],
      caseResults: {}
    },
    bots: new Map(),
    scenePromise: null,
    sceneTargets: null,
    reconnect: null,
    itemObserver: null,
    itemHandoffDiagnostics: null,
    sceneReadyAt: null
  }
}

function isConnected (bot) {
  const client = bot?._client
  return Boolean(client && !client.ended && client.socket && !client.socket.destroyed)
}

function inventoryCount (bot, name) {
  return bot.inventory.items()
    .filter(item => item.name === name)
    .reduce((sum, item) => sum + item.count, 0)
}

function createBot (spec, port, context, shared) {
  const bot = mineflayer.createBot({
    host: '127.0.0.1',
    port,
    username: spec.identity,
    version: '26.4.1',
    auth: 'offline'
  })
  context.registerCleanup(() => closeBot(bot))
  context.listen(bot, 'error', error => context.log('error', 'mineflayer client error', { message: error.message }))
  context.listen(bot, 'end', reason => context.emitEvent('client-ended', { reason: String(reason) }))
  shared.bots.set(spec.id, bot)
  return bot
}

async function closeBot (bot) {
  if (!bot?._client || bot._client.ended || bot._client.socket?.destroyed) return
  let ended
  try {
    ended = waitForEvent(bot, 'end', { timeoutMs: 2500 }).catch(() => null)
    bot.quit('live-acceptance-cleanup')
    await ended
  } catch {}
  if (!bot._client.ended && bot._client.socket && !bot._client.socket.destroyed) {
    try {
      bot._client.socket.destroy()
    } catch {}
  }
}

async function waitForAllSpawnedAndScene (spec, bot, context, shared, server) {
  await raceAbort(shared.allSpawned.arrive(spec.id), shared.abortController.signal)
  if (!shared.scenePromise) shared.scenePromise = configureScene(server, shared)
  await raceAbort(shared.scenePromise, shared.abortController.signal)
  await waitForCondition(() => bot.entity?.position && Number.isFinite(bot.entity.position.x), {
    signal: shared.abortController.signal,
    label: `${spec.identity} position`
  })
  context.emitEvent('shared-scene-ready', { at: shared.sceneReadyAt })
}

async function configureScene (server, shared) {
  const targets = new Map([
    ['A-movement-world', { x: 0.5, y: 65, z: 0.5 }],
    ['B-inventory-craft', { x: 2.5, y: 65, z: 0.5 }],
    ['C-hud-packets', { x: -3.5, y: 65, z: 0.5 }]
  ])
  shared.sceneTargets = targets
  const commands = [
    'difficulty peaceful',
    'time set noon',
    'gamerule minecraft:advance_time false',
    'fill -8 64 -8 8 64 8 minecraft:stone',
    ...[...targets].map(([id, target]) => {
      const identity = CASES.find(spec => spec.id === id)?.identity
      if (!identity) throw new Error(`Missing identity for shared-scene case: ${id}`)
      return `tp ${identity} ${target.x} ${target.y} ${target.z}`
    }),
    'give HarnessMover minecraft:bread 1',
    'give HarnessCrafter minecraft:oak_planks 4',
    'scoreboard objectives add harness dummy',
    'scoreboard objectives setdisplay sidebar harness',
    'scoreboard players set HarnessHud harness 26',
    'bossbar add harness:acceptance {"text":"Headless acceptance"}',
    'bossbar set harness:acceptance max 100',
    'bossbar set harness:acceptance value 62',
    'bossbar set harness:acceptance players @a'
  ]
  for (const command of commands) server.sendCommand(command)
  await waitForCondition(() => [...targets].every(([id, target]) => {
    const position = shared.bots.get(id)?.entity?.position
    return position && position.distanceTo(target) < 0.5
  }), {
    signal: shared.abortController.signal,
    timeoutMs: 20000,
    label: 'all three clients at their shared-scene positions'
  })
  await waitForCondition(() => [...targets.keys()].every(id => {
    const bot = shared.bots.get(id)
    const position = bot?.entity?.position
    return position && bot.blockAt(position.offset(0, -1, 0))?.name === 'stone'
  }), {
    signal: shared.abortController.signal,
    timeoutMs: 20000,
    label: 'filled stone floor update visible to all three clients'
  })
  shared.sceneReadyAt = new Date().toISOString()
}

async function reconnectEnduranceBot (spec, context, server, shared, oldBot) {
  const signal = shared.abortController.signal
  const startedAt = new Date().toISOString()
  const siblingsBefore = ['B-inventory-craft', 'C-hud-packets']
    .map(id => ({ id, connected: isConnected(shared.bots.get(id)) }))
  await closeBot(oldBot)
  shared.bots.delete(spec.id)
  await delay(500, signal)
  const bot = createBot(spec, server.port, context, shared)
  await waitForSpawn(bot, signal)
  const safePosition = { x: 0.5, y: 65, z: 0.5 }
  server.sendCommand(`tp ${spec.identity} ${safePosition.x} ${safePosition.y} ${safePosition.z}`)
  await waitForCondition(() => bot.entity?.position?.distanceTo(safePosition) < 0.5, {
    signal,
    timeoutMs: 10000,
    label: `${spec.identity} endurance reconnect position`
  })
  await waitForCondition(() => bot.blockAt(bot.entity.position.offset(0, -1, 0))?.name === 'stone', {
    signal,
    timeoutMs: 10000,
    label: `${spec.identity} endurance reconnect floor update`
  })
  const siblingsAfter = ['B-inventory-craft', 'C-hud-packets']
    .map(id => ({ id, connected: isConnected(shared.bots.get(id)) }))
  assert.ok(siblingsBefore.every(result => result.connected), 'all sibling clients must be connected before endurance reconnect')
  assert.ok(siblingsAfter.every(result => result.connected), 'all sibling clients must remain connected through endurance reconnect')
  return {
    bot,
    report: {
      identity: spec.identity,
      startedAt,
      endedAt: new Date().toISOString(),
      previousEntityId: oldBot.entity?.id ?? null,
      newEntityId: bot.entity?.id ?? null,
      position: positionSnapshot(bot.entity.position),
      siblingsBefore,
      siblingsAfter
    }
  }
}

async function runEndurancePhase (spec, context, server, shared, startingBot) {
  const durationMs = shared.endurance.durationMs
  if (durationMs <= 0) return { bot: startingBot, report: null }
  const signal = shared.abortController.signal
  let bot = startingBot

  if (spec.id === 'A-movement-world') {
    const safePosition = { x: 0.5, y: 65, z: 0.5 }
    server.sendCommand(`tp ${spec.identity} ${safePosition.x} ${safePosition.y} ${safePosition.z}`)
    await waitForCondition(() => bot.entity?.position?.distanceTo(safePosition) < 0.5, {
      signal,
      timeoutMs: 10000,
      label: 'movement client endurance start position'
    })
    await waitForCondition(() => bot.blockAt(bot.entity.position.offset(0, -1, 0))?.name === 'stone', {
      signal,
      timeoutMs: 10000,
      label: 'movement client endurance floor update'
    })
  }

  await raceAbort(shared.enduranceReady.arrive(spec.id), signal)
  if (shared.endurance.startedAtMs == null) {
    shared.endurance.startedAt = new Date().toISOString()
    shared.endurance.startedAtMs = Date.now()
  }
  const startedAtMs = shared.endurance.startedAtMs
  const deadlineMs = startedAtMs + durationMs
  let nextSampleAtMs = startedAtMs
  let nextReconnectAtMs = spec.id === 'A-movement-world'
    ? startedAtMs + shared.endurance.reconnectIntervalMs
    : Number.POSITIVE_INFINITY
  let previousCpuUsage = process.cpuUsage()
  let sampleCount = 0
  let peakNodeRssBytes = 0
  let peakNodeHeapUsedBytes = 0
  let minimumHostFreeMemoryBytes = Number.POSITIVE_INFINITY
  let previousJavaCpuSeconds = null
  let peakJavaWorkingSetBytes = 0
  let peakJavaPrivateBytes = 0
  let javaUsageSamples = 0
  let javaFullyObservedSamples = 0
  const caseStartedAt = new Date().toISOString()
  const takeSample = async () => {
    if (!isConnected(bot)) throw new Error(`${spec.identity} disconnected during endurance sampling`)
    const position = bot.entity?.position
    if (!position || ![position.x, position.y, position.z].every(Number.isFinite)) {
      throw new Error(`${spec.identity} lost a valid entity position during endurance sampling`)
    }
    const loadedColumn = Boolean(bot.world.getColumnAt(position))
    if (!loadedColumn) throw new Error(`${spec.identity} has no loaded world column beneath its entity during endurance sampling`)
    if (spec.id === 'B-inventory-craft') {
      if (inventoryCount(bot, 'bread') < 1 || inventoryCount(bot, 'crafting_table') < 1) {
        throw new Error('Inventory/crafting state changed during endurance sampling')
      }
    }
    if (spec.id === 'C-hud-packets') {
      const scoreboard = bot.scoreboards.harness
      if (!scoreboard?.items.some(item => item.name === 'HarnessHud' && item.value === 26)) {
        throw new Error('Scoreboard state changed during endurance sampling')
      }
    }

    const memoryUsage = process.memoryUsage()
    const cpuUsage = process.cpuUsage(previousCpuUsage)
    previousCpuUsage = process.cpuUsage()
    const freeMemoryBytes = os.freemem()
    let javaProcessUsage = null
    let runtimeTelemetrySample = null
    if (spec.id === 'A-movement-world') {
      javaProcessUsage = await readWindowsProcessTreeUsage(server, signal)
      if (javaProcessUsage.available) {
        javaUsageSamples++
        if (javaProcessUsage.observedProcessCount === javaProcessUsage.expectedProcessCount) javaFullyObservedSamples++
        peakJavaWorkingSetBytes = Math.max(peakJavaWorkingSetBytes, javaProcessUsage.totalWorkingSetBytes)
        peakJavaPrivateBytes = Math.max(peakJavaPrivateBytes, javaProcessUsage.totalPrivateBytes)
        if (previousJavaCpuSeconds != null) {
          javaProcessUsage.totalCpuSecondsSincePreviousSample = Math.max(0, javaProcessUsage.totalCpuSeconds - previousJavaCpuSeconds)
        }
        previousJavaCpuSeconds = javaProcessUsage.totalCpuSeconds
      }
      if (shared.runtimeTelemetry) {
        const activeBots = [...shared.bots.values()]
        runtimeTelemetrySample = await shared.runtimeTelemetry.sample({
          bot: activeBots,
          protocolClient: activeBots.map(activeBot => activeBot._client),
          world: activeBots.map(activeBot => activeBot.world)
        })
      }
    }
    const sample = {
      at: new Date().toISOString(),
      elapsedMs: Date.now() - startedAtMs,
      connected: true,
      position: positionSnapshot(position),
      loadedColumn,
      floorBlock: bot.blockAt(position.offset(0, -1, 0))?.name ?? null,
      entityCount: Object.keys(bot.entities).length,
      playerCount: Object.keys(bot.players).length,
      nodeMemory: memoryUsage,
      nodeCpuSincePreviousSample: cpuUsage,
      hostMemory: { totalBytes: os.totalmem(), freeBytes: freeMemoryBytes },
      javaProcessUsage,
      runtimeTelemetry: runtimeTelemetrySample
    }
    context.emitEvent('endurance-sample', sample)
    sampleCount++
    peakNodeRssBytes = Math.max(peakNodeRssBytes, memoryUsage.rss)
    peakNodeHeapUsedBytes = Math.max(peakNodeHeapUsedBytes, memoryUsage.heapUsed)
    minimumHostFreeMemoryBytes = Math.min(minimumHostFreeMemoryBytes, freeMemoryBytes)
  }

  while (Date.now() < deadlineMs) {
    const now = Date.now()
    if (spec.id === 'A-movement-world' && now >= nextReconnectAtMs && now < deadlineMs) {
      const reconnect = await reconnectEnduranceBot(spec, context, server, shared, bot)
      bot = reconnect.bot
      shared.endurance.reconnects.push(reconnect.report)
      context.emitEvent('endurance-reconnect-completed', reconnect.report)
      nextReconnectAtMs += shared.endurance.reconnectIntervalMs
      continue
    }

    if (now >= nextSampleAtMs) {
      await takeSample()
      nextSampleAtMs = startedAtMs + sampleCount * shared.endurance.sampleIntervalMs
      if (nextSampleAtMs <= Date.now()) nextSampleAtMs = Date.now() + shared.endurance.sampleIntervalMs
      continue
    }

    const nextWakeAtMs = Math.min(deadlineMs, nextSampleAtMs, nextReconnectAtMs)
    await delay(Math.max(1, nextWakeAtMs - Date.now()), signal)
  }

  await takeSample()

  const report = {
    requestedDurationMs: durationMs,
    startedAt: caseStartedAt,
    endedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAtMs,
    sampleIntervalMs: shared.endurance.sampleIntervalMs,
    sampleCount,
    expectedSampleCount: Math.floor(durationMs / shared.endurance.sampleIntervalMs) + 1,
    samplingComplete: sampleCount === Math.floor(durationMs / shared.endurance.sampleIntervalMs) + 1,
    peakNodeRssBytes,
    peakNodeHeapUsedBytes,
    minimumHostFreeMemoryBytes: Number.isFinite(minimumHostFreeMemoryBytes) ? minimumHostFreeMemoryBytes : null,
    javaUsageSamples,
    javaFullyObservedSamples,
    javaTelemetryCoverage: spec.id === 'A-movement-world' && sampleCount > 0 ? javaFullyObservedSamples / sampleCount : null,
    javaTelemetryComplete: spec.id === 'A-movement-world' ? javaFullyObservedSamples === sampleCount : null,
    peakJavaWorkingSetBytes,
    peakJavaPrivateBytes
  }
  shared.endurance.caseResults[spec.id] = report
  context.emitEvent('endurance-case-completed', report)
  return { bot, report }
}

async function runMovementAndWorldCase (spec, context, server, shared) {
  const signal = shared.abortController.signal
  let chunksLoaded = 0
  let bot = createBot(spec, server.port, context, shared)
  context.listen(bot, 'playerCollect', (collector, collected) => {
    context.emitEvent('source-player-collect-observed', {
      at: new Date().toISOString(),
      collectorId: collector?.id ?? null,
      collectorName: collector?.username ?? null,
      collectedId: collected?.id ?? null,
      collectedName: collected?.name ?? null
    })
  })
  if (bot.world) context.listen(bot.world, 'chunkColumnLoad', () => { chunksLoaded++ })
  context.onAbort(() => shared.abortController.abort(context.signal.reason))
  await waitForSpawn(bot, signal)
  context.emitEvent('spawned', { username: spec.identity, position: bot.entity.position })
  await waitForAllSpawnedAndScene(spec, bot, context, shared, server)

  const chunk = await waitForCondition(() => bot.world.getColumnAt(bot.entity.position), {
    signal,
    label: 'movement client world column'
  })
  const floorBlock = bot.blockAt(bot.entity.position.offset(0, -1, 0))
  assert.ok(floorBlock, 'movement client must have a block observation beneath its feet')
  assert.equal(floorBlock.name, 'stone', 'shared scene floor must be visible to Mineflayer')
  const startPosition = bot.entity.position.clone()
  bot.setControlState('forward', true)
  try {
    await delay(700, signal)
  } finally {
    bot.setControlState('forward', false)
  }
  const movedPosition = bot.entity.position.clone()
  const movementDistance = startPosition.distanceTo(movedPosition)
  assert.ok(movementDistance > 0.05, `expected movement over 0.05 blocks, observed ${movementDistance}`)
  server.sendCommand('tp HarnessMover 0.5 65 0.5')
  await waitForCondition(() => bot.entity.position.distanceTo({ x: 0.5, y: 65, z: 0.5 }) < 0.5, {
    signal,
    label: 'movement client return to item handoff area'
  })
  context.emitEvent('movement-and-world-observed', {
    chunkLoaded: Boolean(chunk),
    chunkColumnLoadEvents: chunksLoaded,
    floorBlock: floorBlock.name,
    startPosition,
    movedPosition,
    movementDistance
  })

  await waitForCondition(() => inventoryCount(bot, 'bread') > 0, {
    signal,
    label: 'server-granted handoff bread'
  })
  await raceAbort(shared.handoffReady.arrive(spec.id), signal)
  const bread = bot.inventory.items().find(item => item.name === 'bread')
  assert.ok(bread, 'handoff source must hold the expected bread item')
  const receiverTarget = shared.sceneTargets?.get('B-inventory-craft')
  if (!receiverTarget) throw new Error('Shared scene has no handoff receiver position')
  const sourcePosition = bot.entity.position
  const aimTarget = sourcePosition.offset(
    receiverTarget.x - sourcePosition.x,
    receiverTarget.y - sourcePosition.y,
    receiverTarget.z - sourcePosition.z
  )
  const outgoingHandoffPackets = []
  const originalClientWrite = bot._client.write
  bot._client.write = function (name, params) {
    const result = originalClientWrite.call(this, name, params)
    if (['look', 'position_look', 'window_click'].includes(name)) {
      outgoingHandoffPackets.push({
        sequence: outgoingHandoffPackets.length,
        name,
        yaw: params?.yaw ?? null,
        pitch: params?.pitch ?? null,
        at: new Date().toISOString()
      })
    }
    return result
  }
  try {
    await bot.lookAt(aimTarget, false)
    const aimPacket = outgoingHandoffPackets.filter(packet => packet.name === 'look' || packet.name === 'position_look').at(-1)
    assert.ok(aimPacket, 'lookAt must write an outgoing look packet before dropping the handoff item')
    context.emitEvent('same-scene-item-source-aimed-at-receiver', {
      receiverPosition: receiverTarget,
      sourcePosition: positionSnapshot(bot.entity.position),
      yaw: bot.entity.yaw,
      pitch: bot.entity.pitch,
      outgoingLookPacket: aimPacket
    })
    shared.itemTossStarted = {
      at: new Date().toISOString(),
      identity: spec.identity,
      item: bread.name,
      count: bread.count
    }
    context.emitEvent('same-scene-item-toss-started', {
      item: bread.name,
      count: bread.count,
      position: positionSnapshot(bot.entity.position),
      inventoryCountBefore: inventoryCount(bot, 'bread'),
      at: shared.itemTossStarted.at
    })
    await bot.tossStack(bread)
    const firstTossPacket = outgoingHandoffPackets.find(packet => packet.name === 'window_click')
    assert.ok(firstTossPacket, 'tossStack must write a window_click packet')
    assert.ok(aimPacket.sequence < firstTossPacket.sequence, 'outgoing look packet must precede the first toss packet')
    context.emitEvent('same-scene-item-outbound-order-verified', {
      aimPacket,
      firstTossPacket,
      packetNames: outgoingHandoffPackets.map(packet => packet.name)
    })
  } finally {
    bot._client.write = originalClientWrite
  }
  context.emitEvent('same-scene-item-handoff-attempted', {
    item: 'bread',
    observer: 'HarnessHud',
    inventoryCountAfterToss: inventoryCount(bot, 'bread'),
    positionAfterToss: positionSnapshot(bot.entity.position)
  })
  const sourceClearPosition = { x: 3.5, y: 65, z: 3.5 }
  server.sendCommand(`tp ${spec.identity} ${sourceClearPosition.x} ${sourceClearPosition.y} ${sourceClearPosition.z}`)
  await waitForCondition(() => bot.entity.position.distanceTo(sourceClearPosition) < 0.5, {
    signal,
    timeoutMs: 10000,
    label: 'handoff source moving clear of the dropped bread'
  })
  context.emitEvent('same-scene-item-source-moved-clear', {
    identity: spec.identity,
    position: positionSnapshot(bot.entity.position),
    targetPosition: sourceClearPosition,
    breadInventoryCount: inventoryCount(bot, 'bread')
  })
  await raceAbort(shared.handoffFinished.arrive(spec.id), signal)

  await raceAbort(shared.beforeReconnect.arrive(spec.id), signal)
  shared.reconnect = { identity: spec.identity, startedAt: new Date().toISOString() }
  shared.reconnectStarted.resolve(shared.reconnect.startedAt)
  context.emitEvent('reconnect-started', { identity: spec.identity, at: shared.reconnect.startedAt })
  const oldBot = bot
  await closeBot(oldBot)
  shared.bots.delete(spec.id)
  shared.reconnect.disconnectedAt = new Date().toISOString()
  await delay(900, signal)

  bot = createBot(spec, server.port, context, shared)
  await waitForSpawn(bot, signal)
  shared.reconnect.reconnectedAt = new Date().toISOString()
  shared.reconnectFinished.resolve(shared.reconnect.reconnectedAt)
  context.emitEvent('client-reconnected', { identity: spec.identity, at: shared.reconnect.reconnectedAt })
  const endurance = await runEndurancePhase(spec, context, server, shared, bot)
  bot = endurance.bot
  return {
    scene: { chunkLoaded: Boolean(chunk), chunkColumnLoadEvents: chunksLoaded, floorBlock: floorBlock.name },
    movement: { startPosition, movedPosition, distance: movementDistance },
    itemHandoff: { attempted: true, item: 'bread', recipient: 'HarnessCrafter' },
    reconnect: shared.reconnect,
    endurance: endurance.report
  }
}

async function runInventoryCraftCase (spec, context, server, shared) {
  const signal = shared.abortController.signal
  const bot = createBot(spec, server.port, context, shared)
  context.onAbort(() => shared.abortController.abort(context.signal.reason))
  await waitForSpawn(bot, signal)
  context.emitEvent('spawned', { username: spec.identity })
  await waitForAllSpawnedAndScene(spec, bot, context, shared, server)
  await waitForCondition(() => inventoryCount(bot, 'oak_planks') >= 4, {
    signal,
    label: 'four server-granted oak planks'
  })

  const before = inventoryCount(bot, 'crafting_table')
  const table = bot.registry.itemsByName.crafting_table
  assert.ok(table, '26.4.1 registry must include crafting_table')
  const recipes = bot.recipesFor(table.id, null, 1, null)
  assert.ok(recipes.length > 0, 'four oak planks must produce an inventory crafting recipe')
  await bot.craft(recipes[0], 1, null)
  const after = inventoryCount(bot, 'crafting_table')
  assert.equal(after, before + 1, 'crafting operation must add one crafting table')
  context.emitEvent('inventory-crafting-completed', { item: 'crafting_table', before, after, input: 'oak_planks' })

  await raceAbort(shared.handoffReady.arrive(spec.id), signal)
  const itemObserver = await raceAbort(shared.itemObserved.promise, signal)
  const handoffDiagnostics = {
    status: 'approaching-observed-item',
    startedAt: new Date().toISOString(),
    observer: itemObserver.identity,
    item: {
      entityId: itemObserver.entityId,
      name: itemObserver.name,
      initialObservedPosition: positionSnapshot(itemObserver.position)
    },
    receiver: {
      identity: spec.identity,
      inventoryBefore: inventoryCount(bot, 'bread'),
      startPosition: positionSnapshot(bot.entity?.position),
      positionAfterApproach: null,
      positionAtPickup: null
    },
    approach: null,
    jump: null,
    approachAttempts: [],
    jumpAttempts: [],
    collectEvents: [],
    inventoryAfter: null,
    error: null
  }
  shared.itemHandoffDiagnostics = handoffDiagnostics
  context.listen(bot, 'playerCollect', (collector, collected) => {
    const collectEvent = {
      at: new Date().toISOString(),
      collectorId: collector?.id ?? null,
      collectorName: collector?.username ?? null,
      collectorIsReceiver: collector?.id === bot.entity?.id,
      collectedId: collected?.id ?? null,
      collectedName: collected?.name ?? null,
      collectedPosition: positionSnapshot(collected?.position)
    }
    if (!collectEvent.collectorIsReceiver && collectEvent.collectedId !== itemObserver.entityId) return
    handoffDiagnostics.collectEvents.push(collectEvent)
    context.emitEvent('same-scene-item-collect-observed', collectEvent)
  })

  try {
    context.emitEvent('same-scene-item-receiver-approach-started', {
      itemEntityId: itemObserver.entityId,
      targetPosition: handoffDiagnostics.item.initialObservedPosition,
      receiverStartPosition: handoffDiagnostics.receiver.startPosition
    })
    const pickupDeadlineMs = Date.now() + 20000
    const observePickupState = () => {
      if (confirmsObservedItemPickup(
        handoffDiagnostics.receiver.inventoryBefore,
        inventoryCount(bot, 'bread'),
        itemObserver.entityId,
        handoffDiagnostics.collectEvents
      )) return 'pickup-confirmed'
      if (shared.itemObserver?.entityGone) return 'item-entity-gone'
      return null
    }
    let pickupSignal = null
    while (!pickupSignal && Date.now() < pickupDeadlineMs) {
      pickupSignal = observePickupState()
      if (pickupSignal) break
      const receiverPosition = bot.entity?.position
      const targetPosition = currentObservedItemPosition(shared, itemObserver)
      if (!receiverPosition || !targetPosition) throw new Error('Receiver or observer lost position during bread pickup')
      const horizontalDistance = Math.hypot(targetPosition.x - receiverPosition.x, targetPosition.z - receiverPosition.z)
      if (horizontalDistance > 0.45) {
        try {
          const attempt = await approachObservedItem(bot, shared, itemObserver, signal, {
            timeoutMs: Math.min(2500, pickupDeadlineMs - Date.now()),
            approachRadius: 0.45
          })
          handoffDiagnostics.approach = attempt
          handoffDiagnostics.approachAttempts.push(attempt)
          handoffDiagnostics.receiver.positionAfterApproach = positionSnapshot(bot.entity?.position)
          context.emitEvent(handoffDiagnostics.approachAttempts.length === 1
            ? 'same-scene-item-receiver-approach-completed'
            : 'same-scene-item-receiver-approach-retried', {
            attempt: handoffDiagnostics.approachAttempts.length,
            targetEntityId: itemObserver.entityId,
            startPosition: attempt.startPosition,
            finalPosition: attempt.finalPosition,
            targetPosition: attempt.finalTargetPosition,
            horizontalDistanceAtStart: attempt.horizontalDistanceAtStart,
            horizontalDistanceAtEnd: attempt.horizontalDistanceAtEnd,
            samples: attempt.samples
          })
        } catch (error) {
          if (signal.aborted || !error.approachDiagnostics) throw error
          handoffDiagnostics.approach = error.approachDiagnostics
          handoffDiagnostics.approachAttempts.push(error.approachDiagnostics)
          handoffDiagnostics.lastApproachError = error.message
          context.emitEvent('same-scene-item-receiver-approach-retried', {
            attempt: handoffDiagnostics.approachAttempts.length,
            targetEntityId: itemObserver.entityId,
            error: error.message,
            diagnostics: error.approachDiagnostics
          })
        }
      }
      pickupSignal = observePickupState()
      if (pickupSignal) break
      const jump = await pulsePickupJump(bot, signal, { durationMs: 100, settleMs: 150 })
      handoffDiagnostics.jump = jump
      handoffDiagnostics.jumpAttempts.push(jump)
      handoffDiagnostics.status = 'waiting-for-inventory-pickup'
      context.emitEvent('same-scene-item-receiver-jump-attempted', {
        attempt: handoffDiagnostics.jumpAttempts.length,
        ...jump
      })
      await delay(150, signal)
    }
    if (!pickupSignal) {
      const error = new Error('Timed out waiting for bread pickup or removal of the observed dropped-item entity after 20000 ms')
      error.code = 'HANDOFF_PICKUP_TIMEOUT'
      throw error
    }
    if (pickupSignal === 'item-entity-gone') {
      await delay(500, signal)
      const inventoryAfter = inventoryCount(bot, 'bread')
      if (!confirmsObservedItemPickup(
        handoffDiagnostics.receiver.inventoryBefore,
        inventoryAfter,
        itemObserver.entityId,
        handoffDiagnostics.collectEvents
      )) {
        const error = new Error(`Observed dropped bread entity ${itemObserver.entityId} disappeared without a receiver collect event and inventory increase`)
        error.code = 'HANDOFF_ITEM_GONE'
        throw error
      }
    }
    handoffDiagnostics.status = 'picked-up'
    handoffDiagnostics.receiver.inventoryAfter = inventoryCount(bot, 'bread')
    handoffDiagnostics.inventoryAfter = handoffDiagnostics.receiver.inventoryAfter
    handoffDiagnostics.receiver.positionAtPickup = positionSnapshot(bot.entity?.position)
    const receiverTarget = shared.sceneTargets?.get(spec.id)
    const collectEvent = handoffDiagnostics.collectEvents.find(event => event.collectorIsReceiver && event.collectedId === itemObserver.entityId)
    if (!receiverTarget || !collectEvent?.collectedPosition || !itemObserver.velocity) {
      throw new Error('Handoff direction evidence is incomplete: receiver target, collect position, and item spawn velocity are required')
    }
    const aimDx = receiverTarget.x - itemObserver.position.x
    const aimDz = receiverTarget.z - itemObserver.position.z
    const horizontalAimLength = Math.hypot(aimDx, aimDz)
    const horizontalVelocityLength = Math.hypot(itemObserver.velocity.x, itemObserver.velocity.z)
    const alignment = (itemObserver.velocity.x * aimDx + itemObserver.velocity.z * aimDz) /
      (horizontalVelocityLength * horizontalAimLength)
    const pickupDistanceToTarget = Math.hypot(
      collectEvent.collectedPosition.x - receiverTarget.x,
      collectEvent.collectedPosition.z - receiverTarget.z
    )
    assert.ok(horizontalVelocityLength > 0.001, 'dropped bread spawn must include horizontal velocity')
    assert.ok(alignment > 0.5, `dropped bread velocity must point toward receiver (alignment ${alignment})`)
    assert.ok(pickupDistanceToTarget <= 1.5, `bread must be collected near the intended receiver (distance ${pickupDistanceToTarget})`)
    handoffDiagnostics.direction = {
      receiverTarget,
      itemSpawnPosition: positionSnapshot(itemObserver.position),
      itemInitialVelocity: itemObserver.velocity,
      horizontalAlignment: alignment,
      collectPosition: collectEvent.collectedPosition,
      pickupDistanceToTarget
    }
    context.emitEvent('same-scene-item-direction-verified', handoffDiagnostics.direction)
  } catch (error) {
    handoffDiagnostics.status = 'pickup-failed'
    handoffDiagnostics.endedAt = new Date().toISOString()
    handoffDiagnostics.error = error.message
    if (error.approachDiagnostics) handoffDiagnostics.approach = error.approachDiagnostics
    handoffDiagnostics.receiver.inventoryAfter = inventoryCount(bot, 'bread')
    handoffDiagnostics.inventoryAfter = handoffDiagnostics.receiver.inventoryAfter
    handoffDiagnostics.receiver.positionAfterApproach = positionSnapshot(bot.entity?.position)
    handoffDiagnostics.item.latestObserverPosition = currentObservedItemPosition(shared, itemObserver)
    if (['HANDOFF_ITEM_GONE', 'HANDOFF_PICKUP_TIMEOUT'].includes(error.code)) {
      const commands = [
        'execute as HarnessCrafter at @s run data get entity @e[type=minecraft:item,sort=nearest,limit=1]',
        'data get entity HarnessCrafter Pos',
        'data get entity HarnessCrafter Inventory',
        'data get entity HarnessMover Pos',
        'data get entity HarnessMover Inventory'
      ]
      const serverDiagnostics = await collectServerDiagnostics(server, commands, signal)
      handoffDiagnostics.serverDiagnostics = serverDiagnostics
    }
    context.emitEvent('same-scene-item-pickup-diagnostics', handoffDiagnostics)
    context.log('error', 'same-scene item pickup failed', handoffDiagnostics)
    throw error
  }
  handoffDiagnostics.endedAt = new Date().toISOString()
  context.emitEvent('same-scene-item-pickup-diagnostics', handoffDiagnostics)
  const breadCount = inventoryCount(bot, 'bread')
  context.emitEvent('same-scene-item-handoff-received', { item: 'bread', count: breadCount, from: 'HarnessMover' })
  await raceAbort(shared.handoffFinished.arrive(spec.id), signal)

  await raceAbort(shared.beforeReconnect.arrive(spec.id), signal)
  const connectedAtReconnectStart = isConnected(bot)
  await raceAbort(shared.reconnectStarted.promise, signal)
  const connectionSamples = []
  for (let sample = 0; sample < 4; sample++) {
    connectionSamples.push({ at: new Date().toISOString(), connected: isConnected(bot) })
    await delay(100, signal)
  }
  const connectedDuringReconnect = isConnected(bot)
  const reconnectEndedAt = await raceAbort(shared.reconnectFinished.promise, signal)
  const connectedAfterReconnect = isConnected(bot)
  assert.ok(connectedAtReconnectStart && connectedDuringReconnect && connectedAfterReconnect, 'inventory client must stay connected throughout the other client reconnect')
  context.emitEvent('sibling-reconnect-observed', {
    connectedAtReconnectStart,
    connectedDuringReconnect,
    connectedAfterReconnect,
    connectionSamples,
    reconnectEndedAt
  })
  const endurance = await runEndurancePhase(spec, context, server, shared, bot)
  return {
    inventory: { crafted: 'crafting_table', count: after, input: 'oak_planks', inputCount: 4 },
    itemHandoff: { received: 'bread', count: breadCount, from: 'HarnessMover' },
    itemHandoffDiagnostics: handoffDiagnostics,
    siblingReconnect: { connectedAtReconnectStart, connectedDuringReconnect, connectedAfterReconnect, connectionSamples, reconnectEndedAt },
    endurance: endurance.report
  }
}

async function runHudPacketCase (spec, context, server, shared) {
  const signal = shared.abortController.signal
  const packetNames = []
  let observedItem = null
  let itemSpawnsIgnoredBeforeToss = 0
  const pendingItemSpawns = new Map()
  const bot = createBot(spec, server.port, context, shared)
  context.onAbort(() => shared.abortController.abort(context.signal.reason))
  context.listen(bot._client, 'packet', (data, meta) => {
    if (['scoreboard_objective', 'scoreboard_display_objective', 'scoreboard_score', 'boss_bar'].includes(meta.name)) {
      packetNames.push(meta.name)
      context.emitEvent('hud-packet-observed', { packet: meta.name, action: data.action ?? null })
    }
    if (meta.name === 'collect') {
      context.emitEvent('item-collect-wire-packet', data)
    }
    if (meta.name === 'entity_destroy' && observedItem && data.entityIds?.includes(observedItem.entityId)) {
      context.emitEvent('observed-item-destroy-wire-packet', data)
    }
  })
  context.listen(bot, 'entitySpawn', entity => {
    if (entity.name !== 'item' || observedItem) return
    if (!shouldObserveHandoffItemSpawn(shared, entity, observedItem)) {
      itemSpawnsIgnoredBeforeToss++
      context.emitEvent('item-spawn-ignored-before-handoff-toss', {
        entityId: entity.id,
        position: positionSnapshot(entity.position),
        count: itemSpawnsIgnoredBeforeToss
      })
      return
    }
    pendingItemSpawns.set(entity.id, {
      entityId: entity.id,
      name: entity.name,
      position: entity.position.clone(),
      velocity: entity.velocity?.clone?.() ?? null,
      spawnedAt: new Date().toISOString()
    })
    context.emitEvent('post-toss-item-spawn-candidate', {
      entityId: entity.id,
      position: positionSnapshot(entity.position),
      velocity: positionSnapshot(entity.velocity),
      tossStartedAt: shared.itemTossStarted.at
    })
  })
  context.listen(bot, 'itemDrop', entity => {
    const pendingItem = pendingItemSpawns.get(entity.id)
    if (!pendingItem || observedItem) return
    const itemStack = summarizeDroppedItemStack(bot, entity)
    context.emitEvent('post-toss-item-stack-observed', {
      entityId: entity.id,
      itemStack
    })
    if (itemStack?.name !== 'bread') {
      context.emitEvent('post-toss-non-bread-item-ignored', { entityId: entity.id, itemStack })
      pendingItemSpawns.delete(entity.id)
      return
    }
    observedItem = pendingItem
    shared.itemObserver = {
      identity: spec.identity,
      observedAt: new Date().toISOString(),
      tossStartedAt: shared.itemTossStarted.at,
      ignoredItemSpawnCountBeforeToss: itemSpawnsIgnoredBeforeToss,
      ...pendingItem,
      velocity: positionSnapshot(pendingItem.velocity),
      itemStack,
      collectEvents: [],
      entityGone: null
    }
    pendingItemSpawns.delete(entity.id)
    shared.itemObserved.resolve(shared.itemObserver)
  })
  context.listen(bot, 'playerCollect', (collector, collected) => {
    if (!observedItem || collected?.id !== observedItem.entityId) return
    const collectEvent = {
      at: new Date().toISOString(),
      collectorId: collector?.id ?? null,
      collectorName: collector?.username ?? null,
      collectedId: collected.id,
      collectedName: collected.name
    }
    shared.itemObserver?.collectEvents.push(collectEvent)
    context.emitEvent('observed-item-collect-packet', collectEvent)
  })
  context.listen(bot, 'entityGone', entity => {
    const pendingItem = pendingItemSpawns.get(entity?.id)
    if (pendingItem && (!observedItem || observedItem.entityId !== entity.id)) {
      pendingItemSpawns.delete(entity.id)
      context.emitEvent('post-toss-item-candidate-disappeared-before-identification', {
        entityId: entity.id,
        position: positionSnapshot(pendingItem.position)
      })
      return
    }
    if (!observedItem || entity?.id !== observedItem.entityId) return
    const event = { at: new Date().toISOString(), entityId: entity.id, name: entity.name }
    if (shared.itemObserver) shared.itemObserver.entityGone = event
    context.emitEvent('observed-item-entity-gone', event)
  })
  await waitForSpawn(bot, signal)
  context.emitEvent('spawned', { username: spec.identity })
  await waitForAllSpawnedAndScene(spec, bot, context, shared, server)
  const requiredPackets = ['scoreboard_objective', 'scoreboard_display_objective', 'scoreboard_score', 'boss_bar']
  await waitForCondition(() => requiredPackets.every(name => packetNames.includes(name)), {
    signal,
    timeoutMs: 20000,
    label: 'scoreboard objective/display/score and bossbar packets'
  })
  const scoreboard = bot.scoreboards.harness
  assert.ok(scoreboard, 'headless scoreboard observer must expose the harness objective')
  assert.ok(scoreboard.items.some(item => item.name === 'HarnessHud' && item.value === 26), 'scoreboard packet must update the observer score')
  context.emitEvent('headless-hud-observed', {
    packetNames: requiredPackets,
    scoreboard: { name: scoreboard.name, score: 26 },
    screenshot: false,
    rendered: false
  })

  await raceAbort(shared.handoffReady.arrive(spec.id), signal)
  const itemObserver = await raceAbort(shared.itemObserved.promise, signal)
  context.emitEvent('same-scene-item-observed', itemObserver)
  await raceAbort(shared.handoffFinished.arrive(spec.id), signal)
  await raceAbort(shared.beforeReconnect.arrive(spec.id), signal)
  const connectedAtReconnectStart = isConnected(bot)
  await raceAbort(shared.reconnectStarted.promise, signal)
  const connectionSamples = []
  for (let sample = 0; sample < 4; sample++) {
    connectionSamples.push({ at: new Date().toISOString(), connected: isConnected(bot) })
    await delay(100, signal)
  }
  const connectedDuringReconnect = isConnected(bot)
  const reconnectEndedAt = await raceAbort(shared.reconnectFinished.promise, signal)
  const connectedAfterReconnect = isConnected(bot)
  assert.ok(connectedAtReconnectStart && connectedDuringReconnect && connectedAfterReconnect, 'HUD observer must stay connected throughout the other client reconnect')
  context.emitEvent('sibling-reconnect-observed', {
    connectedAtReconnectStart,
    connectedDuringReconnect,
    connectedAfterReconnect,
    connectionSamples,
    reconnectEndedAt
  })
  const endurance = await runEndurancePhase(spec, context, server, shared, bot)
  return {
    hudObservation: {
      kind: 'headless-packet-observation',
      renderedScreenshot: false,
      packetNames: requiredPackets,
      scoreboard: { name: scoreboard.name, score: 26 },
      bossbarPacketObserved: packetNames.includes('boss_bar')
    },
    sameSceneItemObservation: itemObserver,
    siblingReconnect: { connectedAtReconnectStart, connectedDuringReconnect, connectedAfterReconnect, connectionSamples, reconnectEndedAt },
    endurance: endurance.report
  }
}

async function runCase (spec, context, server, shared) {
  try {
    context.log('info', 'live Vanilla 26.4.1 case started', { identity: spec.identity, host: '127.0.0.1', class: 'headless' })
    if (spec.id === 'A-movement-world') return await runMovementAndWorldCase(spec, context, server, shared)
    if (spec.id === 'B-inventory-craft') return await runInventoryCraftCase(spec, context, server, shared)
    if (spec.id === 'C-hud-packets') return await runHudPacketCase(spec, context, server, shared)
    throw new Error(`Unknown live acceptance case ${spec.id}`)
  } catch (error) {
    shared.abortController.abort(error)
    throw error
  }
}

async function reserveLoopbackPort () {
  const socket = net.createServer()
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', resolve)
  })
  const { port } = socket.address()
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()))
  return port
}

async function verifyServerPreconditions (selectedServerDirectory = SERVER_DIRECTORY) {
  if (process.platform !== 'win32') throw new Error('This acceptance runner requires Windows and a Vanilla server directory on E: or F:')
  const serverDirectory = validatePortableDirectoryPath(selectedServerDirectory, 'MC_SERVER_JAR_DIR')
  const serverJar = path.join(serverDirectory, 'server-26.4.1.jar')
  const canonicalServerDirectory = await inspectAbsoluteDirectoryPath(serverDirectory)
  if (!samePath(canonicalServerDirectory, serverDirectory)) throw new Error('Vanilla server directory resolves through an unexpected path')
  const jar = await hashRegularFileSha1(serverJar, canonicalServerDirectory).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!jar) throw new Error(`Exact Vanilla 26.4.1 jar is missing: ${serverJar}`)
  if (jar.sha1 !== EXPECTED_SERVER_JAR_SHA1) {
    throw new Error(`Vanilla 26.4.1 jar SHA-1 mismatch: expected ${EXPECTED_SERVER_JAR_SHA1}, got ${jar.sha1}`)
  }
  const sourceEulaPath = path.join(serverDirectory, 'eula.txt')
  await inspectRegularFile(sourceEulaPath, canonicalServerDirectory)
  const authorizedEula = await fs.readFile(sourceEulaPath, 'utf8')
  await inspectRegularFile(sourceEulaPath, canonicalServerDirectory)
  if (!/^\s*eula\s*=\s*true\s*$/mi.test(authorizedEula)) {
    throw new Error(`Refusing to start: existing EULA authorization is missing from ${sourceEulaPath}`)
  }
  return { serverDirectory, serverJar, jarSizeBytes: jar.stat.size, jarSha1: jar.sha1, authorizedEula }
}

async function verifyServerJar (expectedSize, expectedSha1, selectedServerDirectory = SERVER_DIRECTORY) {
  const serverDirectory = validatePortableDirectoryPath(selectedServerDirectory, 'MC_SERVER_JAR_DIR')
  const serverJar = path.join(serverDirectory, 'server-26.4.1.jar')
  const canonicalServerDirectory = await inspectAbsoluteDirectoryPath(serverDirectory)
  if (!samePath(canonicalServerDirectory, serverDirectory)) throw new Error('Vanilla server directory resolves through an unexpected path')
  const jar = await hashRegularFileSha1(serverJar, canonicalServerDirectory)
  if (jar.stat.size !== expectedSize) throw new Error('Vanilla server jar changed after preflight')
  if (jar.sha1 !== expectedSha1 || jar.sha1 !== EXPECTED_SERVER_JAR_SHA1) {
    throw new Error(`Vanilla server jar SHA-1 mismatch immediately before spawn: expected ${EXPECTED_SERVER_JAR_SHA1}, got ${jar.sha1}`)
  }
  return jar
}

function serverProperties (port) {
  return [
    'accepts-transfers=false',
    'allow-flight=true',
    'enable-jmx-monitoring=false',
    'enable-query=false',
    'enable-rcon=false',
    'enable-status=true',
    'enforce-secure-profile=false',
    'gamemode=survival',
    'generate-structures=false',
    'hardcore=false',
    'level-name=world',
    'level-seed=2641',
    'level-type=minecraft:flat',
    'max-players=8',
    'max-tick-time=60000',
    'online-mode=false',
    'op-permission-level=4',
    'pause-when-empty-seconds=0',
    'server-ip=127.0.0.1',
    `server-port=${port}`,
    'spawn-protection=0',
    'simulation-distance=4',
    'view-distance=4',
    'white-list=false',
    'sync-chunk-writes=true',
    'management-server-enabled=false',
    'use-native-transport=false',
    ''
  ].join('\n')
}

function isChildRunning (child) {
  return child.exitCode == null && child.signalCode == null
}

function runBoundedProcess (file, args, timeoutMs, maxOutputBytes = 8 * 1024 * 1024, signal = null) {
  return new Promise(resolve => {
    let child
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let outputExceeded = false
    let aborted = false
    let settled = false
    let terminationRequested = false
    let spawnError = null
    const timers = { deadline: null, closeConfirmation: null }
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timers.deadline)
      clearTimeout(timers.closeConfirmation)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        stdout,
        stderr,
        timedOut,
        outputExceeded,
        aborted,
        pid: child?.pid ?? null,
        spawnError,
        ...result
      })
    }
    const requestTermination = () => {
      if (terminationRequested || !child) return
      terminationRequested = true
      try {
        child.kill('SIGKILL')
      } catch {}
      timers.closeConfirmation = setTimeout(() => finish({ exitCode: null, signalCode: null, closeConfirmed: false }), 3000)
    }
    const onAbort = () => {
      aborted = true
      requestTermination()
    }
    if (signal?.aborted) {
      aborted = true
      finish({ exitCode: null, signalCode: null, closeConfirmed: true })
      return
    }
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      spawnError = error.message
      finish({ exitCode: null, signalCode: null, closeConfirmed: true })
      return
    }
    const append = (target, chunk) => {
      const next = `${target}${chunk.toString('utf8')}`
      if (Buffer.byteLength(next) > maxOutputBytes) {
        outputExceeded = true
        requestTermination()
        return target
      }
      return next
    }
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk) })
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk) })
    child.once('error', error => {
      spawnError = error.message
      if (child.pid == null) finish({ exitCode: null, signalCode: null, closeConfirmed: true })
    })
    child.once('close', (exitCode, signalCode) => finish({ exitCode, signalCode, closeConfirmed: true }))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    timers.deadline = setTimeout(() => {
      timedOut = true
      requestTermination()
    }, timeoutMs)
  })
}

async function getWindowsProcessSnapshot (tree = null, purpose = 'process-snapshot') {
  const startedAt = new Date().toISOString()
  if (tree) {
    tree.snapshotAttempts++
    tree.firstSnapshotAttemptAt ||= startedAt
    tree.lastSnapshotAttemptAt = startedAt
    tree.lastSnapshotPurpose = purpose
  }
  try {
    const script = [
      '$rows = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath | ForEach-Object {',
      '  if ($_.CreationDate) {',
      '    [pscustomobject]@{',
      '      pid = [int]$_.ProcessId',
      '      parentPid = [int]$_.ParentProcessId',
      "      createdAt = $_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss.fffffff')",
      '      name = [string]$_.Name',
      '      executablePath = [string]$_.ExecutablePath',
      '    }',
      '  }',
      '})',
      'ConvertTo-Json -InputObject $rows -Compress -Depth 3'
    ].join('\n')
    const result = await runBoundedProcess('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], PROCESS_QUERY_TIMEOUT_MS)
    if (!result.closeConfirmed) throw new Error('PowerShell process snapshot child exit could not be confirmed')
    if (result.spawnError) throw new Error(`Could not start PowerShell process snapshot: ${result.spawnError}`)
    if (result.timedOut) throw new Error('PowerShell process snapshot timed out')
    if (result.outputExceeded) throw new Error('PowerShell process snapshot exceeded its output limit')
    if (result.exitCode !== 0) throw new Error(`PowerShell process snapshot failed with code ${result.exitCode}: ${result.stderr.trim()}`)
    let rows
    try {
      rows = JSON.parse(result.stdout.trim())
    } catch (error) {
      throw new Error(`Could not parse PowerShell process snapshot: ${error.message}`)
    }
    if (!Array.isArray(rows)) rows = rows ? [rows] : []
    const processes = normalizeProcessSnapshot(rows)
    if (tree) {
      tree.snapshotCount++
      tree.firstSnapshotAt ||= new Date().toISOString()
      tree.lastSnapshotAt = new Date().toISOString()
      tree.lastSnapshotError = null
    }
    return processes
  } catch (error) {
    if (tree) {
      tree.lastSnapshotError = error.message
      tree.snapshotErrors.push({ at: new Date().toISOString(), purpose, message: error.message })
      if (tree.snapshotErrors.length > 10) tree.snapshotErrors.shift()
      if (purpose === 'monitor') {
        tree.rootIdentityAssessment = {
          at: new Date().toISOString(),
          accepted: false,
          reason: 'process snapshot failed before root identity could be assessed',
          error: error.message
        }
      }
    }
    throw error
  }
}

async function captureServerProcessTree (server) {
  const tree = server.processTree
  const rows = await getWindowsProcessSnapshot(tree, 'monitor')
  const byPid = new Map(rows.map(row => [row.pid, row]))

  const rootRow = byPid.get(server.pid)
  const assessmentAt = tree.lastSnapshotAt
  if (!tree.rootIdentity && !tree.rootIdentityConflict) {
    if (!rootRow) {
      tree.rootIdentityAssessment = {
        at: assessmentAt,
        accepted: false,
        rootPid: server.pid,
        runnerPid: process.pid,
        reason: 'spawned Java PID was absent from this process snapshot'
      }
    } else if (!isChildRunning(server.child)) {
      tree.rootIdentityAssessment = {
        at: assessmentAt,
        accepted: false,
        rootPid: server.pid,
        runnerPid: process.pid,
        observed: rootRow,
        reason: 'direct child exited before its process identity was adopted'
      }
    } else {
      const assessment = assessRootIdentity(rootRow, {
        expectedPid: server.pid,
        runnerPid: process.pid,
        launchedAtMs: server.launchedAtMs,
        captureWindowMs: ROOT_IDENTITY_CAPTURE_WINDOW_MS
      })
      tree.rootIdentityAssessment = { at: assessmentAt, ...assessment, observed: rootRow }
      if (assessment.accepted) tree.rootIdentity = assessment.identity
      else tree.rootIdentityConflict = { at: assessmentAt, ...assessment, observed: rootRow }
    }
  } else if (tree.rootIdentity) {
    const matches = processIdentityMatches(rootRow, tree.rootIdentity)
    tree.rootIdentityAssessment = {
      at: assessmentAt,
      accepted: matches,
      rootPid: server.pid,
      runnerPid: process.pid,
      reason: matches ? 'snapshot matched the adopted Java root identity' : 'snapshot did not match the adopted Java root identity',
      observed: rootRow || null,
      expected: tree.rootIdentity
    }
    if (rootRow && !matches && isChildRunning(server.child)) {
      tree.rootIdentityConflict = { at: assessmentAt, observed: rootRow, expected: tree.rootIdentity }
    }
  }

  if (!tree.rootIdentity || !processIdentityMatches(rootRow, tree.rootIdentity)) return rows
  const reachable = new Map([[server.pid, tree.rootIdentity]])
  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) {
      if (row.pid === server.pid || reachable.has(row.pid)) continue
      const parentIdentity = reachable.get(row.parentPid)
      const currentParent = byPid.get(row.parentPid)
      if (!parentIdentity || !processIdentityMatches(currentParent, parentIdentity)) continue
      const identity = {
        pid: row.pid,
        parentPid: row.parentPid,
        createdAt: row.createdAt,
        name: row.name,
        executablePath: row.executablePath,
        parentKey: processIdentityKey(parentIdentity)
      }
      const key = processIdentityKey(identity)
      if (!tree.descendants.has(key)) {
        if (tree.descendants.size >= MAX_TRACKED_SERVER_DESCENDANTS) {
          throw new Error(`Server process tree exceeded the ${MAX_TRACKED_SERVER_DESCENDANTS}-descendant tracking limit`)
        }
        tree.descendants.set(key, identity)
      }
      reachable.set(row.pid, identity)
      changed = true
    }
  }
  return rows
}

function startProcessTreeMonitor (server) {
  const tree = server.processTree
  const poll = async () => {
    if (!isChildRunning(server.child) || tree.exitCleanupPromise) return
    const capture = captureServerProcessTree(server)
    tree.captureInFlight = capture
    try {
      await capture
    } catch (error) {
      tree.lastSnapshotError = error.message
    } finally {
      if (tree.captureInFlight === capture) tree.captureInFlight = null
    }
    if (isChildRunning(server.child) && !tree.exitCleanupPromise) {
      tree.monitorTimer = setTimeout(() => {
        tree.monitorTimer = null
        poll().catch(() => {})
      }, PROCESS_TREE_POLL_MS)
      tree.monitorTimer.unref?.()
    }
  }
  poll().catch(() => {})
}

function processTreeDiagnostics (tree) {
  return {
    snapshotAttempts: tree.snapshotAttempts,
    successfulSnapshots: tree.snapshotCount,
    firstSnapshotAttemptAt: tree.firstSnapshotAttemptAt,
    lastSnapshotAttemptAt: tree.lastSnapshotAttemptAt,
    firstSnapshotAt: tree.firstSnapshotAt,
    lastSnapshotAt: tree.lastSnapshotAt,
    lastSnapshotPurpose: tree.lastSnapshotPurpose,
    lastSnapshotError: tree.lastSnapshotError,
    snapshotErrors: [...tree.snapshotErrors],
    rootIdentityAssessment: tree.rootIdentityAssessment,
    rootIdentityConflict: tree.rootIdentityConflict,
    exitPidObservation: tree.exitPidObservation,
    adoptedRootIdentity: tree.rootIdentity,
    trackedDescendantCount: tree.descendants.size
  }
}

async function taskkillProcessTree (identity, phase, tree) {
  let current
  try {
    const rows = await getWindowsProcessSnapshot(tree, `${phase}-identity-precheck`)
    current = rows.find(row => row.pid === identity.pid)
  } catch (error) {
    return {
      phase,
      pid: identity.pid,
      expectedCreationTime: identity.createdAt,
      status: 'precheck-error',
      closeConfirmed: true,
      error: error.message
    }
  }
  if (!current) {
    return { phase, pid: identity.pid, expectedCreationTime: identity.createdAt, status: 'already-exited', closeConfirmed: true }
  }
  if (!processIdentityMatches(current, identity)) {
    return {
      phase,
      pid: identity.pid,
      expectedCreationTime: identity.createdAt,
      status: 'identity-mismatch',
      closeConfirmed: true,
      observedCreationTime: current.createdAt,
      observedName: current.name,
      observedExecutablePath: current.executablePath
    }
  }

  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) {
    return {
      phase,
      pid: identity.pid,
      expectedCreationTime: identity.createdAt,
      status: 'spawn-error',
      closeConfirmed: true,
      error: 'Windows SystemRoot is unavailable for direct taskkill launch'
    }
  }
  const taskkillExecutable = path.win32.join(systemRoot, 'System32', 'taskkill.exe')
  const result = await runBoundedProcess(taskkillExecutable, ['/PID', String(identity.pid), '/T', '/F'], PROCESS_TREE_KILL_TIMEOUT_MS, 1024 * 1024)
  let status
  if (!result.closeConfirmed) status = 'helper-exit-unconfirmed'
  else if (result.spawnError) status = 'spawn-error'
  else if (result.timedOut) status = 'timed-out-closed'
  else if (result.outputExceeded) status = 'output-limit'
  else status = `taskkill-exit-${result.exitCode}`
  return {
    phase,
    pid: identity.pid,
    expectedCreationTime: identity.createdAt,
    status,
    closeConfirmed: result.closeConfirmed,
    helperPid: result.pid,
    exitCode: result.exitCode,
    signalCode: result.signalCode,
    timedOut: result.timedOut,
    spawnError: result.spawnError,
    stdout: result.stdout.trim().slice(-2000),
    stderr: result.stderr.trim().slice(-2000)
  }
}

async function cleanupExitedServerTree (server) {
  const tree = server.processTree
  if (tree.monitorTimer) clearTimeout(tree.monitorTimer)
  tree.monitorTimer = null
  if (tree.captureInFlight) await tree.captureInFlight.catch(() => {})
  let rows = await getWindowsProcessSnapshot(tree, 'exit-cleanup-initial')
  let rootRow = rows.find(row => row.pid === server.pid)
  const rowsWithRootPidAsParent = rows.filter(row => row.parentPid === server.pid)
  tree.exitPidObservation = {
    at: tree.lastSnapshotAt,
    rootPid: server.pid,
    rootPidPresent: Boolean(rootRow),
    rootRow: rootRow || null,
    rowsWithRootPidAsParent: rowsWithRootPidAsParent.map(row => ({
      pid: row.pid,
      createdAt: row.createdAt,
      name: row.name,
      executablePath: row.executablePath
    }))
  }
  if (!tree.rootIdentity) {
    const reason = tree.rootIdentityAssessment?.reason || tree.lastSnapshotError || 'no root identity assessment was recorded'
    return {
      confirmed: false,
      error: `Java root process identity was never captured: ${reason}`,
      actions: tree.cleanupActions
    }
  }
  if (tree.rootIdentityConflict) {
    return {
      confirmed: false,
      error: `Java root PID ${tree.rootIdentity.pid} changed creation identity while the child was live`,
      rootIdentityConflict: tree.rootIdentityConflict,
      actions: tree.cleanupActions
    }
  }

  if (rootRow?.createdAt === tree.rootIdentity.createdAt) {
    return { confirmed: false, error: `Direct child PID ${tree.rootIdentity.pid} still appears after its exit event`, actions: tree.cleanupActions }
  }

  let unknown = findUntrackedDescendants(rows, tree.rootIdentity, tree.descendants)
  if (unknown.length) {
    return {
      confirmed: false,
      error: 'Untracked processes remain under the exited server process tree; refusing to signal them',
      untrackedDescendants: unknown.map(row => ({ pid: row.pid, parentPid: row.parentPid, createdAt: row.createdAt, name: row.name })),
      actions: tree.cleanupActions
    }
  }

  const active = new Map()
  for (const identity of tree.descendants.values()) {
    const current = rows.find(row => row.pid === identity.pid)
    if (processIdentityMatches(current, identity)) active.set(processIdentityKey(identity), identity)
  }
  const roots = [...active.values()].filter(identity => !active.has(identity.parentKey))
  for (const identity of roots) {
    const action = await taskkillProcessTree(identity, 'tracked-descendant-tree-cleanup', tree)
    tree.cleanupActions.push(action)
    if (!action.closeConfirmed || action.status === 'precheck-error' || action.status === 'spawn-error' || action.status === 'output-limit') {
      return { confirmed: false, error: `Could not complete bounded process-tree cleanup for PID ${identity.pid}: ${action.status}`, actions: tree.cleanupActions }
    }
    if (action.status.startsWith('taskkill-exit-') && action.exitCode !== 0) {
      const recheck = await getWindowsProcessSnapshot(tree, 'taskkill-error-verification')
      const stillSameProcess = recheck.some(row => processIdentityMatches(row, identity))
      if (stillSameProcess) {
        return { confirmed: false, error: `taskkill.exe returned ${action.exitCode} for tracked PID ${identity.pid}`, actions: tree.cleanupActions }
      }
    }
  }

  rows = await getWindowsProcessSnapshot(tree, 'exit-cleanup-verification')
  rootRow = rows.find(row => row.pid === tree.rootIdentity.pid)
  const rootStillSame = rootRow?.createdAt === tree.rootIdentity.createdAt
  const remaining = [...tree.descendants.values()].filter(identity => rows.some(row => row.pid === identity.pid && row.createdAt === identity.createdAt))
  unknown = findUntrackedDescendants(rows, tree.rootIdentity, tree.descendants)
  if (rootStillSame || remaining.length || unknown.length) {
    return {
      confirmed: false,
      error: `Server process tree still has ${remaining.length} tracked and ${unknown.length} untracked descendant(s) after cleanup`,
      remaining: remaining.map(identity => ({ pid: identity.pid, createdAt: identity.createdAt, name: identity.name })),
      untrackedDescendants: unknown.map(row => ({ pid: row.pid, parentPid: row.parentPid, createdAt: row.createdAt, name: row.name })),
      actions: tree.cleanupActions
    }
  }
  return {
    confirmed: true,
    rootPid: tree.rootIdentity.pid,
    rootCreationTime: tree.rootIdentity.createdAt,
    rootParentPid: tree.rootIdentity.parentPid,
    rootExecutablePath: tree.rootIdentity.executablePath,
    observedDescendants: tree.descendants.size,
    trackedDescendantsExited: true,
    untrackedDescendants: 0,
    actions: tree.cleanupActions
  }
}

function buildServerJvmArgs (javaTempDirectory, options = {}, serverJar = SERVER_JAR) {
  if (typeof javaTempDirectory !== 'string' || javaTempDirectory.trim() === '') throw new TypeError('javaTempDirectory is required')
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('server JVM options must be an object')
  if (typeof serverJar !== 'string' || serverJar.trim() === '') throw new TypeError('serverJar must be a non-empty path')
  for (const key of Object.keys(options)) {
    if (key !== 'enableDebugServerPackCommand') throw new Error(`unknown server JVM option: ${key}`)
  }
  const enableDebugServerPackCommand = options.enableDebugServerPackCommand ?? false
  if (typeof enableDebugServerPackCommand !== 'boolean') throw new TypeError('enableDebugServerPackCommand must be a boolean')
  return [
    `-Djava.io.tmpdir=${javaTempDirectory}`,
    ...(enableDebugServerPackCommand ? ['-DMC_DEBUG_ENABLED=true', '-DMC_DEBUG_DEV_COMMANDS=true'] : []),
    '-Xms512M',
    '-Xmx1536M',
    '-jar',
    serverJar,
    'nogui'
  ]
}

function launchServer (port, serverWorldDirectory, javaTempDirectory, options = {}, serverJar = SERVER_JAR) {
  const child = spawn('java', buildServerJvmArgs(javaTempDirectory, options, serverJar), {
    cwd: serverWorldDirectory,
    windowsHide: true,
    env: {
      ...process.env,
      TMP: javaTempDirectory,
      TEMP: javaTempDirectory,
      TMPDIR: javaTempDirectory
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const server = {
    child,
    port,
    directory: serverWorldDirectory,
    pid: child.pid ?? null,
    launchedAt: new Date().toISOString(),
    launchedAtMs: Date.now(),
    endedAt: null,
    endedAtMs: null,
    exitCode: null,
    signalCode: null,
    spawnError: null,
    recentOutput: '',
    outputSequence: 0,
    outputHistoryBytes: 0,
    outputRecords: [],
    processTree: {
      rootIdentity: null,
      descendants: new Map(),
      monitorTimer: null,
      captureInFlight: null,
      snapshotAttempts: 0,
      snapshotCount: 0,
      firstSnapshotAttemptAt: null,
      lastSnapshotAttemptAt: null,
      firstSnapshotAt: null,
      lastSnapshotAt: null,
      lastSnapshotPurpose: null,
      lastSnapshotError: null,
      snapshotErrors: [],
      rootIdentityAssessment: null,
      rootIdentityConflict: null,
      exitPidObservation: null,
      cleanupActions: [],
      exitCleanupPromise: null,
      cleanupResult: null
    },
    ready: deferred()
  }
  const onOutput = chunk => {
    const text = chunk.toString('utf8')
    server.recentOutput = `${server.recentOutput}${text}`.slice(-8000)
    server.outputSequence++
    server.outputRecords.push({ sequence: server.outputSequence, text })
    server.outputHistoryBytes += text.length
    while (server.outputRecords.length > 128 || server.outputHistoryBytes > 16000) {
      server.outputHistoryBytes -= server.outputRecords.shift().text.length
    }
    if (/Done \([\d.]+s\)!/.test(server.recentOutput)) server.ready.resolve(server)
  }
  child.stdout.on('data', onOutput)
  child.stderr.on('data', onOutput)
  child.once('error', error => {
    if (child.pid == null) server.spawnError = error
    server.ready.reject(error)
  })
  child.once('spawn', () => startProcessTreeMonitor(server))
  child.once('exit', (exitCode, signalCode) => {
    server.endedAt = new Date().toISOString()
    server.endedAtMs = Date.now()
    server.exitCode = exitCode
    server.signalCode = signalCode
    if (server.processTree.monitorTimer) clearTimeout(server.processTree.monitorTimer)
    server.processTree.monitorTimer = null
    server.processTree.exitCleanupPromise = cleanupExitedServerTree(server).then(
      result => {
        const detailedResult = { ...result, diagnostics: processTreeDiagnostics(server.processTree) }
        server.processTree.cleanupResult = detailedResult
        return detailedResult
      },
      error => {
        const result = {
          confirmed: false,
          error: error.message,
          actions: server.processTree.cleanupActions,
          diagnostics: processTreeDiagnostics(server.processTree)
        }
        server.processTree.cleanupResult = result
        return result
      }
    )
    if (!server.readyResolved) {
      server.ready.reject(new Error(`Vanilla server exited before ready (code ${exitCode}, signal ${signalCode})`))
    }
  })
  server.ready.promise.then(() => { server.readyResolved = true }, () => {})
  server.sendCommand = command => {
    if (child.exitCode != null || child.signalCode != null || !child.stdin.writable) {
      throw new Error('Vanilla server console is not writable')
    }
    child.stdin.write(`${command}\n`)
  }
  return server
}

async function startServer (server, signal) {
  let timer
  try {
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Vanilla server did not report ready within ${SERVER_START_TIMEOUT_MS} ms`)), SERVER_START_TIMEOUT_MS)
    })
    await raceAbort(Promise.race([server.ready.promise, timeout]), signal)
  } catch (error) {
    const tail = server.recentOutput.trim().split(/\r?\n/).slice(-5).join('\n')
    throw new Error(`${error.message}${tail ? `\nServer output tail:\n${tail}` : ''}`)
  } finally {
    clearTimeout(timer)
  }
}

function waitForChildExit (child, timeoutMs) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true)
  return new Promise(resolve => {
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    const finish = (exited) => {
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      resolve(exited)
    }
    child.once('exit', onExit)
  })
}

async function stopServer (server) {
  if (!server) return { stopped: true, reason: 'not-started' }
  const child = server.child
  if (server.spawnError && child.pid == null) {
    return { stopped: true, reason: 'spawn-failed', error: server.spawnError.message, processTree: { confirmed: true, reason: 'no-child-process' } }
  }
  let taskkillFallback = null
  if (isChildRunning(child)) {
    try {
      if (child.stdin.writable) child.stdin.write('stop\n')
    } catch {}
    let exited = await waitForChildExit(child, SERVER_STOP_TIMEOUT_MS)
    if (!exited) {
      const rootIdentity = server.processTree.rootIdentity
      if (rootIdentity) {
        taskkillFallback = await taskkillProcessTree(rootIdentity, 'direct-child-bounded-fallback', server.processTree)
        server.processTree.cleanupActions.push(taskkillFallback)
      } else {
        taskkillFallback = { phase: 'direct-child-bounded-fallback', status: 'identity-unavailable-skipped', pid: server.pid }
      }
      exited = await waitForChildExit(child, 10000)
    }
    if (!exited) {
      if (isChildRunning(child)) {
        try {
          child.kill('SIGTERM')
        } catch {}
      }
      exited = await waitForChildExit(child, 5000)
    }
    if (!exited) {
      if (isChildRunning(child)) {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
      exited = await waitForChildExit(child, 3000)
    }
    if (!exited) throw new Error(`Could not confirm exit of Vanilla server process ${server.pid}`)
  }
  if (isChildRunning(child)) throw new Error(`Vanilla server process ${server.pid} still reports as running`)
  const rawProcessTree = await (server.processTree.exitCleanupPromise || cleanupExitedServerTree(server))
  const processTree = { ...rawProcessTree, diagnostics: processTreeDiagnostics(server.processTree) }
  server.processTree.cleanupResult = processTree
  if (!processTree.confirmed) {
    throw new Error(`Could not confirm cleanup of Vanilla server process tree: ${processTree.error || 'unknown process-tree state'}`)
  }
  if (taskkillFallback?.closeConfirmed === false) {
    throw new Error(`Could not confirm taskkill helper exit for PID ${taskkillFallback.helperPid ?? 'unknown'}`)
  }
  let resourceUsage = null
  if (typeof child.resourceUsage === 'function') {
    try {
      resourceUsage = child.resourceUsage()
    } catch (error) {
      resourceUsage = { unavailableReason: error.message }
    }
  }
  return {
    stopped: true,
    pid: server.pid,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    endedAt: server.endedAt || new Date().toISOString(),
    uptimeMs: Math.max(0, (server.endedAtMs || Date.now()) - server.launchedAtMs),
    taskkillFallback,
    processTree,
    resourceUsageAvailable: typeof child.resourceUsage === 'function',
    resourceUsage
  }
}

async function verifyTreeForRemoval (directory) {
  await ensureSafeDirectory(directory)
  const entries = await fs.readdir(directory)
  for (const name of entries) {
    if (name === '.' || name === '..') throw new Error(`Unexpected directory entry in cleanup target: ${directory}`)
    const child = path.join(directory, name)
    if (!isPathWithin(canonicalTaskRoot, child)) throw new Error(`Cleanup entry escaped the canonical task root: ${child}`)
    const before = await fs.lstat(child)
    rejectReparsePoint(before, child)
    const realPath = await fs.realpath(child)
    if (!isPathWithin(canonicalTaskRoot, realPath)) throw new Error(`Cleanup entry resolves outside the canonical task root: ${child}`)
    const after = await fs.lstat(child)
    rejectReparsePoint(after, child)
    if (after.isDirectory()) {
      await verifyTreeForRemoval(child)
    } else if (!after.isFile()) {
      throw new Error(`Refusing to recursively remove special filesystem entry: ${child}`)
    }
  }
}

async function removeOwnedDirectory (directory, expectedParent, expectedPrefix) {
  const absolute = path.resolve(directory)
  const parent = path.resolve(expectedParent)
  if (!samePath(path.dirname(absolute), parent)) throw new Error(`Cleanup target is not a direct child of its owned parent: ${absolute}`)
  if (!path.basename(absolute).startsWith(expectedPrefix)) throw new Error(`Cleanup target does not match this run's unique prefix: ${absolute}`)
  await ensureSafeDirectory(parent)
  await verifyTreeForRemoval(absolute)
  await ensureSafeDirectory(parent)
  await ensureSafeDirectory(absolute)
  await fs.rm(absolute, { recursive: true, force: false })
  try {
    await fs.lstat(absolute)
    throw new Error(`Cleanup target still exists after removal: ${absolute}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function prepareCaseOutputDirectories () {
  for (const spec of CASES) {
    const caseDirectory = path.join(OUTPUT_DIRECTORY, spec.id)
    await ensureSafeDirectory(caseDirectory, { createMissing: true, exclusiveLeaf: true })
    const attemptDirectory = path.join(caseDirectory, 'attempt-1')
    await ensureSafeDirectory(attemptDirectory, { createMissing: true, exclusiveLeaf: true })
    await writeNewFile(attemptDirectory, 'events.jsonl', '')
    await writeNewFile(attemptDirectory, 'logs.jsonl', '')
    await writeNewFile(attemptDirectory, 'result.json', '')
  }
  await verifyEvidenceDirectories()
}

async function verifyEvidenceDirectories () {
  await ensureSafeDirectory(RUN_DIRECTORY)
  await ensureSafeDirectory(OUTPUT_DIRECTORY)
  for (const spec of CASES) {
    const attemptDirectory = path.join(OUTPUT_DIRECTORY, spec.id, 'attempt-1')
    await ensureSafeDirectory(attemptDirectory)
    for (const filename of ['events.jsonl', 'logs.jsonl', 'result.json']) {
      await verifyRegularFile(path.join(attemptDirectory, filename))
    }
  }
}

async function verifyCurrentRunDirectories () {
  await ensureSafeDirectory(RUNTIME_ROOT)
  await ensureSafeDirectory(RUNS_ROOT)
  await ensureSafeDirectory(WORLDS_ROOT)
  await ensureSafeDirectory(JAVA_TEMP_DIRECTORY)
  await verifyEvidenceDirectories()
}

function processSnapshot () {
  return {
    at: new Date().toISOString(),
    nodeVersion: process.version,
    pid: process.pid,
    uptimeSeconds: process.uptime(),
    memoryUsage: process.memoryUsage(),
    cpuUsage: process.cpuUsage(),
    resourceUsage: process.resourceUsage(),
    host: {
      platform: process.platform,
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      loadAverage: os.loadavg()
    }
  }
}

async function readWindowsProcessTreeUsage (server, signal, timeoutMs = 5000) {
  const tree = server?.processTree
  const expectedIdentities = [tree?.rootIdentity, ...(tree?.descendants?.values() || [])]
    .filter(identity => identity && /^javaw?\.exe$/i.test(String(identity.name || '')))
  const expectedPids = expectedIdentities.map(identity => identity.pid)
  const unavailable = reason => ({ available: false, expectedPids, reason })
  if (process.platform !== 'win32') return Promise.resolve(unavailable('Windows process metrics are unavailable on this platform'))
  if (expectedIdentities.length === 0) return Promise.resolve(unavailable('No tracked Java process identities are available'))
  if (expectedIdentities.some(identity => !Number.isSafeInteger(identity.pid) || identity.pid <= 0 || !/^\d{14}\.\d{7}$/.test(identity.createdAt))) {
    return Promise.resolve(unavailable('A tracked Java process identity is invalid'))
  }
  if (signal?.aborted) return Promise.reject(abortError(signal))

  const expectedProcessEntries = expectedIdentities.map(identity => `'${identity.pid}:${identity.createdAt}'`).join(', ')
  const command = [
    `$expected = @(${expectedProcessEntries})`,
    '$rows = @()',
    '$diagnostics = @()',
    '  foreach ($entry in $expected) {',
    '    $parts = $entry.Split(":")',
    '    $targetPid = [int]$parts[0]',
    '    $expectedCreatedAt = [string]$parts[1]',
    '    $current = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $targetPid" -Property ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath -ErrorAction SilentlyContinue',
    '    if (-not $current -or -not $current.CreationDate) { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "cim-not-found" }; continue }',
    "    $createdAt = $current.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss.fffffff')",
    '    if ($createdAt -ne $expectedCreatedAt) { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "creation-time-mismatch"; expectedCreatedAt = $expectedCreatedAt; observedCreatedAt = $createdAt }; continue }',
    '    if ($current.Name -notmatch "^(?i:java|javaw)\\.exe$") { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "not-java-executable"; observedName = [string]$current.Name }; continue }',
    '    try { $usage = Get-Process -Id $targetPid -ErrorAction Stop } catch { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "get-process-failed"; message = $_.Exception.Message }; continue }',
    '    if ($usage.ProcessName -notmatch "^(?i:java|javaw)$") { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "not-java-process"; observedName = [string]$usage.ProcessName }; continue }',
    '    $cpuSeconds = [double]$usage.CPU',
    '    $workingSetBytes = [long]$usage.WorkingSet64',
    '    $privateBytes = [long]$usage.PrivateMemorySize64',
    '    $verified = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $targetPid" -Property ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath -ErrorAction SilentlyContinue',
    '    if (-not $verified -or -not $verified.CreationDate) { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "process-exited-after-metrics-read" }; continue }',
    "    $verifiedCreatedAt = $verified.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss.fffffff')",
    '    if ($verifiedCreatedAt -ne $expectedCreatedAt -or $verified.Name -ne $current.Name -or $verified.ExecutablePath -ne $current.ExecutablePath) { $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "identity-changed-after-metrics-read"; expectedCreatedAt = $expectedCreatedAt; observedCreatedAt = $verifiedCreatedAt }; continue }',
    '    $rows += [pscustomobject]@{ pid = [int]$current.ProcessId; parentPid = [int]$current.ParentProcessId; createdAt = $createdAt; name = [string]$current.Name; executablePath = [string]$current.ExecutablePath; cpuSeconds = $cpuSeconds; workingSetBytes = $workingSetBytes; privateBytes = $privateBytes }',
    '    $diagnostics += [pscustomobject]@{ targetProcessId = $targetPid; status = "sampled"; observedName = [string]$current.Name }',
    '  }',
    '[pscustomobject]@{ rows = @($rows); diagnostics = @($diagnostics) } | ConvertTo-Json -Compress -Depth 4'
  ].join('\n')
  const result = await runBoundedProcess(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    timeoutMs,
    8192,
    signal
  )
  if (!result.closeConfirmed) throw new Error(`Could not confirm exit of Windows process metrics query child ${result.pid ?? 'unknown'}`)
  if (result.aborted) throw abortError(signal)
  if (result.spawnError) return unavailable(`Windows process metrics query failed to start: ${result.spawnError}`)
  if (result.timedOut) return { ...unavailable('Windows process metrics query timed out'), queryProcessExitConfirmed: true }
  if (result.outputExceeded) return { ...unavailable('Windows process metrics output exceeded 8 KiB'), queryProcessExitConfirmed: true }
  if (result.exitCode !== 0) return { ...unavailable(`Windows process metrics query exited with ${result.exitCode}: ${result.stderr.trim().slice(0, 1000)}`), queryProcessExitConfirmed: true }

  let value
  try {
    value = JSON.parse(result.stdout.trim())
  } catch (error) {
    return { ...unavailable(`Windows process metrics output was invalid JSON: ${error.message}`), queryProcessExitConfirmed: true }
  }
  if (!value || typeof value !== 'object' || !Array.isArray(value.rows) || !Array.isArray(value.diagnostics)) {
    return { ...unavailable('Windows process metrics output had an invalid shape'), queryProcessExitConfirmed: true }
  }
  const rows = value.rows.map(row => ({
    ...row,
    pid: row.pid ?? row.processId,
    parentPid: row.parentPid ?? row.parentProcessId
  }))
  return {
    ...aggregateJavaProcessUsage(expectedIdentities, rows),
    queryDiagnostics: value.diagnostics,
    queryProcessExitConfirmed: true
  }
}

function overlapSummary (results) {
  const complete = results.filter(result => result.startedAt && result.endedAt)
  if (complete.length < 2) return { recorded: false, overlap: false, overlapMs: 0, caseIds: [] }
  const latestStart = Math.max(...complete.map(result => Date.parse(result.startedAt)))
  const earliestEnd = Math.min(...complete.map(result => Date.parse(result.endedAt)))
  const overlapMs = Math.max(0, earliestEnd - latestStart)
  return {
    recorded: true,
    overlap: overlapMs > 0,
    overlapMs,
    caseIds: overlapMs > 0 ? complete.map(result => result.id) : []
  }
}

async function writeRunReport (report) {
  await writeNewFile(OUTPUT_DIRECTORY, 'live-run.json', `${JSON.stringify(report, null, 2)}\n`)
}

async function main (argv = process.argv.slice(2)) {
  const enduranceDurationMs = parseEnduranceDurationMs(argv)
  const shared = makeSharedState(enduranceDurationMs)
  const runStartedAt = new Date().toISOString()
  const nodeMetricsStarted = processSnapshot()
  let serverWorldDirectory = null
  let server = null
  let manager = null
  let outputDirectoryClaimed = false
  let javaTempDirectoryCreated = false
  let jarSizeBytesAtPreflight = null
  let jarSha1AtPreflight = null
  let jarSha1BeforeLaunch = null
  let serverDirectory = SERVER_DIRECTORY
  let serverJar = SERVER_JAR
  let results = []
  let runError = null
  let runtimeTelemetry = null
  let runtimeTelemetryReport = null
  let serverCleanup = { stopped: false, reason: 'not-started' }
  let worldCleanup = { removed: false, reason: 'not-created' }
  let javaTempCleanup = { removed: false, reason: 'not-created' }
  let interruptedWith = null
  const interrupt = signalName => {
    if (interruptedWith) return
    interruptedWith = signalName
    const error = new Error(`Interrupted by ${signalName}`)
    error.name = 'AbortError'
    shared.abortController.abort(error)
  }
  const onSigint = () => interrupt('SIGINT')
  const onSigterm = () => interrupt('SIGTERM')
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)

  try {
    await verifyTaskRoot()
    const preconditions = await verifyServerPreconditions()
    serverDirectory = preconditions.serverDirectory
    serverJar = preconditions.serverJar
    const { jarSizeBytes, jarSha1, authorizedEula } = preconditions
    if (shared.abortController.signal.aborted) throw abortError(shared.abortController.signal)
    jarSizeBytesAtPreflight = jarSizeBytes
    jarSha1AtPreflight = jarSha1
    const port = await reserveLoopbackPort()
    if (shared.abortController.signal.aborted) throw abortError(shared.abortController.signal)
    await ensureSafeDirectory(RUNTIME_ROOT, { createMissing: true })
    await ensureSafeDirectory(RUNS_ROOT, { createMissing: true })
    await ensureSafeDirectory(WORLDS_ROOT, { createMissing: true })
    await ensureSafeDirectory(RUN_DIRECTORY, { createMissing: true, exclusiveLeaf: true })
    await ensureSafeDirectory(OUTPUT_DIRECTORY, { createMissing: true, exclusiveLeaf: true })
    outputDirectoryClaimed = true
    await ensureSafeDirectory(JAVA_TEMP_DIRECTORY, { createMissing: true, exclusiveLeaf: true })
    javaTempDirectoryCreated = true
    await prepareCaseOutputDirectories()
    await verifyCurrentRunDirectories()
    await ensureSafeDirectory(WORLDS_ROOT)
    serverWorldDirectory = await fs.mkdtemp(path.join(WORLDS_ROOT, `world-${RUN_ID}-`))
    await ensureSafeDirectory(serverWorldDirectory)
    await writeNewFile(serverWorldDirectory, 'eula.txt', authorizedEula)
    await writeNewFile(serverWorldDirectory, 'server.properties', serverProperties(port))
    await verifyCurrentRunDirectories()
    await ensureSafeDirectory(serverWorldDirectory)
    const verifiedJar = await verifyServerJar(jarSizeBytesAtPreflight, jarSha1AtPreflight, serverDirectory)
    jarSha1BeforeLaunch = verifiedJar.sha1
    server = launchServer(port, serverWorldDirectory, JAVA_TEMP_DIRECTORY, {}, serverJar)
    await startServer(server, shared.abortController.signal)
    process.stdout.write(`Vanilla 26.4.1 ready on 127.0.0.1:${port}; world is disposable.\n`)
    if (enduranceDurationMs > 0) {
      runtimeTelemetry = new RuntimeTelemetry({ taskRoot: TASK_ROOT })
      shared.runtimeTelemetry = runtimeTelemetry
    }

    manager = new AgentHarnessManager({
      cases: CASES.map(spec => ({ ...spec, timeoutMs: CASE_TIMEOUT_MS + enduranceDurationMs + 120000 })),
      outputDir: OUTPUT_DIRECTORY,
      timeoutMs: CASE_TIMEOUT_MS + enduranceDurationMs + 120000,
      limits: { headless: 3, rendered: 1 },
      runner: (spec, context) => runCase(spec, context, server, shared)
    })
    await verifyCurrentRunDirectories()
    manager.startAll()
    results = await manager.waitForIdle()
    if (shared.endurance.startedAtMs != null) {
      shared.endurance.endedAt = new Date().toISOString()
      shared.endurance.elapsedMs = Date.now() - shared.endurance.startedAtMs
    }
    await verifyEvidenceDirectories()
  } catch (error) {
    runError = { name: error.name || 'Error', message: error.message }
    shared.abortController.abort(error)
    if (manager) {
      results = await manager.cleanup().catch(cleanupError => {
        runError.cleanupError = cleanupError.message
        return manager.getResults()
      })
    }
  } finally {
    if (!shared.abortController.signal.aborted) shared.abortController.abort(new Error('Run finished'))
    if (manager) {
      results = await manager.cleanup().catch(cleanupError => {
        runError ||= { name: 'CleanupError', message: cleanupError.message }
        return manager.getResults()
      })
    }
    if (runtimeTelemetry) {
      const telemetryStop = stopTelemetrySafely(runtimeTelemetry, () => { shared.runtimeTelemetry = null })
      runtimeTelemetryReport = telemetryStop.report
      if (telemetryStop.stopError) {
        if (runError) runError.telemetryStopError = telemetryStop.stopError
        else runError = { name: 'TelemetryStopError', message: 'Runtime telemetry shutdown failed', telemetryStopError: telemetryStop.stopError }
      }
    }
    try {
      serverCleanup = await stopServer(server)
    } catch (error) {
      serverCleanup = buildUnconfirmedServerCleanup({
        pid: server?.pid ?? null,
        error: error.message,
        cleanupResult: server?.processTree.cleanupResult,
        cleanupActions: server?.processTree.cleanupActions ?? [],
        diagnostics: server ? processTreeDiagnostics(server.processTree) : null
      })
      runError ||= { name: 'ServerCleanupError', message: error.message }
    }
    if (serverWorldDirectory && serverCleanup.stopped) {
      try {
        await removeOwnedDirectory(serverWorldDirectory, WORLDS_ROOT, `world-${RUN_ID}-`)
        worldCleanup = { removed: true }
      } catch (error) {
        worldCleanup = { removed: false, directory: serverWorldDirectory, error: error.message }
        runError ||= { name: 'WorldCleanupError', message: error.message }
      }
    } else if (serverWorldDirectory) {
      worldCleanup = { removed: false, directory: serverWorldDirectory, reason: 'server exit was not confirmed' }
    }
    if (javaTempDirectoryCreated && serverCleanup.stopped) {
      try {
        await removeOwnedDirectory(JAVA_TEMP_DIRECTORY, RUN_DIRECTORY, 'java-temp')
        javaTempCleanup = { removed: true }
      } catch (error) {
        javaTempCleanup = { removed: false, directory: JAVA_TEMP_DIRECTORY, error: error.message }
        runError ||= { name: 'JavaTempCleanupError', message: error.message }
      }
    } else if (javaTempDirectoryCreated) {
      javaTempCleanup = { removed: false, directory: JAVA_TEMP_DIRECTORY, reason: 'server exit was not confirmed' }
    }
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
  }

  const nodeMetricsEnded = processSnapshot()
  const runEndedAt = new Date().toISOString()
  const overlap = overlapSummary(results)
  const report = {
    schemaVersion: 1,
    runId: RUN_ID,
    version: '26.4.1',
    authMode: 'offline',
    server: {
      sourceDirectory: serverDirectory,
      jar: serverJar,
      expectedJarSha1: EXPECTED_SERVER_JAR_SHA1,
      jarSha1AtPreflight,
      jarSha1BeforeLaunch,
      jarSizeBytes: jarSizeBytesAtPreflight,
      host: '127.0.0.1',
      port: server?.port ?? null,
      temporaryWorldDirectory: serverWorldDirectory,
      javaTempDirectory: JAVA_TEMP_DIRECTORY,
      process: server
        ? {
            pid: server.pid,
            launchedAt: server.launchedAt,
            endedAt: server.endedAt,
            exitCode: server.exitCode,
            signalCode: server.signalCode,
            serverOutputTail: server.recentOutput,
            uptimeMs: serverCleanup.uptimeMs ?? null,
            processTree: serverCleanup.processTree ?? server.processTree.cleanupResult,
            resourceUsageAvailable: serverCleanup.resourceUsageAvailable ?? false,
            resourceUsage: serverCleanup.resourceUsage ?? null
          }
        : null,
      cleanup: { server: serverCleanup, disposableWorld: worldCleanup, javaTemp: javaTempCleanup }
    },
    clients: results.map(result => ({
      id: result.id,
      identity: result.identity,
      state: result.state,
      startedAt: result.startedAt,
      endedAt: result.endedAt,
      outputDir: result.outputDir
    })),
    concurrentCaseOverlap: overlap,
    endurance: shared.endurance,
    reconnect: shared.reconnect,
    itemObserver: shared.itemObserver,
    itemHandoff: shared.itemHandoffDiagnostics,
    runtimeTelemetry: runtimeTelemetryReport,
    visualEvidence: {
      class: 'headless',
      renderedScreenshot: false,
      hudMethod: 'Mineflayer packet and scoreboard state observation',
      gpuMetricsCollected: (runtimeTelemetryReport?.gpuAvailableSamples ?? 0) > 0,
      gpuMetricsScope: (runtimeTelemetryReport?.gpuAvailableSamples ?? 0) > 0 ? 'system-wide; not attributable to a client' : 'unavailable'
    },
    processMetrics: {
      nodeStart: nodeMetricsStarted,
      nodeEnd: nodeMetricsEnded,
      nodeCpuUsageDelta: process.cpuUsage(nodeMetricsStarted.cpuUsage)
    },
    startedAt: runStartedAt,
    endedAt: runEndedAt,
    jarSizeBytesAtPreflight,
    expectedServerJarSha1: EXPECTED_SERVER_JAR_SHA1,
    serverJarSha1AtPreflight: jarSha1AtPreflight,
    serverJarSha1BeforeLaunch: jarSha1BeforeLaunch,
    error: runError,
    interruptedWith,
    resultsFile: outputDirectoryClaimed ? path.join(OUTPUT_DIRECTORY, 'results.json') : null,
    outputDirectory: outputDirectoryClaimed ? OUTPUT_DIRECTORY : null,
    runtimeRoot: RUNTIME_ROOT
  }
  if (outputDirectoryClaimed) {
    await verifyEvidenceDirectories()
    const batch = {
      schemaVersion: 1,
      runId: RUN_ID,
      startedAt: runStartedAt,
      endedAt: runEndedAt,
      results
    }
    await writeNewFile(OUTPUT_DIRECTORY, 'results.json', `${JSON.stringify(batch, null, 2)}\n`)
    await writeRunReport(report)
  }
  process.stdout.write(`${JSON.stringify({
    outputDirectory: outputDirectoryClaimed ? OUTPUT_DIRECTORY : null,
    resultsFile: report.resultsFile,
    runReport: outputDirectoryClaimed ? path.join(OUTPUT_DIRECTORY, 'live-run.json') : null,
    runtimeRoot: RUNTIME_ROOT,
    overlap,
    reconnect: shared.reconnect,
    states: results.map(result => ({ id: result.id, state: result.state })),
    serverStopped: serverCleanup.stopped,
    disposableWorldRemoved: worldCleanup.removed,
    error: runError
  }, null, 2)}\n`)
  if (interruptedWith === 'SIGINT') return 130
  if (interruptedWith === 'SIGTERM') return 143
  if (runError || results.some(result => result.state !== 'passed')) return 1
  return 0
}

if (require.main === module) {
  main().then(exitCode => {
    process.exitCode = exitCode
  }).catch(error => {
    process.stderr.write(`live-vanilla-26.4.1: ${error.message}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  EXPECTED_SERVER_JAR_SHA1,
  REPOSITORY_ROOT,
  SERVER_DIRECTORY,
  SERVER_JAR,
  TASK_ROOT,
  RUNTIME_ROOT,
  resolveTaskPaths,
  validatePortableDirectoryPath,
  collectServerDiagnostics,
  ensureSafeDirectory,
  launchServer,
  main,
  removeOwnedDirectory,
  reserveLoopbackPort,
  queryServerDiagnostic,
  parseEnduranceDurationMs,
  readWindowsProcessTreeUsage,
  serverProperties,
  buildServerJvmArgs,
  startServer,
  stopServer,
  verifyServerJar,
  verifyServerPreconditions,
  verifyTaskRoot,
  writeNewFile
}
