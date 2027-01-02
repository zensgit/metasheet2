/** MO-H10-P object cases: stock preparation, the managed tables and stores (MX-40). */
import { createHash } from 'node:crypto'
import { vi } from 'vitest'
import { prepCases } from '../org-isolation/object-cases/h10p-prep'
import { ACTION, BRIDGE_KIND, MAIN, lib, startSource } from '../org-isolation/object-cases/h10p-prep-world'
import { describeObjectCases } from '../org-isolation/object-cases/runner'

// The seal open, as MO-S3 will leave it (see org-entry-points-matrix.db.test.ts).
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/org/multi-org-mode')>()
  return {
    ...actual,
    isMultiOrgStrict: (env: NodeJS.ProcessEnv = process.env, options: { buildCompleteOverride?: boolean } = {}): boolean =>
      actual.isMultiOrgStrict(env, { buildCompleteOverride: options.buildCompleteOverride ?? true }),
  }
})

/**
 * The handoff chain is deployment configuration that names its handlers by account id, and the accounts are made by the
 * fixture after the server's environment is set. So the plugin is handed this object instead of a file; the cases fill
 * in the handlers before the first request reads it.
 */
const chain = vi.hoisted(() => ({
  tenantId: 'default',
  steps: [
    { key: 'prep_entry', handlerUserIds: ['unfilled'] },
    { key: 'process', handlerUserIds: ['unfilled'] },
  ],
}))
vi.mock('../../src/plugin-runtime-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/plugin-runtime-config')>()
  return {
    ...actual,
    resolvePluginRuntimeConfig: (name: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> => {
      const config = actual.resolvePluginRuntimeConfig(name, env)
      return name === 'plugin-integration-core' ? { ...config, stockPreparationHandoff: chain } : config
    },
  }
})

/** The deployment's one target: `a`'s main table, by the ids the host derives for it (provisioning.ts stableMetaId). */
function deploymentTarget(): Record<string, unknown> {
  const derived = (prefix: string, ...parts: string[]): string =>
    `${prefix}_${createHash('sha1').update(parts.join(':')).digest('hex').slice(0, 24)}`
  const project = 'default:integration-core'
  const fields = lib('stock-preparation-templates').STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields as Array<{ id: string }>
  return {
    sheetId: derived('sheet', project, MAIN()),
    objectId: MAIN(),
    fieldIdMap: Object.fromEntries(fields.map(field => [field.id, derived('fld', project, MAIN(), field.id)])),
  }
}

describeObjectCases('MO-H10-P object cases: stock preparation tables and stores', prepCases(chain), {
  open: async () => ({
    env: {
      INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([{
        actionId: ACTION, source: { externalSystemId: 'h10p-deploy-default', kind: BRIDGE_KIND }, target: deploymentTarget(),
      }]),
      STOCK_PREP_MEMBERS_PAGE_ENABLED: 'true',
    },
    close: await startSource(),
  }),
})
