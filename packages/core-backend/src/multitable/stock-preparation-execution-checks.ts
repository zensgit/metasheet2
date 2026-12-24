import { createHash, randomUUID } from 'node:crypto'
import type { QueryFn } from './record-write-service'
import { HandoffRefusal } from './stock-preparation-row-handoff'

export type CheckBinding = {
  tenantId: string
  projectNo: string
  sheetId: string
  registrationId: string
  snapshotBatchId: string
  snapshotVersion: number
  recordId: string
  recordVersion: number
  demandId: string
  componentSpec: string
  totalQuantity: number
  designUnit: string
}
export type CheckRole = 'procurement' | 'warehouse'
export type CheckOwners = Record<CheckRole, string[]>
type Command = { expectedRevision: number; role: CheckRole; action: 'confirm' | 'withdraw'; quantity?: number }
type CheckState = {
  revision: number
  status: 'pending' | 'matched' | 'conflict'
  roles: { role: CheckRole; quantity: number | null; canConfirm: boolean; canWithdraw: boolean }[]
  determinationId: string | null
  unexecutedQuantity: number | null
  matchedActors: Record<CheckRole, string> | null
}

const roles: CheckRole[] = ['procurement', 'warehouse']
const text = (v: string) => typeof v === 'string' && !!v && v.trim() === v && !v.includes('\0')
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
const validQuantity = (v: unknown, total: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= total

function conflict(): never {
  throw new HandoffRefusal(409, 'STOCK_PREP_EXECUTION_CHECK_CONFLICT', '核实依据或进度已变化，请刷新后重试')
}

function denied(): never {
  throw new HandoffRefusal(403, 'FORBIDDEN', '没有办理此岗位核实的权限')
}

function context(b: CheckBinding, owners: CheckOwners, actorId: string) {
  if (!text(actorId)) denied()
  if (![b.tenantId, b.projectNo, b.sheetId, b.registrationId, b.snapshotBatchId, b.recordId,
    b.demandId, b.componentSpec, b.designUnit].every(text)
    || ![b.snapshotVersion, b.recordVersion, b.totalQuantity].every(positive)
    || !roles.every(role => Array.isArray(owners?.[role]) && owners[role].every(text))) conflict()

  const assignments = roles.map(role => [...new Set(owners[role])].sort())
  const digest = createHash('sha256').update(JSON.stringify(assignments)).digest('hex')
  const scope = [b.tenantId, b.projectNo, b.sheetId, b.registrationId, b.snapshotBatchId,
    b.snapshotVersion, b.recordId, b.recordVersion]
  return { scope, params: [...scope, b.demandId, b.componentSpec, b.totalQuantity, b.designUnit, digest] }
}

type Receipt = { id: string; actorId: string; quantity: number; revision: number }
type Ledger = { revision: number; active: Partial<Record<CheckRole, Receipt>> }
type LatestEvent = {
  id: string
  revision: number
  role: CheckRole
  actor_id: string
  action: Command['action']
  quantity: number | null
  invalid_through: number
}

async function load(q: QueryFn, ctx: ReturnType<typeof context>, owners: CheckOwners, total: number): Promise<Ledger> {
  // Select the last event per role INCLUDING withdrawals. A different material or
  // assignment ends the whole earlier run, even if a later event changes it back.
  // The revision still spans the full ledger so old forms cannot win a fresh CAS.
  const { rows } = await q(
    `SELECT DISTINCT ON (role) id, role, actor_id, action,
            c.revision::double precision AS revision, quantity::double precision AS quantity,
            max(CASE WHEN demand_id <> $9 OR component_spec <> $10 OR total_quantity <> $11
                      OR design_unit <> $12 OR owners_digest <> $13
                     THEN c.revision ELSE 0 END) OVER ()::double precision AS invalid_through
       FROM public.stock_prep_execution_checks c
      WHERE tenant_id = $1 AND project_no = $2 AND sheet_id = $3 AND registration_id = $4
        AND snapshot_batch_id = $5 AND snapshot_version = $6 AND record_id = $7 AND record_version = $8
      ORDER BY role, c.revision DESC`,
    ctx.params,
  )
  const ledger: Ledger = { revision: 0, active: {} }
  for (const row of rows as LatestEvent[]) {
    ledger.revision = Math.max(ledger.revision, row.revision)
    if (row.revision <= row.invalid_through || row.action === 'withdraw') continue
    if (row.action !== 'confirm' || !validQuantity(row.quantity, total) || !owners[row.role].includes(row.actor_id)) conflict()
    ledger.active[row.role] = { id: row.id, actorId: row.actor_id, quantity: row.quantity, revision: row.revision }
  }
  return ledger
}

function project({ revision, active }: Ledger, owners: CheckOwners, actorId: string): CheckState {
  const { procurement, warehouse } = active
  const both = procurement && warehouse
  const matched = both && procurement.actorId !== warehouse.actorId && procurement.quantity === warehouse.quantity
  const state: CheckState = {
    revision,
    status: matched ? 'matched' : both ? 'conflict' : 'pending',
    roles: roles.map(role => {
      const current = active[role]
      const other = role === 'procurement' ? warehouse : procurement
      const authorized = owners[role].includes(actorId)
      return {
        role,
        quantity: current?.quantity ?? null,
        canConfirm: authorized && !current && other?.actorId !== actorId,
        canWithdraw: authorized && current?.actorId === actorId,
      }
    }),
    determinationId: matched ? (procurement.revision > warehouse.revision ? procurement.id : warehouse.id) : null,
    unexecutedQuantity: matched ? procurement.quantity : null,
    matchedActors: matched ? { procurement: procurement.actorId, warehouse: warehouse.actorId } : null,
  }
  // Server-only revalidation input. Keep identities out of JSON and object spreads.
  Object.defineProperty(state, 'matchedActors', { enumerable: false })
  return state
}

export async function readExecutionChecks(
  q: QueryFn, binding: CheckBinding, owners: CheckOwners, actorId: string,
): Promise<CheckState> {
  const ctx = context(binding, owners, actorId)
  return project(await load(q, ctx, owners, binding.totalQuantity), owners, actorId)
}

// The caller owns the transaction, the live row/batch binding and the current
// assignment check. Serialize even the first confirmation when no row exists.
export async function changeExecutionCheck(
  q: QueryFn, binding: CheckBinding, owners: CheckOwners, actorId: string, command: Command,
): Promise<CheckState> {
  const ctx = context(binding, owners, actorId)
  if (!command || !roles.includes(command.role) || !Number.isSafeInteger(command.expectedRevision)
    || command.expectedRevision < 0 || (command.action !== 'confirm' && command.action !== 'withdraw')
    || (command.action === 'confirm' ? !validQuantity(command.quantity, binding.totalQuantity) : command.quantity !== undefined)) {
    throw new HandoffRefusal(400, 'INVALID_EXECUTION_CHECK', '请检查岗位、核实操作、版本和未执行数量')
  }
  const { role, action, expectedRevision, quantity } = command
  if (!owners[role].includes(actorId)) denied()
  await q('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['stock-prep-execution', ...ctx.scope])])
  const ledger = await load(q, ctx, owners, binding.totalQuantity)
  const revision = ledger.revision + 1
  if (ledger.revision !== expectedRevision || !positive(revision)) conflict()
  const current = ledger.active[role]
  const other = ledger.active[role === 'procurement' ? 'warehouse' : 'procurement']
  if (action === 'confirm') {
    if (other?.actorId === actorId) denied()
    if (current) throw new HandoffRefusal(409, 'STOCK_PREP_EXECUTION_CHECK_EXISTS', '该岗位已核实，请由本人撤回后再修改')
  } else {
    if (!current) conflict()
    if (current.actorId !== actorId) denied()
  }

  const id = randomUUID()
  const result = await q(
    `INSERT INTO public.stock_prep_execution_checks (
       tenant_id, project_no, sheet_id, registration_id, snapshot_batch_id, snapshot_version, record_id, record_version,
       demand_id, component_spec, total_quantity, design_unit, owners_digest, id, revision, role, actor_id, action, quantity
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     ON CONFLICT ON CONSTRAINT stock_prep_execution_check_revision DO NOTHING RETURNING id`,
    [...ctx.params, id, revision, role, actorId, action, quantity ?? null],
  )
  if (result.rows.length !== 1 || (result.rows[0] as { id: string }).id !== id) conflict()
  ledger.revision = revision
  if (action === 'confirm') ledger.active[role] = { id, actorId, revision, quantity: quantity! }
  else delete ledger.active[role]
  return project(ledger, owners, actorId)
}
