import { afterEach, describe, expect, it, vi } from 'vitest'
import { orgLogoDataUrl, prepareOrgLogo } from '../src/utils/orgLogo'

// Real, synthetic images: a translucent 512×32 PNG and a 32×512 grayscale JPEG.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAAgCAYAAABkS8DlAAAAjUlEQVR42u3WMQEAMAjAsDFlkzIpSEMaGrhJJPRq5Kt/AIBVrgQAYAAAAAMAABgAAMAAAAAGAAAwAACAAQAADAAAYAAAAAMAABgAAMAAAAAGAAAwAACAAQAADAAAYAAAwAAAAAYAADAAAIABAAAMAABgAAAAAwAAGAAAwAAAAAYAADAAAIABAAAMAAAw11lvAiBYQtukAAAAAElFTkSuQmCC'
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAIAACABAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/9k='
const pngUrl = `data:image/png;base64,${png}`
const jpegUrl = `data:image/jpeg;base64,${jpeg}`

function fileFrom(base64: string, type = 'application/octet-stream') {
  return new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], 'logo', { type })
}

function pngWithDimensions(width: number, height: number) {
  const bytes = Buffer.from(png, 'base64')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes.toString('base64')
}

function jpegUrlOfSize(size: number) {
  const bytes = Buffer.from(jpeg, 'base64')
  // A COM segment keeps the JPEG valid at the exact byte boundary.
  const comment = Buffer.alloc(size - bytes.length, 0x78)
  comment.writeUInt16BE(0xfffe, 0)
  comment.writeUInt16BE(comment.length - 2, 2)
  const padded = Buffer.concat([bytes.subarray(0, 2), comment, bytes.subarray(2)])
  return `data:image/jpeg;base64,${padded.toString('base64')}`
}

function browserImage(width: number, height: number, result: string) {
  const objectUrl = 'blob:synthetic-logo'
  const decode = vi.fn().mockResolvedValue(undefined)
  const removeAttribute = vi.fn()
  class TestImage {
    naturalWidth = width
    naturalHeight = height
    decode = decode
    removeAttribute = removeAttribute
  }
  const createObjectURL = vi.fn(() => objectUrl)
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('Image', TestImage)
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = createObjectURL
    static revokeObjectURL = revokeObjectURL
  })
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
  const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(result)
  return { createObjectURL, revokeObjectURL, decode, removeAttribute, drawImage, toDataURL, objectUrl }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('orgLogoDataUrl', () => {
  it('accepts canonical PNG and JPEG payloads and checks the decoded byte limit', () => {
    expect(orgLogoDataUrl(pngUrl)).toBe(pngUrl)
    expect(orgLogoDataUrl(jpegUrl)).toBe(jpegUrl)
    const atLimit = jpegUrlOfSize(65536)
    expect(orgLogoDataUrl(atLimit)).toBe(atLimit)
    expect(orgLogoDataUrl(jpegUrlOfSize(65537))).toBeNull()
    expect(orgLogoDataUrl(jpegUrlOfSize(65538))).toBeNull()
  })

  it('rejects external sources, disallowed or mislabeled formats and noncanonical base64', () => {
    for (const value of [
      null, {}, '/logo.png', 'https://example.invalid/logo.png', 'blob:logo',
      'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,iVBORw==',
      'data:image/png;base64,', `data:image/png;base64,${jpeg}`,
      `data:image/jpeg;charset=utf-8;base64,${jpeg}`, pngUrl + '\n',
      pngUrl + '    ', pngUrl.slice(0, -1) + '%',
      `data:image/png;base64,${pngWithDimensions(15, 512)}`,
      `data:image/png;base64,${pngWithDimensions(16, 513)}`,
    ]) expect(orgLogoDataUrl(value)).toBeNull()
    const canonical = jpegUrlOfSize(65536)
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const second = alphabet.indexOf(canonical.at(-3)!)
    const badPaddingBits = canonical.slice(0, -3) + alphabet[second + 1] + '=='
    expect(orgLogoDataUrl(badPaddingBits)).toBeNull()
  })
})

describe('prepareOrgLogo', () => {
  it.each([
    { source: png, mime: 'image/png', width: 512, height: 32, result: pngUrl },
    { source: jpeg, mime: 'image/jpeg', width: 32, height: 512, result: jpegUrl },
  ])('sniffs and scales $mime, preserving its format and releasing resources', async ({ source, mime, width, height, result }) => {
    const browser = browserImage(width, height, result)
    await expect(prepareOrgLogo(fileFrom(source, 'text/plain'))).resolves.toBe(result)
    expect(browser.createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: mime }))
    expect(browser.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, width / 2, height / 2)
    expect(browser.toDataURL).toHaveBeenCalledWith(mime, expect.any(Number))
    expect(browser.revokeObjectURL).toHaveBeenCalledWith(browser.objectUrl)
    expect(browser.removeAttribute).toHaveBeenCalledWith('src')
  })

  it('scales JPEGs in their displayed EXIF orientation', async () => {
    const browser = browserImage(512, 32, jpegUrl)
    await expect(prepareOrgLogo(fileFrom(jpeg))).resolves.toBe(jpegUrl)
    expect(browser.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 256, 16)
  })

  it('rejects unsupported bytes, truncated headers, unsafe sizes and unusable aspect ratios before image decoding', async () => {
    const browser = browserImage(16, 16, pngUrl)
    for (const base64 of [
      btoa('<svg/>'), btoa('GIF89a'), btoa('RIFF0000WEBP'), btoa('BM'),
      Buffer.from(png, 'base64').subarray(0, 24).toString('base64'),
      Buffer.from(jpeg, 'base64').subarray(0, 10).toString('base64'),
      pngWithDimensions(0, 64), pngWithDimensions(32, 15), pngWithDimensions(1024, 32),
    ]) await expect(prepareOrgLogo(fileFrom(base64, 'image/png'))).rejects.toThrow('invalid_image')
    await expect(prepareOrgLogo(fileFrom(pngWithDimensions(5000, 5000)))).rejects.toThrow('image_too_large')
    const big = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'large.png')
    const reader = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer')
    await expect(prepareOrgLogo(big)).rejects.toThrow('image_too_large')
    expect(reader).not.toHaveBeenCalled()
    expect(browser.createObjectURL).not.toHaveBeenCalled()
    expect(browser.decode).not.toHaveBeenCalled()
  })

  it('accepts 64 KiB of output and reports one extra byte even with the same base64 length', async () => {
    const atLimit = jpegUrlOfSize(65536)
    const browser = browserImage(32, 512, atLimit)
    await expect(prepareOrgLogo(fileFrom(jpeg))).resolves.toBe(atLimit)
    browser.toDataURL.mockReturnValue(jpegUrlOfSize(65537))
    await expect(prepareOrgLogo(fileFrom(jpeg))).rejects.toThrow('image_too_large')
    expect(browser.revokeObjectURL).toHaveBeenCalledTimes(2)
  })

  it('releases the image URL and reports invalid images after decode or encoding failures', async () => {
    const browser = browserImage(512, 32, jpegUrl)
    browser.decode.mockRejectedValueOnce(new Error('decode failed'))
    await expect(prepareOrgLogo(fileFrom(png))).rejects.toThrow('invalid_image')
    await expect(prepareOrgLogo(fileFrom(png))).rejects.toThrow('invalid_image')
    expect(browser.revokeObjectURL).toHaveBeenCalledTimes(2)
    expect(browser.removeAttribute).toHaveBeenCalledTimes(2)
  })
})
