import { formatUserFieldValue, userFieldValueIds } from '../../approvals/detailField'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import type { BatchPushField } from '../api/batch-push'
import { SEE_IN_TABLE_FIELD_TYPES } from './batch-push-review'
import { formatDateTimeInZone, resolveDateTimeTimezone } from './business-timezone'

type Source = { fields: BatchPushField[]; labelFieldIds?: string[] }
type Data = Record<string, unknown>
const isPerson = (type: string) => ['person', 'user', 'createdBy', 'modifiedBy'].includes(type)

export function isJsonObjectText(value: unknown) {
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return false
  try { return typeof JSON.parse(value) === 'object' } catch { return false }
}

export function isBatchIdentityField(field: BatchPushField) {
  return /^(?:名称|图号|物料(?:名称|编码|编号|图号|号)?|零件(?:名称|号)?|品名|名称规格|材料名称|组件名称|component (?:code|name)|material(?: name| code)?|part (?:name|number)|name|drawing number)$/i.test(field.name.trim())
}

// Removing a post's result column must not promote the next column to the title.
function labelFields({ fields, labelFieldIds }: Source) {
  return fields.filter((field, index) => (index === 0 || isBatchIdentityField(field))
    && (!labelFieldIds || labelFieldIds.includes(field.id)))
}

export function resolveBatchLabelPeople(source: Source & { rows: Array<{ data: Data }> }) {
  const people = labelFields(source).filter(field => isPerson(field.type))
  if (people.length) ensureUserNamesResolved(source.rows.flatMap(row => people.flatMap(field => userFieldValueIds(row.data[field.id]))))
}

export function batchRecordLabel(source: Source, data: Data, fallback: string, isZh: boolean) {
  const parts = new Set<string>()
  for (const field of labelFields(source)) {
    if (SEE_IN_TABLE_FIELD_TYPES.has(field.type)) continue
    const value = data[field.id]
    let text = ''
    if (isPerson(field.type)) {
      if (userFieldValueIds(value).length) text = formatUserFieldValue(value, getResolvedUserName, isZh)
    } else if (field.type === 'dateTime' && value) {
      text = formatDateTimeInZone(value, resolveDateTimeTimezone(field.property)) ?? String(value)
    } else if (typeof value === 'string' || typeof value === 'number') text = String(value).trim()
    if (text && !isJsonObjectText(text)) parts.add(text)
    if (parts.size === 4) break
  }
  return [...parts].join(' · ') || fallback
}
