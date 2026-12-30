'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const {
  RuntimeTelemetry,
  parseNvidiaSmiOutput,
  readTaskRootDiskSnapshot,
  readSystemGpuSnapshot,
  summarizeListenerCollection,
  stopTelemetrySafely,
  summarizeActiveResources,
  summarizeListeners
} = require('../examples/live-vanilla-26.4.1-telemetry')

test('resource summary counts socket-like and timer handles without exposing handles', () => {
  assert.deepEqual(summarizeActiveResources([
    'TCPConnectWrap',
    'Timeout',
    'Timeout',
    'Immediate',
    'PipeWrap'
  ]), {
    total: 5,
    counts: { Immediate: 1, PipeWrap: 1, TCPConnectWrap: 1, Timeout: 2 },
    socketLike: 1,
    timers: 3
  })
})

test('listener summary reports counts but not event names or payloads', () => {
  const emitter = new EventEmitter()
  emitter.on('fixture', () => {})
  emitter.on('fixture', () => {})
  emitter.on('other', () => {})

  assert.deepEqual(summarizeListeners(emitter), {
    available: true,
    eventCount: 2,
    listenerCount: 3,
    maximumListenersForOneEvent: 2
  })
  assert.deepEqual(summarizeListeners(null), {
    available: false,
    eventCount: null,
    listenerCount: null,
    maximumListenersForOneEvent: null
  })
})

test('listener collection aggregates all active client, protocol and world emitters', () => {
  const first = new EventEmitter()
  first.on('fixture', () => {})
  first.on('fixture', () => {})
  first.on('other', () => {})
  const second = new EventEmitter()
  second.on('fixture', () => {})
  const third = new EventEmitter()

  assert.deepEqual(summarizeListenerCollection([first, second, third]), {
    available: true,
    emitterCount: 3,
    availableEmitterCount: 3,
    eventCount: 3,
    listenerCount: 4,
    maximumListenersForOneEvent: 2
  })
})

test('NVIDIA telemetry parser accepts numeric rows and rejects malformed output', () => {
  assert.deepEqual(parseNvidiaSmiOutput('0, 8192, 4096, 4096, 37\n1, 16384, 2000, 14384, 12'), [
    { index: 0, memoryTotalMiB: 8192, memoryUsedMiB: 4096, memoryFreeMiB: 4096, utilizationPercent: 37 },
    { index: 1, memoryTotalMiB: 16384, memoryUsedMiB: 2000, memoryFreeMiB: 14384, utilizationPercent: 12 }
  ])
  assert.equal(parseNvidiaSmiOutput(''), null)
  assert.equal(parseNvidiaSmiOutput('0, 8192, 4096, unknown, 37'), null)
  assert.equal(parseNvidiaSmiOutput('0, 8192, 4096, 4096, 101'), null)
})

test('GPU query is asynchronous, bounded, and reports success or timeout explicitly', async () => {
  const successful = await readSystemGpuSnapshot({
    timeoutMs: 50,
    execFileImpl (command, args, options, callback) {
      assert.equal(command, 'nvidia-smi')
      assert.ok(args.includes('--format=csv,noheader,nounits'))
      assert.equal(options.timeout, 50)
      setTimeout(() => callback(null, '0, 8192, 4096, 4096, 37'), 5)
    }
  })
  assert.equal(successful.available, true)
  assert.equal(successful.scope, 'system-wide')
  assert.equal(successful.devices[0].utilizationPercent, 37)
  assert.ok(successful.queryDurationMs >= 0)

  const timedOut = await readSystemGpuSnapshot({
    timeoutMs: 50,
    execFileImpl (command, args, options, callback) {
      setTimeout(() => {
        const error = new Error('simulated query timeout')
        error.code = 'ETIMEDOUT'
        callback(error, '', '')
      }, 5)
    }
  })
  assert.deepEqual({ available: timedOut.available, reason: timedOut.reason }, { available: false, reason: 'query-timeout' })
  assert.ok(timedOut.queryDurationMs >= 0)
})

test('task-root disk reader reports total, free and used bytes from statfs', () => {
  let observedPath
  assert.deepEqual(readTaskRootDiskSnapshot('F:\\Mineflayer-Development\\rc2', root => {
    observedPath = root
    return { bsize: 4096, blocks: 1000, bavail: 400, bfree: 450 }
  }), {
    available: true,
    scope: 'task-root-volume',
    totalBytes: 4096000,
    freeBytes: 1638400,
    usedBytes: 2457600
  })
  assert.equal(observedPath, 'F:\\Mineflayer-Development\\rc2')
  assert.deepEqual(readTaskRootDiskSnapshot('F:\\missing', () => {
    const error = new Error('private path details are not recorded')
    error.code = 'ENOENT'
    throw error
  }), { available: false, reason: 'task-root-not-found' })
  assert.deepEqual(readTaskRootDiskSnapshot(null), { available: false, reason: 'task-root-not-configured' })
})

test('telemetry stop failure is reported and always clears the shared reference', () => {
  let referenceCleared = false
  const result = stopTelemetrySafely({
    stop () {
      const error = new Error('stop failed')
      error.code = 'ERR_STOP'
      throw error
    }
  }, () => { referenceCleared = true })

  assert.equal(referenceCleared, true)
  assert.deepEqual(result, {
    report: { available: false, reason: 'stop-failed' },
    stopError: { name: 'Error', code: 'ERR_STOP' }
  })
})

test('runtime telemetry includes V8, GC, event-loop, listener, resource and GPU availability fields', async () => {
  const emitter = new EventEmitter()
  emitter.on('fixture', () => {})
  const telemetry = new RuntimeTelemetry({
    taskRoot: 'F:\\Mineflayer-Development\\rc2',
    diskReader: () => ({ available: true, scope: 'task-root-volume', totalBytes: 1000, freeBytes: 400, usedBytes: 600 }),
    gpuReader: async () => ({ available: false, reason: 'not-installed', queryDurationMs: 1 }),
    resourceReader: () => ['TCPSocketWrap', 'Timeout']
  })

  try {
    const sample = await telemetry.sample({ bot: emitter, protocolClient: emitter, world: null })
    assert.ok(sample.nodeMemory.v8Heap.heapSizeLimit > 0)
    assert.equal(typeof sample.nodeMemory.external, 'number')
    assert.equal(typeof sample.gc.count, 'number')
    assert.equal(typeof sample.eventLoop.utilization, 'number')
    assert.equal(typeof sample.eventLoop.delayMs.sampleCount, 'number')
    assert.equal(sample.activeResources.socketLike, 1)
    assert.equal(sample.activeResources.timers, 1)
    assert.equal(sample.listeners.bot.listenerCount, 1)
    assert.deepEqual(sample.gpu, { available: false, reason: 'not-installed', queryDurationMs: 1 })
    assert.deepEqual(sample.disk, { available: true, scope: 'task-root-volume', totalBytes: 1000, freeBytes: 400, usedBytes: 600 })
    assert.equal(Object.hasOwn(sample, 'username'), false)
    assert.equal(Object.hasOwn(sample, 'payload'), false)
  } finally {
    const summary = telemetry.stop()
    assert.equal(summary.sampleCount, 1)
    assert.equal(summary.gpuAvailableSamples, 0)
    assert.equal(summary.diskAvailableSamples, 1)
    assert.equal(summary.resourceAvailableSamples, 1)
  }
})
