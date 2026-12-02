/**
 * W3-2A v1 read-only amount examples for the default purchase and expense previews.
 * Local arithmetic only. No database, no external write, no currency guess.
 * Purchase inputs are quantity and unit price. Expense inputs are amount.
 * The unit comes from the shipped org amount-unit source.
 * Design lock: docs/design/approval-default-catalog-w3-2a-form-preview-design-lock-20261201.md
 */
import { readShippedOrgAmountUnit } from './approval-org-amount-unit-source'

export const DEFAULT_CATALOG_AMOUNT_CONTRACT = 'w3-2a-v1' as const

const MONEY_SCALE = 2
const MAX_INPUT_LENGTH = 40
const QUANTITY_MAX = 1_000_000n
const MONEY_MINOR_MAX = 900_000_000_000_000n

export const DEFAULT_CATALOG_AMOUNT_V1 = {
  contractVersion: DEFAULT_CATALOG_AMOUNT_CONTRACT,
  quantityScale: 0,
  moneyScale: MONEY_SCALE,
  rounding: 'half-up' as const,
  quantityMax: '1000000',
  moneyMax: '9000000000000.00',
}

export type AmountFault = 'not_finite' | 'negative' | 'precision' | 'range' | 'overflow' | 'mismatch'

export interface PurchaseExampleInput {
  quantity: string
  unitPrice: string
}

export interface ExpenseExampleInput {
  amount: string
}

export interface ComputedPurchaseLine {
  key: string
  quantity: string
  unitPrice: string
  subtotal: string
}

export interface ComputedExpenseLine {
  key: string
  amount: string
}

type Ok<T> = { ok: true } & T
type Fail = { ok: false; fault: AmountFault }

export const FROZEN_PURCHASE_LINES: PurchaseExampleInput[] = [
  { quantity: '2', unitPrice: '10.10' },
  { quantity: '3', unitPrice: '0.10' },
]

export const FROZEN_EXPENSE_LINES: ExpenseExampleInput[] = [
  { amount: '12.00' },
  { amount: '3.50' },
]

export type OrgAmountUnitRead =
  | { outcome: 'configured'; unit: string }
  | { outcome: 'missing' }
  | { outcome: 'failed' }

export type OrgAmountUnitReader = (orgId: string) => Promise<OrgAmountUnitRead>

export interface AmountExampleForm {
  builtinKey: 'purchase.request' | 'reimbursement.expense'
  effect: 'internal_purchase' | 'internal_reimbursement'
  fields: Array<{ key: string; columns?: string[] }>
  roles: Array<{ key: string; binding: 'pending_configuration' }>
  example: {
    lines: ComputedPurchaseLine[] | ComputedExpenseLine[]
    total: string
  }
}

export type AmountExampleResult =
  | {
      ok: true
      data: {
        contractVersion: typeof DEFAULT_CATALOG_AMOUNT_CONTRACT
        unit: { status: 'pending_configuration' } | { status: 'configured'; code: string }
        forms: AmountExampleForm[]
      }
    }
  | { ok: false; code: 'AMOUNT_UNIT_READ_FAILED' | 'AMOUNT_UNIT_UNREADABLE' }

function fail(fault: AmountFault): Fail {
  return { ok: false, fault }
}

/** Format a non-negative minor integer with exactly `scale` fraction digits. */
function formatMinorUnits(minor: bigint, scale: number): string {
  const padded = minor.toString().padStart(scale + 1, '0')
  if (scale === 0) return padded.replace(/^0+(?=\d)/, '')
  return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`
}

function formatMinor(minor: bigint): string {
  return formatMinorUnits(minor, MONEY_SCALE)
}

/** Half-up on a non-negative integer digit string. `extraDigits` are the digits to drop. */
export function roundHalfUpDigits(digits: string, extraDigits: number): string | null {
  if (typeof digits !== 'string' || !/^(0|[1-9][0-9]*)$/.test(digits)) return null
  if (!Number.isInteger(extraDigits) || extraDigits < 0 || extraDigits > 12) return null
  if (digits.length > MAX_INPUT_LENGTH) return null
  if (extraDigits === 0) return digits.replace(/^0+(?=\d)/, '')
  const value = BigInt(digits)
  const factor = 10n ** BigInt(extraDigits)
  const down = value / factor
  const remainder = value % factor
  const rounded = remainder >= factor / 2n ? down + 1n : down
  return rounded.toString()
}

/**
 * Half-up a non-negative decimal string to `scale` places.
 * v1 purchase and expense operands do not call this: more than two money
 * digits is a precision fault. The helper stays as the frozen rounding rule.
 * Returns null for a rejected token.
 */
export function roundHalfUpDecimal(raw: string, scale: number): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_INPUT_LENGTH) return null
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) return null
  if (raw.startsWith('-') || raw.startsWith('+') || /\s/.test(raw)) return null
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(raw)
  if (!match) return null
  const fraction = match[2] ?? ''
  if (fraction.length > 12) return null
  const digits = `${match[1]}${fraction}`.replace(/^0+(?=\d)/, '')
  const minorDigits = fraction.length <= scale
    ? `${match[1]}${fraction.padEnd(scale, '0')}`.replace(/^0+(?=\d)/, '')
    : roundHalfUpDigits(digits, fraction.length - scale)
  if (minorDigits === null || !/^(0|[1-9]\d*)$/.test(minorDigits)) return null
  return formatMinorUnits(BigInt(minorDigits), scale)
}

function classifyToken(raw: string): AmountFault | null {
  if (raw.length === 0 || raw.length > MAX_INPUT_LENGTH || /\s/.test(raw) || raw.startsWith('+')) {
    return 'not_finite'
  }
  if (raw.startsWith('-')) {
    return /^(0|[1-9]\d*)(\.\d+)?$/.test(raw.slice(1)) ? 'negative' : 'not_finite'
  }
  return null
}

function parseQuantity(raw: unknown): Ok<{ value: bigint }> | Fail {
  if (typeof raw !== 'string') return fail('not_finite')
  if (raw.includes('.')) {
    const signed = classifyToken(raw)
    if (signed === 'negative') return fail('negative')
    return /^(0|[1-9]\d*)\.\d+$/.test(raw) ? fail('precision') : fail('not_finite')
  }
  const signed = classifyToken(raw)
  if (signed) return fail(signed)
  if (!/^(0|[1-9]\d*)$/.test(raw)) return fail('not_finite')
  if (raw.length > 16) return fail('range')
  const value = BigInt(raw)
  if (value > QUANTITY_MAX) return fail('range')
  return { ok: true, value }
}

function parseMoney(raw: unknown): Ok<{ minor: bigint }> | Fail {
  if (typeof raw !== 'string') return fail('not_finite')
  const signed = classifyToken(raw)
  if (signed) return fail(signed)
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(raw)
  if (!match) return fail('not_finite')
  const fraction = match[2] ?? ''
  if (fraction.length > MONEY_SCALE) return fail('precision')
  if (match[1].length > 16) return fail('range')
  const minor = BigInt(`${match[1]}${fraction.padEnd(MONEY_SCALE, '0')}`)
  if (minor > MONEY_MINOR_MAX) return fail('range')
  return { ok: true, minor }
}

function multiplyVerified(quantity: bigint, unitPriceMinor: bigint): Ok<{ product: bigint }> | Fail {
  if (quantity !== 0n && unitPriceMinor > MONEY_MINOR_MAX / quantity) return fail('overflow')
  const product = quantity * unitPriceMinor
  if (product > MONEY_MINOR_MAX) return fail('overflow')
  return { ok: true, product }
}

export function computePurchaseLineSubtotal(quantity: string, unitPrice: string): Ok<{ subtotal: string }> | Fail {
  const parsedQuantity = parseQuantity(quantity)
  if (!parsedQuantity.ok) return parsedQuantity
  const parsedPrice = parseMoney(unitPrice)
  if (!parsedPrice.ok) return parsedPrice
  const product = multiplyVerified(parsedQuantity.value, parsedPrice.minor)
  if (!product.ok) return product
  return { ok: true, subtotal: formatMinor(product.product) }
}

function hasOnlyKeys(value: object, allowed: readonly string[]): boolean {
  const permitted = new Set(allowed)
  return Object.keys(value).every((key) => permitted.has(key))
}

/** Derived subtotals and totals are not inputs. Any extra field is a mismatch. */
function linesHaveOnlyOperands(lines: unknown[], lineKeys: readonly string[]): boolean {
  if (!hasOnlyKeys(lines, lines.map((_, index) => String(index)))) return false
  return lines.every((line) => !line || typeof line !== 'object' || hasOnlyKeys(line, lineKeys))
}

function sumMinors(values: bigint[]): Ok<{ total: bigint }> | Fail {
  let total = 0n
  for (const value of values) {
    if (total > MONEY_MINOR_MAX - value) return fail('overflow')
    total += value
  }
  return { ok: true, total }
}

export function computePurchaseLines(
  lines: PurchaseExampleInput[],
): Ok<{ lines: ComputedPurchaseLine[]; total: string }> | Fail {
  if (!Array.isArray(lines)) return fail('not_finite')
  if (!linesHaveOnlyOperands(lines, ['quantity', 'unitPrice'])) return fail('mismatch')
  const computed: ComputedPurchaseLine[] = []
  const minors: bigint[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line || typeof line !== 'object') return fail('not_finite')
    const parsedQuantity = parseQuantity(line.quantity)
    if (!parsedQuantity.ok) return parsedQuantity
    const price = parseMoney(line.unitPrice)
    if (!price.ok) return price
    const product = multiplyVerified(parsedQuantity.value, price.minor)
    if (!product.ok) return product
    minors.push(product.product)
    computed.push({
      key: `sample-${index + 1}`,
      quantity: parsedQuantity.value.toString(),
      unitPrice: formatMinor(price.minor),
      subtotal: formatMinor(product.product),
    })
  }
  const total = sumMinors(minors)
  if (!total.ok) return total
  return { ok: true, lines: computed, total: formatMinor(total.total) }
}

export function computeReimbursementLines(
  lines: ExpenseExampleInput[],
): Ok<{ lines: ComputedExpenseLine[]; total: string }> | Fail {
  if (!Array.isArray(lines)) return fail('not_finite')
  if (!linesHaveOnlyOperands(lines, ['amount'])) return fail('mismatch')
  const computed: ComputedExpenseLine[] = []
  const minors: bigint[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line || typeof line !== 'object') return fail('not_finite')
    const parsed = parseMoney(line.amount)
    if (!parsed.ok) return parsed
    minors.push(parsed.minor)
    computed.push({ key: `sample-${index + 1}`, amount: formatMinor(parsed.minor) })
  }
  const total = sumMinors(minors)
  if (!total.ok) return total
  return { ok: true, lines: computed, total: formatMinor(total.total) }
}

function frozenPurchase(): Ok<{ lines: ComputedPurchaseLine[]; total: string }> {
  const computed = computePurchaseLines(FROZEN_PURCHASE_LINES)
  if (!computed.ok) throw new Error('frozen purchase sample is outside the v1 contract')
  return computed
}

function frozenExpense(): Ok<{ lines: ComputedExpenseLine[]; total: string }> {
  const computed = computeReimbursementLines(FROZEN_EXPENSE_LINES)
  if (!computed.ok) throw new Error('frozen expense sample is outside the v1 contract')
  return computed
}

const PURCHASE_EXAMPLE = frozenPurchase()
const EXPENSE_EXAMPLE = frozenExpense()

function purchaseForm(): AmountExampleForm {
  return {
    builtinKey: 'purchase.request',
    effect: 'internal_purchase',
    fields: [
      { key: 'purchase_type' },
      { key: 'supplier' },
      { key: 'budget_owner' },
      { key: 'lines', columns: ['item', 'quantity', 'unit_price', 'subtotal'] },
      { key: 'total' },
      { key: 'description' },
    ],
    roles: [
      { key: 'budget_owner', binding: 'pending_configuration' },
      { key: 'department_head', binding: 'pending_configuration' },
      { key: 'purchasing_owner', binding: 'pending_configuration' },
    ],
    example: { lines: PURCHASE_EXAMPLE.lines, total: PURCHASE_EXAMPLE.total },
  }
}

function expenseForm(): AmountExampleForm {
  return {
    builtinKey: 'reimbursement.expense',
    effect: 'internal_reimbursement',
    fields: [
      { key: 'expense_type' },
      { key: 'occurred_on' },
      { key: 'lines', columns: ['detail', 'amount'] },
      { key: 'total' },
      { key: 'description' },
    ],
    roles: [
      { key: 'direct_manager', binding: 'pending_configuration' },
      { key: 'finance_reviewer', binding: 'pending_configuration' },
    ],
    example: { lines: EXPENSE_EXAMPLE.lines, total: EXPENSE_EXAMPLE.total },
  }
}

function canonicalUnit(unit: string): string | null {
  return /^[A-Z]{3}$/.test(unit) ? unit : null
}

export async function buildDefaultCatalogAmountExamples(
  orgId: string,
  readUnit: OrgAmountUnitReader = readShippedOrgAmountUnit,
): Promise<AmountExampleResult> {
  if (typeof orgId !== 'string' || orgId.length === 0 || orgId.trim() !== orgId) {
    return { ok: false, code: 'AMOUNT_UNIT_READ_FAILED' }
  }
  let read: OrgAmountUnitRead
  try {
    read = await readUnit(orgId)
  } catch {
    return { ok: false, code: 'AMOUNT_UNIT_READ_FAILED' }
  }
  if (!read || typeof read !== 'object' || !('outcome' in read)) {
    return { ok: false, code: 'AMOUNT_UNIT_READ_FAILED' }
  }
  if (read.outcome === 'failed') return { ok: false, code: 'AMOUNT_UNIT_READ_FAILED' }
  if (read.outcome === 'configured') {
    const code = typeof read.unit === 'string' ? canonicalUnit(read.unit) : null
    if (!code) return { ok: false, code: 'AMOUNT_UNIT_UNREADABLE' }
    return {
      ok: true,
      data: {
        contractVersion: DEFAULT_CATALOG_AMOUNT_CONTRACT,
        unit: { status: 'configured', code },
        forms: [purchaseForm(), expenseForm()],
      },
    }
  }
  if (read.outcome === 'missing') {
    return {
      ok: true,
      data: {
        contractVersion: DEFAULT_CATALOG_AMOUNT_CONTRACT,
        unit: { status: 'pending_configuration' },
        forms: [purchaseForm(), expenseForm()],
      },
    }
  }
  return { ok: false, code: 'AMOUNT_UNIT_READ_FAILED' }
}
