'use strict'

const mineflayer = require('mineflayer')

const port = Number(process.env.MINECRAFT_PORT || 25565)
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new TypeError('MINECRAFT_PORT must be an integer from 1 to 65535')
}

const bot = mineflayer.createBot({
  host: process.env.MINECRAFT_HOST || '127.0.0.1',
  port,
  username: process.env.MINECRAFT_USERNAME || 'Agent2641',
  version: '26.4.1'
})

let movementTimer
bot.once('spawn', () => {
  console.log(`Connected to Minecraft ${bot.version} at ${bot.entity.position}`)
  bot.setControlState('forward', true)
  movementTimer = setTimeout(() => {
    bot.clearControlStates()
    console.log(`Stopped at ${bot.entity.position}`)
  }, 1000)
})

bot.on('kicked', reason => console.error('Disconnected by server:', reason))
bot.on('error', error => console.error('Mineflayer error:', error.message))
bot.once('end', () => clearTimeout(movementTimer))

process.once('SIGINT', () => {
  clearTimeout(movementTimer)
  bot.quit('Example stopped')
})
