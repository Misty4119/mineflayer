'use strict'

/* global describe, it, beforeEach, afterEach */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const verifier = path.join(__dirname, '..', 'scripts', 'verifyPortableBundle.js')
const clientBridgePath = 'project/tools/agent-harness/fabric-client-bridge/build/libs/mineflayer-client-bridge-0.1.0-rc1.jar'
const clientBridgeLicensePath = 'project/tools/agent-harness/fabric-client-bridge/LICENSE'

function sha256 (file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function createBundle () {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mineflayer-portable-test-'))
  const bundleRoot = path.join(tempRoot, 'bundle')
  const projectDir = path.join(bundleRoot, 'project')
  const packagesDir = path.join(bundleRoot, 'packages')
  fs.mkdirSync(projectDir, { recursive: true })
  fs.mkdirSync(packagesDir, { recursive: true })

  const tarballName = 'fixture-package.tgz'
  const tarball = path.join(packagesDir, tarballName)
  fs.writeFileSync(tarball, 'fixture tarball')
  fs.writeFileSync(path.join(bundleRoot, 'README.md'), '# fixture bundle\n')

  const bridgeArtifactPath = path.join(bundleRoot, ...clientBridgePath.split('/'))
  const bridgeLicensePath = path.join(bundleRoot, ...clientBridgeLicensePath.split('/'))
  fs.mkdirSync(path.dirname(bridgeArtifactPath), { recursive: true })
  fs.mkdirSync(path.dirname(bridgeLicensePath), { recursive: true })
  fs.writeFileSync(bridgeArtifactPath, 'fixture fabric bridge jar')
  fs.writeFileSync(bridgeLicensePath, 'Creative Commons Zero v1.0 Universal\n')

  const packageJson = {
    name: 'fixture-project',
    version: '1.0.0',
    dependencies: { 'fixture-package': `file:../packages/${tarballName}` },
    devDependencies: { 'fixture-project': './' }
  }
  const packageJsonPath = path.join(projectDir, 'package.json')
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)

  const lock = {
    name: packageJson.name,
    version: packageJson.version,
    lockfileVersion: 3,
    packages: {
      '': {
        name: packageJson.name,
        version: packageJson.version,
        dependencies: packageJson.dependencies,
        devDependencies: packageJson.devDependencies
      },
      'node_modules/fixture-package': { resolved: packageJson.dependencies['fixture-package'], version: '1.0.0' },
      [`node_modules/${packageJson.name}`]: {
        resolved: 'file:',
        version: packageJson.version,
        dev: true,
        dependencies: { ...packageJson.dependencies }
      }
    }
  }
  const lockPath = path.join(projectDir, 'package-lock.json')
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)

  const manifest = {
    format: 1,
    minecraftVersion: '26.4.1',
    application: { projectPackageJsonSha256: sha256(packageJsonPath) },
    clientBridge: {
      path: clientBridgePath,
      sha256: sha256(bridgeArtifactPath),
      sizeBytes: fs.statSync(bridgeArtifactPath).size,
      license: 'CC0-1.0',
      licenseFile: clientBridgeLicensePath,
      sourceCommit: 'a'.repeat(40),
      sourceDirty: false
    },
    packages: [{ name: 'fixture-package', file: tarballName, files: ['package/index.js'], sha256: sha256(tarball) }],
    lockSha256: sha256(lockPath)
  }
  fs.writeFileSync(path.join(bundleRoot, 'bundle-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  return { tempRoot, bundleRoot, projectDir, bridgeArtifactPath }
}

function verify (bundleRoot) {
  return spawnSync(process.execPath, [verifier, bundleRoot], { encoding: 'utf8', windowsHide: true })
}

describe('portable bundle verifier', function () {
  this.timeout(15000)

  let tempRoot
  let bundleRoot
  let projectDir
  let bridgeArtifactPath

  beforeEach(function () {
    const fixture = createBundle()
    tempRoot = fixture.tempRoot
    bundleRoot = fixture.bundleRoot
    projectDir = fixture.projectDir
    bridgeArtifactPath = fixture.bridgeArtifactPath
  })

  afterEach(function () {
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('rejects a missing bundle', function () {
    const result = verify(path.join(tempRoot, 'missing'))
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /provide an existing bundle directory/)
  })

  it('keeps verifying the portable artifact after npm ci creates node_modules', function () {
    const generatedInstallPath = path.join(projectDir, 'node_modules', '@azure', 'msal-common', 'dist', 'account', 'AccessTokenEntity.d.ts')
    fs.mkdirSync(path.dirname(generatedInstallPath), { recursive: true })
    fs.writeFileSync(generatedInstallPath, 'export interface AccessTokenEntity {}\n')

    const result = verify(bundleRoot)
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  })

  it('rejects a missing client bridge artifact', function () {
    fs.rmSync(bridgeArtifactPath)

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /client bridge artifact is missing/)
  })

  it('rejects a tampered client bridge artifact', function () {
    fs.appendFileSync(bridgeArtifactPath, ' changed')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /client bridge artifact (size|SHA-256) does not match/)
  })

  it('rejects a client bridge artifact path that escapes the bundle', function () {
    const manifestPath = path.join(bundleRoot, 'bundle-manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.clientBridge.path = '../../outside-bridge.jar'
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /client bridge artifact path must be/)
  })

  it('rejects a client bridge artifact reached through a directory link outside the bundle', function () {
    const buildDirectory = path.dirname(path.dirname(bridgeArtifactPath))
    const outsideDirectory = path.join(tempRoot, 'outside-bridge-build')
    fs.mkdirSync(outsideDirectory)
    fs.writeFileSync(path.join(outsideDirectory, path.basename(bridgeArtifactPath)), 'fixture fabric bridge jar')
    fs.rmSync(buildDirectory, { recursive: true })
    fs.symlinkSync(outsideDirectory, buildDirectory, 'junction')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /client bridge artifact resolves outside the bundle|symbolic link escapes the bundle/)
  })

  it('rejects Gradle caches and extra generated bridge outputs', function () {
    const generatedCache = path.join(projectDir, 'tools', 'agent-harness', 'fabric-client-bridge', '.gradle', 'cache.bin')
    const extraBuildOutput = path.join(projectDir, 'tools', 'agent-harness', 'fabric-client-bridge', 'build', 'classes', 'java', 'main', 'Extra.class')
    fs.mkdirSync(path.dirname(generatedCache), { recursive: true })
    fs.writeFileSync(generatedCache, 'generated cache')
    fs.mkdirSync(path.dirname(extraBuildOutput), { recursive: true })
    fs.writeFileSync(extraBuildOutput, 'generated class')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /generated Gradle cache included in bundle/)
    assert.match(`${result.stdout}${result.stderr}`, /unexpected generated bridge build artifact included in bundle/)
  })

  it('rejects out-of-scope plugin compatibility fixtures', function () {
    const fixturePath = path.join(projectDir, 'tools', 'agent-harness', 'plugin-compatibility', 'fixture.js')
    fs.mkdirSync(path.dirname(fixturePath), { recursive: true })
    fs.writeFileSync(fixturePath, 'out-of-scope fixture')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /out-of-scope plugin compatibility fixture included in bundle/)
  })

  it('rejects generated rendered-client session test workspaces', function () {
    const fixturePath = path.join(projectDir, 'tools', 'agent-harness', 'test', '.rendered-client-session-test-generated', 'bridge.jar')
    fs.mkdirSync(path.dirname(fixturePath), { recursive: true })
    fs.writeFileSync(fixturePath, 'generated test residue')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /generated rendered-client test workspace included in bundle/)
  })

  it('rejects an incomplete bundle', function () {
    const incomplete = path.join(tempRoot, 'incomplete')
    fs.mkdirSync(incomplete)
    const result = verify(incomplete)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /bundle-manifest\.json/)
  })

  it('rejects stale self-link dependency metadata', function () {
    const lockPath = path.join(projectDir, 'package-lock.json')
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    lock.packages[`node_modules/${lock.name}`].dependencies['fixture-package'] = '^1.0.0'
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)

    const manifestPath = path.join(bundleRoot, 'bundle-manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.lockSha256 = sha256(lockPath)
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /self-link.*dependencies.*match.*package\.json/i)
  })

  it('rejects a file dependency whose symlink target escapes the bundle', function () {
    const outsidePackage = path.join(tempRoot, 'outside-package')
    fs.mkdirSync(outsidePackage)
    fs.symlinkSync(outsidePackage, path.join(projectDir, 'outside-link'), 'junction')

    const packageJsonPath = path.join(projectDir, 'package.json')
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
    packageJson.dependencies.escape = 'file:outside-link'
    fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)

    const manifestPath = path.join(bundleRoot, 'bundle-manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.application.projectPackageJsonSha256 = sha256(packageJsonPath)
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /resolves outside the bundle/)
  })

  it('rejects authentication caches and credential files', function () {
    const privateFile = path.join(projectDir, '.minecraft', 'auth_cache', 'session.json')
    fs.mkdirSync(path.dirname(privateFile), { recursive: true })
    fs.writeFileSync(privateFile, 'private test data')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /private|sensitive|auth/i)
  })

  it('rejects server worlds, logs, and packet captures', function () {
    const privateFiles = [
      path.join(projectDir, 'world', 'level.dat'),
      path.join(projectDir, 'logs', 'latest.log'),
      path.join(projectDir, 'captures', 'session.pcap')
    ]
    for (const file of privateFiles) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'private test data')
    }

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /private|sensitive|world|log|capture/i)
  })

  it('allows package example directories named server without treating them as server data roots', function () {
    const examples = [
      path.join(projectDir, 'node_modules', 'minecraft-protocol', 'examples', 'server_channel', 'package.json'),
      path.join(projectDir, 'node_modules', 'minecraft-protocol', 'examples', 'server', 'package.json'),
      path.join(projectDir, 'node_modules', 'minecraft-protocol', 'src', 'server', 'chat.js'),
      path.join(projectDir, 'node_modules', 'minecraft-protocol', 'src', 'world', 'index.js')
    ]
    for (const example of examples) {
      fs.mkdirSync(path.dirname(example), { recursive: true })
      fs.writeFileSync(example, '{}\n')
    }

    const result = verify(bundleRoot)
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  })

  it('rejects a versioned server data directory', function () {
    const serverDataFile = path.join(projectDir, 'server-26.4.1', 'playerdata', 'test.dat')
    fs.mkdirSync(path.dirname(serverDataFile), { recursive: true })
    fs.writeFileSync(serverDataFile, 'private test data')

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /server data directory/)
  })

  it('rejects generated EULA files under a versioned server test directory', function () {
    const manifestPath = path.join(bundleRoot, 'bundle-manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.packages[0].files = ['package/test/server_1.16.5/eula.txt']
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

    const result = verify(bundleRoot)
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /server data directory|EULA/i)
  })
})
