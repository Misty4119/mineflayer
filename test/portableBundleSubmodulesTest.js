'use strict'

/* global describe, it */

const assert = require('node:assert/strict')
const { assertSubmodulesInitialized } = require('../scripts/portableBundleSubmodules')

describe('portable bundle dependency submodules', function () {
  it('rejects a local dependency with an uninitialized git submodule', function () {
    const status = '-349d52ee67a48c174968bb73ae59c50eebfada10 ProtoDef'
    assert.throws(() => assertSubmodulesInitialized(status, 'protodef'), /uninitialized or changed Git submodule/)
  })

  it('accepts initialized and absent git submodules', function () {
    const initialized = ' 349d52ee67a48c174968bb73ae59c50eebfada10 ProtoDef (1.0.0-10-g349d52e)\n'
    assert.doesNotThrow(() => assertSubmodulesInitialized(initialized, 'protodef'))
    assert.doesNotThrow(() => assertSubmodulesInitialized('', 'plain-package'))
  })
})
