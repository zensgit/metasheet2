<template>
  <Teleport to="body">
    <div v-if="visible" class="cfg-history-overlay" data-test="config-history" @click.self="$emit('close')">
      <div class="cfg-history-modal" role="dialog" :aria-label="l('record.configHistoryTitle')">
        <div class="cfg-history__header">
          <strong>{{ l('record.configHistoryTitle') }}</strong>
          <MtIconButton class="cfg-history__close" :aria-label="l('record.configHistoryClose')" @click="$emit('close')">&times;</MtIconButton>
        </div>

        <!-- Entity-type filter (server still gates; this only narrows within what the server returned). -->
        <div class="cfg-history__filters" data-test="config-history-filters">
          <button
            v-for="opt in FILTERS"
            :key="opt"
            type="button"
            class="cfg-history__chip"
            :class="{ 'cfg-history__chip--active': entityType === opt }"
            :aria-pressed="entityType === opt"
            :data-test="`config-history-filter-${opt || 'all'}`"
            @click="$emit('filter-change', opt)"
          >{{ filterLabel(opt) }}</button>
        </div>

        <div class="cfg-history__body">
          <p v-if="loading" class="cfg-history__hint" data-test="config-history-loading">{{ l('record.configHistoryLoading') }}</p>
          <p v-else-if="items.length === 0" class="cfg-history__hint" data-test="config-history-empty">{{ l('record.configHistoryEmpty') }}</p>
          <ul v-else class="cfg-history__list" data-test="config-history-list">
            <li v-for="rev in items" :key="rev.id" class="cfg-history__row" :data-entity-type="rev.entityType">
              <div class="cfg-history__row-head">
                <span class="cfg-history__action" :class="`cfg-history__action--${rev.action}`">{{ configHistoryOperation(rev, isZh) }}</span>
                <span class="cfg-history__entity">{{ entityLabel(rev.entityType) }}</span>
                <span class="cfg-history__entity-id" :title="rev.entityId">{{ configHistoryEntityName(rev, recordLabelOf) }}</span>
                <button
                  v-if="canRevert(rev)"
                  type="button"
                  class="cfg-history__revert"
                  data-test="config-history-revert"
                  @click="openRevert(rev)"
                >{{ rev.action === 'delete' ? (isZh ? '恢复已删除项' : 'Restore deleted item') : l('record.configRestoreAction') }}</button>
              </div>
              <ul v-if="renderedChanges(rev).length" class="cfg-history__changes">
                <li v-for="change in renderedChanges(rev)" :key="change.key" class="cfg-history__change">
                  <span class="cfg-history__key" :title="change.key">{{ configHistoryKeyLabel(change.key, rev.entityType, isZh) }}</span>
                  <template v-if="change.mode === 'update'">
                    <span class="cfg-history__before">{{ change.before }}</span>
                    <span class="cfg-history__arrow">→</span>
                    <span class="cfg-history__after">{{ change.after }}</span>
                  </template>
                  <span v-else class="cfg-history__after">{{ change.value }}</span>
                </li>
              </ul>
              <p v-else-if="rev.action === 'create' || rev.action === 'delete'" class="cfg-history__hint" data-test="config-history-details-unavailable">{{ l('record.configHistoryDetailsUnavailable') }}</p>
              <div class="cfg-history__meta">
                <span v-if="rev.actorId" data-test="config-history-actor" :title="rev.actorId">{{ l('record.configHistoryBy') }} {{ rev.actorName || rev.actorId }}</span>
                <time class="cfg-history__time" :datetime="rev.createdAt" :title="rev.createdAt">{{ configHistoryTime(rev.createdAt, isZh) }}</time>
              </div>
            </li>
          </ul>
        </div>

        <!-- T9-W revert confirm. The safe/gated/drift decision is the SERVER's (the preview) — rendered as-is. -->
        <div v-if="revert.visible" class="cfg-restore-overlay" data-test="config-restore-confirm" @click.self="cancelRevert">
          <div class="cfg-restore-panel" role="dialog" :aria-label="l('record.configRestoreTitle')">
            <strong>{{ l('record.configRestoreTitle') }}</strong>
            <p v-if="revert.loading" class="cfg-history__hint" data-test="config-restore-loading">{{ l('record.configHistoryLoading') }}</p>
            <p v-else-if="revert.error" class="cfg-restore-error" data-test="config-restore-error">{{ revert.error }}</p>
            <template v-else-if="revert.preview">
              <p v-if="isUpdatePreview(revert.preview) && revert.preview.opKind === 'gated'" class="cfg-restore-gated" data-test="config-restore-gated">
                {{ revert.preview.gatedReason || l('record.configRestoreGated') }}
              </p>
              <template v-else-if="isUpdatePreview(revert.preview)">
                <p v-if="revert.preview.driftConflict" class="cfg-restore-drift" data-test="config-restore-drift">{{ l('record.configRestoreDrift') }}</p>
                <p class="cfg-restore-summary">{{ l('record.configRestoreWillRevert') }}</p>
                <ul class="cfg-restore-changes" data-test="config-restore-changes">
                  <li v-for="k in revert.preview.changedKeys" :key="k" class="cfg-history__change">
                    <span class="cfg-history__key" :title="k">{{ configHistoryKeyLabel(k, revert.preview.entityType, isZh) }}</span>
                    <span class="cfg-history__before">{{ displayConfig(k, revert.preview.current[k], revert.preview.entityType) }}</span>
                    <span class="cfg-history__arrow">→</span>
                    <span class="cfg-history__after">{{ displayConfig(k, revert.preview.target[k], revert.preview.entityType) }}</span>
                  </li>
                </ul>
              </template>
              <template v-else>
                <p class="cfg-restore-summary" data-test="config-restore-destructive-summary">{{ l('record.configRestoreServerSummary') }}</p>
                <ul class="cfg-restore-changes" data-test="config-restore-changes">
                  <li v-for="row in destructiveSummaryRows(revert.preview)" :key="row.key" class="cfg-history__change">
                    <span class="cfg-history__key">{{ row.key }}</span>
                    <span class="cfg-history__after">{{ row.value }}</span>
                  </li>
                </ul>
                <p v-if="!canExecutePreview(revert.preview)" class="cfg-restore-gated" data-test="config-restore-gated">
                  {{ blockedReason(revert.preview) }}
                </p>
                <label v-else class="cfg-restore-type" data-test="config-restore-type-label">
                  {{ configRestoreTypedConfirm(requiredConfirm(revert.preview) ?? '', isZh) }}
                  <input
                    v-model="revert.typedConfirm"
                    data-test="config-restore-type-input"
                    :aria-label="configRestoreTypedConfirm(requiredConfirm(revert.preview) ?? '', isZh)"
                  />
                </label>
              </template>
            </template>
            <div class="cfg-restore-actions">
              <button type="button" data-test="config-restore-cancel" @click="cancelRevert">{{ l('record.configRestoreCancel') }}</button>
              <button
                v-if="revert.preview && canExecutePreview(revert.preview)"
                type="button"
                data-test="config-restore-confirm-btn"
                :disabled="!canConfirmCurrentPreview || revert.executing"
                @click="confirmRevert"
              >{{ l('record.configRestoreConfirm') }}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import type { MetaConfigRevision, ConfigRestoreExecuteConfirm, ConfigRestorePreview, ConfigRestoreUpdatePreview } from '../api/client'
import { redactString } from '../utils/automation-log-redact'
import { recordLabel, configRestoreTypedConfirm, type MetaRecordLabelKey } from '../utils/meta-record-labels'
import { MtIconButton } from '../ui'
import { configHistoryEntityName, configHistoryKeyLabel, configHistoryOperation, configHistoryTime } from '../utils/meta-config-history-labels'
import { fieldTypeLabel } from '../utils/meta-core-labels'

const props = defineProps<{
  visible: boolean
  items: MetaConfigRevision[]
  loading: boolean
  /** current entity-type filter ('' = all). */
  entityType: string
  /** resolve an entity id to a display label (the workbench owns the field/view name map). */
  recordLabelOf: (entityId: string) => string
  isZh: boolean
  scopeKey?: string
  /** T9-W: when provided, an update row gets a Revert action wired through these (the workbench owns the client). */
  previewRevert?: (revisionId: string) => Promise<ConfigRestorePreview>
  executeRevert?: (revisionId: string, previewToken: string, confirm?: ConfigRestoreExecuteConfirm) => Promise<void>
  /** Per-view annotation: no Revert on a revision of a view with `canConfigure === false`. A view without one ⇒ unchanged. */
  viewPermissions?: Record<string, { canConfigure?: boolean }>
}>()

const emit = defineEmits<{ (e: 'close'): void; (e: 'filter-change', entityType: string): void; (e: 'reverted'): void }>()

const FILTERS = ['', 'field', 'view', 'permission', 'sheet_config'] as const
const l = (key: MetaRecordLabelKey): string => recordLabel(key, props.isZh)
const ENTITY_KEY: Record<string, MetaRecordLabelKey> = {
  field: 'record.configHistoryEntityField', view: 'record.configHistoryEntityView',
  permission: 'record.configHistoryEntityPermission', sheet_config: 'record.configHistoryEntitySheetConfig',
}
const filterLabel = (opt: string): string => (opt === '' ? l('record.configHistoryFilterAll') : entityLabel(opt))
const entityLabel = (t: string): string => (ENTITY_KEY[t] ? l(ENTITY_KEY[t]) : t)
// Render structural config values (a view filter/sort/group, a permission grant, a hidden-field list, a scalar) as a
// compact human summary instead of a raw JSON blob. The one free-text config shape, field.property.aiShortcut.params,
// is handled by a dedicated redacting branch below.
function summarizeConfigValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return '∅'
  if (typeof value === 'string') return value
  if (typeof value === 'boolean' && props.isZh) return value ? '是' : '否'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const allPrimitive = value.every((v) => v === null || typeof v !== 'object')
    return allPrimitive ? value.map((v) => summarizeConfigValue(v, depth + 1)).join('; ') : `[${value.length}]`
  }
  if (typeof value === 'object') {
    if (depth >= 2) return JSON.stringify(value) // deep nesting → safe JSON fallback
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return '{}'
    return entries.map(([k, v]) => `${props.isZh ? configHistoryKeyLabel(k, '', true) : k}: ${summarizeConfigValue(v, depth + 1)}`).join(', ')
  }
  return JSON.stringify(value)
}
function display(value: unknown): string {
  return summarizeConfigValue(value)
}
function displayConfig(key: string, value: unknown, entityType: string): string {
  return key === 'type' && entityType === 'field' && typeof value === 'string'
    ? fieldTypeLabel(value, props.isZh)
    : display(value)
}

type RenderedConfigChange =
  | { key: string; mode: 'update'; before: string; after: string }
  | { key: string; mode: 'single'; value: string }

const AI_SHORTCUT_PARAM_KEYS = ['options', 'targetLang', 'instruction'] as const

function renderedChanges(rev: MetaConfigRevision): RenderedConfigChange[] {
  if (rev.action === 'update') {
    const changes: RenderedConfigChange[] = []
    for (const key of rev.changedKeys) {
      if (key === 'property') {
        const aiChanges = renderAiShortcutPropertyUpdate(rev)
        if (aiChanges.length > 0) {
          changes.push(...aiChanges)
          continue
        }
      }
      changes.push({
        key,
        mode: 'update',
        before: displayConfig(key, rev.before?.[key], rev.entityType),
        after: displayConfig(key, rev.after?.[key], rev.entityType),
      })
    }
    return changes
  }

  if (rev.action === 'create' || rev.action === 'delete') {
    const snapshot = rev.action === 'delete' ? rev.before : rev.after
    if (!snapshot) return []
    const changes: RenderedConfigChange[] = []
    // Legacy entries may lack changedKeys. Only fall back to known config keys, never internal snapshot metadata.
    const keys = rev.changedKeys.length ? rev.changedKeys : ['name', 'type', 'property', 'order', 'filterInfo', 'sortInfo', 'groupInfo', 'hiddenFieldIds', 'config', 'grant', 'role', 'rowLevelReadPermissionsEnabled', 'conditionalReadRules']
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(snapshot, key)) continue
      if (key === 'property') {
        const aiChanges = renderAiShortcutPropertySingle(rev)
        if (aiChanges.length) {
          changes.push(...aiChanges)
          const otherProperties = { ...asObject(snapshot.property) }
          delete otherProperties.aiShortcut
          if (Object.keys(otherProperties).length) changes.push({ key, mode: 'single', value: display(otherProperties) })
          continue
        }
      }
      changes.push({ key, mode: 'single', value: displayConfig(key, snapshot[key], rev.entityType) })
    }
    return changes
  }

  return []
}

function renderAiShortcutPropertyUpdate(rev: MetaConfigRevision): RenderedConfigChange[] {
  const before = aiShortcutFromRevisionSide(rev.before)
  const after = aiShortcutFromRevisionSide(rev.after)
  if (!before && !after) return []

  const changes: RenderedConfigChange[] = []
  pushAiShortcutUpdate(changes, 'aiShortcut.kind', before?.kind, after?.kind, formatScalarParam)
  pushAiShortcutUpdate(changes, 'aiShortcut.sourceFieldIds', before?.sourceFieldIds, after?.sourceFieldIds, formatSourceFieldIds)
  const beforeParams = asObject(before?.params)
  const afterParams = asObject(after?.params)
  for (const paramKey of AI_SHORTCUT_PARAM_KEYS) {
    pushAiShortcutUpdate(
      changes,
      `aiShortcut.params.${paramKey}`,
      beforeParams?.[paramKey],
      afterParams?.[paramKey],
      formatAiShortcutParam,
    )
  }
  return changes
}

function renderAiShortcutPropertySingle(rev: MetaConfigRevision): RenderedConfigChange[] {
  const config = aiShortcutFromRevisionSide(rev.action === 'delete' ? rev.before : rev.after)
  if (!config) return []

  const changes: RenderedConfigChange[] = [
    { key: 'aiShortcut.kind', mode: 'single', value: formatScalarParam(config.kind) },
    { key: 'aiShortcut.sourceFieldIds', mode: 'single', value: formatSourceFieldIds(config.sourceFieldIds) },
  ]
  const params = asObject(config.params)
  for (const paramKey of AI_SHORTCUT_PARAM_KEYS) {
    if (params && Object.prototype.hasOwnProperty.call(params, paramKey)) {
      changes.push({
        key: `aiShortcut.params.${paramKey}`,
        mode: 'single',
        value: formatAiShortcutParam(params[paramKey]),
      })
    }
  }
  return changes
}

function pushAiShortcutUpdate(
  changes: RenderedConfigChange[],
  key: string,
  before: unknown,
  after: unknown,
  formatter: (value: unknown) => string,
): void {
  const beforeText = formatter(before)
  const afterText = formatter(after)
  if (beforeText === afterText) return
  changes.push({ key, mode: 'update', before: beforeText, after: afterText })
}

function aiShortcutFromRevisionSide(side: Record<string, unknown> | null): Record<string, unknown> | null {
  const property = asObject(side?.property)
  return asObject(property?.aiShortcut)
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function formatScalarParam(value: unknown): string {
  return typeof value === 'string' ? redactString(value) : display(value)
}

function formatSourceFieldIds(value: unknown): string {
  if (!Array.isArray(value)) return display(value)
  if (value.length === 0) return '[]'
  return value.map((entry) => typeof entry === 'string' ? props.recordLabelOf(entry) : display(entry)).join('; ')
}

function formatAiShortcutParam(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return value.map((entry) => typeof entry === 'string' ? redactString(entry) : display(entry)).join('; ')
  }
  return typeof value === 'string' ? redactString(value) : display(value)
}

// --- T9-W revert flow (the gate stays server-side; this only shows the server's preview + confirms) ---
interface RevertState {
  visible: boolean
  loading: boolean
  executing: boolean
  error: string
  preview: ConfigRestorePreview | null
  typedConfirm: string
}
const emptyRevertState = (): RevertState => ({
  visible: false,
  loading: false,
  executing: false,
  error: '',
  preview: null,
  typedConfirm: '',
})
const revert = ref<RevertState>(emptyRevertState())
let revertGeneration = 0
// A view this member may not configure (owner decision 2026-12-24): the server refuses its revert, so it is not offered.
const canRevert = (rev: MetaConfigRevision): boolean => typeof props.previewRevert === 'function'
  && !(rev.entityType === 'view' && props.viewPermissions?.[rev.entityId]?.canConfigure === false)
const canConfirmCurrentPreview = computed(() => {
  const preview = revert.value.preview
  if (!preview || !canExecutePreview(preview)) return false
  if (isUpdatePreview(preview)) return preview.opKind === 'safe' && !preview.driftConflict
  const confirm = requiredConfirm(preview)
  return !confirm || revert.value.typedConfirm.trim() === confirm
})

async function openRevert(rev: MetaConfigRevision): Promise<void> {
  if (!props.previewRevert) return
  const ticket = ++revertGeneration
  revert.value = { ...emptyRevertState(), visible: true, loading: true }
  try {
    const preview = await props.previewRevert(rev.id)
    if (ticket !== revertGeneration || !props.visible) return
    revert.value = { visible: true, loading: false, executing: false, error: '', preview, typedConfirm: '' }
  } catch (e) {
    if (ticket !== revertGeneration || !props.visible) return
    revert.value = {
      visible: true,
      loading: false,
      executing: false,
      error: restoreError(e),
      preview: null,
      typedConfirm: '',
    }
  }
}
async function confirmRevert(): Promise<void> {
  const preview = revert.value.preview
  if (!preview || !props.executeRevert || !canConfirmCurrentPreview.value || revert.value.executing) return
  const ticket = revertGeneration
  revert.value = { ...revert.value, executing: true, error: '' }
  try {
    await props.executeRevert(preview.revisionId, preview.previewToken, requiredConfirm(preview))
    if (ticket !== revertGeneration || !props.visible) return
    revert.value = emptyRevertState()
    emit('reverted')
  } catch (e) {
    if (ticket === revertGeneration && props.visible) revert.value = { ...revert.value, executing: false, error: restoreError(e) }
  }
}
function cancelRevert(): void { revertGeneration += 1; revert.value = emptyRevertState() }
watch(() => [props.visible, props.scopeKey] as const, cancelRevert, { flush: 'sync' })
onBeforeUnmount(cancelRevert)

function restoreError(cause: unknown): string {
  if ((cause as { code?: string })?.code === 'CONFIG_UNDELETE_DISABLED') {
    return props.isZh ? '已删除配置的恢复尚未启用，未修改任何数据。' : 'Deleted configuration recovery is not enabled. No data was changed.'
  }
  return (cause as Error)?.message ?? l('record.configRestoreError')
}

function isUpdatePreview(preview: ConfigRestorePreview): preview is ConfigRestoreUpdatePreview {
  return 'opKind' in preview
}

function requiredConfirm(preview: ConfigRestorePreview): ConfigRestoreExecuteConfirm | undefined {
  if ('uncreate' in preview) return 'uncreate'
  if ('undelete' in preview) return 'undelete'
  if ('permissionRevert' in preview) return 'revert-permission'
  return undefined
}

function canExecutePreview(preview: ConfigRestorePreview): boolean {
  if (isUpdatePreview(preview)) return preview.opKind === 'safe'
  if ('undelete' in preview) return preview.undelete.idCollision !== true
  if ('permissionRevert' in preview) return preview.permissionRevert.supported === true
  return 'uncreate' in preview
}

function blockedReason(preview: ConfigRestorePreview): string {
  if ('permissionRevert' in preview) return preview.permissionRevert.note || l('record.configRestoreBlocked')
  if ('undelete' in preview && preview.undelete.idCollision === true) return l('record.configRestoreIdCollisionBlocked')
  return l('record.configRestoreBlocked')
}

function destructiveSummaryRows(preview: ConfigRestorePreview): Array<{ key: string; value: string }> {
  if ('uncreate' in preview) {
    return [
      { key: l('record.configRestoreEntity'), value: entitySummary(preview.uncreate.entityType, preview.uncreate.entityId, preview.uncreate.entityName) },
      { key: l('record.configRestoreNote'), value: preview.uncreate.note || l('record.configRestoreBlocked') },
    ]
  }
  if ('undelete' in preview) {
    return [
      { key: l('record.configRestoreEntity'), value: entitySummary(preview.undelete.entityType, preview.undelete.entityId, preview.undelete.entityName) },
      { key: l('record.configRestoreNote'), value: preview.undelete.note || l('record.configRestoreBlocked') },
      { key: l('record.configRestoreIdCollision'), value: l(preview.undelete.idCollision === true ? 'record.configRestoreBoolYes' : 'record.configRestoreBoolNo') },
    ]
  }
  if ('permissionRevert' in preview) {
    return [
      { key: l('record.configRestoreScope'), value: preview.permissionRevert.scope },
      { key: l('record.configRestoreDirection'), value: preview.permissionRevert.direction },
      { key: l('record.configRestoreNote'), value: preview.permissionRevert.note || l('record.configRestoreBlocked') },
    ]
  }
  return []
}

function entitySummary(entityType: string, entityId: string, entityName?: string): string {
  return entityName ? `${entityLabel(entityType)} ${entityName} (${entityId})` : `${entityLabel(entityType)} ${entityId}`
}
</script>

<style scoped>
.cfg-history-overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.45); display: flex; align-items: center; justify-content: center; z-index: 1000; }
.cfg-history-modal { position: relative; background: var(--surface, #fff); border-radius: 10px; width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 64px); display: flex; flex-direction: column; box-shadow: 0 12px 40px rgba(15, 23, 42, 0.2); }
.cfg-history__header { display: flex; align-items: center; justify-content: space-between; padding: 14px 16px; border-bottom: 1px solid var(--border, #e2e8f0); }
/* .cfg-history__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char passes through
   its default-slot icon fallback (size token-normalized to the icon control)). Bespoke hardcoded CSS removed
   (UI-P2-1c T1 batch-2). Class kept on the element only for selector stability. */
.cfg-history__filters { display: flex; gap: 6px; flex-wrap: wrap; padding: 10px 16px 0; }
.cfg-history__chip { padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border, #cbd5e1); background: var(--surface, #fff); cursor: pointer; font-size: 12px; }
.cfg-history__chip--active { background: var(--primary, #2563eb); color: #fff; border-color: var(--primary, #2563eb); }
.cfg-history__body { padding: 12px 16px 16px; overflow-y: auto; }
.cfg-history__hint { margin: 0; color: var(--text-secondary, #64748b); }
.cfg-history__list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 10px; }
.cfg-history__row { padding: 8px 10px; background: var(--surface-muted, #f1f5f9); border-radius: 8px; }
.cfg-history__row-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.cfg-history__action { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.cfg-history__action--create { color: var(--success, #15803d); }
.cfg-history__action--update { color: var(--primary, #2563eb); }
.cfg-history__action--delete { color: var(--danger, #b91c1c); }
.cfg-history__entity { font-size: 12px; color: var(--text-secondary, #64748b); }
.cfg-history__entity-id { font-weight: 600; word-break: break-word; }
.cfg-history__revert { margin-left: auto; padding: 1px 8px; border-radius: 6px; border: 1px solid var(--border, #cbd5e1); background: var(--surface, #fff); cursor: pointer; font-size: 11px; }
.cfg-history__changes { margin: 6px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 3px; }
.cfg-history__change { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; font-size: 12px; overflow-wrap: anywhere; }
.cfg-history__key { font-weight: 600; }
.cfg-history__before { color: var(--text-secondary, #64748b); text-decoration: line-through; word-break: break-word; }
.cfg-history__arrow { color: var(--text-secondary, #64748b); }
.cfg-history__after { word-break: break-word; }
.cfg-history__meta { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; font-size: 11px; color: var(--text-secondary, #64748b); overflow-wrap: anywhere; }
.cfg-history__time { margin-left: auto; }
.cfg-restore-overlay { position: absolute; inset: 0; background: rgba(15, 23, 42, 0.35); display: flex; align-items: center; justify-content: center; border-radius: 10px; }
.cfg-restore-panel { background: var(--surface, #fff); border-radius: 8px; padding: 14px 16px; width: min(420px, calc(100% - 32px)); box-shadow: 0 8px 28px rgba(15, 23, 42, 0.2); display: flex; flex-direction: column; gap: 8px; }
.cfg-restore-error { margin: 0; color: var(--danger, #b91c1c); font-size: 13px; }
.cfg-restore-gated { margin: 0; color: var(--text-secondary, #64748b); font-size: 13px; }
.cfg-restore-drift { margin: 0; color: var(--warning, #b45309); font-size: 12px; }
.cfg-restore-summary { margin: 0; font-size: 12px; color: var(--text-secondary, #64748b); }
.cfg-restore-changes { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 3px; }
.cfg-restore-type { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-secondary, #64748b); }
.cfg-restore-type input { width: 100%; box-sizing: border-box; padding: 5px 8px; border: 1px solid var(--border, #cbd5e1); border-radius: 6px; font-size: 13px; color: var(--text-primary, #0f172a); }
.cfg-restore-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 4px; }
.cfg-restore-actions button { padding: 4px 12px; border-radius: 6px; border: 1px solid var(--border, #cbd5e1); background: var(--surface, #fff); cursor: pointer; font-size: 13px; }
.cfg-restore-actions button[disabled] { opacity: 0.5; cursor: not-allowed; }
</style>
