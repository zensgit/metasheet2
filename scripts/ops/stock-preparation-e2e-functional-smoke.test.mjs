import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

// Read when the harness is loaded. Nothing listens there: its look into the database reports `unknown`.
Object.assign(process.env, { DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none', E2E_JWT_SECRET: 'x'.repeat(32) })
const { registerExternalSystem, s6aConnectionReadable } = await import('./stock-preparation-e2e-functional-smoke.mjs')

const fetchBefore = globalThis.fetch
afterEach(() => { globalThis.fetch = fetchBefore })

/** A server that answers a new Connection with `given` and echoes a binding. */
function serve(given) {
  const sent = []
  globalThis.fetch = async (url, { method, body }) => {
    const { pathname } = new URL(url)
    sent.push({ method, path: pathname, body: body && JSON.parse(body) })
    const isConnection = pathname.startsWith('/api/data-sources')
    const data = isConnection ? { hasCredentials: true, ...given } : sent.at(-1).body
    return new Response(JSON.stringify({ ok: true, data }), { status: method === 'POST' ? 201 : 200 })
  }
  return sent
}

test('the binding and the later read use the id the server gave the Connection, whichever that is', async () => {
  for (const [system, id] of [['named-by-server', 'the-server-named-it'], ['named-as-asked', 'named-as-asked-connection']]) {
    const sent = serve({ id })
    const registered = await registerExternalSystem('token', system)
    assert.deepEqual([registered.ok, registered.connectionOk, registered.connectionId], [true, true, id])
    assert.equal(await s6aConnectionReadable('token', system), true)
    assert.deepEqual(sent.map(({ method, path, body }) => [method, path, body?.id, body?.connectionId]), [
      ['POST', '/api/data-sources', `${system}-connection`, undefined],
      ['POST', '/api/integration/external-systems', system, id],
      ['GET', `/api/data-sources/${id}`, undefined, undefined],
    ])
  }
})

test('nothing is bound when the answer names no Connection', async () => {
  for (const given of [{}, { id: '' }, { id: 7 }]) {
    const sent = serve(given)
    const registered = await registerExternalSystem('token', 'unnamed')
    assert.deepEqual([registered.ok, registered.connectionOk, registered.connectionCode], [false, false, 'CONNECTION_ID_MISSING'], JSON.stringify(given))
    assert.equal(sent.length, 1)
  }
})
