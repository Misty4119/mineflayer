'use strict'

/* global describe, it, beforeEach, afterEach */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const verifier = path.join(__dirname, '..', 'scripts', 'verifyPortableBundle.js')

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
    packages: [{ name: 'fixture-package', file: tarballName, files: ['package/index.js'], sha256: sha256(tarball) }],
    lockSha256: sha256(lockPath)
  }
  fs.writeFileSync(path.join(bundleRoot, 'bundle-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  return { tempRoot, bundleRoot, projectDir }
}

function verify (bundleRoot) {
  return spawnSync(process.execPath, [verifier, bundleRoot], { encoding: 'utf8', windowsHide: true })
}

describe('portable bundle verifier', function () {
  this.timeout(15000)

  let tempRoot
  let bundleRoot
  let projectDir

  beforeEach(function () {
    const fixture = createBundle()
    tempRoot = fixture.tempRoot
    bundleRoot = fixture.bundleRoot
    projectDir = fixture.projectDir
  })

  afterEach(function () {
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('rejects a missing bundle', function () {
    const result = verify(path.join(tempRoot, 'missing'))
    assert.notEqual(result.status, 0)
    assert.match(`${result.stdout}${result.stderr}`, /provide an existing bundle directory/)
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
})
