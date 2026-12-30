'use strict'

function positionSnapshot (position) {
  if (!position) return null
  return { x: position.x, y: position.y, z: position.z }
}

function shouldObserveHandoffItemSpawn (shared, entity, observedEntity) {
  return entity?.name === 'item' && !observedEntity && Boolean(shared?.itemTossStarted)
}

function summarizeDroppedItemStack (bot, entity) {
  const candidate = entity?.metadata?.[8]
  if (!candidate || typeof candidate !== 'object') return null
  const itemId = candidate.itemId ?? candidate.type ?? null
  const itemDefinition = itemId == null
    ? null
    : bot.registry.itemsArray.find(item => item.id === itemId)
  const components = Array.isArray(candidate.components)
    ? candidate.components.map(component => component.type ?? component.name ?? null)
    : candidate.components && typeof candidate.components === 'object'
      ? Object.keys(candidate.components)
      : []
  return {
    itemId,
    name: candidate.name ?? itemDefinition?.name ?? null,
    displayName: candidate.displayName ?? itemDefinition?.displayName ?? null,
    count: candidate.count ?? candidate.itemCount ?? null,
    componentTypes: components,
    hasNbt: candidate.nbt != null || candidate.nbtData != null
  }
}

function confirmsObservedItemPickup (inventoryBefore, inventoryAfter, itemEntityId, collectEvents) {
  return inventoryAfter > inventoryBefore && collectEvents.some(event => (
    event.collectedId === itemEntityId && event.collectorIsReceiver
  ))
}

function currentObservedItemPosition (shared, itemObserver) {
  const observerBot = shared.bots.get('C-hud-packets')
  const observedEntity = observerBot?.entities?.[itemObserver.entityId]
  return positionSnapshot(observedEntity?.position || itemObserver.position)
}

function delay (milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error('Item approach aborted'))
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : new Error('Item approach aborted'))
    }
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function approachObservedItem (bot, shared, itemObserver, signal, { timeoutMs = 7000, approachRadius = 0.7 } = {}) {
  const startedAt = new Date().toISOString()
  const startedAtMs = Date.now()
  const startPosition = positionSnapshot(bot.entity?.position)
  const initialTargetPosition = currentObservedItemPosition(shared, itemObserver)
  const samples = []
  let lastSampleAtMs = 0
  let lastLookAtAtMs = 0
  let finalPosition = startPosition
  let finalTargetPosition = initialTargetPosition
  let finalHorizontalDistance = null
  const deadline = startedAtMs + timeoutMs
  const sample = (at, position, targetPosition, horizontalDistance) => {
    samples.push({ at, position, targetPosition, horizontalDistance })
  }

  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Item approach aborted')
      const currentPosition = bot.entity?.position
      if (!currentPosition) throw new Error('Receiving client lost its entity while approaching the dropped item')
      const receiverPosition = positionSnapshot(currentPosition)
      const targetPosition = currentObservedItemPosition(shared, itemObserver)
      if (!targetPosition) throw new Error('HUD observer has no position for the dropped item')
      const dx = targetPosition.x - receiverPosition.x
      const dz = targetPosition.z - receiverPosition.z
      const horizontalDistance = Math.hypot(dx, dz)
      const now = Date.now()
      finalPosition = receiverPosition
      finalTargetPosition = targetPosition
      finalHorizontalDistance = horizontalDistance
      if (!samples.length || now - lastSampleAtMs >= 250 || horizontalDistance <= approachRadius) {
        sample(new Date(now).toISOString(), receiverPosition, targetPosition, horizontalDistance)
        lastSampleAtMs = now
      }
      if (horizontalDistance <= approachRadius) {
        return {
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          targetEntityId: itemObserver.entityId,
          initialTargetPosition,
          finalTargetPosition,
          startPosition,
          finalPosition,
          horizontalDistanceAtStart: Math.hypot(initialTargetPosition.x - startPosition.x, initialTargetPosition.z - startPosition.z),
          horizontalDistanceAtEnd: horizontalDistance,
          approachRadius,
          reachedApproachRadius: true,
          samples
        }
      }
      if (now - lastLookAtAtMs >= 250) {
        await bot.lookAt(currentPosition.offset(dx, 0, dz), true)
        lastLookAtAtMs = Date.now()
      }
      bot.setControlState('forward', true)
      await delay(100, signal)
    }
    const error = new Error(`Receiving client did not reach the dropped item approach radius within ${timeoutMs} ms (horizontal distance ${finalHorizontalDistance})`)
    error.approachDiagnostics = {
      startedAt,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      targetEntityId: itemObserver.entityId,
      initialTargetPosition,
      finalTargetPosition,
      startPosition,
      finalPosition,
      horizontalDistanceAtStart: Math.hypot(initialTargetPosition.x - startPosition.x, initialTargetPosition.z - startPosition.z),
      horizontalDistanceAtEnd: finalHorizontalDistance,
      approachRadius,
      reachedApproachRadius: false,
      samples
    }
    throw error
  } catch (error) {
    if (!error.approachDiagnostics) {
      error.approachDiagnostics = {
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        targetEntityId: itemObserver.entityId,
        initialTargetPosition,
        finalTargetPosition,
        startPosition,
        finalPosition,
        horizontalDistanceAtStart: initialTargetPosition && startPosition
          ? Math.hypot(initialTargetPosition.x - startPosition.x, initialTargetPosition.z - startPosition.z)
          : null,
        horizontalDistanceAtEnd: finalHorizontalDistance,
        approachRadius,
        reachedApproachRadius: false,
        samples
      }
    }
    throw error
  } finally {
    try {
      bot.setControlState('forward', false)
    } catch {}
  }
}

async function pulsePickupJump (bot, signal, { durationMs = 150, settleMs = 250 } = {}) {
  const startedAt = new Date().toISOString()
  const startedAtMs = Date.now()
  const positionBefore = positionSnapshot(bot.entity?.position)
  try {
    bot.setControlState('jump', true)
    await delay(durationMs, signal)
  } finally {
    try {
      bot.setControlState('jump', false)
    } catch {}
  }
  await delay(settleMs, signal)
  return {
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    positionBefore,
    positionAfter: positionSnapshot(bot.entity?.position)
  }
}

module.exports = { approachObservedItem, currentObservedItemPosition, positionSnapshot, pulsePickupJump, shouldObserveHandoffItemSpawn, summarizeDroppedItemStack, confirmsObservedItemPickup }
