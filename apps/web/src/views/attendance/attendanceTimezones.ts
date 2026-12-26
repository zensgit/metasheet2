import { timezoneCityLabel } from '../../utils/timezoneCityLabels'

export type TimezoneDisplayLocale = 'en' | 'zh'

const FALLBACK_TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Seoul',
  'Europe/London',
  'Europe/Paris',
  'America/New_York',
  'America/Los_Angeles',
]

let cachedSupportedTimezones: string[] | null = null

const intlWithSupportedValues = Intl as typeof Intl & {
  supportedValuesOf?: (key: string) => string[]
}

export interface TimezoneOptionEntry {
  value: string
  label: string
}

export interface TimezoneOptionGroupEntry {
  id: string
  labelEn: string
  labelZh: string
  options: TimezoneOptionEntry[]
}

const COMMON_TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Asia/Seoul',
  'Europe/London',
  'Europe/Paris',
  'America/New_York',
  'America/Los_Angeles',
]

const TIMEZONE_GROUPS: Array<{
  id: string
  labelEn: string
  labelZh: string
}> = [
  { id: 'common', labelEn: 'Common timezones', labelZh: '常用时区' },
  { id: 'Asia', labelEn: 'Asia', labelZh: '亚洲' },
  { id: 'Europe', labelEn: 'Europe', labelZh: '欧洲' },
  { id: 'America', labelEn: 'Americas', labelZh: '美洲' },
  { id: 'Pacific', labelEn: 'Pacific', labelZh: '太平洋' },
  { id: 'Australia', labelEn: 'Australia', labelZh: '澳洲' },
  { id: 'Africa', labelEn: 'Africa', labelZh: '非洲' },
  { id: 'Atlantic', labelEn: 'Atlantic', labelZh: '大西洋' },
  { id: 'Indian', labelEn: 'Indian Ocean', labelZh: '印度洋' },
  { id: 'Antarctica', labelEn: 'Antarctica', labelZh: '南极洲' },
  { id: 'Arctic', labelEn: 'Arctic', labelZh: '北极' },
  { id: 'Etc', labelEn: 'Fixed offsets', labelZh: '固定偏移' },
  { id: 'custom', labelEn: 'Other / custom', labelZh: '其他 / 自定义' },
]

function loadSupportedTimezones(): string[] {
  if (cachedSupportedTimezones) return cachedSupportedTimezones

  const resolved = (() => {
    try {
      if (typeof intlWithSupportedValues.supportedValuesOf === 'function') {
        const values = intlWithSupportedValues.supportedValuesOf('timeZone')
        if (Array.isArray(values) && values.length > 0) return values.filter((item) => typeof item === 'string')
      }
    } catch {
      // fall through to fallback list
    }
    return FALLBACK_TIMEZONES
  })()

  cachedSupportedTimezones = Array.from(new Set([...resolved, ...FALLBACK_TIMEZONES])).sort((a, b) => a.localeCompare(b))
  return cachedSupportedTimezones
}

function resolveLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    return ''
  }
}

function normalizeTimezoneValue(value?: string | null): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function isAttendanceInternalTimezone(value?: string | null): boolean {
  const normalized = normalizeTimezoneValue(value).toLowerCase()
  return ['utc', 'uct', 'gmt', 'gmt0', 'gmt+0', 'gmt-0', 'greenwich', 'universal', 'zulu'].includes(normalized)
    || normalized.startsWith('etc/')
}

// Ids that name an offset, not a city. Etc/GMT-7 is POSIX: the sign is reversed, so it is +07:00.
// Stored lower-case: `utc`, `etc/utc`, and `etc/GMT-7` are the same ids.
const OFFSET_ONLY_ZONE_IDS = new Set([
  'utc', 'etc/utc', 'etc/gmt', 'gmt',
  'etc/uct', 'uct', 'universal', 'etc/universal',
  'zulu', 'etc/zulu',
  'etc/gmt0', 'gmt0', 'etc/gmt+0', 'etc/gmt-0', 'gmt+0', 'gmt-0',
  'greenwich', 'etc/greenwich',
])

const OFFSET_ONLY_GMT_PATTERN = /^(?:etc\/)?gmt[+-]\d{1,2}$/i

// One formatter per zone, reused for every instant. Building a new DateTimeFormat
// per zone on each start edit was the 185–365 ms label rebuild.
const attendanceZoneFormatters = new Map<string, Intl.DateTimeFormat>()
const canonicalAttendanceZoneIds = new Map<string, string>()
let supportedCanonicalZoneIds: Set<string> | null = null

function supportedCanonicalZoneIdSet(): Set<string> {
  if (supportedCanonicalZoneIds) return supportedCanonicalZoneIds
  try {
    const values = intlWithSupportedValues.supportedValuesOf?.('timeZone')
    supportedCanonicalZoneIds = new Set(Array.isArray(values) ? values : [])
  } catch {
    supportedCanonicalZoneIds = new Set()
  }
  return supportedCanonicalZoneIds
}

function attendanceZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = attendanceZoneFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    attendanceZoneFormatters.set(timeZone, formatter)
  }
  return formatter
}

/** Intl's canonical id when the zone is recognized; the raw string when it is not. */
export function canonicalAttendanceZoneId(value?: string | null): string {
  const zone = normalizeTimezoneValue(value)
  if (!zone) return ''
  const cached = canonicalAttendanceZoneIds.get(zone)
  if (cached !== undefined) return cached
  // supportedValuesOf returns canonical ids, so a listed id does not need a formatter.
  if (supportedCanonicalZoneIdSet().has(zone)) {
    canonicalAttendanceZoneIds.set(zone, zone)
    return zone
  }
  try {
    const resolved = attendanceZoneFormatter(zone).resolvedOptions().timeZone || zone
    canonicalAttendanceZoneIds.set(zone, resolved)
    return resolved
  } catch {
    canonicalAttendanceZoneIds.set(zone, zone)
    return zone
  }
}

function isOffsetOnlyZoneId(zone: string): boolean {
  const lower = zone.toLowerCase()
  return OFFSET_ONLY_ZONE_IDS.has(lower) || OFFSET_ONLY_GMT_PATTERN.test(lower)
}

export function attendanceZoneHasNoPlace(value?: string | null): boolean {
  const zone = normalizeTimezoneValue(value)
  if (!zone) return true
  const canonical = canonicalAttendanceZoneId(zone)
  return isOffsetOnlyZoneId(canonical) || isOffsetOnlyZoneId(zone)
}

/**
 * Legacy ids that `Intl.supportedValuesOf('timeZone')` still lists. The zh city
 * dictionary keys the canonical id. Display only: the stored value stays as given.
 */
const ATTENDANCE_ZONE_DISPLAY_ALIASES: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Europe/Kiev': 'Europe/Kyiv',
}

/** Id used to look up a zh place name. Falls back to the original stored id. */
export function attendanceZoneDisplayId(value?: string | null): string {
  const zone = normalizeTimezoneValue(value)
  if (!zone) return ''
  const direct = ATTENDANCE_ZONE_DISPLAY_ALIASES[zone]
  if (direct) return direct
  const canonical = canonicalAttendanceZoneId(zone)
  return ATTENDANCE_ZONE_DISPLAY_ALIASES[canonical] ?? zone
}

/**
 * zh city when the dictionary has one; otherwise the stored id.
 * English uses the modern id for a legacy alias (`Asia/Calcutta` shows `Asia/Kolkata`).
 * Empty when the id names no place.
 */
export function attendanceZonePlaceName(zone: string, isZh: boolean): string {
  const normalized = normalizeTimezoneValue(zone)
  if (!normalized || attendanceZoneHasNoPlace(normalized)) return ''
  const displayId = attendanceZoneDisplayId(normalized)
  if (!isZh) return displayId
  return timezoneCityLabel(displayId) || normalized
}

/** True when Intl accepts the id. An unrecognized id stays raw text in the field. */
export function isRecognizedAttendanceTimeZone(value?: string | null): boolean {
  const zone = normalizeTimezoneValue(value)
  if (!zone) return false
  try {
    attendanceZoneFormatter(zone).format()
    return true
  } catch {
    return false
  }
}

/** Minutes east of UTC, written `+07:00` / `-05:30` / `+00:00`. No UTC or GMT letters. */
export function formatAttendanceOffsetMinutes(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absolute = Math.abs(offsetMinutes)
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0')
  const minutes = String(absolute % 60).padStart(2, '0')
  return `${sign}${hours}:${minutes}`
}

function resolveTimezoneGroupId(timezone: string): string {
  if (!timezone) return 'custom'
  if (timezone === 'UTC') return 'common'

  const [region] = timezone.split('/')
  if (TIMEZONE_GROUPS.some((item) => item.id === region)) {
    return region
  }
  return 'custom'
}

export function buildTimezoneOptions(currentValue?: string | null, savedValue?: string | null): string[] {
  const normalized = normalizeTimezoneValue(currentValue)
  const normalizedSaved = normalizeTimezoneValue(savedValue)
  const options = loadSupportedTimezones().filter((value) => (
    !isAttendanceInternalTimezone(value) || value === normalizedSaved
  ))
  if (normalized && !options.includes(normalized) && (
    !isAttendanceInternalTimezone(normalized) || normalized === normalizedSaved
  )) {
    options.unshift(normalized)
  }
  return options
}

function offsetSecondsAt(timeZone: string, date: Date): number | null {
  const values = Object.fromEntries(
    attendanceZoneFormatter(timeZone).formatToParts(date).map((part) => [part.type, part.value]),
  )
  const year = Number(values.year)
  const month = Number(values.month)
  const day = Number(values.day)
  const hour = Number(values.hour)
  const minute = Number(values.minute)
  const second = Number(values.second)
  if ([year, month, day, hour, minute, second].some((value) => Number.isNaN(value))) return null
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  const offsetSeconds = Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 1000)
  return Number.isFinite(offsetSeconds) ? offsetSeconds : null
}

export function formatTimezoneOffsetLabel(timezone?: string | null, date = new Date()): string {
  const normalized = typeof timezone === 'string' ? timezone.trim() : ''
  if (!normalized) return ''

  try {
    const offsetSeconds = offsetSecondsAt(normalized, date)
    // A sub-minute offset (local mean time) used to come back from shortOffset
    // with seconds, which the label parser rejected. Keep that blank.
    if (offsetSeconds === null || offsetSeconds % 60 !== 0) return ''
    return formatAttendanceOffsetMinutes(Math.trunc(offsetSeconds / 60))
  } catch {
    return ''
  }
}

function timezonePlaceName(timezone: string, locale: TimezoneDisplayLocale): string {
  return attendanceZonePlaceName(timezone, locale === 'zh')
}

export function formatTimezoneOptionLabel(
  timezone?: string | null,
  date = new Date(),
  locale: TimezoneDisplayLocale = 'en',
): string {
  const normalized = normalizeTimezoneValue(timezone)
  if (!normalized) return ''

  const offsetLabel = formatTimezoneOffsetLabel(normalized, date)
  if (attendanceZoneHasNoPlace(normalized)) return offsetLabel
  const place = timezonePlaceName(normalized, locale)
  return offsetLabel ? `${offsetLabel} · ${place}` : place
}

export function buildTimezoneOptionEntries(
  currentValue?: string | null,
  locale: TimezoneDisplayLocale = 'en',
  savedValue?: string | null,
): TimezoneOptionEntry[] {
  return buildTimezoneOptions(currentValue, savedValue).map((value) => ({
    value,
    label: formatTimezoneOptionLabel(value, new Date(), locale),
  }))
}

export function buildTimezoneOptionGroups(
  currentValue?: string | null,
  locale: TimezoneDisplayLocale = 'en',
  savedValue?: string | null,
): TimezoneOptionGroupEntry[] {
  const options = buildTimezoneOptions(currentValue, savedValue)
  const normalizedCurrent = normalizeTimezoneValue(currentValue)
  const localTimezone = normalizeTimezoneValue(resolveLocalTimezone())
  const optionSet = new Set(options)

  const commonOrder = Array.from(new Set([
    normalizedCurrent,
    localTimezone,
    ...COMMON_TIMEZONES,
  ].filter(Boolean)))

  const commonSet = new Set(commonOrder.filter((item) => optionSet.has(item)))
  const groups = new Map<string, string[]>()

  if (commonSet.size > 0) {
    groups.set('common', commonOrder.filter((item) => commonSet.has(item)))
  }

  for (const option of options) {
    if (commonSet.has(option)) continue
    const groupId = resolveTimezoneGroupId(option)
    const group = groups.get(groupId)
    if (group) {
      group.push(option)
      continue
    }
    groups.set(groupId, [option])
  }

  return TIMEZONE_GROUPS
    .map((group) => {
      const entries = groups.get(group.id) ?? []
      if (entries.length === 0) return null
      return {
        id: group.id,
        labelEn: group.labelEn,
        labelZh: group.labelZh,
        options: entries.map((value) => ({
          value,
          label: formatTimezoneOptionLabel(value, new Date(), locale),
        })),
      }
    })
    .filter((group): group is TimezoneOptionGroupEntry => Boolean(group))
}

export interface TimezoneChoice {
  value: string
  label: string
  offsetMinutes?: number
}

const OFFSET_IN_LABEL = /(?:(?:UTC|GMT)\s*)?([+-])\s*(\d{1,2})(?::(\d{2}))?/i

/** Minutes east of UTC. Null when the text is a city or IANA search, not an offset. */
export function parseTimezoneOffsetQuery(raw: string): number | null {
  const text = raw.trim().replace(/\s+/g, '').toLowerCase()
  if (!text) return null
  const signed = /^(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(text)
  if (signed) {
    const sign = signed[1] === '-' ? -1 : 1
    const hours = Number(signed[2])
    const minutes = signed[3] ? Number(signed[3]) : 0
    if (hours > 14 || minutes > 59) return null
    return sign * (hours * 60 + minutes)
  }
  const unsigned = /^(?:utc|gmt)?(\d{1,2})(?::(\d{2}))?$/.exec(text)
  if (!unsigned) return null
  const hours = Number(unsigned[1])
  const minutes = unsigned[2] ? Number(unsigned[2]) : 0
  if (hours > 14 || minutes > 59) return null
  return hours * 60 + minutes
}

export function timezoneChoiceOffsetMinutes(choice: TimezoneChoice, at = new Date()): number | null {
  if (typeof choice.offsetMinutes === 'number' && Number.isFinite(choice.offsetMinutes)) {
    return choice.offsetMinutes
  }
  const fromLabel = choice.label.match(OFFSET_IN_LABEL)
  if (fromLabel) {
    const sign = fromLabel[1] === '-' ? -1 : 1
    return sign * (Number(fromLabel[2]) * 60 + Number(fromLabel[3] || '0'))
  }
  const formatted = formatTimezoneOffsetLabel(choice.value, at)
  const fromFormatted = formatted.match(OFFSET_IN_LABEL)
  if (!fromFormatted) return null
  const sign = fromFormatted[1] === '-' ? -1 : 1
  return sign * (Number(fromFormatted[2]) * 60 + Number(fromFormatted[3] || '0'))
}

/**
 * Old ids this runtime still lists, and the modern id for the same zone.
 * A modern id is searchable only when Intl resolves both to one zone.
 */
const LEGACY_ZONE_SEARCH: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ['Asia/Calcutta', 'Asia/Kolkata', ['Kolkata', 'Calcutta']],
  ['Asia/Saigon', 'Asia/Ho_Chi_Minh', ['Ho Chi Minh', 'Saigon']],
  ['Asia/Katmandu', 'Asia/Kathmandu', ['Kathmandu', 'Katmandu']],
  ['Asia/Rangoon', 'Asia/Yangon', ['Yangon', 'Rangoon']],
  ['Europe/Kiev', 'Europe/Kyiv', ['Kyiv', 'Kiev']],
  ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires', ['Buenos Aires']],
]

const zoneSearchTermCache = new Map<string, readonly string[]>()

function looseTimezoneSearch(text: string): string {
  return text.toLowerCase().replace(/[_/]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function isTimezoneWordBoundary(character: string): boolean {
  return !/[\p{L}\p{N}]/u.test(character)
}

/** City names and the modern id, when that id is the same zone as `zone`. */
export function attendanceZoneSearchTerms(zone: string): readonly string[] {
  const normalized = normalizeTimezoneValue(zone)
  if (!normalized) return []
  const cached = zoneSearchTermCache.get(normalized)
  if (cached) return cached
  const terms: string[] = []
  const own = canonicalAttendanceZoneId(normalized)
  for (const [oldId, modernId, names] of LEGACY_ZONE_SEARCH) {
    if (normalized !== oldId && normalized !== modernId) continue
    terms.push(...names)
    const other = normalized === oldId ? modernId : oldId
    if (canonicalAttendanceZoneId(other) === own) terms.push(other)
  }
  const place = timezoneCityLabel(attendanceZoneDisplayId(normalized)) || timezoneCityLabel(normalized)
  if (place) terms.push(place)
  const frozen = Object.freeze(terms)
  zoneSearchTermCache.set(normalized, frozen)
  return frozen
}

function timezoneChoiceHaystack(choice: TimezoneChoice): string {
  return looseTimezoneSearch([choice.label, choice.value, ...attendanceZoneSearchTerms(choice.value)].join(' '))
}

export function timezoneChoiceMatchesQuery(choice: TimezoneChoice, query: string, at = new Date()): boolean {
  const trimmed = query.trim()
  if (!trimmed) return true
  const offset = parseTimezoneOffsetQuery(trimmed)
  if (offset !== null) return timezoneChoiceOffsetMinutes(choice, at) === offset
  const needle = looseTimezoneSearch(trimmed)
  if (!needle) return true
  return timezoneChoiceHaystack(choice).includes(needle)
}

/** True when `query` is the start of a word in the label, the id, or a same-zone alias. */
export function timezoneChoiceMatchesWordStart(choice: TimezoneChoice, query: string): boolean {
  const needle = looseTimezoneSearch(query)
  if (!needle) return false
  const haystack = timezoneChoiceHaystack(choice)
  let from = 0
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return false
    if (at === 0 || isTimezoneWordBoundary(haystack.charAt(at - 1))) return true
    from = at + 1
  }
  return false
}

// Abbreviations the browser accepts as zone ids. They are not a choice: EST is Panama.
const REJECTED_ZONE_ABBREVIATIONS = new Set([
  'est', 'mst', 'hst', 'wet', 'cet', 'met', 'eet',
  'est5edt', 'cst6cdt', 'mst7mdt', 'pst8pdt',
])

function isRejectedAttendanceTimezoneText(text: string, options: readonly TimezoneChoice[]): boolean {
  const lower = text.trim().toLowerCase()
  if (REJECTED_ZONE_ABBREVIATIONS.has(lower)) return true
  if (!isAttendanceInternalTimezone(text)) return false
  return !options.some((option) => option.value.toLowerCase() === lower)
}

export type AttendanceTimezoneTextKind = 'exact' | 'recognized' | 'offset' | 'word'

export interface AttendanceTimezoneTextResolution {
  id: string
  kind: AttendanceTimezoneTextKind
}

/**
 * The zone id to store for typed text.
 * An option id wins. A browser-recognized id uses the browser spelling, or the
 * option that names the same zone. One word-start or one offset match wins.
 * Anything else, including several matches, stores nothing.
 */
export function resolveAttendanceTimezoneText(
  text: string,
  options: readonly TimezoneChoice[],
  at = new Date(),
): AttendanceTimezoneTextResolution | null {
  const trimmed = text.trim()
  if (!trimmed || isRejectedAttendanceTimezoneText(trimmed, options)) return null
  const exact = options.find((option) => option.value.toLowerCase() === trimmed.toLowerCase())
  if (exact) return { id: exact.value, kind: 'exact' }
  if (isRecognizedAttendanceTimeZone(trimmed)) {
    const canonical = canonicalAttendanceZoneId(trimmed)
    const same = options.find((option) => (
      option.value === canonical || canonicalAttendanceZoneId(option.value) === canonical
    ))
    const id = same?.value || canonical
    return id ? { id, kind: 'recognized' } : null
  }
  const offset = parseTimezoneOffsetQuery(trimmed)
  if (offset !== null) {
    const hits = options.filter((option) => timezoneChoiceOffsetMinutes(option, at) === offset)
    return hits.length === 1 && hits[0] ? { id: hits[0].value, kind: 'offset' } : null
  }
  const hits = options.filter((option) => timezoneChoiceMatchesWordStart(option, trimmed))
  return hits.length === 1 && hits[0] ? { id: hits[0].value, kind: 'word' } : null
}

export interface AttendanceZoneClockChange {
  winter: string
  summer: string
}

const clockChangeCache = new Map<string, AttendanceZoneClockChange | null>()

function offsetMinutesAtMs(zone: string, ms: number): number | null {
  const seconds = offsetSecondsAt(zone, new Date(ms))
  if (seconds === null || seconds % 60 !== 0) return null
  return Math.trunc(seconds / 60)
}

function localMonthAt(zone: string, ms: number): number | null {
  const values = Object.fromEntries(
    attendanceZoneFormatter(zone).formatToParts(new Date(ms)).map((part) => [part.type, part.value]),
  )
  const month = Number(values.month)
  return Number.isInteger(month) ? month : null
}

function dominantOffset(counts: Map<number, number>): number | null {
  let best: number | null = null
  let bestCount = 0
  let total = 0
  for (const [offset, count] of counts) {
    total += count
    if (count > bestCount) {
      bestCount = count
      best = offset
    }
  }
  if (best === null || total === 0 || bestCount / total < 0.8) return null
  return best
}

/**
 * Winter and summer offsets when the year has one seasonal clock change.
 * Null when the zone does not change, or the two offsets are not safely
 * winter and summer (a one-way rule change, Ramadan, or a southern station
 * that keeps northern summer time).
 * Cached for the zone and year. The scan does not run again for that pair.
 */
export function attendanceZoneClockChange(zone: string, year: number): AttendanceZoneClockChange | null {
  const normalized = normalizeTimezoneValue(zone)
  if (!normalized || !Number.isInteger(year)) return null
  const key = `${year}\0${normalized}`
  if (clockChangeCache.has(key)) return clockChangeCache.get(key) ?? null
  const value = computeAttendanceZoneClockChange(normalized, year)
  clockChangeCache.set(key, value)
  return value
}

function computeAttendanceZoneClockChange(zone: string, year: number): AttendanceZoneClockChange | null {
  if (!isRecognizedAttendanceTimeZone(zone)) return null
  const start = Date.UTC(year, 0, 1)
  const end = Date.UTC(year + 1, 0, 1)
  const initial = offsetMinutesAtMs(zone, start)
  if (initial === null) return null
  let previous = initial
  const transitions: Array<{ to: number }> = []
  const step = 6 * 60 * 60 * 1000
  for (let cursor = start; cursor < end; cursor += step) {
    const probe = Math.min(cursor + step, end) - 1000
    const offset = offsetMinutesAtMs(zone, probe)
    if (offset === null) return null
    if (offset === previous) continue
    let lo = cursor
    let hi = probe
    while (hi - lo > 1000) {
      const mid = Math.floor((lo + hi) / 2)
      const midOffset = offsetMinutesAtMs(zone, mid)
      if (midOffset === null) return null
      if (midOffset === previous) lo = mid
      else hi = mid
    }
    const next = offsetMinutesAtMs(zone, hi)
    if (next === null) return null
    transitions.push({ to: next })
    previous = next
  }
  const offsets = new Set<number>([initial, ...transitions.map((transition) => transition.to)])
  if (offsets.size !== 2 || transitions.length !== 2) return null

  const decemberToFebruary = new Map<number, number>()
  const juneToAugust = new Map<number, number>()
  const add = (bucket: Map<number, number>, offset: number) => {
    bucket.set(offset, (bucket.get(offset) ?? 0) + 1)
  }
  for (let month = 1; month <= 12; month += 1) {
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
    for (let day = 1; day <= days; day += 1) {
      const noonGuess = Date.UTC(year, month - 1, day, 12)
      const guessed = offsetMinutesAtMs(zone, noonGuess)
      if (guessed === null) return null
      const noon = noonGuess - guessed * 60_000
      const offset = offsetMinutesAtMs(zone, noon)
      const localMonth = localMonthAt(zone, noon)
      if (offset === null || localMonth === null) return null
      if (localMonth === 12 || localMonth === 1 || localMonth === 2) add(decemberToFebruary, offset)
      if (localMonth === 6 || localMonth === 7 || localMonth === 8) add(juneToAugust, offset)
    }
  }
  const decemberOffset = dominantOffset(decemberToFebruary)
  const juneOffset = dominantOffset(juneToAugust)
  if (decemberOffset === null || juneOffset === null || decemberOffset === juneOffset) return null
  let winter: number
  let summer: number
  if (juneOffset > decemberOffset) {
    summer = juneOffset
    winter = decemberOffset
  } else if (decemberOffset > juneOffset) {
    summer = decemberOffset
    winter = juneOffset
  } else {
    return null
  }
  // Troll follows Europe, so the later clock falls in the Antarctic winter.
  if (zone.startsWith('Antarctica/') && summer === juneOffset) return null
  return Object.freeze({
    winter: formatAttendanceOffsetMinutes(winter),
    summer: formatAttendanceOffsetMinutes(summer),
  })
}
