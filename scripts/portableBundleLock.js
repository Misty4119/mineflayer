'use strict'

function synchronizePortableLockVersion (packageJson, lockfile) {
  if (!packageJson || typeof packageJson !== 'object' || typeof packageJson.name !== 'string' || typeof packageJson.version !== 'string') {
    throw new TypeError('packageJson must include a package name and version')
  }
  if (!lockfile || typeof lockfile !== 'object' || !lockfile.packages || typeof lockfile.packages !== 'object') {
    throw new TypeError('lockfile must include a packages object')
  }

  const rootPackage = lockfile.packages['']
  if (!rootPackage) throw new Error('lockfile root package entry is missing')
  const selfLink = lockfile.packages[`node_modules/${packageJson.name}`]
  if (!selfLink) throw new Error(`lockfile self-link entry is missing for ${packageJson.name}`)

  lockfile.version = packageJson.version
  rootPackage.version = packageJson.version
  selfLink.version = packageJson.version
  return lockfile
}

module.exports = { synchronizePortableLockVersion }
