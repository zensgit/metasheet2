import { createHash } from 'node:crypto'
import type { ElearningAdminAccessDb, ElearningAdminAccessQueryable } from './elearning-admin-access'

const DINGTALK_OFF = {
  assignment: false, reminder: false, retake: false, completion: false, overdue: false, exception: false,
}
export type OnboardingDingTalk = typeof DINGTALK_OFF
const DINGTALK_KEYS = Object.keys(DINGTALK_OFF) as (keyof OnboardingDingTalk)[]

export interface ElearningAppConfiguration {
  enabled: boolean
  expectedVersion?: string
  notificationsEnabled: boolean
  onboardingDingTalk?: OnboardingDingTalk
}

export interface ElearningAppInstallation {
  configurationVersion?: string
  status: 'not-installed' | 'inactive' | 'active'
  notificationsEnabled: boolean
  onboardingDingTalk?: OnboardingDingTalk
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function isOnboardingDingTalk(value: unknown): value is OnboardingDingTalk {
  return isRecord(value) && Object.keys(value).length === DINGTALK_KEYS.length
    && DINGTALK_KEYS.every((key) => Object.hasOwn(value, key) && typeof value[key] === 'boolean')
}

export function isElearningAppConfiguration(value: unknown): value is ElearningAppConfiguration {
  if (!isRecord(value) || !Object.hasOwn(value, 'enabled') || typeof value.enabled !== 'boolean'
    || !Object.hasOwn(value, 'notificationsEnabled') || typeof value.notificationsEnabled !== 'boolean') return false
  const versioned = Object.hasOwn(value, 'expectedVersion')
  if (versioned && (typeof value.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedVersion))) return false
  const granular = Object.hasOwn(value, 'onboardingDingTalk')
  return Object.keys(value).length === 2 + Number(granular) + Number(versioned)
    && (!granular || isOnboardingDingTalk(value.onboardingDingTalk))
}

export class ElearningAppInstallationError extends Error {
  constructor(readonly code: 'forbidden' | 'not_installed' | 'configuration_changed' | 'unavailable') {
    super(code)
  }
}

// Both tenant and workspace must match; the registry's workspace key alone is not authority.
const INSTANCE = `SELECT status, config_json, id, extract(epoch FROM updated_at)::text AS revision
  FROM platform_app_instances
  WHERE tenant_id = $1 AND workspace_id = $1
    AND app_id = 'elearning' AND plugin_id = 'plugin-elearning'
    AND instance_key = 'primary'`

// Bind optimistic edits to this organization and instance, including legacy
// writes and re-installs. The token grants no authority.
function configurationVersion(orgId: string, row: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([
    orgId, row.id, row.revision, row.status, row.config_json,
  ])).digest('hex')
}

function installation(row: Record<string, unknown>): ElearningAppInstallation {
  const config = row.config_json
  if ((row.status !== 'active' && row.status !== 'inactive') || !isRecord(config)
    || typeof config.notificationsEnabled !== 'boolean') {
    throw new ElearningAppInstallationError('unavailable')
  }
  const state: ElearningAppInstallation = {
    status: row.status, notificationsEnabled: row.status === 'active' && config.notificationsEnabled,
  }
  if (Object.hasOwn(config, 'onboardingDingTalk')) {
    if (!isOnboardingDingTalk(config.onboardingDingTalk)) throw new ElearningAppInstallationError('unavailable')
    state.onboardingDingTalk = config.onboardingDingTalk
  }
  return state
}

export async function readElearningAppInstallation(
  db: ElearningAdminAccessQueryable,
  orgId: string,
): Promise<ElearningAppInstallation> {
  if (!orgId || orgId !== orgId.trim()) throw new ElearningAppInstallationError('forbidden')
  const result = await db.query(INSTANCE, [orgId])
  if (result.rows.length === 0) return { status: 'not-installed', notificationsEnabled: false }
  if (result.rows.length !== 1 || !result.rows[0]) throw new ElearningAppInstallationError('unavailable')
  return { ...installation(result.rows[0]), configurationVersion: configurationVersion(orgId, result.rows[0]) }
}

function nextConfig(row: Record<string, unknown>, command: ElearningAppConfiguration) {
  const previous = installation(row)
  // Only organizations already sending assignment notifications inherit that choice.
  const before = previous.onboardingDingTalk ?? { ...DINGTALK_OFF, assignment: previous.notificationsEnabled }
  const onboardingDingTalk = command.onboardingDingTalk ?? before
  const notificationsEnabled = command.enabled && command.notificationsEnabled
  const prior = isRecord(row.config_json) ? row.config_json.onboardingDingTalkSince : undefined
  const onboardingDingTalkSince: Partial<Record<keyof OnboardingDingTalk, string>> = {}
  if (typeof row.changed_at !== 'string') throw new ElearningAppInstallationError('unavailable')
  for (const key of DINGTALK_KEYS) {
    if (!notificationsEnabled || !onboardingDingTalk[key]) continue
    const continued = previous.notificationsEnabled && before[key]
    const cutoff = isRecord(prior) ? prior[key] : undefined
    // Continuous legacy assignments retain the deployment cutoff. A new opt-in,
    // including re-enabling the master, always gets a fresh database timestamp.
    if (continued && key === 'assignment' && !previous.onboardingDingTalk) {
      onboardingDingTalkSince[key] = '1970-01-01T00:00:00.000Z'
    } else {
      onboardingDingTalkSince[key] = continued && typeof cutoff === 'string' ? cutoff : row.changed_at
    }
  }
  return { notificationsEnabled, onboardingDingTalk, onboardingDingTalkSince }
}

export async function changeElearningAppInstallation(
  db: ElearningAdminAccessDb,
  input: { orgId: string; actorId: string; isGlobalAdmin: boolean },
  configuration?: ElearningAppConfiguration,
): Promise<ElearningAppInstallation> {
  if (input.isGlobalAdmin !== true || !input.orgId || !input.actorId
    || input.orgId !== input.orgId.trim() || input.actorId !== input.actorId.trim()) {
    throw new ElearningAppInstallationError('forbidden')
  }
  return db.transaction(async (tx) => {
    // SHARE also serializes a concurrent non-key membership deactivation.
    const membership = await tx.query(
      `SELECT user_id FROM user_orgs WHERE org_id = $1 AND user_id = $2
       AND is_active = true FOR SHARE`, [input.orgId, input.actorId],
    )
    if (membership.rows.length !== 1) throw new ElearningAppInstallationError('forbidden')
    if (configuration === undefined) {
      await tx.query(
        `INSERT INTO platform_app_instances
           (tenant_id, workspace_id, app_id, plugin_id, instance_key, project_id,
            display_name, status, config_json, metadata_json)
         VALUES ($1, $1, 'elearning', 'plugin-elearning', 'primary', $1,
           '学习中心', 'inactive', $3::jsonb,
           jsonb_build_object('installedBy', $2::text))
         ON CONFLICT (workspace_id, app_id, instance_key) DO NOTHING`,
        [input.orgId, input.actorId, JSON.stringify({ notificationsEnabled: false, onboardingDingTalk: DINGTALK_OFF })],
      )
    } else {
      if (!isElearningAppConfiguration(configuration)) throw new ElearningAppInstallationError('forbidden')
      // Serialize legacy writes with granular edits. Read the clock after acquiring the row lock.
      const locked = await tx.query(
        `SELECT locked.*, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS changed_at
         FROM (${INSTANCE} FOR UPDATE) locked`, [input.orgId],
      )
      if (locked.rows.length !== 1) throw new ElearningAppInstallationError('not_installed')
      if (configuration.expectedVersion !== undefined
          && configuration.expectedVersion !== configurationVersion(input.orgId, locked.rows[0])) {
        throw new ElearningAppInstallationError('configuration_changed')
      }
      const config = nextConfig(locked.rows[0], configuration)
      const changed = await tx.query(
        `UPDATE platform_app_instances SET status = $3,
           config_json = config_json || $4::jsonb,
           metadata_json = metadata_json || jsonb_build_object('configuredBy', $2::text),
           updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND workspace_id = $1
           AND app_id = 'elearning' AND plugin_id = 'plugin-elearning'
           AND instance_key = 'primary' RETURNING id`,
        [input.orgId, input.actorId, configuration.enabled ? 'active' : 'inactive', JSON.stringify(config)],
      )
      if (changed.rows.length !== 1) throw new ElearningAppInstallationError('not_installed')
    }
    const current = await readElearningAppInstallation(tx, input.orgId)
    if (current.status === 'not-installed') throw new ElearningAppInstallationError('unavailable')
    return current
  })
}
