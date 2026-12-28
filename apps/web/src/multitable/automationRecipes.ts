import type { AutomationAction, AutomationActionType, AutomationTriggerType } from './types'
import { automationLabel, type AutomationLabelKey } from './utils/meta-automation-labels'
import { INTEGRATION_RUN_FINISHED_TRIGGER_TYPE } from './integrationRunFinishedAuthoring'
import {
  RUN_INTEGRATION_JOB_ACTION_TYPE,
  RUN_INTEGRATION_JOB_AUTHORABLE_APPLY_MODE,
  RUN_INTEGRATION_JOB_AUTHORABLE_KIND,
  RUN_INTEGRATION_JOB_TRIGGER_TYPE,
} from './runIntegrationJobAuthoring'

/**
 * G-B2-26 — empty-state recipe cards. The manager's empty state used to be a bare "no automations
 * yet" line at the exact moment a user most needs guidance. A recipe is a named starting point that
 * pre-fills the quick-form draft with a common trigger→action pair, so the first rule is one click
 * plus a little editing instead of a blank form.
 *
 * Each recipe uses ONLY trigger/action values the quick form actually offers (record.created /
 * record.updated / field.changed × send_notification / update_record), so applying one always yields a draft
 * the existing form can render and save. Kept as a pure data table + a pure applier so the mapping
 * is unit-testable without mounting the 2200-line manager. No external product names.
 */
export type RecipeTriggerType = 'record.created' | 'record.updated' | 'field.changed'
// F9: canonical action types only. The cards used to seed the v0 aliases (notify / update_field),
// which the executor has no dispatch case for — every rule created from a card failed at run time.
export type RecipeActionType = 'send_notification' | 'update_record'

export interface AutomationRecipe {
  /** Stable key → `data-automation-recipe="<key>"` and the label lookups. */
  key: string
  triggerType: RecipeTriggerType
  actionType: RecipeActionType
  titleKey: AutomationLabelKey
  descriptionKey: AutomationLabelKey
}

export const AUTOMATION_RECIPES: readonly AutomationRecipe[] = [
  {
    key: 'created-notify',
    triggerType: 'record.created',
    actionType: 'send_notification',
    titleKey: 'recipe.createdNotifyTitle',
    descriptionKey: 'recipe.createdNotifyDesc',
  },
  {
    key: 'updated-notify',
    triggerType: 'record.updated',
    actionType: 'send_notification',
    titleKey: 'recipe.updatedNotifyTitle',
    descriptionKey: 'recipe.updatedNotifyDesc',
  },
  {
    key: 'field-changed-update',
    triggerType: 'field.changed',
    actionType: 'update_record',
    titleKey: 'recipe.fieldChangedUpdateTitle',
    descriptionKey: 'recipe.fieldChangedUpdateDesc',
  },
]

export function findAutomationRecipe(key: string): AutomationRecipe | undefined {
  return AUTOMATION_RECIPES.find((recipe) => recipe.key === key)
}

/**
 * Overlay a recipe's trigger/action onto a base (empty) draft. Generic over the draft shape (the
 * manager owns DraftState) so this module stays free of that heavy type; the only fields a recipe
 * sets are triggerType + actionType. Everything else is left to the base draft's defaults, so the
 * result is still a complete, form-renderable draft the author then fills in.
 */
export function applyRecipeToDraft<T extends { triggerType: string; actionType: string }>(
  base: T,
  recipe: AutomationRecipe,
): T {
  return { ...base, triggerType: recipe.triggerType, actionType: recipe.actionType }
}

// ── Integration assistant 1d (register R-99 ③; plan integration-assistant-n8n-plan-20261119.md §7): rule
// templates for the ADVANCED editor. The quick-form recipes above stay quick-form-only (their spec pins that).
// These need trigger/action types only the advanced editor authors, so they seed THAT editor's draft instead.
//
// A template is a starting draft and nothing more: it never saves, never enables, never flips a switch. It is
// OPEN only while EVERY session feature it names is on (the same features the editor gates those actions on).
// While any of them is off the template is LISTED LOCKED with the reason — the missing feature ids — never
// silently hidden and never clickable. A template with an empty list is always open. The seed uses the editor's
// own saved-rule shape, so the editor loads it through the same draftFromRule() it loads a stored rule with.

/** Session features the editor already gates the templated triggers / actions on. */
export type AutomationTemplateFeature =
  | 'integrationAutomationRunAction'
  | 'integrationAutomationRunEvent'
  | 'integrationAutomationCallConnection'
  | 'automationStepOutputs'
  | 'integrationAutomationRowWriteBack'
  | 'integrationAutomationCallConnectionSchedule'
  | 'integrationAutomationStepConditions'

export type AutomationRuleTemplateKey =
  | 'stock-prep-daily-pull'
  | 'stock-prep-pull-failed-alert'
  | 'external-lookup-fill'
  | 'scheduled-read-notify'
  | 'date-reminder'

export interface AutomationRuleTemplate {
  /** Stable key → `data-automation-template="<key>"`. */
  key: AutomationRuleTemplateKey
  /** Open only when every one is on. Empty: always open. */
  requiredFeatures: readonly AutomationTemplateFeature[]
  titleKey: AutomationLabelKey
  descriptionKey: AutomationLabelKey
  /** Static sentence for a one-feature template. Several features name whichever are off. */
  lockedReasonKey?: AutomationLabelKey
}

/** What a template hands the editor: the saved-rule fields its draft is built from (no id = a NEW rule). */
export interface AutomationRuleTemplateSeed {
  name: string
  triggerType: AutomationTriggerType
  triggerConfig: Record<string, unknown>
  actionType: AutomationActionType
  actionConfig: Record<string, unknown>
  actions: AutomationAction[]
}

export interface AutomationRuleTemplateOffer {
  template: AutomationRuleTemplate
  open: boolean
  /** `requiredFeatures` that are off, in template order. Empty when `open`. */
  missingFeatures: AutomationTemplateFeature[]
}

export const AUTOMATION_RULE_TEMPLATES: readonly AutomationRuleTemplate[] = [
  {
    key: 'stock-prep-daily-pull',
    requiredFeatures: ['integrationAutomationRunAction'],
    titleKey: 'recipe.stockPrepDailyPullTitle',
    descriptionKey: 'recipe.stockPrepDailyPullDesc',
    lockedReasonKey: 'recipe.stockPrepDailyPullLocked',
  },
  {
    key: 'stock-prep-pull-failed-alert',
    requiredFeatures: ['integrationAutomationRunEvent'],
    titleKey: 'recipe.stockPrepPullFailedAlertTitle',
    descriptionKey: 'recipe.stockPrepPullFailedAlertDesc',
    lockedReasonKey: 'recipe.stockPrepPullFailedAlertLocked',
  },
  {
    key: 'external-lookup-fill',
    requiredFeatures: ['integrationAutomationCallConnection', 'automationStepOutputs', 'integrationAutomationRowWriteBack'],
    titleKey: 'recipe.externalLookupFillTitle',
    descriptionKey: 'recipe.externalLookupFillDesc',
  },
  {
    key: 'scheduled-read-notify',
    requiredFeatures: [
      'integrationAutomationCallConnection',
      'automationStepOutputs',
      'integrationAutomationCallConnectionSchedule',
      'integrationAutomationStepConditions',
    ],
    titleKey: 'recipe.scheduledReadNotifyTitle',
    descriptionKey: 'recipe.scheduledReadNotifyDesc',
  },
  {
    key: 'date-reminder',
    requiredFeatures: [],
    titleKey: 'recipe.dateReminderTitle',
    descriptionKey: 'recipe.dateReminderDesc',
  },
]

/** Every template, in order, with whether it is open under the given session features. */
export function automationRuleTemplateOffers(
  hasFeature: (feature: AutomationTemplateFeature) => boolean,
): AutomationRuleTemplateOffer[] {
  return AUTOMATION_RULE_TEMPLATES.map((template) => {
    const missingFeatures = template.requiredFeatures.filter((feature) => hasFeature(feature) !== true)
    return { template, open: missingFeatures.length === 0, missingFeatures }
  })
}

/**
 * Locked-card sentence. A one-feature template keeps its own sentence (it already names that feature).
 * A template with several features names only the ones that are off.
 */
export function automationTemplateLockedReason(offer: AutomationRuleTemplateOffer, isZh: boolean): string {
  const { template, missingFeatures } = offer
  if (template.lockedReasonKey && template.requiredFeatures.length <= 1) {
    return automationLabel(template.lockedReasonKey, isZh)
  }
  return automationLabel('recipe.templateLockedMissing', isZh).replace('{features}', missingFeatures.join(', '))
}

/** Template A's schedule: 06:00 every day on the business clock. */
export const STOCK_PREP_DAILY_PULL_CRON = '0 6 * * *'
export const STOCK_PREP_DAILY_PULL_TIMEZONE = 'Asia/Shanghai'

function seedWithActions(
  name: string,
  triggerType: AutomationTriggerType,
  triggerConfig: Record<string, unknown>,
  actions: AutomationAction[],
): AutomationRuleTemplateSeed {
  // The first action is mirrored into the legacy pair — the shape the API returns. Fresh objects: the caller
  // builds `actions` on every call, and the editor mutates the draft in place.
  const first = actions[0]
  return { name, triggerType, triggerConfig, actionType: first.type, actionConfig: first.config, actions }
}

/** Connection, read, and inputs left empty. The editor's save gate refuses a blank config id. */
function emptyCallConnectionConfig(options: { stepKey?: string; rowInput?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    ...(options.stepKey !== undefined ? { stepKey: options.stepKey } : {}),
    ...(options.rowInput !== undefined ? { rowInput: options.rowInput } : {}),
    operation: { kind: 'read_source_config', configId: '', workspaceId: null },
    inputs: {},
  }
}

/**
 * The starting draft of a template. Fresh objects on every call (the editor mutates its draft in place).
 *   A: schedule.cron 06:00 Asia/Shanghai → run_integration_job { stock_prep_pull, projectNos: [], dry_run_only }.
 *      The project list is left EMPTY for the author; the editor's existing save gate refuses it until filled.
 *   B: integration.run_finished { job: stock_prep_pull, statuses: ['failed'] } → send_notification with NO
 *      recipient (the author picks them; the editor's save gate refuses an empty list as it does today).
 *   external-lookup-fill: the editor's hourly preset (a hand-built author who only picks schedule.cron saves
 *      the same cron) → one call_connection whose row input and write-back are present but empty. Connection,
 *      the sheet column used as the number, and the target columns stay empty. The row input is what makes a
 *      new rule save switched off (the editor sets enabled false when the saved action carries rowInput).
 *   scheduled-read-notify: 08:00 daily, a custom cron the preset select does not overwrite → a named
 *      call_connection (connection empty) → one branch on that step's row count → send_notification inside
 *      the branch, no recipient, fixed text. The notice is not a third action.
 *   date-reminder: schedule.date_field with the date column empty → send_notification with no recipient.
 */
export function buildAutomationTemplateSeed(template: AutomationRuleTemplate, isZh: boolean): AutomationRuleTemplateSeed {
  const name = automationLabel(template.titleKey, isZh)
  if (template.key === 'stock-prep-daily-pull') {
    return seedWithActions(
      name,
      RUN_INTEGRATION_JOB_TRIGGER_TYPE,
      { cron: STOCK_PREP_DAILY_PULL_CRON, timezone: STOCK_PREP_DAILY_PULL_TIMEZONE },
      [{
        type: RUN_INTEGRATION_JOB_ACTION_TYPE,
        config: {
          job: {
            kind: RUN_INTEGRATION_JOB_AUTHORABLE_KIND,
            projectNos: [],
            applyMode: RUN_INTEGRATION_JOB_AUTHORABLE_APPLY_MODE,
          },
        },
      }],
    )
  }
  if (template.key === 'external-lookup-fill') {
    // `0 * * * *` is the editor's default cron preset (MetaAutomationRuleEditor DEFAULT_CRON_PRESET).
    return seedWithActions(
      name,
      'schedule.cron',
      { cron: '0 * * * *', timezone: STOCK_PREP_DAILY_PULL_TIMEZONE },
      [{
        type: 'call_connection',
        config: emptyCallConnectionConfig({ rowInput: { columns: {}, writeBack: {} } }),
      }],
    )
  }
  if (template.key === 'scheduled-read-notify') {
    // `0 8 * * *` is not a preset, so the editor keeps it (custom) instead of writing the hourly preset over it.
    const stepKey = 'lookup'
    return seedWithActions(
      name,
      'schedule.cron',
      { cron: '0 8 * * *', timezone: STOCK_PREP_DAILY_PULL_TIMEZONE },
      [
        { type: 'call_connection', config: emptyCallConnectionConfig({ stepKey }) },
        {
          type: 'condition_branch',
          config: {
            branches: [{
              key: 'branch_1',
              conditions: {
                conjunction: 'AND',
                conditions: [{ fieldId: `steps.${stepKey}.output.count`, operator: 'greater_than', value: 0 }],
              },
              actions: [{
                type: 'send_notification',
                config: { userIds: [], message: automationLabel('recipe.scheduledReadNotifyMessage', isZh) },
              }],
            }],
          },
        },
      ],
    )
  }
  if (template.key === 'date-reminder') {
    return seedWithActions(
      name,
      'schedule.date_field',
      { dateFieldId: '', direction: 'before', offsetDays: 0, timezone: STOCK_PREP_DAILY_PULL_TIMEZONE },
      [{
        type: 'send_notification',
        config: { userIds: [], message: automationLabel('recipe.dateReminderMessage', isZh) },
      }],
    )
  }
  return seedWithActions(
    name,
    INTEGRATION_RUN_FINISHED_TRIGGER_TYPE,
    { job: { kind: RUN_INTEGRATION_JOB_AUTHORABLE_KIND }, statuses: ['failed'] },
    [{
      type: 'send_notification',
      config: { userIds: [], message: automationLabel('recipe.stockPrepPullFailedAlertMessage', isZh) },
    }],
  )
}
