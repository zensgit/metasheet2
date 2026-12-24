/**
 * Preload for the replicas of tests/integration/multi-org-latch-fallback.db.test.ts (never loaded by the product).
 * With STATEMENT_RECORDER_OUT and STATEMENT_RECORDER_BACKEND set it records, one JSON line each into that file:
 *  - every statement the process sends through the pg driver (`pg.Client.prototype.query`, which the pool, Kysely and
 *    LISTEN all go through), whitespace collapsed;
 *  - every outbound TCP or socket connection it opens (host and port, or path).
 * With STATEMENT_RECORDER_TIME_FACTOR = n (> 1) every timer of one second or more fires n times sooner, so a consumer that
 * wakes every minute shows up within a run of a few seconds.
 */
'use strict'
const fs = require('node:fs')
const net = require('node:net')
const util = require('node:util')

const out = process.env.STATEMENT_RECORDER_OUT
const backend = process.env.STATEMENT_RECORDER_BACKEND
if (out && backend) {
  const record = (entry) => fs.appendFileSync(out, JSON.stringify({ pid: process.pid, ...entry }) + '\n')
  const pg = require(require.resolve('pg', { paths: [backend] }))
  const originalQuery = pg.Client.prototype.query
  pg.Client.prototype.query = function recordedQuery(config) {
    const text = typeof config === 'string' ? config : config && typeof config.text === 'string' ? config.text : String(config)
    record({ kind: 'sql', text: text.replace(/\s+/g, ' ').trim() })
    return originalQuery.apply(this, arguments)
  }
  const originalConnect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function recordedConnect(...args) {
    let options = args[0]
    if (Array.isArray(options)) options = options[0]
    if (options && typeof options === 'object') record({ kind: 'connect', host: options.host ?? null, port: options.port ?? null, path: options.path ?? null })
    else record({ kind: 'connect', host: typeof args[1] === 'string' ? args[1] : null, port: typeof options === 'number' ? options : null, path: typeof options === 'string' ? options : null })
    return originalConnect.apply(this, args)
  }
  const factor = Number(process.env.STATEMENT_RECORDER_TIME_FACTOR || 1)
  if (factor > 1) {
    const sooner = (ms) => (typeof ms === 'number' && ms >= 1000 ? Math.max(1, Math.floor(ms / factor)) : ms)
    const originalTimeout = global.setTimeout
    const originalInterval = global.setInterval
    const timeout = function setTimeout(fn, ms, ...rest) { return originalTimeout(fn, sooner(ms), ...rest) }
    const interval = function setInterval(fn, ms, ...rest) { return originalInterval(fn, sooner(ms), ...rest) }
    if (originalTimeout[util.promisify.custom]) timeout[util.promisify.custom] = originalTimeout[util.promisify.custom]
    global.setTimeout = timeout
    global.setInterval = interval
  }
}
