import { describe, expect, it } from 'vitest'
import { up, down } from '../../src/db/migrations/zzzz20261229130000_create_approval_personal_notices'
import { createRecordingKysely } from '../helpers/recording-kysely'

describe('approval personal notice storage', () => {
  it('keeps only delivery metadata and leaves approval history free to be archived', async () => {
    const { db, log } = createRecordingKysely(() => [])
    await up(db)
    const [table, ...indexes] = log.map(({ sql }) => sql.trim())
    expect(table).toMatch(/^CREATE TABLE approval_personal_notices \(/)
    expect([...table.matchAll(/^\s*([a-z_]\w*)\s+(?!IN\b)\w+/gm)].map(match => match[1])).toEqual([
      'id', 'org_id', 'instance_id', 'instance_version', 'record_id', 'recipient_user_id', 'assignment_id',
      'kind', 'channel', 'status', 'attempts', 'next_attempt_at', 'created_at', 'updated_at', 'finished_at', 'reason',
    ])
    expect(table).not.toMatch(/\bREFERENCES\b/i)
    expect(table).toContain('UNIQUE (record_id, recipient_user_id)')
    expect(indexes.map(sql => sql.replace(/\s+/g, ' '))).toEqual([
      "CREATE UNIQUE INDEX approval_personal_notices_outcome ON approval_personal_notices (instance_id, instance_version) WHERE kind <> 'remind'",
      "CREATE INDEX approval_personal_notices_due ON approval_personal_notices (next_attempt_at, id) WHERE status = 'pending'",
      "CREATE INDEX approval_personal_notices_stale ON approval_personal_notices (updated_at, id) WHERE status IN ('preparing', 'sending')",
    ])
  })

  it('locks the table before the empty check and refuses to drop any retained notice', async () => {
    const { db, log } = createRecordingKysely(() => [])
    await down(db)
    expect(log).toHaveLength(1)
    expect(log[0].sql.replace(/\s+/g, ' ').trim()).toEqual(
      "DO $$ BEGIN LOCK TABLE approval_personal_notices IN ACCESS EXCLUSIVE MODE; IF EXISTS (SELECT 1 FROM approval_personal_notices) THEN RAISE EXCEPTION 'APPROVAL_PERSONAL_NOTICES_PRESENT' USING ERRCODE = '55000'; END IF; DROP TABLE approval_personal_notices; END $$;",
    )
  })
})
