import { Bot, PlayerAbilities } from '../..'

declare const bot: Bot

const abilities: PlayerAbilities | null = bot.abilities
const entityFlying: boolean | undefined = bot.entity.flying

bot.on('playerAbilities', (state) => {
  const isFlying: boolean = state.flying
  const speed: number = state.flyingSpeed
  void [isFlying, speed]
})

void [abilities, entityFlying]
