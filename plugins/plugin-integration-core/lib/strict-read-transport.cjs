'use strict'

// ---------------------------------------------------------------------------
// Strict read transport - plugin-integration-core (iPaaS step 5, slice H3)
//
// A `fetch` wrapper for ONE approved HTTP read. Pure library: it reads no configuration and no
// environment. The entry that installs it passes the real fetch and hands the returned `fetch`
// to an adapter factory as `fetchImpl`; the adapter itself is not modified.
//
// For every call the wrapper:
//   1. sends nothing unless the request IS the approved one - the registered origin (and the
//      registered host, when a `Host` header is present), GET without a body, the approved
//      pathname after URL normalization, query parameter names inside the approved set;
//   2. builds the outbound request itself from the checked parts (registered origin + approved
//      pathname + the checked query, `redirect: 'manual'`, its own abort signal), so no caller
//      option - `redirect`, `dispatcher`, a raw URL spelling - reaches the real fetch;
//   3. refuses every 3xx: a redirect is never followed, not even a same-origin one;
//   4. reads the body itself and counts DECODED bytes. `content-length` is the size on the
//      wire (the compressed size for a compressed response), so it is only an early refusal;
//   5. hands the adapter a NEW Response - the buffered bytes for a 2xx, the status alone for
//      anything else. No upstream header, status text or error body leaves this module;
//   6. runs each call under its own deadline, headers AND body, merged with the entry's signal
//      and the adapter's own. The timer and the listeners are gone when the call settles.
//
// A call fails with one of six fixed messages, never with what fetch, the body stream or URL
// parsing threw: no address, header, credential, response text or `cause`. `facts` is the closed
// channel the entry reads instead.
//
// Runtime facts this relies on, seen against a loopback server on Node 20, 22 and 26. Under
// `redirect: 'manual'` Node's fetch resolves with the 3xx itself (visible status, readable body)
// and sends no second request - the `opaqueredirect` form the fetch standard specifies (status
// 0) is refused as well. `response.body` yields decoded bytes. Aborting the signal rejects a
// pending fetch and a pending body read. Cancelling an unread body closes the connection.
// Node's fetch takes `Host` from the URL and drops one given as a header, so the `Host` check
// matters for a fetch that would honour it. A body sent as one-byte chunks can arrive as one-byte
// reads: on Node 26 even when the chunks arrive together, on 20 and 22 when they arrive apart.
// On a 421 Node's fetch repeats the GET by itself and offers no way to stop it. On 22 and 26 that
// is a second identical request which `facts.outbound` cannot see; on 20 the repeat never
// completes and the call ends at its deadline.
// ---------------------------------------------------------------------------

// The ceiling. A caller may pass a smaller limit, never a larger one.
const STRICT_READ_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
// setTimeout turns a longer delay into 1 ms.
const MAX_DEADLINE_MS = 2 ** 31 - 1
// A held chunk costs hundreds of bytes however small it is. Once this many are held they are
// joined into one block, so memory follows the byte limit and not the number of chunks.
const MAX_HELD_CHUNKS = 1024

// The closed values of `facts.refusal`.
const STRICT_READ_REFUSALS = Object.freeze([
  'redirect_refused',
  'origin_refused',
  'request_not_allowed',
  'response_too_large',
])

const MESSAGES = Object.freeze({
  redirect_refused: 'strict read transport refused a redirect response',
  origin_refused: 'strict read transport refused a request outside the registered origin',
  request_not_allowed: 'strict read transport refused a request that is not the approved read',
  response_too_large: 'strict read transport refused a response over the size limit',
  aborted: 'strict read transport aborted the request',
  failed: 'strict read transport request failed',
})

class StrictReadTransportError extends Error {
  constructor(kind) {
    super(MESSAGES[kind])
    // The HTTP adapter reports an `AbortError` as its timeout and anything else as a failed fetch.
    this.name = kind === 'aborted' ? 'AbortError' : 'StrictReadTransportError'
    this.code = `STRICT_READ_${kind.toUpperCase()}`
  }
}

function invalid(option) {
  return new TypeError(`strict read transport: invalid ${option}`)
}

// `new URL` quotes its input in the error it throws, so that error never leaves this function.
function parseUrl(input, base) {
  try {
    return new URL(input, base)
  } catch {
    return null
  }
}

function createStrictReadFetch({ fetchImpl, origin, allowed, maxResponseBytes, deadlineMs, signal } = {}) {
  if (typeof fetchImpl !== 'function') throw invalid('fetchImpl')
  const registered = typeof origin === 'string' ? parseUrl(origin) : null
  if (!registered || registered.origin !== origin || !/^https?:$/.test(registered.protocol)) throw invalid('origin')
  const approved = allowed && allowed.method === 'GET'
    && typeof allowed.pathname === 'string' && allowed.pathname.startsWith('/')
    && Array.isArray(allowed.queryKeys) && allowed.queryKeys.every((key) => typeof key === 'string' && key !== '')
    ? parseUrl(allowed.pathname, origin)
    : null
  // The approved path must still be a path on the registered origin: no `//host`, query or fragment.
  if (!approved || approved.href !== origin + approved.pathname) throw invalid('allowed')
  const queryKeys = new Set(allowed.queryKeys)
  if (
    !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1
    || maxResponseBytes > STRICT_READ_MAX_RESPONSE_BYTES
  ) throw invalid('maxResponseBytes')
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_DEADLINE_MS) throw invalid('deadlineMs')
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw invalid('signal')

  let outbound = 0
  let refusal = null
  const facts = Object.freeze({
    get outbound() { return outbound },
    get refusal() { return refusal },
  })
  const refuse = (reason) => {
    if (refusal === null) refusal = reason
    return new StrictReadTransportError(reason)
  }

  // Everything here is decided before anything is sent: a refusal means zero outbound.
  function approve(input, init) {
    const url = parseUrl(input)
    if (!url || url.origin !== origin) throw refuse('origin_refused')
    let method
    let headers
    let body
    let callSignal
    try {
      ;({ method = 'GET', headers, body, signal: callSignal } = init ?? {})
      headers = new Headers(headers)
    } catch {
      throw refuse('request_not_allowed')
    }
    const host = headers.get('host')
    if (host !== null && host !== registered.host) throw refuse('origin_refused')
    if (
      method !== 'GET'
      || (body !== undefined && body !== null)
      || url.username !== '' || url.password !== ''
      || url.pathname !== approved.pathname
      || [...url.searchParams.keys()].some((key) => !queryKeys.has(key))
      || (callSignal != null && !(callSignal instanceof AbortSignal))
    ) throw refuse('request_not_allowed')
    // The query goes out as the checked names and values serialize, not as the caller spelled it.
    const query = url.searchParams.toString()
    return { href: origin + approved.pathname + (query ? `?${query}` : ''), headers, callSignal }
  }

  async function strictFetch(input, init) {
    const request = approve(input, init)
    const sources = [signal, request.callSignal].filter(Boolean)
    if (sources.some((source) => source.aborted)) throw new StrictReadTransportError('aborted')

    const controller = new AbortController()
    let response = null
    let reader = null
    // Stop the upstream body; one already read to its end has nothing left to stop. This runs
    // from a timer and from `finally`, so it never throws: a failed cancel has no one to tell.
    const release = () => {
      try {
        const target = reader || (response && response.body)
        if (target) target.cancel().catch(() => {})
      } catch {
        // Nothing that can be cancelled.
      }
    }
    const abort = () => {
      controller.abort()
      release()
    }
    const timer = setTimeout(abort, deadlineMs)
    for (const source of sources) source.addEventListener('abort', abort, { once: true })
    try {
      outbound += 1
      response = await fetchImpl(request.href, {
        method: 'GET',
        headers: request.headers,
        redirect: 'manual',
        signal: controller.signal,
      })
      if (controller.signal.aborted) throw new StrictReadTransportError('aborted')
      const { status } = response
      if (!Number.isInteger(status)) throw new StrictReadTransportError('failed')
      if (response.redirected || response.type === 'opaqueredirect' || (status >= 300 && status <= 399)) {
        throw refuse('redirect_refused')
      }
      // Not a 2xx: the adapter gets the status and nothing else; `finally` releases the unread body.
      if (status < 200 || status > 299) return new Response(null, { status })
      if (Number(response.headers.get('content-length')) > maxResponseBytes) throw refuse('response_too_large')
      const blocks = []
      const chunks = []
      let received = 0
      if (response.body !== null) {
        reader = response.body.getReader()
        // More reads than the limit has bytes can only be empty chunks. As in yida-token-exchange,
        // those must not keep this loop running without ever reaching the byte limit.
        for (let reads = 0; ; reads += 1) {
          if (reads > maxResponseBytes) throw refuse('response_too_large')
          const { done, value } = await reader.read()
          if (controller.signal.aborted) throw new StrictReadTransportError('aborted')
          if (done) break
          if (!(value instanceof Uint8Array)) throw new StrictReadTransportError('failed')
          received += value.byteLength
          if (received > maxResponseBytes) throw refuse('response_too_large')
          if (chunks.push(value) === MAX_HELD_CHUNKS) blocks.push(Buffer.concat(chunks.splice(0)))
        }
      }
      return new Response(received === 0 ? null : Buffer.concat(blocks.concat(chunks), received), { status })
    } catch (error) {
      if (error instanceof StrictReadTransportError) throw error
      // What fetch or the stream threw may quote the address or the peer: replaced, never wrapped.
      throw new StrictReadTransportError(controller.signal.aborted ? 'aborted' : 'failed')
    } finally {
      clearTimeout(timer)
      for (const source of sources) source.removeEventListener('abort', abort)
      release()
    }
  }

  return { fetch: strictFetch, facts }
}

module.exports = {
  STRICT_READ_MAX_RESPONSE_BYTES,
  STRICT_READ_REFUSALS,
  StrictReadTransportError,
  createStrictReadFetch,
}
