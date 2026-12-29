/* eslint-env mocha */

const assert = require('assert')
const { DEFAULT_STOP_TIMEOUT, WRAPPER_STOP_TIMEOUT, stopExternalServer } = require('./externalTestCleanup')

describe('external test cleanup', function () {
  it('force-kill timeout precedes minecraft-wrap direct-child timeout', () => {
    assert.ok(DEFAULT_STOP_TIMEOUT < WRAPPER_STOP_TIMEOUT)
  })

  it('force stops a server when the wrapper never reports close', async function () {
    let killed = 0
    const wrap = {
      mcServer: { pid: 1234 },
      stopServer: () => {}
    }

    await stopExternalServer(wrap, {
      timeout: 10,
      kill: () => { killed++ }
    })
    assert.strictEqual(killed, 1)
  })

  it('reports a force-kill failure', async function () {
    const wrap = {
      mcServer: { pid: 1234 },
      stopServer: () => {}
    }

    await assert.rejects(
      stopExternalServer(wrap, {
        timeout: 10,
        kill: () => { throw new Error('kill failed') }
      }),
      /kill failed/
    )
  })
})
