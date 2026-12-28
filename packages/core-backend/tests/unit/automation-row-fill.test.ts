import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionCallDescribeInput, ConnectionCallReadInput } from '../../src/core/connection-call-port'
import { listRowFills, runRowFill, type RowFillInput } from '../../src/integration/automation-row-fill'
import { offerRowWriteBack, writeRowBack } from '../../src/integration/automation-row-writeback'
import { runStepsPreview, type StepsPreviewDeps, type StepsPreviewLogEntry } from '../../src/integration/automation-steps-preview'
import { STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV } from '../../src/multitable/stock-preparation-manual-rows-gate'

const resolveSheetCapabilities = vi.hoisted(() => vi.fn())
vi.mock('../../src/multitable/permission-service', async (original) => ({ ...await original<object>(), resolveSheetCapabilities }))

const flags = [
  'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED',
  'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED',
]
const creator = 'u_creator'
const editor = 'u_editor'
const scope = { actorId: editor, tenantId: 'tenant_1', sheetId: 'sheet_1', ruleId: 'rule_1' }
const picked = { recordId: 'rec_1' }
const columns = ['amount', 'unmapped']
const rowInput = { columns: { item: 'fld_item' }, writeBack: { fld_qty: 'amount' }, forEditors: true }
type Row = Record<string, unknown>
type Step = { type: string; config: Row }
const read = (extra: Row = {}): Step => ({
  type: 'call_connection',
  config: {
    operation: { kind: 'read_source_config', configId: 'cfg', workspaceId: null, contentKey: 'v1' },
    inputs: { key: '{{row.item}}' }, rowSource: 'adapter_records', connection: { systemId: 'sys_1' },
    output: { columns }, binding: { principalId: creator, tenantId: scope.tenantId }, ...extra,
  },
})
const first = () => read({ rowInput, stepKey: 'found' })
const branch = (child: Step): Step => ({
  type: 'condition_branch', config: {
    branches: [{ key: 'private_path', conditions: { conjunction: 'AND', conditions: [{ fieldId: 'steps.found.output.count', operator: 'greater_than', value: 0 }] }, actions: [child] }],
  },
})
const rule = (actions = [first()], extra: Row = {}): Row => ({
  id: scope.ruleId, sheet_id: scope.sheetId, name: '', created_by: creator, updated_at: 'v1',
  action_type: actions[0].type, action_config: actions[0].config, actions, execution_mode: 'workflow_job_v1', ...extra,
})
const answer = (amounts: unknown[] = [42]) => ({
  reason: 'ok', complete: true, data: { columns, rows: amounts.map((amount) => ({ amount, unmapped: 'SECRET' })) },
})

function fixture(actorId = editor) {
  const target = { ...scope, actorId }
  const state = {
    rules: [rule()],
    row: { version: 7, created_by: 'u_other', locked: false, locked_by: 'u_other' },
    inactive: '', readOnly: '', noPermission: '', memberships: 1, wrongOrg: false,
    ownOnly: false, hidden: false, lockedField: false, unsupported: false, grant: '',
    onAdmission: (_index: number) => {},
  }
  const logs: StepsPreviewLogEntry[] = []
  const events: string[] = []
  const locks: string[][] = []
  const transaction: StepsPreviewDeps['transaction'] = async (work) => {
    const held: string[] = []
    return work({
      async query(sql, params = []) {
        const [id, org] = params
        const permissions = id === state.noPermission ? [] : id === creator ? ['workflow:write', 'multitable:write'] : ['multitable:write']
        let rows: Row[] = []
        if (sql.includes('FROM automation_rules')) {
          if (sql.includes('FOR SHARE') && !held.length) {
            locks.push(held)
            events.push('admit')
            state.onAdmission(locks.length)
          }
          rows = state.rules.filter((r) => r.id === id && (!sql.includes('sheet_id = $2') || r.sheet_id === org))
        } else if (sql.includes('FROM meta_sheets')) rows = [{ id: scope.sheetId }]
        else if (sql.includes('FROM user_orgs')) {
          rows = Array.from({ length: id === editor ? state.memberships : 1 }, () => ({
            user_id: id, org_id: id === editor && state.wrongOrg ? 'tenant_2' : org, is_active: true,
          }))
        } else if (sql.includes('FROM users')) {
          rows = [{ id, is_active: id !== state.inactive, activation_status: 'activated', permissions }]
        } else if (sql.includes('FROM user_roles')) rows = [{ role_id: 'member' }]
        else if (sql.includes('FROM spreadsheet_permissions')) {
          if (org === state.readOnly) rows = [{ subject_type: 'user', perm_code: 'spreadsheet:read' }]
          else if (org === editor && state.grant) rows = [{ subject_type: 'role', perm_code: state.grant }]
        }
        if (sql.startsWith('SET LOCAL lock_timeout')) held.push('short waits')
        const table = /FROM (\w+)/.exec(sql)?.[1]
        if (table && sql.includes('FOR SHARE')) held.push(`${table}:${table === 'spreadsheet_permissions' ? org : id}`)
        return { rows: structuredClone(rows), rowCount: rows.length }
      },
    })
  }
  const readRow = vi.fn<StepsPreviewDeps['readRow']>(async (_id, fields) => {
    const values: Record<string, string | number> = { fld_item: 'PICKED', fld_qty: 1 }
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, values[field]]))
  })
  const patchRecords = vi.fn(async () => ({ updated: [{ recordId: picked.recordId, version: 8 }] }))
  resolveSheetCapabilities.mockImplementation(async () => ({
    access: { userId: actorId }, capabilities: { canEditRecord: true }, sheetLiveness: 'live',
    sheetScope: state.ownOnly ? { hasAssignments: true, canWriteOwn: true, canWrite: false } : undefined,
  }))
  const options: Parameters<typeof listRowFills>[1] = {
    req: { user: { id: actorId } } as never,
    clientSignal: new AbortController().signal,
    writeBack: {
      query: async (sql, params = []) => ({
        rows: sql.includes('FROM automation_rules') ? structuredClone(state.rules.filter((r) => r.sheet_id === params[0])) : [{ ...state.row }],
      }), readRow,
      buildPatchContext: async () => ({
        fields: [{ id: 'fld_qty', type: state.unsupported ? 'link' : 'number', property: state.lockedField ? { humanWriteLock: 'plm_system' } : {} }],
        fieldPermissions: { fld_qty: { visible: !state.hidden, readOnly: false } },
      }) as never,
      writer: () => ({ patchRecords }) as never,
    },
  }
  const callRead = vi.fn(async (_input: ConnectionCallReadInput): Promise<unknown> => { events.push('read'); return answer() })
  const describeRead = vi.fn(async ({ operation }: ConnectionCallDescribeInput): Promise<unknown> => ({
    ok: true, systemId: 'sys_1', requiredKind: 'data-source:sql-readonly', workspaceId: null, contentKey: 'v1',
    rowSource: 'adapter_records', columns,
    ...(operation.configId === 'list' ? { mode: 'list_page', requiredNamedInputs: [] } : { mode: 'single_record', requiredNamedInputs: ['key'] }),
  }))
  const preview = (recordId = picked.recordId, checks: Pick<StepsPreviewDeps, 'readRow' | 'checkRowFill'> = { readRow }) => runStepsPreview(target, { recordId }, {
    ...checks, transaction, port: () => ({ callRead, describeRead }),
    query: async () => ({ rows: [{ sheet_id: scope.sheetId, tenant_id: scope.tenantId, status: 'active' }] }),
    readAuthority: async ({ principalId, tenantId }) => ({ ok: true, user: { id: principalId, tenantId, permissions: [], roles: [], role: 'user' } }),
    checkOwner: async () => null, track: () => {}, shutdownSignal: new AbortController().signal,
    loadTransformRecord: async () => { throw new Error('unexpected transform') },
    recordSummary: async (_trx, entry) => { logs.push(entry) },
  })
  const run = (input: RowFillInput = picked) => runRowFill(target, input, options, (checks) => preview(input.recordId, checks))
  const confirmInput = async () => {
    const { fill } = await run()
    if (!fill || !('digest' in fill)) throw new Error('no offer')
    return { ...picked, recordVersion: fill.recordVersion, digest: fill.digest }
  }
  return {
    state, locks, events, logs, callRead, describeRead, readRow, patchRecords, run, confirmInput, preview, options,
    list: () => listRowFills(target, options, transaction),
  }
}

beforeEach(() => {
  for (const flag of [...flags, STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV, 'INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED']) vi.stubEnv(flag, 'true')
  vi.stubEnv('INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED', 'true')
})
afterEach(() => { vi.unstubAllEnvs() })

describe('who reads and who edits', () => {
  it.each([100, 1000])('keeps the original cap for preview, confirmation and fill when an intermediate list grows to %i', async (length) => {
    vi.stubEnv('INTEGRATION_AUTOMATION_LARGE_READS_ENABLED', 'true')
    const list = read({
      inputs: {}, rowInput, stepKey: 'items',
      operation: { kind: 'read_source_config', configId: 'list', workspaceId: null, contentKey: 'v1' },
    })
    for (const actorId of [creator, editor]) {
      const h = fixture(actorId)
      h.state.rules = [rule([list, read()])]
      let size = 99
      h.callRead.mockImplementation(async (input) => {
        if (input.operation.configId !== 'list') return answer()
        if (size >= 100 && !input.largeRead) return { reason: 'row_cap_reached', capReached: true }
        return answer(Array.from({ length: size }, () => 1))
      })
      if (actorId === creator) {
        const { req, writeBack } = h.options
        const target = { ...scope, actorId }
        const offer = await offerRowWriteBack(req, { ...target, ...picked, row: h.state.row }, await h.preview(), writeBack)
        if (offer.ready === false) throw new Error('expected an offer')
        size = length
        const check = await h.preview()
        expect(check.reason).toBe('row_cap_reached')
        expect(check).not.toHaveProperty('writeBack')
        const confirmation = { ...picked, digest: offer.digest, recordVersion: offer.recordVersion }
        await expect(writeRowBack(req, target, confirmation, check, writeBack)).rejects.toMatchObject({ writeBackCode: 'CHANGED' })
      } else {
        const confirmation = await h.confirmInput()
        size = length
        expect(await h.run()).toEqual({ fill: { ready: false, reason: 'nothing_found' } })
        await expect(h.run(confirmation)).rejects.toMatchObject({ writeBackCode: 'NOT_ONE_ROW' })
      }
      for (const [input] of h.callRead.mock.calls) expect(input).not.toHaveProperty('largeRead')
      expect(h.callRead.mock.calls.filter(([input]) => input.operation.configId !== 'list')).toHaveLength(1)
      expect(h.patchRecords).not.toHaveBeenCalled()
    }
  })

  it.each([editor, creator])('shows only the changes and the picked fields, and records the click by %s', async (actorId) => {
    const h = fixture(actorId)
    h.state.rules = [rule([first(), branch(read()), read()])]
    expect(await h.run()).toEqual({ fill: {
      ready: true, recordVersion: 7, digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      row: [{ fieldId: 'fld_item', value: 'PICKED' }], changes: [{ fieldId: 'fld_qty', current: 1, value: 42 }],
    } })
    expect(h.callRead).toHaveBeenCalledTimes(3)
    for (const [input] of h.callRead.mock.calls) expect(input).toMatchObject({ context: { user: { id: creator } }, inputs: { key: 'PICKED' } })
    expect(h.logs).toMatchObject([{ actorId, error: null }])
    expect(JSON.stringify(h.logs)).not.toMatch(/SECRET|PICKED|rec_1|amount/)
    expect(h.patchRecords).not.toHaveBeenCalled()
  })

  it('locks both sets of live rights together at start, before each read and before release', async () => {
    const h = fixture()
    h.state.rules = [rule([first(), read()])]
    await h.run()
    expect(h.events).toEqual(['admit', 'admit', 'read', 'admit', 'read', 'admit'])
    for (const held of h.locks) {
      expect(held.slice(0, 4)).toEqual(['automation_rules:rule_1', 'meta_sheets:sheet_1', 'short waits', `user_roles:${editor}`])
      for (const id of [creator, editor]) {
        expect(held).toEqual(expect.arrayContaining([
          `user_roles:${id}`, `user_permissions:${id}`, `users:${id}`, `user_orgs:${id}`,
          'role_permissions:member', `platform_member_group_members:${id}`, `spreadsheet_permissions:${id}`,
        ]))
      }
    }
  })

  it.each([1, 2, 3, 4])('stops at admission %i if either person loses membership or sheet access', async (at) => {
    for (const id of [creator, editor]) {
      for (const right of ['inactive', 'readOnly', 'noPermission'] as const) {
        const h = fixture()
        h.state.rules = [rule([first(), read()])]
        h.state.onAdmission = (n) => { if (n === at) h.state[right] = id }
        await expect(h.run(), `${id} ${right}`).rejects.toMatchObject({ previewCode: id === editor ? 'DENIED' : 'UNAVAILABLE' })
        expect(h.callRead).toHaveBeenCalledTimes(Math.max(0, at - 2))
      }
    }
  })

  it.each([{ memberships: 0 }, { memberships: 2 }, { wrongOrg: true }, { inactive: editor }, { readOnly: editor }])('refuses even listing with %j', async (change) => {
    const h = fixture()
    Object.assign(h.state, change)
    await expect(h.list()).rejects.toThrow(/DENIED/)
    await expect(h.run()).rejects.toMatchObject({ previewCode: 'DENIED' })
    expect(h.describeRead).not.toHaveBeenCalled()
  })

  it('asks nothing about the person on a sheet without such a rule', async () => {
    const h = fixture()
    const { forEditors: _, ...own } = rowInput
    Object.assign(h.state, { rules: [rule([read({ rowInput: own })])], inactive: editor })
    resolveSheetCapabilities.mockClear()
    expect(await h.list()).toEqual([])
    expect(resolveSheetCapabilities).not.toHaveBeenCalled()
    Object.assign(h.state, { rules: [rule()], hidden: true })
    expect(await h.list(), 'nor where no field of a rule is theirs to change').toEqual([])
  })

  it.each([['spreadsheet:write', true], ['spreadsheet:write-own', true], ['spreadsheet:read', false], ['', false]])('without a global right, a grant of "%s" on the sheet lets a person fill: %s', async (grant, allowed) => {
    const h = fixture()
    Object.assign(h.state, { noPermission: editor, grant })
    if (allowed) {
      expect(await h.list()).toHaveLength(1)
      expect(await h.run()).toMatchObject({ fill: { ready: true } })
    } else {
      await expect(h.list()).rejects.toThrow(/DENIED/)
      await expect(h.run()).rejects.toMatchObject({ previewCode: 'DENIED' })
    }
  })

  it('reads again, compares the digest and writes with the editor and the offered version', async () => {
    const h = fixture()
    const confirmation = await h.confirmInput()
    h.callRead.mockResolvedValueOnce(answer([43]))
    await expect(h.run(confirmation)).rejects.toMatchObject({ writeBackCode: 'CHANGED' })
    expect(h.patchRecords).not.toHaveBeenCalled()
    expect(await h.run(confirmation)).toEqual({ written: { recordVersion: 8 } })
    expect(h.callRead).toHaveBeenCalledTimes(3)
    expect(h.patchRecords).toHaveBeenCalledWith(expect.objectContaining({
      actorId: editor, access: { userId: editor },
      changesByRecord: new Map([[picked.recordId, [{ fieldId: 'fld_qty', value: 42, expectedVersion: 7 }]]]),
    }))
    expect(h.logs.map(({ actorId }) => actorId)).toEqual([editor, editor, editor])
  })

  it.each(flags)('checks %s again on confirmation', async (flag) => {
    const h = fixture()
    const confirmation = await h.confirmInput()
    vi.stubEnv(flag, 'TRUE')
    await expect(h.run(confirmation)).rejects.toMatchObject({ previewCode: 'DISABLED' })
    expect(h.callRead).toHaveBeenCalledTimes(1)
    expect(h.patchRecords).not.toHaveBeenCalled()
  })

  it('a field hidden since the offer blocks even the confirmation read', async () => {
    const h = fixture()
    const confirmation = await h.confirmInput()
    h.state.hidden = true
    await expect(h.run(confirmation)).rejects.toMatchObject({ writeBackCode: 'FORBIDDEN' })
    expect(h.callRead).toHaveBeenCalledTimes(1)
    expect(h.patchRecords).not.toHaveBeenCalled()
  })
})

describe('only a stored opt-in on this sheet in this tenant', () => {
  const shared = read({ connection: { systemId: 'sys_1', grantId: 'g' } })
  it.each<[string, Row[]]>([
    ['missing', []], ['another sheet', [rule(undefined, { sheet_id: 'sheet_2' })]],
    ['another tenant', [rule([read({ rowInput, binding: { principalId: creator, tenantId: 'tenant_2' } })])]],
    ['different principals', [rule([first(), read({ binding: { principalId: editor, tenantId: scope.tenantId } })])]],
    ['mixed tenants', [rule([first(), read({ binding: { principalId: creator, tenantId: 'tenant_2' } })])]],
    ['no opt-in', [rule([read({ rowInput: { columns: rowInput.columns, writeBack: rowInput.writeBack } })])]],
    ['late opt-in', [rule([read(), first()])]], ['two inputs', [rule([first(), read({ rowInput })])]],
    ['malformed read', [rule([first(), read({ operation: {} })])]],
    ['malformed transform', [rule([first(), { type: 'transform_records', config: {} }])]],
    ['incorrect placement', [rule([first(), { type: 'wait_for_callback', config: {} }])]],
    ['shared read', [rule([first(), shared])]], ['shared branch', [rule([first(), branch(shared), read()])]],
  ])('leaves out %s and answers the same refusal', async (_name, rules) => {
    const h = fixture()
    h.state.rules = rules
    expect(await h.list()).toEqual([])
    await expect(h.run()).rejects.toMatchObject({ previewCode: 'NOT_FOUND' })
    expect(h.describeRead).not.toHaveBeenCalled()
    expect(h.readRow).not.toHaveBeenCalled()
  })

  it('hides the whole rule while the branch switch is off', async () => {
    const h = fixture()
    h.state.rules = [rule([first(), branch(read()), read()])]
    vi.stubEnv('INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED', 'false')
    expect(await h.list()).toEqual([])
    await expect(h.run()).rejects.toMatchObject({ previewCode: 'NOT_FOUND' })
    expect(h.callRead).not.toHaveBeenCalled()
  })

  it('filters malformed rules and every target before counting to fifty, without a connection or a row read', async () => {
    const h = fixture()
    const valid = Array.from({ length: 51 }, (_, i) => rule(undefined, { id: String(100 + i), name: null }))
    h.state.rules = [
      rule(undefined, { actions: 'broken' }), rule([read({ rowInput: { ...rowInput, writeBack: { fld_qty: 'amount', hidden: 'unmapped' } } })]),
      ...valid,
    ]
    expect(await h.list()).toEqual(valid.slice(0, 50).map(({ id }) => ({ id, name: '' })))
    h.state.lockedField = true
    expect(await h.list()).toEqual([])
    h.state.lockedField = false
    h.state.unsupported = true
    expect(await h.list()).toEqual([])
    expect(h.readRow).not.toHaveBeenCalled()
    expect(h.describeRead).not.toHaveBeenCalled()
    expect(h.callRead).not.toHaveBeenCalled()
  })

  it.each([2, 3, 4])('rechecks the stored version at admission %i, even after an edit that still offers a fill', async (at) => {
    const unticked = read({ stepKey: 'found', rowInput: { columns: rowInput.columns, writeBack: rowInput.writeBack } })
    for (const replacement of [[], [rule([unticked, read()])], [rule([first(), read()], { updated_at: 'v2' })], [rule([first(), read({ inputs: {} })])]]) {
      const h = fixture()
      h.state.rules = [rule([first(), read()])]
      h.state.onAdmission = (n) => { if (n === at) h.state.rules = replacement }
      await expect(h.run()).rejects.toMatchObject({ previewCode: 'NOT_FOUND' })
      expect(h.callRead).toHaveBeenCalledTimes(at - 2)
    }
  })

  it('a withdrawal during a failed read still refuses the request', async () => {
    const h = fixture()
    h.callRead.mockImplementationOnce(async () => { h.state.rules = []; return { reason: 'busy' } })
    await expect(h.run()).rejects.toMatchObject({ previewCode: 'NOT_FOUND' })
  })
})

describe('what the editor may see', () => {
  it('withholds a result if the picked row changed during the read', async () => {
    const h = fixture()
    h.callRead.mockImplementationOnce(async () => { h.state.row.version += 1; return answer() })
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'unavailable' } })
  })

  it('withholds a successful result when the creator loses access before release', async () => {
    const h = fixture()
    h.callRead.mockImplementationOnce(async () => {
      h.describeRead.mockResolvedValueOnce({ ok: false, reason: 'operation_not_approved' })
      return answer()
    })
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'unavailable' } })
  })

  it('a later success after a continued failure cannot supply a fill', async () => {
    vi.stubEnv('INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED', 'true')
    const h = fixture()
    h.state.rules = [rule([read({ rowInput, onError: 'continue' }), read()])]
    h.callRead.mockResolvedValueOnce({ reason: 'source_error' })
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'unavailable' } })
    expect(h.callRead).toHaveBeenCalledTimes(2)
  })

  it('a target retyped to a non-scalar field stops the read', async () => {
    const h = fixture()
    h.state.unsupported = true
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'not_writable' } })
    expect(h.describeRead).not.toHaveBeenCalled()
  })

  it.each(['ownOnly', 'hidden', 'lockedField', 'locked'] as const)('checks %s before going outside and again at the offer', async (reason) => {
    for (const afterRead of [false, true]) {
      const h = fixture()
      const deny = () => {
        if (reason === 'locked') h.state.row.locked = true
        else h.state[reason] = true
      }
      if (afterRead) h.callRead.mockImplementationOnce(async () => { deny(); return answer() })
      else deny()
      expect(await h.run()).toEqual({ fill: { ready: false, reason: 'not_writable' } })
      expect(h.describeRead).toHaveBeenCalledTimes(afterRead ? 2 : 0)
      expect(h.callRead).toHaveBeenCalledTimes(afterRead ? 1 : 0)
    }
  })

  it('an unreadable row never supplies a key, and a blank key reveals nothing about the read', async () => {
    const h = fixture()
    h.readRow.mockResolvedValueOnce(null).mockResolvedValueOnce({ item: '' })
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'row_unavailable' } })
    expect(h.describeRead).not.toHaveBeenCalled()
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'nothing_found' } })
    expect(h.callRead).not.toHaveBeenCalled()
  })

  it.each([
    [answer([]), 'nothing_found'], [answer([1, 2]), 'nothing_found'], [{ reason: 'busy' }, 'busy'],
    [{ reason: 'source_error' }, 'unavailable'], [{ reason: 'principal_unauthorized' }, 'unavailable'],
    [{ reason: 'row_cap_reached' }, 'nothing_found'],
  ] as const)('withholds every detail of %j', async (output, reason) => {
    const h = fixture()
    h.callRead.mockResolvedValueOnce(output)
    expect(await h.run()).toEqual({ fill: { ready: false, reason } })
  })

  it('no record, several records and a missing key on the way are one answer, on confirmation too', async () => {
    const several = { reason: 'source_error', errorClass: 'READ_SOURCE_PROBE_SHAPE_MISMATCH' }
    const second = read({ inputs: { key: '{{steps.found.output.first.unmapped}}' } })
    for (const [actions, outputs] of [
      [[first(), second], [answer([])]], [[first(), second], [several]], [[first(), second], [answer(), answer([])]], [[first(), second], [answer(), several]],
      [[first(), branch(read()), read()], [answer(), several]],
    ] as const) {
      const h = fixture()
      h.state.rules = [rule([...actions])]
      const respond = () => { for (const output of outputs) h.callRead.mockResolvedValueOnce(output) }
      respond()
      expect(await h.run()).toEqual({ fill: { ready: false, reason: 'nothing_found' } })
      respond()
      await expect(h.run({ ...picked, recordVersion: 7, digest: '0'.repeat(64) })).rejects.toMatchObject({ writeBackCode: 'NOT_ONE_ROW' })
      expect(h.callRead).toHaveBeenCalledTimes(outputs.length * 2)
    }
  })

  it('a connection disabled during the read gives one answer, whatever was found', async () => {
    const several = { reason: 'source_error', errorClass: 'READ_SOURCE_PROBE_SHAPE_MISMATCH' }
    for (const found of [answer(), answer([]), answer([1, 2]), several, { reason: 'row_cap_reached' }]) {
      const h = fixture()
      const disabled = () => h.callRead.mockImplementationOnce(async () => {
        h.describeRead.mockResolvedValueOnce({ ok: false, reason: 'system_inactive' })
        return found
      })
      disabled()
      expect(await h.run()).toEqual({ fill: { ready: false, reason: 'unavailable' } })
      disabled()
      await expect(h.run({ ...picked, recordVersion: 7, digest: '0'.repeat(64) })).rejects.toMatchObject({ writeBackCode: 'CHANGED' })
    }
  })

  it('a conversion mismatch names only the sheet field', async () => {
    const h = fixture()
    h.callRead.mockResolvedValueOnce(answer(['SECRET']))
    expect(await h.run()).toEqual({ fill: { ready: false, reason: 'wrong_kind', fieldIds: ['fld_qty'] } })
  })
})
