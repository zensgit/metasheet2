import type { ConfigValue, DataSourceConfig } from './BaseAdapter'

type Settings = Record<string, ConfigValue>

export const SECRET_MASK = '***'

/** A setting with such a name holds a credential. */
const SECRET_NAME =
  /pass(?:word|wd|phrase)|pwd|secret|token|(?:api|access|private)[_-]?key|(?:key|pem)$|credential|authorization|auth(?:ority)?[_-]?code|^(?:pass|auth|authentication|pfx)$/i

/** Headers that are never a credential. Any other header may be one, whatever its name is. */
const PLAIN_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'host', 'origin', 'referer', 'user-agent', 'x-org-id', 'x-tenant-id',
])

/** Shorter header values are flags and counts; removing them would garble the message. */
const SHORTEST_HEADER_SECRET = 4

const isHeaders = (name: string): boolean => name.toLowerCase() === 'headers'

const isSettings = (value: unknown): value is Settings =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

/** No settings are nested this deep. Looking through a text that is would use up the stack. */
const nestedTooDeep = (value: unknown, levels = 20): boolean =>
  typeof value === 'object' && value !== null &&
  (levels === 0 || Object.values(value).some((item) => nestedTooDeep(item, levels - 1)))

/** The settings in a text such as `{"pfx":"…"}`: the API takes no objects inside a connection, so some arrive as JSON. */
function parsedSettings(text: string): Settings {
  try {
    const parsed: unknown = /^\s*[[{]/.test(text) ? JSON.parse(text) : null
    return typeof parsed === 'object' && parsed !== null && !nestedTooDeep(parsed) ? (parsed as Settings) : {}
  } catch {
    return {}
  }
}

/** The user and password in an address. They end at the last `@`: a password typed into one may hold a `/` or a space. */
function addressLogin(text: string): string {
  const start = text.indexOf('://') + 3
  return start < 3 ? '' : text.slice(start, Math.max(start, text.lastIndexOf('@')))
}

/** The password in an address, or the token in its place. A rule below hides the user, whom a message may name elsewhere. */
function addressSecrets(text: string): string[] {
  const login = addressLogin(text)
  return login ? [login.slice(login.indexOf(':') + 1)] : []
}

/** Every text inside a value, at any depth. A JSON text is one itself, and so is what it holds. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(textsIn)
  return typeof value === 'string' ? [value, ...textsIn(parsedSettings(value))] : []
}

function headerSecrets(value: unknown): string[] {
  const texts = typeof value === 'string' ? [value] : []
  const headers = typeof value === 'string' ? parsedSettings(value) : isSettings(value) ? value : {}
  for (const [header, text] of Object.entries(headers)) {
    if (typeof text !== 'string') continue
    if (PLAIN_HEADERS.has(header.toLowerCase())) texts.push(...addressSecrets(text))
    else texts.push(text, text.replace(/^\s*(?:bearer|basic)\s+/i, ''))
  }
  return texts.filter((text) => text.length >= SHORTEST_HEADER_SECRET)
}

function secretsIn(settings: Settings | undefined): string[] {
  return Object.entries(settings ?? {}).flatMap(([name, value]) => {
    if (isHeaders(name)) return headerSecrets(value)
    // Everything below such a name is one: a TLS key, for example, may be a list of `{ pem, passphrase }`.
    if (SECRET_NAME.test(name)) return typeof value === 'number' ? [String(value)] : textsIn(value)
    if (Array.isArray(value)) return value.flatMap((item) => secretsIn({ [name]: item }))
    if (isSettings(value)) return secretsIn(value)
    if (typeof value !== 'string') return []
    // The whole text too: a message that repeats it has the credential in its escaped form.
    const inside = secretsIn(parsedSettings(value))
    return inside.length > 0 ? [value, ...inside] : addressSecrets(value)
  })
}

// The lengths are bounded: without that, a long word in a message is scanned again from each of its letters.
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s]*@/gi
// After the name of a field. The name may be quoted, as in JSON.
const FIELD_END = String.raw`\b\\?["']?\s*[=:]\s*`
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`
const FIELD_NAME = String.raw`pass(?:word|wd|phrase)?|pwd|secret|token|(?:api|app|access|private)[_-]?key|auth(?:ority)?[_-]?code`
const SECRET_FIELD = new RegExp(
  String.raw`(\b[\w-]{0,40}(?:${FIELD_NAME})\d?${FIELD_END})(?:${QUOTED}|[^\s;,)]+)`, 'gi')
// Authorization carries a scheme + token (e.g. "Bearer xyz"); consume the whole credential so the
// token after the scheme is not left behind (a single-token rule would leave "Bearer ***  xyz").
const AUTHORIZATION_FIELD = new RegExp(
  String.raw`(\bauthorization${FIELD_END})(?:${QUOTED}|\\?["']?(?:(?:bearer|basic|digest|negotiate)\s+)?[^\s;,)]+)`, 'gi')

/** A text without anything that looks like a credential. */
const withoutLookalikes = (text: string): string => text
  .replace(URL_USERINFO, `$1${SECRET_MASK}@`)
  .replace(SECRET_FIELD, `$1${SECRET_MASK}`)
  .replace(AUTHORIZATION_FIELD, `$1${SECRET_MASK}`)

/** A message without the credentials of this source, and without anything that looks like one. */
export function messageWithoutSecrets(
  message: string,
  config: Pick<DataSourceConfig, 'connection' | 'credentials' | 'options'>
): string {
  const secrets = [config.connection, config.credentials, config.options].flatMap(secretsIn)
    .flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)])
    // The mask cannot hide a part of itself: each such secret would only make the message longer.
    .filter((secret) => !SECRET_MASK.includes(secret))
    .sort((a, b) => b.length - a.length)
  return withoutLookalikes(secrets.reduce((text, secret) => text.replaceAll(secret, SECRET_MASK), message))
}

function shownValue(value: ConfigValue): ConfigValue {
  if (typeof value === 'string') return withoutLookalikes(value.replace(`://${addressLogin(value)}@`, `://${SECRET_MASK}@`))
  if (Array.isArray(value)) return value.map(shownValue)
  return isSettings(value) ? settingsWithoutSecrets(value) : value
}

/**
 * Settings as they may be returned or audited. A credential is left out. `***` stands for one in `headers`, because an
 * update cannot send that object, and for one inside a text, such as `https://user:password@host`.
 */
export function settingsWithoutSecrets(settings: Settings): Settings {
  const shown: Settings = {}
  for (const [name, value] of Object.entries(settings)) {
    if (isHeaders(name)) {
      if (!isSettings(value)) continue
      shown[name] = Object.fromEntries(
        Object.entries(value).map(([header, text]) => [header, PLAIN_HEADERS.has(header.toLowerCase()) ? shownValue(text) : SECRET_MASK])
      )
    } else if (SECRET_NAME.test(name) || (typeof value === 'string' && secretsIn(parsedSettings(value)).length > 0)) {
      continue
    } else {
      shown[name] = shownValue(value)
    }
  }
  return shown
}

/** What an update changes. A form sends back what it was shown: such a value keeps the credential that was hidden in it. */
export function changedSettings(stored: Settings, sent: Settings): Settings {
  const shown = settingsWithoutSecrets(stored)
  return Object.fromEntries(Object.entries(sent).filter(([name, value]) => value !== shown[name]))
}
