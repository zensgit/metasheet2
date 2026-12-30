import { afterEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

import { applyTemplateVisibilityFilter, type ApprovalTemplateVisibilityActor } from '../../src/services/ApprovalProductService'

const actor = (more: Partial<ApprovalTemplateVisibilityActor> = {}): ApprovalTemplateVisibilityActor =>
  ({ userId: 'u', departmentIds: ['d'], roles: ['r'], permissions: [], isTemplateManager: false, ...more })

/** What is added to a statement that has one parameter already, and the number of the next one. */
const filter = (who?: ApprovalTemplateVisibilityActor) => {
  const conditions = ['status = $1']
  const params: unknown[] = ['published']
  const next = applyTemplateVisibilityFilter(conditions, params, 2, who)
  return { conditions: conditions.slice(1), params: params.slice(1), next }
}

describe('the approval templates a statement may find', () => {
  afterEach(() => { strict.on = false })

  it('do not depend on the organization the actor names in compatibility mode', () => {
    expect(filter()).toEqual({ conditions: [], params: [], next: 2 })
    expect(filter(actor({ isTemplateManager: true, authenticatedTenantId: 'org-a' }))).toEqual({ conditions: [], params: [], next: 2 })
    const person = filter(actor())
    expect(person).toMatchObject({ params: ['u', ['d'], ['r']], next: 5 })
    expect(filter(actor({ authenticatedTenantId: 'org-a' }))).toEqual(person)
  })

  it('are those of the organization and the system ones in strict mode, for a manager too', () => {
    const [everywhere] = filter(actor()).conditions
    strict.on = true
    const ofOrganization = `TRUE AND (org_id = $2 OR org_attribution = 'system')`
    expect(filter(actor({ isTemplateManager: true, authenticatedTenantId: 'org-a' })))
      .toEqual({ conditions: [ofOrganization], params: ['org-a'], next: 3 })
    expect(filter(actor({ actingOrgId: 'org-b' }))).toEqual({
      conditions: [ofOrganization, everywhere.replace(/\$(\d)/g, (_, number) => `$${Number(number) + 1}`)],
      params: ['org-b', 'u', ['d'], ['r']],
      next: 6,
    })
  })

  it('are none in strict mode when no organization is named', () => {
    strict.on = true
    for (const who of [undefined, actor({ isTemplateManager: true }), actor({ authenticatedTenantId: '' })]) {
      expect(filter(who).conditions[0]).toBe('TRUE AND FALSE')
    }
  })
})
