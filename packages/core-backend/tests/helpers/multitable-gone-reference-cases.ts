import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { MultiOrgFixture, Reply } from './multi-org-fixture'

const modes = [
  { mode: 'strict, gone', strict: true, foreign: false, refused: false },
  { mode: 'strict, now of another organization', strict: true, foreign: true, refused: true },
  { mode: 'compatibility, gone', strict: false, foreign: false, refused: false },
] as const
const refusal = { status: 422, code: 'CROSS_ORG_REFERENCE' }
const newField = () => 'fld_' + randomUUID()

/** The settings of a field outlive what they name: an id that is gone stays where it was stored, only one that is added is refused. */
export function goneReferenceCases(get: () => MultiOrgFixture, setStrict: (strict: boolean) => void) {
  const send = (method: string, path: string, body?: unknown) =>
    get().call('aAdmin', method, '/api/multitable/' + path, { body })
  const row = async (sql: string, ...params: unknown[]) => (await get().db.query(sql, params)).rows[0]
  const dependencies = async (id: string) => (await get().db.query(
    'SELECT depends_on_field_id AS field FROM formula_dependencies WHERE field_id = $1', [id],
  )).rows.map(dependency => dependency.field)

  function check(reply: Reply, refused: boolean, success = 200) {
    if (refused) expect.soft(reply, reply.text).toMatchObject(refusal)
    else expect.soft(reply.status, reply.text).toBe(success)
  }

  /** One id more than what was stored: an unknown one and one of the other organization get the same answer. */
  async function refusesMore(unknown: string, foreign: string, save: (id: string) => Promise<Reply>) {
    const reply = await save(unknown)
    check(reply, true)
    expect.soft((await save(foreign)).text).toBe(reply.text)
  }

  async function make(path: string, body: unknown) {
    const reply = await send('POST', path, body)
    expect(reply.status, reply.text).toBeLessThan(300)
    return reply.data.data
  }

  async function makeSheet(fields: ReadonlyArray<readonly [id: string, type: string, property?: unknown]>, baseId = get().objects.a.ids.base) {
    const id = randomUUID()
    await make('sheets', { id, name: id, baseId })
    for (const [field, type, property] of fields) await make('fields', { id: field, sheetId: id, name: field, type, property })
    return id
  }

  /** Afterwards the id names nothing, or a field of the other organization. */
  async function dropField(id: string, foreign: boolean) {
    check(await send('DELETE', 'fields/' + id), false)
    if (foreign) {
      await get().db.query("INSERT INTO meta_fields (id, sheet_id, name, type) VALUES ($1, $2, 'Other', 'string')",
        [id, get().objects.b.ids.sheet])
    }
  }

  /** The interface keeps the row of a deleted sheet; a sheet deleted by an earlier version has none. */
  async function dropSheet(id: string, foreign: boolean) {
    await get().db.query('DELETE FROM meta_sheets WHERE id = $1', [id])
    if (foreign) {
      await get().db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Other')", [id, get().objects.b.ids.base])
    }
  }

  const copy = (sheet: string) => send('POST', `sheets/${sheet}/copy`, { withData: false, permissionMode: 'inherit' })

  async function restore(sheet: string, entity: string, action: 'update' | 'delete') {
    const { id: revisionId } = await row(
      'SELECT id FROM meta_config_revisions WHERE sheet_id = $1 AND entity_id = $2 AND action = $3 ORDER BY created_at LIMIT 1',
      sheet, entity, action,
    )
    const path = `sheets/${sheet}/config-restore-`
    const preview = await send('POST', path + 'preview', { revisionId })
    expect(preview.status, preview.text).toBe(200)
    return send('POST', path + 'execute', {
      revisionId, previewToken: preview.data.data.previewToken, ...(action === 'delete' ? { confirm: 'undelete' } : {}),
    })
  }

  it.each(modes)('a formula and a visibility rule that name a deleted field ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
    const gone = newField(), kept = newField(), formula = newField(), shown = newField()
    const visibilityRule = { fieldId: gone, operator: 'is_empty' }
    const sheet = await makeSheet([
      [gone, 'number'], [kept, 'number'], [formula, 'formula', { expression: `={${gone}}+{${kept}}` }], [shown, 'string', { visibilityRule }],
    ])
    await dropField(gone, foreign)
    for (const id of [formula, shown]) {
      check(await send('PATCH', 'fields/' + id, { name: 'Renamed ' + id }), refused)
      check(await send('PATCH', 'fields/' + id, { order: 0 }), refused)
      check(await send('PATCH', 'fields/' + id, { takePlaceOf: kept }), refused)
    }
    expect.soft(await row('SELECT name, property FROM meta_fields WHERE id = $1', shown))
      .toEqual({ name: refused ? shown : 'Renamed ' + shown, property: { visibilityRule } })
    const change = (expression: string) => send('PATCH', 'fields/' + formula, { property: { expression } })
    check(await change(`={${gone}}+{${kept}}*2`), refused)
    if (strict && !refused) expect.soft(await dependencies(formula)).toEqual([kept])
    if (strict) await refusesMore(newField(), get().objects.b.ids.field!, id => change(`={${gone}}+{${id}}`))

    // A copy has no column for the deleted one, in either mode.
    expect.soft((await copy(sheet)).code).toBe('COPY_UNMAPPED_FIELD_REF')
    // A text field keeps the expression it had as a formula, and can become one again.
    check(await send('PATCH', 'fields/' + formula, { type: 'string' }), refused)
    check(await send('PATCH', 'fields/' + formula, { type: 'formula' }), refused)
    if (strict) {
      await refusesMore(newField(), get().objects.b.ids.field!, id =>
        send('PATCH', 'fields/' + shown, { property: { visibilityRule, expression: `={${id}}` } }))
    }

    check(await send('DELETE', 'fields/' + formula), false)
    // What was recorded for the field before it was deleted says nothing about the restored one.
    await get().db.query('DELETE FROM formula_dependencies WHERE field_id = $1', [formula])
    await get().db.query('INSERT INTO formula_dependencies (sheet_id, field_id, depends_on_field_id, depends_on_sheet_id) VALUES ($1, $2, $3, $1)',
      [sheet, formula, gone])
    check(await restore(sheet, formula, 'delete'), refused)
    expect.soft(Boolean(await row('SELECT 1 FROM meta_fields WHERE id = $1', formula))).toBe(!refused)
    if (strict && !refused) expect.soft(await dependencies(formula)).toEqual([kept])
  })

  // In compatibility mode every change of a lookup or rollup is refused while its link or target is missing.
  it.each(modes.filter(({ strict }) => strict))('a lookup, a rollup and a relation formula over deleted fields ($mode)', async ({ foreign, refused }) => {
    const shown = newField(), filtered = newField()
    const linked = await makeSheet([[shown, 'string'], [filtered, 'string']])
    const link = newField(), otherLink = newField(), lookup = newField(), rollup = newField(), formula = newField()
    const counted = (fieldId: string) => ({
      linkedFieldId: link, targetFieldId: shown, aggregation: 'count', filters: [{ fieldId, operator: 'is', value: 'x' }],
    })
    const sheet = await makeSheet([
      [link, 'link', { foreignSheetId: linked }], [otherLink, 'link', { foreignSheetId: await makeSheet([]) }],
      [lookup, 'lookup', { relatedLinkFieldId: link, lookUpTargetFieldId: shown }],
      [rollup, 'rollup', counted(filtered)],
      [formula, 'formula', { expression: `=RELCOUNTIF("${link}","${filtered}","is","x")` }],
    ])
    await make('views', { sheetId: sheet, name: 'View', config: { foreignSheetId: linked } })
    // A stored target is no target of another link.
    check(await send('PATCH', 'fields/' + lookup, { property: { relatedLinkFieldId: otherLink, lookUpTargetFieldId: shown } }), true)
    await dropField(shown, foreign)
    await dropField(filtered, foreign)
    for (const id of [lookup, rollup, formula]) {
      check(await send('PATCH', 'fields/' + id, { name: 'Renamed ' + id }), refused)
      check(await send('PATCH', 'fields/' + id, { takePlaceOf: link }), refused)
    }
    if (!refused) expect.soft(await dependencies(formula)).toEqual([link])
    for (const change of [
      (id: string) => send('PATCH', 'fields/' + rollup, { property: counted(id) }),
      (id: string) => send('PATCH', 'fields/' + lookup, { property: { relatedLinkFieldId: link, lookUpTargetFieldId: id } }),
    ]) await refusesMore(newField(), get().objects.b.ids.field!, change)

    // Nobody reads a relation formula over a missing field, and only a sheet that is read completely can be copied.
    check(await send('DELETE', 'fields/' + formula), false)
    check(await copy(sheet), refused, 201)
    if (!refused) {
      await dropSheet(linked, false)
      check(await send('PATCH', 'fields/' + lookup, { name: 'Without its sheet' }), false)
      await dropField(link, false)
      check(await send('PATCH', 'fields/' + lookup, { name: 'Without its link' }), false)
    }
  })

  it.each(modes)('a link whose sheet and base are gone ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    const { db, orgs } = get()
    const foreignBaseId = randomUUID(), link = newField()
    const makeBase = (org: string) => db.query("INSERT INTO meta_bases (id, name, org_id) VALUES ($1, 'Base', $2)", [foreignBaseId, org])
    await makeBase(orgs.a)
    const foreignSheetId = await makeSheet([], foreignBaseId)
    const property = { foreignSheetId, foreignBaseId }
    await makeSheet([[link, 'link', property]])
    const change = (limitSingleRecord: boolean, target = foreignSheetId) =>
      send('PATCH', 'fields/' + link, { property: { ...property, foreignSheetId: target, limitSingleRecord } })
    check(await send('DELETE', 'sheets/' + foreignSheetId), false)
    check(await change(true), false)

    await db.query('DELETE FROM meta_sheets WHERE id = $1', [foreignSheetId])
    await db.query('DELETE FROM meta_bases WHERE id = $1', [foreignBaseId])
    if (foreign) {
      await makeBase(orgs.b)
      await db.query("INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, 'Other')", [foreignSheetId, foreignBaseId])
    }
    check(await send('PATCH', 'fields/' + link, { name: 'Renamed' }), refused)
    check(await send('PATCH', 'fields/' + link, { order: 1 }), refused)
    check(await change(false), refused)
    expect.soft(await row('SELECT name, property FROM meta_fields WHERE id = $1', link)).toMatchObject({
      name: refused ? link : 'Renamed', property: { ...property, limitSingleRecord: refused },
    })
    if (strict) await refusesMore(randomUUID(), get().objects.b.ids.sheet!, id => change(true, id))
  })

  it.each(modes)('plugin fields installed again over a deleted field ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    const { ensureFields } = await import('../../src/multitable/provisioning')
    const gone = newField(), id = newField()
    const sheetId = await makeSheet([[gone, 'string']])
    const query = get().db.query.bind(get().db)
    const installField = (...fieldIds: string[]) => ensureFields({
      query, sheetId, overwriteMode: 'overwrite',
      fields: [{ id, name: 'Text', type: 'string', property: { filters: fieldIds.map(fieldId => ({ fieldId })) } }],
    })
    await installField(gone)
    await dropField(gone, foreign)
    if (refused) await expect.soft(installField(gone)).rejects.toMatchObject({ code: refusal.code })
    else await expect.soft(installField(gone)).resolves.toBeDefined()
    if (strict) await expect.soft(installField(gone, newField())).rejects.toMatchObject({ code: refusal.code })
  })
}
