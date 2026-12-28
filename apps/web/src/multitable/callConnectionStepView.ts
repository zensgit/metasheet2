/**
 * iPaaS S3-b2 — how a `call_connection` or `transform_records` (S4-a) step reads in the run log, the runs page and the support packet: one sentence
 * from the closed outcome / reason codes and the row and column counts. Nothing else of the output is shown.
 * Zero imports on purpose: a core-backend unit test loads it next to the server's code list.
 */
export const CALL_CONNECTION_ACTION_TYPE: string = 'call_connection'
export const TRANSFORM_RECORDS_ACTION_TYPE: string = 'transform_records'
/** Both write the same closed output, so both read through this file. */
export const isConnectionStepType = (type: unknown): boolean => type === CALL_CONNECTION_ACTION_TYPE || type === TRANSFORM_RECORDS_ACTION_TYPE

type Label = Readonly<{ zh: string; en: string }>

const OUTCOME_LABELS: Readonly<Record<string, Label>> = Object.freeze({
  completed: { zh: '读取完成', en: 'Read finished' },
  skipped: { zh: '没有执行', en: 'Not run' },
  not_started: { zh: '没能开始', en: 'Could not start' },
  failed: { zh: '执行失败', en: 'Failed' },
})

/** Every reason of the server's STEP_OUTPUT_REASON_OUTCOME table, in its order. */
export const CALL_CONNECTION_REASON_LABELS: Readonly<Record<string, Label>> = Object.freeze({
  ok: { zh: '已完成', en: 'done' },
  action_disabled: { zh: '本部署没有开启这个功能', en: 'this feature is turned off on this deployment' },
  schedule_disabled: { zh: '本部署没有开启定时读取，只能手动预览', en: 'scheduled reads are turned off on this deployment; only a manual preview can read' },
  rule_sheet_unregistered: { zh: '规则所在的表不是在用的项目表', en: 'the rule is not on an active project sheet' },
  principal_unauthorized: { zh: '规则创建者没有权限', en: 'the rule creator is not authorized' },
  operation_not_found: { zh: '找不到这个读取配置', en: 'the read configuration was not found' },
  operation_not_approved: { zh: '这个读取配置已不再是批准状态', en: 'the read configuration is no longer approved' },
  operation_changed: { zh: '读取配置或连接的共享在规则保存后变了，请打开规则重新保存', en: 'the read configuration or the sharing of its connection changed after the rule was saved; open the rule and save it again' },
  kind_not_admitted: { zh: '这类连接不能在流程中使用', en: 'this kind of connection cannot be used in a flow' },
  system_inactive: { zh: '连接已停用', en: 'the connection is disabled' },
  mode_not_admitted: { zh: '这种读取方式不能在流程中使用', en: 'this read mode cannot be used in a flow' },
  page_not_admitted: { zh: '这类连接只能读第一页', en: 'this kind of connection can only read its first page' },
  columns_not_admitted: { zh: '有列名不能在流程中使用', en: 'a column name cannot be used in a flow' },
  system_unavailable: { zh: '连接不可用，可能已删除，或所有者取消了共享', en: 'the connection is not available; it may have been deleted, or its owner may have stopped sharing it' },
  system_overrides_request: { zh: '连接自身的设置会改变这次读取：设了关联查询，或者读取里的表名没有写全', en: 'the settings of the connection can change this read: it has a lookup projection, or the table name in the read is not complete' },
  read_authorization_required: { zh: '这次读取需要先登记授权', en: 'this read needs a registered authorization first' },
  operation_not_shared: { zh: '这个读取不是连接的所有者批准的，要由所有者改动其中一处，再自己保存并批准', en: 'the owner of the connection did not approve this read; they have to change something in it, then save and approve it themselves' },
  write_gate_refused: { zh: '被外部写入保护拦下', en: 'stopped by the external write guard' },
  adapter_refused: { zh: '连接拒绝了这个读取配置', en: 'the connection refused this read configuration' },
  busy: { zh: '同一个连接正在读取，请稍后再试', en: 'the same connection is already being read; try again later' },
  config_invalid: { zh: '步骤设置不完整，请重新保存规则', en: 'the step settings are incomplete; save the rule again' },
  port_inactive: { zh: '集成插件未就绪', en: 'the integration plugin is not ready' },
  authority_unavailable: { zh: '暂时无法核实权限', en: 'authorization could not be checked' },
  input_unresolved: { zh: '前面的步骤没有给出可用的编号', en: 'an earlier step did not give a usable ID' },
  row_unavailable: { zh: '选中的那一行不可用', en: 'the selected row is not available' },
  timeout: { zh: '没有在时限内读完，已停止等待', en: 'the read did not finish in time, so the step stopped waiting for it' },
  shutdown: { zh: '服务正在关闭', en: 'the server was shutting down' },
  redirect_refused: { zh: '对方要求跳转，已停止', en: 'the source asked for a redirect, so the read stopped' },
  origin_refused: { zh: '目标地址与登记的连接不符，已停止', en: 'the target is not the registered connection, so the read stopped' },
  request_not_allowed: { zh: '这个请求不在允许范围内，已停止', en: 'the request is not allowed, so the read stopped' },
  source_error: { zh: '数据来源返回错误', en: 'the source returned an error' },
  row_cap_reached: { zh: '数据太多，超过一次读取的上限。请换成更小的视图，或改成按编号查一条。', en: 'too many rows for one read. Use a smaller view, or find one record by ID.' },
  source_incomplete: { zh: '数据没有读全', en: 'the source has more rows than were read' },
  output_not_scalar: { zh: '有单元格不是普通的文字或数字', en: 'a cell is not plain text or a number' },
  output_too_large: { zh: '结果太大。请少选几列，或换一个更小的视图。', en: 'the result is too large. Select fewer columns or use a smaller view.' },
  transform_failed: { zh: '有一行没能转换', en: 'a row could not be converted' },
  yida_plan_rejected: { zh: '宜搭草稿规则没有接受这批数据', en: 'the Yida draft rules did not accept these rows' },
  draft_refused: { zh: '草稿没有存下', en: 'the draft was not saved' },
})

/** What exactly went wrong, where the reason alone does not say what to do. Any other class shows as its code. */
export const CALL_CONNECTION_ERROR_CLASS_LABELS: Readonly<Record<string, Label>> = Object.freeze({
  CONNECTION_CALL_COLUMN_MISSING: { zh: '来源里找不到选用的列，可能改过名，请重新设置这个读取', en: 'a chosen column is no longer in the source; it may have been renamed, so set the read up again' },
  CONNECTION_CALL_NUMBER_TOO_LONG: { zh: '有一列的整数超过 9007199254740991，末几位可能已经不准，请让来源以文字给出这一列', en: 'a whole number is past 9007199254740991, so its last digits may be wrong; let the source give that column as text' },
  READ_SOURCE_PROBE_SHAPE_MISMATCH: { zh: '按编号查到了不止一条数据。请在读取设置里换一个能唯一确定一条的编号列。', en: 'The ID matched more than one record. In the read settings, choose an ID column that identifies one record.' },
  READ_SOURCE_PROBE_AUTH_FAILED: { zh: '数据库拒绝了登录。请检查这个连接的账号和密码。', en: "The database refused the login. Check this connection's account and password." },
  READ_SOURCE_PROBE_NETWORK_FAILED: { zh: '连不上数据库。请检查数据库是否开着、网络是否通。', en: 'The database could not be reached. Check that it is running and that the network is open.' },
})

/** Why a rule with connection steps was not saved or switched on: every code of the server's save gate but its generic VALIDATION_ERROR. */
export const CALL_CONNECTION_SAVE_REFUSAL_LABELS: Readonly<Record<string, Label>> = Object.freeze({
  CALL_CONNECTION_DISABLED: { zh: '本部署没有开启「读取外部连接」，规则没有保存。', en: 'Reading external connections is turned off on this deployment. The rule was not saved.' },
  CALL_CONNECTION_SCHEDULE_DISABLED: { zh: '本部署没有开启定时读取。这条规则只能存为停用，并用预览来读取。', en: 'Scheduled reads are turned off on this deployment. This rule can only be saved switched off and previewed.' },
  CALL_CONNECTION_OPERATION_UNAVAILABLE: { zh: '规则没有保存：规则创建人用不了其中一个读取', en: 'The rule was not saved: its creator cannot use one of its reads' },
  CALL_CONNECTION_USER_UNAUTHORIZED: { zh: '你自己用不了这条规则里的某个读取，或暂时无法核实，所以没有保存。', en: 'You cannot use one of the reads in this rule yourself, or that could not be checked. Nothing was saved.' },
  CALL_CONNECTION_RULE_OUTDATED: { zh: '规则保存之后，用到的连接或读取有变化（例如重新共享过）。请打开规则重新保存一次。', en: 'A connection or read in this rule changed after the rule was saved, for example it was shared again. Open the rule and save it again.' },
  PROJECT_SHEETS_DISABLED: { zh: '本部署没有开启备料项目表，规则没有保存。', en: 'Stock preparation project sheets are turned off on this deployment. The rule was not saved.' },
  CALL_CONNECTION_SHEET_NOT_PROJECT: { zh: '规则没有保存：带读取步骤的规则只能放在本组织已登记、在用的项目表上。', en: 'The rule was not saved: a rule with a read step can only be on a registered, active project sheet of this organization.' },
  CALL_CONNECTION_CREATOR_ORG: { zh: '规则没有保存：规则创建人必须只属于一个在用的组织。', en: 'The rule was not saved: its creator must belong to exactly one active organization.' },
  CALL_CONNECTION_CHECK_UNAVAILABLE: { zh: '规则没有保存：暂时无法核实这张表或规则创建人的组织，请稍后再试。', en: 'The rule was not saved: this sheet or the organization of the rule\'s creator could not be checked right now. Try again later.' },
  ROW_INPUT_PREVIEW_ONLY: { zh: '使用点选行的规则只能预览，请存为停用。', en: 'A rule that uses a picked row can only be previewed. Save it switched off.' },
  ROW_WRITEBACK_DISABLED: { zh: '本部署没有开启「写回点选的行」，规则没有保存。', en: 'Writing back to the picked row is turned off on this deployment. The rule was not saved.' },
  ROW_FILL_DISABLED: { zh: '本部署没有开启「从外部填入」。请取消勾选后再保存。', en: 'Fill from external source is turned off. Clear the box and save again.' },
  ROW_FILL_CREATOR_ONLY: { zh: '同事可用时，只有建这条规则的人能改规则里的步骤。', en: 'While colleagues can use this rule, only its creator can change the steps.' },
  ROW_FILL_SHARED_CONNECTION: { zh: '要让同事用这条规则，每次读取都得用自己的连接。', en: 'To let colleagues use this rule, use your own connections for every read.' },
  STEP_OUTPUTS_DISABLED: { zh: '本部署没有开启步骤结果。请去掉步骤名和用到前面步骤的设置。', en: 'Step results are turned off on this deployment. Remove step names and everything that uses an earlier step.' },
  STEP_ON_ERROR_DISABLED: { zh: '本部署没有开启「失败后继续」，请先去掉这个设置。', en: 'Continuing after a failed step is turned off on this deployment. Remove that setting first.' },
  STEP_CONDITIONS_DISABLED: { zh: '本部署没有开启「按步骤结果判断」，请先去掉这类条件。', en: 'Conditions on a step\'s result are turned off on this deployment. Remove them first.' },
  BRANCH_STEPS_DISABLED: { zh: '本部署没有开启分支里的读取和转换，请先把它们移出分支。', en: 'Reads and conversions in branches are turned off on this deployment. Move them out of the branches first.' },
})

/** The save gate's refusal as a sentence, or null for any other error. The server's own text names settings and paths. */
export function callConnectionSaveRefusalText(error: unknown, isZh: boolean): string | null {
  const { code, message } = isRecord(error) || error instanceof Error ? error as { code?: unknown; message?: unknown } : {}
  if (!has(CALL_CONNECTION_SAVE_REFUSAL_LABELS, code)) return null
  const lang = isZh ? 'zh' : 'en'
  const text = CALL_CONNECTION_SAVE_REFUSAL_LABELS[code][lang]
  if (code !== 'CALL_CONNECTION_OPERATION_UNAVAILABLE') return text
  const reason = typeof message === 'string' ? /\(([a-z_]+)\)/.exec(message)?.[1] : undefined
  const why = has(CALL_CONNECTION_REASON_LABELS, reason) ? CALL_CONNECTION_REASON_LABELS[reason][lang] : null
  return `${text}${why ? (isZh ? `（${why}）` : ` (${why})`) : ''}${isZh ? '。' : '.'}`
}

const ERROR_CLASS = /^[A-Z][A-Z0-9_]{0,63}$/
const has = (record: object, key: unknown): key is string => typeof key === 'string' && Object.prototype.hasOwnProperty.call(record, key)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null)

const WRITE_ERRORS: Record<string, readonly [string, string]> = {
  ROW_WRITEBACK_CHANGED: ['这一行、规则或读到的数据已经变了，没有写入。请重新读取。', 'The row, the rule or the data changed, so nothing was written. Read again.'],
  ROW_WRITEBACK_NOT_ONE_ROW: ['重新读取后不是正好一条，没有写入。请重新读取。', 'Reading again did not find exactly one row, so nothing was written. Read again.'],
  ROW_WRITEBACK_NOT_CONFIGURED: ['规则已经改过，没有写入。请刷新页面。', 'The rule changed, so nothing was written. Refresh the page.'],
  ROW_WRITEBACK_FORBIDDEN: ['你不能修改其中的字段，没有写入。', 'You may not edit one of these fields. Nothing was written.'],
  ROW_WRITEBACK_REFUSED: ['有字段不接受读到的值，或者这一行已锁定，没有写入。', 'A field does not take this value, or the row is locked. Nothing was written.'],
  ROW_WRITEBACK_DISABLED: ['本部署没有开启写回，没有写入。', 'Writing back is turned off on this deployment. Nothing was written.'],
  RATE_LIMITED: ['操作太频繁，没有写入。请一分钟后重新预览。', 'Too many requests, so nothing was written. Preview again in a minute.'],
}

export function writeBackErrorText(code: string, isZh: boolean): string {
  if (has(WRITE_ERRORS, code)) return WRITE_ERRORS[code][isZh ? 0 : 1]
  return isZh ? '不确定有没有写入。请先看这一行，再决定是否重试。' : 'It is not known whether the row was written. Look at the row before you try again.'
}

export function writeBackFieldName(fields: ReadonlyArray<{ id: string; name: string }> | undefined, id: string): string {
  return fields?.find((field) => field.id === id)?.name ?? id
}

function sentence(outcome: string, reason: unknown, errorClass: unknown, isZh: boolean): string {
  const lang = isZh ? 'zh' : 'en'
  if (has(CALL_CONNECTION_ERROR_CLASS_LABELS, errorClass)) return `${OUTCOME_LABELS[outcome][lang]}${isZh ? '：' : ': '}${CALL_CONNECTION_ERROR_CLASS_LABELS[errorClass][lang]}`
  const why = has(CALL_CONNECTION_REASON_LABELS, reason) ? CALL_CONNECTION_REASON_LABELS[reason][lang] : (isZh ? '原因不明' : 'unknown reason')
  const code = typeof errorClass === 'string' && ERROR_CLASS.test(errorClass) ? (isZh ? `（${errorClass}）` : ` (${errorClass})`) : ''
  return `${OUTCOME_LABELS[outcome][lang]}${isZh ? '：' : ': '}${why}${code}`
}

/** The step's sentence, or null when the output does not have the executor's shape. */
export function callConnectionStepText(output: unknown, isZh: boolean): string | null {
  if (isRecord(output) && output.dryRun === true && isRecord(output.plan) && 'targetFields' in output.plan) return isZh ? '试运行：不会真正转换' : 'Trial run: nothing is converted'
  if (isRecord(output) && output.dryRun === true) return isZh ? '试运行：不会真正读取' : 'Trial run: nothing is read'
  if (!isRecord(output) || !has(OUTCOME_LABELS, output.outcome)) return null
  if (output.outcome !== 'completed') return sentence(output.outcome, output.reason, output.errorClass, isZh)
  const counts = isRecord(output.counts) ? output.counts : {}
  const rows = count(counts.rows)
  const columns = count(counts.columns)
  if (rows === null || columns === null) return OUTCOME_LABELS.completed[isZh ? 'zh' : 'en']
  const done = isRecord(output.operation) ? OUTCOME_LABELS.completed : { zh: '转换完成', en: 'Conversion finished' }
  return isZh ? `${done.zh}：${rows} 行，${columns} 列` : `${done.en}: ${rows} rows, ${columns} columns`
}

/** A run whose step stopped it carries `outcome(reason)` as its error. Null: not one of those. */
export function callConnectionErrorText(error: unknown, isZh: boolean): string | null {
  const [, outcome, reason] = typeof error === 'string' ? /^([a-z_]+)\(([a-z_]+)\)$/.exec(error) ?? [] : []
  return has(OUTCOME_LABELS, outcome) && has(CALL_CONNECTION_REASON_LABELS, reason) ? sentence(outcome, reason, undefined, isZh) : null
}

/** For a step whose action type is not known: only these two write a closed reason beside counts of rows, columns and bytes. */
export function looksLikeCallConnectionOutput(output: unknown): boolean {
  return isRecord(output) && has(OUTCOME_LABELS, output.outcome) && has(CALL_CONNECTION_REASON_LABELS, output.reason)
    && isRecord(output.counts) && ['rows', 'columns', 'bytes'].every((key) => has(output.counts as object, key))
}
