'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { approachObservedItem, pulsePickupJump } = require('../examples/live-vanilla-26.4.1-item-handoff')

class FakePosition {
  constructor (x, y, z) {
    this.x = x
    this.y = y
    this.z = z
  }

  offset (x, y, z) {
    return new FakePosition(this.x + x, this.y + y, this.z + z)
  }
}

function makeFakeBot ({ moveOnForward = true } = {}) {
  const bot = {
    entity: { position: new FakePosition(1.5, 65, 0.5) },
    target: null,
    controlStates: [],
    async lookAt (position) {
      this.target = position
    },
    setControlState (name, value) {
      this.controlStates.push({ name, value })
      if (name !== 'forward' || !value || !moveOnForward || !this.target) return
      const position = this.entity.position
      const dx = this.target.x - position.x
      const dz = this.target.z - position.z
      const distance = Math.hypot(dx, dz)
      if (distance === 0) return
      const step = Math.min(0.35, distance)
      position.x += dx / distance * step
      position.z += dz / distance * step
    }
  }
  return bot
}

function makeScene () {
  const itemPosition = new FakePosition(0.5, 66.3, 0.5)
  const itemObserver = { entityId: 44, name: 'item', position: itemPosition }
  const shared = {
    bots: new Map([
      ['C-hud-packets', { entities: { 44: { position: itemPosition } } }]
    ])
  }
  return { shared, itemObserver }
}

test('receiver moves to the HUD-observed item and stops inside the approach radius', async () => {
  const bot = makeFakeBot()
  const { shared, itemObserver } = makeScene()
  const diagnostics = await approachObservedItem(bot, shared, itemObserver, new AbortController().signal, { timeoutMs: 1000 })

  assert.equal(diagnostics.reachedApproachRadius, true)
  assert.equal(diagnostics.targetEntityId, itemObserver.entityId)
  assert.ok(diagnostics.horizontalDistanceAtStart > diagnostics.approachRadius)
  assert.ok(diagnostics.horizontalDistanceAtEnd <= diagnostics.approachRadius)
  assert.ok(diagnostics.finalPosition.x < diagnostics.startPosition.x)
  assert.deepEqual(bot.controlStates.at(-1), { name: 'forward', value: false })
})

test('receiver approach is bounded and exposes position diagnostics on failure', async () => {
  const bot = makeFakeBot({ moveOnForward: false })
  const { shared, itemObserver } = makeScene()
  const startedAt = Date.now()
  let approachError
  try {
    await approachObservedItem(bot, shared, itemObserver, new AbortController().signal, { timeoutMs: 250 })
  } catch (error) {
    approachError = error
  }

  assert.ok(approachError)
  assert.match(approachError.message, /did not reach/)
  assert.ok(Date.now() - startedAt < 1000)
  assert.equal(approachError.approachDiagnostics.reachedApproachRadius, false)
  assert.equal(approachError.approachDiagnostics.targetEntityId, itemObserver.entityId)
  assert.ok(approachError.approachDiagnostics.samples.length > 0)
  assert.deepEqual(bot.controlStates.at(-1), { name: 'forward', value: false })
})

test('pickup jump is released after the pulse and records positions', async () => {
  const bot = makeFakeBot()
  const diagnostics = await pulsePickupJump(bot, new AbortController().signal, { durationMs: 5, settleMs: 5 })

  assert.deepEqual(bot.controlStates.slice(-2), [
    { name: 'jump', value: true },
    { name: 'jump', value: false }
  ])
  assert.deepEqual(diagnostics.positionBefore, { x: 1.5, y: 65, z: 0.5 })
  assert.deepEqual(diagnostics.positionAfter, { x: 1.5, y: 65, z: 0.5 })
})

test('pickup jump is released if the attempt is aborted', async () => {
  const bot = makeFakeBot()
  const abort = new AbortController()
  const attempt = pulsePickupJump(bot, abort.signal, { durationMs: 1000, settleMs: 5 })
  abort.abort(new Error('cancel pickup jump'))

  await assert.rejects(attempt, /cancel pickup jump/)
  assert.deepEqual(bot.controlStates.slice(-2), [
    { name: 'jump', value: true },
    { name: 'jump', value: false }
  ])
})
