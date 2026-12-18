import { acquireSourceSyncFreezeLock, type SourceSyncFreezeLockClient } from './source-sync-freeze-lock'

/** Handover and intake serialize with identity repair before freezing either directory source. */
export async function lockDirectoryIdentitySources(client: SourceSyncFreezeLockClient, sourceIds: readonly string[]): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('directory:identity-maintenance'))")
  for (const id of [...new Set(sourceIds)].sort()) await acquireSourceSyncFreezeLock(client, id)
}
