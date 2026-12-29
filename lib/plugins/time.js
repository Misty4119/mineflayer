module.exports = inject

const DAY_TICKS = 24000
const NIGHT_START_TICK = 13000
const MOON_PHASES = 8
// Vanilla's day and moon timelines are both tied to the overworld clock, so that is
// the clock driving the legacy bot.time fields: day, moonPhase and isDay only mean
// anything for it, and the nether has no clock of its own at all.
const PRIMARY_CLOCK = 'overworld'
const WORLD_CLOCK_REGISTRY = 'minecraft:world_clock'

function inject (bot) {
  bot.time = {
    doDaylightCycle: null,
    bigTime: null,
    time: null,
    timeOfDay: null,
    day: null,
    isDay: null,
    moonPhase: null,
    bigAge: null,
    age: null,
    clocks: {}
  }

  // 26.1+ clockUpdates identify a clock by its index in the world_clock registry, which
  // is only known once the server has sent its registries during configuration.
  // Names are stripped of the minecraft: prefix to match bot.game.dimension.
  let clockNames = []
  bot._client.on('registry_data', (packet) => {
    if (packet?.id !== WORLD_CLOCK_REGISTRY) return
    clockNames = packet.entries.map(entry => entry.key.replace('minecraft:', ''))
  })

  bot._client.on('update_time', (packet) => {
    let time
    let age
    let doDaylightCycle
    if (packet.clockUpdates) {
      for (const update of packet.clockUpdates) {
        const dimension = packetClockDimension(bot, update)
        const clock = { ...update, totalTicks: longToBigInt(update.totalTicks) }
        bot.time.clocks[dimension] = clock
      }
      time = BigInt(bot.time.clocks[bot.game.dimension]?.totalTicks ?? 0)
      doDaylightCycle = bot.time.clocks[bot.game.dimension]?.rate > 0
      age = longToBigInt(packet.gameTime ?? packet.age)
    } else {
      time = longToBigInt(packet.time)
      doDaylightCycle = (packet.tickDayTime !== undefined) ? !!packet.tickDayTime : time >= 0n
      age = longToBigInt(packet.age)
    }
    // When doDaylightCycle is false, we need to take the absolute value of time
    const finalTime = doDaylightCycle ? time : (time < 0n ? -time : time)

    bot.time.doDaylightCycle = doDaylightCycle
    bot.time.bigTime = finalTime
    bot.time.time = Number(finalTime)
    bot.time.timeOfDay = bot.time.time % 24000
    bot.time.day = Math.floor(bot.time.time / 24000)
    bot.time.isDay = bot.time.timeOfDay >= 0 && bot.time.timeOfDay < 13000
    bot.time.moonPhase = bot.time.day % 8
    bot.time.bigAge = age
    bot.time.age = Number(age)

    if (packet.clockUpdates) {
      for (const update of packet.clockUpdates) {
        // Only the clocks that changed are sent, so the others have to keep their state.
        // Copied instead of stored by reference because physicsTick below advances them.
        bot.time.clocks[clockNames[update.id] ?? `unknown_clock_${update.id}`] = { ...update }
      }
      applyPrimaryClock()
    } else {
      const time = longToBigInt(packet.time)
      const doDaylightCycle = (packet.tickDayTime !== undefined) ? !!packet.tickDayTime : time >= 0n
      // When doDaylightCycle is false, we need to take the absolute value of time
      applyTime(doDaylightCycle ? time : (time < 0n ? -time : time), doDaylightCycle)
    }

    bot.emit('time')
  })

  // The server only sends update_time periodically, but every clock carries a rate and a
  // partial tick so the client is expected to keep them running in between.
  bot.on('physicsTick', () => {
    let advanced = false
    for (const clock of Object.values(bot.time.clocks)) {
      if (!clock.rate) continue
      clock.partialTick += clock.rate
      const fullTicks = Math.floor(clock.partialTick)
      if (fullTicks === 0) continue
      clock.partialTick -= fullTicks
      clock.totalTicks += BigInt(fullTicks)
    }
    // The derived fields have to follow, otherwise bot.time.timeOfDay would disagree
    // with bot.time.clocks until the next packet arrives
    if (advanced) applyPrimaryClock()
  })

  function applyPrimaryClock () {
    const clock = bot.time.clocks[PRIMARY_CLOCK] ?? lowestIdClock()
    if (clock) applyTime(BigInt(clock.totalTicks), clock.rate > 0)
  }

  // Fallback for datapacks that rename or remove the vanilla overworld clock
  function lowestIdClock () {
    let lowest = null
    for (const clock of Object.values(bot.time.clocks)) {
      if (lowest === null || clock.id < lowest.id) lowest = clock
    }
    return lowest
  }

  function applyTime (time, doDaylightCycle) {
    bot.time.doDaylightCycle = doDaylightCycle
    bot.time.bigTime = time
    bot.time.time = Number(time)
    bot.time.timeOfDay = bot.time.time % DAY_TICKS
    bot.time.day = Math.floor(bot.time.time / DAY_TICKS)
    bot.time.isDay = bot.time.timeOfDay >= 0 && bot.time.timeOfDay < NIGHT_START_TICK
    bot.time.moonPhase = bot.time.day % MOON_PHASES
  }
}

function longToBigInt (arr) {
  if (typeof arr === 'bigint') return arr
  if (typeof arr === 'number') return BigInt(arr)
  if (arr == null) return 0n
  if (Array.isArray(arr)) {
    return BigInt.asIntN(64, (BigInt(arr[0]) << 32n) | BigInt(arr[1] >>> 0))
  }
  if (typeof arr === 'object' && ('high' in arr || 'low' in arr)) {
    return BigInt.asIntN(64, (BigInt(arr.high) << 32n) | BigInt(arr.low >>> 0))
  }
  return BigInt(arr)
}

function packetClockDimension (bot, update) {
  if (update.id !== undefined) {
    return bot.registry.dimensionsById[update.id]?.name ?? `clock:${update.id}`
  }
  if (bot.game?.dimension) {
    const currentClock = bot.game.dimension === 'the_end' ? 1 : 0
    if (update.clock === currentClock) return bot.game.dimension
  }
  return `clock:${update.clock}`
}
