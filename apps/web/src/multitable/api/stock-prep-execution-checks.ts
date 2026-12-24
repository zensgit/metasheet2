export type ExecutionCheckRole = 'procurement' | 'warehouse'

export interface ExecutionCheckRecord {
  recordId: string
  recordVersion: number
}

interface ExecutionCheckBasis extends ExecutionCheckRecord {
  registrationId: string
  snapshotBatchId: string
  snapshotVersion: number
}

export interface ExecutionCheckEntry {
  role: ExecutionCheckRole
  quantity: number | null
  canConfirm: boolean
  canWithdraw: boolean
}

export interface AvailableExecutionCheck extends ExecutionCheckBasis {
  available: true
  sheetId: string
  revision: number
  componentSpec: string
  totalQuantity: number
  designUnit: string
  status: 'pending' | 'matched' | 'conflict' | 'unverified'
  roles: ExecutionCheckEntry[]
}

export type ExecutionCheck = { available: false } | AvailableExecutionCheck

export type ExecutionCheckUpdate = ExecutionCheckBasis & {
  expectedRevision: number
  role: ExecutionCheckRole
} & ({ action: 'confirm'; quantity: number } | { action: 'withdraw' })

export function executionChecksPath(sheetId: string) {
  return '/api/multitable/sheets/' + encodeURIComponent(sheetId) + '/stock-prep-execution-checks'
}
