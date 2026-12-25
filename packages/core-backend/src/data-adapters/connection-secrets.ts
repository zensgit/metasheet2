import type { ConfigValue, DataSourceConfig } from './BaseAdapter'

type Settings = Record<string, ConfigValue>

const SECRET_MASK = '***'

/** A setting with such a name holds a credential. */
const SECRET_NAME =
  /pass(?:word|wd|phrase)|pwd|secret|token|(?:api|access)[_-]?key|key$|credential|authorization|auth(?:ority)?[_-]?code|^(?:pass|auth|authentication|pfx)$/i

/** Headers that are never a credential. Any other header may be one, whatever its name is. */
const PLAIN_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'host', 'origin', 'referer', 'user-agent', 'x-org-id', 'x-tenant-id',
])

/** Shorter header values are flags and counts; removing them would garble the message. */
const SHORTEST_HEADER_SECRET = 4

const isHeaders = (name: string): boolean => name.toLowerCase() === 'headers'

const isSettings = (value: unknown): value is Settings =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

/** The settings in a text such as `{"pfx":"…"}`: the API takes no objects inside a connection, so some arrive as JSON. */
function parsedSettings(text: string): Settings {
  try {
    const parsed: unknown = text.trimStart().startsWith('{') ? JSON.parse(text) : null
    return isSettings(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function headerSecrets(value: unknown): string[] {
  const texts = typeof value === 'string' ? [value] : []
  const headers = typeof value === 'string' ? parsedSettings(value) : isSettings(value) ? value : {}
  for (const [header, text] of Object.entries(headers)) {
    if (typeof text !== 'string' || PLAIN_HEADERS.has(header.toLowerCase())) continue
    texts.push(text, text.replace(/^\s*(?:bearer|basic)\s+/i, ''))
  }
  return texts.filter((text) => text.length >= SHORTEST_HEADER_SECRET)
}

function secretsIn(settings: Settings | undefined): string[] {
  return Object.entries(settings ?? {}).flatMap(([name, value]) => {
    if (isHeaders(name)) return headerSecrets(value)
    if (Array.isArray(value)) return value.flatMap((item) => secretsIn({ [name]: item }))
    if (isSettings(value)) return secretsIn(value)
    if (typeof value !== 'string' || value === '') return []
    if (SECRET_NAME.test(name)) return [value]
    // The whole text too: a message that repeats it has the credential in its escaped form.
    const inside = secretsIn(parsedSettings(value))
    return inside.length > 0 ? [value, ...inside] : []
  })
}

// The lengths are bounded: without that, a long word in a message is scanned again from each of its letters.
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s]*@/gi
// After the name of a field. The name may be quoted, as in JSON.
const FIELD_END = String.raw`\b\\?["']?\s*[=:]\s*`
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`
const SECRET_FIELD = new RegExp(
  String.raw`(\b[\w-]{0,40}(?:password|pwd|pass|token|api[_-]?key|secret)\d?${FIELD_END})(?:${QUOTED}|[^\s;,)]+)`, 'gi')
// Authorization carries a scheme + token (e.g. "Bearer xyz"); consume the whole credential so the
// token after the scheme is not left behind (a single-token rule would leave "Bearer ***  xyz").
const AUTHORIZATION_FIELD = new RegExp(
  String.raw`(\bauthorization${FIELD_END})(?:${QUOTED}|\\?["']?(?:bearer|basic|digest|negotiate)?\s*[^\s;,)]+)`, 'gi')

/** A message without the credentials of this source, and without anything that looks like one. */
export function messageWithoutSecrets(
  message: string,
  config: Pick<DataSourceConfig, 'connection' | 'credentials' | 'options'>
): string {
  return [config.connection, config.credentials, config.options].flatMap(secretsIn)
    .sort((a, b) => b.length - a.length)
    .reduce((text, secret) => text.replaceAll(secret, SECRET_MASK), message)
    .replace(URL_USERINFO, `$1${SECRET_MASK}@`)
    .replace(SECRET_FIELD, `$1${SECRET_MASK}`)
    .replace(AUTHORIZATION_FIELD, `$1${SECRET_MASK}`)
}

/**
 * Settings as they may be returned or audited. A credential is left out, so that a form which sends back what it was
 * shown leaves the stored value as it is. In `headers` the name stays, because an update cannot send that object.
 */
export function settingsWithoutSecrets(settings: Settings): Settings {
  const shown: Settings = {}
  for (const [name, value] of Object.entries(settings)) {
    if (isHeaders(name)) {
      if (!isSettings(value)) continue
      shown[name] = Object.fromEntries(
        Object.entries(value).map(([header, text]) => [header, PLAIN_HEADERS.has(header.toLowerCase()) ? text : SECRET_MASK])
      )
    } else if (SECRET_NAME.test(name) || (typeof value === 'string' && secretsIn(parsedSettings(value)).length > 0)) {
      continue
    } else if (Array.isArray(value)) {
      shown[name] = value.map((item) => (isSettings(item) ? settingsWithoutSecrets(item) : item))
    } else {
      shown[name] = isSettings(value) ? settingsWithoutSecrets(value) : value
    }
  }
  return shown
}
