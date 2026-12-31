<template>
  <section ref="rootEl" class="sp-yida-setup" data-testid="stock-prep-yida-preview-panel">
    <!-- Four operator steps (T-13, owner 2026-11-23). The contract version, the status read and the rule-draft
         archive are done by the page itself and are not steps. The list is also the way between them: one step shows
         at a time, and only the reader moves on, because a step counts as done while its result is still being checked. -->
    <ol v-show="!setupDone" class="sp-yida-setup__steps" data-testid="sp-yida-steps" aria-label="宜搭配置步骤">
      <li
        v-for="step in stepGuide" :key="step.number" :data-testid="`sp-yida-step-${step.number}`" :data-state="step.state"
        :aria-current="step.state === 'current' ? 'step' : undefined"><button type="button" :data-testid="`sp-yida-step-open-${step.number}`" :aria-pressed="shownStep === step.number" @click="showStep(step.number)">{{ step.number }} {{ step.label }}<span v-if="step.state === 'done'">（已完成）</span><span v-else-if="step.state === 'current'">（当前）</span></button></li>
    </ol>
    <p ref="statusEl" data-testid="sp-yida-status">{{ statusText }}</p>
    <button v-if="showStatusRetry" type="button" data-testid="sp-yida-status-retry" :disabled="busy" @click="refresh()">重新读取状态</button>
    <p v-if="errorCode && errorCode !== YIDA_MEMBERSHIP_REQUIRED" role="alert" class="sp-yida-setup__error" data-testid="sp-yida-error">{{ errorCode }}</p>
    <StockPreparationYidaOwnerActivity
      v-if="ownerRoleEnabled || errorCode === YIDA_MEMBERSHIP_REQUIRED"
      :read-only="invalidated" @membership-required="invalidateSession(YIDA_MEMBERSHIP_REQUIRED)"
    />
    <p v-if="errorHint" data-testid="sp-yida-error-hint">{{ errorHint }}</p>
    <p v-if="connectionError && !setupDone" role="alert" class="sp-yida-setup__error" data-testid="sp-yida-connection-error">{{ connectionError }}</p>
    <!-- Issue #7066 (refresh and continue): the server keeps this admin's unfinished inputs for this form; never a credential. -->
    <div v-if="restoredDraft" class="sp-yida-setup__draft" role="status" data-testid="sp-yida-draft-restored">
      <p>已恢复 {{ restoredDraft.at }} 保存的未完成草稿（表单信息、字段映射、预演数据与数量分配）。可以继续填写，或丢弃草稿从头开始。</p>
      <p data-testid="sp-yida-draft-recheck">恢复只带回填写内容：测试连接、读取字段和预演都要重新做一遍；恢复本身不占用槽位、不代表确认、不授权、不写宜搭。</p>
      <p v-if="restoredDraft.credentialHint" data-testid="sp-yida-draft-credentials">{{ restoredDraft.credentialHint }}</p>
      <button type="button" data-testid="sp-yida-draft-continue" @click="restoredDraft = null">继续填写</button>
      <button type="button" data-testid="sp-yida-draft-discard" :disabled="busy || draftBusy || draftState === 'saving'" @click="discardDraft">丢弃草稿</button>
    </div>
    <p v-if="draftStatusText" data-testid="sp-yida-draft-status" :data-state="draftState">{{ draftStatusText }}</p>
    <button v-if="draftState === 'conflict'" type="button" data-testid="sp-yida-draft-overwrite" :disabled="draftBusy" @click="overwriteDraft">用本页内容覆盖草稿</button>

    <section v-if="state?.status === 'initialized' && state.draft" class="sp-yida-setup__summary" data-testid="sp-yida-initialized">
      <p>{{ bi('首次接入已完成。保存配置不会向宜搭发送数据。', 'First-time setup is finished. Saving settings sends nothing to Yida.') }}</p>
      <ul data-testid="sp-yida-switches">
        <li v-for="item in switches" :key="item.key" :data-switch="item.key" :data-on="item.on">{{ item.label }}{{ item.on ? bi('：已开启', ': on') : bi('：未开启', ': off') }}</li>
      </ul>
      <p data-testid="sp-yida-where-next">{{ state.multiTargetEnabled
        ? bi('请在各项目的「表设置」里配置推送目标。', 'Configure push targets under “Sheet settings” of each project.')
        : bi('多目标配置没有开启。需要实施人员在服务器上开启后，才能在项目的「表设置」里配置推送目标。', 'Multiple targets are off. The implementation team must turn them on at the server before push targets can be configured under “Sheet settings” of a project.') }}</p>
      <p v-if="archivedName" data-testid="sp-yida-archived">规则草稿已自动存档：{{ archivedName }}</p>
      <StockPrepTechnicalDetails testid="sp-yida-initialized-tech">
        <p>{{ bi('目标', 'Target') }} <code>{{ state.draft.targetRef }}</code></p>
        <p>{{ bi('草稿行数', 'Draft rows') }} <code>{{ state.draft.rowCount }}</code></p>
      </StockPrepTechnicalDetails>
    </section>

    <!-- Keep the second form separate from the first form's preview, grant and draft state. -->
    <StockPreparationYidaConnectionReuse
      v-if="state && reuseAvailable" :key="state.commandId" :state="state"
      :session-client="sessionClient" :locked="ownerSendLocked" />

    <button
      v-if="setupDone" type="button" data-testid="sp-yida-legacy-toggle" :aria-expanded="legacyShown" :disabled="ownerSendLocked"
      @click="legacyOpen = !legacyOpen">{{ bi('高级 · 旧版单行推送', 'Advanced · older single-row push') }}</button>
    <!-- Once the setup is done, its steps serve only the older single-row push. One element before and after, so that
         nothing in it remounts, and never folded while a grant is in progress. -->
    <div v-show="!setupDone || legacyShown" class="sp-yida-setup__body" data-testid="sp-yida-body">
    <!-- ── 第 1 步：表单信息与测试连接 ── -->
    <!-- v-show, never v-if: what is typed in a step stays while another one shows. -->
    <fieldset v-show="stepVisible(1)" class="sp-yida-setup__step" data-testid="sp-yida-form-info" data-step="1" :disabled="formLocked || draftBusy">
      <legend tabindex="-1">{{ reuseAvailable ? '1 原表本地预演' : '1 表单信息与测试连接' }}</legend>
      <p v-if="!reuseAvailable">凭据只在本页内存里，不保存到文件、不写日志；离开本页即清空。测试连接只换一次令牌、读一次表单字段，不写宜搭。</p>
      <!-- Issue #7066: reuse one verified application connection for the next form of the same application. -->
      <div v-if="savedConnectionsOn && !initialized" class="sp-yida-setup__connection" data-testid="sp-yida-connection">
        <label>应用连接
          <select :value="selectedConnectionId" data-testid="sp-yida-connection-select" :disabled="initialized" @change="selectConnection($event)">
            <option value="">不使用已保存连接，本次直接填写凭据</option>
            <option v-for="connection in connections" :key="connection.connectionId" :value="connection.connectionId">{{ connection.name }} · {{ connection.appType }} · {{ connection.appKeyHint }}</option>
          </select>
        </label>
        <p v-if="selectedConnection" data-testid="sp-yida-connection-summary">已选连接 {{ selectedConnection.name }}：所属组织 {{ selectedConnection.organizationId ?? '未提供' }}；宜搭应用 {{ selectedConnection.appType }}；appKey {{ selectedConnection.appKeyHint }}；默认执行人 {{ selectedConnection.executorHint }}。凭据保存在服务器，本页只显示脱敏摘要。</p>
        <p v-if="connectionAppMismatch" data-testid="sp-yida-connection-app-mismatch">当前填写的宜搭应用与所选连接不一致：请选择与该应用匹配的连接，或取消连接并为该应用输入自己的凭据重新验证。</p>
        <p v-if="usingConnection" data-testid="sp-yida-connection-hint">使用已保存连接：只需填写表单 ID（formUuid），字段映射按这张表单独配置。</p>
        <div v-if="selectedConnection && !initialized" class="sp-yida-setup__connection-actions">
          <button v-if="!replacingConnection" type="button" data-testid="sp-yida-connection-replace-open" :disabled="busy" @click="openReplace">更换已保存连接的凭据</button>
          <template v-else>
            <button type="button" data-testid="sp-yida-connection-replace-save" :disabled="busy || !mayReplaceConnection" @click="showRefusal(replaceConnection, true)">保存更换（{{ selectedConnection.appType }}）</button>
            <button type="button" data-testid="sp-yida-connection-replace-cancel" :disabled="busy" @click="cancelReplace">取消更换</button>
          </template>
          <button v-if="!pendingRevoke" type="button" data-testid="sp-yida-connection-revoke" :disabled="busy" @click="pendingRevoke = true">撤销这条连接</button>
          <template v-else>
            <button type="button" data-testid="sp-yida-connection-revoke-confirm" :disabled="busy" @click="showRefusal(revokeConnection, true)">确认撤销（服务器删除已保存的凭据）</button>
            <button type="button" data-testid="sp-yida-connection-revoke-cancel" :disabled="busy" @click="pendingRevoke = false">取消撤销</button>
          </template>
        </div>
        <p v-if="connectionNotice" data-testid="sp-yida-connection-notice">{{ connectionNotice }}</p>
      </div>
      <div class="sp-yida-setup__grid">
        <label>
          <span>appType（宜搭应用编码）<span class="sp-yida-setup__req" aria-hidden="true">*</span></span>
          <input v-model="appType" data-testid="sp-yida-app-type" :disabled="usingConnection" autocomplete="off" required aria-required="true" @change="rememberSystemTokenApp">
        </label>
        <label>
          <span>formUuid（表单 ID）<span class="sp-yida-setup__req" aria-hidden="true">*</span></span>
          <input v-model="formUuid" data-testid="sp-yida-form-uuid" autocomplete="off" required aria-required="true">
        </label>
        <label v-if="!usingConnection && !reuseAvailable">
          <span>organizationId（钉钉组织 ID，选填）</span>
          <input :value="organizationId" data-testid="sp-yida-organization" :disabled="initialized" autocomplete="off" @input="setText('organization', $event)">
        </label>
        <template v-if="!usingConnection && !reuseAvailable">
          <label v-for="field in secretFields" :key="field">
            <span>{{ field }}<span class="sp-yida-setup__req" aria-hidden="true">*</span></span>
            <input type="password" :value="material[field]" :data-testid="`sp-yida-${field}`" :disabled="initialized" autocomplete="off" spellcheck="false" required aria-required="true" @input="setMaterial(field, $event)" @paste="pasteMaterial(field, $event)">
          </label>
          <label>
            <span>userId（执行人钉钉 userId）<span class="sp-yida-setup__req" aria-hidden="true">*</span></span>
            <input :value="material.userId" data-testid="sp-yida-userId" :disabled="initialized" autocomplete="off" spellcheck="false" required aria-required="true" @input="setMaterial('userId', $event)">
          </label>
        </template>
      </div>
      <p v-if="!usingConnection && !reuseAvailable" class="sp-yida-setup__note">带 * 的六项必填；organizationId 选填，留空即不提供。appKey、appSecret、systemToken 会自动去掉首尾空白和换行；中间含空白或不可见字符时不发送。</p>
      <p v-else-if="usingConnection && !reuseAvailable" class="sp-yida-setup__note">使用已保存连接时凭据由服务器保管，本页只填表单 ID；字段映射与预演照常。</p>
      <p v-if="blockedFields.length > 0" data-testid="sp-yida-material-hint">{{ blockedFields.join('、') }} 去掉首尾空白后仍含空白、换行或不可见字符，本页不会发送；请从原处重新复制。</p>
      <button v-if="!reuseAvailable" type="button" data-testid="sp-yida-connection-test" :disabled="!mayTestConnection" @click="showRefusal(testConnection)">测试连接{{ formFieldsReadOn ? '并读取表单字段' : '' }}</button>
      <p v-if="!reuseAvailable && connectionTestBlockedReason" data-testid="sp-yida-connection-blocked">暂不能测试：{{ connectionTestBlockedReason }}</p>
      <p v-if="shownOutcome" data-testid="sp-yida-connection-result">{{ outcomeCopy[shownOutcome] }}</p>
      <p v-if="shownFormOutcome" data-testid="sp-yida-form-read-result">{{ formReadCopy }}</p>
      <p v-if="testedPairMismatch" data-testid="sp-yida-connection-mismatch">已测试的 appKey/appSecret 与当前输入不一致，请重新测试。</p>
      <p v-if="formFieldsReadOn && fieldsStale" data-testid="sp-yida-fields-stale">宜搭应用、表单或读取凭据已改，请重新测试连接并读取字段。</p>
      <p v-if="state && !formFieldsReadOn && state.status === 'ready'" data-testid="sp-yida-fields-manual">服务器未开启「读取表单字段」：第 2 步请手动填写宜搭组件 ID。</p>
      <!-- Saving one named connection after a passing read-only test (issue #7066); the server re-checks that test. -->
      <div v-if="canOfferSaveConnection" data-testid="sp-yida-connection-save">
        <label>连接名称<input v-model="connectionName" data-testid="sp-yida-connection-name" maxlength="64" autocomplete="off"></label>
        <button type="button" data-testid="sp-yida-connection-save-submit" :disabled="busy || connectionName.trim().length === 0" @click="showRefusal(saveConnection, true)">保存并命名这条连接</button>
        <p class="sp-yida-setup__note">保存后，同一宜搭应用新增表单时选择该连接、只填表单 ID；凭据由服务器加密保管。</p>
      </div>
    </fieldset>

    <!-- ── 第 2 步：字段映射 ── -->
    <fieldset v-show="stepVisible(2)" class="sp-yida-setup__step" data-testid="sp-yida-mapping" data-step="2" :disabled="localLocked || draftBusy">
      <legend tabindex="-1">2 字段映射</legend>
      <p>左边选备料字段，右边选宜搭字段。七项身份字段（项目号、图号、名称、规格、材质、版本、父组件图号）和数量必须映射，系统自动把七项身份作为业务键。</p>
      <div v-for="(row, index) in mappingRows" :key="index" class="sp-yida-setup__map-row" :data-testid="`sp-yida-map-row-${index}`">
        <label>备料字段<select v-model="row.source" :data-testid="`sp-yida-map-source-${index}`" @change="sourceChanged(row)"><option value="">请选择</option><option v-for="field in sourceOptions(index)" :key="field.source" :value="field.source">{{ field.label }}{{ field.identity || field.required ? '（必映射）' : '' }}</option></select></label>
        <label v-if="!manualTargets">宜搭字段<select :value="row.target" :data-testid="`sp-yida-map-target-${index}`" @change="targetChanged(row, $event)"><option value="">请选择</option><option v-for="field in targetOptions(index)" :key="field.fieldId" :value="field.fieldId">{{ field.label || field.fieldId }} · {{ componentLabel(field.componentName) }} · {{ field.fieldId }}</option></select></label>
        <template v-else>
          <label>宜搭组件 ID<input v-model="row.target" :data-testid="`sp-yida-map-target-${index}`" autocomplete="off" @input="fillOptions(row)"></label>
          <label>控件<select :value="row.control" :data-testid="`sp-yida-map-control-${index}`" @change="setYidaSetupControl(row, ($event.target as HTMLSelectElement).value as YidaSetupControl)"><option value="text">文本</option><option value="number">数字</option><option value="select">下拉单选</option><option value="radio">单选</option><option value="multiSelect" :disabled="stockPrepYidaSourceField(row.source)?.identity">下拉多选</option><option value="checkbox" :disabled="stockPrepYidaSourceField(row.source)?.identity">多选</option></select></label>
        </template>
        <template v-if="isYidaChoice(row.control)">
          <label>取值方式
            <select :value="row.selection?.mode ?? 'original'" :data-testid="`sp-yida-map-mode-${index}`" @change="modeChanged(row, $event)">
              <option value="raw">原样写入</option>
              <option value="original">按原值匹配</option>
            </select>
          </label>
          <p v-if="row.selection?.mode === 'raw'" class="sp-yida-setup__note">直接写入「{{ stockPrepYidaSourceField(row.source)?.label || '备料列' }}」的内容，不检查是否在宜搭选项中。</p>
          <template v-else>
            <label>选项（一行一项，与宜搭里完全一致）
              <textarea v-model="row.optionsText" :data-testid="`sp-yida-map-options-${index}`" rows="2" spellcheck="false" @input="row.filled = undefined; row.optionsEdited = draftsOn || undefined"></textarea>
            </label>
            <p v-if="optionsNote(row)" class="sp-yida-setup__note" :data-testid="`sp-yida-map-options-note-${index}`">{{ optionsNote(row) }}</p>
          </template>
        </template>
        <label><input v-model="row.yidaRequired" type="checkbox" :disabled="row.yidaRequired && requiredByForm.has(row.target)" :data-testid="`sp-yida-map-required-${index}`">宜搭里是必填</label>
        <button type="button" :data-testid="`sp-yida-map-remove-${index}`" @click="mappingRows.splice(index, 1)">移除</button>
        <div v-if="checkFor(index)" class="sp-yida-setup__map-check" :data-level="checkFor(index)!.level" :data-testid="`sp-yida-map-check-${index}`">
          <p v-if="checkFor(index)!.title !== null" :data-testid="`sp-yida-map-name-${index}`">对应宜搭字段：「{{ checkFor(index)!.title || '（无标题）' }}」 · {{ checkFor(index)!.componentLabel }} · {{ checkFor(index)!.target }}<span v-if="checkFor(index)!.level === 'ok'">（已核对）</span></p>
          <ul v-if="checkFor(index)!.flags.length > 0"><li v-for="(flag, flagIndex) in checkFor(index)!.flags" :key="flagIndex" :data-testid="`sp-yida-map-flag-${index}-${flag.code}`">{{ flagText(checkFor(index)!, flag) }}</li></ul>
        </div>
      </div>
      <button v-if="mappingRows.length < sourceFields.length" type="button" data-testid="sp-yida-map-add" @click="mappingRows.push(blankMappingRow())">添加映射行</button>
      <ul v-if="mappingIssues.length > 0" data-testid="sp-yida-map-issues"><li v-for="(issue, index) in mappingIssues" :key="index" :data-code="issue.code">{{ issue.row === null ? '' : `第 ${issue.row + 1} 行：` }}{{ bi(issue.message, issue.messageEn ?? issue.message) }}</li></ul>
    </fieldset>

    <!-- ── 第 3 步：预演 ── -->
    <fieldset v-show="stepVisible(3)" class="sp-yida-setup__step" data-testid="sp-yida-preview" data-step="3" :disabled="localLocked || draftBusy">
      <legend tabindex="-1">3 预演（只在本页，不发送）</legend>
      <details data-testid="sp-yida-rows-details" :open="rowsText.length === 0">
        <summary>预演数据（默认用合成样例）</summary>
        <button type="button" data-testid="sp-yida-example-primary" @click="loadExample">填入合成样例</button>
        <label class="sp-yida-setup__wide">本地 rows JSON（最大 128 KiB / 100 行；字段名同左侧备料字段）<textarea v-model="rowsText" data-testid="sp-yida-rows" rows="6" spellcheck="false" placeholder='[{"projectNo":"SYN-P1","componentCode":"SYN-001","quantity":1}]'></textarea></label>
      </details>
      <details data-testid="sp-yida-allocation">
        <summary>项目数量分配（可选，默认不分配）</summary>
        <p>整数模式必须整除；小数模式至多六位且不舍入。项目列表一行一个完整项目号。</p>
        <label>模式<select v-model="allocationMode" data-testid="sp-yida-allocation-mode"><option value="original">不分配（默认）</option><option value="equal_integer">整数精确均分</option><option value="equal_decimal_exact">小数精确均分（最多 6 位）</option></select></label>
        <label v-if="allocationMode !== 'original'" class="sp-yida-setup__wide">明确项目列表<textarea v-model="allocationProjectsText" data-testid="sp-yida-allocation-projects" rows="3" spellcheck="false"></textarea></label>
      </details>
      <button type="button" data-testid="sp-yida-run" :disabled="!buildResult.ok || formReadBlocksPreview" @click="runPreview">预演</button>
      <p v-if="formReadBlocksPreview" data-testid="sp-yida-preview-form-read">请先在第 1 步成功读取当前表单字段。</p>
      <p v-if="previewError" class="sp-yida-setup__error" data-testid="sp-yida-preview-error">{{ previewError }}</p>
      <section v-if="plan" data-testid="sp-yida-result">
        <p data-testid="sp-yida-summary">共 {{ plan.evidence.rowCount }} 行；计划创建 {{ plan.evidence.plannedCreate }}；无效 {{ plan.evidence.invalid }}；本地重复键 {{ plan.evidence.duplicateKeyCount }}。远端未核验，不会写入宜搭。</p>
        <p v-if="previewBlockedReason" data-testid="sp-yida-preview-blocked">还不能保存：{{ previewBlockedReason }}</p>
        <table v-if="previewSample.length > 0" data-testid="sp-yida-preview-sample">
          <caption>第 {{ previewSampleRow + 1 }} 行写进宜搭的样子（按组件 ID 写入；核对每列的值是否落在你想要的字段）</caption>
          <thead><tr><th scope="col">宜搭字段</th><th scope="col">组件 ID</th><th scope="col">写入的值</th><th scope="col">来自备料字段</th></tr></thead>
          <tbody><tr v-for="cell in previewSample" :key="cell.target" :data-testid="`sp-yida-preview-sample-${cell.target}`"><td>{{ cell.title === null ? '（未读表）' : cell.title || '（无标题）' }}</td><td>{{ cell.target }}</td><td>{{ cell.value }}</td><td>{{ cell.sourceLabel }}</td></tr></tbody>
        </table>
        <details>
          <summary>逐行结果</summary>
          <ol><li v-for="row in plan.rows" :key="row.index" :data-testid="`sp-yida-result-row-${row.index}`">{{ row.index + 1 }}. {{ row.status === 'planned_create' ? '计划创建' : '无效' }}<span v-if="row.issues.length">：{{ row.issues.map(rowIssueReason).join('；') }}</span></li></ol>
        </details>
      </section>
    </fieldset>

    <!-- ── 第 4 步：保存启用 ── -->
    <fieldset v-if="state?.status !== 'initialized'" v-show="!setupDone && shownStep === 4" class="sp-yida-setup__step" data-testid="sp-yida-save" data-step="4" :disabled="busy || draftBusy || invalidated || uncertain">
      <legend tabindex="-1">4 保存启用</legend>
      <p>保存后，凭据由服务器加密封存，规则草稿会自动下载为 JSON 文件。</p>
      <label>
        <span>人工审核编号<span class="sp-yida-setup__req" aria-hidden="true">*</span></span>
        <input :value="reviewRef" data-testid="sp-yida-review" autocomplete="off" required aria-required="true" @input="setText('review', $event)">
      </label>
      <section v-if="keyChecks.length > 0" data-testid="sp-yida-key-check">
        <h4>主要字段核对（保存后不能修改）</h4>
        <ul><li v-for="check in keyChecks" :key="check.source" :data-level="check.level" :data-testid="`sp-yida-key-check-${check.source}`">{{ check.sourceLabel }} → {{ check.title === null ? '' : `「${check.title || '（无标题）'}」` }}{{ check.target }}：{{ check.level === 'ok' ? '已核对' : check.level === 'blocked' ? bi('请返回第 2 步修改', 'Edit the mapping in step 2') : check.level === 'review' ? '请核对（见第 2 步提示）' : '未读表，无法自动核对' }}</li></ul>
        <label v-if="keyCheckNeedsAck"><input :checked="keyCheckAck" type="checkbox" data-testid="sp-yida-key-check-ack" @change="setKeyCheckAck">{{ keyChecks.some(check => check.level === 'review') ? '我已逐项核对标「请核对」的主要字段，ID 对应的就是要写入的那一列' : '我已对照宜搭表单逐项确认以上组件 ID' }}</label>
      </section>
      <label v-if="testedPairMismatch && !formFieldsReadOn"><input :checked="overrideTested" type="checkbox" data-testid="sp-yida-connection-override" @change="setOverride">不重新测试，仍按当前 appKey/appSecret 保存（owner 明确决定）</label>
      <div class="sp-yida-setup__save-action">
        <p id="sp-yida-save-confirmation">点击即确认你已核对宜搭表单和执行人，并同意这张表单永久占用一个槽位，不能删除或改绑其他表单。{{ ownerRoleEnabled ? '登记账号固定，平台管理员可以更换负责人。' : '登记账号固定。' }}表单凭据可由负责人另行更换，该功能默认关闭。本次仅保存配置，不向宜搭发送数据。</p>
        <button type="button" class="sp-yida-setup__primary" data-testid="sp-yida-save-submit" aria-describedby="sp-yida-save-confirmation" :disabled="!maySave" @click="showRefusal(save)">确认并保存启用</button>
      </div>
      <p v-if="saveBlockedReason" data-testid="sp-yida-save-blocked">暂不能保存：{{ saveBlockedReason }}</p>
    </fieldset>
    <!-- Outside the fieldsets, which are disabled while a request runs. -->
    <div v-if="!setupDone" class="sp-yida-setup__step-nav">
      <button v-if="shownStep > 1" type="button" data-testid="sp-yida-prev" @click="showStep(shownStep - 1)">{{ bi('上一步', 'Back') }}</button>
      <button v-if="shownStep < 4" type="button" data-testid="sp-yida-next" @click="showStep(shownStep + 1)">{{ bi('下一步', 'Next') }}</button>
    </div>
    <details v-if="ruleArchiveText" data-testid="sp-yida-rule-archive">
      <summary>规则草稿（只读，自动存档的内容）</summary>
      <textarea :value="ruleArchiveText" readonly rows="6" spellcheck="false" data-testid="sp-yida-rule-archive-text"></textarea>
    </details>

    <section v-if="state?.status === 'initialized' && (state.sendEnabled || ownerSendOpen)" data-testid="sp-yida-owner-entry">
      <p v-if="ownerRoleEnabled">以下是独立的服务器确认流程，只有获任命的宜搭负责人可以使用。本页预演不授予发送权限。</p>
      <p v-else>以下是独立的服务器确认流程，仅当前目标的 owner 且具备集成管理员权限可用；本页预演不是发送许可。</p>
      <p v-if="!persistentInput" data-testid="sp-yida-owner-needs-preview">单行发送确认需要本页的预演结果：请先在第 3 步预演一次。</p>
      <button v-if="!ownerSendOpen" type="button" data-testid="sp-yida-owner-open" :disabled="!persistentInput" @click="ownerSendOpen = true">{{ bi('打开旧版单行推送确认', 'Open the older single-row push') }}</button>
      <StockPreparationYidaOwnerSendPanel
        v-if="ownerSendOpen" :draft-input="persistentInput" :multi-target="state.multiTargetEnabled" :owner-role-enabled="ownerRoleEnabled"
        @locked-change="ownerSendLocked = $event" @draft-saved="rememberSavedInputs"
      />
    </section>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { YIDA_MEMBERSHIP_REQUIRED, yidaMembershipMessage } from '../../../services/integration/yidaOwnerActivity'
import StockPreparationYidaOwnerActivity from './StockPreparationYidaOwnerActivity.vue'
import { buildYidaStaticPlan, createYidaProtocolExample, parseYidaStaticRows, validateYidaStaticConfig, YidaStaticPlanError, type YidaProtocolConfig, type YidaStaticPlan, type YidaStaticRowIssue } from '../../../../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { buildYidaProjectAllocationPreview, YidaAllocationError, type YidaProjectAllocationPreview } from '../../../../../../plugins/plugin-integration-core/lib/stock-preparation-yida-allocation.mjs'
import { exportYidaRuleTemplate } from '../../../../../../plugins/plugin-integration-core/lib/yida-rule-template.mjs'
import StockPrepTechnicalDetails from './StockPrepTechnicalDetails.vue'
import StockPreparationYidaConnectionReuse from './StockPreparationYidaConnectionReuse.vue'
import StockPreparationYidaOwnerSendPanel from './StockPreparationYidaOwnerSendPanel.vue'
import { useWorkbenchDraft } from './workbenchDrafts'
import { createYidaInitializationClient, YidaInitializationClientError, yidaCredentialHasInnerBlank,
  type YidaConnectionTestOutcome, type YidaConnectionTestForm, type YidaConnectionTestResult, type YidaFormFieldDefinition,
  type YidaFormReadRejection, type YidaFormReadRejectionCategory, type YidaInitializationMaterial, type YidaInitializationState,
  type YidaSavedConnection, type YidaSetupDraftContent } from '../../../services/integration/yidaInitialization'
import type { YidaOwnerDraftInput } from '../../../services/integration/yidaOwner'
import { blankMappingRow, buildYidaSetupConfig, defaultMappingRows, dropRawForProject, fitsYidaSetupControl, mappableYidaFields, setYidaSetupControl, STOCK_PREP_YIDA_SOURCE_FIELDS,
  stockPrepYidaSourceField, yidaComponentLabel, yidaControlOf, yidaIdentityHint, yidaIdentityHintEn, type YidaSetupControl, type YidaSetupMappingRow } from '../../../services/integration/yidaSetupMapping'
import { isYidaChoice, yidaOptionDifference } from '../../../services/integration/yidaTargetSettings'
import { checkYidaMappings, yidaMappingFlagText, type YidaMappingCheck, type YidaMappingCheckFlag } from '../../../services/integration/yidaMappingCheck'

/** What the server last said about the setup, for the page around this panel. */
const emit = defineEmits<{ phase: [phase: 'reading' | 'unconfirmed' | 'closed' | 'setup' | 'enabled' | 'multi-target-off'] }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en

type AllocationMode = 'original' | 'equal_integer' | 'equal_decimal_exact'
const sourceFields = STOCK_PREP_YIDA_SOURCE_FIELDS
const secretFields = ['appKey', 'appSecret', 'systemToken'] as const
type SecretField = typeof secretFields[number]

// ── form info and credentials (browser memory only) ────────────────────────────────────────────────
const appType = ref(''), formUuid = ref(''), organizationId = ref(''), reviewRef = ref('')
const material = reactive<Record<keyof YidaInitializationMaterial, string>>({ appKey: '', appSecret: '', systemToken: '', userId: '' })
// appKey/appSecret/systemToken go out without surrounding whitespace (a paste often brings a hidden line break; the
// server refuses padding). The inner text is never changed: whitespace or an invisible character inside blocks sending.
function sendable(field: SecretField): string { return material[field].trim() }
// When the token is entered first, bind it after the operator finishes entering the application ID.
let systemTokenApp = ''
function rememberSystemTokenApp(): void { systemTokenApp = sendable('systemToken') ? appType.value.trim() : '' }
watch(() => material.systemToken, rememberSystemTokenApp, { flush: 'sync' })
const blockedFields = computed(() => secretFields.filter(field => yidaCredentialHasInnerBlank(material[field])))
function clearPrivate(): void {
  forgetTestedPair()
  for (const field of Object.keys(material) as Array<keyof YidaInitializationMaterial>) material[field] = ''
  organizationId.value = ''; reviewRef.value = ''
  fieldsStale.value = false
}

// ── server status: read automatically, never a step ─────────────────────────────────────────────────
const state = shallowRef<YidaInitializationState | null>(null)
// Only the opt-in status read supplies this bit. Keep it after successful initialization.
const ownerRoleEnabled = ref(false)
// ── saved application connections (issue #7066) ──────────────────────────────────────────────────────
const connections = shallowRef<readonly YidaSavedConnection[]>([])
const selectedConnectionId = ref(''), connectionName = ref(''), replacingConnection = ref(false)
const pendingRevoke = ref(false), connectionNotice = ref(''), connectionError = ref('')
const selectedConnection = computed(() => connections.value.find(connection => connection.connectionId === selectedConnectionId.value) ?? null)
// While replacing, the connection stays selected but its material is typed again (and tested) for the same application.
const usingConnection = computed(() => selectedConnection.value !== null && !replacingConnection.value)
const connectionAppMismatch = computed(() => selectedConnection.value !== null && appType.value.trim() !== ''
  && selectedConnection.value.appType !== appType.value.trim())
const commandId = ref<string | null>(null)
const busy = ref(false), uncertain = ref(false), invalidated = ref(false), errorCode = ref(''), probeErrorCode = ref('')
const retriesLeft = ref(0)
let retryTimer: ReturnType<typeof setTimeout> | null = null
let generation = 0
let client: ReturnType<typeof createYidaInitializationClient> | null = null
const formFieldsReadOn = computed(() => state.value?.formFieldsReadEnabled === true)
const savedConnectionsOn = computed(() => state.value?.savedConnectionsEnabled === true)
const initialized = computed(() => state.value?.status === 'initialized')
const reuseAvailable = computed(() => initialized.value && savedConnectionsOn.value && !invalidated.value && !uncertain.value)
const formLocked = computed(() => busy.value || invalidated.value || uncertain.value || ownerSendLocked.value)
// Steps 2 and 3 are local only (no request, no credential): they stay editable while the status is being read.
const localLocked = computed(() => ownerSendLocked.value)

function invalidateSession(code?: string): void {
  generation += 1; client?.dispose(); client = null; clearRetry()
  clearPrivate(); state.value = null; commandId.value = null
  ownerRoleEnabled.value = false
  busy.value = false; uncertain.value = false; invalidated.value = true; probeErrorCode.value = ''
  connectionNotice.value = ''; connectionError.value = ''
  // Issue #7066: another account, tenant or a lost permission must not see this admin's draft on screen either.
  if (draftsOn.value || draftTouched) resetDraftInputs()
  stopDrafts()
  errorCode.value = code ?? 'YIDA_INITIALIZATION_SESSION_CHANGED'
}
function sessionClient(): ReturnType<typeof createYidaInitializationClient> {
  if (invalidated.value) throw new YidaInitializationClientError('YIDA_INITIALIZATION_SESSION_CHANGED')
  if (!client) client = createYidaInitializationClient({ onInvalidated: invalidateSession })
  client.assertCurrentSession()
  return client
}
function editAllowed(): boolean {
  if (busy.value || uncertain.value || invalidated.value || state.value?.status === 'initialized') return false
  try { sessionClient(); return true } catch { clearPrivate(); return false }
}
function setMaterial(field: keyof YidaInitializationMaterial, event: Event): void {
  if (editAllowed()) material[field] = (event.target as HTMLInputElement).value
}
function pasteMaterial(field: keyof YidaInitializationMaterial, event: ClipboardEvent): void {
  event.preventDefault()
  if (editAllowed() && event.clipboardData) material[field] = event.clipboardData.getData('text')
}
// R-107 revision (2026-12-04): organizationId is optional. A blank input is an explicit omission: the key is left out of
// the request (never '' and never a default organization). Anything else is sent exactly as typed and checked by the
// client and the server, so padding or an over-long value is still refused. Initialization and save-connection share it.
function suppliedOrganization(): { organizationId?: string } {
  return organizationId.value.trim() ? { organizationId: organizationId.value } : {}
}
function setText(field: 'review' | 'organization', event: Event): void {
  if (!editAllowed()) return
  const value = (event.target as HTMLInputElement).value
  if (field === 'review') reviewRef.value = value
  else organizationId.value = value
}
function clearRetry(): void { if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null } }
// After an unconfirmed POST or a failed read the page re-reads by itself (2 s, 5 s, 10 s); only then does it
// offer one 「重新读取状态」 button. A read never allocates a new command and never infers absence.
const RETRY_DELAYS = [2000, 5000, 10000]
function scheduleRetry(): void {
  clearRetry()
  if (invalidated.value || retriesLeft.value <= 0) return
  const delay = RETRY_DELAYS[RETRY_DELAYS.length - retriesLeft.value]
  retriesLeft.value -= 1
  retryTimer = setTimeout(() => { retryTimer = null; void refresh(false) }, delay)
}
async function refresh(manual = true): Promise<void> {
  if (busy.value || invalidated.value) return
  if (manual) retriesLeft.value = 0
  clearRetry()
  const active = generation
  busy.value = true; errorCode.value = ''; probeErrorCode.value = ''
  const wasUncertain = uncertain.value
  uncertain.value = true
  try {
    const result = await sessionClient().observe()
    if (active !== generation) return
    // A different command means a different slot state: what was typed for the old one is dropped.
    if (commandId.value !== null && result.commandId !== commandId.value) clearPrivate()
    commandId.value = result.commandId; state.value = result; uncertain.value = false; retriesLeft.value = 0
    ownerRoleEnabled.value = result.ownerRoleEnabled === true
    if (result.status === 'initialized') {
      // Activation removes the setup draft. A status read cannot confirm whose edits won.
      if (draftLoaded) lastSavedText = ''
      clearPrivate()
      stopDrafts()
    }
    if (result.status === 'ready' && (result.savedConnectionsEnabled || result.setupDraftsEnabled)) void loadConnectionsThenDraft()
    if (draftState.value === 'pending' && draftTimer === null) scheduleDraft()
  } catch (error) {
    if (active !== generation) return
    errorCode.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
    // A read that never answered leaves the earlier knowledge as it was (unknown stays unknown).
    uncertain.value = wasUncertain || state.value === null
    scheduleRetry()
  } finally { if (active === generation) busy.value = false }
}
const showStatusRetry = computed(() => !invalidated.value && !busy.value && retriesLeft.value === 0 && retryTimer === null
  && (uncertain.value || state.value === null) && errorCode.value !== '')
const statusText = computed(() => {
  if (errorCode.value === YIDA_MEMBERSHIP_REQUIRED) return bi(yidaMembershipMessage.zh, yidaMembershipMessage.en)
  if (invalidated.value) return errorCode.value.endsWith('_DENIED') ? '当前登录账号不是宜搭锚点 owner 或没有权限；请用锚点 owner 账号登录。' : '登录会话已变化；请刷新页面。'
  if (busy.value && state.value === null) return '正在读取服务器状态…'
  if (showStatusRetry.value) return '服务器状态未确认，自动重新读取已停止；确认之前不能保存。'
  if (uncertain.value) return '服务器状态未确认，系统正在自动重新读取；确认之前不能保存。'
  if (!state.value) return '尚未读到服务器状态。'
  if (state.value.credentialUnavailable) return bi('第一张表单的凭据不可用。', 'The credentials for the first form are unavailable.')
  if (state.value.status === 'initialized' && saveIssue.value === 'refused') {
    return bi('其他窗口已启用表单。本页修改未保存。', 'Another window enabled the form. Your edits were not saved.')
  }
  if (state.value.status === 'initialized' && saveIssue.value === 'unknown') {
    return bi('表单已启用。本页提交结果未确认，请核对。', 'The form is enabled. Check whether your submission was saved.')
  }
  if (state.value.status === 'initialized') return '这张表单已保存启用。'
  return '服务器已就绪：可以填写表单信息并测试连接。'
})

// ── 测试连接 (+ form fields) ────────────────────────────────────────────────────────────────────────
const outcomeCopy: Readonly<Record<YidaConnectionTestOutcome, string>> = Object.freeze({
  ok: 'appKey/appSecret 有效：钉钉发了令牌（令牌已在服务器丢弃）。',
  upstream_rejected: '钉钉有应答但没有发令牌：最常见是 appKey/appSecret 不匹配，也可能是限流或网络中间设备拦截，系统无法区分。',
  unreachable: '连不上钉钉：DNS、TLS、建立连接或重定向失败；出网被防火墙丢弃也显示为这一类。与凭据无关。',
  timeout: '已连上但 12 秒内钉钉没有应答：可能是钉钉或中间网络慢；与凭据无关。',
})
const refusalHints: Readonly<Record<string, string>> = Object.freeze({
  YIDA_INITIALIZATION_RESPONSE_INVALID: '页面无法解析 MetaSheet 返回的测试结果。请让实施人员按本次点击时间核对后端 YIDA_CONNECTION_TEST_RESULT 日志，确认换令牌和读取字段的结果。',
  YIDA_CONNECTION_TEST_DISABLED: '服务器的测试连接（或读取表单字段）开关现在是关的；系统已重新读取状态。未向钉钉发出请求。',
  YIDA_CONNECTION_TEST_DENIED: '服务器拒绝：当前登录不是部署指定的 owner、租户不符或已无管理员权限；本页材料已清空。未向钉钉发出请求。',
  YIDA_CONNECTION_TEST_CONFLICT: '另一次测试正在进行，或这张表单已保存启用；系统已重新读取状态。未向钉钉发出请求。',
  YIDA_CONNECTION_TEST_THROTTLED: '两次测试至少间隔约 5 秒，请稍候再点。未向钉钉发出请求。',
  YIDA_CONNECTION_TEST_INPUT: '服务器拒绝了请求格式（appType/formUuid 只能含字母、数字、下划线、连字符；userId 不能有首尾空白）。未向钉钉发出请求。',
  YIDA_CONNECTION_TEST_INACTIVE: '服务器上的测试连接组件没有启用（插件未加载，或安装包缺少探针组件）。请稍后重试一次，仍然出现再请服务器操作员检查。',
  YIDA_CONNECTION_TEST_CANCELLED: '服务器中途取消了本次测试；无法确定钉钉是否已收到请求，令牌不会被保留。可稍后重试。',
  YIDA_CONNECTION_TEST_UNAVAILABLE: '服务器未能完成本次测试；无法确定钉钉是否已收到请求，令牌不会被保留。请稍后重试一次。',
  YIDA_INITIALIZATION_CANCELLED: '页面 15 秒内没有收到服务器答复，已停止等待；无法确定钉钉是否已收到请求。可稍后重试。',
  YIDA_INITIALIZATION_UNAVAILABLE: '没有收到服务器的有效答复（网络或服务器故障）。可稍后重试。',
})
const saveHints: Readonly<Record<string, string>> = Object.freeze({
  YIDA_INITIALIZATION_ENCRYPTION_NOT_READY: '本次保存未写入数据：服务器的 ENCRYPTION_KEY / ENCRYPTION_SALT 未正确配置（为空、相同或用了默认值）。请服务器操作员按安装手册配置并重启后端，然后重新填写并保存。',
  YIDA_INITIALIZATION_FORM_READ_REQUIRED: '服务器未确认当前凭据和映射对应的字段读取结果。请重新填写凭据、读取字段并预演后保存。',
})
const refusedField = ref('')
const errorHint = computed(() => {
  if (errorCode.value === '') return ''
  if (errorCode.value === 'YIDA_OWNER_HTTP_REFRESH_REQUIRED' || errorCode.value === 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED') {
    return bi('请刷新页面后重试。', 'Refresh the page and try again.')
  }
  if (errorCode.value === 'YIDA_INITIALIZATION_IDENTITY_ALTERED') {
    return bi(yidaIdentityHint(refusedField.value || '第 2 步的业务键字段'), yidaIdentityHintEn(refusedField.value || 'key field in step 2'))
  }
  if (errorCode.value === 'YIDA_INITIALIZATION_REQUIRED_FIELD') {
    return bi('宜搭必填字段未填全。请重新读表，补齐映射和预演数据。',
      'A required YiDa field is missing. Read the form again and check the mapping and preview data.')
  }
  if (errorCode.value.startsWith('YIDA_CONNECTION_TEST_') || errorCode.value === probeErrorCode.value) return refusalHints[errorCode.value] ?? ''
  // The server gives a missing owner registration and a passing fault the same code.
  if (errorCode.value === 'YIDA_INITIALIZATION_UNAVAILABLE' && !state.value) return '可能是网络或服务器暂时故障，也可能是服务器还没有登记接入负责人。重新读取后仍是这样，请实施人员先在服务器上核对登记。'
  return saveHints[errorCode.value] ?? ''
})
// The pair sent for the shown outcome and the pair that got 'ok' are NON-reactive copies, never exposed to the
// template or devtools state; only a version counter is reactive.
const connectionOutcome = ref<YidaConnectionTestOutcome | ''>(''), overrideTested = ref(false), testedVersion = ref(0)
let testedPair: { appKey: string; appSecret: string } | null = null
let outcomePair: { appKey: string; appSecret: string } | null = null
// A saved-connection test has no typed pair: its outcome belongs to the connection id it was run with.
let outcomeConnection: string | null = null
const formRead = shallowRef<NonNullable<YidaConnectionTestResult['formRead']> | null>(null)
const fieldsStale = ref(false)
const initializedForm = shallowRef<{ appType: string; formUuid: string; fields: readonly YidaFormFieldDefinition[] } | null>(null)
const yidaFields = computed(() => {
  if (!initialized.value) return formFieldsReadOn.value && formRead.value?.outcome === 'ok' ? formRead.value.fields : []
  const form = initializedForm.value
  return form && form.appType === appType.value.trim() && form.formUuid === formUuid.value.trim() ? form.fields : []
})
let formInputsVersion = 0
function forgetTestedPair(): void { testedPair = null; outcomePair = null; outcomeConnection = null; testedVersion.value += 1; overrideTested.value = false; connectionOutcome.value = ''; formRead.value = null }
const testedPairMismatch = computed(() => testedVersion.value >= 0 && testedPair !== null
  && (testedPair.appKey !== sendable('appKey') || testedPair.appSecret !== sendable('appSecret')))
const shownOutcome = computed(() => {
  if (testedVersion.value < 0) return ''
  if (outcomeConnection !== null) return usingConnection.value && selectedConnectionId.value === outcomeConnection ? connectionOutcome.value : ''
  return outcomePair !== null && outcomePair.appKey === sendable('appKey') && outcomePair.appSecret === sendable('appSecret') ? connectionOutcome.value : ''
})
const shownFormOutcome = computed(() => formFieldsReadOn.value && shownOutcome.value !== '' ? formRead.value?.outcome ?? '' : '')
const currentFormReadOk = computed(() => shownOutcome.value === 'ok' && shownFormOutcome.value === 'ok')
const formReadBlocksPreview = computed(() => state.value?.status === 'ready' && formFieldsReadOn.value && !currentFormReadOk.value)
// Issue #7062: name the refusal class DingTalk gave, plus its HTTP status and error code (values-free), so the owner
// knows which of appKey permission / systemToken / userId / appType / formUuid to check first.
const formReadRejectionHints: Readonly<Record<YidaFormReadRejectionCategory, string>> = Object.freeze({
  permission_denied: '钉钉拒绝了读取表单字段：权限不足。先查钉钉开发者后台这个应用是否已开通「宜搭表单数据读权限」（开通后要等审批生效）；若已开通，再查 userId 是否有这个宜搭应用的权限（建议用宜搭应用管理员）。',
  auth_failed: '钉钉拒绝了读取表单字段：访问令牌无效。appKey/appSecret 刚换到了令牌，多半是钉钉侧临时问题，请稍后重试；反复出现请联系钉钉支持并附上下面的错误码。',
  invalid_request: '钉钉拒绝了读取表单字段：请求参数不对。请逐项核对 systemToken（宜搭应用设置里复制，首尾无空格）、userId（钉钉用户 userId，不是手机号或 unionId）、appType（APP_ 开头）、formUuid（FORM- 开头）。',
  not_found: '钉钉拒绝了读取表单字段：找不到这张表单或应用。请核对 appType 和 formUuid 是否来自同一个宜搭应用，表单是否已发布、未删除。',
  throttled: '钉钉拒绝了读取表单字段：调用太频繁被限流。请等一分钟后再试。',
  server_error: '钉钉拒绝了读取表单字段：钉钉服务端出错。与填写的值无关，请稍后重试。',
  unexpected_response: '钉钉的应答不是预期的表单字段格式（可能是代理页面、表单字段过多或接口格式变化）。请把下面的错误码交给实施人员。',
})
function formReadRejectionCopy(rejection: YidaFormReadRejection | undefined): string {
  if (!rejection) return '钉钉拒绝了读取表单字段：常见原因是钉钉应用没有开通「宜搭表单数据读权限」、systemToken 或 userId 不对、appType/formUuid 填错，或 userId 没有这个宜搭应用的权限；系统无法区分。'
  const accessKeyMismatch = [rejection.code, rejection.subcode].some(code =>
    code === 'accessKeyNotMatch' || code === 'invalidParameter.parameter.accessKeyNotMatch')
  let hint = formReadRejectionHints[rejection.category]
  if (rejection.category === 'invalid_request' && accessKeyMismatch) {
    hint = '钉钉报告目标宜搭应用的访问凭证不匹配。请核对 systemToken 与当前 appType、formUuid 是否来自同一个宜搭应用，并在「部署运维」中重新复制该应用的 systemToken。'
  } else if (rejection.category === 'unexpected_response' && rejection.httpStatus !== null && rejection.httpStatus >= 200 && rejection.httpStatus < 300) {
    hint = '钉钉已应答，但 MetaSheet 未能从应答中解析出表单字段。请将本次诊断信息交给实施人员核对接口返回格式。'
  }
  const detail = [rejection.httpStatus === null ? '' : `HTTP ${rejection.httpStatus}`,
    rejection.code === null ? '' : `错误码 ${rejection.code}`, rejection.subcode === null ? '' : `子错误码 ${rejection.subcode}`].filter(Boolean)
  return detail.length > 0 ? `${hint}（${detail.join('，')}）` : hint
}
const formReadCopy = computed(() => {
  const read = formRead.value
  if (!read) return ''
  if (read.outcome === 'ok') {
    const usable = mappableYidaFields(read.fields).length
    if (usable === 0) return '已完成表单读取，可映射字段为 0 个。请确认表单中备料所需的字段位于主表，并使用单行文本、多行文本、数值、下拉单选或单选组件。'
    return `已读到这张表单的 ${read.fields.length} 个字段（可映射 ${usable} 个），第 2 步可直接选择。这也说明 systemToken、userId、appType、formUuid 能读取这张表单；写入权限要到首次发送才验证。`
  }
  if (read.outcome === 'not_attempted') return 'appKey/appSecret 没通过，未读取表单字段。'
  if (read.outcome === 'upstream_rejected') return formReadRejectionCopy(read.rejection)
  if (read.outcome === 'unreachable') return '读取表单字段时连不上钉钉；与凭据无关，可稍后重试。'
  return '读取表单字段超时（12 秒内没有应答）；可稍后重试。'
})
watch([() => material.appKey, () => material.appSecret], () => { overrideTested.value = false }, { flush: 'sync' })
const formTargetReady = computed(() => /^[A-Za-z0-9_-]{1,128}$/u.test(appType.value.trim()) && /^[A-Za-z0-9_-]{1,128}$/u.test(formUuid.value.trim())
  && sendable('systemToken').length > 0 && material.userId.length > 0 && material.userId.trim() === material.userId)
const connectionTestBlockedReason = computed(() => {
  if (state.value?.status === 'initialized') return saveIssue.value ? statusText.value : '这张表单已保存启用；测试连接只在保存之前可用。'
  if (invalidated.value) return ''
  if (busy.value) return '请求进行中，请稍候。'
  if (uncertain.value || !state.value || !commandId.value) return '服务器状态还没确认，系统正在读取。'
  if (state.value.connectionTestEnabled !== true) return '服务器未开启测试连接：请服务器管理员在 docker\\app.env 打开测试开关并用包内脚本重启后端，本页会在重新打开时读到新状态。'
  if (usingConnection.value) {
    // A saved connection already holds the four values: only the form has to be named, and its fields must be readable.
    if (!formFieldsReadOn.value) return '服务器未开启「读取表单字段」：使用已保存连接读取新表单需要该开关。'
    if (connectionAppMismatch.value) return '当前填写的宜搭应用与所选连接不一致。'
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(appType.value.trim()) || !/^[A-Za-z0-9_-]{1,128}$/u.test(formUuid.value.trim())) return '请填写 appType 和 formUuid。'
    return ''
  }
  if (material.appKey.trim().length === 0 || material.appSecret.trim().length === 0) return '请先填写 appKey 和 appSecret。'
  if (blockedFields.value.some(field => field === 'appKey' || field === 'appSecret')) return 'appKey 或 appSecret 含不可发送的字符。'
  if (formFieldsReadOn.value && appType.value.trim() && !sendable('systemToken')) return '请在当前宜搭应用的「部署运维」中复制 systemToken，填入后重新测试。'
  if (formFieldsReadOn.value && !formTargetReady.value) return '读取表单字段还需要 appType、formUuid、systemToken 和 userId（userId 不能有首尾空白）。'
  if (formFieldsReadOn.value && blockedFields.value.includes('systemToken')) return 'systemToken 含不可发送的字符。'
  return ''
})
const mayTestConnection = computed(() => connectionTestBlockedReason.value === '' && !invalidated.value)
async function testConnection(): Promise<void> {
  if (!mayTestConnection.value || !commandId.value) return
  const active = generation
  const testedFormInputsVersion = formInputsVersion
  const sent = { appKey: sendable('appKey'), appSecret: sendable('appSecret') }
  const connection = usingConnection.value ? selectedConnection.value : null
  const candidateForm: YidaConnectionTestForm | null = formFieldsReadOn.value && !connection
    ? { appType: appType.value.trim(), formUuid: formUuid.value.trim(), systemToken: sendable('systemToken'), userId: material.userId } : null
  const savedForm = formFieldsReadOn.value && connection ? { appType: connection.appType, formUuid: formUuid.value.trim() } : null
  const target = candidateForm ?? savedForm
  busy.value = true; errorCode.value = ''; probeErrorCode.value = ''; forgetTestedPair()
  connectionError.value = ''; connectionNotice.value = ''
  if (candidateForm) rememberSystemTokenApp()
  if (target) clearPreview()
  let refreshAfter = false
  try {
    const tested = connection && savedForm
      ? await sessionClient().testConnection({ commandId: commandId.value, mode: 'saved', connectionId: connection.connectionId, form: { ...savedForm } })
      : await sessionClient().testConnection({ commandId: commandId.value, mode: 'candidate', material: { ...sent }, ...(candidateForm ? { form: { ...candidateForm } } : {}) })
    if (active !== generation || (target && testedFormInputsVersion !== formInputsVersion)) return
    connectionOutcome.value = tested.outcome
    outcomeConnection = connection ? connection.connectionId : null
    outcomePair = connection ? null : { ...sent }
    if (tested.outcome === 'ok' && !connection) testedPair = { ...sent }
    if (tested.formRead && target) {
      formRead.value = tested.formRead
      fieldsStale.value = false
      if (tested.formRead.outcome === 'ok') adoptFields(tested.formRead.fields)
    }
    testedVersion.value += 1
  } catch (error) {
    if (active === generation) {
      errorCode.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
      probeErrorCode.value = errorCode.value
      refreshAfter = errorCode.value === 'YIDA_CONNECTION_TEST_DISABLED' || errorCode.value === 'YIDA_CONNECTION_TEST_CONFLICT'
    }
  } finally { if (active === generation) busy.value = false }
  // The page re-reads the status itself where the old flow said 「请手动 GET」; typed values are kept.
  if (refreshAfter && active === generation) { const code = errorCode.value; await refresh(false); if (!errorCode.value) { errorCode.value = code; probeErrorCode.value = code } }
}
function setOverride(event: Event): void { if (editAllowed()) overrideTested.value = (event.target as HTMLInputElement).checked }

// ── 字段映射 ───────────────────────────────────────────────────────────────────────────────────────
const mappingRows = reactive<YidaSetupMappingRow[]>(defaultMappingRows([]))
const manualTargets = computed(() => !formFieldsReadOn.value || formRead.value?.outcome !== 'ok')
watch(
  [() => appType.value.trim(), () => formUuid.value.trim(), () => sendable('systemToken'), () => material.userId,
    () => sendable('appKey'), () => sendable('appSecret')],
  ([app, form], [oldApp, oldForm]) => {
    formInputsVersion += 1
    if (systemTokenApp && app !== systemTokenApp) material.systemToken = ''
    if (formRead.value !== null) {
      formRead.value = null
      fieldsStale.value = true
      if (formFieldsReadOn.value) clearPreview()
    }
    if ((oldApp && app !== oldApp) || (oldForm && form !== oldForm)) {
      // Component IDs and their settings belong to the previous form, including manually chosen IDs.
      for (const row of mappingRows) Object.assign(row, blankMappingRow(row.source), { filled: undefined, selection: undefined, optionsEdited: undefined })
    }
  },
  { flush: 'sync' },
)
const mappable = computed(() => mappableYidaFields(yidaFields.value))
const requiredByForm = computed(() => new Set(mappable.value.filter(field => field.required === true).map(field => field.fieldId)))
function componentLabel(name: string): string { return yidaComponentLabel(name) }
function formOptionsOf(row: YidaSetupMappingRow): readonly string[] | undefined {
  return yidaFields.value.find(field => field.fieldId === row.target)?.options
}
// Fills an empty list from the form. Only text this page filled in itself is replaced, or cleared when the row moves
// to another field; typed or restored text stays, also when it equals the form's list.
function fillOptions(row: YidaSetupMappingRow): void {
  if (row.selection?.mode === 'raw' || (draftsOn.value && row.optionsEdited)) return
  const text = formOptionsOf(row)?.join('\n')
  if (row.optionsText !== row.filled?.text) row.filled = undefined
  else if (text || row.target !== row.filled.target) row.optionsText = ''
  if (!row.optionsText.trim()) {
    row.filled = text ? { target: row.target, text } : undefined
    if (text) row.optionsText = text
  }
}
function modeChanged(row: YidaSetupMappingRow, event: Event): void {
  if ((event.target as HTMLSelectElement).value === 'raw') row.selection = { mode: 'raw' }
  else { delete row.selection; fillOptions(row) }
}
function optionsNote(row: YidaSetupMappingRow): string {
  const options = formOptionsOf(row)
  if (!options || !isYidaChoice(row.control)) return ''
  const { added, gone, repeated } = yidaOptionDifference(row.optionsText, options)
  if (!added.length && !gone.length && !repeated.length) return `选项已从宜搭表单读取，共 ${options.length} 个，与填写的一致。`
  return ['与从宜搭表单读取的选项不一致，请核对。', added.length ? `表单里有、这里没有：${added.join('、')}。` : '',
    gone.length ? `这里有、表单里没有：${gone.join('、')}。` : '', repeated.length ? `这里重复填写：${repeated.join('、')}。` : ''].join('')
}
// A fresh field list fills in only the rows the operator has not chosen yet, and drops a choice that is not on this form.
function adoptFields(fields: readonly YidaFormFieldDefinition[]): void {
  const ids = new Set(mappableYidaFields(fields).map(field => field.fieldId))
  const defaults = defaultMappingRows(fields)
  for (const row of mappingRows) {
    if (row.target && !ids.has(row.target)) row.target = ''
    if (!row.target) {
      const match = defaults.find(candidate => candidate.source === row.source && candidate.target && !mappingRows.some(other => other.target === candidate.target))
      if (match) { row.target = match.target; setYidaSetupControl(row, match.control) }
    } else {
      const field = fields.find(candidate => candidate.fieldId === row.target)
      const control = field ? yidaControlOf(field.componentName) : null
      if (control) setYidaSetupControl(row, control)
    }
    if (requiredByForm.value.has(row.target)) row.yidaRequired = true
    fillOptions(row)
  }
}
function sourceOptions(index: number) {
  return sourceFields.filter(field => field.source === mappingRows[index]?.source || !mappingRows.some(row => row.source === field.source))
}
function targetOptions(index: number) {
  const own = mappingRows[index]
  const source = own ? stockPrepYidaSourceField(own.source) : undefined
  return mappable.value.filter(field => {
    const control = yidaControlOf(field.componentName)
    if (source && (!control || !fitsYidaSetupControl(source, control))) return false
    return field.fieldId === own?.target || !mappingRows.some(row => row.target === field.fieldId)
  })
}
function sourceChanged(row: YidaSetupMappingRow): void {
  const field = stockPrepYidaSourceField(row.source)
  if (field) row.yidaRequired = row.yidaRequired || field.required
  if (manualTargets.value && field) setYidaSetupControl(row, field.type === 'number' ? 'number' : row.control === 'number' ? 'text' : row.control)
  dropRawForProject(row)
  fillOptions(row)
}
function targetChanged(row: YidaSetupMappingRow, event: Event): void {
  if (requiredByForm.value.has(row.target)) row.yidaRequired = stockPrepYidaSourceField(row.source)?.required ?? false
  row.target = (event.target as HTMLSelectElement).value
  const field = yidaFields.value.find(candidate => candidate.fieldId === row.target)
  const control = field ? yidaControlOf(field.componentName) : null
  if (control) setYidaSetupControl(row, control)
  if (field?.required) row.yidaRequired = true
  fillOptions(row)
}
const buildResult = computed(() => buildYidaSetupConfig({ appType: appType.value, formUuid: formUuid.value, rows: mappingRows, fields: yidaFields.value }))
const mappingIssues = computed(() => buildResult.value.ok ? [] : buildResult.value.issues)
// Issue #7092: is each chosen ID the column the operator means? Checked against the directory of the CURRENT form only
// (a change of application, form or reading credentials drops the read), and always by ID, never by title.
const currentCatalog = computed(() => formFieldsReadOn.value && formRead.value?.outcome === 'ok' ? formRead.value.fields : null)
const mappingChecks = computed(() => checkYidaMappings(mappingRows, currentCatalog.value))
function checkFor(index: number): YidaMappingCheck | undefined { return mappingChecks.value.find(check => check.row === index) }
function flagText(check: YidaMappingCheck, flag: YidaMappingCheckFlag): string {
  const zh = yidaMappingFlagText(check, flag)
  if (flag.code === 'YIDA_INITIALIZATION_IDENTITY_ALTERED') return bi(zh, yidaIdentityHintEn(check.sourceLabel))
  if (flag.code === 'YIDA_INITIALIZATION_REQUIRED_FIELD') return bi(zh, 'Keep this required field checked.')
  return zh
}
const keyChecks = computed(() => mappingChecks.value.filter(check => check.key))
// A slot is permanent: a key field that is flagged, or that could not be checked, is confirmed by hand before saving.
const keyCheckNeedsAck = computed(() => !keyChecks.value.some(check => check.level === 'blocked')
  && keyChecks.value.some(check => check.level !== 'ok'))
const keyCheckAck = ref(false)
// Any change of the mapping (any row, any setting) or of what the checks say withdraws the confirmation.
watch(() => JSON.stringify([mappingRows, keyChecks.value.map(check => [check.source, check.target, check.level, check.flags.map(flag => flag.code)])]),
  () => { keyCheckAck.value = false })
function setKeyCheckAck(event: Event): void { if (editAllowed()) keyCheckAck.value = (event.target as HTMLInputElement).checked }

// ── 预演 ───────────────────────────────────────────────────────────────────────────────────────────
const rowsText = ref('')
const allocationMode = ref<AllocationMode>('original')
const allocationProjectsText = ref('')
const plan = ref<YidaStaticPlan | null>(null)
const allocationPreview = ref<YidaProjectAllocationPreview | null>(null)
const previewError = ref('')
const persistentInput = ref<YidaOwnerDraftInput | null>(null)
const ownerSendOpen = ref(false), ownerSendLocked = ref(false)
function clearPreview(): void {
  plan.value = null; allocationPreview.value = null; previewError.value = ''; persistentInput.value = null
  if (!ownerSendLocked.value) ownerSendOpen.value = false
}
watch([appType, formUuid, mappingRows, rowsText, allocationMode, allocationProjectsText], clearPreview, { deep: true, flush: 'sync' })
function loadExample(): void { rowsText.value = createYidaProtocolExample('primary').text }
function rowIssueReason(issue: YidaStaticRowIssue): string {
  const labels: Record<string, string> = {
    KEY_MISSING: '业务键缺失', FIELD_REQUIRED: '必填字段缺失', FIELD_TYPE: '字段类型不符', DUPLICATE_LOCAL_KEY: '本地业务键重复',
    FIELD_OPTION_INVALID: '选项不在宜搭选项里', FIELD_NUMBER_INVALID: '数字无效',
  }
  if (issue.code === 'FIELD_OPTION_INVALID') {
    const row = mappingRows.find(item => item.source === issue.fields?.[0]?.source)
    if (row?.selection?.mode === 'raw') labels.FIELD_OPTION_INVALID = '原样写入限 128 个字符，首尾不能有空格，不能含控制字符'
    else if (row?.source !== 'projectNo') labels.FIELD_OPTION_INVALID += '，可改用「原样写入」'
  }
  const fields = (issue.fields ?? []).map(field => stockPrepYidaSourceField(field.source ?? '')?.label ?? field.source ?? field.target)
  return [labels[issue.code] ?? issue.code, ...fields].join('：')
}
function allocationSettings() {
  return { mode: allocationMode.value as Exclude<AllocationMode, 'original'>, projects: allocationProjectsText.value.split(/\r?\n/u),
    projectField: 'projectNo', quantityField: 'quantity' }
}
function capture(config: YidaProtocolConfig): void {
  const current = plan.value
  // R-71 ⑦.3: only a clean v2 create preview may become the initialization draft.
  if (!current || current.evidence.invalid !== 0 || current.evidence.duplicateKeyCount !== 0 || current.rows.length === 0
    || current.rows.some(row => row.status !== 'planned_create') || (allocationPreview.value?.issues.length ?? 0) !== 0) return
  persistentInput.value = JSON.parse(JSON.stringify({ config, rowsText: rowsText.value,
    allocation: allocationMode.value === 'original' ? { mode: 'original' } : allocationSettings() })) as YidaOwnerDraftInput
}
function runPreview(): void {
  if (formReadBlocksPreview.value) return
  clearPreview()
  const built = buildResult.value
  if (!built.ok) { previewError.value = '字段映射还没完成（见第 2 步）。'; return }
  if (rowsText.value.trim().length === 0) loadExample()
  const checked = validateYidaStaticConfig(built.config)
  if (!checked.valid) { previewError.value = `映射没有通过合同校验：${checked.issues.map(issue => issue.code).join('、')}`; return }
  const config = checked.normalized as YidaProtocolConfig
  try {
    if (allocationMode.value !== 'original') {
      const preview = buildYidaProjectAllocationPreview({ config, rowsText: rowsText.value, allocation: allocationSettings() })
      allocationPreview.value = preview; plan.value = preview.plan
    } else {
      plan.value = buildYidaStaticPlan({ config, rows: parseYidaStaticRows(rowsText.value, config) })
    }
    capture(config)
  } catch (error) {
    previewError.value = error instanceof YidaStaticPlanError || error instanceof YidaAllocationError ? `预演数据没有通过：${error.code}` : '预演数据没有通过：请检查 rows JSON。'
  }
}
// Issue #7092: the first row as YiDa would receive it (the planned payload, after any allocation), each value under the
// YiDa title of the field it lands in. Browser only; the values are the operator's own preview rows.
const previewSampleRow = computed(() => plan.value?.rows.findIndex(row => row.status === 'planned_create' && row.payload) ?? -1)
const previewSample = computed(() => {
  const built = buildResult.value, row = previewSampleRow.value >= 0 ? plan.value?.rows[previewSampleRow.value] : undefined
  if (!built.ok || !row?.payload) return []
  const payload = row.payload
  return built.config.fieldMap.filter(entry => Object.prototype.hasOwnProperty.call(payload, entry.target)).map(entry => {
    const field = currentCatalog.value?.find(candidate => candidate.fieldId === entry.target)
    return { target: entry.target, title: currentCatalog.value === null ? null : field ? field.label.trim() : '',
      value: String(payload[entry.target]), sourceLabel: stockPrepYidaSourceField(entry.source)?.label ?? entry.source }
  })
})
const previewBlockedReason = computed(() => {
  const current = plan.value
  if (!current || persistentInput.value) return ''
  if ((allocationPreview.value?.issues.length ?? 0) !== 0) return '项目数量分配有拒因。'
  if (current.evidence.duplicateKeyCount !== 0) return `有 ${current.evidence.duplicateKeyCount} 行本地业务键重复。`
  if (current.evidence.invalid !== 0) return `有 ${current.evidence.invalid} 行无效（展开「逐行结果」查看原因）。`
  return '预演结果没有可创建的行。'
})

// ── 保存启用 (initialization; the rule draft is archived automatically) ───────────────────────────────
const ruleArchiveText = ref(''), archivedName = ref('')
const saveBlockedReason = computed(() => {
  if (!state.value || uncertain.value) return '服务器状态还没确认。'
  if (state.value.status !== 'ready') return ''
  if (draftsOn.value) {
    if (draftState.value === 'off' || draftState.value === 'saving' || draftBusy.value) {
      return bi('请等草稿同步完成。', 'Wait for the draft to sync.')
    }
    if (['conflict', 'refresh', 'unavailable'].includes(draftState.value)) {
      return bi('请刷新页面后核对草稿。', 'Refresh the page and check the draft.')
    }
  }
  if (!appType.value.trim() || !formUuid.value.trim()) return '第 1 步的表单信息没有填完。'
  if (usingConnection.value) {
    if (!selectedConnection.value) return '请选择应用连接。'
    if (connectionAppMismatch.value) return '表单的应用与所选连接不一致。'
  } else {
    if (!(['appKey', 'appSecret', 'systemToken', 'userId'] as const).every(field => material[field].trim().length > 0)) return '第 1 步的四项凭据没有填完。'
    if (blockedFields.value.length > 0) return '有凭据含不可发送的字符。'
  }
  if (formReadBlocksPreview.value) return '请在第 1 步成功读取当前表单字段。'
  if (shownOutcome.value !== 'ok' && !(testedPairMismatch.value && overrideTested.value)) return '第 1 步的测试连接还没有通过。'
  if (!persistentInput.value) return '第 3 步的预演还没有通过。'
  if (keyCheckNeedsAck.value && !keyCheckAck.value) return '请在上方「主要字段核对」逐项核对后勾选确认。'
  if (!reviewRef.value) return '请填写人工审核编号。'
  return ''
})
const maySave = computed(() => !busy.value && !invalidated.value && !uncertain.value && state.value?.status === 'ready'
  && !!commandId.value && saveBlockedReason.value === '' && (!testedPairMismatch.value || overrideTested.value))
function archiveRuleDraft(input: YidaOwnerDraftInput): void {
  // 「规则草稿在保存时自动存档」: the rules only (no target, rows or credential), downloaded once.
  try {
    const { target: _target, ...rules } = input.config as YidaProtocolConfig
    const chosen = input.allocation as { mode: AllocationMode; projectField?: string; quantityField?: string }
    // The rule template keeps the allocation roles, never the project list.
    const allocation = chosen.mode === 'original' ? { mode: 'original' as const }
      : { mode: chosen.mode, projectField: chosen.projectField, quantityField: chosen.quantityField }
    ruleArchiveText.value = exportYidaRuleTemplate({ rules, allocation })
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/gu, '')
    const name = `yida-rule-draft-${formUuid.value.trim()}-${stamp}.json`
    if (typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(new Blob([ruleArchiveText.value], { type: 'application/json' }))
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = name; anchor.click()
      URL.revokeObjectURL(url)
    }
    archivedName.value = name
  } catch { archivedName.value = '' }
}
const saveIssue = ref<'refused' | 'unknown' | null>(null)
async function save(): Promise<void> {
  if (!maySave.value || !persistentInput.value || !commandId.value) return
  const active = generation
  const version = draftsOn.value ? { expectedDraftVersion: draftVersion } : {}
  clearDraftTimer()
  const draft = JSON.parse(JSON.stringify(persistentInput.value)) as YidaOwnerDraftInput
  const submittedForm = { appType: appType.value.trim(), formUuid: formUuid.value.trim(),
    fields: yidaFields.value.filter(field => field.required === true) }
  const submittedSources = mappingRows.map(row => stockPrepYidaSourceField(row.source)?.label)
  refusedField.value = ''
  archiveRuleDraft(draft)
  busy.value = true; uncertain.value = true; errorCode.value = ''; probeErrorCode.value = ''
  try {
    // Issue #7066: with a saved connection the browser names the connection; the server seals its own material.
    const pending = usingConnection.value && selectedConnection.value
      ? sessionClient().initialize({ commandId: commandId.value, ...version, connectionId: selectedConnection.value.connectionId, draft,
        attestation: { kind: 'owner-reviewed-target', reviewRef: reviewRef.value } })
      : sessionClient().initialize({ commandId: commandId.value, ...version, material: { appKey: sendable('appKey'),
        appSecret: sendable('appSecret'), systemToken: sendable('systemToken'), userId: material.userId }, draft,
        attestation: { kind: 'owner-reviewed-target', reviewRef: reviewRef.value, ...suppliedOrganization(), executionIdentity: material.userId } })
    // The request owns its detached strings; the inputs no longer hold them.
    clearPrivate()
    // Steps 2 and 3 remain editable while initialization or its status reread is pending.
    const submittedText = JSON.stringify(draftContent())
    const result = await pending
    if (active !== generation) return
    saveIssue.value = null
    lastSavedText = submittedText
    initializedForm.value = submittedForm
    state.value = result; uncertain.value = false
    if (result.status === 'initialized') stopDrafts()
  } catch (error) {
    if (active === generation) {
      errorCode.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
      saveIssue.value = error instanceof YidaInitializationClientError && !error.replyLost
        && !['YIDA_INITIALIZATION_UNAVAILABLE', 'YIDA_INITIALIZATION_CANCELLED'].includes(error.code) ? 'refused' : 'unknown'
      if (errorCode.value === 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED') draftState.value = 'refresh'
      if (error instanceof YidaInitializationClientError && error.code === 'YIDA_INITIALIZATION_IDENTITY_ALTERED' && error.fieldIndex !== undefined) {
        refusedField.value = submittedSources[error.fieldIndex] || `第 ${error.fieldIndex + 1} 行`
      }
      // Unknown outcome: never retried as a POST; the status is re-read until it is known.
      retriesLeft.value = RETRY_DELAYS.length
    }
  } finally { if (active === generation) { clearPrivate(); busy.value = false } }
  if (active === generation && uncertain.value) {
    const code = errorCode.value
    await refresh(false)
    if (active === generation && !errorCode.value && (saveIssue.value === 'refused' || !initialized.value)) errorCode.value = code
  }
}

// ── saved application connections (issue #7066) ─────────────────────────────────────────────────────
// The browser holds the list (id, name, appType, organization, masked hints) and never a credential. Saving and
// replacing need the server's own evidence that the same material just read this application; each action re-reads
// the list afterwards so another window's change shows up.
async function loadConnections(): Promise<void> {
  if (!savedConnectionsOn.value || invalidated.value || !client) return
  const active = generation
  try {
    const loaded = await sessionClient().listConnections()
    if (active !== generation) return
    connections.value = loaded
    if (!loaded.some(connection => connection.connectionId === selectedConnectionId.value) && !replacingConnection.value) selectedConnectionId.value = ''
  } catch (error) {
    if (active === generation) connectionError.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
  }
}
function selectConnection(event: Event): void {
  if (!editAllowed()) return
  const value = (event.target as HTMLSelectElement).value
  selectedConnectionId.value = value
  replacingConnection.value = false; pendingRevoke.value = false; connectionNotice.value = ''; connectionError.value = ''
  forgetTestedPair()
  const connection = connections.value.find(candidate => candidate.connectionId === value)
  if (!connection) return
  // The connection's own application and organization; the form is what is typed next.
  appType.value = connection.appType
  organizationId.value = connection.organizationId ?? ''
  for (const field of secretFields) material[field] = ''
  material.userId = ''
  fieldsStale.value = formRead.value !== null
}
function openReplace(): void {
  if (!editAllowed() || !selectedConnection.value) return
  replacingConnection.value = true; pendingRevoke.value = false
  connectionNotice.value = ''; connectionError.value = ''
  forgetTestedPair()
}
function cancelReplace(): void {
  replacingConnection.value = false
  for (const field of Object.keys(material) as Array<keyof YidaInitializationMaterial>) material[field] = ''
  forgetTestedPair(); connectionNotice.value = ''; connectionError.value = ''
}
async function replaceConnection(): Promise<void> {
  const connection = selectedConnection.value
  if (!connection || !mayReplaceConnection.value) return
  const active = generation
  busy.value = true; connectionError.value = ''; connectionNotice.value = ''
  try {
    const replaced = await sessionClient().replaceConnection(connection.connectionId, { expectedVersion: connection.version,
      material: { appKey: sendable('appKey'), appSecret: sendable('appSecret'), systemToken: sendable('systemToken'), userId: material.userId } })
    if (active !== generation) return
    connections.value = connections.value.map(candidate => candidate.connectionId === replaced.connectionId ? replaced : candidate)
    connectionNotice.value = `已更换连接「${replaced.name}」的凭据（第 ${replaced.version} 代）。已登记表单的凭据不会随之更换。`
    replacingConnection.value = false; forgetTestedPair(); clearPrivate()
    await loadConnections()
  } catch (error) {
    if (active !== generation) return
    connectionError.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
  } finally { if (active === generation) busy.value = false }
}
async function revokeConnection(): Promise<void> {
  const connection = selectedConnection.value
  if (!connection) return
  const active = generation
  busy.value = true; connectionError.value = ''; connectionNotice.value = ''
  try {
    await sessionClient().revokeConnection(connection.connectionId, connection.version)
    if (active !== generation) return
    connectionNotice.value = `已撤销 ${connection.name}：服务器不再保留它的凭据。`
    selectedConnectionId.value = ''; pendingRevoke.value = false; replacingConnection.value = false
    forgetTestedPair(); clearPrivate()
    await loadConnections()
  } catch (error) {
    if (active !== generation) return
    connectionError.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
  } finally { if (active === generation) busy.value = false }
}
// A connection may only be saved or replaced from a candidate test of exactly these four values that also read a form.
const canOfferSaveConnection = computed(() => savedConnectionsOn.value && !usingConnection.value && !replacingConnection.value
  && currentFormReadOk.value && !initialized.value && !invalidated.value)
const maySaveConnection = computed(() => canOfferSaveConnection.value && !busy.value && connectionName.value.trim().length > 0
  && appType.value.trim().length > 0)
const mayReplaceConnection = computed(() => replacingConnection.value && currentFormReadOk.value && !busy.value
  && selectedConnection.value !== null && appType.value.trim() === selectedConnection.value.appType)
async function saveConnection(): Promise<void> {
  if (!maySaveConnection.value) return
  const active = generation
  busy.value = true; connectionError.value = ''; connectionNotice.value = ''
  try {
    const saved = await sessionClient().saveConnection({ name: connectionName.value.trim(), appType: appType.value.trim(),
      ...suppliedOrganization(), material: { appKey: sendable('appKey'), appSecret: sendable('appSecret'),
        systemToken: sendable('systemToken'), userId: material.userId } })
    if (active !== generation) return
    connections.value = [...connections.value, saved].sort((left, right) => left.name.localeCompare(right.name, 'zh'))
    connectionNotice.value = `已保存连接「${saved.name}」。同一宜搭应用新增表单时，选择它并只填表单 ID。`
    connectionName.value = ''
    selectedConnectionId.value = saved.connectionId
  } catch (error) {
    if (active !== generation) return
    connectionError.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
  } finally { if (active === generation) busy.value = false }
}

// ── setup draft: refresh and continue (issue #7066) ──────────────────────────────────────────────────
// The server keeps this admin's unfinished inputs for this target form. What is kept is exactly YidaSetupDraftContent: no
// appKey/appSecret/systemToken/userId, no token, no test outcome, field list, preview result or acknowledgement. Nothing
// is put in browser storage or the URL. Restoring fills the inputs only; the test, field read and preview run again.
type DraftState = 'off' | 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'conflict' | 'refresh' | 'unavailable'
const draftState = ref<DraftState>('off'), draftSavedAt = ref(''), draftBusy = ref(false)
const restoredDraft = ref<{ at: string; credentialHint: string } | null>(null)
const draftsOn = computed(() => state.value?.setupDraftsEnabled === true && state.value.status === 'ready')
let draftVersion = 0, draftLoaded = false, draftTouched = false, draftTimer: ReturnType<typeof setTimeout> | null = null
let draftWriting = false, draftAgain = false, draftLoading = false, lastSavedText = ''
let draftWriteUncertain = false
const DRAFT_DELAY = 1500
// Earlier releases read the same text field. An empty string inherits the catalog,
// while a single newline represents an explicit clear and validates as zero options.
const clearedOptions = '\n'
function draftContent(): YidaSetupDraftContent {
  return { appType: appType.value, formUuid: formUuid.value, organizationId: usingConnection.value ? '' : organizationId.value,
    connectionId: usingConnection.value && selectedConnection.value ? selectedConnection.value.connectionId : '',
    mappingRows: mappingRows.map(row => ({ source: row.source, target: row.target, control: row.control,
      ...(row.selection?.mode === 'raw' ? { selection: row.selection } : {}),
      optionsText: row.optionsEdited && !row.optionsText ? clearedOptions : row.optionsText === row.filled?.text ? '' : row.optionsText,
      yidaRequired: row.yidaRequired })),
    rowsText: rowsText.value, allocationMode: allocationMode.value, allocationProjectsText: allocationProjectsText.value, reviewRef: reviewRef.value }
}
// What an untouched page holds: never stored as a draft of its own.
const blankDraftText = JSON.stringify(draftContent())
function rememberSavedInputs(): void { lastSavedText = JSON.stringify(draftContent()) }
useWorkbenchDraft(() => {
  if (draftWriting || draftWriteUncertain) return true
  // Credentials never enter the draft. Only check whether any typed input would be lost.
  if (!initialized.value && !usingConnection.value
    && (connectionName.value || material.userId || secretFields.some(key => !!material[key]))) return true
  const baseline = invalidated.value ? blankDraftText : lastSavedText || blankDraftText
  return JSON.stringify(draftContent()) !== baseline
})
function clearDraftTimer(): void { if (draftTimer !== null) { clearTimeout(draftTimer); draftTimer = null } }
function stopDrafts(): void {
  clearDraftTimer(); draftLoaded = false; draftWriting = false; draftAgain = false; draftWriteUncertain = false
  restoredDraft.value = null; draftState.value = 'off'
}
function resetDraftInputs(): void {
  appType.value = ''; formUuid.value = ''; organizationId.value = ''; reviewRef.value = ''; selectedConnectionId.value = ''
  mappingRows.splice(0, mappingRows.length, ...defaultMappingRows([]))
  rowsText.value = ''; allocationMode.value = 'original'; allocationProjectsText.value = ''
}
const draftStatusText = computed(() => {
  if (draftState.value === 'saved') return `草稿已保存（${draftSavedAt.value}）：刷新页面后可以接着填。凭据不随草稿保存；正式生效仍要第 4 步「保存启用」。`
  if (draftState.value === 'pending' || draftState.value === 'saving') return '尚未同步：草稿正在保存…'
  if (draftState.value === 'error') return bi('尚未同步，无法确认草稿是否已保存。下次修改时会自动重试。', 'Save unconfirmed. Your next edit will retry.')
  if (draftState.value === 'conflict') return bi('另一个窗口已保存草稿。本页修改未保存，请刷新后核对。', 'Another window saved the draft. Your edits are unsaved. Refresh to check.')
  if (draftState.value === 'refresh') return bi('草稿未同步，请刷新页面后重试。', 'Draft not synced. Refresh the page and try again.')
  if (draftState.value === 'unavailable') return bi('无法读取草稿，暂不能同步或保存启用。请保留本页修改，刷新后核对。',
    'Could not read the draft. Sync and activation are paused. Keep a copy of your edits and refresh to check.')
  return ''
})
function clock(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false })
}
async function loadConnectionsThenDraft(): Promise<void> {
  if (savedConnectionsOn.value) await loadConnections()
  if (draftsOn.value && !draftLoaded) await loadDraft()
}
async function loadDraft(): Promise<void> {
  if (!draftsOn.value || invalidated.value || !client || draftLoading) return
  const active = generation
  draftLoading = true
  try {
    const found = await sessionClient().readDraft()
    if (active !== generation || !draftsOn.value) return
    if (found) {
      if (draftTouched || material.userId || secretFields.some(key => !!material[key])) {
        draftLoaded = true; draftState.value = 'conflict'; return
      }
      applyDraft(found.content)
      const connection = found.content.connectionId ? connections.value.find(item => item.connectionId === found.content.connectionId) : undefined
      const credentialHint = found.connectionDropped || (found.content.connectionId && !connection)
        ? '草稿里的已保存连接已撤销或你已无权使用：请重新选择应用连接，或重新填写 appKey、appSecret、systemToken、userId 后测试连接。'
        : connection ? `已选回应用连接「${connection.name}」：凭据由服务器保管，请重新测试连接并读取字段。`
          : '凭据不随草稿保存：请重新填写 appKey、appSecret、systemToken、userId，再测试连接并读取字段。'
      restoredDraft.value = { at: clock(found.updatedAt), credentialHint }
      rememberSavedInputs()
      draftSavedAt.value = clock(found.updatedAt); draftState.value = 'saved'
    } else draftState.value = 'idle'
    draftVersion = found?.version ?? 0
    draftLoaded = true
    if (!found && draftTouched) scheduleDraft()
  } catch (error) {
    if (active !== generation) return
    if (!(error instanceof YidaInitializationClientError && error.code === 'YIDA_INITIALIZATION_SESSION_CHANGED')) draftState.value = 'unavailable'
  } finally { if (active === generation) draftLoading = false }
}
function applyDraft(content: YidaSetupDraftContent): void {
  const connection = content.connectionId ? connections.value.find(item => item.connectionId === content.connectionId) : undefined
  selectedConnectionId.value = connection ? connection.connectionId : ''
  appType.value = connection ? connection.appType : content.appType
  formUuid.value = content.formUuid
  organizationId.value = (connection ? connection.organizationId : content.organizationId) ?? ''
  reviewRef.value = content.reviewRef
  rowsText.value = content.rowsText
  allocationMode.value = content.allocationMode
  allocationProjectsText.value = content.allocationProjectsText
  // Last: a change of application or form above blanks the mapping rows of the previous form.
  const restored = content.mappingRows.map(row => ({ ...blankMappingRow(row.source), target: row.target,
    ...(row.selection ? { selection: row.selection } : {}),
    control: row.control as YidaSetupMappingRow['control'], optionsText: row.optionsText === clearedOptions ? '' : row.optionsText,
    ...(row.optionsText && !row.optionsText.trim() ? { optionsEdited: true as const } : {}), yidaRequired: row.yidaRequired }))
  mappingRows.splice(0, mappingRows.length, ...restored)
}
function scheduleDraft(): void {
  if (!draftsOn.value || !draftLoaded || invalidated.value || draftState.value === 'conflict' || draftState.value === 'refresh') return
  if (draftWriting) { draftAgain = true; return }
  clearDraftTimer()
  const text = JSON.stringify(draftContent())
  if (!draftWriteUncertain && (text === lastSavedText || (draftVersion === 0 && text === blankDraftText))) {
    if (draftState.value === 'pending') draftState.value = draftVersion ? 'saved' : 'idle'
    return
  }
  draftState.value = 'pending'
  draftTimer = setTimeout(() => { draftTimer = null; if (!draftBusy.value) void flushDraft() }, DRAFT_DELAY)
}
async function flushDraft(overwriteVersion?: number): Promise<void> {
  if (draftWriting) { draftAgain = true; return }
  if (!draftsOn.value || !draftLoaded || invalidated.value || uncertain.value
    || (draftState.value === 'conflict' && overwriteVersion === undefined) || draftState.value === 'refresh') return
  const active = generation
  const content = draftContent(), text = JSON.stringify(content)
  if (overwriteVersion === undefined && !draftWriteUncertain && text === lastSavedText) {
    draftState.value = draftVersion ? 'saved' : 'idle'
    return
  }
  draftWriting = true; draftState.value = 'saving'
  try {
    const saved = await sessionClient().writeDraft({ expectedVersion: overwriteVersion ?? draftVersion, content })
    if (active !== generation || !draftLoaded) return
    draftVersion = saved.version; lastSavedText = text; draftWriteUncertain = false
    draftSavedAt.value = clock(saved.updatedAt)
    draftAgain = JSON.stringify(draftContent()) !== text
    draftState.value = draftAgain ? 'pending' : 'saved'
  } catch (error) {
    if (active !== generation || !draftLoaded) return
    const code = error instanceof YidaInitializationClientError ? error.code : ''
    draftWriteUncertain = true
    draftState.value = code === 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED' ? 'refresh'
      : code === 'YIDA_SETUP_DRAFT_CONFLICT' || overwriteVersion !== undefined ? 'conflict' : 'error'
  } finally {
    if (active === generation) {
      draftWriting = false
      if (draftAgain) { draftAgain = false; scheduleDraft() }
    }
  }
}
watch(() => JSON.stringify(draftContent()), () => { draftTouched = true; scheduleDraft() })
async function overwriteDraft(): Promise<void> {
  if (!draftsOn.value || draftBusy.value || draftState.value !== 'conflict') return
  const active = generation
  draftBusy.value = true
  try {
    const current = await sessionClient().readDraft()
    if (active !== generation || !draftLoaded) return
    await flushDraft(current?.version ?? 0)
  } catch { if (active === generation && draftLoaded) draftState.value = 'conflict' }
  finally { if (active === generation) draftBusy.value = false }
}
async function discardDraft(): Promise<void> {
  if (busy.value || draftBusy.value || draftWriting || !draftLoaded || draftVersion < 1) return
  const active = generation
  draftBusy.value = true
  try {
    await sessionClient().discardDraft(draftVersion)
    if (active !== generation || !draftLoaded) return
    clearDraftTimer(); restoredDraft.value = null
    forgetTestedPair(); clearPrivate(); resetDraftInputs()
    draftVersion = 0; lastSavedText = JSON.stringify(draftContent()); draftTouched = false; draftWriteUncertain = false
    draftState.value = 'idle'
  } catch (error) {
    if (active !== generation || !draftLoaded) return
    const code = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'
    draftWriteUncertain = true
    if (code === 'YIDA_SETUP_DRAFT_CONFLICT' || code === 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED') {
      clearDraftTimer()
      draftState.value = code === 'YIDA_SETUP_DRAFT_CONFLICT' ? 'conflict' : 'refresh'
    } else {
      connectionError.value = code
      if (draftState.value === 'pending') scheduleDraft()
      else if (draftState.value === 'saved') draftState.value = 'error'
    }
  } finally { if (active === generation) draftBusy.value = false }
}

// ── step guide (display only) ───────────────────────────────────────────────────────────────────────
const stepGuide = computed(() => {
  const initialized = state.value?.status === 'initialized'
  const tested = formFieldsReadOn.value ? currentFormReadOk.value : shownOutcome.value === 'ok'
  const done = [initialized || tested, initialized || buildResult.value.ok, initialized || persistentInput.value !== null, initialized]
  const current = done.indexOf(false)
  return ['表单信息与测试连接', '字段映射', '预演', '保存启用'].map((label, index) => ({ number: index + 1, label,
    state: done[index] ? 'done' : index === current ? 'current' : 'todo' }))
})

// ── what shows (display only) ────────────────────────────────────────────────────────────────────────
const rootEl = ref<HTMLElement | null>(null)
const shownStep = ref(1)
/** Stays true once the setup is known to be done: a later refusal or session change never brings the steps back. */
const setupDone = ref(false)
watch(initialized, done => {
  if (done) setupDone.value = true
}, { flush: 'sync' })
const legacyOpen = ref(false)
const legacyShown = computed(() => legacyOpen.value || ownerSendLocked.value)
function stepVisible(step: number): boolean { return setupDone.value || shownStep.value === step }
async function showStep(step: number): Promise<void> {
  shownStep.value = step
  await nextTick()
  rootEl.value?.querySelector<HTMLElement>(`[data-step="${step}"] > legend`)?.focus()
}
const statusEl = ref<HTMLElement | null>(null)
/** The refusal of a request is written above the steps. On a phone that is far from the button that sent it. */
async function showRefusal(request: () => Promise<void>, connection = false): Promise<void> {
  await request()
  if (!invalidated.value && !(connection ? connectionError.value : errorCode.value)) return
  await nextTick()
  statusEl.value?.scrollIntoView?.({ block: 'nearest' })
}
const switches = computed(() => [
  { key: 'multi-target', label: bi('多目标配置', 'Multiple targets'), on: state.value?.multiTargetEnabled === true },
  { key: 'send', label: bi('发送', 'Sending'), on: state.value?.sendEnabled === true },
  { key: 'saved-connections', label: bi('保存连接', 'Saved connections'), on: savedConnectionsOn.value },
  { key: 'form-fields', label: bi('读取表单字段', 'Form field reading'), on: formFieldsReadOn.value },
])
watch(() => {
  if (invalidated.value) return 'closed'
  if (uncertain.value || !state.value) return busy.value || !errorCode.value ? 'reading' : 'unconfirmed'
  if (!initialized.value) return 'setup'
  return state.value.multiTargetEnabled ? 'enabled' : 'multi-target-off'
}, phase => emit('phase', phase), { immediate: true })

onMounted(() => {
  // Capture a real session now, so a principal change clears typed secrets even before the first read.
  try { sessionClient() } catch (error) { invalidated.value = true; errorCode.value = error instanceof YidaInitializationClientError ? error.code : 'YIDA_INITIALIZATION_UNAVAILABLE'; return }
  retriesLeft.value = RETRY_DELAYS.length
  void refresh(false)
})
onBeforeUnmount(() => { generation += 1; clearRetry(); clearDraftTimer(); client?.dispose(); client = null; clearPrivate(); state.value = null; commandId.value = null })
</script>

<style scoped>
.sp-yida-setup { display: grid; gap: var(--ms-space-3); min-width: 0; padding: var(--ms-space-4); border: 1px solid var(--ms-border-light); border-radius: 8px; background: var(--ms-bg-page); }
.sp-yida-setup h4, .sp-yida-setup p { margin: 0; overflow-wrap: anywhere; }
.sp-yida-setup__steps { display: flex; flex-wrap: wrap; gap: var(--ms-space-2); margin: 0; padding: 0; list-style: none; }
.sp-yida-setup .sp-yida-setup__steps button { padding: 2px 8px; color: var(--ms-text-3); }
.sp-yida-setup .sp-yida-setup__steps li[data-state="done"] button { color: var(--ms-text-2); }
.sp-yida-setup .sp-yida-setup__steps li[data-state="current"] button { color: var(--ms-text-1); font-weight: 600; }
.sp-yida-setup .sp-yida-setup__steps button[aria-pressed="true"] { border-color: var(--ms-color-primary); }
.sp-yida-setup__body { display: grid; gap: var(--ms-space-3); min-width: 0; }
.sp-yida-setup__summary { display: grid; gap: var(--ms-space-2); }
.sp-yida-setup__step-nav { display: flex; gap: var(--ms-space-2); }
.sp-yida-setup__step { display: grid; gap: var(--ms-space-3); min-width: 0; margin: 0; padding: var(--ms-space-3); border: 1px solid var(--ms-border-light); border-radius: 6px; }
.sp-yida-setup__step legend { font-weight: 600; padding: 0 4px; }
.sp-yida-setup__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: var(--ms-space-3); }
.sp-yida-setup__map-row { display: flex; flex-wrap: wrap; gap: var(--ms-space-3); align-items: end; }
.sp-yida-setup__save-action { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ms-space-2); }
.sp-yida-setup label { display: grid; gap: var(--ms-space-2); min-width: 0; }
.sp-yida-setup__wide, .sp-yida-setup textarea { width: 100%; box-sizing: border-box; }
.sp-yida-setup input, .sp-yida-setup select, .sp-yida-setup textarea, .sp-yida-setup button { font: inherit; }
.sp-yida-setup input, .sp-yida-setup select, .sp-yida-setup textarea { padding: 6px; border: 1px solid var(--ms-border-light); border-radius: 6px; }
.sp-yida-setup button { justify-self: start; padding: 6px 12px; border: 1px solid var(--ms-border-light); border-radius: 6px; background: var(--ms-bg-page); cursor: pointer; }
.sp-yida-setup__primary { border-color: var(--ms-color-primary); font-weight: 600; }
.sp-yida-setup__req { color: var(--ms-color-danger); margin-left: 2px; }
.sp-yida-setup__note { color: var(--ms-text-3); }
.sp-yida-setup__map-row .sp-yida-setup__note { flex-basis: 100%; }
.sp-yida-setup__error, .sp-yida-setup [data-level="blocked"] { color: var(--ms-color-danger); }
.sp-yida-setup__draft { display: grid; gap: var(--ms-space-2); padding: var(--ms-space-3); border: 1px solid var(--ms-color-primary); border-radius: 6px; }
.sp-yida-setup details { display: grid; gap: var(--ms-space-2); }
.sp-yida-setup__map-check { flex-basis: 100%; display: grid; gap: var(--ms-space-1); color: var(--ms-text-2); }
.sp-yida-setup__map-check ul, .sp-yida-setup ul { margin: 0; padding-left: 1.25em; }
.sp-yida-setup [data-level="review"] { color: var(--ms-color-warning); }
.sp-yida-setup table { border-collapse: collapse; max-width: 100%; display: block; overflow-x: auto; }
.sp-yida-setup th, .sp-yida-setup td { padding: 4px 8px; border: 1px solid var(--ms-border-light); text-align: left; overflow-wrap: anywhere; }
.sp-yida-setup caption { text-align: left; padding-bottom: var(--ms-space-1); }
</style>
