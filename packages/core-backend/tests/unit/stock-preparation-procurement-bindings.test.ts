import { describe, expect, it, vi } from 'vitest'
import { resolveProcurementFieldBindings } from '../../src/multitable/stock-preparation-procurement-bindings'
import { getObjectFieldId } from '../../src/multitable/provisioning'

const object = 'plm_stock_preparation_sandbox'
const project = 'synthetic'
const registry = () => Promise.resolve({ rows: [{ project_id: project, object_id: object, plugin_name: 'plugin-integration-core' }] })
const field = (key: string, type: string, ownership: string, source = {}) => ({
  id: getObjectFieldId(project, object, key), type,
  property: { stockPreparation: { ownership, ...source } },
})

describe('stock preparation purchase field bindings', () => {
  it('binds only readable, correctly shaped provisioned ids from the registered object', async () => {
    const active = field('active', 'boolean', 'plm_system')
    const purchase = field('makeOrBuy', 'select', 'human_preserved', { optionSource: { type: 'config_info', key: 'make_or_buy' } })
    const denied = field('procurementReply', 'string', 'human_preserved')
    const spoof = { ...denied, id: 'procurementReply' }
    const wrongType = field('procurementDone', 'formula', 'human_preserved')
    const wrongOwner = field('componentName', 'string', 'human_preserved')
    const fields = [active, purchase, denied, spoof, wrongType, wrongOwner]
    const allowed = new Set(fields.filter(f => f !== denied).map(f => f.id))
    expect(await resolveProcurementFieldBindings(registry, 'sheet', fields, allowed)).toEqual({ active: active.id, makeOrBuy: purchase.id })
    const unbound = field('makeOrBuy', 'select', 'human_preserved', { optionSource: { type: 'contract', key: 'make_or_buy' } })
    expect(await resolveProcurementFieldBindings(registry, 'sheet', [unbound], allowed)).toEqual({})
  })

  it('issues only registered review evidence, omitting inaccessible paths and purchase details', async () => {
    const parent = field('parentComponentCode', 'string', 'plm_system')
    const path = field('path', 'string', 'plm_system')
    const reply = field('procurementReply', 'string', 'human_preserved')
    expect(await resolveProcurementFieldBindings(registry, 'sheet', [parent, path, reply],
      new Set([parent.id, reply.id]), 'bomReview')).toEqual({ parentComponentCode: parent.id })
  })

  it('binds warehouse completion only to a readable stored human-owned boolean', async () => {
    const done = field('warehouseDone', 'boolean', 'human_preserved')
    const allowed = new Set([done.id])
    expect(await resolveProcurementFieldBindings(registry, 'sheet', [done], allowed)).toEqual({ warehouseDone: done.id })
    expect(await resolveProcurementFieldBindings(registry, 'sheet', [done], new Set())).toEqual({})
    for (const invalid of [field('warehouseDone', 'formula', 'human_preserved'), field('warehouseDone', 'boolean', 'plm_system')]) {
      expect(await resolveProcurementFieldBindings(registry, 'sheet', [invalid], allowed)).toEqual({})
    }
  })

  it('refuses an unrelated plugin, an absent registry row or unreadable registry', async () => {
    const fields = [field('active', 'boolean', 'plm_system')]
    const allowed = new Set(fields.map(f => f.id))
    for (const query of [
      vi.fn().mockResolvedValue({ rows: [] }), vi.fn().mockRejectedValue(new Error()),
      vi.fn().mockResolvedValue({ rows: [{ project_id: project, object_id: object, plugin_name: 'other' }] }),
    ]) expect(await resolveProcurementFieldBindings(query, 'sheet', fields, allowed)).toEqual({})
  })
})
