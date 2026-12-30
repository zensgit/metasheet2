/**
 * T3-6 — Approval data as first-class multitable records (read-model projection).
 *
 * Design-lock: docs/development/t3-6-approvals-as-multitable-records-design-lock-20260703.md
 *
 * The approval engine stays the system of record. This service materializes each approval instance
 * as ONE row in a system-managed multitable sheet so 飞书-grade reporting / dashboards / views /
 * formulas come for free over the existing multitable analytics — a one-way projection, never a
 * write-back (editing the projected record never mutates the approval).
 *
 * Load-bearing invariants (all enforced by `reconcile`, the single materialization core shared by the
 * create hook, the terminal completion-event subscription, the leader-gated sweep, and the on-demand
 * reconcile):
 *
 *  §6a EVENT-SILENT — the projected write is a direct SQL materialization on `meta_records`. It does
 *  NOT go through the automation event bus, so it emits NO `record.created`/`record.updated` and can
 *  never fire a `record.*` automation rule on the system sheet (no projection→automation loop). This
 *  is why we do not reuse `RecordService.createRecord` (which emits): the strongest event-silence
 *  guarantee is a path that never touches `eventBus`.
 *
 *  §4 IDEMPOTENT — every path re-reads the AUTHORITATIVE state from `approval_instances` (+
 *  `approval_records`) and upserts guarded by `projected_version` = `approval_instances.version`
 *  (monotonic; `transition.toVersion === instance.version` post-transition). A redelivered create/
 *  terminal event whose source version is not strictly newer is a no-op — never a duplicate row.
 *
 *  §6b DETERMINISTIC RECONCILE / never-clobber — a per-instance advisory lock serializes concurrent
 *  reconciles (the auto-approve create-hook↔completion-event race, and sweep↔live-terminal). Under the
 *  lock we re-check the stored version and write BOTH `meta_records` and the mapping row only when the
 *  source is strictly newer; a stale reconcile writes NEITHER table (so it cannot clobber a live
 *  terminal record body while the mapping refuses the version downgrade). `projected_version` /
 *  `last_projected_at` / `last_error` make a lost write observable and healable on the next sweep.
 *
 *  BEST-EFFORT — a projection failure never fails the parent approval flow (the create hook and the
 *  event subscription both swallow errors; only the observability columns record them).
 *
 *  §5 SYSTEM SHEET — one system-owned base + one sheet per template family, provisioned lazily and
 *  idempotently (ON CONFLICT) on first projection, with a fixed system-authored §3 column set. The
 *  base carries a reserved system owner and no per-sheet share is minted, so it is governed by the
 *  standard multitable capability gate (per-row visibility_scope inheritance is a separate slice).
 *
 *  STRICT MODE — every organization has a base of its own, registered in `approval_projection_bases` with the first
 *  approval it projects, and a row lies in the base of its approval's organization. An approval without an active
 *  organization is left out, and so is one whose row still lies in the base of another organization, or in the sheet of a
 *  template it stood under before: only the operator's command `scripts/move-approval-projection-rows.ts` takes it out
 *  there.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'

import { Logger } from '../core/logger'
import { pool } from '../db/pg'
import { pgClientCleanup } from '../db/pg-client-cleanup'
import type { EventBus } from '../integration/events/event-bus'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ApprovalCompletionEventV1 } from '../services/ApprovalCompletionEvent'

const logger = new Logger('ApprovalRecordProjection')

/** The system-owned base that holds every per-template-family projection sheet (§5). Single source of
 *  truth lives in the side-effect-free `approval-projection-constants` (imported by the permission path);
 *  re-exported here for existing importers. */
export { APPROVAL_PROJECTION_BASE_ID } from './approval-projection-constants'
import { APPROVAL_PROJECTION_BASE_ID, APPROVAL_PROJECTION_SHEET_ID_PREFIX } from './approval-projection-constants'
/**
 * Per-column projection data-key derivation, namespaced by the row's own sheet id. Single source of
 * truth lives in the side-effect-free `approval-projection-constants` (permission-service.ts /
 * sheet-capabilities.ts read it back via `approvalProjectionParticipantPredicateSql` so a
 * reader can never drift onto a bare column key the writer below never stores under — the T36-1
 * review P1 defect that constant's own doc comment describes); re-exported here so existing
 * importers of this module (the writer itself, `approval-record-projection.test.ts`) are unaffected.
 */
export { deriveProjectionFieldId } from './approval-projection-constants'
import { deriveProjectionFieldId } from './approval-projection-constants'
import { fenceWriterEntry } from './canonical-sheet-fence'
import { assertIncomingFieldReferences } from './field-reference-wall'
/** Reserved owner/actor for the system-managed base + record rows (not a real user). */
export const APPROVAL_PROJECTION_SYSTEM_OWNER = 'system:approval-projection'
/** The organization of a deployment that has only one. */
const DEFAULT_ORG_ID = 'default'

/** Pre-migration deploy-window guard (PG 42703): the `system_kind` column may not exist yet. */
function isUndefinedColumnError(err: unknown, columnName: string): boolean {
  const code = (err as { code?: string } | null)?.code
  const message = err instanceof Error ? err.message : String(err)
  return code === '42703' && message.includes(columnName)
}

/** Terminal approval outcomes projected to the neutral read-model (Q9). */
const TERMINAL_STATUSES = new Set(['approved', 'rejected', 'revoked', 'cancelled'])

/** Approval-record actions that represent a decider (so `approverId` excludes the auto-approve create row). */
const DECISION_ACTIONS = ['approve', 'reject', 'revoke', 'sign']

/** Completion event types this service subscribes to for the terminal projection trigger. */
export const APPROVAL_COMPLETION_EVENT_TYPES = [
  'approval.approved',
  'approval.rejected',
  'approval.revoked',
  'approval.cancelled',
] as const

/**
 * The §3 allowlist — value-constrained system columns only, NEVER `form_snapshot` (a separate
 * PII-redaction review gates any form projection). Order is the sheet's field order.
 */
interface ProjectionColumn {
  key: string
  name: string
  type: 'text' | 'dateTime'
}

const PROJECTION_COLUMNS: readonly ProjectionColumn[] = [
  { key: 'requestNo', name: 'Request No', type: 'text' },
  { key: 'templateId', name: 'Template Id', type: 'text' },
  { key: 'templateName', name: 'Template Name', type: 'text' },
  { key: 'status', name: 'Status', type: 'text' },
  { key: 'outcome', name: 'Outcome', type: 'text' },
  { key: 'requesterId', name: 'Requester Id', type: 'text' },
  { key: 'approverId', name: 'Approver Id', type: 'text' },
  { key: 'createdAt', name: 'Created At', type: 'dateTime' },
  { key: 'completedAt', name: 'Completed At', type: 'dateTime' },
  { key: 'currentNodeKey', name: 'Current Node Key', type: 'text' },
]

/** The keys a projection writes into a row, of whichever projection sheet: a regular expression for Postgres. */
export const PROJECTED_KEY_PATTERN = `^${deriveProjectionFieldId(
  `${APPROVAL_PROJECTION_SHEET_ID_PREFIX}.*`, `(${PROJECTION_COLUMNS.map((column) => column.key).join('|')})`,
)}$`

/** The built-in template belongs to every organization, so the sheet of any but `default` is told by both ids. */
export function deriveProjectionSheetId(templateId: string, orgId: string = DEFAULT_ORG_ID): string {
  const family = orgId === DEFAULT_ORG_ID
    ? templateId
    : createHash('sha256').update(`${templateId}:${orgId}`).digest('hex').slice(0, 32)
  return `${APPROVAL_PROJECTION_SHEET_ID_PREFIX}${family}`
}

/** The same in SQL, for the row `instance` of `approval_instances`; NULL without a template or an organization. */
export function projectionSheetIdSql(instance: string): string {
  const template = `${instance}.template_id::text`
  return `'${APPROVAL_PROJECTION_SHEET_ID_PREFIX}' || CASE ${instance}.org_id WHEN '${DEFAULT_ORG_ID}' THEN ${template}
            ELSE left(encode(sha256(convert_to(${template} || ':' || ${instance}.org_id, 'UTF8')), 'hex'), 32) END`
}

export function deriveProjectionRecordId(instanceId: string): string {
  return `rec_apr_${instanceId}`
}

export type ProjectionOutcome =
  | { status: 'projected'; version: number }
  | { status: 'noop'; version: number; storedVersion: number }
  | { status: 'absent' }
  | { status: 'skipped'; reason: 'no-pool' | 'no-template' | 'no-organization' | 'misplaced' }

/** False when the row has to stay where it is; nothing was taken out then. */
type VacateRow = (client: PoolClient) => Promise<boolean>

interface AuthoritativeInstance {
  id: string
  /** Null in strict mode without an active organization. */
  orgId: string | null
  status: string
  version: number
  requestNo: string | null
  templateId: string | null
  templateName: string | null
  requesterId: string | null
  currentNodeKey: string | null
  createdAt: Date | null
  updatedAt: Date | null
}

interface TerminalDecision {
  approverId: string | null
  completedAt: Date | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toNullableString(value: unknown): string | null {
  if (typeof value === 'string') return value.trim().length > 0 ? value : null
  return null
}

function toNullableDate(value: unknown): Date | null {
  if (value instanceof Date) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) ? parsed : null
  }
  return null
}

function toIsoOrEmpty(value: Date | null): string {
  return value ? value.toISOString() : ''
}

/**
 * The projection service. All state lives in Postgres, so a fresh instance behaves identically to the
 * shared singleton (integration tests can construct their own against the same pool).
 */
export class ApprovalRecordProjectionService {
  private readonly subscriptionIds: string[] = []
  private readonly completionInFlight = new Set<Promise<void>>()

  /** Subscribe the terminal projection trigger to the completion bus (best-effort per event). */
  subscribe(eventBus: EventBus): void {
    try {
      for (const eventType of APPROVAL_COMPLETION_EVENT_TYPES) {
        const id = eventBus.subscribe<ApprovalCompletionEventV1>(eventType, (payload) => {
          const instanceId = payload?.approval?.instanceId
          if (typeof instanceId !== 'string' || instanceId.length === 0) return
          const task = this.reconcile(instanceId).then(
            () => undefined,
            (error) => {
              logger.warn(
                `terminal projection for ${instanceId} failed: ${error instanceof Error ? error.message : String(error)}`,
              )
            },
          )
          this.completionInFlight.add(task)
          void task.then(
            () => this.completionInFlight.delete(task),
            () => this.completionInFlight.delete(task),
          )
        })
        this.subscriptionIds.push(id)
      }
    } catch (error) {
      this.unsubscribe(eventBus)
      throw error
    }
    logger.info('ApprovalRecordProjectionService subscribed to approval completion bus')
  }

  unsubscribe(eventBus: EventBus): void {
    for (const id of this.subscriptionIds.splice(0)) eventBus.unsubscribe(id)
  }

  async drainCompletionHandlers(): Promise<void> {
    while (this.completionInFlight.size > 0) {
      await Promise.allSettled([...this.completionInFlight])
    }
  }

  /**
   * Reconcile ONE instance: re-derive the §3 columns from authoritative state and idempotently upsert
   * the projected record + mapping row, guarded by `projected_version`. The single core shared by the
   * create hook, the completion-event subscription, the sweep, and the on-demand path.
   *
   * `vacate` belongs to the operator's command alone: it takes a misplaced row out first, behind the locks and in the
   * transaction in which the row is written anew.
   */
  async reconcile(instanceId: string, vacate?: VacateRow): Promise<ProjectionOutcome> {
    if (!pool) return { status: 'skipped', reason: 'no-pool' }

    const instance = await this.loadAuthoritativeInstance(instanceId)
    if (!instance) return { status: 'absent' }
    if (!instance.templateId) return { status: 'skipped', reason: 'no-template' }
    if (!instance.orgId) return { status: 'skipped', reason: 'no-organization' }

    const terminal = TERMINAL_STATUSES.has(instance.status)
    const decision = terminal ? await this.loadTerminalDecision(instanceId, instance.status) : null
    const sheetId = deriveProjectionSheetId(instance.templateId, instance.orgId)
    const recordId = deriveProjectionRecordId(instanceId)
    const data = this.buildRecordData(sheetId, instance, terminal, decision)

    const client = await pool.connect()
    const cleanup = pgClientCleanup(client)
    try {
      await client.query('BEGIN')
      // W0-1 L4-cov-services: the PROJECTION writer class joins the canonical per-sheet fence (flag-gated
      // no-op when `MULTITABLE_ENABLE_WRITER_FENCE` is off). Projection sheets are system sheets
      // (`system_kind='approval_projection'`) and thus never a recovery target today, so the durable-block
      // check should never fire — this is the uniform all-writer discipline (v3.7 §2 all-writer matrix), and
      // it future-proofs against any later widening of recovery scope. LOCK ORDER: canonical fence FIRST,
      // then the per-instance projection lock — no other code path takes the projection lock, so no path can
      // hold projection-then-canonical, and the order cannot deadlock against fenced writers.
      await fenceWriterEntry((sql, params) => client.query(sql, params), sheetId)
      // Serialize every reconcile for THIS instance (auto-approve create-hook↔event, sweep↔terminal).
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`approval-projection:${instanceId}`])

      if (isMultiOrgStrict() && await this.liesElsewhere(client, instanceId, recordId, sheetId)) {
        if (!vacate || !await vacate(client)) {
          await client.query('COMMIT')
          return { status: 'skipped', reason: 'misplaced' }
        }
      }

      const existing = await client.query<{ projected_version: number }>(
        'SELECT projected_version FROM approval_record_projection WHERE instance_id = $1',
        [instanceId],
      )
      const storedVersion = existing.rows[0]?.projected_version
      if (storedVersion !== undefined && instance.version <= storedVersion) {
        // Stale/redelivered — never clobber a newer live projection (§6b). Write NEITHER table.
        await client.query('COMMIT')
        return { status: 'noop', version: instance.version, storedVersion }
      }

      // Provision base→sheet→fields (idempotent) BEFORE the record upsert so the meta_records→meta_sheets
      // FK is satisfied even for a concurrent first-projection of a brand-new template family.
      const baseId = await this.ensureSystemBase(client, instance.orgId)
      await this.ensureFamilySheet(client, sheetId, instance.templateId, instance.templateName, baseId)

      // revision-exempt: derived read-model projection into the system approval base, regenerable by
      // sweep()/reconcile(); authoritative history lives in the approval domain (OD-6 owner ruling).
      await client.query(
        `INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by)
         VALUES ($1, $2, $3::jsonb, 1, $4, $4)
         ON CONFLICT (id) DO UPDATE
           SET data = EXCLUDED.data,
               version = meta_records.version + 1,
               modified_by = EXCLUDED.modified_by,
               updated_at = now()`,
        [recordId, sheetId, JSON.stringify(data), APPROVAL_PROJECTION_SYSTEM_OWNER],
      )

      await client.query(
        `INSERT INTO approval_record_projection
           (instance_id, base_id, sheet_id, record_id, projected_version, last_projected_at, last_error)
         VALUES ($1, $2, $3, $4, $5, now(), NULL)
         ON CONFLICT (instance_id) DO UPDATE
           SET base_id = EXCLUDED.base_id,
               sheet_id = EXCLUDED.sheet_id,
               record_id = EXCLUDED.record_id,
               projected_version = EXCLUDED.projected_version,
               last_projected_at = now(),
               last_error = NULL`,
        [instanceId, baseId, sheetId, recordId, instance.version],
      )

      await client.query('COMMIT')
      return { status: 'projected', version: instance.version }
    } catch (error) {
      // The separate error update must not wait for locks held by a failed checkout.
      await cleanup.rollback().catch(() => cleanup.release())
      await this.recordLastError(instanceId, error)
      throw error
    } finally {
      cleanup.release()
    }
  }

  /** On-demand: reconcile every instance of a template family (best-effort per instance). */
  async reconcileTemplateFamily(templateId: string): Promise<{ scanned: number; reconciled: number }> {
    if (!pool) return { scanned: 0, reconciled: 0 }
    const rows = await pool.query<{ id: string }>(
      'SELECT id FROM approval_instances WHERE template_id = $1 ORDER BY updated_at ASC',
      [templateId],
    )
    return this.reconcileEach(rows.rows.map((row) => row.id))
  }

  /**
   * Leader-gated sweep: find instances whose authoritative version is ahead of their projection (or
   * that have no mapping row at all — a lost create write) and reconcile them. Bounded by `limit`.
   *
   * Strict mode: an approval that is left out is found again every time. Those come last, so that they hold up nobody,
   * and are counted as scanned only.
   */
  async sweep(options: { limit?: number } = {}): Promise<{ scanned: number; reconciled: number }> {
    if (!pool) return { scanned: 0, reconciled: 0 }
    const limit = Math.max(1, Math.min(options.limit ?? 200, 1000))
    const rows = await pool.query<{ id: string }>(
      isMultiOrgStrict() ? `SELECT i.id
         FROM approval_instances i
         LEFT JOIN approval_record_projection pr ON pr.instance_id = i.id
         LEFT JOIN meta_records r ON r.id = pr.record_id
         LEFT JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'
         CROSS JOIN LATERAL (SELECT ${projectionSheetIdSql('i')} AS sheet_id) own
        WHERE i.template_id IS NOT NULL
          AND (pr.instance_id IS NULL OR i.version > pr.projected_version)
        ORDER BY (o.org_id IS NOT NULL AND COALESCE(pr.sheet_id = own.sheet_id, true)
                  AND COALESCE(r.sheet_id = own.sheet_id, true)) DESC, i.updated_at ASC
        LIMIT $1` : `SELECT i.id
         FROM approval_instances i
         LEFT JOIN approval_record_projection pr ON pr.instance_id = i.id
        WHERE i.template_id IS NOT NULL
          AND (pr.instance_id IS NULL OR i.version > pr.projected_version)
        ORDER BY i.updated_at ASC
        LIMIT $1`,
      [limit],
    )
    return this.reconcileEach(rows.rows.map((row) => row.id))
  }

  private async reconcileEach(instanceIds: string[]): Promise<{ scanned: number; reconciled: number }> {
    let reconciled = 0
    for (const instanceId of instanceIds) {
      try {
        const outcome = await this.reconcile(instanceId)
        if (outcome.status === 'projected') reconciled += 1
      } catch (error) {
        logger.warn(
          `sweep/reconcile for ${instanceId} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return { scanned: instanceIds.length, reconciled }
  }

  /** Whether the row of this instance, or the mapping, is of another sheet than the one of its template and organization. */
  private async liesElsewhere(client: PoolClient, instanceId: string, recordId: string, sheetId: string): Promise<boolean> {
    const { rows } = await client.query(
      `SELECT 1 FROM meta_records WHERE id = $1 AND sheet_id <> $3
       UNION ALL
       SELECT 1 FROM approval_record_projection WHERE instance_id = $2 AND sheet_id <> $3`,
      [recordId, instanceId, sheetId],
    )
    return rows.length > 0
  }

  private async loadAuthoritativeInstance(instanceId: string): Promise<AuthoritativeInstance | null> {
    if (!pool) return null
    const strict = isMultiOrgStrict()
    const result = await pool.query<Record<string, unknown>>(
      `SELECT i.id, i.status, i.version, i.request_no, i.template_id, i.current_node_key,
              i.requester_snapshot, i.created_at, i.updated_at, t.name AS template_name${strict ? ', o.org_id' : ''}
         FROM approval_instances i
         LEFT JOIN approval_templates t ON t.id = i.template_id${strict ? `
         LEFT JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'` : ''}
        WHERE i.id = $1`,
      [instanceId],
    )
    const row = result.rows[0]
    if (!row) return null
    const requesterSnapshot = isRecord(row.requester_snapshot) ? row.requester_snapshot : {}
    return {
      id: String(row.id),
      orgId: strict ? toNullableString(row.org_id) : DEFAULT_ORG_ID,
      status: String(row.status),
      version: Number(row.version ?? 0),
      requestNo: toNullableString(row.request_no),
      templateId: toNullableString(row.template_id),
      templateName: toNullableString(row.template_name),
      requesterId: toNullableString(requesterSnapshot.id),
      currentNodeKey: toNullableString(row.current_node_key),
      createdAt: toNullableDate(row.created_at),
      updatedAt: toNullableDate(row.updated_at),
    }
  }

  /**
   * The approver + completion time of a TERMINAL instance: the most recent decider record matching the
   * terminal status. The auto-approve-at-create row is action `created` (not a decision), so it is
   * excluded — `approverId` stays null for auto-approve, matching the completion event's `actor: null`.
   */
  private async loadTerminalDecision(instanceId: string, terminalStatus: string): Promise<TerminalDecision> {
    if (!pool) return { approverId: null, completedAt: null }
    const result = await pool.query<Record<string, unknown>>(
      `SELECT actor_id, occurred_at
         FROM approval_records
        WHERE instance_id = $1
          AND action = ANY($2::text[])
          AND to_status = $3
        ORDER BY occurred_at DESC, id DESC
        LIMIT 1`,
      [instanceId, DECISION_ACTIONS, terminalStatus],
    )
    const row = result.rows[0]
    if (!row) return { approverId: null, completedAt: null }
    return {
      approverId: toNullableString(row.actor_id),
      completedAt: toNullableDate(row.occurred_at),
    }
  }

  private buildRecordData(
    sheetId: string,
    instance: AuthoritativeInstance,
    terminal: boolean,
    decision: TerminalDecision | null,
  ): Record<string, string> {
    const values: Record<string, string> = {
      requestNo: instance.requestNo ?? '',
      templateId: instance.templateId ?? '',
      templateName: instance.templateName ?? '',
      status: instance.status,
      outcome: terminal ? instance.status : '',
      requesterId: instance.requesterId ?? '',
      approverId: terminal ? (decision?.approverId ?? '') : '',
      createdAt: toIsoOrEmpty(instance.createdAt),
      completedAt: terminal ? toIsoOrEmpty(decision?.completedAt ?? instance.updatedAt) : '',
      currentNodeKey: instance.currentNodeKey ?? '',
    }
    const data: Record<string, string> = {}
    for (const column of PROJECTION_COLUMNS) {
      data[deriveProjectionFieldId(sheetId, column.key)] = values[column.key] ?? ''
    }
    return data
  }

  private async ensureSystemBase(client: PoolClient, orgId: string): Promise<string> {
    if (isMultiOrgStrict()) return this.ensureOrganizationBase(client, orgId)
    await client.query(
      `INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id)
       VALUES ($1, $2, 'table', '#5b8def', $3, NULL)
       ON CONFLICT (id) DO NOTHING`,
      [APPROVAL_PROJECTION_BASE_ID, 'Approval Records (system)', APPROVAL_PROJECTION_SYSTEM_OWNER],
    )
    return APPROVAL_PROJECTION_BASE_ID
  }

  /** The projection base of the organization, made and registered in one transaction with its first projected approval. */
  private async ensureOrganizationBase(client: PoolClient, orgId: string): Promise<string> {
    const registered = async (): Promise<string | undefined> => (await client.query<{ base_id: string }>(
      'SELECT base_id FROM approval_projection_bases WHERE org_id = $1', [orgId],
    )).rows[0]?.base_id
    const known = await registered()
    if (known) return known
    // Of two first approvals the second waits here for the first, and then finds its base.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`approval-projection-base:${orgId}`])
    const made = await registered()
    if (made) return made
    const baseId = orgId === DEFAULT_ORG_ID
      ? APPROVAL_PROJECTION_BASE_ID
      : `${APPROVAL_PROJECTION_BASE_ID}_${randomBytes(12).toString('hex')}`
    await client.query(
      `INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id, org_id)
       VALUES ($1, $2, 'table', '#5b8def', $3, NULL, $4)
       ON CONFLICT (id) DO NOTHING`,
      [baseId, 'Approval Records (system)', APPROVAL_PROJECTION_SYSTEM_OWNER, orgId],
    )
    // Refuses a base that is there already and is not this organization's. The first base has registered itself by now.
    await client.query(
      'INSERT INTO approval_projection_bases (org_id, base_id) VALUES ($1, $2) ON CONFLICT (org_id) DO NOTHING', [orgId, baseId],
    )
    return baseId
  }

  private async ensureFamilySheet(
    client: PoolClient,
    sheetId: string,
    templateId: string,
    templateName: string | null,
    baseId: string = APPROVAL_PROJECTION_BASE_ID,
  ): Promise<void> {
    // W0-1 L5 P1-a: set the server-owned, non-forgeable `system_kind` at provisioning time so the history
    // trust predicate (`isSystemSheet`) still excludes this server-regenerated read-model AFTER the forgeable
    // base_id/description trust signals were removed. `system_kind` is set ONLY by server-side provisioning
    // (here + the People preset) — never from a client request, and the L5 migration performs NO backfill
    // (owner P1: sentinel backfills launder forged sheets). Column-tolerant: a pre-migration deploy window
    // (column absent) degrades to the legacy 4-column insert; such a sheet stays NULL fail-closed (strict-
    // checked, never excluded) until re-provisioned through this path.
    await assertIncomingFieldReferences((sql, params) => client.query(sql, params), sheetId, baseId)
    try {
      await client.query(
        `INSERT INTO meta_sheets (id, base_id, name, description, system_kind)
         VALUES ($1, $2, $3, $4, 'approval_projection')
         ON CONFLICT (id) DO NOTHING`,
        [
          sheetId,
          baseId,
          `Approval · ${templateName ?? templateId}`,
          'System-managed approval read-model projection (T3-6)',
        ],
      )
    } catch (err) {
      if (!isUndefinedColumnError(err, 'system_kind')) throw err
      await client.query(
        `INSERT INTO meta_sheets (id, base_id, name, description)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [
          sheetId,
          baseId,
          `Approval · ${templateName ?? templateId}`,
          'System-managed approval read-model projection (T3-6)',
        ],
      )
    }
    if (isMultiOrgStrict()) {
      const { rows } = await client.query<{ base_id: string | null }>('SELECT base_id FROM meta_sheets WHERE id = $1', [sheetId])
      if (rows[0]?.base_id !== baseId) throw new Error(`Projection sheet ${sheetId} lies in another base`)
    }
    for (let order = 0; order < PROJECTION_COLUMNS.length; order += 1) {
      const column = PROJECTION_COLUMNS[order]
      await client.query(
        `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
         VALUES ($1, $2, $3, $4, '{}'::jsonb, $5)
         ON CONFLICT (id) DO NOTHING`,
        [deriveProjectionFieldId(sheetId, column.key), sheetId, column.name, column.type, order],
      )
    }
  }

  /** Best-effort observability: stamp the failure onto the mapping row when one already exists. */
  private async recordLastError(instanceId: string, error: unknown): Promise<void> {
    if (!pool) return
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    try {
      await pool.query(
        `UPDATE approval_record_projection
            SET last_error = $2, last_projected_at = now()
          WHERE instance_id = $1`,
        [instanceId, message],
      )
    } catch {
      // Observability is best-effort — never mask the original failure.
    }
  }
}

let sharedProjectionService: ApprovalRecordProjectionService | null = null

export function getApprovalRecordProjectionService(): ApprovalRecordProjectionService {
  if (!sharedProjectionService) sharedProjectionService = new ApprovalRecordProjectionService()
  return sharedProjectionService
}

/** Test seam — override or clear the shared singleton. */
export function setApprovalRecordProjectionServiceForTests(
  service: ApprovalRecordProjectionService | null,
): void {
  sharedProjectionService = service
}
