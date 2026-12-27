import { describe, expect, it } from 'vitest'
import {
  buildCallConnectionConfig,
  callConnectionDraftFromConfig,
  checkCallConnectionRequest,
} from '../src/multitable/callConnectionAuthoring'

describe('row fill in a connection read', () => {
  const operation = { kind: 'read_source_config', configId: 'orders', workspaceId: null }
  const columns = { item: 'number' }
  const writeBack = { amount: 'qty' }
  const config = { operation, inputs: { key: '{{row.item}}' }, rowInput: { columns, writeBack, forEditors: true } }
  const path = 'actions[0].config'

  it('keeps the offer through the draft, save and request check, without resending the stored binding', () => {
    const draft = callConnectionDraftFromConfig({ ...config, binding: { principalId: 'creator' } })
    const saved = buildCallConnectionConfig(draft)
    expect(saved).toEqual(config)
    expect(checkCallConnectionRequest(saved, path)).toEqual({ request: config })
    draft.ccWriteBack = []
    expect(buildCallConnectionConfig(draft).rowInput).toEqual({ columns })
  })

  it.each([false, 'true', 1, null])('refuses forEditors set to %j', (forEditors) => {
    const rowInput = { columns, writeBack, forEditors }
    expect(checkCallConnectionRequest({ ...config, rowInput }, path)).toMatchObject({ code: 'row_input' })
  })

  it('refuses an offer without a target, even with a valid input column', () => {
    for (const rowInput of [{ columns, forEditors: true }, { columns, writeBack: {}, forEditors: true }]) {
      expect(checkCallConnectionRequest({ ...config, rowInput }, path)).toMatchObject({ code: 'row_input' })
    }
    expect(checkCallConnectionRequest({ ...config, forEditors: true }, path)).toMatchObject({ code: 'unknown_key' })
  })
})
