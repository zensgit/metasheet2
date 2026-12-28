// Show only local guidance. Never interpolate server text, the executor or connection details.
const failures: Readonly<Record<string, readonly [string, string]>> = {
  YIDA_INITIALIZATION_DISABLED: [
    '更换凭据或保存连接的开关已关闭。请联系实施人员核对开关，再刷新页面。',
    'Credential changes or saved connections are off. Ask the implementation team to check the switches, then refresh.',
  ],
  YIDA_INITIALIZATION_DENIED: [
    '只有登记的负责人可以更换凭据。请用该账号登录并确认仍有集成管理员权限。',
    'Only the registered owner can change credentials. Sign in as that owner and check your integration admin permissions.',
  ],
  YIDA_INITIALIZATION_TARGET_UNAVAILABLE: [
    '这张表单的凭据不可用。刷新列表后仍不可用，请联系实施人员核对登记记录。',
    'Form credentials are unavailable. Refresh the list. If this persists, ask the implementation team to check the registration.',
  ],
  YIDA_INITIALIZATION_GENERATION_CHANGED: [
    '凭据已在别处更换。请刷新列表，核对当前代数和更换时间。',
    'The credentials changed elsewhere. Refresh the list and check the generation and time of the last change.',
  ],
  YIDA_INITIALIZATION_CONNECTION_REVOKED: [
    '所选连接已失效。请重新打开窗口，选择其他连接并测试。',
    'The selected connection is no longer available. Reopen the dialog and test a different connection.',
  ],
  YIDA_INITIALIZATION_APP_MISMATCH: [
    '所选连接属于另一个宜搭应用。请选择这张表单所在应用的连接。',
    'This connection belongs to another YiDa app. Choose a connection for the app that owns this form.',
  ],
  YIDA_INITIALIZATION_ORGANIZATION_MISMATCH: [
    '连接与表单登记的组织信息不一致。请选择组织信息相同的连接，原来未填的也要保持未填。',
    'The organization differs. Choose a connection matching the form’s registered organization, even if left blank.',
  ],
  YIDA_INITIALIZATION_EXECUTOR_MISMATCH: [
    '填写的执行人与所选连接不一致。请核对连接后重新输入完整的钉钉执行人 ID。',
    'The executor does not match the selected connection. Check the connection and retype the full DingTalk executor ID.',
  ],
  YIDA_INITIALIZATION_CONNECTION_TEST_REQUIRED: [
    '这条连接没有有效的表单测试结果。请对这张表单重新测试，通过后在 15 分钟内提交。',
    'There is no valid test for this connection and form. Test them again and submit within 15 minutes of a successful test.',
  ],
  YIDA_INITIALIZATION_SAME_CREDENTIALS: [
    '所选连接的凭据与当前凭据完全相同。请选择使用新密钥或新执行人的连接。',
    'The credentials are identical to the current ones. Check the new secret or executor and choose the updated connection.',
  ],
  YIDA_INITIALIZATION_SENDING_IN_PROGRESS: [
    '这张表单有数据正在发送。请核对推送记录。若进程已退出仍显示派送中，请按派送恢复手册核对，结果不明切勿重发。',
    'Check the delivery history for this form. If dispatch is still pending after the process stopped, follow the dispatch recovery runbook. Never resend an unconfirmed delivery.',
  ],
  YIDA_INITIALIZATION_OPEN_AUTHORIZATIONS: [
    '还有发送授权未过期或刚过期。请等最后一份授权过期满 5 分钟再提交。',
    'A send authorization is still active or just expired. Wait until 5 minutes after the last authorization expires before submitting.',
  ],
  YIDA_INITIALIZATION_COMMAND_CONFLICT: [
    '本次请求的编号已用于其他操作。请刷新列表核对更换记录，仍需更换时重新打开窗口。',
    'This request ID was already used for another operation. Refresh the list to check the last change. Reopen the dialog if needed.',
  ],
  YIDA_INITIALIZATION_ENCRYPTION_NOT_READY: [
    '服务器尚未配置好凭据加密。请联系实施人员检查加密配置后再更换。',
    'Credential encryption is not ready. Ask the implementation team to check the encryption settings before trying again.',
  ],
  YIDA_INITIALIZATION_INPUT: [
    '服务器无法识别更换信息。请刷新列表，重选连接并核对完整的执行人 ID。',
    'The server could not validate the change. Refresh the list, reselect the connection and check the full executor ID.',
  ],
  YIDA_INITIALIZATION_CONFLICT: [
    '表单登记状态与页面不一致。请刷新列表并核对目标表单。',
    'The form registration differs from this page. Refresh the list and check the target form.',
  ],
  YIDA_INITIALIZATION_CANCELLED: [
    '服务器中断了本次操作。请先刷新列表，核对凭据代数是否已变化。',
    'The server interrupted this operation. Refresh the list and check whether the credential generation changed.',
  ],
  YIDA_INITIALIZATION_INACTIVE: [
    '宜搭凭据服务未启动。请联系实施人员检查服务状态。',
    'The YiDa credential service is inactive. Ask the implementation team to check the service.',
  ],
  YIDA_INITIALIZATION_UNAVAILABLE: [
    '服务器未能确认更换结果。请刷新列表核对代数和更换时间，仍不确定时联系实施人员。',
    'The server could not confirm the change. Refresh the list and check the generation and time. If unsure, contact the implementation team.',
  ],
  YIDA_SAVED_CONNECTION_DISABLED: [
    '保存及复用连接的功能已关闭。请联系实施人员核对开关。',
    'Saved connections are off. Ask the implementation team to check the switch.',
  ],
  YIDA_SAVED_CONNECTION_DENIED: [
    '当前账号无权查看已保存连接。请用登记的负责人账号登录并检查权限。',
    'You cannot view saved connections. Sign in as the registered owner and check your access.',
  ],
  YIDA_SAVED_CONNECTION_INPUT: [
    '读取连接的请求格式有误。请刷新页面后重新打开窗口。',
    'The connection request was invalid. Refresh the page and reopen the dialog.',
  ],
  YIDA_SAVED_CONNECTION_NOT_FOUND: [
    '找不到这条已保存连接。请重新打开列表选择可用连接。',
    'The saved connection was not found. Reopen the list and choose an available connection.',
  ],
  YIDA_SAVED_CONNECTION_CONFLICT: [
    '已保存连接的信息有变化。请重新打开窗口核对连接。',
    'The saved connection has changed. Reopen the dialog to check it.',
  ],
  YIDA_SAVED_CONNECTION_VERIFY_REQUIRED: [
    '已保存连接缺少验证记录。请重新测试这条连接。',
    'The saved connection lacks verification. Test this connection again.',
  ],
  YIDA_SAVED_CONNECTION_ENCRYPTION_NOT_READY: [
    '已保存连接的加密配置不可用。请联系实施人员检查。',
    'Encryption for saved connections is unavailable. Ask the implementation team to check it.',
  ],
  YIDA_SAVED_CONNECTION_UNAVAILABLE: [
    '暂时无法读取已保存连接。请稍后重新打开窗口。',
    'Saved connections could not be loaded. Reopen the dialog in a moment.',
  ],
  YIDA_CONNECTION_TEST_DISABLED: [
    '测试连接、读取字段或保存连接的开关已关闭。请联系实施人员核对这三项开关。',
    'Connection testing, field reading or saved connections are off. Ask the implementation team to check all three switches.',
  ],
  YIDA_CONNECTION_TEST_DENIED: [
    '当前账号无权测试连接。请用登记的负责人账号登录并确认测试权限。',
    'You cannot test connections. Sign in as the registered owner and check your testing permissions.',
  ],
  YIDA_CONNECTION_TEST_APP_MISMATCH: [
    '无法测试另一个宜搭应用的连接。请选择这张表单所属应用的连接再测。',
    'The test connection belongs to another YiDa app. Select a connection for this form’s app and test again.',
  ],
  YIDA_CONNECTION_TEST_CONNECTION_REVOKED: [
    '要测试的连接已失效。请重新打开窗口，换一条连接测试。',
    'The connection to test is no longer available. Reopen the dialog and test another connection.',
  ],
  YIDA_CONNECTION_TEST_INPUT: [
    '测试请求中的表单或连接信息有误。请刷新列表，核对后再测。',
    'The form or connection details in the test are invalid. Refresh the list and check them before testing again.',
  ],
  YIDA_CONNECTION_TEST_CONFLICT: [
    '另一次测试尚未结束，或登记信息有变化。请稍后刷新列表再测。',
    'Another test is running or the registration has changed. Wait a moment, refresh the list and test again.',
  ],
  YIDA_CONNECTION_TEST_THROTTLED: [
    '测试过于频繁。请等 5 秒再测。',
    'Tests are too close together. Wait 5 seconds before testing again.',
  ],
  YIDA_CONNECTION_TEST_CANCELLED: [
    '本次测试已中断。请稍后重新测试这张表单。',
    'The test was interrupted. Test this form again in a moment.',
  ],
  YIDA_CONNECTION_TEST_INACTIVE: [
    '连接测试服务未启动。请联系实施人员检查宜搭插件。',
    'The connection test service is inactive. Ask the implementation team to check the YiDa plugin.',
  ],
  YIDA_CONNECTION_TEST_UNAVAILABLE: [
    '服务器未能完成测试。请稍后再测，仍失败时联系实施人员。',
    'The server could not complete the test. Try again shortly. If it still fails, contact the implementation team.',
  ],
  YIDA_OWNER_HTTP_INPUT: [
    '服务器无法读取本次请求。请刷新页面重试，仍失败时联系实施人员。',
    'The server could not read the request. Refresh the page and try again. If it still fails, contact the implementation team.',
  ],
  YIDA_OWNER_HTTP_DENIED: [
    '服务器未能确认账号与组织。请用登记的负责人账号登录正确的组织。',
    'The server could not verify your account and organization. Sign in to the correct organization as the registered owner.',
  ],
  YIDA_OWNER_HTTP_UNAVAILABLE: [
    '服务器暂时无法返回结果。请先刷新列表核对凭据代数，仍有疑问时联系实施人员。',
    'The server could not return a result. Refresh the list and check the generation. If unsure, contact the implementation team.',
  ],
  YIDA_INITIALIZATION_INPUT_INVALID: [
    '输入格式有误。请核对所选连接和完整的执行人 ID，去掉首尾空格。',
    'The input is invalid. Check the selected connection and full executor ID, removing any leading or trailing spaces.',
  ],
  YIDA_INITIALIZATION_STATE_UNCONFIRMED: [
    '页面尚未确认当前状态。请等操作完成，刷新页面后重新打开窗口。',
    'The current status is unconfirmed. Wait for any pending operation to finish, refresh the page and reopen the dialog.',
  ],
  YIDA_INITIALIZATION_SESSION_CHANGED: [
    '登录账号或组织已切换。请确认当前账号和组织后重新打开页面。',
    'Your account or organization changed. Check both and reopen the page.',
  ],
  UNAUTHORIZED: [
    '登录已过期。请重新登录，刷新列表核对凭据。',
    'Your session expired. Sign in again and refresh the list to check the credentials.',
  ],
  NOT_FOUND: [
    '服务器未提供此功能。请联系实施人员核对后端版本和功能开关。',
    'This feature is unavailable on the server. Ask the implementation team to check the backend version and switches.',
  ],
}

export function yidaRotationFailure(code: string): readonly [zh: string, en: string] {
  return Object.hasOwn(failures, code) ? failures[code] : [
    '无法确认操作结果。请先刷新列表核对凭据代数和更换时间。',
    'The result is unclear. Refresh the list and check the credential generation and time of the last change.',
  ]
}
