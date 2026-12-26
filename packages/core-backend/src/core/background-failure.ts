import { Logger } from './logger'

const logger = new Logger('Background')

export function observeSocketTask(pending: void | Promise<unknown>): void {
  if (pending) void Promise.resolve(pending).catch(error => reportBackgroundFailure('Socket operation', error))
}

export function reportBackgroundFailure(operation: string, error: unknown): void {
  const errorClass = error instanceof TypeError ? 'TypeError'
    : error instanceof RangeError ? 'RangeError'
      : error instanceof Error ? 'Error' : 'NonError'
  logger.error(`${operation} failed errorClass=${errorClass}`)
}
