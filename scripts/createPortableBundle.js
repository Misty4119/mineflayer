'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const repoRoot = path.resolve(__dirname, '..')
const rc2Root = path.resolve(repoRoot, '..', '..')
const sourcePackage = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const sourceLock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'))
const outputRoot = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(rc2Root, 'artifacts', 'portable-minecraft-26.4.1')
const projectDir = path.join(outputRoot, 'project')
const packagesDir = path.join(outputRoot, 'packages')

function sha256 (file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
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

function privatePathReason (relative, isDirectory) {
  const parts = relative.split(/[\\/]+/).filter(Boolean)
  const fileName = (parts[parts.length - 1] || '').toLowerCase()
  for (let index = 0; index < parts.length; index++) {
    const name = parts[index].toLowerCase()
    const partIsDirectory = index < parts.length - 1 || isDirectory
    if (privateDirectoryNames.has(name)) return 'private data directory'
    if (partIsDirectory && /^(?:servers?(?:$|[-_. ])|world(?:$|[-_. ])|minecraft[-_. ]?server(?:$|[-_. ]))/.test(name)) return 'server data directory'
    if (/^\.env(?:\..*)?$/.test(name) || name === '.npmrc') return 'credentials or local configuration file'
    if (/^(?:credentials?|secrets?|tokens?|sessions?)(?:\..*)?$/.test(name) || /^(?:auth(?:entication)?|accounts?|profiles?)\.(?:json|ya?ml|dat)$/.test(name) || /^(?:server\.properties|launcher_profiles\.json|usercache\.json)$/.test(name) || /(?:credential|secret|token|auth[-_. ]?cache)/.test(name)) return 'credentials or authentication cache'
  }
  if (!isDirectory && /\.(?:log(?:\..*)?|pcap(?:ng)?(?:\..*)?|har(?:\..*)?|capture)$/i.test(fileName)) return 'private log or capture file'
  return null
}

if (fs.existsSync(outputRoot)) {
  console.error(`Refusing to overwrite existing portable bundle: ${outputRoot}`)
  process.exit(1)
}

const localDependencies = Object.entries(sourcePackage.dependencies || {})
  .filter(([, spec]) => typeof spec === 'string' && spec.startsWith('file:../'))
  .map(([name, spec]) => {
    const sourceDir = path.resolve(repoRoot, spec.slice('file:'.length))
    const pkg = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'))
    if (pkg.name !== name) throw new Error(`Dependency name mismatch: ${name} points to ${pkg.name} at ${sourceDir}`)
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
    if (parts.some(part => ['.git', '.superpowers', 'node_modules'].includes(part))) return false
    const stat = fs.lstatSync(source)
    if (privatePathReason(relative, stat.isDirectory())) return false
    if (parts[parts.length - 1] === 'package-lock.json') return false
    return true
  }
})

const packed = new Map()
for (const dependency of localDependencies) {
  const output = run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', packagesDir], dependency.sourceDir)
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
}

const portablePackage = { ...sourcePackage, dependencies: { ...sourcePackage.dependencies } }
for (const [name, item] of packed) portablePackage.dependencies[name] = `file:../packages/${item.file}`
fs.writeFileSync(path.join(projectDir, 'package.json'), `${JSON.stringify(portablePackage, null, 2)}\n`)

const portableLock = JSON.parse(JSON.stringify(sourceLock))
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
  packages: [...packed.values()],
  lockSha256: sha256(path.join(projectDir, 'package-lock.json'))
}
fs.writeFileSync(path.join(outputRoot, 'bundle-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
const readme = [
  '# Mineflayer Minecraft 26.4.1 portable RC bundle',
  '',
  `This bundle contains Mineflayer ${sourcePackage.version} and ${packed.size} local dependency tarballs. Each tarball and the package lock are SHA-256 recorded in bundle-manifest.json.`,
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
  '## Minecraft 26.4.1 smoke test',
  '',
  'The offline Vanilla smoke test needs a local 26.4.1 server jar directory. Set its path, then run:',
  '',
  '```powershell',
  "$env:MC_SERVER_JAR_DIR = 'C:\\path\\to\\vanilla-26.4.1'",
  "$env:NODE_OPTIONS = '--unhandled-rejections=strict'",
  "npm run mocha_test -- test/externalTest.js --grep 'mineflayer_external 26.4.1v'",
  '```',
  '',
  '## Source revisions and checksums',
  '',
  'Open `bundle-manifest.json` for the Mineflayer and local dependency source commit IDs, dirty-source flags, each tarball SHA-256, the copied project manifest SHA-256, and the lockfile SHA-256.',
  ''
].join('\n')
fs.writeFileSync(path.join(outputRoot, 'README.md'), readme)

const verifier = path.join(repoRoot, 'scripts', 'verifyPortableBundle.js')
run(process.execPath, [verifier, outputRoot], repoRoot)
console.log(`Created portable bundle: ${outputRoot}`)
console.log(`Local dependency tarballs: ${packed.size}`)
