'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { execFile } = require('node:child_process')
const { createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const { createRequire } = require('node:module')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { promisify } = require('node:util')
const mineflayer = require('../../../')
const { AgentHarnessManager, createLocalResourceLimitProvider } = require('../manager')
const liveVanilla = require('./live-vanilla-26.4.1')
const launchServer = liveVanilla.launchServer
const startServer = liveVanilla.startServer
const {
  aggregateJavaProcessUsage,
  assessRootIdentity,
  normalizeProcessSnapshot,
  processIdentityKey,
  processIdentityMatches
} = require('./live-vanilla-26.4.1-process-tree')

const execFileAsync = promisify(execFile)
const PATH_CONFIGURATION = process.platform === 'win32'
  ? resolveBenchmarkPaths()
  : {
      taskRoot: liveVanilla.TASK_ROOT,
      serverDirectory: liveVanilla.SERVER_DIRECTORY,
      serverJar: liveVanilla.SERVER_JAR,
      runtimeRoot: path.join(liveVanilla.TASK_ROOT, 'agent-harness-runtime', 'serial-parallel-26.4.1')
    }
const SERVER_DIRECTORY = PATH_CONFIGURATION.serverDirectory
const SERVER_JAR = PATH_CONFIGURATION.serverJar
const EXPECTED_SERVER_JAR_SHA1 = '20079a472e74225dc17f924ae69eb7710b372f58'
const EXPECTED_SERVER_JAR_SIZE = 64187408
const TASK_ROOT = PATH_CONFIGURATION.taskRoot
const RUNTIME_ROOT = PATH_CONFIGURATION.runtimeRoot
const RUNS_ROOT = path.join(RUNTIME_ROOT, 'runs')
const CASE_TIMEOUT_MS = 45000
const MODE_TIMEOUT_MS = 90000
const SERVER_METRIC_INTERVAL_MS = 2000
const SERVER_METRIC_TIMEOUT_MS = 5000
const MAX_CASE_EVENTS = 256
const MAX_TRIALS = 10
const MAX_TRACKED_SERVER_DESCENDANTS = 128
const ROOT_IDENTITY_CAPTURE_WINDOW_MS = 5000
const MAX_PROCESS_TREE_OUTPUT_BYTES = 131072
const PROCESS_TREE_SCOPE = 'verified-spawned-java-process-tree'

function resolveBenchmarkPaths (options = {}) {
  const serverPaths = liveVanilla.resolveTaskPaths(options)
  const join = path.win32.isAbsolute(serverPaths.taskRoot) ? path.win32.join : path.join
  const runtimeRoot = join(serverPaths.taskRoot, 'agent-harness-runtime', 'serial-parallel-26.4.1')
  return { ...serverPaths, runtimeRoot, runsRoot: join(runtimeRoot, 'runs') }
}

const CASES = [
  { id: 'movement-world', identity: 'BenchMover', class: 'headless', laneX: 0.5, workload: 'movement-world' },
  { id: 'inventory-craft', identity: 'BenchCrafter', class: 'headless', laneX: 8.5, workload: 'inventory-craft' },
  { id: 'hud-packets', identity: 'BenchHud', class: 'headless', laneX: 16.5, workload: 'hud-packets' }
]

function parseArgs (argv = []) {
  if (!Array.isArray(argv)) throw new TypeError('arguments must be an array')
  const options = { trials: 5, help: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--trials') {
      const value = argv[++index]
      if (value === undefined || !/^\d+$/.test(value)) throw new TypeError('--trials requires an integer from 1 to 10')
      options.trials = Number(value)
    } else if (arg.startsWith('--trials=')) {
      const value = arg.slice('--trials='.length)
      if (!/^\d+$/.test(value)) throw new TypeError('--trials requires an integer from 1 to 10')
      options.trials = Number(value)
    } else {
      throw new TypeError(`unsupported argument: ${String(arg).slice(0, 80)}`)
    }
  }
  if (!Number.isSafeInteger(options.trials) || options.trials < 1 || options.trials > MAX_TRIALS) {
    throw new RangeError(`--trials must be between 1 and ${MAX_TRIALS}`)
  }
  return options
}

function helpText () {
  return [
    'Usage: node tools/agent-harness/examples/live-vanilla-26.4.1-benchmark.js [--trials 1..10]',
    '',
    'Runs independent movement/world, inventory/crafting, and HUD workloads in paired serial (1 bot) and parallel (3 bot) modes.',
    'Uses only the pre-approved local Vanilla 26.4.1 server JAR and writes bounded evidence under the task runtime.',
    'Set MINEFLAYER_AGENT_TASK_ROOT and MC_SERVER_JAR_DIR to select existing E: or F: directories.'
  ].join('\n')
}

function createRunId (now = new Date(), pid = process.pid, random = crypto.randomBytes(6).toString('hex')) {
  const timestamp = now.toISOString().replace(/[-:.TZ]/g, '')
  const runId = `${timestamp}-${pid}-${random}`
  if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) throw new TypeError('generated run id is invalid')
  return runId
}

function isPathWithin (root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function inspectDirectory (target, expectedRoot = null) {
  const absolute = path.resolve(target)
  const before = await fs.lstat(absolute)
  if (before.isSymbolicLink() || !before.isDirectory()) throw new Error(`expected a real directory: ${absolute}`)
  const realPath = await fs.realpath(absolute)
  if (expectedRoot && !isPathWithin(expectedRoot, realPath)) throw new Error(`directory escaped the task root: ${absolute}`)
  const after = await fs.lstat(absolute)
  if (after.isSymbolicLink() || !after.isDirectory()) throw new Error(`directory changed during validation: ${absolute}`)
  return realPath
}

async function inspectAbsoluteDirectoryPath (target) {
  const absolute = path.resolve(target)
  const root = path.parse(absolute).root
  let current = root
  await inspectDirectory(current)
  const components = absolute.slice(root.length).split(path.sep).filter(Boolean)
  for (const component of components) {
    current = path.join(current, component)
    const realPath = await inspectDirectory(current)
    if (path.resolve(realPath).toLowerCase() !== path.resolve(current).toLowerCase()) {
      throw new Error(`path component resolves unexpectedly: ${current}`)
    }
  }
  return await fs.realpath(absolute)
}

async function ensureDirectory (target, { createMissing = false, root = TASK_ROOT } = {}) {
  const absolute = path.resolve(target)
  const canonicalRoot = path.resolve(root)
  if (!isPathWithin(canonicalRoot, absolute)) throw new Error(`runtime directory escaped task root: ${absolute}`)
  await inspectAbsoluteDirectoryPath(canonicalRoot)
  const relative = path.relative(canonicalRoot, absolute)
  let current = canonicalRoot
  for (const component of relative.split(path.sep).filter(Boolean)) {
    const next = path.join(current, component)
    try {
      await inspectDirectory(next, canonicalRoot)
    } catch (error) {
      if (error.code !== 'ENOENT' || !createMissing) throw error
      await inspectDirectory(current, canonicalRoot)
      try {
        await fs.mkdir(next)
      } catch (mkdirError) {
        if (mkdirError.code !== 'EEXIST') throw mkdirError
      }
      await inspectDirectory(next, canonicalRoot)
    }
    current = next
  }
  return await inspectDirectory(absolute, canonicalRoot)
}

async function hashServerJar () {
  await inspectAbsoluteDirectoryPath(SERVER_DIRECTORY)
  const before = await fs.lstat(SERVER_JAR)
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('authorized Vanilla JAR is not a regular file')
  if (before.size !== EXPECTED_SERVER_JAR_SIZE) throw new Error('authorized Vanilla JAR size does not match the recorded copy')
  const hash = crypto.createHash('sha1')
  for await (const chunk of createReadStream(SERVER_JAR, { flags: 'r' })) hash.update(chunk)
  const after = await fs.lstat(SERVER_JAR)
  if (after.isSymbolicLink() || !after.isFile() || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    throw new Error('authorized Vanilla JAR changed while hashing')
  }
  const sha1 = hash.digest('hex')
  if (sha1 !== EXPECTED_SERVER_JAR_SHA1) throw new Error(`authorized Vanilla JAR SHA-1 mismatch: ${sha1}`)
  return { sizeBytes: after.size, sha1 }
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

async function reserveLoopbackPort () {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    const onError = error => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

function waitForExit (child, timeoutMs) {
  if (!child || child.exitCode != null || child.signalCode != null || child.pid == null || child._benchmarkClosed === true) return Promise.resolve(true)
  return new Promise(resolve => {
    let finished = false
    const finish = exited => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      child.removeListener('close', onClose)
      resolve(exited)
    }
    const onExit = () => finish(true)
    const onClose = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', onExit)
    child.once('close', onClose)
  })
}

async function stopServer (server) {
  try {
    return await liveVanilla.stopServer(server)
  } finally {
    server?.outputCleanup?.()
  }
}

function waitForSpawnEvent (server, timeoutMs = 1000) {
  if (!server?.child || server.spawnStatus !== 'pending' || server.child.pid != null) return Promise.resolve()
  const child = server.child
  return new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('spawn', onSpawn)
      child.removeListener('error', onFailure)
      child.removeListener('close', onClose)
      resolve()
    }
    const onSpawn = () => finish()
    const onFailure = () => finish()
    const onClose = () => finish()
    const timer = setTimeout(finish, timeoutMs)
    child.once('spawn', onSpawn)
    child.once('error', onFailure)
    child.once('close', onClose)
  })
}

async function removeOwnedDirectory (target, expectedParent, expectedPrefix) {
  const absolute = path.resolve(target)
  const parent = path.resolve(expectedParent)
  if (path.dirname(absolute).toLowerCase() !== parent.toLowerCase()) throw new Error('cleanup target is not a direct child of its owned parent')
  if (!path.basename(absolute).startsWith(expectedPrefix)) throw new Error('cleanup target does not match its unique run prefix')
  await inspectDirectory(parent, TASK_ROOT)
  await inspectDirectory(absolute, TASK_ROOT)
  await verifyTreeForRemoval(absolute)
  await inspectDirectory(parent, TASK_ROOT)
  await fs.rm(absolute, { recursive: true, force: false })
  try {
    await fs.lstat(absolute)
    throw new Error('cleanup target still exists')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function verifyTreeForRemoval (directory) {
  const absolute = path.resolve(directory)
  await inspectDirectory(absolute, TASK_ROOT)
  const entries = await fs.readdir(absolute)
  for (const entry of entries) {
    if (entry === '.' || entry === '..') throw new Error('cleanup target contains an invalid entry')
    const child = path.join(absolute, entry)
    if (!isPathWithin(absolute, child)) throw new Error('cleanup entry escaped its owned directory')
    const before = await fs.lstat(child)
    if (before.isSymbolicLink()) throw new Error('refusing to remove a symlink in owned runtime data')
    const realPath = await fs.realpath(child)
    if (!isPathWithin(TASK_ROOT, realPath)) throw new Error('cleanup entry resolves outside the task root')
    const after = await fs.lstat(child)
    if (after.isSymbolicLink()) throw new Error('cleanup entry changed into a symlink during validation')
    if (after.isDirectory()) await verifyTreeForRemoval(child)
    else if (!after.isFile()) throw new Error('refusing to remove a special filesystem entry')
  }
}

function abortError (signal) {
  const error = new Error(signal?.reason?.message || 'benchmark case aborted')
  error.name = 'AbortError'
  return error
}

function sleep (durationMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal))
    const timer = setTimeout(finish, durationMs)
    const onAbort = () => finish(abortError(signal))
    function finish (error) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function waitForEvent (emitter, eventName, { signal, timeoutMs = 15000, predicate = () => true, rejectOnEnd = true } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => finish(new Error(`timed out waiting for ${eventName}`)), timeoutMs)
    const onEvent = (...args) => {
      try {
        if (predicate(...args)) finish(null, args)
      } catch (error) {
        finish(error)
      }
    }
    const onError = error => finish(error instanceof Error ? error : new Error('bot emitted an error'))
    const onEnd = reason => finish(new Error(`bot ended before ${eventName}${reason ? `: ${String(reason).slice(0, 120)}` : ''}`))
    const onAbort = () => finish(abortError(signal))
    function finish (error, args) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      emitter.removeListener(eventName, onEvent)
      if (eventName !== 'error') emitter.removeListener('error', onError)
      if (rejectOnEnd && eventName !== 'end') emitter.removeListener('end', onEnd)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(args)
    }
    emitter.on(eventName, onEvent)
    if (eventName !== 'error') emitter.once('error', onError)
    if (rejectOnEnd && eventName !== 'end') emitter.once('end', onEnd)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function waitUntil (predicate, { signal, timeoutMs = 10000, intervalMs = 50, message = 'condition was not reached' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (signal?.aborted) throw abortError(signal)
    if (predicate()) return
    await sleep(intervalMs, signal)
  }
  throw new Error(message)
}

function positionOf (bot) {
  const position = bot?.entity?.position
  if (!position) return null
  return { x: Number(position.x), y: Number(position.y), z: Number(position.z) }
}

function inventoryCount (bot, itemName) {
  const item = bot.registry.itemsByName[itemName]
  if (!item) throw new Error(`required benchmark item is unavailable: ${itemName}`)
  return bot.inventory.count(item.id, null)
}

function inventoryTotalCount (bot, itemName) {
  const item = bot.registry.itemsByName[itemName]
  if (!item) throw new Error(`required benchmark item is unavailable: ${itemName}`)
  const selectedItem = bot.inventory.selectedItem
  const cursorCount = selectedItem?.type === item.id ? Number(selectedItem.count) : 0
  return inventoryCount(bot, itemName) + cursorCount
}

function craftInventoryState (bot) {
  const selectedItem = bot.inventory.selectedItem ?? null
  return {
    craftingTables: inventoryCount(bot, 'crafting_table'),
    oakPlanks: inventoryTotalCount(bot, 'oak_planks'),
    cursor: selectedItem
      ? { name: selectedItem.name ?? null, type: selectedItem.type, count: selectedItem.count }
      : null
  }
}

async function quitBot (bot) {
  if (!bot) return
  const client = bot._client
  if (client?.ended || client?.socket?.destroyed) return
  const ended = waitForEvent(bot, 'end', { timeoutMs: 3000, rejectOnEnd: false }).catch(() => [])
  try {
    bot.quit('serial-parallel benchmark case complete')
  } catch {
    try { client?.end?.('serial-parallel benchmark cleanup') } catch {}
  }
  await ended
  if (client && !client.ended && !client.socket?.destroyed) {
    try { client.end?.('serial-parallel benchmark cleanup timeout') } catch {}
  }
}

async function connectBot (spec, server, context) {
  const bot = mineflayer.createBot({
    host: '127.0.0.1',
    port: server.port,
    username: spec.identity,
    version: '26.4.1',
    auth: 'offline',
    viewDistance: 'tiny',
    checkTimeoutInterval: 30000
  })
  let lastError = null
  const onError = error => { lastError = error }
  bot.on('error', onError)
  context.registerCleanup(async () => {
    bot.removeListener('error', onError)
    await quitBot(bot)
  })
  await waitForEvent(bot, 'spawn', { signal: context.signal, timeoutMs: 30000 })
  if (lastError) throw lastError
  return { bot, getLastError: () => lastError }
}

async function moveToLane (bot, spec, server, signal) {
  server.sendCommand(`tp ${spec.identity} ${spec.laneX} -60 0.5`)
  await waitUntil(() => {
    const position = positionOf(bot)
    return position && Math.abs(position.x - spec.laneX) <= 1 && Math.abs(position.z - 0.5) <= 1
  }, { signal, timeoutMs: 8000, message: 'benchmark lane teleport was not observed' })
}

async function waitForCraftOutcome (bot, expectedOutputCount, signal, timeoutMs = 8000) {
  let observed = null
  try {
    await waitUntil(() => {
      observed = craftInventoryState(bot)
      return observed.craftingTables === expectedOutputCount && observed.oakPlanks === 0 && observed.cursor === null
    }, {
      signal,
      timeoutMs,
      message: `crafting workload did not verify output and input consumption for table ${expectedOutputCount}`
    })
  } catch (error) {
    const items = typeof bot.inventory?.items === 'function'
      ? bot.inventory.items().map(item => ({ name: item.name, count: item.count, slot: item.slot })).slice(0, 64)
      : undefined
    if (error && typeof error.message === 'string') {
      error.message += `; observed=${JSON.stringify({ ...observed, items })}`
    }
    throw error
  }
}

async function waitForLoadedFloorBlock (bot, signal, timeoutMs = 8000) {
  let block = null
  await waitUntil(() => {
    const position = bot?.entity?.position
    if (!position) return false
    block = bot.blockAt(position.offset(0, -1, 0), false)
    return Boolean(block)
  }, { signal, timeoutMs, message: 'server chunk did not load the benchmark floor block' })
  return block
}

async function runMovementWorkload (bot, spec, server, context) {
  await moveToLane(bot, spec, server, context.signal)
  const start = positionOf(bot)
  const positions = [start]
  let blockReads = 0
  const movementSteps = 8
  for (let index = 0; index < movementSteps; index++) {
    if (context.signal.aborted) throw abortError(context.signal)
    bot.setControlState('forward', true)
    await sleep(350, context.signal)
    bot.setControlState('forward', false)
    await sleep(100, context.signal)
    await waitForLoadedFloorBlock(bot, context.signal)
    blockReads++
    positions.push(positionOf(bot))
  }
  bot.setControlState('forward', false)
  const final = positionOf(bot)
  const movedDistance = Math.hypot(final.x - start.x, final.z - start.z)
  assert.ok(movedDistance > 0.5, 'movement workload did not move the bot')
  return { workload: spec.workload, operationCount: movementSteps * 2 + blockReads, movementSteps, blockReads, movedDistance, start, final, positions }
}

async function runInventoryWorkload (bot, spec, server, context) {
  await moveToLane(bot, spec, server, context.signal)
  if (typeof bot._syncWindow !== 'function') throw new Error('inventory window synchronization is unavailable')
  server.sendCommand(`clear ${spec.identity}`)
  await bot._syncWindow(bot.inventory)
  await waitUntil(() => {
    const state = craftInventoryState(bot)
    return state.oakPlanks === 0 && state.craftingTables === 0 && state.cursor === null
  }, {
    signal: context.signal,
    timeoutMs: 8000,
    message: 'inventory did not reset to the benchmark baseline'
  })
  const craftingTable = bot.registry.itemsByName.crafting_table
  if (!craftingTable) throw new Error('crafting_table registry entry is unavailable')
  const craftCount = 8
  for (let index = 0; index < craftCount; index++) {
    if (context.signal.aborted) throw abortError(context.signal)
    server.sendCommand(`give ${spec.identity} minecraft:oak_planks 4`)
    await waitUntil(() => inventoryTotalCount(bot, 'oak_planks') === 4 && bot.inventory.selectedItem == null, {
      signal: context.signal,
      timeoutMs: 8000,
      message: 'server did not grant the benchmark planks'
    })
    const recipe = bot.recipesFor(craftingTable.id, null, 1, null)[0]
    if (!recipe) throw new Error('granted planks did not expose the crafting table recipe')
    await bot.craft(recipe, 1, null)
    await bot._syncWindow(bot.inventory)
    await waitForCraftOutcome(bot, index + 1, context.signal)
  }
  const outputCount = inventoryCount(bot, 'crafting_table')
  return { workload: spec.workload, operationCount: 2 + craftCount * 3, syncCount: craftCount + 1, craftSyncCount: craftCount, inputItem: 'oak_planks', inputCount: craftCount * 4, outputItem: 'crafting_table', outputCount, craftCount }
}

async function runHudWorkload (bot, spec, server, context, trial) {
  await moveToLane(bot, spec, server, context.signal)
  const updateCount = 20
  let lastTitle = null
  for (let index = 0; index < updateCount; index++) {
    if (context.signal.aborted) throw abortError(context.signal)
    const label = `bench-${trial}-${index}-hud`
    const title = waitForEvent(bot, 'title', {
      signal: context.signal,
      timeoutMs: 8000,
      predicate: text => String(text).includes(`${label}-title`)
    })
    const actionBar = waitForEvent(bot, 'actionBar', {
      signal: context.signal,
      timeoutMs: 8000,
      predicate: text => String(text).includes(`${label}-actionbar`)
    })
    server.sendCommand(`title ${spec.identity} title {"text":"${label}-title"}`)
    server.sendCommand(`title ${spec.identity} actionbar {"text":"${label}-actionbar"}`)
    const titleArgs = await title
    await actionBar
    lastTitle = String(titleArgs[0]).slice(0, 96)
  }
  return {
    workload: spec.workload,
    operationCount: updateCount * 2,
    updateCount,
    titleObserved: true,
    titleText: lastTitle,
    actionBarObserved: true
  }
}

async function runWorkloadCase (spec, context, server, trial) {
  const startedAt = Date.now()
  const { bot, getLastError } = await connectBot(spec, server, context)
  let result
  try {
    if (spec.workload === 'movement-world') result = await runMovementWorkload(bot, spec, server, context)
    else if (spec.workload === 'inventory-craft') result = await runInventoryWorkload(bot, spec, server, context)
    else if (spec.workload === 'hud-packets') result = await runHudWorkload(bot, spec, server, context, trial)
    else throw new Error('unknown benchmark workload')
    if (getLastError()) throw getLastError()
    context.emitEvent('benchmark-workload-completed', { workload: spec.workload, operationCount: result.operationCount })
    return { ...result, durationMs: Date.now() - startedAt }
  } finally {
    bot.setControlState('forward', false)
    await quitBot(bot)
  }
}

function getMemorySnapshot () {
  const memory = process.memoryUsage()
  const cpu = process.cpuUsage()
  return {
    at: new Date().toISOString(),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    externalBytes: memory.external,
    arrayBuffersBytes: memory.arrayBuffers,
    nodeUserCpuMicros: cpu.user,
    nodeSystemCpuMicros: cpu.system,
    hostFreeMemoryBytes: os.freemem(),
    hostTotalMemoryBytes: os.totalmem(),
    logicalCpuCount: os.cpus().length
  }
}

function buildProcessTreeSnapshotScript (rootPid, knownPids = []) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) throw new TypeError('root PID must be a positive safe integer')
  if (!Array.isArray(knownPids) || knownPids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) throw new TypeError('known process IDs must be positive safe integers')
  const seedPids = [...new Set([rootPid, ...knownPids])].slice(0, MAX_TRACKED_SERVER_DESCENDANTS + 1)
  const pidList = seedPids.join(', ')
  return [
    `$seedPids = @(${pidList})`,
    '$all = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath | ForEach-Object {',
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
    '$selected = @{}',
    '$reachable = @{}',
    'foreach ($seedPid in $seedPids) {',
    '  foreach ($row in @($all | Where-Object { $_.pid -eq $seedPid })) {',
    '    $selected["$($row.pid):$($row.createdAt)"] = $row',
    '    $reachable[[string]$row.pid] = $true',
    '  }',
    '}',
    '$overflow = $false',
    '$changed = $true',
    'while ($changed) {',
    '  $changed = $false',
    '  foreach ($row in $all) {',
    '    $pidKey = [string]$row.pid',
    '    if ($reachable.ContainsKey([string]$row.parentPid) -and -not $reachable.ContainsKey($pidKey)) {',
    `      if ($selected.Count -ge ${MAX_TRACKED_SERVER_DESCENDANTS + 1}) { $overflow = $true; continue }`,
    '      $selected["$($row.pid):$($row.createdAt)"] = $row',
    '      $reachable[$pidKey] = $true',
    '      $changed = $true',
    '    }',
    '  }',
    '}',
    '$rows = @($selected.Values | Sort-Object pid | ForEach-Object {',
    '  $candidate = $_',
    '  $metricsAvailable = $false',
    '  $cpuSeconds = -1.0',
    '  $workingSetBytes = -1L',
    '  $privateBytes = -1L',
    '  if ($candidate.name -match "^(?i:java|javaw)\\.exe$") {',
    '    try {',
    '      $usage = Get-Process -Id $candidate.pid -ErrorAction Stop',
    '      $verified = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($candidate.pid)" -Property ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath -ErrorAction Stop',
    "      $verifiedCreatedAt = $verified.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss.fffffff')",
    '      if ($usage.ProcessName -match "^(?i:java|javaw)$" -and $verifiedCreatedAt -eq $candidate.createdAt -and $verified.ParentProcessId -eq $candidate.parentPid -and $verified.Name -ieq $candidate.name -and $verified.ExecutablePath -ieq $candidate.executablePath) {',
    '        $cpuSeconds = [double]$usage.CPU',
    '        $workingSetBytes = [long]$usage.WorkingSet64',
    '        $privateBytes = [long]$usage.PrivateMemorySize64',
    '        $metricsAvailable = $cpuSeconds -ge 0 -and $workingSetBytes -ge 0 -and $privateBytes -ge 0',
    '      }',
    '    } catch {}',
    '  }',
    '  [pscustomobject]@{ pid = $candidate.pid; parentPid = $candidate.parentPid; createdAt = $candidate.createdAt; name = $candidate.name; executablePath = $candidate.executablePath; metricsAvailable = $metricsAvailable; cpuSeconds = $cpuSeconds; workingSetBytes = $workingSetBytes; privateBytes = $privateBytes }',
    '})',
    '[pscustomobject]@{ rows = @($rows); overflow = $overflow } | ConvertTo-Json -Compress -Depth 4'
  ].join('\n')
}

function parseProcessTreeSnapshot (output) {
  let value
  try {
    value = JSON.parse(String(output).trim())
  } catch {
    return { available: false, reason: 'invalid-process-tree-json', rows: [] }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { available: false, reason: 'invalid-process-tree-shape', rows: [] }
  let rows = value.rows
  if (!Array.isArray(rows)) rows = rows ? [rows] : []
  if (value.overflow === true || rows.length > MAX_TRACKED_SERVER_DESCENDANTS + 1) {
    return { available: false, reason: 'process-tree-limit-exceeded', overflow: true, rows: [] }
  }
  try {
    const sourceRows = rows.filter(row => Number(row?.pid ?? row?.processId) !== 0)
    const normalized = normalizeProcessSnapshot(sourceRows)
    const parsedRows = normalized.map((row, index) => {
      const source = sourceRows[index]
      const metricsAvailable = source.metricsAvailable === true
      if (metricsAvailable && !['cpuSeconds', 'workingSetBytes', 'privateBytes'].every(key => Number.isFinite(Number(source[key])) && Number(source[key]) >= 0)) {
        throw new Error('process-tree metrics contained invalid values')
      }
      return {
        ...row,
        metricsAvailable,
        cpuSeconds: metricsAvailable ? Number(source.cpuSeconds) : null,
        workingSetBytes: metricsAvailable ? Number(source.workingSetBytes) : null,
        privateBytes: metricsAvailable ? Number(source.privateBytes) : null
      }
    })
    return { available: true, rows: parsedRows, overflow: false }
  } catch {
    return { available: false, reason: 'invalid-process-tree-row', rows: [] }
  }
}

function aggregateVerifiedProcessTree (rows, {
  rootPid,
  runnerPid,
  launchedAtMs,
  captureWindowMs = ROOT_IDENTITY_CAPTURE_WINDOW_MS,
  rootIdentity = null,
  descendants = []
} = {}) {
  const unavailable = (reason, rootStatus = 'unavailable') => ({
    available: false,
    scope: rootIdentity ? PROCESS_TREE_SCOPE : 'unverified-spawned-process-tree',
    reason,
    rootIdentityVerified: Boolean(rootIdentity),
    rootCurrentlyMatched: false,
    rootIdentityStatus: rootStatus,
    rootIdentity,
    descendants: [],
    trackedProcessCount: 0,
    expectedProcessCount: 0,
    observedProcessCount: 0,
    missingProcessCount: 0,
    processes: [],
    totalCpuSeconds: 0,
    totalWorkingSetBytes: 0,
    totalPrivateBytes: 0
  })
  if (!Array.isArray(rows) || !Number.isSafeInteger(rootPid) || rootPid <= 0 || !Number.isSafeInteger(runnerPid) || runnerPid <= 0 || !Number.isFinite(launchedAtMs)) {
    return unavailable('invalid-process-tree-input')
  }
  const byPid = new Map(rows.map(row => [row.pid, row]))
  const rootRow = byPid.get(rootPid) || null
  let adoptedRootIdentity = rootIdentity
  let rootCurrentlyMatched = false
  let rootIdentityStatus
  let rootIdentityAssessment = null

  if (!adoptedRootIdentity) {
    if (!rootRow) {
      rootIdentityStatus = 'spawned-root-not-observed'
    } else {
      rootIdentityAssessment = assessRootIdentity(rootRow, {
        expectedPid: rootPid,
        runnerPid,
        launchedAtMs,
        captureWindowMs
      })
      if (rootIdentityAssessment.accepted) {
        adoptedRootIdentity = rootIdentityAssessment.identity
        rootCurrentlyMatched = true
        rootIdentityStatus = 'root-adopted-and-matched'
      } else {
        rootIdentityStatus = 'spawned-root-identity-rejected'
      }
    }
  } else {
    rootCurrentlyMatched = processIdentityMatches(rootRow, adoptedRootIdentity)
    rootIdentityStatus = rootCurrentlyMatched
      ? 'previously-adopted-root-matched'
      : rootRow ? 'root-identity-conflict' : 'previously-adopted-root-not-current'
  }

  if (!adoptedRootIdentity) return unavailable(rootIdentityAssessment?.reason || 'spawned-root-not-verified', rootIdentityStatus)

  const previousDescendants = descendants instanceof Map ? [...descendants.values()] : descendants
  const activeDescendants = new Map()
  const reachable = new Map()
  if (rootCurrentlyMatched) reachable.set(rootPid, adoptedRootIdentity)
  for (const identity of Array.isArray(previousDescendants) ? previousDescendants : []) {
    const current = byPid.get(identity.pid)
    if (!processIdentityMatches(current, identity)) continue
    const key = processIdentityKey(identity)
    activeDescendants.set(key, identity)
    reachable.set(identity.pid, identity)
  }

  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) {
      if (row.pid === rootPid || reachable.has(row.pid)) continue
      const parentIdentity = reachable.get(row.parentPid)
      const parentRow = byPid.get(row.parentPid)
      if (!parentIdentity || !processIdentityMatches(parentRow, parentIdentity)) continue
      const identity = {
        pid: row.pid,
        parentPid: row.parentPid,
        createdAt: row.createdAt,
        name: row.name,
        executablePath: row.executablePath || null
      }
      const key = processIdentityKey(identity)
      activeDescendants.set(key, identity)
      reachable.set(row.pid, identity)
      changed = true
      if (activeDescendants.size > MAX_TRACKED_SERVER_DESCENDANTS) {
        return unavailable('process-tree-limit-exceeded', 'process-tree-limit-exceeded')
      }
    }
  }

  const expectedIdentities = [
    ...(rootCurrentlyMatched ? [adoptedRootIdentity] : []),
    ...activeDescendants.values()
  ]
  const metricRows = rows.filter(row => row.metricsAvailable === true)
  const usage = aggregateJavaProcessUsage(expectedIdentities, metricRows)
  const complete = usage.expectedProcessCount > 0 && usage.observedProcessCount === usage.expectedProcessCount
  return {
    available: complete,
    processUsageAvailable: usage.available,
    scope: PROCESS_TREE_SCOPE,
    reason: complete ? null : usage.expectedProcessCount === 0 ? 'no-current-java-processes-in-verified-tree' : usage.reason,
    rootIdentityVerified: true,
    rootCurrentlyMatched,
    rootIdentityStatus,
    rootIdentityAssessment,
    rootIdentity: adoptedRootIdentity,
    descendants: [...activeDescendants.values()],
    trackedProcessCount: (rootCurrentlyMatched ? 1 : 0) + activeDescendants.size,
    expectedProcessCount: usage.expectedProcessCount,
    observedProcessCount: usage.observedProcessCount,
    missingProcessCount: usage.missingProcesses.length,
    processes: usage.processes.map(({ pid, parentPid, createdAt, processName, cpuSeconds, workingSetBytes, privateBytes }) => ({
      pid,
      parentPid,
      createdAt,
      processName,
      cpuSeconds,
      workingSetBytes,
      privateBytes
    })),
    totalCpuSeconds: usage.totalCpuSeconds,
    totalWorkingSetBytes: usage.totalWorkingSetBytes,
    totalPrivateBytes: usage.totalPrivateBytes
  }
}

async function readServerProcessTreeMetrics (server, timeoutMs = SERVER_METRIC_TIMEOUT_MS) {
  const unavailable = reason => ({
    available: false,
    processUsageAvailable: false,
    scope: PROCESS_TREE_SCOPE,
    reason,
    rootIdentityVerified: Boolean(server?.benchmarkMetricsProcessTree?.rootIdentity),
    rootCurrentlyMatched: false,
    rootIdentityStatus: 'snapshot-unavailable',
    trackedProcessCount: server?.benchmarkMetricsProcessTree?.descendants?.size || 0,
    expectedProcessCount: 0,
    observedProcessCount: 0,
    missingProcessCount: 0,
    processes: [],
    totalCpuSeconds: 0,
    totalWorkingSetBytes: 0,
    totalPrivateBytes: 0
  })
  if (process.platform !== 'win32') return unavailable('windows-process-metrics-unavailable')
  if (!Number.isSafeInteger(server?.pid) || server.pid <= 0) return unavailable('invalid-server-pid')
  if (!server.benchmarkMetricsProcessTree) server.benchmarkMetricsProcessTree = { rootIdentity: null, descendants: new Map() }
  const processTree = server.benchmarkMetricsProcessTree
  const knownPids = [...processTree.descendants.values()].map(identity => identity.pid)
  try {
    const script = buildProcessTreeSnapshotScript(server.pid, knownPids)
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_PROCESS_TREE_OUTPUT_BYTES,
      windowsHide: true
    })
    const snapshot = parseProcessTreeSnapshot(stdout)
    if (!snapshot.available) return unavailable(snapshot.reason)
    const result = aggregateVerifiedProcessTree(snapshot.rows, {
      rootPid: server.pid,
      runnerPid: process.pid,
      launchedAtMs: server.launchedAtMs,
      captureWindowMs: ROOT_IDENTITY_CAPTURE_WINDOW_MS,
      rootIdentity: processTree.rootIdentity,
      descendants: processTree.descendants
    })
    processTree.rootIdentity = result.rootIdentity
    processTree.descendants = new Map(result.descendants.map(identity => [processIdentityKey(identity), identity]))
    processTree.rootIdentityStatus = result.rootIdentityStatus
    const { rootIdentity, rootIdentityAssessment, descendants, ...reportMetrics } = result
    return reportMetrics
  } catch (error) {
    return unavailable(error.code === 'ETIMEDOUT' ? 'server-process-tree-query-timeout' : 'server-process-tree-query-failed')
  }
}

function startServerMetricsMonitor (server, { readMetrics = readServerProcessTreeMetrics, now = Date.now } = {}) {
  let previous = null
  let timer = null
  let inFlight = null
  let stopped = false
  let latestServerLoadPercent = null
  let sampleChain = Promise.resolve()
  let sampleErrorCount = 0
  let lastSampleErrorName = null
  const samples = []
  const readOneSample = async () => {
    const queryStartedAt = new Date(now()).toISOString()
    const metrics = await readMetrics(server)
    const at = new Date(now()).toISOString()
    const current = {
      at,
      ...metrics,
      queryStartedAt,
      queryEndedAt: at,
      intervalStartAt: null,
      intervalEndAt: at,
      cpuPercentOfHost: null
    }
    const currentProcesses = Array.isArray(metrics.processes) ? metrics.processes : []
    const currentCpu = new Map(currentProcesses.map(process => [processIdentityKey(process), process.cpuSeconds]))
    const completeTree = metrics.available && metrics.expectedProcessCount > 0 && metrics.observedProcessCount === metrics.expectedProcessCount
    const previousKeys = previous ? [...previous.processCpu.keys()].sort() : []
    const currentKeys = [...currentCpu.keys()].sort()
    const sameProcessSet = completeTree && previous?.completeTree && previousKeys.length === currentKeys.length &&
      currentKeys.every((key, index) => key === previousKeys[index])
    if (sameProcessSet) {
      const intervalStartAt = previous.at
      const intervalEndAt = at
      const elapsedSeconds = Math.max(0.001, (Date.parse(intervalEndAt) - Date.parse(intervalStartAt)) / 1000)
      const cpuDeltaSeconds = currentKeys.reduce((total, key) => total + currentCpu.get(key) - previous.processCpu.get(key), 0)
      const coreCount = Math.max(1, os.cpus().length)
      const cpuPercent = cpuDeltaSeconds >= 0 ? Math.max(0, Math.min(100, (cpuDeltaSeconds / elapsedSeconds / coreCount) * 100)) : null
      current.intervalStartAt = intervalStartAt
      current.intervalEndAt = intervalEndAt
      current.cpuPercentOfHost = cpuPercent
    }
    latestServerLoadPercent = Number.isFinite(current.cpuPercentOfHost) ? current.cpuPercentOfHost : null
    samples.push(current)
    previous = { at, processCpu: currentCpu, completeTree }
    return current
  }
  const sample = () => {
    const operation = sampleChain.then(readOneSample)
    const tracked = operation.catch(error => {
      sampleErrorCount++
      lastSampleErrorName = String(error?.name || 'Error').slice(0, 80)
      throw error
    })
    sampleChain = tracked.catch(() => {})
    return tracked
  }
  const schedule = () => {
    if (stopped) return
    const delayMs = server.benchmarkMetricsProcessTree?.rootIdentity ? SERVER_METRIC_INTERVAL_MS : 1000
    timer = setTimeout(() => {
      timer = null
      inFlight = sample().catch(() => {}).finally(() => {
        inFlight = null
        schedule()
      })
    }, delayMs)
    timer.unref?.()
  }
  const start = async () => {
    await waitForSpawnEvent(server)
    await sample()
    schedule()
  }
  const stop = async () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
    if (inFlight) await inFlight
    await sampleChain
    return { sampleErrorCount, lastSampleErrorName }
  }
  return { start, sampleNow: sample, stop, samples, get serverLoadPercent () { return latestServerLoadPercent } }
}

function summarizeOverlap (results) {
  const intervals = (Array.isArray(results) ? results : [])
    .filter(result => Number.isFinite(Date.parse(result.startedAt)) && Number.isFinite(Date.parse(result.endedAt)))
    .map(result => ({ id: result.id, start: Date.parse(result.startedAt), end: Date.parse(result.endedAt) }))
    .filter(result => result.end >= result.start)
  const points = []
  for (const interval of intervals) {
    points.push({ at: interval.start, delta: 1 })
    points.push({ at: interval.end, delta: -1 })
  }
  points.sort((first, second) => first.at - second.at || first.delta - second.delta)
  let active = 0
  let maximumConcurrency = 0
  for (const point of points) {
    active += point.delta
    maximumConcurrency = Math.max(maximumConcurrency, active)
  }
  let pairwiseOverlapMs = 0
  for (let first = 0; first < intervals.length; first++) {
    for (let second = first + 1; second < intervals.length; second++) {
      pairwiseOverlapMs += Math.max(0, Math.min(intervals[first].end, intervals[second].end) - Math.max(intervals[first].start, intervals[second].start))
    }
  }
  const wallStartMs = intervals.length ? Math.min(...intervals.map(interval => interval.start)) : null
  const wallEndMs = intervals.length ? Math.max(...intervals.map(interval => interval.end)) : null
  return {
    caseCount: intervals.length,
    maximumConcurrency,
    pairwiseOverlapMs,
    wallDurationMs: wallStartMs === null ? 0 : wallEndMs - wallStartMs,
    wallStartAt: wallStartMs === null ? null : new Date(wallStartMs).toISOString(),
    wallEndAt: wallEndMs === null ? null : new Date(wallEndMs).toISOString()
  }
}

function summarizeServerMetrics (startedAt, endedAt, samples) {
  const modeStart = Date.parse(startedAt)
  const modeEnd = Date.parse(endedAt)
  const validBoundary = Number.isFinite(modeStart) && Number.isFinite(modeEnd) && modeEnd >= modeStart
  const inModeSamples = (Array.isArray(samples) ? samples : []).filter(sample => {
    const sampledAt = Date.parse(sample.at || sample.queryEndedAt)
    return validBoundary && Number.isFinite(sampledAt) && sampledAt >= modeStart && sampledAt <= modeEnd
  })
  const availableSamples = inModeSamples.filter(sample => sample.available)
  const scopes = [...new Set(inModeSamples.map(sample => sample.scope).filter(value => typeof value === 'string'))]
  const cpuSamples = inModeSamples.filter(sample => {
    const intervalStart = Date.parse(sample.intervalStartAt)
    const intervalEnd = Date.parse(sample.intervalEndAt)
    return Number.isFinite(sample.cpuPercentOfHost) && Number.isFinite(intervalStart) && Number.isFinite(intervalEnd) &&
      intervalStart >= modeStart && intervalEnd <= modeEnd && intervalEnd >= intervalStart
  })
  const workingSetValues = availableSamples
    .map(sample => Number(sample.totalWorkingSetBytes ?? sample.workingSetBytes))
    .filter(Number.isFinite)
  const privateValues = availableSamples
    .map(sample => Number(sample.totalPrivateBytes ?? sample.privateBytes))
    .filter(Number.isFinite)
  return {
    serverMetricSampleCount: inModeSamples.length,
    serverMetricAvailableSamples: availableSamples.length,
    serverProcessScopes: scopes,
    serverRootIdentityVerifiedSamples: inModeSamples.filter(sample => sample.rootIdentityVerified === true).length,
    serverRootCurrentlyMatchedSamples: inModeSamples.filter(sample => sample.rootCurrentlyMatched === true).length,
    serverExpectedJavaProcessCountMax: Math.max(0, ...inModeSamples.map(sample => Number(sample.expectedProcessCount) || 0)),
    serverObservedJavaProcessCountMax: Math.max(0, ...inModeSamples.map(sample => Number(sample.observedProcessCount) || 0)),
    serverTrackedProcessCountMax: Math.max(0, ...inModeSamples.map(sample => Number(sample.trackedProcessCount) || 0)),
    serverCpuIntervalSampleCount: cpuSamples.length,
    serverPeakWorkingSetBytes: workingSetValues.length ? Math.max(...workingSetValues) : null,
    serverPeakPrivateBytes: privateValues.length ? Math.max(...privateValues) : null,
    serverPeakCpuPercentOfHost: cpuSamples.length ? Math.max(...cpuSamples.map(sample => sample.cpuPercentOfHost)) : null
  }
}

function summarizeMode (mode, trial, managerResults, startedAt, queuedAt, endedAt, memoryStart, memoryEnd, serverSamples, configuredLimit) {
  const passed = managerResults.filter(result => result.state === 'passed')
  const failed = managerResults.filter(result => result.state !== 'passed')
  const overlap = summarizeOverlap(managerResults)
  const elapsedMs = Math.max(0, Date.parse(endedAt) - Date.parse(startedAt))
  const operationCount = passed.reduce((total, result) => total + (Number(result.result?.operationCount) || 0), 0)
  const admissionCount = managerResults.filter(result => Number.isFinite(Date.parse(result.startedAt))).length
  const resourceGateAdmissionCount = managerResults.reduce((total, result) => total + result.resourceAdmissions.length, 0)
  const effectiveLimits = managerResults.flatMap(result => result.resourceAdmissions.map(admission => admission.effectiveLimit))
  const serverSummary = summarizeServerMetrics(startedAt, endedAt, serverSamples)
  const serverMetricGateReasons = []
  if (serverSummary.serverMetricAvailableSamples < 2) serverMetricGateReasons.push('insufficient-server-memory-samples')
  if (serverSummary.serverCpuIntervalSampleCount < 1) serverMetricGateReasons.push('no-in-mode-server-cpu-interval')
  const serverMetricGate = {
    state: serverMetricGateReasons.length === 0 ? 'passed' : 'partial',
    reasons: serverMetricGateReasons,
    requiredAvailableSamples: 2,
    requiredCpuIntervalSamples: 1
  }
  const caseResultsPassed = failed.length === 0 && passed.length === CASES.length
  return {
    trial,
    mode,
    configuredLimit,
    startedAt,
    queuedAt,
    endedAt,
    elapsedMs,
    runDurationMs: elapsedMs,
    state: caseResultsPassed && serverMetricGate.state === 'passed' ? 'passed' : 'partial',
    passedCases: passed.length,
    failedCases: failed.length,
    operationCount,
    throughputCasesPerSecond: elapsedMs > 0 ? Number((passed.length / (elapsedMs / 1000)).toFixed(4)) : null,
    actualAdmissionCount: admissionCount,
    resourceAdmissionCount: admissionCount,
    resourceGateAdmissionCount,
    resourceWaitCount: managerResults.reduce((total, result) => total + result.resourceWaitCount, 0),
    resourceProviderFailures: managerResults.reduce((total, result) => total + result.resourceProviderFailures, 0),
    effectiveLimits,
    overlap,
    actualOverlap: overlap.maximumConcurrency,
    queueDurationMs: managerResults.reduce((maximum, result) => {
      const waitMs = Number.isFinite(Date.parse(result.startedAt)) ? Math.max(0, Date.parse(result.startedAt) - Date.parse(queuedAt)) : 0
      return Math.max(maximum, waitMs)
    }, 0),
    memoryStart,
    memoryEnd,
    nodeCpuDeltaMs: {
      user: Number.isFinite(memoryStart.nodeUserCpuMicros) && Number.isFinite(memoryEnd.nodeUserCpuMicros)
        ? Math.max(0, (memoryEnd.nodeUserCpuMicros - memoryStart.nodeUserCpuMicros) / 1000)
        : null,
      system: Number.isFinite(memoryStart.nodeSystemCpuMicros) && Number.isFinite(memoryEnd.nodeSystemCpuMicros)
        ? Math.max(0, (memoryEnd.nodeSystemCpuMicros - memoryStart.nodeSystemCpuMicros) / 1000)
        : null
    },
    serverMetricGate,
    ...serverSummary,
    cases: managerResults.map(result => ({
      id: result.id,
      identity: result.identity,
      state: result.state,
      startedAt: result.startedAt,
      endedAt: result.endedAt,
      durationMs: Number.isFinite(Date.parse(result.startedAt)) && Number.isFinite(Date.parse(result.endedAt)) ? Math.max(0, Date.parse(result.endedAt) - Date.parse(result.startedAt)) : null,
      queuedAt,
      queueWaitMs: Number.isFinite(Date.parse(result.startedAt)) ? Math.max(0, Date.parse(result.startedAt) - Date.parse(queuedAt)) : null,
      waitCount: result.resourceWaitCount,
      admissionCount: result.resourceAdmissions.length,
      resourceAdmissions: result.resourceAdmissions,
      result: result.result,
      error: result.error
    }))
  }
}

function summarizePairs (modeResults) {
  const trials = new Map()
  for (const result of Array.isArray(modeResults) ? modeResults : []) {
    if (!trials.has(result.trial)) trials.set(result.trial, {})
    trials.get(result.trial)[result.mode] = result
  }
  return [...trials.entries()].sort(([first], [second]) => first - second).map(([trial, modes]) => {
    const serial = modes.serial || null
    const parallel = modes.parallel || null
    const serialElapsedMs = serial?.elapsedMs ?? null
    const parallelElapsedMs = parallel?.elapsedMs ?? null
    const parallelReachedTarget = parallel?.actualAdmissionCount === CASES.length &&
      parallel?.overlap.caseCount === CASES.length &&
      parallel?.overlap.maximumConcurrency === CASES.length &&
      parallel?.overlap.pairwiseOverlapMs > 0
    const comparable = Boolean(serial && parallel && serial.state === 'passed' && parallel.state === 'passed' && parallelReachedTarget)
    let comparisonReason = 'paired-trial-comparable'
    if (!serial || !parallel) comparisonReason = 'paired-mode-missing'
    else if (parallel.actualAdmissionCount !== CASES.length) comparisonReason = 'parallel-cases-did-not-all-start'
    else if (!parallelReachedTarget) comparisonReason = 'parallel-target-overlap-not-reached'
    else if (serial.state !== 'passed' || parallel.state !== 'passed') comparisonReason = 'one-or-more-modes-did-not-pass'
    return {
      trial,
      state: comparable ? 'passed' : 'partial',
      comparable,
      comparisonReason,
      serialElapsedMs,
      parallelElapsedMs,
      parallelDurationDeltaMs: serialElapsedMs !== null && parallelElapsedMs !== null ? parallelElapsedMs - serialElapsedMs : null,
      parallelImprovementPercent: comparable && serialElapsedMs > 0 && parallelElapsedMs !== null
        ? Number((((serialElapsedMs - parallelElapsedMs) / serialElapsedMs) * 100).toFixed(2))
        : null,
      serialAdmissions: serial?.actualAdmissionCount ?? serial?.resourceAdmissionCount ?? null,
      parallelAdmissions: parallel?.actualAdmissionCount ?? parallel?.resourceAdmissionCount ?? null,
      serialMaxConcurrency: serial?.overlap.maximumConcurrency ?? null,
      parallelMaxConcurrency: parallel?.overlap.maximumConcurrency ?? null,
      serialPairwiseOverlapMs: serial?.overlap.pairwiseOverlapMs ?? null,
      parallelPairwiseOverlapMs: parallel?.overlap.pairwiseOverlapMs ?? null,
      serialEvidencePath: serial?.evidencePath ?? null,
      parallelEvidencePath: parallel?.evidencePath ?? null
    }
  })
}

function sourceFingerprintsMatch (before, after) {
  return before?.available === true && after?.available === true && before.commit === after.commit &&
    before.digest === after.digest && (before.sourceType || null) === (after.sourceType || null)
}

function aggregateRunState ({ trialCount, modeResults, pairedTrials, runError = null, serverCleanup = null, sourceFingerprint = null, sourceFingerprintStable = false } = {}) {
  if (runError) return 'failed'
  if (serverCleanup?.stopped !== true || serverCleanup.processTree?.confirmed !== true || serverCleanup.processTree.trackedDescendantsExited !== true || serverCleanup.processTree.untrackedDescendants !== 0) return 'failed'
  if (!Number.isSafeInteger(trialCount) || trialCount < 1 || !Array.isArray(modeResults) || !Array.isArray(pairedTrials)) return 'failed'
  if (sourceFingerprint?.available !== true || sourceFingerprintStable !== true) return 'partial'
  if (modeResults.length !== trialCount * 2 || modeResults.some(result => result.state !== 'passed')) return 'partial'
  if (modeResults.some(result => result.serverMetricGate?.state !== 'passed')) return 'partial'
  if (pairedTrials.length !== trialCount || pairedTrials.some(trial => trial.comparable !== true || trial.state !== 'passed')) return 'partial'
  return 'passed'
}

async function fingerprintGitWorktree (directory) {
  const unavailable = reason => ({ available: false, reason, commit: null, dirty: null, changedFileCount: null, digest: null })
  try {
    const gitOptions = { cwd: directory, encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
    const [{ stdout: rootOutput }, { stdout: commitOutput }, { stdout: statusOutput }] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--show-toplevel'], { ...gitOptions, maxBuffer: 4096 }),
      execFileAsync('git', ['rev-parse', 'HEAD'], { ...gitOptions, maxBuffer: 1024 }),
      execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], gitOptions)
    ])
    const gitRoot = path.resolve(String(rootOutput).trim())
    const commit = String(commitOutput).trim()
    if (!/^[a-f0-9]{40}$/i.test(commit)) return unavailable('invalid-head-commit')
    const fields = String(statusOutput).split('\0')
    const changes = []
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]
      if (!field) continue
      if (field.length < 4 || field[2] !== ' ') return unavailable('invalid-git-status-record')
      const status = field.slice(0, 2)
      const relativePath = field.slice(3)
      const absolutePath = path.resolve(gitRoot, relativePath)
      if (!isPathWithin(gitRoot, absolutePath)) return unavailable('git-status-path-escaped-worktree')
      let renamedFrom = null
      if (status.includes('R') || status.includes('C')) renamedFrom = fields[++index] || null
      let contentDigest = null
      let contentType = 'missing'
      try {
        const stat = await fs.lstat(absolutePath)
        if (stat.isSymbolicLink()) {
          contentType = 'symlink'
          contentDigest = crypto.createHash('sha256').update(await fs.readlink(absolutePath)).digest('hex')
        } else if (stat.isFile()) {
          contentType = 'file'
          contentDigest = crypto.createHash('sha256').update(await fs.readFile(absolutePath)).digest('hex')
        } else if (stat.isDirectory()) {
          contentType = 'directory'
          contentDigest = 'directory'
        } else {
          contentType = 'special'
        }
      } catch (error) {
        if (error.code !== 'ENOENT') return unavailable('changed-file-read-failed')
      }
      changes.push({ status, path: relativePath, renamedFrom, contentType, contentDigest })
    }
    changes.sort((first, second) => first.path < second.path ? -1 : first.path > second.path ? 1 : 0)
    const digest = crypto.createHash('sha256').update(JSON.stringify(changes)).digest('hex')
    return { available: true, commit, dirty: changes.length > 0, changedFileCount: changes.length, digest }
  } catch (error) {
    return unavailable(error.code === 'ETIMEDOUT' ? 'git-provenance-query-timeout' : 'git-provenance-query-failed')
  }
}

async function hashDirectoryTree (directory, { excludeDirectoryNames = [] } = {}) {
  const hash = crypto.createHash('sha256')
  const excludedDirectories = new Set(excludeDirectoryNames)
  let fileCount = 0
  let totalBytes = 0
  const visit = async (current, relativeDirectory) => {
    const names = await fs.readdir(current)
    names.sort((first, second) => first < second ? -1 : first > second ? 1 : 0)
    for (const name of names) {
      if (name === '.git' || name === '.svn') continue
      const fullPath = path.join(current, name)
      const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name
      const before = await fs.lstat(fullPath)
      if (before.isDirectory() && excludedDirectories.has(name)) continue
      if (before.isSymbolicLink()) {
        hash.update(`link\0${relativePath}\0${await fs.readlink(fullPath)}\0`)
      } else if (before.isDirectory()) {
        hash.update(`directory\0${relativePath}\0`)
        await visit(fullPath, relativePath)
      } else if (before.isFile()) {
        hash.update(`file\0${relativePath}\0${before.size}\0`)
        for await (const chunk of createReadStream(fullPath, { flags: 'r' })) hash.update(chunk)
        const after = await fs.lstat(fullPath)
        if (!after.isFile() || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          throw new Error('installed dependency changed while fingerprinting')
        }
        fileCount++
        totalBytes += after.size
      } else {
        throw new Error('installed dependency contains a special filesystem entry')
      }
    }
  }
  await visit(directory, '')
  return { digest: hash.digest('hex'), fileCount, totalBytes }
}

async function hashFileSha256 (filePath) {
  const before = await fs.lstat(filePath)
  if (before.isSymbolicLink() || !before.isFile()) throw new Error('expected a regular file')
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(filePath, { flags: 'r' })) hash.update(chunk)
  const after = await fs.lstat(filePath)
  if (!after.isFile() || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    throw new Error('file changed while fingerprinting')
  }
  return hash.digest('hex')
}

async function resolveInstalledPackage (rootRequire, name, allowedRoot = null) {
  let resolvedEntry = rootRequire.resolve(name)
  const canonicalRoot = allowedRoot ? await fs.realpath(allowedRoot) : null
  if (canonicalRoot) {
    resolvedEntry = await fs.realpath(resolvedEntry)
    if (!isPathWithin(canonicalRoot, resolvedEntry)) throw new Error('installed dependency path escaped portable bundle')
  }
  let packageDirectory = path.dirname(resolvedEntry)
  let packageManifest = null
  for (let depth = 0; depth < 12; depth++) {
    try {
      if (canonicalRoot) {
        packageDirectory = await fs.realpath(packageDirectory)
        if (!isPathWithin(canonicalRoot, packageDirectory)) throw new Error('installed dependency path escaped portable bundle')
        const manifestPath = path.join(packageDirectory, 'package.json')
        const manifestStat = await fs.lstat(manifestPath)
        if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || !isPathWithin(canonicalRoot, await fs.realpath(manifestPath))) {
          throw new Error('installed dependency manifest escaped portable bundle')
        }
      }
      const candidate = JSON.parse(await fs.readFile(path.join(packageDirectory, 'package.json'), 'utf8'))
      if (candidate.name === name) {
        packageManifest = candidate
        break
      }
    } catch (error) {
      if (error.message?.includes('escaped portable bundle')) throw error
      if (error.message?.includes('manifest escaped portable bundle')) throw error
    }
    const parent = path.dirname(packageDirectory)
    if (parent === packageDirectory) break
    packageDirectory = parent
  }
  if (!packageManifest) throw new Error('installed dependency root not found')
  if (allowedRoot) {
    packageDirectory = await fs.realpath(packageDirectory)
    resolvedEntry = await fs.realpath(resolvedEntry)
    if (!isPathWithin(canonicalRoot, packageDirectory) || !isPathWithin(canonicalRoot, resolvedEntry)) {
      throw new Error('installed dependency path escaped portable bundle')
    }
  }
  return { resolvedEntry, packageDirectory, packageManifest }
}

async function fingerprintPortableBundle (root, bundleRoot = path.dirname(root)) {
  const projectRoot = await fs.realpath(root)
  const canonicalBundleRoot = await fs.realpath(bundleRoot)
  if (!isPathWithin(canonicalBundleRoot, projectRoot)) throw new Error('portable project escaped bundle root')
  const manifestPath = path.join(canonicalBundleRoot, 'bundle-manifest.json')
  await hashFileSha256(manifestPath)
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  const application = manifest.application
  if (manifest.format !== 1 || application?.name !== 'mineflayer' || !/^[a-f0-9]{40}$/i.test(application.sourceCommit) || typeof application.sourceDirty !== 'boolean') {
    throw new Error('invalid portable bundle application provenance')
  }
  const packageJsonPath = path.join(projectRoot, 'package.json')
  const lockPath = path.join(projectRoot, 'package-lock.json')
  const packageJsonDigest = await hashFileSha256(packageJsonPath)
  const lockDigest = await hashFileSha256(lockPath)
  const packageJsonBytes = await fs.readFile(packageJsonPath)
  if (packageJsonDigest !== application.projectPackageJsonSha256 || lockDigest !== manifest.lockSha256) {
    throw new Error('portable package manifest or lockfile changed')
  }
  const packageManifest = JSON.parse(packageJsonBytes.toString('utf8'))
  if (packageManifest.version !== application.version || !Array.isArray(manifest.packages)) {
    throw new Error('portable bundle version or dependency inventory is invalid')
  }
  const packageEntries = new Map(manifest.packages.map(entry => [entry.name, entry]))
  if (packageEntries.size !== manifest.packages.length) throw new Error('portable dependency inventory contains duplicate names')
  const projectTree = await hashDirectoryTree(projectRoot, { excludeDirectoryNames: ['node_modules'] })
  const rootRequire = createRequire(packageJsonPath)
  const dependencies = { ...(packageManifest.dependencies || {}), ...(packageManifest.optionalDependencies || {}) }
  const localDependencies = []
  for (const [name, spec] of Object.entries(dependencies)) {
    if (typeof spec !== 'string' || !/^(?:file|link):/.test(spec)) continue
    const sourceSpecifier = spec.replace(/^(?:file|link):/, '')
    const sourcePath = path.resolve(projectRoot, sourceSpecifier)
    let sourceCommit
    let sourceDirty
    let sourceDigest
    let sourcePathLabel
    if (path.extname(sourcePath).toLowerCase() === '.tgz') {
      const entry = packageEntries.get(name)
      const packagesRoot = path.join(canonicalBundleRoot, 'packages')
      const packagesRootStat = await fs.lstat(packagesRoot)
      const canonicalPackagesRoot = await fs.realpath(packagesRoot)
      if (!entry || typeof entry.file !== 'string' || path.basename(entry.file) !== entry.file ||
        packagesRootStat.isSymbolicLink() || !packagesRootStat.isDirectory() || !isPathWithin(canonicalBundleRoot, canonicalPackagesRoot) ||
        !isPathWithin(canonicalPackagesRoot, sourcePath) || path.resolve(canonicalPackagesRoot, entry.file) !== sourcePath ||
        !/^[a-f0-9]{64}$/i.test(entry.sha256) || !/^[a-f0-9]{40}$/i.test(entry.sourceCommit) ||
        typeof entry.sourceDirty !== 'boolean') {
        throw new Error(`portable dependency provenance is invalid: ${name}`)
      }
      sourceDigest = await hashFileSha256(sourcePath)
      if (sourceDigest !== entry.sha256) throw new Error(`portable dependency tarball changed: ${name}`)
      sourceCommit = entry.sourceCommit
      sourceDirty = entry.sourceDirty
      sourcePathLabel = path.relative(canonicalBundleRoot, sourcePath).replace(/\\/g, '/')
    } else {
      if (!isPathWithin(projectRoot, sourcePath)) throw new Error(`portable dependency source escaped project: ${name}`)
      const sourceStat = await fs.lstat(sourcePath)
      const canonicalSourcePath = await fs.realpath(sourcePath)
      if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory() || !isPathWithin(projectRoot, canonicalSourcePath)) {
        throw new Error(`portable dependency source is not a directory: ${name}`)
      }
      const sourceTree = await hashDirectoryTree(canonicalSourcePath)
      sourceDigest = sourceTree.digest
      sourceCommit = application.sourceCommit
      sourceDirty = application.sourceDirty
      sourcePathLabel = path.relative(projectRoot, canonicalSourcePath).replace(/\\/g, '/')
    }
    const installed = await resolveInstalledPackage(rootRequire, name, projectRoot)
    const installedPackage = await hashDirectoryTree(installed.packageDirectory)
    if (installed.packageManifest.version !== packageEntries.get(name)?.version && packageEntries.has(name)) {
      throw new Error(`installed dependency version does not match the portable manifest: ${name}`)
    }
    localDependencies.push({
      name,
      spec,
      sourcePath: sourcePathLabel,
      sourceCommit,
      sourceDirty,
      sourceChangedFileCount: null,
      sourceDigest,
      installedEntry: path.relative(projectRoot, installed.resolvedEntry).replace(/\\/g, '/'),
      installedPackagePath: path.relative(projectRoot, installed.packageDirectory).replace(/\\/g, '/'),
      installedPackageDigest: installedPackage.digest,
      installedFileCount: installedPackage.fileCount,
      installedBytes: installedPackage.totalBytes
    })
  }
  localDependencies.sort((first, second) => first.name < second.name ? -1 : first.name > second.name ? 1 : 0)
  const digest = crypto.createHash('sha256').update(JSON.stringify({ projectTreeDigest: projectTree.digest, localDependencies })).digest('hex')
  return {
    available: true,
    sourceType: 'portable-bundle',
    commit: application.sourceCommit,
    dirty: application.sourceDirty,
    changedFileCount: null,
    projectTreeDigest: projectTree.digest,
    digest,
    localDependencies
  }
}

async function currentGitSourceFingerprint () {
  const unavailable = reason => ({ available: false, reason, sourceType: null, commit: null, dirty: null, changedFileCount: null, digest: null, localDependencies: [] })
  try {
    const root = path.resolve(__dirname, '..', '..', '..')
    const worktree = await fingerprintGitWorktree(root)
    if (!worktree.available) {
      try {
        await fs.lstat(path.join(root, '.git'))
        return unavailable(worktree.reason)
      } catch (error) {
        if (error.code !== 'ENOENT') return unavailable(worktree.reason)
      }
      try {
        return await fingerprintPortableBundle(root)
      } catch {
        return unavailable('portable-bundle-fingerprint-failed')
      }
    }
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
    const localDependencies = []
    const dependencies = { ...(manifest.dependencies || {}), ...(manifest.optionalDependencies || {}) }
    const rootRequire = createRequire(path.join(root, 'package.json'))
    for (const [name, spec] of Object.entries(dependencies)) {
      if (typeof spec !== 'string' || !/^(?:file|link):/.test(spec)) continue
      const sourceSpecifier = spec.replace(/^(?:file|link):/, '')
      const sourceDirectory = path.resolve(root, sourceSpecifier)
      const sourceStat = await fs.lstat(sourceDirectory)
      if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) return unavailable('local-dependency-source-is-not-a-directory')
      const sourceRealPath = await fs.realpath(sourceDirectory)
      const sourceWorktree = await fingerprintGitWorktree(sourceRealPath)
      if (!sourceWorktree.available) return unavailable(`local-dependency-git-fingerprint-failed:${name}`)
      let installed
      try {
        installed = await resolveInstalledPackage(rootRequire, name)
      } catch {
        return unavailable(`installed-dependency-root-not-found:${name}`)
      }
      const installedPackage = await hashDirectoryTree(installed.packageDirectory)
      localDependencies.push({
        name,
        spec,
        sourcePath: path.relative(root, sourceRealPath).replace(/\\/g, '/'),
        sourceCommit: sourceWorktree.commit,
        sourceDirty: sourceWorktree.dirty,
        sourceChangedFileCount: sourceWorktree.changedFileCount,
        sourceDigest: sourceWorktree.digest,
        installedEntry: path.relative(root, installed.resolvedEntry).replace(/\\/g, '/'),
        installedPackagePath: path.relative(root, installed.packageDirectory).replace(/\\/g, '/'),
        installedPackageDigest: installedPackage.digest,
        installedFileCount: installedPackage.fileCount,
        installedBytes: installedPackage.totalBytes
      })
    }
    localDependencies.sort((first, second) => first.name < second.name ? -1 : first.name > second.name ? 1 : 0)
    const digest = crypto.createHash('sha256').update(JSON.stringify({ worktreeDigest: worktree.digest, localDependencies })).digest('hex')
    return {
      available: true,
      sourceType: 'git-worktree',
      commit: worktree.commit,
      dirty: worktree.dirty,
      changedFileCount: worktree.changedFileCount,
      worktreeDigest: worktree.digest,
      digest,
      localDependencies
    }
  } catch (error) {
    return unavailable(error.code === 'ETIMEDOUT' ? 'git-provenance-query-timeout' : 'git-provenance-query-failed')
  }
}

async function runMode ({ mode, trial, server, outputDirectory, serverMetrics }) {
  const configuredLimit = mode === 'serial' ? 1 : 3
  if (!['serial', 'parallel'].includes(mode)) throw new TypeError('mode must be serial or parallel')
  const modeStartedAt = new Date().toISOString()
  const firstServerSampleIndex = serverMetrics.samples.length
  const memoryStart = getMemorySnapshot()
  const cases = CASES.map(spec => ({ ...spec, timeoutMs: CASE_TIMEOUT_MS }))
  const provider = createLocalResourceLimitProvider({
    outputDir: outputDirectory,
    policy: { maxHeadless: configuredLimit, maxRendered: 1 },
    serverLoadProvider: () => serverMetrics.serverLoadPercent
  })
  const manager = new AgentHarnessManager({
    cases,
    outputDir: outputDirectory,
    limits: { headless: configuredLimit, rendered: 1 },
    timeoutMs: CASE_TIMEOUT_MS,
    maxCaptureEntries: MAX_CASE_EVENTS,
    resourceLimitProvider: provider,
    resourceCheckIntervalMs: 1000,
    runner: (spec, context) => runWorkloadCase(spec, context, server, trial)
  })
  let results = []
  let timeout
  let timedOut = false
  let queuedAt = null
  try {
    await serverMetrics.sampleNow()
    queuedAt = new Date().toISOString()
    manager.startAll()
    const timeoutPromise = new Promise(resolve => {
      timeout = setTimeout(() => {
        timedOut = true
        resolve(null)
      }, MODE_TIMEOUT_MS)
    })
    const idle = await Promise.race([manager.waitForIdle(), timeoutPromise])
    if (timedOut) {
      await manager.cleanup()
      throw new Error(`mode ${mode} exceeded ${MODE_TIMEOUT_MS} ms`)
    }
    results = idle
    await serverMetrics.sampleNow()
    const summary = summarizeMode(mode, trial, results, modeStartedAt, queuedAt, new Date().toISOString(), memoryStart, getMemorySnapshot(), serverMetrics.samples.slice(firstServerSampleIndex), configuredLimit)
    summary.evidencePath = outputDirectory
    return summary
  } finally {
    clearTimeout(timeout)
    if (!manager.closed) results = await manager.cleanup().catch(() => manager.getResults())
  }
}

async function warmupServer (server) {
  const spec = { id: 'warmup', identity: 'BenchWarmup', class: 'headless', laneX: 0.5, workload: 'warmup' }
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: server.port, username: spec.identity, version: '26.4.1', auth: 'offline', viewDistance: 'tiny' })
  let lastError = null
  const onError = error => { lastError = error }
  bot.on('error', onError)
  try {
    await waitForEvent(bot, 'spawn', { timeoutMs: 30000 })
    server.sendCommand(`tp ${spec.identity} 0.5 -60 0.5`)
    await waitUntil(() => positionOf(bot) && Math.abs(positionOf(bot).x - 0.5) <= 1, { timeoutMs: 8000 })
    await waitForLoadedFloorBlock(bot)
    if (lastError) throw lastError
  } finally {
    bot.removeListener('error', onError)
    await quitBot(bot)
  }
}

async function writeJson (target, value) {
  const tempPath = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  await fs.rename(tempPath, target)
}

async function main (argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(`${helpText()}\n`)
    return { help: true }
  }
  if (process.platform !== 'win32') throw new Error('this benchmark is currently supported only on Windows')
  const jar = await hashServerJar()
  await ensureDirectory(RUNTIME_ROOT, { createMissing: true })
  await ensureDirectory(RUNS_ROOT, { createMissing: true })
  const runId = createRunId()
  const runDirectory = await fs.mkdtemp(path.join(RUNS_ROOT, `${runId}-`))
  await inspectDirectory(runDirectory, TASK_ROOT)
  const evidenceDirectory = path.join(runDirectory, 'evidence')
  const worldDirectory = path.join(runDirectory, 'world')
  const javaTempDirectory = path.join(runDirectory, 'java-temp')
  let port
  try {
    await ensureDirectory(evidenceDirectory, { createMissing: true })
    await ensureDirectory(worldDirectory, { createMissing: true })
    await ensureDirectory(javaTempDirectory, { createMissing: true })
    await fs.writeFile(path.join(worldDirectory, 'eula.txt'), 'eula=true\n', { encoding: 'utf8', flag: 'wx' })
    await fs.writeFile(path.join(worldDirectory, 'server.properties'), serverProperties(await reserveLoopbackPort()), { encoding: 'utf8', flag: 'wx' })
    const portMatch = /(?:^|\n)server-port=(\d+)(?:\n|$)/.exec(await fs.readFile(path.join(worldDirectory, 'server.properties'), 'utf8'))
    if (!portMatch) throw new Error('could not read the reserved benchmark server port')
    port = Number(portMatch[1])
  } catch (error) {
    await removeOwnedDirectory(runDirectory, RUNS_ROOT, `${runId}-`).catch(cleanupError => {
      error.message = `${error.message}; setup cleanup failed: ${String(cleanupError.message || cleanupError).slice(0, 200)}`
    })
    throw error
  }

  const startNodeMemory = getMemorySnapshot()
  let server = null
  let serverCleanup = { stopped: false, reason: 'not-started' }
  let serverMetrics = null
  let serverMetricsStop = null
  let state = 'failed'
  const modeResults = []
  let runError = null
  let sourceFingerprintAtStart = null
  try {
    sourceFingerprintAtStart = await currentGitSourceFingerprint()
    if (!sourceFingerprintAtStart.available) {
      const error = new Error(`source fingerprint unavailable before benchmark: ${sourceFingerprintAtStart.reason}`)
      error.name = 'SourceProvenanceError'
      throw error
    }
    server = launchServer(port, worldDirectory, javaTempDirectory)
    serverMetrics = startServerMetricsMonitor(server)
    const metricsStarted = serverMetrics.start()
    await startServer(server)
    await metricsStarted
    server.sendCommand('difficulty peaceful')
    server.sendCommand('gamerule doDaylightCycle false')
    server.sendCommand('time set noon')
    await warmupServer(server)
    await sleep(1000)

    for (let trial = 1; trial <= options.trials; trial++) {
      const modes = trial % 2 === 1 ? ['serial', 'parallel'] : ['parallel', 'serial']
      for (const mode of modes) {
        const outputDirectory = path.join(evidenceDirectory, `trial-${trial}-${mode}`)
        await ensureDirectory(outputDirectory, { createMissing: true })
        modeResults.push(await runMode({ mode, trial, server, outputDirectory, serverMetrics }))
        await sleep(1000)
      }
    }
  } catch (error) {
    runError ||= { name: error.name || 'Error', message: String(error.message || error).slice(0, 500) }
  } finally {
    if (serverMetrics) {
      try {
        serverMetricsStop = await serverMetrics.stop()
        if (serverMetricsStop.sampleErrorCount > 0) {
          runError ||= { name: 'ServerMetricsError', message: `server metric monitor recorded ${serverMetricsStop.sampleErrorCount} failed sample(s)` }
        }
      } catch (error) {
        serverMetricsStop = { sampleErrorCount: 1, lastSampleErrorName: String(error?.name || 'Error').slice(0, 80) }
        runError ||= { name: 'ServerMetricsError', message: 'server metric monitor did not stop cleanly' }
      }
    }
    try {
      serverCleanup = await stopServer(server)
    } catch (error) {
      serverCleanup = { stopped: false, pid: server?.pid ?? null, error: String(error.message || error).slice(0, 300) }
      runError ||= { name: 'ServerCleanupError', message: serverCleanup.error }
    }
    if (serverCleanup.stopped) {
      try {
        await removeOwnedDirectory(worldDirectory, runDirectory, 'world')
        await removeOwnedDirectory(javaTempDirectory, runDirectory, 'java-temp')
      } catch (error) {
        runError ||= { name: 'RuntimeCleanupError', message: String(error.message || error).slice(0, 300) }
        state = 'partial'
      }
    }
    const pairedTrials = summarizePairs(modeResults)
    const sourceFingerprint = await currentGitSourceFingerprint()
    if (!sourceFingerprint.available) {
      runError ||= { name: 'SourceProvenanceError', message: `source fingerprint unavailable: ${sourceFingerprint.reason}` }
    }
    const sourceFingerprintStable = sourceFingerprintsMatch(sourceFingerprintAtStart, sourceFingerprint)
    state = aggregateRunState({
      trialCount: options.trials,
      modeResults,
      pairedTrials,
      runError,
      serverCleanup,
      sourceFingerprint,
      sourceFingerprintStable
    })
    const report = {
      schemaVersion: 1,
      runId,
      state,
      commit: sourceFingerprint.commit,
      sourceFingerprintAtStart,
      sourceFingerprint,
      sourceFingerprintStable,
      version: '26.4.1',
      protocolVersion: 779,
      authMode: 'offline',
      serverJar: { path: SERVER_JAR, sizeBytes: jar.sizeBytes, sha1: jar.sha1 },
      nodeVersion: process.version,
      javaServerPid: server?.pid ?? null,
      serverPort: port,
      trialCount: options.trials,
      modeOrder: modeResults.map(result => ({ trial: result.trial, mode: result.mode })),
      modes: modeResults,
      pairedTrials,
      serverMetrics: serverMetrics ? serverMetrics.samples : [],
      serverMetricsStop,
      serverCleanup,
      runError,
      nodeMemoryAtStart: startNodeMemory,
      nodeMemoryAtEnd: getMemorySnapshot(),
      startedAt: server?.launchedAt || new Date().toISOString(),
      endedAt: new Date().toISOString(),
      evidenceDirectory,
      runtimeCleanup: {
        worldRemoved: serverCleanup.stopped && !(await exists(worldDirectory)),
        javaTempRemoved: serverCleanup.stopped && !(await exists(javaTempDirectory))
      }
    }
    await writeJson(path.join(evidenceDirectory, 'benchmark.json'), report)
    process.stdout.write(`${JSON.stringify({ runId, state, evidenceDirectory, reportPath: path.join(evidenceDirectory, 'benchmark.json'), serverCleanup, runError }, null, 2)}\n`)
    if (state !== 'passed') process.exitCode = 1
  }
  return { runId, state, modeResults, runError }
}

async function exists (target) {
  try {
    await fs.lstat(target)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`${error.name || 'Error'}: ${String(error.message || error).slice(0, 500)}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  aggregateVerifiedProcessTree,
  CASES,
  buildProcessTreeSnapshotScript,
  EXPECTED_SERVER_JAR_SHA1,
  createRunId,
  currentGitSourceFingerprint,
  fingerprintPortableBundle,
  getMemorySnapshot,
  helpText,
  main,
  parseArgs,
  parseProcessTreeSnapshot,
  readServerProcessTreeMetrics,
  resolveBenchmarkPaths,
  runInventoryWorkload,
  serverProperties,
  startServerMetricsMonitor,
  stopServer,
  summarizeMode,
  summarizeOverlap,
  summarizePairs,
  summarizeServerMetrics,
  sourceFingerprintsMatch,
  aggregateRunState,
  waitForLoadedFloorBlock,
  waitForCraftOutcome,
  waitForSpawnEvent,
  waitForExit
}
