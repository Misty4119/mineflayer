const mineflayer = require('../')

const host = process.env.MINEFLAYER_264_HOST || '127.0.0.1'
const port = Number(process.env.MINEFLAYER_264_PORT || 25574)
const botCount = Number(process.env.MINEFLAYER_264_BOTS || 3)
const durationMs = Number(process.env.MINEFLAYER_264_DURATION_MS || 300000)
const reconnectAtMs = Math.floor(durationMs / 2)
const movementPatterns = [
  { forward: true },
  { back: true },
  { left: true },
  { right: true },
  { forward: true, left: true },
  { back: true, right: true }
]

if (!Number.isInteger(botCount) || botCount < 2 || botCount > 8) throw new Error('MINEFLAYER_264_BOTS must be an integer from 2 to 8')
if (!Number.isFinite(durationMs) || durationMs < 30000) throw new Error('MINEFLAYER_264_DURATION_MS must be at least 30000')

const observations = {
  startedAt: new Date().toISOString(),
  bots: [],
  samples: [],
  reconnects: 0,
  errors: []
}
const started = Date.now()
let sampleTimer
let movementTimers = []
let activeBots = []

async function main () {
  const initialCpu = process.cpuUsage()
  const initialMemory = process.memoryUsage()
  try {
    activeBots = await connectAll()
    sampleTimer = setInterval(sample, 15000)
    startMovement()

    await delay(reconnectAtMs)
    await disconnectAll()
    activeBots = []
    await delay(1500)
    activeBots = await connectAll()
    observations.reconnects += botCount
    startMovement()

    await delay(Math.max(0, durationMs - (Date.now() - started)))
    await disconnectAll()
    activeBots = []

    const finalCpu = process.cpuUsage(initialCpu)
    const finalMemory = process.memoryUsage()
    const result = {
      result: observations.errors.length === 0 ? 'PASS' : 'FAIL',
      server: `${host}:${port}`,
      expectedVersion: '26.4.1',
      protocolVersion: 779,
      botCount,
      durationMs: Date.now() - started,
      reconnects: observations.reconnects,
      initialMemory,
      finalMemory,
      heapGrowthBytes: finalMemory.heapUsed - initialMemory.heapUsed,
      cpuUsageMicros: finalCpu,
      samples: observations.samples.length,
      listenerMetrics: summarizeListeners(observations.samples),
      botSummaries: observations.bots,
      errors: observations.errors
    }
    console.log(JSON.stringify(result, null, 2))
    if (result.result !== 'PASS') process.exitCode = 1
  } finally {
    clearInterval(sampleTimer)
    stopMovement()
    await disconnectAll()
  }
}

async function connectAll () {
  const bots = []
  try {
    for (let i = 0; i < botCount; i++) {
      bots.push(await connectBot(i))
    }
    return bots
  } catch (err) {
    await Promise.all(bots.map(({ bot }) => quit(bot)))
    throw err
  }
}

async function connectBot (index) {
  const username = `mfl264stability${index}`
  const bot = mineflayer.createBot({ host, port, username, auth: 'offline', version: '26.4.1' })
  const summary = { username, spawned: false, errors: [] }
  observations.bots.push(summary)
  let connectionTimeout
  bot.on('error', err => {
    summary.errors.push(err.message)
    observations.errors.push(`${username}: ${err.message}`)
  })
  bot.on('end', reason => {
    if (!bot._stabilityExpectedEnd) observations.errors.push(`${username}: unexpected end (${reason || 'unknown'})`)
  })

  try {
    const result = await new Promise((resolve, reject) => {
      bot.once('spawn', () => {
        summary.spawned = true
        resolve({ bot, index, summary })
      })
      bot.once('error', reject)
      connectionTimeout = setTimeout(() => reject(new Error(`${username} did not spawn within 30 seconds`)), 30000)
    })
    if (bot.version !== '26.4.1' || Number(bot.protocolVersion) !== 779) {
      throw new Error(`${username} negotiated ${bot.version} / protocol ${bot.protocolVersion}`)
    }
    return result
  } catch (err) {
    await quit(bot)
    throw err
  } finally {
    clearTimeout(connectionTimeout)
  }
}

function startMovement () {
  stopMovement()
  movementTimers = activeBots.map(({ bot, index }) => setInterval(() => {
    const patternIndex = (Math.floor(Date.now() / 5000) + index * 2) % movementPatterns.length
    bot.clearControlStates()
    for (const [control, enabled] of Object.entries(movementPatterns[patternIndex])) {
      bot.setControlState(control, enabled)
    }
    bot.setControlState('jump', Math.floor(Date.now() / 2000) % 2 === 0)
  }, 5000))
}

function stopMovement () {
  for (const timer of movementTimers) clearInterval(timer)
  movementTimers = []
  for (const { bot } of activeBots) {
    if (!bot._client?.ended) bot.clearControlStates()
  }
}

function sample () {
  observations.samples.push({
    elapsedMs: Date.now() - started,
    heapUsed: process.memoryUsage().heapUsed,
    bots: activeBots.map(({ bot, summary }) => ({
      username: bot.username,
      position: bot.entity?.position?.toArray?.() || null,
      packetListeners: bot._client?.listenerCount('packet') || 0,
      botListeners: bot.eventNames().reduce((count, eventName) => count + bot.listenerCount(eventName), 0),
      worldListeners: bot.world?.eventNames?.().reduce((count, eventName) => count + bot.world.listenerCount(eventName), 0) || 0,
      spawnSeen: summary.spawned
    }))
  })
}

function summarizeListeners (samples) {
  const botSamples = samples.flatMap(sample => sample.bots)
  const maxOf = key => botSamples.reduce((max, bot) => Math.max(max, bot[key]), 0)
  const minOf = key => botSamples.length === 0 ? 0 : botSamples.reduce((min, bot) => Math.min(min, bot[key]), Infinity)
  return {
    packet: { min: minOf('packetListeners'), max: maxOf('packetListeners') },
    bot: { min: minOf('botListeners'), max: maxOf('botListeners') },
    world: { min: minOf('worldListeners'), max: maxOf('worldListeners') },
    firstSample: samples[0]?.bots || [],
    lastSample: samples.at(-1)?.bots || []
  }
}

async function disconnectAll () {
  stopMovement()
  await Promise.all(activeBots.map(({ bot }) => quit(bot)))
}

async function quit (bot) {
  if (!bot || bot._client?.ended) return
  bot._stabilityExpectedEnd = true
  const ended = new Promise(resolve => bot.once('end', resolve))
  try {
    bot.quit('Finished 26.4.1 stability acceptance')
  } catch {}
  await Promise.race([ended, delay(2000)])
}

function delay (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

main().catch(err => {
  console.error(err.stack || err.message || err)
  process.exitCode = 1
})
