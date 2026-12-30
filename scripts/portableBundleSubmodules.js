'use strict'

function assertSubmodulesInitialized (statusOutput, dependencyName) {
  if (typeof statusOutput !== 'string') throw new TypeError('Git submodule status output must be a string')
  if (typeof dependencyName !== 'string' || dependencyName.trim() === '') throw new TypeError('dependencyName must be a non-empty string')

  const unready = statusOutput.split(/\r?\n/).filter(line => line.length > 0 && line[0] !== ' ')
  if (unready.length > 0) {
    throw new Error(`Local dependency ${dependencyName} has uninitialized or changed Git submodule state; run git submodule update --init --recursive: ${unready.join('; ')}`)
  }
}

module.exports = { assertSubmodulesInitialized }
