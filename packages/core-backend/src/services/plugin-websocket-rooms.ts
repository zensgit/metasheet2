import type { ILogger } from '../di/identifiers'
import { isMultiOrgStrict } from '../org/multi-org-mode'

const PLUGIN_ROOM_PREFIXES = ['gantt:']

export function assertPluginRoom(room: string, logger: Pick<ILogger, 'warn'>): void {
  if (!isMultiOrgStrict()) return
  if (typeof room === 'string' && PLUGIN_ROOM_PREFIXES.some(prefix => room.startsWith(prefix) && room.length > prefix.length)) return
  const message = 'Plugin WebSocket room is not registered'
  logger.warn(message)
  throw new Error(message)
}
