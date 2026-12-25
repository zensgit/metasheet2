/**
 * Express 4 drops the promise an async handler returns. When it rejects (typically a database error)
 * the rejection is unhandled, and Node then ends the whole process: one failed request disconnects
 * every user. Express 5 forwards it to `next(err)`; this does the same for Express 4, for every route
 * and middleware at once, by replacing the two Layer methods that call a handler.
 *
 * Delete this module when Express is upgraded to 5. The guard test
 * `express-async-uncovered-shapes.guard.test.ts` fails on that upgrade.
 */
import { types } from 'node:util'

import type { NextFunction, Request, Response } from 'express'
import Layer from 'express/lib/router/layer.js'

import { Logger } from '../core/logger'

const INSTALLED = Symbol.for('metasheet.express-async-rejection-forwarding')
const logger = new Logger('AsyncRouteRejection')

type Handler = (...args: unknown[]) => unknown

interface LayerLike {
  handle: Handler
}

/**
 * What the error handler receives instead of the original: it answers with an error's own text below
 * status 500 and outside production, and a rejection was never written to be shown to a caller.
 */
class AsyncRouteRejection extends Error {
  constructor() {
    super('Asynchronous route handler failed')
    this.name = 'AsyncRouteRejection'
  }
}

function call(run: (next: NextFunction) => unknown, req: Request, res: Response, next: NextFunction): void {
  let passedOn = false
  const trackedNext = ((...args: unknown[]) => {
    passedOn = true
    ;(next as unknown as Handler)(...args)
  }) as NextFunction

  let returned: unknown
  try {
    returned = run(trackedNext)
  } catch (error) {
    next(error)
    return
  }
  if (!types.isPromise(returned)) return

  returned.catch((reason: unknown) => {
    logger.error(
      `Async handler rejected: ${req.method} ${req.baseUrl ?? ''}${req.path}`,
      reason instanceof Error ? reason : new Error(String(reason)),
    )
    // After next() the response belongs to a later handler; after end() there is nothing left to say.
    if (passedOn || res.writableEnded) return
    next(new AsyncRouteRejection())
  })
}

export function forwardAsyncRouteRejections(): void {
  const prototype = Layer.prototype as Record<PropertyKey, unknown>
  if (prototype[INSTALLED]) return
  if (typeof prototype.handle_request !== 'function' || typeof prototype.handle_error !== 'function') {
    logger.error('Express Layer has an unknown shape; async rejections are not forwarded')
    return
  }

  prototype.handle_request = function handleRequest(this: LayerLike, req: Request, res: Response, next: NextFunction): void {
    const fn = this.handle
    if (fn.length > 3) return next()
    call((trackedNext) => fn(req, res, trackedNext), req, res, next)
  }
  prototype.handle_error = function handleError(this: LayerLike, error: unknown, req: Request, res: Response, next: NextFunction): void {
    const fn = this.handle
    if (fn.length !== 4) return next(error)
    call((trackedNext) => fn(error, req, res, trackedNext), req, res, next)
  }
  prototype[INSTALLED] = true
}
