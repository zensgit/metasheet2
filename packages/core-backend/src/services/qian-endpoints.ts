import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import * as ipaddr from 'ipaddr.js'
import { isBlockedEgressIp } from '../guards/egress-guard'
import { redactString } from '../multitable/automation-log-redact'
import { AI_BASE_URL_ENV, AI_LOCAL_PROVIDER } from './ai-provider-readiness'
import { authorizeAiRoute, type AiReadEnv } from './ai-routing-policy'

type Scope = 'private' | 'cloud'
type Endpoint = { baseUrl: string; scope: Scope | 'unapproved' }
const maxResponse = 128 * 1024

// The shared routing policy also regards loopback and link-local as local.
// User-supplied connections are stricter: permit only private unicast networks
// and apply the same check to every DNS answer before opening a socket.
export function qianAddressAllowed(address: string, scope: Scope): boolean {
  if (!isIP(address) || address.includes('%') || address === '168.63.129.16') return false
  const ip = ipaddr.parse(address)
  if (scope === 'private') {
    return ip.range() === 'private' || (ip.range() === 'uniqueLocal' && ip.toString() !== 'fd00:ec2::254')
  }
  return scope === 'cloud' && ip.range() === 'unicast' && !isBlockedEgressIp(address)
}

// Validate the raw shape before WHATWG URL normalization can elide credentials,
// a dot-segment, an empty query/fragment, or other surprising spellings.
function canonicalRoot(value: string): string | null {
  if (typeof value !== 'string' || value.length > 512 || redactString(value) !== value) return null
  const raw = value.replace(/\/+$/, '')
  const match = /^https?:\/\/([a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[1-9]\d{0,4})?((?:\/[a-z0-9._~-]+)*)$/i.exec(raw)
  if (!match || match[2].split('/').some(segment => segment === '..' || segment === '.')) return null
  try {
    const url = new URL(raw)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host)) {
      if (!qianAddressAllowed(host, 'private') && !qianAddressAllowed(host, 'cloud')) return null
      if (isIP(host) === 4 && host !== match[1]) return null
    } else {
      if (host.length > 253 || !host.includes('.') || host.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return null
      if (host.endsWith('.localhost') || /^(?:metadata|instance-data)\./.test(host) ||
          ['localhost.localdomain', 'host.docker.internal', 'gateway.docker.internal'].includes(host)) return null
    }
    const path = match[2].replace(/\/v1$/, '')
    if (/\/(?:v1|chat\/completions)$/.test(path)) return null
    return url.origin + path
  } catch { return null }
}

export function qianEndpoint(baseUrl: string, env: AiReadEnv = process.env): Endpoint | null {
  const root = canonicalRoot(baseUrl)
  if (!root) return null
  const url = new URL(root)
  const builtin = env[AI_BASE_URL_ENV]?.trim()
  if (builtin) {
    try {
      const reserved = new URL(builtin)
      if (reserved.hostname.replace(/\.$/, '') === url.hostname && reserved.port === url.port &&
          reserved.protocol === url.protocol) return null
    } catch { return null }
  }
  const listed = (env.STOCK_PREP_ASSISTANT_ENDPOINTS ?? '').split(',').some(entry => canonicalRoot(entry.trim()) === root)
  if (listed) {
    const selected = { ...env, [AI_BASE_URL_ENV]: root }
    const local = authorizeAiRoute(AI_LOCAL_PROVIDER, 'business', selected)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (local.allowed && local.tier === 'local') {
      if (!isIP(host) || qianAddressAllowed(host, 'private')) return { baseUrl: root, scope: 'private' }
    } else if (url.protocol === 'https:') {
      const cloud = authorizeAiRoute('openai', 'non-sensitive', selected)
      if (cloud.allowed && cloud.tier === 'cloud') return { baseUrl: root, scope: 'cloud' }
    }
  }
  // HTTPS profiles may be saved before deployment approval, but cannot run.
  return url.protocol === 'https:' ? { baseUrl: root, scope: 'unapproved' } : null
}

function unavailable(): Error { return new Error('Model connection unavailable') }

// Callers re-authorize with qianEndpoint at dispatch. A new single-use socket
// uses the validated IP while keeping the original Host, SNI and TLS checks.
export async function qianFetch(baseUrl: string, options: RequestInit, scope: Scope): Promise<Response> {
  try {
    if (canonicalRoot(baseUrl) !== baseUrl || options.method !== 'POST' || typeof options.body !== 'string') throw unavailable()
    const url = new URL(baseUrl + '/v1/chat/completions')
    if (url.protocol !== 'https:' && scope !== 'private') throw unavailable()
    const auth = new Headers(options.headers).get('authorization')
    if (!auth || !/^Bearer [!-~]{1,2048}$/.test(auth)) throw unavailable()
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const signal = options.signal ?? undefined
    const body = options.body
    return await new Promise<Response>((resolve, reject) => {
      const fail = () => reject(unavailable())
      if (signal?.aborted) return fail()
      const connect = url.protocol === 'https:' ? httpsRequest : httpRequest
      // Literal hosts bypass Node's lookup callback.
      if (isIP(hostname) && !qianAddressAllowed(hostname, scope)) return fail()
      const req = connect(url, {
        method: 'POST', agent: false, signal,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
        headers: { 'Content-Type': 'application/json', Authorization: auth, 'Content-Length': Buffer.byteLength(body) },
        lookup: (name, opts, cb) => {
          lookup(name, { all: true }).then(rows => {
            if (!rows.length || signal?.aborted || rows.some(r => isIP(r.address) !== r.family || !qianAddressAllowed(r.address, scope))) {
              return cb(unavailable(), '', 0)
            }
            // Node can request either a single address or the array form.
            if (opts.all) cb(null, [rows[0]])
            else cb(null, rows[0].address, rows[0].family)
          }, () => cb(unavailable(), '', 0))
        },
      }, res => {
        const status = res.statusCode ?? 0
        const chunks: Buffer[] = []
        let size = 0
        function stop() { res.destroy(); fail() }
        res.on('error', fail)
        res.on('aborted', fail)
        if (status < 200 || (status >= 300 && status < 400) || Number(res.headers['content-length']) > maxResponse) return stop()
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxResponse) return stop()
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (size > maxResponse || signal?.aborted || !res.complete) return fail()
          try {
            const raw = Buffer.concat(chunks).toString('utf8')
            // Preserve status for retry decisions, and chargeable usage even
            // on failure. Do not forward error details from the remote service.
            if (status >= 400) {
              let usage: unknown
              try { usage = JSON.parse(raw)?.usage } catch { /* non-JSON error */ }
              const parsed = usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined
              const counts = {
                prompt_tokens: Number.isSafeInteger(parsed?.prompt_tokens) ? parsed.prompt_tokens : undefined,
                completion_tokens: Number.isSafeInteger(parsed?.completion_tokens) ? parsed.completion_tokens : undefined,
              }
              return resolve(Response.json({ usage: counts }, { status }))
            }
            const data = JSON.parse(raw)
            if (JSON.stringify(data).includes(JSON.stringify(auth.slice(7)).slice(1, -1))) return fail()
            resolve(Response.json(data, { status }))
          } catch { fail() }
        })
      })
      req.on('error', fail)
      req.on('upgrade', (_res, socket) => { socket.destroy(); fail() })
      req.end(body)
    })
  } catch { throw unavailable() }
}
