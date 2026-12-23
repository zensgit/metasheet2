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

// An explicit offset denotes an instant in every year-first spelling: "2026/3/4 9:05Z" like "2026-03-04 09:05Z".
function parseImportPunchInstant(value) {
  const text = String(value ?? '').trim()
  const dated = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})[T ](\d{1,2})(?=:)/.exec(text)
  if (!dated) return parseImportAbsoluteDate(text)
  const date = importCalendarDate(dated[1], dated[3], dated[4])
  return date && parseImportAbsoluteDate(`${date}T${pad2(dated[5])}${text.slice(dated[0].length)}`)
}

// Day zero of a spreadsheet program: a cell that holds only a time but is shown with a date.
const IMPORT_ZERO_DATE = /^(?:1\/0\/00|1900[-/]0?1[-/]0?0|1899[-/]12[-/]3[01])(?=[T\s])/

// A date that does not start with a four-digit year. The order of its parts is not known.
const IMPORT_SHORT_DATE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/

// The date written in a punch cell. `date: null` means the row's own work date, so a night shift still moves the
// time to the next day. Null means the date cannot be used.
function readImportCellDate(text, workDate) {
  const iso = /\d{4}-\d{2}-\d{2}/.exec(text)
  if (iso) {
    const date = importCalendarDate(...iso[0].split('-'))
    return date && { date, rest: text.replace(iso[0], ' ') }
  }
  const yearFirst = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text)
  if (yearFirst) {
    const date = importCalendarDate(yearFirst[1], yearFirst[3], yearFirst[4])
    return date && { date: date === workDate ? null : date, rest: text.slice(yearFirst[0].length) }
  }
  // 03/04/2026 can be 4 March or 3 April. It is never guessed: one of its readings must be the row's own work date
  // or the day after it (a checkout after midnight).
  const yearLast = IMPORT_SHORT_DATE.exec(text)
  if (yearLast) {
    const [matched, first, , second, last] = yearLast
    const year = last.length === 2 ? `20${last}` : last
    const readings = [importCalendarDate(year, first, second), importCalendarDate(year, second, first)]
    if (last.length === 2 && first.length === 2) readings.push(importCalendarDate(`20${first}`, second, last))
    if (readings.some(Boolean)) {
      const rest = text.slice(matched.length)
      if (readings.includes(workDate)) return { date: null, rest }
      const next = new Date(`${workDate}T00:00:00Z`)
      next.setUTCDate(next.getUTCDate() + 1)
      const nextDate = Number.isNaN(next.getTime()) ? null : next.toISOString().slice(0, 10)
      return nextDate && readings.includes(nextDate) ? { date: nextDate, rest } : null
    }
  }
  return { date: null, rest: text }
}

// The wall clock written in a punch cell as { date, time: 'HH:mm:ss' }, or null when the text holds none. Never
// `new Date(text)`: that reads in the server's zone. Next to a remark, a weekday or a second time the first time
// counts, as it always did.
function readImportWallClock(value, workDate) {
  const cell = readImportCellDate(String(value ?? '').trim().replace(IMPORT_ZERO_DATE, ''), workDate)
  const match = cell && /(?<![\d:：])(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?/.exec(cell.rest)
  if (!match) return null
  const before = cell.rest.slice(0, match.index)
  const after = cell.rest.slice(match.index + match[0].length)
  const markBefore = /(上午|下午|\b[ap]\.?m\.?)\s*$/i.exec(before)
  // 下午 belongs to the second time in "09:05 下午 18:05" and to the remark in "09:05 下午补卡".
  const markAfter = markBefore ? null : /^\s*([ap]\.?m\.?|[上下]午(?!\s*\d))(?![\p{L}\p{N}])/iu.exec(after)
  const mark = (markBefore ?? markAfter)?.[1]
  const remark = markBefore
    ? before.slice(0, markBefore.index) + after
    : before + after.slice(markAfter?.[0].length ?? 0)
  // "晚上 9:05" or "9:05(次日)" was never read. Reading only the digits now could give the wrong half of the day.
  if (match[1].length === 1 && /[^\sT]/i.test(remark) && !/\d{2}:\d{2}/.test(cell.rest)) return null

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
  return { date: cell.date, time: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}` }
}

// Text without a digit ("-", 未打卡) says that there is no punch. Text with digits must be readable.
function isUnreadableImportTime(value, workDate) {
  if (!value || value instanceof Date || !/\p{Nd}/u.test(String(value))) return false
  return !parseImportPunchInstant(value) && !readImportWallClock(value, workDate)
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
  parseImportAbsoluteDate, parseImportPunchInstant, readImportWallClock, isUnreadableImportTime,
  canonicalizeImportRowWorkDate, normalizeImportCalendarRows, iterateImportCalendarRows,
}
