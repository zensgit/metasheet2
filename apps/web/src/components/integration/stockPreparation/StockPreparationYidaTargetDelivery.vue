<template>
  <section class="yida-delivery" data-testid="sp-target-delivery" aria-label="推送核对">
    <YidaDeliveryManifest v-if="review" :items="review" :column-label="columnLabel" confirming data-testid="sp-batch-final">
      <div class="yida-delivery__actions">
        <button type="button" data-testid="sp-batch-back" @click="review = null">返回调整</button>
        <button type="button" class="primary" data-testid="sp-batch-confirm" @click="confirmReview">
          确认授权这 {{ review.length }} 项（不发送）
        </button>
      </div>
    </YidaDeliveryManifest>
    <template v-else>
      <header>
        <strong>推送核对</strong>
        <button type="button" data-testid="sp-target-preview" :disabled="busy || !settings.length || !rows.length" @click="preview">
          预览 {{ rows.length }} 条记录 × {{ settings.length }} 个目标
        </button>
      </header>
      <p>按每个目标的来源范围分别筛选。预览与授权均不会向宜搭写入业务记录。</p>
      <p v-if="rows.length < selectedIds.length">已合并 {{ selectedIds.length - rows.length }} 次重复选行。</p>
      <p v-if="progress" role="status" data-testid="sp-batch-progress">{{ progress }}</p>
      <YidaDeliveryManifest v-if="approved.length" :items="approved" :column-label="columnLabel" data-testid="sp-batch-send-list" />
      <button
        type="button" class="primary yida-delivery__send" data-testid="sp-target-send-approved"
        :disabled="busy || !approved.length" @click="sendApproved()"
      >
        发送已授权项（{{ approved.length }}）
      </button>
      <div v-if="active.length" class="yida-delivery__selection">
        <p data-testid="sp-batch-counts">{{ summary(active) }}</p>
        <div class="yida-delivery__actions">
          <label>
            <input
              type="checkbox" data-testid="sp-batch-all" :disabled="busy || !eligibleItems.length"
              :checked="allSelected(eligibleItems)" :indeterminate="partial(eligibleItems)" @change="select(eligibleItems, $event)"
            >
            全选可授权项
          </label>
          <strong data-testid="sp-batch-size">已选 {{ deliverySize(selected) }}</strong>
          <button type="button" data-testid="sp-batch-review" :disabled="busy || !selected.length" @click="beginReview">
            核对授权清单
          </button>
        </div>
      </div>
      <section v-for="group in groups" :key="group.key" class="yida-delivery__group" :data-testid="'sp-batch-group-' + group.key">
        <header>
          <strong>{{ group.title }}（{{ group.entries.length }} 项）</strong>
          <label v-if="!group.historical">
            <input
              type="checkbox" data-testid="sp-batch-target" :disabled="busy || !group.pickable.length"
              :checked="allSelected(group.pickable)" :indeterminate="partial(group.pickable)" @change="select(group.pickable, $event)"
            >
            选择此目标可授权项
          </label>
        </header>
        <p v-if="group.historical">历史授权和投递只供核对、撤销或按原条件重试，不加入本次清单。</p>
        <p v-else>{{ summary(group.entries) }}</p>
        <article
          v-for="item in group.entries" :key="item.round + ':' + item.key"
          :data-testid="(item.blockedByHistory ? 'sp-duplicate-' : 'sp-delivery-') + item.key"
        >
          <header>
            <label>
              <input v-if="eligible(item)" v-model="item.selected" type="checkbox" :disabled="busy" data-testid="sp-batch-pick">
              <strong>{{ item.setting.name }} · {{ item.hideContent ? item.recordId : item.label }}</strong>
              <small v-if="!item.hideContent && item.label !== item.recordId">{{ item.recordId }}</small>
            </label>
            <span role="status">{{ status(item) }}</span>
          </header>
          <p>{{ item.setting.config.target.appType }} / {{ item.setting.config.target.formUuid }} · 配置 v{{ item.setting.version }}</p>
          <template v-if="item.preview">
            <details v-if="!item.hideContent" open>
              <summary>实际发送字段和值</summary>
              <dl>
                <template v-for="(value, key) in item.preview.payload" :key="key">
                  <dt>{{ columnLabel(item, String(key)) }}</dt><dd><YidaFieldValue :value="value" /></dd>
                </template>
              </dl>
            </details>
            <p v-else>当前无法确认来源读取权限，已隐藏字段内容。</p>
            <p v-if="item.grant">授权号 <code>{{ item.grant.grantId }}</code> · 有效至 {{ new Date(item.grant.expiresAt).toLocaleString() }}</p>
            <p v-if="retryable(item)" data-testid="sp-retry-note">这一项没有发送到宜搭。请先确认能连上宜搭，再在授权到期前重试，只能重试一次；重试前不要修改这一行。到期后，这一行不能再推送到此目标。</p>
            <div class="yida-delivery__actions">
              <template v-if="eligible(item) || (item.approvalUnknown && current(item))">
                <label>
                  <input v-model="item.checked" type="checkbox" :disabled="busy" data-testid="sp-approve-check">
                  {{ item.approvalUnknown ? '确认按原确认号重试此项授权' : '确认仅授权此项' }}
                </label>
                <button type="button" :disabled="busy || !item.checked" data-testid="sp-approve" @click="authorize(item)">
                  {{ item.approvalUnknown ? '重试原授权' : '授权一次' }}
                </button>
              </template>
              <template v-if="item.grant">
                <button v-if="sendable(item)" type="button" class="primary" :disabled="busy" data-testid="sp-send" @click="sendApproved(item)">发送此项</button>
                <button type="button" :disabled="busy" data-testid="sp-observe" @click="observe(item)">核对记录</button>
                <button v-if="revocable(item)" type="button" data-testid="sp-revoke" :disabled="busy" @click="revoke(item)">撤销授权</button>
                <template v-if="retryable(item)">
                  <label><input v-model="item.retryChecked" type="checkbox" :disabled="busy" data-testid="sp-retry-check"> 确认仅重试此失败项一次</label>
                  <button type="button" data-testid="sp-retry" :disabled="busy || !item.retryChecked" @click="retry(item)">仅重试此项</button>
                </template>
              </template>
            </div>
          </template>
          <p v-if="item.error" role="alert">{{ unref(item.error) }}</p>
        </article>
      </section>
    </template>
  </section>
</template>

<script setup lang="ts">
import { unref } from 'vue'
import { deliverySize, useYidaTargetDelivery, type YidaCellLookup, type YidaDelivery } from '../../../composables/useYidaTargetDelivery'
import type { YidaOwnerClient } from '../../../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField } from '../../../multitable/types'
import YidaDeliveryManifest from './StockPreparationYidaDeliveryManifest.vue'
import YidaFieldValue from './StockPreparationYidaFieldValue.vue'

const props = defineProps<{
  client: YidaOwnerClient
  settings: readonly YidaTargetSetting[]
  fields: readonly MetaField[]
  selectedIds: readonly string[]
  labels: Readonly<Record<string, string>>
  readCell?: YidaCellLookup
}>()
const emit = defineEmits<{ busy: [busy: boolean]; hideLabel: [recordId: string] }>()
const { active, approved, busy, eligibleItems, groups, progress, review, rows, selected, authorize, beginReview, confirmReview,
  credentialsChanged, current, eligible, observe, preview, recheckRetries, retry, retryable, revocable, revoke, sendApproved, sendable, status, summary } =
  useYidaTargetDelivery(props, value => emit('busy', value), id => emit('hideLabel', id))

// A denied history read invalidates prior previews of the same row, even if
// the grant itself still needs to be revoked or observed.
function hideHistory(recordId: string) {
  for (const group of groups.value) {
    if (!group.historical) continue
    for (const item of group.entries) if (item.recordId === recordId) item.hideContent = true
  }
}
defineExpose({ preview, hideHistory, recheckRetries, credentialsChanged })

function allSelected(items: YidaDelivery[]) { return !!items.length && items.every(item => item.selected) }
function partial(items: YidaDelivery[]) { return items.some(item => item.selected) && !allSelected(items) }
function select(items: YidaDelivery[], event: Event) {
  if (!busy.value) for (const item of items) item.selected = (event.currentTarget as HTMLInputElement).checked
}
function columnLabel(item: YidaDelivery, key: string) {
  const source = item.setting.config.fieldMap.find(entry => entry.target === key)?.source
  const column = item.setting.columns.find(col => col.source === source)
  const field = props.fields.find(field => field.id === column?.fieldId)
  return field ? `${field.name} → ${key}` : key
}
</script>

<style scoped>
.yida-delivery, .yida-delivery__group, .yida-delivery__selection, .yida-delivery article { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.yida-delivery header, .yida-delivery__actions, .yida-delivery label { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.yida-delivery article, .yida-delivery__selection { padding: 12px; border: 1px solid var(--ms-border-light); border-radius: 8px; }
.yida-delivery__selection { background: var(--ms-bg-page); }
.yida-delivery__group { margin-top: 4px; }
.yida-delivery__send { justify-self: start; }
.yida-delivery header { justify-content: space-between; }
.yida-delivery dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
.yida-delivery dt, .yida-delivery dd { margin: 0; padding-block: 6px; border-bottom: 1px solid var(--ms-border-light); overflow-wrap: anywhere; white-space: pre-wrap; }
.yida-delivery small, .yida-delivery p { margin: 0; color: var(--ms-text-2); overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .yida-delivery dl { grid-template-columns: 1fr; }
  .yida-delivery dt, .yida-delivery dd { padding-block: 2px; border: 0; }
  .yida-delivery dt { color: var(--ms-text-2); }
}
</style>
