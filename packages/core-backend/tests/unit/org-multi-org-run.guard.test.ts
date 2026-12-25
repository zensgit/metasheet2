/**
 * MO-H0: the multi-organization run changes the schema and a switch of the database it is given, so it takes only one
 * named as disposable. No environment variable overrides that.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setup } from '../multi-org/global-setup'
import { normalizeStatement, summarizeWrites } from '../multi-org/recorder'

describe('MO-H0 multi-organization run', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('refuses a database that is not named as disposable, whatever the environment says, before connecting', async () => {
    // Port 1 answers nothing: reaching it would fail with a connection error, not with the refusal.
    vi.stubEnv('DATABASE_URL', 'postgresql://nobody@127.0.0.1:1/metasheet')
    vi.stubEnv('MO_MULTI_ORG_ALLOW_SCHEMA_CHANGE', '1')
    await expect(setup()).rejects.toThrow('does not look disposable')
  })

  it('traces writes to statements: one row per table, statement and test file, without the values', () => {
    expect(normalizeStatement("INSERT INTO t (a, b)\n  VALUES ('x''y', 42)")).toBe("INSERT INTO t (a, b) VALUES ('?', ?)")
    const line = (statement: string, testFile: string): string => JSON.stringify({ table: 't', statement, testFile })
    expect(summarizeWrites([line('b', 'two'), line('a', 'one'), '', line('b', 'two')])).toEqual([
      { table: 't', statement: 'b', testFile: 'two', count: 2 },
      { table: 't', statement: 'a', testFile: 'one', count: 1 },
    ])
  })
})
