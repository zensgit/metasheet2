'use strict'

// Customer export text for one stored attendance row.
// Offset math stays in the caller so this file matches the time cells.

const ATTENDANCE_TIMEZONE_CITY_LABELS_ZH = Object.freeze({
  'Africa/Cairo': '开罗',
  'Africa/Johannesburg': '约翰内斯堡',
  'Africa/Lagos': '拉各斯',
  'Africa/Nairobi': '内罗毕',
  'America/Anchorage': '安克雷奇',
  'America/Argentina/Buenos_Aires': '布宜诺斯艾利斯',
  'America/Bogota': '波哥大',
  'America/Chicago': '芝加哥',
  'America/Denver': '丹佛',
  'America/Los_Angeles': '洛杉矶',
  'America/Mexico_City': '墨西哥城',
  'America/New_York': '纽约',
  'America/Phoenix': '凤凰城',
  'America/Sao_Paulo': '圣保罗',
  'America/Toronto': '多伦多',
  'America/Vancouver': '温哥华',
  'Asia/Bangkok': '曼谷',
  'Asia/Chongqing': '北京',
  'Asia/Colombo': '科伦坡',
  'Asia/Dhaka': '达卡',
  'Asia/Dubai': '迪拜',
  'Asia/Harbin': '北京',
  'Asia/Hong_Kong': '香港',
  'Asia/Ho_Chi_Minh': '胡志明市',
  'Asia/Jakarta': '雅加达',
  'Asia/Jerusalem': '耶路撒冷',
  'Asia/Karachi': '卡拉奇',
  'Asia/Kolkata': '加尔各答',
  'Asia/Kuala_Lumpur': '吉隆坡',
  'Asia/Macau': '澳门',
  'Asia/Manila': '马尼拉',
  'Asia/Seoul': '首尔',
  'Asia/Shanghai': '北京',
  'Asia/Singapore': '新加坡',
  'Asia/Taipei': '台北',
  'Asia/Tokyo': '东京',
  'Asia/Urumqi': '乌鲁木齐',
  'Australia/Melbourne': '墨尔本',
  'Australia/Perth': '珀斯',
  'Australia/Sydney': '悉尼',
  'Europe/Amsterdam': '阿姆斯特丹',
  'Europe/Berlin': '柏林',
  'Europe/London': '伦敦',
  'Europe/Madrid': '马德里',
  'Europe/Moscow': '莫斯科',
  'Europe/Paris': '巴黎',
  'Europe/Rome': '罗马',
  'Europe/Stockholm': '斯德哥尔摩',
  'Pacific/Auckland': '奥克兰',
  'Pacific/Honolulu': '檀香山',
})

const ATTENDANCE_TIMEZONE_SOURCE_LABELS_ZH = Object.freeze({
  system_default: '系统默认',
  trip: '已批准出差',
  employee_override: '员工配置',
  calculation_group: '考勤组',
  legacy_record: '历史记录（来源版本未知）',
})

const ATTENDANCE_TIMEZONE_EXPORT_COLUMNS = Object.freeze([
  Object.freeze({ code: 'work_date', name: '日期', nameEn: 'Work date' }),
  Object.freeze({ code: 'punch_in_1', name: '上班1打卡时间', nameEn: 'Clock-in 1' }),
  Object.freeze({ code: 'punch_out_1', name: '下班1打卡时间', nameEn: 'Clock-out 1' }),
  Object.freeze({ code: 'attendance_timezone', name: '考勤时区', nameEn: 'Attendance timezone' }),
  Object.freeze({ code: 'attendance_timezone_source', name: '时区来源', nameEn: 'Timezone source' }),
])

// Zone ids that name universal time. The offset is still computed; the id is not shown.
const OFFSET_ONLY_ZONE_ID = /UTC|UCT|GMT|Zulu|Universal|Greenwich/i

function withTimezoneExportColumns(fields) {
  const requiredCodes = new Set(ATTENDANCE_TIMEZONE_EXPORT_COLUMNS.map(column => column.code))
  const keys = new Set(fields.map(field => field.exportKey || field.code))
  const renamed = new Set()
  const result = fields.map(field => {
    const key = field.exportKey || field.code
    if (!requiredCodes.has(key) || (field.code === key && field.formulaEnabled !== true)) return field
    // Keep configured values under a distinct key; reserved identity columns
    // always come from the stored record, never a configured formula.
    renamed.add(key)
    let exportKey = 'configured_' + key
    for (let suffix = 2; keys.has(exportKey); suffix += 1) exportKey = 'configured_' + key + '_' + suffix
    keys.add(exportKey)
    return { ...field, exportKey }
  })
  const authoritativeKeys = new Set(result.map(field => field.exportKey || field.code))
  for (const column of ATTENDANCE_TIMEZONE_EXPORT_COLUMNS) {
    if (authoritativeKeys.has(column.code)) continue
    const name = renamed.has(column.code) ? column.name + '（记录值）' : column.name
    result.push({ code: column.code, exportKey: column.code, name })
  }
  return result
}

function instantOrNull(value) {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function localNoonDate(workDate, zone, getTimeZoneOffset) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(workDate ?? '').slice(0, 10))
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  // Two passes: the offset at 12:00Z is not the offset at local noon.
  const guess = Date.UTC(year, month - 1, day, 12, 0, 0)
  const first = getTimeZoneOffset(new Date(guess), zone)
  if (!Number.isFinite(first)) return null
  const second = getTimeZoneOffset(new Date(guess - first * 60000), zone)
  if (!Number.isFinite(second)) return null
  return new Date(guess - second * 60000)
}

function formatAttendanceTimezoneExportLabel(input, deps) {
  const resolveTimeZone = deps.resolveTimeZone
  const getTimeZoneOffset = deps.getTimeZoneOffset
  const formatTimeZoneOffsetForCsv = deps.formatTimeZoneOffsetForCsv
  // An invalid zone makes the offset helper report 0, which would print a fake +00:00.
  const zone = resolveTimeZone(input && input.timezone, null)
  if (!zone) return null
  const offsetText = (date) => formatTimeZoneOffsetForCsv(getTimeZoneOffset(date, zone))
  const instants = [input.firstInAt, input.lastOutAt, ...(input.segmentPunches || [])]
    .map(instantOrNull)
    .filter(Boolean)
    .sort((earlier, later) => earlier.getTime() - later.getTime())
  let offset
  if (instants.length === 0) {
    const noon = localNoonDate(input.workDate, zone, getTimeZoneOffset)
    if (!noon) return null
    offset = offsetText(noon)
  } else {
    const before = offsetText(instants[0])
    const after = offsetText(instants[instants.length - 1])
    offset = before === after ? before : before + '→' + after
  }
  if (OFFSET_ONLY_ZONE_ID.test(zone)) return offset
  const place = ATTENDANCE_TIMEZONE_CITY_LABELS_ZH[zone]
  return place ? offset + ' · ' + place : offset + ' · ' + zone
}

function formatAttendanceTimezoneSourceLabel(source) {
  const label = ATTENDANCE_TIMEZONE_SOURCE_LABELS_ZH[source]
  return label === undefined ? source : label
}

module.exports = {
  ATTENDANCE_TIMEZONE_EXPORT_COLUMNS,
  ATTENDANCE_TIMEZONE_CITY_LABELS_ZH,
  ATTENDANCE_TIMEZONE_SOURCE_LABELS_ZH,
  withTimezoneExportColumns,
  formatAttendanceTimezoneExportLabel,
  formatAttendanceTimezoneSourceLabel,
}
