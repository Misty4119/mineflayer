'use strict'

function processIdentityKey (identity) {
  return `${identity.pid}:${identity.createdAt}`
}

function processCreationTimeMs (createdAt) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{7})$/.exec(createdAt)
  if (!match) return null
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7].slice(0, 3)))
}

function processIdentityMatches (row, identity) {
  if (!row || !identity || row.pid !== identity.pid || row.createdAt !== identity.createdAt) return false
  if (identity.parentPid != null && row.parentPid !== identity.parentPid) return false
  if (identity.name && String(row.name).toLowerCase() !== identity.name.toLowerCase()) return false
  if (identity.executablePath) {
    if (!row.executablePath || row.executablePath.toLowerCase() !== identity.executablePath.toLowerCase()) return false
  }
  return true
}

function aggregateJavaProcessUsage (expectedIdentities, observedRows) {
  const javaIdentities = []
  const identityByKey = new Map()
  for (const identity of expectedIdentities) {
    if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid <= 0) continue
    if (!/^javaw?\.exe$/i.test(String(identity.name || ''))) continue
    if (typeof identity.createdAt !== 'string' || !/^\d{14}\.\d{7}$/.test(identity.createdAt)) continue
    const key = processIdentityKey(identity)
    if (identityByKey.has(key)) continue
    identityByKey.set(key, identity)
    javaIdentities.push(identity)
  }

  const processes = []
  for (const row of observedRows) {
    const identity = identityByKey.get(processIdentityKey(row))
    if (!processIdentityMatches(row, identity)) continue
    const cpuSeconds = Number(row.cpuSeconds)
    const workingSetBytes = Number(row.workingSetBytes)
    const privateBytes = Number(row.privateBytes)
    if (![cpuSeconds, workingSetBytes, privateBytes].every(value => Number.isFinite(value) && value >= 0)) continue
    processes.push({
      pid: identity.pid,
      parentPid: identity.parentPid,
      createdAt: identity.createdAt,
      processName: row.name,
      executablePath: row.executablePath || null,
      cpuSeconds,
      workingSetBytes,
      privateBytes
    })
  }

  const observedKeys = new Set(processes.map(process => `${process.pid}:${process.createdAt}`))
  const missingProcesses = javaIdentities
    .filter(identity => !observedKeys.has(processIdentityKey(identity)))
    .map(identity => ({ pid: identity.pid, createdAt: identity.createdAt }))

  return {
    available: processes.length > 0,
    reason: processes.length > 0 ? null : javaIdentities.length === 0 ? 'No tracked Java process identities were available' : 'No live process matched a tracked Java identity',
    expectedProcessCount: javaIdentities.length,
    expectedProcesses: javaIdentities.map(identity => ({
      pid: identity.pid,
      parentPid: identity.parentPid,
      createdAt: identity.createdAt,
      name: identity.name,
      executablePath: identity.executablePath || null
    })),
    observedProcessCount: processes.length,
    missingProcesses,
    processes,
    totalCpuSeconds: processes.reduce((total, process) => total + process.cpuSeconds, 0),
    totalWorkingSetBytes: processes.reduce((total, process) => total + process.workingSetBytes, 0),
    totalPrivateBytes: processes.reduce((total, process) => total + process.privateBytes, 0)
  }
}

function normalizeProcessSnapshot (rows) {
  const processes = []
  for (const row of rows) {
    const pid = Number(row.pid)
    if (!Number.isSafeInteger(pid) || pid < 0) throw new Error('PowerShell returned an invalid process ID')
    if (pid === 0) continue

    const parentPid = Number(row.parentPid)
    if (!Number.isSafeInteger(parentPid) || parentPid < 0) throw new Error('PowerShell returned an invalid process ID')
    if (typeof row.createdAt !== 'string' || !/^\d{14}\.\d{7}$/.test(row.createdAt)) {
      throw new Error(`PowerShell returned an invalid process creation time for PID ${pid}`)
    }
    processes.push({
      pid,
      parentPid,
      createdAt: row.createdAt,
      name: String(row.name || ''),
      executablePath: String(row.executablePath || '') || null
    })
  }
  return processes
}

function assessRootIdentity (row, { expectedPid, runnerPid, launchedAtMs, captureWindowMs }) {
  const reject = reason => ({ accepted: false, reason })
  if (!row || row.pid !== expectedPid) return reject('process PID did not match the spawned child')
  if (row.parentPid !== runnerPid) return reject('process parent PID did not match this runner')
  if (String(row.name).toLowerCase() !== 'java.exe') return reject('process name was not java.exe')
  if (row.executablePath && !/(?:^|[\\/])java\.exe$/i.test(row.executablePath)) {
    return reject('process executable path did not end in java.exe')
  }
  const creationMs = processCreationTimeMs(row.createdAt)
  const launchDeltaMs = creationMs == null ? Infinity : Math.abs(creationMs - launchedAtMs)
  if (launchDeltaMs > captureWindowMs) return { ...reject('process creation time did not match the spawn window'), launchDeltaMs }
  return {
    accepted: true,
    launchDeltaMs,
    identity: {
      pid: row.pid,
      parentPid: row.parentPid,
      createdAt: row.createdAt,
      name: row.name,
      executablePath: row.executablePath || null
    }
  }
}

function findUntrackedDescendants (rows, rootIdentity, trackedDescendants) {
  const trackedByKey = new Map([[processIdentityKey(rootIdentity), rootIdentity]])
  const parentPids = new Set([rootIdentity.pid])
  for (const identity of trackedDescendants.values()) {
    trackedByKey.set(processIdentityKey(identity), identity)
    parentPids.add(identity.pid)
  }

  const rowsByParent = new Map()
  for (const row of rows) {
    if (!rowsByParent.has(row.parentPid)) rowsByParent.set(row.parentPid, [])
    rowsByParent.get(row.parentPid).push(row)
  }

  const queue = [...parentPids]
  const visitedParents = new Set()
  const untrackedByKey = new Map()
  while (queue.length) {
    const parentPid = queue.shift()
    if (visitedParents.has(parentPid)) continue
    visitedParents.add(parentPid)
    for (const row of rowsByParent.get(parentPid) || []) {
      const key = processIdentityKey(row)
      const trackedIdentity = trackedByKey.get(key)
      if (!processIdentityMatches(row, trackedIdentity)) {
        untrackedByKey.set(key, { ...row, parentTrackedPid: parentPid })
      }
      if (!visitedParents.has(row.pid)) queue.push(row.pid)
    }
  }
  return [...untrackedByKey.values()]
}

function buildUnconfirmedServerCleanup ({ pid, error, cleanupResult, cleanupActions = [], diagnostics = null }) {
  return {
    stopped: false,
    pid: pid ?? null,
    error,
    processTree: cleanupResult ?? {
      confirmed: false,
      error,
      actions: cleanupActions,
      diagnostics
    },
    processTreeActions: cleanupActions
  }
}

module.exports = {
  aggregateJavaProcessUsage,
  assessRootIdentity,
  buildUnconfirmedServerCleanup,
  findUntrackedDescendants,
  normalizeProcessSnapshot,
  processCreationTimeMs,
  processIdentityKey,
  processIdentityMatches
}
