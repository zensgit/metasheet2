/**
 * Realtime editing is not offered on the sheets the system keeps for itself.
 *
 * Two parts. The first asks the question itself, over a scripted database: which sheets are not
 * offered, and what happens when a read fails. The second runs real connections against a real
 * adapter, sync service and bridge: who is told "not offered", who gets the refusal they always
 * got, and that nothing is opened or remembered for a subscriber that was told so.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'

import { isRealtimeEditingOfferedForRecord, isRealtimeEditingOfferedOnSheet } from '../../src/collab/yjs-sheet-offer'
import { deriveElearningProjectionSheetId, isElearningProjectionSheetIdCandidate } from '../../src/multitable/elearning-projection-constants'
import { SYSTEM_PEOPLE_SHEET_DESCRIPTION, SYSTEM_SHEET_KINDS } from '../../src/multitable/system-sheet-predicate'
import { until } from '../helpers/realtime-protection-harness'
import { RECORD, change, editor, sendUpdate, shared, stage, teardown, type Editor, type Stage } from '../helpers/yjs-realtime-stage'

type SheetRow = { system_kind?: string | null; description?: string | null }
type Database = {
  records: Map<string, unknown>
  sheets: Map<string, SheetRow>
  projected: Set<string>
  fails: Set<'record' | 'sheet' | 'projection'>
  reads: string[]
}
function database(): Database {
  return { records: new Map(), sheets: new Map(), projected: new Set(), fails: new Set(), reads: [] }
}
function queryOf(db: Database) {
  return async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    const key = String(params[0])
    if (/FROM meta_records\b/.test(sql)) {
      db.reads.push('record')
      if (db.fails.has('record')) throw new Error('read failed')
      return { rows: db.records.has(key) ? [{ sheet_id: db.records.get(key) }] : [] }
    }
    if (/FROM meta_sheets\b/.test(sql)) {
      db.reads.push('sheet')
      if (db.fails.has('sheet')) throw new Error('read failed')
      const row = db.sheets.get(key)
      return { rows: row ? [{ system_kind: row.system_kind ?? null, description: row.description ?? null }] : [] }
    }
    if (/FROM approval_record_projection\b/.test(sql)) {
      db.reads.push('projection')
      if (db.fails.has('projection')) throw new Error('read failed')
      return { rows: db.projected.has(key) ? [{ '?column?': 1 }] : [] }
    }
    throw new Error(`a read this test does not know: ${sql}`)
  }
}
function ordinary(): Database {
  const db = database()
  db.records.set('rec_1', 'sheet_1')
  db.sheets.set('sheet_1', { system_kind: null, description: 'a sheet of a user' })
  return db
}

describe('on which sheets realtime editing is offered', () => {
  it('an ordinary sheet is offered: the record, its sheet and the projection rows are read, in that order', async () => {
    const db = ordinary()
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1')).resolves.toBe(true)
    expect(db.reads).toEqual(['record', 'sheet', 'projection'])
  })

  it('never offers a private assignment result sheet or record, even before the snapshot exists', async () => {
    const db = ordinary()
    const suffix = 'a'.repeat(32)
    await expect(isRealtimeEditingOfferedOnSheet(queryOf(db), `sht_el_res_${suffix}`)).resolves.toBe(false)
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), `rec_el_res_${suffix}`)).resolves.toBe(false)
    expect(db.reads).toEqual([])
  })

  it('a sheet of every system kind is not offered', async () => {
    expect([...SYSTEM_SHEET_KINDS].sort()).toEqual([
      'approval_projection', 'elearning_assignment_results', 'elearning_projection', 'people_directory', 'stock_prep_overview',
    ])
    for (const kind of SYSTEM_SHEET_KINDS) {
      const db = ordinary()
      db.sheets.set('sheet_1', { system_kind: kind })
      await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1'), kind).resolves.toBe(false)
    }
  })

  it('a kind the server does not own changes nothing: the sheet is offered', async () => {
    const db = ordinary()
    db.sheets.set('sheet_1', { system_kind: 'made_up' })
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1')).resolves.toBe(true)
  })

  it('the people directory is not offered by its sentinel alone, without a kind', async () => {
    const db = ordinary()
    db.sheets.set('sheet_1', { system_kind: null, description: SYSTEM_PEOPLE_SHEET_DESCRIPTION })
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1')).resolves.toBe(false)
  })

  it('a sheet with an approval projection row is not offered, although no kind was ever stamped on it', async () => {
    const db = ordinary()
    db.projected.add('sheet_1')
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1')).resolves.toBe(false)
    expect(db.reads).toEqual(['record', 'sheet', 'projection'])
  })

  it('a sheet whose id has the form of a learning statistics projection sheet is not offered, and nothing more is read for it', async () => {
    const db = database()
    const sheetId = deriveElearningProjectionSheetId('org-1')
    expect(isElearningProjectionSheetIdCandidate(sheetId)).toBe(true)
    db.records.set('rec_1', sheetId)
    db.sheets.set(sheetId, { system_kind: null })
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1')).resolves.toBe(false)
    expect(db.reads).toEqual(['record'])
    await expect(isRealtimeEditingOfferedOnSheet(queryOf(db), sheetId)).resolves.toBe(false)
    expect(db.reads).toEqual(['record'])
  })

  it('an id the server makes for a sheet never has that form, and a caller that names such an id for a new sheet is refused', () => {
    // The server makes `<prefix>_<uuid>`: a uuid holds hexadecimal digits and hyphens only.
    for (let index = 0; index < 500; index += 1) {
      expect(isElearningProjectionSheetIdCandidate(`sheet_${randomUUID()}`.slice(0, 50))).toBe(false)
      expect(isElearningProjectionSheetIdCandidate(`sht_${randomUUID()}`)).toBe(false)
    }
    expect(/^[0-9a-f-]+$/.test(randomUUID())).toBe(true)
    const routes = readFileSync(join(__dirname, '../../src/routes/univer-meta.ts'), 'utf8')
    const created = routes.indexOf("const sheetId = parsed.data.id ?? buildId('sheet').slice(0, 50)")
    expect(created).toBeGreaterThan(-1)
    expect(routes.indexOf("const sheetId = parsed.data.id ?? buildId('sheet').slice(0, 50)", created + 1)).toBe(-1)
    const refusal = routes.slice(created, created + 1200)
    expect(refusal).toMatch(/isElearningProjectionSheetIdCandidate\(sheetId\)[\s\S]{0,200}return sendElearningProjectionIdentityForbidden\(res\)/)
    const copies = readFileSync(join(__dirname, '../../src/multitable/copy-sheet-service.ts'), 'utf8')
    expect(copies).toContain("const newSheetId = opts.newSheetId ?? mintId('sheet')")
    expect(copies).toContain('return `${prefix}_${randomUUID()}`.slice(0, 50)')
  })

  it('a record that is not found, or whose sheet cannot be named, is not offered', async () => {
    const db = ordinary()
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_gone')).resolves.toBe(false)
    db.records.set('rec_2', null)
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_2')).resolves.toBe(false)
    db.records.set('rec_3', '')
    await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_3')).resolves.toBe(false)
    expect(db.reads).toEqual(['record', 'record', 'record'])
  })

  it('a read that fails is thrown on, whichever of the three it is: it is never an answer', async () => {
    for (const failing of ['record', 'sheet', 'projection'] as const) {
      const db = ordinary()
      db.fails.add(failing)
      await expect(isRealtimeEditingOfferedForRecord(queryOf(db), 'rec_1'), failing).rejects.toThrow('read failed')
    }
  })
})

const stages: Stage[] = []
async function open(): Promise<Stage> {
  const s = await stage()
  stages.push(s)
  return s
}
afterEach(async () => {
  for (const s of stages.splice(0)) await teardown(s)
})

type Asked = { records: string[]; readsBefore: number[] }
function offering(s: Stage, answer: () => Promise<unknown>): Asked {
  const asked: Asked = { records: [], readsBefore: [] }
  s.adapter.setOfferChecker((async (recordId: string) => {
    asked.records.push(recordId)
    asked.readsBefore.push(s.world.permissionReads.length)
    return answer()
  }) as never)
  return asked
}
const answers = (target: Editor) => target.errors.map((error) => `${error.code}: ${error.message}`)
function strangerUpdate(): Uint8Array {
  const doc = new Y.Doc()
  const text = new Y.Text()
  text.insert(0, 'from outside')
  doc.getMap('fields').set('f1', text)
  return Y.encodeStateAsUpdate(doc)
}

describe('a subscription to a record on a sheet where realtime editing is not offered', () => {
  it('a reader is told NOT_OFFERED: no document is opened, no subscription is answered, and nothing is remembered for the connection', async () => {
    const s = await open()
    const asked = offering(s, async () => false)
    const reader = await editor(s, 'reader', { expectSubscribed: false })
    expect(answers(reader)).toEqual(['NOT_OFFERED: Realtime editing is not offered for this record'])
    expect(reader.subscribed).toEqual([])
    expect(reader.order).toEqual(['yjs:error'])
    expect(asked.records).toEqual([RECORD])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    expect(s.sync.generationOf(RECORD)).toBeUndefined()
    // A change sent afterwards is the change of a connection that is not subscribed.
    sendUpdate(reader, strangerUpdate())
    await until(() => reader.errors.length === 2)
    expect(reader.errors[1]).toMatchObject({ code: 'FORBIDDEN', message: 'Not subscribed' })
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
    expect(s.world.patches).toEqual([])
  })

  it('the read access of the subscriber is answered first: the question is asked after it', async () => {
    const s = await open()
    const asked = offering(s, async () => false)
    await editor(s, 'reader', { expectSubscribed: false })
    expect(asked.readsBefore).toEqual([1])
  })

  it('a user that may not read the record gets the refusal they always got, and the question is not asked for them', async () => {
    const s = await open()
    const asked = offering(s, async () => false)
    s.world.noReadUsers.add('outsider')
    const outsider = await editor(s, 'outsider', { expectSubscribed: false })
    expect(answers(outsider)).toEqual(['FORBIDDEN: No read access'])
    expect(asked.records).toEqual([])
  })

  it('a user that may not read every field gets the refusal they always got, and the question is not asked for them', async () => {
    const s = await open()
    const asked = offering(s, async () => false)
    s.world.maskedUsers.add('masked')
    const masked = await editor(s, 'masked', { expectSubscribed: false })
    expect(answers(masked)).toEqual(['FORBIDDEN: No read access'])
    expect(asked.records).toEqual([])
  })

  it('a user whose read access cannot be read gets the answer they always got, and the question is not asked for them', async () => {
    const s = await open()
    const asked = offering(s, async () => false)
    s.world.readFails = true
    const unknown = await editor(s, 'reader', { expectSubscribed: false })
    expect(answers(unknown)).toEqual(['NOT_FOUND: Record not found'])
    expect(asked.records).toEqual([])
  })

  it('a question that cannot be answered is answered as not offered', async () => {
    const s = await open()
    offering(s, async () => { throw new Error('read failed') })
    const reader = await editor(s, 'reader', { expectSubscribed: false })
    expect(answers(reader)).toEqual(['NOT_OFFERED: Realtime editing is not offered for this record'])
    expect(s.sync.getDoc(RECORD)).toBeUndefined()
  })

  it('only a plain yes is a yes', async () => {
    for (const answer of [undefined, null, 1, 'true', {}]) {
      const s = await open()
      offering(s, async () => answer)
      const reader = await editor(s, 'reader', { expectSubscribed: false })
      expect(answers(reader), String(answer)).toEqual(['NOT_OFFERED: Realtime editing is not offered for this record'])
    }
  })

  it('where it is offered the subscription goes on as before, and the question is asked once: not again for a change', async () => {
    const s = await open()
    const asked = offering(s, async () => true)
    const reader = await editor(s, 'reader')
    expect(reader.errors).toEqual([])
    expect(reader.subscribed).toHaveLength(1)
    expect(asked.records).toEqual([RECORD])
    sendUpdate(reader, change(reader, 'f1', 'typed'))
    await until(() => shared(s).f1 === 'typed')
    await until(() => s.world.patches.length === 1)
    expect(asked.records).toEqual([RECORD])
    expect(reader.errors).toEqual([])
  })

  it('one reader is told not offered while another connection is refused for itself: each gets its own answer', async () => {
    const s = await open()
    offering(s, async () => false)
    s.world.noReadUsers.add('outsider')
    const [reader, outsider] = await Promise.all([
      editor(s, 'reader', { expectSubscribed: false }),
      editor(s, 'outsider', { expectSubscribed: false }),
    ])
    expect(answers(reader)).toEqual(['NOT_OFFERED: Realtime editing is not offered for this record'])
    expect(answers(outsider)).toEqual(['FORBIDDEN: No read access'])
  })
})
