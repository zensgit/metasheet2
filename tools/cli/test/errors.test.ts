import { describe, expect, it } from 'vitest'
import { ExitCode, exitCodeForCliError, exitCodeForHttp } from '../src/core/errors.js'
import { stripControlCharacters, writeJson, writeLine } from '../src/core/output.js'

describe('exit codes', () => {
  it('maps named business results before the HTTP status', () => {
    expect(exitCodeForCliError('LEDGER_NOT_READY')).toBe(ExitCode.conflict)
    expect(exitCodeForHttp(200, 'LEDGER_NOT_READY')).toBe(6)
    expect(exitCodeForHttp(409, 'authentication_changed')).toBe(3)
    expect(exitCodeForHttp(403, 'ORG_MISMATCH')).toBe(4)
  })

  it('maps the remaining HTTP statuses', () => {
    expect(exitCodeForHttp(400)).toBe(2)
    expect(exitCodeForHttp(422)).toBe(2)
    expect(exitCodeForHttp(401)).toBe(3)
    expect(exitCodeForHttp(403)).toBe(4)
    expect(exitCodeForHttp(404)).toBe(5)
    expect(exitCodeForHttp(409)).toBe(6)
    expect(exitCodeForHttp(413)).toBe(6)
    expect(exitCodeForHttp(429)).toBe(7)
    expect(exitCodeForHttp(503)).toBe(7)
    expect(exitCodeForHttp(200)).toBe(1)
  })
})

describe('output', () => {
  it('writes one JSON object and strips control characters from text', () => {
    let json = ''
    let text = ''
    writeJson({ write: (chunk) => { json += chunk } }, { ok: true, data: { pending: 2 } })
    writeLine({ write: (chunk) => { text += chunk } }, '备料\u0007填写')
    expect(json).toBe('{"ok":true,"data":{"pending":2}}\n')
    expect(text).toBe('备料填写\n')
    expect(stripControlCharacters('a\u001b[31mb')).toBe('a[31mb')
  })
})
