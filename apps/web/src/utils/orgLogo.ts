const MAX_LOGO_BYTES = 64 * 1024
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_LOGO_BYTES / 3)
const MIN_EDGE = 16
const DISPLAY_MAX_EDGE = 512
const UPLOAD_MAX_EDGE = 256

// Bound the compressed input and the browser's decoded pixel buffer independently.
const MAX_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_SOURCE_PIXELS = 16 * 1024 * 1024
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

type ImageHeader = { mime: 'image/png' | 'image/jpeg'; width: number; height: number }

function imageHeader(bytes: Uint8Array): ImageHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 33 && PNG_SIGNATURE.every((byte, index) => byte === bytes[index])) {
    if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null // IHDR
    return { mime: 'image/png', width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 3 < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (offset + 2 > bytes.length || marker === 0xda || marker === 0xd9) return null
    const length = view.getUint16(offset)
    if (length < 2 || offset + length > bytes.length) return null
    // SOF markers encode dimensions. C4, C8 and CC encode other JPEG segments.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || length !== 8 + 3 * bytes[offset + 7]) return null
      return { mime: 'image/jpeg', width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) }
    }
    offset += length
  }
  return null
}

// The API boundary validates the bytes once. Components only need a local image source.
export function displayOrgLogo(value: string | null | undefined): string | null {
  const src = typeof value === 'string' ? value.trim() : ''
  return /^data:image\/(?:png|jpeg);base64,/.test(src) ? src : null
}

/** Accept the bounded, canonical data URL returned by the enterprise profile API. */
export function orgLogoDataUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 'data:image/jpeg;base64,'.length + MAX_BASE64_LENGTH) return null
  const prefix = /^data:(image\/(?:png|jpeg));base64,/.exec(value)
  if (!prefix) return null
  const encoded = value.slice(prefix[0].length)
  if (!encoded || encoded.length % 4 !== 0 || encoded.length > MAX_BASE64_LENGTH) return null
  try {
    const decoded = atob(encoded)
    if (decoded.length > MAX_LOGO_BYTES || btoa(decoded) !== encoded) return null
    // PNG dimensions live in its first chunk. JPEG can have metadata before its frame.
    const headerLength = prefix[1] === 'image/png' ? Math.min(33, decoded.length) : decoded.length
    const bytes = new Uint8Array(headerLength)
    for (let index = 0; index < headerLength; index++) bytes[index] = decoded.charCodeAt(index)
    const header = imageHeader(bytes)
    if (!header || header.mime !== prefix[1]) return null
    if (Math.min(header.width, header.height) < MIN_EDGE || Math.max(header.width, header.height) > DISPLAY_MAX_EDGE) return null
    return value
  } catch {
    return null
  }
}

function readSource(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = reader.onabort = () => reject(new Error('invalid_image'))
    reader.readAsArrayBuffer(file)
  })
}

export async function prepareOrgLogo(file: File): Promise<string> {
  try {
    if (file.size > MAX_SOURCE_BYTES) throw new Error('image_too_large')
    const header = imageHeader(new Uint8Array(await readSource(file)))
    if (!header || Math.min(header.width, header.height) < MIN_EDGE) throw new Error('invalid_image')
    if (header.width * header.height > MAX_SOURCE_PIXELS) throw new Error('image_too_large')
    const scale = Math.min(1, UPLOAD_MAX_EDGE / Math.max(header.width, header.height))
    if (Math.round(Math.min(header.width, header.height) * scale) < MIN_EDGE) throw new Error('invalid_image')

    const image = new Image()
    const canvas = document.createElement('canvas')
    const url = URL.createObjectURL(file.slice(0, file.size, header.mime))
    try {
      image.src = url
      await image.decode()
      const { naturalWidth: width, naturalHeight: height } = image
      // EXIF rotation can swap the intrinsic dimensions of a JPEG.
      const rotated = header.mime === 'image/jpeg' && width === header.height && height === header.width
      if (!rotated && (width !== header.width || height !== header.height)) throw new Error('invalid_image')
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      const context = canvas.getContext('2d')
      if (!context) throw new Error('invalid_image')
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const result = canvas.toDataURL(header.mime, 0.85)
      const prefix = `data:${header.mime};base64,`
      if (!result.startsWith(prefix)) throw new Error('invalid_image')
      const encoded = result.slice(prefix.length)
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
      if (encoded.length * 3 / 4 - padding > MAX_LOGO_BYTES) throw new Error('image_too_large')
      if (!orgLogoDataUrl(result)) throw new Error('invalid_image')
      return result
    } finally {
      URL.revokeObjectURL(url)
      image.removeAttribute('src')
      canvas.width = 0
      canvas.height = 0
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'image_too_large') throw error
    throw new Error('invalid_image')
  }
}
