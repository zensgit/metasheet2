<template>
  <article
    class="connector-card"
    :data-testid="`connector-card-${system.id}`"
  >
    <header class="connector-card__head">
      <strong class="connector-card__name">{{ displayName }}</strong>
      <span class="connector-card__kind">{{ kindText }}</span>
      <span
        class="connector-card__status"
        :data-testid="`connector-card-connection-${system.id}`"
        :data-connection="connectionKey"
      >
        <i
          class="connector-card__dot"
          :data-status="connectionKey"
          aria-hidden="true"
        ></i>
        {{ connectionText }}
      </span>
    </header>

    <p v-if="testedAtText" class="connector-card__tested">{{ testedAtText }}</p>
    <p v-if="system.hasLastError" class="connector-card__tested-error">
      {{ bi('上次测试未通过', 'Last test did not pass') }}
    </p>
    <p class="connector-card__flow" :data-testid="`connector-card-flow-${system.id}`">
      {{ flowCallable
        ? bi('可在流程中使用', 'Can be used in a flow')
        : bi('暂不可在流程中使用', 'Cannot be used in a flow yet') }}
    </p>
    <p class="connector-card__operations-state" :data-testid="`connector-card-ops-state-${system.id}`">
      {{ operationsStateText }}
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
    <p v-else-if="isPlmKind && !hasFeature('multiOrgStrict')" class="connector-card__configure">
      <router-link class="connector-card__link" to="/plm">{{ bi('去配置', 'Configure') }}</router-link>
    </p>
    <p
      v-if="isSqlKind"
      class="connector-card__sql-note"
      :data-testid="`connector-card-sql-note-${system.id}`"
    >{{ bi('更换数据库请新建连接', 'To change the database, create a new connection.') }}</p>
    <p
      v-if="writeBlockReason"
      class="connector-card__write-block"
      :data-testid="`connector-card-write-block-${system.id}`"
    >{{ writeBlockReason }}</p>

    <div
      v-if="shared !== undefined"
      class="connector-card__sharing"
      :data-testid="`connector-card-sharing-${system.id}`"
    >
      <p
        v-if="shared"
        class="connector-card__sharing-status"
        :data-testid="`connector-card-shared-${system.id}`"
      >{{ bi('已共享：本租户内有集成读权限、又能编辑自动化规则的成员，可以在规则里使用所有者批准的读取', 'Shared: members of this tenant with integration read permission who can edit automation rules may use the reads its owner approved') }}</p>
      <button
        v-if="shared"
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-unshare-${system.id}`"
        :disabled="busy"
        @click="emit('unshare')"
      >{{ bi('取消共享', 'Stop sharing') }}</button>
      <button
        v-else-if="canWrite"
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-share-${system.id}`"
        :disabled="busy"
        @click="emit('share')"
      >{{ bi('共享', 'Share') }}</button>
    </div>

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
        v-if="readSetup === 'sql_table'"
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-read-setup-${system.id}`"
        :disabled="busy"
        @click="emit('configureRead')"
      >{{ bi('设置读取', 'Set up a read') }}</button>
      <button
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-rename-${system.id}`"
        :disabled="busy || writeBlocked"
        @click="startRename"
      >{{ bi('改名', 'Rename') }}</button>
      <form v-if="renameOpen" class="connector-card__rename-form" @submit.prevent="submitRename">
        <input
          v-model="renameDraft"
          :data-testid="`connector-card-rename-input-${system.id}`"
          autocomplete="off"
        />
        <button
          type="submit"
          class="connector-card__button"
          :data-testid="`connector-card-rename-save-${system.id}`"
          :disabled="busy || writeBlocked"
        >{{ bi('保存名称', 'Save name') }}</button>
      </form>
      <button
        v-if="system.status === 'inactive'"
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-enable-${system.id}`"
        :disabled="busy || writeBlocked"
        @click="emit('enable')"
      >{{ bi('启用', 'Enable') }}</button>
      <button
        v-else
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-disable-${system.id}`"
        :disabled="busy || writeBlocked"
        @click="emit('disable')"
      >{{ bi('停用', 'Disable') }}</button>
      <button
        type="button"
        class="connector-card__button"
        :data-testid="`connector-card-delete-${system.id}`"
        :disabled="busy || writeBlocked"
        @click="emit('delete')"
      >{{ bi('删除', 'Delete') }}</button>
    </footer>
  </article>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { useFeatureFlags } from '../../stores/featureFlags'
import type { ReadSourceConfigRow } from '../../services/integration/readSourceConfigs'
import type {
  IntegrationAdapterMetadata,
  IntegrationHubBilingualLabel,
  IntegrationHubConsumer,
  IntegrationHubSystem,
} from '../../services/integration/workbench'
import { formatLocalTimestamp } from '../../utils/networkErrors'

const props = withDefaults(defineProps<{
  system: IntegrationHubSystem
  operations: ReadSourceConfigRow[]
  flowCallable: boolean
  /** From the adapter list for this kind. Missing means the catalog must not offer read setup. */
  readSetup?: IntegrationAdapterMetadata['readSetup']
  operationsStatus: 'loading' | 'ready' | 'failed'
  writeBlockReason?: string
  testing?: boolean
  acting?: boolean
  canWrite?: boolean
  shared?: boolean
  testMessage?: string
  actionMessage?: string
}>(), {
  // Vue would turn an absent boolean into false, and false offers to share.
  shared: undefined,
})

const emit = defineEmits<{
  test: []
  disable: []
  enable: []
  delete: []
  rename: [name: string, saved: () => void]
  configureRead: []
  share: []
  unshare: []
}>()

const busy = computed(() => Boolean(props.testing || props.acting))
const writeBlocked = computed(() => Boolean(props.writeBlockReason))
const renameOpen = ref(false)
const renameDraft = ref('')

const { locale } = useLocale()
const { hasFeature } = useFeatureFlags()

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

const connectionKey = computed(() => {
  // Reads through a switched-off connection are refused, whatever its last test said.
  if (props.system.status === 'inactive') return 'disabled'
  if (!props.system.lastTestedAt) return 'untested'
  if (props.system.hasLastError || props.system.status === 'error') return 'failed'
  return 'ok'
})

const connectionText = computed(() => {
  if (connectionKey.value === 'disabled') return bi('已停用', 'Disabled')
  if (connectionKey.value === 'untested') return bi('未在这里测试过', 'Not tested here')
  if (connectionKey.value === 'failed') return bi('连不上', 'Does not connect')
  return bi('连得上', 'Connects')
})

const operationsStateText = computed(() => {
  if (props.operationsStatus === 'loading') return bi('正在核对可用操作…', 'Checking usable operations…')
  if (props.operationsStatus === 'failed') return bi('没能查到可用操作', 'Could not check usable operations')
  const count = props.operations.length
  if (count > 0) return bi(`有可用操作（${count}）`, `Usable operations (${count})`)
  return bi('暂无可用操作', 'No usable operations')
})

function formatTimestamp(value: string): string {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return formatLocalTimestamp(parsed).slice(0, 16)
}

const testedAtText = computed(() => {
  if (!props.system.lastTestedAt) return ''
  return bi(
    `上次测试 ${formatTimestamp(props.system.lastTestedAt)}`,
    `Last tested ${formatTimestamp(props.system.lastTestedAt)}`,
  )
})

function startRename(): void {
  if (writeBlocked.value) return
  renameDraft.value = typeof props.system.name === 'string' ? props.system.name.trim() : ''
  renameOpen.value = true
}

function submitRename(): void {
  if (writeBlocked.value) return
  const next = renameDraft.value.trim()
  if (!next) return
  emit('rename', next, () => { renameOpen.value = false })
}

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

// SQL identity for the database-change note and the extra write-fence sentence.
// Whether a read can be set up is `readSetup`, not this.
const isSqlKind = computed(() => kindToken.value.includes('sql'))

/** The words of the rule editor, where these reads are chosen. */
const READ_MODES: Record<string, IntegrationHubBilingualLabel> = {
  single_record: { zh: '单条', en: 'one record' },
  list_page: { zh: '列表', en: 'list' },
  detail_with_lines: { zh: '主从明细', en: 'header with lines' },
  resolver_lookup: { zh: '解析定位', en: 'resolver lookup' },
}

function operationLabel(op: ReadSourceConfigRow): string {
  const objectName = op.object || bi('未命名对象', 'Unnamed object')
  const modeName = label(READ_MODES[op.mode]) || op.mode || bi('未知模式', 'unknown mode')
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

.connector-card__dot[data-status='ok'] {
  background: var(--ms-color-success);
}

.connector-card__dot[data-status='untested'] {
  background: var(--ms-color-info);
}

.connector-card__dot[data-status='failed'] {
  background: var(--ms-color-danger);
}

.connector-card__tested,
.connector-card__consumers,
.connector-card__configure,
.connector-card__test-result,
.connector-card__action-message,
.connector-card__flow,
.connector-card__operations-state,
.connector-card__sql-note {
  margin: 0;
  color: var(--ms-text-2);
}

.connector-card__tested-error,
.connector-card__fence,
.connector-card__write-block {
  margin: 0;
  color: var(--ms-color-danger);
}

.connector-card__sharing {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.connector-card__sharing-status {
  margin: 0;
  color: var(--ms-text-2);
}

.connector-card__rename-form {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}

.connector-card__rename-form input {
  height: var(--ms-control-height);
  padding: 0 var(--ms-space-2);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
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
