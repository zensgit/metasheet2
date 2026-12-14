import type { FormField, FormSchema, NodeFieldAccess } from '../../types/approval'
import { getVisibleFormFields, isEmptyValue } from '../../approvals/fieldVisibility'

// These are the existing runtime form controls whose wire values the handler endpoint accepts.
// Binding-backed fields (attachments, linked records, departments) require a different write path.
const EDITABLE_TYPES = new Set(['text', 'textarea', 'number', 'date', 'datetime', 'select', 'multi-select', 'user', 'date_range'])

export interface HandlerFieldState {
  field: FormField
  access: NodeFieldAccess
  editable: boolean
  required: boolean
  value: unknown
  reason: 'readonly' | 'unsupported' | 'unavailable' | null
}

export function handlerFieldStates(
  schema: FormSchema | null | undefined,
  snapshot: Record<string, unknown> | null | undefined,
  access: Record<string, NodeFieldAccess> | null | undefined,
  writes: Record<string, unknown>,
  independent = false,
): HandlerFieldState[] {
  if (!schema) return []
  const original = snapshot ?? {}
  // A prefilled value is still part of the original visibility check. It cannot discharge
  // an independent participant's own required answer.
  const effective = { ...original, ...writes }
  if (independent) {
    for (const [id, permission] of Object.entries(access ?? {})) {
      if (permission === 'required' && !Object.prototype.hasOwnProperty.call(writes, id)) delete effective[id]
    }
  }
  const visible = new Set(getVisibleFormFields(schema, effective).map(field => field.id))
  const previouslyVisible = new Set(getVisibleFormFields(schema, original).map(field => field.id))
  return schema.fields.flatMap(field => {
    const permission = access?.[field.id] ?? 'editable'
    // Required-at-node uses the union of pre/post-write visibility on the server. Keep such a
    // field on screen even if another edit would hide it, so its obligation remains fillable.
    if (permission === 'hidden' || (!visible.has(field.id) && !(permission === 'required' && previouslyVisible.has(field.id)))) return []
    if (field.type === 'explanation') return []
    const supported = EDITABLE_TYPES.has(field.type)
    const editable = access != null && (permission === 'editable' || permission === 'required') && supported
    return [{
      field, access: permission, editable, required: permission === 'required', value: effective[field.id],
      reason: access == null ? 'unavailable' : permission === 'readonly' ? 'readonly' : !supported ? 'unsupported' : null,
    }]
  })
}

/** Required-at-node checks use the backend's emptiness semantics, including a valid numeric zero. */
export function handlerFieldsMissingRequired(states: HandlerFieldState[]): boolean {
  return states.some(state => state.required && isEmptyValue(state.value))
}

/** Only edited, currently writable keys leave the dialog; never echo the full snapshot. */
export function handlerFieldWrites(states: HandlerFieldState[], writes: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(states
    .filter(state => state.editable && Object.prototype.hasOwnProperty.call(writes, state.field.id))
    .map(state => [state.field.id, writes[state.field.id] ?? null]))
}
