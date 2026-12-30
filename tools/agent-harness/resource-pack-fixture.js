'use strict'

const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const path = require('path')

const RESOURCE_PACK_FORMAT = Object.freeze([104, 0])
const FIXTURE_FILE_NAME = 'minecraft-26.4-resource-pack-fixture.zip'
const RESOURCE_PACK_ROUTE = '/resource-pack.zip'
const LOOPBACK_HOST = '127.0.0.1'

const crc32Table = new Uint32Array(256)
for (let index = 0; index < crc32Table.length; index++) {
  let value = index
  for (let bit = 0; bit < 8; bit++) {
    value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
  }
  crc32Table[index] = value >>> 0
}

function crc32 (buffer) {
  let value = 0xffffffff
  for (const byte of buffer) value = crc32Table[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function zipEntry (name, content, offset) {
  const nameBytes = Buffer.from(name, 'utf8')
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const checksum = crc32(body)

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(0x0800, 6)
  localHeader.writeUInt16LE(0, 8)
  localHeader.writeUInt16LE(0, 10)
  localHeader.writeUInt16LE(0x0021, 12)
  localHeader.writeUInt32LE(checksum, 14)
  localHeader.writeUInt32LE(body.length, 18)
  localHeader.writeUInt32LE(body.length, 22)
  localHeader.writeUInt16LE(nameBytes.length, 26)
  localHeader.writeUInt16LE(0, 28)

  const centralHeader = Buffer.alloc(46)
  centralHeader.writeUInt32LE(0x02014b50, 0)
  centralHeader.writeUInt16LE(20, 4)
  centralHeader.writeUInt16LE(20, 6)
  centralHeader.writeUInt16LE(0x0800, 8)
  centralHeader.writeUInt16LE(0, 10)
  centralHeader.writeUInt16LE(0, 12)
  centralHeader.writeUInt16LE(0x0021, 14)
  centralHeader.writeUInt32LE(checksum, 16)
  centralHeader.writeUInt32LE(body.length, 20)
  centralHeader.writeUInt32LE(body.length, 24)
  centralHeader.writeUInt16LE(nameBytes.length, 28)
  centralHeader.writeUInt16LE(0, 30)
  centralHeader.writeUInt16LE(0, 32)
  centralHeader.writeUInt16LE(0, 34)
  centralHeader.writeUInt16LE(0, 36)
  centralHeader.writeUInt32LE(0, 38)
  centralHeader.writeUInt32LE(offset, 42)

  return {
    local: Buffer.concat([localHeader, nameBytes, body]),
    central: Buffer.concat([centralHeader, nameBytes])
  }
}

function makeZip (entries) {
  const localParts = []
  const centralParts = []
  let localOffset = 0
  const orderedEntries = [...entries].sort(([left], [right]) => {
    return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
  })

  for (const [name, content] of orderedEntries) {
    const entry = zipEntry(name, content, localOffset)
    localParts.push(entry.local)
    centralParts.push(entry.central)
    localOffset += entry.local.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const endRecord = Buffer.alloc(22)
  endRecord.writeUInt32LE(0x06054b50, 0)
  endRecord.writeUInt16LE(0, 4)
  endRecord.writeUInt16LE(0, 6)
  endRecord.writeUInt16LE(centralParts.length, 8)
  endRecord.writeUInt16LE(centralParts.length, 10)
  endRecord.writeUInt32LE(centralDirectory.length, 12)
  endRecord.writeUInt32LE(localOffset, 16)
  endRecord.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDirectory, endRecord])
}

function adler32 (buffer) {
  let a = 1
  let b = 0
  for (const byte of buffer) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

function deflateStored (buffer) {
  const chunks = [Buffer.from([0x78, 0x01])]
  let offset = 0

  do {
    const blockLength = Math.min(65535, buffer.length - offset)
    const isFinal = offset + blockLength >= buffer.length
    const header = Buffer.alloc(5)
    header[0] = isFinal ? 0x01 : 0x00
    header.writeUInt16LE(blockLength, 1)
    header.writeUInt16LE(blockLength ^ 0xffff, 3)
    chunks.push(header, buffer.subarray(offset, offset + blockLength))
    offset += blockLength
  } while (offset < buffer.length)

  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(adler32(buffer), 0)
  chunks.push(checksum)
  return Buffer.concat(chunks)
}

function pngChunk (type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  typeBytes.copy(chunk, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length)
  return chunk
}

function makeMarkerTexture () {
  const width = 16
  const height = 16
  const pixels = Buffer.alloc(height * (1 + width * 4))

  function setPixel (x, y, color) {
    if (x < 0 || x >= width || y < 0 || y >= height) return
    const offset = y * (1 + width * 4) + 1 + x * 4
    pixels[offset] = color[0]
    pixels[offset + 1] = color[1]
    pixels[offset + 2] = color[2]
    pixels[offset + 3] = color[3]
  }

  const cyan = [38, 239, 255, 255]
  const ice = [205, 255, 255, 255]
  const deepBlue = [14, 85, 168, 255]
  const magenta = [255, 55, 190, 255]
  const darkMagenta = [141, 24, 120, 255]
  const gold = [255, 221, 59, 255]

  for (let step = 0; step < 8; step++) {
    const x = 5 + step
    const y = 9 - step
    setPixel(x, y, cyan)
    setPixel(x + 1, y, step < 3 ? ice : cyan)
    setPixel(x + 1, y - 1, deepBlue)
  }

  for (let step = 0; step < 4; step++) {
    setPixel(4 - step, 10 + step, magenta)
    setPixel(3 - step, 11 + step, darkMagenta)
  }

  for (let x = 3; x <= 8; x++) {
    setPixel(x, 9, gold)
    setPixel(x, 10, x < 6 ? darkMagenta : gold)
  }
  setPixel(1, 14, ice)
  setPixel(2, 15, gold)

  for (let y = 0; y < height; y++) pixels[y * (1 + width * 4)] = 0

  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  header[10] = 0
  header[11] = 0
  header[12] = 0

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateStored(pixels)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function makeFontGlyphTexture () {
  const width = 16
  const height = 16
  const pixels = Buffer.alloc(height * (1 + width * 4))
  const cyan = [38, 239, 255, 255]
  const ice = [205, 255, 255, 255]
  const gold = [255, 221, 59, 255]

  function setPixel (x, y, color) {
    const offset = y * (1 + width * 4) + 1 + x * 4
    pixels[offset] = color[0]
    pixels[offset + 1] = color[1]
    pixels[offset + 2] = color[2]
    pixels[offset + 3] = color[3]
  }

  for (let y = 2; y <= 14; y++) {
    setPixel(2, y, cyan)
    setPixel(3, y, ice)
    setPixel(12, y, ice)
    setPixel(13, y, cyan)
  }
  for (const [x, y] of [[4, 3], [5, 4], [6, 5], [7, 6], [8, 6], [9, 5], [10, 4], [11, 3]]) {
    setPixel(x, y, gold)
  }

  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateStored(pixels)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function jsonFile (value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function buildEntries () {
  const packMetadata = {
    pack: {
      description: 'Mineflayer 26.4 rendered-client QA marker pack',
      pack_format: 104,
      min_format: RESOURCE_PACK_FORMAT,
      max_format: RESOURCE_PACK_FORMAT
    }
  }
  const diamondSwordItem = {
    model: {
      type: 'minecraft:select',
      property: 'minecraft:custom_model_data',
      index: 0,
      cases: [
        {
          when: 'mineflayer-26.4-qa',
          model: {
            type: 'minecraft:model',
            model: 'mineflayer:item/fixture_marker'
          }
        }
      ],
      fallback: {
        type: 'minecraft:model',
        model: 'minecraft:item/diamond_sword'
      }
    }
  }
  const fixtureModel = {
    parent: 'minecraft:item/handheld',
    textures: {
      layer0: 'mineflayer:item/fixture_marker'
    }
  }
  const qaFont = {
    providers: [{
      type: 'bitmap',
      file: 'mineflayer:font/qa_marker.png',
      height: 16,
      ascent: 13,
      chars: ['M']
    }]
  }
  const testComponents = {
    item: 'minecraft:diamond_sword',
    components: {
      'minecraft:custom_model_data': {
        strings: ['mineflayer-26.4-qa']
      },
      'minecraft:custom_name': {
        text: 'MINEFLAYER 26.4 QA',
        color: '#ff37be',
        italic: false
      },
      'minecraft:lore': [
        {
          text: 'RESOURCE PACK FIXTURE',
          color: 'aqua',
          italic: false
        },
        {
          text: 'model: mineflayer:item/fixture_marker',
          color: 'gray',
          italic: false
        }
      ]
    }
  }

  return new Map([
    ['pack.mcmeta', jsonFile(packMetadata)],
    ['assets/minecraft/items/diamond_sword.json', jsonFile(diamondSwordItem)],
    ['assets/mineflayer/models/item/fixture_marker.json', jsonFile(fixtureModel)],
    ['assets/mineflayer/font/qa_marker.json', jsonFile(qaFont)],
    ['assets/mineflayer/textures/font/qa_marker.png', makeFontGlyphTexture()],
    ['assets/mineflayer/textures/item/fixture_marker.png', makeMarkerTexture()],
    ['qa/diamond-sword-components.json', jsonFile(testComponents)]
  ])
}

function createResourcePackFixture ({ outputRoot } = {}) {
  if (typeof outputRoot !== 'string' || outputRoot.length === 0 || !path.isAbsolute(outputRoot)) {
    throw new TypeError('outputRoot must be an absolute, caller-provided directory path')
  }

  const root = path.resolve(outputRoot)
  fs.mkdirSync(root, { recursive: true })
  const rootStat = fs.lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('outputRoot must be a regular directory, not a symlink')
  }

  const filePath = path.join(root, FIXTURE_FILE_NAME)
  try {
    fs.lstatSync(filePath)
    throw new Error('fixture output path already exists')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const zip = makeZip(buildEntries())
  fs.writeFileSync(filePath, zip, { flag: 'wx' })

  return Object.freeze({
    filePath,
    sha1: crypto.createHash('sha1').update(zip).digest('hex'),
    sizeBytes: zip.length,
    resourcePackFormat: '104.0',
    route: RESOURCE_PACK_ROUTE
  })
}

async function serveResourcePackFixture (fixture, { port = 0 } = {}) {
  if (!fixture || typeof fixture.filePath !== 'string' || typeof fixture.sha1 !== 'string') {
    throw new TypeError('fixture must be returned by createResourcePackFixture')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('port must be an integer from 0 through 65535')
  }

  const filePath = path.resolve(fixture.filePath)
  const fileStat = fs.lstatSync(filePath)
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('resource pack must be a regular file, not a symlink')
  }
  const zip = fs.readFileSync(filePath)
  const currentSha1 = crypto.createHash('sha1').update(zip).digest('hex')
  if (currentSha1 !== fixture.sha1) throw new Error('resource pack changed after fixture creation')

  const server = http.createServer((request, response) => {
    if (request.url !== RESOURCE_PACK_ROUTE) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
      response.end('not found\n')
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
        connection: 'close'
      })
      response.end('method not allowed\n')
      return
    }
    if (request.method === 'GET') getRequestCount++

    response.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': zip.length,
      'cache-control': 'no-store',
      connection: 'close'
    })
    response.end(request.method === 'HEAD' ? undefined : zip)
  })

  await new Promise((resolve, reject) => {
    const onError = error => reject(error)
    server.once('error', onError)
    server.listen(port, LOOPBACK_HOST, () => {
      server.removeListener('error', onError)
      resolve()
    })
  })

  let closePromise
  let getRequestCount = 0
  return Object.freeze({
    host: LOOPBACK_HOST,
    port: server.address().port,
    url: `http://${LOOPBACK_HOST}:${server.address().port}${RESOURCE_PACK_ROUTE}`,
    getRequestCount: () => getRequestCount,
    close () {
      if (!closePromise) {
        closePromise = new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
        })
      }
      return closePromise
    }
  })
}

module.exports = {
  createResourcePackFixture,
  serveResourcePackFixture
}
