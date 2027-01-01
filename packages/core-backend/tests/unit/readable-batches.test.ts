import { describe, expect, it } from 'vitest'
import {
  LARGEST_READABLE_BATCH, READABLE_BATCH_SIZE, basesOfOrg, firstReadable, sheetsOfBase, sheetsOfBases, sheetsOfOrg, walkSheetsOfBases,
  type ListPosition,
} from '../../src/multitable/readable-batches'

const LISTED_AT = `COALESCE(created_at, 'infinity'::timestamptz)`
const flat = (sql: string): string => sql.replace(/\s+/g, ' ').trim()

interface Row { id: string; listed_at: string; readable: boolean }
const position = (row: { id: string; listed_at: string }): string => `${row.listed_at} ${row.id}`
/** Seven rows to a moment, moments a microsecond apart. */
const moment = (n: number): string => `2026-01-01 00:00:00.${String(Math.floor(n / 7)).padStart(6, '0')}+00`

/** The table as the statement of a batch reads it, and what it was asked. */
function table(total: number, readable: (n: number) => boolean) {
  const rows: Row[] = Array.from({ length: total }, (_, n) => ({ listed_at: moment(n), id: `row-${String(n).padStart(6, '0')}`, readable: readable(n) }))
  const asked: Array<[ListPosition | null, number]> = []
  const read = async (after: ListPosition | null, size: number): Promise<Row[]> => {
    asked.push([after, size])
    return rows.filter(row => !after || position(row) > `${after.listedAt} ${after.id}`).slice(0, size)
  }
  return { rows, asked, read }
}
const keep = async (rows: Row[]): Promise<string[]> => rows.filter(row => row.readable).map(row => row.id)
const after = (row: Row): ListPosition => ({ listedAt: row.listed_at, id: row.id })

describe('a list whose limit counts the readable rows', () => {
  it('stops at the batch that fills it, however many rows there are', async () => {
    const { rows, asked, read } = table(10_000, () => true)
    expect(await firstReadable(200, read, keep)).toEqual(rows.slice(0, 200).map(row => row.id))
    expect(asked).toEqual([[null, 200]])
  })

  it('goes on from the last row looked at, in growing batches, until there are enough', async () => {
    const { rows, asked, read } = table(10_000, n => n >= 610)
    expect(await firstReadable(50, read, keep)).toEqual(rows.slice(610, 660).map(row => row.id))
    expect(asked).toEqual([[null, 200], [after(rows[199]!), 400], [after(rows[599]!), 800]])
  })

  it('returns every readable row once, in order, where there are fewer than the limit', async () => {
    const edges = new Set([0, 199, 200, 599, 600, 1399, 1400, 1500])
    const { rows, asked, read } = table(1501, n => edges.has(n) || n % 97 === 0)
    expect(await firstReadable(200, read, keep)).toEqual(rows.filter(row => row.readable).map(row => row.id))
    expect(asked.map(([, size]) => size)).toEqual([200, 400, 800, 1600])
  })

  it('looks at every row once and in few round trips where nothing can be read', async () => {
    const { asked, read } = table(100_000, () => false)
    let looked = 0
    expect(await firstReadable(200, read, async (rows) => { looked += rows.length; return [] })).toEqual([])
    expect(looked).toBe(100_000)
    expect(asked.length).toBeLessThan(40)
    expect(Math.max(...asked.map(([, size]) => size))).toBe(LARGEST_READABLE_BATCH)
  })

  it('asks nothing about an empty batch', async () => {
    const { asked, read } = table(READABLE_BATCH_SIZE, () => false)
    const kept: number[] = []
    expect(await firstReadable(10, read, async (rows) => { kept.push(rows.length); return [] })).toEqual([])
    expect(asked).toHaveLength(2)
    expect(kept).toEqual([READABLE_BATCH_SIZE])
  })
})

describe('the statement of a batch', () => {
  const at: ListPosition = { listedAt: 'infinity', id: 'x' }

  it.each([
    ['bases', (p: ListPosition | null) => basesOfOrg('org', '^hidden', p, 400), ['^hidden', 'org']],
    ['sheets', (p: ListPosition | null) => sheetsOfOrg('org', '^hidden', p, 400), ['^hidden', 'org']],
    ['sheets of a base by their ids', (p: ListPosition | null) => sheetsOfBase('base', ['sheet'], p, 400), ['base', ['sheet']]],
  ] as const)('compares and orders %s by the expression of the index, and compares nothing at the beginning', (_name, statement, own) => {
    const order = ` ORDER BY ${LISTED_AT} ASC, id ASC LIMIT 400`
    const first = statement(null)
    expect(flat(first.sql).endsWith(order)).toBe(true)
    expect(first.sql).not.toContain('$3')
    expect(first.params).toEqual(own)
    const next = statement(at)
    expect(flat(next.sql).endsWith(` AND (${LISTED_AT}, id) > ($3::timestamptz, $4::text)${order}`)).toBe(true)
    expect(next.params).toEqual([...own, 'infinity', 'x'])
  })

  it('reads all sheets of one base as it reads those of several', () => {
    expect(sheetsOfBase('a', null, null, 400)).toEqual(sheetsOfBases([{ baseId: 'a', listedAt: '-infinity', id: '' }], 400))
    expect(sheetsOfBase('a', null, at, 400)).toEqual(sheetsOfBases([{ baseId: 'a', ...at }], 400))
  })

  it('begins every base at its own position', () => {
    const { sql, params } = sheetsOfBases([{ baseId: 'a', listedAt: '-infinity', id: '' }, { baseId: 'b', ...at }], 7)
    expect(flat(sql)).toContain(`WHERE deleted_at IS NULL AND (base_id, ${LISTED_AT}, id) > (c.base, c.listed_at, c.id) ORDER BY base_id ASC, ${LISTED_AT} ASC, id ASC LIMIT $4 ) s WHERE s.base_id = c.base`)
    expect(params).toEqual([['a', 'b'], ['-infinity', 'infinity'], ['', 'x'], 7])
  })
})

describe('the sheets of several bases', () => {
  /** `sizes[n]` sheets in base n. */
  function bases(sizes: number[]) {
    const sheets = sizes.flatMap((size, base) => Array.from({ length: size }, (_, n) => (
      { base_id: `base-${String(base).padStart(4, '0')}`, id: `sheet-${String(n).padStart(6, '0')}`, listed_at: moment(n) })))
    const rounds: Array<{ bases: number; rows: number }> = []
    const walk = walkSheetsOfBases(async ({ params }) => {
      const [ids, times, last, each] = params as [string[], string[], string[], number]
      const found = ids.flatMap((id, i) => sheets
        .filter(sheet => sheet.base_id === id && (times[i] === '-infinity' || position(sheet) > `${times[i]} ${last[i]}`)).slice(0, each))
      rounds.push({ bases: ids.length, rows: found.length })
      return found
    })
    return { sheets, ids: sizes.map((_, base) => `base-${String(base).padStart(4, '0')}`), rounds, walk }
  }

  it('gives every sheet once, never more in a batch than its size', async () => {
    const { sheets, ids, rounds, walk } = bases([0, 1, 199, 200, 201, 2500, 3])
    const seen: string[] = []
    while (walk.unfinished(ids).length > 0) for (const sheet of await walk.next(ids)) seen.push(`${sheet.base_id} ${sheet.id}`)
    expect([...seen].sort()).toEqual(sheets.map(sheet => `${sheet.base_id} ${sheet.id}`).sort())
    rounds.forEach(({ rows }, round) => expect(rows).toBeLessThanOrEqual(Math.min(READABLE_BATCH_SIZE * 2 ** round, LARGEST_READABLE_BATCH)))
    expect(await walk.next(ids)).toEqual([])
  })

  it('looks at one sheet of each of two hundred large bases when the first one settles it', async () => {
    const { ids, rounds, walk } = bases(Array.from({ length: 200 }, () => 50))
    expect(await walk.next(ids)).toHaveLength(200)
    expect(rounds).toEqual([{ bases: 200, rows: 200 }])
    expect(walk.unfinished(ids)).toEqual(ids)
  })

  it('goes on only with the bases it is asked about, from where each was left', async () => {
    const { ids, walk } = bases([500, 500])
    const first = await walk.next(ids)
    expect(first.filter(sheet => sheet.base_id === ids[1])).toHaveLength(100)
    const second = await walk.next([ids[1]!])
    expect(second.map(sheet => sheet.id)).toEqual(Array.from({ length: 400 }, (_, n) => `sheet-${String(n + 100).padStart(6, '0')}`))
    expect(second.every(sheet => sheet.base_id === ids[1])).toBe(true)
    await walk.next([ids[1]!])
    expect(walk.unfinished(ids)).toEqual([ids[0]])
  })

  it('takes more bases than a batch has rows in turns', async () => {
    const { ids, rounds, walk } = bases(Array.from({ length: 450 }, () => 1))
    let open = ids
    let seen = 0
    while (open.length > 0) {
      seen += (await walk.next(open)).length
      open = walk.unfinished(open)
    }
    expect(seen).toBe(450)
    expect(rounds[0]).toEqual({ bases: 200, rows: 200 })
  })
})
