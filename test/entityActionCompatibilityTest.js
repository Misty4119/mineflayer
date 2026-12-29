/* eslint-env mocha */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const minecraftProtocol = require('minecraft-protocol')

describe('entity action protocol compatibility', () => {
  it('uses numeric sprint and sneak actions through 1.21.5', () => {
    const bot = createBot('1.21.5')
    try {
      bot.setControlState('sprint', true)
      bot.setControlState('sprint', false)
      bot.setControlState('sneak', true)
      bot.setControlState('sneak', false)

      assert.deepEqual(decodeWrites(bot), [
        { entityId: 7, actionId: 3, jumpBoost: 0 },
        { entityId: 7, actionId: 4, jumpBoost: 0 },
        { entityId: 7, actionId: 0, jumpBoost: 0 },
        { entityId: 7, actionId: 1, jumpBoost: 0 }
      ])
    } finally {
      bot.emit('end')
    }
  })

  it('uses the 26.3 string mapper and keeps its elytra action name', async () => {
    const bot = createBot('26.3')
    try {
      bot.setControlState('sprint', true)
      bot.setControlState('sprint', false)
      bot.inventory.slots[6] = { name: 'elytra' }
      await bot.elytraFly()

      assert.deepEqual(decodeWrites(bot), [
        { entityId: 7, actionId: 'start_sprinting', jumpBoost: 0 },
        { entityId: 7, actionId: 'stop_sprinting', jumpBoost: 0 },
        { entityId: 7, actionId: 'start_elytra_flying', jumpBoost: 0 }
      ])
    } finally {
      bot.emit('end')
    }
  })

  for (const version of ['26.4', '26.4.1']) {
    it(`${version} uses start_fall_flying from the updated mapper`, async () => {
      const bot = createBot(version)
      try {
        bot.inventory.slots[6] = { name: 'elytra' }
        await bot.elytraFly()

        assert.deepEqual(decodeWrites(bot), [
          { entityId: 7, actionId: 'start_fall_flying', jumpBoost: 0 }
        ])
      } finally {
        bot.emit('end')
      }
    })
  }
})

function createBot (version) {
  const bot = new EventEmitter()
  bot.version = version
  bot.registry = require('prismarine-registry')(version)
  bot.supportFeature = bot.registry.supportFeature
  bot.protocolVersion = bot.registry.version.version
  bot._client = new EventEmitter()
  bot._client.state = 'play'
  bot.writes = []
  bot._client.write = (name, data) => bot.writes.push({ name, data })
  bot.entity = { id: 7, onGround: false, isInWater: false, elytraFlying: false, effects: {} }
  bot.inventory = { slots: [] }
  bot.getEquipmentDestSlot = () => 6
  bot.blockAt = () => null
  require('../lib/plugins/physics')(bot, { physicsEnabled: false })
  return bot
}

function decodeWrites (bot) {
  const serializer = minecraftProtocol.createSerializer({ state: 'play', isServer: false, version: bot.version })
  const parser = minecraftProtocol.createDeserializer({ state: 'play', isServer: true, version: bot.version })
  return bot.writes.map(({ name, data }) => {
    const buffer = serializer.createPacketBuffer({ name, params: data })
    return parser.parsePacketBuffer(buffer).data.params
  })
}
