import { readFileSync } from 'node:fs'
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { components, paths } from '../index.js'

type Context = NonNullable<paths['/api/multitable/batch-push-context/{instanceId}']['get']['responses']['200']['content']['application/json']['data']>
type Handling = NonNullable<Context['handling']>
type Save = paths['/api/multitable/batch-push-context/{instanceId}/results']['post']['requestBody']['content']['application/json']
type Detail = paths['/api/approvals/{id}']['get']['responses']['200']['content']['application/json']
const spec = JSON.parse(readFileSync(new URL('../../dist/openapi.json', import.meta.url), 'utf8'))
const schemas = spec.components.schemas

describe('independent handling OpenAPI contract', () => {
  it('keeps actor identity and mode server-owned and makes the predecessor row-specific', () => {
    const request = schemas.MultitableBatchResultSaveRequest
    const row = request.properties.rows.items
    expect(request.additionalProperties).toBe(false)
    expect(row.additionalProperties).toBe(false)
    expect(row.required).toEqual(['id', 'version', 'data'])
    expect(Object.keys(row.properties).sort()).toEqual(['data', 'id', 'previousOperationId', 'skip', 'version'])
    expect(row.properties.skip.enum).toEqual([true])
    expect(row.properties.previousOperationId.format).toBe('uuid')
    expectTypeOf<Save['rows'][number]>().toEqualTypeOf<{
      id: string; version: number; data: Record<string, unknown>; skip?: true; previousOperationId?: string
    }>()
  })

  it('keeps private operations out of the completed-seat response', () => {
    const context = schemas.MultitableBatchContext.properties
    const completed = schemas.MultitableBatchIndependentResult
    expect(context.handling.properties.personalOperationIds.additionalProperties.format).toBe('uuid')
    expect(context.independentResults.items.$ref).toBe('#/components/schemas/MultitableBatchIndependentResult')
    expect(Object.keys(completed.properties.rows.items.properties).sort()).toEqual(['data', 'id', 'skip'])
    expectTypeOf<Handling['personalOperationIds']>().toEqualTypeOf<Record<string, string> | undefined>()
    expectTypeOf<Handling['personalResults']>().toEqualTypeOf<Record<string, Record<string, unknown>> | undefined>()
    expectTypeOf<Handling['skippedRecordIds']>().toEqualTypeOf<string[] | undefined>()
    expectTypeOf<Context['independentResults']>().toEqualTypeOf<components['schemas']['MultitableBatchIndependentResult'][] | undefined>()
  })

  it('exposes the mode and completed form answers on approval detail and the mode on dry runs', () => {
    expect(schemas.MultitableBatchWorkflowDryRun.properties.handlerResultSteps.items.properties.independent.enum).toEqual([true])
    expect(schemas.UnifiedApprovalDTO.properties.handlerWorkMode.enum).toEqual(['independent'])
    expectTypeOf<Handling['independent']>().toEqualTypeOf<true | undefined>()
    expectTypeOf<Detail['handlerWorkMode']>().toEqualTypeOf<'independent' | undefined>()
    expectTypeOf<Detail['independentHandlerResults']>().toEqualTypeOf<Array<{
      nodeKey: string; entryEpoch: number; actorId: string; actorName: string; values: Record<string, unknown>
    }> | undefined>()
  })
})
