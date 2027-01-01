import type { MetaViewData } from '../src/multitable/types'
import type {
  StockPreparationHandoffCursor,
  StockPreparationProjectBoard,
} from '../src/services/integration/stockPreparation/projectBoard'

export const qianProjects = { first: 'SYN-QIAN-0001', second: 'SYN-QIAN-0002' }
export const qianScope = { tenantId: 'syn-tenant' }
export const qianTarget = { sheetId: 'syn-qian-sheet', viewId: 'syn-qian-fill' }

export function qianBoard(projectNo: string): StockPreparationProjectBoard {
  return {
    tenantId: qianScope.tenantId,
    projectNo,
    projectId: null,
    projectName: null,
    projectStatus: null,
    lastSyncRunId: null,
    snapshotBatchCount: 0,
    openExceptionCount: 0,
    heldLineCount: 0,
    readyLineCount: 0,
    archivedSnapshotPresent: false,
    pullTargetReady: true,
    pulledRowCount: 400,
    activePulledRowCount: 400,
    pulledRowCountBounded: false,
    lastChangedFromPlmAt: null,
    lastChangedFromPlmBounded: false,
    pendingDecisionCount: 0,
    lastExportAt: null,
    fillTarget: qianTarget,
    directoryReady: true,
    ledgerReady: true,
  }
}

export const completedHandoff = {
  configured: true,
  projectNo: qianProjects.first,
  expectedTargetId: 'syn-registration',
  currentStepKey: null,
  stepIndex: 6,
  stepCount: 6,
  terminal: false,
  completed: true,
  isCurrentHandler: false,
} satisfies StockPreparationHandoffCursor

const { sheetId, viewId } = qianTarget

export function warehouseView(limit: number): MetaViewData {
  return {
    id: sheetId,
    view: { id: viewId, sheetId, name: 'Synthetic stock entry', type: 'grid' },
    fields: [
      { id: 'project', name: 'Project', type: 'string' },
      { id: 'active', name: 'Active', type: 'boolean' },
      { id: 'done', name: 'Warehouse', type: 'boolean' },
    ],
    rows: [
      { id: 'complete', version: 1, data: { project: qianProjects.first, active: true, done: true } },
      { id: 'pending', version: 1, data: { project: qianProjects.first, active: true, done: false } },
      { id: 'unknown', version: 1, data: { project: qianProjects.first, active: true, done: null } },
      { id: 'unknown-active', version: 1, data: { project: qianProjects.first, active: null, done: true } },
    ].slice(0, limit),
    meta: {
      stockPreparationProcurementFields: { projectNo: 'project', active: 'active', warehouseDone: 'done' },
      permissions: {
        viewPermissions: { [viewId]: { canAccess: true, canConfigure: false, canDelete: false } },
        fieldPermissions: {
          project: { visible: true, readOnly: true },
          active: { visible: false, readOnly: true },
          done: { visible: true, readOnly: true },
        },
      },
    },
    page: { offset: 0, limit, total: 400, hasMore: true },
  }
}

export const qianPullAction = 'plm.stock-preparation.pull-bom.v1'
export const completedMissingJob = {
  status: 'succeeded',
  finishedAt: '2026-12-12T01:00:00.000Z',
  result: {
    evidence: {
      actionId: qianPullAction,
      projectNoPresent: true,
      expansion: { status: 'failed', valid: false, largeBom: false, errorTypes: ['missing_component'] },
    },
    missingComponents: {
      distinctCount: 1,
      probeCount: 2,
      truncated: false,
      items: [{
        componentSourceId: 'SYN-ROOT-MISSING',
        parentSourceId: null,
        bomId: 7342,
        path: '["SYN-ROOT-MISSING"]',
        depth: 0,
        occurrenceCount: 1,
        parentCount: 1,
      }],
    },
  },
}
