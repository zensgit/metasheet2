<template>
  <section class="scope-editor" data-testid="elearning-course-scope-section" aria-labelledby="elearning-scope-title" :aria-busy="busy">
    <h2 id="elearning-scope-title">{{ tr('Course visibility for self-enrollment', '自主报名可见范围') }}</h2>
    <form class="scope-row" @submit.prevent="findCourses">
      <label>
        {{ tr('Course title or ID', '课程名称或 ID') }}
        <input v-model="search" type="search" maxlength="100" data-testid="elearning-scope-search" :disabled="busy">
      </label>
      <button data-testid="elearning-scope-find" :disabled="busy">{{ tr('Find courses', '查找课程') }}</button>
    </form>
    <label v-if="courses.length">
      {{ tr('Course', '课程') }}
      <select v-model="selectedId" data-testid="elearning-scope-course" :disabled="busy" @change="loadCourse(selectedId)">
        <option value="">{{ tr('Select a course', '请选择课程') }}</option>
        <option v-for="course in courses" :key="course.courseId" :value="course.courseId">
          {{ optionLabel(course) }}
        </option>
      </select>
    </label>
    <form v-if="scope" class="scope-fields" @submit.prevent="save">
      <fieldset :disabled="busy || conflict">
        <legend>{{ tr('Who can enroll', '可报名的人员') }}</legend>
        <p v-if="!rows.length">{{ tr('An empty audience closes self-enrollment.', '范围为空时，无人可以自主报名。') }}</p>
        <div v-for="(row, i) in rows" :key="row.key" class="scope-rule">
          <label>
            {{ tr('Audience', '范围类型') }}
            <select :value="row.rule.subjectType" :data-testid="`elearning-scope-rule-type-${i}`" @change="changeType(row, $event)">
              <option value="user">{{ tr('Specific person', '指定人员') }}</option>
              <option value="department">{{ tr('Department', '部门') }}</option>
              <option value="position">{{ tr('Position', '岗位') }}</option>
              <option value="all">{{ tr('Everyone in this organization', '本组织所有人员') }}</option>
            </select>
          </label>
          <ElearningAssigneePicker
            v-if="row.rule.subjectType === 'user'"
            :scope-course-id="scope.courseId"
            :model-value="row.rule.subjectRef ?? ''" :is-zh="isZh" :label="tr('Person', '人员')" show-selected-id
            :test-id-prefix="`elearning-scope-user-${i}`" :paste-test-id="`elearning-scope-user-id-${i}`"
            :disabled="busy || conflict" @update:model-value="row.rule.subjectRef = $event"
          />
          <label v-else-if="row.rule.subjectType !== 'all'">
            {{ row.rule.subjectType === 'department' ? tr('Department ID from your organization directory', '本组织通讯录中的部门 ID') : tr('Position title', '岗位名称') }}
            <input v-model.trim="row.rule.subjectRef" type="text" :data-testid="`elearning-scope-subject-${i}`" required>
          </label>
          <label v-if="row.rule.subjectType === 'department'" class="scope-row">
            <input v-model="row.rule.includeChildren" type="checkbox" :data-testid="`elearning-scope-children-${i}`">
            {{ tr('Include subdepartments', '包含下级部门') }}
          </label>
          <button type="button" :data-testid="`elearning-scope-remove-${i}`" @click="rows.splice(i, 1)">
            {{ tr('Remove rule', '移除此范围') }}
          </button>
        </div>
        <button type="button" data-testid="elearning-scope-add" :disabled="rows.length >= 100" @click="addRule">
          {{ tr('Add audience rule', '添加范围') }}
        </button>
      </fieldset>
      <label>
        {{ tr('Reason for change', '变更原因') }}
        <input v-model.trim="reason" data-testid="elearning-scope-reason" :disabled="busy || conflict" required>
      </label>
      <button data-testid="elearning-scope-save" :disabled="!canSave">
        {{ tr('Save enrollment visibility', '保存报名范围') }}
      </button>
    </form>
    <p v-if="message" data-testid="elearning-scope-status" role="status">{{ message }}</p>
    <button v-if="selectedId && (conflict || !scope || reloadOffered)" data-testid="elearning-scope-reload"
      type="button" :disabled="busy" @click="loadCourse(selectedId)">
      {{ tr('Reload saved audience', '重新载入已保存的范围') }}
    </button>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ElearningApiError, getElearningCourseScope, listElearningScopeCourses, setElearningCourseScope,
  type ElearningCourseScope, type ElearningScopeCourse, type ElearningScopeRule,
} from '../services/elearning'
import ElearningAssigneePicker from './ElearningAssigneePicker.vue'
import { elearningErrorMessage } from './elearningLabels'

const props = defineProps<{ isZh: boolean; publishedCourse?: ElearningScopeCourse | null }>()
const emit = defineEmits<{ busy: [value: boolean] }>()
const search = ref('')
const courses = ref<ElearningScopeCourse[]>([])
const selectedId = ref('')
const scope = ref<ElearningCourseScope | null>(null)
const rows = ref<{ key: number; rule: ElearningScopeRule }[]>([])
const reason = ref('')
const busy = ref(false)
const conflict = ref(false)
const reloadOffered = ref(false)
const message = ref('')
let nextKey = 0
let operation = 0
const rules = computed(() => rows.value.map(({ rule }) => rule))
const canSave = computed(() => Boolean(scope.value) && !busy.value && !conflict.value && Boolean(reason.value)
  && rules.value.every((r) => r.subjectType === 'all' || r.subjectRef?.trim())
  && JSON.stringify(rules.value) !== JSON.stringify(scope.value?.rules))

function tr(en: string, zh: string): string { return props.isZh ? zh : en }

function optionLabel(course: ElearningScopeCourse): string {
  const hasSameTitle = courses.value.some(other => other.courseId !== course.courseId && other.title === course.title)
  return hasSameTitle ? `${course.title} (${course.courseId})` : course.title
}

function errorText(error: unknown): string {
  if (error instanceof ElearningApiError) {
    if (error.code === 'scope_busy' && error.status === 409) return tr('This course is being updated. Try saving again shortly.', '课程正在更新，请稍后重试。')
    if (error.code === 'ORG_CONTEXT_REQUIRED') return elearningErrorMessage(error.code, error.status, props.isZh)
    if (error.status === 403) return tr('You do not have permission for this audience.', '你没有管理此范围的权限。')
    if (error.code === 'subject_not_found') return tr('Check that each audience member exists in this organization.', '请核对所选人员、部门或岗位在本组织中有效。')
    if (error.code === 'invalid_input') return tr('Check the audience rules for invalid or duplicate entries.', '请检查范围是否填写正确或有重复项。')
    return elearningErrorMessage(error.code, error.status, props.isZh)
  }
  return tr('Request failed. Try again.', '请求失败，请重试。')
}

function changeType(row: { rule: ElearningScopeRule }, event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (value === 'all' || value === 'user' || value === 'department' || value === 'position') {
    row.rule = { subjectType: value, subjectRef: value === 'all' ? null : '', includeChildren: false }
  }
}

function addRule() {
  rows.value.push({ key: ++nextKey, rule: { subjectType: 'user', subjectRef: '', includeChildren: false } })
}

async function findCourses() {
  if (busy.value) return
  const seq = ++operation
  busy.value = true
  message.value = ''
  try {
    const found = await listElearningScopeCourses(search.value)
    if (seq !== operation) return
    const current = courses.value.find((c) => c.courseId === selectedId.value)
    courses.value = current && !found.some((c) => c.courseId === current.courseId) ? [current, ...found] : found
    if (!found.length) message.value = tr('No matching courses.', '没有匹配的课程。')
  } catch (error) {
    if (seq === operation) message.value = errorText(error)
  } finally {
    if (seq === operation) busy.value = false
  }
}

async function loadCourse(id: string) {
  const seq = ++operation
  scope.value = null
  message.value = ''
  conflict.value = false
  reloadOffered.value = false
  reason.value = ''
  rows.value = []
  busy.value = Boolean(id)
  if (!id) return
  try {
    const result = await getElearningCourseScope(id)
    if (seq !== operation) return
    scope.value = result
    rows.value = result.rules.map((rule) => ({ key: ++nextKey, rule: { ...rule } }))
  } catch (error) {
    if (seq === operation) message.value = errorText(error)
  } finally {
    if (seq === operation) busy.value = false
  }
}

async function save() {
  const current = scope.value
  if (!current || !canSave.value) return
  const seq = ++operation
  const savedRules = rules.value.map((rule) => ({ ...rule }))
  busy.value = true
  message.value = ''
  try {
    const result = await setElearningCourseScope(current.courseId, {
      expectedRevision: current.revision, reason: reason.value.trim(), rules: savedRules,
    })
    if (seq !== operation) return
    scope.value = { courseId: current.courseId, revision: result.revision, rules: savedRules }
    reason.value = ''
    reloadOffered.value = false
    message.value = savedRules.length
      ? tr('Saved. People in this audience can now enroll.', '范围已保存，范围内的人员现在可以自主报名。')
      : tr('Saved. Self-enrollment is closed.', '范围已保存，自主报名已关闭。')
  } catch (error) {
    if (seq !== operation) return
    conflict.value = error instanceof ElearningApiError && error.code === 'scope_conflict' && error.status === 409
    reloadOffered.value = !(error instanceof ElearningApiError && error.code === 'scope_busy' && error.status === 409)
    message.value = conflict.value
      ? tr('The audience has changed. Reload the saved audience before editing again.', '范围已被其他人更改，请重新载入后再编辑。')
      : errorText(error)
  } finally {
    if (seq === operation) busy.value = false
  }
}

watch(busy, (value) => emit('busy', value), { flush: 'sync' })
watch(() => props.publishedCourse, (course) => {
  if (!course) return
  if (!courses.value.some((c) => c.courseId === course.courseId)) courses.value.unshift(course)
  selectedId.value = course.courseId
  void loadCourse(course.courseId)
}, { immediate: true })
</script>

<style scoped>
.scope-editor, .scope-fields, .scope-rule, .scope-editor label { display: grid; gap: .5rem; }
.scope-editor { border: 1px solid #dfe7f4; border-radius: 10px; padding: 14px; }
.scope-editor h2, .scope-editor p { margin: 0; }
.scope-row, .scope-editor label.scope-row { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.scope-rule { margin-block: .75rem; }
.scope-editor button { justify-self: start; }
</style>
