<template>
  <section class="grade-members" :aria-label="text('Collaborators', '协作成员')">
    <p>{{ text(
      'Members can see current and future submissions and added columns for this course version. Newly granted departments require a new invitation. No public links or onward sharing.',
      '受邀成员可查看此版本中你有权查看的成绩，包括后续交卷和新增列。新增部门需重新邀请。仅限本组织，不可公开分享或转邀。',
    ) }}</p>
    <p>{{ text('Editors can change added text and number cells only.', '编辑者只能修改新增的文本、数字单元格。') }}</p>
    <p v-if="revokeOnly">{{ text('Results unavailable. You can only revoke access.', '成绩暂时无法加载，当前仅可撤销权限。') }}</p>
    <div v-else class="row">
      <ElearningAssigneePicker
        v-model.trim="userId" class="picker" :is-zh="isZh" :disabled="busy"
        :label="text('Organization member', '组织成员')" test-id-prefix="gradebook-member" paste-test-id="gradebook-member-id"
      />
      <select v-model="role" data-testid="gradebook-member-role" :disabled="busy" :aria-label="text('Access', '协作权限')">
        <option value="viewer">{{ text('Viewer', '查看者') }}</option>
        <option value="editor">{{ text('Editor', '编辑者') }}</option>
      </select>
      <button
        type="button" class="primary" data-testid="gradebook-invite" :disabled="busy || !userId || alreadyInvited"
        @click="emit('change', userId, role)"
      >{{ text('Invite', '邀请') }}</button>
    </div>
    <p v-if="!revokeOnly && alreadyInvited" role="status">{{ text('Already invited. Change access below.', '该成员已受邀，可在下方更改权限。') }}</p>
    <p v-if="!members.length">{{ text('Only you can open this table.', '当前仅你可见。') }}</p>
    <ul v-else>
      <li v-for="member in members" :key="member.userId" class="row">
        <span>
          <strong>{{ member.name }}</strong>
          <span v-if="member.department"> · {{ member.department }}</span>
          <span v-if="needsVerification(member)" class="identity-hint">
            {{ member.department
              ? text('Same name and department. Verify identity first.', '同部门有同名成员，请先核实身份。')
              : text('Duplicate name, department unavailable. Verify identity first.', '同名成员暂无部门信息，请先核实身份。') }}
          </span>
          · {{ member.role === 'viewer' ? text('Viewer', '查看者') : text('Editor', '编辑者') }}
        </span>
        <button
          v-if="!revokeOnly" type="button" data-testid="gradebook-change-role" :disabled="busy"
          @click="emit('change', member.userId, member.role === 'viewer' ? 'editor' : 'viewer')"
        >{{ member.role === 'viewer' ? text('Make editor', '改为编辑者') : text('Make viewer', '改为查看者') }}</button>
        <button
          type="button" class="revoke" data-testid="gradebook-revoke" :disabled="busy"
          @click="emit('change', member.userId, 'revoke')"
        >{{ text('Revoke', '撤销权限') }}</button>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../composables/useLocale'
import type { GradeTableMember, GradeTableRole } from '../services/elearningGradebook'
import ElearningAssigneePicker from './ElearningAssigneePicker.vue'

const props = defineProps<{ members: GradeTableMember[]; busy: boolean; revokeOnly: boolean }>()
const emit = defineEmits<{ change: [userId: string, role: GradeTableRole | 'revoke'] }>()
const { isZh } = useLocale()
const text = (en: string, zh: string) => isZh.value ? zh : en
const userId = ref('')
const role = ref<GradeTableRole>('viewer')
const membersByName = computed(() => {
  const groups = new Map<string, GradeTableMember[]>()
  for (const member of props.members) {
    const group = groups.get(member.name)
    if (group) group.push(member)
    else groups.set(member.name, [member])
  }
  return groups
})
function needsVerification(member: GradeTableMember) {
  return membersByName.value.get(member.name)?.some(other =>
    other.userId !== member.userId && (!member.department || member.department === other.department))
}
const alreadyInvited = computed(() => props.members.some(member => member.userId === userId.value))
watch(() => props.members, () => {
  userId.value = ''
  role.value = 'viewer'
})
</script>

<style scoped>
.grade-members { min-width: 0; padding: 14px; border-radius: 10px; background: #f5f8ff; border: 1px solid #d5e2f8; }
p, ul { margin: 0; padding: 0; }
p { color: #475569; font-size: 0.9rem; line-height: 1.5; }
.row { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin: 12px 0; }
.picker, li span { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
li.row { padding-top: 10px; margin-bottom: 0; align-items: center; border-top: 1px solid #d5e2f8; }
button, select { border: 1px solid #cbd5e1; background: white; color: #1d4ed8; border-radius: 8px; padding: 8px 10px; font: inherit; }
button { cursor: pointer; }
button:disabled, select:disabled { opacity: .6; cursor: not-allowed; }
.primary { color: white; background: #2563eb; border-color: #2563eb; }
.identity-hint { color: #874600; }
.revoke { color: #9b1c1c; }
@media (max-width: 640px) { .picker, li span { flex-basis: 100%; } }
</style>
