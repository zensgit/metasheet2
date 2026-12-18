import { TaskPageAccessDenied, type PendingItem } from './api'

export const PAGE_SIZE = 100

function isTaskRow(row: unknown): row is PendingItem {
  if (typeof row !== 'object' || row === null) return false
  const item = row as Partial<PendingItem>
  return typeof item.id === 'string'
    && item.id.length > 0
    && item.source === 'task'
    && typeof item.title === 'string'
    && typeof item.href === 'string'
    && typeof item.updatedAt === 'string'
}

function absorb(rows: readonly unknown[], seen: Set<string>, items: PendingItem[]): boolean {
  let incomplete = false
  for (const row of rows) {
    if (!isTaskRow(row) || seen.has(row.id)) {
      incomplete = true
      continue
    }
    seen.add(row.id)
    items.push(row)
  }
  return incomplete
}

export async function loadAdditionalTasks(
  first: PendingItem[],
  read: (offset: number) => Promise<{ items: PendingItem[], total: number }>,
  current: () => boolean,
  onFirst: (items: PendingItem[]) => void,
): Promise<{ items: PendingItem[], incomplete: boolean, denied?: true }> {
  const seen = new Set<string>()
  const items: PendingItem[] = []
  const incomplete = absorb(first, seen, items)

  if (incomplete || first.length > PAGE_SIZE) return { items, incomplete: true }
  if (first.length !== PAGE_SIZE) return { items, incomplete }

  onFirst(items)
  let total: number | null = null

  while (total === null || items.length < total) {
    if (!current()) return { items, incomplete: true }

    let response: Awaited<ReturnType<typeof read>>
    try {
      // Repeat the boundary row so a task completed on an earlier page cannot silently skip a match.
      response = await read(items.length - 1)
    } catch (error) {
      if (error instanceof TaskPageAccessDenied) return { items: [], incomplete: false, denied: true }
      return { items, incomplete: true }
    }

    // The generation changed while this page was in flight. Do not apply it.
    if (!current()) return { items, incomplete: true }

    if (!Array.isArray(response?.items) || response.items.length > PAGE_SIZE
      || !Number.isSafeInteger(response.total) || response.total < 0) {
      return { items, incomplete: true }
    }

    // Keep the first finite total. A moving total is not a new goal.
    if (total === null) total = response.total
    else if (response.total !== total) return { items, incomplete: true }

    const anchor = response.items[0]
    if (!isTaskRow(anchor) || anchor.id !== items[items.length - 1].id) {
      return { items, incomplete: true }
    }
    if (absorb(response.items.slice(1), seen, items)) return { items, incomplete: true }
    if (response.items.length < PAGE_SIZE) break
  }

  return { items, incomplete: items.length !== total }
}
