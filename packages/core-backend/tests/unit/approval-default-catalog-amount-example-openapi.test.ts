/**
 * Generated OpenAPI contract for W3-2A amount examples.
 * Reads the merged dist documents (build.ts replay), not the path file alone.
 * DB-free: the sample is the local service result for an org with no unit configured.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Ajv from 'ajv'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { buildDefaultCatalogAmountExamples } from '../../src/services/approval-default-catalog-amount-example'
import { APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV } from '../../src/services/approval-org-amount-unit-source'

type JsonSchema = {
  type?: string
  additionalProperties?: boolean
  required?: string[]
  enum?: unknown[]
  properties?: Record<string, JsonSchema>
  items?: JsonSchema
  oneOf?: JsonSchema[]
  pattern?: string
}

type Operation = {
  operationId?: string
  responses?: Record<string, { content?: { 'application/json'?: { schema?: JsonSchema } } }>
}

type Document = { paths?: Record<string, { get?: Operation }> }

const openapiRoot = resolve(__dirname, '../../../openapi')
const PATH = '/api/approvals/default-catalog/amount-examples'

function readYaml(relativePath: string): Document {
  return yaml.load(readFileSync(resolve(openapiRoot, relativePath), 'utf8')) as Document
}

const documents: Array<[string, Document]> = [
  ['source', readYaml('src/paths/approvals.yml')],
  ['combined', readYaml('dist/combined.openapi.yml')],
  ['yaml', readYaml('dist/openapi.yaml')],
  ['json', JSON.parse(readFileSync(resolve(openapiRoot, 'dist/openapi.json'), 'utf8')) as Document],
]

function responseSchema(document: Document): JsonSchema {
  const schema = document.paths?.[PATH]?.get?.responses?.['200']?.content?.['application/json']?.schema
  if (!schema) throw new Error(`missing 200 schema for ${PATH}`)
  return schema
}

function formBranches(schema: JsonSchema): JsonSchema[] {
  const branches = schema.properties?.data?.properties?.forms?.items?.oneOf
  if (!branches || branches.length !== 2) throw new Error('forms.items must be two exclusive shapes')
  return branches
}

function lineSchema(branch: JsonSchema): JsonSchema {
  const lines = branch.properties?.example?.properties?.lines?.items
  if (!lines) throw new Error('missing example.lines.items')
  return lines
}

describe('generated default-catalog amount-example contract', () => {
  for (const [name, document] of documents) {
    it(`${name}: purchase and expense lines are explicit and do not overlap`, async () => {
      expect(document.paths?.[PATH]?.get?.operationId).toBe('getDefaultCatalogAmountExamples')
      const schema = responseSchema(document)
      const [purchaseForm, expenseForm] = formBranches(schema)
      const purchaseLine = lineSchema(purchaseForm)
      const expenseLine = lineSchema(expenseForm)

      expect(purchaseForm.properties?.builtinKey?.enum).toEqual(['purchase.request'])
      expect(expenseForm.properties?.builtinKey?.enum).toEqual(['reimbursement.expense'])
      expect(purchaseLine.additionalProperties).toBe(false)
      expect(expenseLine.additionalProperties).toBe(false)
      expect(purchaseLine.required).toEqual(['key', 'quantity', 'unitPrice', 'subtotal'])
      expect(expenseLine.required).toEqual(['key', 'amount'])
      expect(Object.keys(purchaseLine.properties ?? {}).sort()).toEqual(['key', 'quantity', 'subtotal', 'unitPrice'])
      expect(Object.keys(expenseLine.properties ?? {}).sort()).toEqual(['amount', 'key'])
      expect(purchaseLine.oneOf).toBeUndefined()
      expect(expenseLine.oneOf).toBeUndefined()

      const ajv = new Ajv({ strict: false, allErrors: true })
      const validate = ajv.compile(schema)
      const savedUnitConfig = process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV]
      delete process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV]
      const built = await buildDefaultCatalogAmountExamples('org-contract').finally(() => {
        if (savedUnitConfig === undefined) delete process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV]
        else process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV] = savedUnitConfig
      })
      expect(built.ok).toBe(true)
      if (!built.ok) return
      const body = { ok: true, data: built.data }
      expect(validate(body)).toBe(true)

      const purchase = structuredClone(body)
      const purchaseLines = purchase.data.forms[0]?.example.lines as Array<Record<string, string>>
      const expenseLines = purchase.data.forms[1]?.example.lines as Array<Record<string, string>>
      expect(validatePurchaseOnly(ajv, purchaseLine, purchaseLines[0]!)).toBe(true)
      expect(validatePurchaseOnly(ajv, expenseLine, purchaseLines[0]!)).toBe(false)
      expect(validatePurchaseOnly(ajv, expenseLine, expenseLines[0]!)).toBe(true)
      expect(validatePurchaseOnly(ajv, purchaseLine, expenseLines[0]!)).toBe(false)

      purchaseLines[0] = { key: 'sample-1', amount: '20.20' }
      expect(validate(purchase)).toBe(false)
      const crossed = structuredClone(body)
      const crossedPurchase = crossed.data.forms[0]?.example.lines as Array<Record<string, string>>
      crossedPurchase[0] = { ...crossedPurchase[0]!, amount: '20.20' }
      expect(validate(crossed)).toBe(false)
      const bare = structuredClone(body)
      const bareExpense = bare.data.forms[1]?.example.lines as Array<Record<string, string>>
      bareExpense[0] = { key: 'sample-1' }
      expect(validate(bare)).toBe(false)
    })
  }
})

function validatePurchaseOnly(ajv: Ajv, schema: JsonSchema, value: Record<string, string>): boolean {
  return ajv.compile(schema)(value)
}
