/**
 * MO-H0: the permission lifecycle suites in the multi-organization run. It keeps the config of its CI step (token-
 * claim trust off) and gets the same recorder as the rest (tests/multi-org/lanes.ts).
 */
import suite from './vitest.permission-lifecycle.config'
import { withRecorder } from './tests/multi-org/with-recorder'

export default withRecorder(suite)
