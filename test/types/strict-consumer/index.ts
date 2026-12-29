import mineflayer = require('../../../index')
import type { Shape } from 'prismarine-block'
import { Block as BlockRuntimeExport } from 'prismarine-block'
import type { Block as BlockInstance } from 'prismarine-block'
import createBlock from 'prismarine-block'
import createBiome from 'prismarine-biome'
import ChatMessage, { processNbtMessage } from 'prismarine-chat'
import * as nbt from 'prismarine-nbt'
import Registry = require('prismarine-registry')
import { Compiler, FullPacketParser, ProtoDef } from 'protodef'
import type { ClientSettings } from 'minecraft-protocol'
import minecraftData = require('minecraft-data')
import createWindows from 'prismarine-windows'
import { Vec3 } from 'vec3'

const registry = Registry('26.4.1')
const data = minecraftData('26.4.1')
const Block = createBlock(registry)
const blockInstance: BlockInstance = new Block(0, 0, 0, 0)
const Biome = createBiome(registry)
const protocol = new ProtoDef()
const compiler = new Compiler.ProtoDefCompiler()
compiler.addTypes({
  Read: {
    byte: ['native', (buffer: Buffer, cursor: number) => ({ value: buffer.readUInt8(cursor), size: 1 })]
  },
  Write: {
    byte: ['native', (value: number, buffer: Buffer, cursor: number) => {
      buffer.writeUInt8(value, cursor)
      return cursor + 1
    }]
  },
  SizeOf: {
    byte: ['native', 1]
  }
})
const windows = createWindows('26.4.1')
const ChatMessageType = ChatMessage('26.4.1')
const chat = new ChatMessageType('component type fixture')
const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25565, username: 'type-check', version: '26.4.1' })

const parsedBlockName: string = Block.fromStateId(0, 0).name
const blockShape: Shape = [0, 0, 0, 1, 1, 1]
const parsedBiomeName: string | undefined = new Biome(0).name
const windowTitle: string = windows.createWindow(1, 'minecraft:generic_9x1', 'fixture').title
const chatText: string = chat.toString()
const clientSettings: ClientSettings = { particleStatus: 'decreased' }

nbt.addTypesToCompiler('big', compiler)
protocol.addType('fixture', 'native')
bot.setControlState('forward', true)
const blockAtOrigin = bot.blockAt(new Vec3(0, 0, 0))
const originBlockName: string | undefined = blockAtOrigin?.name
const customItemComponents = bot.inventory.items()[0]?.components ?? []
const parsedNbtChat: string | null | undefined = processNbtMessage(null)
const endTagChat: string | null | undefined = processNbtMessage({ type: 'end' })
const typedWindow = new windows.Window<{ custom: (value: number) => void }>(1, 'minecraft:generic_9x1', 'fixture', 45, { start: 9, end: 44 }, -1, true)
typedWindow.on('custom', (value) => {
  const eventValue: number = value
  void eventValue
})
const compiled = compiler.compileProtoDefSync()
const compiledPacket: Buffer = compiled.createPacketBuffer('fixture', {})
const readCompiler = new Compiler.ReadCompiler()
const readSource: string = readCompiler.generate()
const parser = new FullPacketParser(protocol, 'fixture')
parser.on('partialReadError', (error) => {
  const partial: true = error.partialReadError
  const incompleteBuffer: Buffer | undefined = error.buffer
  void [partial, incompleteBuffer]
})
if (data) {
  const blockId: number = data.blocksByName.stone.id
  const newFeature: boolean = data.supportFeature('teamPacketUsesOptionalColor')
  const secondCollisionBox: Shape | undefined = Object.values(data.blockCollisionShapes.shapes).find(shape => shape.length > 1)?.[1]
  void [blockId, newFeature, secondCollisionBox]
}

// @ts-expect-error Block is an instance type; the package exports the registry-bound constructor from createBlock().
void BlockRuntimeExport
void [parsedBlockName, blockShape, blockInstance, parsedBiomeName, windowTitle, chatText, clientSettings, originBlockName, customItemComponents, parsedNbtChat, endTagChat, compiledPacket, readSource]
