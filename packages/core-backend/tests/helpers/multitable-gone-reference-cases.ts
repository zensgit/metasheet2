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
/** Deleting a field leaves the conditions inside a group alone. */
const groupedFilter = (fieldId: string) => ({
  conjunction: 'and', conditions: [{ conjunction: 'or', conditions: [{ fieldId, operator: 'is', value: 'x' }] }],
})

/** Settings outlive what they name: an id that is gone stays where it was stored, only one that is added is refused. */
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

  /** A sheet and its columns. The server gives the ids: a column that names others is told those before it. */
  async function makeSheet(columns: ReadonlyArray<readonly [type: string, property?: (...before: string[]) => unknown]>, baseId = get().objects.a.ids.base) {
    const { sheet: { id: sheet } } = await make('sheets', { name: randomUUID(), baseId })
    const ids: string[] = []
    for (const [type, property] of columns) {
      ids.push((await make('fields', { sheetId: sheet, name: `Column ${ids.length}`, type, property: property?.(...ids) })).field.id)
    }
    return { sheet: sheet as string, ids }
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

  it.each(modes)('a view whose settings name a deleted field ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
    const { sheet, ids: [gone, kept] } = await makeSheet([['string'], ['string']])
    const before = { columnWidths: { [gone]: 120, [kept]: 80 } }
    const after = { ...before, frozenLeftColumnIds: [kept, gone] }
    const filterInfo = groupedFilter(gone)
    const { view: { id: view } } = await make('views', { sheetId: sheet, name: 'View', type: 'form', filterInfo, config: before })
    const path = 'views/' + view, share = `sheets/${sheet}/views/${view}/form-share`
    check(await send('PATCH', path, { config: after }), false)
    await dropField(gone, foreign)
    const stored = () => row('SELECT name, filter_info, sort_info, config FROM meta_views WHERE id = $1', view)
    const untouched = await stored()
    expect(untouched).toMatchObject({ filter_info: filterInfo, config: after })

    check(await restore(sheet, view, 'update'), refused)
    expect.soft((await stored()).config).toEqual(refused ? after : before)
    check(await send('PATCH', path, { name: 'Renamed' }), refused)
    check(await send('PATCH', path, { sortInfo: { rules: [{ fieldId: kept, desc: true }] } }), refused)
    check(await send('PATCH', share, { enabled: true }), refused)
    check(await send('POST', share + '/regenerate'), refused)
    if (refused) expect.soft(await stored()).toEqual(untouched)
    else expect.soft(await stored()).toMatchObject({ name: 'Renamed', filter_info: filterInfo, config: before })
    if (strict) {
      await refusesMore(newField(), get().objects.b.ids.field!, id =>
        send('PATCH', path, { config: { columnWidths: { ...before.columnWidths, [id]: 90 } } }))
    }
    // The views of a copy name its own fields only.
    check(await copy(sheet), false, 201)

    check(await send('DELETE', path), false)
    check(await restore(sheet, view, 'delete'), refused)
    expect.soft(Boolean(await stored())).toBe(!refused)
  })

  it.each(modes)('a formula and a visibility rule that name a deleted field ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    vi.stubEnv('MULTITABLE_ENABLE_CONFIG_UNDELETE', 'true')
    const ruleOn = (fieldId: string) => ({ fieldId, operator: 'is_empty' })
    const { sheet, ids: [gone, kept, formula, shown] } = await makeSheet([
      ['number'], ['number'], ['formula', (first, second) => ({ expression: `={${first}}+{${second}}` })], ['string', first => ({ visibilityRule: ruleOn(first!) })],
    ])
    const visibilityRule = ruleOn(gone!)
    await dropField(gone, foreign)
    for (const id of [formula, shown]) {
      check(await send('PATCH', 'fields/' + id, { name: 'Renamed ' + id }), refused)
      check(await send('PATCH', 'fields/' + id, { order: 0 }), refused)
      check(await send('PATCH', 'fields/' + id, { takePlaceOf: kept }), refused)
    }
    expect.soft(await row('SELECT name, property FROM meta_fields WHERE id = $1', shown))
      .toEqual({ name: refused ? 'Column 3' : 'Renamed ' + shown, property: { visibilityRule } })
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
    const { sheet: linked, ids: [shown, filtered] } = await makeSheet([['string'], ['string']])
    const { sheet: other } = await makeSheet([])
    const counting = (linkedFieldId: string, fieldId: string) => ({
      linkedFieldId, targetFieldId: shown, aggregation: 'count', filters: [{ fieldId, operator: 'is', value: 'x' }],
    })
    const { sheet, ids: [link, otherLink, lookup, rollup, formula] } = await makeSheet([
      ['link', () => ({ foreignSheetId: linked })], ['link', () => ({ foreignSheetId: other })],
      ['lookup', first => ({ relatedLinkFieldId: first, lookUpTargetFieldId: shown })],
      ['rollup', first => counting(first!, filtered!)],
      ['formula', first => ({ expression: `=RELCOUNTIF("${first}","${filtered}","is","x")` })],
    ])
    const counted = (fieldId: string) => counting(link!, fieldId)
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
    const foreignBaseId = randomUUID()
    const makeBase = (org: string) => db.query("INSERT INTO meta_bases (id, name, org_id) VALUES ($1, 'Base', $2)", [foreignBaseId, org])
    await makeBase(orgs.a)
    const { sheet: foreignSheetId } = await makeSheet([], foreignBaseId)
    const property = { foreignSheetId, foreignBaseId }
    const { ids: [link] } = await makeSheet([['link', () => property]])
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
      name: refused ? 'Column 0' : 'Renamed', property: { ...property, limitSingleRecord: refused },
    })
    if (strict) await refusesMore(randomUUID(), get().objects.b.ids.sheet!, id => change(true, id))
  })

  it.each(modes)('read rules and personal settings that name deleted fields ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    vi.stubEnv('MULTITABLE_ENABLE_PERSONAL_VIEWS', 'true')
    const { sheet, ids: [own, shared, kept] } = await makeSheet([['string'], ['string'], ['string']])
    const { view: { id: view } } = await make('views', { sheetId: sheet, name: 'View', filterInfo: groupedFilter(shared!) })
    const saveRules = (...fields: string[]) => send('PUT', `sheets/${sheet}/conditional-rules`, {
      rules: fields.map(fieldId => ({ id: fieldId, fieldId, operator: 'isEmpty', effect: 'deny_read' })),
    })
    const saveOwn = (fieldOrder: string[], filterInfo?: unknown) =>
      send('PUT', `views/${view}/personal-config`, { config: { fieldOrder, filterInfo } })
    check(await saveRules(own), false)
    check(await saveOwn([own]), false)
    await dropField(own, foreign)
    await dropField(shared, foreign)
    check(await saveRules(own, kept), refused)
    // The interface starts the own filter of a person from that of the view.
    check(await saveOwn([own, kept], groupedFilter(shared)), refused)
    if (strict) {
      await refusesMore(newField(), get().objects.b.ids.field!, id => saveRules(own, id))
      await refusesMore(newField(), get().objects.b.ids.field!, id => saveOwn([own, id]))
    }
  })

  it.each(modes)('a rule whose fields and target sheet are gone ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    const { sheet: target, ids: [written] } = await makeSheet([['string']])
    const { sheet, ids: [watched] } = await makeSheet([['string']])
    const rules = `sheets/${sheet}/automations`
    const actionConfig = { sheetId: target, data: { [written!]: 'x' } }
    const { rule } = await make(rules, {
      name: 'Rule', triggerType: 'field.value_changed', triggerConfig: { fieldId: watched, condition: 'any' }, enabled: false,
      actionType: 'create_record', actionConfig,
    })
    // The older form of a rule that writes one field.
    const older = randomUUID()
    await get().db.query(`INSERT INTO automation_rules (id, sheet_id, name, trigger_type, action_type, action_config, enabled)
      VALUES ($1, $2, 'Older', 'record.created', 'update_field', $3, false)`, [older, sheet, { fieldId: watched, value: 'x' }])
    await dropField(watched, foreign)
    await dropSheet(target, foreign)
    const change = (body: unknown) => send('PATCH', `${rules}/${rule.id}`, body)
    check(await change({ name: 'Renamed' }), refused)
    check(await change({ enabled: true }), refused)
    check(await change({ triggerConfig: { fieldId: watched, condition: 'equals', value: 'x' } }), refused)
    check(await change({ actionConfig: { ...actionConfig, data: { [written]: 'y' } } }), refused)
    for (const body of [{ name: 'Renamed' }, { actionConfig: { fieldId: watched, value: 'y' } }]) {
      check(await send('PATCH', `${rules}/${older}`, body), refused)
    }
    if (strict) {
      const { sheet, field } = get().objects.b.ids
      await refusesMore(randomUUID(), sheet!, sheetId => change({ actionConfig: { ...actionConfig, sheetId } }))
      await refusesMore(newField(), field!, id => change({ actionConfig: { ...actionConfig, data: { [id]: 'x' } } }))
      await refusesMore(newField(), field!, fieldId => change({ triggerConfig: { fieldId, condition: 'any' } }))
    }
    if (strict && !refused) {
      for (const group of [randomUUID(), get().targets.group]) {
        const message = {
          actionType: 'send_dingtalk_person_message', actionConfig: { memberGroupIds: [group], titleTemplate: 'Title', bodyTemplate: 'Body' },
        }
        for (const reply of [await change(message), await send('POST', rules, { name: 'Message', triggerType: 'record.created', ...message })]) {
          expect.soft(reply, reply.text).toMatchObject({ status: 422, code: 'PRINCIPAL_NOT_IN_ORG' })
        }
      }
    }
    check(await change({ enabled: false }), false)
  })

  it.each(modes)('plugin fields and views installed again over a deleted field ($mode)', async ({ strict, foreign, refused }) => {
    setStrict(strict)
    const { ensureFields, ensureView } = await import('../../src/multitable/provisioning')
    const id = newField(), projectId = `${get().orgs.a}:${randomUUID()}`
    const { sheet: sheetId, ids: [gone] } = await makeSheet([['string']])
    const query = get().db.query.bind(get().db)
    const installField = (...fieldIds: string[]) => ensureFields({
      query, sheetId, overwriteMode: 'overwrite',
      fields: [{ id, name: 'Text', type: 'string', property: { filters: fieldIds.map(fieldId => ({ fieldId })) } }],
    })
    const installView = (...fieldOrder: string[]) => ensureView({
      query, sheetId, projectId, descriptor: { objectId: 'tasks', id: 'view', name: 'View', type: 'grid', config: { fieldOrder } },
    })
    for (const install of [installField, installView]) await install(gone)
    await dropField(gone, foreign)
    for (const install of [installField, installView]) {
      if (refused) await expect.soft(install(gone)).rejects.toMatchObject({ code: refusal.code })
      else await expect.soft(install(gone)).resolves.toBeDefined()
      if (strict && install === installField) {
        await expect.soft(install(gone, newField())).rejects.toMatchObject({ code: refusal.code })
      }
    }
    // The description of a view is the plugin's own code; after-sales names its fields there by their logical names.
    if (!refused) await expect.soft(installView('status', newField())).resolves.toBeDefined()
  })
}
