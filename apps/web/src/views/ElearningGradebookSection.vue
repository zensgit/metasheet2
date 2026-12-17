<template>
  <section v-if="!draft.stale.value" class="gradebook" aria-labelledby="gradebook-title">
    <header v-if="workspace">
      <h2 id="gradebook-title">{{ text('My grade tables', '我的成绩表') }}</h2>
      <a :href="baseUrl + 'admin/elearning'">{{ text('Classroom Admin', '云课堂管理') }}</a>
    </header>
    <h2 v-else id="gradebook-title">
      <button type="button" data-testid="gradebook-toggle" :disabled="saving" :aria-expanded="open" @click="toggle">
        {{ text('Exam results', '考试成绩') }}
        <span>{{ open ? text('Collapse', '收起') : text('View and download', '查看与下载') }}</span>
      </button>
    </h2>
    <template v-if="open">
      <div class="gradebook__actions">
        <label>
          {{ text('Course version', '课程版本') }}
          <select v-model="selected" data-testid="gradebook-course" :disabled="!courses.length || busy === 'export' || saving" @change="selectCourse">
            <option disabled value="">{{ text('Select a course', '请选择课程') }}</option>
            <option v-for="c in courses" :key="c.courseVersionId" :value="c.courseVersionId">
              {{ c.title }} · v{{ c.version }} · {{ c.attemptCount === 0 && c.privateTableId && sharing
                ? text('Revoke access only', '仅可撤销权限')
                : text(`${c.attemptCount} submissions`, `${c.attemptCount} 次交卷`) }}
            </option>
          </select>
        </label>
        <button type="button" :disabled="!!busy" data-testid="gradebook-refresh" @click="refresh">
          {{ text('Refresh', '刷新') }}
        </button>
        <button
          v-if="canManage" type="button"
          data-testid="gradebook-members" :disabled="!!busy" :aria-expanded="!!access" @click="toggleMembers"
        >{{ access ? text('Hide collaborators', '收起协作成员')
          : table ? text('Invite collaborators', '邀请协作') : text('Manage collaborators', '管理协作成员') }}</button>
        <a v-if="!workspace && privateView && privateTableId && !revokeOnly" :href="baseUrl + 'multitable/my-grades?tableId=' + privateTableId">
          {{ text('Open in Multitable', '在多维表中打开') }}
        </a>
        <button v-if="!workspace && privateView && !revokeOnly" type="button" data-testid="gradebook-private-back" :disabled="saving" @click="loadRows()">
          {{ text('Back to results', '返回考试成绩') }}
        </button>
        <template v-else-if="!workspace && !revokeOnly">
          <button type="button" class="primary" data-testid="gradebook-export" :disabled="!!busy || !rows.length" @click="download">
            {{ busy === 'export' ? text('Preparing…', '正在生成…') : text('Download all (.xlsx)', '下载全部成绩 (.xlsx)') }}
          </button>
          <button type="button" data-testid="gradebook-private" :disabled="!!busy || !rows.length" @click="loadRows(true)">
            {{ privateTableId ? text('Open my table', '打开我的多维表') : text('Export to online multitable', '导出到在线多维表') }}
          </button>
        </template>
      </div>
      <p v-if="error || tableError" role="alert">{{ error || tableError }}</p>
      <p v-else-if="busy === 'load'" role="status">{{ text('Loading…', '正在加载…') }}</p>
      <p v-else-if="revokeOnly" role="status">
        {{ text('No visible submissions. Manage collaborators to revoke existing access.', '当前没有可见交卷，可在「管理协作成员」中撤销已有权限。') }}
      </p>
      <p v-else-if="noCollaborators" role="status">
        {{ text('No collaborators remain. The original table will reopen when submissions are visible.', '已无协作成员。原表仍保留，恢复可见交卷后可再次打开。') }}
      </p>
      <p v-else-if="workspace && !courses.length" role="status">
        {{ text('Export results from Classroom Admin to create your first table.', '暂无私有表，请先在云课堂管理的考试成绩中导出到在线多维表。') }}
      </p>
      <p v-else-if="!courses.length || (selected && !rows.length)" role="status">
        {{ text('No submissions yet.', '暂无交卷记录。') }}
      </p>
      <p v-if="busy === 'save'" role="status">{{ text('Saving…', '正在保存…') }}</p>
      <p v-if="busy === 'members'" role="status">{{ text('Updating collaborators…', '正在更新协作成员…') }}</p>
      <ElearningGradeMembers
        v-if="canManage && access" :key="privateTableId ?? undefined" :members="access.members"
        :busy="!!busy" :revoke-only="!table" @change="updateMembers"
      />
      <ElearningPrivateGradeTable
        v-if="privateView && table" :table="table" :headers="headers" :saving="saving" :sharing="sharing" @edit="saveEdit"
      />
      <template v-else-if="!workspace && rows.length">
        <p class="gradebook__hint">{{ text('Swipe for the score breakdown and submission time.', '左右滑动可查看分项得分和交卷时间。') }}</p>
        <div class="gradebook__scroll" tabindex="0">
          <table aria-labelledby="gradebook-title">
            <thead>
              <tr>
                <th v-for="title in headers" :key="title" scope="col">{{ title }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, index) in pageRows" :key="index">
                <td>{{ row.learnerName }}</td>
                <td><strong>{{ row.earnedScore ?? '—' }}</strong></td>
                <td>{{ row.status === 'awaiting_manual' ? text('Pending', '待阅卷')
                  : row.passed ? text('Passed', '通过') : text('Failed', '未通过') }}</td>
                <td>{{ row.paperMaxScore ?? '—' }}</td>
                <td>{{ row.autoScore }}</td>
                <td>{{ row.manualScore ?? '—' }}</td>
                <td>{{ row.attemptNo }}</td>
                <td>{{ row.examTitle }}</td>
                <td>{{ new Date(row.submittedAt).toLocaleString(isZh ? 'zh-CN' : 'en-US') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <footer>
          <span role="status">{{ text(`${rows.length} submissions`, `共 ${rows.length} 次交卷`) }}</span>
          <template v-if="pages > 1">
            <button type="button" :disabled="page === 1" @click="page--">{{ text('Previous', '上一页') }}</button>
            {{ page }} / {{ pages }}
            <button type="button" data-testid="gradebook-next" :disabled="page === pages" @click="page++">{{ text('Next', '下一页') }}</button>
          </template>
        </footer>
      </template>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject, onMounted, ref, shallowRef, watch } from 'vue'
import { routerKey } from 'vue-router'
import { useElearningDraft } from '../composables/useElearningDraft'
import { useLocale } from '../composables/useLocale'
import { ElearningApiError } from '../services/elearning'
import { useFeatureFlags } from '../stores/featureFlags'
import {
  exportGradebook, gradeTableHeaders, gradeTableMembers, listGradebookAttempts, listGradebookCourses,
  readPrivateGradeTable, savePrivateGradeTable,
  type GradeTableMember, type GradeTableRole,
  type GradebookAttempt, type GradebookCourse, type GradeTableChange, type PrivateGradeTable,
} from '../services/elearningGradebook'

const ElearningGradeMembers = defineAsyncComponent(() => import('./ElearningGradeMembers.vue'))
const ElearningPrivateGradeTable = defineAsyncComponent(() => import('./ElearningPrivateGradeTable.vue'))
const draft = useElearningDraft()
const router = inject(routerKey, null)
const baseUrl = import.meta.env.BASE_URL
const { isZh } = useLocale()
const text = (en: string, zh: string) => isZh.value ? zh : en
const headers = computed(() => gradeTableHeaders(isZh.value))
const { hasFeature } = useFeatureFlags()
const sharing = computed(() => hasFeature('elearningGradeSharing'))
const access = shallowRef<{ revision: number; members: GradeTableMember[] }>()
const noCollaborators = ref(false)
const { workspace = false, initialTableId } = defineProps<{ workspace?: boolean; initialTableId?: string }>()
const open = ref(workspace)
const table = shallowRef<PrivateGradeTable>()
onMounted(() => { if (workspace) void loadCourses() })
const selected = ref('')
const courses = shallowRef<GradebookCourse[]>([])
const privateView = ref(false)
const selectedCourse = computed(() => courses.value.find(c => c.courseVersionId === selected.value))
const privateTableId = computed(() => selectedCourse.value?.privateTableId)
const revokeOnly = computed(() => sharing.value && !!privateTableId.value && selectedCourse.value?.attemptCount === 0)
const rows = shallowRef<GradebookAttempt[]>([])
const page = ref(1)
const pageSize = 20
const pages = computed(() => Math.ceil(rows.value.length / pageSize))
const pageRows = computed(() => rows.value.slice((page.value - 1) * pageSize, page.value * pageSize))
type Operation = 'load' | 'export' | 'save' | 'members'
const busy = ref<'' | Operation>('')
const saving = computed(() => busy.value === 'save' || busy.value === 'members')
const error = ref('')
const tableError = ref('')
const canManage = computed(() => revokeOnly.value || (sharing.value && !!privateTableId.value && !!(table.value || tableError.value)))
let generation = 0

function clear() {
  generation++
  noCollaborators.value = false
  selected.value = ''
  privateView.value = false
  table.value = undefined
  courses.value = []
  access.value = undefined
  tableError.value = ''
  rows.value = []
  busy.value = ''
  error.value = ''
}
watch(draft.stale, clear)
watch([privateTableId, sharing], () => { access.value = undefined })
watch(sharing, enabled => {
  if (!enabled && open.value && !draft.stale.value) {
    clear()
    void loadCourses()
  }
})
watch(() => initialTableId, id => {
  if (!workspace || draft.stale.value || (id && id === privateTableId.value) || (!id && noCollaborators.value)) return
  clear()
  void loadCourses()
})

function selectCourse() {
  if (workspace && router && privateTableId.value) {
    void router.replace({ query: { tableId: privateTableId.value } })
  }
  void loadRows(workspace)
}

function toggle() {
  open.value = !open.value
  if (open.value) void loadCourses()
  else clear()
}

function message(reason: unknown) {
  if (reason instanceof ElearningApiError) {
    if (reason.status === 401 || reason.status === 403) {
      clear()
      return text('Access denied. Check your session and permissions.', '无法访问成绩，请检查登录状态和管理权限。')
    }
    if (reason.status === 404) {
      clear()
      return text('Results are unavailable. Check the course version.', '成绩不可用，请核对课程版本。')
    }
    if (reason.status === 413) return text('The limit is 5,000 submissions per version.', '该课程版本超过 5000 条交卷记录，无法查看或下载。')
  }
  return text('Unable to retrieve results. Please retry.', '无法获取成绩，请重试。')
}

async function run(operation: Operation, task: (current: () => boolean) => Promise<void>) {
  const request = ++generation
  const current = () => request === generation && draft.isCurrent()
  busy.value = operation
  noCollaborators.value = false
  error.value = ''
  if (operation !== 'members') tableError.value = ''
  try {
    await task(current)
  } catch (reason) {
    if (current()) {
      if (operation === 'members' && reason instanceof ElearningApiError) {
        if (reason.status === 409) {
          access.value = undefined
          error.value = text('Table changed. Refresh before managing access.', '成绩表已更新，请刷新后再管理协作成员。')
          return
        }
        if (reason.status === 400 || reason.status === 422) {
          error.value = text('Select another active member of your organization.', '请选择同组织内其他已激活的成员。')
          return
        }
      }
      if (operation === 'save' && reason instanceof ElearningApiError) {
        if (reason.status === 409) {
          access.value = undefined
          error.value = text('Table changed. Refresh and try again. Your edit was not saved.', '成绩表已更新，本次修改未保存。请刷新后重试。')
          return
        }
        if (reason.status === 422 || reason.status === 400) {
          error.value = text('Check the column name, formula, and references. Up to 20 columns.', '请检查列名、公式和列引用。最多可添加 20 列。')
          return
        }
      }
      privateView.value = false
      rows.value = []
      table.value = undefined
      access.value = undefined
      const detail = message(reason)
      if (sharing.value && privateTableId.value && operation !== 'members') tableError.value = detail
      else error.value = detail
    }
  } finally {
    if (current()) busy.value = ''
  }
}

function refresh() {
  if (!selected.value) return loadCourses()
  if (!sharing.value || !privateTableId.value) return loadRows(workspace || privateView.value)
  const id = privateTableId.value
  const asPrivate = workspace || privateView.value
  clear()
  return loadCourses(id, asPrivate)
}

function loadCourses(id = workspace ? initialTableId : undefined, asPrivate = workspace) {
  return run('load', async current => {
    const versions = await listGradebookCourses(draft.fetch, sharing.value)
    if (!current()) return
    courses.value = workspace ? versions.filter(c => c.privateTableId) : versions
    if (id) {
      const target = courses.value.find(c => c.privateTableId === id)
      if (!target) throw new ElearningApiError('not_found', 404)
      selected.value = target.courseVersionId
      if (!revokeOnly.value) await loadRows(asPrivate)
    }
  })
}

function loadRows(asPrivate = false) {
  if (asPrivate && !workspace && !privateTableId.value && (busy.value || !rows.value.length)) return
  table.value = undefined
  access.value = undefined
  privateView.value = asPrivate
  const versionId = selected.value
  rows.value = []
  page.value = 1
  return run('load', async current => {
    if (revokeOnly.value) return
    let tableId = privateTableId.value
    if (asPrivate && !tableId) {
      if (workspace) throw new ElearningApiError('not_found', 404)
      const createdId = await savePrivateGradeTable(versionId, draft.fetch)
      if (!current()) return
      tableId = createdId
      if (sharing.value) {
        courses.value = courses.value.map(c => c.courseVersionId === versionId ? { ...c, privateTableId: createdId } : c)
      }
    }
    if (asPrivate && tableId) {
      const data = await readPrivateGradeTable(tableId, versionId, draft.fetch)
      if (!current()) return
      if (!sharing.value || data.items.length) table.value = data
      rows.value = data.items
    } else {
      const data = await listGradebookAttempts(versionId, draft.fetch)
      if (!current()) return
      rows.value = data
    }
    courses.value = courses.value.map(c => c.courseVersionId === versionId
      ? { ...c, privateTableId: tableId ?? null, attemptCount: rows.value.length } : c)
  })
}

function toggleMembers() {
  if (access.value) access.value = undefined
  else void updateMembers()
}

function updateMembers(userId?: string, role?: GradeTableRole | 'revoke') {
  const id = privateTableId.value
  if (!canManage.value || !id || busy.value) return
  if (role && (!access.value || (!table.value && role !== 'revoke'))) return
  const revision = table.value?.revision ?? access.value?.revision
  const change = userId && role && revision !== undefined ? { userId, role, revision } : undefined
  return run('members', async current => {
    const result = await gradeTableMembers(id, draft.fetch, change)
    if (!current() || !sharing.value || id !== privateTableId.value) return
    if (!change && table.value && result.revision !== revision) throw new ElearningApiError('revision_conflict', 409)
    if (revokeOnly.value && !result.members.length) {
      noCollaborators.value = true
      courses.value = courses.value.filter(c => c.privateTableId !== id)
      selected.value = ''
      privateView.value = false
      access.value = undefined
      if (workspace && router) void router.replace({ query: {} })
      return
    }
    access.value = result
    if (table.value) table.value = { ...table.value, revision: result.revision }
  })
}

function saveEdit(change: GradeTableChange) {
  const tableId = privateTableId.value
  if (!tableId || !table.value || busy.value) return
  const { revision, courseVersionId } = table.value
  return run('save', async current => {
    const data = await readPrivateGradeTable(tableId, courseVersionId, draft.fetch, { ...change, revision })
    if (!current()) return
    table.value = data
    rows.value = data.items
  })
}

function download() {
  if (busy.value || !rows.value.length) return
  return run('export', async current => {
    const blob = await exportGradebook(selected.value, draft.fetch)
    if (!current()) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'course-grades.xlsx'
    try {
      link.click()
    } finally {
      URL.revokeObjectURL(link.href)
    }
  })
}
</script>

<style scoped>
.gradebook { min-width: 0; display: grid; gap: 14px; padding: 14px; border: 1px solid #dfe7f4; border-radius: 10px; background: white; }
h2, p { margin: 0; font-size: 1rem; }
button, select { border: 0; border-radius: 8px; padding: 9px 12px; font: inherit; color: inherit; }
button { background: #eef3fb; cursor: pointer; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
header { display: flex; align-items: center; justify-content: space-between; }
header h2 { font-size: 1.2rem; }
header a, .gradebook__actions a { padding: 9px 4px; color: #1d4ed8; }
button.primary { background: #2563eb; color: white; }
h2 button { display: flex; justify-content: space-between; width: 100%; padding: 4px 0; background: none; }
h2 span { color: #1d4ed8; font-size: 0.9rem; font-weight: 500; }
.gradebook__actions, footer { display: flex; gap: 8px; flex-wrap: wrap; align-items: end; }
label { display: grid; gap: 6px; flex: 1 1 250px; min-width: 0; }
select { width: 100%; border: 1px solid #cbd5e1; background: white; }
.gradebook__scroll { overflow: auto; }
.gradebook__hint { display: none; }
table { width: 100%; border-collapse: collapse; white-space: nowrap; font-size: 0.875rem; font-variant-numeric: tabular-nums; }
th, td { padding: 10px 8px; text-align: left; border-bottom: 1px solid #e2e8f0; }
th { background: #f4f7fc; }
th:first-child, td:first-child { position: sticky; left: 0; min-width: 5rem; max-width: 7rem; white-space: normal; overflow-wrap: anywhere; }
td:first-child { background: white; }
footer { align-items: center; font-size: 0.9rem; }
footer span { margin-right: auto; }
[role="alert"] { color: #9b1c1c; }
@media (max-width: 640px) {
  .gradebook__actions { display: grid; grid-template-columns: auto minmax(0, 1fr); }
  label { grid-column: 1 / -1; }
  [data-testid="gradebook-private"] { grid-column: 1 / -1; }
  .gradebook__hint { display: block; color: #5f7088; font-size: 0.85rem; }
}
</style>
