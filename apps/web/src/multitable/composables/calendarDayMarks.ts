import type { CalendarEffectiveItem, CalendarEffectiveResponse } from '../../services/attendance/effectiveCalendar'
import { civilIso } from '../../shared/date/calendarDate'

const CALENDAR_SOURCES: ReadonlySet<string> = new Set([
  'rule',
  'shift',
  'rotation',
  'national',
  'manual',
  'stored_record',
  'org',
  'group',
  'role',
  'user',
])
const BASE_RULE_SOURCES: ReadonlySet<string> = new Set(['rule', 'shift', 'rotation', 'stored_record'])
const HOLIDAY_SOURCES: ReadonlySet<string> = new Set(['national', 'manual'])
const POLICY_SOURCES: ReadonlySet<string> = new Set(['org', 'group', 'role', 'user'])

function hasValidWorkingState(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const state = value as { isWorkingDay?: unknown, source?: unknown }
  return typeof state.isWorkingDay === 'boolean'
    && typeof state.source === 'string'
    && CALENDAR_SOURCES.has(state.source)
}

function isValidLayer(layer: CalendarEffectiveItem['layers'][number]): boolean {
  if (!layer || typeof layer !== 'object' || typeof layer.isWorkingDay !== 'boolean') return false
  if (layer.kind === 'base_rule') return BASE_RULE_SOURCES.has(layer.source)
  if (layer.kind === 'holiday') return HOLIDAY_SOURCES.has(layer.source)
  if (layer.kind === 'calendar_policy') return POLICY_SOURCES.has(layer.source)
  return false
}

function hasValidMarkShape(item: CalendarEffectiveItem): boolean {
  if (!item || typeof item !== 'object') return false
  return hasValidWorkingState(item.base)
    && hasValidWorkingState(item.effective)
    && Array.isArray(item.layers)
    && item.layers.every(isValidLayer)
}

export function readCalendarEffectiveUserItems(
  result: CalendarEffectiveResponse | null | undefined,
  from: string,
  to: string,
): readonly CalendarEffectiveItem[] | null {
  if (result?.mode !== 'userId' || result.from !== from || result.to !== to) return null
  if (!Array.isArray(result.items) || !result.items.every(hasValidMarkShape)) return null
  return result.items
}

export function buildCalendarDayMarks(
  items: readonly CalendarEffectiveItem[],
  from: string,
  to: string,
): ReadonlyMap<string, 'work' | 'rest'> {
  const marks = new Map<string, 'work' | 'rest'>()
  const fromIso = civilIso(from)
  const toIso = civilIso(to)
  if (!fromIso || !toIso || fromIso !== from || toIso !== to || fromIso > toIso) return marks
  for (const item of items) {
    if (!hasValidMarkShape(item)) continue
    const iso = civilIso(item.date)
    if (!iso || iso !== item.date || iso < fromIso || iso > toIso) continue
    const hasPolicy = item.layers.some(layer => layer.kind === 'calendar_policy')
    if (!hasPolicy && item.base.source !== 'national' && item.base.source !== 'manual') continue
    marks.set(iso, item.effective.isWorkingDay ? 'work' : 'rest')
  }
  return marks
}
