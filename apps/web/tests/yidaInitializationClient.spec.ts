import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import ts from 'typescript'
import * as principal from '../src/composables/authPrincipal'
import * as explicitSession from '../src/utils/explicitSessionOrg'
import * as ownerActivity from '../src/services/integration/yidaOwnerActivity'
import { createYidaInitializationClient, type YidaInitializationInput, type YidaInitializationMaterial } from '../src/services/integration/yidaInitialization'
import { createYidaProtocolExample } from '../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import type { YidaOwnerDraftInput } from '../src/services/integration/yidaOwner'

// Mocked HTTP/jsdom evidence only: no real JWT validation, deployment anchor,
// PG durability, native Chromium or external credentials/requests are claimed.
const ids = { command: '11111111-1111-4111-8111-111111111111', other: '22222222-2222-4222-8222-222222222222',
  target: '33333333-3333-4333-8333-333333333333', operation: '44444444-4444-4444-8444-444444444444', row: '55555555-5555-4555-8555-555555555555' }
const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTWU4tT1dORVIiLCJ0ZW5hbnRJZCI6IlNZTi1PUkcifQ.c3ludGhldGlj'
function draftInput(): YidaOwnerDraftInput {
  const example = createYidaProtocolExample('primary')
  return { config: example.config, rowsText: example.text, allocation: { mode: 'original' } }
}
function metadata() { return { targetRef: ids.target, operationId: ids.operation, status: 'unverified', identityKind: 'local-unverified',
  canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false, rowCount: 1, rows: [{ rowKey: ids.row, index: 0 }], reused: false } }
// Like the server: connectionTestEnabled is present (true) only while the switch is on, else absent.
function ready(sendEnabled = false, connectionTestEnabled = false) { return { commandId: ids.command, status: 'ready', draft: null, canSend: false, tokenIssued: false, externalWriteAttempted: false, sendEnabled,
  ...(connectionTestEnabled ? { connectionTestEnabled: true } : {}) } }
function initialized(sendEnabled = false, connectionTestEnabled = false) { return { ...ready(sendEnabled, connectionTestEnabled), status: 'initialized', draft: metadata() } }
// What the operator pastes (surrounding blanks and a trailing line break the password box hides) and what is
// sent: the same text with its edges trimmed, inner bytes unchanged. The server refuses the padded form.
const pasted: YidaInitializationMaterial = { appKey: ' SYN-KEY原字节\r\n', appSecret: '\tSYN-SECRET原字节\n', systemToken: '\u00a0SYN-TOKEN原字节\r\n', userId: 'SYN-EXECUTION' }
const material: YidaInitializationMaterial = { appKey: 'SYN-KEY原字节', appSecret: 'SYN-SECRET原字节', systemToken: 'SYN-TOKEN原字节', userId: 'SYN-EXECUTION' }
// Invisible test characters are built from code units at run time, so the source holds neither a raw
// invisible character nor an escape that an editor could rewrite into one.
const codeUnit = (code: number) => String.fromCharCode(code)
function payload(): YidaInitializationInput { return { commandId: ids.command, material: { ...material }, draft: draftInput(),
  attestation: { kind: 'owner-reviewed-target', reviewRef: 'SYN-REVIEW', organizationId: 'SYN-ORG', executionIdentity: material.userId } } }
function json(data: unknown, status = 200) { return new Response(JSON.stringify({ ok: true, data }), { status, headers: { 'Content-Type': 'application/json' } }) }
function error(code: string, status = 503) { return new Response(JSON.stringify({ ok: false, error: { code } }), { status, headers: { 'Content-Type': 'application/json' } }) }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail }); return { promise, resolve, reject } }
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); await nextTick() }
const fetchSpy = vi.fn()
beforeEach(() => { localStorage.setItem('auth_token', token); fetchSpy.mockReset(); vi.stubGlobal('fetch', fetchSpy) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('Yida initialization actual service boundaries', () => {
  const clients: ReturnType<typeof createYidaInitializationClient>[] = []
  afterEach(() => { for (const client of clients.splice(0)) client.dispose() })
  const client = () => { const value = createYidaInitializationClient(); clients.push(value); return value }
  it('reads the current generation on status but rejects it as a first-registration receipt', async () => {
    fetchSpy.mockResolvedValueOnce(json(initialized()))
    await expect(client().observe()).resolves.toMatchObject({ credentialGeneration: 1 })
    const current = { credentialGeneration: 2, credentialChangedAt: '2026-12-27T01:02:03.004Z' }
    const changed = { ...initialized(), ...current }
    fetchSpy.mockResolvedValueOnce(json(changed))
    await expect(client().observe()).resolves.toMatchObject(current)
    const value = client()
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    fetchSpy.mockResolvedValueOnce(json(changed, 201))
    await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('sends a reviewed target without an organization and retains the other required evidence', async () => {
    const value = client(), sample = payload()
    const { organizationId: _organizationId, ...attestation } = sample.attestation
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201))
    expect((await value.initialize({ ...sample, attestation })).credentialGeneration).toBe(1)
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).attestation).toEqual(attestation)
  })
  // R-107 revision: omission is the absent key only. A present '' or blank is refused here too (the panel drops the key).
  it.each([' SYN-ORG', 'SYN-ORG ', 'x'.repeat(129), null, '', '  ', undefined])('rejects an invalid supplied organization ID before POST (%#)', async organizationId => {
    const value = client(), sample = payload()
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    const input = { ...sample, attestation: { ...sample.attestation, organizationId } }
    await expect(value.initialize(input as YidaInitializationInput)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
  it('requires explicit ready GET, consumes it once, and blocks concurrent/repeated POST', async () => {
    const value = client(); await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    const pending = deferred<Response>(); fetchSpy.mockReturnValueOnce(pending.promise); const post = value.initialize(payload())
    await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    await expect(value.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    pending.resolve(json(initialized(), 201)); await post
    await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' }); expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
  it.each([
    { ...ready(), canSend: true }, { ...ready(), tokenIssued: true }, { ...ready(), externalWriteAttempted: true },
    { ...ready(), material }, { ...ready(), draft: metadata() }, { ...initialized(), draft: null }, { ...ready(), sendEnabled: 'true' },
    { ...ready(), credentialGeneration: 1 }, { ...initialized(), credentialGeneration: '2' },
    { ...initialized(), credentialGeneration: 0 }, { ...initialized(), credentialGeneration: 2147483648 },
    { ...initialized(), credentialGeneration: 1, credentialChangedAt: '2026-12-27T01:02:03.004Z' },
    { ...initialized(), credentialGeneration: 2, credentialChangedAt: 'bad' },
    { ...initialized(), draft: { ...metadata(), rows: [{ rowKey: ids.row, index: 1 }] } },
    { ...initialized(), draft: { ...metadata(), rowCount: 2, rows: [{ rowKey: ids.row, index: 0 }, { rowKey: ids.row, index: 1 }] } },
    { ...initialized(), draft: { ...metadata(), canApply: true } },
  ])('rejects non-closed or inconsistent local state before rendering (%#)', async data => {
    fetchSpy.mockResolvedValueOnce(json(data)); await expect(client().observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it.each([
    { ok: false, error: { code: 'YIDA_INITIALIZATION_UNAVAILABLE', message: 'SYN-PRIVATE' } },
    { ok: false, error: { code: 'SYN-PRIVATE' } },
    { ok: false, error: { code: 'YIDA_INITIALIZATION_INPUT' } },
  ])('does not read or accept foreign error detail/status (%#)', async envelope => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(envelope), { status: 503, headers: { 'Content-Type': 'application/json' } }))
    await expect(client().observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('decodes ENCRYPTION_NOT_READY only with its own status 503', async () => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    fetchSpy.mockResolvedValueOnce(error('YIDA_INITIALIZATION_ENCRYPTION_NOT_READY', 503))
    await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_ENCRYPTION_NOT_READY' })
    const other = client(); fetchSpy.mockResolvedValueOnce(json(ready())); await other.observe()
    fetchSpy.mockResolvedValueOnce(error('YIDA_INITIALIZATION_ENCRYPTION_NOT_READY', 409))
    await expect(other.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('uses original reader and rejects a response at EOF after cancellation, even if transport ignores signal', async () => {
    const end = deferred<ReadableStreamReadResult<Uint8Array>>(), release = vi.fn(), caller = new AbortController()
    let reads = 0
    fetchSpy.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers({ 'Content-Type': 'application/json' }),
      body: { getReader: () => ({ read: () => ++reads === 1 ? Promise.resolve({ done: false, value: new TextEncoder().encode(JSON.stringify({ ok: true, data: ready() })) }) : end.promise, releaseLock: release }) },
      json() { throw new Error('SECOND_BODY_READER') }, text() { throw new Error('SECOND_BODY_READER') } })
    const value = client(), request = value.observe(caller.signal); await flush(); caller.abort(); end.resolve({ done: true, value: undefined })
    await expect(request).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CANCELLED' }); expect(release).toHaveBeenCalledTimes(1); expect(reads).toBe(2)
  })
  it('rejects a session drift at EOF and disposes notifications without retry', async () => {
    const end = deferred<ReadableStreamReadResult<Uint8Array>>(); let reads = 0
    fetchSpy.mockResolvedValueOnce({ status: 200, ok: true, headers: new Headers({ 'Content-Type': 'application/json' }), body: { getReader: () => ({
      read: () => ++reads === 1 ? Promise.resolve({ done: false, value: new TextEncoder().encode(JSON.stringify({ ok: true, data: ready() })) }) : end.promise, releaseLock() {} }) } })
    const invalidated = vi.fn(), value = createYidaInitializationClient({ onInvalidated: invalidated }); clients.push(value)
    const request = value.observe(); await flush(); localStorage.setItem('auth_token', `${token}B`); end.resolve({ done: true, value: undefined })
    await expect(request).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_SESSION_CHANGED' }); expect(invalidated).toHaveBeenCalledTimes(1)
    principal.notifyAuthPrincipalChange(); expect(invalidated).toHaveBeenCalledTimes(1); expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
  it.each([
    { headers: { 'Content-Type': 'text/plain' }, text: '{}' },
    { headers: { 'Content-Type': 'application/json', 'Content-Length': '1048577' }, text: '{}' },
    { headers: { 'Content-Type': 'application/json', 'Content-Length': '-1' }, text: '{}' },
    { headers: { 'Content-Type': 'application/json' }, text: ' '.repeat(1048577) },
  ])('bounds response metadata and actual streamed bytes (%#)', async sample => {
    const headers = new Headers(Object.entries(sample.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    fetchSpy.mockResolvedValueOnce(new Response(sample.text, { headers })); await expect(client().observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('keeps the original 15-second logical cancellation bound without retry', async () => {
    vi.useFakeTimers(); const pending = deferred<Response>(); fetchSpy.mockReturnValueOnce(pending.promise)
    const value = client(), request = value.observe(); await vi.advanceTimersByTimeAsync(15000)
    pending.resolve(json(ready())); await expect(request).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CANCELLED' }); expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})

// These probes compile the actual service source in memory with one exact guard
// removed. They do not rewrite product files or claim native/PG mutation proof.
const serviceSource = readFileSync(resolve(__dirname, '../src/services/integration/yidaInitialization.ts'), 'utf8')
function memoryService(anchor: string, replacement: string) {
  // A multi-line anchor is written with LF; checked out on Windows the same file holds CRLF, so fall back to the
  // LF-normalized source before asserting the anchor is unique.
  const source = serviceSource.split(anchor).length > 1 ? serviceSource : serviceSource.replace(/\r\n/gu, '\n')
  expect(source.split(anchor).length - 1).toBe(1)
  const code = ts.transpileModule(source.replace(anchor, replacement), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports: Record<string, unknown> = {}
  const require = (id: string) => {
    if (id === '../../composables/authPrincipal') return principal
    if (id === '../../utils/explicitSessionOrg') return explicitSession
    if (id === './yidaOwnerActivity') return ownerActivity
    throw new Error('MUTATION_IMPORT_OUT_OF_SCOPE')
  }
  new Function('require', 'exports', code)(require, exports)
  return exports.createYidaInitializationClient as typeof createYidaInitializationClient
}
describe('saved application connections (issue #7066)', () => {
  // Saved connections live at the owner-send root, not under /initialization (R87 rehearsal 404).
  const connections = '/api/integration/yida-owner-send/connections'
  const connectionId = '77777777-7777-4777-8777-777777777777'
  const summary = { connectionId, name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId: 'SYN-ORG',
    appKeyHint: 'SY**01', executorHint: 'SY**ER', version: 1 }
  const clients: ReturnType<typeof createYidaInitializationClient>[] = []
  afterEach(() => { for (const client of clients.splice(0)) client.dispose() })
  const observed = async (options = {}) => {
    const value = createYidaInitializationClient(); clients.push(value)
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), connectionTestEnabled: true, formFieldsReadEnabled: true, savedConnectionsEnabled: true, ...options }))
    await value.observe()
    return value
  }
  it('reads the saved-connection display bit, and its absence means off', async () => {
    expect((await observed()).observe).toBeTruthy()
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), connectionTestEnabled: true, formFieldsReadEnabled: true }))
    const value = createYidaInitializationClient(); clients.push(value)
    expect((await value.observe()).savedConnectionsEnabled).toBe(false)
  })
  describe('changing the connection of a registered form', () => {
    const enabled = { ...initialized(), credentialRotationEnabled: true }
    const change = { commandId: ids.other, targetRef: '66666666-6666-4666-8666-666666666666', connectionId, expectedGeneration: 2,
      executor: material.userId, confirm: true as const }
    const receipt = { commandId: change.commandId, targetRef: change.targetRef, credentialGeneration: 3 }

    it('requires the owner status switch on an initialized form, independently of sending', async () => {
      const value = createYidaInitializationClient(); clients.push(value)
      const refused = () => expect(value.rotateCredentials(change)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
      await refused()
      for (const [data, expected] of [[initialized(true), false], [{ ...initialized(true), credentialRotationEnabled: false }, false],
        [{ ...ready(), credentialRotationEnabled: true }, true]] as const) {
        fetchSpy.mockResolvedValueOnce(json(data))
        expect((await value.observe()).credentialRotationEnabled).toBe(expected)
        await refused()
      }
      for (const credentialRotationEnabled of ['true', 1, null]) {
        fetchSpy.mockResolvedValueOnce(json({ ...initialized(), credentialRotationEnabled }))
        await expect(value.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
      }
      expect(fetchSpy).toHaveBeenCalledTimes(6)
      fetchSpy.mockResolvedValueOnce(json(enabled))
      await expect(value.observe()).resolves.toMatchObject({ credentialRotationEnabled: true, sendEnabled: false })
      const headers = new Headers(fetchSpy.mock.calls.at(-1)![1].headers)
      expect(headers.get('X-MetaSheet-Yida-Targets-Version')).toBe('2')
      expect(headers.get('X-MetaSheet-Yida-Credential-Rotation-Version')).toBe('1')
      const first = await observed()
      fetchSpy.mockResolvedValueOnce(json(enabled, 201))
      await expect(first.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
      expect(new Headers(fetchSpy.mock.calls.at(-1)![1].headers).has('X-MetaSheet-Yida-Credential-Rotation-Version')).toBe(false)
    })
    it('sends only the confirmed body to the fixed owner route and accepts its matching successor', async () => {
      const value = await observed(enabled)
      for (const patch of [{ commandId: 'bad' }, { targetRef: '' }, { connectionId: null }, { material }, { confirm: false },
        { confirm: 'true' }, { expectedGeneration: 0 }, { expectedGeneration: 1.5 }, { expectedGeneration: 2147483647 },
        { executor: '' }, { executor: ' padded' }, { executor: 'x'.repeat(129) }, { executor: 'a' + codeUnit(0x200b) }]) {
        await expect(value.rotateCredentials({ ...change, ...patch } as never)).rejects.toMatchObject({
          code: 'YIDA_INITIALIZATION_INPUT_INVALID', replyLost: false,
        })
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      fetchSpy.mockResolvedValueOnce(json(receipt))
      await expect(value.rotateCredentials(change)).resolves.toEqual(receipt)
      const [url, init] = fetchSpy.mock.calls[1]
      expect(url).toBe('/api/integration/yida-owner-send/credential-rotation')
      expect(init).toMatchObject({ method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error' })
      expect(JSON.parse(init.body)).toEqual(change)
      expect(JSON.stringify([init.headers, localStorage, sessionStorage])).not.toContain(change.executor)
    })
    it('does not treat a mismatched, malformed or unrelated reply as success or a definite refusal', async () => {
      const value = await observed(enabled)
      for (const response of [json({ ...receipt, commandId: ids.command }), json({ ...receipt, targetRef: ids.other }),
        json({ ...receipt, credentialGeneration: 4 }), json({ ...receipt, executor: change.executor }), json(receipt, 201),
        error('YIDA_INITIALIZATION_OPEN_AUTHORIZATIONS', 503), error('YIDA_SETUP_DRAFT_CONFLICT', 409),
        error('SYN-PRIVATE', 409), new Response(null, { status: 502 })]) {
        fetchSpy.mockResolvedValueOnce(response)
        await expect(value.rotateCredentials(change)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID', replyLost: true })
      }
    })
    it('cannot confirm a rotation after a lost reply or local timeout', async () => {
      const value = await observed(enabled)
      fetchSpy.mockRejectedValueOnce(new Error('SYN-PRIVATE'))
      await expect(value.rotateCredentials(change)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_UNAVAILABLE', replyLost: true })
      vi.useFakeTimers()
      const pending = deferred<Response>()
      fetchSpy.mockReturnValueOnce(pending.promise)
      const request = value.rotateCredentials(change)
      await vi.advanceTimersByTimeAsync(15000)
      pending.resolve(json(receipt))
      await expect(request).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_CANCELLED', replyLost: true })
      expect(fetchSpy).toHaveBeenCalledTimes(3)
    })
    it.each([
      ['CANCELLED', 409], ['INACTIVE', 503], ['UNAVAILABLE', 503], ['ENCRYPTION_NOT_READY', 503],
    ] as const)('treats %s as an unknown rotation outcome', async (suffix, status) => {
      const value = await observed(enabled), code = 'YIDA_INITIALIZATION_' + suffix
      fetchSpy.mockResolvedValueOnce(error(code, status))
      await expect(value.rotateCredentials(change)).rejects.toMatchObject({ code, replyLost: true })
    })
    it.each([
      ['INPUT', 400], ['DISABLED', 403], ['DENIED', 403], ['CONFLICT', 409],
      ...['TARGET_UNAVAILABLE', 'GENERATION_CHANGED', 'EXECUTOR_MISMATCH', 'CONNECTION_TEST_REQUIRED',
        'APP_MISMATCH', 'CONNECTION_REVOKED', 'ORGANIZATION_MISMATCH', 'SAME_CREDENTIALS', 'SENDING_IN_PROGRESS',
        'OPEN_AUTHORIZATIONS', 'COMMAND_CONFLICT'].map(suffix => [suffix, 409] as const),
    ] as const)('recognizes a definite %s refusal', async (suffix, status) => {
      const value = await observed(enabled), code = 'YIDA_INITIALIZATION_' + suffix
      fetchSpy.mockResolvedValueOnce(error(code, status))
      await expect(value.rotateCredentials(change)).rejects.toMatchObject({ code, replyLost: false })
    })
    it('ends the captured session on login expiry and cannot replay from it', async () => {
      const onInvalidated = vi.fn(), value = createYidaInitializationClient({ onInvalidated }); clients.push(value)
      fetchSpy.mockResolvedValueOnce(json(enabled)); await value.observe()
      fetchSpy.mockResolvedValueOnce(new Response(null, { status: 401 }))
      await expect(value.rotateCredentials(change)).rejects.toMatchObject({ code: 'UNAUTHORIZED', replyLost: false })
      expect(onInvalidated).toHaveBeenCalledWith('UNAUTHORIZED')
      await expect(value.rotateCredentials(change)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_SESSION_CHANGED' })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
  })
  const fromInitialized = { commandId: ids.command, name: summary.name, confirm: true as const }
  it('preserves the dedicated refusal if the initialized credentials changed before import', async () => {
    const value = await observed(initialized())
    const code = 'YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED'
    fetchSpy.mockResolvedValueOnce(error(code, 409))
    await expect(value.saveConnectionFromInitialized(fromInitialized)).rejects.toMatchObject({ code })
  })
  const anotherForm = { commandId: ids.command, mode: 'saved' as const, connectionId,
    form: { appType: summary.appType, formUuid: 'FORM-SYN-02' } }
  const savedRead = { commandId: ids.command, mode: 'saved', outcome: 'ok', tokenIssued: true,
    tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: [] } }
  it('requires an enabled observed first form, the same command, explicit confirmation and a closed #7250 body', async () => {
    const before = await observed()
    const off = await observed({ ...initialized(), savedConnectionsEnabled: false })
    const value = await observed(initialized())
    const calls = fetchSpy.mock.calls.length
    for (const client of [before, off]) {
      await expect(client.saveConnectionFromInitialized(fromInitialized)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    }
    await expect(value.saveConnectionFromInitialized({ ...fromInitialized, commandId: ids.other }))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    for (const bad of [{ confirm: false }, { name: ' ' }, { name: 'x'.repeat(65) }, { name: 'bad' + codeUnit(0x200b) },
      { material }, { appType: 'different' }, { userId: 'SYN' }]) {
      await expect(value.saveConnectionFromInitialized({ ...fromInitialized, ...bad } as never))
        .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    expect(fetchSpy).toHaveBeenCalledTimes(calls)
    for (const response of [json(summary, 201), json({ ...summary, material }), json({ ...summary, userId: 'SYN' })]) {
      fetchSpy.mockResolvedValueOnce(response)
      await expect(value.saveConnectionFromInitialized(fromInitialized)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(json(summary))
    await expect(value.saveConnectionFromInitialized(fromInitialized)).resolves.toEqual(summary)
    expect(JSON.parse(String(fetchSpy.mock.calls.at(-1)![1].body))).toEqual(fromInitialized)
  })
  it('allows only saved-mode reads on an enabled initialized slot, with matching command and reply mode', async () => {
    for (const off of ['savedConnectionsEnabled', 'connectionTestEnabled', 'formFieldsReadEnabled']) {
      const client = await observed({ ...initialized(), [off]: false })
      await expect(client.testConnection(anotherForm)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    }
    const value = await observed(initialized())
    const calls = fetchSpy.mock.calls.length
    await expect(value.testConnection({ ...anotherForm, commandId: ids.other })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    await expect(value.testConnection({ commandId: ids.command, mode: 'candidate', material: { appKey: 'SYN', appSecret: 'SYN' } }))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    expect(fetchSpy).toHaveBeenCalledTimes(calls)
    fetchSpy.mockResolvedValueOnce(json({ ...savedRead, mode: 'candidate' }))
    await expect(value.testConnection(anotherForm)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(json(savedRead))
    await expect(value.testConnection(anotherForm)).resolves.toEqual(savedRead)
    expect(JSON.parse(String(fetchSpy.mock.calls.at(-1)![1].body))).toEqual(anotherForm)
    fetchSpy.mockResolvedValueOnce(error('YIDA_INITIALIZATION_UNAVAILABLE'))
    await expect(value.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_UNAVAILABLE' })
    await expect(value.saveConnectionFromInitialized(fromInitialized)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
  })
  it('requires an initialized command, every connection gate and a named form for a new candidate', async () => {
    const request = { commandId: ids.command, mode: 'candidate' as const, purpose: 'add-connection' as const,
      material: { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET' }, form: { ...anotherForm.form, systemToken: 'SYN-TOKEN', userId: 'SYN-USER' } }
    for (const state of [ready(), ...['savedConnectionsEnabled', 'connectionTestEnabled', 'formFieldsReadEnabled']
      .map(key => ({ ...initialized(), [key]: false }))]) {
      const client = await observed(state)
      const count = fetchSpy.mock.calls.length
      await expect(client.testConnection(request)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
      expect(fetchSpy).toHaveBeenCalledTimes(count)
    }
    const value = await observed(initialized())
    const count = fetchSpy.mock.calls.length
    const { form: _form, ...withoutForm } = request
    for (const bad of [withoutForm, { ...request, purpose: 'other' }, { ...anotherForm, purpose: request.purpose }]) {
      await expect(value.testConnection(bad as never)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    await expect(value.testConnection({ ...request, commandId: ids.other })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    expect(fetchSpy).toHaveBeenCalledTimes(count)
    const response = { ...savedRead, mode: 'candidate' }
    fetchSpy.mockResolvedValueOnce(json(response))
    await expect(value.testConnection(request)).resolves.toEqual(response)
    expect(JSON.parse(String(fetchSpy.mock.calls.at(-1)![1].body))).toEqual(request)
  })
  it('lists the tenant connections through a closed reply', async () => {
    const value = await observed()
    fetchSpy.mockResolvedValueOnce(json({ connections: [summary] }))
    await expect(value.listConnections()).resolves.toEqual([summary])
    for (const bad of [{ connections: [{ ...summary, material }] }, { connections: [{ ...summary, version: 0 }] },
      { connections: 'none' }, { connections: [summary], extra: true }]) {
      fetchSpy.mockResolvedValueOnce(json(bad))
      await expect(value.listConnections()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
  })
  it('tests one more form of the application with the connection id and no credential', async () => {
    const value = await observed()
    fetchSpy.mockResolvedValueOnce(json({ commandId: ids.command, mode: 'saved', outcome: 'ok', tokenIssued: true,
      tokenRetained: false, externalWriteAttempted: false, canSend: false,
      formRead: { outcome: 'ok', fields: [{ fieldId: 'textField_proj', label: '项目号', componentName: 'TextField', parentId: null }] } }))
    await expect(value.testConnection({ commandId: ids.command, mode: 'saved', connectionId,
      form: { appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-02' } })).resolves.toMatchObject({ mode: 'saved', outcome: 'ok' })
    const sent = JSON.parse(String((fetchSpy.mock.calls[1][1] as RequestInit).body)) as Record<string, unknown>
    expect(sent).toEqual({ commandId: ids.command, mode: 'saved', connectionId, form: { appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-02' } })
    expect((fetchSpy.mock.calls[1][0] as string).endsWith('/initialization/connection-test')).toBe(true)
  })
  it('saves, replaces and revokes through their own closed paths and bodies', async () => {
    const value = await observed()
    fetchSpy.mockResolvedValueOnce(json(summary, 201))
    await expect(value.saveConnection({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId: 'SYN-ORG', material })).resolves.toEqual(summary)
    expect(fetchSpy.mock.calls[1][0]).toBe(connections)
    fetchSpy.mockResolvedValueOnce(json({ ...summary, version: 2 }))
    await expect(value.replaceConnection(connectionId, { expectedVersion: 1, material })).resolves.toMatchObject({ version: 2 })
    expect(fetchSpy.mock.calls[2][0]).toBe(`${connections}/${connectionId}/replace`)
    expect(JSON.parse(String((fetchSpy.mock.calls[2][1] as RequestInit).body))).toEqual({ expectedVersion: 1, material })
    fetchSpy.mockResolvedValueOnce(json({ connectionId, revoked: true }))
    await expect(value.revokeConnection(connectionId, 2)).resolves.toBe(connectionId)
    expect(fetchSpy.mock.calls[3][0]).toBe(`${connections}/${connectionId}/revoke`)
  })
  // R-107 revision: a connection saved without an organization has no organizationId key, in both directions.
  it('lists and saves a connection without an organization; a present null, blank or padded value is refused', async () => {
    const { organizationId: _organizationId, ...withoutOrganization } = summary
    const other = { ...summary, connectionId: '77777777-7777-4777-8777-777777777778', name: '备料第二应用' }
    const value = await observed()
    fetchSpy.mockResolvedValueOnce(json({ connections: [withoutOrganization, other] }))
    const listed = await value.listConnections()
    expect(listed).toEqual([withoutOrganization, other])
    expect('organizationId' in listed[0]).toBe(false)
    for (const organizationId of [null, '', ' SYN-ORG', 'x'.repeat(129)]) {
      fetchSpy.mockResolvedValueOnce(json({ connections: [{ ...summary, organizationId }] }))
      await expect(value.listConnections()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(json(withoutOrganization, 201))
    await expect(value.saveConnection({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', material })).resolves.toEqual(withoutOrganization)
    const sent = JSON.parse(String((fetchSpy.mock.calls.at(-1)![1] as RequestInit).body)) as Record<string, unknown>
    expect(sent).toEqual({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', material })
    const calls = fetchSpy.mock.calls.length
    for (const organizationId of [null, '', '  ', ' SYN-ORG', 'x'.repeat(129), undefined]) {
      await expect(value.saveConnection({ name: '备料测试应用', appType: 'APP_SYNTHETIC01', organizationId, material } as never))
        .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    expect(fetchSpy).toHaveBeenCalledTimes(calls)
  })
  it('reads a setup draft with or without the organization key; the content stays a closed set', async () => {
    const content = { appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-02', organizationId: '', connectionId: '', mappingRows: [],
      rowsText: '', allocationMode: 'original', allocationProjectsText: '', reviewRef: '' }
    const { organizationId: _organizationId, ...withoutOrganization } = content
    const draft = (value: unknown) => ({ commandId: ids.command, draft: { version: 1, updatedAt: '2026-12-05T09:00:00.000Z', connectionDropped: false, content: value } })
    const value = await observed({ setupDraftsEnabled: true })
    for (const sample of [content, withoutOrganization]) {
      fetchSpy.mockResolvedValueOnce(json(draft(sample)))
      await expect(value.readDraft()).resolves.toMatchObject({ content: sample })
    }
    fetchSpy.mockResolvedValueOnce(json(draft(withoutOrganization)))
    expect('organizationId' in (await value.readDraft())!.content).toBe(false)
    for (const bad of [{ ...content, organizationId: null }, { ...content, organizationId: 'x'.repeat(129) }, { ...withoutOrganization, extra: '' }]) {
      fetchSpy.mockResolvedValueOnce(json(draft(bad)))
      await expect(value.readDraft()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
  })
  it('passes the restored draft version when finalizing a saved connection', async () => {
    const value = await observed({ setupDraftsEnabled: true })
    const request = { commandId: ids.command, connectionId, draft: draftInput(),
      attestation: { kind: 'owner-reviewed-target' as const, reviewRef: 'SYN-REVIEW' } }
    for (const expectedDraftVersion of [-1, 0.5, 2147483648]) {
      await expect(value.initialize({ ...request, expectedDraftVersion })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201))
    await value.initialize({ ...request, expectedDraftVersion: 7 })
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1].body))).toEqual({ ...request, expectedDraftVersion: 7 })
  })
  it('saves 保存启用 with a connection id instead of material', async () => {
    const value = await observed()
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201))
    await expect(value.initialize({ commandId: ids.command, connectionId, draft: draftInput(),
      attestation: { kind: 'owner-reviewed-target', reviewRef: 'SYN-REVIEW' } })).resolves.toMatchObject({ status: 'initialized' })
    expect(JSON.parse(String((fetchSpy.mock.calls[1][1] as RequestInit).body))).toEqual({ commandId: ids.command, connectionId,
      draft: draftInput(), attestation: { kind: 'owner-reviewed-target', reviewRef: 'SYN-REVIEW' } })
  })
  it.each([
    ['YIDA_SAVED_CONNECTION_VERIFY_REQUIRED', 409], ['YIDA_SAVED_CONNECTION_CONFLICT', 409], ['YIDA_SAVED_CONNECTION_NOT_FOUND', 404],
    ['YIDA_CONNECTION_TEST_APP_MISMATCH', 409], ['YIDA_CONNECTION_TEST_CONNECTION_REVOKED', 409],
    ['YIDA_INITIALIZATION_APP_MISMATCH', 409], ['YIDA_INITIALIZATION_CONNECTION_REVOKED', 409],
  ])('passes %s through with its own status', async (code, status) => {
    const value = await observed()
    fetchSpy.mockResolvedValueOnce(error(code, status))
    await expect(value.listConnections()).rejects.toMatchObject({ code })
  })
})

describe('actual service guard-removal negative probes', () => {
  it.each([
    { name: 'closed extra fields', anchor: ' || Object.keys(row).some(key => !keys.includes(key) && !optional.includes(key))', replacement: '', data: { ...ready(), material } },
    { name: 'canSend false', anchor: 'row.canSend !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false', replacement: 'row.tokenIssued !== false || row.externalWriteAttempted !== false', data: { ...ready(), canSend: true } },
    { name: 'tokenIssued false', anchor: 'row.canSend !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false', replacement: 'row.canSend !== false || row.externalWriteAttempted !== false', data: { ...ready(), tokenIssued: true } },
    { name: 'externalWrite false', anchor: 'row.canSend !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false', replacement: 'row.canSend !== false || row.tokenIssued !== false', data: { ...ready(), externalWriteAttempted: true } },
    { name: 'boolean sendEnabled', anchor: " || typeof row.sendEnabled !== 'boolean'", replacement: '', data: { ...ready(), sendEnabled: 'true' } },
    { name: 'status draft consistency', anchor: " || (row.status === 'ready') !== (row.draft === null)", replacement: '', data: { ...ready(), draft: metadata() } },
    { name: 'exact row index', anchor: '    if (member.index !== index) invalid()', replacement: '', data: { ...initialized(), draft: { ...metadata(), rows: [{ rowKey: ids.row, index: 1 }] } } },
    { name: 'unique member identity', anchor: '  if (new Set(rows.map(member => member.rowKey)).size !== rows.length) invalid()', replacement: '', data: { ...initialized(), draft: { ...metadata(), rowCount: 2, rows: [{ rowKey: ids.row, index: 0 }, { rowKey: ids.row, index: 1 }] } } },
  ])('removing $name makes the same rejected sample accepted (negative assertion red)', async sample => {
    const baseline = createYidaInitializationClient(); fetchSpy.mockResolvedValueOnce(json(sample.data))
    await expect(baseline.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' }); baseline.dispose()
    const mutant = memoryService(sample.anchor, sample.replacement)(); fetchSpy.mockResolvedValueOnce(json(sample.data))
    await expect(mutant.observe()).resolves.toBeDefined(); mutant.dispose()
  })
  // R-107 revision: organizationId became optional; each check on a PRESENT value, removed in memory, lets its own
  // refused sample through (absent stays absent; a present value must stay canonical).
  it('removing the attestation organization check sends a present blank organization', async () => {
    const sample = payload(), input = { ...sample, attestation: { ...sample.attestation, organizationId: '' } }
    const baseline = createYidaInitializationClient(); fetchSpy.mockResolvedValueOnce(json(ready())); await baseline.observe()
    await expect(baseline.initialize(input)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' }); baseline.dispose()
    const mutant = memoryService("Object.prototype.hasOwnProperty.call(reviewed, 'organizationId') ? canonical(reviewed.organizationId) : undefined",
      "Object.prototype.hasOwnProperty.call(reviewed, 'organizationId') ? reviewed.organizationId as string : undefined")()
    fetchSpy.mockResolvedValueOnce(json(ready())); await mutant.observe()
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await expect(mutant.initialize(input)).resolves.toBeDefined()
    expect(JSON.parse(String((fetchSpy.mock.calls.at(-1)![1] as RequestInit).body)).attestation.organizationId).toBe('')
    mutant.dispose()
  })
  it('removing the saved-connection organization checks accepts a blank listed value and sends a blank saved value', async () => {
    const summary = { connectionId: '77777777-7777-4777-8777-777777777777', name: 'SYN', appType: 'APP_SYNTHETIC01', organizationId: '',
      appKeyHint: 'SY**01', executorHint: 'SY**ER', version: 1 }
    const observe = async (factory: typeof createYidaInitializationClient) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json({ ...ready(), savedConnectionsEnabled: true })); await value.observe(); return value
    }
    const baseline = await observe(createYidaInitializationClient)
    fetchSpy.mockResolvedValueOnce(json({ connections: [summary] }))
    await expect(baseline.listConnections()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    await expect(baseline.saveConnection({ name: 'SYN', appType: 'APP_SYNTHETIC01', organizationId: '', material }))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    baseline.dispose()
    const listMutant = await observe(memoryService('{ organizationId: canonical(row.organizationId) } : {}),', '{ organizationId: row.organizationId } : {}),'))
    fetchSpy.mockResolvedValueOnce(json({ connections: [summary] }))
    await expect(listMutant.listConnections()).resolves.toEqual([summary]); listMutant.dispose()
    const saveMutant = await observe(memoryService("const organization = Object.prototype.hasOwnProperty.call(row, 'organizationId') ? { organizationId: canonical(row.organizationId) } : {}",
      "const organization = Object.prototype.hasOwnProperty.call(row, 'organizationId') ? { organizationId: row.organizationId } : {}"))
    fetchSpy.mockResolvedValueOnce(json({ ...summary, organizationId: 'SYN-ORG' }, 201))
    await expect(saveMutant.saveConnection({ name: 'SYN', appType: 'APP_SYNTHETIC01', organizationId: '', material })).resolves.toBeDefined()
    expect(JSON.parse(String((fetchSpy.mock.calls.at(-1)![1] as RequestInit).body)).organizationId).toBe('')
    saveMutant.dispose()
  })
  it('removing the draft organization line check accepts a non-text organization in a draft reply', async () => {
    const content = { appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-02', organizationId: null, connectionId: '', mappingRows: [],
      rowsText: '', allocationMode: 'original', allocationProjectsText: '', reviewRef: '' }
    const reply = { commandId: ids.command, draft: { version: 1, updatedAt: '2026-12-05T09:00:00.000Z', connectionDropped: false, content } }
    const read = async (factory: typeof createYidaInitializationClient) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json({ ...ready(), setupDraftsEnabled: true })); await value.observe()
      fetchSpy.mockResolvedValueOnce(json(reply))
      try { return await value.readDraft() } finally { value.dispose() }
    }
    await expect(read(createYidaInitializationClient)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    await expect(read(memoryService("{ organizationId: draftLine(row.organizationId, 128) } : {}", '{ organizationId: row.organizationId } : {}')))
      .resolves.toMatchObject({ content: { organizationId: null } })
  })
  it('removing persistent command binding accepts replacement UUID on the identical recovery GET', async () => {
    const check = async (factory: typeof createYidaInitializationClient, rejects: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe(); fetchSpy.mockResolvedValueOnce(json({ ...ready(), commandId: ids.other }))
      if (rejects) await expect(value.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
      else await expect(value.observe()).resolves.toMatchObject({ commandId: ids.other })
      value.dispose()
    }
    await check(createYidaInitializationClient, true)
    await check(memoryService('  if (expectedCommand !== null && commandId !== expectedCommand) invalid()', ''), false)
  })
  it('removing ready consumption lets the same second POST through after lost response', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe(); fetchSpy.mockRejectedValueOnce(new Error('PRIVATE'))
      await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_UNAVAILABLE' })
      if (accepts) { fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await expect(value.initialize(payload())).resolves.toBeDefined() }
      else await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
      value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService("      ready = false\n      const result = await request('POST', endpoint, 201", "      const result = await request('POST', endpoint, 201"), true)
  })
  it('removing explicit observed-ready admission allows a first POST without GET', async () => {
    const baseline = createYidaInitializationClient()
    await expect(baseline.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' }); baseline.dispose()
    const mutant = memoryService("      if (!ready || commandId === null || value.commandId !== commandId) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')", '')()
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await expect(mutant.initialize(payload())).resolves.toBeDefined(); mutant.dispose()
  })
  it('removing request exclusivity lets a second concurrent GET consume another response', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(), pending = deferred<Response>(); fetchSpy.mockReturnValueOnce(pending.promise); const first = value.observe()
      if (accepts) { fetchSpy.mockResolvedValueOnce(json(ready())); await expect(value.observe()).resolves.toBeDefined() }
      else await expect(value.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
      pending.resolve(json(ready())); await first; value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService("    if (!independent && pending) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')", ''), true)
  })
  it('removing method-bound success status accepts a POST 200 response', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe(); fetchSpy.mockResolvedValueOnce(json(initialized()))
      if (accepts) await expect(value.initialize(payload())).resolves.toBeDefined()
      else await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
      value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService('      if (response.status !== expectedStatus) invalid()', ''), true)
  })
  it('removing post initialized outcome validation accepts an unsuccessful ready POST DTO', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe(); fetchSpy.mockResolvedValueOnce(json(ready(), 201))
      if (accepts) await expect(value.initialize(payload())).resolves.toMatchObject({ status: 'ready' })
      else await expect(value.initialize(payload())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
      value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService("      if (result.status !== 'initialized') invalid()", ''), true)
  })
  it('removing original execution identity binding admits a different manual identity without trimming', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
      const sample = payload(); const changed = { ...sample, attestation: { ...sample.attestation, executionIdentity: 'SYN-OTHER' } }
      if (accepts) { fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await expect(value.initialize(changed)).resolves.toBeDefined() }
      else await expect(value.initialize(changed)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
      value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService(' || reviewed.executionIdentity !== material.userId', ''), true)
  })
  it('removing only whitespace prohibition accepts a noncanonical userId original, not a normalized replacement', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
      const sample = payload(), userId = ' SYN-EXECUTION '; const changed = { ...sample, material: { ...sample.material, userId }, attestation: { ...sample.attestation, executionIdentity: userId } }
      if (accepts) { fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await expect(value.initialize(changed)).resolves.toBeDefined(); expect(JSON.parse(fetchSpy.mock.calls.at(-1)![1].body).material.userId === userId).toBe(true) }
      else await expect(value.initialize(changed)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
      value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService(' || value.trim() !== value', ''), true)
  })
})


describe('Yida connection test client: observed ready command, closed probe DTO', () => {
  const probeView = (outcome = 'ok') => ({ commandId: ids.command, mode: 'candidate', outcome, tokenIssued: outcome === 'ok',
    tokenRetained: false, externalWriteAttempted: false, canSend: false })
  const clients: ReturnType<typeof createYidaInitializationClient>[] = []
  afterEach(() => { for (const value of clients.splice(0)) value.dispose() })
  const client = () => { const value = createYidaInitializationClient(); clients.push(value); return value }
  const request = () => ({ commandId: ids.command, mode: 'candidate' as const, material: { appKey: material.appKey, appSecret: material.appSecret } })
  it('the client requires the observed ready command, does not consume it, and closes the probe DTO', async () => {
    const value = client()
    await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    fetchSpy.mockResolvedValueOnce(json(ready(false, true))); await value.observe()
    await expect(value.testConnection({ ...request(), commandId: ids.other })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    await expect(value.testConnection({ ...request(), material: { appKey: '   ', appSecret: 'SYN' } })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    fetchSpy.mockResolvedValueOnce(json(probeView('ok'))); await expect(value.testConnection(request())).resolves.toEqual(probeView('ok'))
    for (const bad of [{ ...probeView(), token: 'SYN-LEAKED-TOKEN' }, { ...probeView(), tokenRetained: true }, { ...probeView(), canSend: true },
      { ...probeView(), externalWriteAttempted: true }, { ...probeView(), tokenIssued: false }, { ...probeView('timeout'), tokenIssued: true },
      { ...probeView(), outcome: 'SYN' }, { ...probeView(), commandId: ids.other }, { ...probeView(), mode: 'stored' }]) {
      fetchSpy.mockResolvedValueOnce(json(bad)); await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
    fetchSpy.mockResolvedValueOnce(json(probeView('ok'), 201)); await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(json(initialized(false, true), 201)); await expect(value.initialize(payload())).resolves.toMatchObject({ status: 'initialized' })
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), connectionTestEnabled: 'true' })); await expect(client().observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })

  it('removing the boolean connectionTestEnabled check accepts the same rejected state (negative assertion red)', async () => {
    const sample = { ...ready(), connectionTestEnabled: 'true' }
    const baseline = createYidaInitializationClient(); fetchSpy.mockResolvedValueOnce(json(sample))
    await expect(baseline.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' }); baseline.dispose()
    const mutant = memoryService("  if (probeBit && typeof row.connectionTestEnabled !== 'boolean') invalid()", '')(); fetchSpy.mockResolvedValueOnce(json(sample))
    await expect(mutant.observe()).resolves.toBeDefined(); mutant.dispose()
  })
  it('a reply without connectionTestEnabled (switch off, or an older backend) reads false and initialization still works', async () => {
    const value = client()
    expect(Object.hasOwn(ready(), 'connectionTestEnabled')).toBe(false)
    fetchSpy.mockResolvedValueOnce(json(ready())); await expect(value.observe()).resolves.toMatchObject({ status: 'ready', connectionTestEnabled: false })
    fetchSpy.mockResolvedValueOnce(json(initialized(), 201)); await expect(value.initialize(payload())).resolves.toMatchObject({ status: 'initialized', connectionTestEnabled: false })
    for (const [data, expected] of [[{ ...ready(), connectionTestEnabled: false }, false], [ready(false, true), true]] as const) {
      fetchSpy.mockResolvedValueOnce(json(data)); await expect(client().observe()).resolves.toMatchObject({ connectionTestEnabled: expected })
    }
    // Still a closed key set: a wrong type or any other extra key is refused.
    for (const bad of [{ ...ready(), connectionTestEnabled: 'true' }, { ...ready(), connectionTestEnabled: null }, { ...ready(), connectionTestEnabledX: true }]) {
      fetchSpy.mockResolvedValueOnce(json(bad)); await expect(client().observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
  })
  it('requiring the key again rejects the same switch-off reply (negative assertion red)', async () => {
    const mutant = memoryService("...(probeBit ? ['connectionTestEnabled'] : [])", "'connectionTestEnabled'")()
    fetchSpy.mockResolvedValueOnce(json(ready())); await expect(mutant.observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' }); mutant.dispose()
  })
  it('removing the closed probe-DTO flags accepts a tokenRetained=true reply (negative assertion red)', async () => {
    const check = async (factory: typeof createYidaInitializationClient, accepts: boolean) => {
      const value = factory(); fetchSpy.mockResolvedValueOnce(json(ready(false, true))); await value.observe()
      fetchSpy.mockResolvedValueOnce(json({ ...probeView(), tokenRetained: true }))
      if (accepts) await expect(value.testConnection(request())).resolves.toBeDefined()
      else await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
      value.dispose()
    }
    await check(createYidaInitializationClient, false)
    await check(memoryService('  if (row.tokenRetained !== false || row.externalWriteAttempted !== false || row.canSend !== false) invalid()', ''), true)
  })
})

describe('Yida pasted credentials: the client refuses padded or invisible characters before any request', () => {
  const clients: ReturnType<typeof createYidaInitializationClient>[] = []
  afterEach(() => { for (const value of clients.splice(0)) value.dispose() })
  it('the client refuses a padded or control-character credential before any request and keeps the ready command', async () => {
    const value = createYidaInitializationClient(); clients.push(value)
    fetchSpy.mockResolvedValueOnce(json(ready(false, true))); await value.observe()
    const probeRequest = (appKey: string, appSecret: string) => ({ commandId: ids.command, mode: 'candidate' as const, material: { appKey, appSecret } })
    for (const [appKey, appSecret] of [[pasted.appKey, material.appSecret], [material.appKey, pasted.appSecret],
      [material.appKey, 'SYN\u0000SECRET'], [`${material.appKey} `, material.appSecret]]) {
      await expect(value.testConnection(probeRequest(appKey, appSecret))).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    for (const patch of [{ systemToken: pasted.systemToken }, { appKey: pasted.appKey }, { appSecret: `\u3000${material.appSecret}` }, { systemToken: 'SYN\u007fTOKEN' }]) {
      const sample = payload()
      await expect(value.initialize({ ...sample, material: { ...sample.material, ...patch } })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    // Refused locally, so the observed ready command is not consumed: the unpadded payload initializes.
    fetchSpy.mockResolvedValueOnce(json(initialized(false, true), 201)); await expect(value.initialize(payload())).resolves.toMatchObject({ status: 'initialized' })
  })
  it('the client refuses a zero-width, bidi, BOM or lone-surrogate credential before any request (J-F1)', async () => {
    const value = createYidaInitializationClient(); clients.push(value)
    fetchSpy.mockResolvedValueOnce(json(ready(false, true))); await value.observe()
    const probeRequest = (appKey: string, appSecret: string) => ({ commandId: ids.command, mode: 'candidate' as const, material: { appKey, appSecret } })
    for (const [appKey, appSecret] of [[`${material.appKey}${codeUnit(0x200b)}`, material.appSecret], [material.appKey, `${codeUnit(0x202a)}${material.appSecret}`],
      [`SYN${codeUnit(0xfeff)}KEY`, material.appSecret], [material.appKey, `SYN${codeUnit(0xd800)}SECRET`]]) {
      await expect(value.testConnection(probeRequest(appKey, appSecret))).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    for (const patch of [{ systemToken: `${material.systemToken}${codeUnit(0x200b)}` }, { appKey: `${codeUnit(0x200e)}${material.appKey}` },
      { appSecret: `SYN${codeUnit(0x2060)}SECRET` }, { systemToken: `SYN${codeUnit(0xdc00)}TOKEN` }]) {
      const sample = payload()
      await expect(value.initialize({ ...sample, material: { ...sample.material, ...patch } })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    // Refused locally, so the observed ready command is not consumed: the unpadded payload initializes.
    fetchSpy.mockResolvedValueOnce(json(initialized(false, true), 201)); await expect(value.initialize(payload())).resolves.toMatchObject({ status: 'initialized' })
  })
})

// ADR adr-yida-connection-test-20261028, addendum 2026-11-23: the form-definition read of the same click.
describe('Yida connection test client: optional form-definition read', () => {
  const clients: ReturnType<typeof createYidaInitializationClient>[] = []
  afterEach(() => { for (const value of clients.splice(0)) value.dispose() })
  const client = () => { const value = createYidaInitializationClient(); clients.push(value); return value }
  const form = { appType: 'APP_SYN01', formUuid: 'FORM-SYN-01', systemToken: 'SYN-TOKEN', userId: 'SYN-EXECUTION' }
  const request = () => ({ commandId: ids.command, mode: 'candidate' as const, material: { appKey: material.appKey, appSecret: material.appSecret }, form: { ...form } })
  const fields = [{ fieldId: 'textField_syn01', label: '项目号', componentName: 'TextField', parentId: null }]
  const view = (formRead: unknown, outcome = 'ok') => ({ commandId: ids.command, mode: 'candidate', outcome, tokenIssued: outcome === 'ok',
    tokenRetained: false, externalWriteAttempted: false, canSend: false, formRead })
  const readyWithBit = () => ({ ...ready(false, true), formFieldsReadEnabled: true })

  it('reads the absent-while-off display bit in a closed key set', async () => {
    fetchSpy.mockResolvedValueOnce(json(ready(false, true))); await expect(client().observe()).resolves.toMatchObject({ formFieldsReadEnabled: false })
    fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await expect(client().observe()).resolves.toMatchObject({ formFieldsReadEnabled: true })
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), formFieldsReadEnabled: 'true' })); await expect(client().observe()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('accepts only an explicit positive required marker and keeps absence distinct', async () => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    const requiredField = { ...fields[0], required: true }
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields: [requiredField] })))
    expect((await value.testConnection(request())).formRead?.fields).toEqual([requiredField])
    for (const required of [false, 1, 'true', null]) {
      fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields: [{ ...fields[0], required }] })))
      await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
  })
  it('asks for the options of choice fields, parses a closed list and still reads a reply without one', async () => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    const choice = { fieldId: 'selectField_syn01', label: '状态', componentName: 'SelectField', parentId: null }
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields: [{ ...choice, options: ['甲', '乙'] }] })))
    const read = (await value.testConnection(request())).formRead
    expect(read?.fields).toEqual([{ ...choice, options: ['甲', '乙'] }])
    expect(Object.isFrozen(read?.fields[0].options)).toBe(true)
    expect(fetchSpy.mock.calls.map(([, init]) => new Headers(init.headers).get('X-MetaSheet-Yida-Form-Read-Options'))).toEqual([null, '1'])
    const headers = new Headers(fetchSpy.mock.calls.at(-1)![1].headers)
    expect(headers.get('X-MetaSheet-Yida-Owner-Role-Version')).toBe('1')
    expect(headers.get('X-MetaSheet-Yida-Form-Read-Version')).toBe('2')
    expect(headers.has('X-MetaSheet-Yida-Credential-Rotation-Version')).toBe(false)
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields: [choice] })))
    expect(Object.hasOwn((await value.testConnection(request())).formRead!.fields[0], 'options')).toBe(false)
    for (const bad of [{ options: null }, { options: '甲' }, { options: [] }, { options: Array.from({ length: 65 }, (_, n) => `v${n}`) },
      { options: ['甲', '甲'] }, { options: [1] }, { options: ['甲 '] }, { options: ['x'.repeat(129)] }, { options: ['甲\n乙'] },
      { componentName: 'TextField', options: ['甲'] }, { parentId: 'tableField_a', options: ['甲'] }]) {
      fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields: [{ ...choice, ...bad }] })))
      await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    }
  })
  it('sends exactly the named form and parses the closed formRead; the ready command is not consumed', async () => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields })))
    await expect(value.testConnection(request())).resolves.toMatchObject({ outcome: 'ok', formRead: { outcome: 'ok', fields } })
    const body = JSON.parse(fetchSpy.mock.calls[1][1].body as string)
    expect(Object.keys(body)).toEqual(['commandId', 'mode', 'material', 'form'])
    expect(body.form).toEqual(form)
    fetchSpy.mockResolvedValueOnce(json(initialized(false, true), 201)); await expect(value.initialize(payload())).resolves.toMatchObject({ status: 'initialized' })
    expect(fetchSpy.mock.calls.map(([, init]) => new Headers(init.headers).get('X-MetaSheet-Yida-Form-Read-Version')))
      .toEqual([null, '2', null])
  })
  it.each([
    ['missing formRead', (() => { const { formRead: _f, ...rest } = view({ outcome: 'ok', fields }); return rest })()],
    ['fields on a failed read', view({ outcome: 'upstream_rejected', fields })],
    ['form read after a rejected pair', view({ outcome: 'ok', fields: [] }, 'upstream_rejected')],
    ['not_attempted after an ok pair', view({ outcome: 'not_attempted', fields: [] })],
    ['field with a value', view({ outcome: 'ok', fields: [{ ...fields[0], value: 'SYN' }] })],
    ['duplicate field ID', view({ outcome: 'ok', fields: [fields[0], fields[0]] })],
    ['bad component name', view({ outcome: 'ok', fields: [{ ...fields[0], componentName: 'x y' }] })],
    ['rejection on a timeout', view({ outcome: 'timeout', fields: [], rejection: { category: 'server_error', httpStatus: 500, code: null, subcode: null } })],
    ['rejection with free text', view({ outcome: 'upstream_rejected', fields: [], rejection: { category: 'invalid_request', httpStatus: 400, code: 'user SYN not found', subcode: null } })],
    ['rejection with an unknown category', view({ outcome: 'upstream_rejected', fields: [], rejection: { category: 'other', httpStatus: 400, code: null, subcode: null } })],
    ['rejection with a message key', view({ outcome: 'upstream_rejected', fields: [], rejection: { category: 'invalid_request', httpStatus: 400, code: null, subcode: null, message: 'SYN' } })],
  ])('refuses a probe reply with %s', async (_name, reply) => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    fetchSpy.mockResolvedValueOnce(json(reply)); await expect(value.testConnection(request())).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('issue #7062: parses the closed rejection of a refused read, and a reply without it still parses', async () => {
    const rejection = { category: 'permission_denied', httpStatus: 403, code: 'Forbidden.AccessDenied', subcode: null }
    let value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'upstream_rejected', fields: [], rejection })))
    await expect(value.testConnection(request())).resolves.toMatchObject({ formRead: { outcome: 'upstream_rejected', fields: [], rejection } })
    value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'upstream_rejected', fields: [] })))
    const plain = await value.testConnection(request())
    expect(plain.formRead).toEqual({ outcome: 'upstream_rejected', fields: [] })
  })
  it('a reply with formRead to a pair-only request is refused (no field list without asking)', async () => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    const { form: _form, ...plain } = request()
    fetchSpy.mockResolvedValueOnce(json(view({ outcome: 'ok', fields }))); await expect(value.testConnection(plain)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it.each([
    ['path characters in appType', { ...form, appType: 'APP/x' }],
    ['padded systemToken', { ...form, systemToken: ' SYN-TOKEN' }],
    ['padded userId', { ...form, userId: 'SYN-EXECUTION ' }],
    ['extra key', { ...form, organizationId: 'SYN-ORG' }],
  ])('refuses %s before any request', async (_name, bad) => {
    const value = client(); fetchSpy.mockResolvedValueOnce(json(readyWithBit())); await value.observe()
    await expect(value.testConnection({ ...request(), form: bad as typeof form })).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})

// Issue #7066 (refresh and continue): the setup-draft calls. Closed shapes both ways; independent of the request lock.
describe('Yida setup drafts — client boundaries', () => {
  const clients: ReturnType<typeof createYidaInitializationClient>[] = []
  afterEach(() => { for (const client of clients.splice(0)) client.dispose() })
  const client = () => { const value = createYidaInitializationClient(); clients.push(value); return value }
  const content = () => ({ appType: 'APP_SYN', formUuid: 'FORM-SYN', organizationId: '', connectionId: '', mappingRows: [],
    rowsText: '', allocationMode: 'original' as const, allocationProjectsText: '', reviewRef: '' })
  const view = (draft: unknown) => ({ commandId: ids.command, draft })
  it('needs an observed command; reads a draft, writes with the observed command and discards', async () => {
    const value = client()
    await expect(value.readDraft()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_STATE_UNCONFIRMED' })
    fetchSpy.mockResolvedValueOnce(json({ ...ready(), setupDraftsEnabled: true }))
    expect((await value.observe()).setupDraftsEnabled).toBe(true)
    fetchSpy.mockResolvedValueOnce(json(view({ version: 2, updatedAt: '2026-12-04T09:00:00.000Z', connectionDropped: false, content: content() })))
    expect(await value.readDraft()).toMatchObject({ version: 2, content: content() })
    fetchSpy.mockResolvedValueOnce(json({ commandId: ids.command, version: 3, updatedAt: '2026-12-04T09:00:01.000Z' }))
    expect(await value.writeDraft({ expectedVersion: 2, content: content() })).toEqual({ version: 3, updatedAt: '2026-12-04T09:00:01.000Z' })
    expect(fetchSpy.mock.calls[2][0]).toBe('/api/integration/yida-owner-send/initialization/draft')
    expect(JSON.parse(fetchSpy.mock.calls[2][1].body as string)).toEqual({ commandId: ids.command, expectedVersion: 2, content: content() })
    fetchSpy.mockResolvedValueOnce(json({ commandId: ids.command, discarded: true }))
    expect(fetchSpy.mock.calls[2][1].headers['X-MetaSheet-Yida-Setup-Draft-Version']).toBe('2')
    await value.discardDraft(3)
    expect(fetchSpy.mock.calls[3][1].headers['X-MetaSheet-Yida-Setup-Draft-Version']).toBe('2')
    expect(JSON.parse(fetchSpy.mock.calls[3][1].body as string)).toEqual({ commandId: ids.command, expectedVersion: 3 })
    for (const bad of [undefined, 0, 1.5, 2147483648]) {
      await expect(value.discardDraft(bad as number)).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    }
    expect(fetchSpy).toHaveBeenCalledTimes(4)
  })
  it('recognizes the fixed refresh reply for an outdated draft editor', async () => {
    const value = client()
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    const code = 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED'
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code, message: '请刷新页面后重试。' } }),
      { status: 409, headers: { 'Content-Type': 'application/json' } }))
    await expect(value.discardDraft(3)).rejects.toMatchObject({ code })
  })
  it('writes and restores the exact multiSelect control and rejects lookalikes', async () => {
    const value = client()
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    const row = { source: 'priority', target: 'priorityField', control: 'multiSelect', optionsText: 'normal\nrush', yidaRequired: false }
    const sample = { ...content(), mappingRows: [row] }
    await expect(value.writeDraft({ expectedVersion: 0, content: { ...sample, mappingRows: [{ ...row, control: 'multiSelectExtra' }] } }))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const saved = { version: 12345678, updatedAt: '2026-12-04T09:00:00.000Z' }
    fetchSpy.mockResolvedValueOnce(json({ commandId: ids.command, ...saved }))
    expect(await value.writeDraft({ expectedVersion: 0, content: sample })).toEqual(saved)
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body as string).content).toEqual(sample)
    fetchSpy.mockResolvedValueOnce(json(view({ ...saved, connectionDropped: false, content: sample })))
    expect((await value.readDraft())?.content).toEqual(sample)
  })
  it('refuses to send a credential-shaped key and refuses one in a reply', async () => {
    const value = client()
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    await expect(value.writeDraft({ expectedVersion: 0, content: { ...content(), appSecret: 'SYN-SECRET' } as never }))
      .rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_INPUT_INVALID' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    fetchSpy.mockResolvedValueOnce(json(view({ version: 1, updatedAt: '2026-12-04T09:00:00.000Z', connectionDropped: false,
      content: { ...content(), systemToken: 'SYN-TOKEN' } })))
    await expect(value.readDraft()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
    fetchSpy.mockResolvedValueOnce(json({ commandId: ids.other, draft: null }))
    await expect(value.readDraft()).rejects.toMatchObject({ code: 'YIDA_INITIALIZATION_RESPONSE_INVALID' })
  })
  it('an autosave neither waits for nor blocks an operator request in flight', async () => {
    const value = client()
    fetchSpy.mockResolvedValueOnce(json(ready(false, true))); await value.observe()
    const probe = deferred<Response>(); fetchSpy.mockReturnValueOnce(probe.promise)
    const test = value.testConnection({ commandId: ids.command, mode: 'candidate', material: { appKey: 'SYN-KEY', appSecret: 'SYN-SECRET' } })
    fetchSpy.mockResolvedValueOnce(json({ commandId: ids.command, version: 1, updatedAt: '2026-12-04T09:00:01.000Z' }))
    await expect(value.writeDraft({ expectedVersion: 0, content: content() })).resolves.toMatchObject({ version: 1 })
    probe.resolve(json({ commandId: ids.command, mode: 'candidate', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false }))
    await expect(test).resolves.toMatchObject({ outcome: 'ok' })
  })
  it('a DENIED draft reply ends the session like any other owner refusal', async () => {
    const onInvalidated = vi.fn()
    const value = createYidaInitializationClient({ onInvalidated }); clients.push(value)
    fetchSpy.mockResolvedValueOnce(json(ready())); await value.observe()
    fetchSpy.mockResolvedValueOnce(error('YIDA_SETUP_DRAFT_DENIED', 403))
    await expect(value.readDraft()).rejects.toMatchObject({ code: 'YIDA_SETUP_DRAFT_DENIED' })
    expect(onInvalidated).toHaveBeenCalledWith('YIDA_SETUP_DRAFT_DENIED')
  })
})
