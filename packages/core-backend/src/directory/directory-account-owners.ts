type Client = {
  query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

type AccountOwner = { accountId: string; sourceIntegrationId: string }

/** A null owner denotes another org or a drifted source. Neither exposes an actionable account. */
export async function findOtherDirectoryAccountOwners(
  client: Client,
  integration: { id: string; provider: string; corp_id: string; org_id: string },
  externalKeys: string[],
  applying: boolean,
): Promise<Map<string, AccountOwner | null>> {
  if (integration.provider !== 'dingtalk' || !externalKeys.length) return new Map()
  if (applying) {
    // The unique index spans organizations. Coordinate two simultaneous first-time pulls for
    // the same enterprise before taking the READ COMMITTED snapshot of existing owners.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`directory:account-owners:${integration.corp_id}`])
  }
  const result = await client.query(
    `SELECT a.external_key,
            CASE WHEN source.org_id = $5 THEN source.id END AS source_id,
            CASE WHEN source.org_id = $5 THEN a.id END AS account_id
       FROM directory_accounts a
       LEFT JOIN directory_integrations source ON source.id = a.integration_id
         AND source.provider = a.provider AND source.corp_id = a.corp_id
      WHERE a.provider = $2 AND a.corp_id = $3 AND a.external_key = ANY($4::text[])
        AND a.integration_id <> $1
      ORDER BY a.id ${applying ? 'FOR SHARE OF a' : ''}`,
    [integration.id, integration.provider, integration.corp_id, externalKeys, integration.org_id],
  )
  return new Map(result.rows.map((row) => [
    String(row.external_key),
    row.account_id && row.source_id ? { accountId: String(row.account_id), sourceIntegrationId: String(row.source_id) } : null,
  ]))
}
