'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const {
  aggregateRunState,
  aggregateVerifiedProcessTree,
  buildProcessTreeSnapshotScript,
  CASES,
  createRunId,
  currentGitSourceFingerprint,
  fingerprintPortableBundle,
  getMemorySnapshot,
  helpText,
  parseArgs,
  parseProcessTreeSnapshot,
  runInventoryWorkload,
  resolveBenchmarkPaths,
  serverProperties,
  sourceFingerprintsMatch,
  startServerMetricsMonitor,
  stopServer,
  summarizeMode,
  summarizeOverlap,
  summarizePairs,
  summarizeServerMetrics,
  waitForLoadedFloorBlock,
  waitForCraftOutcome,
  waitForSpawnEvent,
  waitForExit
} = require('../examples/live-vanilla-26.4.1-benchmark')

test('benchmark CLI accepts bounded trial counts and rejects unknown values', () => {
  assert.deepEqual(parseArgs([]), { trials: 5, help: false })
  assert.deepEqual(parseArgs(['--trials', '1']), { trials: 1, help: false })
  assert.deepEqual(parseArgs(['--trials=10', '--help']), { trials: 10, help: true })
  assert.throws(() => parseArgs(['--trials', '0']), /between 1 and 10/)
  assert.throws(() => parseArgs(['--trials', '11']), /between 1 and 10/)
  assert.throws(() => parseArgs(['--trials', '1.5']), /requires an integer/)
  assert.throws(() => parseArgs(['--other']), /unsupported argument/)
  assert.match(helpText(), /serial \(1 bot\) and parallel \(3 bot\) modes/)
})

test('benchmark cases use independent identities and workload kinds', () => {
  assert.equal(CASES.length, 3)
  assert.equal(new Set(CASES.map(spec => spec.identity)).size, 3)
  assert.deepEqual(CASES.map(spec => spec.workload), ['movement-world', 'inventory-craft', 'hud-packets'])
})

test('run id is timestamped, bounded, and contains no path characters', () => {
  const runId = createRunId(new Date('2026-12-30T02:03:04.567Z'), 42, 'abcdef123456')
  assert.equal(runId, '20261230020304567-42-abcdef123456')
  assert.match(runId, /^[A-Za-z0-9-]{1,64}$/)
})

test('benchmark paths inherit portable bundle defaults and E/F task-root overrides', () => {
  const repositoryRoot = path.win32.join('E:\\', 'qa', 'portable-bundle', 'project')
  const bundleRoot = path.win32.dirname(repositoryRoot)
  const bundleManifest = path.win32.join(bundleRoot, 'bundle-manifest.json')
  const portable = resolveBenchmarkPaths({
    env: {},
    repositoryRoot,
    existsSync: target => target === bundleManifest
  })
  assert.equal(portable.sourceKind, 'portable-bundle')
  assert.equal(portable.taskRoot, bundleRoot)
  assert.equal(portable.serverDirectory, path.win32.join(bundleRoot, 'servers', 'vanilla-26.4.1'))
  assert.equal(portable.runtimeRoot, path.win32.join(bundleRoot, 'agent-harness-runtime', 'serial-parallel-26.4.1'))

  const overridden = resolveBenchmarkPaths({
    env: {
      MINEFLAYER_AGENT_TASK_ROOT: 'E:\\Mineflayer-QA',
      MC_SERVER_JAR_DIR: 'F:\\Minecraft\\vanilla-26.4.1'
    },
    repositoryRoot,
    existsSync: () => false
  })
  assert.equal(overridden.taskRoot, 'E:\\Mineflayer-QA')
  assert.equal(overridden.serverDirectory, 'F:\\Minecraft\\vanilla-26.4.1')
  assert.throws(() => resolveBenchmarkPaths({
    env: { MINEFLAYER_AGENT_TASK_ROOT: 'C:\\Mineflayer-QA' },
    repositoryRoot,
    existsSync: () => false
  }), /E: or F:/)
})

test('source fingerprint records HEAD plus tracked and untracked worktree contents', async () => {
  const fingerprint = await currentGitSourceFingerprint()
  assert.equal(fingerprint.available, true)
  assert.ok(['git-worktree', 'portable-bundle'].includes(fingerprint.sourceType))
  assert.match(fingerprint.commit, /^[a-f0-9]{40}$/i)
  assert.equal(typeof fingerprint.dirty, 'boolean')
  if (fingerprint.sourceType === 'portable-bundle') assert.equal(fingerprint.changedFileCount, null)
  else assert.ok(Number.isSafeInteger(fingerprint.changedFileCount) && fingerprint.changedFileCount >= 0)
  assert.match(fingerprint.digest, /^[a-f0-9]{64}$/i)
  const dependencies = new Map(fingerprint.localDependencies.map(dependency => [dependency.name, dependency]))
  for (const name of ['minecraft-data', 'minecraft-protocol', 'prismarine-chunk', 'prismarine-item', 'prismarine-physics', 'protodef']) {
    const dependency = dependencies.get(name)
    assert.ok(dependency, `${name} must have a source and installed-package fingerprint`)
    assert.match(dependency.sourceCommit, /^[a-f0-9]{40}$/i)
    assert.match(dependency.sourceDigest, /^[a-f0-9]{64}$/i)
    assert.match(dependency.installedPackageDigest, /^[a-f0-9]{64}$/i)
    assert.ok(Number.isSafeInteger(dependency.installedFileCount) && dependency.installedFileCount > 0)
  }
})

test('portable bundle fingerprints verify source, lockfile, dependency tarballs, and installed packages', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-portable-fingerprint-'))
  const bundleRoot = path.join(tempRoot, 'bundle')
  const projectRoot = path.join(bundleRoot, 'project')
  const packagesRoot = path.join(bundleRoot, 'packages')
  const dependencyName = 'fingerprint-fixture'
  const dependencyTarball = path.join(packagesRoot, 'fingerprint-fixture-1.0.0.tgz')
  const packageJsonBytes = Buffer.from(JSON.stringify({
    name: 'mineflayer',
    version: '1.0.0',
    dependencies: {
      [dependencyName]: 'file:../packages/fingerprint-fixture-1.0.0.tgz',
      'minecraft-data': 'file:vendor/minecraft-data'
    }
  }))
  const lockBytes = Buffer.from('{"lockfileVersion":3}\n')
  const tarballBytes = Buffer.from('fixture tarball bytes')
  const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
  try {
    await fs.mkdir(path.join(projectRoot, 'src'), { recursive: true })
    await fs.mkdir(path.join(projectRoot, 'vendor', 'minecraft-data'), { recursive: true })
    await fs.mkdir(path.join(projectRoot, 'node_modules', dependencyName), { recursive: true })
    await fs.mkdir(path.join(projectRoot, 'node_modules', 'minecraft-data'), { recursive: true })
    await fs.mkdir(packagesRoot, { recursive: true })
    await fs.writeFile(path.join(projectRoot, 'package.json'), packageJsonBytes)
    await fs.writeFile(path.join(projectRoot, 'package-lock.json'), lockBytes)
    await fs.writeFile(path.join(projectRoot, 'src', 'index.js'), 'module.exports = true\n')
    await fs.writeFile(dependencyTarball, tarballBytes)
    await fs.writeFile(path.join(projectRoot, 'vendor', 'minecraft-data', 'package.json'), JSON.stringify({ name: 'minecraft-data', version: '1.0.0', main: 'index.js' }))
    await fs.writeFile(path.join(projectRoot, 'vendor', 'minecraft-data', 'index.js'), 'module.exports = {}\n')
    await fs.writeFile(path.join(projectRoot, 'node_modules', dependencyName, 'package.json'), JSON.stringify({ name: dependencyName, version: '1.0.0', main: 'index.js' }))
    await fs.writeFile(path.join(projectRoot, 'node_modules', dependencyName, 'index.js'), 'module.exports = true\n')
    await fs.writeFile(path.join(projectRoot, 'node_modules', 'minecraft-data', 'package.json'), JSON.stringify({ name: 'minecraft-data', version: '1.0.0', main: 'index.js' }))
    await fs.writeFile(path.join(projectRoot, 'node_modules', 'minecraft-data', 'index.js'), 'module.exports = {}\n')
    await fs.writeFile(path.join(bundleRoot, 'bundle-manifest.json'), JSON.stringify({
      format: 1,
      application: {
        name: 'mineflayer',
        version: '1.0.0',
        sourceCommit: 'a'.repeat(40),
        sourceDirty: true,
        projectPackageJsonSha256: sha256(packageJsonBytes)
      },
      packages: [{
        name: dependencyName,
        version: '1.0.0',
        file: path.basename(dependencyTarball),
        sha256: sha256(tarballBytes),
        sourceCommit: 'b'.repeat(40),
        sourceDirty: false
      }],
      lockSha256: sha256(lockBytes)
    }))

    const before = await fingerprintPortableBundle(projectRoot, bundleRoot)
    assert.equal(before.available, true)
    assert.equal(before.sourceType, 'portable-bundle')
    assert.equal(before.changedFileCount, null)
    assert.equal(before.localDependencies.length, 2)
    assert.equal(before.localDependencies.find(dependency => dependency.name === dependencyName).sourceDigest, sha256(tarballBytes))
    assert.equal(before.localDependencies.find(dependency => dependency.name === 'minecraft-data').sourceCommit, 'a'.repeat(40))
    await fs.writeFile(path.join(projectRoot, 'src', 'index.js'), 'module.exports = false\n')
    const after = await fingerprintPortableBundle(projectRoot, bundleRoot)
    assert.equal(sourceFingerprintsMatch(before, after), false)
    await fs.writeFile(dependencyTarball, Buffer.from('changed tarball bytes'))
    await assert.rejects(fingerprintPortableBundle(projectRoot, bundleRoot), /portable dependency tarball changed/)
    await fs.writeFile(dependencyTarball, tarballBytes)
    const externalPackageRoot = path.join(tempRoot, 'external-package')
    await fs.mkdir(externalPackageRoot, { recursive: true })
    await fs.writeFile(path.join(externalPackageRoot, 'package.json'), JSON.stringify({ name: dependencyName, version: '1.0.0', main: 'index.js' }))
    await fs.writeFile(path.join(externalPackageRoot, 'index.js'), 'module.exports = true\n')
    await fs.rm(path.join(projectRoot, 'node_modules', dependencyName), { recursive: true, force: true })
    await fs.symlink(externalPackageRoot, path.join(projectRoot, 'node_modules', dependencyName), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(fingerprintPortableBundle(projectRoot, bundleRoot), /installed dependency path escaped portable bundle/)
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('source provenance must match before and after measured execution', () => {
  const before = { available: true, commit: 'a'.repeat(40), digest: 'b'.repeat(64) }
  assert.equal(sourceFingerprintsMatch(before, { ...before }), true)
  assert.equal(sourceFingerprintsMatch(before, { ...before, digest: 'c'.repeat(64) }), false)
  assert.equal(sourceFingerprintsMatch(before, { ...before, commit: 'd'.repeat(40) }), false)
  assert.equal(sourceFingerprintsMatch(before, { ...before, available: false }), false)
  assert.equal(sourceFingerprintsMatch(null, before), false)
})

test('Node and host metric snapshot contains memory, CPU and capacity values', () => {
  const snapshot = getMemorySnapshot()
  for (const key of ['rssBytes', 'heapUsedBytes', 'nodeUserCpuMicros', 'nodeSystemCpuMicros', 'hostFreeMemoryBytes', 'hostTotalMemoryBytes', 'logicalCpuCount']) {
    assert.ok(Number.isFinite(snapshot[key]) && snapshot[key] >= 0, `${key} must be a non-negative number`)
  }
  assert.ok(snapshot.hostTotalMemoryBytes >= snapshot.hostFreeMemoryBytes)
})

test('server configuration is loopback-only and uses the isolated offline benchmark settings', () => {
  const properties = serverProperties(25565)
  assert.match(properties, /server-ip=127\.0\.0\.1/)
  assert.match(properties, /server-port=25565/)
  assert.match(properties, /online-mode=false/)
  assert.match(properties, /level-type=minecraft:flat/)
  assert.match(properties, /enable-rcon=false/)
  assert.match(properties, /enable-query=false/)
})

test('warmup waits for the server chunk to expose the floor block after spawn', async () => {
  let reads = 0
  const expectedBlock = { name: 'grass_block' }
  const bot = {
    entity: {
      position: {
        x: 0.5,
        y: -60,
        z: 0.5,
        offset (x, y, z) { return { x: this.x + x, y: this.y + y, z: this.z + z } }
      }
    },
    blockAt (position, extra) {
      assert.deepEqual(position, { x: 0.5, y: -61, z: 0.5 })
      assert.equal(extra, false)
      reads++
      return reads < 3 ? null : expectedBlock
    }
  }

  assert.equal(await waitForLoadedFloorBlock(bot, null, 500), expectedBlock)
  assert.equal(reads, 3)
})

test('inventory workload resolves a recipe only after each server grant', async () => {
  const recipe = { id: 'crafting-table-recipe' }
  const inventory = new Map([[1, 0], [2, 0]])
  let recipeQueries = 0
  let syncCount = 0
  const bot = {
    registry: { itemsByName: { oak_planks: { id: 1 }, crafting_table: { id: 2 } } },
    entity: { position: { x: 8.5, z: 0.5 } },
    inventory: { count: id => inventory.get(id) || 0, selectedItem: null },
    async _syncWindow (window) {
      assert.equal(window, bot.inventory)
      syncCount++
    },
    recipesFor (itemId) {
      assert.equal(itemId, 2)
      recipeQueries++
      return inventory.get(1) >= 4 ? [recipe] : []
    },
    craft (selectedRecipe, amount) {
      assert.equal(selectedRecipe, recipe)
      assert.equal(amount, 1)
      inventory.set(1, inventory.get(1) - 4)
      setTimeout(() => inventory.set(2, inventory.get(2) + 1), 20)
    }
  }
  const server = {
    sendCommand (command) {
      if (command.startsWith('clear ')) {
        inventory.set(1, 0)
        inventory.set(2, 0)
      } else if (command.startsWith('give ')) {
        inventory.set(1, inventory.get(1) + 4)
      }
    }
  }

  const result = await runInventoryWorkload(bot, { workload: 'inventory-craft', laneX: 8.5 }, server, { signal: new AbortController().signal })

  assert.equal(recipeQueries, 8)
  assert.equal(syncCount, 9)
  assert.equal(result.craftCount, 8)
  assert.equal(result.syncCount, 9)
  assert.equal(result.craftSyncCount, 8)
  assert.equal(result.outputCount, 8)
  assert.equal(result.operationCount, 26)
})

test('craft outcome gate requires both the expected output and complete input consumption', async () => {
  const inventory = new Map([[1, 4], [2, 1]])
  const bot = {
    registry: { itemsByName: { oak_planks: { id: 1 }, crafting_table: { id: 2 } } },
    inventory: { count: id => inventory.get(id) || 0, selectedItem: null }
  }

  await assert.rejects(waitForCraftOutcome(bot, 1, null, 20), /verify output and input consumption.*observed=.*craftingTables.*oakPlanks.*cursor/)
  inventory.set(1, 0)
  await waitForCraftOutcome(bot, 1, null, 20)
  inventory.set(2, 2)
  await assert.rejects(waitForCraftOutcome(bot, 1, null, 20), /verify output and input consumption/)
  inventory.set(2, 1)
  bot.inventory.selectedItem = { type: 1, count: 2 }
  await assert.rejects(waitForCraftOutcome(bot, 1, null, 20), /oakPlanks":2/)
})

test('overlap summary counts half-open intervals and pairwise overlap', () => {
  const overlap = summarizeOverlap([
    { id: 'first', startedAt: '2026-12-30T00:00:00.000Z', endedAt: '2026-12-30T00:00:02.000Z' },
    { id: 'second', startedAt: '2026-12-30T00:00:01.000Z', endedAt: '2026-12-30T00:00:03.000Z' },
    { id: 'third', startedAt: '2026-12-30T00:00:03.000Z', endedAt: '2026-12-30T00:00:04.000Z' }
  ])

  assert.equal(overlap.caseCount, 3)
  assert.equal(overlap.maximumConcurrency, 2)
  assert.equal(overlap.pairwiseOverlapMs, 1000)
  assert.equal(overlap.wallDurationMs, 4000)
})

test('mode summary separates actual starts from resource gate admissions and records queue/run metrics', () => {
  const startedAt = '2026-12-30T00:00:01.000Z'
  const endedAt = '2026-12-30T00:00:03.000Z'
  const queuedAt = '2026-12-30T00:00:00.500Z'
  const managerResults = [
    {
      id: 'movement-world',
      identity: 'BenchMover',
      state: 'passed',
      startedAt,
      endedAt,
      result: { operationCount: 12 },
      resourceAdmissions: [{ effectiveLimit: 3 }],
      resourceWaitCount: 0,
      resourceProviderFailures: 0,
      resourceStatus: { status: 'admitted' },
      error: null
    },
    {
      id: 'inventory-craft',
      identity: 'BenchCrafter',
      state: 'passed',
      startedAt: '2026-12-30T00:00:01.500Z',
      endedAt: '2026-12-30T00:00:02.500Z',
      result: { operationCount: 3 },
      resourceAdmissions: [{ effectiveLimit: 3 }],
      resourceWaitCount: 1,
      resourceProviderFailures: 0,
      resourceStatus: { status: 'admitted' },
      error: null
    },
    {
      id: 'hud-packets',
      identity: 'BenchHud',
      state: 'cancelled',
      startedAt: null,
      endedAt,
      result: null,
      resourceAdmissions: [],
      resourceWaitCount: 2,
      resourceProviderFailures: 1,
      resourceStatus: { status: 'queued' },
      error: { message: 'cancelled' }
    }
  ]

  const summary = summarizeMode(
    'parallel', 1, managerResults,
    '2026-12-30T00:00:00.000Z', queuedAt, endedAt,
    { rssBytes: 100 }, { rssBytes: 200 }, [], 3
  )

  assert.equal(summary.state, 'partial')
  assert.equal(summary.elapsedMs, 3000)
  assert.equal(summary.operationCount, 15)
  assert.equal(summary.resourceAdmissionCount, 2)
  assert.equal(summary.resourceGateAdmissionCount, 2)
  assert.equal(summary.resourceWaitCount, 3)
  assert.equal(summary.overlap.maximumConcurrency, 2)
  assert.equal(summary.cases[0].queueWaitMs, 500)
  assert.equal(summary.cases[2].queueWaitMs, null)
  assert.equal(summary.serverPeakWorkingSetBytes, null)
  assert.equal(summary.serverPeakCpuPercentOfHost, null)
  assert.equal(summary.serverMetricGate.state, 'partial')
  assert.deepEqual(summary.serverMetricGate.reasons, [
    'insufficient-server-memory-samples',
    'no-in-mode-server-cpu-interval'
  ])
  assert.deepEqual(summary.nodeCpuDeltaMs, { user: null, system: null })
})

test('mode summary requires complete process-tree memory and CPU samples and reads aggregate field names', () => {
  const passedCases = CASES.map((spec, index) => ({
    id: spec.id,
    identity: spec.identity,
    state: 'passed',
    startedAt: `2026-12-30T00:00:0${index + 1}.000Z`,
    endedAt: `2026-12-30T00:00:0${index + 2}.000Z`,
    result: { operationCount: 2 },
    resourceAdmissions: [{ effectiveLimit: 3 }],
    resourceWaitCount: 0,
    resourceProviderFailures: 0,
    error: null
  }))
  const metrics = [
    {
      at: '2026-12-30T00:00:01.500Z',
      available: true,
      scope: 'verified-spawned-java-process-tree',
      rootIdentityVerified: true,
      expectedProcessCount: 2,
      observedProcessCount: 2,
      totalWorkingSetBytes: 700,
      totalPrivateBytes: 600,
      intervalStartAt: '2026-12-30T00:00:01.100Z',
      intervalEndAt: '2026-12-30T00:00:01.500Z',
      cpuPercentOfHost: 12
    },
    {
      at: '2026-12-30T00:00:03.500Z',
      available: true,
      scope: 'verified-spawned-java-process-tree',
      rootIdentityVerified: true,
      expectedProcessCount: 2,
      observedProcessCount: 2,
      totalWorkingSetBytes: 900,
      totalPrivateBytes: 800,
      intervalStartAt: '2026-12-30T00:00:03.000Z',
      intervalEndAt: '2026-12-30T00:00:03.500Z',
      cpuPercentOfHost: 24
    }
  ]
  const summary = summarizeMode(
    'parallel', 1, passedCases,
    '2026-12-30T00:00:01.000Z', '2026-12-30T00:00:01.000Z', '2026-12-30T00:00:04.000Z',
    { nodeUserCpuMicros: 1, nodeSystemCpuMicros: 1 }, { nodeUserCpuMicros: 2, nodeSystemCpuMicros: 2 }, metrics, 3
  )

  assert.equal(summary.state, 'passed')
  assert.equal(summary.serverMetricGate.state, 'passed')
  assert.deepEqual(summary.serverMetricGate.reasons, [])
  assert.equal(summary.serverPeakWorkingSetBytes, 900)
  assert.equal(summary.serverPeakPrivateBytes, 800)
  assert.equal(summary.serverCpuIntervalSampleCount, 2)
})

test('paired mode summary reports elapsed deltas, actual concurrency, and evidence paths', () => {
  const modes = summarizePairs([
    {
      trial: 2,
      mode: 'parallel',
      state: 'passed',
      elapsedMs: 7000,
      actualAdmissionCount: 3,
      resourceAdmissionCount: 3,
      overlap: { caseCount: 3, maximumConcurrency: 3, pairwiseOverlapMs: 2000 },
      evidencePath: 'F:\\evidence\\trial-2-parallel'
    },
    {
      trial: 2,
      mode: 'serial',
      state: 'passed',
      elapsedMs: 10000,
      actualAdmissionCount: 3,
      resourceAdmissionCount: 3,
      overlap: { caseCount: 3, maximumConcurrency: 1, pairwiseOverlapMs: 0 },
      evidencePath: 'F:\\evidence\\trial-2-serial'
    }
  ])

  assert.equal(modes.length, 1)
  assert.equal(modes[0].state, 'passed')
  assert.equal(modes[0].comparable, true)
  assert.equal(modes[0].comparisonReason, 'paired-trial-comparable')
  assert.equal(modes[0].parallelDurationDeltaMs, -3000)
  assert.equal(modes[0].parallelImprovementPercent, 30)
  assert.equal(modes[0].serialMaxConcurrency, 1)
  assert.equal(modes[0].parallelMaxConcurrency, 3)
  assert.equal(modes[0].serialEvidencePath, 'F:\\evidence\\trial-2-serial')
})

test('paired trial preserves observed timing but suppresses improvement without three-way overlap', () => {
  const pair = summarizePairs([
    {
      trial: 1,
      mode: 'serial',
      state: 'passed',
      elapsedMs: 10000,
      actualAdmissionCount: 3,
      overlap: { caseCount: 3, maximumConcurrency: 1, pairwiseOverlapMs: 0 }
    },
    {
      trial: 1,
      mode: 'parallel',
      state: 'passed',
      elapsedMs: 7000,
      actualAdmissionCount: 3,
      overlap: { caseCount: 3, maximumConcurrency: 2, pairwiseOverlapMs: 500 }
    }
  ])[0]

  assert.equal(pair.comparable, false)
  assert.equal(pair.comparisonReason, 'parallel-target-overlap-not-reached')
  assert.equal(pair.parallelDurationDeltaMs, -3000)
  assert.equal(pair.parallelImprovementPercent, null)
  assert.equal(pair.parallelAdmissions, 3)
  assert.equal(pair.parallelMaxConcurrency, 2)
})

test('paired trial requires all three parallel cases to start before comparison', () => {
  const pair = summarizePairs([
    {
      trial: 1,
      mode: 'serial',
      state: 'passed',
      elapsedMs: 10000,
      actualAdmissionCount: 3,
      overlap: { caseCount: 3, maximumConcurrency: 1, pairwiseOverlapMs: 0 }
    },
    {
      trial: 1,
      mode: 'parallel',
      state: 'partial',
      elapsedMs: 7000,
      actualAdmissionCount: 2,
      overlap: { caseCount: 2, maximumConcurrency: 2, pairwiseOverlapMs: 500 }
    }
  ])[0]

  assert.equal(pair.comparable, false)
  assert.equal(pair.comparisonReason, 'parallel-cases-did-not-all-start')
  assert.equal(pair.parallelDurationDeltaMs, -3000)
  assert.equal(pair.parallelImprovementPercent, null)
  assert.equal(pair.parallelAdmissions, 2)
})

test('top-level run state requires every requested pair to be comparable and passed', () => {
  const serverCleanup = {
    stopped: true,
    processTree: { confirmed: true, trackedDescendantsExited: true, untrackedDescendants: 0 }
  }
  const sourceFingerprint = { available: true, commit: 'a'.repeat(40), digest: 'b'.repeat(64) }
  const modeResults = [
    { mode: 'serial', state: 'passed', serverMetricGate: { state: 'passed' } },
    { mode: 'parallel', state: 'passed', serverMetricGate: { state: 'passed' } }
  ]
  const notComparable = [{ trial: 1, state: 'partial', comparable: false }]
  const comparable = [{ trial: 1, state: 'passed', comparable: true }]

  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: notComparable, serverCleanup, sourceFingerprint, sourceFingerprintStable: true }), 'partial')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, serverCleanup, sourceFingerprint, sourceFingerprintStable: true }), 'passed')
  assert.equal(aggregateRunState({
    trialCount: 1,
    modeResults: [{ mode: 'serial', state: 'passed', serverMetricGate: { state: 'partial' } }, modeResults[1]],
    pairedTrials: comparable,
    serverCleanup,
    sourceFingerprint,
    sourceFingerprintStable: true
  }), 'partial')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, serverCleanup, sourceFingerprint: { available: false }, sourceFingerprintStable: true }), 'partial')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, serverCleanup, sourceFingerprint }), 'partial')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults: modeResults.slice(0, 1), pairedTrials: comparable, serverCleanup, sourceFingerprint, sourceFingerprintStable: true }), 'partial')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, runError: { message: 'server error' }, serverCleanup, sourceFingerprint, sourceFingerprintStable: true }), 'failed')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, serverCleanup: { stopped: false }, sourceFingerprint, sourceFingerprintStable: true }), 'failed')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, sourceFingerprint, sourceFingerprintStable: true }), 'failed')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, serverCleanup, sourceFingerprint, sourceFingerprintStable: false }), 'partial')
  assert.equal(aggregateRunState({ trialCount: 1, modeResults, pairedTrials: comparable, serverCleanup: { ...serverCleanup, processTree: null }, sourceFingerprint, sourceFingerprintStable: true }), 'failed')
})

test('process tree snapshot query contains bounded identity fields and no command lines', () => {
  const script = buildProcessTreeSnapshotScript(100, [110, 120, 110])
  assert.match(script, /CreationDate/)
  assert.match(script, /ParentProcessId/)
  assert.match(script, /ExecutablePath/)
  assert.match(script, /Get-Process -Id/)
  assert.doesNotMatch(script, /CommandLine/i)
  assert.throws(() => buildProcessTreeSnapshotScript(0), /positive safe integer/)
  assert.throws(() => buildProcessTreeSnapshotScript(100, ['101']), /positive safe integers/)
})

test('process tree parser validates rows and reports bounded-tree overflow', () => {
  const parsed = parseProcessTreeSnapshot(JSON.stringify({
    overflow: false,
    rows: [{
      pid: 100,
      parentPid: process.pid,
      createdAt: '20261230120000.0000000',
      name: 'java.exe',
      executablePath: 'F:\\Java\\bin\\java.exe',
      metricsAvailable: true,
      cpuSeconds: 1.25,
      workingSetBytes: 1000000,
      privateBytes: 800000
    }]
  }))
  assert.equal(parsed.available, true)
  assert.equal(parsed.rows[0].metricsAvailable, true)
  assert.equal(parsed.rows[0].cpuSeconds, 1.25)
  assert.equal(parseProcessTreeSnapshot('{invalid').reason, 'invalid-process-tree-json')
  assert.equal(parseProcessTreeSnapshot(JSON.stringify({ overflow: true, rows: [] })).reason, 'process-tree-limit-exceeded')
  assert.equal(parseProcessTreeSnapshot(JSON.stringify({ rows: [{ pid: 100 }] })).reason, 'invalid-process-tree-row')
})

test('verified process tree aggregates Java root and nested Java child while ignoring unrelated processes', () => {
  const launchedAtMs = Date.UTC(2026, 11, 30, 12, 0, 0)
  const parsed = parseProcessTreeSnapshot(JSON.stringify({
    overflow: false,
    rows: [
      { pid: 100, parentPid: process.pid, createdAt: '20261230120000.0000000', name: 'java.exe', executablePath: 'F:\\Java\\bin\\java.exe', metricsAvailable: true, cpuSeconds: 0.5, workingSetBytes: 10000000, privateBytes: 8000000 },
      { pid: 110, parentPid: 100, createdAt: '20261230120001.0000000', name: 'java-launcher-helper.exe', executablePath: 'F:\\Java\\bin\\helper.exe', metricsAvailable: false },
      { pid: 120, parentPid: 110, createdAt: '20261230120002.0000000', name: 'java.exe', executablePath: 'F:\\Java\\bin\\java.exe', metricsAvailable: true, cpuSeconds: 4.5, workingSetBytes: 700000000, privateBytes: 640000000 },
      { pid: 999, parentPid: process.pid, createdAt: '20261230120003.0000000', name: 'java.exe', executablePath: 'C:\\Java\\bin\\java.exe', metricsAvailable: true, cpuSeconds: 99, workingSetBytes: 900000000, privateBytes: 800000000 }
    ]
  }))
  const result = aggregateVerifiedProcessTree(parsed.rows, {
    rootPid: 100,
    runnerPid: process.pid,
    launchedAtMs,
    captureWindowMs: 5000
  })

  assert.equal(result.available, true)
  assert.equal(result.scope, 'verified-spawned-java-process-tree')
  assert.equal(result.rootIdentityVerified, true)
  assert.equal(result.rootCurrentlyMatched, true)
  assert.equal(result.trackedProcessCount, 3)
  assert.equal(result.expectedProcessCount, 2)
  assert.equal(result.observedProcessCount, 2)
  assert.equal(result.totalCpuSeconds, 5)
  assert.equal(result.totalWorkingSetBytes, 710000000)
  assert.equal(result.totalPrivateBytes, 648000000)
  assert.deepEqual(result.processes.map(item => item.pid), [100, 120])
})

test('process tree rejects a root outside the runner spawn window and ignores a reused root PID', () => {
  const launchedAtMs = Date.UTC(2026, 11, 30, 12, 0, 0)
  const root = {
    pid: 100,
    parentPid: process.pid,
    createdAt: '20261230120000.0000000',
    name: 'java.exe',
    executablePath: 'F:\\Java\\bin\\java.exe',
    metricsAvailable: true,
    cpuSeconds: 0.5,
    workingSetBytes: 10000000,
    privateBytes: 8000000
  }
  const child = {
    pid: 120,
    parentPid: 100,
    createdAt: '20261230120002.0000000',
    name: 'java.exe',
    executablePath: 'F:\\Java\\bin\\java.exe',
    metricsAvailable: true,
    cpuSeconds: 4.5,
    workingSetBytes: 700000000,
    privateBytes: 640000000
  }
  const rejected = aggregateVerifiedProcessTree([{
    ...root,
    createdAt: '20261230120100.0000000'
  }, child], { rootPid: 100, runnerPid: process.pid, launchedAtMs })
  assert.equal(rejected.available, false)
  assert.equal(rejected.rootIdentityVerified, false)
  assert.equal(rejected.expectedProcessCount, 0)

  const adopted = aggregateVerifiedProcessTree([root, child], { rootPid: 100, runnerPid: process.pid, launchedAtMs })
  const reusedRoot = {
    ...root,
    createdAt: '20261230120100.0000000',
    executablePath: 'C:\\Java\\bin\\java.exe'
  }
  const afterRootExit = aggregateVerifiedProcessTree([reusedRoot, child], {
    rootPid: 100,
    runnerPid: process.pid,
    launchedAtMs,
    rootIdentity: adopted.rootIdentity,
    descendants: adopted.descendants
  })
  assert.equal(afterRootExit.rootIdentityVerified, true)
  assert.equal(afterRootExit.rootCurrentlyMatched, false)
  assert.equal(afterRootExit.rootIdentityStatus, 'root-identity-conflict')
  assert.equal(afterRootExit.available, true)
  assert.equal(afterRootExit.expectedProcessCount, 1)
  assert.equal(afterRootExit.observedProcessCount, 1)
  assert.equal(afterRootExit.totalWorkingSetBytes, 700000000)
})

test('waitForExit resolves immediately when a child never acquired a process id', async () => {
  const child = new EventEmitter()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null

  const started = Date.now()
  assert.equal(await waitForExit(child, 60_000), true)
  assert.ok(Date.now() - started < 100)
})

test('server metric startup waits for the ChildProcess spawn event before its first capture', async () => {
  const child = new EventEmitter()
  child.pid = undefined
  const server = { child, spawnStatus: 'pending' }

  const waiting = waitForSpawnEvent(server, 1000)
  setImmediate(() => {
    child.pid = 4321
    server.spawnStatus = 'spawned'
    child.emit('spawn')
  })
  await waiting

  assert.equal(child.listenerCount('spawn'), 0)
  assert.equal(child.listenerCount('error'), 0)
  assert.equal(child.listenerCount('close'), 0)
})

test('waitForExit treats close as confirmed process termination', async () => {
  const child = new EventEmitter()
  child.pid = 4321
  child.exitCode = null
  child.signalCode = null

  const waiting = waitForExit(child, 60_000)
  child.emit('close', 0, null)
  assert.equal(await waiting, true)
  assert.equal(child.listenerCount('close'), 0)
})

test('server teardown confirms spawn failure without waiting for exit timeouts', async () => {
  const child = new EventEmitter()
  child.pid = undefined
  child.exitCode = null
  child.signalCode = null
  let outputCleaned = false

  const started = Date.now()
  const result = await stopServer({
    child,
    pid: null,
    spawnStatus: 'failed',
    spawnError: { name: 'Error', message: 'spawn failed' },
    outputCleanup: () => { outputCleaned = true }
  })

  assert.equal(result.stopped, true)
  assert.equal(result.reason, 'spawn-failed')
  assert.equal(outputCleaned, true)
  assert.ok(Date.now() - started < 100)
})

test('server teardown accepts a close event as completion without forced termination', async () => {
  const child = new EventEmitter()
  child.pid = 4321
  child.exitCode = null
  child.signalCode = null
  child.stdin = { writable: false }
  let outputCleaned = false
  const server = {
    child,
    pid: 4321,
    launchedAtMs: Date.now(),
    processTree: {
      rootIdentity: { pid: 4321, parentPid: process.pid, createdAt: '20261230000000.0000000', name: 'java.exe', executablePath: 'F:\\Java\\bin\\java.exe' },
      descendants: new Map(),
      snapshotErrors: [],
      cleanupActions: [],
      exitCleanupPromise: Promise.resolve({ confirmed: true, rootPid: 4321, observedDescendants: 0, untrackedDescendants: 0, actions: [] })
    },
    outputCleanup: () => { outputCleaned = true }
  }

  const stopping = stopServer(server)
  setImmediate(() => {
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  })
  const result = await stopping

  assert.equal(result.stopped, true)
  assert.equal(result.processTree.confirmed, true)
  assert.equal(outputCleaned, true)
})

test('server metrics timestamp completion after asynchronous queries and retain sample intervals', async () => {
  let clock = Date.parse('2026-12-30T00:00:00.000Z')
  let reads = 0
  const monitor = startServerMetricsMonitor({ pid: 4321 }, {
    now: () => clock,
    async readMetrics () {
      await Promise.resolve()
      clock += 500
      reads++
      const processes = [
        {
          pid: 4321,
          parentPid: process.pid,
          createdAt: '20261230000000.0000000',
          processName: 'java.exe',
          cpuSeconds: reads / 2,
          workingSetBytes: 1000 + reads,
          privateBytes: 800 + reads
        },
        {
          pid: 4322,
          parentPid: 4321,
          createdAt: '20261230000001.0000000',
          processName: 'java.exe',
          cpuSeconds: reads,
          workingSetBytes: 2000 + reads,
          privateBytes: 1800 + reads
        }
      ]
      return {
        available: true,
        processUsageAvailable: true,
        scope: 'verified-spawned-java-process-tree',
        rootIdentityVerified: true,
        rootCurrentlyMatched: true,
        trackedProcessCount: 2,
        expectedProcessCount: 2,
        observedProcessCount: 2,
        missingProcessCount: 0,
        processes,
        totalCpuSeconds: processes.reduce((sum, item) => sum + item.cpuSeconds, 0),
        totalWorkingSetBytes: processes.reduce((sum, item) => sum + item.workingSetBytes, 0),
        totalPrivateBytes: processes.reduce((sum, item) => sum + item.privateBytes, 0)
      }
    }
  })

  await monitor.start()
  await monitor.sampleNow()
  await monitor.stop()

  assert.equal(monitor.samples.length, 2)
  assert.equal(monitor.samples[0].queryStartedAt, '2026-12-30T00:00:00.000Z')
  assert.equal(monitor.samples[0].queryEndedAt, '2026-12-30T00:00:00.500Z')
  assert.equal(monitor.samples[0].at, monitor.samples[0].queryEndedAt)
  assert.equal(monitor.samples[1].intervalStartAt, monitor.samples[0].at)
  assert.equal(monitor.samples[1].intervalEndAt, monitor.samples[1].at)
  assert.ok(Number.isFinite(monitor.samples[1].cpuPercentOfHost))
  assert.equal(monitor.samples[1].expectedProcessCount, 2)
  assert.equal(monitor.samples[1].observedProcessCount, 2)
  assert.equal(monitor.serverLoadPercent, Math.min(100, (3 / os.cpus().length) * 100))
})

test('server metric monitor serializes explicit and scheduled samples', async () => {
  let activeReads = 0
  let maximumActiveReads = 0
  let reads = 0
  const monitor = startServerMetricsMonitor({ pid: 4321 }, {
    async readMetrics () {
      activeReads++
      maximumActiveReads = Math.max(maximumActiveReads, activeReads)
      await new Promise(resolve => setTimeout(resolve, 10))
      activeReads--
      reads++
      return {
        available: true,
        scope: 'verified-spawned-java-process-tree',
        rootIdentityVerified: true,
        rootCurrentlyMatched: true,
        trackedProcessCount: 1,
        expectedProcessCount: 1,
        observedProcessCount: 1,
        processes: [{
          pid: 4321,
          parentPid: process.pid,
          createdAt: '20261230000000.0000000',
          processName: 'java.exe',
          cpuSeconds: reads / 2,
          workingSetBytes: 1000 + reads,
          privateBytes: 800 + reads
        }],
        totalCpuSeconds: reads / 2,
        totalWorkingSetBytes: 1000 + reads,
        totalPrivateBytes: 800 + reads
      }
    }
  })

  await monitor.start()
  await Promise.all([monitor.sampleNow(), monitor.sampleNow()])
  const stopped = await monitor.stop()

  assert.equal(maximumActiveReads, 1)
  assert.equal(reads, 3)
  assert.equal(stopped.sampleErrorCount, 0)
})

test('per-mode server CPU peaks exclude intervals crossing either mode boundary', () => {
  const metrics = summarizeServerMetrics(
    '2026-12-30T00:00:10.000Z',
    '2026-12-30T00:00:20.000Z',
    [
      { at: '2026-12-30T00:00:12.000Z', available: true, scope: 'verified-spawned-java-process-tree', rootIdentityVerified: true, rootCurrentlyMatched: true, trackedProcessCount: 3, expectedProcessCount: 2, observedProcessCount: 2, workingSetBytes: 100, privateBytes: 90, intervalStartAt: '2026-12-30T00:00:08.000Z', intervalEndAt: '2026-12-30T00:00:12.000Z', cpuPercentOfHost: 90 },
      { at: '2026-12-30T00:00:16.000Z', available: true, scope: 'verified-spawned-java-process-tree', rootIdentityVerified: true, rootCurrentlyMatched: true, trackedProcessCount: 3, expectedProcessCount: 2, observedProcessCount: 2, workingSetBytes: 200, privateBytes: 180, intervalStartAt: '2026-12-30T00:00:13.000Z', intervalEndAt: '2026-12-30T00:00:16.000Z', cpuPercentOfHost: 35 },
      { at: '2026-12-30T00:00:19.000Z', available: true, scope: 'verified-spawned-java-process-tree', rootIdentityVerified: true, rootCurrentlyMatched: false, trackedProcessCount: 2, expectedProcessCount: 1, observedProcessCount: 1, workingSetBytes: 300, privateBytes: 270, intervalStartAt: '2026-12-30T00:00:18.000Z', intervalEndAt: '2026-12-30T00:00:22.000Z', cpuPercentOfHost: 99 }
    ]
  )

  assert.equal(metrics.serverMetricSampleCount, 3)
  assert.equal(metrics.serverMetricAvailableSamples, 3)
  assert.deepEqual(metrics.serverProcessScopes, ['verified-spawned-java-process-tree'])
  assert.equal(metrics.serverRootCurrentlyMatchedSamples, 2)
  assert.equal(metrics.serverExpectedJavaProcessCountMax, 2)
  assert.equal(metrics.serverObservedJavaProcessCountMax, 2)
  assert.equal(metrics.serverTrackedProcessCountMax, 3)
  assert.equal(metrics.serverCpuIntervalSampleCount, 1)
  assert.equal(metrics.serverPeakCpuPercentOfHost, 35)
  assert.equal(metrics.serverPeakWorkingSetBytes, 300)
})
