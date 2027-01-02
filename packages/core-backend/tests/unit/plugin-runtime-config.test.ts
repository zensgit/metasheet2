import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePluginRuntimeConfig } from '../../src/plugin-runtime-config'

describe('plugin runtime config resolution', () => {
  it('keeps non-integration plugins unconfigured', () => {
    const config = resolvePluginRuntimeConfig('plugin-view-kanban', {
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: '[{"actionId":"plm.stock-preparation.pull-bom.v1"}]',
    })

    expect(config).toEqual({})
  })

  it('does not parse table-action env for unrelated plugins', () => {
    expect(resolvePluginRuntimeConfig('plugin-view-kanban', {
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: '{not-json',
    })).toEqual({})
  })

  it('injects table-action config only into plugin-integration-core', () => {
    const stockAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      source: {
        kind: 'data-source:sql-readonly',
        externalSystemId: 'ext_plm_sql',
      },
      target: {
        sheetId: 'sheet_stock',
      },
    }
    const genericAction = {
      actionId: 'custom.lookup.v1',
      source: { externalSystemId: 'ext_lookup' },
      target: { sheetId: 'sheet_lookup' },
    }

    const config = resolvePluginRuntimeConfig('plugin-integration-core', {
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([stockAction]),
      INTEGRATION_CORE_TABLE_ACTIONS_JSON: JSON.stringify({ lookup: genericAction }),
    })

    expect(config).toEqual({
      stockPreparationTableActions: [stockAction],
      tableActions: { lookup: genericAction },
    })
  })

  describe('selected dispatch sandbox', () => {
    const plugin = 'plugin-integration-core'
    const first = 'plm_stock_preparation_sandbox_first'
    const second = 'plm_stock_preparation_sandbox-second'
    const capture = 'STOCK_PREP_SANDBOX_CAPTURE_SELECTED_DISPATCH_PREVIEWS_ENABLED'
    const reduction = 'STOCK_PREP_SANDBOX_SELECTED_REDUCTIONS_ENABLED'
    const targets = 'STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS'
    const env = {
      STOCK_PREP_SANDBOX_MODE: 'true',
      MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED: 'true',
      [targets]: ` ${first}, ${second} `,
      [capture]: 'true',
      [reduction]: 'true',
    }
    const invalid = [undefined, '', 'false', '1', 'TRUE', ' true', 'true ', 'yes', 'on']

    it('requires deployment opt-in independently of both table action JSON objects', () => {
      const injected = { stockPrepApplySandbox: { enabled: true, captureSelectedDispatchPreviews: true, enableSelectedReductions: true } }
      const config = resolvePluginRuntimeConfig(plugin, {
        ...env,
        [capture]: undefined,
        INTEGRATION_CORE_TABLE_ACTIONS_JSON: JSON.stringify(injected),
        INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify(injected),
      })
      expect(config).toEqual({ tableActions: injected, stockPreparationTableActions: injected })
      expect(resolvePluginRuntimeConfig(plugin, {})).toStrictEqual({})
      expect(resolvePluginRuntimeConfig('plugin-view-kanban', env)).toStrictEqual({})
    })

    it('binds only the deployment allowlist when all gates are exact', () => {
      expect(resolvePluginRuntimeConfig(plugin, env)).toStrictEqual({
        stockPrepApplySandbox: {
          enabled: true,
          allowedTargetObjectIds: [first, second],
          captureSelectedDispatchPreviews: true,
          enableSelectedReductions: true,
        },
      })
    })

    it.each(['STOCK_PREP_SANDBOX_MODE', 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED', capture])(
      'omits the policy without literal true for %s, even with reductions enabled',
      key => {
        for (const value of invalid) {
          expect(resolvePluginRuntimeConfig(plugin, { ...env, [key]: value })).toStrictEqual({})
        }
      },
    )

    it('never infers reduction permission from preview capture', () => {
      for (const value of invalid) {
        expect(resolvePluginRuntimeConfig(plugin, { ...env, [reduction]: value }).stockPrepApplySandbox)
          .toMatchObject({ captureSelectedDispatchPreviews: true, enableSelectedReductions: false })
      }
    })

    it('rejects absent, empty, mixed, malformed and direct project targets', () => {
      for (const value of [undefined, '', '  ', ' , , ', '*', 'plm_stock_preparation', first + ',other',
        'plm_stock_preparation_sandboxed', first + ' invalid', 'plm_stock_preparation_sandbox_p_' + 'a'.repeat(24)]) {
        expect(resolvePluginRuntimeConfig(plugin, { ...env, [targets]: value })).toStrictEqual({})
      }
    })

    it('rechecks revocations on the same plugin context without enabling an initially dormant runtime', () => {
      const current: NodeJS.ProcessEnv = { ...env }
      const config = resolvePluginRuntimeConfig(plugin, current)
      current[reduction] = 'false'
      expect(config.stockPrepApplySandbox).toMatchObject({ enableSelectedReductions: false })
      current[targets] = second
      expect(config.stockPrepApplySandbox).toMatchObject({ allowedTargetObjectIds: [second] })
      delete current.STOCK_PREP_SANDBOX_MODE
      expect(config.stockPrepApplySandbox).toBeUndefined()
      const dormant = resolvePluginRuntimeConfig(plugin, current)
      current.STOCK_PREP_SANDBOX_MODE = 'true'
      expect(dormant).toStrictEqual({})
    })
  })

  it('injects C6 test failure injection config only when explicitly deploy-enabled', () => {
    const config = resolvePluginRuntimeConfig('plugin-integration-core', {
      METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED: 'true',
      INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON: JSON.stringify({
        enabled: true,
        pipelineId: 'pipe_c6',
        targetSystemId: 'target_c6',
        targetDataSourceId: 'writable-ds',
        targetObject: 'public.target_items',
        environment: 'sandbox',
        failWriteOrdinal: 2,
      }),
    })

    expect(config).toEqual({
      c6TestFailureInjection: {
        deployEnabled: true,
        enabled: true,
        pipelineId: 'pipe_c6',
        targetSystemId: 'target_c6',
        targetDataSourceId: 'writable-ds',
        targetObject: 'public.target_items',
        environment: 'sandbox',
        failWriteOrdinal: 2,
      },
    })
  })

  it('keeps C6 test failure injection default-off without the deploy flag', () => {
    const config = resolvePluginRuntimeConfig('plugin-integration-core', {
      INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON: JSON.stringify({
        enabled: true,
        pipelineId: 'pipe_c6',
        targetSystemId: 'target_c6',
        targetDataSourceId: 'writable-ds',
        targetObject: 'public.target_items',
        environment: 'sandbox',
      }),
    })

    expect(config).toEqual({
      c6TestFailureInjection: {
        deployEnabled: false,
        enabled: true,
        pipelineId: 'pipe_c6',
        targetSystemId: 'target_c6',
        targetDataSourceId: 'writable-ds',
        targetObject: 'public.target_items',
        environment: 'sandbox',
      },
    })
  })

  it('fails closed on invalid JSON', () => {
    expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: '{not-json',
    })).toThrow('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON must be valid JSON')
  })

  it('fails closed when table-action env is not an array or object', () => {
    expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
      INTEGRATION_CORE_TABLE_ACTIONS_JSON: '"not-an-action-list"',
    })).toThrow('INTEGRATION_CORE_TABLE_ACTIONS_JSON must be a JSON array or object')
  })

  it('fails closed when C6 test failure injection config is not an object', () => {
    expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
      INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON: '["not-an-object"]',
    })).toThrow('INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON must be a JSON object')
  })
  // Customer-pack catalog: the env names a FILE, because a pack is deploy-time DATA (≈20 extension
  // columns plus dictionaries of hundreds of entries) that an environment variable cannot carry —
  // the catalog module says so explicitly and offers no env fallback of its own.
  describe('customer pack catalog', () => {
    const ENV_KEY = 'INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH'
    let tmpDir: string

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'pack-catalog-'))
    })
    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true })
    })

    function writePackFile(contents: string): string {
      const file = join(tmpDir, 'packs.json')
      writeFileSync(file, contents, 'utf8')
      return file
    }

    it('omits the key entirely when unset — an empty catalog refuses every packId', () => {
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {})
      expect('stockPreparationCustomerPacks' in config).toBe(false)
    })

    it('reads the pack map off the named file', () => {
      const file = writePackFile(JSON.stringify({
        'factory-a': { packId: 'factory-a', packVersion: 1, extensionFields: [] },
      }))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.stockPreparationCustomerPacks).toEqual({
        'factory-a': { packId: 'factory-a', packVersion: 1, extensionFields: [] },
      })
    })

    it('fails closed — and LOUDLY — when the path is unreadable, rather than degrading to empty', () => {
      // A typo in the path must not look exactly like "no packs configured".
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
        [ENV_KEY]: join(tmpDir, 'does-not-exist.json'),
      })).toThrow(`${ENV_KEY} points at a file that could not be read`)
    })

    it('never echoes the configured path in the error (values-free: paths are deployment topology)', () => {
      const secretish = join(tmpDir, 'absent-host-specific-name.json')
      try {
        resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: secretish })
        throw new Error('expected a throw')
      } catch (error) {
        expect((error as Error).message).not.toContain(secretish)
        expect((error as Error).message).toContain(ENV_KEY)
      }
    })

    it('fails closed on malformed JSON', () => {
      const file = writePackFile('{not-json')
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a file containing valid JSON`)
    })

    it('fails closed when the file is not an object keyed by packId', () => {
      const file = writePackFile('[{"packId":"factory-a"}]')
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a JSON object keyed by packId`)
    })

    it('is inert for any other plugin', () => {
      const file = writePackFile(JSON.stringify({ 'factory-a': {} }))
      expect(resolvePluginRuntimeConfig('plugin-after-sales', { [ENV_KEY]: file })).toEqual({})
    })
  })

  // The source->`ext_` field mapping is the OTHER half of the pack line: a pack declares which
  // tenant columns exist, the mapping declares where their values come from. It is the same kind of
  // deploy-time artifact (a tenant's own legacy column names) read by the same file-path posture, so
  // it shares the pack reader rather than growing a parallel one that could drift from it.
  //
  // Before this key existed, the plugin's mapper had NO producer: `computeDryRun` took an
  // `extFieldMapping` parameter that nothing on any route ever passed, so no production path could
  // produce an `ext_` value at all.
  describe('stock preparation customer pack organizations', () => {
    const ENV_KEY = 'INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACK_ORGS_PATH'

    it('reads the named file, omits the key when unset, and refuses a file that is not an object', () => {
      const directory = mkdtempSync(join(tmpdir(), 'customer-pack-orgs-'))
      try {
        const file = join(directory, 'customer-pack-orgs.json')
        const bindings = { bindings: [{ packId: 'factory-a', orgId: 'org-a' }] }
        writeFileSync(file, JSON.stringify(bindings), 'utf8')
        expect(resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }).stockPreparationCustomerPackOrgs)
          .toEqual(bindings)
        expect(resolvePluginRuntimeConfig('plugin-integration-core', {})).not.toHaveProperty('stockPreparationCustomerPackOrgs')
        writeFileSync(file, '[]', 'utf8')
        expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })).toThrow(ENV_KEY)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })
  })

  describe('stock preparation ext field mapping', () => {
    const ENV_KEY = 'INTEGRATION_CORE_STOCK_PREPARATION_EXT_FIELD_MAPPING_PATH'
    let tmpDir: string

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'ext-field-mapping-'))
    })
    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true })
    })

    function writeMappingFile(contents: string): string {
      const file = join(tmpDir, 'ext-field-mapping.json')
      writeFileSync(file, contents, 'utf8')
      return file
    }

    const MAPPING = {
      packId: 'factory-a',
      mappingId: 'factory-a-legacy',
      mappingVersion: 1,
      mappings: [{ sourceColumn: 'Designer', target: 'ext_designer' }],
    }

    it('omits the key entirely when unset — the mapper stays dormant and no ext_ value is produced', () => {
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {})
      expect('stockPreparationExtFieldMapping' in config).toBe(false)
    })

    it('reads the mapping off the named file', () => {
      const file = writeMappingFile(JSON.stringify(MAPPING))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.stockPreparationExtFieldMapping).toEqual(MAPPING)
    })

    it('fails closed — and LOUDLY — when the path is unreadable, rather than degrading to no mapping', () => {
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
        [ENV_KEY]: join(tmpDir, 'does-not-exist.json'),
      })).toThrow(`${ENV_KEY} points at a file that could not be read`)
    })

    it('never echoes the configured path in the error (values-free: paths are deployment topology)', () => {
      const secretish = join(tmpDir, 'absent-host-specific-name.json')
      try {
        resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: secretish })
        throw new Error('expected a throw')
      } catch (error) {
        expect((error as Error).message).not.toContain(secretish)
        expect((error as Error).message).toContain(ENV_KEY)
      }
    })

    it('fails closed on malformed JSON', () => {
      const file = writeMappingFile('{not-json')
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a file containing valid JSON`)
    })

    it('fails closed when the file is not a JSON object', () => {
      const file = writeMappingFile(JSON.stringify([MAPPING]))
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a JSON object`)
    })

    it('is inert for any other plugin', () => {
      const file = writeMappingFile(JSON.stringify(MAPPING))
      expect(resolvePluginRuntimeConfig('plugin-after-sales', { [ENV_KEY]: file })).toEqual({})
    })

    // The pack key keeps its own, more specific shape message: sharing a reader must not blur the
    // diagnosis a deployer gets.
    it('leaves the pack catalog`s shape message unchanged', () => {
      const packFile = join(tmpDir, 'packs.json')
      writeFileSync(packFile, '[{"packId":"factory-a"}]', 'utf8')
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
        INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH: packFile,
      })).toThrow('INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH must point at a JSON object keyed by packId')
    })

    // Both keys are independent: configuring one must not require or disturb the other.
    it('carries both keys side by side', () => {
      const packFile = join(tmpDir, 'packs.json')
      writeFileSync(packFile, JSON.stringify({ 'factory-a': { packId: 'factory-a' } }), 'utf8')
      const mappingFile = writeMappingFile(JSON.stringify(MAPPING))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {
        INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH: packFile,
        [ENV_KEY]: mappingFile,
      })
      expect(config.stockPreparationCustomerPacks).toEqual({ 'factory-a': { packId: 'factory-a' } })
      expect(config.stockPreparationExtFieldMapping).toEqual(MAPPING)
    })
  })

  // B2a TRIAL REGISTRATION — the third artifact on this reader, and the only one that ARMS a gate
  // rather than feeding one.
  //
  // The pack and the mapping are INPUTS to a capability: without them nothing produces an `ext_`
  // value. This key is the reverse. Unset -> omitted -> the plugin's registry is null -> the B2a gate
  // is DORMANT and every stock-prep source read behaves exactly as it did before. SET -> ARMED, and
  // every gated stock-prep read must match a live, in-scope, unexpired registration.
  //
  // Which is why the "unreadable/malformed -> THROW" tests below carry more weight here than for
  // either sibling: a typo in this path must never be indistinguishable from "no registry
  // configured", because that difference is the difference between a gate and no gate.
  //
  // Before this key existed, `B2a` had ZERO occurrences in main's tracked code — the registration /
  // scope / expiry / no-reuse mechanism the v9.1 review asked for lived only in prose.
  describe('b2a trial registry', () => {
    const ENV_KEY = 'INTEGRATION_CORE_B2A_REGISTRY_PATH'
    let tmpDir: string

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'b2a-registry-'))
    })
    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true })
    })

    function writeRegistryFile(contents: string): string {
      const file = join(tmpDir, 'b2a-registry.json')
      writeFileSync(file, contents, 'utf8')
      return file
    }

    const REGISTRY = {
      registryId: 'b2a-2026-q3',
      registryVersion: 1,
      registrations: [{
        registrationId: 'b2a-factory-a-plm',
        tenantScope: 'tenant_1',
        sourceSystemType: 'data-source:sql-readonly',
        sourceBindingRef: 'plm_sql_source',
        projectDataScope: { dataScopeRefs: ['P-001'] },
        objectScope: { sourceObjects: ['DN_PDM_PathExAttrInfo'] },
        purpose: 'stock-preparation.table-action',
        ownerPrincipalRef: 'owner-ref-a',
        authorizationRef: 'auth-ref-a',
        operationRef: 'op-ref-a',
        effectiveAt: '2026-08-01T00:00:00Z',
        expiresAt: '2026-09-01T00:00:00Z',
        forbidReuse: true,
        sourceReadOperationLimit: 1,
        artifactReplayLimit: 0,
        consumptionState: 'unconsumed',
        consumedAt: null,
        b2bMigrationCondition: 'migrate onto the generalized binding before expiry',
        expiryHandling: 'deny_replay',
        status: 'active',
        registrationVersion: 1,
      }],
    }

    it('omits the key entirely when unset — the B2a gate stays dormant and nothing is gated', () => {
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {})
      expect('b2aTrialRegistry' in config).toBe(false)
    })

    it('reads the registry off the named file', () => {
      const file = writeRegistryFile(JSON.stringify(REGISTRY))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.b2aTrialRegistry).toEqual(REGISTRY)
    })

    // A typo in the path must NOT look exactly like "no registry configured".
    it('fails closed — and LOUDLY — when the path is unreadable, rather than degrading to no gate', () => {
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
        [ENV_KEY]: join(tmpDir, 'does-not-exist.json'),
      })).toThrow(`${ENV_KEY} points at a file that could not be read`)
    })

    it('never echoes the configured path in the error (values-free: paths are deployment topology)', () => {
      const secretish = join(tmpDir, 'absent-host-specific-name.json')
      try {
        resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: secretish })
        throw new Error('expected a throw')
      } catch (error) {
        expect((error as Error).message).not.toContain(secretish)
        expect((error as Error).message).toContain(ENV_KEY)
      }
    })

    it('fails closed on malformed JSON', () => {
      const file = writeRegistryFile('{not-json')
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a file containing valid JSON`)
    })

    // The shape message is this key's OWN: sharing a reader must not blur the diagnosis a deployer
    // gets, and an ARRAY of entries with no envelope is the plausible mistake here.
    it('fails closed when the file is not a JSON object, naming the shape this key wants', () => {
      const file = writeRegistryFile(JSON.stringify(REGISTRY.registrations))
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a JSON object with registryId, registryVersion and registrations`)
    })

    it('is inert for any other plugin', () => {
      const file = writeRegistryFile(JSON.stringify(REGISTRY))
      expect(resolvePluginRuntimeConfig('plugin-after-sales', { [ENV_KEY]: file })).toEqual({})
    })

    // The host is a READER, not a validator: entry-level rules (strict ISO, the window cap, required
    // owner/b2bCondition/expiryHandling, the closed key set) live in the plugin and fail at plugin
    // activation. Keeping the host dumb here is deliberate — one authority over what a registration
    // may say, not two that could drift.
    it('does not second-guess the entry contents; the plugin owns that validation', () => {
      const file = writeRegistryFile(JSON.stringify({ registryId: 'r', registryVersion: 1, registrations: [{ nonsense: true }] }))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.b2aTrialRegistry).toEqual({ registryId: 'r', registryVersion: 1, registrations: [{ nonsense: true }] })
    })

    // All three keys are independent: arming the gate must not require or disturb the other two.
    it('carries all three deploy-file keys side by side', () => {
      const packFile = join(tmpDir, 'packs.json')
      writeFileSync(packFile, JSON.stringify({ 'factory-a': { packId: 'factory-a' } }), 'utf8')
      const mappingFile = join(tmpDir, 'ext-field-mapping.json')
      writeFileSync(mappingFile, JSON.stringify({ packId: 'factory-a' }), 'utf8')
      const registryFile = writeRegistryFile(JSON.stringify(REGISTRY))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {
        INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH: packFile,
        INTEGRATION_CORE_STOCK_PREPARATION_EXT_FIELD_MAPPING_PATH: mappingFile,
        [ENV_KEY]: registryFile,
      })
      expect(config.stockPreparationCustomerPacks).toEqual({ 'factory-a': { packId: 'factory-a' } })
      expect(config.stockPreparationExtFieldMapping).toEqual({ packId: 'factory-a' })
      expect(config.b2aTrialRegistry).toEqual(REGISTRY)
    })

    // Arming the B2a gate must not change what any OTHER key resolves to.
    it('leaves the rest of the resolved config untouched', () => {
      const registryFile = writeRegistryFile(JSON.stringify(REGISTRY))
      const withoutRegistry = resolvePluginRuntimeConfig('plugin-integration-core', {})
      const withRegistry = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: registryFile })
      const { b2aTrialRegistry: _armed, ...rest } = withRegistry
      expect(rest).toEqual(withoutRegistry)
    })
  })

  // 通知下一步 (light 备料 handoff) — the fourth artifact on `readDeployJsonObjectFile`, and the one
  // where "fail closed loudly" is about SILENCE rather than about data.
  //
  // For a pack or a mapping, a typo'd path degrades to "no extension columns" and somebody notices
  // the missing columns within a screen. For a NOTIFICATION CHAIN it degrades to "notify nobody",
  // which is indistinguishable from a working deployment right up until the day the warehouse asks
  // why it never heard about a finished 备料. That is why the malformed cases below assert a THROW.
  describe('stock preparation handoff chain', () => {
    const ENV_KEY = 'INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH'
    let tmpDir: string

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'stock-prep-handoff-'))
    })
    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true })
    })

    function writeHandoffFile(contents: string): string {
      const file = join(tmpDir, 'handoff.json')
      writeFileSync(file, contents, 'utf8')
      return file
    }

    const HANDOFF = {
      steps: [
        { key: 'prep_entry', handlerUserIds: ['u-zhang'] },
        { key: 'process', handlerUserIds: ['u-li'] },
        { key: 'final_review', handlerUserIds: ['u-wang'] },
      ],
      notify: { groupDestinationId: 'dest-prep-team' },
      terminal: { groupDestinationIds: ['dest-warehouse', 'dest-purchasing'], exportPath: '/stock-prep' },
    }

    it('omits the key entirely when unset — the advance route refuses with a named 501', () => {
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {})
      expect('stockPreparationHandoff' in config).toBe(false)
    })

    it('reads the chain off the named file', () => {
      const file = writeHandoffFile(JSON.stringify(HANDOFF))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.stockPreparationHandoff).toEqual(HANDOFF)
    })

    // "typo" must never be indistinguishable from "nothing configured" when the difference is
    // whether anyone gets told anything at all.
    it('fails closed — and LOUDLY — when the path is unreadable, rather than degrading to silence', () => {
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
        [ENV_KEY]: join(tmpDir, 'does-not-exist.json'),
      })).toThrow(`${ENV_KEY} points at a file that could not be read`)
    })

    it('never echoes the configured path in the error (values-free: paths are deployment topology)', () => {
      const secretish = join(tmpDir, 'absent-host-specific-name.json')
      try {
        resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: secretish })
        throw new Error('expected a throw')
      } catch (error) {
        expect((error as Error).message).not.toContain(secretish)
        expect((error as Error).message).toContain(ENV_KEY)
      }
    })

    it('fails closed on malformed JSON', () => {
      const file = writeHandoffFile('{not-json')
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a file containing valid JSON`)
    })

    // The plausible mistake for this key is writing the bare steps ARRAY with no envelope, so the
    // shape message names what this key actually wants rather than a generic "JSON object".
    it('fails closed when the file is not a JSON object, naming the shape this key wants', () => {
      const file = writeHandoffFile(JSON.stringify(HANDOFF.steps))
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file }))
        .toThrow(`${ENV_KEY} must point at a JSON object with an ordered steps array`)
    })

    it('is inert for any other plugin', () => {
      const file = writeHandoffFile(JSON.stringify(HANDOFF))
      expect(resolvePluginRuntimeConfig('plugin-after-sales', { [ENV_KEY]: file })).toEqual({})
    })

    // The host is a READER, not a validator: step keys, handler ids and destination ids are the
    // plugin's to validate. One authority over what a chain may say, not two that could drift.
    it('does not second-guess the chain contents; the plugin owns that validation', () => {
      const file = writeHandoffFile(JSON.stringify({ steps: [{ nonsense: true }] }))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.stockPreparationHandoff).toEqual({ steps: [{ nonsense: true }] })
    })

    // Configuring the handoff chain must not change what any OTHER key resolves to.
    it('leaves the rest of the resolved config untouched', () => {
      const file = writeHandoffFile(JSON.stringify(HANDOFF))
      const without = resolvePluginRuntimeConfig('plugin-integration-core', {})
      const with_ = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      const { stockPreparationHandoff: _configured, ...rest } = with_
      expect(rest).toEqual(without)
    })
  })

  // Pre-pilot fix batch 8(f) (batch-refresh pre-flip, register R-91): the pilot declarations' deploy file.
  describe('stock preparation pilot declarations', () => {
    const ENV_KEY = 'INTEGRATION_CORE_STOCK_PREPARATION_PILOT_PATH'
    let tmpDir: string

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'stock-prep-pilot-'))
    })
    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true })
    })

    function writePilotFile(contents: string): string {
      const file = join(tmpDir, 'pilot.json')
      writeFileSync(file, contents, 'utf8')
      return file
    }

    const DECLARED = { specReadPlanSlot: 'not_applicable', customerPack: 'not_applicable' }

    it('omits the key entirely when unset — both readiness declarations stay null, the behaviour of today', () => {
      const config = resolvePluginRuntimeConfig('plugin-integration-core', {})
      expect('stockPreparationPilot' in config).toBe(false)
      const blank = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: '   ' })
      expect('stockPreparationPilot' in blank).toBe(false)
    })

    it('reads the declarations off the named file, under the key the plugin reads', () => {
      const file = writePilotFile(JSON.stringify(DECLARED))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.stockPreparationPilot).toEqual(DECLARED)
    })

    it('fails closed — and LOUDLY — when the path is unreadable, rather than reading as "nothing declared"', () => {
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', {
        [ENV_KEY]: join(tmpDir, 'does-not-exist.json'),
      })).toThrow(`${ENV_KEY} points at a file that could not be read`)
    })

    it('never echoes the configured path in the error (values-free: paths are deployment topology)', () => {
      const secretish = join(tmpDir, 'absent-host-specific-name.json')
      try {
        resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: secretish })
        throw new Error('expected a throw')
      } catch (error) {
        expect((error as Error).message).not.toContain(secretish)
        expect((error as Error).message).toContain(ENV_KEY)
      }
    })

    it('fails closed on malformed JSON and on a file that is not a JSON object, naming the shape this key wants', () => {
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: writePilotFile('{not-json') }))
        .toThrow(`${ENV_KEY} must point at a file containing valid JSON`)
      expect(() => resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: writePilotFile(JSON.stringify(['not_applicable'])) }))
        .toThrow(`${ENV_KEY} must point at a JSON object with the pilot declarations (specReadPlanSlot, customerPack)`)
    })

    it('is inert for any other plugin', () => {
      const file = writePilotFile(JSON.stringify(DECLARED))
      expect(resolvePluginRuntimeConfig('plugin-after-sales', { [ENV_KEY]: file })).toEqual({})
    })

    // The host is a READER: the exact-literal check ('not_applicable' only) is the plugin's, so a value the plugin
    // would ignore is carried as written, never "corrected" into a declaration here.
    it('does not second-guess the declarations; the plugin owns the exact-literal check', () => {
      const file = writePilotFile(JSON.stringify({ specReadPlanSlot: 'NOT_APPLICABLE', customerPack: true }))
      const config = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      expect(config.stockPreparationPilot).toEqual({ specReadPlanSlot: 'NOT_APPLICABLE', customerPack: true })
    })

    it('leaves the rest of the resolved config untouched', () => {
      const file = writePilotFile(JSON.stringify(DECLARED))
      const without = resolvePluginRuntimeConfig('plugin-integration-core', {})
      const with_ = resolvePluginRuntimeConfig('plugin-integration-core', { [ENV_KEY]: file })
      const { stockPreparationPilot: _configured, ...rest } = with_
      expect(rest).toEqual(without)
    })
  })

})
