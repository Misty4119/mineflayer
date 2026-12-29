/* eslint-env mocha */

const assert = require('assert')
const EventEmitter = require('events')
const { DEFAULT_STOP_TIMEOUT, WRAPPER_STOP_TIMEOUT, stopExternalServer, cleanupExternalTest } = require('./externalTestCleanup')

describe('external test cleanup', function () {
  it('force-kill timeout precedes minecraft-wrap direct-child timeout', () => {
    assert.ok(DEFAULT_STOP_TIMEOUT < WRAPPER_STOP_TIMEOUT)
  })

  it('force stops a server when the wrapper never reports close', async function () {
    let killed = 0
    const server = new EventEmitter()
    server.pid = 1234
    server.exitCode = null
    server.signalCode = null
    const wrap = {
      mcServer: server,
      stopServer: () => {}
    }

    await stopExternalServer(wrap, {
      timeout: 10,
      exitConfirmationTimeout: 100,
      kill: () => {
        killed++
        server.signalCode = 'SIGKILL'
        server.emit('exit', null, 'SIGKILL')
      }
    })
    assert.strictEqual(killed, 1)
  })

  it('waits for the server exit event after force kill before resolving', async function () {
    const server = new EventEmitter()
    server.pid = 1234
    server.exitCode = null
    server.signalCode = null
    let exited = false
    const wrap = { mcServer: server, stopServer: () => {} }

    await stopExternalServer(wrap, {
      timeout: 5,
      exitConfirmationTimeout: 100,
      kill: () => {
        setTimeout(() => {
          exited = true
          server.signalCode = 'SIGKILL'
          server.emit('exit', null, 'SIGKILL')
        }, 25)
      }
    })

    assert.strictEqual(exited, true)
  })

  it('does not delete server data when process exit cannot be confirmed', async function () {
    const server = new EventEmitter()
    server.pid = 0
    server.exitCode = null
    server.signalCode = null
    server.kill = () => false
    let deleted = false
    const wrap = {
      mcServer: server,
      stopServer: () => {},
      deleteServerData: done => {
        deleted = true
        done()
      }
    }

    await assert.rejects(
      cleanupExternalTest({ wrap, stopTimeout: 5, exitConfirmationTimeout: 10 }),
      /process exit was not confirmed/
    )
    assert.strictEqual(deleted, false)
  })

  it('reports a force-kill failure', async function () {
    const server = new EventEmitter()
    server.pid = 1234
    server.exitCode = null
    server.signalCode = null
    const wrap = {
      mcServer: server,
      stopServer: () => {}
    }

    await assert.rejects(
      stopExternalServer(wrap, {
        timeout: 10,
        exitConfirmationTimeout: 10,
        kill: () => { throw new Error('kill failed') }
      }),
      /kill failed/
    )
  })
})
