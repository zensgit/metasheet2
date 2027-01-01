// AutomationService turns BatchPushError into VALIDATION_ERROR with the original
// sentence. Match those fixed messages for both save and enable, as well as dry runs.
const refusals: Record<string, string> = {
  '请由规则创建人设置或启用合并审批。': 'Only the rule creator can change or enable this batch approval.',
  '批量下推流程或发布版本已变化，请重新选择流程。': 'The workflow or its published version has changed. Select the workflow again.',
  '请选择本表批量下推关联的流程或默认流程。': 'Choose a linked or default batch workflow for this sheet.',
  '请选择本表批量下推已关联的流程。': 'Choose a batch workflow linked to this sheet.',
  '请先在本表设置批量下推默认流程，并选择该流程。': 'Set up a default batch workflow on this sheet and select it.',
  '合并审批暂不支持配置了岗位填写的流程。': 'Batch approval cannot use workflows with post-specific input.',
  '合并审批暂不支持按负责人列分派。': 'Batch approval cannot assign by the owner column.',
  '合并审批不能使用需要填写表单或手动选择办理人的流程。': 'Choose a workflow that requires no form input or manual assignee selection.',
  '流程已变化，请在自动化设置中重新确认各环节的结果列。': 'The workflow changed. Confirm the result columns for each step in automation settings.',
  '流程不可用，请重新选择已启用的流程': 'The workflow is unavailable. Select an active workflow.',
  '当前账号没有查看审批流程的权限，请联系管理员开通。': 'Ask an administrator for permission to view this approval workflow.',
  '合并审批不能设置字段映射或填写表单。': 'Remove form data and field mappings from the batch approval.',
  '合并审批不能设置审批结果回写。': 'Batch approval does not support writing approval results back to fields.',
  '合并审批只能在合并多行中设置本表流程和等待时间，由规则创建人发起。': 'Only the sheet workflow and waits can be configured. The rule creator starts the approval.',
  '合并审批必须是规则中唯一的动作，不能搭配其他步骤。': 'Batch approval must be the only action in the rule.',
  '合并审批必须是规则中唯一的动作，不能放在分支中。': 'Use batch approval as the only action, outside any branch.',
  '请保持合并审批的流程和等待时间设置一致。': 'Use the same workflow and waits throughout the batch approval.',
  '合并审批只能模拟运行，不能发起测试审批。': 'Batch approval only supports simulation. No approval is created.',
  '等待时间须为 2 到 60 秒之间的整数。': 'Enter a whole number from 2 to 60 seconds for the wait after the last row.',
  '最长等待时间须为整数，不能短于等待时间，也不能超过 300 秒。': 'Enter a whole number of seconds between the wait after the last row and 300.',
  '合并多行需要由表中仍存在的记录触发。': 'Merging requires a trigger on a row that still exists in this sheet.',
  '只能在最外层的动作中合并多行。': 'Only top-level actions can merge rows.',
  '请将合并多行设置放在动作配置中。': 'Set up row merging in the action settings.',
  '只有站内通知、钉钉个人消息、钉钉群消息和发起审批可以合并多行。': 'Only notifications, DingTalk personal and group messages, and approvals can merge rows.',
  '合并多行设置无效。': 'Check the row merge settings.',
  '合并多行只能设置等待时间、最长等待时间和打开的视图。': 'Choose only a view and the two waits for merged messages.',
  '请选择合并消息要打开的视图。': 'Choose a view to open from the merged message.',
  '请选择本表中可打开的视图。': 'Choose an accessible view on this sheet.',
  '合并消息要打开的视图不存在或不属于本表。': 'The view is missing or belongs to another sheet. Choose another view.',
  '合并消息不能使用公开表单链接。': 'Merged messages cannot link to public forms.',
  '合并消息的标题和正文只能使用固定文字，不能引用单行数据。': 'Use fixed text without row references in merged messages.',
  '合并消息的标题不能超过 200 个字符。': 'Use at most 200 characters for the merged title.',
  '其他步骤不能引用合并消息的发送结果。': 'Other steps cannot use the result of a merged message.',
  '请选择钉钉群或对应的记录字段。': 'Choose a DingTalk group or the record field that contains it.',
  '请选择合并消息的接收人、成员组或对应的记录字段。': 'Choose a recipient, member group or corresponding record field.',
}

const batchCodes: Record<string, string> = {
  BATCH_WORKFLOW_VERSION_CHANGED: '批量下推流程或发布版本已变化，请重新选择流程。',
  BATCH_TEMPLATE_UNAVAILABLE: '流程不可用，请重新选择已启用的流程',
  BATCH_LINK_CHANGED: '请选择本表批量下推关联的流程或默认流程。',
  BATCH_POST_CHANGED: '合并审批暂不支持配置了岗位填写的流程。',
  BATCH_OWNER_CHANGED: '合并审批暂不支持按负责人列分派。',
  BATCH_HANDLER_CONFIG_CHANGED: '流程已变化，请在自动化设置中重新确认各环节的结果列。',
  BATCH_INPUT_REQUIRED: '合并审批不能使用需要填写表单或手动选择办理人的流程。',
}

export function mergeRefusalText(reason: unknown, isZh: boolean): string | null {
  if (typeof reason !== 'string') return null
  if (reason === '合并审批需要工作流执行模式（workflow_job_v1）。') {
    return isZh ? '整批审批需要工作流执行模式。' : 'Batch approval requires workflow execution mode.'
  }
  if (/^BATCH_[A-Z0-9_]+$/.test(reason) && !Object.hasOwn(batchCodes, reason)) {
    return isZh ? '请检查本表的批量下推流程设置和发起权限后重试。'
      : 'Check this sheet’s batch workflow settings and your permission to start approvals, then try again.'
  }
  const message = Object.hasOwn(batchCodes, reason) ? batchCodes[reason] : reason
  if (!Object.hasOwn(refusals, message)) return null
  return isZh ? message : refusals[message]
}
