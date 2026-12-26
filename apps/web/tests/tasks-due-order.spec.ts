import { expect, it } from 'vitest'
import { sortTasksByDue } from '../src/tasks/tasksDueOrder'

const at = (local: string) => ({ due_at: new Date(local).toISOString(), due_date: local.slice(0, 10), due_time: local.slice(11, 16) })

it('orders timed and all-day tasks by when they are due here, with undated ones last in their given order', () => {
  const rows = [
    { id: 'none1', due_at: null, due_date: null, due_time: null },
    { id: 'next', ...at('2031-03-15T00:00') },
    { id: 'allday', due_at: null, due_date: '2031-03-14', due_time: null },
    { id: 'evening', ...at('2031-03-14T20:00') },
    { id: 'none2', due_at: null, due_date: null, due_time: null },
    { id: 'morning', ...at('2031-03-14T09:00') },
    { id: 'morning2', ...at('2031-03-14T09:00') },
  ]
  const before = rows.map((row) => row.id)
  expect(sortTasksByDue(rows).map((row) => row.id)).toEqual(['morning', 'morning2', 'evening', 'allday', 'next', 'none1', 'none2'])
  expect(rows.map((row) => row.id)).toEqual(before)
})
