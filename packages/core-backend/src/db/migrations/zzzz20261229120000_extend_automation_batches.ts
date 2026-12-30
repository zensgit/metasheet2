import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // A plan id is reserved before preview. There need not be a plan row yet.
  await sql`
    ALTER TABLE meta_automation_batches
      DROP CONSTRAINT meta_automation_batches_action_type_check,
      ADD CONSTRAINT meta_automation_batches_action_type_check CHECK (action_type IN
        ('send_notification','send_dingtalk_person_message','send_dingtalk_group_message','start_approval')),
      ADD COLUMN approval_plan_id uuid UNIQUE,
      ADD COLUMN approval_revision timestamptz,
      ADD COLUMN approval_instance_id text UNIQUE REFERENCES approval_instances(id),
      ADD CONSTRAINT meta_automation_batches_approval_check CHECK (
        (action_type='start_approval') = (approval_plan_id IS NOT NULL)
        AND (action_type='start_approval') = (approval_revision IS NOT NULL)
        AND (action_type='start_approval' AND status='sent') = (approval_instance_id IS NOT NULL)
      );

    ALTER TABLE meta_automation_batch_deliveries
      ALTER COLUMN recipient_id DROP NOT NULL,
      ADD COLUMN destination_id text,
      ADD CONSTRAINT meta_automation_batch_delivery_target CHECK (num_nonnulls(recipient_id,destination_id)=1),
      ADD UNIQUE (batch_id,destination_id);
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ BEGIN
      LOCK TABLE automation_rules IN SHARE MODE;
      LOCK TABLE meta_automation_batches, meta_automation_batch_deliveries IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM meta_automation_batches WHERE action_type IN ('start_approval','send_dingtalk_group_message'))
        OR EXISTS (SELECT 1 FROM automation_rules
          WHERE (action_type IN ('start_approval','send_dingtalk_group_message') AND action_config::jsonb ? 'mergeRows')
            OR jsonb_path_exists(actions::jsonb, '$[*] ? (@.type == "start_approval" || @.type == "send_dingtalk_group_message").config.mergeRows')) THEN
        RAISE EXCEPTION 'AUTOMATION_GROUP_OR_APPROVAL_BATCHES_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE meta_automation_batch_deliveries DROP COLUMN destination_id, ALTER COLUMN recipient_id SET NOT NULL;
      ALTER TABLE meta_automation_batches
        DROP COLUMN approval_instance_id, DROP COLUMN approval_revision, DROP COLUMN approval_plan_id,
        DROP CONSTRAINT meta_automation_batches_action_type_check,
        ADD CONSTRAINT meta_automation_batches_action_type_check CHECK (action_type IN ('send_notification','send_dingtalk_person_message'));
    END $$;
  `.execute(db)
}
