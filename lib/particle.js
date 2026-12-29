const { Vec3 } = require('vec3')

module.exports = loader

function loader (registry) {
  class Particle {
    constructor (id, position, offset, count = 1, movementSpeed = 0, longDistanceRender = false, maxSpeed, randomizationType, alwaysShow = false, data) {
      this.id = id
      Object.assign(this, registry.particles[id] || registry.particlesByName[id])
      this.position = position
      this.offset = offset
      this.count = count
      this.movementSpeed = movementSpeed
      this.longDistanceRender = longDistanceRender
      this.maxSpeed = maxSpeed || new Vec3(movementSpeed, movementSpeed, movementSpeed)
      this.randomizationType = randomizationType
      this.alwaysShow = alwaysShow
      this.data = data
    }

    static fromNetwork (packet) {
      if (registry.supportFeature('updatedParticlesPacket')) {
        const movementSpeed = packet.velocityOffset ?? packet.xMaxSpeed
        const particle = new Particle(
          packet.particle.type,
          new Vec3(packet.x, packet.y, packet.z),
          new Vec3(packet.offsetX, packet.offsetY, packet.offsetZ),
          packet.amount,
          // 26.3 carries an axis-specific maximum speed instead of the
          // legacy single velocityOffset field. The command protocol uses
          // the same value for all axes in the default randomization mode.
          movementSpeed,
          packet.longDistance,
          new Vec3(
            packet.xMaxSpeed ?? movementSpeed,
            packet.yMaxSpeed ?? movementSpeed,
            packet.zMaxSpeed ?? movementSpeed
          ),
          packet.randomizationType,
          packet.alwaysShow ?? false,
          packet.particle.data
        )
        if (packet.xMaxSpeed !== undefined) {
          particle.maxSpeed = new Vec3(packet.xMaxSpeed, packet.yMaxSpeed, packet.zMaxSpeed)
          particle.randomizationType = packet.randomizationType
        }
        particle.data = packet.particle.data
        particle.alwaysShow = packet.alwaysShow ?? false
        return particle
      } else {
        return new Particle(
          packet.particleId,
          new Vec3(packet.x, packet.y, packet.z),
          new Vec3(packet.offsetX, packet.offsetY, packet.offsetZ),
          packet.particles,
          packet.particleData,
          packet.longDistance
        )
      }
    }
  }

  return Particle
}
