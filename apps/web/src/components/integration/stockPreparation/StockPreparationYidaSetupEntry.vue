<!-- First-time YiDa setup, once per deployment. Closed it is one line and sends nothing, so it cannot know the status. -->
<template>
  <section v-if="allowed" ref="rootEl" class="sp-yida-entry" data-testid="stock-prep-yida-setup-entry">
    <div class="sp-yida-entry__line">
      <h3>{{ bi('宜搭首次接入', 'First-time Yida setup') }}</h3>
      <span role="status" data-testid="stock-prep-yida-setup-status" :data-status="phase ?? 'unread'">{{ statusText }}</span>
      <button ref="toggleEl" type="button" data-testid="stock-prep-yida-setup-toggle" :aria-expanded="open" @click="toggle">
        {{ open ? bi('收起', 'Collapse') : bi('查看首次接入', 'View first-time setup') }}
      </button>
    </div>
    <template v-if="open">
      <p>{{ bi('整个部署只需做一次。日常配置在各项目的「表设置」里。', 'Needed once per deployment. Everyday settings are under “Sheet settings” of each project.') }}</p>
      <StockPreparationYidaPreviewPanel @phase="phase = $event" />
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { onAuthSessionSwitch } from '../../../composables/authPrincipal'
import { useAuth } from '../../../composables/useAuth'
import { useLocale } from '../../../composables/useLocale'
import { readStockPrepProjectSyncRunSession } from '../../../services/integration/stockPreparation/projectSyncRunGuard'
import { canOpenStockPrepYidaEntries } from '../../../services/integration/stockPreparation/workbenchAccess'
import { takeYidaSetupOpen } from '../../../services/integration/stockPreparation/yidaSetupArrival'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import StockPreparationYidaPreviewPanel from './StockPreparationYidaPreviewPanel.vue'

const { locale } = useLocale()
const auth = useAuth()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en

const phases = {
  reading: { zh: '正在读取接入状态…', en: 'Reading the setup status…' },
  unconfirmed: { zh: '暂时无法确认接入状态', en: 'The setup status cannot be confirmed right now' },
  closed: { zh: '暂时无法确认接入状态', en: 'The setup status cannot be confirmed right now' },
  setup: { zh: '未接入', en: 'Not set up' },
  enabled: { zh: '已接入', en: 'Set up' },
  'multi-target-off': { zh: '已接入，但服务器未开多目标', en: 'Set up, but multiple targets are off on the server' },
}
type Phase = keyof typeof phases

/** The tab opens for workbench administrators too. The setup is only for platform administrators. */
const allowed = ref(canOpenStockPrepYidaEntries(auth.getAccessSnapshot()))
const open = ref(false)
/** The last answer of this session. Null = nothing was read. */
const phase = ref<Phase | null>(null)
const statusText = computed(() => phase.value
  ? bi(phases[phase.value].zh, phases[phase.value].en)
  : bi('尚未读取接入状态，打开后显示', 'Setup status not read yet. Open to see it.'))

function close(): void {
  open.value = false
  // Only an answer outlives the panel. A read that was cut short is no status.
  if (phase.value === 'reading' || phase.value === 'unconfirmed' || phase.value === 'closed') phase.value = null
}

/** Account, token, permissions, tenant and workspace. */
function readSession(): string {
  const session = readStockPrepProjectSyncRunSession(), browserScope = readStockPrepBrowserScope()
  return session === 'invalid' || browserScope === null ? 'invalid' : JSON.stringify([session, browserScope])
}
let session = readSession()
/** True when the page may not go on in this session. A changed session closes the panel and what was typed in it. */
function checkSession(): boolean {
  const current = readSession()
  if (current === session) return current === 'invalid'
  session = current
  open.value = false
  phase.value = null
  allowed.value = canOpenStockPrepYidaEntries(auth.getAccessSnapshot())
  return true
}

function toggle(): void {
  // A missed event must first unmount the old panel: closing and opening in one tick would keep its inputs.
  if (checkSession() || !allowed.value) return
  if (open.value) close()
  else open.value = true
}

const rootEl = ref<HTMLElement | null>(null)
const toggleEl = ref<HTMLButtonElement | null>(null)
onMounted(async () => {
  if (!takeYidaSetupOpen() || checkSession() || !allowed.value) return
  open.value = true
  await nextTick()
  rootEl.value?.scrollIntoView?.({ block: 'start' })
  toggleEl.value?.focus({ preventScroll: true })
})

const stopSessionSwitch = onAuthSessionSwitch(checkSession)
window.addEventListener('storage', checkSession)
window.addEventListener('focus', checkSession)
onBeforeUnmount(() => {
  stopSessionSwitch()
  window.removeEventListener('storage', checkSession)
  window.removeEventListener('focus', checkSession)
})
</script>

<style scoped>
.sp-yida-entry { scroll-margin-top: var(--ms-space-4); }
.sp-yida-entry > * { box-sizing: border-box; width: 100%; min-width: 0; }
.sp-yida-entry__line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ms-space-2) var(--ms-space-4); }
.sp-yida-entry h3, .sp-yida-entry p { margin: 0; }
.sp-yida-entry h3 { font-size: var(--ms-font-size-section-title); font-weight: 650; }
.sp-yida-entry__line > span { flex: 1 1 auto; color: var(--ms-text-2); }
.sp-yida-entry > p { color: var(--ms-text-2); }
.sp-yida-entry > :deep(.sp-yida-setup) { padding: 0; border: 0; background: none; }
</style>
