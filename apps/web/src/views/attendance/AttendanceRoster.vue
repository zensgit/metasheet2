<template>
  <details class="roster" @toggle="toggle">
    <summary>人员花名册</summary>
    <form @submit.prevent="search">
      <label>姓名或工号<input v-model.trim="keyword" :disabled="saving" type="search" maxlength="100"></label>
      <label>当前组织的职能部门<select v-model="filter" :disabled="saving" @change="search">
        <option value="all">全部部门（{{ loaded || groups.length ? groups.reduce((n, g) => n + g.count, 0) : '—' }}）</option>
        <option v-for="g in groups" :key="groupKey(g)" :value="groupKey(g)">{{ g.department || '未分配部门' }}（{{ g.count }}）</option>
      </select></label>
      <button :disabled="saving">查询</button>
    </form>
    <p v-if="notice" ref="feedback" role="status" tabindex="-1">{{ notice }}</p>
    <p v-if="loading">正在读取…</p>
    <template v-else-if="loaded">
      <p ref="pageResult" tabindex="-1"><span v-if="total > size">第 {{ page }} 页 · </span>符合条件 {{ total }} 人</p>
      <div v-if="items.length" class="roster-table">
        <table>
          <thead><tr><th>姓名</th><th>工号</th><th>岗位</th><th>职能部门</th><th>操作</th></tr></thead>
          <tbody>
            <template v-for="person in items" :key="person.id">
              <tr class="person" :class="{ selected: editing?.id === person.id }">
                <td>{{ person.name || '—' }}</td>
                <td><span class="caption" aria-hidden="true">工号</span>{{ person.employeeNo || '—' }}</td>
                <td><span class="caption" aria-hidden="true">岗位</span>{{ person.position || '—' }}</td>
                <td><span class="caption" aria-hidden="true">职能部门</span>{{ person.department || '未分配部门' }}</td>
                <td>
                  <button v-if="person.editable" type="button" :disabled="saving"
                    :aria-expanded="editing?.id === person.id"
                    :aria-controls="editing?.id === person.id ? 'roster-editor' : undefined"
                    @click="edit(person, $event)">修改部门</button>
                </td>
              </tr>
              <tr v-if="editing?.id === person.id" class="edit-row">
                <td colspan="5">
                  <form id="roster-editor" class="editor" @submit.prevent="save">
                    <label>{{ editing.name }}的正式部门<input v-model.trim="draft" :disabled="saving" list="roster-departments" maxlength="100" placeholder="留空表示未分配"></label>
                    <datalist id="roster-departments"><option v-for="g in groups.filter(g => g.department)" :key="groupKey(g)" :value="g.department ?? ''" /></datalist>
                    <span>保存后同步到用户管理和通讯录。</span>
                    <button :disabled="saving">保存</button>
                    <button type="button" :disabled="saving" @click="cancel">取消</button>
                  </form>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
      <nav v-if="page > 1 || page * size < total">
        <button :disabled="saving || page === 1" @click="turn(-1)">上一页</button> 第 {{ page }} 页
        <button :disabled="saving || page * size >= total" @click="turn(1)">下一页</button>
      </nav>
    </template>
  </details>
</template>

<script lang="ts">
import type { App } from 'vue'

// An in-flight write can outlive the management page that submitted it.
type PendingSave = { request: Promise<Response>; sameSession: () => boolean }
const savesByApp = new WeakMap<App, Set<PendingSave>>()
</script>

<script setup lang="ts">
import { getCurrentInstance, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { apiFetch } from '../../utils/api'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'

type Person = { id: string; name: string | null; employeeNo: string | null; position: string | null; department: string | null; editable: boolean }
type Group = { department: string | null; count: number }
const groupKey = (g: Group) => g.department === null ? 'none' : 'dept:' + g.department
const items = ref<Person[]>([]), groups = ref<Group[]>([])
const keyword = ref(''), filter = ref('all'), page = ref(1), total = ref(0), size = ref(30)
const notice = ref(''), loading = ref(false), loaded = ref(false), saving = ref(false)
const pageResult = ref<HTMLElement | null>(null), feedback = ref<HTMLElement | null>(null)
const editing = ref<Person | null>(null), draft = ref('')
const base = '/api/attendance-admin/roster'
let open = false, applied = '', version = 0
let session = readAuthSessionSignature()
const app = getCurrentInstance()!.appContext.app
const saves = savesByApp.get(app) ?? new Set<PendingSave>()
savesByApp.set(app, saves)

function toggle(e: Event) {
  notice.value = ''
  open = (e.currentTarget as HTMLDetailsElement).open
  if (open) void load()
  else { version++; editing.value = null }
}
function rosterRequest() {
  const request = version, owner = session
  const sameSession = () => owner === readAuthSessionSignature()
  const current = () => open && request === version && sameSession()
  function assertSession() {
    if (!current()) throw new Error('ROSTER_SESSION_CHANGED')
  }
  return { current, assertSession, sameSession }
}
async function load(reason?: 'page') {
  version++
  const { current, assertSession } = rosterRequest()
  editing.value = null
  loading.value = true
  loaded.value = false
  for (const save of saves) {
    if (!save.sameSession()) continue
    saving.value = true
    await save.request.catch(() => undefined)
    if (!current()) return
  }
  saving.value = false
  const params = new URLSearchParams({ q: applied, page: String(page.value) })
  if (filter.value === 'none') params.set('unassigned','true')
  if (filter.value.startsWith('dept:')) params.set('department', filter.value.slice(5))
  try {
    const res = await apiFetch(base + '?' + params, { cache: 'no-store', assertSession })
    if (!res.ok) throw new Error(res.status === 409 ? '请先选择组织。' : res.status === 403 ? '没有查看本组织花名册的权限。' : '读取失败，请重新查询。')
    const { data } = await res.json()
    if (!current()) return
    groups.value = data.groups
    if (filter.value !== 'all' && !data.groups.some((g: Group) => groupKey(g) === filter.value)) {
      filter.value = 'all'; page.value = 1; return void load(reason)
    }
    if (page.value > 1 && !data.items.length) { page.value = 1; return void load(reason) }
    items.value = data.items; total.value = data.total; size.value = data.pageSize; loaded.value = true
  } catch (e) {
    if (current()) {
      groups.value = []; filter.value = 'all'; page.value = 1
      notice.value = e instanceof Error ? e.message : '读取失败，请重新查询。'
    }
  } finally { if (current()) loading.value = false }
  if (reason !== 'page') return
  await nextTick()
  if (!current() || document.activeElement !== document.body) return
  const result = loaded.value ? pageResult.value : feedback.value
  result?.focus({ preventScroll: true })
  result?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
}
function search() { applied = keyword.value; page.value = 1; notice.value = ''; void load() }
function turn(delta: number) { page.value += delta; void load('page') }
async function edit(person: Person, event: Event) {
  const row = (event.currentTarget as HTMLElement).closest('tr')
  if (editing.value?.id !== person.id) {
    editing.value = person
    draft.value = person.department ?? ''
    notice.value = ''
  }
  await nextTick()
  if (editing.value?.id !== person.id) return
  const input = row?.nextElementSibling?.querySelector<HTMLInputElement>('input[list]')
  input?.focus({ preventScroll: true })
  input?.form?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
}
async function cancel(event: Event) {
  const row = (event.currentTarget as HTMLElement).closest('tr')?.previousElementSibling
  editing.value = null
  await nextTick()
  if (!editing.value) row?.querySelector('button')?.focus()
}
async function save() {
  const person = editing.value
  const { current, assertSession, sameSession } = rosterRequest()
  if (!person || saving.value || !current()) return
  saving.value = true
  try {
    const request = apiFetch(base + '/' + encodeURIComponent(person.id) + '/department', {
      assertSession, method: 'PUT', body: JSON.stringify({ expected: person.department, department: draft.value || null }),
    })
    const pending = { request, sameSession }
    saves.add(pending)
    const res = await request.finally(() => saves.delete(pending))
    if (!current()) return
    notice.value = res.ok ? '正式部门已更新。' : res.status === 409 ? '资料已变更，请核对后再保存。' : '未保存，请核对当前权限及人员资料。'
    await load()
  } catch { if (current()) notice.value = '请重新查询以确认保存结果。' }
  finally { if (current()) saving.value = false }
}
function switchSession() {
  const next = readAuthSessionSignature()
  if (session === next) return
  session = next; version++; items.value = []; groups.value = []; editing.value = null; loaded.value = false
  saving.value = false; keyword.value = applied = draft.value = notice.value = ''; filter.value = 'all'; page.value = 1
  if (open) void load()
}
const unsubscribe = onAuthSessionSwitch(switchSession)
onMounted(() => window.addEventListener('storage', switchSession))
onUnmounted(() => { version++; open = false; unsubscribe(); window.removeEventListener('storage', switchSession) })
</script>

<style scoped>
.roster { background: white; color: #223047; border: 1px solid #d5dfe9; border-radius: 8px; padding: 14px; min-width: 0; }
.roster-table { overflow-x: auto; }
summary { cursor: pointer; font-weight: 600; }
form, nav { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; margin: 14px 0; }
label { display: grid; gap: 4px; max-width: 100%; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
input, select, button { border: 1px solid #bfcbd8; border-radius: 6px; padding: 7px 11px; background: white; color: inherit; font: inherit; }
button { cursor: pointer; }
button:disabled { cursor: default; opacity: .55; }
form > button:first-of-type { background: #245495; border-color: #245495; color: white; }
thead { background: #f3f6fa; }
summary { padding: 4px; }
td button { color: #205298; white-space: nowrap; }
.caption { display: none; }
.selected, .edit-row { background: #f1f6ff; }
.editor { margin: 4px; align-items: end; }
.editor span { padding: 8px 0; font-size: .875rem; color: #516278; }
.editor input { min-width: 0; }
:focus-visible { outline: 2px solid #245495; outline-offset: 2px; }
table { width: 100%; border-collapse: collapse; }
th, td { overflow-wrap: anywhere; text-align: left; padding: 8px; border-bottom: 1px solid #d5dfe9; }
@media (max-width: 600px) {
  table, tbody, .edit-row, .edit-row td { display: block; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .person { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; align-items: center; padding: 12px 6px; border-top: 1px solid #d5dfe9; }
  .person td { padding: 0; border: 0; overflow-wrap: anywhere; }
  .person td:first-child { font-weight: 600; }
  .person td:last-child { grid-area: 1 / 2; }
  .person td:not(:first-child, :last-child) { grid-column: 1 / -1; display: grid; grid-template-columns: 5em minmax(0, 1fr); font-size: .9rem; }
  .caption { display: inline; color: #516278; }
  .editor { scroll-margin-top: 4rem; }
  .editor label, .editor span { width: 100%; }
  .editor span { padding: 0; }
}
</style>
