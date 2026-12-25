import type { UnifiedApprovalDTO } from '../../types/approval'

type Row = Pick<UnifiedApprovalDTO, 'status' | 'id' | 'batchPost' | 'currentNodeType'>

export function batchCompletedLabel(isZh: boolean) {
  return isZh ? '填写完成' : 'Batch completed'
}

export function batchSubmitLabel(isZh: boolean) {
  return isZh ? '提交本岗位' : 'Submit my work'
}

export function batchDeletedLabel(count: number, isZh: boolean) {
  if (isZh) return `本批有 ${count} 条记录已从表中删除，不用办理。`
  return count === 1
    ? '1 record in this batch was deleted from the table. It needs no action.'
    : `${count} records in this batch were deleted from the table. They need no action.`
}

export function isBatchPostStep(row: UnifiedApprovalDTO | undefined | null) {
  if (!row?.batchPost) return false
  return !!row.batchPost.postLabel || !row.currentNodeKey ||
    row.batchPost.postProgress.some(post => post.nodeKey === row.currentNodeKey)
}

export function isBatchPostComplete(row: Row) {
  const posts = row.batchPost?.postProgress
  return row.status === 'approved' && !!posts?.length && posts.every(post => !!post.submittedAt)
}

/** A finished assignee sees progress. The requester can review the source with sheet ACLs. */
export function showBatchSource(row: UnifiedApprovalDTO, viewerId: string | null) {
  if (!row.multitableBatchGroupId || row.batchPost?.postLabel) return false
  if (!row.batchPost || (viewerId && viewerId === row.requester?.id)) return true
  // A template can also contain a separate, ordinary handler step.
  return row.status === 'pending' && row.currentNodeType === 'handler'
    && row.canDecideCurrentNode === true && !isBatchPostStep(row)
}

export function visibleHandlerResults(row: UnifiedApprovalDTO | null | undefined, viewerId: string | null) {
  const results = row?.independentHandlerResults ?? []
  if (!row?.batchPost || (viewerId && viewerId === row.requester?.id)) return results
  return results.filter(result => result.actorId === viewerId)
}

export function batchFillTarget(row: Row) {
  const post = row.batchPost
  if (row.status !== 'pending' || row.currentNodeType !== 'handler' || !post?.sheetId || !post.postLabel) return null
  return { name: 'multitable', params: { sheetId: post.sheetId, viewId: 'batch' }, query: { batchInstance: row.id } }
}
