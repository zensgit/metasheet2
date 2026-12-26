<template>
  <aside v-if="sessionGuard.stale.value" role="alert" data-attendance-group-session-stale>
    <p>{{ tr('Session changed. Reload before continuing.', '会话已切换，请重新加载后继续。') }}</p>
    <button type="button" @click="reload">{{ tr('Discard unsaved drafts and reload', '放弃未保存草稿并重新加载') }}</button>
  </aside>
  <div :inert="sessionGuard.stale.value" :aria-hidden="sessionGuard.stale.value || undefined">
  <section v-if="state.kind === 'loading'" class="attendance-group-context" data-attendance-group-context="loading">
    <p>{{ tr('Loading attendance group...', '正在加载考勤组...') }}</p>
  </section>
  <section v-else-if="state.kind === 'unavailable'" class="attendance-group-context" data-attendance-group-context="unavailable">
    <!-- The attendance page draws this itself, but it mounts only once the group is ready. -->
    <AttendanceSessionOrgRequired
      v-if="sessionGuard.sessionOrgRequired.value"
      :tr="tr"
      :orgs="orgs"
      :loaded="orgsLoaded"
      :loading="orgsLoading"
      :switching="orgSwitching"
      :current-org-id="currentOrgId"
      :error-message="orgError"
      @change="switchSessionOrg"
      @retry="loadSessionOrgs"
    />
    <p v-else>{{ tr('This attendance group is unavailable.', '该考勤组不可用。') }}</p>
    <button type="button" @click="emit('return')">{{ tr('Return', '返回') }}</button>
  </section>
  <section v-else-if="state.kind === 'error'" class="attendance-group-context" data-attendance-group-context="error">
    <p>{{ tr('Unable to load this attendance group.', '无法加载该考勤组。') }}</p>
    <button type="button" @click="retry">{{ tr('Retry', '重试') }}</button>
    <button type="button" @click="emit('return')">{{ tr('Return', '返回') }}</button>
  </section>
  <section v-else class="attendance-group-context" data-attendance-group-context="ready">
    <header class="attendance-group-context__breadcrumb">
      <span>{{ state.group.name }}</span>
      <span aria-hidden="true">/</span>
      <span>{{ stepLabel }}</span>
    </header>
    <AttendanceGroupEffectivePolicyPanel
      v-if="showEffectivePolicyPanel"
      :group-id="state.group.id"
      :return-to="state.returnTo"
    />
    <slot
      :group="state.group"
      :step="state.step"
      :surface="state.surface"
      :return-to="state.returnTo"
    />
  </section>
  </div>
</template>

<script setup lang="ts">
import { computed, toRef, watch } from 'vue'
import type { AttendanceGroupRouteContext } from '../../router/attendanceGroupContextRoute'
import { useLocale } from '../../composables/useLocale'
import { useAuth } from '../../composables/useAuth'
import { provideAttendanceSessionGuard } from '../../composables/useAttendanceSessionGuard'
import { useSessionOrg } from '../../composables/useSessionOrg'
import { apiFetch } from '../../utils/api'
import { useFeatureFlags } from '../../stores/featureFlags'
import { useAttendanceGroupRouteContext } from './useAttendanceGroupRouteContext'
import AttendanceGroupEffectivePolicyPanel from './AttendanceGroupEffectivePolicyPanel.vue'
import AttendanceSessionOrgRequired from './AttendanceSessionOrgRequired.vue'

const props = defineProps<{
  context: AttendanceGroupRouteContext | null
}>()

const emit = defineEmits<{
  (event: 'return'): void
}>()

const auth = useAuth()
const sessionGuard = provideAttendanceSessionGuard(String(auth.buildAuthHeaders()['x-tenant-id'] || ''))
const reload = () => window.location.reload()
const { state, retry } = useAttendanceGroupRouteContext({
  context: toRef(props, 'context'),
  enabled: computed(() => true),
  apiFetch: sessionGuard.wrapFetch(apiFetch),
  isSessionCurrent: sessionGuard.isCurrent,
})
const {
  loading: orgsLoading, switching: orgSwitching, errorMessage: orgError,
  orgs, orgsLoaded, currentOrgId, loadSessionOrgs, switchSessionOrg,
} = useSessionOrg()
watch(() => sessionGuard.sessionOrgRequired.value && state.value.kind === 'unavailable', (shown) => {
  if (shown && !orgsLoaded.value && !orgsLoading.value) void loadSessionOrgs()
})
const { isZh } = useLocale()
const tr = (en: string, zh: string): string => (isZh.value ? zh : en)

// W6-3 (#4556) OD-W6-7=(a): default-OFF, two-layer gate (master env switch AND per-org exact
// allowlist — see w6-group-effective-policy-panel-flag.ts). Gate-OFF: the panel component is never
// rendered here, matching the pre-W6-3 DOM/network behavior byte-for-byte.
const { hasFeature } = useFeatureFlags()
const showEffectivePolicyPanel = computed(() => hasFeature('attendanceGroupEffectivePolicyPanel'))

const stepLabel = computed(() => {
  if (state.value.kind !== 'ready') return ''
  if (state.value.step === 'calendar') return tr('Calendar', '日历')
  if (state.value.step === 'rules') return tr('Rules', '规则')
  return tr('Schedule', '排班')
})
</script>

<style scoped>
.attendance-group-context__breadcrumb {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
</style>
