<template>
  <div v-if="version" class="version-notice" role="status">
    <span>{{ isZh
      ? '系统已升级，刷新页面后即可使用新版本。请先保存正在填写的内容。'
      : 'A new version is available. Save your work before refreshing the page.' }}</span>
    <button type="button" @click="refresh">{{ isZh ? '刷新' : 'Refresh' }}</button>
    <button type="button" @click="dismiss">{{ isZh ? '稍后' : 'Later' }}</button>
  </div>
</template>

<script setup lang="ts">
import { toRef } from 'vue'
import { useLocale } from '../composables/useLocale'
import { useNewVersionNotice } from '../composables/useNewVersionNotice'

const props = defineProps<{ enabled: boolean }>()
const { isZh } = useLocale()
const { version, dismiss } = useNewVersionNotice(toRef(props, 'enabled'))

function refresh() {
  location.reload()
}
</script>

<style scoped>
.version-notice {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 8px 16px;
  background: var(--el-color-primary-light-9);
  color: var(--ms-text-1);
  font-size: 14px;
}

button {
  padding: 6px 12px;
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
}

button:focus-visible {
  outline: 2px solid var(--ms-color-primary);
  outline-offset: 2px;
}
</style>
