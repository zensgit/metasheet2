<template>
  <section class="org-profile" data-testid="org-profile-page">
    <header class="org-profile__header">
      <h1>{{ t.title }}</h1>
      <p>{{ t.subtitle }}</p>
    </header>

    <p v-if="phase === 'loading'" class="org-profile__status" role="status" data-testid="org-profile-loading">
      {{ t.loading }}
    </p>

    <p v-else-if="phase === 'forbidden'" class="org-profile__notice" role="alert" data-testid="org-profile-forbidden">
      {{ t.forbidden }}
    </p>

    <div
      v-else-if="phase === 'session-org-required'"
      class="org-profile__notice"
      data-testid="org-profile-readonly"
      data-readonly="true"
      role="status"
    >
      <p data-testid="org-profile-session-org">{{ t.sessionOrgRequired }}</p>
    </div>

    <p
      v-else-if="phase === 'unauthenticated'"
      class="org-profile__notice"
      role="alert"
      data-testid="org-profile-unauthenticated"
    >
      {{ t.unauthenticated }}
    </p>

    <div v-else-if="phase === 'unavailable'" class="org-profile__notice" role="alert" data-testid="org-profile-unavailable">
      <p>{{ t.tryLater }}</p>
      <button class="org-profile__button org-profile__button--secondary" type="button" data-testid="org-profile-retry" @click="retry">
        {{ t.retry }}
      </button>
    </div>

    <form v-else class="org-profile__form" data-testid="org-profile-form" @submit.prevent="save">
      <div class="org-profile__org">
        <span class="org-profile__label">{{ t.orgIdLabel }}</span>
        <bdi dir="auto" class="org-profile__org-id" data-testid="org-profile-org-id">{{ orgId }}</bdi>
        <button
          v-if="copyAvailable"
          class="org-profile__button org-profile__button--secondary"
          type="button"
          data-testid="org-profile-copy"
          @click="copyOrgId"
        >
          {{ t.copy }}
        </button>
        <p v-if="copyNote" class="org-profile__hint" data-testid="org-profile-copy-note" role="status">{{ copyNote }}</p>
        <p class="org-profile__hint">{{ t.orgIdHint }}</p>
      </div>

      <label class="org-profile__field" for="org-profile-name">
        <span class="org-profile__label">{{ t.nameLabel }} <span class="org-profile__hint">{{ t.required }}</span></span>
      </label>
      <input
        id="org-profile-name"
        v-model="name"
        class="org-profile__input"
        type="text"
        autocomplete="organization"
        data-testid="org-profile-name"
        :aria-invalid="nameError ? 'true' : undefined"
        :aria-describedby="nameError ? 'org-profile-name-error' : undefined"
        @input="onNameInput"
      >
      <p v-if="nameError" id="org-profile-name-error" class="org-profile__error" data-testid="org-profile-name-error" role="alert">
        {{ nameError }}
      </p>

      <label class="org-profile__field" for="org-profile-short-name">
        <span class="org-profile__label">{{ t.shortNameLabel }} <span class="org-profile__hint">{{ t.optional }}</span></span>
      </label>
      <input
        id="org-profile-short-name"
        v-model="shortName"
        class="org-profile__input"
        type="text"
        autocomplete="off"
        data-testid="org-profile-short-name"
        aria-describedby="org-profile-short-hint"
        :aria-invalid="shortNameError ? 'true' : undefined"
        :aria-errormessage="shortNameError ? 'org-profile-short-error' : undefined"
        @input="onShortNameInput"
      >
      <p id="org-profile-short-hint" class="org-profile__hint">{{ t.shortNameHint }}</p>
      <p v-if="shortNameError" id="org-profile-short-error" class="org-profile__error" data-testid="org-profile-short-error" role="alert">
        {{ shortNameError }}
      </p>

      <div class="org-profile__preview" data-testid="org-profile-preview">
        <span class="org-profile__label">{{ t.previewLabel }}</span>
        <span class="org-profile__corner">
          <bdi
            v-if="previewText"
            dir="auto"
            class="org-profile__corner-text"
            data-testid="org-profile-preview-text"
            :title="previewTitle"
          >{{ previewText }}</bdi>
          <span v-else class="org-profile__hint">{{ t.previewEmpty }}</span>
        </span>
      </div>

      <button
        v-if="suggestion"
        class="org-profile__button org-profile__button--secondary"
        type="button"
        data-testid="org-profile-suggest"
        :disabled="saving"
        @click="applySuggestion"
      >
        {{ t.fillSuggestion }}
      </button>

      <p v-if="saved" class="org-profile__ok" data-testid="org-profile-saved" role="status">{{ t.saved }}</p>

      <div v-if="conflict" class="org-profile__notice" data-testid="org-profile-conflict" role="alert">
        <p>{{ t.versionConflict }}</p>
        <button
          class="org-profile__button org-profile__button--secondary"
          type="button"
          data-testid="org-profile-reload"
          :disabled="saving"
          @click="reload"
        >
          {{ t.reload }}
        </button>
      </div>

      <p v-if="formError" class="org-profile__error" data-testid="org-profile-form-error" role="alert">{{ formError }}</p>

      <div v-if="retryAction" class="org-profile__notice" data-testid="org-profile-retryable" role="alert">
        <p>{{ t.tryLater }}</p>
        <button class="org-profile__button org-profile__button--secondary" type="button" data-testid="org-profile-retry" :disabled="saving" @click="retry">
          {{ t.retry }}
        </button>
      </div>

      <button class="org-profile__button" type="submit" data-testid="org-profile-save" :disabled="saving">
        {{ saving ? t.saving : t.save }}
      </button>
    </form>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useLocale } from '../composables/useLocale'
import {
  ORG_PROFILE_NAME_MAX_CODE_POINTS,
  ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS,
  loadOrgProfile,
  orgProfileClientIssues,
  saveOrgProfile,
  type OrgProfileFailure,
  type OrgProfileRecord,
} from '../composables/orgProfileAdmin'
import { canCopyText, copyText } from '../utils/clipboard'

type Phase = 'loading' | 'ready' | 'forbidden' | 'session-org-required' | 'unauthenticated' | 'unavailable'
type RetryAction = 'load' | 'save'
type CopyState = '' | 'copied' | 'failed'

type Text = {
  title: string
  subtitle: string
  loading: string
  forbidden: string
  sessionOrgRequired: string
  unauthenticated: string
  tryLater: string
  retry: string
  orgIdLabel: string
  orgIdHint: string
  copy: string
  copied: string
  copyFailed: string
  nameLabel: string
  required: string
  shortNameLabel: string
  optional: string
  shortNameHint: string
  previewLabel: string
  previewEmpty: string
  fillSuggestion: string
  save: string
  saving: string
  saved: string
  versionConflict: string
  reload: string
}

const TEXT_ZH: Text = {
  title: '企业信息',
  subtitle: '维护当前企业在平台上显示的名称。',
  loading: '正在加载企业信息…',
  forbidden: '没有权限',
  sessionOrgRequired: '当前会话没有选定企业，请先在右上角选择企业',
  unauthenticated: '登录已失效，请重新登录',
  tryLater: '企业信息暂时不可用，请稍后重试',
  retry: '重试',
  orgIdLabel: '组织 ID',
  orgIdHint: '系统内部标识，改名不会改变它',
  copy: '复制',
  copied: '已复制',
  copyFailed: '复制失败',
  nameLabel: '企业全称',
  required: '必填',
  shortNameLabel: '企业简称',
  optional: '选填',
  shortNameHint: '用于右上角，留空则显示全称',
  previewLabel: '右上角预览',
  previewEmpty: '尚未填写',
  fillSuggestion: '填入钉钉企业名称',
  save: '保存',
  saving: '正在保存…',
  saved: '已保存',
  versionConflict: '已被他人修改，请刷新',
  reload: '重新载入',
}

const TEXT_EN: Text = {
  title: 'Enterprise Profile',
  subtitle: 'Edit the name this enterprise shows on the platform.',
  loading: 'Loading the enterprise profile…',
  forbidden: 'You do not have permission',
  sessionOrgRequired: 'This session has no enterprise selected. Choose one from the top-right corner first.',
  unauthenticated: 'Your sign-in has expired. Sign in again.',
  tryLater: 'The enterprise profile is unavailable right now. Try again later.',
  retry: 'Try again',
  orgIdLabel: 'Organization ID',
  orgIdHint: 'This is an internal identifier. Renaming the enterprise does not change it.',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Could not copy',
  nameLabel: 'Full name',
  required: 'Required',
  shortNameLabel: 'Short name',
  optional: 'Optional',
  shortNameHint: 'Used in the top-right corner. Leave it empty to show the full name.',
  previewLabel: 'Top-right preview',
  previewEmpty: 'Nothing to show yet',
  fillSuggestion: 'Fill in the DingTalk enterprise name',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved',
  versionConflict: 'Someone else has changed this. Refresh to continue.',
  reload: 'Reload',
}

const REASON_COPY: Record<string, { zh: string; en: string }> = {
  not_string: { zh: '请填写文字', en: 'Enter text' },
  invalid_unicode: { zh: '包含无法保存的字符', en: 'Contains a character that cannot be saved' },
  newline: { zh: '不能包含换行', en: 'Line breaks are not allowed' },
  control_character: { zh: '不能包含控制字符', en: 'Control characters are not allowed' },
  bidi_control: { zh: '不能包含方向控制符', en: 'Direction controls are not allowed' },
  zero_width: { zh: '不能包含不可见字符', en: 'Invisible characters are not allowed' },
  blank_character: { zh: '不能包含不显示的字符', en: 'Blank characters are not allowed' },
  empty: { zh: '不能为空', en: 'This value cannot be empty' },
  too_long: { zh: '超出允许的长度', en: 'This value is too long' },
  combining_marks: { zh: '叠加符号过多', en: 'Too many combining marks' },
  no_letter_or_number: { zh: '须至少包含一个字母或数字', en: 'Include at least one letter or number' },
  mixed_script: { zh: '不能混用拉丁、希腊和西里尔字母', en: 'Do not mix Latin, Greek, and Cyrillic letters' },
  not_version: { zh: '版本已失效，请重新载入', en: 'This version is no longer valid. Reload and try again.' },
  required: { zh: '缺少这一项', en: 'This field is required' },
  not_object: { zh: '请求格式不正确', en: 'The request is not valid' },
}

const { isZh } = useLocale()
const t = computed(() => (isZh.value ? TEXT_ZH : TEXT_EN))

const phase = ref<Phase>('loading')
const orgId = ref('')
const name = ref('')
const shortName = ref('')
const version = ref(0)
const suggestedName = ref<string | null>(null)
const nameIssue = ref('')
const shortNameIssue = ref('')
const formIssue = ref('')
const saved = ref(false)
const conflict = ref(false)
const saving = ref(false)
const retryAction = ref<RetryAction | null>(null)
const copyState = ref<CopyState>('')

let mounted = true
let actionGeneration = 0

function copyIsAvailable(): boolean {
  try {
    return canCopyText()
  } catch {
    return false
  }
}

const copyAvailable = copyIsAvailable()

const suggestion = computed(() => {
  const value = suggestedName.value?.trim() ?? ''
  return value.length > 0 ? value : ''
})
const trimmedName = computed(() => name.value.trim())
const trimmedShort = computed(() => shortName.value.trim())
const previewText = computed(() => trimmedShort.value || trimmedName.value)
const previewTitle = computed(() => trimmedName.value || previewText.value)

function issueText(field: 'name' | 'shortName' | 'form', reason: string): string {
  const zh = isZh.value
  if (field === 'name' && reason === 'empty') return zh ? '请填写企业全称' : 'Enter the full enterprise name'
  if (field === 'shortName' && reason === 'empty') return zh ? '企业简称不能为空' : 'The short name cannot be empty'
  if ((field === 'name' || field === 'shortName') && reason === 'too_long') {
    const max = field === 'name' ? ORG_PROFILE_NAME_MAX_CODE_POINTS : ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS
    if (field === 'name') return zh ? `企业全称最多 ${max} 个字符` : `The full name is at most ${max} characters`
    return zh ? `企业简称最多 ${max} 个字符` : `The short name is at most ${max} characters`
  }
  const known = REASON_COPY[reason]
  if (known) return zh ? known.zh : known.en
  if (field === 'form') return zh ? '企业信息未能保存，请检查后重试' : 'The enterprise profile could not be saved. Check it and try again.'
  return zh ? '未能保存，请修改后重试' : 'This value was not accepted. Change it and try again.'
}

const nameError = computed(() => (nameIssue.value ? issueText('name', nameIssue.value) : ''))
const shortNameError = computed(() => (shortNameIssue.value ? issueText('shortName', shortNameIssue.value) : ''))
const formError = computed(() => (formIssue.value ? issueText('form', formIssue.value) : ''))
const copyNote = computed(() => {
  if (copyState.value === 'copied') return t.value.copied
  if (copyState.value === 'failed') return t.value.copyFailed
  return ''
})

function clearIssues(): void {
  nameIssue.value = ''
  shortNameIssue.value = ''
  formIssue.value = ''
}

function onNameInput(): void {
  nameIssue.value = ''
  saved.value = false
}

function onShortNameInput(): void {
  shortNameIssue.value = ''
  saved.value = false
}

function applyProfile(profile: OrgProfileRecord): void {
  orgId.value = profile.orgId
  name.value = profile.name ?? ''
  shortName.value = profile.shortName ?? ''
  version.value = profile.version
  const offered = profile.suggestedName?.trim() ?? ''
  suggestedName.value = offered.length > 0 ? offered : null
}

function applyLoadFailure(failure: OrgProfileFailure): void {
  if (failure.kind === 'unavailable' || failure.kind === 'network') {
    retryAction.value = 'load'
    if (phase.value === 'ready') return
    phase.value = 'unavailable'
    return
  }
  retryAction.value = null
  conflict.value = false
  if (failure.kind === 'session_org_required') {
    phase.value = 'session-org-required'
    return
  }
  if (failure.kind === 'forbidden') {
    phase.value = 'forbidden'
    return
  }
  if (failure.kind === 'unauthenticated') {
    phase.value = 'unauthenticated'
    return
  }
  phase.value = 'unavailable'
}

function applySaveFailure(failure: OrgProfileFailure): void {
  saved.value = false
  if (failure.kind === 'version_conflict') {
    conflict.value = true
    retryAction.value = null
    return
  }
  conflict.value = false
  if (failure.kind === 'invalid') {
    retryAction.value = null
    clearIssues()
    if (failure.field === 'name') nameIssue.value = failure.reason || 'unknown'
    else if (failure.field === 'shortName') shortNameIssue.value = failure.reason || 'unknown'
    else formIssue.value = failure.reason || 'unknown'
    return
  }
  clearIssues()
  if (failure.kind === 'session_org_required') {
    phase.value = 'session-org-required'
    return
  }
  if (failure.kind === 'forbidden') {
    phase.value = 'forbidden'
    return
  }
  if (failure.kind === 'unauthenticated') {
    phase.value = 'unauthenticated'
    return
  }
  retryAction.value = 'save'
}

async function load(): Promise<void> {
  const generation = ++actionGeneration
  saving.value = false
  if (phase.value !== 'ready') phase.value = 'loading'
  const result = await loadOrgProfile()
  if (!mounted || generation !== actionGeneration) return
  if (!result.ok) {
    applyLoadFailure(result.failure)
    return
  }
  applyProfile(result.profile)
  clearIssues()
  phase.value = 'ready'
  conflict.value = false
  retryAction.value = null
  saved.value = false
  copyState.value = ''
}

async function save(): Promise<void> {
  if (saving.value || phase.value !== 'ready') return
  saved.value = false
  conflict.value = false
  retryAction.value = null
  const issues = orgProfileClientIssues(name.value, shortName.value)
  clearIssues()
  for (const issue of issues) {
    if (issue.field === 'name') nameIssue.value = issue.reason
    if (issue.field === 'shortName') shortNameIssue.value = issue.reason
  }
  if (issues.length > 0) return
  const generation = ++actionGeneration
  saving.value = true
  const result = await saveOrgProfile({
    name: name.value,
    shortName: shortName.value,
    expectedVersion: version.value,
  })
  if (!mounted || generation !== actionGeneration) return
  saving.value = false
  if (result.ok) {
    orgId.value = result.saved.orgId
    name.value = result.saved.name
    shortName.value = result.saved.shortName ?? ''
    version.value = result.saved.version
    clearIssues()
    conflict.value = false
    retryAction.value = null
    saved.value = true
    return
  }
  applySaveFailure(result.failure)
}

function reload(): void {
  void load()
}

function retry(): void {
  if (retryAction.value === 'save') {
    void save()
    return
  }
  void load()
}

function applySuggestion(): void {
  if (!suggestion.value || saving.value) return
  name.value = suggestion.value
  nameIssue.value = ''
  saved.value = false
}

async function copyOrgId(): Promise<void> {
  try {
    copyState.value = (await copyText(orgId.value)) ? 'copied' : 'failed'
  } catch {
    copyState.value = 'failed'
  }
}

onMounted(() => {
  void load()
})

onBeforeUnmount(() => {
  mounted = false
  actionGeneration += 1
})
</script>

<style scoped>
.org-profile {
  max-width: var(--ms-page-narrow);
  margin: 0 auto;
  padding: var(--ms-space-5);
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-4);
  color: var(--ms-text-1);
}

.org-profile__header h1 {
  margin: 0;
  font-size: var(--ms-font-size-page-title);
  font-weight: var(--ms-font-weight-title);
}

.org-profile__header p,
.org-profile__hint {
  margin: 0;
  color: var(--ms-text-2);
}

.org-profile__form,
.org-profile__org,
.org-profile__notice,
.org-profile__preview {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--ms-space-2);
}

.org-profile__form,
.org-profile__notice {
  padding: var(--ms-space-4);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-md);
  background: var(--ms-bg-card);
}

.org-profile__label {
  font-weight: var(--ms-font-weight-title);
}

.org-profile__org-id,
.org-profile__corner-text {
  color: var(--ms-text-1);
}

.org-profile__corner {
  display: block;
  max-width: 9rem;
  min-width: 0;
}

.org-profile__corner-text {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.org-profile__input {
  width: 100%;
  box-sizing: border-box;
  padding: var(--ms-space-2) var(--ms-space-3);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
}

.org-profile__button {
  border: 1px solid var(--ms-color-primary);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-color-primary);
  color: var(--ms-bg-card);
  padding: var(--ms-space-2) var(--ms-space-4);
  font: inherit;
  cursor: pointer;
}

.org-profile__button--secondary {
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  border-color: var(--ms-border);
}

.org-profile__button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.org-profile__error {
  margin: 0;
  color: var(--ms-color-danger);
}

.org-profile__ok {
  margin: 0;
  color: var(--ms-color-success);
}
</style>
