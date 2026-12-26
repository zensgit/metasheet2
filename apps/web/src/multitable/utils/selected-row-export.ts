import type { LinkedRecordSummary, MetaAttachment, MetaField, PersonSummary } from '../types'
import { dateTimeExportText } from './field-display'
import { userNameLabel } from './meta-comment-labels'
import { isRichLongTextField, richLongTextToPlainTextFE } from './rich-longtext'

export type ExportRowNames = {
  links?: Record<string, LinkedRecordSummary[]>
  people?: Record<string, PersonSummary[]>
  attachments?: Record<string, MetaAttachment[]>
}

/**
 * One cell of the "selected rows" export, built in the browser. Links, people and files go out by name, never by id,
 * as the server's "all rows" export writes them.
 */
export function selectedRowExportValue(
  field: Pick<MetaField, 'id' | 'type' | 'property'>,
  value: unknown,
  names: ExportRowNames,
  isZh: boolean,
): string | number | boolean {
  if (value === null || value === undefined) return ''
  if (field.type === 'link') return (names.links?.[field.id] ?? []).map((item) => item.display).filter(Boolean).join(', ')
  if (field.type === 'attachment') {
    return (names.attachments?.[field.id] ?? []).filter((file) => file.filename !== file.id).map((file) => file.filename).join(', ')
  }
  if (field.type === 'person' || field.type === 'createdBy' || field.type === 'modifiedBy') {
    const people = new Map((names.people?.[field.id] ?? []).map((person) => [person.id, person.display]))
    return (Array.isArray(value) ? value : [value])
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      .map((id) => userNameLabel(people.get(id), id, isZh))
      .join(', ')
  }
  if (isRichLongTextField(field)) return richLongTextToPlainTextFE(value)
  const wallClock = dateTimeExportText(field, value)
  if (wallClock !== null) return wallClock
  if (typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))).join('; ')
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}
