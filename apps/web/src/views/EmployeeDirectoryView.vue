<template>
  <component :is="quickSearch ? 'section' : 'main'" ref="panel" class="directory" :style="{ minHeight }" :class="{ compact: quickSearch, refreshing: minHeight }">
    <router-link v-if="!quickSearch" to="/home">我的应用</router-link>
    <h1 v-if="!quickSearch">内部通讯录</h1>
    <form class="filters" @submit.prevent="search">
      <label>查找同事<input :autofocus="quickSearch" v-model.trim="keyword" :disabled="saving" type="search" maxlength="100" placeholder="输入姓名、部门或岗位"></label>
      <label>部门<select aria-label="部门" v-model="departmentChoice" :disabled="saving" @change="search">
        <option value="">全部部门</option>
        <option v-if="departmentChoice === null" :value="null" disabled>已按部门筛选</option>
        <option v-for="name in departments" :key="name">{{ name }}</option>
      </select></label>
      <button :disabled="saving">查询</button>
      <button v-if="canManagePhone" type="button" class="secondary phone-default" :disabled="saving" @click="openPhone($event)">企业手机号设置</button>
      <button v-if="canManagePhone" type="button" class="secondary" :disabled="saving" @click="openPhone($event, undefined, true)">部门与角色规则</button>
    </form>
    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="emailResult && !emailResult.memberId" class="email-result" role="status" tabindex="-1">{{ emailResult.text }}</p>
    <p v-if="loading" class="loading" role="status">正在读取通讯录…</p>
    <p v-else-if="readError" role="alert">{{ readError }} <button ref="pageResult" class="secondary" @click="load({ reason: 'page', restore: retryEdit })">重试</button></p>
    <template v-else>
      <p v-if="!members.length" ref="pageResult" tabindex="-1">没有找到符合条件的成员。</p>
      <template v-else>
        <p ref="pageResult" class="count" tabindex="-1">
          <span v-if="total > pageSize">第 {{ page }} 页 · </span>共 {{ total }} 位成员
        </p>
        <ul class="members">
          <li v-for="member in members" :key="member.id">
            <h2>{{ member.name || '未填写姓名' }}</h2>
            <small v-if="canManagePhone">成员 ID {{ member.id }}</small>
            <p>{{ [member.department, member.position].filter(Boolean).join(' · ') || '部门及岗位待补充' }}</p>
            <div v-if="member.workEmail" class="contact">
              <span>工作邮箱</span><a :href="'mailto:' + encodeURIComponent(member.workEmail)">{{ member.workEmail }}</a>
            </div>
            <div v-if="member.phone" class="contact">
              <span>手机号</span>
              <a v-if="member.phone.level === 'full'" :href="'tel:' + member.phone.value">{{ member.phone.value }}</a>
              <span v-else>{{ member.phone.value }}</span>
            </div>
            <p v-if="emailResult?.memberId === member.id" class="email-result" role="status" tabindex="-1">{{ emailResult.text }}</p>
            <form v-if="canPublish && editing === member.id" class="editor" @submit.prevent="publish(member, $event)">
              <label>本组织可见的工作邮箱<input v-model.trim="email" :disabled="saving" type="email" maxlength="254" placeholder="留空以撤下邮箱"></label>
              <p v-if="missingReceipt" role="alert" tabindex="-1">未取得保存回执，请刷新后核对。</p>
              <button :disabled="saving">保存</button>
              <button class="secondary" type="button" :disabled="saving" @click="cancelEmail">取消</button>
            </form>
            <button v-else-if="canPublish" :ref="el => setEmailButton(member.id, el)"
              class="link" :disabled="saving" @click="edit(member, $event)">{{ member.workEmail ? '编辑工作邮箱' : '公布工作邮箱' }}</button>
            <button v-if="canManagePhone" class="link" :disabled="saving" @click="openPhone($event, member)">管理手机号</button>
          </li>
        </ul>
      </template>
      <nav v-if="page > 1 || total > pageSize" aria-label="通讯录分页">
        <button class="secondary" :disabled="saving || page === 1" @click="turn(-1)">上一页</button>
        <span>第 {{ page }} 页</span>
        <button class="secondary" :disabled="saving || page * pageSize >= total" @click="turn(1)">下一页</button>
      </nav>
    </template>
    <EmployeePhoneSettings
      v-if="phoneEdit" :groups-mode="phoneEdit.groupsMode" :member="phoneEdit.member" :people="members"
      :current="phoneEdit.current" @cancel="cancelPhoneEdit" @saved="phoneSaved" />
  </component>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import EmployeePhoneSettings from '../components/directory/EmployeePhoneSettings.vue'
import { apiFetch, authHeaders } from '../utils/api'
import { subscribeToLocationChanges } from '../utils/browserLocation'
import { onAuthSessionSwitch, readAuthSessionSignature, readStoredToken } from '../composables/authPrincipal'

const props = defineProps<{ quickSearch?: boolean }>()

type Member = {
  id: string
  name: string | null
  department: string | null
  position: string | null
  workEmail: string | null
  phone?: { level: 'full' | 'masked'; value: string }
}

type EmailEdit = Pick<Member, 'id' | 'workEmail'>

function validPhone(phone: Member['phone']) {
  return typeof phone?.value === 'string' && (
    (phone.level === 'full' && /^\+?[0-9]{7,15}$/.test(phone.value))
    || (phone.level === 'masked' && /^\*\*\* \*\*\*\* [0-9]{4}$/.test(phone.value))
  )
}

const panel = ref<HTMLElement>()
const pageResult = ref<HTMLElement | null>(null)
const minHeight = ref('')
const members = ref<Member[]>([])
const departments = ref<string[]>([])
const keyword = ref('')
const department = ref('')
// Keep the retry filter out of the DOM when the department list is unavailable.
const departmentChoice = computed({
  get: () => department.value && !departments.value.length ? null : department.value,
  set: (value: string | null) => { department.value = value ?? '' },
})
const total = ref(0)
const page = ref(1)
const pageSize = ref(30)
type DirectoryRead = {
  reason?: 'refresh' | 'page'
  result?: EmailResult
  restore?: EmailEdit
  focusEmail?: string
}
const loading = shallowRef<DirectoryRead | null>({})
const readError = ref('')
let retryEdit: EmailEdit | undefined
const canPublish = ref(false)
const canManagePhone = ref(false)
const phoneEdit = ref<{ opener: HTMLButtonElement; member?: Member; groupsMode: boolean; current: () => boolean } | null>(null)
const editing = ref('')
const email = ref('')
const missingReceipt = ref(false)
const message = ref('')
type EmailResult = { memberId: string; text: string }
const emailResult = ref<EmailResult>()
const publishing = ref(false)
const saving = computed(() => publishing.value || !!loading.value?.result)
let appliedKeyword = ''
let generation = 0
let publication = 0
// An ordinary session can switch the organization hint without changing tokens.
function directorySession() {
  const signature = readAuthSessionSignature()
  return signature === 'invalid' ? signature : JSON.stringify([signature, authHeaders()['x-tenant-id']])
}
let session = directorySession()

function directoryRequest() {
  const owner = session
  const request = generation
  const current = () => request === generation && owner === directorySession()
  function assertSession() {
    if (!current()) throw new Error('DIRECTORY_SESSION_CHANGED')
  }
  return { current, assertSession }
}

const quickSearchEvent = 'metasheet:directory-quick-search'
let quickSearchOpen = false
let refreshAfterEdit = false

function onQuickSearch(event: Event) {
  quickSearchOpen = (event as CustomEvent<boolean>).detail
  if (quickSearchOpen) {
    if (!editing.value && !phoneEdit.value && members.value.length && panel.value) {
      minHeight.value = `${panel.value.offsetHeight}px`
    }
    for (const member of members.value) delete member.phone
  } else if (editing.value) {
    refreshAfterEdit = true
  } else if (!phoneEdit.value) {
    refreshDirectory()
  }
}

const emailButtons = new Map<string, HTMLButtonElement>()
function setEmailButton(id: string, el: unknown) {
  if (el instanceof HTMLButtonElement) emailButtons.set(id, el)
  else emailButtons.delete(id)
}

function cancelEmail() {
  const id = editing.value
  editing.value = ''
  if (refreshAfterEdit) void load({ focusEmail: id })
  else void focusEmailButton(id, false)
}

async function focusEmailButton(id: string, afterRefresh: boolean) {
  const { current } = directoryRequest()
  await nextTick()
  if (!current() || editing.value || quickSearchOpen) return
  if (afterRefresh && document.activeElement !== document.body) return
  emailButtons.get(id)?.focus()
}

async function load(options: DirectoryRead = {}): Promise<void> {
  const { reason, result, restore, focusEmail } = options
  retryEdit = undefined
  emailResult.value = undefined
  refreshAfterEdit = false
  generation++
  const { current, assertSession } = directoryRequest()
  // Keep the scroll range while stale contacts are absent from the DOM.
  minHeight.value = reason === 'refresh' && panel.value ? `${panel.value.offsetHeight}px` : ''
  loading.value = options
  members.value = []
  canPublish.value = canManagePhone.value = false
  phoneEdit.value = null
  editing.value = ''
  readError.value = ''
  try {
    if (!readStoredToken()) {
      total.value = 0
      return
    }
    const params = new URLSearchParams({ q: appliedKeyword, department: department.value, page: String(page.value) })
    const response = await apiFetch('/api/employee-directory?' + params, { cache: 'no-store', assertSession })
    const payload = response.ok ? await response.json() : null
    if (!current()) return
    if (!response.ok || !payload.ok) {
      readError.value = response.status === 409 ? '请先选择当前组织。' : response.status === 403 ? '当前账号不属于此组织或已停用。' : '暂时无法读取通讯录。'
      if (response.status === 503) retryEdit = restore
      else departments.value = []
      return
    }
    departments.value = payload.data.departments
    if (department.value && !departments.value.includes(department.value)) {
      department.value = ''
      page.value = 1
      return load({ ...options, reason: reason === 'page' ? 'page' : undefined })
    }
    if (page.value > 1 && !payload.data.items.length) {
      page.value = 1
      return load({ ...options, reason: reason === 'page' ? 'page' : undefined })
    }
    members.value = payload.data.items.map((member: Member) => !quickSearchOpen && validPhone(member.phone) ? member : { ...member, phone: undefined })
    canManagePhone.value = !props.quickSearch && payload.data.canManagePhone === true
    total.value = payload.data.total
    pageSize.value = payload.data.pageSize
    canPublish.value = !props.quickSearch && payload.data.canPublish === true
    if (restore && canPublish.value && members.value.some(m => m.id === restore.id && m.workEmail === restore.workEmail)) {
      editing.value = restore.id
    }
  } catch {
    if (current()) readError.value = '暂时无法读取通讯录。'
  } finally {
    if (current()) {
      loading.value = null
      if (!quickSearchOpen) minHeight.value = ''
      if (result) {
        const listed = canPublish.value && members.value.some(member => member.id === result.memberId)
        emailResult.value = listed ? result : { memberId: '', text: result.text }
      }
      if (reason === 'page' || result) await focusPageResult(current, !!result)
      else if (focusEmail) await focusEmailButton(focusEmail, true)
    }
  }
}

async function focusPageResult(current: () => boolean, afterSave = false) {
  await nextTick()
  const el = afterSave && !readError.value ? panel.value?.querySelector<HTMLElement>('.email-result') : pageResult.value
  if (!current() || !el || (afterSave && quickSearchOpen)) return
  // The initiating control unmounts while loading. Respect any focus the user moved in the meantime.
  if (document.activeElement !== document.body && document.activeElement !== panel.value?.closest('dialog')) return
  el.focus({ preventScroll: true })
  if (document.activeElement === el) el.scrollIntoView?.({ block: afterSave ? 'center' : 'start', inline: 'nearest' })
}
function openPhone(event: Event, member?: Member, groupsMode = false) {
  const { current } = directoryRequest()
  if (!current()) return syncSession()
  message.value = ''
  emailResult.value = undefined
  phoneEdit.value = { opener: event.currentTarget as HTMLButtonElement, member, groupsMode, current }
}
async function cancelPhoneEdit(stale: boolean) {
  const edit = phoneEdit.value
  phoneEdit.value = null
  if (stale) return reloadPreservingEmailEdit()
  await nextTick()
  if (!edit?.current() || phoneEdit.value || quickSearchOpen || !edit.opener.isConnected) return
  if (document.activeElement === document.body) edit.opener.focus()
}
function phoneSaved() {
  message.value = '手机号设置已更新。'
  reloadPreservingEmailEdit()
}
function reloadPreservingEmailEdit() {
  const member = members.value.find(m => m.id === editing.value)
  const restore = member && { id: member.id, workEmail: member.workEmail }
  void load({ restore })
}
function search() {
  page.value = 1
  message.value = ''
  appliedKeyword = keyword.value
  void load()
}
function turn(step: number) { page.value += step; void load({ reason: 'page' }) }
async function edit(member: Member, event: Event) {
  const card = (event.currentTarget as HTMLElement).closest('li')
  missingReceipt.value = false
  editing.value = member.id
  email.value = member.workEmail ?? ''
  emailResult.value = undefined
  message.value = ''
  await nextTick()
  if (editing.value !== member.id) return
  const input = card?.querySelector<HTMLInputElement>('.editor input')
  input?.focus({ preventScroll: true })
  input?.form?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
}
async function publish(member: Member, event: Event) {
  const owner = session
  const { current, assertSession } = directoryRequest()
  if (saving.value || !current()) return
  const attempt = ++publication
  const editor = event.currentTarget as HTMLFormElement
  const submitted = email.value
  const sameDraft = () => current() && editing.value === member.id && panel.value?.contains(editor) && email.value === submitted
  missingReceipt.value = false
  publishing.value = true
  try {
    const response = await apiFetch('/api/employee-directory/' + encodeURIComponent(member.id) + '/work-email', {
      assertSession, method: 'PUT', body: JSON.stringify({ workEmail: submitted || null, expected: member.workEmail }),
    })
    if (!sameDraft()) {
      // Keep the next save based on the confirmed value without replacing a newer draft.
      if (current() && response.ok) member.workEmail = submitted || null
      return
    }
    const text = response.ok ? '工作邮箱已更新。' : response.status === 409 ? '工作邮箱已被修改，请核对最新值。' : '工作邮箱未保存。'
    void load({ reason: 'refresh', result: { memberId: member.id, text } })
  } catch {
    if (!sameDraft()) return
    missingReceipt.value = true
    await nextTick()
    if (!current() || document.activeElement !== document.body) return
    const warning = editor.querySelector<HTMLElement>('[role="alert"]')
    warning?.focus({ preventScroll: true })
    if (warning && document.activeElement === warning) editor.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  } finally {
    if (attempt === publication && owner === session) publishing.value = false
  }
}
let switchingSession = false
function syncSession() {
  const next = directorySession()
  if (session === next) return
  // Storage or location and focus may report the same switch synchronously.
  switchingSession = true
  queueMicrotask(() => { switchingSession = false })
  session = next
  departments.value = []
  department.value = keyword.value = email.value = ''
  publishing.value = false
  search()
}
function focused() {
  syncSession()
  if (switchingSession || quickSearchOpen || editing.value || phoneEdit.value) return
  refreshDirectory()
}

function refreshDirectory() {
  // Repeat a pending read with its original paging, feedback and focus targets.
  void load(loading.value ?? { reason: 'refresh', restore: retryEdit })
}
const unsubscribe = onAuthSessionSwitch(syncSession)
const stopLocationSync = subscribeToLocationChanges(syncSession)
onMounted(() => {
  if (props.quickSearch) window.dispatchEvent(new CustomEvent(quickSearchEvent, { detail: true }))
  else window.addEventListener(quickSearchEvent, onQuickSearch)
  window.addEventListener('storage', syncSession)
  window.addEventListener('focus', focused)
  void load()
})
// The header and page can unmount together during navigation.
onBeforeUnmount(() => window.removeEventListener(quickSearchEvent, onQuickSearch))
onUnmounted(() => {
  if (props.quickSearch) window.dispatchEvent(new CustomEvent(quickSearchEvent, { detail: false }))
  generation++
  session = ''
  unsubscribe()
  stopLocationSync()
  window.removeEventListener('storage', syncSession)
  window.removeEventListener('focus', focused)
})
</script>

<style scoped>
.directory { max-width: 70rem; margin: 0 auto; padding: clamp(16px, 4vw, 48px); color: #223047; }
.directory.compact { padding: 0; }
.refreshing { overflow-anchor: none; }
.loading { position: sticky; top: 12px; }
.directory h1 { margin: 12px 0 22px; }
.directory a, .link { color: #2455a4; }
.filters, nav, .editor { display: flex; align-items: end; gap: 12px; flex-wrap: wrap; }
label { display: grid; gap: 6px; font-size: .9rem; }
.filters label { min-width: 0; max-width: 100%; grid-template-columns: minmax(0, 1fr); }
.filters label:first-child { flex: 1 1 14rem; }
.filters label:nth-child(2) { flex: 0 1 12rem; }
.filters input, .filters select, .filters button { min-width: 0; min-height: 40px; }
.filters select { height: max(40px, calc(1.5em + 18px)); }
input, select, button { font: inherit; padding: 8px 12px; border-radius: 6px; border: 1px solid #bdc9d6; }
button { background: #205298; color: white; cursor: pointer; }
.secondary { color: #28384c; background: white; }
button:disabled { opacity: .5; cursor: default; }
.members { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,17rem),1fr)); gap: 12px; }
.members li { padding: 16px; background: white; border: 1px solid #d9e1eb; border-radius: 8px; overflow-wrap: anywhere; }
.members small { color: #546780; }
h2 { font-size: 1.15rem; margin: 0 0 4px; }
.contact { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; margin-top: 10px; }
.contact > span:first-child { color: #516278; font-size: .9rem; }
.link { border: none; background: none; padding: 10px 0 0; }
.link + .link { margin-left: 16px; }
.phone-default { margin-left: auto; }
@media (max-width: 560px) {
  .filters label:first-child { flex-basis: 100%; }
  .filters label:nth-child(2) { flex: 1 1 6.5em; }
  .filters .secondary { flex: 1 0 100%; margin-left: 0; }
}
.editor { margin-top: 12px; gap: 8px; }
.editor label { flex-basis: 100%; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.editor input { min-width: 0; }
.editor [role="alert"] { flex-basis: 100%; margin: 0; padding: 8px 10px; color: #854306; background: #fff5dc; border-radius: 6px; }
.email-result { margin: 10px 0 0; padding: 8px 10px; color: #194887; background: #edf5ff; border-radius: 6px; }
.count { margin: 16px 0 10px; color: #516278; }
nav { align-items: center; margin-top: 16px; }
</style>
