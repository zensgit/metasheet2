<template>
  <section class="catalog-preview" data-testid="catalog-preview">
    <h2 class="catalog-preview__title">{{ t.catalogPreviewTitle }}</h2>
    <p class="catalog-preview__note">{{ t.catalogPreviewSystemNote }}</p>
    <button type="button" data-testid="catalog-preview-open" @click="open">
      {{ t.catalogPreviewOpen }}
    </button>
    <p v-if="phase === 'loading'" data-testid="catalog-preview-loading">{{ t.catalogPreviewLoading }}</p>
    <p v-else-if="phase === 'failed' || (phase === 'ready' && !view)" data-testid="catalog-preview-read-failed">
      {{ t.catalogPreviewReadFailed }}
    </p>
    <div v-else-if="view" data-testid="catalog-preview-ready">
      <p v-if="view.unit.status === 'pending_configuration'" data-testid="catalog-preview-unit-pending">
        {{ view.unit.label }}
      </p>
      <p v-else data-testid="catalog-preview-unit-configured">
        {{ view.unit.label }} <span data-testid="catalog-preview-unit-code">{{ unitCode }}</span>
      </p>
      <article
        v-for="form in view.forms"
        :key="form.builtinKey"
        :data-testid="`catalog-preview-form-${form.builtinKey}`"
      >
        <h3>{{ form.title }}</h3>
        <p data-testid="catalog-preview-effect">{{ form.effect }}</p>
        <ul>
          <li v-for="field in form.fields" :key="field.key">
            {{ field.label }}
            <template v-if="field.columns.length > 0">
              ({{ field.columns.map((column) => column.label).join(', ') }})
            </template>
          </li>
        </ul>
        <p>{{ t.catalogPreviewChain }}</p>
        <ol>
          <li v-for="role in form.roles" :key="role.key" data-testid="catalog-preview-role">
            {{ role.label }} - {{ role.bindingLabel }}
          </li>
        </ol>
        <p v-for="line in form.lines" :key="line.key" class="catalog-preview__line" data-testid="catalog-preview-line">
          <span v-for="cell in line.cells" :key="cell.key" class="catalog-preview__cell" :data-cell="cell.key">{{ sampleCellLabel(cell.key) }} {{ cell.value }}</span>
        </p>
        <p class="catalog-preview__total" data-testid="catalog-preview-total">{{ t.catalogPreviewFieldTotal }} {{ form.total }}</p>
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import { onAuthPrincipalChange, readAuthSessionSignature } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import { ZH, EN } from './templateCenterLabels'
import {
  loadDefaultCatalogAmountExamples,
  presentDefaultCatalogFormPreview,
  type CatalogPreviewCopy,
} from '../../approvals/defaultCatalogFormPreview'

const props = defineProps<{
  loadExamples?: () => Promise<unknown>
}>()

const { isZh } = useLocale()
const t = computed(() => (isZh.value ? ZH : EN))
const phase = ref<'closed' | 'loading' | 'ready' | 'failed'>('closed')
const payload = ref<unknown>(null)

const copy = computed<CatalogPreviewCopy>(() => ({
  formTitle(key) {
    if (key === 'purchase.request') return t.value.catalogFormPurchaseRequest
    if (key === 'reimbursement.expense') return t.value.catalogFormExpense
    return null
  },
  effect(key) {
    if (key === 'internal_purchase') return t.value.catalogPreviewEffectPurchase
    if (key === 'internal_reimbursement') return t.value.catalogPreviewEffectExpense
    return null
  },
  field(key) {
    const labels: Record<string, string> = {
      purchase_type: t.value.catalogPreviewFieldPurchaseType,
      supplier: t.value.catalogPreviewFieldSupplier,
      budget_owner: t.value.catalogPreviewFieldBudgetOwner,
      lines: t.value.catalogPreviewFieldLines,
      item: t.value.catalogPreviewFieldItem,
      quantity: t.value.catalogPreviewFieldQuantity,
      unit_price: t.value.catalogPreviewFieldUnitPrice,
      subtotal: t.value.catalogPreviewFieldSubtotal,
      total: t.value.catalogPreviewFieldTotal,
      description: t.value.catalogPreviewFieldDescription,
      expense_type: t.value.catalogPreviewFieldExpenseType,
      occurred_on: t.value.catalogPreviewFieldOccurredOn,
      detail: t.value.catalogPreviewFieldDetail,
      amount: t.value.catalogPreviewFieldLineAmount,
    }
    return labels[key] ?? null
  },
  role(key) {
    const labels: Record<string, string> = {
      budget_owner: t.value.catalogPreviewRoleBudgetOwner,
      department_head: t.value.catalogPreviewRoleDepartmentHead,
      purchasing_owner: t.value.catalogPreviewRolePurchasingOwner,
      direct_manager: t.value.catalogPreviewRoleDirectManager,
      finance_reviewer: t.value.catalogPreviewRoleFinanceReviewer,
    }
    return labels[key] ?? null
  },
  rolePending: t.value.catalogPreviewRolePending,
  unitPending: t.value.catalogPreviewUnitPending,
  unitConfigured: t.value.catalogPreviewUnitConfigured,
}))

const view = computed(() => {
  if (phase.value !== 'ready') return null
  return presentDefaultCatalogFormPreview(payload.value, copy.value)
})

const unitCode = computed(() => (view.value?.unit.status === 'configured' ? view.value.unit.code : ''))

function sampleCellLabel(key: string): string {
  if (key === 'quantity') return t.value.catalogPreviewFieldQuantity
  if (key === 'unitPrice') return t.value.catalogPreviewFieldUnitPrice
  if (key === 'subtotal') return t.value.catalogPreviewFieldSubtotal
  if (key === 'amount') return t.value.catalogPreviewFieldLineAmount
  return ''
}

// Same request algebra as templateStore.loadTemplates: a completion may write only while its
// generation is still the latest one AND the session signature it was issued under is unchanged.
let loadGeneration = 0
let openedFor: string | null = null

function clearIfSessionChanged(): void {
  if (openedFor === null || openedFor === readAuthSessionSignature()) return
  loadGeneration += 1
  openedFor = null
  phase.value = 'closed'
  payload.value = null
}

const stopPrincipalChange = onAuthPrincipalChange(() => queueMicrotask(clearIfSessionChanged))
if (typeof window !== 'undefined') window.addEventListener('storage', clearIfSessionChanged)
onScopeDispose(() => {
  stopPrincipalChange()
  if (typeof window !== 'undefined') window.removeEventListener('storage', clearIfSessionChanged)
  openedFor = null
  loadGeneration += 1
})

async function open(): Promise<void> {
  const generation = ++loadGeneration
  const signature = readAuthSessionSignature()
  openedFor = signature
  const isCurrent = () => generation === loadGeneration && signature === readAuthSessionSignature()
  phase.value = 'loading'
  payload.value = null
  try {
    const loaded = await (props.loadExamples ?? loadDefaultCatalogAmountExamples)()
    if (!isCurrent()) return
    payload.value = loaded
    phase.value = presentDefaultCatalogFormPreview(loaded, copy.value) ? 'ready' : 'failed'
  } catch {
    if (!isCurrent()) return
    payload.value = null
    phase.value = 'failed'
  }
}
</script>

<style scoped>
.catalog-preview {
  margin: 16px 0;
}
.catalog-preview__title {
  margin: 0 0 8px;
  font-size: 16px;
}
.catalog-preview__note {
  margin: 0 0 8px;
}
.catalog-preview__line {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 0 0 4px;
}
.catalog-preview__cell {
  white-space: nowrap;
}
.catalog-preview__total {
  margin: 0;
}
</style>
