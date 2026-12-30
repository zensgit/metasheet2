/**
 * Egress-coverage guard — the field-read-gate arc's §3 forward-defense (tracker
 * `docs/development/multitable-field-read-gate-tracker-20260602.md` §3 Layer-3).
 *
 * WHAT THIS IS: a **change gate**, not a gating proof. It snapshots every call-site of the record-data
 * egress/mask helpers across `src/` (count per file × helper) against the GOLDEN below. A new (or removed)
 * call-site changes the count → this test goes RED → the author MUST consciously: route the new egress
 * through the layer-2 ∧ layer-3 `allowedFieldIds` composite, add a real-DB locking test in
 * `plugin-tests.yml`, update the tracker §2, then update the GOLDEN. So a new ungated egress cannot land
 * silently — it trips review by construction.
 *
 * WHAT THIS IS **NOT** (documented gaps — do NOT read a green here as "egress is gated"):
 *   1. It does NOT verify gating. The mask helpers take a `Set<string>`; whether the set is actually
 *      layer-2 ∧ layer-3 (vs a layer-2-only leak) is a by-VALUE property no static scan can check —
 *      that is proven only by each channel's **real-DB locking test** (§2 of the tracker). (The compile-time
 *      `AllowedFieldIds` branded type would close this; deferred to its own design-lock + refactor PR.)
 *   2. It only tracks the known egress HELPERS. A handler that ships raw `record.data` WITHOUT one of these
 *      helpers (e.g. `res.json({ data: row.data })`) is invisible here — that residual stays on the §3
 *      manual re-scan trigger. (A noisy raw-`.data` scan was deliberately not built.)
 */
import { describe, expect, test } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '../../src')

// The record-data egress/mask helpers: they produce or mask record cell values on the wire.
const EGRESS_HELPERS = [
  'filterRecordDataByFieldIds',
  'loadRecordSummaries',
  'buildLinkSummaries',
  'serializeLinkSummaryMap',
  'filterRecordFieldSummaryMap',
  'filterSingleRecordFieldSummaryMap',
] as const

/**
 * GOLDEN: the registered record-data egress surface — { src-relative file → { helper → call-site count } }.
 * To change it you MUST have routed the new egress through `allowedFieldIds` + added a locking test (see
 * header). Seeded from the first run; update deliberately, never to silence a red without doing the above.
 */
const GOLDEN: Record<string, Partial<Record<(typeof EGRESS_HELPERS)[number], number>>> = {
  // Subscription webhook body: each value map is filtered over loadReadableRecordFieldIdsForAccess
  // (loadAllowedFieldIds layer-2 ∧ layer-3 → maskStoredRecordFieldIds with the database-read access).
  // Real-DB locking tests: tests/integration/multitable-webhook-scoping-realdb.test.ts M2 (field_permissions
  // hidden field absent from body and stored row), M16 (definition-hidden), M14 (formula taint), M10 (re-mask
  // before a retry).
  'multitable/webhook-delivery-authority.ts': {
    filterRecordDataByFieldIds: 1,
  },
  'multitable/record-write-service.ts': {
    filterRecordDataByFieldIds: 3,
    buildLinkSummaries: 1,
    serializeLinkSummaryMap: 1,
    filterRecordFieldSummaryMap: 2,
  },
  'routes/univer-meta.ts': {
    // 14 = +1 for the duplicate / clone record create-echo (design 2026-06-16): POST
    // /records/:recordId/duplicate. The echo is routed through the SAME layer-2 ∧ layer-3 `allowedFieldIds`
    // composite as POST /records (securityFieldPermissions.visible ∧ maskStoredRecordFieldIds →
    // filterRecordDataByFieldIds). The COPY decision additionally applies a write-mask
    // (deriveFieldPermissions allowCreateOnly) so read/write-denied fields never reach storage; the real-DB
    // locking test is tests/integration/multitable-record-duplicate.test.ts (denied-field canary absent from
    // the NEW row's unmasked stored data).
    // 15 = +1 for the #15 recycle-bin trash list (GET /sheets/:sheetId/trash). listDeletedRecords returns
    // raw stored data, so the handler re-derives the actor's allowed set (computeAllowedFieldIds layer-2∧3 →
    // maskStoredRecordFieldIds) and masks each trashed record via filterRecordDataByFieldIds — mirroring the
    // live read/history path. Real-DB canary: the field-mask redaction case in
    // tests/integration/multitable-record-recycle-bin.test.ts (field_permissions.visible=false absent from trash data).
    // 16 = +1 for the 人工补充行 create echo (ADR adr-stock-prep-manual-rows-20261030 §3.2/§3.3): createManualSupplementRow,
    // shared by POST /sheets/:sheetId/manual-rows and POST /records/:recordId/manual-copy, masks the echo through the
    // SAME layer-2 ∧ layer-3 composite as POST /records (deriveFieldPermissions visible ∧ maskStoredRecordFieldIds →
    // filterRecordDataByFieldIds). Real-DB locking test: MR2-RD-01 in the manual-row block of
    // tests/integration/multitable-record-duplicate.test.ts (a field_permissions.visible=false column — the server-stamped
    // 项目号 — absent from the create echo while present in the stored row).
    // 17 = +1 for the 人工补充行 parent picker (ADR adr-stock-prep-manual-rows-20261030 §12.6): GET
    // /sheets/:sheetId/manual-rows/parent-options. Its read is a FIXED `data -> $n` projection of four columns, which this
    // guard cannot see on its own (gap 2 in the header), so the route is made visible here on purpose: the column ids it
    // hands the statement are NULL outside the actor's layer-2 ∧ layer-3 read set (computeAllowedFieldIds →
    // maskStoredRecordFieldIds — a NULL id is neither projected, matched by `q` nor counted), rows the row policy denies
    // are excluded inside the statement (loadDeniedRecordIds), and every returned entry is masked AGAIN with that same
    // set through filterRecordDataByFieldIds before the response. GET /records/:recordId/manual-parent-dependents adds no
    // call: it answers counts only. Real-DB locking tests: MR3-RD-08 (a field_permissions.visible=false column — 父组件名称,
    // then 图号 — absent from the items and not matchable by `q`) and MR3-RD-09 (a row-level-denied row neither listed
    // nor counted), manual-row block of tests/integration/multitable-record-duplicate.test.ts.
    // 18 = assistant GET /view procurement and BOM projection. The row loop masks raw data first.
    // resolveProcurementFieldBindings only binds IDs in the taint-masked read set. The final projection
    // narrows that set again. business-assistant-view-realdb.test.ts checks a denied field's ID and
    // value plus a denied row under session auth in the zero-skip business-assistant-realdb.yml lane.
    // 19 includes single PATCH realtime formula values, bounded by the readable set from
    // buildRecordPatchContext used by bulk writes and by the fields at the write. Covered by
    // the final case in tests/integration/multitable-write-echo-field-mask.test.ts.
    // 20 = +1 for the manual row copy preview. buildManualRowCopyData intersects the
    // taint-masked read set with the create-write permissions and copy whitelist.
    // The final projection only keeps dialog fields. The manual copy preview case in
    // multitable-record-duplicate.test.ts locks the field and record denials.
    // 21 = PATCH /records/:recordId/manual-fields masks the linked children's parent pair with
    // buildRecordPatchContext's readableEchoFieldIds. The stable parent edits case in
    // multitable-record-duplicate.test.ts checks a hidden field and a row-level denial.
    filterRecordDataByFieldIds: 21,
    loadRecordSummaries: 3,
    // 6 = +2 for the 2a filter-by-link materialization in GET /view and loadDashboardSourceRows. These two
    // call-sites are FILTER-INTERNAL: buildLinkSummaries computes the permission-filtered display set used
    // ONLY by the link filter predicate (evaluateLinkFilterCondition) and is then DISCARDED — it is never
    // serialized to the response, so it adds no NEW wire-egress channel. The permission discipline is
    // buildLinkSummaries' own (denied foreign ids excluded, field-mask display auto-pick, cross-base gate),
    // so a hidden link can neither match a value op nor leak its display. Locking test:
    // tests/integration/multitable-filter-by-link-view.test.ts (denied-link non-leak + isEmpty
    // permission-invariant + admin-bypass/flag-OFF canaries).
    // 7 = +1 for the view-filtered EXPORT (export-xlsx, view row-filter parity): when a filtered view's
    // filter references a LINK field, export-xlsx materializes the same permission-filtered display set to
    // evaluate evaluateLinkFilterCondition over the loaded rows, then DISCARDS it (it is never serialized —
    // the export cells come from the single filterRecordDataByFieldIds(record.data, fieldIds) projection,
    // independent of this filter). Identical filter-internal/discarded pattern as GET /view,
    // so it adds no NEW wire-egress channel; the denied-link non-leak is already locked by
    // multitable-filter-by-link-view.test.ts, and the export parity case is in
    // tests/integration/multitable-export-allrows-maskroute-realdb.test.ts.
    // 8 adds link titles to the shared export projection, after row denial and column selection.
    // Both paths are covered by multitable-lookup-foreign-field-mask-export.test.ts and
    // multitable-permmatrix-b4-g7-export-subset-read-realdb.test.ts.
    buildLinkSummaries: 8,
    serializeLinkSummaryMap: 1,
    // 3 = linkSummaries + attachmentSummaries + native person (人员) personSummaries (design
    // 2026-06-16). The personSummaries egress is routed through the SAME layer-2 ∧ layer-3
    // `allowedFieldIds` composite as linkSummaries — `filterRecordFieldSummaryMap(serializePersonSummaryMap(...), allowedFieldIds)`.
    filterRecordFieldSummaryMap: 3,
    // 6 = +1 for the single-record GET native person personSummaries channel (design 2026-06-16),
    // routed through the same single-record layer-2∧3 `allowedFieldIds` composite as its linkSummaries.
    filterSingleRecordFieldSummaryMap: 6,
  },
}

function listTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      out.push(...listTsFiles(full))
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts')
    ) {
      out.push(full)
    }
  }
  return out
}

// Count CALL-sites of a helper in a file (exclude its `function`/`async function` definition; interface
// members `name: (` and generic defs `name<T>(` already don't match `name(`). Returns line numbers.
// Comment lines are skipped: the gate tracks real egress call-sites, so a prose mention of `helper(` inside
// a JSDoc/`//` comment (e.g. the §2a.3 chokepoint doc citing `filterRecordDataByFieldIds(...)`) must NOT
// inflate the count — that would let a future real ungated call-site hide under a phantom comment slot.
const COMMENT_LINE_RE = /^\s*(\/\/|\*|\/\*)/
function callSiteLines(content: string, helper: string): number[] {
  const callRe = new RegExp(`\\b${helper}\\s*\\(`)
  const defRe = new RegExp(`\\bfunction\\s+${helper}\\b`)
  const lines: number[] = []
  content.split('\n').forEach((line, i) => {
    if (COMMENT_LINE_RE.test(line)) return
    if (callRe.test(line) && !defRe.test(line)) lines.push(i + 1)
  })
  return lines
}

describe('multitable record-data egress-coverage guard (change gate, see header)', () => {
  test('the record-data egress surface matches the registered GOLDEN', () => {
    const actual: Record<string, Record<string, number>> = {}
    const lineIndex: Record<string, Record<string, number[]>> = {}
    for (const file of listTsFiles(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join('/')
      const content = fs.readFileSync(file, 'utf8')
      for (const helper of EGRESS_HELPERS) {
        const lines = callSiteLines(content, helper)
        if (lines.length > 0) {
          ;(actual[rel] ??= {})[helper] = lines.length
          ;(lineIndex[rel] ??= {})[helper] = lines
        }
      }
    }

    // Build a human diff vs GOLDEN.
    const diffs: string[] = []
    const files = new Set([...Object.keys(GOLDEN), ...Object.keys(actual)])
    for (const file of [...files].sort()) {
      const exp = (GOLDEN as Record<string, Record<string, number>>)[file] ?? {}
      const act = actual[file] ?? {}
      const helpers = new Set([...Object.keys(exp), ...Object.keys(act)])
      for (const helper of [...helpers].sort()) {
        const e = exp[helper] ?? 0
        const a = act[helper] ?? 0
        if (e !== a) {
          const where = lineIndex[file]?.[helper]?.length ? ` (now at ${file}:${lineIndex[file][helper].join(`, ${file}:`)})` : ''
          diffs.push(`  ${file} → ${helper}: registered ${e}, found ${a}${where}`)
        }
      }
    }

    if (diffs.length > 0) {
      throw new Error(
        'Record-data egress surface changed — this is the field-read-gate §3 change gate.\n' +
          diffs.join('\n') +
          '\n\nIf you ADDED a record-data egress: route it through the layer-2 ∧ layer-3 `allowedFieldIds`\n' +
          'composite (computeAllowedFieldIds / loadAllowedFieldIds), add a real-DB locking test in\n' +
          'plugin-tests.yml asserting a denied-field canary is absent, update the tracker §2, THEN update\n' +
          'GOLDEN in this file. If you removed/refactored: confirm no channel lost its mask, then update GOLDEN.\n' +
          'This guard does NOT verify the set is actually layer-2∧3 (by-value) — the locking tests do.',
      )
    }

    expect(actual).toEqual(
      Object.fromEntries(Object.entries(GOLDEN).map(([f, h]) => [f, Object.fromEntries(Object.entries(h).filter(([, v]) => v && v > 0))])),
    )
  })
})
