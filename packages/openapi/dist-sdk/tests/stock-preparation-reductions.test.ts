import { readFileSync } from 'node:fs'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { components, paths } from '../index'

const spec = JSON.parse(readFileSync(new URL('../../dist/openapi.json', import.meta.url), 'utf8'))
const schema = spec.components.schemas
const refresh = '/api/integration/stock-preparation/projects/{projectNo}/refresh'
const plan = refresh + '/change-plans/'
const checks = '/api/multitable/sheets/{sheetId}/stock-prep-execution-checks'

describe('stock preparation reduction and execution contracts', () => {
  it('publishes all seven role-gated operations, their private responses and matching inputs', () => {
    for (const [path, method, request, result] of [
      [refresh + '/reductions', 'get', null, 'ReductionHistoryPage'],
      [plan + 'preflight-reduction', 'post', 'ReductionPreflightRequest', 'ReductionVerified'],
      [plan + 'apply-reduction', 'post', 'ReductionApplyRequest', 'ReductionApplied'],
      [plan + 'recover-reduction', 'post', 'ReductionApplyRequest', 'ReductionRecovered'],
      [plan + 'recover-my-reductions', 'post', 'MyReductionLookup', 'MyReductionPage'],
      [checks + '/read', 'post', 'ExecutionCheckRead', 'ExecutionCheckReadResult'],
      [checks, 'post', 'ExecutionCheckUpdate', 'ExecutionCheckState'],
    ] as const) {
      const operation = spec.paths[path][method]
      expect(operation.security).toEqual([{ bearerAuth: [] }])
      const response = operation.responses['200']
      expect(response.headers['Cache-Control'].schema.enum).toEqual(['private, no-store'])
      expect(response.content['application/json'].schema.properties.data.$ref).toBe('#/components/schemas/StockPrep' + result)
      if (request) expect(operation.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/StockPrep' + request)
      else expect(operation.requestBody).toBeUndefined()
      expect(operation.responses['403']).toBeDefined()
    }
  })

  it('keeps preflight, explicit application and receipt lookup distinct', () => {
    const preflight = schema.StockPrepReductionPreflightRequest
    const apply = schema.StockPrepReductionApplyRequest
    expect(preflight.additionalProperties).toBe(false)
    expect(preflight.properties).not.toHaveProperty('operationId')
    expect(apply.required).toEqual(expect.arrayContaining(['operationId', 'confirmReduction']))
    expect(apply.properties.confirmReduction.enum).toEqual([true])
    expect(schema.StockPrepReductionVerified.properties.canApply.enum).toEqual([false])
    expect(schema.StockPrepReductionVerified.required).not.toContain('applyEnabled')
    expect(schema.StockPrepReductionRecovered.allOf[1].properties.receipt.properties.replayed.enum).toEqual([true])
    const [list, lookup] = schema.StockPrepMyReductionLookup.oneOf
    expect(Object.keys(list.properties).sort()).toEqual(['page', 'tenantId'])
    expect(lookup.properties.page.enum).toEqual([0])
    expect(lookup.additionalProperties).toBe(false)
    expect(schema.StockPrepMyReductionPage.properties.view.enum).toEqual(['my_reductions'])
    type Apply = components['schemas']['StockPrepReductionApplyRequest']
    expectTypeOf<Apply['confirmReduction']>().toEqualTypeOf<true>()
    expectTypeOf<Apply['disposition']['treatment']>().toEqualTypeOf<'keep'>()
  })

  it('requires quantity only for confirmation and allows a minimal unavailable read', () => {
    const [confirm, withdraw] = schema.StockPrepExecutionCheckUpdate.oneOf
    expect(confirm.required).toContain('quantity')
    expect(withdraw.additionalProperties).toBe(false)
    expect(withdraw.properties).not.toHaveProperty('quantity')
    expect(schema.StockPrepExecutionCheckRead.required).toEqual(['recordId', 'recordVersion'])
    const unavailable = schema.StockPrepExecutionCheckReadResult.oneOf[0]
    expect(unavailable.required).toEqual(['available'])
    expect(unavailable.properties.available.enum).toEqual([false])
    type Read = paths['/api/multitable/sheets/{sheetId}/stock-prep-execution-checks/read']['post']['responses'][200]['content']['application/json']['data']
    expectTypeOf<Extract<Read, { available: false }>>().toEqualTypeOf<{ available: false }>()
  })
})
