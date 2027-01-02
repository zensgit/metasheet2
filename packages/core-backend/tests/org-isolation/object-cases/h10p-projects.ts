/**
 * MO-H10-P, group `projects`: the stock-preparation routes of one project (and the lists of projects) against real
 * objects of the other organization. Both organizations use the same project numbers (h10p-projects-world.ts).
 *
 * - A list or a read under the shared number: `b` is answered with its own and never with anything of `a`.
 * - A read or a write that names an object of the project (a batch, a hold, a registration, a plan, a handle): the
 *   other organization's is answered as one nobody has, under the shared number too.
 * - A write that names nothing but the number: asked with a number only the object's organization has, and answered as
 *   for a number nobody has. What `b` does under the shared number is in the `-extra` test file.
 */
import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import type { MultiOrgFixture, ObjectSet, Reply } from '../../helpers/multi-org-fixture'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'
import { BUSINESS_PROJECT, N, ROOT, nobodysNumber, world } from './h10p-projects-world'
import { aboutNobody, bodyAboutNobody } from '../entry-points/probes'

const KEY = '/api/integration/stock-preparation'
const objects = async (fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> => (await world(fx))[set].ids

type Path = (ids: Readonly<Record<string, string>>) => string
const at = (path: Path, byId: boolean): ObjectRead['url'] => (_fx, _set, found) => ({ url: ROOT + path(found.ids), byId })

const read = (path: Path, extra: Partial<ObjectRead> = {}): ObjectRead => ({ objects, url: at(path, false), ...extra })
const readById = (path: Path, extra: Partial<ObjectRead> = {}): ObjectRead => ({ objects, url: at(path, true), ...extra })
const shows = (name: string): ObjectRead['shows'] => (reply, found) => reply.text.includes(found.ids[name]!)
/** Administrator routes: a member is turned away for being none, which says nothing about the organization. */
const ADMINS: Partial<ObjectRead> = { leaks: ['b', 'injected', 'admin'], actors: { b: 'bAdmin', injected: 'bAdmin' } }

const number = (projectNo: string, rest: string): Path => () => `/projects/${projectNo}${rest}`

const READS: Record<string, ObjectRead> = {
  [`GET ${KEY}/projects`]: read(() => '/projects'),
  [`GET ${KEY}/operator/projects`]: read(() => '/operator/projects'),
  [`GET ${KEY}/prep-lines`]: read(() => `/prep-lines?projectId=${BUSINESS_PROJECT}`, ADMINS),
  [`GET ${KEY}/projects/:projectNo/board`]: read(found => `/projects/${found.boardNumber}/board`),
  [`GET ${KEY}/project-targets`]: read(() => '/project-targets', { shows: shows('shownSheet') }),
  [`GET ${KEY}/project-targets/census`]: read(() => '/project-targets/census', { ...ADMINS, shows: shows('shownObject') }),
  [`GET ${KEY}/snapshot-batches`]: read(() => `/snapshot-batches?projectId=${BUSINESS_PROJECT}`, { ...ADMINS, shows: shows('batch2') }),
  // A batch nobody has is answered with an empty comparison, so what tells is the predecessor the answer names.
  [`GET ${KEY}/snapshot-batches/:snapshotBatchId/diff`]: readById(found => `/snapshot-batches/${found.batch2}/diff`, { ...ADMINS, shows: shows('batch1') }),
  [`GET ${KEY}/snapshot-batches/:snapshotBatchId/diff/rows`]: readById(found => `/snapshot-batches/${found.batch2}/diff/rows`, { ...ADMINS, shows: shows('batch1') }),
  [`GET ${KEY}/snapshot-batches/:snapshotBatchId/dispatch-history`]: readById(found => `/snapshot-batches/${found.batch2}/dispatch-history`),
  [`GET ${KEY}/snapshot-batches/:snapshotBatchId/received-lines`]: readById(found => `/snapshot-batches/${found.batch2}/received-lines`),
  [`GET ${KEY}/snapshot-batches/:snapshotBatchId/changes`]: readById(found => `/snapshot-batches/${found.batch2}/changes`),
  [`GET ${KEY}/projects/:projectNo/refresh/holds/:holdId/evidence`]: readById(found => `/projects/${N.hold}/refresh/holds/${found.holdRead}/evidence`),
  [`GET ${KEY}/projects/:projectNo/refresh/continuations/:id`]: readById(found => `/projects/${N.hold}/refresh/continuations/${found.contRead}`),
  [`GET ${KEY}/projects/:projectNo/refresh/executions/:executionId/confirmed-changes`]: readById(found => `/projects/${N.done}/refresh/executions/${found.execDone}/confirmed-changes`),
  [`GET ${KEY}/projects/:projectNo/target/sheet-repair/fills-report`]: read(number(N.shared, '/target/sheet-repair/fills-report'), { ...ADMINS, shows: shows('twoCopy') }),
  [`GET ${KEY}/projects/:projectNo/target/sheet-repair/runs`]: read(number(N.repair, '/target/sheet-repair/runs'), { ...ADMINS, shows: shows('repairRun') }),
}

const ABSENT = 'STOCK_PREPARATION_PROJECT_ABSENT'
const answered = (status: number, ...codes: string[]) => (reply: Reply): boolean =>
  [403, 404].includes(reply.status)
  || (reply.status === status && codes.includes(reply.code ?? ''))
  // Named beside the object where the route's closed input knows no such key: refused before anything is looked at.
  || (reply.status === 400 && /REQUEST_INVALID|CONFIG_INVALID|RULES_INVALID/.test(reply.code ?? ''))

type State = ObjectWrite['state']
const registration = (name: string): State => found =>
  [['SELECT to_jsonb(t) AS row FROM integration_stock_prep_project_target t WHERE t.id = $1', found.ids[name]]]
const byColumn = (table: string, column: string, name: string): State => found =>
  [[`SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.${column} = $1`, found.ids[name]]]
const both = (...queries: State[]): State => found => queries.flatMap(query => query(found))
const sheetRecords = byColumn('meta_records', 'sheet_id', 'onlySheet')

/** The number nobody has in the place of one only one organization has, and ids nobody has in the place of theirs. */
const nobody: ObjectWrite['nobody'] = ({ url, body }) =>
  ({ url: nobodysNumber(aboutNobody(url)), body: JSON.parse(nobodysNumber(JSON.stringify(bodyAboutNobody(body)))) })

type Write = Omit<ObjectWrite, 'objects' | 'url' | 'nobody'> & { path: Path }
const write = ({ path, ...rest }: Write): ObjectWrite =>
  ({ objects, nobody, url: (_fx, _set, found) => ({ url: ROOT + path(found.ids), byId: true }), ...rest })

/** For the administrator routes, and for a member's. */
const byAdmin = { owner: 'aAdmin', actors: { b: 'bAdmin' }, leaks: ['b', 'admin'] } as const
const byMember = { owner: 'aMember' } as const

const onlyProject = (rest: string): Path => found => `/projects/${found.onlyNumber}${rest}`

/** Archive and restore name the registration: `b` sends `a`'s under the number both use. */
const lifecycle = (projectNo: string, verb: string, target: string, status: string): ObjectWrite => write({
  path: number(projectNo, `/target/${verb}`), ...byMember,
  body: (_fx, _set, found) => ({ confirmProjectNo: projectNo, expectedTargetId: found.ids[target] }),
  state: registration(target),
  refusedAs: answered(409, 'STOCK_PREPARATION_PROJECT_TARGET_REPLACED', ABSENT),
  shows: rows => rows[0]?.status === status,
})

const planOf = (marker: string): Record<string, unknown> => ({ preset: 'custom', name: `${marker}-r`, overrides: {} })

const WRITES: Record<string, ObjectWrite> = {
  [`POST ${KEY}/projects/:projectNo/refresh/change-plans/recover-my-reductions`]: write({
    path: onlyProject('/refresh/change-plans/recover-my-reductions'), ...byMember,
    body: () => ({ page: 0 }),
    state: byColumn('integration_stock_prep_audit', 'subject_id', 'onlyTarget'),
    refusedAs: answered(409, ABSENT),
    // The answer names the registration and the sheet it read the caller's receipts of.
    answers: (_marker, found) => found.ids.onlySheet!,
  }),
  [`POST ${KEY}/projects/:projectNo/target/archive`]: lifecycle(N.archive, 'archive', 'archiveTarget', 'archived'),
  [`POST ${KEY}/projects/:projectNo/target/restore`]: lifecycle(N.restore, 'restore', 'restoreTarget', 'active'),
  [`POST ${KEY}/projects/:projectNo/target/manual-rows`]: write({
    path: onlyProject('/target/manual-rows'), ...byAdmin,
    body: (_fx, _set, found) => ({ confirmProjectNo: found.ids.onlyNumber, policy: 'allowed' }),
    state: byColumn('meta_fields', 'sheet_id', 'onlySheet'),
    refusedAs: answered(409, ABSENT),
    shows: rows => rows.some(row => row.property?.stockPreparationManualRows === 'allowed'),
  }),
  [`PATCH ${KEY}/projects/:projectNo/target/project-fields`]: write({
    path: onlyProject('/target/project-fields'), ...byMember,
    body: async (fx, _set, found) => ({ note: `${found.marker}-note`, ...await projectFieldsRead(fx, found.ids.onlyTarget!) }),
    state: registration('onlyTarget'),
    refusedAs: answered(409, ABSENT),
    shows: (rows, sent) => rows[0]?.note === sent.note,
  }),
  [`POST ${KEY}/projects/:projectNo/target/material-change-rules`]: write({
    path: number(N.rules, '/target/material-change-rules'), ...byAdmin,
    body: (_fx, _set, found) => ({
      expectedTargetId: found.ids.rulesTarget, expectedVersion: 0, rules: { active: planOf(found.marker), saved: [planOf(found.marker)] },
    }),
    state: registration('rulesTarget'),
    refusedAs: answered(409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT', ABSENT),
    shows: rows => rows[0]?.material_change_rules_version === 1,
  }),
  [`POST ${KEY}/projects/:projectNo/target/material-change-rules/apply-plan`]: write({
    path: number(N.plan, '/target/material-change-rules/apply-plan'), ...byAdmin,
    body: (_fx, _set, found) => ({
      expectedTargetId: found.ids.planTarget, expectedVersion: 0, planId: found.ids.planId, expectedPlanVersion: 1, replaceExisting: false,
    }),
    state: registration('planTarget'),
    refusedAs: answered(409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT', ABSENT),
    shows: rows => rows[0]?.material_change_rules_version === 1,
  }),
  // A dry run writes nothing; its answer is about the sheet it read.
  [`POST ${KEY}/projects/:projectNo/target/pull-batch`]: write({
    path: onlyProject('/target/pull-batch'), ...byAdmin,
    body: (_fx, _set, found) => ({ mode: 'dry_run', confirmProjectNo: found.ids.onlyNumber }),
    state: sheetRecords,
    refusedAs: answered(409, ABSENT),
    answers: () => '"mode":"dry_run"',
  }),
  [`POST ${KEY}/projects/:projectNo/target/pull-batch/settings`]: write({
    path: onlyProject('/target/pull-batch/settings'), ...byAdmin,
    body: (_fx, _set, found) => ({ confirmProjectNo: found.ids.onlyNumber, expectedVersion: 0, labelFormat: 'ordinal' }),
    state: byColumn('integration_stock_prep_pull_batch_sheet', 'sheet_id', 'onlySheet'),
    refusedAs: answered(409, ABSENT),
    shows: rows => rows[0]?.label_format === 'ordinal',
  }),
  // The handle is a digest over (organization, number, component): `a`'s handle is nobody's in `b`'s own project.
  [`POST ${KEY}/projects/:projectNo/target/remnant-acknowledgements`]: write({
    path: number(N.shared, '/target/remnant-acknowledgements'), ...byAdmin,
    body: (_fx, _set, found) => ({
      confirmProjectNo: N.shared, componentHandle: found.ids.remnant, basis: 'head_not_ordered', runbookRef: 'H10P-1',
      acknowledge: { customerAnswered: true },
    }),
    state: byColumn('integration_stock_prep_component_ruling', 'sheet_id', 'sharedSheet'),
    refusedAs: answered(409, 'STOCK_PREP_REMNANT_NOT_PRESENT', ABSENT),
    shows: (rows, sent) => rows.some(row => row.component_digest === sent.componentHandle && row.status === 'active'),
  }),
  [`POST ${KEY}/projects/:projectNo/target/remnant-acknowledgements/:acknowledgementId/revoke`]: write({
    path: found => `/projects/${N.repair}/target/remnant-acknowledgements/${found.ackId}/revoke`, ...byAdmin,
    body: () => ({ confirmProjectNo: N.repair, runbookRef: 'H10P-2' }),
    state: byColumn('integration_stock_prep_component_ruling', 'id', 'ackId'),
    refusedAs: answered(404),
    shows: rows => rows[0]?.status === 'revoked',
  }),
  // The preview of a restore names a run of the sheet. A run that is not the project's is an answer, not an error.
  [`POST ${KEY}/projects/:projectNo/target/sheet-repair`]: write({
    path: number(N.repair, '/target/sheet-repair'), ...byAdmin,
    body: (_fx, _set, found) => ({ mode: 'preview', recipe: 'restore_retired_rows', confirmProjectNo: N.repair, runId: found.ids.repairRun }),
    state: byColumn('integration_stock_prep_sheet_repair_run', 'id', 'repairRun'),
    refusedAs: reply => (reply.status === 200 && reply.text.includes('run_not_found')) || answered(409, ABSENT)(reply),
    answers: (_marker, found) => `"sourceRunId":"${found.ids.repairRun}"`,
  }),
  [`POST ${KEY}/projects/:projectNo/refresh/holds/:holdId/keep`]: write({
    path: found => `/projects/${N.hold}/refresh/holds/${found.holdKeep}/keep`, ...byMember,
    body: () => ({ confirmProjectNo: N.hold }),
    state: both(byColumn('integration_stock_prep_refresh_hold', 'id', 'holdKeep'), byColumn('integration_stock_prep_audit', 'subject_id', 'holdKeep')),
    refusedAs: answered(404),
    shows: rows => rows.some(row => row.mode === 'continuation_hold_kept'),
  }),
  [`POST ${KEY}/projects/:projectNo/refresh/continuations/:id/end`]: write({
    path: found => `/projects/${N.hold}/refresh/continuations/${found.contEnd}/end`, ...byMember,
    body: () => ({ confirmProjectNo: N.hold, revision: 1, outcome: 'escalate_special_repair' }),
    state: both(byColumn('integration_stock_prep_continuation', 'id', 'contEnd'), byColumn('integration_stock_prep_refresh_hold', 'id', 'holdEnd')),
    refusedAs: answered(404),
    shows: rows => rows.some(row => row.status === 'ended'),
  }),
  // The inspection reads the sheet under its lease and changes nothing of the execution.
  [`POST ${KEY}/projects/:projectNo/refresh/executions/:executionId/close-unverified`]: write({
    path: found => `/projects/${N.exec}/refresh/executions/${found.execOpen}/close-unverified`, ...byAdmin,
    body: () => ({ confirmProjectNo: N.exec, mode: 'inspect' }),
    state: byColumn('integration_stock_prep_refresh_execution', 'id', 'execOpen'),
    refusedAs: answered(404),
    answers: (_marker, found) => found.ids.execOpen!,
    accepted: reply => { expect(reply.text).toContain('inspectDigest'); return true },
  }),
}

/** What the page of a registration has read of its note: the route takes a change only with it. */
async function projectFieldsRead(fx: MultiOrgFixture, targetId: string): Promise<Record<string, unknown>> {
  const { rows } = await fx.db.query('SELECT note FROM integration_stock_prep_project_target WHERE id = $1', [targetId])
  return {
    expected: { note: rows[0]?.note ?? null },
    expectedRegistrationVersion: createHash('sha256').update('project-fields:').update(targetId).digest('hex'),
  }
}

export const PROJECT_CASES: ObjectCases = { reads: READS, writes: WRITES }
