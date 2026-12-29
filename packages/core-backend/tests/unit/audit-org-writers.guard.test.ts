/**
 * Every statement that writes an audit row says whose row it is.
 *
 * No trigger fills the two audit tables, and they are no registered organization tables, so the shared census of insert
 * sites does not ask about them. This guard reads the same trees and the maintenance scripts for both, and it finds a
 * writer in two ways: the census reads the statement, and every other text that spells one of the tables without reading
 * from it is listed by name. A statement put together from pieces, or a table handed to a helper, is in the second list.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { literalTexts, SOURCE_EXTENSIONS } from '../helpers/authorization-input-scan'
import { CENSUS_ROOTS, insertCensus, type InsertSite } from '../org-isolation/insert-sites'
import { HAND_WRITTEN_INSERT_SITES } from '../org-isolation/manifests/insert-sites'

const root = path.resolve(__dirname, '../../../..')
const BACKEND = 'packages/core-backend/'
const tables = {
  audit_logs: { class: 'O-direct', owner: 'MO-H12', orgColumn: 'org_attribution' },
  operation_audit_logs: { class: 'O-direct', owner: 'MO-H12', orgColumn: 'org_attribution' },
} as const

const WRITERS = [
  'scripts/dingtalk-corp-backfill.ts applyReviewedBackfill',
  'src/admin/user-recycle.ts insertRescrubReceipt',
  'src/audit/AuditRepository.ts AuditRepository.createAuditLog',
  'src/auth/admin-login-grant-command.ts insertCommandAudit',
  'src/auth/dingtalk-identity-repair.ts audit',
  'src/directory/single-member-intake.ts claimDingTalkDirectoryMember',
  'src/guards/audit-integration.ts logSafetyOperation',
  'src/middleware/attendance-production.ts attendanceAuditMiddleware',
  'src/multitable/copy-sheet-service.ts copyInsideTransaction',
  'src/multitable/copy-sheet-service.ts copyInsideTransaction',
  'src/multitable/field-retype-convert-execute.ts writeAuditRow',
  'src/multitable/history-audit-grant-service.ts writeGrantAudit',
  'src/routes/admin-users.ts adminUsersRouter',
  'src/routes/automation.ts createAutomationRoutes',
  'src/routes/multitable-copy-sheet.ts auditRefusal',
  'src/routes/plm-workbench.ts persistPlmCollaborativeAuditEvent',
  'src/routes/univer-meta.ts resolveHistoryRevealActive',
  'src/services/elearning-grade-sharing.ts manageGradeMembers',
  'src/services/elearning-grade-workspace.ts openGradeTable',
  'src/services/elearning-gradebook.ts readElearningGradebook',
  'src/services/elearning-gradebook.ts readElearningGradebook',
]

/** Names no organization yet: whose a request of attendance is follows with the session organization of attendance. */
const UNATTRIBUTED = 'src/middleware/attendance-production.ts attendanceAuditMiddleware'

/** Texts that spell a table without reading from it and without being a writer above, with the word in front of it. */
const OTHER_MENTIONS = {
  // Asks for the partitions of the table by name.
  'scripts/org-isolation/audit-files-indexes.sql': ['', ''],
  // The label of the rows in the answer.
  'src/admin/authorization-operation-audit-feed.ts': [''],
  // Reads and scrubs both tables by name.
  'src/admin/user-recycle.ts': [''],
  // The parent of the partitions it creates, and a line of the log.
  'src/audit/AuditRepository.ts': ['', 'MONTH'],
  // A line of the log.
  'src/audit/operation-audit-retention.ts': [''],
  // Tables that a declared writer may touch besides its own.
  'src/rbac/authorization-input-writers.ts': [''],
}

/** Tables named as data, by the readiness checks and their generated specification; neither file sends a write. */
const DATA = [`${BACKEND}src/org/hard-rule-spec-generated.ts`, `${BACKEND}src/org/hard-rule-vectors.ts`]

/** What stands before a table that is read, defined or indexed. */
const NO_INSERT = new Set(['FROM', 'JOIN', 'OF', 'TABLE', 'ON'])

/** The word before each mention of an audit table in the texts of a file, except where no row can be added. */
function mentions(file: string, source: string): string[] {
  const texts = SOURCE_EXTENSIONS.has(path.posix.extname(file)) ? literalTexts(file, source) : [source]
  return texts.flatMap(text => [...text.matchAll(/(?<!\w)(?:operation_)?audit_logs(?!\w|"?\.)/gi)].map((match) => {
    const before = text.slice(0, match.index).replace(/(?:"?public"?\s*\.\s*)?"?$/i, '').trimEnd()
    return /\w+$/.exec(before)?.[0].toUpperCase() ?? ''
  })).filter(word => !NO_INSERT.has(word))
}

/** A column that gets no value, the default, or the value for rows from before the column says nothing. */
const attributed = (site: InsertSite): boolean => site.columns.includes('org_attribution')
  && !/[(,:]\s*['"`]legacy['"`]\s*[,)}]/i.test(site.text)

function scan(only?: { file: string; source: string }) {
  const overrides = only ? { [only.file]: only.source } : {}
  const census = insertCensus(root, tables, overrides, only && [only.file], [...CENSUS_ROOTS, `${BACKEND}scripts`])
  const sites = census.sites.filter(site => site.table !== '?')
  const others: Record<string, string[]> = {}
  for (const file of census.files) {
    const source = only?.source ?? readFileSync(path.join(root, file), 'utf8')
    if (!/audit_logs/i.test(source) || DATA.includes(file)) continue
    // An INSERT INTO that the census has read is accounted for there.
    let read = sites.filter(site => site.file === file && site.form === 'sql').length
    const rest = mentions(file, source).filter(word => word !== 'INTO' || read-- <= 0)
    if (rest.length > 0) others[file.replace(BACKEND, '')] = rest
  }
  return { sites, others, unreadable: census.sites.filter(site => site.table === '?' && !HAND_WRITTEN_INSERT_SITES[site.id]) }
}

const named = (site: InsertSite) => `${site.file.replace(BACKEND, '')} ${site.fn}`

describe('audit insert attribution', () => {
  it('knows every writer, and each of them names the attribution', () => {
    const { sites, others, unreadable } = scan()
    expect(sites.map(named)).toEqual(WRITERS)
    expect(sites.filter(site => !attributed(site)).map(named)).toEqual([UNATTRIBUTED])
    expect(others).toEqual(OTHER_MENTIONS)
    // Targets that nobody can read are pinned by the shared census. These two create synthetic rows elsewhere.
    expect(unreadable.map(named)).toEqual(['scripts/spike-b1b-mysql.ts main', 'scripts/spike-b1b-mysql.ts main'])
  })

  const file = `${BACKEND}src/audit/probe.ts`
  const probe = (lines: string[]) => scan({ file, source: lines.join('\n') })

  it.each([
    ['a quoted name with a comment', ['query(`INSERT /*x*/ INTO public."audit_logs" (action) VALUES ($1)`)']],
    ['no column list', ['query("INSERT INTO audit_logs SELECT * FROM others")']],
    ['a constant and the default', ['const t = "operation_audit_logs"', 'query("INSERT INTO " + t + " (org_attribution) VALUES (DEFAULT)")']],
    ['the value of rows from before', ['const t = "audit_logs"', 'query(`insert into ${t}(action, org_attribution) values ($1, \'legacy\')`)']],
    ['the query builder', ['db.withSchema("public").insertInto("audit_logs as a").values({ action: "probe" })']],
    ['the query builder with the value of rows from before', ['db.insertInto("audit_logs").values({ org_attribution: "legacy" })']],
    ['a table expression', ['sql`INSERT INTO ${sql.table("audit_logs")} (action) VALUES (1)`']],
    ['a row helper', ['db.insertOne("operation_audit_logs", { action: "probe" })']],
    ['a helper of its own', ['writeRow("operation_audit_logs", { action: "probe" })']],
  ])('refuses a writer without the attribution: %s', (_name, lines) => {
    const { sites } = probe(lines)
    expect(sites).toHaveLength(1)
    expect(sites.filter(attributed)).toEqual([])
  })

  it.each([
    ['joined pieces', ['query(["INSERT INTO", "audit_logs", "(action) VALUES (1)"].join(" "))']],
    ['text added later', ['let q = "INSERT INTO "', 'q += "audit_logs (action) VALUES (1)"']],
    ['a formatted name', ['query(format("INSERT INTO %I (action) VALUES (1)", "audit_logs"))']],
    ['a replaced name', ['query("INSERT INTO __TABLE__ (action) VALUES (1)".replace("__TABLE__", "audit_logs"))']],
    ['a verb from elsewhere', ['const put = (verb: string) => query(`${verb} audit_logs (action) VALUES (1)`)']],
    ['a copy', ['query("COPY audit_logs (action) FROM STDIN")']],
    ['a merge', ['query("MERGE INTO audit_logs USING rows ON false WHEN NOT MATCHED THEN INSERT VALUES (1)")']],
    ['a name in pieces', ['const put = (kind: string) => db.insertInto(kind + "_logs").values({ action: "probe" })']],
  ])('lists a writer it cannot read: %s', (_name, lines) => {
    const { sites, others, unreadable } = probe(lines)
    expect(sites).toEqual([])
    expect(unreadable.length + Object.keys(others).length).toBeGreaterThan(0)
  })

  it('accepts a writer that names the attribution, and leaves readers alone', () => {
    const { sites, others, unreadable } = probe([
      'query("INSERT INTO audit_logs (action, org_id, org_attribution) VALUES ($1, $2, \'org\')")',
      'query("SELECT audit_logs.id FROM audit_logs JOIN public.operation_audit_logs o ON true")',
    ])
    expect(sites.map(attributed)).toEqual([true])
    expect([others, unreadable]).toEqual([{}, []])
  })
})
