'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_PIXELS = 8_294_400
const MAX_PNG_BYTES = 64 * 1024 * 1024

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < table.length; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32 (buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk (type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const payload = Buffer.concat([typeBuffer, data])
  const result = Buffer.allocUnsafe(12 + data.length)
  result.writeUInt32BE(data.length, 0)
  payload.copy(result, 4)
  result.writeUInt32BE(crc32(payload), 8 + data.length)
  return result
}

function encodeRgbaPng (width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) {
    throw new Error('PNG dimensions are outside the supported range')
  }
  if (!Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) throw new Error('RGBA buffer length does not match PNG dimensions')
  const stride = width * 4
  const raw = Buffer.allocUnsafe(height * (stride + 1))
  for (let row = 0; row < height; row++) {
    const outputOffset = row * (stride + 1)
    raw[outputOffset] = 0
    rgba.copy(raw, outputOffset + 1, row * stride, (row + 1) * stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function decodePng (buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < PNG_SIGNATURE.length || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('input is not a PNG file')
  }

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let interlace = -1
  let palette = null
  let transparency = null
  const imageData = []
  let sawHeader = false
  let sawEnd = false
  let offset = 8

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    if (length > buffer.length - offset - 12) throw new Error('PNG chunk exceeds the input length')
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = buffer.readUInt32BE(offset + 8 + length)
    if (crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== expectedCrc) throw new Error(`invalid PNG ${type} checksum`)
    offset += 12 + length

    if (type === 'IHDR') {
      if (sawHeader || length !== 13) throw new Error('invalid PNG header')
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
      sawHeader = true
      if (width < 1 || height < 1 || width * height > MAX_PIXELS) throw new Error('PNG dimensions are outside the supported range')
      if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth: ${bitDepth}`)
      if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`unsupported PNG color type: ${colorType}`)
      if (interlace !== 0) throw new Error('interlaced PNG screenshots are unsupported')
    } else if (type === 'PLTE') {
      palette = Buffer.from(data)
    } else if (type === 'tRNS') {
      transparency = Buffer.from(data)
    } else if (type === 'IDAT') {
      imageData.push(data)
    } else if (type === 'IEND') {
      sawEnd = true
      break
    }
  }

  if (!sawHeader || !sawEnd || imageData.length === 0) throw new Error('PNG is missing required chunks')
  if (colorType === 3 && (!palette || palette.length % 3 !== 0)) throw new Error('indexed PNG is missing a valid palette')

  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[colorType]
  const bytesPerPixel = channels
  const stride = width * channels
  const inflated = zlib.inflateSync(Buffer.concat(imageData), { maxOutputLength: height * (stride + 1) })
  if (inflated.length !== height * (stride + 1)) throw new Error('PNG pixel data length does not match its dimensions')

  const decoded = Buffer.allocUnsafe(height * stride)
  for (let row = 0; row < height; row++) {
    const sourceOffset = row * (stride + 1)
    const filter = inflated[sourceOffset]
    if (filter > 4) throw new Error(`unsupported PNG filter: ${filter}`)
    const rowOffset = row * stride
    const previousOffset = rowOffset - stride
    for (let column = 0; column < stride; column++) {
      const raw = inflated[sourceOffset + 1 + column]
      const left = column >= bytesPerPixel ? decoded[rowOffset + column - bytesPerPixel] : 0
      const up = row > 0 ? decoded[previousOffset + column] : 0
      const upperLeft = row > 0 && column >= bytesPerPixel ? decoded[previousOffset + column - bytesPerPixel] : 0
      let predictor = 0
      if (filter === 1) predictor = left
      if (filter === 2) predictor = up
      if (filter === 3) predictor = Math.floor((left + up) / 2)
      if (filter === 4) predictor = paeth(left, up, upperLeft)
      decoded[rowOffset + column] = (raw + predictor) & 0xff
    }
  }

  const rgba = Buffer.allocUnsafe(width * height * 4)
  for (let pixel = 0; pixel < width * height; pixel++) {
    const source = pixel * channels
    const target = pixel * 4
    if (colorType === 6) {
      decoded.copy(rgba, target, source, source + 4)
    } else if (colorType === 2) {
      rgba[target] = decoded[source]
      rgba[target + 1] = decoded[source + 1]
      rgba[target + 2] = decoded[source + 2]
      const transparent = transparency && transparency.length === 6 &&
        transparency.readUInt16BE(0) === decoded[source] &&
        transparency.readUInt16BE(2) === decoded[source + 1] &&
        transparency.readUInt16BE(4) === decoded[source + 2]
      rgba[target + 3] = transparent ? 0 : 255
    } else if (colorType === 0) {
      rgba[target] = decoded[source]
      rgba[target + 1] = decoded[source]
      rgba[target + 2] = decoded[source]
      rgba[target + 3] = transparency && transparency.length === 2 && transparency.readUInt16BE(0) === decoded[source] ? 0 : 255
    } else if (colorType === 4) {
      rgba[target] = decoded[source]
      rgba[target + 1] = decoded[source]
      rgba[target + 2] = decoded[source]
      rgba[target + 3] = decoded[source + 1]
    } else {
      const paletteIndex = decoded[source]
      const paletteOffset = paletteIndex * 3
      if (paletteOffset + 2 >= palette.length) throw new Error('PNG palette index is out of range')
      rgba[target] = palette[paletteOffset]
      rgba[target + 1] = palette[paletteOffset + 1]
      rgba[target + 2] = palette[paletteOffset + 2]
      rgba[target + 3] = transparency && paletteIndex < transparency.length ? transparency[paletteIndex] : 255
    }
  }

  return { width, height, rgba }
}

function paeth (a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

function sha256 (buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function readPng (filePath) {
  const stat = fs.statSync(filePath)
  if (!stat.isFile() || stat.size > MAX_PNG_BYTES) throw new Error(`PNG input is not a regular file or exceeds ${MAX_PNG_BYTES} bytes`)
  const contents = fs.readFileSync(filePath)
  return { ...decodePng(contents), contents, sha256: sha256(contents) }
}

function assertIntegerOption (value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`)
}

function compareRenderedImages (options) {
  const requireVisualChange = options.requireVisualChange ?? false
  const settings = {
    pixelTolerance: options.pixelTolerance ?? 0,
    maxDifferentPixelRatio: options.maxDifferentPixelRatio ?? (requireVisualChange ? 1 : 0),
    minDifferentPixelRatio: options.minDifferentPixelRatio ?? (requireVisualChange ? 0.001 : 0),
    minVisibleLuma: options.minVisibleLuma ?? 3,
    requireVisualChange
  }
  assertIntegerOption(settings.pixelTolerance, 'pixelTolerance', 0, 255)
  assertIntegerOption(settings.minVisibleLuma, 'minVisibleLuma', 0, 255)
  for (const name of ['maxDifferentPixelRatio', 'minDifferentPixelRatio']) {
    if (!Number.isFinite(settings[name]) || settings[name] < 0 || settings[name] > 1) throw new Error(`${name} must be between 0 and 1`)
  }
  if (settings.minDifferentPixelRatio > settings.maxDifferentPixelRatio) {
    throw new Error('minDifferentPixelRatio cannot exceed maxDifferentPixelRatio')
  }

  const baselinePath = path.resolve(options.baselinePath || '')
  const actualPath = path.resolve(options.actualPath || '')
  const diffPath = options.diffPath ? path.resolve(options.diffPath) : ''
  const reportPath = options.reportPath ? path.resolve(options.reportPath) : (diffPath ? `${diffPath}.json` : '')
  if (!options.baselinePath || !options.actualPath || !options.diffPath) throw new Error('baselinePath, actualPath, and diffPath are required')
  const paths = [
    ['baseline', baselinePath],
    ['actual', actualPath],
    ['diff', diffPath],
    ...(reportPath ? [['report', reportPath]] : []),
    ...(options.maskPath ? [['mask', path.resolve(options.maskPath)]] : []),
    ...(options.metadataPath ? [['metadata', path.resolve(options.metadataPath)]] : [])
  ]
  const pathKeys = paths.map(([, value]) => canonicalPathKey(value))
  if (new Set(pathKeys).size !== pathKeys.length) throw new Error('baseline, actual, mask, metadata, diff, and report paths must be distinct')

  const report = {
    schemaVersion: 1,
    passed: false,
    reason: null,
    paths: { baseline: baselinePath, actual: actualPath, diff: diffPath, report: reportPath || null },
    settings,
    capture: { freshness: 'not-configured' }
  }
  let baseline
  let actual
  let mask
  try {
    baseline = readPng(baselinePath)
    actual = readPng(actualPath)
    report.baseline = { width: baseline.width, height: baseline.height, sha256: baseline.sha256 }
    report.actual = { width: actual.width, height: actual.height, sha256: actual.sha256 }
    if (baseline.width !== actual.width || baseline.height !== actual.height) {
      report.reason = 'dimension_mismatch'
      report.expectedDimensions = { width: baseline.width, height: baseline.height }
      report.actualDimensions = { width: actual.width, height: actual.height }
      const diagnostic = makeDimensionDiagnostic(baseline, actual)
      writeDiff(diffPath, diagnostic.width, diagnostic.height, diagnostic.rgba, report)
      return finishReport(report, reportPath)
    }
    if ((options.expectedWidth !== undefined && baseline.width !== options.expectedWidth) ||
      (options.expectedHeight !== undefined && baseline.height !== options.expectedHeight)) {
      report.reason = 'unexpected_dimensions'
      report.expectedDimensions = { width: options.expectedWidth ?? baseline.width, height: options.expectedHeight ?? baseline.height }
      report.actualDimensions = { width: baseline.width, height: baseline.height }
    }
    if (options.maskPath) {
      mask = readPng(path.resolve(options.maskPath))
      if (mask.width !== baseline.width || mask.height !== baseline.height) {
        report.reason = 'mask_dimension_mismatch'
        mask = null
      } else {
        report.mask = { width: mask.width, height: mask.height, sha256: mask.sha256, rule: 'white pixels participate; black or transparent pixels are ignored' }
      }
    }

    checkFreshness(options, actual, report)

    const pixelCount = baseline.width * baseline.height
    const diff = Buffer.alloc(pixelCount * 4)
    let includedPixels = 0
    let changedPixels = 0
    let maxChannelDelta = 0
    let visiblePixels = 0
    for (let pixel = 0; pixel < pixelCount; pixel++) {
      const offset = pixel * 4
      const maskLuma = mask ? Math.round(mask.rgba[offset] * 0.2126 + mask.rgba[offset + 1] * 0.7152 + mask.rgba[offset + 2] * 0.0722) : 255
      const included = !mask || (mask.rgba[offset + 3] > 0 && maskLuma >= 128)
      if (!included) {
        diff[offset + 3] = 0
        continue
      }
      includedPixels++
      const r = actual.rgba[offset]
      const g = actual.rgba[offset + 1]
      const b = actual.rgba[offset + 2]
      if (actual.rgba[offset + 3] > 0 && Math.max(r, g, b) > settings.minVisibleLuma) visiblePixels++
      let changed = false
      for (let channel = 0; channel < 4; channel++) {
        const delta = Math.abs(actual.rgba[offset + channel] - baseline.rgba[offset + channel])
        if (delta > maxChannelDelta) maxChannelDelta = delta
        if (delta > settings.pixelTolerance) changed = true
      }
      if (changed) {
        changedPixels++
        diff[offset] = 255
        diff[offset + 1] = 0
        diff[offset + 2] = 255
        diff[offset + 3] = 255
      } else {
        diff[offset] = 32
        diff[offset + 1] = 32
        diff[offset + 2] = 32
        diff[offset + 3] = 255
      }
    }

    const ratio = includedPixels === 0 ? 0 : changedPixels / includedPixels
    const common = { includedPixels, changedPixels, differentPixelRatio: ratio, maxChannelDelta, visiblePixels }
    report.comparison = common
    const failures = report.reason && report.reason !== 'matched' ? [report.reason] : []
    if (includedPixels === 0) failures.push('empty_mask')
    if (visiblePixels === 0) failures.push('black_frame')
    if (ratio > settings.maxDifferentPixelRatio) failures.push('difference_exceeded')
    if (settings.requireVisualChange && ratio < settings.minDifferentPixelRatio) failures.push('change_below_minimum')
    report.reason = failures[0] || 'matched'
    report.passed = failures.length === 0
    writeDiff(diffPath, baseline.width, baseline.height, diff, report)
    return finishReport(report, reportPath)
  } catch (error) {
    report.passed = false
    if (!report.reason || report.reason === 'matched') report.reason = 'output_or_input_error'
    report.error = error.message
    return finishReport(report, reportPath)
  }
}

function canonicalPathKey (filePath) {
  const absolute = path.resolve(filePath)
  let existing = absolute
  const suffix = []
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) break
    suffix.unshift(path.basename(existing))
    existing = parent
  }
  const canonical = path.resolve(fs.existsSync(existing) ? fs.realpathSync(existing) : existing, ...suffix)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

function makeDimensionDiagnostic (baseline, actual) {
  const width = Math.max(baseline.width, actual.width)
  const height = Math.max(baseline.height, actual.height)
  if (width * height > MAX_PIXELS) throw new Error('dimension diagnostic exceeds the supported pixel limit')
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      const inBaseline = x < baseline.width && y < baseline.height
      const inActual = x < actual.width && y < actual.height
      if (!inBaseline && inActual) {
        rgba[offset] = 255
        rgba[offset + 1] = 255
        rgba[offset + 2] = 0
      } else if (inBaseline && !inActual) {
        rgba[offset] = 0
        rgba[offset + 1] = 255
        rgba[offset + 2] = 255
      } else {
        const baselineOffset = (y * baseline.width + x) * 4
        const actualOffset = (y * actual.width + x) * 4
        const changed = [0, 1, 2, 3].some(channel => baseline.rgba[baselineOffset + channel] !== actual.rgba[actualOffset + channel])
        if (changed) {
          rgba[offset] = 255
          rgba[offset + 2] = 255
        } else {
          rgba[offset] = 32
          rgba[offset + 1] = 32
          rgba[offset + 2] = 32
        }
      }
      rgba[offset + 3] = 255
    }
  }
  return { width, height, rgba }
}

function writeDiff (diffPath, width, height, rgba, report) {
  const output = encodeRgbaPng(width, height, rgba)
  fs.mkdirSync(path.dirname(diffPath), { recursive: true })
  fs.writeFileSync(diffPath, output, { flag: 'wx' })
  report.diff = { path: diffPath, width, height, sha256: sha256(output) }
}

function checkFreshness (options, actual, report) {
  const repeated = (options.previousCaptureHashes || []).includes(actual.sha256)
  if (repeated) {
    report.capture = { freshness: 'stale', reason: 'actual screenshot hash was already used by a previous capture' }
    report.reason = 'stale_capture'
    return
  }

  if (!options.metadataPath) return
  let metadata
  try {
    metadata = JSON.parse(fs.readFileSync(path.resolve(options.metadataPath), 'utf8'))
  } catch {
    report.capture = { freshness: 'invalid', reason: 'sidecar is missing or not valid JSON' }
    report.reason = 'capture_metadata_invalid'
    return
  }
  const metadataHash = metadata.sha256 || metadata.imageSha256
  if (typeof metadataHash !== 'string' || metadataHash !== actual.sha256) {
    report.capture = { freshness: 'invalid', reason: 'sidecar SHA-256 does not match the actual PNG' }
    report.reason = 'capture_metadata_mismatch'
    return
  }
  const capturedAt = Date.parse(metadata.capturedAt)
  if (!Number.isFinite(capturedAt)) {
    report.capture = { freshness: 'invalid', reason: 'sidecar capturedAt is missing or invalid' }
    report.reason = 'capture_metadata_invalid'
    return
  }
  if (options.expectedClientId && metadata.clientId !== options.expectedClientId) {
    report.capture = { freshness: 'invalid', reason: 'sidecar clientId does not match the requested client' }
    report.reason = 'capture_client_mismatch'
    return
  }
  if (options.expectedScenarioId && metadata.scenarioId !== options.expectedScenarioId) {
    report.capture = { freshness: 'invalid', reason: 'sidecar scenarioId does not match the requested scenario' }
    report.reason = 'capture_scenario_mismatch'
    return
  }
  if (options.capturedAfter) {
    const threshold = Date.parse(options.capturedAfter)
    if (!Number.isFinite(threshold)) throw new Error('capturedAfter must be a valid date or ISO timestamp')
    if (capturedAt < threshold) {
      report.capture = { freshness: 'stale', capturedAt: metadata.capturedAt, capturedAfter: options.capturedAfter }
      report.reason = 'stale_capture'
      return
    }
  }
  report.capture = { freshness: 'verified', capturedAt: metadata.capturedAt, clientId: metadata.clientId || null, scenarioId: metadata.scenarioId || null }
}

function finishReport (report, reportPath) {
  if (reportPath) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true })
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
  }
  return report
}

function parseCli (args) {
  const options = {}
  for (let index = 0; index < args.length; index++) {
    const name = args[index]
    if (!name.startsWith('--')) throw new Error(`unexpected argument: ${name}`)
    const key = name.slice(2)
    const value = args[++index]
    if (value === undefined) throw new Error(`missing value for ${name}`)
    const map = {
      baseline: 'baselinePath',
      actual: 'actualPath',
      diff: 'diffPath',
      report: 'reportPath',
      mask: 'maskPath',
      metadata: 'metadataPath',
      'client-id': 'expectedClientId',
      'scenario-id': 'expectedScenarioId',
      'captured-after': 'capturedAfter',
      tolerance: 'pixelTolerance',
      'max-difference': 'maxDifferentPixelRatio',
      'min-change': 'minDifferentPixelRatio',
      'require-change': 'requireVisualChange'
    }
    const option = map[key]
    if (!option) throw new Error(`unknown option: ${name}`)
    options[option] = ['pixelTolerance'].includes(option) ? Number(value) : ['maxDifferentPixelRatio', 'minDifferentPixelRatio'].includes(option) ? Number(value) : option === 'requireVisualChange' ? value === 'true' : value
  }
  return options
}

if (require.main === module) {
  try {
    const report = compareRenderedImages(parseCli(process.argv.slice(2)))
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!report.passed) process.exitCode = 1
  } catch (error) {
    process.stderr.write(`rendered-image-compare: ${error.message}\n`)
    process.exitCode = 2
  }
}

module.exports = { compareRenderedImages, decodePng, encodeRgbaPng }
