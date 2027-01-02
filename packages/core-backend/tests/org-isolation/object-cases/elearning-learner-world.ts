/**
 * MO-S3 preparation: the learning objects of each organization that the learner-side e-learning cases (MX-28) reach for.
 *
 * - Set `a` is made in `default` for its learner aMember, set `b` in the second organization for bMember, set `mover` in
 *   `default` for the person who is moved to `b` afterwards. Administrators author through the server's own endpoints,
 *   learners act through them too.
 * - In `a` and `b` there is also a former member: the person who reaches across in that set (bMember into `a`, aAdmin
 *   into `b`) is given a membership of that organization for as long as it takes to hand them the same kind of object,
 *   and loses it again. What then stands between them and their own record there is the organization of their session.
 */
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgKey, Reply } from '../../helpers/multi-org-fixture'
import { asHistory, oneHomeMode } from './home-rule'

export const orgKeyOf = (set: ObjectSet): OrgKey => (set === 'b' ? 'b' : 'a')
export const orgOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.orgs[orgKeyOf(set)]
export const adminOf = (set: ObjectSet): ActorKey => (set === 'b' ? 'bAdmin' : 'aAdmin')
export const learnerOf = (set: ObjectSet): ActorKey => (set === 'a' ? 'aMember' : set === 'b' ? 'bMember' : 'moved')
export const formerOf = (set: ObjectSet): ActorKey | null => (set === 'a' ? 'bMember' : set === 'b' ? 'aAdmin' : null)
export const markerOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.objects[set].marker
/** Every marker of the organization of a set: `mover` was made in `a`. */
export const orgMarkers = (fx: MultiOrgFixture, set: ObjectSet): string[] =>
  set === 'b' ? [fx.objects.b.marker] : [fx.objects.a.marker, fx.objects.mover.marker]

export async function ask(fx: MultiOrgFixture, actor: ActorKey, method: string, url: string, body?: unknown): Promise<any> {
  const reply: Reply = await fx.call(actor, method, url, body === undefined ? {} : { body })
  if (reply.status < 200 || reply.status >= 300) {
    throw new Error(`${actor} ${method} ${url} -> ${reply.status} ${reply.text.slice(0, 500)}`)
  }
  return reply.data
}

/** The database as the e-learning services take it. */
export function serviceDb(pool: Pool): any {
  const queryable = (target: Pool | PoolClient) => ({
    query: (sql: string, params?: unknown[]) => target.query(sql, params as never),
  })
  return {
    ...queryable(pool),
    async transaction<T>(handler: (tx: unknown) => Promise<T>): Promise<T> {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await handler(queryable(client))
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
}

/** Moves a clock back or forward on rows whose triggers keep them append-only. Test preparation only. */
export async function rewrite(fx: MultiOrgFixture, sql: string, params: unknown[]): Promise<void> {
  const client = await fx.db.connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    await client.query(sql, params)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

/**
 * Gives the actor an active membership of the set's organization; returns the undo. The undo leaves the row inactive,
 * which is what a former member is: the records made for them refer to it. Where the one-home rule is enforcing, the
 * row is written around it, as a membership restored behind the triggers would be: it then counts for nothing.
 */
export async function join(fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet): Promise<() => Promise<void>> {
  const key = [fx.users[actor], orgOf(fx, set)]
  const found = (await fx.db.query('SELECT is_active FROM user_orgs WHERE user_id = $1 AND org_id = $2', key)).rows[0]
  if (found?.is_active) return async () => undefined
  const sql = found
    ? 'UPDATE user_orgs SET is_active = true WHERE user_id = $1 AND org_id = $2'
    : 'INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)'
  if (await oneHomeMode(fx) === 'enforcing') await rewrite(fx, sql, key)
  else await fx.db.query(sql, key)
  return async () => { await fx.db.query('UPDATE user_orgs SET is_active = false WHERE user_id = $1 AND org_id = $2', key) }
}

/** What the person did while they were a member there: history to the one-home rule. */
export async function whileMember<T>(fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet, run: () => Promise<T>): Promise<T> {
  return asHistory(fx, async () => {
    const leave = await join(fx, actor, set)
    try {
      return await run()
    } finally {
      await leave()
    }
  })
}

const installed = new WeakMap<MultiOrgFixture, Promise<void>>()
/** Both organizations run the learning app, so that no refusal can come from the installation gate. */
export function installLearning(fx: MultiOrgFixture): Promise<void> {
  const found = installed.get(fx) ?? (async () => {
    for (const admin of ['aAdmin', 'bAdmin'] as const) {
      // Installing leaves the app off; the second call switches it on.
      await ask(fx, admin, 'POST', '/api/elearning-app/installation', {})
      await ask(fx, admin, 'PUT', '/api/elearning-app/installation', { enabled: true, notificationsEnabled: false })
      // Passing an exam awards credit; without a rule for it the submit is refused whoever asks.
      await ask(fx, admin, 'POST', '/api/elearning/admin/credit-rules', {
        requestId: randomUUID(), behavior: 'pass_exam', points: 5, dailyCap: null, timeZone: 'Asia/Shanghai',
      })
    }
  })()
  installed.set(fx, found)
  return found
}

export const QUESTION = {
  questionType: 'single_choice', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionIds: ['a'], points: 10,
} as const

export interface VideoCourse { courseId: string; versionId: string; videoItemId: string; examItemId: string }

/** A video with one exam, published by the organization's administrator. The media row is what an upload leaves. */
export async function videoCourse(
  fx: MultiOrgFixture, set: ObjectSet, title: string, durationMs = 10_000, existingExamId?: string,
): Promise<VideoCourse> {
  await installLearning(fx)
  const mediaId = randomUUID()
  await fx.db.query(`INSERT INTO elearning_media
      (id, org_id, storage_key, mime_type, magic_mime_type, size_bytes, sha256, duration_ms, status, created_by)
    VALUES ($1, $2, $3, 'video/mp4', 'video/mp4', 1024, $4, $5, 'ready', $6)`,
  [mediaId, orgOf(fx, set), `elearning-media/${mediaId}.mp4`, 'a'.repeat(64), durationMs, fx.users[adminOf(set)]])
  const published = await ask(fx, adminOf(set), 'POST', '/api/elearning/courses/publish', {
    requestId: randomUUID(), title, mediaId,
    ...(existingExamId ? { existingExamId } : { passScore: 10, maxAttempts: 2, questions: [{ ...QUESTION, prompt: `${title}-question` }] }),
  })
  const items = (await fx.db.query(`SELECT i.id, i.item_type, v.course_id FROM elearning_course_version_items i
    JOIN elearning_course_versions v ON v.org_id = i.org_id AND v.id = i.course_version_id
    WHERE i.course_version_id = $1`, [published.courseVersionId])).rows
  const of = (type: string): string => items.find(item => item.item_type === type).id
  return { courseId: items[0].course_id, versionId: published.courseVersionId, videoItemId: of('video'), examItemId: of('exam') }
}

/** An article course: opening its one item completes it. */
export async function articleCourse(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<{ courseId: string; versionId: string; itemId: string }> {
  await installLearning(fx)
  const revision = await ask(fx, adminOf(set), 'POST', '/api/elearning/admin/content-revisions', {
    requestId: randomUUID(), itemType: 'article', title, articleHtml: `<p>${title}</p>`, externalUrl: null,
  })
  const published = await ask(fx, adminOf(set), 'POST', '/api/elearning/admin/courses/content/publish', {
    requestId: randomUUID(), title, items: [{ itemType: 'article', contentRevisionId: revision.contentRevisionId ?? revision.revisionId }],
  })
  const item = (await fx.db.query(`SELECT i.id, v.course_id FROM elearning_course_version_items i
    JOIN elearning_course_versions v ON v.org_id = i.org_id AND v.id = i.course_version_id
    WHERE i.course_version_id = $1`, [published.courseVersionId])).rows[0]
  return { courseId: item.course_id, versionId: published.courseVersionId, itemId: item.id }
}

/** Assigns through the endpoint. Somebody who is not a member of the organization is one for the length of the call. */
export async function assign(
  fx: MultiOrgFixture, set: ObjectSet, versionId: string, actor: ActorKey, deadline?: string,
): Promise<string> {
  const existing = async (): Promise<string | undefined> => (await fx.db.query(`SELECT id FROM elearning_assignment_members
    WHERE org_id = $1 AND course_version_id = $2 AND user_id = $3 AND revoked_at IS NULL`,
  [orgOf(fx, set), versionId, fx.users[actor]])).rows[0]?.id
  const found = await existing()
  if (found) return found
  await whileMember(fx, actor, set, () => ask(fx, adminOf(set), 'POST', '/api/elearning/assignments/direct', {
    targetUserId: fx.users[actor], courseVersionId: versionId, sourceKey: randomUUID(), ...(deadline ? { deadline } : {}),
  }))
  return (await existing())!
}

/** The set's learner, and the former member where the set has one. */
export async function assignBoth(fx: MultiOrgFixture, set: ObjectSet, versionId: string): Promise<void> {
  for (const actor of [learnerOf(set), formerOf(set)]) if (actor) await assign(fx, set, versionId, actor)
}

export async function startWatch(fx: MultiOrgFixture, actor: ActorKey, videoItemId: string): Promise<string> {
  return (await ask(fx, actor, 'POST', `/api/elearning/watch/items/${videoItemId}/start`, {})).sessionId
}

export const backdateSession = (fx: MultiOrgFixture, sessionId: string, seconds: number): Promise<void> =>
  rewrite(fx, `UPDATE elearning_learning_sessions SET last_event_at = clock_timestamp() - ($2::int * interval '1 second')
    WHERE id = $1`, [sessionId, seconds])

/** The learner watches the whole ten-second video. */
export async function watch(fx: MultiOrgFixture, actor: ActorKey, videoItemId: string): Promise<void> {
  const sessionId = await startWatch(fx, actor, videoItemId)
  await backdateSession(fx, sessionId, 20)
  const done = await ask(fx, actor, 'POST', `/api/elearning/watch/sessions/${sessionId}/heartbeat`, {
    sequence: 1, positionMs: 10_000, playing: true,
  })
  if (done.status !== 'completed') throw new Error(`watch of ${videoItemId} did not complete: ${JSON.stringify(done)}`)
}

/** The same through the service, for somebody whose session is in another organization. */
export async function watchAsMember(fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet, videoItemId: string): Promise<void> {
  const { startElearningWatch, recordElearningHeartbeat } = await import('../../../src/services/elearning-watch-progress')
  const db = serviceDb(fx.db)
  await whileMember(fx, actor, set, async () => {
    const who = { orgId: orgOf(fx, set), userId: fx.users[actor] }
    const started = await startElearningWatch(db, { ...who, itemId: videoItemId })
    if (!started.sessionId) return
    await backdateSession(fx, started.sessionId, 20)
    await recordElearningHeartbeat(db, { ...who, sessionId: started.sessionId, sequence: 1, positionMs: 10_000, playing: true })
  })
}

export async function startExam(fx: MultiOrgFixture, actor: ActorKey, examItemId: string): Promise<{ attemptId: string; question: string }> {
  const attempt = await ask(fx, actor, 'POST', `/api/elearning/exams/items/${examItemId}/start`, {})
  return { attemptId: attempt.attemptId, question: attempt.paper.questions[0].questionRevisionId }
}

/** A paper of one question, from a bank of its own. */
async function paper(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<{ paperId: string; question: string }> {
  await installLearning(fx)
  const admin = adminOf(set)
  const { bankId } = await ask(fx, admin, 'POST', '/api/elearning/assessment/question-banks', { title: `${title}-bank` })
  const question = await ask(fx, admin, 'POST', `/api/elearning/assessment/question-banks/${bankId}/questions`, {
    question: { ...QUESTION, prompt: `${title}-question` },
  })
  const made = await ask(fx, admin, 'POST', '/api/elearning/assessment/papers', {
    title: `${title}-paper`, items: [{ questionRevisionId: question.questionRevisionId, points: 10 }],
  })
  return { paperId: made.paperId, question: question.questionRevisionId }
}

/** An exam that shows its learner the result after submitting, which the one-step publisher does not. */
async function reviewableExam(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<string> {
  const { paperId } = await paper(fx, set, title)
  return (await ask(fx, adminOf(set), 'POST', '/api/elearning/assessment/exams', {
    paperId, title: `${title}-exam`, passScore: 10, maxAttempts: 2, windowStartsAt: null, windowEndsAt: null,
    durationSeconds: null, shuffleQuestions: false, shuffleOptions: false, disclosurePolicy: 'correctness_after_submit',
  })).examId
}

/** A course the set's learner has watched and passed. */
export async function passedExam(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<VideoCourse & { attemptId: string }> {
  const course = await videoCourse(fx, set, title, 10_000, await reviewableExam(fx, set, title))
  const learner = learnerOf(set)
  await assign(fx, set, course.versionId, learner)
  await watch(fx, learner, course.videoItemId)
  const { attemptId, question } = await startExam(fx, learner, course.examItemId)
  await ask(fx, learner, 'POST', `/api/elearning/exams/attempts/${attemptId}/submit`, { answers: { [question]: ['a'] } })
  return { ...course, attemptId }
}

export interface GradeTable { tableId: string; columnId: string; attemptId: string }

/** A private grade table with one text column, shared with the set's learner and the former member as editors. */
export async function sharedGradeTable(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<GradeTable> {
  const course = await passedExam(fx, set, title)
  const admin = adminOf(set)
  const { tableId } = await ask(fx, admin, 'POST', `/api/elearning/admin/gradebook/${course.versionId}/private-table`)
  const url = `/api/elearning/admin/gradebook/private-tables/${tableId}`
  const added = await ask(fx, admin, 'PATCH', url, { revision: 0, op: 'addColumn', name: 'note', type: 'text' })
  let revision: number = added.revision
  for (const actor of [learnerOf(set), formerOf(set)]) {
    if (!actor) continue
    const shared = await whileMember(fx, actor, set, () =>
      ask(fx, admin, 'PATCH', `${url}/members`, { userId: fx.users[actor], role: 'editor', revision }))
    revision = shared.revision
  }
  return { tableId, columnId: added.columns[0].id, attemptId: course.attemptId }
}

export interface PracticeSet { practiceSetId: string; question: string }

export async function practiceSet(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<PracticeSet> {
  const { paperId, question } = await paper(fx, set, title)
  const made = await ask(fx, adminOf(set), 'POST', '/api/elearning/admin/practice-sets', { paperId, requestId: randomUUID(), title })
  return { practiceSetId: made.practiceSetId, question }
}

export async function practiceSession(fx: MultiOrgFixture, actor: ActorKey, practiceSetId: string): Promise<string> {
  return (await ask(fx, actor, 'POST', '/api/elearning/me/practice-sessions', {
    requestId: randomUUID(), practiceSetId, mode: 'sequential',
  })).sessionId
}

/** A wrong answer of the set's learner and of the former member, each in a session of their own. */
export async function answerWrong(fx: MultiOrgFixture, set: ObjectSet, made: PracticeSet): Promise<void> {
  const learner = learnerOf(set)
  const sessionId = await practiceSession(fx, learner, made.practiceSetId)
  await ask(fx, learner, 'POST', `/api/elearning/me/practice-sessions/${sessionId}/answers`, {
    requestId: randomUUID(), questionRevisionId: made.question, selectedOptionIds: ['b'],
  })
  const former = formerOf(set)
  if (!former) return
  const service = await import('../../../src/services/elearning-question-practice-postgres')
  const db = serviceDb(fx.db)
  await whileMember(fx, former, set, async () => {
    const who = { orgId: orgOf(fx, set), userId: fx.users[former] }
    const session = await service.startElearningPracticeSession(db, {
      ...who, requestId: randomUUID(), practiceSetId: made.practiceSetId, mode: 'sequential',
    })
    await service.submitElearningPracticeAnswer(db, {
      ...who, sessionId: session.sessionId, requestId: randomUUID(), questionRevisionId: made.question, selectedOptionIds: ['b'],
    })
  })
}

export interface Challenge { sessionId: string; challengeId: string; selections: [string, string] }

/** The learner watches a two-minute video until the server interrupts with its check. */
export async function challengedSession(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<Challenge> {
  const course = await videoCourse(fx, set, title, 120_000)
  const learner = learnerOf(set)
  await assign(fx, set, course.versionId, learner)
  const sessionId = await startWatch(fx, learner, course.videoItemId)
  for (let sequence = 1; sequence <= 12; sequence += 1) {
    await backdateSession(fx, sessionId, 40)
    const state = await ask(fx, learner, 'POST', `/api/elearning/watch/sessions/${sessionId}/heartbeat`, {
      sequence, positionMs: sequence * 10_000, playing: true,
    })
    if (!state.challenge) continue
    const challengeId: string = state.challenge.challengeId
    // The answer the server expects; a learner reads it off the picture.
    const expected = (await fx.db.query(`SELECT expected_selection FROM elearning_watch_challenge_events
      WHERE challenge_id = $1 AND kind = 'issue'`, [challengeId])).rows[0].expected_selection as [string, string]
    return { sessionId, challengeId, selections: expected }
  }
  throw new Error('no watch challenge was issued')
}
