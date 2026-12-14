import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // Existing three-column tables keep their original field bindings and permissions.
  await sql`
    ALTER TABLE business_assistant_follow_up_items
      ADD COLUMN due_date date CHECK (due_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31')
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The previous reader cannot open a four-column receipt, even with no dates set.
  await sql`DO $$ BEGIN
    LOCK TABLE business_assistant_follow_up_tables, business_assistant_follow_up_items IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM business_assistant_follow_up_tables WHERE field_ids ? 'dueDate')
      OR EXISTS (SELECT 1 FROM business_assistant_follow_up_items WHERE due_date IS NOT NULL) THEN
      RAISE EXCEPTION 'BUSINESS_ASSISTANT_FOLLOW_UP_DUE_DATE_IN_USE';
    END IF;
    ALTER TABLE business_assistant_follow_up_items DROP COLUMN due_date;
  END $$`.execute(db)
}
