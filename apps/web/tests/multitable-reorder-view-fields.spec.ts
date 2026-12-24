/**
 * Slice 3c — column-reorder write path (personal vs shared). Goldens for the two load-bearing constraints:
 *  C1: personal mode ⇒ writes ONLY personal-config.fieldOrder, NEVER updateField (shared order untouched);
 *      shared mode ⇒ the updateField path, no personal-config call.
 *  C2: writing fieldOrder PRESERVES the actor's other personal facets (read-merge-write).
 *
 * Design: docs/development/multitable-personal-views-slice3-fe-toggle-design-lock-20260706.md
 */
import { describe, it, expect, vi } from 'vitest'

import { reorderViewFields, moveWithin, type ReorderClient } from '../src/multitable/utils/reorder-view-fields'
import type { MetaField } from '../src/multitable/types'

const field = (id: string, order?: number): MetaField => ({ id, name: id, type: 'string', order })

function mockClient(overrides: Partial<ReorderClient> = {}): ReorderClient {
  return {
    updateField: vi.fn(async () => ({})),
    getPersonalViewConfig: vi.fn(async () => ({ config: null })),
    putPersonalViewConfig: vi.fn(async () => ({})),
    ...overrides,
  }
}

describe('moveWithin', () => {
  it('moves fromId into toId\'s slot; returns null when either id is absent', () => {
    expect(moveWithin(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
    expect(moveWithin(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a'])
    expect(moveWithin(['a', 'b'], 'ghost', 'a')).toBeNull()
  })
})

describe('reorderViewFields — C1 write-target routing', () => {
  it('SHARED (isPersonal=false): reorders grid.fields + writes the dragged field only; NO personal-config call', async () => {
    const client = mockClient()
    const onSharedOrder = vi.fn()
    const onPersonalOrder = vi.fn()
    await reorderViewFields({
      fromId: 'c', toId: 'a', isPersonal: false, viewId: 'v1',
      sharedFields: [field('a', 0), field('b', 1), field('c', 2)],
      visibleFieldIds: ['a', 'b', 'c'],
      client, onSharedOrder, onPersonalOrder,
    })
    expect(onSharedOrder).toHaveBeenCalledWith([field('c', 0), field('a', 1), field('b', 2)])
    expect(vi.mocked(client.updateField).mock.calls).toEqual([['c', { order: 0 }]])
    // shared drag must NEVER touch the personal config, and never the personal apply
    expect(client.putPersonalViewConfig).not.toHaveBeenCalled()
    expect(client.getPersonalViewConfig).not.toHaveBeenCalled()
    expect(onPersonalOrder).not.toHaveBeenCalled()
  })

  it('PERSONAL (isPersonal=true): writes personal-config.fieldOrder over the VISIBLE order; NEVER updateField', async () => {
    const client = mockClient()
    const onSharedOrder = vi.fn()
    const onPersonalOrder = vi.fn()
    await reorderViewFields({
      fromId: 'c', toId: 'a', isPersonal: true, viewId: 'v1',
      sharedFields: [field('a'), field('b'), field('c'), field('hidden')],
      visibleFieldIds: ['a', 'b', 'c'], // personal reorders the VISIBLE order, not sharedFields
      client, onSharedOrder, onPersonalOrder,
    })
    expect(onPersonalOrder).toHaveBeenCalledWith(['c', 'a', 'b'])
    expect(client.putPersonalViewConfig).toHaveBeenCalledWith('v1', { fieldOrder: ['c', 'a', 'b'] })
    // C1: the SHARED field order is never written in personal mode
    expect(client.updateField).not.toHaveBeenCalled()
    expect(onSharedOrder).not.toHaveBeenCalled()
  })

  it('no-op when fromId/toId is not in the relevant list (personal uses visibleFieldIds)', async () => {
    const client = mockClient()
    await reorderViewFields({
      fromId: 'ghost', toId: 'a', isPersonal: true, viewId: 'v1',
      sharedFields: [field('a'), field('b')], visibleFieldIds: ['a', 'b'],
      client, onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })
    expect(client.putPersonalViewConfig).not.toHaveBeenCalled()
    expect(client.getPersonalViewConfig).not.toHaveBeenCalled()
  })
})

describe('reorderViewFields — C2 preserve other personal facets (read-merge-write)', () => {
  it('an existing personal row with filter/sort/hidden ⇒ PUT keeps them, only fieldOrder changes', async () => {
    const existing = {
      filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'a', operator: 'is', value: 'x' }] },
      sortInfo: { fieldId: 'b', direction: 'desc' },
      hiddenFieldIds: ['z'],
    }
    const client = mockClient({ getPersonalViewConfig: vi.fn(async () => ({ config: { ...existing } })) })
    await reorderViewFields({
      fromId: 'c', toId: 'a', isPersonal: true, viewId: 'v1',
      sharedFields: [field('a'), field('b'), field('c')], visibleFieldIds: ['a', 'b', 'c'],
      client, onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })
    expect(client.getPersonalViewConfig).toHaveBeenCalledWith('v1')
    expect(client.putPersonalViewConfig).toHaveBeenCalledWith('v1', {
      ...existing,
      fieldOrder: ['c', 'a', 'b'],
    })
  })

  it('no existing row (config: null) ⇒ PUT creates it with just fieldOrder', async () => {
    const client = mockClient({ getPersonalViewConfig: vi.fn(async () => ({ config: null })) })
    await reorderViewFields({
      fromId: 'b', toId: 'a', isPersonal: true, viewId: 'v1',
      sharedFields: [field('a'), field('b')], visibleFieldIds: ['a', 'b'],
      client, onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })
    expect(client.putPersonalViewConfig).toHaveBeenCalledWith('v1', { fieldOrder: ['b', 'a'] })
  })

  it('GET failure (404 no row / flag flip) ⇒ still writes fieldOrder, does not throw', async () => {
    const client = mockClient({
      getPersonalViewConfig: vi.fn(async () => { throw Object.assign(new Error('not found'), { status: 404 }) }),
    })
    await expect(reorderViewFields({
      fromId: 'b', toId: 'a', isPersonal: true, viewId: 'v1',
      sharedFields: [field('a'), field('b')], visibleFieldIds: ['a', 'b'],
      client, onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })).resolves.toBeUndefined()
    expect(client.putPersonalViewConfig).toHaveBeenCalledWith('v1', { fieldOrder: ['b', 'a'] })
  })

  it('FAIL-CLOSED: a non-404 GET failure (500 / network) ⇒ REJECTS and does NOT PUT (never overwrites other facets)', async () => {
    const client = mockClient({
      getPersonalViewConfig: vi.fn(async () => { throw Object.assign(new Error('server error'), { status: 500 }) }),
    })
    await expect(reorderViewFields({
      fromId: 'b', toId: 'a', isPersonal: true, viewId: 'v1',
      sharedFields: [field('a'), field('b')], visibleFieldIds: ['a', 'b'],
      client, onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })).rejects.toThrow('server error')
    // The whole point: on a transient read failure we must NOT blind-write { fieldOrder } and wipe the row.
    expect(client.putPersonalViewConfig).not.toHaveBeenCalled()
  })
})

describe('reorderViewFields — the shared order the server ends up with', () => {
  /** The order part of PATCH /fields/:fieldId (univer-meta.ts), one row per field of the sheet. */
  function makeServer(start: Record<string, number>) {
    const rows = new Map(Object.entries(start))
    let open = 0
    const updateField = vi.fn(async (fieldId: string, { order: desired }: { order: number }) => {
      open += 1
      expect(open).toBe(1) // overlapping writes shift each other's rows (and deadlock)
      expect(Number.isInteger(desired) && desired >= 0).toBe(true)
      await Promise.resolve()
      const current = rows.get(fieldId)!
      if (desired < current) {
        for (const [id, order] of rows) if (order >= desired && order < current && id !== fieldId) rows.set(id, order + 1)
      } else if (desired > current) {
        for (const [id, order] of rows) if (order > current && order <= desired && id !== fieldId) rows.set(id, order - 1)
      }
      rows.set(fieldId, desired)
      open -= 1
    })
    // ORDER BY "order", id
    const read = () => [...rows].map(([id, order]) => field(id, order))
      .sort((a, b) => a.order! - b.order! || (a.id < b.id ? -1 : 1))
    return { updateField, read }
  }

  /** Drags every field onto every other one, each time from `start`. `unseen`: fields this member is not sent. */
  async function dragAll(start: Record<string, number>, unseen: string[] = []): Promise<void> {
    const ids = Object.keys(start).filter((id) => !unseen.includes(id))
    const distinct = new Set(ids.map((id) => start[id])).size === ids.length
    for (const fromId of ids) for (const toId of ids) {
      if (fromId === toId) continue
      const server = makeServer(start)
      const sharedFields = server.read().filter((f) => !unseen.includes(f.id))
      let shown: MetaField[] = []
      await reorderViewFields({
        fromId, toId, isPersonal: false, viewId: 'v1', sharedFields, visibleFieldIds: [],
        client: mockClient({ updateField: server.updateField }), onSharedOrder: (fields) => { shown = fields }, onPersonalOrder: vi.fn(),
      })
      const wanted = moveWithin(sharedFields.map((f) => f.id), fromId, toId)
      const stored = server.read().filter((f) => !unseen.includes(f.id))
      const label = `${JSON.stringify(start)} ${fromId}->${toId}`
      expect(stored.map((f) => f.id), label).toEqual(wanted)
      // No two share a number, so no read can swap them, and the screen holds the stored numbers for the next drag.
      expect(new Set(stored.map((f) => f.order)).size, label).toBe(stored.length)
      expect(shown, label).toEqual(stored)
      if (distinct) expect(server.updateField, label).toHaveBeenCalledTimes(1)
      else expect(server.updateField.mock.calls.length, label).toBeLessThanOrEqual(ids.length)
    }
  }

  it('every drag from every start over 4 fields: distinct, shared and all-equal numbers', async () => {
    for (let code = 0; code < 4 ** 4; code += 1) {
      await dragAll({ a: code % 4, b: Math.floor(code / 4) % 4, c: Math.floor(code / 16) % 4, d: Math.floor(code / 64) })
    }
  })

  it('longer sheets with gaps, shared numbers and fields this member is not sent', async () => {
    let seed = 7
    const random = (below: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % below }
    for (let round = 0; round < 60; round += 1) {
      const start = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'x', 'y'].map((id) => [id, random(round % 2 ? 9 : 40)]))
      await dragAll(start, ['x', 'y'])
    }
  })

  it('fields in place in front of a shared number are not written', async () => {
    const server = makeServer({ a: 0, b: 1, c: 2, d: 2, e: 3 })
    await reorderViewFields({
      fromId: 'e', toId: 'd', isPersonal: false, viewId: 'v1', sharedFields: server.read(), visibleFieldIds: [],
      client: mockClient({ updateField: server.updateField }), onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })
    expect(server.read().map((f) => f.id)).toEqual(['a', 'b', 'c', 'e', 'd'])
    expect(server.updateField.mock.calls.map(([id]) => id)).toEqual(['c', 'e', 'd'])
  })

  it('a write that fails is reported to the caller and the ones after it are not sent', async () => {
    const updateField = vi.fn(async () => ({}))
    updateField.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('deadlock detected'))
    await expect(reorderViewFields({
      fromId: 'c', toId: 'a', isPersonal: false, viewId: 'v1',
      sharedFields: [field('a', 0), field('b', 0), field('c', 0)], visibleFieldIds: [],
      client: mockClient({ updateField }), onSharedOrder: vi.fn(), onPersonalOrder: vi.fn(),
    })).rejects.toThrow('deadlock detected')
    expect(updateField).toHaveBeenCalledTimes(2)
  })
})
