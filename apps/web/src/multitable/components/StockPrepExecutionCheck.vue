<template>
  <div class="execution-check">
    <button type="button" :aria-expanded="expanded" :disabled="busy && !!detail" @click="toggle">
      {{ expanded ? t('收起数量核实', 'Hide quantity checks') : t('核实未执行数量', 'Verify unexecuted quantity') }}
    </button>
    <template v-if="expanded">
      <p v-if="busy && !detail" role="status">{{ t('正在读取岗位核实记录…', 'Loading role checks…') }}</p>
      <div v-else-if="failure || !detail" role="status">
        {{ failure === 'write' ? t('提交结果待核对，请重新读取岗位记录。', 'Reload the role checks to verify the submission.')
          : failure ? t('读取失败，请重读岗位记录。', 'Could not load the role checks. Try reading again.')
          : t('此物料当前无法核实。', 'Quantity checks are unavailable for this material.') }}
        <button v-if="failure" type="button" @click="read">{{ t('重读岗位记录', 'Reload role checks') }}</button>
      </div>
      <template v-else>
        <p>{{ t(`第 ${detail.snapshotVersion} 批`, `Batch ${detail.snapshotVersion}`) }}</p>
        <p>{{ t('型号', 'Model') }} {{ detail.componentSpec }} · {{ t('原总量', 'Original total') }} {{ detail.totalQuantity }} {{ detail.designUnit }}</p>
        <strong role="status">{{ statusLabel[detail.status] }}</strong>
        <small>{{ t('采购和仓库须由不同经办人核实相同的未执行数量，才可用于只读复核。登记不会直接扣减物料数量。', 'Procurement and warehouse must have different people verify the same unexecuted quantity for read-only review. Recording a check does not deduct material quantities.') }}</small>
        <div v-if="refreshPrompt && hasDraft" class="execution-check__role">
          <span>{{ t('刷新将清空未登记的数量。', 'Refreshing will clear the quantities you have not recorded.') }}</span>
          <button type="button" @click="read">{{ t('清空并刷新', 'Discard and refresh') }}</button>
          <button type="button" @click="refreshPrompt = false">{{ t('保留草稿', 'Keep draft') }}</button>
        </div>
        <button v-else type="button" :disabled="busy" @click="requestRefresh">{{ t('刷新核实记录', 'Refresh role checks') }}</button>
        <div v-for="entry in detail.roles" :key="entry.role" class="execution-check__role" :data-check-role="entry.role">
          <strong>{{ roleLabel[entry.role] }}</strong>
          <span>{{ entry.quantity === null ? t('待核实', 'Pending') : t('已核实', 'Verified') + ' ' + entry.quantity + ' ' + detail.designUnit }}</span>
          <template v-if="entry.canConfirm">
            <label>
              {{ t('未执行数量', 'Unexecuted quantity') }}
              <input
                v-model="drafts[entry.role]" type="text" inputmode="numeric" :disabled="busy"
                :aria-label="roleLabel[entry.role] + ' · ' + t('未执行数量', 'Unexecuted quantity')" :placeholder="'0–' + detail.totalQuantity" />
            </label>
            <button type="button" :disabled="busy || quantityFor(entry.role) === null" @click="submit(entry, 'confirm')">{{ t('登记数量', 'Record quantity') }}</button>
          </template>
          <button v-if="entry.canWithdraw" type="button" :disabled="busy" @click="submit(entry, 'withdraw')">
            {{ t('撤回我的记录', 'Withdraw my check') }}
          </button>
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import type { MultitableApiClient } from '../api/client'
import type { AvailableExecutionCheck, ExecutionCheck, ExecutionCheckEntry, ExecutionCheckRole, ExecutionCheckUpdate } from '../api/stock-prep-execution-checks'

const props = defineProps<{
  sheetId: string
  recordId: string
  recordVersion: number
  isZh: boolean
  client: Pick<MultitableApiClient, 'readStockPrepExecutionChecks' | 'updateStockPrepExecutionChecks'>
}>()
const t = (zh: string, en: string) => props.isZh ? zh : en
const statusLabel = computed(() => ({
  pending: t('等待岗位核实', 'Awaiting role checks'),
  matched: t('两岗数量相符', 'Role quantities match'),
  unverified: t(
    '岗位权限已变化。请联系岗位配置负责人核对经办人名单。如已换人，更新名单后，请采购和仓库刷新记录并重新登记。',
    'Role access has changed. Ask the person who manages role assignments to check the roster. If someone was replaced, update the roster and have procurement and warehouse refresh and record their checks again.',
  ),
  conflict: t('两岗数量不一致，请核对', 'Role quantities differ and need review'),
}))
const roleLabel = computed(() => ({ procurement: t('采购', 'Procurement'), warehouse: t('仓库', 'Warehouse') }))
const expanded = ref(false)
const busy = ref(false)
const detail = shallowRef<AvailableExecutionCheck | null>(null)
const drafts = ref({ procurement: '', warehouse: '' })
const hasDraft = computed(() => Object.values(drafts.value).some(value => value.length > 0))
const refreshPrompt = ref(false)
const failure = ref<'' | 'read' | 'write'>('')
let epoch = 0
let reader: AbortController | undefined

function reset() {
  ++epoch
  reader?.abort()
  refreshPrompt.value = false
  busy.value = false
  failure.value = ''
  detail.value = null
  drafts.value = { procurement: '', warehouse: '' }
}
onBeforeUnmount(reset)

function validRoleChecks(reply: AvailableExecutionCheck) {
  if (!Array.isArray(reply.roles) || reply.roles.length !== 2 || new Set(reply.roles.map(entry => entry.role)).size !== 2) return false
  for (const entry of reply.roles) {
    if (!Object.hasOwn(roleLabel.value, entry.role) || typeof entry.canConfirm !== 'boolean' || typeof entry.canWithdraw !== 'boolean') return false
    if (entry.quantity === null) {
      if (entry.canWithdraw) return false
    } else if (entry.canConfirm || !Number.isSafeInteger(entry.quantity) || entry.quantity < 0 || entry.quantity > reply.totalQuantity) return false
  }
  const [first, second] = reply.roles
  if ((first.canWithdraw && (second.canConfirm || second.canWithdraw)) || (second.canWithdraw && first.canConfirm)) return false
  if (first.quantity === null || second.quantity === null) return reply.status === 'pending'
  if (first.quantity !== second.quantity) return reply.status === 'conflict'
  return reply.status === 'matched' || reply.status === 'unverified'
}

function accept(reply: ExecutionCheck, previous?: AvailableExecutionCheck) {
  if (reply.available === false) {
    detail.value = null
    return
  }
  if (reply.available !== true || reply.sheetId !== props.sheetId || reply.recordId !== props.recordId
    || reply.recordVersion !== props.recordVersion || !reply.registrationId || !reply.snapshotBatchId
    || !Number.isSafeInteger(reply.snapshotVersion) || reply.snapshotVersion < 1
    || !Number.isSafeInteger(reply.revision) || reply.revision < 0
    || !Number.isSafeInteger(reply.totalQuantity) || reply.totalQuantity < 0 || !validRoleChecks(reply)
    || (previous && (reply.registrationId !== previous.registrationId || reply.snapshotBatchId !== previous.snapshotBatchId
      || reply.snapshotVersion !== previous.snapshotVersion || reply.revision <= previous.revision))) {
    throw new Error('Invalid quantity check response')
  }
  detail.value = reply
}

async function read() {
  reset()
  const request = epoch
  reader = new AbortController()
  busy.value = true
  try {
    const reply = await props.client.readStockPrepExecutionChecks(props.sheetId, {
      recordId: props.recordId, recordVersion: props.recordVersion,
    }, reader.signal)
    if (request === epoch) accept(reply)
  } catch {
    if (request === epoch) failure.value = 'read'
  } finally {
    if (request === epoch) busy.value = false
  }
}
function requestRefresh() {
  if (busy.value) return
  if (hasDraft.value) refreshPrompt.value = true
  else void read()
}
function toggle() {
  expanded.value = !expanded.value
  if (expanded.value) void read()
  else reset()
}
function quantityFor(role: ExecutionCheckRole) {
  const value = drafts.value[role].trim()
  if (!detail.value || !/^\d+$/.test(value)) return null
  const quantity = Number(value)
  return Number.isSafeInteger(quantity) && quantity <= detail.value.totalQuantity ? quantity : null
}
async function submit(entry: ExecutionCheckEntry, action: 'confirm' | 'withdraw') {
  const current = detail.value
  if (!current || busy.value || !expanded.value || !current.roles.includes(entry)) return
  const quantity = quantityFor(entry.role)
  if (action === 'confirm' ? !entry.canConfirm || quantity === null : !entry.canWithdraw) return
  const update: ExecutionCheckUpdate = {
    recordId: current.recordId, recordVersion: current.recordVersion, registrationId: current.registrationId,
    snapshotBatchId: current.snapshotBatchId, snapshotVersion: current.snapshotVersion,
    expectedRevision: current.revision, role: entry.role,
    ...(action === 'confirm' ? { action, quantity: quantity! } : { action }),
  }
  refreshPrompt.value = false
  const request = epoch
  busy.value = true
  try {
    const reply = await props.client.updateStockPrepExecutionChecks(props.sheetId, update)
    if (request === epoch) {
      accept(reply, current)
      drafts.value = { procurement: '', warehouse: '' }
    }
  } catch {
    if (request === epoch) {
      detail.value = null
      drafts.value = { procurement: '', warehouse: '' }
      failure.value = 'write'
    }
  } finally {
    if (request === epoch) busy.value = false
  }
}
</script>

<style scoped>
.execution-check { display: grid; justify-items: start; gap: .5rem; }
.execution-check p { margin: 0; }
.execution-check button, .execution-check input {
  font: inherit; color: inherit; padding: .3rem .65rem; border-radius: .4rem;
  background: var(--mt-surface, white); border: 1px solid var(--mt-border, #d6e0eb);
}
.execution-check button:enabled { cursor: pointer; }
.execution-check input { width: 6rem; }
.execution-check__role { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
</style>
