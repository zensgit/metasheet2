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
//
// Nothing here touches a network, a file or a database: in-memory responses only.

const http = require('node:http')
const crypto = require('node:crypto')

const mode = process.env.SELFCHECK_FIXTURE_MODE || 'healthy'
const TOKEN = 'fixture-token-not-a-real-credential'

const RESERVED_PREFIX = '/api/__multitable_network_selfcheck__'

function requestIdFor(req) {
  return typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : crypto.randomUUID()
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

function sendNotFound(req, res) {
  sendJson(req, res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'API route not found' } })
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

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port, mode })}\n`)
})

function shutdown() {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}

process.stdin.on('end', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
