'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const {
  PROFILE_ID,
  RenderedClientSession,
  buildLaunchSpec,
  createRenderedClientSession,
  resolveMinecraftRoot,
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
  const nativePath = path.join(nativesDir, 'lwjgl.dll')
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
  const directory = await fs.promises.mkdtemp(path.join(__dirname, '.rendered-client-session-test-'))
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

test('request validation bounds operations and accepts only the bridge contract', async () => {
  assert.deepEqual(validateRequest('look', { yaw: 181.5, pitch: -20 }), { yaw: 181.5, pitch: -20 })
  assert.deepEqual(validateRequest('key', { key: 'forward', action: 'press' }), { key: 'forward', action: 'press' })
  assert.deepEqual(validateRequest('mouse', { x: 9, y: 19, button: 'left', action: 'click' }, { width: 10, height: 20 }), { x: 9, y: 19, button: 'left', action: 'click' })
  assert.deepEqual(validateRequest('keyboard', { key: 'ENTER', action: 'tap' }), { key: 'ENTER', action: 'tap' })
  assert.deepEqual(validateRequest('screenshot', { name: 'gui_case_1' }), { name: 'gui_case_1' })
  assert.throws(() => validateRequest('key', { key: 'attack', action: 'press' }), /supported movement keys/)
  assert.throws(() => validateRequest('look', { yaw: 0, pitch: 91 }), /pitch/)
  assert.throws(() => validateRequest('mouse', { x: 10, y: 0, button: 'left', action: 'click' }, { width: 10, height: 20 }), /mouse.x/)
  assert.throws(() => validateRequest('keyboard', { key: 'A', action: 'press' }), /keyboard key/)
  assert.throws(() => validateRequest('screenshot', { name: '../private' }), /safe/)
  assert.throws(() => validateRequest('connect', {}), /unsupported bridge operation/)

  const mismatch = {
    clientId: 'client-a',
    username: 'MF0123456789',
    resolution: { width: 1280, height: 720 },
    async _enqueue () { return { clientId: 'client-a', username: 'MF0123456789', contentWidth: 640, contentHeight: 360 } }
  }
  await assert.rejects(RenderedClientSession.prototype.status.call(mismatch), /dimensions do not match/)
  await assert.rejects(RenderedClientSession.prototype.mouse.call(mismatch, { x: 0, y: 0, button: 'left', action: 'click' }), /dimensions do not match/)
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
    assert.ok(spec.args.includes('--username'))
    assert.ok(spec.args.includes(spec.username))
    assert.match(spec.username, /^MF[a-f0-9]{10}$/)
    assert.match(spec.uuid, /^[a-f0-9]{32}$/)
    assert.equal(spec.uuid[12], '3')
    assert.match(spec.uuid[16], /^[89ab]$/)
    assert.ok(!spec.args.some(argument => argument.startsWith('-javaagent:')))
    assert.equal(await fs.promises.readFile(path.join(spec.gameDir, 'mods', 'mineflayer-client-bridge.jar'), 'utf8'), 'synthetic bridge jar')
    assert.deepEqual(await fs.promises.readdir(path.join(spec.gameDir, 'mods')), ['mineflayer-client-bridge.jar'])
  })
})

test('session uses one authenticated JSON line per connection and closes gracefully through quit', async () => {
  await withTemporaryWorkspace(async workspace => {
    const install = await createSyntheticInstall(workspace)
    const token = 'B'.repeat(43)
    const calls = []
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
          screen: null,
          target: null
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
          sha256: crypto.createHash('sha256').update(screenshotBytes).digest('hex')
        }
      }
      if (request.op === 'status') result.username = `MF${crypto.createHash('sha256').update('case-render-02').digest('hex').slice(0, 10)}`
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
      const screenshot = await session.screenshot({ name: 'first_person_gui' })
      assert.equal(path.basename(screenshot.path), 'first_person_gui.png')
      assert.equal(screenshot.width, 1024)
      assert.equal(screenshot.sha256, crypto.createHash('sha256').update('synthetic screenshot bytes').digest('hex'))
      const closeResult = await session.close({ timeoutMs: 1000 })
      assert.equal(closeResult.graceful, true)
      assert.equal(closeResult.forced, false)
      assert.deepEqual(calls.map(call => call.op), ['status', 'status', 'look', 'key', 'key', 'mouse', 'mouse', 'keyboard', 'interact', 'attack', 'closeScreen', 'screenshot', 'quit'])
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
      assert.equal(Object.hasOwn(metadata, 'bridgeToken'), false)
      assert.equal(Object.hasOwn(metadata, 'accessToken'), false)
      assert.equal(metadata.localServer.host, 'localhost')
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
