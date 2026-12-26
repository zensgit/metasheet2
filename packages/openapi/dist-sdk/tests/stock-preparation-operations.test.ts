import { readFileSync } from 'node:fs'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { components, paths } from '../index'

const spec = JSON.parse(readFileSync(new URL('../../dist/openapi.json', import.meta.url), 'utf8'))
const integration = '/api/integration/stock-preparation/'
const project = integration + 'projects/{projectNo}/'
const batch = integration + 'snapshot-batches/{snapshotBatchId}/'

describe('registered stock preparation contracts', () => {
  it.each([
    [project + 'snapshot-batches', 'get', ['page']],
    [batch + 'dispatch-history', 'get', ['tenantId', 'workspaceId', 'projectId']],
    [batch + 'received-lines', 'get', ['tenantId', 'workspaceId', 'projectId', 'page']],
    [batch + 'changes', 'get', ['page']],
    [project + 'target/material-change-rules', 'get', ['tenantId', 'workspaceId', 'history']],
    [project + 'target/material-change-rules', 'post', ['tenantId', 'workspaceId']],
    [integration + 'material-change-rules/usage', 'get', ['tenantId', 'workspaceId']],
    [integration + 'material-change-rules/plans', 'get', ['tenantId', 'workspaceId']],
    [integration + 'material-change-rules/plans', 'post', ['tenantId', 'workspaceId']],
    [project + 'target/material-change-rules/apply-plan', 'post', ['tenantId', 'workspaceId']],
    [project + 'refresh/deferred-summary', 'get', ['tenantId']],
    [project + 'refresh/change-plans/current', 'get', ['tenantId', 'recordCursor', 'recordLimit', 'receipt', 'quantityReview']],
    [project + 'refresh/change-plans/dispatch-selected', 'post', []],
    [project + 'refresh/executions/{executionId}/confirmed-changes', 'get', ['tenantId', 'recordCursor']],
  ] as const)('publishes %s %s with its accepted selectors', (path, method, keys) => {
    const op = spec.paths[path][method]
    expect(op.parameters.filter((p: { in: string }) => p.in === 'query').map((p: { name: string }) => p.name)).toEqual(keys)
    expect(op.security).toEqual([{ bearerAuth: [] }])
    expect(op.responses['200'].headers['Cache-Control'].schema.enum).toEqual(['private, no-store'])
    expect(Boolean(op.requestBody)).toBe(method === 'post')
  })

  it('publishes the full batch comparison beside the older five kinds, and why a comparison is refused', () => {
    const { details, counts } = spec.components.schemas.StockPrepSnapshotChangePage.properties
    expect(spec.components.schemas.StockPrepSnapshotChangePage.required).not.toContain('details')
    expect(counts.required).toEqual(['added', 'removed', 'increased', 'decreased', 'specChanged'])
    const kinds = details.properties.rows.items.properties.changes.items.enum
    expect(kinds).toHaveLength(15)
    expect(kinds).toContain('levelChanged')
    expect(details.properties.counts.required).toEqual(kinds)
    expect(Object.keys(details.properties.counts.properties)).toEqual(kinds)
    // Rows and review items can name the same line, and parts with one drawing number stay apart by specification.
    expect(details.properties.reviewItems.description).toContain('A row and a review item may refer to the same line')
    expect(details.properties.reviewItems.description).toContain('Lines with position_ambiguous, part_unclear or parent_unclear are matched to none, so no row compares their quantity or position')
    expect(details.properties.reviewItems.description).toContain('Such a row has null quantities and units, and says nothing about them')
    expect(details.properties.reviewItems.description).toContain('several such rows can belong to one item')
    expect(details.properties.reviewItems.description).toContain('With code_missing no row says positionChanged')
    expect(details.properties.rows.items.properties.changes.description).toContain('levelChanged is only for a line without a drawing number')
    const { required, properties } = details.properties.reviewItems.items
    expect(required).not.toContain('specification')
    expect(properties.specification).toMatchObject({ type: 'string', nullable: true })
    expect(properties.reason.enum).toContain('parent_unclear')
    const { responses } = spec.paths[batch + 'changes'].get
    for (const status of ['404', '409']) {
      expect(responses[status].content['application/json'].schema.$ref).toContain('StockPrepSnapshotChangeRefusal')
    }
    type Details = components['schemas']['StockPrepSnapshotChangePage']['details']
    expectTypeOf<undefined>().toMatchTypeOf<Details>()
    expectTypeOf<NonNullable<Details>['rows'][number]['fields'][number]['before']>().toEqualTypeOf<string | number | null>()
  })

  it('permits legacy plans and only the documented non-empty action and manual-field choices', () => {
    const plan = spec.components.schemas.StockPrepMaterialDispositionPlan
    expect(plan.required).toEqual(['preset', 'name', 'overrides'])
    expect(plan.additionalProperties).toBe(false)
    const choices = {
      actions: {
        quantity_increase: ['choose', 'update', 'supplement', 'independent'],
        quantity_decrease: ['choose', 'update'],
        added: ['choose', 'append'],
        spec_changed: ['choose', 'update', 'independent'],
        material_changed: ['choose', 'update', 'independent'],
        designer_changed: ['must', 'warn', 'log'],
        remark_changed: ['must', 'warn', 'log'],
      },
      manual: {
        lead_days: ['keep', 'clear', 'reconfirm'],
        purchase_reply: ['keep', 'clear', 'reconfirm'],
        arrival_date: ['keep', 'recalculate', 'reconfirm'],
        warehouse_status: ['keep', 'initialize', 'reconfirm'],
        owner: ['keep', 'reassign'],
      },
    }
    for (const [name, fields] of Object.entries(choices)) {
      const group = plan.properties[name]
      expect(group).toMatchObject({ type: 'object', minProperties: 1, additionalProperties: false })
      expect(group.properties).toEqual(Object.fromEntries(Object.entries(fields).map(([key, values]) =>
        [key, { type: 'string', enum: values }])))
    }
  })

  it('allows an optional named replacement only in its matching built-in slot', () => {
    type Rules = components['schemas']['StockPrepMaterialChangeRules']
    type Slots = NonNullable<Rules['builtinOverrides']>
    expectTypeOf<keyof Slots>().toEqualTypeOf<'std' | 'custom' | 'spare'>()
    expectTypeOf<NonNullable<Slots['std']>['preset']>().toEqualTypeOf<'std'>()
    expectTypeOf<NonNullable<Slots['custom']>['preset']>().toEqualTypeOf<'custom'>()
    expectTypeOf<NonNullable<Slots['spare']>['preset']>().toEqualTypeOf<'spare'>()
    const rules = spec.components.schemas.StockPrepMaterialChangeRules
    expect(rules.required).toEqual(['active', 'saved'])
    const slots = rules.properties.builtinOverrides
    expect(slots.additionalProperties).toBe(false)
    expect(Object.keys(slots.properties).sort()).toEqual(['custom', 'spare', 'std'])
    for (const id of Object.keys(slots.properties)) {
      expect(slots.properties[id].allOf).toEqual([
        { $ref: '#/components/schemas/StockPrepMaterialDispositionPlan' },
        { type: 'object', properties: { preset: { type: 'string', enum: [id] } } },
      ])
    }
  })

  it('types the shared plan library and the sheet copy of a plan', () => {
    type Schemas = components['schemas']
    type Origin = Schemas['StockPrepRulePlanOrigin']
    expectTypeOf<Origin['planState']>().toEqualTypeOf<'same' | 'updated' | 'retired' | 'unreadable'>()
    expectTypeOf<null>().toMatchTypeOf<Schemas['StockPrepRulePlan']['plan']>()
    expectTypeOf<null>().toMatchTypeOf<Schemas['StockPrepRulePlanSaveRequest']['plan']>()
    expectTypeOf<NonNullable<Schemas['StockPrepRulePlan']['plan']>['preset']>().toEqualTypeOf<'std' | 'custom' | 'spare'>()
    expectTypeOf<null>().toMatchTypeOf<Schemas['StockPrepRulePlanApplied']['origin']>()
    const usage = spec.paths[integration + 'material-change-rules/usage'].get
    const row = usage.responses['200'].content['application/json'].schema.properties.data.properties.items.items
    expect(row.required).toEqual(expect.arrayContaining(['targetId', 'origin']))
    expect(row.properties.origin).toMatchObject({ nullable: true, allOf: [{ $ref: '#/components/schemas/StockPrepRulePlanOrigin' }] })
    expect(spec.components.schemas.StockPrepRulePlanApplyRequest.required)
      .toEqual(['expectedTargetId', 'expectedVersion', 'planId', 'expectedPlanVersion', 'replaceExisting'])
    expect(spec.components.schemas.StockPrepRulePlanSaveRequest.required).toEqual(['planId', 'expectedVersion', 'status', 'plan'])
  })

  it('distinguishes the optional, nullable historical rules from the latest quantity review', () => {
    type Schemas = components['schemas']
    type Page = Schemas['StockPrepCurrentChangePlan']
    type Result = paths['/api/integration/stock-preparation/projects/{projectNo}/refresh/change-plans/current']['get']['responses'][200]['content']['application/json']['data']
    expectTypeOf<Result>().toEqualTypeOf<Page | Schemas['StockPrepLatestQuantityReview']>()
    expectTypeOf<Page['materialRulesAtReceipt']>().toEqualTypeOf<{
      version: number
      active: Schemas['StockPrepMaterialDispositionPlan']
    } | null | undefined>()
    const page = spec.components.schemas.StockPrepCurrentChangePlan
    expect(page.required).not.toContain('materialRulesAtReceipt')
    expect(page.properties.materialRulesAtReceipt).toMatchObject({
      nullable: true, additionalProperties: false, required: ['version', 'active'],
      properties: { version: { minimum: 0 }, active: { $ref: '#/components/schemas/StockPrepMaterialDispositionPlan' } },
    })
    const op = spec.paths[project + 'refresh/change-plans/current'].get
    expect(op.parameters.find((p: { name: string }) => p.name === 'quantityReview').schema.enum).toEqual(['latest'])
    expect(op.responses['200'].content['application/json'].schema.properties.data.oneOf).toEqual([
      { $ref: '#/components/schemas/StockPrepCurrentChangePlan' },
      { $ref: '#/components/schemas/StockPrepLatestQuantityReview' },
    ])
  })

  it('types dispatch choices, confirmation values and the optional execution-check control', () => {
    type Disposition = components['schemas']['StockPrepSelectedDispatchRequest']['disposition']
    expectTypeOf<Extract<Disposition, { mode: 'independent' }>>().toEqualTypeOf<{ mode: 'independent'; holdId: string }>()
    expectTypeOf<components['schemas']['StockPrepConfirmationCell']>().toEqualTypeOf<string | number | boolean | null>()
    type Fill = paths['/api/multitable/sheets/{sheetId}/stock-prep-fill-progress']['post']['responses'][200]['content']['application/json']['data']
    expectTypeOf<Extract<Fill, { available: true }>['executionCheckAvailable']>().toEqualTypeOf<true | undefined>()
    const state = spec.components.schemas.StockPrepMaterialChangeRulesSaved
    expect(state.required).toContain('written')
    expect(spec.components.schemas.StockPrepSnapshotReceivedLines.required).not.toContain('protectedSpecReviews')
  })
})
