import type { MetaBase } from '../types'
import { readShellRecentUserId } from '../../utils/shellRecentOpens'

/**
 * FAVORITE BASES ARE ONE LIST PER PERSON, under the same rules as recent opens below.
 *
 * The list is stored under a key that carries the signed-in person's stable id
 * (`readShellRecentUserId`: the session token's subject claim, never the e-mail and never the
 * token). With no known person nothing is read and nothing is written. An entry is a base id and
 * nothing else; ids are bounded, one per base, at most `FAVORITE_BASE_IDS_LIMIT` (the newest
 * favorite first; past the limit the oldest falls off).
 *
 * The list used to live under one browser-wide key (`LEGACY_FAVORITE_BASE_IDS_KEY`). Favorites are
 * a deliberate choice, but that list cannot say whose choice it was, so it is deleted, never migrated:
 * on every read and every toggle here, and once when the app shell loads
 * (`purgeLegacyFavoriteBaseIds`, called from App.vue). People lose their old favorites once.
 */
const LEGACY_FAVORITE_BASE_IDS_KEY = 'metasheet:multitable:favorite-base-ids:v1'
const FAVORITE_BASE_IDS_KEY_PREFIX = 'metasheet:multitable:favorite-base-ids:v2:user:'
const FAVORITE_BASE_IDS_LIMIT = 100

/**
 * RECENT BASE OPENS ARE ONE LIST PER PERSON.
 *
 * The list is stored under a key that carries the signed-in person's stable id, the same id the
 * top bar's 最近 menu uses (`readShellRecentUserId`: the session token's subject claim, never the
 * e-mail and never the token). With no known person nothing is read and nothing is written, so
 * two people sharing one browser never see each other's recent bases, and a signed-out tab
 * records nothing. An entry is `{ baseId, openedAt }` and nothing else: names are resolved at
 * display time from the bases list the viewer is allowed to load. Both fields are whitelisted on
 * read AND on write, ids are bounded, one entry per base, at most `RECENT_BASE_OPENS_LIMIT`.
 *
 * The list used to live under one browser-wide key (`LEGACY_RECENT_BASE_OPENS_KEY`). Its entries
 * cannot be attributed to anyone, so it is deleted, never migrated: on every read and every open
 * here, and once when the app shell loads (`purgeLegacyRecentBaseOpens`, called from App.vue).
 */
const LEGACY_RECENT_BASE_OPENS_KEY = 'metasheet:multitable:recent-base-opens:v1'
const RECENT_BASE_OPENS_KEY_PREFIX = 'metasheet:multitable:recent-base-opens:v2:user:'
const RECENT_BASE_OPENS_LIMIT = 20
const MAX_BASE_ID_LENGTH = 200

export interface RecentBaseOpen {
  baseId: string
  openedAt: string
}

export interface DecoratedBase extends MetaBase {
  isFavorite: boolean
  lastOpenedAt: string | null
}

function getStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage
  return typeof localStorage === 'undefined' ? null : localStorage
}

function isBoundedBaseId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_BASE_ID_LENGTH
}

/** The whitelisted copy of one entry (base id and time only), or null when it is not valid. */
function sanitizeRecentBaseOpen(value: unknown): RecentBaseOpen | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (!isBoundedBaseId(record.baseId)) return null
  if (typeof record.openedAt !== 'string' || Number.isNaN(Date.parse(record.openedAt))) return null
  return { baseId: record.baseId, openedAt: record.openedAt }
}

/** Newest first, one entry per base (the newest), at most the limit. */
function normalizeRecentBaseOpens(entries: readonly unknown[]): RecentBaseOpen[] {
  const valid = entries
    .map(sanitizeRecentBaseOpen)
    .filter((entry): entry is RecentBaseOpen => entry !== null)
    .sort((left, right) => Date.parse(right.openedAt) - Date.parse(left.openedAt))
  const seen = new Set<string>()
  const unique: RecentBaseOpen[] = []
  for (const entry of valid) {
    if (seen.has(entry.baseId)) continue
    seen.add(entry.baseId)
    unique.push(entry)
  }
  return unique.slice(0, RECENT_BASE_OPENS_LIMIT)
}

function recentBaseOpensKey(userId: string): string {
  return `${RECENT_BASE_OPENS_KEY_PREFIX}${encodeURIComponent(userId)}`
}

/**
 * Deletes the old browser-wide recent-bases list. Its entries are not read first and are not
 * moved into anyone's list. Safe to call any number of times.
 */
export function purgeLegacyRecentBaseOpens(storage?: Storage | null): void {
  const target = getStorage(storage)
  if (!target) return
  try {
    target.removeItem(LEGACY_RECENT_BASE_OPENS_KEY)
  } catch {
    // Best-effort cleanup: an unavailable storage must not block navigation.
  }
}

/**
 * Deletes the old browser-wide favorites list. Its ids are not read first and are not moved into
 * anyone's list. Safe to call any number of times.
 */
export function purgeLegacyFavoriteBaseIds(storage?: Storage | null): void {
  const target = getStorage(storage)
  if (!target) return
  try {
    target.removeItem(LEGACY_FAVORITE_BASE_IDS_KEY)
  } catch {
    // Best-effort cleanup: an unavailable storage must not block navigation.
  }
}

function favoriteBaseIdsKey(userId: string): string {
  return `${FAVORITE_BASE_IDS_KEY_PREFIX}${encodeURIComponent(userId)}`
}

/** Valid ids only, in order, one per base, at most the limit. */
function normalizeFavoriteBaseIds(ids: readonly unknown[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (!isBoundedBaseId(id) || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  return unique.slice(0, FAVORITE_BASE_IDS_LIMIT)
}

function readFavoriteBaseIdsFor(userId: string, target: Storage): string[] {
  try {
    const raw = target.getItem(favoriteBaseIdsKey(userId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? normalizeFavoriteBaseIds(parsed) : []
  } catch {
    return []
  }
}

/** The signed-in person's favorite base ids, newest first. Empty when no person is known. */
export function readFavoriteBaseIds(storage?: Storage | null): string[] {
  const target = getStorage(storage)
  if (!target) return []
  purgeLegacyFavoriteBaseIds(target)
  const userId = readShellRecentUserId()
  if (!userId) return []
  return readFavoriteBaseIdsFor(userId, target)
}

/**
 * Add or remove one base in the signed-in person's favorites and return their list. Stores nothing
 * (and returns []) when no person is known; an invalid base id leaves the list as it was. The person
 * is resolved here, at write time, so a list read for one person is never written under another's
 * key.
 */
export function toggleFavoriteBaseId(baseId: string, storage?: Storage | null): string[] {
  const target = getStorage(storage)
  if (!target) return []
  purgeLegacyFavoriteBaseIds(target)
  const userId = readShellRecentUserId()
  if (!userId) return []
  const current = readFavoriteBaseIdsFor(userId, target)
  // An invalid id is dropped by the normalization below, so the list is written back as it was.
  const next = normalizeFavoriteBaseIds(
    current.includes(baseId) ? current.filter((id) => id !== baseId) : [baseId, ...current],
  )
  try {
    target.setItem(favoriteBaseIdsKey(userId), JSON.stringify(next))
  } catch {
    // Local UI preferences are non-critical; private-mode/quota failures should not block navigation.
  }
  return next
}

function readRecentBaseOpensFor(userId: string, target: Storage): RecentBaseOpen[] {
  try {
    const raw = target.getItem(recentBaseOpensKey(userId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? normalizeRecentBaseOpens(parsed) : []
  } catch {
    return []
  }
}

/** The signed-in person's recent base opens, newest first. Empty when no person is known. */
export function readRecentBaseOpens(storage?: Storage | null): RecentBaseOpen[] {
  const target = getStorage(storage)
  if (!target) return []
  purgeLegacyRecentBaseOpens(target)
  const userId = readShellRecentUserId()
  if (!userId) return []
  return readRecentBaseOpensFor(userId, target)
}

/**
 * Put one base at the front of the signed-in person's list and return that list. Records nothing
 * (and returns []) when no person is known or the base id is not valid. The person is resolved
 * here, at write time, so a list read for one person is never written under another's key.
 */
export function rememberRecentBaseOpen(baseId: string, storage?: Storage | null): RecentBaseOpen[] {
  const target = getStorage(storage)
  if (!target) return []
  purgeLegacyRecentBaseOpens(target)
  const userId = readShellRecentUserId()
  if (!userId) return []
  const nextEntry = sanitizeRecentBaseOpen({ baseId, openedAt: new Date().toISOString() })
  if (!nextEntry) return []
  const next = normalizeRecentBaseOpens([
    nextEntry,
    ...readRecentBaseOpensFor(userId, target).filter((entry) => entry.baseId !== nextEntry.baseId),
  ])
  try {
    target.setItem(recentBaseOpensKey(userId), JSON.stringify(next))
  } catch {
    // Recent-open ordering is best-effort local state only.
  }
  return next
}

export function decorateAndSortBases(
  bases: readonly MetaBase[],
  favoriteBaseIds: readonly string[],
  recentBaseOpens: readonly RecentBaseOpen[],
): DecoratedBase[] {
  const baseIdSet = new Set(bases.map((base) => base.id))
  const favoriteSet = new Set(favoriteBaseIds.filter((id) => baseIdSet.has(id)))
  const recentByBaseId = new Map(
    recentBaseOpens
      .filter((entry) => baseIdSet.has(entry.baseId))
      .map((entry) => [entry.baseId, entry.openedAt]),
  )

  return bases
    .map((base, index) => ({
      ...base,
      isFavorite: favoriteSet.has(base.id),
      lastOpenedAt: recentByBaseId.get(base.id) ?? null,
      index,
    }))
    .sort((left, right) => {
      const leftFavorite = left.isFavorite ? 1 : 0
      const rightFavorite = right.isFavorite ? 1 : 0
      if (leftFavorite !== rightFavorite) return rightFavorite - leftFavorite

      const leftOpenedAt = left.lastOpenedAt ?? ''
      const rightOpenedAt = right.lastOpenedAt ?? ''
      if (leftOpenedAt !== rightOpenedAt) return rightOpenedAt.localeCompare(leftOpenedAt)

      return left.index - right.index
    })
    .map(({ index: _index, ...base }) => base)
}

