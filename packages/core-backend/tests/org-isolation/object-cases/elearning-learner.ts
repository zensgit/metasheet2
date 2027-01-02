/**
 * MO-S3 preparation: object cases of the learner-side e-learning routes (MX-28).
 *
 * Every read list is per organization or per person in an organization, so what decides `got the object` is a marker or
 * an id that only the organization of the set has. The former member of each set (elearning-learner-world.ts) holds a
 * record of the same kind there, so the session's organization is all that stands between them and it; so does the
 * person who moved. For the writes on a learner's own record (a watch session, an attempt, a practice session) only the
 * moved person is in that position: the others are refused as not being the record's owner as well.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet, OrgObjects } from '../../helpers/multi-org-fixture'
import type { Row } from '../entry-points/sealed-writes'
import type { StateQuery } from '../entry-points/state'
import type { ObjectCases, ObjectRead, ObjectWrite } from './runner'
import {
  adminOf, answerWrong, ask, articleCourse, assign, assignBoth, backdateSession, challengedSession, formerOf,
  installLearning, join, learnerOf, markerOf, orgMarkers, orgOf, passedExam, practiceSession, practiceSet, rewrite,
  serviceDb, sharedGradeTable, startExam, startWatch, videoCourse, watch, watchAsMember, whileMember,
} from './elearning-learner-world'

const ids = (fx: MultiOrgFixture, set: ObjectSet, more: Record<string, string> = {}): Record<string, string> => ({
  org: orgOf(fx, set), orgs: `${fx.orgs.a},${fx.orgs.b}`, ...more,
})

/** Every row of the two organizations in these tables. */
const rowsIn = (...tables: string[]): StateQuery => objects =>
  tables.map(table => [`SELECT to_jsonb(t) AS row FROM ${table} t WHERE org_id = ANY(string_to_array($1, ','))`, objects.ids.orgs!])

const has = (rows: Row[], wanted: Record<string, unknown>): boolean =>
  rows.some(row => Object.entries(wanted).every(([name, value]) => row[name] === value))

const at = (url: (objects: OrgObjects) => string) => (_fx: MultiOrgFixture, _set: ObjectSet, objects: OrgObjects) =>
  ({ url: url(objects), byId: true })

const marked = (reply: { text: string }, markers: string[]): boolean => markers.some(marker => reply.text.includes(marker))

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const mentions: ObjectRead['shows'] = (reply, objects) => marked(reply, [objects.marker, ...Object.values(objects.ids)])

const POINTS: Readonly<Record<ObjectSet, number>> = { a: 101, b: 102, mover: 103 }

async function certificates(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  await installLearning(fx)
  const admin = adminOf(set)
  const certificateId = randomUUID()
  await ask(fx, admin, 'POST', '/api/elearning/admin/certificate-templates', {
    requestId: randomUUID(), certificateId, name: `${markerOf(fx, set)}-certificate`, templateText: 'Certificate of completion',
    backgroundImageUrl: null,
  })
  for (const actor of [learnerOf(set), formerOf(set)]) {
    if (!actor) continue
    await whileMember(fx, actor, set, () => ask(fx, admin, 'POST', '/api/elearning/admin/certificate-issues', {
      requestId: randomUUID(), certificateId, userId: fx.users[actor], parameters: {},
    }))
  }
  return ids(fx, set)
}

async function wallet(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  await installLearning(fx)
  for (const actor of [learnerOf(set), formerOf(set)]) {
    if (!actor) continue
    await whileMember(fx, actor, set, () => ask(fx, adminOf(set), 'POST', '/api/elearning/admin/credits/adjustments', {
      requestId: randomUUID(), userId: fx.users[actor], points: POINTS[set], reason: `${markerOf(fx, set)}-credit`,
    }))
  }
  return ids(fx, set, { points: String(POINTS[set]) })
}

async function profile(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  const course = await articleCourse(fx, set, `${markerOf(fx, set)}-completed`)
  await assignBoth(fx, set, course.versionId)
  await ask(fx, learnerOf(set), 'POST', `/api/elearning/me/course-items/${course.itemId}/open`, { requestId: randomUUID() })
  const former = formerOf(set)
  if (former) {
    const { recordElearningOpenCompletion } = await import('../../../src/services/elearning-open-completion-postgres')
    await whileMember(fx, former, set, () => recordElearningOpenCompletion(serviceDb(fx.db), {
      orgId: orgOf(fx, set), userId: fx.users[former], requestId: randomUUID(), itemId: course.itemId,
    } as never))
  }
  return ids(fx, set)
}

async function listedCourse(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  const course = await videoCourse(fx, set, `${markerOf(fx, set)}-listed`)
  await assignBoth(fx, set, course.versionId)
  return ids(fx, set)
}

async function listedPracticeSet(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  await practiceSet(fx, set, `${markerOf(fx, set)}-practice`)
  return ids(fx, set)
}

async function wrongQuestions(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  const made = await practiceSet(fx, set, `${markerOf(fx, set)}-wrong`)
  await answerWrong(fx, set, made)
  return ids(fx, set, { practiceSetId: made.practiceSetId })
}

async function portal(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  await installLearning(fx)
  await ask(fx, adminOf(set), 'PUT', '/api/elearning/admin/portal', {
    requestId: randomUUID(), siteName: `${markerOf(fx, set)}-portal`, tagline: 'Learn', bannerUrl: null, navigation: [],
  })
  return ids(fx, set, { markers: orgMarkers(fx, set).join(',') })
}

async function review(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  const course = await passedExam(fx, set, `${markerOf(fx, set)}-reviewed`)
  return ids(fx, set, { attemptId: course.attemptId })
}

async function gradeTable(fx: MultiOrgFixture, set: ObjectSet): Promise<Record<string, string>> {
  const table = await sharedGradeTable(fx, set, `${markerOf(fx, set)}-graded`)
  return ids(fx, set, { ...table })
}

const READS: Record<string, ObjectRead> = {
  'GET /api/elearning/certificates': { objects: certificates },
  'GET /api/elearning/credits/wallet': {
    objects: wallet,
    // The wallet refuses any query key it does not know, so nothing but headers can name an organization.
    url: () => ({ url: '/api/elearning/credits/wallet', byId: false, closedQuery: true }),
    shows: (reply, objects) => reply.data.items.some((item: { awardedPoints: number }) => item.awardedPoints === Number(objects.ids.points)),
  },
  'GET /api/elearning/profile': {
    objects: profile,
    url: () => ({ url: '/api/elearning/profile', byId: false, closedQuery: true }),
  },
  'GET /api/elearning/me/courses': { objects: listedCourse },
  'GET /api/elearning/me/practice-sets': { objects: listedPracticeSet },
  'GET /api/elearning/me/practice-sets/:practiceSetId/wrong-questions': {
    objects: wrongQuestions,
    url: at(objects => `/api/elearning/me/practice-sets/${objects.ids.practiceSetId}/wrong-questions`),
    // Asked about an unknown set the route answers an empty list, so the marker decides.
    shows: (reply, objects) => marked(reply, [objects.marker]),
    answersEmpty: true,
  },
  'GET /api/elearning/portal': {
    objects: portal,
    // One portal per organization: any marker of that organization is its portal.
    shows: (reply, objects) => marked(reply, objects.ids.markers!.split(',')),
  },
  'GET /api/elearning/exams/attempts/:attemptId/review': {
    objects: review,
    url: at(objects => `/api/elearning/exams/attempts/${objects.ids.attemptId}/review`),
    shows: mentions,
  },
  'GET /api/elearning/grade-tables': {
    objects: gradeTable,
    url: () => ({ url: '/api/elearning/grade-tables', byId: false, closedQuery: true }),
  },
  'GET /api/elearning/grade-tables/:tableId': {
    objects: gradeTable,
    url: (_fx, _set, objects) => ({ url: `/api/elearning/grade-tables/${objects.ids.tableId}`, byId: true, closedQuery: true }),
    shows: mentions,
  },
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const STRICT_BODY = { body: 'invalid_input' }

/** Somebody who reaches across gets the membership back, and an assignment, for the length of the refused requests. */
function seatAssigned(extra?: (fx: MultiOrgFixture, actor: ActorKey, set: ObjectSet, objects: OrgObjects) => Promise<void>): ObjectWrite['seat'] {
  return async (fx, actor, set, _body, objects) => {
    // The moved person keeps what they had: an assignment in `a`, no membership of it.
    if (set === 'mover') return async () => undefined
    await assign(fx, set, objects.ids.versionId!, actor)
    await extra?.(fx, actor, set, objects)
    return join(fx, actor, set)
  }
}

const OWNER: ActorKey = 'aMember'

const FILE_BYTES = 777
function mp4(): FormData {
  const bytes = Buffer.alloc(FILE_BYTES)
  bytes.writeUInt32BE(FILE_BYTES, 0)
  bytes.write('ftyp', 4)
  bytes.write('isom', 8)
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: 'video/mp4' }), 'lesson.mp4')
  return form
}

const WRITES: Record<string, ObjectWrite> = {
  'POST /api/elearning/me/course-items/:itemId/open': {
    owner: OWNER,
    objects: async (fx, set) => {
      const course = await articleCourse(fx, set, `${markerOf(fx, set)}-open`)
      await assign(fx, set, course.versionId, learnerOf(set))
      return ids(fx, set, { versionId: course.versionId, itemId: course.itemId })
    },
    url: at(objects => `/api/elearning/me/course-items/${objects.ids.itemId}/open`),
    body: () => ({ requestId: randomUUID() }),
    keeps: ['requestId'],
    strictInput: STRICT_BODY,
    seat: seatAssigned(),
    state: rowsIn('elearning_completion_evidence'),
    shows: (rows, _sent, fx, objects) => has(rows, { user_id: fx.users[OWNER], course_version_item_id: objects.ids.itemId }),
  },
  'POST /api/elearning/me/courses/:courseId/enrollments': {
    owner: OWNER,
    objects: async (fx, set) => {
      const course = await videoCourse(fx, set, `${markerOf(fx, set)}-open-to-all`)
      await ask(fx, adminOf(set), 'PUT', `/api/elearning/courses/${course.courseId}/scope`, {
        reason: 'self study', rules: [{ subjectType: 'all', subjectRef: null, includeChildren: false }],
      })
      return ids(fx, set, { courseId: course.courseId })
    },
    url: at(objects => `/api/elearning/me/courses/${objects.ids.courseId}/enrollments`),
    body: () => ({ requestId: randomUUID() }),
    keeps: ['requestId'],
    strictInput: STRICT_BODY,
    seat: async (fx, actor, set) => (set === 'mover' ? async () => undefined : join(fx, actor, set)),
    state: rowsIn('elearning_course_enrollments'),
    shows: (rows, _sent, fx, objects) => has(rows, { user_id: fx.users[OWNER], course_id: objects.ids.courseId }),
  },
  'POST /api/elearning/watch/items/:itemId/start': {
    owner: OWNER,
    objects: async (fx, set) => {
      const course = await videoCourse(fx, set, `${markerOf(fx, set)}-watch`)
      await assign(fx, set, course.versionId, learnerOf(set))
      return ids(fx, set, { versionId: course.versionId, itemId: course.videoItemId })
    },
    url: at(objects => `/api/elearning/watch/items/${objects.ids.itemId}/start`),
    strictInput: STRICT_BODY,
    seat: seatAssigned(),
    state: rowsIn('elearning_learning_sessions'),
    shows: (rows, _sent, fx, objects) => has(rows, { user_id: fx.users[OWNER], course_version_item_id: objects.ids.itemId }),
  },
  'POST /api/elearning/watch/items/:itemId/playback-ticket': {
    owner: OWNER,
    objects: async (fx, set) => {
      const course = await videoCourse(fx, set, `${markerOf(fx, set)}-ticket`)
      await assign(fx, set, course.versionId, learnerOf(set))
      return ids(fx, set, { versionId: course.versionId, itemId: course.videoItemId })
    },
    url: at(objects => `/api/elearning/watch/items/${objects.ids.itemId}/playback-ticket`),
    strictInput: STRICT_BODY,
    seat: seatAssigned(),
    // Issuing a ticket stores nothing; the owner's answer carries it.
    state: rowsIn('elearning_learning_sessions'),
    answers: () => '"token":"',
  },
  'POST /api/elearning/watch/sessions/:sessionId/heartbeat': {
    owner: OWNER,
    objects: async (fx, set) => {
      const course = await videoCourse(fx, set, `${markerOf(fx, set)}-beat`)
      await assign(fx, set, course.versionId, learnerOf(set))
      return ids(fx, set, { sessionId: await startWatch(fx, learnerOf(set), course.videoItemId) })
    },
    url: at(objects => `/api/elearning/watch/sessions/${objects.ids.sessionId}/heartbeat`),
    body: async (fx, _set, objects) => {
      await backdateSession(fx, objects.ids.sessionId!, 10)
      return { sequence: 1, positionMs: 5_000, playing: true }
    },
    strictInput: STRICT_BODY,
    state: rowsIn('elearning_learning_sessions', 'elearning_progress', 'elearning_progress_events'),
    shows: (rows, _sent, _fx, objects) => has(rows, { id: objects.ids.sessionId, last_sequence: 1 }),
  },
  'POST /api/elearning/watch/sessions/:sessionId/challenges/:challengeId/ack': {
    owner: OWNER,
    objects: async (fx, set) => {
      const made = await challengedSession(fx, set, `${markerOf(fx, set)}-challenge`)
      return ids(fx, set, {
        sessionId: made.sessionId, challengeId: made.challengeId, first: made.selections[0], second: made.selections[1],
      })
    },
    url: at(objects => `/api/elearning/watch/sessions/${objects.ids.sessionId}/challenges/${objects.ids.challengeId}/ack`),
    body: async (fx, _set, objects) => {
      // The response window is half a minute; setting the other sets up takes longer.
      await rewrite(fx, `UPDATE elearning_watch_challenge_schedules SET active_deadline_at = clock_timestamp() + interval '10 minutes'
        WHERE session_id = $1 AND status = 'challenged'`, [objects.ids.sessionId])
      return { requestId: randomUUID(), selections: [objects.ids.first, objects.ids.second] }
    },
    keeps: ['requestId'],
    strictInput: STRICT_BODY,
    state: rowsIn('elearning_watch_challenge_schedules', 'elearning_watch_challenge_events', 'elearning_learning_sessions'),
    shows: (rows, _sent, _fx, objects) => has(rows, { session_id: objects.ids.sessionId, kind: 'ack' }),
  },
  'POST /api/elearning/exams/items/:itemId/start': {
    owner: OWNER,
    objects: async (fx, set) => {
      const course = await videoCourse(fx, set, `${markerOf(fx, set)}-exam`)
      await assign(fx, set, course.versionId, learnerOf(set))
      await watch(fx, learnerOf(set), course.videoItemId)
      return ids(fx, set, { versionId: course.versionId, itemId: course.examItemId, videoItemId: course.videoItemId })
    },
    url: at(objects => `/api/elearning/exams/items/${objects.ids.itemId}/start`),
    strictInput: STRICT_BODY,
    seat: seatAssigned((fx, actor, set, objects) => watchAsMember(fx, actor, set, objects.ids.videoItemId!)),
    state: rowsIn('elearning_exam_attempts'),
    shows: (rows, _sent, fx, objects) => has(rows, { user_id: fx.users[OWNER], course_version_item_id: objects.ids.itemId }),
  },
  'PUT /api/elearning/exams/attempts/:attemptId/answers': {
    owner: OWNER,
    objects: (fx, set) => startedAttempt(fx, set, 'saved'),
    url: at(objects => `/api/elearning/exams/attempts/${objects.ids.attemptId}/answers`),
    body: (_fx, _set, objects) => ({ answers: { [objects.ids.question!]: ['a'] } }),
    strictInput: STRICT_BODY,
    state: rowsIn('elearning_exam_attempts'),
    shows: (rows, _sent, _fx, objects) => rows.some(row =>
      row.id === objects.ids.attemptId && JSON.stringify(row.answers ?? null).includes('"a"')),
  },
  'POST /api/elearning/exams/attempts/:attemptId/submit': {
    owner: OWNER,
    objects: (fx, set) => startedAttempt(fx, set, 'submitted'),
    url: at(objects => `/api/elearning/exams/attempts/${objects.ids.attemptId}/submit`),
    body: (_fx, _set, objects) => ({ answers: { [objects.ids.question!]: ['a'] } }),
    strictInput: STRICT_BODY,
    state: rowsIn('elearning_exam_attempts', 'elearning_grading_records'),
    shows: (rows, _sent, _fx, objects) => has(rows, { id: objects.ids.attemptId, status: 'graded' }),
  },
  'POST /api/elearning/me/practice-sessions': {
    owner: OWNER,
    objects: async (fx, set) => ids(fx, set, { practiceSetId: (await practiceSet(fx, set, `${markerOf(fx, set)}-session`)).practiceSetId }),
    body: (_fx, _set, objects) => ({ requestId: randomUUID(), practiceSetId: objects.ids.practiceSetId, mode: 'sequential' }),
    keeps: ['requestId'],
    strictInput: STRICT_BODY,
    seat: async (fx, actor, set) => (set === 'mover' ? async () => undefined : join(fx, actor, set)),
    state: rowsIn('elearning_practice_sessions'),
    shows: (rows, _sent, fx, objects) => has(rows, { user_id: fx.users[OWNER], practice_set_id: objects.ids.practiceSetId }),
  },
  'POST /api/elearning/me/practice-sessions/:sessionId/answers': {
    owner: OWNER,
    objects: async (fx, set) => {
      const made = await practiceSet(fx, set, `${markerOf(fx, set)}-answer`)
      return ids(fx, set, { sessionId: await practiceSession(fx, learnerOf(set), made.practiceSetId), question: made.question })
    },
    url: at(objects => `/api/elearning/me/practice-sessions/${objects.ids.sessionId}/answers`),
    body: (_fx, _set, objects) => ({ requestId: randomUUID(), questionRevisionId: objects.ids.question, selectedOptionIds: ['a'] }),
    keeps: ['requestId'],
    strictInput: STRICT_BODY,
    state: rowsIn('elearning_practice_answers', 'elearning_wrong_question_events'),
    shows: (rows, _sent, _fx, objects) => has(rows, { session_id: objects.ids.sessionId }),
  },
  'POST /api/elearning/media': {
    owner: OWNER,
    names: 'nothing',
    objects: async (fx, set) => {
      await installLearning(fx)
      return ids(fx, set)
    },
    body: () => mp4(),
    // Nothing of the other organization's is named: its media rows do not move, whatever the answer.
    state: objects => [['SELECT to_jsonb(t) AS row FROM elearning_media t WHERE org_id = $1', objects.ids.org!]],
    shows: (rows, _sent, fx) => has(rows, { created_by: fx.users[OWNER], size_bytes: FILE_BYTES }),
  },
  'PATCH /api/elearning/grade-tables/:tableId': {
    owner: OWNER,
    objects: gradeTable,
    url: at(objects => `/api/elearning/grade-tables/${objects.ids.tableId}`),
    body: async (fx, _set, objects) => {
      const found = await fx.db.query('SELECT revision FROM elearning_private_grade_tables WHERE id = $1', [objects.ids.tableId])
      return {
        revision: found.rows[0].revision, op: 'setCell', columnId: objects.ids.columnId, attemptId: objects.ids.attemptId,
        value: 'reviewed',
      }
    },
    strictInput: { query: 'invalid_input', body: 'invalid_input' },
    seat: async (fx, actor, set) => (set === 'mover' ? async () => undefined : join(fx, actor, set)),
    state: rowsIn('elearning_private_grade_rows', 'elearning_private_grade_tables'),
    shows: (rows, _sent, _fx, objects) => rows.some(row =>
      row.table_id === objects.ids.tableId && row.cells?.[objects.ids.columnId!] === 'reviewed'),
  },
}

async function startedAttempt(fx: MultiOrgFixture, set: ObjectSet, title: string): Promise<Record<string, string>> {
  const course = await videoCourse(fx, set, `${markerOf(fx, set)}-${title}`)
  const learner = learnerOf(set)
  await assign(fx, set, course.versionId, learner)
  await watch(fx, learner, course.videoItemId)
  const { attemptId, question } = await startExam(fx, learner, course.examItemId)
  return ids(fx, set, { attemptId, question })
}

export const ELEARNING_LEARNER_CASES: ObjectCases = { reads: READS, writes: WRITES }
