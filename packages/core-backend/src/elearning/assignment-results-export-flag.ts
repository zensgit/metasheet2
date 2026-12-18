import { isElearningAssignmentSurfaceEnabled } from './feature-flags'

export function isElearningAssignmentResultsExportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isElearningAssignmentSurfaceEnabled(env) && env.ELEARNING_ASSIGNMENT_RESULTS_EXPORT_ENABLED === 'true'
}
