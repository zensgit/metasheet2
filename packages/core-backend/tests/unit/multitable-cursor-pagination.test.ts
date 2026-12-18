import { describe, it, expect, vi } from 'vitest'
import {
  encodeRecordCursor,
  decodeRecordCursor,
  buildRecordsCacheKey,
  queryRecordsWithCursor,
  type MultitableRecordsQueryFn,
} from '../../src/multitable/records'

function encodeV2RecordCursor(id: string, sortValue: string | null): string {
  return Buffer.from(JSON.stringify({ id, sv: sortValue, v: 2 })).toString('base64url')
}

describe('encodeRecordCursor / decodeRecordCursor', () => {
  it('should round-trip encode then decode', () => {
    const id = 'rec_abc123'
    const sortValue = '2026-04-13T00:00:00Z'
    const cursor = encodeRecordCursor(id, sortValue)
    const decoded = decodeRecordCursor(cursor)
    expect(decoded.id).toBe(id)
    expect(decoded.sortValue).toBe(sortValue)
  })

  it('should produce a base64url string without padding', () => {
    const cursor = encodeRecordCursor('rec_1', 'val')
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/)
  })

  it('should handle empty sort value', () => {
    const cursor = encodeRecordCursor('rec_1', '')
    const decoded = decodeRecordCursor(cursor)
    expect(decoded.id).toBe('rec_1')
    expect(decoded.sortValue).toBe('')
  })

  it('should preserve the legacy structured token for non-null values', () => {
    expect(encodeRecordCursor('rec_1', 'value')).toBe(
      Buffer.from(JSON.stringify({ id: 'rec_1', sv: 'value' })).toString('base64url'),
    )
  })

  it('should round-trip an explicit null sort value', () => {
    const cursor = encodeRecordCursor('rec_1', null)
    expect(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toEqual({ id: 'rec_1', sv: null })
    expect(decodeRecordCursor(cursor)).toEqual({ id: 'rec_1', sortValue: null })
  })

  it('should preserve an ambiguous legacy empty sort value as an empty string', () => {
    const legacy = Buffer.from(JSON.stringify({ id: 'rec_1', sv: '' })).toString('base64url')
    expect(decodeRecordCursor(legacy)).toEqual({ id: 'rec_1', sortValue: '' })
  })

  it('should accept v2 without exposing its version publicly', () => {
    expect(decodeRecordCursor(encodeV2RecordCursor('rec_1', '{"nested":"object"}'))).toEqual({
      id: 'rec_1',
      sortValue: '{"nested":"object"}',
    })
  })

  it('should throw on invalid cursor string', () => {
    expect(() => decodeRecordCursor('not-valid-json!!!')).toThrow('Invalid cursor format')
  })

  it('should throw on structurally wrong payload', () => {
    const bad = Buffer.from(JSON.stringify({ foo: 1 })).toString('base64url')
    expect(() => decodeRecordCursor(bad)).toThrow('Invalid cursor format')
  })

  it.each([
    null,
    [],
    { id: 1, sv: 'value' },
    { id: 'rec_1', sv: 1 },
    { id: 'rec_1', sv: false },
    { id: 'rec_1', sv: {} },
    { id: 'rec_1', sv: 'value', v: 1 },
    { id: 'rec_1', sv: 'value', v: '2' },
    { id: 'rec_1', sv: 'value', v: null },
    { id: 'rec_1', sv: 'value', v: 3 },
  ])('should reject malformed cursor payload %j', (payload) => {
    const cursor = Buffer.from(JSON.stringify(payload)).toString('base64url')
    expect(() => decodeRecordCursor(cursor)).toThrow('Invalid cursor format')
  })
})

describe('buildRecordsCacheKey', () => {
  it('should return a deterministic key for the same params', () => {
    const a = buildRecordsCacheKey('sheet1', { filter: { status: 'active' }, cursor: 'abc' })
    const b = buildRecordsCacheKey('sheet1', { filter: { status: 'active' }, cursor: 'abc' })
    expect(a).toBe(b)
  })

  it('should differ when params differ', () => {
    const a = buildRecordsCacheKey('sheet1', { filter: { status: 'active' } })
    const b = buildRecordsCacheKey('sheet1', { filter: { status: 'inactive' } })
    expect(a).not.toBe(b)
  })

  it('should include sheetId prefix', () => {
    const key = buildRecordsCacheKey('sht_42', {})
    expect(key.startsWith('mt:records:sht_42:')).toBe(true)
  })
})

describe('queryRecordsWithCursor', () => {
  function makeMockQuery(rows: any[]): MultitableRecordsQueryFn {
    return async (sql: string, params?: unknown[]) => {
      // loadSheetRow check
      if (sql.includes('meta_sheets')) {
        return { rows: [{ id: 'sheet1', name: 'Test' }], rowCount: 1 }
      }
      // loadFieldsForSheet check
      if (sql.includes('meta_fields')) {
        return {
          rows: [
            { id: 'f1', name: 'Name', type: 'string', property: null, sheet_id: 'sheet1', order: 0 },
            { id: 'f2', name: 'State', type: 'string', property: null, sheet_id: 'sheet1', order: 1 },
          ],
          rowCount: 1,
        }
      }
      // The actual records query
      if (!sql.includes('AS cursor_sort_value')) {
        return { rows, rowCount: rows.length }
      }
      const projectedRows = rows.map((row) => {
        const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
        const value = data.f1
        return {
          ...row,
          cursor_sort_value: value == null ? null : typeof value === 'string' ? value : JSON.stringify(value),
          cursor_raw_value: value ?? null,
        }
      })
      if (sql.startsWith('SELECT data ->>')) {
        const anchorId = params?.[params.length - 1]
        const anchor = projectedRows.find((row) => row.id === anchorId)
        const anchorRows = anchor
          ? [{ cursor_sort_value: anchor.cursor_sort_value, cursor_raw_value: anchor.cursor_raw_value }]
          : []
        return { rows: anchorRows, rowCount: anchorRows.length }
      }
      return { rows: projectedRows, rowCount: projectedRows.length }
    }
  }

  it('should return hasMore false and null cursor for empty results', async () => {
    const query = makeMockQuery([])
    const result = await queryRecordsWithCursor({ query, sheetId: 'sheet1' })
    expect(result.items).toHaveLength(0)
    expect(result.hasMore).toBe(false)
    expect(result.nextCursor).toBeNull()
  })

  it('should return hasMore true when extra row exists', async () => {
    // Default limit is 100, so if we return 101 rows we should see hasMore = true
    const rows = Array.from({ length: 101 }, (_, i) => ({
      id: `rec_${i}`,
      sheet_id: 'sheet1',
      version: 1,
      data: JSON.stringify({ f1: `name_${i}` }),
    }))
    const query = makeMockQuery(rows)
    const result = await queryRecordsWithCursor({ query, sheetId: 'sheet1', limit: 100 })
    expect(result.items).toHaveLength(100)
    expect(result.hasMore).toBe(true)
    expect(result.nextCursor).not.toBeNull()
  })

  it('should return hasMore false when exactly at limit', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: `rec_${i}`,
      sheet_id: 'sheet1',
      version: 1,
      data: JSON.stringify({ f1: `name_${i}` }),
    }))
    const query = makeMockQuery(rows)
    const result = await queryRecordsWithCursor({ query, sheetId: 'sheet1', limit: 5 })
    expect(result.items).toHaveLength(5)
    expect(result.hasMore).toBe(false)
    expect(result.nextCursor).toBeNull()
  })

  it.each([
    { value: undefined, expected: null },
    { value: null, expected: null },
    { value: '', expected: '' },
  ])('should encode sort value $expected when the last row value is $value', async ({ value, expected }) => {
    const rows = [
      { id: 'rec_0', sheet_id: 'sheet1', version: 1, data: { f1: 'before' } },
      { id: 'rec_1', sheet_id: 'sheet1', version: 1, data: value === undefined ? {} : { f1: value } },
      { id: 'rec_2', sheet_id: 'sheet1', version: 1, data: { f1: 'after' } },
    ]
    const result = await queryRecordsWithCursor({
      query: makeMockQuery(rows),
      sheetId: 'sheet1',
      sort: { fieldId: 'f1', direction: 'asc' },
      limit: 2,
    })
    expect(result.nextCursor).not.toBeNull()
    expect(JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8'))).toEqual({
      id: 'rec_1',
      sv: expected,
      v: 2,
    })
    expect(decodeRecordCursor(result.nextCursor!)).toEqual({ id: 'rec_1', sortValue: expected })
  })

  describe.each(['asc', 'desc'] as const)('%s structured cursor emission', (direction) => {
    it.each([
      { value: { nested: 'object' }, expected: '{"nested":"object"}' },
      { value: ['array'], expected: '["array"]' },
    ])('uses the raw PostgreSQL sort text for $expected', async ({ value, expected }) => {
      const rows = [
        { id: 'rec_0', sheet_id: 'sheet1', version: 1, data: { f1: 'before' } },
        { id: 'rec_1', sheet_id: 'sheet1', version: 1, data: { f1: value } },
        { id: 'rec_2', sheet_id: 'sheet1', version: 1, data: { f1: 'after' } },
      ]
      const query = vi.fn(makeMockQuery(rows))
      const result = await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        sort: { fieldId: 'f1', direction },
        limit: 2,
      })
      const [sql] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['']
      expect(sql).toContain('data ->> $2 AS cursor_sort_value')
      expect(JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8'))).toEqual({
        id: 'rec_1',
        sv: expected,
        v: 2,
      })
      expect(decodeRecordCursor(result.nextCursor!)).toEqual({ id: 'rec_1', sortValue: expected })
    })
  })

  it('should preserve the unsorted cursor token', async () => {
    const rows = Array.from({ length: 3 }, (_, index) => ({
      id: `rec_${index}`,
      sheet_id: 'sheet1',
      version: 1,
      data: { f1: `name_${index}` },
    }))
    const result = await queryRecordsWithCursor({ query: makeMockQuery(rows), sheetId: 'sheet1', limit: 2 })
    expect(result.nextCursor).toBe(
      Buffer.from(JSON.stringify({ id: 'rec_1', sv: 'rec_1' })).toString('base64url'),
    )
  })

  it('should clamp limit to at least 1', async () => {
    const query = makeMockQuery([])
    const result = await queryRecordsWithCursor({ query, sheetId: 'sheet1', limit: -10 })
    expect(result.items).toHaveLength(0)
  })

  describe.each(['asc', 'desc'] as const)('%s cursor pages', (direction) => {
    it.each([
      { order: 'unsorted', selection: 'without a filter', fieldId: undefined, filter: undefined },
      { order: 'unsorted', selection: 'with an equality filter', fieldId: undefined, filter: { f1: 'active' } },
      { order: 'sorted', selection: 'without a filter', fieldId: 'f1', filter: undefined },
      { order: 'sorted', selection: 'with an equality filter', fieldId: 'f1', filter: { f1: 'active' } },
    ])('uses consecutive placeholders in $order SQL $selection', async ({ fieldId, filter }) => {
      const query = vi.fn(makeMockQuery([]))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: fieldId
          ? encodeV2RecordCursor('rec_10', 'sort-value')
          : encodeRecordCursor('rec_10', 'sort-value'),
        filter,
        sort: { fieldId, direction },
        limit: 10,
      })

      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      const placeholders = [...new Set(Array.from(sql.matchAll(/\$(\d+)/g), (match) => Number(match[1])))]
        .sort((left, right) => left - right)
      expect(params).toHaveLength(Math.max(...placeholders))
      expect(placeholders).toEqual(params.map((_, index) => index + 1))
      expect(params).toEqual([
        'sheet1',
        ...(filter ? ['f1', 'active'] : []),
        ...(fieldId ? [fieldId, 'sort-value'] : []),
        'rec_10',
        11,
      ])
    })
  })

  describe.each(['asc', 'desc'] as const)('%s keyset boundaries', (direction) => {
    it('uses the field direction with an ascending id tie-break and admits following nulls', async () => {
      const query = vi.fn(makeMockQuery([]))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeV2RecordCursor('rec_10', 'sort-value'),
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      const op = direction === 'desc' ? '<' : '>'
      expect(sql).toContain(
        `(data ->> $2 ${op} $3 OR (data ->> $2 = $3 AND id > $4) OR data ->> $2 IS NULL)`,
      )
      expect(sql).toContain(`ORDER BY data ->> $2 ${direction.toUpperCase()} NULLS LAST, id ASC`)
      expect(params).toEqual(['sheet1', 'f1', 'sort-value', 'rec_10', 11])
    })

    it('continues within null sort keys without comparing null to a value', async () => {
      const query = vi.fn(makeMockQuery([]))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeV2RecordCursor('rec_10', null),
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      expect(sql).toContain('(data ->> $2 IS NULL AND id > $3)')
      expect(sql).toContain(`ORDER BY data ->> $2 ${direction.toUpperCase()} NULLS LAST, id ASC`)
      expect(params).toEqual(['sheet1', 'f1', 'rec_10', 11])
    })

    it.each([
      { sortValue: '', anchorValue: null },
      { sortValue: 'array', anchorValue: ['array'] },
      { sortValue: '{"original":true}', anchorValue: { changed: true } },
    ])('keeps the self-contained v2 boundary $sortValue without an anchor query', async ({ sortValue, anchorValue }) => {
      const rows = [{ id: 'rec_10', sheet_id: 'sheet1', version: 1, data: { f1: anchorValue } }]
      const query = vi.fn(makeMockQuery(rows))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeV2RecordCursor('rec_10', sortValue),
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      expect(query.mock.calls.filter(([sql]) => sql.includes('FROM meta_records'))).toHaveLength(1)
      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      expect(sql).toContain('data ->> $2 = $3')
      expect(params).toEqual(['sheet1', 'f1', sortValue, 'rec_10', 11])
    })

    it.each([
      { value: { nested: 'object' }, legacyValue: '[object Object]', expected: '{"nested":"object"}' },
      { value: ['array'], legacyValue: 'array', expected: '["array"]' },
      { value: 'changed', legacyValue: 'original', expected: 'original' },
      { value: { nested: 'changed' }, legacyValue: 'stale', expected: 'stale' },
      { value: { toString: 'not callable' }, legacyValue: '[object Object]', expected: '[object Object]' },
    ])('uses SQL text only for a matching legacy structured anchor $value', async ({ value, legacyValue, expected }) => {
      const rows = [{ id: 'rec_10', sheet_id: 'sheet1', version: 1, data: { f1: value } }]
      const query = vi.fn(makeMockQuery(rows))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeRecordCursor('rec_10', legacyValue),
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      const [anchorSql] = query.mock.calls.find(([sql]) => sql.startsWith('SELECT data ->>')) ?? ['']
      expect(anchorSql).toContain('data -> $2 AS cursor_raw_value')
      const [, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      expect(params).toEqual(['sheet1', 'f1', expected, 'rec_10', 11])
    })

    it('preserves the legacy value when the anchor is missing or filter-excluded', async () => {
      const query = vi.fn(makeMockQuery([]))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeRecordCursor('rec_10', 'stale'),
        filter: { f2: 'active' },
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      const [, anchorParams = []] = query.mock.calls.find(([sql]) => sql.startsWith('SELECT data ->>')) ?? ['', []]
      expect(anchorParams).toEqual(['sheet1', 'f2', 'active', 'f1', 'rec_10'])
      const [, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      expect(params).toEqual(['sheet1', 'f2', 'active', 'f1', 'stale', 'rec_10', 11])
    })

    it('disambiguates a legacy empty token against its null anchor with matching filters', async () => {
      const rows = ['rec_10', 'rec_11', 'rec_12'].map((id) => ({
        id,
        sheet_id: 'sheet1',
        version: 1,
        data: { f1: null, f2: 'active' },
      }))
      const query = vi.fn(makeMockQuery(rows))
      const legacyCursor = Buffer.from(JSON.stringify({ id: 'rec_10', sv: '' })).toString('base64url')
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: legacyCursor,
        filter: { f2: 'active' },
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      const [anchorSql, anchorParams = []] = query.mock.calls.find(([sql]) => sql.startsWith('SELECT data ->>')) ?? ['', []]
      expect(anchorSql).toBe(
        'SELECT data ->> $4 AS cursor_sort_value, data -> $4 AS cursor_raw_value FROM meta_records WHERE sheet_id = $1 AND data ->> $2 = $3 AND id = $5 LIMIT 1',
      )
      expect(anchorParams).toEqual(['sheet1', 'f2', 'active', 'f1', 'rec_10'])

      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      expect(sql).toContain('(data ->> $4 IS NULL AND id > $5)')
      expect(params).toEqual(['sheet1', 'f2', 'active', 'f1', 'rec_10', 11])
    })

    it('keeps an actual empty string in the non-null boundary', async () => {
      const rows = [{ id: 'rec_10', sheet_id: 'sheet1', version: 1, data: { f1: '' } }]
      const query = vi.fn(makeMockQuery(rows))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeRecordCursor('rec_10', ''),
        sort: { fieldId: 'f1', direction },
        limit: 10,
      })

      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      const op = direction === 'desc' ? '<' : '>'
      expect(sql).toContain(
        `(data ->> $2 ${op} $3 OR (data ->> $2 = $3 AND id > $4) OR data ->> $2 IS NULL)`,
      )
      expect(params).toEqual(['sheet1', 'f1', '', 'rec_10', 11])
    })

    it('leaves the neighboring unsorted keyset unchanged', async () => {
      const query = vi.fn(makeMockQuery([]))
      await queryRecordsWithCursor({
        query,
        sheetId: 'sheet1',
        cursor: encodeRecordCursor('rec_10', 'rec_10'),
        sort: { direction },
        limit: 10,
      })

      const [sql, params = []] = query.mock.calls.find(([sql]) => sql.includes('SELECT id,') && sql.includes('FROM meta_records')) ?? ['', []]
      const op = direction === 'desc' ? '<' : '>'
      expect(sql).toContain(`WHERE sheet_id = $1 AND id ${op} $2 ORDER BY id ${direction.toUpperCase()} LIMIT $3`)
      expect(params).toEqual(['sheet1', 'rec_10', 11])
    })
  })
})
