'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const zlib = require('node:zlib')
const { compareRenderedImages, decodePng, encodeRgbaPng } = require('../rendered-image-compare')

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function makePngChunk (type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const payload = Buffer.concat([typeBytes, data])
  let crc = 0xffffffff
  for (const byte of payload) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  payload.copy(chunk, 4)
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length)
  return chunk
}

function rgbTransparencyPng () {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(2, 0)
  header.writeUInt32BE(1, 4)
  header[8] = 8
  header[9] = 2
  const transparentRed = Buffer.from([0, 255, 0, 0, 0, 0])
  const pixelData = Buffer.from([0, 255, 0, 0, 0, 255, 0])
  return Buffer.concat([
    pngSignature,
    makePngChunk('IHDR', header),
    makePngChunk('tRNS', transparentRed),
    makePngChunk('IDAT', zlib.deflateSync(pixelData)),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
}

async function withDirectory (run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mineflayer-image-compare-'))
  try {
    await run(directory)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

function png (pixels, width = 2, height = 2) {
  return encodeRgbaPng(width, height, Buffer.from(pixels.flat()))
}

test('matching screenshots pass and write a diff plus structured report', async () => {
  await withDirectory(async directory => {
    const pixels = [[30, 80, 150, 255], [40, 90, 160, 255], [50, 100, 170, 255], [60, 110, 180, 255]]
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const diffPath = path.join(directory, 'diff.png')
    const reportPath = path.join(directory, 'result.json')
    await fs.writeFile(baselinePath, png(pixels))
    await fs.writeFile(actualPath, png(pixels))

    const result = compareRenderedImages({ baselinePath, actualPath, diffPath, reportPath, expectedWidth: 2, expectedHeight: 2 })
    assert.equal(result.passed, true)
    assert.equal(result.reason, 'matched')
    assert.equal(result.comparison.differentPixelRatio, 0)
    assert.ok((await fs.stat(diffPath)).size > 30)
    assert.deepEqual(JSON.parse(await fs.readFile(reportPath, 'utf8')), result)
  })
})

test('RGB transparency keys decode to transparent pixels', () => {
  const decoded = decodePng(rgbTransparencyPng())
  assert.equal(decoded.width, 2)
  assert.equal(decoded.height, 1)
  assert.deepEqual(decoded.rgba, Buffer.from([255, 0, 0, 0, 0, 255, 0, 255]))
})

test('deliberately changed screenshot fails when its pixel ratio exceeds tolerance', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const diffPath = path.join(directory, 'diff.png')
    await fs.writeFile(baselinePath, png([[100, 100, 100, 255], [100, 100, 100, 255], [100, 100, 100, 255], [100, 100, 100, 255]]))
    await fs.writeFile(actualPath, png([[255, 0, 255, 255], [100, 100, 100, 255], [100, 100, 100, 255], [100, 100, 100, 255]]))

    const result = compareRenderedImages({ baselinePath, actualPath, diffPath, maxDifferentPixelRatio: 0.1 })
    assert.equal(result.passed, false)
    assert.equal(result.reason, 'difference_exceeded')
    assert.equal(result.comparison.changedPixels, 1)
    assert.equal(result.comparison.differentPixelRatio, 0.25)
    assert.ok((await fs.stat(diffPath)).size > 30)
  })
})

test('white mask pixels participate and black mask pixels are ignored', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const maskPath = path.join(directory, 'mask.png')
    const diffPath = path.join(directory, 'diff.png')
    await fs.writeFile(baselinePath, png([[0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 255]], 4, 1))
    await fs.writeFile(actualPath, png([[255, 255, 255, 255], [0, 0, 0, 255], [0, 0, 0, 255], [255, 255, 255, 255]], 4, 1))
    await fs.writeFile(maskPath, png([[255, 255, 255, 255], [255, 255, 255, 255], [255, 255, 255, 255], [0, 0, 0, 255]], 4, 1))

    const result = compareRenderedImages({ baselinePath, actualPath, maskPath, diffPath, maxDifferentPixelRatio: 0.34 })
    assert.equal(result.passed, true)
    assert.equal(result.comparison.includedPixels, 3)
    assert.equal(result.comparison.changedPixels, 1)
    assert.equal(result.comparison.differentPixelRatio, 1 / 3)
  })
})

test('stale client capture sidecar is rejected before pixel comparison', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const metadataPath = path.join(directory, 'actual.json')
    const diffPath = path.join(directory, 'diff.png')
    const actual = png([[70, 80, 90, 255], [70, 80, 90, 255], [70, 80, 90, 255], [70, 80, 90, 255]])
    await fs.writeFile(baselinePath, actual)
    await fs.writeFile(actualPath, actual)
    await fs.writeFile(metadataPath, JSON.stringify({
      sha256: crypto.createHash('sha256').update(actual).digest('hex'),
      capturedAt: '2026-12-30T10:00:00.000Z',
      clientId: 'render-a',
      scenarioId: 'chest'
    }))

    const result = compareRenderedImages({
      baselinePath,
      actualPath,
      diffPath,
      metadataPath,
      capturedAfter: '2026-12-30T10:01:00.000Z',
      expectedClientId: 'render-a',
      expectedScenarioId: 'chest'
    })
    assert.equal(result.passed, false)
    assert.equal(result.reason, 'stale_capture')
    assert.equal(result.capture.freshness, 'stale')

    const invalidMetadataPath = path.join(directory, 'invalid.json')
    const invalidDiffPath = path.join(directory, 'invalid-diff.png')
    await fs.writeFile(invalidMetadataPath, '{broken')
    const invalid = compareRenderedImages({ baselinePath, actualPath, diffPath: invalidDiffPath, metadataPath: invalidMetadataPath })
    assert.equal(invalid.reason, 'capture_metadata_invalid')
    assert.ok((await fs.stat(invalidDiffPath)).size > 30)
  })
})

test('all-black actual frames are rejected', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const diffPath = path.join(directory, 'diff.png')
    await fs.writeFile(baselinePath, png([[25, 50, 75, 255], [25, 50, 75, 255], [25, 50, 75, 255], [25, 50, 75, 255]]))
    await fs.writeFile(actualPath, png([[0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 255]]))

    const result = compareRenderedImages({ baselinePath, actualPath, diffPath, maxDifferentPixelRatio: 1 })
    assert.equal(result.passed, false)
    assert.equal(result.reason, 'black_frame')
    assert.equal(result.comparison.visiblePixels, 0)

    const transparentPath = path.join(directory, 'transparent.png')
    const transparentDiffPath = path.join(directory, 'transparent-diff.png')
    await fs.writeFile(transparentPath, png([[255, 255, 255, 0], [200, 200, 200, 0], [100, 100, 100, 0], [50, 50, 50, 0]]))
    const transparent = compareRenderedImages({ baselinePath, actualPath: transparentPath, diffPath: transparentDiffPath, maxDifferentPixelRatio: 1 })
    assert.equal(transparent.reason, 'black_frame')
    assert.equal(transparent.comparison.visiblePixels, 0)
  })
})

test('resource-pack visual checks can require a real before/after change', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'before.png')
    const actualPath = path.join(directory, 'after.png')
    const diffPath = path.join(directory, 'diff.png')
    const pixels = [[80, 90, 100, 255], [80, 90, 100, 255], [80, 90, 100, 255], [80, 90, 100, 255]]
    await fs.writeFile(baselinePath, png(pixels))
    await fs.writeFile(actualPath, png(pixels))

    const result = compareRenderedImages({ baselinePath, actualPath, diffPath, requireVisualChange: true })
    assert.equal(result.passed, false)
    assert.equal(result.reason, 'change_below_minimum')

    const changedPath = path.join(directory, 'after-changed.png')
    const changedDiffPath = path.join(directory, 'changed-diff.png')
    await fs.writeFile(changedPath, png([[80, 90, 100, 255], [80, 90, 100, 255], [200, 20, 30, 255], [80, 90, 100, 255]]))
    const changed = compareRenderedImages({ baselinePath, actualPath: changedPath, diffPath: changedDiffPath, requireVisualChange: true })
    assert.equal(changed.passed, true)
    assert.equal(changed.reason, 'matched')
  })
})

test('dimension mismatch produces a diagnostic diff artifact', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const diffPath = path.join(directory, 'diff.png')
    await fs.writeFile(baselinePath, png([[30, 40, 50, 255], [30, 40, 50, 255]], 2, 1))
    await fs.writeFile(actualPath, png([[30, 40, 50, 255]], 1, 1))

    const result = compareRenderedImages({ baselinePath, actualPath, diffPath })
    assert.equal(result.passed, false)
    assert.equal(result.reason, 'dimension_mismatch')
    assert.equal(result.diff.width, 2)
    assert.ok((await fs.stat(diffPath)).size > 30)
  })
})

test('new screenshots are never written over baseline or actual files', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    await fs.writeFile(baselinePath, png([[30, 40, 50, 255], [30, 40, 50, 255], [30, 40, 50, 255], [30, 40, 50, 255]]))
    await fs.writeFile(actualPath, png([[30, 40, 50, 255], [30, 40, 50, 255], [30, 40, 50, 255], [30, 40, 50, 255]]))
    const baselineBefore = await fs.readFile(baselinePath)
    const actualBefore = await fs.readFile(actualPath)

    assert.throws(() => compareRenderedImages({ baselinePath, actualPath, diffPath: baselinePath }), /paths must be distinct/)
    assert.deepEqual(await fs.readFile(baselinePath), baselineBefore)
    assert.deepEqual(await fs.readFile(actualPath), actualBefore)
  })
})

test('report paths cannot alias capture metadata', async () => {
  await withDirectory(async directory => {
    const baselinePath = path.join(directory, 'baseline.png')
    const actualPath = path.join(directory, 'actual.png')
    const metadataPath = path.join(directory, 'capture.json')
    const pixels = [[30, 40, 50, 255], [30, 40, 50, 255], [30, 40, 50, 255], [30, 40, 50, 255]]
    await fs.writeFile(baselinePath, png(pixels))
    await fs.writeFile(actualPath, png(pixels))
    await fs.writeFile(metadataPath, '{"keep":true}\n')

    assert.throws(() => compareRenderedImages({
      baselinePath,
      actualPath,
      diffPath: path.join(directory, 'diff.png'),
      reportPath: metadataPath,
      metadataPath
    }), /paths must be distinct/)
    assert.equal(await fs.readFile(metadataPath, 'utf8'), '{"keep":true}\n')
  })
})

test('impossible minimum and maximum difference thresholds are rejected', () => {
  assert.throws(() => compareRenderedImages({
    baselinePath: 'baseline.png',
    actualPath: 'actual.png',
    diffPath: 'diff.png',
    requireVisualChange: true,
    minDifferentPixelRatio: 0.5,
    maxDifferentPixelRatio: 0.1
  }), /minDifferentPixelRatio cannot exceed maxDifferentPixelRatio/)
})
