/**
 * MO-A1a case-fold repair (zzzz20261217100000): its `down` restores the eight functions `up` replaces from text written
 * out in the migration (the migration judges read only literal dollar-quoted bodies). That text must be MO-A1a's own,
 * byte for byte: the authorization fence pins the two `public` ones, and a drifted `mo` one would leave a database
 * after `down` running neither shape.
 */
import { describe, expect, it } from 'vitest'
import { MO_A1A_UP_STATEMENTS } from '../../src/db/migrations/zzzz20261211120100_org_directory_sources'
import { MO_A1A_CASE_FOLD_UP_STATEMENTS, MO_A1A_RESTORED_FUNCTIONS } from '../../src/db/migrations/zzzz20261217100000_org_directory_sources_case_fold'

const nameOf = (statement: string) => /^CREATE (?:OR REPLACE )?FUNCTION ([a-z_.]+)\(/.exec(statement)?.[1]

describe('MO-A1a case-fold repair: what down restores', () => {
  it('restores exactly the functions up replaces, each as MO-A1a wrote it', () => {
    const replaced = MO_A1A_CASE_FOLD_UP_STATEMENTS.filter(s => s.startsWith('CREATE OR REPLACE FUNCTION')).map(nameOf).sort()
    expect(MO_A1A_RESTORED_FUNCTIONS.map(nameOf).sort()).toEqual(replaced)
    expect(replaced).toHaveLength(8)
    for (const restored of MO_A1A_RESTORED_FUNCTIONS) {
      expect(restored.startsWith('CREATE OR REPLACE FUNCTION '), nameOf(restored)).toBe(true)
      const original = `CREATE FUNCTION ${restored.slice('CREATE OR REPLACE FUNCTION '.length)}`
      expect(MO_A1A_UP_STATEMENTS, nameOf(restored)).toContain(original)
    }
  })
})
