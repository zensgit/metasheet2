import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMultiOrgFixture, type MultiOrgFixture, type Reply } from '../helpers/multi-org-fixture'
import { elearningProjectionWallCases } from '../helpers/elearning-projection-wall-cases'
import { fieldWriterCases } from '../helpers/multitable-field-writer-cases'
import { goneReferenceCases } from '../helpers/multitable-gone-reference-cases'
import { mirrorWallCases } from '../helpers/multitable-mirror-wall-cases'
import { namedMeanwhile, newSheetWallCases } from '../helpers/multitable-new-sheet-wall-cases'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('DATABASE_URL required for the multitable reference wall')
const suite = baseUrl ? describe : describe.skip
const fieldId = () => 'fld_' + randomUUID()
const setStrict = (strict: boolean) => { mode.strict = strict }

suite('stored multitable references as a platform administrator', () => {
  let fx: MultiOrgFixture
  beforeAll(async () => {
    fx = await createMultiOrgFixture(baseUrl!)
    for (const key of ['a', 'b', 'mover'] as const) {
      await fx.db.query('UPDATE meta_bases SET org_id = $2 WHERE id = $1 AND org_id IS NULL', [
        fx.objects[key].ids.base, fx.orgs[key === 'b' ? 'b' : 'a'],
      ])
    }
  }, 600_000)
  afterAll(async () => { await fx?.close() }, 120_000)
  beforeEach(() => setStrict(true))
  afterEach(() => { vi.unstubAllEnvs() })

  const send = (method: string, path: string, body: unknown) => fx.call('aAdmin', method, '/api/multitable/' + path, { body })
  /** A field under its id, or under the name of its own it was asked for with: the server gives a new one its id. */
  const stored = async (idOrName: string) => (await fx.db.query('SELECT name, type, property, "order" FROM meta_fields WHERE $1 IN (id, name)', [idOrName])).rows[0]
  async function seedField(sheet: string, type: string, property: unknown) {
    const id = fieldId()
    await fx.db.query('INSERT INTO meta_fields (id, sheet_id, type, name, property, "order") VALUES ($1,$2,$3,$1,$4,1)', [id, sheet, type, property])
    return id
  }
  const dependencies = async (id: string) => (await fx.db.query(
    'SELECT depends_on_field_id AS field, depends_on_sheet_id AS sheet FROM formula_dependencies WHERE field_id = $1', [id],
  )).rows

  it.each(['link', 'patch', 'lookup', 'rollup'])('checks references before a %s configuration error', async kind => {
    const source = fx.objects.a.ids
    const target = fx.objects.b.ids
    const local = { foreignSheetId: source.sheet, foreignBaseId: source.base }
    const linkId = await seedField(source.sheet, 'link', local)
    const id = kind === 'patch' ? linkId : fieldId()
    const before = await stored(id)
    const submit = async (reference: string) => {
      const property = kind === 'lookup' ? { relatedLinkFieldId: reference, lookUpTargetFieldId: source.field }
        : kind === 'rollup' ? { linkedFieldId: linkId, targetFieldId: reference, aggregation: 'count' }
          : { ...local, foreignBaseId: reference }
      const reply = kind === 'patch' ? await send('PATCH', 'fields/' + id, { property })
        : await send('POST', 'fields', { name: id, sheetId: source.sheet, type: kind, property })
      expect(reply, reply.text).toMatchObject({ status: 422, code: 'CROSS_ORG_REFERENCE' })
      expect(await stored(id)).toEqual(before)
      return reply.text
    }
    const field = kind === 'lookup' || kind === 'rollup'
    expect(await submit(field ? target.field! : target.base!)).toBe(await submit(field ? fieldId() : randomUUID()))
  })

  describe.each([
    { strict: true, target: 'b', refused: true },
    { strict: true, target: 'mover', refused: false },
    { strict: false, target: 'b', refused: false },
  ] as const)('strict=$strict, target=$target', ({ strict, target, refused }) => {
    const source = () => fx.objects.a.ids
    const dest = () => fx.objects[target].ids
    const link = () => ({ foreignSheetId: dest().sheet, foreignBaseId: dest().base })
    beforeEach(() => setStrict(strict))

    function check(reply: Reply, success: number, blocked = refused) {
      if (blocked) {
        expect(reply.status, reply.text).toBe(422)
        expect(reply.data).toEqual({ ok: false, error: {
          code: 'CROSS_ORG_REFERENCE', message: 'The referenced object is not available in this organization',
        } })
      } else expect(reply.status, reply.text).toBe(success)
    }
    async function create(type: string, property: unknown, blocked = refused, principal = false) {
      const name = fieldId()
      const reply = await send('POST', 'fields', { name, sheetId: source().sheet, type, property })
      if (blocked && principal) {
        expect(reply, reply.text).toMatchObject({ status: 422, data: { ok: false, error: {
          code: 'PRINCIPAL_NOT_IN_ORG', message: 'A person or member group named here does not belong to this organization',
        } } })
      } else check(reply, 201, blocked)
      expect(Boolean(await stored(name))).toBe(!blocked)
      return blocked ? name : reply.data.data.field.id as string
    }

    it.each(['foreignSheetId', 'foreignDatasheetId', 'datasheetId'])('creates a link via %s', async key => {
      await create('link', { [key]: dest().sheet, foreignBaseId: dest().base })
    })

    it('checks aliases retained alongside the canonical link target', async () => {
      await create('link', { foreignSheetId: source().sheet, datasheetId: dest().sheet })
    })

    it('checks a base claim independently of a sheet id', async () => {
      await create('string', { foreignBaseId: dest().base })
    })

    it('checks the organization of button recipients', async () => {
      await create('string', { actionConfig: { userIds: [target === 'b' ? fx.users.bMember : fx.users.aMember] } }, refused, true)
    })

    it('checks a single recipient retained without an array', async () => {
      await create('string', { actionConfig: { userIds: target === 'b' ? fx.users.bMember : fx.users.aMember } }, refused, true)
    })

    it('checks the raw id when a property retains surrounding whitespace', async () => {
      await create('string', { foreignSheetId: ' ' + source().sheet }, strict)
    })

    it('rejects a missing group restriction only in strict mode', async () => {
      await create('person', { restrictToMemberGroupIds: [randomUUID()] }, strict, true)
    })

    it('checks a nested field', async () => {
      await create('string', { filters: [{ fieldId: dest().field }] })
    })

    it('checks the authoring view', async () => {
      await create('string', { assistantAuthoringViewId: dest().view })
    })

    it('refuses an absent authoring view only in strict mode', async () => {
      await create('string', { assistantAuthoringViewId: randomUUID() }, strict)
    })

    it.each(['lookup', 'rollup'])('checks the sheet a %s names beside that of its link', async type => {
      const id = await seedField(source().sheet, 'link', { foreignSheetId: source().sheet, foreignBaseId: source().base })
      const made = fieldId()
      const reply = await send('POST', 'fields', { name: made, sheetId: source().sheet, type, property: {
        linkFieldId: id, targetFieldId: source().field, aggregation: 'count', foreignSheetId: dest().sheet,
      } })
      // Inside the organization it is a mistake in the settings, and may be said as one.
      if (refused) check(reply, 0)
      else expect([reply.status, reply.code], reply.text).toEqual([400, 'VALIDATION_ERROR'])
      expect(await stored(made)).toBeUndefined()
    })

    it('a lookup stands on a link, and what a formula depends on beside its organization', async () => {
      const { assertFieldReferences } = await import('../../src/multitable/field-reference-wall')
      const { insertResolvedFormulaDependencies } = await import('../../src/multitable/formula-references')
      const query = fx.db.query.bind(fx.db)
      const lookup = (linkFieldId: string, stored?: unknown) =>
        assertFieldReferences(query, source().sheet!, 'lookup', { linkFieldId, targetFieldId: source().field }, { stored })
      // A text field is there and in the organization, and is no link.
      const noLink = lookup(source().field!)
      if (strict) await expect(noLink).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      else await noLink
      await lookup(source().field!, { linkFieldId: source().field, targetFieldId: source().field })

      const id = fieldId()
      const depend = insertResolvedFormulaDependencies(query, source().sheet!, id, [{ fieldId: dest().field!, sheetId: dest().sheet! }])
      if (refused) await expect(depend).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      else await depend
      expect(await dependencies(id)).toEqual(refused ? [] : [{ field: dest().field, sheet: dest().sheet }])
      await query('DELETE FROM formula_dependencies WHERE field_id = $1', [id])
    })

    it('refuses an absent link target only in strict mode', async () => {
      await create('link', { datasheetId: randomUUID() }, strict)
    })

    it.each(['rename', 'retype', 'retarget'])('checks the final property on %s', async change => {
      const old = change === 'retarget' ? { ...link(), foreignSheetId: randomUUID() } : link()
      const id = await seedField(source().sheet, change === 'retype' ? 'string' : 'link', old)
      const before = await stored(id)
      const patch = change === 'rename' ? { name: 'renamed' } : change === 'retype' ? { type: 'link' } : { property: link() }
      check(await send('PATCH', 'fields/' + id, patch), 200)
      const after = await stored(id)
      if (refused) expect(after).toEqual(before)
      else expect(after).toMatchObject({ type: 'link', property: link(), ...(change === 'rename' ? { name: 'renamed' } : {}) })
    })

    it('checks pre-existing inbound links even when they declare the new base', async () => {
      const { reply, sheetIds: [id] } = await namedMeanwhile(
        sheetId => seedField(dest().sheet, 'link', { datasheetId: sheetId, foreignBaseId: source().base }),
        () => send('POST', 'sheets', { name: 'New', baseId: source().base, seed: true }))
      check(reply, 200)
      expect((await fx.db.query('SELECT 1 FROM meta_sheets WHERE id = $1', [id])).rowCount).toBe(refused ? 0 : 1)
      const deps = await fx.db.query('SELECT depends_on_sheet_id FROM formula_dependencies WHERE sheet_id = $1', [id])
      expect(deps.rows).toEqual(refused ? [] : Array(2).fill({ depends_on_sheet_id: strict ? id : null }))
    })

    it('checks legacy string-encoded inbound links', async () => {
      const { reply, sheetIds: [id] } = await namedMeanwhile(
        sheetId => seedField(dest().sheet, 'link', JSON.stringify(JSON.stringify({ foreignSheetId: sheetId, foreignBaseId: source().base }))),
        () => send('POST', 'sheets', { name: 'New', baseId: source().base }))
      check(reply, 200)
      expect((await fx.db.query('SELECT 1 FROM meta_sheets WHERE id = $1', [id])).rowCount).toBe(refused ? 0 : 1)
    })

    it.each(['lookup', 'rollup'])('checks the %s link', async type => {
      const id = await seedField(source().sheet, 'link', link())
      const property = { sourceFieldId: id, lookupFieldId: dest().field, aggregation: 'count' }
      await create(type, property)
    })

    it.each(['lookup', 'rollup'])('checks the explicit %s sheet', async type => {
      const id = await seedField(source().sheet, 'link', link())
      await create(type, { linkedFieldId: id, targetFieldId: dest().field, aggregation: 'count', datasheetId: dest().sheet })
    })

    it('refuses an unresolved relation argument only in strict mode', async () => {
      const id = await seedField(source().sheet, 'link', link())
      await create('formula', { expression: `=RELVALUES("${id}","${fieldId()}","${fieldId()}","is",1)` }, strict)
    })

    it.each(['link', 'lookup', 'rollup'])('follows a braced %s field', async type => {
      const linkId = await seedField(source().sheet, 'link', link())
      const id = type === 'link' ? linkId : await seedField(source().sheet, type, {
        linkFieldId: linkId, targetFieldId: dest().field, aggregation: 'count',
      })
      await create('formula', { expression: `={${id}}` })
    })

    it('checks the foreign field even when the link is local', async () => {
      const id = await seedField(source().sheet, 'link', { foreignSheetId: source().sheet })
      await create('formula', { expression: `=RELLOOKUP("${id}","${dest().field}","${source().field}","is",1)` })
    })

    it('checks the sheet owning each braced field id', async () => {
      await create('formula', { expression: `={${dest().field}}+1` })
    })

    it('records the resolved local and foreign formula dependencies and replaces them on edit', async () => {
      const id = await seedField(source().sheet, 'link', link())
      const criteria = await seedField(dest().sheet, 'number', {})
      const local = source().field
      const expression = `=RELSUMIF("${id}","${dest().field}","${criteria}","is",{${local}})`
      const formula = await create('formula', { expression })
      const localDeps = [local, id].map(field => ({ field, sheet: strict ? source().sheet : null }))
      const remoteDeps = strict ? [dest().field, criteria].map(field => ({ field, sheet: dest().sheet })) : []
      const expected = refused ? [] : [...localDeps, ...remoteDeps]
      const actual = await dependencies(formula)
      expect(actual).toHaveLength(expected.length)
      expect(actual).toEqual(expect.arrayContaining(expected))
      if (!refused) {
        check(await send('PATCH', 'fields/' + formula, { property: { expression: `={${local}}+1` } }), 200)
        expect(await dependencies(formula)).toEqual([localDeps[0]])
      }
    })

    it('rechecks a changed formula and leaves the old dependencies on refusal', async () => {
      const local = source().field
      const id = await create('formula', { expression: `={${local}}` }, false)
      const before = await stored(id)
      const expression = `={${dest().field}}`
      check(await send('PATCH', 'fields/' + id, { property: { expression } }), 200)
      if (refused) expect(await stored(id)).toEqual(before)
      else expect((await stored(id)).property.expression).toBe(expression)
      expect(await dependencies(id)).toEqual([{
        field: refused ? local : dest().field, sheet: strict ? (refused ? source().sheet : dest().sheet) : null,
      }])
    })

    it('refuses an unresolved field id in a formula only in strict mode', async () => {
      const missing = fieldId()
      const id = await create('formula', { expression: `={${missing}}+1` }, strict)
      expect(await dependencies(id)).toEqual(strict ? [] : [{ field: missing, sheet: null }])
    })

    it.each(['undelete', 'revert'])('checks the configuration at %s execution', async kind => {
      const undelete = kind === 'undelete'
      vi.stubEnv(undelete ? 'MULTITABLE_ENABLE_CONFIG_UNDELETE' : 'MULTITABLE_ENABLE_FIELD_RETYPE_REVERT', 'true')
      const sheet = source().sheet
      const id = undelete ? fieldId() : await seedField(sheet, 'string', {})
      const before = undelete ? { type: 'link', property: link(), name: id, order: 0 } : { type: 'number', property: link() }
      const after = undelete ? null : { type: 'string', property: {} }
      const result = await fx.db.query(`INSERT INTO meta_config_revisions
        (sheet_id, entity_type, entity_id, action, before, after, changed_keys, actor_id)
        VALUES ($1,'field',$2,$3,$4,$5,$6,$7) RETURNING id`,
      [sheet, id, undelete ? 'delete' : 'update', before, after, Object.keys(before), fx.users.aAdmin])
      const revisionId = result.rows[0].id
      const path = 'sheets/' + sheet + '/config-restore-'
      const preview = await send('POST', path + 'preview', { revisionId })
      expect(preview.status, preview.text).toBe(200)
      const original = await stored(id)
      check(await send('POST', path + 'execute', {
        revisionId, previewToken: preview.data.data.previewToken, ...(undelete ? { confirm: 'undelete' } : {}),
      }), 200)
      if (refused) expect(await stored(id)).toEqual(original)
      else expect(await stored(id)).toMatchObject(before)
      expect((await fx.db.query('SELECT 1 FROM meta_config_revisions WHERE restored_from_id = $1', [revisionId])).rowCount).toBe(refused ? 0 : 1)
    })
  })

  fieldWriterCases(() => fx, setStrict)
  mirrorWallCases(() => fx, setStrict)
  newSheetWallCases(() => fx, setStrict)
  elearningProjectionWallCases(() => fx, setStrict)
  describe('references that outlive their target', () => goneReferenceCases(() => fx, setStrict))
})
