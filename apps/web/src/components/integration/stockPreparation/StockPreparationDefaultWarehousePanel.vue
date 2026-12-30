<template>
  <section class="stock-prep-default-warehouse" data-testid="stock-prep-default-warehouse-panel">
    <h3>{{ say('title') }}</h3>
    <template v-if="canRead">
      <p class="stock-prep-default-warehouse__help">{{ say('code_help') }}</p>
      <p class="stock-prep-default-warehouse__help">{{ say('unset_help') }}</p>
      <div v-if="readError" class="stock-prep-default-warehouse__read-error">
        <p class="stock-prep-default-warehouse__error" role="alert" data-testid="stock-prep-default-warehouse-read-error">
          {{ readError === 'not_permitted' ? say('read_not_permitted') : say('read_failed') }}
        </p>
        <button type="button" data-testid="stock-prep-default-warehouse-retry" :disabled="readBusy" @click="retryRead">
          {{ readBusy ? say('loading') : say('retry') }}
        </button>
      </div>
      <template v-if="current">
        <p data-testid="stock-prep-default-warehouse-current">
          {{ say('current') }}:
          <code v-if="current.warehouseCode">{{ current.warehouseCode }}</code>
          <span v-else>{{ say('unset') }}</span>
        </p>
        <label class="stock-prep-default-warehouse__label" for="stock-prep-default-warehouse-input">{{ say('label') }}</label>
        <input
          id="stock-prep-default-warehouse-input"
          data-testid="stock-prep-default-warehouse-input"
          type="text"
          :value="draft"
          :disabled="busy || !canSet"
          autocomplete="off"
          @input="edit(($event.target as HTMLInputElement).value)"
        >
        <div v-if="canSet" class="stock-prep-default-warehouse__actions">
          <button type="button" data-testid="stock-prep-default-warehouse-save" :disabled="busy || !dirty" @click="save">
            {{ busy ? say('saving') : say('save') }}
          </button>
          <span>{{ say('clear_hint') }}</span>
        </div>
        <p v-else class="stock-prep-default-warehouse__help" data-testid="stock-prep-default-warehouse-readonly">{{ say('admin_only') }}</p>
        <p
          v-if="notice"
          class="stock-prep-default-warehouse__notice"
          :class="{ 'stock-prep-default-warehouse__error': notice.kind !== 'saved' && notice.kind !== 'unchanged' }"
          data-testid="stock-prep-default-warehouse-result"
          :data-result="notice.kind"
          role="status"
        >
          {{ noticeText }}
        </p>
        <p v-if="notice?.kind === 'conflict' && !readError" data-testid="stock-prep-default-warehouse-latest">
          {{ say('latest') }}:
          <code v-if="current.warehouseCode">{{ current.warehouseCode }}</code>
          <span v-else>{{ say('unset') }}</span>
        </p>
      </template>
      <p v-else-if="!readError" class="stock-prep-default-warehouse__help">{{ say('loading') }}</p>
    </template>
    <p v-else class="stock-prep-default-warehouse__error" role="alert" data-testid="stock-prep-default-warehouse-readonly">
      {{ say('read_not_permitted') }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { useAuth } from '../../../composables/useAuth'
import type { IntegrationScope } from '../../../services/integration/workbench'
import {
  createStockPreparationDefaultWarehouseApi,
  StockPreparationDefaultWarehouseCallError,
  STOCK_PREP_DEFAULT_WAREHOUSE_INVALID_CODE,
  STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT_CODE,
  type StockPrepDefaultWarehouseSetting,
} from '../../../services/integration/stockPreparation/defaultWarehouse'
import { grantedStockPrepCapabilities } from '../../../services/integration/stockPreparation/workbenchAccess'

const props = withDefaults(defineProps<{ scope?: IntegrationScope }>(), { scope: () => ({}) })
const { locale } = useLocale()
const auth = useAuth()
const zh = computed(() => locale.value === 'zh-CN')
const COPY = {
  title: { zh: '默认发料仓库', en: 'Default issuing warehouse' },
  code_help: { zh: '请填 K3 里的仓库编码，不是仓库名称。', en: 'Enter the warehouse code in K3, not the warehouse name.' },
  unset_help: { zh: '没设置时，没有仓库的行会标为待核。', en: 'When this is unset, rows without a warehouse are marked for review.' },
  current: { zh: '当前值', en: 'Current value' },
  unset: { zh: '未设置', en: 'Not set' },
  label: { zh: 'K3 仓库编码', en: 'K3 warehouse code' },
  save: { zh: '保存', en: 'Save' },
  saving: { zh: '保存中…', en: 'Saving…' },
  clear_hint: { zh: '清空内容后保存即可取消默认仓库。', en: 'Save an empty value to clear the default warehouse.' },
  admin_only: { zh: '只有备料管理员可以修改默认发料仓库。', en: 'Only a stock-preparation administrator can change the default warehouse.' },
  loading: { zh: '读取中…', en: 'Loading…' },
  retry: { zh: '重新读取', en: 'Reload' },
  read_failed: { zh: '读取默认发料仓库失败，请重新读取。', en: 'Failed to load the default warehouse. Reload to try again.' },
  read_not_permitted: { zh: '没有权限查看默认发料仓库。', en: 'You do not have permission to view the default warehouse.' },
  saved: { zh: '已保存默认发料仓库。', en: 'Default warehouse saved.' },
  unchanged: { zh: '值没有变化，无需保存。', en: 'The value is unchanged; nothing was saved.' },
  conflict: { zh: '版本冲突：你正在输入的内容已保留，请对照最新值后再保存。', en: 'Version conflict: your input was kept. Compare it with the latest value before saving again.' },
  not_permitted: { zh: '没有权限修改默认发料仓库。', en: 'You do not have permission to change the default warehouse.' },
  failed: { zh: '保存失败，请稍后重试；你正在输入的内容已保留。', en: 'Save failed. Try again later; your input was kept.' },
  invalid: { zh: '编码最长 64 个字符，且不能含控制字符。', en: 'The code can contain at most 64 characters and no control characters.' },
  latest: { zh: '最新值', en: 'Latest value' },
} as const
type CopyKey = keyof typeof COPY
function say(key: CopyKey): string {
  return zh.value ? COPY[key].zh : COPY[key].en
}

const capabilities = computed(() => grantedStockPrepCapabilities(auth.getAccessSnapshot()))
const canRead = computed(() => capabilities.value.includes('defaultWarehouse.read'))
const canSet = computed(() => capabilities.value.includes('defaultWarehouse.set'))
const api = computed(() => createStockPreparationDefaultWarehouseApi(props.scope))
const current = ref<StockPrepDefaultWarehouseSetting | null>(null)
const draft = ref('')
const busy = ref(false)
const readBusy = ref(false)
const readError = ref<'failed' | 'not_permitted' | null>(null)
type Notice = { kind: 'saved' | 'unchanged' | 'conflict' | 'not_permitted' | 'failed' | 'invalid' }
const notice = ref<Notice | null>(null)
const dirty = computed(() => Boolean(current.value) && draft.value.trim() !== (current.value?.warehouseCode ?? ''))
const noticeText = computed(() => notice.value ? say(notice.value.kind) : '')
let scopeGeneration = 0
let readTicket = 0
let saveTicket = 0

async function refresh(preserveDraft: boolean, generation = scopeGeneration): Promise<void> {
  if (generation !== scopeGeneration || !canRead.value) return
  const ticket = ++readTicket
  const client = api.value
  readBusy.value = true
  const currentRequest = () => generation === scopeGeneration && ticket === readTicket
  try {
    const setting = await client.get()
    if (!currentRequest()) return
    current.value = setting
    readError.value = null
    if (!preserveDraft) draft.value = setting.warehouseCode ?? ''
  } catch (error) {
    if (!currentRequest()) return
    readError.value = error instanceof StockPreparationDefaultWarehouseCallError && error.status === 403 ? 'not_permitted' : 'failed'
  } finally {
    if (currentRequest()) readBusy.value = false
  }
}

function edit(value: string): void {
  draft.value = value
  if (notice.value?.kind === 'saved' || notice.value?.kind === 'unchanged') notice.value = null
}

function retryRead(): void {
  void refresh(dirty.value)
}

async function save(): Promise<void> {
  const setting = current.value
  if (!setting || !canSet.value || busy.value || !dirty.value) return
  const generation = scopeGeneration
  const ticket = ++saveTicket
  const client = api.value
  const currentRequest = () => generation === scopeGeneration && ticket === saveTicket
  busy.value = true
  try {
    const result = await client.set(setting.version, draft.value.trim())
    if (!currentRequest()) return
    current.value = result.setting
    draft.value = result.setting.warehouseCode ?? ''
    readError.value = null
    notice.value = { kind: result.written ? 'saved' : 'unchanged' }
  } catch (error) {
    if (!currentRequest()) return
    const conflict = error instanceof StockPreparationDefaultWarehouseCallError
      && error.code === STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT_CODE
    if (conflict) {
      notice.value = { kind: 'conflict' }
      await refresh(true, generation)
    } else if (error instanceof StockPreparationDefaultWarehouseCallError && error.code === STOCK_PREP_DEFAULT_WAREHOUSE_INVALID_CODE) {
      notice.value = { kind: 'invalid' }
    } else {
      notice.value = { kind: error instanceof StockPreparationDefaultWarehouseCallError && error.status === 403 ? 'not_permitted' : 'failed' }
    }
  } finally {
    if (currentRequest()) busy.value = false
  }
}

watch(
  [() => props.scope.tenantId, () => props.scope.workspaceId, canRead],
  () => {
    scopeGeneration += 1
    readTicket += 1
    saveTicket += 1
    busy.value = false
    readBusy.value = false
    notice.value = null
    readError.value = null
    current.value = null
    draft.value = ''
    void refresh(false, scopeGeneration)
  },
  { immediate: true },
)
onUnmounted(() => {
  scopeGeneration += 1
  readTicket += 1
  saveTicket += 1
})
</script>

<style scoped>
.stock-prep-default-warehouse h3 { margin: 0 0 8px; font-size: 16px; }
.stock-prep-default-warehouse__help { color: #4b5563; font-size: 13px; }
.stock-prep-default-warehouse__label { display: block; margin: 12px 0 4px; font-weight: 600; }
.stock-prep-default-warehouse input { box-sizing: border-box; width: min(100%, 32rem); padding: 6px 8px; }
.stock-prep-default-warehouse__actions { display: flex; gap: 12px; align-items: center; margin-top: 10px; }
.stock-prep-default-warehouse__error { color: #b91c1c; }
.stock-prep-default-warehouse__notice { margin-top: 10px; }
.stock-prep-default-warehouse__read-error { margin: 8px 0; }
</style>
