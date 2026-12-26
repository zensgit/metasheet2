import { EventEmitter } from 'eventemitter3'
import { coreMetrics } from '../metrics/metrics'
import { reportBackgroundFailure } from '../../core/background-failure'

// Generic event payload type - can be extended by specific event types
type EventPayload = Record<string, unknown> | unknown

// Event handler that returns void or Promise<void>
type EventHandler<T = EventPayload> = (payload: T) => void | Promise<void>

interface ListenerMeta {
  id: string
  plugin?: string
  pattern: string | RegExp
  handler: EventHandler
}

let _idSeq = 0

export class EventBus {
  private emitter = new EventEmitter()
  private listeners: Map<string, ListenerMeta> = new Map()

  private dispatch(type: string, payload: EventPayload): void {
    coreMetrics.inc('eventsEmitted')
    this.emitter.emit(type, payload)
    // regex listeners
    for (const meta of this.listeners.values()) {
      if (meta.pattern instanceof RegExp && meta.pattern.test(type)) {
        meta.handler(payload)
      }
    }
  }

  subscribe<T = EventPayload>(pattern: string | RegExp, handler: EventHandler<T>, plugin?: string): string {
    const id = `evt_${++_idSeq}`
    const wrapper = (data: unknown) => {
      try {
        const pending = handler(data as T)
        if (pending) void Promise.resolve(pending).catch(error => reportBackgroundFailure('Event subscriber', error))
      } catch (e) {
        reportBackgroundFailure('Event subscriber', e)
      }
    }

    this.listeners.set(id, { id, plugin, pattern, handler: wrapper })
    if (typeof pattern === 'string') this.emitter.on(pattern, wrapper)
    return id
  }

  emit<T = EventPayload>(type: string, payload?: T): void {
    this.dispatch(type, payload ?? {})
  }

  // Deprecated: publish alias to emit (kept for backward compatibility)
  publish<T = EventPayload>(type: string, payload?: T): void {
    this.dispatch(type, payload ?? {})
  }

  unsubscribe(id: string): boolean {
    const meta = this.listeners.get(id)
    if (!meta) return false
    if (typeof meta.pattern === 'string') {
      this.emitter.removeListener(meta.pattern, meta.handler)
    }
    this.listeners.delete(id)
    return true
  }

  unsubscribeByPlugin(plugin: string): number {
    let count = 0
    for (const [id, meta] of this.listeners.entries()) {
      if (meta.plugin === plugin) {
        this.unsubscribe(id)
        count++
      }
    }
    return count
  }

  subscribeForPlugin<T = EventPayload>(pattern: string | RegExp, handler: EventHandler<T>, plugin: string): string {
    return this.subscribe(pattern, handler, plugin)
  }
}

export const eventBus = new EventBus()
