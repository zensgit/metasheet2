/**
 * MO-A2b, ADR v5 C.0 "严格方式在测试里怎么打开": strict mode needs the build seal, which stays false until MO-S3. Tests reach
 * it only through a parameter that code passes to a router or server factory; production never passes it. This guard
 * pins that: the override is named only by its definition (src/org/multi-org-mode.ts) and the server's options
 * (src/index.ts), and the production entry point and mounts never pass mode options.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MULTI_ORG_ISOLATION_BUILD_COMPLETE } from '../../src/org/multi-org-mode'

const SRC = path.resolve(__dirname, '../../src')

function filesBelow(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return name === '__tests__' || name === 'tests' ? [] : filesBelow(full)
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : []
  })
}

describe('MO-A2b strict mode seal', () => {
  it('stays sealed until MO-S3', () => {
    expect(MULTI_ORG_ISOLATION_BUILD_COMPLETE).toBe(false)
  })

  it('names the override only where it is defined and in the server options', () => {
    const naming = filesBelow(SRC).filter(file => readFileSync(file, 'utf8').includes('buildCompleteOverride'))
      .map(file => path.relative(SRC, file).split(path.sep).join('/')).sort()
    expect(naming).toEqual(['index.ts', 'org/multi-org-mode.ts'])
    const index = readFileSync(path.join(SRC, 'index.ts'), 'utf8')
    expect(index.match(/buildCompleteOverride/g)).toHaveLength(3)
    expect(index).toContain('strict: () => isMultiOrgStrict(process.env, { buildCompleteOverride: multiOrg.buildCompleteOverride }),')
  })

  it('mounts every router and starts the server without passing mode options', () => {
    const index = readFileSync(path.join(SRC, 'index.ts'), 'utf8')
    expect(index).toContain('const directoryOptions = { pluginStatus: this.pluginStatus }')
    for (const factory of ['adminDirectoryRouter', 'adminDirectoryLocalRouter', 'adminDirectoryRoutingPolicyRouter',
      'adminDirectoryDepartmentBindingsRouter', 'adminDirectoryOrgTransfersRouter', 'adminDirectoryCapabilitiesRouter',
      'adminNotificationVerificationsRouter', 'adminOrgsRouter']) {
      const calls = index.match(new RegExp(`\\b${factory}\\(([^)]*)\\)`, 'g')) ?? []
      expect(calls.length, factory).toBeGreaterThan(0)
      const args = factory === 'adminDirectoryRouter' ? 'directoryOptions' : ''
      expect(calls.every(call => call === `${factory}(${args})`), `${factory}: ${calls.join(', ')}`).toBe(true)
    }
    expect(index).toContain('const server = new MetaSheetServer()')
  })
})
