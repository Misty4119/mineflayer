'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

function inside (root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function sha256 (file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function sameDependencyMap (actual, expected) {
  const actualMap = actual || {}
  const expectedMap = expected || {}
  const actualNames = Object.keys(actualMap)
  const expectedNames = Object.keys(expectedMap)
  return actualNames.length === expectedNames.length && expectedNames.every(name => actualMap[name] === expectedMap[name])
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
    const part = parts[index]
    const name = part.toLowerCase()
    const partIsDirectory = index < parts.length - 1 || isDirectory
    if (privateDirectoryNames.has(name)) return 'private data directory'
    if (partIsDirectory && /^(?:servers?(?:$|[-_. ])|world(?:$|[-_. ])|minecraft[-_. ]?server(?:$|[-_. ]))/.test(name)) return 'server data directory'
    if (/^\.env(?:\..*)?$/.test(name) || name === '.npmrc') return 'credentials or local configuration file'
    if (/^(?:credentials?|secrets?|tokens?|sessions?)(?:\..*)?$/.test(name) || /^(?:auth(?:entication)?|accounts?|profiles?)\.(?:json|ya?ml|dat)$/.test(name) || /^(?:server\.properties|launcher_profiles\.json|usercache\.json)$/.test(name) || /(?:credential|secret|token|auth[-_. ]?cache)/.test(name)) return 'credentials or authentication cache'
  }
  if (!isDirectory && /\.(?:log(?:\..*)?|pcap(?:ng)?(?:\..*)?|har(?:\..*)?|capture)$/i.test(fileName)) return 'private log or capture file'
  return null
}

function verifyBundle (bundleRoot) {
  const errors = []
  const fail = message => errors.push(message)
  if (!bundleRoot || !fs.existsSync(bundleRoot)) {
    fail('provide an existing bundle directory')
    return { errors }
  }

  let rootStat
  try {
    rootStat = fs.statSync(bundleRoot)
  } catch (error) {
    fail(`cannot inspect bundle directory: ${error.message}`)
    return { errors }
  }
  if (!rootStat.isDirectory()) {
    fail('bundle path is not a directory')
    return { errors }
  }

  const manifestPath = path.join(bundleRoot, 'bundle-manifest.json')
  const readmePath = path.join(bundleRoot, 'README.md')
  const projectDir = path.join(bundleRoot, 'project')
  const packageJsonPath = path.join(projectDir, 'package.json')
  const packageLockPath = path.join(projectDir, 'package-lock.json')
  if (![manifestPath, readmePath, packageJsonPath, packageLockPath].every(file => fs.existsSync(file))) {
    fail('README.md, bundle-manifest.json, project/package.json, or project/package-lock.json is missing')
    return { errors }
  }

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
    const lock = JSON.parse(fs.readFileSync(packageLockPath, 'utf8'))
    const packagesDir = path.join(bundleRoot, 'packages')
    const realBundleRoot = fs.realpathSync(bundleRoot)

    if (manifest.format !== 1 || manifest.minecraftVersion !== '26.4.1') fail('unsupported bundle format or Minecraft version')
    if (manifest.lockSha256 !== sha256(packageLockPath)) fail('package-lock.json SHA-256 does not match the manifest')
    if (manifest.application?.projectPackageJsonSha256 !== sha256(packageJsonPath)) fail('project/package.json SHA-256 does not match the manifest')
    if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) fail('manifest package list is empty')
    if (!sameDependencyMap(lock.packages?.['']?.dependencies, packageJson.dependencies)) fail('root lockfile dependencies do not match package.json')
    const selfLinkKey = `node_modules/${packageJson.name}`
    const selfLink = lock.packages?.[selfLinkKey]
    const directDependencies = Object.assign({}, packageJson.dependencies, packageJson.devDependencies, packageJson.optionalDependencies, packageJson.peerDependencies)
    const hasLocalSelfLink = Object.entries(directDependencies).some(([name, spec]) => name === packageJson.name && (spec === '.' || spec === './' || spec === 'file:' || spec === 'file:.' || spec === 'file:./'))
    if (hasLocalSelfLink && !selfLink) fail(`self-link lock entry is missing for ${packageJson.name}`)
    if (selfLink && !sameDependencyMap(selfLink.dependencies, packageJson.dependencies)) fail(`self-link package ${packageJson.name} dependencies do not match package.json`)

    for (const item of manifest.packages || []) {
      if (typeof item.file !== 'string' || path.basename(item.file) !== item.file) {
        fail(`unsafe package file name for ${item.name || 'unknown package'}`)
        continue
      }
      const tarball = path.resolve(packagesDir, item.file)
      if (!inside(packagesDir, tarball) || !fs.existsSync(tarball)) {
        fail(`package tarball is missing or escapes packages/: ${item.file}`)
        continue
      }
      const realTarball = fs.realpathSync(tarball)
      if (!inside(fs.realpathSync(packagesDir), realTarball)) fail(`package tarball escapes packages/: ${item.file}`)
      if (sha256(tarball) !== item.sha256) fail(`SHA-256 mismatch for ${item.file}`)
      if (!Array.isArray(item.files)) {
        fail(`package file inventory is missing for ${item.name || item.file}`)
      } else {
        for (const file of item.files) {
          if (typeof file !== 'string' || file.length === 0 || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
            fail(`unsafe packaged file path for ${item.name || item.file}`)
            continue
          }
          const reason = privatePathReason(file, /[\\/]/.test(file) && !path.extname(file))
          if (reason) fail(`${reason} included in package ${item.name || item.file}: ${file}`)
        }
      }
      const expected = `file:../packages/${item.file}`
      if (packageJson.dependencies?.[item.name] !== expected) fail(`project dependency ${item.name} does not use its bundled relative tarball`)
      const locked = lock.packages?.[`node_modules/${item.name}`]
      if (!locked || locked.resolved !== expected) fail(`lockfile dependency ${item.name} does not use its bundled relative tarball`)
    }

    function checkFileTarget (label, spec, baseDir) {
      const target = path.resolve(baseDir, spec.slice('file:'.length))
      if (!inside(bundleRoot, target)) {
        fail(`${label} resolves outside the bundle: ${spec}`)
        return
      }
      if (!fs.existsSync(target)) {
        fail(`${label} is missing from the bundle: ${spec}`)
        return
      }
      let realTarget
      try {
        realTarget = fs.realpathSync(target)
      } catch (error) {
        fail(`${label} cannot be resolved safely: ${spec} (${error.message})`)
        return
      }
      if (!inside(realBundleRoot, realTarget)) fail(`${label} resolves outside the bundle through a symbolic link: ${spec}`)
    }

    const dependencySpecs = Object.assign({}, packageJson.dependencies, packageJson.devDependencies, packageJson.optionalDependencies, packageJson.peerDependencies)
    const fileSpecs = Object.entries(dependencySpecs)
      .filter(([, value]) => typeof value === 'string' && value.toLowerCase().startsWith('file:'))
    for (const [name, spec] of fileSpecs) checkFileTarget(`file dependency ${name}`, spec, projectDir)

    for (const [key, record] of Object.entries(lock.packages || {})) {
      if (typeof record.resolved !== 'string' || !record.resolved.toLowerCase().startsWith('file:')) continue
      checkFileTarget(`lockfile package ${key}`, record.resolved, projectDir)
    }

    const visited = new Set()
    function scanPath (filePath, relative) {
      let stat
      try {
        stat = fs.lstatSync(filePath)
      } catch (error) {
        fail(`cannot inspect bundle path ${relative || '.'}: ${error.message}`)
        return
      }
      const reason = privatePathReason(relative, stat.isDirectory())
      if (reason) fail(`${reason} included in bundle: ${relative}`)

      let targetPath = filePath
      if (stat.isSymbolicLink()) {
        try {
          targetPath = fs.realpathSync(filePath)
        } catch (error) {
          fail(`unreadable symbolic link in bundle: ${relative} (${error.message})`)
          return
        }
        if (!inside(realBundleRoot, targetPath)) {
          fail(`symbolic link escapes the bundle: ${relative}`)
          return
        }
        stat = fs.statSync(targetPath)
      }

      if (!stat.isDirectory()) return
      const realPath = fs.realpathSync(targetPath)
      if (visited.has(realPath)) return
      visited.add(realPath)
      for (const entry of fs.readdirSync(targetPath)) {
        const childRelative = relative ? path.join(relative, entry) : entry
        scanPath(path.join(targetPath, entry), childRelative)
      }
    }
    scanPath(bundleRoot, '')

    return { errors, manifest }
  } catch (error) {
    fail(error.message)
    return { errors }
  }
}

function main () {
  const bundleRoot = process.argv[2] ? path.resolve(process.argv[2]) : null
  const result = verifyBundle(bundleRoot)
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`Portable bundle verification failed: ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`Portable bundle OK: ${result.manifest.packages.length} local tarballs, ${result.manifest.minecraftVersion}, lockfile SHA-256 verified; no private artifacts found.`)
}

if (require.main === module) main()

module.exports = { verifyBundle }
