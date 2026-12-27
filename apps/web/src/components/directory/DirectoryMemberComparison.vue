<template>
  <section v-if="selectedIntegration?.provider === 'dingtalk'" class="directory-admin__section">
    <div class="directory-admin__section-head">
      <h3>按部门对照成员</h3>
      <button type="button" class="directory-admin__button" :disabled="busy || unavailable" @click="load">
        {{ loading ? '读取中…' : report ? '刷新成员对照' : '读取成员对照' }}
      </button>
    </div>
    <p v-if="unavailable">请先启用此连接。</p>
    <p v-if="message" role="status">{{ message }}</p>
    <template v-if="report">
      <p>
        钉钉应用授权范围从 {{ rootName }} 开始。最近成功同步时间为
        {{ report.lastSuccessAt ? formatDateTime(report.lastSuccessAt) : '暂无记录' }}。
      </p>
      <p v-if="report.verified === false">请先确认此连接的钉钉应用和企业，再核对本地关联与扫码权限。</p>
      <div class="comparison-filters">
        <label
          >钉钉部门
          <select v-model="dept" :disabled="busy">
            <option value="">全部授权部门</option>
            <option v-for="d in report.departments" :key="d.id" :value="d.id">{{ d.path }}（直属成员）</option>
          </select>
        </label>
        <label
          >搜索成员 <input v-model.trim="search" type="search" placeholder="姓名、成员 ID 或本地账号" :disabled="busy"
        /></label>
      </div>
      <p v-if="selectedDepartment && report.verified !== false">
        钉钉部门 {{ selectedDepartment.path }} 对应的本地部门为 {{ selectedDepartment.localDepartment || '待关联' }}。
      </p>
      <div class="directory-admin__chips" aria-label="成员分类">
        <button
          v-for="c in categories"
          :key="c.id"
          type="button"
          :disabled="busy"
          :aria-pressed="category === c.id"
          class="directory-admin__button directory-admin__button--secondary"
          @click="category = c.id"
        >
          {{ c.label }} {{ counts[c.id] }}
        </button>
      </div>
      <div class="comparison-actions" aria-label="核对成员数量">
        <button type="button" :aria-pressed="detail === 'all'" :disabled="busy" @click="detail = 'all'">
          全部明细 {{ categoryRows.length }}
        </button>
        <button
          type="button"
          v-if="report.verified !== false"
          :aria-pressed="detail === 'synced'"
          :disabled="busy"
          @click="detail = 'synced'"
        >
          已同步至此连接 {{ synced }}
        </button>
        <button type="button" :aria-pressed="detail === 'actionable'" :disabled="busy" @click="detail = 'actionable'">
          可执行当前操作 {{ categoryActionable }}
        </button>
      </div>
      <div class="comparison-scroll">
        <table class="comparison-table">
          <thead>
            <tr>
              <th scope="col">钉钉成员及部门</th>
              <th scope="col">本地部门与账号</th>
              <th scope="col">扫码授权</th>
              <th scope="col">待处理事项</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in paged" :key="m.externalUserId">
              <td>
                <strong>{{ m.name }}</strong
                ><br />{{ m.externalUserId }}<br />{{ departmentTexts(m, false) }}
              </td>
              <td>
                {{ departmentTexts(m, true) }}<br />{{
                  m.linked
                    ? '已关联 · ' + (m.localAccount || '账号详情待核验')
                    : m.category === 'conflict' || m.category === 'historical'
                      ? '关联待核验'
                      : '未关联本地账号'
                }}
              </td>
              <td>
                {{
                  m.grantEnabled
                    ? '已开通'
                    : m.category === 'conflict' || m.category === 'historical'
                      ? '待核验'
                      : '未开通'
                }}
              </td>
              <td>{{ m.reason || categoryLabels[m.category] }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!filtered.length">没有匹配的成员。</p>
      <nav v-if="pages > 1" class="comparison-actions" aria-label="成员分页">
        <button type="button" :disabled="busy || page === 1" @click="page--">上一页</button>
        <span>第 {{ page }} / {{ pages }} 页</span>
        <button type="button" :disabled="busy || page === pages" @click="page++">下一页</button>
      </nav>
      <label
        >批量操作
        <select v-model="action" :disabled="busy">
          <option value="create">创建并关联本地账号</option>
          <option value="grant">为已关联账号开通扫码</option>
        </select>
      </label>
      <p>
        当前筛选的全部页面中可执行 {{ actionable.length }} 人，预计{{ actionLabel }} {{ actionable.length }} 人<span
          v-if="action === 'create'"
          >，其中 {{ newMirrorCount }} 人还需写入当前目录</span
        >。
      </p>
      <button type="button" class="directory-admin__button" :disabled="busy || !actionable.length" @click="prepare">
        核对批量操作
      </button>
      <section v-if="confirmation" class="comparison-confirm" aria-label="批量确认">
        <p>
          确认{{ confirmation.label }} {{ confirmation.members.length }} 人？{{
            confirmation.action === 'create' ? '新账号的扫码权限保持关闭。' : '本次将授予这些成员个人扫码权限。'
          }}
        </p>
        <button type="button" :disabled="saving" @click="submit">{{ saving ? '处理中…' : '确认提交' }}</button>
        <button type="button" :disabled="saving" @click="confirmation = null">取消</button>
      </section>
    </template>
    <details v-if="receipts.length" open>
      <summary>批量结果 · {{ receipts.length }} 人</summary>
      <ul>
        <li v-for="r in receipts" :key="r.externalUserId">
          {{ r.name }}（{{ r.externalUserId }}） · {{ outcomeLabels[r.status] }} · {{ r.message }}
        </li>
      </ul>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { useDirectoryFetch } from './useDirectoryFetch'
import { directoryManagementKey } from './useDirectoryManagement'

const apiFetch = useDirectoryFetch()
const { selectedIntegration, formatDateTime } = inject(directoryManagementKey)!
const categoryLabels = {
  create: '可新建账号',
  bound_pending: '已绑定待开通',
  scan_enabled: '已可扫码',
  historical: '旧连接待核验',
  manual_unbound: '明确解绑',
  conflict: '匹配或状态待核验',
}
type Category = keyof typeof categoryLabels
type Action = 'create' | 'grant'
type Member = {
  externalUserId: string
  selectionKey: string
  name: string
  departmentIds: string[]
  category: Category
  synced: boolean
  linked: boolean
  localAccount: string | null
  grantEnabled: boolean
  reason: string | null
  action: Action | null
}
type Department = { id: string; name: string; path: string; localDepartment: string | null }
type Report = {
  verified?: boolean
  rootDepartmentId: string
  lastSuccessAt: string | null
  departments: Department[]
  members: Member[]
}
const outcomeLabels = { changed: '已执行', already_done: '已完成', skipped: '已跳过', failed: '未确认完成' }
type Receipt = { externalUserId: string; name: string; status: keyof typeof outcomeLabels; message: string }
const report = ref<Report | null>(null),
  category = ref<'all' | Category>('all'),
  dept = ref(''),
  search = ref(''),
  page = ref(1),
  action = ref<Action>('create')
const loading = ref(false),
  saving = ref(false),
  message = ref(''),
  receipts = ref<Receipt[]>([])
const confirmation = ref<{ action: Action; label: string; members: Member[] } | null>(null)
const busy = computed(() => loading.value || saving.value || Boolean(confirmation.value))
const unavailable = computed(
  () => selectedIntegration.value?.status !== 'active' || selectedIntegration.value.config.connectionDisabled,
)
const categories = [
  { id: 'all' as const, label: '全部' },
  ...Object.entries(categoryLabels).map(([id, label]) => ({ id: id as Category, label })),
]
const departmentMap = computed(() => new Map(report.value?.departments.map((d) => [d.id, d])))
const selectedDepartment = computed(() => departmentMap.value.get(dept.value))
const rootName = computed(
  () => departmentMap.value.get(report.value?.rootDepartmentId || '')?.path || report.value?.rootDepartmentId,
)
const base = computed(() =>
  (report.value?.members || []).filter(
    (m) =>
      (!dept.value || m.departmentIds.includes(dept.value)) &&
      (!search.value ||
        [m.name, m.externalUserId, m.localAccount].some((v) => v?.toLowerCase().includes(search.value.toLowerCase()))),
  ),
)
const counts = computed(() =>
  Object.fromEntries(
    categories.map((c) => [
      c.id,
      c.id === 'all' ? base.value.length : base.value.filter((m) => m.category === c.id).length,
    ]),
  ),
)
const detail = ref<'all' | 'synced' | 'actionable'>('all')
const categoryRows = computed(() =>
  category.value === 'all' ? base.value : base.value.filter((m) => m.category === category.value),
)
const synced = computed(() => categoryRows.value.filter((m) => m.synced).length)
const categoryActionable = computed(() => categoryRows.value.filter((m) => m.action === action.value).length)
const filtered = computed(() =>
  categoryRows.value.filter(
    (m) => detail.value === 'all' || (detail.value === 'synced' ? m.synced : m.action === action.value),
  ),
)
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / 20)))
const paged = computed(() => filtered.value.slice((page.value - 1) * 20, page.value * 20))
const actionable = computed(() => filtered.value.filter((m) => m.action === action.value))
const newMirrorCount = computed(() => actionable.value.filter((m) => !m.synced).length)
const actionLabel = computed(() => (action.value === 'create' ? '创建并关联账号' : '开通扫码权限'))
watch([dept, search, category, action], () => {
  detail.value = 'all'
})
watch([dept, search, category, detail], () => {
  page.value = 1
})
function departmentTexts(m: Member, local: boolean) {
  return (
    [
      ...new Set(
        m.departmentIds.map((id) => {
          const d = departmentMap.value.get(id)
          return local ? d?.localDepartment || '待关联' : d?.path || id
        }),
      ),
    ].join('、') || '待核验'
  )
}
let version = 0
watch(
  () => [selectedIntegration.value?.id, unavailable.value, selectedIntegration.value?.config.identityStatus],
  () => {
    version++
    report.value = null
    confirmation.value = null
    receipts.value = []
    message.value = ''
    loading.value = false
    saving.value = false
    dept.value = ''
    search.value = ''
    category.value = 'all'
    action.value = 'create'
    page.value = 1
  },
  { flush: 'sync' },
)
onBeforeUnmount(() => {
  version++
})
async function load() {
  const id = selectedIntegration.value?.id
  if (!id || unavailable.value || saving.value) return
  const request = ++version
  loading.value = true
  message.value = ''
  report.value = null
  try {
    const response = await apiFetch(
      '/api/admin/directory/integrations/' + encodeURIComponent(id) + '/member-comparison',
    )
    const json = await response.json()
    if (version !== request) return
    if (!response.ok || !json?.ok) throw new Error()
    report.value = json.data
    page.value = Math.min(page.value, pages.value)
  } catch {
    if (version === request) message.value = '无法读取成员对照，请检查连接状态后刷新。'
  } finally {
    if (version === request) loading.value = false
  }
}
function prepare() {
  if (!busy.value && actionable.value.length)
    confirmation.value = { action: action.value, label: actionLabel.value, members: [...actionable.value] }
}
async function submit() {
  const chosen = confirmation.value,
    id = selectedIntegration.value?.id
  if (!chosen || !id || saving.value || unavailable.value) return
  const current = version
  saving.value = true
  receipts.value = []
  message.value = ''
  try {
    for (let i = 0; i < chosen.members.length; i += 1000) {
      const chunk = chosen.members.slice(i, i + 1000)
      const response = await apiFetch('/api/admin/directory/integrations/' + encodeURIComponent(id) + '/member-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: chosen.action,
          members: chunk.map(({ externalUserId, selectionKey }) => ({ externalUserId, selectionKey })),
        }),
      })
      const json = await response.json()
      if (current !== version) return
      if (!response.ok || !json?.ok || !Array.isArray(json.data?.items)) throw new Error()
      const names = new Map(chunk.map((m) => [m.externalUserId, m.name]))
      const received = new Set<string>()
      if (
        json.data.items.length !== chunk.length ||
        json.data.items.some((r: Receipt) => {
          if (
            !r ||
            !names.has(r.externalUserId) ||
            received.has(r.externalUserId) ||
            !Object.prototype.hasOwnProperty.call(outcomeLabels, r.status)
          )
            return true
          received.add(r.externalUserId)
          return false
        })
      )
        throw new Error()
      for (const r of json.data.items) receipts.value.push({ ...r, name: names.get(r.externalUserId)! })
    }
  } catch {
    if (current === version) {
      message.value = '批量操作未收到完整回执，请刷新成员对照，核对已完成项后重试。'
      report.value = null
    }
  } finally {
    if (current === version) {
      saving.value = false
      confirmation.value = null
      if (report.value) await load()
    }
  }
}
</script>

<style scoped src="./directory-admin.css"></style>
<style scoped>
.comparison-filters,
.comparison-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
  margin: 0.75rem 0;
}
.comparison-scroll {
  overflow: auto;
}
.comparison-table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
}
.comparison-table th,
.comparison-table td {
  padding: 0.55rem;
  border-bottom: 1px solid var(--el-border-color-light, #d8dee5);
  vertical-align: top;
}
.comparison-confirm {
  margin: 1rem 0;
}
button[aria-pressed='true'] {
  font-weight: 700;
  text-decoration: underline;
}
</style>
