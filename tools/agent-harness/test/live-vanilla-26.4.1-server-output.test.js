'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { collectServerDiagnostics, queryServerDiagnostic, parseEnduranceDurationMs, readWindowsProcessTreeUsage } = require('../examples/live-vanilla-26.4.1')

test('endurance duration accepts bounded minute options without starting a server', () => {
  assert.equal(parseEnduranceDurationMs([]), 0)
  assert.equal(parseEnduranceDurationMs(['--endurance-minutes', '1']), 60000)
  assert.equal(parseEnduranceDurationMs(['--endurance-minutes=60']), 3600000)
  assert.throws(() => parseEnduranceDurationMs(['--endurance-minutes', '0']), /whole number of minutes/)
  assert.throws(() => parseEnduranceDurationMs(['--endurance-minutes', '181']), /whole number of minutes/)
  assert.throws(() => parseEnduranceDurationMs(['--endurance-minutes', '1.5']), /whole number of minutes/)
  assert.throws(() => parseEnduranceDurationMs(['--unknown']), /Usage:/)
})

test('Windows Java tree query preserves every tracked PID in the bounded process query', { skip: process.platform !== 'win32' }, async () => {
  const createdAt = '20261230120000.0000000'
  const root = { pid: 2147483000, parentPid: 123, createdAt, name: 'java.exe', executablePath: 'C:\\Java\\java.exe' }
  const child = { pid: 2147483001, parentPid: root.pid, createdAt: '20261230120001.0000000', name: 'java.exe', executablePath: 'C:\\Java\\java.exe' }
  const result = await readWindowsProcessTreeUsage({
    processTree: { rootIdentity: root, descendants: new Map([[`${child.pid}:${child.createdAt}`, child]]) }
  }, new AbortController().signal)

  assert.equal(result.available, false)
  assert.deepEqual(result.queryDiagnostics.map(row => row.targetProcessId), [root.pid, child.pid])
  assert.deepEqual(result.queryDiagnostics.map(row => row.status), ['cim-not-found', 'cim-not-found'])
})

test('Windows Java tree query confirms the PowerShell child exits after a timeout', { skip: process.platform !== 'win32' }, async () => {
  const root = { pid: 2147483000, parentPid: 123, createdAt: '20261230120000.0000000', name: 'java.exe', executablePath: 'C:\\Java\\java.exe' }
  const result = await readWindowsProcessTreeUsage({ processTree: { rootIdentity: root, descendants: new Map() } }, new AbortController().signal, 1)

  assert.equal(result.available, false)
  assert.equal(result.queryProcessExitConfirmed, true)
  assert.match(result.reason, /timed out/)
})

test('diagnostic query captures the corresponding bounded server response', async () => {
  const server = {
    outputSequence: 3,
    outputRecords: [{ sequence: 3, text: '[Server thread/INFO]: startup\n' }],
    sendCommand (command) {
      this.command = command
      setTimeout(() => {
        this.outputSequence++
        this.outputRecords.push({ sequence: this.outputSequence, text: '[Server thread/INFO]: System chat: PickupDelay: 0s\n' })
      }, 10)
    }
  }

  const result = await queryServerDiagnostic(server, 'data get entity @e[type=minecraft:item] PickupDelay', new AbortController().signal)

  assert.equal(server.command, 'data get entity @e[type=minecraft:item] PickupDelay')
  assert.equal(result.outputSequence, 4)
  assert.match(result.response, /^System chat: PickupDelay: 0s$/)
  assert.ok(result.responseAt >= result.requestedAt)
})

test('aborted diagnostic query rejects promptly for the caller to preserve as an error', async () => {
  const server = { outputSequence: 3, outputRecords: [], sendCommand () {} }
  const abort = new AbortController()
  const query = queryServerDiagnostic(server, 'data get entity HarnessCrafter Pos', abort.signal)
  abort.abort(new Error('sibling case failed'))

  await assert.rejects(query, /sibling case failed/)
})

test('late diagnostic responses cannot be assigned to a later command after timeout', async () => {
  const calls = []
  const commands = ['item data', 'receiver position', 'receiver inventory']
  const diagnostics = await collectServerDiagnostics({}, commands, new AbortController().signal, async (server, command) => {
    calls.push(command)
    if (command === 'item data') throw new Error('diagnostic response timed out')
    return { command, response: 'unexpected' }
  })

  assert.deepEqual(calls, ['item data'])
  assert.equal(diagnostics.responses.length, 0)
  assert.deepEqual(diagnostics.errors, [{ command: 'item data', message: 'diagnostic response timed out' }])
  assert.deepEqual(diagnostics.skippedCommands, ['receiver position', 'receiver inventory'])
})
