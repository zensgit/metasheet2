<template>
  <div v-if="visible" class="meta-form-share__overlay" @click.self="$emit('close')">
    <div class="meta-form-share">
      <div class="meta-form-share__header">
        <h4 class="meta-form-share__title">{{ f('title') }}</h4>
        <MtIconButton class="meta-form-share__close" @click="$emit('close')">&times;</MtIconButton>
      </div>

      <div class="meta-form-share__body">
        <div v-if="error" class="meta-form-share__error" role="alert">{{ error }}</div>
        <div v-if="loading" class="meta-form-share__empty">{{ f('state.loading') }}</div>

        <template v-else>
          <p v-if="lockedHint" class="meta-form-share__hint" data-form-share-locked="true">{{ lockedHint }}</p>
          <p v-if="unsupportedFieldNames?.length" class="meta-form-share__hint" data-form-share-unsupported>{{ f('unsupportedFields') }}{{ unsupportedFieldNames.join(isZh ? '、' : ', ') }}</p>
          <div class="meta-form-share__toggle-row">
            <label class="meta-form-share__toggle">
              <input
                type="checkbox"
                :checked="config?.enabled"
                data-form-share-toggle="true"
                :disabled="!!lockedHint"
                @change="onToggleEnabled"
              />
              <span>{{ config?.enabled ? f('toggle.enabled') : f('toggle.disabled') }}</span>
            </label>
            <span
              class="meta-form-share__status"
              :data-status="config?.status ?? 'disabled'"
            >
              {{ statusLabel }}
            </span>
          </div>

          <template v-if="config?.enabled && config.publicToken">
            <div class="meta-form-share__auth-section">
              <label class="meta-form-share__label" for="meta-form-share-access-mode">{{ f('access.label') }}</label>
              <select
                id="meta-form-share-access-mode"
                class="meta-form-share__input"
                :value="config.accessMode"
                data-form-share-access-mode="true"
                :disabled="writeBlocked"
                @change="onAccessModeChange"
              >
                <option value="public">{{ f('access.option.public') }}</option>
                <option value="dingtalk">{{ f('access.option.dingtalk') }}</option>
                <option value="dingtalk_granted">{{ f('access.option.dingtalkGranted') }}</option>
              </select>
              <p class="meta-form-share__hint">{{ accessModeHint }}</p>
              <div
                class="meta-form-share__audience-card"
                data-form-share-audience-rule="true"
                :data-access-mode="config.accessMode"
                :data-has-local-allowlist="hasLocalAllowlist ? 'true' : 'false'"
              >
                <strong>{{ audienceRule.title }}</strong>
                <span>{{ audienceRule.description }}</span>
              </div>
            </div>

            <div v-if="showAllowlistSection" class="meta-form-share__allowlist-section">
              <div class="meta-form-share__allowlist-header">
                <div>
                  <label class="meta-form-share__label" :for="lockedHint ? undefined : 'meta-form-share-allowlist-search'">{{ f('allowlist.label') }}</label>
                  <p class="meta-form-share__hint">
                    {{ f('allowlist.hint') }}
                  </p>
                  <p
                    class="meta-form-share__allowlist-summary"
                    data-form-share-allowlist-summary="true"
                    :data-user-count="allowedUserCount"
                    :data-member-group-count="allowedMemberGroupCount"
                  >
                    {{ allowlistAudienceSummary }}
                  </p>
                </div>
              </div>

              <input
                v-if="!lockedHint"
                id="meta-form-share-allowlist-search"
                v-model.trim="candidateQuery"
                class="meta-form-share__input"
                type="search"
                :placeholder="f('allowlist.searchPlaceholder')"
                data-form-share-allowlist-search="true"
                :disabled="busy"
              />

              <div class="meta-form-share__allowlist-subsection">
                <label class="meta-form-share__label">{{ f('allowlist.users') }}</label>
                <div v-if="allowedUsers.length > 0" class="meta-form-share__chip-list">
                  <span
                    v-for="user in allowedUsers"
                    :key="`user:${user.subjectId}`"
                    class="meta-form-share__chip"
                    :data-inactive="user.isActive ? 'false' : 'true'"
                  >
                    <span class="meta-form-share__chip-text">
                      {{ user.label }}
                      <span v-if="user.subtitle" class="meta-form-share__chip-subtitle">{{ user.subtitle }}</span>
                      <span v-if="!user.isActive" class="meta-form-share__chip-subtitle">{{ f('allowlist.inactiveUser') }}</span>
                      <span
                        v-if="subjectDingTalkStatus(user)"
                        class="meta-form-share__chip-subtitle"
                        :data-form-share-dingtalk-status="subjectDingTalkStatus(user)"
                      >
                        {{ subjectDingTalkStatus(user) }}
                      </span>
                    </span>
                    <button
                      class="meta-form-share__chip-remove"
                      type="button"
                      :disabled="writeBlocked"
                      :data-form-share-remove-user="user.subjectId"
                      @click="void removeAllowedSubject('user', user.subjectId)"
                    >
                      {{ m('action.remove') }}
                    </button>
                  </span>
                </div>
                <div v-else class="meta-form-share__empty">
                  {{ f(lockedHint ? 'allowlist.userEmptyLocked' : 'allowlist.userEmpty') }}
                </div>
              </div>

              <div class="meta-form-share__allowlist-subsection">
                <label class="meta-form-share__label">{{ f('allowlist.groups') }}</label>
                <div v-if="allowedMemberGroups.length > 0" class="meta-form-share__chip-list">
                  <span
                    v-for="group in allowedMemberGroups"
                    :key="`member-group:${group.subjectId}`"
                    class="meta-form-share__chip"
                    :data-inactive="group.isActive ? 'false' : 'true'"
                  >
                    <span class="meta-form-share__chip-text">
                      {{ group.label }}
                      <span v-if="group.subtitle" class="meta-form-share__chip-subtitle">{{ group.subtitle }}</span>
                      <span
                        v-if="subjectDingTalkStatus(group)"
                        class="meta-form-share__chip-subtitle"
                        :data-form-share-dingtalk-status="subjectDingTalkStatus(group)"
                      >
                        {{ subjectDingTalkStatus(group) }}
                      </span>
                    </span>
                    <button
                      class="meta-form-share__chip-remove"
                      type="button"
                      :disabled="writeBlocked"
                      :data-form-share-remove-group="group.subjectId"
                      @click="void removeAllowedSubject('member-group', group.subjectId)"
                    >
                      {{ m('action.remove') }}
                    </button>
                  </span>
                </div>
                <div v-else class="meta-form-share__empty">
                  {{ f(lockedHint ? 'allowlist.groupEmptyLocked' : 'allowlist.groupEmpty') }}
                </div>
              </div>

              <!-- Read-only (lockedHint): nobody can be added, so no search result and no request to type one. -->
              <div v-if="!lockedHint" class="meta-form-share__allowlist-subsection">
                <label class="meta-form-share__label">{{ f('candidate.addSection') }}</label>
                <div v-if="candidatesLoading" class="meta-form-share__empty">{{ f('candidate.loading') }}</div>
                <!-- #5795: a term-less candidate call answers `requiresQuery` + no items (the endpoint no
                     longer lists the roster). That is a prompt, not an empty result. -->
                <div
                  v-else-if="candidatesRequireQuery"
                  class="meta-form-share__empty"
                  data-form-share-candidates-search-required="true"
                >{{ f('candidate.typeToSearch') }}</div>
                <div v-else-if="filteredCandidates.length === 0" class="meta-form-share__empty">{{ f('candidate.empty') }}</div>
                <div v-else class="meta-form-share__candidate-list">
                  <button
                    v-for="candidate in filteredCandidates"
                    :key="`${candidate.subjectType}:${candidate.subjectId}`"
                    class="meta-form-share__candidate"
                    type="button"
                    :disabled="writeBlocked || (candidate.subjectType === 'user' && !candidate.isActive)"
                    :data-form-share-add-subject="`${candidate.subjectType}:${candidate.subjectId}`"
                    @click="void addAllowedSubject(candidate)"
                  >
                    <span class="meta-form-share__candidate-title">
                      {{ candidate.label }}
                      <span class="meta-form-share__candidate-badge">
                        {{ candidate.subjectType === 'user' ? f('candidate.user') : f('candidate.memberGroup') }}
                      </span>
                    </span>
                    <span v-if="candidate.subtitle" class="meta-form-share__candidate-subtitle">{{ candidate.subtitle }}</span>
                    <span
                      v-if="subjectDingTalkStatus(candidate)"
                      class="meta-form-share__candidate-subtitle"
                      :data-form-share-dingtalk-status="subjectDingTalkStatus(candidate)"
                    >
                      {{ subjectDingTalkStatus(candidate) }}
                    </span>
                    <span v-if="candidate.subjectType === 'user' && !candidate.isActive" class="meta-form-share__candidate-subtitle">
                      {{ f('candidate.inactiveUser') }}
                    </span>
                  </button>
                </div>
                <div
                  v-if="!candidatesLoading && candidatesHasMore"
                  class="meta-form-share__hint"
                  data-form-share-candidates-truncated="true"
                >{{ f('candidate.refineSearch') }}</div>
              </div>
            </div>

            <div class="meta-form-share__link-section">
              <label class="meta-form-share__label">{{ f('link.label') }}</label>
              <div class="meta-form-share__link-row">
                <input
                  class="meta-form-share__input"
                  type="text"
                  :value="publicLink"
                  readonly
                  data-form-share-link="true"
                />
                <MtButton
                  variant="primary"
                  data-form-share-copy="true"
                  @click="onCopyLink"
                >
                  {{ copied ? f('link.copied') : copyFailed ? f('link.copyFailed') : f('link.copy') }}
                </MtButton>
              </div>
            </div>

            <div class="meta-form-share__actions-row">
              <button
                class="meta-form-share__btn"
                type="button"
                data-form-share-regenerate="true"
                :disabled="writeBlocked"
                @click="onRegenerate"
              >
                {{ f('link.regenerate') }}
              </button>
              <MtButton
                data-form-share-preview="true"
                @click="onPreview"
              >
                {{ f('link.preview') }}
              </MtButton>
            </div>

            <div class="meta-form-share__expiry-section">
              <label class="meta-form-share__label">{{ f('expiry.label') }}</label>
              <div class="meta-form-share__expiry-row">
                <input
                  class="meta-form-share__input"
                  type="date"
                  :value="expiryDateValue"
                  data-form-share-expiry="true"
                  :disabled="!!lockedHint"
                  @change="onExpiryChange"
                />
                <button
                  v-if="config.expiresAt"
                  class="meta-form-share__btn"
                  type="button"
                  data-form-share-clear-expiry="true"
                  :disabled="writeBlocked"
                  @click="onClearExpiry"
                >
                  {{ f('expiry.none') }}
                </button>
              </div>
            </div>
          </template>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { copyText } from '../../utils/clipboard'
import { computed, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { MtButton, MtIconButton } from '../ui'
import type { FormShareConfig, MetaSheetPermissionCandidate } from '../types'
import type { MultitableApiClient } from '../api/client'
import { managerLabel, type MetaManagerLabelKey } from '../utils/meta-manager-labels'
import {
  formShareAccessModeHint,
  formShareAllowlistSummary,
  formShareAudienceRule,
  formShareDingTalkStatusLabel,
  formShareLabel,
  formShareStatusLabel,
  type MetaFormShareLabelKey,
} from '../utils/meta-form-share-labels'

const props = defineProps<{
  sheetId: string
  viewId: string
  visible: boolean
  client?: MultitableApiClient
  // Owner decision 2026-12-24, non-empty: this member may not change the view's shared settings, so enabling the
  // share, its audience, expiry and token are read-only under this text. Reading and copying the link stay.
  lockedHint?: string | null
  /** Fields of this view that the public form has no control for. */
  unsupportedFieldNames?: string[]
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'updated'): void
}>()

const config = ref<FormShareConfig | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const busy = ref(false)
const writeBlocked = computed(() => busy.value || !!props.lockedHint)
const copied = ref(false)
const copyFailed = ref(false)
const candidateQuery = ref('')
const candidates = ref<MetaSheetPermissionCandidate[]>([])
const candidatesLoading = ref(false)
// #5795 candidate response markers: `requiresQuery` = the server refused to list without a search term;
// `hasMore` = the answer was clamped to the server ceiling.
const candidatesRequireQuery = ref(false)
const candidatesHasMore = ref(false)
let candidateTimer: number | null = null
const { isZh } = useLocale()

function f(key: MetaFormShareLabelKey): string {
  return formShareLabel(key, isZh.value)
}

function m(key: MetaManagerLabelKey): string {
  return managerLabel(key, isZh.value)
}

const statusLabel = computed(() => {
  return formShareStatusLabel(config.value?.status, isZh.value)
})

const publicLink = computed(() => {
  if (!config.value?.publicToken) return ''
  return `${window.location.origin}/multitable/public-form/${props.sheetId}/${props.viewId}?publicToken=${config.value.publicToken}`
})

const expiryDateValue = computed(() => {
  if (!config.value?.expiresAt) return ''
  return config.value.expiresAt.substring(0, 10)
})

const showAllowlistSection = computed(() =>
  config.value?.enabled === true
  && config.value.accessMode !== 'public',
)

const accessModeHint = computed(() => {
  return formShareAccessModeHint(config.value?.accessMode, isZh.value)
})

const allowedUsers = computed(() => config.value?.allowedUsers ?? [])
const allowedMemberGroups = computed(() => config.value?.allowedMemberGroups ?? [])
const allowedUserCount = computed(() => config.value?.allowedUserIds?.length ?? allowedUsers.value.length)
const allowedMemberGroupCount = computed(() => config.value?.allowedMemberGroupIds?.length ?? allowedMemberGroups.value.length)
const hasLocalAllowlist = computed(() => allowedUserCount.value > 0 || allowedMemberGroupCount.value > 0)
const audienceRule = computed(() => {
  const mode = config.value?.accessMode ?? 'public'
  return formShareAudienceRule(mode, hasLocalAllowlist.value, isZh.value)
})
const allowlistAudienceSummary = computed(() => {
  return formShareAllowlistSummary(allowedUserCount.value, allowedMemberGroupCount.value, isZh.value)
})
const selectedSubjectKeys = computed(() => new Set([
  ...allowedUsers.value.map((user) => `user:${user.subjectId}`),
  ...allowedMemberGroups.value.map((group) => `member-group:${group.subjectId}`),
]))
const filteredCandidates = computed(() =>
  candidates.value.filter((candidate) => !selectedSubjectKeys.value.has(`${candidate.subjectType}:${candidate.subjectId}`)),
)

function subjectDingTalkStatus(
  subject: Pick<MetaSheetPermissionCandidate, 'subjectType' | 'dingtalkBound' | 'dingtalkGrantEnabled' | 'dingtalkPersonDeliveryAvailable'>,
): string {
  const mode = config.value?.accessMode ?? 'public'
  return formShareDingTalkStatusLabel(subject, mode, isZh.value)
}

async function loadConfig() {
  if (!props.client) return
  loading.value = true
  error.value = null
  try {
    config.value = await props.client.getFormShareConfig(props.sheetId, props.viewId)
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.loadConfig')
  } finally {
    loading.value = false
  }
}

async function loadCandidates() {
  if (!props.client || !props.visible || !showAllowlistSection.value) {
    candidates.value = []
    candidatesRequireQuery.value = false
    candidatesHasMore.value = false
    return
  }
  candidatesLoading.value = true
  try {
    const response = await props.client.listFormShareCandidates(props.sheetId, {
      q: candidateQuery.value,
      limit: 20,
    })
    candidates.value = response.items
    candidatesRequireQuery.value = response.requiresQuery === true
    candidatesHasMore.value = response.hasMore === true
  } catch (err) {
    candidatesRequireQuery.value = false
    candidatesHasMore.value = false
    error.value = err instanceof Error ? err.message : f('error.loadCandidates')
  } finally {
    candidatesLoading.value = false
  }
}

function scheduleCandidateLoad() {
  if (candidateTimer !== null) window.clearTimeout(candidateTimer)
  candidateTimer = window.setTimeout(() => {
    void loadCandidates()
  }, 180)
}

async function persistAllowlist(update: Pick<FormShareConfig, 'allowedUserIds' | 'allowedMemberGroupIds'>) {
  if (!props.client || writeBlocked.value || !config.value) return
  busy.value = true
  error.value = null
  try {
    config.value = await props.client.updateFormShareConfig(props.sheetId, props.viewId, update)
    emit('updated')
    await loadCandidates()
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.updateAllowlist')
  } finally {
    busy.value = false
  }
}

async function addAllowedSubject(candidate: MetaSheetPermissionCandidate) {
  if (!config.value) return
  if (candidate.subjectType === 'member-group') {
    await persistAllowlist({
      allowedUserIds: config.value.allowedUserIds,
      allowedMemberGroupIds: Array.from(new Set([...config.value.allowedMemberGroupIds, candidate.subjectId])),
    })
    return
  }
  await persistAllowlist({
    allowedUserIds: Array.from(new Set([...config.value.allowedUserIds, candidate.subjectId])),
    allowedMemberGroupIds: config.value.allowedMemberGroupIds,
  })
}

async function removeAllowedSubject(subjectType: 'user' | 'member-group', subjectId: string) {
  if (!config.value) return
  if (subjectType === 'member-group') {
    await persistAllowlist({
      allowedUserIds: config.value.allowedUserIds,
      allowedMemberGroupIds: config.value.allowedMemberGroupIds.filter((id) => id !== subjectId),
    })
    return
  }
  await persistAllowlist({
    allowedUserIds: config.value.allowedUserIds.filter((id) => id !== subjectId),
    allowedMemberGroupIds: config.value.allowedMemberGroupIds,
  })
}

async function onToggleEnabled() {
  if (!props.client || writeBlocked.value) return
  busy.value = true
  error.value = null
  try {
    config.value = await props.client.updateFormShareConfig(props.sheetId, props.viewId, {
      enabled: !config.value?.enabled,
    })
    emit('updated')
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.update')
  } finally {
    busy.value = false
  }
}

async function onAccessModeChange(event: Event) {
  if (!props.client || writeBlocked.value || !config.value) return
  const select = event.target as HTMLSelectElement | null
  if (!select) return
  if (
    select.value === 'public'
    && (config.value.allowedUserIds.length > 0 || config.value.allowedMemberGroupIds.length > 0)
  ) {
    error.value = f('error.clearBeforePublic')
    select.value = config.value.accessMode
    return
  }
  busy.value = true
  error.value = null
  try {
    config.value = await props.client.updateFormShareConfig(props.sheetId, props.viewId, {
      accessMode: select.value as FormShareConfig['accessMode'],
    })
    emit('updated')
    await loadCandidates()
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.updateAccessMode')
  } finally {
    busy.value = false
  }
}

async function onRegenerate() {
  if (!props.client || writeBlocked.value) return
  busy.value = true
  error.value = null
  try {
    const result = await props.client.regenerateFormShareToken(props.sheetId, props.viewId)
    if (config.value) {
      config.value = { ...config.value, publicToken: result.publicToken }
    }
    emit('updated')
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.regenerate')
  } finally {
    busy.value = false
  }
}

function onCopyLink() {
  if (!publicLink.value) return
  // The public link is never logged; on failure the button says so and the link stays in the
  // read-only input beside it for a manual copy.
  void copyText(publicLink.value).then((ok) => {
    copied.value = ok
    copyFailed.value = !ok
    setTimeout(() => {
      copied.value = false
      copyFailed.value = false
    }, 2000)
  })
}

function onPreview() {
  if (!publicLink.value) return
  window.open(publicLink.value, '_blank')
}

async function onExpiryChange(event: Event) {
  if (!props.client || writeBlocked.value) return
  const input = event.target as HTMLInputElement
  const dateStr = input.value
  if (!dateStr) return
  busy.value = true
  error.value = null
  try {
    config.value = await props.client.updateFormShareConfig(props.sheetId, props.viewId, {
      expiresAt: new Date(dateStr).toISOString(),
    })
    emit('updated')
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.updateExpiry')
  } finally {
    busy.value = false
  }
}

async function onClearExpiry() {
  if (!props.client || writeBlocked.value) return
  busy.value = true
  error.value = null
  try {
    config.value = await props.client.updateFormShareConfig(props.sheetId, props.viewId, {
      expiresAt: null,
    })
    emit('updated')
  } catch (err) {
    error.value = err instanceof Error ? err.message : f('error.clearExpiry')
  } finally {
    busy.value = false
  }
}

watch(
  () => props.visible,
  (v) => {
    if (v && props.sheetId && props.viewId) {
      void loadConfig()
    }
  },
  { immediate: true },
)

watch(
  () => [props.visible, props.sheetId, config.value?.enabled, config.value?.accessMode] as const,
  ([isVisible]) => {
    if (isVisible && showAllowlistSection.value) {
      void loadCandidates()
    } else {
      candidates.value = []
      candidatesRequireQuery.value = false
      candidatesHasMore.value = false
    }
  },
  { immediate: true },
)

watch(candidateQuery, () => {
  if (showAllowlistSection.value) scheduleCandidateLoad()
})
</script>

<style scoped>
.meta-form-share__overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
}

.meta-form-share {
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.18);
  width: 560px;
  max-width: 95vw;
  max-height: 85vh;
  display: flex;
  flex-direction: column;
}

.meta-form-share__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 20px 12px;
  border-bottom: 1px solid #e2e8f0;
}

.meta-form-share__title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: #0f172a;
}

/* .meta-form-share__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char passes
   through its default-slot icon fallback, size token-normalized to the icon control). Bespoke
   hardcoded CSS removed (UI-P2-1c T4). Class kept on the element only for selector stability — sole
   sharer. */

.meta-form-share__body {
  padding: 16px 20px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.meta-form-share__error {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  background: #fef2f2;
  color: #b91c1c;
}

.meta-form-share__empty {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  background: #f8fafc;
  color: #64748b;
}

.meta-form-share__toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.meta-form-share__toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: #0f172a;
  cursor: pointer;
}

.meta-form-share__status {
  font-size: 12px;
  font-weight: 600;
  padding: 2px 10px;
  border-radius: 999px;
}

.meta-form-share__status[data-status="active"] {
  background: #ecfdf5;
  color: #166534;
}

.meta-form-share__status[data-status="expired"] {
  background: #fef3c7;
  color: #92400e;
}

.meta-form-share__status[data-status="disabled"] {
  background: #f1f5f9;
  color: #64748b;
}

.meta-form-share__label {
  font-size: 12px;
  font-weight: 600;
  color: #475569;
}

.meta-form-share__auth-section,
.meta-form-share__allowlist-section,
.meta-form-share__link-section,
.meta-form-share__expiry-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.meta-form-share__allowlist-section {
  padding: 12px;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  background: #f8fafc;
}

.meta-form-share__allowlist-header,
.meta-form-share__allowlist-subsection {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.meta-form-share__allowlist-summary {
  align-self: flex-start;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  border-radius: 999px;
  color: #1d4ed8;
  font-size: 12px;
  margin: 0;
  padding: 4px 10px;
}

.meta-form-share__chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.meta-form-share__chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 999px;
  background: #e2e8f0;
  color: #0f172a;
}

.meta-form-share__chip[data-inactive="true"] {
  background: #fee2e2;
}

.meta-form-share__chip-text {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  font-weight: 600;
}

.meta-form-share__chip-subtitle {
  font-weight: 500;
  color: #64748b;
}

.meta-form-share__chip-remove {
  border: none;
  background: transparent;
  color: #0f172a;
  font-size: 12px;
  cursor: pointer;
}

.meta-form-share__candidate-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-form-share__candidate {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  width: 100%;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  background: #fff;
  padding: 10px 12px;
  text-align: left;
  cursor: pointer;
}

.meta-form-share__candidate-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: #0f172a;
}

.meta-form-share__candidate-badge {
  border-radius: 999px;
  padding: 2px 8px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 11px;
  font-weight: 600;
}

.meta-form-share__candidate-subtitle {
  font-size: 12px;
  color: #64748b;
}

.meta-form-share__audience-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border: 1px solid #bae6fd;
  border-radius: 10px;
  background: #f0f9ff;
  color: #0c4a6e;
  font-size: 12px;
}

.meta-form-share__audience-card strong {
  font-size: 13px;
}

.meta-form-share__link-row,
.meta-form-share__expiry-row {
  display: flex;
  gap: 8px;
}

.meta-form-share__input {
  flex: 1;
  min-width: 0;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 13px;
  background: #fff;
  box-sizing: border-box;
}

.meta-form-share__actions-row {
  display: flex;
  gap: 8px;
}

/* .meta-form-share__btn: still bespoke — this is a shared class across the Regenerate
   (data-form-share-regenerate) and Clear-expiry (data-form-share-clear-expiry) buttons, which are
   NOT migrated (both mutate access-control state: rotating the public token / removing the expiry
   window — permission-adjacent, out of the T4 red line) and the now-migrated Copy/Preview buttons
   (UI-P2-1c T4), which no longer carry this class (they were the sole reason to keep a
   variant-styled MtButton-shaped hook here; removing just the class from them — rather than
   deleting this rule — avoids double-styling the migrated <MtButton> root while leaving the
   still-bespoke siblings' appearance completely unchanged). */
.meta-form-share__btn {
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 6px 14px;
  background: #fff;
  color: #0f172a;
  font-size: 13px;
  cursor: pointer;
}

.meta-form-share__btn:disabled,
.meta-form-share__candidate:disabled,
.meta-form-share__chip-remove:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* .meta-form-share__btn--primary: was the Copy-link button's variant class; Copy is now <MtButton
   variant="primary"> (UI-P2-1c T4) and no longer carries this class — no other element used it, so
   the bespoke rule is removed outright (no double-styling risk, matches the sole-sharer convention
   from prior P2-1c batches). */

.meta-form-share__audience-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border: 1px solid #bae6fd;
  border-radius: 10px;
  background: #f0f9ff;
  color: #0c4a6e;
  font-size: 12px;
}

.meta-form-share__audience-card strong {
  font-size: 13px;
}

.meta-form-share__hint {
  margin: 0;
  font-size: 12px;
  color: #64748b;
  line-height: 1.5;
}
</style>
