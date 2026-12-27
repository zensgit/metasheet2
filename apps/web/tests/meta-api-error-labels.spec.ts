import { describe, expect, it } from 'vitest'

import {
  FIELD_SCHEMA_CHANGED_CODE,
  META_API_ERROR_LABEL_KEYS,
  aiRetryCountdown,
  aiShortcutErrorMessage,
  apiCodeOwnedErrorMessage,
  apiDefaultErrorMessage,
  apiFieldValidationFallback,
  metaApiErrorLabel,
} from '../src/multitable/utils/meta-api-error-labels'
import { networkUnavailableMessage } from '../src/utils/networkErrors'

describe('meta-api-error-labels', () => {
  it('exposes all API fallback keys in both locales', () => {
    expect(META_API_ERROR_LABEL_KEYS).toEqual([
      'error.forbidden',
      'error.unauthenticated',
      'error.validation',
      'error.fieldValidation',
      // F8A: the server-side lossless-retype whitelist refusal (FIELD_RETYPE_NOT_LOSSLESS).
      'error.fieldRetypeNotLossless',
      // A3 AI shortcut state copy (§2.3) — keyed on error.code.
      'error.aiBlocked',
      'error.aiRateLimited',
      'error.aiQuotaExhausted',
      'error.aiUnsafeInput',
      'error.aiProviderError',
      'error.aiVersionConflict',
      // B-3 AI bulk-fill state copy — bulk-specific error codes.
      'error.aiBulkQuotaInsufficient',
      'error.aiBulkScopeTooLarge',
      'error.aiBulkViewFilterUnsupported',
      'error.aiBulkInlineConfigRejected',
      'error.aiBulkFieldForbidden',
      // B-4 AI bulk async-job lifecycle conflicts.
      'error.aiBulkActiveJobExists',
      'error.aiBulkJobNotCommittable',
      'error.aiBulkJobCommitInProgress',
      // F4-B gateway-outage copy (502/503/504).
      'error.serverRestarting',
      // 客户反馈 #4b: automation condition value does not fit the field type.
      'error.automationConditionValueInvalid',
      // 字段类型转换第 3 刀: 409 FIELD_SCHEMA_CHANGED.
      'error.fieldSchemaChanged',
      // 批量下推: 409 BATCH_SOURCE_CHANGED / BATCH_RECORD_DELETED.
      'error.batchSourceChanged',
      'error.batchRecordDeleted',
    ])

    for (const key of META_API_ERROR_LABEL_KEYS) {
      expect(metaApiErrorLabel(key, false)).toBeTruthy()
      expect(metaApiErrorLabel(key, true)).toBeTruthy()
    }
  })

  it('A3-T8: maps every AI shortcut error code to §2.3 copy in both locales; unknown codes → null', () => {
    const codes = ['AI_BLOCKED', 'RATE_LIMITED', 'AI_QUOTA_EXHAUSTED', 'AI_UNSAFE_INPUT', 'AI_PROVIDER_ERROR', 'VERSION_CONFLICT']
    for (const code of codes) {
      expect(aiShortcutErrorMessage(code, false)).toBeTruthy()
      expect(aiShortcutErrorMessage(code, true)).toBeTruthy()
    }
    // AI_BLOCKED has dedicated readiness copy — never a generic 5xx message.
    expect(aiShortcutErrorMessage('AI_BLOCKED', true)).toContain('管理员')
    // Unknown codes fall back to the raw backend message at the caller.
    expect(aiShortcutErrorMessage('SOMETHING_NEW', false)).toBeNull()
    expect(aiShortcutErrorMessage(undefined, false)).toBeNull()
  })

  it('A3-T8: rate-limit countdown copy interpolates the seconds in both locales', () => {
    expect(aiRetryCountdown(5, false)).toBe('Retry in 5s')
    expect(aiRetryCountdown(5, true)).toBe('5 秒后可重试')
  })

  it('localizes static fallback labels', () => {
    expect(metaApiErrorLabel('error.forbidden', false)).toBe('Insufficient permissions')
    expect(metaApiErrorLabel('error.forbidden', true)).toBe('权限不足')
    expect(metaApiErrorLabel('error.unauthenticated', false)).toBe('Please sign in to continue.')
    expect(metaApiErrorLabel('error.unauthenticated', true)).toBe('请先登录后继续。')
    expect(metaApiErrorLabel('error.validation', false)).toBe('Please check the submitted data and try again.')
    expect(metaApiErrorLabel('error.validation', true)).toBe('请检查提交的数据后重试。')
  })

  it('localizes field validation fallbacks', () => {
    expect(apiFieldValidationFallback(false)).toBe('Validation failed')
    expect(apiFieldValidationFallback(true)).toBe('验证失败')
    expect(apiFieldValidationFallback()).toBe('Validation failed')
  })

  it('maps API error codes to localized fallback messages', () => {
    expect(apiDefaultErrorMessage('FORBIDDEN', 403, false)).toBe('Insufficient permissions')
    expect(apiDefaultErrorMessage('FORBIDDEN', 403, true)).toBe('权限不足')
    expect(apiDefaultErrorMessage('UNAUTHENTICATED', 401, true)).toBe('请先登录后继续。')
    expect(apiDefaultErrorMessage('VALIDATION_ERROR', 422, true)).toBe('请检查提交的数据后重试。')
    // F8A: a stable refusal code gets real copy in BOTH locales instead of `API 400`
    // (the server's own Chinese message still wins in parseJson when one is present).
    expect(apiDefaultErrorMessage('FIELD_RETYPE_NOT_LOSSLESS', 400, true))
      .toBe('这样改字段类型会让已有数据不可读，已被拒绝。只允许无损的类型转换。')
    expect(apiDefaultErrorMessage('FIELD_RETYPE_NOT_LOSSLESS', 400, false))
      .toBe('This field type change would make the existing data unreadable, so it was refused. Only lossless conversions are allowed.')
    // values-free: the copy names no field id
    expect(apiDefaultErrorMessage('FIELD_RETYPE_NOT_LOSSLESS', 400, true)).not.toMatch(/fld[_-]/)
    // 客户反馈 #4b: the automation condition-value refusal code gets format-naming copy in both locales.
    expect(apiDefaultErrorMessage('AUTOMATION_CONDITION_VALUE_INVALID', 400, true))
      .toBe('条件值与字段类型不匹配（日期请填 YYYY-MM-DD，日期时间请填 YYYY-MM-DD HH:mm，数字只填数字）。')
    expect(apiDefaultErrorMessage('AUTOMATION_CONDITION_VALUE_INVALID', 400, false))
      .toBe('A condition value does not match its field type (dates use YYYY-MM-DD, date-times YYYY-MM-DD HH:mm, numbers digits only).')
    expect(apiDefaultErrorMessage('AUTOMATION_CONDITION_VALUE_INVALID', 400, true)).not.toMatch(/fld[_-]/)
  })

  it('AUTH_UNAVAILABLE: says that trying again helps', () => {
    expect(apiCodeOwnedErrorMessage('AUTH_UNAVAILABLE', true)).toBe('服务暂时不可用，请稍后重试')
    expect(apiCodeOwnedErrorMessage('AUTH_UNAVAILABLE', false)).toMatch(/try again/i)
  })

  // Field retype slice 3b — the write was refused because its column changed type while it waited.
  it('FIELD_SCHEMA_CHANGED: one plain sentence per locale, owned by the client, values-free', () => {
    const zh = '这一列刚刚被改成了别的类型，你这次的修改没有保存。请刷新页面后重新修改。'
    const en = 'This column was just changed to another type, so your edit was not saved. Refresh the page and edit again.'
    expect(FIELD_SCHEMA_CHANGED_CODE).toBe('FIELD_SCHEMA_CHANGED')
    // the copy the client uses INSTEAD of the server's message
    expect(apiCodeOwnedErrorMessage('FIELD_SCHEMA_CHANGED', true)).toBe(zh)
    expect(apiCodeOwnedErrorMessage('FIELD_SCHEMA_CHANGED', false)).toBe(en)
    expect(apiCodeOwnedErrorMessage('FIELD_SCHEMA_CHANGED')).toBe(en)
    // and the same copy when the payload arrived without a message
    expect(apiDefaultErrorMessage('FIELD_SCHEMA_CHANGED', 409, true)).toBe(zh)
    expect(apiDefaultErrorMessage('FIELD_SCHEMA_CHANGED', 409, false)).toBe(en)
    // the AI run surface reads its copy by code
    expect(aiShortcutErrorMessage('FIELD_SCHEMA_CHANGED', true)).toBe(zh)
    // plain: no code, no lock vocabulary, no field id — and it says the edit was NOT saved
    for (const copy of [zh, en]) expect(copy).not.toMatch(/FIELD_SCHEMA|fld[_-]|409|fence|栅栏|锁/)
    expect(zh).toContain('没有保存')
    expect(en).toContain('not saved')
  })

  // 批量下推: the server writes these two refusals in Chinese only, and both tell the user what to do next.
  it('BATCH_SOURCE_CHANGED and BATCH_RECORD_DELETED: one sentence per locale, owned by the client, values-free', () => {
    const copy = {
      BATCH_SOURCE_CHANGED: ['记录已变化，请重新读取本组并确认后重试。', 'The records changed. Reload this group and check it before sending again.'],
      BATCH_RECORD_DELETED: ['本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次。',
        'A record in this group was deleted, so the group cannot be sent. Restore the record and refresh the status, or select records for a new batch.'],
    }
    for (const [code, [zh, en]] of Object.entries(copy)) {
      expect([apiCodeOwnedErrorMessage(code, true), apiCodeOwnedErrorMessage(code, false), apiCodeOwnedErrorMessage(code)]).toEqual([zh, en, en])
      for (const sentence of [zh, en]) expect(sentence).not.toMatch(/BATCH_|409|rec[_-]|revision/)
    }
  })

  it('only FIELD_SCHEMA_CHANGED and the two batch refusals have copy the client owns: every other code leaves the server message alone', () => {
    for (const code of ['VERSION_CONFLICT', 'RECOVERY_IN_PROGRESS', 'LINK_WRITER_FENCE_PLAN_CHANGED', 'VALIDATION_ERROR', 'FORBIDDEN', 'FIELD_RETYPE_NOT_LOSSLESS', 'field_schema_changed',
      'BATCH_REQUEST_CHANGED', 'BATCH_OWNER_CHANGED', 'BATCH_DRY_RUN_SOURCE_CHANGED', 'batch_source_changed', 'SOMETHING_NEW', '']) {
      expect([code, apiCodeOwnedErrorMessage(code, true)]).toEqual([code, null])
    }
    expect(apiCodeOwnedErrorMessage(undefined, true)).toBeNull()
  })

  it('keeps unknown API status fallback technical and locale-neutral', () => {
    expect(apiDefaultErrorMessage('SOMETHING_NEW', 418, false)).toBe('API 418')
    expect(apiDefaultErrorMessage('SOMETHING_NEW', 418, true)).toBe('API 418')
    expect(apiDefaultErrorMessage(undefined, 500, true)).toBe('API 500')
  })

  // F4-B: during a backend outage nginx answers 502/503/504 with no JSON body, so
  // client.ts falls through to apiDefaultErrorMessage and the red toast used to read
  // "API 502". Gateway statuses now get human copy; 500 deliberately does not.
  it('F4-B: 502/503/504 get neutral human copy in both locales', () => {
    for (const status of [502, 503, 504]) {
      expect(apiDefaultErrorMessage(undefined, status, true)).toBe('服务暂时不可用，请稍后重试')
      expect(apiDefaultErrorMessage(undefined, status, false))
        .toBe('The service is temporarily unavailable. Please try again in a moment.')
      expect(apiDefaultErrorMessage(undefined, status, true)).not.toBe(`API ${status}`)
      // Neutral by owner ruling: the copy must not announce an upgrade.
      expect(apiDefaultErrorMessage(undefined, status, true)).not.toContain('升级')
      expect(apiDefaultErrorMessage(undefined, status, false).toLowerCase()).not.toContain('upgrad')
    }
    // A gateway code with the same status resolves identically.
    expect(apiDefaultErrorMessage('BAD_GATEWAY', 502, true)).toBe('服务暂时不可用，请稍后重试')
    expect(apiDefaultErrorMessage('GATEWAY_TIMEOUT', 504, true)).toBe('服务暂时不可用，请稍后重试')
  })

  it('F4-B BOUNDARY: 500 and 501 stay `API <status>` — an app bug must not read as "retry in a moment"', () => {
    expect(apiDefaultErrorMessage(undefined, 500, true)).toBe('API 500')
    expect(apiDefaultErrorMessage(undefined, 500, false)).toBe('API 500')
    expect(apiDefaultErrorMessage('INTERNAL_ERROR', 500, true)).toBe('API 500')
    expect(apiDefaultErrorMessage(undefined, 501, true)).toBe('API 501')
    expect(apiDefaultErrorMessage(undefined, 505, true)).toBe('API 505')
  })

  // P5 CONTRACT (cross-module, REPLACES the old F4-B "one wording, two layers" ruling).
  // On 2026-09-14 the customer link to the 222 host dropped; every action rendered the
  // gateway sentence, so the customer reported "delete is broken" instead of "my network
  // is down". The two layers now say two different things, and the split is only real if
  // something forbids them from converging again — that is this test.
  it('P5 CONTRACT: no-response copy and gateway-status copy are DIFFERENT, per locale', () => {
    expect(networkUnavailableMessage(false)).not.toBe(metaApiErrorLabel('error.serverRestarting', false))
    expect(networkUnavailableMessage(true)).not.toBe(metaApiErrorLabel('error.serverRestarting', true))
    expect(networkUnavailableMessage(false)).not.toBe(apiDefaultErrorMessage(undefined, 502, false))
    expect(networkUnavailableMessage(true)).not.toBe(apiDefaultErrorMessage(undefined, 503, true))
    expect(networkUnavailableMessage(false)).not.toBe(apiDefaultErrorMessage(undefined, 504, false))
    // Each side pinned to its literal, so silently rewriting either one turns this red.
    expect(networkUnavailableMessage(false)).toBe('Cannot reach the server (no response received). Check your network connection, or try again later.')
    expect(networkUnavailableMessage(true)).toBe('无法连接服务器（未收到任何响应），请检查网络或稍后重试')
    expect(metaApiErrorLabel('error.serverRestarting', false)).toBe('The service is temporarily unavailable. Please try again in a moment.')
    expect(metaApiErrorLabel('error.serverRestarting', true)).toBe('服务暂时不可用，请稍后重试')
    // The gateway sentence must never claim the network is unreachable, in either locale.
    expect(metaApiErrorLabel('error.serverRestarting', true)).not.toContain('无法连接')
    expect(metaApiErrorLabel('error.serverRestarting', false).toLowerCase()).not.toContain('cannot reach')
    // The EN/zh pair must stay two distinct strings (a copy-paste slip is a real failure mode).
    expect(networkUnavailableMessage(true)).not.toBe(networkUnavailableMessage(false))
  })

  // apiDefaultErrorMessage no longer READS the label table for gateway statuses -- it asks the
  // shared discriminator (`unavailableMessageFor({ status, ok: false }, ...)`), which is what makes
  // the "a response exists" arm a production path instead of a test-only contract. That leaves two
  // faces of one sentence -- the label-table entry (exported through META_API_ERROR_LABEL_KEYS) and
  // what the gateway branch actually emits -- so this pins them EQUAL. Rewriting either face alone
  // turns it red; both are spreads of utils/networkErrors.ts's SERVICE_UNAVAILABLE_COPY today.
  it('P5: the gateway branch emits exactly the `error.serverRestarting` label, in both locales', () => {
    for (const status of [502, 503, 504]) {
      expect(apiDefaultErrorMessage(undefined, status, true)).toBe(metaApiErrorLabel('error.serverRestarting', true))
      expect(apiDefaultErrorMessage(undefined, status, false)).toBe(metaApiErrorLabel('error.serverRestarting', false))
    }
  })

  it('F4-B REGRESSION: the code-keyed branches still win over the new status branch', () => {
    expect(apiDefaultErrorMessage('FORBIDDEN', 502, true)).toBe('权限不足')
    expect(apiDefaultErrorMessage('UNAUTHENTICATED', 503, true)).toBe('请先登录后继续。')
    expect(apiDefaultErrorMessage('VALIDATION_ERROR', 504, true)).toBe('请检查提交的数据后重试。')
  })
})
