const { describe, it } = require('node:test')
const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const {
  createResourcePackFixture,
  serveResourcePackFixture
} = require('../resource-pack-fixture')

function makeTempDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mineflayer-resource-pack-fixture-'))
}

function readStoredZipEntries (zip) {
  const entries = new Map()
  let offset = 0

  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8)
    const compressedSize = zip.readUInt32LE(offset + 18)
    const fileNameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = zip.toString('utf8', nameStart, nameStart + fileNameLength)
    const bodyStart = nameStart + fileNameLength + extraLength
    const bodyEnd = bodyStart + compressedSize

    assert.strictEqual(method, 0, `${name} must use deterministic ZIP store mode`)
    entries.set(name, zip.subarray(bodyStart, bodyEnd))
    offset = bodyEnd
  }

  assert.strictEqual(zip.readUInt32LE(offset), 0x02014b50, 'ZIP must have a central directory')
  const endOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.notStrictEqual(endOffset, -1, 'ZIP must have an end-of-central-directory record')
  assert.strictEqual(zip.readUInt16LE(endOffset + 10), entries.size)
  return entries
}

function readPngRgba (png) {
  assert.deepStrictEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  let offset = 8
  const imageData = []
  let width
  let height

  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
    } else if (type === 'IDAT') {
      imageData.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += length + 12
  }

  return { width, height, pixels: zlib.inflateSync(Buffer.concat(imageData)) }
}

function request (url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks)
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('26.4 rendered-client resource-pack fixture', function () {
  it('writes a deterministic 104.0 ZIP with a custom sword marker and test components', function () {
    const firstRoot = makeTempDir()
    const secondRoot = makeTempDir()
    try {
      const first = createResourcePackFixture({ outputRoot: firstRoot })
      const second = createResourcePackFixture({ outputRoot: secondRoot })
      const bytes = fs.readFileSync(first.filePath)
      const entries = readStoredZipEntries(bytes)
      const metadata = JSON.parse(entries.get('pack.mcmeta').toString('utf8'))
      const itemDefinition = JSON.parse(entries.get('assets/minecraft/items/diamond_sword.json').toString('utf8'))
      const model = JSON.parse(entries.get('assets/mineflayer/models/item/fixture_marker.json').toString('utf8'))
      const font = JSON.parse(entries.get('assets/mineflayer/font/qa_marker.json').toString('utf8'))
      const components = JSON.parse(entries.get('qa/diamond-sword-components.json').toString('utf8'))
      const texture = entries.get('assets/mineflayer/textures/item/fixture_marker.png')
      const fontTexture = entries.get('assets/mineflayer/textures/font/qa_marker.png')
      const image = readPngRgba(texture)
      const fontImage = readPngRgba(fontTexture)

      assert.strictEqual(first.resourcePackFormat, '104.0')
      assert.strictEqual(metadata.pack.pack_format, 104)
      assert.deepStrictEqual(metadata.pack.min_format, [104, 0])
      assert.deepStrictEqual(metadata.pack.max_format, [104, 0])
      assert.strictEqual(first.sha1, crypto.createHash('sha1').update(bytes).digest('hex'))
      assert.strictEqual(first.sizeBytes, bytes.length)
      assert.strictEqual(first.sha1, second.sha1)
      assert.deepStrictEqual(bytes, fs.readFileSync(second.filePath))

      assert.strictEqual(itemDefinition.model.type, 'minecraft:select')
      assert.strictEqual(itemDefinition.model.property, 'minecraft:custom_model_data')
      assert.strictEqual(itemDefinition.model.cases[0].when, 'mineflayer-26.4-qa')
      assert.strictEqual(itemDefinition.model.cases[0].model.model, 'mineflayer:item/fixture_marker')
      assert.strictEqual(model.textures.layer0, 'mineflayer:item/fixture_marker')
      assert.deepStrictEqual(font.providers, [{
        type: 'bitmap',
        file: 'mineflayer:font/qa_marker.png',
        height: 16,
        ascent: 13,
        chars: ['M']
      }])
      assert.strictEqual(fontImage.width, 16)
      assert.strictEqual(fontImage.height, 16)
      assert.ok(fontImage.pixels.some((value, index) => index % 4 === 3 && value > 0), 'custom font glyph must contain visible alpha pixels')
      assert.strictEqual(image.width, 16)
      assert.strictEqual(image.height, 16)
      assert.strictEqual(image.pixels.length, 16 * (1 + 16 * 4))
      assert.ok(image.pixels.includes(38), 'texture should include its cyan sword marker pixels')
      assert.ok(image.pixels.includes(255), 'texture should include its magenta and gold marker pixels')
      assert.deepStrictEqual(components.components['minecraft:custom_model_data'].strings, ['mineflayer-26.4-qa'])
      assert.strictEqual(components.components['minecraft:custom_name'].text, 'MINEFLAYER 26.4 QA')
      assert.match(components.components['minecraft:lore'][0].text, /RESOURCE PACK FIXTURE/)
      assert.strictEqual(components.components['minecraft:lore'].length, 2)
    } finally {
      fs.rmSync(firstRoot, { recursive: true, force: true })
      fs.rmSync(secondRoot, { recursive: true, force: true })
    }
  })

  it('serves only the ZIP over loopback and closes the listener explicitly', async function () {
    const outputRoot = makeTempDir()
    let server
    try {
      const fixture = createResourcePackFixture({ outputRoot })
      server = await serveResourcePackFixture(fixture)
      assert.strictEqual(server.host, '127.0.0.1')
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/resource-pack\.zip$/)

      const response = await request(server.url)
      assert.strictEqual(response.statusCode, 200)
      assert.strictEqual(response.headers['content-type'], 'application/zip')
      assert.strictEqual(Number(response.headers['content-length']), fixture.sizeBytes)
      assert.deepStrictEqual(response.body, fs.readFileSync(fixture.filePath))
      assert.strictEqual(server.getRequestCount(), 1)

      const head = await request(server.url, 'HEAD')
      assert.strictEqual(head.statusCode, 200)
      assert.strictEqual(head.body.length, 0)

      const missing = await request(`${server.url}/extra`)
      assert.strictEqual(missing.statusCode, 404)
      const method = await request(server.url, 'POST')
      assert.strictEqual(method.statusCode, 405)
      assert.strictEqual(method.headers.allow, 'GET, HEAD')
      assert.strictEqual(server.getRequestCount(), 1)
    } finally {
      if (server) await server.close()
      fs.rmSync(outputRoot, { recursive: true, force: true })
    }

    await assert.rejects(request(server.url), /ECONNREFUSED|socket hang up/)
  })

  it('requires a caller-provided absolute runtime directory and rejects symlink artifacts', async function () {
    assert.throws(() => createResourcePackFixture(), /outputRoot must be an absolute/)

    const outputRoot = makeTempDir()
    try {
      const fixture = createResourcePackFixture({ outputRoot })
      const elsewhere = path.join(outputRoot, 'outside.zip')
      fs.writeFileSync(elsewhere, fs.readFileSync(fixture.filePath))
      fs.unlinkSync(fixture.filePath)
      fs.symlinkSync(elsewhere, fixture.filePath)
      await assert.rejects(serveResourcePackFixture(fixture), /regular file, not a symlink/)
    } finally {
      fs.rmSync(outputRoot, { recursive: true, force: true })
    }
  })
})
