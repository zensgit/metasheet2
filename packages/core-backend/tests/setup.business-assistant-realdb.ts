import { configureUserAccessBatchCapacity } from '../src/auth/user-access-capacity'
import { setSettlementCoordinationNestingModeV1 } from '../src/attendance/coordination/settlement-coordination-context'
import { TEST_USER_ACCESS_BATCH_CAPACITY } from './helpers/user-access-capacity'

if (!process.env.DATABASE_URL?.trim()) {
  throw new Error('BUSINESS_ASSISTANT_REALDB: DATABASE_URL is required')
}

process.env.NODE_ENV = 'test'
process.env.RBAC_BYPASS = 'false'
process.env.RBAC_TOKEN_TRUST = 'false'
process.env.RBAC_OPTIONAL = '0'
configureUserAccessBatchCapacity(TEST_USER_ACCESS_BATCH_CAPACITY)
setSettlementCoordinationNestingModeV1('throw')
