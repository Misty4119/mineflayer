'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const crypto = require('node:crypto')
const { encodeRgbaPng } = require('../rendered-image-compare')
const {
  SERVER_DIRECTORY,
  RunnerError,
  validateConfig,
  parseArgs,
  getRendererCapacity,
  getPostLaunchResourceSnapshot,
  createBridgePortAllocator,
  attemptCase,
  pulseForward,
  waitForReconnectWhileOtherOnline,
  createSessionCancellable,
  compareCapturePair,
  createMaskBuffer,
  createCaptureMasks,
  createResourcePackModelMask,
  resourcePackSwordCommand,
  resourcePackEvidence,
  setupWorld,
  hoverChestSword,
  hoverChestItem,
  tooltipPaperCommand,
  captureBackgroundPair,
  waitForStableScreenshot,
  runRenderedAcceptance
} = require('../examples/rendered-client-26.4.1')

const baseConfig = {
  outputRoot: 'agent-harness-runtime/rendered-clients',
  bridgeJarPath: 'tools/agent-harness/fabric-client-bridge/build/libs/bridge.jar',
  resolution: { width: 1280, height: 720 },
  capacityWaitMs: 0
}

test('accepts only a bounded loopback client and output configuration', () => {
  const config = validateConfig(baseConfig, {
    taskRoot: 'F:\\Mineflayer-Development\\rc2',
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  })
  assert.equal(config.resolution.width, 1280)
  assert.equal(config.retryCount, 1)
  assert.equal(config.renderedVramPerClientBytes, 1610612736)
  assert.equal(config.renderedVramReserveBytes, 1073741824)
  assert.equal(config.resourcePackTest, false)
  assert.equal(config.backgroundMode, false)
  assert.equal(config.comparison.minChangedPixelRatio, 0.001)
  assert.equal(config.comparison.maxChangedPixelRatio, 1)
  assert.equal(validateConfig({ ...baseConfig, javaPath: 'C:\\Program Files\\Java\\jdk-25\\bin\\java.exe' }, {
    taskRoot: 'F:\\Mineflayer-Development\\rc2',
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  }).javaPath, 'C:\\Program Files\\Java\\jdk-25\\bin\\java.exe')
  assert.throws(() => validateConfig({ ...baseConfig, javaPath: '' }), /javaPath must be/)
  assert.throws(() => validateConfig({ ...baseConfig, resourcePackTest: 'true' }), /resourcePackTest must be a boolean/)
  assert.equal(validateConfig({ ...baseConfig, backgroundMode: true }).backgroundMode, true)
  assert.throws(() => validateConfig({ ...baseConfig, backgroundMode: 'true' }), /backgroundMode must be a boolean/)
})

test('rejects unknown options, traversal, and non-loopback resource-pack URLs before startup', () => {
  assert.throws(() => validateConfig({ ...baseConfig, surprise: true }), /unknown config property/)
  assert.throws(() => validateConfig({ ...baseConfig, outputRoot: '../outside' }), /unsafe path component/)
  assert.throws(() => validateConfig({ ...baseConfig, serverProperties: { 'resource-pack': 'http://example.com/pack.zip', 'resource-pack-sha1': 'a'.repeat(40) } }), /loopback HTTP/)
})

test('CLI accepts a config path and help but rejects all other switches', () => {
  assert.deepEqual(parseArgs(['--help']), { configPath: require('../examples/rendered-client-26.4.1').DEFAULT_CONFIG_PATH, backgroundMode: null, help: true })
  assert.equal(parseArgs(['--config', 'fixture.json']).configPath.endsWith('fixture.json'), true)
  assert.equal(parseArgs(['--background']).backgroundMode, true)
  assert.equal(parseArgs(['--foreground']).backgroundMode, false)
  assert.throws(() => parseArgs(['--background', '--foreground']), /cannot be used together/)
  assert.throws(() => parseArgs(['--server', 'host:25565']), /unknown argument/)
})

test('world setup loads the scene chunks, applies the 26.4 time rule, and releases forced chunks', () => {
  const commands = []
  setupWorld({ server: { sendCommand: command => commands.push(command) } })
  assert.deepEqual(commands, [
    'difficulty peaceful',
    'forceload add -6 -6 6 6',
    'forceload add 26 -6 38 6',
    'gamerule advance_time false',
    'time set noon',
    'weather clear',
    'fill -6 63 -6 6 63 6 minecraft:smooth_stone',
    'fill 26 63 -6 38 63 6 minecraft:smooth_stone',
    'setblock 0 64 3 minecraft:chest[facing=north,type=single]',
    'item replace block 0 64 3 container.13 with minecraft:diamond_sword',
    'item replace block 0 64 3 container.9 with minecraft:paper[minecraft:custom_name={text:"BACKGROUND SLOT SWITCH",color:"#ffca55",italic:false},minecraft:lore=[{text:"Virtual cursor proof",color:"gray",italic:false}]]',
    'forceload remove -6 -6 6 6',
    'forceload remove 26 -6 38 6'
  ])
})

test('resource-pack world includes a text display with the custom QA font', () => {
  const commands = []
  setupWorld({ server: { sendCommand: command => commands.push(command) } }, { resourcePackTest: true })

  const displayCommand = commands.find(command => command.startsWith('summon minecraft:text_display '))
  assert.ok(displayCommand, 'resource-pack scene must summon a real Text Display entity')
  assert.match(displayCommand, /font:"mineflayer:qa_marker"/)
  assert.match(displayCommand, /text:"M"/)
  assert.equal(commands.some(command => command.startsWith('summon minecraft:text_display ')), true)
})

test('resource-pack sword command carries its custom model data, name, and lore components', () => {
  const command = resourcePackSwordCommand()
  assert.match(command, /container\.0 with minecraft:diamond_sword/)
  assert.match(command, /custom_model_data=\{strings:\["mineflayer-26\.4-qa"\]\}/)
  assert.match(command, /custom_name=\{text:"MINEFLAYER 26\.4 QA",color:"#ff37be",italic:false\}/)
  assert.match(command, /minecraft:lore=\[/)
  assert.match(command, /RESOURCE PACK FIXTURE/)
  assert.match(command, /model: mineflayer:item\/fixture_marker/)
})

test('background tooltip paper has client-visible name and lore components', () => {
  assert.equal(tooltipPaperCommand(1), 'item replace block 0 64 3 container.1 with minecraft:paper[minecraft:custom_name={text:"BACKGROUND SLOT SWITCH",color:"#ffca55",italic:false},minecraft:lore=[{text:"Virtual cursor proof",color:"gray",italic:false}]]')
  assert.equal(tooltipPaperCommand(9).startsWith('item replace block 0 64 3 container.9 with minecraft:paper['), true)
})

test('background paired screenshots require distinct new frames, action IDs, and preserved desktop focus', async () => {
  const desktopState = {
    foregroundWindowHandle: '0x0000000000001234',
    foregroundProcessId: 4321,
    cursor: { x: 900, y: 700 }
  }
  const screenshotCalls = []
  const makeSession = (clientId, frameSequence) => ({
    clientId,
    username: clientId === 'client-a' ? 'MFa123456789' : 'MFb987654321',
    async status () {
      return { connected: true, windowActive: true, nativeWindowFocused: false, nativeWindowFocusable: false, backgroundModeEnabled: true, frameSequence, position: { x: frameSequence, y: 64, z: 2 } }
    },
    async screenshot ({ name, afterFrameSequence }) {
      screenshotCalls.push({ clientId, name, afterFrameSequence })
      return {
        relativePath: `${name}.png`,
        path: `F:\\isolated\\${clientId}\\${name}.png`,
        sha256: clientId === 'client-a' ? 'a'.repeat(64) : 'b'.repeat(64),
        frameSequence: afterFrameSequence + 1,
        minFrameSequence: afterFrameSequence,
        capturedAtEpochMs: Date.now(),
        windowActive: true,
        nativeWindowFocused: false,
        nativeWindowFocusable: false,
        backgroundModeEnabled: true,
        actionId: `${clientId}-screenshot-action`
      }
    }
  })
  const sessionA = makeSession('client-a', 20)
  const sessionB = makeSession('client-b', 45)
  let desktopReadCount = 0
  const captureImpl = async (session, runDirectory, caseId, attempt, name, options) => ({
    path: options.screenshotResult.path,
    metadataPath: `${options.screenshotResult.path}.json`,
    metadata: {
      clientId: session.clientId,
      player: session.username,
      sha256: options.screenshotResult.sha256,
      actionId: options.screenshotResult.actionId,
      frameSequence: options.screenshotResult.frameSequence,
      minFrameSequence: options.screenshotResult.minFrameSequence,
      windowActive: options.screenshotResult.windowActive,
      nativeWindowFocused: options.screenshotResult.nativeWindowFocused,
      nativeWindowFocusable: options.screenshotResult.nativeWindowFocusable,
      backgroundModeEnabled: options.screenshotResult.backgroundModeEnabled,
      capturedAt: options.capturedAt
    }
  })
  const result = await captureBackgroundPair(sessionA, sessionB, 'F:\\isolated\\run', captureImpl, {
    timeoutMs: 1000,
    desktopBaseline: desktopState,
    readDesktopStateImpl: async () => {
      desktopReadCount++
      return {
        ...desktopState,
        cursor: { x: desktopState.cursor.x + desktopReadCount, y: desktopState.cursor.y }
      }
    },
    initialSceneEvidence: { clientA: { screenTitle: 'Chest' }, clientB: { hudUpdated: true } }
  })

  assert.equal(result.verified, true)
  assert.equal(result.desktop.unchanged, true)
  assert.equal(result.desktop.focusUnchangedFromBaseline, true)
  assert.equal(result.desktop.focusUnchangedDuringCapturePair, true)
  assert.equal(result.desktop.cursorUnchangedDuringCapturePair, false)
  assert.equal(result.desktop.foregroundOutsideClientsBeforeCapture, true)
  assert.equal(result.desktop.foregroundOutsideClientsAfterCapture, true)
  assert.deepEqual(screenshotCalls.map(call => call.clientId), ['client-a', 'client-b'])
  assert.equal(result.concurrentScreenshots.issuedWithPromiseAll, true)
  assert.deepEqual(result.concurrentScreenshots.captures.map(value => value.frameSequence), [21, 46])
  assert.deepEqual(result.concurrentScreenshots.captures.map(value => value.actionId), ['client-a-screenshot-action', 'client-b-screenshot-action'])
  assert.deepEqual(result.concurrentScreenshots.captures.map(value => value.windowActiveAtCapture), [true, true])
  assert.deepEqual(result.concurrentScreenshots.captures.map(value => value.nativeWindowFocusedAtCapture), [false, false])
  assert.notEqual(result.concurrentScreenshots.captures[0].path, result.concurrentScreenshots.captures[1].path)
})

test('background paired screenshots fail closed on stale frames or desktop changes', async () => {
  const desktopState = {
    foregroundWindowHandle: '0x0000000000001234',
    foregroundProcessId: 4321,
    cursor: { x: 900, y: 700 }
  }
  const makeSession = (clientId, { focused = false, stale = false } = {}) => ({
    clientId,
    username: 'MF1234567890',
    async status () { return { connected: true, windowActive: true, nativeWindowFocused: focused, nativeWindowFocusable: focused, backgroundModeEnabled: !focused, frameSequence: 10 } },
    async screenshot ({ name, afterFrameSequence }) {
      const frameSequence = stale ? afterFrameSequence : afterFrameSequence + 1
      return {
        relativePath: `${name}.png`,
        path: `F:\\isolated\\${clientId}\\${name}.png`,
        sha256: 'c'.repeat(64),
        frameSequence,
        minFrameSequence: afterFrameSequence,
        capturedAtEpochMs: Date.now(),
        windowActive: true,
        nativeWindowFocused: false,
        nativeWindowFocusable: false,
        backgroundModeEnabled: true,
        actionId: `${clientId}-action`
      }
    }
  })
  const captureImpl = async (session, runDirectory, caseId, attempt, name, options) => ({
    path: options.screenshotResult.path,
    metadataPath: `${options.screenshotResult.path}.json`,
    metadata: {
      clientId: session.clientId,
      player: session.username,
      sha256: options.screenshotResult.sha256,
      actionId: options.screenshotResult.actionId,
      frameSequence: options.screenshotResult.frameSequence,
      minFrameSequence: options.screenshotResult.minFrameSequence,
      windowActive: options.screenshotResult.windowActive,
      nativeWindowFocused: options.screenshotResult.nativeWindowFocused,
      nativeWindowFocusable: options.screenshotResult.nativeWindowFocusable,
      backgroundModeEnabled: options.screenshotResult.backgroundModeEnabled,
      capturedAt: options.capturedAt
    }
  })
  const dependencies = {
    timeoutMs: 1000,
    desktopBaseline: desktopState,
    readDesktopStateImpl: async () => ({ ...desktopState, cursor: { ...desktopState.cursor } })
  }
  await assert.rejects(
    captureBackgroundPair(makeSession('client-a', { stale: true }), makeSession('client-b'), 'run', captureImpl, dependencies),
    error => error.code === 'background_screenshot_not_fresh'
  )
  await assert.rejects(
    captureBackgroundPair(makeSession('client-a', { focused: true }), makeSession('client-b'), 'run', captureImpl, dependencies),
    error => error.code === 'background_clients_not_inactive'
  )
  await assert.rejects(
    captureBackgroundPair(makeSession('client-a'), {
      ...makeSession('client-b'),
      async status () { return { connected: true, windowActive: false, nativeWindowFocused: false, nativeWindowFocusable: true, backgroundModeEnabled: true, frameSequence: 10 } }
    }, 'run', captureImpl, dependencies),
    error => error.code === 'background_clients_not_inactive'
  )
  const unrelatedForegroundChanged = await captureBackgroundPair(makeSession('client-a'), makeSession('client-b'), 'run', captureImpl, {
    ...dependencies,
    readDesktopStateImpl: async () => ({ ...desktopState, foregroundWindowHandle: '0x0000000000009999' })
  })
  assert.equal(unrelatedForegroundChanged.verified, true)
  assert.equal(unrelatedForegroundChanged.desktop.focusUnchangedFromRunStart, false)
  assert.equal(unrelatedForegroundChanged.desktop.focusUnchangedDuringCapturePair, true)
  await assert.rejects(
    captureBackgroundPair(makeSession('client-a'), makeSession('client-b'), 'run', captureImpl, {
      ...dependencies,
      clientProcessIds: [4321]
    }),
    error => error.code === 'background_client_took_desktop_focus'
  )
})

test('generated diff and capture-mask PNGs have adjacent linked JSON sidecars', async () => {
  const runDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-rendered-png-sidecars-'))
  try {
    const baselinePath = path.join(runDirectory, 'baseline.png')
    const actualPath = path.join(runDirectory, 'actual.png')
    const actualMetadataPath = path.join(runDirectory, 'actual.json')
    const capturedAt = new Date(Date.now() - 1000).toISOString()
    const pixels = Buffer.alloc(4 * 4 * 4)
    const changedPixels = Buffer.alloc(4 * 4 * 4)
    for (let offset = 0; offset < pixels.length; offset += 4) {
      pixels[offset] = 10
      pixels[offset + 1] = 20
      pixels[offset + 2] = 30
      pixels[offset + 3] = 255
      changedPixels[offset] = 200
      changedPixels[offset + 1] = 30
      changedPixels[offset + 2] = 60
      changedPixels[offset + 3] = 255
    }
    const actualSha256 = crypto.createHash('sha256').update(encodeRgbaPng(4, 4, changedPixels)).digest('hex')
    await fs.writeFile(baselinePath, encodeRgbaPng(4, 4, pixels), { flag: 'wx' })
    await fs.writeFile(actualPath, encodeRgbaPng(4, 4, changedPixels), { flag: 'wx' })
    await fs.writeFile(actualMetadataPath, JSON.stringify({ clientId: 'rendered-client-a', capturedAt, sha256: actualSha256 }), { flag: 'wx' })
    const baselineCapture = {
      path: baselinePath,
      metadataPath: baselinePath.replace(/\.png$/, '.json'),
      caseId: 'A-chest',
      attempt: 1,
      metadata: { clientId: 'rendered-client-a', caseId: 'A-chest', attempt: 1, capturedAt }
    }
    const actualCapture = {
      path: actualPath,
      metadataPath: actualMetadataPath,
      caseId: 'A-chest',
      attempt: 1,
      metadata: { clientId: 'rendered-client-a', caseId: 'A-chest', attempt: 1, capturedAt, sha256: actualSha256 }
    }
    const compared = await compareCapturePair(baselineCapture, actualCapture, runDirectory, 'A-chest-1', {
      comparison: { pixelTolerance: 0, minChangedPixelRatio: 0, maxChangedPixelRatio: 1, maskPath: null }
    }, undefined, null)
    const diffMetadataPath = compared.diffPath.replace(/\.png$/, '.json')
    const diffMetadata = JSON.parse(await fs.readFile(diffMetadataPath, 'utf8'))
    assert.equal(diffMetadata.artifactKind, 'diff')
    assert.deepEqual(diffMetadata.dimensions, { width: 4, height: 4 })
    assert.ok(Number.isFinite(Date.parse(diffMetadata.generatedAt)))
    assert.equal(diffMetadata.sources.baseline.clientId, 'rendered-client-a')
    assert.equal(diffMetadata.sources.actual.caseId, 'A-chest')
    assert.equal(diffMetadata.sources.actual.attempt, 1)
    assert.equal(diffMetadata.sha256, crypto.createHash('sha256').update(await fs.readFile(compared.diffPath)).digest('hex'))

    const masks = await createCaptureMasks(runDirectory, { width: 10, height: 8 }, null)
    for (const [key, clientId, caseId] of [
      ['chest', 'rendered-client-a', 'A-chest'],
      ['hud', 'rendered-client-b', 'B-hud-move']
    ]) {
      const maskPath = masks[key]
      const maskMetadataPath = maskPath.replace(/\.png$/, '.json')
      const maskMetadata = JSON.parse(await fs.readFile(maskMetadataPath, 'utf8'))
      assert.equal(maskMetadata.artifactKind, 'mask')
      assert.deepEqual(maskMetadata.dimensions, { width: 10, height: 8 })
      assert.ok(Number.isFinite(Date.parse(maskMetadata.generatedAt)))
      assert.equal(maskMetadata.source.clientId, clientId)
      assert.equal(maskMetadata.source.caseId, caseId)
      assert.equal(maskMetadata.sha256, crypto.createHash('sha256').update(await fs.readFile(maskPath)).digest('hex'))
    }

    const resourcePackModelMask = await createResourcePackModelMask(
      runDirectory,
      { width: 100, height: 80 },
      { x: 50, y: 40 },
      2,
      'rendered-client-a-reconnect'
    )
    const resourcePackMaskMetadata = JSON.parse(await fs.readFile(resourcePackModelMask.metadataPath, 'utf8'))
    assert.deepEqual(resourcePackModelMask.pixelBounds, { left: 32, top: 22, right: 68, bottom: 58 })
    assert.equal(resourcePackMaskMetadata.artifactKind, 'mask')
    assert.equal(resourcePackMaskMetadata.source.clientId, 'rendered-client-a-reconnect')
    assert.equal(resourcePackMaskMetadata.source.caseId, 'A-resource-pack-model-change')
    assert.deepEqual(resourcePackMaskMetadata.dimensions, { width: 100, height: 80 })
    assert.equal(resourcePackMaskMetadata.sha256, crypto.createHash('sha256').update(await fs.readFile(resourcePackModelMask.path)).digest('hex'))
  } finally {
    await fs.rm(runDirectory, { recursive: true, force: true })
  }
})

test('chest sword hover performs a warm-up move and waits for the delivered slot hover', async () => {
  const moves = []
  let containerHover = { available: true, widgetHovered: false, hoveredSlotIndex: null, hoveredItemId: null }
  const session = {
    async mouse (move) {
      moves.push(move)
      if (moves.length === 2) containerHover = { available: true, widgetHovered: true, hoveredSlotIndex: 13, hoveredItemId: 'minecraft:diamond_sword' }
    },
    async status () { return { windowActive: true, nativeWindowFocused: true, nativeWindowFocusable: true, backgroundModeEnabled: false, containerHover } }
  }
  const hover = await hoverChestSword(session, { resolution: { width: 1280, height: 720 }, timeoutMs: 1000, pollIntervalMs: 10 })
  assert.deepEqual(moves, [
    { x: 0, y: 0, button: 'none', action: 'move' },
    { x: 640, y: 243, button: 'none', action: 'move' }
  ])
  assert.deepEqual(hover.hoverStatus, {
    available: true,
    widgetHovered: true,
    hoveredSlotIndex: 13,
    hoveredItemId: 'minecraft:diamond_sword',
    windowActive: true,
    nativeWindowFocused: true,
    nativeWindowFocusable: true,
    backgroundModeEnabled: false
  })

  const packMoves = []
  let packContainerHover = { available: true, widgetHovered: false, hoveredSlotIndex: null, hoveredItemId: null }
  const packSession = {
    async mouse (move) {
      packMoves.push(move)
      if (packMoves.length === 2) packContainerHover = { available: true, widgetHovered: true, hoveredSlotIndex: 0, hoveredItemId: 'minecraft:diamond_sword' }
    },
    async status () { return { windowActive: true, nativeWindowFocused: true, nativeWindowFocusable: true, backgroundModeEnabled: false, containerHover: packContainerHover } }
  }
  const packHover = await hoverChestSword(packSession, { resolution: { width: 1280, height: 720 }, timeoutMs: 1000, pollIntervalMs: 10 }, { resourcePackTest: true })
  assert.deepEqual(packMoves, [
    { x: 0, y: 0, button: 'none', action: 'move' },
    { x: 424, y: 189, button: 'none', action: 'move' }
  ])
  assert.equal(packHover.hoverStatus.hoveredSlotIndex, 0)
})

test('background virtual GUI cursor switches slots while unfocused and refuses focused operation', async () => {
  const moves = []
  let containerHover = { available: true, widgetHovered: false, hoveredSlotIndex: null, hoveredItemId: null }
  const session = {
    async mouse (move) {
      moves.push(move)
      if (moves.length === 2) containerHover = { available: true, widgetHovered: true, hoveredSlotIndex: 9, hoveredItemId: 'minecraft:paper' }
    },
    async status () { return { windowActive: true, nativeWindowFocused: false, nativeWindowFocusable: false, backgroundModeEnabled: true, containerHover } }
  }
  const config = { backgroundMode: true, resolution: { width: 1280, height: 720 }, timeoutMs: 1000, pollIntervalMs: 10 }
  const hover = await hoverChestItem(session, config, { slotIndex: 9, expectedItemId: 'minecraft:paper' })
  assert.deepEqual(moves, [
    { x: 0, y: 0, button: 'none', action: 'move' },
    { x: 424, y: 243, button: 'none', action: 'move' }
  ])
  assert.equal(hover.hoverStatus.windowActive, true)
  assert.equal(hover.hoverStatus.nativeWindowFocused, false)
  assert.equal(hover.hoverStatus.nativeWindowFocusable, false)
  assert.equal(hover.hoverStatus.backgroundModeEnabled, true)
  assert.equal(hover.hoverStatus.hoveredSlotIndex, 9)
  assert.equal(hover.hoverStatus.hoveredItemId, 'minecraft:paper')

  await assert.rejects(
    hoverChestItem({
      async mouse () {},
      async status () { return { windowActive: false, nativeWindowFocused: true, nativeWindowFocusable: true, backgroundModeEnabled: true, containerHover: { available: true, widgetHovered: true, hoveredSlotIndex: 9, hoveredItemId: 'minecraft:paper' } } }
    }, config, { slotIndex: 9, expectedItemId: 'minecraft:paper' }),
    error => error.code === 'background_gui_input_focused_client'
  )
})

test('post-removal screenshot waits past the reload splash for three equivalent chest frames', async () => {
  const screenshotDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-stable-frame-'))
  const redSplash = encodeRgbaPng(4, 4, Buffer.from(Array.from({ length: 16 }, () => [230, 45, 55, 255]).flat()))
  const stableChest = encodeRgbaPng(4, 4, Buffer.from(Array.from({ length: 16 }, () => [15, 70, 35, 255]).flat()))
  const frames = [redSplash, redSplash, stableChest, stableChest, stableChest]
  const screenshotNames = []
  let index = 0
  const session = {
    async status () { return { connected: true, screen: 'ContainerScreen', screenTitle: 'Chest', resourcePack: { state: 'none', activeServerPackIds: [] } } },
    async screenshot ({ name }) {
      screenshotNames.push(name)
      const bytes = frames[index++]
      const screenshotPath = path.join(screenshotDirectory, `${name}.png`)
      await fs.writeFile(screenshotPath, bytes)
      return {
        relativePath: `${name}.png`,
        width: 4,
        height: 4,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        path: screenshotPath
      }
    }
  }
  try {
    const result = await waitForStableScreenshot(session, {
      name: 'post-removal',
      timeoutMs: 5000,
      intervalMs: 1500,
      sampleCount: 3,
      screenPredicate: status => status.screenTitle === 'Chest',
      sleep: async () => {}
    })
    assert.equal(result.proof.stable, true)
    assert.equal(result.proof.totalSamples, 5)
    assert.equal(result.proof.acceptedSamples.length, 3)
    assert.deepEqual(result.proof.rejectedSamples.map(sample => sample.reason), [
      'resource-reload-splash-detected',
      'resource-reload-splash-detected'
    ])
    assert.equal(result.screenshotResult.relativePath, 'post-removal.png')
    assert.equal(path.basename(result.screenshotResult.path), 'post-removal.png')
    assert.equal(screenshotNames.length, 5)
    assert.deepEqual(await fs.readdir(screenshotDirectory), ['post-removal.png'])
  } finally {
    await fs.rm(screenshotDirectory, { recursive: true, force: true })
  }
})

test('resource-pack evidence only reports DECLINED when that response status is present', () => {
  const disabled = resourcePackEvidence({ resourcePack: { state: 'none', events: [], eventHistoryAvailable: true, eventHistoryDropped: 0 } })
  assert.equal(disabled.declinedResponseObserved, false)
  assert.deepEqual(disabled.responseStatuses, [])

  const declined = resourcePackEvidence({
    resourcePack: {
      state: 'none',
      events: [
        { sequence: 1, atEpochMs: 2000, type: 'response', id: 'fixture', required: null, status: 'DECLINED' }
      ],
      eventHistoryAvailable: true,
      eventHistoryDropped: 0
    }
  })
  assert.equal(declined.declinedResponseObserved, true)
  assert.deepEqual(declined.responseStatuses, ['DECLINED'])
})

test('renderer admission refuses serial fallback when measured capacity is one', async () => {
  const config = validateConfig({ ...baseConfig, capacityWaitMs: 0 }, {
    taskRoot: 'F:\\Mineflayer-Development\\rc2',
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  })
  await assert.rejects(
    getRendererCapacity(() => ({ limits: { rendered: 1 }, snapshot: { gpu: { status: 'fresh' } } }), config),
    error => error instanceof RunnerError && error.code === 'insufficient_renderer_capacity'
  )
})

test('bridge port allocator returns a distinct loopback port for each isolated session', async () => {
  const allocate = createBridgePortAllocator()
  const ports = await Promise.all([allocate(), allocate(), allocate()])
  assert.equal(new Set(ports).size, 3)
  assert.ok(ports.every(port => Number.isSafeInteger(port) && port > 0 && port <= 65535))
})

test('post-launch resource check measures reserves instead of additional-client admission count', async () => {
  const config = validateConfig(baseConfig, {
    taskRoot: 'F:\\Mineflayer-Development\\rc2',
    repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer'
  })
  const result = await getPostLaunchResourceSnapshot(() => ({
    limits: { rendered: 0 },
    snapshot: {
      gpu: { available: true, status: 'fresh', freeVramBytes: 2 * 1024 ** 3 },
      memory: { available: true, availableBytes: 8 * 1024 ** 3 },
      disk: { available: true, availableBytes: 50 * 1024 ** 3 },
      cpu: { available: true, utilizationPercent: 40 }
    }
  }), config)
  assert.equal(result.passed, true)
  assert.equal(result.activeRenderedClients, 2)
})

test('generated mask includes only requested screen regions', () => {
  const mask = createMaskBuffer(4, 4, [{ left: 0.25, top: 0.25, right: 0.75, bottom: 0.75 }])
  assert.equal(mask.length, 4 * 4 * 4)
  assert.deepEqual([...mask.subarray((1 * 4 + 1) * 4, (1 * 4 + 1) * 4 + 4)], [255, 255, 255, 255])
  assert.deepEqual([...mask.subarray((0 * 4 + 0) * 4, (0 * 4 + 0) * 4 + 4)], [0, 0, 0, 0])
})

test('bounded retry reruns only the failing case attempt', async () => {
  const attempts = []
  const result = await attemptCase('test-case', 2, async attempt => {
    attempts.push(attempt)
    if (attempt < 2) throw new RunnerError('temporary', 'synthetic failure')
    return { ok: true }
  })
  assert.deepEqual(attempts, [1, 2])
  assert.equal(result.status, 'passed')
  assert.deepEqual(result.attempts.map(item => item.status), ['failed', 'passed'])
})

test('case cancellation exits without consuming retry budget', async () => {
  const controller = new AbortController()
  const attempts = []
  const reason = new RunnerError('cancelled', 'synthetic case cancellation')
  controller.abort(reason)
  await assert.rejects(
    attemptCase('cancelled-case', 2, async attempt => { attempts.push(attempt) }, { signal: controller.signal }),
    error => error === reason
  )
  assert.deepEqual(attempts, [])
})

test('movement failure is reported unless client status confirms displacement', async () => {
  const session = {
    async status () { return { position: { x: 1, y: 64, z: 1 } } },
    async key () {}
  }
  await assert.rejects(
    pulseForward(session, 1, undefined),
    error => error instanceof RunnerError && error.code === 'movement_not_observed'
  )
})

test('client B is polled while client A reconnects', async () => {
  let sampleCount = 0
  let resolveReconnect
  const reconnectPromise = new Promise(resolve => { resolveReconnect = resolve })
  const otherSession = { async status () { sampleCount++; return { connected: true } } }
  const timer = setTimeout(() => resolveReconnect({ clientId: 'rendered-client-a' }), 30)
  const result = await waitForReconnectWhileOtherOnline(reconnectPromise, otherSession, { pollIntervalMs: 10 })
  clearTimeout(timer)
  assert.equal(result.value.clientId, 'rendered-client-a')
  assert.ok(sampleCount > 0)
  assert.equal(result.onlineSamples, sampleCount)
})

test('a client that finishes launching after cancellation is closed immediately', async () => {
  const controller = new AbortController()
  const sessions = []
  const pendingStarts = new Set()
  let resolveLaunch
  let resolveClosed
  const closed = new Promise(resolve => { resolveClosed = resolve })
  const session = {
    async close () { resolveClosed(); return { graceful: true } }
  }
  const launch = createSessionCancellable(() => new Promise(resolve => { resolveLaunch = resolve }), {}, sessions, pendingStarts, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort(new RunnerError('cancelled', 'synthetic cancel'))
  await assert.rejects(launch, /synthetic cancel/)
  resolveLaunch(session)
  await closed
  await Promise.allSettled([...pendingStarts])
  assert.deepEqual(sessions, [session])
  assert.equal(pendingStarts.size, 0)
})

test('missing bridge jar fails before renderer capacity or server startup', async () => {
  const runDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-rendered-preflight-'))
  let capacityCalls = 0
  let serverCalls = 0
  try {
    const report = await runRenderedAcceptance(baseConfig, {
      taskRoot: 'F:\\Mineflayer-Development\\rc2',
      repositoryRoot: 'F:\\Mineflayer-Development\\rc2\\worktrees\\mineflayer',
      runId: 'rendered-client-preflight-test',
      ensureSafeOutputRoot: async () => runDirectory,
      createRunDirectory: async () => runDirectory,
      bridgeJarExists: () => false,
      capacityProvider: () => { capacityCalls++; return { limits: { rendered: 2 }, snapshot: {} } },
      startServer: async () => { serverCalls++; throw new Error('must not start') }
    })
    assert.equal(report.status, 'failed')
    assert.equal(report.error.code, 'missing_bridge_jar')
    assert.equal(capacityCalls, 0)
    assert.equal(serverCalls, 0)
    assert.ok((await fs.stat(path.join(runDirectory, 'results.json'))).isFile())
  } finally {
    await fs.rm(runDirectory, { recursive: true, force: true })
  }
})

test('synthetic dual-client run records overlap and reconnects with a fresh isolated session', async () => {
  const taskRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-rendered-synthetic-'))
  const repositoryRoot = taskRoot
  const bridgeJarPath = path.join(repositoryRoot, 'bridge.jar')
  await fs.writeFile(bridgeJarPath, 'synthetic bridge fixture')
  const createCalls = []
  const sessions = []
  const compareCalls = []
  const stableScreenshotCalls = []
  let activeLaunches = 0
  let maxConcurrentLaunches = 0
  let hoverMoveCount = 0
  let focusedClientId = null
  const reportClientBActiveRegardlessOfFocus = true
  let stoppedServer = false
  let packServerClosed = false
  let packRequestCount = 0
  let nextPort = 43000
  const packId = '00000000-0000-4000-8000-000000000041'
  const serverCommands = []
  const serverRunDirectory = path.join(taskRoot, 'server-owned-run')
  const packFixture = { filePath: path.join(taskRoot, 'fixture.zip'), sha1: 'c'.repeat(40), sizeBytes: 100, resourcePackFormat: '104.0' }
  const packServer = {
    url: 'http://127.0.0.1:49159/resource-pack.zip',
    getRequestCount: () => packRequestCount,
    async close () { packServerClosed = true }
  }
  const server = {
    runId: 'rendered-client-synthetic-server',
    host: '127.0.0.1',
    port: 25565,
    jarSha1: 'a'.repeat(40),
    jarSizeBytes: 1234,
    startedAt: new Date().toISOString(),
    runDirectory: serverRunDirectory,
    server: {
      sendCommand (command) {
        serverCommands.push(command)
        if (command === `serverpack pop ${packId}`) {
          for (const session of sessions) {
            const existingEvents = session.state.resourcePack.events || []
            session.state.resourcePack = {
              state: 'none',
              activeServerPackIds: [],
              observationAvailable: true,
              eventHistoryAvailable: true,
              eventHistoryLimit: 128,
              eventHistoryDropped: 0,
              events: [...existingEvents, {
                sequence: existingEvents.length + 1,
                atEpochMs: Date.now(),
                type: 'pop',
                id: packId,
                required: null,
                status: null
              }]
            }
          }
        }
      }
    },
    async stop () {
      stoppedServer = true
      return { stopped: true, runDirectoryRemoved: true }
    }
  }
  const makeSession = options => {
    const isA = options.clientId.includes('client-a')
    const state = {
      connected: true,
      position: { x: isA ? 0.5 : 32.5, y: 64, z: 0.5 },
      yaw: 0,
      pitch: 20,
      dimension: 'minecraft:overworld',
      target: null,
      screen: null,
      resourcePack: options.serverPackPolicy === 'enabled'
        ? {
            state: 'active',
            activeServerPackIds: [`server/${packId}`],
            observationAvailable: true,
            eventHistoryAvailable: true,
            eventHistoryLimit: 128,
            eventHistoryDropped: 0,
            events: [
              { sequence: 1, atEpochMs: Date.now(), type: 'push', id: packId, required: false, status: null },
              { sequence: 2, atEpochMs: Date.now(), type: 'response', id: packId, required: null, status: 'ACCEPTED' },
              { sequence: 3, atEpochMs: Date.now(), type: 'response', id: packId, required: null, status: 'DOWNLOADED' },
              { sequence: 4, atEpochMs: Date.now(), type: 'response', id: packId, required: null, status: 'SUCCESSFULLY_LOADED' }
            ]
          }
        : { state: 'none', activeServerPackIds: [], observationAvailable: true, eventHistoryAvailable: true, eventHistoryLimit: 128, eventHistoryDropped: 0, events: [] }
    }
    if (options.serverPackPolicy === 'enabled') packRequestCount++
    const session = {
      clientId: options.clientId,
      username: options.offlineUsername || (isA ? 'MFa123456789' : 'MFb987654321'),
      gameDir: path.join(options.outputRoot, options.clientId),
      bridgePort: nextPort++,
      state,
      closeScreenCalls: 0,
      async status () {
        return {
          ...state,
          position: { ...state.position },
          windowActive: focusedClientId === options.clientId || (!isA && reportClientBActiveRegardlessOfFocus),
          nativeWindowFocused: focusedClientId === options.clientId || (!isA && reportClientBActiveRegardlessOfFocus),
          nativeWindowFocusable: true,
          backgroundModeEnabled: false,
          resourcePack: {
            ...state.resourcePack,
            activeServerPackIds: [...state.resourcePack.activeServerPackIds],
            events: [...(state.resourcePack.events || [])].map(event => ({ ...event }))
          }
        }
      },
      async focus () {
        focusedClientId = options.clientId
        return { focused: true, pid: 5000 + nextPort, windowHandle: 6000 + nextPort }
      },
      async screenshot ({ name }) {
        return {
          relativePath: `${name}.png`,
          path: path.join(options.outputRoot, options.clientId, 'screenshots', `${name}.png`),
          width: 640,
          height: 480,
          sha256: isA ? 'a'.repeat(64) : 'd'.repeat(64)
        }
      },
      async closeScreen () { this.closeScreenCalls++; state.screen = null },
      async look () { state.target = { type: 'block', x: 0, y: 64, z: 3 } },
      async interact () { state.screen = 'Chest' },
      async mouse ({ action }) {
        if (action !== 'move' || state.screen !== 'Chest') return
        hoverMoveCount++
        state.containerHover = hoverMoveCount % 2 === 0
          ? { available: true, widgetHovered: true, hoveredSlotIndex: options.serverPackPolicy === 'enabled' ? 0 : 13, hoveredItemId: 'minecraft:diamond_sword' }
          : { available: true, widgetHovered: false, hoveredSlotIndex: null, hoveredItemId: null }
      },
      async key ({ action }) {
        if (action === 'press') state.position.x += 0.5
      },
      async close () {
        state.connected = false
        return { closed: true, graceful: true }
      }
    }
    createCalls.push(options)
    sessions.push(session)
    return session
  }

  try {
    const report = await runRenderedAcceptance({
      outputRoot: 'runs/rendered',
      bridgeJarPath: 'bridge.jar',
      resolution: { width: 640, height: 480 },
      timeoutMs: 5000,
      hoverStableMs: 100,
      retryCount: 0,
      capacityWaitMs: 0,
      resourcePackTest: true
    }, {
      taskRoot,
      repositoryRoot,
      runId: 'rendered-client-synthetic-run',
      serverRunId: 'rendered-client-synthetic-server',
      capacityProvider: () => ({
        limits: { rendered: 2 },
        snapshot: {
          gpu: { available: true, status: 'fresh', freeVramBytes: 2 * 1024 ** 3 },
          memory: { available: true, availableBytes: 8 * 1024 ** 3 },
          disk: { available: true, availableBytes: 50 * 1024 ** 3 },
          cpu: { available: true, utilizationPercent: 40 }
        }
      }),
      startServer: async options => {
        assert.equal(options.runId, server.runId)
        assert.equal(options.taskRoot, taskRoot)
        assert.equal(options.serverJarDir, SERVER_DIRECTORY)
        assert.equal(options.enableDebugServerPackCommand, true)
        assert.equal(options.extraProperties['resource-pack'], packServer.url)
        assert.equal(options.extraProperties['resource-pack-sha1'], packFixture.sha1)
        assert.equal(options.extraProperties['resource-pack-id'], packId)
        assert.equal(options.extraProperties['require-resource-pack'], 'false')
        return server
      },
      createResourcePackFixture: options => {
        assert.equal(options.outputRoot, path.join(taskRoot, 'runs', 'rendered', 'rendered-client-synthetic-run', 'resource-pack-fixture'))
        return packFixture
      },
      serveResourcePackFixture: fixture => {
        assert.equal(fixture, packFixture)
        return packServer
      },
      createSession: async options => {
        activeLaunches++
        maxConcurrentLaunches = Math.max(maxConcurrentLaunches, activeLaunches)
        await new Promise(resolve => options.offlineUsername ? setTimeout(resolve, 40) : setImmediate(resolve))
        activeLaunches--
        return makeSession(options)
      },
      captureImpl: async (session, runDirectory, caseId, attempt, name, captureOptions = {}) => ({
        path: captureOptions.screenshotResult?.path || path.join(runDirectory, `${name}.png`),
        metadataPath: path.join(runDirectory, `${name}.json`),
        metadata: {
          clientId: session.clientId,
          player: session.username,
          capturedAt: captureOptions.capturedAt || new Date().toISOString(),
          sha256: captureOptions.screenshotResult?.sha256 || 'b'.repeat(64),
          windowActive: captureOptions.statusSnapshot?.windowActive ?? null
        },
        caseId,
        attempt
      }),
      waitForStableScreenshot: async (session, options) => {
        stableScreenshotCalls.push({ clientId: session.clientId, options })
        return {
          screenshotResult: { relativePath: `${options.name}.png`, path: path.join(session.gameDir, `${options.name}.png`), width: 640, height: 480, sha256: 'c'.repeat(64) },
          proof: { stable: true, sampleCount: options.sampleCount, totalSamples: 3, acceptedSamples: [{ screen: 'Chest' }], rejectedSamples: [] }
        }
      },
      compareImpl: options => {
        compareCalls.push(options)
        return { passed: true, changedPixelRatio: 0.2 }
      },
      sleep: async ms => await new Promise(resolve => setTimeout(resolve, Math.min(ms, 5)))
    })

    assert.equal(report.status, 'passed', JSON.stringify(report.error))
    assert.ok(maxConcurrentLaunches >= 2)
    assert.equal(report.overlap.verified, true)
    assert.ok(report.overlap.durationMs > 0)
    assert.equal(report.coverage.focusSwitchAndConcurrentScreenshots.status, 'passed')
    assert.deepEqual(report.cases.slice(0, 3).map(item => item.caseId), ['A-chest', 'B-hud-move', 'focus-switch-concurrent-screenshots'])
    assert.deepEqual(report.focus.focusTransitions.map(stage => stage.targetClient), ['client-a', 'client-b'])
    assert.equal(report.focus.focusTransitions[0].statuses.clientA.windowActive, true)
    assert.equal(report.focus.focusTransitions[0].statuses.clientB.windowActive, true)
    assert.equal(report.focus.focusTransitions[0].clientReportedExclusive, false)
    assert.equal(report.focus.focusTransitions[1].statuses.clientA.windowActive, false)
    assert.equal(report.focus.focusTransitions[1].statuses.clientB.windowActive, true)
    assert.equal(report.focus.focusTransitions[1].clientReportedExclusive, true)
    assert.equal(report.focus.concurrentScreenshots.issuedWithPromiseAll, true)
    assert.ok(report.focus.concurrentScreenshots.requestSkewMs <= report.focus.concurrentScreenshots.maxRequestSkewMs)
    assert.deepEqual(report.focus.concurrentScreenshots.captures.map(value => value.sha256), ['a'.repeat(64), 'd'.repeat(64)])
    assert.notEqual(report.focus.concurrentScreenshots.captures[0].path, report.focus.concurrentScreenshots.captures[1].path)
    assert.equal(report.focus.concurrentScreenshots.captures[0].windowActiveAtCapture, false)
    assert.equal(report.focus.concurrentScreenshots.captures[1].windowActiveAtCapture, true)
    assert.equal(report.focus.sceneAfterCases.clientAChestScreen, true)
    assert.equal(report.focus.sceneAfterCases.clientATooltipVisibleState.widgetHovered, true)
    assert.equal(report.focus.sceneAfterCases.clientBConnectedForHudScene, true)
    assert.equal(report.clients.length, 2)
    assert.equal(new Set(report.clients.map(client => client.username)).size, 2)
    assert.equal(new Set(report.clients.map(client => client.gameDir)).size, 2)
    assert.equal(report.reconnect.sameOfflineIdentity, true)
    assert.equal(report.reconnect.newClientId, true)
    assert.equal(report.reconnect.newGameDirectory, true)
    assert.equal(report.reconnect.newBridgePort, true)
    assert.equal(new Set(createCalls.map(call => call.bridgePort)).size, 3)
    assert.equal(report.reconnect.otherClientStayedConnected, true)
    assert.equal(sessions[2].closeScreenCalls, 1, 'reconnected client A should reopen its container after the resource-pack reload')
    assert.ok(report.reconnect.otherClientOnlineSamplesDuringReconnect > 0)
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.status, 'partially-verified')
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.accepted, true)
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.disabledPolicyNoDownload, true)
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.declinedResponseObserved, false)
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.rejectionStatus, 'not-observed')
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.removed, true)
    assert.equal(report.coverage.resourcePackAcceptRejectRemoveFailureRecovery.failureRecovery, 'not-tested')
    assert.equal(report.coverage.customLoreModelFontAndDisplayEntity.status, 'captured-for-visual-review')
    const fontDisplayCase = report.cases.find(item => item.caseId === 'A-custom-font-text-display')
    assert.equal(fontDisplayCase.status, 'captured-for-visual-review')
    assert.equal(fontDisplayCase.value.capture.clientId, 'rendered-client-a')
    assert.equal(fontDisplayCase.value.capture.caseId, 'A-custom-font-text-display')
    assert.equal(report.coverage.customLoreModelFontAndDisplayEntity.capture, fontDisplayCase.value.capture.path)
    const chestCase = report.cases.find(item => item.caseId === 'A-chest')
    assert.deepEqual(chestCase.value.hoverStatus, {
      available: true,
      widgetHovered: true,
      hoveredSlotIndex: 0,
      hoveredItemId: 'minecraft:diamond_sword',
      windowActive: false,
      nativeWindowFocused: false,
      nativeWindowFocusable: true,
      backgroundModeEnabled: false
    })
    assert.equal(report.coverage.itemTooltip.visualReviewRequired, true)
    assert.equal(report.resourcePack.initialClients.clientA.state, 'active')
    assert.deepEqual(report.resourcePack.initialClients.clientA.evidence.responseStatuses, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'])
    assert.equal(report.resourcePack.initialClients.clientA.evidence.pushEvents.length, 1)
    assert.equal(report.resourcePack.initialClients.clientB.state, 'none')
    assert.deepEqual(report.resourcePack.initialClients.clientB.eventEvidence.responseStatuses, [])
    assert.equal(report.resourcePack.initialClients.clientB.eventEvidence.declinedResponseObserved, false)
    assert.equal(report.resourcePack.initialClients.clientB.eventEvidence.disabledPolicyNoDownload, true)
    assert.equal(report.resourcePack.initialClients.localGetRequestCount, 1)
    assert.equal(report.resourcePack.reconnect.state, 'active')
    assert.deepEqual(report.resourcePack.reconnect.eventEvidence.responseStatuses, ['ACCEPTED', 'DOWNLOADED', 'SUCCESSFULLY_LOADED'])
    assert.equal(report.resourcePack.removal.clientAState, 'none')
    assert.equal(report.resourcePack.removal.clientAEventEvidence.popEvents.length, 1)
    assert.equal(report.resourcePack.removal.clientBState, 'none')
    assert.equal(report.resourcePack.removal.finalGetRequestCount, 2)
    assert.ok(report.resourcePack.removal.activePackCapture.endsWith('a-resource-pack-active.png'))
    assert.ok(report.resourcePack.removal.removedPackCapture.endsWith('a-resource-pack-removed.png'))
    assert.equal(report.resourcePack.removal.postRemovalFrameStability.stable, true)
    assert.equal(report.resourcePack.removal.postRemovalFrameStability.sampleCount, 3)
    assert.equal(report.resourcePack.removal.visualComparison.comparison.passed, true)
    assert.equal(stableScreenshotCalls.length, 2)
    assert.equal(stableScreenshotCalls[0].options.name, 'a-custom-font-text-display')
    assert.equal(stableScreenshotCalls[0].options.sampleCount, 3)
    assert.equal(stableScreenshotCalls[1].options.name, 'a-resource-pack-removed')
    assert.equal(stableScreenshotCalls[1].options.maxRedPixelRatio, 0.35)
    assert.equal(createCalls[2].clientId, 'rendered-client-a-reconnect')
    assert.equal(createCalls[2].offlineUsername, sessions[0].username)
    assert.equal(createCalls[0].serverPackPolicy, 'enabled')
    assert.equal(createCalls[1].serverPackPolicy, 'disabled')
    assert.equal(createCalls[2].serverPackPolicy, 'enabled')
    assert.ok(serverCommands.includes(`serverpack pop ${packId}`))
    assert.equal(packServerClosed, true)
    assert.equal(new Set(createCalls.map(options => options.localServer.host)).size, 1)
    assert.ok(createCalls.every(options => options.localServer.host === '127.0.0.1' && options.localServer.port === 25565))
    assert.ok(compareCalls.length >= 2)
    assert.ok(compareCalls.every(options => options.diffPath.endsWith('-diff.png') && options.reportPath.endsWith('-comparison.json')))
    const resourcePackComparison = compareCalls.find(options => options.diffPath.includes('resource-pack-model-change'))
    assert.ok(resourcePackComparison.maskPath.endsWith(path.join('masks', 'resource-pack-model-mask.png')))
    assert.equal(resourcePackComparison.minDifferentPixelRatio, 0.01)
    assert.equal(resourcePackComparison.maxDifferentPixelRatio, 1)
    assert.equal(stoppedServer, true)
    assert.equal(report.cleanup.clients.length, 3)
    assert.ok(report.cleanup.clients.every(item => item.closed === true))
    assert.equal(report.cleanup.server.stopped, true)
    assert.ok((await fs.stat(path.join(report.outputRoot, 'results.json'))).isFile())
  } finally {
    await fs.rm(taskRoot, { recursive: true, force: true })
  }
})
