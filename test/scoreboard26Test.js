/* eslint-env mocha */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

function createBot (version) {
  const bot = new EventEmitter()
  bot.registry = require('prismarine-registry')(version)
  bot._client = new EventEmitter()
  bot.teamMap = {}
  require('../lib/plugins/scoreboard')(bot)
  return bot
}

function createObjective (bot, name) {
  bot._client.emit('scoreboard_objective', {
    name,
    action: 0,
    displayText: JSON.stringify({ text: name })
  })
}

describe('scoreboard protocol compatibility', () => {
  it('keeps action-based scoreboard score updates and removals on 1.20.2', () => {
    const bot = createBot('1.20.2')
    createObjective(bot, 'legacy')
    const updates = []
    const removals = []
    bot.on('scoreUpdated', (scoreboard, item) => updates.push([scoreboard.name, item.name, item.value]))
    bot.on('scoreRemoved', (scoreboard, item) => removals.push([scoreboard.name, item.name]))

    bot._client.emit('scoreboard_score', { itemName: 'bot', action: 0, scoreName: 'legacy', value: 12 })
    bot._client.emit('scoreboard_score', { itemName: 'bot', action: 1, scoreName: 'legacy' })

    assert.deepEqual(updates, [['legacy', 'bot', 12]])
    assert.deepEqual(removals, [['legacy', 'bot']])
    assert.equal(bot.scoreboards.legacy.items.length, 0)
  })

  for (const version of ['1.20.3', '26.3', '26.4', '26.4.1']) {
    it(`tracks ${version} score updates without action and handles objective-scoped or global resets`, () => {
      const bot = createBot(version)
      createObjective(bot, 'sidebar')
      createObjective(bot, 'list')
      const updates = []
      const removals = []
      bot.on('scoreUpdated', (scoreboard, item) => updates.push([scoreboard.name, item.name, item.value]))
      bot.on('scoreRemoved', (scoreboard, item) => removals.push([scoreboard.name, item.name]))

      bot._client.emit('scoreboard_score', { itemName: 'bot', scoreName: 'sidebar', value: 12 })
      bot._client.emit('scoreboard_score', { itemName: 'bot', scoreName: 'list', value: 24 })

      assert.deepEqual(updates, [['sidebar', 'bot', 12], ['list', 'bot', 24]])
      assert.deepEqual(bot.scoreboards.sidebar.items.map(item => item.value), [12])
      assert.deepEqual(bot.scoreboards.list.items.map(item => item.value), [24])

      bot._client.emit('reset_score', { entity_name: 'bot', objective_name: 'sidebar' })
      assert.deepEqual(removals, [['sidebar', 'bot']])
      assert.equal(bot.scoreboards.sidebar.items.length, 0)
      assert.equal(bot.scoreboards.list.items.length, 1)

      bot._client.emit('reset_score', { entity_name: 'bot', objective_name: null })
      assert.deepEqual(removals, [['sidebar', 'bot'], ['list', 'bot']])
      assert.equal(bot.scoreboards.list.items.length, 0)
    })
  }
})
