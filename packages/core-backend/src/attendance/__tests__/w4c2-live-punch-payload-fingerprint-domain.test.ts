/**
 * W4C-2 Gate D2 (#4556 / #4844) — the live-punch payload fingerprint's domain separator is pinned
 * BY BYTES, and its digest is pinned against an INDEPENDENT oracle.
 *
 * WHY THIS EXISTS. The domain string ends in a NUL. It was originally written as a RAW 0x00 byte in
 * the `.ts` source, which made `file(1)` classify the module as `data` and `grep`/`rg` treat it as
 * binary and skip it **silently** — a real hazard, because the repo's own DML and SELECT-inventory
 * collectors are source-TEXT scanners, so a module that reads as binary can drop out of an audit
 * without anything failing. The fix rewrote it as the escape `\u0000`.
 *
 * That fix is only safe if the RUNTIME string is unchanged, and "I believe an escape equals the raw
 * byte" is exactly the kind of claim that should be measured rather than asserted. So:
 *
 *  - the code-unit assertions below pin the domain's exact content and length, including that the
 *    terminator is `\u0000` and that it is the ONLY NUL; and
 *  - the digest assertion pins `sha256(domain + fixture)` against a value computed OUTSIDE this
 *    codebase (`python3 -c "import hashlib; hashlib.sha256(...)"` over the same literal bytes), so
 *    it cannot be back-fitted from whatever the implementation happens to produce.
 *
 * If a future edit changes the domain at all — a different escape, a dropped terminator, a renamed
 * version tag — the digest moves and this file reds. Every persisted `payloadFingerprint` and every
 * retry-idempotency comparison depends on that digest staying put.
 *
 * No-DB, no fixtures: this runs in the ungated `src/attendance/__tests__` set.
 */
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ATTENDANCE_W4C2_LIVE_PUNCH_PAYLOAD_FINGERPRINT_DOMAIN_V1,
  mapLivePunchEvidenceRowsV1,
} from '../w4c2-live-scheduled-boundary'

describe('W4C-2 Gate D2 — live-punch payload fingerprint domain', () => {
  const DOMAIN = ATTENDANCE_W4C2_LIVE_PUNCH_PAYLOAD_FINGERPRINT_DOMAIN_V1

  it('is the exact byte sequence the raw-NUL literal encoded — escape and raw byte are the same runtime string', () => {
    // Built here from a JS escape, i.e. independently of how the source spells it.
    const expected = 'metasheet2:attendance:w4c2:live-punch-authoritative-payload:v1' + '\u0000'
    expect(DOMAIN).toBe(expected)
    expect(DOMAIN.length).toBe(63)
    expect(DOMAIN.charCodeAt(DOMAIN.length - 1)).toBe(0)
    // Exactly ONE NUL, and it terminates the string — not a stray one mid-domain.
    expect(DOMAIN.split('\u0000').length - 1).toBe(1)
    expect(DOMAIN.slice(0, -1)).toBe('metasheet2:attendance:w4c2:live-punch-authoritative-payload:v1')
    // UTF-8 encodes to the same length (the domain is pure ASCII plus the NUL), so the bytes fed
    // to the hash are exactly the code units asserted above.
    expect(Buffer.byteLength(DOMAIN, 'utf8')).toBe(63)
  })

  it('produces the digest an INDEPENDENT oracle computes for the same input — the fingerprint has not moved', () => {
    // Oracle: python3 -c "import hashlib; print(hashlib.sha256(
    //   ('metasheet2:attendance:w4c2:live-punch-authoritative-payload:v1\\x00' + '{\"probe\":1}')
    //   .encode('utf8')).hexdigest())"
    const ORACLE_DIGEST = '001b7ab4169abc3193d96c1535d9bf4f8599b26a1f86d581ba1bcbdf82f63fd4'
    const digest = crypto.createHash('sha256').update(DOMAIN + '{"probe":1}', 'utf8').digest('hex')
    expect(digest).toBe(ORACLE_DIGEST)
  })

  it('the source file spells the NUL as an escape, so static text scanners do not skip this module', () => {
    // The property the escape exists for, asserted directly rather than trusted: a raw 0x00 in the
    // source is what made `file(1)` report `data` and made grep/rg bail out.
    const fs = require('node:fs') as typeof import('node:fs')
    const path = require('node:path') as typeof import('node:path')
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'w4c2-live-scheduled-boundary.ts'),
    )
    expect(source.includes(0x00)).toBe(false)
  })
})

/**
 * W4 live punch evidence: an approval's `adjustment` audit row is not a punch.
 *
 * When a missed-punch, correction, leave or overtime request is finally approved, the plugin writes
 * one `attendance_events` row with `event_type = 'adjustment'`, `source = 'request'` and
 * `occurred_at` = the approval time. That row is an audit record. The decision trace reads it on
 * its own, and the W4 design lock admits only `attendance_event`, `outdoor_approval` and `import`
 * as `kind: 'punch'` sources. The old mapping turned every row that was not `check_out` into a
 * `check_in`, so each approval added a check-in at the approval time.
 *
 * There are two lines of defence, and each one has its own test here:
 *  - the row mapper drops any row whose `event_type` is not exactly `check_in` / `check_out`;
 *  - the evidence SELECT keeps only those two event types.
 * The real-DB leg in `attendance-w4c2-d2-live-punch-authoritative.db.test.ts` checks both together.
 */
describe('W4C-2 live punch evidence — approval adjustment audit rows are not punches', () => {
  const row = (id: unknown, eventType: unknown, occurredAt: unknown, source: unknown): Record<string, unknown> => ({
    id,
    event_type: eventType,
    occurred_at: occurredAt,
    source,
  })

  it('drops an approval adjustment/request audit row instead of recording it as a check-in', () => {
    const evidence = mapLivePunchEvidenceRowsV1([
      row('evt-in', 'check_in', '2026-05-04T01:05:00.000Z', 'mobile'),
      row('evt-adjustment', 'adjustment', '2026-05-04T06:00:00.000Z', 'request'),
      row('evt-out', 'check_out', '2026-05-04T10:00:00.000Z', 'mobile'),
    ])
    expect(evidence.map((entry) => entry.ref)).toEqual(['evt-in', 'evt-out'])
    expect(evidence.filter((entry) => 'direction' in entry && entry.direction === 'check_in')).toHaveLength(1)
  })

  it('maps check_in and check_out rows to their own direction as punch evidence, in row order, with a UTC instant', () => {
    expect(
      mapLivePunchEvidenceRowsV1([
        row(101, 'check_in', new Date('2026-05-04T01:05:00.000Z'), 'mobile'),
        row('evt-out', 'check_out', '2026-05-04T18:00:00+08:00', 'web'),
      ]),
    ).toEqual([
      { kind: 'punch', ref: '101', direction: 'check_in', occurredAt: '2026-05-04T01:05:00.000Z', source: 'attendance_event' },
      { kind: 'punch', ref: 'evt-out', direction: 'check_out', occurredAt: '2026-05-04T10:00:00.000Z', source: 'attendance_event' },
    ])
  })

  it('keeps the outdoor_approval source on an approved outdoor punch, which is a real check_in/check_out row', () => {
    expect(
      mapLivePunchEvidenceRowsV1([
        row('evt-outdoor-in', 'check_in', '2026-05-04T01:00:00.000Z', 'outdoor_approval'),
        row('evt-outdoor-out', 'check_out', '2026-05-04T10:30:00.000Z', 'outdoor_approval'),
      ]),
    ).toEqual([
      { kind: 'punch', ref: 'evt-outdoor-in', direction: 'check_in', occurredAt: '2026-05-04T01:00:00.000Z', source: 'outdoor_approval' },
      { kind: 'punch', ref: 'evt-outdoor-out', direction: 'check_out', occurredAt: '2026-05-04T10:30:00.000Z', source: 'outdoor_approval' },
    ])
  })

  it('drops every event_type that is not exactly check_in or check_out (unknown, empty, null, missing, other case, padded)', () => {
    const evidence = mapLivePunchEvidenceRowsV1([
      row('evt-unknown', 'break_start', '2026-05-04T04:00:00.000Z', 'mobile'),
      row('evt-empty', '', '2026-05-04T04:01:00.000Z', 'mobile'),
      row('evt-null', null, '2026-05-04T04:02:00.000Z', 'mobile'),
      { id: 'evt-missing', occurred_at: '2026-05-04T04:03:00.000Z', source: 'mobile' },
      row('evt-upper', 'CHECK_IN', '2026-05-04T04:04:00.000Z', 'mobile'),
      row('evt-padded', ' check_out', '2026-05-04T04:05:00.000Z', 'mobile'),
      row('evt-kept', 'check_out', '2026-05-04T10:00:00.000Z', 'mobile'),
    ])
    expect(evidence.map((entry) => entry.ref)).toEqual(['evt-kept'])
  })

  it('the evidence SELECT itself keeps only check_in and check_out rows and hands them to the mapper', () => {
    const source = readFileSync(join(__dirname, '..', 'w4c2-live-scheduled-boundary.ts'), 'utf8').replace(/\r\n/g, '\n')
    const start = source.indexOf('async function loadLivePunchEvidence(')
    expect(start).toBeGreaterThan(-1)
    const end = source.indexOf('\n}\n', start)
    expect(end).toBeGreaterThan(start)
    const body = source.slice(start, end).replace(/\s+/g, ' ')
    expect(body).toContain(
      "FROM attendance_events WHERE user_id = $1 AND org_id = $2 AND work_date = $3 AND event_type IN ('check_in', 'check_out') ORDER BY occurred_at, id",
    )
    expect(body).toContain('return mapLivePunchEvidenceRowsV1(result.rows)')
  })
})
