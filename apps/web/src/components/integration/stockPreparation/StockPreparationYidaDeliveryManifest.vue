<template>
  <section class="delivery-list">
    <header>
      <strong>{{ confirming ? '本次授权清单' : '本次发送清单' }}</strong>
      <span>{{ deliverySize(items) }}</span>
    </header>
    <p v-if="confirming">
      请逐项核对来源、表单和实际写入内容。每项单独授权一次，最长有效 15 分钟。确认后仍需另行点击发送。
    </p>
    <p v-else>下列各项将依次提交。请先检查清单，已失效、未授权及历史项不会加入。</p>
    <ol>
      <li v-for="item in items" :key="item.key">
        <details :open="confirming">
          <summary>
            <strong>{{ item.setting.name }}</strong> · {{ item.label }}
            <span v-if="item.label !== item.recordId">（{{ item.recordId }}）</span>
            <small>{{ item.setting.config.target.appType }} / {{ item.setting.config.target.formUuid }} · 配置 v{{ item.setting.version }}</small>
          </summary>
          <dl v-if="item.preview">
            <template v-for="(value, key) in item.preview.payload" :key="key">
              <dt>{{ columnLabel(item, String(key)) }}</dt><dd><YidaFieldValue :value="value" /></dd>
            </template>
          </dl>
        </details>
      </li>
    </ol>
    <slot />
  </section>
</template>

<script setup lang="ts">
import { deliverySize, type YidaDelivery } from '../../../composables/useYidaTargetDelivery'
import YidaFieldValue from './StockPreparationYidaFieldValue.vue'
defineProps<{
  items: readonly YidaDelivery[]
  confirming?: boolean
  /** Same wording as the preview: a component id alone does not tell the owner which column is being approved. */
  columnLabel: (item: YidaDelivery, key: string) => string
}>()
</script>

<style scoped>
.delivery-list { display: grid; gap: 10px; min-width: 0; padding: 12px; border: 1px solid var(--ms-color-primary); border-radius: 8px; }
.delivery-list header { display: flex; gap: 8px; justify-content: space-between; flex-wrap: wrap; }
.delivery-list ol { margin: 0; padding-left: 24px; }
.delivery-list li { padding-block: 6px; }
.delivery-list li + li { border-top: 1px solid var(--ms-border-light); }
.delivery-list p, .delivery-list small { color: var(--ms-text-2); margin: 0; }
.delivery-list small { display: block; }
.delivery-list dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 4px 12px; margin: 8px 0 0; }
.delivery-list dd { white-space: pre-wrap; margin: 0; }
</style>
