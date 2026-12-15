import { z } from 'zod'

export const projectNoSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/)

export const sheetIdSchema = z.string().min(1).max(512).refine(
  (value) => value.trim().length > 0
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !/[\u0000-\u001F\u007F]/.test(value),
)

export const queueStatusSchema = z.enum(['pending', 'confirmed', 'superseded'])
export const queueLimitSchema = z.number().int().min(1).max(200)
export const handoffStepKeySchema = z.enum([
  'prep_entry',
  'process',
  'planning',
  'technical',
  'production',
  'final_review',
])

const countSchema = z.number().int().nonnegative()
const controlCharacters = /[\u0000-\u001F\u007F]/
const textSchema = z.string().min(1).max(512).refine((value) => !controlCharacters.test(value))
const actionSchema = z.string().max(512).refine((value) => !controlCharacters.test(value))

function envelope<T extends z.ZodTypeAny>(data: T) {
  return z.object({ ok: z.literal(true), data })
}

const readinessDataSchema = z.object({
  ready: z.boolean(),
  present: z.boolean(),
  mode: textSchema,
  evidence: z.object({ missingFieldCount: countSchema }),
}).superRefine((data, context) => {
  if (data.ready && (!data.present || data.evidence.missingFieldCount !== 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'ready ledger is inconsistent' })
  }
  if (!data.ready && data.evidence.missingFieldCount === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'missing ledger count is inconsistent' })
  }
})

export const readinessResponseSchema = envelope(readinessDataSchema)

const queueRowSchema = z.object({
  decisionId: textSchema,
  conflictType: textSchema,
  status: queueStatusSchema,
  resolutionAction: actionSchema.nullable(),
})

const queueDataSchema = z.object({
  ok: z.literal(true),
  rowCount: countSchema,
  byStatus: z.record(countSchema),
  parkedCount: countSchema,
  rows: z.array(queueRowSchema),
}).superRefine((data, context) => {
  const statuses = Object.keys(data.byStatus)
  if (statuses.some((status) => !queueStatusSchema.safeParse(status).success)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'unknown queue status' })
    return
  }

  const counts = {
    pending: data.byStatus.pending ?? 0,
    confirmed: data.byStatus.confirmed ?? 0,
    superseded: data.byStatus.superseded ?? 0,
  }
  const total = counts.pending + counts.confirmed + counts.superseded
  if (data.rowCount !== data.rows.length || data.rowCount !== total) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'queue counts are not conserved' })
  }
  if (data.parkedCount > counts.confirmed) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'parked count exceeds confirmed count' })
  }

  for (const status of queueStatusSchema.options) {
    const rowCount = data.rows.filter((row) => row.status === status).length
    if (counts[status] !== rowCount) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'queue rows disagree with status counts' })
    }
  }
})

export const queueResponseSchema = envelope(queueDataSchema)

const projectHandoffDataSchema = z.object({
  configured: z.boolean(),
  stepCount: countSchema,
  stepIndex: countSchema.nullable(),
  currentStepKey: handoffStepKeySchema.nullable(),
  terminal: z.boolean(),
  completed: z.boolean(),
  isCurrentHandler: z.boolean(),
}).superRefine((data, context) => {
  if (!data.configured) {
    if (data.stepIndex !== null || data.currentStepKey !== null || data.completed || data.terminal) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'unconfigured handoff is active' })
    }
    return
  }
  if (data.stepIndex === null) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'configured handoff has no step index' })
    return
  }
  if (data.completed) {
    if (data.currentStepKey !== null || data.stepIndex < data.stepCount || data.terminal || data.isCurrentHandler) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'completed handoff is inconsistent' })
    }
    return
  }
  if (data.currentStepKey === null || data.stepIndex >= data.stepCount) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'active handoff has no current step' })
  }
})

export const projectHandoffResponseSchema = envelope(projectHandoffDataSchema)

const handoffBatchListDataSchema = z.object({
  available: z.boolean(),
  batches: z.array(z.object({
    id: textSchema,
    stepKey: handoffStepKeySchema,
    status: z.enum(['open', 'completed']),
  })),
})

export const handoffBatchListResponseSchema = envelope(handoffBatchListDataSchema)

export type QueueStatus = z.infer<typeof queueStatusSchema>
export type HandoffStepKey = z.infer<typeof handoffStepKeySchema>
export type LedgerReadiness = z.infer<typeof readinessResponseSchema>['data']
export type ConfirmationQueue = z.infer<typeof queueResponseSchema>['data']
export type ProjectHandoff = z.infer<typeof projectHandoffResponseSchema>['data']
export type HandoffBatchList = z.infer<typeof handoffBatchListResponseSchema>['data']

export const snapshotHandleSchema = z.string().min(1).max(512).refine(
  (value) => value.trim() === value
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('?')
    && !value.includes('#')
    && !/[\u0000-\u001F\u007F]/.test(value),
)

const changeCountSchema = z.number().int().nonnegative()
export const snapshotChangeCountsSchema = z.object({
  added: changeCountSchema,
  removed: changeCountSchema,
  quantityChanged: changeCountSchema,
  unitChanged: changeCountSchema,
  versionChanged: changeCountSchema,
  pathChanged: changeCountSchema,
  missingChildBom: changeCountSchema,
  fingerprintChanged: changeCountSchema,
  componentCodeChanged: changeCountSchema,
  materialChanged: changeCountSchema,
}).strict()

const nullableText = textSchema.nullable()
const snapshotBatchSummarySchema = z.object({
  snapshotBatchId: nullableText,
  snapshotVersion: changeCountSchema,
  snapshotStatus: nullableText,
  syncRunId: nullableText,
  lineCount: changeCountSchema,
  createdAtPresent: z.boolean(),
  incomplete: z.boolean(),
}).superRefine((batch, context) => {
  if ((batch.lineCount === 0 || batch.syncRunId === null) && !batch.incomplete) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'incomplete batch presented as complete' })
  }
})

export const snapshotListResponseSchema = envelope(z.object({
  projectId: textSchema,
  batchCount: changeCountSchema,
  batches: z.array(snapshotBatchSummarySchema),
}).superRefine((data, context) => {
  if (data.batchCount !== data.batches.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'batch count does not match rows' })
  }
}))

export const snapshotDiffResponseSchema = envelope(z.object({
  snapshotBatchId: textSchema,
  baseSnapshotBatchId: textSchema.nullable(),
  changeCounts: snapshotChangeCountsSchema,
  blockingExceptionCount: changeCountSchema,
}))

export type SnapshotList = z.infer<typeof snapshotListResponseSchema>['data']
export type SnapshotDiff = z.infer<typeof snapshotDiffResponseSchema>['data']
