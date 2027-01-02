/**
 * MO-H10-P: object cases of the stock preparation rows (MX-40) that provision and repair an organization's own tables.
 * None of them takes the name of another organization's object: what has to hold is that `a`'s tables do not move for a
 * request of `b`'s administrator, and that the same request from `a` does move them. `b` starts with nothing here.
 */
import { createHash } from 'node:crypto'
import type { MultiOrgFixture } from '../../helpers/multi-org-fixture'
import type { ObjectCases } from './runner'
import {
  LEDGER, MAIN, MVP, PACK_FIELD_LABEL, PACK_ID, ROOT, SANDBOX_OBJECT, at, byColumn, ensureCanonical, ensureMvp, fieldsOf,
  lib, onOwnOrg, tableFields,
} from './h10p-prep-world'

/** The ids the host derives for `a`'s objects (provisioning.ts stableMetaId): known before the tables are made. */
const derived = (prefix: string, objectId: string, ...rest: string[]): string =>
  `${prefix}_${createHash('sha1').update(['default:integration-core', objectId, ...rest].join(':')).digest('hex').slice(0, 24)}`
const sheetsOfA = async (): Promise<Record<string, string>> => ({
  mainSheet: derived('sheet', MAIN()),
  sandboxSheet: derived('sheet', SANDBOX_OBJECT),
  batchSheet: derived('sheet', MVP.batch),
  runSheet: derived('sheet', MVP.run),
  ledgerSheet: derived('sheet', LEDGER()),
})
const madeSheet = (kind: string) => byColumn('meta_sheets', 'id', kind)
const appears = (rows: unknown[]): boolean => rows.length > 0

const KIND = { material_type: [{ value: 'h10p-kind' }] }
const holds = (rows: ReadonlyArray<Record<string, any>>, text: string): boolean =>
  rows.some(row => JSON.stringify(row.property ?? {}).includes(text))
const canonicalOfA = async (fx: MultiOrgFixture): Promise<void> => ensureCanonical(fx, 'a')

export const PREP_PROVISION_CASES: ObjectCases = {
  writes: {
    'POST /api/integration/stock-preparation/target/ensure': onOwnOrg({
      rank: 1, objects: sheetsOfA, url: at('/target/ensure'), state: madeSheet('mainSheet'), body: () => ({}), shows: appears,
    }),
    'POST /api/integration/stock-preparation/sandbox-target/ensure': onOwnOrg({
      rank: 1, objects: sheetsOfA, url: at('/sandbox-target/ensure'), state: madeSheet('sandboxSheet'),
      body: () => ({ objectId: SANDBOX_OBJECT, optionSets: KIND }), shows: appears,
    }),
    'POST /api/integration/stock-preparation/mvp/ensure': onOwnOrg({
      rank: 1, objects: sheetsOfA, url: at('/mvp/ensure'), state: madeSheet('batchSheet'), body: () => ({}), shows: appears,
    }),
    'POST /api/integration/stock-preparation/confirmation-decisions/ensure': onOwnOrg({
      rank: 1, objects: sheetsOfA, url: at('/confirmation-decisions/ensure'), state: madeSheet('ledgerSheet'), body: () => ({}),
      shows: appears,
    }),
    'POST /api/integration/stock-preparation/options/sync': onOwnOrg({
      rank: 2, objects: sheetsOfA, prepare: canonicalOfA, url: at('/options/sync'), state: tableFields('mainSheet'),
      body: () => ({ optionSets: KIND }),
      shows: rows => holds(rows, 'h10p-kind'),
    }),
    // One column of `a`'s run table is gone; only `a`'s own request may put it back.
    'POST /api/integration/stock-preparation/mvp/repair': onOwnOrg({
      rank: 2,
      objects: async () => ({ ...await sheetsOfA(), runField: derived('fld', MVP.run, 'resultShape') }),
      prepare: async (fx) => {
        await ensureMvp(fx, 'a')
        const { resultShape } = await fieldsOf(fx, 'a', MVP.run, ['resultShape'])
        await fx.db.query('DELETE FROM meta_fields WHERE id = $1', [resultShape])
      },
      url: at('/mvp/repair'),
      state: tableFields('runSheet'),
      body: () => ({}),
      shows: (rows, _sent, _fx, objects) => rows.some(row => row.id === objects.ids.runField),
    }),
    'POST /api/integration/stock-preparation/mvp/options/sync': onOwnOrg({
      rank: 3, objects: sheetsOfA, prepare: async (fx) => ensureMvp(fx, 'a'), url: at('/mvp/options/sync'), state: tableFields('runSheet'),
      // A caller may only add to a contract vocabulary: the whole set and one value more.
      body: () => {
        const sets = lib('stock-preparation-mvp-option-catalog').STOCK_PREPARATION_MVP_CONTRACT_OPTION_SETS
        const key = 'stock_preparation_run_status_v1'
        return { optionSets: { [key]: [...sets[key].map((option: { value: string }) => ({ value: option.value })), { value: 'h10p-added' }] } }
      },
      shows: rows => holds(rows, 'h10p-added'),
    }),
    'POST /api/integration/stock-preparation/customer-packs/:packId/install': onOwnOrg({
      rank: 4, objects: sheetsOfA, prepare: canonicalOfA, url: at(`/customer-packs/${PACK_ID}/install`), state: tableFields('mainSheet'),
      body: () => ({ mode: 'install' }),
      shows: rows => rows.some(row => row.name === PACK_FIELD_LABEL),
    }),
    // `b`'s administrator sends the digest of `a`'s own preview. Runs last: it renames the columns the others look for.
    'POST /api/integration/stock-preparation/managed-tables/relabel-zh': onOwnOrg({
      rank: 5, objects: sheetsOfA, prepare: canonicalOfA, url: at('/managed-tables/relabel-zh'), state: tableFields('mainSheet'),
      body: async (fx) => {
        const preview = await fx.call('aAdmin', 'POST', `${ROOT}/managed-tables/relabel-zh`, { body: {} })
        return { apply: true, planDigest: preview.data?.data?.planDigest }
      },
      shows: rows => rows.some(row => /[一-鿿]/.test(String(row.name))),
    }),
  },
}
