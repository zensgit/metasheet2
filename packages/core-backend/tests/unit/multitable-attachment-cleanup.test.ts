import { afterEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import {
  cleanupOrphanMultitableAttachments,
  sweepMultitableAttachmentBlobPurge,
} from '../../src/multitable/attachment-orphan-retention'

afterEach(() => {
  vi.unstubAllEnvs()
})

type Draft = { id: string; sheet_id: string; field_id: string | null; storage_file_id: string; storage_path: string }

function draft(n: number, overrides: Partial<Draft> = {}): Draft {
  return {
    id: `att-${n}`,
    sheet_id: 'sheet-a',
    field_id: 'fld-files',
    storage_file_id: `file-${n}`,
    storage_path: `sheet-a/unassigned/file-${n}.bin`,
    ...overrides,
  }
}

/**
 * The statements of the draft sweep with neither flag set, answered from `drafts`: the tombstones of earlier runs
 * still to purge (`pendingPurge`), the candidates, the row locks of one sheet, the records that list a draft
 * (`listedBy`), the text cells of the sheet, the cells of its deleted rows (`inRecycleBin`: the ids such a row
 * lists), the bind, the tombstone and its purge claim, and the stamp after the stored file is removed.
 */
function sweepDatabase(drafts: Draft[], listedBy: Record<string, string[]> = {}, inRecycleBin: string[] = [], pendingPurge: Draft[] = []) {
  const events: string[] = []
  const queryFn = vi.fn(async (text: string, params: unknown[] = []) => {
    if (text.includes('blob_purge_claimed_at IS NOT NULL') && text.includes('LIMIT $1')) return { rows: pendingPurge }
    if (text.includes('LIMIT $2')) return { rows: drafts }
    if (text.includes('FOR UPDATE')) {
      events.push(`lock:${String(params[0])}`)
      return { rows: drafts.filter((row) => row.sheet_id === params[0] && (params[1] as string[]).includes(row.id)) }
    }
    if (text.startsWith('SELECT r.id FROM meta_records r')) {
      const [[attachmentId]] = Object.values(JSON.parse(String(params[2])) as Record<string, string[]>)
      events.push(`look:${attachmentId}`)
      return { rows: (listedBy[attachmentId] ?? []).map((id) => ({ id })) }
    }
    if (text.includes("jsonb_typeof(r.data -> f.id) = 'string'")) {
      events.push(`text:${String(params[0])}`)
      return { rows: [] }
    }
    if (text.includes('FROM meta_records_trash t')) {
      events.push(`bin:${String(params[0])}`)
      const asked = params[2] as string[]
      const listed = inRecycleBin.filter((id) => asked.includes(id))
      return { rows: listed.length > 0 ? [{ field_id: 'fld-files', cell: listed }] : [] }
    }
    if (text.includes('SET record_id =')) {
      events.push(`bind:${String(params[0])}`)
      return { rows: [], rowCount: 1 }
    }
    if (text.includes('SET deleted_at = now()')) {
      events.push(`tombstone:${String(params[0])}`)
      return { rows: drafts.filter((row) => row.id === params[0]) }
    }
    if (text.includes('SET blob_purge_claimed_at=')) {
      events.push(`claim:${String(params[0])}`)
      return { rows: [{ id: params[0] }] }
    }
    if (text.includes('SET blob_purged_at=clock_timestamp()')) {
      events.push(`purged:${String(params[0])}`)
      return { rows: [{ id: params[0] }] }
    }
    if (text.includes('SET updated_at = now()')) {
      events.push(`put-off:${[params[0]].flat().join(',')}`)
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`unexpected query: ${text}`)
  })
  return { queryFn, events }
}

const candidatesCall = (queryFn: { mock: { calls: unknown[][] } }) =>
  queryFn.mock.calls.find(([text]) => String(text).includes('LIMIT $2'))

describe('cleanupOrphanMultitableAttachments', () => {
  it('tombstones orphan attachments, then removes their stored files and stamps the rows', async () => {
    const { queryFn, events } = sweepDatabase([draft(1), draft(2)])
    const storage = {
      delete: vi.fn().mockResolvedValue(undefined),
    }

    const result = await cleanupOrphanMultitableAttachments({
      retentionHours: 24,
      batchSize: 10,
      queryFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })

    expect(result).toEqual({ inspected: 2, deleted: 2, skipped: 0 })
    expect(candidatesCall(queryFn)?.[1]).toEqual([24, 10])
    expect(storage.delete).toHaveBeenCalledTimes(2)
    expect(storage.delete).toHaveBeenNthCalledWith(1, 'file-1', 'sheet-a/unassigned/file-1.bin')
    expect(storage.delete).toHaveBeenNthCalledWith(2, 'file-2', 'sheet-a/unassigned/file-2.bin')
    expect(events.slice(-6)).toEqual([
      'tombstone:att-1', 'claim:att-1', 'tombstone:att-2', 'claim:att-2', 'purged:att-1', 'purged:att-2',
    ])
  })

  it('leaves a claimed tombstone, not stamped, when the stored file cannot be removed', async () => {
    const { queryFn, events } = sweepDatabase([draft(1)])
    const storage = {
      delete: vi.fn().mockRejectedValue(new Error('permission denied')),
    }

    const result = await cleanupOrphanMultitableAttachments({
      queryFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })

    expect(result).toEqual({ inspected: 1, deleted: 0, skipped: 1 })
    expect(events.slice(-2)).toEqual(['tombstone:att-1', 'claim:att-1'])
  })

  it('takes a stored file that is missing for removed, and stamps the row', async () => {
    const { queryFn, events } = sweepDatabase([draft(1)])
    const storage = {
      delete: vi.fn().mockRejectedValue(new Error('File not found')),
    }

    const result = await cleanupOrphanMultitableAttachments({
      queryFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })

    expect(result).toEqual({ inspected: 1, deleted: 1, skipped: 0 })
    expect(events.slice(-3)).toEqual(['tombstone:att-1', 'claim:att-1', 'purged:att-1'])
  })

  it.each([
    ['archive disabled', 'false', 'true'],
    ['writer fence disabled', 'true', 'false'],
  ])('locks the drafts of a sheet before it looks for the records that list them, and touches storage only after the commit, when %s', async (_, archiveFlag, writerFenceFlag) => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', archiveFlag)
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', writerFenceFlag)
    const { queryFn, events } = sweepDatabase([draft(1)])
    const storage = {
      delete: vi.fn(async () => {
        events.push('storage')
      }),
    }
    // One transaction for the drafts of one sheet: the row locks last until the tombstones are committed.
    const transactionFn = vi.fn(async (work: (client: { query: typeof queryFn }) => Promise<unknown>) => {
      events.push('begin')
      const result = await work({ query: queryFn })
      events.push('commit')
      return result
    })

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn: transactionFn as never,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 1, deleted: 1, skipped: 0 })

    // Every old draft is a candidate, listed or not: no test of the records in this statement.
    expect(candidatesCall(queryFn)?.[0]).toBe(`SELECT id, sheet_id, field_id, storage_file_id, storage_path
         FROM multitable_attachments
        WHERE record_id IS NULL
          AND deleted_at IS NULL
          AND created_at < now() - make_interval(hours => $1)
          AND updated_at < now() - make_interval(hours => $1)
        ORDER BY updated_at ASC, id ASC
        LIMIT $2`)
    expect(events).toEqual([
      'begin', 'lock:sheet-a', 'look:att-1', 'text:sheet-a', 'bin:sheet-a', 'tombstone:att-1', 'claim:att-1', 'commit',
      'storage', 'purged:att-1',
    ])
    expect(queryFn.mock.calls.some(([text]) => String(text).includes('pg_advisory_xact_lock'))).toBe(false)
  })

  it('binds a draft a record lists to that record, and reads the text cells of the sheet once for all its drafts', async () => {
    const { queryFn, events } = sweepDatabase([draft(1), draft(2), draft(3)], { 'att-2': ['rec-9', 'rec-4'] })
    const storage = { delete: vi.fn().mockResolvedValue(undefined) }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 3, deleted: 2, skipped: 1 })

    expect(events).toEqual([
      'lock:sheet-a', 'look:att-1', 'look:att-2', 'look:att-3', 'text:sheet-a', 'bin:sheet-a',
      'tombstone:att-1', 'claim:att-1', 'bind:att-2', 'tombstone:att-3', 'claim:att-3', 'purged:att-1', 'purged:att-3',
    ])
    // The recycle bin is asked only about the drafts no live record lists.
    expect(queryFn.mock.calls.find(([text]) => String(text).includes('FROM meta_records_trash t'))?.[1])
      .toEqual(['sheet-a', ['fld-files'], ['att-1', 'att-3']])
    const bind = queryFn.mock.calls.find(([text]) => String(text).includes('SET record_id ='))
    // A draft that has its field keeps it: no field is looked for.
    expect(bind?.[1]).toEqual(['att-2', ['rec-9', 'rec-4'], null, 'sheet-a'])
    expect(String(bind?.[0])).toContain('FOR KEY SHARE SKIP LOCKED')
    expect(storage.delete).toHaveBeenCalledTimes(2)
    expect(storage.delete).not.toHaveBeenCalledWith('file-2', expect.anything())
    // The lookup is one the GIN index on meta_records.data serves; no row-by-row test of a cell.
    const lookup = String(queryFn.mock.calls.find(([text]) => String(text).startsWith('SELECT r.id FROM meta_records r'))?.[0])
    expect(lookup).toContain('r.data @> $3::jsonb OR r.data @> $4::jsonb')
    expect(lookup).not.toMatch(/->|strpos/)
  })

  it('keeps a draft a deleted row in the recycle bin lists, and puts it off instead of looking at it on every run', async () => {
    const { queryFn, events } = sweepDatabase([draft(1), draft(2)], {}, ['att-2'])
    const storage = { delete: vi.fn().mockResolvedValue(undefined) }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 2, deleted: 1, skipped: 1 })

    expect(events.slice(-4)).toEqual(['tombstone:att-1', 'claim:att-1', 'put-off:att-2', 'purged:att-1'])
    expect(storage.delete).toHaveBeenCalledTimes(1)
    expect(storage.delete).toHaveBeenCalledWith('file-1', 'sheet-a/unassigned/file-1.bin')
  })

  it('a sheet that fails does not stop the others, and its drafts are put off', async () => {
    const { queryFn, events } = sweepDatabase([draft(1), draft(2, { sheet_id: 'sheet-b' })])
    const storage = { delete: vi.fn().mockResolvedValue(undefined) }
    let sheets = 0
    const transactionFn = async (work: (client: { query: typeof queryFn }) => Promise<unknown>) => {
      sheets += 1
      if (sheets === 1) throw new Error('canceling statement due to statement timeout')
      return work({ query: queryFn })
    }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn: transactionFn as never,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 2, deleted: 1, skipped: 1 })

    expect(events).toEqual([
      'put-off:att-1', 'lock:sheet-b', 'look:att-2', 'text:sheet-b', 'bin:sheet-b', 'tombstone:att-2', 'claim:att-2', 'purged:att-2',
    ])
  })

  it('removes no stored file in a sheet transaction that is rolled back: its drafts stay, with their files', async () => {
    const { queryFn, events } = sweepDatabase([draft(1), draft(2)])
    const storage = { delete: vi.fn().mockResolvedValue(undefined) }
    // Everything in the transaction ran, tombstones included, and then the commit failed.
    const transactionFn = async (work: (client: { query: typeof queryFn }) => Promise<unknown>) => {
      await work({ query: queryFn })
      throw new Error('Connection terminated unexpectedly')
    }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn: transactionFn as never,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 2, deleted: 0, skipped: 2 })

    expect(storage.delete).not.toHaveBeenCalled()
    expect(events.some((event) => event.startsWith('purged'))).toBe(false)
    expect(events.at(-1)).toBe('put-off:att-1,att-2')
  })

  it('starts a run with the claimed tombstones whose stored file is still there: removed and stamped, or put off', async () => {
    const { queryFn, events } = sweepDatabase([], {}, [], [draft(7), draft(8)])
    const storage = {
      delete: vi.fn(async (storageFileId: string) => {
        if (storageFileId === 'file-8') throw new Error('EACCES: permission denied')
      }),
    }

    await expect(cleanupOrphanMultitableAttachments({
      batchSize: 50,
      queryFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 2, deleted: 1, skipped: 1 })

    const pending = queryFn.mock.calls[0]
    expect(String(pending?.[0])).toContain('record_id IS NULL')
    expect(String(pending?.[0])).toContain('deleted_at IS NOT NULL')
    expect(String(pending?.[0])).toContain('blob_purge_claimed_at IS NOT NULL')
    expect(String(pending?.[0])).toContain('blob_purged_at IS NULL')
    expect(String(pending?.[0])).toContain('ORDER BY updated_at ASC, id ASC')
    expect(pending?.[1]).toEqual([50])
    expect(storage.delete).toHaveBeenNthCalledWith(1, 'file-7', 'sheet-a/unassigned/file-7.bin')
    // The one that failed again goes to the back of the queue.
    expect(events).toEqual(['purged:att-7', 'put-off:att-8'])
  })

  /** The statements of one sheet's transaction with both flags set; `pinned` answers the source-pin check. */
  function guardedTransactionQuery(locked: Draft[], pinned: boolean) {
    return vi.fn(async (text: string) => {
      if (text.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] }
      if (text === 'SHOW transaction_isolation') return { rows: [{ transaction_isolation: 'read committed' }] }
      if (text === 'SELECT pg_current_xact_id()::text AS xid') return { rows: [{ xid: '42' }] }
      if (text.includes('information_schema.columns')) return { rows: [{ present: true }] }
      if (text.startsWith('SELECT recovery_writer_state')) return { rows: [{ recovery_writer_state: null }] }
      if (text.startsWith('SELECT id, sheet_id, field_id, storage_file_id')) return { rows: locked }
      // No record lists the draft, as an array or as text, and no deleted row.
      if (text.startsWith('SELECT r.id FROM meta_records r')) return { rows: [] }
      if (text.includes("jsonb_typeof(r.data -> f.id) = 'string'")) return { rows: [] }
      if (text.includes('FROM meta_records_trash t')) return { rows: [] }
      if (text.startsWith('SELECT 1')) return { rows: pinned ? [{ '?column?': 1 }] : [] }
      if (text.startsWith('UPDATE multitable_attachments')) return { rows: locked }
      throw new Error('unexpected_transaction_query')
    })
  }

  it('does not call orphan storage when the guarded transaction finds an active source pin', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const queryFn = vi.fn().mockResolvedValue({ rows: [draft(1)] })
    const transactionQuery = guardedTransactionQuery([draft(1)], true)
    const transactionFn = vi.fn(async (work) => work({ query: transactionQuery }))
    const storage = { delete: vi.fn() }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 1, deleted: 0, skipped: 1 })

    expect(transactionQuery.mock.calls[0]?.[0]).toMatch(/^SELECT pg_advisory_xact_lock/)
    expect(transactionQuery.mock.calls.some(([text]) => String(text).includes('meta_recovery_archive_attachment_refs'))).toBe(true)
    expect(transactionQuery.mock.calls.some(([text]) => String(text).startsWith('UPDATE'))).toBe(false)
    expect(storage.delete).not.toHaveBeenCalled()
    // With the guard, the claimed tombstones of earlier runs are the blob purge sweep's.
    expect(queryFn.mock.calls.some(([text]) => String(text).includes('blob_purge_claimed_at IS NOT NULL'))).toBe(false)
  })

  it.each([false, true])('commits the orphan tombstone before storage and rejects stale completion=%s', async (stale) => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    let committed = false
    const queryFn = vi.fn(async (text: string) => ({
      rows: stale && text.startsWith('UPDATE') ? [] : [draft(1)],
    }))
    const transactionQuery = guardedTransactionQuery([draft(1)], false)
    const transactionFn = async (work: (client: { query: typeof transactionQuery }) => Promise<unknown>) => {
      const result = await work({ query: transactionQuery })
      committed = true
      return result
    }
    const storage = {
      delete: vi.fn(async () => {
        expect(committed).toBe(true)
      }),
    }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn: transactionFn as never,
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 1, deleted: stale ? 0 : 1, skipped: stale ? 1 : 0 })

    // Under the fence: the row lock, then the records, then the pin, then the tombstone and its claim.
    const order = transactionQuery.mock.calls.map(([text]) => String(text))
    const at = (start: string) => order.findIndex((text) => text.startsWith(start))
    expect(at('SELECT pg_advisory_xact_lock')).toBe(0)
    expect(at('SELECT id, sheet_id, field_id, storage_file_id')).toBeLessThan(at('SELECT r.id FROM meta_records r'))
    expect(at('SELECT r.id FROM meta_records r')).toBeLessThan(at('SELECT 1'))
    expect(at('SELECT 1')).toBeLessThan(at('UPDATE multitable_attachments'))
    expect(storage.delete).toHaveBeenCalledTimes(1)
    expect(queryFn).toHaveBeenLastCalledWith(
      `UPDATE multitable_attachments SET blob_purged_at=clock_timestamp()
    WHERE id=$1 AND storage_path IS NOT DISTINCT FROM $2 AND deleted_at IS NOT NULL
      AND blob_purge_claimed_at IS NOT NULL AND blob_purged_at IS NULL RETURNING id`,
      ['att-1', 'sheet-a/unassigned/file-1.bin'],
    )
  })

  it('keeps guarded orphan storage failures values-free', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const sentinel = 'tenant/sheet-sensitive/private.bin'
    const row = draft(1, { storage_path: sentinel })
    const queryFn = vi.fn().mockResolvedValue({ rows: [row] })
    const transactionQuery = guardedTransactionQuery([row], false)
    const logger = new Logger('AttachmentCleanupTest')
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn: async (work) => work({ query: transactionQuery }),
      storage: { delete: vi.fn().mockRejectedValue(new Error(`provider denied ${sentinel}`)) },
      logger,
    })).resolves.toEqual({ inspected: 1, deleted: 0, skipped: 1 })

    expect(warn).toHaveBeenCalledWith('MULTITABLE_ATTACHMENT_STORAGE_DELETE_FAILED')
    expect(JSON.stringify(warn.mock.calls)).not.toContain(sentinel)
  })

  it('fails closed when the orphan row no longer belongs to the fenced sheet', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const queryFn = vi.fn().mockResolvedValue({ rows: [draft(1)] })
    // The row lock asks for the draft in the sheet that was fenced; a row that moved is not returned.
    const transactionQuery = guardedTransactionQuery([], false)
    const storage = { delete: vi.fn() }

    await expect(cleanupOrphanMultitableAttachments({
      queryFn,
      transactionFn: async (work) => work({ query: transactionQuery }),
      storage,
      logger: new Logger('AttachmentCleanupTest'),
    })).resolves.toEqual({ inspected: 1, deleted: 0, skipped: 1 })

    const lock = transactionQuery.mock.calls.find(([text]) => String(text).startsWith('SELECT id, sheet_id, field_id, storage_file_id'))
    expect(String(lock?.[0])).toContain('WHERE sheet_id = $1')
    expect((lock as unknown[] | undefined)?.[1]).toEqual(['sheet-a', ['att-1']])
    expect(storage.delete).not.toHaveBeenCalled()
    expect(transactionQuery.mock.calls.some(([text]) => String(text).startsWith('SELECT 1'))).toBe(false)
  })
})

describe('sweepMultitableAttachmentBlobPurge', () => {
  it.each([
    ['archive disabled', 'false', 'true'],
    ['writer fence disabled', 'true', 'false'],
  ])('preserves the legacy blob-purge query and storage order when %s', async (_, archiveFlag, writerFenceFlag) => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', archiveFlag)
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', writerFenceFlag)
    const events: string[] = []
    const queryFn = vi.fn()
      .mockImplementationOnce(async () => ({ rows: [{ id: 'att-1', storage_path: 'sheet-a/deleted/file-1.bin' }] }))
      .mockImplementationOnce(async () => {
        events.push('legacy-stamp')
        return { rows: [], rowCount: 1 }
      })
    const storage = { deleteByKey: vi.fn(async () => events.push('storage')) }
    const transactionFn = vi.fn()

    await expect(sweepMultitableAttachmentBlobPurge({
      queryFn,
      transactionFn,
      storage,
      logger: new Logger('AttachmentPurgeTest'),
    })).resolves.toEqual({ inspected: 1, purged: 1, skipped: 0 })

    expect(queryFn.mock.calls[0]?.[0]).toBe(`SELECT id, storage_path
         FROM multitable_attachments
        WHERE deleted_at IS NOT NULL
          AND blob_purged_at IS NULL
          AND deleted_at < now() - make_interval(hours => $1)
        ORDER BY deleted_at ASC
        LIMIT $2`)
    expect(events).toEqual(['storage', 'legacy-stamp'])
    expect(transactionFn).not.toHaveBeenCalled()
  })

  it('does not call blob-purge storage when the guarded transaction finds an active source pin', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const queryFn = vi.fn().mockResolvedValue({
      rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: 'sheet-a/deleted/file-1.bin' }],
    })
    const transactionQuery = vi.fn(async (text: string) => {
      if (text.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] }
      if (text === 'SHOW transaction_isolation') return { rows: [{ transaction_isolation: 'read committed' }] }
      if (text === 'SELECT pg_current_xact_id()::text AS xid') return { rows: [{ xid: '42' }] }
      if (text.includes('information_schema.columns')) return { rows: [{ present: true }] }
      if (text.startsWith('SELECT recovery_writer_state')) return { rows: [{ recovery_writer_state: null }] }
      if (text.startsWith('SELECT id, sheet_id, storage_path')) {
        return { rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: 'sheet-a/deleted/file-1.bin' }] }
      }
      if (text.startsWith('SELECT 1')) return { rows: [{ '?column?': 1 }] }
      throw new Error('unexpected_transaction_query')
    })
    const transactionFn = vi.fn(async (work) => work({ query: transactionQuery }))
    const storage = { deleteByKey: vi.fn() }

    await expect(sweepMultitableAttachmentBlobPurge({
      queryFn,
      transactionFn,
      storage,
      logger: new Logger('AttachmentPurgeTest'),
    })).resolves.toEqual({ inspected: 1, purged: 0, skipped: 1 })

    expect(transactionQuery.mock.calls[0]?.[0]).toMatch(/^SELECT pg_advisory_xact_lock/)
    expect(transactionQuery.mock.calls.some(([text]) => String(text).includes('meta_recovery_archive_attachment_refs'))).toBe(true)
    expect(storage.deleteByKey).not.toHaveBeenCalled()
  })

  it('commits the blob-purge row lock before calling storage when both flags are enabled', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    let committed = false
    let claimed = false
    const queryFn = vi.fn().mockResolvedValue({
      rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: 'sheet-a/deleted/file-1.bin' }],
    })
    const transactionQuery = vi.fn(async (text: string) => {
      if (text.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] }
      if (text === 'SHOW transaction_isolation') return { rows: [{ transaction_isolation: 'read committed' }] }
      if (text === 'SELECT pg_current_xact_id()::text AS xid') return { rows: [{ xid: '42' }] }
      if (text.includes('information_schema.columns')) return { rows: [{ present: true }] }
      if (text.startsWith('SELECT recovery_writer_state')) return { rows: [{ recovery_writer_state: null }] }
      if (text.startsWith('SELECT id, sheet_id, storage_path')) {
        return { rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: 'sheet-a/deleted/file-1.bin' }] }
      }
      if (text.startsWith('SELECT 1')) return { rows: [] }
      if (text.startsWith('UPDATE multitable_attachments') && text.includes('blob_purge_claimed_at')) {
        claimed = true
        return { rows: [{ id: 'att-1' }] }
      }
      throw new Error('unexpected_transaction_query')
    })
    const transactionFn = async (work: (client: { query: typeof transactionQuery }) => Promise<unknown>) => {
      const result = await work({ query: transactionQuery })
      committed = true
      return result
    }
    const storage = {
      deleteByKey: vi.fn(async () => {
        expect(claimed).toBe(true)
        expect(committed).toBe(true)
      }),
    }

    await expect(sweepMultitableAttachmentBlobPurge({
      queryFn,
      transactionFn,
      storage,
      graceHours: 24,
      logger: new Logger('AttachmentPurgeTest'),
    })).resolves.toEqual({ inspected: 1, purged: 1, skipped: 0 })

    const lockedRead = transactionQuery.mock.calls.find(([text]) => String(text).startsWith('SELECT id, sheet_id, storage_path'))
    expect(lockedRead?.[1]).toEqual(['att-1', 24])
    const claimWrite = transactionQuery.mock.calls.find(([text]) => String(text).includes('SET blob_purge_claimed_at'))
    expect(claimWrite?.[1]).toEqual(['att-1'])
  })

  it('keeps guarded blob-purge storage failures values-free', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const sentinel = 'tenant/sheet-sensitive/private.bin'
    const queryFn = vi.fn().mockResolvedValue({
      rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: sentinel }],
    })
    const transactionQuery = vi.fn(async (text: string) => {
      if (text.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] }
      if (text === 'SHOW transaction_isolation') return { rows: [{ transaction_isolation: 'read committed' }] }
      if (text === 'SELECT pg_current_xact_id()::text AS xid') return { rows: [{ xid: '42' }] }
      if (text.includes('information_schema.columns')) return { rows: [{ present: true }] }
      if (text.startsWith('SELECT recovery_writer_state')) return { rows: [{ recovery_writer_state: null }] }
      if (text.startsWith('SELECT id, sheet_id, storage_path')) {
        return { rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: sentinel }] }
      }
      if (text.startsWith('SELECT 1')) return { rows: [] }
      if (text.startsWith('UPDATE multitable_attachments') && text.includes('blob_purge_claimed_at')) {
        return { rows: [{ id: 'att-1' }] }
      }
      throw new Error('unexpected_transaction_query')
    })
    const logger = new Logger('AttachmentPurgeTest')
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)

    await expect(sweepMultitableAttachmentBlobPurge({
      queryFn,
      transactionFn: async (work) => work({ query: transactionQuery }),
      storage: { deleteByKey: vi.fn().mockRejectedValue(new Error(`provider denied ${sentinel}`)) },
      graceHours: 24,
      logger,
    })).resolves.toEqual({ inspected: 1, purged: 0, skipped: 1 })

    expect(warn).toHaveBeenCalledWith('MULTITABLE_ATTACHMENT_BLOB_PURGE_STORAGE_DELETE_FAILED')
    expect(JSON.stringify(warn.mock.calls)).not.toContain(sentinel)
  })

  it('fails closed when the locked blob row no longer belongs to the fenced sheet', async () => {
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    const queryFn = vi.fn().mockResolvedValue({
      rows: [{ id: 'att-1', sheet_id: 'sheet-a', storage_path: 'sheet-a/deleted/file-1.bin' }],
    })
    const transactionQuery = vi.fn(async (text: string) => {
      if (text.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] }
      if (text === 'SHOW transaction_isolation') return { rows: [{ transaction_isolation: 'read committed' }] }
      if (text === 'SELECT pg_current_xact_id()::text AS xid') return { rows: [{ xid: '42' }] }
      if (text.includes('information_schema.columns')) return { rows: [{ present: true }] }
      if (text.startsWith('SELECT recovery_writer_state')) return { rows: [{ recovery_writer_state: null }] }
      if (text.startsWith('SELECT id, sheet_id, storage_path')) {
        return { rows: [{ id: 'att-1', sheet_id: 'sheet-b', storage_path: 'sheet-a/deleted/file-1.bin' }] }
      }
      if (text.startsWith('SELECT 1')) return { rows: [] }
      throw new Error('unexpected_transaction_query')
    })
    const storage = { deleteByKey: vi.fn() }

    await expect(sweepMultitableAttachmentBlobPurge({
      queryFn,
      transactionFn: async (work) => work({ query: transactionQuery }),
      storage,
      graceHours: 24,
      logger: new Logger('AttachmentPurgeTest'),
    })).resolves.toEqual({ inspected: 1, purged: 0, skipped: 1 })

    expect(storage.deleteByKey).not.toHaveBeenCalled()
    expect(transactionQuery.mock.calls.some(([text]) => String(text).startsWith('SELECT 1'))).toBe(false)
  })
})
