'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const nbt = require('prismarine-nbt')
const { focusProcessWindow } = require('../window-focus')
const {
  PROFILE_ID,
  buildServerListNbt,
  DEFAULT_RENDER_SETTINGS,
  RenderedClientSession,
  buildLaunchSpec,
  createRenderedClientSession,
  deserializeFovOptionValue,
  parseRenderSettingsOptions,
  resolveMinecraftRoot,
  serializeFovOptionValue,
  serializeRenderSettingsOptions,
  validateRenderSettings,
  validateRequest
} = require('../rendered-client-session')

const FABRIC_MAIN_CLASS = 'net.fabricmc.loader.impl.launch.knot.KnotClient'
const placeholder = name => '${' + name + '}'

function sha1 (value) {
  return crypto.createHash('sha1').update(value).digest('hex')
}

async function createSyntheticInstall (parent) {
  const minecraftRoot = path.join(parent, 'minecraft-root')
  const versionDir = path.join(minecraftRoot, 'versions', PROFILE_ID)
  const assetIndexDir = path.join(minecraftRoot, 'assets', 'indexes')
  const libraryDir = path.join(minecraftRoot, 'libraries', 'net', 'fabricmc', 'fabric-loader', '0.20.1')
  const runtimeBin = path.join(minecraftRoot, 'runtime', 'java-runtime-epsilon', process.arch === 'arm64' ? 'windows-arm64' : 'windows-x64', 'java-runtime-epsilon', 'bin')
  const nativesDir = path.join(versionDir, 'natives-windows-x86_64')
  await Promise.all([
    fs.promises.mkdir(versionDir, { recursive: true }),
    fs.promises.mkdir(assetIndexDir, { recursive: true }),
    fs.promises.mkdir(libraryDir, { recursive: true }),
    fs.promises.mkdir(runtimeBin, { recursive: true }),
    fs.promises.mkdir(nativesDir, { recursive: true })
  ])

  const clientJar = Buffer.from('synthetic-local-26.4.1-client-jar')
  const assetIndex = Buffer.from('{"objects":{}}\n')
  const fabricLoader = Buffer.from('synthetic-local-fabric-loader-jar')
  const clientJarPath = path.join(versionDir, `${PROFILE_ID}.jar`)
  const assetIndexPath = path.join(assetIndexDir, '36.json')
  const libraryRelativePath = 'net/fabricmc/fabric-loader/0.20.1/fabric-loader-0.20.1.jar'
  const libraryPath = path.join(minecraftRoot, 'libraries', ...libraryRelativePath.split('/'))
  const javaPath = path.join(runtimeBin, 'java.exe')
  const nativePath = path.join(nativesDir, 'lwjgl', 'lwjgl.dll')
  await fs.promises.mkdir(path.dirname(nativePath), { recursive: true })
  await Promise.all([
    fs.promises.writeFile(clientJarPath, clientJar),
    fs.promises.writeFile(assetIndexPath, assetIndex),
    fs.promises.writeFile(libraryPath, fabricLoader),
    fs.promises.writeFile(javaPath, 'synthetic java executable'),
    fs.promises.writeFile(nativePath, 'synthetic native library')
  ])

  const profile = {
    id: PROFILE_ID,
    type: 'release',
    jar: PROFILE_ID,
    mainClass: FABRIC_MAIN_CLASS,
    javaVersion: { component: 'java-runtime-epsilon', majorVersion: 25 },
    assetIndex: { id: '36', sha1: sha1(assetIndex) },
    downloads: { client: { sha1: sha1(clientJar), size: clientJar.length } },
    libraries: [
      {
        name: 'net.fabricmc:fabric-loader:0.20.1',
        downloads: { artifact: { path: libraryRelativePath, sha1: sha1(fabricLoader) } }
      },
      {
        name: 'untrusted.example:linux-only:1.0.0',
        rules: [{ action: 'allow', os: { name: 'linux' } }],
        downloads: { artifact: { path: 'untrusted/example/linux-only/1.0.0/linux-only-1.0.0.jar' } }
      }
    ],
    arguments: {
      game: [
        '--username', placeholder('auth_player_name'),
        '--version', placeholder('version_name'),
        '--gameDir', placeholder('game_directory'),
        '--assetsDir', placeholder('assets_root'),
        '--assetIndex', placeholder('assets_index_name'),
        '--uuid', placeholder('auth_uuid'),
        '--accessToken', placeholder('auth_access_token'),
        '--clientId', placeholder('clientid'),
        '--xuid', placeholder('auth_xuid'),
        '--versionType', placeholder('version_type'),
        {
          rules: [{ action: 'allow', features: { has_custom_resolution: true } }],
          value: ['--width', placeholder('resolution_width'), '--height', placeholder('resolution_height')]
        },
        {
          rules: [{ action: 'allow', features: { has_quick_plays_support: true } }],
          value: ['--quickPlayMultiplayer', placeholder('quickPlayMultiplayer')]
        }
      ],
      jvm: [
        '--enable-native-access=ALL-UNNAMED',
        '--add-exports',
        'java.base/jdk.internal.misc=ALL-UNNAMED',
        '-cp',
        placeholder('classpath'),
        '-javaagent:untrusted-agent.jar'
      ]
    }
  }
  await fs.promises.writeFile(path.join(versionDir, `${PROFILE_ID}.json`), `${JSON.stringify(profile, null, 2)}\n`)
  const bridgeJarPath = path.join(parent, 'mineflayer-bridge.jar')
  await fs.promises.writeFile(bridgeJarPath, 'synthetic bridge jar')
  return { minecraftRoot, bridgeJarPath, javaPath, clientJarPath, assetIndexPath, libraryPath }
}

async function withTemporaryWorkspace (callback) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mineflayer-rendered-client-session-test-'))
  try {
    return await callback(directory)
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true })
  }
}

class FakeChild extends EventEmitter {
  constructor () {
    super()
    this.pid = 424242
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.kills = []
  }

  kill (signal) {
    this.kills.push(signal)
    setImmediate(() => this.emit('close', signal === 'SIGTERM' || signal === 'SIGKILL' ? null : 0, signal))
    return true
  }
}

async function startBridgeServer (handler) {
  const server = net.createServer(socket => {
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      handler(request, socket)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

test('default Minecraft root uses APPDATA without reading launcher account files', () => {
  assert.equal(resolveMinecraftRoot('F:\\offline-test'), path.resolve('F:\\offline-test'))
  if (process.env.APPDATA) assert.equal(resolveMinecraftRoot(), path.resolve(process.env.APPDATA, '.minecraft'))
})

test('render settings stay within 26.4.1 bounds and serialize the FOV codec correctly', () => {
  assert.deepEqual(DEFAULT_RENDER_SETTINGS, { guiScale: 3, fov: 70, renderDistance: 4, simulationDistance: 8, maxFps: 60 })
  assert.deepEqual(validateRenderSettings(undefined, { width: 1280, height: 720 }), DEFAULT_RENDER_SETTINGS)
  assert.equal(serializeFovOptionValue(30), '-1.0')
  assert.equal(serializeFovOptionValue(70), '0.0')
  assert.equal(serializeFovOptionValue(110), '1.0')
  assert.equal(deserializeFovOptionValue('0.0'), 70)
  assert.equal(deserializeFovOptionValue('0.125'), 75)
  assert.throws(() => deserializeFovOptionValue('70'), /decoded FOV must be an integer from 30 to 110/)
  assert.throws(() => validateRenderSettings({ fov: 29 }), /renderSettings\.fov must be an integer from 30 to 110/)
  assert.throws(() => validateRenderSettings({ fov: 111 }), /renderSettings\.fov must be an integer from 30 to 110/)
  assert.throws(() => validateRenderSettings({ simulationDistance: 4 }), /renderSettings\.simulationDistance must be an integer from 5 to 32/)
  assert.throws(() => validateRenderSettings({ simulationDistance: 33 }), /renderSettings\.simulationDistance must be an integer from 5 to 32/)
  assert.throws(() => validateRenderSettings({ guiScale: 4 }, { width: 1280, height: 720 }), /renderSettings\.guiScale must be an integer from 1 to 3/)

  const optionsText = serializeRenderSettingsOptions(DEFAULT_RENDER_SETTINGS)
  assert.match(optionsText, /^fov:0\.0$/m)
  assert.match(optionsText, /^simulationDistance:8$/m)
  assert.deepEqual(parseRenderSettingsOptions(optionsText), DEFAULT_RENDER_SETTINGS)
})

test('read-only settings request validates in-memory render options and window resolution', async () => {
  const response = {
    fov: 70,
    renderDistance: 4,
    simulationDistance: 8,
    maxFps: 60,
    guiScale: 3,
    windowResolution: { width: 1280, height: 720 }
  }
  let invocation
  const session = {
    resolution: { width: 1280, height: 720 },
    async _enqueue (op, args) {
      invocation = { op, args }
      return response
    }
  }

  assert.deepEqual(validateRequest('settings', {}), {})
  assert.deepEqual(await RenderedClientSession.prototype.settings.call(session), response)
  assert.deepEqual(invocation, { op: 'settings', args: {} })

  session._enqueue = async () => ({ ...response, simulationDistance: 4 })
  await assert.rejects(RenderedClientSession.prototype.settings.call(session), /renderSettings\.simulationDistance/)
  session._enqueue = async () => ({ ...response, windowResolution: { width: 1279, height: 720 } })
  assert.deepEqual((await RenderedClientSession.prototype.settings.call(session)).windowResolution, { width: 1279, height: 720 })
})

test('Windows focus helper only succeeds after matching PID and foreground window verification', async () => {
  let invocation
  const result = await focusProcessWindow(424242, {
    platform: 'win32',
    timeoutMs: 1500,
    execFileImpl (file, args, options, callback) {
      invocation = { file, args, options }
      callback(null, 'FOCUS_OK:424242:938475\n', '')
      return new EventEmitter()
    }
  })
  assert.deepEqual(result, { focused: true, pid: 424242, windowHandle: 938475 })
  assert.equal(invocation.file, 'powershell.exe')
  assert.deepEqual(invocation.args.slice(0, 3), ['-NoLogo', '-NoProfile', '-NonInteractive'])
  assert.equal(invocation.options.windowsHide, true)
  assert.equal(invocation.options.timeout, 1500)
  assert.match(invocation.args[4], /Get-Process -Id \$targetPid/)
  assert.match(invocation.args[4], /SetForegroundWindow/)
  assert.match(invocation.args[4], /GetForegroundWindow/)
  assert.match(invocation.args[4], /GetWindowThreadProcessId/)
  assert.match(invocation.args[4], /\$targetPid = 424242/)

  await assert.rejects(focusProcessWindow(424242, {
    platform: 'win32',
    execFileImpl (_file, _args, _options, callback) {
      callback(null, 'FOCUS_OK:424243:938475\n', '')
      return new EventEmitter()
    }
  }), /did not verify/)
  await assert.rejects(focusProcessWindow(424242, {
    platform: 'win32',
    execFileImpl (_file, _args, _options, callback) {
      callback(Object.assign(new Error('timeout'), { killed: true }), '', '')
      return new EventEmitter()
    }
  }), /timeout/)
  await assert.rejects(RenderedClientSession.prototype.focus.call({
    closed: false,
    _exit: null,
    child: { pid: 424242 },
    focusWindowImpl: async () => ({ focused: false, pid: 424242, windowHandle: 938475 }),
    focusTimeoutMs: 5000,
    metadata: {},
    async _writeMetadata () {}
  }), /did not verify/)
  await assert.rejects(RenderedClientSession.prototype.focus.call({ backgroundMode: true }), /focus is disabled/)
  assert.throws(() => focusProcessWindow(0, { platform: 'win32' }), /processId/)
  assert.throws(() => focusProcessWindow(424242, { platform: 'linux' }), /Windows only/)
})

test('request validation bounds operations and accepts only the bridge contract', async () => {
  assert.deepEqual(validateRequest('look', { yaw: 181.5, pitch: -20 }), { yaw: 181.5, pitch: -20 })
  assert.deepEqual(validateRequest('key', { key: 'forward', action: 'press' }), { key: 'forward', action: 'press' })
  assert.deepEqual(validateRequest('mouse', { x: 9, y: 19, button: 'left', action: 'click' }, { width: 10, height: 20 }), { x: 9, y: 19, button: 'left', action: 'click' })
  assert.deepEqual(validateRequest('keyboard', { key: 'ENTER', action: 'tap' }), { key: 'ENTER', action: 'tap' })
  assert.deepEqual(validateRequest('screenshot', { name: 'gui_case_1' }), { name: 'gui_case_1', minFrameSequence: 0 })
  assert.deepEqual(validateRequest('screenshot', { name: 'gui_case_1', minFrameSequence: 123 }), { name: 'gui_case_1', minFrameSequence: 123 })
  assert.throws(() => validateRequest('key', { key: 'attack', action: 'press' }), /supported movement keys/)
  assert.throws(() => validateRequest('look', { yaw: 0, pitch: 91 }), /pitch/)
  assert.throws(() => validateRequest('mouse', { x: 10, y: 0, button: 'left', action: 'click' }, { width: 10, height: 20 }), /mouse.x/)
  assert.throws(() => validateRequest('keyboard', { key: 'A', action: 'press' }), /keyboard key/)
  assert.throws(() => validateRequest('screenshot', { name: '../private' }), /safe/)
  assert.throws(() => validateRequest('screenshot', { name: 'safe', minFrameSequence: -1 }), /minFrameSequence/)
  assert.throws(() => validateRequest('connect', {}), /unsupported bridge operation/)

  const mismatch = {
    clientId: 'client-a',
    username: 'MF0123456789',
    resolution: { width: 1280, height: 720 },
    async _enqueue () { return { clientId: 'client-a', username: 'MF0123456789', connected: true, contentWidth: 640, contentHeight: 360 } }
  }
  const wrongIdentity = {
    ...mismatch,
    async _enqueue () { return { clientId: 'client-b', username: 'MF9876543210', connected: true, contentWidth: 1280, contentHeight: 720 } }
  }
  await assert.rejects(RenderedClientSession.prototype.status.call(wrongIdentity), /expected clientId=client-a, username=MF0123456789; observed clientId=client-b, username=MF9876543210, connected=true/)
  await assert.rejects(RenderedClientSession.prototype.status.call(mismatch), /dimensions do not match/)
  await assert.rejects(RenderedClientSession.prototype.mouse.call(mismatch, { x: 0, y: 0, button: 'left', action: 'click' }), /dimensions do not match/)
  const preLogin = {
    ...mismatch,
    async _enqueue () { return { clientId: 'client-a', username: null, connected: false, contentWidth: 1280, contentHeight: 720, frameSequence: 4, lastRenderedAtEpochMs: 10 } }
  }
  assert.deepEqual(await RenderedClientSession.prototype.status.call(preLogin), {
    clientId: 'client-a', username: null, connected: false, contentWidth: 1280, contentHeight: 720, frameSequence: 4, lastRenderedAtEpochMs: 10
  })
})

test('launch spec uses only local 26.4.1-Fabric artifacts and safe offline arguments', async () => {
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    const outputRoot = path.join(workspace, 'runs')
    const spec = await buildLaunchSpec({
      minecraftRoot: install.minecraftRoot,
      outputRoot,
      bridgeJarPath: install.bridgeJarPath,
      javaPath: install.javaPath,
      clientId: 'case-render-01',
      bridgePort: 48123,
      bridgeToken: 'A'.repeat(43),
      localServer: { host: '127.0.0.1', port: 25565 },
      resolution: { width: 1024, height: 768 },
      platform: 'win32'
    })
    assert.equal(spec.profileInfo.profile.id, PROFILE_ID)
    assert.ok(spec.args.some(argument => argument.includes(install.clientJarPath)))
    assert.ok(spec.args.some(argument => argument.includes(install.libraryPath)))
    assert.ok(spec.args.includes('--quickPlayMultiplayer'))
    assert.ok(spec.args.includes('127.0.0.1:25565'))
    assert.ok(spec.args.includes('-Dmineflayer.clientBridge.port=48123'))
    assert.ok(spec.args.includes(`-Dmineflayer.clientBridge.token=${'A'.repeat(43)}`))
    assert.ok(spec.args.includes(`-Dmineflayer.clientBridge.outputDir=${spec.screenshotsDir}`))
    assert.ok(spec.args.includes('-Dmineflayer.clientBridge.backgroundMode=false'))
    assert.ok(spec.args.includes(`-Djava.library.path=${path.join(install.minecraftRoot, 'versions', PROFILE_ID, 'natives-windows-x86_64', 'lwjgl')}`))
    assert.ok(spec.args.includes(`-Dorg.lwjgl.librarypath=${path.join(install.minecraftRoot, 'versions', PROFILE_ID, 'natives-windows-x86_64', 'lwjgl')}`))
    assert.ok(spec.args.includes('--username'))
    assert.ok(spec.args.includes(spec.username))
    assert.match(spec.username, /^MF[a-f0-9]{10}$/)
    assert.match(spec.uuid, /^[a-f0-9]{32}$/)
    assert.equal(spec.uuid[12], '3')
    assert.match(spec.uuid[16], /^[89ab]$/)
    assert.deepEqual(spec.renderSettings, DEFAULT_RENDER_SETTINGS)
    assert.equal(spec.serverPackPolicy, 'prompt')
    const backgroundSpec = await buildLaunchSpec({
      minecraftRoot: install.minecraftRoot,
      outputRoot: path.join(workspace, 'background-runs'),
      bridgeJarPath: install.bridgeJarPath,
      javaPath: install.javaPath,
      clientId: 'case-render-background',
      bridgePort: 48124,
      bridgeToken: 'A'.repeat(43),
      localServer: { host: '127.0.0.1', port: 25565 },
      backgroundMode: true,
      platform: 'win32'
    })
    assert.equal(backgroundSpec.backgroundMode, true)
    assert.ok(backgroundSpec.args.includes('-Dmineflayer.clientBridge.backgroundMode=true'))
    assert.equal(await fs.promises.readFile(path.join(spec.gameDir, 'options.txt'), 'utf8'), [
      'guiScale:3',
      'fov:0.0',
      'fullscreen:false',
      'renderDistance:4',
      'simulationDistance:8',
      'maxFps:60',
      ''
    ].join('\n'))
    const serverList = await fs.promises.readFile(path.join(spec.gameDir, 'servers.dat'))
    await new Promise((resolve, reject) => nbt.parse(serverList, (error, parsed) => {
      if (error) return reject(error)
      assert.equal(parsed.value.servers.value.value[0].ip.value, '127.0.0.1:25565')
      assert.equal(parsed.value.servers.value.value[0].acceptTextures, undefined)
      resolve()
    }))
    assert.ok(!spec.args.some(argument => argument.startsWith('-javaagent:')))
    assert.equal(await fs.promises.readFile(path.join(spec.gameDir, 'mods', 'mineflayer-client-bridge.jar'), 'utf8'), 'synthetic bridge jar')
    assert.deepEqual(await fs.promises.readdir(path.join(spec.gameDir, 'mods')), ['mineflayer-client-bridge.jar'])
  })
})

test('offlineUsername preserves the synthetic player identity across unique client sessions', async () => {
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    const common = {
      minecraftRoot: install.minecraftRoot,
      outputRoot: path.join(workspace, 'runs'),
      bridgeJarPath: install.bridgeJarPath,
      javaPath: install.javaPath,
      offlineUsername: 'MFReconnect42',
      platform: 'win32'
    }
    const first = await buildLaunchSpec({ ...common, clientId: 'render-original', bridgePort: 48124 })
    const reconnect = await buildLaunchSpec({ ...common, clientId: 'render-reconnect', bridgePort: 48125 })

    assert.equal(first.username, 'MFReconnect42')
    assert.equal(reconnect.username, first.username)
    assert.equal(reconnect.uuid, first.uuid)
    assert.notEqual(reconnect.clientId, first.clientId)
    assert.notEqual(reconnect.gameDir, first.gameDir)
    assert.ok(first.args.includes(first.username))
    assert.ok(reconnect.args.includes(reconnect.username))
    await assert.rejects(buildLaunchSpec({ ...common, clientId: 'render-invalid', bridgePort: 48126, offlineUsername: 'bad-name' }), /offlineUsername must be/)
  })
})

test('server pack policy seeds the isolated Quick Play entry without touching global options', async () => {
  assert.equal(buildServerListNbt({ host: '127.0.0.1', port: 25565 }, 'disabled').value.servers.value.value[0].acceptTextures.value, 0)
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    const common = {
      minecraftRoot: install.minecraftRoot,
      outputRoot: path.join(workspace, 'runs'),
      bridgeJarPath: install.bridgeJarPath,
      javaPath: install.javaPath,
      localServer: { host: '127.0.0.1', port: 25565 },
      platform: 'win32'
    }
    const disabled = await buildLaunchSpec({ ...common, clientId: 'render-disabled', bridgePort: 48127, serverPackPolicy: 'disabled' })
    const disabledBytes = await fs.promises.readFile(path.join(disabled.gameDir, 'servers.dat'))
    const disabledData = await new Promise((resolve, reject) => nbt.parse(disabledBytes, (error, parsed) => error ? reject(error) : resolve(parsed)))
    assert.equal(disabledData.value.servers.value.value[0].acceptTextures.value, 0)
    assert.equal(disabled.serverPackPolicy, 'disabled')
    await assert.rejects(buildLaunchSpec({ ...common, clientId: 'render-invalid-policy', bridgePort: 48128, serverPackPolicy: 'always' }), /serverPackPolicy must be/)
  })
})

test('session uses one authenticated JSON line per connection and closes gracefully through quit', async () => {
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    const token = 'B'.repeat(43)
    const calls = []
    const focusRequests = []
    let child
    let session
    const closeOnQuit = true
    const bridge = await startBridgeServer((request, socket) => {
      calls.push(request)
      assert.equal(request.token, token)
      let result = { accepted: true }
      if (request.op === 'status') {
        result = {
          clientId: 'case-render-02',
          username: 'ignored-by-server',
          connected: false,
          server: null,
          dimension: null,
          position: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          contentWidth: 1280,
          contentHeight: 720,
          frameSequence: 12,
          lastRenderedAtEpochMs: Date.now(),
          screen: null,
          target: null
        }
      }
      if (request.op === 'settings') {
        result = {
          fov: 70,
          renderDistance: 4,
          simulationDistance: 8,
          maxFps: 60,
          guiScale: 3,
          windowResolution: { width: 1280, height: 720 }
        }
      }
      if (request.op === 'mouse') result = { accepted: true, contentWidth: 1280, contentHeight: 720 }
      if (request.op === 'screenshot') {
        const relativePath = `${request.name}.png`
        const screenshotBytes = Buffer.from('synthetic screenshot bytes')
        fs.writeFileSync(path.join(session.screenshotsDir, relativePath), screenshotBytes, { flag: 'wx' })
        result = {
          relativePath,
          width: 1024,
          height: 768,
          sha256: crypto.createHash('sha256').update(screenshotBytes).digest('hex'),
          frameSequence: request.minFrameSequence + 1,
          minFrameSequence: request.minFrameSequence,
          capturedAtEpochMs: Date.now(),
          windowActive: true,
          nativeWindowFocused: false,
          nativeWindowFocusable: false,
          backgroundModeEnabled: true
        }
      }
      if (request.op === 'status') result.username = `MF${crypto.createHash('sha256').update('case-render-02').digest('hex').slice(0, 10)}`
      result.actionId = request.id
      result.clientFrameSequence = 12
      result.completedAtEpochMs = Date.now()
      if (typeof result.windowActive !== 'boolean') result.windowActive = true
      if (typeof result.nativeWindowFocused !== 'boolean') result.nativeWindowFocused = false
      if (typeof result.nativeWindowFocusable !== 'boolean') result.nativeWindowFocusable = false
      if (typeof result.backgroundModeEnabled !== 'boolean') result.backgroundModeEnabled = true
      socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`)
      if (request.op === 'quit' && closeOnQuit) setImmediate(() => child.emit('close', 0, null))
    })

    try {
      session = await createRenderedClientSession({
        minecraftRoot: install.minecraftRoot,
        outputRoot: path.join(workspace, 'runs'),
        bridgeJarPath: install.bridgeJarPath,
        javaPath: install.javaPath,
        clientId: 'case-render-02',
        bridgeToken: token,
        allocatePortImpl: async () => bridge.port,
        localServer: { host: 'localhost', port: 25566 },
        bridgeReadyTimeoutMs: 2000,
        requestTimeoutMs: 500,
        platform: 'win32',
        focusWindowImpl: async pid => {
          focusRequests.push(pid)
          return { focused: true, pid, windowHandle: 938475 }
        },
        spawnImpl (executable, args, spawnOptions) {
          assert.equal(executable, install.javaPath)
          assert.equal(spawnOptions.shell, false)
          assert.equal(spawnOptions.windowsHide, true)
          assert.equal(spawnOptions.cwd, path.join(workspace, 'runs', 'clients', `case-render-02-port-${bridge.port}`))
          assert.ok(args.includes(`-Dmineflayer.clientBridge.token=${token}`))
          assert.ok(!Object.keys(spawnOptions.env).some(name => /token|secret|password/i.test(name)))
          child = new FakeChild()
          return child
        }
      })

      assert.equal((await session.status()).connected, false)
      assert.deepEqual(await session.focus(), { focused: true, pid: 424242, windowHandle: 938475 })
      assert.deepEqual(focusRequests, [424242])
      await session.look({ yaw: 90, pitch: -15 })
      await session.key({ key: 'forward', action: 'press' })
      await session.key({ key: 'forward', action: 'release' })
      const mouseResult = await session.mouse({ x: 512, y: 384, button: 'none', action: 'move' })
      assert.equal(mouseResult.contentWidth, 1280)
      await session.mouse({ x: 512, y: 384, button: 'left', action: 'click' })
      await session.keyboard({ key: 'ENTER', action: 'tap' })
      await session.interact()
      await session.attack()
      await session.closeScreen()
      const screenshot = await session.screenshot({ name: 'first_person_gui', afterFrameSequence: 12 })
      assert.equal(path.basename(screenshot.path), 'first_person_gui.png')
      assert.equal(screenshot.width, 1024)
      assert.equal(screenshot.sha256, crypto.createHash('sha256').update('synthetic screenshot bytes').digest('hex'))
      assert.equal(screenshot.minFrameSequence, 12)
      assert.equal(screenshot.frameSequence, 13)
      assert.equal(typeof screenshot.actionId, 'string')
      assert.equal(screenshot.nativeWindowFocused, false)
      assert.equal(screenshot.nativeWindowFocusable, false)
      assert.equal(screenshot.backgroundModeEnabled, true)
      const closeResult = await session.close({ timeoutMs: 1000 })
      assert.equal(closeResult.graceful, true)
      assert.equal(closeResult.forced, false)
      await assert.rejects(session.focus(), /not running/)
      assert.deepEqual(calls.map(call => call.op), ['status', 'settings', 'status', 'look', 'key', 'key', 'mouse', 'mouse', 'keyboard', 'interact', 'attack', 'closeScreen', 'screenshot', 'quit'])
      assert.deepEqual(calls.filter(call => call.op === 'mouse')[0], {
        id: calls.find(call => call.op === 'mouse').id,
        token,
        op: 'mouse',
        x: 512,
        y: 384,
        button: 'none',
        action: 'move'
      })
      assert.ok(calls.every(call => call.id && call.token === token))
      assert.ok(calls.every(call => JSON.stringify(call).endsWith('}') === true))

      const metadata = JSON.parse(await fs.promises.readFile(session.metadataPath, 'utf8'))
      assert.equal(metadata.state, 'closed')
      assert.equal(metadata.clientId, 'case-render-02')
      assert.equal(metadata.backgroundMode, false)
      assert.equal(metadata.actions.length, 10)
      assert.equal(metadata.actions.at(-1).operation, 'screenshot')
      assert.equal(metadata.actions.at(-1).actionId, screenshot.actionId)
      assert.ok(metadata.actions.every(action => typeof action.actionId === 'string' && Number.isFinite(Date.parse(action.requestedAt)) && Number.isFinite(Date.parse(action.completedAt))))
      assert.equal(Object.hasOwn(metadata, 'bridgeToken'), false)
      assert.equal(Object.hasOwn(metadata, 'accessToken'), false)
      assert.equal(metadata.localServer.host, 'localhost')
      assert.equal(metadata.lastFocusPid, 424242)
      assert.equal(metadata.lastFocusWindowHandle, 938475)
      assert.deepEqual(metadata.requestedRenderSettings, DEFAULT_RENDER_SETTINGS)
      assert.deepEqual(metadata.renderSettings, DEFAULT_RENDER_SETTINGS)
      assert.equal(metadata.renderSettingsObservation.source, 'isolated-game-directory/options.txt after bridge-ready')
      assert.equal(metadata.renderSettingsObservation.matchesRequested, true)
      assert.equal(metadata.renderSettingsObservation.runtimeOptionsConfirmed, false)
      assert.deepEqual(metadata.renderSettingsObservation.values, DEFAULT_RENDER_SETTINGS)
      assert.equal(metadata.clientSettingsObservation.source, 'Minecraft Options and Window on client thread after bridge-ready')
      assert.equal(metadata.clientSettingsObservation.matchesRequested, true)
      assert.deepEqual(metadata.clientSettingsObservation.mismatchedFields, [])
      assert.deepEqual(metadata.clientSettingsObservation.values, {
        ...DEFAULT_RENDER_SETTINGS,
        windowResolution: { width: 1280, height: 720 }
      })
    } finally {
      await new Promise(resolve => bridge.server.close(resolve))
    }
  })
})

test('session records and rejects in-memory render settings that differ from the request', async () => {
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    const token = 'C'.repeat(43)
    let child
    const bridge = await startBridgeServer((request, socket) => {
      let result
      if (request.op === 'status') {
        result = {
          clientId: 'settings-mismatch',
          username: `MF${crypto.createHash('sha256').update('settings-mismatch').digest('hex').slice(0, 10)}`,
          connected: false,
          server: null,
          dimension: null,
          position: null,
          yaw: null,
          pitch: null,
          contentWidth: 1280,
          contentHeight: 720,
          frameSequence: 1,
          lastRenderedAtEpochMs: Date.now(),
          screen: null,
          target: null
        }
      } else if (request.op === 'settings') {
        result = {
          fov: 70,
          renderDistance: 4,
          simulationDistance: 7,
          maxFps: 60,
          guiScale: 3,
          windowResolution: { width: 1279, height: 720 }
        }
      } else if (request.op === 'quit') {
        result = { accepted: true }
        setImmediate(() => child.emit('close', 0, null))
      }
      socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`)
    })

    try {
      await assert.rejects(createRenderedClientSession({
        minecraftRoot: install.minecraftRoot,
        outputRoot: path.join(workspace, 'runs'),
        bridgeJarPath: install.bridgeJarPath,
        javaPath: install.javaPath,
        clientId: 'settings-mismatch',
        bridgeToken: token,
        allocatePortImpl: async () => bridge.port,
        bridgeReadyTimeoutMs: 2000,
        requestTimeoutMs: 500,
        platform: 'win32',
        spawnImpl () {
          child = new FakeChild()
          return child
        }
      }), /settings do not match requested values: simulationDistance, windowResolution/)
      assert.deepEqual(child.kills, [])
      const runDirectory = path.join(workspace, 'runs', 'clients', `settings-mismatch-port-${bridge.port}`)
      const metadata = JSON.parse(await fs.promises.readFile(path.join(runDirectory, 'run-metadata.json'), 'utf8'))
      assert.equal(metadata.clientSettingsObservation.matchesRequested, false)
      assert.deepEqual(metadata.clientSettingsObservation.mismatchedFields, ['simulationDistance', 'windowResolution'])
      assert.equal(metadata.renderSettingsObservation.matchesRequested, true)
    } finally {
      await new Promise(resolve => bridge.server.close(resolve))
    }
  })
})

test('rejects remote quick-play destinations and non-Fabric versions before spawning', async () => {
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    await assert.rejects(buildLaunchSpec({
      minecraftRoot: install.minecraftRoot,
      outputRoot: path.join(workspace, 'remote-runs'),
      bridgeJarPath: install.bridgeJarPath,
      javaPath: install.javaPath,
      localServer: { host: 'example.com', port: 25565 },
      platform: 'win32'
    }), /must be localhost/)

    const profilePath = path.join(install.minecraftRoot, 'versions', PROFILE_ID, `${PROFILE_ID}.json`)
    const original = await fs.promises.readFile(profilePath, 'utf8')
    const profile = JSON.parse(original)
    profile.mainClass = 'untrusted.Main'
    await fs.promises.writeFile(profilePath, JSON.stringify(profile))
    let spawnCalled = false
    await assert.rejects(createRenderedClientSession({
      minecraftRoot: install.minecraftRoot,
      outputRoot: path.join(workspace, 'invalid-runs'),
      bridgeJarPath: install.bridgeJarPath,
      javaPath: install.javaPath,
      platform: 'win32',
      spawnImpl () { spawnCalled = true; throw new Error('should not spawn') }
    }), /not the approved/)
    assert.equal(spawnCalled, false)
  })
})
