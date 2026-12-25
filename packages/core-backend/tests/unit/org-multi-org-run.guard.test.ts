/**
 * MO-H0: the multi-organization run changes the schema and a switch of the database it is given, so it takes only one
 * named as disposable. No environment variable overrides that.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setup } from '../multi-org/global-setup'
import { mergeOrigins, normalizeStatement, originOfStack, reconcileWrites, summarizeWrites } from '../multi-org/recorder'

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
      { table: 't', statement: 'b', origin: 'unknown', testFile: 'two', count: 2 },
      { table: 't', statement: 'a', origin: 'unknown', testFile: 'one', count: 1 },
    ])
  })

  it('tells the application\'s own writes from fixture data by the first frame that is not database plumbing', () => {
    const stack = (...files: string[]): string => ['Error', ...files.map(file => `    at run (${file}:3:7)`)].join('\n')
    const plumbing = ['/r/node_modules/pg-pool/index.js', '/r/packages/core-backend/src/integration/db/connection-pool.ts', '/r/packages/core-backend/src/db/pg.ts']
    const test = '/r/packages/core-backend/tests/integration/x.db.test.ts'
    expect(originOfStack(stack(...plumbing, '/r/packages/core-backend/src/services/X.ts', test))).toBe('business')
    expect(originOfStack(stack(...plumbing, '/r/plugins/plugin-y/index.cjs'))).toBe('business')
    expect(originOfStack(stack(...plumbing, test))).toBe('fixture')
    expect(originOfStack(stack(...plumbing))).toBe('unknown')
    expect(mergeOrigins(undefined, 'business')).toBe('business')
    expect(mergeOrigins('business', 'unknown')).toBe('business')
    expect(mergeOrigins('business', 'fixture')).toBe('mixed')
  })

  it('sets the attributed writes against the counted ones', () => {
    const writer = (origin: 'business' | 'fixture', count: number) => ({ table: 't', statement: 's', origin, testFile: null, count })
    expect(reconcileWrites({ t: 5, u: 2 }, [writer('business', 4), writer('fixture', 2)])).toEqual({
      inserts: 7, attributed: 6, unattributed: 1, byOrigin: { business: 4, fixture: 2, mixed: 0, unknown: 0 },
    })
  })
})
