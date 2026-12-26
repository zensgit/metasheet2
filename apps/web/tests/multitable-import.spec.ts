import { describe, expect, it, vi } from 'vitest'
import { MultitableApiClient } from '../src/multitable/api/client'
import { bulkImportRecords, skipDuplicateImportRows } from '../src/multitable/import/bulk-import'
import { buildImportedRecords, parseDelimitedText } from '../src/multitable/import/delimited'

describe('multitable import parsing', () => {
  it('parses TSV text into rows', () => {
    const parsed = parseDelimitedText('Name\tAge\nAlice\t30\nBob\t28')
    expect(parsed.delimiter).toBe('\t')
    expect(parsed.rows).toEqual([
      ['Name', 'Age'],
      ['Alice', '30'],
      ['Bob', '28'],
    ])
  })

  it('parses CSV with quoted commas', () => {
    const parsed = parseDelimitedText('Name,Note\n"Alice, A.","says ""hi"""')
    expect(parsed.delimiter).toBe(',')
    expect(parsed.rows).toEqual([
      ['Name', 'Note'],
      ['Alice, A.', 'says "hi"'],
    ])
  })

  it('a quote inside a cell is text, and one that is never closed takes no other cell with it', () => {
    expect(parseDelimitedText('Name\tSize\tQty\nBall valve\t1/2"\t5\nElbow\tDN20\t8\nFlange\t3/4"\t2').rows).toEqual([
      ['Name', 'Size', 'Qty'], ['Ball valve', '1/2"', '5'], ['Elbow', 'DN20', '8'], ['Flange', '3/4"', '2'],
    ])
    expect(parseDelimitedText('Size 1/2",Qty\n"open,1\nx,2')).toEqual({ delimiter: ',', rows: [['Size 1/2"', 'Qty'], ['"open', '1'], ['x', '2']] })
    expect(parseDelimitedText('A,B\n"two\nlines, ""quoted""",2').rows).toEqual([['A', 'B'], ['two\nlines, "quoted"', '2']])
  })

  it('an empty first heading does not move the columns', () => {
    expect(parseDelimitedText('\n\tName\n1\tAlice\n\n').rows).toEqual([['', 'Name'], ['1', 'Alice']])
    expect(parseDelimitedText(' \n\t\n').rows).toEqual([])
  })

  it.each([
    ['1,234.50', 1234.5], ['¥300', 300], ['￥ 1,200', 1200], ['-$5.5', -5.5], ['(1,234.50)', -1234.5], ['.5', 0.5], [' 7 ', 7], ['1e3', 1000],
  ])('a number cell reading "%s" is imported as %d', async (text, value) => {
    const fields = [{ id: 'n', name: 'Price', type: 'number' }] as any
    expect((await buildImportedRecords({ parsedRows: [[text]], fieldMapping: { 0: 'n' }, fields })).records).toEqual([{ n: value }])
  })

  it('a number or tick box nobody can read fails its row by name; a blank one does not', async () => {
    const fields = [{ id: 't', name: 'Title', type: 'string' }, { id: 'n', name: 'Price', type: 'number' }, { id: 'b', name: 'Done', type: 'boolean' }] as any
    const built = await buildImportedRecords({
      parsedRows: [['a', 'abc', '是'], ['b', '12.5%', '√'], ['c', '1,23', 'Yes'], ['d', '2', '待定'], ['e', ' ', '否'], ['f', '3', '✓'], ['g', '', '']],
      fieldMapping: { 0: 't', 1: 'n', 2: 'b' }, fields, isZh: true,
    })
    expect(built.records).toEqual([{ t: 'e', n: null, b: false }, { t: 'f', n: 3, b: true }, { t: 'g', n: null, b: false }])
    expect(built.failures.map((failure) => [failure.rowIndex, failure.fieldName, failure.message])).toEqual([
      [0, 'Price', '「Price」的内容不是数字'], [1, 'Price', '「Price」的内容不是数字'], [2, 'Price', '「Price」的内容不是数字'],
      [3, 'Done', '「Done」只能填"是"或"否"'],
    ])
  })

  it('coerces imported values using field types', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Alice', '30', 'true', '2026-03-19']],
      fieldMapping: { 0: 'fld_name', 1: 'fld_age', 2: 'fld_active', 3: 'fld_date' },
      fields: [
        { id: 'fld_name', name: 'Name', type: 'string' },
        { id: 'fld_age', name: 'Age', type: 'number' },
        { id: 'fld_active', name: 'Active', type: 'boolean' },
        { id: 'fld_date', name: 'Date', type: 'date' },
      ],
    })

    expect(records.records).toEqual([
      {
        fld_name: 'Alice',
        fld_age: 30,
        fld_active: true,
        fld_date: '2026-03-19',
      },
    ])
    expect(records.rowIndexes).toEqual([0])
    expect(records.failures).toEqual([])
  })

  it('resolves people fields to linked record ids during import', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Alice <alice@example.com>']],
      fieldMapping: { 0: 'fld_people' },
      fields: [
        {
          id: 'fld_people',
          name: 'People',
          type: 'link',
          property: { refKind: 'user', foreignSheetId: 'sheet_people' },
        },
      ],
      fieldResolvers: {
        fld_people: async (rawValue) => {
          expect(rawValue).toContain('alice@example.com')
          return ['rec_person_1']
        },
      },
    })

    expect(records.records).toEqual([{ fld_people: ['rec_person_1'] }])
    expect(records.rowIndexes).toEqual([0])
    expect(records.failures).toEqual([])
  })

  it('resolves a NATIVE person field (type=person) to USERIDs via its kind-aware resolver', async () => {
    // Native person is NO LONGER isLinkField, but delimited import must still route it through the
    // injected resolver (which resolves to userIds, not People-sheet recordIds).
    const resolver = vi.fn(async (rawValue: string) => {
      expect(rawValue).toContain('alice@example.com')
      return ['u_alice']
    })
    const records = await buildImportedRecords({
      parsedRows: [['Alice <alice@example.com>']],
      fieldMapping: { 0: 'fld_owner' },
      fields: [
        { id: 'fld_owner', name: 'Owner', type: 'person', property: { limitSingleRecord: false } },
      ],
      fieldResolvers: { fld_owner: resolver },
    })

    expect(resolver).toHaveBeenCalledTimes(1)
    expect(records.records).toEqual([{ fld_owner: ['u_alice'] }])
    expect(records.rowIndexes).toEqual([0])
    expect(records.failures).toEqual([])
  })

  it('reports unresolved people values as preflight failures', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Unknown Person']],
      fieldMapping: { 0: 'fld_people' },
      fields: [
        {
          id: 'fld_people',
          name: 'People',
          type: 'link',
          property: { refKind: 'user', foreignSheetId: 'sheet_people' },
        },
      ],
      fieldResolvers: {
        fld_people: async () => null,
      },
    })

    expect(records.records).toEqual([])
    expect(records.rowIndexes).toEqual([])
    expect(records.failures).toEqual([
      expect.objectContaining({
        rowIndex: 0,
        retryable: false,
        message: 'Unable to resolve people value for People: Unknown Person',
      }),
    ])
  })

  it('localizes unresolved people values when isZh is requested and preserves raw value', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Unknown Person']],
      fieldMapping: { 0: 'fld_people' },
      fields: [
        {
          id: 'fld_people',
          name: '负责人',
          type: 'link',
          property: { refKind: 'user', foreignSheetId: 'sheet_people' },
        },
      ],
      fieldResolvers: {
        fld_people: async () => null,
      },
      isZh: true,
    })

    expect(records.failures).toEqual([
      expect.objectContaining({
        rowIndex: 0,
        retryable: false,
        message: '无法解析 负责人 的人员值：Unknown Person',
      }),
    ])
  })

  it('prefers field overrides over people resolution failures', async () => {
    const resolver = vi.fn(async () => {
      throw new Error('Multiple people match "Owner". Use email for an exact match.')
    })

    const records = await buildImportedRecords({
      parsedRows: [['Owner']],
      fieldMapping: { 0: 'fld_people' },
      fields: [
        {
          id: 'fld_people',
          name: 'People',
          type: 'link',
          property: { refKind: 'user', foreignSheetId: 'sheet_people', limitSingleRecord: true },
        },
      ],
      fieldResolvers: {
        fld_people: resolver,
      },
      fieldOverrides: {
        0: {
          fld_people: ['rec_person_fixed'],
        },
      },
    })

    expect(records.records).toEqual([{ fld_people: ['rec_person_fixed'] }])
    expect(records.rowIndexes).toEqual([0])
    expect(records.failures).toEqual([])
    expect(resolver).not.toHaveBeenCalled()
  })

  it('supports generic linked-record resolvers during import', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Acme Supply']],
      fieldMapping: { 0: 'fld_vendor' },
      fields: [
        {
          id: 'fld_vendor',
          name: 'Vendor',
          type: 'link',
          property: { foreignSheetId: 'sheet_vendors', limitSingleRecord: true },
        },
      ],
      fieldResolvers: {
        fld_vendor: async (rawValue) => {
          expect(rawValue).toBe('Acme Supply')
          return ['rec_vendor_1']
        },
      },
    })

    expect(records.records).toEqual([{ fld_vendor: ['rec_vendor_1'] }])
    expect(records.rowIndexes).toEqual([0])
    expect(records.failures).toEqual([])
  })

  it('fails link rows when the workbench has no resolver for the field', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Vendor']],
      fieldMapping: { 0: 'fld_vendor' },
      fields: [
        {
          id: 'fld_vendor',
          name: 'Vendor',
          type: 'link',
          property: { foreignSheetId: 'sheet_vendors', limitSingleRecord: true },
        },
      ],
      fieldResolvers: {},
    })

    expect(records.records).toEqual([])
    expect(records.rowIndexes).toEqual([])
    expect(records.failures).toEqual([
      expect.objectContaining({
        rowIndex: 0,
        fieldId: 'fld_vendor',
        fieldName: 'Vendor',
        retryable: false,
        message: 'No import resolver is configured for linked field Vendor',
      }),
    ])
  })

  it('localizes missing link resolver fallback and keeps the field name raw', async () => {
    const records = await buildImportedRecords({
      parsedRows: [['Vendor']],
      fieldMapping: { 0: 'fld_vendor' },
      fields: [
        {
          id: 'fld_vendor',
          name: '供应商',
          type: 'link',
          property: { foreignSheetId: 'sheet_vendors', limitSingleRecord: true },
        },
      ],
      fieldResolvers: {},
      isZh: true,
    })

    expect(records.failures).toEqual([
      expect.objectContaining({
        fieldId: 'fld_vendor',
        fieldName: '供应商',
        message: '关联字段 供应商 未配置导入解析器',
      }),
    ])
  })

  // #5809 refuter round — the build is cancellable and lets resolvers look ahead.
  it('stops at the next row once the signal aborts and rejects with AbortError (no records returned)', async () => {
    const controller = new AbortController()
    const seen: string[] = []
    const resolver = vi.fn(async (rawValue: string, _field: unknown, context?: { signal?: AbortSignal }) => {
      seen.push(rawValue)
      expect(context?.signal).toBe(controller.signal)
      if (rawValue === 'Fake B') controller.abort()
      return ['u_fake']
    })

    await expect(buildImportedRecords({
      parsedRows: [['Fake A'], ['Fake B'], ['Fake C']],
      fieldMapping: { 0: 'fld_owner' },
      fields: [{ id: 'fld_owner', name: 'Owner', type: 'person', property: {} }],
      fieldResolvers: { fld_owner: resolver },
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError', message: 'Import cancelled' })
    expect(seen).toEqual(['Fake A', 'Fake B'])
  })

  it('does not record an abort-caused resolver error as a row failure', async () => {
    const controller = new AbortController()
    const resolver = vi.fn(async () => {
      controller.abort()
      throw Object.assign(new Error('dropped'), { name: 'AbortError' })
    })

    await expect(buildImportedRecords({
      parsedRows: [['Fake A']],
      fieldMapping: { 0: 'fld_owner' },
      fields: [{ id: 'fld_owner', name: 'Owner', type: 'person', property: {} }],
      fieldResolvers: { fld_owner: resolver },
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('primes each resolver once, before any row, with its column values (blanks and overridden cells left out)', async () => {
    const order: string[] = []
    const resolver = Object.assign(
      vi.fn(async (rawValue: string) => {
        order.push(`resolve:${rawValue}`)
        return ['u_fake']
      }),
      {
        prime: vi.fn((rawValues: string[]) => {
          order.push(`prime:${rawValues.join('|')}`)
        }),
      },
    )
    const plainText = Object.assign(vi.fn(), { prime: vi.fn() })

    const result = await buildImportedRecords({
      parsedRows: [['Fake A', 'x'], ['  ', 'y'], ['Fake C', 'z'], [' Fake D ', 'w']],
      fieldMapping: { 0: 'fld_owner', 1: 'fld_note' },
      fields: [
        { id: 'fld_owner', name: 'Owner', type: 'person', property: { limitSingleRecord: false } },
        { id: 'fld_note', name: 'Note', type: 'string' },
      ],
      fieldResolvers: { fld_owner: resolver, fld_note: plainText },
      fieldOverrides: { 2: { fld_owner: ['u_override'] } },
    })

    expect(resolver.prime).toHaveBeenCalledTimes(1)
    expect(order[0]).toBe('prime:Fake A|Fake D')
    expect(order.slice(1)).toEqual(['resolve:Fake A', 'resolve:Fake D'])
    // A column that is not a link/person column is never primed.
    expect(plainText.prime).not.toHaveBeenCalled()
    expect(result.records).toHaveLength(4)
  })

  it('ignores a throwing prime (the rows still resolve)', async () => {
    const resolver = Object.assign(vi.fn(async () => ['u_fake']), {
      prime: vi.fn(() => {
        throw new Error('look-ahead broke')
      }),
    })

    const result = await buildImportedRecords({
      parsedRows: [['Fake A']],
      fieldMapping: { 0: 'fld_owner' },
      fields: [{ id: 'fld_owner', name: 'Owner', type: 'person', property: {} }],
      fieldResolvers: { fld_owner: resolver },
    })

    expect(result.failures).toEqual([])
    expect(result.records).toEqual([{ fld_owner: ['u_fake'] }])
  })

  it('skips duplicate rows using the primary import field against existing and in-batch values', () => {
    const result = skipDuplicateImportRows({
      records: [
        { fld_name: 'Alpha', fld_status: 'Open' },
        { fld_name: 'alpha', fld_status: 'Closed' },
        { fld_name: 'Beta', fld_status: 'Open' },
      ],
      rowIndexes: [0, 1, 2],
      primaryFieldId: 'fld_name',
      primaryFieldName: 'Name',
      existingKeys: ['beta'],
    })

    expect(result.records).toEqual([{ fld_name: 'Alpha', fld_status: 'Open' }])
    expect(result.rowIndexes).toEqual([0])
    expect(result.skippedRows).toEqual([
      expect.objectContaining({
        rowIndex: 1,
        fieldId: 'fld_name',
        skipped: true,
        message: 'Skipped duplicate row because Name already exists: alpha',
      }),
      expect.objectContaining({
        rowIndex: 2,
        fieldId: 'fld_name',
        skipped: true,
        message: 'Skipped duplicate row because Name already exists: Beta',
      }),
    ])
  })

  it('localizes duplicate-row skipped messages and keeps raw field/value text', () => {
    const result = skipDuplicateImportRows({
      records: [
        { fld_name: 'Alpha' },
        { fld_name: 'alpha' },
      ],
      rowIndexes: [0, 1],
      primaryFieldId: 'fld_name',
      primaryFieldName: '名称',
      isZh: true,
    })

    expect(result.skippedRows).toEqual([
      expect.objectContaining({
        rowIndex: 1,
        message: '已跳过重复行，因为 名称 已存在：alpha',
      }),
    ])
  })
})

describe('multitable bulk import', () => {
  it('imports all records via createRecord', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { record: { id: 'rec_1', version: 1, data: {} } } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      viewId: 'view_grid',
      records: [{ fld_name: 'A' }, { fld_name: 'B' }],
    })

    expect(result).toEqual({ attempted: 2, succeeded: 2, failed: 0, firstError: null, failures: [] })
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('reports partial failures instead of swallowing them', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { record: { id: 'rec_1', version: 1, data: {} } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Invalid select option' } }), { status: 400 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }, { fld_name: 'B' }],
    })

    expect(result.succeeded).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.attempted).toBe(2)
    expect(result.firstError).toBe('Invalid select option')
    expect(result.failures).toEqual([
      { index: 1, message: 'Invalid select option', status: 400, code: undefined, retryable: false },
    ])
  })

  it('marks transient server failures as retryable', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Temporary outage' } }), { status: 503 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }],
      maxRetryAttempts: 0,
    })

    expect(result.failures).toEqual([
      { index: 0, message: 'Temporary outage', status: 503, code: undefined, retryable: true },
    ])
  })

  it('retries retryable failures once using Retry-After when present', async () => {
    const sleepFn = vi.fn(async () => {})
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Rate limited' } }), {
        status: 429,
        headers: { 'Retry-After': '2' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { record: { id: 'rec_1', version: 1, data: {} } } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }],
      sleepFn,
      jitterFn: (delayMs) => delayMs,
    })

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(sleepFn).toHaveBeenCalledWith(2000)
    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0, firstError: null, failures: [] })
  })

  it('uses bounded concurrency for larger imports', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const resolvers: Array<() => void> = []
    const fetchFn = vi.fn(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>((resolve) => {
        resolvers.push(() => {
          inFlight -= 1
          resolve()
        })
      })
      return new Response(JSON.stringify({ ok: true, data: { record: { id: `rec_${maxInFlight}`, version: 1, data: {} } } }), { status: 200 })
    })
    const client = new MultitableApiClient({ fetchFn })

    const importPromise = bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }, { fld_name: 'B' }, { fld_name: 'C' }],
      concurrency: 2,
    })

    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(maxInFlight).toBe(2)

    resolvers.splice(0, 2).forEach((resolve) => resolve())
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0))
    expect(fetchFn).toHaveBeenCalledTimes(3)

    resolvers.splice(0).forEach((resolve) => resolve())
    const result = await importPromise

    expect(maxInFlight).toBe(2)
    expect(result).toEqual({ attempted: 3, succeeded: 3, failed: 0, firstError: null, failures: [] })
  })

  it('uses fallback exponential backoff with jitter when Retry-After is absent', async () => {
    const sleepFn = vi.fn(async () => {})
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Temporary outage' } }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { record: { id: 'rec_1', version: 1, data: {} } } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }],
      retryBaseDelayMs: 250,
      sleepFn,
      jitterFn: (delayMs) => delayMs,
    })

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(sleepFn).toHaveBeenCalledWith(250)
    expect(result).toEqual({ attempted: 1, succeeded: 1, failed: 0, firstError: null, failures: [] })
  })

  it('caps server-provided Retry-After delays', async () => {
    const sleepFn = vi.fn(async () => {})
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Rate limited' } }), {
        status: 429,
        headers: { 'Retry-After': '3600' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { record: { id: 'rec_1', version: 1, data: {} } } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }],
      maxRetryDelayMs: 1200,
      sleepFn,
      jitterFn: (delayMs) => delayMs,
    })

    expect(sleepFn).toHaveBeenCalledWith(1200)
  })

  it('returns retryable failures after exhausting retries', async () => {
    const sleepFn = vi.fn(async () => {})
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Temporary outage' } }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { message: 'Temporary outage' } }), { status: 503 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }],
      retryBaseDelayMs: 200,
      sleepFn,
      jitterFn: (delayMs) => delayMs,
    })

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(sleepFn).toHaveBeenCalledWith(200)
    expect(result.failures).toEqual([
      { index: 0, message: 'Temporary outage', status: 503, code: undefined, retryable: true },
    ])
  })

  it('aborts an in-flight import before later chunks start', async () => {
    const controller = new AbortController()
    const fetchFn = vi.fn((_input: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | undefined
      const abort = () => reject(Object.assign(new Error('Import cancelled'), { name: 'AbortError' }))
      if (!signal) {
        reject(new Error('Missing AbortSignal'))
        return
      }
      if (signal.aborted) {
        abort()
        return
      }
      signal.addEventListener('abort', abort, { once: true })
    }))
    const client = new MultitableApiClient({ fetchFn })

    const importPromise = bulkImportRecords({
      client,
      sheetId: 'sheet_ops',
      records: [{ fld_name: 'A' }, { fld_name: 'B' }],
      concurrency: 1,
      signal: controller.signal,
    })

    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(1)

    controller.abort()

    await expect(importPromise).rejects.toMatchObject({ name: 'AbortError', message: 'Import cancelled' })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('localizes generated abort errors when isZh is requested', async () => {
    const controller = new AbortController()
    controller.abort()
    const client = new MultitableApiClient({ fetchFn: vi.fn() })

    await expect(bulkImportRecords({
      client,
      records: [{ fld_name: 'A' }],
      signal: controller.signal,
      isZh: true,
    })).rejects.toMatchObject({ name: 'AbortError', message: '导入已取消' })
  })
})
