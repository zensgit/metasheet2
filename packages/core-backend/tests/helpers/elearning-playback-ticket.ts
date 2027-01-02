import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { MultiOrgFixture } from './multi-org-fixture'

/** A published video assigned to B's administrator, with a ticket issued over HTTP. */
export async function issuePlaybackTicket(fx: MultiOrgFixture): Promise<string> {
  const { poolManager } = await import('../../src/integration/db/connection-pool')
  const { publishElearningCourse } = await import('../../src/services/elearning-course-publish')
  const { assignElearningDirect } = await import('../../src/services/elearning-direct-assignment')
  const orgId = fx.orgs.b
  const actorId = fx.users.bAdmin
  const mediaId = randomUUID()
  const installation = '/api/elearning-app/installation'
  expect((await fx.call('bAdmin', 'POST', installation, { body: {} })).status).toBe(200)
  expect((await fx.call('bAdmin', 'PUT', installation, { body: { enabled: true, notificationsEnabled: false } })).status).toBe(200)
  await fx.db.query(`INSERT INTO elearning_media
    (id, org_id, storage_key, mime_type, magic_mime_type, size_bytes, sha256, duration_ms, status, created_by)
    VALUES ($1, $2, $3, 'video/mp4', 'video/mp4', 4, $4, 10000, 'ready', $5)`,
    [mediaId, orgId, `elearning-media/${mediaId}.mp4`, 'a'.repeat(64), actorId])
  const db = poolManager.get()
  const { videoItemId, courseVersionId } = await publishElearningCourse(db, {
    orgId, actorId, mediaId, requestId: randomUUID(), title: 'Video', maxAttempts: 1, passScore: 1,
    questions: [{
      questionType: 'single_choice', prompt: 'Pick one', points: 1, correctOptionIds: ['a'],
      options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
    }],
  })
  await assignElearningDirect(db, { orgId, actorId, courseVersionId, targetUserId: actorId, sourceKey: randomUUID() })
  const ticket = await fx.call('bAdmin', 'POST', `/api/elearning/watch/items/${videoItemId}/playback-ticket`, { body: {} })
  expect(ticket.status).toBe(200)
  return ticket.data.token
}
