import { performance } from 'node:perf_hooks'
import { deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { encode } from 'jpeg-js'
import { readOrgProfileLogo } from '../../src/org-profile/org-profile-logo'
import { LOGO_JPEG, LOGO_PNG } from '../fixtures/org-profile-logo'

// Pass-through wrappers that record what reaches the JPEG decoder and the PNG inflater, so the tests
// below can pin the limits the validator hands them, not only the final yes or no.
const seen = vi.hoisted(() => ({
  decodes: [] as Array<{ options: Record<string, unknown>; error?: string }>,
  inflates: [] as Array<{ maxOutputLength?: number; error?: string; length?: number }>,
}))

vi.mock('jpeg-js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jpeg-js')>()
  const decode = ((data: Buffer, options?: Record<string, unknown>) => {
    const record: { options: Record<string, unknown>; error?: string } = { options: { ...options } }
    seen.decodes.push(record)
    try {
      return actual.decode(data, options)
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error)
      throw error
    }
  }) as typeof actual.decode
  return { ...actual, decode, default: { ...actual, decode } }
})

vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:zlib')>()
  const inflateSync = ((buffer: Buffer, options?: { maxOutputLength?: number }) => {
    const record: { maxOutputLength?: number; error?: string; length?: number } = { maxOutputLength: options?.maxOutputLength }
    seen.inflates.push(record)
    try {
      const raw = actual.inflateSync(buffer, options)
      record.length = raw.length
      return raw
    } catch (error) {
      record.error = (error as NodeJS.ErrnoException).code ?? String(error)
      throw error
    }
  }) as typeof actual.inflateSync
  return { ...actual, inflateSync, default: { ...actual, inflateSync } }
})

const u16 = (n: number) => Buffer.from([(n >> 8) & 255, n & 255])
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }
const segment = (code: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, code]), u16(body.length + 2), body])

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (~crc) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  return Buffer.concat([u32(data.length), body, u32(crc32(body))])
}

interface CraftedScan {
  /** Component ids the scan header names, repeats allowed. */
  ids: number[]
  spectralStart: number
  spectralEnd: number
  /** Successive approximation byte (Ah << 4 | Al); 0x10 = AC refinement, which walks every coefficient. */
  approximation: number
  entropyBytes: number
}

/**
 * A single-frame progressive JPEG, 512 x 512 (the size limit), with Huffman tables built so that zero
 * bytes of entropy data decode: the DC table's only code is a zero difference, the AC table's only
 * code is an end-of-band run of 16384 blocks. A few bytes per scan therefore make jpeg-js walk every
 * coefficient of every block the scan names. Adapted from the review probe for PR #7155.
 */
function craftedJpeg(frameIds: number[], scans: CraftedScan[], hv = 1): Buffer {
  const tables = Buffer.from([0x00, 1, ...new Array(15).fill(0), 0x00, 0x10, 1, ...new Array(15).fill(0), 0xe0])
  const frame = Buffer.from([8, ...u16(512), ...u16(512), frameIds.length, ...frameIds.flatMap((id) => [id, (hv << 4) | hv, 0])])
  // jpeg-js decodes four components only with an Adobe APP14 segment (transform 0: CMYK).
  const adobe = frameIds.length === 4 ? [segment(0xee, Buffer.from([0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0]))] : []
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...adobe,
    segment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    segment(0xc2, frame),
    segment(0xc4, tables),
    ...scans.map((scan) => Buffer.concat([
      segment(0xda, Buffer.from([scan.ids.length, ...scan.ids.flatMap((id) => [id, 0x00]), scan.spectralStart, scan.spectralEnd, scan.approximation])),
      Buffer.alloc(scan.entropyBytes),
    ])),
    Buffer.from([0xff, 0xd9]),
  ])
}

/** One refinement scan per component, repeated to fill `maxBytes` (the review's attack shape). */
function repeatedScans(ids: number[], spectralEnd: number, maxBytes: number, hv = 1): Buffer {
  // 512 x 512 = 4096 blocks per named component (more with padding at hv > 1), 16384 blocks per 15 bits.
  const blocks = ids.length * (Math.ceil(64 / hv) * hv) ** 2
  const scan: CraftedScan = { ids, spectralStart: 1, spectralEnd, approximation: 0x10, entropyBytes: Math.ceil(15 * Math.ceil(blocks / 16384) / 8) + 1 }
  const one = craftedJpeg([1], [scan], hv)
  const perScan = one.length - craftedJpeg([1], [], hv).length
  const count = Math.floor((maxBytes - (one.length - perScan)) / perScan)
  return craftedJpeg([1], new Array(count).fill(scan), hv)
}

function timed<T>(run: () => T): { result: T; ms: number } {
  const start = performance.now()
  const result = run()
  return { result, ms: performance.now() - start }
}

describe('enterprise logo image validation', () => {
  it.each([[LOGO_PNG, 'image/png'], [LOGO_JPEG, 'image/jpeg']])('detects the type and dimensions from the bytes', (encoded, type) => {
    expect(readOrgProfileLogo(encoded)).toMatchObject({
      ok: true, logo: { width: 16, height: 16, contentType: type, bytes: Buffer.from(encoded, 'base64'), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    })
  })

  it('accepts only canonical bounded base64', () => {
    for (const text of ['', LOGO_PNG + '\n', 'data:image/png;base64,' + LOGO_PNG, 'AB==']) {
      expect(readOrgProfileLogo(text)).toEqual({ ok: false, reason: 'invalid_base64' })
    }
    for (const length of [65537, 65538, 65539]) {
      expect(readOrgProfileLogo(Buffer.alloc(length).toString('base64'))).toEqual({ ok: false, reason: 'too_large' })
    }
    expect(readOrgProfileLogo(null)).toEqual({ ok: false, reason: 'not_string' })
  })

  it('accepts a PNG exactly 65536 bytes long', () => {
    const png = Buffer.from(LOGO_PNG, 'base64')
    // A tEXt chunk with keyword "A" and 65447 x's. The reference CRC was computed with Python zlib.
    const text = Buffer.from('A\0' + 'x'.repeat(65447), 'ascii')
    const header = Buffer.alloc(8)
    header.writeUInt32BE(text.length)
    header.write('tEXt', 4)
    const bytes = Buffer.concat([png.subarray(0, -12), header, text, Buffer.from('98034f3b', 'hex'), png.subarray(-12)])
    expect(bytes.length).toBe(65536)
    expect(readOrgProfileLogo(bytes.toString('base64')).ok).toBe(true)
  })

  it('requires PNG or JPEG image structure, image data and an end marker', () => {
    const png = Buffer.from(LOGO_PNG, 'base64')
    const jpeg = Buffer.from(LOGO_JPEG, 'base64')
    for (const bytes of [png.subarray(0, 33), png.subarray(0, -2), jpeg.subarray(0, -2), Buffer.from('GIF89a'), Buffer.from('<svg/>')]) {
      expect(readOrgProfileLogo(bytes.toString('base64'))).toEqual({ ok: false, reason: 'invalid_image' })
    }
    png[42] ^= 1
    expect(readOrgProfileLogo(png.toString('base64'))).toEqual({ ok: false, reason: 'invalid_image' })
  })

  it('rejects a complete two-frame synthetic APNG', () => {
    const animated = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAAQAAAAEAAAAAAAAAAAAAIAGQAAOoao3AAAAA5JREFUeJxjYBgFDEgAAAEQAAFa6eLFAAAAGmZjVEwAAAABAAAAEAAAABAAAAAAAAAAAAACABkAAKH1QggAAAAWZmRBVAAAAAJ4nGNsYEAFTGj8ESYAAJmQAKA9NkckAAAAAElFTkSuQmCC'
    expect(readOrgProfileLogo(animated)).toEqual({ ok: false, reason: 'invalid_image' })
  })

  it('requires decodable JPEG pixels even when the dimensions and scan boundaries are intact', () => {
    const jpeg = Buffer.from(LOGO_JPEG, 'base64')
    const start = jpeg.indexOf(Buffer.from([255, 219]))
    const end = start + 2 + jpeg.readUInt16BE(start + 2)
    const missingQuantizationTable = Buffer.concat([jpeg.subarray(0, start), jpeg.subarray(end)])
    expect(readOrgProfileLogo(missingQuantizationTable.toString('base64'))).toEqual({ ok: false, reason: 'invalid_image' })
  })

  it('decodes a static JPEG at the maximum permitted width and height', () => {
    const jpeg = encode({ width: 512, height: 512, data: Buffer.alloc(512 * 512 * 4, 127) }, 75)
    expect(readOrgProfileLogo(jpeg.data.toString('base64'))).toMatchObject({ ok: true, logo: { width: 512, height: 512 } })
  })

  it.each([0, 15, 513])('bounds both PNG and JPEG dimensions', (extent) => {
    const png = Buffer.from(LOGO_PNG, 'base64')
    const jpeg = Buffer.from(LOGO_JPEG, 'base64')
    png.writeUInt32BE(extent, 20)
    jpeg.writeUInt16BE(extent, jpeg.indexOf(Buffer.from([255, 192])) + 7)
    for (const image of [png, jpeg]) {
      expect(readOrgProfileLogo(image.toString('base64'))).toEqual({ ok: false, reason: 'invalid_dimensions' })
    }
  })
})

// The validator runs synchronously on the request path of a single backend process, so its cost must
// stay small for any 64 KiB input. Bounds are generous (1 s) so a slow CI runner does not flake; before
// the scan checks, the first case took about 3.5 s and the 2 KiB 255-component cases up to 17.5 s.
describe('enterprise logo validation cost', () => {
  const ac = (ids: number[], spectralStart = 1, spectralEnd = 63): CraftedScan => ({ ids, spectralStart, spectralEnd, approximation: 0x10, entropyBytes: 3 })
  const dc = (ids: number[]): CraftedScan => ({ ids, spectralStart: 0, spectralEnd: 0, approximation: 0, entropyBytes: ids.length * 512 + 1 })
  const cmyk = [1, 2, 3, 4]
  /** 32 scans: one DC scan naming all four components, then 31 single-component AC scans to coefficient 63. */
  const atLimit = (scans: number) => [dc(cmyk), ...Array.from({ length: scans - 1 }, (_, index) => ac([cmyk[index % 4]]))]

  it.each([
    ['in-spec scans past the scan cap, filling 64 KiB', () => repeatedScans([1], 63, 65536)],
    ['one scan past the cap at every other bound', () => craftedJpeg(cmyk, atLimit(33))],
    ['spectral end past 63', () => repeatedScans([1], 255, 2048)],
    ['255 components named in one scan', () => repeatedScans(new Array(255).fill(1), 63, 2048)],
    ['255 components and spectral end 255', () => repeatedScans(new Array(255).fill(1), 255, 2048)],
    ['255 components, spectral end 255 and 15 x 15 sampling', () => repeatedScans(new Array(255).fill(1), 255, 2048, 15)],
    ['one component named four times in one scan', () => repeatedScans([1, 1, 1, 1], 63, 716)],
    ['a component the frame does not declare', () => craftedJpeg([1], [ac([2])])],
    ['spectral start after spectral end', () => craftedJpeg([1], [ac([1], 10, 5)])],
    ['an AC scan naming two components', () => craftedJpeg([1, 2], [ac([1, 2])])],
  ])('refuses a JPEG with %s before decoding it', (_label, build) => {
    const bytes = build()
    expect(bytes.length).toBeLessThanOrEqual(65536)
    seen.decodes.length = 0
    const { result, ms } = timed(() => readOrgProfileLogo(bytes.toString('base64')))
    expect(result).toEqual({ ok: false, reason: 'invalid_image' })
    expect(seen.decodes).toHaveLength(0)
    expect(ms).toBeLessThan(1000)
  })

  it('accepts and decodes a JPEG at every scan bound: 32 scans, four components, spectral end 63', () => {
    const bytes = craftedJpeg(cmyk, atLimit(32))
    seen.decodes.length = 0
    const { result, ms } = timed(() => readOrgProfileLogo(bytes.toString('base64')))
    expect(result).toMatchObject({ ok: true, logo: { width: 512, height: 512, contentType: 'image/jpeg' } })
    expect(seen.decodes).toHaveLength(1)
    expect(ms).toBeLessThan(1000)
  })

  it('hands the decoder its pixel and memory limits with strict decoding', () => {
    seen.decodes.length = 0
    expect(readOrgProfileLogo(LOGO_JPEG).ok).toBe(true)
    expect(seen.decodes).toHaveLength(1)
    expect(seen.decodes[0].options).toMatchObject({ maxResolutionInMP: 512 * 512 / 1_000_000, maxMemoryUsageInMB: 32, tolerantDecoding: false })
  })

  it('stops a 255-component frame at the decoder memory limit', () => {
    // 883 bytes. Without the limit jpeg-js allocates about 383 MiB of blocks before it fails.
    const components = Array.from({ length: 255 }, (_, index) => [index + 1, 0x11, 0]).flat()
    const bytes = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      segment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
      segment(0xc2, Buffer.from([8, ...u16(512), ...u16(512), 255, ...components])),
      segment(0xc4, Buffer.from([0x10, 1, ...new Array(15).fill(0), 0xe0])),
      segment(0xda, Buffer.from([1, 1, 0x00, 1, 63, 0x10])), Buffer.alloc(3),
      Buffer.from([0xff, 0xd9]),
    ])
    expect(bytes.length).toBe(883)
    seen.decodes.length = 0
    expect(readOrgProfileLogo(bytes.toString('base64'))).toEqual({ ok: false, reason: 'invalid_image' })
    expect(seen.decodes).toHaveLength(1)
    expect(seen.decodes[0].error).toMatch(/maxMemoryUsageInMB limit exceeded/)
  })

  it('stops a PNG decompression bomb at the advertised raster size', () => {
    // 512 x 512 RGBA at 16 bits, the largest raster allowed, with 48 MiB of zeros behind the header.
    const raster = 512 * (1 + 512 * 8)
    const header = Buffer.concat([u32(512), u32(512), Buffer.from([16, 6, 0, 0, 0])])
    const bomb = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(Buffer.alloc(48 * 1024 * 1024), { level: 9 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    expect(bomb.length).toBeLessThanOrEqual(65536)
    seen.inflates.length = 0
    expect(readOrgProfileLogo(bomb.toString('base64'))).toEqual({ ok: false, reason: 'invalid_image' })
    expect(seen.inflates).toEqual([{ maxOutputLength: raster, error: 'ERR_BUFFER_TOO_LARGE' }])
  })
})
