<template>
  <div class="meta-hierarchy" role="tree" :aria-label="viewRenderLabel('hierarchy.viewAria', isZh)">
    <div class="meta-hierarchy__toolbar">
      <label class="meta-hierarchy__control">
        <span>{{ managerLabel('view.parentField', isZh) }}</span>
        <select :disabled="settingsLocked" :title="settingsLockedTitle" :value="hierarchyDraft.parentFieldId ?? ''" @change="onPickParentField">
          <option value="">{{ viewRenderLabel('hierarchy.autoLinkField', isZh) }}</option>
          <option v-if="legacyParentFieldOption" :value="legacyParentFieldOption.id" disabled>{{ legacyParentFieldOption.name }}</option>
          <option v-for="field in linkFields" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
      <label class="meta-hierarchy__control">
        <span>{{ managerLabel('view.titleField', isZh) }}</span>
        <select :disabled="settingsLocked" :title="settingsLockedTitle" :value="hierarchyDraft.titleFieldId ?? ''" @change="onPickTitleField">
          <option value="">{{ viewRenderLabel('common.auto', isZh) }}</option>
          <option v-for="field in fields" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
      <label class="meta-hierarchy__control">
        <span>{{ managerLabel('view.defaultExpandDepth', isZh) }}</span>
        <input
          :value="hierarchyDraft.defaultExpandDepth"
          type="number"
          min="0"
          max="8"
          :disabled="settingsLocked" :title="settingsLockedTitle"
          @change="onPickExpandDepth"
        />
      </label>
      <label class="meta-hierarchy__control">
        <span>{{ managerLabel('view.orphanRecords', isZh) }}</span>
        <select :disabled="settingsLocked" :title="settingsLockedTitle" :value="hierarchyDraft.orphanMode" @change="onPickOrphanMode">
          <option value="root">{{ viewRenderLabel('hierarchy.showAtRoot', isZh) }}</option>
          <option value="hidden">{{ viewRenderLabel('hierarchy.hide', isZh) }}</option>
        </select>
      </label>
      <MtButton v-if="canCreate" variant="primary" class="meta-hierarchy__create" @click="emit('create-record', {})">{{ viewRenderLabel('hierarchy.addRoot', isZh) }}</MtButton>
    </div>

    <div v-if="!parentField" class="meta-hierarchy__placeholder">
      <strong>{{ viewRenderLabel('hierarchy.noParentConfigured', isZh) }}</strong>
      <span>{{ settingsLocked ? viewSettingsLockedHint : viewRenderLabel('hierarchy.parentHelp', isZh) }}</span>
    </div>

    <div v-else class="meta-hierarchy__body">
      <div v-if="treeDiagnostics.length" class="meta-hierarchy__notice" role="status">
        {{ treeDiagnostics.join(' ') }}
      </div>
      <div
        v-if="canEdit && draggingRecordId && rootDropVisible"
        class="meta-hierarchy__root-drop"
        role="button"
        tabindex="0"
        @dragover.prevent
        @drop.prevent="onDropToRoot"
      >
        {{ viewRenderLabel('hierarchy.dropToRoot', isZh) }}
      </div>
      <ul v-if="visibleRoots.length" class="meta-hierarchy__list meta-hierarchy__list--root">
        <HierarchyNode
          v-for="node in visibleRoots"
          :key="node.record.id"
          :node="node"
          :expanded-ids="expandedIds"
          :title-for-row="titleForRow"
          :can-create="canCreate"
          :can-edit="canEdit"
          :can-comment="canComment"
          :comment-label="commentsChipLabel"
          :is-zh="isZh"
          :dragging-record-id="draggingRecordId"
          :comment-presence="commentPresence"
          @toggle="toggleNode"
          @select-record="emitSelectRecord"
          @open-comments="emitOpenComments"
          @create-child="createChild"
          @drag-start-record="onDragStartRecord"
          @drag-end-record="onDragEndRecord"
          @drop-record="onDropRecord"
        />
      </ul>
      <div v-else class="meta-hierarchy__empty">{{ viewRenderLabel('hierarchy.empty', isZh) }}</div>
    </div>

    <div v-if="loading" class="meta-hierarchy__loading">{{ viewRenderLabel('common.loading', isZh) }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineComponent, h, onBeforeUnmount, reactive, ref, watch, type PropType, type VNode } from 'vue'
import type { MetaField, MetaHierarchyViewConfig, MetaRecord, MultitableCommentPresenceSummary, PersonSummary } from '../types'
import { formatFieldDisplay } from '../utils/field-display'
import { isSingleValueLinkField, resolveHierarchyViewConfig } from '../utils/view-config'
import { useLocale } from '../../composables/useLocale'
import { useViewConfigDraftGuard } from '../composables/useViewConfigDraftGuard'
import MetaCommentActionChip from './MetaCommentActionChip.vue'
import {
  handleCommentAffordanceKeydown,
  resolveCommentAffordanceStateClass,
  resolveRecordCommentAffordance,
} from '../utils/comment-affordance'
import { commentLabel } from '../utils/meta-comment-labels'
import { managerLabel } from '../utils/meta-manager-labels'
import { MtButton } from '../ui'
import {
  openRecordCommentsAria,
  viewRenderLabel,
} from '../utils/meta-view-render-labels'

type HierarchyNodeModel = {
  record: MetaRecord
  children: HierarchyNodeModel[]
  depth: number
}

type TreeResult = {
  roots: HierarchyNodeModel[]
  diagnostics: string[]
}

const props = defineProps<{
  rows: MetaRecord[]
  fields: MetaField[]
  loading: boolean
  canCreate?: boolean
  canEdit?: boolean
  canComment?: boolean
  viewConfig?: Record<string, unknown> | null
  personSummaries?: Record<string, Record<string, PersonSummary[]>>
  commentPresence?: Record<string, MultitableCommentPresenceSummary | undefined>
  // The active view's id, the count of its settings writes that were refused or failed, and (non-empty) the reason this
  // member may not change its shared settings — see useViewConfigDraftGuard.
  viewId?: string | null
  viewConfigRefusals?: number
  viewSettingsLockedHint?: string | null
}>()

const emit = defineEmits<{
  (e: 'select-record', recordId: string): void
  (e: 'open-comments', recordId: string): void
  (e: 'create-record', data: Record<string, unknown>): void
  (e: 'update-view-config', input: { configPatch: Record<string, unknown> }): void
  (e: 'reparent-record', payload: { recordId: string; version: number; parentFieldId: string; parentRecordId: string | null }): void
}>()

const hierarchyDraft = reactive<Required<MetaHierarchyViewConfig>>({
  parentFieldId: null,
  titleFieldId: null,
  defaultExpandDepth: 2,
  orphanMode: 'root',
})
const pendingConfigKey = ref<string | null>(null)
const expandedIds = ref<Set<string>>(new Set())
const draggingRecordId = ref<string | null>(null)
const rootDropVisible = ref(false)
let rootDropFrame: number | null = null
const dragWarning = ref<string | null>(null)
const { isZh } = useLocale()
const commentsChipLabel = computed(() => commentLabel('comment.title', isZh.value))

const hierarchyConfig = computed<Required<MetaHierarchyViewConfig>>(() =>
  resolveHierarchyViewConfig(props.fields, props.viewConfig),
)

watch(
  hierarchyConfig,
  (config) => {
    const normalized = normalizeHierarchyConfig(config)
    const configKey = JSON.stringify(normalized)
    if (pendingConfigKey.value && pendingConfigKey.value !== configKey) return
    Object.assign(hierarchyDraft, normalized)
    if (pendingConfigKey.value === configKey) pendingConfigKey.value = null
  },
  { immediate: true },
)
const { settingsLocked, settingsLockedTitle } = useViewConfigDraftGuard(props, () => {
  pendingConfigKey.value = null
  onDragEndRecord()
  Object.assign(hierarchyDraft, normalizeHierarchyConfig(hierarchyConfig.value))
})

// S4 — only single-value links may be picked as parent: reparent writes `[parentRecordId]`
// over this field, so a multi-value link would be silently overwritten on every drag.
// Existing configs pointing at a multi-value link keep rendering (parentField below stays
// type-only) but cannot be re-selected, and the backend rejects saving them.
const linkFields = computed(() => props.fields.filter((field) => isSingleValueLinkField(field)))
const parentField = computed(() =>
  hierarchyDraft.parentFieldId
    ? props.fields.find((field) => field.id === hierarchyDraft.parentFieldId && field.type === 'link') ?? null
    : null,
)
// A legacy config may point at a link field that is no longer offered (multi-value): render it
// as a disabled option so the select reflects the field the tree still uses instead of blank.
const legacyParentFieldOption = computed(() =>
  parentField.value && !linkFields.value.some((field) => field.id === parentField.value?.id)
    ? parentField.value
    : null,
)
const titleField = computed(() =>
  hierarchyDraft.titleFieldId
    ? props.fields.find((field) => field.id === hierarchyDraft.titleFieldId) ?? null
    : props.fields.find((field) => field.type === 'string') ?? props.fields[0] ?? null,
)
const treeResult = computed<TreeResult>(() =>
  buildHierarchyTree(props.rows, hierarchyDraft.parentFieldId, hierarchyDraft.orphanMode),
)
const visibleRoots = computed(() => treeResult.value.roots)
const treeDiagnostics = computed(() => [
  ...(dragWarning.value ? [dragWarning.value] : []),
  ...treeResult.value.diagnostics,
])

watch(
  [() => props.rows, () => hierarchyDraft.defaultExpandDepth, () => hierarchyDraft.parentFieldId],
  () => {
    expandedIds.value = defaultExpandedIds(treeResult.value.roots, hierarchyDraft.defaultExpandDepth)
  },
  { immediate: true },
)

function normalizeHierarchyConfig(config?: Partial<Required<MetaHierarchyViewConfig>>): Required<MetaHierarchyViewConfig> {
  return {
    parentFieldId: config?.parentFieldId ?? null,
    titleFieldId: config?.titleFieldId ?? null,
    defaultExpandDepth: config?.defaultExpandDepth ?? 2,
    orphanMode: config?.orphanMode === 'hidden' ? 'hidden' : 'root',
  }
}

function emitConfigUpdate(next: Partial<Required<MetaHierarchyViewConfig>>) {
  if (settingsLocked.value) return
  const normalized = normalizeHierarchyConfig({
    parentFieldId: hierarchyDraft.parentFieldId,
    titleFieldId: hierarchyDraft.titleFieldId,
    defaultExpandDepth: hierarchyDraft.defaultExpandDepth,
    orphanMode: hierarchyDraft.orphanMode,
    ...next,
  })
  Object.assign(hierarchyDraft, normalized)
  pendingConfigKey.value = JSON.stringify(normalized)
  emit('update-view-config', { configPatch: normalized })
}

function onPickParentField(event: Event) {
  emitConfigUpdate({ parentFieldId: (event.target as HTMLSelectElement).value || null })
}

function onPickTitleField(event: Event) {
  emitConfigUpdate({ titleFieldId: (event.target as HTMLSelectElement).value || null })
}

function onPickExpandDepth(event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  emitConfigUpdate({ defaultExpandDepth: Math.max(0, Math.min(8, Number.isFinite(value) ? Math.round(value) : 2)) })
}

function onPickOrphanMode(event: Event) {
  emitConfigUpdate({ orphanMode: (event.target as HTMLSelectElement).value === 'hidden' ? 'hidden' : 'root' })
}

function titleForRow(row: MetaRecord): string {
  if (!titleField.value) return row.id
  const display = formatFieldDisplay({
    field: titleField.value,
    value: row.data[titleField.value.id],
    personSummaries: titleField.value.type === 'createdBy' || titleField.value.type === 'modifiedBy'
      ? props.personSummaries?.[row.id]?.[titleField.value.id]
      : undefined,
    isZh: isZh.value,
  })
  return display === '-' || display === '—' ? row.id : display
}

function toggleNode(recordId: string) {
  const next = new Set(expandedIds.value)
  if (next.has(recordId)) next.delete(recordId)
  else next.add(recordId)
  expandedIds.value = next
}

function createChild(recordId: string) {
  const fieldId = hierarchyDraft.parentFieldId
  emit('create-record', fieldId ? { [fieldId]: [recordId] } : {})
}

function currentParentId(recordId: string): string | null {
  const row = props.rows.find((item) => item.id === recordId)
  return row && hierarchyDraft.parentFieldId ? firstParentId(row.data[hierarchyDraft.parentFieldId]) : null
}

function descendantIdsOf(recordId: string): Set<string> {
  const childIdsByParent = new Map<string, string[]>()
  if (!hierarchyDraft.parentFieldId) return new Set()
  for (const row of props.rows) {
    const parentId = firstParentId(row.data[hierarchyDraft.parentFieldId])
    if (!parentId) continue
    if (!childIdsByParent.has(parentId)) childIdsByParent.set(parentId, [])
    childIdsByParent.get(parentId)?.push(row.id)
  }
  const descendants = new Set<string>()
  const stack = [...(childIdsByParent.get(recordId) ?? [])]
  while (stack.length) {
    const childId = stack.pop()!
    if (descendants.has(childId)) continue
    descendants.add(childId)
    stack.push(...(childIdsByParent.get(childId) ?? []))
  }
  return descendants
}

function cancelRootDrop(): void {
  if (rootDropFrame !== null) {
    window.cancelAnimationFrame(rootDropFrame)
    rootDropFrame = null
  }
  rootDropVisible.value = false
}

function scheduleRootDrop(): void {
  cancelRootDrop()
  rootDropFrame = window.requestAnimationFrame(() => {
    rootDropFrame = null
    rootDropVisible.value = props.canEdit === true && draggingRecordId.value !== null
  })
}

onBeforeUnmount(cancelRootDrop)

function onDragStartRecord(recordId: string): void {
  if (!props.canEdit) return
  draggingRecordId.value = recordId
  dragWarning.value = null
  scheduleRootDrop()
}

function onDragEndRecord(): void {
  draggingRecordId.value = null
  cancelRootDrop()
}

function onDropRecord(payload: { recordId: string; parentRecordId: string | null }): void {
  cancelRootDrop()
  if (!props.canEdit || !hierarchyDraft.parentFieldId) return
  if (!draggingRecordId.value || draggingRecordId.value !== payload.recordId) return
  const record = props.rows.find((row) => row.id === payload.recordId)
  if (!record) return
  if (payload.parentRecordId === payload.recordId) {
    dragWarning.value = 'Cannot move a record under itself.'
    draggingRecordId.value = null
    return
  }
  if (payload.parentRecordId && descendantIdsOf(payload.recordId).has(payload.parentRecordId)) {
    dragWarning.value = 'Cannot move a record under its own descendant.'
    draggingRecordId.value = null
    return
  }
  if ((currentParentId(payload.recordId) ?? null) === (payload.parentRecordId ?? null)) {
    draggingRecordId.value = null
    return
  }
  if (payload.parentRecordId) {
    expandedIds.value = new Set([...expandedIds.value, payload.parentRecordId])
  }
  draggingRecordId.value = null
  dragWarning.value = null
  emit('reparent-record', {
    recordId: payload.recordId,
    version: record.version,
    parentFieldId: hierarchyDraft.parentFieldId,
    parentRecordId: payload.parentRecordId,
  })
}

function onDropToRoot(): void {
  const recordId = draggingRecordId.value
  if (!recordId) return
  onDropRecord({ recordId, parentRecordId: null })
}

function emitSelectRecord(recordId: string): void {
  emit('select-record', recordId)
}

function emitOpenComments(recordId: string): void {
  emit('open-comments', recordId)
}

function firstParentId(value: unknown): string | null {
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === 'string' && item.trim().length > 0)
    return first ?? null
  }
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function hasCycle(recordId: string, parentById: Map<string, string | null>): boolean {
  const seen = new Set<string>()
  let current: string | null = recordId
  while (current) {
    if (seen.has(current)) return true
    seen.add(current)
    current = parentById.get(current) ?? null
  }
  return false
}

function buildHierarchyTree(rows: MetaRecord[], parentFieldId: string | null, orphanMode: 'root' | 'hidden'): TreeResult {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const parentById = new Map<string, string | null>()
  const cyclicIds = new Set<string>()
  let orphanCount = 0

  for (const row of rows) {
    const parentId = parentFieldId ? firstParentId(row.data[parentFieldId]) : null
    parentById.set(row.id, parentId && byId.has(parentId) ? parentId : null)
    if (parentId && !byId.has(parentId)) orphanCount += 1
  }

  for (const row of rows) {
    if (hasCycle(row.id, parentById)) cyclicIds.add(row.id)
  }
  for (const rowId of cyclicIds) parentById.set(rowId, null)

  const nodeById = new Map<string, HierarchyNodeModel>()
  for (const row of rows) nodeById.set(row.id, { record: row, children: [], depth: 0 })

  const roots: HierarchyNodeModel[] = []
  for (const row of rows) {
    const node = nodeById.get(row.id)!
    const parentId = parentById.get(row.id)
    if (parentId && !cyclicIds.has(row.id)) {
      nodeById.get(parentId)?.children.push(node)
    } else if (orphanMode === 'root' || !firstParentId(parentFieldId ? row.data[parentFieldId] : null) || cyclicIds.has(row.id)) {
      roots.push(node)
    }
  }

  function assignDepth(nodes: HierarchyNodeModel[], depth: number): void {
    for (const node of nodes) {
      node.depth = depth
      assignDepth(node.children, depth + 1)
    }
  }
  assignDepth(roots, 0)

  const diagnostics: string[] = []
  if (orphanCount > 0 && orphanMode === 'root') diagnostics.push(`${orphanCount} orphan record${orphanCount === 1 ? '' : 's'} shown at root.`)
  if (orphanCount > 0 && orphanMode === 'hidden') diagnostics.push(`${orphanCount} orphan record${orphanCount === 1 ? '' : 's'} hidden.`)
  if (cyclicIds.size > 0) diagnostics.push(`${cyclicIds.size} cyclic record${cyclicIds.size === 1 ? '' : 's'} detached to root.`)
  return { roots, diagnostics }
}

function defaultExpandedIds(nodes: HierarchyNodeModel[], depth: number): Set<string> {
  const ids = new Set<string>()
  function visit(node: HierarchyNodeModel): void {
    if (node.depth < depth && node.children.length > 0) ids.add(node.record.id)
    node.children.forEach(visit)
  }
  nodes.forEach(visit)
  return ids
}

const HierarchyNode: ReturnType<typeof defineComponent> = defineComponent({
  name: 'HierarchyNode',
  props: {
    node: { type: Object as PropType<HierarchyNodeModel>, required: true },
    expandedIds: { type: Object as PropType<Set<string>>, required: true },
    titleForRow: { type: Function as PropType<(row: MetaRecord) => string>, required: true },
    canCreate: { type: Boolean, default: false },
    canEdit: { type: Boolean, default: false },
    canComment: { type: Boolean, default: false },
    commentLabel: { type: String, default: 'Comments' },
    isZh: { type: Boolean, default: false },
    draggingRecordId: { type: String as PropType<string | null>, default: null },
    commentPresence: { type: Object as PropType<Record<string, MultitableCommentPresenceSummary | undefined> | undefined>, default: undefined },
  },
  emits: ['toggle', 'select-record', 'open-comments', 'create-child', 'drag-start-record', 'drag-end-record', 'drop-record'],
  setup(nodeProps, { emit: nodeEmit }) {
    function rowCommentAffordance(recordId: string) {
      return resolveRecordCommentAffordance(nodeProps.commentPresence?.[recordId])
    }
    function rowCommentButtonClass(recordId: string): string {
      return resolveCommentAffordanceStateClass('meta-hierarchy__comment-btn', rowCommentAffordance(recordId))
    }
    return (): VNode => {
      const node = nodeProps.node
      const title = nodeProps.titleForRow(node.record)
      const expanded = nodeProps.expandedIds.has(node.record.id)
      const hasChildren = node.children.length > 0
      return h('li', { class: 'meta-hierarchy__item' }, [
        h('div', {
          class: ['meta-hierarchy__row', {
            'meta-hierarchy__row--draggable': nodeProps.canEdit,
            'meta-hierarchy__row--drop-target': Boolean(nodeProps.canEdit && nodeProps.draggingRecordId && nodeProps.draggingRecordId !== node.record.id),
          }],
          role: 'treeitem',
          'aria-expanded': hasChildren ? String(expanded) : undefined,
          draggable: nodeProps.canEdit,
          style: { paddingLeft: `${node.depth * 18 + 8}px` },
          onDragstart: (event: DragEvent) => {
            if (!nodeProps.canEdit) return
            event.stopPropagation()
            event.dataTransfer?.setData('text/plain', node.record.id)
            if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
            nodeEmit('drag-start-record', node.record.id)
          },
          onDragend: () => nodeEmit('drag-end-record'),
          onDragover: (event: DragEvent) => {
            if (!nodeProps.canEdit || !nodeProps.draggingRecordId || nodeProps.draggingRecordId === node.record.id) return
            event.preventDefault()
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          },
          onDrop: (event: DragEvent) => {
            if (!nodeProps.canEdit) return
            event.preventDefault()
            event.stopPropagation()
            const recordId = nodeProps.draggingRecordId ?? event.dataTransfer?.getData('text/plain') ?? ''
            if (!recordId) return
            nodeEmit('drop-record', { recordId, parentRecordId: node.record.id })
          },
        }, [
          h('button', {
            class: ['meta-hierarchy__toggle', { 'meta-hierarchy__toggle--empty': !hasChildren }],
            type: 'button',
            disabled: !hasChildren,
            onClick: () => nodeEmit('toggle', node.record.id),
          }, hasChildren ? (expanded ? '▾' : '▸') : '•'),
          h('button', {
            class: 'meta-hierarchy__title',
            type: 'button',
            onClick: () => nodeEmit('select-record', node.record.id),
          }, title),
          nodeProps.canComment
            ? h('button', {
              class: rowCommentButtonClass(node.record.id),
              type: 'button',
              'aria-label': openRecordCommentsAria(title, nodeProps.isZh),
              onClick: () => nodeEmit('open-comments', node.record.id),
              onKeydown: (event: KeyboardEvent) => handleCommentAffordanceKeydown(event, () => nodeEmit('open-comments', node.record.id)),
            }, [h(MetaCommentActionChip, { label: nodeProps.commentLabel, state: rowCommentAffordance(node.record.id) })])
            : null,
          nodeProps.canCreate
            ? h('button', {
              class: 'meta-hierarchy__child-btn',
              type: 'button',
              onClick: () => nodeEmit('create-child', node.record.id),
            }, viewRenderLabel('hierarchy.child', nodeProps.isZh))
            : null,
        ]),
        hasChildren && expanded
          ? h('ul', { class: 'meta-hierarchy__list', role: 'group' }, node.children.map((child: HierarchyNodeModel): VNode =>
            h(HierarchyNode, {
              key: child.record.id,
              node: child,
              expandedIds: nodeProps.expandedIds,
              titleForRow: nodeProps.titleForRow,
              canCreate: nodeProps.canCreate,
              canEdit: nodeProps.canEdit,
              canComment: nodeProps.canComment,
              commentLabel: nodeProps.commentLabel,
              isZh: nodeProps.isZh,
              draggingRecordId: nodeProps.draggingRecordId,
              commentPresence: nodeProps.commentPresence,
              onToggle: (recordId: string) => nodeEmit('toggle', recordId),
              onSelectRecord: (recordId: string) => nodeEmit('select-record', recordId),
              onOpenComments: (recordId: string) => nodeEmit('open-comments', recordId),
              onCreateChild: (recordId: string) => nodeEmit('create-child', recordId),
              onDragStartRecord: (recordId: string) => nodeEmit('drag-start-record', recordId),
              onDragEndRecord: () => nodeEmit('drag-end-record'),
              onDropRecord: (payload: { recordId: string; parentRecordId: string | null }) => nodeEmit('drop-record', payload),
            }),
          ))
          : null,
      ])
    }
  },
})
</script>

<style scoped>
.meta-hierarchy { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; background: #f8fafc; color: #334155; }
.meta-hierarchy__toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; padding: 12px 16px; border-bottom: 1px solid #e2e8f0; background: #fff; }
.meta-hierarchy__control { display: flex; flex-direction: column; gap: 4px; min-width: 130px; font-size: 11px; color: #64748b; }
.meta-hierarchy__control select, .meta-hierarchy__control input { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; color: #334155; }
/* .meta-hierarchy__create: the Add-root control is now <MtButton variant="primary"> (bespoke #2563eb ==
   --ms-color-primary); its bespoke hex CSS was removed to avoid double-styling the MtButton root. Class kept
   for selector stability. The h()-rendered per-node controls (toggle/child-add/comment) stay bespoke. */
.meta-hierarchy__placeholder, .meta-hierarchy__empty { margin: 24px; padding: 28px; border: 1px dashed #cbd5e1; border-radius: 10px; background: #fff; color: #64748b; text-align: center; display: flex; flex-direction: column; gap: 6px; }
.meta-hierarchy__body { flex: 1; min-height: 0; overflow: auto; padding: 14px 16px 24px; }
.meta-hierarchy__notice { margin-bottom: 10px; padding: 8px 10px; border: 1px solid #fde68a; border-radius: 8px; background: #fffbeb; color: #92400e; font-size: 12px; }
.meta-hierarchy__root-drop { margin-bottom: 10px; padding: 10px 12px; border: 1px dashed #93c5fd; border-radius: 8px; background: #eff6ff; color: #1d4ed8; font-size: 12px; font-weight: 600; text-align: center; }
.meta-hierarchy__list { margin: 0; padding: 0; list-style: none; }
.meta-hierarchy__list--root { border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; background: #fff; }
.meta-hierarchy__row { display: flex; align-items: center; gap: 8px; min-height: 40px; border-bottom: 1px solid #edf2f7; }
.meta-hierarchy__row--draggable { cursor: grab; }
.meta-hierarchy__row--draggable:active { cursor: grabbing; }
.meta-hierarchy__row--drop-target { background: #f0fdf4; box-shadow: inset 3px 0 0 #22c55e; }
.meta-hierarchy__item:last-child > .meta-hierarchy__row { border-bottom: 0; }
.meta-hierarchy__toggle { width: 24px; height: 24px; border: 0; border-radius: 6px; background: #eef2ff; color: #3730a3; cursor: pointer; }
.meta-hierarchy__toggle--empty { background: transparent; color: #94a3b8; cursor: default; }
.meta-hierarchy__title { min-width: 0; flex: 1; border: 0; background: transparent; color: #1e293b; font-weight: 600; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta-hierarchy__title:hover { color: #2563eb; }
.meta-hierarchy__comment-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 28px; padding: 2px 8px; border: 1px solid #d8e1ee; border-radius: 999px; background: #fff; cursor: pointer; color: #64748b; }
.meta-hierarchy__comment-btn:hover { border-color: #93c5fd; background: #eff6ff; color: #2563eb; }
.meta-hierarchy__comment-btn--active { border-color: var(--ms-color-comment-active-border); background: var(--ms-color-comment-active-bg); color: var(--ms-color-comment-active-text); }
.meta-hierarchy__comment-btn--idle { border-color: #d8e1ee; background: #fff; color: #64748b; }
.meta-hierarchy__child-btn { margin-right: 10px; padding: 4px 8px; border: 1px dashed #cbd5e1; border-radius: 6px; background: #fff; color: #475569; cursor: pointer; font-size: 12px; }
.meta-hierarchy__child-btn:hover { border-color: #2563eb; color: #2563eb; }
.meta-hierarchy__loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,.7); font-size: 14px; color: #666; z-index: 10; }
</style>
