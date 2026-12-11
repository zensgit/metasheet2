import { isCommentMentionPinyinEnabled } from '../services/comment-mention-bounds'
import {
  ELEARNING_ANALYTICS_ENABLED,
  ELEARNING_ASSESSMENT_ENABLED,
  ELEARNING_ASSIGNMENT_ENABLED,
  ELEARNING_CONTENT_ENABLED,
  ELEARNING_ENABLED,
  ELEARNING_ENROLLMENT_ENABLED,
  ELEARNING_ASSIGNEE_PINYIN_ENABLED,
  ELEARNING_INCENTIVE_ENABLED,
  ELEARNING_MEDIA_ENABLED,
  ELEARNING_WATCH_CHALLENGE_ENABLED,
  isElearningFlagEnabled,
} from '../elearning/feature-flags'
import {
  DINGTALK_TODO_MIRROR_ENABLED,
  isDingTalkTodoMirrorEnabled,
} from '../integrations/dingtalk/todo-mirror-flag'

/**
 * Feature Flags Configuration
 *
 * All feature flags follow the naming convention: FEATURE_{DOMAIN}_{CAPABILITY}
 * Default: false (disabled) for safety
 *
 * Usage:
 *   import { FEATURE_FLAGS, isFeatureEnabled } from './config/flags'
 *   if (isFeatureEnabled('FEATURE_VIEWSERVICE_UNIFICATION')) { ... }
 */

export function isSheetAccessCandidatePinyinEnabled(): boolean {
  return process.env.MULTITABLE_ACCESS_CANDIDATE_PINYIN_ENABLED === 'true'
}

export const FEATURE_FLAGS = {
  APPROVAL_USER_PINYIN_ENABLED: process.env.APPROVAL_USER_PINYIN_ENABLED === 'true',
  APPROVAL_DEPARTMENT_PINYIN_ENABLED: process.env.APPROVAL_DEPARTMENT_PINYIN_ENABLED === 'true',
  MULTITABLE_COMMENT_MENTION_PINYIN_ENABLED: isCommentMentionPinyinEnabled(),
  // ViewService Unification (PR #246 Track)
  FEATURE_VIEWSERVICE_UNIFICATION: process.env.FEATURE_VIEWSERVICE_UNIFICATION === 'true',
  FEATURE_TABLE_RBAC_ENABLED: process.env.FEATURE_TABLE_RBAC_ENABLED === 'true',
  FEATURE_VIEWSERVICE_ROUTES: process.env.FEATURE_VIEWSERVICE_ROUTES === 'true',
  FEATURE_VIEWSERVICE_METRICS: process.env.FEATURE_VIEWSERVICE_METRICS === 'true',

  // PR #155 Backend Features
  FEATURE_JWT_IMPROVEMENTS: process.env.FEATURE_JWT_IMPROVEMENTS === 'true',
  FEATURE_ADMIN_ROUTES_V2: process.env.FEATURE_ADMIN_ROUTES_V2 === 'true',
  FEATURE_METRICS_V2: process.env.FEATURE_METRICS_V2 === 'true',

  // PR #155 Frontend Features
  FEATURE_VIEW_MANAGER_V2: process.env.FEATURE_VIEW_MANAGER_V2 === 'true',
  FEATURE_FORM_GALLERY_VIEWS: process.env.FEATURE_FORM_GALLERY_VIEWS === 'true',

  MULTITABLE_ACCESS_CANDIDATE_PINYIN_ENABLED: isSheetAccessCandidatePinyinEnabled(),

  // Database Flags
  useKyselyDB: process.env.USE_KYSELY === 'true' || process.env.NODE_ENV === 'test',
  kanbanDB: process.env.KANBAN_DB === 'true' || process.env.NODE_ENV === 'test',
  workflowEnabled: process.env.WORKFLOW_ENABLED === 'true',

  APPROVAL_COMMENT_MENTION_PINYIN_ENABLED: process.env.APPROVAL_COMMENT_MENTION_PINYIN_ENABLED === 'true',

  // E-learning V0.1 named pilot (exact literal 'true' only; default OFF)
  [ELEARNING_ENABLED]: isElearningFlagEnabled(ELEARNING_ENABLED),
  [ELEARNING_CONTENT_ENABLED]: isElearningFlagEnabled(ELEARNING_CONTENT_ENABLED),
  [ELEARNING_ASSIGNMENT_ENABLED]: isElearningFlagEnabled(ELEARNING_ASSIGNMENT_ENABLED),
  [ELEARNING_ASSESSMENT_ENABLED]: isElearningFlagEnabled(ELEARNING_ASSESSMENT_ENABLED),
  [ELEARNING_INCENTIVE_ENABLED]: isElearningFlagEnabled(ELEARNING_INCENTIVE_ENABLED),
  [ELEARNING_ANALYTICS_ENABLED]: isElearningFlagEnabled(ELEARNING_ANALYTICS_ENABLED),
  [ELEARNING_MEDIA_ENABLED]: isElearningFlagEnabled(ELEARNING_MEDIA_ENABLED),
  [ELEARNING_WATCH_CHALLENGE_ENABLED]: isElearningFlagEnabled(ELEARNING_WATCH_CHALLENGE_ENABLED),
  [ELEARNING_ASSIGNEE_PINYIN_ENABLED]: isElearningFlagEnabled(ELEARNING_ASSIGNEE_PINYIN_ENABLED),
  [ELEARNING_ENROLLMENT_ENABLED]: isElearningFlagEnabled(ELEARNING_ENROLLMENT_ENABLED),

  // DingTalk approval-todo one-way mirror (plan B). Exact literal 'true' only; default OFF.
  // The RUNTIME gate is isDingTalkTodoMirrorEnabled(env) at each site — this entry only makes the
  // flag visible to getEnabledFeatures()/getFeatureFlags() and shares the ONE implementation.
  [DINGTALK_TODO_MIRROR_ENABLED]: isDingTalkTodoMirrorEnabled(),
} as const;

/**
 * Type-safe feature flag accessor
 * @param flag - The feature flag key
 * @returns boolean - true if enabled, false otherwise
 */
export function isFeatureEnabled(flag: keyof typeof FEATURE_FLAGS): boolean {
  return !!FEATURE_FLAGS[flag];
}

export function getFeatureFlags() {
  return FEATURE_FLAGS
}

/**
 * Get all enabled features (for debugging/monitoring)
 */
export function getEnabledFeatures(): string[] {
  return Object.entries(FEATURE_FLAGS)
    .filter(([_, enabled]) => enabled)
    .map(([flag]) => flag);
}
