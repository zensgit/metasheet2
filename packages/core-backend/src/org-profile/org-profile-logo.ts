import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { decode as decodeJpeg } from 'jpeg-js'
import { sniffImageContentType } from '../services/imageMagicBytes'

const MAX_BYTES = 65536
const MAX_BASE64 = Math.ceil(MAX_BYTES / 3) * 4
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

interface Dimensions {
  width: number
  height: number
}
export interface OrgProfileLogo extends Dimensions {
  contentType: 'image/png' | 'image/jpeg'
  bytes: Buffer
  sha256: string
}
type Result = { ok: true; logo: OrgProfileLogo } | { ok: false; reason: 'not_string' | 'too_large' | 'invalid_base64' | 'invalid_image' | 'invalid_dimensions' }

function supportedSize({ width, height }: Dimensions): boolean {
  return width >= 16 && width <= 512 && height >= 16 && height <= 512
}

// PNG stores the CRC of each chunk's type and data, in network byte order.
function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (~crc) >>> 0
}

const PNG_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
}
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]

function pngDimensions(bytes: Buffer): Dimensions | null {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null
  const size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  if (!supportedSize(size)) return size
  const depth = bytes[24]
  const color = bytes[25]
  const interlace = bytes[28]
  if (!PNG_DEPTHS[color]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || interlace > 1) return null
  const compressed: Buffer[] = []
  let palette = false
  let end = false
  let pastData = false
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos)
    const next = pos + 12 + length
    if (next > bytes.length) return null
    const chunk = bytes.toString('latin1', pos + 4, pos + 8)
    if (['acTL', 'fcTL', 'fdAT'].includes(chunk)) return null
    if (!/^[a-zA-Z]{4}$/.test(chunk) || (chunk[0] === chunk[0].toUpperCase() && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(chunk))) return null
    if (crc32(bytes.subarray(pos + 4, next - 4)) !== bytes.readUInt32BE(next - 4)) return null
    if (chunk === 'IHDR' && pos !== 8) return null
    if (chunk === 'PLTE') {
      if (palette || compressed.length || !length || length > 768 || length % 3 || color === 0 || color === 4) return null
      if (color === 3 && length > 3 * 2 ** depth) return null
      palette = true
    }
    if (chunk === 'IDAT') {
      if (pastData || (color === 3 && !palette)) return null
      compressed.push(bytes.subarray(pos + 8, next - 4))
    } else if (compressed.length) pastData = true
    if (chunk === 'IEND') {
      end = length === 0 && next === bytes.length
      break
    }
    pos = next
  }
  if (!end || !compressed.length) return null
  // Each scanline starts with a filter byte. Bound decompression to exactly the advertised raster.
  const rows: number[] = []
  for (const [x, y, stepX, stepY] of interlace ? ADAM7 : [[0, 0, 1, 1]]) {
    const pixels = Math.ceil((size.width - x) / stepX)
    if (pixels <= 0) continue
    const stride = 1 + Math.ceil(pixels * depth * PNG_CHANNELS[color] / 8)
    for (let row = y; row < size.height; row += stepY) rows.push(stride)
  }
  const expected = rows.reduce((sum, stride) => sum + stride, 0)
  try {
    const raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected })
    if (raw.length !== expected) return null
    let start = 0
    for (const stride of rows) {
      if (raw[start] > 4) return null
      start += stride
    }
    return size
  } catch {
    return null
  }
}

// jpeg-js walks every block of every component a scan names, once per scan, and bounds neither the scan
// count nor the scan header, so a 64 KiB file could hold the event loop for minutes. libjpeg's standard
// progressive script writes 6, 10 or 18 scans (gray, YCbCr, CMYK); the web client re-encodes to one scan.
const MAX_JPEG_SCANS = 32

// Refuse scan headers no conforming encoder writes (ITU T.81 B.2.3, G.1.1.1.1): 1 to 4 distinct frame
// components, spectral start <= end <= 63, and one component in a scan that starts after the DC coefficient.
function saneJpegScan(bytes: Buffer, pos: number, next: number, frameComponents: ReadonlySet<number>): boolean {
  const count = bytes[pos + 2]
  if (count < 1 || count > 4) return false
  const named = new Set<number>()
  for (let i = 0; i < count; i++) {
    const id = bytes[pos + 3 + 2 * i]
    if (!frameComponents.has(id) || named.has(id)) return false
    named.add(id)
  }
  const spectralStart = bytes[next - 3]
  const spectralEnd = bytes[next - 2]
  return spectralStart <= spectralEnd && spectralEnd <= 63 && (spectralStart === 0 || count === 1)
}

// Walk the JPEG's length-delimited segments and entropy scans, including progressive multi-scan JPEGs.
function jpegDimensions(bytes: Buffer): Dimensions | null {
  let size: Dimensions | null = null
  let frameComponents: Set<number> | null = null
  let pos = 2
  let hasScan = false
  let scans = 0
  while (pos < bytes.length) {
    if (bytes[pos++] !== 0xff) return null
    while (bytes[pos] === 0xff) pos++
    const marker = bytes[pos++]
    if (marker === 0xd9) {
      if (!hasScan || !size || pos !== bytes.length) return null
      try {
        // First check each frame extent, then require its entropy stream to produce the requested pixels.
        const image = decodeJpeg(bytes, {
          useTArray: true, formatAsRGBA: false, tolerantDecoding: false,
          maxResolutionInMP: 512 * 512 / 1_000_000, maxMemoryUsageInMB: 32,
        })
        return image.width === size.width && image.height === size.height ? size : null
      } catch {
        return null
      }
    }
    if (marker === 0xd8 || marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7) || pos + 2 > bytes.length) return null
    const length = bytes.readUInt16BE(pos)
    const next = pos + length
    if (length < 2 || next > bytes.length) return null
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (isFrame) {
      if (size || length < 11 || length !== 8 + 3 * bytes[pos + 7]) return null
      size = { width: bytes.readUInt16BE(pos + 5), height: bytes.readUInt16BE(pos + 3) }
      if (!supportedSize(size)) return size
      frameComponents = new Set()
      for (let i = 0; i < bytes[pos + 7]; i++) frameComponents.add(bytes[pos + 8 + 3 * i])
    }
    if (marker !== 0xda) {
      pos = next
      continue
    }
    if (!size || !frameComponents || length < 8 || length !== 6 + 2 * bytes[pos + 2]) return null
    if (!saneJpegScan(bytes, pos, next, frameComponents) || ++scans > MAX_JPEG_SCANS) return null
    pos = next
    while (pos < bytes.length) {
      const boundary = bytes.indexOf(0xff, pos)
      if (boundary < 0) return null
      let code = boundary + 1
      while (bytes[code] === 0xff) code++
      if (bytes[code] !== 0 && !(bytes[code] >= 0xd0 && bytes[code] <= 0xd7)) {
        if (boundary === next) return null
        pos = boundary
        break
      }
      pos = code + 1
    }
    hasScan = true
  }
  return null
}

export function readOrgProfileLogo(value: unknown): Result {
  if (typeof value !== 'string') return { ok: false, reason: 'not_string' }
  if (value.length > MAX_BASE64) return { ok: false, reason: 'too_large' }
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.toString('base64') !== value) return { ok: false, reason: 'invalid_base64' }
  if (bytes.length > MAX_BYTES) return { ok: false, reason: 'too_large' }
  const contentType = sniffImageContentType(bytes)
  if (contentType !== 'image/png' && contentType !== 'image/jpeg') return { ok: false, reason: 'invalid_image' }
  const size = contentType === 'image/png' ? pngDimensions(bytes) : jpegDimensions(bytes)
  if (!size) return { ok: false, reason: 'invalid_image' }
  if (!supportedSize(size)) return { ok: false, reason: 'invalid_dimensions' }
  return { ok: true, logo: { ...size, bytes, contentType, sha256: createHash('sha256').update(bytes).digest('hex') } }
}

export function logoDataUrl(contentType: OrgProfileLogo['contentType'], bytes: Buffer): string {
  return `data:${contentType};base64,${bytes.toString('base64')}`
}
