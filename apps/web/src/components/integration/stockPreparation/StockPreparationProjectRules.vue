<template>
  <section class="sp-project-rules" data-testid="stock-prep-project-material-rules" :data-governed="governance">
    <div class="sp-project-rules__head">
      <h4>{{ bi('物料变更规则', 'Material change rules') }}</h4>
      <button
        type="button"
        data-testid="stock-prep-project-material-rules-toggle"
        :aria-expanded="open"
        @click="toggle"
      >{{ open ? bi('收起', 'Collapse') : bi('展开', 'Expand') }}</button>
    </div>
    <p data-testid="stock-prep-project-material-rules-governance">
      <template v-if="governance === 'yes'">
        {{ bi('有物料变更需要确认时，会按这些规则分级。', 'Material changes that need confirmation are graded by these rules.') }}
        <template v-if="pendingCount > 0">{{ bi(`现在有 ${pendingCount} 项物料变更等着确认。`, `${pendingCount} material change(s) are waiting for confirmation.`) }}</template>
      </template>
      <template v-else-if="governance === 'no'">
        {{ bi('本项目未启用分批拉取。规则可以按项目保存，但拉取后不会出现逐项核对。', 'This project does not use batched pulls. Rules can be stored for it, but pulls will not show an item-by-item check.') }}
      </template>
      <template v-else-if="noData">
        {{ bi('这个项目的表里还没有数据。拉取写入以后，这里会写明规则是否参与确认。', 'This project’s sheet has no data yet. Once a pull has written some, this says whether the rules take part in confirmation.') }}
      </template>
      <template v-else>
        {{ bi('暂时读不到本项目的拉取状态，不能确定规则是否参与确认。', 'The pull status of this project cannot be read, so it is unknown whether the rules take part in confirmation.') }}
      </template>
      {{ bi('规则只给出核对建议，不会自动确认。', 'Rules only suggest what to check. They never confirm anything.') }}
    </p>
    <button
      v-if="governance === 'yes'"
      type="button"
      data-testid="stock-prep-project-material-rules-open-queue"
      @click="emit('open-queue')"
    >{{ bi('去「物料变更确认」', 'Open Material Changes') }}</button>
    <template v-if="open">
      <p v-if="registrationUnread" role="status" data-testid="stock-prep-project-material-rules-unread">
        {{ bi('本项目的登记暂时没有核对上。已打开的规则和未保存的修改都还在，保存时会再核对一次。',
          'The project registration could not be checked just now. The open rules and unsaved edits are still here. Saving checks it again.') }}
        <button type="button" data-testid="stock-prep-project-material-rules-recheck" @click="emit('recheck')">{{ bi('重新核对', 'Check again') }}</button>
      </p>
      <MetaMaterialChangeRules
        ref="editor"
        :sheet-id="sheetId"
        :expected-project-no="projectNo"
        :scope="scope"
        :is-zh="isZh"
        inline
      >
        <template #actions="{ saving }">
          <p v-if="saving" role="status">{{ bi('正在保存，完成后才能收起或离开。', 'Saving. Wait for it to finish before collapsing or leaving.') }}</p>
        </template>
      </MetaMaterialChangeRules>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { StockPrepRefreshStanza } from '../../../services/integration/stockPreparation/refreshState'
import type { IntegrationScope } from '../../../services/integration/workbench'

const MetaMaterialChangeRules = defineAsyncComponent(() => import('../../../multitable/components/MetaMaterialChangeRules.vue'))
const props = defineProps<{
  scope: IntegrationScope
  projectNo: string
  sheetId: string
  /** The server's own refresh state for this project; null when it was not read. */
  refresh: StockPrepRefreshStanza | null
  /** The server has no data for this project yet, so it did not send a refresh state either. */
  noData?: boolean
  /** The last read of the registration gave no answer. The editor stays: it checks again before saving. */
  registrationUnread: boolean
}>()
const emit = defineEmits<{ (e: 'open-queue'): void; (e: 'recheck'): void }>()
const { locale } = useLocale()
const isZh = computed(() => locale.value === 'zh-CN')
const bi = (zh: string, en: string) => isZh.value ? zh : en

const open = ref(false)
const editor = ref<InstanceType<typeof MetaMaterialChangeRules>>()

const governance = computed<'yes' | 'no' | 'unknown'>(() => {
  if (!props.refresh?.readable) return 'unknown'
  return props.refresh.status === 'not_governed' ? 'no' : 'yes'
})
const pendingCount = computed(() => props.refresh?.counts?.pendingConfirm ?? 0)

/** Only asks, and refuses without asking while saving. The page has another editor to ask, and closes both only when both agree. */
function mayLeave(): boolean {
  return !open.value || (editor.value?.confirmRuleLeave() ?? true)
}
/** Closed at once after an agreed leave, so the other checks on the same way out do not ask a second time. */
function close(): void {
  open.value = false
}
defineExpose({
  mayLeave,
  close,
  saving: computed(() => open.value && !!editor.value?.saving),
  dirty: computed(() => open.value && !!editor.value?.dirty),
})

function toggle(): void {
  if (!open.value) open.value = true
  else if (mayLeave()) close()
}
</script>

<style scoped>
.sp-project-rules { min-width: 0; }
.sp-project-rules__head { display: flex; align-items: center; justify-content: space-between; gap: var(--ms-space-3); }
.sp-project-rules h4 { margin: 0; font-size: 14px; }
.sp-project-rules p { margin: 4px 0; color: var(--ms-text-2); }
.sp-project-rules__head button,
.sp-project-rules > button,
.sp-project-rules > p > button { padding: 0; border: 0; background: none; color: var(--sp-accent, var(--ms-color-primary)); font: inherit; text-decoration: underline; cursor: pointer; }
.sp-project-rules button:focus-visible { outline: 2px solid var(--sp-accent, var(--ms-color-primary)); outline-offset: 2px; }
/* The section already carries the title and the page the project. */
.sp-project-rules :deep(.mt-material-rules) { margin-top: var(--ms-space-3); padding: var(--ms-space-3); border: 1px solid var(--ms-border-light); border-radius: 8px; }
.sp-project-rules :deep(.mt-material-rules > header) { margin: 0; }
.sp-project-rules :deep(.mt-material-rules > header > div) { display: none; }
</style>
