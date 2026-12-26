import { isElearningAssignmentSurfaceEnabled, isElearningExamSurfaceEnabled } from './feature-flags'

export function isElearningOnboardingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ELEARNING_ONBOARDING_ENABLED === 'true'
    && isElearningAssignmentSurfaceEnabled(env)
    && isElearningExamSurfaceEnabled(env)
}
