<!--
  #7094 S1b 「表设置 → 关联流程」: which PUBLISHED approval flows this sheet may launch, in display order.

  Reads GET …/approval-flows, saves with ONE full-replace PUT (array order = display order). A kept link is
  sent back with its stored positionFieldMap unchanged (the PUT would otherwise reset it to {}); a newly added
  link starts with an empty map (positions are authored elsewhere, S2). Candidates come from the approval
  centre's own published-template roster (GET /api/approval-templates?status=published, approvals:read) —
  when that read is refused the panel still lists, reorders and removes existing links.
  Each link offers 「编辑流程」, resolved through the router to the existing template editor route
  (`approval-template-edit`); without a router / route it renders disabled.
-->
<template>
  <div v-if="visible" class="meta-approval-flows__overlay" @click.self="emit('close')">
    <div class="meta-approval-flows" role="dialog" aria-modal="true" data-testid="approval-flows-panel">
      <div class="meta-approval-flows__header">
        <strong>{{ isZh ? '关联流程' : 'Linked flows' }}</strong>
        <button class="meta-approval-flows__close" type="button" :aria-label="isZh ? '关闭' : 'Close'" @click="emit('close')">&times;</button>
      </div>
      <p class="meta-approval-flows__hint">
        {{ isZh ? '选择本表可发起的已发布流程。用户在表格中勾选多行后，可通过「发起流程」为这些行创建一个流程实例。' : 'Choose the published flows this sheet can launch. Users select rows in the grid and use “Launch flow”.' }}
      </p>

      <div v-if="loading" class="meta-approval-flows__state" data-testid="approval-flows-loading">{{ isZh ? '加载中…' : 'Loading…' }}</div>
      <div v-else-if="loadError" class="meta-approval-flows__error" role="alert" data-testid="approval-flows-load-error">{{ loadError }}</div>
      <template v-else>
        <ul v-if="draft.length > 0" class="meta-approval-flows__list" data-testid="approval-flows-list">
          <li v-for="(flow, index) in draft" :key="flow.templateId" class="meta-approval-flows__item" data-testid="approval-flows-item">
            <span class="meta-approval-flows__name">{{ displayName(flow) }}</span>
            <span v-if="positionCount(flow) > 0" class="meta-approval-flows__meta">{{ isZh ? `${positionCount(flow)} 个岗位` : `${positionCount(flow)} positions` }}</span>
            <a
              v-if="editHref(flow.templateId)"
              class="meta-approval-flows__edit"
              :href="editHref(flow.templateId) ?? undefined"
              target="_blank"
              rel="noopener"
              data-testid="approval-flows-edit"
            >{{ isZh ? '编辑流程' : 'Edit flow' }}</a>
            <span
              v-else
              class="meta-approval-flows__edit meta-approval-flows__edit--disabled"
              aria-disabled="true"
              :title="isZh ? '当前环境没有流程编辑入口' : 'The flow editor is not available here'"
              data-testid="approval-flows-edit-disabled"
            >{{ isZh ? '编辑流程' : 'Edit flow' }}</span>
            <button type="button" class="meta-approval-flows__btn" :disabled="saving || index === 0" :aria-label="isZh ? '上移' : 'Move up'" @click="move(index, -1)">↑</button>
            <button type="button" class="meta-approval-flows__btn" :disabled="saving || index === draft.length - 1" :aria-label="isZh ? '下移' : 'Move down'" @click="move(index, 1)">↓</button>
            <button type="button" class="meta-approval-flows__btn meta-approval-flows__btn--danger" :disabled="saving" data-testid="approval-flows-remove" @click="remove(index)">{{ isZh ? '移除' : 'Remove' }}</button>
          </li>
        </ul>
        <div v-else class="meta-approval-flows__state" data-testid="approval-flows-empty">{{ isZh ? '本表还没有关联流程。' : 'No flows are linked yet.' }}</div>

        <div class="meta-approval-flows__add">
          <select v-model="pendingTemplateId" :disabled="saving || addable.length === 0" data-testid="approval-flows-candidate">
            <option value="">{{ addable.length > 0 ? (isZh ? '选择要关联的已发布流程…' : 'Choose a published flow…') : (isZh ? '没有可添加的已发布流程' : 'No published flows to add') }}</option>
            <option v-for="template in addable" :key="template.id" :value="template.id">{{ template.name || template.id }}</option>
          </select>
          <button type="button" class="meta-approval-flows__btn" :disabled="saving || !pendingTemplateId" data-testid="approval-flows-add" @click="add">{{ isZh ? '添加' : 'Add' }}</button>
        </div>
        <div v-if="templatesError" class="meta-approval-flows__notice" data-testid="approval-flows-templates-error">{{ templatesError }}</div>
        <div v-if="saveError" class="meta-approval-flows__error" role="alert" data-testid="approval-flows-save-error">{{ saveError }}</div>
        <div v-if="savedNotice" class="meta-approval-flows__ok" role="status" data-testid="approval-flows-saved">{{ savedNotice }}</div>
      </template>

      <div class="meta-approval-flows__footer">
        <button type="button" class="meta-approval-flows__btn" @click="emit('close')">{{ isZh ? '关闭' : 'Close' }}</button>
        <button
          type="button"
          class="meta-approval-flows__btn meta-approval-flows__btn--primary"
          :disabled="saving || loading || Boolean(loadError) || !dirty"
          data-testid="approval-flows-save"
          @click="save"
        >{{ saving ? (isZh ? '保存中…' : 'Saving…') : (isZh ? '保存' : 'Save') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { routerKey } from 'vue-router'
import { useLocale } from '../../composables/useLocale'
import { RECORD_APPROVAL_TEMPLATE_PAGE_SIZE, type MultitableApiClient } from '../api/client'
import type { MetaApprovalTemplateSummary } from '../types'
import {
  sheetApprovalFlowDisplayName,
  sheetApprovalFlowsSaveErrorMessage,
  type SheetApprovalPositionMap,
} from '../utils/sheet-approval-flows'

type DraftFlow = { templateId: string; templateName: string | null; positionFieldMap: SheetApprovalPositionMap }

const props = defineProps<{
  visible: boolean
  sheetId: string
  client: Pick<MultitableApiClient, 'listSheetApprovalFlows' | 'replaceSheetApprovalFlows' | 'listApprovalTemplates'>
}>()
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved', count: number): void
}>()

const { isZh } = useLocale()
// Optional on purpose: the panel must render (with a disabled edit entry) where no router is installed.
const router = inject(routerKey, null)

const loading = ref(false)
const loadError = ref<string | null>(null)
const saving = ref(false)
const saveError = ref<string | null>(null)
const savedNotice = ref<string | null>(null)
const templatesError = ref<string | null>(null)
const templates = ref<MetaApprovalTemplateSummary[]>([])
const draft = ref<DraftFlow[]>([])
const savedSignature = ref('')
const pendingTemplateId = ref('')
let loadGeneration = 0

const signature = (flows: DraftFlow[]) => JSON.stringify(flows.map((flow) => [flow.templateId.toLowerCase(), flow.positionFieldMap]))
const dirty = computed(() => signature(draft.value) !== savedSignature.value)
const addable = computed(() => {
  const linked = new Set(draft.value.map((flow) => flow.templateId.toLowerCase()))
  return templates.value.filter((template) => !linked.has(template.id.toLowerCase()))
})

function displayName(flow: DraftFlow): string {
  if (flow.templateName) return flow.templateName
  const fromRoster = templates.value.find((template) => template.id.toLowerCase() === flow.templateId.toLowerCase())?.name
  return fromRoster ?? sheetApprovalFlowDisplayName(flow, isZh.value)
}

function positionCount(flow: DraftFlow): number {
  return Object.keys(flow.positionFieldMap).length
}

function editHref(templateId: string): string | null {
  if (!router) return null
  try {
    const resolved = router.resolve({ name: 'approval-template-edit', params: { id: templateId } })
    return resolved.matched.length > 0 ? resolved.href : null
  } catch {
    return null
  }
}

async function load(): Promise<void> {
  const generation = ++loadGeneration
  loading.value = true
  loadError.value = null
  saveError.value = null
  savedNotice.value = null
  templatesError.value = null
  pendingTemplateId.value = ''
  const [links, roster] = await Promise.allSettled([
    props.client.listSheetApprovalFlows(props.sheetId),
    props.client.listApprovalTemplates({ status: 'published', pageSize: RECORD_APPROVAL_TEMPLATE_PAGE_SIZE }),
  ])
  if (generation !== loadGeneration) return
  if (links.status === 'fulfilled') {
    draft.value = links.value.map((flow) => ({ templateId: flow.templateId, templateName: flow.templateName, positionFieldMap: flow.positionFieldMap }))
    savedSignature.value = signature(draft.value)
  } else {
    draft.value = []
    savedSignature.value = signature([])
    loadError.value = sheetApprovalFlowsSaveErrorMessage(links.reason, isZh.value)
  }
  if (roster.status === 'fulfilled') {
    templates.value = roster.value.data.filter((template) => !template.status || template.status === 'published')
  } else {
    templates.value = []
    templatesError.value = isZh.value
      ? '无法读取已发布流程列表（需要审批查看权限），仍可调整或移除已关联的流程。'
      : 'Cannot read the published flow list (needs approval read access); existing links can still be reordered or removed.'
  }
  loading.value = false
}

function add(): void {
  const template = templates.value.find((candidate) => candidate.id === pendingTemplateId.value)
  if (!template) return
  draft.value = [...draft.value, { templateId: template.id, templateName: template.name ?? null, positionFieldMap: {} }]
  pendingTemplateId.value = ''
  savedNotice.value = null
}

function remove(index: number): void {
  draft.value = draft.value.filter((_, i) => i !== index)
  savedNotice.value = null
}

function move(index: number, delta: -1 | 1): void {
  const target = index + delta
  if (target < 0 || target >= draft.value.length) return
  const next = [...draft.value]
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved!)
  draft.value = next
  savedNotice.value = null
}

async function save(): Promise<void> {
  if (saving.value) return
  saving.value = true
  saveError.value = null
  savedNotice.value = null
  try {
    const saved = await props.client.replaceSheetApprovalFlows(
      props.sheetId,
      draft.value.map((flow) => ({ templateId: flow.templateId, positionFieldMap: flow.positionFieldMap })),
    )
    draft.value = saved.map((flow) => ({ templateId: flow.templateId, templateName: flow.templateName, positionFieldMap: flow.positionFieldMap }))
    savedSignature.value = signature(draft.value)
    savedNotice.value = isZh.value ? '已保存。' : 'Saved.'
    emit('saved', saved.length)
  } catch (error) {
    saveError.value = sheetApprovalFlowsSaveErrorMessage(error, isZh.value)
  } finally {
    saving.value = false
  }
}

watch(
  () => [props.visible, props.sheetId] as const,
  ([visible, sheetId]) => {
    if (visible && sheetId) void load()
  },
  { immediate: true },
)
</script>

<style scoped>
.meta-approval-flows__overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); display: flex; align-items: center; justify-content: center; z-index: 2000; }
.meta-approval-flows { background: #fff; border-radius: 8px; width: min(560px, 92vw); max-height: 80vh; overflow: auto; padding: 16px 20px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18); }
.meta-approval-flows__header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.meta-approval-flows__close { border: none; background: none; font-size: 20px; cursor: pointer; }
.meta-approval-flows__hint { color: #666; font-size: 12px; margin: 0 0 12px; }
.meta-approval-flows__list { list-style: none; margin: 0 0 12px; padding: 0; }
.meta-approval-flows__item { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid #f0f0f0; }
.meta-approval-flows__name { flex: 1; font-size: 13px; }
.meta-approval-flows__meta { color: #888; font-size: 12px; }
.meta-approval-flows__edit { font-size: 12px; color: #409eff; }
.meta-approval-flows__edit--disabled { color: #bbb; cursor: not-allowed; }
.meta-approval-flows__add { display: flex; gap: 8px; margin-bottom: 8px; }
.meta-approval-flows__add select { flex: 1; }
.meta-approval-flows__btn { padding: 3px 10px; border: 1px solid #dcdfe6; border-radius: 4px; background: #fff; cursor: pointer; font-size: 12px; }
.meta-approval-flows__btn:disabled { cursor: not-allowed; opacity: 0.5; }
.meta-approval-flows__btn--primary { background: #409eff; border-color: #409eff; color: #fff; }
.meta-approval-flows__btn--danger { color: #f56c6c; }
.meta-approval-flows__state, .meta-approval-flows__notice { color: #888; font-size: 12px; margin-bottom: 8px; }
.meta-approval-flows__error { color: #f56c6c; font-size: 12px; margin-bottom: 8px; }
.meta-approval-flows__ok { color: #67c23a; font-size: 12px; margin-bottom: 8px; }
.meta-approval-flows__footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
</style>
