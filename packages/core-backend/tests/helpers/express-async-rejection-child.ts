/** argv: <installed|bare> [odd]. `odd` rejects with a value that cannot be turned into text. Requests a route whose async handler rejects, then a healthy one. */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import express from 'express'

async function main(): Promise<void> {
  const app = express()
  app.get('/boom', async () => {
    if (process.argv[3] === 'odd') throw Object.create(null)
    throw Object.assign(new Error('connect to secret-host as secret-user'), { code: 'ECONNREFUSED' })
  })
  app.get('/ok', (_req, res) => { res.json({ ok: true }) })
  if (process.argv[2] === 'installed') {
    const { correlationErrorHandler } = await import('../../src/middleware/correlation')
    app.use(correlationErrorHandler({ error: () => {} }))
  } else {
    app.use(((_err, _req, res, _next) => { res.status(500).end() }) as express.ErrorRequestHandler)
  }
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const { port } = server.address() as AddressInfo
  const get = (path: string) => new Promise<number>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => { res.resume(); resolve(res.statusCode ?? 0) }).once('error', reject)
  })
  console.log(`BOOM=${await get('/boom')} OK=${await get('/ok')}`)
  process.exit(0)
}

void main()
