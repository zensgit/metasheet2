<template>
  <section class="shared-grades" data-testid="gradebook-shared" aria-labelledby="shared-grade-title">
    <header>
      <a :href="home">{{ text('Back to Multitable', '返回多维表') }}</a>
      <button
        v-if="available" type="button" data-testid="gradebook-shared-refresh"
        :disabled="!!busy" @click="load()">{{ text('Refresh', '刷新') }}</button>
    </header>
    <h2 id="shared-grade-title">
      {{ current ? `${current.entry.title} · v${current.entry.version}` : text('Shared grade table', '协作成绩表') }}
    </h2>
    <p v-if="draft.stale.value" role="alert">{{ text('Session changed. Reload this page.', '登录账号或组织已切换，请重新加载页面。') }}</p>
    <p v-else-if="!available" role="alert">{{ text('This link is unavailable.', '此成绩表链接不可用。') }}</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <p v-else-if="busy" role="status">{{ busy === 'save' ? text('Saving…', '正在保存…') : text('Loading…', '正在加载…') }}</p>
    <template v-if="available && current">
      <p>{{ text('Shared by', '分享人') }} {{ current.entry.ownerName }} ·
        {{ current.entry.role === 'viewer' ? text('Read only', '只读') : text('Editor', '可编辑') }}
      </p>
      <ElearningPrivateGradeTable
        :key="current.entry.tableId" :role="current.entry.role"
        :table="current.table" :headers="headers" :saving="busy === 'save'" @edit="load" />
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useElearningDraft } from '../composables/useElearningDraft'
import { useLocale } from '../composables/useLocale'
import { ElearningApiError } from '../services/elearning'
import {
  gradeTableHeaders, isGradeTableId, listSharedGradeTables, readSharedGradeTable,
  type GradeTableChange, type PrivateGradeTable, type SharedGradeTable,
} from '../services/elearningGradebook'
import { useFeatureFlags } from '../stores/featureFlags'
import ElearningPrivateGradeTable from './ElearningPrivateGradeTable.vue'

const props = defineProps<{ tableId: string }>()
const draft = useElearningDraft()
const { hasFeature } = useFeatureFlags()
const { isZh } = useLocale()
const text = (en: string, zh: string) => isZh.value ? zh : en
const home = import.meta.env.BASE_URL + 'multitable'
const headers = computed(() => gradeTableHeaders(isZh.value))
const available = computed(() => hasFeature('elearningGradeSharing') && !draft.stale.value && isGradeTableId(props.tableId))
const current = shallowRef<{ entry: SharedGradeTable; table: PrivateGradeTable }>()
const busy = ref<'' | 'load' | 'save'>('')
const error = ref('')
let generation = 0

watch([() => props.tableId, available], () => {
  generation++
  current.value = undefined
  busy.value = ''
  error.value = ''
  if (available.value) void load()
}, { immediate: true })

function message(reason: unknown) {
  if (reason instanceof ElearningApiError) {
    if (reason.status === 409) return text('Table changed. Refresh before editing again.', '成绩表已更新，本次修改未保存。请刷新后重试。')
    if (reason.status === 413) return text('This table exceeds 5,000 submissions.', '该课程版本超过 5000 条交卷记录，无法查看。')
    if ([401, 403, 404].includes(reason.status)) {
      return text('Check your sign-in and invitation with the owner.', '无法访问，请检查登录账号或联系分享人确认权限。')
    }
  }
  return text('Unable to confirm the latest grades. Refresh and try again.', '无法确认最新数据，请刷新后重试。')
}

async function load(change?: GradeTableChange) {
  if (busy.value || !available.value || !draft.isCurrent()) return
  const id = props.tableId.toLowerCase()
  const snapshot = current.value
  if (change && (change.op !== 'setCell' || snapshot?.entry.role !== 'editor' || snapshot.entry.tableId !== id
    || !snapshot.table.columns.some(c => c.id === change.columnId && c.type !== 'formula'))) return
  const edit = change && snapshot ? { ...change, revision: snapshot.table.revision } : undefined
  const request = ++generation
  const valid = () => request === generation && available.value && draft.isCurrent()
  busy.value = edit ? 'save' : 'load'
  error.value = ''
  if (!edit) current.value = undefined
  try {
    const entry = edit ? snapshot?.entry : (await listSharedGradeTables(draft.fetch)).find(t => t.tableId === id)
    if (!valid()) return
    if (!entry) throw new ElearningApiError('not_found', 404)
    const { role, table } = await readSharedGradeTable(id, draft.fetch, edit)
    if (!valid()) return
    if (table.courseVersionId !== entry.courseVersionId) throw new ElearningApiError('not_found', 404)
    current.value = { entry: { ...entry, role }, table }
  } catch (reason) {
    if (!valid()) return
    current.value = undefined
    error.value = message(reason)
  } finally {
    if (valid()) busy.value = ''
  }
}
</script>

<style scoped>
.shared-grades { display: grid; min-width: 0; gap: 12px; padding: 16px; background: white; overflow-wrap: anywhere; }
header { display: flex; justify-content: space-between; align-items: center; }
a { color: #1d4ed8; }
button { border: 0; border-radius: 8px; padding: 9px 14px; background: #eef3fb; font: inherit; color: inherit; cursor: pointer; }
button:disabled { opacity: .55; cursor: not-allowed; }
h2, p { margin: 0; }
h2 { font-size: 1.2rem; }
p { font-size: .9rem; color: #475569; }
[role="alert"] { color: #a12b2b; }
</style>
