import { beforeEach, describe, expect, it } from 'vitest'
import type { MetaBase } from '../src/multitable/types'
import {
  decorateAndSortBases,
  readFavoriteBaseIds,
  readRecentBaseOpens,
  purgeLegacyFavoriteBaseIds,
  rememberRecentBaseOpen,
  toggleFavoriteBaseId,
} from '../src/multitable/utils/base-local-state'

// The browser-wide favorites list this module used to keep. It is no longer read or written; it is deleted.
const LEGACY_FAVORITE_BASES_KEY = 'metasheet:multitable:favorite-base-ids:v1'
const FAVORITE_BASES_KEY_PREFIX = 'metasheet:multitable:favorite-base-ids:v2:user:'
const favoriteBasesKey = (userId: string): string => `${FAVORITE_BASES_KEY_PREFIX}${encodeURIComponent(userId)}`
// The browser-wide list this module used to keep. It is no longer read or written; it is deleted.
const LEGACY_RECENT_BASES_KEY = 'metasheet:multitable:recent-base-opens:v1'
const RECENT_BASES_KEY_PREFIX = 'metasheet:multitable:recent-base-opens:v2:user:'
const recentBasesKey = (userId: string): string => `${RECENT_BASES_KEY_PREFIX}${encodeURIComponent(userId)}`

const b64url = (value: unknown): string => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fakeJwt = (claims: Record<string, unknown>): string => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(claims)}.sig`

const USER_A = 'user-a-001'
const USER_B = 'user-b-002'

// The person is whoever's session token is in real browser storage, exactly as in the app (the id
// comes from utils/shellRecentOpens.ts#readShellRecentUserId, which nothing here stubs).
function signIn(userId: string, claim: 'userId' | 'sub' | 'id' = 'userId'): void {
  localStorage.setItem('auth_token', fakeJwt({ [claim]: userId, email: `${userId}@example.test`, exp: 4102444800 }))
}

function signOut(): void {
  localStorage.removeItem('auth_token')
  localStorage.removeItem('jwt')
  localStorage.removeItem('devToken')
}

function recentBaseKeys(storage: Storage): string[] {
  const keys: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key && key.startsWith('metasheet:multitable:recent-base-opens')) keys.push(key)
  }
  return keys.sort()
}

function favoriteBaseKeys(storage: Storage): string[] {
  const keys: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key && key.startsWith('metasheet:multitable:favorite-base-ids')) keys.push(key)
  }
  return keys.sort()
}

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem(key: string) {
      return store.get(key) ?? null
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
    removeItem(key: string) {
      store.delete(key)
    },
    clear() {
      store.clear()
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null
    },
    get length() {
      return store.size
    },
  } as Storage
}

function base(id: string, name = id): MetaBase {
  return { id, name }
}

beforeEach(() => {
  localStorage.clear()
})

describe('multitable base local state', () => {
  it('reads corrupted localStorage payloads defensively', () => {
    signIn(USER_A)
    const storage = createMemoryStorage()
    storage.setItem(favoriteBasesKey(USER_A), '{bad')
    storage.setItem(recentBasesKey(USER_A), JSON.stringify([{ baseId: 'base_a' }, null, 'bad']))

    expect(readFavoriteBaseIds(storage)).toEqual([])
    expect(readRecentBaseOpens(storage)).toEqual([])
  })

  it('toggles favorite base ids and de-duplicates stored ids', () => {
    signIn(USER_A)
    const storage = createMemoryStorage()
    storage.setItem(favoriteBasesKey(USER_A), JSON.stringify(['base_a', 'base_a']))

    expect(toggleFavoriteBaseId('base_b', storage)).toEqual(['base_b', 'base_a'])
    expect(toggleFavoriteBaseId('base_a', storage)).toEqual(['base_b'])
    expect(readFavoriteBaseIds(storage)).toEqual(['base_b'])
  })

  it('remembers recent opens with de-dupe and newest-first ordering', () => {
    signIn(USER_A)
    const storage = createMemoryStorage()

    rememberRecentBaseOpen('base_a', storage)
    rememberRecentBaseOpen('base_b', storage)
    rememberRecentBaseOpen('base_a', storage)

    const recent = readRecentBaseOpens(storage)
    expect(recent.map((entry) => entry.baseId)).toEqual(['base_a', 'base_b'])
    expect(recent[0]?.openedAt).toBeTypeOf('string')
  })

  it('sorts favorites before recents and preserves API order fallback', () => {
    const bases = [
      base('base_a', 'A'),
      base('base_b', 'B'),
      base('base_c', 'C'),
      base('base_d', 'D'),
    ]

    const sorted = decorateAndSortBases(
      bases,
      ['base_c', 'missing_base'],
      [
        { baseId: 'base_b', openedAt: '2026-05-18T10:00:00.000Z' },
        { baseId: 'base_d', openedAt: '2026-05-18T09:00:00.000Z' },
        { baseId: 'missing_base', openedAt: '2026-05-18T11:00:00.000Z' },
      ],
    )

    expect(sorted.map((item) => item.id)).toEqual(['base_c', 'base_b', 'base_d', 'base_a'])
    expect(sorted[0]).toMatchObject({ id: 'base_c', isFavorite: true, lastOpenedAt: null })
    expect(sorted[1]).toMatchObject({ id: 'base_b', isFavorite: false, lastOpenedAt: '2026-05-18T10:00:00.000Z' })
    expect(sorted[3]).toMatchObject({ id: 'base_a', isFavorite: false, lastOpenedAt: null })
  })
})


describe('recent base opens: one list per person', () => {
  it('stores the opens under the signed-in person\'s own key, never the browser-wide one', () => {
    signIn(USER_A)
    rememberRecentBaseOpen('base_a')

    expect(recentBaseKeys(localStorage)).toEqual([recentBasesKey(USER_A)])
    expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(recentBasesKey(USER_A)) as string)).toEqual([
      { baseId: 'base_a', openedAt: expect.any(String) },
    ])
  })

  it('never shows person A\'s opens to person B on the same browser, and keeps each list apart', () => {
    signIn(USER_A)
    rememberRecentBaseOpen('base_a1')
    rememberRecentBaseOpen('base_a2')

    signIn(USER_B)
    expect(readRecentBaseOpens()).toEqual([])
    expect(rememberRecentBaseOpen('base_b1').map((entry) => entry.baseId)).toEqual(['base_b1'])

    signIn(USER_A)
    expect(readRecentBaseOpens().map((entry) => entry.baseId)).toEqual(['base_a2', 'base_a1'])
    signIn(USER_B)
    expect(readRecentBaseOpens().map((entry) => entry.baseId)).toEqual(['base_b1'])
  })

  it('takes the person from the token subject (sub, then userId, then id), never the e-mail or the token', () => {
    signIn('subject-7', 'sub')
    rememberRecentBaseOpen('base_a')
    expect(recentBaseKeys(localStorage)).toEqual([recentBasesKey('subject-7')])
    const token = localStorage.getItem('auth_token') as string
    for (const key of recentBaseKeys(localStorage)) {
      expect(key).not.toContain('example.test')
      expect(key).not.toContain(token)
    }
  })

  it('encodes the id in the key, so an id cannot reach into another key', () => {
    signIn('a:b/c')
    rememberRecentBaseOpen('base_a')
    expect(recentBaseKeys(localStorage)).toEqual([`${RECENT_BASES_KEY_PREFIX}a%3Ab%2Fc`])
  })

  it('records nothing and reads nothing when no person is known', () => {
    signIn(USER_A)
    rememberRecentBaseOpen('base_a')
    signOut()

    expect(readRecentBaseOpens()).toEqual([])
    expect(rememberRecentBaseOpen('base_x')).toEqual([])
    expect(recentBaseKeys(localStorage)).toEqual([recentBasesKey(USER_A)])
    expect(JSON.parse(localStorage.getItem(recentBasesKey(USER_A)) as string).map((entry: { baseId: string }) => entry.baseId)).toEqual(['base_a'])

    // A token with no subject is no person either.
    localStorage.setItem('auth_token', fakeJwt({ email: 'nobody@example.test' }))
    expect(rememberRecentBaseOpen('base_y')).toEqual([])
    localStorage.setItem('auth_token', 'not-a-jwt')
    expect(rememberRecentBaseOpen('base_z')).toEqual([])
    expect(recentBaseKeys(localStorage)).toEqual([recentBasesKey(USER_A)])
  })
})

describe('recent base opens: the browser-wide list is deleted, never imported', () => {
  const LEGACY_ENTRIES = JSON.stringify([{ baseId: 'base_global', openedAt: '2026-11-30T00:00:00.000Z' }])

  it('deletes it on the first read and does not show its entries to the signed-in person', () => {
    localStorage.setItem(LEGACY_RECENT_BASES_KEY, LEGACY_ENTRIES)
    signIn(USER_A)

    expect(readRecentBaseOpens()).toEqual([])
    expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
  })

  it('deletes it on the first open and does not fold its entries into the person\'s list', () => {
    localStorage.setItem(LEGACY_RECENT_BASES_KEY, LEGACY_ENTRIES)
    signIn(USER_A)

    expect(rememberRecentBaseOpen('base_a').map((entry) => entry.baseId)).toEqual(['base_a'])
    expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
    expect(localStorage.getItem(recentBasesKey(USER_A))).not.toContain('base_global')
  })

  it('deletes it with nobody signed in too', () => {
    localStorage.setItem(LEGACY_RECENT_BASES_KEY, LEGACY_ENTRIES)
    signOut()

    expect(readRecentBaseOpens()).toEqual([])
    expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
    expect(recentBaseKeys(localStorage)).toEqual([])
  })
})

describe('recent base opens: ids only, bounded', () => {
  it('reads and writes back only the base id and the time, whatever else an entry carries', () => {
    signIn(USER_A)
    localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([
      { baseId: 'base_old', openedAt: '2026-11-01T00:00:00.000Z', name: 'Payroll 2026', ownerEmail: 'x@example.test' },
    ]))

    expect(readRecentBaseOpens()).toEqual([{ baseId: 'base_old', openedAt: '2026-11-01T00:00:00.000Z' }])
    rememberRecentBaseOpen('base_new')
    const stored = JSON.parse(localStorage.getItem(recentBasesKey(USER_A)) as string) as Array<Record<string, unknown>>
    for (const entry of stored) expect(Object.keys(entry).sort()).toEqual(['baseId', 'openedAt'])
    expect(localStorage.getItem(recentBasesKey(USER_A))).not.toContain('Payroll')
  })

  it('drops entries with an empty, overlong or non-string id, or an unreadable time', () => {
    signIn(USER_A)
    localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([
      { baseId: 'base_ok', openedAt: '2026-11-01T00:00:00.000Z' },
      { baseId: '', openedAt: '2026-11-02T00:00:00.000Z' },
      { baseId: '   ', openedAt: '2026-11-02T00:00:00.000Z' },
      { baseId: 'x'.repeat(201), openedAt: '2026-11-03T00:00:00.000Z' },
      { baseId: 42, openedAt: '2026-11-04T00:00:00.000Z' },
      { baseId: 'base_bad_time', openedAt: 'yesterday' },
    ]))

    expect(readRecentBaseOpens().map((entry) => entry.baseId)).toEqual(['base_ok'])
    expect(rememberRecentBaseOpen('x'.repeat(201))).toEqual([])
  })

  it('reads back one entry per base, the newest', () => {
    signIn(USER_A)
    localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([
      { baseId: 'base_a', openedAt: '2026-11-01T00:00:00.000Z' },
      { baseId: 'base_b', openedAt: '2026-11-02T00:00:00.000Z' },
      { baseId: 'base_a', openedAt: '2026-11-03T00:00:00.000Z' },
    ]))

    expect(readRecentBaseOpens()).toEqual([
      { baseId: 'base_a', openedAt: '2026-11-03T00:00:00.000Z' },
      { baseId: 'base_b', openedAt: '2026-11-02T00:00:00.000Z' },
    ])
  })

  it('keeps one entry per base (the newest) and at most twenty', () => {
    signIn(USER_A)
    const entries = Array.from({ length: 25 }, (_, index) => ({
      baseId: `base_${index}`,
      openedAt: new Date(Date.UTC(2026, 10, 1, index)).toISOString(),
    }))
    entries.push({ baseId: 'base_24', openedAt: '2026-01-01T00:00:00.000Z' })
    localStorage.setItem(recentBasesKey(USER_A), JSON.stringify(entries))

    const read = readRecentBaseOpens()
    expect(read).toHaveLength(20)
    expect(read[0]).toEqual({ baseId: 'base_24', openedAt: new Date(Date.UTC(2026, 10, 1, 24)).toISOString() })
    expect(new Set(read.map((entry) => entry.baseId)).size).toBe(20)

    rememberRecentBaseOpen('base_new')
    const stored = JSON.parse(localStorage.getItem(recentBasesKey(USER_A)) as string) as Array<{ baseId: string }>
    expect(stored).toHaveLength(20)
    expect(stored[0]?.baseId).toBe('base_new')
  })
})

// Favorites are a deliberate choice, but the old browser-wide list cannot say whose choice it was,
// so the same rules as recent opens hold: one list per person, keyed by the token subject; nothing
// without a person; the old list deleted, never imported; ids only and bounded.
describe('favorite bases: one list per person', () => {
  it('stores favorites under the signed-in person\'s own key, never the browser-wide one', () => {
    signIn(USER_A)
    expect(toggleFavoriteBaseId('base_a')).toEqual(['base_a'])

    expect(favoriteBaseKeys(localStorage)).toEqual([favoriteBasesKey(USER_A)])
    expect(localStorage.getItem(LEGACY_FAVORITE_BASES_KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) as string)).toEqual(['base_a'])
  })

  it('never shows person A\'s favorites to person B on the same browser, and keeps each list apart', () => {
    signIn(USER_A)
    toggleFavoriteBaseId('base_a1')
    toggleFavoriteBaseId('base_a2')

    signIn(USER_B)
    expect(readFavoriteBaseIds()).toEqual([])
    expect(toggleFavoriteBaseId('base_b1')).toEqual(['base_b1'])
    // B un-favoriting a base A favorited is B's own toggle on B's list; A's list is untouched.
    expect(toggleFavoriteBaseId('base_a1')).toEqual(['base_a1', 'base_b1'])
    expect(toggleFavoriteBaseId('base_a1')).toEqual(['base_b1'])

    signIn(USER_A)
    expect(readFavoriteBaseIds()).toEqual(['base_a2', 'base_a1'])
    signIn(USER_B)
    expect(readFavoriteBaseIds()).toEqual(['base_b1'])
    expect(favoriteBaseKeys(localStorage)).toEqual([favoriteBasesKey(USER_A), favoriteBasesKey(USER_B)].sort())
  })

  it('takes the person from the token subject, never the e-mail or the token, and encodes it in the key', () => {
    signIn('subject-7', 'sub')
    toggleFavoriteBaseId('base_a')
    expect(favoriteBaseKeys(localStorage)).toEqual([favoriteBasesKey('subject-7')])
    const token = localStorage.getItem('auth_token') as string
    for (const key of favoriteBaseKeys(localStorage)) {
      expect(key).not.toContain('example.test')
      expect(key).not.toContain(token)
    }

    localStorage.clear()
    signIn('a:b/c')
    toggleFavoriteBaseId('base_a')
    expect(favoriteBaseKeys(localStorage)).toEqual([`${FAVORITE_BASES_KEY_PREFIX}a%3Ab%2Fc`])
  })

  it('records nothing and reads nothing when no person is known', () => {
    signIn(USER_A)
    toggleFavoriteBaseId('base_a')
    signOut()
    // Keys a missing id could collapse into, so a read without a person has something to find.
    localStorage.setItem(favoriteBasesKey('null'), JSON.stringify(['base_null']))
    localStorage.setItem(favoriteBasesKey('undefined'), JSON.stringify(['base_undefined']))
    localStorage.setItem(FAVORITE_BASES_KEY_PREFIX, JSON.stringify(['base_empty']))

    expect(readFavoriteBaseIds()).toEqual([])
    expect(toggleFavoriteBaseId('base_x')).toEqual([])
    expect(JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) as string)).toEqual(['base_a'])
    expect(localStorage.getItem(favoriteBasesKey('null'))).toBe(JSON.stringify(['base_null']))
    expect(localStorage.getItem(favoriteBasesKey('undefined'))).toBe(JSON.stringify(['base_undefined']))
    expect(localStorage.getItem(FAVORITE_BASES_KEY_PREFIX)).toBe(JSON.stringify(['base_empty']))

    // A token with no subject is no person either.
    localStorage.setItem('auth_token', fakeJwt({ email: 'nobody@example.test' }))
    expect(toggleFavoriteBaseId('base_y')).toEqual([])
    localStorage.setItem('auth_token', 'not-a-jwt')
    expect(toggleFavoriteBaseId('base_z')).toEqual([])
    expect(readFavoriteBaseIds()).toEqual([])
    expect(favoriteBaseKeys(localStorage)).toEqual([
      FAVORITE_BASES_KEY_PREFIX,
      favoriteBasesKey('null'),
      favoriteBasesKey('undefined'),
      favoriteBasesKey(USER_A),
    ].sort())
  })
})

describe('favorite bases: the browser-wide list is deleted, never imported', () => {
  const LEGACY_IDS = JSON.stringify(['base_global', 'base_shared'])

  it('deletes it on the first read and does not show its ids to the signed-in person', () => {
    localStorage.setItem(LEGACY_FAVORITE_BASES_KEY, LEGACY_IDS)
    signIn(USER_A)

    expect(readFavoriteBaseIds()).toEqual([])
    expect(localStorage.getItem(LEGACY_FAVORITE_BASES_KEY)).toBeNull()
    // Not imported: no per-person list was created from it.
    expect(favoriteBaseKeys(localStorage)).toEqual([])
  })

  it('deletes it on the first toggle and does not fold its ids into the person\'s list', () => {
    localStorage.setItem(LEGACY_FAVORITE_BASES_KEY, LEGACY_IDS)
    signIn(USER_A)

    expect(toggleFavoriteBaseId('base_a')).toEqual(['base_a'])
    expect(localStorage.getItem(LEGACY_FAVORITE_BASES_KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) as string)).toEqual(['base_a'])
    // Toggling a legacy id adds it (it was never the person's), rather than removing it.
    expect(toggleFavoriteBaseId('base_global')).toEqual(['base_global', 'base_a'])
  })

  it('deletes it with nobody signed in too', () => {
    localStorage.setItem(LEGACY_FAVORITE_BASES_KEY, LEGACY_IDS)
    signOut()

    expect(readFavoriteBaseIds()).toEqual([])
    expect(localStorage.getItem(LEGACY_FAVORITE_BASES_KEY)).toBeNull()
    expect(favoriteBaseKeys(localStorage)).toEqual([])
  })

  it('purgeLegacyFavoriteBaseIds deletes only the browser-wide list, without reading it into anyone\'s', () => {
    localStorage.setItem(LEGACY_FAVORITE_BASES_KEY, LEGACY_IDS)
    localStorage.setItem(favoriteBasesKey(USER_A), JSON.stringify(['base_a']))

    purgeLegacyFavoriteBaseIds()
    purgeLegacyFavoriteBaseIds()

    expect(favoriteBaseKeys(localStorage)).toEqual([favoriteBasesKey(USER_A)])
    expect(localStorage.getItem(favoriteBasesKey(USER_A))).toBe(JSON.stringify(['base_a']))
  })
})

describe('favorite bases: ids only, bounded', () => {
  it('drops empty, overlong or non-string ids and keeps the valid ones', () => {
    signIn(USER_A)
    localStorage.setItem(favoriteBasesKey(USER_A), JSON.stringify([
      'base_ok',
      '',
      '   ',
      'x'.repeat(201),
      42,
      { baseId: 'base_obj', name: 'Payroll 2026' },
      'base_ok2',
    ]))

    expect(readFavoriteBaseIds()).toEqual(['base_ok', 'base_ok2'])
    toggleFavoriteBaseId('base_new')
    expect(JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) as string)).toEqual(['base_new', 'base_ok', 'base_ok2'])
    expect(localStorage.getItem(favoriteBasesKey(USER_A))).not.toContain('Payroll')
  })

  it('does not store an invalid id, and leaves the person\'s list as it was', () => {
    signIn(USER_A)
    toggleFavoriteBaseId('base_a')
    const before = localStorage.getItem(favoriteBasesKey(USER_A))

    expect(toggleFavoriteBaseId('x'.repeat(201))).toEqual(['base_a'])
    expect(toggleFavoriteBaseId('   ')).toEqual(['base_a'])
    expect(localStorage.getItem(favoriteBasesKey(USER_A))).toBe(before)
  })

  it('reads back one entry per base', () => {
    signIn(USER_A)
    localStorage.setItem(favoriteBasesKey(USER_A), JSON.stringify(['base_a', 'base_b', 'base_a']))
    expect(readFavoriteBaseIds()).toEqual(['base_a', 'base_b'])
  })

  it('keeps at most one hundred favorites, on read and on write', () => {
    signIn(USER_A)
    const ids = Array.from({ length: 105 }, (_, index) => `base_${index}`)
    localStorage.setItem(favoriteBasesKey(USER_A), JSON.stringify(ids))

    const read = readFavoriteBaseIds()
    expect(read).toHaveLength(100)
    expect(read[0]).toBe('base_0')
    expect(read[99]).toBe('base_99')

    expect(toggleFavoriteBaseId('base_new')).toHaveLength(100)
    const stored = JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) as string) as string[]
    expect(stored).toHaveLength(100)
    expect(stored[0]).toBe('base_new')
    expect(stored).not.toContain('base_99')
  })
})
