'use strict'

const mineflayer = require('../../../')

module.exports = async function runMineflayerCase (spec, context) {
  const botOptions = spec.input && spec.input.botOptions
  if (!botOptions || typeof botOptions !== 'object') throw new TypeError(`Case ${spec.id} needs input.botOptions`)
  if (botOptions.auth !== 'offline') throw new Error('This example runner is for an offline test server')

  const bot = mineflayer.createBot({ ...botOptions })
  let ended = false
  const caseResult = new Promise((resolve, reject) => {
    context.listen(bot, 'spawn', () => {
      const position = bot.entity && bot.entity.position
      const data = {
        username: bot.username,
        position: position && { x: position.x, y: position.y, z: position.z },
        dimension: bot.game && bot.game.dimension
      }
      context.emitEvent('spawn', data)
      context.log('info', 'Mineflayer client spawned', data)
      resolve({ connected: true, ...data })
    })
    context.listen(bot, 'error', error => reject(error))
    context.listen(bot, 'kicked', reason => {
      context.emitEvent('kicked', { reason })
      reject(new Error('Mineflayer client was kicked'))
    })
    context.listen(bot, 'end', () => {
      ended = true
      reject(new Error('Mineflayer client disconnected before the case completed'))
    })
    context.onAbort(() => reject(new Error('Mineflayer case was cancelled or timed out')))
  })
  context.registerCleanup(() => {
    if (ended) return
    ended = true
    bot.quit('agent harness case complete')
  })
  return caseResult
}
