/** Each way of asking is judged on its own: one that fails does not hide the ones after it. */
import { expect } from 'vitest'

export function byView(): { check(label: string, run: () => unknown): Promise<boolean>; assert(): void } {
  const failed: string[] = []
  return {
    async check(label, run) {
      try {
        await run()
        return true
      } catch (error) {
        failed.push(`[${label}] ${(error as Error).message}`)
        return false
      }
    },
    assert() {
      expect(failed.length, `\n${failed.join('\n')}\n`).toBe(0)
    },
  }
}
