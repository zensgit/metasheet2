import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import { useMultitableComments } from '../src/multitable/composables/useMultitableComments'
import { MultitableApiClient } from '../src/multitable/api/client'
import { beginExplicitSessionOrgChange, EXPLICIT_SESSION_ORG_KEY, installExplicitSessionOrg } from '../src/utils/explicitSessionOrg'

function createMockClient() {
  return new MultitableApiClient({
    fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })),
  })
}

describe('useMultitableComments', () => {
  let client: MultitableApiClient

  beforeEach(() => {
    useLocale().setLocale('en')
    client = createMockClient()
  })

  it('loads comments', async () => {
    const comments = [{ id: 'c1', spreadsheetId: 's1', rowId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'hello', resolved: false, createdAt: '2026-01-01' }]
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { comments } }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    await state.loadComments({ containerId: 's1', targetId: 'r1' })
    expect(fetch).toHaveBeenCalledWith('/api/comments?spreadsheetId=s1&rowId=r1')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(state.comments.value).toHaveLength(1)
    expect(state.comments.value[0].containerId).toBe('s1')
    expect(state.comments.value[0].targetId).toBe('r1')
    expect(state.comments.value[0].content).toBe('hello')
  })

  it('loads comments from an existing commentsScope object', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    await state.loadComments({
      containerType: 'meta_sheet',
      containerId: 'sheet_scope',
      targetType: 'meta_record',
      targetId: 'rec_scope',
      targetFieldId: 'fld_notes',
    })
    expect(fetch).toHaveBeenCalledWith('/api/comments?spreadsheetId=sheet_scope&rowId=rec_scope&fieldId=fld_notes')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  describe('comment thread pages', () => {
    const scope = { containerId: 's1', targetId: 'r1', targetFieldId: 'notes' }
    const path = '/api/comments?spreadsheetId=s1&rowId=r1&fieldId=notes'
    const root = { id: 'c0', spreadsheetId: 's1', rowId: 'r1', fieldId: 'notes', authorId: 'u1', content: 'Root' }
    const reply = { ...root, id: 'c50', parentId: root.id, authorId: 'u2', authorName: 'Sam', content: 'Reply' }
    const first = { items: [root], limit: 1, offset: 0, total: 2 }
    const last = { ...first, items: [reply], offset: 1 }
    const response = (data: unknown) => new Response(JSON.stringify({ ok: true, data }))

    it('keeps the 51st comment with its parent and author, in order, across three field-scoped pages', async () => {
      const items = Array.from({ length: 101 }, (_, i) => i === 50 ? reply : { ...root, id: `c${i}` })
      const fetchFn = vi.fn()
      for (const offset of [0, 50, 100]) {
        fetchFn.mockResolvedValueOnce(response({ items: items.slice(offset, offset + 50), total: items.length, limit: 50, offset }))
      }
      const { comments } = await new MultitableApiClient({ fetchFn }).listComments(scope)
      expect(fetchFn.mock.calls).toEqual([[path], [`${path}&limit=50&offset=50`], [`${path}&limit=50&offset=100`]])
      expect(comments.map(item => item.id)).toEqual(items.map(item => item.id))
      expect(comments[50]).toMatchObject({ ...reply, targetFieldId: scope.targetFieldId })
    })

    it('accepts a complete first response with total but no paging metadata', async () => {
      const fetchFn = vi.fn().mockResolvedValueOnce(response({ items: [root], total: 1 }))
      const { comments } = await new MultitableApiClient({ fetchFn }).listComments(scope)
      expect(comments).toMatchObject([root])
      expect(fetchFn.mock.calls).toEqual([[path]])
    })

    it.each([
      ['row access revoked', { ...last, items: [], total: 0 }],
      ['truncated last page', { ...last, items: [] }],
      ['repeated offset', first],
      ['repeated id', { ...last, items: [root] }],
      ['different total', { ...last, total: 3 }],
      ['different limit', { ...last, limit: 2 }],
      ['different row', { ...last, items: [{ ...reply, rowId: 'r2' }] }],
      ['different field', { ...last, items: [{ ...reply, fieldId: 'other' }] }],
    ])('discards the entire thread on %s', async (_reason, page) => {
      const fetchFn = vi.fn().mockResolvedValueOnce(response(first)).mockResolvedValueOnce(response(page))
      expect(await new MultitableApiClient({ fetchFn }).listComments(scope)).toEqual({ comments: [] })
      expect(fetchFn).toHaveBeenCalledTimes(2)
    })

    it.each(['account', 'organization'])('discards pages across an %s session change', async (change) => {
      const keys = ['auth_token', 'jwt', EXPLICIT_SESSION_ORG_KEY]
      const previous = keys.map(key => localStorage.getItem(key))
      const claims = { sub: 'reader', tenantId: 'org', exp: Math.floor(Date.now() / 1000) + 3600 }
      const token = `test.${btoa(JSON.stringify(claims))}.test`
      try {
        localStorage.removeItem(EXPLICIT_SESSION_ORG_KEY)
        localStorage.setItem('auth_token', token)
        localStorage.setItem('jwt', token)
        const fetchFn = vi.fn()
          .mockImplementationOnce(async () => {
            if (change === 'account') localStorage.setItem('auth_token', 'another-reader')
            return response(first)
          })
          .mockImplementationOnce(async () => {
            const selection = beginExplicitSessionOrgChange(token)
            expect(installExplicitSessionOrg(token, claims.tenantId, claims, selection!)).toBe(true)
            return response(last)
          })
        expect(await new MultitableApiClient({ fetchFn }).listComments(scope)).toEqual({ comments: [] })
        expect(fetchFn).toHaveBeenCalledTimes(change === 'account' ? 1 : 2)
      } finally {
        keys.forEach((key, i) => previous[i] === null ? localStorage.removeItem(key) : localStorage.setItem(key, previous[i]!))
      }
    })

    describe.each(['create', 'update'])('a pending %s response', (action) => {
      it.each([401, 403, 'empty', 'offline', 'readable'])('respects a newer %s refresh of the same thread', async (refresh) => {
        let finish!: (result: Response) => void
        const pending = new Promise<Response>((resolve) => { finish = resolve })
        const fetchFn = vi.fn().mockResolvedValueOnce(response({ items: [root] })).mockReturnValueOnce(pending)
        if (refresh === 'offline') fetchFn.mockRejectedValueOnce(new Error('Offline'))
        else if (refresh === 'readable') fetchFn.mockResolvedValueOnce(response({ items: [root] }))
        else if (refresh === 'empty') fetchFn.mockResolvedValueOnce(response({ items: [], total: 0, limit: 50, offset: 0 }))
        else fetchFn.mockResolvedValueOnce(new Response(null, { status: Number(refresh) }))

        const state = useMultitableComments(new MultitableApiClient({ fetchFn }))
        await state.loadComments(scope)
        const saved = action === 'create' ? reply : { ...root, content: 'Edited', authorName: 'Sam' }
        const saving = action === 'create'
          ? state.addComment({ ...scope, content: saved.content, parentId: root.id })
          : state.updateComment(root.id, { content: saved.content })
        await state.loadComments(scope)
        const visible = refresh === 'offline' || refresh === 'readable'
        expect(state.comments.value).toMatchObject(visible ? [root] : [])
        finish(response({ comment: saved }))
        await saving
        expect(state.comments.value).toMatchObject(visible ? (action === 'create' ? [reply, root] : [saved]) : [])
      })
    })

    it.each([401, 403, 'offline'])('refreshing the same thread after %s keeps old text only when offline', async (failure) => {
      const fetchFn = vi.fn().mockResolvedValueOnce(response({ items: [root] }))
      if (failure === 'offline') fetchFn.mockRejectedValueOnce(new Error('Offline'))
      else fetchFn.mockResolvedValueOnce(new Response(null, { status: Number(failure) }))
      const state = useMultitableComments(new MultitableApiClient({ fetchFn }))
      await state.loadComments(scope)
      expect(state.comments.value).toMatchObject([root])
      await state.loadComments(scope)
      expect(state.error.value).toBeTruthy()
      expect(state.comments.value).toMatchObject(failure === 'offline' ? [root] : [])
    })
  })

  it('adds comment and prepends', async () => {
    const newComment = { id: 'c2', spreadsheetId: 's1', rowId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'new', resolved: false, createdAt: '2026-01-02' }
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { comment: newComment } }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'old', resolved: false, createdAt: '2026-01-01' }]
    await state.addComment({ containerId: 's1', targetId: 'r1', content: 'new' })
    expect(fetch).toHaveBeenCalledWith('/api/comments', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ spreadsheetId: 's1', rowId: 'r1', content: 'new' }),
    }))
    expect(state.comments.value[0].id).toBe('c2')
    expect(state.comments.value[0].containerId).toBe('s1')
    expect(state.comments.value[0].targetId).toBe('r1')
  })

  it('keeps the reloaded comment when its create response arrives after the realtime read', async () => {
    const scope = { containerId: 's1', targetId: 'r1' }
    const created = {
      ...scope, id: 'c2', authorId: 'u1', content: 'new', mentions: ['u2'], resolved: false, createdAt: '2026-01-02',
    }
    const reloaded = { ...created, content: 'edited', authorName: 'Sam', mentionLabels: { u2: 'Lee' } }
    vi.spyOn(client, 'listComments')
      .mockResolvedValueOnce({ comments: [] })
      .mockResolvedValueOnce({ comments: [structuredClone(reloaded)] })
    let finishCreate!: () => void
    const pending = new Promise<void>((resolve) => { finishCreate = resolve })
    vi.spyOn(client, 'createComment').mockReturnValue(pending.then(() => ({ comment: created })))

    const state = useMultitableComments(client)
    await state.loadComments(scope)
    const saving = state.addComment({ ...scope, content: 'new', mentions: ['u2'] })
    await state.loadComments(scope)
    finishCreate()
    await saving

    expect(state.comments.value).toEqual([reloaded])
  })

  it('passes targetFieldId when creating a comment from commentsScope', async () => {
    const newComment = { id: 'c3', containerId: 's1', targetId: 'r1', fieldId: 'fld_notes', mentions: [], authorId: 'u1', content: 'field note', resolved: false, createdAt: '2026-01-03' }
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { comment: newComment } }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    await state.addComment({
      containerType: 'meta_sheet',
      containerId: 'sheet_scope',
      targetType: 'meta_record',
      targetId: 'rec_scope',
      targetFieldId: 'fld_notes',
      content: 'field note',
    })
    expect(fetch).toHaveBeenCalledWith('/api/comments', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        spreadsheetId: 'sheet_scope',
        rowId: 'rec_scope',
        fieldId: 'fld_notes',
        content: 'field note',
      }),
    }))
  })

  it('forwards explicit mentions when adding comments', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        comment: {
          id: 'c4',
          spreadsheetId: 's1',
          rowId: 'r1',
          mentions: ['user_2'],
          authorId: 'u1',
          content: 'ping @Jamie',
          resolved: false,
          createdAt: '2026-01-04',
        },
      },
    }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)

    await state.addComment({ containerId: 's1', targetId: 'r1', content: 'ping @Jamie', mentions: ['user_2'] })

    expect(fetch).toHaveBeenCalledWith('/api/comments', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        spreadsheetId: 's1',
        rowId: 'r1',
        fieldId: undefined,
        content: 'ping @Jamie',
        parentId: undefined,
        mentions: ['user_2'],
      }),
    }))
    expect(state.comments.value[0].mentions).toEqual(['user_2'])
  })

  it('resolves comment in-place', async () => {
    ;(client as any).fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'hello', resolved: false, createdAt: '2026-01-01' }]
    await state.resolveComment('c1')
    expect(state.comments.value[0].resolved).toBe(true)
  })

  it('skips a second save only for the comment already being updated', async () => {
    const item = { id: 'c1', containerId: 's1', targetId: 'r1', mentions: [], authorId: 'u1', content: 'first', resolved: false, createdAt: '2026-01-01' }
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const update = vi.spyOn(client, 'updateComment')
      .mockReturnValueOnce(pending.then(() => ({ comment: item })))
      .mockImplementation(async (id, { content }) => ({ comment: { ...item, id, content } }))
    const state = useMultitableComments(client)
    const first = state.updateComment(item.id, { content: 'first' })
    await state.updateComment(item.id, { content: 'second' })
    expect(update).toHaveBeenCalledTimes(1)
    expect(state.submitting.value).toBe(false)
    await state.updateComment('c2', { content: 'other' })
    expect(state.updatingIds.value).toEqual([item.id])
    finish()
    await first
    expect(state.updatingIds.value).toEqual([])
    await state.updateComment(item.id, { content: 'second' })
    expect(update).toHaveBeenCalledTimes(3)
    expect(state.comments.value.map(c => c.content)).toEqual(['second', 'other'])
  })

  it('updates comments in-place', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      data: {
        comment: {
          id: 'c1',
          spreadsheetId: 's1',
          rowId: 'r1',
          mentions: ['user_2'],
          authorId: 'u1',
          content: 'edited',
          resolved: false,
          createdAt: '2026-01-01',
          updatedAt: '2026-01-02',
        },
      },
    }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'hello', resolved: false, createdAt: '2026-01-01' }]

    await state.updateComment('c1', { content: 'edited', mentions: ['user_2'] })

    expect(fetch).toHaveBeenCalledWith('/api/comments/c1', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ content: 'edited', mentions: ['user_2'] }),
    }))
    expect(state.comments.value[0]).toMatchObject({
      id: 'c1',
      content: 'edited',
      mentions: ['user_2'],
      updatedAt: '2026-01-02',
    })
  })

  it('removes deleted comments locally', async () => {
    ;(client as any).fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    const state = useMultitableComments(client)
    state.comments.value = [
      { id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'hello', resolved: false, createdAt: '2026-01-01' },
      { id: 'c2', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u2', content: 'reply', resolved: false, createdAt: '2026-01-01', parentId: 'c1' },
    ]

    await state.deleteComment('c2')

    expect(state.comments.value).toHaveLength(1)
    expect(state.comments.value[0].id).toBe('c1')
  })

  it('rethrows add comment errors while keeping draft state in caller', async () => {
    ;(client as any).fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { message: 'comment failed' } }), { status: 500 }))
    const state = useMultitableComments(client)
    await expect(state.addComment({ containerId: 's1', targetId: 'r1', content: 'new' })).rejects.toThrow('comment failed')
    expect(state.error.value).toBe('comment failed')
    expect(state.submitting.value).toBe(false)
  })

  it('clearComments empties list', () => {
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'x', resolved: false, createdAt: '2026-01-01' }]
    state.clearComments()
    expect(state.comments.value).toHaveLength(0)
  })

  it('handles load error', async () => {
    ;(client as any).fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { message: 'fail' } }), { status: 500 }))
    const state = useMultitableComments(client)
    await state.loadComments({ containerId: 's1', targetId: 'r1' })
    expect(state.error.value).toBeTruthy()
  })

  it('localizes frontend load fallback when backend message is absent', async () => {
    useLocale().setLocale('zh-CN')
    const state = useMultitableComments({
      listComments: vi.fn().mockRejectedValue({}),
    } as any)

    await state.loadComments({ containerId: 's1', targetId: 'r1' })

    expect(state.error.value).toBe('加载评论失败')
  })

  it('keeps backend error messages raw ahead of localized fallbacks', async () => {
    useLocale().setLocale('zh-CN')
    const state = useMultitableComments({
      listComments: vi.fn().mockRejectedValue(new Error('backend raw')),
    } as any)

    await state.loadComments({ containerId: 's1', targetId: 'r1' })

    expect(state.error.value).toBe('backend raw')
  })

  // ── B6 reactions ───────────────────────────────────────────────────────────

  it('carries the reactions aggregate through the client normalizer (wire-drift guard)', async () => {
    const comments = [{
      id: 'c1', spreadsheetId: 's1', rowId: 'r1', fieldId: null, mentions: [], authorId: 'u1',
      content: 'hi', resolved: false, createdAt: '2026-01-01',
      reactions: [
        { emoji: '👍', count: 2, reactedByMe: true },
        { emoji: '❤️', count: 1, reactedByMe: false },
        { bad: 'entry' }, // malformed → filtered out
      ],
    }]
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { comments } }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    await state.loadComments({ containerId: 's1', targetId: 'r1' })
    expect(state.comments.value[0].reactions).toEqual([
      { emoji: '👍', count: 2, reactedByMe: true },
      { emoji: '❤️', count: 1, reactedByMe: false },
    ])
  })

  it('addReaction POSTs the emoji in the body and recomputes locally', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} }), { status: 201 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'x', resolved: false, createdAt: '2026-01-01', reactions: [] }]
    await state.addReaction('c1', '👍')
    expect(fetch).toHaveBeenCalledWith('/api/comments/c1/reactions', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ emoji: '👍' }),
    }))
    expect(state.comments.value[0].reactions).toEqual([{ emoji: '👍', count: 1, reactedByMe: true }])
  })

  it('addReaction increments an existing emoji once, and is a no-op if already reacted', async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 201 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'x', resolved: false, createdAt: '2026-01-01', reactions: [{ emoji: '👍', count: 1, reactedByMe: false }] }]
    await state.addReaction('c1', '👍')
    expect(state.comments.value[0].reactions).toEqual([{ emoji: '👍', count: 2, reactedByMe: true }])
    // re-add (already reactedByMe) → server idempotent, local no-op
    await state.addReaction('c1', '👍')
    expect(state.comments.value[0].reactions).toEqual([{ emoji: '👍', count: 2, reactedByMe: true }])
  })

  it('removeReaction DELETEs the emoji in the body and drops the entry at zero', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'x', resolved: false, createdAt: '2026-01-01', reactions: [{ emoji: '👍', count: 1, reactedByMe: true }] }]
    await state.removeReaction('c1', '👍')
    expect(fetch).toHaveBeenCalledWith('/api/comments/c1/reactions', expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ emoji: '👍' }),
    }))
    expect(state.comments.value[0].reactions).toEqual([]) // count hit 0 → entry removed
  })

  it('removeReaction decrements but keeps the entry when others still reacted', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'x', resolved: false, createdAt: '2026-01-01', reactions: [{ emoji: '👍', count: 3, reactedByMe: true }] }]
    await state.removeReaction('c1', '👍')
    expect(state.comments.value[0].reactions).toEqual([{ emoji: '👍', count: 2, reactedByMe: false }])
  })

  it('upsertComment preserves an existing reactions aggregate when the incoming payload lacks one', () => {
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'old', resolved: false, createdAt: '2026-01-01', reactions: [{ emoji: '👍', count: 2, reactedByMe: true }] }]
    // an edit/realtime payload (no reactions hydrated)
    state.upsertComment({ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'edited', resolved: false, createdAt: '2026-01-01' } as any)
    expect(state.comments.value[0].content).toBe('edited')
    expect(state.comments.value[0].reactions).toEqual([{ emoji: '👍', count: 2, reactedByMe: true }])
  })

  // ── #5808 edit-time mention labels ───────────────────────────────────────

  it('carries mentionLabels through the client normalizer, only for the comment\'s own mentions (wire-drift guard)', async () => {
    const comments = [
      {
        id: 'c1', spreadsheetId: 's1', rowId: 'r1', fieldId: null, authorId: 'u1', content: 'hi', resolved: false, createdAt: '2026-01-01',
        mentions: ['u_fake_a', 'u_fake_b', 'u_fake_c'],
        mentionLabels: { u_fake_a: ' Fake A ', u_fake_b: 42, u_fake_c: '   ', u_fake_stray: 'Stray Person' },
      },
      { id: 'c2', spreadsheetId: 's1', rowId: 'r1', fieldId: null, authorId: 'u2', content: 'yo', resolved: false, createdAt: '2026-01-02', mentions: ['u_fake_a'] },
    ]
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: { comments } }), { status: 200 }))
    ;(client as any).fetch = fetch
    const state = useMultitableComments(client)
    await state.loadComments({ containerId: 's1', targetId: 'r1' })
    expect(state.comments.value[0].mentionLabels).toEqual({ u_fake_a: 'Fake A' })
    expect(state.comments.value[1]).not.toHaveProperty('mentionLabels')
  })

  it('normalizes mentionLabels by own key into a prototype-less map (mention ids may be Object.prototype keys)', async () => {
    const { normalizeMultitableComment } = await import('../src/shared/comments/normalize')
    // JSON.parse gives `__proto__` as an OWN key, as a wire payload would
    const rawLabels = JSON.parse('{"__proto__":"Fake Proto","u_fake_x":"Fake X"}') as Record<string, unknown>
    Object.setPrototypeOf(rawLabels, { u_fake_inherited: 'Fake Inherited' })
    const comment = normalizeMultitableComment({
      id: 'c1', containerId: 's1', targetId: 'r1', authorId: 'u1', content: 'hi', resolved: false, createdAt: '2026-01-01',
      mentions: ['constructor', 'toString', '__proto__', 'u_fake_x', 'u_fake_inherited'],
      mentionLabels: rawLabels,
    } as any)
    const labels = comment.mentionLabels!
    expect(Object.getPrototypeOf(labels)).toBeNull()
    expect(Object.keys(labels).sort()).toEqual(['__proto__', 'u_fake_x'])
    expect(labels['__proto__']).toBe('Fake Proto')
    expect(labels.constructor).toBeUndefined()
    expect(labels.toString).toBeUndefined()
    expect(Object.hasOwn(labels, 'u_fake_inherited')).toBe(false)
    expect(labels.u_fake_inherited).toBeUndefined()
  })

  it('upsertComment keeps existing mentionLabels when an edit/realtime payload lacks them', () => {
    const state = useMultitableComments(client)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: ['u_fake_a'], mentionLabels: { u_fake_a: 'Fake A' }, authorId: 'u1', content: 'old', resolved: false, createdAt: '2026-01-01' }]
    // an edit/realtime payload whose labels were not hydrated (an explicit undefined, like `reactions`)
    state.upsertComment({ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: ['u_fake_a'], mentionLabels: undefined, authorId: 'u1', content: 'edited', resolved: false, createdAt: '2026-01-01' } as any)
    expect(state.comments.value[0].content).toBe('edited')
    expect(state.comments.value[0].mentionLabels).toEqual({ u_fake_a: 'Fake A' })
  })

  it('surfaces a localized fallback when addReaction fails', async () => {
    useLocale().setLocale('en')
    const state = useMultitableComments({
      addReaction: vi.fn().mockRejectedValue({}),
    } as any)
    state.comments.value = [{ id: 'c1', containerId: 's1', targetId: 'r1', fieldId: null, mentions: [], authorId: 'u1', content: 'x', resolved: false, createdAt: '2026-01-01', reactions: [] }]
    await expect(state.addReaction('c1', '👍')).rejects.toBeTruthy()
    expect(state.error.value).toBe('Failed to add reaction')
    // failed call must NOT mutate local state
    expect(state.comments.value[0].reactions).toEqual([])
  })
})
