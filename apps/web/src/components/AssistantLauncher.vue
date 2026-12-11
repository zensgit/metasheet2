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
      <span v-if="!target">{{ label }}</span>
    </button>
  </Teleport>
</template>

<script lang="ts">
import type { InjectionKey, Ref } from 'vue'

export const assistantBrand = {
  name: ['小维', 'Xiaowei'],
  launcher: ['问小维', 'Ask Xiaowei'],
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
  flex: 0 0 36px;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: var(--ms-text-2);
  background: transparent;
}
.assistant-launcher--nav:hover,
.assistant-launcher--nav[aria-expanded="true"] {
  color: var(--ms-text-1);
  background: var(--el-color-info-light-9);
}
.assistant-launcher:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
.assistant-launcher:disabled { cursor: default; opacity: .5; }
.assistant-launcher__icon { width: 19px; height: 19px; fill: currentColor; }
</style>
