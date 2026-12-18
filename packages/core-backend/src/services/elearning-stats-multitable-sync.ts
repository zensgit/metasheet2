import { isActiveElearningMember } from './elearning-active-member'
import type { ElearningAdminAccessDb } from './elearning-admin-access'
import { ElearningStatsDailyReadError } from './elearning-stats-daily-read'
import {
  projectElearningStatsToMultitable,
  type ProjectElearningStatsMultitableInput,
} from './elearning-stats-multitable-projection'

export async function syncElearningDailyReport(
  db: ElearningAdminAccessDb,
  input: ProjectElearningStatsMultitableInput & { actorId: string; isGlobalAdmin: boolean },
  env: NodeJS.ProcessEnv,
  project = projectElearningStatsToMultitable,
) {
  if (input.isGlobalAdmin !== true) throw new ElearningStatsDailyReadError('forbidden')
  const { orgId, departmentId, statsDate, actorId } = input
  return db.transaction(async (tx) => {
    if (!await isActiveElearningMember(tx, orgId, actorId)) throw new ElearningStatsDailyReadError('forbidden')
    // Run the existing projector on the connection holding the membership lock.
    const { outcome, baseId, sheetId, suppressed } = await project(
      { query: tx.query.bind(tx), transaction: (run) => run(tx) },
      { orgId, departmentId, statsDate },
      env,
    )
    return { outcome, baseId, sheetId, suppressed }
  })
}
