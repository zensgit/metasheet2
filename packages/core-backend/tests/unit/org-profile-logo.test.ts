import { describe, expect, it } from 'vitest'
import { encode } from 'jpeg-js'
import { readOrgProfileLogo } from '../../src/org-profile/org-profile-logo'
import { LOGO_JPEG, LOGO_PNG } from '../fixtures/org-profile-logo'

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
