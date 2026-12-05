/**
 * #7094 S1b — wire shapes + normalizers for the sheet ↔ approval-flow surfaces
 * (core-backend/src/routes/sheet-approval-launch.ts, mounted under /api/multitable):
 *   GET/PUT …/sheets/:sheetId/approval-flows          links (admin: canManageAutomation && canManageSheetAccess)
 *   GET     …/sheets/:sheetId/approval-flows/launchable the launch dialog's picker (sheet read)
 *   POST    …/sheets/:sheetId/approval-launches        { templateId, rowIds, clientRequestId } → 201 / 200 replay
 *
 * The PUT and POST bodies are `.strict()` on the server: only the keys built here may be sent.
 */

export interface SheetApprovalPosition {
  seatLabel: string
  nodeKey: string
  sourceIndex: number
  requiredFieldIds: string[]
}

export type SheetApprovalPositionMap = Record<string, SheetApprovalPosition>

/** One stored link as the administrator's panel sees it. */
export interface SheetApprovalFlowLink {
  id: string
  templateId: string
  templateName: string | null
  sortOrder: number
  positionFieldMap: SheetApprovalPositionMap
}

/** One entry of the PUT body — exactly the two keys the server accepts. */
export interface SheetApprovalFlowLinkInput {
  templateId: string
  positionFieldMap: SheetApprovalPositionMap
}

export interface LaunchablePositionSummary {
  positionKey: string
  seatLabel: string
  requiredFieldCount: number
}

export interface LaunchableSheetApprovalFlow {
  flowId: string
  templateId: string
  templateName: string | null
  sortOrder: number
  publishedVersionId: string
  publishedDefinitionId: string
  positions: LaunchablePositionSummary[]
}

export interface SheetApprovalLaunchRequest {
  templateId: string
  rowIds: string[]
  clientRequestId: string
}

export interface SheetApprovalLaunchSummary {
  id: string
  templateId: string
  approvalInstanceId: string | null
  rowIds: string[]
}

export interface SheetApprovalLaunchResult {
  launch: SheetApprovalLaunchSummary
  replayed: boolean
}

/** Refusal details the PUT carries (indexes / admin-authored position keys only). */
export interface SheetApprovalFlowErrorDetails {
  flowIndex?: number
  positionKey?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function normalizePositionMap(value: unknown): SheetApprovalPositionMap {
  if (!isPlainObject(value)) return {}
  const out: SheetApprovalPositionMap = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!isPlainObject(raw)) continue
    out[key] = {
      seatLabel: str(raw.seatLabel),
      nodeKey: str(raw.nodeKey),
      sourceIndex: typeof raw.sourceIndex === 'number' ? raw.sourceIndex : 0,
      requiredFieldIds: Array.isArray(raw.requiredFieldIds) ? raw.requiredFieldIds.filter((id): id is string => typeof id === 'string') : [],
    }
  }
  return out
}

function flowsOf(body: unknown): unknown[] {
  return isPlainObject(body) && Array.isArray(body.flows) ? body.flows : []
}

export function normalizeSheetApprovalFlowLinks(body: unknown): SheetApprovalFlowLink[] {
  return flowsOf(body)
    .filter(isPlainObject)
    .filter((flow) => str(flow.templateId).length > 0)
    .map((flow) => ({
      id: str(flow.id),
      templateId: str(flow.templateId),
      templateName: strOrNull(flow.templateName),
      sortOrder: typeof flow.sortOrder === 'number' ? flow.sortOrder : 0,
      positionFieldMap: normalizePositionMap(flow.positionFieldMap),
    }))
}

export function normalizeLaunchableSheetApprovalFlows(body: unknown): LaunchableSheetApprovalFlow[] {
  return flowsOf(body)
    .filter(isPlainObject)
    .filter((flow) => str(flow.templateId).length > 0)
    .map((flow) => ({
      flowId: str(flow.flowId),
      templateId: str(flow.templateId),
      templateName: strOrNull(flow.templateName),
      sortOrder: typeof flow.sortOrder === 'number' ? flow.sortOrder : 0,
      publishedVersionId: str(flow.publishedVersionId),
      publishedDefinitionId: str(flow.publishedDefinitionId),
      positions: (Array.isArray(flow.positions) ? flow.positions : [])
        .filter(isPlainObject)
        .map((position) => ({
          positionKey: str(position.positionKey),
          seatLabel: str(position.seatLabel),
          requiredFieldCount: typeof position.requiredFieldCount === 'number' ? position.requiredFieldCount : 0,
        })),
    }))
}

/** Build the PUT body: array order = display order, and ONLY `{ templateId, positionFieldMap }` per entry. */
export function buildSheetApprovalFlowsBody(flows: SheetApprovalFlowLinkInput[]): { flows: SheetApprovalFlowLinkInput[] } {
  return {
    flows: flows.map((flow) => ({
      templateId: flow.templateId,
      positionFieldMap: flow.positionFieldMap,
    })),
  }
}

export function buildSheetApprovalLaunchBody(input: SheetApprovalLaunchRequest): SheetApprovalLaunchRequest {
  return { templateId: input.templateId, rowIds: [...input.rowIds], clientRequestId: input.clientRequestId }
}

export function normalizeSheetApprovalLaunchResult(body: unknown): SheetApprovalLaunchResult {
  const launch = isPlainObject(body) && isPlainObject(body.launch) ? body.launch : {}
  return {
    launch: {
      id: str(launch.id),
      templateId: str(launch.templateId),
      approvalInstanceId: strOrNull(launch.approvalInstanceId),
      rowIds: Array.isArray(launch.rowIds) ? launch.rowIds.filter((id): id is string => typeof id === 'string') : [],
    },
    replayed: isPlainObject(body) && body.replayed === true,
  }
}

/** `error.details` of a refusal body, reduced to the two values-free keys the PUT may carry. */
export function readSheetApprovalFlowErrorDetails(raw: string): SheetApprovalFlowErrorDetails | undefined {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return undefined
  }
  const details = isPlainObject(body) && isPlainObject(body.error) && isPlainObject(body.error.details) ? body.error.details : undefined
  if (!details) return undefined
  const out: SheetApprovalFlowErrorDetails = {}
  if (typeof details.flowIndex === 'number' && Number.isInteger(details.flowIndex)) out.flowIndex = details.flowIndex
  if (typeof details.positionKey === 'string') out.positionKey = details.positionKey
  return Object.keys(out).length > 0 ? out : undefined
}

/** Display name for a flow: the template name when the viewer may read it, else a short neutral label. */
export function sheetApprovalFlowDisplayName(flow: { templateName: string | null; templateId: string }, isZh: boolean): string {
  if (flow.templateName) return flow.templateName
  const short = flow.templateId.slice(0, 8)
  return isZh ? `流程 ${short}` : `Flow ${short}`
}

type ErrorLike = { status?: unknown; code?: unknown; details?: unknown }

function errorCode(error: unknown): string {
  const code = (error as ErrorLike | null)?.code
  return typeof code === 'string' ? code : ''
}

function errorStatus(error: unknown): number {
  const status = (error as ErrorLike | null)?.status
  return typeof status === 'number' ? status : 0
}

/** The administrator panel's save refusal, as one sentence (never the server's message). */
export function sheetApprovalFlowsSaveErrorMessage(error: unknown, isZh: boolean): string {
  const code = errorCode(error)
  const status = errorStatus(error)
  const details = (error as ErrorLike | null)?.details as SheetApprovalFlowErrorDetails | undefined
  const nth = typeof details?.flowIndex === 'number' ? details.flowIndex + 1 : null
  const which = nth !== null ? (isZh ? `第 ${nth} 个流程` : `Flow #${nth}`) : (isZh ? '某个流程' : 'A flow')
  switch (code) {
    case 'FORBIDDEN':
      return isZh ? '没有权限：管理关联流程需要本表的自动化管理与权限管理两项权限。' : 'Not allowed: linking flows needs both automation and access management on this sheet.'
    case 'SHEET_APPROVAL_FLOW_TEMPLATE_UNAVAILABLE':
      return isZh ? `${which}不可用：你无权查看该审批模板。` : `${which} is unavailable: you cannot read that approval template.`
    case 'SHEET_APPROVAL_FLOW_TEMPLATE_NOT_PUBLISHED':
      return isZh ? `${which}尚未发布，只能关联已发布的流程。` : `${which} is not published; only published flows can be linked.`
    case 'SHEET_APPROVAL_FLOW_FIELD_UNKNOWN':
    case 'SHEET_APPROVAL_FLOW_POSITION_UNRESOLVED':
      return isZh ? `${which}的岗位配置已失效（字段或审批节点已变更），请先在流程中核对。` : `${which} has a stale position map (field or approval seat changed).`
    case 'VALIDATION_ERROR':
      return isZh ? '保存内容不合法（同一流程只能关联一次）。' : 'Invalid links (each flow may be linked once).'
    case 'NOT_FOUND':
    case 'SHEET_DELETED':
      return isZh ? '本表已不存在。' : 'This sheet no longer exists.'
    default:
      if (status === 409) return isZh ? '关联已被他人修改，请重新打开后再保存。' : 'The links were changed by someone else; reopen and save again.'
      if (status === 403) return isZh ? '没有权限保存关联流程。' : 'Not allowed to save the linked flows.'
      return isZh ? `保存失败${status ? `（${status}）` : ''}，请稍后重试。` : `Save failed${status ? ` (${status})` : ''}; try again later.`
  }
}

export type SheetApprovalLaunchErrorKind = 'retry-same-request' | 'reopen' | 'final'

/**
 * The launch refusal as one sentence plus what the user may do next. `retry-same-request` keeps the SAME
 * clientRequestId (the server either finishes the in-flight launch or replays it); `reopen` means this
 * request id is spent and a new dialog session (new id) is needed.
 */
export function sheetApprovalLaunchErrorMessage(error: unknown, isZh: boolean): { message: string; kind: SheetApprovalLaunchErrorKind } {
  const code = errorCode(error)
  const status = errorStatus(error)
  switch (code) {
    case 'SHEET_APPROVAL_LAUNCH_IN_FLIGHT':
      return { kind: 'retry-same-request', message: isZh ? '该批次已有在途发起，请稍后点击「重试」查询同一次发起的结果。' : 'This batch is already being launched; retry shortly to get the same result.' }
    case 'SHEET_APPROVAL_LAUNCH_CREATE_UNVERIFIED':
    case 'SHEET_APPROVAL_LAUNCH_ATTACH_FAILED':
      return { kind: 'retry-same-request', message: isZh ? '流程可能已创建但未能确认，请勿重新发起；可点击「重试」查询同一次发起。' : 'The flow may have been created but could not be confirmed; do not start a new launch — retry to check.' }
    case 'SHEET_APPROVAL_LAUNCH_KEY_CONFLICT':
      return { kind: 'reopen', message: isZh ? '该请求已用于另一批次，请关闭后重新发起。' : 'This request was already used for a different batch; close and start again.' }
    case 'SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED':
      return { kind: 'final', message: isZh ? '你没有发起审批的权限。' : 'You are not allowed to start approvals.' }
    case 'SHEET_APPROVAL_LAUNCH_ROWS_FORBIDDEN':
      return { kind: 'final', message: isZh ? '部分所选行不可用（已删除或你无权查看），请重新勾选。' : 'Some selected rows are unavailable (deleted or not visible to you).' }
    case 'SHEET_APPROVAL_FLOW_NOT_LINKED':
      return { kind: 'final', message: isZh ? '该流程已不再关联本表，请关闭后重新打开。' : 'This flow is no longer linked to the sheet; reopen the dialog.' }
    case 'APPROVAL_TEMPLATE_NOT_FOUND':
      return { kind: 'final', message: isZh ? '该流程对你不可见或已下线。' : 'This flow is not visible to you or was withdrawn.' }
    case 'APPROVAL_TEMPLATE_NOT_PUBLISHED':
      return { kind: 'final', message: isZh ? '该流程当前没有已发布版本。' : 'This flow has no published version.' }
    case 'FORBIDDEN':
      return { kind: 'final', message: isZh ? '你无权读取本表。' : 'You cannot read this sheet.' }
    case 'VALIDATION_ERROR':
      return { kind: 'final', message: isZh ? '发起内容不合法（行数需在 1–500 之间）。' : 'Invalid launch (1–500 rows).' }
    default:
      // No HTTP answer (network drop) or a 5xx: the request may have landed — only the SAME id is safe.
      if (status >= 500 || status === 0) return { kind: 'retry-same-request', message: isZh ? '发起结果未知，可点击「重试」用同一次请求查询。' : 'Unknown outcome; retry the same request to check.' }
      return { kind: 'final', message: isZh ? `发起失败${status ? `（${status}）` : ''}。` : `Launch failed${status ? ` (${status})` : ''}.` }
  }
}
