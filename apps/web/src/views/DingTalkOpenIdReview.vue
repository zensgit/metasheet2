<template>
  <section v-if="current" class="openid-review" aria-label="钉钉身份复核" data-testid="openid-reviews">
    <h4>钉钉身份复核 <span>{{ rows.length }} 条</span></h4>
    <p class="hint">以下记录不参与开户或资料更新。逐人确认后，交由私有工具核验本人扫码结果。</p>
    <article v-for="row in rows" :key="row.index">
      <div class="summary">
        <div>
          <strong class="email">{{ row.email || (row.userId ? '用户 ID ' + row.userId : '缺少成员标识') }}</strong>
          <p v-if="row.error" class="warning">{{ row.error }}</p>
          <p v-else-if="selected?.row !== row" class="hint">第 {{ row.index }} 条 · 拟用尾号 {{ row.openId.slice(-4) }}</p>
        </div>
        <button v-if="!row.error && !receipts[row.index] && selected?.row !== row" type="button"
          :disabled="busy" @click="request(row)">{{ pending === row.index ? '核对中…' : '核对身份' }}</button>
      </div>
      <p v-if="messages[row.index]" role="status" :class="{ warning: messages[row.index] !== '与现有身份一致，无需修改' }">{{ messages[row.index] }}</p>
      <div v-if="selected?.row === row" class="confirmation" role="group" aria-label="确认单人复核">
        <strong>{{ selected.name }} · {{ selected.action === 'replace' ? '更正已有绑定' : '补录空缺' }}</strong>
        <p class="hint">用户 ID {{ selected.userId }}</p>
        <p class="comparison">原尾号 <b>{{ selected.previousSuffix || '未记录' }}</b> → 新尾号 <b>{{ selected.nextSuffix }}</b></p>
        <p v-if="selected.previousSuffix === selected.nextSuffix" class="warning">末四位相同，完整标识不同。请重新核对来源。</p>
        <p>请核对本人和企业。后台更正成功后，成员需重新登录，旧 API 令牌将撤销。</p>
        <div class="actions">
          <button type="button" class="primary" :disabled="busy" data-testid="openid-confirm" @click="request(row, selected)">
            {{ busy ? '确认中…' : '确认并生成复核码' }}
          </button>
          <button type="button" :disabled="busy" @click="selected = null">取消</button>
        </div>
      </div>
      <div v-if="receipts[row.index]" class="receipt" role="status">
        <p>待私有工具核验 · {{ new Date(receipts[row.index].expires).toLocaleTimeString() }} 前有效</p>
        <button type="button" @click="copy(row.index)">{{ copied === row.index ? '已复制复核码' : '复制复核码' }}</button>
        <input v-if="manual === row.index" aria-label="请手动复制复核码" readonly :value="receipts[row.index].reviewCode" @focus="selectCode" />
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { apiFetch } from '../utils/api'
import { copyText } from '../utils/clipboard'
import { onAuthSessionSwitch, readAuthSessionSignature, readStoredToken } from '../composables/authPrincipal'
import type { OpenIdRow } from './openIdImport'

type Preview = {
  row: OpenIdRow; action: 'replace' | 'fill'; userId: string; name: string
  previousSuffix: string | null; nextSuffix: string; preview: string
}
type Receipt = { reviewCode: string; expires: number }
defineProps<{ rows: OpenIdRow[] }>()
const session = readAuthSessionSignature()
const controller = new AbortController()
const current = ref(true)
const pending = ref<number>()
const busy = computed(() => pending.value !== undefined)
const selected = ref<Preview | null>(null)
const receipts = ref<Record<number, Receipt>>({})
const messages = ref<Record<number, string>>({})
const copied = ref<number>()
const manual = ref<number>()
const timers: number[] = []
function clear() {
  current.value = false
  controller.abort()
  selected.value = null
  receipts.value = {}
  timers.forEach(t => window.clearTimeout(t))
}
const stop = onAuthSessionSwitch(clear)
onBeforeUnmount(() => { stop(); clear() })

function live() {
  if (!readStoredToken() || readAuthSessionSignature() !== session) clear()
  return current.value
}
function selectCode(event: FocusEvent) {
  if (event.target instanceof HTMLInputElement) event.target.select()
}
async function copy(index: number) {
  const receipt = receipts.value[index]
  if (!live() || !receipt || receipt.expires <= Date.now()) return
  const done = await copyText(receipt.reviewCode)
  if (!live() || receipts.value[index] !== receipt) return
  copied.value = done ? index : undefined
  manual.value = done ? undefined : index
}

async function request(row: OpenIdRow, plan?: Preview) {
  if (!live() || busy.value || row.error || (plan && plan.row !== row)) return
  const { openId, index } = row
  const email = row.email || undefined
  pending.value = index
  delete messages.value[index]
  if (!plan) selected.value = null
  try {
    const body = plan
      ? { mode: 'confirm', email, openId, userId: plan.userId, preview: plan.preview, confirm: plan.action }
      : { mode: 'preview', email, openId, userId: row.userId }
    const response = await apiFetch('/api/admin/users/dingtalk-openid/review', {
      method: 'POST', body: JSON.stringify(body), signal: controller.signal, cache: 'no-store',
      assertSession(headers) {
        if (!live() || headers.get('authorization') !== 'Bearer ' + readStoredToken()) throw new Error('session changed')
      },
    })
    const payload = await response.json()
    if (!live()) return
    selected.value = null
    if (!response.ok || payload?.ok !== true) {
      const code = payload?.error?.code
      messages.value[index] = code === 'OPENID_REVIEW_CONFLICT' ? '归属冲突，不能覆盖其他成员的身份'
        : code === 'OPENID_REVIEW_NOT_READY' ? '请先完成开户、激活、钉钉绑定和登录准入核对'
        : response.status === 403 ? '需要当前组织的平台管理员权限'
        : '请核对企业、成员、目录关联与登录身份，重新预览'
      return
    }
    const data = payload.data
    if (!plan && data?.action === 'unchanged') {
      messages.value[index] = '与现有身份一致，无需修改'
    } else if (!plan && ['replace', 'fill'].includes(data?.action) && data.userId && data.preview &&
      (data.action === 'fill' ? data.previousSuffix === null : typeof data.previousSuffix === 'string' && data.previousSuffix.length === 4) &&
      (!row.userId || row.userId === data.userId) && data.nextSuffix === openId.slice(-4)) {
      selected.value = { ...data, row }
    } else if (plan && typeof data?.reviewCode === 'string' && data.reviewCode &&
      Number.isSafeInteger(data.expires) && data.expires > Date.now()) {
      receipts.value[index] = { reviewCode: data.reviewCode, expires: data.expires }
      timers.push(window.setTimeout(() => {
        delete receipts.value[index]
        if (manual.value === index) manual.value = undefined
        if (copied.value === index) copied.value = undefined
        messages.value[index] = '复核码已过期，请重新核对'
      }, data.expires - Date.now()))
    } else throw new Error('invalid response')
  } catch {
    if (live()) {
      selected.value = null
      messages.value[index] = '未取得有效结果，请重新核对'
    }
  } finally {
    pending.value = undefined
  }
}
</script>

<style scoped>
.openid-review { margin-top: 14px; border-top: 1px solid #dbe4ef; padding-top: 14px; color: #243246; font-size: 14px; line-height: 1.55; overflow-wrap: anywhere; }
h4, p { margin: 0; }
h4 { margin-bottom: 4px; font-size: 16px; }
h4 span { margin-left: 6px; font-size: 12px; padding: 2px 8px; border-radius: 12px; background: #e8efff; color: #254e91; }
.email { font-size: 13px; font-weight: 600; }
.comparison { margin: 8px 0; font-variant-numeric: tabular-nums; }
.comparison b { color: #154d99; letter-spacing: .04em; }
.hint { color: #536784; font-size: 13px; }
.warning { color: #a33c18; }
article { padding-top: 12px; }
article + article { margin-top: 12px; border-top: 1px solid #dbe4ef; }
.summary, .actions, .receipt { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.summary, .receipt { justify-content: space-between; }
.confirmation, .receipt { margin-top: 8px; padding: 12px; border-radius: 8px; background: #eff6ff; }
.actions { margin-top: 10px; }
button { min-height: 40px; background: white; color: #2151a6; font: inherit; cursor: pointer; border: 1px solid #afc5e0; padding: 7px 12px; border-radius: 6px; }
.primary { color: white; background: #2155b5; border-color: #2155b5; }
button:disabled { cursor: wait; opacity: .65; }
input { width: 100%; min-width: 0; }
</style>
