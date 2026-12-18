import { randomUuid } from './uuid'

const STORAGE_KEY = 'metasheet.explicitSessionOrg.v1'
export const EXPLICIT_SESSION_ORG_KEY = STORAGE_KEY
const INVALID_SESSION = 'SESSION_ORG_REAUTH_REQUIRED'

type ExplicitSession = { token: string; actor: string; tenantId: string; exp: number; epoch: string }
type SessionChange = { previous: string | null; epoch: string }

// All tabs reserve and publish through this store. Only a random intent ID is
// persisted. Each readwrite transaction ends before any network I/O.
const INTENT_STORE = 'switches'
const CURRENT_INTENT = 'latest'

function withSwitchIntent(update: (store: IDBObjectStore, latest: unknown) => boolean): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('metasheet.sessionOrgSwitch', 1)
    let blocked = false
    open.onupgradeneeded = () => open.result.createObjectStore(INTENT_STORE)
    open.onerror = () => reject(open.error)
    open.onblocked = () => {
      blocked = true
      reject(new Error('SESSION_ORG_SWITCH_UNAVAILABLE'))
    }
    open.onsuccess = () => {
      const db = open.result
      try {
        if (blocked) return
        // A competing tab cannot reserve a new intent between this read and
        // the synchronous session write performed by the winning callback.
        const tx = db.transaction(INTENT_STORE, 'readwrite')
        const store = tx.objectStore(INTENT_STORE)
        const read = store.get(CURRENT_INTENT)
        let result = false
        tx.oncomplete = () => resolve(result)
        tx.onabort = () => reject(tx.error ?? new Error('SESSION_ORG_SWITCH_UNAVAILABLE'))
        read.onsuccess = () => {
          try { result = update(store, read.result) } catch { tx.abort() }
        }
      } catch (err) {
        reject(err)
      } finally {
        db.close() // Outstanding transactions finish before the connection closes.
      }
    }
  })
}

export async function reserveSessionOrgSwitch(isCurrent: () => boolean): Promise<string | null> {
  const id = randomUuid()
  const reserved = await withSwitchIntent((store) => {
    if (!isCurrent()) return false
    store.put(id, CURRENT_INTENT)
    return true
  })
  return reserved ? id : null
}

export async function finishSessionOrgSwitch(id: string, publish: () => boolean): Promise<boolean> {
  let published = false
  try {
    return await withSwitchIntent((_store, latest) => {
      published = latest === id && publish()
      return published
    })
  } catch (err) {
    // Publication changes localStorage while this transaction holds the lock.
    // A subsequent IndexedDB abort cannot undo an already installed session.
    if (published) return true
    throw err
  }
}

// Origin-shared current-session metadata, never a login preference or grant.
// No auth/API imports: the principal module supplies its existing payload parser.
export function readExplicitSession(token: string | null, payload: Record<string, unknown> | null): ExplicitSession | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const marker = JSON.parse(raw)
    const actor = payload?.userId ?? payload?.sub ?? payload?.id
    if (marker?.state !== 'ready' || !token || marker.token !== token
      || typeof marker.actor !== 'string' || !marker.actor || marker.actor !== actor
      || typeof marker.tenantId !== 'string' || !marker.tenantId || marker.tenantId !== payload?.tenantId
      || marker.exp !== payload?.exp || typeof marker.exp !== 'number'
      || !Number.isFinite(marker.exp) || marker.exp <= Date.now() / 1000
      || typeof marker.epoch !== 'string' || !marker.epoch
      || localStorage.getItem('auth_token') !== token || localStorage.getItem('jwt') !== token) {
      throw new Error(INVALID_SESSION)
    }
    return marker as ExplicitSession
  } catch { throw new Error(INVALID_SESSION) }
}

export function beginExplicitSessionOrgChange(expectedToken: string): SessionChange | null {
  try {
    if (localStorage.getItem('auth_token') !== expectedToken) return null
    const change = { previous: localStorage.getItem(STORAGE_KEY), epoch: randomUuid() }
    // Install the barrier BEFORE either token alias changes. Every reader blocks
    // on this state rather than temporarily falling back to an old login hint.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: 'changing', epoch: change.epoch }))
    return change
  } catch { return null }
}

export function ownsExplicitSessionOrgChange(change: SessionChange): boolean {
  try {
    const marker = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
    return marker?.state === 'changing' && marker.epoch === change.epoch
  } catch { return false }
}

export function installExplicitSessionOrg(token: string, tenantId: string, payload: Record<string, unknown>, change: SessionChange): boolean {
  const actor = payload.userId ?? payload.sub ?? payload.id
  if (typeof actor !== 'string' || !actor || payload.tenantId !== tenantId
    || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= Date.now() / 1000) return false
  try {
    if (!ownsExplicitSessionOrgChange(change) || localStorage.getItem('auth_token') !== token
      || localStorage.getItem('jwt') !== token) return false
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: 'ready', token, actor, tenantId, exp: payload.exp, epoch: change.epoch }))
    const published = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
    return published?.state === 'ready' && published.epoch === change.epoch
      && localStorage.getItem('auth_token') === token && localStorage.getItem('jwt') === token
  } catch { return false }
}

export function restoreExplicitSessionOrg(change: SessionChange): void {
  if (!ownsExplicitSessionOrgChange(change)) return
  if (change.previous === null) localStorage.removeItem(STORAGE_KEY)
  else localStorage.setItem(STORAGE_KEY, change.previous)
}

export function clearExplicitSessionOrg(): void {
  try { localStorage.removeItem(STORAGE_KEY) } catch { /* An unreadable marker remains fail-closed. */ }
}
