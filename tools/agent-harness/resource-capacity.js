'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { performance } = require('node:perf_hooks')

const GIB = 1024 ** 3
const DEFAULT_GPU_QUERY_TIMEOUT_MS = 1500
const DEFAULT_GPU_POLL_INTERVAL_MS = 5000
const DEFAULT_GPU_STALE_AFTER_MS = 15000

function finiteNonNegative (value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function finitePercent (value) {
  const number = finiteNonNegative(value)
  return number !== null && number <= 100 ? number : null
}

function positiveNumber (value, name, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be a positive number`)
  return value
}

function parseNvidiaSmiOutput (output) {
  const devices = []
  for (const line of String(output).split(/\r?\n/).filter(line => line.trim() !== '')) {
    const fields = line.split(',').map(field => field.trim())
    if (fields.length !== 4 || fields.some(field => !/^\d+$/.test(field))) return null
    const [index, memoryTotalMiB, memoryFreeMiB, utilizationPercent] = fields.map(Number)
    if (memoryFreeMiB > memoryTotalMiB || utilizationPercent > 100) return null
    devices.push({ index, memoryTotalMiB, memoryFreeMiB, utilizationPercent })
  }
  return devices.length > 0 ? devices : null
}

function summarizeGpuDevices (devices, deviceIndex) {
  if (!Array.isArray(devices) || devices.length === 0) return null
  if (deviceIndex !== undefined && (!Number.isSafeInteger(deviceIndex) || deviceIndex < 0)) return null

  const eligibleDevices = devices.filter(device => {
    return device && Number.isSafeInteger(device.index) && device.index >= 0 &&
      finiteNonNegative(device.memoryFreeMiB) !== null &&
      finitePercent(device.utilizationPercent) !== null &&
      (deviceIndex === undefined || device.index === deviceIndex)
  })
  if (eligibleDevices.length === 0) return null

  return {
    utilizationPercent: Math.max(...eligibleDevices.map(device => device.utilizationPercent)),
    // Unpinned clients may land on any eligible GPU. The least-free adapter is
    // the safe per-client budget; pinned clients can use their selected adapter.
    freeVramBytes: Math.min(...eligibleDevices.map(device => device.memoryFreeMiB)) * 1024 ** 2,
    ...(deviceIndex === undefined ? {} : { deviceIndex })
  }
}

function readSystemGpuSnapshot ({ execFileImpl = execFile, timeoutMs = DEFAULT_GPU_QUERY_TIMEOUT_MS, deviceIndex } = {}) {
  if (typeof execFileImpl !== 'function') return Promise.resolve({ available: false, reason: 'exec-provider-unavailable', queryDurationMs: 0 })
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    return Promise.resolve({ available: false, reason: 'invalid-query-timeout', queryDurationMs: 0 })
  }
  if (deviceIndex !== undefined && (!Number.isSafeInteger(deviceIndex) || deviceIndex < 0)) {
    return Promise.resolve({ available: false, reason: 'invalid-device-index', queryDurationMs: 0 })
  }

  const startedAt = performance.now()
  return new Promise(resolve => {
    let child
    let settled = false
    const finish = snapshot => {
      if (settled) return
      settled = true
      clearTimeout(fallbackTimer)
      resolve({ ...snapshot, queryDurationMs: Number((performance.now() - startedAt).toFixed(2)) })
    }
    const handleResult = (error, output) => {
      if (error) {
        const reason = error.code === 'ENOENT'
          ? 'nvidia-smi-not-installed'
          : error.code === 'ETIMEDOUT' || error.killed
            ? 'query-timeout'
            : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
              ? 'output-limit-exceeded'
              : 'query-failed'
        finish({ available: false, reason })
        return
      }
      const devices = parseNvidiaSmiOutput(output)
      if (!devices) {
        finish({ available: false, reason: 'invalid-or-empty-output' })
        return
      }
      const capacity = summarizeGpuDevices(devices, deviceIndex)
      if (!capacity) {
        finish({ available: false, reason: deviceIndex === undefined ? 'invalid-or-empty-output' : 'device-unavailable' })
        return
      }
      finish({
        available: true,
        scope: deviceIndex === undefined ? 'system-wide' : 'device',
        devices,
        ...capacity
      })
    }

    // execFile's timeout terminates the process. This fallback also bounds
    // injected executors that fail to invoke their callback.
    const fallbackTimer = setTimeout(() => {
      try {
        child?.kill?.('SIGTERM')
      } catch {}
      finish({ available: false, reason: 'query-timeout' })
    }, timeoutMs + 25)

    try {
      child = execFileImpl('nvidia-smi', [
        '--query-gpu=index,memory.total,memory.free,utilization.gpu',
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

function capFromBudget (availableBytes, reserveBytes, bytesPerCase) {
  if (availableBytes === null) return null
  return Math.max(0, Math.floor((availableBytes - reserveBytes) / bytesPerCase))
}

function recommendConcurrency (measurements = {}, options = {}) {
  if (!measurements || typeof measurements !== 'object' || Array.isArray(measurements)) throw new TypeError('measurements must be an object')
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('options must be an object')

  const policy = {
    maxHeadless: positiveNumber(options.maxHeadless, 'maxHeadless', 4),
    maxRendered: positiveNumber(options.maxRendered, 'maxRendered', 2),
    cpuCoresPerHeadless: positiveNumber(options.cpuCoresPerHeadless, 'cpuCoresPerHeadless', 2),
    cpuCoresPerRendered: positiveNumber(options.cpuCoresPerRendered, 'cpuCoresPerRendered', 4),
    headlessRamPerCaseBytes: positiveNumber(options.headlessRamPerCaseBytes, 'headlessRamPerCaseBytes', GIB),
    renderedRamPerCaseBytes: positiveNumber(options.renderedRamPerCaseBytes, 'renderedRamPerCaseBytes', 3 * GIB),
    ramReserveBytes: finiteNonNegative(options.ramReserveBytes) ?? 2 * GIB,
    diskReserveBytes: finiteNonNegative(options.diskReserveBytes) ?? 5 * GIB,
    diskPerCaseBytes: positiveNumber(options.diskPerCaseBytes, 'diskPerCaseBytes', GIB),
    renderedVramReserveBytes: finiteNonNegative(options.renderedVramReserveBytes) ?? GIB,
    renderedVramPerCaseBytes: positiveNumber(options.renderedVramPerCaseBytes, 'renderedVramPerCaseBytes', 2.5 * GIB),
    highCpuUtilizationPercent: finitePercent(options.highCpuUtilizationPercent) ?? 85,
    criticalCpuUtilizationPercent: finitePercent(options.criticalCpuUtilizationPercent) ?? 95,
    highGpuUtilizationPercent: finitePercent(options.highGpuUtilizationPercent) ?? 85,
    criticalGpuUtilizationPercent: finitePercent(options.criticalGpuUtilizationPercent) ?? 95,
    highServerLoadPercent: finitePercent(options.highServerLoadPercent) ?? 85,
    criticalServerLoadPercent: finitePercent(options.criticalServerLoadPercent) ?? 95
  }

  const logicalCores = finiteNonNegative(measurements.logicalCores)
  const cpuUtilizationPercent = finitePercent(measurements.cpuUtilizationPercent)
  const availableRamBytes = finiteNonNegative(measurements.availableRamBytes)
  const availableDiskBytes = finiteNonNegative(measurements.availableDiskBytes)
  const gpuUtilizationPercent = finitePercent(measurements.gpuUtilizationPercent)
  const availableVramBytes = finiteNonNegative(measurements.availableVramBytes)
  const serverLoadPercent = finitePercent(measurements.serverLoadPercent)

  const headlessReasons = []
  const renderedReasons = []
  const headlessCaps = [Math.floor(policy.maxHeadless)]
  const renderedCaps = [Math.floor(policy.maxRendered)]

  if (logicalCores === null || logicalCores < 1) {
    headlessCaps.push(1)
    renderedCaps.push(1)
    headlessReasons.push('cpu-count-unavailable-cap-one')
    renderedReasons.push('cpu-count-unavailable-cap-one')
  } else {
    headlessCaps.push(Math.max(1, Math.floor(logicalCores / policy.cpuCoresPerHeadless)))
    renderedCaps.push(Math.max(1, Math.floor(logicalCores / policy.cpuCoresPerRendered)))
    headlessReasons.push('cpu-count-measured')
    renderedReasons.push('cpu-count-measured')
  }

  const headlessMemoryCap = capFromBudget(availableRamBytes, policy.ramReserveBytes, policy.headlessRamPerCaseBytes)
  if (headlessMemoryCap === null) {
    headlessCaps.push(1)
    headlessReasons.push('available-ram-unavailable-cap-one')
  } else {
    headlessCaps.push(headlessMemoryCap)
    headlessReasons.push('available-ram-measured')
  }

  const renderedMemoryCap = capFromBudget(availableRamBytes, policy.ramReserveBytes, policy.renderedRamPerCaseBytes)
  if (renderedMemoryCap === null) {
    renderedCaps.push(1)
    renderedReasons.push('available-ram-unavailable-cap-one')
  } else {
    renderedCaps.push(renderedMemoryCap)
    renderedReasons.push('available-ram-measured')
  }

  const diskCap = capFromBudget(availableDiskBytes, policy.diskReserveBytes, policy.diskPerCaseBytes)
  if (diskCap === null) {
    headlessCaps.push(1)
    renderedCaps.push(1)
    headlessReasons.push('available-disk-unavailable-cap-one')
    renderedReasons.push('available-disk-unavailable-cap-one')
  } else {
    headlessCaps.push(diskCap)
    renderedCaps.push(diskCap)
    headlessReasons.push('available-disk-measured')
    renderedReasons.push('available-disk-measured')
  }

  if (cpuUtilizationPercent === null) {
    headlessReasons.push('cpu-utilization-unavailable')
    renderedReasons.push('cpu-utilization-unavailable')
  } else if (cpuUtilizationPercent >= policy.criticalCpuUtilizationPercent) {
    headlessCaps.push(0)
    renderedCaps.push(0)
    headlessReasons.push('cpu-utilization-critical-pause')
    renderedReasons.push('cpu-utilization-critical-pause')
  } else if (cpuUtilizationPercent >= policy.highCpuUtilizationPercent) {
    headlessCaps.push(1)
    renderedCaps.push(1)
    headlessReasons.push('cpu-utilization-high-cap-one')
    renderedReasons.push('cpu-utilization-high-cap-one')
  } else {
    headlessReasons.push('cpu-utilization-within-policy')
    renderedReasons.push('cpu-utilization-within-policy')
  }

  if (gpuUtilizationPercent === null || availableVramBytes === null) {
    renderedCaps.push(1)
    renderedReasons.push('gpu-or-vram-unavailable-cap-one')
  } else {
    const renderedVramCap = capFromBudget(availableVramBytes, policy.renderedVramReserveBytes, policy.renderedVramPerCaseBytes)
    renderedCaps.push(renderedVramCap)
    renderedReasons.push('gpu-and-vram-measured')
    if (gpuUtilizationPercent >= policy.criticalGpuUtilizationPercent) {
      renderedCaps.push(0)
      renderedReasons.push('gpu-utilization-critical-pause')
    } else if (gpuUtilizationPercent >= policy.highGpuUtilizationPercent) {
      renderedCaps.push(1)
      renderedReasons.push('gpu-utilization-high-cap-one')
    }
  }

  if (serverLoadPercent === null) {
    headlessReasons.push('server-load-unavailable')
    renderedReasons.push('server-load-unavailable')
  } else if (serverLoadPercent >= policy.criticalServerLoadPercent) {
    headlessCaps.push(0)
    renderedCaps.push(0)
    headlessReasons.push('server-load-critical-pause')
    renderedReasons.push('server-load-critical-pause')
  } else if (serverLoadPercent >= policy.highServerLoadPercent) {
    headlessCaps.push(1)
    renderedCaps.push(1)
    headlessReasons.push('server-load-high-cap-one')
    renderedReasons.push('server-load-high-cap-one')
  } else {
    headlessReasons.push('server-load-within-policy')
    renderedReasons.push('server-load-within-policy')
  }

  return {
    limits: {
      headless: Math.max(0, Math.min(...headlessCaps)),
      rendered: Math.max(0, Math.min(...renderedCaps))
    },
    reasons: {
      headless: [...new Set(headlessReasons)],
      rendered: [...new Set(renderedReasons)]
    },
    measurements: {
      logicalCores,
      cpuUtilizationPercent,
      availableRamBytes,
      availableDiskBytes,
      gpuUtilizationPercent,
      availableVramBytes,
      serverLoadPercent
    }
  }
}

function readCpuTimes () {
  const cpus = os.cpus()
  const totals = cpus.map(cpu => {
    const time = cpu.times
    return {
      total: time.user + time.nice + time.sys + time.idle + time.irq,
      idle: time.idle
    }
  })
  return { logicalCores: cpus.length, totals }
}

function calculateCpuUtilization (previous, current) {
  if (!previous || previous.totals.length !== current.totals.length) return null
  let totalDelta = 0
  let idleDelta = 0
  for (let index = 0; index < current.totals.length; index++) {
    const total = current.totals[index].total - previous.totals[index].total
    const idle = current.totals[index].idle - previous.totals[index].idle
    if (!Number.isFinite(total) || !Number.isFinite(idle) || total < 0 || idle < 0) return null
    totalDelta += total
    idleDelta += idle
  }
  if (totalDelta <= 0) return null
  return Math.min(100, Math.max(0, (1 - idleDelta / totalDelta) * 100))
}

function existingDirectory (directory) {
  let current = path.resolve(directory)
  while (true) {
    try {
      if (fs.statSync(current).isDirectory()) return current
    } catch {}
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function createLocalResourceLimitProvider ({
  outputDir = process.cwd(),
  gpuReader,
  gpuDeviceIndex,
  gpuPollIntervalMs = DEFAULT_GPU_POLL_INTERVAL_MS,
  gpuStaleAfterMs = DEFAULT_GPU_STALE_AFTER_MS,
  serverLoadProvider,
  policy,
  now = Date.now
} = {}) {
  if (typeof outputDir !== 'string' || outputDir.length === 0) throw new TypeError('outputDir must be a non-empty path')
  if (gpuReader !== undefined && typeof gpuReader !== 'function') throw new TypeError('gpuReader must be a function')
  if (gpuDeviceIndex !== undefined && (!Number.isSafeInteger(gpuDeviceIndex) || gpuDeviceIndex < 0)) throw new TypeError('gpuDeviceIndex must be a non-negative integer')
  const readGpu = gpuReader || (() => readSystemGpuSnapshot({ deviceIndex: gpuDeviceIndex }))
  const pollInterval = positiveNumber(gpuPollIntervalMs, 'gpuPollIntervalMs', DEFAULT_GPU_POLL_INTERVAL_MS)
  const staleAfter = positiveNumber(gpuStaleAfterMs, 'gpuStaleAfterMs', DEFAULT_GPU_STALE_AFTER_MS)
  if (staleAfter < pollInterval) throw new TypeError('gpuStaleAfterMs must be at least gpuPollIntervalMs')
  if (typeof now !== 'function') throw new TypeError('now must be a function')
  if (serverLoadProvider !== undefined && typeof serverLoadProvider !== 'function') throw new TypeError('serverLoadProvider must be a function')
  let previousCpu = readCpuTimes()
  let gpuInFlight = false
  let gpuLastAttemptAtMs = null
  let gpuLastSuccessAtMs = null
  let gpuLastSuccess = null
  let gpuLastFailureReason = null

  function startGpuRefresh (sampleTimeMs) {
    if (gpuInFlight || (gpuLastAttemptAtMs !== null && sampleTimeMs - gpuLastAttemptAtMs < pollInterval)) return
    gpuInFlight = true
    gpuLastAttemptAtMs = sampleTimeMs

    const accept = gpu => {
      if (!gpu || gpu.available !== true) {
        gpuLastFailureReason = gpu && typeof gpu.reason === 'string' ? gpu.reason : 'gpu-query-unavailable'
        return
      }
      gpuLastSuccess = gpu
      gpuLastSuccessAtMs = now()
      gpuLastFailureReason = null
    }
    const reject = () => {
      gpuLastFailureReason = 'gpu-query-failed'
    }

    let result
    try {
      // The default reader starts an async child process and returns immediately.
      // Synchronous injected readers remain supported for simple integrations.
      result = readGpu()
    } catch {
      reject()
      gpuInFlight = false
      return
    }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(accept).catch(reject).finally(() => {
        gpuInFlight = false
      })
    } else {
      accept(result)
      gpuInFlight = false
    }
  }

  function gpuSnapshot (sampleTimeMs) {
    if (gpuLastSuccess) {
      const ageMs = Math.max(0, sampleTimeMs - gpuLastSuccessAtMs)
      if (ageMs <= staleAfter) return { ...gpuLastSuccess, status: 'fresh', ageMs }
      return { available: false, status: 'stale', reason: 'sample-stale', ageMs }
    }
    if (gpuInFlight) return { available: false, status: 'pending', reason: 'query-pending', ageMs: null }
    return { available: false, status: 'unavailable', reason: gpuLastFailureReason || 'query-not-started', ageMs: null }
  }

  return () => {
    const sampleTimeMs = now()
    startGpuRefresh(sampleTimeMs)
    const currentCpu = readCpuTimes()
    const cpuUtilizationPercent = calculateCpuUtilization(previousCpu, currentCpu)
    previousCpu = currentCpu

    const memory = { available: true, availableBytes: os.freemem(), totalBytes: os.totalmem() }
    let disk
    try {
      const diskRoot = existingDirectory(outputDir)
      if (!diskRoot) throw new Error('no-existing-directory')
      const stats = fs.statfsSync(diskRoot)
      disk = { available: true, availableBytes: stats.bavail * stats.bsize }
    } catch {
      disk = { available: false, reason: 'disk-query-failed' }
    }

    const gpu = gpuSnapshot(sampleTimeMs)

    let serverLoad = { available: false, reason: 'not-provided' }
    if (serverLoadProvider) {
      try {
        const load = finitePercent(serverLoadProvider())
        serverLoad = load === null
          ? { available: false, reason: 'provider-returned-no-valid-percent' }
          : { available: true, percent: load }
      } catch {
        serverLoad = { available: false, reason: 'provider-failed' }
      }
    }

    const gpuUtilizationPercent = finitePercent(gpu.utilizationPercent)
    const availableVramBytes = finiteNonNegative(gpu.freeVramBytes)
    const availableDiskBytes = disk.available ? finiteNonNegative(disk.availableBytes) : null
    const serverLoadPercent = serverLoad.available ? finitePercent(serverLoad.percent) : null
    const recommendation = recommendConcurrency({
      logicalCores: currentCpu.logicalCores,
      cpuUtilizationPercent,
      availableRamBytes: memory.availableBytes,
      availableDiskBytes,
      gpuUtilizationPercent,
      availableVramBytes,
      serverLoadPercent
    }, policy)

    return {
      limits: recommendation.limits,
      snapshot: {
        cpu: { logicalCores: currentCpu.logicalCores, utilizationPercent: cpuUtilizationPercent, available: true, reason: cpuUtilizationPercent === null ? 'baseline-not-ready' : null },
        memory,
        disk,
        gpu: gpu.available
          ? { available: true, status: gpu.status, ageMs: gpu.ageMs, scope: gpu.scope || 'system-wide', deviceIndex: gpu.deviceIndex ?? null, utilizationPercent: gpuUtilizationPercent, freeVramBytes: availableVramBytes, devices: gpu.devices }
          : { available: false, status: gpu.status, ageMs: gpu.ageMs, reason: gpu.reason || 'gpu-query-unavailable' },
        serverLoad,
        recommendation
      }
    }
  }
}

module.exports = {
  createLocalResourceLimitProvider,
  parseNvidiaSmiOutput,
  readSystemGpuSnapshot,
  summarizeGpuDevices,
  recommendConcurrency
}
