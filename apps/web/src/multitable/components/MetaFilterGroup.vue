<!--
  Recursive nested filter-group editor (PR-2b-2). Renders one group: its conjunction (and/or) over an
  ORDERED list of children, where each child is a leaf condition (MetaFilterConditionRow) or a nested
  MetaFilterGroup. Mirrors the backend recursive AND/OR tree. "Add group" is capped at the backend
  MAX_FILTER_DEPTH so the UI never authors a filter the server would 400. Edits rebuild the group node and
  emit `update:modelValue` (the whole subtree) so the parent stays the single source of truth — no in-place
  mutation of the prop.
-->
<template>
  <div class="meta-filter-group" :data-filter-group-depth="depth">
    <div class="meta-filter-group__bar">
      <span class="meta-filter-group__where">{{ l('toolbar.where') }}</span>
      <select
        class="meta-filter-group__conj"
        :value="modelValue.conjunction"
        :aria-label="l('toolbar.where')"
        data-filter-group-conjunction="true"
        @change="onConjunction(($event.target as HTMLSelectElement).value as FilterConjunction)"
      >
        <option value="and">{{ l('toolbar.all') }}</option>
        <option value="or">{{ l('toolbar.any') }}</option>
      </select>
      <span class="meta-filter-group__match">{{ l('toolbar.conditionsMatch') }}</span>
      <button
        v-if="removable"
        type="button"
        class="meta-filter-group__remove"
        :title="l('toolbar.removeGroup')"
        :aria-label="l('toolbar.removeGroup')"
        data-filter-group-remove="true"
        @click="emit('remove')"
      >&times;</button>
    </div>
    <div class="meta-filter-group__children">
      <template v-for="(child, i) in modelValue.conditions" :key="filterNodeKey(child)">
        <MetaFilterGroup
          v-if="isFilterGroup(child)"
          :model-value="child"
          :depth="depth + 1"
          :fields="fields"
          :get-draft="getDraft"
          removable
          @update:model-value="(g: FilterGroup) => onChildUpdate(i, g)"
          @invalid="onChildInvalid(child, $event)"
          @draft="onChildDraft"
          @remove="onChildRemove(i)"
        />
        <MetaFilterConditionRow
          v-else
          :rule="child"
          :fields="fields"
          :draft="getDraft?.(child)"
          @update="(r: FilterRule) => onChildUpdate(i, r)"
          @invalid="onChildInvalid(child, $event)"
          @draft="onChildDraft"
          @remove="onChildRemove(i)"
        />
      </template>
    </div>
    <div class="meta-filter-group__actions">
      <MtLink data-filter-group-add-condition="true" @click="onAddCondition">{{ l('toolbar.addCondition') }}</MtLink>
      <MtLink
        v-if="canAddGroup"
        data-filter-group-add-group="true"
        @click="onAddGroup"
      >{{ l('toolbar.addGroup') }}</MtLink>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, shallowRef, toRaw, watch } from 'vue'
import type { MetaField } from '../types'
import type { FilterRule, FilterGroup, FilterNode, FilterConjunction } from '../composables/useMultitableGrid'
import { isFilterGroup, MAX_FILTER_DEPTH } from '../composables/useMultitableGrid'
import { useLocale } from '../../composables/useLocale'
import { metaCoreLabel, type MetaCoreLabelKey } from '../utils/meta-core-labels'
import { seedFilterCondition } from '../utils/filter-condition-seed'
import MetaFilterConditionRow from './MetaFilterConditionRow.vue'
import { MtLink } from '../ui'

defineOptions({ name: 'MetaFilterGroup' })

type FilterDraftSnapshot = {
  kind: 'date' | 'range' | 'dateTime'
  value: string
  endValue?: string
  invalid: true
}

const props = withDefaults(defineProps<{
  modelValue: FilterGroup
  fields: MetaField[]
  depth?: number
  removable?: boolean
  getDraft?: (rule: FilterRule) => FilterDraftSnapshot | undefined
}>(), {
  depth: 0,
  removable: false,
  getDraft: undefined,
})
const emit = defineEmits<{
  (e: 'update:modelValue', value: FilterGroup): void
  (e: 'remove'): void
  (e: 'invalid', value: boolean): void
  (e: 'draft', rule: FilterRule, draft: FilterDraftSnapshot | undefined): void
}>()

const { isZh } = useLocale()
const l = (key: MetaCoreLabelKey) => metaCoreLabel(key, isZh.value)

// A child group created here lands at depth+1; only offer it while that stays within the backend cap
// (a group nested at MAX_FILTER_DEPTH or deeper is dropped/rejected server-side).
const canAddGroup = computed(() => props.depth + 1 < MAX_FILTER_DEPTH)
const filterNodeKeys = new WeakMap<FilterNode, number>()
let nextFilterNodeKey = 0
function filterNodeKey(node: FilterNode): number {
  const raw = toRaw(node)
  let key = filterNodeKeys.get(raw)
  if (key === undefined) {
    key = ++nextFilterNodeKey
    filterNodeKeys.set(raw, key)
  }
  return key
}

const invalidNodes = shallowRef(new Map<FilterNode, boolean>())
const hasInvalidNode = computed(() => props.modelValue.conditions.some((node) => invalidNodes.value.get(toRaw(node)) === true))
// Reopening the popover re-creates this group before its children's drafts are restored.
watch(hasInvalidNode, (value) => emit('invalid', value), { flush: 'sync' })

function onChildInvalid(node: FilterNode, value: boolean): void {
  const next = new Map(invalidNodes.value)
  if (value) next.set(toRaw(node), true)
  else {
    next.delete(toRaw(node))
    if (!isFilterGroup(node)) emit('draft', node, undefined)
  }
  invalidNodes.value = next
}
function onChildDraft(rule: FilterRule, draft: FilterDraftSnapshot | undefined): void {
  emit('draft', rule, draft)
}

function emitWith(conditions: FilterNode[], conjunction = props.modelValue.conjunction) {
  emit('update:modelValue', { conjunction, conditions })
}
function onConjunction(conjunction: FilterConjunction) {
  emitWith([...props.modelValue.conditions], conjunction)
}
function onChildUpdate(index: number, node: FilterNode) {
  const previous = props.modelValue.conditions[index]
  filterNodeKeys.set(toRaw(node), filterNodeKey(previous))
  const wasInvalid = invalidNodes.value.get(toRaw(previous)) === true
  const nextInvalid = new Map(invalidNodes.value)
  nextInvalid.delete(toRaw(previous))
  if (wasInvalid) nextInvalid.set(toRaw(node), true)
  invalidNodes.value = nextInvalid
  const next = props.modelValue.conditions.slice()
  next[index] = node
  emitWith(next)
}
function onChildRemove(index: number) {
  const previous = props.modelValue.conditions[index]
  const nextInvalid = new Map(invalidNodes.value)
  nextInvalid.delete(toRaw(previous))
  invalidNodes.value = nextInvalid
  const next = props.modelValue.conditions.slice()
  next.splice(index, 1)
  emitWith(next)
}
function onAddCondition() {
  emitWith([...props.modelValue.conditions, seedFilterCondition(props.fields[0])])
}
function onAddGroup() {
  const child: FilterGroup = { conjunction: 'and', conditions: [seedFilterCondition(props.fields[0])] }
  emitWith([...props.modelValue.conditions, child])
}
</script>

<style scoped>
.meta-filter-group { border: 1px solid #e5e7eb; border-radius: 4px; padding: 6px 8px; margin-bottom: 6px; background: #fafafa; }
.meta-filter-group__bar { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #666; margin-bottom: 6px; }
.meta-filter-group__conj { padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-filter-group__remove { margin-left: auto; border: none; background: none; color: #999; cursor: pointer; font-size: 16px; }
.meta-filter-group__remove:hover { color: #f56c6c; }
.meta-filter-group__children { padding-left: 8px; border-left: 2px solid #eee; }
.meta-filter-group__actions { display: flex; gap: 12px; margin-top: 4px; }
/* .meta-filter-group__add: both sharers (add-condition / add-group) are now <MtLink> (UI-P2-1c T3);
   the bespoke #409eff text is normalized to --ms-color-primary. Bespoke CSS removed (no
   double-styling) — both usages of the class were migrated together. */
</style>
