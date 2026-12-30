import { safeBatchPath } from './automation-batch-config'

export function batchMessage(title: string, count: number, sheetId: string, viewId: string, deliveryId: string) {
  if (!safeBatchPath(sheetId, viewId) || !Number.isInteger(count) || count < 1 || count > 500) {
    throw new Error('合并消息的视图或行数无效')
  }
  const path = `/multitable/${encodeURIComponent(sheetId)}/${encodeURIComponent(viewId)}?batchRows=a.${deliveryId}`
  const text = `${title}：有 ${count} 行待处理`
  return { path, text, message: `${text}\n${path}` }
}
