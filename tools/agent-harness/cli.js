'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { AgentHarnessManager, createLocalResourceLimitProvider } = require('./manager')

const RESOURCE_AWARE_KEYS = new Set(['enabled', 'checkIntervalMs', 'maxHeadless', 'maxRendered'])

function parseArgs (args) {
  const options = { configPath: null, caseId: null, failed: false, help: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--config') {
      options.configPath = args[++index]
    } else if (arg === '--case') {
      options.caseId = args[++index]
    } else if (arg === '--failed') {
      options.failed = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (!options.help && !options.configPath) throw new Error('--config <file> is required')
  if (options.caseId && options.failed) throw new Error('--case and --failed cannot be used together')
  if (options.caseId === '') throw new Error('--case requires an id')
  return options
}

async function readJson (filePath, optional = false) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null
    throw error
  }
}

function resolveRunner (runnerPath, configDir) {
  if (typeof runnerPath !== 'string' || runnerPath.length === 0) throw new TypeError('runner must name a JavaScript module')
  const resolvedPath = path.isAbsolute(runnerPath) ? runnerPath : path.resolve(configDir, runnerPath)
  let runnerModule
  try {
    runnerModule = require(resolvedPath)
  } catch {
    throw new Error('Could not load configured runner module')
  }
  const runner = typeof runnerModule === 'function'
    ? runnerModule
    : runnerModule.runCase || runnerModule.default
  if (typeof runner !== 'function') throw new TypeError('configured runner must export a function')
  return runner
}

function boundedPositiveInteger (value, name, fallback, maximum) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${name} must be a positive integer no greater than ${maximum}`)
  }
  return value
}

function resolveResourceAware (value, outputDir) {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('resourceAware must be a JSON object')
  for (const key of Object.keys(value)) {
    if (!RESOURCE_AWARE_KEYS.has(key)) throw new TypeError('resourceAware contains unsupported options')
  }
  if (typeof value.enabled !== 'boolean') throw new TypeError('resourceAware.enabled must be a boolean')
  const checkIntervalMs = boundedPositiveInteger(value.checkIntervalMs, 'resourceAware.checkIntervalMs', 5000, 60000)
  const maxHeadless = boundedPositiveInteger(value.maxHeadless, 'resourceAware.maxHeadless', 4, 32)
  const maxRendered = boundedPositiveInteger(value.maxRendered, 'resourceAware.maxRendered', 2, 8)
  if (!value.enabled) return null
  return {
    checkIntervalMs,
    resourceLimitProvider: createLocalResourceLimitProvider({ outputDir, policy: { maxHeadless, maxRendered } })
  }
}

function writeAtomic (filePath, contents) {
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
  return fs.writeFile(tempPath, contents, { encoding: 'utf8', flag: 'wx' })
    .then(() => fs.rename(tempPath, filePath))
    .catch(async error => {
      await fs.rm(tempPath, { force: true }).catch(() => {})
      throw error
    })
}

async function runCli (args = process.argv.slice(2)) {
  const options = parseArgs(args)
  if (options.help) {
    process.stdout.write('Usage: node tools/agent-harness/cli.js --config <file> [--case <id> | --failed]\n')
    return 0
  }

  const configPath = path.resolve(options.configPath)
  const configDir = path.dirname(configPath)
  let config
  try {
    config = await readJson(configPath)
  } catch {
    throw new Error('Could not read or parse the configured JSON file')
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('config must be a JSON object')

  const outputDir = path.resolve(configDir, config.outputDir || 'agent-harness-output')
  const resultsFile = config.resultsFile
    ? path.resolve(configDir, config.resultsFile)
    : path.join(outputDir, 'results.json')
  const resourceAware = resolveResourceAware(config.resourceAware, outputDir)
  const previous = await readJson(resultsFile, true)
  const previousResults = Array.isArray(previous && previous.results) ? previous.results : []
  const initialAttempts = {}
  for (const result of previousResults) {
    if (Number.isSafeInteger(result.attempt) && result.attempt > 0) initialAttempts[result.id] = result.attempt
  }
  const manager = new AgentHarnessManager({
    cases: config.cases,
    runner: resolveRunner(config.runner, configDir),
    outputDir,
    limits: config.limits,
    timeoutMs: config.timeoutMs,
    secretKeys: config.secretKeys,
    maxCaptureEntries: config.maxCaptureEntries,
    initialAttempts,
    resourceLimitProvider: resourceAware?.resourceLimitProvider,
    resourceCheckIntervalMs: resourceAware?.checkIntervalMs
  })

  const configuredIds = new Set(config.cases.map(spec => spec.id))
  let selectedIds
  if (options.caseId) {
    if (!configuredIds.has(options.caseId)) throw new Error(`Unknown configured case id: ${options.caseId}`)
    selectedIds = [options.caseId]
  } else if (options.failed) {
    selectedIds = previousResults
      .filter(result => ['failed', 'timed_out'].includes(result.state) && configuredIds.has(result.id))
      .map(result => result.id)
  } else {
    selectedIds = config.cases.map(spec => spec.id)
  }

  const runStartedAt = new Date().toISOString()
  let interruptedWith = null
  const onInterrupt = (signal) => {
    if (interruptedWith !== null) return
    interruptedWith = signal
    manager.cleanup().catch(() => {})
  }
  const onSigint = () => onInterrupt('SIGINT')
  const onSigterm = () => onInterrupt('SIGTERM')
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  try {
    for (const id of selectedIds) manager.startCase(id)
    await manager.waitForIdle()
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
  }
  const currentResults = selectedIds.map(id => manager.getResult(id))

  const mergedResults = new Map()
  if (options.caseId || options.failed) {
    for (const result of previousResults) {
      if (configuredIds.has(result.id)) mergedResults.set(result.id, result)
    }
  }
  for (const result of currentResults) mergedResults.set(result.id, result)
  const resultOrder = config.cases.map(spec => mergedResults.get(spec.id)).filter(Boolean)
  const batch = {
    schemaVersion: 1,
    runId: crypto.randomUUID(),
    startedAt: runStartedAt,
    endedAt: new Date().toISOString(),
    results: resultOrder
  }

  await fs.mkdir(path.dirname(resultsFile), { recursive: true })
  await writeAtomic(resultsFile, `${JSON.stringify(batch, null, 2)}\n`)
  const summary = {
    resultsFile,
    selected: selectedIds,
    results: currentResults.map(result => ({
      id: result.id,
      identity: result.identity,
      state: result.state,
      attempt: result.attempt,
      outputDir: result.outputDir,
      resourceAdmissionCount: result.resourceAdmissions.length,
      resourceWaitCount: result.resourceWaitCount,
      resourceProviderFailures: result.resourceProviderFailures,
      resourceStatus: result.resourceStatus,
      error: result.error
    }))
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  if (interruptedWith === 'SIGINT') return 130
  if (interruptedWith === 'SIGTERM') return 143
  return currentResults.some(result => ['failed', 'timed_out', 'cancelled'].includes(result.state)) ? 1 : 0
}

if (require.main === module) {
  runCli().then((exitCode) => {
    process.exitCode = exitCode
  }).catch((error) => {
    process.stderr.write(`agent-harness: ${error.message}\n`)
    process.exitCode = 2
  })
}

module.exports = { parseArgs, resolveResourceAware, runCli }
