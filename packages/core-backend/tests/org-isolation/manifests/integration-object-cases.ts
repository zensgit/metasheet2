/**
 * MO-H10: the rows of integration-core, after-sales and the hand-over routes that are proven against real objects of the
 * other organization, by kind of assertion (tests/integration/integration-core-org-doors.db.test.ts measures them).
 *
 * A row is here when access by id is answered 404 to B exactly as for an object nobody has and the owner's answer differs, when B's list
 * leaves out what the owner's list shows, when a write that refers to another organization's object is refused 422 like one that refers to nothing, with nothing
 * stored, or when B's request naming A leaves A as it was. A route that takes a project number keeps its answers: B is answered for a number
 * the same, byte for byte, whether or not A has a project under it (PROJECT_NO_ANSWERS says what that answer is). Its row is
 * here when A is answered otherwise once it has the project, and the route names nothing below the project; the route that
 * creates one is here when B gets a project of its own and A's stays as it was.
 */
export const BY_ID: readonly string[] = [
  'DELETE /api/after-sales/customers/:customerId',
  'DELETE /api/after-sales/follow-ups/:followUpId',
  'DELETE /api/after-sales/installed-assets/:installedAssetId',
  'DELETE /api/after-sales/parts/:partItemId',
  'DELETE /api/after-sales/service-records/:serviceRecordId',
  'DELETE /api/after-sales/tickets/:ticketId',
  'DELETE /api/integration/external-systems/:id',
  'DELETE /api/integration/templates/:id',
  'GET /api/integration/bridge-agent-checklists/:id',
  'GET /api/integration/external-systems/:id',
  'GET /api/integration/external-systems/:id/objects',
  'GET /api/integration/external-systems/:id/schema',
  'GET /api/integration/pipelines/:id',
  'GET /api/integration/read-source-compositions/:id',
  'GET /api/integration/read-source-compositions/:id/audit',
  'GET /api/integration/read-source-configs/:id',
  'GET /api/integration/read-source-configs/:id/audit',
  'GET /api/integration/runs/:runId',
  'GET /api/integration/runs/:runId/provenance',
  'GET /api/integration/templates/:id',
  'GET /api/multitable/sheets/:sheetId/stock-prep-handoffs',
  'GET /api/multitable/stock-prep-flow-context/:instanceId',
  'GET /api/univer-meta/sheets/:sheetId/stock-prep-handoffs',
  'GET /api/univer-meta/stock-prep-flow-context/:instanceId',
  'OVERRIDE DELETE /api/after-sales/customers/:customerId',
  'OVERRIDE DELETE /api/after-sales/follow-ups/:followUpId',
  'OVERRIDE DELETE /api/after-sales/installed-assets/:installedAssetId',
  'OVERRIDE DELETE /api/after-sales/parts/:partItemId',
  'OVERRIDE DELETE /api/after-sales/service-records/:serviceRecordId',
  'OVERRIDE DELETE /api/after-sales/tickets/:ticketId',
  'OVERRIDE DELETE /api/integration/external-systems/:id',
  'OVERRIDE DELETE /api/integration/templates/:id',
  'PATCH /api/after-sales/customers/:customerId',
  'PATCH /api/after-sales/follow-ups/:followUpId',
  'PATCH /api/after-sales/installed-assets/:installedAssetId',
  'PATCH /api/after-sales/parts/:partItemId',
  'PATCH /api/after-sales/service-records/:serviceRecordId',
  'PATCH /api/after-sales/tickets/:ticketId',
  'POST /api/after-sales/tickets/:ticketId/refund-request',
  'POST /api/integration/bridge-agent-checklists/:id/approve',
  'POST /api/integration/bridge-agent-checklists/:id/retire',
  'POST /api/integration/dead-letters/:id/replay',
  'POST /api/integration/external-systems/:id/test',
  'POST /api/integration/pipelines/:id/dry-run',
  'POST /api/integration/pipelines/:id/external-write/dry-run',
  'POST /api/integration/pipelines/:id/run',
  'POST /api/integration/read-source-compositions/:id/approve',
  'POST /api/integration/read-source-compositions/:id/retire',
  'POST /api/integration/read-source-compositions/:id/run',
  'POST /api/integration/read-source-configs/:id/approve',
  'POST /api/integration/read-source-configs/:id/read',
  'POST /api/integration/read-source-configs/:id/retire',
  'POST /api/integration/templates/:id/instantiate',
  'POST /api/multitable/sheets/:sheetId/stock-prep-effective-demand-dates',
  'POST /api/multitable/sheets/:sheetId/stock-prep-execution-checks',
  'POST /api/multitable/sheets/:sheetId/stock-prep-execution-checks/read',
  'POST /api/multitable/sheets/:sheetId/stock-prep-fill-progress',
  'POST /api/univer-meta/sheets/:sheetId/stock-prep-effective-demand-dates',
  'POST /api/univer-meta/sheets/:sheetId/stock-prep-execution-checks',
  'POST /api/univer-meta/sheets/:sheetId/stock-prep-execution-checks/read',
  'POST /api/univer-meta/sheets/:sheetId/stock-prep-fill-progress',
  'plugin-api integration-core.getExternalSystem',
  'plugin-api integration-core.getPipeline',
  'plugin-api integration-core.replayDeadLetter',
]
export const BY_PROJECT_NO: readonly string[] = [
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/current',
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/deferred-summary',
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/executions',
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/holds',
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/reductions',
  'GET /api/integration/stock-preparation/projects/:projectNo/snapshot-batches',
  'GET /api/integration/stock-preparation/projects/:projectNo/target',
  'GET /api/integration/stock-preparation/projects/:projectNo/target/census',
  'GET /api/integration/stock-preparation/projects/:projectNo/target/manual-rows',
  'GET /api/integration/stock-preparation/projects/:projectNo/target/material-change-rules',
  'GET /api/integration/stock-preparation/projects/:projectNo/target/pilot',
  'GET /api/integration/stock-preparation/projects/:projectNo/target/project-fields',
  'GET /api/integration/stock-preparation/projects/:projectNo/target/pull-batch',
  'POST /api/integration/stock-preparation/projects/:projectNo/target',
]
export const LISTS: readonly string[] = [
  'GET /api/after-sales/customers',
  'GET /api/after-sales/follow-ups',
  'GET /api/after-sales/installed-assets',
  'GET /api/after-sales/parts',
  'GET /api/after-sales/service-records',
  'GET /api/after-sales/tickets',
  'GET /api/integration/dead-letters',
  'GET /api/integration/external-systems',
  'GET /api/integration/hub/overview',
  'GET /api/integration/pipelines',
  'GET /api/integration/read-source-compositions',
  'GET /api/integration/read-source-configs',
  'GET /api/integration/runs',
  'GET /api/integration/templates',
  'plugin-api integration-core.listPipelineRuns',
]
export const REFERENCE_WRITES: readonly string[] = [
  'POST /api/integration/external-systems',
  'POST /api/integration/pipelines',
  'POST /api/integration/read-source-compositions',
  'POST /api/integration/read-source-configs',
]
export const UNWRITTEN: readonly string[] = [
  'POST /api/after-sales/customers',
  'POST /api/after-sales/follow-ups',
  'POST /api/after-sales/installed-assets',
  'POST /api/after-sales/parts',
  'POST /api/after-sales/service-records',
  'POST /api/after-sales/tickets',
]

/** What B's administrator and B's member are answered for a number of a project B does not have: status and code, or the whole 200. */
export const PROJECT_NO_ANSWERS: Readonly<Record<string, readonly [administrator: string, member: string]>> = {
  'GET /api/integration/stock-preparation/projects/:projectNo/board':
    ['404 STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND', '404 STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND'],
  'POST /api/integration/stock-preparation/projects/:projectNo/delete/confirm':
    ['404 STOCK_PREPARATION_PROJECT_DELETE_DISABLED', '404 STOCK_PREPARATION_PROJECT_DELETE_DISABLED'],
  'POST /api/integration/stock-preparation/projects/:projectNo/delete/preview':
    ['404 STOCK_PREPARATION_PROJECT_DELETE_DISABLED', '404 STOCK_PREPARATION_PROJECT_DELETE_DISABLED'],
  'GET /api/integration/stock-preparation/projects/:projectNo/delete/receipt/:challengeId':
    ['404 STOCK_PREPARATION_PROJECT_DELETE_RECEIPT_ABSENT', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/apply-reduction':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/confirm':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/current':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/dispatch-selected':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/preflight-reduction':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/recover-my-reductions':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/recover-reduction':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/selection-check':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/change-reviews/complete':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/continuations/:id':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/continuations/:id/end':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/continuations/confirm':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/deferred-summary':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/executions':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/close-unverified':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/confirmed-changes':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/recover':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/holds':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/evidence':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'POST /api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/keep':
    ['400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', '400 STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'],
  'GET /api/integration/stock-preparation/projects/:projectNo/refresh/reductions':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'GET /api/integration/stock-preparation/projects/:projectNo/shared-recreation':
    ['409 STOCK_PREPARATION_PROJECT_RECREATE_MODE', '409 STOCK_PREPARATION_PROJECT_RECREATE_MODE'],
  'POST /api/integration/stock-preparation/projects/:projectNo/shared-recreation':
    ['409 STOCK_PREPARATION_PROJECT_RECREATE_MODE', '409 STOCK_PREPARATION_PROJECT_RECREATE_MODE'],
  'GET /api/integration/stock-preparation/projects/:projectNo/snapshot-batches':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target':
    ['200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","sheetId":null,"viewId":null,"todoViewId":null,"rowCount":null,"activeRowCount":null,"rowCountBounded":null,"lastPulledAt":null,"lastPullOutcome":null,"lastPullCode":null,"archivedAt":null,"may":{"create":true,"archive":false,"restore":false}}}', '200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","sheetId":null,"viewId":null,"todoViewId":null,"rowCount":null,"activeRowCount":null,"rowCountBounded":null,"lastPulledAt":null,"lastPullOutcome":null,"lastPullCode":null,"archivedAt":null,"may":{"create":true,"archive":false,"restore":false}}}'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/archive':
    ['400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH', '400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/census':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/manual-rows':
    ['200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","sheetId":null,"viewId":null,"manualRowsSupported":null,"keyColumn":null,"policy":null,"policySource":null,"keyLocked":null,"lastPull":null,"may":{"set":false}}}', '200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","sheetId":null,"viewId":null,"manualRowsSupported":null,"keyColumn":null,"policy":null,"policySource":null,"keyLocked":null,"lastPull":null,"may":{"set":false}}}'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/manual-rows':
    ['400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/material-change-rules':
    ['409 STOCK_PREPARATION_PROJECT_ABSENT', '409 STOCK_PREPARATION_PROJECT_ABSENT'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/material-change-rules':
    ['400 STOCK_PREP_MATERIAL_CHANGE_RULES_INVALID', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/material-change-rules/apply-plan':
    ['400 STOCK_PREP_RULE_PLAN_REQUEST_INVALID', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/pilot':
    ['200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","pilot":null,"readiness":null,"may":{"enable":false}}}', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/pilot':
    ['400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/project-fields':
    ['200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","fields":null,"updatedAt":null,"may":{"update":false}}}', '200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","fields":null,"updatedAt":null,"may":{"update":false}}}'],
  'PATCH /api/integration/stock-preparation/projects/:projectNo/target/project-fields':
    ['422 STOCK_PREPARATION_PROJECT_FIELDS_INVALID', '422 STOCK_PREPARATION_PROJECT_FIELDS_INVALID'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/pull-batch':
    ['200 {"ok":true,"data":{"projectNo":"NUMBERED","status":"absent","switchOn":false,"ready":false,"reasons":[]}}', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/pull-batch':
    ['400 STOCK_PREP_PULL_BATCH_INSTALL_REQUEST_INVALID', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/pull-batch/settings':
    ['404 STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/remnant-acknowledgements':
    ['400 STOCK_PREP_SHEET_CENSUS_REQUEST_INVALID', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/remnant-acknowledgements/:acknowledgementId/revoke':
    ['400 STOCK_PREP_SHEET_CENSUS_REQUEST_INVALID', '403 FORBIDDEN'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/restore':
    ['400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH', '400 STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH'],
  'POST /api/integration/stock-preparation/projects/:projectNo/target/sheet-repair':
    ['404 STOCK_PREP_SHEET_REPAIR_DISABLED', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/sheet-repair/fills-report':
    ['404 STOCK_PREP_SHEET_REPAIR_DISABLED', '403 FORBIDDEN'],
  'GET /api/integration/stock-preparation/projects/:projectNo/target/sheet-repair/runs':
    ['404 STOCK_PREP_SHEET_REPAIR_DISABLED', '403 FORBIDDEN'],
}
