<template>
  <section
    class="stock-prep-source"
    :class="{ 'stock-prep-source--embedded': props.embedded }"
    data-testid="stock-prep-source-binding"
    :aria-label="bi('数据从哪里来', 'Where the data comes from')"
  >
    <h3 v-if="!props.embedded" class="stock-prep-source__h3">
      {{ bi('数据从哪里来', 'Where the data comes from') }}
    </h3>

    <p v-if="errorStatus !== null" class="stock-prep-source__error" data-testid="stock-prep-source-error">
      <span v-if="refusalText">{{ bi(refusalText.zh, refusalText.en) }}</span>
      <span v-else>{{ bi('读取或保存失败。', 'The read or save failed.') }}</span>
      <code class="stock-prep-source__token">HTTP {{ errorStatus }}</code>
    </p>

    <!-- CURRENT STATE — shown to every reader who can open this tab. -->
    <p v-if="view" class="stock-prep-source__current" data-testid="stock-prep-source-current">
      <strong>{{ bi('当前来源:', 'Current source: ') }}</strong>
      <span data-testid="stock-prep-source-current-name">{{ currentName }}</span>
      <code v-if="view.effectiveExternalSystemId" class="stock-prep-source__token" data-testid="stock-prep-source-current-id">
        {{ view.effectiveExternalSystemId }}
      </code>
    </p>
    <p v-if="view && (view.origin === 'unconfigured' || sourceLive)" class="stock-prep-source__origin" data-testid="stock-prep-source-origin">
      {{ bi(originText.zh, originText.en) }}
    </p>

    <!-- The source the action reads TODAY cannot actually be read. Named here rather than left for
         the admin to discover on the next failed refresh — an env default pointing at a deleted or
         deactivated system, or a cross-kind row persisted before the server enforced the action's
         kind, both land here. -->
    <p
      v-if="view && problemText"
      class="stock-prep-source__problem"
      data-testid="stock-prep-source-problem"
    >
      {{ bi('当前来源现在读不了:', 'The current source cannot be read right now: ') }}
      {{ bi(problemText.zh, problemText.en) }}
    </p>

    <!-- R-11: the picker and Save render ONLY for a principal the server would accept. A
         `stock-prep:admin` holder who can open this tab still sees the current source and is told,
         in words, who changes it — rather than a control that 403s. -->
    <template v-if="canBind">
      <div class="stock-prep-source__picker">
        <label class="stock-prep-source__label" for="stock-prep-source-select">
          {{ bi('换成这个连接', 'Switch to this connection') }}
        </label>
        <select
          id="stock-prep-source-select"
          v-model="selected"
          class="stock-prep-source__select"
          data-testid="stock-prep-source-select"
          :disabled="busy"
        >
          <option value="" disabled>{{ bi('请选择…', 'Choose…') }}</option>
          <option
            v-for="candidate in candidates"
            :key="candidate.externalSystemId"
            :value="candidate.externalSystemId"
            data-testid="stock-prep-source-option"
          >
            {{ optionLabel(candidate) }}
          </option>
        </select>
        <button
          type="button"
          class="stock-prep-source__save"
          data-testid="stock-prep-source-save"
          :disabled="busy || !selected || selected === view?.effectiveExternalSystemId"
          @click="askToSave"
        >
          {{ bi('保存', 'Save') }}
        </button>
      </div>

      <!-- Rendered from the SERVER's own `takesEffectWithoutRestart`: a deployment that cannot honour
           it drops the line instead of making a promise. -->
      <p
        v-if="sourceLive"
        class="stock-prep-source__no-restart"
        data-testid="stock-prep-source-no-restart"
      >
        {{ bi(noRestart.zh, noRestart.en) }}
      </p>

      <p v-if="view && candidates.length === 0" class="stock-prep-source__empty" data-testid="stock-prep-source-empty">
        {{ bi(
          '这里没有可选的连接 —— 请先在「数据工厂」里新增一个只读数据库连接并启用它。已登记但不属于您管理的连接不会出现在这里。',
          'There are no connections to choose from — add a read-only database connection in Data Factory and activate it first. Connections you do not manage are not listed here.',
        ) }}
      </p>

      <!-- The confirmation. Repointing 备料 at a different database changes what every subsequent
           row is built from, so it is a confirm-then-act, never a one-click. -->
      <div v-if="pending" class="stock-prep-source__confirm" data-testid="stock-prep-source-confirm">
        <p class="stock-prep-source__confirm-text" data-testid="stock-prep-source-confirm-text">
          {{ bi(
            `确认把备料的数据来源改成「${pendingName}」吗?之后的每一次「同步这个项目」都会从这个库取数。`,
            `Change 备料's data source to “${pendingName}”? Every later 同步这个项目 will read from that database.`,
          ) }}
        </p>
        <p v-if="sourceLive" class="stock-prep-source__confirm-note">{{ bi(noRestart.zh, noRestart.en) }}</p>
        <button
          type="button"
          class="stock-prep-source__save stock-prep-source__save--confirm"
          data-testid="stock-prep-source-confirm-save"
          :disabled="busy"
          @click="save"
        >
          {{ bi('确认更改', 'Confirm the change') }}
        </button>
        <button
          type="button"
          class="stock-prep-source__cancel"
          data-testid="stock-prep-source-cancel"
          :disabled="busy"
          @click="pending = null"
        >
          {{ bi('取消', 'Cancel') }}
        </button>
      </div>

      <p v-if="saveWarning" role="alert">{{ saveWarning }}</p>
      <p v-if="saveVerified" class="stock-prep-source__saved" data-testid="stock-prep-source-saved">
        {{ bi(
          '已保存,并且已经生效 —— 下一次「同步这个项目」就会从新来源取数,不用重启。',
          'Saved, and already live — the next 同步这个项目 reads from the new source. No restart needed.',
        ) }}
      </p>
    </template>

    <p v-else class="stock-prep-source__readonly" data-testid="stock-prep-source-readonly">
      {{ bi(adminOnly.zh, adminOnly.en) }}
    </p>
  </section>
</template>

<script setup lang="ts">
// BOM备料 数据来源 —— the picker that ends "SSH in, edit the env file, restart the backend".
//
// WHAT IT IS FOR. The stock-preparation pull action reads a customer's BOM out of ONE external
// system, and until now which one was pinned in a server env var read at plugin activation. Every
// new customer therefore needed an implementer with a shell just to say "read our PLM, not the demo
// database". This panel is that sentence, as a dropdown; the server persists it and resolves it per
// request, so the next 同步 uses it with no restart.
//
// WHO SEES WHAT (R-11 — what is not permitted must not be visible):
//   * a platform admin gets the current source, the candidate list, and Save;
//   * a `stock-prep:admin` holder who can open the 数据来源与体检 tab gets the current source and is told
//     who changes it. They are NOT shown a Save that would 403, and the panel does not call the
//     admin-tier routes on their behalf.
// `canRunStockPrepInstall` is reused rather than a new predicate invented: it already means "this
// caller holds `integration:admin`", which is exactly the tier both source-binding routes require.
//
// THE PAGE DECIDES NOTHING ABOUT ELIGIBILITY. `eligibleSources` arrives already filtered by the
// server — the two BOM read kinds only, active only, non-write roles only, and only data sources
// this principal may actually use (#5401 is owner-only; being an admin does not make a colleague's
// connection yours). Re-deriving any of that here would be a second authority that drifts. The page
// renders the list it is given, and a refusal is rendered from the server's own closed reason token.
//
// PLAIN LANGUAGE FIRST (#5391 register), identifier second. The name an admin recognises leads;
// the connector kind is shown in words from 对接总览's own register ("只读数据库桥接"), not as a raw
// token; the id sits beside it in a <code> because an implementer greps for it.
//
// VALUES-FREE. Ids, kinds, status enums, operator-authored connection names, and committed
// plain-language constants. No server message text ever reaches the DOM — only an HTTP status and a
// closed reason token — so nothing here can quote a customer value or a credential.
import { computed, onMounted, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { useAuth } from '../../../composables/useAuth'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { canRunStockPrepInstall } from '../../../services/integration/stockPreparation/workbenchAccess'
import type { StockPrepGettingStartedBinding } from '../../../services/integration/stockPreparation/gettingStarted'
import {
  countDataSourceBackedCandidates,
  readStockPreparationSourceBinding,
  setStockPreparationSourceBinding,
  stockPrepSourceRefusalText,
  StockPreparationSourceBindingError,
  STOCK_PREP_SOURCE_ADMIN_ONLY,
  STOCK_PREP_SOURCE_NO_RESTART,
  STOCK_PREP_SOURCE_ORIGIN_TEXT,
  type StockPrepSourcePanelStatus,
  type StockPreparationSourceBindingView,
  type StockPreparationSourceCandidate,
} from '../../../services/integration/stockPreparation/sourceBinding'
import { useWorkbenchDraft } from './workbenchDrafts'

const props = defineProps<{
  scope: IntegrationScope
  /** Inside a wizard step, which already carries the title and the frame. */
  embedded?: boolean
}>()

/**
 * WHAT THE SERVER SAID ABOUT THE BINDING, handed upward so the getting-started wizard's steps
 * (1b) and (3) can PROJECT this answer instead of re-deriving 「备料用哪条源」 out of the source
 * preflight's topology check (R7). NOT step (1a): `eligibleSources` enumerates external SYSTEMS, so
 * it is silent about whether a DATA SOURCE is registered, and the wizard reads that separately. `null` means "no answer exists" — the read failed, or was never attempted because this
 * caller may not run it — which the wizard renders as 「? 看不到」, never as 「没做」.
 *
 * This is a report, not a control: nothing here becomes a button, so the workbench capability mirror
 * (`workbenchAccess.ts` ↔ the plugin's `.cjs`) is untouched by it.
 */
const emit = defineEmits<{
  (event: 'binding-read', binding: StockPrepGettingStartedBinding | null): void
  (event: 'status', status: StockPrepSourcePanelStatus): void
}>()

const { locale } = useLocale()
const auth = useAuth()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

const canBind = computed(() => canRunStockPrepInstall(auth.getAccessSnapshot()))

const busy = ref(false)
const errorStatus = ref<number | null>(null)
const refusalReason = ref<string | null>(null)
const view = ref<StockPreparationSourceBindingView | null>(null)
const selected = ref('')
useWorkbenchDraft(() => !!selected.value && selected.value !== view.value?.effectiveExternalSystemId)
const pending = ref<StockPreparationSourceCandidate | null>(null)
const saveResult = ref<{ targetId: string; acknowledged: boolean } | null>(null)
const sourceLive = computed(() => {
  const current = view.value
  const saved = saveResult.value
  if (!current?.effectiveExternalSystemId || current.takesEffectWithoutRestart !== true || current.effectiveSourceProblem !== null) return false
  return !saved || (saved.acknowledged && current.effectiveExternalSystemId === saved.targetId)
})
const saveVerified = computed(() => saveResult.value !== null && sourceLive.value)
const saveWarning = computed(() => {
  if (!saveResult.value || busy.value || saveVerified.value) return ''
  if (!view.value) {
    return saveResult.value.acknowledged
      ? bi('来源已更改，请刷新页面后重新检查。', 'Source changed. Refresh the page and check again.')
      : bi('无法确认当前来源，请刷新页面后重新检查。', 'Could not confirm the current source. Refresh the page and check again.')
  }
  return saveResult.value.acknowledged
    ? bi('无法确认新来源已生效，请核对当前来源。', 'Could not confirm the new source is live. Check the current source.')
    : ''
})

const noRestart = STOCK_PREP_SOURCE_NO_RESTART
const adminOnly = STOCK_PREP_SOURCE_ADMIN_ONLY

const candidates = computed(() => view.value?.eligibleSources ?? [])

const refusalText = computed(() => stockPrepSourceRefusalText(refusalReason.value))

/** Why the CURRENTLY effective source cannot be read, in words. Same closed vocabulary as a refusal. */
const problemText = computed(() => stockPrepSourceRefusalText(view.value?.effectiveSourceProblem ?? null))

// Degrade rather than blank: a server that grows a fourth origin token, or an envelope that omits
// the field, renders the "nothing chosen" line instead of throwing on an undefined lookup.
const originText = computed(() => (
  (view.value && STOCK_PREP_SOURCE_ORIGIN_TEXT[view.value.origin]) || STOCK_PREP_SOURCE_ORIGIN_TEXT.unconfigured
))

/** The bound system's NAME when the candidate list knows it, else its id — never a blank line. */
const currentName = computed(() => {
  const id = view.value?.effectiveExternalSystemId
  if (!id) return bi('尚未设置', 'not set yet')
  const match = candidates.value.find((candidate) => candidate.externalSystemId === id)
  return match?.name || id
})

const pendingName = computed(() => pending.value?.name || pending.value?.externalSystemId || '')

const status = computed<StockPrepSourcePanelStatus>(() => {
  const externalSystemId = view.value?.effectiveExternalSystemId || null
  let state: StockPrepSourcePanelStatus['state'] = 'ready'
  if (!canBind.value) state = 'admin-only'
  else if (!view.value) state = errorStatus.value === null ? 'loading' : 'failed'
  return {
    state,
    name: externalSystemId ? currentName.value : null,
    externalSystemId,
    unreadable: Boolean(view.value?.effectiveSourceProblem),
    needsAttention: !canBind.value || errorStatus.value !== null || pending.value !== null
      || Boolean(view.value?.effectiveSourceProblem) || Boolean(saveWarning.value),
  }
})
watch(status, (next) => emit('status', next), { immediate: true })

/** Name first, kind in words, id last — the #5391 order. */
function optionLabel(candidate: StockPreparationSourceCandidate): string {
  const kind = locale.value === 'zh-CN' ? candidate.kindLabel?.zh : candidate.kindLabel?.en
  const parts = [candidate.name || candidate.externalSystemId]
  if (kind) parts.push(`(${kind})`)
  return parts.join(' ')
}

/** Only an HTTP status and the server's closed reason token reach state. */
function recordError(error: unknown): void {
  if (error instanceof StockPreparationSourceBindingError) {
    errorStatus.value = error.status
    refusalReason.value = error.reason
    return
  }
  errorStatus.value = 0
  refusalReason.value = null
}

/** The upward projection of whatever `view` now holds — or `null` for "this page has no answer". */
function publishBinding(): void {
  emit('binding-read', view.value
    ? {
        effectiveExternalSystemId: view.value.effectiveExternalSystemId,
        eligibleSourceCount: Array.isArray(view.value.eligibleSources) ? view.value.eligibleSources.length : 0,
        // WHICH ROAD, for the wizard's (1b) evidence line. A subset of the count above, over the
        // `kind` token the server already decided — the page adds no eligibility rule of its own.
        dataSourceBackedSourceCount: countDataSourceBackedCandidates(view.value.eligibleSources),
        // THE ACTION'S OWN FROZEN KIND, as the server resolved it. The wizard needs it to know
        // whether ①a/①b APPLY AT ALL: a `bridge:legacy-sql-readonly` deployment can never be
        // offered a `data-source:sql-readonly` system, so telling it to go register a data source
        // is telling it to do work that cannot help. Projected, never re-derived (R7).
        requiredKind: view.value.effectiveSourceKind,
      }
    : null)
}

async function load(): Promise<void> {
  saveResult.value = null
  // A non-admin never calls the admin-tier route: the server would refuse, and rendering that
  // refusal as an error would tell them a control exists that does not exist for them.
  // Upward, that is NOT the same as "there is no binding" — it is "nobody asked", so the wizard is
  // told `null` explicitly rather than being left at its own initial null by coincidence.
  if (!canBind.value) {
    publishBinding()
    return
  }
  busy.value = true
  errorStatus.value = null
  refusalReason.value = null
  try {
    view.value = await readStockPreparationSourceBinding(props.scope)
    selected.value = view.value.effectiveExternalSystemId || ''
  } catch (error) {
    recordError(error)
  } finally {
    busy.value = false
    publishBinding()
  }
}

function askToSave(): void {
  saveResult.value = null
  errorStatus.value = null
  refusalReason.value = null
  pending.value = candidates.value.find((candidate) => candidate.externalSystemId === selected.value) || null
}

async function save(): Promise<void> {
  const target = pending.value
  if (!target) return
  busy.value = true
  errorStatus.value = null
  refusalReason.value = null
  pending.value = null
  view.value = null
  selected.value = ''
  publishBinding()
  // A failed response can follow a committed change. Re-read after either outcome.
  try {
    await setStockPreparationSourceBinding(props.scope, target.externalSystemId)
    saveResult.value = { targetId: target.externalSystemId, acknowledged: true }
  } catch (error) {
    saveResult.value = { targetId: target.externalSystemId, acknowledged: false }
    recordError(error)
  }
  try {
    view.value = await readStockPreparationSourceBinding(props.scope)
    selected.value = view.value.effectiveExternalSystemId || ''
  } catch (error) {
    if (errorStatus.value === null) recordError(error)
  } finally {
    busy.value = false
    publishBinding()
  }
}

onMounted(load)

defineExpose({ load })
</script>

<style scoped>
.stock-prep-source {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: var(--ms-space-4);
  border: 1px solid var(--ms-border-light);
  border-radius: 12px;
  background: var(--ms-bg-card);
  color: var(--ms-text-2);
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.stock-prep-source--embedded {
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.stock-prep-source p {
  margin: 0;
}

.stock-prep-source__h3 {
  margin: 0;
  color: var(--ms-text-1);
  font-size: var(--ms-font-size-section-title);
  font-weight: 650;
}

.stock-prep-source__current {
  color: var(--ms-text-1);
}

.stock-prep-source__no-restart,
.stock-prep-source__origin {
  font-size: 13px;
}

.stock-prep-source__error {
  color: var(--ms-color-danger);
}

.stock-prep-source__problem {
  color: var(--sp-warning);
}

.stock-prep-source__saved {
  color: var(--sp-success);
}

.stock-prep-source__token {
  margin-left: 6px;
  color: var(--ms-text-2);
  font-size: 12px;
}

.stock-prep-source__picker,
.stock-prep-source__confirm {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}

.stock-prep-source__confirm {
  padding: 14px 16px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--ms-color-warning) 12%, var(--ms-bg-card));
  color: var(--ms-text-1);
}

.stock-prep-source__confirm-text,
.stock-prep-source__confirm-note {
  flex-basis: 100%;
}

.stock-prep-source__select {
  flex: 0 1 320px;
  min-width: 0;
  max-width: 100%;
  min-height: var(--ms-control-height);
  padding: 0 10px;
  border: 1px solid var(--ms-border);
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
}

.stock-prep-source__save,
.stock-prep-source__cancel {
  min-height: var(--ms-control-height);
  padding: 0 12px;
  border: 1px solid var(--ms-border);
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}

.stock-prep-source__save--confirm {
  border-color: var(--ms-color-primary);
  color: var(--ms-color-primary);
  font-weight: 600;
}

.stock-prep-source :is(button, select):enabled:hover {
  border-color: var(--ms-color-primary);
}

.stock-prep-source :is(button, select):focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 2px;
}

.stock-prep-source :is(button, select):disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
</style>
