import type { ConfigValue, DataSourceConfig } from './BaseAdapter'

type Settings = Record<string, ConfigValue>

const SECRET_MASK = '***'

/** A setting with such a name holds a credential. */
const SECRET_NAME = /pass(?:word|wd|phrase)|pwd|secret|token|api[_-]?key|credential|authorization|^(?:key|pfx)$/i

/** Headers that are never a credential. Any other header may be one, whatever its name is. */
const PLAIN_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent', 'x-org-id', 'x-tenant-id'])

/** Shorter header values are flags and counts; removing them would garble the message. */
const SHORTEST_HEADER_SECRET = 4

const isHeaders = (name: string): boolean => name.toLowerCase() === 'headers'

const isSettings = (value: unknown): value is Settings =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

function parsedHeaders(value: unknown): Settings {
  if (typeof value !== 'string') return isSettings(value) ? value : {}
  try {
    const parsed: unknown = JSON.parse(value)
    return isSettings(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function headerSecrets(value: unknown): string[] {
  const texts = typeof value === 'string' ? [value] : []
  for (const [header, text] of Object.entries(parsedHeaders(value))) {
    if (typeof text !== 'string' || PLAIN_HEADERS.has(header.toLowerCase())) continue
    texts.push(text, text.replace(/^\s*(?:bearer|basic)\s+/i, ''))
  }
  return texts.filter((text) => text.length >= SHORTEST_HEADER_SECRET)
}

function secretsIn(settings: Settings | undefined): string[] {
  return Object.entries(settings ?? {}).flatMap(([name, value]) => {
    if (isHeaders(name)) return headerSecrets(value)
    if (isSettings(value)) return secretsIn(value)
    return typeof value === 'string' && value !== '' && SECRET_NAME.test(name) ? [value] : []
  })
}

// After the name of a field. The name may be quoted, as in JSON.
const FIELD_END = String.raw`\b\\?["']?\s*[=:]\s*`
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`
const SECRET_FIELD = new RegExp(
  String.raw`(\b[\w-]*(?:password|pwd|pass|token|api[_-]?key|secret)${FIELD_END})(?:${QUOTED}|[^\s;,)]+)`, 'gi')
// Authorization carries a scheme + token (e.g. "Bearer xyz"); consume the whole credential so the
// token after the scheme is not left behind (a single-token rule would leave "Bearer ***  xyz").
const AUTHORIZATION_FIELD = new RegExp(
  String.raw`(\bauthorization${FIELD_END})(?:${QUOTED}|\\?["']?(?:bearer|basic|digest|negotiate)?\s*[^\s;,)]+)`, 'gi')
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi

/** A message without the credentials of this source, and without anything that looks like one. */
export function messageWithoutSecrets(message: string, config: Pick<DataSourceConfig, 'connection' | 'credentials'>): string {
  const secrets = [...secretsIn(config.connection), ...secretsIn(config.credentials)]
  return secrets.sort((a, b) => b.length - a.length)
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
    } else if (!SECRET_NAME.test(name)) {
      shown[name] = isSettings(value) ? settingsWithoutSecrets(value) : value
    }
  }
  return shown
}
