'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const harness = require('../')
const { AgentHarnessManager, createLocalResourceLimitProvider, recommendConcurrency } = require('../manager')

async function makeOutputDir () {
  return fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-agent-harness-'))
}

function delay (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('exports adaptive resource helpers from the harness entrypoint', () => {
  assert.equal(harness.AgentHarnessManager, AgentHarnessManager)
  assert.equal(harness.createLocalResourceLimitProvider, createLocalResourceLimitProvider)
  assert.equal(harness.recommendConcurrency, recommendConcurrency)
})

test('runs headless and rendered cases concurrently within independent limits', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const active = { headless: 0, rendered: 0 }
  const peak = { headless: 0, rendered: 0 }
  const started = []
  const cases = [
    { id: 'h1', identity: 'Builder A', class: 'headless' },
    { id: 'h2', identity: 'Builder B', class: 'headless' },
    { id: 'h3', identity: 'Builder C', class: 'headless' },
    { id: 'r1', identity: 'Observer A', class: 'rendered' }
  ]
  const manager = new AgentHarnessManager({
    cases,
    outputDir,
    limits: { headless: 2, rendered: 1 },
    runner: async (spec) => {
      const kind = spec.class
      active[kind]++
      peak[kind] = Math.max(peak[kind], active[kind])
      started.push(spec.id)
      await delay(25)
      active[kind]--
      return { completed: spec.id }
    }
  })

  manager.startAll()
  const results = await manager.waitForIdle()

  assert.equal(peak.headless, 2)
  assert.equal(peak.rendered, 1)
  assert.ok(started.indexOf('r1') < started.indexOf('h3'))
  assert.deepEqual(results.map(result => result.state), ['passed', 'passed', 'passed', 'passed'])
})

test('cancellation cleans owned resources and does not stop a sibling', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  let enteredSlowCase
  const slowEntered = new Promise(resolve => { enteredSlowCase = resolve })
  let cleanupCount = 0
  const manager = new AgentHarnessManager({
    cases: [
      { id: 'slow', identity: 'Slow Client', class: 'headless' },
      { id: 'quick', identity: 'Quick Client', class: 'headless' }
    ],
    outputDir,
    limits: { headless: 2, rendered: 1 },
    runner: async (spec, context) => {
      if (spec.id === 'slow') {
        context.registerCleanup(() => { cleanupCount++ })
        enteredSlowCase()
        return new Promise((resolve, reject) => {
          context.onAbort(() => reject(new Error('runner observed abort')))
        })
      }
      return { survived: true }
    }
  })

  manager.startAll()
  await slowEntered
  await manager.cancel('slow')
  const results = await manager.waitForIdle()

  assert.equal(manager.getStatus('slow').state, 'cancelled')
  assert.equal(manager.getStatus('quick').state, 'passed')
  assert.equal(results.find(result => result.id === 'quick').result.survived, true)
  assert.equal(cleanupCount, 1)
})

test('times out a case independently and records its terminal state', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const manager = new AgentHarnessManager({
    cases: [{ id: 'timeout', identity: 'Timed Client', class: 'headless', timeoutMs: 10 }],
    outputDir,
    runner: async (spec, context) => new Promise((resolve, reject) => {
      context.onAbort(() => reject(new Error('runner observed timeout')))
    })
  })

  manager.startCase('timeout')
  const results = await manager.waitForIdle()

  assert.equal(results[0].state, 'timed_out')
  assert.ok(results[0].startedAt)
  assert.ok(results[0].endedAt)
})

test('retries a failed case, captures logs/events, redacts secrets, and isolates output', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const manager = new AgentHarnessManager({
    cases: [
      { id: 'retry-me', identity: 'Retry Client', class: 'headless', input: { apiKey: 'do-not-write' } },
      { id: 'other', identity: 'Other Client', class: 'headless' }
    ],
    outputDir,
    secretKeys: ['apiKey'],
    runner: async (spec, context) => {
      context.log('info', 'runner-started', { apiKey: spec.input && spec.input.apiKey })
      context.log('debug', 'apiKey="inline secret with spaces"')
      context.emitEvent('ready', { client: spec.id })
      if (spec.id === 'retry-me' && context.attempt === 1) throw new Error('bad config apiKey=do-not-write')
      return { attempt: context.attempt }
    }
  })

  manager.startAll()
  await manager.waitForIdle()
  assert.equal(manager.getStatus('retry-me').state, 'failed')
  await manager.retry('retry-me')
  await manager.waitForIdle()

  const retried = manager.getResult('retry-me')
  const other = manager.getResult('other')
  assert.equal(retried.state, 'passed')
  assert.equal(retried.attempt, 2)
  assert.equal(retried.events[0].name, 'ready')
  assert.equal(retried.logs[0].fields.apiKey, '[REDACTED]')
  assert.equal(retried.logs[1].message, 'apiKey=[REDACTED]')
  assert.notEqual(retried.outputDir, other.outputDir)
  assert.equal(retried.result.attempt, 2)

  const saved = await fs.readFile(path.join(retried.outputDir, 'result.json'), 'utf8')
  assert.equal(saved.includes('do-not-write'), false)
})

test('one runner failure does not cancel a successful sibling', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const manager = new AgentHarnessManager({
    cases: [
      { id: 'bad', identity: 'Failing Client', class: 'headless' },
      { id: 'good', identity: 'Healthy Client', class: 'headless' }
    ],
    outputDir,
    limits: { headless: 2, rendered: 1 },
    runner: async (spec) => {
      if (spec.id === 'bad') throw new Error('expected failure')
      return { okay: true }
    }
  })

  manager.startAll()
  const results = await manager.waitForIdle()

  assert.equal(results.find(result => result.id === 'bad').state, 'failed')
  assert.equal(results.find(result => result.id === 'good').state, 'passed')
})

test('removes owned listeners and timers and stops an owned child process', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const emitter = new EventEmitter()
  let timerFired = false
  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  child.kill = (signal) => {
    child.signalCode = signal
    child.exitCode = 0
    child.emit('exit', 0, signal)
    return true
  }
  const manager = new AgentHarnessManager({
    cases: [{ id: 'owned', identity: 'Owned Client', class: 'headless' }],
    outputDir,
    runner: async (spec, context) => {
      context.listen(emitter, 'message', () => {})
      context.setTimeout(() => { timerFired = true }, 1000)
      context.ownChild(child)
      child.emit('error', new Error('fake child error'))
      return { ready: true, count: 5n, at: new Date('2026-12-30T00:00:00.000Z') }
    }
  })

  manager.startCase('owned')
  await manager.waitForIdle()

  assert.equal(manager.getStatus('owned').state, 'passed')
  assert.equal(emitter.listenerCount('message'), 0)
  assert.equal(child.exitCode, 0)
  assert.equal(timerFired, false)
  assert.equal(manager.getResult('owned').events[0].name, 'child-error')
  assert.equal(manager.getResult('owned').result.count, '5')
  assert.equal(manager.getResult('owned').result.at, '2026-12-30T00:00:00.000Z')
})

test('waits for an owned child to exit after SIGKILL before completing cleanup', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  const signals = []
  let exited = false
  child.kill = signal => {
    signals.push(signal)
    if (signal === 'SIGKILL') {
      setTimeout(() => {
        exited = true
        child.signalCode = 'SIGKILL'
        child.emit('exit', null, 'SIGKILL')
      }, 25)
    }
    return true
  }
  const manager = new AgentHarnessManager({
    cases: [{ id: 'delayed-exit', identity: 'Delayed Exit', class: 'headless' }],
    outputDir,
    runner: async (spec, context) => {
      context.ownChild(child)
      return { ready: true }
    }
  })

  manager.startCase('delayed-exit')
  await manager.waitForIdle()

  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(exited, true)
  assert.equal(manager.getStatus('delayed-exit').state, 'passed')
})

test('fails cleanup when an owned child remains alive after SIGKILL', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const child = new EventEmitter()
  child.exitCode = null
  child.signalCode = null
  const signals = []
  child.kill = signal => {
    signals.push(signal)
    return false
  }
  const manager = new AgentHarnessManager({
    cases: [{ id: 'surviving-child', identity: 'Surviving Child', class: 'headless' }],
    outputDir,
    runner: async (spec, context) => {
      context.ownChild(child)
      return { ready: true }
    }
  })

  manager.startCase('surviving-child')
  await manager.waitForIdle()

  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(manager.getStatus('surviving-child').state, 'failed')
  assert.match(manager.getResult('surviving-child').logs.at(-1).fields.errors[0].message, /did not exit after SIGKILL/)
})

test('keeps a failed attempt finalizing until cleanup and persistence, then retries into isolated output', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  let signalCleanupStarted
  const cleanupStarted = new Promise(resolve => { signalCleanupStarted = resolve })
  let releaseCleanup
  const cleanupGate = new Promise(resolve => { releaseCleanup = resolve })
  const manager = new AgentHarnessManager({
    cases: [{ id: 'deferred', identity: 'Deferred Client', class: 'headless' }],
    outputDir,
    limits: { headless: 2, rendered: 1 },
    runner: async (spec, context) => {
      if (context.attempt === 1) {
        context.registerCleanup(() => {
          signalCleanupStarted()
          return cleanupGate
        })
        throw new Error('first attempt failed')
      }
      return { attempt: context.attempt }
    }
  })

  manager.startCase('deferred')
  await cleanupStarted
  const idlePromise = manager.waitForIdle()
  let idleResolved = false
  idlePromise.then(() => { idleResolved = true })

  try {
    assert.equal(manager.getStatus('deferred').state, 'finalizing')
    await assert.rejects(manager.retry('deferred'), /cannot be retried from finalizing/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(idleResolved, false)
  } finally {
    releaseCleanup()
  }

  const firstResults = await idlePromise
  assert.equal(firstResults[0].state, 'failed')
  assert.equal(firstResults[0].attempt, 1)
  const firstOutputDir = firstResults[0].outputDir
  const firstOutput = JSON.parse(await fs.readFile(path.join(firstOutputDir, 'result.json'), 'utf8'))
  assert.equal(firstOutput.state, 'failed')
  assert.equal(firstOutput.attempt, 1)
  assert.equal(firstOutput.error.message, 'first attempt failed')

  await manager.retry('deferred')
  const secondResults = await manager.waitForIdle()
  const secondResult = secondResults[0]
  assert.equal(secondResult.state, 'passed')
  assert.equal(secondResult.attempt, 2)
  assert.notEqual(secondResult.outputDir, firstOutputDir)
  assert.equal(secondResult.result.attempt, 2)

  const preservedFirstOutput = JSON.parse(await fs.readFile(path.join(firstOutputDir, 'result.json'), 'utf8'))
  const secondOutput = JSON.parse(await fs.readFile(path.join(secondResult.outputDir, 'result.json'), 'utf8'))
  assert.equal(preservedFirstOutput.state, 'failed')
  assert.equal(preservedFirstOutput.attempt, 1)
  assert.equal(preservedFirstOutput.error.message, 'first attempt failed')
  assert.equal(secondOutput.state, 'passed')
  assert.equal(secondOutput.attempt, 2)
})

test('recommends conservative caps from CPU, memory, disk, GPU, VRAM, and optional server load', () => {
  const full = recommendConcurrency({
    logicalCores: 20,
    cpuUtilizationPercent: 20,
    availableRamBytes: 64 * 1024 ** 3,
    availableDiskBytes: 100 * 1024 ** 3,
    gpuUtilizationPercent: 20,
    availableVramBytes: 8 * 1024 ** 3,
    serverLoadPercent: 10
  })
  assert.deepEqual(full.limits, { headless: 4, rendered: 2 })
  assert.ok(full.reasons.headless.includes('server-load-within-policy'))
  assert.ok(full.reasons.rendered.includes('gpu-and-vram-measured'))

  const unavailable = recommendConcurrency({})
  assert.deepEqual(unavailable.limits, { headless: 1, rendered: 1 })
  assert.ok(unavailable.reasons.rendered.includes('gpu-or-vram-unavailable-cap-one'))
  assert.ok(unavailable.reasons.headless.includes('server-load-unavailable'))

  const constrained = recommendConcurrency({
    logicalCores: 8,
    cpuUtilizationPercent: 98,
    availableRamBytes: 16 * 1024 ** 3,
    availableDiskBytes: 2 * 1024 ** 3,
    gpuUtilizationPercent: 96,
    availableVramBytes: 8 * 1024 ** 3,
    serverLoadPercent: 96
  })
  assert.deepEqual(constrained.limits, { headless: 0, rendered: 0 })
})

test('local capacity provider measures host resources and marks system-wide GPU scope', () => {
  const provider = createLocalResourceLimitProvider({
    outputDir: process.cwd(),
    gpuReader: () => ({ available: true, scope: 'system-wide', utilizationPercent: 35, freeVramBytes: 8 * 1024 ** 3, devices: [{ index: 0, memoryFreeMiB: 8192 }] }),
    serverLoadProvider: () => 30
  })
  const sample = provider()

  assert.ok(sample.snapshot.cpu.logicalCores >= 1)
  assert.equal(sample.snapshot.memory.available, true)
  assert.ok(sample.snapshot.memory.availableBytes > 0)
  assert.equal(sample.snapshot.disk.available, true)
  assert.ok(sample.snapshot.disk.availableBytes > 0)
  assert.equal(sample.snapshot.gpu.scope, 'system-wide')
  assert.equal(sample.snapshot.gpu.utilizationPercent, 35)
  assert.equal(sample.snapshot.serverLoad.percent, 30)
  assert.ok(Number.isSafeInteger(sample.limits.headless) && sample.limits.headless >= 0 && sample.limits.headless <= 4)
  assert.ok(Number.isSafeInteger(sample.limits.rendered) && sample.limits.rendered >= 0 && sample.limits.rendered <= 2)
})

test('adaptive admission rechecks capacity and records a sanitized resource snapshot', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  let active = 0
  let peak = 0
  let providerCalls = 0
  const manager = new AgentHarnessManager({
    cases: [
      { id: 'adaptive-a', identity: 'Adaptive A', class: 'headless' },
      { id: 'adaptive-b', identity: 'Adaptive B', class: 'headless' }
    ],
    outputDir,
    limits: { headless: 3, rendered: 1 },
    resourceLimitProvider: () => {
      providerCalls++
      return {
        limits: { headless: providerCalls === 1 ? 1 : 2, rendered: 1 },
        snapshot: { cpu: { logicalCores: 8 }, reason: 'capacity-ok', token: 'do-not-write', profileName: 'private-name' }
      }
    },
    runner: async () => {
      active++
      peak = Math.max(peak, active)
      await delay(25)
      active--
      return { okay: true }
    }
  })

  manager.startAll()
  const results = await manager.waitForIdle()

  assert.ok(providerCalls >= 2)
  assert.equal(peak, 2)
  assert.ok(results.every(result => result.state === 'passed'))
  assert.ok(results.every(result => result.resourceAdmissions.length === 1))
  assert.ok(results.every(result => result.resourceAdmissions[0].resourceSnapshot.cpu.logicalCores === 8))
  assert.ok(results.every(result => result.resourceAdmissions[0].resourceSnapshot.reason === 'capacity-ok'))
  assert.ok(results.every(result => !JSON.stringify(result).includes('do-not-write')))
  assert.ok(results.every(result => !JSON.stringify(result).includes('private-name')))
})

test('adaptive queue pauses on provider errors and zero capacity, then wakes and recovers', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  let providerCalls = 0
  const manager = new AgentHarnessManager({
    cases: [{ id: 'recover', identity: 'Recover Client', class: 'rendered' }],
    outputDir,
    limits: { headless: 1, rendered: 2 },
    resourceCheckIntervalMs: 5,
    resourceLimitProvider: () => {
      providerCalls++
      if (providerCalls === 1) throw new Error('token=never-record-this')
      if (providerCalls === 2) return { limits: { headless: 0, rendered: 0 }, snapshot: { reason: 'gpu-busy' } }
      return { limits: { headless: 1, rendered: 1 }, snapshot: { gpu: { utilizationPercent: 40, freeVramBytes: 4 * 1024 ** 3 } } }
    },
    runner: async () => ({ ready: true })
  })

  manager.startCase('recover')
  assert.equal(manager.getStatus('recover').state, 'queued')
  assert.equal(manager.getCapacityStatus().reason, 'resource-provider-failed')
  const results = await manager.waitForIdle()
  const result = results[0]

  assert.ok(providerCalls >= 3)
  assert.equal(result.state, 'passed')
  assert.equal(result.resourceProviderFailures, 1)
  assert.ok(result.resourceWaitCount >= 2)
  assert.equal(result.resourceAdmissions[0].providerLimit, 1)
  assert.equal(result.resourceAdmissions[0].resourceSnapshot.gpu.utilizationPercent, 40)
  assert.ok(!JSON.stringify(result).includes('never-record-this'))
})

test('cleanup clears a pending adaptive capacity wake timer', async (t) => {
  const outputDir = await makeOutputDir()
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }))

  const manager = new AgentHarnessManager({
    cases: [{ id: 'paused', identity: 'Paused Client', class: 'headless' }],
    outputDir,
    resourceCheckIntervalMs: 100,
    resourceLimitProvider: () => ({ limits: { headless: 0, rendered: 0 }, snapshot: { reason: 'capacity-zero' } }),
    runner: async () => ({ unexpected: true })
  })
  manager.startAll()
  assert.notEqual(manager.resourceWakeTimer, null)

  await manager.cleanup()

  assert.equal(manager.resourceWakeTimer, null)
  assert.equal(manager.getStatus('paused').state, 'cancelled')
})
