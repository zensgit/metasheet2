import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'

/** The caller owns the transaction. Use the real composite publisher so the rule can select this version. */
export async function publishTrainingCourse(
  client: PoolClient, orgId: string, actorId: string, title: string,
): Promise<string> {
  const { publishElearningCourse } = await import('../../../src/services/elearning-course-publish')
  const mediaId = randomUUID()
  await client.query(`INSERT INTO elearning_media
    (id,org_id,storage_key,mime_type,magic_mime_type,size_bytes,sha256,duration_ms,status,created_by)
    VALUES ($1,$2,$3,'video/mp4','video/mp4',1024,$4,10000,'ready',$5)`,
  [mediaId, orgId, randomUUID(), 'b'.repeat(64), actorId])
  const course = await publishElearningCourse({ transaction: run => run(client) }, {
    orgId, actorId, title, mediaId, requestId: randomUUID(), passScore: 6, maxAttempts: 1,
    questions: [{
      questionType: 'single_choice', prompt: 'Pick one', correctOptionIds: ['a'], points: 10,
      options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
    }],
  })
  return course.courseVersionId
}
