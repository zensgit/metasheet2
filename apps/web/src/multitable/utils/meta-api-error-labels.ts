// Multitable API fallback error chrome.
//
// Scope: frontend-generated fallback strings only. Backend payload messages,
// field error values, legacy string errors, codes, and HTTP status metadata
// stay raw in the API client.
//
// P5: the outage sentence is NOT authored here any more. `utils/networkErrors.ts`
// owns both outage copies and the response/no-response decision between them; this
// module only ever sees a real `Response` (parseJson read its status), so it always
// resolves to the "server answered" side.

import { SERVICE_UNAVAILABLE_COPY, unavailableMessageFor } from '../../utils/networkErrors'

type LocaleText = { en: string; zh: string }

export type MetaApiErrorLabelKey =
  | 'error.forbidden'
  | 'error.unauthenticated'
  | 'error.validation'
  | 'error.fieldValidation'
  // F8A 改类型无损白名单：服务端拒绝码 FIELD_RETYPE_NOT_LOSSLESS 的人话。
  | 'error.fieldRetypeNotLossless'
  // AI shortcut state copy (A3 §2.3) — keyed STRICTLY on error.code; the body
  // top-level `status` discriminator never reaches the frontend.
  | 'error.aiBlocked'
  | 'error.aiRateLimited'
  | 'error.aiQuotaExhausted'
  | 'error.aiUnsafeInput'
  | 'error.aiProviderError'
  | 'error.aiVersionConflict'
  // AI BULK fill state copy (B-3) — bulk-specific error codes keyed on
  // error.code, distinct from the per-record codes above.
  | 'error.aiBulkQuotaInsufficient'
  | 'error.aiBulkScopeTooLarge'
  | 'error.aiBulkViewFilterUnsupported'
  | 'error.aiBulkInlineConfigRejected'
  | 'error.aiBulkFieldForbidden'
  // AI BULK async-JOB state copy (B-4) — job lifecycle conflicts keyed on error.code.
  | 'error.aiBulkActiveJobExists'
  | 'error.aiBulkJobNotCommittable'
  | 'error.aiBulkJobCommitInProgress'
  // Gateway-side outage copy (F4-B): 502/503/504 arrive while the backend is down or
  // restarting. Neutral wording by owner ruling — it must NOT say "upgrading".
  // A RESPONSE EXISTS on this path, so it must NOT claim the network is unreachable.
  | 'error.serverRestarting'
  // 客户反馈 2026-09-24 #4b (裁定 PR #6074): the automation save gate refuses a condition VALUE that does
  // not fit its field's type (AUTOMATION_CONDITION_VALUE_INVALID — a date field given "yesterday",
  // a number field given "abc"). Label only; the rule editor (A9-fe) owns the inline presentation.
  | 'error.automationConditionValueInvalid'
  // 字段类型转换（第 3 刀）：写入在等锁期间，它要改的那一列被转换了类型。服务端答 409 FIELD_SCHEMA_CHANGED。
  | 'error.fieldSchemaChanged'
  // 批量下推：本组在核对之后变了（409 BATCH_SOURCE_CHANGED），或本组有记录被删除（409 BATCH_RECORD_DELETED）。
  | 'error.batchSourceChanged'
  | 'error.batchRecordDeleted'

const META_API_ERROR_LABELS: Record<MetaApiErrorLabelKey, LocaleText> = {
  'error.forbidden': { en: 'Insufficient permissions', zh: '权限不足' },
  'error.unauthenticated': { en: 'Please sign in to continue.', zh: '请先登录后继续。' },
  'error.validation': { en: 'Please check the submitted data and try again.', zh: '请检查提交的数据后重试。' },
  'error.fieldValidation': { en: 'Validation failed', zh: '验证失败' },
  // F8A: the server refuses any (current -> next) pair outside the lossless whitelist
  // (core-backend/src/multitable/field-retype-whitelist.ts) because a retype migrates
  // NO cell values. Copy says what the user can do, and names no field id.
  'error.fieldRetypeNotLossless': {
    en: 'This field type change would make the existing data unreadable, so it was refused. Only lossless conversions are allowed.',
    zh: '这样改字段类型会让已有数据不可读，已被拒绝。只允许无损的类型转换。',
  },
  // AI_BLOCKED is a deliberate readiness state, NOT a generic 5xx outage —
  // admins diagnose it via the A1 readiness endpoint.
  'error.aiBlocked': { en: 'AI is not enabled or not ready. Contact an administrator.', zh: 'AI 能力未启用或未就绪，请联系管理员' },
  'error.aiRateLimited': { en: 'Too many AI requests.', zh: '操作过于频繁' },
  'error.aiQuotaExhausted': { en: 'AI usage quota reached.', zh: 'AI 用量已达上限' },
  'error.aiUnsafeInput': { en: 'The content contains secret-shaped text; the request was not sent.', zh: '内容含敏感形态，已拒绝发送' },
  'error.aiProviderError': { en: 'The AI service is temporarily unavailable. Please retry.', zh: 'AI 服务暂时不可用，请重试' },
  // Shared recovery copy for BOTH the 409 write conflict AND the local-version
  // drift guard (A3 §2.2: same refresh recovery copy).
  'error.aiVersionConflict': { en: 'The record changed during the AI run. Refresh and retry.', zh: '记录已被他人更新，请刷新后重试' },
  // AI bulk fill error copy (B-3). These are whole-run refusals — nothing was
  // generated and nothing was charged.
  'error.aiBulkQuotaInsufficient': {
    en: 'This bulk run would exceed the remaining AI quota — nothing was generated. Reduce the row count or try later.',
    zh: '本次批量填充会超出剩余 AI 配额，未生成任何内容。请减少行数或稍后重试。',
  },
  'error.aiBulkScopeTooLarge': {
    en: 'Too many rows to fill at once. Narrow the view filter or select fewer rows, then try again.',
    zh: '一次填充的行数过多。请收窄视图筛选或选择更少的行后重试。',
  },
  'error.aiBulkViewFilterUnsupported': {
    en: 'This view filters on a computed (lookup/rollup/formula) field, which bulk fill cannot resolve yet. Narrow the view to non-computed filters, or select rows explicitly.',
    zh: '该视图按计算字段（lookup/rollup/公式）筛选，批量填充暂不支持。请改用非计算字段筛选，或显式选择行。',
  },
  'error.aiBulkInlineConfigRejected': {
    en: 'Bulk fill runs only the saved AI config on this field. Save the field configuration first.',
    zh: '批量填充仅执行该字段已保存的 AI 配置，请先保存字段配置。',
  },
  'error.aiBulkFieldForbidden': {
    en: 'This field is not editable, so it cannot be bulk-filled.',
    zh: '该字段不可编辑，无法进行批量填充。',
  },
  // AI bulk async-job conflicts (B-4).
  'error.aiBulkActiveJobExists': {
    en: 'An AI bulk-fill job for a different scope is already running on this field. Review or cancel it before starting another.',
    zh: '该字段已有一个不同范围的 AI 批量填充任务在运行。请先审阅或取消后再开始新的任务。',
  },
  'error.aiBulkJobNotCommittable': {
    en: 'This bulk-fill job is not ready to write yet. Wait for generation to finish, then try again.',
    zh: '该批量填充任务尚未就绪，无法写入。请等待生成完成后重试。',
  },
  'error.aiBulkJobCommitInProgress': {
    en: 'Another write for this bulk-fill job is already in progress.',
    zh: '该批量填充任务已有另一次写入正在进行中。',
  },
  // P5 — REVERSAL of the old "one wording, two layers" ruling. A 502/503/504 proves the
  // request REACHED something that answered; a rejected fetch proves it did not. On
  // 2026-09-14 the customer link dropped and this sentence was shown for the
  // no-response case too, so the customer read it as "delete is broken". Sourced from
  // the shared table so the two sentences can never drift or re-merge by accident.
  'error.serverRestarting': { ...SERVICE_UNAVAILABLE_COPY },
  // #4b: values-free — names the expected FORMAT, never the offending value or a field id.
  'error.automationConditionValueInvalid': {
    en: 'A condition value does not match its field type (dates use YYYY-MM-DD, date-times YYYY-MM-DD HH:mm, numbers digits only).',
    zh: '条件值与字段类型不匹配（日期请填 YYYY-MM-DD，日期时间请填 YYYY-MM-DD HH:mm，数字只填数字）。',
  },
  // Field retype slice 3b. The write was refused because a column it touches changed type or options while the
  // write was waiting (core-backend field-schema-fence-recheck.ts, 409 FIELD_SCHEMA_CHANGED). Nothing was saved.
  // Values-free: names no field, no type, no option. Says what happened and what to do, nothing about locks.
  'error.fieldSchemaChanged': {
    en: 'This column was just changed to another type, so your edit was not saved. Refresh the page and edit again.',
    zh: '这一列刚刚被改成了别的类型，你这次的修改没有保存。请刷新页面后重新修改。',
  },
  // Batch push (core-backend routes/multitable-batch-push.ts). The group was not sent: its records changed after
  // the user checked them, or one of them was deleted. Each sentence says what to do next. Values-free.
  'error.batchSourceChanged': {
    en: 'The records changed. Reload this group and check it before sending again.',
    zh: '记录已变化，请重新读取本组并确认后重试。',
  },
  'error.batchRecordDeleted': {
    en: 'A record in this group was deleted, so the group cannot be sent. Restore the record and refresh the status, or select records for a new batch.',
    zh: '本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次。',
  },
}

export const META_API_ERROR_LABEL_KEYS = Object.freeze(
  Object.keys(META_API_ERROR_LABELS) as MetaApiErrorLabelKey[],
)

export function metaApiErrorLabel(key: MetaApiErrorLabelKey, isZh: boolean): string {
  return META_API_ERROR_LABELS[key][isZh ? 'zh' : 'en']
}

export function apiFieldValidationFallback(isZh = false): string {
  return metaApiErrorLabel('error.fieldValidation', isZh)
}

/** core-backend/src/multitable/field-schema-fence-recheck.ts `FIELD_SCHEMA_CHANGED_CODE`. */
export const FIELD_SCHEMA_CHANGED_CODE = 'FIELD_SCHEMA_CHANGED'

// Codes whose copy the CLIENT owns even when the server sent a message. Everywhere else the server's sentence
// wins (see the file header). This one is different on purpose: the server's message is an English literal written
// for API callers, and the refusal is the outcome of a race the user could not see — a column converted under an
// edit that was already on its way. The user has to read, in their own language, that the edit was not saved.
// Keep this table short: one entry per code that has been argued for.
// The two batch push codes: the server's message is a Chinese literal, and it is the only place that tells the user
// how to go on (reload the group, or restore the record). An English user has to be able to read that.
const CODE_OWNED_ERROR_KEY_BY_CODE: Record<string, MetaApiErrorLabelKey> = {
  [FIELD_SCHEMA_CHANGED_CODE]: 'error.fieldSchemaChanged',
  BATCH_SOURCE_CHANGED: 'error.batchSourceChanged',
  BATCH_RECORD_DELETED: 'error.batchRecordDeleted',
  // The server could not check the sign-in. Its sentence is a Chinese literal, too.
  AUTH_UNAVAILABLE: 'error.serverRestarting',
}

/** The client's own sentence for `code`, or null when the server's message is to be shown as it is. */
export function apiCodeOwnedErrorMessage(code: string | undefined, isZh = false): string | null {
  const key = code ? CODE_OWNED_ERROR_KEY_BY_CODE[code] : undefined
  return key ? metaApiErrorLabel(key, isZh) : null
}

export function apiDefaultErrorMessage(code: string | undefined, status: number, isZh = false): string {
  switch (code) {
    case 'FORBIDDEN':
      return metaApiErrorLabel('error.forbidden', isZh)
    case 'UNAUTHENTICATED':
      return metaApiErrorLabel('error.unauthenticated', isZh)
    case 'VALIDATION_ERROR':
      return metaApiErrorLabel('error.validation', isZh)
    // F8A: a stable refusal code, so it gets real copy instead of `API 400` whenever the
    // payload arrives without a message (proxy/trim); with a message the server's own
    // Chinese sentence still wins in parseJson, exactly like VALIDATION_ERROR.
    case 'FIELD_RETYPE_NOT_LOSSLESS':
      return metaApiErrorLabel('error.fieldRetypeNotLossless', isZh)
    // #4b: the automation condition-value refusal (automation-conditions.ts
    // AUTOMATION_CONDITION_VALUE_INVALID_CODE) — same rule as above: real copy when the payload
    // arrives without a message; the server's own sentence still wins in parseJson.
    case 'AUTOMATION_CONDITION_VALUE_INVALID':
      return metaApiErrorLabel('error.automationConditionValueInvalid', isZh)
    // Field retype slice 3b: see apiCodeOwnedErrorMessage below — for this code the client copy is used whether
    // or not the payload carries a message.
    case FIELD_SCHEMA_CHANGED_CODE:
      return metaApiErrorLabel('error.fieldSchemaChanged', isZh)
    default:
      // Gateway-side outage statuses only (F4-B). 500 stays `API 500` on purpose: a
      // 500 is an application bug with a real stack behind it, and telling the user
      // to "try again in a moment" would hide it. Pinned by a spec assertion.
      if (status === 502 || status === 503 || status === 504) {
        // A RESPONSE EXISTS here -- we are reading `status` off it -- so the copy is resolved by
        // the shared discriminator rather than read straight out of the label table. That is not
        // decoration: it makes the `hasHttpResponse === true` arm a PRODUCTION path, so a mutation
        // that makes the discriminator answer "no response received" for a real 503 turns the
        // already-CI-wired F4-B assertions in tests/meta-api-error-labels.spec.ts red. Reading the
        // static entry instead left that arm test-only, and the only spec covering it ran nowhere.
        // `{ status, ok: false }` is the minimal response-shaped witness `hasHttpResponse` accepts.
        return unavailableMessageFor({ status, ok: false }, isZh)
      }
      return `API ${status}`
  }
}

// --- AI shortcut error copy (A3 §2.3) ---

const AI_SHORTCUT_ERROR_KEY_BY_CODE: Record<string, MetaApiErrorLabelKey> = {
  AI_BLOCKED: 'error.aiBlocked',
  RATE_LIMITED: 'error.aiRateLimited',
  AI_QUOTA_EXHAUSTED: 'error.aiQuotaExhausted',
  AI_UNSAFE_INPUT: 'error.aiUnsafeInput',
  AI_PROVIDER_ERROR: 'error.aiProviderError',
  VERSION_CONFLICT: 'error.aiVersionConflict',
  // Field retype slice 3b: the AI run's write is one of the fenced writers (POST …/ai/shortcut/run answers 409
  // with this code). Provider usage is already spent; the output was not written.
  [FIELD_SCHEMA_CHANGED_CODE]: 'error.fieldSchemaChanged',
}

/**
 * UI copy for a known AI shortcut error code (§2.3 table), or null when the
 * code is not an AI state — callers fall back to the raw backend message.
 */
export function aiShortcutErrorMessage(code: string | undefined, isZh: boolean): string | null {
  const key = code ? AI_SHORTCUT_ERROR_KEY_BY_CODE[code] : undefined
  return key ? metaApiErrorLabel(key, isZh) : null
}

/** RATE_LIMITED countdown suffix (the seconds value is numeric data, interpolated raw). */
export function aiRetryCountdown(seconds: number, isZh: boolean): string {
  return isZh ? `${seconds} 秒后可重试` : `Retry in ${seconds}s`
}

// --- AI bulk fill error copy (B-3) ---

// Bulk-specific error codes. Codes SHARED with the per-record path (RATE_LIMITED,
// AI_BLOCKED, AI_QUOTA_EXHAUSTED, AI_PROVIDER_ERROR, AI_UNSAFE_INPUT) delegate to
// aiShortcutErrorMessage so copy is not duplicated.
const AI_BULK_ERROR_KEY_BY_CODE: Record<string, MetaApiErrorLabelKey> = {
  AI_BULK_QUOTA_INSUFFICIENT: 'error.aiBulkQuotaInsufficient',
  BULK_SCOPE_TOO_LARGE: 'error.aiBulkScopeTooLarge',
  AI_BULK_VIEW_FILTER_UNSUPPORTED: 'error.aiBulkViewFilterUnsupported',
  AI_INLINE_CONFIG_REJECTED: 'error.aiBulkInlineConfigRejected',
  FIELD_FORBIDDEN: 'error.aiBulkFieldForbidden',
  // B-4 async-job conflicts.
  ACTIVE_JOB_EXISTS: 'error.aiBulkActiveJobExists',
  BULK_JOB_NOT_COMMITTABLE: 'error.aiBulkJobNotCommittable',
  BULK_JOB_COMMIT_IN_PROGRESS: 'error.aiBulkJobCommitInProgress',
}

/**
 * UI copy for an AI bulk-fill error code, or null when the code is unknown
 * (callers fall back to the raw backend message). Tries the bulk-specific map
 * first, then the shared per-record AI codes (RATE_LIMITED / AI_BLOCKED / …).
 */
export function aiBulkErrorMessage(code: string | undefined, isZh: boolean): string | null {
  const key = code ? AI_BULK_ERROR_KEY_BY_CODE[code] : undefined
  if (key) return metaApiErrorLabel(key, isZh)
  return aiShortcutErrorMessage(code, isZh)
}
