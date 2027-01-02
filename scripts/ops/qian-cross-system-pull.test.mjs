import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { registerSource } from './qian-cross-system-pull.mjs'

const fetchBefore = globalThis.fetch
afterEach(() => { globalThis.fetch = fetchBefore })

const source = {
  database: 'synthetic', schema: 'synthetic', username: 'synthetic', password: 'synthetic',
  externalSystemId: 'asked-system', dataSourceId: 'asked-source',
}

/** Registers against a server that answers the data source with `given`, and the external system with what it was sent. */
async function register(given) {
  const sent = []
  const steps = []
  globalThis.fetch = async (url, { body }) => {
    sent.push({ path: new URL(url).pathname, body: JSON.parse(body) })
    const data = sent.at(-1).path === '/api/data-sources' ? { options: { readOnly: true }, ...given } : sent.at(-1).body
    return new Response(JSON.stringify({ ok: true, data }), { status: 201 })
  }
  const failed = await registerSource('http://127.0.0.1:1', { source, db: { port: 1 } }, 'token', name => { steps.push(name); return name })
    .then(() => undefined, error => error.code)
  return { failed, sent, steps }
}

test('the external system is bound to the data source by the id the server gave it, whichever that is', async () => {
  for (const id of ['the-server-named-it', source.dataSourceId]) {
    const { failed, sent, steps } = await register({ id })
    assert.equal(failed, undefined)
    assert.deepEqual(sent.map(({ path, body }) => [path, body.id, body.connectionId]), [
      ['/api/data-sources', source.dataSourceId, undefined],
      ['/api/integration/external-systems', source.externalSystemId, id],
    ])
    assert.deepEqual(steps, ['SYNTHETIC_DATA_SOURCE_SETUP_FAILED', 'SYNTHETIC_EXTERNAL_SYSTEM_SETUP_FAILED'])
  }
})

test('nothing is bound when the answer names no data source', async () => {
  for (const given of [{}, { id: '' }, { id: 7 }]) {
    const { failed, sent } = await register(given)
    assert.equal(failed, 'SYNTHETIC_SQL_ADAPTER_NOT_CREATED', JSON.stringify(given))
    assert.equal(sent.length, 1)
  }
})
