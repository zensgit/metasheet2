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
  operation_changed: { zh: '读取配置在规则保存后变了，请重新保存规则', en: 'the read configuration changed after the rule was saved; save the rule again' },
  kind_not_admitted: { zh: '这类连接不能在流程中使用', en: 'this kind of connection cannot be used in a flow' },
  system_inactive: { zh: '连接已停用', en: 'the connection is disabled' },
  mode_not_admitted: { zh: '这种读取方式不能在流程中使用', en: 'this read mode cannot be used in a flow' },
  page_not_admitted: { zh: '这类连接只能读第一页', en: 'this kind of connection can only read its first page' },
  columns_not_admitted: { zh: '有列名不能在流程中使用', en: 'a column name cannot be used in a flow' },
  system_unavailable: { zh: '连接不可用', en: 'the connection is not available' },
  system_overrides_request: { zh: '连接自身的设置会改写这次读取', en: 'the connection has settings that would change this read' },
  read_authorization_required: { zh: '这次读取需要先登记授权', en: 'this read needs a registered authorization first' },
  write_gate_refused: { zh: '被外部写入保护拦下', en: 'stopped by the external write guard' },
  adapter_refused: { zh: '连接拒绝了这个读取配置', en: 'the connection refused this read configuration' },
  busy: { zh: '同一个连接正在读取，请稍后再试', en: 'the same connection is already being read; try again later' },
  config_invalid: { zh: '步骤设置不完整，请重新保存规则', en: 'the step settings are incomplete; save the rule again' },
  port_inactive: { zh: '集成插件未就绪', en: 'the integration plugin is not ready' },
  authority_unavailable: { zh: '暂时无法核实权限', en: 'authorization could not be checked' },
  input_unresolved: { zh: '前面的步骤没有给出可用的编号', en: 'an earlier step did not give a usable ID' },
  row_unavailable: { zh: '选中的那一行不可用', en: 'the selected row is not available' },
  timeout: { zh: '超时', en: 'timed out' },
  shutdown: { zh: '服务正在关闭', en: 'the server was shutting down' },
  redirect_refused: { zh: '对方要求跳转，已停止', en: 'the source asked for a redirect, so the read stopped' },
  origin_refused: { zh: '目标地址与登记的连接不符，已停止', en: 'the target is not the registered connection, so the read stopped' },
  request_not_allowed: { zh: '这个请求不在允许范围内，已停止', en: 'the request is not allowed, so the read stopped' },
  source_error: { zh: '数据来源返回错误', en: 'the source returned an error' },
  row_cap_reached: { zh: '数据太多，超过一次读取的上限', en: 'too many rows for one read' },
  source_incomplete: { zh: '数据没有读全', en: 'the source has more rows than were read' },
  output_not_scalar: { zh: '有单元格不是普通的文字或数字', en: 'a cell is not plain text or a number' },
  output_too_large: { zh: '结果太大', en: 'the result is too large' },
  transform_failed: { zh: '有一行没能转换', en: 'a row could not be converted' },
  yida_plan_rejected: { zh: '宜搭草稿规则没有接受这批数据', en: 'the Yida draft rules did not accept these rows' },
  draft_refused: { zh: '草稿没有存下', en: 'the draft was not saved' },
})

const ERROR_CLASS = /^[A-Z][A-Z0-9_]{0,63}$/
const has = (record: object, key: unknown): key is string => typeof key === 'string' && Object.prototype.hasOwnProperty.call(record, key)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null)

function sentence(outcome: string, reason: unknown, errorClass: unknown, isZh: boolean): string {
  const lang = isZh ? 'zh' : 'en'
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
