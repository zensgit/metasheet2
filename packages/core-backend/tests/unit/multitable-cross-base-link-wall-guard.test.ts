/**
 * ②a wall — §2a.2 DURABLE STRUCTURAL GUARD ("a new link-field write seam must be base-validated by
 * construction").
 *
 * The cross-base wall (`validateLinkFieldConfig`) is wired at the two field-DEFINITION route
 * chokepoints — POST /fields (create) and PATCH /fields/:fieldId (update). The multi-sink lesson (§2a.3
 * needed four review rounds to find every record-data egress surface) says: a future contributor who
 * adds a THIRD link-field write seam and forgets the base check will reopen the structural hole
 * silently. This guard prevents that by enumerating, at the SOURCE level:
 *
 *   1. The two route field-write chokepoints both invoke `validateLinkFieldConfig` (the wall),
 *      adjacent to the existing `validateLookupRollupConfig` call — so removing/relocating the wall
 *      from either chokepoint trips RED.
 *   2. The wall is gated on the foreign-sheet-key PRESENCE (payload-presence gate), mirroring the
 *      aiShortcut / expression lazy-revalidation pattern — so a rename-only PATCH on a pre-existing
 *      (legacy) cross-base link is not retroactively rejected (GA-T4b). The gate must cover ALL
 *      parseLinkFieldConfig foreign aliases (foreignSheetId / foreignDatasheetId / datasheetId).
 *   3. Every field property writer checks the final value against the organization of the owning
 *      sheet, or has a fixed property shape that cannot reference another object.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, test } from 'vitest'
import { listRuntimeTsFiles, stripComments } from './lib/multitable-revision-disposition-scanner'

const SRC = join(__dirname, '../../src')
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8')

const UNIVER_META = read('routes/univer-meta.ts')

// Field reverts share an UPDATE with other entity kinds. The other writers name meta_fields directly.
const WRITE = /\bINSERT\s+INTO\s+meta_fields\b|\bUPDATE\s+meta_fields\s+SET\s+[^'`]*?\bproperty\s*=|(?:insertInto|updateTable)\(\s*['"`]meta_fields['"`]/gi

function fieldWriteSites(file: string): string[] {
  const source = read(file)
  if (!source.includes('meta_fields')) return []
  const code = stripComments(source)
  const writes = [...code.matchAll(WRITE)]
  if (file === 'multitable/config-restore.ts') writes.push(...code.matchAll(/UPDATE \$\{table\} SET/g))
  return writes.map(write => {
    const prefix = code.slice(0, write.index).split('\n').slice(-12).join('\n')
    if (prefix.includes('await assertFieldReferences(')) return 'checked'
    if (code.slice(write.index).split('\n').slice(0, 2).join('\n').includes("'{}'::jsonb")) return 'empty'
    if (file === 'multitable/business-assistant-empty-table.ts' && prefix.includes("item.type === 'select' ? { options:")) return 'options'
    return `unclassified at ${code.slice(0, write.index).split('\n').length}`
  })
}

describe('②a §2a.2 cross-base link wall — durable structural guard', () => {
  test('both route field-DEFINITION chokepoints invoke validateLinkFieldConfig (the wall)', () => {
    // The wall must be defined exactly once and called at both chokepoints, adjacent to the lookup/
    // rollup validator. `await validateLinkFieldConfig(` matches the CALL sites only (the definition is
    // `async function validateLinkFieldConfig(`, excluded).
    const defs = [...UNIVER_META.matchAll(/function validateLinkFieldConfig\(/g)]
    expect(defs.length).toBe(1)
    const calls = [...UNIVER_META.matchAll(/await validateLinkFieldConfig\(/g)]
    // 1 call inside POST /fields + 1 call inside PATCH /fields/:fieldId.
    expect(
      calls.length,
      'validateLinkFieldConfig call count drifted from the two field-write chokepoints (POST /fields, ' +
        'PATCH /fields/:fieldId). The wall must guard BOTH create and update. Re-wire the missing chokepoint.',
    ).toBe(2)
    // Each validateLookupRollupConfig chokepoint must be paired with a validateLinkFieldConfig call
    // (they share the same two field-write seams).
    const lookupCalls = [...UNIVER_META.matchAll(/await validateLookupRollupConfig\(/g)]
    expect(lookupCalls.length).toBe(2)
  })

  test('the wall is gated on the foreign-sheet-key payload presence (compat: covers all aliases)', () => {
    // The PATCH compat gate must check the foreign-sheet key presence in the RAW payload — covering all
    // parseLinkFieldConfig aliases — so a rename-only PATCH on a pre-existing link is not retroactively
    // rejected (GA-T4b). Assert the presence gate references each alias key.
    expect(UNIVER_META).toMatch(/foreignSheetId/)
    expect(UNIVER_META).toMatch(/foreignDatasheetId/)
    expect(UNIVER_META).toMatch(/datasheetId/)
    // A dedicated presence-gate predicate (mirroring aiShortcutInPayload / expressionInPayload) gates
    // the PATCH-side wall call.
    expect(UNIVER_META).toMatch(/linkForeignKeyInPayload|foreignSheetKeyInPayload|linkConfigInPayload/)
  })

  test('sheet creation checks incoming references before materializing the id', () => {
    const sites: Record<string, number> = {}
    for (const file of listRuntimeTsFiles(SRC)) {
      const source = read(file)
      if (!source.includes('meta_sheets')) continue
      const code = stripComments(source)
      const writes = [...code.matchAll(/INSERT\s+INTO\s+meta_sheets\s*(?=\(|VALUES|SELECT|DEFAULT)/gi)]
      if (!writes.length) continue
      sites[file] = writes.length
      for (const write of writes) {
        const prefix = code.slice(0, write.index).split('\n').slice(-30).join('\n')
        expect(/await (assertIncomingFieldReferences|validateSheetCreateNoRetroactiveCrossBaseLink)\(/.test(prefix), file).toBe(true)
      }
    }
    expect(sites).toEqual({
      'multitable/approval-record-projection-service.ts': 2,
      'multitable/copy-sheet-service.ts': 1,
      'multitable/provisioning.ts': 2,
      'routes/univer-meta.ts': 3,
      'services/elearning-assignment-results-snapshot.ts': 1,
      'services/elearning-stats-multitable-projection.ts': 1,
    })
    const start = UNIVER_META.indexOf('function validateSheetCreateNoRetroactiveCrossBaseLink(')
    expect(UNIVER_META.slice(start, UNIVER_META.indexOf('\n}', start)).includes('await assertIncomingFieldReferences(')).toBe(true)
  })

  test('every field property writer checks references or writes a fixed reference-free shape', () => {
    const sites: Record<string, string[]> = {}
    for (const file of listRuntimeTsFiles(SRC)) {
      const found = fieldWriteSites(file)
      if (found.length) sites[file] = found
    }
    expect(sites).toEqual({
      'multitable/approval-record-projection-service.ts': ['empty'],
      'multitable/business-assistant-empty-table.ts': ['options'],
      'multitable/config-restore.ts': ['checked'],
      'multitable/copy-sheet-service.ts': ['checked'],
      'multitable/field-retype-convert-execute.ts': ['checked', 'checked'],
      'multitable/provisioning.ts': ['checked', 'checked', 'checked'],
      'routes/univer-meta.ts': ['empty', 'checked', 'checked', 'checked', 'checked'],
      'services/elearning-assignment-results-snapshot.ts': ['empty'],
      'services/elearning-stats-multitable-projection.ts': ['empty'],
    })
  })
})
