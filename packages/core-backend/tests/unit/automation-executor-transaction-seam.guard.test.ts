/**
 * Every place the product builds an automation executor gives it a transaction to write in.
 *
 * An update by an automation advances the version of a record and leaves a revision. The two are
 * one transaction only when the executor has one: a transaction seam of its own, or a query handle
 * that already belongs to a transaction of the caller. Built with neither, the executor writes the
 * record and the revision as two commits, and for a moment the record is at a version nothing
 * accounts for. A realtime record document that looks at the record in that moment cannot catch up
 * with it and ends.
 *
 * So each construction is listed here with what it hands the executor, and the claim is checked
 * against the source. A new construction that is not listed fails; so does a listed one whose
 * evidence is gone. This sees names in the source: it cannot prove that a handle called a
 * transaction handle really is one.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

const SRC = join(__dirname, '../../src')

type Site = { file: string; line: number; ordinal: number; text: string; before: string }
type Claim =
  | { kind: 'seam'; why: string }
  | { kind: 'seam-in-deps'; why: string }
  | { kind: 'transaction-handle'; handle: string; why: string }

/** Keyed by `<file under src>#<which construction in that file, counted from 1>`. */
const CONSTRUCTIONS: Readonly<Record<string, Claim>> = {
  'multitable/automation-service.ts#1': { kind: 'seam-in-deps', why: 'the service builds its dependencies with a transaction on the pool' },
  'routes/multitable-button.ts#1': { kind: 'transaction-handle', handle: 'txq', why: 'the update of the clicked record runs on the query of the transaction the route has open' },
  'routes/multitable-button.ts#2': { kind: 'seam', why: 'the dispatch of a button action is given a transaction on the pool' },
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|js|mjs|cjs)$/.test(name) ? [path] : []
  })
}
const code = (text: string): string => text.split('\n').map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? '' : line)).join('\n')

function constructionsIn(file: string, source: string): Site[] {
  const lines = code(source).split('\n')
  const sites: Site[] = []
  lines.forEach((line, index) => {
    if (!/\bnew AutomationExecutor\(/.test(line)) return
    sites.push({
      file,
      line: index + 1,
      ordinal: sites.length + 1,
      // The call and its argument: an object literal that is written out ends within a few lines.
      text: lines.slice(index, index + 8).join('\n'),
      before: lines.slice(Math.max(0, index - 400), index).join('\n'),
    })
  })
  return sites
}

function problems(sites: readonly Site[], registry: Readonly<Record<string, Claim>>): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const site of sites) {
    const key = `${site.file}#${site.ordinal}`
    seen.add(key)
    const at = `${site.file}:${site.line} [${key}]`
    const claim = registry[key]
    if (!claim) {
      found.push(`${at}: an automation executor is built here and the construction is not listed with the transaction it is given`)
      continue
    }
    const argument = site.text.slice(site.text.indexOf('new AutomationExecutor(') + 'new AutomationExecutor('.length)
    if (claim.kind === 'seam') {
      const literal = argument.slice(0, argument.indexOf('\n})') === -1 ? argument.length : argument.indexOf('\n})'))
      if (!/^\s*\{/.test(argument) || !/\btransaction\s*:/.test(literal)) found.push(`${at}: listed as given a transaction seam, and the object it is built with names none`)
    } else if (claim.kind === 'seam-in-deps') {
      if (!/^\s*deps\s*\)/.test(argument)) found.push(`${at}: listed as built with the dependencies of the service, and it is built with something else`)
      const declared = site.before.lastIndexOf('const deps')
      if (declared === -1 || !/\n\s*transaction\s*:/.test(site.before.slice(declared))) found.push(`${at}: listed as given a transaction seam through its dependencies, and they name none`)
    } else {
      if (!new RegExp(`\\bqueryFn:\\s*${claim.handle}\\b`).test(argument)) found.push(`${at}: listed as writing on the transaction handle ${claim.handle}, and it is built with another query`)
      if (!new RegExp(`\\.transaction[^\\n]*\\(async \\(\\{ query: ${claim.handle} \\}\\)`).test(site.before)) found.push(`${at}: listed as writing on the transaction handle ${claim.handle}, and no transaction above it hands out that name`)
      if (/\btransaction\s*:/.test(argument.split('\n')[0])) found.push(`${at}: listed as writing on a transaction handle, and it is given a seam as well`)
    }
  }
  for (const key of Object.keys(registry)) {
    if (!seen.has(key)) found.push(`[${key}]: listed, and no such construction is found`)
  }
  return found
}

describe('every construction of the automation executor in the product is given a transaction', () => {
  const sites = sourceFiles(SRC).flatMap((path) => constructionsIn(relative(SRC, path), readFileSync(path, 'utf8')))

  it('the list is complete and true to the source', () => {
    expect(sites.map((site) => `${site.file}#${site.ordinal}`).sort()).toEqual(Object.keys(CONSTRUCTIONS).sort())
    expect(problems(sites, CONSTRUCTIONS)).toEqual([])
  })

  it('an executor without a seam writes on the query it was given: the fallback this guard is about is still what the source does', () => {
    const executor = code(readFileSync(join(SRC, 'multitable/automation-executor.ts'), 'utf8'))
    expect(executor).toContain('if (this.deps.transaction) {')
    expect(executor).toContain('return handler(this.deps.queryFn)')
  })

  it('POSITIVE CONTROL — a construction that is not listed, one without the seam it is listed with, one on a query that is no transaction handle, and a listed one that is gone are each a problem', () => {
    const file = 'routes/example.ts'
    const seam = "const executor = new AutomationExecutor({\n  eventBus,\n  queryFn: query,\n  transaction: async (handler) => pool.transaction(handler),\n})\n"
    const bare = "const executor = new AutomationExecutor({\n  eventBus,\n  queryFn: pool.query.bind(pool),\n})\n"
    const onHandle = "await pool.transaction(async ({ query: txq }) => {\n  const executor = new AutomationExecutor({ eventBus, queryFn: txq })\n})\n"
    const onPool = "await pool.transaction(async ({ query: txq }) => {\n  void txq\n})\nconst executor = new AutomationExecutor({ eventBus, queryFn: query })\n"
    const key = `${file}#1`
    expect(problems(constructionsIn(file, seam), { [key]: { kind: 'seam', why: 'example' } })).toEqual([])
    expect(problems(constructionsIn(file, onHandle), { [key]: { kind: 'transaction-handle', handle: 'txq', why: 'example' } })).toEqual([])
    // Not listed.
    expect(problems(constructionsIn(file, seam), {})).toEqual([expect.stringContaining('is not listed')])
    // Listed with a seam, built without one.
    expect(problems(constructionsIn(file, bare), { [key]: { kind: 'seam', why: 'example' } })).toEqual([expect.stringContaining('names none')])
    // Listed as writing on a transaction handle, built with the query of the pool.
    expect(problems(constructionsIn(file, onPool), { [key]: { kind: 'transaction-handle', handle: 'txq', why: 'example' } })).toEqual([expect.stringContaining('built with another query')])
    // The handle is used, and nothing above hands it out.
    expect(problems(constructionsIn(file, "const executor = new AutomationExecutor({ eventBus, queryFn: txq })\n"), { [key]: { kind: 'transaction-handle', handle: 'txq', why: 'example' } })).toEqual([expect.stringContaining('no transaction above it')])
    // Dependencies that name no transaction.
    const deps = "const deps: AutomationDeps = {\n  eventBus,\n  queryFn,\n}\nthis.executor = new AutomationExecutor(deps)\n"
    expect(problems(constructionsIn(file, deps), { [key]: { kind: 'seam-in-deps', why: 'example' } })).toEqual([expect.stringContaining('they name none')])
    // Listed, and gone.
    expect(problems([], { [key]: { kind: 'seam', why: 'example' } })).toEqual([expect.stringContaining('no such construction')])
    // A mention in a comment is not a construction.
    expect(constructionsIn(file, "// const executor = new AutomationExecutor({ eventBus })\n")).toEqual([])
  })
})
