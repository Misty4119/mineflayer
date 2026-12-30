'use strict'

/* global describe, it */

const assert = require('node:assert/strict')
const { synchronizePortableLockVersion } = require('../scripts/portableBundleLock')

describe('portable bundle lock version', function () {
  it('updates the lockfile root and self-link to match package.json', function () {
    const packageJson = { name: 'mineflayer', version: '4.40.0' }
    const lock = {
      version: '4.39.0',
      packages: {
        '': { name: 'mineflayer', version: '4.39.0' },
        'node_modules/mineflayer': { version: '4.39.0', resolved: 'file:' }
      }
    }

    synchronizePortableLockVersion(packageJson, lock)

    assert.equal(lock.version, '4.40.0')
    assert.equal(lock.packages[''].version, '4.40.0')
    assert.equal(lock.packages['node_modules/mineflayer'].version, '4.40.0')
  })

  it('rejects a lockfile without the Mineflayer self-link', function () {
    assert.throws(() => synchronizePortableLockVersion(
      { name: 'mineflayer', version: '4.40.0' },
      { version: '4.39.0', packages: { '': { version: '4.39.0' } } }
    ), /lockfile self-link entry is missing/)
  })
})
