import { randomUUID } from 'node:crypto'
import { expect, type Page, type TestInfo } from '@playwright/test'

export async function showTasksEntry(page: Page): Promise<void> {
  const tasks = page.getByTestId('nav-tasks')
  await expect(tasks).toBeAttached()

  // The work center keeps the link mounted inside a collapsed menu.
  const trigger = page.locator('[data-shell-nav-menu-trigger="work-center"]')
  if (await trigger.count()) {
    if (await trigger.getAttribute('aria-expanded') === 'false') await trigger.click()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  }

  await expect(tasks).toBeVisible()
  await expect(tasks).toHaveAttribute('href', '/tasks')
}

export function titleFor(testInfo: TestInfo, prefix: string): string {
  return `${prefix} ${testInfo.project.name} ${randomUUID()}`
}

export function dueDate(days: 30 | -30): string {
  const today = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const part = (unit: 'year' | 'month' | 'day') => Number(today.find(({ type }) => type === unit)!.value)
  return new Date(Date.UTC(part('year'), part('month') - 1, part('day') + days)).toISOString().slice(0, 10)
}
