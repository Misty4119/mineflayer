const mineflayer = require('../')

const host = process.argv[2] || process.env.MINEFLAYER_264_HOST || '127.0.0.1'
const port = Number(process.argv[3] || process.env.MINEFLAYER_264_PORT || 25570)
const bot = mineflayer.createBot({
  host,
  port,
  username: 'mineflayer264',
  auth: 'offline',
  version: '26.4.1'
})

async function main () {
  let connectionTimeout
  try {
    try {
      await Promise.race([
        new Promise(resolve => bot.once('spawn', resolve)),
        new Promise((resolve, reject) => bot.once('error', reject)),
        new Promise((resolve, reject) => {
          connectionTimeout = setTimeout(() => reject(new Error('Timed out connecting to the 26.4.1 server')), 30000)
        })
      ])
    } finally {
      clearTimeout(connectionTimeout)
    }

    if (bot.version !== '26.4.1' || bot.protocolVersion !== 779) {
      throw new Error(`Unexpected negotiated version ${bot.version} / protocol ${bot.protocolVersion}`)
    }

    const floor = await waitForStandingSurface()
    const initial = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await delay(1500)
    bot.clearControlStates()
    await delay(300)

    const final = bot.entity.position.clone()
    const horizontalDistance = Math.hypot(final.x - initial.x, final.z - initial.z)
    if (horizontalDistance < 0.15) {
      throw new Error(`Expected forward movement, got ${horizontalDistance.toFixed(3)} blocks`)
    }
    if (Math.abs(final.y - initial.y) > 1) {
      throw new Error(`Movement test left the standing surface by ${Math.abs(final.y - initial.y).toFixed(3)} blocks`)
    }

    console.log(JSON.stringify({
      result: 'PASS',
      server: `${host}:${port}`,
      version: bot.version,
      protocolVersion: bot.protocolVersion,
      gameMode: bot.game.gameMode,
      floorBlock: floor.name,
      initialPosition: initial,
      finalPosition: final,
      horizontalDistance: Number(horizontalDistance.toFixed(3)),
      worldClock: bot.time.time
    }, null, 2))
  } finally {
    bot.clearControlStates()
    bot.quit('Finished 26.4.1 vanilla acceptance')
  }
}

async function waitForStandingSurface () {
  const end = Date.now() + 15000
  while (Date.now() < end) {
    const floorPosition = bot.entity.position.floored().offset(0, -1, 0)
    const block = bot.blockAt(floorPosition)
    if (bot.entity.onGround && block && block.boundingBox !== 'empty') return block
    await delay(100)
  }
  throw new Error(`Timed out waiting for a solid floor at ${bot.entity.position}`)
}

function delay (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

main().catch(err => {
  console.error(err.stack || err.message || err)
  process.exitCode = 1
})
