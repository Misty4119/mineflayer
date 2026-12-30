'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { EventEmitter } = require('node:events')
const nbt = require('prismarine-nbt')
const { DEFAULT_FOCUS_TIMEOUT_MS, focusProcessWindow } = require('./window-focus')

const PROFILE_ID = '26.4.1-Fabric'
const BASE_VERSION_ID = '26.4.1'
const FABRIC_MAIN_CLASS = 'net.fabricmc.loader.impl.launch.knot.KnotClient'
const BRIDGE_HOST = '127.0.0.1'
const DEFAULT_BRIDGE_READY_TIMEOUT_MS = 45000
const DEFAULT_REQUEST_TIMEOUT_MS = 3000
const MAX_REQUEST_BYTES = 16 * 1024
const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_LOG_BYTES = 2 * 1024 * 1024
const DEFAULT_RENDER_SETTINGS = Object.freeze({ guiScale: 3, fov: 70, renderDistance: 4, simulationDistance: 8, maxFps: 60 })
const RENDER_SETTING_KEYS = Object.freeze(['guiScale', 'fov', 'renderDistance', 'simulationDistance', 'maxFps'])
const SERVER_PACK_POLICIES = new Set(['prompt', 'enabled', 'disabled'])
const REQUEST_OPS = new Set(['status', 'settings', 'look', 'key', 'mouse', 'keyboard', 'interact', 'attack', 'closeScreen', 'screenshot', 'quit'])
const ACTION_OPS = new Set(['look', 'key', 'mouse', 'keyboard', 'interact', 'attack', 'closeScreen', 'screenshot'])
const MAX_ACTION_HISTORY = 512
const KEY_NAMES = new Set(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'])
const MOUSE_BUTTONS = new Set(['left', 'right', 'middle', 'none'])
const MOUSE_ACTIONS = new Set(['move', 'press', 'release', 'click'])
const KEYBOARD_KEYS = new Set(['ENTER', 'ESCAPE', 'E', 'SPACE', 'TAB', 'ARROW_LEFT', 'ARROW_RIGHT'])
const KEYBOARD_ACTIONS = new Set(['press', 'release', 'tap'])

function safeComponent (value, name, maxLength = 64) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError(`${name} must be a safe 1-${maxLength} character identifier`)
  }
  return value
}

function finiteNumber (value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`${name} must be a finite number between ${min} and ${max}`)
  }
  return value
}

function positiveInteger (value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new TypeError(`${name} must be an integer from 1 to ${max}`)
  return value
}

function boundedInteger (value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError(`${name} must be an integer from ${min} to ${max}`)
  return value
}

function validateRenderSettings (settings = DEFAULT_RENDER_SETTINGS, resolution = { width: 1280, height: 720 }) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new TypeError('renderSettings must be an object')
  if (!resolution || !Number.isSafeInteger(resolution.width) || !Number.isSafeInteger(resolution.height)) {
    throw new TypeError('renderSettings requires an integer client resolution')
  }
  for (const key of Object.keys(settings)) {
    if (!RENDER_SETTING_KEYS.includes(key)) throw new TypeError(`renderSettings contains unsupported key ${key}`)
  }
  const maximumGuiScale = Math.max(1, Math.min(Math.floor(resolution.width / 320), Math.floor(resolution.height / 240)))
  const result = { ...DEFAULT_RENDER_SETTINGS, ...settings }
  result.guiScale = boundedInteger(result.guiScale, 'renderSettings.guiScale', 1, maximumGuiScale)
  result.fov = boundedInteger(result.fov, 'renderSettings.fov', 30, 110)
  result.renderDistance = boundedInteger(result.renderDistance, 'renderSettings.renderDistance', 2, 32)
  result.simulationDistance = boundedInteger(result.simulationDistance, 'renderSettings.simulationDistance', 5, 32)
  result.maxFps = boundedInteger(result.maxFps, 'renderSettings.maxFps', 10, 260)
  return result
}

function serializeFovOptionValue (degrees) {
  boundedInteger(degrees, 'FOV', 30, 110)
  const normalized = String((degrees - 70) / 40)
  return normalized.includes('.') ? normalized : `${normalized}.0`
}

function deserializeFovOptionValue (serialized) {
  if (typeof serialized !== 'string' || serialized.trim() === '' || serialized.length > 32) throw new TypeError('serialized FOV must be a numeric string')
  const normalized = Number(serialized)
  if (!Number.isFinite(normalized)) throw new TypeError('serialized FOV must be finite')
  return boundedInteger(Math.trunc(normalized * 40 + 70), 'decoded FOV', 30, 110)
}

function serializeRenderSettingsOptions (settings = DEFAULT_RENDER_SETTINGS, resolution = { width: 1280, height: 720 }) {
  const valid = validateRenderSettings(settings, resolution)
  return [
    `guiScale:${valid.guiScale}`,
    `fov:${serializeFovOptionValue(valid.fov)}`,
    'fullscreen:false',
    `renderDistance:${valid.renderDistance}`,
    `simulationDistance:${valid.simulationDistance}`,
    `maxFps:${valid.maxFps}`,
    ''
  ].join('\n')
}

function parseRenderSettingsOptions (text, resolution = { width: 1280, height: 720 }) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 64 * 1024) throw new TypeError('options.txt must be a string no larger than 64 KiB')
  const entries = new Map()
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator < 1) continue
    entries.set(line.slice(0, separator), line.slice(separator + 1).trim())
  }
  const readInteger = key => {
    const raw = entries.get(key)
    if (raw === undefined || !/^-?\d+$/.test(raw)) throw new Error(`options.txt is missing a valid ${key} setting`)
    return Number(raw)
  }
  return validateRenderSettings({
    guiScale: readInteger('guiScale'),
    fov: deserializeFovOptionValue(entries.get('fov')),
    renderDistance: readInteger('renderDistance'),
    simulationDistance: readInteger('simulationDistance'),
    maxFps: readInteger('maxFps')
  }, resolution)
}

function validateClientRenderSettings (value, requestedResolution) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('client settings response must be an object')
  const windowResolution = value.windowResolution
  if (!windowResolution || typeof windowResolution !== 'object' || Array.isArray(windowResolution)) {
    throw new TypeError('client settings response must include windowResolution')
  }
  const settings = validateRenderSettings({
    guiScale: value.guiScale,
    fov: value.fov,
    renderDistance: value.renderDistance,
    simulationDistance: value.simulationDistance,
    maxFps: value.maxFps
  }, requestedResolution)
  const width = boundedInteger(windowResolution.width, 'client windowResolution.width', 320, 8192)
  const height = boundedInteger(windowResolution.height, 'client windowResolution.height', 240, 8192)
  return {
    guiScale: settings.guiScale,
    fov: settings.fov,
    renderDistance: settings.renderDistance,
    simulationDistance: settings.simulationDistance,
    maxFps: settings.maxFps,
    windowResolution: { width, height }
  }
}

function resolveMinecraftRoot (minecraftRoot) {
  if (minecraftRoot !== undefined) {
    if (typeof minecraftRoot !== 'string' || minecraftRoot.trim() === '') throw new TypeError('minecraftRoot must be a non-empty path')
    return path.resolve(minecraftRoot)
  }
  if (process.env.APPDATA) return path.resolve(process.env.APPDATA, '.minecraft')
  return path.resolve(os.homedir(), 'AppData', 'Roaming', '.minecraft')
}

async function sha1File (filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1')
    const input = fs.createReadStream(filePath)
    input.on('error', reject)
    input.on('data', chunk => hash.update(chunk))
    input.on('end', () => resolve(hash.digest('hex')))
  })
}

function assertContainedPath (rootPath, relativePath, description) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes('\\') || path.posix.isAbsolute(relativePath)) {
    throw new Error(`${description} path is not a safe relative path`)
  }
  const parts = relativePath.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error(`${description} path contains an unsafe component`)
  }
  const resolved = path.resolve(rootPath, ...parts)
  const relative = path.relative(rootPath, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`${description} path escapes its root`)
  return resolved
}

async function realContainedPath (rootRealPath, candidatePath, description, expectedKind = 'file') {
  let actual
  try {
    actual = await fs.promises.realpath(candidatePath)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${description} is missing from the local Minecraft installation`)
    throw error
  }
  const relative = path.relative(rootRealPath, actual)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`${description} resolves outside the local Minecraft installation`)
  const stat = await fs.promises.stat(actual)
  if (expectedKind === 'file' && !stat.isFile()) throw new Error(`${description} is not a regular file`)
  if (expectedKind === 'directory' && !stat.isDirectory()) throw new Error(`${description} is not a directory`)
  return actual
}

async function readVersionMetadata (rootRealPath, versionId) {
  if (typeof versionId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(versionId)) throw new TypeError('version id must be a safe 1-64 character identifier')
  const versionDir = assertContainedPath(rootRealPath, `versions/${versionId}`, 'version directory')
  const versionFile = assertContainedPath(rootRealPath, `versions/${versionId}/${versionId}.json`, 'version metadata')
  await realContainedPath(rootRealPath, versionDir, `version directory ${versionId}`, 'directory')
  const realVersionFile = await realContainedPath(rootRealPath, versionFile, `version metadata ${versionId}`)
  const text = await fs.promises.readFile(realVersionFile, 'utf8')
  if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) throw new Error(`version metadata ${versionId} exceeds the 4 MiB limit`)
  let metadata
  try {
    metadata = JSON.parse(text)
  } catch {
    throw new Error(`version metadata ${versionId} is not valid JSON`)
  }
  if (!metadata || metadata.id !== versionId) throw new Error(`version metadata id does not match ${versionId}`)
  return { metadata, versionDir: path.dirname(realVersionFile) }
}

async function resolveProfile (minecraftRoot) {
  const rootRealPath = await fs.promises.realpath(minecraftRoot)
  const rootStat = await fs.promises.stat(rootRealPath)
  if (!rootStat.isDirectory()) throw new Error('minecraftRoot must be a directory')

  const profileResult = await readVersionMetadata(rootRealPath, PROFILE_ID)
  const profile = profileResult.metadata
  if (profile.mainClass !== FABRIC_MAIN_CLASS) throw new Error(`the installed profile is not the approved ${PROFILE_ID} Fabric client`)
  if (!Array.isArray(profile.libraries) || profile.libraries.length === 0) throw new Error(`${PROFILE_ID} has no local library metadata`)

  let parent = null
  if (profile.inherits !== undefined) {
    if (profile.inherits !== BASE_VERSION_ID) throw new Error(`${PROFILE_ID} may inherit only ${BASE_VERSION_ID}`)
    const parentResult = await readVersionMetadata(rootRealPath, BASE_VERSION_ID)
    parent = parentResult.metadata
    if (parent.id !== BASE_VERSION_ID) throw new Error(`base version must be ${BASE_VERSION_ID}`)
  }

  const assetIndex = profile.assetIndex || parent?.assetIndex
  if (!assetIndex || typeof assetIndex.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(assetIndex.id)) {
    throw new Error(`${PROFILE_ID} has no safe local asset index id`)
  }
  const assetRoot = assertContainedPath(rootRealPath, 'assets', 'asset directory')
  const assetIndexPath = assertContainedPath(rootRealPath, `assets/indexes/${assetIndex.id}.json`, 'asset index')
  await realContainedPath(rootRealPath, assetRoot, 'assets directory', 'directory')
  const realAssetIndexPath = await realContainedPath(rootRealPath, assetIndexPath, 'asset index')
  if (assetIndex.sha1 && await sha1File(realAssetIndexPath) !== assetIndex.sha1.toLowerCase()) throw new Error('local asset index SHA-1 does not match the selected profile')

  const libraries = [...(parent?.libraries || []), ...profile.libraries]
  const clientMetadata = profile.downloads?.client ? profile : parent
  if (!clientMetadata?.downloads?.client) throw new Error(`${PROFILE_ID} has no client artifact metadata`)
  const gameJarId = profile.jar || parent?.id || profile.id
  if (![PROFILE_ID, BASE_VERSION_ID].includes(gameJarId)) throw new Error('the profile names an unsupported client jar version')
  const gameJarPath = assertContainedPath(rootRealPath, `versions/${gameJarId}/${gameJarId}.jar`, 'client jar')
  const realGameJarPath = await realContainedPath(rootRealPath, gameJarPath, 'client jar')
  const expectedClientHash = clientMetadata.downloads.client.sha1
  if (expectedClientHash && await sha1File(realGameJarPath) !== expectedClientHash.toLowerCase()) throw new Error('local client jar SHA-1 does not match the selected profile')

  const libraryPaths = []
  const seenLibraries = new Set()
  for (const library of libraries) {
    if (!library || typeof library.name !== 'string') throw new Error('profile contains a malformed library entry')
    if (!libraryAllowedOnWindows(library.rules)) continue
    const coordinate = parseMavenCoordinate(library.name)
    if (coordinate.classifier) continue
    const artifact = library.downloads?.artifact
    const relativeArtifactPath = artifact?.path || coordinate.path
    const libraryPath = assertContainedPath(rootRealPath, `libraries/${relativeArtifactPath}`, 'library artifact')
    const realLibraryPath = await realContainedPath(rootRealPath, libraryPath, `library ${library.name}`)
    if (artifact?.sha1 && await sha1File(realLibraryPath) !== artifact.sha1.toLowerCase()) {
      throw new Error(`local library SHA-1 does not match the selected profile: ${library.name}`)
    }
    if (!seenLibraries.has(realLibraryPath)) {
      seenLibraries.add(realLibraryPath)
      libraryPaths.push(realLibraryPath)
    }
  }

  if (!libraryPaths.some(filePath => /[\\/]net[\\/]fabricmc[\\/]fabric-loader[\\/]/i.test(filePath))) {
    throw new Error(`${PROFILE_ID} has no local Fabric Loader library`)
  }
  if (!Array.isArray(profile.arguments?.game) || !Array.isArray(profile.arguments?.jvm)) {
    throw new Error(`${PROFILE_ID} is missing launcher argument metadata`)
  }

  const versionDirectory = await realContainedPath(rootRealPath, assertContainedPath(rootRealPath, `versions/${PROFILE_ID}`, 'version directory'), 'profile version directory', 'directory')
  const nativeCandidates = [
    path.join(versionDirectory, 'natives-windows-x86_64'),
    path.join(versionDirectory, 'natives-windows')
  ]
  let nativeDirectory = null
  for (const candidate of nativeCandidates) {
    try {
      nativeDirectory = await realContainedPath(rootRealPath, candidate, 'installed Windows native libraries', 'directory')
      break
    } catch (error) {
      if (!/is missing/.test(error.message)) throw error
    }
  }
  if (!nativeDirectory) throw new Error(`${PROFILE_ID} has no pre-extracted local Windows native libraries; network downloads are disabled`)
  const lwjglNativeDirectory = await realContainedPath(rootRealPath, path.join(nativeDirectory, 'lwjgl'), 'installed LWJGL native directory', 'directory')
  await realContainedPath(rootRealPath, path.join(lwjglNativeDirectory, 'lwjgl.dll'), 'installed LWJGL Windows library')

  const mainClass = profile.mainClass
  const javaMajorVersion = profile.javaVersion?.majorVersion || parent?.javaVersion?.majorVersion
  if (javaMajorVersion !== 25) throw new Error(`${PROFILE_ID} must select its Java 25 runtime`)
  const javaComponent = profile.javaVersion?.component || parent?.javaVersion?.component
  if (javaComponent !== 'java-runtime-epsilon') throw new Error(`${PROFILE_ID} has an unsupported Java runtime component`)

  return {
    rootRealPath,
    profile,
    parent,
    versionDirectory,
    clientJarPath: realGameJarPath,
    libraryPaths,
    assetRoot,
    assetIndexId: assetIndex.id,
    assetIndexPath: realAssetIndexPath,
    nativeDirectory,
    lwjglNativeDirectory,
    mainClass,
    javaComponent
  }
}

function parseMavenCoordinate (name) {
  const match = /^([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):([A-Za-z0-9_.+-]+)(?::([A-Za-z0-9_.-]+))?(?:@([A-Za-z0-9]+))?$/.exec(name)
  if (!match) throw new Error(`profile contains an unsafe Maven coordinate: ${String(name).slice(0, 120)}`)
  const [, group, artifact, version, classifier, extension = 'jar'] = match
  const groupPath = group.replaceAll('.', '/')
  const classifierSuffix = classifier ? `-${classifier}` : ''
  return {
    classifier,
    path: `${groupPath}/${artifact}/${version}/${artifact}-${version}${classifierSuffix}.${extension}`
  }
}

function ruleMatches (rule, platform, features) {
  if (!rule || typeof rule !== 'object') return false
  if (rule.os) {
    if (rule.os.name && rule.os.name !== platformName(platform)) return false
    if (rule.os.arch && rule.os.arch !== process.arch) return false
    if (rule.os.version) return false
  }
  if (rule.features) {
    for (const [name, expected] of Object.entries(rule.features)) {
      if (features[name] !== expected) return false
    }
  }
  return true
}

function platformName (platform) {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'osx'
  if (platform === 'linux') return 'linux'
  return 'unknown'
}

function rulesAllow (rules, platform, features = {}) {
  if (!Array.isArray(rules) || rules.length === 0) return true
  let allowed = false
  for (const rule of rules) {
    if (!ruleMatches(rule, platform, features)) continue
    if (rule.action === 'allow') allowed = true
    if (rule.action === 'disallow') allowed = false
  }
  return allowed
}

function libraryAllowedOnWindows (rules) {
  return rulesAllow(rules, 'win32')
}

function flattenArguments (entries, platform, features = {}) {
  const result = []
  for (const entry of entries || []) {
    if (typeof entry === 'string') {
      result.push(entry)
      continue
    }
    if (!entry || typeof entry !== 'object' || !rulesAllow(entry.rules, platform, features)) continue
    if (typeof entry.value === 'string') result.push(entry.value)
    else if (Array.isArray(entry.value) && entry.value.every(value => typeof value === 'string')) result.push(...entry.value)
  }
  return result
}

function makeOfflineIdentity (clientId, offlineUsername) {
  let username
  if (offlineUsername === undefined) {
    const suffix = crypto.createHash('sha256').update(clientId).digest('hex').slice(0, 10)
    username = `MF${suffix}`
  } else {
    if (typeof offlineUsername !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(offlineUsername)) {
      throw new TypeError('offlineUsername must be a 3-16 character ASCII Minecraft username')
    }
    username = offlineUsername
  }
  const uuidBytes = crypto.createHash('md5').update(`OfflinePlayer:${username}`).digest()
  uuidBytes[6] = (uuidBytes[6] & 0x0f) | 0x30
  uuidBytes[8] = (uuidBytes[8] & 0x3f) | 0x80
  const uuid = uuidBytes.toString('hex')
  return { username, uuid }
}

function buildServerListNbt (localServer, serverPackPolicy) {
  const server = {
    hidden: { type: 'byte', value: 1 },
    ip: { type: 'string', value: `${localServer.host}:${localServer.port}` },
    name: { type: 'string', value: 'Minecraft Server' }
  }
  if (serverPackPolicy === 'enabled') server.acceptTextures = { type: 'byte', value: 1 }
  if (serverPackPolicy === 'disabled') server.acceptTextures = { type: 'byte', value: 0 }
  return {
    type: 'compound',
    name: '',
    value: {
      servers: {
        type: 'list',
        value: { type: 'compound', value: [server] }
      }
    }
  }
}

function validateLocalServer (localServer) {
  if (localServer === undefined || localServer === null) return null
  if (!localServer || typeof localServer !== 'object') throw new TypeError('localServer must be an object')
  const host = localServer.host
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw new TypeError('localServer host must be localhost, 127.0.0.1, or ::1')
  const port = positiveInteger(localServer.port, 'localServer.port', 65535)
  return { host, port, address: host === '::1' ? `[::1]:${port}` : `${host}:${port}` }
}

function buildGameArguments (profile, options) {
  const { username, uuid, gameDir, assetRoot, assetIndexId, resolution, localServer } = options
  const platform = 'win32'
  const args = flattenArguments(profile.arguments.game, platform, {
    has_custom_resolution: true,
    has_quick_plays_support: Boolean(localServer),
    is_demo_user: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: Boolean(localServer),
    is_quick_play_realms: false
  })
  const values = new Map([
    ['--username', username],
    ['--version', PROFILE_ID],
    ['--gameDir', gameDir],
    ['--assetsDir', assetRoot],
    ['--assetIndex', assetIndexId],
    ['--uuid', uuid],
    ['--accessToken', '0'],
    ['--clientId', '00000000-0000-0000-0000-000000000000'],
    ['--xuid', '0'],
    ['--versionType', profile.type === 'release' ? 'release' : 'snapshot'],
    ['--width', String(resolution.width)],
    ['--height', String(resolution.height)]
  ])
  if (localServer) values.set('--quickPlayMultiplayer', localServer.address)

  const result = []
  const included = new Set()
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === '--demo' || flag === '--quickPlayPath' || flag === '--quickPlaySingleplayer' || flag === '--quickPlayRealms') {
      if (index + 1 < args.length && !args[index + 1].startsWith('--')) index++
      continue
    }
    if (!values.has(flag)) continue
    const metadataValue = args[index + 1]
    if (typeof metadataValue !== 'string' || metadataValue.startsWith('--')) continue
    result.push(flag, values.get(flag))
    included.add(flag)
    index++
  }
  for (const required of ['--username', '--version', '--gameDir', '--assetsDir', '--assetIndex', '--uuid', '--accessToken']) {
    if (!included.has(required)) throw new Error(`profile game arguments do not define required option ${required}`)
  }
  if (!included.has('--width') || !included.has('--height')) throw new Error('profile does not support a bounded custom render size')
  if (localServer && !included.has('--quickPlayMultiplayer')) throw new Error('profile does not support local quick-play multiplayer')
  return result
}

function safeJvmArguments (profile, lwjglNativeDirectory, runDirectory) {
  const flat = flattenArguments(profile.arguments.jvm, 'win32', {})
  const accepted = []
  for (let index = 0; index < flat.length; index++) {
    const argument = flat[index]
    if (argument === '-cp' || argument === '--class-path') {
      index++
      continue
    }
    if (argument === '--add-exports') {
      const value = flat[index + 1]
      if (typeof value === 'string' && /^java\.base\/[A-Za-z0-9_.]+=[A-Z0-9-]+$/.test(value)) {
        accepted.push(argument, value)
        index++
      }
      continue
    }
    if (argument === '--enable-native-access=ALL-UNNAMED' || argument === '-XX:StackShadowPages=32' || argument === '-XX:+UnlockDiagnosticVMOptions' || argument === '-XX:-UseBASE64Intrinsics' || argument === '-Xss1M') {
      if (!accepted.includes(argument)) accepted.push(argument)
      continue
    }
  }
  const nativeTmp = path.join(runDirectory, 'native-tmp')
  return [
    '-Xms512m',
    '-Xmx2048m',
    ...accepted,
    `-Djava.library.path=${lwjglNativeDirectory}`,
    `-Dorg.lwjgl.librarypath=${lwjglNativeDirectory}`,
    `-Djna.tmpdir=${path.join(nativeTmp, 'jna')}`,
    `-Dorg.lwjgl.system.SharedLibraryExtractPath=${path.join(nativeTmp, 'lwjgl')}`,
    `-Dio.netty.native.workdir=${path.join(nativeTmp, 'netty')}`,
    '-Dminecraft.launcher.brand=Mineflayer-Agent-Harness',
    '-Dminecraft.launcher.version=1'
  ]
}

function runtimePathForRoot (rootRealPath, javaComponent) {
  const architecture = process.arch === 'arm64' ? 'windows-arm64' : 'windows-x64'
  return path.join(rootRealPath, 'runtime', javaComponent, architecture, javaComponent, 'bin', 'java.exe')
}

async function resolveJavaPath (options, profileInfo) {
  if (options.javaPath !== undefined) {
    if (typeof options.javaPath !== 'string' || options.javaPath.trim() === '') throw new TypeError('javaPath must be a non-empty executable path')
    const explicitPath = path.resolve(options.javaPath)
    const stat = await fs.promises.lstat(explicitPath)
    if (!stat.isFile()) throw new Error('javaPath must point to a regular executable file')
    return await fs.promises.realpath(explicitPath)
  }
  const candidate = runtimePathForRoot(profileInfo.rootRealPath, profileInfo.javaComponent)
  return await realContainedPath(profileInfo.rootRealPath, candidate, 'installed Java 25 runtime')
}

async function createUniqueRunDirectory (outputRoot, clientId, bridgePort) {
  await fs.promises.mkdir(outputRoot, { recursive: true })
  const outputRootReal = await fs.promises.realpath(outputRoot)
  const clientRoot = path.join(outputRootReal, 'clients')
  try {
    await fs.promises.mkdir(clientRoot)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const clientRootReal = await fs.promises.realpath(clientRoot)
  const relativeClientRoot = path.relative(outputRootReal, clientRootReal)
  if (relativeClientRoot !== 'clients') throw new Error('outputRoot/clients must be a real directory directly inside outputRoot')

  const runDirectory = path.join(clientRootReal, `${clientId}-port-${bridgePort}`)
  await fs.promises.mkdir(runDirectory)
  const runReal = await fs.promises.realpath(runDirectory)
  const relativeRun = path.relative(clientRootReal, runReal)
  if (!relativeRun || relativeRun.startsWith('..') || path.isAbsolute(relativeRun)) throw new Error('isolated game directory escaped outputRoot')
  for (const child of ['mods', 'logs', 'screenshots', 'native-tmp']) await fs.promises.mkdir(path.join(runReal, child))
  return { outputRootReal, runDirectory: runReal }
}

async function reserveLoopbackPort () {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, BRIDGE_HOST, resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    await new Promise(resolve => server.close(resolve))
    throw new Error('could not allocate a local bridge port')
  }
  const port = address.port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

function createChildEnvironment () {
  const allowedNames = ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']
  const environment = {}
  for (const name of allowedNames) {
    const key = Object.keys(process.env).find(candidate => candidate.toLowerCase() === name.toLowerCase())
    if (key && process.env[key] !== undefined) environment[name] = process.env[key]
  }
  return environment
}

function validateRequest (op, args, resolution = { width: 8192, height: 8192 }) {
  if (!REQUEST_OPS.has(op)) throw new TypeError(`unsupported bridge operation: ${String(op)}`)
  const value = args || {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('bridge operation arguments must be an object')
  if (op === 'status' || op === 'settings' || op === 'interact' || op === 'attack' || op === 'closeScreen' || op === 'quit') return {}
  if (op === 'look') {
    return {
      yaw: finiteNumber(value.yaw, 'yaw', -360, 360),
      pitch: finiteNumber(value.pitch, 'pitch', -90, 90)
    }
  }
  if (op === 'key') {
    if (!KEY_NAMES.has(value.key)) throw new TypeError('key must be one of the supported movement keys')
    if (!['press', 'release'].includes(value.action)) throw new TypeError('key action must be press or release')
    return { key: value.key, action: value.action }
  }
  if (op === 'mouse') {
    const x = positiveOrZeroInteger(value.x, 'mouse.x', resolution.width - 1)
    const y = positiveOrZeroInteger(value.y, 'mouse.y', resolution.height - 1)
    if (!MOUSE_BUTTONS.has(value.button)) throw new TypeError('mouse button must be left, right, middle, or none')
    if (!MOUSE_ACTIONS.has(value.action)) throw new TypeError('mouse action must be move, press, release, or click')
    if (value.button === 'none' && value.action !== 'move') throw new TypeError('mouse button none is valid only for move')
    return { x, y, button: value.button, action: value.action }
  }
  if (op === 'keyboard') {
    if (!KEYBOARD_KEYS.has(value.key)) throw new TypeError('keyboard key is not supported')
    if (!KEYBOARD_ACTIONS.has(value.action)) throw new TypeError('keyboard action must be press, release, or tap')
    return { key: value.key, action: value.action }
  }
  if (op === 'screenshot') {
    const name = safeComponent(value.name, 'screenshot name', 64)
    const minFrameSequence = value.minFrameSequence === undefined
      ? 0
      : boundedInteger(value.minFrameSequence, 'screenshot.minFrameSequence', 0, Number.MAX_SAFE_INTEGER)
    return { name, minFrameSequence }
  }
  return {}
}

function positiveOrZeroInteger (value, name, max) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new TypeError(`${name} must be an integer from 0 to ${max}`)
  return value
}

function makeRequestLine (id, token, op, args) {
  const payload = { id, token, op, ...args }
  const line = `${JSON.stringify(payload)}\n`
  if (Buffer.byteLength(line, 'utf8') > MAX_REQUEST_BYTES) throw new Error('bridge request exceeds the 16 KiB limit')
  return line
}

function connectBridgeRequest ({ port, token, op, args, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, netImpl = net }) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID()
    let settled = false
    let data = ''
    const timer = setTimeout(() => finish(new Error(`bridge ${op} request timed out`)), timeoutMs)
    const socket = netImpl.createConnection({ host: BRIDGE_HOST, port })
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners('data')
      socket.destroy()
      if (error) reject(error)
      else resolve(result)
    }
    socket.once('error', error => finish(new Error(`bridge ${op} connection failed: ${error.code || 'socket-error'}`)))
    socket.once('connect', () => {
      try {
        socket.write(makeRequestLine(id, token, op, args))
      } catch (error) {
        finish(error)
      }
    })
    socket.on('data', chunk => {
      data += chunk.toString('utf8')
      if (Buffer.byteLength(data, 'utf8') > MAX_RESPONSE_BYTES) {
        finish(new Error('bridge response exceeds the 256 KiB limit'))
        return
      }
      const newline = data.indexOf('\n')
      if (newline < 0) return
      if (newline !== data.length - 1) {
        finish(new Error('bridge returned more than one response line'))
        return
      }
      let response
      try {
        response = JSON.parse(data.slice(0, newline))
      } catch {
        finish(new Error('bridge returned invalid JSON'))
        return
      }
      if (!response || response.id !== id || typeof response.ok !== 'boolean') {
        finish(new Error('bridge response did not match its request'))
        return
      }
      if (response.ok) {
        if (!response.result || typeof response.result !== 'object' || Array.isArray(response.result)) {
          finish(new Error('bridge success response is missing a result object'))
          return
        }
        finish(null, response.result)
        return
      }
      const code = typeof response.error?.code === 'string' ? response.error.code.slice(0, 64) : 'bridge-error'
      const message = typeof response.error?.message === 'string' ? response.error.message.slice(0, 512) : 'request failed'
      const safeCode = code.split(token).join('[redacted]')
      const safeMessage = message.split(token).join('[redacted]')
      finish(new Error(`bridge ${op} failed (${safeCode}): ${safeMessage}`))
    })
    socket.once('end', () => {
      if (!settled) finish(new Error('bridge closed before returning a complete response line'))
    })
    socket.once('close', () => {
      if (!settled) finish(new Error('bridge closed before returning a complete response line'))
    })
  })
}

function createBoundedLogWriter (filePath, token, maxBytes = MAX_LOG_BYTES) {
  const stream = fs.createWriteStream(filePath, { flags: 'wx' })
  let written = 0
  let truncated = false
  const write = chunk => {
    if (stream.destroyed || stream.writableEnded || truncated) return
    const redacted = chunk.toString('utf8').split(token).join('[bridge-token-redacted]')
    const bytes = Buffer.from(redacted, 'utf8')
    if (written + bytes.length <= maxBytes) {
      written += bytes.length
      stream.write(bytes)
      return
    }
    const remaining = Math.max(0, maxBytes - written)
    if (remaining > 0) stream.write(bytes.subarray(0, remaining))
    written = maxBytes
    truncated = true
    stream.end('\n[log truncated at configured size limit]\n')
  }
  return { stream, write }
}

function sleep (durationMs) {
  return new Promise(resolve => setTimeout(resolve, durationMs))
}

class RenderedClientSession extends EventEmitter {
  constructor (options) {
    super()
    Object.assign(this, options)
    this.closed = false
    this._quitRequested = false
    this._requestQueue = Promise.resolve()
    this._exit = null
    this._closePromise = null
    this._exitPromise = new Promise(resolve => {
      this.child.once('close', (code, signal) => {
        this._exit = { code, signal, at: new Date().toISOString() }
        this.metadata.state = 'exited'
        this.metadata.exitCode = code
        this.metadata.exitSignal = signal
        this.metadata.exitedAt = this._exit.at
        this._writeMetadata().catch(error => this.emit('warning', error))
        this.emit('exit', this._exit)
        resolve(this._exit)
      })
      this.child.once('error', error => {
        this.metadata.processError = error.code || 'spawn-error'
        this._writeMetadata().catch(writeError => this.emit('warning', writeError))
        this.emit('warning', error)
      })
    })
    this._stdoutLog = createBoundedLogWriter(this.stdoutPath, this.bridgeToken, this.maxLogBytes)
    this._stderrLog = createBoundedLogWriter(this.stderrPath, this.bridgeToken, this.maxLogBytes)
    this.child.stdout?.on('data', this._stdoutLog.write)
    this.child.stderr?.on('data', this._stderrLog.write)
  }

  async _writeMetadata () {
    await fs.promises.writeFile(this.metadataPath, `${JSON.stringify(this.metadata, null, 2)}\n`, { encoding: 'utf8' })
  }

  _enqueue (op, args, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('rendered client session is closed'))
    const validatedArgs = validateRequest(op, args, this.resolution)
    const call = this._requestQueue.then(async () => {
      if (this._exit) throw new Error('rendered client process has exited')
      const requestedAt = new Date().toISOString()
      const result = await connectBridgeRequest({
        port: this.bridgePort,
        token: this.bridgeToken,
        op,
        args: validatedArgs,
        timeoutMs: timeoutMs || this.requestTimeoutMs
      })
      const completedAt = new Date().toISOString()
      if (ACTION_OPS.has(op)) {
        const action = {
          actionId: result.actionId || null,
          operation: op,
          requestedAt,
          completedAt,
          completedAtEpochMs: Number.isSafeInteger(result.completedAtEpochMs) ? result.completedAtEpochMs : null,
          frameSequence: Number.isSafeInteger(result.frameSequence) ? result.frameSequence : Number.isSafeInteger(result.clientFrameSequence) ? result.clientFrameSequence : null,
          windowActive: typeof result.windowActive === 'boolean' ? result.windowActive : null,
          nativeWindowFocused: typeof result.nativeWindowFocused === 'boolean' ? result.nativeWindowFocused : null,
          nativeWindowFocusable: typeof result.nativeWindowFocusable === 'boolean' ? result.nativeWindowFocusable : null,
          backgroundModeEnabled: typeof result.backgroundModeEnabled === 'boolean' ? result.backgroundModeEnabled : null,
          arguments: validatedArgs
        }
        this.metadata.actions ||= []
        this.metadata.actions.push(action)
        if (this.metadata.actions.length > MAX_ACTION_HISTORY) this.metadata.actions.splice(0, this.metadata.actions.length - MAX_ACTION_HISTORY)
        this.metadata.lastAction = action
        await this._writeMetadata()
      }
      return result
    })
    this._requestQueue = call.catch(() => {})
    return call
  }

  async status () {
    const result = await this._enqueue('status', {})
    const usernameMatches = result.username === this.username || (result.connected === false && result.username === null)
    if (result.clientId !== this.clientId || !usernameMatches) {
      throw new Error(`bridge status identity does not match this isolated client (expected clientId=${this.clientId}, username=${this.username}; observed clientId=${String(result.clientId)}, username=${String(result.username)}, connected=${String(result.connected)})`)
    }
    if (result.contentWidth !== this.resolution.width || result.contentHeight !== this.resolution.height) {
      throw new Error('bridge content dimensions do not match this client resolution')
    }
    if (!Number.isSafeInteger(result.frameSequence) || result.frameSequence < 0 || !Number.isSafeInteger(result.lastRenderedAtEpochMs) || result.lastRenderedAtEpochMs < 0) {
      throw new Error('bridge status is missing rendered-frame sequence evidence')
    }
    return result
  }

  async settings () {
    return validateClientRenderSettings(await this._enqueue('settings', {}), this.resolution)
  }

  async focus () {
    if (this.backgroundMode) throw new Error('window focus is disabled for this background rendered client')
    if (this.closed || this._exit) throw new Error('rendered client session is not running')
    if (!Number.isSafeInteger(this.child?.pid) || this.child.pid < 1) throw new Error('rendered client process has no valid PID for window focus')
    const result = await this.focusWindowImpl(this.child.pid, { timeoutMs: this.focusTimeoutMs })
    if (!result || result.focused !== true || result.pid !== this.child.pid || !Number.isSafeInteger(result.windowHandle) || result.windowHandle < 1) {
      throw new Error('window focus implementation did not verify the rendered client foreground window')
    }
    this.metadata.lastFocusedAt = new Date().toISOString()
    this.metadata.lastFocusPid = result.pid
    this.metadata.lastFocusWindowHandle = result.windowHandle
    await this._writeMetadata()
    return { focused: true, pid: result.pid, windowHandle: result.windowHandle }
  }

  async look ({ yaw, pitch } = {}) { return await this._enqueue('look', { yaw, pitch }) }
  async key ({ key, action } = {}) { return await this._enqueue('key', { key, action }) }
  async mouse ({ x, y, button, action } = {}) {
    const result = await this._enqueue('mouse', { x, y, button, action })
    if (result.contentWidth !== this.resolution.width || result.contentHeight !== this.resolution.height) {
      throw new Error('bridge mouse content dimensions do not match this client resolution')
    }
    return result
  }

  async keyboard ({ key, action } = {}) { return await this._enqueue('keyboard', { key, action }) }
  async interact () { return await this._enqueue('interact', {}) }
  async attack () { return await this._enqueue('attack', {}) }
  async closeScreen () { return await this._enqueue('closeScreen', {}) }

  async screenshot ({ name, afterFrameSequence } = {}) {
    const minFrameSequence = afterFrameSequence === undefined ? (await this.status()).frameSequence : boundedInteger(afterFrameSequence, 'afterFrameSequence', 0, Number.MAX_SAFE_INTEGER)
    const result = await this._enqueue('screenshot', { name, minFrameSequence })
    if (typeof result.relativePath !== 'string' || !new RegExp(`^${name}\\.png$`).test(result.relativePath)) {
      throw new Error('bridge screenshot result returned an unsafe filename')
    }
    if (!Number.isSafeInteger(result.width) || result.width < 1 || !Number.isSafeInteger(result.height) || result.height < 1 || !/^[a-f0-9]{64}$/i.test(result.sha256 || '')) {
      throw new Error('bridge screenshot result is missing dimensions or a SHA-256 digest')
    }
    if (!Number.isSafeInteger(result.frameSequence) || result.frameSequence <= minFrameSequence ||
      !Number.isSafeInteger(result.capturedAtEpochMs) || typeof result.windowActive !== 'boolean' ||
      typeof result.nativeWindowFocused !== 'boolean' || typeof result.nativeWindowFocusable !== 'boolean' || typeof result.backgroundModeEnabled !== 'boolean' ||
      result.minFrameSequence !== minFrameSequence || typeof result.actionId !== 'string') {
      throw new Error('bridge screenshot did not prove a newly rendered frame with action and focus metadata')
    }
    const screenshotPath = path.join(this.screenshotsDir, result.relativePath)
    const relativePath = path.relative(this.screenshotsDir, screenshotPath)
    if (relativePath === '' || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      throw new Error('bridge screenshot result escaped the isolated screenshot directory')
    }
    const screenshotStat = await fs.promises.lstat(screenshotPath)
    if (!screenshotStat.isFile() || screenshotStat.isSymbolicLink() || screenshotStat.size > 64 * 1024 * 1024) {
      throw new Error('bridge screenshot is not a bounded regular file')
    }
    const [realScreenshotRoot, realScreenshotPath] = await Promise.all([
      fs.promises.realpath(this.screenshotsDir),
      fs.promises.realpath(screenshotPath)
    ])
    const realRelativePath = path.relative(realScreenshotRoot, realScreenshotPath)
    if (realRelativePath === '' || realRelativePath.startsWith('..') || path.isAbsolute(realRelativePath)) {
      throw new Error('bridge screenshot resolves outside the isolated screenshot directory')
    }
    const screenshotBytes = await fs.promises.readFile(screenshotPath)
    const screenshotSha256 = crypto.createHash('sha256').update(screenshotBytes).digest('hex')
    if (screenshotSha256 !== result.sha256.toLowerCase()) throw new Error('bridge screenshot SHA-256 does not match the written PNG')
    return {
      relativePath: result.relativePath,
      width: result.width,
      height: result.height,
      sha256: screenshotSha256,
      path: screenshotPath,
      actionId: result.actionId,
      frameSequence: result.frameSequence,
      minFrameSequence: result.minFrameSequence,
      capturedAtEpochMs: result.capturedAtEpochMs,
      windowActive: result.windowActive,
      nativeWindowFocused: result.nativeWindowFocused,
      nativeWindowFocusable: result.nativeWindowFocusable,
      backgroundModeEnabled: result.backgroundModeEnabled
    }
  }

  async quit () {
    if (this._quitRequested || this._exit) return { requested: false }
    this._quitRequested = true
    await this._enqueue('quit', {})
    return { requested: true }
  }

  async waitForBridge (timeoutMs = this.bridgeReadyTimeoutMs) {
    const deadline = Date.now() + timeoutMs
    let lastError
    while (Date.now() < deadline) {
      if (this._exit) throw new Error(`Minecraft client exited before the bridge became ready (${this._exit.code ?? this._exit.signal ?? 'unknown'})`)
      try {
        const result = await this.status()
        this.metadata.state = 'ready'
        this.metadata.readyAt = new Date().toISOString()
        await this._writeMetadata()
        return result
      } catch (error) {
        lastError = error
        await sleep(Math.min(250, Math.max(1, deadline - Date.now())))
      }
    }
    throw new Error(`Fabric bridge did not become ready within ${timeoutMs} ms: ${lastError?.message || 'no response'}`)
  }

  async close ({ timeoutMs = 7000 } = {}) {
    if (this._closePromise) return await this._closePromise
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 30000) throw new TypeError('close timeoutMs must be from 250 to 30000')
    this._closePromise = (async () => {
      this.closed = true
      this.metadata.state = 'stopping'
      this.metadata.stoppingAt = new Date().toISOString()
      await this._writeMetadata()
      let graceful = false
      if (!this._exit) {
        try {
          await connectBridgeRequest({
            port: this.bridgePort,
            token: this.bridgeToken,
            op: 'quit',
            args: {},
            timeoutMs: Math.min(1500, timeoutMs)
          })
          graceful = true
        } catch (error) {
          this.metadata.quitRequestError = error.message.slice(0, 512)
        }
      }
      let exit = this._exit
      if (!exit) {
        exit = await Promise.race([
          this._exitPromise,
          sleep(timeoutMs).then(() => null)
        ])
      }
      let forced = false
      if (!exit) {
        forced = true
        try { this.child.kill('SIGTERM') } catch {}
        exit = await Promise.race([
          this._exitPromise,
          sleep(Math.min(2000, timeoutMs)).then(() => null)
        ])
      }
      if (!exit) {
        try { this.child.kill('SIGKILL') } catch {}
        exit = await Promise.race([
          this._exitPromise,
          sleep(1000).then(() => null)
        ])
      }
      this._stdoutLog.stream.end()
      this._stderrLog.stream.end()
      this.metadata.state = exit ? 'closed' : 'process-exit-unconfirmed'
      this.metadata.closedAt = new Date().toISOString()
      this.metadata.gracefulQuitAcknowledged = graceful
      this.metadata.forcedTermination = forced
      await this._writeMetadata()
      if (!exit) throw new Error(`Minecraft process exit was not confirmed; preserve isolated directory ${this.gameDir}`)
      return { graceful, forced, exitCode: exit.code, signal: exit.signal, gameDir: this.gameDir }
    })()
    return await this._closePromise
  }
}

async function buildLaunchSpec (options) {
  const platform = options.platform || process.platform
  if (platform !== 'win32') throw new Error('the rendered client session currently supports Windows installations only')
  const localServer = validateLocalServer(options.localServer)
  const serverPackPolicy = options.serverPackPolicy ?? 'prompt'
  if (!SERVER_PACK_POLICIES.has(serverPackPolicy)) throw new TypeError('serverPackPolicy must be prompt, enabled, or disabled')
  const backgroundMode = options.backgroundMode ?? false
  if (typeof backgroundMode !== 'boolean') throw new TypeError('backgroundMode must be a boolean')
  const minecraftRoot = resolveMinecraftRoot(options.minecraftRoot)
  const profileInfo = await resolveProfile(minecraftRoot)
  const clientId = safeComponent(options.clientId || crypto.randomUUID().replaceAll('-', '').slice(0, 12), 'clientId', 32)
  const identity = makeOfflineIdentity(clientId, options.offlineUsername)
  const resolution = options.resolution || { width: 1280, height: 720 }
  const width = positiveInteger(resolution.width, 'resolution.width', 8192)
  const height = positiveInteger(resolution.height, 'resolution.height', 8192)
  if (width < 320 || height < 240) throw new TypeError('resolution must be at least 320x240')
  const renderSettings = validateRenderSettings(options.renderSettings, { width, height })
  const outputRoot = options.outputRoot
  if (typeof outputRoot !== 'string' || outputRoot.trim() === '') throw new TypeError('outputRoot is required and must be a non-empty path')
  const port = options.bridgePort === undefined ? await (options.allocatePortImpl || reserveLoopbackPort)() : positiveInteger(options.bridgePort, 'bridgePort', 65535)
  positiveInteger(port, 'bridgePort', 65535)
  const bridgeToken = options.bridgeToken || crypto.randomBytes(32).toString('base64url')
  if (typeof bridgeToken !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(bridgeToken)) throw new TypeError('bridgeToken must be a random base64url token')
  const bridgeJarPath = options.bridgeJarPath
  if (typeof bridgeJarPath !== 'string' || bridgeJarPath.trim() === '') throw new TypeError('bridgeJarPath is required')
  const bridgeJarResolved = path.resolve(bridgeJarPath)
  const bridgeJarStat = await fs.promises.lstat(bridgeJarResolved)
  if (!bridgeJarStat.isFile() || path.extname(bridgeJarResolved).toLowerCase() !== '.jar') throw new Error('bridgeJarPath must be a regular local .jar file')
  const sourceBridgeJar = await fs.promises.realpath(bridgeJarResolved)
  const javaPath = await resolveJavaPath(options, profileInfo)
  const { outputRootReal, runDirectory } = await createUniqueRunDirectory(path.resolve(outputRoot), clientId, port)
  const optionsText = serializeRenderSettingsOptions(renderSettings, { width, height })
  await fs.promises.writeFile(path.join(runDirectory, 'options.txt'), optionsText, { encoding: 'utf8', flag: 'wx' })
  if (localServer) {
    await fs.promises.writeFile(path.join(runDirectory, 'servers.dat'), nbt.writeUncompressed(buildServerListNbt(localServer, serverPackPolicy)), { flag: 'wx' })
  }
  const modsDir = path.join(runDirectory, 'mods')
  const copiedBridgeJar = path.join(modsDir, 'mineflayer-client-bridge.jar')
  await fs.promises.copyFile(sourceBridgeJar, copiedBridgeJar, fs.constants.COPYFILE_EXCL)

  const gameArgs = buildGameArguments(profileInfo.profile, {
    username: identity.username,
    uuid: identity.uuid,
    gameDir: runDirectory,
    assetRoot: profileInfo.assetRoot,
    assetIndexId: profileInfo.assetIndexId,
    resolution: { width, height },
    localServer
  })
  const classpath = [profileInfo.clientJarPath, ...profileInfo.libraryPaths].join(path.delimiter)
  if (classpath.length > 28000) throw new Error('local Minecraft classpath exceeds the Windows launch argument size limit')
  const jvmArgs = safeJvmArguments(profileInfo.profile, profileInfo.lwjglNativeDirectory, runDirectory)
  jvmArgs.push(
    `-Dmineflayer.clientBridge.port=${port}`,
    `-Dmineflayer.clientBridge.token=${bridgeToken}`,
    `-Dmineflayer.clientBridge.outputDir=${path.join(runDirectory, 'screenshots')}`,
    `-Dmineflayer.clientBridge.clientId=${clientId}`,
    `-Dmineflayer.clientBridge.backgroundMode=${backgroundMode}`,
    '-cp',
    classpath,
    profileInfo.mainClass,
    ...gameArgs
  )
  if (jvmArgs.some(argument => typeof argument !== 'string' || argument.includes('\0'))) throw new Error('launch arguments contain an invalid value')
  return {
    profileInfo,
    outputRootReal,
    runDirectory,
    gameDir: runDirectory,
    screenshotsDir: path.join(runDirectory, 'screenshots'),
    logsDir: path.join(runDirectory, 'logs'),
    metadataPath: path.join(runDirectory, 'run-metadata.json'),
    stdoutPath: path.join(runDirectory, 'logs', 'client.stdout.log'),
    stderrPath: path.join(runDirectory, 'logs', 'client.stderr.log'),
    copiedBridgeJar,
    javaPath,
    args: jvmArgs,
    clientId,
    bridgePort: port,
    bridgeToken,
    username: identity.username,
    uuid: identity.uuid,
    localServer,
    resolution: { width, height },
    renderSettings,
    serverPackPolicy,
    backgroundMode
  }
}

async function createRenderedClientSession (options = {}) {
  const spawnImpl = options.spawnImpl || spawn
  if (typeof spawnImpl !== 'function') throw new TypeError('spawnImpl must be a function')
  const focusWindowImpl = options.focusWindowImpl || focusProcessWindow
  if (typeof focusWindowImpl !== 'function') throw new TypeError('focusWindowImpl must be a function')
  const focusTimeoutMs = options.focusTimeoutMs === undefined ? DEFAULT_FOCUS_TIMEOUT_MS : positiveInteger(options.focusTimeoutMs, 'focusTimeoutMs', 15000)
  if (focusTimeoutMs < 1000) throw new TypeError('focusTimeoutMs must be at least 1000 ms')
  const maxLogBytes = options.maxLogBytes === undefined ? MAX_LOG_BYTES : positiveInteger(options.maxLogBytes, 'maxLogBytes', MAX_LOG_BYTES)
  const bridgeReadyTimeoutMs = options.bridgeReadyTimeoutMs === undefined ? DEFAULT_BRIDGE_READY_TIMEOUT_MS : positiveInteger(options.bridgeReadyTimeoutMs, 'bridgeReadyTimeoutMs', 120000)
  const requestTimeoutMs = options.requestTimeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : positiveInteger(options.requestTimeoutMs, 'requestTimeoutMs', 30000)
  const launchSpec = await buildLaunchSpec(options)
  const metadata = {
    schemaVersion: 1,
    state: 'prepared',
    clientId: launchSpec.clientId,
    minecraftVersion: PROFILE_ID,
    mainClass: launchSpec.profileInfo.mainClass,
    username: launchSpec.username,
    uuid: launchSpec.uuid,
    gameDir: launchSpec.gameDir,
    screenshotsDir: launchSpec.screenshotsDir,
    bridgeHost: BRIDGE_HOST,
    bridgePort: launchSpec.bridgePort,
    resolution: launchSpec.resolution,
    requestedRenderSettings: launchSpec.renderSettings,
    renderSettings: null,
    renderSettingsObservation: null,
    clientSettingsObservation: null,
    serverPackPolicy: launchSpec.serverPackPolicy,
    backgroundMode: launchSpec.backgroundMode,
    actions: [],
    localServer: launchSpec.localServer ? { host: launchSpec.localServer.host, port: launchSpec.localServer.port } : null,
    stdoutPath: launchSpec.stdoutPath,
    stderrPath: launchSpec.stderrPath,
    bridgeJarPath: launchSpec.copiedBridgeJar,
    startedAt: new Date().toISOString()
  }
  const javaPathForMetadata = path.basename(launchSpec.javaPath)
  const env = createChildEnvironment()
  let child
  try {
    child = spawnImpl(launchSpec.javaPath, launchSpec.args, {
      cwd: launchSpec.gameDir,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    metadata.state = 'spawn-failed'
    metadata.javaExecutable = javaPathForMetadata
    metadata.processError = error.code || 'spawn-error'
    await fs.promises.writeFile(launchSpec.metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')
    throw new Error(`could not start the isolated ${PROFILE_ID} client: ${error.code || 'spawn-error'}`)
  }
  metadata.state = 'starting'
  metadata.javaExecutable = javaPathForMetadata
  metadata.pid = Number.isSafeInteger(child.pid) ? child.pid : null
  await fs.promises.writeFile(launchSpec.metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')

  const session = new RenderedClientSession({
    child,
    clientId: launchSpec.clientId,
    bridgePort: launchSpec.bridgePort,
    bridgeToken: launchSpec.bridgeToken,
    username: launchSpec.username,
    uuid: launchSpec.uuid,
    gameDir: launchSpec.gameDir,
    screenshotsDir: launchSpec.screenshotsDir,
    stdoutPath: launchSpec.stdoutPath,
    stderrPath: launchSpec.stderrPath,
    metadataPath: launchSpec.metadataPath,
    metadata,
    requestTimeoutMs,
    bridgeReadyTimeoutMs,
    focusWindowImpl,
    focusTimeoutMs,
    resolution: launchSpec.resolution,
    renderSettings: launchSpec.renderSettings,
    backgroundMode: launchSpec.backgroundMode,
    maxLogBytes
  })
  try {
    await session.waitForBridge(bridgeReadyTimeoutMs)
    const optionsFilePath = path.join(session.gameDir, 'options.txt')
    const optionsStat = await fs.promises.lstat(optionsFilePath)
    if (!optionsStat.isFile() || optionsStat.isSymbolicLink() || optionsStat.size > 64 * 1024) {
      throw new Error('isolated options.txt is not a bounded regular file')
    }
    const observedSettings = parseRenderSettingsOptions(await fs.promises.readFile(optionsFilePath, 'utf8'), session.resolution)
    const matchesRequested = RENDER_SETTING_KEYS.every(key => observedSettings[key] === launchSpec.renderSettings[key])
    const observation = {
      source: 'isolated-game-directory/options.txt after bridge-ready',
      optionsFilePath,
      observedAt: new Date().toISOString(),
      values: observedSettings,
      matchesRequested,
      runtimeOptionsConfirmed: false
    }
    const clientSettings = await session.settings()
    const clientSettingMismatches = RENDER_SETTING_KEYS.filter(key => clientSettings[key] !== launchSpec.renderSettings[key])
    if (clientSettings.windowResolution.width !== launchSpec.resolution.width || clientSettings.windowResolution.height !== launchSpec.resolution.height) {
      clientSettingMismatches.push('windowResolution')
    }
    const clientSettingsObservation = {
      source: 'Minecraft Options and Window on client thread after bridge-ready',
      observedAt: new Date().toISOString(),
      values: clientSettings,
      matchesRequested: clientSettingMismatches.length === 0,
      mismatchedFields: clientSettingMismatches
    }
    session.renderSettings = Object.fromEntries(RENDER_SETTING_KEYS.map(key => [key, clientSettings[key]]))
    session.renderSettingsObservation = observation
    session.clientSettingsObservation = clientSettingsObservation
    metadata.renderSettings = session.renderSettings
    metadata.renderSettingsObservation = observation
    metadata.clientSettingsObservation = clientSettingsObservation
    await session._writeMetadata()
    if (clientSettingMismatches.length > 0) {
      throw new Error(`rendered client settings do not match requested values: ${clientSettingMismatches.join(', ')}`)
    }
  } catch (error) {
    try { await session.close({ timeoutMs: 2000 }) } catch {}
    throw error
  }
  return session
}

module.exports = {
  PROFILE_ID,
  DEFAULT_BRIDGE_READY_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  MAX_LOG_BYTES,
  SERVER_PACK_POLICIES,
  DEFAULT_RENDER_SETTINGS,
  validateRenderSettings,
  serializeFovOptionValue,
  deserializeFovOptionValue,
  serializeRenderSettingsOptions,
  parseRenderSettingsOptions,
  resolveMinecraftRoot,
  resolveProfile,
  buildLaunchSpec,
  buildServerListNbt,
  createRenderedClientSession,
  RenderedClientSession,
  reserveLoopbackPort,
  validateRequest,
  makeOfflineIdentity
}
