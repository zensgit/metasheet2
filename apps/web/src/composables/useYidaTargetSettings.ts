import { computed, ref, shallowRef } from 'vue'
import { createYidaInitializationClient, type YidaInitializationState } from '../services/integration/yidaInitialization'
import { createYidaOwnerClient, YidaOwnerClientError, type YidaEditDraft, type YidaOwnerClient, type YidaOwnerTarget } from '../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../services/integration/yidaTargetSettings'
import type { MetaField } from '../multitable/types'

/** Why this page may or may not configure the sheet's YiDa targets. Display only: the server re-checks every request. */
export type YidaSettingsAccess = 'idle' | 'checking' | 'setup-required' | 'multi-target-off' | 'ready'
  | 'not-owner' | 'sheet-denied' | 'session-changed' | 'unavailable'

export interface YidaTargetSettingsOptions {
  sheetId: () => string
  /** All columns of the sheet. Which of them this account may use comes with the list, see `columns`. */
  fields: () => readonly MetaField[]
  /** False once the host has closed: a late list reply is then ignored. */
  active: () => boolean
  /** Other work of the host (a running delivery) that must finish before the list may change. */
  blocked?: () => boolean
  /** The access ended. A server refusal passes its code, a session or scope change passes none. */
  onInvalidated?: (code?: string) => void
  onListLoaded?: (settings: readonly YidaTargetSetting[]) => void
  onListLost?: () => void
  onSaved?: (setting: YidaTargetSetting) => void
}

/** The three server switches that adding or changing a mapping needs. Listing and enabling work without them. */
const editSwitches = [
  { key: 'savedConnectionsEnabled', zh: '保存及复用连接', en: 'saved connections' },
  { key: 'connectionTestEnabled', zh: '测试连接', en: 'connection test' },
  { key: 'formFieldsReadEnabled', zh: '读取表单字段', en: 'form field reading' },
] as const

/** Configuration of one sheet's YiDa targets, never a delivery. One instance is one lifetime: once its access has
 * ended it stays closed, and trying again takes a new instance. start() only checks access, the host then calls load(). */
export function useYidaTargetSettings(options: YidaTargetSettingsOptions) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const access = ref<YidaSettingsAccess>('idle')
  const state = shallowRef<YidaInitializationState>(), client = shallowRef<YidaOwnerClient>()
  const targets = shallowRef<readonly YidaOwnerTarget[]>([]), settings = shallowRef<readonly YidaTargetSetting[]>([])
  const editing = shallowRef<{ target?: YidaOwnerTarget; setting?: YidaTargetSetting; draft?: YidaEditDraft } | null>(null)
  const editDrafts = shallowRef<YidaEditDraft[]>([])
  const draftWarning = ref('')
  const draftsUnavailable = ref(false)
  const columnIds = shallowRef<ReadonlySet<string>>(new Set())
  /** A view may hide a column that a form needs, so what the current view shows does not decide. */
  const columns = computed(() => options.fields().filter(field => columnIds.value.has(field.id)))
  const loaded = ref(false), busy = ref(false), error = ref(''), notice = ref('')
  const blocked = computed(() => busy.value || !!options.blocked?.())
  // Reading the list clears `loaded` first, so busy with a loaded list is always a write in flight.
  const saving = computed(() => busy.value && loaded.value)
  const missingEditSwitches = computed(() => editSwitches.filter(({ key }) => !state.value?.[key]))
  const canEdit = computed(() => !!state.value && !missingEditSwitches.value.length)
  const entries = computed(() => targets.value.map(target => ({ target, setting: settings.value.find(s => s.targetRef === target.targetRef) })))
  const enabledEntries = computed(() => entries.value.flatMap(({ target, setting }) => setting?.enabled ? [{ target, setting }] : []))

  let initialization: ReturnType<typeof createYidaInitializationClient> | undefined
  function end(reason: YidaSettingsAccess) {
    if (signal.aborted) return
    access.value = reason
    lifetime.abort()
    initialization?.dispose(); client.value?.dispose()
    state.value = undefined; client.value = undefined
    editing.value = null; targets.value = []; settings.value = []; columnIds.value = new Set()
    editDrafts.value = []; draftWarning.value = ''; draftsUnavailable.value = false
    loaded.value = false; busy.value = false; error.value = ''; notice.value = ''
  }
  // The clients end the session on a refusal BEFORE the caller's catch runs, and the server uses one code for the owner
  // and for the sheet. Status and target list only prove the owner. What follows them on this client is about the sheet.
  let ownerProven = false
  const refused = (): YidaSettingsAccess => ownerProven ? 'sheet-denied' : 'not-owner'
  function invalidated(code: string | undefined, denied: YidaSettingsAccess) {
    end(code?.endsWith('_DENIED') ? denied : 'session-changed')
    options.onInvalidated?.(code)
  }
  async function start() {
    if (access.value !== 'idle' || signal.aborted) return
    access.value = 'checking'
    try {
      // Setup status and saved connections never look at a sheet.
      initialization = createYidaInitializationClient({ onInvalidated: code => invalidated(code, 'not-owner') })
      const observed = await initialization.observe(signal)
      if (signal.aborted) return
      if (observed.status !== 'initialized') { end('setup-required'); return }
      if (!observed.multiTargetEnabled) { end('multi-target-off'); return }
      client.value = createYidaOwnerClient({ onInvalidated: code => invalidated(code, refused()) })
      state.value = observed
      access.value = 'ready'
    } catch { end('unavailable') }
  }
  /** For the connection picker: the one captured session, or an error once it has ended. */
  function sessionClient() {
    if (!initialization || signal.aborted) throw new Error('Session changed')
    initialization.assertCurrentSession()
    return initialization
  }
  async function load() {
    if (!client.value || blocked.value) return
    busy.value = true; loaded.value = false; error.value = ''; notice.value = ''
    editDrafts.value = []; draftWarning.value = ''; draftsUnavailable.value = false
    ownerProven = false
    try {
      const list = await client.value.targets(signal)
      if (signal.aborted || !options.active()) return
      ownerProven = true
      const { settings: configured, columnIds: readable } = await client.value.listSettings(options.sheetId(), signal)
      if (signal.aborted || !options.active()) return
      if (configured.some(s => !list.some(t => t.targetRef === s.targetRef && t.appType === s.config.target.appType
        && t.formUuid === s.config.target.formUuid))) throw new Error()
      if (state.value?.setupDraftsEnabled && canEdit.value) {
        try {
          const items = await client.value.listEditDrafts(options.sheetId(), signal)
          if (signal.aborted || !options.active()) return
          editDrafts.value = items
        } catch {
          if (signal.aborted || !options.active()) return
          draftsUnavailable.value = true
          draftWarning.value = '无法读取草稿，这次不会自动保存。可以继续填写并正式保存配置。'
        }
      }
      targets.value = list; settings.value = configured; columnIds.value = readable
      options.onListLoaded?.(configured)
      loaded.value = true
      access.value = 'ready'
    } catch (reason) {
      if (signal.aborted) return
      const code = reason instanceof YidaOwnerClientError ? reason.code : ''
      access.value = code === 'NOT_FOUND' ? 'multi-target-off' : code.endsWith('_DENIED') ? refused() : 'unavailable'
      targets.value = []; settings.value = []; columnIds.value = new Set()
      options.onListLost?.()
      error.value = '无法读取本表的宜搭目标，请检查备料表的读取与导出权限、目标登记和多目标开关。'
    } finally { busy.value = false }
  }
  function edit(target?: YidaOwnerTarget, setting?: YidaTargetSetting) {
    if (blocked.value || !loaded.value || !canEdit.value) return
    const pending = editDrafts.value.find(item => item.targetRef === (target?.targetRef ?? ''))
      ?? editDrafts.value.find(item => item.draft.registeredTargetRef === target?.targetRef)
    if (pending) { resume(pending); return }
    editing.value = { target, setting }; notice.value = ''; error.value = ''
  }
  function resume(item: YidaEditDraft) {
    if (blocked.value || !loaded.value || !canEdit.value || !editDrafts.value.includes(item)) return
    const targetRef = item.targetRef || item.draft.registeredTargetRef
    // Registration may have committed just before the browser closed. The list is authoritative.
    const target = targets.value.find(t => targetRef ? t.targetRef === targetRef
      : t.slot > 1 && t.appType === item.draft.appType && t.formUuid === item.draft.formUuid)
    if (targetRef && !target) { error.value = '草稿对应的目标不可用，请刷新列表。'; return }
    const setting = settings.value.find(s => s.targetRef === target?.targetRef)
    editing.value = { target, setting, draft: item }; notice.value = ''; error.value = ''
  }
  function updateDraft(targetRef: string, item?: YidaEditDraft) {
    if (signal.aborted) return
    editDrafts.value = editDrafts.value.filter(row => row.targetRef !== targetRef)
    if (item) editDrafts.value = [...editDrafts.value, item]
  }
  async function discard(item: YidaEditDraft) {
    if (!client.value || blocked.value || !editDrafts.value.includes(item)) return
    busy.value = true
    try {
      await client.value.discardEditDraft({ sheetId: options.sheetId(), targetRef: item.targetRef, expectedVersion: item.version }, signal)
      updateDraft(item.targetRef)
      if (!signal.aborted) { notice.value = '已丢弃草稿。'; draftWarning.value = '' }
    } catch (reason) {
      if (signal.aborted) return
      draftWarning.value = reason instanceof YidaOwnerClientError && reason.code === 'YIDA_SETUP_DRAFT_CONFLICT'
        ? '另一窗口已更新草稿，请刷新列表后核对。' : '未能丢弃草稿，请刷新列表后重试。'
    } finally { busy.value = false }
  }
  function saved(setting: YidaTargetSetting) {
    settings.value = [...settings.value.filter(s => s.targetRef !== setting.targetRef), setting]
    options.onSaved?.(setting)
    editing.value = null; notice.value = `已保存「${setting.name}」的配置，未发送数据。`
  }
  async function toggle(setting: YidaTargetSetting) {
    if (!client.value || blocked.value) return
    busy.value = true; error.value = ''; notice.value = ''
    try {
      const next = await client.value.setSettingState({ sheetId: options.sheetId(), targetRef: setting.targetRef,
        expectedVersion: setting.version, enabled: !setting.enabled }, signal)
      if (!signal.aborted) saved(next)
    } catch (reason) {
      if (signal.aborted) return
      loaded.value = false
      error.value = reason instanceof YidaOwnerClientError && reason.code.endsWith('_CONFLICT')
        ? '配置已在其他页面修改，请刷新列表。' : '未确认启停结果，请刷新列表核对。'
    } finally { busy.value = false }
  }
  return {
    editDrafts, draftWarning, draftsUnavailable, resume, updateDraft, discard,
    access, state, client, sessionClient, signal, targets, settings, columns, entries, enabledEntries, loaded, busy, blocked, saving,
    error, notice, canEdit, missingEditSwitches, editing, start, load, edit, saved, toggle, dispose: () => end('idle'),
  }
}
export type YidaTargetSettingsController = ReturnType<typeof useYidaTargetSettings>
