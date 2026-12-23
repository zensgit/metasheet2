// Explicit offsets denote instants; naive wall clocks are parsed by the existing rule-zone path.
function parseImportAbsoluteDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  const text = String(value ?? '').trim()
  let date
  if (/^(?:\d{10}|\d{13})$/.test(text)) {
    date = new Date(Number(text) * (text.length === 10 ? 1000 : 1))
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    date = new Date(text)
  } else {
    return null
  }
  return Number.isNaN(date.getTime()) ? null : date
}

const pad2 = value => String(value).padStart(2, '0')

function importCalendarDate(year, month, day) {
  const key = `${year}-${pad2(month)}-${pad2(day)}`
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  return date.toISOString().slice(0, 10) === key ? key : null
}

// "2026/3/4 09:05-18:05" holds two times. No zone is that far west.
const IMPORT_TIME_RANGE = /-(?:1[2-9]|2\d):\d{2}$/

// "9:05 -0500", "9:05 AM GMT-5", "9:05 UTC": an offset that does not follow the time as ISO writes it counts after a
// one-digit hour only. After "09:05" it was always ignored. Names such as EST or CST are not read.
const IMPORT_DETACHED_OFFSET = /^(.*\D\d:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?[ap]m)?)(?: ?(?:z|utc|gmt) ?| (?=[+-])|(?=[+-]\d+$))(?:([+-])(0?\d|1[01]|(?<=\+)1[2-4]):?(00|15|30|45)?)?$/i

// An explicit offset denotes an instant in every year-first spelling: "2026/3/4 9:05Z" like "2026-03-04 09:05Z".
function parseImportPunchInstant(value, workDate) {
  const text = String(value ?? '').trim()
  const dated = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})[T ](\d{1,2})(?=:)/.exec(text)
  const date = dated && importCalendarDate(dated[1], dated[3], dated[4])
  if (dated && !date) return null
  const instant = parseImportAbsoluteDate(text) ?? (date && !IMPORT_TIME_RANGE.test(text)
    ? parseImportAbsoluteDate(`${date}T${pad2(dated[5])}${text.slice(dated[0].length)}`) : null)
  if (instant) return instant
  const [, clock, sign, hours, minutes = '00'] = IMPORT_DETACHED_OFFSET.exec(text.replace(/\s+/g, ' ')) ?? []
  const cell = clock && readImportCellDate(clock, workDate)
  const wall = cell && cell.rest !== clock && readImportWallClock(clock, workDate)
  return wall ? new Date(`${wall.date ?? workDate}T${wall.time}${sign ? `${sign}${pad2(hours)}:${minutes}` : 'Z'}`) : null
}

// Day zero of a spreadsheet program, the number 0 shown as a date. With a time it is a cell that holds only a time.
// Alone or at midnight it is an empty cell.
const IMPORT_ZERO_DATE = /^(?:(?:0?1\/0?0\/|0?0\/0?1\/|0[- ]jan(?:uary)?[- ]|jan(?:uary)? 0, )(?:19)?00|1900[-/]0?1[-/]0?0|1899[-/]12[-/]3[01])(?=[T\s]|$)/i

// A date that does not start with a four-digit year. The order of its parts is not known.
const IMPORT_SHORT_DATE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/

// "4-Mar-26", "4 March 2026", "Mar 4, 2026"
const IMPORT_NAMED_DATE = /^(?:(\d{1,2})([- ])([a-z]{3,9})\2(\d{4}|\d{2})|([a-z]{3,9})\.? (\d{1,2}),? (\d{4}))(?!\d)/i
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

// A date that can be misread counts only if it is the row's own work date or the day after it (a checkout after midnight).
function matchImportWorkDate(readings, workDate, rest) {
  if (readings.includes(workDate)) return { date: null, rest }
  const next = new Date(`${workDate}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  const nextDate = Number.isNaN(next.getTime()) ? null : next.toISOString().slice(0, 10)
  return nextDate && readings.includes(nextDate) ? { date: nextDate, rest } : null
}

// The date written in a punch cell. `date: null` means the row's own work date, so a night shift still moves the
// time to the next day. Null means the date cannot be used.
function readImportCellDate(text, workDate) {
  const iso = /\d{4}-\d{2}-\d{2}/.exec(text)
  if (iso) {
    const date = importCalendarDate(...iso[0].split('-'))
    return date && { date, rest: text.replace(iso[0], ' ') }
  }
  const yearFirst = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text)
  if (yearFirst) {
    const date = importCalendarDate(yearFirst[1], yearFirst[3], yearFirst[4])
    return date && { date: date === workDate ? null : date, rest: text.slice(yearFirst[0].length) }
  }
  // 03/04/2026 can be 4 March or 3 April. It is never guessed.
  const yearLast = IMPORT_SHORT_DATE.exec(text)
  if (yearLast) {
    const [matched, first, , second, last] = yearLast
    const year = last.length === 2 ? `20${last}` : last
    const readings = [importCalendarDate(year, first, second), importCalendarDate(year, second, first)]
    if (last.length === 2 && first.length === 2) readings.push(importCalendarDate(`20${first}`, second, last))
    if (readings.some(Boolean)) return matchImportWorkDate(readings, workDate, text.slice(matched.length))
  }
  // The name of another day stays in the text: "09:05" is still read without it, as always, and "9:05" is refused.
  const named = IMPORT_NAMED_DATE.exec(text)
  if (named) {
    const month = MONTHS.findIndex(name => name.startsWith((named[3] ?? named[5]).toLowerCase())) + 1
    const reading = importCalendarDate((named[4] ?? named[7]).padStart(4, '20'), month, named[1] ?? named[6])
    const cell = reading && matchImportWorkDate([reading], workDate, text.slice(named[0].length))
    if (cell) return cell
  }
  return { date: null, rest: text }
}

// Between a date and its time: "2026/3/4, 9:05", "2026-03-04(周三)9:05", "2026/3/4 (Wed) 9:05".
const IMPORT_DATE_TAIL = /^\s*(?:,|[(（](?:(?:星期|周)?[一二三四五六日天]|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*)[)）])/i

// The number of a label, "上班1:09:05" to "下班3:18:05" as the import columns count them, or a day, "3/4:09:05".
// In "签到9:05:00", "次日1:09:05" and "T1:05:30" the digit is the hour.
const IMPORT_LABEL_NUMBER = /(?:(?<=\/)\d|(?<=\p{L})(?<!(?:^|[\d\s])T|[ap]\.?m|[日天晨早上午后间晚夜一二三四五六])[1-3])[:：](?=\d{2}:\d{2})/giu

// The wall clock written in a punch cell as { date, time: 'HH:mm:ss' }, null when the text holds none, undefined for
// an empty spreadsheet cell. Never `new Date(text)`: that reads in the server's zone. Next to a label, a remark, a
// weekday or a second time the first time counts, as it always did.
function readImportWallClock(value, workDate) {
  const text = String(value ?? '').trim()
  const undated = text.replace(IMPORT_ZERO_DATE, '')
  if (text && !undated) return undefined
  const cell = readImportCellDate(undated, workDate)
  const clock = cell?.rest.replace(IMPORT_DATE_TAIL, ' ').replace(IMPORT_LABEL_NUMBER, ' ')
  const match = cell && /(?<!\d)(?<!\d[:：])(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?/.exec(clock)
  if (!match) return null
  const before = clock.slice(0, match.index)
  const after = clock.slice(match.index + match[0].length)
  const markBefore = /(上午|下午|\b[ap]\.?m\.?)\s*[:：]?\s*$/i.exec(before)
  // 下午 belongs to the second time in "09:05 下午 18:05" and "09:05 下午:18:05", and to the remark in "09:05 下午补卡".
  const markAfter = markBefore ? null : /^\s*([ap]\.?m\.?|[上下]午(?!\s*\d))(?!\.?\s*[:：]\s*\d|[\p{L}\p{N}])/iu.exec(after)
  const mark = (markBefore ?? markAfter)?.[1]
  const remark = markBefore
    ? before.slice(0, markBefore.index) + after
    : before + after.slice(markAfter?.[0].length ?? 0)
  // "晚上 9:05" or "9:05(次日)" was never read. Reading only the digits now could give the wrong half of the day.
  if (match[1].length === 1 && /[^\sT]/i.test(remark) && !/\d{2}:\d{2}/.test(clock)) return null

  let hour = Number(match[1])
  const minute = Number(match[2])
  const second = Number(match[3] ?? 0)
  if (minute > 59 || second > 59) return null
  if (mark) {
    const afternoon = /^[下p]/i.test(mark)
    // 下午15:30 and "15:30 PM" are 15:30, as always. 上午13:05 and "00:05 PM" contradict themselves.
    if (hour > 23 || (hour > 12 && !afternoon) || (hour === 0 && afternoon)) return null
    if (hour <= 12) hour = (hour % 12) + (afternoon ? 12 : 0)
  } else if (hour > 47) {
    // 24:00 ends the day and 25:30 is 01:30 on the next day, as always.
    return null
  }
  const time = `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`
  return undated !== text && time === '00:00:00' ? undefined : { date: cell.date, time }
}

// Text without a digit ("-", 未打卡) says that there is no punch. Text with digits must be readable.
function isUnreadableImportTime(value, workDate) {
  if (!value || value instanceof Date || !/\p{Nd}/u.test(String(value))) return false
  return !parseImportPunchInstant(value, workDate) && readImportWallClock(value, workDate) === null
}

// A rule set preview event whose time is followed by a zone: its instant, or null when the zone or the date cannot be
// read. Undefined without a zone: the event is a wall clock. An offset the import ignores ("22:05 +0800",
// "GMT+0800 (CST)") names the instant here, and `new Date` reads it without the server's zone.
function parseZonedPreviewEvent(value) {
  const instant = parseImportPunchInstant(value)
  if (instant) return instant
  const text = String(value ?? '').trim()
  const zone = /:\d{2}(?:\.\d+)?\s*(?:[ap]\.?m\.?(?![a-z])\s*)?(?![ap]\.?m\b)([a-z]+|[+-]\d)/i.exec(text)?.[1]
  if (!zone) return undefined
  const date = /^(?:z|utc?|gmt|[ecmp][sd]t|[+-]\d)$/i.test(zone) && readImportCellDate(text) ? new Date(text) : null
  return date && !Number.isNaN(date.getTime()) ? date : null
}

// Scope, SQL and selection compare date keys as strings, so canonicalize each row date before any of them run.
function canonicalizeImportRowWorkDate(value) {
  if (typeof value !== 'string') return value
  const text = value.trim()
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.exec(text)
    || /^(\d{4})(\d{2})(\d{2})$/.exec(text)
  if (!match) return text
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return text
  return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

async function normalizeImportCalendarRows({ db, orgId, payload, rows, coalesce, fallbackUserId, enforceSessionOrg, deferCalendarErrors }, helpers) {
  const {
    loadDefaultRule, loadAttendanceGroupRuleSetMap, loadRuleSetConfigById,
    resolveAttendanceGroupKey, normalizeRuleOverride, toWorkDate, normalizeDateOnly,
    resolveRowUserId, resolveImportRowUserReference, loadAttendanceImportUserIdentifierIndex,
    loadRotationAssignment, loadShiftAssignment, addDaysToDateKey, HttpError,
  } = helpers
  let baseRule
  let groupRules
  const rules = new Map()
  const contexts = new Map()
  const userOptions = {
    fallbackUserId: payload.userId ?? fallbackUserId,
    userMap: payload.userMap,
    userMapKeyField: payload.userMapKeyField,
    userMapSourceFields: payload.userMapSourceFields,
  }
  const instantRows = rows.filter(row => parseImportAbsoluteDate(row.workDate))
  const userIdentifierIndex = instantRows.length
    ? await loadAttendanceImportUserIdentifierIndex(db, orgId,
      instantRows.map(row => resolveRowUserId({ row, ...userOptions })))
    : new Map()
  let calendarError = null
  const unresolvedScopeRows = []
  const normalized = []
  const byDay = new Map()
  for (const row of rows) {
    const instant = parseImportAbsoluteDate(row.workDate)
    let workDate = canonicalizeImportRowWorkDate(coalesce ? normalizeDateOnly(row.workDate) : row.workDate)
    if (instant) {
      try {
        baseRule ??= await loadDefaultRule(db, orgId, 'import-calendar', 'strict', enforceSessionOrg)
      } catch (error) {
        if (!deferCalendarErrors || !enforceSessionOrg || !(error instanceof HttpError)
          || error.status !== 422 || error.code !== 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED') throw error
        // The caller must authorize every subject and possible date before exposing this calendar error.
        // Keep all original rows here, including those that could otherwise coalesce.
        const scopeRows = rows.flatMap(input => {
          const instant = parseImportAbsoluteDate(input.workDate)
          if (!instant) return [input]
          const utcDay = instant.toISOString().slice(0, 10)
          return [-1, 0, 1].map(offset => ({ ...input, workDate: addDaysToDateKey(utcDay, offset) }))
        })
        return { rows, calendarError: error, scopeRows }
      }
      const groupKey = resolveAttendanceGroupKey(row)
      if (!payload.ruleSetId && groupKey) {
        groupRules ??= await loadAttendanceGroupRuleSetMap(db, orgId)
      }
      const ruleSetId = payload.ruleSetId ?? groupRules?.get(groupKey)
        ?? (groupKey ? payload.groupSync?.ruleSetId : null)
      if (ruleSetId && !rules.has(ruleSetId)) {
        rules.set(ruleSetId, await loadRuleSetConfigById(db, orgId, ruleSetId))
      }
      const override = normalizeRuleOverride(rules.get(ruleSetId)?.rule)
      const timeZone = override?.timezone || baseRule.timezone
      const { userId } = resolveImportRowUserReference(row, { ...userOptions, userIdentifierIndex })
      workDate = toWorkDate(instant, timeZone)
      if (userId) {
        const defaultRule = override
          ? { ...baseRule, ...override, timezone: timeZone, workingDays: override.workingDays ?? baseRule.workingDays }
          : baseRule
        const candidates = []
        // A local calendar date is at most one day from UTC. Reuse the importer's
        // rotation > assignment > rule precedence for each possible date.
        const utcDay = instant.toISOString().slice(0, 10)
        for (const offset of [-1, 0, 1]) {
          const date = addDaysToDateKey(utcDay, offset)
          const key = JSON.stringify([userId, ruleSetId ?? null, date])
          if (!contexts.has(key)) {
            // Calendar selection reads source/timezone only. The authorized calculation
            // still runs resolveWorkContext and its segment gate for the selected date.
            const rotation = await loadRotationAssignment(db, orgId, userId, date)
            const assignment = rotation ? null : await loadShiftAssignment(db, orgId, userId, date)
            contexts.set(key, {
              rule: rotation?.shift ?? assignment?.shift ?? defaultRule,
              source: rotation ? 'rotation' : assignment ? 'shift' : 'rule',
            })
          }
          const context = contexts.get(key)
          if (toWorkDate(instant, context.rule.timezone) === date) {
            candidates.push({ workDate: date, published: context.source !== 'rule' })
          }
        }
        const published = candidates.filter(candidate => candidate.published)
        const matches = published.length ? published : candidates
        if (matches.length !== 1) {
          calendarError ??= new HttpError(422, 'IMPORT_CALENDAR_DATE_UNRESOLVED', 'Import calendar date could not be resolved uniquely')
          unresolvedScopeRows.push(...matches.map(candidate => ({ ...row, workDate: candidate.workDate })))
        }
        if (matches.length) workDate = matches[0].workDate
      }
    }
    // 03/04/2026 can be 4 March or 3 April. Without a date every lane reports the row, as the CSV lane always did.
    // normalizeDateOnly reads 26-03-04 as 2026-03-04, but it also makes 2006-01-20 of 06-01-2020.
    const short = IMPORT_SHORT_DATE.exec(String(row.workDate ?? '').trim())
    const undated = short && (short[4].length === 4 || IMPORT_SHORT_DATE.test(workDate))
    const next = { ...row, workDate: undated ? '' : workDate ?? '' }
    if (!coalesce) {
      normalized.push(next)
      continue
    }
    const key = `${row.userId ?? row.fields?.sourceUserKey ?? 'unknown'}|${undated ? short[0] : next.workDate}`
    const previous = byDay.get(key)
    if (previous) {
      previous.fields = { ...next.fields, ...previous.fields }
    } else {
      byDay.set(key, next)
      normalized.push(next)
    }
  }
  return { rows: normalized, calendarError, scopeRows: calendarError ? [...normalized, ...unresolvedScopeRows] : undefined }
}

// Keep uploaded-file iteration bounded while resolving subjects/calendars in batches.
async function iterateImportCalendarRows({ iterateRows, normalizeRows, onRow }) {
  let buffer = []
  let rowCount = 0
  let stopped = false
  const flush = async () => {
    if (!buffer.length || stopped) return
    const rows = await normalizeRows(buffer)
    buffer = []
    for (const row of rows) {
      const index = rowCount++
      if (typeof onRow === 'function' && await onRow(row, index) === false) {
        stopped = true
        break
      }
    }
  }
  const result = await iterateRows(async (row) => {
    buffer.push(row)
    if (buffer.length === 500) await flush()
    return !stopped
  })
  await flush()
  return { ...result, rowCount }
}

module.exports = {
  parseImportAbsoluteDate, parseImportPunchInstant, readImportWallClock, isUnreadableImportTime, parseZonedPreviewEvent,
  canonicalizeImportRowWorkDate, normalizeImportCalendarRows, iterateImportCalendarRows,
}
