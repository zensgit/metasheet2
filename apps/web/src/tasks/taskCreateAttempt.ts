import { randomUuid } from '../utils/uuid'
import type { CreateTaskInput, CreateTaskResult } from './tasksApi'

function optional(value: unknown): ['absent'] | ['present', unknown] {
  return value === undefined ? ['absent'] : ['present', value]
}

function fingerprint(input: CreateTaskInput): string {
  return JSON.stringify({
    title: input.title,
    assignees: input.assignees === undefined ? ['default'] : ['explicit', [...input.assignees].sort()],
    completionMode: optional(input.completionMode),
    dueDate: optional(input.dueDate),
    dueTime: optional(input.dueTime),
    startDate: optional(input.startDate),
    startTime: optional(input.startTime),
    timeZone: optional(input.timeZone),
    remindAt: optional(input.remindAt),
    source: optional(input.source),
    dispatchKey: optional(input.dispatchKey),
  })
}

export interface TaskCreateAttempt {
  keyFor(input: CreateTaskInput): string
  settle(key: string, result: CreateTaskResult): void
  reset(): void
}

export function createTaskAttempt(mint: () => string = randomUuid): TaskCreateAttempt {
  let current: { key: string; fingerprint: string } | null = null
  return {
    keyFor(input) {
      const nextFingerprint = fingerprint(input)
      if (current === null || current.fingerprint !== nextFingerprint) {
        current = { key: mint(), fingerprint: nextFingerprint }
      }
      return current.key
    },
    settle(key, result) {
      if (current?.key === key && result.kind === 'ok') current = null
    },
    reset() {
      current = null
    },
  }
}
