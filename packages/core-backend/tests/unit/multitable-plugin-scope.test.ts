import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MultitableAPI } from '../../src/types/plugin'
import {
  MultitableObjectScopeError,
  MultitableProjectNamespaceError,
  MultitableSheetScopeError,
  MultitableUnitOfWorkScopeError,
  MultitableUnitOfWorkUnavailableError,
  assertProjectIdAllowedForPlugin,
  assertPluginOwnsObject,
  assertPluginOwnsSheet,
  claimPluginObjectScope,
  createPluginScopedMultitableApi,
  getPluginProjectNamespaces,
  isSheetOwnedByProject,
  readSheetChangeTimes,
} from '../../src/multitable/plugin-scope'
import {
  REQUEST_METADATA_SCOPE_MAX_AGE_MS,
  runWithMultitableRequestMetadataCache,
} from '../../src/multitable/request-metadata-cache'

function createScopeQuery() {
  const rows: Array<{
    sheet_id: string
    project_id: string
    object_id: string
    plugin_name: string
  }> = []

  return {
    rows,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.startsWith('INSERT INTO plugin_multitable_object_registry')) {
        const [sheetId, projectId, objectId, pluginName] = params as [string, string, string, string]
        const existing = rows.find((row) => row.project_id === projectId && row.object_id === objectId)
        if (!existing) {
          rows.push({
            sheet_id: sheetId,
            project_id: projectId,
            object_id: objectId,
            plugin_name: pluginName,
          })
        }
        return { rows: [], rowCount: 1 }
      }
      if (normalized.includes('FROM plugin_multitable_object_registry') && normalized.includes('WHERE project_id = $1')) {
        const [projectId, objectId] = params as [string, string]
        return {
          rows: rows.filter((row) => row.project_id === projectId && row.object_id === objectId),
        }
      }
      if (normalized.includes('FROM plugin_multitable_object_registry') && normalized.includes('WHERE sheet_id = $1')) {
        const [sheetId] = params as [string]
        return {
          rows: rows.filter((row) => row.sheet_id === sheetId),
        }
      }
      throw new Error(`Unhandled SQL in test: ${normalized}`)
    }),
  }
}

describe('multitable plugin scope helper', () => {
  it('derives plugin namespaces from both raw and plugin-stripped names', () => {
    expect(getPluginProjectNamespaces('plugin-after-sales')).toEqual([
      'plugin-after-sales',
      'after-sales',
    ])
    expect(getPluginProjectNamespaces('attendance')).toEqual(['attendance'])
  })

  it('allows project ids within the plugin namespace convention', () => {
    expect(() =>
      assertProjectIdAllowedForPlugin('plugin-after-sales', 'tenant_42:after-sales'),
    ).not.toThrow()
    expect(() =>
      assertProjectIdAllowedForPlugin('plugin-after-sales', 'tenant_42:plugin-after-sales'),
    ).not.toThrow()
  })

  it('rejects project ids owned by another plugin namespace', () => {
    expect(() =>
      assertProjectIdAllowedForPlugin('plugin-attendance', 'tenant_42:after-sales'),
    ).toThrow(MultitableProjectNamespaceError)
  })

  // ---------------------------------------------------------------------------
  // THE SHEET-OWNERSHIP PORT. It is what the stock-prep carry wall refuses on, and it is the one
  // provisioning method whose ANSWER is a tenancy fact rather than a schema id — so its narrowing is
  // load-bearing rather than tidy. Until these cases existed, deleting the wrapper's guard AND
  // deleting the whole wrapper both stayed green.
  // ---------------------------------------------------------------------------

  it('readSheetChangeTimes answers only for the project\'s own registered sheets and is namespace-checked', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [
        { sheet_id: 'sheet_a', changed_at: new Date('2026-12-25T01:02:03.004Z') },
        { sheet_id: 'sheet_empty', changed_at: null },
      ],
    }))
    const input = { projectId: 'tenant_42:after-sales', sheetIds: ['sheet_a', 'sheet_empty', 'sheet_theirs'] }
    await expect(readSheetChangeTimes(query, input)).resolves.toEqual([
      { sheetId: 'sheet_a', changedAt: '2026-12-25T01:02:03.004Z' },
      { sheetId: 'sheet_empty', changedAt: null },
    ])
    expect(query.mock.calls[0][0]).toContain('r.project_id = $1 AND r.sheet_id = ANY($2::text[])')
    expect(query.mock.calls[0][0]).not.toContain('version_sum')
    expect(query.mock.calls[0][0]).not.toContain('row_count')
    expect(query.mock.calls[0][1]).toEqual([input.projectId, input.sheetIds])
    await expect(readSheetChangeTimes(query, { ...input, sheetIds: [] })).resolves.toEqual([])
    expect(query).toHaveBeenCalledTimes(1)

    const delegate = vi.fn(async () => [])
    const host = { provisioning: {}, records: { readSheetChangeTimes: delegate } }
    const scoped = createPluginScopedMultitableApi(host as any, 'plugin-after-sales')
    await scoped.records.readSheetChangeTimes!(input)
    expect(delegate).toHaveBeenCalledWith(input)
    await expect(scoped.records.readSheetChangeTimes!({ ...input, projectId: 'tenant_42:attendance' }))
      .rejects.toThrow(MultitableProjectNamespaceError)
    expect(delegate).toHaveBeenCalledTimes(1)
    expect(createPluginScopedMultitableApi({ provisioning: {}, records: {} } as any, 'plugin-after-sales').records.readSheetChangeTimes)
      .toBeUndefined()
  })

  it('reads live row counts and exact version sums with the timestamp only on request', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [
        { sheet_id: 'a', changed_at: '2026-12-20T00:00:00Z', row_count: 50000, version_sum: '9007199254740993' },
        { sheet_id: 'empty', changed_at: null, row_count: 0, version_sum: '0' },
      ],
    }))
    const input = { projectId: 'tenant_a:integration-core', sheetIds: ['a', 'empty', 'other'], includeRowStats: true }
    const host = {
      provisioning: {},
      records: { readSheetChangeTimes: (args: typeof input) => readSheetChangeTimes(query, args) },
    }
    const scoped = createPluginScopedMultitableApi(host as MultitableAPI, 'plugin-integration-core')
    await expect(scoped.records.readSheetChangeTimes!(input)).resolves.toEqual([
      { sheetId: 'a', changedAt: '2026-12-20T00:00:00.000Z', rowCount: 50000, versionSum: '9007199254740993' },
      { sheetId: 'empty', changedAt: null, rowCount: 0, versionSum: '0' },
    ])
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, params] = query.mock.calls[0]
    expect(params).toEqual([input.projectId, input.sheetIds])
    expect(sql).toContain('r.project_id = $1 AND r.sheet_id = ANY($2::text[])')
    expect(sql).toMatch(/count\(\*\).*row_count/i)
    expect(sql).toMatch(/coalesce\(sum\(m.version\), 0\)::text/i)
    expect(sql).toContain('FROM meta_records m WHERE m.sheet_id = r.sheet_id')
  })

  it('bounds the count across registered sheets and skips version sums above 50000 in the same snapshot', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [
        { sheet_id: 'a', changed_at: null, row_count: 40000, version_sum: null },
        { sheet_id: 'b', changed_at: null, row_count: 10001, version_sum: null },
      ],
    }))
    const input = { projectId: 'tenant_a:integration-core', sheetIds: ['a', 'b', 'other'], includeRowStats: true }
    await expect(readSheetChangeTimes(query, input)).resolves.toStrictEqual([
      { sheetId: 'a', changedAt: null, rowCount: 40000 },
      { sheetId: 'b', changedAt: null, rowCount: 10001 },
    ])
    expect(query).toHaveBeenCalledTimes(1)
    const sql = query.mock.calls[0][0].replace(/\s+/g, ' ')
    expect(sql).toContain('r.project_id = $1 AND r.sheet_id = ANY($2::text[])')
    expect(sql).toMatch(/FROM registered r CROSS JOIN LATERAL .* LIMIT 50001 \) \w+ LIMIT 50001/i)
    expect(sql).toMatch(/CASE WHEN \(SELECT count\(\*\) FROM bounded\) <= 50000 THEN \(SELECT coalesce\(sum\(m.version\).*END AS version_sum/i)
  })

  it('isSheetOwnedByProject asks the registry for the (sheet, project) PAIR, never for the owner', async () => {
    const rows: Array<{ sheet_id: string; project_id: string }> = [
      { sheet_id: 'sheet_ours', project_id: 'tenant_42:after-sales' },
      { sheet_id: 'sheet_theirs', project_id: 'tenant_99:after-sales' },
    ]
    const query = vi.fn(async (_sql: string, params: unknown[]) => ({
      rows: rows.filter((row) => row.sheet_id === params[0] && row.project_id === params[1]).map(() => ({})),
      rowCount: 0,
    }))

    await expect(isSheetOwnedByProject(query as any, 'sheet_ours', 'tenant_42:after-sales')).resolves.toBe(true)
    // A sheet that exists but belongs to ANOTHER tenant is false — and the SQL never asked "whose is
    // it", so there is no owner id anywhere in the answer to leak.
    await expect(isSheetOwnedByProject(query as any, 'sheet_theirs', 'tenant_42:after-sales')).resolves.toBe(false)
    // No row at all is the same false: "not registered" and "someone else's" are one answer here.
    await expect(isSheetOwnedByProject(query as any, 'sheet_absent', 'tenant_42:after-sales')).resolves.toBe(false)

    for (const call of query.mock.calls) {
      expect(String(call[0])).toContain('project_id = $2')
      expect(String(call[0])).not.toContain('SELECT project_id')
    }
  })

  it('the scoped ownership port narrows on the projectId ARGUMENT, before any query', async () => {
    const delegate = vi.fn(async () => true)
    const multitable = { provisioning: { isSheetOwnedByProject: delegate }, records: {} }
    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-after-sales')

    // (a) inside the plugin's own namespace -> delegated and answered
    await expect(
      scoped.provisioning.isSheetOwnedByProject('sheet_1', 'tenant_42:after-sales'),
    ).resolves.toBe(true)
    expect(delegate).toHaveBeenCalledTimes(1)

    // (b) a FOREIGN plugin namespace -> refused, and the registry is never touched. This is the
    // assertion that reds if the guard is deleted from the wrapper.
    await expect(
      scoped.provisioning.isSheetOwnedByProject('sheet_1', 'tenant_42:attendance'),
    ).rejects.toThrow(MultitableProjectNamespaceError)
    expect(delegate).toHaveBeenCalledTimes(1)
  })

  it('the scoped provisioning surface exposes EVERY method the delegate has', () => {
    // Deleting a wrapper entirely used to be invisible: the hardcoded fake below only names the
    // methods someone remembered. In production a missing wrapper is not a missing feature but a
    // hard failure — the carry wall answers 501 on every click — so the surface is compared as a
    // SET, and the next method added to MultitableProvisioningAPI cannot ship unwrapped.
    // The COMPLETE provisioning surface as of this commit. Kept as a literal on purpose: a method
    // added to the host API and forgotten in the wrapper is caught by adding it here, which is the
    // same edit the author is already making.
    const delegateProvisioning = {
      getObjectSheetId: () => 'sheet_1',
      getFieldId: () => 'fld_1',
      getObjectField: async () => null,
      findObjectView: async () => null,
      findObjectSheet: async () => null,
      isSheetOwnedByProject: async () => false,
      resolveFieldIds: async () => ({}),
      resolveExistingObjectFieldIds: async () => ({}),
      readObjectFieldsContent: async () => ({}),
      ensureMissingObjectFields: async () => ({}),
      runObjectFieldsRepairTransaction: async () => ({}),
      ensureObject: async () => ({}),
      ensureObjectDefaultView: async () => ({}),
      ensureView: async () => ({}),
      patchObjectFieldProperty: async () => ({}),
      // B3: optional on the host; wrapped (prefix-checked) whenever the host has it.
      ensureSystemBase: async () => ({}),
      // 批次标识 BI-5: optional on the host; wrapped (namespace + overview + object scope) whenever the host has it.
      promoteObjectViewToFirst: async () => ({}),
      describeObjectSheetLayout: async () => ({}),
    }
    const scoped = createPluginScopedMultitableApi(
      { provisioning: delegateProvisioning, records: {} } as any,
      'plugin-after-sales',
    )
    for (const method of Object.keys(delegateProvisioning)) {
      expect(
        typeof (scoped.provisioning as Record<string, unknown>)[method],
        `plugin-scoped provisioning must wrap ${method}`,
      ).toBe('function')
    }
  })

  it('the READ-ONLY view probe is scoped like the write it reads back, and degrades on an older host', async () => {
    // `findObjectView` exists so a plugin can tell "this view is PROVISIONED" from "I composed an
    // id" (getObjectViewId is pure derivation and says nothing about existence) — which is what the
    // 备料 deep link decides between the 备料填写视图 and the default view on. It is the READ sibling
    // of `ensureView`, so it must be narrowed exactly like a write: project namespace first, then
    // object scope, then forward. None of those three may be droppable while the suite stays green.
    const delegate = vi.fn(async () => ({
      id: 'view_1',
      sheetId: 'sheet_1',
      name: '备料填写视图',
      type: 'grid',
      filterInfo: {},
      sortInfo: {},
      groupInfo: {},
      hiddenFieldIds: ['fld_1'],
      config: {},
    }))
    const assertObjectScope = vi.fn(async () => {})
    const scoped = createPluginScopedMultitableApi(
      { provisioning: { findObjectView: delegate }, records: {} } as any,
      'plugin-integration-core',
      { assertObjectScope },
    )

    // (a) the plugin's own namespace: object scope asserted, then forwarded.
    await expect(
      scoped.provisioning.findObjectView!({
        projectId: 'tenant_42:integration-core',
        objectId: 'plm_stock_preparation',
        viewId: 'prep-fill',
      }),
    ).resolves.toMatchObject({ id: 'view_1' })
    expect(assertObjectScope).toHaveBeenCalledWith({
      pluginName: 'plugin-integration-core',
      projectId: 'tenant_42:integration-core',
      objectId: 'plm_stock_preparation',
    })
    expect(delegate).toHaveBeenCalledTimes(1)

    // (b) an object this plugin does not own: the scope hook's refusal propagates and the read is
    //     never forwarded — a read may not be the way around a scope the write enforces.
    assertObjectScope.mockRejectedValueOnce(new Error('object scope refused'))
    await expect(
      scoped.provisioning.findObjectView!({
        projectId: 'tenant_42:integration-core',
        objectId: 'someone_elses_object',
        viewId: 'prep-fill',
      }),
    ).rejects.toThrow('object scope refused')
    expect(delegate).toHaveBeenCalledTimes(1)

    // (c) a FOREIGN plugin namespace: refused on the ARGUMENT, before the scope hook and before any
    //     query — the same wall every other provisioning method takes.
    assertObjectScope.mockClear()
    await expect(
      scoped.provisioning.findObjectView!({
        projectId: 'tenant_42:attendance',
        objectId: 'plm_stock_preparation',
        viewId: 'prep-fill',
      }),
    ).rejects.toThrow(MultitableProjectNamespaceError)
    expect(assertObjectScope).not.toHaveBeenCalled()
    expect(delegate).toHaveBeenCalledTimes(1)

    // (d) a host OLDER than the port answers null rather than throwing, so a plugin newer than its
    //     host degrades to "cannot prove it exists" — which is the fallback the deep link wants.
    const oldHost = createPluginScopedMultitableApi(
      { provisioning: {}, records: {} } as any,
      'plugin-integration-core',
      { assertObjectScope },
    )
    await expect(
      oldHost.provisioning.findObjectView!({
        projectId: 'tenant_42:integration-core',
        objectId: 'plm_stock_preparation',
        viewId: 'prep-fill',
      }),
    ).resolves.toBeNull()
  })

  it('wraps provisioning methods with namespace checks', async () => {
    const ensureObjectInScope = vi.fn(async () => ({
      baseId: 'base_legacy',
      sheet: { id: 'sheet_scoped', baseId: 'base_legacy', name: 'Ticket', description: null },
      fields: [],
    }))
    const assertObjectScope = vi.fn(async () => {})
    const assertSheetScope = vi.fn(async () => {})
    const multitable = {
      provisioning: {
        getObjectSheetId: vi.fn(() => 'sheet_1'),
        // 项目备料页's fill deep link derives its view id through this seam, so it is guarded by
        // assertProjectIdAllowedForPlugin exactly like its sheet-id sibling — and therefore has to
        // be exercised on BOTH sides here, or dropping that guard stays green.
        getObjectViewId: vi.fn(() => 'view_1'),
        // The sheet-ownership question. A BOOLEAN: the owning project id never leaves the host.
        isSheetOwnedByProject: vi.fn(async (sheetId: string, projectId: string) => (
          sheetId === 'sheet_1' && projectId === 'tenant_42:after-sales'
        )),
        getFieldId: vi.fn(() => 'fld_1'),
        findObjectSheet: vi.fn(async () => ({
          id: 'sheet_1',
          baseId: 'base_legacy',
          name: 'Ticket',
          description: null,
        })),
        resolveFieldIds: vi.fn(async () => ({
          status: 'fld_1',
        })),
        ensureObject: vi.fn(async () => ({
          baseId: 'base_legacy',
          sheet: { id: 'sheet_1', baseId: 'base_legacy', name: 'Ticket', description: null },
          fields: [],
        })),
        ensureView: vi.fn(async () => ({
          id: 'view_1',
          sheetId: 'sheet_1',
          name: 'Grid',
          type: 'grid',
          filterInfo: {},
          sortInfo: {},
          groupInfo: {},
          hiddenFieldIds: [],
          config: {},
        })),
        patchObjectFieldProperty: vi.fn(async () => ({
          id: 'fld_1',
          sheetId: 'sheet_1',
          name: 'Status',
          type: 'select',
          property: { options: [{ value: 'open' }] },
          order: 1,
        })),
        resolveExistingObjectFieldIds: vi.fn(async () => ({ status: 'fld_1' })),
        ensureMissingObjectFields: vi.fn(async () => ({ addedFieldIds: ['fld_2'], skippedExistingFieldIds: ['fld_1'] })),
      },
      records: {
        listRecords: vi.fn(),
        queryRecords: vi.fn(),
        createRecord: vi.fn(),
        getRecord: vi.fn(),
        patchRecord: vi.fn(),
        deleteRecord: vi.fn(),
      },
    }

    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-after-sales', {
      ensureObjectInScope,
      assertObjectScope,
      assertSheetScope,
    })

    expect(scoped.provisioning.getObjectSheetId('tenant_42:after-sales', 'serviceTicket')).toBe('sheet_1')
    expect(scoped.provisioning.getObjectViewId('tenant_42:after-sales', 'serviceTicket', 'default')).toBe('view_1')
    await expect(
      scoped.provisioning.isSheetOwnedByProject('sheet_1', 'tenant_42:after-sales'),
    ).resolves.toBe(true)
    // A sheet this project does not own is a plain no — the same answer an unclaimed sheet gets, so
    // the port cannot be used to find out whose it actually is.
    await expect(
      scoped.provisioning.isSheetOwnedByProject('sheet_of_another_tenant', 'tenant_42:after-sales'),
    ).resolves.toBe(false)
    expect(scoped.provisioning.getFieldId('tenant_42:after-sales', 'serviceTicket', 'status')).toBe('fld_1')
    await expect(
      scoped.provisioning.findObjectSheet({
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
      }),
    ).resolves.toMatchObject({ id: 'sheet_1' })
    await expect(
      scoped.provisioning.resolveFieldIds({
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
        fieldIds: ['status'],
      }),
    ).resolves.toEqual({ status: 'fld_1' })
    await expect(
      scoped.provisioning.ensureObject({
        projectId: 'tenant_42:after-sales',
        descriptor: { id: 'serviceTicket', name: 'Ticket', fields: [] },
      } as any),
    ).resolves.toMatchObject({
      sheet: { id: 'sheet_scoped' },
    })
    await expect(
      scoped.provisioning.patchObjectFieldProperty({
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
        fieldId: 'status',
        propertyPatch: { options: [{ value: 'open' }] },
      }),
    ).resolves.toMatchObject({ id: 'fld_1' })

    // W2: the two new provisioning methods MUST forward through the scoped wrapper
    // AND pass the object-scope check (a write capability is never bare-forwarded).
    assertObjectScope.mockClear()
    await expect(
      scoped.provisioning.resolveExistingObjectFieldIds({
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
        fieldIds: ['status'],
      }),
    ).resolves.toEqual({ status: 'fld_1' })
    expect(assertObjectScope).toHaveBeenCalledWith({
      pluginName: 'plugin-after-sales',
      projectId: 'tenant_42:after-sales',
      objectId: 'serviceTicket',
    })
    assertObjectScope.mockClear()
    await expect(
      scoped.provisioning.ensureMissingObjectFields({
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
        fields: [{ id: 'newField', name: 'New', type: 'date' }],
      } as any),
    ).resolves.toMatchObject({ addedFieldIds: ['fld_2'] })
    // Load-bearing: removing this assertObjectScope forwarding must fail the suite.
    expect(assertObjectScope).toHaveBeenCalledWith({
      pluginName: 'plugin-after-sales',
      projectId: 'tenant_42:after-sales',
      objectId: 'serviceTicket',
    })
    // A cross-namespace project id is rejected before any forward.
    await expect(
      scoped.provisioning.ensureMissingObjectFields({
        projectId: 'tenant_42:attendance',
        objectId: 'serviceTicket',
        fields: [],
      } as any),
    ).rejects.toThrow(MultitableProjectNamespaceError)

    expect(() =>
      scoped.provisioning.getObjectSheetId('tenant_42:attendance', 'serviceTicket'),
    ).toThrow(MultitableProjectNamespaceError)
    expect(() =>
      scoped.provisioning.getObjectViewId('tenant_42:attendance', 'serviceTicket', 'default'),
    ).toThrow(MultitableProjectNamespaceError)
    expect(() =>
      scoped.provisioning.getFieldId('tenant_42:attendance', 'serviceTicket', 'status'),
    ).toThrow(MultitableProjectNamespaceError)
    // The ownership question names a PROJECT, so it narrows on the projectId ARGUMENT, before the
    // registry is touched — a plugin may not ask about a project outside its own namespace. There is
    // no answer to narrow afterwards: the port returns a boolean, so it can never hand back another
    // tenant's project id — which is what an earlier id-returning cut did, since plugin namespaces
    // are per-PLUGIN, not per-tenant, and within one namespace the guard cannot separate tenants.
    await expect(
      scoped.provisioning.isSheetOwnedByProject('sheet_1', 'tenant_42:attendance'),
    ).rejects.toThrow(MultitableProjectNamespaceError)
    expect(multitable.provisioning.isSheetOwnedByProject).not.toHaveBeenCalledWith(
      'sheet_1',
      'tenant_42:attendance',
    )
    await expect(
      scoped.provisioning.findObjectSheet({
        projectId: 'tenant_42:attendance',
        objectId: 'serviceTicket',
      }),
    ).rejects.toThrow(MultitableProjectNamespaceError)
    await expect(
      scoped.provisioning.resolveFieldIds({
        projectId: 'tenant_42:attendance',
        objectId: 'serviceTicket',
        fieldIds: ['status'],
      }),
    ).rejects.toThrow(MultitableProjectNamespaceError)
    await expect(
      scoped.provisioning.ensureView({
        projectId: 'tenant_42:attendance',
        sheetId: 'sheet_1',
        descriptor: { id: 'view_1', name: 'Grid', type: 'grid' },
      } as any),
    ).rejects.toThrow(MultitableProjectNamespaceError)
    await scoped.records.listRecords({ sheetId: 'sheet_1' })
    expect(ensureObjectInScope).toHaveBeenCalledWith({
      pluginName: 'plugin-after-sales',
      projectId: 'tenant_42:after-sales',
      descriptor: { id: 'serviceTicket', name: 'Ticket', fields: [] },
    })
    expect(multitable.provisioning.ensureObject).not.toHaveBeenCalled()
    expect(assertObjectScope).toHaveBeenCalledWith({
      pluginName: 'plugin-after-sales',
      projectId: 'tenant_42:after-sales',
      objectId: 'serviceTicket',
    })
    expect(multitable.provisioning.patchObjectFieldProperty).toHaveBeenCalledWith({
      projectId: 'tenant_42:after-sales',
      objectId: 'serviceTicket',
      fieldId: 'status',
      propertyPatch: { options: [{ value: 'open' }] },
    })
    expect(assertSheetScope).toHaveBeenCalledWith({
      pluginName: 'plugin-after-sales',
      sheetId: 'sheet_1',
    })
  })

  it('claims object ownership and rejects conflicting plugins', async () => {
    const { query, rows } = createScopeQuery()

    await claimPluginObjectScope(query, {
      pluginName: 'plugin-after-sales',
      projectId: 'tenant_42:after-sales',
      objectId: 'serviceTicket',
      sheetId: 'sheet_1',
    })

    expect(rows).toEqual([
      {
        sheet_id: 'sheet_1',
        project_id: 'tenant_42:after-sales',
        object_id: 'serviceTicket',
        plugin_name: 'plugin-after-sales',
      },
    ])

    rows[0]!.plugin_name = 'plugin-attendance'

    await expect(
      claimPluginObjectScope(query, {
        pluginName: 'plugin-after-sales',
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
        sheetId: 'sheet_1',
      }),
    ).rejects.toThrow(MultitableObjectScopeError)
  })

  it('allows legacy sheets without registry rows but blocks registered foreign owners', async () => {
    const { query, rows } = createScopeQuery()

    await expect(
      assertPluginOwnsSheet(query, {
        pluginName: 'plugin-after-sales',
        sheetId: 'sheet_legacy',
      }),
    ).resolves.toBe(false)

    rows.push({
      sheet_id: 'sheet_other',
      project_id: 'tenant_42:attendance',
      object_id: 'attendanceRecord',
      plugin_name: 'plugin-attendance',
    })

    await expect(
      assertPluginOwnsSheet(query, {
        pluginName: 'plugin-after-sales',
        sheetId: 'sheet_other',
      }),
    ).rejects.toThrow(MultitableSheetScopeError)
  })

  it('blocks provisioning when a registered object belongs to another plugin', async () => {
    const { query, rows } = createScopeQuery()

    rows.push({
      sheet_id: 'sheet_other',
      project_id: 'tenant_42:after-sales',
      object_id: 'serviceTicket',
      plugin_name: 'plugin-attendance',
    })

    await expect(
      assertPluginOwnsObject(query, {
        pluginName: 'plugin-after-sales',
        projectId: 'tenant_42:after-sales',
        objectId: 'serviceTicket',
      }),
    ).rejects.toThrow(MultitableObjectScopeError)
  })

  it('binds the stock-preparation unit-of-work to the plugin and declared four-sheet scope', async () => {
    const transactionRecords = {
      queryRecords: vi.fn(async () => []),
      createRecord: vi.fn(async (input) => ({ id: 'rec_1', version: 1, data: input.data, ...input })),
      patchRecord: vi.fn(async (input) => ({ id: input.recordId, version: 2, data: input.changes, ...input })),
    }
    const hook = vi.fn(async (_input, operation) => operation(transactionRecords as any))
    const multitable = {
      provisioning: {},
      records: {
        listRecords: vi.fn(), queryRecords: vi.fn(), createRecord: vi.fn(),
        getRecord: vi.fn(), patchRecord: vi.fn(), deleteRecord: vi.fn(),
      },
    }
    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-integration-core', {
      runStockPreparationPersistUnitOfWork: hook,
    })
    const uowInput = {
      tenantId: 'tenant_1',
      sheetIds: ['sheet_project', 'sheet_batch', 'sheet_line', 'sheet_run'],
      project: { sheetId: 'sheet_project', projectId: 'business_project' },
      batch: { sheetId: 'sheet_batch', snapshotBatchId: 'batch_1' },
    }

    const result = await scoped.records.runStockPreparationPersistUnitOfWork?.(
      uowInput,
      async (records) => records.queryRecords({ sheetId: 'sheet_batch' }),
    )
    expect(result).toEqual([])
    expect(hook.mock.calls[0]?.[0]).toEqual({ ...uowInput, pluginName: 'plugin-integration-core' })
    expect(transactionRecords.queryRecords).toHaveBeenCalledWith({ sheetId: 'sheet_batch' })

    await expect(scoped.records.runStockPreparationPersistUnitOfWork?.(
      uowInput,
      async (records) => records.queryRecords({ sheetId: 'sheet_foreign' }),
    )).rejects.toThrow(MultitableUnitOfWorkScopeError)

    const runUnitOfWork = scoped.records.runStockPreparationPersistUnitOfWork as unknown as (
      input: unknown,
      operation: unknown,
    ) => Promise<unknown>
    const hookCallsBeforeInvalidInput = hook.mock.calls.length
    await expect(runUnitOfWork(uowInput, null)).rejects.toThrow('operation must be a function')
    await expect(runUnitOfWork(null, async () => null)).rejects.toThrow('input must be an object')
    expect(hook).toHaveBeenCalledTimes(hookCallsBeforeInvalidInput)
  })

  it('fails closed when the host does not provide the required unit-of-work hook', async () => {
    const multitable = {
      provisioning: {},
      records: {
        listRecords: vi.fn(), queryRecords: vi.fn(), createRecord: vi.fn(),
        getRecord: vi.fn(), patchRecord: vi.fn(), deleteRecord: vi.fn(),
      },
    }
    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-integration-core')
    await expect(scoped.records.runStockPreparationPersistUnitOfWork?.(
      {
        tenantId: 'tenant_1',
        sheetIds: ['sheet_project', 'sheet_batch', 'sheet_line', 'sheet_run'],
        project: { sheetId: 'sheet_project', projectId: 'project_1' },
        batch: { sheetId: 'sheet_batch', snapshotBatchId: 'batch_1' },
      },
      async () => null,
    )).rejects.toThrow(MultitableUnitOfWorkUnavailableError)
  })

  it('normalizes UOW sheet ids before allowlist and host handoff; whitespace variants stay out of scope', async () => {
    const transactionRecords = {
      queryRecords: vi.fn(async (input: { sheetId: string }) => [{ sheetId: input.sheetId }]),
      createRecord: vi.fn(async (input: { sheetId: string }) => ({ id: 'rec_1', version: 1, sheetId: input.sheetId })),
      patchRecord: vi.fn(async (input: { sheetId: string; recordId: string }) => ({
        id: input.recordId,
        version: 2,
        sheetId: input.sheetId,
      })),
    }
    const hook = vi.fn(async (_input, operation) => operation(transactionRecords as any))
    const multitable = {
      provisioning: {},
      records: {
        listRecords: vi.fn(), queryRecords: vi.fn(), createRecord: vi.fn(),
        getRecord: vi.fn(), patchRecord: vi.fn(), deleteRecord: vi.fn(),
      },
    }
    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-integration-core', {
      runStockPreparationPersistUnitOfWork: hook,
    })

    const paddedProjectSheetId = ' sheet_project '
    const rawInput = {
      tenantId: ' tenant_1 ',
      sheetIds: [paddedProjectSheetId, ' sheet_batch ', 'sheet_line', 'sheet_run'],
      project: { sheetId: paddedProjectSheetId, projectId: ' project_1 ' },
      batch: { sheetId: ' sheet_batch ', snapshotBatchId: ' batch_1 ' },
    }
    const normalized = {
      tenantId: 'tenant_1',
      sheetIds: ['sheet_project', 'sheet_batch', 'sheet_line', 'sheet_run'],
      project: { sheetId: 'sheet_project', projectId: 'project_1' },
      batch: { sheetId: 'sheet_batch', snapshotBatchId: 'batch_1' },
    }

    const result = await scoped.records.runStockPreparationPersistUnitOfWork?.(
      rawInput,
      async (records) => {
        // Declared (trimmed) id is in scope and reaches the host records API.
        const rows = await records.queryRecords({ sheetId: 'sheet_project' })
        // Negative leg / mutation proof: the raw padded string was on the pre-normalization
        // sheetIds array. If the allowlist were still built from raw input.sheetIds, this call
        // would succeed and the assertion below would fail. Fail closed requires the throw.
        await expect(
          records.queryRecords({ sheetId: paddedProjectSheetId }),
        ).rejects.toThrow(MultitableUnitOfWorkScopeError)
        await expect(
          records.createRecord({ sheetId: paddedProjectSheetId, data: { k: 1 } }),
        ).rejects.toThrow(MultitableUnitOfWorkScopeError)
        await expect(
          records.patchRecord({ sheetId: paddedProjectSheetId, recordId: 'rec_x', changes: { k: 2 } }),
        ).rejects.toThrow(MultitableUnitOfWorkScopeError)
        return rows
      },
    )

    expect(result).toEqual([{ sheetId: 'sheet_project' }])
    expect(hook.mock.calls[0]?.[0]).toEqual({ ...normalized, pluginName: 'plugin-integration-core' })
    expect(transactionRecords.queryRecords).toHaveBeenCalledWith({ sheetId: 'sheet_project' })
    expect(transactionRecords.queryRecords).not.toHaveBeenCalledWith({ sheetId: paddedProjectSheetId })
    expect(transactionRecords.createRecord).not.toHaveBeenCalled()
    expect(transactionRecords.patchRecord).not.toHaveBeenCalled()
  })

  it('W2: object-scope check PRECEDES the delegate for the new provisioning methods', async () => {
    // A rejecting hook must abort BEFORE the underlying read/write delegate runs —
    // a write-then-check ordering (the mutation the review flagged) must fail this test.
    const denied = new Error('scope denied')
    const assertObjectScope = vi.fn(async () => {
      throw denied
    })
    const delegate = {
      resolveExistingObjectFieldIds: vi.fn(async () => ({ status: 'fld_1' })),
      readObjectFieldsContent: vi.fn(async () => ({ status: { name: 'Status', type: 'select', property: {} } })),
      ensureMissingObjectFields: vi.fn(async () => ({ addedFieldIds: ['fld_2'], skippedExistingFieldIds: [] })),
    }
    const multitable = { provisioning: { ...delegate }, records: {} }
    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-after-sales', { assertObjectScope })

    for (const method of ['resolveExistingObjectFieldIds', 'readObjectFieldsContent', 'ensureMissingObjectFields'] as const) {
      assertObjectScope.mockClear()
      await expect(
        (scoped.provisioning as any)[method]({
          projectId: 'tenant_42:after-sales',
          objectId: 'serviceTicket',
          fieldIds: ['status'],
          fields: [],
        }),
      ).rejects.toBe(denied)
      // The hook ran; the underlying delegate did NOT (check strictly precedes delegate).
      expect(assertObjectScope).toHaveBeenCalledTimes(1)
      expect(delegate[method]).not.toHaveBeenCalled()
    }
  })

  it('W2/P2-3: runObjectFieldsRepairTransaction object-scopes every READ/WRITE surface call INSIDE the tx (findObjectSheet is discovery-only)', async () => {
    // The atomic repair runner hands the plugin a tx-bound surface. Every read/write the
    // repair makes THROUGH that surface must STILL pass assertObjectScope — scope cannot be
    // dropped just because we are inside a host transaction (never bare-forward a write).
    // findObjectSheet is discovery-only: project-namespace check, no object-scope (case c).
    const assertObjectScope = vi.fn(async () => {})
    const innerSurface = {
      findObjectSheet: vi.fn(async () => ({ id: 's', baseId: null, name: 'n', description: null })),
      resolveExistingObjectFieldIds: vi.fn(async () => ({ status: 'fld_1' })),
      readObjectFieldsContent: vi.fn(async () => ({ status: { name: 'Status', type: 'select', property: {}, order: 0 } })),
      ensureMissingObjectFields: vi.fn(async () => ({ addedFieldIds: ['fld_2'], skippedExistingFieldIds: [] })),
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const delegateRunner = vi.fn(async (fn: any) => fn(innerSurface))
    const multitable = { provisioning: { runObjectFieldsRepairTransaction: delegateRunner }, records: {} }
    const scoped = createPluginScopedMultitableApi(multitable as any, 'plugin-after-sales', { assertObjectScope })
    const SCOPE = { projectId: 'tenant_42:after-sales', objectId: 'serviceTicket' }

    // (a) happy path: the surface's write + reads all pass assertObjectScope.
    const out = await scoped.provisioning.runObjectFieldsRepairTransaction(async (tx: any) => {
      await tx.resolveExistingObjectFieldIds({ ...SCOPE, fieldIds: ['status'] })
      await tx.readObjectFieldsContent({ ...SCOPE, fieldIds: ['status'] })
      return tx.ensureMissingObjectFields({ ...SCOPE, fields: [] })
    })
    expect(out).toEqual({ addedFieldIds: ['fld_2'], skippedExistingFieldIds: [] })
    expect(delegateRunner).toHaveBeenCalledTimes(1)
    // write + two reads = 3 scoped surface calls, each via assertObjectScope.
    expect(assertObjectScope.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(assertObjectScope).toHaveBeenCalledWith({ pluginName: 'plugin-after-sales', ...SCOPE })

    // (b) a rejecting hook aborts the surface write BEFORE the inner delegate write runs.
    const denied = new Error('scope denied')
    assertObjectScope.mockImplementation(async () => {
      throw denied
    })
    innerSurface.ensureMissingObjectFields.mockClear()
    await expect(
      scoped.provisioning.runObjectFieldsRepairTransaction(async (tx: any) => tx.ensureMissingObjectFields({ ...SCOPE, fields: [] })),
    ).rejects.toBe(denied)
    expect(innerSurface.ensureMissingObjectFields).not.toHaveBeenCalled()

    // (c) a foreign-namespace project id is rejected by the surface before it delegates.
    assertObjectScope.mockImplementation(async () => {})
    await expect(
      scoped.provisioning.runObjectFieldsRepairTransaction(async (tx: any) => tx.findObjectSheet({ projectId: 'tenant_42:other-plugin', objectId: 'x' })),
    ).rejects.toThrow()
  })

  it('Y7 review MEDIUM-2: readObjectMaxFieldOrder inside the repair tx is exposed iff the host has it, and object-scoped + namespace-checked before it delegates', async () => {
    const assertObjectScope = vi.fn(async () => {})
    const base = {
      findObjectSheet: vi.fn(async () => null),
      resolveExistingObjectFieldIds: vi.fn(async () => ({})),
      readObjectFieldsContent: vi.fn(async () => ({})),
      ensureMissingObjectFields: vi.fn(async () => ({ addedFieldIds: [], skippedExistingFieldIds: [] })),
    }
    const withRead = { ...base, readObjectMaxFieldOrder: vi.fn(async () => 33) }
    const SCOPE = { projectId: 'tenant_42:after-sales', objectId: 'serviceTicket' }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const scopedOver = (inner: any) => createPluginScopedMultitableApi({ provisioning: { runObjectFieldsRepairTransaction: async (fn: any) => fn(inner) }, records: {} } as any, 'plugin-after-sales', { assertObjectScope })

    // An older host: the scoped surface does not invent the method.
    expect(await scopedOver(base).provisioning.runObjectFieldsRepairTransaction(async (tx: any) => typeof tx.readObjectMaxFieldOrder)).toBe('undefined')

    // The current host: scoped, then delegated with the read-once values.
    const scoped = scopedOver(withRead)
    expect(await scoped.provisioning.runObjectFieldsRepairTransaction(async (tx: any) => tx.readObjectMaxFieldOrder({ ...SCOPE }))).toBe(33)
    expect(assertObjectScope).toHaveBeenCalledWith({ pluginName: 'plugin-after-sales', ...SCOPE })
    expect(withRead.readObjectMaxFieldOrder).toHaveBeenCalledWith(SCOPE)

    // A rejecting scope hook stops it before the host read.
    const denied = new Error('scope denied')
    assertObjectScope.mockImplementation(async () => { throw denied })
    withRead.readObjectMaxFieldOrder.mockClear()
    await expect(scoped.provisioning.runObjectFieldsRepairTransaction(async (tx: any) => tx.readObjectMaxFieldOrder({ ...SCOPE }))).rejects.toBe(denied)
    expect(withRead.readObjectMaxFieldOrder).not.toHaveBeenCalled()

    // A foreign-namespace project id is refused before the host read.
    assertObjectScope.mockImplementation(async () => {})
    await expect(scoped.provisioning.runObjectFieldsRepairTransaction(async (tx: any) => tx.readObjectMaxFieldOrder({ projectId: 'tenant_42:other-plugin', objectId: 'x' }))).rejects.toThrow()
    expect(withRead.readObjectMaxFieldOrder).not.toHaveBeenCalled()
  })
  // P0-S S3: `overwriteMode` is the per-call opt-out of the fail-closed
  // ensureFields default. plugin-scope forwards it two ways — spread into
  // ensureObjectInScope when that hook exists, else straight through to
  // multitable.provisioning.ensureObject. This pins the scope layer.
  it('forwards overwriteMode through the scoped hook AND the no-hook fallback', async () => {
    const ensureObjectInScope = vi.fn(async () => ({
      baseId: 'base_legacy',
      sheet: { id: 'sheet_scoped', baseId: 'base_legacy', name: 'Ticket', description: null },
      fields: [],
    }))
    const ensureObject = vi.fn(async () => ({
      baseId: 'base_legacy',
      sheet: { id: 'sheet_direct', baseId: 'base_legacy', name: 'Ticket', description: null },
      fields: [],
    }))
    const buildMultitable = () => ({
      provisioning: { ensureObject, claimObjectScope: vi.fn(async () => {}) },
    })
    const input = {
      projectId: 'tenant_42:after-sales',
      descriptor: { id: 'serviceTicket', name: 'Ticket', fields: [] },
      overwriteMode: 'overwrite' as const,
    }

    const withHook = createPluginScopedMultitableApi(buildMultitable() as any, 'plugin-after-sales', {
      ensureObjectInScope,
    } as any)
    await withHook.provisioning.ensureObject(input as any)
    expect(ensureObjectInScope).toHaveBeenCalledWith(expect.objectContaining({ overwriteMode: 'overwrite' }))

    const withoutHook = createPluginScopedMultitableApi(buildMultitable() as any, 'plugin-after-sales', {} as any)
    await withoutHook.provisioning.ensureObject(input as any)
    expect(ensureObject).toHaveBeenCalledWith(expect.objectContaining({ overwriteMode: 'overwrite' }))
  })

  // The HOST wiring is the half a scope-layer mock cannot reach: both
  // provisioning hooks in src/index.ts DESTRUCTURE their input, so an option
  // absent from the destructure is silently dropped no matter what the scope
  // layer forwarded. That wiring lives inline in the server bootstrap and
  // cannot be imported without standing up the whole app, so it is pinned
  // structurally here — this is what catches a regression that reverts the
  // destructure, which a behavioural mock provably does not.
  it('both host provisioning hooks destructure and forward overwriteMode (source contract)', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const indexPath = fileURLToPath(new URL('../../src/index.ts', import.meta.url))
    const source = readFileSync(indexPath, 'utf8')

    const hooks = [...source.matchAll(/ensureObject(?:InScope)?: async \(\{([^}]*)\}\) =>/g)]
    expect(hooks.length).toBeGreaterThanOrEqual(2)
    for (const hook of hooks) {
      expect(hook[1]).toContain('overwriteMode')
      // S3: the host-owned overview stamp rides the same two destructures — dropping it from either
      // would provision the overview as an ordinary, writable, deletable sheet.
      expect(hook[1]).toMatch(/\bsystemKind\b/)
    }
    // Both hooks are among the matches (the scoped one is the shipped plugin path, the bare one its fallback).
    expect(new Set(hooks.map((hook) => hook[0].slice(0, hook[0].indexOf(':'))))).toEqual(new Set(['ensureObject', 'ensureObjectInScope']))

    // …and each forwards it on to the provisioning primitive rather than
    // destructuring it into oblivion.
    const forwards = [...source.matchAll(/ensureMultitableObject\(\{[^}]*\}\)/g)]
    expect(forwards.length).toBeGreaterThanOrEqual(1)
    for (const call of forwards) {
      expect(call[0]).toContain('overwriteMode')
      expect(call[0]).toMatch(/\bsystemKind\b/)
    }
  })

})

// W8-4 (L1): `assertSheetScope` is the plugin/sheet ownership gate and it fired once per records
// call — twice per written row on the measured 222 run (`plugin_multitable_object_registry`
// +26305 seq_scan for 13151 created rows). Memoizing it is only defensible if the memo is scoped
// to one request and cannot turn a denial into a pass, which is what these tests pin.
describe('multitable plugin scope request-scoped sheet-scope memo', () => {
  const FLAG = 'MULTITABLE_ENABLE_REQUEST_METADATA_CACHE'

  function buildScoped(assertSheetScope: ReturnType<typeof vi.fn>) {
    const records = {
      queryRecords: vi.fn(async () => []),
      createRecord: vi.fn(async () => ({ id: 'rec_1', sheetId: 'sheet_target', version: 1, data: {} })),
    }
    const scoped = createPluginScopedMultitableApi(
      { provisioning: {}, records } as any,
      'plugin-integration-core',
      { assertSheetScope } as any,
    )
    return { records, scoped }
  }

  async function writeRows(scoped: ReturnType<typeof buildScoped>['scoped'], count: number) {
    for (let index = 0; index < count; index += 1) {
      await scoped.records.queryRecords({ sheetId: 'sheet_target', filters: {} } as any)
      await scoped.records.createRecord({ sheetId: 'sheet_target', data: {} } as any)
    }
  }

  // Save/restore rather than delete: a CI runner that sets this flag globally would otherwise have
  // it wiped by the first case here, silently changing the premise of every later case in the file.
  const flagBefore = process.env[FLAG]
  afterEach(() => {
    if (flagBefore === undefined) delete process.env[FLAG]
    else process.env[FLAG] = flagBefore
    vi.restoreAllMocks()
  })

  it('asserts once per (plugin, sheet) inside a scope and once per call outside one', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => {})
    const { records, scoped } = buildScoped(assertSheetScope)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(scoped, 6)
    })
    expect(assertSheetScope).toHaveBeenCalledTimes(1)
    // The delegate still ran for every call — only the ownership probe was memoized.
    expect(records.queryRecords).toHaveBeenCalledTimes(6)
    expect(records.createRecord).toHaveBeenCalledTimes(6)

    assertSheetScope.mockClear()
    await writeRows(scoped, 6)
    expect(assertSheetScope).toHaveBeenCalledTimes(12)
  })

  it('checks the sheet again when the organization changes within one metadata scope', async () => {
    const { tenantContext } = await import('../../src/db/sharding/tenant-context')
    const mode = await import('../../src/org/multi-org-mode')
    vi.spyOn(mode, 'isMultiOrgStrict').mockReturnValue(true)
    process.env[FLAG] = 'true'
    const { records, scoped } = buildScoped(vi.fn(async () => {
      if (tenantContext.getTenantId() !== 'owner') throw new MultitableSheetScopeError('plugin-integration-core', 'sheet_target', 'unregistered')
    }))
    await runWithMultitableRequestMetadataCache(async () => {
      await tenantContext.runAsync('owner', () => writeRows(scoped, 1))
      await expect(tenantContext.runAsync('other', () => writeRows(scoped, 1))).rejects.toBeInstanceOf(MultitableSheetScopeError)
    })
    expect(records.createRecord).toHaveBeenCalledOnce()
  })

  it('re-asserts in a second scope, so ownership is re-derived per request', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => {})
    const { scoped } = buildScoped(assertSheetScope)

    await runWithMultitableRequestMetadataCache(async () => { await writeRows(scoped, 3) })
    await runWithMultitableRequestMetadataCache(async () => { await writeRows(scoped, 3) })

    expect(assertSheetScope).toHaveBeenCalledTimes(2)
  })

  it('never memoizes a REFUSAL: a throwing assertion throws on every call', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => {
      throw new MultitableSheetScopeError('plugin-integration-core', 'sheet_target', 'plugin-other')
    })
    const { records, scoped } = buildScoped(assertSheetScope)

    await runWithMultitableRequestMetadataCache(async () => {
      for (let index = 0; index < 3; index += 1) {
        await expect(
          scoped.records.createRecord({ sheetId: 'sheet_target', data: {} } as any),
        ).rejects.toBeInstanceOf(MultitableSheetScopeError)
      }
    })

    expect(assertSheetScope).toHaveBeenCalledTimes(3)
    expect(records.createRecord).not.toHaveBeenCalled()
  })

  it('memoizes per (plugin, sheet) pair, never per sheet alone', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => {})
    const first = buildScoped(assertSheetScope)
    const second = createPluginScopedMultitableApi(
      { provisioning: {}, records: first.records } as any,
      'plugin-after-sales',
      { assertSheetScope } as any,
    )

    await runWithMultitableRequestMetadataCache(async () => {
      await first.scoped.records.createRecord({ sheetId: 'sheet_target', data: {} } as any)
      await second.records.createRecord({ sheetId: 'sheet_target', data: {} } as any)
      await first.scoped.records.createRecord({ sheetId: 'sheet_other', data: {} } as any)
      // Repeats of all three, none of which may re-assert.
      await first.scoped.records.createRecord({ sheetId: 'sheet_target', data: {} } as any)
      await second.records.createRecord({ sheetId: 'sheet_target', data: {} } as any)
      await first.scoped.records.createRecord({ sheetId: 'sheet_other', data: {} } as any)
    })

    // One assertion per DISTINCT pair: two plugins x sheet_target is two, plus sheet_other.
    expect(assertSheetScope).toHaveBeenCalledTimes(3)
    expect(assertSheetScope.mock.calls.map((call) => call[0])).toEqual([
      { pluginName: 'plugin-integration-core', sheetId: 'sheet_target' },
      { pluginName: 'plugin-after-sales', sheetId: 'sheet_target' },
      { pluginName: 'plugin-integration-core', sheetId: 'sheet_other' },
    ])
  })

  it('withMetadataCache is a passthrough while the flag is off (no memo at all)', async () => {
    delete process.env[FLAG]
    const assertSheetScope = vi.fn(async () => {})
    const { scoped } = buildScoped(assertSheetScope)

    const result = await scoped.records.withMetadataCache!(async () => {
      await writeRows(scoped, 4)
      return 'returned-through'
    })

    expect(result).toBe('returned-through')
    expect(assertSheetScope).toHaveBeenCalledTimes(8)
  })

  // W9: the scope layer adds an ownership assertion, not SQL, so whether a list filter works is a
  // property of the surface underneath. It may FORWARD that declaration and must never invent it —
  // a plugin that trusts an invented `true` sends a list to a host that rejects it.
  it('forwards supportsFilterValueLists only when the wrapped host declares it', async () => {
    const records = {
      listRecords: vi.fn(async () => []),
      queryRecords: vi.fn(async () => []),
      createRecord: vi.fn(async () => ({ id: 'rec_1', sheetId: 'sheet_1', version: 1, data: {} })),
      getRecord: vi.fn(async () => ({ id: 'rec_1', sheetId: 'sheet_1', version: 1, data: {} })),
      patchRecord: vi.fn(async () => ({ id: 'rec_1', sheetId: 'sheet_1', version: 2, data: {} })),
      deleteRecord: vi.fn(async () => ({ id: 'rec_1', sheetId: 'sheet_1', version: 2 })),
    }

    const declaring = createPluginScopedMultitableApi(
      { provisioning: {}, records: { ...records, supportsFilterValueLists: true } } as any,
      'plugin-integration-core',
      {} as any,
    )
    expect(declaring.records.supportsFilterValueLists).toBe(true)

    const silent = createPluginScopedMultitableApi(
      { provisioning: {}, records } as any,
      'plugin-integration-core',
      {} as any,
    )
    expect(silent.records.supportsFilterValueLists).toBeUndefined()

    const denying = createPluginScopedMultitableApi(
      { provisioning: {}, records: { ...records, supportsFilterValueLists: false } } as any,
      'plugin-integration-core',
      {} as any,
    )
    expect(denying.records.supportsFilterValueLists).toBeUndefined()
  })

  it('withMetadataCache rejects a non-function operation', async () => {
    process.env[FLAG] = 'true'
    const { scoped } = buildScoped(vi.fn(async () => {}))

    await expect(
      (scoped.records.withMetadataCache as (op: unknown) => Promise<unknown>)('not-a-function'),
    ).rejects.toBeInstanceOf(TypeError)
  })

  // "Two concurrent requests each get their own store" is the entire reason memoizing a security
  // hook is defensible here, and a serial test cannot tell AsyncLocalStorage apart from a
  // module-level `let store` with save/restore. This one interleaves: each scope must re-assert a
  // pair the OTHER scope already passed, in both directions, while both are still open.
  it('never lets one open scope inherit a concurrent scope’s passed assertion', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => {})
    const { scoped } = buildScoped(assertSheetScope)

    const gate = () => {
      let open = (): void => {}
      const passed = new Promise<void>((resolve) => { open = resolve })
      return { passed, open }
    }
    const aAsserted = gate()
    const bAsserted = gate()
    const aCrossed = gate()
    const bCrossed = gate()

    const scopeA = runWithMultitableRequestMetadataCache(async () => {
      await scoped.records.createRecord({ sheetId: 'sheet_a', data: {} } as any) // assert #1
      aAsserted.open()
      await bAsserted.passed
      // B has just passed sheet_b. A has not, and must not inherit it.
      await scoped.records.createRecord({ sheetId: 'sheet_b', data: {} } as any) // assert #3
      aCrossed.open()
      await bCrossed.passed
      // A's own pair is still memoized inside A.
      await scoped.records.createRecord({ sheetId: 'sheet_a', data: {} } as any) // no assert
    })

    const scopeB = runWithMultitableRequestMetadataCache(async () => {
      await aAsserted.passed
      await scoped.records.createRecord({ sheetId: 'sheet_b', data: {} } as any) // assert #2
      bAsserted.open()
      await aCrossed.passed
      // A passed sheet_a while B was open. B must still assert it for itself.
      await scoped.records.createRecord({ sheetId: 'sheet_a', data: {} } as any) // assert #4
      bCrossed.open()
    })

    await Promise.all([scopeA, scopeB])

    // 4, not 3: a shared store would let A skip sheet_b (B already passed it in the same store).
    expect(assertSheetScope).toHaveBeenCalledTimes(4)
    expect(assertSheetScope.mock.calls.map((call) => (call as any[])[0])).toEqual([
      { pluginName: 'plugin-integration-core', sheetId: 'sheet_a' },
      { pluginName: 'plugin-integration-core', sheetId: 'sheet_b' },
      { pluginName: 'plugin-integration-core', sheetId: 'sheet_b' },
      { pluginName: 'plugin-integration-core', sheetId: 'sheet_a' },
    ])
  })

  // The caller chooses how long a scope lasts, so the ownership re-check interval is capped by the
  // mechanism rather than by the apply writer's "one scope = one chunk" convention.
  it('re-asserts once the scope is older than the max age', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => {})
    const { scoped } = buildScoped(assertSheetScope)

    let clock = 1_757_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(scoped, 3)
      expect(assertSheetScope).toHaveBeenCalledTimes(1)

      clock += REQUEST_METADATA_SCOPE_MAX_AGE_MS + 1
      // Same scope; the memo simply stops serving, so ownership is re-derived on every call again.
      await writeRows(scoped, 3)
    })

    expect(assertSheetScope).toHaveBeenCalledTimes(7)
  })

  // P0-S S4: in the DEFAULT `observe` mode the host does not throw for an UNREGISTERED sheet — it
  // logs "plugin X accessed unregistered sheet Y" and returns. From this layer that return looks
  // exactly like a pass, so memoizing it would thin that warning from one line per records call to
  // one line per scope, which is the signal used to decide whether the registry backfill is far
  // enough along to flip the mode to `enforce`. The host reports `registered: false`; it must not
  // be memoized.
  it('does not memoize a tolerated UNREGISTERED sheet (observe mode keeps warning per call)', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => ({ registered: false }))
    const { scoped } = buildScoped(assertSheetScope as any)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(scoped, 4)
    })

    expect(assertSheetScope).toHaveBeenCalledTimes(8)
  })

  it('memoizes an explicitly REGISTERED pass', async () => {
    process.env[FLAG] = 'true'
    const assertSheetScope = vi.fn(async () => ({ registered: true }))
    const { scoped } = buildScoped(assertSheetScope as any)

    await runWithMultitableRequestMetadataCache(async () => {
      await writeRows(scoped, 4)
    })

    expect(assertSheetScope).toHaveBeenCalledTimes(1)
  })

  // The host hook is the only implementation of this contract and it lives inline in the server
  // bootstrap, where a behavioural mock cannot reach it: if it stopped returning `registered`, the
  // observe-mode tolerance above would start being memoized again and no unit test would notice.
  it('the host assertSheetScope hook reports registration status (source contract)', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const indexPath = fileURLToPath(new URL('../../src/index.ts', import.meta.url))
    const source = readFileSync(indexPath, 'utf8')

    const hook = source.slice(source.indexOf('assertSheetScope: async ('))
    const body = hook.slice(0, hook.indexOf('runStockPreparationPersistUnitOfWork'))
    expect(body).toContain('return { registered: ownsSheet }')
  })
})
