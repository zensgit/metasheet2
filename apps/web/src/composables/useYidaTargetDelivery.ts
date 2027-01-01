import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef, watch, watchEffect, type ComputedRef } from 'vue'
import { buildYidaStaticPlan, type YidaStaticRowIssue } from '../../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { randomUuid } from '../utils/uuid'
import { YIDA_APPROVER_REQUIRED, YIDA_PREVIEW_STALE, YidaOwnerClientError, type YidaOwnerApproval, type YidaOwnerApprovalInput, type YidaOwnerClient,
  type YidaOwnerObservation, type YidaOwnerPreview } from '../services/integration/yidaOwner'
import type { YidaTargetSetting } from '../services/integration/yidaTargetSettings'

type Exclusion = 'filtered' | 'duplicate' | 'denied' | 'review'
/** Which of the rows after a sent one could run into the same trouble. */
type Reach = 'none' | 'target' | 'all'
export interface YidaDelivery {
  readonly key: string
  readonly setting: YidaTargetSetting
  readonly recordId: string
  readonly label: string
  readonly round: number
  preview?: YidaOwnerPreview
  hideContent?: boolean
  excluded?: Exclusion
  blockedByHistory?: boolean
  selected?: boolean
  checked?: boolean
  confirmation?: YidaOwnerApprovalInput
  authorizing?: boolean
  approvalUnknown?: boolean
  grant?: YidaOwnerApproval
  observed?: YidaOwnerObservation
  submitted?: boolean
  retryChecked?: boolean
  retrySubmissionId?: string
  retryNeedsObservation?: boolean
  uncertain?: boolean
  error?: string | ComputedRef<string>
}

// An unavailable cell is distinct from a visible cell with no value. The note says why the table may look different.
export type YidaCellLookup = (recordId: string, fieldId: string) => { name: string; value: unknown; note?: string } | undefined

interface DeliveryProps {
  client: YidaOwnerClient
  settings: readonly YidaTargetSetting[]
  selectedIds: readonly string[]
  labels: Readonly<Record<string, string>>
  readCell?: YidaCellLookup
}

export function deliverySize(items: readonly YidaDelivery[]) {
  const rows = new Set(items.map(i => i.recordId)).size
  const targets = new Set(items.map(i => i.setting.targetRef)).size
  return `${rows} 行 · ${targets} 个目标 · ${items.length} 项`
}

// The server answers these only while drafting, after reading the row with the user's current rights.
// The user has to correct that row, so its name stays.
const rowDataErrors: Readonly<Record<string, string>> = {
  YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED: '来源值没有对应的宜搭选项，请补充对应关系或修改备料表中的值。除查重用的项目号外，也可在目标设置中改用「原样写入」。已选原样写入时，请检查长度和特殊字符。看不出是哪一列时，请先刷新页面。',
  YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY: '有必填的字段在备料表中是空的，请填写后重新预览。看不出是哪一列时，请先刷新页面，并检查当前视图里隐藏的列。',
}

function rowDataMessage(item: YidaDelivery, code: string, readCell?: YidaCellLookup) {
  if (!readCell || item.hideContent || item.preview) return
  const { config, columns } = item.setting
  const row: Record<string, unknown> = {}
  const names = new Map<string, string>()
  for (const { fieldId, source } of columns) {
    const cell = readCell(item.recordId, fieldId)
    if (!cell?.name) continue
    names.set(source, `「${cell.name}」${cell.note ? `（${cell.note}）` : ''}`)
    row[source] = cell.value ?? null
  }
  if (!names.size) return
  let issues: YidaStaticRowIssue[]
  try { issues = buildYidaStaticPlan({ config, rows: [row] }).rows[0].issues } catch { return }
  const empty = code === 'YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY'
  // The planner also sees omitted, unreadable columns as missing. Only name cells we could read.
  const matches = [...names].filter(([source]) => issues.some(issue => {
    if (!issue.fields?.some(field => field.source === source)) return false
    if (!empty) return issue.code === 'FIELD_OPTION_INVALID'
    return issue.code === 'FIELD_REQUIRED' || (issue.code === 'KEY_MISSING' && !config.emptyKeyFields.includes(source))
  }))
  if (!matches.length) return
  if (!empty) {
    const raw = matches.find(([source]) => {
      const target = config.fieldMap.find(entry => entry.source === source)?.target
      return config.fieldCatalog.find(field => field.id === target)?.selection?.mode === 'raw'
    })
    if (raw) return `从当前页面的数据看，${raw[1]}的值无法原样写入。请检查是否超过 128 个字符、首尾有空格或含控制字符，修改后重新预览。`
  }
  const list = matches.slice(0, 3).map(([source, name]) => {
    if (empty) return name
    const value = String(row[source])
    const chars = Array.from(value)
    return `${name}的值「${chars.slice(0, 40).join('')}${chars.length > 40 ? '…' : ''}」${value === value.trim() ? '' : '（首尾有空格）'}`
  }).join(empty ? '' : '、')
  const subject = `从当前页面的数据看，${list}${matches.length > 3 ? `等 ${matches.length} 列` : ''}`
  return empty
    ? `${subject}是空的，推送到这个目标时${matches.length > 1 ? '都' : ''}不能为空。请填写后重新预览。如果表里已经填了，请先刷新页面。`
    : `${subject}没有对应的宜搭选项。请在目标设置中补充对应关系，或修改备料表中的值后重新预览。除查重用的项目号外，也可改用「原样写入」。如果这一行刚更新过，请先刷新页面。`
}

function markFailure(item: YidaDelivery, error: unknown, props: DeliveryProps) {
  const code = error instanceof YidaOwnerClientError ? error.code : ''
  // A lost read permission can also surface as a conflict or a masked submission
  // failure. A later grant lookup only proves metadata, never source readability.
  if (!rowDataErrors[code]) item.hideContent = true
  item.selected = false
  item.excluded = 'review'
  if (code === 'YIDA_SEND_APPROVAL_APPROVER_MISMATCH') {
    item.uncertain = false
    item.excluded = 'denied'
    item.error = YIDA_APPROVER_REQUIRED
  } else if (code === 'YIDA_SEND_APPROVAL_PREVIEW_STALE') {
    item.confirmation = undefined
    item.error = YIDA_PREVIEW_STALE
  } else if (code.endsWith('_DENIED')) {
    item.excluded = 'denied'
    item.error = '无权访问此项或来源已不可用，请核对权限并重新预览。'
  } else if (code.endsWith('_IDENTITY_RESERVED')) {
    item.excluded = 'duplicate'
    item.error = '此目标已有授权或投递，请先核对。未提交的有效授权须撤销或等它过期。'
  } else if (code.endsWith('_CONFLICT')) {
    item.error = '配置、权限或记录已变化，请重新预览。'
  } else if (code === 'YIDA_OWNER_HTTP_REFRESH_REQUIRED') {
    item.error = '请刷新页面后重试。'
  } else if (code === 'YIDA_SHEET_SOURCE_DATE_MAPPING') {
    item.error = '请核对日期列的唯一标识和选项对应，日期请按 YYYY-MM-DD 填写。'
  } else if (rowDataErrors[code]) {
    item.error = computed(() => rowDataMessage(item, code, props.readCell) ?? rowDataErrors[code])
  } else {
    item.error = code ? `操作未完成（${code}），请核对后重新预览。` : '操作未完成，请核对后重新预览。'
  }
  return !code || /_(?:UNAVAILABLE|CANCELLED|RESPONSE_INVALID)$/u.test(code)
}

function revocable(item: YidaDelivery) {
  // Rotation reports an unused grant as expired, but it still reserves the row until its original deadline.
  const grant = item.grant
  return !!grant && (grant.status === 'approved' || (grant.status === 'expired' && grant.expiresAt > Date.now()))
    && !grant.revoked && !item.uncertain && !item.observed?.delivery
}

function retain(item: YidaDelivery) {
  if (item.authorizing || item.approvalUnknown || item.uncertain) return true
  if (item.observed?.delivery) return item.observed.delivery.status !== 'not_sent'
  if (item.submitted && !item.observed) return true
  return !!item.grant && (item.grant.status === 'admitted' || (revocable(item) && item.grant.expiresAt > Date.now()))
}

function accept(item: YidaDelivery, result: YidaOwnerObservation) {
  const grant = result.approval
  if (grant.operationId !== item.preview?.operationId || grant.rowKey !== item.preview.rowKey
    || grant.targetRef !== item.setting.targetRef || grant.grantId !== item.grant?.grantId) throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
  item.grant = grant; item.observed = result; item.uncertain = false; item.retryChecked = false; item.excluded = undefined
}

export function useYidaTargetDelivery(props: DeliveryProps, setBusy: (value: boolean) => void, hideLabel: (id: string) => void) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  function failure(item: YidaDelivery, error: unknown) {
    const unknown = markFailure(item, error, props)
    if (!signal.aborted && item.hideContent) hideLabel(item.recordId)
    // A name kept for a data problem goes as soon as another target refuses the same row for any other reason, before or after.
    const sameRow = [...active.value, ...history.value].filter(other => other.recordId === item.recordId)
    if (sameRow.some(other => other.hideContent)) {
      for (const other of sameRow) if (other.excluded === 'review' && !other.preview) other.hideContent = true
    }
    return unknown
  }
  const busy = ref(false)
  const progress = ref('')
  const active = shallowRef<YidaDelivery[]>([])
  const history = shallowRef<YidaDelivery[]>([])
  const review = shallowRef<readonly YidaDelivery[] | null>(null)
  const queue = shallowRef<readonly YidaDelivery[]>([])
  let individualList = true
  const round = ref(0)
  const rows = computed(() => [...new Set(props.selectedIds)])
  const selectedRows = computed(() => new Set(rows.value))
  const selectedTargets = computed(() => new Map(props.settings.filter(s => s.enabled).map(s => [s.targetRef, s])))
  const groups = computed(() => Array.from(new Set(active.value.map(item => item.setting.targetRef)), targetRef => {
    const entries = active.value.filter(item => item.setting.targetRef === targetRef)
    return { key: targetRef, title: entries[0].setting.name, entries, pickable: entries.filter(eligible), historical: false }
  }).concat(history.value.length ? [{
    key: 'history', title: '历史记录', entries: history.value, pickable: [], historical: true,
  }] : []))
  const eligibleItems = computed(() => active.value.filter(eligible))
  const selected = computed(() => eligibleItems.value.filter(item => item.selected))
  const approved = computed(() => queue.value.filter(sendable))
  const clock = ref(Date.now())
  const tick = () => { clock.value = Date.now() }
  // Keep the displayed queue accurate at expiry, including after a background tab wakes up.
  watchEffect(cleanup => {
    const now = clock.value
    let expiry = Infinity
    for (const item of [...active.value, ...history.value]) {
      const deadline = item.grant?.expiresAt
      if (deadline && deadline > now) expiry = Math.min(expiry, deadline)
    }
    if (Number.isFinite(expiry)) {
      const timer = window.setTimeout(tick, Math.max(1, expiry - Date.now()))
      cleanup(() => window.clearTimeout(timer))
    }
  })
  window.addEventListener('focus', tick)
  onBeforeUnmount(() => { lifetime.abort(); window.removeEventListener('focus', tick) })

  // Retain in-flight requests for reconciliation, but never derive a send list from history.
  function reset() {
    round.value++
    review.value = null; queue.value = []; individualList = true; progress.value = ''
    history.value = [...history.value, ...active.value].filter(retain)
    for (const item of history.value) { item.checked = false; item.retryChecked = false; item.selected = false }
    active.value = []
  }
  watch(() => JSON.stringify([props.selectedIds, props.settings.map(s => [s.sheetId, s.targetRef, s.version, s.enabled])]), reset, { flush: 'sync' })

  function credentialsChanged(targetRef: string) {
    reset()
    // Keep known grants for revocation. For lost replies only the server can check the reservation.
    history.value = history.value.filter(item => item.setting.targetRef !== targetRef || !item.approvalUnknown)
  }

  function current(item: YidaDelivery) {
    const setting = selectedTargets.value.get(item.setting.targetRef)
    return selectedRows.value.has(item.recordId) && setting?.sheetId === item.setting.sheetId && setting.version === item.setting.version
  }
  function eligible(item: YidaDelivery) {
    return item.round === round.value && current(item) && !!item.preview && !item.grant && !item.authorizing && !item.excluded
  }
  function unexpired(grant: YidaOwnerApproval) {
    return grant.expiresAt > Math.max(clock.value, Date.now())
  }
  function sendable(item: YidaDelivery) {
    const grant = item.grant
    return !!grant && item.round === round.value && !item.submitted && !item.uncertain && !item.hideContent && current(item)
      && grant.status === 'approved' && !grant.revoked && grant.remainingAttempts === 1 && unexpired(grant)
  }
  function retryable(item: YidaDelivery) {
    return current(item) && !!item.submitted && !item.retryNeedsObservation && !item.uncertain && item.observed?.retryAvailable === true
      && item.observed.delivery?.status === 'prepared' && !!item.grant && !item.grant.revoked && unexpired(item.grant)
  }
  function status(item: YidaDelivery) {
    if (item.authorizing) return '正在授权'
    if (item.approvalUnknown) return current(item) ? '授权结果待核对' : '历史授权结果待核对，不能加入当前清单'
    if (item.uncertain) return '结果待核实，已暂停发送'
    if (item.excluded === 'denied') return '无权'
    const state = item.observed?.delivery?.status
    if (state === 'acknowledged') return '已收到成功应答，业务结果待核实'
    if (state === 'outcome_unknown') return '结果未知，请核对宜搭，禁止重发'
    if (state === 'dispatching') return '发送中，请稍后核对'
    if (state === 'not_sent') return '未发送'
    if (state === 'prepared' && item.observed?.retryAvailable) return item.retryNeedsObservation ? '可能已重试，请先核对记录' : '明确失败'
    if (state === 'prepared') return '已受理，结果待核实'
    if (item.submitted && revocable(item)) return '记录中未见投递，请先撤销原授权再预览'
    if (item.submitted && !item.observed) return '已提交，结果待核实'
    if (item.grant?.revoked || item.grant?.status === 'revoked') return '已撤销'
    if (item.grant && !unexpired(item.grant)) return '授权已过期，请重新预览'
    if (item.excluded === 'filtered') return '不在目标范围，已跳过'
    if (item.excluded === 'duplicate') return '重复，已跳过'
    if (item.excluded) return '待核对'
    if (!current(item) || item.round !== round.value) return revocable(item) ? '历史授权，撤销或等到原授权到期后才能重新预览' : '不在本次清单'
    if (item.hideContent && revocable(item)) return '请撤销原授权后重新预览'
    if (item.grant) return sendable(item) ? '已授权，待发送' : '请核对授权状态'
    return item.preview ? '可授权' : '正在生成预览'
  }
  function summary(entries: readonly YidaDelivery[]) {
    const counts = { filtered: 0, duplicate: 0, denied: 0, review: 0 }
    for (const item of entries) if (item.excluded) counts[item.excluded]++
    return `可授权 ${entries.filter(eligible).length} · 已过滤 ${counts.filtered} · 重复 ${counts.duplicate} · 无权 ${counts.denied} · 待核对 ${counts.review}`
  }
  async function process(task: (generation: number) => Promise<void>) {
    if (busy.value || signal.aborted) return
    busy.value = true; setBusy(true); tick()
    try { await task(round.value) } finally { if (!signal.aborted) { busy.value = false; setBusy(false) } }
  }
  function preview() {
    if (busy.value || review.value) return
    reset()
    // A lost authorization response has no grant id. After the configuration
    // changes its old command cannot be replayed. Let the server check occupancy
    // for the new version instead of permanently suppressing that preview.
    const retained = new Set(history.value.filter(i => !i.approvalUnknown || current(i)).map(i => i.key))
    active.value = [...selectedTargets.value.values()].flatMap(setting => rows.value.map(recordId => {
      const key = setting.targetRef + '-' + recordId
      const item = shallowReactive<YidaDelivery>({ key, setting, recordId, round: round.value, label: props.labels[recordId] || recordId })
      if (retained.has(key)) {
        item.blockedByHistory = true
        item.excluded = 'duplicate'
        item.error = '已有授权或投递，请先核对历史记录。'
      }
      return item
    }))
    return process(async generation => {
      const seen = new Set<string>()
      const pending = active.value.filter(i => !i.excluded)
      for (const [index, item] of pending.entries()) {
        if (signal.aborted || generation !== round.value) return
        progress.value = `正在预览 ${index + 1}/${pending.length}`
        const { sheetId, targetRef, version, config } = item.setting
        try {
          const draft = await props.client.settingDraft({ sheetId, targetRef, version, recordId: item.recordId }, signal)
          if (signal.aborted || generation !== round.value) return
          if (!draft) { item.excluded = 'filtered'; continue }
          const sourceKey = JSON.stringify([targetRef, draft.operationId, draft.rows[0].rowKey])
          if (seen.has(sourceKey)) {
            item.excluded = 'duplicate'; item.error = '同一目标已包含该来源项。'; continue
          }
          seen.add(sourceKey)
          const result = await props.client.preview({ operationId: draft.operationId, rowKey: draft.rows[0].rowKey, targetRef }, signal)
          if (result.target.appType !== config.target.appType || result.target.formUuid !== config.target.formUuid
            || Object.keys(result.payload).some(key => !config.fieldMap.some(entry => entry.target === key))) {
            throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
          }
          if (!signal.aborted && generation === round.value) item.preview = result
        } catch (error) { failure(item, error) }
      }
      if (generation === round.value) progress.value = ''
    })
  }

  function beginReview() {
    if (!busy.value && selected.value.length) review.value = Object.freeze([...selected.value])
  }

  async function requestApproval(item: YidaDelivery) {
    const preview = item.preview!
    item.authorizing = true; item.checked = false; item.selected = false; item.error = ''
    try {
      // Same command on explicit recovery. No local storage and no implicit approval replay.
      item.confirmation ??= Object.freeze({ operationId: preview.operationId, rowKey: preview.rowKey,
        targetRef: preview.target.targetRef, planDigest: preview.planDigest, rowPayloadDigest: preview.rowPayloadDigest,
        confirmationId: randomUuid(), acknowledgeOnce: true, ttlMs: 900000 })
      item.grant = await props.client.approve(item.confirmation, signal)
      // A successful live approval authenticates the exact preview again.
      item.hideContent = item.grant.status !== 'approved' || item.grant.revoked || item.round !== round.value || !current(item)
      item.approvalUnknown = false; item.excluded = undefined
    } catch (error) {
      item.approvalUnknown = failure(item, error)
      if (item.approvalUnknown) item.error = '授权结果未确认。请先核对，必要时按原确认号重试授权，不会自动发送。'
    } finally { item.authorizing = false }
  }

  function confirmReview() {
    const frozen = review.value
    if (!frozen || !frozen.length || busy.value || !frozen.every(eligible)) return
    review.value = null
    queue.value = []
    individualList = false
    return process(async generation => {
      for (const [index, item] of frozen.entries()) {
        if (generation !== round.value || signal.aborted || !eligible(item)) return
        progress.value = `正在授权 ${index + 1}/${frozen.length}`
        await requestApproval(item)
      }
      if (generation !== round.value || signal.aborted) return
      // Keep the exact order and membership. Only sendable grants are displayed.
      // Recovery may make a member ready, but cannot add to a newer list.
      queue.value = frozen
      const pending = frozen.filter(item => item.approvalUnknown).length
      const ready = approved.value.length
      progress.value = `已授权 ${ready} 项 · 失败或失效 ${frozen.length - ready - pending} 项 · 授权待核对 ${pending} 项`
    })
  }
  function authorize(item: YidaDelivery) {
    if (review.value || !item.checked || (!eligible(item) && !(item.approvalUnknown && current(item)))) return
    const recovering = item.approvalUnknown
    return process(async generation => {
      progress.value = ''
      await requestApproval(item)
      if (generation !== round.value || signal.aborted || recovering) return
      if (!sendable(item) && !(individualList && item.approvalUnknown)) return
      // A later individual action starts its own list; do not extend a confirmed batch.
      queue.value = individualList ? [...queue.value, item] : [item]
      individualList = true
    })
  }
  async function submit(item: YidaDelivery, again: boolean): Promise<Reach> {
    if (signal.aborted || !item.grant || (again ? !item.retryChecked || !retryable(item) : !sendable(item))) return 'none'
    item.error = ''; item.retryChecked = false
    item.submitted = true; item.uncertain = true
    if (again) item.retryNeedsObservation = true
    try {
      if (again) item.retrySubmissionId ??= randomUuid()
      const input = { grantId: item.grant.grantId, submissionId: again ? item.retrySubmissionId! : randomUuid() }
      const result = again ? await props.client.retry({ ...input, acknowledgeOnce: true }, signal) : await props.client.submit(input, signal)
      accept(item, result)
      if (['acknowledged', 'not_sent'].includes(result.delivery?.status ?? '')) return 'none'
      // Once the form was asked, the trouble can lie with that form. Before that, it is the way to YiDa, for every target.
      return result.externalWriteAttempted ? 'target' : 'all'
    } catch (error) {
      const unknown = failure(item, error)
      if (unknown) item.error = '提交结果未确认，请按授权号核对记录，勿重新创建。'
      // A clear refusal is about this row alone, unless sending as a whole is switched off or not running.
      return unknown || (error instanceof YidaOwnerClientError && error.code.startsWith('YIDA_OWNER_RUNTIME_')) ? 'all' : 'none'
    }
  }
  function sendApproved(single?: YidaDelivery) {
    if (review.value) return
    const frozen = single ? [single] : approved.value.filter(sendable)
    if (!frozen.length) { tick(); return }
    return process(async generation => {
      // A row that was handed over keeps its place at the target for good, also when nothing reached YiDa. So after a row
      // without a success, those that could end the same way are not handed over: they keep their approval for another click.
      const held = new Set<string>()
      const handled: YidaDelivery[] = []
      for (const item of frozen) {
        if (generation !== round.value || signal.aborted) return
        if (held.has(item.setting.targetRef) || !sendable(item)) continue
        handled.push(item)
        progress.value = `正在发送 ${handled.length}/${frozen.length}`
        const reach = await submit(item, false)
        if (reach === 'all') break
        if (reach === 'target') held.add(item.setting.targetRef)
      }
      if (generation !== round.value || signal.aborted) return
      const acknowledged = handled.filter(i => i.observed?.delivery?.status === 'acknowledged').length
      const failed = handled.filter(i => i.observed?.retryAvailable === true || (i.excluded === 'denied' && !i.uncertain)).length
      const waiting = frozen.filter(i => !handled.includes(i) && sendable(i)).length
      const expired = frozen.length - handled.length - waiting
      progress.value = `收到应答 ${acknowledged} 项 · 明确失败 ${failed} 项 · 其余待核对 ${handled.length - acknowledged - failed} 项`
        + (waiting ? ` · 未发送 ${waiting} 项。有一项没有得到成功应答，后面的项可能遇到同样的问题，先不发送。请先处理那一项，再点“发送已授权项”。` : '')
        // A new preview gives up the approvals of the rows that wait, so it comes last.
        + (expired ? ` · 授权已失效 ${expired} 项，${waiting ? '其他项发送完后' : '请'}重新预览。` : '')
    })
  }
  /** The history panel can retry the same rows. What this list knows about them is then out of date. */
  function recheckRetries() {
    for (const item of [...active.value, ...history.value]) if (item.observed?.retryAvailable) item.retryNeedsObservation = true
  }
  function retry(item: YidaDelivery) {
    return process(async () => { progress.value = ''; await submit(item, true) })
  }
  function observe(item: YidaDelivery) {
    return process(async () => {
      if (!item.grant) return
      item.error = ''; progress.value = ''
      try {
        const result = await props.client.observe(item.grant.grantId, signal)
        accept(item, result)
        item.retryNeedsObservation = false
      } catch (error) { item.uncertain = true; failure(item, error) }
    })
  }
  function revoke(item: YidaDelivery) {
    return process(async () => {
      if (!item.grant || !revocable(item)) return
      item.error = ''; progress.value = ''
      try {
        const result = await props.client.revoke(item.grant.grantId, signal)
        if (result.status !== 'revoked' || !result.revoked) throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID')
        accept(item, { approval: result, delivery: null })
      } catch (error) { item.uncertain = true; failure(item, error) }
    })
  }
  return { active, approved, busy, eligibleItems, groups, progress, review, rows, selected, authorize, beginReview, confirmReview,
    credentialsChanged, current, eligible, observe, preview, recheckRetries, retry, retryable, revocable, revoke, sendApproved, sendable, status, summary }
}
