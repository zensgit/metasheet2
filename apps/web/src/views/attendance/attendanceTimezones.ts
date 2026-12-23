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

/** zh city when the dictionary has one; otherwise the original id. Empty when the id names no place. */
export function attendanceZonePlaceName(zone: string, isZh: boolean): string {
  const normalized = normalizeTimezoneValue(zone)
  if (!normalized || attendanceZoneHasNoPlace(normalized)) return ''
  if (!isZh) return normalized
  return timezoneCityLabel(attendanceZoneDisplayId(normalized)) || normalized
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

export function timezoneChoiceMatchesQuery(choice: TimezoneChoice, query: string, at = new Date()): boolean {
  const trimmed = query.trim()
  if (!trimmed) return true
  const offset = parseTimezoneOffsetQuery(trimmed)
  if (offset !== null) return timezoneChoiceOffsetMinutes(choice, at) === offset
  const needle = trimmed.toLowerCase()
  return choice.label.toLowerCase().includes(needle) || choice.value.toLowerCase().includes(needle)
}
