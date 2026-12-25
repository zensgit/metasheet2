import { describe, expect, it } from 'vitest'
import type { FormField, FormSchema } from '../src/types/approval'
import { formatApprovalInstant } from '../src/approvals/instantDisplay'
import {
  buildDetailColumns,
  buildDetailRowsForDisplay,
  buildDisplayFields,
  collectFormUserIds,
  createEmptyDetailColumnDraft,
  createEmptyDetailRow,
  detailColumnDraftsFromField,
  DETAIL_LEAF_FIELD_TYPES,
  findDetailFieldInSchema,
  formatSummaryLine,
  formatUserFieldValue,
  isDetailCellVisible,
  isDetailField,
  isDetailLeafFieldType,
  parseRowBound,
  pruneHiddenDetailRow,
  pruneHiddenFormDataWithDetail,
  summaryFields,
  userFieldValueIds,
  validateDetailColumnsDraft,
  validateDetailRows,
  visibleDetailColumnsForRow,
  type DetailColumnDraft,
} from '../src/approvals/detailField'

function leafDraft(overrides: Partial<DetailColumnDraft> = {}): DetailColumnDraft {
  return {
    localId: 'l1',
    id: 'product',
    type: 'text',
    label: '品名',
    required: false,
    optionsText: '',
    ...overrides,
  }
}

const detailField: FormField = {
  id: 'items',
  type: 'detail',
  label: '明细',
  columns: [
    { id: 'product', type: 'text', label: '品名', required: true },
    { id: 'qty', type: 'number', label: '数量' },
    { id: 'tags', type: 'multi-select', label: '标签', options: [{ label: 'A', value: 'a' }] },
  ],
}

// Instants render as the locale's `toLocaleString` text plus the zone they are shown in
// (`formatApprovalInstant`, whose own pinned-zone cases live in approval-instant-display.spec.ts).
// The expectations below follow the host zone the same way the old bare `toLocaleString` did.
function hostInstant(value: string): string {
  return formatApprovalInstant(value, 'zh-CN') ?? value
}

describe('detailField — leaf-type guard', () => {
  it('exposes exactly the 8 leaf types (no detail, no attachment, no record-link)', () => {
    expect([...DETAIL_LEAF_FIELD_TYPES].sort()).toEqual(
      ['date', 'datetime', 'multi-select', 'number', 'select', 'text', 'textarea', 'user'].sort(),
    )
    expect(DETAIL_LEAF_FIELD_TYPES).not.toContain('detail')
    expect(DETAIL_LEAF_FIELD_TYPES).not.toContain('attachment')
    // FWB-0 Layer 2: record-link is top-level only (mirrors backend DETAIL_LEAF exclusion).
    expect(DETAIL_LEAF_FIELD_TYPES).not.toContain('record-link')
  })

  it('isDetailLeafFieldType rejects detail/attachment/record-link, accepts leaves', () => {
    expect(isDetailLeafFieldType('text')).toBe(true)
    expect(isDetailLeafFieldType('multi-select')).toBe(true)
    expect(isDetailLeafFieldType('detail')).toBe(false)
    expect(isDetailLeafFieldType('attachment')).toBe(false)
    expect(isDetailLeafFieldType('record-link')).toBe(false)
  })

  it('isDetailField only true for type detail', () => {
    expect(isDetailField({ type: 'detail' })).toBe(true)
    expect(isDetailField({ type: 'text' })).toBe(false)
  })
})

describe('detailField — buildDetailRowsForDisplay (frozen-schema render)', () => {
  it('builds rows × columns keyed by sub-field id from the frozen columns', () => {
    const table = buildDetailRowsForDisplay(detailField, [
      { product: 'A', qty: 2, tags: ['a'] },
      { product: 'B', qty: 1 },
    ])
    expect(table).not.toBeNull()
    expect(table!.columns.map((c) => c.id)).toEqual(['product', 'qty', 'tags'])
    expect(table!.columns.map((c) => c.label)).toEqual(['品名', '数量', '标签'])
    expect(table!.rows).toHaveLength(2)
    expect(table!.rows[0].cells).toEqual({ product: 'A', qty: 2, tags: ['a'] })
    // Missing cell in row 2 is surfaced as undefined (not dropped) so the column still renders.
    expect(table!.rows[1].cells).toEqual({ product: 'B', qty: 1, tags: undefined })
  })

  it('only emits cells for DEFINED columns — unknown snapshot keys are ignored', () => {
    const table = buildDetailRowsForDisplay(detailField, [
      { product: 'A', qty: 2, rogue: 'should-not-appear' },
    ])
    expect(Object.keys(table!.rows[0].cells).sort()).toEqual(['product', 'qty', 'tags'].sort())
    expect(table!.rows[0].cells).not.toHaveProperty('rogue')
  })

  it('returns null (→ stringify fallback) when columns are absent or value is not an array', () => {
    expect(buildDetailRowsForDisplay(undefined, [])).toBeNull()
    expect(buildDetailRowsForDisplay({ columns: [] }, [])).toBeNull()
    expect(buildDetailRowsForDisplay(detailField, 'not-an-array')).toBeNull()
    expect(buildDetailRowsForDisplay(detailField, null)).toBeNull()
  })

  it('tolerates non-object row entries by treating them as empty rows', () => {
    const table = buildDetailRowsForDisplay(detailField, [null, 42])
    expect(table!.rows).toHaveLength(2)
    expect(table!.rows[0].cells).toEqual({ product: undefined, qty: undefined, tags: undefined })
  })
})

describe('detailField — findDetailFieldInSchema', () => {
  const schema: FormSchema = {
    fields: [
      { id: 'reason', type: 'text', label: '事由' },
      detailField,
      { id: 'broken', type: 'detail', label: '坏明细' }, // detail without columns → not usable
    ],
  }

  it('returns the detail field when it carries columns', () => {
    expect(findDetailFieldInSchema(schema, 'items')?.id).toBe('items')
  })

  it('returns null for scalar fields, detail-without-columns, missing keys, or null schema', () => {
    expect(findDetailFieldInSchema(schema, 'reason')).toBeNull()
    expect(findDetailFieldInSchema(schema, 'broken')).toBeNull()
    expect(findDetailFieldInSchema(schema, 'nope')).toBeNull()
    expect(findDetailFieldInSchema(null, 'items')).toBeNull()
    expect(findDetailFieldInSchema(undefined, 'items')).toBeNull()
  })
})

describe('detailField — fill row seeding', () => {
  it('seeds [] for multi-select and undefined for other leaves; only defined column keys', () => {
    const row = createEmptyDetailRow(detailField.columns)
    expect(row).toEqual({ product: undefined, qty: undefined, tags: [] })
    expect(Object.keys(row)).toEqual(['product', 'qty', 'tags'])
  })

  it('returns an empty object for missing columns', () => {
    expect(createEmptyDetailRow(undefined)).toEqual({})
  })
})

describe('detailField — column draft round-trip', () => {
  it('hydrates drafts from a stored detail field and rebuilds equivalent columns', () => {
    const drafts = detailColumnDraftsFromField(detailField)
    expect(drafts.map((d) => d.id)).toEqual(['product', 'qty', 'tags'])
    expect(drafts.find((d) => d.id === 'product')?.required).toBe(true)
    expect(drafts.find((d) => d.id === 'tags')?.optionsText).toBe('A:a')

    const rebuilt = buildDetailColumns(drafts)
    expect(rebuilt.map((c) => c.id)).toEqual(['product', 'qty', 'tags'])
    expect(rebuilt.find((c) => c.id === 'tags')?.options).toEqual([{ label: 'A', value: 'a' }])
    // Non-option leaves carry no options key.
    expect(rebuilt.find((c) => c.id === 'qty')).not.toHaveProperty('options')
  })

  it('createEmptyDetailColumnDraft defaults to a text leaf', () => {
    const draft = createEmptyDetailColumnDraft(2)
    expect(draft.type).toBe('text')
    expect(draft.id).toBe('col_2')
    expect(draft.required).toBe(false)
  })
})

describe('detailField — parseRowBound', () => {
  it('parses unset / valid / invalid bounds', () => {
    expect(parseRowBound('')).toBeUndefined()
    expect(parseRowBound('  ')).toBeUndefined()
    expect(parseRowBound('0')).toBe(0)
    expect(parseRowBound('200')).toBe(200)
    expect(parseRowBound('-1')).toBe('invalid')
    expect(parseRowBound('1.5')).toBe('invalid')
    expect(parseRowBound('abc')).toBe('invalid')
  })
})

describe('detailField — validateDetailColumnsDraft (mirrors backend reject-set)', () => {
  it('accepts a valid single-leaf detail', () => {
    expect(validateDetailColumnsDraft('明细', [leafDraft()], '', '')).toEqual([])
  })

  it('rejects empty columns', () => {
    const errors = validateDetailColumnsDraft('明细', [], '', '')
    expect(errors.some((e) => e.includes('至少需要一个子字段'))).toBe(true)
  })

  it('rejects a sub-field with empty id', () => {
    const errors = validateDetailColumnsDraft('明细', [leafDraft({ id: '  ' })], '', '')
    expect(errors.some((e) => e.includes('子字段 id 必填'))).toBe(true)
  })

  it('rejects duplicate sub-field ids', () => {
    const errors = validateDetailColumnsDraft(
      '明细',
      [leafDraft({ localId: 'a', id: 'dup' }), leafDraft({ localId: 'b', id: 'dup' })],
      '',
      '',
    )
    expect(errors.some((e) => e.includes('不能重复'))).toBe(true)
  })

  it('rejects a missing sub-field label', () => {
    const errors = validateDetailColumnsDraft('明细', [leafDraft({ label: '' })], '', '')
    expect(errors.some((e) => e.includes('名称必填'))).toBe(true)
  })

  it('rejects a nested detail sub-field (no nesting)', () => {
    // A sub-field can never be `detail`; the draft type is widened to FormFieldType to test it.
    const errors = validateDetailColumnsDraft(
      '明细',
      [leafDraft({ type: 'detail' as DetailColumnDraft['type'] })],
      '',
      '',
    )
    expect(errors.some((e) => e.includes('类型不支持'))).toBe(true)
  })

  it('REGRESSION (approval-detail-leaf-attachment-pin-20260904, F3): rejects an attachment sub-field (not authorable as a detail leaf)', () => {
    // A sub-field can never be `attachment`; the draft type is widened to FormFieldType to test it,
    // mirroring the existing `detail`-nesting case above. Backend counterpart:
    // approval-detail-attachment-leaf-probe.test.ts (createTemplate) and
    // approval-detail-leaf-set-mirror.test.ts (cross-package set equality).
    const errors = validateDetailColumnsDraft(
      '明细',
      [leafDraft({ type: 'attachment' as DetailColumnDraft['type'] })],
      '',
      '',
    )
    expect(errors.some((e) => e.includes('类型不支持'))).toBe(true)
  })

  it('positive control: a text sub-field is accepted (same shape as the attachment case above, different type)', () => {
    const errors = validateDetailColumnsDraft('明细', [leafDraft({ type: 'text' })], '', '')
    expect(errors.some((e) => e.includes('类型不支持'))).toBe(false)
    expect(errors).toEqual([])
  })

  it('rejects a select sub-field with no options', () => {
    const errors = validateDetailColumnsDraft('明细', [leafDraft({ type: 'select', optionsText: '' })], '', '')
    expect(errors.some((e) => e.includes('需要至少一个选项'))).toBe(true)
  })

  it('rejects a select sub-field whose option label/value is blank', () => {
    const errors = validateDetailColumnsDraft('明细', [leafDraft({ type: 'select', optionsText: ':v\nlabel:' })], '', '')
    expect(errors.some((e) => e.includes('label/value 不能为空'))).toBe(true)
  })

  it('rejects a non-negative-int violation on minRows/maxRows', () => {
    expect(validateDetailColumnsDraft('明细', [leafDraft()], '-1', '').some((e) => e.includes('最小行数必须是非负整数'))).toBe(true)
    expect(validateDetailColumnsDraft('明细', [leafDraft()], '', '2.5').some((e) => e.includes('最大行数必须是非负整数'))).toBe(true)
  })

  it('rejects minRows > maxRows', () => {
    const errors = validateDetailColumnsDraft('明细', [leafDraft()], '5', '3')
    expect(errors.some((e) => e.includes('最小行数不能大于最大行数'))).toBe(true)
  })

  it('accepts minRows <= maxRows', () => {
    expect(validateDetailColumnsDraft('明细', [leafDraft()], '1', '200')).toEqual([])
  })
})

describe('detailField — per-row sub-field visibility (P2, design-lock §4)', () => {
  // A detail group where `note` is visible only when `kind === 'other'` in the SAME row.
  const visField: FormField = {
    id: 'items',
    type: 'detail',
    label: '明细',
    columns: [
      { id: 'kind', type: 'select', label: '类型', options: [{ label: '常规', value: 'normal' }, { label: '其他', value: 'other' }] },
      { id: 'note', type: 'text', label: '备注', visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'other' } },
    ],
  }

  it('visibleDetailColumnsForRow hides a sub-field whose rule is false for the row', () => {
    const hiddenRow = visibleDetailColumnsForRow(visField.columns, { kind: 'normal', note: 'leak' })
    expect(hiddenRow.map((c) => c.id)).toEqual(['kind'])
    const shownRow = visibleDetailColumnsForRow(visField.columns, { kind: 'other', note: 'keep' })
    expect(shownRow.map((c) => c.id)).toEqual(['kind', 'note'])
  })

  it('pruneHiddenDetailRow drops the hidden cell and any unknown key, keeps visible cells', () => {
    expect(pruneHiddenDetailRow(visField.columns, { kind: 'normal', note: 'leak', rogue: 1 })).toEqual({ kind: 'normal' })
    expect(pruneHiddenDetailRow(visField.columns, { kind: 'other', note: 'keep' })).toEqual({ kind: 'other', note: 'keep' })
  })

  it('pruneHiddenFormDataWithDetail prunes hidden cells per row across the whole form', () => {
    const schema: FormSchema = { fields: [{ id: 'reason', type: 'text', label: '事由' }, visField] }
    const pruned = pruneHiddenFormDataWithDetail(schema, {
      reason: 'r',
      items: [
        { kind: 'normal', note: 'should-vanish' }, // note hidden → dropped
        { kind: 'other', note: 'should-stay' }, // note visible → kept
      ],
    })
    expect(pruned).toEqual({
      reason: 'r',
      items: [{ kind: 'normal' }, { kind: 'other', note: 'should-stay' }],
    })
    // The hidden value never reaches the payload for its row, but the shown row keeps it.
    expect((pruned.items as Array<Record<string, unknown>>)[0]).not.toHaveProperty('note')
    expect((pruned.items as Array<Record<string, unknown>>)[1].note).toBe('should-stay')
  })

  it('a detail field with no sub-field rules round-trips every cell (no over-pruning)', () => {
    const plain: FormField = {
      id: 'items',
      type: 'detail',
      label: '明细',
      columns: [{ id: 'product', type: 'text', label: '品名' }, { id: 'qty', type: 'number', label: '数量' }],
    }
    const schema: FormSchema = { fields: [plain] }
    const pruned = pruneHiddenFormDataWithDetail(schema, { items: [{ product: 'A', qty: 2 }] })
    expect(pruned).toEqual({ items: [{ product: 'A', qty: 2 }] })
  })

  it('top-level hidden detail field is dropped entirely (top-level prune still applies)', () => {
    const gatedDetail: FormField = { ...visField, visibilityRule: { fieldId: 'reason', operator: 'eq', value: 'show' } }
    const schema: FormSchema = { fields: [{ id: 'reason', type: 'text', label: '事由' }, gatedDetail] }
    const pruned = pruneHiddenFormDataWithDetail(schema, { reason: 'hide', items: [{ kind: 'other', note: 'x' }] })
    expect(pruned).toEqual({ reason: 'hide' })
    expect(pruned).not.toHaveProperty('items')
  })
})

describe('isDetailCellVisible — per-field (two detail groups may share a sub-field id)', () => {
  const makeGroup = (id: string, noteVisibleWhen: string): FormField => ({
    id,
    type: 'detail',
    label: id,
    columns: [
      { id: 'kind', type: 'select', label: 'kind', options: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }] },
      { id: 'note', type: 'text', label: 'note', visibilityRule: { fieldId: 'kind', operator: 'eq', value: noteVisibleWhen } },
    ],
  })

  it('judges a same-id sub-field by its OWN group, never a reverse-lookup across the template', () => {
    const groupA = makeGroup('itemsA', 'x') // A.note visible when kind === 'x'
    const groupB = makeGroup('itemsB', 'y') // B.note visible when kind === 'y'
    const noteA = groupA.columns![1]
    const noteB = groupB.columns![1]

    expect(isDetailCellVisible(groupA, noteA, { kind: 'x' })).toBe(true)
    expect(isDetailCellVisible(groupA, noteA, { kind: 'y' })).toBe(false)
    // B.note shares the id 'note' with A.note, but must follow B's OWN rule (kind === 'y'),
    // not A's (kind === 'x') — the bug the reverse-lookup helper would have produced.
    expect(isDetailCellVisible(groupB, noteB, { kind: 'y' })).toBe(true)
    expect(isDetailCellVisible(groupB, noteB, { kind: 'x' })).toBe(false)
  })

  it('a column without a visibilityRule is always visible', () => {
    const group = makeGroup('items', 'x')
    expect(isDetailCellVisible(group, group.columns![0], { kind: 'whatever' })).toBe(true)
  })
})

describe('detailField — buildDisplayFields (B1-02 humanized scalar snapshot)', () => {
  const displaySchema: FormSchema = {
    fields: [
      {
        id: 'fld_type',
        type: 'select',
        label: '类型',
        options: [{ label: '采购', value: 'purchase' }, { label: '报销', value: 'reimbursement' }],
      },
      {
        id: 'fld_tags',
        type: 'multi-select',
        label: '标签',
        options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
      },
      { id: 'fld_amount', type: 'number', label: '金额' },
      { id: 'fld_date', type: 'date', label: '日期' },
      { id: 'fld_reason', type: 'textarea', label: '原因' },
      { id: 'items', type: 'detail', label: '明细', columns: [{ id: 'x', type: 'text', label: 'X' }] },
    ],
  }

  it('orders scalar entries by schema order regardless of snapshot key order, skipping detail fields', () => {
    const snapshot = {
      fld_reason: '出差',
      fld_date: '2026-01-02T03:04:05Z',
      fld_amount: 1234.5,
      fld_tags: ['a', 'b'],
      fld_type: 'reimbursement',
      items: [{ x: '1' }],
    }
    const fields = buildDisplayFields(displaySchema, snapshot)
    expect(fields.map((f) => f.key)).toEqual(['fld_type', 'fld_tags', 'fld_amount', 'fld_date', 'fld_reason'])
  })

  it('maps a select value to its option label, falling back to the raw value when unmatched', () => {
    const known = buildDisplayFields(displaySchema, { fld_type: 'reimbursement' })
    expect(known[0]).toEqual({ key: 'fld_type', label: '类型', value: '报销' })

    const unknown = buildDisplayFields(displaySchema, { fld_type: 'unknown_value' })
    expect(unknown[0].value).toBe('unknown_value')
  })

  it('multi-select maps each stored value to its option label and joins with 、, falling back per-entry', () => {
    const fields = buildDisplayFields(displaySchema, { fld_tags: ['a', 'b', 'c'] })
    // 'c' has no matching option -> falls back to the raw value for that entry only.
    expect(fields[0].value).toBe('A、B、c')
  })

  it('localizes a finite number via zh-CN grouping, falling back to String(value) when not finite', () => {
    const finite = buildDisplayFields(displaySchema, { fld_amount: 1234567.5 })
    expect(finite[0].value).toBe((1234567.5).toLocaleString('zh-CN'))

    const notFinite = buildDisplayFields(displaySchema, { fld_amount: 'not-a-number' })
    expect(notFinite[0].value).toBe('not-a-number')
  })

  it('formats a parsable date value and passes an unparsable one through unchanged', () => {
    const parsable = buildDisplayFields(displaySchema, { fld_date: '2026-01-02T03:04:05Z' })
    expect(parsable[0].value).toBe(hostInstant('2026-01-02T03:04:05Z'))

    // datetime fields format through the same branch (review fix: the spec's list named only `date`)
    const dt = buildDisplayFields(
      { fields: [{ id: 'fld_dt', label: '会议时间', type: 'datetime' }] } as never,
      { fld_dt: '2026-01-02T03:04:05Z' },
    )
    expect(dt[0].value).toBe(hostInstant('2026-01-02T03:04:05Z'))

    const unparsable = buildDisplayFields(displaySchema, { fld_date: 'not-a-date' })
    expect(unparsable[0].value).toBe('not-a-date')
  })

  // Lock-8 L8-B (PR #4964 gate F2): `formatDisplayValue`'s date_range arm was reachable but
  // untested — removing it silently falls through to the `default: String(value)` case, which
  // prints the JS-internal "[object Object]" placeholder to the APPROVER reading a submitted
  // date_range via ApprovalDetailView.vue (M8 honesty regression, no value leak but a real one).
  it('date_range renders "start ~ end" via formatDisplayDate on both endpoints, never falls through to "[object Object]"', () => {
    const schema: FormSchema = {
      fields: [{ id: 'fld_trip', type: 'date_range', label: '行程日期' }],
    }
    const fields = buildDisplayFields(schema, {
      fld_trip: { start: '2026-01-02T03:04:05Z', end: '2026-01-05T03:04:05Z' },
    })
    expect(fields[0].value).toBe(
      `${hostInstant('2026-01-02T03:04:05Z')} ~ ${hostInstant('2026-01-05T03:04:05Z')}`,
    )
    expect(fields[0].value).not.toBe('[object Object]')

    // A malformed value (missing start or end) renders the fallback dash, not "[object Object]".
    const malformed = buildDisplayFields(schema, { fld_trip: { start: '2026-01-02' } })
    expect(malformed[0].value).toBe('-')
  })

  // Test report 2026-10-08, T4a-E2. A `date` value is a floating civil date stored as the strict
  // `YYYY-MM-DD` string the server validates. Read as an instant it is UTC midnight, so the old
  // rendering always carried a time of day (08:00:00 at UTC+8, 00:00:00 at UTC) and, west of UTC,
  // the previous day. The expected strings below carry no time part at all, so the base rendering
  // fails them on any host timezone.
  describe('T4a-E2: a civil date (YYYY-MM-DD) renders date-only, as the day that was entered', () => {
    const civilSchema: FormSchema = {
      fields: [
        { id: 'fld_day', type: 'date', label: '出发日期' },
        { id: 'fld_dt', type: 'datetime', label: '会议时间' },
      ],
    }

    it('a date field shows the calendar day only, in both shell locales', () => {
      expect(buildDisplayFields(civilSchema, { fld_day: '2026-10-08' })[0].value).toBe('2026/10/8')
      expect(buildDisplayFields(civilSchema, { fld_day: '2026-10-08' }, { isZh: false })[0].value).toBe('10/8/2026')
      // Year/month boundaries are where a UTC-midnight reading shifts the visible day west of UTC.
      expect(buildDisplayFields(civilSchema, { fld_day: '2027-01-01' })[0].value).toBe('2027/1/1')
      expect(buildDisplayFields(civilSchema, { fld_day: '2024-02-29' })[0].value).toBe('2024/2/29')
    })

    it('only a real strict calendar string takes the civil path; anything else keeps the instant path', () => {
      // A legacy instant stored in a date field keeps the pre-existing rendering.
      expect(buildDisplayFields(civilSchema, { fld_day: '2026-01-02T03:04:05Z' })[0].value)
        .toBe(hostInstant('2026-01-02T03:04:05Z'))
      // Unparsable text still passes through unchanged.
      expect(buildDisplayFields(civilSchema, { fld_day: 'not-a-date' })[0].value).toBe('not-a-date')
      // Gate r1 P3-1: a string of the civil SHAPE that is not a real calendar day is not a civil date
      // either. The read-back check refuses the roll-over, so it keeps the instant path and never
      // renders a rolled-over day (2026/3/2, 2027/1/1). V8 reads '2026-02-30' leniently as an instant
      // (so it shows a time of day) and cannot read '2026-13-01' at all (so it passes through as is).
      expect(buildDisplayFields(civilSchema, { fld_day: '2026-02-30' })[0].value)
        .toBe(hostInstant('2026-02-30'))
      expect(buildDisplayFields(civilSchema, { fld_day: '2026-02-30' })[0].value).not.toBe('2026/3/2')
      expect(buildDisplayFields(civilSchema, { fld_day: '2026-13-01' })[0].value).toBe('2026-13-01')
      // A datetime field is an instant (Lock-8 D-2): even a bare date string stays on the instant path.
      expect(buildDisplayFields(civilSchema, { fld_dt: '2026-10-08' })[0].value)
        .toBe(hostInstant('2026-10-08'))
    })

    it('a date_range with dateType "date" renders both civil endpoints date-only; other granularities are unchanged', () => {
      const civilRange: FormSchema = {
        fields: [{ id: 'fld_trip', type: 'date_range', label: '行程', props: { dateType: 'date' } } as FormField],
      }
      expect(buildDisplayFields(civilRange, { fld_trip: { start: '2026-10-08', end: '2026-10-09' } })[0].value)
        .toBe('2026/10/8 ~ 2026/10/9')

      const minuteRange: FormSchema = {
        fields: [{ id: 'fld_trip', type: 'date_range', label: '行程', props: { dateType: 'date_minute' } } as FormField],
      }
      // A minute range is stored without a zone: both endpoints keep the entered wall time and carry
      // no zone label (it would be the viewer's zone, not the submitter's). Host-independent literal.
      expect(buildDisplayFields(minuteRange, { fld_trip: { start: '2026-10-08T09:30:00', end: '2026-10-09T18:00:00' } })[0].value)
        .toBe('2026/10/8 09:30:00 ~ 2026/10/9 18:00:00')
    })
  })

  // Test report 2026-10-08, T4b. A `user` (人员) value is stored as member ids; the detail page used
  // to print them verbatim (`default: String(value)`). The fixtures are UUID-shaped on purpose: the
  // discriminating negative is "the id never appears", and its positive control is the same id
  // rendering the resolved name.
  describe('T4b: a user value renders display names resolved by id — never the stored id', () => {
    const ALICE = '3f2b8c1e-5a7d-4e9b-8c21-0d4f6a7b9e10'
    const BOB = '9a1c4e7f-2b6d-4f8a-9e3c-5d7b1a2c4e60'
    const userSchema: FormSchema = {
      fields: [
        { id: 'fld_owner', type: 'user', label: '人员' },
        { id: 'fld_members', type: 'user', label: '参与人', props: { selection: 'multi' } },
      ],
    }
    const names: Record<string, string> = { [ALICE]: '张三' }
    const resolve = (id: string) => names[id] ?? null

    it('a resolvable id renders the name; the id itself never reaches the display', () => {
      const [field] = buildDisplayFields(userSchema, { fld_owner: ALICE }, { resolveUserName: resolve })
      expect(field).toEqual({ key: 'fld_owner', label: '人员', value: '张三' })
    })

    it('an unresolvable id (inactive / nameless account, or a lookup still in flight) renders the unknown-user label', () => {
      const [field] = buildDisplayFields(userSchema, { fld_owner: BOB }, { resolveUserName: resolve })
      expect(field.value).toBe('未知用户')
      expect(field.value).not.toContain(BOB)
      const [en] = buildDisplayFields(userSchema, { fld_owner: BOB }, { resolveUserName: resolve, isZh: false })
      expect(en.value).toBe('Unknown user')
    })

    it('without a resolver the value is still never the raw id', () => {
      const [field] = buildDisplayFields(userSchema, { fld_owner: ALICE })
      expect(field.value).toBe('未知用户')
    })

    it('several ids render one label each, in order, with the locale separator', () => {
      const [, multi] = buildDisplayFields(userSchema, { fld_owner: ALICE, fld_members: [ALICE, BOB] }, { resolveUserName: resolve })
      expect(multi.value).toBe('张三、未知用户')
      const [, multiEn] = buildDisplayFields(userSchema, { fld_owner: ALICE, fld_members: [ALICE, BOB] }, { resolveUserName: resolve, isZh: false })
      expect(multiEn.value).toBe('张三, Unknown user')
    })

    it('a historical {id, name} value is resolved by id — the stored name is not authoritative and never renders', () => {
      const stored = { id: ALICE, name: '旧名字' }
      expect(buildDisplayFields(userSchema, { fld_owner: stored }, { resolveUserName: resolve })[0].value).toBe('张三')
      const unresolved = buildDisplayFields(userSchema, { fld_owner: { id: BOB, name: '旧名字' } }, { resolveUserName: resolve })[0].value
      expect(unresolved).toBe('未知用户')
      expect(unresolved).not.toContain('旧名字')
      expect(unresolved).not.toContain('[object Object]')
    })

    it('an empty selection is "-"; a value with no usable id is the unknown-user label, never "[object Object]"', () => {
      expect(formatUserFieldValue([], resolve)).toBe('-')
      expect(formatUserFieldValue(null, resolve)).toBe('-')
      expect(formatUserFieldValue({ name: '没有 id' }, resolve)).toBe('未知用户')
      expect(formatUserFieldValue(42, resolve)).toBe('未知用户')
    })

    it('the list summary line resolves user values the same way', () => {
      const summary = summaryFields(userSchema, { fld_owner: ALICE }, 3, true, resolve)
      expect(formatSummaryLine(summary)).toBe('人员：张三')
      expect(formatSummaryLine(summaryFields(userSchema, { fld_owner: BOB }, 3, true, resolve))).toBe('人员：未知用户')
    })

    it('userFieldValueIds reads ids from a string, an {id} object, or an array of either — deduplicated, blanks dropped', () => {
      expect(userFieldValueIds(` ${ALICE} `)).toEqual([ALICE])
      expect(userFieldValueIds({ id: ALICE, name: 'x' })).toEqual([ALICE])
      expect(userFieldValueIds([ALICE, { id: BOB }, ALICE, '', { name: 'no id' }, 7])).toEqual([ALICE, BOB])
    })

    it('collectFormUserIds gathers top-level user values and 明细 user columns, deduplicated', () => {
      const schema: FormSchema = {
        fields: [
          { id: 'fld_owner', type: 'user', label: '人员' },
          { id: 'fld_reason', type: 'text', label: '事由' },
          {
            id: 'items',
            type: 'detail',
            label: '明细',
            columns: [
              { id: 'who', type: 'user', label: '负责人' },
              { id: 'note', type: 'text', label: '备注' },
            ],
          },
        ],
      }
      const snapshot = {
        fld_owner: ALICE,
        fld_reason: BOB,
        items: [{ who: BOB, note: 'n' }, { who: { id: ALICE } }],
      }
      expect(collectFormUserIds(schema, snapshot).sort()).toEqual([ALICE, BOB].sort())
      // A text field holding an id-shaped string is not a member reference.
      expect(collectFormUserIds(schema, { fld_reason: BOB })).toEqual([])
      expect(collectFormUserIds(schema, snapshot, { includeDetailColumns: false })).toEqual([ALICE])
    })
  })

  it('appends snapshot keys absent from the schema after schema-ordered entries, using the raw key as label', () => {
    const fields = buildDisplayFields(displaySchema, {
      fld_reason: '原因内容',
      legacy_field: 'some-legacy-value',
      fld_type: 'purchase',
    })
    expect(fields.map((f) => f.key)).toEqual(['fld_type', 'fld_reason', 'legacy_field'])
    const legacy = fields.find((f) => f.key === 'legacy_field')!
    expect(legacy.label).toBe('legacy_field')
    expect(legacy.value).toBe('some-legacy-value')
  })

  it('excludes detail fields entirely — they render elsewhere as tables, never as a raw/unknown entry', () => {
    const fields = buildDisplayFields(displaySchema, { items: [{ x: '1' }], fld_reason: 'r' })
    expect(fields.map((f) => f.key)).toEqual(['fld_reason'])
    expect(fields.some((f) => f.key === 'items')).toBe(false)
  })

  it('flag OFF (default): renders legacy attachment string/object values inline without the refs pipeline', () => {
    const schema: FormSchema = {
      fields: [
        { id: 'fld_reason', type: 'text', label: '事由' },
        { id: 'files', type: 'attachment', label: '附件' },
      ],
    }
    // string legacy value (B2-28 era notes frozen into the snapshot)
    const asString = buildDisplayFields(schema, {
      fld_reason: '出差',
      files: 'legacy-file-reference',
    })
    expect(asString).toEqual([
      { key: 'fld_reason', label: '事由', value: '出差' },
      { key: 'files', label: '附件', value: 'legacy-file-reference' },
    ])
    // object legacy value with a fileName
    const asObject = buildDisplayFields(schema, {
      files: { fileName: 'scan.pdf', size: 12 },
    })
    expect(asObject.find((f) => f.key === 'files')?.value).toBe('scan.pdf')
  })

  it('flag ON: excludes attachment fields from scalar display (refs block owns them)', () => {
    const schema: FormSchema = {
      fields: [
        { id: 'fld_reason', type: 'text', label: '事由' },
        { id: 'files', type: 'attachment', label: '附件' },
      ],
    }
    const fields = buildDisplayFields(
      schema,
      { fld_reason: 'x', files: ['att_1'] },
      { attachmentPipelineEnabled: true },
    )
    expect(fields.map((f) => f.key)).toEqual(['fld_reason'])
    expect(fields.some((f) => f.key === 'files')).toBe(false)
  })

  it('renders null/undefined/empty-string scalar values as \'-\' regardless of field type', () => {
    const fields = buildDisplayFields(displaySchema, { fld_reason: '', fld_amount: null, fld_date: undefined })
    expect(fields.map((f) => f.value)).toEqual(['-', '-', '-'])
  })

  it('falls back to field.id as the label when label is empty, and skips fields absent from the snapshot', () => {
    const schema: FormSchema = {
      fields: [
        { id: 'no_label_field', type: 'text', label: '' },
        { id: 'absent_field', type: 'text', label: '不会出现' },
      ],
    }
    const fields = buildDisplayFields(schema, { no_label_field: 'v' })
    expect(fields).toEqual([{ key: 'no_label_field', label: 'no_label_field', value: 'v' }])
  })

  it('tolerates a missing schema and/or snapshot without throwing', () => {
    expect(buildDisplayFields(null, { a: 'b' })).toEqual([{ key: 'a', label: 'a', value: 'b' }])
    expect(buildDisplayFields(displaySchema, null)).toEqual([])
    expect(buildDisplayFields(undefined, undefined)).toEqual([])
  })
})

describe('summaryFields (B2-01 list row key-field summary)', () => {
  const summarySchema: FormSchema = {
    fields: [
      {
        id: 'fld_leave_type',
        type: 'select',
        label: '请假类型',
        options: [{ label: '年假', value: 'annual' }, { label: '事假', value: 'personal' }],
      },
      { id: 'fld_duration', type: 'number', label: '时长' },
      { id: 'fld_reason', type: 'textarea', label: '事由' },
      { id: 'fld_attachment', type: 'attachment', label: '附件' },
      { id: 'items', type: 'detail', label: '明细', columns: [{ id: 'x', type: 'text', label: 'X' }] },
    ],
  }

  it('returns the first `limit` eligible fields in schema order, formatted like buildDisplayFields', () => {
    const snapshot = {
      fld_leave_type: 'annual',
      fld_duration: 2,
      fld_reason: '出差',
      fld_attachment: ['f1'],
      items: [{ x: '1' }],
    }
    const fields = summaryFields(summarySchema, snapshot, 3)
    expect(fields.map((f) => f.key)).toEqual(['fld_leave_type', 'fld_duration', 'fld_reason'])
    // Option-label mapping is reused verbatim from buildDisplayFields, not re-derived here.
    expect(fields[0]).toEqual({ key: 'fld_leave_type', label: '请假类型', value: '年假' })
  })

  it('excludes attachment fields even when present in the snapshot and earlier in schema order', () => {
    const schemaAttachmentFirst: FormSchema = {
      fields: [
        { id: 'fld_attachment', type: 'attachment', label: '附件' },
        { id: 'fld_reason', type: 'textarea', label: '事由' },
      ],
    }
    const fields = summaryFields(schemaAttachmentFirst, { fld_attachment: ['f1'], fld_reason: '出差' }, 3)
    expect(fields.map((f) => f.key)).toEqual(['fld_reason'])
  })

  it('excludes detail fields (mirrors buildDisplayFields, which never surfaces them as raw/unknown either)', () => {
    const fields = summaryFields(summarySchema, { items: [{ x: '1' }], fld_reason: '出差' }, 3)
    expect(fields.map((f) => f.key)).toEqual(['fld_reason'])
  })

  it('never falls back to snapshot keys absent from the schema (unlike buildDisplayFields\'s own tail)', () => {
    const fields = summaryFields(summarySchema, { legacy_field: 'x', fld_reason: '出差' }, 3)
    expect(fields.map((f) => f.key)).toEqual(['fld_reason'])
  })

  it('honors the limit: 0 returns none, and a limit above the eligible count returns all available', () => {
    const snapshot = { fld_leave_type: 'annual', fld_duration: 2, fld_reason: '出差' }
    expect(summaryFields(summarySchema, snapshot, 0)).toEqual([])
    expect(summaryFields(summarySchema, snapshot, 1).map((f) => f.key)).toEqual(['fld_leave_type'])
    expect(summaryFields(summarySchema, snapshot, 50).map((f) => f.key)).toEqual([
      'fld_leave_type', 'fld_duration', 'fld_reason',
    ])
  })

  it('defaults the limit to 3 when omitted', () => {
    const snapshot = { fld_leave_type: 'annual', fld_duration: 2, fld_reason: '出差' }
    expect(summaryFields(summarySchema, snapshot).map((f) => f.key)).toEqual([
      'fld_leave_type', 'fld_duration', 'fld_reason',
    ])
  })

  it('returns [] for a missing/empty schema, a schema with no eligible field, or no matching snapshot data', () => {
    expect(summaryFields(null, { a: 'b' })).toEqual([])
    expect(summaryFields(undefined, undefined)).toEqual([])
    expect(summaryFields({ fields: [] }, { a: 'b' })).toEqual([])

    const onlyAttachmentAndDetail: FormSchema = {
      fields: [
        { id: 'fld_attachment', type: 'attachment', label: '附件' },
        { id: 'items', type: 'detail', label: '明细', columns: [{ id: 'x', type: 'text', label: 'X' }] },
      ],
    }
    expect(summaryFields(onlyAttachmentAndDetail, { fld_attachment: ['f1'], items: [] })).toEqual([])
    expect(summaryFields(summarySchema, {})).toEqual([])
  })
})

describe('formatSummaryLine (B2-01)', () => {
  it('joins label：value pairs with " · "', () => {
    const line = formatSummaryLine([
      { key: 'a', label: '请假类型', value: '年假' },
      { key: 'b', label: '时长', value: '2' },
    ])
    expect(line).toBe('请假类型：年假 · 时长：2')
  })

  it('returns a single entry without a separator', () => {
    expect(formatSummaryLine([{ key: 'a', label: '事由', value: '出差' }])).toBe('事由：出差')
  })

  it('returns an empty string for an empty array', () => {
    expect(formatSummaryLine([])).toBe('')
  })
})

describe('validateDetailRows (UX B2-15 item 3 — client-side detail-row required check)', () => {
  const expenseSchema: FormSchema = {
    fields: [
      { id: 'reason', type: 'text', label: '事由', required: true },
      {
        id: 'items',
        type: 'detail',
        label: '报销明细',
        columns: [
          { id: 'item_name', type: 'text', label: '项目', required: true },
          { id: 'amount', type: 'number', label: '金额', required: true },
          { id: 'note', type: 'text', label: '备注' }, // not required — never flagged
        ],
      },
    ],
  }

  it('a missing required cell produces a violation with the table label, 1-based row #, and column label', () => {
    const violations = validateDetailRows(expenseSchema, {
      reason: '出差',
      items: [{ item_name: '机票', amount: 1000 }, { item_name: '', amount: 500 }],
    }, true)
    expect(violations).toEqual(['"报销明细" 第 2 行缺少 "项目"'])
  })

  it('every empty required cell across every row gets its own violation', () => {
    const violations = validateDetailRows(expenseSchema, {
      reason: '出差',
      items: [{ item_name: '', amount: undefined }, { item_name: '酒店', amount: 300 }],
    }, true)
    expect(violations).toEqual([
      '"报销明细" 第 1 行缺少 "项目"',
      '"报销明细" 第 1 行缺少 "金额"',
    ])
  })

  it('all required cells filled -> no violations (note stays optional even when blank)', () => {
    const violations = validateDetailRows(expenseSchema, {
      reason: '出差',
      items: [{ item_name: '机票', amount: 1000, note: '' }],
    }, true)
    expect(violations).toEqual([])
  })

  it('a non-detail field (even top-level required) is never checked here — that is el-form’s job', () => {
    const violations = validateDetailRows(expenseSchema, { reason: '', items: [] }, true)
    expect(violations).toEqual([])
  })

  it('no rows at all (empty array, or missing entirely) -> no violations', () => {
    expect(validateDetailRows(expenseSchema, { reason: 'x', items: [] }, true)).toEqual([])
    expect(validateDetailRows(expenseSchema, { reason: 'x' }, true)).toEqual([])
    expect(validateDetailRows(expenseSchema, { reason: 'x', items: 'not-an-array' }, true)).toEqual([])
  })

  it('a detail field with no required columns is skipped without inspecting rows', () => {
    const noRequiredSchema: FormSchema = {
      fields: [{ id: 'items', type: 'detail', label: '明细', columns: [{ id: 'note', type: 'text', label: '备注' }] }],
    }
    expect(validateDetailRows(noRequiredSchema, { items: [{ note: '' }, {}] }, true)).toEqual([])
  })

  it('a cell hidden for THIS row by its own visibilityRule is never flagged, even if required and empty', () => {
    const gatedSchema: FormSchema = {
      fields: [{
        id: 'items',
        type: 'detail',
        label: '明细',
        columns: [
          { id: 'kind', type: 'select', label: '类型', options: [{ label: '常规', value: 'normal' }, { label: '其他', value: 'other' }] },
          { id: 'note', type: 'text', label: '备注', required: true, visibilityRule: { fieldId: 'kind', operator: 'eq', value: 'other' } },
        ],
      }],
    }
    // note is hidden for a 'normal' row -> not flagged despite required+empty; shown (and empty) for
    // an 'other' row -> flagged.
    const violations = validateDetailRows(gatedSchema, {
      items: [{ kind: 'normal', note: undefined }, { kind: 'other', note: undefined }],
    }, true)
    expect(violations).toEqual(['"明细" 第 2 行缺少 "备注"'])
  })

  it('an actively-derived (read-only) required column is never flagged — the real gap is its operand(s)', () => {
    const derivedSchema: FormSchema = {
      fields: [{
        id: 'items',
        type: 'detail',
        label: '明细',
        columns: [
          { id: 'qty', type: 'number', label: '数量' },
          { id: 'price', type: 'number', label: '单价' },
          {
            id: 'subtotal',
            type: 'number',
            label: '小计',
            required: true,
            props: { derivedFrom: { operandColumnIds: ['qty', 'price'], operation: 'product' } },
          },
        ],
      }],
    }
    // subtotal is required but derivation-active (both operands visible) -> the user can't type
    // into it directly, so it must never be the reported violation even though it's still empty.
    const violations = validateDetailRows(derivedSchema, {
      items: [{ qty: 2, price: 10, subtotal: undefined }],
    }, true)
    expect(violations).toEqual([])
  })

  it('falls back to field.id / column.id in the message when label is empty', () => {
    const noLabelSchema: FormSchema = {
      fields: [{
        id: 'items',
        type: 'detail',
        label: '',
        columns: [{ id: 'col_a', type: 'text', label: '', required: true }],
      }],
    }
    const violations = validateDetailRows(noLabelSchema, { items: [{ col_a: '' }] }, true)
    expect(violations).toEqual(['"items" 第 1 行缺少 "col_a"'])
  })
})

// O-8 / F8-1: the same violation in English (ApprovalNewView follows the shell locale).
describe('validateDetailRows — en (O-8 / F8-1)', () => {
  it('names the table, the 1-based row and the column in English', () => {
    const schema: FormSchema = {
      fields: [{ id: 'items', type: 'detail', label: 'Expenses', columns: [{ id: 'amount', type: 'number', label: 'Amount', required: true }] }],
    }
    const violations = validateDetailRows(schema, { items: [{ amount: 1 }, { amount: undefined }] }, false)
    expect(violations).toEqual(['"Expenses" row 2 is missing "Amount"'])
    expect(violations.join(' ')).not.toMatch(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/)
  })
})

// Attendance-sourced approval instances have no template schema; their snapshot's requested punch
// times are UTC ISO strings. The detail view names exactly those keys so they render as local,
// zone-labelled times instead of the raw `...Z` text; every other schema-less key is unchanged.
describe('detailField — schemaLessInstantKeys (attendance snapshot punch times)', () => {
  const attendanceSnapshot = {
    attendanceRequestId: 'req_1',
    workDate: '2026-12-05',
    requestType: 'missed_check_in',
    requestedInAt: '2026-12-05T01:00:00.000Z',
    requestedOutAt: null,
    reason: 'forgot',
  }
  const byKey = (fields: { key: string; value: string }[]) => new Map(fields.map((field) => [field.key, field.value]))

  it('formats the named keys as zone-labelled instants and shows an empty one as "-"', () => {
    const values = byKey(buildDisplayFields(null, attendanceSnapshot, {
      schemaLessInstantKeys: ['requestedInAt', 'requestedOutAt'],
    }))
    expect(values.get('requestedInAt')).toBe(hostInstant('2026-12-05T01:00:00.000Z'))
    expect(values.get('requestedInAt')).not.toContain('T01:00')
    expect(values.get('requestedOutAt')).toBe('-')
    // Keys that were not named keep the pre-existing raw rendering.
    expect(values.get('workDate')).toBe('2026-12-05')
    expect(values.get('reason')).toBe('forgot')
  })

  it('without the option every schema-less key keeps rendering String(value)', () => {
    const values = byKey(buildDisplayFields(null, attendanceSnapshot))
    expect(values.get('requestedInAt')).toBe('2026-12-05T01:00:00.000Z')
    expect(values.get('requestedOutAt')).toBe('null')
  })

  it('a named key holding unparsable text passes through unchanged', () => {
    const values = byKey(buildDisplayFields(null, { requestedInAt: 'n/a' }, { schemaLessInstantKeys: ['requestedInAt'] }))
    expect(values.get('requestedInAt')).toBe('n/a')
  })
})

// Owner ruling 2026-12-17: an attendance-sourced detail page passes its own instant formatter (the
// company zone with an offset-first label, never `GMT+8`) and readable labels for the two keys.
describe('detailField — schemaLessInstantFormat / schemaLessInstantLabels (attendance company zone)', () => {
  const snapshot = {
    attendanceRequestId: 'req_1',
    requestedInAt: '2026-12-05T01:00:00.000Z',
    requestedOutAt: null,
    reason: 'forgot',
  }
  const keys = ['requestedInAt', 'requestedOutAt'] as const
  const format = (value: unknown) => typeof value === 'string' && value.startsWith('2026') ? 'company:' + value.slice(11, 16) : null
  const labels = { requestedInAt: '开始／申请上班时间', requestedOutAt: '结束／申请下班时间' }

  it('uses the caller formatter and labels for the named keys only', () => {
    const fields = buildDisplayFields(null, snapshot, {
      schemaLessInstantKeys: keys, schemaLessInstantFormat: format, schemaLessInstantLabels: labels,
    })
    expect(fields).toEqual([
      { key: 'attendanceRequestId', label: 'attendanceRequestId', value: 'req_1' },
      { key: 'requestedInAt', label: '开始／申请上班时间', value: 'company:01:00' },
      { key: 'requestedOutAt', label: '结束／申请下班时间', value: '-' },
      { key: 'reason', label: 'reason', value: 'forgot' },
    ])
  })

  it('passes text the formatter refuses through unchanged', () => {
    const fields = buildDisplayFields(null, { requestedInAt: 'n/a' }, {
      schemaLessInstantKeys: keys, schemaLessInstantFormat: format, schemaLessInstantLabels: labels,
    })
    expect(fields).toEqual([{ key: 'requestedInAt', label: '开始／申请上班时间', value: 'n/a' }])
  })

  it('without the new options keeps the shared formatter and the raw key labels', () => {
    const fields = buildDisplayFields(null, snapshot, { schemaLessInstantKeys: keys })
    expect(fields.map((field) => field.label)).toEqual(['attendanceRequestId', 'requestedInAt', 'requestedOutAt', 'reason'])
    expect(fields[1].value).toBe(formatApprovalInstant('2026-12-05T01:00:00.000Z', 'zh-CN'))
  })
})
