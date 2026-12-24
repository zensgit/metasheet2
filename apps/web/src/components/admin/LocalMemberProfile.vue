<template>
  <section class="local-member-profile" data-testid="local-member-profile" aria-labelledby="profile-title">
    <header class="form-header">
      <svg class="file-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M6.5 3.5h7l4 4v13h-11zM13.5 3.5v4h4M9 12h6M9 16h6" />
      </svg>
      <h4 id="profile-title">{{ confirmTarget ? '确认补建本地目录档案' : '补建本地目录档案' }}</h4>
      <span class="step-text">{{ confirmTarget ? '步骤 2 / 2' : '步骤 1 / 2' }}</span>
    </header>

    <div :hidden="!!confirmTarget">
      <p class="hint">选择通讯录中的主部门，现有组织归属保持不变。</p>
      <div class="department-row">
        <label class="department-field">
          <span>主部门</span>
          <select
            ref="departmentField"
            v-model="selectedDepartmentId"
            data-testid="local-member-profile-department"
            aria-label="本地目录档案主部门"
            :disabled="submitting || confirmTarget !== null"
          >
            <option value="">请选择主部门</option>
            <option v-for="department in departments" :key="department.id" :value="department.id">
              {{ departmentLabel(department) }}
            </option>
          </select>
        </label>
        <button
          v-if="!confirmTarget"
          ref="nextButton"
          class="button primary"
          type="button"
          data-testid="local-member-profile-open"
          :disabled="submitting || !selectedDepartment"
          @click="openConfirm"
        >
          {{ submitting ? '补建中...' : '下一步' }}
        </button>
      </div>
    </div>

    <p v-if="feedback" class="feedback" role="alert" data-testid="local-member-profile-error">{{ feedback }}</p>
    <div
      v-if="confirmTarget && confirmedDepartment"
      ref="confirmation"
      role="dialog"
      tabindex="-1"
      aria-labelledby="profile-title"
      aria-describedby="profile-effect"
      data-testid="local-member-profile-confirm"
      @keydown.esc.stop.prevent="closeConfirm"
    >
      <div class="summary-grid">
        <div class="summary-item">
          <span class="summary-label">目标用户：</span><strong class="summary-value">{{ userLabel(confirmTarget.localUserId) }}</strong>
        </div>
        <div class="summary-item">
          <span class="summary-label">主部门：</span><strong class="summary-value">{{ departmentLabel(confirmedDepartment) }}</strong>
        </div>
      </div>
      <details class="id-details" @toggle="revealActions">
        <summary>核对完整编号</summary>
        <code>用户 ID：{{ confirmTarget.localUserId }}</code>
        <code>部门 ID：{{ confirmedDepartment.id }}</code>
      </details>
      <p id="profile-effect" class="visibility-note">补建档案后，主部门将参与通讯录的号码可见性判断。组织归属和主管设置保持不变。</p>
      <footer ref="actions" class="form-actions">
        <button class="button secondary" type="button" :disabled="submitting" @click="closeConfirm">取消</button>
        <button class="button primary" type="button" data-testid="local-member-profile-submit" :disabled="submitting" @click="submit">
          {{ submitting ? '正在补建…' : '确认补建' }}
        </button>
      </footer>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { apiFetch } from '../../utils/api'

type Department = { id: string; name: string }
type ConfirmTarget = { localUserId: string; departmentId: string }

const props = defineProps<{
  open: boolean
  selectedUserId: string
  sessionCurrent: (userId: string) => boolean
  assertSession: (headers: Headers) => void
  targetName: string
  admission: {
    userId: string
    localProfileDepartments: Department[] | null
  }
}>()

const emit = defineEmits<{
  saving: [pending: boolean]
  completed: [receipt: { localUserId: string; department: string; accountId: string }]
}>()

const FAILURE_MESSAGE = '未能确认补建结果。请先点击「刷新准入状态」核对本地目录档案。'
const departmentField = ref<HTMLSelectElement>()
const nextButton = ref<HTMLButtonElement>()
const confirmation = ref<HTMLElement>()
const actions = ref<HTMLElement>()
const selectedDepartmentId = ref('')
const confirmTarget = ref<ConfirmTarget | null>(null)
const submitting = ref(false)
const feedback = ref('')
let operationSerial = 0
let active = true

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const departments = computed(() => props.admission.localProfileDepartments ?? [])
const selectedDepartment = computed(() => departments.value.find((department) => department.id === selectedDepartmentId.value) ?? null)
const confirmedDepartment = computed(() => {
  const departmentId = confirmTarget.value?.departmentId
  return departments.value.find((department) => department.id === departmentId) ?? null
})
const departmentLabels = computed(() => {
  const groups = new Map<string, Department[]>()
  for (const department of departments.value) {
    const group = groups.get(department.name) ?? []
    group.push(department)
    groups.set(department.name, group)
  }
  const labels = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length === 1) {
      labels.set(group[0].id, group[0].name)
      continue
    }
    const prefixCounts = new Map<string, number>()
    for (const department of group) {
      if (!UUID_PATTERN.test(department.id)) continue
      const prefix = department.id.slice(0, 8).toLowerCase()
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1)
    }
    for (const department of group) {
      const prefix = department.id.slice(0, 8).toLowerCase()
      const short = UUID_PATTERN.test(department.id) && prefixCounts.get(prefix) === 1
      labels.set(department.id, `${department.name}（${short ? department.id.slice(0, 8) : department.id}）`)
    }
  }
  return labels
})

function departmentLabel(department: Department): string {
  return departmentLabels.value.get(department.id) ?? department.name
}

function userLabel(userId: string): string {
  return UUID_PATTERN.test(userId) ? props.targetName : `${props.targetName}（${userId}）`
}

function contextCurrent(target: ConfirmTarget): boolean {
  return props.selectedUserId === target.localUserId
    && props.admission.userId === target.localUserId
    && selectedDepartmentId.value === target.departmentId
    && departments.value.some((department) => department.id === target.departmentId)
    && props.sessionCurrent(target.localUserId)
}

function requestCurrent(operationId: number, target: ConfirmTarget): boolean {
  return active && operationId === operationSerial && contextCurrent(target)
}

function revealActions(event: Event): void {
  if (props.open && (event.currentTarget as HTMLDetailsElement).open) {
    actions.value?.scrollIntoView?.({ block: 'nearest' })
  }
}

function openConfirm(): void {
  if (submitting.value || !selectedDepartment.value) return
  const localUserId = props.admission.userId
  const target = { localUserId, departmentId: selectedDepartment.value.id }
  if (!contextCurrent(target)) return
  feedback.value = ''
  confirmTarget.value = target
  void nextTick(() => confirmation.value?.focus())
}

function closeConfirm(): void {
  if (submitting.value) return
  confirmTarget.value = null
  void nextTick(() => nextButton.value?.focus())
}

function reportFailure(operationId: number, target: ConfirmTarget): void {
  feedback.value = FAILURE_MESSAGE
  confirmTarget.value = null
  void nextTick(() => {
    if (props.open && requestCurrent(operationId, target) && document.activeElement === document.body) {
      departmentField.value?.focus()
    }
  })
}

async function submit(): Promise<void> {
  const target = confirmTarget.value
  if (!target || submitting.value || !active || !contextCurrent(target) || !confirmedDepartment.value) return
  const department = departmentLabel(confirmedDepartment.value)
  const operationId = ++operationSerial
  submitting.value = true
  emit('saving', true)
  feedback.value = ''
  let completed = false
  try {
    const response = await apiFetch('/api/admin/directory/local/member-profiles', {
      method: 'POST',
      body: JSON.stringify(target),
      assertSession: props.assertSession,
    })
    let payload: Record<string, unknown> = {}
    try {
      payload = await response.json() as Record<string, unknown>
    } catch {
      payload = {}
    }
    if (!requestCurrent(operationId, target)) return
    const data = payload.data && typeof payload.data === 'object'
      ? payload.data as Record<string, unknown>
      : null
    const accountId = data?.accountId
    const matched = response.ok
      && payload.ok === true
      && data?.localUserId === target.localUserId
      && data.departmentId === target.departmentId
      && typeof accountId === 'string'
      && accountId.trim().length > 0
    if (!matched) {
      reportFailure(operationId, target)
      return
    }
    completed = true
    confirmTarget.value = null
    emit('saving', false)
    emit('completed', { localUserId: target.localUserId, department, accountId })
  } catch {
    if (!requestCurrent(operationId, target)) return
    reportFailure(operationId, target)
  } finally {
    if (active && operationId === operationSerial && !completed) {
      submitting.value = false
      emit('saving', false)
    }
  }
}

watch(() => props.open, (open) => {
  if (!open && !submitting.value) confirmTarget.value = null
})

watch(() => [props.selectedUserId, props.admission], () => {
  operationSerial += 1
  if (submitting.value) emit('saving', false)
  selectedDepartmentId.value = ''
  confirmTarget.value = null
  submitting.value = false
  feedback.value = ''
})

onBeforeUnmount(() => {
  if (submitting.value) emit('saving', false)
  active = false
  operationSerial += 1
})
</script>

<style scoped>
.local-member-profile {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 16px 18px;
  color: #18365f;
  background: #f5f9ff;
  border: 1px solid #d7e6fa;
  border-radius: 12px;
  font-size: 14px;
}
.form-header { display: flex; align-items: center; gap: 9px; margin-bottom: 12px; }
.file-icon { width: 21px; height: 21px; flex: 0 0 auto; stroke: #2563eb; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
h4 { min-width: 0; margin: 0; color: #123d75; font-size: 16px; line-height: 1.5; overflow-wrap: anywhere; }
.step-text { margin-left: auto; flex: 0 0 auto; color: #536b89; font-size: 12px; }
.hint { margin: 0 0 14px; color: #465f7e; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.department-row { display: flex; align-items: flex-end; gap: 12px; }
.department-field { display: grid; flex: 1; min-width: 0; gap: 7px; color: #426184; font-size: 13px; }
select { box-sizing: border-box; min-width: 0; width: 100%; overflow: clip; min-height: 38px; padding: 7px 32px 7px 11px; color: #18365f; background: #fff; border: 1px solid #c8dcf5; border-radius: 8px; font: inherit; }
select:focus, .button:focus-visible, summary:focus-visible { outline: 2px solid #93b4ef; outline-offset: 2px; }
select:disabled, .button:disabled { cursor: not-allowed; opacity: .6; }
.button { min-height: 38px; padding: 8px 17px; border: 1px solid transparent; border-radius: 8px; font: inherit; white-space: nowrap; cursor: pointer; }
.primary { color: #fff; background: #2563eb; border-color: #2563eb; }
.primary:hover:not(:disabled) { background: #1d4ed8; }
.secondary { color: #28537f; background: #fff; border-color: #c8dcf5; }
.summary-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
.summary-item { min-width: 0; }
.summary-label { display: block; margin-bottom: 2px; color: #546b89; font-size: 12px; }
.summary-value { display: block; color: #173b68; font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; }
.id-details { margin-top: 8px; padding: 4px 0 10px; border-bottom: 1px solid #dce9f8; }
summary { width: fit-content; color: #426184; font-size: 13px; cursor: pointer; }
code { display: block; margin-top: 10px; color: #173b68; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; word-break: break-all; }
.visibility-note { margin: 13px 0 0; color: #465f7e; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.form-actions { scroll-margin-block-end: 24px; display: flex; justify-content: flex-end; gap: 10px; margin-top: 12px; }
.feedback { margin: 10px 0 0; color: #b91c1c; }
[role="dialog"]:focus { outline: none; }
@media (max-width: 480px) {
  .local-member-profile { padding: 14px; }
  [role="dialog"] { scroll-margin-block-end: 24px; }
  .form-header { gap: 5px; }
  h4 { font-size: 15px; }
  .step-text { font-size: 11px; }
  .department-row { flex-direction: column; align-items: stretch; }
  .summary-grid { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 10px; }
  .summary-value { font-size: 14px; }
  .form-actions > button { flex: 1; }
}
@media (max-width: 355px) {
  .summary-grid { grid-template-columns: 1fr; }
  .summary-item { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 4px; }
  .file-icon { display: none; }
}
</style>
