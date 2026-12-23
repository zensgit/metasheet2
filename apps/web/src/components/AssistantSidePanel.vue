<template>
  <aside
    class="assistant-side-panel"
    role="dialog"
    :aria-labelledby="titleId"
    :aria-describedby="scope ? scopeId : undefined"
    :aria-busy="busy"
    @keydown.esc.stop.prevent="requestClose"
  >
    <header class="assistant-side-panel__header">
      <div>
        <h2 :id="titleId" ref="heading" tabindex="-1">{{ title }}</h2>
        <p v-if="scope" :id="scopeId">{{ scope }}</p>
      </div>
      <button
        type="button"
        class="assistant-side-panel__close"
        :disabled="closeDisabled"
        data-testid="assistant-close"
        @click="requestClose"
      >{{ closeLabel }}</button>
    </header>
    <div class="assistant-side-panel__content">
      <slot />
    </div>
  </aside>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref, useId } from 'vue'

const props = defineProps<{
  title: string
  scope?: string
  closeLabel: string
  busy?: boolean
  closeDisabled?: boolean
  returnFocus?: HTMLElement | null
}>()
const emit = defineEmits<{ close: [] }>()
const titleId = useId()
const scopeId = useId()
const heading = ref<HTMLHeadingElement | null>(null)

onMounted(() => heading.value?.focus({ preventScroll: true }))

async function requestClose() {
  if (props.closeDisabled) return
  const trigger = props.returnFocus
  emit('close')
  await nextTick()
  if (trigger?.isConnected) trigger.focus({ preventScroll: true })
}
</script>

<style scoped>
.assistant-side-panel {
  position: fixed;
  z-index: 40;
  inset-block: 0;
  inset-inline-end: 0;
  display: flex;
  flex-direction: column;
  width: min(32rem, 100%);
  box-sizing: border-box;
  background: var(--ms-bg-card, white);
  border-inline-start: 1px solid var(--ms-border-light, #e5e7eb);
  box-shadow: 0 0 32px rgb(17 24 39 / 15%);
  color: var(--ms-text-1, #111827);
  font-size: 13px;
}
.assistant-side-panel__header {
  display: flex;
  justify-content: space-between;
  align-items: start;
  gap: var(--ms-space-3, 12px);
  padding: var(--ms-space-4, 16px);
  padding-block-start: max(var(--ms-space-4, 16px), env(safe-area-inset-top, 0px));
  border-bottom: 1px solid var(--ms-border-light, #e5e7eb);
}
.assistant-side-panel__header > div { min-width: 0; }
.assistant-side-panel__header h2 { margin: 0; font-size: 17px; line-height: 1.4; }
.assistant-side-panel__header p {
  margin: var(--ms-space-1, 4px) 0 0;
  color: var(--ms-text-2, #475569);
  overflow-wrap: anywhere;
}
.assistant-side-panel__close {
  padding: var(--ms-space-2, 8px);
  flex-shrink: 0;
  background: var(--ms-bg-card, white);
  color: var(--ms-text-2, #475569);
  border: 1px solid var(--ms-border-light, #e5e7eb);
  border-radius: var(--ms-radius-sm, 4px);
  font: inherit;
  cursor: pointer;
}
.assistant-side-panel__close:disabled { opacity: .5; cursor: not-allowed; }
.assistant-side-panel__content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: var(--ms-space-4, 16px);
  padding-block-end: max(var(--ms-space-4, 16px), env(safe-area-inset-bottom, 0px));
}
@media (max-width: 600px) {
  .assistant-side-panel { width: 100%; border-inline-start: 0; }
}
</style>
