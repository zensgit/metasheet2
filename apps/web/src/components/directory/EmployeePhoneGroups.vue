<template>
  <section class="groups">
    <p>个人例外优先。同一人命中多个范围或多条规则时，按最严格的方式显示。未命中规则才沿用企业默认。</p>
    <p>部门和直属主管按本地目录的主部门判断。修改用户资料或花名册里的部门不会改变手机号权限。</p>
    <p v-if="catalog.unresolved" class="warning">有 {{ catalog.unresolved }} 处关系失效或无法确认。相关号码将隐藏，请核对本地目录。</p>
    <p v-if="!catalog.departments.length" class="warning">未找到可用的本地部门。请先核对组织目录和主部门。</p>
    <div class="toolbar">
      <b tabindex="-1">分组规则 {{ groups.length }} / 20</b>
      <button v-if="groups.length" @click="groups = []; focusAfterRemoval($event)">清空规则</button>
    </div>
    <p v-if="!groups.length">无分组规则时，没有个人例外的名片将恢复企业默认。保存前请核对可见范围。</p>
    <article v-for="(group, index) in groups" :key="index">
      <div class="toolbar">
        <strong>规则 {{ index + 1 }}</strong>
        <button @click="groups.splice(index, 1); focusAfterRemoval($event, index)">删除规则</button>
      </div>
      <section v-for="(scope, i) in [group.owner, ...group.viewers]" :key="i" class="scope">
        <div class="toolbar">
          <b>{{ i ? '查看范围 ' + i : '名片范围' }}</b>
          <button
            v-if="i && group.viewers.length > 1"
            @click="group.viewers.splice(i - 1, 1); focusAfterRemoval($event, index, i)">移除此范围</button>
        </div>
        <div class="options">
          <select :aria-label="i ? '查看范围' : '名片范围'" :value="scope.kind" @change="changeKind(group, i, $event)">
            <option value="all">全组织</option>
            <option value="department">指定部门</option>
            <option value="role">指定角色</option>
            <option v-if="i" value="sameDepartment">同一主部门</option>
            <option v-if="i" value="manager">直属主管</option>
          </select>
          <select
            v-if="scope.kind === 'department'" v-model="scope.id" :aria-label="i ? '查看部门' : '名片部门'"
            :aria-describedby="identity(scope) ? `phone-scope-${index}-${i}` : undefined">
            <option disabled value="">请选择部门</option>
            <option v-for="dept in catalog.departments" :key="dept.id" :value="dept.id">{{ labels.get(dept) }}</option>
          </select>
          <select
            v-if="scope.kind === 'role'" :aria-label="i ? '查看角色' : '名片角色'"
            :aria-describedby="identity(scope) ? `phone-scope-${index}-${i}` : undefined"
            :value="scope.id" @change="changeRole(scope, $event)">
            <option disabled value="">请选择角色</option>
            <option v-for="role in catalog.roles" :key="role.id" :value="role.id">{{ labels.get(role) }}</option>
          </select>
          <select v-if="i" v-model="scope.level" aria-label="显示方式">
            <option v-for="(name, level) in levels" :key="level" :value="level">{{ name }}</option>
          </select>
        </div>
        <p v-if="identity(scope)" :id="`phone-scope-${index}-${i}`" class="scope-identity">{{ identity(scope) }}</p>
        <template v-if="scope.kind === 'role' && scope.members && scope.id">
          <p>请逐人勾选本组织内的角色成员。已选 {{ scope.members.length }} / 100</p>
          <button v-if="staleMembers(scope)" @click="clearMembers(scope)">重新勾选</button>
          <div v-if="members(scope).length" class="checks">
            <label v-for="member in members(scope)" :key="member.id">
              <input
                v-model="scope.members" type="checkbox" :value="member.id"
                :disabled="scope.members.length >= 100 && !scope.members.includes(member.id)"
                @change="pending.get(scope)?.delete(member.id)">
              {{ labels.get(member) }}{{ pending.get(scope)?.has(member.id) ? '（待复核）' : '' }}
            </label>
          </div>
        </template>
        <p v-if="issue(scope)" class="warning">{{ issue(scope) }}</p>
      </section>
      <div class="options actions">
        <button :disabled="group.viewers.length >= 10" @click="group.viewers.push(newViewer())">添加查看范围</button>
        <label>其他人
          <select v-model="group.other" aria-label="其他人">
            <option v-for="(name, level) in levels" :key="level" :value="level">{{ name }}</option>
          </select>
        </label>
      </div>
    </article>
    <button class="add" :disabled="groups.length >= 20" @click="groups.push({ owner: { kind: 'department', id: '' }, viewers: [newViewer()], other: 'hidden' })">添加规则</button>
  </section>
</template>

<script lang="ts">
type Item = { id: string; name: string | null }
type Level = 'hidden' | 'masked' | 'full'
type Scope = {
  kind: 'all' | 'department' | 'role' | 'sameDepartment' | 'manager'
  id?: string
  members?: string[]
  level?: Level
}
type Group = { owner: Scope; viewers: Scope[]; other: Level }
export type GroupSettings = {
  version: number
  groups: Group[]
  unresolved: number
  departments: Item[]
  roles: (Item & { members: (Item & { needsReview?: true })[] })[]
}
</script>

<script setup lang="ts">
import { computed, nextTick, reactive } from 'vue'

const props = defineProps<{ catalog: GroupSettings; levels: Record<Level, string> }>()
const groups = defineModel<Group[]>({ required: true })
const newViewer = (): Scope => ({ kind: 'sameDepartment', level: 'hidden' })

// Rows are keyed by position. A focused remove button may now belong to a different rule.
function focusAfterRemoval(event: MouseEvent, index = 0, scope = 0) {
  const button = event.currentTarget
  if (!(button instanceof HTMLButtonElement) || document.activeElement !== button) return
  const editor = button.closest('.groups')
  void nextTick(() => {
    if (!editor?.isConnected || (document.activeElement !== button && document.activeElement !== document.body)) return
    const rows = editor.querySelectorAll('article')
    if (!rows.length) {
      editor.querySelector<HTMLElement>('.toolbar b')?.focus()
      return
    }
    const scopes = rows[Math.min(index, rows.length - 1)].querySelectorAll('.scope')
    scopes[Math.min(scope, scopes.length - 1)]?.querySelector('select')?.focus()
  })
}

const labels = computed(() => {
  const result = new Map<Item, string>()
  const { departments, roles } = props.catalog
  for (const options of [departments, roles, ...roles.map(role => role.members)]) {
    const counts = new Map<string | null, number>()
    for (const item of options) counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
    for (const item of options) {
      result.set(item, item.name && counts.get(item.name) === 1 ? item.name : (item.name || '未填写名称') + '（' + item.id + '）')
    }
  }
  return result
})

function identity(scope: Scope) {
  if (!scope.id || (scope.kind !== 'department' && scope.kind !== 'role')) return ''
  const options = scope.kind === 'department' ? props.catalog.departments : props.catalog.roles
  const item = options.find(option => option.id === scope.id)
  if (!item) return ''
  const label = labels.value.get(item)
  return label === item.name ? '' : label
}

function changeKind(group: Group, i: number, event: Event) {
  const kind = (event.target as HTMLSelectElement).value as Scope['kind']
  const next: Scope = { kind }
  if (kind === 'department' || kind === 'role') next.id = ''
  if (kind === 'role') next.members = []
  if (i) group.viewers[i - 1] = { ...next, level: 'hidden' }
  else group.owner = next
}

function changeRole(scope: Scope, event: Event) {
  scope.id = (event.target as HTMLSelectElement).value
  clearMembers(scope)
}

function clearMembers(scope: Scope) {
  pending.delete(scope)
  scope.members = []
}

function members(scope: Scope) {
  return props.catalog.roles.find(role => role.id === scope.id)?.members ?? []
}

// An explicit recheck in one scope must never renew another saved selection.
const pending = reactive(new WeakMap<Scope, Set<string>>())
for (const group of groups.value) {
  for (const scope of [group.owner, ...group.viewers]) {
    if (scope.kind !== 'role') continue
    const expired = members(scope).filter(m => m.needsReview && scope.members?.includes(m.id))
    if (expired.length) pending.set(scope, new Set(expired.map(m => m.id)))
  }
}

function staleMembers(scope: Scope) {
  const available = members(scope)
  return scope.members?.some(id => pending.get(scope)?.has(id) || !available.some(m => m.id === id))
}

function issue(scope: Scope) {
  if (scope.kind === 'department' && !props.catalog.departments.some(d => d.id === scope.id)) {
    return scope.id ? '部门已失效，请重新选择。' : '请选择名片或查看者所属的部门。'
  }
  if (scope.kind !== 'role') return ''
  if (!scope.id) return '请选择角色。'
  if (!members(scope).length) return '角色已失效或没有可用成员，请重新选择。'
  if (staleMembers(scope)) return '成员已失效，请重新勾选或删除此规则。'
  return scope.members?.length ? '' : '请至少勾选一名成员。'
}

const invalid = computed(() => groups.value.some(group => issue(group.owner) || group.viewers.some(issue)))
defineExpose({ invalid })
</script>

<style scoped>
.groups { padding-top: 12px; }
p { color: #53677f; margin: 6px 0; line-height: 1.6; }
.warning { color: #944a10; }
article { margin-top: 12px; padding: 12px; border-radius: 12px; border: 1px solid #cfddeb; }
strong { color: #205298; }
.toolbar, .options, label { display: flex; align-items: center; gap: 8px; }
.toolbar { justify-content: space-between; min-height: 36px; }
.options { flex-wrap: wrap; }
.options > select { flex: 1 1 7rem; overflow: clip; }
.scope { padding-block: 8px 12px; border-top: 1px solid #e2eaf3; }
.scope-identity { overflow-wrap: anywhere; color: #205298; }
.actions { justify-content: space-between; }
.checks { max-height: 10rem; overflow: auto; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); }
.checks label { min-height: 36px; overflow-wrap: anywhere; cursor: pointer; }
select, button { font: inherit; border: 1px solid #c9d4e2; background: white; color: inherit; min-width: 0; padding: 8px; border-radius: 8px; min-height: 40px; }
button { cursor: pointer; color: #205298; }
button:disabled { opacity: .55; cursor: default; }
.toolbar button { min-height: 36px; padding: 6px; border: 0; }
.add { width: 100%; margin-top: 12px; }
@media (max-width: 460px) {
  .options > *, .actions label { flex: 1 0 100%; justify-content: space-between; }
  .options > select { flex-basis: 100%; }
}
</style>
