import { createHash, randomUUID } from 'crypto'

import { fenceOrgOf, type OrgBoundAccess } from '../org/object-org'
import { insertBatchConfigProposal } from './batch-config-proposals'
import {
  createSheet,
  createView,
  ensureFields,
  type MultitableProvisioningField,
  type MultitableProvisioningFieldDescriptor,
  type MultitableProvisioningQueryFn,
  type MultitableProvisioningSheet,
  type MultitableProvisioningView,
} from './provisioning'
import {
  assertBatchWorkflowFitsSheet,
  MultitableTemplateBatchWorkflowError,
  parseBatchWorkflowDescriptor,
  remapBatchWorkflowDescriptor,
  type BatchWorkflowDescriptor,
} from './template-batch-workflow'

export type MultitableTemplateField = MultitableProvisioningFieldDescriptor & {
  description?: string
}

export type MultitableTemplateView = {
  id: string
  name: string
  type: string
  groupByFieldId?: string
  dateFieldId?: string
  titleFieldId?: string
  hiddenFieldIds?: string[]
  config?: Record<string, unknown>
}

export type MultitableTemplateSheet = {
  id: string
  name: string
  description?: string | null
  fields: MultitableTemplateField[]
  views: MultitableTemplateView[]
  /** Present only when a custom template captured a batch workflow. Builtin templates omit the key. */
  batchWorkflow?: BatchWorkflowDescriptor
}

export type MultitableTemplate = {
  id: string
  name: string
  description: string
  category: string
  icon: string
  color: string
  sheets: MultitableTemplateSheet[]
}

export type MultitableTemplateBase = {
  id: string
  name: string
  icon: string | null
  color: string | null
  ownerId: string | null
  workspaceId: string | null
}

export type InstallMultitableTemplateInput = {
  query: MultitableProvisioningQueryFn
  access?: OrgBoundAccess
  templateId: string
  /**
   * 已解析好的模板描述。用户自定义模板(id 以 `mtpl_` 开头)存在 DB 里,不在
   * TEMPLATE_LIBRARY 常量表里,由路由按租户维度查出来后从这里传进来;省略时
   * (内置模板)走原来的 getMultitableTemplate 查表路径,行为逐字不变。
   */
  template?: MultitableTemplate
  baseId?: string
  baseName?: string
  createdBy?: string | null
  ownerId?: string | null
  workspaceId?: string | null
  idGenerator?: (prefix: string) => string
}

export type InstallMultitableTemplateResult = {
  template: MultitableTemplate
  base: MultitableTemplateBase
  /**
   * S3 fix round 1 (R12): the install response is a client-facing body, so a template sheet — which never
   * carries a server-owned kind — answers WITHOUT the `systemKind` key provisioning reads (byte-identical
   * to the pre-S3 response). A sheet that somehow did carry a kind keeps it.
   */
  sheets: Array<Omit<MultitableProvisioningSheet, 'systemKind'> & { systemKind?: string | null; batchWorkflowPending?: true }>
  fields: MultitableProvisioningField[]
  views: MultitableProvisioningView[]
}

export type MultitableTemplateConflictKind =
  | 'base_exists'
  | 'sheet_exists'
  | 'view_exists'
  // Plan-level self-collision (review 2026-06-11 F1): a mis-authored template
  // whose sheets/views/fields derive identical ids — invisible to DB-occupancy
  // probes, but install's per-table ON CONFLICT would 409 on the second write.
  | 'template_duplicate_id'

export type MultitableTemplateConflict = {
  severity: 'error'
  kind: MultitableTemplateConflictKind
  id: string
  name: string
  message: string
}

export type MultitableTemplateWouldCreate = {
  base: { id: string; name: string }
  sheets: Array<{ id: string; name: string; fieldCount: number; viewCount: number }>
  fields: Array<{ id: string; sheetId: string; name: string; type: string }>
  views: Array<{ id: string; sheetId: string; name: string; type: string }>
}

export type TemplateConflictDetectionOptions = {
  baseId: string
  baseName: string
}

export class MultitableTemplateNotFoundError extends Error {
  constructor(templateId: string) {
    super(`Template not found: ${templateId}`)
    this.name = 'MultitableTemplateNotFoundError'
  }
}

export class MultitableTemplateConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MultitableTemplateConflictError'
  }
}

const TEMPLATE_LIBRARY: MultitableTemplate[] = [
  {
    id: 'project-tracker',
    name: 'Project Tracker',
    description: 'Track owners, priorities, due dates, status, and execution notes.',
    category: 'Project management',
    icon: 'kanban',
    color: '#2563eb',
    sheets: [
      {
        id: 'tasks',
        name: 'Tasks',
        description: 'Project task pipeline',
        fields: [
          { id: 'task', name: 'Task', type: 'string', order: 0 },
          { id: 'status', name: 'Status', type: 'select', order: 1, options: ['Not started', 'In progress', 'Blocked', 'Done'] },
          { id: 'owner', name: 'Owner', type: 'string', order: 2 },
          { id: 'priority', name: 'Priority', type: 'select', order: 3, options: ['P0', 'P1', 'P2'] },
          { id: 'dueDate', name: 'Due Date', type: 'date', order: 4 },
          { id: 'notes', name: 'Notes', type: 'longText', order: 5 },
        ],
        views: [
          { id: 'grid', name: 'All Tasks', type: 'grid' },
          { id: 'kanban', name: 'By Status', type: 'kanban', groupByFieldId: 'status' },
          { id: 'calendar', name: 'Due Calendar', type: 'calendar', dateFieldId: 'dueDate', titleFieldId: 'task' },
        ],
      },
    ],
  },
  {
    id: 'sales-crm',
    name: 'Sales CRM',
    description: 'Manage accounts, contacts, stage, deal value, and next action.',
    category: 'Sales',
    icon: 'pipeline',
    color: '#16a34a',
    sheets: [
      {
        id: 'deals',
        name: 'Deals',
        description: 'Opportunity pipeline',
        fields: [
          { id: 'account', name: 'Account', type: 'string', order: 0 },
          { id: 'contact', name: 'Contact', type: 'string', order: 1 },
          { id: 'stage', name: 'Stage', type: 'select', order: 2, options: ['Lead', 'Qualified', 'Proposal', 'Negotiation', 'Won', 'Lost'] },
          { id: 'value', name: 'Deal Value', type: 'number', order: 3 },
          { id: 'closeDate', name: 'Close Date', type: 'date', order: 4 },
          { id: 'nextAction', name: 'Next Action', type: 'longText', order: 5 },
        ],
        views: [
          { id: 'grid', name: 'All Deals', type: 'grid' },
          { id: 'pipeline', name: 'Pipeline', type: 'kanban', groupByFieldId: 'stage' },
          { id: 'calendar', name: 'Close Calendar', type: 'calendar', dateFieldId: 'closeDate', titleFieldId: 'account' },
        ],
      },
    ],
  },
  {
    id: 'issue-tracker',
    name: 'Issue Tracker',
    description: 'Capture bugs, severity, assignee, due date, and reproduction notes.',
    category: 'Engineering',
    icon: 'bug',
    color: '#dc2626',
    sheets: [
      {
        id: 'issues',
        name: 'Issues',
        description: 'Bug and issue triage',
        fields: [
          { id: 'issue', name: 'Issue', type: 'string', order: 0 },
          { id: 'severity', name: 'Severity', type: 'select', order: 1, options: ['Critical', 'High', 'Medium', 'Low'] },
          { id: 'status', name: 'Status', type: 'select', order: 2, options: ['Open', 'Triaged', 'In progress', 'Resolved'] },
          { id: 'assignee', name: 'Assignee', type: 'string', order: 3 },
          { id: 'dueDate', name: 'Due Date', type: 'date', order: 4 },
          { id: 'reproSteps', name: 'Repro Steps', type: 'longText', order: 5 },
        ],
        views: [
          { id: 'grid', name: 'All Issues', type: 'grid' },
          { id: 'severity', name: 'By Severity', type: 'kanban', groupByFieldId: 'severity' },
          { id: 'timeline', name: 'Due Timeline', type: 'timeline', dateFieldId: 'dueDate', titleFieldId: 'issue' },
        ],
      },
    ],
  },
  {
    id: 'contract-management',
    name: 'Contract Management',
    description: 'Track counterparties, amounts, status, signing and expiry dates.',
    category: 'Contract',
    icon: 'contract',
    color: '#7c3aed',
    sheets: [
      {
        id: 'contracts',
        name: 'Contracts',
        description: 'Contract lifecycle tracking',
        fields: [
          { id: 'name', name: 'Contract Name', type: 'string', order: 0 },
          { id: 'party', name: 'Counterparty', type: 'string', order: 1 },
          { id: 'amount', name: 'Amount', type: 'number', order: 2 },
          { id: 'status', name: 'Status', type: 'select', order: 3, options: ['Draft', 'In review', 'Signed', 'Active', 'Expired', 'Terminated'] },
          { id: 'signedAt', name: 'Signed Date', type: 'date', order: 4 },
          { id: 'expiresAt', name: 'Expiry Date', type: 'date', order: 5 },
          { id: 'owner', name: 'Owner', type: 'string', order: 6 },
          { id: 'notes', name: 'Notes', type: 'longText', order: 7 },
        ],
        views: [
          { id: 'grid', name: 'All Contracts', type: 'grid' },
          { id: 'byStatus', name: 'By Status', type: 'kanban', groupByFieldId: 'status' },
          { id: 'expiry', name: 'Expiry Calendar', type: 'calendar', dateFieldId: 'expiresAt', titleFieldId: 'name' },
        ],
      },
    ],
  },
  {
    id: 'field-inspection',
    name: 'Field Inspection',
    description: 'Log site inspections, findings, severity, and remediation.',
    category: 'Inspection',
    icon: 'inspection',
    color: '#ea580c',
    sheets: [
      {
        id: 'inspections',
        name: 'Inspections',
        description: 'Site inspection and remediation tracking',
        fields: [
          { id: 'site', name: 'Site', type: 'string', order: 0 },
          { id: 'inspector', name: 'Inspector', type: 'string', order: 1 },
          { id: 'inspectedAt', name: 'Inspected Date', type: 'date', order: 2 },
          { id: 'finding', name: 'Finding', type: 'longText', order: 3 },
          { id: 'severity', name: 'Severity', type: 'select', order: 4, options: ['Critical', 'Major', 'Minor', 'Observation'] },
          { id: 'status', name: 'Status', type: 'select', order: 5, options: ['Open', 'In remediation', 'Verified', 'Closed'] },
          { id: 'dueDate', name: 'Remediation Due', type: 'date', order: 6 },
        ],
        views: [
          { id: 'grid', name: 'All Inspections', type: 'grid' },
          { id: 'bySeverity', name: 'By Severity', type: 'kanban', groupByFieldId: 'severity' },
          { id: 'due', name: 'Remediation Timeline', type: 'timeline', dateFieldId: 'dueDate', titleFieldId: 'site' },
        ],
      },
    ],
  },
  {
    id: 'recruitment',
    name: 'Recruitment Pipeline',
    description: 'Track candidates, roles, stage, recruiter, and next steps.',
    category: 'Recruitment',
    icon: 'recruit',
    color: '#0891b2',
    sheets: [
      {
        id: 'candidates',
        name: 'Candidates',
        description: 'Hiring pipeline tracking',
        fields: [
          { id: 'candidate', name: 'Candidate', type: 'string', order: 0 },
          { id: 'role', name: 'Role', type: 'string', order: 1 },
          { id: 'stage', name: 'Stage', type: 'select', order: 2, options: ['Applied', 'Screening', 'Interview', 'Offer', 'Hired', 'Rejected'] },
          { id: 'recruiter', name: 'Recruiter', type: 'string', order: 3 },
          { id: 'appliedAt', name: 'Applied Date', type: 'date', order: 4 },
          { id: 'nextStep', name: 'Next Step', type: 'longText', order: 5 },
          { id: 'rating', name: 'Rating', type: 'select', order: 6, options: ['Strong hire', 'Hire', 'Hold', 'No'] },
        ],
        views: [
          { id: 'grid', name: 'All Candidates', type: 'grid' },
          { id: 'pipeline', name: 'Pipeline', type: 'kanban', groupByFieldId: 'stage' },
          { id: 'applied', name: 'Applied Calendar', type: 'calendar', dateFieldId: 'appliedAt', titleFieldId: 'candidate' },
        ],
      },
    ],
  },
  {
    id: 'meeting-minutes',
    name: 'Meeting Minutes',
    description: 'Record meeting decisions and track action items to closure.',
    category: 'Operations',
    icon: 'notes',
    color: '#475569',
    sheets: [
      {
        id: 'meetings',
        name: 'Meetings',
        description: 'Meeting records and action items',
        fields: [
          { id: 'topic', name: 'Topic', type: 'string', order: 0 },
          { id: 'meetingDate', name: 'Meeting Date', type: 'date', order: 1 },
          { id: 'attendees', name: 'Attendees', type: 'longText', order: 2 },
          { id: 'decisions', name: 'Decisions', type: 'longText', order: 3 },
          { id: 'actionItem', name: 'Action Item', type: 'string', order: 4 },
          { id: 'assignee', name: 'Assignee', type: 'string', order: 5 },
          { id: 'status', name: 'Status', type: 'select', order: 6, options: ['Open', 'In progress', 'Done'] },
          { id: 'dueDate', name: 'Action Due', type: 'date', order: 7 },
        ],
        views: [
          { id: 'grid', name: 'All Meetings', type: 'grid' },
          { id: 'byStatus', name: 'Action Board', type: 'kanban', groupByFieldId: 'status' },
          { id: 'dueCal', name: 'Action Calendar', type: 'calendar', dateFieldId: 'dueDate', titleFieldId: 'actionItem' },
        ],
      },
    ],
  },
  {
    id: 'asset-inventory',
    name: 'Asset Inventory',
    description: 'Register equipment and assets with location, owner, and status.',
    category: 'Operations',
    icon: 'asset',
    color: '#0d9488',
    sheets: [
      {
        id: 'assets',
        name: 'Assets',
        description: 'Equipment and asset register',
        fields: [
          { id: 'asset', name: 'Asset', type: 'string', order: 0 },
          { id: 'category', name: 'Category', type: 'select', order: 1, options: ['IT', 'Office', 'Vehicle', 'Machinery', 'Other'] },
          { id: 'serialNumber', name: 'Serial Number', type: 'string', order: 2 },
          { id: 'location', name: 'Location', type: 'string', order: 3 },
          { id: 'owner', name: 'Owner', type: 'string', order: 4 },
          { id: 'status', name: 'Status', type: 'select', order: 5, options: ['In use', 'In storage', 'Under repair', 'Retired'] },
          { id: 'purchaseDate', name: 'Purchase Date', type: 'date', order: 6 },
          { id: 'notes', name: 'Notes', type: 'longText', order: 7 },
        ],
        views: [
          { id: 'grid', name: 'All Assets', type: 'grid' },
          { id: 'byStatus', name: 'By Status', type: 'kanban', groupByFieldId: 'status' },
          { id: 'purchase', name: 'Purchase Calendar', type: 'calendar', dateFieldId: 'purchaseDate', titleFieldId: 'asset' },
        ],
      },
    ],
  },
]

function normalizeTemplate(template: MultitableTemplate): MultitableTemplate {
  return {
    ...template,
    sheets: template.sheets.map((sheet) => ({
      ...sheet,
      fields: sheet.fields.map((field) => ({ ...field, property: { ...(field.property ?? {}) } })),
      views: sheet.views.map((view) => ({ ...view, config: { ...(view.config ?? {}) } })),
    })),
  }
}

function generatedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 24)}`.slice(0, 50)
}

function stableChildId(prefix: string, ...parts: string[]): string {
  const digest = createHash('sha1')
    .update(parts.join(':'))
    .digest('hex')
    .slice(0, 24)
  return `${prefix}_${digest}`.slice(0, 50)
}

function normalizeBaseRow(row: Record<string, unknown>): MultitableTemplateBase {
  return {
    id: String(row.id),
    name: String(row.name),
    icon: typeof row.icon === 'string' ? row.icon : null,
    color: typeof row.color === 'string' ? row.color : null,
    ownerId: typeof row.owner_id === 'string' ? row.owner_id : null,
    workspaceId: typeof row.workspace_id === 'string' ? row.workspace_id : null,
  }
}

function mapFieldIds(sheetId: string, templateId: string, sheet: MultitableTemplateSheet): Record<string, string> {
  const next: Record<string, string> = {}
  for (const field of sheet.fields) {
    next[field.id] = stableChildId('fld', templateId, sheetId, field.id)
  }
  return next
}

function buildViewConfig(view: MultitableTemplateView, fieldIds: Record<string, string>): Record<string, unknown> {
  const config = { ...(view.config ?? {}) }
  if (view.dateFieldId) config.dateFieldId = fieldIds[view.dateFieldId]
  if (view.titleFieldId) config.titleFieldId = fieldIds[view.titleFieldId]
  return config
}

function buildGroupInfo(view: MultitableTemplateView, fieldIds: Record<string, string>): Record<string, unknown> {
  if (!view.groupByFieldId) return {}
  return { fieldId: fieldIds[view.groupByFieldId] }
}

export function listMultitableTemplates(): MultitableTemplate[] {
  return TEMPLATE_LIBRARY.map(normalizeTemplate)
}

export function getMultitableTemplate(templateId: string): MultitableTemplate | null {
  const template = TEMPLATE_LIBRARY.find((item) => item.id === templateId)
  return template ? normalizeTemplate(template) : null
}

/**
 * S2 — id plan for a template install (design 20260611 §2.1).
 *
 * Derives base/sheet/field/view ids through EXACTLY the same path
 * installMultitableTemplate uses (stableChildId / mapFieldIds keyed off the
 * provided baseId), so a dry-run shows ids shaped like the ones a real install
 * would write. The base id itself comes from the caller's idGenerator, which
 * install draws FRESH per call — plan ids are therefore illustrative, not a
 * promise of the exact ids a later install will create.
 * (Derivation parity is locked by multitable-template-dryrun-routes.test.ts.)
 */
export function buildTemplateWouldCreate(
  template: MultitableTemplate,
  opts: TemplateConflictDetectionOptions,
): MultitableTemplateWouldCreate {
  const sheets: MultitableTemplateWouldCreate['sheets'] = []
  const fields: MultitableTemplateWouldCreate['fields'] = []
  const views: MultitableTemplateWouldCreate['views'] = []

  for (const templateSheet of template.sheets) {
    const sheetId = stableChildId('sheet', opts.baseId, template.id, templateSheet.id)
    sheets.push({
      id: sheetId,
      name: templateSheet.name,
      fieldCount: templateSheet.fields.length,
      viewCount: templateSheet.views.length,
    })

    const fieldIds = mapFieldIds(sheetId, template.id, templateSheet)
    for (const field of templateSheet.fields) {
      fields.push({ id: fieldIds[field.id], sheetId, name: field.name, type: field.type })
    }

    for (const templateView of templateSheet.views) {
      views.push({
        id: stableChildId('view', sheetId, template.id, templateSheet.id, templateView.id),
        sheetId,
        name: templateView.name,
        type: templateView.type,
      })
    }
  }

  return { base: { id: opts.baseId, name: opts.baseName }, sheets, fields, views }
}

/**
 * S2 — shared base/sheet/view id-occupancy detection (design 20260611 §2.1).
 *
 * PURE SELECT-only: never opens a transaction, never writes. Single source for
 * conflict semantics — installMultitableTemplate consumes this as its
 * pre-check and the dry-run route consumes it directly, so the two paths
 * cannot drift (wire-vs-fixture discipline).
 *
 * Occupancy probes deliberately do NOT filter on deleted_at: install collides
 * via INSERT ... ON CONFLICT (id), which a soft-deleted row still triggers, and
 * this function must answer exactly the question install asks.
 *
 * Conflicts are collected in install's write order (base, then per sheet: the
 * sheet, then its views), so conflicts[0].message is verbatim the first error
 * install would throw in the same scenario.
 *
 * Before the occupancy probes, the derived plan itself is checked for
 * duplicate ids (review 2026-06-11 F1): DB probes only answer occupancy, so a
 * mis-authored template whose sheets/views derive IDENTICAL ids would
 * otherwise dry-run clean yet 409 on install's per-table ON CONFLICT
 * (duplicate field ids would silently upsert-merge — fewer fields than
 * declared). Pure compute, zero-write invariant untouched.
 */
export async function detectTemplateConflicts(
  query: MultitableProvisioningQueryFn,
  template: MultitableTemplate,
  opts: TemplateConflictDetectionOptions,
): Promise<MultitableTemplateConflict[]> {
  const plan = buildTemplateWouldCreate(template, opts)
  const conflicts: MultitableTemplateConflict[] = []

  // Plan-level duplicate-id self-collision check — BEFORE any DB probe.
  // Per-kind sets: install's collision surface is per table (meta_sheets /
  // meta_fields / meta_views), and the check order mirrors install's per-sheet
  // write order (sheet → fields → views).
  const duplicateProbes: Array<{
    entity: 'sheet' | 'field' | 'view'
    items: Array<{ id: string; name: string }>
  }> = [
    { entity: 'sheet', items: plan.sheets },
    { entity: 'field', items: plan.fields },
    { entity: 'view', items: plan.views },
  ]
  for (const { entity, items } of duplicateProbes) {
    const seen = new Set<string>()
    for (const item of items) {
      if (seen.has(item.id)) {
        conflicts.push({
          severity: 'error',
          kind: 'template_duplicate_id',
          id: item.id,
          name: item.name,
          message: `Template derives duplicate ${entity} id: ${item.id}`,
        })
        continue
      }
      seen.add(item.id)
    }
  }

  // Primary keys are global. Only the proposed id and name appear in a conflict.
  const baseResult = await query('SELECT id FROM meta_bases WHERE id = $1', [opts.baseId])
  if (baseResult.rows.length > 0) {
    conflicts.push({
      severity: 'error',
      kind: 'base_exists',
      id: opts.baseId,
      name: opts.baseName,
      message: `Base already exists: ${opts.baseId}`,
    })
  }

  for (const sheet of plan.sheets) {
    const sheetResult = await query('SELECT id FROM meta_sheets WHERE id = $1', [sheet.id])
    if (sheetResult.rows.length > 0) {
      conflicts.push({
        severity: 'error',
        kind: 'sheet_exists',
        id: sheet.id,
        name: sheet.name,
        message: `Sheet already exists: ${sheet.id}`,
      })
    }

    for (const view of plan.views) {
      if (view.sheetId !== sheet.id) continue
      const viewResult = await query('SELECT id FROM meta_views WHERE id = $1', [view.id])
      if (viewResult.rows.length > 0) {
        conflicts.push({
          severity: 'error',
          kind: 'view_exists',
          id: view.id,
          name: view.name,
          message: `View already exists: ${view.id}`,
        })
      }
    }
  }

  return conflicts
}

export async function installMultitableTemplate(
  input: InstallMultitableTemplateInput,
): Promise<InstallMultitableTemplateResult> {
  const template = input.template
    ? normalizeTemplate(input.template)
    : getMultitableTemplate(input.templateId)
  const orgId = fenceOrgOf(input.access ?? {})
  if (!template || orgId === null) {
    throw new MultitableTemplateNotFoundError(input.templateId)
  }
  // Malformed descriptors fail before any occupancy probe or insert. A sheet without the key
  // is the historical template and is not inspected.
  template.sheets = template.sheets.map((sheet) => {
    if (sheet.batchWorkflow === undefined) return sheet
    const parsed = parseBatchWorkflowDescriptor(sheet.batchWorkflow)
    assertBatchWorkflowFitsSheet(parsed, sheet.fields)
    return { ...sheet, batchWorkflow: parsed }
  })

  const makeId = input.idGenerator ?? generatedId
  // In strict organization mode nobody names the base but the server, as when one is made on its own.
  const baseId = ((orgId === undefined && input.baseId?.trim()) || makeId('base')).slice(0, 50)
  const baseName = (input.baseName?.trim() || template.name).slice(0, 255)

  // S2: single-source conflict pre-check (SELECT-only). The write-time
  // rowCount checks below stay as a TOCTOU backstop for ids occupied between
  // this probe and the INSERTs; they throw the same messages this pre-check
  // derives, so external behavior is unchanged.
  const conflicts = await detectTemplateConflicts(input.query, template, { baseId, baseName })
  if (conflicts.length > 0) {
    throw new MultitableTemplateConflictError(conflicts[0].message)
  }

  const baseInsert = await input.query(
    orgId === undefined
      ? `INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING
     RETURNING id, name, icon, color, owner_id, workspace_id`
      : `INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id, created_by, org_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO NOTHING
         RETURNING id, name, icon, color, owner_id, workspace_id`,
    [baseId, baseName, template.icon, template.color, input.ownerId ?? null, input.workspaceId ?? null, input.createdBy ?? null,
      ...(orgId ? [orgId] : [])],
  )
  if ((baseInsert.rowCount ?? 0) === 0) {
    throw new MultitableTemplateConflictError(`Base already exists: ${baseId}`)
  }

  const base = normalizeBaseRow((baseInsert.rows as Record<string, unknown>[])[0] ?? {
    id: baseId,
    name: baseName,
    icon: template.icon,
    color: template.color,
    owner_id: input.ownerId ?? null,
    workspace_id: input.workspaceId ?? null,
  })

  const sheets: InstallMultitableTemplateResult['sheets'] = []
  const fields: MultitableProvisioningField[] = []
  const views: MultitableProvisioningView[] = []

  // S1 (adversarial review of #6091, 2026-09-26): this whole install runs inside one transaction
  // (univer-meta.ts install route), so Postgres's now() — the DB default createView would
  // otherwise rely on — is the SAME transaction-start instant for every view created here. A later
  // "save as template" query orders by `ORDER BY created_at, id`; with every view sharing one
  // timestamp, the tie-break becomes a sha1 view id (stableChildId) that has nothing to do with
  // template order. Stamping a strictly increasing created_at per view (in template order) makes
  // that later ORDER BY reproduce install order without touching any other createView caller.
  // N-4 (second adversarial review): the stamp is now() + <sequence> microseconds, computed BY THE
  // DATABASE (createView's createdAtOffsetMicros), not an app-side Date.now() — one clock for
  // template views and for every view users create later, so clock skew between the app and DB
  // servers cannot sort a later user view ahead of the template's own views.
  let installedViewSequence = 0

  const installSheet = async (templateSheet: MultitableTemplateSheet) => {
    const sheetId = stableChildId('sheet', baseId, template.id, templateSheet.id)
    const sheetResult = await createSheet({
      query: input.query,
      access: input.access,
      sheetId,
      baseId,
      name: templateSheet.name,
      description: templateSheet.description ?? null,
    })
    if (!sheetResult.created || !sheetResult.sheet) {
      throw new MultitableTemplateConflictError(`Sheet already exists: ${sheetId}`)
    }
    return sheetResult.sheet
  }

  // A link may name a later sheet of this installation.
  const created = new Map<string, MultitableProvisioningSheet>()
  if (orgId !== undefined) {
    for (const sheet of template.sheets) created.set(sheet.id, await installSheet(sheet))
  }
  for (const templateSheet of template.sheets) {
    const sheet = created.get(templateSheet.id) ?? await installSheet(templateSheet)
    const sheetId = sheet.id
    // S3 fix round 1 (R12): no `systemKind: null` key in the client-facing install response.
    const { systemKind: installedSheetKind, ...installedSheet } = sheet
    let responseSheet: InstallMultitableTemplateResult['sheets'][number] = installedSheetKind ? sheet : installedSheet

    const fieldIds = mapFieldIds(sheetId, template.id, templateSheet)
    const installedFields = await ensureFields({
      query: input.query,
      sheetId,
      fields: templateSheet.fields.map((field) => ({
        ...field,
        id: fieldIds[field.id],
      })),
    })
    fields.push(...installedFields)

    if (templateSheet.batchWorkflow) {
      const installedByLocalId = new Map<string, { id: string; type: string }>()
      for (const field of templateSheet.fields) {
        const plannedId = fieldIds[field.id]
        const actual = installedFields.find((row) => row.id === plannedId)
        if (!actual) throw new MultitableTemplateBatchWorkflowError()
        installedByLocalId.set(field.id, { id: actual.id, type: actual.type })
      }
      const proposal = remapBatchWorkflowDescriptor(templateSheet.batchWorkflow, installedByLocalId)
      await insertBatchConfigProposal(input.query, {
        sheetId,
        proposal,
        templateId: template.id,
        definitionId: proposal.definitionId,
      })
      responseSheet = { ...responseSheet, batchWorkflowPending: true }
    }

    for (const templateView of templateSheet.views) {
      const viewId = stableChildId('view', sheetId, template.id, templateSheet.id, templateView.id)
      const hiddenFieldIds = (templateView.hiddenFieldIds ?? [])
        .map((fieldId) => fieldIds[fieldId])
        .filter((fieldId): fieldId is string => typeof fieldId === 'string' && fieldId.length > 0)
      const createdAtOffsetMicros = installedViewSequence
      installedViewSequence += 1
      const viewResult = await createView({
        query: input.query,
        viewId,
        sheetId,
        name: templateView.name,
        type: templateView.type,
        groupInfo: buildGroupInfo(templateView, fieldIds),
        hiddenFieldIds,
        config: buildViewConfig(templateView, fieldIds),
        createdAtOffsetMicros,
      })
      if (!viewResult.created || !viewResult.view) {
        throw new MultitableTemplateConflictError(`View already exists: ${viewId}`)
      }
      views.push(viewResult.view)
    }
    sheets.push(responseSheet)
  }

  return {
    template,
    base,
    sheets,
    fields,
    views,
  }
}
