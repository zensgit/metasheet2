/**
 * iPaaS S3-b2 — the web's sentences cover exactly the reasons the executor can write. The web module is imported
 * live (it has no imports of its own), so a reason added on one side only turns this red.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { STEP_OUTPUT_OUTCOMES, STEP_OUTPUT_REASON_OUTCOME } from '../../src/multitable/automation-step-outputs'
// eslint-disable-next-line import/no-relative-packages
import { CALL_CONNECTION_ERROR_CLASS_LABELS, CALL_CONNECTION_REASON_LABELS, CALL_CONNECTION_SAVE_REFUSAL_LABELS, callConnectionErrorText, callConnectionSaveRefusalText, callConnectionStepText } from '../../../../apps/web/src/multitable/callConnectionStepView'

describe('call_connection step sentences', () => {
  it('name every reason, in the server\'s order', () => {
    expect(Object.keys(CALL_CONNECTION_REASON_LABELS)).toEqual(Object.keys(STEP_OUTPUT_REASON_OUTCOME))
  })

  it('read every outcome and every executor error', () => {
    for (const outcome of STEP_OUTPUT_OUTCOMES) expect(callConnectionStepText({ outcome, reason: 'busy' }, true), outcome).not.toBeNull()
    for (const [reason, outcome] of Object.entries(STEP_OUTPUT_REASON_OUTCOME)) expect(callConnectionErrorText(`${outcome}(${reason})`, true), reason).not.toBeNull()
  })

  it('name every error class of the call itself', () => {
    const read = (file: string) => readFileSync(resolve(__dirname, '../..', file), 'utf8')
    const sources = ['src/core/connection-call-port.ts', '../../plugins/plugin-integration-core/lib/connection-call-service.cjs'].map(read).join()
    // The failures of the read below it that a person can act on. A renamed code would silently show as a bare code.
    const readFailures = ['READ_SOURCE_PROBE_AUTH_FAILED', 'READ_SOURCE_PROBE_NETWORK_FAILED', 'READ_SOURCE_PROBE_SHAPE_MISMATCH']
    const readCodes = read('../../plugins/plugin-integration-core/lib/read-source-probe-contract.cjs')
    for (const code of readFailures) expect(readCodes).toContain(`'${code}'`)
    expect(Object.keys(CALL_CONNECTION_ERROR_CLASS_LABELS).sort())
      .toEqual([...new Set(sources.match(/(?<=')CONNECTION_CALL_[A-Z_]+(?=')/g)), ...readFailures].sort())
  })
})

describe('save refusals', () => {
  const gate = readFileSync(resolve(__dirname, '../../src/multitable/automation-call-connection-save.ts'), 'utf8')

  it('name every code the gate writes, but the generic one', () => {
    const codes = new Set([...gate.matchAll(/\bcode: '([A-Z_]+)'/g)].map((match) => match[1]))
    codes.delete('VALIDATION_ERROR')
    expect(codes.size).toBeGreaterThan(0)
    expect(Object.keys(CALL_CONNECTION_SAVE_REFUSAL_LABELS).sort()).toEqual([...codes].sort())
  })

  it('say why a read cannot be used, and show no setting name or path', () => {
    // The gate's own sentence, so that a change of its shape is seen here.
    const sentence = /message: `(\$\{path\}\.operation [^`]+)`/.exec(gate)?.[1]
    expect(sentence).toContain('(${reason})')
    const message = sentence!.replace('${path}', 'actions[0].config').replace('${reason}', 'system_inactive')
    const error = Object.assign(new Error(message), { code: 'CALL_CONNECTION_OPERATION_UNAVAILABLE' })
    expect(callConnectionSaveRefusalText(error, true)).toBe('规则没有保存：规则创建人用不了其中一个读取（连接已停用）。')
    expect(callConnectionSaveRefusalText(error, false)).toBe('The rule was not saved: its creator cannot use one of its reads (the connection is disabled).')
    for (const code of Object.keys(CALL_CONNECTION_SAVE_REFUSAL_LABELS)) {
      for (const isZh of [true, false]) expect(callConnectionSaveRefusalText({ code, message: 'actions[0] X_ENABLED' }, isZh), code).not.toMatch(/_|actions/)
    }
    for (const other of [null, 'x', new Error('x'), { code: 'VALIDATION_ERROR', message: 'x' }, { code: 'constructor' }]) expect(callConnectionSaveRefusalText(other, true)).toBeNull()
  })
})
