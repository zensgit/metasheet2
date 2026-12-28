<template>
  <section aria-live="polite" data-testid="stock-prep-occurrence-review">
    <h3>{{ t('小千 · BOM 变化行复核', 'Qian · BOM occurrence review') }}</h3>
    <p v-if="busy">{{ t('正在核对备料行和拉取批次…', 'Checking the stock row and its pull batch…') }}</p>
    <template v-else-if="result">
      <p>{{ t('项目', 'Project') }} {{ result.projectNo }} · {{ t('子件图号', 'Child drawing number') }} {{ result.code }}</p>
      <p>{{ t('已核对登记的备料位置与拉取批次。打开原记录可查看备料状态和采购回复。', 'The registered stock position and pull batch match. Open the original record to check stock status and purchasing replies.') }}</p>
      <button type="button" @click="read('record')">{{ t('打开对应备料行', 'Open linked stock row') }}</button>
      <p v-if="tableAccessChanged" role="alert">{{ t('无法生成复核表。请检查当前来源读取权限和目标 Base 的建表权限。', 'The review table could not be created. Check source access and permission to create a table in the destination Base.') }}</p>
      <StockPreparationFollowUpTable
        :source="{ intent: 'bom_occurrence', projectNo: result.projectNo, sheetId: result.sheetId, viewId: result.viewId, reviewKey }"
        :match-count="1" :is-zh="locale === 'zh-CN'" @access-changed="recheckTableAccess" @created="openCreated"
      />
      <button type="button" @click="read('project')">{{ t('打开项目看板', 'Open project board') }}</button>
    </template>
    <template v-else>
      <p>{{ t('当前无法核对这个备料位置。可回到 PLM 检查来源，或在项目看板按图号查询。', 'This stock position could not be verified. Check the PLM source or search by drawing number in the project board.') }}</p>
      <button type="button" @click="read()">{{ t('重新核对', 'Check again') }}</button>
      <button type="button" @click="emit('open-project', '')">{{ t('返回备料工作台', 'Back to stock preparation') }}</button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import { multitableClient } from '../../../multitable/api/client'
import { readStockPreparationProjectBoard } from '../../../services/integration/stockPreparation/projectBoard'
import type { IntegrationScope } from '../../../services/integration/workbench'

import StockPreparationFollowUpTable from './StockPreparationFollowUpTable.vue'

function openCreated(target: {sheetId: string; viewId: string}) {
  const base = import.meta.env.BASE_URL.replace(/\/+$/, '')
  window.location.assign(`${base}/multitable/${encodeURIComponent(target.sheetId)}/${encodeURIComponent(target.viewId)}`)
}

const props = defineProps<{ reviewKey: string; scope: IntegrationScope; mayLeave?: () => boolean }>()
const emit = defineEmits<{ 'open-project': [projectNo: string] }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const result = shallowRef<Awaited<ReturnType<typeof multitableClient.readBomOccurrence>> | null>(null)
const busy = ref(false)
const tableAccessChanged = ref(false)
let generation = 0

function clear() {
  generation++
  result.value = null
  tableAccessChanged.value = false
  busy.value = false
}
function recheckTableAccess() {
  void read()
  tableAccessChanged.value = true
}
async function read(action?: 'record' | 'project') {
  if (action && props.mayLeave?.() === false) return
  const prior = result.value
  clear()
  const request = generation
  const session = readAuthSessionSignature()
  const current = () => request === generation && session === readAuthSessionSignature()
  if (!/^[0-9a-f]{32}$/.test(props.reviewKey)) return
  busy.value = true
  try {
    const row = await multitableClient.readBomOccurrence(props.reviewKey)
    if (!current() || !row?.projectNo || !row.recordId) return
    if (action && (!prior || prior.projectNo !== row.projectNo || prior.sheetId !== row.sheetId
      || prior.viewId !== row.viewId || prior.recordId !== row.recordId)) return
    const board = await readStockPreparationProjectBoard({ ...props.scope, projectNo: row.projectNo }, { cache: 'no-store' })
    if (!current() || !board?.assistantEnabled || !board.pullTargetReady || board.projectNo !== row.projectNo
      || board.fillTarget?.sheetId !== row.sheetId || board.fillTarget?.viewId !== row.viewId) return
    result.value = row
    if (action === 'project') emit('open-project', row.projectNo)
    if (action === 'record') {
      const base = import.meta.env.BASE_URL.replace(/\/+$/, '')
      window.location.assign(`${base}/multitable/${encodeURIComponent(row.sheetId)}/${encodeURIComponent(row.viewId)}#recordId=${encodeURIComponent(row.recordId)}`)
    }
  } catch {
    if (current()) result.value = null
  } finally {
    if (current()) busy.value = false
  }
}
watch(() => [props.reviewKey, props.scope.tenantId, props.scope.workspaceId], () => { void read() }, { immediate: true, flush: 'sync' })
const unsubscribe = onAuthSessionSwitch(clear)
onBeforeUnmount(() => { unsubscribe(); clear() })
</script>
