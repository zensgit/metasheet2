/** Static W3-2A display mapping. No IO, currency defaults, or business amount rules. */
import { buildCommonApprovalTemplatePresetPayload } from './commonTemplatePresets'
import type { ApprovalAssigneeSource, ApprovalNodeConfig, FormField } from '../types/approval'
import type { EN } from '../views/approval/templateCenterLabels'

type PreviewPresetId = 'purchase' | 'reimbursement'
type CatalogPreviewCopy = Pick<typeof EN,
  Extract<keyof typeof EN, `catalogPreview${string}`> | 'catalogFormPurchaseRequest' | 'catalogFormExpense'>
type SampleLine = Record<string, string | number> & { amount: number }

function roleLabel(source: ApprovalAssigneeSource | undefined, copy: CatalogPreviewCopy): string {
  if (source?.kind === 'form_field_user' && source.fieldId === 'budget_owner') return copy.catalogPreviewRoleBudgetOwner
  if (source?.kind === 'direct_manager') return copy.catalogPreviewRoleDirectManager
  if (source?.kind === 'dept_head') return copy.catalogPreviewRoleDepartmentHead
  if (source?.kind === 'manager_at_level' && source.level === 2) return copy.catalogPreviewRoleSecondManager
  return copy.catalogPreviewRolePending
}

function fieldLabel(id: string, preset: PreviewPresetId, detail: boolean, copy: CatalogPreviewCopy): string {
  if (id === 'amount') {
    if (detail) return preset === 'purchase' ? copy.catalogPreviewFieldSubtotal : copy.catalogPreviewFieldLineAmount
    return preset === 'purchase' ? copy.catalogPreviewFieldBudgetAmount : copy.catalogPreviewFieldExpenseAmount
  }
  if (id === 'reason') {
    return preset === 'purchase' ? copy.catalogPreviewFieldPurchaseDescription : copy.catalogPreviewFieldExpenseDescription
  }
  const labels: Record<string, string> = {
    purchase_type: copy.catalogPreviewFieldPurchaseType,
    supplier: copy.catalogPreviewFieldSupplier,
    budget_owner: copy.catalogPreviewFieldBudgetOwner,
    purchase_items: copy.catalogPreviewFieldLines,
    name: copy.catalogPreviewFieldItem,
    spec: copy.catalogPreviewFieldSpec,
    quantity: copy.catalogPreviewFieldQuantity,
    unit_price: copy.catalogPreviewFieldUnitPrice,
    note: copy.catalogPreviewFieldNote,
    expense_type: copy.catalogPreviewFieldExpenseType,
    expense_date: copy.catalogPreviewFieldOccurredOn,
    expense_items: copy.catalogPreviewFieldDetail,
    item: copy.catalogPreviewFieldExpenseItem,
    category: copy.catalogPreviewFieldCategory,
  }
  return labels[id] ?? copy.catalogPreviewFieldPending
}

function presentForm(presetId: PreviewPresetId, lines: SampleLine[], copy: CatalogPreviewCopy) {
  // A deterministic key avoids the draft creator's random/time suffix; nothing is persisted.
  const preset = buildCommonApprovalTemplatePresetPayload(presetId, { keySuffix: 'static-preview' })
  const fieldView = (field: FormField, detail = false) => ({
    key: field.id,
    label: fieldLabel(field.id, presetId, detail, copy),
  })
  const detail = preset.formSchema.fields.find((field) => field.type === 'detail')!
  const columns = (detail.columns ?? []).map((column) => fieldView(column, true))
  return {
    builtinKey: presetId === 'purchase' ? 'purchase.request' : 'reimbursement.expense',
    title: presetId === 'purchase' ? copy.catalogFormPurchaseRequest : copy.catalogFormExpense,
    effect: presetId === 'purchase' ? copy.catalogPreviewEffectPurchase : copy.catalogPreviewEffectExpense,
    fields: preset.formSchema.fields.map((field) => fieldView(field)),
    detail: { ...fieldView(detail), columns },
    roles: preset.approvalGraph.nodes.filter((node) => node.type === 'approval').map((node, index) => ({
      key: node.key,
      order: index + 1,
      label: roleLabel((node.config as ApprovalNodeConfig).assigneeSources?.[0], copy),
      bindingLabel: copy.catalogPreviewRolePending,
    })),
    lines: lines.map((line, index) => ({
      key: `sample-${index + 1}`,
      cells: columns.map((column) => ({ key: column.key, value: String(line[column.key] ?? '—') })),
    })),
    // Only these small synthetic integers are summed. This is not an approval amount calculator.
    total: String(lines.reduce((sum, line) => sum + line.amount, 0)),
  }
}

export function presentDefaultCatalogFormPreview(copy: CatalogPreviewCopy) {
  const purchaseLines = [
    { name: copy.catalogPreviewSampleItemA, quantity: 2, unit_price: 120 },
    { name: copy.catalogPreviewSampleItemB, quantity: 3, unit_price: 80 },
  ].map((line) => ({ ...line, amount: line.quantity * line.unit_price }))
  const expenseLines = [
    { item: copy.catalogPreviewSampleExpenseA, category: copy.catalogPreviewSampleCategory, amount: 120 },
    { item: copy.catalogPreviewSampleExpenseB, category: copy.catalogPreviewSampleCategory, amount: 80 },
  ]
  return {
    unitLabel: copy.catalogPreviewUnitPending,
    forms: [presentForm('purchase', purchaseLines, copy), presentForm('reimbursement', expenseLines, copy)],
  }
}
