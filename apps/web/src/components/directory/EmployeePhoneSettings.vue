<template>
  <dialog ref="dialog" aria-labelledby="phone-title" @cancel.prevent="cancel">
    <header>
      <div>
        <small>{{ member ? '员工通讯录 · 个人设置' : '员工通讯录 · 企业设置' }}</small>
        <h2 id="phone-title">{{ member ? (member.name || '未填写姓名') + '的手机号' : groupsMode ? '部门与角色规则' : '企业手机号设置' }}</h2>
        <small v-if="member">成员 ID {{ member.id }}</small>
      </div>
      <button type="button" :disabled="busy === 'PUT'" @click="cancel">取消</button>
    </header>
    <div ref="content" class="content">
      <p v-if="busy === 'GET'" role="status">正在读取当前设置…</p>
      <fieldset v-else-if="settings" :disabled="!!busy">
        <EmployeePhoneGroups
          v-if="'groups' in settings" ref="groupEditor" v-model="settings.groups"
          :catalog="settings" :levels="levels" />
        <template v-else-if="member">
          <section>
            <h3>通讯录号码 <small>{{ settings.published ? '已公布' : '未公布' }}</small></h3>
            <div class="row">
              <select v-model="action" aria-label="号码操作">
                <option value="keep">保持不变</option>
                <option value="publish">{{ settings.published ? '更换号码' : '公布号码' }}</option>
                <option v-if="settings.published" value="withdraw">撤下号码</option>
              </select>
              <input
                v-if="action === 'publish'" ref="phoneInput" v-model.trim="phone" type="tel" aria-label="通讯录手机号" maxlength="16"
                :aria-invalid="phoneError ? 'true' : undefined" :aria-describedby="phoneError ? 'phone-error' : undefined"
                placeholder="输入 7 至 15 位号码" autocomplete="off">
            </div>
            <p v-if="phoneError" id="phone-error" role="alert" class="warning">{{ phoneError }}</p>
            <p>{{ action === 'withdraw' ? '撤下后，所有人的名片视图都将隐藏此号码。' : '仅用于当前组织。不会同步登录手机号，也不会在这里回显已公布的号码。' }}</p>
          </section>
          <section>
            <h3>可见范围</h3>
            <p v-if="settings.allViewersUnavailable" class="warning">
              已保存名单中的同事均不在当前组织或已停用。请复核个人例外。
              {{ settings.published ? '可以按原规则撤下号码。' : '重新公布前请先更新名单。' }}
            </p>
            <div class="row">
              <select v-model="scope" aria-label="可见范围">
                <option value="inherit">沿用分组及企业规则</option>
                <option value="custom">设置个人例外</option>
              </select>
              <label v-if="scope === 'custom'">其他人
                <select v-model="rule.other" aria-label="其他人">
                  <option v-for="(label, level) in levels" :key="level" :value="level">{{ label }}</option>
                </select>
              </label>
            </div>
            <p v-if="scope === 'inherit' && settings.rule" class="warning">保存将删除个人例外，可能扩大可见范围。</p>
            <p v-if="scope === 'inherit'">优先使用部门与角色规则，未命中时才恢复企业默认（{{ levels[settings.defaultLevel] }}）。</p>
            <p v-if="scope === 'custom'">个人例外覆盖分组和企业规则。名单外的同事按“其他人”显示。</p>
            <div v-for="(viewer, i) in scope === 'custom' ? rule.viewers : []" :key="viewer.id" class="entry">
              <span>{{ labels.get(viewer.id) || viewer.id }}</span>
              <select v-model="viewer.level" aria-label="查看权限">
                <option v-for="(label, level) in levels" :key="level" :value="level">{{ label }}</option>
              </select>
              <button @click="rule.viewers.splice(i, 1)">移除</button>
            </div>
          </section>
          <section>
            <h3>{{ scope === 'custom' ? '指定同事与预览' : '选择预览对象' }}</h3>
            <form class="row" @submit.prevent="search(1)">
              <input ref="lookupInput" v-model.trim="keyword" type="search" maxlength="100" placeholder="输入姓名、部门或岗位" aria-label="查找预览对象">
              <button>查找</button>
            </form>
            <p v-if="lookupState === 'failed'" role="alert" class="warning">未能查找同事，请重试。</p>
            <div class="row">
              <select v-model="viewerId" class="viewer-choice" aria-label="预览对象" :disabled="!choices.length">
                <option value="">{{ viewerPrompt }}</option>
                <option v-for="person in choices" :key="person.id" :value="person.id">{{ labels.get(person.id) }}</option>
              </select>
              <button
                v-if="scope === 'custom'" :disabled="!viewerId || rule.viewers.some(v => v.id === viewerId) || rule.viewers.length >= 100"
                :aria-describedby="viewerId ? 'phone-viewer-summary' : undefined"
                @click="rule.viewers.push({ id: viewerId, level: 'hidden' })">加入名单</button>
            </div>
            <p v-if="viewerId" id="phone-viewer-summary" ref="viewerSummary" class="viewer-summary">
              已选同事 · {{ labels.get(viewerId) }}
            </p>
            <div v-if="pages > 1" class="row">
              <button :disabled="page === 1" @click="search(page - 1)">上一页</button>
              <span>{{ page }} / {{ pages }}</span>
              <button :disabled="page === pages" @click="search(page + 1)">下一页</button>
            </div>
          </section>
        </template>
        <section v-else>
          <h3>企业默认</h3>
          <select v-model="defaultLevel" aria-label="企业默认">
            <option v-for="(label, level) in levels" :key="level" :value="level">{{ label }}</option>
          </select>
          <p>仅影响已公布、没有个人例外且未命中分组规则的号码。脱敏时只显示末四位，无法直接拨号。</p>
        </section>
      </fieldset>
      <section v-if="preview" class="preview" role="status">
        <h3 ref="previewTitle" tabindex="-1">保存后{{ member ? '的可见人数' : '的可见人次' }}</h3>
        <div class="counts"><span v-for="(label, level) in levels" :key="level">{{ label }} <b>{{ preview[level] }}</b></span></div>
        <p v-if="preview.conflicts" class="warning">规则冲突 {{ preview.conflicts }} 人次，按更严格的方式显示。</p>
        <p v-if="preview.empty" class="warning">空交集 {{ preview.empty }} 张名片，规则叠加后无人可见。</p>
        <p v-if="preview.unresolved" class="warning">关系不明 {{ preview.unresolved }} 人次，号码已按隐藏处理。</p>
        <template v-if="(preview.reconfirm ?? 0) > 0">
          <p class="warning">有 {{ preview.reconfirm }} 项角色授权需要重新确认</p>
          <label><input v-model="reviewed" type="checkbox" :disabled="!!busy">我已重新核对并确认角色授权</label>
        </template>
        <p v-if="preview.viewerLevel">{{ labels.get(viewerId) }}，{{ resultText[preview.viewerLevel] }}。</p>
        <p :class="{ warning: preview.expanded > 0 }">可见范围扩大 {{ preview.expanded }}，缩小 {{ preview.reduced }}。请核对后再保存。</p>
      </section>
      <p v-if="error" role="alert" class="warning">{{ error }}</p>
    </div>
    <footer>
      <button v-if="!settings" :disabled="!!busy" @click="load">重新读取</button>
      <button v-else-if="preview" class="primary" :disabled="!!busy || groupEditor?.invalid || !approved" @click="submit('PUT')">确认保存</button>
      <button v-else class="primary" :disabled="!!busy || groupEditor?.invalid" @click="submit('POST')">预览影响</button>
    </footer>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { apiFetch } from '../../utils/api'
import EmployeePhoneGroups, { type GroupSettings } from './EmployeePhoneGroups.vue'

const levels = { hidden: '隐藏', masked: '脱敏', full: '完整' }
const resultText = { hidden: '看不到号码', masked: '只能看到末四位', full: '可查看完整号码' }
type Level = keyof typeof levels
type Person = { id: string; name: string | null; department: string | null; position: string | null }
type Rule = { other: Level; viewers: { id: string; level: Level }[] }
type Settings = { version: number; published: boolean; defaultLevel: Level; rule: Rule | null; allViewersUnavailable?: true }
type Preview = Record<Level, number> & {
  proof: string; expanded: number; reduced: number; viewerLevel?: Level
  conflicts?: number; empty?: number; unresolved?: number; reconfirm?: number
}

const props = defineProps<{ groupsMode?: boolean; member?: Person; people: Person[]; current: () => boolean }>()
const emit = defineEmits<{ cancel: [stale: boolean]; saved: [] }>()
let cardStale = false
const dialog = ref<HTMLDialogElement>()
const content = ref<HTMLElement>()
const settings = ref<Settings | GroupSettings>()
const groupEditor = ref<InstanceType<typeof EmployeePhoneGroups>>()
const defaultLevel = ref<Level>('hidden')
const rule = ref<Rule>({ other: 'hidden', viewers: [] })
const scope = ref<'inherit' | 'custom'>('inherit')
const action = ref<'keep' | 'publish' | 'withdraw'>('keep')
const phone = ref('')
const phoneInput = ref<HTMLInputElement>()
const phoneError = ref('')
const previewTitle = ref<HTMLElement>()
watch([phone, action], () => { phoneError.value = '' }, { flush: 'sync' })
const viewerId = ref('')
const viewerSummary = ref<HTMLElement>()
watch(viewerId, () => viewerSummary.value?.scrollIntoView?.({ block: 'nearest' }), { flush: 'post' })
const keyword = ref('')
const lookupInput = ref<HTMLInputElement>()
const lookupState = ref<'edited' | 'failed'>()
const choices = ref<Person[]>([])
const labels = new Map<string, string>()
const page = ref(1)
const pages = ref(1)
const busy = ref('')
const preview = ref<Preview>()
const reviewed = ref(false)
const approved = computed(() => !!preview.value && ((preview.value.reconfirm ?? 0) === 0 || reviewed.value))
watch(preview, () => { reviewed.value = false }, { flush: 'sync' })
const error = ref('')
const path = '/api/employee-directory/phone-settings'
const controller = new AbortController()
const current = () => !controller.signal.aborted && props.current()
function assertSession() {
  if (!current()) throw new Error('DIRECTORY_SESSION_CHANGED')
}
const options = { cache: 'no-store', signal: controller.signal, assertSession } as const

const draft = computed(() => {
  const version = settings.value?.version
  if (settings.value && 'groups' in settings.value) return { version, groups: settings.value.groups }
  if (!props.member) return { version, defaultLevel: defaultLevel.value }
  return {
    version, memberId: props.member.id, viewerId: viewerId.value || undefined,
    rule: scope.value === 'custom' ? rule.value : null,
    phone: action.value === 'keep' ? undefined : action.value === 'withdraw' ? null : phone.value,
  }
})
watch(draft, () => { preview.value = undefined; error.value = '' }, { deep: true, flush: 'sync' })

const viewerPrompt = computed(() => {
  if (busy.value === 'search') return '正在查找同事…'
  if (lookupState.value === 'edited') return '请先查找同事'
  if (lookupState.value === 'failed') return '查找未完成'
  return choices.value.length ? '选择同事预览，或仅查看统计' : '未找到同事，仅查看统计'
})

function resetLookup(state: 'edited' | 'failed') {
  viewerId.value = ''
  choices.value = []
  page.value = pages.value = 1
  lookupState.value = state
}
watch(keyword, () => resetLookup('edited'), { flush: 'sync' })
watch(lookupState, state => {
  if (state !== 'failed') return
  lookupInput.value?.focus({ preventScroll: true })
  lookupInput.value?.scrollIntoView?.({ block: 'center' })
}, { flush: 'post' })

function setChoices(items: Person[]) {
  lookupState.value = undefined
  choices.value = items.map(({ id, name, department, position }) => {
    labels.set(id, [name || '未填写姓名', '成员 ID ' + id, department, position].filter(Boolean).join(' · '))
    return { id, name, department, position }
  })
}

async function load() {
  busy.value = 'GET'
  error.value = ''
  try {
    const query = props.groupsMode ? '?scope=groups' : props.member ? '?memberId=' + encodeURIComponent(props.member.id) : ''
    const response = await apiFetch(path + query, options)
    const payload = await response.json()
    if (!current()) return
    if (!response.ok || !payload.ok) throw new Error('SETTINGS_UNAVAILABLE')
    if (props.groupsMode) {
      if (!Array.isArray(payload.data?.groups)) throw new Error('SETTINGS_UNAVAILABLE')
      settings.value = payload.data
      return
    }
    const data: Settings = payload.data
    settings.value = data
    defaultLevel.value = data.defaultLevel
    action.value = 'keep'
    phone.value = viewerId.value = keyword.value = ''
    rule.value = data.rule ?? { other: 'hidden', viewers: [] }
    scope.value = data.rule ? 'custom' : 'inherit'
    setChoices(props.people)
    page.value = pages.value = 1
  } catch {
    if (current()) error.value = '无法读取手机号设置，请核对成员状态和管理权限。'
  } finally {
    if (current()) busy.value = ''
  }
}

async function search(next: number) {
  if (busy.value) return
  busy.value = 'search'
  lookupState.value = undefined
  error.value = viewerId.value = ''
  try {
    const q = keyword.value
    for (const target of [next, 1]) {
      const params = new URLSearchParams({ q, page: String(target) })
      const response = await apiFetch('/api/employee-directory?' + params, options)
      const payload = await response.json()
      if (!current()) return
      if (!response.ok || !payload.ok) throw new Error('DIRECTORY_UNAVAILABLE')
      const count = Math.ceil(payload.data.total / payload.data.pageSize)
      if (target > 1 && count > 0 && target > count) {
        setChoices([])
        page.value = pages.value = 1
        continue
      }
      setChoices(payload.data.items)
      page.value = target
      pages.value = count
      return
    }
  } catch {
    if (!current()) return
    resetLookup('failed')
  } finally {
    if (current()) busy.value = ''
  }
}

async function submit(method: 'POST' | 'PUT') {
  if (busy.value || !settings.value || groupEditor.value?.invalid || (method === 'PUT' && !approved.value)) return
  if (action.value === 'publish' && !/^\+?[0-9]{7,15}$/.test(phone.value)) {
    error.value = ''
    phoneError.value = '请输入 7 至 15 位数字，可在开头添加 + 号。'
    await nextTick()
    phoneInput.value?.focus({ preventScroll: true })
    phoneInput.value?.scrollIntoView?.({ block: 'center' })
    return
  }
  // A settings reread cannot refresh the phone already shown on the directory card.
  if (method === 'PUT') cardStale = true
  busy.value = method
  error.value = ''
  try {
    const response = await apiFetch(path + (method === 'POST' ? '/preview' : ''), {
      ...options, method, body: JSON.stringify({ ...draft.value, proof: preview.value?.proof }),
    })
    if (response.status === 409) cardStale = true
    const payload = response.status === 409 ? null : await response.json()
    if (!current()) return
    if (response.status === 409) {
      settings.value = preview.value = undefined
      phone.value = ''
      error.value = '设置或成员已变化，请重新读取并预览。'
    } else if (!response.ok || !payload.ok) {
      preview.value = undefined
      if (response.status === 404 && payload?.error?.code === 'MEMBER_NOT_FOUND' && action.value === 'withdraw' && viewerId.value) {
        viewerId.value = ''
        error.value = '成员状态已变化，已清空预览对象。若要撤下号码，请保留原规则并重新预览。'
      } else {
        error.value = '无法应用设置，请检查成员、权限和号码。'
      }
    } else if (method === 'POST') {
      preview.value = payload.data
    } else {
      if (payload.data?.saved !== true || payload.data.version !== settings.value.version + 1) {
        throw new Error('PHONE_SETTINGS_RECEIPT_MISMATCH')
      }
      emit('saved')
    }
  } catch {
    if (current()) {
      preview.value = undefined
      if (method === 'PUT') {
        settings.value = undefined
        phone.value = ''
      }
      error.value = method === 'POST' ? '无法预览，请重试。' : '未收到保存结果，请重新读取设置。'
    }
  } finally {
    if (current()) {
      busy.value = ''
      await nextTick()
      if (method === 'POST' && previewTitle.value) {
        previewTitle.value.focus({ preventScroll: true })
        previewTitle.value.scrollIntoView?.({ block: 'start' })
      } else if (content.value) content.value.scrollTop = content.value.scrollHeight
    }
  }
}

function cancel() { if (busy.value !== 'PUT') emit('cancel', cardStale) }
onMounted(() => { dialog.value?.showModal(); void load() })
onUnmounted(() => controller.abort())
</script>

<style scoped>
dialog {
  box-sizing: border-box; margin: auto; padding: 0; width: min(36rem, calc(100% - 24px));
  max-height: 90dvh; color: #223047; background: #fff; border: 0; border-radius: 16px;
  box-shadow: 0 22px 68px #10274633; font-size: .925rem;
}
dialog[open] { display: flex; flex-direction: column; }
dialog::backdrop { background: #14284270; }
header, footer, .row, .entry, label, .counts { display: flex; align-items: center; gap: 10px; }
header, footer { justify-content: space-between; padding: 16px 22px; }
header { border-bottom: 1px solid #e2e8f0; }
footer { justify-content: flex-end; border-top: 1px solid #e2e8f0; }
.content { overflow-y: auto; padding: 0 22px 16px; }
h2, h3, p { margin: 0; }
.viewer-choice { overflow: hidden; text-overflow: ellipsis; }
header small, .viewer-summary, .preview p { overflow-wrap: anywhere; }
h2 { margin-top: 4px; font-size: 1.2rem; overflow-wrap: anywhere; }
h3 { font-size: 1rem; margin-bottom: 10px; }
small, p { color: #546780; font-weight: 400; line-height: 1.6; }
h3 small { margin-left: 6px; color: #2455a4; }
p, .row + .row { margin-top: 8px; }
fieldset { border: 0; min-width: 0; margin: 0; padding: 0; }
section { padding-top: 16px; }
section + section { border-top: 1px solid #e4ebf3; margin-top: 16px; }
input, select, button { box-sizing: border-box; border: 1px solid #c9d4e2; background: white; color: inherit; border-radius: 8px; font: inherit; min-height: 40px; padding: 8px 10px; min-width: 0; }
.content :deep(select) { height: max(40px, calc(1.5em + 18px)); }
button { cursor: pointer; flex-shrink: 0; color: #205298; }
button:hover:enabled { background: #f0f6ff; }
button:disabled { opacity: .55; cursor: default; }
.primary, .primary:hover:enabled { background: #205298; color: #fff; padding-inline: 20px; }
.row > input, .row > select { flex: 1; }
.row > select:first-child:not(:only-child) { flex: 0 1 auto; }
.row > label { white-space: nowrap; }
.entry { margin-top: 10px; }
.entry span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.preview { background: #f1f6ff; margin-top: 14px; padding: 14px; border-radius: 10px; }
.preview h3 { scroll-margin-top: 14px; }
.counts { justify-content: space-between; font-size: .86rem; flex-wrap: wrap; }
.warning { color: #944a10; }
@media (max-width: 460px) {
  header, footer, .content { padding-inline: 14px; }
  .row { flex-wrap: wrap; gap: 6px; }
  .row > label { flex: 1 0 100%; justify-content: space-between; }
  .row > select:first-child:not(:only-child) { flex: 1; }
  .row > input[type=tel] { flex: 1 0 100%; }
  .primary { width: 100%; }
}
</style>
