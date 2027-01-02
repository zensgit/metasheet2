<template>
  <section class="target-edit" data-testid="sp-yida-target-editor">
    <header>
      <strong>{{ !target ? '添加宜搭目标' : previous ? '编辑推送配置' : '关联本表' }}</strong>
      <button type="button" :disabled="saving" data-testid="sp-target-cancel" @click="close">返回列表</button>
    </header>
    <p v-if="draftStatus && !versionChanged" role="status" data-testid="sp-target-draft-status">{{ draftStatus }}</p>
    <p v-if="restored" role="status">已恢复草稿。请核对最新字段，重新确认。</p>
    <p v-if="restored?.connectionRevoked && !destination.connectionId" role="alert">原连接不可用，请重新选择连接。</p>
    <p v-else-if="restored && !destination.connectionId" role="status">请选择连接。新增连接需重新填写凭据。</p>
    <p v-if="sourceChanged" role="alert">部分来源列不可用或类型已变，请重新选择。</p>
    <p v-if="versionChanged" role="alert">配置已在别处修改，草稿已停止同步。请返回列表核对。</p>
    <div class="target-edit__info">
      <label>目标名称<input v-model.trim="name" data-testid="sp-target-name" placeholder="如 备料测试表" maxlength="64" :disabled="saving"></label>
      <label>推送范围
        <select v-model="viewId" data-testid="sp-target-view" :disabled="saving">
          <option value="">本表所选记录</option>
          <option v-if="unknownView" :value="viewId" disabled>原视图不可用，请重新选择</option>
          <option v-for="view in views" :key="view.id" :value="view.id">仅限视图 · {{ view.name }}</option>
        </select>
      </label>
      <label><input v-model="enabled" type="checkbox" :disabled="saving" data-testid="sp-target-enabled"> 启用此配置</label>
    </div>

    <div v-if="catalog" class="target-edit__destination">
      <span>接收表单 <strong>{{ catalog.formUuid }}</strong> · {{ catalog.appType }}</span>
      <button
type="button" :disabled="saving" data-testid="sp-target-connection-toggle"
        :aria-expanded="showConnection" @click="showConnection = !showConnection">
        {{ showConnection ? '收起连接' : '查看连接' }}
      </button>
    </div>
    <StockPreparationYidaConnectionReuse
      ref="connection"
      v-show="!catalog || showConnection"
      :state="state" :session-client="sessionClient" :locked="saving" for-target
      :preset="target ? { ...target, connectionId: previous?.connectionId } : undefined"
      :restore="restoreDestination" @destination-change="selectDestination" @catalog-change="readCatalog"
    />
    <p v-if="!catalog && draft" role="status" data-testid="sp-target-draft-kept">已填的对应和选项暂时保留。重新读取同一张表单后，仍适用的会恢复。</p>
    <template v-if="catalog">
      <p v-if="duplicate" role="alert">此应用下的表单已登记，请返回列表，选择「关联本表」或「编辑」。</p>
      <p v-if="unavailable" role="alert">原配置中有已删除或不支持的宜搭字段，请按当前表单重新核对。</p>
      <p v-if="rereadNote" role="status" data-testid="sp-target-reread">{{ rereadNote }}</p>
      <StockPreparationYidaFieldMap
        v-model="rows" :fields="fields" :primary="primary" :saved="!!previous" :reread="!!rereadNote" :disabled="saving"
        :issue="mapping.issue" :unsupported="catalog.fields.length - rows.length" :track-edits="state.setupDraftsEnabled"
      />
      <div class="target-edit__checks">
        <template v-if="!target">
          <label>人工审核编号 <input
v-model.trim="reviewRef" data-testid="sp-target-review"
            placeholder="填写本次审核的编号" maxlength="128" :disabled="saving"></label>
          <small>新表单登记后会占用一个目标名额，停用后仍保留。已有目标请直接关联。</small>
        </template>
        <label class="target-edit__check">
          <input v-model="confirmed" type="checkbox" data-testid="sp-target-confirm" :disabled="saving || needsReread">
          我已对照宜搭表单，确认必填项都已对应，字段类型和{{ hasRaw ? '取值方式正确' : '选项一致' }}。
        </label>
        <label v-if="!target" class="target-edit__check">
          <input v-model="register" type="checkbox" data-testid="sp-target-register-confirm" :disabled="saving">
          我确认登记此应用和表单，永久占用一个新目标名额。
        </label>
      </div>
      <p v-if="rereading" role="status" data-testid="sp-target-rereading">正在重新读取表单…</p>
      <p v-if="error" ref="errorNote" role="alert" tabindex="-1" class="target-edit__error" data-testid="sp-target-error">{{ error }}</p>
      <div class="target-edit__actions">
        <small>{{ saveHint || '仅保存到当前这张表，不会向宜搭发送记录。' }}</small>
        <button type="button" :disabled="saving" @click="close">取消</button>
        <button class="primary" type="button" data-testid="sp-target-save" :disabled="!maySave" @click="save">
          {{ saving ? '正在保存…' : target ? '保存配置' : '登记并保存配置' }}
        </button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, toRaw, watch } from 'vue'
import { randomUuid } from '../../../utils/uuid'
import { useYidaTargetEditDraft } from '../../../composables/useYidaTargetEditDraft'
import { YidaOwnerClientError, type YidaEditDestination, type YidaEditDraft, type YidaOwnerClient, type YidaOwnerTarget } from '../../../services/integration/yidaOwner'
import { YIDA_MEMBERSHIP_REQUIRED, yidaMembershipMessage } from '../../../services/integration/yidaOwnerActivity'
import { validYidaConnectionName, YidaInitializationClientError, type createYidaInitializationClient, type YidaInitializationState } from '../../../services/integration/yidaInitialization'
import StockPreparationYidaFieldMap from './StockPreparationYidaFieldMap.vue'
import { buildTargetMapping, changedYidaFields, droppedYidaRows, sourceColumnType, targetMappingRows, type YidaSheetMapping,
  type YidaTargetCatalog, type YidaTargetSave, type YidaTargetSetting } from '../../../services/integration/yidaTargetSettings'
import type { MetaField, MetaView } from '../../../multitable/types'
import StockPreparationYidaConnectionReuse from './StockPreparationYidaConnectionReuse.vue'

const props = defineProps<{
  state: YidaInitializationState
  sessionClient: () => ReturnType<typeof createYidaInitializationClient>
  client: YidaOwnerClient
  sheetId: string
  registrationId: string
  fields: readonly MetaField[]
  views: readonly MetaView[]
  targets: readonly YidaOwnerTarget[]
  existing?: YidaOwnerTarget
  previous?: YidaTargetSetting
  restored?: YidaEditDraft
}>()
const emit = defineEmits<{
  close: []
  busy: [busy: boolean]
  saved: [setting: YidaTargetSetting, review?: boolean]
  registered: [targets: readonly YidaOwnerTarget[]]
  'draft-change': [targetRef: string, draft?: YidaEditDraft]
  'refresh-required': [reason: 'conflict' | 'unknown']
}>()
const initial = props.restored?.draft
let baseVersion = initial?.baseVersion ?? props.previous?.version ?? 0
const versionChanged = !!initial && baseVersion !== (props.previous?.version ?? 0)
const restoreDestination = initial && { appType: initial.appType, formUuid: initial.formUuid, connectionId: initial.connectionId }
const destination = shallowRef<YidaEditDestination>(restoreDestination ?? {
  connectionId: props.previous?.connectionId ?? '', appType: props.existing?.appType ?? '', formUuid: props.existing?.formUuid ?? '',
})
const target = shallowRef(props.existing)
const primary = computed(() => target.value?.slot === 1)
const showConnection = ref(false)
const name = ref(initial?.name ?? props.previous?.name ?? (primary.value ? '产品资料表' : ''))
const initialEnabled = props.previous?.closedReason ? true : props.previous?.enabled ?? true
const viewId = ref(initial?.viewId ?? props.previous?.viewId ?? ''), enabled = ref(initial?.enabled ?? initialEnabled)
const rereading = ref(false)
const reviewRef = ref(initial?.reviewRef ?? ''), confirmed = ref(false), register = ref(false), saving = ref(false), error = ref('')
const catalog = shallowRef<YidaTargetCatalog | null>(null)
const connection = ref<InstanceType<typeof StockPreparationYidaConnectionReuse>>()
const initialName = name.value
const rows = ref<YidaSheetMapping[]>([])
const hasRaw = computed(() => rows.value.some(row => row.fieldId && row.selection?.mode === 'raw'))
const unknownView = computed(() => !!viewId.value && !props.views.some(view => view.id === viewId.value))
const duplicate = computed(() => !target.value && props.targets.some(item => item.appType === catalog.value?.appType && item.formUuid === catalog.value?.formUuid))
const unavailable = computed(() => props.previous?.config.fieldMap.some(entry => !rows.value.some(row => row.target === entry.target)))
// A manual re-read clears the catalog first. Keep what was filled in until the same form is read again.
const draft = shallowRef<{ appType: string; formUuid: string; rows: YidaSheetMapping[]; partial?: true } | null>(null)
const sourceChanged = computed(() => props.state.setupDraftsEnabled && (catalog.value ? rows.value : draft.value?.rows)?.some(row =>
  row.fieldId && !props.fields.some(field => field.id === row.fieldId
    && sourceColumnType(field) === (row.control === 'number' ? 'number' : 'string'))))
if (initial?.rows.length) {
  draft.value = { appType: initial.appType, formUuid: initial.formUuid, partial: true,
    rows: initial.rows.map(row => {
      const restored = { ...row, edited: true as const, label: row.target, requiredByForm: false }
      if (row.selection) restored.selection = structuredClone(toRaw(row.selection))
      return restored
    }) }
}
const dirty = computed(() => autosave.unsynced.value || name.value !== initialName || viewId.value !== (props.previous?.viewId ?? '')
  || enabled.value !== initialEnabled || !!connection.value?.dirty || !!catalog.value || !!draft.value)
defineExpose({ dirty, saving })
const rereadNote = ref(''), needsReread = ref(false)
function readCatalog(value: YidaTargetCatalog | null) {
  if (value) needsReread.value = false
  if (catalog.value) draft.value = { appType: catalog.value.appType, formUuid: catalog.value.formUuid, rows: rows.value }
  showConnection.value = false
  catalog.value = value
  const kept = value && draft.value?.appType === value.appType && draft.value.formUuid === value.formUuid ? draft.value.rows : []
  rows.value = value ? targetMappingRows(value, props.fields, primary.value, props.previous, kept) : []
  rereadNote.value = kept.length ? describeReread(kept) : ''
}
function describeReread(kept: readonly YidaSheetMapping[]) {
  const dropped = droppedYidaRows(kept, rows.value)
  // A persisted edit omits untouched fields. Only two full reads can prove a field is new.
  const added = draft.value?.partial ? 0 : rows.value.filter(row => !kept.some(old => old.target === row.target)).length
  return (dropped.length
    ? `已重新读取表单。${dropped.map(label => `「${label}」`).join('')}已不在表单中或改了类型，原来的对应和选项已清除，其余已保留。`
    : sourceChanged.value ? '已重新读取表单，请核对对应关系。' : '已重新读取表单，已填的对应和选项都已保留。') + (added ? `表单新增 ${added} 个字段，请核对。` : '')
}
const mapping = computed(() => {
  if (!catalog.value) return { issue: '', value: null }
  try { return { issue: '', value: buildTargetMapping(catalog.value, rows.value, props.fields, primary.value) } }
  catch (reason) { return { issue: reason instanceof Error ? reason.message : '请核对字段映射。', value: null } }
})
const saveHint = computed(() => {
  if (versionChanged || autosave.stopped.value) return '请返回列表刷新后核对。'
  if (connection.value?.revoking) return '正在撤销连接，请稍候。'
  if (needsReread.value) return '请重新读取表单，再核对字段。'
  if (!validYidaConnectionName(name.value)) return '请填写有效的目标名称。'
  if (unknownView.value) return '请选择可用的推送范围。'
  if (duplicate.value) return '此表单已登记，请返回列表关联。'
  if (!mapping.value.value) return '请先完成上方的字段对应。'
  if (!target.value && !reviewRef.value) return '请填写人工审核编号。'
  if (!confirmed.value || (!target.value && !register.value)) return '核对后请勾选确认。保存不会发送记录。'
  return ''
})
const maySave = computed(() => !saving.value && !saveHint.value)
watch([name, viewId, enabled, reviewRef, catalog, rows], () => {
  confirmed.value = false; register.value = false; error.value = ''
}, { deep: true, flush: 'sync' })
const lifetime = new AbortController()
onBeforeUnmount(() => lifetime.abort())
const autosave = useYidaTargetEditDraft({
  client: props.client, sheetId: props.sheetId, registrationId: props.registrationId,
  targetRef: props.existing?.targetRef ?? '', restored: props.restored,
  enabled: props.state.setupDraftsEnabled, versionChanged, signal: lifetime.signal,
  update: (key, item) => emit('draft-change', key, item),
  refresh: reason => emit('refresh-required', reason),
  snapshot() {
    const { connectionId, appType, formUuid } = destination.value
    const kept = catalog.value ? rows.value
      : draft.value?.appType === appType && draft.value.formUuid === formUuid ? draft.value.rows : []
    return { name: name.value, viewId: viewId.value, enabled: enabled.value, reviewRef: reviewRef.value,
      connectionId, appType, formUuid, baseVersion,
      rows: kept.filter(row => row.fieldId || row.edited || row.yidaRequired || (primary.value && row.source))
        .map(({ fieldId, source, target, control, optionsText, optionsEdited, formOptions, yidaRequired, selection }) => ({
          fieldId, source, target, control, yidaRequired,
          optionsText: !optionsEdited && optionsText === formOptions?.join('\n') ? '' : optionsText,
          ...(optionsEdited ? { optionsEdited } : {}),
          ...(selection ? { selection: JSON.parse(JSON.stringify(selection)) as typeof selection } : {}),
        })) }
  },
})
const draftStatus = autosave.status
function selectDestination(value: YidaEditDestination, edited: boolean) {
  const previous = destination.value
  if (previous.connectionId === value.connectionId && previous.appType === value.appType && previous.formUuid === value.formUuid) return
  destination.value = value
  if (edited) autosave.changed()
}
watch([name, viewId, enabled, reviewRef], autosave.changed, { flush: 'sync' })
// A form read replaces the array. Only changes inside it are user edits.
watch(rows, (value, old) => { if (value === old) autosave.changed() }, { deep: true, flush: 'sync' })
async function close() {
  if (autosave.syncing()) {
    saving.value = true; emit('busy', true)
    await autosave.flush()
    if (lifetime.signal.aborted) return
    saving.value = false; emit('busy', false)
  }
  if (autosave.unsynced.value && !window.confirm('还有修改未同步，返回列表可能会丢失。确定返回吗？')) return
  emit('close')
}
let registrationUncertain = false
const errorNote = ref<HTMLElement | null>(null)
// The server answers with a closed code only. Each sentence names what the owner can do about that code.
const saveFailures: Readonly<Record<string, string>> = {
  YIDA_OWNER_HTTP_REFRESH_REQUIRED: '请刷新页面后重试。',
  YIDA_SETUP_DRAFT_REFRESH_REQUIRED: '草稿已变，请返回列表刷新核对。',
  [YIDA_MEMBERSHIP_REQUIRED]: '没有保存。' + yidaMembershipMessage.zh,
  YIDA_INITIALIZATION_CONFLICT: '没有保存。当前信息可能与登记此目标时不一致，也可能是配置已在别处改过。请返回列表刷新后核对。',
  YIDA_INITIALIZATION_FORM_READ_REQUIRED: '没有保存。请点「查看连接」重新读取表单字段，核对后再保存。',
  YIDA_SETTING_CHANGED: '没有保存。此配置已被别处修改。请返回列表并刷新，打开最新配置后再改。',
  YIDA_SETTING_EXISTS: '没有保存。本表已有这张宜搭表单的推送配置。请返回列表并刷新，点「编辑」修改。',
  YIDA_SETTING_CONNECTION_CHANGED: '没有保存。所选连接已更新，请点「查看连接」重新读取表单。',
  YIDA_SETTING_TARGET_MISMATCH: '没有保存。目标与登记信息不一致。请刷新列表，核对应用和表单。',
  YIDA_INITIALIZATION_CONNECTION_REVOKED: '没有保存。所选的宜搭连接已停用或已被删除，请点「查看连接」换一个可用的连接。',
  YIDA_INITIALIZATION_APP_MISMATCH: '没有保存。所选连接属于另一个宜搭应用，请点「查看连接」选择此表单所在应用的连接。',
  YIDA_INITIALIZATION_ENCRYPTION_NOT_READY: '没有保存。服务器的凭据加密配置未就绪，请联系实施人员检查配置后再试。',
  YIDA_INITIALIZATION_INPUT: '没有保存。有字段对应或选项不符合要求，请核对必填项、字段类型和宜搭选项。',
  YIDA_OWNER_HTTP_INPUT: '没有保存。有字段对应或选项不符合要求，请核对必填项、字段类型和宜搭选项。',
  YIDA_CONNECTION_TEST_DISABLED: '没有保存。保存连接、测试连接或读取表单字段的开关未开启，请联系平台管理员。',
}
// Only the product form also seals which fields identify a record.
const primaryMismatch = '没有保存。请核对登记的产品资料表和项目号、图号等关键字段的对应。'

type Saved = { setting: YidaTargetSetting; review: boolean }
async function saveSetting(input: YidaTargetSave, directory: YidaTargetCatalog, signal: AbortSignal): Promise<Saved | undefined> {
  try {
    return { setting: await props.client.saveSetting(input, signal), review: false }
  } catch (reason) {
    if (signal.aborted || !(reason instanceof YidaOwnerClientError)
      || (reason.code !== 'YIDA_INITIALIZATION_FORM_READ_REQUIRED' && reason.reason !== 'YIDA_SETTING_CONNECTION_CHANGED')) throw reason
  }

  rereading.value = true
  let current: YidaTargetCatalog | null = null
  try {
    current = await connection.value?.rereadForSave(directory, signal) ?? null
  } catch (reason) {
    if (reason instanceof YidaInitializationClientError) {
      const { code } = reason
      if (code.endsWith('_APP_MISMATCH')) throw new YidaOwnerClientError('YIDA_INITIALIZATION_APP_MISMATCH')
      if (code.endsWith('_INPUT')) throw new YidaOwnerClientError('YIDA_INITIALIZATION_INPUT')
      if (code.endsWith('_DENIED') || code === YIDA_MEMBERSHIP_REQUIRED || code === 'UNAUTHORIZED'
        || code.endsWith('_SESSION_CHANGED')) throw new YidaOwnerClientError(code)
    }
    // Other read failures can still save the already validated content disabled.
  } finally { rereading.value = false }
  if (signal.aborted) return

  const changes = current ? changedYidaFields(directory, current, rows.value) : []
  const refreshed = current ? targetMappingRows(current, props.fields, primary.value, undefined, rows.value) : []
  let retry: YidaTargetSave = { ...input, reread: changes.length ? 'changed' : 'failed' }
  if (current && !changes.length) {
    // Refresh the full catalog, including optional unmapped fields. Never auto-match new fields.
    try { retry = { ...input, ...buildTargetMapping(current, refreshed, props.fields, primary.value), reread: 'retry' } }
    catch { /* A new catalog outside the mapping limits still permits storing the original disabled. */ }
  }
  const changedNote = '已重新读取表单。' + changes.join('，') + '。'
  const saved = await props.client.saveSetting(retry, signal).catch((reason: unknown) => {
    // This read replaced the server evidence even if the write failed. Never reuse the
    // confirmation for the old fields. Keep all typed rows visible until a manual re-read.
    if (!signal.aborted && changes.length) {
      confirmed.value = false
      needsReread.value = true
      showConnection.value = true
      rereadNote.value = changedNote + '仍显示原来的对应，请重新读取表单后核对。'
    }
    throw reason
  })
  if (signal.aborted) return
  if (current && changes.length) {
    // Only a successful save may replace typed rows. A version conflict leaves the whole editor intact.
    catalog.value = current
    rows.value = refreshed
    rereadNote.value = changedNote + '仍适用的对应和选项已保留，请重新确认。'
    return { setting: saved, review: true }
  }
  return { setting: saved, review: false }
}

async function save() {
  const data = mapping.value.value, directory = catalog.value
  if (!maySave.value || !data || !directory) return
  const { signal } = lifetime
  saving.value = true; emit('busy', true); error.value = ''
  let result: Saved | undefined
  try {
    if (props.state.setupDraftsEnabled && !await autosave.flush()) return
    const { connectionId } = directory
    if (!target.value) {
      if (registrationUncertain && !props.state.setupDraftsEnabled) {
        const latest = await props.client.targets(signal)
        if (signal.aborted) return
        emit('registered', latest)
        target.value = latest.find(t => t.appType === directory.appType && t.formUuid === directory.formUuid)
      }
      if (!target.value) {
        registrationUncertain = true
        const created = await props.client.registerTarget({ commandId: randomUuid(), connectionId, reviewRef: reviewRef.value,
          config: data.config, ...(props.state.setupDraftsEnabled ? { sheetId: props.sheetId, ...autosave.observed() } : {}) }, signal)
        if (signal.aborted) return
        target.value = created.target
        autosave.registered(created.target.targetRef)
        emit('registered', created.targets)
      }
    }
    result = await saveSetting({
      sheetId: props.sheetId, targetRef: target.value.targetRef, expectedVersion: baseVersion, ...autosave.observed(),
      name: name.value, enabled: enabled.value, connectionId, ...data, confirmRequired: true,
      ...(viewId.value ? { viewId: viewId.value } : {}),
    }, directory, signal)
  } catch (reason) {
    if (signal.aborted) return
    const refusal: { code: string; reason?: string } = reason instanceof YidaOwnerClientError ? reason : { code: '' }
    const code = refusal.reason ?? refusal.code
    if (code.endsWith('_REFRESH_REQUIRED') || code === 'YIDA_SETTING_CHANGED' || code === 'YIDA_SETTING_EXISTS') {
      autosave.stop('conflict')
    } else if (!Object.hasOwn(saveFailures, code) && !code.endsWith('_DENIED') && code !== 'YIDA_SETTING_TARGET_MISMATCH') {
      autosave.stop('unknown')
    }
    error.value = code === 'YIDA_SETTING_TARGET_MISMATCH' && primary.value ? primaryMismatch
      : Object.hasOwn(saveFailures, code) ? saveFailures[code]
        : code.endsWith('_DENIED') ? '没有保存此配置的权限，请联系管理员。'
          : !target.value ? '未确认登记结果。请刷新目标列表核对后再操作。'
          : '未确认配置保存结果。请刷新列表核对，必要时重新读表。已登记的目标无需再次登记。'
    void nextTick(() => {
      errorNote.value?.scrollIntoView?.({ block: 'center' })
      errorNote.value?.focus({ preventScroll: true })
    })
  } finally {
    if (!signal.aborted) { saving.value = false; emit('busy', false) }
  }
  // Last, because the host closes this editor on it: an unmounted editor can no longer report that it is done.
  if (result && !signal.aborted) {
    autosave.committed()
    baseVersion = result.setting.version
    emit('saved', result.setting, result.review)
  }
}
</script>

<style scoped>
.target-edit { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.target-edit p { margin: 0; }
.target-edit header, .target-edit__info, .target-edit__check, .target-edit__destination, .target-edit__actions {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
}
.target-edit header, .target-edit__destination { justify-content: space-between; }
.target-edit header strong { font-size: 16px; }
.target-edit__info label { display: flex; align-items: center; gap: 8px; min-width: 0; white-space: nowrap; }
.target-edit__info label:not(:last-child) { flex: 1 1 235px; }
.target-edit__info select, .target-edit__info input:not([type="checkbox"]) { flex: 1; width: 0; }
.target-edit__destination { padding: 8px 12px; border-radius: 8px; background: var(--ms-bg-page); font-size: 13px; }
.target-edit__checks { display: grid; gap: 8px; }
.target-edit__check { flex-wrap: nowrap; align-items: flex-start; gap: 7px; }
.target-edit__check input { transform: translateY(2px); }
.target-edit__actions { border-top: 1px solid var(--ms-border-light); padding-top: 12px; justify-content: flex-end; }
.target-edit small { color: var(--ms-text-2); font-size: 13px; }
.target-edit__actions small { margin-right: auto; }
.target-edit__error { padding: 10px 12px; border: 1px solid currentColor; border-radius: 8px; line-height: 1.6; }
</style>
