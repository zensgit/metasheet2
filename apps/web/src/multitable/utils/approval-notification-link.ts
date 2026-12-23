import type { MetaRecordSubscriptionNotification } from '../types'

/**
 * 催办、岗位待填和完成回执的站内跳转。
 *
 * 审批站内通知不挂表、不挂记录（sheetId、recordId 都是空串），正文最后一行是审批详情或
 * 本批填写路径。这里只对这种形状的 `notification.sent` 行识别末行。
 * 识别到就把它从显示文字里去掉，点击时跳到对应页面，页面和服务端重新核对访问权限。
 * 挂了表或记录的通知（自动化规则、按钮发的）一律不识别，照旧处理。
 */
export interface ApprovalNotificationLink {
  /** 去掉路径行之后给人看的文字。 */
  text: string
  /** 仅限审批详情和当前批次受限填写面板。 */
  path: string
}

// 只认 `/approvals/` 加一段 encodeURIComponent 的输出：不含 `/`、`?`、`#`，所以只会落到审批详情路由。
const APPROVAL_PATH_LINE = /^\/approvals\/[A-Za-z0-9%._~!*'()-]+$/

// Keep the instance format aligned with MultitableEmbedHost. Reject path traversal,
// malformed escapes and extra query parameters instead of entering the full sheet.
const BATCH_PATH_LINE = /^\/multitable\/([A-Za-z0-9%._~!*'()-]+)\/batch\?batchInstance=[A-Za-z0-9_-]{1,128}$/
function isBatchPath(path: string) {
  const sheet = BATCH_PATH_LINE.exec(path)?.[1]
  if (!sheet) return false
  try {
    const decoded = decodeURIComponent(sheet)
    return !!decoded.trim() && decoded !== '.' && decoded !== '..' && !decoded.includes(String.fromCharCode(0))
      && !/[\\/?#%]/.test(decoded) && encodeURIComponent(decoded) === sheet
  } catch {
    return false
  }
}

type NotificationShape = Pick<MetaRecordSubscriptionNotification, 'eventType' | 'sheetId' | 'recordId' | 'message'>

export function parseApprovalNotificationLink(notification: NotificationShape): ApprovalNotificationLink | null {
  if (notification.eventType !== 'notification.sent') return null
  if ((notification.sheetId ?? '').trim() || (notification.recordId ?? '').trim()) return null
  const message = typeof notification.message === 'string' ? notification.message : ''
  const breakAt = message.lastIndexOf('\n')
  if (breakAt < 0) return null
  const lastLine = message.slice(breakAt + 1).trim()
  if (!APPROVAL_PATH_LINE.test(lastLine) && !isBatchPath(lastLine)) return null
  return { text: message.slice(0, breakAt).trim(), path: lastLine }
}
