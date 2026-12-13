import { randomUUID } from 'node:crypto'
import type { TestInfo } from '@playwright/test'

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
