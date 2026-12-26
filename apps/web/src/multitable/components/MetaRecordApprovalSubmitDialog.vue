<!--
  送审对话框 / Record approval submit dialog — 多维表 × 审批 阶段二 (design
  docs/development/takeover-beiliao-20260821/multitable-approval-phase2-record-submit-design-20260915.md §5.2).

  What a business user gets: from the record drawer's kebab, pick ONE PUBLISHED approval template, fill
  its form, and the record is submitted for approval — without first authoring an automation rule.

  STRUCTURE: Teleport + overlay + `role="dialog"` + `aria-label`, deliberately the same shape as
  MetaExportDialog.vue (this file's structural template). It goes one step further than that file: the
  `aria-modal="true"` it declares is BACKED — focus moves into the panel on open, Tab is trapped inside,
  Esc closes it (and only it), and focus returns to the opener on close, the way
  AttendanceSetupTemplatePrefillDialog.vue does it. A teleported modal that claims aria-modal without
  that behaviour leaves focus on <body> and lets Tab walk the workbench behind the overlay.

  TEMPLATE LIST: `client.listApprovalTemplates({ status: 'published', pageSize })` — the filter is a
  SERVER parameter, not a client-side `.filter()`, so a draft/archived template can never reach the picker
  even if the roster is paginated; `pageSize` is the route's ceiling because its default (20) would
  silently truncate the picker, and a full answer shows a "the rest live in the approval centre" notice. An empty roster or a 401/403 (the route is `approvals:read` guarded) shows
  ONE notice and NOTHING else: there is deliberately no free-text template-id input, because typing an id
  you cannot read is not a permission the FE may hand out.

  FORM: `client.getApprovalTemplate(id)` gives the served (latest) version's fields, rendered GENERICALLY
  for text / longText / number / select / date / checkbox. Any other type (user, department, attachment,
  detail, record-link, date_range, …) makes the dialog REFUSE to submit and say so — a partial submit
  that silently drops a field the template requires would create an approval nobody can finish.

  显示条件 / VISIBILITY RULES: fields carrying a visibility rule are shown/hidden by the approval centre's
  own evaluator (src/approvals/fieldVisibility.ts) over the TYPED values (a number box's '5' is the
  number 5 the server sees). Hidden fields are not required, lose their draft, and are pruned from the
  payload — the same contract ApprovalNewView and the server create path apply. An unsupported field
  type still refuses the whole template even when hidden (its row stays on screen to say which field).

  发起人自选 / REQUESTER CHOICE: record submission carries no requester choice, so a template whose
  published route has a requester-choice approver/handler is always refused (422
  APPROVAL_REQUESTER_CHOICE_REQUIRED). The dialog says so in plain language and points at the approval
  centre. It predicts this BEFORE submit only when the served version IS the active one (equal version
  ids); otherwise the 422 mapping is the only signal.

  409: the route answers RECORD_APPROVAL_IN_FLIGHT when this (record, template) pair already has a
  creating/pending submission. We surface the in-flight request number and — only when a router is
  actually present (this component is reachable from router-less test harnesses through the drawer, see
  MetaRecordInspector.vue's file header) — a link to the instance.

  VALUES-FREE: the only record-derived thing this dialog sends is `recordId` in the URL; the form values
  are what the ACTOR typed. It never reads `record.data`. The batch callers may hand it ONE table value,
  the shared 项目号 (`projectNo`): it is written into the box of that name, on screen and editable.

  AUTO PREVIEW (`autoPreview`, batch callers only): the handlers are computed as soon as the form is ready.
  The main button then means "confirm" from the start and stays disabled until a preview of exactly this
  content exists, so it never turns into "send" under the pointer.
-->
<template>
  <!-- Rehearsal is hosted inside the automation drawer's focus and stacking context. -->
  <Teleport to="body" :disabled="previewOnly">
    <div v-if="visible" class="meta-approval-overlay" @click.self="onCancel">
      <div
        ref="modalRef"
        class="meta-approval-modal"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="title || l('approval.dialogTitle')"
        data-testid="record-approval-dialog"
        @keydown="onKeydown"
      >
        <div class="meta-approval__header">
          <strong>{{ title || l('approval.dialogTitle') }}</strong>
          <MtIconButton class="meta-approval__close" :aria-label="l('approval.close')" @click="onCancel">&times;</MtIconButton>
        </div>

        <div class="meta-approval__body">
          <p v-if="previewOnly" class="meta-approval__hint" data-testid="batch-dry-run-notice">{{ isZh ? '仅试跑已保存配置：不创建批次、不启动流程、不通知接收人，也不修改表格数据。请填写用于预览的发起内容。' : 'Rehearse saved settings only: no batch or workflow is created, no recipients are notified and no table data is changed. Enter sample request information.' }}</p>
          <slot name="scope" :submitting="submitting" />
          <div v-if="!linkedTemplates && !previewOnly && hasRouter && canManageTemplates" class="meta-approval__hint" data-testid="record-approval-simple-setup">
            <RouterLink to="/approval-templates/quick-start" target="_blank" rel="noopener">
              {{ isZh ? '创建简易流程（新窗口）' : 'Create a simple workflow (new window)' }}
            </RouterLink>
            <p>{{ isZh ? '创建并启用后，刷新可选流程。' : 'After enabling your workflow, refresh the choices.' }}</p>
            <MtButton size="sm" :disabled="submitting || templatesLoading || !!selectedTemplateId" @click="loadTemplates">
              {{ isZh ? '刷新可选流程' : 'Refresh workflows' }}
            </MtButton>
          </div>
          <p
            v-if="templatesLoading"
            class="meta-approval__hint"
            data-testid="record-approval-templates-loading"
          >{{ l('approval.templatesLoading') }}</p>
          <p
            v-else-if="templatesUnavailable"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-templates-unavailable"
          >{{ l('approval.templatesUnavailable') }}</p>
          <div v-else class="meta-approval__row">
            <label class="meta-approval__label" :for="templateSelectId">{{ l('approval.template') }}</label>
            <p
              v-if="templatesTruncated"
              class="meta-approval__hint meta-approval__hint--warn"
              data-testid="record-approval-templates-truncated"
            >{{ truncatedNotice }}</p>
            <select
              :id="templateSelectId"
              class="meta-approval__select"
              data-testid="record-approval-template-select"
              :value="selectedTemplateId"
              :disabled="submitting || lockTemplate"
              @change="onSelectTemplate($event)"
            >
              <option value="">{{ l('approval.templatePlaceholder') }}</option>
              <option v-for="template in templates" :key="template.id" :value="template.id">
                {{ template.name || template.id }}
              </option>
            </select>
          </div>

          <p
            v-if="formLoading"
            class="meta-approval__hint"
            data-testid="record-approval-form-loading"
          >{{ l('approval.formLoading') }}</p>
          <p
            v-else-if="formLoadFailed"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-form-error"
          >{{ l('approval.formLoadFailed') }}</p>

          <p
            v-if="formHasLoaded && templateDraftPending"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-template-draft-notice"
          >{{ l('approval.templateDraftPending') }}</p>

          <div v-if="formHasLoaded && selectedTemplateId" class="meta-approval__fields">
            <div v-for="field in renderedFormFields" :key="field.id" class="meta-approval__row">
              <label class="meta-approval__label" :for="fieldControlId(field.id)">
                {{ field.label }}
                <span v-if="field.required" class="meta-approval__required" :title="l('approval.requiredMark')">*</span>
              </label>
              <textarea
                v-if="renderKind(field) === 'textarea'"
                :id="fieldControlId(field.id)"
                class="meta-approval__control"
                :data-testid="`record-approval-field-${field.id}`"
                :placeholder="field.placeholder"
                :value="stringDraft(field.id)"
                @input="setDraft(field.id, ($event.target as HTMLTextAreaElement).value)"
              ></textarea>
              <select
                v-else-if="renderKind(field) === 'select'"
                :id="fieldControlId(field.id)"
                class="meta-approval__control"
                :data-testid="`record-approval-field-${field.id}`"
                :value="stringDraft(field.id)"
                @change="setDraft(field.id, ($event.target as HTMLSelectElement).value)"
              >
                <option value="">{{ l('approval.templatePlaceholder') }}</option>
                <option v-for="option in field.options ?? []" :key="option.value" :value="option.value">{{ option.label }}</option>
              </select>
              <input
                v-else-if="renderKind(field) === 'checkbox'"
                :id="fieldControlId(field.id)"
                type="checkbox"
                class="meta-approval__control meta-approval__control--checkbox"
                :data-testid="`record-approval-field-${field.id}`"
                :checked="booleanDraft(field.id)"
                @change="setDraft(field.id, ($event.target as HTMLInputElement).checked)"
              />
              <input
                v-else-if="renderKind(field) !== 'unsupported'"
                :id="fieldControlId(field.id)"
                :type="renderKind(field) === 'number' ? 'number' : renderKind(field) === 'date' ? 'date' : 'text'"
                class="meta-approval__control"
                :data-testid="`record-approval-field-${field.id}`"
                :placeholder="field.placeholder"
                :value="stringDraft(field.id)"
                @input="setDraft(field.id, ($event.target as HTMLInputElement).value)"
              />
              <!-- `id` matters: the row's <label for> above points here, and an unsupported field has no
                   control of its own — without it the label referenced nothing at all. -->
              <span
                v-else
                :id="fieldControlId(field.id)"
                class="meta-approval__hint meta-approval__hint--warn"
                :data-testid="`record-approval-field-unsupported-${field.id}`"
              >{{ field.type }}</span>
              <p v-if="projectNo?.mixed && field.id === projectNoFieldId" class="meta-approval__hint meta-approval__hint--warn" data-testid="record-approval-project-mixed">{{ isZh ? '所选记录包含多个项目，项目号没有自动带出，请核对后填写。' : 'The records span several projects, so no project number was filled in. Check them and enter it.' }}</p>
            </div>
          </div>

          <p
            v-if="formHasLoaded && requesterChoiceBlocked"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-requester-choice-notice"
          >
            {{ l('approval.errorRequesterChoiceRequired') }}
            <!-- No query on purpose: a request started there is NOT bound to this record, and the link
                 must not suggest otherwise. -->
            <RouterLink
              v-if="hasRouter && selectedTemplateId"
              class="meta-approval__link"
              data-testid="record-approval-requester-choice-link"
              :to="{ name: 'approval-create', params: { templateId: selectedTemplateId } }"
            >{{ l('approval.openApprovalCenter') }}</RouterLink>
          </p>

          <!-- No "fill the required fields" hint while the template is blocked by 发起人自选: filling them
               would not make it submittable, and the hint would say otherwise. -->
          <p
            v-if="hasUnsupportedField"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-unsupported-notice"
          >{{ l('approval.unsupportedField') }}</p>
          <p
            v-else-if="selectedTemplateId && !formLoading && !formLoadFailed && !requesterChoiceBlocked && missingRequired"
            class="meta-approval__hint"
            data-testid="record-approval-required-notice"
          >{{ l('approval.requiredMissing') }}</p>

          <div v-if="(submitBatch || previewOnly) && batchRoutePreview" class="meta-approval__hint" :class="{ 'meta-approval__rehearsal': previewOnly }" data-testid="batch-route-preview">
            <p v-for="notice in overlapNotices" :key="notice" role="status" class="meta-approval__hint--warn" data-testid="batch-pending-overlap">{{ notice }}</p>
            <slot name="preview-summary" />
            <strong>{{ previewOnly ? (isZh ? '试跑流转对象' : 'Rehearsal recipients') : (isZh ? '本批次的流转对象' : 'Workflow recipients for this batch') }}</strong>
            <p v-for="node in batchRoutePreview.route" :key="node.nodeKey">{{ node.nodeLabel }} · {{ routePreviewAssigneeSummary(node, isZh) }}</p>
            <p v-if="autoPreview && !batchRoutePreview.route.length" role="alert" data-testid="batch-route-empty">{{ isZh ? '没有可展示的人工环节，不能确认。请核对所选流程。' : 'No human steps to display, so this cannot be confirmed. Check the selected workflow.' }}</p>
            <p v-else-if="batchRoutePreview.truncated">{{ isZh ? '这里只展示当前可确定的环节，后续按流程条件继续。' : 'Only currently resolved steps are shown; later steps follow workflow conditions.' }}</p>
            <p v-else-if="!previewOnly && !batchRoutePreview.route.length">{{ isZh ? '没有可展示的人工环节，请核对所选流程。' : 'No human steps to display. Check the selected workflow.' }}</p>
          </div>
          <p
            v-if="inFlightNotice"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-in-flight-notice"
          >
            {{ l('approval.inFlight') }}
            <span v-if="inFlightNotice.requestNo" data-testid="record-approval-in-flight-request-no">{{ inFlightNotice.requestNo }}</span>
            <RouterLink
              v-if="hasRouter && inFlightNotice.approvalInstanceId"
              class="meta-approval__link"
              data-testid="record-approval-in-flight-link"
              :to="{ name: 'approval-detail', params: { id: inFlightNotice.approvalInstanceId } }"
            >{{ l('approval.viewInstance') }}</RouterLink>
          </p>
          <p
            v-else-if="submitError"
            class="meta-approval__hint meta-approval__hint--warn"
            role="alert"
            data-testid="record-approval-submit-error"
          >{{ submitError }}</p>
          <p v-if="autoPreviewPending" class="meta-approval__hint" role="status" data-testid="batch-route-pending">{{ isZh ? '正在计算流转对象…' : 'Finding the recipients…' }}</p>
          <div v-else-if="autoPreviewKey && !batchRoutePreview && submitError">
            <MtButton size="sm" data-testid="batch-route-retry" @click="runAutoPreview">{{ isZh ? '重新计算流转对象' : 'Find the recipients again' }}</MtButton>
          </div>
        </div>

        <div class="meta-approval__actions">
          <MtButton class="meta-approval__btn" @click="onCancel">{{ l('approval.cancel') }}</MtButton>
          <MtButton
            class="meta-approval__btn meta-approval__btn--primary"
            variant="primary"
            :disabled="!canSubmit"
            data-testid="record-approval-submit"
            @click="onSubmit"
          >{{ previewOnly ? (submitting ? (isZh ? '试跑中…' : 'Running…') : batchRoutePreview ? (isZh ? '重新试跑' : 'Run again') : (isZh ? '开始试跑' : 'Run rehearsal')) : submitting ? l('approval.submitting') : submitBatch ? (autoPreview || batchRoutePreview ? confirmLabel : (isZh ? '预览流转对象' : 'Preview recipients')) : l('approval.submit') }}</MtButton>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import { RouterLink, routerKey } from 'vue-router'
import { useLocale } from '../../composables/useLocale'
import {
  recordApprovalErrorLabel,
  recordApprovalTemplatesTruncatedNotice,
  recordLabel,
  type MetaRecordLabelKey,
} from '../utils/meta-record-labels'
import { PROJECT_NO_LABEL, type ProjectNoPrefill } from '../utils/project-no-prefill'
import { formatBusinessTimestamp } from '../utils/business-timezone'
import type { BatchRoutePreviewGroup } from '../api/batch-push'
import { MtButton, MtIconButton } from '../ui'
import { getVisibleFormFields, pruneHiddenFormData } from '../../approvals/fieldVisibility'
import { useApprovalPermissions } from '../../approvals/permissions'
import { previewApprovalRoute, type ApprovalRoutePreview } from '../../approvals/api'
import { routePreviewAssigneeSummary } from '../../approvals/routePreviewSummary'
import type { FormField, FormFieldType, FormSchema } from '../../types/approval'
import {
  isRecordApprovalInFlightError,
  RECORD_APPROVAL_TEMPLATE_PAGE_SIZE,
  type MultitableApiClient,
} from '../api/client'
import type {
  MetaApprovalFormField,
  MetaApprovalTemplateDetail,
  MetaApprovalTemplateSummary,
  MetaRecordApprovalSubmission,
} from '../types'

type RouteReview = ApprovalRoutePreview & { batchGroups?: Pick<BatchRoutePreviewGroup, 'position' | 'pendingOverlap'>[] }

const props = defineProps<{
  visible: boolean
  sheetId: string
  recordId: string
  /** The workbench's live client, forwarded by MetaRecordInspector. Never the module singleton. */
  client: MultitableApiClient
  title?: string
  submitBatch?: (request: { templateId: string; formData: Record<string, unknown> }) => Promise<void>
  previewBatch?: (request: { templateId: string; formData: Record<string, unknown> }) => Promise<RouteReview>
  /** No creation path is reachable in this mode, including repeated clicks. */
  previewOnly?: boolean
  loadTemplate?: (templateId: string) => Promise<MetaApprovalTemplateDetail>
  initialTemplateId?: string
  lockTemplate?: boolean
  managedFieldIds?: string[]
  /** Strict server-scoped roster. Never fall back to all templates when the sheet has no links. */
  linkedTemplates?: MetaApprovalTemplateSummary[]
  scopeKey?: string
  scopeInvalid?: boolean
  /** Batch launches only: compute the recipients without a click. Sending still takes the confirm button. */
  autoPreview?: boolean
  /** First value for a text field labelled 项目号, taken by the caller from the records it will send. */
  projectNo?: ProjectNoPrefill
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submitted', submission: MetaRecordApprovalSubmission): void
  (e: 'batch-submitted'): void
}>()

const { isZh } = useLocale()
const confirmLabel = computed(() => props.linkedTemplates
  ? (isZh.value ? '确认发起' : 'Confirm start')
  : (isZh.value ? '确认下推' : 'Confirm push'))
const l = (key: MetaRecordLabelKey) => recordLabel(key, isZh.value)
// Same (non-throwing `inject`) idiom MetaRecordInspector uses: several frozen drawer specs mount this
// tree with no router installed, so the instance link is rendered only when a router really exists.
const hasRouter = !!inject(routerKey, null)
const { canManageTemplates } = useApprovalPermissions()

const templateSelectId = `meta-approval-template-${useId()}`
const fieldControlId = (fieldId: string) => `${templateSelectId}-${fieldId}`

const templates = ref<MetaApprovalTemplateSummary[]>([])
const templatesLoading = ref(false)
const templatesUnavailable = ref(false)
const selectedTemplateId = ref('')
const formFields = ref<MetaApprovalFormField[]>([])
const formLoading = ref(false)
const formLoadFailed = ref(false)
// Ids only (never a schema): the read serves the LATEST version's form while the server validates the
// ACTIVE published one, so a difference means the form on screen is not the form that will be checked.
const formActiveVersionId = ref<string | undefined>(undefined)
// The explicit served version wins for the rehearsal's active-form read; legacy reads serve latest.
const formLatestVersionId = ref<string | undefined>(undefined)
const modalRef = ref<HTMLElement | null>(null)
let previouslyFocused: HTMLElement | null = null
const drafts = ref<Record<string, string | boolean>>({})
const submitting = ref(false)
const batchRoutePreview = ref<RouteReview | null>(null)
// Keep the warning tied to the preview so changing the selection or form clears both.
const overlapNotices = computed(() => {
  const groups = batchRoutePreview.value?.batchGroups ?? []
  return groups.flatMap(({ position, pendingOverlap }) => {
    if (!pendingOverlap?.count) return []
    const { count, latestSentAt } = pendingOverlap
    const time = formatBusinessTimestamp(latestSentAt)?.slice(5)
    if (isZh.value) return [`${groups.length > 1 ? `第 ${position + 1} 组` : '其中'}有 ${count} 条记录已在进行中的流程里${time ? `（最近一次 ${time} 发起）` : ''}。再次发起会给办理人多发一份。`]
    return [`${groups.length > 1 ? `Group ${position + 1} · ` : ''}${count} ${count === 1 ? 'record is' : 'records are'} already in a pending workflow${time ? ` (last sent ${time})` : ''}. Starting again will send the handlers another copy.`]
  })
})
const batchRoutePreviewKey = ref('')
const autoPreviewing = ref(false)
let autoPreviewRun = 0
let autoPreviewTimer: ReturnType<typeof setTimeout> | undefined
let filledProjectNo = ''
const submitError = ref<string | null>(null)
const inFlightNotice = ref<{ requestNo?: string; approvalInstanceId?: string } | null>(null)

const REQUESTER_CHOICE_REQUIRED_CODE = 'APPROVAL_REQUESTER_CHOICE_REQUIRED'
// Values-free boolean from the template read: the SERVED graph has a requester-choice approver/handler.
const formServedGraphRequiresRequesterChoice = ref(false)
// Set when the server refused THIS template with 422 APPROVAL_REQUESTER_CHOICE_REQUIRED — the backstop
// for every case the pre-check below cannot call reliably.
const requesterChoiceRefused = ref(false)

// Stale-response guard, same closure-counter discipline as MetaRecordProvenancePanel: a load that
// settles after the dialog closed (or after the actor picked another template) must not write state.
let activeLoadVersion = 0
let submitGeneration = 0

type RenderKind = 'text' | 'textarea' | 'number' | 'select' | 'date' | 'checkbox' | 'unsupported'

// The wire vocabulary is not one vocabulary: the approval template authoring UI emits `textarea`, older
// / hand-authored schemas say `longText`, `long_text`, `string`, `boolean`. Fold case and separators,
// then map — anything left over is UNSUPPORTED (refuse, never coerce into a text box).
const RENDER_KINDS: Record<string, RenderKind> = {
  text: 'text',
  string: 'text',
  longtext: 'textarea',
  textarea: 'textarea',
  number: 'number',
  select: 'select',
  date: 'date',
  checkbox: 'checkbox',
  boolean: 'checkbox',
}

function renderKind(field: MetaApprovalFormField): RenderKind {
  const key = String(field.type ?? '').trim().toLowerCase().replace(/[-_\s]/g, '')
  const kind = RENDER_KINDS[key]
  if (!kind) return 'unsupported'
  // A `select` with no options is not renderable as a picker — treat it as unsupported rather than
  // showing an empty dropdown the actor can never satisfy.
  if (kind === 'select' && !(field.options && field.options.length > 0)) return 'unsupported'
  return kind
}

const formHasLoaded = computed(() => Boolean(selectedTemplateId.value) && !formLoading.value && !formLoadFailed.value)

const templatesTruncated = computed(() => templates.value.length >= RECORD_APPROVAL_TEMPLATE_PAGE_SIZE)
const truncatedNotice = computed(() => recordApprovalTemplatesTruncatedNotice(templates.value.length, isZh.value))

const templateDraftPending = computed(() => Boolean(
  formActiveVersionId.value
  && formLatestVersionId.value
  && formActiveVersionId.value !== formLatestVersionId.value,
))

// Every draft → the TYPED value that would be sent (checkbox ⇒ boolean, number ⇒ number when it parses,
// blank ⇒ absent). Visibility is evaluated over THIS, never over the raw string drafts, because the
// server evaluates the rules over the typed payload.
function buildTypedFormData(
  fields: MetaApprovalFormField[],
  draftValues: Record<string, string | boolean>,
): Record<string, unknown> {
  const formData: Record<string, unknown> = {}
  for (const field of fields) {
    const kind = renderKind(field)
    const value = draftValues[field.id]
    if (kind === 'checkbox') {
      formData[field.id] = value === true
      continue
    }
    if (typeof value !== 'string' || value.trim().length === 0) continue
    if (kind === 'number') {
      const parsed = Number(value)
      // A non-numeric string in a number box goes over as-is: the server owns validation, and silently
      // sending NaN (or dropping the field) would turn a typo into an invisible data loss.
      formData[field.id] = Number.isFinite(parsed) ? parsed : value
      continue
    }
    formData[field.id] = value
  }
  return formData
}

const typedFormData = computed(() => buildTypedFormData(formFields.value, drafts.value))

// The ONE adapter point to the approval centre's schema type. `type` is the RAW wire string (never the
// render kind): the evaluator only special-cases `date_range` / `explanation`, both of which this
// dialog refuses as unsupported anyway.
function toVisibilitySchema(fields: MetaApprovalFormField[]): FormSchema {
  return {
    fields: fields.map((field): FormField => ({
      id: field.id,
      type: field.type as FormFieldType,
      label: field.label,
      ...(field.visibilityRule ? { visibilityRule: field.visibilityRule } : {}),
    })),
  }
}

const visibilitySchema = computed(() => toVisibilitySchema(formFields.value))

const visibleFieldIds = computed(() => new Set(
  getVisibleFormFields(visibilitySchema.value, typedFormData.value).map((field) => field.id),
))

const visibleFormFields = computed(() => formFields.value.filter((field) => visibleFieldIds.value.has(field.id)))

// Rows on screen: every visible field, PLUS any unsupported field even when hidden — the template is
// refused as a whole (hasUnsupportedField below), and the row is what tells the actor which field.
const renderedFormFields = computed(() => formFields.value.filter(
  (field) => visibleFieldIds.value.has(field.id) || renderKind(field) === 'unsupported',
))

// Parity with the approval centre's syncVisibleFormState: a field that becomes hidden LOSES its draft,
// so hiding then re-showing it comes back empty (never a stale value the actor no longer sees). Watched
// as a joined id string so an equal set does not re-fire. Deleting a hidden field's draft cannot change
// any other field's visibility (a field depending on a hidden one is itself hidden), so one pass settles.
watch(() => [...visibleFieldIds.value].join('\u0000'), () => {
  const visible = visibleFieldIds.value
  const stale = Object.keys(drafts.value).filter((fieldId) => !visible.has(fieldId))
  if (stale.length === 0) return
  const next = { ...drafts.value }
  for (const fieldId of stale) delete next[fieldId]
  drafts.value = next
})

// Conservative on purpose: evaluated over ALL fields, hidden ones included.
const hasUnsupportedField = computed(() => formFields.value.some((field) => renderKind(field) === 'unsupported'))

// Pre-check ONLY when the served graph IS the active one. The read serves the LATEST version; the server
// validates the ACTIVE published definition, whose runtime graph is a deep copy of that same version's
// stored graph (publish reads the latest version row, copies its graph into the published definition and
// points active_version_id at it; version rows are never re-written except status / publish note). So
// with equal ids the served graph's requester-choice sources ARE the runtime ones. Unequal or missing
// ids ⇒ no prediction; the 422 mapping is the backstop.
const requesterChoicePredicted = computed(() => Boolean(
  formServedGraphRequiresRequesterChoice.value
  && formActiveVersionId.value
  && formLatestVersionId.value
  && formActiveVersionId.value === formLatestVersionId.value,
))
const requesterChoiceBlocked = computed(() => requesterChoicePredicted.value || requesterChoiceRefused.value)

const missingRequired = computed(() => visibleFormFields.value.some((field) => {
  if (!field.required) return false
  const value = drafts.value[field.id]
  if (renderKind(field) === 'checkbox') return value !== true
  return typeof value !== 'string' || value.trim().length === 0
}))

const formReady = computed(() => Boolean(
  selectedTemplateId.value
  && !props.scopeInvalid
  && !templatesLoading.value
  && !templatesUnavailable.value
  && !formLoading.value
  && !formLoadFailed.value
  && !hasUnsupportedField.value
  && !missingRequired.value
  && !requesterChoiceBlocked.value,
))
const autoPreviewConfirmable = computed(() => Boolean(batchRoutePreview.value?.route.length)
  && batchRoutePreviewKey.value === JSON.stringify({ templateId: selectedTemplateId.value, formData: buildFormData() }))
const canSubmit = computed(() => formReady.value && !submitting.value && (!props.autoPreview || autoPreviewConfirmable.value))
// Empty while there is nothing to preview. Built from what clears a preview below, so a cleared one always comes back.
const autoPreviewKey = computed(() => props.autoPreview && props.visible && formReady.value
  ? JSON.stringify([selectedTemplateId.value, typedFormData.value, props.scopeKey]) : '')
const autoPreviewPending = computed(() => Boolean(autoPreviewKey.value && !batchRoutePreview.value && !submitError.value && !submitting.value))

const projectNoFieldId = computed(() => {
  const named = formFields.value.filter((field) => field.label === PROJECT_NO_LABEL)
  return named.length === 1 && ['text', 'textarea'].includes(renderKind(named[0])) ? named[0].id : undefined
})

function stringDraft(fieldId: string): string {
  const value = drafts.value[fieldId]
  return typeof value === 'string' ? value : ''
}

function booleanDraft(fieldId: string): boolean {
  return drafts.value[fieldId] === true
}

function setDraft(fieldId: string, value: string | boolean): void {
  drafts.value = { ...drafts.value, [fieldId]: value }
}

/** Follows the chosen records until the actor changes the box. What the actor typed is never replaced. */
function fillProjectNo(): void {
  const fieldId = projectNoFieldId.value
  if (!fieldId || submitting.value || stringDraft(fieldId) !== filledProjectNo) return
  filledProjectNo = props.projectNo?.value ?? ''
  if (stringDraft(fieldId) !== filledProjectNo) setDraft(fieldId, filledProjectNo)
}
watch(() => props.projectNo?.value, fillProjectNo)

function resetFormState(): void {
  formFields.value = []
  formLoading.value = false
  formLoadFailed.value = false
  formActiveVersionId.value = undefined
  formLatestVersionId.value = undefined
  formServedGraphRequiresRequesterChoice.value = false
  requesterChoiceRefused.value = false
  drafts.value = {}
  submitError.value = null
  inFlightNotice.value = null
}

watch(() => props.visible, (open) => {
  activeLoadVersion += 1
  submitGeneration += 1
  dropAutoPreview()
  if (!open) {
    submitting.value = false
    // Focus goes back where it came from (the kebab item), never to document.body.
    previouslyFocused?.focus()
    previouslyFocused = null
    return
  }
  previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  void nextTick(() => modalRef.value?.focus())
  templates.value = []
  templatesUnavailable.value = false
  selectedTemplateId.value = ''
  submitting.value = false
  resetFormState()
  void loadTemplates()
}, { immediate: true })

async function loadTemplates(): Promise<void> {
  const loadVersion = ++activeLoadVersion
  templatesLoading.value = true
  try {
    // status is a SERVER filter (design §5.1) — never a client-side narrowing of an unfiltered roster.
    // pageSize is the route's ceiling: its DEFAULT is 20, which would silently truncate the picker (there
    // is no paging and, by design, no free-text id fallback here). `templatesTruncated` says so if even
    // the ceiling fills up.
    const result = props.linkedTemplates ? { data: props.linkedTemplates } : await props.client.listApprovalTemplates({
      status: 'published',
      pageSize: RECORD_APPROVAL_TEMPLATE_PAGE_SIZE,
    })
    if (loadVersion !== activeLoadVersion) return
    templates.value = result.data
    // A configured template can be outside the first list page. Resolve that exact readable
    // template rather than leaving a locked picker empty or silently selecting another workflow.
    if (!props.linkedTemplates && props.initialTemplateId && !templates.value.some(template => template.id === props.initialTemplateId)) {
      const configured = await (props.loadTemplate ?? props.client.getApprovalTemplate.bind(props.client))(props.initialTemplateId)
      if (loadVersion !== activeLoadVersion) return
      if (configured.status === 'published') templates.value.push({ id: configured.id, name: configured.name ?? l('approval.templatePlaceholder'), status: 'published' })
    }
    // Empty roster and "you may not read templates" are the SAME user-facing state by design: one
    // notice, no free-text id input.
    templatesUnavailable.value = result.data.length === 0
  } catch {
    if (loadVersion !== activeLoadVersion) return
    templates.value = []
    templatesUnavailable.value = true
  } finally {
    if (loadVersion === activeLoadVersion) templatesLoading.value = false
  }
  if (loadVersion === activeLoadVersion && props.initialTemplateId && templates.value.some(template => template.id === props.initialTemplateId)) {
    selectedTemplateId.value = props.initialTemplateId
    resetFormState()
    void loadTemplateForm(props.initialTemplateId)
  }
}

function onSelectTemplate(event: Event): void {
  const templateId = (event.target as HTMLSelectElement).value
  selectedTemplateId.value = templateId
  resetFormState()
  if (templateId) void loadTemplateForm(templateId)
}

async function loadTemplateForm(templateId: string): Promise<void> {
  const loadVersion = ++activeLoadVersion
  formLoading.value = true
  formLoadFailed.value = false
  try {
    const detail = await (props.loadTemplate ?? props.client.getApprovalTemplate.bind(props.client))(templateId)
    if (loadVersion !== activeLoadVersion) return
    formFields.value = props.submitBatch || props.previewOnly ? detail.formFields.filter(field => !props.managedFieldIds?.includes(field.id)) : detail.formFields
    formActiveVersionId.value = detail.activeVersionId
    formLatestVersionId.value = detail.servedVersionId ?? detail.latestVersionId
    formServedGraphRequiresRequesterChoice.value = detail.servedGraphRequiresRequesterChoice === true
    drafts.value = {}
    filledProjectNo = ''
    fillProjectNo()
  } catch {
    if (loadVersion !== activeLoadVersion) return
    formFields.value = []
    formLoadFailed.value = true
  } finally {
    if (loadVersion === activeLoadVersion) formLoading.value = false
  }
}

// What is sent: the typed values with every HIDDEN field pruned — exactly what the approval centre's
// buildSubmitFormData sends and what the server create path keeps after its own prune.
function buildFormData(): Record<string, unknown> {
  return pruneHiddenFormData(visibilitySchema.value, typedFormData.value)
}

watch(() => JSON.stringify([props.visible, selectedTemplateId.value, typedFormData.value, props.scopeKey]), () => { batchRoutePreview.value = null; batchRoutePreviewKey.value = '' })

function dropAutoPreview(): void {
  clearTimeout(autoPreviewTimer)
  autoPreviewRun += 1
  autoPreviewing.value = false
}
onBeforeUnmount(dropAutoPreview)

function scheduleAutoPreview(): void {
  clearTimeout(autoPreviewTimer)
  if (autoPreviewKey.value) autoPreviewTimer = setTimeout(runAutoPreview, 400)
}
watch(autoPreviewKey, () => {
  submitError.value = null
  scheduleAutoPreview()
})

// One at a time: the callers keep the state of their last preview, so a slow old one must not finish after a newer one.
async function runAutoPreview(): Promise<void> {
  const key = autoPreviewKey.value
  if (!key || autoPreviewing.value || submitting.value) return
  const body = { templateId: selectedTemplateId.value, formData: buildFormData() }
  // An edit that was undone while its preview was running leaves a timer behind. That content is already on screen.
  if (batchRoutePreview.value && batchRoutePreviewKey.value === JSON.stringify(body)) return
  const run = ++autoPreviewRun
  // The callers drop their state when a form is loaded again, also for the same workflow and content.
  const loadVersion = activeLoadVersion
  const current = () => run === autoPreviewRun && loadVersion === activeLoadVersion && key === autoPreviewKey.value
  autoPreviewing.value = true
  submitError.value = null
  try {
    const preview = await (props.previewBatch ?? previewApprovalRoute)(body)
    if (!current()) return
    batchRoutePreview.value = preview
    batchRoutePreviewKey.value = JSON.stringify(body)
  } catch (error) {
    if (current()) showFailure(error)
  } finally {
    if (run === autoPreviewRun) {
      autoPreviewing.value = false
      if (!current()) scheduleAutoPreview()
    }
  }
}

function showFailure(error: unknown): void {
  if (isRecordApprovalInFlightError(error)) {
    inFlightNotice.value = {
      ...(error.requestNo ? { requestNo: error.requestNo } : {}),
      ...(error.approvalInstanceId ? { approvalInstanceId: error.approvalInstanceId } : {}),
    }
  } else if ((error as { code?: string })?.code === REQUESTER_CHOICE_REQUIRED_CODE) {
    // Not a transient failure: resubmitting this template from here can never succeed, so the
    // dedicated notice (with the approval-centre link) replaces the generic error and submit stays off.
    requesterChoiceRefused.value = true
    submitError.value = null
  } else {
    // The route's refusals are fixed ENGLISH sentences ('Insufficient permissions', 'Approval template
    // is not published', …) which the shared client surfaces verbatim — render them by CODE instead. An
    // UNKNOWN code still shows the server text (better than a generic sentence for an unexpected
    // failure), and a codeless failure falls back to the generic one.
    const code = (error as { code?: string })?.code
    submitError.value = recordApprovalErrorLabel(code, isZh.value)
      ?? (error as Error)?.message
      ?? l('approval.submitFailed')
  }
}

async function onSubmit(): Promise<void> {
  if (!canSubmit.value) return
  // The template this request is FOR. The picker is disabled while `submitting`, so within one dialog
  // session a failure lands — visibly — on the template it was sent for. A close/reopen resets
  // `submitting`, though, and the actor may then pick another template while this request is still in
  // flight: every failure state below is about THIS template, and is dropped once the selection differs.
  // A success is still emitted unconditionally — the server did create the request.
  const submitTemplateId = selectedTemplateId.value
  const submitLoadVersion = activeLoadVersion
  const ownSubmit = ++submitGeneration
  submitting.value = true
  submitError.value = null
  inFlightNotice.value = null
  // Disabling the clicked button can move focus back into the enclosing drawer.
  // Keep rehearsal keyboard events (especially Escape) inside this modal while it runs.
  if (props.previewOnly) void nextTick(() => {
    if (props.visible && ownSubmit === submitGeneration) modalRef.value?.focus()
  })
  try {
    if (props.submitBatch || props.previewOnly) {
      if (props.previewOnly && !props.previewBatch) throw new Error(isZh.value ? '无法试跑，请重新打开设置' : 'Unable to rehearse. Reopen settings.')
      const body = { templateId: submitTemplateId, formData: buildFormData() }
      const key = JSON.stringify(body)
      if (props.previewOnly || !batchRoutePreview.value || batchRoutePreviewKey.value !== key) {
        batchRoutePreview.value = null
        const preview = await (props.previewBatch ?? previewApprovalRoute)(body)
        if (submitLoadVersion === activeLoadVersion && props.visible && selectedTemplateId.value === submitTemplateId && JSON.stringify({ templateId: submitTemplateId, formData: buildFormData() }) === key) {
          batchRoutePreview.value = preview
          batchRoutePreviewKey.value = key
        }
        return
      }
      await props.submitBatch?.(body)
      emit('batch-submitted')
      return
    }
    const submission = await props.client.submitRecordApproval(props.sheetId, props.recordId, {
      templateId: submitTemplateId,
      formData: buildFormData(),
    })
    emit('submitted', submission)
  } catch (error) {
    if (submitLoadVersion !== activeLoadVersion || !props.visible || selectedTemplateId.value !== submitTemplateId) {
      // Stale: the actor moved on (resetFormState already cleared the previous template's notices).
    } else showFailure(error)
  } finally {
    if (ownSubmit === submitGeneration) {
      submitting.value = false
      // The form can be edited while a send is running. That content still needs its own preview.
      if (!batchRoutePreview.value) scheduleAutoPreview()
    }
  }
}

function onCancel(): void {
  if ((props.submitBatch || props.previewOnly) && submitting.value) return
  emit('close')
}

// `aria-modal="true"` is a PROMISE to assistive tech: focus is inside, Tab stays inside, Esc gets out.
// Ported from AttendanceSetupTemplatePrefillDialog.vue (the repo's worked example) rather than left as a
// bare attribute — the dialog is teleported to <body>, so without this focus sits on body and Tab walks
// the workbench behind the overlay.
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    // Stop here: the inspector's own Escape handler closes the whole drawer, and Esc in a modal must
    // close the modal only.
    event.stopPropagation()
    onCancel()
    return
  }
  if (event.key !== 'Tab') return
  const modal = modalRef.value
  if (!modal) return
  const focusable = Array.from(modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  if (focusable.length === 0) {
    event.preventDefault()
    modal.focus()
    return
  }
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  const active = document.activeElement
  const activeInModal = active instanceof HTMLElement && modal.contains(active) && active !== modal
  if (event.shiftKey) {
    if (!activeInModal || active === first) {
      event.preventDefault()
      last.focus()
    }
  } else if (!activeInModal || active === last) {
    event.preventDefault()
    first.focus()
  }
}
</script>

<style scoped>
.meta-approval-overlay { position: fixed; inset: 0; z-index: 110; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; }
.meta-approval-modal { background: #fff; border-radius: 6px; min-width: 0; width: min(540px, calc(100vw - 32px)); box-sizing: border-box; box-shadow: 0 10px 40px rgba(0,0,0,.18); display: flex; flex-direction: column; max-height: 80vh; }
.meta-approval__header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid #ebedf0; }
.meta-approval__body { padding: 16px; min-width: 0; display: flex; flex-direction: column; gap: 12px; overflow-y: auto; }
.meta-approval__hint.meta-approval__rehearsal { color: var(--ms-text-1, #243146); }
.meta-approval__fields { display: flex; flex-direction: column; gap: 12px; }
.meta-approval__row { display: flex; flex-direction: column; gap: 6px; }
.meta-approval__label { font-size: 12px; color: #909399; }
.meta-approval__required { color: #f56c6c; margin-left: 2px; }
.meta-approval__select, .meta-approval__control { min-width: 0; max-width: 100%; box-sizing: border-box; border: 1px solid #dcdfe6; border-radius: 4px; padding: 6px 8px; font-size: 14px; }
.meta-approval__control--checkbox { align-self: flex-start; padding: 0; }
.meta-approval__hint { font-size: 13px; margin: 0; color: #909399; }
.meta-approval__hint--warn { color: #e6a23c; }
.meta-approval__link { margin-left: 8px; color: var(--ms-color-primary, #409eff); }
.meta-approval__actions { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid #ebedf0; }
</style>
