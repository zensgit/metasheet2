<template>
  <Teleport to="body">
    <dialog ref="panel" class="meta-row-fill" data-testid="row-fill-dialog" :aria-label="title" @cancel.prevent="emit('close')" @keydown.stop>
      <strong>{{ title }}</strong>
      <p v-if="ruleId && ruleName(ruleId)" data-testid="row-fill-rule">{{ ruleName(ruleId) }}</p>
      <div v-if="rules.length > 1 && !ruleId" class="meta-row-fill__rules">
        {{ tr('选择规则', 'Choose a rule') }}
        <MtButton v-for="rule in rules" :key="rule.id" :data-row-fill-rule="rule.id" @click="read(rule.id)">{{ ruleName(rule.id) }}</MtButton>
      </div>
      <p v-else-if="reading" role="status">{{ tr('正在读取…', 'Reading…') }}</p>
      <p v-else-if="writing" role="status">{{ tr('正在重新读取并填入…', 'Reading again and filling the row…') }}</p>
      <p v-else-if="written" role="status">{{ tr('已填入。', 'Row filled.') }}</p>
      <p v-else-if="errorText" role="alert">{{ errorText }}</p>
      <MetaRowWriteBackChanges v-else-if="offer" :offer="offer" :fields="fields" :after="tr('填入后', 'After')" />
      <footer>
        <MtButton data-testid="row-fill-close" @click="emit('close')">
          {{ writing || written || errorText ? tr('关闭', 'Close') : tr('取消', 'Cancel') }}
        </MtButton>
        <MtButton v-if="offer" variant="primary" data-testid="row-fill-confirm" @click="confirm">{{ tr('填入', 'Fill') }}</MtButton>
      </footer>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { readAuthSessionSignature } from '../../composables/authPrincipal'
import { useLocale } from '../../composables/useLocale'
import type { MultitableApiClient, RowFillResult, RowFillRule } from '../api/client'
import { writeBackErrorText, writeBackFieldName } from '../callConnectionStepView'
import { MtButton } from '../ui'
import { recordLabel } from '../utils/meta-record-labels'
import MetaRowWriteBackChanges from './MetaRowWriteBackChanges.vue'

const props = defineProps<{
  sheetId: string
  recordId: string
  rules: RowFillRule[]
  fields: ReadonlyArray<{ id: string; name: string }>
  client: MultitableApiClient
  /** Whatever the answer to a confirmation was, this row may hold other values now. */
  rowChanged: (recordId: string) => void
}>()
const emit = defineEmits<{ (e: 'close'): void }>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const title = computed(() => recordLabel('record.rowFill', isZh.value))
const panel = ref<HTMLDialogElement>()
const ruleId = ref('')
const reading = ref(false)
const writing = ref(false)
const written = ref(false)
const errorText = ref('')
const offer = shallowRef<Extract<RowFillResult, { ready: true }>>()
const controller = new AbortController()
// Another tab can sign in as someone else before this one hears of it: what was read here is not theirs to see or confirm.
const session = readAuthSessionSignature()
const left = () => controller.signal.aborted || session !== readAuthSessionSignature()

const ruleName = (id: string) => props.rules.find((rule) => rule.id === id)?.name || (props.rules.length > 1 ? tr('未命名规则', 'Unnamed rule') : '')

const unavailable = () => tr('现在读不了，请稍后再试。一直这样，请告诉建这条规则的人。', 'Cannot read right now. Try again later. If this continues, tell the rule creator.')

function refusal(fill: Extract<RowFillResult, { ready: false }>): string {
  switch (fill.reason) {
    case 'nothing_found':
      return tr('没有查到可以填的内容：编号是空的，外部没有这条记录，或者不止一条。请核对这一行的编号。', 'The ID is empty or matched no records or more than one. Check the ID in this row.')
    case 'not_writable':
      return tr('你不能修改这一行，或者其中要填的字段。', 'You cannot edit this row or one of the fields to fill.')
    case 'row_unavailable':
      return tr('这一行现在用不了：可能已经删除，或者编号那一列你看不到。', 'This row may have been deleted, or you may not be able to see the ID field.')
    case 'wrong_kind': {
      const names = fill.fieldIds.map((id) => writeBackFieldName(props.fields, id)).join(tr('、', ', '))
      return tr(`这些字段收不下读到的值：${names}。请告诉建这条规则的人。`, `These fields cannot accept the values read: ${names}. Tell the rule creator.`)
    }
    case 'busy':
      return tr('外部系统正忙，请稍后再试。', 'The external system is busy. Try again later.')
    default:
      return unavailable()
  }
}

function requestError(error: unknown): string {
  const code = String((error as { code?: unknown })?.code ?? '')
  switch (code) {
    case 'ROW_FILL_DENIED':
    case 'ROW_FILL_NOT_FOUND':
    case 'ROW_FILL_DISABLED':
      return tr('这条规则现在不能用了，请刷新页面。', 'This rule is no longer available. Refresh the page.')
    case 'ROW_FILL_INPUT':
      return tr('请刷新页面后重新选择这一行。', 'Refresh the page and select this row again.')
    case 'ROW_FILL_CANCELLED':
      return tr('已取消。', 'Cancelled.')
    case 'RATE_LIMITED':
      return tr('操作太频繁，请一分钟后再试。', 'Too many requests. Try again in a minute.')
    case 'ROW_FILL_UNAVAILABLE':
      return unavailable()
    default:
      return writing.value ? writeBackErrorText(code, isZh.value) : unavailable()
  }
}

async function read(id: string) {
  if (!id || ruleId.value || left()) return
  ruleId.value = id
  reading.value = true
  try {
    const fill = await props.client.readRowFill(props.sheetId, ruleId.value, props.recordId, controller.signal)
    if (left()) return
    if (fill.ready === true) offer.value = fill
    else errorText.value = refusal(fill)
  } catch (error) {
    if (!left()) errorText.value = requestError(error)
  } finally {
    reading.value = false
  }
}

async function confirm() {
  if (left()) return emit('close')
  if (!offer.value) return
  const { recordVersion, digest } = offer.value
  const { recordId } = props
  offer.value = undefined
  writing.value = true
  try {
    await props.client.confirmRowFill(props.sheetId, ruleId.value, { recordId, recordVersion, digest })
    if (!controller.signal.aborted) written.value = true
  } catch (error) {
    if (!controller.signal.aborted) errorText.value = requestError(error)
  } finally {
    writing.value = false
    // A write can finish after this dialog unmounts, when a Vue event would be lost.
    props.rowChanged(recordId)
  }
}

onMounted(() => {
  if (panel.value?.showModal) panel.value.showModal()
  else panel.value?.setAttribute('open', '')
  if (props.rules.length === 1) void read(props.rules[0].id)
})
onBeforeUnmount(() => {
  controller.abort()
  offer.value = undefined
  panel.value?.close?.()
})
</script>

<style scoped>
.meta-row-fill { margin: auto; width: min(520px, calc(100% - 32px)); padding: 20px; border: 1px solid var(--ms-border); border-radius: 10px; background: var(--ms-bg-card); color: var(--ms-text-1); overflow-wrap: anywhere; }
.meta-row-fill::backdrop { background: rgb(0 0 0 / 32%); }
.meta-row-fill__rules { display: grid; gap: 8px; margin-top: 16px; }
.meta-row-fill table { width: 100%; }
.meta-row-fill footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
</style>
