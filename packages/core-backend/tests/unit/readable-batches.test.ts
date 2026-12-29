import { describe, expect, it } from 'vitest'
import { LISTED_AFTER, LISTED_ORDER, READABLE_BATCH_SIZE, firstReadable, positionParams, type ListPosition } from '../../src/multitable/readable-batches'

interface Row { id: string; listed_at: string; readable: boolean }
const position = (row: Row): string => `${row.listed_at} ${row.id}`

/** The table as the statement of a batch reads it, and the positions it was read from. */
function table(total: number, readable: (n: number) => boolean) {
  const rows: Row[] = Array.from({ length: total }, (_, n) => ({
    // Seven rows to a moment, moments a microsecond apart.
    listed_at: `2026-01-01 00:00:00.${String(Math.floor(n / 7)).padStart(6, '0')}+00`, id: `row-${String(n).padStart(5, '0')}`, readable: readable(n),
  }))
  const asked: Array<ListPosition | null> = []
  const read = async (after: ListPosition | null): Promise<Row[]> => {
    asked.push(after)
    return rows.filter(row => !after || position(row) > `${after.listedAt} ${after.id}`).slice(0, READABLE_BATCH_SIZE)
  }
  return { rows, asked, read }
}
const keep = async (rows: Row[]): Promise<string[]> => rows.filter(row => row.readable).map(row => row.id)

describe('a list whose limit counts the readable rows', () => {
  it('stops at the batch that fills it, however many rows there are', async () => {
    const { rows, asked, read } = table(50 * READABLE_BATCH_SIZE, () => true)
    expect(await firstReadable(READABLE_BATCH_SIZE, read, keep)).toEqual(rows.slice(0, READABLE_BATCH_SIZE).map(row => row.id))
    expect(asked).toEqual([null])
  })

  it('goes on from the last row looked at until there are enough', async () => {
    const { rows, asked, read } = table(50 * READABLE_BATCH_SIZE, n => n >= 2 * READABLE_BATCH_SIZE + 10)
    expect(await firstReadable(50, read, keep)).toEqual(rows.slice(2 * READABLE_BATCH_SIZE + 10, 2 * READABLE_BATCH_SIZE + 60).map(row => row.id))
    const last = (batch: number) => rows[batch * READABLE_BATCH_SIZE - 1]!
    expect(asked).toEqual([null, ...[1, 2].map(batch => ({ listedAt: last(batch).listed_at, id: last(batch).id }))])
  })

  it('returns every readable row once, in order, where there are fewer than the limit', async () => {
    const scattered = (n: number): boolean => n % 97 === 0 || n % READABLE_BATCH_SIZE === 0 || n % READABLE_BATCH_SIZE === READABLE_BATCH_SIZE - 1
    const { rows, asked, read } = table(3 * READABLE_BATCH_SIZE + 1, scattered)
    expect(await firstReadable(200, read, keep)).toEqual(rows.filter(row => row.readable).map(row => row.id))
    expect(asked).toHaveLength(4)
  })

  it('asks nothing about an empty batch', async () => {
    const { asked, read } = table(READABLE_BATCH_SIZE, () => false)
    const kept: number[] = []
    expect(await firstReadable(10, read, async (rows) => { kept.push(rows.length); return [] })).toEqual([])
    expect(asked).toHaveLength(2)
    expect(kept).toEqual([READABLE_BATCH_SIZE])
  })

  it('compares and orders by the same two columns', () => {
    expect(LISTED_AFTER('$3', '$4')).toBe(
      `($3::timestamptz IS NULL OR (COALESCE(created_at, 'infinity'::timestamptz), id) > ($3::timestamptz, $4::text))`)
    expect(LISTED_ORDER).toBe(`ORDER BY COALESCE(created_at, 'infinity'::timestamptz) ASC, id ASC LIMIT ${READABLE_BATCH_SIZE}`)
    expect(positionParams(null)).toEqual([null, null])
    expect(positionParams({ listedAt: 'infinity', id: 'x' })).toEqual(['infinity', 'x'])
  })
})
