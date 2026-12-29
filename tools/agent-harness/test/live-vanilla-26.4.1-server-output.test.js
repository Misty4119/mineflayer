'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { queryServerDiagnostic } = require('../examples/live-vanilla-26.4.1')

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
