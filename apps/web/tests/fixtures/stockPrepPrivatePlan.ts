import { createRequire } from 'node:module'
import type {
  StockPrepChangePlanConfirmBody, StockPrepChangePlanConfirmResult, StockPrepChangePlanPage,
  StockPrepChangePlanQuery, StockPrepMaterialRulesBinding,
} from '../../src/services/integration/stockPreparation/refreshChangePlan'
import type { StockPrepRefreshHoldPage, StockPrepRefreshHoldsQuery, StockPrepRefreshQueueApi } from '../../src/services/integration/stockPreparation/refreshQueue'

type KeepBody = Parameters<StockPrepRefreshQueueApi['keep']>[2] & { tenantId?: string }
const require = createRequire(import.meta.url)
const lib = '../../../../plugins/plugin-integration-core/lib/stock-preparation-'
const decisions = require(lib + 'refresh-decisions.cjs') as {
  RECORD_PAGE_LIMIT_DEFAULT: number
  HOLD_PAGE_LIMIT_DEFAULT: number
  createReadReceiptStore(options: object): unknown
  listHolds(ctx: object, query: object): Promise<StockPrepRefreshHoldPage>
  keepHold(ctx: object, holdId: string, body: KeepBody, recheckAccess: () => Promise<boolean>): Promise<{ kept: true; holdId: string }>
  readChangePlanCurrent(ctx: object, query: object): Promise<StockPrepChangePlanPage>
  confirmChangePlan(ctx: object, body: StockPrepChangePlanConfirmBody, recheckAccess: () => Promise<boolean>): Promise<StockPrepChangePlanConfirmResult>
}
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template } = require(lib + 'templates.cjs') as {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: { objectId: string; fields: { id: string }[] }
}
const { planStockPreparationConflicts } = require(lib + 'conflict-planner.cjs') as {
  planStockPreparationConflicts(input: object): { holds: Hold[] }
}
const { createRow } = require(lib + 'bom-expansion.cjs').__internals as {
  createRow(input: object): { idempotencyKey: string; componentSourceId: string; path: string }
}
const { refreshSourceIdentity } = require(lib + 'refresh-lanes.cjs')
const {
  stockPreparationSourceContentDigest, __internals: { buildSourceContentRevision, readExistingStockPreparationRows, assertTargetFieldMapCompleteness },
} = require(lib + 'table-actions.cjs')
const { holdSetFingerprintOf } = require(lib + 'continuation-store.cjs')
const { changePlanRecordsFromHolds, changePlanFingerprintOf } = require(lib + 'continuation-pairing.cjs')
const { sheetWriteScopeKey } = require(lib + 'project-write-lock.cjs')

type Cells = Record<string, string | number | boolean>
type Hold = { fingerprint: string; kind: string; detail: { recordId: string }; confirmable?: boolean; runbookOnly?: boolean }
type Audit = { tenantId: string; action: string; subjectId?: string; mode: string; detail: { operation: string } }
type Confirmation = {
  projectNo: string
  tenantId: string
  sheetId: string
  confirmedBy: string
  holds: { id: string; fingerprint: string }[]
  echo: Pick<StockPrepChangePlanConfirmBody, 'holdSetFingerprint' | 'sourceContentDigest' | 'planFingerprint'>
  candidates: unknown[]
}
type Hooks = {
  lockRegistrationWithin(trx: object): Promise<void>
  bumpWithin(trx: object, key: string, options: object): Promise<unknown>
  auditWithin(trx: object, event: object): Promise<void>
}

const privateStatus = 'SYN-PRIVATE-STATUS'
// Existing sheet cells and the next expansion. Only the planner decides which differences open holds.
const defaultChanges: [Cells, Cells][] = [
  [{ sourceVersion: 'A' }, { sourceVersion: 'B' }],
  [{ componentName: '旧导柱' }, { componentName: '新导柱' }],
  [{ totalQuantity: 2, componentSpec: 'M6' }, { totalQuantity: 5, componentSpec: 'M8' }],
  [{ sourceVersion: 'A', stockPreparationStatus: privateStatus }, { sourceVersion: 'B' }],
  [{ totalQuantity: 6 }, { totalQuantity: 5 }],
  // An older extension cell is out of sync even though the main column already matches.
  [{ componentName: 'new-pack', ext_nameAndSpec: 'old-pack' }, { componentName: 'new-pack' }],
]

function unexpected(): never {
  throw new Error('Unexpected operation on the synthetic stock preparation store')
}

/** Real planner, decisions and read receipts. All sheet, store, audit and lock boundaries are local to one fixture. */
export function createStockPrepPrivatePlan({
  projectNo = 'SYN-PROJ-0001', sheetId = 'sheet-syn', targetId = 'target-syn', tenantId = 'tenant-syn',
  version = 3, recordLimit = decisions.RECORD_PAGE_LIMIT_DEFAULT, holdLimit = decisions.HOLD_PAGE_LIMIT_DEFAULT,
  physicalCellsByRecord = {} as Record<string, Cells>,
  recheckConfirmation = async () => true,
  recheckKeep = async () => true,
  changes = defaultChanges, receiptOptions = {} as { now?: () => Date; idGenerator?: () => string },
} = {}) {
  const binding: StockPrepMaterialRulesBinding = { projectNo, sheetId, targetId, version, status: 'active' }
  const scope = { tenantId, sheetId, projectNo }
  const actorId = 'puller-syn'
  const extensionFieldIds = ['ext_nameAndSpec']
  const fieldIds = template.fields.map(field => field.id).concat(extensionFieldIds)
  const fieldIdMap = Object.fromEntries(fieldIds.map(id => [id, 'physical_' + id]))
  const action = {
    actionId: 'action-syn', template, target: { sheetId, objectId: template.objectId, fieldIdMap }, extensionFieldIds,
    projectTarget: { projectNo, status: binding.status, deploymentTargetObjectId: 'deployment-syn' },
    source: { externalSystemId: 'source-syn', readPlan: { part: { specField: 'Spec', versionField: 'SysVer', nameField: 'IdentityName' } } },
  }
  assertTargetFieldMapCompleteness(action)
  const sheet = new Map<string, { id: string; version: number; data: Cells }>()
  const expandedRows = changes.map(([before, after], index) => {
    const n = index + 1
    const id = 'rec_syn_' + n
    const componentSourceId = String(before.componentSourceId ?? 'syn-part-' + n)
    const common = {
      projectNo, componentSourceId, active: true, sourceVersion: 'A', material: 'SYN-MATERIAL',
      depth: 0, componentCode: 'SYN-CODE-' + n,
      componentName: 'SYN-NAME-' + n, rawQuantity: 1, totalQuantity: 1,
    }
    const next: Cells = { ...common, ...after }
    const row = createRow({
      projectNo, pathTokens: [componentSourceId], depth: 0, active: true, rawQuantity: next.rawQuantity, totalQuantity: next.totalQuantity,
      partRow: {
        OBJ_ID: componentSourceId, IdentityNo: next.componentCode, IdentityName: next.componentName,
        Material: next.material, SysVer: next.sourceVersion, Spec: next.componentSpec,
      },
    })
    const previous = { ...common, idempotencyKey: row.idempotencyKey, path: row.path, ...before }
    const data = Object.fromEntries(Object.entries(previous).map(([key, value]) => [fieldIdMap[key], value]))
    // Simulate unmapped legacy cells on the physical sheet before both planning and the private read.
    Object.assign(data, physicalCellsByRecord[id])
    sheet.set(id, { id, version: 1, data })
    return row
  })
  const recordsApi = {
    queryRecords(input: { sheetId: string; filters: Record<string, string>; offset: number; limit: number }) {
      if (input.sheetId !== sheetId || input.filters[fieldIdMap.projectNo] !== projectNo) return unexpected()
      return [...sheet.values()].slice(input.offset, input.offset + input.limit)
        .map(row => ({ ...row, data: { ...row.data } }))
    },
  }
  const readSheetRows = (): Promise<Cells[]> => readExistingStockPreparationRows(recordsApi, action.target, projectNo)
  const installedFieldProperties = [{
    fieldId: 'ext_nameAndSpec', property: { stockPreparation: { ownership: 'plm_system', extension: true } },
  }]
  const snapshot = readSheetRows().then(existingRows => {
    const plan = planStockPreparationConflicts({
      template, expandedRows, existingRows, extensionFieldIds: action.extensionFieldIds, installedFieldProperties,
      continuation: {
        storeState: 'ok', pilot: true, projectNo, continuations: [], members: [], persistedHolds: [],
        sourceIdentity: refreshSourceIdentity({ action, tenantId }), specSlotDeclared: true,
        demandEvidence: {
          completeness: { status: 'complete', reasons: [] },
          observations: expandedRows.map(({ componentSourceId }) => ({ source: 'order', componentSourceId, decision: 'selected' })),
        },
      },
    })
    const holds = plan.holds.map(hold => ({ ...hold, id: 'hold_' + hold.detail.recordId, status: 'open' }))
    return { holds, holdSetFingerprint: holdSetFingerprintOf(holds.map(hold => hold.fingerprint)) }
  })
  const sourceContentDigest = stockPreparationSourceContentDigest(buildSourceContentRevision({
    action, parameters: { projectNo }, expansion: { status: 'expanded', rows: expandedRows },
  }))
  const audits: Audit[] = []
  const confirmations: Confirmation[] = []
  const receipts = decisions.createReadReceiptStore({ ...receiptOptions, storage: new Map() })
  const trx = {}
  const changePlanId = 'chp_syn'
  let confirming = false
  let confirmed: object | null = null

  // The decision module checks every receipt and echo before reaching this stand-in. Accept the full
  // original set once, invoke both real hooks and expose a confirmed plan to the next read. Never apply it.
  async function context(project: string, requestedTenant?: string) {
    if (project !== projectNo || (requestedTenant !== undefined && requestedTenant !== tenantId)) return unexpected()
    const { holds, holdSetFingerprint } = await snapshot
    // Publish each synthetic transaction's audit only after the final access check succeeds.
    const stagedAudits: Audit[] = []
    return {
      scope, actorId, action, receipts, tenantClaimVerified: true,
      registrationId: targetId,
      lockDecisionRegistrationWithin(handle: object) {
        if (handle !== trx) return unexpected()
        if (binding.targetId !== targetId || binding.status !== 'active' || binding.sheetId !== sheetId || binding.projectNo !== projectNo) {
          throw Object.assign(new Error('registration changed'), { status: 409, code: 'STOCK_PREP_REFRESH_DECISION_STALE' })
        }
      },
      consult: {
        ok: true, pilot: { enabled: true }, continuations: [], executions: [],
        lock: { state: { leaseLive: false, leaseHeld: false }, generation: { leaseId: null } },
        holds: confirmed ? [] : holds, changePlans: confirmed ? [confirmed] : [],
        state: { holdSetFingerprint: confirmed ? null : holdSetFingerprint, lastComputationSourceContentDigest: sourceContentDigest },
        decisionVersionObserved: confirmations.length,
      },
      readSheetRows,
      audit: {
        listKeptHoldIds(input: { tenantId: string; holdIds: string[] }) {
          if (input.tenantId !== tenantId) return unexpected()
          return input.holdIds.filter(id => audits.some(entry => entry.tenantId === tenantId
            && entry.action === 'exception_resolve' && entry.mode === 'continuation_hold_kept' && entry.subjectId === id))
        },
        append: (entry: Audit) => { audits.push(entry) },
        appendWithin: (handle: object, entry: Audit) => {
          if (handle !== trx) return unexpected()
          stagedAudits.push(entry)
        },
      },
      projectWriteLock: {
        bumpGenerationWithin(handle: object, key: string, options: { reason: string; tenantId: string }) {
          if (handle !== trx || key !== sheetWriteScopeKey(sheetId) || options.reason !== 'change_plan_confirm' || options.tenantId !== tenantId) return unexpected()
          return { generation: 1, generationToken: 'generation-syn', fencingEpoch: 1 }
        },
      },
      store: {
        readHold(input: typeof scope & { holdId: string }) {
          if (input.tenantId !== tenantId || input.sheetId !== sheetId || input.projectNo !== projectNo) return unexpected()
          const hold = holds.find(item => item.id === input.holdId)
          return hold && confirmed ? { ...hold, status: 'resolved' } : hold
        },
        async recordKeptHold(input: typeof scope & { holdId: string; holdFingerprint: string }, hooks: Pick<Hooks, 'lockRegistrationWithin' | 'auditWithin'>) {
          await hooks.lockRegistrationWithin(trx)
          if (confirmed || input.tenantId !== tenantId || input.sheetId !== sheetId || input.projectNo !== projectNo) return unexpected()
          const hold = holds.find(item => item.id === input.holdId && item.fingerprint === input.holdFingerprint)
          if (!hold) return unexpected()
          await hooks.auditWithin(trx, {
            operation: 'continuation_hold_kept', holdId: hold.id, kind: hold.kind,
            confirmable: hold.confirmable === true, runbookOnly: hold.runbookOnly === true,
          })
          audits.push(...stagedAudits)
          return { kept: true, holdId: hold.id }
        },
        readContinuation: unexpected, confirmContinuation: unexpected,
        reconfirmContinuation: unexpected, endContinuation: unexpected,
        readChangePlan: (input: { changePlanId: string }) => input.changePlanId === changePlanId && confirmed ? confirmed : unexpected(),
        async confirmChangePlan(input: Confirmation, hooks: Hooks) {
          await hooks.lockRegistrationWithin(trx)
          const records = changePlanRecordsFromHolds(holds)
          const planFingerprint = changePlanFingerprintOf({ projectNo, records, sourceContentDigest })
          if (confirming || confirmed || input.tenantId !== tenantId || input.projectNo !== projectNo || input.sheetId !== sheetId
            || input.confirmedBy !== actorId || input.candidates.length || input.holds.length !== holds.length
            || !holds.every(h => input.holds.some(({ id, fingerprint }) => id === h.id && fingerprint === h.fingerprint))
            || input.echo.planFingerprint !== planFingerprint || input.echo.sourceContentDigest !== sourceContentDigest
            || input.echo.holdSetFingerprint !== holdSetFingerprint) return unexpected()
          confirming = true
          try {
            const generation = await hooks.bumpWithin(trx, sheetWriteScopeKey(sheetId), { tenantId, reason: 'change_plan_confirm' })
            const result = { changePlanId, holdCount: holds.length, recordCount: records.length, decisionVersion: 1, continuationIds: [], generation }
            await hooks.auditWithin(trx, { operation: 'change_plan_confirmed', ...result })
            audits.push(...stagedAudits)
            confirmations.push(input)
            confirmed = {
              id: changePlanId, status: 'confirmed', confirmedBy: actorId, planFingerprint,
              // Only the synthetic store knows the confirmation instant. Preserve
              // absent timestamps for fixtures which do not provide a clock.
              confirmedAt: receiptOptions.now?.().toISOString() ?? null, writtenAt: null,
              recordCount: records.length, writeRecordCount: records.length, recordSet: records,
              absorbedChangePlanIds: [], reviewBaselineDigest: 'none', writtenContentDigest: null,
            }
            return result
          } finally {
            confirming = false
          }
        },
      },
    }
  }

  return {
    binding, audits, confirmations,
    fillStatus(recordId: string) {
      const row = sheet.get(recordId)
      if (!row) return unexpected()
      row.data[fieldIdMap.stockPreparationStatus] = privateStatus
      row.version++
    },
    async listHolds(project: string, query: StockPrepRefreshHoldsQuery & { tenantId?: string } = {}) {
      return decisions.listHolds(await context(project, query.tenantId), { ...query, limit: holdLimit })
    },
    async keepHold(project: string, holdId: string, body: KeepBody) {
      if (body.confirmProjectNo !== projectNo) return unexpected()
      return decisions.keepHold(await context(project, body.tenantId), holdId, body, recheckKeep)
    },
    async readChangePlan(project: string, query: StockPrepChangePlanQuery & { tenantId?: string } = {}) {
      const ctx = await context(project, query.tenantId)
      const page = await decisions.readChangePlanCurrent({ ...ctx, installedFieldProperties }, { ...query, recordLimit })
      // http-routes.cjs adds the registration only to a non-empty page of proposed records.
      return page.proposal.records.length ? { ...page, materialRulesBinding: { ...binding } } : page
    },
    async confirmChangePlan(project: string, body: StockPrepChangePlanConfirmBody & { tenantId?: string }) {
      if (body.confirmProjectNo !== projectNo) return unexpected()
      return decisions.confirmChangePlan(await context(project, body.tenantId), body, recheckConfirmation)
    },
  }
}
