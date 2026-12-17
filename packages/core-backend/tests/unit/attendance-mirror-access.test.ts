/**
 * AOI-13 (attendance org isolation) — the mirror identification module, src/multitable/attendance-mirror-access.ts.
 *
 *   A1  switch off (unset and every spelling that is not the exact literal): no statement.
 *   A2  switch on, no derived-shape id: no statement.
 *   A3  switch on, derived-shape ids: exactly one statement, a single SELECT on the registry, about the distinct
 *       ids, with the plugin name bound as the second parameter.
 *   A4  a well-formed row is a mirror of the organization in its project id.
 *   A5  a row whose sheet id is not the id derived from its project and object is unreadable.
 *   A6  any other row of the plugin (unknown object id, other suffix, empty organization, malformed) is unreadable.
 *   A7  a derived-shape id without a row is absent from the map; a row about an id that was not asked is ignored.
 *   A8  a registry error propagates (undefined table included).
 *   A9  readable only on exact equality with a non-empty session organization; no verdict means readable.
 *   A10 the restriction clears every `can*` key and keeps the rest.
 *   A11 the local id derivation equals the host's `getObjectSheetId`.
 *   A12 census against the attendance plugin source text: object ids, project suffix, provisioning call sites.
 *   A13 the suffix is matched exactly as stored: a project id that ends in another case of it is unreadable, for
 *       the organization named before it too.
 *
 * Mock query, no database.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { deriveCapabilities } from '../../src/multitable/access'
import {
  ATTENDANCE_MIRROR_OBJECT_IDS,
  ATTENDANCE_MIRROR_PLUGIN_NAME,
  ATTENDANCE_MIRROR_PROJECT_SUFFIX,
  ATTENDANCE_MIRROR_REGISTRY_SQL,
  classifyAttendanceMirrorRegistryRow,
  deriveAttendanceMirrorSheetId,
  isAttendanceMirrorFencedWithoutSession,
  isAttendanceMirrorReadable,
  isAttendanceMirrorSheetIdCandidate,
  loadAttendanceMirrorVerdicts,
  restrictAttendanceMirrorCapabilities,
  type AttendanceMirrorVerdict,
} from '../../src/multitable/attendance-mirror-access'
import { getObjectSheetId } from '../../src/multitable/provisioning'

const SWITCH = 'ATTENDANCE_SESSION_ORG_ENFORCE_V1'
const REGISTRY_STATEMENT =
  'SELECT sheet_id, project_id, object_id FROM plugin_multitable_object_registry WHERE sheet_id = ANY($1::text[]) AND plugin_name = $2'

const ORG_A = 'org-aoi13-a'
const ORG_B = 'org-aoi13-b'
const [CATALOG, RECORDS, SUMMARIES] = ['attendance_report_field_catalog', 'attendance_report_records', 'attendance_report_period_summaries']
const project = (orgId: string) => `${orgId}:attendance`
const mirrorRow = (orgId: string, objectId: string) => ({
  sheet_id: deriveAttendanceMirrorSheetId(project(orgId), objectId),
  project_id: project(orgId),
  object_id: objectId,
})

const priorSwitch = process.env[SWITCH]
function setSwitch(value: string | undefined): void {
  if (value === undefined) delete process.env[SWITCH]
  else process.env[SWITCH] = value
}
type Call = { sql: string; params: unknown[] }
function recordingQuery(rows: unknown[] = []) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params })
    return { rows }
  })
  return { query, calls }
}
const throwingQuery = vi.fn(async () => {
  throw new Error('the fence issued a statement it must not issue')
})
afterEach(() => {
  setSwitch(priorSwitch)
  // One shared mock: forget its calls, so a case that fails on a statement cannot fail the cases after it.
  throwingQuery.mockClear()
})

describe('AOI-13 mirror identification — switch and statement cost', () => {
  const OFF: Array<[string, string | undefined]> = [
    ['unset', undefined], ['empty', ''], ['leading blank', ' true'], ['trailing blank', 'true '],
    ['upper case', 'TRUE'], ['capitalized', 'True'], ['one', '1'], ['yes', 'yes'], ['false', 'false'],
  ]
  it.each(OFF)('A1 switch %s: no statement, an empty map, nothing fenced', async (_name, value) => {
    setSwitch(value)
    const mirror = mirrorRow(ORG_A, RECORDS).sheet_id
    const verdicts = await loadAttendanceMirrorVerdicts(throwingQuery, [mirror, 'sht_client'])
    expect(verdicts.size).toBe(0)
    expect(await isAttendanceMirrorFencedWithoutSession(throwingQuery, mirror)).toBe(false)
    expect(throwingQuery).not.toHaveBeenCalled()
  })

  it('A2 switch on, no derived-shape id: no statement', async () => {
    setSwitch('true')
    const ids = ['sht_client', 'sheet_short', 'sheet_0123456789ABCDEF01234567', 'sheet_0123456789abcdef012345678', '', 42, null, undefined]
    for (const id of ids) expect(isAttendanceMirrorSheetIdCandidate(id), String(id)).toBe(false)
    expect((await loadAttendanceMirrorVerdicts(throwingQuery, ids)).size).toBe(0)
    expect((await loadAttendanceMirrorVerdicts(throwingQuery, [])).size).toBe(0)
    expect(await isAttendanceMirrorFencedWithoutSession(throwingQuery, 'sht_client')).toBe(false)
    expect(throwingQuery).not.toHaveBeenCalled()
  })

  it('A3 switch on, derived-shape ids: one SELECT on the registry about the distinct ids, plugin name bound', async () => {
    setSwitch('true')
    const first = 'sheet_ffffffffffffffffffffffff'
    const second = 'sheet_000000000000000000000000'
    const { query, calls } = recordingQuery()
    await loadAttendanceMirrorVerdicts(query, [first, 'sht_client', second, first, 42, null])
    expect(calls).toHaveLength(1)
    expect(calls[0].sql).toBe(REGISTRY_STATEMENT)
    expect(ATTENDANCE_MIRROR_REGISTRY_SQL).toBe(REGISTRY_STATEMENT)
    // Distinct, sorted, derived-shape only; the plugin name is a bound parameter, not text.
    expect(calls[0].params).toEqual([[second, first], 'plugin-attendance'])
    expect(ATTENDANCE_MIRROR_PLUGIN_NAME).toBe('plugin-attendance')
    // Identification writes nothing and takes no lock.
    expect(calls[0].sql).toMatch(/^SELECT\b/)
    expect(calls[0].sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE|LOCK|JOIN)\b|FOR\s+(UPDATE|SHARE)|;/i)
  })
})

describe('AOI-13 mirror identification — classification', () => {
  it('A4 a well-formed row is a mirror of the organization in its project id (three objects, no trim, no folding)', async () => {
    expect([...ATTENDANCE_MIRROR_OBJECT_IDS]).toEqual([CATALOG, RECORDS, SUMMARIES])
    for (const objectId of ATTENDANCE_MIRROR_OBJECT_IDS) {
      expect(classifyAttendanceMirrorRegistryRow(mirrorRow(ORG_A, objectId))).toEqual({ kind: 'mirror', orgId: ORG_A })
    }
    // The organization is the project id minus the suffix, exactly as stored.
    for (const orgId of ['Org Mixed Case', ' padded ', 'nested:attendance', 'default']) {
      expect(classifyAttendanceMirrorRegistryRow(mirrorRow(orgId, RECORDS))).toEqual({ kind: 'mirror', orgId })
    }
    setSwitch('true')
    const rows = [mirrorRow(ORG_A, RECORDS), mirrorRow(ORG_B, CATALOG)]
    const { query } = recordingQuery(rows)
    const verdicts = await loadAttendanceMirrorVerdicts(query, rows.map((row) => row.sheet_id))
    expect(verdicts.get(rows[0].sheet_id)).toEqual({ kind: 'mirror', orgId: ORG_A })
    expect(verdicts.get(rows[1].sheet_id)).toEqual({ kind: 'mirror', orgId: ORG_B })
    expect(verdicts.size).toBe(2)
  })

  it('A5 a row whose sheet id is not the id derived from its project and object is unreadable', async () => {
    const elsewhere = deriveAttendanceMirrorSheetId(project(ORG_B), RECORDS)
    const mismatch = { sheet_id: elsewhere, project_id: project(ORG_A), object_id: RECORDS }
    expect(classifyAttendanceMirrorRegistryRow(mismatch)).toEqual({ kind: 'unreadable' })
    // Same project, the id of another of its objects.
    expect(classifyAttendanceMirrorRegistryRow({ ...mirrorRow(ORG_A, RECORDS), sheet_id: mirrorRow(ORG_A, CATALOG).sheet_id }))
      .toEqual({ kind: 'unreadable' })
    setSwitch('true')
    const { query } = recordingQuery([mismatch])
    const verdicts = await loadAttendanceMirrorVerdicts(query, [elsewhere])
    expect(verdicts.get(elsewhere)).toEqual({ kind: 'unreadable' })
    expect(await isAttendanceMirrorFencedWithoutSession(query, elsewhere)).toBe(true)
  })

  it('A6 any other row of the plugin is unreadable: each condition failing alone', () => {
    // Each row satisfies every other condition, so exactly one check decides.
    const unknownObject = 'attendance_report_future_object'
    const rows: Array<[string, unknown]> = [
      ['unknown object id', { sheet_id: deriveAttendanceMirrorSheetId(project(ORG_A), unknownObject), project_id: project(ORG_A), object_id: unknownObject }],
      ['other suffix', { sheet_id: deriveAttendanceMirrorSheetId(`${ORG_A}:other`, RECORDS), project_id: `${ORG_A}:other`, object_id: RECORDS }],
      ['suffix as a prefix only', { sheet_id: deriveAttendanceMirrorSheetId(`${ORG_A}:attendance:more`, RECORDS), project_id: `${ORG_A}:attendance:more`, object_id: RECORDS }],
      ['no suffix', { sheet_id: deriveAttendanceMirrorSheetId(ORG_A, RECORDS), project_id: ORG_A, object_id: RECORDS }],
      ['empty organization', { sheet_id: deriveAttendanceMirrorSheetId(':attendance', RECORDS), project_id: ':attendance', object_id: RECORDS }],
      ['object id in another case', { sheet_id: deriveAttendanceMirrorSheetId(project(ORG_A), RECORDS.toUpperCase()), project_id: project(ORG_A), object_id: RECORDS.toUpperCase() }],
      ['project id missing', { sheet_id: mirrorRow(ORG_A, RECORDS).sheet_id, object_id: RECORDS }],
      ['object id missing', { sheet_id: mirrorRow(ORG_A, RECORDS).sheet_id, project_id: project(ORG_A) }],
      ['sheet id missing', { project_id: project(ORG_A), object_id: RECORDS }],
      ['null row', null],
      ['not an object', 'row'],
    ]
    for (const [name, row] of rows) {
      expect(classifyAttendanceMirrorRegistryRow(row), name).toEqual({ kind: 'unreadable' })
    }
  })

  it('A7 a derived-shape id without a row is absent from the map; a row about an id that was not asked is ignored', async () => {
    setSwitch('true')
    const asked = mirrorRow(ORG_A, RECORDS)
    const withoutRow = 'sheet_0123456789abcdef01234567'
    const notAsked = mirrorRow(ORG_B, RECORDS)
    const { query, calls } = recordingQuery([asked, notAsked, { sheet_id: 42 }, null])
    const verdicts = await loadAttendanceMirrorVerdicts(query, [asked.sheet_id, withoutRow])
    expect(calls).toHaveLength(1)
    expect([...verdicts.keys()]).toEqual([asked.sheet_id])
    expect(verdicts.has(withoutRow)).toBe(false)
    expect(verdicts.has(notAsked.sheet_id)).toBe(false)
    expect(isAttendanceMirrorReadable(verdicts.get(withoutRow), undefined)).toBe(true)
    const none = recordingQuery([])
    expect(await isAttendanceMirrorFencedWithoutSession(none.query, withoutRow)).toBe(false)
    expect(none.calls).toHaveLength(1)
  })

  it('A8 a registry error propagates: undefined table and a generic failure', async () => {
    setSwitch('true')
    const sheetId = mirrorRow(ORG_A, RECORDS).sheet_id
    const undefinedTable = Object.assign(new Error('relation "plugin_multitable_object_registry" does not exist'), { code: '42P01' })
    const generic = new Error('connection terminated')
    for (const failure of [undefinedTable, generic]) {
      const query = vi.fn(async () => {
        throw failure
      })
      await expect(loadAttendanceMirrorVerdicts(query, [sheetId])).rejects.toBe(failure)
      await expect(isAttendanceMirrorFencedWithoutSession(query, sheetId)).rejects.toBe(failure)
      expect(query).toHaveBeenCalledTimes(2)
    }
  })

  it('A13 the suffix is matched exactly as stored: a project id that ends in another case of it is unreadable', async () => {
    setSwitch('true')
    for (const suffix of [':ATTENDANCE', ':Attendance', ':attendancE']) {
      const projectId = `${ORG_A}${suffix}`
      // Well formed in every OTHER respect: a known object, at the very id this project id and this object derive.
      // So the suffix check alone decides; a check that folded the case first would call the row a mirror of A.
      const row = { sheet_id: deriveAttendanceMirrorSheetId(projectId, RECORDS), project_id: projectId, object_id: RECORDS }
      expect(projectId.toLowerCase(), suffix).toBe(project(ORG_A))
      expect(projectId, suffix).not.toBe(project(ORG_A))
      expect(row.sheet_id, suffix).not.toBe(mirrorRow(ORG_A, RECORDS).sheet_id)
      expect(classifyAttendanceMirrorRegistryRow(row), suffix).toEqual({ kind: 'unreadable' })

      const { query, calls } = recordingQuery([row])
      const verdict = (await loadAttendanceMirrorVerdicts(query, [row.sheet_id])).get(row.sheet_id)
      expect(calls, suffix).toHaveLength(1)
      expect(verdict, suffix).toEqual({ kind: 'unreadable' })
      // Unreadable for everyone, the organization named before the suffix included, and fenced without a session.
      for (const sessionOrgId of [ORG_A, ORG_A.toUpperCase(), ORG_B, undefined]) {
        expect(isAttendanceMirrorReadable(verdict, sessionOrgId), `${suffix} ${sessionOrgId}`).toBe(false)
      }
      expect(await isAttendanceMirrorFencedWithoutSession(query, row.sheet_id), suffix).toBe(true)
    }
    // Control: the same organization and object under the suffix as the plugin writes it.
    const exact = classifyAttendanceMirrorRegistryRow(mirrorRow(ORG_A, RECORDS))
    expect(exact).toEqual({ kind: 'mirror', orgId: ORG_A })
    expect(isAttendanceMirrorReadable(exact, ORG_A)).toBe(true)
  })
})

describe('AOI-13 mirror identification — the readability test and the restriction', () => {
  it('A9 readable only on exact equality with a non-empty session organization', () => {
    const mirror: AttendanceMirrorVerdict = { kind: 'mirror', orgId: ORG_A }
    expect(isAttendanceMirrorReadable(mirror, ORG_A)).toBe(true)
    const refused: Array<[string, unknown]> = [
      ['another organization', ORG_B], ['no session organization', undefined], ['empty', ''], ['null', null],
      ['upper case', ORG_A.toUpperCase()], ['leading blank', ` ${ORG_A}`], ['trailing blank', `${ORG_A} `],
      ['a prefix', ORG_A.slice(0, -1)], ['a longer value', `${ORG_A}x`], ['not a string', 7], ['an object', { toString: () => ORG_A }],
    ]
    for (const [name, sessionOrgId] of refused) {
      expect(isAttendanceMirrorReadable(mirror, sessionOrgId as string | undefined), name).toBe(false)
    }
    // An empty organization never matches, not even an empty session value.
    expect(isAttendanceMirrorReadable({ kind: 'mirror', orgId: '' }, '')).toBe(false)
    // Unreadable is unreadable for everyone.
    for (const sessionOrgId of [ORG_A, ORG_B, undefined, '']) {
      expect(isAttendanceMirrorReadable({ kind: 'unreadable' }, sessionOrgId)).toBe(false)
    }
    // No verdict: not a mirror, the fence does not apply.
    for (const sessionOrgId of [ORG_A, undefined, '']) {
      expect(isAttendanceMirrorReadable(undefined, sessionOrgId)).toBe(true)
    }
  })

  it('A10 the restriction clears every can* key, keeps the rest and does not touch its input', () => {
    const full = deriveCapabilities(['multitable:admin'], true)
    const canKeys = Object.keys(full).filter((key) => key.startsWith('can'))
    expect(canKeys.length).toBeGreaterThanOrEqual(12)
    for (const key of canKeys) expect(full[key as keyof typeof full], key).toBe(true)
    const restricted = restrictAttendanceMirrorCapabilities(full)
    expect(restricted).not.toBe(full)
    expect(Object.keys(restricted).sort()).toEqual(Object.keys(full).sort())
    for (const key of Object.keys(restricted)) expect(restricted[key as keyof typeof restricted], key).toBe(false)
    for (const key of canKeys) expect(full[key as keyof typeof full], `input ${key}`).toBe(true)

    // A capability added later is denied by default; a key that is not a capability is kept as it is.
    const extended = { ...full, canDoSomethingNew: true, note: 'kept', isAdminRole: true, scanned: true }
    const restrictedExtended = restrictAttendanceMirrorCapabilities(extended)
    expect(restrictedExtended.canDoSomethingNew).toBe(false)
    expect(restrictedExtended.canRead).toBe(false)
    expect(restrictedExtended.note).toBe('kept')
    expect(restrictedExtended.isAdminRole).toBe(true)
    expect(restrictedExtended.scanned).toBe(true)
  })

  it('A11 the local id derivation equals the host derivation and always yields a candidate id', () => {
    const orgs = [ORG_A, ORG_B, 'default', 'Org Mixed Case', ' padded ', 'nested:attendance', '组织', '']
    for (const orgId of orgs) {
      for (const objectId of [...ATTENDANCE_MIRROR_OBJECT_IDS, 'another_object']) {
        const derived = deriveAttendanceMirrorSheetId(project(orgId), objectId)
        expect(derived, `${orgId} ${objectId}`).toBe(getObjectSheetId(project(orgId), objectId))
        expect(isAttendanceMirrorSheetIdCandidate(derived)).toBe(true)
      }
    }
    // Distinct inputs, distinct ids: the separator is part of the hashed text.
    expect(deriveAttendanceMirrorSheetId('a:attendance', 'b')).not.toBe(deriveAttendanceMirrorSheetId('a', 'attendance:b:'))
    expect(deriveAttendanceMirrorSheetId(project(ORG_A), RECORDS)).toMatch(/^sheet_[0-9a-f]{24}$/)
  })
})

describe('AOI-13 mirror identification — census against the attendance plugin source', () => {
  const pluginRoot = join(__dirname, '..', '..', '..', '..', 'plugins', 'plugin-attendance')
  const read = (file: string) => readFileSync(join(pluginRoot, file), 'utf8').replace(/\r\n/g, '\n')
  const libSources = (directory: string): string[] =>
    readdirSync(join(pluginRoot, directory), { withFileTypes: true }).flatMap((entry) => {
      const relative = `${directory}/${entry.name}`
      if (entry.isDirectory()) return libSources(relative)
      return /\.(?:c|m)?js$/.test(entry.name) ? [relative] : []
    })

  it('A12 the plugin provisions exactly these objects, under this project suffix and plugin name, at five call sites', () => {
    const index = read('index.cjs')
    const declared = [...index.matchAll(/^const ([A-Z0-9_]+_OBJECT_ID) = '([^']+)'$/gm)].map((match) => match[2])
    expect(declared).toHaveLength(3)
    expect([...declared].sort()).toEqual([...ATTENDANCE_MIRROR_OBJECT_IDS].sort())
    // No object id constant is declared in any other form or file.
    expect(index.match(/\b[A-Z0-9_]+_OBJECT_ID\s*=(?!=)/g)).toHaveLength(3)

    const helper = /\nfunction getAttendanceReportFieldProjectId\(orgId\) \{\n([\s\S]*?)\n\}\n/.exec(index)
    expect(helper).not.toBeNull()
    const body = helper![1].trim()
    expect(body.startsWith('return `${')).toBe(true)
    expect(body.endsWith(`}${ATTENDANCE_MIRROR_PROJECT_SUFFIX}\``)).toBe(true)
    expect(ATTENDANCE_MIRROR_PROJECT_SUFFIX).toBe(':attendance')

    expect(index.split('ensureObject(').length - 1).toBe(5)
    const lib = libSources('lib')
    expect(lib.length).toBeGreaterThan(0)
    for (const file of lib) {
      const source = read(file)
      expect(source.includes('ensureObject('), file).toBe(false)
      expect(/\b[A-Z0-9_]+_OBJECT_ID\s*=(?!=)/.test(source), file).toBe(false)
    }

    expect(JSON.parse(read('plugin.json')).name).toBe(ATTENDANCE_MIRROR_PLUGIN_NAME)
  })
})
