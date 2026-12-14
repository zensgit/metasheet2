<template>
  <div
    class="approval-node-config-editor"
    data-testid="approval-node-config-editor"
    :data-node-key="node.key"
    :data-node-type="node.type"
  >
    <!-- G-2: editable condition node (rules / conjunction / default fall-through edge).
         Topology (which branches exist, their edgeKeys/targets) is NOT edited by these controls —
         only the matching LOGIC. T5a (test report 2026-10-08): the one topology control mounted
         here is 「删除分支」 on a NON-default branch card; it only calls the parent's typed topology
         op (unified undo), never mutates the graph itself. -->
    <div
      v-if="node.type === 'condition' && conditionEditFor(node.key)"
      class="template-authoring__condition"
      data-testid="approval-condition-editor"
      :data-condition-node="node.key"
    >
      <!-- D0 §4.1: the evaluation-order hint lives once, in the condition inspector header —
           verbatim string, do not duplicate elsewhere in this component.
           M8 honesty (P1-2 same class): "全部不满足时走默认分支" is only true when a default IS
           configured — with no defaultEdgeKey the runtime falls through to the FIRST outgoing
           edge instead (see the default card's gated copy below, same predicate). Gating
           VISIBILITY (not the string, which stays verbatim) keeps "lives once" satisfied (count
           is 0 or 1, never 2+) without asserting a routing fact this node doesn't have. -->
      <p
        v-if="conditionEditFor(node.key)!.defaultEdgeKey"
        class="template-authoring__condition-order-hint"
        data-testid="approval-condition-order-hint"
      >
        分支按优先级从上到下依次判断，全部不满足时走默认分支。
      </p>
      <div
        v-for="(branch, branchIndex) in conditionEditFor(node.key)!.branches"
        :key="branch.edgeKey"
        class="template-authoring__condition-branch"
        data-testid="approval-condition-branch"
      >
        <div class="template-authoring__condition-branch-head">
          <!-- D0 §4.1 / P1-D: branch order IS priority — never expose the array-index mechanic as
               such, only the ordinary-user "优先级 N" copy. Priority 1 carries the explicit
               direction cue ("最高") D0 §4.1 mandates so the chips alone communicate evaluation
               order, not just the header hint above. -->
          <span
            class="template-authoring__condition-branch-priority"
            data-testid="approval-condition-branch-priority"
          >优先级 {{ branchIndex + 1 }}{{ branchIndex === 0 ? ' 最高' : '' }}</span>
          <span>分支「{{ liveBranchSummary(branch) }}」</span>
          <el-select
            :model-value="branch.predicateMode"
            size="small"
            :disabled="readOnly"
            class="ms-w-130"
            data-testid="approval-condition-predicate-mode"
            @update:model-value="(mode: string) => setConditionBranchPredicateMode(branch, mode)"
          >
            <el-option label="简单规则" value="rules" />
            <el-option label="公式" value="formula" />
          </el-select>
          <el-select
            v-if="branch.predicateMode === 'rules'"
            v-model="branch.conjunction"
            size="small"
            :disabled="readOnly"
            class="ms-w-110"
            data-testid="approval-condition-conjunction"
          >
            <el-option label="全部满足 (AND)" value="and" />
            <el-option label="任一满足 (OR)" value="or" />
          </el-select>
          <!-- T5a (test report 2026-10-08): delete a NON-default branch. The default card below never
               renders this control (D0 §4.1). Mounted only where the delete joins the Canvas undo
               history; a shape the command refuses keeps the button disabled and states why. -->
          <el-button
            v-if="branchDeleteAvailable && branch.edgeKey !== conditionEditFor(node.key)!.defaultEdgeKey"
            size="small"
            type="danger"
            text
            class="template-authoring__condition-branch-remove"
            :disabled="readOnly || Boolean(branchRemovalBlocker(node.key, branch.edgeKey))"
            :aria-label="branchRemoveAriaLabel(node.key, branchIndex)"
            :title="branchRemoveTitle(node.key, branch.edgeKey)"
            data-testid="approval-condition-branch-remove"
            @click="removeConditionBranchAt(node.key, branch.edgeKey)"
          >删除分支</el-button>
        </div>
        <p
          v-if="branchDeleteAvailable && !readOnly && branchRemovalBlocker(node.key, branch.edgeKey)"
          class="template-authoring__hint"
          role="note"
          data-testid="approval-condition-branch-remove-blocked"
        >{{ branchRemovalBlocker(node.key, branch.edgeKey) }}</p>
        <template v-if="branch.predicateMode === 'rules'">
          <div
            v-for="(rule, ruleIndex) in branch.rules"
            :key="ruleIndex"
            class="template-authoring__condition-rule"
            data-testid="approval-condition-rule"
          >
            <el-select
              :model-value="rule.fieldId"
              size="small"
              filterable
              placeholder="字段"
              :disabled="readOnly"
              class="ms-w-160"
              data-testid="approval-condition-rule-field"
              @update:model-value="(fieldId: string | null | undefined) => onRuleFieldChange(rule, fieldId)"
            >
              <el-option
                v-for="field in conditionFieldOptions"
                :key="field.id"
                :label="field.label"
                :value="field.id"
              />
            </el-select>
            <el-select
              :model-value="rule.operator"
              size="small"
              :disabled="readOnly"
              class="ms-w-120"
              data-testid="approval-condition-rule-operator"
              @update:model-value="(operator: ConditionRuleOperator) => onRuleOperatorChange(rule, operator)"
            >
              <el-option
                v-for="choice in ruleOperatorChoices(rule)"
                :key="choice.value"
                :label="choice.label"
                :value="choice.value"
                :disabled="choice.disabled"
              />
            </el-select>
            <!-- R-43 (B): the value control follows the rule field's type (option name shown,
                 option value saved; numbers saved as numbers; `in` saved as a list). -->
            <template v-if="rule.operator !== 'isEmpty'">
              <template v-if="ruleIsOption(rule)">
                <span
                  v-if="ruleFieldOptions(rule).length === 0"
                  class="template-authoring__hint"
                  data-testid="approval-condition-rule-no-options"
                >{{ conditionCopy.noOptions }}</span>
                <el-select
                  v-else-if="rule.operator !== 'in'"
                  :model-value="ruleOptionScalar(rule)"
                  size="small"
                  clearable
                  :placeholder="conditionCopy.chooseOption"
                  :disabled="readOnly"
                  class="ms-w-160"
                  data-testid="approval-condition-rule-option-value"
                  @update:model-value="(value: string | null | undefined) => setRuleOptionScalar(rule, value)"
                >
                  <el-option
                    v-for="option in ruleFieldOptions(rule)"
                    :key="option.value"
                    :label="option.label"
                    :value="option.value"
                  />
                  <el-option
                    v-if="ruleOptionScalarStale(rule)"
                    :label="conditionCopy.invalidValue"
                    :value="ruleOptionScalar(rule)"
                    disabled
                  />
                </el-select>
                <el-select
                  v-else
                  :model-value="ruleOptionList(rule)"
                  size="small"
                  multiple
                  collapse-tags
                  :placeholder="conditionCopy.chooseOptions"
                  :disabled="readOnly"
                  class="ms-w-200"
                  data-testid="approval-condition-rule-option-values"
                  @update:model-value="(values: string[]) => setRuleOptionList(rule, values)"
                >
                  <el-option
                    v-for="option in ruleFieldOptions(rule)"
                    :key="option.value"
                    :label="option.label"
                    :value="option.value"
                  />
                </el-select>
                <span
                  v-if="rule.operator === 'in' && ruleOptionListStaleCount(rule) > 0"
                  class="template-authoring__hint"
                  data-testid="approval-condition-rule-stale-count"
                >{{ conditionCopy.staleListHint(ruleOptionListStaleCount(rule)) }}</span>
              </template>
              <el-input
                v-else-if="rule.operator === 'in'"
                :model-value="ruleListText(rule)"
                type="textarea"
                :rows="2"
                size="small"
                :placeholder="ruleKind(rule) === 'number' ? conditionCopy.oneNumberPerLine : conditionCopy.oneValuePerLine"
                :disabled="readOnly"
                class="ms-w-160"
                data-testid="approval-condition-rule-values"
                @update:model-value="(text: string) => setRuleListText(rule, text)"
              />
              <el-input-number
                v-else-if="ruleKind(rule) === 'number'"
                :model-value="ruleNumberValue(rule)"
                size="small"
                :controls="false"
                :placeholder="conditionCopy.enterNumber"
                :disabled="readOnly"
                class="ms-w-160"
                data-testid="approval-condition-rule-number-value"
                @update:model-value="(value: number | null | undefined) => setRuleNumberValue(rule, value)"
              />
              <el-input
                v-else
                :model-value="ruleScalarText(rule)"
                size="small"
                placeholder="比较值"
                :disabled="readOnly"
                class="ms-w-160"
                data-testid="approval-condition-rule-value"
                @update:model-value="(text: string) => setConditionRuleValue(rule, text)"
              />
            </template>
            <el-button
              size="small"
              type="danger"
              :disabled="readOnly || branch.rules.length === 1"
              data-testid="approval-condition-rule-remove"
              @click="removeConditionRule(branch, ruleIndex)"
            >删除</el-button>
            <p
              v-if="ruleIssueText(rule)"
              class="template-authoring__hint template-authoring__hint--issue template-authoring__condition-rule-issue"
              role="note"
              data-testid="approval-condition-rule-issue"
            >{{ ruleIssueText(rule) }}</p>
            <!-- R-43 (B): a marked value the box shows EMPTY (so re-entering it is a real edit) is
                 shown here read-only; plain-text interpolation, cut short. -->
            <p
              v-if="ruleStoredValueShown(rule)"
              class="template-authoring__hint template-authoring__condition-rule-issue template-authoring__condition-rule-stored"
              data-testid="approval-condition-rule-stored-value"
            >{{ conditionCopy.storedValuePrefix }}<span data-testid="approval-condition-rule-stored-value-text">{{ conditionStoredValuePreview(rule.value) }}</span></p>
          </div>
        </template>
        <el-button
          v-if="branch.predicateMode === 'rules'"
          size="small"
          :disabled="readOnly"
          data-testid="approval-condition-rule-add"
          @click="addConditionRule(branch)"
        >
          <el-icon><Plus /></el-icon>
          添加规则
        </el-button>
        <div
          v-else
          class="template-authoring__condition-formula"
          data-testid="approval-condition-formula"
        >
          <el-input
            v-model="branch.formulaExpression"
            type="textarea"
            :rows="3"
            :disabled="readOnly"
            placeholder='例如 SUM({purchase_items.amount}) >= 20000'
            data-testid="approval-condition-formula-expression"
          />
          <div class="template-authoring__condition-formula-tools">
            <el-button
              v-for="option in conditionFormulaInsertOptions"
              :key="option.token"
              size="small"
              :disabled="readOnly"
              :title="option.label"
              :data-testid="`approval-condition-formula-insert-${option.token}`"
              @click="insertConditionFormulaToken(branch, option.token)"
            >{{ option.token }}</el-button>
            <el-button
              size="small"
              :disabled="readOnly"
              data-testid="approval-condition-formula-insert-sum"
              @click="insertConditionFormulaFunction(branch, 'SUM')"
            >SUM()</el-button>
            <el-button
              size="small"
              :disabled="readOnly"
              data-testid="approval-condition-formula-insert-count"
              @click="insertConditionFormulaFunction(branch, 'COUNT')"
            >COUNT()</el-button>
            <el-button
              size="small"
              :disabled="readOnly"
              data-testid="approval-condition-formula-insert-min"
              @click="insertConditionFormulaFunction(branch, 'MIN')"
            >MIN()</el-button>
            <el-button
              size="small"
              :disabled="readOnly"
              data-testid="approval-condition-formula-insert-max"
              @click="insertConditionFormulaFunction(branch, 'MAX')"
            >MAX()</el-button>
            <template v-if="formulaRoles.length > 0">
              <span
                class="template-authoring__condition-formula-role-hint"
                data-testid="approval-condition-formula-role-hint"
              >requester.role（审批可用角色）：</span>
              <el-button
                v-for="role in formulaRoles"
                :key="role.id"
                size="small"
                :disabled="readOnly"
                :title="`插入 requester.role in [&quot;${role.id}&quot;]`"
                :data-testid="`approval-condition-formula-insert-role-${role.id}`"
                @click="insertConditionFormulaRoleMembership(branch, role.id)"
              >{{ formatRoleLabel(role) }}</el-button>
            </template>
          </div>
          <div class="template-authoring__condition-formula-dryrun">
            <p
              class="template-authoring__hint"
              data-testid="approval-condition-formula-dry-run-sample-hint"
            >
              使用「测试发布」页的试运行样例值进行测试
            </p>
            <div class="template-authoring__condition-formula-dryrun-actions">
              <el-button
                size="small"
                :loading="conditionFormulaDryRunLoading(node.key, branch.edgeKey)"
                :disabled="readOnly || conditionFormulaDryRunLoading(node.key, branch.edgeKey)"
                data-testid="approval-condition-formula-dry-run-button"
                @click="dryRunConditionFormula(node.key, branch)"
              >测试公式</el-button>
              <span
                v-if="conditionFormulaDryRunResult(node.key, branch.edgeKey)"
                class="template-authoring__condition-formula-dryrun-result"
                data-testid="approval-condition-formula-dry-run-result"
              >
                {{ conditionFormulaDryRunResult(node.key, branch.edgeKey) }}
              </span>
            </div>
          </div>
        </div>
      </div>
      <!-- D0 §4.1 / P1-D: the default (fall-through) branch is presented as an explanatory card,
           visually de-emphasized from the ordered branch cards above, and excluded from rule
           editing. It is never a delete target — no delete/duplicate is mounted here (D0 §4.1:
           the default cannot be deleted; T5a's 「删除分支」 lives on non-default cards only).
           M8 honesty: the explanatory copy is gated on a real `defaultEdgeKey` — when none is
           designated, the runtime falls through to the FIRST outgoing edge
           (ApprovalGraphExecutor.resolveConditionTarget), never an undefined "default flow", so
           the empty state must say that plainly instead of asserting a default path exists. -->
      <div
        class="template-authoring__condition-branch template-authoring__condition-default-card"
        data-testid="approval-condition-default-branch"
      >
        <div class="template-authoring__condition-branch-head">
          <span class="template-authoring__condition-branch-priority template-authoring__condition-branch-priority--default">
            默认分支（其他情况）
          </span>
        </div>
        <p
          v-if="conditionEditFor(node.key)!.defaultEdgeKey"
          class="template-authoring__condition-default-copy"
          data-testid="approval-condition-default-copy"
        >
          未满足其他条件时进入默认流程
        </p>
        <p
          v-else
          class="template-authoring__condition-default-copy template-authoring__condition-default-copy--empty"
          data-testid="approval-condition-default-copy-empty"
        >
          未指定默认分支：所有条件都不满足时，流程走向不确定，请指定默认分支。
        </p>
        <el-form-item label="默认分支（无匹配时）" class="template-authoring__condition-default">
          <!-- T5a / verify X1: bound one-way + normalized — Element Plus clears a clearable select to
               `undefined`, which used to land in the edit model and throw on the next `.trim()`. -->
          <el-select
            :model-value="conditionEditFor(node.key)!.defaultEdgeKey"
            size="small"
            clearable
            :disabled="readOnly"
            class="ms-w-220"
            placeholder="（无默认分支）"
            data-testid="approval-condition-default-edge"
            @update:model-value="(value: unknown) => setConditionDefaultEdgeKey(node.key, value)"
          >
            <el-option
              v-for="edgeKey in conditionOutgoingEdgeKeys(node.key)"
              :key="edgeKey"
              :label="conditionEdgeLabel(node.key, edgeKey)"
              :value="edgeKey"
            />
          </el-select>
        </el-form-item>
      </div>
    </div>

    <!-- G-3: editable parallel node — `joinMode` ONLY (会签 all / 或签 any, both
         backend-accepted). `branches` (fork edges) + `joinNodeKey` are TOPOLOGY: shown
         read-only, preserved byte-for-byte on save. -->
    <div
      v-else-if="node.type === 'parallel' && parallelEditFor(node.key)"
      class="template-authoring__parallel"
      data-testid="approval-parallel-editor"
      :data-parallel-node="node.key"
    >
      <el-form-item label="汇聚模式" class="template-authoring__parallel-join-mode">
        <el-select
          v-model="parallelEditFor(node.key)!.joinMode"
          size="small"
          :disabled="readOnly"
          class="ms-w-240"
          data-testid="approval-parallel-join-mode"
        >
          <el-option
            v-for="mode in PARALLEL_JOIN_MODES"
            :key="mode"
            :label="parallelJoinModeLabel(mode)"
            :value="mode"
          />
        </el-select>
      </el-form-item>
      <!-- branches + join target are preserved topology (not editable here). -->
      <ul class="template-authoring__node-summary" data-testid="approval-parallel-topology">
        <li>并行分支：{{ (node.config as ParallelNodeConfig).branches.map((edgeKey) => graphEdgeTargetLabel(node.key, edgeKey)).join('、') || '（无）' }}</li>
        <li>汇聚节点：{{ (node.config as ParallelNodeConfig).joinNodeKey ? graphNodeLabel((node.config as ParallelNodeConfig).joinNodeKey) : '（无）' }}</li>
      </ul>
      <!-- T5b (test report 2026-10-08): say where more lanes come from — the lane count is not fixed
           at two, and 「+添加分支」 in the inspector toolbar above adds one per click. -->
      <p
        v-if="canvasAuthoringActive && !readOnly"
        class="template-authoring__hint"
        data-testid="approval-parallel-add-branch-hint"
      >共 {{ (node.config as ParallelNodeConfig).branches.length }} 个并行分支，点击上方「+添加分支」可再增加一路</p>
    </div>

    <!-- G-4: editable cc node — targetType (用户/角色/用户组) + targetIds. The cc node's edges /
         position are TOPOLOGY: preserved byte-for-byte on save. Lock-1 OD-L1-7(a): 用户组 is offered
         only while the "`user_group` (cc)" capability-registry row is present (`ccTargetTypeOptions`);
         `data-cc-target-types` exposes the offered set so a test can pin it without opening the popper. -->
    <div
      v-else-if="node.type === 'cc' && ccEditFor(node.key)"
      class="template-authoring__cc"
      data-testid="approval-cc-editor"
      :data-cc-node="node.key"
      :data-cc-target-types="ccTargetTypeOptions.join(',')"
    >
      <!-- targetIds are typed per target type (user ids / role ids / bound-group ids), so switching
           the type CLEARS them (`setCcTargetIds(key, [])`, which also re-syncs the picker options):
           ids of the previous type must never land under the new one — a user id under 'group'
           would render as a placeholder chip and fail publish as an unbound group. -->
      <el-form-item label="抄送类型">
        <el-select
          v-model="ccEditFor(node.key)!.targetType"
          size="small"
          :disabled="readOnly"
          class="ms-w-240"
          data-testid="approval-cc-target-type"
          @change="setCcTargetIds(node.key, [])"
        >
          <el-option
            v-for="targetType in ccTargetTypeOptions"
            :key="targetType"
            :label="ccTargetTypeLabel(targetType)"
            :value="targetType"
          />
        </el-select>
      </el-form-item>
      <el-form-item label="抄送对象">
        <el-select
          v-if="ccEditFor(node.key)!.targetType === 'user'"
          :model-value="ccEditFor(node.key)!.targetIds"
          multiple
          filterable
          remote
          :remote-method="onUserSearch"
          :loading="directoryUsersLoading"
          size="small"
          :disabled="readOnly"
          class="ms-w-360"
          placeholder="搜索用户名 / 邮箱"
          data-testid="approval-cc-target-ids"
          @update:model-value="(ids: string[]) => setCcTargetIds(node.key, ids)"
          @visible-change="(visible: boolean) => visible && onUserSearch('')"
        >
          <el-option
            v-for="user in directoryUsers"
            :key="user.id"
            :label="formatUserLabel(user)"
            :value="user.id"
          />
        </el-select>
        <el-select
          v-else-if="ccEditFor(node.key)!.targetType === 'role'"
          :model-value="ccEditFor(node.key)!.targetIds"
          multiple
          filterable
          size="small"
          :disabled="readOnly"
          class="ms-w-360"
          placeholder="选择角色"
          data-testid="approval-cc-target-ids"
          @update:model-value="(ids: string[]) => setCcTargetIds(node.key, ids)"
          @visible-change="(visible: boolean) => visible && syncCcOptions(node.key)"
        >
          <el-option
            v-for="role in directoryRoles"
            :key="role.id"
            :label="formatRoleLabel(role)"
            :value="role.id"
          />
        </el-select>
        <!-- Lock-1 OD-L1-7(a) (用户组 cc target): the SAME typed, org-scoped bound-group multi-select
             the approver user_group sub-form uses (D0 §10.2 — never a free-text/raw-id input). An
             unbound group fails PUBLISH (values-free 400, `assertUserGroupSourcesBoundToOrg`), never
             at dispatch; the picker only OFFERS bound candidates. The branch is gated on the SAME
             registry row that offers 用户组 (`ccGroupTargetOffered`): without the row a persisted
             'group' value is outside this editor's registry and falls to the read-only unknown line
             below (Lock-1 §2.3 / G-16 — read-only, ids preserved, round-trips unchanged). -->
        <el-select
          v-else-if="ccEditFor(node.key)!.targetType === 'group' && ccGroupTargetOffered"
          :model-value="ccEditFor(node.key)!.targetIds"
          multiple
          filterable
          size="small"
          :disabled="readOnly"
          :loading="memberGroupOptionsLoading"
          class="ms-w-360"
          placeholder="选择已绑定的用户组"
          data-testid="approval-cc-target-ids"
          @update:model-value="(ids: string[]) => setCcTargetIds(node.key, ids)"
          @visible-change="(visible: boolean) => visible && syncCcOptions(node.key)"
        >
          <el-option
            v-for="group in memberGroupOptions"
            :key="group.id"
            :label="formatMemberGroupLabel(group)"
            :value="group.id"
          />
        </el-select>
        <!-- G-16 unknown-value safety: a persisted targetType this editor does not know renders
             read-only (ids preserved, never re-typed); `validateCcEdits` flags it before save. -->
        <p
          v-else
          class="template-authoring__hint template-authoring__hint--warn"
          data-testid="approval-cc-target-unknown"
        >未知的抄送类型「{{ ccEditFor(node.key)!.targetType }}」，已保留原值（{{ ccEditFor(node.key)!.targetIds.length }} 个对象）；请选择已知类型后再保存</p>
        <p
          v-if="ccEditFor(node.key)!.targetType === 'group' && ccGroupTargetOffered && !readOnly && memberGroupOptions.length === 0 && !memberGroupOptionsLoading"
          class="template-authoring__hint template-authoring__hint--warn"
          data-testid="approval-cc-target-group-empty"
        >当前组织尚无已绑定的可用用户组（需管理员先绑定用户组才能选择）</p>
      </el-form-item>
    </div>

    <!-- G-5 / P1-B: editable approval node — ALL assignee-source cards (assigneeSources[]), one
         card per array entry, each an independent roster + per-kind picker. The node's
         approvalMode / emptyAssigneePolicy / autoApprovalPolicy + edges are preserved. Legacy
         nodes (no assigneeSources) aren't seeded → fall to the read-only summary below. Master
         §P1-B / M5: array order is display order; the runtime resolver owns the union + identity
         dedup — this editor only appends/removes/edits cards, never reorders or merges them.
         Lock-3 §1.5: the SAME section renders a `handler` node (办理节点) — it reuses the exact roster
         radio-grid + per-kind typed pickers (registry-driven per node TYPE), swapping only the
         type-specific labels + the mode/opinion controls (handler has NO empty-policy / self-approval /
         fallback — M7 no inert controls). -->
    <div
      v-else-if="(node.type === 'approval' || node.type === 'handler') && approvalNodeEditFor(node.key)"
      class="template-authoring__approval-node"
      :data-testid="node.type === 'handler' ? 'handler-node-editor' : 'approval-node-editor'"
      :data-approval-node="node.key"
    >
    <!-- Lock-0 L0-1: this section renders alone when inside the canvas inspector's tabbed
         presentation (activeTabId === 'assignee'); it renders alongside the field-permissions
         section, unchanged, in the flat/list presentation (no tabs context injected). -->
    <section
      v-show="showAssigneeSection"
      class="template-authoring__approval-node-section"
      data-testid="approval-node-section-assignee"
    >
      <!-- Lock-4 §1 F4-A — node-level 审批类型, placed in this 审批人设置 tab by L0-1. OD-L4-2(a): exactly
           TWO options (人工审批 / 自动通过) — auto_reject is deferred and no inert third option renders.
           A native radiogroup like the roster below (arrow keys move AND commit), which is why 自动通过
           keeps the cards as hidden scratch instead of discarding them (`applyApprovalTypeChoice`).
           Rendered only when the api provides the mutator (fail-closed for harnesses that omit it). -->
      <el-form-item v-if="node.type === 'approval' && approvalTypeControlAvailable" label="审批类型">
        <div
          class="approval-node-source-roster"
          role="radiogroup"
          aria-label="审批类型"
          data-testid="approval-node-approval-type"
        >
          <label class="approval-node-source-roster-option">
            <input
              type="radio"
              :name="`approval-node-approval-type-${node.key}`"
              value="manual"
              :checked="!approvalNodeIsAutoApprove(node.key)"
              :disabled="readOnly"
              data-testid="approval-node-approval-type-manual"
              @change="() => chooseApprovalNodeApprovalType(node.key, 'manual')"
            />
            <span>人工审批</span>
          </label>
          <label class="approval-node-source-roster-option">
            <input
              type="radio"
              :name="`approval-node-approval-type-${node.key}`"
              value="auto_approve"
              :checked="approvalNodeIsAutoApprove(node.key)"
              :disabled="readOnly || approvalNodeInParallelRegion(node.key)"
              data-testid="approval-node-approval-type-auto-approve"
              @change="() => chooseApprovalNodeApprovalType(node.key, 'auto_approve')"
            />
            <span>自动通过</span>
          </label>
        </div>
        <!-- Backend APPROVAL_NODE_AUTO_TYPE_PARALLEL_UNSUPPORTED ("a non-manual node inside a parallel
             region is rejected in v1"): disabled + this hint, same posture as the threshold hint below. -->
        <p
          v-if="approvalNodeInParallelRegion(node.key)"
          class="template-authoring__hint"
          data-testid="approval-node-approval-type-parallel-hint"
        >位于并行分支内，暂不支持自动通过（v1 仅支持线性路径）</p>
        <p
          v-else-if="approvalNodeIsAutoApprove(node.key)"
          class="template-authoring__hint"
          data-testid="approval-node-approval-type-auto-hint"
        >流程到达此节点时由系统自动通过，不分配审批人</p>
        <!-- An auto_approve node that still CARRIES sources (only reachable from a template saved
             through the API) keeps them visible: they are saved and validated, so hiding them would
             let an error block save with no visible cause. The action drops them (sets the omit flag). -->
        <p
          v-if="approvalNodeIsAutoApprove(node.key) && !approvalNodeOmitsSources(node.key)"
          class="template-authoring__hint template-authoring__hint--warn"
          data-testid="approval-node-approval-type-live-sources-hint"
        >
          该节点仍保存有下方的审批人来源：自动通过时不会生效，保存时原样保留。
          <el-button
            size="small"
            link
            :disabled="readOnly"
            data-testid="approval-node-approval-type-drop-sources"
            @click="chooseApprovalNodeApprovalType(node.key, 'auto_approve')"
          >移除审批人来源</el-button>
        </p>
        <!-- Lock-4 §1 F4-A HIDDEN-BLOCK GUARD: a hidden block (policy grid / timeout section below) is
             still saved and validated, so while its own values fail validation it is rendered again
             and this notice names the failure — never an error about an invisible control. Clearing
             the timeout is an explicit author action; nothing is rewritten at save time. -->
        <div
          v-if="approvalNodeOmitsSources(node.key) && hiddenBlockLiveErrorList.length > 0"
          class="template-authoring__hint template-authoring__hint--warn"
          data-testid="approval-node-approval-type-hidden-errors-hint"
        >
          <p>该节点有已隐藏的设置未通过校验（自动通过时这些设置不会生效，但保存时原样保留并校验），已在下方显示，请修正或关闭：</p>
          <ul>
            <li
              v-for="(message, messageIndex) in hiddenBlockLiveErrorList"
              :key="messageIndex"
              data-testid="approval-node-approval-type-hidden-error"
            >{{ message }}</li>
          </ul>
          <el-button
            v-if="hiddenBlockHasLiveErrors('timeout')"
            size="small"
            link
            :disabled="readOnly"
            data-testid="approval-node-approval-type-clear-timeout"
            @click="clearApprovalNodeTimeout(node.key)"
          >关闭超时</el-button>
        </div>
      </el-form-item>
      <!-- Lock-4 §1 F4-A: an auto_approve node whose sources are omitted saves NONE, so the cards (hidden
           scratch, restored on 人工审批) and every control below that only matters when a person
           approves are not rendered; their values are preserved verbatim. Same predicate as the save
           and the validator (`approvalNodeEditOmitsAssigneeSources`), so nothing hidden is ever sent. -->
      <template v-if="!approvalNodeOmitsSources(node.key)">
      <!-- P1-B: one card per assigneeSources[] entry, keyed by its (stable, positional) index — the
           array IS the identity model here (no separate id field), and add/remove/edit only ever
           append/splice/replace by index, so index-as-key is safe. Each card is byte-identical to
           the old single-source markup (every inner data-testid is UNCHANGED — only the radio
           `name` gains a per-card suffix, which native radiogroups require) so a single-source node
           renders the exact same DOM as before this slice (positive control). -->
      <div
        v-for="(source, sourceIndex) in (approvalNodeEditFor(node.key)?.assigneeSources ?? [])"
        :key="sourceIndex"
        class="approval-node-source-card"
        data-testid="approval-node-source-card"
        :data-source-index="sourceIndex"
      >
        <!-- Lock-0 L0-2: registry-driven radio-grid roster (replaces the single el-select). §10.3
             constrains the picker to be ONE component with plain labels + a configured summary
             echo, not a specific control shape — a radio grid needs no further delta. -->
        <el-form-item :label="(node.type === 'handler' ? '办理人来源' : '审批人来源') + (approvalSourceCount(node.key) > 1 ? ` ${sourceIndex + 1}` : '')">
          <div
            class="approval-node-source-roster"
            role="radiogroup"
            :aria-label="node.type === 'handler' ? '办理人来源' : '审批人来源'"
            data-testid="approval-node-source-roster"
          >
            <label
              v-for="opt in assigneeSourceRosterForNode"
              :key="opt.kind"
              class="approval-node-source-roster-option"
            >
              <input
                type="radio"
                :name="`approval-node-source-kind-${node.key}-${sourceIndex}`"
                :checked="approvalSourceKind(node.key, sourceIndex) === opt.kind"
                :disabled="readOnly"
                :data-testid="`approval-node-source-kind-${opt.kind}`"
                @change="() => { setApprovalSourceKind(node.key, sourceIndex, opt.kind); syncApprovalNodeOptions(node.key) }"
              />
              <span>{{ opt.label }}</span>
            </label>
          </div>
          <!-- L0-2 / A-4: a persisted source kind outside the registry stays read-only and
               round-trips unchanged — never flattened to a registry default. -->
          <p
            v-if="!isKnownAssigneeSourceKind(node.key, sourceIndex)"
            class="template-authoring__hint template-authoring__hint--warn"
            data-testid="approval-node-source-kind-unknown"
          >当前来源「{{ approvalSourceKind(node.key, sourceIndex) }}」不在能力清单中，保留为只读，保存时不会被覆盖或清空</p>
          <!-- D2: configured summary echo (parent §10.3), reusing the existing shared wording. -->
          <p
            v-if="configuredSourceSummaryLine(node.key, sourceIndex)"
            class="template-authoring__hint"
            data-testid="approval-node-source-configured-summary"
          >{{ configuredSourceSummaryLine(node.key, sourceIndex) }}</p>
        </el-form-item>
        <!-- G-B2-18 + D1: typed directory pickers only; no ordinary raw-ID authoring path. -->
        <template v-if="approvalSourceKind(node.key, sourceIndex) === 'static_user' || approvalSourceKind(node.key, sourceIndex) === 'static_role'">
          <el-form-item v-if="approvalSourceKind(node.key, sourceIndex) === 'static_user'" label="选择用户">
            <el-select
              :model-value="approvalSourceIds(node.key, sourceIndex)"
              multiple
              filterable
              remote
              :remote-method="onUserSearch"
              :loading="directoryUsersLoading"
              size="small"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="搜索用户名 / 邮箱"
              data-testid="approval-node-source-user-picker"
              @update:model-value="(ids: string[]) => setApprovalSourceIdsFromPicker(node.key, sourceIndex, ids)"
              @visible-change="(visible: boolean) => visible && onUserSearch('')"
            >
              <el-option
                v-for="user in directoryUsers"
                :key="user.id"
                :label="formatUserLabel(user)"
                :value="user.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item v-else label="选择角色">
            <el-select
              :model-value="approvalSourceIds(node.key, sourceIndex)"
              multiple
              filterable
              size="small"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="选择角色"
              data-testid="approval-node-source-role-picker"
              @update:model-value="(ids: string[]) => setApprovalSourceIdsFromPicker(node.key, sourceIndex, ids)"
            >
              <el-option
                v-for="role in directoryRoles"
                :key="role.id"
                :label="formatRoleLabel(role)"
                :value="role.id"
              />
            </el-select>
          </el-form-item>
        </template>
        <el-form-item
          v-else-if="approvalSourceKind(node.key, sourceIndex) === 'form_field_user'"
          label="表单用户字段"
        >
          <el-select
            :model-value="approvalSourceFieldId(node.key, sourceIndex)"
            size="small"
            :disabled="readOnly"
            class="ms-w-240"
            placeholder="选择表单用户字段"
            data-testid="approval-node-source-field"
            @update:model-value="(fieldId: string) => setApprovalSourceFieldId(node.key, sourceIndex, fieldId)"
          >
            <el-option
              v-for="field in userFields"
              :key="field.id"
              :label="field.label || '未命名字段'"
              :value="field.id"
            />
          </el-select>
        </el-form-item>
        <!-- Lock-2 §L2-C (表单内联系人上级 / 表单内联系人部门负责人) authoring sub-form: the SAME
             typed field picker as form_field_user (top-level `user` fields only — never a raw field
             id input) PLUS a single level input. The picker only OFFERS schema fields; the
             required / no-visibility-rule / no-multi pins are enforced by the backend publish
             validator, and the hint DISCLOSES them at authoring time (OD-L2-4's authoring-copy
             disclosure posture). Both controls are live and emitted on save — no inert control. -->
        <template v-else-if="approvalSourceKind(node.key, sourceIndex) === 'form_field_user_manager' || approvalSourceKind(node.key, sourceIndex) === 'form_field_user_dept_head'">
          <el-form-item label="表单内联系人字段">
            <el-select
              :model-value="approvalSourceFieldId(node.key, sourceIndex)"
              size="small"
              :disabled="readOnly"
              class="ms-w-240"
              placeholder="选择表单联系人字段"
              data-testid="approval-node-source-contact-field"
              @update:model-value="(fieldId: string) => setApprovalSourceFieldId(node.key, sourceIndex, fieldId)"
            >
              <el-option
                v-for="field in userFields"
                :key="field.id"
                :label="field.label || '未命名字段'"
                :value="field.id"
              />
            </el-select>
            <p
              class="template-authoring__hint"
              data-testid="approval-node-source-contact-field-hint"
            >所选联系人字段须为必填且不带显示条件，发布时校验</p>
          </el-form-item>
          <el-form-item :label="approvalSourceKind(node.key, sourceIndex) === 'form_field_user_manager' ? '指定联系人上级层级' : '指定联系人部门负责人层级'">
            <el-input-number
              :model-value="approvalSourceLevel(node.key, sourceIndex)"
              :min="1"
              :max="10"
              :step="1"
              size="small"
              :disabled="readOnly"
              data-testid="approval-node-source-contact-level"
              @update:model-value="(value: number) => setApprovalSourceLevel(node.key, sourceIndex, value ?? 1)"
            />
          </el-form-item>
        </template>
        <el-form-item
          v-else-if="approvalSourceKind(node.key, sourceIndex) === 'manager_at_level' || approvalSourceKind(node.key, sourceIndex) === 'continuous_managers' || approvalSourceKind(node.key, sourceIndex) === 'continuous_dept_heads' || approvalSourceKind(node.key, sourceIndex) === 'dept_head_at_level'"
          :label="approvalSourceKind(node.key, sourceIndex) === 'manager_at_level' ? '指定上级层级' : approvalSourceKind(node.key, sourceIndex) === 'continuous_dept_heads' ? '部门负责人层级数' : approvalSourceKind(node.key, sourceIndex) === 'dept_head_at_level' ? '指定部门负责人层级' : '上级层级数'"
        >
          <el-input-number
            :model-value="approvalSourceLevel(node.key, sourceIndex)"
            :min="1"
            :max="10"
            :step="1"
            size="small"
            :disabled="readOnly"
            data-testid="approval-node-source-level"
            @update:model-value="(value: number) => setApprovalSourceLevel(node.key, sourceIndex, value ?? 1)"
          />
        </el-form-item>
        <!-- Lock-1 §K2 (提交人自选) authoring sub-form: mode radio (单选/多选) + scope select
             (全公司/指定成员/指定角色) with TYPED pickers only (D0 §10.2 — no raw-ID input).
             The submit-time chooser itself lives in ApprovalNewView; this only authors the
             mode + scope the server validates the requester's choice against. -->
        <template v-else-if="approvalSourceKind(node.key, sourceIndex) === 'requester_choice'">
          <el-form-item label="选择方式">
            <div
              class="approval-node-source-roster"
              role="radiogroup"
              aria-label="选择方式"
              data-testid="approval-node-requester-choice-mode"
            >
              <label class="approval-node-source-roster-option">
                <input
                  type="radio"
                  :name="`approval-node-requester-choice-mode-${node.key}-${sourceIndex}`"
                  :checked="requesterChoiceMode(node.key, sourceIndex) === 'single'"
                  :disabled="readOnly"
                  data-testid="approval-node-requester-choice-mode-single"
                  @change="() => setRequesterChoiceMode(node.key, sourceIndex, 'single')"
                />
                <span>单选（提交时选一人）</span>
              </label>
              <label class="approval-node-source-roster-option">
                <input
                  type="radio"
                  :name="`approval-node-requester-choice-mode-${node.key}-${sourceIndex}`"
                  :checked="requesterChoiceMode(node.key, sourceIndex) === 'multi'"
                  :disabled="readOnly"
                  data-testid="approval-node-requester-choice-mode-multi"
                  @change="() => setRequesterChoiceMode(node.key, sourceIndex, 'multi')"
                />
                <span>多选（提交时可选多人）</span>
              </label>
            </div>
          </el-form-item>
          <el-form-item label="可选范围">
            <el-select
              :model-value="requesterChoiceScopeType(node.key, sourceIndex)"
              size="small"
              :disabled="readOnly"
              class="ms-w-240"
              data-testid="approval-node-requester-choice-scope"
              @update:model-value="(type: 'company' | 'members' | 'role') => setRequesterChoiceScopeType(node.key, sourceIndex, type)"
            >
              <el-option label="全公司（任意成员）" value="company" />
              <el-option label="指定成员" value="members" />
              <el-option label="指定角色的成员" value="role" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="requesterChoiceScopeType(node.key, sourceIndex) === 'members'" label="可选成员">
            <el-select
              :model-value="requesterChoiceScopeIds(node.key, sourceIndex)"
              multiple
              filterable
              remote
              :remote-method="onUserSearch"
              :loading="directoryUsersLoading"
              size="small"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="搜索用户名 / 邮箱"
              data-testid="approval-node-requester-choice-user-picker"
              @update:model-value="(ids: string[] | string) => setRequesterChoiceScopeIds(node.key, sourceIndex, ids)"
              @visible-change="(visible: boolean) => visible && onUserSearch('')"
            >
              <el-option
                v-for="user in directoryUsers"
                :key="user.id"
                :label="formatUserLabel(user)"
                :value="user.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item v-else-if="requesterChoiceScopeType(node.key, sourceIndex) === 'role'" label="可选角色">
            <el-select
              :model-value="requesterChoiceScopeIds(node.key, sourceIndex)"
              multiple
              filterable
              size="small"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="选择角色"
              data-testid="approval-node-requester-choice-role-picker"
              @update:model-value="(ids: string[] | string) => setRequesterChoiceScopeIds(node.key, sourceIndex, ids)"
            >
              <el-option
                v-for="role in directoryRoles"
                :key="role.id"
                :label="formatRoleLabel(role)"
                :value="role.id"
              />
            </el-select>
          </el-form-item>
        </template>
        <!-- Lock-1 §K3 (节点审批人) authoring sub-form: a TYPED node picker restricted to the
             publish-time-legal upstream approval nodes (D0 §10.2 — never a free-text node-key
             input). Candidates come from the api's `priorApproverNodeOptions` (the shipped app
             derives them via `legalPriorApproverNodeKeys` — the FE mirror of the backend publish
             dominance gate, which stays the sole arbiter). -->
        <el-form-item
          v-else-if="approvalSourceKind(node.key, sourceIndex) === 'prior_node_approver'"
          label="引用审批节点"
        >
          <el-select
            :model-value="priorNodeApproverKey(node.key, sourceIndex)"
            size="small"
            :disabled="readOnly"
            class="ms-w-240"
            placeholder="选择上游审批节点"
            data-testid="approval-node-source-prior-node"
            @update:model-value="(key: string) => setPriorNodeApproverKey(node.key, sourceIndex, key)"
          >
            <el-option
              v-for="option in priorApproverNodeOptionsFor(node.key)"
              :key="option.key"
              :label="option.label"
              :value="option.key"
            />
          </el-select>
          <p
            v-if="priorApproverNodeOptionsFor(node.key).length === 0"
            class="template-authoring__hint template-authoring__hint--warn"
            data-testid="approval-node-source-prior-node-empty"
          >当前节点上游没有可引用的审批节点（引用目标必须位于每条可达路径的上游）</p>
        </el-form-item>
        <!-- Lock-1 §K1 (用户组) authoring sub-form: a TYPED multi-select restricted to groups
             BOUND to the template's org (D0 §10.2 — never a free-text/raw-id input). A group
             outside the binding fails publish (values-free 400), never at dispatch; the picker
             only OFFERS bound candidates so authoring stays honest without relaxing the backend
             arbiter (`assertUserGroupSourcesBoundToOrg`). -->
        <el-form-item
          v-else-if="approvalSourceKind(node.key, sourceIndex) === 'user_group'"
          label="选择用户组"
        >
          <el-select
            :model-value="approvalSourceGroupIds(node.key, sourceIndex)"
            multiple
            filterable
            size="small"
            :disabled="readOnly"
            :loading="memberGroupOptionsLoading"
            class="ms-w-360"
            placeholder="选择已绑定的用户组"
            data-testid="approval-node-source-group-picker"
            @update:model-value="(ids: string[]) => setApprovalSourceGroupIds(node.key, sourceIndex, ids)"
          >
            <el-option
              v-for="group in memberGroupOptions"
              :key="group.id"
              :label="formatMemberGroupLabel(group)"
              :value="group.id"
            />
          </el-select>
          <p
            v-if="!readOnly && memberGroupOptions.length === 0 && !memberGroupOptionsLoading"
            class="template-authoring__hint template-authoring__hint--warn"
            data-testid="approval-node-source-group-empty"
          >当前组织尚无已绑定的可用用户组（需管理员先绑定用户组才能选择）</p>
        </el-form-item>
        <!-- G-5 sentinel hint: a starter preset's placeholder role surfaces HERE, in the editor,
             so the admin replaces it before publish (rather than hitting the publish-time 400).
             P1-B: scoped to THIS card's own source, not the node-wide aggregate — a node with N
             cards points the hint at the exact offending card. -->
        <el-alert
          v-if="approvalSourceIsPlaceholder(node.key, sourceIndex)"
          type="warning"
          :closable="false"
          show-icon
          class="template-authoring__placeholder-hint"
          data-testid="approval-node-placeholder-hint"
          title="此为占位审批角色，发布前请替换为真实角色 ID"
          description="占位角色无人可认领，未替换将无法发布该审批表单。"
        />
        <!-- P1-B remove affordance: fail-closed — a node must always keep ≥1 source. `disabled` here
             is the UX signal; the actual guard lives in `removeApprovalSourceCard` itself (refuses
             at length<=1 regardless of this attribute — M7: this is a real, working control, not
             theater, and it stays correct even if a caller bypasses the disabled state). -->
        <div class="approval-node-source-card-actions">
          <el-button
            size="small"
            :disabled="readOnly || approvalSourceCount(node.key) <= 1"
            data-testid="approval-node-source-remove"
            @click="removeApprovalSourceCard(node.key, sourceIndex)"
          >移除此{{ node.type === 'handler' ? '办理人' : '审批人' }}来源</el-button>
        </div>
      </div>
      <!-- P1-B "＋添加审批人": appends one more source card, defaulted from the registry roster (never
           a hand-picked kind — see defaultNewSourceKind). Sources form a UNION at runtime; the
           resolver dedups overlapping people across cards (M8 — this editor never dedups, sorts, or
           reorders; master §P1-B item 4 / M5). -->
      <div class="approval-node-source-add">
        <el-button
          size="small"
          :disabled="readOnly"
          data-testid="approval-node-source-add"
          @click="addApprovalSourceCard(node.key, defaultNewSourceKind())"
        ><el-icon><Plus /></el-icon>{{ node.type === 'handler' ? '＋添加办理人' : '＋添加审批人' }}</el-button>
        <p
          v-if="approvalSourceCount(node.key) > 1"
          class="template-authoring__hint"
          data-testid="approval-node-source-union-hint"
        >已配置 {{ approvalSourceCount(node.key) }} 个来源，取其并集；同一人出现在多个来源时，系统运行时自动去重（此编辑器本身不做去重或排序）</p>
      </div>
      </template>
      <!-- Approval-node policy grid: 审批模式 / 空审批人策略 / 自审策略. Handler nodes render NONE of
           these (M7 no inert controls) — a handler has NO empty-assignee/fallback key (§1.2) and no
           self-approval merge; its own controls are the 办理模式 + 办理意见 below. -->
      <div v-if="node.type === 'approval' && (!approvalNodeOmitsSources(node.key) || hiddenBlockRevealed('policy'))" class="template-authoring__grid template-authoring__approval-node-policy">
        <el-form-item label="审批模式">
          <el-select
            :model-value="approvalNodeMode(node.key)"
            :disabled="readOnly"
            class="ms-w-100pct"
            data-testid="approval-node-mode"
            @update:model-value="(mode: ApprovalMode) => setApprovalNodeMode(node.key, mode)"
          >
            <el-option label="单人通过" value="single" />
            <el-option label="全部通过" value="all" />
            <el-option label="任一通过" value="any" />
            <el-option
              label="依次审批"
              value="sequential"
              :disabled="approvalNodeInParallelRegion(node.key)"
              data-testid="approval-node-mode-sequential-option"
            />
            <!-- P1-C (T2-4 N-of-M / 门槛会签): linear-only in v1 — the backend rejects a 'threshold'
                 node inside a parallel region (APPROVAL_THRESHOLD_IN_PARALLEL). Disabled (not
                 hidden) here so an already-threshold node picked up from outside a parallel region
                 stays visibly selected if later moved into one; `setApprovalNodeMode` is the actual
                 fail-closed floor (a disabled option cannot dispatch anyway, but that guard is not
                 the ONLY enforcement point). -->
            <el-option
              label="门槛会签（N 人同意）"
              value="threshold"
              :disabled="approvalNodeInParallelRegion(node.key)"
              data-testid="approval-node-mode-threshold-option"
            />
          </el-select>
          <p
            v-if="approvalNodeInParallelRegion(node.key)"
            class="template-authoring__hint"
            data-testid="approval-node-threshold-parallel-hint"
          >位于并行分支内，暂不支持门槛会签或依次审批（v1 仅支持线性路径）</p>
        </el-form-item>
        <!-- P1-C: typed N-of-M control, rendered only under 'threshold' mode. M is resolved from
             this node's assignee-source UNION at runtime (the backend's static N<=M publish bound
             applies only to the legacy assigneeType/assigneeIds shape this editor never emits), so
             an unreachable N fails closed at dispatch (APPROVAL_THRESHOLD_UNREACHABLE), not here —
             this hint says so honestly rather than pretending to validate M (M8). -->
        <el-form-item v-if="approvalNodeMode(node.key) === 'threshold'" label="通过所需人数（N）">
          <el-input-number
            :model-value="approvalNodeThreshold(node.key)"
            :min="1"
            :step="1"
            :disabled="readOnly"
            data-testid="approval-node-threshold"
            @update:model-value="(value: number) => setApprovalNodeThreshold(node.key, value ?? 1)"
          />
          <p class="template-authoring__hint">
            需要 N 位不同审批人同意才通过；实际可用人数（M）由上方审批人来源在实例运行时解析，若解析结果不足 N 人，该节点会在运行时失败（而非发布时被拒绝）。
          </p>
        </el-form-item>
        <!-- W1-1a (Lock-4 §3 F4-B, OD-L4-3(a)): 'designated' joins 报错/自动通过; its targets ride the ONE
             key `emptyAssigneeFallback`, filled through the SAME typed directory pickers as the
             static_user/static_role sub-form above (D0 §10.2 — never a raw-id input). Approval-only:
             this whole grid never renders for a handler node (§1.2). -->
        <el-form-item label="空审批人策略">
          <el-select
            :model-value="approvalNodeEmptyPolicy(node.key)"
            :disabled="readOnly"
            class="ms-w-100pct"
            data-testid="approval-node-empty-policy"
            @update:model-value="(policy: EmptyAssigneePolicy) => setApprovalNodeEmptyPolicy(node.key, policy)"
          >
            <el-option label="报错" value="error" />
            <el-option label="自动通过" value="auto-approve" />
            <el-option :label="EMPTY_ASSIGNEE_DESIGNATED_LABEL" value="designated" />
          </el-select>
        </el-form-item>
        <!-- Full-width, label-on-top rows: outside an <el-form>, an item's label auto-sizes to its text, so
             in the narrow inspector a long label (or the hint copy) left the control 0px wide —
             found by the browser lane (approval-canvas-sole-surface.spec.ts, W1-1a test). -->
        <template v-if="approvalNodeEmptyPolicy(node.key) === 'designated'">
          <el-form-item label="转交给（用户）" label-position="top" class="template-authoring__approval-node-policy-wide">
            <el-select
              :model-value="approvalNodeEmptyFallbackIds(node.key, 'user')"
              multiple
              filterable
              remote
              :remote-method="onUserSearch"
              :loading="directoryUsersLoading"
              size="small"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="搜索用户名 / 邮箱"
              data-testid="approval-node-empty-fallback-user-picker"
              @update:model-value="(ids: string[]) => setApprovalNodeEmptyAssigneeFallbackIds(node.key, 'user', ids)"
              @visible-change="(visible: boolean) => visible && onUserSearch('')"
            >
              <el-option
                v-for="user in directoryUsers"
                :key="user.id"
                :label="formatUserLabel(user)"
                :value="user.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item label="转交给（角色）" label-position="top" class="template-authoring__approval-node-policy-wide">
            <el-select
              :model-value="approvalNodeEmptyFallbackIds(node.key, 'role')"
              multiple
              filterable
              size="small"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="选择角色"
              data-testid="approval-node-empty-fallback-role-picker"
              @update:model-value="(ids: string[]) => setApprovalNodeEmptyAssigneeFallbackIds(node.key, 'role', ids)"
            >
              <el-option
                v-for="role in directoryRoles"
                :key="role.id"
                :label="formatRoleLabel(role)"
                :value="role.id"
              />
            </el-select>
            <p class="template-authoring__hint" data-testid="approval-node-empty-fallback-hint">{{ EMPTY_ASSIGNEE_DESIGNATED_HINT }}</p>
          </el-form-item>
        </template>
        <!-- W1-1a (Lock-4 §2 F4-C): the four-value same-person control REPLACES the shipped 自审合并
             checkbox (implementer default (a)) and owns `mergeWithRequester` + `samePersonPolicy`
             together; 默认 omits both keys (default (b)). Value/options are DERIVED from the live edit's
             `autoApprovalPolicy` via the shared helpers, so the canvas and linear editors agree. -->
        <el-form-item label="审批人与发起人为同一人时" label-position="top" class="template-authoring__approval-node-policy-wide">
          <el-select
            :model-value="approvalNodeSamePersonValue(node.key)"
            :disabled="readOnly || !approvalNodeSamePersonEditable(node.key)"
            class="ms-w-100pct"
            data-testid="approval-node-same-person-policy"
            @update:model-value="(value: string) => setApprovalNodeSamePersonPolicy(node.key, value)"
          >
            <el-option
              v-for="option in approvalNodeSamePersonOptions(node.key)"
              :key="option.value"
              :label="option.label"
              :value="option.value"
            />
          </el-select>
          <p class="template-authoring__hint" data-testid="approval-node-same-person-hint">{{ approvalNodeSamePersonOverrideHint }}</p>
          <p
            v-if="isSamePersonTransferValue(approvalNodeSamePersonValue(node.key))"
            class="template-authoring__hint"
            data-testid="approval-node-same-person-transfer-hint"
          >{{ SAME_PERSON_TRANSFER_HINT }}</p>
        </el-form-item>
      </div>
      <!-- P1-C (T1-1) node-level SLA timeout — approval-node-only (a handler config forbids the
           `timeout` key, §1.2), so this section renders only in the SAME `node.type === 'approval'`
           scope as the policy grid above, never for a handler. -->
      <div v-if="node.type === 'approval' && (!approvalNodeOmitsSources(node.key) || hiddenBlockRevealed('timeout'))" class="template-authoring__approval-node-timeout" data-testid="approval-node-timeout-section">
        <el-form-item label="节点超时">
          <el-checkbox
            :model-value="Boolean(approvalNodeTimeout(node.key))"
            :disabled="readOnly || approvalNodeInParallelRegion(node.key)"
            data-testid="approval-node-timeout-enabled"
            @update:model-value="(enabled: boolean) => setApprovalNodeTimeoutEnabled(node.key, enabled)"
          >启用超时处理</el-checkbox>
          <p
            v-if="approvalNodeInParallelRegion(node.key)"
            class="template-authoring__hint"
            data-testid="approval-node-timeout-parallel-hint"
          >位于并行分支内，暂不支持节点超时（v1 仅支持线性路径）</p>
        </el-form-item>
        <template v-if="approvalNodeTimeout(node.key)">
          <el-form-item label="超时时长（分钟）">
            <el-input-number
              :model-value="approvalNodeTimeout(node.key)?.afterMinutes"
              :min="1"
              :max="NODE_TIMEOUT_MAX_AFTER_MINUTES"
              :step="1"
              :disabled="readOnly"
              data-testid="approval-node-timeout-after-minutes"
              @update:model-value="(value: number) => setApprovalNodeTimeoutAfterMinutes(node.key, value ?? 1)"
            />
          </el-form-item>
          <el-form-item label="超时后动作">
            <el-select
              :model-value="approvalNodeTimeout(node.key)?.effect"
              :disabled="readOnly"
              class="ms-w-100pct"
              data-testid="approval-node-timeout-effect"
              @update:model-value="(effect: SupportedNodeTimeoutEffect) => setApprovalNodeTimeoutEffect(node.key, effect)"
            >
              <!-- P1-C: ONLY the effects `ApprovalSlaScheduler.fireNodeTimeouts` actually acts on and
                   publish accepts — 'auto_approve'/'auto_reject' are reserved and NEVER offered here
                   (M6/M8: do not invent a capability the engine doesn't implement). -->
              <el-option
                v-for="effect in NODE_TIMEOUT_SUPPORTED_EFFECTS"
                :key="effect"
                :label="nodeTimeoutEffectOptionLabel(effect)"
                :value="effect"
              />
            </el-select>
          </el-form-item>
          <el-form-item v-if="approvalNodeTimeout(node.key)?.effect === 'transfer'" label="转交给">
            <el-select
              :model-value="approvalNodeTimeout(node.key)?.transferToUserId"
              filterable
              remote
              :remote-method="onUserSearch"
              :loading="directoryUsersLoading"
              :disabled="readOnly"
              class="ms-w-360"
              placeholder="搜索用户名 / 邮箱"
              data-testid="approval-node-timeout-transfer-target"
              @update:model-value="(userId: string) => setApprovalNodeTimeoutTransferToUserId(node.key, userId)"
              @visible-change="(visible: boolean) => visible && onUserSearch('')"
            >
              <el-option
                v-for="user in directoryUsers"
                :key="user.id"
                :label="formatUserLabel(user)"
                :value="user.id"
              />
            </el-select>
          </el-form-item>
          <el-form-item v-else-if="approvalNodeTimeout(node.key)?.effect === 'jump'" label="跳转到节点">
            <!-- Business labels only (`timeoutJumpTargetOptions`'s `label`) — never a raw node key in
                 the rendered option text (M8). Options already exclude this node and any node inside
                 a parallel region (mirrors `validateNodeTimeoutConfigs`'s jump-target legality). -->
            <el-select
              :model-value="approvalNodeTimeout(node.key)?.jumpToNodeKey"
              :disabled="readOnly"
              class="ms-w-240"
              placeholder="选择目标审批节点"
              data-testid="approval-node-timeout-jump-target"
              @update:model-value="(targetNodeKey: string) => setApprovalNodeTimeoutJumpToNodeKey(node.key, targetNodeKey)"
            >
              <el-option
                v-for="option in timeoutJumpTargetOptions(node.key)"
                :key="option.key"
                :label="option.label"
                :value="option.key"
              />
            </el-select>
          </el-form-item>
          <el-form-item label="计时方式">
            <div
              class="approval-node-source-roster"
              role="radiogroup"
              aria-label="计时方式"
              data-testid="approval-node-timeout-unit"
            >
              <label class="approval-node-source-roster-option">
                <input
                  type="radio"
                  name="approval-node-timeout-unit"
                  :checked="(approvalNodeTimeout(node.key)?.unit ?? 'wall_clock') === 'wall_clock'"
                  :disabled="readOnly"
                  data-testid="approval-node-timeout-unit-wall-clock"
                  @change="() => setApprovalNodeTimeoutUnit(node.key, 'wall_clock')"
                />
                <span>自然时间</span>
              </label>
              <label class="approval-node-source-roster-option">
                <input
                  type="radio"
                  name="approval-node-timeout-unit"
                  :checked="approvalNodeTimeout(node.key)?.unit === 'business'"
                  :disabled="readOnly"
                  data-testid="approval-node-timeout-unit-business"
                  @change="() => setApprovalNodeTimeoutUnit(node.key, 'business')"
                />
                <span>工作时间</span>
              </label>
            </div>
          </el-form-item>
        </template>
      </div>
      <!-- Lock-3 §1.1 — handler-node controls: 办理模式 (会签/或签) + 办理意见 (opt-in). NO empty policy,
           NO self-approval, NO fallback control renders here (M7). -->
      <div v-else-if="node.type === 'handler'" class="template-authoring__grid template-authoring__approval-node-policy">
        <el-form-item label="办理模式">
          <el-select
            :model-value="handlerNodeMode(node.key)"
            :disabled="readOnly || approvalNodeEditFor(node.key)?.handlerWorkMode === 'independent'"
            class="ms-w-100pct"
            data-testid="handler-node-mode"
            @update:model-value="(mode: HandlerMode) => setHandlerNodeMode(node.key, mode)"
          >
            <el-option label="会签（全部提交）" value="all" />
            <el-option label="或签（任一提交）" value="any" />
          </el-select>
          <p v-if="approvalNodeEditFor(node.key)?.handlerWorkMode === 'independent'" class="template-authoring__hint">
            独立并行办理。每人的答复单独保存，所有人提交后再进入下一环节。
          </p>
        </el-form-item>
        <el-form-item label="办理意见">
          <el-checkbox
            :model-value="handlerNodeOpinionRequired(node.key)"
            :disabled="readOnly"
            data-testid="handler-node-opinion-required"
            @update:model-value="(required: boolean) => setHandlerNodeOpinionRequired(node.key, required)"
          >提交时必须填写办理意见</el-checkbox>
        </el-form-item>
      </div>
    </section>

    <!-- Lock-0 L0-1/L0-6: 字段权限 tab content (renamed from 表单权限, approval-form-ux-slice1
         20260916 design §2.1). Renders alone when tabbed (activeTabId === 'fieldPermissions');
         alongside the assignee section, unchanged, in flat/list mode. -->
    <section
      v-show="showFieldPermissionsSection"
      class="template-authoring__approval-node-section"
      data-testid="approval-node-section-field-permissions"
    >
      <div class="template-authoring__field-perms" data-testid="approval-node-field-permissions">
        <div class="template-authoring__field-perms-head"><strong>字段权限</strong></div>
        <div
          v-for="field in fieldPermissionFields"
          :key="field.id"
          class="template-authoring__field-perm-row"
          data-testid="approval-node-field-permission-row"
        >
          <span class="template-authoring__field-perm-label">{{ field.label || '未命名字段' }}</span>
          <el-select
            :model-value="approvalNodeFieldAccess(node.key, field.id)"
            :disabled="readOnly"
            size="small"
            class="ms-w-130"
            :data-testid="`approval-node-field-access-${field.id}`"
            @update:model-value="(access: NodeFieldAccess) => setApprovalNodeFieldAccess(node.key, field.id, access)"
          >
            <!-- Option set derives from fieldAccessOptionsFor (script setup, Lock-7B OD-L7B-7 /
                 G-15) rather than four hand-written <el-option>s — see that function's comment for
                 the handler-only `required` rule. The linear editor (approval steps) never renders
                 it at all. -->
            <el-option
              v-for="access in fieldAccessOptionsFor(node.type)"
              :key="access"
              :label="FIELD_ACCESS_LABELS[access]"
              :value="access"
            />
          </el-select>
          <!-- Lock-7 G-13: the readonly honesty copy is retired here in the SAME change as the linear
               editor (L0-6 one-change rule) — `只读`/`隐藏` are now enforced server-side. -->
          <!-- D5: same render condition as the linear editor — WIRED: renders whenever a hidden field
               is a routing driver (graph-wide routingDriverFieldIds is provided via the api). Accurate
               under OD-L7-8(a): a driver can never be editable, so hiding only affects the echo. -->
          <span
            v-if="approvalNodeFieldAccess(node.key, field.id) === 'hidden' && routingDriverFieldIds.has(field.id)"
            class="template-authoring__hint template-authoring__hint--warn"
            data-testid="approval-node-field-routing-hint"
          >{{ FIELD_PERMISSION_ROUTING_HINT }}</span>
        </div>
      </div>
    </section>

    <!-- Lock-0 L0-1 / Lock-5 §1.1 L5-A: 操作权限 tab content. Only reachable when the tabs context is
         active AND the registry declared ≥1 ratified operation policy for this node type. Every row
         is driven by `operationPoliciesForNode` — the registry's OWN data — so a capability whose
         server enforcement has not landed cannot render a control (master M7/M8, gate E-2), and a
         registry fixture with no entries renders no tab at all (gate E-1's positive control).

         Lock-5 §1.3: `commentRequired` renders as ONE three-way 审批意见 select, driven by the
         registry's `commentRequiredByNodeType` row (approval nodes only; the server checks it at the
         approve / reject decision). `returnReviewMode` deliberately has NO control here: it is part
         of the persisted schema (publish validates it) but is not enforced — Lock-5 §1.2 ("no
         `returnReviewMode` control renders"). `signaturePolicy` renders no control anywhere
         (OD-L5-10(a)). -->
    <section
      v-if="isTabbed && activeTabId === 'operations'"
      class="template-authoring__approval-node-section"
      data-testid="approval-node-section-operations"
    >
      <div class="template-authoring__field-perms" data-testid="approval-node-operation-policies">
        <div
          v-for="policy in operationPoliciesForNode"
          :key="policy.id"
          class="template-authoring__field-perm-row"
          data-testid="approval-node-operation-policy-row"
        >
          <el-checkbox
            :model-value="operationPolicyChecked(policy)"
            :disabled="readOnly || operationPolicyIsMixed(policy)"
            :data-testid="`approval-node-operation-policy-${policy.id}`"
            @update:model-value="(allowed: boolean) => setOperationPolicy(policy, allowed)"
          >{{ policy.label }}</el-checkbox>
          <!-- A-7 / M8: a persisted MIXED add/reduce pair is unrepresentable by one checkbox, so the
               control is disabled and says exactly why — never silently picking an arm. -->
          <span
            v-if="operationPolicyIsMixed(policy)"
            class="template-authoring__hint template-authoring__hint--warn"
            :data-testid="`approval-node-operation-policy-mixed-${policy.id}`"
          >{{ OPERATION_POLICY_MIXED_HINT }}</span>
        </div>
        <!-- Lock-5 §1.3 — 审批意见: never / reject_only (default ≡ absent) / always. Writes the SAME
             `nodeOperationPolicy` object the checkboxes above write; siblings survive every pick. -->
        <div
          v-if="commentRequiredCapability"
          class="template-authoring__field-perm-row"
          data-testid="approval-node-comment-required-row"
        >
          <span class="template-authoring__field-perm-label">{{ commentRequiredCapability.label }}</span>
          <el-select
            :model-value="commentRequiredSelectValue"
            :disabled="readOnly || commentRequiredState.kind === 'unknown'"
            size="small"
            class="ms-w-160"
            data-testid="approval-node-comment-required"
            @update:model-value="(value: string) => setCommentRequired(value)"
          >
            <el-option
              v-if="commentRequiredState.kind === 'unknown'"
              :label="COMMENT_REQUIRED_UNKNOWN_LABEL"
              :value="COMMENT_REQUIRED_UNKNOWN_SELECT_VALUE"
            />
            <el-option
              v-for="option in commentRequiredCapability.options"
              :key="option.value"
              :label="option.label"
              :value="option.value"
            />
          </el-select>
          <span
            v-if="commentRequiredSelectValue === 'always'"
            class="template-authoring__hint"
            data-testid="approval-node-comment-required-always-hint"
          >{{ COMMENT_REQUIRED_ALWAYS_HINT }}</span>
        </div>
        <!-- §1.1 A-4: an in-flight instance pins its own frozen `published_definition_id`, so a flip
             reaches only instances created AFTER the next publish. The authoring copy must say so or
             an administrator reads the checkbox as immediate. -->
        <p class="template-authoring__hint" data-testid="approval-node-operation-policy-scope-hint">
          {{ OPERATION_POLICY_SCOPE_HINT }}
        </p>
      </div>
    </section>
    </div>

    <!-- approval (legacy / no edit) / other — read-only summary. -->
    <template v-else>
      <ul v-if="nodeConfigSummary(node).length" class="template-authoring__node-summary">
        <li v-for="(line, lineIndex) in nodeConfigSummary(node)" :key="lineIndex">{{ line }}</li>
      </ul>
      <div v-else class="template-authoring__hint">（无可编辑配置）</div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, toRefs, unref, type ComputedRef, type Ref } from 'vue'
import { Plus } from '@element-plus/icons-vue'
import type {
  ApprovalAssigneeSource,
  ApprovalAssigneeSourceKind,
  ApprovalMode,
  ApprovalNode,
  ApprovalType,
  EmptyAssigneePolicy,
  HandlerMode,
  NodeFieldAccess,
  NodeOperationPolicy,
  ParallelNodeConfig,
  RequesterChoiceAssigneeSource,
  SupportedNodeTimeoutEffect,
} from '../../types/approval'
import { NODE_FIELD_ACCESS_VALUES } from '../../types/approval'
import {
  APPROVAL_NODE_CONFIG_EDITOR_KEY,
} from '../nodeConfigEditorContext'
import type { ConditionRuleEdit, ConditionRuleOperator } from '../conditionEdit'
import {
  conditionOperatorsForField,
  conditionRuleValueIssues,
  conditionStoredValueNoteShown,
  conditionStoredValuePreview,
  conditionValueCopy,
  conditionValueIssueText,
  conditionValueKind,
  conditionValueShowsBlank,
  formatConditionListText,
  isCurrentOptionValue,
  isOptionKind,
  parseConditionListText,
  parseConditionNumber,
  sameConditionList,
  STALE_OPTION_KEY,
  type ConditionValueField,
  type ConditionValueKind,
} from '../conditionValueTyping'
import { useLocale } from '../../composables/useLocale'
import {
  PARALLEL_JOIN_MODES,
  CC_TARGET_TYPES,
  NODE_TIMEOUT_MAX_AFTER_MINUTES,
  NODE_TIMEOUT_SUPPORTED_EFFECTS,
  approvalNodeEditOmitsAssigneeSources,
  AUTO_APPROVE_HIDDEN_BLOCK_IDS,
  type AutoApproveHiddenBlockId,
  type HiddenBlockLiveErrors,
  // W1-1a (Lock-4 F4-B / F4-C) — the SAME helpers + copy the linear editor uses.
  EMPTY_ASSIGNEE_DESIGNATED_HINT,
  EMPTY_ASSIGNEE_DESIGNATED_LABEL,
  SAME_PERSON_TRANSFER_HINT,
  samePersonChoiceOptions,
  samePersonControlState,
  samePersonOverrideHint,
  samePersonSelectValue,
} from '../templateAuthoring'
import {
  APPROVAL_ASSIGNEE_SOURCE_LABELS,
  DEFAULT_APPROVAL_CAPABILITY_REGISTRY,
  assigneeSourceRoster,
  isRegisteredAssigneeSourceKind,
  commentRequiredCapabilityFor,
  type ApprovalCapabilityRegistry,
  type ApprovalOperationPolicyCapability,
} from '../approvalCapabilityRegistry'
import {
  COMMENT_REQUIRED_ALWAYS_HINT,
  COMMENT_REQUIRED_UNKNOWN_LABEL,
  COMMENT_REQUIRED_UNKNOWN_SELECT_VALUE,
  OPERATION_POLICY_MIXED_HINT,
  OPERATION_POLICY_SCOPE_HINT,
  applyCommentRequiredChoice,
  applyOperationPolicyControl,
  commentRequiredControlState,
  isNodeCommentRequired,
  operationPolicyControlState,
} from '../nodeOperationPolicyEdit'
import { APPROVAL_CANVAS_INSPECTOR_TABS_KEY } from '../canvasInspectorTabsContext'
import { FIELD_PERMISSION_ROUTING_HINT } from '../fieldPermissionHonestyCopy'

const props = defineProps<{
  node: ApprovalNode
  /** Lock-0 L0-2 capability registry. Optional — defaults to the shipped registry; tests override
   *  it for the A-3 exact-set / A-4 unknown-kind fixtures. */
  registry?: ApprovalCapabilityRegistry
}>()

const api = inject(APPROVAL_NODE_CONFIG_EDITOR_KEY)
if (!api) {
  throw new Error('ApprovalGraphNodeConfigEditor requires APPROVAL_NODE_CONFIG_EDITOR_KEY')
}

// ── Lock-0 L0-1 tab presentation (optional — absent in the flag-off flat renderer) ──
const tabsCtx = inject(APPROVAL_CANVAS_INSPECTOR_TABS_KEY, undefined)
const isTabbed = computed(() => Boolean(tabsCtx?.active.value))
const activeTabId = computed(() => (isTabbed.value ? tabsCtx!.activeTab.value : null))
const showAssigneeSection = computed(() => activeTabId.value === null || activeTabId.value === 'assignee')
const showFieldPermissionsSection = computed(
  () => activeTabId.value === null || activeTabId.value === 'fieldPermissions',
)

// ── Lock-0 L0-2 capability registry ──────────────────────────────────────────────────────────
const registry = computed(() => props.registry ?? DEFAULT_APPROVAL_CAPABILITY_REGISTRY)
// Lock-1 OD-L1-7(a): the cc target-type select offers the backend-accepted set (CC_TARGET_TYPES),
// with 用户组 gated on the "`user_group` (cc)" registry row — the cc half's M4 admission, read
// mechanically from the same registry the approver/handler rosters read, never a hand flag.
const ccTargetTypeOptions = computed(() =>
  CC_TARGET_TYPES.filter((targetType) => targetType !== 'group' || isRegisteredAssigneeSourceKind(registry.value, 'cc', 'user_group')),
)
// The same admission gates RENDERING a persisted 'group' target (picker + empty hint), not only
// offering it: outside the registry the value is read-only (unknown line), never re-typed.
const ccGroupTargetOffered = computed(() => ccTargetTypeOptions.value.includes('group'))
const assigneeSourceRosterForNode = computed(() => {
  const roster = assigneeSourceRoster(registry.value, props.node.type)
  // Lock-2 §2.4 C-7 form-schema precondition (gate D-6): the two contact-derived kinds are
  // OFFERED only when the form declares an eligible (top-level `user`) field — the affordance is
  // schema-selected, and the backend publish validator remains the enforcement (an affordance is
  // not a boundary). A kind ALREADY configured on this node stays offered regardless, so a
  // persisted source never loses its checked radio when the form's last user field is removed
  // (the unknown-value-safety posture: presentation must not orphan a stored value).
  if (userFields.value.length > 0) return roster
  const configuredKinds = new Set(
    (approvalNodeEditFor(props.node.key)?.assigneeSources ?? []).map((source) => source.kind),
  )
  return roster.filter(
    (capability) =>
      (capability.kind !== 'form_field_user_manager' && capability.kind !== 'form_field_user_dept_head')
      || configuredKinds.has(capability.kind),
  )
})
const operationPoliciesForNode = computed(
  () => registry.value.operationPoliciesByNodeType[props.node.type] ?? [],
)

// ── Lock-5 §1.1 L5-A — 操作权限 controls ───────────────────────────────────────────────────────
// The tab reads and writes the SAME `nodeOperationPolicy` object the server enforces (§2.3: one
// config, two doors — the FE mirror is not a second predicate). All projection logic lives in the
// pure `nodeOperationPolicyEdit` module so it is testable without mounting.
const nodeOperationPolicy = computed<NodeOperationPolicy | undefined>(() => {
  const edit = approvalNodeEditFor(props.node.key)
  // `null` ≡ the author cleared every switch; the persisted key is being removed.
  if (edit && edit.nodeOperationPolicy !== undefined) return edit.nodeOperationPolicy ?? undefined
  const config = props.node.config as { nodeOperationPolicy?: NodeOperationPolicy } | undefined
  return config?.nodeOperationPolicy
})

function operationPolicyIsMixed(capability: ApprovalOperationPolicyCapability): boolean {
  return operationPolicyControlState(nodeOperationPolicy.value, capability).kind === 'mixed'
}

function operationPolicyChecked(capability: ApprovalOperationPolicyCapability): boolean {
  const state = operationPolicyControlState(nodeOperationPolicy.value, capability)
  // A mixed pair has no single truth to show; the box renders unchecked AND disabled, with the
  // honest hint beside it saying the editor cannot express the persisted combination.
  return state.kind === 'editable' ? state.allowed : false
}

function setOperationPolicy(capability: ApprovalOperationPolicyCapability, allowed: boolean): void {
  const edit = approvalNodeEditFor(props.node.key)
  if (!edit) return
  // Fail-closed at the mutator, not only via `:disabled`: a disabled Element-Plus checkbox still
  // has a programmatic update path, and a mixed pair must never be collapsed by a stray write.
  if (operationPolicyIsMixed(capability)) return
  edit.nodeOperationPolicy = applyOperationPolicyControl(nodeOperationPolicy.value, capability, allowed) ?? null
}

// ── Lock-5 §1.3 — 审批意见 select (`commentRequired`) ───────────────────────────────────────────
// Registry-driven like the checkboxes: no row for this node type ⇒ no select (handler nodes carry
// their own 办理意见 control instead). Projection and write logic live in `nodeOperationPolicyEdit`.
const commentRequiredCapability = computed(() => commentRequiredCapabilityFor(registry.value, props.node.type))
const commentRequiredState = computed(() => commentRequiredControlState(nodeOperationPolicy.value))
const commentRequiredSelectValue = computed(() => {
  const state = commentRequiredState.value
  return state.kind === 'editable' ? state.value : COMMENT_REQUIRED_UNKNOWN_SELECT_VALUE
})

function setCommentRequired(value: unknown): void {
  const edit = approvalNodeEditFor(props.node.key)
  if (!edit) return
  // Fail-closed at the mutator, not only via `:disabled`: an unknown persisted value is never
  // overwritten, and only one of the three known values may be written.
  if (readOnly.value || !isNodeCommentRequired(value)) return
  const current = nodeOperationPolicy.value
  const next = applyCommentRequiredChoice(current, value)
  // Same reference ⇒ nothing changed (re-pick or unknown); leave the edit untouched.
  if (next === current) return
  edit.nodeOperationPolicy = next ?? null
}

function unwrap<T>(value: ComputedRef<T> | Ref<T> | T): T {
  return unref(value as ComputedRef<T> | Ref<T> | T)
}

const readOnly = computed(() => Boolean(unwrap(api.readOnly)))
const conditionFieldOptions = computed(() => unwrap(api.conditionFieldOptions))
const userFields = computed(() => unwrap(api.userFields))
const conditionFormulaInsertOptions = computed(() => unwrap(api.conditionFormulaInsertOptions))
const fieldPermissionFields = computed(() => unwrap(api.fieldPermissionFields))
const directoryUsers = computed(() => unwrap(api.directoryUsers))
const directoryUsersLoading = computed(() => Boolean(unwrap(api.directoryUsersLoading)))
const directoryRoles = computed(() => unwrap(api.directoryRoles))
const formulaRoles = computed(() => unwrap(api.formulaRoles))
// Lock-1 §K1: org-scoped bound-group picker options + loading flag.
const memberGroupOptions = computed(() => unwrap(api.memberGroupOptions))
const memberGroupOptionsLoading = computed(() => Boolean(unwrap(api.memberGroupOptionsLoading)))

// ── R-43 (B) typed branch condition values ────────────────────────────────────────────────────
// The rule edit (`ConditionRuleEdit.value: unknown`) already carries any JSON value verbatim; this
// editor now WRITES the type the backend executor compares against. Rules that can never take
// effect are only MARKED (display) — never rewritten on load, never a save/publish blocker.
const { isZh } = useLocale()
const conditionCopy = computed(() => conditionValueCopy(isZh.value))
// `in` textarea text per rule, so a half-typed line (trailing newline) survives the re-render.
const ruleListTextBuffers = new WeakMap<ConditionRuleEdit, string>()

function ruleField(rule: ConditionRuleEdit): ConditionValueField | null {
  const id = typeof rule.fieldId === 'string' ? rule.fieldId.trim() : ''
  const option = conditionFieldOptions.value.find((candidate) => candidate.id === id)
  if (!option?.type) return null
  return option.listValued
    ? { type: option.type, options: option.options ?? [], listValued: true }
    : { type: option.type, options: option.options ?? [] }
}
function ruleKind(rule: ConditionRuleEdit): ConditionValueKind {
  return conditionValueKind(ruleField(rule))
}
function ruleIsOption(rule: ConditionRuleEdit): boolean {
  return isOptionKind(ruleKind(rule))
}
function ruleFieldOptions(rule: ConditionRuleEdit) {
  return [...(ruleField(rule)?.options ?? [])]
}
function ruleOperatorChoices(rule: ConditionRuleEdit) {
  const choices = conditionOperatorsForField(ruleField(rule)).map((operator) => ({
    value: operator,
    label: conditionOperatorLabel(operator),
    disabled: false,
  }))
  if (!choices.some((choice) => choice.value === rule.operator)) {
    choices.push({
      value: rule.operator,
      label: `${conditionOperatorLabel(rule.operator)}${conditionCopy.value.notApplicableSuffix}`,
      disabled: true,
    })
  }
  return choices
}
function ruleIssues(rule: ConditionRuleEdit) {
  return conditionRuleValueIssues(rule, ruleField(rule))
}
function ruleIssueText(rule: ConditionRuleEdit): string {
  return conditionValueIssueText(ruleIssues(rule), isZh.value)
}
/**
 * A free-entry value box (text / number / one-per-line list) shows a marked stored value EMPTY:
 * `el-input` emits nothing when the typed text equals what it shows, so re-entering the value as
 * displayed would change nothing. The stored value is never rewritten on load; it is shown
 * read-only next to the box instead. Option pickers have their own invalid-value placeholders.
 */
function ruleValueShownBlank(rule: ConditionRuleEdit): boolean {
  return !ruleIsOption(rule) && rule.operator !== 'isEmpty' && conditionValueShowsBlank(ruleIssues(rule))
}
/**
 * The read-only note: every blanked text box, plus a number box left empty by a non-number. Decided
 * by what the box actually SHOWS: an `in` textarea that shows text (the author's in-progress lines,
 * a non-number one included) has nothing hidden to explain, so it gets no note — only the issue mark.
 */
function ruleStoredValueShown(rule: ConditionRuleEdit): boolean {
  if (ruleIsOption(rule) || rule.operator === 'isEmpty' || isBlankRuleValue(rule.value)) return false
  if (rule.operator === 'in' && ruleListText(rule) !== '') return false
  return conditionStoredValueNoteShown(ruleIssues(rule))
}
function ruleScalarText(rule: ConditionRuleEdit): string {
  return ruleValueShownBlank(rule) ? '' : conditionRuleValueText(rule)
}
function isBlankRuleValue(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}
/**
 * A value meaningful for the NEXT field: only a text→text or number→number move keeps it. When the
 * next field does not offer the current operator, the switch goes through `onRuleOperatorChange` so
 * the kept value is reshaped too (e.g. single person eq `u1` → multi-person picker ⇒ in `[u1]`).
 */
function onRuleFieldChange(rule: ConditionRuleEdit, fieldId: string | null | undefined): void {
  const previousKind = ruleKind(rule)
  rule.fieldId = fieldId ?? ''
  const nextKind = ruleKind(rule)
  if (!(previousKind === nextKind && (nextKind === 'text' || nextKind === 'number'))) {
    rule.value = undefined
  }
  const allowed = conditionOperatorsForField(ruleField(rule))
  if (!allowed.includes(rule.operator)) onRuleOperatorChange(rule, allowed[0]!)
  ruleListTextBuffers.delete(rule)
}
/**
 * Shape the value for the NEW operator (never by the previous one: `in → isEmpty → eq` must not
 * leave a list under a single-value operator, which the executor never / always matches).
 * `in` wraps a scalar in a one-entry list; eq/neq/gt/gte/lt/lte keep a list's first entry;
 * `isEmpty` keeps the value untouched (ignored there, restored by the next operator).
 */
function onRuleOperatorChange(rule: ConditionRuleEdit, operator: ConditionRuleOperator): void {
  if (operator === 'in') {
    if (!isBlankRuleValue(rule.value) && !Array.isArray(rule.value)) rule.value = [rule.value]
  } else if (operator !== 'isEmpty' && Array.isArray(rule.value)) {
    rule.value = rule.value.length > 0 ? rule.value[0] : undefined
  }
  rule.operator = operator
  ruleListTextBuffers.delete(rule)
}
/** A stored value no current option carries (a non-string one included) shows as the invalid placeholder. */
function ruleOptionScalarStale(rule: ConditionRuleEdit): boolean {
  if (isBlankRuleValue(rule.value) || (Array.isArray(rule.value) && rule.value.length === 0)) return false
  return !isCurrentOptionValue(ruleField(rule), rule.value)
}
function ruleOptionScalar(rule: ConditionRuleEdit): string {
  if (ruleOptionScalarStale(rule)) return typeof rule.value === 'string' ? rule.value : STALE_OPTION_KEY
  return typeof rule.value === 'string' ? rule.value : ''
}
function setRuleOptionScalar(rule: ConditionRuleEdit, value: string | null | undefined): void {
  rule.value = value ? value : undefined
}
function ruleValueList(rule: ConditionRuleEdit): unknown[] {
  if (Array.isArray(rule.value)) return rule.value
  return isBlankRuleValue(rule.value) ? [] : [rule.value]
}
/** Only current option values enter the multi-select model (a stale one would render raw). */
function ruleOptionList(rule: ConditionRuleEdit): string[] {
  const list = ruleValueList(rule)
  return ruleFieldOptions(rule)
    .map((option) => option.value)
    .filter((value) => list.includes(value))
}
function ruleOptionListStaleCount(rule: ConditionRuleEdit): number {
  const field = ruleField(rule)
  return ruleValueList(rule).filter((value) => !isCurrentOptionValue(field, value)).length
}
/** Re-picking drops stale values; the list is saved in option order. */
function setRuleOptionList(rule: ConditionRuleEdit, values: string[] | null | undefined): void {
  const picked = new Set(values ?? [])
  const ordered = ruleFieldOptions(rule)
    .map((option) => option.value)
    .filter((value) => picked.has(value))
  rule.value = ordered.length > 0 ? ordered : undefined
}
function ruleNumberValue(rule: ConditionRuleEdit): number | undefined {
  // Never hand a non-number to el-input-number: it coerces on mount and would rewrite an untouched rule.
  if (typeof rule.value === 'number' && Number.isFinite(rule.value)) return rule.value
  // gt/gte/lt/lte normalise a numeric string in the executor (it works today): show its number
  // without rewriting the stored value. eq/neq compare strictly, so a string shows empty + the mark.
  const comparesNormalised = rule.operator === 'gt' || rule.operator === 'gte' || rule.operator === 'lt' || rule.operator === 'lte'
  return comparesNormalised ? parseConditionNumber(rule.value) ?? undefined : undefined
}
function setRuleNumberValue(rule: ConditionRuleEdit, value: number | null | undefined): void {
  rule.value = typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
function ruleListText(rule: ConditionRuleEdit): string {
  const kind = ruleKind(rule)
  const list = ruleValueList(rule)
  const buffered = ruleListTextBuffers.get(rule)
  if (buffered !== undefined && sameConditionList(parseConditionListText(buffered, kind), list)) return buffered
  if (ruleValueShownBlank(rule)) return ''
  if (kind === 'number' && !list.every((value) => typeof value === 'number' && Number.isFinite(value))) return ''
  return formatConditionListText(list)
}
function setRuleListText(rule: ConditionRuleEdit, text: string): void {
  ruleListTextBuffers.set(rule, text)
  const list = parseConditionListText(text, ruleKind(rule))
  rule.value = list.length > 0 ? list : undefined
}

const conditionEditFor = api.conditionEditFor
const parallelEditFor = api.parallelEditFor
const ccEditFor = api.ccEditFor
const approvalNodeEditFor = api.approvalNodeEditFor
const conditionOperatorLabel = api.conditionOperatorLabel
const liveBranchSummary = api.liveBranchSummary
const conditionRuleValueText = api.conditionRuleValueText
const setConditionRuleValue = api.setConditionRuleValue
const addConditionRule = api.addConditionRule
const removeConditionRule = api.removeConditionRule
const setConditionBranchPredicateMode = api.setConditionBranchPredicateMode
const insertConditionFormulaToken = api.insertConditionFormulaToken
const insertConditionFormulaFunction = api.insertConditionFormulaFunction
const insertConditionFormulaRoleMembership = api.insertConditionFormulaRoleMembership
const conditionFormulaDryRunResult = api.conditionFormulaDryRunResult
const conditionFormulaDryRunLoading = api.conditionFormulaDryRunLoading
const dryRunConditionFormula = api.dryRunConditionFormula
const conditionOutgoingEdgeKeys = api.conditionOutgoingEdgeKeys
// T5a (test report 2026-10-08): condition-branch delete — every member is OPTIONAL on the api, and
// an absent member renders no control at all (fail-closed), so component harnesses that do not wire
// branch delete are unaffected.
const canvasAuthoringActive = computed(() => Boolean(unwrap(api.canvasAuthoringActive ?? false)))
const conditionBranchRemovalBlockerApi = api.conditionBranchRemovalBlocker
const removeConditionBranchApi = api.removeConditionBranch
const branchDeleteAvailable = computed(() => Boolean(
  canvasAuthoringActive.value
    && removeConditionBranchApi
    && conditionBranchRemovalBlockerApi,
))
function branchRemovalBlocker(nodeKey: string, edgeKey: string): string | null {
  return conditionBranchRemovalBlockerApi?.(nodeKey, edgeKey) ?? null
}
function isLastConditionBranch(nodeKey: string): boolean {
  return (conditionEditFor(nodeKey)?.branches.length ?? 0) <= 1
}
/** D0 §13.6: a destructive action names its object — by priority, never by an edge key. */
function branchRemoveAriaLabel(nodeKey: string, branchIndex: number): string {
  const base = `删除优先级 ${branchIndex + 1} 分支`
  return isLastConditionBranch(nodeKey) ? `${base}，并移除此条件节点（保留默认分支流程）` : base
}
function branchRemoveTitle(nodeKey: string, edgeKey: string): string {
  const blocker = branchRemovalBlocker(nodeKey, edgeKey)
  if (blocker) return blocker
  return isLastConditionBranch(nodeKey)
    ? '这是最后一个条件分支：删除后移除此条件节点，保留默认分支流程，可撤销'
    : '删除此分支及其中的节点，可撤销'
}
function removeConditionBranchAt(nodeKey: string, edgeKey: string): void {
  if (readOnly.value || branchRemovalBlocker(nodeKey, edgeKey)) return
  removeConditionBranchApi?.(nodeKey, edgeKey)
}
/** T5a / verify X1: a cleared picker means "no default" — store '', never `undefined`/`null`. */
function setConditionDefaultEdgeKey(nodeKey: string, value: unknown): void {
  const edit = conditionEditFor(nodeKey)
  if (!edit || readOnly.value) return
  edit.defaultEdgeKey = typeof value === 'string' ? value : ''
}
const conditionEdgeLabel = api.conditionEdgeLabel
const graphEdgeTargetLabel = api.graphEdgeTargetLabel
const graphNodeLabel = api.graphNodeLabel
const parallelJoinModeLabel = api.parallelJoinModeLabel
const ccTargetTypeLabel = api.ccTargetTypeLabel
const setCcTargetIds = api.setCcTargetIds
const syncCcOptions = api.syncCcOptions
const approvalSourceKind = api.approvalSourceKind
const setApprovalSourceKind = api.setApprovalSourceKind
const syncApprovalNodeOptions = api.syncApprovalNodeOptions
const approvalSourceIds = api.approvalSourceIds
const setApprovalSourceIdsFromPicker = api.setApprovalSourceIdsFromPicker
// Lock-1 §K1: the user_group source's dedicated id carrier.
const approvalSourceGroupIds = api.approvalSourceGroupIds
const setApprovalSourceGroupIds = api.setApprovalSourceGroupIds
const approvalSourceFieldId = api.approvalSourceFieldId
const setApprovalSourceFieldId = api.setApprovalSourceFieldId
const approvalSourceLevel = api.approvalSourceLevel
const setApprovalSourceLevel = api.setApprovalSourceLevel
const approvalSourceIsPlaceholder = api.approvalSourceIsPlaceholder
// P1-B: multi-source card list — count drives the v-for, add/remove mutate the array. remove is
// fail-closed in the mutator itself (api.removeApprovalSourceCard refuses at length<=1); the
// `:disabled` binding below is UX only, never the sole guard.
const approvalSourceCount = api.approvalSourceCount
const addApprovalSourceCard = api.addApprovalSourceCard
const removeApprovalSourceCard = api.removeApprovalSourceCard
const approvalNodeMode = api.approvalNodeMode
const setApprovalNodeMode = api.setApprovalNodeMode
// P1-C (T2-4 N-of-M / 门槛会签 + T1-1 node timeout).
const approvalNodeThreshold = api.approvalNodeThreshold
const setApprovalNodeThreshold = api.setApprovalNodeThreshold
const approvalNodeInParallelRegion = api.approvalNodeInParallelRegion
// ── Lock-4 §1 F4-A — node-level 审批类型. The mutator is OPTIONAL on the api: absent ⇒ no control
// renders (fail-closed), so harnesses that do not wire F4-A are unaffected. Reads go straight to the
// edit model (`approvalType` / the omit flag), never to a second copy of the state.
const setApprovalNodeApprovalTypeApi = api.setApprovalNodeApprovalType
const approvalTypeControlAvailable = computed(() => Boolean(setApprovalNodeApprovalTypeApi))
function approvalNodeIsAutoApprove(nodeKey: string): boolean {
  return approvalNodeEditFor(nodeKey)?.approvalType === 'auto_approve'
}
function approvalNodeOmitsSources(nodeKey: string): boolean {
  const edit = approvalNodeEditFor(nodeKey)
  return edit ? approvalNodeEditOmitsAssigneeSources(edit) : false
}
function chooseApprovalNodeApprovalType(nodeKey: string, type: ApprovalType): void {
  if (readOnly.value) return
  setApprovalNodeApprovalTypeApi?.(nodeKey, type)
}
// Lock-4 §1 F4-A HIDDEN-BLOCK GUARD — the live validation errors of this node's hidden blocks
// (computed by the view against the real save validator; see `approvalNodeEditHiddenBlockLiveErrors`).
// Absent api method ⇒ {} (nothing revealed; documented on the api).
const approvalNodeHiddenBlockErrorsApi = api.approvalNodeHiddenBlockErrors
const hiddenBlockLiveErrors = computed<HiddenBlockLiveErrors>(() =>
  props.node.type === 'approval' && approvalNodeHiddenBlockErrorsApi
    ? approvalNodeHiddenBlockErrorsApi(props.node.key)
    : {},
)
const hiddenBlockLiveErrorList = computed(() =>
  AUTO_APPROVE_HIDDEN_BLOCK_IDS.flatMap((blockId) => hiddenBlockLiveErrors.value[blockId] ?? []),
)
function hiddenBlockHasLiveErrors(blockId: AutoApproveHiddenBlockId): boolean {
  return (hiddenBlockLiveErrors.value[blockId]?.length ?? 0) > 0
}
// W1-1a (merge-train r3 F9) — STICKY REVEAL: whether a hidden block is rendered. The view owns the
// sticky state, keyed by node key (this instance is reused across selections in the Canvas-first
// inspector, so it must keep none). Absent api method ⇒ rendered exactly while it has a live error.
const approvalNodeHiddenBlockRevealedApi = api.approvalNodeHiddenBlockRevealed
function hiddenBlockRevealed(blockId: AutoApproveHiddenBlockId): boolean {
  if (hiddenBlockHasLiveErrors(blockId)) return true
  return props.node.type === 'approval' && Boolean(approvalNodeHiddenBlockRevealedApi?.(props.node.key, blockId))
}
function clearApprovalNodeTimeout(nodeKey: string): void {
  if (readOnly.value) return
  setApprovalNodeTimeoutEnabled(nodeKey, false)
}
const approvalNodeTimeout = api.approvalNodeTimeout
const setApprovalNodeTimeoutEnabled = api.setApprovalNodeTimeoutEnabled
const setApprovalNodeTimeoutAfterMinutes = api.setApprovalNodeTimeoutAfterMinutes
const setApprovalNodeTimeoutEffect = api.setApprovalNodeTimeoutEffect
const setApprovalNodeTimeoutTransferToUserId = api.setApprovalNodeTimeoutTransferToUserId
const setApprovalNodeTimeoutJumpToNodeKey = api.setApprovalNodeTimeoutJumpToNodeKey
const setApprovalNodeTimeoutUnit = api.setApprovalNodeTimeoutUnit
const timeoutJumpTargetOptions = api.timeoutJumpTargetOptions
const NODE_TIMEOUT_EFFECT_OPTION_LABELS: Record<SupportedNodeTimeoutEffect, string> = {
  remind: '催办提醒',
  transfer: '转交他人',
  jump: '跳转节点',
}
function nodeTimeoutEffectOptionLabel(effect: SupportedNodeTimeoutEffect): string {
  return NODE_TIMEOUT_EFFECT_OPTION_LABELS[effect]
}
const approvalNodeEmptyPolicy = api.approvalNodeEmptyPolicy
const setApprovalNodeEmptyPolicy = api.setApprovalNodeEmptyPolicy
// W1-1a (Lock-4 §2 F4-C / §3 F4-B) — writers live on the api (the view owns every mutation); the
// displayed state is DERIVED here from the live edit through the shared pure helpers.
const setApprovalNodeSamePersonPolicy = api.setApprovalNodeSamePersonPolicy
const setApprovalNodeEmptyAssigneeFallbackIds = api.setApprovalNodeEmptyAssigneeFallbackIds
function approvalNodeSamePersonValue(nodeKey: string): string {
  return samePersonSelectValue(approvalNodeEditFor(nodeKey)?.autoApprovalPolicy)
}
function approvalNodeSamePersonOptions(nodeKey: string): Array<{ value: string; label: string }> {
  return samePersonChoiceOptions(approvalNodeEditFor(nodeKey)?.autoApprovalPolicy)
}
/**
 * Precedence hint — never implies the template tier applies at a node that already overrides it. A
 * computed over `props.node`, not a template interpolation that passes the node's key to a helper:
 * the raw-id census (approval-member-identity-coverage-enumeration.spec.ts, `mustache-id`) flags any
 * key token inside an interpolation, even one that only feeds a lookup.
 */
const approvalNodeSamePersonOverrideHint = computed(() =>
  samePersonOverrideHint(approvalNodeEditFor(props.node.key)?.autoApprovalPolicy),
)
/**
 * False for an X-3 unknown persisted value — the control renders read-only (never re-projected).
 * Component-level contract, independent of the host's `readOnly`: inside TemplateAuthoringView an
 * off-enum value already makes the whole template read-only, so this clause is a belt for any other
 * host of this reusable editor; it is pinned by a direct mount with `readOnly: false`
 * (approval-template-authoring-canvas-inspector.spec.ts, gate r1 P3-1).
 */
function approvalNodeSamePersonEditable(nodeKey: string): boolean {
  return samePersonControlState(approvalNodeEditFor(nodeKey)?.autoApprovalPolicy).kind === 'editable'
}
function isSamePersonTransferValue(value: string): boolean {
  return value === 'transfer_direct_manager' || value === 'transfer_dept_head'
}
function approvalNodeEmptyFallbackIds(nodeKey: string, side: 'user' | 'role'): string[] {
  const fallback = approvalNodeEditFor(nodeKey)?.emptyAssigneeFallback
  return [...((side === 'user' ? fallback?.userIds : fallback?.roleIds) ?? [])]
}
// Lock-3 §1.1 — handler-only controls (办理模式 / 办理意见).
const handlerNodeMode = api.handlerNodeMode
const setHandlerNodeMode = api.setHandlerNodeMode
const handlerNodeOpinionRequired = api.handlerNodeOpinionRequired
const setHandlerNodeOpinionRequired = api.setHandlerNodeOpinionRequired
const approvalNodeFieldAccess = api.approvalNodeFieldAccess
const setApprovalNodeFieldAccess = api.setApprovalNodeFieldAccess
// `Record<NodeFieldAccess, string>` is compiler-guarded exhaustive (a member added to the type
// without a label here fails the build), matching backend `NODE_FIELD_ACCESS_RANK`'s discipline.
const FIELD_ACCESS_LABELS: Record<NodeFieldAccess, string> = {
  editable: '可编辑',
  readonly: '只读',
  hidden: '隐藏',
  required: '必填',
}
// Lock-7B OD-L7B-7 (G-15): `required` renders on HANDLER nodes ONLY — ABSENT (not disabled-greyed,
// M7) on approval nodes, since `required` is unsatisfiable there (OD-L7B-3). Derives the option list
// from the ONE canonical `NODE_FIELD_ACCESS_VALUES` array (apps/web/src/types/approval.ts) instead of
// hand-writing the member list a second time here.
function fieldAccessOptionsFor(nodeType: ApprovalNode['type']): readonly NodeFieldAccess[] {
  return nodeType === 'handler' ? NODE_FIELD_ACCESS_VALUES : NODE_FIELD_ACCESS_VALUES.filter((access) => access !== 'required')
}
const nodeConfigSummary = api.nodeConfigSummary
const onUserSearch = api.onUserSearch
const formatUserLabel = api.formatUserLabel
const formatRoleLabel = api.formatRoleLabel
const formatMemberGroupLabel = api.formatMemberGroupLabel
// L0-6/D5 — wired: `TemplateAuthoringView.vue` provides its graph-wide `routingDriverFieldIds`
// computed here (see nodeConfigEditorContext.ts's doc comment for why it must union the linear
// `draft.steps` model with the graph `draft.approvalNodeEdits` model). Falls back to an empty set
// only for component-level tests that inject an api object without this optional field.
const routingDriverFieldIds = computed(() => unwrap(api.routingDriverFieldIds ?? new Set<string>()))

// D1: the incidental shipped el-select strings ("指定用户"/"发起人"/"部门主管"/"表单用户字段" — an
// independent hand-written array) are SUPERSEDED by the L0-2 capability registry
// (assigneeSourceRosterForNode above), which carries the ratified parent §10.3 wording. No
// hand-written roster is kept here anymore — the registry is the only source.

/** L0-2 / A-4: the currently configured source kind may be a persisted value the registry does
 *  not know about (legacy/unratified). Read-only in that case — never mutated, never flattened.
 *  P1-B: per-CARD now — a node with N sources can have an unknown kind on any one of them, and only
 *  THAT card must warn/read-only, not the whole node. */
function isKnownAssigneeSourceKind(nodeKey: string, sourceIndex: number): boolean {
  return isRegisteredAssigneeSourceKind(registry.value, props.node.type, approvalSourceKind(nodeKey, sourceIndex))
}
/** Registry-driven default kind for a brand-new card. Prefers `requester` — the SAME default
 *  `appendApprovalNode` seeds a brand-new node with (`graphTopologyEdit.ts`) — because it is valid
 *  with ZERO further configuration (`isAssigneeSourceValid` returns true for `{ kind: 'requester' }`
 *  unconditionally). The roster's raw first entry (`static_user`) is NOT a safe default: its shape
 *  is `{ kind: 'static_user', userIds: [] }`, which `isAssigneeSourceValid` REJECTS (empty
 *  `userIds`) — defaulting to it would make "＋添加审批人" immediately disable Save on every click
 *  until the author manually picks users, on a template that validated fine before the click. Falls
 *  back to the roster's first entry only if `requester` is somehow absent from this node type's
 *  roster (never true at the shipped baseline: both `approval` and `handler` include it — defensive
 *  only, never hand-picked outside the registry per master M4). */
function defaultNewSourceKind(): ApprovalAssigneeSourceKind {
  const roster = assigneeSourceRosterForNode.value
  if (roster.some((opt) => opt.kind === 'requester')) return 'requester'
  return roster[0]?.kind ?? 'requester'
}

// ── Lock-1 §K2 requester_choice sub-form ────────────────────────────────────────────────────
// Reads/writes the CARD AT sourceIndex of the SHARED approvalNodeEditFor edit model directly (the
// same live model the roster's kind switch mutates), so no new context-api surface is needed
// and both presentations (canvas inspector tabs / flat structured list) stay one source. P1-B:
// parameterized by sourceIndex — a node may carry more than one requester_choice card.
function requesterChoiceSourceFor(nodeKey: string, sourceIndex: number): RequesterChoiceAssigneeSource | null {
  const source = approvalNodeEditFor(nodeKey)?.assigneeSources[sourceIndex]
  return source?.kind === 'requester_choice' ? source : null
}
function replaceRequesterChoiceSource(nodeKey: string, sourceIndex: number, next: RequesterChoiceAssigneeSource): void {
  const edit = approvalNodeEditFor(nodeKey)
  if (!edit) return
  if (sourceIndex < 0 || sourceIndex >= edit.assigneeSources.length) return
  const nextSources = edit.assigneeSources.slice()
  nextSources[sourceIndex] = next
  edit.assigneeSources = nextSources
}
function requesterChoiceMode(nodeKey: string, sourceIndex: number): 'single' | 'multi' {
  return requesterChoiceSourceFor(nodeKey, sourceIndex)?.mode ?? 'single'
}
function setRequesterChoiceMode(nodeKey: string, sourceIndex: number, mode: 'single' | 'multi'): void {
  const source = requesterChoiceSourceFor(nodeKey, sourceIndex)
  if (!source || source.mode === mode) return
  replaceRequesterChoiceSource(nodeKey, sourceIndex, { ...source, mode })
}
function requesterChoiceScopeType(nodeKey: string, sourceIndex: number): 'company' | 'members' | 'role' {
  return requesterChoiceSourceFor(nodeKey, sourceIndex)?.scope.type ?? 'company'
}
function setRequesterChoiceScopeType(nodeKey: string, sourceIndex: number, type: 'company' | 'members' | 'role'): void {
  const source = requesterChoiceSourceFor(nodeKey, sourceIndex)
  if (!source || source.scope.type === type) return
  // A scope switch starts with an EMPTY id list deliberately: userIds and roleIds are different
  // id domains, so carrying one list into the other scope would author wrong config.
  const scope: RequesterChoiceAssigneeSource['scope'] =
    type === 'members' ? { type: 'members', userIds: [] }
      : type === 'role' ? { type: 'role', roleIds: [] }
        : { type: 'company' }
  replaceRequesterChoiceSource(nodeKey, sourceIndex, { ...source, scope })
}
function requesterChoiceScopeIds(nodeKey: string, sourceIndex: number): string[] {
  const source = requesterChoiceSourceFor(nodeKey, sourceIndex)
  if (source?.scope.type === 'members') return source.scope.userIds
  if (source?.scope.type === 'role') return source.scope.roleIds
  return []
}
function setRequesterChoiceScopeIds(nodeKey: string, sourceIndex: number, ids: string[] | string): void {
  const source = requesterChoiceSourceFor(nodeKey, sourceIndex)
  if (!source) return
  const list = Array.isArray(ids) ? ids : ids ? [ids] : []
  if (source.scope.type === 'members') {
    replaceRequesterChoiceSource(nodeKey, sourceIndex, { ...source, scope: { type: 'members', userIds: list } })
  } else if (source.scope.type === 'role') {
    replaceRequesterChoiceSource(nodeKey, sourceIndex, { ...source, scope: { type: 'role', roleIds: list } })
  }
}

// ── Lock-1 §K3 prior_node_approver sub-form ─────────────────────────────────────────────────
// Same pattern as the §K2 sub-form above: reads/writes the card AT sourceIndex of the SHARED
// approvalNodeEditFor edit model directly. Candidates come from the api's OPTIONAL
// `priorApproverNodeOptions` (always present on the shipped app's api object; component tests
// that don't exercise K3 omit it — the picker then offers nothing, mutating nothing).
function priorNodeApproverSourceFor(nodeKey: string, sourceIndex: number): Extract<ApprovalAssigneeSource, { kind: 'prior_node_approver' }> | null {
  const source = approvalNodeEditFor(nodeKey)?.assigneeSources[sourceIndex]
  return source?.kind === 'prior_node_approver' ? source : null
}
function priorNodeApproverKey(nodeKey: string, sourceIndex: number): string {
  return priorNodeApproverSourceFor(nodeKey, sourceIndex)?.nodeKey ?? ''
}
function setPriorNodeApproverKey(nodeKey: string, sourceIndex: number, referencedNodeKey: string): void {
  const source = priorNodeApproverSourceFor(nodeKey, sourceIndex)
  if (!source || source.nodeKey === referencedNodeKey) return
  const edit = approvalNodeEditFor(nodeKey)
  if (!edit) return
  if (sourceIndex < 0 || sourceIndex >= edit.assigneeSources.length) return
  const nextSources = edit.assigneeSources.slice()
  nextSources[sourceIndex] = { ...source, nodeKey: referencedNodeKey }
  edit.assigneeSources = nextSources
}
const priorApproverNodeOptionsApi = api.priorApproverNodeOptions
function priorApproverNodeOptionsFor(nodeKey: string): Array<{ key: string; label: string }> {
  return priorApproverNodeOptionsApi?.(nodeKey) ?? []
}

/** D2: configured summary echo. Reads the LIVE edit model (not `node.config`, which is the stale
 *  pre-edit snapshot in list mode — `TemplateAuthoringView.vue`'s `graphPreviewNodes` is sourced
 *  from `draft.preservedGraph`, not the live effective graph) so it stays correct in both
 *  presentations.
 *
 *  Labels come from `APPROVAL_ASSIGNEE_SOURCE_LABELS` (the SAME D1-ratified §10.3 wording the
 *  roster uses) — NOT from `assigneeSourceSummary` (`../assigneeSource.ts`), which is shipped copy
 *  for a different, requester-facing audience (`nodeAssigneeSourceSummary`'s docstring) and still
 *  carries the incidental pre-D1 strings ("发起人", "部门主管") that this echo would otherwise
 *  contradict one line below the D1-labelled roster it belongs to. `static_user`/`static_role`/
 *  `form_field_user` also avoid raw ids/field-ids — the same no-raw-id rule the existing read-only
 *  `nodeConfigSummary` already applies to those three kinds (count/label only).
 *  P1-B: per-card now — each source card echoes its OWN configured summary. */
function configuredSourceSummaryLine(nodeKey: string, sourceIndex: number): string {
  if (!isKnownAssigneeSourceKind(nodeKey, sourceIndex)) return ''
  const source = approvalNodeEditFor(nodeKey)?.assigneeSources[sourceIndex]
  if (!source) return ''
  const label = APPROVAL_ASSIGNEE_SOURCE_LABELS[source.kind]
  if (source.kind === 'static_user') {
    const count = source.userIds?.length ?? 0
    return `已配置：${label}${count ? `（${count} 人）` : '（未选择）'}`
  }
  if (source.kind === 'static_role') {
    const count = source.roleIds?.length ?? 0
    return `已配置：${label}${count ? `（${count} 个）` : '（未选择）'}`
  }
  if (source.kind === 'form_field_user') {
    const field = userFields.value.find((entry) => entry.id === source.fieldId)
    return `已配置：${label}：${field ? (field.label || '未命名字段') : '（未选择）'}`
  }
  if (source.kind === 'continuous_managers') {
    return `已配置：${label}（${source.levels} 级）`
  }
  if (source.kind === 'manager_at_level') {
    return `已配置：${label}（第 ${source.level} 级）`
  }
  if (source.kind === 'requester_choice') {
    // §K2 echo — mode + scope, count-only (same no-raw-id rule as static_user/static_role).
    const mode = source.mode === 'multi' ? '多选' : '单选'
    const scope = source.scope.type === 'members'
      ? `指定成员${source.scope.userIds.length ? `（${source.scope.userIds.length} 人）` : '（未选择）'}`
      : source.scope.type === 'role'
        ? `指定角色${source.scope.roleIds.length ? `（${source.scope.roleIds.length} 个）` : '（未选择）'}`
        : '全公司'
    return `已配置：${label}（${mode} · ${scope}）`
  }
  if (source.kind === 'prior_node_approver') {
    // §K3 echo — the referenced node's display label (a template-authored name/key, no person id).
    return `已配置：${label}${source.nodeKey ? `（${graphNodeLabel(source.nodeKey)}）` : '（未选择）'}`
  }
  return `已配置：${label}`
}

const { node } = toRefs(props)
</script>


<style scoped>
/* Child-owned styles (Canvas V2 Slice A): parent TemplateAuthoringView uses scoped CSS, so these
   selectors must live here for both the structure-list rows and the canvas inspector. Shared class
   names used elsewhere in the parent are defined here independently so THIS SFC's markup receives
   them; the parent's scoped rules continue to style only markup rendered by the parent. */
.approval-node-config-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}

.template-authoring__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 16px;
  min-width: 0;
}

.template-authoring__hint {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

.template-authoring__node-summary {
  margin: 0;
  padding-left: 20px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--el-text-color-regular);
}

/* G-2 condition editor */
.template-authoring__condition {
  margin-top: 8px;
  min-width: 0;
}

.template-authoring__condition-branch {
  border: 1px dashed var(--el-border-color);
  border-radius: 6px;
  padding: 10px 12px;
  margin-bottom: 10px;
  min-width: 0;
  box-sizing: border-box;
}

.template-authoring__condition-branch-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 13px;
  color: var(--el-text-color-regular);
  min-width: 0;
}

.template-authoring__hint--issue {
  color: var(--el-color-danger);
}

.template-authoring__condition-rule-issue {
  flex-basis: 100%;
  margin: 0;
}

.template-authoring__condition-rule-stored {
  overflow-wrap: anywhere;
}

.template-authoring__condition-rule {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  min-width: 0;
}

.template-authoring__condition-formula {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.template-authoring__condition-formula-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.template-authoring__condition-formula-role-hint {
  margin-left: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.template-authoring__condition-formula-dryrun {
  display: grid;
  gap: 6px;
  min-width: 0;
}

.template-authoring__condition-formula-dryrun-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.template-authoring__condition-formula-dryrun-result {
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
}

.template-authoring__condition-default {
  margin: 4px 0 0;
}

/* P1-D — priority chip (condition branches) / de-emphasized default-branch label. Text-only
   information carrier (branch order + "default" are both spelled out in words); the token colors
   below are a supplementary accent, never the sole carrier (V-6/V-8). */
/* T5a: the branch delete sits at the end of the wrapping head row (flat text button, token colors
   only — no new literal colors in this file). */
.template-authoring__condition-branch-remove {
  margin-left: auto;
}
.template-authoring__condition-branch-priority {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.template-authoring__condition-branch-priority--default {
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
}

/* De-emphasized relative to the ordered branch cards above via a muted fill — the dashed border is
   already inherited from `.template-authoring__condition-branch` above (both classes are always
   applied together on this card), so it is not repeated here. Same card shape; no delete/duplicate
   affordance is mounted on this card. */
.template-authoring__condition-default-card {
  background: var(--el-fill-color-lighter);
}

.template-authoring__condition-default-copy {
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
}

/* G-3 / G-4 shells (compact; no nested cards) */
.template-authoring__parallel,
.template-authoring__cc,
.template-authoring__approval-node {
  min-width: 0;
}

.template-authoring__approval-node-policy {
  margin-top: 8px;
}

/* W1-1a: the designated-fallback pickers and the four-value same-person select span the whole policy
   grid (their labels and honesty hints are long; a half-width column squeezed the control to 0px). */
.template-authoring__approval-node-policy-wide {
  grid-column: 1 / -1;
}

/* Lock-0 L0-1: transparent section wrappers — no border/shadow of their own (parent §3.2). */
.template-authoring__approval-node-section {
  min-width: 0;
}

/* Lock-0 L0-2: radio-grid roster replacing the single el-select. Flat, no card-in-card. */
.approval-node-source-roster {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  min-width: 0;
}

.approval-node-source-roster-option {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 13px;
  color: var(--el-text-color-regular);
  cursor: pointer;
}

.template-authoring__placeholder-hint {
  margin: 8px 0;
}

/* P1-B: cards stay flat (no nested box) — a thin top divider separates card N+1 from card N, same
   "flat, no card-in-card" posture as the roster above. First card gets no divider. */
.approval-node-source-card + .approval-node-source-card {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px dashed var(--el-border-color);
}

.approval-node-source-card-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 4px;
}

.approval-node-source-add {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}

.template-authoring__field-perms {
  margin-top: 10px;
  min-width: 0;
}

.template-authoring__field-perms-head {
  margin-bottom: 6px;
  font-size: 13px;
}

.template-authoring__field-perm-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
  min-width: 0;
}

.template-authoring__field-perm-label {
  flex: 1 1 140px;
  min-width: 0;
  font-size: 12px;
  color: var(--el-text-color-regular);
  word-break: break-word;
}

@media (max-width: 960px) {
  .template-authoring__grid {
    grid-template-columns: 1fr;
  }
}
</style>
