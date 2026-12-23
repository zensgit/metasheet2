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
    [project + 'refresh/deferred-summary', 'get', ['tenantId']],
    [project + 'refresh/change-plans/dispatch-selected', 'post', []],
    [project + 'refresh/executions/{executionId}/confirmed-changes', 'get', ['tenantId', 'recordCursor']],
  ] as const)('publishes %s %s with its accepted selectors', (path, method, keys) => {
    const op = spec.paths[path][method]
    expect(op.parameters.filter((p: { in: string }) => p.in === 'query').map((p: { name: string }) => p.name)).toEqual(keys)
    expect(op.security).toEqual([{ bearerAuth: [] }])
    expect(op.responses['200'].headers['Cache-Control'].schema.enum).toEqual(['private, no-store'])
    expect(Boolean(op.requestBody)).toBe(method === 'post')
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
