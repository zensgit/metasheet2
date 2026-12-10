/**
 * The version of a record only ever goes up, also across a delete and a restore. The behaviour is
 * shown against a real database (the recycle bin cases). This file pins, without a database, the
 * two places in the source it rests on: every delete stores the version the record was deleted
 * at, and the restore inserts the row one above it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC_ROOT = path.resolve(__dirname, '../../src')
const SRC = path.join(SRC_ROOT, 'multitable')
const withoutComments = (text: string) => text.split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*\*)/.test(line)).join('\n')
const code = (file: string) => withoutComments(fs.readFileSync(path.join(SRC, file), 'utf8'))
/** Every TypeScript file under src, at any depth, as a path relative to src. */
function sourceFiles(dir = SRC_ROOT): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return entry.name.endsWith('.ts') ? [path.relative(SRC_ROOT, full)] : []
  })
}

describe('the version line of a record across a delete and a restore', () => {
  it('the restore inserts the row at the version it was deleted at, plus one, and never at a fixed version', () => {
    const service = code('record-service.ts')
    expect(service).toContain('const deletedAtVersion = Number(lockedRow.original_version)')
    expect(service).toContain('const restoreAtVersion = deletedAtVersion + 1')
    // A trash row without a usable version is refused before anything is inserted; it is not restored at a low version.
    const refusal = service.indexOf('if (!Number.isInteger(deletedAtVersion) || deletedAtVersion < 1) {')
    expect(refusal).toBeGreaterThan(service.indexOf('const deletedAtVersion = Number(lockedRow.original_version)'))
    expect(service.slice(refusal, refusal + 220)).toContain('throw new RecordRestoreConflictError(')
    expect(refusal).toBeLessThan(service.indexOf('const restoreAtVersion = deletedAtVersion + 1'))
    const from = service.indexOf('INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by, created_at, updated_at)')
    expect(from).toBeGreaterThan(0)
    expect(service.indexOf('INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by, created_at, updated_at)', from + 1)).toBe(-1)
    const statement = service.slice(from, service.indexOf('RETURNING version`', from))
    const values = statement.slice(statement.indexOf('VALUES (') + 'VALUES ('.length)
    // The fourth value is the version: a parameter, bound to the computed version.
    expect(values.split(',').slice(0, 4).map((one) => one.trim())).toEqual(['$1', '$2', '$3::jsonb', '$8'])
    const bound = service.slice(service.indexOf('[', service.indexOf('RETURNING version`', from)), service.indexOf(']', service.indexOf('RETURNING version`', from)))
    expect(bound.replace('[', '').split(',').map((one) => one.trim())[7]).toBe('restoreAtVersion')
    // The row that is locked is the trash row the version is read from.
    expect(service).toMatch(/const locked = await query\('SELECT \* FROM meta_records_trash WHERE id = \$1 FOR UPDATE', \[trashPk\]\)/)
    expect(refusal).toBeLessThan(from)
  })

  it('the revision recorded for a restore carries the version the inserted row came back with', () => {
    const service = code('record-service.ts')
    const from = service.indexOf('INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by, created_at, updated_at)')
    const taken = service.indexOf('const restoredVersion = Number((inserted.rows[0] as { version?: number } | undefined)?.version ?? restoreAtVersion)', from)
    expect(taken).toBeGreaterThan(from)
    // The first revision recorded after the insert is the one of the restore.
    const recorded = service.indexOf('await recordRecordRevision(query, {', taken)
    expect(recorded).toBeGreaterThan(taken)
    const call = service.slice(recorded, service.indexOf('})', recorded))
    expect(call).toContain('recordId,')
    expect(call).toMatch(/\n\s+version: restoredVersion,\n/)
    expect(call).toContain("action: 'create',")
    expect(call.match(/\bversion:/g)).toHaveLength(1)
  })

  it('every writer of the trash stores the version the record had when it was deleted', () => {
    // Three writers. Each binds the version of the row it deletes to original_version.
    const service = code('record-service.ts')
    const fromService = [...service.matchAll(/INSERT INTO meta_records_trash\s+\(([^)]*)\)\s+VALUES \([^)]*\)`,\s+\[([^\]]*)\]/g)]
    expect(fromService).toHaveLength(2)
    for (const one of fromService) {
      const columns = one[1].split(',').map((column) => column.trim())
      const values = one[2].split(',').map((value) => value.trim())
      expect(values[columns.indexOf('original_version')]).toBe('serverVersion')
    }
    expect(service).toContain('const serverVersion = Number(currentRow.version ?? 1)')

    const sideDoor = code('side-door-delete-trash.ts')
    expect(sideDoor).toMatch(/JSON\.stringify\(row\.snapshot \?\? \{\}\),\s+row\.originalVersion,/)
    for (const caller of ['records.ts', 'automation-executor.ts']) expect(code(caller)).toContain('originalVersion: serverVersion,')

    const recovery = code('exact-anchor-recovery-execute.ts')
    expect(recovery).toMatch(/JSON\.stringify\(p\.live\.data\),\s+p\.live\.version,/)

    // Nobody else writes the trash, anywhere under src, and nothing rewrites a row of it.
    const all = sourceFiles()
    expect(all.length).toBeGreaterThan(500)
    const text = (file: string) => withoutComments(fs.readFileSync(path.join(SRC_ROOT, file), 'utf8'))
    const writers = all.filter((file) => /INSERT\s+INTO\s+meta_records_trash/i.test(text(file)))
    expect(writers.sort()).toEqual([
      'multitable/exact-anchor-recovery-execute.ts',
      'multitable/record-service.ts',
      'multitable/side-door-delete-trash.ts',
    ])
    expect(all.filter((file) => /UPDATE\s+meta_records_trash/i.test(text(file)))).toEqual([])
  })
})
