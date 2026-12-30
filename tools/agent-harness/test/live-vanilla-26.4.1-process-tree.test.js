'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const {
  aggregateJavaProcessUsage,
  assessRootIdentity,
  buildUnconfirmedServerCleanup,
  findUntrackedDescendants,
  normalizeProcessSnapshot,
  processIdentityMatches
} = require('../examples/live-vanilla-26.4.1-process-tree')

function identity (pid, parentPid, createdAt, name = 'java.exe', executablePath = null) {
  return { pid, parentPid, createdAt, name, executablePath }
}

test('Java process usage aggregates live tracked descendants and rejects reused PIDs', () => {
  const root = identity(120, 80, '20261230120000.0000000', 'java.exe', 'C:\\Java\\javapath\\java.exe')
  const runtime = identity(220, 120, '20261230120001.0000000', 'java.exe', 'C:\\Java\\bin\\java.exe')
  const helper = identity(320, 120, '20261230120002.0000000', 'worker.exe', 'C:\\Java\\bin\\worker.exe')
  const reusedRoot = { ...root, createdAt: '20261230120100.0000000' }
  const usage = aggregateJavaProcessUsage([root, runtime, helper], [
    { ...root, cpuSeconds: 0.05, workingSetBytes: 10_000_000, privateBytes: 2_000_000 },
    { ...runtime, cpuSeconds: 4.5, workingSetBytes: 700_000_000, privateBytes: 640_000_000 },
    { ...helper, cpuSeconds: 20, workingSetBytes: 900_000_000, privateBytes: 800_000_000 },
    { ...reusedRoot, cpuSeconds: 99, workingSetBytes: 1_000_000_000, privateBytes: 1_000_000_000 }
  ])

  assert.equal(usage.available, true)
  assert.equal(usage.expectedProcessCount, 2)
  assert.equal(usage.observedProcessCount, 2)
  assert.deepEqual(usage.processes.map(process => process.pid), [120, 220])
  assert.equal(usage.totalCpuSeconds, 4.55)
  assert.equal(usage.totalWorkingSetBytes, 710_000_000)
  assert.equal(usage.totalPrivateBytes, 642_000_000)

  const partial = aggregateJavaProcessUsage([root, runtime], [
    { ...root, cpuSeconds: 0.05, workingSetBytes: 10_000_000, privateBytes: 2_000_000 }
  ])
  assert.equal(partial.available, true)
  assert.equal(partial.expectedProcessCount, 2)
  assert.equal(partial.observedProcessCount, 1)
  assert.deepEqual(partial.missingProcesses, [{ pid: runtime.pid, createdAt: runtime.createdAt }])
})

test('root adoption requires the spawned PID, this runner as parent, and Java identity', () => {
  const row = identity(120, 80, '20261230120000.0000000', 'java.exe', 'F:\\Java\\bin\\java.exe')
  const input = {
    expectedPid: 120,
    runnerPid: 80,
    launchedAtMs: Date.UTC(2026, 11, 30, 12),
    captureWindowMs: 5000
  }

  assert.equal(assessRootIdentity(row, input).accepted, true)
  assert.match(assessRootIdentity({ ...row, parentPid: 81 }, input).reason, /parent PID/)
  assert.match(assessRootIdentity({ ...row, name: 'other.exe' }, input).reason, /java\.exe/)
  assert.match(assessRootIdentity({ ...row, executablePath: 'C:\\Temp\\other.exe' }, input).reason, /executable path/)
})

test('identity matching rejects a reused PID and a changed executable path', () => {
  const expected = identity(220, 120, '20261230120000.0000000', 'java.exe', 'F:\\Java\\bin\\java.exe')

  assert.equal(processIdentityMatches(expected, expected), true)
  assert.equal(processIdentityMatches({ ...expected, createdAt: '20261230120001.0000000' }, expected), false)
  assert.equal(processIdentityMatches({ ...expected, executablePath: 'C:\\Java\\bin\\java.exe' }, expected), false)
})

test('untracked descendants are found recursively under tracked PIDs whose processes exited', () => {
  const root = identity(100, 80, '20261230120000.0000000')
  const tracked = new Map([
    ['200:20261230120001.0000000', identity(200, 100, '20261230120001.0000000', 'java.exe')]
  ])
  const rows = [
    identity(300, 200, '20261230120002.0000000', 'worker.exe'),
    identity(400, 300, '20261230120003.0000000', 'helper.exe'),
    identity(500, 100, '20261230120004.0000000', 'direct-worker.exe')
  ]

  const found = findUntrackedDescendants(rows, root, tracked).sort((first, second) => first.pid - second.pid)
  assert.deepEqual(found.map(row => row.pid), [300, 400, 500])
  assert.deepEqual(found.map(row => row.parentTrackedPid), [200, 300, 100])
})

test('PID reuse beneath the server root is treated as an untracked recursive branch', () => {
  const root = identity(100, 80, '20261230120000.0000000')
  const oldChild = identity(200, 100, '20261230120001.0000000', 'java.exe')
  const tracked = new Map([['200:20261230120001.0000000', oldChild]])
  const rows = [
    identity(200, 100, '20261230120100.0000000', 'other.exe'),
    identity(300, 200, '20261230120101.0000000', 'nested.exe')
  ]

  const found = findUntrackedDescendants(rows, root, tracked)
  assert.deepEqual(found.map(row => row.pid), [200, 300])
})

test('unconfirmed server exit report preserves process-tree diagnostics and cleanup actions', () => {
  const diagnostics = {
    snapshotAttempts: 4,
    successfulSnapshots: 2,
    lastSnapshotError: 'process query timed out',
    rootIdentityAssessment: { accepted: false, reason: 'root not observed' }
  }
  const cleanupActions = [{ phase: 'direct-child-bounded-fallback', status: 'timed-out-closed' }]
  const result = buildUnconfirmedServerCleanup({
    pid: 123,
    error: 'Could not confirm exit of Vanilla server process 123',
    cleanupActions,
    diagnostics
  })

  assert.equal(result.stopped, false)
  assert.equal(result.pid, 123)
  assert.deepEqual(result.processTree, {
    confirmed: false,
    error: 'Could not confirm exit of Vanilla server process 123',
    actions: cleanupActions,
    diagnostics
  })
  assert.equal(result.processTree.diagnostics, diagnostics)
  assert.equal(result.processTreeActions, cleanupActions)
})

test('process snapshot normalization skips the Windows System Idle Process PID 0', () => {
  const rows = [
    identity(0, 0, '20261230120000.0000000', 'System Idle Process'),
    identity(420, 0, '20261230120100.1234567', 'java.exe', 'F:\\Java\\bin\\java.exe')
  ]

  assert.deepEqual(normalizeProcessSnapshot(rows), [
    {
      pid: 420,
      parentPid: 0,
      createdAt: '20261230120100.1234567',
      name: 'java.exe',
      executablePath: 'F:\\Java\\bin\\java.exe'
    }
  ])
})
