import { sql, type Kysely } from 'kysely'

// One resource and one action. The admin resource is outside every delegated
// namespace and the role editor reserves its codes for platform administrators.
// Registration alone gives no role (including admin) or user this permission.
export const YIDA_OWNER_PERMISSION_UP_SQL = `
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'permissions'
  ) THEN
    INSERT INTO permissions (code, name, description)
    VALUES ('admin:yida-operate', 'YiDa operator', 'Manage YiDa settings, approve and submit rows, and revoke approvals (role grants only)')
    ON CONFLICT (code) DO NOTHING;
  END IF;
END $$;
`

// Lock before reading grants. A concurrent grant needs KEY SHARE on this row
// for its existing FK. Read with a fresh snapshot after any wait so that
// ON DELETE CASCADE cannot silently revoke a just-committed grant.
export const YIDA_OWNER_PERMISSION_DOWN_SQL = `
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'permissions'
  ) THEN RETURN; END IF;

  PERFORM 1 FROM permissions WHERE code = 'admin:yida-operate' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'permissions'
  ) THEN
    IF EXISTS (SELECT 1 FROM users WHERE to_jsonb(permissions) ? 'admin:yida-operate') THEN
      RETURN;
    END IF;
  END IF;

  DELETE FROM permissions p
  WHERE p.code = 'admin:yida-operate'
    AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.permission_code = p.code)
    AND NOT EXISTS (SELECT 1 FROM user_permissions up WHERE up.permission_code = p.code);
END $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_OWNER_PERMISSION_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_OWNER_PERMISSION_DOWN_SQL).execute(db)
}
