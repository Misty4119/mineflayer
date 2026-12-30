'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createLocalResourceLimitProvider, recommendConcurrency } = require('./resource-capacity')

const CASE_CLASSES = new Set(['headless', 'rendered'])
const DEFAULT_SECRET_KEYS = [
  'accessToken',
  'apiKey',
  'authorization',
  'clientSecret',
  'cookie',
  'password',
  'privateKey',
  'refreshToken',
  'secret',
  'session',
  'token'
]
const SECRET_MARKER = '[REDACTED]'

function normalizeKey (key) {
  return String(key).replace(/[-_]/g, '').toLowerCase()
}

function escapeRegExp (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function safeCaseId (id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id === '.' || id === '..') {
    throw new TypeError(`Invalid case id: ${String(id)}`)
  }
  return id
}

function positiveInteger (value, name, fallback) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`)
  return value
}

function nonNegativeInteger (value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`)
  return value
}

function sanitizeResourceSnapshot (value, depth = 0, parentKey = '') {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return ['reason', 'reasons', 'status', 'scope'].includes(parentKey) && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : undefined
  if (depth >= 5 || !value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    return value.slice(0, 32)
      .map(item => sanitizeResourceSnapshot(item, depth + 1, parentKey))
      .filter(item => item !== undefined)
  }

  const result = {}
  for (const [key, child] of Object.entries(value).slice(0, 64)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key) || /token|secret|password|cookie|authorization|credential|username|account|email/i.test(key)) continue
    const safeValue = sanitizeResourceSnapshot(child, depth + 1, key)
    if (safeValue !== undefined) result[key] = safeValue
  }
  return result
}

function collectSecretValues (value, secretKeySet, values = new Set(), seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return values
  if (seen.has(value)) return values
  seen.add(value)
  for (const [key, child] of Object.entries(value)) {
    if (secretKeySet.has(normalizeKey(key)) && ['string', 'number', 'bigint'].includes(typeof child) && String(child)) {
      values.add(String(child))
    }
    collectSecretValues(child, secretKeySet, values, seen)
  }
  return values
}

function makeRedactor (secretKeys, secretValues) {
  const normalizedKeys = new Set(secretKeys.map(normalizeKey))
  const keyPattern = secretKeys.map(key => escapeRegExp(String(key))).join('|')
  const valuePatterns = [...secretValues]
    .filter(value => value.length > 0)
    .sort((a, b) => b.length - a.length)

  function redactString (value) {
    let result = String(value)
    for (const secret of valuePatterns) result = result.split(secret).join(SECRET_MARKER)
    result = result.replace(/\bBearer\s+[^\s,;]+/gi, `Bearer ${SECRET_MARKER}`)
    if (keyPattern) {
      const inlineSecret = new RegExp(`(["']?(?:${keyPattern})["']?\\s*[:=]\\s*)(?:"(?:\\\\.|[^"])*"|'(?:\\\\.|[^'])*'|[^\\s,;&}]+)`, 'gi')
      result = result.replace(inlineSecret, `$1${SECRET_MARKER}`)
    }
    return result
  }

  function redact (value, seen = new WeakSet()) {
    if (typeof value === 'string') return redactString(value)
    if (typeof value === 'bigint') return value.toString()
    if (value === null || value === undefined || typeof value !== 'object') return value
    if (value instanceof Error) return { name: redactString(value.name), message: redactString(value.message) }
    if (value instanceof Date) return value.toISOString()
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    if (Array.isArray(value)) return value.map(item => redact(item, seen))
    const output = {}
    for (const [key, child] of Object.entries(value)) {
      output[key] = normalizedKeys.has(normalizeKey(key)) ? SECRET_MARKER : redact(child, seen)
    }
    return output
  }

  return redact
}

function makeRecord (spec, initialAttempt = 0) {
  return {
    id: spec.id,
    identity: spec.identity,
    class: spec.class,
    timeoutMs: spec.timeoutMs,
    state: 'pending',
    attempt: initialAttempt,
    startedAt: null,
    endedAt: null,
    outputDir: null,
    events: [],
    logs: [],
    droppedEvents: 0,
    droppedLogs: 0,
    result: null,
    error: null,
    resourceAdmissions: [],
    resourceWaitCount: 0,
    resourceProviderFailures: 0,
    resourceStatus: null,
    _cancel: null
  }
}

function snapshot (record) {
  return {
    id: record.id,
    identity: record.identity,
    class: record.class,
    state: record.state,
    attempt: record.attempt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    timeoutMs: record.timeoutMs,
    outputDir: record.outputDir,
    events: record.events.map(event => ({ ...event })),
    logs: record.logs.map(log => ({ ...log })),
    droppedEvents: record.droppedEvents,
    droppedLogs: record.droppedLogs,
    result: record.result,
    error: record.error,
    resourceAdmissions: record.resourceAdmissions.map(admission => ({ ...admission })),
    resourceWaitCount: record.resourceWaitCount,
    resourceProviderFailures: record.resourceProviderFailures,
    resourceStatus: record.resourceStatus ? { ...record.resourceStatus } : null
  }
}

class ResourceScope {
  constructor () {
    this.cleanups = []
    this.closed = false
  }

  add (cleanup) {
    if (typeof cleanup !== 'function') throw new TypeError('cleanup must be a function')
    if (this.closed) {
      Promise.resolve().then(cleanup).catch(() => {})
      return cleanup
    }
    this.cleanups.push(cleanup)
    return cleanup
  }

  async close () {
    if (this.closed) return []
    this.closed = true
    const errors = []
    while (this.cleanups.length > 0) {
      const cleanup = this.cleanups.pop()
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
      }
    }
    return errors
  }
}

const CHILD_STOP_TIMEOUT_MS = 500
const CHILD_FORCE_EXIT_TIMEOUT_MS = 1000

function stopChild (child) {
  if (!child || typeof child.kill !== 'function' || child.exitCode != null || child.signalCode != null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let finished = false
    const timers = { stop: null, forceExit: null }
    let lastError
    const hasExited = () => child.exitCode != null || child.signalCode != null
    const finish = (error) => {
      if (finished) return
      finished = true
      clearTimeout(timers.stop)
      clearTimeout(timers.forceExit)
      child.removeListener('exit', onExit)
      child.removeListener('close', onExit)
      child.removeListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onExit = () => finish()
    const onError = error => { lastError ??= error }
    child.once('exit', onExit)
    child.once('close', onExit)
    child.on('error', onError)
    if (hasExited()) return finish()
    try {
      child.kill('SIGTERM')
    } catch (error) {
      lastError = error
    }
    if (hasExited()) return finish()
    timers.stop = setTimeout(() => {
      if (hasExited()) return finish()
      try {
        child.kill('SIGKILL')
      } catch (error) {
        lastError ??= error
      }
      if (hasExited()) return finish()
      timers.forceExit = setTimeout(() => {
        if (hasExited()) return finish()
        const detail = lastError?.message ? `: ${lastError.message}` : ''
        const error = new Error(`Owned child did not exit after SIGKILL within ${CHILD_FORCE_EXIT_TIMEOUT_MS} ms${detail}`)
        error.code = 'ERR_OWNED_CHILD_EXIT_UNCONFIRMED'
        if (lastError) error.cause = lastError
        finish(error)
      }, CHILD_FORCE_EXIT_TIMEOUT_MS)
    }, CHILD_STOP_TIMEOUT_MS)
  })
}

class AgentHarnessManager {
  constructor ({ cases, runner, outputDir, limits = {}, timeoutMs = 30000, secretKeys = [], maxCaptureEntries = 10000, initialAttempts = {}, resourceLimitProvider, resourceCheckIntervalMs = 1000 } = {}) {
    if (!Array.isArray(cases)) throw new TypeError('cases must be an array')
    if (typeof runner !== 'function') throw new TypeError('runner must be a function')
    if (typeof outputDir !== 'string' || outputDir.length === 0) throw new TypeError('outputDir must be a non-empty path')
    if (!Array.isArray(secretKeys) || secretKeys.some(key => typeof key !== 'string' || key.trim().length === 0)) {
      throw new TypeError('secretKeys must be an array of non-empty strings')
    }
    if (!initialAttempts || typeof initialAttempts !== 'object') throw new TypeError('initialAttempts must be an object')

    this.outputDir = path.resolve(outputDir)
    this.limits = {
      headless: positiveInteger(limits.headless, 'limits.headless', 1),
      rendered: positiveInteger(limits.rendered, 'limits.rendered', 1)
    }
    this.defaultTimeoutMs = positiveInteger(timeoutMs, 'timeoutMs', 30000)
    this.maxCaptureEntries = positiveInteger(maxCaptureEntries, 'maxCaptureEntries', 10000)
    if (resourceLimitProvider !== undefined && typeof resourceLimitProvider !== 'function') throw new TypeError('resourceLimitProvider must be a function')
    this.resourceLimitProvider = resourceLimitProvider || null
    this.resourceCheckIntervalMs = positiveInteger(resourceCheckIntervalMs, 'resourceCheckIntervalMs', 5000)
    this.resourceWakeTimer = null
    this.capacityStatus = { available: this.resourceLimitProvider === null, at: null, limits: { ...this.limits }, reason: this.resourceLimitProvider ? 'not-sampled' : 'adaptive-provider-not-configured' }
    this.runner = runner
    this.records = new Map()
    this.specs = new Map()
    this.redactors = new Map()
    this.active = { headless: 0, rendered: 0 }
    this.writeTasks = new Set()
    this.idleWaiters = new Set()
    this.closed = false

    const allSecretKeys = [...DEFAULT_SECRET_KEYS, ...secretKeys]
    const normalizedSecretKeys = new Set(allSecretKeys.map(normalizeKey))
    const inlineKeys = [...new Set([...allSecretKeys, ...DEFAULT_SECRET_KEYS])]
    for (const spec of cases) {
      if (!spec || typeof spec !== 'object') throw new TypeError('each case must be an object')
      const id = safeCaseId(spec.id)
      if (this.specs.has(id)) throw new TypeError(`duplicate case id: ${id}`)
      if (typeof spec.identity !== 'string' || spec.identity.trim().length === 0) throw new TypeError(`case ${id} must have an identity label`)
      const caseClass = spec.class || 'headless'
      if (!CASE_CLASSES.has(caseClass)) throw new TypeError(`case ${id} class must be headless or rendered`)
      const caseTimeoutMs = positiveInteger(spec.timeoutMs, `case ${id} timeoutMs`, this.defaultTimeoutMs)
      const secretValues = collectSecretValues(spec, normalizedSecretKeys)
      const redact = makeRedactor(inlineKeys, secretValues)
      const normalizedSpec = { ...spec, id, identity: spec.identity.trim(), class: caseClass, timeoutMs: caseTimeoutMs }
      const initialAttempt = Object.hasOwn(initialAttempts, id) ? initialAttempts[id] : 0
      if (!Number.isSafeInteger(initialAttempt) || initialAttempt < 0) throw new TypeError(`initial attempt for ${id} must be a non-negative integer`)
      this.specs.set(id, normalizedSpec)
      this.records.set(id, makeRecord(normalizedSpec, initialAttempt))
      this.redactors.set(id, redact)
    }

    const identities = new Set()
    for (const spec of this.specs.values()) {
      const label = spec.identity.trim().toLowerCase()
      if (identities.has(label)) throw new TypeError(`duplicate identity label: ${spec.identity}`)
      identities.add(label)
    }
  }

  startCase (id) {
    this._assertOpen()
    const record = this._getRecord(id)
    if (record.state !== 'pending') throw new Error(`case ${id} is ${record.state}; use retry for a failed case`)
    this._queue(record)
    return snapshot(record)
  }

  startAll () {
    this._assertOpen()
    for (const record of this.records.values()) {
      if (record.state === 'pending') this._queue(record)
    }
    return this.getResults()
  }

  getStatus (id) {
    return snapshot(this._getRecord(id))
  }

  getResult (id) {
    return snapshot(this._getRecord(id))
  }

  getResults () {
    return [...this.records.values()].map(snapshot)
  }

  getCapacityStatus () {
    return { ...this.capacityStatus, limits: { ...this.capacityStatus.limits } }
  }

  async cancel (id) {
    const record = this._getRecord(id)
    if (record.state === 'queued') {
      record.state = 'cancelled'
      record.endedAt = new Date().toISOString()
      record.error = { name: 'AbortError', message: 'Cancelled before start' }
      await this._trackWrite(this._persist(record))
      this._pump()
      this._notifyIdle()
      return true
    }
    if (record.state !== 'running') return false
    record._cancel('cancelled')
    return true
  }

  async retry (id) {
    this._assertOpen()
    const record = this._getRecord(id)
    if (!['failed', 'timed_out'].includes(record.state)) throw new Error(`case ${id} cannot be retried from ${record.state}`)
    record.state = 'pending'
    record.startedAt = null
    record.endedAt = null
    record.outputDir = null
    record.events = []
    record.logs = []
    record.droppedEvents = 0
    record.droppedLogs = 0
    record.result = null
    record.error = null
    record.resourceAdmissions = []
    record.resourceWaitCount = 0
    record.resourceProviderFailures = 0
    record.resourceStatus = null
    this._queue(record)
    return snapshot(record)
  }

  async waitForIdle () {
    if (this._isIdle()) return this.getResults()
    return new Promise(resolve => this.idleWaiters.add(resolve))
  }

  async cleanup () {
    this.closed = true
    this._clearResourceWake()
    for (const record of this.records.values()) {
      if (record.state === 'queued' || record.state === 'running') await this.cancel(record.id)
    }
    await this.waitForIdle()
    return this.getResults()
  }

  _assertOpen () {
    if (this.closed) throw new Error('agent harness manager is closed')
  }

  _getRecord (id) {
    const record = this.records.get(id)
    if (!record) throw new Error(`unknown case id: ${String(id)}`)
    return record
  }

  _queue (record) {
    record.attempt++
    record.state = 'queued'
    record.startedAt = null
    record.endedAt = null
    record.outputDir = path.join(this.outputDir, record.id, `attempt-${record.attempt}`)
    this._pump()
  }

  _pump () {
    this._clearResourceWake()
    if (this.closed) {
      this._notifyIdle()
      return
    }

    const queuedRecords = [...this.records.values()].filter(record => record.state === 'queued')
    if (queuedRecords.length === 0) {
      if (!this.resourceLimitProvider) {
        this.capacityStatus = {
          available: true,
          at: new Date().toISOString(),
          limits: { ...this.limits },
          reason: 'adaptive-provider-not-configured'
        }
      }
      this._notifyIdle()
      return
    }

    const decision = this._getCapacityDecision(queuedRecords.length)
    this.capacityStatus = {
      available: decision.available,
      at: decision.at,
      limits: { ...decision.limits },
      providerLimits: decision.providerLimits ? { ...decision.providerLimits } : null,
      reason: decision.reason,
      snapshot: decision.snapshot
    }

    let started = false
    for (const record of queuedRecords) {
      if (this.active[record.class] >= decision.limits[record.class]) {
        if (this.resourceLimitProvider) {
          record.resourceWaitCount++
          record.resourceProviderFailures += decision.available ? 0 : 1
          record.resourceStatus = {
            status: 'queued',
            at: decision.at,
            reason: decision.available ? (decision.limits[record.class] === 0 ? 'capacity-zero' : 'class-limit-reached') : 'capacity-provider-failed',
            effectiveLimit: decision.limits[record.class],
            active: this.active[record.class]
          }
        }
        continue
      }

      const admission = this.resourceLimitProvider
        ? {
            at: decision.at,
            configuredLimit: this.limits[record.class],
            providerLimit: decision.providerLimits[record.class],
            effectiveLimit: decision.limits[record.class],
            activeBefore: this.active[record.class],
            resourceSnapshot: decision.snapshot
          }
        : null
      if (admission) record.resourceAdmissions.push(admission)
      record.resourceStatus = admission
        ? { status: 'admitted', at: decision.at, reason: 'capacity-admitted', effectiveLimit: decision.limits[record.class] }
        : null
      this._run(record)
      started = true
    }

    if (queuedRecords.some(record => record.state === 'queued')) this._scheduleResourceWake()
    if (started) this.capacityStatus.reason = 'capacity-admission-checked'
    this._notifyIdle()
  }

  _getCapacityDecision (queuedCount) {
    const at = new Date().toISOString()
    if (!this.resourceLimitProvider) {
      return {
        available: true,
        at,
        limits: { ...this.limits },
        providerLimits: null,
        snapshot: null,
        reason: 'static-limits'
      }
    }

    try {
      const provided = this.resourceLimitProvider({
        at,
        active: { ...this.active },
        queuedCount,
        configuredLimits: { ...this.limits }
      })
      if (!provided || typeof provided !== 'object' || Array.isArray(provided) || provided.then) {
        throw new TypeError('resourceLimitProvider must synchronously return an object')
      }
      if (!provided.limits || typeof provided.limits !== 'object' || Array.isArray(provided.limits)) {
        throw new TypeError('resourceLimitProvider must return a limits object')
      }
      const providerLimits = {
        headless: nonNegativeInteger(provided.limits.headless, 'resource limits.headless'),
        rendered: nonNegativeInteger(provided.limits.rendered, 'resource limits.rendered')
      }
      const limits = {
        headless: Math.min(this.limits.headless, providerLimits.headless),
        rendered: Math.min(this.limits.rendered, providerLimits.rendered)
      }
      return {
        available: true,
        at,
        limits,
        providerLimits,
        snapshot: sanitizeResourceSnapshot(provided.snapshot) || {},
        reason: 'resource-provider-available'
      }
    } catch {
      return {
        available: false,
        at,
        limits: { headless: 0, rendered: 0 },
        providerLimits: null,
        snapshot: null,
        reason: 'resource-provider-failed'
      }
    }
  }

  _scheduleResourceWake () {
    if (!this.resourceLimitProvider || this.closed || this.resourceWakeTimer) return
    this.resourceWakeTimer = setTimeout(() => {
      this.resourceWakeTimer = null
      this._pump()
    }, this.resourceCheckIntervalMs)
  }

  _clearResourceWake () {
    if (!this.resourceWakeTimer) return
    clearTimeout(this.resourceWakeTimer)
    this.resourceWakeTimer = null
  }

  _run (record) {
    record.state = 'running'
    record.startedAt = new Date().toISOString()
    this.active[record.class]++

    const spec = this.specs.get(record.id)
    const redact = this.redactors.get(record.id)
    const controller = new AbortController()
    const scope = new ResourceScope()
    let resolveInterruption
    let timeoutHandle
    let terminalState
    let captureOpen = true
    const interruption = new Promise(resolve => { resolveInterruption = resolve })
    record._cancel = (kind) => {
      if (record.state !== 'running') return
      resolveInterruption({ kind })
      controller.abort(new Error(kind))
    }

    const capture = (collection, droppedKey, item) => {
      if (!captureOpen) return
      if (record[collection].length >= this.maxCaptureEntries) {
        record[droppedKey]++
        return
      }
      record[collection].push(redact(item))
    }

    const context = {
      id: record.id,
      identity: record.identity,
      class: record.class,
      attempt: record.attempt,
      outputDir: record.outputDir,
      signal: controller.signal,
      registerCleanup: cleanup => scope.add(cleanup),
      listen: (emitter, eventName, listener, options) => {
        if (!emitter || typeof emitter.on !== 'function' || typeof listener !== 'function') throw new TypeError('listen requires an EventEmitter and listener')
        emitter.on(eventName, listener, options)
        scope.add(() => emitter.removeListener(eventName, listener))
        return listener
      },
      onAbort: (listener) => {
        if (typeof listener !== 'function') throw new TypeError('onAbort requires a listener')
        controller.signal.addEventListener('abort', listener)
        scope.add(() => controller.signal.removeEventListener('abort', listener))
        if (controller.signal.aborted) listener(controller.signal.reason)
        return listener
      },
      setTimeout: (callback, delayMs, ...args) => {
        const timer = setTimeout(callback, delayMs, ...args)
        scope.add(() => clearTimeout(timer))
        return timer
      },
      setInterval: (callback, delayMs, ...args) => {
        const timer = setInterval(callback, delayMs, ...args)
        scope.add(() => clearInterval(timer))
        return timer
      },
      ownChild: (child) => {
        if (!child || typeof child.on !== 'function' || typeof child.removeListener !== 'function' || typeof child.kill !== 'function') {
          throw new TypeError('ownChild requires a child process')
        }
        const onChildError = error => context.emitEvent('child-error', { message: error.message })
        child.on('error', onChildError)
        scope.add(() => child.removeListener('error', onChildError))
        scope.add(() => stopChild(child))
        return child
      },
      emitEvent: (name, data) => {
        const event = { at: new Date().toISOString(), name: String(name), data }
        capture('events', 'droppedEvents', event)
        return event
      },
      log: (level, message, fields) => {
        const entry = { at: new Date().toISOString(), level: String(level), message: String(message) }
        if (fields !== undefined) entry.fields = fields
        capture('logs', 'droppedLogs', entry)
        return entry
      }
    }

    const runnerPromise = Promise.resolve().then(() => this.runner(spec, context))
      .then(result => ({ kind: 'completed', result }), error => ({ kind: 'failed', error }))
    const timeoutPromise = new Promise(resolve => {
      timeoutHandle = setTimeout(() => {
        resolve({ kind: 'timed_out' })
        controller.abort(new Error('case timed out'))
      }, record.timeoutMs)
    })

    Promise.race([runnerPromise, timeoutPromise, interruption])
      .then(async outcome => {
        clearTimeout(timeoutHandle)
        if (outcome.kind === 'completed') {
          terminalState = 'passed'
          record.result = redact(outcome.result === undefined ? null : outcome.result)
        } else if (outcome.kind === 'failed') {
          terminalState = 'failed'
          record.error = redact(outcome.error)
        } else if (outcome.kind === 'timed_out') {
          terminalState = 'timed_out'
          record.error = { name: 'TimeoutError', message: `Case timed out after ${record.timeoutMs} ms` }
        } else {
          terminalState = 'cancelled'
          record.error = { name: 'AbortError', message: 'Case cancelled' }
        }
        record.state = 'finalizing'

        const cleanupErrors = await scope.close()
        captureOpen = false
        if (cleanupErrors.length > 0) {
          record.logs.push(redact({
            at: new Date().toISOString(),
            level: 'error',
            message: 'One or more owned resources failed to clean up',
            fields: { errors: cleanupErrors.map(error => redact(error)) }
          }))
          if (terminalState === 'passed') {
            terminalState = 'failed'
            record.error = { name: 'CleanupError', message: 'One or more owned resources failed to clean up' }
          }
        }
        record.endedAt = new Date().toISOString()
        record._cancel = null
        try {
          const outputSnapshot = snapshot(record)
          outputSnapshot.state = terminalState
          await this._trackWrite(this._persist(record, outputSnapshot))
        } catch (error) {
          terminalState = 'failed'
          record.error = redact({ name: 'OutputError', message: error.message })
          const failedSnapshot = snapshot(record)
          failedSnapshot.state = terminalState
          await this._trackWrite(this._persist(record, failedSnapshot)).catch(() => {})
        }
      })
      .catch(async error => {
        captureOpen = false
        record.state = 'finalizing'
        terminalState = 'failed'
        record.endedAt = new Date().toISOString()
        record._cancel = null
        record.error = redact(error)
        const failedSnapshot = snapshot(record)
        failedSnapshot.state = terminalState
        await this._trackWrite(this._persist(record, failedSnapshot)).catch(() => {})
      })
      .finally(() => {
        captureOpen = false
        this.active[record.class]--
        record._cancel = null
        record.state = terminalState || 'failed'
        this._pump()
        this._notifyIdle()
      })
  }

  _persist (record, result = snapshot(record)) {
    return fs.mkdir(record.outputDir, { recursive: true }).then(() => Promise.all([
      fs.writeFile(path.join(record.outputDir, 'events.jsonl'), record.events.map(item => JSON.stringify(item)).join('\n') + (record.events.length ? '\n' : ''), 'utf8'),
      fs.writeFile(path.join(record.outputDir, 'logs.jsonl'), record.logs.map(item => JSON.stringify(item)).join('\n') + (record.logs.length ? '\n' : ''), 'utf8'),
      fs.writeFile(path.join(record.outputDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    ]))
  }

  _trackWrite (promise) {
    const task = Promise.resolve(promise)
    this.writeTasks.add(task)
    task.then(() => {
      this.writeTasks.delete(task)
      this._notifyIdle()
    }, () => {
      this.writeTasks.delete(task)
      this._notifyIdle()
    })
    return task
  }

  _isIdle () {
    const activeOrQueued = [...this.records.values()].some(record => ['running', 'finalizing', 'queued'].includes(record.state))
    const activeRuns = this.active.headless + this.active.rendered
    return !activeOrQueued && activeRuns === 0 && this.writeTasks.size === 0
  }

  _notifyIdle () {
    if (!this._isIdle()) return
    for (const resolve of this.idleWaiters) resolve(this.getResults())
    this.idleWaiters.clear()
  }
}

module.exports = { AgentHarnessManager, createLocalResourceLimitProvider, recommendConcurrency }
