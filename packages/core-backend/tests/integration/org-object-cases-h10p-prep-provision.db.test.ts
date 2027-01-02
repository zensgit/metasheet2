/** MO-H10-P object cases: stock preparation provisioning, repair and relabel (MX-40). */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'
import { PREP_PROVISION_CASES } from '../org-isolation/object-cases/h10p-prep-provision'
import { PACKS } from '../org-isolation/object-cases/h10p-prep-world'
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

describeObjectCases('MO-H10-P object cases: stock preparation provisioning', PREP_PROVISION_CASES, {
  open: async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'h10p-packs-'))
    const packs = path.join(directory, 'customer-packs.json')
    await writeFile(packs, JSON.stringify(PACKS))
    return {
      env: {
        INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH: packs,
        MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED: 'true',
      },
      close: () => rm(directory, { recursive: true, force: true }),
    }
  },
})
