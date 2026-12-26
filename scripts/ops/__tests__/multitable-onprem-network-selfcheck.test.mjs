// Contract tests for the on-prem network / gateway self-check (issue #6868).
//
// The two scripts under test ship in the on-prem package and are run by an operator inside the
// customer's LAN, so the contract is the OPERATOR-VISIBLE behaviour: one line per check, a
// pasteable SUMMARY line, and an exit code. Both are exercised end to end against a local HTTP
// fixture (fixtures/multitable-onprem-network-selfcheck/server.cjs) that plays a healthy server
// and the customer's gateway as reported on #6868; nothing here needs a deployment, a database or
// a network.
//
// The property the review on #6868 asked for explicitly: an unauthenticated request that gets the
// server's own 401 JSON is a PASS (it reached the server, it was not reset), and no run ever
// prints the base URL, host, port or token. "The server's own" is proven by X-Request-ID: each
// request sends a fresh id and only an exact echo counts, so a WAF's JSON block page does not pass.
// Without a token check 5 cannot reach the JSON 404 (the JWT gate answers 401 first): WARN.
// With a token check 5 passes only on HTTP 404 + the echoed X-Request-ID + a compact JSON body
// with error.code NOT_FOUND (#7087 review), and every run ends with a SIGNOFF line that is PASS
// only when the run had a token and checks 1-5 each printed PASS: fail=0 is not a sign-off.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const bashScript = path.join(repoRoot, 'scripts/ops/multitable-onprem-network-selfcheck.sh')
const psScript = path.join(repoRoot, 'scripts/ops/multitable-onprem-network-selfcheck.ps1')
const fixtureServer = path.join(repoRoot, 'scripts/ops/fixtures/multitable-onprem-network-selfcheck/server.cjs')

const TOKEN = 'fixture-token-not-a-real-credential'
const TOKEN_ENV = 'MULTITABLE_SELFCHECK_TOKEN'

// Windows PowerShell 5.1 has no --version: ask the shell itself, which works for both hosts.
function shellAvailable(candidate) {
  const probe = spawnSync(candidate, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], { encoding: 'utf8' })
  return probe.status === 0 && /\d+\.\d+/.test(probe.stdout ?? '')
}

// Each runner exercises ONE shell entry point exactly as an operator would launch it.
const runners = [
  {
    name: 'bash',
    available: spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0,
    skipReason: 'bash is not on PATH',
    // null base URL = "launch with no arguments", the usage-error path.
    argv: (baseUrl) => ['bash', baseUrl === null ? [bashScript] : [bashScript, '--base-url', baseUrl]],
  },
  {
    name: 'pwsh-7',
    available: shellAvailable('pwsh'),
    skipReason: 'pwsh is not on PATH',
    argv: (baseUrl) => ['pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, ...(baseUrl === null ? [] : [baseUrl])]],
  },
  {
    name: 'windows-powershell-5.1',
    available: process.platform === 'win32' && shellAvailable('powershell.exe'),
    skipReason: 'Windows PowerShell 5.1 is exercised on win32 only (that is the package target)',
    argv: (baseUrl) => ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, ...(baseUrl === null ? [] : [baseUrl])]],
  },
]

/**
 * Start the fixture in `mode`, wait for its port line, and hand the base URL to `fn`.
 * The fixture exits when its stdin closes, so the pipe is always ended.
 * `host: '::1'` listens on the IPv6 loopback; if that is unavailable, `fn` gets
 * `{ baseUrl: null, listenError }` and decides what it can still prove.
 */
async function withFixture(mode, fn, { host = '127.0.0.1' } = {}) {
  const child = spawn(process.execPath, [fixtureServer], {
    env: { ...process.env, SELFCHECK_FIXTURE_MODE: mode, SELFCHECK_FIXTURE_HOST: host },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  // A fixture that could not listen has already exited: ending its stdin must not throw.
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })
  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fixture (${mode}) did not report a port: ${stderr}`)), 15000)
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (!stdout.includes('\n')) return
        clearTimeout(timer)
        resolve(JSON.parse(stdout.split('\n')[0]))
      })
      child.on('exit', (code) => {
        if (stdout.includes('\n')) return
        clearTimeout(timer)
        reject(new Error(`fixture (${mode}) exited early with code ${code}: ${stderr}`))
      })
    })
    if (ready.error) return await fn({ baseUrl: null, listenError: ready.code })
    const hostPart = host.includes(':') ? `[${host}]` : host
    return await fn({ baseUrl: `http://${hostPart}:${ready.port}` })
  } finally {
    child.stdin.end()
    child.kill()
  }
}

function baseEnv(token) {
  // Minimal RHEL-family installs have no `cmp` (diffutils). An exported bash function shadows it with
  // "command not found", so every bash run here proves the script does not need it.
  const env = { ...process.env, 'BASH_FUNC_cmp%%': '() { return 127; }' }
  if (token === null) {
    delete env[TOKEN_ENV]
  } else {
    env[TOKEN_ENV] = token
  }
  return env
}

function runSelfCheck(runner, baseUrl, { token = TOKEN, extraArgs = [] } = {}) {
  const [file, args] = runner.argv(baseUrl)
  const result = spawnSync(file, [...args, ...extraArgs], {
    cwd: repoRoot,
    env: baseEnv(token),
    encoding: 'utf8',
    timeout: 120000,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function checkLines(stdout) {
  return stdout
    .split(/\r?\n/)
    .filter((line) => /^(PASS|FAIL|SKIP|WARN) \d+ /.test(line))
    .map((line) => {
      const match = line.match(/^(PASS|FAIL|SKIP|WARN) (\d+) (\S+) status=(\d+) (.*)$/)
      assert.ok(match, `check line is not in the documented shape: ${line}`)
      return { verdict: match[1], id: Number(match[2]), name: match[3], status: Number(match[4]), reason: match[5] }
    })
}

function lineFor(lines, id) {
  const line = lines.find((entry) => entry.id === id)
  assert.ok(line, `check ${id} did not print a line`)
  return line
}

/** The HINT item number printed on the line right after check `id`'s line (null when none). */
function hintAfter(stdout, id) {
  const outputLines = stdout.split(/\r?\n/)
  const index = outputLines.findIndex((line) => new RegExp(`^(PASS|FAIL|WARN|SKIP) ${id} `).test(line))
  assert.ok(index > -1, `check ${id} did not print a line`)
  const match = (outputLines[index + 1] ?? '').match(/^HINT item (\d+) /)
  return match ? match[1] : null
}

function summaryOf(stdout) {
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('SUMMARY '))
  assert.ok(line, 'the run must end with a SUMMARY line')
  const fields = Object.fromEntries(line.replace('SUMMARY ', '').split(' ').map((pair) => {
    const [key, value] = pair.split('=')
    return [key, Number(value)]
  }))
  assert.deepEqual(Object.keys(fields).sort(), ['exit', 'fail', 'pass', 'skip', 'warn'])
  return fields
}

/** The SIGNOFF line, which must be the last line of every run (after SUMMARY). */
function signoffOf(stdout) {
  const outputLines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '')
  const last = outputLines[outputLines.length - 1] ?? ''
  assert.match(last, /^SIGNOFF checks1-5=(PASS auth=token|NOT_MET auth=(anonymous|token) not_pass=(none|[1-5](,[1-5])*))$/, `the run must end with a SIGNOFF line, got: ${last}`)
  assert.ok(outputLines[outputLines.length - 2]?.startsWith('SUMMARY '), 'SIGNOFF comes right after SUMMARY')
  return last
}

/** Values-free: no address of any kind, no host, no port, no token. */
function assertNoSecrets(output, { baseUrl, token = TOKEN }) {
  assert.ok(!output.includes(baseUrl), 'the base URL must not be printed')
  assert.ok(!output.includes('127.0.0.1'), 'the host must not be printed')
  assert.ok(!output.includes('localhost'), 'the host must not be printed')
  assert.ok(!output.includes('::1'), 'the host must not be printed')
  assert.ok(!output.includes(token), 'the token must not be printed')
  assert.ok(!/https?:\/\//.test(output), 'no address of any kind may be printed')
  const port = baseUrl.match(/:(\d+)$/)[1]
  assert.ok(!new RegExp(`:${port}\\b`).test(output), 'the port must not be printed')
}

function assertExitCode(result, expected, label) {
  assert.equal(
    result.status,
    expected,
    `${label}: exit ${result.status}, expected ${expected}\n--stdout--\n${result.stdout}\n--stderr--\n${result.stderr}`,
  )
}

for (const runner of runners) {
  const options = runner.available ? {} : { skip: runner.skipReason }

  test(`${runner.name}: a healthy server passes every check and exits 0`, options, async () => {
    await withFixture('healthy', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 0, `${runner.name} healthy`)
      // Fixed order: health first, then each transport, then the error envelope, then the
      // optional business path, and the request-id census last because it reads their responses.
      assert.deepEqual(lines.map((line) => line.id), [0, 1, 2, 3, 4, 5, 7, 6])
      for (const line of lines) {
        assert.equal(line.verdict, 'PASS', `check ${line.id} must PASS on a healthy server: ${line.reason}`)
      }
      assert.equal(lineFor(lines, 5).reason, 'error_envelope_NOT_FOUND_404', 'with a token the reserved path answers the JSON 404')
      for (const id of [1, 2, 3, 4]) {
        assert.match(lineFor(lines, id).reason, /reached_server/, `check ${id} passes only on the echoed X-Request-ID`)
      }
      assert.equal(lineFor(lines, 1).status, 200)
      const summary = summaryOf(result.stdout)
      assert.equal(summary.fail, 0)
      assert.equal(summary.exit, 0)
      assert.equal(summary.pass, lines.length)
      assert.ok(!result.stdout.includes('FAIL '), 'a healthy run prints no FAIL line')
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=PASS auth=token')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: a gateway that resets DELETE and script/SQL bodies and rewrites errors fails 1-5 and exits 1`, options, async () => {
    await withFixture('gateway', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} gateway`)
      // Health still gets through in this scenario, so the run cannot blame "nothing works".
      assert.equal(lineFor(lines, 0).verdict, 'PASS')
      for (const id of [1, 2, 3, 4, 5]) {
        assert.equal(lineFor(lines, id).verdict, 'FAIL', `check ${id} must FAIL behind the gateway`)
      }
      // A reset arrives as "no HTTP response"; a rewritten envelope as NUL or a non-JSON type.
      for (const id of [1, 2, 3, 4]) {
        assert.match(lineFor(lines, id).reason, /no_response|body_contains_nul/)
      }
      assert.match(lineFor(lines, 5).reason, /content_type_not_json|body_contains_nul|body_padded/)
      const hints = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('HINT item '))
      assert.ok(hints.length >= 5, 'each FAIL needs a HINT line')
      for (const hint of hints) {
        assert.match(hint, /multitable-windows-onprem-easy-start-20260319\.md section 9a/)
      }
      // The HINT right after a FAIL names the docs item to raise: a reset DELETE is the method rule
      // (1), a reset script/SQL body the content rule (2), a rewritten error body on a method probe
      // or on the error envelope the error-page rule (3).
      assert.equal(hintAfter(result.stdout, 1), '1')
      assert.equal(hintAfter(result.stdout, 2), '2')
      assert.equal(hintAfter(result.stdout, 3), '2')
      assert.equal(hintAfter(result.stdout, 4), '3', 'PATCH arrived but its error body was rewritten: the error-page rule')
      assert.equal(hintAfter(result.stdout, 5), '3')
      const summary = summaryOf(result.stdout)
      assert.equal(summary.fail, 5)
      assert.equal(summary.exit, 1)
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=1,2,3,4,5')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: without a token the server's 401 JSON passes 1-4, check 5 is WARN (404 not exercised), check 7 SKIP`, options, async () => {
    await withFixture('healthy', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl, { token: null })
      const lines = checkLines(result.stdout)
      assertExitCode(result, 0, `${runner.name} anonymous`)
      for (const id of [1, 2, 3, 4]) {
        assert.equal(lineFor(lines, id).verdict, 'PASS', `check ${id} must PASS on the server's own 401 JSON`)
        assert.equal(lineFor(lines, id).status, 401, 'the observed status is the server 401')
      }
      // The JWT gate answers before routing: the JSON 404 the field gateway rewrote is never
      // produced without a token, so check 5 cannot accept item 3 on its own.
      const check5 = lineFor(lines, 5)
      assert.equal(check5.verdict, 'WARN')
      assert.equal(check5.status, 401)
      assert.equal(check5.reason, '404_not_exercised_without_token')
      assert.equal(hintAfter(result.stdout, 5), '3')
      assert.match(result.stdout, /^NOTE check 5 did not exercise the JSON 404: full acceptance of section 9a item 3 needs a run with MULTITABLE_SELFCHECK_TOKEN set\.$/m)
      assert.equal(lineFor(lines, 7).verdict, 'SKIP')
      const summary = summaryOf(result.stdout)
      assert.equal(summary.fail, 0)
      assert.equal(summary.warn, 1)
      assert.equal(summary.skip, 1)
      assert.equal(summary.exit, 0)
      assert.match(result.stdout, /auth=anonymous/)
      // fail=0 and exit 0, but an anonymous run never signs off: check 5 is a WARN.
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=anonymous not_pass=5')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: a WAF JSON block page with its own X-Request-ID fails 1-3 as another hop`, options, async () => {
    await withFixture('wafjson', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} wafjson`)
      assert.equal(lineFor(lines, 0).verdict, 'PASS')
      for (const id of [1, 2, 3]) {
        assert.equal(lineFor(lines, id).verdict, 'FAIL', `check ${id}: JSON 403 from the WAF is not the server`)
        assert.equal(lineFor(lines, id).status, 403)
        assert.equal(lineFor(lines, id).reason, 'answered_by_other_hop_request_id_mismatch')
      }
      // Method probe -> method rule; body probes -> content-inspection rule.
      assert.equal(hintAfter(result.stdout, 1), '1')
      assert.equal(hintAfter(result.stdout, 2), '2')
      assert.equal(hintAfter(result.stdout, 3), '2')
      assert.equal(lineFor(lines, 4).verdict, 'PASS', 'PATCH is not blocked by this WAF')
      assert.equal(lineFor(lines, 5).verdict, 'PASS')
      assert.equal(lineFor(lines, 6).reason, 'x_request_id_present_but_rewritten')
      const summary = summaryOf(result.stdout)
      assert.equal(summary.fail, 3)
      assert.equal(summary.exit, 1)
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=1,2,3')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  // The delivery checklist used to sign off on fail=0. This scenario is why it no longer does: a
  // WAF JSON block page without X-Request-ID leaves checks 1-3 at WARN, the run still ends fail=0 /
  // exit 0, and only the SIGNOFF line (checks 1-5 each PASS, with a token) says "not accepted".
  test(`${runner.name}: a WAF JSON block page without X-Request-ID is a WARN on 1-3 and fail=0, but SIGNOFF is NOT_MET`, options, async () => {
    await withFixture('wafjsonnoid', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 0, `${runner.name} wafjsonnoid`)
      for (const id of [1, 2, 3]) {
        assert.equal(lineFor(lines, id).verdict, 'WARN', `check ${id}: JSON without an id cannot prove the server answered`)
        assert.equal(lineFor(lines, id).reason, 'reached_json_without_request_id')
        assert.equal(hintAfter(result.stdout, id), '5')
      }
      assert.equal(lineFor(lines, 4).verdict, 'PASS')
      assert.equal(lineFor(lines, 5).verdict, 'PASS')
      const summary = summaryOf(result.stdout)
      assert.equal(summary.fail, 0)
      assert.equal(summary.exit, 0)
      assert.equal(summary.warn, 4, 'checks 1-3 plus the request-id census')
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=1,2,3', 'fail=0 is not a sign-off')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: a WAF HTML block page on the script/SQL bodies points at item 2, not item 3`, options, async () => {
    await withFixture('wafhtml', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} wafhtml`)
      for (const id of [2, 3]) {
        assert.equal(lineFor(lines, id).verdict, 'FAIL')
        assert.equal(lineFor(lines, id).reason, 'body_not_json')
        assert.equal(hintAfter(result.stdout, id), '2', 'a block page on a body probe is content inspection')
      }
    })
  })

  test(`${runner.name}: a redirect on health stops the run with a rerun hint instead of misleading FAILs`, options, async () => {
    await withFixture('redirect', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} redirect`)
      const check0 = lineFor(lines, 0)
      assert.equal(check0.verdict, 'FAIL')
      assert.equal(check0.status, 301)
      assert.equal(check0.reason, 'redirect_status_301')
      const outputLines = result.stdout.split(/\r?\n/)
      const index = outputLines.findIndex((line) => line.startsWith('FAIL 0 '))
      assert.match(outputLines[index + 1], /^HINT redirect -> .*Rerun with the address the browser ends up on/)
      for (const id of [1, 2, 3, 4, 5, 6, 7]) {
        assert.equal(lineFor(lines, id).verdict, 'SKIP')
        assert.equal(lineFor(lines, id).reason, 'skipped_base_url_redirects')
      }
      const summary = summaryOf(result.stdout)
      assert.deepEqual(summary, { pass: 0, fail: 1, warn: 0, skip: 7, exit: 1 })
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=1,2,3,4,5')
      // The Location header is never followed or echoed.
      assert.ok(!result.stdout.includes('fixture.invalid'), 'the redirect target must not be printed')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: self-test accepts the bracketed IPv6 loopback [::1]`, options, async () => {
    await withFixture('healthy', ({ baseUrl, listenError }) => {
      // Without IPv6 on this host, still prove the URL is accepted: a closed port is a run (exit 1),
      // a refused base URL would be a usage error (exit 2).
      const url = baseUrl ?? 'http://[::1]:9'
      const result = runSelfCheck(runner, url, { extraArgs: ['--selftest'] })
      assert.notEqual(result.status, 2, `[::1] must not be refused as non-loopback (listen: ${listenError ?? 'ok'})\n${result.stderr}`)
      assert.ok(!/loopback/.test(result.stderr), 'no loopback refusal')
      assert.match(result.stdout, /mode=selftest/)
      summaryOf(result.stdout)
      if (baseUrl) {
        assertExitCode(result, 0, `${runner.name} [::1] selftest`)
        assert.equal(summaryOf(result.stdout).pass, 8)
        assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=PASS auth=token')
        assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
      }
    }, { host: '::1' })
  })

  test(`${runner.name}: when nothing gets through, health fails and the run says the results are unreliable`, options, async () => {
    await withFixture('noserver', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} noserver`)
      assert.equal(lineFor(lines, 0).verdict, 'FAIL')
      assert.match(result.stdout, /NOTE check 0 received no response at all/)
      assert.equal(summaryOf(result.stdout).exit, 1)
    })
  })

  test(`${runner.name}: a NUL-padded HTML health page fails check 0`, options, async () => {
    await withFixture('htmlpad', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} htmlpad`)
      assert.equal(lineFor(lines, 0).verdict, 'FAIL')
      assert.match(lineFor(lines, 0).reason, /body_contains_nul|body_not_json/)
    })
  })

  test(`${runner.name}: a missing X-Request-ID is a WARN on 1-4 and 6, and fails the token check 5`, options, async () => {
    await withFixture('noheader', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} noheader`)
      assert.equal(lineFor(lines, 6).verdict, 'WARN')
      assert.equal(lineFor(lines, 0).verdict, 'PASS')
      // JSON with no id cannot be attributed to the server: 1-4 WARN with the item 5 hint.
      for (const id of [1, 2, 3, 4]) {
        assert.equal(lineFor(lines, id).verdict, 'WARN')
        assert.equal(lineFor(lines, id).reason, 'reached_json_without_request_id')
        assert.equal(hintAfter(result.stdout, id), '5')
      }
      // With a token check 5 accepts only the server's own 404: an unattributable one is a FAIL.
      assert.equal(lineFor(lines, 5).verdict, 'FAIL')
      assert.equal(lineFor(lines, 5).reason, 'request_id_missing')
      assert.equal(hintAfter(result.stdout, 5), '3')
      const summary = summaryOf(result.stdout)
      assert.equal(summary.fail, 1)
      assert.equal(summary.warn, 5)
      assert.equal(summary.exit, 1)
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=1,2,3,4,5')
    })
  })

  // #7087 review: with a token check 5 used to PASS on the NOT_FOUND code alone. Each rewrite below
  // was reported as a false PASS in all three shells; each must now FAIL check 5 (item 3) while
  // checks 0-4 stay PASS, so the FAIL is attributable to the error envelope alone.
  function assertCheck5RewriteFails(result, label, { status, reason }) {
    const lines = checkLines(result.stdout)
    assertExitCode(result, 1, label)
    for (const id of [0, 1, 2, 3, 4]) {
      assert.equal(lineFor(lines, id).verdict, 'PASS', `${label}: check ${id} is untouched by the rewrite`)
    }
    const check5 = lineFor(lines, 5)
    assert.equal(check5.verdict, 'FAIL', `${label}: check 5 must not PASS (${check5.reason})`)
    assert.equal(check5.status, status)
    assert.equal(check5.reason, reason)
    assert.equal(hintAfter(result.stdout, 5), '3')
    const summary = summaryOf(result.stdout)
    assert.equal(summary.fail, 1)
    assert.equal(summary.exit, 1)
    assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=5')
    return lines
  }

  test(`${runner.name}: with a token, a NOT_FOUND body on HTTP 200 fails check 5`, options, async () => {
    await withFixture('envelope200', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      assertCheck5RewriteFails(result, `${runner.name} envelope200`, { status: 200, reason: 'unexpected_status_200' })
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: with a token, a 404 carrying a replaced X-Request-ID fails check 5 as another hop`, options, async () => {
    await withFixture('envelopeid', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl)
      const lines = assertCheck5RewriteFails(result, `${runner.name} envelopeid`, { status: 404, reason: 'answered_by_other_hop_request_id_mismatch' })
      assert.match(result.stdout, /^HINT item 3 -> .*another hop answered instead of the server\)$/m)
      assert.equal(lineFor(lines, 6).reason, 'x_request_id_present_but_rewritten')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
    })
  })

  test(`${runner.name}: with a token, a padded or re-serialized 404 body fails check 5 (compact JSON only)`, options, async () => {
    // 20 trailing spaces (the reported rewrite), line breaks + indentation, one space between
    // tokens. The healthy run proves a space INSIDE a string value ("API route not found") passes.
    for (const mode of ['envelopepad', 'envelopepretty', 'envelopespace']) {
      await withFixture(mode, ({ baseUrl }) => {
        const result = runSelfCheck(runner, baseUrl)
        assertCheck5RewriteFails(result, `${runner.name} ${mode}`, { status: 404, reason: 'body_not_compact_json' })
        assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
      })
    }
  })

  test(`${runner.name}: with a token, a top-level-only code or invalid JSON fails check 5 (the whole envelope is checked)`, options, async () => {
    for (const mode of ['envelopetoplevel', 'envelopeinvalid']) {
      await withFixture(mode, ({ baseUrl }) => {
        const result = runSelfCheck(runner, baseUrl)
        assertCheck5RewriteFails(result, `${runner.name} ${mode}`, { status: 404, reason: 'body_not_error_envelope' })
        assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
      })
    }
  })

  test(`${runner.name}: with a token, broken UTF-8 or a different message fails check 5 (exact server bytes only)`, options, async () => {
    for (const [mode, reason] of [['envelopeutf8', 'body_not_ascii'], ['envelopemessage', 'body_not_server_404']]) {
      await withFixture(mode, ({ baseUrl }) => {
        const result = runSelfCheck(runner, baseUrl)
        assertCheck5RewriteFails(result, `${runner.name} ${mode}`, { status: 404, reason })
        assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl })
      })
    }
  })

  test(`${runner.name}: a rejected token fails check 5 instead of warning, and does not ask for a token`, options, async () => {
    const rejected = 'fixture-token-the-server-rejects'
    await withFixture('healthy', ({ baseUrl }) => {
      const result = runSelfCheck(runner, baseUrl, { token: rejected })
      const lines = checkLines(result.stdout)
      assertExitCode(result, 1, `${runner.name} rejected token`)
      for (const id of [1, 2, 3, 4]) {
        assert.equal(lineFor(lines, id).verdict, 'PASS', `check ${id}: the server's own 401 still proves the transport`)
      }
      const check5 = lineFor(lines, 5)
      assert.equal(check5.verdict, 'FAIL')
      assert.equal(check5.status, 401)
      assert.equal(check5.reason, '404_not_exercised_token_rejected')
      assert.equal(hintAfter(result.stdout, 5), '3')
      assert.match(result.stdout, /^HINT item 3 -> .*rerun with a valid session token\)$/m)
      assert.ok(!/^NOTE check 5 /m.test(result.stdout), 'the "set the token" NOTE is for anonymous runs only')
      assert.equal(lineFor(lines, 7).verdict, 'FAIL')
      assert.equal(signoffOf(result.stdout), 'SIGNOFF checks1-5=NOT_MET auth=token not_pass=5')
      assertNoSecrets(`${result.stdout}${result.stderr}`, { baseUrl, token: rejected })
    })
  })

  test(`${runner.name}: usage errors exit 2, refuse a non-loopback -SelfTest, and print no SUMMARY`, options, () => {
    const missing = runSelfCheck(runner, null, { token: null })
    assertExitCode(missing, 2, `${runner.name} no arguments`)
    assert.match(missing.stderr, /base-url is required|BaseUrl is required/i)
    assert.ok(!/SUMMARY/.test(missing.stdout), 'a usage error is not a run, so it prints no SUMMARY')

    const nonLoopback = runSelfCheck(runner, 'http://example.invalid', { token: null, extraArgs: ['--selftest'] })
    assertExitCode(nonLoopback, 2, `${runner.name} --selftest on a non-loopback URL`)
    assert.match(nonLoopback.stderr, /loopback/)

    const withPath = runSelfCheck(runner, 'http://example.invalid/app', { token: null })
    assertExitCode(withPath, 2, `${runner.name} base URL with a path`)
  })
}

// The packaged copies must be the ones under test: a package that ships an older script is a
// silent regression, so the lists and the bundle are pinned here too.
test('the package build and verifier both ship the bash and PowerShell self-check', () => {
  const buildList = fs.readFileSync(path.join(repoRoot, 'scripts/ops/multitable-onprem-package-build.sh'), 'utf8').replace(/\r\n/g, '\n')
  const verifyList = fs.readFileSync(path.join(repoRoot, 'scripts/ops/multitable-onprem-package-verify.sh'), 'utf8').replace(/\r\n/g, '\n')
  for (const relativePath of [
    'scripts/ops/multitable-onprem-network-selfcheck.sh',
    'scripts/ops/multitable-onprem-network-selfcheck.ps1',
  ]) {
    assert.ok(buildList.includes(`"${relativePath}"`), `the package build list must carry ${relativePath}`)
    assert.ok(verifyList.includes(`"${relativePath}"`), `the package verifier must require ${relativePath}`)
    assert.ok(fs.existsSync(path.join(repoRoot, relativePath)), `${relativePath} must exist`)
  }
})

test('the delivery bundle carries both self-check scripts next to the other operator helpers', () => {
  const bundle = fs.readFileSync(path.join(repoRoot, 'scripts/ops/multitable-onprem-delivery-bundle.mjs'), 'utf8')
  for (const name of ['multitable-onprem-network-selfcheck.sh', 'multitable-onprem-network-selfcheck.ps1']) {
    assert.ok(bundle.includes(name), `the delivery bundle must copy ${name} into ops/`)
  }
})

// #7087 review: the delivery checklist used to sign off on `fail=0`, which a JSON block page
// without X-Request-ID satisfies (checks 1-3 WARN). Pin the replacement rule in both documents: a
// token run on each path, checks 1-5 each PASS, the SIGNOFF line, and the full output as evidence.
test('the delivery checklist and section 9b sign off on checks 1-5 each PASS with a token, not on fail=0', () => {
  const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8').replace(/\r\n/g, '\n')
  const checklist = read('docs/deployment/multitable-onprem-customer-delivery-checklist-20260319.md')
  const easyStart = read('docs/deployment/multitable-windows-onprem-easy-start-20260319.md')
  const signoffLine = 'SIGNOFF checks1-5=PASS auth=token'

  const signOff = checklist.slice(checklist.indexOf('Network / gateway sign-off'), checklist.indexOf('Default operator evidence'))
  assert.ok(signOff.length > 0, 'the checklist keeps its network / gateway sign-off block')
  assert.ok(!/shows `fail=0` in its `SUMMARY` line/.test(signOff), 'fail=0 in SUMMARY is no longer the sign-off condition')
  assert.ok(!/Attach both `SUMMARY` lines/.test(signOff), 'the SUMMARY line alone is no longer the evidence')
  assert.match(signOff, /customer LAN path/)
  assert.match(signOff, /server \/ direct path/)
  assert.equal(signOff.split(signoffLine).length - 1, 2, 'both the LAN and the server run must end in the SIGNOFF PASS line')
  assert.match(signOff, /with\s+`MULTITABLE_SELFCHECK_TOKEN` set/)
  assert.match(signOff, /checks 1, 2, 3, 4 and 5\s+individually/)
  assert.match(signOff, /even when `SUMMARY` shows `fail=0`/)
  assert.match(signOff, /\*\*full output\*\*/)
  assert.match(signOff, /not only the `SUMMARY` line/)

  const section9b = easyStart.slice(easyStart.indexOf('### 9b)'), easyStart.indexOf('## 9) Open the app'))
  assert.ok(section9b.includes(signoffLine), 'section 9b documents the SIGNOFF PASS line')
  assert.match(section9b, /\*\*`fail=0` is not a sign-off\*\*/)
  assert.match(section9b, /\*\*Padding rule:\*\*/)
  assert.match(section9b, /answered_by_other_hop_request_id_mismatch/)
  assert.match(section9b, /body_not_compact_json/)
})

// Neither script may depend on Node: the whole point of the rewrite is that a customer Windows
// terminal without Node can run it.
test('neither self-check script shells out to node', () => {
  for (const file of [bashScript, psScript]) {
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(!/\bnode(\.exe)?\b/.test(text.replace(/multitable-onprem-network-selfcheck\.\w+/g, '')), `${path.basename(file)} must not call node`)
  }
})

// Windows PowerShell 5.1 reads a BOM-less .ps1 as the ANSI code page: one non-ASCII byte lands as
// mojibake inside a string literal, the parser stops there, and the symptom is "my parameters were
// ignored" rather than a parse error. Pin it.
test('the PowerShell self-check is pure ASCII so Windows PowerShell 5.1 can parse it', () => {
  const bytes = fs.readFileSync(psScript)
  assert.deepEqual(
    [...bytes].filter((byte) => byte > 0x7E || byte === 0),
    [],
    'the .ps1 must stay ASCII-only (Chinese belongs in the docs, not in the script)',
  )
})

test('the bash self-check keeps LF line endings and its shebang, as the packaged scripts do', () => {
  const text = fs.readFileSync(bashScript, 'latin1')
  assert.ok(!text.includes('\r\n'), 'a CRLF .sh fails on the Linux side of an on-prem install')
  assert.ok(text.startsWith('#!/usr/bin/env bash\n'), 'the script needs its shebang')
  assert.ok(text.includes('MULTITABLE_SELFCHECK_TOKEN'), 'the token comes from the documented environment variable')
  assert.ok(!/--token|--password/i.test(text), 'the token must never be a command-line argument')
})
