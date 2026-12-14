<template>
  <Teleport :to="target ?? 'body'" :disabled="!target">
    <button
      v-bind="$attrs"
      ref="button"
      type="button"
      class="assistant-launcher"
      :class="{ 'assistant-launcher--nav': target }"
      :aria-label="label"
      :title="label"
      aria-haspopup="dialog"
    >
      <ChatDotSquare class="assistant-launcher__icon" aria-hidden="true" focusable="false" />
      <span>{{ label }}</span>
    </button>
  </Teleport>
</template>

<script lang="ts">
import type { InjectionKey, Ref } from 'vue'

export const assistantBrand = {
  name: ['小千', 'Qian'],
  launcher: ['问小千', 'Ask Qian'],
} as const

export const assistantLauncherTargetKey: InjectionKey<Readonly<Ref<HTMLElement | null>>> = Symbol('assistantLauncherTarget')
</script>

<script setup lang="ts">
import { inject, ref } from 'vue'
import { ChatDotSquare } from '@element-plus/icons-vue'

defineOptions({ inheritAttrs: false })
defineProps<{ label: string }>()
const target = inject(assistantLauncherTargetKey, null)
const button = ref<HTMLButtonElement | null>(null)
defineExpose({ button })
</script>

<style scoped>
.assistant-launcher {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: .4rem;
  padding: .35rem .65rem;
  border: 1px solid var(--el-color-primary-light-7);
  border-radius: var(--ms-radius-sm);
  color: var(--ms-color-primary);
  background: var(--el-color-primary-light-9);
  font: inherit;
  cursor: pointer;
}
.assistant-launcher--nav {
  flex: 0 0 auto;
  white-space: nowrap;
  font-weight: 600;
  height: 36px;
  border-radius: 18px;
  padding: 0 10px;
}
.assistant-launcher--nav:hover,
.assistant-launcher--nav[aria-expanded="true"] {
  background: var(--el-color-primary-light-8);
}
.assistant-launcher:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.assistant-launcher:disabled { cursor: default; opacity: .5; }
.assistant-launcher__icon { width: 19px; height: 19px; fill: currentColor; }
</style>
