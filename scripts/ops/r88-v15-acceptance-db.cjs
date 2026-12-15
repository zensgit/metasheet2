'use strict'
// R88 v15 post-install acceptance · read-only database probe (child of r88-v15-acceptance-readonly.mjs).
//
// Runs with cwd = installation root and the environment of the running PM2 backend (as the R88
// migration runner does), and connects through the INSTALLED backend's own compiled db module.
// Everything runs inside ONE session in `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` ... `ROLLBACK`: the server refuses any write.
// Only counts, statuses, slot numbers, dates and migration names leave this process: never a
// connection value, never a business value, never an identifier of a YiDa app / form / credential.
const path = require('node:path')

const PREFIX = '@@r88-v15-acceptance-db@@'
const emit = result => process.stdout.write('\n' + PREFIX + JSON.stringify(result) + '\n')

const NEW_SEVEN = [
  'zzzz20261205100000_allow_integration_yida_saved_connection_without_organization',
  'zzzz20261205140000_create_org_profiles',
  'zzzz20261122190000_create_meta_record_yjs_control',
  'zzzz20261122210000_create_yjs_instance_heartbeats',
  'zzzz20261209100000_multitable_base_creator',
  'zzzz20261209120000_directory_web_login',
  'zzzz20261210120000_directory_account_owner_reviews',
]
const NEW_TABLES = ['meta_record_yjs_control', 'yjs_instance_heartbeats', 'directory_web_login', 'directory_account_owner_reviews', 'org_profiles']

async function main() {
  const backupWrittenAt = process.argv[2] && /^\d{4}-\d\d-\d\dT/.test(process.argv[2]) ? process.argv[2] : null
  const dbDir = path.join(process.cwd(), 'packages', 'core-backend', 'dist', 'src', 'db')
  const { db } = require(path.join(dbDir, 'db.js'))
  const { sql } = require(require.resolve('kysely', { paths: [dbDir] }))
  const out = {}
  try {
    await db.connection().execute(async session => {
      const rows = async query => (await query.execute(session)).rows
      const exists = async table => (await rows(sql`SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class WHERE oid = to_regclass(${'public.' + table})
          AND relkind IN ('r', 'p')
      ) AS ok`))[0].ok === true
      await sql`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`.execute(session)
      try {
        const [ro] = await rows(sql`SELECT current_setting('transaction_read_only') AS ro`)
        if (ro.ro !== 'on') throw new Error('read-only transaction required')
        out.readOnlyTransaction = true

        // Ledger
        const [count] = await rows(sql`SELECT count(*)::int AS n FROM public.kysely_migration`)
        out.ledgerCount = count.n
        const applied = await rows(sql`SELECT name FROM public.kysely_migration WHERE name = ANY(${NEW_SEVEN})`)
        const set = new Set(applied.map(r => r.name))
        out.newSevenApplied = Object.fromEntries(NEW_SEVEN.map(n => [n, set.has(n)]))
        const [latest] = await rows(sql`SELECT max(timestamp) AS t FROM public.kysely_migration WHERE name = ANY(${NEW_SEVEN})`)
        out.newSevenLatestTimestamp = latest.t ? String(latest.t) : null

        // Schema the five new migrations add
        out.newTables = {}
        for (const t of NEW_TABLES) out.newTables[t] = await exists(t)
        const [col] = await rows(sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'meta_bases' AND column_name = 'created_by') AS ok`)
        out.metaBasesCreatedBy = col.ok === true

        // YiDa targets (slots) and what has been sent
        const yida = {}
        if (await exists('integration_yida_approved_target')) {
          yida.approvedTargets = (await rows(sql`SELECT slot, to_char(created_at, 'YYYY-MM-DD') AS created
            FROM public.integration_yida_approved_target ORDER BY slot`)).map(r => ({ slot: r.slot, created: r.created }))
        } else yida.approvedTargets = 'table missing'
        if (await exists('integration_yida_target_registrations')) {
          yida.extraSlotRegistrations = (await rows(sql`SELECT slot FROM public.integration_yida_target_registrations ORDER BY slot`)).map(r => r.slot)
        } else yida.extraSlotRegistrations = 'table missing'
        // Slot numbers alone cannot establish that the registration names the same target.
        // Compare references here and return only a boolean. Slot 1 has no registration row.
        if (Array.isArray(yida.approvedTargets) && Array.isArray(yida.extraSlotRegistrations)) {
          const [match] = await rows(sql`SELECT NOT EXISTS (
            SELECT 1 FROM public.integration_yida_target_registrations r
            LEFT JOIN public.integration_yida_approved_target t ON t.slot = r.slot
            WHERE t.target_ref IS DISTINCT FROM r.target_ref
              OR t.owner_id IS DISTINCT FROM r.owner_id OR t.tenant_id IS DISTINCT FROM r.tenant_id
          ) AS ok`)
          yida.registrationRefsMatch = match.ok === true
        }
        if (await exists('integration_yida_saved_connections')) {
          yida.savedConnections = Object.fromEntries((await rows(sql`SELECT status, count(*)::int AS n
            FROM public.integration_yida_saved_connections GROUP BY status ORDER BY status`)).map(r => {
              if (!['active', 'revoked'].includes(r.status)) throw new Error('unknown connection status')
              return [r.status, r.n]
            }))
        } else yida.savedConnections = 'table missing'
        if (await exists('integration_yida_setup_drafts')) {
          const [d] = await rows(sql`SELECT count(*)::int AS n FROM public.integration_yida_setup_drafts`)
          yida.setupDrafts = d.n
        } else yida.setupDrafts = 'table missing'
        if (await exists('integration_yida_delivery_ledger')) {
          const joinable = Array.isArray(yida.approvedTargets)
          yida.deliveries = (await rows(joinable
            ? sql`SELECT t.slot, l.status, count(*)::int AS n, to_char(max(l.created_at), 'YYYY-MM-DD') AS last
                FROM public.integration_yida_delivery_ledger l LEFT JOIN public.integration_yida_approved_target t ON t.target_ref = l.target_ref
                GROUP BY t.slot, l.status ORDER BY t.slot NULLS LAST, l.status`
            : sql`SELECT NULL::int AS slot, status, count(*)::int AS n, to_char(max(created_at), 'YYYY-MM-DD') AS last
                FROM public.integration_yida_delivery_ledger GROUP BY status ORDER BY status`))
            .map(r => {
              if (!['prepared', 'dispatching', 'acknowledged', 'outcome_unknown', 'not_sent', 'reconciled_existing'].includes(r.status)) {
                throw new Error('unknown delivery status')
              }
              return { slot: r.slot, status: r.status, count: r.n, last: r.last }
            })
          if (backupWrittenAt) {
            const [clock] = await rows(sql`SELECT CURRENT_TIMESTAMP >= ${backupWrittenAt}::timestamptz AS ok`)
            yida.backupNotAfterSnapshot = clock.ok === true
            const [after] = await rows(sql`SELECT count(*)::int AS n FROM public.integration_yida_delivery_ledger WHERE created_at >= ${backupWrittenAt}::timestamptz OR updated_at >= ${backupWrittenAt}::timestamptz`)
            yida.deliveryRowsTouchedSinceBackup = after.n
          }
        } else yida.deliveries = 'table missing'
        out.yida = yida
      } finally {
        await sql`ROLLBACK`.execute(session)
      }
    })
    emit({ ok: true, ...out })
  } finally {
    await db.destroy().catch(() => {})
  }
}

main().then(() => 0, () => {
  emit({ ok: false, reason: 'database check failed' })
  return 1
}).then(code => process.stdout.write('', () => process.exit(code)))
