/**
 * #7094 S1a — sheet ↔ approval-flow links and the idempotent batch launch.
 *
 * ADR: docs/development/takeover-beiliao-20260821/adr-sheet-approval-launch-20261205.md.
 *
 * TWO SURFACES
 *   1. Links (`sheet_approval_flows`): which PUBLISHED templates a sheet may launch, in display order,
 *      each with the position map S2 enforces (岗位 → seat label + template seat + required fields).
 *      Full replace, upserted on (sheet_id, approval_template_id) so a kept link keeps its id.
 *   2. Launch (`sheet_approval_launches` + `_rows`): one confirmed batch of rows → exactly one approval
 *      instance, frozen at creation (template version + resolved positions).
 *
 * THE LAUNCH IS THREE STEPS, NOT ONE TRANSACTION. `ApprovalProductService.createApproval` opens its OWN
 * connection and transaction (and, for record-link templates, takes the same row-auth advisory lock and
 * `meta_records FOR UPDATE` this module takes). Holding a transaction or a lock across it could hang
 * with no deadlock detection, and an outer COMMIT failing after the instance committed would mint a
 * second instance on retry. So, exactly like the automation bridge and record-level submit:
 *   A. one short transaction: phased authority + row locks, locked re-read of sheet / rows / row-level
 *      deny, the link row pinned FOR SHARE, then the CLAIM `INSERT … ON CONFLICT ON CONSTRAINT
 *      uniq_sheet_approval_launches_request DO NOTHING` plus the launch rows. COMMIT. A refusal rolls
 *      everything back (no residue).
 *   B. `createApproval` with no transaction or lock held. If it REFUSES (4xx, before its COMMIT) the claim is
 *      DELETED so the same clientRequestId can be retried; any other failure may come after its COMMIT, so
 *      the claim is kept (502 CREATE_UNVERIFIED) rather than risk a second instance.
 *   C. one UPDATE, by the claim's only owner, attaching the instance and the freeze in a single statement.
 * The idempotency ruling is the DATABASE's unique index, not a pre-read: two requests with the same
 * key both reach the INSERT, exactly one inserts, the other reads the winner (waiting a bounded time
 * for the winner's step C) and returns the SAME launch + instance.
 *
 * KNOWN WINDOW (ADR §5): a crash between B's COMMIT and C leaves the claim in flight with an instance
 * that no launch names. Closing it needs createApproval to accept a caller transaction, which this
 * slice must not change. The claim is kept (never auto-reclaimed — reclaiming would mint a duplicate).
 */
import { randomUUID } from 'node:crypto'

import { Logger } from '../core/logger'
import {
  canReadApprovalTemplateForAutomation,
  loadApprovalTemplateReader,
  loadReadableApprovalTemplateNames,
} from '../multitable/automation-approval-template-access'
import { applyTemplateVisibilityFilter } from './ApprovalProductService'
import {
  loadDeniedRecordIds,
  loadRowLevelReadDenyEnabledStrict,
  type QueryFn,
} from '../multitable/permission-service'
import {
  lockRecordLinkMultiTargetCreatePathOnQuery,
  resolveSheetCapabilitiesForUserOnQuery,
} from './approval-record-link-txn-auth'

const logger = new Logger('SheetApprovalLaunchService')

export const SHEET_APPROVAL_LAUNCH_LIMITS = Object.freeze({
  maxRows: 500,
  maxFlows: 50,
  maxPositions: 20,
  maxRequiredFieldsPerPosition: 200,
  /** How long a duplicate request waits for the winner's attach before answering IN_FLIGHT. */
  inFlightWaitMs: 5000,
  inFlightPollMs: 100,
})

export const SHEET_APPROVAL_ERROR_CODES = Object.freeze({
  launchPermissionDenied: 'SHEET_APPROVAL_LAUNCH_PERMISSION_DENIED',
  rowsForbidden: 'SHEET_APPROVAL_LAUNCH_ROWS_FORBIDDEN',
  flowNotLinked: 'SHEET_APPROVAL_FLOW_NOT_LINKED',
  keyConflict: 'SHEET_APPROVAL_LAUNCH_KEY_CONFLICT',
  inFlight: 'SHEET_APPROVAL_LAUNCH_IN_FLIGHT',
  attachFailed: 'SHEET_APPROVAL_LAUNCH_ATTACH_FAILED',
  createUnverified: 'SHEET_APPROVAL_LAUNCH_CREATE_UNVERIFIED',
  launchNotFound: 'SHEET_APPROVAL_LAUNCH_NOT_FOUND',
  templateUnavailable: 'SHEET_APPROVAL_FLOW_TEMPLATE_UNAVAILABLE',
  templateNotPublished: 'SHEET_APPROVAL_FLOW_TEMPLATE_NOT_PUBLISHED',
  fieldUnknown: 'SHEET_APPROVAL_FLOW_FIELD_UNKNOWN',
  positionUnresolved: 'SHEET_APPROVAL_FLOW_POSITION_UNRESOLVED',
  sheetNotFound: 'NOT_FOUND',
})

/** Values-free coded refusal; `details` only ever carries indexes / admin-authored position keys. */
export class SheetApprovalLaunchError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'SheetApprovalLaunchError'
  }
}

// ── Types ────────────────────────────────────────────────────────────────────────────────────────

export interface SheetApprovalPosition {
  seatLabel: string
  /** A `handler` node of the template's published graph. */
  nodeKey: string
  /** Index into that node's `assigneeSources` — one source per seat (assignments carry it as `resolvedFrom.sourceIndex`). */
  sourceIndex: number
  requiredFieldIds: string[]
}

export type SheetApprovalPositionMap = Record<string, SheetApprovalPosition>

export interface SheetApprovalFlowInput {
  templateId: string
  positionFieldMap: SheetApprovalPositionMap
}

export interface SheetApprovalFlow {
  id: string
  sheetId: string
  templateId: string
  templateName: string | null
  sortOrder: number
  positionFieldMap: SheetApprovalPositionMap
  createdBy: string
  updatedBy: string | null
  createdAt: string
  updatedAt: string
}

export interface FrozenPosition extends SheetApprovalPosition {
  positionKey: string
  /** The seat exists in the instance's OWN published graph (a handler node with that source index). */
  resolved: boolean
  /** Users seated there at creation (only when that node was active at creation; transfers move them later). */
  assigneeIds: string[]
}

export interface FrozenPositionAssignments {
  positions: FrozenPosition[]
}

export interface SheetApprovalLaunch {
  id: string
  sheetId: string
  templateId: string
  flowId: string | null
  approvalInstanceId: string | null
  initiatorId: string
  clientRequestId: string
  frozenTemplateVersionId: string | null
  frozenPublishedDefinitionId: string | null
  frozenPositionAssignments: FrozenPositionAssignments | null
  rowIds: string[]
  createdAt: string
  attachedAt: string | null
}

export interface CreatedApprovalRef {
  id: string
  templateVersionId?: string | null
  publishedDefinitionId?: string | null
}

/** Structurally `CreateApprovalActor` (module-private in ApprovalProductService). */
export interface LaunchApprovalActor {
  userId: string
  userName?: string
  email?: string
  roles?: string[]
  permissions?: string[]
}

export interface TransactionRunner {
  <T>(fn: (query: QueryFn) => Promise<T>): Promise<T>
}

export interface LaunchDeps {
  /** Pool-level query (no transaction): step C, compensation, waits, freeze reads. */
  query: QueryFn
  /** Step A's transaction. */
  runInTransaction: TransactionRunner
  createApproval: (request: { templateId: string; formData: Record<string, unknown> }, actor: LaunchApprovalActor) => Promise<CreatedApprovalRef>
  /** Test seam only; production uses the real clock. */
  sleep?: (ms: number) => Promise<void>
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' ? value : ''
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return toIso(value)
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function asPositionMap(value: unknown): SheetApprovalPositionMap {
  const parsed = parseJson(value)
  return isRecord(parsed) ? (parsed as SheetApprovalPositionMap) : {}
}

function asFrozenPositions(value: unknown): FrozenPositionAssignments | null {
  const parsed = parseJson(value)
  return isRecord(parsed) && Array.isArray(parsed.positions) ? (parsed as unknown as FrozenPositionAssignments) : null
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort()
  const right = [...b].sort()
  return left.every((id, index) => id === right[index])
}

type GraphNode = { key?: unknown; type?: unknown; config?: unknown }

function graphNodes(runtimeGraph: unknown): GraphNode[] {
  const graph = parseJson(runtimeGraph)
  if (!isRecord(graph) || !Array.isArray(graph.nodes)) return []
  return graph.nodes.filter(isRecord) as GraphNode[]
}

/** A position names a seat that exists: a `handler` node whose `assigneeSources[sourceIndex]` is present. */
export function positionSeatExists(runtimeGraph: unknown, position: Pick<SheetApprovalPosition, 'nodeKey' | 'sourceIndex'>): boolean {
  const node = graphNodes(runtimeGraph).find((candidate) => candidate.key === position.nodeKey)
  if (!node || node.type !== 'handler' || !isRecord(node.config)) return false
  const sources = node.config.assigneeSources
  return Array.isArray(sources) && Number.isInteger(position.sourceIndex) && position.sourceIndex >= 0
    && position.sourceIndex < sources.length
}

function serializeFlow(row: Record<string, unknown>, names: Map<string, string>): SheetApprovalFlow {
  const templateId = String(row.approval_template_id ?? '')
  return {
    id: String(row.id ?? ''),
    sheetId: String(row.sheet_id ?? ''),
    templateId,
    templateName: names.get(templateId.toLowerCase()) ?? null,
    sortOrder: Number(row.sort_order ?? 0),
    positionFieldMap: asPositionMap(row.position_field_map),
    createdBy: String(row.created_by ?? ''),
    updatedBy: typeof row.updated_by === 'string' ? row.updated_by : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function serializeLaunch(row: Record<string, unknown>, rowIds: string[]): SheetApprovalLaunch {
  return {
    id: String(row.id ?? ''),
    sheetId: String(row.sheet_id ?? ''),
    templateId: String(row.approval_template_id ?? ''),
    flowId: typeof row.flow_id === 'string' ? row.flow_id : null,
    approvalInstanceId: typeof row.approval_instance_id === 'string' ? row.approval_instance_id : null,
    initiatorId: String(row.initiator_id ?? ''),
    clientRequestId: String(row.client_request_id ?? ''),
    frozenTemplateVersionId: typeof row.frozen_template_version_id === 'string' ? row.frozen_template_version_id : null,
    frozenPublishedDefinitionId: typeof row.frozen_published_definition_id === 'string' ? row.frozen_published_definition_id : null,
    frozenPositionAssignments: asFrozenPositions(row.frozen_position_assignments),
    rowIds,
    createdAt: toIso(row.created_at),
    attachedAt: toIsoOrNull(row.attached_at),
  }
}

const LAUNCH_COLUMNS = `id, sheet_id, approval_template_id, flow_id, approval_instance_id, initiator_id, client_request_id,
  frozen_template_version_id, frozen_published_definition_id, frozen_position_assignments, created_at, attached_at`

async function loadLaunchRowIds(query: QueryFn, launchId: string): Promise<string[]> {
  const result = await query(
    'SELECT record_id FROM sheet_approval_launch_rows WHERE launch_id = $1 ORDER BY ordinal ASC',
    [launchId],
  )
  return (result.rows as Array<{ record_id?: unknown }>).map((row) => String(row.record_id ?? ''))
}

// ── Links ────────────────────────────────────────────────────────────────────────────────────────

export async function listSheetApprovalFlows(query: QueryFn, sheetId: string, viewerUserId: string): Promise<SheetApprovalFlow[]> {
  const result = await query(
    `SELECT id, sheet_id, approval_template_id, position_field_map, sort_order, created_by, updated_by, created_at, updated_at
       FROM sheet_approval_flows
      WHERE sheet_id = $1
      ORDER BY sort_order ASC, created_at ASC`,
    [sheetId],
  )
  const rows = result.rows as Array<Record<string, unknown>>
  // Names are decoration gated like every other template-name read (approvals:read + visibility).
  const names = await loadReadableApprovalTemplateNames(query, rows.map((row) => String(row.approval_template_id ?? '')), viewerUserId)
  return rows.map((row) => serializeFlow(row, names))
}

/**
 * Full replace of a sheet's links. Every template must be readable by the administrator, PUBLISHED, and
 * every position must name a handler seat of its active published graph and only fields of THIS sheet.
 * Serialized per sheet (advisory lock) so two concurrent replaces cannot interleave.
 */
export async function replaceSheetApprovalFlows(
  runInTransaction: TransactionRunner,
  input: { sheetId: string; actorId: string; flows: SheetApprovalFlowInput[] },
): Promise<SheetApprovalFlow[]> {
  return runInTransaction(async (q) => {
    await q('SELECT pg_advisory_xact_lock(hashtext($1))', [`sheet-approval-flows:${input.sheetId}`])
    const sheet = (await q(
      `SELECT s.base_id, b.workspace_id
         FROM meta_sheets s
         LEFT JOIN meta_bases b ON b.id = s.base_id
        WHERE s.id = $1 AND s.deleted_at IS NULL`,
      [input.sheetId],
    )).rows[0] as { base_id?: unknown; workspace_id?: unknown } | undefined
    if (!sheet || typeof sheet.base_id !== 'string') {
      throw new SheetApprovalLaunchError(404, SHEET_APPROVAL_ERROR_CODES.sheetNotFound, 'Sheet not found')
    }
    const fieldIds = new Set(
      ((await q('SELECT id FROM meta_fields WHERE sheet_id = $1', [input.sheetId])).rows as Array<{ id?: unknown }>)
        .map((row) => String(row.id ?? '')),
    )

    const canonicalTemplateIds: string[] = []
    for (const [flowIndex, flow] of input.flows.entries()) {
      if (!(await canReadApprovalTemplateForAutomation(q, flow.templateId, input.actorId))) {
        throw new SheetApprovalLaunchError(422, SHEET_APPROVAL_ERROR_CODES.templateUnavailable, 'Approval template is not available', { flowIndex })
      }
      const template = (await q(
        `SELECT t.id::text AS id, t.status, t.active_version_id, pd.runtime_graph
           FROM approval_templates t
           LEFT JOIN LATERAL (
             SELECT runtime_graph FROM approval_published_definitions
              WHERE template_version_id = t.active_version_id
              ORDER BY is_active DESC, published_at DESC
              LIMIT 1
           ) pd ON TRUE
          WHERE t.id = $1::uuid`,
        [flow.templateId],
      )).rows[0] as { id?: unknown; status?: unknown; active_version_id?: unknown; runtime_graph?: unknown } | undefined
      if (!template || template.status !== 'published' || !template.active_version_id || !template.runtime_graph) {
        throw new SheetApprovalLaunchError(422, SHEET_APPROVAL_ERROR_CODES.templateNotPublished, 'Approval template is not published', { flowIndex })
      }
      for (const [positionKey, position] of Object.entries(flow.positionFieldMap)) {
        if (!position.requiredFieldIds.every((fieldId) => fieldIds.has(fieldId))) {
          throw new SheetApprovalLaunchError(422, SHEET_APPROVAL_ERROR_CODES.fieldUnknown, 'A required field is not a field of this sheet', { flowIndex, positionKey })
        }
        if (!positionSeatExists(template.runtime_graph, position)) {
          throw new SheetApprovalLaunchError(422, SHEET_APPROVAL_ERROR_CODES.positionUnresolved, 'A position does not name a handler seat of the published template', { flowIndex, positionKey })
        }
      }
      canonicalTemplateIds.push(String(template.id))
    }

    await q(
      'DELETE FROM sheet_approval_flows WHERE sheet_id = $1 AND NOT (approval_template_id = ANY($2::text[]))',
      [input.sheetId, canonicalTemplateIds],
    )
    for (const [index, flow] of input.flows.entries()) {
      await q(
        `INSERT INTO sheet_approval_flows
           (id, sheet_id, base_id, workspace_id, approval_template_id, position_field_map, sort_order, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $8)
         ON CONFLICT ON CONSTRAINT uniq_sheet_approval_flows_sheet_template DO UPDATE
           SET position_field_map = EXCLUDED.position_field_map,
               sort_order = EXCLUDED.sort_order,
               base_id = EXCLUDED.base_id,
               workspace_id = EXCLUDED.workspace_id,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()`,
        [
          `saf_${randomUUID()}`,
          input.sheetId,
          sheet.base_id,
          typeof sheet.workspace_id === 'string' ? sheet.workspace_id : null,
          canonicalTemplateIds[index],
          JSON.stringify(flow.positionFieldMap),
          index,
          input.actorId,
        ],
      )
    }
    return listSheetApprovalFlows(q, input.sheetId, input.actorId)
  })
}

// ── Launch ───────────────────────────────────────────────────────────────────────────────────────

type ClaimOutcome =
  | { kind: 'claimed'; launchId: string; positionFieldMap: SheetApprovalPositionMap }
  | { kind: 'existing'; launchId: string }

/**
 * Step A. Runs entirely on the transaction's query; any refusal throws and rolls back (no claim, no rows).
 * Lock order = the record-link create path (bases → sheets → actor authority → sheet grants → row-auth
 * advisory + meta_records FOR UPDATE), then every authorization is RE-READ under those locks.
 */
async function claimLaunch(
  q: QueryFn,
  input: { sheetId: string; templateId: string; rowIds: string[]; clientRequestId: string; actorId: string },
): Promise<ClaimOutcome> {
  const sheet = (await q('SELECT base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL', [input.sheetId])).rows[0] as
    { base_id?: unknown } | undefined
  if (!sheet || typeof sheet.base_id !== 'string') {
    throw new SheetApprovalLaunchError(404, SHEET_APPROVAL_ERROR_CODES.sheetNotFound, 'Sheet not found')
  }
  const baseId = sheet.base_id

  await lockRecordLinkMultiTargetCreatePathOnQuery(q, {
    userId: input.actorId,
    targets: input.rowIds.map((recordId) => ({ baseId, sheetId: input.sheetId, recordId })),
  })

  // Locked re-read of "this sheet is readable" (the launch authority is approvals:write + sheet read), DB-only:
  // admin role, permission codes and sheet-scoped grants all through this transaction, no RBAC cache, no JWT
  // claim. Deliberately the sheet read the grid uses, not the record-link dual base+sheet gate (that one is
  // for a form pointing INTO another sheet, and would refuse a sheet reader who holds no base-level code).
  const sheetAuth = await resolveSheetCapabilitiesForUserOnQuery(q, input.sheetId, input.actorId)
  const rowsForbidden = () => new SheetApprovalLaunchError(403, SHEET_APPROVAL_ERROR_CODES.rowsForbidden, 'Some selected rows are not available')
  if (!sheetAuth.isAdminRole && sheetAuth.capabilities.canRead !== true) throw rowsForbidden()

  // Every selected row exists on THIS sheet. Missing and denied share one values-free refusal.
  const present = new Set(
    ((await q('SELECT id FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])', [input.sheetId, input.rowIds])).rows as
      Array<{ id?: unknown }>).map((row) => String(row.id ?? '')),
  )
  if (!input.rowIds.every((recordId) => present.has(recordId))) throw rowsForbidden()

  // Row-level read deny (admins bypass it, as in the record-link probe).
  if (!sheetAuth.isAdminRole && (await loadRowLevelReadDenyEnabledStrict(q, input.sheetId))) {
    const denied = await loadDeniedRecordIds(q, input.sheetId, input.actorId, input.rowIds)
    if (denied.size > 0) throw rowsForbidden()
  }

  // The link, pinned FOR SHARE so a concurrent unlink waits for this claim to commit.
  const flow = (await q(
    `SELECT id, position_field_map FROM sheet_approval_flows
      WHERE sheet_id = $1 AND lower(approval_template_id) = lower($2)
      FOR SHARE`,
    [input.sheetId, input.templateId],
  )).rows[0] as { id?: unknown; position_field_map?: unknown } | undefined
  if (!flow || typeof flow.id !== 'string') {
    throw new SheetApprovalLaunchError(422, SHEET_APPROVAL_ERROR_CODES.flowNotLinked, 'This approval flow is not linked to the sheet')
  }

  const workspace = (await q('SELECT workspace_id FROM meta_bases WHERE id = $1', [baseId])).rows[0] as { workspace_id?: unknown } | undefined
  const launchId = `sal_${randomUUID()}`
  const claimed = await q(
    `INSERT INTO sheet_approval_launches
       (id, sheet_id, base_id, workspace_id, flow_id, approval_template_id, initiator_id, client_request_id)
     VALUES ($1, $2, $3, $4, $5, (SELECT approval_template_id FROM sheet_approval_flows WHERE id = $5), $6, $7)
     ON CONFLICT ON CONSTRAINT uniq_sheet_approval_launches_request DO NOTHING
     RETURNING id`,
    [
      launchId,
      input.sheetId,
      baseId,
      typeof workspace?.workspace_id === 'string' ? workspace.workspace_id : null,
      flow.id,
      input.actorId,
      input.clientRequestId,
    ],
  )
  if (claimed.rows.length === 0) {
    const existing = (await q(
      'SELECT id FROM sheet_approval_launches WHERE sheet_id = $1 AND client_request_id = $2',
      [input.sheetId, input.clientRequestId],
    )).rows[0] as { id?: unknown } | undefined
    if (!existing || typeof existing.id !== 'string') {
      // Unreachable while the constraint holds (DO NOTHING only fires on a committed/visible conflict).
      throw new SheetApprovalLaunchError(409, SHEET_APPROVAL_ERROR_CODES.inFlight, 'This launch is still being created; retry shortly')
    }
    return { kind: 'existing', launchId: existing.id }
  }

  await q(
    `INSERT INTO sheet_approval_launch_rows (launch_id, record_id, ordinal)
     SELECT $1, rid, ord::int - 1 FROM unnest($2::text[]) WITH ORDINALITY AS t(rid, ord)`,
    [launchId, input.rowIds],
  )
  return { kind: 'claimed', launchId, positionFieldMap: asPositionMap(flow.position_field_map) }
}

async function loadLaunchRow(query: QueryFn, launchId: string): Promise<Record<string, unknown> | null> {
  const result = await query(`SELECT ${LAUNCH_COLUMNS} FROM sheet_approval_launches WHERE id = $1`, [launchId])
  return (result.rows[0] as Record<string, unknown> | undefined) ?? null
}

/**
 * A replay returns the winner's ids only for the SAME request: same initiator, same template, same row
 * set. Anything else is a reused key → 409 (and never another user's launch).
 */
function assertReplayMatches(
  row: Record<string, unknown>,
  rowIds: string[],
  input: { templateId: string; rowIds: string[]; actorId: string },
): void {
  const sameInitiator = row.initiator_id === input.actorId
  const sameTemplate = String(row.approval_template_id ?? '').toLowerCase() === input.templateId.toLowerCase()
  const sameRows = sameIdSet(rowIds, input.rowIds)
  if (!sameInitiator || !sameTemplate || !sameRows) {
    throw new SheetApprovalLaunchError(409, SHEET_APPROVAL_ERROR_CODES.keyConflict, 'This request id was already used for a different launch')
  }
}

async function resolveFrozenPositions(
  query: QueryFn,
  positionFieldMap: SheetApprovalPositionMap,
  created: CreatedApprovalRef,
): Promise<FrozenPositionAssignments> {
  const entries = Object.entries(positionFieldMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (entries.length === 0) return { positions: [] }
  const definitionId = typeof created.publishedDefinitionId === 'string' ? created.publishedDefinitionId : ''
  const graph = definitionId
    ? ((await query('SELECT runtime_graph FROM approval_published_definitions WHERE id = $1', [definitionId])).rows[0] as
      { runtime_graph?: unknown } | undefined)?.runtime_graph
    : null
  const assignments = (await query(
    `SELECT assignee_id, node_key, metadata FROM approval_assignments
      WHERE instance_id = $1 AND is_active = TRUE AND assignment_type = 'user'`,
    [created.id],
  )).rows as Array<{ assignee_id?: unknown; node_key?: unknown; metadata?: unknown }>
  return {
    positions: entries.map(([positionKey, position]) => {
      const assigneeIds = assignments
        .filter((row) => {
          const metadata = parseJson(row.metadata)
          const resolvedFrom = isRecord(metadata) ? metadata.resolvedFrom : null
          return row.node_key === position.nodeKey && isRecord(resolvedFrom) && resolvedFrom.sourceIndex === position.sourceIndex
        })
        .map((row) => String(row.assignee_id ?? ''))
        .sort()
      return {
        positionKey,
        seatLabel: position.seatLabel,
        nodeKey: position.nodeKey,
        sourceIndex: position.sourceIndex,
        requiredFieldIds: [...position.requiredFieldIds],
        resolved: positionSeatExists(graph, position),
        assigneeIds,
      }
    }),
  }
}

/** Duplicate request: wait (bounded) for the winner's attach, then replay or answer IN_FLIGHT. */
async function replayExisting(
  deps: LaunchDeps,
  launchId: string,
  input: { templateId: string; rowIds: string[]; actorId: string },
): Promise<{ launch: SheetApprovalLaunch; replayed: true }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = Date.now() + SHEET_APPROVAL_LAUNCH_LIMITS.inFlightWaitMs
  for (;;) {
    const row = await loadLaunchRow(deps.query, launchId)
    if (!row) {
      // The winner's create failed and released the claim: the caller may retry the same key.
      throw new SheetApprovalLaunchError(409, SHEET_APPROVAL_ERROR_CODES.inFlight, 'This launch is still being created; retry shortly')
    }
    const rowIds = await loadLaunchRowIds(deps.query, launchId)
    assertReplayMatches(row, rowIds, input)
    if (typeof row.approval_instance_id === 'string') return { launch: serializeLaunch(row, rowIds), replayed: true }
    if (Date.now() >= deadline) {
      throw new SheetApprovalLaunchError(409, SHEET_APPROVAL_ERROR_CODES.inFlight, 'This launch is still being created; retry shortly')
    }
    await sleep(SHEET_APPROVAL_LAUNCH_LIMITS.inFlightPollMs)
  }
}

export async function launchSheetApproval(
  deps: LaunchDeps,
  input: { sheetId: string; templateId: string; rowIds: string[]; clientRequestId: string; actor: LaunchApprovalActor },
): Promise<{ launch: SheetApprovalLaunch; replayed: boolean }> {
  const actorId = input.actor.userId
  const claim = await deps.runInTransaction((q) => claimLaunch(q, { ...input, actorId }))
  if (claim.kind === 'existing') {
    return replayExisting(deps, claim.launchId, { templateId: input.templateId, rowIds: input.rowIds, actorId })
  }

  // Step B — no transaction, no lock held.
  let created: CreatedApprovalRef
  try {
    created = await deps.createApproval({ templateId: input.templateId, formData: {} }, input.actor)
  } catch (error) {
    // Release the claim ONLY on a definite refusal (a 4xx: createApproval refuses before its COMMIT). Anything
    // else is ambiguous — createApproval keeps working after its COMMIT (projection, post-commit emits, the
    // viewer-scoped response read that can answer 500) — so the instance may exist, and releasing the claim
    // would let a retry with the same key mint a second one. Keep it, like a failed attach (ADR §5).
    const status = typeof (error as { statusCode?: unknown })?.statusCode === 'number'
      ? (error as { statusCode: number }).statusCode
      : null
    const definiteRefusal = status !== null && status >= 400 && status < 500
    if (!definiteRefusal) {
      logger.error(
        `[sheet.approval.launch] launch ${claim.launchId} create outcome unknown; claim kept`,
        error instanceof Error ? new Error(error.name) : undefined,
      )
      throw new SheetApprovalLaunchError(502, SHEET_APPROVAL_ERROR_CODES.createUnverified, 'The approval may have been created; this launch is kept and its request id cannot be reused')
    }
    try {
      await deps.query('DELETE FROM sheet_approval_launches WHERE id = $1', [claim.launchId])
    } catch (releaseError) {
      logger.error(
        `[sheet.approval.launch] claim ${claim.launchId} could not be released after a failed create`,
        releaseError instanceof Error ? new Error(releaseError.name) : undefined,
      )
    }
    throw error
  }

  // Step C — attach + freeze in one statement (only this request owns the claim it inserted).
  try {
    const frozen = await resolveFrozenPositions(deps.query, claim.positionFieldMap, created)
    const attached = await deps.query(
      `UPDATE sheet_approval_launches
          SET approval_instance_id = $2,
              frozen_template_version_id = $3,
              frozen_published_definition_id = $4,
              frozen_position_assignments = $5::jsonb,
              attached_at = NOW()
        WHERE id = $1
        RETURNING ${LAUNCH_COLUMNS}`,
      [claim.launchId, created.id, created.templateVersionId ?? null, created.publishedDefinitionId ?? null, JSON.stringify(frozen)],
    )
    const row = attached.rows[0] as Record<string, unknown> | undefined
    if (!row) throw new Error('attach matched no claim')
    return { launch: serializeLaunch(row, await loadLaunchRowIds(deps.query, claim.launchId)), replayed: false }
  } catch (error) {
    // The instance EXISTS. Releasing the claim would let a retry mint a second one: keep it, log ids only.
    logger.error(
      `[sheet.approval.launch] launch ${claim.launchId} could not attach approval instance ${created.id}; claim kept`,
      error instanceof Error ? new Error(error.name) : undefined,
    )
    throw new SheetApprovalLaunchError(502, SHEET_APPROVAL_ERROR_CODES.attachFailed, 'The approval was created but could not be linked to the launch')
  }
}

/** One launch of THIS sheet; rows the viewer may not read (row-level deny) are left out. */
export async function getSheetApprovalLaunch(
  query: QueryFn,
  input: { sheetId: string; launchId: string; viewerUserId: string; viewerIsAdmin: boolean },
): Promise<SheetApprovalLaunch> {
  const row = await loadLaunchRow(query, input.launchId)
  if (!row || row.sheet_id !== input.sheetId) {
    throw new SheetApprovalLaunchError(404, SHEET_APPROVAL_ERROR_CODES.launchNotFound, 'Launch not found')
  }
  let rowIds = await loadLaunchRowIds(query, input.launchId)
  if (!input.viewerIsAdmin && rowIds.length > 0 && (await loadRowLevelReadDenyEnabledStrict(query, input.sheetId))) {
    const denied = await loadDeniedRecordIds(query, input.sheetId, input.viewerUserId, rowIds)
    rowIds = rowIds.filter((recordId) => !denied.has(recordId))
  }
  return serializeLaunch(row, rowIds)
}

// ── Launchable (S1b) ─────────────────────────────────────────────────────────────────────────────

/** One position as a launcher sees it: the label and how many fields it must fill — never node keys or field ids. */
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
  /** `approval_templates.active_version_id` — the version createApproval will freeze. */
  publishedVersionId: string
  publishedDefinitionId: string
  positions: LaunchablePositionSummary[]
}

function summarizePositions(map: SheetApprovalPositionMap): LaunchablePositionSummary[] {
  return Object.entries(map)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([positionKey, position]) => ({
      positionKey,
      seatLabel: typeof position?.seatLabel === 'string' ? position.seatLabel : '',
      requiredFieldCount: Array.isArray(position?.requiredFieldIds) ? position.requiredFieldIds.length : 0,
    }))
}

/**
 * #7094 S1b — the links of THIS sheet a reader may pick in the launch dialog: linked, and the template
 * CURRENTLY published under the same predicate createApproval enforces (ApprovalProductService
 * assembleCreationContext: `status = 'published'` AND the active version's published definition
 * `is_active`), AND visible to the viewer under the template's own `visibility_scope` (the predicate
 * createApproval re-checks at its create boundary). An unpublished / archived / invisible template is
 * left out, never refused. Names are decoration under the usual `approvals:read` + visibility gate.
 *
 * The caller has already passed the sheet `canRead` gate. The join is on TEXT (`id::text = lower(...)`):
 * a malformed stored id must not raise 22P02 and take the list down.
 */
export async function listLaunchableSheetApprovalFlows(
  query: QueryFn,
  sheetId: string,
  viewerUserId: string,
): Promise<LaunchableSheetApprovalFlow[]> {
  const reader = await loadApprovalTemplateReader(query, viewerUserId)
  if (!reader) return []
  const conditions: string[] = [
    'f.sheet_id = $1',
    "t.status = 'published'",
    't.active_version_id IS NOT NULL',
  ]
  const params: unknown[] = [sheetId]
  applyTemplateVisibilityFilter(conditions, params, 2, reader.actor)
  const result = await query(
    `SELECT f.id, f.approval_template_id, f.position_field_map, f.sort_order,
            t.id::text AS template_id, t.active_version_id::text AS published_version_id,
            pd.id::text AS published_definition_id
       FROM sheet_approval_flows f
       JOIN approval_templates t ON t.id::text = lower(f.approval_template_id)
       JOIN LATERAL (
         SELECT id FROM approval_published_definitions
          WHERE template_version_id = t.active_version_id AND is_active = TRUE
          ORDER BY published_at DESC
          LIMIT 1
       ) pd ON TRUE
      WHERE ${conditions.join(' AND ')}
      ORDER BY f.sort_order ASC, f.created_at ASC`,
    params,
  )
  const rows = result.rows as Array<Record<string, unknown>>
  const names = await loadReadableApprovalTemplateNames(query, rows.map((row) => String(row.template_id ?? '')), viewerUserId)
  return rows.map((row) => {
    const templateId = String(row.template_id ?? '')
    return {
      flowId: String(row.id ?? ''),
      templateId,
      templateName: names.get(templateId.toLowerCase()) ?? null,
      sortOrder: Number(row.sort_order ?? 0),
      publishedVersionId: String(row.published_version_id ?? ''),
      publishedDefinitionId: String(row.published_definition_id ?? ''),
      positions: summarizePositions(asPositionMap(row.position_field_map)),
    }
  })
}

