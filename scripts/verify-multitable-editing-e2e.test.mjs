import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('./verify-multitable-editing-e2e.sh', import.meta.url))

// The script finds its repository from its own path, so a copy keeps every file in a temporary folder.
async function reuseRunningBackend(t, registration) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'editing-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'scripts'))
  const script = path.join(root, 'scripts', path.basename(source))
  fs.copyFileSync(source, script)
  const requests = []
  const serve = async handler => {
    const server = createServer(handler)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    return `http://127.0.0.1:${server.address().port}`
  }
  const api = await serve((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    const [status, body] = request.url === '/health' ? [200, {}]
      : request.url === '/api/auth/register' ? registration : [500, {}]
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  const web = await serve((_request, response) => response.end('ok'))
  const child = spawn('bash', [script], {
    env: { PATH: process.env.PATH, HOME: root, API_BASE_URL: api, FE_BASE_URL: web,
      DATABASE_URL: 'postgresql://ms@127.0.0.1:1/multitable_editing_test' },
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const status = await new Promise(resolve => child.on('close', resolve))
  return { status, output, requests }
}

test('a running backend with self-registration off is refused first, with what to do', async t => {
  const run = await reuseRunningBackend(t, [403, { success: false, code: 'SELF_REGISTRATION_DISABLED' }])
  assert.equal(run.status, 2, run.output)
  assert.match(run.output, /AUTH_SELF_REGISTRATION_ENABLED=true/)
  assert.doesNotMatch(run.output, /Backend ready/)
  assert.deepEqual(run.requests, ['GET /health', 'POST /api/auth/register'])
})

test('a running backend with self-registration on is used', async t => {
  const run = await reuseRunningBackend(t, [400, { success: false, error: 'Email, password, and name are required' }])
  // The stand-in backend gives no token, so the run ends at the next step.
  assert.match(run.output, /Backend ready[\s\S]*Development sign-in failed/)
  assert.doesNotMatch(run.output, /AUTH_SELF_REGISTRATION_ENABLED/)
})
