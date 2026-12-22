<template>
  <article
    class="connector-card"
    :data-testid="`connector-card-${system.id}`"
  >
    <header class="connector-card__head">
      <strong class="connector-card__name">{{ displayName }}</strong>
      <span class="connector-card__kind">{{ kindText }}</span>
      <span class="connector-card__status">
        <i
          class="connector-card__dot"
          :data-status="statusKey"
          aria-hidden="true"
        ></i>
        {{ statusText }}
      </span>
    </header>

    <p class="connector-card__tested">{{ lastTestedText }}</p>
    <p v-if="system.hasLastError" class="connector-card__tested-error">
      {{ bi('上次测试未通过', 'Last test did not pass') }}
    </p>

    <p class="connector-card__consumers">
      <span class="connector-card__label">{{ bi('使用方', 'Used by') }}</span>
      {{ consumersText }}
    </p>

    <p
      v-if="system.writeCapability?.fenced"
      class="connector-card__fence"
    >{{ fenceNotice }}</p>
    <p
      v-if="system.writeCapability?.fenced && isSqlKind"
      class="connector-card__fence"
    >{{ bi('写入已围栏', 'Writes are fenced') }}</p>

    <div v-if="testMessage" class="connector-card__test-result">{{ testMessage }}</div>

    <ul
      class="connector-card__ops"
      :data-testid="`connector-card-ops-${system.id}`"
    >
      <li v-for="op in operations" :key="op.id">{{ operationLabel(op) }}</li>
    </ul>

    <p v-if="isYidaKind" class="connector-card__configure">
      {{ bi('请在备料工作台配置', 'Configure in the stock-prep workbench') }}
      <router-link class="connector-card__link" to="/stock-prep">{{ bi('去配置', 'Configure') }}</router-link>
    </p>
    <p v-else-if="isPlmKind" class="connector-card__configure">
      <router-link class="connector-card__link" to="/plm">{{ bi('去配置', 'Configure') }}</router-link>
    </p>

    <p
      v-if="actionMessage"
      class="connector-card__action-message"
      :data-testid="`connector-card-action-${system.id}`"
    >{{ actionMessage }}</p>

    <footer class="connector-card__foot">
      <button
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-test-${system.id}`"
        :disabled="busy"
        @click="emit('test')"
      >{{ testing ? bi('测试中…', 'Testing…') : bi('测试连接', 'Test connection') }}</button>
      <button
        v-if="system.status === 'inactive'"
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-enable-${system.id}`"
        :disabled="busy"
        @click="emit('enable')"
      >{{ bi('启用', 'Enable') }}</button>
      <button
        v-else
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-disable-${system.id}`"
        :disabled="busy"
        @click="emit('disable')"
      >{{ bi('停用', 'Disable') }}</button>
      <button
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-delete-${system.id}`"
        :disabled="busy"
        @click="emit('delete')"
      >{{ bi('删除', 'Delete') }}</button>
    </footer>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { ReadSourceConfigRow } from '../../services/integration/readSourceConfigs'
import type {
  IntegrationHubBilingualLabel,
  IntegrationHubConsumer,
  IntegrationHubSystem,
} from '../../services/integration/workbench'

const props = defineProps<{
  system: IntegrationHubSystem
  operations: ReadSourceConfigRow[]
  testing?: boolean
  acting?: boolean
  testMessage?: string
  actionMessage?: string
}>()

const emit = defineEmits<{
  test: []
  disable: []
  enable: []
  delete: []
}>()

const busy = computed(() => Boolean(props.testing || props.acting))

const { locale } = useLocale()

function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

function label(value: IntegrationHubBilingualLabel | undefined): string {
  if (!value) return ''
  return locale.value === 'zh-CN' ? value.zh : value.en
}

const displayName = computed(() => {
  const name = typeof props.system.name === 'string' ? props.system.name.trim() : ''
  return name || bi('未命名系统', 'Unnamed system')
})

const kindText = computed(() => label(props.system.kindLabel))

const statusKey = computed(() => {
  const status = props.system.status
  if (status === 'active' || status === 'inactive' || status === 'error') return status
  return 'unknown'
})

const statusText = computed(() => {
  if (props.system.status === 'active') return bi('可用', 'Available')
  if (props.system.status === 'inactive') return bi('已停用', 'Disabled')
  if (props.system.status === 'error') return bi('异常', 'Error')
  return bi('状态未知', 'Unknown')
})

function formatTimestamp(value: string): string {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return parsed.toISOString().slice(0, 16).replace('T', ' ')
}

const lastTestedText = computed(() => {
  if (props.system.lastTestedAt) {
    return bi(
      `上次测试 ${formatTimestamp(props.system.lastTestedAt)}`,
      `Last tested ${formatTimestamp(props.system.lastTestedAt)}`,
    )
  }
  return bi('尚未测试', 'Not tested yet')
})

function consumerText(consumer: IntegrationHubConsumer): string {
  const base = label(consumer.label)
  if (consumer.name) return `${base}: ${consumer.name}`
  if (consumer.count > 1) return `${base} ×${consumer.count}`
  return base
}

const consumersText = computed(() => {
  const consumers = Array.isArray(props.system.consumers) ? props.system.consumers : []
  if (consumers.length === 0) return bi('暂无', 'None')
  return consumers.map(consumerText).join('、')
})

const fenceNotice = computed(() => label(props.system.writeCapability?.notice))

const kindToken = computed(() => String(props.system.kind || '').toLowerCase())

const isPlmKind = computed(() => kindToken.value.startsWith('plm:'))

const isYidaKind = computed(() => kindToken.value.includes('yida'))

const isSqlKind = computed(() => kindToken.value.includes('sql'))

function operationLabel(op: ReadSourceConfigRow): string {
  const objectName = op.object || bi('未命名对象', 'Unnamed object')
  const modeName = op.mode || bi('未知模式', 'unknown mode')
  return bi(`读取 ${objectName}（${modeName}）`, `Read ${objectName} (${modeName})`)
}
</script>

<style scoped>
.connector-card {
  display: flex;
  flex-direction: column;
  gap: var(--ms-space-2);
  padding: var(--ms-space-4);
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-md);
  box-shadow: var(--ms-shadow-card);
}

.connector-card__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.connector-card__name {
  color: var(--ms-text-1);
  font-weight: var(--ms-font-weight-title);
}

.connector-card__kind {
  color: var(--ms-text-2);
  background: var(--ms-bg-page);
  border-radius: var(--ms-radius-lg);
  padding: var(--ms-space-1) var(--ms-space-2);
}

.connector-card__status {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: var(--ms-space-2);
  color: var(--ms-text-2);
}

.connector-card__dot {
  width: var(--ms-space-2);
  height: var(--ms-space-2);
  border-radius: var(--ms-radius-lg);
  background: var(--ms-color-info);
  display: inline-block;
}

.connector-card__dot[data-status='active'] {
  background: var(--ms-color-success);
}

.connector-card__dot[data-status='inactive'] {
  background: var(--ms-color-info);
}

.connector-card__dot[data-status='error'] {
  background: var(--ms-color-danger);
}

.connector-card__tested,
.connector-card__consumers,
.connector-card__configure,
.connector-card__test-result,
.connector-card__action-message {
  margin: 0;
  color: var(--ms-text-2);
}

.connector-card__tested-error,
.connector-card__fence {
  margin: 0;
  color: var(--ms-color-danger);
}

.connector-card__label {
  color: var(--ms-text-3);
  margin-right: var(--ms-space-2);
}

.connector-card__ops {
  margin: 0;
  padding-left: var(--ms-space-4);
  color: var(--ms-text-2);
}

.connector-card__link {
  color: var(--ms-color-primary);
  margin-left: var(--ms-space-2);
}

.connector-card__foot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.connector-card__button {
  height: var(--ms-control-height);
  padding: 0 var(--ms-space-3);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
}

.connector-card__button:disabled {
  color: var(--ms-text-3);
  cursor: default;
}
</style>
