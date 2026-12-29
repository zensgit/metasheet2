/**
 * MO-H1: taking a whole sheet back to an earlier state: the checkpoint its history is trusted from, revert and reset,
 * archives of it, and restoring from one at once or as a job. Asked as sealed-writes.ts says; as in multitable-writes.ts,
 * no refusal is named.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'
import { RECOVERY_AUTHORITY_TRIGGERS } from '../../../src/db/migrations/zzzz20260721121000_add_recovery_authority_locks'
import { ARCHIVE_KEY, TRUSTED_SHEETS, once, some, type MultitableRead } from './multitable-objects'
import { M, changed, insiderOf, ownSheet, sheetIn, withAliases, write, type Own } from './multitable-writes'
import { aboutNobody } from './probes'
import { column, creatorOf, made, type SealedWrite } from './sealed-writes'
import { rowsOf } from './state'

type Ids = Readonly<Record<string, string>>

// ── Back to a trusted point ──────────────────────────────────────────────────────────────────────────

/** The caller's authority is leased for these writes, and only while these triggers stand; the migration leaves them off. */
const authorityTriggers = async (fx: MultiOrgFixture, turned: 'ENABLE' | 'DISABLE'): Promise<void> => {
  for (const [table, trigger] of RECOVERY_AUTHORITY_TRIGGERS) await fx.db.query(`ALTER TABLE ${table} ${turned} TRIGGER ${trigger}`)
}
const leased: Partial<SealedWrite> = {
  prepare: fx => authorityTriggers(fx, 'ENABLE'),
  restore: fx => authorityTriggers(fx, 'DISABLE'),
}

/** Puts a sheet on the deployment's list. The one nobody has is there too: else the list would tell them apart. */
const list = ({ sheet }: Ids): void => {
  process.env[TRUSTED_SHEETS] = [process.env[TRUSTED_SHEETS], sheet, aboutNobody(sheet!)].filter(Boolean).join(',')
}
const listedSheet: Own = async (fx, set) => {
  const own = await ownSheet(fx, set)
  list(own)
  return own
}
/** From here on the sheet's history is trusted. */
const trust = async (fx: MultiOrgFixture, set: ObjectSet, own: Ids): Promise<void> => {
  list(own)
  await authorityTriggers(fx, 'ENABLE')
  await made(fx, creatorOf(set), `${M}/sheets/${own.sheet}/trust-checkpoint-activate`, {})
  await authorityTriggers(fx, 'DISABLE')
}
const writeRecord = (fx: MultiOrgFixture, set: ObjectSet, own: Ids, text: string): Promise<unknown> =>
  changed(fx, creatorOf(set), 'PATCH', `${M}/records/${own.record}`, { sheetId: own.sheet, data: { [own.field!]: text } })

/** A sheet of its own whose record was written twice since its history is trusted, with the first of the two writes. */
const writtenTwice: Own = async (fx, set) => {
  const own = await ownSheet(fx, set)
  await trust(fx, set, own)
  for (const text of ['first', 'second']) await writeRecord(fx, set, own, text)
  const batch = await column(fx, 'SELECT batch_id FROM meta_record_revisions WHERE record_id = $1 AND version = 2', [own.record])
  return { ...own, historyBatch: batch as string }
}
const previewed = once('writtenTwice', writtenTwice)

const goBack = (mode: 'revert' | 'reset'): Readonly<Record<string, SealedWrite>> => {
  const route = `${M}/sheets/:sheetId/${mode}`
  return {
    [`POST ${route}-preview`]: write({
      objects: previewed, state: rowsOf('meta_records', 'id', 'record'),
      body: (_fx, _set, { ids }) => ({ historyBatchId: ids.historyBatch }),
      answers: () => '"executable":true',
    }),
    [`POST ${route}-execute`]: write({
      ...leased, objects: writtenTwice, state: rowsOf('meta_records', 'id', 'record'),
      body: async (fx, set, { ids }) => {
        const { data } = await made(fx, insiderOf(set), `${M}/sheets/${ids.sheet}/${mode}-preview`, { historyBatchId: ids.historyBatch })
        return { previewIdentity: data.previewIdentity, ...(mode === 'reset' ? { confirm: 'reset' } : {}) }
      },
      shows: (rows, _sent, _fx, { ids }) => rows.some(row => row.data[ids.field!] === 'first'),
    }),
  }
}

// ── From an archive ──────────────────────────────────────────────────────────────────────────────────

const ARCHIVE = `${M}/sheets/:sheetId/recovery-archive`
const archiveOf = ({ sheet }: Ids): string => `${M}/sheets/${sheet}/recovery-archive`
const WHOLE_SHEET = { kind: 'whole_sheet' }

/** A sheet an archive can be kept of: its history is trusted and its base names a workspace. */
const archivable: Own = async (fx, set) => {
  await fx.db.query('INSERT INTO meta_recovery_archive_keys (key_id) VALUES ($1) ON CONFLICT DO NOTHING', [ARCHIVE_KEY])
  const { data } = await made(fx, creatorOf(set), `${M}/bases`, { name: 'archived', workspaceId: 's2a' })
  const own = { base: data.base.id as string, ...await sheetIn(fx, set, data.base.id) }
  await trust(fx, set, own)
  return own
}
/** One with an archive of it, whose record was written since. */
const archivedSheet: Own = async (fx, set) => {
  const own = await archivable(fx, set)
  const archiveCapture = randomUUID()
  const { data } = await made(fx, creatorOf(set), `${archiveOf(own)}/captures`, { requestId: archiveCapture })
  await writeRecord(fx, set, own, 'written-since')
  return { ...own, archiveCapture, archive: data.generationId }
}
/** One that has grown since, by more records than are restored at once: resetting it is a job. */
const grownSheet: Own = async (fx, set) => {
  const own = await archivedSheet(fx, set)
  await fx.db.query(`INSERT INTO meta_records (id, sheet_id, data, version)
    SELECT $1 || '-' || n, $1, '{}'::jsonb, 1 FROM generate_series(1, 5001) AS n`, [own.sheet])
  return own
}
/** The token a preview of the restore gives this person. */
const tokenOf = async (fx: MultiOrgFixture, actor: ActorKey, ids: Ids, mode: 'revert' | 'reset'): Promise<string> =>
  (await made(fx, actor, `${archiveOf(ids)}/preview`, { generationId: ids.archive, mode, scope: WHOLE_SHEET })).data.previewIdentity

/** With such a job of its creator's, paused as the worker leaves one that it could not finish. */
const pausedJob: Own = async (fx, set) => {
  const own = await grownSheet(fx, set)
  const creator = creatorOf(set)
  const { data } = await made(fx, creator, `${archiveOf(own)}/jobs/accept`, { previewIdentity: await tokenOf(fx, creator, own, 'reset') })
  for (const step of [
    `state = 'applying', worker_owner_id = 's2a', worker_fence = 1, lease_until = now() + interval '1 minute'`,
    `state = 'paused_retryable', worker_owner_id = NULL, lease_until = NULL`,
  ]) await fx.db.query(`UPDATE meta_recovery_archive_jobs SET ${step}, row_version = row_version + 1 WHERE id = $1`, [data.jobId])
  return { ...own, archiveJob: data.jobId }
}
const paused = once('pausedJob', pausedJob)

export const RECOVERY_READS: Readonly<Record<string, MultitableRead>> = {
  [`GET ${ARCHIVE}/captures/:requestId`]: { objects: paused },
  [`GET ${ARCHIVE}/catalog`]: { objects: paused, shows: some(data => data?.entries) },
  [`GET ${ARCHIVE}/catalog/:generationId`]: { objects: paused },
  [`GET ${ARCHIVE}/jobs`]: { objects: paused, shows: some(data => data?.entries) },
  [`GET ${ARCHIVE}/jobs/:jobId`]: { objects: paused },
}

const jobRow = rowsOf('meta_recovery_archive_jobs', 'id', 'archiveJob')

export const RECOVERY_WRITES: Readonly<Record<string, SealedWrite>> = withAliases({
  [`POST ${M}/sheets/:sheetId/trust-checkpoint-activate`]: write({
    ...leased, objects: listedSheet, state: rowsOf('meta_history_trust_checkpoints', 'sheet_id', 'sheet'),
    shows: rows => rows.some(row => row.state === 'active'),
  }),
  ...goBack('revert'),
  ...goBack('reset'),
  [`POST ${ARCHIVE}/captures`]: write({
    objects: archivable, state: rowsOf('meta_recovery_archives', 'sheet_id', 'sheet'),
    body: () => ({ requestId: randomUUID() }),
    shows: rows => rows.some(row => row.state === 'verified'),
  }),
  [`POST ${ARCHIVE}/preview`]: write({
    objects: once('archivedSheet', archivedSheet), state: rowsOf('meta_records', 'id', 'record'),
    body: (_fx, _set, { ids }) => ({ generationId: ids.archive, mode: 'revert', scope: WHOLE_SHEET }),
    answers: () => '"executable":true',
  }),
  [`POST ${ARCHIVE}/execute`]: write({
    ...leased, objects: archivedSheet, state: rowsOf('meta_records', 'id', 'record'),
    body: async (fx, set, { ids }) => ({ previewIdentity: await tokenOf(fx, insiderOf(set), ids, 'revert'), scope: WHOLE_SHEET }),
    shows: (rows, _sent, _fx, { ids }) => rows.some(row => row.data[ids.field!] === 'spare'),
  }),
  [`POST ${ARCHIVE}/jobs/accept`]: write({
    objects: grownSheet, state: rowsOf('meta_recovery_archive_jobs', 'sheet_id', 'sheet'),
    body: async (fx, set, { ids }) => ({ previewIdentity: await tokenOf(fx, insiderOf(set), ids, 'reset') }),
    shows: rows => rows.some(row => row.state === 'planned'),
  }),
  [`POST ${ARCHIVE}/jobs/:jobId/resume`]: write({
    objects: pausedJob, state: jobRow, shows: rows => rows.some(row => row.state === 'planned'),
  }),
  [`POST ${ARCHIVE}/jobs/:jobId/cancel`]: write({
    objects: pausedJob, state: jobRow, shows: rows => rows.some(row => row.state === 'cancelled_zero_write'),
  }),
})
