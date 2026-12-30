import { computed, ref, shallowRef, watch } from 'vue'
import { createYidaInitializationClient, type YidaInitializationState } from '../services/integration/yidaInitialization'
import { yidaRotationFailure } from '../services/integration/yidaCredentialRotation'
import { YIDA_MEMBERSHIP_REQUIRED, yidaMembershipMessage } from '../services/integration/yidaOwnerActivity'
import { createYidaOwnerClient, YidaOwnerClientError, type YidaEditDraft, type YidaOwnerClient, type YidaOwnerTarget } from '../services/integration/yidaOwner'
import { yidaClosedReasons, type YidaTargetSetting } from '../services/integration/yidaTargetSettings'
import type { MetaField } from '../multitable/types'

/** Why this page may or may not configure the sheet's YiDa targets. Display only: the server re-checks every request. */
export type YidaSettingsAccess = 'idle' | 'checking' | 'setup-required' | 'multi-target-off' | 'ready'
  | 'not-owner' | 'membership-required' | 'sheet-denied' | 'session-changed' | 'unavailable'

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
  onRotated?: (targetRef: string) => void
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
  const ownerRoleEnabled = ref(false)
  const state = shallowRef<YidaInitializationState>(), client = shallowRef<YidaOwnerClient>()
  const targets = shallowRef<readonly YidaOwnerTarget[]>([]), settings = shallowRef<readonly YidaTargetSetting[]>([])
  const editing = shallowRef<{ target?: YidaOwnerTarget; setting?: YidaTargetSetting; draft?: YidaEditDraft } | null>(null)
  const editDrafts = shallowRef<YidaEditDraft[]>([])
  const registrationId = ref('')
  const draftIssue = ref<'read' | 'conflict' | 'unknown'>()
  // Keep the generation the owner saw, including on a retry. Never take it from a later list.
  const rotating = shallowRef<YidaOwnerTarget | null>(null)
  const rotationNotice = shallowRef<readonly [string, string]>()
  let refreshingAfterRotation = false
  const columnIds = shallowRef<ReadonlySet<string>>(new Set())
  /** A view may hide a column that a form needs, so what the current view shows does not decide. */
  const columns = computed(() => options.fields().filter(field => columnIds.value.has(field.id)))
  const loaded = ref(false), busy = ref(false), error = ref(''), notice = ref('')
  const blocked = computed(() => busy.value || !!options.blocked?.())
  const reading = ref(false)
  const saving = computed(() => busy.value && !reading.value)
  const missingEditSwitches = computed(() => editSwitches.filter(({ key }) => !state.value?.[key]))
  const canEdit = computed(() => !!state.value && !missingEditSwitches.value.length)
  const entries = computed(() => targets.value.map(target => ({ target, setting: settings.value.find(s => s.targetRef === target.targetRef) })))
  const enabledEntries = computed(() => entries.value.flatMap(({ target, setting }) =>
    setting?.enabled && !setting.closedReason ? [{ target, setting }] : []))

  let initialization: ReturnType<typeof createYidaInitializationClient> | undefined
  function end(reason: YidaSettingsAccess) {
    if (signal.aborted) return
    access.value = reason
    if (reason !== 'setup-required' && reason !== 'multi-target-off') ownerRoleEnabled.value = false
    lifetime.abort()
    initialization?.dispose(); client.value?.dispose()
    state.value = undefined; client.value = undefined
    editDrafts.value = []; registrationId.value = ''; draftIssue.value = undefined
    editing.value = null; rotating.value = null; targets.value = []; settings.value = []; columnIds.value = new Set()
    loaded.value = false; busy.value = false; error.value = ''; notice.value = ''
  }
  // The clients normally end the session on a refusal before the caller's catch runs. One code covers the owner
  // and the sheet. Status and target list only prove the owner. What follows them on this client is about the sheet.
  let ownerProven = false
  const refused = (): YidaSettingsAccess => ownerProven ? 'sheet-denied' : 'not-owner'
  // Keep only this editor open on a denied write. Never return to a stale list after that
  // refusal unless a later save passed authorization. Session changes still close immediately.
  let editorRefusal: string | undefined
  function retainEditor(code: string) {
    if (!saving.value || !editing.value) return false
    editorRefusal = code
    return true
  }
  watch(editing, value => {
    if (!value && editorRefusal && !signal.aborted) invalidated(editorRefusal, refused())
  }, { flush: 'sync' })
  function membershipRequired() {
    if (refreshingAfterRotation) rotationNotice.value = [
      '凭据已更换，但无法刷新列表。' + yidaMembershipMessage.zh,
      'Credentials changed, but list access was denied. ' + yidaMembershipMessage.en,
    ]
    // Activity can outlive the settings client while setup or multiple targets are off.
    if (signal.aborted && ownerRoleEnabled.value) access.value = 'membership-required'
    else end('membership-required')
    options.onInvalidated?.(YIDA_MEMBERSHIP_REQUIRED)
  }
  function invalidated(code: string | undefined, denied: YidaSettingsAccess) {
    // Denials unmount the dialog before its catch can run. A failed refresh must not
    // make a confirmed change look like a failed submission.
    if (code === YIDA_MEMBERSHIP_REQUIRED) return membershipRequired()
    if (code && refreshingAfterRotation) {
      rotationNotice.value = [
        '凭据已更换，但无权刷新列表。请用登记的负责人账号重新登录核对。对账如有中断，先重新完成对账，再只推一行到宜搭核对。',
        'Credentials changed, but list access was denied. Sign in as the registered owner to check. Restart and finish any interrupted reconciliation, then push one row and check it in YiDa.',
      ]
    } else if (rotating.value && code) rotationNotice.value = yidaRotationFailure(code)
    end(code?.endsWith('_DENIED') ? denied : 'session-changed')
    options.onInvalidated?.(code)
  }
  async function readStatus() {
    const observed = await sessionClient().observe(signal)
    if (signal.aborted) return
    ownerRoleEnabled.value = observed.ownerRoleEnabled === true
    if (observed.status !== 'initialized' || !observed.multiTargetEnabled) {
      // A switch change during the refresh must not dismiss the confirmed receipt.
      if (refreshingAfterRotation) throw new Error('Target list unavailable')
      end(observed.status !== 'initialized' ? 'setup-required' : 'multi-target-off')
      return
    }
    state.value = observed
  }
  async function start() {
    if (access.value !== 'idle' || signal.aborted) return
    access.value = 'checking'
    try {
      // Setup status and saved connections never look at a sheet.
      initialization = createYidaInitializationClient({ onInvalidated: code => invalidated(code, 'not-owner'), retainEditor })
      await readStatus()
      if (signal.aborted) return
      client.value = createYidaOwnerClient({ onInvalidated: code => invalidated(code, refused()), retainEditor })
      access.value = 'ready'
    } catch { end('unavailable') }
  }
  /** For the connection picker: the one captured session, or an error once it has ended. */
  function sessionClient() {
    if (!initialization || signal.aborted) throw new Error('Session changed')
    initialization.assertCurrentSession()
    return initialization
  }
  async function readDrafts() {
    editDrafts.value = []; registrationId.value = ''; draftIssue.value = undefined
    if (!state.value?.setupDraftsEnabled || !canEdit.value || !client.value) return
    try {
      const list = await client.value.listEditDrafts(options.sheetId(), signal)
      if (!signal.aborted && options.active()) {
        registrationId.value = list.registrationId
        editDrafts.value = list.drafts
      }
    } catch {
      if (!signal.aborted && options.active()) draftIssue.value = 'read'
    }
  }
  // The project has just read status on entry. The sheet menu already has the list,
  // but its status may date back to page mount. A refresh needs both.
  async function load(scope: 'list' | 'status' | 'both' | 'menu' = 'list') {
    if (!client.value || blocked.value) return
    // Checking the switches alone must not discard a preview when moving from push to settings.
    if (scope !== 'status') loaded.value = false
    reading.value = true; busy.value = true; error.value = ''; notice.value = ''
    try {
      if (scope !== 'list' && scope !== 'menu') {
        await readStatus()
        if (signal.aborted || !options.active()) return
        if (scope === 'status') return await readDrafts()
      }
      ownerProven = false
      const list = await client.value.targets(signal)
      if (signal.aborted || !options.active()) return
      ownerProven = true
      const { settings: configured, columnIds: readable } = await client.value.listSettings(options.sheetId(), signal)
      if (signal.aborted || !options.active()) return
      if (configured.some(s => !list.some(t => t.targetRef === s.targetRef && t.appType === s.config.target.appType
        && t.formUuid === s.config.target.formUuid))) throw new Error()
      if (scope !== 'menu') await readDrafts()
      if (signal.aborted || !options.active()) return
      targets.value = list; settings.value = configured; columnIds.value = readable
      options.onListLoaded?.(configured)
      loaded.value = true
      access.value = 'ready'
    } catch (reason) {
      if (signal.aborted) return
      const code = reason instanceof YidaOwnerClientError ? reason.code : ''
      access.value = code === 'NOT_FOUND' ? 'multi-target-off' : code.endsWith('_DENIED') ? refused() : 'unavailable'
      loaded.value = false; targets.value = []; settings.value = []; columnIds.value = new Set()
      options.onListLost?.()
      error.value = '无法读取本表的宜搭目标，请检查备料表的读取与导出权限、目标登记和多目标开关。'
    } finally { busy.value = false; reading.value = false }
  }
  function edit(target?: YidaOwnerTarget, setting?: YidaTargetSetting) {
    if (blocked.value || !loaded.value || !canEdit.value || draftIssue.value) return
    const draft = editDrafts.value.find(item => item.targetRef === (target?.targetRef ?? ''))
    editing.value = { target, setting, draft }; notice.value = ''; error.value = ''
  }
  function resume(item: YidaEditDraft) {
    if (!editDrafts.value.includes(item)) return
    const target = targets.value.find(t => t.targetRef === item.targetRef)
    if (item.targetRef && !target) { draftIssue.value = 'conflict'; return }
    edit(target, settings.value.find(s => s.targetRef === item.targetRef))
  }
  function updateDraft(key: string, item?: YidaEditDraft) {
    if (signal.aborted) return
    const remaining = editDrafts.value.filter(row => row.targetRef !== key)
    editDrafts.value = item ? [...remaining, item] : remaining
  }
  async function discard(item: YidaEditDraft) {
    if (!client.value || blocked.value || draftIssue.value || !editDrafts.value.includes(item)) return
    busy.value = true; notice.value = ''
    try {
      await client.value.discardEditDraft({ sheetId: options.sheetId(), registrationId: registrationId.value,
        targetRef: item.targetRef, expectedVersion: item.version }, signal)
      updateDraft(item.targetRef)
    } catch (reason) {
      if (!signal.aborted) draftIssue.value = reason instanceof YidaOwnerClientError
        && (reason.code === 'YIDA_SETUP_DRAFT_CONFLICT' || reason.code.endsWith('_REFRESH_REQUIRED'))
        ? 'conflict' : 'unknown'
    } finally { busy.value = false }
  }
  function rotate(target: YidaOwnerTarget) {
    if (rotating.value || editing.value || blocked.value || !loaded.value || !state.value?.credentialRotationEnabled || !canEdit.value
      || target.credentialUnavailable || !targets.value.includes(target)) return
    rotating.value = target; notice.value = ''; error.value = ''
  }
  async function rotated() {
    if (!rotating.value || signal.aborted) return
    busy.value = false
    options.onRotated?.(rotating.value.targetRef)
    refreshingAfterRotation = true
    try { await load('both') } finally { refreshingAfterRotation = false }
  }
  function saved(setting: YidaTargetSetting, review = false) {
    editorRefusal = undefined
    const previous = settings.value.find(s => s.targetRef === setting.targetRef)
    settings.value = [...settings.value.filter(s => s !== previous), setting]
    options.onSaved?.(setting)
    // A changed form has already been saved disabled. Reuse that version when the person confirms the remaining rows.
    editing.value = review && setting.closedReason
      ? { setting, target: targets.value.find(t => t.targetRef === setting.targetRef) } : null
    if (setting.closedReason) {
      const reason = review && setting.closedReason === 'FORM_READ_REQUIRED'
        ? '表单字段已变，请核对后重新保存。' : yidaClosedReasons[setting.closedReason]
      notice.value = '已保存，暂未启用。' + (previous?.enabled ? '原配置已停用。' : '') + reason
    } else {
      notice.value = setting.notice === 'CREDENTIAL_MISMATCH' ? '已保存。所选连接与登记目标的凭据不同，推送仍使用登记目标的凭据。'
        : `已保存「${setting.name}」的配置，未发送数据。`
    }
  }
  async function toggle(setting: YidaTargetSetting) {
    if (!client.value || blocked.value || setting.closedReason || targets.value.some(t => t.targetRef === setting.targetRef && t.credentialUnavailable)) return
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
    access, state, client, sessionClient, signal, ownerRoleEnabled, targets, settings, columns, entries, enabledEntries, loaded, busy, blocked, saving,
    error, notice, canEdit, missingEditSwitches, editing, rotating, rotationNotice, rotate, rotated,
    editDrafts, registrationId, draftIssue, updateDraft, resume, discard,
    start, load, edit, saved, toggle, membershipRequired, dispose: () => end('idle'),
  }
}
export type YidaTargetSettingsController = ReturnType<typeof useYidaTargetSettings>
