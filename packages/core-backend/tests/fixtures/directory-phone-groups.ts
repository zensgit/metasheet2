import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'

/** Two local directories share a department name and an external id. Roles are platform-wide. */
export function directoryPhoneGroups(org: string) {
  const local = randomUUID()
  const foreign = randomUUID()
  const sales = randomUUID()
  const support = randomUUID()
  const foreignSales = randomUUID()
  const role = 'role-' + org

  async function assign(db: Pool, user: string, department: string, primary = true, manager = false) {
    await db.query(`INSERT INTO directory_account_departments
        (directory_account_id, directory_department_id, is_primary, is_manager)
      SELECT id, $3, $4, $5 FROM directory_accounts WHERE integration_id=$1 AND external_user_id=$2
      ON CONFLICT (directory_account_id, directory_department_id)
      DO UPDATE SET is_primary=EXCLUDED.is_primary, is_manager=EXCLUDED.is_manager`,
    [local, user, department, primary, manager])
  }

  async function seed(db: Pool, owner: string, peer: string, colleague: string, outsider: string, disabled: string) {
    await db.query(`INSERT INTO directory_integrations(id, org_id, name, provider, corp_id, status)
      VALUES ($1, $2, 'Local', 'local', 'local:'||$2, 'active'),
             ($3, $4, 'Local', 'local', 'local:'||$4, 'active')`, [local, org, foreign, org + '-foreign'])
    await db.query(`INSERT INTO directory_departments(id, integration_id, provider, external_department_id, name)
      VALUES ($1, $2, 'local', '1', 'Sales'), ($3, $2, 'local', '2', 'Support'),
             ($4, $5, 'local', '1', 'Sales')`, [sales, local, support, foreignSales, foreign])
    for (const user of [owner, peer, colleague]) {
      await db.query(`WITH account AS (
          INSERT INTO directory_accounts(integration_id, provider, corp_id, external_user_id, external_key, name)
          VALUES ($1, 'local', 'local:'||$2, $3, 'local:'||$2||':'||$3, $3) RETURNING id
        ) INSERT INTO directory_account_links(directory_account_id, local_user_id, link_status, match_strategy)
          SELECT id, $3, 'linked', 'manual' FROM account`, [local, org, user])
      await assign(db, user, user === colleague ? support : sales, true, user === peer)
    }
    await db.query('INSERT INTO roles(id, name) VALUES ($1, $1)', [role])
    await db.query('INSERT INTO user_roles(user_id, role_id) SELECT unnest($1::text[]), $2',
      [[owner, peer, colleague, outsider, disabled], role])
  }

  async function cleanup(db: Pool) {
    await db.query('DELETE FROM user_roles WHERE role_id=$1', [role])
    await db.query('DELETE FROM roles WHERE id=$1', [role])
    await db.query('DELETE FROM directory_integrations WHERE id IN ($1, $2)', [local, foreign])
  }

  return { local, sales, support, foreignSales, role, seed, assign, cleanup }
}
