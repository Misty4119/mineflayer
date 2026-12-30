'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { assertSubmodulesInitialized } = require('./portableBundleSubmodules')
const { synchronizePortableLockVersion } = require('./portableBundleLock')

const repoRoot = path.resolve(__dirname, '..')
const rc2Root = path.resolve(repoRoot, '..', '..')
const sourcePackage = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const sourceLock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'))
const outputRoot = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(rc2Root, 'artifacts', 'portable-minecraft-26.4.1')
const projectDir = path.join(outputRoot, 'project')
const packagesDir = path.join(outputRoot, 'packages')
const bridgeRelativePath = 'tools/agent-harness/fabric-client-bridge/build/libs/mineflayer-client-bridge-0.1.0-rc1.jar'
const bridgeLicenseRelativePath = 'tools/agent-harness/fabric-client-bridge/LICENSE'

function sha256 (file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function inside (root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function run (command, args, cwd) {
  let actualCommand = command
  let actualArgs = args
  const env = { ...process.env }
  if (command === 'npm') {
    const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (!fs.existsSync(npmCli)) throw new Error(`Cannot find npm CLI: ${npmCli}`)
    actualCommand = process.execPath
    actualArgs = [npmCli, ...args]
    // A bundle generated via `npm run` inherits npm's source-worktree prefix.
    // Remove lifecycle context so npm resolves the bundle at cwd instead.
    for (const key of Object.keys(env)) {
      if (key.startsWith('npm_package_') || key.startsWith('npm_lifecycle_')) delete env[key]
    }
    delete env.npm_config_local_prefix
    delete env.npm_execpath
    delete env.INIT_CWD
  }
  const result = spawnSync(actualCommand, actualArgs, {
    cwd,
    encoding: 'utf8',
    shell: false,
    env,
    windowsHide: true
  })
  if (result.error || result.status !== 0) {
    throw new Error(`${actualCommand} ${actualArgs.join(' ')} failed in ${cwd}: ${result.error?.message || result.stderr || result.stdout}`)
  }
  return result.stdout
}

function gitInfo (cwd) {
  const commit = run('git', ['rev-parse', 'HEAD'], cwd).trim()
  const dirty = run('git', ['status', '--porcelain'], cwd).trim().length > 0
  return { commit, dirty }
}

function packageNameFromLockKey (key, record) {
  if (record.name) return record.name
  const marker = 'node_modules/'
  const index = key.lastIndexOf(marker)
  return index === -1 ? key : key.slice(index + marker.length)
}

const privateDirectoryNames = new Set([
  '.auth',
  '.cache',
  '.minecraft',
  '.mojang',
  '.msal',
  '.npm',
  '.ssh',
  'accounts',
  'auth',
  'auth-cache',
  'auth_cache',
  'authcache',
  'authentication-cache',
  'captures',
  'capture',
  'crash-reports',
  'logs',
  'mojang',
  'msal',
  'msal-cache',
  'packet-capture',
  'packet-captures',
  'packet_captures',
  'saves',
  'sessions',
  'world',
  'worlds'
])
const sourceTreeDirectoryNames = new Set(['examples', 'lib', 'src', 'test', 'tests'])

function privatePathReason (relative, isDirectory) {
  const parts = relative.split(/[\\/]+/).filter(Boolean)
  const fileName = (parts[parts.length - 1] || '').toLowerCase()
  for (let index = 2; index < parts.length; index++) {
    if (parts[index - 2].toLowerCase() === 'agent-harness' && parts[index - 1].toLowerCase() === 'test' && parts[index].toLowerCase().startsWith('.rendered-client-session-test-')) {
      return 'generated rendered-client test workspace'
    }
  }
  for (let index = 0; index < parts.length; index++) {
    const name = parts[index].toLowerCase()
    const partIsDirectory = index < parts.length - 1 || isDirectory
    const isSourceCodePath = parts.slice(0, index).some(part => sourceTreeDirectoryNames.has(part.toLowerCase()))
    const isSourceServerOrWorld = isSourceCodePath && ['server', 'servers', 'world', 'worlds'].includes(name)
    if (privateDirectoryNames.has(name) && !isSourceServerOrWorld) return 'private data directory'
    if (partIsDirectory && !isSourceServerOrWorld && /^(?:servers?(?:$|[-. ])|world(?:$|[-. ])|minecraft[-. ]?server(?:$|[-. ])|server_\d)/.test(name)) return 'server data directory'
    if (/^\.env(?:\..*)?$/.test(name) || name === '.npmrc' || name === 'eula.txt') return 'credentials or local configuration file'
    if (/^(?:credentials?|secrets?|tokens?|sessions?)(?:\..*)?$/.test(name) || /^(?:auth(?:entication)?|accounts?|profiles?)\.(?:json|ya?ml|dat)$/.test(name) || /^(?:server\.properties|launcher_profiles\.json|usercache\.json)$/.test(name) || /(?:credential|secret|token|auth[-_. ]?cache)/.test(name)) return 'credentials or authentication cache'
  }
  if (!isDirectory && /\.(?:log(?:\..*)?|pcap(?:ng)?(?:\..*)?|har(?:\..*)?|capture)$/i.test(fileName)) return 'private log or capture file'
  return null
}

if (fs.existsSync(outputRoot)) {
  console.error(`Refusing to overwrite existing portable bundle: ${outputRoot}`)
  process.exit(1)
}
if (inside(repoRoot, outputRoot)) throw new Error(`Portable bundle output must be outside the Mineflayer source tree: ${outputRoot}`)

const bridgeSourcePath = path.join(repoRoot, ...bridgeRelativePath.split('/'))
const bridgeLicenseSourcePath = path.join(repoRoot, ...bridgeLicenseRelativePath.split('/'))
if (!fs.existsSync(bridgeSourcePath)) {
  throw new Error(`Built Fabric client bridge jar is missing: ${bridgeSourcePath}. Build the bridge with JDK 25 before creating the portable bundle.`)
}
if (!fs.existsSync(bridgeLicenseSourcePath)) throw new Error(`Fabric client bridge license is missing: ${bridgeLicenseSourcePath}`)
const bridgeSourceStat = fs.lstatSync(bridgeSourcePath)
const bridgeSourceRealPath = fs.realpathSync(bridgeSourcePath)
if (!bridgeSourceStat.isFile() || bridgeSourceStat.isSymbolicLink() || !inside(repoRoot, bridgeSourceRealPath)) {
  throw new Error(`Fabric client bridge artifact is not a regular file inside the source tree: ${bridgeSourcePath}`)
}
const bridgeLicenseStat = fs.lstatSync(bridgeLicenseSourcePath)
if (!bridgeLicenseStat.isFile() || bridgeLicenseStat.isSymbolicLink()) throw new Error(`Fabric client bridge license is not a regular file: ${bridgeLicenseSourcePath}`)
const bridgeLicenseText = fs.readFileSync(bridgeLicenseSourcePath, 'utf8')
if (!/Creative Commons Zero v1\.0 Universal|CC0 1\.0 Universal/i.test(bridgeLicenseText)) {
  throw new Error(`Fabric client bridge license does not identify CC0-1.0: ${bridgeLicenseSourcePath}`)
}

const localDependencies = Object.entries(sourcePackage.dependencies || {})
  .filter(([, spec]) => typeof spec === 'string' && spec.startsWith('file:../'))
  .map(([name, spec]) => {
    const sourceDir = path.resolve(repoRoot, spec.slice('file:'.length))
    const pkg = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'))
    if (pkg.name !== name) throw new Error(`Dependency name mismatch: ${name} points to ${pkg.name} at ${sourceDir}`)
    assertSubmodulesInitialized(run('git', ['submodule', 'status', '--recursive'], sourceDir), name)
    for (const [depName, depSpec] of Object.entries(pkg.dependencies || {})) {
      if (typeof depSpec === 'string' && depSpec.startsWith('file:')) {
        throw new Error(`Local package ${name} has an unbundled file dependency ${depName}=${depSpec}`)
      }
    }
    const worktreeRoot = path.resolve(rc2Root, 'worktrees')
    const relative = path.relative(worktreeRoot, sourceDir)
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Local dependency escapes RC2 worktrees: ${sourceDir}`)
    return { name, sourceDir, version: pkg.version, source: gitInfo(sourceDir) }
  })

fs.mkdirSync(projectDir, { recursive: true })
fs.mkdirSync(packagesDir, { recursive: true })

fs.cpSync(repoRoot, projectDir, {
  recursive: true,
  filter (source) {
    const relative = path.relative(repoRoot, source)
    if (!relative) return true
    const parts = relative.split(path.sep)
    if (parts.some(part => ['.git', '.superpowers', '.gradle', 'node_modules'].includes(part))) return false
    if (parts[0] === 'tools' && parts[1] === 'agent-harness' && parts[2] === 'plugin-compatibility') return false
    if (parts[0] === 'tools' && parts[1] === 'agent-harness' && parts[2] === 'fabric-client-bridge' && parts.includes('build')) return false
    const stat = fs.lstatSync(source)
    if (privatePathReason(relative, stat.isDirectory())) return false
    if (parts[parts.length - 1] === 'package-lock.json') return false
    return true
  }
})

const bridgeDestinationPath = path.join(projectDir, ...bridgeRelativePath.split('/'))
fs.mkdirSync(path.dirname(bridgeDestinationPath), { recursive: true })
const bridgeSourceSha256 = sha256(bridgeSourcePath)
fs.copyFileSync(bridgeSourcePath, bridgeDestinationPath, fs.constants.COPYFILE_EXCL)
const bridgeCopiedSha256 = sha256(bridgeDestinationPath)
const bridgeSourceSha256AfterCopy = sha256(bridgeSourcePath)
const bridgeSourceStatAfterCopy = fs.statSync(bridgeSourcePath)
if (bridgeCopiedSha256 !== bridgeSourceSha256 || bridgeCopiedSha256 !== bridgeSourceSha256AfterCopy || bridgeSourceStatAfterCopy.size !== bridgeSourceStat.size) {
  throw new Error('Fabric client bridge jar changed while it was being copied into the portable bundle')
}

const packed = new Map()
for (const dependency of localDependencies) {
  const stagingDir = fs.mkdtempSync(path.join(outputRoot, '.pack-stage-'))
  try {
    fs.cpSync(dependency.sourceDir, stagingDir, {
      recursive: true,
      filter (source) {
        const relative = path.relative(dependency.sourceDir, source)
        if (!relative) return true
        const parts = relative.split(path.sep)
        if (parts.some(part => ['.git', 'node_modules', '.gradle'].includes(part.toLowerCase()))) return false
        const stat = fs.lstatSync(source)
        if (stat.isSymbolicLink()) throw new Error(`Symbolic link is not allowed in portable dependency source: ${dependency.name}/${relative}`)
        return !privatePathReason(relative, stat.isDirectory())
      }
    })
    const output = run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', packagesDir], stagingDir)
    const metadata = JSON.parse(output.trim())[0]
    if (!metadata || metadata.name !== dependency.name || metadata.version !== dependency.version || !metadata.filename) {
      throw new Error(`Unexpected npm pack result for ${dependency.name}`)
    }
    if (!Array.isArray(metadata.files)) throw new Error(`npm pack did not provide a file inventory for ${dependency.name}`)
    const packagedFiles = metadata.files.map(file => file.path)
    for (const file of packagedFiles) {
      if (typeof file !== 'string' || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
        throw new Error(`Unsafe packed file path in ${dependency.name}: ${file}`)
      }
      const reason = privatePathReason(file, false)
      if (reason) throw new Error(`${reason} would be included in ${dependency.name}: ${file}`)
    }
    const tarballPath = path.join(packagesDir, metadata.filename)
    packed.set(dependency.name, {
      name: dependency.name,
      version: dependency.version,
      file: metadata.filename,
      files: packagedFiles,
      sha256: sha256(tarballPath),
      sourceCommit: dependency.source.commit,
      sourceDirty: dependency.source.dirty
    })
  } finally {
    if (inside(outputRoot, stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

const portablePackage = { ...sourcePackage, dependencies: { ...sourcePackage.dependencies } }
for (const [name, item] of packed) portablePackage.dependencies[name] = `file:../packages/${item.file}`
fs.writeFileSync(path.join(projectDir, 'package.json'), `${JSON.stringify(portablePackage, null, 2)}\n`)

const portableLock = JSON.parse(JSON.stringify(sourceLock))
synchronizePortableLockVersion(portablePackage, portableLock)
for (const [name, item] of packed) {
  const expected = `file:../packages/${item.file}`
  portableLock.packages[''].dependencies[name] = expected
}
for (const [key, record] of Object.entries(portableLock.packages)) {
  if (typeof record.resolved !== 'string' || !record.resolved.startsWith('file:../')) continue
  const name = packageNameFromLockKey(key, record)
  const item = packed.get(name)
  if (!item) throw new Error(`Lockfile has an unbundled local source dependency at ${key}: ${record.resolved}`)
  record.resolved = `file:../packages/${item.file}`
}
if (!portableLock.packages['']) throw new Error('Lockfile root package entry is missing')
portableLock.packages[''].dependencies = { ...portablePackage.dependencies }
const selfLink = portableLock.packages[`node_modules/${portablePackage.name}`]
if (!selfLink) throw new Error(`Lockfile self-link entry is missing for ${portablePackage.name}`)
selfLink.dependencies = { ...portablePackage.dependencies }

const minecraftDataSpec = portablePackage.dependencies['minecraft-data']
if (minecraftDataSpec !== 'file:vendor/minecraft-data') throw new Error(`Unexpected vendored minecraft-data dependency: ${minecraftDataSpec}`)
const minecraftDataPackage = JSON.parse(fs.readFileSync(path.join(projectDir, 'vendor', 'minecraft-data', 'package.json'), 'utf8'))
portableLock.packages['node_modules/minecraft-data'] = { resolved: 'vendor/minecraft-data', link: true }
portableLock.packages['vendor/minecraft-data'] = {
  version: minecraftDataPackage.version,
  resolved: 'file:vendor/minecraft-data',
  dependencies: minecraftDataPackage.dependencies
}
fs.writeFileSync(path.join(projectDir, 'package-lock.json'), `${JSON.stringify(portableLock, null, 2)}\n`)

const applicationSource = gitInfo(repoRoot)
const manifest = {
  format: 1,
  minecraftVersion: '26.4.1',
  application: {
    name: sourcePackage.name,
    version: sourcePackage.version,
    sourceCommit: applicationSource.commit,
    sourceDirty: applicationSource.dirty,
    projectPackageJsonSha256: sha256(path.join(projectDir, 'package.json'))
  },
  clientBridge: {
    path: `project/${bridgeRelativePath}`,
    sha256: bridgeCopiedSha256,
    sizeBytes: bridgeSourceStat.size,
    license: 'CC0-1.0',
    licenseFile: `project/${bridgeLicenseRelativePath}`,
    sourceCommit: applicationSource.commit,
    sourceDirty: applicationSource.dirty
  },
  packages: [...packed.values()],
  lockSha256: sha256(path.join(projectDir, 'package-lock.json'))
}
fs.writeFileSync(path.join(outputRoot, 'bundle-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
const readme = [
  '# Mineflayer Minecraft 26.4.1 portable release bundle',
  '',
  `This bundle contains Mineflayer ${sourcePackage.version} and ${packed.size} local dependency tarballs. Each tarball and the package lock are SHA-256 recorded in bundle-manifest.json.`,
  'The built Fabric client bridge JAR is included at `project/tools/agent-harness/fabric-client-bridge/build/libs/mineflayer-client-bridge-0.1.0-rc1.jar`; its SHA-256, byte size, CC0-1.0 license, source commit, and dirty-source flag are recorded in the manifest.',
  '',
  '## Copy or extract',
  '',
  'Copy this entire bundle directory to the target machine, or extract the archive there while keeping `project/`, `packages/`, `README.md`, and `bundle-manifest.json` together. The bundle can be placed on another drive; its dependency paths are relative.',
  '',
  '## Install',
  '',
  'From the copied or extracted bundle directory, install the project and run its local checks:',
  '',
  '```powershell',
  'Set-Location .\\project',
  'npm ci',
  'npm run typecheck',
  'npm run lint',
  '```',
  '',
  '## Rendered client bridge',
  '',
  'The bundled bridge JAR is ready for an isolated Minecraft 26.4.1-Fabric client launched by the rendered-client example. To rebuild it from source, use JDK 25 and run:',
  '',
  '```powershell',
  'Set-Location .\\tools\\agent-harness\\fabric-client-bridge',
  '.\\gradlew.bat build --no-daemon',
  '```',
  '',
  'The Gradle wrapper may download Gradle and Fabric build dependencies. This build does not start Minecraft.',
  '',
  '## Rendered Vanilla acceptance',
  '',
  'The rendered client and disposable Vanilla server write all run data under one task root. From the bundle root, the default task root is this bundle and the default server jar directory is `servers/vanilla-26.4.1`. Both paths must be existing directories on E: or F: and must not be drive roots or pass through a symlink/junction. You can override them for an E:/F: workspace and an existing, EULA-authorized Vanilla 26.4.1 server directory:',
  '',
  '```powershell',
  'Set-Location .\\project',
  "$env:MINEFLAYER_AGENT_TASK_ROOT = 'E:\\Mineflayer-QA'",
  "$env:MC_SERVER_JAR_DIR = 'F:\\Minecraft\\vanilla-26.4.1'",
  'node .\\tools\\agent-harness\\examples\\rendered-client-26.4.1.js',
  'node .\\tools\\agent-harness\\examples\\rendered-client-26.4.1.js --background',
  '```',
  '',
  'The `--background` run keeps both Fabric windows non-focusable and checks that the unrelated foreground window and system cursor remain unchanged. Input stays inside each Minecraft client and screenshots come from fresh post-render client framebuffer frames. A render stall fails explicitly; minimized-window rendering is not guaranteed and there is no foreground fallback.',
  '',
  'The server jar must be named `server-26.4.1.jar` and match the approved SHA-1. The runner creates and removes isolated worlds beneath the selected task root; all generated run data stays under that selected root.',
  '',
  '## Minecraft 26.4.1 smoke test',
  '',
  'The offline Vanilla smoke test needs a local 26.4.1 server jar directory. Set its path, then run:',
  '',
  '```powershell',
  "$env:MC_SERVER_JAR_DIR = 'C:\\path\\to\\vanilla-26.4.1'",
  "$env:MC_TEST_VERSIONS = '26.4.1'",
  "$env:NODE_OPTIONS = '--unhandled-rejections=strict'",
  "npm run mocha_test -- test/externalTest.js --grep 'mineflayer_external 26.4.1v'",
  '```',
  '',
  '## Source revisions and checksums',
  '',
  'Open `bundle-manifest.json` for the Mineflayer and local dependency source commit IDs, dirty-source flags, each tarball SHA-256, the Fabric bridge JAR SHA-256 and size, the copied project manifest SHA-256, and the lockfile SHA-256.',
  ''
].join('\n')
fs.writeFileSync(path.join(outputRoot, 'README.md'), readme)

const verifier = path.join(repoRoot, 'scripts', 'verifyPortableBundle.js')
run(process.execPath, [verifier, outputRoot], repoRoot)
console.log(`Created portable bundle: ${outputRoot}`)
console.log(`Local dependency tarballs: ${packed.size}`)
