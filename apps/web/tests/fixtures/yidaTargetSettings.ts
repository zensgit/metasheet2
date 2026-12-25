import { STOCK_PREP_YIDA_SOURCE_FIELDS } from '../../src/services/integration/yidaSetupMapping'
import { buildTargetMapping, targetMappingRows, type YidaTargetSetting } from '../../src/services/integration/yidaTargetSettings'
import type { MetaField } from '../../src/multitable/types'

export const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU4tT1dORVIiLCJ0ZW5hbnRJZCI6IlNZTi1PUkcifQ.c3ludGhldGlj'
export const id = (n: number) => '11111111-1111-4111-8111-' + String(n).padStart(12, '0')
export const commandId = id(80)
export const connection = { name: '示例应用连接', connectionId: id(90), appType: 'APP_SYN', appKeyHint: 'SY**01', executorHint: 'SY**ER', version: 1 }
export const fields: MetaField[] = STOCK_PREP_YIDA_SOURCE_FIELDS.slice(0, 8).map((source, i) => ({
  id: 'column' + i, name: source.label, type: source.type,
}))
export const target = (slot: number) => ({ slot, targetRef: id(slot), appType: connection.appType, formUuid: 'FORM-' + slot })
export const catalog = (slot: number) => ({
  connectionId: connection.connectionId, appType: connection.appType, formUuid: target(slot).formUuid,
  fields: fields.slice(0, slot === 1 ? 8 : 5).map((field, i) => ({ fieldId: 'component' + i, label: field.name,
    componentName: field.type === 'number' ? 'NumberField' : 'TextField', parentId: null })),
})
export function setting(slot: number, override: Partial<YidaTargetSetting> = {}): YidaTargetSetting {
  const dir = catalog(slot)
  const rows = targetMappingRows(dir, fields, slot === 1)
  return { sheetId: 'sheet1', targetRef: id(slot), connectionId: connection.connectionId, name: '目标' + slot,
    enabled: true, version: 1, ...buildTargetMapping(dir, rows, fields, slot === 1), ...override }
}
/** One sheet's settings as the server lists them, with the columns this account may use. */
export const settingsList = (settings: unknown[], columnIds: unknown = fields.map(field => field.id)) => ({ settings, columnIds })
export const draft = (slot: number) => ({ targetRef: id(10 + slot), operationId: id(20 + slot), status: 'unverified',
  identityKind: 'local-unverified', canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false,
  rowCount: 1, rows: [{ index: 0, rowKey: id(30 + slot) }], reused: false })
export const initialized = { commandId, status: 'initialized', draft: draft(1), canSend: false, tokenIssued: false,
  externalWriteAttempted: false, sendEnabled: true, connectionTestEnabled: true, formFieldsReadEnabled: true,
  multiTargetEnabled: true, savedConnectionsEnabled: true }
export const list = (slots = [1, 2, 3], registered: unknown = null) => ({ targets: slots.map(target), registered,
  canSend: false, tokenIssued: false, externalWriteAttempted: false })
export const preview = (slot: number) => ({
  operationId: id(20 + slot), rowKey: id(30 + slot), planDigest: 'a'.repeat(64), rowPayloadDigest: 'b'.repeat(64),
  target: { targetRef: id(slot), appType: connection.appType, formUuid: target(slot).formUuid,
    identityKind: 'owner-attested-single-target', evidenceVersion: 1, reviewRef: 'REVIEW' },
  payload: Object.fromEntries(catalog(slot).fields.map((f, i) => [f.fieldId, i === 7 ? 2 : '示例-' + slot + '-' + i])),
  policy: { intent: 'create', maxAttempts: 1, maxTtlMs: 900000, requiresExplicitConfirmation: true, unknownMustNotRetry: true },
  canSend: false, externalWriteAttempted: false,
})
export function approval(slot: number, admitted = false) {
  const now = Date.now()
  return { grantId: id(40 + slot), operationId: id(20 + slot), rowKey: id(30 + slot), targetRef: id(slot),
    approvedAt: now, expiresAt: now + 900000, maxAttempts: 1, remainingAttempts: admitted ? 0 : 1,
    status: admitted ? 'admitted' : 'approved', revoked: false, admissionId: admitted ? id(50 + slot) : null,
    ledgerId: admitted ? id(60 + slot) : null, canSend: false, externalWriteAttempted: false }
}
export function observation(slot: number, status: string, retry = false) {
  return { approval: approval(slot, true), delivery: { id: id(60 + slot), status, durable: true },
    ...(retry ? { retryAvailable: true } : {}) }
}
export function submitted(slot: number, status: string, retry = false) {
  return { ...observation(slot, status, retry), status, durable: true, externalWriteAttempted: !retry, reused: false, businessVerified: false }
}
export const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), { status, headers: { 'Content-Type': 'application/json' } })
