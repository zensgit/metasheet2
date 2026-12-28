import { sanitizeCsvCell, sanitizeCsvRow } from '../utils/csvFormulaCell'

import { checkOpenIdHeaders, openIdHeader } from './openIdImport'
import { onboardingColumns, parseBatchOnboardingFields, type BatchOnboardingFields } from './batchOnboardingFields'

const importLabels = { name: '姓名', email: '邮箱', roleId: '分配角色', department: '部门', ...onboardingColumns, attendanceGroupId: '考勤组', defaultShiftId: '默认班次' }
export const USER_IMPORT_HEADERS = Object.values(importLabels)
function importHeaders(reviewEnabled: boolean): string[] {
  return reviewEnabled ? [...USER_IMPORT_HEADERS, openIdHeader] : USER_IMPORT_HEADERS
}
const referenceHeaders = ['参考类别', '参考名称或说明', '参考填写值', '参考所属组织']

export function normalizeImportRows(rows: Record<string, string>[]) {
  return rows.filter(row => !referenceHeaders.some(key => row[key]?.trim()) ||
    Object.entries(row).some(([key, value]) => !referenceHeaders.includes(key) && value.trim())
  ).map(row => Object.fromEntries(Object.entries(importLabels).map(([key, label]) => [key, row[label] || row[key] || ''])))
}
export const USER_UPDATE_HEADERS = ['userId', 'email', 'name', 'roleId', 'department', 'isActive', 'roleIds'] as const
export const ADMIN_USER_BATCH_LIMIT = 100

/** Blank roleId on update means keep the current RBAC roles. Over-limit files are rejected whole. */
export function describeImportLimitExceeded(rowCount: number, limit = ADMIN_USER_BATCH_LIMIT): string | null {
  if (!Number.isFinite(rowCount) || rowCount <= limit) return null
  const total = Math.floor(rowCount)
  const over = total - limit
  return `共 ${total} 行，超出 ${over} 行，一次最多 ${limit} 行。未写入任何数据。`
}

function exportedRoleIds(roleIds: readonly string[] | null | undefined): string {
  return [...new Set((roleIds ?? []).map((roleId) => roleId.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right))
    .join(';')
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type ImportPreviewRow = {
  orgId?: string
  onboarding?: BatchOnboardingFields
  index: number
  name: string
  email: string
  roleId: string
  department: string
  ok: boolean
  message: string
}

export type UpdatePreviewRow = {
  index: number
  userId: string
  email: string
  name: string
  roleId: string
  department: string | undefined
  isActive: string
  ok: boolean
  message: string
  changes: Array<{ field: string; before: string; after: string }>
}

export function buildImportSheet(excel: typeof import('xlsx').utils, reviewEnabled: boolean) {
  const headers = importHeaders(reviewEnabled)
  const sheet = excel.aoa_to_sheet([headers])
  sheet['!cols'] = headers.map(() => ({ wch: 22 }))
  if (reviewEnabled) {
    // Preserve leading zeros and long identifiers when the administrator types into the template.
    excel.sheet_add_aoa(sheet, Array.from({ length: ADMIN_USER_BATCH_LIMIT }, () => [{ t: 's', v: '', z: '@' }]),
      { origin: { r: 1, c: headers.indexOf(openIdHeader) } })
  }
  return sheet
}

export function buildImportTemplateCsv(reference: string[][] = [], reviewEnabled = false): string {
  const columns = importHeaders(reviewEnabled)
  const headers = [...columns, ...referenceHeaders]
  const blanks = columns.map(() => '')
  const rows = [headers, ...reference.map(line => [...blanks, ...line])]
  return '\ufeff' + rows.map(row => sanitizeCsvRow(row)).join('\n') + '\n'
}

export function buildUpdateExportCsv(users: Array<{
  id: string
  email: string | null
  name: string | null
  role: string
  roleIds?: readonly string[] | null
  department?: string | null
  is_active: boolean
}>, reviewEnabled = false): string {
  const lines = [sanitizeCsvRow(reviewEnabled ? [...USER_UPDATE_HEADERS, openIdHeader] : USER_UPDATE_HEADERS)]
  for (const user of users) {
    lines.push(sanitizeCsvRow([
      user.id,
      user.email || '',
      user.name || '',
      // The profile field `role` (often "user") is not an RBAC role id. Leave roleId blank
      // so re-import keeps every assigned role. Real role ids are listed in roleIds.
      '',
      user.department || '',
      user.is_active ? 'true' : 'false',
      exportedRoleIds(user.roleIds),
      ...(reviewEnabled ? [''] : []),
    ]))
  }
  return `\ufeff${lines.join('\n')}\n`
}

export function parsePastedEmails(text: string): string[] {
  const found = text.split(/[\s,;，；]+/).map((item) => item.trim().toLowerCase()).filter(Boolean)
  return [...new Set(found)]
}

export function parseCsv(text: string): Array<Record<string, string>> {
  const cleaned = text.replace(/^\ufeff/, '').trim()
  if (!cleaned) return []
  const table = parseCsvTable(cleaned)
  if (table.length === 0) return []
  const headers = table[0].map((cell) => cell.trim())
  checkOpenIdHeaders(headers)
  return table.slice(1).filter((line) => line.some((cell) => cell.trim())).map((line) => {
    const record: Record<string, string> = {}
    headers.forEach((header, index) => {
      record[header] = (line[index] || '').trim()
    })
    return record
  })
}

type CatalogOption = { id: string; name: string; orgId?: string }
type ImportCatalog = Partial<Record<'roleId' | 'attendanceGroupId' | 'defaultShiftId', readonly CatalogOption[]>>

export function validateImportRows(rows: Array<Record<string, string>>, knownRoleIds: ReadonlySet<string>, catalog: ImportCatalog = {}): ImportPreviewRow[] {
  const seen = new Set<string>()
  return rows.map((input, index) => {
    const row = { ...input }
    let catalogError = ''
    for (const key of ['roleId', 'attendanceGroupId', 'defaultShiftId'] as const) {
      const value = row[key]?.trim()
      const choices = catalog[key]
      if (!value || !choices || choices.some(item => item.id === value)) continue
      const matches = choices.filter(item => item.name === value)
      if (matches.length === 1) row[key] = matches[0].id
      else if (matches.length > 1) catalogError = importLabels[key] + '名称重复，请复制填写参考中的 ID'
      else if (key !== 'roleId') catalogError = importLabels[key] + '不在当前可选列表中'
    }
    const email = (row.email || '').trim().toLowerCase()
    const name = (row.name || '').trim()
    const roleId = (row.roleId || '').trim()
    const department = (row.department || '').trim()
    let message = '可以导入'
    let ok = true
    if (!EMAIL_PATTERN.test(email)) {
      ok = false
      message = '邮箱格式不正确'
    } else if (seen.has(email)) {
      ok = false
      message = '本批中邮箱重复'
    } else if (roleId && !knownRoleIds.has(roleId)) {
      ok = false
      message = '角色不存在'
    } else if (name && (name.length < 2 || name.length > 100)) {
      ok = false
      message = '姓名需为 2–100 个字符'
    }
    if (email) seen.add(email)
    if (catalogError) { ok = false; message = catalogError }
    const parsed = parseBatchOnboardingFields(row)
    if (ok && parsed.error !== undefined) { ok = false; message = parsed.error }
    const groupOrg = catalog.attendanceGroupId?.find(group => group.id === parsed.fields?.attendanceGroupId)?.orgId
    const shiftOrg = catalog.defaultShiftId?.find(shift => shift.id === parsed.fields?.defaultShiftId)?.orgId
    const orgId = groupOrg || shiftOrg
    if (ok && new Set([groupOrg, shiftOrg, parsed.fields?.attendanceOrgId].filter(Boolean)).size > 1) {
      ok = false
      message = '考勤组、默认班次和所属组织必须一致'
    }
    const extra = parsed.fields && Object.keys(parsed.fields).length ? { onboarding: parsed.fields } : {}
    return { index, name, email, roleId, department, ...(orgId ? { orgId } : {}), ...extra, ok, message }
  })
}

function listedRoleIds(user: { roleIds?: readonly string[] | null }): string[] {
  return [...new Set((user.roleIds ?? []).map((roleId) => roleId.trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right))
}

export function previewUpdateRows(
  rows: Array<Record<string, string>>,
  users: Array<{ id: string; email: string | null; name: string | null; role: string; roleIds?: readonly string[] | null; department?: string | null; is_active: boolean }>,
  knownRoleIds: ReadonlySet<string>,
): UpdatePreviewRow[] {
  const byId = new Map(users.map((user) => [user.id, user]))
  const byEmail = new Map(users.filter((user) => user.email).map((user) => [String(user.email).toLowerCase(), user]))
  return rows.map((row, index) => {
    const userId = (row.userId || '').trim()
    const email = (row.email || '').trim().toLowerCase()
    const roleId = (row.roleId || '').trim()
    const department = row.department
    const isActive = (row.isActive || '').trim()
    const changes: UpdatePreviewRow['changes'] = []
    const idUser = userId ? byId.get(userId) : undefined
    const emailUser = email ? byEmail.get(email) : undefined
    const identitiesDisagree = Boolean(userId && email && (
      (idUser && (idUser.email || '').toLowerCase() !== email)
      || (!idUser && emailUser && emailUser.id !== userId)
    ))
    if (identitiesDisagree) {
      return {
        index,
        userId,
        email,
        name: row.name || '',
        roleId,
        department,
        isActive,
        ok: false,
        message: '用户 ID 与邮箱不是同一个人',
        changes,
      }
    }
    const user = idUser || emailUser || null
    if (!user) {
      return {
        index, userId, email, name: row.name || '', roleId, department, isActive,
        ok: Boolean(userId || email),
        message: userId || email ? '当前列表里没有此人，提交时按邮箱或用户 ID 再匹配' : '需要用户 ID 或邮箱',
        changes,
      }
    }
    if (roleId && !knownRoleIds.has(roleId)) {
      return {
        index, userId: user.id, email: user.email || email, name: row.name || user.name || '', roleId, department, isActive,
        ok: false, message: '角色不存在', changes,
      }
    }
    const nameNeedsServerPreview = Boolean(row.name && (
      row.name.length < 2 || row.name.length > 100 || row.name !== row.name.trim() || /[<>'"&;]/.test(row.name)
    ))
    if (row.name && !nameNeedsServerPreview && row.name !== (user.name || '')) {
      changes.push({ field: '姓名', before: user.name || '', after: row.name })
    }
    if (department !== undefined && department !== (user.department || '')) {
      changes.push({ field: '部门', before: user.department || '', after: department })
    }
    if (roleId) {
      const currentIds = listedRoleIds(user)
      const sameMembership = currentIds.length === 1 && currentIds[0] === roleId
      if (!sameMembership && (currentIds.length > 0 || roleId !== user.role)) {
        changes.push({
          field: '角色',
          before: currentIds.length > 0 ? currentIds.join(';') : user.role,
          after: roleId,
        })
      }
    }
    if (isActive === 'true' || isActive === 'false') {
      const next = isActive === 'true'
      if (next !== user.is_active) changes.push({ field: '状态', before: user.is_active ? '启用' : '停用', after: next ? '启用' : '停用' })
    }
    return {
      index,
      userId: user.id,
      email: user.email || email,
      name: row.name || '',
      roleId,
      department,
      isActive,
      ok: true,
      message: nameNeedsServerPreview ? '姓名待服务端预览核对' : changes.length ? '将更新' : '没有变化',
      changes,
    }
  })
}

export const REIMPORT_PROPOSED_CODE = 'DRY_RUN'
export const REIMPORT_UNCHANGED_CODE = 'UNCHANGED'

export type ReimportReceiptPhase = 'preview' | 'confirmed'

export type ReimportReceipt = {
  phase: ReimportReceiptPhase
  trustworthy: boolean
  totalsKnown: boolean
  pending: number
  updated: number
  unchanged: number
  failed: number
  text: string
}

function wholeRowCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function reimportFallback(successCount: number | null, failureCount: number | null, phase: ReimportReceiptPhase): ReimportReceipt {
  const totalsKnown = successCount !== null && failureCount !== null
  return {
    phase,
    trustworthy: false,
    totalsKnown,
    pending: 0,
    updated: 0,
    unchanged: 0,
    failed: 0,
    text: totalsKnown ? `处理成功 ${successCount} 行、失败 ${failureCount} 行；无完整逐行明细` : '服务端未提供完整结果统计',
  }
}

function reimportResultIndexesFit(results: ReadonlyArray<unknown>): boolean {
  const seen = new Set<number>()
  for (const row of results) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false
    if (!Object.prototype.hasOwnProperty.call(row, 'index')) return false
    const index = (row as { index?: unknown }).index
    if (typeof index !== 'number' || !Number.isInteger(index)) return false
    if (index < 0 || index >= results.length || seen.has(index)) return false
    seen.add(index)
  }
  return seen.size === results.length
}

/** Classify each returned row only when it covers the submitted items and index, ok, code, totals, and phase agree. */
export function describeReimportReceipt(
  phase: ReimportReceiptPhase,
  input: unknown,
  submittedCount: number,
): ReimportReceipt {
  const report = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
  const successCount = wholeRowCount(report.successCount)
  const failureCount = wholeRowCount(report.failureCount)
  if (successCount === null || failureCount === null) return reimportFallback(successCount, failureCount, phase)
  const phaseAgrees = phase === 'preview' ? report.dryRun === true : report.dryRun === false
  if (!phaseAgrees || !Array.isArray(report.results) || report.results.length !== successCount + failureCount || report.results.length !== submittedCount) {
    return reimportFallback(successCount, failureCount, phase)
  }
  if (!reimportResultIndexesFit(report.results)) return reimportFallback(successCount, failureCount, phase)

  let pending = 0
  let updated = 0
  let unchanged = 0
  let failed = 0
  let okCount = 0
  for (const row of report.results) {
    const record = row as Record<string, unknown>
    if (typeof record.ok !== 'boolean') return reimportFallback(successCount, failureCount, phase)
    if (!Object.prototype.hasOwnProperty.call(record, 'code')) return reimportFallback(successCount, failureCount, phase)
    const code = record.code
    if (record.ok) {
      okCount += 1
      if (code === REIMPORT_UNCHANGED_CODE) unchanged += 1
      else if (phase === 'preview' && code === REIMPORT_PROPOSED_CODE) pending += 1
      else if (phase === 'confirmed' && code === null) updated += 1
      else return reimportFallback(successCount, failureCount, phase)
    } else if (code === REIMPORT_PROPOSED_CODE || code === REIMPORT_UNCHANGED_CODE || code === null) {
      return reimportFallback(successCount, failureCount, phase)
    } else if (typeof code !== 'string' || code.length === 0) {
      return reimportFallback(successCount, failureCount, phase)
    } else {
      failed += 1
    }
  }

  const changed = phase === 'preview' ? pending : updated
  if (okCount !== successCount || failed !== failureCount || changed + unchanged !== successCount) {
    return reimportFallback(successCount, failureCount, phase)
  }
  const text = phase === 'preview'
    ? `待更新 ${pending} 行、无变化 ${unchanged} 行、失败 ${failed} 行`
    : `已更新 ${updated} 行、无变化 ${unchanged} 行、失败 ${failed} 行`
  return { phase, trustworthy: true, totalsKnown: true, pending, updated, unchanged, failed, text }
}

export function escapeCsv(value: string): string {
  return sanitizeCsvCell(value)
}

function parseCsvTable(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        cell += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
      continue
    }
    if (char === ',') {
      row.push(cell)
      cell = ''
      continue
    }
    if (char === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      continue
    }
    if (char !== '\r') cell += char
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}
