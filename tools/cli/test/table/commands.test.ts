import { Command } from 'commander'
import { describe, expect, it } from 'vitest'
import { registerTableCommands } from '../../src/commands/table/register.js'
import { harness, response } from '../stock/helpers.js'

const SHEETS = '/api/multitable/sheets'
const FIELDS = '/api/multitable/fields?sheetId=demo-sheet'
const RECORDS = '/api/multitable/records?sheetId=demo-sheet&limit=20'
const RECORD = '/api/multitable/records/rec_001?sheetId=demo-sheet'

function sheet(id = 'demo-sheet', baseId: string | null = 'demo-base') {
  return { id, baseId, name: '演示表', description: '内部说明', copiedFrom: { kind: 'template' } }
}

async function runCommand(args: string[], routes: Parameters<typeof harness>[0] = {}) {
  const h = harness(routes)
  let exitCode = -1
  const program = new Command()
  program.exitOverride()
  program.configureOutput({ writeOut() {}, writeErr() {} })
  program.option('--json')
  registerTableCommands(program, { ...h.deps, setExitCode: (code) => { exitCode = code } })
  try {
    await program.parseAsync(['--json', ...args], { from: 'user' })
  } catch {
    exitCode = exitCode === -1 ? 2 : exitCode
  }
  return { h, exitCode }
}

describe('read-only table commands', () => {
  it('lists sheets with one request and can filter a base locally', async () => {
    const { h, exitCode } = await runCommand(['sheet', 'list', '--base', 'demo-base'], {
      [SHEETS]: response({ sheets: [sheet(), sheet('other-sheet', 'other-base')] }),
    })
    expect(exitCode).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: SHEETS }])
    expect(h.json().data.sheets).toEqual([{ id: 'demo-sheet', baseId: 'demo-base', name: '演示表' }])
    expect(h.stdout()).not.toMatch(/内部说明|copiedFrom|template/)
    h.assertReadOnly()
  })

  it('keeps a sheet with an empty description when another base is filtered out', async () => {
    const { h, exitCode } = await runCommand(['sheet', 'list', '--base', 'demo-base'], {
      [SHEETS]: response({
        sheets: [
          { id: 'other-sheet', baseId: 'other-base', name: '其他', description: '' },
          { id: 'demo-sheet', baseId: 'demo-base', name: '演示表', description: '' },
        ],
      }),
    })
    expect(exitCode).toBe(0)
    expect(h.json().data.sheets).toEqual([{ id: 'demo-sheet', baseId: 'demo-base', name: '演示表' }])
  })

  it('lists fields without field configuration', async () => {
    const { h, exitCode } = await runCommand(['field', 'list', '--sheet', 'demo-sheet'], {
      [FIELDS]: response({
        fields: [{
          id: 'fld_status', name: '状态', type: 'select', order: 1,
          property: { foreignBaseId: 'secret-base' },
          options: [{ value: 'pending', color: '#abc' }],
        }],
      }),
    })
    expect(exitCode).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: FIELDS }])
    expect(h.json().data.fields).toEqual([
      { id: 'fld_status', name: '状态', type: 'select', order: 1, options: ['pending'] },
    ])
    expect(h.stdout()).not.toContain('secret-base')
  })

  it('keeps an empty option value and hides its color', async () => {
    const { h, exitCode } = await runCommand(['field', 'list', '--sheet', 'demo-sheet'], {
      [FIELDS]: response({
        fields: [{ id: 'fld_status', name: '状态', type: 'select', order: 1, options: [{ value: '', color: '#abc' }] }],
      }),
    })
    expect(exitCode).toBe(0)
    expect(h.json().data.fields).toEqual([
      { id: 'fld_status', name: '状态', type: 'select', order: 1, options: [''] },
    ])
    expect(h.stdout()).not.toContain('#abc')
  })

  it('lists records with a field-id filter and reports another page', async () => {
    const path = `${RECORDS}&filter.fld_status=pending`
    const { h, exitCode } = await runCommand(
      ['record', 'list', '--sheet', 'demo-sheet', '--filter', 'fld_status=pending'],
      {
        [path]: response({
          records: [{ id: 'rec_001', version: 3, locked: false, lockedBy: 'user-1', data: { fld_status: 'pending' } }],
          nextCursor: 'cursor-2',
          hasMore: true,
        }),
      },
    )
    expect(exitCode).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path }])
    expect(h.json().data).toMatchObject({
      shown: 1,
      hasMore: true,
      nextCursor: 'cursor-2',
      records: [{ id: 'rec_001', version: 3, locked: false, data: { fld_status: 'pending' } }],
    })
    expect(h.stdout()).not.toContain('user-1')
    h.assertReadOnly()
  })

  it('reads one record on its sheet', async () => {
    const { h, exitCode } = await runCommand(['record', 'get', 'rec_001', '--sheet', 'demo-sheet'], {
      [RECORD]: response({
        record: { id: 'rec_001', version: 3, locked: true, lockedAt: '2026-01-01T00:00:00Z', data: { fld_status: 'pending' } },
        capabilities: { canDeleteRecord: true },
      }),
    })
    expect(exitCode).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: RECORD }])
    expect(h.json().data.record).toEqual({
      id: 'rec_001', version: 3, locked: true, data: { fld_status: 'pending' },
    })
    expect(h.stdout()).not.toMatch(/canDeleteRecord|lockedAt/)
  })

  it.each([
    ['sheet', 'list', '--base', '../secret'],
    ['field', 'list', '--sheet', '-h'],
    ['record', 'list', '--sheet', 'demo-sheet', '--filter', '状态=pending'],
    ['record', 'list', '--sheet', 'demo-sheet', '--filter', 'Status=Open'],
    ['record', 'list', '--sheet', 'demo-sheet', '--filter', 'fld_status=a', '--filter', 'fld_status=b'],
    ['record', 'get', '..', '--sheet', 'demo-sheet'],
  ])('rejects %j before any request', async (...args) => {
    const { h, exitCode } = await runCommand(args)
    expect(exitCode).toBe(2)
    expect(h.calls).toHaveLength(0)
  })

  it('stops after one forbidden record read', async () => {
    const { h, exitCode } = await runCommand(['record', 'get', 'rec_001', '--sheet', 'demo-sheet'], {
      [RECORD]: { status: 403, json: { ok: false, error: { message: 'raw server detail' } } },
    })
    expect(exitCode).toBe(4)
    expect(h.calls).toHaveLength(1)
    expect(h.json().error.code).toBe('FORBIDDEN')
    expect(h.stdout()).not.toContain('raw server detail')
  })
})
