import { describe, expect, it } from 'vitest'
import { hasOrgChipName, orgChipDisplayName, orgChipFullName, resolveShellOrgChipState } from '../src/components/layout/shellOrgChipState'
import type { OrgChipItem } from '../src/components/layout/shellOrgChipState'

const alpha: OrgChipItem = { orgId: 'alpha-id', name: 'Alpha 全称', shortName: 'Alpha' }
const beta: OrgChipItem = { orgId: 'beta-id', name: 'Beta 全称', shortName: null }

describe('shellOrgChipState', () => {
  it('returns empty when there are no membership organizations', () => {
    expect(resolveShellOrgChipState([], null)).toEqual({ kind: 'empty', currentOrg: null })
  })

  it('returns select when currentOrgId is null regardless of item count', () => {
    expect(resolveShellOrgChipState([alpha], null).kind).toBe('select')
    expect(resolveShellOrgChipState([alpha, beta], null).kind).toBe('select')
  })

  it('treats a currentOrgId outside items as unselected', () => {
    expect(resolveShellOrgChipState([alpha, beta], 'other-id')).toEqual({ kind: 'select', currentOrg: null })
  })

  it('distinguishes named and unnamed single-organization states', () => {
    expect(resolveShellOrgChipState([alpha], alpha.orgId)).toEqual({ kind: 'single-named', currentOrg: alpha })
    const unnamed = { orgId: 'unnamed-id', name: null, shortName: null }
    expect(resolveShellOrgChipState([unnamed], unnamed.orgId)).toEqual({ kind: 'single-unnamed', currentOrg: unnamed })
  })

  it('returns multiple with the selected item when several organizations exist', () => {
    expect(resolveShellOrgChipState([alpha, beta], beta.orgId)).toEqual({ kind: 'multiple', currentOrg: beta })
  })

  it('uses short name, full name, then orgId according to each display rule', () => {
    expect(orgChipDisplayName(alpha)).toBe('Alpha')
    expect(orgChipDisplayName(beta)).toBe('Beta 全称')
    expect(orgChipDisplayName({ orgId: 'fallback-id', name: null, shortName: null })).toBe('fallback-id')
    expect(orgChipFullName(alpha)).toBe('Alpha 全称')
    expect(orgChipFullName({ orgId: 'fallback-id', name: null, shortName: '简称' })).toBe('fallback-id')
  })

  it('detects a usable name from either name field', () => {
    expect(hasOrgChipName(alpha)).toBe(true)
    expect(hasOrgChipName({ orgId: 'id', name: null, shortName: '简称' })).toBe(true)
    expect(hasOrgChipName({ orgId: 'id', name: null, shortName: null })).toBe(false)
  })
})
