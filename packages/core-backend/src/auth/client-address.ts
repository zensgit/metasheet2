/**
 * The caller's address for rate limits and session records.
 *
 * Every nginx template in this repository APPENDS the address it saw to `X-Forwarded-For`
 * (`$proxy_add_x_forwarded_for`), so only the entries counted from the RIGHT were written by our own
 * proxies. The first entry is whatever the caller typed: keyed on it, a rate limit is reset by
 * sending a different header.
 *
 * AUTH_TRUSTED_PROXY_COUNT says how many of our proxies are in front of the backend (default 1).
 * Behind two (a TLS proxy before nginx) set 2, or every user shares the outer proxy's address.
 * 0 ignores the header.
 */
import { isIP } from 'node:net'

import type { Request } from 'express'

const DEFAULT_TRUSTED_PROXY_COUNT = 1
const MAX_TRUSTED_PROXY_COUNT = 5

export function resolveTrustedProxyCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AUTH_TRUSTED_PROXY_COUNT?.trim()
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_TRUSTED_PROXY_COUNT
  const count = Number(raw)
  return count <= MAX_TRUSTED_PROXY_COUNT ? count : DEFAULT_TRUSTED_PROXY_COUNT
}

export function resolveClientAddress(req: Request): string {
  const peer = req.socket?.remoteAddress || req.ip || 'unknown'
  const count = resolveTrustedProxyCount()
  const header = req.headers['x-forwarded-for']
  if (count === 0 || header === undefined) return peer

  const entries = String(header).split(',').map((entry) => entry.trim())
  // Fewer entries than proxies: the request did not come through all of them.
  const address = entries[entries.length - count]
  return address && isIP(address) ? address : peer
}
