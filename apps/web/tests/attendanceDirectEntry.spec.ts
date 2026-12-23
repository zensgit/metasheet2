import { describe, expect, it } from 'vitest'
import { resolveRouteGuardDecision, type RouteGuardPolicyContext } from '../src/router/guardPolicy'

function ctx(hasAttendance: boolean): RouteGuardPolicyContext {
  return {
    hasFeature: (feature) => feature === 'attendance' && hasAttendance,
    hasPermission: () => true,
    attendanceFocused: false,
    plmWorkbenchFocused: false,
    resolveHomePath: () => '/my-apps',
    canManageScope: false,
    canManagePermissions: false,
  }
}

describe('attendance direct entry', () => {
  const input = {
    path: '/attendance',
    meta: { requiresAuth: true, requiredFeature: 'attendance' },
  }

  it('sends a member without attendance back home', () => {
    expect(resolveRouteGuardDecision(input, ctx(false))).toEqual({ action: 'redirect', target: '/my-apps' })
  })

  it('lets a member with attendance open the page directly', () => {
    expect(resolveRouteGuardDecision(input, ctx(true))).toEqual({ action: 'allow' })
  })
})
