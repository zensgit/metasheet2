import { describe, expect, it, vi } from 'vitest'
import { MultitableApiClient } from '../src/multitable/api/client'

const token = (n: number) => ({ id: `t-${n}`, name: `token ${n}` })
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => token(from + i))

function clientOf(...pages: Array<{ tokens: unknown[]; hasMore?: boolean }>) {
  const fetchFn = vi.fn(async (_url: string) => new Response(JSON.stringify({ ok: true, data: pages.shift() ?? { tokens: [], hasMore: false } })))
  return { client: new MultitableApiClient({ fetchFn }), asked: () => fetchFn.mock.calls.map(([url]) => url) }
}

describe('the list of API tokens', () => {
  it('is one request where the server gives all of them at once', async () => {
    const { client, asked } = clientOf({ tokens: range(1, 250) })
    expect(await client.listApiTokens()).toHaveLength(250)
    expect(asked()).toEqual(['/api/multitable/tokens'])
  })

  it('goes on while more follow, so that an old token can still be revoked or rotated', async () => {
    // Another token was made after the first page: the last one of that page comes again on the next.
    const { client, asked } = clientOf({ tokens: range(1, 200), hasMore: true }, { tokens: range(200, 399), hasMore: true }, { tokens: range(400, 401), hasMore: false })
    const listed = await client.listApiTokens()
    expect(listed.map(({ id }) => id)).toEqual(range(1, 401).map(({ id }) => id))
    expect(asked()).toEqual(['/api/multitable/tokens', '/api/multitable/tokens?page=2', '/api/multitable/tokens?page=3'])
  })

  it('ends where a page brings nothing new, whatever the server says', async () => {
    const { client, asked } = clientOf({ tokens: range(1, 2), hasMore: true }, { tokens: [], hasMore: true })
    expect(await client.listApiTokens()).toHaveLength(2)
    expect(asked()).toHaveLength(2)
  })
})
