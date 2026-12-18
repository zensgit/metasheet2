/**
 * The attendance page's sections - overview / reports / admin / workflow - reached through whichever chrome the
 * deployed build draws them in.
 *
 *   - Builds from 2026-12 on: entries of the application top bar. Each is a link inside `nav.app-nav` carrying
 *     `data-attendance-section="<id>"`. On the platform bar they are members of the attendance menu: in the document
 *     all the time, but hidden until the menu's trigger is pressed (so a role lookup does not see them while the menu
 *     is closed). On the attendance-focused bar they are plain links, visible as they are.
 *   - Earlier builds: buttons of the page's own row, `nav.attendance-shell__tabs`, told apart by their label only.
 *
 * A verifier runs against deployments on either side of that change, so both are understood here and a caller does
 * not need to know which one it met. The import section has no entry in the newer chrome (it is reached from inside
 * the admin center); none of the callers ever opened it from the row, and it is not a section id here.
 *
 * Values-free: this module reads selectors and labels only, and its errors are fixed codes.
 */

const SECTION_IDS = new Set(['overview', 'reports', 'admin', 'workflow'])

export const ATTENDANCE_TOP_BAR_SECTION_SELECTOR = 'nav.app-nav a[data-attendance-section]'
export const ATTENDANCE_TOP_BAR_MENU_TRIGGER_SELECTOR = 'nav.app-nav [data-shell-nav-menu-trigger="attendance"]'
export const ATTENDANCE_LEGACY_TABS_SELECTOR = 'nav.attendance-shell__tabs'
export const ATTENDANCE_LEGACY_TAB_SELECTOR = `${ATTENDANCE_LEGACY_TABS_SELECTOR} .attendance-shell__tab`

function topBarEntrySelector(sectionId) {
  // Fail closed on anything that is not one of the four ids: the id goes into a selector.
  if (!SECTION_IDS.has(sectionId)) throw new Error('ATTENDANCE_SHELL_SECTION_UNKNOWN')
  return `nav.app-nav a[data-attendance-section="${sectionId}"]`
}

function legacyTab(page, legacyName) {
  return page.locator(ATTENDANCE_LEGACY_TABS_SELECTOR).getByRole('button', { name: legacyName }).first()
}

/**
 * Which chrome the page draws the sections in right now: 'top-bar', 'legacy-tabs', or null when it has neither.
 * Does not wait.
 */
export async function detectAttendanceShellChrome(page) {
  if ((await page.locator(ATTENDANCE_TOP_BAR_SECTION_SELECTOR).count()) > 0) return 'top-bar'
  if ((await page.locator(ATTENDANCE_LEGACY_TABS_SELECTOR).count()) > 0) return 'legacy-tabs'
  return null
}

/**
 * Waits until either chrome is in the document, then says which. Rejects with the locator's own timeout when
 * neither appears. "In the document", not "visible": the top-bar entries of a closed menu are attached but hidden.
 */
export async function waitForAttendanceShellChrome(page, waitMs) {
  await page
    .locator(`${ATTENDANCE_TOP_BAR_SECTION_SELECTOR}, ${ATTENDANCE_LEGACY_TABS_SELECTOR}`)
    .first()
    .waitFor({ state: 'attached', timeout: waitMs })
  const chrome = await detectAttendanceShellChrome(page)
  if (!chrome) throw new Error('ATTENDANCE_SHELL_SECTIONS_NOT_FOUND')
  return chrome
}

/**
 * Whether this account is offered the section, in whichever chrome the page has. Does not wait and does not open
 * the menu: a closed menu's entries are counted like any other. `legacyName` is the label of the section's button
 * on an earlier build (a string or a RegExp, as Playwright's `getByRole` takes it).
 */
export async function hasAttendanceShellSection(page, sectionId, legacyName) {
  const selector = topBarEntrySelector(sectionId)
  const chrome = await detectAttendanceShellChrome(page)
  if (chrome === 'top-bar') return (await page.locator(selector).count()) > 0
  if (chrome === 'legacy-tabs') return (await legacyTab(page, legacyName).count()) > 0
  return false
}

/**
 * Opens the section and returns the chrome it went through ('top-bar' or 'legacy-tabs').
 *
 * Waits for a chrome first. Rejects with ATTENDANCE_SHELL_SECTION_NOT_OFFERED when the chrome is there but this
 * account has no such entry; it never falls back to some other control that happens to carry the same label.
 * What the page shows afterwards is the caller's to wait for.
 */
export async function openAttendanceShellSection(page, sectionId, legacyName, waitMs) {
  const selector = topBarEntrySelector(sectionId)
  const chrome = await waitForAttendanceShellChrome(page, waitMs)

  if (chrome === 'legacy-tabs') {
    const tab = legacyTab(page, legacyName)
    if ((await tab.count()) === 0) throw new Error('ATTENDANCE_SHELL_SECTION_NOT_OFFERED')
    await tab.click()
    return chrome
  }

  const entry = page.locator(selector).first()
  if ((await entry.count()) === 0) throw new Error('ATTENDANCE_SHELL_SECTION_NOT_OFFERED')
  if (!(await entry.isVisible())) {
    // A member of the attendance menu: shown once the menu's trigger is pressed.
    const trigger = page.locator(ATTENDANCE_TOP_BAR_MENU_TRIGGER_SELECTOR).first()
    await trigger.waitFor({ state: 'visible', timeout: waitMs })
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click()
    await entry.waitFor({ state: 'visible', timeout: waitMs })
  }
  await entry.click()
  return chrome
}

/**
 * The labels of the sections this account is offered, in order, with the chrome they were read from. Does not wait
 * and does not open the menu (the text of a hidden entry is read all the same). `{ chrome: null, labels: [] }` when
 * the page has neither chrome.
 */
export async function readAttendanceShellSectionLabels(page) {
  const chrome = await detectAttendanceShellChrome(page)
  if (!chrome) return { chrome: null, labels: [] }
  const selector = chrome === 'top-bar' ? ATTENDANCE_TOP_BAR_SECTION_SELECTOR : ATTENDANCE_LEGACY_TAB_SELECTOR
  const texts = await page.locator(selector).allTextContents()
  return {
    chrome,
    labels: texts.map((text) => String(text || '').trim()).filter(Boolean),
  }
}
