'use strict'

const crypto = require('node:crypto')
const path = require('node:path')
const liveVanilla = require('./examples/live-vanilla-26.4.1')

const TASK_ROOT = liveVanilla.TASK_ROOT
const SERVER_DIRECTORY = liveVanilla.SERVER_DIRECTORY
const RUNTIME_ROOT = path.join(TASK_ROOT, 'agent-harness-runtime', 'rendered-vanilla-26.4.1')
const EXTRA_PROPERTY_KEYS = new Set([
  'resource-pack',
  'resource-pack-sha1',
  'resource-pack-prompt',
  'require-resource-pack',
  'resource-pack-id'
])

function createRunId () {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
  const runId = `rendered-${stamp}-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) throw new Error('could not create a safe rendered server run id')
  return runId
}

function isLoopbackResourcePackUrl (value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) &&
    parsed.username === '' && parsed.password === ''
}

function validateExtraProperties (extraProperties = {}) {
  if (!extraProperties || typeof extraProperties !== 'object' || Array.isArray(extraProperties)) {
    throw new TypeError('extraProperties must be a plain object')
  }
  const entries = Object.entries(extraProperties)
  const output = new Map()
  for (const [key, value] of entries) {
    if (!EXTRA_PROPERTY_KEYS.has(key)) throw new Error(`server property is not allowed for a rendered fixture: ${key}`)
    if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') {
      throw new TypeError(`server property ${key} must be a string, boolean, or number`)
    }
    const text = String(value)
    if (text.length > 2048 || /[\r\n\0]/.test(text)) throw new Error(`server property ${key} contains an invalid or oversized value`)
    output.set(key, text)
  }

  const packUrl = output.get('resource-pack')
  const packHash = output.get('resource-pack-sha1')
  if (packUrl !== undefined && !isLoopbackResourcePackUrl(packUrl)) {
    throw new Error('resource-pack must use HTTP and point only to localhost, 127.0.0.1, or ::1')
  }
  if (packUrl !== undefined && !/^[a-f0-9]{40}$/i.test(packHash || '')) {
    throw new Error('resource-pack-sha1 must be provided as a 40-character SHA-1 with resource-pack')
  }
  if (packUrl === undefined && packHash !== undefined) throw new Error('resource-pack-sha1 cannot be set without resource-pack')
  if (output.has('require-resource-pack') && !['true', 'false'].includes(output.get('require-resource-pack').toLowerCase())) {
    throw new Error('require-resource-pack must be true or false')
  }
  if (output.has('resource-pack-id') && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(output.get('resource-pack-id'))) {
    throw new Error('resource-pack-id must be a UUID')
  }

  return Object.fromEntries(output)
}

function buildPropertiesText (port, extraProperties = {}) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new TypeError('server port must be from 1 to 65535')
  const base = liveVanilla.serverProperties(port)
  const extras = validateExtraProperties(extraProperties)
  return `${base}${Object.entries(extras).map(([key, value]) => `${key}=${value}\n`).join('')}`
}

async function startRenderedVanillaServer (options = {}) {
  const runId = options.runId || createRunId()
  if (typeof runId !== 'string' || !/^rendered-[A-Za-z0-9-]{1,57}$/.test(runId)) throw new TypeError('runId must be a safe rendered-* identifier')
  const extraProperties = validateExtraProperties(options.extraProperties || {})
  const enableDebugServerPackCommand = options.enableDebugServerPackCommand ?? false
  if (typeof enableDebugServerPackCommand !== 'boolean') throw new TypeError('enableDebugServerPackCommand must be a boolean')
  const taskRoot = options.taskRoot ?? TASK_ROOT
  const serverDirectory = options.serverJarDir ?? SERVER_DIRECTORY
  const canonicalTaskRoot = await liveVanilla.verifyTaskRoot(taskRoot)
  const runtimeRoot = path.join(canonicalTaskRoot, 'agent-harness-runtime', 'rendered-vanilla-26.4.1')
  const preconditions = await liveVanilla.verifyServerPreconditions(serverDirectory)
  const port = await liveVanilla.reserveLoopbackPort()
  const runDirectory = path.join(runtimeRoot, runId)
  const javaTempDirectory = path.join(runDirectory, 'java-temp')
  let server = null
  let cleanupResult = null
  let runDirectoryCreated = false
  let stopPromise = null

  try {
    await liveVanilla.ensureSafeDirectory(runtimeRoot, { createMissing: true })
    await liveVanilla.ensureSafeDirectory(runDirectory, { createMissing: true, exclusiveLeaf: true })
    runDirectoryCreated = true
    await liveVanilla.ensureSafeDirectory(javaTempDirectory, { createMissing: true, exclusiveLeaf: true })
    await liveVanilla.writeNewFile(runDirectory, 'eula.txt', preconditions.authorizedEula)
    await liveVanilla.writeNewFile(runDirectory, 'server.properties', buildPropertiesText(port, extraProperties))
    const verifiedJar = await liveVanilla.verifyServerJar(preconditions.jarSizeBytes, preconditions.jarSha1, preconditions.serverDirectory)
    server = liveVanilla.launchServer(port, runDirectory, javaTempDirectory, { enableDebugServerPackCommand }, preconditions.serverJar)
    await liveVanilla.startServer(server, options.signal)

    const fixture = {
      runId,
      host: '127.0.0.1',
      port,
      server,
      runDirectory,
      runtimeRoot,
      taskRoot: canonicalTaskRoot,
      serverDirectory: preconditions.serverDirectory,
      serverJar: preconditions.serverJar,
      javaTempDirectory,
      jarSha1: verifiedJar.sha1,
      jarSizeBytes: verifiedJar.stat.size,
      startedAt: server.launchedAt,
      async stop () {
        if (stopPromise) return await stopPromise
        stopPromise = (async () => {
          const result = await liveVanilla.stopServer(server)
          if (result.stopped) {
            try {
              await liveVanilla.removeOwnedDirectory(runDirectory, runtimeRoot, runId)
              result.runDirectoryRemoved = true
            } catch (error) {
              result.runDirectoryRemoved = false
              result.cleanupError = error.message
              result.preservedRunDirectory = runDirectory
            }
          } else {
            result.runDirectoryRemoved = false
            result.preservedRunDirectory = runDirectory
          }
          return result
        })()
        return await stopPromise
      }
    }
    return fixture
  } catch (error) {
    let cleanupNote = ''
    if (server) {
      try {
        cleanupResult = await liveVanilla.stopServer(server)
        if (cleanupResult.stopped) {
          await liveVanilla.removeOwnedDirectory(runDirectory, runtimeRoot, runId)
        } else {
          cleanupNote = `server exit was not confirmed; preserve ${runDirectory}`
        }
      } catch (cleanupError) {
        cleanupNote = `isolated server cleanup did not complete: ${cleanupError.message}; preserve ${runDirectory}`
      }
    } else if (runDirectoryCreated) {
      try {
        await liveVanilla.removeOwnedDirectory(runDirectory, runtimeRoot, runId)
      } catch (cleanupError) {
        cleanupNote = `isolated pre-launch cleanup did not complete: ${cleanupError.message}; preserve ${runDirectory}`
      }
    }
    if (cleanupNote) error.message = `${error.message}; ${cleanupNote}`
    throw error
  }
}

module.exports = {
  TASK_ROOT,
  SERVER_DIRECTORY,
  RUNTIME_ROOT,
  resolveTaskPaths: liveVanilla.resolveTaskPaths,
  EXTRA_PROPERTY_KEYS,
  buildPropertiesText,
  createRunId,
  isLoopbackResourcePackUrl,
  startRenderedVanillaServer,
  validateExtraProperties
}
