import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ElearningAdminAccessError, type ElearningAdminAccessQueryable } from './elearning-admin-access'
import { compileGradeFormula } from './elearning-grade-formula'

export type GradeColumns = Array<{
  id: string
  name: string
  type: 'text' | 'number' | 'formula'
  expression?: string
}>
export type GradeCells = Record<string, number | string>
type Definition = { course_version_id: string; revision: number; columns: GradeColumns }
type NumericGrades = {
  attemptId: string
  attemptNo: number
  autoScore: number
  manualScore: number | null
  earnedScore: number | null
  paperMaxScore: number | null
}

const numeric = ['attemptNo', 'autoScore', 'manualScore', 'earnedScore', 'paperMaxScore'] as const
const reserved = new Set([
  '学员', '总分', '结果', '满分', '客观分', '人工分', '次数', '试卷', '交卷时间',
  'learner', 'score', 'result', 'max', 'auto', 'manual', 'attempt', 'exam', 'submitted',
  ...numeric.map(key => key.toLowerCase()),
])
const id = z.string().uuid().toLowerCase()
const revision = z.number().int().min(0).max(2147483646)
const name = z.string().trim().min(1).max(40).refine(value => !/[{}]/.test(value)
  && !Array.from(value).some(c => c.charCodeAt(0) < 32))
const cell = z.union([z.number().finite().safe(), z.string().max(500).refine(s => !s.includes('\0')), z.null()])
const add = { revision, op: z.literal('addColumn'), name }
const changeSchema = z.union([
  z.object({ ...add, type: z.enum(['text', 'number']) }).strict(),
  z.object({ ...add, type: z.literal('formula'), expression: z.string().trim().min(1).max(300) }).strict(),
  z.object({ revision, op: z.literal('removeColumn'), columnId: id }).strict(),
  z.object({ revision, op: z.literal('setCell'), columnId: id, attemptId: id, value: cell }).strict(),
])
type Change = z.infer<typeof changeSchema>

export class GradeTableError extends Error {
  constructor(readonly code: 'invalid_input' | 'invalid_column' | 'invalid_member' | 'revision_conflict') {
    super(code)
  }
}

export function parseGradeChange(body: unknown): Change {
  const parsed = changeSchema.safeParse(body)
  if (!parsed.success) throw new GradeTableError('invalid_input')
  return parsed.data
}

export async function lockGradeTable(
  tx: ElearningAdminAccessQueryable, orgId: string, actorId: string, tableId: string, editing: boolean,
): Promise<Definition> {
  const { rows } = await tx.query(
    `SELECT course_version_id, revision, columns FROM elearning_private_grade_tables
      WHERE org_id = $1 AND owner_id = $2 AND id = $3 FOR ${editing ? 'UPDATE' : 'SHARE'}`,
    [orgId, actorId, tableId],
  )
  if (!rows.length) throw new ElearningAdminAccessError('not_found')
  return rows[0] as Definition
}

// Reads and writes share the owner lock and the exact same currently visible attempts.
// Never accept source grades, row positions or calculated results from the browser.
export async function openGradeTable<T extends NumericGrades>(
  tx: ElearningAdminAccessQueryable,
  key: { actorId: string; orgId: string; tableId: string; ownerId?: string },
  definition: Definition,
  visible: T[],
  change?: Change,
) {
  const { actorId, orgId, tableId } = key
  let { columns, revision } = definition
  const scope = [orgId, tableId]
  if (change && change.revision !== revision) throw new GradeTableError('revision_conflict')
  if (change?.op === 'addColumn') {
    const lower = change.name.toLowerCase()
    if (columns.length >= 20 || reserved.has(lower) || columns.some(c => c.name.toLowerCase() === lower)) {
      throw new GradeTableError('invalid_column')
    }
    columns = [...columns, {
      id: randomUUID(), type: change.type, name: change.name,
      ...(change.type === 'formula' ? { expression: change.expression } : {}),
    }]
  } else if (change?.op === 'removeColumn') {
    columns = columns.filter(c => c.id !== change.columnId)
    if (columns.length === definition.columns.length) throw new GradeTableError('invalid_column')
  }
  const allowed = new Set<string>([...numeric, ...columns.filter(c => c.type === 'number').map(c => c.id)])
  const formulas = columns.filter(c => c.type === 'formula').map(c => {
    const parsed = compileGradeFormula(c.expression!, allowed)
    if (!parsed) throw new GradeTableError('invalid_column')
    return { id: c.id, calculate: parsed.calculate }
  })
  if (change) {
    if (change.op === 'setCell') {
      const { attemptId, columnId, value } = change
      if (!visible.some(a => a.attemptId === attemptId)) throw new ElearningAdminAccessError('not_found')
      const field = columns.find(c => c.id === columnId)
      if (!field || field.type === 'formula' || (value !== null && typeof value !== (field.type === 'text' ? 'string' : 'number'))) {
        throw new GradeTableError('invalid_input')
      }
      await tx.query(
        `INSERT INTO elearning_private_grade_rows (org_id, table_id, attempt_id, cells)
         VALUES ($1, $2, $3, jsonb_strip_nulls($4::jsonb))
         ON CONFLICT (table_id, attempt_id) DO UPDATE
         SET cells = jsonb_strip_nulls(elearning_private_grade_rows.cells || $4::jsonb)`,
        [...scope, attemptId, JSON.stringify({ [columnId]: value })],
      )
    } else if (change.op === 'removeColumn') {
      await tx.query(
        `UPDATE elearning_private_grade_rows SET cells = cells - $3::text
          WHERE org_id = $1 AND table_id = $2 AND cells ? $3`, [...scope, change.columnId],
      )
    }
    const updated = await tx.query(
      `UPDATE elearning_private_grade_tables SET columns = $4::jsonb, revision = revision + 1
        WHERE org_id = $1 AND id = $2 AND owner_id = $3 AND revision = $5`,
      [...scope, key.ownerId ?? actorId, JSON.stringify(columns), revision],
    )
    if (updated.rowCount !== 1) throw new GradeTableError('revision_conflict')
    revision++
    const audit = await tx.query(
      `INSERT INTO audit_logs (event_type, event_category, resource_type, resource_id, action, action_details, user_name, org_id, org_attribution)
       VALUES ('elearning.gradebook.edit_table', 'elearning', 'private_grade_table', $1, 'update', $2::jsonb, $3, $4, 'org')`,
      [tableId, JSON.stringify({ orgId, operation: change.op, revision }), actorId, orgId],
    )
    if (audit.rowCount !== 1) throw new Error('audit_failed')
  }
  const { rows } = await tx.query(
    `SELECT attempt_id, cells FROM elearning_private_grade_rows
      WHERE org_id = $1 AND table_id = $2 AND attempt_id = ANY($3::uuid[])`,
    [...scope, visible.map(a => a.attemptId)],
  )
  const stored = new Map(rows.map(row => [row.attempt_id, row.cells as GradeCells]))
  const items = visible.map(row => {
    const data = stored.get(row.attemptId)
    const values: Record<string, number | null> = {}
    for (const k of numeric) values[k] = row[k]
    const cells: Record<string, string | number | null> = {}
    for (const c of columns) {
      const value = data?.[c.id] ?? null
      cells[c.id] = value
      if (c.type === 'number' && typeof value === 'number') values[c.id] = value
    }
    for (const formula of formulas) cells[formula.id] = formula.calculate(values)
    return { ...row, cells }
  })
  return { courseVersionId: definition.course_version_id, revision, columns, items }
}
