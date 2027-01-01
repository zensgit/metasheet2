import { query } from '../db/pg'
import { lockUserAccessShared } from './user-access-lock'
import { transaction } from './user-access-transaction'
import { evaluateUserAuthenticationGate } from './user-activation'

type AccountLocale = 'en' | 'zh-CN' | null

// No preference is null. No eligible account is undefined, including a dev-only mock identity.
export async function readAccountLocale(userId: string): Promise<AccountLocale | undefined> {
  const { rows } = await query<{ locale: AccountLocale }>(
    `SELECT p.locale FROM users u LEFT JOIN user_locale_preferences p ON p.user_id = u.id
     WHERE u.id = $1 AND u.is_active AND u.role <> 'disabled' AND u.activation_status = 'activated'
       AND u.deleted_at IS NULL AND u.purged_at IS NULL`,
    [userId],
  )
  return rows[0]?.locale
}

export function saveAccountLocale(userId: string, locale: AccountLocale): Promise<AccountLocale | undefined> {
  return transaction(async client => {
    // Recheck under the same account lock that recycle and final purge take exclusively.
    const user = await lockUserAccessShared(client, userId)
    if (user?.is_active !== true || evaluateUserAuthenticationGate(user)) return undefined
    if (locale === null) {
      await client.query('DELETE FROM user_locale_preferences WHERE user_id = $1', [userId])
      return null
    }
    const { rows } = await client.query<{ locale: AccountLocale }>(
      `INSERT INTO user_locale_preferences (user_id, locale) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET locale = EXCLUDED.locale RETURNING locale`,
      [userId, locale],
    )
    return rows[0].locale
  })
}
