import { z } from 'zod'
import { isCleanDisplayName } from './display-name-hygiene'

const label = z.string().trim().min(1).max(100).refine(isCleanDisplayName)
const unique = (items: string[]) => new Set(items).size === items.length
const field = z.discriminatedUnion('type', [
  z.object({ name: label, type: z.enum(['string', 'longText', 'number', 'boolean', 'date']) }).strict(),
  z.object({ name: label, type: z.literal('select'), options: z.array(label).min(1).max(30).refine(unique) }).strict(),
])
const structure = z.object({
  name: label, fields: z.array(field).min(1).max(30), kanbanField: label.optional(),
}).strict()
function validateStructure(input: z.infer<typeof structure>, ctx: z.RefinementCtx) {
  if (!unique(input.fields.map(item => item.name))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Field names must be unique' })
  }
  if (input.kanbanField && !input.fields.some(item => item.type === 'select' && item.name === input.kanbanField)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Kanban requires a select field in the draft' })
  }
}
export const tableStructureSchema = structure.superRefine(validateStructure)
export const emptyTableSchema = structure.extend({
  kind: z.literal('emptyTable'), baseId: z.string().trim().min(1).max(50).refine(isCleanDisplayName),
}).superRefine(validateStructure)

export function parseSuggestedTable(text: string | undefined) {
  if (!text || text.length > 20000) return null
  try {
    const parsed = tableStructureSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch { return null }
}
