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
    listId: optional(input.listId),
    source: optional(input.source),
    dispatchKey: optional(input.dispatchKey),
  })
}

export interface TaskCreateAttempt {
  keyFor(input: CreateTaskInput): string
  settle(key: string, result: CreateTaskResult): void
  /** Give up a key the server will never accept again, so the same draft can be created anew. */
  release(key: string): void
  reset(): void
}

export function createTaskAttempt(mint: () => string = randomUuid): TaskCreateAttempt {
  // A different draft can succeed while an earlier submission is still unconfirmed.
  const pending = new Map<string, string>()
  function release(key: string): void {
    for (const [id, pendingKey] of pending) {
      if (pendingKey === key) pending.delete(id)
    }
  }
  return {
    keyFor(input) {
      const id = fingerprint(input)
      const existing = pending.get(id)
      if (existing !== undefined) return existing
      const key = mint()
      pending.set(id, key)
      return key
    },
    settle(key, result) {
      if (result.kind === 'ok') release(key)
    },
    release,
    reset() {
      pending.clear()
    },
  }
}
