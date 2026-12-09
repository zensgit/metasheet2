/**
 * What happened to a record between two of its versions, as it is read for a write that finds
 * another version than it expects. Scripted database; nothing connects.
 */
import { describe, expect, it } from 'vitest'

import {
  RECORD_VERSION_RANGE_MARKERS_SQL,
  RECORD_VERSION_RANGE_REVISIONS_SQL,
  readRecordVersionRange,
} from '../../src/multitable/record-version-range'

type Statement = { sql: string; params: unknown[] }
function database(answers: { revisions?: unknown[]; markers?: unknown[]; markerTable: boolean; fail?: 'revisions' | 'markers' }) {
  const statements: Statement[] = []
  const query = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params })
    if (sql === RECORD_VERSION_RANGE_REVISIONS_SQL) {
      if (answers.fail === 'revisions') throw new Error('read failed')
      return { rows: answers.revisions ?? [] }
    }
    if (sql.includes('information_schema.tables')) return { rows: answers.markerTable ? [{ present: 1 }] : [] }
    if (sql === RECORD_VERSION_RANGE_MARKERS_SQL) {
      if (answers.fail === 'markers') throw new Error('read failed')
      return { rows: answers.markers ?? [] }
    }
    throw new Error(`a statement this test does not know: ${sql}`)
  }
  return { statements, query }
}
const INPUT = { sheetId: 'sheet-1', recordId: 'rec-1', afterVersion: 3, uptoVersion: 6 }

describe('the revisions and version markers of a range of versions of one record', () => {
  // First in the file: the probe of the marker table remembers a table it has seen.
  it('the marker table is not there: the revisions are read, the table is probed, no marker statement is sent, and there are no markers', async () => {
    const db = database({ markerTable: false, revisions: [{ version: 4, action: 'update', source: 'automation', changed_field_ids: ['f1'] }] })
    const range = await readRecordVersionRange(db.query, INPUT)
    expect(range).toEqual({ revisions: [{ version: 4, action: 'update', source: 'automation', changedFieldIds: ['f1'] }], markers: [] })
    expect(db.statements.map((statement) => statement.sql === RECORD_VERSION_RANGE_MARKERS_SQL)).toEqual([false, false])
    expect(db.statements[1].sql).toContain("table_name = 'meta_record_version_markers'")
  })

  it('reads every version after the first bound up to and including the second, of this record and sheet, in order, without a lock', async () => {
    const db = database({
      markerTable: true,
      revisions: [
        { version: '4', action: 'update', source: 'automation', changed_field_ids: ['f1', 'f2'] },
        { version: 6, action: 'delete', source: 'rest', changed_field_ids: null },
      ],
      markers: [{ version: '5', kind: 'lock' }],
    })
    const range = await readRecordVersionRange(db.query, INPUT)
    expect(range).toEqual({
      revisions: [
        { version: 4, action: 'update', source: 'automation', changedFieldIds: ['f1', 'f2'] },
        { version: 6, action: 'delete', source: 'rest', changedFieldIds: [] },
      ],
      markers: [{ version: 5, kind: 'lock' }],
    })
    const revisions = db.statements.find((statement) => statement.sql === RECORD_VERSION_RANGE_REVISIONS_SQL)
    const markers = db.statements.find((statement) => statement.sql === RECORD_VERSION_RANGE_MARKERS_SQL)
    expect(revisions?.params).toEqual(['sheet-1', 'rec-1', 3, 6])
    expect(markers?.params).toEqual(['sheet-1', 'rec-1', 3, 6])
    for (const sql of [RECORD_VERSION_RANGE_REVISIONS_SQL, RECORD_VERSION_RANGE_MARKERS_SQL]) {
      const text = sql.replace(/\s+/g, ' ')
      expect(text).toContain('WHERE sheet_id = $1 AND record_id = $2 AND version > $3 AND version <= $4 ORDER BY version ASC')
      expect(text).not.toMatch(/FOR (UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)/i)
    }
    expect(RECORD_VERSION_RANGE_REVISIONS_SQL.replace(/\s+/g, ' ')).toContain('SELECT version, action, source, changed_field_ids FROM meta_record_revisions')
    expect(RECORD_VERSION_RANGE_MARKERS_SQL.replace(/\s+/g, ' ')).toContain('SELECT version, kind FROM meta_record_version_markers')
  })

  it('an empty range and a range that runs backwards send no statement', async () => {
    for (const [afterVersion, uptoVersion] of [[5, 5], [8, 5]]) {
      const db = database({ markerTable: true })
      await expect(readRecordVersionRange(db.query, { ...INPUT, afterVersion, uptoVersion })).resolves.toEqual({ revisions: [], markers: [] })
      expect(db.statements).toEqual([])
    }
  })

  it('a read that fails is thrown on: it is never an empty range', async () => {
    await expect(readRecordVersionRange(database({ markerTable: true, fail: 'revisions' }).query, INPUT)).rejects.toThrow('read failed')
    await expect(readRecordVersionRange(database({ markerTable: true, fail: 'markers' }).query, INPUT)).rejects.toThrow('read failed')
  })
})
