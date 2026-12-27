import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  MultitableApiClient,
  normalizeMultitableComment,
  normalizeMultitableCommentFieldId,
  normalizeMultitableCommentIdentity,
  normalizeMultitableCommentMentions,
  parseRetryAfterMs,
  setMultitableApiErrorLocaleResolver,
} from '../src/multitable/api/client'
import type { AutomationRule } from '../src/multitable/types'

describe('MultitableApiClient', () => {
  it('loads bound material context and preserves a null unbound result', async () => {
    const data = { batchId: 'b', sheetId: 's', viewId: 'v', projectNo: 'qa', fields: [], rows: [] }
    const fetchFn = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: null })))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.getStockPrepFlowContext('instance /1')).resolves.toEqual(data)
    await expect(client.getStockPrepFlowContext('ordinary')).resolves.toBeNull()
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/stock-prep-flow-context/instance%20%2F1')
  })

  it('retries only the pinned handoff flow and version', async () => {
    const data = { id: 'batch', version: 4 }
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data })))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.retryStockPrepFlow('sheet', 'batch', 'op', 3, 'entry', 'attempt')).resolves.toEqual(data)
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/sheets/sheet/stock-prep-handoffs/batch/retry-flow')
    expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({ operationId: 'op', expectedVersion: 3, phase: 'entry', expectedFlowId: 'attempt' })
  })

  // 客户反馈 2026-10-21 item 1 (review round 1): the DingTalk person-recipient preflight wire contract.
  it('posts typed recipient ids to the preflight and keeps only strict booleans per id', async () => {
    const items = [
      { userId: 'user_fake_a', exists: true, active: true, dingtalkLinked: false, name: 'should not pass through' },
      { userId: 'user_fake_b', exists: 'yes', active: 1, dingtalkLinked: null },
      { exists: true },
    ]
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { items } })))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.getDingTalkPersonRecipientStatus('sheet 1', ['user_fake_a', 'user_fake_b'])).resolves.toEqual([
      { userId: 'user_fake_a', exists: true, active: true, dingtalkLinked: false },
      { userId: 'user_fake_b', exists: false, active: false, dingtalkLinked: false },
    ])
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/sheets/sheet%201/automations/dingtalk-person-recipient-status')
    expect(fetchFn.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ userIds: ['user_fake_a', 'user_fake_b'] }) })
  })

  it('accepts only an explicit record-restore identity from the server', async () => {
    const result = { restored: 'r1', sheetId: 's1' }
    const client = new MultitableApiClient({ fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: result }))) })
    await expect(client.restoreDeletedRecord('r1')).resolves.toEqual(result)
  })

  it.each([{}, { sheetId: 's1' }, { restored: 'other', sheetId: 's1' }, { restored: 'r1', sheetId: '' }])('does not fabricate success for an invalid record-restore result', async (data) => {
    const client = new MultitableApiClient({ fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data }))) })
    await expect(client.restoreDeletedRecord('r1')).rejects.toThrow('Invalid record restore response')
  })

  it('lists soft-deleted sheets within the requested base and preserves opaque pagination', async () => {
    const data = { sheets: [{ id: 's1', baseId: 'b1', name: 'Orders', description: null, deletedAt: '2026-09-14T08:00:00.000Z' }], nextCursor: 'opaque-next' }
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data })))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.listDeletedSheets('b1', { cursor: 'opaque+cursor', limit: 20 })).resolves.toEqual(data)
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/bases/b1/trash?cursor=opaque%2Bcursor&limit=20')
  })

  it.each([
    { sheets: null, nextCursor: null },
    { sheets: [], nextCursor: '' },
    { sheets: [], nextCursor: 12 },
    { sheets: [{ baseId: 'b1', name: 'Orders', description: null, deletedAt: '2026-09-14T08:00:00.000Z' }], nextCursor: null },
    { sheets: [{ id: 's1', baseId: 'other', name: 'Orders', description: null, deletedAt: '2026-09-14T08:00:00.000Z' }], nextCursor: null },
    { sheets: [{ id: 's1', baseId: 'b1', name: 'Orders', description: null, deletedAt: 'invalid' }], nextCursor: null },
  ])('rejects malformed or wrong-base sheet recycle-bin responses', async (data) => {
    const client = new MultitableApiClient({ fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data }))) })
    await expect(client.listDeletedSheets('b1')).rejects.toThrow('Invalid deleted sheets response')
  })

  beforeEach(() => {
    setMultitableApiErrorLocaleResolver(undefined)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-25T12:00:00.000Z'))
  })

  afterEach(() => {
    setMultitableApiErrorLocaleResolver(undefined)
    vi.useRealTimers()
  })

  it('handles resolveComment 204 responses', async () => {
    const client = new MultitableApiClient({
      fetchFn: vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
    })

    await expect(client.resolveComment('c1')).resolves.toBeUndefined()
  })

  it('normalizes form share candidate DingTalk status fields', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      expect(input).toBe('/api/multitable/sheets/sheet_1/form-share-candidates?q=lin&limit=8')
      return new Response(JSON.stringify({
        ok: true,
        data: {
          items: [
            {
              subjectType: 'user',
              subjectId: 'user_1',
              label: 'Lin Lan',
              subtitle: 'lin@example.com',
              isActive: true,
              accessLevel: 'write',
              dingtalkBound: true,
              dingtalkGrantEnabled: false,
              dingtalkPersonDeliveryAvailable: true,
            },
            {
              subjectType: 'member-group',
              subjectId: 'group_1',
              label: 'Sales Team',
              subtitle: '3 members',
              isActive: true,
              dingtalkBound: null,
              dingtalkGrantEnabled: null,
              dingtalkPersonDeliveryAvailable: null,
            },
          ],
          total: 2,
          limit: 8,
          query: 'lin',
        },
      }), { status: 200 })
    })
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listFormShareCandidates('sheet_1', { q: 'lin', limit: 8 })).resolves.toEqual({
      items: [
        {
          subjectType: 'user',
          subjectId: 'user_1',
          label: 'Lin Lan',
          subtitle: 'lin@example.com',
          isActive: true,
          accessLevel: 'write',
          dingtalkBound: true,
          dingtalkGrantEnabled: false,
          dingtalkPersonDeliveryAvailable: true,
        },
        {
          subjectType: 'member-group',
          subjectId: 'group_1',
          label: 'Sales Team',
          subtitle: '3 members',
          isActive: true,
          accessLevel: null,
          dingtalkBound: null,
          dingtalkGrantEnabled: null,
          dingtalkPersonDeliveryAvailable: null,
        },
      ],
      total: 2,
      limit: 8,
      query: 'lin',
      // #5795 markers default to "not truncated / term given" when the server omits them
      hasMore: false,
      requiresQuery: false,
      minQueryLength: 1,
    })
  })

  // #5795: both roster-shaped candidate reads are search-required and capped; the client passes the
  // server's values-free markers through so the UI can tell "type to search" from "no match".
  it('passes the form-share candidate requiresQuery / hasMore markers through', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      const q = new URL(input, 'http://fake.invalid').searchParams.get('q')
      return new Response(JSON.stringify({
        ok: true,
        data: q
          ? { items: [], total: 0, limit: 20, query: q, hasMore: true, requiresQuery: false, minQueryLength: 1 }
          : { items: [], total: 0, limit: 20, query: '', hasMore: false, requiresQuery: true, minQueryLength: 1 },
      }), { status: 200 })
    })
    const client = new MultitableApiClient({ fetchFn })

    const blank = await client.listFormShareCandidates('sheet_1', { q: '' })
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/sheets/sheet_1/form-share-candidates')
    expect(blank).toMatchObject({ items: [], requiresQuery: true, hasMore: false, minQueryLength: 1 })
    const typed = await client.listFormShareCandidates('sheet_1', { q: 'f' })
    expect(typed).toMatchObject({ requiresQuery: false, hasMore: true, query: 'f' })
  })

  it('passes the comment mention-candidate markers through and never invents a population count', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      const q = new URL(input, 'http://fake.invalid').searchParams.get('q')
      return new Response(JSON.stringify({
        ok: true,
        data: q
          ? {
              items: [{ id: 'u_fake', label: 'Fake Person', subtitle: 'fake@example.invalid' }],
              total: 1,
              limit: 20,
              query: q,
              hasMore: true,
              requiresQuery: false,
              minQueryLength: 1,
            }
          : { items: [], total: 0, limit: 20, query: '', hasMore: false, requiresQuery: true, minQueryLength: 1 },
      }), { status: 200 })
    })
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listCommentMentionSuggestions({ spreadsheetId: 'sheet_1', q: '', limit: 20 })).resolves.toEqual({
      items: [], total: 0, limit: 20, query: '', hasMore: false, requiresQuery: true, minQueryLength: 1,
    })
    expect(fetchFn.mock.calls[0][0]).toBe('/api/comments/mention-candidates?spreadsheetId=sheet_1&limit=20')
    await expect(client.listCommentMentionSuggestions({ spreadsheetId: 'sheet_1', q: 'fa', limit: 20 })).resolves.toEqual({
      items: [{ id: 'u_fake', label: 'Fake Person', subtitle: 'fake@example.invalid' }],
      total: 1,
      limit: 20,
      query: 'fa',
      hasMore: true,
      requiresQuery: false,
      minQueryLength: 1,
    })
  })

  // #5809: the import resolvers rely on the server's exact modes; a client that silently dropped
  // `match` would fall back to the substring search and the ceiling could hide the real owner.
  it('sends match=exact on the person-field directory lookup', async () => {
    const fetchFn = vi.fn(async (_input: string) => new Response(JSON.stringify({
      ok: true,
      data: { items: [], total: 0, query: 'x', hasMore: false, requiresQuery: false, minQueryLength: 1 },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.listPersonFieldDirectory('s', 'f', { q: 'x', match: 'exact' })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/sheets/s/person-fields/f/directory?q=x&match=exact')
  })

  it('sends match=exact-email on the mention-candidate lookup', async () => {
    const fetchFn = vi.fn(async (_input: string) => new Response(JSON.stringify({
      ok: true,
      data: { items: [], total: 0, limit: 50, query: 'a@b.c', hasMore: false, requiresQuery: false, minQueryLength: 1 },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.listCommentMentionSuggestions({ spreadsheetId: 's', q: 'a@b.c', limit: 50, match: 'exact-email' })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0][0]).toBe('/api/comments/mention-candidates?spreadsheetId=s&q=a%40b.c&limit=50&match=exact-email')
  })

  it('normalizes automation rule list responses from snake_case API rows', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      expect(input).toBe('/api/multitable/sheets/sheet_1/automations')
      return new Response(JSON.stringify({
        ok: true,
        data: {
          rules: [{
            id: 'atr_1',
            sheet_id: 'sheet_1',
            name: 'DingTalk group',
            trigger_type: 'record.created',
            trigger_config: {},
            action_type: 'send_dingtalk_group_message',
            action_config: { destinationId: 'dt_1' },
            enabled: true,
            created_at: '2026-04-21T00:00:00.000Z',
            updated_at: '2026-04-21T00:01:00.000Z',
            created_by: 'user_1',
            conditions: { conjunction: 'AND', conditions: [] },
            actions: [{
              type: 'send_dingtalk_group_message',
              config: {
                destinationIds: ['dt_1'],
                titleTemplate: 'Please fill',
                bodyTemplate: 'Open form',
              },
            }],
          }],
        },
      }), { status: 200 })
    })
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listAutomationRules('sheet_1')).resolves.toEqual([{
      id: 'atr_1',
      sheetId: 'sheet_1',
      name: 'DingTalk group',
      triggerType: 'record.created',
      triggerConfig: {},
      trigger: {
        type: 'record.created',
        config: {},
      },
      actionType: 'send_dingtalk_group_message',
      actionConfig: { destinationId: 'dt_1' },
      enabled: true,
      createdAt: '2026-04-21T00:00:00.000Z',
      updatedAt: '2026-04-21T00:01:00.000Z',
      createdBy: 'user_1',
      executionMode: null,
      conditions: { conjunction: 'AND', conditions: [] },
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIds: ['dt_1'],
          titleTemplate: 'Please fill',
          bodyTemplate: 'Open form',
        },
      }],
    }])
  })

  it('unwraps automation create rule envelopes before returning the rule', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: {
        rule: {
          id: 'atr_new',
          sheetId: 'sheet_1',
          name: 'Advanced group',
          triggerType: 'record.created',
          triggerConfig: {},
          actionType: 'send_dingtalk_group_message',
          actionConfig: { destinationId: 'dt_1' },
          actions: [{
            type: 'send_dingtalk_group_message',
            config: {
              destinationIds: ['dt_1'],
              titleTemplate: 'Please fill',
              bodyTemplate: 'Open form',
            },
          }],
          enabled: true,
        },
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    const input: Omit<AutomationRule, 'id' | 'sheetId' | 'enabled' | 'createdAt' | 'updatedAt' | 'createdBy'> = {
      name: 'Advanced group',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'send_dingtalk_group_message',
      actionConfig: { destinationId: 'dt_1' },
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIds: ['dt_1'],
          titleTemplate: 'Please fill',
          bodyTemplate: 'Open form',
        },
      }],
    }

    const rule = await client.createAutomationRule('sheet_1', input)

    expect(rule).toMatchObject({
      id: 'atr_new',
      sheetId: 'sheet_1',
      actionType: 'send_dingtalk_group_message',
      actions: [{
        type: 'send_dingtalk_group_message',
        config: {
          destinationIds: ['dt_1'],
          titleTemplate: 'Please fill',
          bodyTemplate: 'Open form',
        },
      }],
    })
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/sheets/sheet_1/automations', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(input),
    }))
  })

  it('A6-1: createAutomationRule sends executionMode in the body and reads execution_mode back', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: {
        rule: {
          id: 'atr_job', sheetId: 'sheet_1', name: 'job rule',
          triggerType: 'record.created', triggerConfig: {},
          actionType: 'update_record', actionConfig: {}, enabled: true,
          execution_mode: 'workflow_job_v1', // server response (snake_case tolerated by the mapper)
        },
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    const input: Omit<AutomationRule, 'id' | 'sheetId' | 'enabled' | 'createdAt' | 'updatedAt' | 'createdBy'> = {
      name: 'job rule',
      triggerType: 'record.created',
      triggerConfig: {},
      actionType: 'update_record',
      actionConfig: {},
      executionMode: 'workflow_job_v1',
    }

    const rule = await client.createAutomationRule('sheet_1', input)

    // outbound: the opt-in survives in the request body verbatim (exact-match guards the drop).
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/sheets/sheet_1/automations', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(input),
    }))
    // inbound: the mapper reads execution_mode → executionMode so the editor can reflect state.
    expect(rule.executionMode).toBe('workflow_job_v1')
  })

  it('A6-1: updateAutomationRule sends executionMode in the PATCH body', async () => {
    // Symmetric guard for the update path: if the client ever grows a body whitelist, this
    // catches a dropped executionMode on PATCH the same way the create test guards POST.
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { rule: {} } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.updateAutomationRule('sheet_1', 'atr_1', { executionMode: 'workflow_job_v1' })

    expect(fetchFn).toHaveBeenCalledWith(
      '/api/multitable/sheets/sheet_1/automations/atr_1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ executionMode: 'workflow_job_v1' }),
      }),
    )
  })

  it('updates and deletes comments through dedicated endpoints', async () => {
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/comments/c1' && init?.method === 'PATCH') {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            comment: {
              id: 'c1',
              spreadsheetId: 'sheet_1',
              rowId: 'row_1',
              authorId: 'user_1',
              content: 'Edited @[Amy](user_2)',
              mentions: ['user_2'],
              resolved: false,
              createdAt: '2026-04-05T08:00:00.000Z',
              updatedAt: '2026-04-05T08:01:00.000Z',
            },
          },
        }), { status: 200 })
      }
      if (input === '/api/comments/c1' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })

    const client = new MultitableApiClient({ fetchFn })

    await expect(client.updateComment('c1', {
      content: 'Edited @[Amy](user_2)',
      mentions: ['user_2'],
    })).resolves.toEqual({
      comment: {
        id: 'c1',
        containerId: 'sheet_1',
        targetId: 'row_1',
        spreadsheetId: 'sheet_1',
        rowId: 'row_1',
        fieldId: null,
        targetFieldId: null,
        parentId: undefined,
        mentions: ['user_2'],
        authorId: 'user_1',
        authorName: undefined,
        content: 'Edited @[Amy](user_2)',
        resolved: false,
        createdAt: '2026-04-05T08:00:00.000Z',
        updatedAt: '2026-04-05T08:01:00.000Z',
      },
    })
    await expect(client.deleteComment('c1')).resolves.toBeUndefined()

    expect(fetchFn).toHaveBeenCalledWith('/api/comments/c1', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ content: 'Edited @[Amy](user_2)', mentions: ['user_2'] }),
    }))
    expect(fetchFn).toHaveBeenCalledWith('/api/comments/c1', expect.objectContaining({ method: 'DELETE' }))
  })

  it('canonicalizes comment identity, field ids, and mentions', () => {
    expect(normalizeMultitableCommentIdentity({
      spreadsheetId: 'sheet_1',
      rowId: 'row_1',
    })).toEqual({
      containerId: 'sheet_1',
      targetId: 'row_1',
      spreadsheetId: 'sheet_1',
      rowId: 'row_1',
    })
    expect(normalizeMultitableCommentFieldId({
      targetFieldId: 'fld_notes',
    })).toBe('fld_notes')
    expect(normalizeMultitableCommentMentions({
      mentions: ['user_1', ' ', 7, 'user_2'],
    })).toEqual(['user_1', 'user_2'])
    expect(normalizeMultitableComment({
      id: 'c1',
      spreadsheetId: 'sheet_1',
      rowId: 'row_1',
      targetFieldId: 'fld_notes',
      mentions: ['user_1', 'user_1', 'user_2'],
      authorId: 'user_2',
      content: 'hello',
      resolved: false,
      createdAt: '2026-03-25T12:00:00.000Z',
    })).toMatchObject({
      containerId: 'sheet_1',
      targetId: 'row_1',
      spreadsheetId: 'sheet_1',
      rowId: 'row_1',
      fieldId: 'fld_notes',
      targetFieldId: 'fld_notes',
      mentions: ['user_1', 'user_1', 'user_2'],
    })
  })

  it('loads inbox and unread counters from comment endpoints', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (input.startsWith('/api/comments/inbox')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            items: [{
              id: 'c1',
              containerId: 'sheet_1',
              targetId: 'row_1',
              fieldId: 'field_1',
              baseId: 'base_1',
              sheetId: 'sheet_1',
              viewId: 'view_1',
              recordId: 'row_1',
              mentions: ['user_2'],
              authorId: 'user_1',
              authorName: 'Amy',
              content: 'Hello',
              resolved: false,
              createdAt: '2026-03-25T12:00:00.000Z',
              unread: true,
              mentioned: true,
            }],
            total: 1,
            limit: 50,
            offset: 0,
          },
        }), { status: 200 })
      }
      if (input === '/api/comments/unread-count') {
        return new Response(JSON.stringify({ ok: true, data: { count: 7 } }), { status: 200 })
      }
      if (input === '/api/comments/c1/read') {
        return new Response(null, { status: 204 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })

    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listCommentInbox()).resolves.toEqual({
      items: [{
        id: 'c1',
        containerId: 'sheet_1',
        targetId: 'row_1',
        fieldId: 'field_1',
        targetFieldId: 'field_1',
        baseId: 'base_1',
        sheetId: 'sheet_1',
        viewId: 'view_1',
        recordId: 'row_1',
        // G-10 (docket #68): additive display names — absent from this fixture's raw payload, so
        // normalizeCommentInbox falls back to null (never undefined, so the FE's `name ?? id`
        // pattern always has a defined id to fall back to).
        baseName: null,
        sheetName: null,
        viewName: null,
        fieldName: null,
        spreadsheetId: 'sheet_1',
        rowId: 'row_1',
        parentId: undefined,
        mentions: ['user_2'],
        authorId: 'user_1',
        authorName: 'Amy',
        content: 'Hello',
        resolved: false,
        createdAt: '2026-03-25T12:00:00.000Z',
        updatedAt: undefined,
        unread: true,
        mentioned: true,
      }],
      total: 1,
      limit: 50,
      offset: 0,
    })
    await expect(client.getCommentUnreadCount()).resolves.toBe(7)
    await expect(client.markCommentRead('c1')).resolves.toBeUndefined()

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/comments/inbox')
    expect(fetchFn.mock.calls[1]?.[0]).toBe('/api/comments/unread-count')
    expect(fetchFn).toHaveBeenCalledWith('/api/comments/c1/read', expect.objectContaining({ method: 'POST' }))
  })

  it('surfaces first field error for submitForm failures', async () => {
    const client = new MultitableApiClient({
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: {
          code: 'FIELD_READONLY',
          message: 'Readonly field update rejected',
          fieldErrors: {
            fld_title: 'Field is readonly',
            fld_status: 'Unknown field',
          },
        },
      }), { status: 403 })),
    })

    const error = await client.submitForm('view_form', { data: { fld_title: 'Nope' } }).catch((err) => err)

    expect(error.message).toBe('Field is readonly')
    expect(error.code).toBe('FIELD_READONLY')
    expect(error.fieldErrors).toEqual({
      fld_title: 'Field is readonly',
      fld_status: 'Unknown field',
    })
  })

  it('maps code-only forbidden responses to insufficient permissions', async () => {
    const client = new MultitableApiClient({
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: { code: 'FORBIDDEN' },
      }), { status: 403 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('Insufficient permissions')
    expect(error.status).toBe(403)
    expect(error.code).toBe('FORBIDDEN')
  })

  it('localizes code-only forbidden responses when constructor locale is zh', async () => {
    const client = new MultitableApiClient({
      isZh: true,
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: { code: 'FORBIDDEN' },
      }), { status: 403 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('权限不足')
    expect(error.status).toBe(403)
    expect(error.code).toBe('FORBIDDEN')
  })

  it('uses a constructor locale resolver for unauthenticated fallbacks', async () => {
    let isZh = false
    const client = new MultitableApiClient({
      isZh: () => isZh,
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: { code: 'UNAUTHENTICATED' },
      }), { status: 401 })),
    })

    isZh = true
    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('请先登录后继续。')
    expect(error.status).toBe(401)
    expect(error.code).toBe('UNAUTHENTICATED')
  })

  it('uses the global API error locale resolver when no constructor locale is provided', async () => {
    setMultitableApiErrorLocaleResolver(() => true)
    const client = new MultitableApiClient({
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: { code: 'VALIDATION_ERROR' },
      }), { status: 422 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('请检查提交的数据后重试。')
    expect(error.status).toBe(422)
    expect(error.code).toBe('VALIDATION_ERROR')
  })

  it('lets constructor locale override the global API error locale resolver', async () => {
    setMultitableApiErrorLocaleResolver(() => true)
    const client = new MultitableApiClient({
      isZh: false,
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: { code: 'VALIDATION_ERROR' },
      }), { status: 422 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('Please check the submitted data and try again.')
    expect(error.status).toBe(422)
    expect(error.code).toBe('VALIDATION_ERROR')
  })

  it('preserves backend payload messages for localized clients', async () => {
    const client = new MultitableApiClient({
      isZh: true,
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Backend policy denied access',
        },
      }), { status: 403 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('Backend policy denied access')
    expect(error.code).toBe('FORBIDDEN')
  })

  // Field retype slice 3b: the write was refused because its column changed type while it waited on the sheet
  // fence. The server's message is an English literal; the user reads the client's sentence in their language.
  it('409 FIELD_SCHEMA_CHANGED: the client sentence replaces the server message, in the client locale; code and status are kept', async () => {
    const refusal = () => new Response(JSON.stringify({
      ok: false,
      error: {
        code: 'FIELD_SCHEMA_CHANGED',
        message: 'A field this write touches changed type or options while the write was waiting; reload and retry',
      },
    }), { status: 409 })
    const patch = { sheetId: 'sheet_1', changes: [{ recordId: 'rec_1', fieldId: 'fld_1', value: 'x' }] }

    const zh = await new MultitableApiClient({ isZh: true, fetchFn: vi.fn().mockImplementation(async () => refusal()) })
      .patchRecords(patch as never).catch((err) => err)
    expect(zh.message).toBe('这一列刚刚被改成了别的类型，你这次的修改没有保存。请刷新页面后重新修改。')
    expect([zh.name, zh.status, zh.code]).toEqual(['MultitableApiError', 409, 'FIELD_SCHEMA_CHANGED'])

    const en = await new MultitableApiClient({ isZh: false, fetchFn: vi.fn().mockImplementation(async () => refusal()) })
      .patchRecords(patch as never).catch((err) => err)
    expect(en.message).toBe('This column was just changed to another type, so your edit was not saved. Refresh the page and edit again.')
    expect([en.status, en.code]).toEqual([409, 'FIELD_SCHEMA_CHANGED'])
  })

  it('409 with any other code keeps the server message — VERSION_CONFLICT and RECOVERY_IN_PROGRESS are untouched', async () => {
    for (const [code, message] of [
      ['VERSION_CONFLICT', 'Version conflict for rec_1'],
      ['RECOVERY_IN_PROGRESS', 'Another recovery operation is in progress on this sheet; retry shortly.'],
    ]) {
      const client = new MultitableApiClient({
        isZh: true,
        fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { code, message } }), { status: 409 })),
      })
      const error = await client.patchRecords({ sheetId: 'sheet_1', changes: [{ recordId: 'rec_1', fieldId: 'fld_1', value: 'x' }] } as never).catch((err) => err)
      expect([error.code, error.message]).toEqual([code, message])
    }
  })

  it('localizes missing field-error messages but preserves field ids', async () => {
    const client = new MultitableApiClient({
      isZh: true,
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          fieldErrors: [
            { fieldId: 'fld_code' },
          ],
        },
      }), { status: 422 })),
    })

    const error = await client.createRecord({
      sheetId: 'sheet_standard_materials',
      viewId: 'view_grid',
      data: {},
    }).catch((err) => err)

    expect(error.message).toBe('验证失败')
    expect(error.fieldErrors).toEqual({ fld_code: '验证失败' })
  })

  it('keeps unknown code status fallbacks technical in localized clients', async () => {
    const client = new MultitableApiClient({
      isZh: true,
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        ok: false,
        error: { code: 'FUTURE_CODE' },
      }), { status: 418 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('API 418')
    expect(error.code).toBe('FUTURE_CODE')
  })

  it('preserves legacy string error payloads for permission failures', async () => {
    const client = new MultitableApiClient({
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({
        error: 'Insufficient permissions',
      }), { status: 403 })),
    })

    const error = await client.listDingTalkGroups('sheet_1').catch((err) => err)

    expect(error.message).toBe('Insufficient permissions')
    expect(error.status).toBe(403)
  })

  it('prepares a person field preset', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        targetSheet: {
          id: 'sheet_people',
          baseId: 'base_ops',
          name: 'People',
          description: '__metasheet_system:people__',
        },
        fieldProperty: {
          foreignSheetId: 'sheet_people',
          limitSingleRecord: true,
          refKind: 'user',
        },
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.preparePersonField('sheet_ops')).resolves.toEqual({
      targetSheet: {
        id: 'sheet_people',
        baseId: 'base_ops',
        name: 'People',
        description: '__metasheet_system:people__',
      },
      fieldProperty: {
        foreignSheetId: 'sheet_people',
        limitSingleRecord: true,
        refKind: 'user',
      },
    })
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/person-fields/prepare', expect.objectContaining({ method: 'POST' }))
  })

  it('unwraps nested attachment payloads', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        attachment: {
          id: 'att_1',
          filename: 'spec.pdf',
          mimeType: 'application/pdf',
          size: 1024,
          url: 'https://files.example.com/spec.pdf',
          thumbnailUrl: null,
          uploadedAt: '2026-03-25T08:00:00.000Z',
        },
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const file = new File(['spec'], 'spec.pdf', { type: 'application/pdf' })
    await expect(client.uploadAttachment(file, { sheetId: 'sheet_orders', fieldId: 'fld_file' })).resolves.toEqual({
      id: 'att_1',
      filename: 'spec.pdf',
      mimeType: 'application/pdf',
      size: 1024,
      url: 'https://files.example.com/spec.pdf',
      thumbnailUrl: null,
      uploadedAt: '2026-03-25T08:00:00.000Z',
    })
  })

  it('names the record an attachment is removed from, when there is one', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { deleted: 'att_1' } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.deleteAttachment('att_1', 'rec_copy')
    await client.deleteAttachment('att_1')

    expect(fetchFn.mock.calls).toEqual([
      ['/api/multitable/attachments/att_1?recordId=rec_copy', { method: 'DELETE' }],
      ['/api/multitable/attachments/att_1', { method: 'DELETE' }],
    ])
  })

  it('forwards AbortSignal to createRecord requests', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { record: { id: 'rec_1', version: 1, data: {} } },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    const controller = new AbortController()

    await client.createRecord({
      sheetId: 'sheet_orders',
      viewId: 'view_grid',
      data: { fld_name: 'Alpha' },
    }, { signal: controller.signal })

    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/records', expect.objectContaining({
      method: 'POST',
      signal: controller.signal,
    }))
  })

  it('surfaces createRecord field validation errors from the server', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Record validation failed',
        fieldErrors: {
          fld_code: 'Material Code is required',
        },
      },
    }), { status: 422 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.createRecord({
      sheetId: 'sheet_standard_materials',
      viewId: 'view_grid',
      data: {},
    })).rejects.toMatchObject({
      name: 'MultitableApiError',
      status: 422,
      code: 'VALIDATION_ERROR',
      message: 'Material Code is required',
      fieldErrors: {
        fld_code: 'Material Code is required',
      },
    })
  })

  it('normalizes legacy createRecord validation arrays into field errors', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: 'VALIDATION_FAILED',
      message: 'Record validation failed',
      fieldErrors: [
        { fieldId: 'fld_code', message: 'Material Code is required' },
      ],
    }), { status: 422 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.createRecord({
      sheetId: 'sheet_standard_materials',
      viewId: 'view_grid',
      data: {},
    })).rejects.toMatchObject({
      name: 'MultitableApiError',
      status: 422,
      code: 'VALIDATION_FAILED',
      message: 'Material Code is required',
      fieldErrors: {
        fld_code: 'Material Code is required',
      },
    })
  })

  it('loads and normalizes record history entries', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        items: [
          {
            id: 'rev_1',
            sheetId: 'sheet history',
            recordId: 'rec history',
            version: 3,
            action: 'update',
            source: 'rest',
            actorId: 'user_1',
            changedFieldIds: ['fld_title'],
            patch: { fld_title: 'Updated' },
            snapshot: { fld_title: 'Updated' },
            createdAt: '2026-04-30T09:00:00.000Z',
          },
          {
            // #2928 enrichment POSITIVE control: this row DOES carry actorName; it must pass through
            // verbatim. Without this row, hardcoding `actorName: null` in the normalizer would leave
            // the spec green (the other row is null either way) — and this spec now sits in the
            // REQUIRED gate as #2928's contract, so an enrichment regression must be visible here.
            id: 'rev_2',
            sheetId: 'sheet history',
            recordId: 'rec history',
            version: 4,
            action: 'update',
            source: 'rest',
            actorId: 'user_2',
            actorName: 'Ada Lovelace',
            changedFieldIds: ['fld_title'],
            patch: { fld_title: 'Edited again' },
            snapshot: { fld_title: 'Edited again' },
            createdAt: '2026-04-30T10:00:00.000Z',
            // OD-W2-5a POSITIVE control: this row carries the R11 restore back-reference; it must pass
            // through. rev_1 (no field) pins the null direction. Guards the required-gate normalizer.
            restoredFromVersion: 2,
          },
          { id: 'bad' },
        ],
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listRecordHistory('sheet history', 'rec history', { limit: 25 })).resolves.toEqual([
      {
        id: 'rev_1',
        sheetId: 'sheet history',
        recordId: 'rec history',
        version: 3,
        action: 'update',
        source: 'rest',
        actorId: 'user_1',
        // #2928 added server-side actor-name enrichment to the history normalizer; this fixture row
        // has no actorName, so it normalizes to null (id-fallback path). The rev_2 row below pins the
        // opposite direction — a populated actorName passing through — so the pass-through is guarded.
        actorName: null,
        changedFieldIds: ['fld_title'],
        patch: { fld_title: 'Updated' },
        snapshot: { fld_title: 'Updated' },
        createdAt: '2026-04-30T09:00:00.000Z',
        restoredFromVersion: null,
      },
      {
        id: 'rev_2',
        sheetId: 'sheet history',
        recordId: 'rec history',
        version: 4,
        action: 'update',
        source: 'rest',
        actorId: 'user_2',
        actorName: 'Ada Lovelace',
        changedFieldIds: ['fld_title'],
        patch: { fld_title: 'Edited again' },
        snapshot: { fld_title: 'Edited again' },
        createdAt: '2026-04-30T10:00:00.000Z',
        restoredFromVersion: 2,
      },
    ])
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/sheets/sheet%20history/records/rec%20history/history?limit=25')
  })

  it('loads and toggles record subscription status', async () => {
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/multitable/sheets/sheet%201/records/rec%201/subscriptions') {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            subscribed: false,
            subscription: null,
            items: [],
          },
        }), { status: 200 })
      }
      if (input === '/api/multitable/sheets/sheet%201/records/rec%201/subscriptions/me' && init?.method === 'PUT') {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            subscribed: true,
            subscription: {
              id: 'sub_1',
              sheetId: 'sheet 1',
              recordId: 'rec 1',
              userId: 'user_1',
              createdAt: '2026-05-05T00:00:00.000Z',
              updatedAt: '2026-05-05T00:00:00.000Z',
            },
          },
        }), { status: 200 })
      }
      if (input === '/api/multitable/sheets/sheet%201/records/rec%201/subscriptions/me' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            subscribed: false,
            subscription: null,
          },
        }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.getRecordSubscriptionStatus('sheet 1', 'rec 1')).resolves.toEqual({
      subscribed: false,
      subscription: null,
      items: [],
    })
    await expect(client.subscribeRecord('sheet 1', 'rec 1')).resolves.toEqual({
      subscribed: true,
      subscription: expect.objectContaining({ id: 'sub_1', userId: 'user_1' }),
      items: [],
    })
    await expect(client.unsubscribeRecord('sheet 1', 'rec 1')).resolves.toEqual({
      subscribed: false,
      subscription: null,
      items: [],
    })
  })

  it('loads record subscription notifications', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        items: [{
          id: 'note_1',
          sheetId: 'sheet_1',
          recordId: 'rec_1',
          userId: 'user_1',
          eventType: 'comment.created',
          actorId: 'user_2',
          revisionId: null,
          commentId: 'cmt_1',
          createdAt: '2026-05-05T00:00:00.000Z',
          readAt: null,
        }],
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listRecordSubscriptionNotifications({ sheetId: 'sheet_1', recordId: 'rec_1', limit: 10 })).resolves.toEqual([
      expect.objectContaining({
        id: 'note_1',
        eventType: 'comment.created',
        commentId: 'cmt_1',
      }),
    ])
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/record-subscription-notifications?sheetId=sheet_1&recordId=rec_1&limit=10')
  })

  // #5745 §5.4: a notification.sent row from a record-less trigger (approval.completed etc.) has
  // recordId '' — it must survive normalisation (the server's unread-count counts it), while
  // record-scoped rows without a recordId are still dropped.
  it('listRecordSubscriptionNotifications keeps a record-less notification.sent row and still drops record-scoped rows without recordId', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: {
        items: [
          { id: 'note_sent', sheetId: 'sheet_1', recordId: '', userId: 'user_1', eventType: 'notification.sent', actorId: 'user_2', revisionId: null, commentId: null, message: 'approval done', createdAt: '2026-09-15T08:30:12.861Z', readAt: null },
          { id: 'note_upd', sheetId: 'sheet_1', recordId: '', userId: 'user_1', eventType: 'record.updated', actorId: 'user_2', revisionId: 'rev_1', commentId: null, createdAt: '2026-09-15T08:30:12.861Z', readAt: null },
          { id: 'note_cmt', sheetId: 'sheet_1', recordId: '', userId: 'user_1', eventType: 'comment.created', actorId: 'user_2', revisionId: null, commentId: 'cmt_1', createdAt: '2026-09-15T08:30:12.861Z', readAt: null },
        ],
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const rows = await client.listRecordSubscriptionNotifications({ limit: 50 })
    expect(rows.map((r) => r.id)).toEqual(['note_sent'])
    expect(rows[0]).toMatchObject({ eventType: 'notification.sent', recordId: '', message: 'approval done' })
  })

  // 催办站内通知不挂表也不挂记录（sheetId、recordId 都是 ''）。未读数不按表过滤会算上它，所以规范化必须保留它；
  // 其他事件类型的行没有 sheetId 时仍然丢掉。
  it('listRecordSubscriptionNotifications keeps a sheet-less notification.sent row and still drops other sheet-less rows', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      data: {
        items: [
          { id: 'note_remind', sheetId: '', recordId: '', userId: 'user_1', eventType: 'notification.sent', actorId: 'user_2', revisionId: null, commentId: null, message: '【催办】甲 提醒你处理审批「采购申请」\n/approvals/apv_1', createdAt: '2026-10-27T08:30:12.861Z', readAt: null },
          { id: 'note_upd', sheetId: '', recordId: 'rec_1', userId: 'user_1', eventType: 'record.updated', actorId: 'user_2', revisionId: 'rev_1', commentId: null, createdAt: '2026-10-27T08:30:12.861Z', readAt: null },
          { id: 'note_cmt', sheetId: '', recordId: 'rec_1', userId: 'user_1', eventType: 'comment.created', actorId: 'user_2', revisionId: null, commentId: 'cmt_1', createdAt: '2026-10-27T08:30:12.861Z', readAt: null },
        ],
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const rows = await client.listRecordSubscriptionNotifications({ limit: 50 })
    expect(rows.map((r) => r.id)).toEqual(['note_remind'])
    expect(rows[0]).toMatchObject({ eventType: 'notification.sent', sheetId: '', recordId: '' })
    expect(rows[0].message).toContain('/approvals/apv_1')
  })

  // Notification Center S1b — real-wire coverage for the 3 read-state methods (#1779/#1781 forward
  // rule: every contract-consuming method must round-trip URL/method/envelope, not be mocked away).
  it('getRecordSubscriptionUnreadCount GETs the unread-count route and unwraps data.count', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { count: 4 } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.getRecordSubscriptionUnreadCount()).resolves.toBe(4)
    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/record-subscription-notifications/unread-count')
  })

  it('markRecordSubscriptionNotificationsRead POSTs ids to /mark-read and unwraps data.updated', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { updated: 2 } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.markRecordSubscriptionNotificationsRead(['n1', 'n2'])).resolves.toBe(2)
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/multitable/record-subscription-notifications/mark-read')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ ids: ['n1', 'n2'] })
  })

  it('markAllRecordSubscriptionNotificationsRead POSTs to /mark-all-read and unwraps data.updated', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { updated: 9 } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.markAllRecordSubscriptionNotificationsRead()).resolves.toBe(9)
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/multitable/record-subscription-notifications/mark-all-read')
    expect(init.method).toBe('POST')
  })

  function notificationReceipt(method: 'list' | 'count' | 'mark' | 'markAll', response: Response) {
    const fetchFn = vi.fn(async () => response)
    const client = new MultitableApiClient({ fetchFn, isZh: false })
    if (method === 'list') return client.listRecordSubscriptionNotifications()
    if (method === 'count') return client.getRecordSubscriptionUnreadCount()
    if (method === 'mark') return client.markRecordSubscriptionNotificationsRead(['id-1'])
    return client.markAllRecordSubscriptionNotificationsRead()
  }

  it.each(['list', 'count', 'mark', 'markAll'] as const)('notification receipt for %s validates both response shapes', async (method) => {
    const field = method === 'list' ? 'items' : method === 'count' ? 'count' : 'updated'
    const expected = field === 'items' ? [] : 0
    const valid = { [field]: expected }
    const read = (body: unknown) => notificationReceipt(method, new Response(JSON.stringify(body)))
    await expect(read(valid)).resolves.toEqual(expected)
    await expect(read({ ok: true, data: valid })).resolves.toEqual(expected)
    await expect(read({ data: valid })).resolves.toEqual(expected)
    const invalid = field === 'items' ? [{}, null, '[]', 0] : [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2', true, null]
    const bad = new Error('Invalid notification response')
    for (const value of invalid) {
      await expect(read({ [field]: value })).rejects.toEqual(bad)
      await expect(read({ ok: true, data: { [field]: value } })).rejects.toEqual(bad)
    }
    for (const body of [
      {}, { data: {}, ...valid }, { ok: false, data: valid, message: 'RAW_NOTIFICATION_LEAK' },
      { ok: 'true', ...valid }, { ok: true, data: null, ...valid }, { data: [], ...valid },
    ]) {
      await expect(read(body)).rejects.toEqual(bad)
    }
    await expect(notificationReceipt(method, new Response(null, { status: 204 }))).rejects.toEqual(bad)
    await expect(notificationReceipt(method, new Response('{'))).rejects.toEqual(bad)
  })

  it('notification receipt uses localized copy for a malformed response', async () => {
    const client = new MultitableApiClient({ fetchFn: async () => new Response('{}'), isZh: true })
    await expect(client.getRecordSubscriptionUnreadCount()).rejects.toEqual(new Error('通知响应无效'))
  })

  it('notification receipt preserves 403 status', async () => {
    for (const method of ['list', 'count', 'mark', 'markAll'] as const) {
      const response = new Response(JSON.stringify({
        ok: true,
        error: 'forbidden',
        data: { count: 9, updated: 9, items: [] },
      }), { status: 403 })
      const error = await notificationReceipt(method, response).then(() => null, (reason: unknown) => reason)
      expect(error).toMatchObject({ status: 403 })
      if (error instanceof Error) expect(error.message).not.toBe('Invalid notification response')
    }
  })

  it('parses Retry-After seconds and http-date values', () => {
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs('Wed, 25 Mar 2026 12:00:05 GMT')).toBe(5000)
  })

  it('normalizes inbox comment payloads from backend naming', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        items: [{
          id: 'cmt_1',
          spreadsheetId: 'sheet_comments',
          rowId: 'rec_1',
          baseId: 'base_comments',
          sheetId: 'sheet_comments',
          viewId: 'view_comments',
          recordId: 'rec_1',
          // G-10 (docket #68): raw backend payload carries display names — asserts the client
          // normalizer passes them through unchanged (not just defaults them to null).
          baseName: 'Comments Base',
          sheetName: 'Comments Sheet',
          viewName: 'Comments View',
          authorId: 'user_2',
          content: 'hello',
          resolved: false,
          mentions: ['user_1'],
          createdAt: '2026-03-25T12:00:00.000Z',
          unread: true,
          mentioned: false,
        }],
        total: 1,
        limit: 50,
        offset: 0,
      },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.listCommentInbox()).resolves.toEqual({
      items: [{
        id: 'cmt_1',
        containerId: 'sheet_comments',
        targetId: 'rec_1',
        fieldId: null,
        targetFieldId: null,
        baseId: 'base_comments',
        sheetId: 'sheet_comments',
        viewId: 'view_comments',
        recordId: 'rec_1',
        // G-10 (docket #68): pass-through from the raw payload above (not defaulted, since the
        // backend supplied real strings) — fieldName is null because this fixture is a
        // record-level comment (no fieldId), matching the id/name null-symmetry contract.
        baseName: 'Comments Base',
        sheetName: 'Comments Sheet',
        viewName: 'Comments View',
        fieldName: null,
        spreadsheetId: 'sheet_comments',
        rowId: 'rec_1',
        parentId: undefined,
        mentions: ['user_1'],
        authorId: 'user_2',
        authorName: undefined,
        content: 'hello',
        resolved: false,
        createdAt: '2026-03-25T12:00:00.000Z',
        updatedAt: undefined,
        unread: true,
        mentioned: false,
      }],
      total: 1,
      limit: 50,
      offset: 0,
    })
  })

  it('reads unread count from the comments inbox endpoint', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { count: 3 },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await expect(client.getCommentUnreadCount()).resolves.toBe(3)
  })

  it('ignores invalid Retry-After values', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined()
    expect(parseRetryAfterMs('')).toBeUndefined()
    expect(parseRetryAfterMs('not-a-delay')).toBeUndefined()
  })

  // A3: the clickable-link-chip popover fetches the foreign record by global id
  // with NO sheetId/viewId (cross-sheet records resolve under the backend mask;
  // a host sheetId would mis-scope and 404). Lock the URL has no query string.
  it('getRecord without params requests the record endpoint with no query string', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { record: { id: 'rec_1', data: {} }, fields: [] },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.getRecord('rec_1')

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/records/rec_1')
  })

  // Sheet/base rename affordances (feat/multitable-rename). Both PATCH endpoints gate
  // server-side on canManageFields — these tests cover the wire contract (URL/method/body,
  // envelope unwrap) and the 403 -> MultitableApiError surfacing the exact server message.
  it('renameSheet PATCHes the sheet endpoint with the given name and unwraps the sheet', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { sheet: { id: 'sheet_1', baseId: 'base_1', name: 'Renamed', description: null } },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await client.renameSheet('sheet_1', 'Renamed')

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/sheets/sheet_1')
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ name: 'Renamed' })
    expect(result).toEqual({ sheet: { id: 'sheet_1', baseId: 'base_1', name: 'Renamed', description: null } })
  })

  it('renameSheet surfaces the server FORBIDDEN message on a 403 (schema-authority gate)', async () => {
    const message = 'Renaming requires schema authority: an admin role or the multitable:manage-schema permission. multitable:write alone is not sufficient.'
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: { code: 'FORBIDDEN', message },
    }), { status: 403 }))
    const client = new MultitableApiClient({ fetchFn })

    const error = await client.renameSheet('sheet_1', 'Renamed').catch((err) => err)

    expect(error.message).toBe(message)
    expect(error.status).toBe(403)
    expect(error.code).toBe('FORBIDDEN')
  })

  it('deleteSheet DELETEs the sheet endpoint (no body) and unwraps { deleted }', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { deleted: 'sheet_1' },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await client.deleteSheet('sheet_1')

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/sheets/sheet_1')
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('DELETE')
    expect(init.body).toBeUndefined()
    expect(result).toEqual({ deleted: 'sheet_1' })
  })

  it('deleteSheet URL-encodes the sheet id', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { deleted: 'a/b' } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })
    await client.deleteSheet('a/b')
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/sheets/a%2Fb')
  })

  it('deleteSheet surfaces the coded 409 SHEET_PLUGIN_MANAGED refusal (code + message + status) so the caller can pick copy by code', async () => {
    const message = 'This sheet is provisioned and owned by a plugin and cannot be deleted from the UI or the sheet API.'
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: { code: 'SHEET_PLUGIN_MANAGED', message },
    }), { status: 409 }))
    const client = new MultitableApiClient({ fetchFn })

    const error = await client.deleteSheet('sheet_1').catch((err) => err)

    expect(error.name).toBe('MultitableApiError')
    expect(error.status).toBe(409)
    expect(error.code).toBe('SHEET_PLUGIN_MANAGED')
    expect(error.message).toBe(message)
  })

  it('restoreSheet POSTs the restore endpoint and unwraps { restored, sheet } (API half only — no UI caller yet)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { restored: 'sheet_1', sheet: { id: 'sheet_1', baseId: 'base_1', name: 'Orders', description: null } },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await client.restoreSheet('sheet_1')

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/sheets/sheet_1/restore')
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(result.restored).toBe('sheet_1')
    expect(result.sheet.id).toBe('sheet_1')
  })

  it('renameBase PATCHes the base endpoint with the given name, unwraps the base, and invalidates the bases cache', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { bases: [{ id: 'base_1', name: 'Old name' }] },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { base: { id: 'base_1', name: 'New name', icon: null, color: null, ownerId: 'u1', workspaceId: 'w1' } },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { bases: [{ id: 'base_1', name: 'New name' }] },
      }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    // Warm the bases cache.
    await client.listBases()
    expect(fetchFn).toHaveBeenCalledTimes(1)

    const result = await client.renameBase('base_1', 'New name')
    expect(fetchFn.mock.calls[1]?.[0]).toBe('/api/multitable/bases/base_1')
    const init = fetchFn.mock.calls[1]?.[1] as RequestInit
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ name: 'New name' })
    expect(result).toEqual({ base: { id: 'base_1', name: 'New name', icon: null, color: null, ownerId: 'u1', workspaceId: 'w1' } })

    // The cache warmed above must NOT be served after the rename — a subsequent listBases()
    // must hit the network again and return the renamed base.
    const after = await client.listBases()
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(after.bases[0]?.name).toBe('New name')
  })

  it('renameBase surfaces the server FORBIDDEN message on a 403 (schema-authority gate)', async () => {
    const message = 'Renaming requires schema authority: an admin role or the multitable:manage-schema permission. multitable:write alone is not sufficient.'
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: { code: 'FORBIDDEN', message },
    }), { status: 403 }))
    const client = new MultitableApiClient({ fetchFn })

    const error = await client.renameBase('base_1', 'New name').catch((err) => err)

    expect(error.message).toBe(message)
    expect(error.status).toBe(403)
    expect(error.code).toBe('FORBIDDEN')
  })

  // P3-4: whole-execution re-run (A5 endpoint). The UI confirm-gates this call and always sends
  // confirmSideEffects:true (never lets the caller omit it) — a component-level mock can only see
  // `toHaveBeenCalledWith(id)`, so this wire-contract assertion is the one place that can go red if
  // that flag is ever dropped from the request body.
  it('retryAutomationExecution POSTs confirmSideEffects:true to the execution retry endpoint', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'axe_new', ruleId: 'rule-1', sheetId: 'sheet-a', status: 'running', statusLegacy: 'running',
      triggeredBy: 'event', triggeredAt: '2026-05-28T00:00:02.000Z', finishedAt: null, duration: null,
      error: null, schemaVersion: 1, steps: [], rerunOfExecutionId: 'axe_1', initiatedBy: 'user_1',
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const result = await client.retryAutomationExecution('axe_1')

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/automation-executions/axe_1/retry')
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    // Exact deep-equal (not toContain): an extra field or confirmSideEffects:false must also fail.
    expect(JSON.parse(init.body as string)).toEqual({ confirmSideEffects: true })
    expect(result.id).toBe('axe_new')
  })

  it('retryAutomationExecution encodes the execution id and surfaces a discriminated 409 code', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: { code: 'NOT_RETRYABLE', message: 'Only failed/skipped executions can be retried (got resolved)' },
    }), { status: 409 }))
    const client = new MultitableApiClient({ fetchFn })

    const error = await client.retryAutomationExecution('axe with space').catch((err) => err)

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/multitable/automation-executions/axe%20with%20space/retry')
    expect(error.code).toBe('NOT_RETRYABLE')
    expect(error.status).toBe(409)
  })

  // 「把 Base 存为模板」(09-10 测试反馈第 8 条)。组件级 spec 把整个 client mock 掉了,
  // 只看得见「方法被调用时传了什么」——URL / method / body / 缓存作废这几条 wire 契约
  // 只有在这里才钉得住(把路径改成 /api/multitable/TYPO-templates 时,这三条会红)。
  it('createTemplateFromBase POSTs to /api/multitable/templates and invalidates the templates cache', async () => {
    const template = { id: 'mtpl_1', name: 'Ops', description: '', category: 'Custom', icon: 'T', color: '#111', sheets: [], custom: true, visibility: 'private' }
    const fetchFn = vi.fn()
      // 1) 预热模板缓存
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templates: [] } }), { status: 200 }))
      // 2) 创建
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { template, warnings: ['w'] } }), { status: 201 }))
      // 3) 缓存作废后的重新拉取
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templates: [template] } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.listTemplates()
    const result = await client.createTemplateFromBase({ baseId: 'base_1', name: 'Ops', visibility: 'private' })

    expect(fetchFn.mock.calls[1]?.[0]).toBe('/api/multitable/templates')
    const init = fetchFn.mock.calls[1]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
    // 精确 deep-equal:visibility 被吞掉(默认变成全租户可见)也要红
    expect(JSON.parse(init.body as string)).toEqual({ baseId: 'base_1', name: 'Ops', visibility: 'private' })
    expect(result.template.id).toBe('mtpl_1')
    expect(result.warnings).toEqual(['w'])

    // 缓存必须作废,否则模板中心刷不出刚建的模板
    const after = await client.listTemplates()
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(after.templates[0]?.id).toBe('mtpl_1')
  })

  // F7「从表一键存为模板」:工作台提交的是带 sheetIds/fieldIds 的收窄请求。这两个键必须
  // **原样**落到 POST body 上 —— client 里任何一层「顺手清理/挑字段」的改写都会让服务端
  // 退回整 Base 抽取(用户勾掉的列照样进模板),而组件级 spec 看不见 body。
  it('createTemplateFromBase forwards sheetIds/fieldIds verbatim in the POST body', async () => {
    const template = { id: 'mtpl_2', name: '订单', description: '', category: 'Custom', icon: 'T', color: '#111', sheets: [], custom: true, visibility: 'private' }
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templates: [] } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { template, warnings: [] } }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templates: [template] } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.listTemplates()
    await client.createTemplateFromBase({
      baseId: 'base_1',
      name: '订单',
      sheetIds: ['sheet_1'],
      fieldIds: ['fld_a', 'fld_c'],
      visibility: 'private',
    })

    expect(fetchFn.mock.calls[1]?.[0]).toBe('/api/multitable/templates')
    const init = fetchFn.mock.calls[1]?.[1] as RequestInit
    expect(init.method).toBe('POST')
    // 精确 deep-equal:少一个键、多一个键、或把数组摊平成字符串都要红
    expect(JSON.parse(init.body as string)).toEqual({
      baseId: 'base_1',
      name: '订单',
      sheetIds: ['sheet_1'],
      fieldIds: ['fld_a', 'fld_c'],
      visibility: 'private',
    })

    // 收窄请求同样要作废模板缓存,否则模板中心刷不出刚建的那张
    const after = await client.listTemplates()
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(after.templates[0]?.id).toBe('mtpl_2')
  })

  it('deleteTemplate DELETEs the encoded template id and invalidates the templates cache', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templates: [{ id: 'mtpl with space' }] } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templateId: 'mtpl with space' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { templates: [] } }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    await client.listTemplates()
    await expect(client.deleteTemplate('mtpl with space')).resolves.toEqual({ templateId: 'mtpl with space' })

    expect(fetchFn.mock.calls[1]?.[0]).toBe('/api/multitable/templates/mtpl%20with%20space')
    expect((fetchFn.mock.calls[1]?.[1] as RequestInit).method).toBe('DELETE')

    const after = await client.listTemplates()
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect(after.templates).toEqual([])
  })

  it('listTemplates passes the customTemplatesUnavailable degradation flag through (cache hits included)', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: { templates: [{ id: 'project-tracker' }], customTemplatesUnavailable: true },
    }), { status: 200 }))
    const client = new MultitableApiClient({ fetchFn })

    const first = await client.listTemplates()
    expect(first.customTemplatesUnavailable).toBe(true)
    // 缓存命中的那次也必须带着标志位,否则提示条会闪一下就消失
    const cached = await client.listTemplates()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(cached.customTemplatesUnavailable).toBe(true)
  })
})
