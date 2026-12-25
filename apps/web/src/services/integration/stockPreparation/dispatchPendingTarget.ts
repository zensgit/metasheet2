import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import type { IntegrationScope } from '../workbench'
import { isStockPreparationDispatchLocatorHandle, type StockPreparationDispatchRegisteredTarget } from './bomSnapshotDiff'
import type { MaterialRulesApi } from './materialChangeRules'
import type { StockPreparationFillTarget } from './projectBoard'
import { createStockPreparationProjectTargetApi, readVerifiedTodoContext } from './projectTarget'

// A project number and sheet can be reused. Verify the registration as well as the
// dedicated pending view, with the caller's selection and authority still current.
export async function readVerifiedDispatchPendingTarget(
  scope: IntegrationScope,
  binding: StockPreparationDispatchRegisteredTarget,
  rules: Pick<MaterialRulesApi, 'read'>,
  current: () => boolean,
): Promise<StockPreparationFillTarget | null> {
  if (!current()) return null
  const { projectNo, registrationId, sheetId } = binding
  const { tenantId, workspaceId } = scope
  const session = readAuthSessionSignature()
  const browserScope = readStockPrepBrowserScope()
  const live = () => current() && session !== 'invalid' && browserScope !== null
    && session === readAuthSessionSignature() && browserScope === readStockPrepBrowserScope()
    && scope.tenantId === tenantId && scope.workspaceId === workspaceId
    && binding.projectNo === projectNo && binding.sheetId === sheetId && binding.registrationId === registrationId
  if (!live() || typeof projectNo !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/.test(projectNo)
    || !isStockPreparationDispatchLocatorHandle(sheetId) || !isStockPreparationDispatchLocatorHandle(registrationId)) return null
  const target = await createStockPreparationProjectTargetApi(scope).get(projectNo, live)
  const { viewId, todoViewId } = target
  if (!live() || target.status !== 'active' || target.sheetId !== sheetId
    || !isStockPreparationDispatchLocatorHandle(viewId) || !isStockPreparationDispatchLocatorHandle(todoViewId)
    || viewId === todoViewId || viewId === sheetId || todoViewId === sheetId) return null
  if (!await readVerifiedTodoContext(sheetId, todoViewId, live) || !live()) return null
  const checked = await rules.read(projectNo)
  return live() && checked.status === 'active' && checked.projectNo === projectNo
    && checked.targetId === registrationId && checked.sheetId === sheetId
    ? { sheetId, viewId: todoViewId }
    : null
}
