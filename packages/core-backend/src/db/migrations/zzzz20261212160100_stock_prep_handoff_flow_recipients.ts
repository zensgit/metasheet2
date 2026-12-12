import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE FUNCTION stock_prep_handoff_recipient_in_org(kind text, recipient text, tenant text)
    RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT EXISTS (
        SELECT 1 FROM user_orgs o JOIN users u ON u.id=o.user_id AND u.is_active
        WHERE o.org_id=tenant AND o.is_active AND (
          (kind='user' AND u.id=recipient) OR
          (kind='role' AND (u.role=recipient OR EXISTS (
            SELECT 1 FROM user_roles ur LEFT JOIN roles r ON r.id=ur.role_id
              WHERE ur.user_id=u.id AND (ur.role_id=recipient OR r.name=recipient)
          )))
        )
      )
    $$;
    CREATE FUNCTION check_stock_prep_handoff_approval_recipient() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE tenant text; target_kind text; target_id text;
    BEGIN
      IF TG_TABLE_NAME='approval_assignments' THEN
        IF NOT NEW.is_active THEN RETURN NEW; END IF;
        target_kind:=NEW.assignment_type; target_id:=NEW.assignee_id;
      ELSE
        IF NEW.action<>'cc' THEN RETURN NEW; END IF;
        target_kind:=NEW.metadata->>'targetType'; target_id:=NEW.metadata->>'targetId';
      END IF;
      SELECT b.tenant_id INTO tenant FROM stock_prep_row_handoff_flows f
        JOIN stock_prep_row_handoffs b ON b.id=f.batch_id WHERE f.instance_id=NEW.instance_id;
      IF FOUND AND NOT stock_prep_handoff_recipient_in_org(target_kind,target_id,tenant) THEN
        RAISE EXCEPTION USING ERRCODE='SPF01',MESSAGE='Approval recipient outside the project organization';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER stock_prep_handoff_approval_seat_org BEFORE INSERT OR UPDATE OF instance_id,assignee_id,assignment_type,is_active
      ON approval_assignments FOR EACH ROW EXECUTE FUNCTION check_stock_prep_handoff_approval_recipient();
    CREATE TRIGGER stock_prep_handoff_approval_cc_org BEFORE INSERT OR UPDATE OF instance_id,action,metadata
      ON approval_records FOR EACH ROW WHEN (NEW.action='cc') EXECUTE FUNCTION check_stock_prep_handoff_approval_recipient();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE stock_prep_row_handoff_flows IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM stock_prep_row_handoff_flows) THEN
        RAISE EXCEPTION 'Cannot remove tenant checks while stock-preparation approval flows exist';
      END IF;
    END $$;
    DROP TRIGGER stock_prep_handoff_approval_cc_org ON approval_records;
    DROP TRIGGER stock_prep_handoff_approval_seat_org ON approval_assignments;
    DROP FUNCTION check_stock_prep_handoff_approval_recipient();
    DROP FUNCTION stock_prep_handoff_recipient_in_org(text,text,text);
  `.execute(db)
}
