/**
 * iPaaS S3-b2 — the web's sentences cover exactly the reasons the executor can write. The web module is imported
 * live (it has no imports of its own), so a reason added on one side only turns this red.
 */
import { describe, expect, it } from 'vitest'
import { STEP_OUTPUT_OUTCOMES, STEP_OUTPUT_REASON_OUTCOME } from '../../src/multitable/automation-step-outputs'
// eslint-disable-next-line import/no-relative-packages
import { CALL_CONNECTION_REASON_LABELS, callConnectionErrorText, callConnectionStepText } from '../../../../apps/web/src/multitable/callConnectionStepView'

describe('call_connection step sentences', () => {
  it('name every reason, in the server\'s order', () => {
    expect(Object.keys(CALL_CONNECTION_REASON_LABELS)).toEqual(Object.keys(STEP_OUTPUT_REASON_OUTCOME))
  })

  it('read every outcome and every executor error', () => {
    for (const outcome of STEP_OUTPUT_OUTCOMES) expect(callConnectionStepText({ outcome, reason: 'busy' }, true), outcome).not.toBeNull()
    for (const [reason, outcome] of Object.entries(STEP_OUTPUT_REASON_OUTCOME)) expect(callConnectionErrorText(`${outcome}(${reason})`, true), reason).not.toBeNull()
  })
})
