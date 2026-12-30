'use strict'

const { execFile } = require('node:child_process')
const { statfsSync } = require('node:fs')
const v8 = require('node:v8')
const { PerformanceObserver, monitorEventLoopDelay, performance } = require('node:perf_hooks')

const GPU_QUERY_TIMEOUT_MS = 1500

function summarizeActiveResources (resourceTypes) {
  const counts = {}
  for (const type of resourceTypes) counts[type] = (counts[type] || 0) + 1
  const sortedCounts = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)))
  const socketCount = Object.entries(sortedCounts)
    .filter(([type]) => /socket|tcp|udp/i.test(type))
    .reduce((total, [, count]) => total + count, 0)
  const timerCount = Object.entries(sortedCounts)
    .filter(([type]) => /timeout|immediate/i.test(type))
    .reduce((total, [, count]) => total + count, 0)
  return {
    total: resourceTypes.length,
    counts: sortedCounts,
    socketLike: socketCount,
    timers: timerCount
  }
}

function summarizeListeners (emitter) {
  if (!emitter || typeof emitter.eventNames !== 'function' || typeof emitter.listenerCount !== 'function') {
    return { available: false, eventCount: null, listenerCount: null, maximumListenersForOneEvent: null }
  }
  const eventNames = emitter.eventNames()
  const counts = eventNames.map(eventName => emitter.listenerCount(eventName))
  return {
    available: true,
    eventCount: eventNames.length,
    listenerCount: counts.reduce((total, count) => total + count, 0),
    maximumListenersForOneEvent: counts.length > 0 ? Math.max(...counts) : 0
  }
}

function summarizeListenerCollection (emitters) {
  const collection = Array.isArray(emitters) ? emitters : [emitters].filter(Boolean)
  const summaries = collection.map(summarizeListeners)
  const availableSummaries = summaries.filter(summary => summary.available)
  return {
    available: collection.length > 0 && availableSummaries.length === collection.length,
    emitterCount: collection.length,
    availableEmitterCount: availableSummaries.length,
    eventCount: availableSummaries.reduce((total, summary) => total + summary.eventCount, 0),
    listenerCount: availableSummaries.reduce((total, summary) => total + summary.listenerCount, 0),
    maximumListenersForOneEvent: availableSummaries.length > 0
      ? Math.max(...availableSummaries.map(summary => summary.maximumListenersForOneEvent))
      : 0
  }
}

function parseNvidiaSmiOutput (output) {
  const devices = []
  for (const line of String(output).split(/\r?\n/).filter(line => line.trim() !== '')) {
    const fields = line.split(',').map(field => field.trim())
    if (fields.length !== 5 || fields.some(field => !/^\d+$/.test(field))) return null
    const [index, memoryTotalMiB, memoryUsedMiB, memoryFreeMiB, utilizationPercent] = fields.map(Number)
    if (utilizationPercent > 100 || memoryFreeMiB > memoryTotalMiB || memoryUsedMiB > memoryTotalMiB) return null
    devices.push({ index, memoryTotalMiB, memoryUsedMiB, memoryFreeMiB, utilizationPercent })
  }
  return devices.length > 0 ? devices : null
}

function readSystemGpuSnapshot ({ execFileImpl = execFile, timeoutMs = GPU_QUERY_TIMEOUT_MS } = {}) {
  if (typeof execFileImpl !== 'function') return Promise.resolve({ available: false, reason: 'exec-provider-unavailable', queryDurationMs: 0 })
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    return Promise.resolve({ available: false, reason: 'invalid-query-timeout', queryDurationMs: 0 })
  }

  const startedAt = performance.now()
  return new Promise(resolve => {
    let settled = false
    const finish = snapshot => {
      if (settled) return
      settled = true
      resolve({ ...snapshot, queryDurationMs: Number((performance.now() - startedAt).toFixed(2)) })
    }
    const handleResult = (error, stdout) => {
      if (error) {
        const reason = error.code === 'ENOENT'
          ? 'nvidia-smi-not-installed'
          : error.code === 'ETIMEDOUT'
            ? 'query-timeout'
            : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
              ? 'output-limit-exceeded'
              : 'query-failed'
        finish({ available: false, reason })
        return
      }
      const devices = parseNvidiaSmiOutput(stdout)
      if (!devices) {
        finish({ available: false, reason: 'invalid-or-empty-output' })
        return
      }
      finish({ available: true, scope: 'system-wide', devices })
    }

    try {
      execFileImpl('nvidia-smi', [
        '--query-gpu=index,memory.total,memory.used,memory.free,utilization.gpu',
        '--format=csv,noheader,nounits'
      ], {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGTERM',
        maxBuffer: 4096,
        windowsHide: true
      }, handleResult)
    } catch (error) {
      handleResult(error, '')
    }
  })
}

function readTaskRootDiskSnapshot (taskRoot, statfsReader = statfsSync) {
  if (typeof taskRoot !== 'string' || taskRoot.trim() === '') return { available: false, reason: 'task-root-not-configured' }
  if (typeof statfsReader !== 'function') return { available: false, reason: 'statfs-reader-unavailable' }
  try {
    const stats = statfsReader(taskRoot)
    const blockSize = Number(stats.bsize)
    const blockCount = Number(stats.blocks)
    const availableBlocks = Number(stats.bavail ?? stats.bfree)
    const totalBytes = blockSize * blockCount
    const freeBytes = blockSize * availableBlocks
    if (![blockSize, blockCount, availableBlocks, totalBytes, freeBytes].every(Number.isFinite) || blockSize <= 0 || blockCount < 0 || availableBlocks < 0 || freeBytes > totalBytes) {
      return { available: false, reason: 'invalid-statfs-result' }
    }
    return {
      available: true,
      scope: 'task-root-volume',
      totalBytes,
      freeBytes,
      usedBytes: totalBytes - freeBytes
    }
  } catch (error) {
    const reason = error.code === 'ENOENT'
      ? 'task-root-not-found'
      : error.code === 'EACCES' || error.code === 'EPERM'
        ? 'task-root-access-denied'
        : error.code === 'ENOSYS' || error.code === 'ENOTSUP'
          ? 'statfs-unavailable'
          : 'statfs-query-failed'
    return { available: false, reason }
  }
}

function stopTelemetrySafely (telemetry, clearReference = () => {}) {
  try {
    return { report: telemetry.stop(), stopError: null }
  } catch (error) {
    return {
      report: { available: false, reason: 'stop-failed' },
      stopError: {
        name: error.name || 'Error',
        code: typeof error.code === 'string' ? error.code : 'TELEMETRY_STOP_FAILED'
      }
    }
  } finally {
    clearReference()
  }
}

function finiteMilliseconds (nanoseconds, sampleCount) {
  return sampleCount > 0 && Number.isFinite(nanoseconds) ? nanoseconds / 1e6 : null
}

class RuntimeTelemetry {
  constructor ({ taskRoot, diskReader = readTaskRootDiskSnapshot, gpuReader = readSystemGpuSnapshot, resourceReader = () => process.getActiveResourcesInfo(), eventLoopResolutionMs = 20 } = {}) {
    if (typeof diskReader !== 'function') throw new TypeError('diskReader must be a function')
    if (typeof gpuReader !== 'function') throw new TypeError('gpuReader must be a function')
    if (typeof resourceReader !== 'function') throw new TypeError('resourceReader must be a function')
    if (!Number.isSafeInteger(eventLoopResolutionMs) || eventLoopResolutionMs < 10) throw new RangeError('eventLoopResolutionMs must be an integer of at least 10')

    this.taskRoot = taskRoot
    this.diskReader = diskReader
    this.gpuReader = gpuReader
    this.resourceReader = resourceReader
    this.startedAt = new Date().toISOString()
    this.sampleCount = 0
    this.gpuAvailableSamples = 0
    this.diskAvailableSamples = 0
    this.resourceAvailableSamples = 0
    this.gc = { count: 0, countByKind: {}, totalDurationMs: 0, maximumDurationMs: 0, lastAt: null }
    this.eventLoopDelay = monitorEventLoopDelay({ resolution: eventLoopResolutionMs })
    this.eventLoopDelay.enable()
    this.previousEventLoopUtilization = performance.eventLoopUtilization()
    this.gcObserver = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const kind = String(entry.detail?.kind ?? 'unknown')
        this.gc.count++
        this.gc.countByKind[kind] = (this.gc.countByKind[kind] || 0) + 1
        this.gc.totalDurationMs += entry.duration
        this.gc.maximumDurationMs = Math.max(this.gc.maximumDurationMs, entry.duration)
        this.gc.lastAt = new Date(performance.timeOrigin + entry.startTime).toISOString()
      }
    })
    this.gcObserver.observe({ entryTypes: ['gc'] })
  }

  async sample (emitters = {}) {
    const memory = process.memoryUsage()
    const heap = v8.getHeapStatistics()
    const eventLoopUtilization = performance.eventLoopUtilization(this.previousEventLoopUtilization)
    this.previousEventLoopUtilization = performance.eventLoopUtilization()
    const delayCount = this.eventLoopDelay.count
    const eventLoopDelayMs = {
      sampleCount: delayCount,
      minimum: finiteMilliseconds(this.eventLoopDelay.min, delayCount),
      maximum: finiteMilliseconds(this.eventLoopDelay.max, delayCount),
      mean: finiteMilliseconds(this.eventLoopDelay.mean, delayCount),
      p50: finiteMilliseconds(this.eventLoopDelay.percentile(50), delayCount),
      p95: finiteMilliseconds(this.eventLoopDelay.percentile(95), delayCount),
      p99: finiteMilliseconds(this.eventLoopDelay.percentile(99), delayCount)
    }
    this.eventLoopDelay.reset()
    this.sampleCount++

    let activeResources
    try {
      activeResources = summarizeActiveResources(this.resourceReader())
    } catch (error) {
      activeResources = { available: false, reason: 'resource-query-failed' }
    }
    let gpu
    try {
      gpu = await this.gpuReader()
    } catch (error) {
      gpu = { available: false, reason: 'query-failed' }
    }
    let disk
    try {
      disk = this.diskReader(this.taskRoot)
    } catch (error) {
      disk = { available: false, reason: 'statfs-query-failed' }
    }
    if (gpu?.available) this.gpuAvailableSamples++
    if (disk?.available) this.diskAvailableSamples++
    if (activeResources && activeResources.available !== false) this.resourceAvailableSamples++

    return {
      at: new Date().toISOString(),
      nodeMemory: {
        rss: memory.rss,
        heapTotal: memory.heapTotal,
        heapUsed: memory.heapUsed,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
        v8Heap: {
          totalHeapSize: heap.total_heap_size,
          totalAvailableSize: heap.total_available_size,
          usedHeapSize: heap.used_heap_size,
          heapSizeLimit: heap.heap_size_limit,
          mallocedMemory: heap.malloced_memory,
          peakMallocedMemory: heap.peak_malloced_memory,
          externalMemory: heap.external_memory
        }
      },
      gc: {
        count: this.gc.count,
        countByKind: { ...this.gc.countByKind },
        totalDurationMs: this.gc.totalDurationMs,
        maximumDurationMs: this.gc.maximumDurationMs,
        lastAt: this.gc.lastAt
      },
      eventLoop: {
        utilization: eventLoopUtilization.utilization,
        activeMs: eventLoopUtilization.active,
        idleMs: eventLoopUtilization.idle,
        delayMs: eventLoopDelayMs
      },
      activeResources,
      disk,
      listeners: {
        bot: summarizeListenerCollection(emitters.bot),
        protocolClient: summarizeListenerCollection(emitters.protocolClient),
        world: summarizeListenerCollection(emitters.world)
      },
      gpu
    }
  }

  stop () {
    this.eventLoopDelay.disable()
    this.gcObserver.disconnect()
    return {
      startedAt: this.startedAt,
      endedAt: new Date().toISOString(),
      sampleCount: this.sampleCount,
      gpuAvailableSamples: this.gpuAvailableSamples,
      diskAvailableSamples: this.diskAvailableSamples,
      resourceAvailableSamples: this.resourceAvailableSamples,
      gc: {
        count: this.gc.count,
        countByKind: { ...this.gc.countByKind },
        totalDurationMs: this.gc.totalDurationMs,
        maximumDurationMs: this.gc.maximumDurationMs,
        lastAt: this.gc.lastAt
      }
    }
  }
}

module.exports = {
  RuntimeTelemetry,
  parseNvidiaSmiOutput,
  readTaskRootDiskSnapshot,
  readSystemGpuSnapshot,
  summarizeListenerCollection,
  stopTelemetrySafely,
  summarizeActiveResources,
  summarizeListeners
}
