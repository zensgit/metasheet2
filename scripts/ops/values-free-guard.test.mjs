import assert from 'node:assert/strict'
import test from 'node:test'
import { compare, config, increases, main, scan } from './values-free-guard.mjs'

const rules = config()
const ip = (...parts) => parts.join('.')
const external = ip(23, 45, 67, 89)
const internal = ip(10, 42, 6, 7)
const digits = ['482', '506', '739', '152'].join('')
const literal = ['Mixed', 'case', '!', '87'].join('')
const assignment = value => ['db_password', '=', JSON.stringify(value)].join(' ')
const key = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ')
const check = (text, path = 'file.ts', options = rules) => scan(path, Buffer.from(text), options)

test('classifies IPv4 by octet and skips reserved, invalid and version forms', () => {
  const text = [external, internal, ip(172, 16, 0, 1), ip(172, 31, 0, 1), ip(192, 168, 1, 1), ip(172, 32, 1, 1)].join(' ')
  assert.equal(check(text).get('public-ipv4').count, 2)
  assert.equal(check(text).get('private-ipv4').count, 4)
  assert.equal(check([ip(127, 4, 1, 1), ip(192, 0, 2, 1), ip(198, 51, 100, 1), ip(203, 0, 113, 1),
    ip(0, 0, 0, 0), ip(300, 1, 1, 1), `v${external}`, `version: ${internal}`, `${external}.5`].join(' ')).size, 0)
})

test('quoted literals, personnel digits and key headers count separately without exposing values', () => {
  const text = ['intro', assignment(literal), `"userId": "${digits}"`, `staff_id=${digits.slice(2)}`, key].join('\n')
  assert.deepEqual(increases('file.ts', new Map(), check(text)), [
    'file.ts:2 password-literal 0 -> 1', 'file.ts:3 personnel-id 0 -> 2', 'file.ts:5 private-key 0 -> 1',
  ])
  for (const value of ['YOUR_PASSWORD', 'example', 'change-me', '<secret>', '${CONFIG}', '***', '']) {
    assert.equal(check(assignment(value)).size, 0)
  }
  assert.equal(check(`userId=${digits.slice(3)} password=variable`).size, 0)
})

test('numeric names redact digits, except migration timestamp prefixes', () => {
  const name = `docs/${digits}.md`
  assert.deepEqual(increases(name, new Map(), check('', name)), ['docs/[digits].md:1 numeric-filename 0 -> 1'])
  assert.equal(check('', `src/migrations/${digits}00_create.ts`).size, 0)
  assert.equal(check('', `src/migrations/${digits}00_${digits}.ts`).size, 1)
  assert.equal(check('', `${digits}/file.md`).size, 0)
})

test('large data uses byte threshold and only docs or root; binary text and cap are visible', () => {
  const data = Buffer.alloc(200 * 1024 + 1, 32)
  for (const name of ['docs/nested/file.json', 'file.csv', 'file.XLSX']) assert.ok(check(data, name).has('large-data'))
  assert.equal(check(data.subarray(1), 'file.csv').size, 0)
  assert.equal(check(data, 'src/file.json').size, 0)
  assert.ok(check('abc\0', 'file.md').has('binary-text'))
  assert.equal(check('abc\0', 'file.xlsx').size, 0)
  const capped = scan('docs/file.csv', null, rules, rules.maxBytes + 1)
  assert.ok(capped.has('size-cap'))
  assert.deepEqual(increases('docs/file.csv', capped, check(external, 'docs/file.csv')), [])
})

test('only reasoned exemptions suppress the specified rule, path or line', () => {
  const entry = { path: '**/tests/*.ts', rule: 'private-ipv4', reason: 'synthetic fixtures' }
  const options = config(rules, [entry])
  assert.throws(() => config(rules, [{ ...entry, reason: '  ' }]))
  assert.throws(() => config(rules, [{ ...entry, rule: 'unknown' }]))
  assert.deepEqual([...check(`${internal} ${external}`, 'src/tests/file.ts', options).keys()], ['public-ipv4'])
  assert.equal(check(internal, 'src/tests/nested/file.ts', options).size, 1)
  const text = `${internal} ${external} // values-free-ignore private-ipv4 -- fixture\n${internal} // values-free-ignore private-ipv4 -- `
  assert.deepEqual(check(text).get('private-ipv4'), { count: 1, line: 2 })
  assert.equal(check(text).get('public-ipv4').count, 1)
})

test('merge-base and raw NUL-delimited renames compare both blobs, escaping command syntax', () => {
  const path = `-new%\n::notice::${external}\r.ts`
  const oldText = `${internal}\n${external}`
  const run = (args, input) => {
    if (args[0] === 'merge-base') return 'ancestor\n'
    if (args[0] === 'diff') {
      for (const flag of ['-z', '-M', 'ancestor', 'tip']) assert.ok(args.includes(flag))
      return [':100644 100644 old new R080', 'old.ts', path, ''].join('\0')
    }
    assert.equal(input, 'old\nnew\n')
    const texts = [oldText, `${external}\n${internal}\n${external}`]
    if (args[1].startsWith('--batch-check')) return texts.map(text => `${text.length}\n`).join('')
    return Buffer.from(texts.map((text, index) => `${index ? 'new' : 'old'} blob ${text.length}\n${text}\n`).join(''))
  }
  assert.deepEqual(compare('base', 'tip', rules, run), ['-new%25%0A%3A%3Anotice%3A%3A[address]%0D.ts:1 public-ipv4 1 -> 2'])
  assert.deepEqual(increases(path, check(oldText), check(`${external}\n${internal}`)), [])
  assert.deepEqual(increases(path, check(oldText), check(internal)), [])
})

test('synthetic paths exempt only private addresses and password literals', () => {
  const text = [internal, assignment(literal), external, key, `userId=${digits}`].join('\n')
  for (const prefix of ['', 'src/nested/']) {
    for (const name of ['tests/sub/file.ts', '__tests__/file.ts', 'fixtures/file.ts', 'verification/file.ts', 'file.test.ts', 'file.spec.d.ts']) {
      assert.deepEqual([...check(text, prefix + name).keys()], ['public-ipv4', 'private-key', 'personnel-id'])
    }
    for (const name of ['contest.ts', 'file.test', 'file.spec.ts/file.ts', 'tests-extra/file.ts', 'fixture/file.ts']) {
      assert.equal(check(text, prefix + name).size, 5)
    }
  }
})

function capture(context, actions) {
  const original = process.env.GITHUB_ACTIONS
  context.after(() => {
    if (original === undefined) delete process.env.GITHUB_ACTIONS
    else process.env.GITHUB_ACTIONS = original
  })
  process.env.GITHUB_ACTIONS = actions
  const lines = []
  context.mock.method(console, 'log', line => lines.push(line))
  return lines
}

const report = { path: 'file.ts', line: 2, rule: 'private-ipv4', previous: 1, count: 3 }

test('Actions escapes file properties, omits masked names and totals even hidden findings', context => {
  const lines = capture(context, 'true')
  const reports = [
    { ...report, path: 'src/a,b=c%0A:\r\n::notice::x.ts' },
    { ...report, path: `${digits}.ts` },
    ...Array(9).fill(report),
    { ...report, rule: 'private-key' },
  ]
  assert.equal(main([], () => reports), 0)
  assert.equal(lines.length, 11)
  assert.equal(lines[0], '::warning file=src/a%2Cb=c%250A%3A%0D%0A%3A%3Anotice%3A%3Ax.ts,line=2,title=values-free-guard::private-ipv4 1 -> 3')
  assert.equal(lines[1], '::warning line=2,title=values-free-guard::private-ipv4 1 -> 3')
  assert.equal(lines[2], '::warning file=file.ts,line=2,title=values-free-guard::private-ipv4 1 -> 3')
  assert.equal(lines.at(-1), 'values-free-guard: private-ipv4=11 private-key=1')
})

test('plain output remains uncapped outside Actions and empty runs print one line everywhere', context => {
  const lines = capture(context, 'TRUE')
  assert.equal(main([], () => Array(11).fill(report)), 0)
  assert.deepEqual(lines, Array(11).fill('file.ts:2 private-ipv4 1 -> 3'))
  for (const value of ['false', 'true']) {
    process.env.GITHUB_ACTIONS = value
    lines.length = 0
    assert.equal(main([], () => []), 0)
    assert.deepEqual(lines, ['values-free-guard: no findings'])
  }
})

test('warn and enforce distinguish findings from missing revisions, bad JSON and Git errors', context => {
  const errors = context.mock.method(console, 'error', () => {})
  context.mock.method(console, 'log', () => {})
  const finding = () => [report]
  assert.equal(main([], finding), 0)
  assert.equal(main(['--mode', 'enforce'], finding), 1)
  assert.equal(main(['--mode', 'enforce'], () => []), 0)
  assert.equal(main([]), 2)
  assert.equal(main(['--base', '0'.repeat(40)]), 2)
  assert.equal(main([], () => JSON.parse('{')), 2)
  assert.equal(main([], () => { throw new Error(literal) }), 2)
  assert.equal(errors.mock.callCount(), 4)
  assert.ok(errors.mock.calls.every(call => !call.arguments.join('').includes(literal)))
})
