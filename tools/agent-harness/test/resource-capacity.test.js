'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createLocalResourceLimitProvider, readSystemGpuSnapshot, summarizeGpuDevices } = require('../resource-capacity')

function deferred () {
  let resolveDeferred
  let rejectDeferred
  const promise = new Promise((resolve, reject) => {
    resolveDeferred = resolve
    rejectDeferred = reject
  })
  return { promise, resolve: resolveDeferred, reject: rejectDeferred }
}

function nextTurn () {
  return new Promise(resolve => setImmediate(resolve))
}

test('GPU reader is asynchronous, applies a child timeout, and reports a bounded timeout', async () => {
  let optionsSeen
  let killSignal
  const timedOut = await readSystemGpuSnapshot({
    timeoutMs: 10,
    execFileImpl (command, args, options) {
      assert.equal(command, 'nvidia-smi')
      assert.ok(args.includes('--format=csv,noheader,nounits'))
      optionsSeen = options
      return {
        kill (signal) {
          killSignal = signal
        }
      }
    }
  })

  assert.equal(optionsSeen.timeout, 10)
  assert.equal(optionsSeen.killSignal, 'SIGTERM')
  assert.equal(killSignal, 'SIGTERM')
  assert.deepEqual({ available: timedOut.available, reason: timedOut.reason }, {
    available: false,
    reason: 'query-timeout'
  })
  assert.ok(timedOut.queryDurationMs >= 0)
})

test('GPU reader parses asynchronous device output into conservative system-wide values', async () => {
  const snapshot = await readSystemGpuSnapshot({
    timeoutMs: 50,
    execFileImpl (command, args, options, callback) {
      setTimeout(() => callback(null, '0, 8192, 4096, 37\n1, 16384, 2048, 12'), 2)
    }
  })

  assert.equal(snapshot.available, true)
  assert.equal(snapshot.scope, 'system-wide')
  assert.equal(snapshot.utilizationPercent, 37)
  assert.equal(snapshot.freeVramBytes, 2048 * 1024 ** 2)
  assert.equal(snapshot.devices.length, 2)
})

test('GPU VRAM budget uses the least-free eligible device unless placement is known', () => {
  const devices = [
    { index: 0, memoryFreeMiB: 4096, utilizationPercent: 37 },
    { index: 1, memoryFreeMiB: 2048, utilizationPercent: 12 }
  ]

  assert.deepEqual(summarizeGpuDevices(devices), {
    utilizationPercent: 37,
    freeVramBytes: 2048 * 1024 ** 2
  })
  assert.deepEqual(summarizeGpuDevices(devices, 0), {
    utilizationPercent: 37,
    freeVramBytes: 4096 * 1024 ** 2,
    deviceIndex: 0
  })
  assert.deepEqual(summarizeGpuDevices(devices, 1), {
    utilizationPercent: 12,
    freeVramBytes: 2048 * 1024 ** 2,
    deviceIndex: 1
  })
  assert.equal(summarizeGpuDevices(devices, 2), null)
})

test('GPU provider returns immediately, coalesces polls, and marks old data stale', async () => {
  let now = 100
  let queryCount = 0
  const queries = []
  const provider = createLocalResourceLimitProvider({
    outputDir: process.cwd(),
    gpuPollIntervalMs: 10,
    gpuStaleAfterMs: 20,
    now: () => now,
    gpuReader: () => {
      queryCount++
      const query = deferred()
      queries.push(query)
      return query.promise
    }
  })

  const first = provider()
  assert.equal(queryCount, 1)
  assert.equal(first.snapshot.gpu.status, 'pending')
  assert.equal(first.snapshot.gpu.reason, 'query-pending')
  assert.ok(first.limits.rendered >= 0 && first.limits.rendered <= 1)
  assert.ok(first.snapshot.recommendation.reasons.rendered.includes('gpu-or-vram-unavailable-cap-one'))

  provider()
  assert.equal(queryCount, 1)
  queries[0].resolve({
    available: true,
    scope: 'system-wide',
    utilizationPercent: 35,
    freeVramBytes: 8 * 1024 ** 3
  })
  await nextTurn()

  const fresh = provider()
  assert.equal(queryCount, 1)
  assert.equal(fresh.snapshot.gpu.status, 'fresh')
  assert.equal(fresh.snapshot.gpu.available, true)
  assert.equal(fresh.snapshot.gpu.ageMs, 0)

  now += 21
  const stale = provider()
  assert.equal(queryCount, 2)
  assert.equal(stale.snapshot.gpu.status, 'stale')
  assert.equal(stale.snapshot.gpu.available, false)
  assert.equal(stale.snapshot.gpu.reason, 'sample-stale')
  assert.ok(stale.limits.rendered >= 0 && stale.limits.rendered <= 1)
  assert.ok(stale.snapshot.recommendation.reasons.rendered.includes('gpu-or-vram-unavailable-cap-one'))
})

test('failed asynchronous GPU query is explicit, retried later, and does not expose the error text', async () => {
  let now = 1000
  let queryCount = 0
  const failed = deferred()
  const recovered = deferred()
  const provider = createLocalResourceLimitProvider({
    outputDir: process.cwd(),
    gpuPollIntervalMs: 10,
    gpuStaleAfterMs: 20,
    now: () => now,
    gpuReader: () => (++queryCount === 1 ? failed.promise : recovered.promise)
  })

  provider()
  failed.reject(new Error('private host path and credentials'))
  await nextTurn()
  const unavailable = provider()
  assert.equal(unavailable.snapshot.gpu.status, 'unavailable')
  assert.equal(unavailable.snapshot.gpu.reason, 'gpu-query-failed')
  assert.equal(JSON.stringify(unavailable).includes('private host path'), false)

  now += 11
  const pending = provider()
  assert.equal(queryCount, 2)
  assert.equal(pending.snapshot.gpu.status, 'pending')
  recovered.resolve({
    available: true,
    scope: 'system-wide',
    utilizationPercent: 20,
    freeVramBytes: 8 * 1024 ** 3
  })
  await nextTurn()
  assert.equal(provider().snapshot.gpu.status, 'fresh')
})

test('GPU reader handles immediate callback completion without leaving its timeout alive', async () => {
  const snapshot = await readSystemGpuSnapshot({
    timeoutMs: 50,
    execFileImpl (command, args, options, callback) {
      callback(null, '0, 8192, 4096, 37')
      return { kill () { assert.fail('completed query should not be killed') } }
    }
  })

  assert.equal(snapshot.available, true)
  assert.equal(snapshot.devices[0].utilizationPercent, 37)
})
