// Fake on-prem front door for the network self-check tests (issue #6868).
//
// Stands in for "gateway + server" so the self-check scripts (bash + PowerShell) can be exercised
// end to end without a real deployment, a database or a customer network. Spawned as a child
// process by multitable-onprem-network-selfcheck.test.mjs; the chosen port is printed on stdout
// as one JSON line, then the process serves until its stdin closes or it is killed.
//
// Modes:
//   healthy    a healthy server: /api/health JSON, DELETE /api/method-probe JSON, unknown /api
//              reserved paths answer 401 (no bearer) or 404 NOT_FOUND (with bearer), X-Request-ID
//              echoed back.
//   gateway    the customer's security gateway as reported on #6868: destroys the socket for a
//              native DELETE, for any POST body containing script-like text, and for any body
//              containing SQL-like text; rewrites every 4xx into NUL-padded text/html.
//   noserver   the same gateway, but nothing gets through at all: every connection is destroyed.
//   htmlpad    the gateway rewrites the 2xx health page too (text/html, NUL-padded).
//   noheader   a healthy server that never sends X-Request-ID (older build).
//   wafjson    a WAF in front of a healthy server that answers a native DELETE and script / SQL
//              bodies with its OWN JSON block page (403) carrying its own X-Request-ID.
//   wafjsonnoid  the same WAF, but its JSON block page carries no X-Request-ID at all.
//   wafhtml    the same WAF, answering with a plain HTML block page (403, no NUL padding).
//   redirect   the front door redirects everything (301 to an https address), the way an http
//              listener in front of an https-only site does.
//
// Check-5 rewrites (#7087 review): a healthy server, except that the authenticated GET on the
// reserved path (check 5's JSON 404) is altered on the way back. Checks 1-4 are untouched.
//   envelope200     the NOT_FOUND body arrives with HTTP 200 instead of 404.
//   envelopeid      the 404 arrives with a replaced X-Request-ID (another hop answered).
//   envelopepad     the 404 body gets 20 trailing spaces (content-length adjusted).
//   envelopepretty  the 404 body is re-serialized with line breaks and indentation.
//   envelopespace   the 404 body gets one space after a colon, outside any string.
//
// SELFCHECK_FIXTURE_HOST picks the listen address (default 127.0.0.1; '::1' for the IPv6
// loopback test). If it cannot listen there it prints {"error":"listen_failed"} and exits 0.
//
// X-Request-ID follows the server's rule (packages/core-backend/src/middleware/request-id.ts):
// a well-formed incoming id is echoed exactly, anything else gets a fresh UUID.
//
// Nothing here touches a network, a file or a database: in-memory responses only.

const http = require('node:http')
const crypto = require('node:crypto')

const mode = process.env.SELFCHECK_FIXTURE_MODE || 'healthy'
const TOKEN = 'fixture-token-not-a-real-credential'

const RESERVED_PREFIX = '/api/__multitable_network_selfcheck__'
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

function requestIdFor(req) {
  const incoming = req.headers['x-request-id']
  return typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming) ? incoming : crypto.randomUUID()
}

function sendJson(req, res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  }
  if (mode !== 'noheader') headers['x-request-id'] = requestIdFor(req)
  Object.assign(headers, extraHeaders)
  res.writeHead(status, headers)
  res.end(payload)
}

function sendUnauthorized(req, res) {
  sendJson(req, res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } })
}

const NOT_FOUND_BODY = { ok: false, error: { code: 'NOT_FOUND', message: 'API route not found' } }

function sendNotFound(req, res) {
  sendJson(req, res, 404, NOT_FOUND_BODY)
}

// The check-5 rewrite modes: everything a strict check 5 must refuse, one rewrite at a time.
function sendRewrittenNotFound(req, res) {
  let status = 404
  let payload = JSON.stringify(NOT_FOUND_BODY)
  let requestId = requestIdFor(req)
  if (mode === 'envelope200') status = 200
  if (mode === 'envelopeid') requestId = `gw-${crypto.randomUUID()}`
  if (mode === 'envelopepad') payload += ' '.repeat(20)
  if (mode === 'envelopepretty') payload = JSON.stringify(NOT_FOUND_BODY, null, 2)
  if (mode === 'envelopespace') payload = payload.replace('"ok":false', '"ok": false')
  // Compact and NOT_FOUND-bearing, but not the server's envelope: a top-level-only code, and a body
  // that is not valid JSON (one closing brace missing) though it starts with { and ends with }.
  if (mode === 'envelopetoplevel') payload = '{"code":"NOT_FOUND"}'
  if (mode === 'envelopeinvalid') payload = '{"ok":false,"error":{"code":"NOT_FOUND","message":"API route not found"}'
  // Broken UTF-8 inside the message (a lone lead byte, then an invalid continuation): a decoder would
  // turn these into U+FFFD and the envelope would still "look" right.
  if (mode === 'envelopeutf8') {
    payload = Buffer.concat([
      Buffer.from('{"ok":false,"error":{"code":"NOT_FOUND","message":"API route not found'),
      Buffer.from([0xc3, 0x28, 0xff]),
      Buffer.from('"}}'),
    ])
  }
  // Valid, ASCII, the right shape and code, but not the server's bytes (different message).
  if (mode === 'envelopemessage') payload = '{"ok":false,"error":{"code":"NOT_FOUND","message":"Not here"}}'
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-request-id': requestId,
  })
  res.end(payload)
}

// What the customer's gateway does to an error it does not like: an HTML page followed by NUL
// bytes. Deliberately much longer than a JSON envelope.
function sendGatewayHtml(req, res, status) {
  const html = '<html><head><title>Blocked</title></head><body><h1>Request blocked</h1>' +
    '<p>The request was rejected by a network security device.</p></body></html>'
  const padded = Buffer.concat([Buffer.from(html, 'utf8'), Buffer.alloc(2048, 0)])
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': padded.length,
  })
  res.end(padded)
}

// A WAF that blocks with a JSON page of its own. It never saw the server, so it cannot echo the
// request id: it either mints its own or sends none.
function sendWafJsonBlock(res) {
  const payload = JSON.stringify({ code: 'BLOCKED', message: 'Request blocked by security policy' })
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  }
  if (mode === 'wafjson') headers['x-request-id'] = `waf-${crypto.randomUUID()}`
  res.writeHead(403, headers)
  res.end(payload)
}

function enforceContentRules(req, bodyText) {
  if (req.method === 'DELETE') return 'delete'
  if (/<script/i.test(bodyText)) return 'script'
  if (/('|%27)\s*OR\s+1\s*=\s*1/i.test(bodyText)) return 'sql'
  if (/DROP\s+TABLE/i.test(bodyText)) return 'sql'
  return null
}

function destroy(socket) {
  if (socket) socket.destroy()
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture.invalid')
  const path = url.pathname
  const chunks = []
  req.on('data', (chunk) => chunk.length && chunks.push(chunk))
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const isReserved = path.startsWith(`${RESERVED_PREFIX}/`)
    const isPublicHealth = path === '/api/health'

    if (mode === 'noserver') {
      destroy(req.socket)
      return
    }

    if (mode === 'redirect') {
      const html = '<html><body>Moved</body></html>'
      res.writeHead(301, {
        location: `https://fixture.invalid${path}`,
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
      })
      res.end(html)
      return
    }

    if ((mode === 'wafjson' || mode === 'wafjsonnoid') && enforceContentRules(req, bodyText)) {
      sendWafJsonBlock(res)
      return
    }

    if (mode === 'wafhtml' && enforceContentRules(req, bodyText)) {
      const html = '<html><head><title>Blocked</title></head><body>Request blocked by security policy</body></html>'
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) })
      res.end(html)
      return
    }

    if (mode === 'gateway' || mode === 'htmlpad') {
      const rule = enforceContentRules(req, bodyText)
      if (rule) {
        // A reset, not a status line: exactly which rule fired is not observable from outside
        // either, so the self-check must report the transport, never a guess at the cause.
        destroy(req.socket)
        return
      }
    }

    if (isPublicHealth) {
      if (mode === 'htmlpad') {
        sendGatewayHtml(req, res, 200)
        return
      }
      sendJson(req, res, 200, { status: 'ok', ok: true, success: true, timestamp: new Date().toISOString() })
      return
    }

    const authorized = req.headers.authorization === `Bearer ${TOKEN}`

    if (req.method === 'DELETE' && path === '/api/method-probe') {
      if (!authorized) {
        sendUnauthorized(req, res)
        return
      }
      sendJson(req, res, 200, { ok: true, method: 'DELETE', overridden: false })
      return
    }

    if (req.method === 'GET' && path === '/api/auth/me') {
      if (!authorized) {
        sendUnauthorized(req, res)
        return
      }
      sendJson(req, res, 200, { ok: true, user: { id: 'fixture-user', email: 'fixture@example.invalid' } })
      return
    }

    if (isReserved) {
      // Reaching here at all means the request was not reset by the gateway.
      if (mode === 'gateway') {
        sendGatewayHtml(req, res, authorized ? 404 : 401)
        return
      }
      if (authorized && req.method === 'GET' && mode.startsWith('envelope')) {
        sendRewrittenNotFound(req, res)
        return
      }
      if (authorized) {
        sendNotFound(req, res)
      } else {
        sendUnauthorized(req, res)
      }
      return
    }

    // An unknown /api path: the server's JSON 404 when authenticated, its 401 gate otherwise.
    if (mode === 'gateway') {
      sendGatewayHtml(req, res, authorized ? 404 : 401)
      return
    }
    if (authorized) {
      sendNotFound(req, res)
    } else {
      sendUnauthorized(req, res)
    }
  })
})

server.on('clientError', (_error, socket) => socket.destroy())

const listenHost = process.env.SELFCHECK_FIXTURE_HOST || '127.0.0.1'

server.on('error', (error) => {
  if (!server.listening) {
    process.stdout.write(`${JSON.stringify({ error: 'listen_failed', code: error.code || 'unknown' })}\n`)
    process.exit(0)
  }
})

server.listen(0, listenHost, () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port, mode })}\n`)
})

function shutdown() {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}

process.stdin.on('end', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
