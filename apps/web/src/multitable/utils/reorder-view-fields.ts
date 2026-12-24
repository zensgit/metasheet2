import type { MetaField } from '../types'
import { writePersonalConfigMerged, type PersonalConfigWriteClient } from './personal-config-write'

/**
 * Slice 3c — the column-reorder WRITE path, split by personal-vs-shared so the two never cross (design-lock
 * multitable-personal-views-slice3-fe-toggle-design-lock-20260706.md).
 *
 * Two LOAD-BEARING constraints (each has a golden in reorder-view-fields.spec.ts):
 *  1. In personal mode a drag writes ONLY the actor's `personal-config.fieldOrder` — it NEVER calls
 *     `updateField({ order })` (which is the SHARED field order every user sees). The shared path (personal
 *     off) reorders `grid.fields` and persists `field.order` (see planOrderWrites).
 *  2. Writing `fieldOrder` MUST preserve the actor's other personal facets (filter/sort/group/hidden). The
 *     backend PUT replaces the whole config row, so we read-merge-write: fetch the current personal config,
 *     spread it, and set only `fieldOrder`.
 *
 * Personal reorder operates over the user-VISIBLE order (`visibleFieldIds`) — the order the user actually sees
 * and drags — and produces the new visible id list as the personal `fieldOrder`. Shared reorder operates over
 * `grid.fields` to preserve the existing sheet-global `field.order` semantics.
 */
// The reorder client is the shared personal-config write client (get/put) plus the shared-order updateField —
// so the personal write can be handed straight to writePersonalConfigMerged with no shape duplication.
export interface ReorderClient extends PersonalConfigWriteClient {
  updateField(fieldId: string, input: { order: number }): Promise<unknown>
}

/** Move `fromId` to `toId`'s slot within `ids`. Returns null if either id is absent (no-op). */
export function moveWithin(ids: readonly string[], fromId: string, toId: string): string[] | null {
  const arr = [...ids]
  const fromIdx = arr.indexOf(fromId)
  const toIdx = arr.indexOf(toId)
  if (fromIdx < 0 || toIdx < 0) return null
  const [moved] = arr.splice(fromIdx, 1)
  arr.splice(toIdx, 0, moved)
  return arr
}

export interface ReorderViewFieldsParams {
  fromId: string
  toId: string
  /** True iff personal views are enabled AND the active view's personal toggle is ON. */
  isPersonal: boolean
  viewId: string
  /** grid.fields.value — the shared field list, with each field's stored `order`. */
  sharedFields: readonly MetaField[]
  /** grid.visibleFields ids — the user-visible order the personal drag reorders. */
  visibleFieldIds: readonly string[]
  client: ReorderClient
  /** Apply the shared reorder locally (grid.fields.value = arr). */
  onSharedOrder: (fields: MetaField[]) => void
  /** Apply the personal reorder locally, optimistically (grid.fieldOrder.value = ids). */
  onPersonalOrder: (ids: string[]) => void
}

/**
 * What PATCH /fields/:fieldId { order } does on the server: the fields between the old and the new number move one step
 * towards the old one, then the field takes the new number.
 */
function applyOrderWrite(orders: Map<string, number>, fieldId: string, next: number): void {
  const current = orders.get(fieldId)!
  for (const [id, order] of orders) {
    if (order >= next && order < current) orders.set(id, order + 1)
    else if (order > current && order <= next) orders.set(id, order - 1)
  }
  orders.set(fieldId, next)
}

/** The writes that, sent one after another, store the fields as `ids`; and the numbers they leave behind. */
function planOrderWrites(ids: readonly string[], stored: ReadonlyMap<string, number>, fromId: string, toId: string) {
  let orders = new Map(stored)
  let writes: Array<{ fieldId: string; order: number }> = []
  const write = (fieldId: string, order: number) => {
    applyOrderWrite(orders, fieldId, order)
    writes.push({ fieldId, order })
  }
  // The leading fields whose number is below that of every field after them: these are in place.
  const inPlace = () => {
    const count = ids.findIndex((id, index) => ids.slice(index + 1).some((later) => orders.get(later)! <= orders.get(id)!))
    return count < 0 ? ids.length : count
  }
  // The dragged field takes the number of the one it was dropped on; the server moves the others.
  write(fromId, stored.get(toId)!)
  if (inPlace() === ids.length) return { orders, writes }
  // Not enough where fields share a number (older half-saved drags). Then put every field that is not in place behind
  // all others, in turn. Each such write can take one off the numbers written before it, hence the gap of `ids.length`.
  orders = new Map(stored)
  writes = []
  const behindAll = Math.max(...stored.values()) + ids.length
  for (let index = inPlace(); index < ids.length; index += 1) write(ids[index], behindAll + index)
  return { orders, writes }
}

/** Rejects when a write was refused or failed; the writes after it are not sent. */
export async function reorderViewFields(params: ReorderViewFieldsParams): Promise<void> {
  if (params.isPersonal) {
    // --- Personal path (constraint 1: NEVER updateField; constraint 2: preserve other facets) ---
    const order = moveWithin(params.visibleFieldIds, params.fromId, params.toId)
    if (!order) return
    params.onPersonalOrder(order) // optimistic — the grid re-renders columns immediately
    // Constraint 2 write goes through the SINGLE shared read-merge-write entry point (fail-closed on non-404).
    // One implementation of "merge this patch over the actor's current personal config" serves both the reorder
    // path and the in-place facet edits — so the fail-closed guard can never drift on just one side (post-3c/3d
    // dedup; see utils/personal-config-write.ts).
    await writePersonalConfigMerged(params.client, params.viewId, { fieldOrder: order })
    return
  }

  // --- Shared path: one write at a time. Sent together they shift each other's rows and end in another order. ---
  const byId = new Map(params.sharedFields.map((field) => [field.id, field]))
  const ids = moveWithin([...byId.keys()], params.fromId, params.toId)
  if (!ids) return
  const stored = new Map(params.sharedFields.map((field) => [field.id, field.order ?? 0]))
  const { orders, writes } = planOrderWrites(ids, stored, params.fromId, params.toId)
  params.onSharedOrder(ids.map((id) => ({ ...byId.get(id)!, order: orders.get(id) })))
  for (const { fieldId, order } of writes) await params.client.updateField(fieldId, { order })
}
