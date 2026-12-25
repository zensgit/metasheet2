'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createYidaConnectionProbeBinding, YidaConnectionProbeError } = require('../lib/yida-connection-probe.cjs')

// probeForm() (ADR adr-yida-connection-test-20261028, addendum 2026-11-23): the same single token
// exchange, then exactly one READ of the form's component definitions with that token. Every
// transport, credential and form identifier here is synthetic and injected; no listener or network.
// Endpoints are literals written here on purpose, never imported from the module under test.
const DINGTALK_OAUTH_ENDPOINT = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const DEFINITIONS_PREFIX = 'https://api.dingtalk.com/v1.0/yida/forms/definitions/'
const TOKEN = 'synthetic-form-access-token'
const credentials = () => ({ appKey: 'synthetic-form-key', appSecret: 'synthetic-form-secret' })
const form = () => ({ appType: 'APP_SYNTHETIC01', formUuid: 'FORM-SYNTHETIC-01', systemToken: 'synthetic-system-token', userId: 'synthetic-user' })
const tokenBody = () => JSON.stringify({ accessToken: TOKEN, expireIn: 7200 })
const definitions = (result) => JSON.stringify({ result })
const sample = () => [
  { fieldId: 'textField_proj01', label: '项目号', componentName: 'TextField' },
  { fieldId: 'numberField_qty01', label: { zh_CN: '数量', en_US: 'Qty', type: 'i18n' }, componentName: 'NumberField', parentId: '' },
  { fieldId: 'selectField_pri01', label: '优先级', componentName: 'SelectField', props: { ignored: true } },
]

function harness(definitionsResponse) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    if (url === DINGTALK_OAUTH_ENDPOINT) return new Response(tokenBody(), { status: 200 })
    return definitionsResponse(url, init)
  }
  const probe = createYidaConnectionProbeBinding().createConnectionProbe({ fetch })
  return { calls, probe }
}
const signal = () => new AbortController().signal

test('ok: one exchange then one GET of the fixed definitions path; the reply has fields only, never the token', async () => {
  const h = harness(() => new Response(definitions(sample()), { status: 200 }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
  assert.deepEqual(Object.keys(result), ['outcome', 'form'])
  assert.equal(result.outcome, 'ok')
  assert.equal(result.form.outcome, 'ok')
  assert.deepEqual(JSON.parse(JSON.stringify(result.form.fields)), [
    { fieldId: 'textField_proj01', label: '项目号', componentName: 'TextField', parentId: null },
    { fieldId: 'numberField_qty01', label: '数量', componentName: 'NumberField', parentId: null },
    { fieldId: 'selectField_pri01', label: '优先级', componentName: 'SelectField', parentId: null },
  ])
  assert.equal(Object.isFrozen(result) && Object.isFrozen(result.form) && Object.isFrozen(result.form.fields), true)
  assert.equal(result.form.fields.every(Object.isFrozen), true)
  assert.equal(JSON.stringify(result).includes(TOKEN), false)
  assert.equal(JSON.stringify(result).includes('synthetic-system-token'), false)
  assert.equal(h.calls.length, 2)
  const [, read] = h.calls
  const url = new URL(read.url)
  assert.equal(url.origin + url.pathname, DEFINITIONS_PREFIX + 'APP_SYNTHETIC01/FORM-SYNTHETIC-01')
  assert.deepEqual([...url.searchParams.keys()], ['systemToken', 'userId', 'language'])
  assert.equal(url.searchParams.get('systemToken'), 'synthetic-system-token')
  assert.equal(url.searchParams.get('userId'), 'synthetic-user')
  assert.equal(read.init.method, 'GET')
  assert.equal(read.init.redirect, 'error')
  assert.equal(read.init.headers['x-acs-dingtalk-access-token'], TOKEN)
  assert.equal(read.init.body, undefined)
})

test('localized component names survive a field read without making unknown components mappable', async () => {
  const rows = [
    { fieldId: 'A', componentName: '文本组件', label: '备注', parentId: 'tableField_example' },
    { fieldId: 'B', componentName: '单行文本' }, { fieldId: 'C', componentName: '多行文本' },
    { fieldId: 'D', componentName: '数值' }, { fieldId: 'E', componentName: '下拉单选' },
    { fieldId: 'F', componentName: '单选' }, { fieldId: 'G', componentName: '数字' },
    { fieldId: 'textField_custom', componentName: '只读·计算结果' },
    { fieldId: 'tags', componentName: '下拉多选' }, { fieldId: 'boxes', componentName: '多选' },
  ]
  const child = { fieldId: 'H', componentName: '数值', parentId: 'custom.container' }
  const h = harness(() => Response.json({ result: [...rows, child] }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
  assert.equal(result.form.outcome, 'ok')
  assert.deepEqual(result.form.fields.map(field => field.fieldId), rows.map(row => row.fieldId))
  assert.deepEqual(result.form.fields.map(field => field.componentName), [
    'UnsupportedComponent', 'TextField', 'TextareaField', 'NumberField', 'SelectField', 'RadioField', 'NumberField', 'UnsupportedComponent',
    'MultiSelectField', 'CheckboxField',
  ])
  assert.equal(result.form.fields[0].parentId, 'tableField_example')
})

test('the same connection reads each application with its selected form, system token and execution user', async () => {
  const first = form()
  const second = { appType: 'APP_SYNTHETIC02', formUuid: 'FORM-SYNTHETIC-02', systemToken: 'synthetic-second-system', userId: 'synthetic-second-user' }
  const h = harness(url => Response.json({ result: [{ fieldId: url.includes(second.formUuid) ? 'B' : 'A', componentName: 'NumberField' }] }))
  for (const [index, target] of [first, second].entries()) {
    const result = await h.probe.probeForm(credentials(), target, { signal: signal() })
    assert.equal(result.form.outcome, 'ok')
    assert.deepEqual(result.form.fields.map(field => field.fieldId), [index === 0 ? 'A' : 'B'])
    const read = h.calls[index * 2 + 1]
    const url = new URL(read.url)
    assert.equal(url.origin + url.pathname, DEFINITIONS_PREFIX + target.appType + '/' + target.formUuid)
    assert.equal(url.searchParams.get('systemToken'), target.systemToken)
    assert.equal(url.searchParams.get('userId'), target.userId)
    assert.equal(read.init.method, 'GET')
  }
  assert.equal(h.calls.length, 4)
})

test('a failed exchange never reads the form: form outcome not_attempted', async () => {
  for (const [respond, outcome] of [
    [() => new Response('{}', { status: 401 }), 'upstream_rejected'],
    [() => { throw new TypeError('fetch failed') }, 'unreachable'],
  ]) {
    const calls = []
    const probe = createYidaConnectionProbeBinding().createConnectionProbe({ fetch: async (url, init) => { calls.push(url); return respond(url, init) } })
    const result = await probe.probeForm(credentials(), form(), { signal: signal() })
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { outcome, form: { outcome: 'not_attempted' } })
    assert.deepEqual(calls, [DINGTALK_OAUTH_ENDPOINT])
  }
})

const rejected = (category, httpStatus, code = null, subcode = null) => ({ outcome: 'ok',
  form: { outcome: 'upstream_rejected', rejection: { category, httpStatus, code, subcode } } })

const malformed = parseFailure => {
  const expected = rejected('unexpected_response', 200)
  expected.form.parseFailure = parseFailure
  return expected
}

test('the typed schema uses one GET with four query parameters and returns only direct component metadata', async () => {
  const rows = [
    { fieldId: 'quantity', componentName: 'NumberField', behavior: 'NORMAL',
      label: JSON.stringify({ zh_CN: '数量', type: 'JSExpression', value: 'ignored-expression' }), props: { ignored: true } },
    { fieldId: 'details', componentName: 'TableField', behavior: 'NORMAL',
      children: JSON.stringify([{ fieldId: 'child', componentName: 'TextField', behavior: 'NORMAL' }]) },
    ...['DISABLED', 'HIDDEN', 'READONLY', undefined].map((behavior, n) => ({ fieldId: 'closed' + n, componentName: 'TextField', behavior })),
    { fieldId: 'textField_unknown', componentName: '单行文本', behavior: 'NORMAL' },
  ]
  const h = harness(() => Response.json({ success: true, result: rows }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal(), schema: 'formFields' })
  assert.equal(result.form.outcome, 'ok')
  assert.deepEqual(result.form.fields.map(field => field.fieldId), rows.map(row => row.fieldId))
  assert.deepEqual(result.form.fields[0], { fieldId: 'quantity', label: '数量', componentName: 'NumberField', parentId: null })
  assert.deepEqual(result.form.fields.slice(2).map(x => x.componentName), [
    'NonEditableComponent', 'NonEditableComponent', 'NonEditableComponent', 'MissingBehaviorComponent', 'UnsupportedComponent',
  ])
  assert.equal(h.calls.length, 2)
  const url = new URL(h.calls[1].url)
  assert.equal(url.origin + url.pathname, 'https://api.dingtalk.com/v1.0/yida/forms/formFields')
  assert.deepEqual(Object.fromEntries(url.searchParams), form())
  assert.equal(h.calls[1].init.method, 'GET')
  assert.equal(h.calls[1].init.headers['x-acs-dingtalk-access-token'], TOKEN)
  assert.doesNotMatch(JSON.stringify(result), /ignored-expression|children|props/)
})

test('typed multi-choice fields require an explicit editable machine control and do not expose private props', async () => {
  const rows = [
    { fieldId: 'tags', componentName: 'MultiSelectField', behavior: 'NORMAL', required: true, props: { private: 'not projected' } },
    { fieldId: 'boxes', componentName: 'CheckboxField', behavior: 'NORMAL' },
    { fieldId: 'locked', componentName: 'MultiSelectField', behavior: 'READONLY' },
    { fieldId: 'unknown', componentName: 'CheckboxField' },
    { fieldId: 'localized', componentName: '多选', behavior: 'NORMAL' },
  ]
  const h = harness(() => Response.json({ success: true, result: rows }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal(), schema: 'formFields' })
  assert.deepEqual(result.form.fields.map(field => field.componentName), [
    'MultiSelectField', 'CheckboxField', 'NonEditableComponent', 'MissingBehaviorComponent', 'UnsupportedComponent',
  ])
  assert.equal(result.form.fields[0].required, true)
  assert.doesNotMatch(JSON.stringify(result), /not projected|props/)
})

// The option shape is not documented; every entry here is synthetic.
const entry = (value, extra = {}) => ({ text: { zh_CN: value, en_US: 'Synthetic', type: 'i18n' }, value, sid: 'synthetic', defaultChecked: false, disable: false, ...extra })
async function readOptions(rows) {
  const h = harness(() => Response.json({ success: true, result: rows.map((row, n) => ({ fieldId: 'f' + n, componentName: 'SelectField', behavior: 'NORMAL', ...row })) }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal(), schema: 'formFields' })
  assert.equal(result.form.outcome, 'ok')
  assert.equal(result.form.fields.length, rows.length)
  assert.equal(h.calls.length, 2)
  return result.form.fields
}

// What a public form tool writes on every list typed by hand (openyida, lib/app/create-form.js).
const customSource = (list, extra = {}) => ({ customStashOptions: [], complexType: 'custom', options: list,
  formula: { data: [], event: { 'onPageReady,onChange': [] } }, url: '',
  searchConfig: { afterFetch: '', type: 'JSONP', beforeFetch: '', url: '' }, ...extra })
const customSearch = (extra = {}) => ({ dataType: 'jsonp', url: '', beforeFetch: 'function willFetch(params) { return params }',
  afterFetch: 'function didFetch(content) { return content }', ...extra })
const typedList = (list, extra = {}) => ({ dataSource: list, dataSourceType: 'custom', defaultDataSource: customSource(list), linkage: '',
  dataSourceLinkage: '', filterLocal: true, showSearch: true, searchConfig: customSearch(), valueType: 'custom', formula: '', ...extra })

test('a certain static list becomes frozen option values, from object or JSON-string props', async () => {
  const dataSource = [entry('甲'), entry('乙')]
  const props = { dataSource, showSearch: true, filterLocal: true, searchConfig: {}, remote: false, label: 'synthetic-private' }
  const fields = await readOptions([
    ...['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'].map(componentName => ({ componentName, props })),
    { props: JSON.stringify(props) },
    ...['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField'].map(componentName => ({ componentName, props: typedList(dataSource) })),
    { props: { dataSource: [{ text: '甲', value: '甲' }, { value: '乙' }] } },
    { props: { dataSource: [entry('甲', { text: JSON.stringify({ zh_CN: '甲', type: 'i18n' }) }), entry('乙', { text: '乙' })] } },
  ])
  for (const field of fields) {
    assert.deepEqual(field.options, ['甲', '乙'], field.fieldId)
    assert.equal(Object.isFrozen(field.options), true)
  }
  assert.doesNotMatch(JSON.stringify(fields), /synthetic|Synthetic|dataSource|props|custom|Fetch/)
  const [full] = await readOptions([{ props: { dataSource: Array.from({ length: 64 }, (_, n) => entry('v' + n)) } }])
  assert.equal(full.options.length, 64)
})

test('an uncertain list gives no options key, and never fails the read', async () => {
  const list = [entry('甲'), entry('乙')]
  const withEntry = value => ({ dataSource: [entry('甲'), value] })
  const cases = {
    'no props': undefined, 'null props': null, 'array props': list, 'broken JSON': '{"dataSource":[', 'JSON null': 'null', 'JSON array': '[]',
    'deep JSON': '['.repeat(50000), 'no list': {}, 'empty list': { dataSource: [] },
    'expression list': { dataSource: { type: 'JSExpression', value: 'state.synthetic' } }, 'string list': { dataSource: JSON.stringify(list) },
    '65 entries': { dataSource: Array.from({ length: 65 }, (_, n) => entry('v' + n)) },
    'huge list': { dataSource: Array(20000).fill(1) },
    duplicate: withEntry(entry('甲')), 'different text': withEntry(entry('乙', { text: '丙' })),
    'different i18n text': withEntry(entry('乙', { text: { zh_CN: '丙', type: 'i18n' } })),
    'English text only': withEntry(entry('乙', { text: { en_US: '乙' } })), 'empty text': withEntry(entry('乙', { text: '' })),
    'broken JSON text': withEntry(entry('乙', { text: '{broken' })),
    'number value': withEntry(entry('1', { value: 1 })), 'no value': withEntry({ text: '乙' }), 'empty value': withEntry(entry('')),
    'padded value': withEntry(entry('乙 ')), 'long value': withEntry(entry('x'.repeat(129))), 'line break': withEntry(entry('乙\n丙')),
    'invisible character': withEntry(entry('乙\u200b丙')), 'lone surrogate': withEntry(entry('乙\ud800')),
    'plain string entry': withEntry('乙'), 'null entry': withEntry(null), 'array entry': withEntry(['乙']),
    disabled: withEntry(entry('乙', { disable: true })), 'odd disabled flag': withEntry(entry('乙', { disable: 'false' })),
    'other disabled flag': withEntry(entry('乙', { disabled: true })), hidden: withEntry(entry('乙', { hidden: true })), 'unknown flag': withEntry(entry('乙', { visible: false })),
    'search configuration': { dataSource: list, searchConfig: { type: 'JSExpression', value: 'synthetic' } },
    'server filter': { dataSource: list, filterLocal: false }, 'remote flag': { dataSource: list, remote: true },
    'linked list': { dataSource: list, dataSourceLinkage: 'synthetic' }, 'other source': { dataSource: list, defaultDataSource: { complexType: 'formula' } },
    ...Object.fromEntries(['dataSourceId', 'data_source_id', 'remoteMethod', 'linkage', 'relatedField', 'searchApi', 'asyncLoad', 'requestName', 'beforeFetch', 'optionUrl']
      .map(key => ['list source key ' + key, typedList(list, { [key]: 'synthetic' })])),
    'other source type': typedList(list, { dataSourceType: 'remote' }), 'unknown source type': typedList(list, { dataSourceType: { value: 'custom' } }),
    'search address': typedList(list, { searchConfig: customSearch({ url: '/synthetic' }) }),
    'search expression address': typedList(list, { searchConfig: customSearch({ url: { type: 'JSExpression', value: 'synthetic' } }) }),
    'search without address key': typedList(list, { searchConfig: { dataType: 'jsonp' } }),
    'unknown search setting': typedList(list, { searchConfig: customSearch({ api: 'synthetic' }) }),
    ...Object.fromEntries(Object.entries({ 'formula source': { complexType: 'formula' }, 'source without type': { complexType: undefined },
      'source address': { url: '/synthetic' }, 'source search address': { searchConfig: { type: 'JSONP', url: '/synthetic' } },
      'formula text': { formula: 'synthetic' }, 'formula data': { formula: { data: ['synthetic'], event: {} } },
      'formula event': { formula: { data: [], event: { onChange: ['synthetic'] } } }, 'unknown source setting': { api: 'synthetic' },
      'another list': { options: [entry('甲'), entry('丙')] }, 'shorter list': { options: [entry('甲')] }, 'no source list': { options: [] },
    }).map(([name, extra]) => [name, typedList(list, { defaultDataSource: customSource(list, extra) })])),
  }
  const fields = await readOptions(Object.values(cases).map(props => ({ props })))
  Object.keys(cases).forEach((name, n) => assert.equal(Object.hasOwn(fields[n], 'options'), false, name))
})

test('only an editable top-level choice control carries options, and only in the typed schema', async () => {
  const props = { dataSource: [entry('甲')] }
  const fields = await readOptions([{ componentName: 'TextField', props }, { behavior: 'READONLY', props }, { behavior: undefined, props },
    { parentId: 'tableField_a', props }, { props }])
  assert.deepEqual(fields.map(field => Object.hasOwn(field, 'options')), [false, false, false, false, true])
  const h = harness(() => Response.json({ result: [{ fieldId: 'a', componentName: 'SelectField', props }] }))
  const untyped = await h.probe.probeForm(credentials(), form(), { signal: signal() })
  assert.equal(Object.hasOwn(untyped.form.fields[0], 'options'), false)
})

test('typed fields exclude a flattened child even if it precedes its table; ordinary layout children do not exclude main fields', async () => {
  const field = fieldId => ({ fieldId, componentName: 'NumberField', behavior: 'NORMAL' })
  const result = [field('duplicate'), field('ordinary'),
    { fieldId: 'layout', componentName: 'Layout', children: JSON.stringify([field('ordinary')]) },
    { fieldId: 'table', componentName: 'TableField', children: JSON.stringify([{ componentName: 'Group', children: [field('duplicate')] }]) },
  ]
  const h = harness(() => Response.json({ success: true, result }))
  const read = await h.probe.probeForm(credentials(), form(), { signal: signal(), schema: 'formFields' })
  assert.equal(read.form.outcome, 'ok')
  assert.deepEqual(read.form.fields.map(item => item.fieldId), ['ordinary', 'layout', 'table'])
  assert.equal(read.form.fields[0].componentName, 'NumberField')
})

test('a failed or malformed typed response never falls back, and a DingTalk business rejection keeps its upstream code', async () => {
  const code = 'invalidParameter.parameter.accessKeyNotMatch'
  for (const [reply, expected] of [
    [{ success: false, code, result: sample() }, rejected('invalid_request', 200, code)],
    [{ success: false, result: sample() }, malformed('upstream_unsuccessful')],
    [{ result: sample() }, malformed('success_type')],
    [{ success: true, result: [{ componentName: 'TableField', children: 'opaque' }, ...sample()] }, malformed('subtable_children')],
    [{ success: true, result: [{ componentName: 'TableField', children: Array(257).fill({}) }] }, malformed('field_limit')],
  ]) {
    const h = harness(() => Response.json(reply))
    assert.deepEqual(await h.probe.probeForm(credentials(), form(), { signal: signal(), schema: 'formFields' }), expected)
    assert.equal(h.calls.length, 2)
  }
  const h = harness(() => { throw new Error('unexpected fetch') })
  await assert.rejects(h.probe.probeForm(credentials(), form(), { signal: signal(), schema: 'unknown' }), YidaConnectionProbeError)
  assert.equal(h.calls.length, 0)
})

test('mixed definitions skip unaddressable layout nodes and keep the parent of a declared child', async () => {
  const root = { fieldId: 'textField_a', componentName: 'TextField' }
  const child = { fieldId: 'numberField_b', componentName: 'NumberField', parentId: 'tableField_a' }
  const layout = { componentName: 'Layout', id: 'layoutId', fieldName: 'displayName', children: [{ ...child, parentId: '' }] }
  const h = harness(() => Response.json({ result: [layout, child, { fieldId: null }, root, { fieldId: '' }] }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
  assert.deepEqual(result.form, { outcome: 'ok', fields: [
    { ...child, label: '' }, { ...root, parentId: null, label: '' },
  ] })
})

test('a nonempty list with no addressable fields cannot produce a successful field read', async () => {
  for (const [rows, reason] of [
    [[{ id: 'notFieldId', fieldName: 'notFieldId', componentName: 'TextField' }, { fieldId: null }, { fieldId: '' }], 'field_id_missing'],
    [[{ componentName: 'Layout' }, { fieldId: 'child_a', componentName: 'TextField', parentId: 'unsupported.parent' }], 'parent_type'],
  ]) {
    const h = harness(() => Response.json({ result: rows }))
    const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
    assert.deepEqual(result, malformed(reason))
  }
})

test('any non-2xx, redirect, malformed, oversized or unexpected definitions answer is upstream_rejected with a closed rejection', async () => {
  const samples = [
    [() => new Response('{"code":"Forbidden.AccessDenied"}', { status: 403 }), rejected('permission_denied', 403, 'Forbidden.AccessDenied')],
    [() => new Response('{}', { status: 400 }), rejected('invalid_request', 400)],
    [() => new Response('{}', { status: 500 }), rejected('server_error', 500)],
    [() => new Response('<html>synthetic proxy page</html>', { status: 200 }), malformed('invalid_json')],
    [() => new Response('{"result":{}}', { status: 200 }), malformed('result_type')],
    [() => new Response('{"data":[]}', { status: 200 }), malformed('result_missing')],
    [() => new Response(definitions([{ fieldId: 'bad id', componentName: 'TextField' }]), { status: 200 }), malformed('field_id_invalid')],
    [() => new Response(definitions([{ fieldId: 'textField_a', componentName: '' }]), { status: 200 }), malformed('component_type')],
    [() => Response.json({ result: [{ fieldId: 'A', componentName: '文本\u200b组件' }] }), malformed('component_type')],
    [() => Response.json({ result: [{ fieldId: 'A', componentName: 'TextField', parentId: 42 }] }), malformed('parent_type')],
    [() => new Response(definitions([{ fieldId: 'textField_a', componentName: 'TextField' }, { fieldId: 'textField_a', componentName: 'TextField' }]), { status: 200 }), malformed('duplicate_field_id')],
    [() => new Response(definitions(Array.from({ length: 257 }, (_v, index) => ({ fieldId: `textField_${index}`, componentName: 'TextField' }))), { status: 200 }), malformed('field_limit')],
    [() => new Response('{}', { status: 200, headers: { 'content-length': String(256 * 1024 + 1) } }), rejected('unexpected_response', 200)],
    [() => new Response('x'.repeat(256 * 1024 + 1), { status: 200 }), rejected('unexpected_response', 200)],
    [() => new Response(new Uint8Array([0xff, 0xfe, 0x7b]), { status: 200 }), rejected('unexpected_response', 200)],
  ]
  for (const [index, [respond, expected]] of samples.entries()) {
    const h = harness(respond)
    const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
    assert.deepEqual(JSON.parse(JSON.stringify(result)), expected, `sample ${index}`)
    assert.equal(Object.isFrozen(result.form.rejection), true, `sample ${index}`)
    assert.equal(h.calls.length, 2, `sample ${index}`)
  }
})

// Issue #7062: the DingTalk answers a field read most often meets, as synthetic bodies. Only the code identifiers
// and the HTTP status survive; the message, request id and any other body text never reach the host.
test('issue #7062: DingTalk error codes classify the rejection; the message and request id are dropped', async () => {
  const MESSAGE = 'synthetic-upstream-message-SENTINEL'
  const REQUEST_ID = 'synthetic-request-id-SENTINEL'
  const body = (fields) => JSON.stringify({ ...fields, message: MESSAGE, requestid: REQUEST_ID, errmsg: MESSAGE })
  const samples = [
    [403, { code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied' },
      rejected('permission_denied', 403, 'Forbidden.AccessDenied.AccessTokenPermissionDenied')],
    [400, { code: 'Forbidden.AccessDenied.AccessTokenPermissionDenied' },
      rejected('permission_denied', 400, 'Forbidden.AccessDenied.AccessTokenPermissionDenied')],
    [401, { code: 'InvalidAuthentication' }, rejected('auth_failed', 401, 'InvalidAuthentication')],
    [429, { code: 'Throttling.Api' }, rejected('throttled', 429, 'Throttling.Api')],
    [400, { code: 'Throttling.User' }, rejected('throttled', 400, 'Throttling.User')],
    [404, { code: 'resource.not.found' }, rejected('not_found', 404, 'resource.not.found')],
    [400, { code: 'InvalidParameter.SystemToken' }, rejected('invalid_request', 400, 'InvalidParameter.SystemToken')],
    [400, { code: 'MissingParameter' }, rejected('invalid_request', 400, 'MissingParameter')],
    [400, { errcode: 60011, sub_code: 'user.no.permission' }, rejected('permission_denied', 400, '60011', 'user.no.permission')],
    [400, { errorCode: 'NoPermission' }, rejected('permission_denied', 400, 'NoPermission')],
    [200, { success: false, errorCode: 'FORM_NOT_EXIST' }, rejected('not_found', 200, 'FORM_NOT_EXIST')],
    [503, { code: 'ServiceUnavailable' }, rejected('server_error', 503, 'ServiceUnavailable')],
    [200, { code: 'accessKeyNotMatch' }, rejected('invalid_request', 200, 'accessKeyNotMatch')],
    [400, { subCode: 'accessKeyNotMatch' }, rejected('invalid_request', 400, null, 'accessKeyNotMatch')],
    [200, { code: 'invalidParameter.parameter.accessKeyNotMatch' },
      rejected('invalid_request', 200, 'invalidParameter.parameter.accessKeyNotMatch')],
    [400, { code: 'UnknownVendorError', subcode: 'OTHER' }, rejected('invalid_request', 400)],
    [400, { code: 'has space', subcode: 'x'.repeat(97) }, rejected('invalid_request', 400)],
    [400, { code: { nested: 'Forbidden' }, errcode: 1.5 }, rejected('invalid_request', 400)],
  ]
  for (const [index, [status, fields, expected]] of samples.entries()) {
    const h = harness(() => new Response(body(fields), { status }))
    const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
    assert.deepEqual(JSON.parse(JSON.stringify(result)), expected, `sample ${index}`)
    const text = JSON.stringify(result)
    for (const secret of [MESSAGE, REQUEST_ID, TOKEN, 'synthetic-system-token', 'synthetic-user', 'synthetic-form-key', 'synthetic-form-secret']) {
      assert.equal(text.includes(secret), false, `sample ${index}`)
    }
  }
})

test('issue #7062: a code that carries a private value of the call is dropped', async () => {
  for (const code of ['synthetic-system-token', 'bad.synthetic-user.code', `x.${TOKEN}`, 'APP_SYNTHETIC01.missing', 'synthetic-form-key']) {
    const h = harness(() => new Response(JSON.stringify({ code: 'Forbidden.AccessDenied', subcode: code }), { status: 403 }))
    const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
    assert.deepEqual(JSON.parse(JSON.stringify(result)), rejected('permission_denied', 403, 'Forbidden.AccessDenied'), code)
  }
})

test('issue #7062: an oversized or unreadable error body still reports its HTTP status, without a code', async () => {
  const samples = [
    () => new Response('{"code":"Forbidden.AccessDenied"}', { status: 403, headers: { 'content-length': String(16 * 1024 + 1) } }),
    () => new Response(JSON.stringify({ code: 'Forbidden.AccessDenied', pad: 'x'.repeat(16 * 1024) }), { status: 403 }),
    () => new Response(new Uint8Array([0xff, 0xfe, 0x7b]), { status: 403 }),
    () => new Response(null, { status: 403 }),
  ]
  for (const [index, respond] of samples.entries()) {
    const h = harness(respond)
    const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
    assert.deepEqual(JSON.parse(JSON.stringify(result)), rejected('permission_denied', 403), `sample ${index}`)
  }
})

test('issue #7062: an error body that drops mid-read stays unreachable; an abort mid-read stays a timeout', async () => {
  const broken = () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('socket closed')) } }), { status: 403 })
  let h = harness(broken)
  assert.deepEqual(JSON.parse(JSON.stringify(await h.probe.probeForm(credentials(), form(), { signal: signal() }))),
    { outcome: 'ok', form: { outcome: 'unreachable' } })
  const control = new AbortController()
  h = harness(() => new Response(new ReadableStream({ pull(controller) { control.abort(); controller.error(new DOMException('aborted', 'AbortError')) } }), { status: 403 }))
  assert.deepEqual(JSON.parse(JSON.stringify(await h.probe.probeForm(credentials(), form(), { signal: control.signal }))),
    { outcome: 'ok', form: { outcome: 'timeout' } })
})

test('a definitions fetch that cannot connect is unreachable; the pair itself stays ok', async () => {
  const h = harness(() => { throw new TypeError('fetch failed') })
  assert.deepEqual(JSON.parse(JSON.stringify(await h.probe.probeForm(credentials(), form(), { signal: signal() }))),
    { outcome: 'ok', form: { outcome: 'unreachable' } })
})

test('an abort during the definitions read is a form timeout, not a lost pair', async () => {
  const control = new AbortController()
  const h = harness((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    control.abort()
  }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: control.signal })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { outcome: 'ok', form: { outcome: 'timeout' } })
})

test('blank or odd labels become empty text; the field still counts', async () => {
  const h = harness(() => new Response(definitions([
    { fieldId: 'textField_a', componentName: 'TextField', label: 42 },
    { fieldId: 'textField_b', componentName: 'TextField', label: 'line\nbreak' },
    { fieldId: 'textField_c', componentName: 'TextField', label: 'x'.repeat(257) },
    { fieldId: 'textField_d', componentName: 'TextField', label: { en_US: 'English only' }, parentId: 'tableField_p' },
  ]), { status: 200 }))
  const result = await h.probe.probeForm(credentials(), form(), { signal: signal() })
  assert.deepEqual(result.form.fields.map((field) => [field.label, field.parentId]),
    [['', null], ['', null], ['', null], ['English only', 'tableField_p']])
})

test('invalid form identifiers or private values never reach fetch', async () => {
  const bad = [
    { ...form(), appType: 'APP/../x' },
    { ...form(), formUuid: '' },
    { ...form(), formUuid: 'FORM?x=1' },
    { ...form(), systemToken: ' padded' },
    { ...form(), systemToken: 'zero​width' },
    { ...form(), userId: 'x'.repeat(129) },
    { ...form(), extra: 'x' },
    { appType: 'APP_A', formUuid: 'FORM-A', systemToken: 'synthetic' },
  ]
  for (const [index, target] of bad.entries()) {
    const h = harness(() => new Response(definitions(sample())))
    await assert.rejects(h.probe.probeForm(credentials(), target, { signal: signal() }), (error) => error instanceof YidaConnectionProbeError
      && error.code === 'YIDA_CONNECTION_PROBE_UNAVAILABLE', `sample ${index}`)
    assert.equal(h.calls.length, 0, `sample ${index}`)
  }
})

test('caller abort before the exchange is a cancellation and nothing is fetched', async () => {
  const aborted = new AbortController(); aborted.abort()
  const h = harness(() => new Response(definitions(sample())))
  await assert.rejects(h.probe.probeForm(credentials(), form(), { signal: aborted.signal }), { code: 'YIDA_CONNECTION_PROBE_CANCELLED' })
  assert.equal(h.calls.length, 0)
})
