/**
 * MO-H1: the writes against sheets and what lies in them, charts and comments, asked as sealed-writes.ts says. The answer
 * for another organization's object has to be the one for an object nobody has, so no refusal is named here.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects } from '../../helpers/multi-org-fixture'
import { buildXlsxBuffer, type XlsxModule } from '../../../src/multitable/xlsx-service'
import { entryRows } from './rows'
import { colleagueOf, column, creatorOf, deleted, idOf, made, type Row, type SealedWrite } from './sealed-writes'
import { rowsOf, together, type StateQuery } from './state'

export const M = '/api/multitable'

export const write = (one: Pick<SealedWrite, 'state'> & Partial<SealedWrite>): SealedWrite => ({ owner: 'aMember', ...one })

/** A registration under another mount and the override twin of a delete run the same handler: asked the same way, each with its own objects. */
export function withAliases(writes: Readonly<Record<string, SealedWrite>>): Record<string, SealedWrite> {
  const rows = entryRows().filter(row => row.kind === 'route' || row.kind === 'override')
  const aliasOf = new Map(rows.map(row => [row.key, row.aliasOf]))
  const original = (key: string): string => {
    const other = aliasOf.get(key)
    return other ? original(other) : key
  }
  return Object.fromEntries(rows.flatMap((row) => {
    const one = writes[original(row.key)]
    return one ? [[row.key, one] as const] : []
  }))
}

export type Own = NonNullable<SealedWrite['objects']>

/** Someone of the set's organization who can still act there: who fetches the token a second request needs. */
export const insiderOf = (set: ObjectSet): ActorKey => (set === 'b' ? 'bMember' : 'aMember')

let serial = 0
/** A text no request has written before. */
export const fresh = (text: string): string => `${text}-${serial += 1}`

const make = async (fx: MultiOrgFixture, set: ObjectSet, route: string, body: unknown, pick: (data: any) => unknown): Promise<string> => {
  const id = pick((await made(fx, creatorOf(set), `${M}${route}`, body)).data)
  if (typeof id !== 'string' || !id) throw new Error(`preparing: POST ${route} gave no id`)
  return id
}

/** What a step of the preparation other than a POST has to answer. */
export async function changed(fx: MultiOrgFixture, actor: ActorKey, method: string, route: string, body?: unknown): Promise<any> {
  const reply = await fx.call(actor, method, route, { body })
  if (reply.status < 200 || reply.status >= 300) throw new Error(`preparing: ${method} ${route} -> ${reply.status} ${reply.text.slice(0, 300)}`)
  return reply.data
}

export const ownBase: Own = async (fx, set) => ({ base: await make(fx, set, '/bases', { name: 'spare' }, d => d.base.id) })
const ownField: Own = async (fx, set) =>
  ({ field: await make(fx, set, '/fields', { sheetId: idOf(fx, set, 'sheet'), name: fresh('spare'), type: 'string' }, d => d.field.id) })
const ownView: Own = async (fx, set) =>
  ({ view: await make(fx, set, '/views', { sheetId: idOf(fx, set, 'sheet'), name: fresh('spare'), type: 'grid' }, d => d.view.id) })
const ownRecord: Own = async (fx, set) => ({
  record: await make(fx, set, '/records', { sheetId: idOf(fx, set, 'sheet'), data: { [idOf(fx, set, 'field')]: 'spare' } }, d => d.record.id),
})
/** A sheet in this base with one field, one record and one view. */
export async function sheetIn(fx: MultiOrgFixture, set: ObjectSet, base: string): Promise<Record<string, string>> {
  const sheet = await make(fx, set, '/sheets', { baseId: base, name: fresh('spare') }, d => d.sheet.id)
  const field = await make(fx, set, '/fields', { sheetId: sheet, name: 'spare', type: 'string' }, d => d.field.id)
  const record = await make(fx, set, '/records', { sheetId: sheet, data: { [field]: 'spare' } }, d => d.record.id)
  const view = await make(fx, set, '/views', { sheetId: sheet, name: 'spare', type: 'grid' }, d => d.view.id)
  return { sheet, field, record, view }
}
/** One in the set's own base. */
export const ownSheet: Own = (fx, set) => sheetIn(fx, set, idOf(fx, set, 'base'))
/** Access is given to the set's administrator, whose id stands in the path. */
const toColleague = (own: Own): Own => async (fx, set) => ({ ...await own(fx, set), subjectType: 'user', subject: colleagueOf(fx, set) })

const named = (rows: Row[], sent: any): boolean => rows.some(row => row.name === sent.name)
const gone = (rows: Row[]): boolean => rows.length === 0
const renamed = (): unknown => ({ name: fresh('renamed-by-owner') })
/** Whether a record's cell of the set's field says this. */
const cell = (rows: Row[], objects: OrgObjects, value: unknown): boolean => rows.some(row => row.data?.[objects.ids.field!] === value)

const sheetRow = rowsOf('meta_sheets', 'id', 'sheet')
const fieldRow = rowsOf('meta_fields', 'id', 'field')
const viewRow = rowsOf('meta_views', 'id', 'view')
const recordRow = rowsOf('meta_records', 'id', 'record')
const recordsOfSheet = rowsOf('meta_records', 'sheet_id', 'sheet')
/** Rows whose name begins with the set's marker and this word: what a request that names no parent row would make. */
const namedAfterSet = (table: string, word: string): StateQuery => objects =>
  [[`SELECT to_jsonb(t) AS row FROM ${table} t WHERE starts_with(t.name, $1)`, `${objects.marker}-${word}`]]

const BASE_WRITES: Readonly<Record<string, SealedWrite>> = {
  // The one object of this request is the person the base is given to.
  [`POST ${M}/bases`]: write({
    objects: async (fx, set) => {
      const person = `person_${randomUUID()}`
      await fx.db.query(`INSERT INTO users (id, username, email, name, password_hash, role, is_admin, is_active, activation_status)
        VALUES ($1, $1, $2, $1, 'x', 'user', false, true, 'activated')`, [person, `${person}@s2a.test`])
      await fx.db.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [person, set === 'b' ? fx.orgs.b : fx.orgs.a])
      return { person }
    },
    state: rowsOf('meta_bases', 'owner_id', 'person'),
    body: (_fx, _set, objects) => ({ name: fresh('made-by-owner'), ownerId: objects.ids.person }),
    shows: named,
  }),
  [`PATCH ${M}/bases/:baseId`]: write({ state: rowsOf('meta_bases', 'id', 'base'), body: renamed, shows: named }),
  [`POST ${M}/bases/:baseId/history-audit-grants`]: write({
    objects: ownBase,
    state: rowsOf('meta_history_audit_grants', 'base_id', 'base'),
    body: (fx, set) => ({ subjectType: 'user', subjectId: colleagueOf(fx, set) }),
    shows: (rows, sent) => rows.some(row => row.subject_id === sent.subjectId),
  }),
  [`DELETE ${M}/bases/:baseId/history-audit-grants/:grantId`]: write({
    objects: async (fx, set) => {
      const { base } = await ownBase(fx, set)
      const body = { subjectType: 'user', subjectId: colleagueOf(fx, set) }
      return { base: base!, auditGrant: await make(fx, set, `/bases/${base}/history-audit-grants`, body, d => d.id) }
    },
    state: rowsOf('meta_history_audit_grants', 'id', 'auditGrant'),
    shows: rows => rows.some(row => row.revoked_at !== null),
  }),
  [`POST ${M}/templates`]: write({
    state: namedAfterSet('meta_multitable_custom_templates', 'kept'),
    body: (_fx, _set, objects) => ({ baseId: objects.ids.base, name: fresh(`${objects.marker}-kept`), visibility: 'tenant' }),
    shows: named,
  }),
  [`DELETE ${M}/templates/:templateId`]: write({
    objects: async (fx, set) => {
      const body = { baseId: idOf(fx, set, 'base'), name: fresh('spare'), visibility: 'tenant' }
      return { mtTemplate: await make(fx, set, '/templates', body, d => d.template.id) }
    },
    state: rowsOf('meta_multitable_custom_templates', 'id', 'mtTemplate'),
    shows: rows => gone(rows) || deleted(rows),
  }),
  [`POST ${M}/templates/:templateId/dry-run`]: write({
    state: rowsOf('meta_multitable_custom_templates', 'id', 'mtTemplate'),
    body: () => ({ baseName: 'tried-by-owner' }),
    answers: marker => `${marker}-sheet`,
  }),
  [`POST ${M}/templates/:templateId/install`]: write({
    state: namedAfterSet('meta_bases', 'installed'),
    body: (_fx, _set, objects) => ({ baseName: fresh(`${objects.marker}-installed`) }),
    shows: (rows, sent) => rows.some(row => row.name === sent.baseName),
  }),
}

const access = (accessLevel: string) => (): unknown => ({ accessLevel })

const SHEET_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/sheets`]: write({
    state: rowsOf('meta_sheets', 'base_id', 'base'),
    body: (_fx, _set, objects) => ({ baseId: objects.ids.base, name: fresh('added-by-owner') }),
    shows: named,
  }),
  [`PATCH ${M}/sheets/:sheetId`]: write({ state: sheetRow, body: renamed, shows: named }),
  [`DELETE ${M}/sheets/:sheetId`]: write({ objects: ownSheet, state: sheetRow, shows: deleted }),
  [`POST ${M}/sheets/:sheetId/restore`]: write({
    objects: async (fx, set) => {
      const own = await ownSheet(fx, set)
      await changed(fx, creatorOf(set), 'DELETE', `${M}/sheets/${own.sheet}`)
      return own
    },
    state: sheetRow,
    shows: rows => rows.some(row => row.deleted_at === null),
  }),
  [`PUT ${M}/sheets/:sheetId/conditional-rules`]: write({
    objects: ownSheet,
    state: sheetRow,
    body: (_fx, _set, objects) =>
      ({ rules: [{ id: 'kept-from-readers', fieldId: objects.ids.field, operator: 'eq', value: 'secret', effect: 'deny_read' }] }),
    shows: rows => JSON.stringify(rows).includes('kept-from-readers'),
  }),
  [`PUT ${M}/sheets/:sheetId/row-level-read-deny`]: write({
    objects: ownSheet,
    state: sheetRow,
    body: () => ({ enabled: true }),
    shows: rows => rows.some(row => row.row_level_read_permissions_enabled === true),
  }),
  [`PUT ${M}/sheets/:sheetId/permissions/:subjectType/:subjectId`]: write({
    objects: toColleague(ownSheet),
    state: rowsOf('spreadsheet_permissions', 'sheet_id', 'sheet'),
    body: access('read'),
    shows: (rows, _sent, _fx, objects) => rows.some(row => row.subject_id === objects.ids.subject),
  }),
  [`PUT ${M}/sheets/:sheetId/field-permissions/:fieldId/:subjectType/:subjectId`]: write({
    objects: toColleague(ownSheet),
    state: rowsOf('field_permissions', 'sheet_id', 'sheet'),
    body: () => ({ visible: false }),
    shows: (rows, _sent, _fx, { ids }) => rows.some(row => row.field_id === ids.field && row.subject_id === ids.subject && !row.visible),
  }),
  [`PUT ${M}/sheets/:sheetId/records/:recordId/permissions`]: write({
    objects: ownSheet,
    state: rowsOf('record_permissions', 'record_id', 'record'),
    body: (fx, set) => ({ subjectType: 'user', subjectId: colleagueOf(fx, set), accessLevel: 'read' }),
    shows: (rows, sent) => rows.some(row => row.subject_id === sent.subjectId && row.access_level === sent.accessLevel),
  }),
  [`DELETE ${M}/sheets/:sheetId/records/:recordId/permissions/:permissionId`]: write({
    objects: async (fx, set) => {
      const own = await ownSheet(fx, set)
      await changed(fx, creatorOf(set), 'PUT', `${M}/sheets/${own.sheet}/records/${own.record}/permissions`,
        { subjectType: 'user', subjectId: colleagueOf(fx, set), accessLevel: 'read' })
      return { ...own, recordPermission: await column(fx, 'SELECT id::text FROM record_permissions WHERE record_id = $1', [own.record]) as string }
    },
    state: rowsOf('record_permissions', 'id', 'recordPermission'),
    shows: gone,
  }),
  [`POST ${M}/sheets/:sheetId/import-xlsx`]: write({
    state: recordsOfSheet,
    body: async (_fx, _set, objects) => {
      const text = fresh('imported-by-owner')
      const book = buildXlsxBuffer(await import('xlsx') as unknown as XlsxModule, { headers: ['Column'], rows: [[text]] })
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(book)]), 'rows.xlsx')
      form.append('mapping', JSON.stringify({ 0: objects.ids.field }))
      return Object.assign(form, { text })
    },
    shows: (rows, sent, _fx, objects) => cell(rows, objects, sent.text),
  }),
}

/** The last change of the field's settings, as the history lists it. */
const lastConfigRevision = (fx: MultiOrgFixture, objects: OrgObjects): Promise<unknown> => column(fx,
  `SELECT id::text FROM meta_config_revisions WHERE entity_id = $1 AND action = 'update' ORDER BY created_at DESC LIMIT 1`, [objects.ids.field])
const renamedField: Own = async (fx, set) => {
  const own = await ownField(fx, set)
  await changed(fx, creatorOf(set), 'PATCH', `${M}/fields/${own.field}`, { name: fresh('spare-renamed') })
  return own
}
const conversion = async (fx: MultiOrgFixture, actor: ActorKey, field: string): Promise<Record<string, string>> => ({
  previewToken: (await made(fx, actor, `${M}/fields/${field}/retype-preview`, { targetType: 'select' })).data.previewToken as string,
  confirm: 'convert-field-type',
})

const FIELD_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/fields`]: write({
    state: rowsOf('meta_fields', 'sheet_id', 'sheet'),
    body: (_fx, _set, objects) => ({ sheetId: objects.ids.sheet, name: fresh('added-by-owner'), type: 'string' }),
    shows: named,
  }),
  [`PATCH ${M}/fields/:fieldId`]: write({ state: fieldRow, body: renamed, shows: named }),
  [`DELETE ${M}/fields/:fieldId`]: write({ objects: ownField, state: fieldRow, shows: gone }),
  [`POST ${M}/fields/:fieldId/retype-preview`]: write({
    objects: ownField, state: fieldRow, body: () => ({ targetType: 'select' }), answers: () => '"previewToken":"',
  }),
  [`POST ${M}/fields/:fieldId/retype-execute`]: write({
    objects: ownField,
    state: fieldRow,
    body: (fx, set, objects) => conversion(fx, insiderOf(set), objects.ids.field!),
    shows: rows => rows.some(row => row.type === 'select'),
  }),
  [`POST ${M}/fields/:fieldId/retype-undo`]: write({
    objects: async (fx, set) => {
      const field = (await ownField(fx, set)).field!
      const body = await conversion(fx, creatorOf(set), field)
      return { field, conversion: (await made(fx, creatorOf(set), `${M}/fields/${field}/retype-execute`, body)).data.convertRevisionId as string }
    },
    state: fieldRow,
    body: (_fx, _set, objects) => ({ convertRevisionId: objects.ids.conversion, confirm: 'undo-field-type-convert' }),
    shows: rows => rows.some(row => row.type === 'string'),
  }),
  [`POST ${M}/sheets/:sheetId/config-restore-preview`]: write({
    objects: renamedField,
    state: fieldRow,
    body: async (fx, _set, objects) => ({ revisionId: await lastConfigRevision(fx, objects) }),
    answers: () => '"previewToken":"',
  }),
  [`POST ${M}/sheets/:sheetId/config-restore-execute`]: write({
    objects: renamedField,
    state: fieldRow,
    body: async (fx, set, objects) => {
      const revisionId = await lastConfigRevision(fx, objects)
      const preview = await made(fx, insiderOf(set), `${M}/sheets/${objects.ids.sheet}/config-restore-preview`, { revisionId })
      return { revisionId, previewToken: preview.data.previewToken }
    },
    shows: rows => rows.some(row => !row.name.startsWith('spare-renamed')),
  }),
}

/** A record written twice: its first version can be brought back. */
const twoVersions: Own = async (fx, set) => {
  const own = await ownRecord(fx, set)
  const body = { sheetId: idOf(fx, set, 'sheet'), data: { [idOf(fx, set, 'field')]: 'second' } }
  await changed(fx, creatorOf(set), 'PATCH', `${M}/records/${own.record}`, body)
  return own
}
const deletedRecord: Own = async (fx, set) => {
  const own = await ownRecord(fx, set)
  await changed(fx, creatorOf(set), 'DELETE', `${M}/records/${own.record}`)
  return own
}
const recordPath = (objects: OrgObjects): string => `${M}/sheets/${objects.ids.sheet}/records/${objects.ids.record}`
const firstBack = (rows: Row[], _sent: any, _fx: MultiOrgFixture, objects: OrgObjects): boolean => cell(rows, objects, 'spare')

const RECORD_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/records`]: write({
    state: recordsOfSheet,
    body: (_fx, _set, objects) => ({ sheetId: objects.ids.sheet, data: { [objects.ids.field!]: fresh('written-by-owner') } }),
    shows: (rows, sent, _fx, objects) => cell(rows, objects, sent.data[objects.ids.field!]),
  }),
  [`PATCH ${M}/records/:recordId`]: write({
    state: recordRow,
    body: (_fx, _set, objects) => ({ sheetId: objects.ids.sheet, data: { [objects.ids.field!]: fresh('written-by-owner') } }),
    shows: (rows, sent, _fx, objects) => cell(rows, objects, sent.data[objects.ids.field!]),
  }),
  [`POST ${M}/patch`]: write({
    state: recordRow,
    body: (_fx, _set, { ids }) => ({ sheetId: ids.sheet, changes: [{ recordId: ids.record, fieldId: ids.field, value: fresh('patched-by-owner') }] }),
    shows: (rows, sent, _fx, objects) => cell(rows, objects, sent.changes[0].value),
  }),
  [`DELETE ${M}/records/:recordId`]: write({ objects: ownRecord, state: recordRow, shows: gone }),
  [`POST ${M}/records/:recordId/restore`]: write({ objects: deletedRecord, state: recordRow, shows: rows => rows.length === 1 }),
  [`POST ${M}/records/:recordId/duplicate`]: write({ objects: ownSheet, state: recordsOfSheet, shows: rows => rows.length === 2 }),
  [`POST ${M}/records/:recordId/lock`]: write({
    objects: ownRecord, state: recordRow, body: () => ({ locked: true }), shows: rows => rows.some(row => row.locked === true),
  }),
  [`POST ${M}/sheets/:sheetId/records/:recordId/restore`]: write({
    objects: twoVersions, state: recordRow, body: () => ({ targetVersion: 1, expectedVersion: 2 }), shows: firstBack,
  }),
  [`POST ${M}/sheets/:sheetId/records/:recordId/restore-preview`]: write({
    objects: twoVersions, state: recordRow, body: () => ({ targetVersion: 1 }), answers: () => '"previewIdentity":"',
  }),
  [`POST ${M}/sheets/:sheetId/records/:recordId/restore-execute`]: write({
    objects: twoVersions,
    state: recordRow,
    body: async (fx, set, objects) => {
      const preview = await made(fx, insiderOf(set), `${recordPath(objects)}/restore-preview`, { targetVersion: 1 })
      return { targetVersion: 1, expectedVersion: 2, previewIdentity: preview.data.previewIdentity }
    },
    shows: firstBack,
  }),
  [`POST ${M}/sheets/:sheetId/restore-batch-preview`]: write({
    objects: twoVersions,
    state: recordRow,
    body: (_fx, _set, objects) => ({ targetVersion: 1, recordIds: [objects.ids.record] }),
    answers: () => '"previewIdentity":"',
  }),
  [`POST ${M}/sheets/:sheetId/restore-batch-execute`]: write({
    objects: twoVersions,
    state: recordRow,
    body: async (fx, set, { ids }) => {
      const asked = { targetVersion: 1, recordIds: [ids.record!] }
      const preview = await made(fx, insiderOf(set), `${M}/sheets/${ids.sheet}/restore-batch-preview`, asked)
      return { ...asked, expectedVersions: { [ids.record!]: 2 }, previewIdentity: preview.data.previewIdentity }
    },
    shows: firstBack,
  }),
  [`POST ${M}/attachments`]: write({
    state: rowsOf('multitable_attachments', 'sheet_id', 'sheet'),
    body: (_fx, _set, objects) => attachmentForm(objects.ids.sheet!, `${fresh('sent-by-owner')}.txt`),
    shows: (rows, sent) => rows.some(row => row.original_name === (sent.get('file') as File).name),
  }),
  [`DELETE ${M}/attachments/:attachmentId`]: write({
    objects: ownAttachment, state: rowsOf('multitable_attachments', 'id', 'attachment'), shows: rows => gone(rows) || deleted(rows),
  }),
}

function attachmentForm(sheet: string, name: string): FormData {
  const form = new FormData()
  form.append('file', new Blob(['a file']), name)
  form.append('sheetId', sheet)
  return form
}
export async function ownAttachment(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  const form = attachmentForm(idOf(fx, set, 'sheet'), `${fx.objects[set].marker}-file.txt`)
  return { attachment: await make(fx, set, '/attachments', form, d => d.attachment.id) }
}

const personalConfigs = rowsOf('meta_view_personal_configs', 'view_id', 'view')
const sharedForm: Own = async (fx, set) => {
  const own = await ownView(fx, set)
  await changed(fx, creatorOf(set), 'PATCH', `${M}/sheets/${idOf(fx, set, 'sheet')}/views/${own.view}/form-share`, { enabled: true })
  // So that whether the token changed can be read off the rows.
  await fx.db.query(`UPDATE meta_views SET config = jsonb_set(config, '{publicForm,publicToken}', '"first-token"') WHERE id = $1`, [own.view])
  return own
}

const VIEW_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/views`]: write({
    state: rowsOf('meta_views', 'sheet_id', 'sheet'),
    body: (_fx, _set, objects) => ({ sheetId: objects.ids.sheet, name: fresh('added-by-owner'), type: 'grid' }),
    shows: named,
  }),
  [`PATCH ${M}/views/:viewId`]: write({ state: viewRow, body: renamed, shows: named }),
  [`DELETE ${M}/views/:viewId`]: write({ objects: ownView, state: viewRow, shows: gone }),
  [`PUT ${M}/views/:viewId/permissions/:subjectType/:subjectId`]: write({
    objects: toColleague(ownView),
    state: rowsOf('meta_view_permissions', 'view_id', 'view'),
    body: () => ({ permission: 'read' }),
    shows: (rows, _sent, _fx, objects) => rows.some(row => row.subject_id === objects.ids.subject),
  }),
  [`PUT ${M}/views/:viewId/personal-config`]: write({
    objects: ownView,
    state: personalConfigs,
    body: (_fx, _set, objects) => ({ config: { hiddenFieldIds: [objects.ids.field] } }),
    shows: (rows, _sent, fx) => rows.some(row => row.user_id === fx.users.aMember),
  }),
  [`DELETE ${M}/views/:viewId/personal-config`]: write({
    objects: async (fx, set) => {
      const own = await ownView(fx, set)
      await changed(fx, creatorOf(set), 'PUT', `${M}/views/${own.view}/personal-config`, { config: { hiddenFieldIds: [idOf(fx, set, 'field')] } })
      return own
    },
    state: personalConfigs,
    shows: gone,
  }),
  [`POST ${M}/views/:viewId/submit`]: write({
    state: recordsOfSheet,
    body: (_fx, _set, objects) => ({ data: { [objects.ids.field!]: fresh('submitted-by-owner') } }),
    shows: (rows, sent, _fx, objects) => cell(rows, objects, sent.data[objects.ids.field!]),
  }),
  [`PATCH ${M}/sheets/:sheetId/views/:viewId/form-share`]: write({
    objects: ownView, state: viewRow, body: () => ({ enabled: true }), shows: rows => rows.some(row => row.config?.publicForm?.enabled === true),
  }),
  [`POST ${M}/sheets/:sheetId/views/:viewId/form-share/regenerate`]: write({
    objects: sharedForm, state: viewRow, shows: rows => rows.some(row => row.config.publicForm.publicToken !== 'first-token'),
  }),
}

const chartOf = (objects: OrgObjects, name: string): Record<string, unknown> => ({
  name, type: 'bar', dataSource: { groupByFieldId: objects.ids.field, aggregation: { function: 'count' } }, display: {},
})
const ownChart: Own = async (fx, set) => ({
  chart: (await made(fx, creatorOf(set), `${M}/sheets/${idOf(fx, set, 'sheet')}/charts`, chartOf(fx.objects[set], 'spare'))).id as string,
})
const ownDashboard: Own = async (fx, set) =>
  ({ dashboard: (await made(fx, creatorOf(set), `${M}/sheets/${idOf(fx, set, 'sheet')}/dashboards`, { name: 'spare' })).id as string })

const CHART_WRITES: Readonly<Record<string, SealedWrite>> = {
  [`POST ${M}/sheets/:sheetId/charts`]: write({
    state: rowsOf('multitable_charts', 'sheet_id', 'sheet'), body: (_fx, _set, objects) => chartOf(objects, fresh('added-by-owner')), shows: named,
  }),
  [`PATCH ${M}/sheets/:sheetId/charts/:id`]: write({ state: rowsOf('multitable_charts', 'id', 'chart'), body: renamed, shows: named }),
  [`DELETE ${M}/sheets/:sheetId/charts/:id`]: write({ objects: ownChart, state: rowsOf('multitable_charts', 'id', 'chart'), shows: gone }),
  [`POST ${M}/sheets/:sheetId/charts/preview-data`]: write({
    objects: async (fx, set) => {
      const own = await ownSheet(fx, set)
      const body = { sheetId: own.sheet, data: { [own.field!]: `${fx.objects[set].marker}-counted` } }
      await changed(fx, creatorOf(set), 'PATCH', `${M}/records/${own.record}`, body)
      return own
    },
    state: recordsOfSheet,
    body: (_fx, _set, objects) => chartOf(objects, 'tried-by-owner'),
    answers: marker => `${marker}-counted`,
  }),
  [`POST ${M}/sheets/:sheetId/dashboards`]: write({
    state: rowsOf('multitable_dashboards', 'sheet_id', 'sheet'), body: () => ({ name: fresh('added-by-owner') }), shows: named,
  }),
  [`PATCH ${M}/sheets/:sheetId/dashboards/:id`]: write({ state: rowsOf('multitable_dashboards', 'id', 'dashboard'), body: renamed, shows: named }),
  [`DELETE ${M}/sheets/:sheetId/dashboards/:id`]: write({
    objects: ownDashboard, state: rowsOf('multitable_dashboards', 'id', 'dashboard'), shows: gone,
  }),
}

// ── Comments ─────────────────────────────────────────────────────────────────────────────────────────

const commentRow = rowsOf('meta_comments', 'id', 'comment')
const commentReads = rowsOf('meta_comment_reads', 'comment_id', 'comment')
const reactions = rowsOf('meta_comment_reactions', 'comment_id', 'comment')
const EMOJI = '👍'

/** A comment on the set's record, by the set's creator or, for one that is to be read, by the administrator, naming the creator. */
const ownComment = (by: 'creator' | 'colleague'): Own => async (fx, set) => {
  const author: ActorKey = by === 'creator' ? creatorOf(set) : set === 'b' ? 'bAdmin' : 'aAdmin'
  const body = {
    spreadsheetId: idOf(fx, set, 'sheet'), rowId: idOf(fx, set, 'record'), content: 'spare',
    ...(by === 'colleague' ? { mentions: [fx.users[creatorOf(set)]] } : {}),
  }
  return { comment: (await made(fx, author, '/api/comments', body)).data.comment.id as string }
}
const reacted: Own = async (fx, set) => {
  const own = await ownComment('creator')(fx, set)
  await made(fx, creatorOf(set), `/api/comments/${own.comment}/reactions`, { emoji: EMOJI })
  return own
}

/** Only its author may change a comment, so the caller becomes the author for the length of the request. */
const author: NonNullable<SealedWrite['seat']> = async (fx, actor, _set, _body, objects) => {
  const before = await column(fx, 'SELECT author_id FROM meta_comments WHERE id = $1', [objects.ids.comment])
  await fx.db.query('UPDATE meta_comments SET author_id = $2 WHERE id = $1', [objects.ids.comment, fx.users[actor]])
  return async () => { await fx.db.query('UPDATE meta_comments SET author_id = $2 WHERE id = $1', [objects.ids.comment, before]) }
}
/** The caller has reacted already: there is something of theirs to take back. */
const reactor: NonNullable<SealedWrite['seat']> = async (fx, actor, _set, _body, objects) => {
  const mine = [objects.ids.comment, fx.users[actor], EMOJI]
  await fx.db.query('INSERT INTO meta_comment_reactions (comment_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', mine)
  return async () => { await fx.db.query('DELETE FROM meta_comment_reactions WHERE comment_id = $1 AND user_id = $2 AND emoji = $3', mine) }
}
const readByOwner = (rows: Row[], _sent: any, fx: MultiOrgFixture): boolean => rows.some(row => row.user_id === fx.users.aMember)

const COMMENT_WRITES: Readonly<Record<string, SealedWrite>> = {
  'POST /api/comments': write({
    state: rowsOf('meta_comments', 'spreadsheet_id', 'sheet'),
    body: (_fx, _set, { ids }) => ({ spreadsheetId: ids.sheet, rowId: ids.record, content: fresh('said-by-owner') }),
    shows: (rows, sent) => rows.some(row => row.content === sent.content),
  }),
  'PATCH /api/comments/:commentId': write({
    objects: ownComment('creator'), state: commentRow, seat: author,
    body: () => ({ content: fresh('said-again-by-owner') }),
    shows: (rows, sent) => rows.some(row => row.content === sent.content),
  }),
  'DELETE /api/comments/:commentId': write({
    objects: ownComment('creator'), state: commentRow, seat: author, shows: gone,
  }),
  'POST /api/comments/:commentId/reactions': write({
    objects: ownComment('creator'), state: reactions, body: () => ({ emoji: EMOJI }), shows: readByOwner,
  }),
  'DELETE /api/comments/:commentId/reactions': write({
    objects: reacted, state: reactions, seat: reactor, body: () => ({ emoji: EMOJI }), shows: gone,
  }),
  'POST /api/comments/:commentId/read': write({ objects: ownComment('colleague'), state: commentReads, shows: readByOwner }),
  'POST /api/comments/:commentId/resolve': write({
    objects: ownComment('creator'), state: commentRow, shows: rows => rows.some(row => row.resolved === true),
  }),
  'POST /api/comments/mention-summary/mark-read': write({
    objects: ownComment('colleague'),
    state: together(commentReads, commentRow),
    body: (_fx, _set, objects) => ({ spreadsheetId: objects.ids.sheet }),
    shows: readByOwner,
  }),
  [`POST ${M}/:spreadsheetId/comments/mark-all-read`]: write({
    objects: ownComment('colleague'), state: together(commentReads, commentRow), shows: readByOwner,
  }),
  'POST /api/comments/summary': write({
    state: commentRow,
    body: (_fx, _set, { ids }) => ({ spreadsheetId: ids.sheet, rowIds: [ids.record] }),
    answers: () => '"unresolvedCount":',
  }),
}

export const MULTITABLE_WRITES: Readonly<Record<string, SealedWrite>> = withAliases({
  ...BASE_WRITES, ...SHEET_WRITES, ...FIELD_WRITES, ...RECORD_WRITES, ...VIEW_WRITES, ...CHART_WRITES, ...COMMENT_WRITES,
})
