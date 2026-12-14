import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE multitable_batch_pushes (
      id uuid PRIMARY KEY,
      sheet_id text NOT NULL,
      actor_id text NOT NULL,
      selection_hash text NOT NULL,
      group_field_ids jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX multitable_batch_pushes_owner ON multitable_batch_pushes(sheet_id,actor_id,created_at DESC);
    CREATE TABLE multitable_batch_push_groups (
      id uuid PRIMARY KEY,
      push_id uuid NOT NULL REFERENCES multitable_batch_pushes(id),
      position integer NOT NULL,
      group_values jsonb NOT NULL,
      records jsonb NOT NULL,
      request jsonb,
      instance_id text UNIQUE REFERENCES approval_instances(id),
      error_code text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(push_id,position),
      CHECK (jsonb_typeof(records) = 'array' AND jsonb_array_length(records) BETWEEN 1 AND 500)
    );
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE multitable_batch_pushes, multitable_batch_push_groups IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM multitable_batch_pushes) THEN
        RAISE EXCEPTION 'Cannot downgrade after batch push plans have been created';
      END IF;
    END $$;
    DROP TABLE multitable_batch_push_groups;
    DROP TABLE multitable_batch_pushes;
  `.execute(db)
}
