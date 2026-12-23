import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertWithinUserAccessBatchCapacity,
  configureUserAccessBatchCapacity,
  describeUserAccessBatchRefusal,
  requireUserAccessBatchCapacity,
  resetUserAccessBatchCapacityForTests,
  USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE,
  USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE,
  UserAccessBatchCapacityExceededError,
  UserAccessBatchCapacityNotConfiguredError,
} from '../../src/auth/user-access-capacity'
import { TEST_USER_ACCESS_BATCH_CAPACITY } from '../helpers/user-access-capacity'

describe('capacity of batch runs', () => {
  afterEach(() => {
    // The value the test setup gives every file is put back.
    configureUserAccessBatchCapacity(TEST_USER_ACCESS_BATCH_CAPACITY)
  })

  it('the test setup has configured an explicit value for this file', () => {
    expect(requireUserAccessBatchCapacity('case')).toBe(TEST_USER_ACCESS_BATCH_CAPACITY)
  })

  it('without a configured limit a batch does not run, and the failure has a code of its own', () => {
    resetUserAccessBatchCapacityForTests()

    let thrown: unknown
    try { requireUserAccessBatchCapacity('directory-sync') } catch (error) { thrown = error }

    expect(thrown).toBeInstanceOf(UserAccessBatchCapacityNotConfiguredError)
    expect(thrown).toMatchObject({ code: USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE, retryable: false })
    expect(USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE).not.toBe(USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE)
    expect(describeUserAccessBatchRefusal(thrown)).toBe('batch run refused: capacity limit not configured batch=directory-sync')
  })

  it('a batch at the limit runs; one over it is refused with both numbers, and not as a missing configuration', () => {
    expect(() => assertWithinUserAccessBatchCapacity('directory-sync', 0, 3)).not.toThrow()
    expect(() => assertWithinUserAccessBatchCapacity('directory-sync', 3, 3)).not.toThrow()

    let thrown: unknown
    try { assertWithinUserAccessBatchCapacity('directory-sync', 4, 3) } catch (error) { thrown = error }

    expect(thrown).toBeInstanceOf(UserAccessBatchCapacityExceededError)
    expect(thrown).toMatchObject({ code: USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE, requested: 4, limit: 3, retryable: false })
    expect(describeUserAccessBatchRefusal(thrown)).toBe('batch run refused: over the capacity limit batch=directory-sync requested=4 limit=3')
    expect(describeUserAccessBatchRefusal(new Error('something else'))).toBeUndefined()
  })

  it('a limit that is not a positive integer is refused where it is configured and where it is used', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10' as unknown as number, undefined as unknown as number]) {
      expect(() => configureUserAccessBatchCapacity(bad), String(bad)).toThrow(TypeError)
      expect(() => assertWithinUserAccessBatchCapacity('case', 1, bad), String(bad)).toThrow(TypeError)
    }
    // A refused value leaves the configured one as it was.
    expect(requireUserAccessBatchCapacity('case')).toBe(TEST_USER_ACCESS_BATCH_CAPACITY)
    expect(() => assertWithinUserAccessBatchCapacity('case', -1, 3)).toThrow(TypeError)
  })

  it('where the limit is configured: the two places a batch run is assembled', () => {
    const REPO = path.resolve(__dirname, '../../../..')
    // Each of these is where a process that makes batch runs is put together. The limit is written
    // there once it is settled. While a root is listed as not configured, the batch runs it starts
    // do not run. A root that gains the call must leave the second list, and no other source
    // configures the limit.
    const ROOTS = ['packages/core-backend/src/index.ts', 'packages/core-backend/scripts/directory-controlled-handover.ts']
    const NOT_CONFIGURED_YET: string[] = []
    const CALL = /\bconfigureUserAccessBatchCapacity\(/
    const code = (file: string) => fs.readFileSync(path.join(REPO, file), 'utf8').split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*\*)/.test(line)).join('\n')
    for (const root of ROOTS) expect(fs.readFileSync(path.join(REPO, root), 'utf8'), root).toContain('COMPOSITION ROOT of batch runs')
    expect(ROOTS.filter((root) => !CALL.test(code(root)))).toEqual(NOT_CONFIGURED_YET)
    const walk = (dir: string): string[] => fs.readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((entry) => {
      const relative = `${dir}/${entry.name}`
      if (entry.isDirectory()) return ['node_modules', 'dist', 'tests', '__tests__'].includes(entry.name) ? [] : walk(relative)
      return /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [relative] : []
    })
    const callers = ['packages/core-backend/src', 'packages/core-backend/scripts', 'scripts', 'plugins'].flatMap(walk)
      .filter((file) => file !== 'packages/core-backend/src/auth/user-access-capacity.ts' && CALL.test(code(file)))
    expect(callers).toEqual(ROOTS.filter((root) => !NOT_CONFIGURED_YET.includes(root)))
    // Pin the capacity lookup and batch label of each current consumer.
    expect(code('packages/core-backend/src/directory/directory-sync.ts')).toContain("const userKeyCapacity = requireUserAccessBatchCapacity('directory-sync')")
    expect(code('packages/core-backend/src/directory/controlled-handover.ts')).toContain("capacity: requireUserAccessBatchCapacity('directory-handover'),")
    expect(code('packages/core-backend/src/routes/roles.ts'), 'role-delete capacity consumer')
      .toContain("capacity: requireUserAccessBatchCapacity('role-delete'),")
  })

  it('the module holds no number of its own: the limit starts unset and nothing in it reads the environment', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/auth/user-access-capacity.ts'), 'utf8')
    expect(source).toContain('let configured: number | undefined\n')
    expect(source).not.toMatch(/process\.env/)
    expect(source).not.toMatch(/^import /m)
    // No numeric literal besides the lower bound of a valid limit and of a valid count.
    const code = source.split('\n').filter((line) => !/^\s*(?:\/\*\*|\*|\/\/)/.test(line)).join('\n')
    expect(code.match(/\b\d+\b/g)).toEqual(['1', '0'])
  })
})
