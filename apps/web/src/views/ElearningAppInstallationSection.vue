<template>
  <ElearningSessionOrgStaleBanner
    v-if="sessionOrgStale"
    :is-zh="isZh"
    @reload="reloadSessionOrgPage"
  />
  <section
    class="elearning-installation"
    data-testid="elearning-installation"
    :aria-label="elearningLabel('installation.title', isZh)"
    :aria-busy="pending"
    :inert="sessionOrgStale || undefined"
    :aria-hidden="sessionOrgStale || undefined"
  >
    <h2>{{ elearningLabel('installation.title', isZh) }}</h2>
    <p>{{ elearningLabel('installation.intro', isZh) }}</p>
    <SessionOrgSwitcher
      v-if="sessionOrgVisible"
      :tr="sessionOrgText"
      :orgs="sessionOrgIds"
      :model-value="sessionOrgSelectedId"
      :loading="sessionOrgLoading"
      :switching="sessionOrgSwitching"
      :disabled="pending || sessionOrgStale"
      :error-message="sessionOrgError"
      :has-usable-claim="Boolean(sessionOrgCurrentId)"
      @change="switchOrganization"
    />
    <p v-if="conflict" role="alert">{{ elearningLabel('installation.conflict', isZh) }}</p>
    <p v-if="error" role="alert">{{ errorText }}</p>
    <p v-if="pending" role="status">{{ elearningLabel('installation.working', isZh) }}</p>
    <template v-if="installation">
      <p role="status" data-testid="elearning-installation-status">
        {{ elearningInstallationStatusLabel(installation.status, isZh) }}
      </p>
      <p data-testid="elearning-installation-notifications">{{ notificationsText }}</p>
      <template v-if="installation.canManage">
        <button v-if="installation.status === 'not-installed'" type="button" :disabled="locked" @click="run('install')">
          {{ elearningLabel('installation.install', isZh) }}
        </button>
        <template v-else>
          <p v-if="versionUnavailable" role="alert">{{ elearningLabel('installation.versionUnavailable', isZh) }}</p>
          <template v-if="notificationsAvailable">
            <label>
              <input v-model="notificationsEnabled" type="checkbox" :disabled="locked">
              {{ elearningLabel('installation.notificationsOptIn', isZh) }}
            </label>
            <p>{{ elearningLabel('installation.notificationsScope', isZh) }}</p>
            <fieldset class="elearning-installation__dingtalk" :disabled="locked || !notificationsEnabled">
              <legend>{{ elearningLabel('installation.dingTalk', isZh) }}</legend>
              <p>{{ elearningLabel('installation.dingTalkHelp', isZh) }}</p>
              <p v-if="!installation.onboardingDingTalk && installation.notificationsEnabled">
                {{ elearningLabel('installation.dingTalkLegacy', isZh) }}
              </p>
              <fieldset v-for="group in dingTalkGroups" :key="group.label">
                <legend>{{ elearningLabel(group.label, isZh) }}</legend>
                <label v-for="kind in group.kinds" :key="kind">
                  <input v-model="dingTalk[kind]" type="checkbox" :name="kind">
                  {{ elearningLabel(`installation.dingTalk.${kind}`, isZh) }}
                </label>
              </fieldset>
            </fieldset>
          </template>
          <div class="elearning-installation__actions">
            <button type="button" :disabled="locked" @click="run('toggle')">
              {{ elearningLabel(installation.status === 'active' ? 'installation.disable' : 'installation.enable', isZh) }}
            </button>
            <button
              v-if="notificationsAvailable && installation.status === 'active'"
              type="button"
              :disabled="locked || (notificationsEnabled === installation.notificationsEnabled && !dingTalkChanged)"
              @click="run('save')"
            >
              {{ elearningLabel('installation.saveNotifications', isZh) }}
            </button>
          </div>
        </template>
      </template>
    </template>
    <button v-else-if="!pending" type="button" :disabled="locked" @click="run('load')">
      {{ elearningLabel('installation.retry', isZh) }}
    </button>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { onAuthPrincipalChange } from '../composables/authPrincipal'
import { useLocale } from '../composables/useLocale'
import SessionOrgSwitcher from '../components/SessionOrgSwitcher.vue'
import { useElearningSessionOrg } from '../composables/useElearningSessionOrg'
import ElearningSessionOrgStaleBanner from './ElearningSessionOrgStaleBanner.vue'
import {
  getElearningAppInstallation, installElearningApp, updateElearningAppInstallation,
  type ElearningAppInstallation, type OnboardingDingTalk,
} from '../services/elearningApp'
import {
  elearningErrorMessage,
  elearningInstallationStatusLabel,
  elearningLabel,
  isElearningOrgContextRequired,
} from './elearningLabels'

const INSTALLATION_REQUEST_FAILED = 'elearning_installation_request_failed'

// The app shell offers organization preferences. Only the server decides whether delivery can run.
const props = withDefaults(defineProps<{
  notificationsAvailable?: boolean
  isShellSessionCurrent?: () => boolean
}>(), {
  notificationsAvailable: false,
})
const notificationsAvailable = computed(() => props.notificationsAvailable === true)
const emit = defineEmits<{ changed: [] }>()
const installation = ref<ElearningAppInstallation | null>(null)
const notificationsEnabled = ref(false)
const dingTalkGroups = [
  { label: 'installation.dingTalkLearners', kinds: ['assignment', 'reminder', 'retake'] },
  { label: 'installation.dingTalkOwner', kinds: ['completion', 'overdue', 'exception'] },
] as const
function storedDingTalk(state: ElearningAppInstallation | null): OnboardingDingTalk {
  return state?.onboardingDingTalk ?? {
    assignment: state?.status === 'active' && state.notificationsEnabled,
    reminder: false, retake: false, completion: false, overdue: false, exception: false,
  }
}
const dingTalk = ref(storedDingTalk(null))
const dingTalkChanged = computed(() => {
  const saved = storedDingTalk(installation.value)
  return dingTalkGroups.some(group => group.kinds.some(kind => dingTalk.value[kind] !== saved[kind]))
})
const pending = ref(false)
const error = ref('')
const conflict = ref(false)
let generation = 0
const { isZh } = useLocale()
const {
  draft,
  visible: sessionOrgVisible,
  orgs: sessionOrgIds,
  selectedOrgId: sessionOrgSelectedId,
  currentOrgId: sessionOrgCurrentId,
  loading: sessionOrgLoading,
  switching: sessionOrgSwitching,
  errorMessage: sessionOrgError,
  stale: sessionOrgStale,
  changeSessionOrg,
  reloadPage: reloadSessionOrgPage,
  explainOrgContext,
} = useElearningSessionOrg()
if (props.isShellSessionCurrent && !props.isShellSessionCurrent()) draft.invalidate()

const versionUnavailable = computed(() => {
  const state = installation.value
  return state?.canManage && state.status !== 'not-installed' && !state.configurationVersion?.trim()
})
const locked = computed(() => pending.value || sessionOrgStale.value || sessionOrgSwitching.value || versionUnavailable.value)

function switchOrganization(orgId: string): void {
  if (!pending.value && draft.isCurrent()) void changeSessionOrg(orgId)
}

function sessionOrgText(en: string, zh: string): string {
  return isZh.value ? zh : en
}

// The closed failure token is kept as the stored value (and stays the English text); it is
// shown as a localized sentence so a zh-CN operator never reads the raw token.
const errorText = computed(() => (
  error.value === INSTALLATION_REQUEST_FAILED
    ? elearningLabel('installation.requestFailed', isZh.value)
    : explainOrgContext(error.value)
))

const notificationsText = computed(() => {
  // The panel cannot see the server flag, so this line only says what the panel offers.
  if (!notificationsAvailable.value) return elearningLabel('installation.notificationsNotOffered', isZh.value)
  return elearningLabel(
    installation.value?.notificationsEnabled ? 'installation.notificationsEnabled' : 'installation.notificationsDisabled',
    isZh.value,
  )
})

// Only the org-context gate's 403 is explained (the client keeps its status and code and
// nothing else); every other failure keeps the closed `elearning_installation_request_failed`.
function failureText(failure: unknown): string {
  const { code, status } = (failure && typeof failure === 'object' ? failure : {}) as {
    code?: unknown
    status?: unknown
  }
  if (isElearningOrgContextRequired(code, status)) {
    return elearningErrorMessage(code as string, status as number, isZh.value)
  }
  return INSTALLATION_REQUEST_FAILED
}

async function run(action: 'load' | 'install' | 'toggle' | 'save'): Promise<void> {
  // Recheck synchronously too: a click or response may beat the storage event.
  if (locked.value || !draft.isCurrent()) return
  const state = installation.value
  if (action !== 'load' && !state?.canManage) return
  const current = ++generation
  pending.value = true
  error.value = ''
  try {
    let next: ElearningAppInstallation
    if (action === 'load') {
      next = await getElearningAppInstallation(draft.fetch)
    } else if (action === 'install') {
      if (state?.status !== 'not-installed') return
      next = await installElearningApp(draft.fetch)
    } else {
      // Legacy clients may omit a version. This form never sends an unconditional PUT.
      if (!state?.configurationVersion || state.status === 'not-installed') return
      const active = state.status === 'active'
      next = await updateElearningAppInstallation(
        action === 'toggle' ? !active : active,
        notificationsEnabled.value,
        draft.fetch,
        dingTalkChanged.value && (action === 'save' || !active) ? { ...dingTalk.value } : undefined,
        state.configurationVersion,
      )
    }
    if (current !== generation || !draft.isCurrent()) return
    installation.value = next
    notificationsEnabled.value = next.notificationsEnabled
    dingTalk.value = { ...storedDingTalk(next) }
    if (action !== 'load') {
      conflict.value = false
      emit('changed')
    }
  } catch (failure) {
    if (current !== generation || !draft.isCurrent()) return
    installation.value = null
    if (action !== 'load' && (failure as { status?: unknown } | null)?.status === 409) {
      // Replace the draft with the latest snapshot. Only a new user action can write again.
      conflict.value = true
      pending.value = false
      await run('load')
    } else {
      error.value = failureText(failure)
    }
  } finally {
    if (current === generation) pending.value = false
  }
}

// A same-session reset can change management rights. Wait until the auth
// setter has finished writing storage, and never rebind this page to another session.
const unsubscribe = onAuthPrincipalChange(() => {
  const current = ++generation
  pending.value = false
  void Promise.resolve().then(() => {
    if (current !== generation || !draft.isCurrent()) return
    installation.value = null
    void run('load')
  })
})
onMounted(() => { void run('load') })
onBeforeUnmount(() => {
  generation++
  unsubscribe()
})
</script>

<style scoped>
.elearning-installation {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  border: 1px solid #dbe2ea;
  border-radius: 18px;
  background: #fff;
}
.elearning-installation__actions { display: flex; flex-wrap: wrap; gap: 12px; }
.elearning-installation__dingtalk {
  min-inline-size: 0;
  margin: 0;
  padding: 12px;
  border: 1px solid #dbe2ea;
  border-radius: 12px;
}
.elearning-installation__dingtalk p { margin: 0 0 8px; color: #475569; line-height: 1.5; }
.elearning-installation__dingtalk fieldset {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  min-inline-size: 0;
  margin: 10px 0 0;
  padding: 6px 0;
  border: 0;
}
.elearning-installation__dingtalk legend { font-weight: 600; }
.elearning-installation__dingtalk:disabled label { color: #64748b; }
.elearning-installation button {
  align-self: flex-start;
  border: 1px solid #dbe2ea;
  border-radius: 12px;
  padding: 10px 14px;
  background: #fff;
  color: #1d4ed8;
  font: inherit;
  cursor: pointer;
}
.elearning-installation button:disabled { opacity: 0.5; cursor: not-allowed; }
.elearning-installation [role='alert'] { color: #b91c1c; }
</style>
