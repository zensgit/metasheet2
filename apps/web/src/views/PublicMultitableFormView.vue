<template>
  <main class="public-multitable-form">
    <section class="public-multitable-form__card">
      <header class="public-multitable-form__header">
        <p class="public-multitable-form__eyebrow">{{ label('public.multitableForm') }}</p>
        <h1>{{ title }}</h1>
        <p v-if="subtitle" class="public-multitable-form__subtitle">{{ subtitle }}</p>
      </header>

      <div v-if="loading || redirectingToDingTalk" class="public-multitable-form__state">
        {{ redirectingToDingTalk ? label('public.redirectingToDingTalk') : label('public.loadingForm') }}
      </div>
      <div v-else-if="loadError" class="public-multitable-form__state public-multitable-form__state--error">
        <p class="public-multitable-form__state-message">{{ loadError }}</p>
      </div>
      <div v-else-if="submitted && submissionResult" class="public-multitable-form__state public-multitable-form__state--success">
        <!-- A4: author-customizable thank-you. Title/body are author DATA and
             are rendered as PLAIN TEXT interpolation (never v-html) — this page
             is public + unauthenticated, so author content must not execute.
             Falls back to the localized default when unset. -->
        <h2>{{ confirmationTitle }}</h2>
        <p>{{ confirmationBody }}</p>
        <p v-if="submissionResult.record?.id" class="public-multitable-form__record-id">
          {{ label('public.recordId') }}: <code>{{ submissionResult.record.id }}</code>
        </p>
        <MtButton class="public-multitable-form__button" variant="primary" @click="resetForm">
          {{ label('public.submitAnotherResponse') }}
        </MtButton>
      </div>
      <MetaFormView
        v-else-if="context"
        :key="formKey"
        :fields="context.fields"
        :record="context.record ?? null"
        :loading="false"
        :read-only="context.readOnly"
        :submitting="submitting"
        :error-message="submitError"
        :field-errors="fieldErrors"
        :field-permissions="context.fieldPermissions ?? null"
        :row-actions="context.rowActions ?? null"
        :attachment-summaries-by-field="context.attachmentSummaries ?? null"
        :form-layout="context.formLayout ?? null"
        :initial-values="prefillValues"
        :unsupported-field-ids="unsupportedFieldIds"
        @submit="onSubmit"
      />
    </section>
  </main>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../composables/useLocale'
import { formShareLabel, type MetaFormShareLabelKey } from '../multitable/utils/meta-form-share-labels'
import type { FormSubmitResult, MetaFormContext } from '../multitable/types'
import { multitableClient } from '../multitable/api/client'
import MetaFormView from '../multitable/components/MetaFormView.vue'
import { apiFetch } from '../utils/api'
import { parsePrefillQuery, safeRedirectPath } from '../multitable/utils/form-layout'
import { isSystemField } from '../multitable/utils/system-fields'
import { isPublicFormUnsupported } from '../multitable/utils/form-layout'
import { MtButton } from '../multitable/ui'

const props = defineProps<{
  sheetId?: string
  viewId?: string
  publicToken?: string
  // A4: raw `prefill_*` query params forwarded by the route. The allowlist
  // (prefillableFieldIds) lives in the loaded form-context, so the filtering
  // happens HERE, not in the router.
  prefillQuery?: Record<string, string>
}>()

const { isZh } = useLocale()
function label(key: MetaFormShareLabelKey): string {
  return formShareLabel(key, isZh.value)
}

const context = ref<MetaFormContext | null>(null)
const loading = ref(true)
const loadError = ref<string | null>(null)
const submitting = ref(false)
const submitError = ref<string | null>(null)
const fieldErrors = ref<Record<string, string> | null>(null)
const submitted = ref(false)
const submissionResult = ref<FormSubmitResult | null>(null)
const formKey = ref(0)
const redirectingToDingTalk = ref(false)

const unsupportedFieldIds = computed(() => (context.value?.fields ?? []).filter(isPublicFormUnsupported).map((field) => field.id))

const title = computed(() => context.value?.view?.name || context.value?.sheet?.name || label('public.multitableForm'))
const subtitle = computed(() => {
  if (!context.value) return loading.value ? label('public.loadingSecureAccess') : ''
  const parts = [context.value.sheet?.name, context.value.view?.name].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return parts.length ? parts.join(' · ') : label('public.anonymousSubmit')
})
const submissionMessage = computed(() => {
  if (!submissionResult.value) return label('public.responseSaved')
  return submissionResult.value.mode === 'update'
    ? label('public.responseUpdated')
    : label('public.responseSubmitted')
})

// A4: author thank-you copy. Author DATA — rendered as plain text.
const confirmationTitle = computed(() => {
  const title = context.value?.formLayout?.confirmation?.title
  return typeof title === 'string' && title.trim() ? title : label('public.submissionReceived')
})
const confirmationBody = computed(() => {
  const body = context.value?.formLayout?.confirmation?.body
  return typeof body === 'string' && body.trim() ? body : submissionMessage.value
})

// A4: create-mode prefill seed. Parse `?prefill_<fieldId>=` against the author
// allowlist (carried in context.formLayout.prefill.prefillableFieldIds), then
// drop any read-only / system field so prefill can never seed a control the
// submitter could not have set. Empty when there is no layout/allowlist.
const prefillValues = computed<Record<string, unknown>>(() => {
  const ctx = context.value
  if (!ctx) return {}
  const parsed = parsePrefillQuery(props.prefillQuery ?? null, ctx.formLayout ?? null)
  if (Object.keys(parsed).length === 0) return {}
  const fieldById = new Map((ctx.fields ?? []).map((field) => [field.id, field]))
  const out: Record<string, unknown> = {}
  for (const [fieldId, value] of Object.entries(parsed)) {
    const field = fieldById.get(fieldId)
    if (!field) continue // unknown / deleted field
    if (isSystemField(field)) continue // never seed a system field
    if (ctx.fieldPermissions?.[fieldId]?.readOnly === true) continue // never seed a read-only field
    if (ctx.fieldPermissions?.[fieldId]?.visible === false) continue // never seed a hidden field
    out[fieldId] = value
  }
  return out
})

async function loadForm(): Promise<void> {
  loading.value = true
  loadError.value = null
  submitError.value = null
  fieldErrors.value = null
  submitted.value = false
  submissionResult.value = null
  redirectingToDingTalk.value = false
  try {
    const publicToken = props.publicToken?.trim()
    if (!publicToken) {
      throw new Error(label('public.missingToken'))
    }
    if (!props.sheetId || !props.viewId) {
      throw new Error(label('public.missingMultitableRouteParams'))
    }
    context.value = await multitableClient.loadFormContext({
      sheetId: props.sheetId,
      viewId: props.viewId,
      publicToken,
    })
  } catch (error) {
    if (isDingTalkAuthRequired(error)) {
      const launched = await launchDingTalkSignIn()
      if (launched) return
    }
    context.value = null
    loadError.value = readPublicFormErrorMessage(error, label('public.loadFailed'))
  } finally {
    if (!redirectingToDingTalk.value) {
      loading.value = false
    }
  }
}

async function onSubmit(data: Record<string, unknown>): Promise<void> {
  if (!context.value || submitting.value) return
  const publicToken = props.publicToken?.trim()
  if (!publicToken) {
    submitError.value = label('public.missingToken')
    return
  }

  submitting.value = true
  submitError.value = null
  fieldErrors.value = null
  try {
    const result = await multitableClient.submitForm(props.viewId ?? context.value.view?.id ?? '', {
      publicToken,
      recordId: context.value.record?.id,
      expectedVersion: context.value.record?.version,
      data,
    })
    submissionResult.value = result
    submitted.value = true
    // A4: post-submit redirect. The URL was already validated at persist time;
    // re-validate before navigating (defense-in-depth on a public page) and
    // accept ONLY a same-origin relative path — javascript:/data:/cross-origin
    // are rejected (open-redirect defense). If unsafe/absent, fall through to
    // the thank-you state. Navigation replaces the page, so the thank-you state
    // only shows when there is no redirect.
    maybeRedirectAfterSubmit()
  } catch (error) {
    if (isDingTalkAuthRequired(error)) {
      const launched = await launchDingTalkSignIn()
      if (launched) return
    }
    submitError.value = readPublicFormErrorMessage(error, label('public.submitFailed'))
    fieldErrors.value = readFieldErrors(error)
  } finally {
    submitting.value = false
  }
}

function resetForm(): void {
  submitted.value = false
  submissionResult.value = null
  submitError.value = null
  fieldErrors.value = null
  formKey.value += 1
}

// A4: navigate to the author-configured post-submit redirect, if it passes the
// same-origin-relative safety check. Returns true when navigation was issued.
function maybeRedirectAfterSubmit(): boolean {
  const configured = context.value?.formLayout?.redirect?.url
  const safe = safeRedirectPath(configured)
  if (!safe) return false
  if (typeof window === 'undefined') return false
  if (typeof window.location?.assign === 'function') {
    window.location.assign(safe)
    return true
  }
  window.location.href = safe
  return true
}

function readErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return fallback
}

function readErrorCode(error: unknown): string {
  return error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string'
    ? String((error as Error & { code?: unknown }).code)
    : ''
}

function isDingTalkAuthRequired(error: unknown): boolean {
  return readErrorCode(error) === 'DINGTALK_AUTH_REQUIRED'
}

function readPublicFormErrorMessage(error: unknown, fallback: string): string {
  const code = readErrorCode(error)
  if (code === 'DINGTALK_BIND_REQUIRED') {
    return 'This form requires a bound DingTalk account. Self-service binding is unavailable. Ask an administrator about the available options.'
  }
  if (code === 'DINGTALK_GRANT_REQUIRED') {
    return 'This form only accepts DingTalk-authorized users.'
  }
  if (code === 'DINGTALK_FORM_NOT_ALLOWED') {
    return 'This form only accepts selected system users or member groups.'
  }
  return readErrorMessage(error, fallback)
}

function currentPublicFormRedirect(): string {
  if (typeof window === 'undefined') return '/login'
  const path = `${window.location.pathname || ''}${window.location.search || ''}${window.location.hash || ''}`.trim()
  return path || '/login'
}

async function launchDingTalkSignIn(): Promise<boolean> {
  redirectingToDingTalk.value = true
  loadError.value = null
  try {
    const response = await apiFetch(
      `/api/auth/dingtalk/launch?redirect=${encodeURIComponent(currentPublicFormRedirect())}`,
      { suppressUnauthorizedRedirect: true },
    )
    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload?.success || typeof payload?.data?.url !== 'string' || payload.data.url.trim().length === 0) {
      throw new Error(readErrorMessage(payload, 'Failed to start DingTalk sign-in'))
    }
    if (typeof window !== 'undefined' && typeof window.location?.assign === 'function') {
      window.location.assign(payload.data.url)
      return true
    }
    if (typeof window !== 'undefined') {
      window.location.href = payload.data.url
      return true
    }
    return false
  } catch (error) {
    redirectingToDingTalk.value = false
    loadError.value = readErrorMessage(error, 'Failed to start DingTalk sign-in')
    return false
  }
}

function readFieldErrors(error: unknown): Record<string, string> | null {
  if (!error || typeof error !== 'object') return null
  const fieldErrors = (error as { fieldErrors?: Record<string, string> }).fieldErrors
  return fieldErrors && Object.keys(fieldErrors).length ? fieldErrors : null
}

watch(
  () => [props.sheetId, props.viewId, props.publicToken],
  () => {
    void loadForm()
  },
  { immediate: true },
)
</script>

<style scoped>
.public-multitable-form {
  min-height: 100vh;
  padding: 40px 20px;
  background:
    radial-gradient(circle at top, rgba(79, 124, 255, 0.16), transparent 36%),
    linear-gradient(180deg, #f8fbff 0%, #eef3ff 100%);
}

.public-multitable-form__card {
  max-width: 920px;
  margin: 0 auto;
  padding: 28px;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: 24px;
  background: rgba(255, 255, 255, 0.88);
  box-shadow: 0 24px 80px rgba(15, 23, 42, 0.08);
  backdrop-filter: blur(12px);
}

.public-multitable-form__header {
  margin-bottom: 20px;
}

.public-multitable-form__eyebrow {
  margin: 0 0 8px;
  font-size: 12px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: #5b6b88;
}

.public-multitable-form__header h1 {
  margin: 0;
  font-size: 34px;
  line-height: 1.1;
  color: #10203a;
}

.public-multitable-form__subtitle {
  margin: 10px 0 0;
  color: #5b6b88;
}

.public-multitable-form__state {
  padding: 18px;
  border-radius: 16px;
  background: #f8fafc;
  color: #334155;
}

.public-multitable-form__state-message {
  margin: 0;
}

.public-multitable-form__state--error {
  display: grid;
  gap: 12px;
  background: #fff1f2;
  color: #be123c;
}

.public-multitable-form__state--success {
  display: grid;
  gap: 10px;
  background: #ecfdf5;
  color: #14532d;
}

.public-multitable-form__state--success h2 {
  margin: 0;
  font-size: 20px;
}

.public-multitable-form__record-id {
  margin: 0;
  color: #166534;
}

/* .public-multitable-form__button / --error: both sharers of the base class (the success-state "Submit
   another response" reset control and the error-state DingTalk-bind retry) are now <MtButton> — base =
   variant="primary" (the bespoke #14532d fill is normalized to the single --ms-color-primary token, same
   category as the sanctioned #409eff → primary shade normalization, e.g. MultitableCommentInboxView's
   #111827 → primary), --error = variant="danger" (the bespoke #be123c fill is a semantic danger match).
   Bespoke resting/hover/disabled CSS removed to avoid double-styling the MtButton root; only the LAYOUT
   property (justify-self: start — both parent state panels are display:grid and would otherwise stretch
   the button to the grid column width) is kept. Classes kept for selector stability. */
.public-multitable-form__button {
  justify-self: start;
}
</style>
