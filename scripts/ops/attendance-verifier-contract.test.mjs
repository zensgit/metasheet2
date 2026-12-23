import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import * as preflight from './attendance-acceptance-preflight.mjs'

import { selectAttendanceAdminWorkspaceSection } from './attendance-admin-navigation.mjs'
import {
  ATTENDANCE_LEGACY_TABS_SELECTOR,
  ATTENDANCE_LEGACY_TAB_SELECTOR,
  ATTENDANCE_TOP_BAR_MENU_TRIGGER_SELECTOR,
  ATTENDANCE_TOP_BAR_SECTION_SELECTOR,
  detectAttendanceShellChrome,
  hasAttendanceShellSection,
  openAttendanceShellSection,
  readAttendanceShellSectionLabels,
  waitForAttendanceShellChrome,
} from './attendance-shell-sections.mjs'
import { buildAttendanceAdminDirectoryRequests } from './attendance-smoke-api.mjs'

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')
const hiddenQuickJumpSelector = '[data-admin-quick-jump="true"]'
const visibleQuickJumpSelector = `${hiddenQuickJumpSelector}:visible`

function createAdminPage({ workspaceVisible }) {
  const state = {
    workspaceVisible,
    taskActionVisible: !workspaceVisible,
    quickJumpVisible: workspaceVisible,
  }
  const events = []

  const workspace = {
    first: () => workspace,
    isVisible: async () => state.workspaceVisible,
    waitFor: async ({ state: expected }) => {
      assert.equal(expected, 'visible')
      assert.equal(state.workspaceVisible, true)
      events.push('workspace.visible')
    },
  }
  const taskAction = {
    first: () => taskAction,
    waitFor: async ({ state: expected }) => {
      assert.equal(expected, 'visible')
      assert.equal(state.taskActionVisible, true)
      events.push('task-action.visible')
    },
    click: async () => {
      state.workspaceVisible = true
      state.quickJumpVisible = true
      events.push('task-action.click')
    },
  }
  const visibleQuickJump = {
    first: () => visibleQuickJump,
    isVisible: async () => state.quickJumpVisible,
    waitFor: async ({ state: expected }) => {
      assert.equal(expected, 'visible')
      assert.equal(state.quickJumpVisible, true)
      events.push('quick-jump.visible')
    },
    selectOption: async (sectionId) => {
      assert.equal(state.quickJumpVisible, true)
      events.push(`quick-jump.select:${sectionId}`)
    },
  }
  const hiddenQuickJump = {
    first: () => hiddenQuickJump,
    waitFor: async () => {
      throw new Error('hidden quick jump must not be used')
    },
    selectOption: async () => {
      throw new Error('hidden quick jump must not be selected')
    },
  }

  return {
    events,
    page: {
      locator(selector) {
        if (selector === '[data-admin-section-workspace="true"]') return workspace
        if (selector === 'button[data-admin-task-action]:visible') return taskAction
        if (selector === visibleQuickJumpSelector) return visibleQuickJump
        if (selector === hiddenQuickJumpSelector) return hiddenQuickJump
        throw new Error(`unexpected selector: ${selector}`)
      },
    },
  }
}

test('leaves an already-visible admin workspace alone and selects through its visible quick jump', async () => {
  const fixture = createAdminPage({ workspaceVisible: true })

  await selectAttendanceAdminWorkspaceSection(fixture.page, 'attendance-admin-import', 1000)

  assert.deepEqual(fixture.events, [
    'quick-jump.visible',
    'quick-jump.select:attendance-admin-import',
  ])
})

test('opens task-home workspace before selecting a section and never uses its hidden quick jump', async () => {
  const fixture = createAdminPage({ workspaceVisible: false })

  await selectAttendanceAdminWorkspaceSection(fixture.page, 'attendance-admin-user-access', 1000)

  assert.deepEqual(fixture.events, [
    'task-action.visible',
    'task-action.click',
    'workspace.visible',
    'quick-jump.visible',
    'quick-jump.select:attendance-admin-user-access',
  ])
})

test('does not swallow an unexpected task-home navigation error', async () => {
  const fixture = createAdminPage({ workspaceVisible: false })
  fixture.page.locator = (selector) => {
    if (selector === 'button[data-admin-task-action]:visible') {
      return {
        first: () => ({
          waitFor: async () => {
            throw new Error('synthetic navigation failure')
          },
        }),
      }
    }
    if (selector === '[data-admin-section-workspace="true"]') {
      return {
        first: () => ({ isVisible: async () => false }),
      }
    }
    throw new Error(`unexpected selector: ${selector}`)
  }

  await assert.rejects(
    selectAttendanceAdminWorkspaceSection(fixture.page, 'attendance-admin-import', 1000),
    /synthetic navigation failure/,
  )
})

test('builds global scope only for attendance-admin directory calls', () => {
  const requests = buildAttendanceAdminDirectoryRequests(
    'admin@example.test',
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  )
  const search = new URL(requests.searchPath, 'https://verifier.invalid')

  assert.equal(search.pathname, '/attendance-admin/users/search')
  assert.equal(search.searchParams.get('q'), 'admin@example.test')
  assert.equal(search.searchParams.get('pageSize'), '5')
  assert.equal(search.searchParams.get('scope'), 'global')
  assert.equal(search.searchParams.has('orgId'), false)
  assert.equal(requests.batchResolve.path, '/attendance-admin/users/batch/resolve')
  assert.deepEqual(JSON.parse(requests.batchResolve.init.body), {
    userIds: [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ],
    scope: 'global',
  })
})

test('both Playwright verifiers use the shared visible-workspace navigation helper', () => {
  for (const relativePath of [
    'scripts/verify-attendance-production-flow.mjs',
    'scripts/verify-attendance-full-flow.mjs',
  ]) {
    const source = readFileSync(path.join(repoRoot, relativePath), 'utf8')
    assert.match(source, /import \{ selectAttendanceAdminWorkspaceSection \} from '\.\/ops\/attendance-admin-navigation\.mjs'/)
    assert.match(source, /await selectAttendanceAdminWorkspaceSection\(page, sectionId, /)
  }
})

function actualFunction(source, name) {
  const start = source.indexOf(`async function ${name}(`)
  assert.ok(start >= 0, name)
  const end = source.indexOf('\n}', start)
  assert.ok(end > start, name)
  return source.slice(start, end + 2)
}

const consumers = ['scripts/ops/attendance-smoke-api.mjs', 'scripts/verify-attendance-production-flow.mjs', 'scripts/verify-attendance-full-flow.mjs']
const apiBase = 'https://acceptance.invalid/api'
const initialToken = 'synthetic-existing-token-only'
const nextToken = 'synthetic-refreshed-token-only'

for (const [file, expectedCalls] of [
  ['scripts/ops/attendance-smoke-api.mjs', 5],
  ['scripts/ops/attendance-import-perf.mjs', 2],
]) {
  test(`${file} binds every import prepare token to the target organization`, () => {
    const prepareCalls = readFileSync(path.join(repoRoot, file), 'utf8')
      .split('\n')
      .filter(line => line.includes("apiFetch('/attendance/import/prepare'"))

    assert.equal(prepareCalls.length, expectedCalls)
    for (const call of prepareCalls) {
      assert.match(call, /body: JSON\.stringify\(\{ orgId \}\)/)
    }
  })
}

function consumerFixture(file, { payload, refreshAvailable = true }) {
  const source = readFileSync(path.join(repoRoot, file), 'utf8')
  const evidence = { actions: 0, proofTokens: [] }
  const action = () => { evidence.actions++; throw new Error('ACCEPTANCE_ACTION_REACHED') }
  const refresh = async () => ({ ok: refreshAvailable, status: refreshAvailable ? 200 : 401, text: async () => JSON.stringify({ success: refreshAvailable, data: { token: nextToken } }) })
  const context = vm.createContext({
    apiBase, token: initialToken, apiBaseEnv: apiBase, webUrl: 'https://acceptance.invalid/attendance',
    log() {}, logInfo() {}, logWarn() {}, normalizeUrl: value => value, normalizeWebAttendanceUrl: value => value,
    deriveApiBase: () => apiBase, deriveApiBaseFromWebUrl: () => apiBase, decodeJwtPayload: () => ({ userId: 'fixture-user' }),
    fetch: refresh, fetchWithRetry: refresh, apiFetch: action, apiGetJson: action, parseFeatures: action, featuresJson: '',
    AcceptanceTenantError: preflight.AcceptanceTenantError,
    verifyAcceptanceTokenTenant: (base, candidate) => preflight.verifyAcceptanceTokenTenant(base, candidate, {
      env: { AUTH_EXPECTED_TENANT_ID: 'fixture-org' },
      fetchImpl: async (_url, options) => {
        evidence.proofTokens.push(options.headers.Authorization)
        return { status: 200, json: async () => payload }
      },
    }),
  })
  vm.runInContext(`${actualFunction(source, 'refreshAuthToken')}\n${actualFunction(source, 'run')}`, context)
  return { evidence, context, refresh: () => vm.runInContext('refreshAuthToken(apiBase)', context), run: () => vm.runInContext('run()', context) }
}

for (const file of consumers) {
  for (const [name, payload] of [
    ['missing tenant', { success: true, data: { user: {} } }],
    ['wrong tenant', { success: true, data: { user: { tenantId: 'wrong-org' } } }],
    ['unsuccessful envelope', { success: false }],
    ['malformed envelope', null],
  ]) {
    test(`${file} refuses ${name} before refreshed-token adoption or any action`, async () => {
      const fixture = consumerFixture(file, { payload })
      await assert.rejects(fixture.run(), /ACCEPTANCE_TENANT_UNVERIFIED/)
      assert.equal(fixture.context.token, initialToken)
      assert.equal(fixture.evidence.actions, 0)
      assert.deepEqual(fixture.evidence.proofTokens, [`Bearer ${nextToken}`])
    })
  }
  test(`${file} verifies unchanged token when refresh is unavailable`, async () => {
    const fixture = consumerFixture(file, { payload: { success: true, data: { user: {} } }, refreshAvailable: false })
    await assert.rejects(fixture.run(), /ACCEPTANCE_TENANT_UNVERIFIED/)
    assert.equal(fixture.evidence.actions, 0)
    assert.deepEqual(fixture.evidence.proofTokens, [`Bearer ${initialToken}`])
  })
  test(`${file} accepts only a verified refreshed token and rechecks before actions`, async () => {
    const fixture = consumerFixture(file, { payload: { success: true, data: { user: { tenantId: 'fixture-org' } } } })
    await assert.rejects(fixture.run(), /ACCEPTANCE_ACTION_REACHED/)
    assert.equal(fixture.context.token, nextToken)
    assert.deepEqual(fixture.evidence.proofTokens, [`Bearer ${nextToken}`, `Bearer ${nextToken}`])
    assert.equal(fixture.evidence.actions, 1)
  })
}

test('full-flow feature fallback never swallows a refreshed-token tenant failure', async () => {
  const fixture = consumerFixture(consumers[2], { payload: { success: true, data: { user: { tenantId: 'fixture-org' } } } })
  fixture.context.parseFeatures = () => null
  fixture.context.fetchAuthMeFeatures = async () => { throw new preflight.AcceptanceTenantError() }
  await assert.rejects(fixture.run(), /ACCEPTANCE_TENANT_UNVERIFIED/)
  assert.equal(fixture.evidence.actions, 0)
})

for (const name of ['fetchAuthMeFeatures', 'resolveRecoveryUserId']) {
  test(`full-flow ${name} stops on token proof failure instead of retrying or returning a fallback`, async () => {
    const source = readFileSync(path.join(repoRoot, consumers[2]), 'utf8')
    let calls = 0
    const context = vm.createContext({
      token: initialToken, apiBase, normalizeUrl: value => value, authMeRetries: 2, authMeTimeoutMs: 100,
      AcceptanceTenantError: preflight.AcceptanceTenantError,
      fetch: async () => { calls++; return { ok: false, status: 401, text: async () => '{}', json: async () => ({}) } },
      refreshAuthToken: async () => { throw new preflight.AcceptanceTenantError() },
    })
    vm.runInContext(actualFunction(source, name), context)
    await assert.rejects(vm.runInContext(`${name}(apiBase)`, context), /ACCEPTANCE_TENANT_UNVERIFIED/)
    assert.equal(calls, 1)
  })
}

const waitMs = 45000
const sectionId = 'attendance-admin-import'

test('plugin tests run the verifier regressions alongside the existing production-flow tests', () => {
  const workflow = readFileSync(path.join(repoRoot, '.github/workflows/plugin-tests.yml'), 'utf8')
  assert.match(workflow, /node --test scripts\/ops\/attendance-verifier-contract\.test\.mjs/)
  assert.match(workflow, /node --test scripts\/verify-attendance-production-flow\.test\.mjs/)
})

function adminFixture({ taskHome = false, compact = false, collapsed = false, missing = false, clickError } = {}) {
  const state = { workspace: !taskHome, compact, collapsed, otherCollapsed: collapsed, selected: null }
  const events = []
  function control(name, visible, click) {
    const locator = {
      first: () => locator,
      isVisible: async () => visible(),
      waitFor: async (options) => {
        assert.deepEqual(options, { state: 'visible', timeout: waitMs })
        assert.ok(visible(), `${name} must be visible`)
        events.push(`${name}.visible`)
      },
      click: async () => {
        assert.ok(visible(), `${name} must be visible before clicking`)
        events.push(`${name}.click`)
        click()
      },
    }
    return locator
  }
  const workspace = control('workspace', () => state.workspace)
  const task = control('task', () => !state.workspace, () => { state.workspace = true })
  const quickJump = control('removed-quick-jump', () => false)
  const compactToggle = control('compact', () => state.workspace && state.compact, () => { state.compact = false })
  const nav = control('nav', () => state.workspace && !state.compact)
  const group = control('group', () => state.workspace && !state.compact, () => { state.collapsed = !state.collapsed })
  group.getAttribute = async (name) => {
    assert.equal(name, 'aria-expanded')
    return state.collapsed ? 'false' : 'true'
  }
  const otherGroup = control('other-group', () => state.workspace && !state.compact, () => { state.otherCollapsed = !state.otherCollapsed })
  otherGroup.getAttribute = async (name) => {
    assert.equal(name, 'aria-expanded')
    return state.otherCollapsed ? 'false' : 'true'
  }
  const anchor = control('anchor', () => state.workspace && !state.compact && !state.collapsed && !missing, () => {
    if (clickError) throw clickError
    state.selected = sectionId
  })
  return {
    state, events,
    page: {
      locator(selector) {
        if (selector === '[data-admin-section-workspace="true"]') return workspace
        if (selector === 'button[data-admin-task-action]:visible') return task
        if (selector === '[data-admin-quick-jump="true"]:visible') return quickJump
        if (selector === '.attendance__admin-nav-toggle[aria-expanded="false"]') return compactToggle
        if (selector === '.attendance__admin-nav') return nav
        if (selector === '.attendance__admin-nav-group-header') {
          return { all: async () => !state.compact ? [otherGroup, group] : [] }
        }
        if (selector === `button[data-admin-anchor="${sectionId}"]`) return anchor
        throw new Error(`Unexpected selector: ${selector}`)
      },
    },
  }
}

for (const [name, options, expectedEvents] of [
  ['desktop expanded rail', {}, ['nav.visible', 'anchor.visible', 'anchor.click']],
  ['task home', { taskHome: true }, ['task.visible', 'task.click', 'workspace.visible', 'nav.visible', 'anchor.visible', 'anchor.click']],
  ['collapsed groups', { collapsed: true }, ['nav.visible', 'other-group.click', 'group.click', 'anchor.visible', 'anchor.click']],
  ['compact mobile rail and collapsed groups', { compact: true, collapsed: true }, ['compact.click', 'nav.visible', 'other-group.click', 'group.click', 'anchor.visible', 'anchor.click']],
]) {
  test(`admin navigation selects the requested section through the ${name}`, async () => {
    const fixture = adminFixture(options)
    await selectAttendanceAdminWorkspaceSection(fixture.page, sectionId, waitMs)
    assert.equal(fixture.state.selected, sectionId)
    assert.deepEqual(fixture.events, expectedEvents)
  })
}

test('missing current rail target fails before reporting navigation success', async () => {
  const fixture = adminFixture({ missing: true })
  await assert.rejects(selectAttendanceAdminWorkspaceSection(fixture.page, sectionId, waitMs), /anchor must be visible/)
  assert.equal(fixture.state.selected, null)
})

test('current rail click failure propagates unchanged', async () => {
  const clickError = new Error('SYNTHETIC_ANCHOR_CLICK_FAILED')
  const fixture = adminFixture({ clickError })
  await assert.rejects(selectAttendanceAdminWorkspaceSection(fixture.page, sectionId, waitMs), error => error === clickError)
  assert.equal(fixture.state.selected, null)
})

// The attendance sections, in the chrome a deployed build draws them in (2026-12-05):
//   - 'legacy-tabs'  the page's own row of buttons (builds before the sections moved);
//   - 'top-bar' + 'menu'    entries of the application top bar's attendance menu: in the document all the time,
//                           hidden until the trigger is pressed;
//   - 'top-bar' + 'direct'  plain links on the attendance-focused bar: visible, and there is no trigger;
//   - null                  neither (the page has not drawn any).
// The fake answers exactly the selectors scripts/ops/attendance-shell-sections.mjs uses and refuses anything a real
// browser would refuse: a hidden entry cannot be clicked, a control that is not there cannot be clicked either.
const SHELL_SECTION_LABELS = {
  zh: { overview: '总览', reports: '报表', admin: '管理中心', workflow: '流程设计' },
  en: { overview: 'Overview', reports: 'Reports', admin: 'Admin Center', workflow: 'Workflow Designer' },
}

function createShellChrome({
  chrome = 'top-bar',
  mode = 'menu',
  menuOpen = false,
  sections = SHELL_SECTION_LABELS.zh,
  clickError,
  triggerOpens = true,
  // The menu already says it is expanded, but its entries only become visible once they are waited for.
  revealOnWait = false,
  onOpen,
} = {}) {
  const state = { menuOpen, revealed: !revealOnWait, opened: [], triggerClicks: 0 }
  const events = []
  const ids = Object.keys(sections)
  const topBar = chrome === 'top-bar'
  const legacy = chrome === 'legacy-tabs'
  const entryShown = () => topBar && (mode === 'direct' || (state.menuOpen && state.revealed))
  // The name a caller hands over is a string or a RegExp; a RegExp built inside a vm context is not an
  // instance of this realm's RegExp, so look at the shape, not the class.
  const nameMatches = (name, label) => (
    typeof name?.test === 'function' ? name.test(label) : label.toLowerCase().includes(String(name).toLowerCase())
  )

  function topBarEntry(id) {
    const present = topBar && ids.includes(id)
    const locator = {
      first: () => locator,
      count: async () => (present ? 1 : 0),
      isVisible: async () => present && entryShown(),
      waitFor: async ({ state: expected, timeout }) => {
        assert.equal(expected, 'visible')
        assert.equal(timeout, waitMs)
        if (state.menuOpen) state.revealed = true
        if (!(present && entryShown())) throw new Error('SYNTHETIC_ENTRY_NEVER_VISIBLE')
        events.push('entry.visible:' + id)
      },
      click: async () => {
        assert.ok(present, 'an entry that is not there must not be clicked')
        assert.ok(entryShown(), 'a hidden entry must not be clicked')
        if (clickError) throw clickError
        state.menuOpen = false // the route change closes the menu
        state.opened.push(id)
        events.push('entry.click:' + id)
        onOpen?.(id)
      },
    }
    return locator
  }

  const trigger = {
    first: () => trigger,
    waitFor: async ({ state: expected, timeout }) => {
      assert.equal(expected, 'visible')
      assert.equal(timeout, waitMs)
      if (!(topBar && mode === 'menu')) throw new Error('SYNTHETIC_TRIGGER_NEVER_VISIBLE')
      events.push('trigger.visible')
    },
    getAttribute: async (name) => {
      assert.equal(name, 'aria-expanded')
      return String(state.menuOpen)
    },
    click: async () => {
      assert.ok(topBar && mode === 'menu', 'a trigger that is not there must not be clicked')
      state.triggerClicks++
      events.push('trigger.click')
      if (triggerOpens) state.menuOpen = !state.menuOpen
    },
  }

  const legacyRow = {
    count: async () => (legacy ? 1 : 0),
    getByRole(role, { name }) {
      assert.equal(role, 'button')
      const id = legacy ? ids.find((candidate) => nameMatches(name, sections[candidate])) : undefined
      const button = {
        first: () => button,
        count: async () => (id ? 1 : 0),
        click: async () => {
          assert.ok(id, 'a tab that is not there must not be clicked')
          if (clickError) throw clickError
          state.opened.push(id)
          events.push('tab.click:' + id)
          onOpen?.(id)
        },
      }
      return button
    },
  }

  const eitherChrome = {
    first: () => eitherChrome,
    waitFor: async ({ state: expected, timeout }) => {
      // "attached", never "visible": the entries of a closed menu are in the document but hidden.
      assert.equal(expected, 'attached')
      assert.equal(timeout, waitMs)
      if (!chrome) throw new Error('SYNTHETIC_CHROME_TIMEOUT')
      events.push('chrome.attached')
    },
  }

  const sectionSelector = /^nav\.app-nav a\[data-attendance-section="([^"]*)"\]$/

  /** The locator for one of the helper's selectors, or undefined when the selector is not one of them. */
  function locator(selector) {
    if (selector === ATTENDANCE_TOP_BAR_SECTION_SELECTOR) {
      return {
        count: async () => (topBar ? ids.length : 0),
        // Raw text, padded the way a template leaves it: the helper is expected to trim.
        allTextContents: async () => (topBar ? ids.map((id) => ' ' + sections[id] + ' ') : []),
      }
    }
    if (selector === ATTENDANCE_LEGACY_TABS_SELECTOR) return legacyRow
    if (selector === ATTENDANCE_LEGACY_TAB_SELECTOR) {
      return { allTextContents: async () => (legacy ? ids.map((id) => '\n  ' + sections[id] + '\n') : []) }
    }
    if (selector === ATTENDANCE_TOP_BAR_SECTION_SELECTOR + ', ' + ATTENDANCE_LEGACY_TABS_SELECTOR) return eitherChrome
    if (selector === ATTENDANCE_TOP_BAR_MENU_TRIGGER_SELECTOR) return trigger
    const section = sectionSelector.exec(selector)
    if (section) return topBarEntry(section[1])
    return undefined
  }

  const page = {
    locator(selector) {
      const found = locator(selector)
      if (!found) throw new Error('unexpected selector: ' + selector)
      return found
    },
    getByRole() {
      throw new Error('the sections are not looked up by a page-wide role query')
    },
  }

  return { state, events, locator, page }
}

const SHELL_CHROMES = [
  ['the page row of an earlier build', { chrome: 'legacy-tabs' }],
  ['the closed top-bar menu', { chrome: 'top-bar', mode: 'menu' }],
  ['the direct links of the attendance-focused bar', { chrome: 'top-bar', mode: 'direct' }],
]

test('a section inside the closed top-bar menu is opened by pressing the trigger first', async () => {
  const fixture = createShellChrome({ chrome: 'top-bar', mode: 'menu' })
  assert.equal(await openAttendanceShellSection(fixture.page, 'admin', /^管理中心$/, waitMs), 'top-bar')
  assert.deepEqual(fixture.events, ['chrome.attached', 'trigger.visible', 'trigger.click', 'entry.visible:admin', 'entry.click:admin'])
  assert.deepEqual(fixture.state.opened, ['admin'])
})

test('an already open top-bar menu is not toggled closed', async () => {
  const fixture = createShellChrome({ chrome: 'top-bar', mode: 'menu', menuOpen: true })
  assert.equal(await openAttendanceShellSection(fixture.page, 'reports', /^报表$/, waitMs), 'top-bar')
  assert.equal(fixture.state.triggerClicks, 0)
  assert.deepEqual(fixture.events, ['chrome.attached', 'entry.click:reports'])
})

test('a menu that already says it is expanded is waited for, never pressed a second time', async () => {
  // Pressing the trigger of an expanded menu would close it.
  const fixture = createShellChrome({ chrome: 'top-bar', mode: 'menu', menuOpen: true, revealOnWait: true })
  assert.equal(await openAttendanceShellSection(fixture.page, 'reports', /^报表$/, waitMs), 'top-bar')
  assert.equal(fixture.state.triggerClicks, 0)
  assert.deepEqual(fixture.events, ['chrome.attached', 'trigger.visible', 'entry.visible:reports', 'entry.click:reports'])
})

test('a direct link of the attendance-focused bar is clicked as it is, with no trigger involved', async () => {
  const fixture = createShellChrome({ chrome: 'top-bar', mode: 'direct' })
  assert.equal(await openAttendanceShellSection(fixture.page, 'workflow', /^流程设计$/, waitMs), 'top-bar')
  assert.deepEqual(fixture.events, ['chrome.attached', 'entry.click:workflow'])
})

for (const [locale, name] of [['zh', /^(?:Admin Center|管理中心)$/i], ['en', 'Admin Center']]) {
  test('a section of an earlier build is opened through its ' + locale + ' button in the page row', async () => {
    const fixture = createShellChrome({ chrome: 'legacy-tabs', sections: SHELL_SECTION_LABELS[locale] })
    assert.equal(await openAttendanceShellSection(fixture.page, 'admin', name, waitMs), 'legacy-tabs')
    assert.deepEqual(fixture.events, ['chrome.attached', 'tab.click:admin'])
  })
}

for (const [label, options] of SHELL_CHROMES) {
  test('a section this account is not offered is reported and never opened through ' + label, async () => {
    const offered = { overview: '总览', reports: '报表' }
    const fixture = createShellChrome({ ...options, sections: offered })
    assert.equal(await hasAttendanceShellSection(fixture.page, 'overview', /^总览$/), true)
    assert.equal(await hasAttendanceShellSection(fixture.page, 'reports', /^报表$/), true)
    assert.equal(await hasAttendanceShellSection(fixture.page, 'admin', /^管理中心$/), false)
    assert.equal(await hasAttendanceShellSection(fixture.page, 'workflow', /^流程设计$/), false)
    await assert.rejects(
      openAttendanceShellSection(fixture.page, 'admin', /^管理中心$/, waitMs),
      /^Error: ATTENDANCE_SHELL_SECTION_NOT_OFFERED$/,
    )
    assert.deepEqual(fixture.state.opened, [])
    assert.equal(fixture.state.triggerClicks, 0)
  })

  test('the presence check through ' + label + ' neither waits nor presses anything', async () => {
    const fixture = createShellChrome(options)
    for (const [id, name] of [['overview', /^总览$/], ['reports', /^报表$/], ['admin', /^管理中心$/], ['workflow', /^流程设计$/]]) {
      assert.equal(await hasAttendanceShellSection(fixture.page, id, name), true)
    }
    assert.deepEqual(fixture.events, [])
  })

  test('the section labels are read in order and trimmed from ' + label, async () => {
    const fixture = createShellChrome(options)
    assert.deepEqual(await readAttendanceShellSectionLabels(fixture.page), {
      chrome: options.chrome,
      labels: ['总览', '报表', '管理中心', '流程设计'],
    })
    // Reading does not open the menu.
    assert.deepEqual(fixture.events, [])
  })

  test('a click failure through ' + label + ' propagates unchanged', async () => {
    const clickError = new Error('SYNTHETIC_SECTION_CLICK_FAILED')
    const fixture = createShellChrome({ ...options, clickError })
    await assert.rejects(openAttendanceShellSection(fixture.page, 'reports', /^报表$/, waitMs), error => error === clickError)
    assert.deepEqual(fixture.state.opened, [])
  })
}

test('a page with neither chrome fails on the wait and reports no section', async () => {
  const fixture = createShellChrome({ chrome: null })
  assert.equal(await detectAttendanceShellChrome(fixture.page), null)
  assert.equal(await hasAttendanceShellSection(fixture.page, 'overview', /^总览$/), false)
  assert.deepEqual(await readAttendanceShellSectionLabels(fixture.page), { chrome: null, labels: [] })
  await assert.rejects(waitForAttendanceShellChrome(fixture.page, waitMs), /SYNTHETIC_CHROME_TIMEOUT/)
  await assert.rejects(openAttendanceShellSection(fixture.page, 'overview', /^总览$/, waitMs), /SYNTHETIC_CHROME_TIMEOUT/)
  assert.deepEqual(fixture.state.opened, [])
})

test('the chrome is reported once it is in the document', async () => {
  for (const [, options] of SHELL_CHROMES) {
    const fixture = createShellChrome(options)
    assert.equal(await detectAttendanceShellChrome(fixture.page), options.chrome)
    assert.equal(await waitForAttendanceShellChrome(fixture.page, waitMs), options.chrome)
    assert.deepEqual(fixture.events, ['chrome.attached'])
  }
})

test('a chrome that is gone again by the time it is read is reported as not found', async () => {
  // The wait saw one of the two; the read right after it finds neither (the page re-rendered in between).
  const page = {
    locator(selector) {
      if (selector === ATTENDANCE_TOP_BAR_SECTION_SELECTOR + ', ' + ATTENDANCE_LEGACY_TABS_SELECTOR) {
        const either = { first: () => either, waitFor: async () => {} }
        return either
      }
      const gone = { first: () => gone, count: async () => 0 }
      return gone
    },
  }
  await assert.rejects(waitForAttendanceShellChrome(page, waitMs), /^Error: ATTENDANCE_SHELL_SECTIONS_NOT_FOUND$/)
  await assert.rejects(openAttendanceShellSection(page, 'overview', /^总览$/, waitMs), /^Error: ATTENDANCE_SHELL_SECTIONS_NOT_FOUND$/)
})

test('a menu that does not open fails closed instead of clicking a hidden entry', async () => {
  const fixture = createShellChrome({ chrome: 'top-bar', mode: 'menu', triggerOpens: false })
  await assert.rejects(openAttendanceShellSection(fixture.page, 'admin', /^管理中心$/, waitMs), /SYNTHETIC_ENTRY_NEVER_VISIBLE/)
  assert.deepEqual(fixture.state.opened, [])
  assert.equal(fixture.state.triggerClicks, 1)
})

for (const sectionName of ['import', 'Admin', '', 'admin"], body *[x="', undefined]) {
  test('a section id outside the four known ones is refused before the page is touched: ' + JSON.stringify(sectionName), async () => {
    const page = {
      locator() {
        throw new Error('the page must not be queried for an unknown section')
      },
    }
    await assert.rejects(openAttendanceShellSection(page, sectionName, /x/, waitMs), /^Error: ATTENDANCE_SHELL_SECTION_UNKNOWN$/)
    await assert.rejects(hasAttendanceShellSection(page, sectionName, /x/), /^Error: ATTENDANCE_SHELL_SECTION_UNKNOWN$/)
  })
}

// The four Playwright verifiers reach the sections through the helper. Before 2026-12-05 they looked the buttons of
// the page's own row up by role across the whole page; on a new build that query finds nothing (the entries are
// links, and those of a closed menu are hidden from role queries) or, worse, some other button with the same label.
test('the Playwright verifiers reach the attendance sections through the shared helper', () => {
  const read = (relativePath) => readFileSync(path.join(repoRoot, relativePath), 'utf8')
  const calls = (text, pattern) => text.match(pattern) ?? []

  const full = read('scripts/verify-attendance-full-flow.mjs')
  assert.match(full, /import \{ detectAttendanceShellChrome, hasAttendanceShellSection, openAttendanceShellSection \} from '\.\/ops\/attendance-shell-sections\.mjs'/)
  // The attendance-focused bar is recognised by its section entries too, not only by a link named Attendance
  // (which, on a new build, only the brand still is).
  assert.match(full, /if \(!\(await attendanceLink\.count\(\)\) && \(await detectAttendanceShellChrome\(page\)\) !== 'top-bar'\) \{/)
  assert.deepEqual(calls(full, /openAttendanceShellSection\(page, '[a-z]+', labels\.[A-Za-z]+, timeoutMs\)/g).sort(), [
    "openAttendanceShellSection(page, 'admin', labels.adminCenter, timeoutMs)",
    "openAttendanceShellSection(page, 'overview', labels.overview, timeoutMs)",
    "openAttendanceShellSection(page, 'reports', labels.reports, timeoutMs)",
    "openAttendanceShellSection(page, 'workflow', labels.workflowDesigner, timeoutMs)",
  ])
  assert.deepEqual(calls(full, /getByRole\('button', \{ name: labels\.(?:overview|reports|adminCenter|workflowDesigner) \}\)/g), [])

  const production = read('scripts/verify-attendance-production-flow.mjs')
  assert.match(production, /import \{ hasAttendanceShellSection, openAttendanceShellSection \} from '\.\/ops\/attendance-shell-sections\.mjs'/)
  assert.deepEqual(calls(production, /openAttendanceShellSection\(page, '[a-z]+', exactNamePattern\(uiText\.[A-Za-z]+\), timeoutMs\)/g).sort(), [
    "openAttendanceShellSection(page, 'admin', exactNamePattern(uiText.adminCenter), timeoutMs)",
    "openAttendanceShellSection(page, 'overview', exactNamePattern(uiText.overview), timeoutMs)",
    "openAttendanceShellSection(page, 'overview', exactNamePattern(uiText.overview), timeoutMs)",
    "openAttendanceShellSection(page, 'reports', exactNamePattern(uiText.reports), timeoutMs)",
  ])
  assert.deepEqual(calls(production, /buttonByNames\(page, uiText\.(?:overview|reports|adminCenter)\)/g), [])

  const importUi = read('scripts/verify-attendance-import-ui.mjs')
  assert.match(importUi, /from '\.\/ops\/attendance-shell-sections\.mjs'/)
  assert.match(importUi, /await waitForAttendanceShellChrome\(page, timeoutMs\)/)
  assert.match(importUi, /await hasAttendanceShellSection\(page, 'admin', 'Admin Center'\)/)
  assert.match(importUi, /await hasAttendanceShellSection\(page, 'workflow', 'Workflow Designer'\)/)
  assert.match(importUi, /await openAttendanceShellSection\(page, 'workflow', 'Workflow Designer', timeoutMs\)/)
  assert.deepEqual(calls(importUi, /getByRole\('button', \{ name: '(?:Admin Center|Workflow Designer)' \}\)/g), [])

  const zhSmoke = read('scripts/verify-attendance-locale-zh-smoke.mjs')
  assert.match(zhSmoke, /await detectAttendanceShellChrome\(page\)/)
  assert.match(zhSmoke, /await readAttendanceShellSectionLabels\(page\)/)

  // No verifier names the page's own row itself any more; the helper is the one place that still knows it.
  for (const text of [full, production, importUi, zhSmoke]) {
    assert.doesNotMatch(text, /attendance-shell__tab/)
  }
})

// Execute the consumer's actual labels and functions without importing its
// browser-launching entry point. No package installation or runtime IO is needed.
const fullSource = readFileSync(new URL('../verify-attendance-full-flow.mjs', import.meta.url), 'utf8')

function recordsFixture({ locale = 'zh', onReports = false, missingReload = false, reloadError, shell = { chrome: 'legacy-tabs' } } = {}) {
  const state = { onReports, reloads: 0, reportsClicks: 0 }
  const shellChrome = createShellChrome({
    ...shell,
    sections: SHELL_SECTION_LABELS[locale],
    onOpen: (id) => {
      assert.equal(id, 'reports')
      state.onReports = true
      state.reportsClicks++
    },
  })
  const heading = locale === 'zh' ? '记录' : 'Records'
  const reloadName = locale === 'zh' ? '重载' : 'Reload'
  let headingPattern
  const card = {
    first: () => card,
    count: async () => state.onReports && headingPattern.test(heading) ? 1 : 0,
    isVisible: async () => state.onReports && headingPattern.test(heading),
    waitFor: async ({ timeout }) => {
      assert.equal(timeout, waitMs)
      assert.ok(await card.isVisible(), 'records heading must match the actual UI')
    },
    getByRole(role, { name }) {
      assert.equal(role, 'button')
      const button = {
        first: () => button,
        click: async () => {
          assert.ok(state.onReports)
          assert.ok(!missingReload && name.test(reloadName), 'reload must match the visible record action')
          if (reloadError) throw reloadError
          state.reloads++
        },
      }
      return button
    },
  }
  const page = {
    locator(selector) {
      const shellLocator = shellChrome.locator(selector)
      if (shellLocator) return shellLocator
      assert.equal(selector, 'section.attendance__card')
      return {
        filter({ has }) {
          headingPattern = has.name
          return card
        },
      }
    },
    getByRole(role, { name }) {
      if (role === 'heading') return { name }
      assert.equal(role, 'button')
      // The only page-wide button the flow still looks up is Refresh, which this fixture does not draw. The
      // Reports section is NOT one: it is reached through the section chrome above, and a page-wide role query
      // for it finds nothing here - as on a real build, where it is a link inside a closed menu.
      const button = {
        first: () => button,
        count: async () => 0,
        click: async () => {
          throw new Error('no page-wide button is drawn by this fixture')
        },
      }
      return button
    },
  }
  // The consumer's two functions run with the real shared helper.
  const context = vm.createContext({ timeoutMs: waitMs, logInfo() {}, hasAttendanceShellSection, openAttendanceShellSection })
  vm.runInContext([
    fullSource.slice(fullSource.indexOf('function escapeRegex('), fullSource.indexOf('\nconst textSets =')),
    ...['getVisibleRecordsSection', 'refreshRecords'].map(name => actualFunction(fullSource, name)),
  ].join('\n'), context)
  return { state, shell: shellChrome, refresh: () => context.refreshRecords(page) }
}

for (const [chromeLabel, shell] of SHELL_CHROMES) {
  for (const locale of ['en', 'zh']) {
    for (const onReports of [false, true]) {
      test(`full flow reloads ${locale} Records from ${onReports ? 'Reports' : 'Overview'} through ${chromeLabel}`, async () => {
        const fixture = recordsFixture({ locale, onReports, shell })
        await fixture.refresh()
        assert.equal(fixture.state.reloads, 1)
        assert.equal(fixture.state.reportsClicks, onReports ? 0 : 1)
        assert.deepEqual(fixture.shell.state.opened, onReports ? [] : ['reports'])
        // Only a closed menu needs its trigger pressed, and only when the section has to be opened at all.
        assert.equal(fixture.shell.state.triggerClicks, !onReports && shell.mode === 'menu' ? 1 : 0)
      })
    }
  }
}

test('full flow reports an unavailable Reports section instead of pressing something else', async () => {
  for (const [, shell] of SHELL_CHROMES) {
    // An account whose chrome offers no Reports entry at all.
    const bare = createShellChrome({ ...shell, sections: { overview: '总览' } })
    const context = vm.createContext({ timeoutMs: waitMs, logInfo() {}, hasAttendanceShellSection, openAttendanceShellSection })
    vm.runInContext([
      fullSource.slice(fullSource.indexOf('function escapeRegex('), fullSource.indexOf('\nconst textSets =')),
      actualFunction(fullSource, 'getVisibleRecordsSection'),
    ].join('\n'), context)
    const page = {
      locator(selector) {
        const shellLocator = bare.locator(selector)
        if (shellLocator) return shellLocator
        assert.equal(selector, 'section.attendance__card')
        const hidden = { first: () => hidden, count: async () => 0, isVisible: async () => false }
        return { filter: () => hidden }
      },
      getByRole(role, { name }) {
        assert.equal(role, 'heading')
        return { name }
      },
    }
    await assert.rejects(context.getVisibleRecordsSection(page), /Reports tab is unavailable/)
    assert.deepEqual(bare.state.opened, [])
  }
})

test('full flow does not turn a missing Reload control into a successful refresh', async () => {
  const fixture = recordsFixture({ missingReload: true })
  await assert.rejects(fixture.refresh(), /reload must match/)
  assert.equal(fixture.state.reloads, 0)
})

test('full flow propagates a Reload action failure', async () => {
  const reloadError = new Error('SYNTHETIC_RECORD_RELOAD_FAILED')
  const fixture = recordsFixture({ reloadError })
  await assert.rejects(fixture.refresh(), error => error === reloadError)
  assert.equal(fixture.state.reloads, 0)
})

// assertNavForAttendanceMode(): what counts as "this is the attendance-focused bar". Earlier builds drew one link
// named Attendance on it; builds from 2026-12 on draw the attendance sections themselves, and the only link still
// named Attendance is the brand - which is not something this check should come to depend on.
function focusedNavFixture({ linkNames = [], shell = { chrome: null } } = {}) {
  const shellChrome = createShellChrome(shell)
  const page = {
    locator(selector) {
      if (selector === 'nav.app-nav') return { waitFor: async ({ timeout }) => assert.equal(timeout, waitMs) }
      const shellLocator = shellChrome.locator(selector)
      if (!shellLocator) throw new Error('unexpected selector: ' + selector)
      return shellLocator
    },
    getByRole(role, { name }) {
      assert.equal(role, 'link')
      return { count: async () => linkNames.filter((label) => name.test(label)).length }
    },
  }
  const context = vm.createContext({ timeoutMs: waitMs, detectAttendanceShellChrome })
  vm.runInContext([
    fullSource.slice(fullSource.indexOf('function escapeRegex('), fullSource.indexOf('\nconst textSets =')),
    actualFunction(fullSource, 'assertNavForAttendanceMode'),
  ].join('\n'), context)
  return { check: () => context.assertNavForAttendanceMode(page), shell: shellChrome }
}

test('full flow accepts the attendance-focused bar of an earlier build by its Attendance link', async () => {
  for (const linkNames of [['Attendance'], ['考勤', '考勤']]) {
    await focusedNavFixture({ linkNames, shell: { chrome: 'legacy-tabs' } }).check()
  }
})

test('full flow accepts the attendance-focused bar of a new build by its section entries, whatever the brand is called', async () => {
  const fixture = focusedNavFixture({ linkNames: ['示例企业', '总览', '报表'], shell: { chrome: 'top-bar', mode: 'direct' } })
  await fixture.check()
  // Recognising the bar presses nothing.
  assert.deepEqual(fixture.shell.events, [])
})

test('full flow refuses a bar with neither an Attendance link nor the section entries', async () => {
  for (const shell of [{ chrome: null }, { chrome: 'legacy-tabs' }]) {
    await assert.rejects(focusedNavFixture({ linkNames: ['示例企业'], shell }).check(), /Expected Attendance link in nav, but not found/)
  }
})

test('full flow refuses a platform bar (a Grid link) even when the attendance entries are there', async () => {
  for (const linkNames of [['Attendance', 'Grid'], ['考勤', '表格']]) {
    await assert.rejects(
      focusedNavFixture({ linkNames, shell: { chrome: 'top-bar', mode: 'menu' } }).check(),
      /Expected attendance-focused nav \(no Grid link\), but Grid link is visible/,
    )
  }
})
