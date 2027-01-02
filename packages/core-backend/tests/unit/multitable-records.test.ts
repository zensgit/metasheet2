import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createRecord,
  deleteRecord,
  getRecord,
  listRecords,
  MultitablePlmRowDeleteRefusedError,
  MultitableRecordNotFoundError,
  MultitableRecordValidationError,
  queryRecords,
  patchRecord,
  type MultitableRecordsQueryFn,
} from '../../src/multitable/records'
import {
  REQUEST_METADATA_SCOPE_MAX_AGE_MS,
  runWithMultitableRequestMetadataCache,
} from '../../src/multitable/request-metadata-cache'

const mode = vi.hoisted(() => ({ strict: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

type FakeSheet = {
  id: string
  base_id: string
  name: string
  description: string | null
}

type FakeField = {
  id: string
  sheet_id: string
  name: string
  type: string
  property: Record<string, unknown>
  order: number
}

type FakeRecord = {
  id: string
  sheet_id: string
  data: Record<string, unknown>
  version: number
}

type FakeLink = {
  field_id: string
  record_id: string
  foreign_record_id: string
}

type FakeRevision = {
  sheet_id: string
  record_id: string
  version: number
  action: string
  source: string
  snapshot: Record<string, unknown> | null
}

function createQuery(): {
  query: MultitableRecordsQueryFn
  sheets: FakeSheet[]
  fields: FakeField[]
  records: FakeRecord[]
  links: FakeLink[]
  revisions: FakeRevision[]
} {
  const sheets: FakeSheet[] = [
    {
      id: 'sheet_service_ticket',
      base_id: 'base_legacy',
      name: 'Service Tickets',
      description: null,
    },
    {
      id: 'sheet_customer',
      base_id: 'base_legacy',
      name: 'Customers',
      description: null,
    },
  ]
  const fields: FakeField[] = [
    {
      id: 'ticketNo',
      sheet_id: 'sheet_service_ticket',
      name: 'Ticket No',
      type: 'string',
      property: {},
      order: 0,
    },
    {
      id: 'title',
      sheet_id: 'sheet_service_ticket',
      name: 'Title',
      type: 'string',
      property: {},
      order: 1,
    },
    {
      id: 'priority',
      sheet_id: 'sheet_service_ticket',
      name: 'Priority',
      type: 'select',
      property: {
        options: [
          { value: 'low' },
          { value: 'normal' },
          { value: 'high' },
          { value: 'urgent' },
        ],
      },
      order: 2,
    },
    {
      id: 'refundAmount',
      sheet_id: 'sheet_service_ticket',
      name: 'Refund Amount',
      type: 'number',
      property: {},
      order: 3,
    },
    {
      id: 'scheduledAt',
      sheet_id: 'sheet_service_ticket',
      name: 'Scheduled At',
      type: 'date',
      property: {},
      order: 4,
    },
    {
      id: 'customerId',
      sheet_id: 'sheet_service_ticket',
      name: 'Customer',
      type: 'link',
      property: {
        foreignSheetId: 'sheet_customer',
        limitSingleRecord: true,
      },
      order: 5,
    },
  ]
  const records: FakeRecord[] = []
  const links: FakeLink[] = []
  const revisions: FakeRevision[] = []
  const autoNumberNextByField = new Map<string, number>()

  const query: MultitableRecordsQueryFn = async (sql, params = []) => {
    const normalized = sql.replace(/\s+/g, ' ').trim()

    if (normalized.includes('FROM meta_sheets') && normalized.includes('WHERE id = $1')) {
      const [sheetId] = params as [string]
      return { rows: sheets.filter((sheet) => sheet.id === sheetId) }
    }

    if (normalized.includes('SELECT pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 1 }
    }

    if (normalized.includes('FROM meta_fields') && normalized.includes('WHERE sheet_id = $1')) {
      const [sheetId] = params as [string]
      return { rows: fields.filter((field) => field.sheet_id === sheetId) }
    }

    if (normalized.startsWith('INSERT INTO meta_records')) {
      const [id, sheetId, dataJson] = params as [string, string, string]
      const record = {
        id,
        sheet_id: sheetId,
        data: JSON.parse(dataJson),
        version: 1,
      }
      records.push(record)
      return { rows: [{ version: 1 }], rowCount: 1 }
    }

    if (normalized.startsWith('INSERT INTO meta_field_auto_number_sequences')) {
      const [fieldId, , nextValueRaw, batchSizeRaw] = params as [string, string, number, number | undefined]
      const batchSize = typeof batchSizeRaw === 'number' ? batchSizeRaw : 1
      const initialNextValue = Number(nextValueRaw)
      const current = autoNumberNextByField.get(fieldId)
      if (current === undefined) {
        autoNumberNextByField.set(fieldId, initialNextValue)
        return { rows: [{ start_value: initialNextValue - batchSize }], rowCount: 1 }
      }
      autoNumberNextByField.set(fieldId, current + batchSize)
      return { rows: [{ start_value: current }], rowCount: 1 }
    }

    if (normalized.startsWith('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
      const [sheetId, ids] = params as [string, string[]]
      const idSet = new Set(ids)
      return {
        rows: records
          .filter((record) => record.sheet_id === sheetId && idSet.has(record.id))
          .map((record) => ({ id: record.id })),
      }
    }

    if (
      normalized.includes('FROM meta_records WHERE id = $1 AND sheet_id = $2') &&
      normalized.includes('SELECT id, sheet_id, version, data')
    ) {
      const [recordId, sheetId] = params as [string, string]
      return {
        rows: records.filter((record) => record.id === recordId && record.sheet_id === sheetId),
      }
    }

    if (
      normalized.includes('FROM meta_records') &&
      normalized.includes('WHERE id = $1 AND sheet_id = $2') &&
      (normalized.includes('SELECT version, data') || normalized.includes('SELECT data, version'))
    ) {
      const [recordId, sheetId] = params as [string, string]
      return {
        rows: records
          .filter((record) => record.id === recordId && record.sheet_id === sheetId)
          .map((record) => ({ version: record.version, data: record.data })),
      }
    }

    if (
      normalized.includes('FROM meta_records WHERE sheet_id = $1') &&
      normalized.includes('SELECT id, sheet_id, version, data')
    ) {
      let filtered = records.filter((record) => record.sheet_id === String(params[0]))

      const whereFilters = normalized.match(/data ->(?:>|) \$(\d+)(?: = \$(\d+)| IS NULL)/g) ?? []
      for (const clause of whereFilters) {
        const keyMatch = clause.match(/\$(\d+)/g) ?? []
        if (clause.includes('IS NULL')) {
          const fieldParamIndex = Number(keyMatch[0]?.slice(1))
          const fieldId = String(params[fieldParamIndex - 1])
          filtered = filtered.filter((record) => record.data[fieldId] == null)
          continue
        }
        const fieldParamIndex = Number(keyMatch[0]?.slice(1))
        const valueParamIndex = Number(keyMatch[1]?.slice(1))
        const fieldId = String(params[fieldParamIndex - 1])
        const value = String(params[valueParamIndex - 1])
        filtered = filtered.filter((record) => String(record.data[fieldId]) === value)
      }

      const searchMatch = normalized.match(/data::text ILIKE \$(\d+)/)
      if (searchMatch) {
        const searchIndex = Number(searchMatch[1])
        const pattern = String(params[searchIndex - 1]).replace(/%/g, '')
        filtered = filtered.filter((record) =>
          JSON.stringify(record.data).includes(pattern),
        )
      }

      const orderMatch = normalized.match(/ORDER BY data ->> \$(\d+) (ASC|DESC) NULLS LAST, id ASC/)
      if (orderMatch) {
        const fieldParamIndex = Number(orderMatch[1])
        const fieldId = String(params[fieldParamIndex - 1])
        const direction = orderMatch[2]
        filtered = [...filtered].sort((left, right) => {
          const leftValue = String(left.data[fieldId] ?? '')
          const rightValue = String(right.data[fieldId] ?? '')
          const comparison = leftValue.localeCompare(rightValue)
          return direction === 'DESC' ? -comparison : comparison
        })
      } else if (normalized.includes('ORDER BY id ASC')) {
        filtered = [...filtered].sort((left, right) => left.id.localeCompare(right.id))
      }

      const limitMatch = normalized.match(/LIMIT \$(\d+)/)
      const offsetMatch = normalized.match(/OFFSET \$(\d+)/)
      if (offsetMatch) {
        const offset = Number(params[Number(offsetMatch[1]) - 1])
        filtered = filtered.slice(offset)
      }
      if (limitMatch) {
        const limit = Number(params[Number(limitMatch[1]) - 1])
        filtered = filtered.slice(0, limit)
      }

      return {
        rows: filtered,
      }
    }

    if (normalized.startsWith('UPDATE meta_records')) {
      const [dataJson, recordId, sheetId, expectedVersion] = params as [string, string, string, number?]
      const existing = records.find((record) => record.id === recordId && record.sheet_id === sheetId)
      if (!existing) return { rows: [], rowCount: 0 }
      if (normalized.includes('AND version = $4') && existing.version !== expectedVersion) {
        return { rows: [], rowCount: 0 }
      }
      existing.data = JSON.parse(dataJson)
      existing.version += 1
      return {
        rows: [{ version: existing.version }],
        rowCount: 1,
      }
    }

    if (normalized.startsWith('SELECT foreign_record_id FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
      const [fieldId, recordId] = params as [string, string]
      return {
        rows: links
          .filter((link) => link.field_id === fieldId && link.record_id === recordId)
          .map((link) => ({ foreign_record_id: link.foreign_record_id })),
      }
    }

    if (normalized.startsWith('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2 AND foreign_record_id = ANY($3::text[])')) {
      const [fieldId, recordId, foreignIds] = params as [string, string, string[]]
      const foreignSet = new Set(foreignIds)
      for (let index = links.length - 1; index >= 0; index -= 1) {
        const link = links[index]
        if (
          link.field_id === fieldId &&
          link.record_id === recordId &&
          foreignSet.has(link.foreign_record_id)
        ) {
          links.splice(index, 1)
        }
      }
      return { rows: [], rowCount: 1 }
    }

    if (normalized.startsWith('INSERT INTO meta_links')) {
      const [, fieldId, recordId, foreignRecordId] = params as [string, string, string, string]
      if (!links.find((link) =>
        link.field_id === fieldId &&
        link.record_id === recordId &&
        link.foreign_record_id === foreignRecordId
      )) {
        links.push({
          field_id: fieldId,
          record_id: recordId,
          foreign_record_id: foreignRecordId,
        })
      }
      return { rows: [], rowCount: 1 }
    }

    if (normalized.startsWith('DELETE FROM meta_links WHERE field_id = $1 AND record_id = $2')) {
      const [fieldId, recordId] = params as [string, string]
      for (let index = links.length - 1; index >= 0; index -= 1) {
        const link = links[index]
        if (link.field_id === fieldId && link.record_id === recordId) {
          links.splice(index, 1)
        }
      }
      return { rows: [], rowCount: 1 }
    }

    if (normalized.startsWith('DELETE FROM meta_links WHERE record_id = $1 OR foreign_record_id = $1')) {
      const [recordId] = params as [string]
      for (let index = links.length - 1; index >= 0; index -= 1) {
        const link = links[index]
        if (link.record_id === recordId || link.foreign_record_id === recordId) {
          links.splice(index, 1)
        }
      }
      return { rows: [], rowCount: 1 }
    }

    if (normalized.startsWith('INSERT INTO meta_record_revisions')) {
      const [, sheetId, recordId, version, action, source, , , , snapshotJson] = params as [
        string,
        string,
        string,
        number,
        string,
        string,
        string | null,
        string[],
        string,
        string | null,
        string | null,
      ]
      revisions.push({
        sheet_id: sheetId,
        record_id: recordId,
        version,
        action,
        source,
        snapshot: snapshotJson ? JSON.parse(snapshotJson) : null,
      })
      return { rows: [], rowCount: 1 }
    }

    if (normalized.startsWith('DELETE FROM meta_records')) {
      const [recordId, sheetId] = params as [string, string]
      const index = records.findIndex((record) => record.id === recordId && record.sheet_id === sheetId)
      if (index === -1) {
        return { rows: [], rowCount: 0 }
      }
      const [deleted] = records.splice(index, 1)
      return {
        rows: [{ version: deleted.version }],
        rowCount: 1,
      }
    }

    return { rows: [] }
  }

  return { query, sheets, fields, records, links, revisions }
}

describe('multitable records helper', () => {
  it('creates a record for supported service ticket fields', async () => {
    const { query, records } = createQuery()

    const created = await createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
        refundAmount: '88.5',
      },
    })

    expect(created.id).toMatch(/^rec_/)
    expect(created.version).toBe(1)
    expect(created.data).toEqual({
      ticketNo: 'TK-1001',
      title: 'Broken compressor',
      priority: 'urgent',
      refundAmount: 88.5,
    })
    expect(records).toHaveLength(1)
  })

  it('allocates autoNumber values through the helper create path', async () => {
    const { query, fields } = createQuery()
    fields.push({
      id: 'autoNo',
      sheet_id: 'sheet_service_ticket',
      name: 'Auto No',
      type: 'autoNumber',
      property: { startAt: 100, prefix: 'TK-', digits: 4 },
      order: 6,
    })

    const first = await createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: { title: 'Broken compressor' },
    })
    const second = await createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: { title: 'Worn bearing' },
    })

    expect(first.data.autoNo).toBe(100)
    expect(second.data.autoNo).toBe(101)
  })

  it('rejects client supplied autoNumber values through the helper create path', async () => {
    const { query, fields } = createQuery()
    fields.push({
      id: 'autoNo',
      sheet_id: 'sheet_service_ticket',
      name: 'Auto No',
      type: 'autoNumber',
      property: {},
      order: 6,
    })

    await expect(createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: { autoNo: 999 },
    })).rejects.toBeInstanceOf(MultitableRecordValidationError)
  })

  it('throws when the sheet is missing', async () => {
    const { query } = createQuery()

    await expect(createRecord({
      query,
      sheetId: 'sheet_missing',
      data: {},
    })).rejects.toBeInstanceOf(MultitableRecordNotFoundError)
  })

  it('throws when an unknown field is provided', async () => {
    const { query } = createQuery()

    await expect(createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: {
        unknownField: 'nope',
      },
    })).rejects.toBeInstanceOf(MultitableRecordValidationError)
  })

  it('throws when a select value is invalid', async () => {
    const { query } = createQuery()

    await expect(createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'broken',
      },
    })).rejects.toBeInstanceOf(MultitableRecordValidationError)
  })

  it('creates link field values and syncs meta_links', async () => {
    const { query, records, links } = createQuery()
    records.push({
      id: 'cust_1',
      sheet_id: 'sheet_customer',
      data: { name: 'Acme' },
      version: 1,
    })

    const created = await createRecord({
      query,
      sheetId: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        customerId: 'cust_1',
      },
    })

    expect(created.data.customerId).toEqual(['cust_1'])
    expect(links).toEqual([
      {
        field_id: 'customerId',
        record_id: created.id,
        foreign_record_id: 'cust_1',
      },
    ])
  })

  it('loads an existing record by sheet and id', async () => {
    const { query, records } = createQuery()
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
      },
      version: 2,
    })

    await expect(getRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
    })).resolves.toEqual({
      id: 'rec_existing',
      sheetId: 'sheet_service_ticket',
      version: 2,
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
      },
      locked: false,
      lockedBy: null,
      lockedAt: null,
    })
  })

  it('patches a supported field and increments version', async () => {
    const { query, records } = createQuery()
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
      },
      version: 2,
    })

    await expect(patchRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
      changes: {
        refundAmount: '88.5',
      },
    })).resolves.toEqual({
      id: 'rec_existing',
      sheetId: 'sheet_service_ticket',
      version: 3,
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
        refundAmount: 88.5,
      },
      locked: false,
      lockedBy: null,
      lockedAt: null,
    })
  })

  // 备料 option B (human-write-lock.ts): a column carrying `property.humanWriteLock = 'plm_system'` is
  // read-only for PEOPLE only. This helper IS the plugin records SDK (the PLM apply's write path), and it must
  // keep writing such a column. If either case goes red, someone folded the lock into `isFieldAlwaysReadOnly`
  // (or otherwise onto the plugin path) and the PLM pull can no longer refresh its own columns.
  it('B tripwire: the plugin records path still PATCHES a human-write-locked column', async () => {
    const { query, records, fields } = createQuery()
    const ticketNo = fields.find((field) => field.id === 'ticketNo')!
    ticketNo.property = { humanWriteLock: 'plm_system' }
    records.push({ id: 'rec_locked', sheet_id: 'sheet_service_ticket', data: { ticketNo: 'TK-1', title: 't' }, version: 1 })

    const patched = await patchRecord({ query, sheetId: 'sheet_service_ticket', recordId: 'rec_locked', changes: { ticketNo: 'TK-2' } })
    expect(patched.data.ticketNo).toBe('TK-2')
    expect(patched.version).toBe(2)
  })

  it('B tripwire: the plugin records path still CREATES a row carrying a human-write-locked column', async () => {
    const { query, fields } = createQuery()
    const ticketNo = fields.find((field) => field.id === 'ticketNo')!
    ticketNo.property = { humanWriteLock: 'plm_system' }

    const created = await createRecord({ query, sheetId: 'sheet_service_ticket', data: { ticketNo: 'TK-9', title: 'x' } })
    expect(created.data.ticketNo).toBe('TK-9')
  })

  it('B control: the same column with a legacy readOnly flag is refused on the plugin path (the lock is NOT that flag)', async () => {
    const { query, records, fields } = createQuery()
    const ticketNo = fields.find((field) => field.id === 'ticketNo')!
    ticketNo.property = { readOnly: true }
    records.push({ id: 'rec_ro', sheet_id: 'sheet_service_ticket', data: { ticketNo: 'TK-1' }, version: 1 })

    await expect(patchRecord({ query, sheetId: 'sheet_service_ticket', recordId: 'rec_ro', changes: { ticketNo: 'TK-2' } }))
      .rejects.toBeInstanceOf(MultitableRecordValidationError)
  })

  it('patches when the optional expected version matches', async () => {
    const { query, records } = createQuery()
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: { ticketNo: 'TK-1001', title: 'Before', priority: 'normal' },
      version: 2,
    })

    await expect(patchRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
      expectedVersion: 2,
      changes: { title: 'After' },
    })).resolves.toMatchObject({
      version: 3,
      data: { title: 'After' },
    })
  })

  it('fails closed on a stale expected version without data, version, or revision mutation', async () => {
    const { query, records, revisions } = createQuery()
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: { ticketNo: 'TK-1001', title: 'Canonical', priority: 'normal' },
      version: 3,
    })

    await expect(patchRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
      expectedVersion: 2,
      changes: { title: 'Stale writer' },
    })).rejects.toMatchObject({
      code: 'VERSION_CONFLICT',
      message: 'Record version conflict',
    })
    expect(records[0]).toMatchObject({ version: 3, data: { title: 'Canonical' } })
    expect(revisions).toEqual([])
  })

  it.each([0, -1, 1.5, Number.NaN])(
    'rejects invalid expectedVersion %s before touching the record',
    async (expectedVersion) => {
      const { query, records, revisions } = createQuery()
      records.push({
        id: 'rec_existing',
        sheet_id: 'sheet_service_ticket',
        data: { ticketNo: 'TK-1001', title: 'Canonical', priority: 'normal' },
        version: 1,
      })

      await expect(patchRecord({
        query,
        sheetId: 'sheet_service_ticket',
        recordId: 'rec_existing',
        expectedVersion,
        changes: { title: 'Invalid writer' },
      })).rejects.toBeInstanceOf(MultitableRecordValidationError)
      expect(records[0]).toMatchObject({ version: 1, data: { title: 'Canonical' } })
      expect(revisions).toEqual([])
    },
  )

  it('allows clearing a date field with null during patch', async () => {
    const { query, records } = createQuery()
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
        scheduledAt: '2026-04-09T11:00:00Z',
      },
      version: 2,
    })

    await expect(patchRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
      changes: {
        scheduledAt: null,
      },
    })).resolves.toEqual({
      id: 'rec_existing',
      sheetId: 'sheet_service_ticket',
      version: 3,
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
        scheduledAt: null,
      },
      locked: false,
      lockedBy: null,
      lockedAt: null,
    })
  })

  it('patches link field values and replaces meta_links', async () => {
    const { query, records, links } = createQuery()
    records.push({
      id: 'cust_1',
      sheet_id: 'sheet_customer',
      data: { name: 'Acme' },
      version: 1,
    })
    records.push({
      id: 'cust_2',
      sheet_id: 'sheet_customer',
      data: { name: 'Beta' },
      version: 1,
    })
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        customerId: ['cust_1'],
      },
      version: 2,
    })
    links.push({
      field_id: 'customerId',
      record_id: 'rec_existing',
      foreign_record_id: 'cust_1',
    })

    const patched = await patchRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
      changes: {
        customerId: 'cust_2',
      },
    })

    expect(patched.data.customerId).toEqual(['cust_2'])
    expect(links).toEqual([
      {
        field_id: 'customerId',
        record_id: 'rec_existing',
        foreign_record_id: 'cust_2',
      },
    ])
  })

  it('lists records in id order when no query filters are supplied', async () => {
    const { query, records } = createQuery()
    records.push({
      id: 'rec_b',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1002',
        title: 'B compressor',
        priority: 'normal',
      },
      version: 1,
    })
    records.push({
      id: 'rec_a',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'A compressor',
        priority: 'urgent',
      },
      version: 2,
    })

    await expect(listRecords({
      query,
      sheetId: 'sheet_service_ticket',
    })).resolves.toEqual([
      {
        id: 'rec_a',
        sheetId: 'sheet_service_ticket',
        version: 2,
        data: {
          ticketNo: 'TK-1001',
          title: 'A compressor',
          priority: 'urgent',
        },
        locked: false,
        lockedBy: null,
        lockedAt: null,
      },
      {
        id: 'rec_b',
        sheetId: 'sheet_service_ticket',
        version: 1,
        data: {
          ticketNo: 'TK-1002',
          title: 'B compressor',
          priority: 'normal',
        },
        locked: false,
        lockedBy: null,
        lockedAt: null,
      },
    ])
  })

  it('queries records with filters, search, and pagination', async () => {
    const { query, records } = createQuery()
    records.push(
      {
        id: 'rec_a',
        sheet_id: 'sheet_service_ticket',
        data: {
          ticketNo: 'TK-1001',
          title: 'Broken compressor',
          priority: 'urgent',
        },
        version: 1,
      },
      {
        id: 'rec_b',
        sheet_id: 'sheet_service_ticket',
        data: {
          ticketNo: 'TK-1002',
          title: 'Broken valve',
          priority: 'urgent',
        },
        version: 1,
      },
      {
        id: 'rec_c',
        sheet_id: 'sheet_service_ticket',
        data: {
          ticketNo: 'TK-1003',
          title: 'Routine maintenance',
          priority: 'normal',
        },
        version: 1,
      },
    )

    await expect(queryRecords({
      query,
      sheetId: 'sheet_service_ticket',
      filters: {
        priority: 'urgent',
      },
      search: 'compressor',
      orderBy: {
        fieldId: 'ticketNo',
        direction: 'desc',
      },
      limit: 1,
      offset: 0,
    })).resolves.toEqual([
      {
        id: 'rec_a',
        sheetId: 'sheet_service_ticket',
        version: 1,
        data: {
          ticketNo: 'TK-1001',
          title: 'Broken compressor',
          priority: 'urgent',
        },
        locked: false,
        lockedBy: null,
        lockedAt: null,
      },
    ])
  })

  it.each([true, false])('reads the delete snapshot without an extra record lock (strict=%s)', async strict => {
    const mode = await import('../../src/org/multi-org-mode')
    const mock = vi.spyOn(mode, 'isMultiOrgStrict').mockReturnValue(strict)
    const { query, records } = createQuery()
    records.push({ id: 'rec_existing', sheet_id: 'sheet_service_ticket', data: {}, version: 1 })
    const traced = vi.fn(query)
    try {
      await deleteRecord({ query: traced, sheetId: 'sheet_service_ticket', recordId: 'rec_existing' })
      const sql = traced.mock.calls.map(([statement]) => statement)
      const snapshot = sql.findIndex(statement => statement.startsWith('SELECT data, version FROM meta_records'))
      expect(snapshot).toBeGreaterThanOrEqual(0)
      expect(sql[snapshot]).not.toContain('FOR UPDATE')
      expect(sql.findIndex(statement => statement.startsWith('DELETE FROM meta_links'))).toBeGreaterThan(snapshot)
    } finally {
      mock.mockRestore()
    }
  })

  it('deletes an existing record', async () => {
    const { query, records, links, revisions } = createQuery()
    records.push({
      id: 'rec_existing',
      sheet_id: 'sheet_service_ticket',
      data: {
        ticketNo: 'TK-1001',
        title: 'Broken compressor',
        priority: 'urgent',
      },
      version: 2,
    })
    links.push({
      field_id: 'customerId',
      record_id: 'rec_existing',
      foreign_record_id: 'cust_1',
    })

    await expect(deleteRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_existing',
    })).resolves.toEqual({
      id: 'rec_existing',
      sheetId: 'sheet_service_ticket',
      version: 2,
    })
    expect(records).toHaveLength(0)
    expect(links).toHaveLength(0)
    expect(revisions).toEqual([
      expect.objectContaining({
        sheet_id: 'sheet_service_ticket',
        record_id: 'rec_existing',
        version: 2,
        action: 'delete',
        source: 'plugin',
        snapshot: {
          ticketNo: 'TK-1001',
          title: 'Broken compressor',
          priority: 'urgent',
        },
      }),
    ])
  })

  it('throws when deleting a missing record', async () => {
    const { query } = createQuery()

    await expect(deleteRecord({
      query,
      sheetId: 'sheet_service_ticket',
      recordId: 'rec_missing',
    })).rejects.toBeInstanceOf(MultitableRecordNotFoundError)
  })

  // R-66 ① (owner 2026-10-28「管理员也不能删 PLM 行」): the plugin-SDK / host delete refuses a PLM row of a
  // stock-preparation template sheet (exact `stockPreparation` stanza ∧ registry row ∧ a non-empty `key: true`
  // column). Every SDK entry (plugin-scoped wrapper, unscoped host SDK, the overview port) lands here.
  describe('R-66: PLM rows of a stock-preparation template sheet', () => {
    function plmSetup(namespace: 'stockPreparation' | 'stockPreparationProjectOverview', key: unknown) {
      const fake = createQuery()
      fake.sheets.push({ id: 'sheet_plm', base_id: 'base_legacy', name: 'PLM', description: null })
      fake.fields.push({
        id: 'fld_key', sheet_id: 'sheet_plm', name: 'Key', type: 'string', order: 0,
        property: { [namespace]: { ownership: 'plm_system', preserveOnRefresh: false, required: true, key: true } },
      })
      fake.records.push({ id: 'rec_plm', sheet_id: 'sheet_plm', data: { fld_key: key }, version: 3 })
      const sql: string[] = []
      const query: MultitableRecordsQueryFn = async (text, params = []) => {
        const normalized = text.replace(/\s+/g, ' ').trim()
        sql.push(normalized)
        if (normalized.includes('FROM plugin_multitable_object_registry')) return { rows: [{ '?column?': 1 }] }
        if (normalized === 'SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2') {
          const [recordId, sheetId] = params as [string, string]
          return { rows: fake.records.filter((r) => r.id === recordId && r.sheet_id === sheetId).map((r) => ({ data: r.data })) }
        }
        return fake.query(text, params)
      }
      return { ...fake, query, sql }
    }

    it('a keyed row: refused with the typed 409 error, nothing deleted, no revision', async () => {
      const { query, records, revisions } = plmSetup('stockPreparation', 'K-1')
      const err = await deleteRecord({ query, sheetId: 'sheet_plm', recordId: 'rec_plm' }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(MultitablePlmRowDeleteRefusedError)
      expect((err as { code?: string }).code).toBe('RECORD_DELETE_REFUSED_PLM_ROW')
      expect((err as { status?: number }).status).toBe(409)
      expect(records.some((r) => r.id === 'rec_plm')).toBe(true)
      expect(revisions).toEqual([])
    })

    it('a keyless row on the same sheet is deleted', async () => {
      const { query, records } = plmSetup('stockPreparation', '')
      await expect(deleteRecord({ query, sheetId: 'sheet_plm', recordId: 'rec_plm' })).resolves.toMatchObject({ id: 'rec_plm' })
      expect(records.some((r) => r.id === 'rec_plm')).toBe(false)
    })

    it('an overview-shaped sheet (its own namespace only) is deleted, with no registry / data read', async () => {
      const { query, records, sql } = plmSetup('stockPreparationProjectOverview', 'K-1')
      await expect(deleteRecord({ query, sheetId: 'sheet_plm', recordId: 'rec_plm' })).resolves.toMatchObject({ id: 'rec_plm' })
      expect(records.some((r) => r.id === 'rec_plm')).toBe(false)
      expect(sql.some((s) => s.includes('plugin_multitable_object_registry'))).toBe(false)
      expect(sql.includes('SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2')).toBe(false)
    })
  })
})

// W8-4 (L1): the measured cost driver on 222 was CONSTANT metadata re-read, once per written row
// (2x `meta_fields`, 2x `plugin_multitable_object_registry`, 3x `meta_sheets` per created row at
// 47.07ms of server wall-clock per row). These tests pin the SHAPE of the fix, not a timing: the
// number of metadata statements must stop scaling with the number of rows inside one scope, and
// must NOT be shared between two scopes.
describe('multitable records request-scoped metadata memo', () => {
  const FLAG = 'MULTITABLE_ENABLE_REQUEST_METADATA_CACHE'

  function countingQuery(inner: MultitableRecordsQueryFn) {
    const calls = { sheets: 0, fields: 0 }
    const query: MultitableRecordsQueryFn = async (sql, params) => {
      const normalized = sql.replace(/\s+/g, ' ')
      if (normalized.includes('FROM meta_sheets')) calls.sheets += 1
      if (normalized.includes('FROM meta_fields')) calls.fields += 1
      return inner(sql, params)
    }
    return { calls, query }
  }

  async function writeRows(query: MultitableRecordsQueryFn, count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      // The exact per-row pair the apply writer runs: an existence probe, then the insert. Each
      // half runs its own `loadSheetAndFields` today, which is why the untouched baseline is 2N.
      await queryRecords({
        query,
        sheetId: 'sheet_service_ticket',
        filters: { ticketNo: `TK-${index}` },
        limit: 2,
      })
      await createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: `TK-${index}`, title: `Ticket ${index}` },
      })
    }
  }

  // Save/restore rather than delete: a CI runner that sets this flag globally would otherwise have
  // it wiped by the first test here, and every later case in this file would silently run under a
  // different premise than the machine it was configured for.
  const flagBefore = process.env[FLAG]
  afterEach(() => {
    if (flagBefore === undefined) delete process.env[FLAG]
    else process.env[FLAG] = flagBefore
    vi.restoreAllMocks()
  })

  it('loads sheet and field metadata once per scope regardless of row count', async () => {
    process.env[FLAG] = 'true'
    const { query: inner, records } = createQuery()
    const { calls, query } = countingQuery(inner)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(query, 8)
    })

    expect(records).toHaveLength(8)
    // O(1), not O(N): one `meta_sheets` read and one `meta_fields` read for all 8 rows.
    expect(calls).toEqual({ sheets: 1, fields: 1 })
  })

  it('keeps the untouched per-row statements when no scope is open', async () => {
    process.env[FLAG] = 'true'
    const { query: inner, records } = createQuery()
    const { calls, query } = countingQuery(inner)

    await writeRows(query, 8)

    expect(records).toHaveLength(8)
    // 2 per row (query segment + write segment) x 8 rows, exactly as before this change.
    expect(calls).toEqual({ sheets: 16, fields: 16 })
  })

  it('keeps the untouched per-row statements when the flag is off, even inside a scope', async () => {
    delete process.env[FLAG]
    const { query: inner, records } = createQuery()
    const { calls, query } = countingQuery(inner)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(query, 8)
    })

    expect(records).toHaveLength(8)
    expect(calls).toEqual({ sheets: 16, fields: 16 })
  })

  it('never reuses one scope’s metadata in another scope', async () => {
    process.env[FLAG] = 'true'
    const { query: inner } = createQuery()
    const { calls, query } = countingQuery(inner)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(query, 3)
    })
    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(query, 3)
    })

    // Two scopes = two independent loads. A process-level cache would report 1/1 here; that is
    // exactly the shape this test exists to forbid, because a later request must see a field
    // added between the two.
    expect(calls).toEqual({ sheets: 2, fields: 2 })
  })

  it('sees a mid-scope field addition on the NEXT scope, not inside the current one', async () => {
    process.env[FLAG] = 'true'
    const { query, fields, records } = createQuery()

    await runWithMultitableRequestMetadataCache(async () => {
      await createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: 'TK-A', title: 'first' },
      })
      fields.push({
        id: 'addedMidScope',
        sheet_id: 'sheet_service_ticket',
        name: 'Added Mid Scope',
        type: 'string',
        property: {},
        order: 99,
      })
      // Documented, accepted trade-off: within ONE scope the snapshot the first row read is what
      // the rest of the rows see, so a field that appeared mid-scope is not yet writable here.
      await expect(createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: 'TK-B', addedMidScope: 'x' },
      })).rejects.toBeInstanceOf(MultitableRecordValidationError)
    })

    await runWithMultitableRequestMetadataCache(async () => {
      await createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: 'TK-C', addedMidScope: 'x' },
      })
    })

    expect(records.map((record) => record.data.ticketNo)).toEqual(['TK-A', 'TK-C'])
  })

  // The whole tenant/cross-request safety argument for this module is "two concurrent requests get
  // two different stores — AsyncLocalStorage guarantees it". Every test above runs one scope to
  // completion before opening the next, and a SERIAL test cannot tell AsyncLocalStorage apart from
  // a module-level `let store` with save/restore — which would leak one request's schema snapshot
  // into a concurrent one. This test interleaves two scopes and resumes scope A while scope B is
  // still open, which is exactly where that mutation diverges: A must still see ITS OWN snapshot.
  it('keeps two INTERLEAVED scopes isolated: A never reads B’s snapshot', async () => {
    process.env[FLAG] = 'true'
    const { query: inner, fields, records } = createQuery()
    const { calls, query } = countingQuery(inner)

    const gate = () => {
      let open = (): void => {}
      const passed = new Promise<void>((resolve) => { open = resolve })
      return { passed, open }
    }
    const aLoaded = gate()
    const bLoaded = gate()
    const aChecked = gate()

    const scopeA = runWithMultitableRequestMetadataCache(async () => {
      // Snapshot taken here: the field list WITHOUT `addedByOtherScope`.
      await createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: 'TK-A', title: 'from scope A' },
      })
      aLoaded.open()
      await bLoaded.passed
      // Resumed while scope B is still inside its own scope. With a shared store this row would be
      // validated against B's newer snapshot and SUCCEED; with per-call storage it is rejected.
      await expect(createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: 'TK-A2', addedByOtherScope: 'x' },
      })).rejects.toBeInstanceOf(MultitableRecordValidationError)
      aChecked.open()
    })

    const scopeB = runWithMultitableRequestMetadataCache(async () => {
      await aLoaded.passed
      fields.push({
        id: 'addedByOtherScope',
        sheet_id: 'sheet_service_ticket',
        name: 'Added By Other Scope',
        type: 'string',
        property: {},
        order: 98,
      })
      // B loads its OWN snapshot, which does contain the new field.
      await createRecord({
        query,
        sheetId: 'sheet_service_ticket',
        data: { ticketNo: 'TK-B', addedByOtherScope: 'x' },
      })
      bLoaded.open()
      // Stay inside the scope until A has resumed and been checked, so that a shared store would
      // still be pointing at B when A reads it.
      await aChecked.passed
    })

    await Promise.all([scopeA, scopeB])

    // Each scope loaded the metadata exactly once for itself: two scopes, two loads. Not one.
    expect(calls).toEqual({ sheets: 2, fields: 2 })
    expect(records.map((record) => record.data.ticketNo)).toEqual(['TK-A', 'TK-B'])
  })

  // The scope's LENGTH belongs to whoever opened it (`records.withMetadataCache` is on the generic
  // plugin API), so "at most one chunk" is a convention. The deadline is the enforcement: past it
  // the memo stops serving and the caller silently gets the pre-change statements back.
  it('stops serving once the scope is older than the max age, and reloads instead', async () => {
    process.env[FLAG] = 'true'
    const { query: inner, records } = createQuery()
    const { calls, query } = countingQuery(inner)

    let clock = 1_757_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(query, 2)
      expect(calls).toEqual({ sheets: 1, fields: 1 })

      clock += REQUEST_METADATA_SCOPE_MAX_AGE_MS + 1
      // Same scope, same caller, no error — just no memo any more.
      await writeRows(query, 2)
    })

    expect(records).toHaveLength(4)
    // 1 memoized load, then 2 rows x (query segment + write segment) unmemoized.
    expect(calls).toEqual({ sheets: 5, fields: 5 })
  })
})

describe('null characters in plugin-SDK record values', () => {
  const NUL = String.fromCharCode(0)
  const LITERAL = `a${String.fromCharCode(92)}u0000b`
  const sheetId = 'sheet_service_ticket'

  function setup(answer: (sql: string) => unknown[] | undefined = () => undefined) {
    const { query: inner, records } = createQuery()
    records.push({ id: 'rec_1', sheet_id: sheetId, data: { title: 'before' }, version: 1 })
    const calls: { sql: string; params: unknown[] }[] = []
    const query: MultitableRecordsQueryFn = async (sql, params = []) => {
      const statement = sql.replace(/\s+/g, ' ').trim()
      calls.push({ sql: statement, params })
      const rows = answer(statement)
      if (rows) return { rows }
      return inner(sql, params)
    }
    const run = {
      create: (data: Record<string, unknown>) => createRecord({ query, sheetId, data }),
      patch: (changes: Record<string, unknown>) => patchRecord({ query, sheetId, recordId: 'rec_1', changes }),
    }
    return { calls, records, run }
  }

  it.each([
    ['create', 'text', 'title', `a${NUL}b`],
    ['patch', 'text', 'title', `a${NUL}b`],
    ['create', 'date', 'scheduledAt', `2026-01-01${NUL}`],
    ['create', 'link array', 'customerId', ['rec_ok', `rec_${NUL}`]],
    ['patch', 'JSON-encoded link list', 'customerId', JSON.stringify([`rec_${NUL}`])],
    ['create', 'JSON-encoded single link id', 'customerId', JSON.stringify(`rec_${NUL}`)],
  ] as const)('%s rejects a NUL in a %s value before any statement carries it', async (entry, _label, fieldId, value) => {
    const { calls, records, run } = setup()

    const error = await run[entry]({ [fieldId]: value }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(MultitableRecordValidationError)
    expect((error as Error).message).toBe(`Value contains a null character: ${fieldId}`)
    expect(calls.filter(({ sql }) => /^(INSERT INTO|UPDATE) meta_records\b/.test(sql))).toEqual([])
    // Real NULs show up as the escaped form once the parameters are serialized.
    expect(calls.filter(({ params }) => JSON.stringify(params).includes('u0000'))).toEqual([])
    // The link target lookup must not run either.
    expect(calls.filter(({ sql }) => sql.includes('id = ANY($2::text[])'))).toEqual([])
    expect(records).toEqual([{ id: 'rec_1', sheet_id: sheetId, data: { title: 'before' }, version: 1 }])
  })

  it.each([
    ['create', 'link array', ['rec_ok', `rec_${NUL}`]],
    ['patch', 'link array', ['rec_ok', `rec_${NUL}`]],
    ['create', 'JSON-encoded single link id', JSON.stringify(`rec_${NUL}`)],
    ['patch', 'JSON-encoded link list', JSON.stringify([`rec_${NUL}`])],
  ] as const)('%s rejects a NUL in a %s the same way in strict mode with the writer fence on', async (entry, _label, value) => {
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    mode.strict = true
    try {
      // The two reads before the locks: the kind of the field, and the organization of the sheet.
      const { calls, records, run } = setup((sql) => {
        if (/^SELECT id, type, property FROM meta_fields\b/.test(sql)) {
          return [{ id: 'customerId', type: 'link', property: { foreignSheetId: 'sheet_customer' } }]
        }
        return /^SELECT b\.org_id FROM meta_sheets\b/.test(sql) ? [{ org_id: 'org_a' }] : undefined
      })

      const error = await run[entry]({ customerId: value }).catch((err: unknown) => err)

      expect(error).toBeInstanceOf(MultitableRecordValidationError)
      expect((error as Error).message).toBe('Value contains a null character: customerId')
      expect(calls.some(({ sql }) => /^SELECT id, type, property FROM meta_fields\b/.test(sql))).toBe(true)
      expect(calls.filter(({ params }) => JSON.stringify(params).includes('u0000'))).toEqual([])
      expect(records).toEqual([{ id: 'rec_1', sheet_id: sheetId, data: { title: 'before' }, version: 1 }])
    } finally {
      mode.strict = false
      vi.unstubAllEnvs()
    }
  })

  it('stores the literal text of the escape sequence unchanged', async () => {
    const { records, run } = setup()
    const created = await run.create({ title: LITERAL })
    expect(records.find((record) => record.id === created.id)?.data.title).toBe(LITERAL)
  })

  it('still clears a cell with null', async () => {
    const { records, run } = setup()
    await run.patch({ title: null })
    expect(records[0]).toMatchObject({ data: { title: null }, version: 2 })
  })

  it('does not add the date rule of the REST entry points', async () => {
    const { run } = setup()
    await expect(run.create({ scheduledAt: '2026-02-31' })).resolves.toMatchObject({
      data: { scheduledAt: '2026-02-31' },
    })
  })

  it('keeps the existing error for a select value', async () => {
    const { run } = setup()
    const error = await run.create({ priority: `low${NUL}` }).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(MultitableRecordValidationError)
    expect((error as Error).message).not.toContain('null character')
  })
})
