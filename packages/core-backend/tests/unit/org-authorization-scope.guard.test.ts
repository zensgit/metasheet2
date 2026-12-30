/** MO-A3b: tests/org-isolation/manifests/authorization-scope.ts is complete, and says what the source says. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AUTHORIZATION_INPUT_WRITERS } from '../../src/rbac/authorization-input-writers'
import { listFiles } from '../helpers/authorization-input-scan'
import { ADMISSION_INPUTS, ADMISSION_PROOFS, ADMISSION_READERS, ROLE_HOLDER_READERS, WRITER_SCOPES } from '../org-isolation/manifests/authorization-scope'

const REPO_ROOT = resolve(__dirname, '../../../..')
const SRC = 'packages/core-backend/src'
const read = (file: string): string => readFileSync(resolve(REPO_ROOT, file), 'utf8')
const times = (text: string, words: string): number => text.split(words).length - 1

describe('MO-A3b who may be given a right, and who is found by one', () => {
  it('every writer of an authorization input says what the organization means to it', () => {
    expect(Object.keys(WRITER_SCOPES).sort()).toEqual(AUTHORIZATION_INPUT_WRITERS.map(writer => writer.id).sort())
  })

  it('a writer that gives rights inside an organization names the case that proves it', () => {
    expect(Object.entries(WRITER_SCOPES).filter(([, [scope, , proof]]) => scope === 'organization' && !proof).map(([id]) => id)).toEqual([])
    const catalogue = AUTHORIZATION_INPUT_WRITERS.filter(writer => writer.statements.some(({ table }) => table === 'roles')).map(writer => writer.id)
    expect(catalogue.filter(id => WRITER_SCOPES[id]![0] !== 'catalogue')).toEqual([])
  })

  it.each(ROLE_HOLDER_READERS.map(reader => [reader.rule, reader.file, reader] as const))('%s: %s reads the holders of a role as listed', (_rule, _file, reader) => {
    const text = read(reader.file)
    expect(times(text, reader.reads)).toBe(1)
    expect(Boolean(reader.keeps), 'people are kept to the organization, the others say why not').toBe(reader.rule === 'people')
    expect(Boolean(reader.why)).toBe(reader.rule !== 'people')
    if (reader.keeps) expect(text).toContain(reader.keeps)
  })

  it('every file that reads a namespace admission is listed', () => {
    const files = listFiles(REPO_ROOT, { roots: [SRC, 'plugins'], exclude: [`${SRC}/db/migrations`] })
    expect(files.length).toBeGreaterThan(500)
    expect(files.filter(file => /\b(?:FROM|JOIN)\s+user_namespace_admissions\b/.test(read(file))).sort()).toEqual(Object.keys(ADMISSION_READERS).sort())
  })

  it('an admission is decided on the two stored inputs, by person', () => {
    const text = read(`${SRC}/rbac/namespace-admission.ts`)
    for (const { table, reads, times: expected } of ADMISSION_INPUTS) expect(times(text, reads), table).toBe(expected)
  })

  it('every case named exists', () => {
    const proofs = [
      ...Object.values(WRITER_SCOPES).flatMap(([, , proof]) => proof ? [proof] : []),
      ...ROLE_HOLDER_READERS.map(reader => reader.proof), ...Object.values(ADMISSION_PROOFS).flat(),
    ]
    for (const [file, test] of proofs) {
      const text = readFileSync(resolve(__dirname, '..', file), 'utf8')
      expect(text.includes(`'${test}'`) || text.includes(`"${test}"`), `${file}: ${test}`).toBe(true)
    }
  })
})
