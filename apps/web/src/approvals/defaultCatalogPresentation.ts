// Pure default-catalog read model. No IO. Callers pass the locale table.

import type { EN } from '../views/approval/templateCenterLabels'

export interface CatalogRow {
  id: string
  publication?: string | null
  launch?: string | null
  visibility?: string | null
  name?: string | null
  builtinKey?: string | null
  variant?: string | null
  group?: { id: string; name?: string | null } | null
}

export type CatalogCopy = Pick<typeof EN,
  Extract<keyof typeof EN, `catalog${string}`> | 'categoryEmpty' | 'tabPublished' | 'tabDraft' | 'tabArchived'>

interface CatalogSource {
  status?: string | null
  rows?: unknown
}

interface PresentedItem {
  id: string
  builtinKey: string | null
  name: string
  publication: string
  launch: string
  visibility: string
  publicationLabel: string
  launchLabel: string
  visibilityLabel: string
  reason: string | null
}

interface PresentedGroup {
  id: string
  name: string
  items: PresentedItem[]
}

interface PresentedCatalog {
  state: 'ready' | 'empty' | 'unavailable'
  message: string | null
  organizationNote: string
  columns: { publication: string; launch: string; visibility: string }
  groups: PresentedGroup[]
}

const PUBLICATION = new Set(['draft', 'published', 'archived'])
const LAUNCH = new Set(['ready', 'needs_configuration', 'unavailable'])
const VISIBILITY = new Set(['visible', 'hidden'])
const MAKEUP_VARIANTS = ['missed_check_in', 'missed_check_out', 'time_correction']
const ATTENDANCE_ORDER = ['attendance.leave', 'attendance.business_trip', 'attendance.overtime'] as const

const FORM_LABEL = new Map<string, keyof CatalogCopy>([
  ['attendance.leave', 'catalogFormLeave'],
  ['attendance.business_trip', 'catalogFormBusinessTrip'],
  ['attendance.overtime', 'catalogFormOvertime'],
  ['attendance.makeup', 'catalogFormMakeup'],
  ['purchase.request', 'catalogFormPurchaseRequest'],
  ['reimbursement.expense', 'catalogFormExpense'],
])

type Field = 'publication' | 'launch' | 'visibility'

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function text(value: string | null | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function known(value: string | null | undefined, allowed: Set<string>): value is string {
  return typeof value === 'string' && allowed.has(value)
}

function readBuiltinKey(row: CatalogRow): string | null {
  if (!hasOwn(row, 'builtinKey')) return null
  return text(row.builtinKey)
}

type ReadGroup =
  | { kind: 'absent' }
  | { kind: 'null' }
  | { kind: 'invalid' }
  | { kind: 'custom'; id: string; name: string | null }

function readGroup(row: CatalogRow): ReadGroup {
  if (!hasOwn(row, 'group') || row.group === undefined) return { kind: 'absent' }
  if (row.group === null) return { kind: 'null' }
  const group = row.group
  if (typeof group !== 'object' || !hasOwn(group, 'id')) return { kind: 'invalid' }
  if (typeof group.id !== 'string' || group.id.trim() === '') return { kind: 'invalid' }
  const name = hasOwn(group, 'name') ? text(group.name) : null
  return { kind: 'custom', id: group.id, name }
}

function sameGroup(left: ReadGroup, right: ReadGroup): boolean {
  if (left.kind === 'custom') return right.kind === 'custom' && left.id === right.id && left.name === right.name
  return left.kind === right.kind
}

function shell(labels: CatalogCopy, state: PresentedCatalog['state'], message: string | null, groups: PresentedGroup[]): PresentedCatalog {
  return {
    state,
    message,
    organizationNote: labels.catalogSingleOrgNote,
    columns: {
      publication: labels.catalogColumnPublication,
      launch: labels.catalogColumnLaunch,
      visibility: labels.catalogColumnVisibility,
    },
    groups,
  }
}

function unavailable(labels: CatalogCopy): PresentedCatalog {
  return shell(labels, 'unavailable', labels.catalogUnavailable, [])
}

function publicationLabel(labels: CatalogCopy, value: string): string {
  if (value === 'published') return labels.tabPublished
  if (value === 'draft') return labels.tabDraft
  if (value === 'archived') return labels.tabArchived
  return labels.catalogStateUnavailable
}

function launchLabel(labels: CatalogCopy, value: string): string {
  if (value === 'ready') return labels.catalogLaunchReady
  if (value === 'needs_configuration') return labels.catalogLaunchNeedsConfiguration
  return labels.catalogStateUnavailable
}

function visibilityLabel(labels: CatalogCopy, value: string): string {
  if (value === 'visible') return labels.catalogVisibilityVisible
  if (value === 'hidden') return labels.catalogVisibilityHidden
  return labels.catalogStateUnavailable
}

function formName(row: CatalogRow, labels: CatalogCopy): string {
  const supplied = text(row.name)
  if (supplied) return supplied
  const labelKey = FORM_LABEL.get(readBuiltinKey(row) ?? '')
  return labelKey ? labels[labelKey] : row.id
}

function normalize(value: string | null | undefined, allowed: Set<string>): { value: string; unknown: boolean } {
  if (known(value, allowed)) return { value, unknown: false }
  return { value: 'unavailable', unknown: true }
}

function fold(rows: readonly CatalogRow[], field: Field, allowed: Set<string>): { value: string; unknown: boolean; conflict: boolean } {
  const raw = rows.map(row => row[field])
  if (raw.some(value => !known(value, allowed))) return { value: 'unavailable', unknown: true, conflict: false }
  const value = raw[0] as string
  if (raw.some(item => item !== value)) return { value: 'unavailable', unknown: false, conflict: true }
  return { value, unknown: false, conflict: false }
}

function exactMakeupSet(rows: readonly CatalogRow[]): boolean {
  if (rows.length !== MAKEUP_VARIANTS.length) return false
  const seen = new Set<string>()
  for (const row of rows) {
    const variant = row.variant
    if (typeof variant !== 'string' || !MAKEUP_VARIANTS.includes(variant) || seen.has(variant)) return false
    seen.add(variant)
  }
  return seen.size === MAKEUP_VARIANTS.length
}

function aggregateLaunch(rows: readonly CatalogRow[], labels: CatalogCopy): { value: string; reason: string | null } {
  if (!exactMakeupSet(rows)) return { value: 'unavailable', reason: labels.catalogReasonMakeupSet }
  if (rows.some(row => row.launch === 'unavailable')) return { value: 'unavailable', reason: labels.catalogReasonMakeupBlocked }
  if (rows.some(row => !known(row.launch, LAUNCH))) return { value: 'unavailable', reason: labels.catalogReasonUnavailable }
  const needsConfiguration = rows.some(row => row.launch === 'needs_configuration')
  return { value: needsConfiguration ? 'needs_configuration' : 'ready', reason: null }
}

function validRows(rows: unknown): rows is CatalogRow[] {
  if (!Array.isArray(rows)) return false
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !hasOwn(row, 'id') || typeof row.id !== 'string' || !row.id.trim()) return false
  }
  return true
}

export function presentDefaultCatalog(source: CatalogSource, labels: CatalogCopy): PresentedCatalog {
  if (!source || source.status !== 'ok') return unavailable(labels)
  const rows = source.rows
  if (!validRows(rows)) return unavailable(labels)
  if (rows.length === 0) {
    return shell(labels, 'empty', labels.catalogEmpty, builtinGroups(labels, [], [], []))
  }

  const seenIds = new Map<string, CatalogRow>()
  let makeupId: string | undefined
  const attendance: CatalogRow[] = []
  const purchase: CatalogRow[] = []
  const expense: CatalogRow[] = []
  const trailing = new Map<string, { name: string; rows: CatalogRow[] }>()

  const pushTrailing = (id: string, name: string, row: CatalogRow) => {
    const group = trailing.get(id)
    if (group) group.rows.push(row)
    else trailing.set(id, { name, rows: [row] })
  }

  for (const row of rows) {
    const key = readBuiltinKey(row)
    const group = readGroup(row)
    const previous = seenIds.get(row.id)
    if (previous) {
      if (readBuiltinKey(previous) !== key || text(previous.name) !== text(row.name) || !sameGroup(readGroup(previous), group)) {
        return unavailable(labels)
      }
      // One attendance correction form carries distinct facts for each variant.
      if (key !== 'attendance.makeup') {
        if (previous.publication !== row.publication || previous.launch !== row.launch || previous.visibility !== row.visibility) {
          return unavailable(labels)
        }
        continue
      }
    } else {
      if (key === 'attendance.makeup') {
        if (makeupId !== undefined) return unavailable(labels)
        makeupId = row.id
      }
      seenIds.set(row.id, row)
    }
    if (key === 'attendance.leave' || key === 'attendance.business_trip' || key === 'attendance.overtime' || key === 'attendance.makeup') {
      attendance.push(row)
      continue
    }
    if (group.kind === 'custom') {
      pushTrailing(`custom:${group.id}`, group.name?.trim() ? group.name : labels.catalogGroupUnnamed, row)
      continue
    }
    const genericDefault = group.kind === 'absent' && (key === 'purchase.request' || key === 'reimbursement.expense')
    if (genericDefault && key === 'purchase.request') purchase.push(row)
    else if (genericDefault) expense.push(row)
    else pushTrailing('ungrouped', labels.categoryEmpty, row)
  }

  const toItem = (row: CatalogRow): PresentedItem => {
    const publication = normalize(row.publication, PUBLICATION)
    const launch = normalize(row.launch, LAUNCH)
    const visibility = normalize(row.visibility, VISIBILITY)
    return {
      id: row.id,
      builtinKey: readBuiltinKey(row),
      name: formName(row, labels),
      publication: publication.value,
      launch: launch.value,
      visibility: visibility.value,
      publicationLabel: publicationLabel(labels, publication.value),
      launchLabel: launchLabel(labels, launch.value),
      visibilityLabel: visibilityLabel(labels, visibility.value),
      reason: publication.unknown || launch.unknown || visibility.unknown ? labels.catalogReasonUnavailable : null,
    }
  }

  const toMakeup = (makeupRows: readonly CatalogRow[]): PresentedItem => {
    const publication = fold(makeupRows, 'publication', PUBLICATION)
    const visibility = fold(makeupRows, 'visibility', VISIBILITY)
    const launch = aggregateLaunch(makeupRows, labels)
    const row = makeupRows[0]!
    const unknown = publication.unknown || visibility.unknown
    const inconsistent = publication.conflict || visibility.conflict
    return {
      id: row.id,
      builtinKey: 'attendance.makeup',
      name: formName(row, labels),
      publication: publication.value,
      launch: launch.value,
      visibility: visibility.value,
      publicationLabel: publicationLabel(labels, publication.value),
      launchLabel: launchLabel(labels, launch.value),
      visibilityLabel: visibilityLabel(labels, visibility.value),
      reason: inconsistent ? labels.catalogReasonMakeupSet : launch.reason ?? (unknown ? labels.catalogReasonUnavailable : null),
    }
  }

  const attendanceItems = (): PresentedItem[] => {
    const items: PresentedItem[] = []
    for (const key of ATTENDANCE_ORDER) {
      for (const row of attendance) {
        if (readBuiltinKey(row) === key) items.push(toItem(row))
      }
    }
    const makeupRows = attendance.filter(row => readBuiltinKey(row) === 'attendance.makeup')
    if (makeupRows.length > 0) items.push(toMakeup(makeupRows))
    return items
  }

  const groups = builtinGroups(labels, attendanceItems(), purchase.map(toItem), expense.map(toItem))
  for (const [id, group] of trailing) {
    groups.push({ id, name: group.name, items: group.rows.map(toItem) })
  }

  const ready = groups.some(group => group.items.length > 0)
  return shell(labels, ready ? 'ready' : 'empty', ready ? null : labels.catalogEmpty, groups)
}

function builtinGroups(labels: CatalogCopy, attendance: PresentedItem[], purchase: PresentedItem[], expense: PresentedItem[]): PresentedGroup[] {
  return [
    { id: 'builtin:attendance', name: labels.catalogGroupAttendance, items: attendance },
    { id: 'builtin:purchase', name: labels.catalogGroupPurchase, items: purchase },
    { id: 'builtin:reimbursement', name: labels.catalogGroupReimbursement, items: expense },
  ]
}
