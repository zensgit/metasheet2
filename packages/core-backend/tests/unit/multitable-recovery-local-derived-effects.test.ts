import { describe, expect, it, vi } from 'vitest'
import { assertManualDerivedEffects } from '../../scripts/verify-recovery-local-derived-effects'

const input = {
  identity: { sheetId: 'sheet' },
  recordIds: Array.from({ length: 5001 }, (_, index) => `row-${index}`),
  fieldId: 'scalar',
}
const chunks = [
  { chunk_index: 0, state: 'committed', operation_id: 'first', committed_count: '5000' },
  { chunk_index: 1, state: 'committed', operation_id: 'second', committed_count: '1' },
]
const mismatch = 'RECOVERY_LOCAL_BACKUP_MANUAL_DERIVED_EFFECTS_MISMATCH'

function fixture() {
  const rows = input.recordIds.map((id, index) => ({
    record_id: id, effect_record_id: id, operation_id: index < 5000 ? 'first' : 'second',
    completed: true, scalar: true,
  }))
  const query = vi.fn(async () => ({ rows }))
  return { rows, query, check: () => assertManualDerivedEffects(query, 'job', input, chunks) }
}

describe('manual target scalar restore and derived effects', () => {
  it('matches the job to its two chunk operations without depending on read order', async () => {
    const { rows, query, check } = fixture()
    rows.reverse()
    await expect(check()).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(expect.stringContaining('e.revision_id=r.id'),
      ['job', 'sheet', ['first', 'second'], 'scalar'])
  })

  it.each([
    ['missing effect', { effect_record_id: null }],
    ['missing revision', { record_id: null, operation_id: null }],
    ['another record', { effect_record_id: 'row-0' }],
    ['duplicate record in both sets', { record_id: 'row-0', effect_record_id: 'row-0' }],
    ['unrelated record in both sets', { record_id: 'other', effect_record_id: 'other' }],
    ['prior attachment operation', { operation_id: 'attachment' }],
    ['wrong chunk size', { operation_id: 'first' }],
    ['unfinished effect', { completed: false }],
    ['different field or mutation', { scalar: false }],
    ['unverified field', { scalar: null }],
  ] as const)('rejects 5001 rows with %s', async (_reason, change) => {
    const { rows, check } = fixture()
    Object.assign(rows[5000], change)
    await expect(check()).rejects.toThrow(mismatch)
  })

  it('rejects an extra revision even when every required record was covered', async () => {
    const { rows, check } = fixture()
    rows.push({ ...rows[0] })
    await expect(check()).rejects.toThrow(mismatch)
  })

  it('refuses duplicate operation identifiers before querying', async () => {
    const { query } = fixture()
    await expect(assertManualDerivedEffects(query, 'job', input, [chunks[0], chunks[0]]))
      .rejects.toThrow(mismatch)
    expect(query).not.toHaveBeenCalled()
  })
})
