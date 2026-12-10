import { expect, it, vi } from 'vitest'
import {
  buildAggregateCallPathClosure,
  pluginLibFilesInClosure,
} from '../helpers/attendance-w6-call-path-closure'

// Exercise Win32 path operations even on Linux. Only the three source files
// exist, at native Windows paths; the public graph must still use POSIX IDs.
vi.mock('node:path', async (original) => (await original<typeof import('node:path')>()).win32)
vi.mock('node:fs', () => {
  const files = new Map([
    [String.raw`C:\repo\packages\core-backend\src\routes\attendance-admin.ts`, `
      import { policy } from '../attendance/policy'
      const service = requirePluginAttendanceLib(__dirname, 'service.cjs')
      r.get('/api/attendance/groups/:groupId/effective-policy', () => policy(service.read()))
    `],
    [String.raw`C:\repo\packages\core-backend\src\attendance\policy\index.ts`, 'export function policy(v) { return v }'],
    [String.raw`C:\repo\plugins\plugin-attendance\lib\service.cjs`, 'function read() { return 1 }'],
  ])
  return {
    existsSync: (file: string) => files.has(file),
    lstatSync: (file: string) => ({ isFile: () => files.has(file) }),
    readFileSync: (file: string) => {
      const source = files.get(file)
      if (source === undefined) throw new Error(`Unexpected file: ${file}`)
      return source
    },
  }
})

it('keeps relative imports and plugin declarations in the same POSIX module-ID namespace on Windows', () => {
  const closure = buildAggregateCallPathClosure(String.raw`C:\repo`)
  const policy = 'packages/core-backend/src/attendance/policy/index.ts'
  const service = 'plugins/plugin-attendance/lib/service.cjs'
  expect(closure.units).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: policy, name: 'policy' }),
    expect.objectContaining({ file: service, name: 'read' }),
  ]))
  expect(pluginLibFilesInClosure(closure)).toEqual([service])
})
