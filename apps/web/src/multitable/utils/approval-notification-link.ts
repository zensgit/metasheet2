import type { MetaRecordSubscriptionNotification } from '../types'

/**
 * 催办、岗位待填、完成回执和合并多行消息的站内跳转。
 *
 * 审批站内通知不挂表、不挂记录（sheetId、recordId 都是空串），正文最后一行是审批详情或
 * 本批填写路径。这里只对这种形状的 `notification.sent` 行识别末行。
 * 识别到就把它从显示文字里去掉，点击时跳到对应页面，页面和服务端重新核对访问权限。
 * 合并多行消息挂表、不挂记录，表必须和路径中指定的表相同。
 */
export interface ApprovalNotificationLink {
  /** 去掉路径行之后给人看的文字。 */
  text: string
  /** 审批详情、受限填写面板或收件人的批次。 */
  path: string
}

// 只认 `/approvals/` 加一段 encodeURIComponent 的输出：不含 `/`、`?`、`#`，所以只会落到审批详情路由。
const APPROVAL_PATH_LINE = /^\/approvals\/[A-Za-z0-9%._~!*'()-]+$/

// Keep the instance format aligned with MultitableEmbedHost. Reject path traversal,
// malformed escapes and extra query parameters instead of entering the full sheet.
const BATCH_PATH_LINE = /^\/multitable\/([A-Za-z0-9%._~!*'()-]+)\/batch\?batchInstance=[A-Za-z0-9_-]{1,128}$/
const AUTOMATION_PATH_LINE = /^\/multitable\/([A-Za-z0-9%._~!*'()-]+)\/([A-Za-z0-9%._~!*'()-]+)\?batchRows=a\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function decodePathPart(part: string | undefined): string | null {
  if (!part) return null
  try {
    const decoded = decodeURIComponent(part)
    return !!decoded.trim() && decoded !== '.' && decoded !== '..' && !decoded.includes(String.fromCharCode(0))
      && !/[\\/?#%]/.test(decoded) && encodeURIComponent(decoded) === part ? decoded : null
  } catch {
    return null
  }
}

function isAutomationPath(path: string, sheetId: string) {
  const match = AUTOMATION_PATH_LINE.exec(path)
  if (!match) return false
  const sheet = decodePathPart(match[1])
  const view = decodePathPart(match[2])
  if (!sheet || sheet !== sheetId || !view) return false
  if ([sheet, view].some(id => id !== id.trim() || /\p{Cc}/u.test(id))) return false
  // These literal routes take priority over the sheet/view route.
  return !/^(templates|learning-results)$/i.test(sheet) && !(/^comments$/i.test(sheet) && /^inbox$/i.test(view))
}

type NotificationShape = Pick<MetaRecordSubscriptionNotification, 'eventType' | 'sheetId' | 'recordId' | 'message'>

export function parseApprovalNotificationLink(notification: NotificationShape): ApprovalNotificationLink | null {
  if (notification.eventType !== 'notification.sent') return null
  if ((notification.recordId ?? '').trim()) return null
  const message = typeof notification.message === 'string' ? notification.message : ''
  const breakAt = message.lastIndexOf('\n')
  if (breakAt < 0) return null
  const sheet = notification.sheetId ?? ''
  const raw = message.slice(breakAt + 1)
  const lastLine = raw.trim()
  if (sheet.trim()) {
    if (!isAutomationPath(raw, sheet)) return null
  } else if (!APPROVAL_PATH_LINE.test(lastLine) && !decodePathPart(BATCH_PATH_LINE.exec(lastLine)?.[1])) return null
  return { text: message.slice(0, breakAt).trim(), path: lastLine }
}
