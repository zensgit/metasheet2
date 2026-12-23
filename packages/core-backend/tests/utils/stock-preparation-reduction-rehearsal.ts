import { isDeepStrictEqual } from 'node:util'
import type { Client } from 'pg'

// Synthetic fixtures only. The caller owns one connection and must roll back on any failure.
type RehearsalClient = Pick<Client, 'query'>
type ShadowRow = { recordId: string; recordVersion: number; quantity: number; model: string }
type ReductionCommand = {
  operationId: string
  registrationId: string
  actorId: string
  holdId: string
  demandId: string
  fingerprint: string
  requestedReduction: number
  rows: (ShadowRow & { maxReduction: number; reduceBy: number })[]
}
type Receipt = {
  operationId: string
  replayed: boolean
  requestedReduction: number
  rows: { recordId: string; before: number; after: number; recordVersion: number }[]
}

const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const present = (value: string) => typeof value === 'string' && value.trim().length > 0

function validateRows(rows: ShadowRow[]) {
  const seen = new Set<string>()
  for (const { recordId, recordVersion, quantity, model } of rows) {
    if (!present(recordId) || seen.has(recordId) || !present(model) || !positive(recordVersion) || !positive(quantity)) {
      throw new Error('Invalid or duplicate rehearsal row')
    }
    seen.add(recordId)
  }
}

export async function prepareReductionRehearsal(client: RehearsalClient, rows: ShadowRow[]) {
  validateRows(rows)
  await client.query(`
    CREATE TEMP TABLE IF NOT EXISTS pg_temp.reduction_rehearsal_rows (
      record_id text PRIMARY KEY, record_version bigint NOT NULL CHECK (record_version > 0),
      quantity bigint NOT NULL CHECK (quantity > 0), model text NOT NULL
    ) ON COMMIT PRESERVE ROWS;
    CREATE TEMP TABLE IF NOT EXISTS pg_temp.reduction_rehearsal_receipts (
      operation_id text PRIMARY KEY, registration_id text NOT NULL, hold_id text NOT NULL, demand_id text NOT NULL,
      command jsonb NOT NULL, result jsonb NOT NULL, UNIQUE (registration_id, hold_id, demand_id)
    ) ON COMMIT PRESERVE ROWS;
    TRUNCATE pg_temp.reduction_rehearsal_rows, pg_temp.reduction_rehearsal_receipts
  `)
  await client.query(`
    INSERT INTO pg_temp.reduction_rehearsal_rows (record_id, record_version, quantity, model)
    SELECT "recordId", "recordVersion", quantity, model
    FROM jsonb_to_recordset($1::jsonb) AS r("recordId" text, "recordVersion" bigint, quantity bigint, model text)
  `, [JSON.stringify(rows)])
}

export async function applyReductionRehearsal(
  client: RehearsalClient,
  command: ReductionCommand,
  afterRow?: (index: number) => Promise<void>,
): Promise<Receipt> {
  // Snapshot before the first await so the fault-injection hook cannot change the checked command.
  const snapshot = structuredClone(command)
  const { operationId, registrationId, actorId, holdId, demandId, fingerprint, requestedReduction, rows } = snapshot
  if (![operationId, registrationId, actorId, holdId, demandId, fingerprint].every(present) || !positive(requestedReduction)) {
    throw new Error('Invalid rehearsal command')
  }
  validateRows(rows)
  let total = 0
  for (const { quantity, recordVersion, maxReduction, reduceBy } of rows) {
    if (!Number.isSafeInteger(maxReduction) || maxReduction < 0 || maxReduction >= quantity
      || !Number.isSafeInteger(reduceBy) || reduceBy < 0 || reduceBy > maxReduction
      || (reduceBy > 0 && !Number.isSafeInteger(recordVersion + 1))) {
      throw new Error('Invalid rehearsal reduction limit or allocation')
    }
    total += reduceBy
  }
  if (total !== requestedReduction) throw new Error('Rehearsal reduction total mismatch')

  // PostgreSQL rejects LOCK TABLE outside a transaction. Fail before any shadow write.
  await client.query('LOCK TABLE pg_temp.reduction_rehearsal_receipts IN ROW EXCLUSIVE MODE')
  const prior = await client.query<{ identical: boolean; result: Receipt }>(`
    SELECT command = $1::jsonb AS identical, result FROM pg_temp.reduction_rehearsal_receipts
    WHERE operation_id = $2 OR (registration_id = $3 AND hold_id = $4 AND demand_id = $5)
  `, [snapshot, operationId, registrationId, holdId, demandId])
  if (prior.rows.length) {
    if (prior.rows.length !== 1 || !prior.rows[0].identical) throw new Error('Conflicting operation or duplicate rehearsal reduction')
    const expected = { operationId, requestedReduction, replayed: false,
      rows: rows.map(({ recordId, recordVersion, quantity, reduceBy }) => ({
        recordId, before: quantity, after: quantity - reduceBy, recordVersion: recordVersion + Number(reduceBy > 0),
      })) }
    if (!isDeepStrictEqual(prior.rows[0].result, expected)) throw new Error('Invalid stored rehearsal receipt')
    return { ...expected, replayed: true }
  }

  const result: Receipt = { operationId, requestedReduction, replayed: false, rows: [] }
  for (const [index, { recordId, recordVersion, quantity, model, reduceBy }] of rows.entries()) {
    const match = [recordId, recordVersion, quantity, model]
    const checked = reduceBy === 0
      ? await client.query(`
          SELECT record_version, quantity FROM pg_temp.reduction_rehearsal_rows
          WHERE record_id = $1 AND record_version = $2 AND quantity = $3 AND model = $4 FOR UPDATE
        `, match)
      : await client.query(`
          UPDATE pg_temp.reduction_rehearsal_rows SET quantity = quantity - $5, record_version = record_version + 1
          WHERE record_id = $1 AND record_version = $2 AND quantity = $3 AND model = $4 AND quantity > $5
          RETURNING record_version, quantity
        `, [...match, reduceBy])
    if (checked.rowCount !== 1) throw new Error('Stale or missing rehearsal row')
    const current = checked.rows[0]
    result.rows.push({ recordId, before: quantity, after: Number(current.quantity), recordVersion: Number(current.record_version) })
    await afterRow?.(index)
  }
  await client.query(`
    INSERT INTO pg_temp.reduction_rehearsal_receipts (operation_id, registration_id, hold_id, demand_id, command, result)
    VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
  `, [operationId, registrationId, holdId, demandId, snapshot, result])
  return result
}

export async function readReductionRehearsal(client: RehearsalClient): Promise<{ rows: ShadowRow[]; receiptCount: number }> {
  const { rows } = await client.query<ShadowRow>(`
    SELECT record_id AS "recordId", record_version::float8 AS "recordVersion", quantity::float8 AS quantity, model
    FROM pg_temp.reduction_rehearsal_rows ORDER BY record_id COLLATE "C"
  `)
  const count = await client.query<{ total: number }>('SELECT count(*)::int AS total FROM pg_temp.reduction_rehearsal_receipts')
  return { rows, receiptCount: count.rows[0].total }
}
