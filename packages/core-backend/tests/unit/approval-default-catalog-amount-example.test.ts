import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'
import {
  APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV,
  readShippedOrgAmountUnit,
} from '../../src/services/approval-org-amount-unit-source'
import {
  buildDefaultCatalogAmountExamples,
  computePurchaseLines,
  computeReimbursementLines,
  FROZEN_EXPENSE_LINES,
  FROZEN_PURCHASE_LINES,
  roundHalfUpDecimal,
  type ExpenseExampleInput,
  type OrgAmountUnitReader,
  type PurchaseExampleInput,
} from '../../src/services/approval-default-catalog-amount-example'

const authState = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  orgId: null as string | null,
}))

vi.mock('../../src/middleware/auth', () => ({
  authenticate: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!authState.user) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    req.user = authState.user as never
    if (authState.orgId) req.authenticatedTenantId = authState.orgId
    next()
  },
}))

vi.mock('../../src/db/pg', () => ({
  pool: null,
  query: vi.fn(),
}))

import { approvalDefaultCatalogAmountExampleRouter } from '../../src/routes/approval-default-catalog-amount-example'

const readerCalls: string[] = []

function reader(result: 'missing' | 'failed' | 'EUR' | 'eur' | 'throw'): OrgAmountUnitReader {
  return async (orgId: string) => {
    readerCalls.push(orgId)
    if (result === 'throw') throw new Error('unit store unavailable')
    if (result === 'missing') return { outcome: 'missing' }
    if (result === 'failed') return { outcome: 'failed' }
    return { outcome: 'configured', unit: result }
  }
}

describe('default catalog amount example arithmetic', () => {
  it('computes the frozen purchase and expense samples', () => {
    expect(computePurchaseLines(FROZEN_PURCHASE_LINES)).toEqual({
      ok: true,
      lines: [
        { key: 'sample-1', quantity: '2', unitPrice: '10.10', subtotal: '20.20' },
        { key: 'sample-2', quantity: '3', unitPrice: '0.10', subtotal: '0.30' },
      ],
      total: '20.50',
    })
    expect(computeReimbursementLines(FROZEN_EXPENSE_LINES)).toEqual({
      ok: true,
      lines: [
        { key: 'sample-1', amount: '12.00' },
        { key: 'sample-2', amount: '3.50' },
      ],
      total: '15.50',
    })
  })

  it('normalizes a one-digit price and rejects a supplied subtotal or total', () => {
    expect(computePurchaseLines([{ quantity: '2', unitPrice: '10.1' }])).toEqual({
      ok: true,
      lines: [{ key: 'sample-1', quantity: '2', unitPrice: '10.10', subtotal: '20.20' }],
      total: '20.20',
    })
    const forged = [{ quantity: '2', unitPrice: '10.10', subtotal: '1.00' }] as PurchaseExampleInput[]
    const matching = [{ quantity: '2', unitPrice: '10.10', subtotal: '20.20' }] as PurchaseExampleInput[]
    expect(computePurchaseLines(forged)).toEqual({ ok: false, fault: 'mismatch' })
    expect(computePurchaseLines(matching)).toEqual({ ok: false, fault: 'mismatch' })
    const withTotal = [{ quantity: '2', unitPrice: '10.10' }]
    Object.assign(withTotal, { total: '20.20' })
    expect(computePurchaseLines(withTotal)).toEqual({ ok: false, fault: 'mismatch' })
    const forgedExpense = [{ amount: '12.00', total: '1.00' }] as ExpenseExampleInput[]
    expect(computeReimbursementLines(forgedExpense)).toEqual({ ok: false, fault: 'mismatch' })
  })

  it('rounds half-up, including the tie half-even would keep', () => {
    expect(roundHalfUpDecimal('1.005', 2)).toBe('1.01')
    expect(roundHalfUpDecimal('1.004', 2)).toBe('1.00')
    expect(roundHalfUpDecimal('1.225', 2)).toBe('1.23')
    expect(roundHalfUpDecimal('0', 2)).toBe('0.00')
    expect(roundHalfUpDecimal('0.05', 2)).toBe('0.05')
    expect(roundHalfUpDecimal('0.01', 2)).toBe('0.01')
    expect(roundHalfUpDecimal('0.5', 2)).toBe('0.50')
    expect(roundHalfUpDecimal('0.005', 2)).toBe('0.01')
    expect(roundHalfUpDecimal('0.004', 2)).toBe('0.00')
  })

  it('keeps a fractional minor when the price is below one unit', () => {
    expect(computePurchaseLines([{ quantity: '1', unitPrice: '0.05' }])).toEqual({
      ok: true,
      lines: [{ key: 'sample-1', quantity: '1', unitPrice: '0.05', subtotal: '0.05' }],
      total: '0.05',
    })
    expect(computePurchaseLines([{ quantity: '2', unitPrice: '0.01' }])).toEqual({
      ok: true,
      lines: [{ key: 'sample-1', quantity: '2', unitPrice: '0.01', subtotal: '0.02' }],
      total: '0.02',
    })
    expect(computePurchaseLines([{ quantity: '0', unitPrice: '10.10' }])).toEqual({
      ok: true,
      lines: [{ key: 'sample-1', quantity: '0', unitPrice: '10.10', subtotal: '0.00' }],
      total: '0.00',
    })
  })

  it('accepts the inclusive maximum and rejects the next product and the next sum', () => {
    expect(computePurchaseLines([{ quantity: '1000000', unitPrice: '9000000.00' }])).toMatchObject({
      ok: true,
      total: '9000000000000.00',
    })
    expect(computePurchaseLines([{ quantity: '1000000', unitPrice: '9000000.01' }])).toEqual({
      ok: false,
      fault: 'overflow',
    })
    expect(computePurchaseLines([
      { quantity: '1000000', unitPrice: '9000000.00' },
      { quantity: '1', unitPrice: '0.01' },
    ])).toEqual({ ok: false, fault: 'overflow' })
  })

  it.each([
    ['-1', '1.00', 'negative'],
    ['1', '-0.01', 'negative'],
    ['1.5', '1.00', 'precision'],
    ['1', '1.005', 'precision'],
    ['1000001', '1.00', 'range'],
    ['1', '9000000000000.01', 'range'],
    ['NaN', '1.00', 'not_finite'],
    ['1', 'Infinity', 'not_finite'],
    ['1e2', '1.00', 'not_finite'],
    ['', '1.00', 'not_finite'],
    ['01', '1.00', 'not_finite'],
  ] as const)('rejects quantity %s and price %s as %s', (quantity, unitPrice, fault) => {
    expect(computePurchaseLines([{ quantity, unitPrice }])).toEqual({ ok: false, fault })
  })

  it('rejects a negative or over-precise expense amount', () => {
    expect(computeReimbursementLines([{ amount: '-3.50' }])).toEqual({ ok: false, fault: 'negative' })
    expect(computeReimbursementLines([{ amount: '3.505' }])).toEqual({ ok: false, fault: 'precision' })
  })
})

const unitConfigDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/approval-org-amount-units',
)

function unitConfigFixture(name: string): string {
  return readFileSync(resolve(unitConfigDir, name), 'utf8')
}

describe('default catalog amount example route', () => {
  const pinned = usePinnedServer()
  let readUnit: OrgAmountUnitReader
  let savedUnitConfig: string | undefined

  function app() {
    const application = express()
    application.use(express.json())
    application.use(approvalDefaultCatalogAmountExampleRouter({ readUnit }))
    return application
  }

  function shippedApp() {
    const application = express()
    application.use(express.json())
    application.use(approvalDefaultCatalogAmountExampleRouter())
    return application
  }

  function setUnitConfig(raw: string | undefined): void {
    if (raw === undefined) delete process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV]
    else process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV] = raw
  }

  beforeEach(() => {
    savedUnitConfig = process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV]
    setUnitConfig(undefined)
    readerCalls.length = 0
    readUnit = reader('missing')
    authState.user = { id: 'user-1', permissions: ['approvals:read'] }
    authState.orgId = 'org-session'
    pinned.setApp(app())
  })

  afterEach(() => {
    setUnitConfig(savedUnitConfig)
  })

  it('returns computed samples and pending unit when no unit is configured', async () => {
    pinned.setApp(shippedApp())
    const response = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(response.status).toBe(200)
    expect(readerCalls).toEqual([])
    expect(response.body.data.contractVersion).toBe('w3-2a-v1')
    expect(response.body.data.unit).toEqual({ status: 'pending_configuration' })
    expect(response.body.data.forms.map((form: { builtinKey: string }) => form.builtinKey)).toEqual([
      'purchase.request',
      'reimbursement.expense',
    ])
    expect(response.body.data.forms[0].roles.map((role: { key: string }) => role.key)).toEqual([
      'budget_owner',
      'department_head',
      'purchasing_owner',
    ])
    expect(response.body.data.forms[1].roles.map((role: { key: string }) => role.key)).toEqual([
      'direct_manager',
      'finance_reviewer',
    ])
    expect(response.body.data.forms[0].example.total).toBe('20.50')
    expect(response.body.data.forms[1].example.total).toBe('15.50')
    expect(JSON.stringify(response.body)).not.toMatch(/CNY|USD|EUR|¥|￥/)
  })

  it('echoes an explicit unit code and does not uppercase a non-canonical one', async () => {
    readUnit = reader('EUR')
    pinned.setApp(app())
    const configured = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(configured.status).toBe(200)
    expect(configured.body.data.unit).toEqual({ status: 'configured', code: 'EUR' })

    readUnit = reader('eur')
    pinned.setApp(app())
    const unreadable = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(unreadable.status).toBe(503)
    expect(unreadable.body.error.code).toBe('AMOUNT_UNIT_UNREADABLE')
    expect(JSON.stringify(unreadable.body)).not.toMatch(/20\.20|pending_configuration|EUR/)
  })

  it('keeps a failed unit read distinct from a missing unit', async () => {
    readUnit = reader('failed')
    pinned.setApp(app())
    const failed = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(failed.status).toBe(503)
    expect(failed.body.error.code).toBe('AMOUNT_UNIT_READ_FAILED')
    expect(JSON.stringify(failed.body)).not.toMatch(/20\.20|15\.50|pending_configuration/)

    readUnit = reader('throw')
    pinned.setApp(app())
    const thrown = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(thrown.status).toBe(503)
    expect(thrown.body.error.code).toBe('AMOUNT_UNIT_READ_FAILED')
    expect(JSON.stringify(thrown.body)).not.toContain('20.20')
  })

  it('does not read a unit without a session org, or when the client supplies orgId', async () => {
    authState.orgId = null
    pinned.setApp(app())
    const missingOrg = await request(pinned.url())
      .get('/api/approvals/default-catalog/amount-examples')
      .set('x-tenant-id', 'org-header')
    expect(missingOrg.status).toBe(403)
    expect(missingOrg.body.error.code).toBe('SESSION_ORG_REQUIRED')
    expect(readerCalls).toEqual([])

    authState.orgId = 'org-session'
    pinned.setApp(app())
    const supplied = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples?orgId=org-other')
    expect(supplied.status).toBe(400)
    expect(supplied.body.error.code).toBe('ORG_ID_NOT_ACCEPTED')
    expect(readerCalls).toEqual([])
  })

  it('uses the verified session org rather than a tenant header', async () => {
    const response = await request(pinned.url())
      .get('/api/approvals/default-catalog/amount-examples')
      .set('x-tenant-id', 'org-header')
    expect(response.status).toBe(200)
    expect(readerCalls).toEqual(['org-session'])
  })

  it('requires authentication and approvals:read', async () => {
    authState.user = null
    pinned.setApp(app())
    expect((await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')).status).toBe(401)

    authState.user = { id: 'user-2', permissions: [] }
    authState.orgId = 'org-session'
    pinned.setApp(app())
    expect((await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')).status).toBe(403)
    expect(readerCalls).toEqual([])
  })

  it('builds the same samples the route returns when the unit is missing', async () => {
    const purchase = computePurchaseLines(FROZEN_PURCHASE_LINES)
    const built = await buildDefaultCatalogAmountExamples('org-session')
    expect(purchase.ok).toBe(true)
    expect(built.ok).toBe(true)
    if (!purchase.ok || !built.ok) return
    expect(built.data.unit).toEqual({ status: 'pending_configuration' })
    expect(built.data.forms[0]?.example).toEqual({ lines: purchase.lines, total: purchase.total })
  })

  it('serves a configured org through the shipped route and keeps two orgs apart', async () => {
    setUnitConfig(unitConfigFixture('two-orgs.json'))
    pinned.setApp(shippedApp())

    expect(await readShippedOrgAmountUnit('org-a')).toEqual({ outcome: 'configured', unit: 'EUR' })
    expect(await readShippedOrgAmountUnit('org-b')).toEqual({ outcome: 'configured', unit: 'JPY' })
    expect(await readShippedOrgAmountUnit('org-absent')).toEqual({ outcome: 'missing' })
    expect(await readShippedOrgAmountUnit('ORG-A')).toEqual({ outcome: 'missing' })
    expect(await readShippedOrgAmountUnit(' org-a')).toEqual({ outcome: 'failed' })
    expect(await readShippedOrgAmountUnit('__proto__')).toEqual({ outcome: 'failed' })

    const fromSource = await buildDefaultCatalogAmountExamples('org-a')
    expect(fromSource.ok).toBe(true)
    if (!fromSource.ok) return
    expect(fromSource.data.unit).toEqual({ status: 'configured', code: 'EUR' })

    authState.orgId = 'org-a'
    const orgA = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(orgA.status).toBe(200)
    expect(orgA.body.data.unit).toEqual({ status: 'configured', code: 'EUR' })
    expect(orgA.body.data.forms[0].example.total).toBe('20.50')
    expect(orgA.body.data.forms[1].example.total).toBe('15.50')
    expect(JSON.stringify(orgA.body)).not.toContain('JPY')

    authState.orgId = 'org-b'
    const orgB = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(orgB.status).toBe(200)
    expect(orgB.body.data.unit).toEqual({ status: 'configured', code: 'JPY' })
    expect(JSON.stringify(orgB.body)).not.toContain('EUR')

    authState.orgId = 'org-absent'
    const absent = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(absent.status).toBe(200)
    expect(absent.body.data.unit).toEqual({ status: 'pending_configuration' })
    expect(absent.body.data.forms[0].example.total).toBe('20.50')
    expect(JSON.stringify(absent.body)).not.toMatch(/EUR|JPY|CNY|USD|¥|￥/)

    authState.orgId = 'org-bad'
    const malformed = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(malformed.status).toBe(503)
    expect(malformed.body.error.code).toBe('AMOUNT_UNIT_UNREADABLE')
    expect(JSON.stringify(malformed.body)).not.toMatch(/20\.20|15\.50|pending_configuration|EUR|JPY/)
  })

  it('reads the same env fixture when NODE_ENV is production', async () => {
    const previousNodeEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    setUnitConfig(unitConfigFixture('two-orgs.json'))
    pinned.setApp(shippedApp())
    try {
      authState.orgId = 'org-a'
      const response = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
      expect(response.status).toBe(200)
      expect(response.body.data.unit).toEqual({ status: 'configured', code: 'EUR' })
      expect(await readShippedOrgAmountUnit('org-b')).toEqual({ outcome: 'configured', unit: 'JPY' })
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
    }
  })

  it('keeps unset and a missing key pending, and rejects a malformed source', async () => {
    pinned.setApp(shippedApp())
    authState.orgId = 'org-a'

    setUnitConfig(undefined)
    const unset = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(unset.status).toBe(200)
    expect(unset.body.data.unit).toEqual({ status: 'pending_configuration' })

    setUnitConfig('')
    const blank = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(blank.status).toBe(200)
    expect(blank.body.data.unit).toEqual({ status: 'pending_configuration' })

    setUnitConfig(unitConfigFixture('empty-object.json'))
    const empty = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(empty.status).toBe(200)
    expect(empty.body.data.unit).toEqual({ status: 'pending_configuration' })
    expect(empty.body.data.forms[0].example.total).toBe('20.50')

    for (const name of ['malformed.txt', 'not-an-object.json', 'non-string-unit.json']) {
      setUnitConfig(unitConfigFixture(name))
      const failed = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
      expect(failed.status, name).toBe(503)
      expect(failed.body.error.code, name).toBe('AMOUNT_UNIT_READ_FAILED')
      expect(JSON.stringify(failed.body), name).not.toMatch(/20\.20|15\.50|pending_configuration|EUR|USD/)
    }

    setUnitConfig('   ')
    const whitespace = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(whitespace.status).toBe(503)
    expect(whitespace.body.error.code).toBe('AMOUNT_UNIT_READ_FAILED')

    setUnitConfig(unitConfigFixture('prototype-key.json'))
    expect(await readShippedOrgAmountUnit('org-a')).toEqual({ outcome: 'failed' })
    const prototypeKey = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(prototypeKey.status).toBe(503)
    expect(prototypeKey.body.error.code).toBe('AMOUNT_UNIT_READ_FAILED')
    expect(JSON.stringify(prototypeKey.body)).not.toMatch(/20\.20|15\.50|pending_configuration|EUR|USD|polluted/)
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
    expect(await readShippedOrgAmountUnit('__proto__')).toEqual({ outcome: 'failed' })
  })

  it('does not alias a spaced key or a spaced unit onto the session organization', async () => {
    pinned.setApp(shippedApp())
    authState.orgId = 'org-a'

    setUnitConfig(unitConfigFixture('padded-key-only.json'))
    expect(await readShippedOrgAmountUnit('org-a')).toEqual({ outcome: 'missing' })
    expect(await readShippedOrgAmountUnit(' org-a')).toEqual({ outcome: 'failed' })
    const padded = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(padded.status).toBe(200)
    expect(padded.body.data.unit).toEqual({ status: 'pending_configuration' })
    expect(JSON.stringify(padded.body)).not.toContain('USD')

    setUnitConfig(unitConfigFixture('spaced-unit.json'))
    expect(await readShippedOrgAmountUnit('org-a')).toEqual({ outcome: 'configured', unit: 'EUR ' })
    const spaced = await request(pinned.url()).get('/api/approvals/default-catalog/amount-examples')
    expect(spaced.status).toBe(503)
    expect(spaced.body.error.code).toBe('AMOUNT_UNIT_UNREADABLE')
    expect(JSON.stringify(spaced.body)).not.toMatch(/20\.20|pending_configuration/)
  })

  it('mounts the shipped reader with no injected reader', () => {
    const indexSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../src/index.ts'),
      'utf8',
    )
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../src/services/approval-org-amount-unit-source.ts'),
      'utf8',
    )
    expect(indexSource).toContain('this.app.use(approvalDefaultCatalogAmountExampleRouter())')
    expect(indexSource).not.toContain('approvalDefaultCatalogAmountExampleRouter({')
    expect(APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV).toBe('APPROVAL_ORG_AMOUNT_UNITS_JSON')
    expect(source).toContain('process.env[APPROVAL_ORG_AMOUNT_UNITS_JSON_ENV]')
    expect(source).not.toContain('installSynthetic')
    expect(source).not.toContain('ForTests')
  })
})
