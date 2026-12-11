<template>
  <section class="org-profile" data-testid="org-profile-page">
    <header class="org-profile__header">
      <h1>{{ t.title }}</h1>
      <p>{{ t.subtitle }}</p>
    </header>

    <p
      v-if="sessionSwitching"
      class="org-profile__status"
      role="status"
      data-testid="org-profile-session-changed"
    >
      {{ t.sessionSwitching }}
    </p>
    <p
      v-else-if="sessionChanged"
      class="org-profile__status"
      role="status"
      data-testid="org-profile-session-changed"
    >
      {{ t.sessionChanged }}
    </p>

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
      <button
        class="org-profile__button org-profile__button--secondary"
        type="button"
        data-testid="org-profile-retry"
        :disabled="actionsDisabled"
        @click="retry"
      >
        {{ t.retry }}
      </button>
    </div>

    <div v-else class="org-profile__ready">
      <p v-if="serverNowText" class="org-profile__notice" data-testid="org-profile-server-changed" role="status">
        <bdi dir="auto">{{ serverNowText }}</bdi>
      </p>
    <form class="org-profile__form" data-testid="org-profile-form" @submit.prevent="save">
      <div class="org-profile__org">
        <span class="org-profile__label">{{ t.orgIdLabel }}</span>
        <div class="org-profile__org-row" data-testid="org-profile-org-row">
          <bdi dir="auto" class="org-profile__org-id" data-testid="org-profile-org-id">{{ orgId }}</bdi>
          <button
            v-if="copyAvailable"
            class="org-profile__button org-profile__button--secondary org-profile__copy"
            type="button"
            data-testid="org-profile-copy"
            @click="copyOrgId"
          >
            {{ t.copy }}
          </button>
        </div>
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
        :readonly="fieldsLocked"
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
        :readonly="fieldsLocked"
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
        <span class="org-profile__chip">
          <bdi
            v-if="previewText"
            dir="auto"
            class="org-profile__chip-text"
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
        :disabled="actionsDisabled"
        @click="applySuggestion"
      >
        {{ t.fillSuggestion }}
      </button>

      <p v-if="saved" class="org-profile__ok" data-testid="org-profile-saved" role="status">{{ t.saved }}</p>
      <p v-if="laterEdits" class="org-profile__notice" data-testid="org-profile-later-edits" role="status">{{ t.laterEdits }}</p>

      <div v-if="conflict" class="org-profile__notice" data-testid="org-profile-conflict" role="alert">
        <p>{{ t.versionConflict }}</p>
        <button
          class="org-profile__button org-profile__button--secondary"
          type="button"
          data-testid="org-profile-reload"
          :disabled="actionsDisabled"
          @click="reload"
        >
          {{ t.reload }}
        </button>
      </div>

      <p v-if="formError" class="org-profile__error" data-testid="org-profile-form-error" role="alert">{{ formError }}</p>

      <div v-if="retryAction" class="org-profile__notice" data-testid="org-profile-retryable" role="alert">
        <p>{{ t.tryLater }}</p>
        <button
          class="org-profile__button org-profile__button--secondary"
          type="button"
          data-testid="org-profile-retry"
          :disabled="actionsDisabled"
          @click="retry"
        >
          {{ t.retry }}
        </button>
      </div>

      <button class="org-profile__button" type="submit" data-testid="org-profile-save" :disabled="actionsDisabled || logoNeedsReload">
        {{ writing ? t.saving : t.save }}
      </button>
    </form>
    <OrgLogoEditor
      :key="orgId"
      :src="selectedLogo ?? storedLogo"
      :pending="selectedLogo !== null"
      :has-saved="storedLogo !== null"
      :profile-exists="version > 0"
      :disabled="actionsDisabled || conflict || !!retryAction || logoNeedsReload"
      :is-zh="isZh"
      :message="logoMessage"
      :error="logoError"
      @select="selectLogo"
      @save="saveSelectedLogo"
      @remove="writeLogo(null)"
    />
    <button v-if="logoNeedsReload" class="org-profile__button org-profile__button--secondary" type="button" data-testid="org-logo-reload" :disabled="actionsDisabled" @click="reload">
      {{ t.reload }}
    </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue'
import { TOKEN_KEYS, onAuthPrincipalChange, readAuthSessionSignature, readStoredToken } from '../composables/authPrincipal'
import OrgLogoEditor from '../components/OrgLogoEditor.vue'
import { prepareOrgLogo } from '../utils/orgLogo'
import { EXPLICIT_SESSION_ORG_KEY } from '../utils/explicitSessionOrg'
import { useLocale } from '../composables/useLocale'
import {
  loadOrgProfile,
  orgProfileClientIssues,
  orgProfileIssueText,
  preparedOrgProfileWrite,
  saveOrgProfile,
  writeOrgLogo,
  type OrgProfileFailure,
  type OrgProfileRecord,
} from '../composables/orgProfileAdmin'
import { shellOrgProfilesRefreshKey } from '../composables/useShellOrgSwitcher'
import { canCopyText, copyText } from '../utils/clipboard'

type Phase = 'loading' | 'ready' | 'forbidden' | 'session-org-required' | 'unauthenticated' | 'unavailable'
type RetryAction = 'load' | 'reconcile'
type Activity = 'idle' | 'read' | 'write'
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
  laterEdits: string
  versionConflict: string
  reload: string
  sessionChanged: string
  sessionSwitching: string
}

const TEXT_ZH: Text = {
  title: '企业信息',
  subtitle: '设置当前企业在平台上显示的名称和 Logo。',
  loading: '正在加载企业信息…',
  forbidden: '你没有查看或编辑企业信息的权限，请联系平台管理员。',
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
  laterEdits: '上次的保存已生效；你之后的修改尚未保存',
  versionConflict: '已被他人修改。重新载入会用服务器上的内容替换你当前的修改',
  reload: '重新载入',
  sessionChanged: '登录状态或企业已变化，已重新载入',
  sessionSwitching: '登录状态或企业已变化，正在重新载入',
}

const TEXT_EN: Text = {
  title: 'Enterprise Profile',
  subtitle: 'Edit the name and logo shown for this enterprise.',
  loading: 'Loading the enterprise profile…',
  forbidden: 'You do not have permission to view or edit the enterprise profile. Contact a platform administrator.',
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
  laterEdits: 'The last save is already stored. Your later edits are not saved yet.',
  versionConflict: 'Someone else has changed this. Reloading replaces your edits with the copy on the server.',
  reload: 'Reload',
  sessionChanged: 'Your sign-in or enterprise changed, so this page was reloaded.',
  sessionSwitching: 'Your sign-in or enterprise changed. Reloading.',
}

const { isZh } = useLocale()
const refreshShellProfiles = inject(shellOrgProfilesRefreshKey, null)
const t = computed(() => (isZh.value ? TEXT_ZH : TEXT_EN))

const phase = ref<Phase>('loading')
const orgId = ref('')
const name = ref('')
const shortName = ref('')
const version = ref(0)
const storedLogo = ref<string | null>(null)
const selectedLogo = ref<string | null>(null)
const logoNeedsReload = ref(false)
const logoStatus = ref<'' | 'preparing' | 'saved' | 'removed' | 'invalid' | 'size' | 'unknown'>('')
let selectionId = 0
const logoMessage = computed(() => {
  if (logoStatus.value === 'preparing') return isZh.value ? '正在准备预览…' : 'Preparing preview…'
  if (logoStatus.value === 'saved') return isZh.value ? 'Logo 已保存' : 'Logo saved'
  if (logoStatus.value === 'removed') return isZh.value ? 'Logo 已移除' : 'Logo removed'
  return ''
})
const logoError = computed(() => {
  if (logoStatus.value === 'invalid') return isZh.value ? '请选择有效的 PNG 或 JPEG 图片，短边至少 16 像素。' : 'Choose a valid PNG or JPEG at least 16 pixels on each side.'
  if (logoStatus.value === 'size') return isZh.value ? '图片过大，请选择较小的文件。' : 'The image is too large. Choose a smaller file.'
  if (logoStatus.value === 'unknown') return isZh.value ? '未能确认修改结果。重新载入会用服务器内容替换当前编辑。' : 'Could not confirm the change. Reload to replace your edits with the server copy.'
  return ''
})
const suggestedName = ref<string | null>(null)
const nameIssue = ref('')
const shortNameIssue = ref('')
const formIssue = ref('')
const saved = ref(false)
const laterEdits = ref(false)
const conflict = ref(false)
const serverNow = ref<{ full: string; short: string } | null>(null)
const sessionChanged = ref(false)
const sessionSwitching = ref(false)
const reconciling = ref(false)
const activity = ref<Activity>('idle')
const retryAction = ref<RetryAction | null>(null)
const copyState = ref<CopyState>('')

let mounted = true
/** Signature of the session that produced the draft now on screen. */
type DraftSession = { signature: string; authorization: string | null }
let boundSession: DraftSession | null = null
// The switch marker may be observed before its new token is ready. Keep observing even
// after the old draft is gone, so publishing the complete session starts a fresh read.
let lastLoadSignature: string | null = null
/** Bumped when a session change voids every request already in flight. */
let voidEpoch = 0
/** Normalized name and short name of the write whose result is still unknown. */
let pendingSubmission: { name: string; shortName: string | null } | null = null

const busy = computed(() => activity.value !== 'idle')
const writing = computed(() => activity.value === 'write')
const actionsDisabled = computed(() => busy.value || sessionSwitching.value)
const fieldsLocked = computed(() => writing.value || reconciling.value || sessionSwitching.value)
const serverNowText = computed(() => {
  const current = serverNow.value
  if (!current) return ''
  return isZh.value
    ? `服务器上的当前内容：全称 ${current.full}，简称 ${current.short}`
    : `Current profile on the server: full name ${current.full}, short name ${current.short}`
})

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
  return orgProfileIssueText(field, reason, isZh.value)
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

function isAuthTokenStorageKey(key: string | null): boolean {
  return key === null || (TOKEN_KEYS as readonly string[]).includes(key)
}

/** True only while the draft still belongs to the session that loaded it. Checked again before PUT. */
function draftStillBound(): boolean {
  return boundSession !== null && readAuthSessionSignature() === boundSession.signature
}

function terminalKind(kind: OrgProfileFailure['kind']): boolean {
  return kind === 'forbidden' || kind === 'session_org_required' || kind === 'unauthenticated'
}

function noteSessionMaybeChanged(): void {
  if (!mounted) return
  const observed = boundSession?.signature ?? lastLoadSignature
  if (observed === null || readAuthSessionSignature() === observed) return
  voidDraftForSessionChange()
}

/** Drop the draft now, even while a request is still running. Its result is not applied. */
function voidDraftForSessionChange(): void {
  voidEpoch += 1
  sessionSwitching.value = true
  boundSession = null
  clearDisplayedDraft()
  if (activity.value === 'idle') void load({ session: true })
}

function onStorage(event: StorageEvent): void {
  if (event.storageArea && event.storageArea !== localStorage) return
  if (event.key !== EXPLICIT_SESSION_ORG_KEY && !isAuthTokenStorageKey(event.key)) return
  noteSessionMaybeChanged()
}

// The principal notification runs before this tab writes the new token.
// Read the signature on a microtask, once that write has finished.
const stopPrincipal = onAuthPrincipalChange(() => {
  queueMicrotask(noteSessionMaybeChanged)
})
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

function applyProfile(profile: OrgProfileRecord): void {
  resetLogo(profile.logo)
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
  laterEdits.value = false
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
  retryAction.value = null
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
  // The write may already have been stored. Retry reads it back; it does not send the body again.
  retryAction.value = 'reconcile'
}

function finishRequest(kind: Activity): void {
  if (activity.value === kind) activity.value = 'idle'
}

function requestWasVoided(epoch: number, signature: string): boolean {
  return !mounted || epoch !== voidEpoch || readAuthSessionSignature() !== signature
}

// Pin both the draft's epoch and the actual Authorization header, including at the fetch boundary.
function checkRequestSession(session: DraftSession, epoch: number): (headers: Headers) => void {
  return headers => {
    if (requestWasVoided(epoch, session.signature) || headers.get('authorization') !== session.authorization) {
      throw new Error('Organization session changed')
    }
  }
}

function settleVoidedRequest(): void {
  if (!mounted || activity.value !== 'idle') return
  void load({ session: true })
}

function bindDisplayed(session: DraftSession, sessionReload: boolean, failure: OrgProfileFailure | null): void {
  const displayed = failure === null || terminalKind(failure.kind)
  if (!displayed) {
    if (sessionReload) sessionChanged.value = false
    return
  }
  boundSession = session
  sessionChanged.value = sessionReload
}

function clearDisplayedDraft(): void {
  resetLogo(null)
  orgId.value = ''
  name.value = ''
  shortName.value = ''
  suggestedName.value = null
  saved.value = false
  laterEdits.value = false
  conflict.value = false
  serverNow.value = null
  retryAction.value = null
  copyState.value = ''
  clearIssues()
}

function blankLabel(value: string | null): string {
  return value && value.length > 0 ? value : (isZh.value ? '无' : 'none')
}

async function load(options?: { session?: boolean }): Promise<void> {
  if (!mounted || activity.value !== 'idle') return
  const signature = readAuthSessionSignature()
  lastLoadSignature = signature
  const token = readStoredToken()?.trim()
  const session = { signature, authorization: token ? 'Bearer ' + token : null }
  const sessionReload = options?.session === true || (boundSession !== null && signature !== boundSession.signature)
  const refreshLogoAfterRead = logoNeedsReload.value
  const epoch = voidEpoch
  activity.value = 'read'
  if (sessionReload) {
    boundSession = null
    sessionChanged.value = false
    pendingSubmission = null
    clearDisplayedDraft()
    phase.value = 'loading'
    sessionSwitching.value = true
  } else if (phase.value !== 'ready') {
    phase.value = 'loading'
  }
  if (signature === 'invalid') {
    finishRequest('read')
    sessionSwitching.value = false
    applyLoadFailure({ kind: 'unavailable' })
    return
  }
  const result = await loadOrgProfile(checkRequestSession(session, epoch))
  finishRequest('read')
  if (requestWasVoided(epoch, signature)) {
    settleVoidedRequest()
    return
  }
  sessionSwitching.value = false
  if (!result.ok) {
    applyLoadFailure(result.failure)
    bindDisplayed(session, sessionReload, result.failure)
    return
  }
  applyProfile(result.profile)
  clearIssues()
  phase.value = 'ready'
  conflict.value = false
  serverNow.value = null
  retryAction.value = null
  saved.value = false
  laterEdits.value = false
  copyState.value = ''
  bindDisplayed(session, sessionReload, null)
  if (refreshLogoAfterRead) refreshShellProfiles?.()
}

async function save(): Promise<void> {
  if (logoNeedsReload.value) return
  if (!mounted || activity.value !== 'idle' || phase.value !== 'ready' || sessionSwitching.value) return
  if (retryAction.value === 'reconcile') {
    await reconcile()
    return
  }
  const session = boundSession
  if (!session || !draftStillBound()) {
    await load({ session: true })
    return
  }
  // 从这里到 apiFetch 读取 token 之间不得引入 await。
  saved.value = false
  serverNow.value = null
  retryAction.value = null
  const issues = orgProfileClientIssues(name.value, shortName.value)
  clearIssues()
  for (const issue of issues) {
    if (issue.field === 'name') nameIssue.value = issue.reason
    if (issue.field === 'shortName') shortNameIssue.value = issue.reason
  }
  if (issues.length > 0) return
  const signature = session.signature
  const epoch = voidEpoch
  pendingSubmission = preparedOrgProfileWrite(name.value, shortName.value)
  activity.value = 'write'
  const result = await saveOrgProfile({
    name: name.value,
    shortName: shortName.value,
    expectedVersion: version.value,
  }, checkRequestSession(session, epoch))
  finishRequest('write')
  if (requestWasVoided(epoch, signature)) {
    settleVoidedRequest()
    return
  }
  if (result.ok) {
    orgId.value = result.saved.orgId
    name.value = result.saved.name
    shortName.value = result.saved.shortName ?? ''
    version.value = result.saved.version
    clearIssues()
    conflict.value = false
    serverNow.value = null
    retryAction.value = null
    pendingSubmission = null
    laterEdits.value = false
    saved.value = true
    refreshShellProfiles?.()
    return
  }
  if (result.failure.kind !== 'unavailable' && result.failure.kind !== 'network') pendingSubmission = null
  applySaveFailure(result.failure)
}

/**
 * After an ambiguous write, read the profile and compare it with the values
 * that were submitted. A match fills the form from the server. A difference
 * keeps the admin's draft and shows the server copy above the form.
 * This never sends another PUT.
 */
async function reconcile(): Promise<void> {
  if (!mounted || activity.value !== 'idle' || phase.value !== 'ready' || sessionSwitching.value) return
  const session = boundSession
  if (!session || !draftStillBound()) {
    await load({ session: true })
    return
  }
  const submitted = pendingSubmission ?? preparedOrgProfileWrite(name.value, shortName.value)
  const signature = session.signature
  const epoch = voidEpoch
  reconciling.value = true
  activity.value = 'read'
  const result = await loadOrgProfile(checkRequestSession(session, epoch))
  reconciling.value = false
  finishRequest('read')
  if (requestWasVoided(epoch, signature)) {
    settleVoidedRequest()
    return
  }
  if (!result.ok) {
    if (terminalKind(result.failure.kind)) {
      pendingSubmission = null
      retryAction.value = null
      applyLoadFailure(result.failure)
      bindDisplayed(session, false, result.failure)
      return
    }
    retryAction.value = 'reconcile'
    return
  }
  const same = result.profile.name === submitted.name && result.profile.shortName === submitted.shortName
  storedLogo.value = result.profile.logo
  orgId.value = result.profile.orgId
  version.value = result.profile.version
  clearIssues()
  conflict.value = false
  retryAction.value = null
  pendingSubmission = null
  serverNow.value = null
  if (same) {
    refreshShellProfiles?.()
    const current = preparedOrgProfileWrite(name.value, shortName.value)
    const draftMatchesSubmission = current.name === submitted.name && current.shortName === submitted.shortName
    if (draftMatchesSubmission) {
      name.value = result.profile.name ?? ''
      shortName.value = result.profile.shortName ?? ''
      const offered = result.profile.suggestedName?.trim() ?? ''
      suggestedName.value = offered.length > 0 ? offered : null
      laterEdits.value = false
      saved.value = true
      return
    }
    saved.value = false
    laterEdits.value = true
    return
  }
  saved.value = false
  laterEdits.value = false
  serverNow.value = {
    full: blankLabel(result.profile.name),
    short: blankLabel(result.profile.shortName),
  }
}

function reload(): void {
  if (activity.value !== 'idle' || sessionSwitching.value) return
  const session = boundSession !== null && readAuthSessionSignature() !== boundSession.signature
  void load({ session })
}

function resetLogo(value: string | null): void {
  selectionId++
  storedLogo.value = value
  selectedLogo.value = null
  logoNeedsReload.value = false
  logoStatus.value = ''
}

async function selectLogo(file: File): Promise<void> {
  const session = boundSession
  if (!session || !draftStillBound()) {
    noteSessionMaybeChanged()
    return
  }
  if (version.value < 1 || actionsDisabled.value || conflict.value || retryAction.value || logoNeedsReload.value) return
  const id = ++selectionId
  const epoch = voidEpoch
  const signature = session.signature
  const valid = () => id === selectionId && !requestWasVoided(epoch, signature)
  selectedLogo.value = null
  logoStatus.value = 'preparing'
  try {
    const prepared = await prepareOrgLogo(file)
    if (!valid()) return
    selectedLogo.value = prepared
    logoStatus.value = ''
  } catch (error) {
    if (valid()) logoStatus.value = error instanceof Error && error.message === 'image_too_large' ? 'size' : 'invalid'
  }
}

function saveSelectedLogo(): void {
  if (selectedLogo.value !== null) void writeLogo(selectedLogo.value)
}

async function writeLogo(value: string | null): Promise<void> {
  if (!mounted || phase.value !== 'ready' || actionsDisabled.value || conflict.value || retryAction.value || logoNeedsReload.value) return
  const session = boundSession
  if (!session || !draftStillBound()) {
    await load({ session: true })
    return
  }
  if (version.value === 0 || (value === null && storedLogo.value === null)) return
  const epoch = voidEpoch
  const signature = session.signature
  if (!session.authorization || signature === 'invalid') {
    await load({ session: true })
    return
  }
  const target = orgId.value
  // Cancel any file preparation that was pending when Remove was pressed.
  selectionId++
  logoStatus.value = ''
  activity.value = 'write'
  const result = await writeOrgLogo(value, version.value, checkRequestSession(session, epoch))
  finishRequest('write')
  if (requestWasVoided(epoch, signature)) {
    settleVoidedRequest()
    return
  }
  if (result.ok && result.orgId === target) {
    resetLogo(result.logo)
    version.value = result.version
    logoStatus.value = value === null ? 'removed' : 'saved'
    refreshShellProfiles?.()
    return
  }
  if (!result.ok) {
    if (result.failure.kind === 'version_conflict') {
      conflict.value = true
      return
    }
    if (terminalKind(result.failure.kind)) {
      applyLoadFailure(result.failure)
      return
    }
    if (result.failure.kind === 'invalid') {
      logoStatus.value = 'invalid'
      return
    }
  }
  // A lost reply can follow a committed write. The next action must read rather than resend it.
  logoStatus.value = 'unknown'
  logoNeedsReload.value = true
}

function retry(): void {
  if (activity.value !== 'idle') return
  if (retryAction.value === 'reconcile') {
    void reconcile()
    return
  }
  void load()
}

function applySuggestion(): void {
  if (!suggestion.value || activity.value !== 'idle') return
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
  stopPrincipal()
  if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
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
.org-profile__hint,
.org-profile__status {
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

.org-profile__ready {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--ms-space-4);
  width: 100%;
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

.org-profile__org-row {
  display: flex;
  align-items: center;
  gap: var(--ms-space-3);
  width: 100%;
}

.org-profile__org-id {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ms-text-1);
}

.org-profile__copy {
  margin-left: auto;
  flex: none;
}

.org-profile__chip {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  max-width: 9rem;
  height: 1.75rem;
  padding: 0 var(--ms-space-3);
  border: 1px solid var(--ms-border);
  border-radius: 999px;
  background: var(--ms-bg-page);
  color: var(--ms-text-1);
}

.org-profile__chip-text {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.25rem;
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
