import { Logger } from './logger'

const logger = new Logger('Background')

export function observeSocketTask(pending: void | Promise<unknown>): void {
  if (pending) void Promise.resolve(pending).catch(error => reportBackgroundFailure('Socket operation', error))
}

export function reportBackgroundFailure(operation: string, error: unknown): void {
  let label = 'unknown'
  let frames = ''
  try {
    if (error instanceof Error) {
      const { code } = error as { code?: unknown }
      label = [error.name, code].filter(part => typeof part === 'string' && /^[\w$]{1,60}$/.test(part)).join(' ') || label
      const stack = String(error.stack).replace(error.message, '')
      frames = stack.split('\n').filter(line => /^\s+at /.test(line)).join('\n')
    }
  } catch { /* Rejection properties can throw. */ }
  logger.error(`${operation} failed (${label})${frames ? `\n${frames}` : ''}`)
}
