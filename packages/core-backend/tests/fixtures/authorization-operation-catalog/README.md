# Measured authorization catalog snapshots

These are losslessly gzipped copies of the PostgreSQL 14.24, 15.19, 16.15 and
17.12 catalog captures from 2026-11-21, after the full migrations at commit
`8b8c5e6de1d6d305d90cb8be374c99b839771be6` (tree `801cc03a`). Each synthetic
database used C collation/ctype and UTF8; PostgreSQL 14 also revoked public
schema CREATE from PUBLIC. Migration and collection both exited successfully.
Only structural metadata was read, in a read-only repeatable-read transaction
with search_path set to pg_catalog, public, pg_temp.

`manifest.json` pins the SHA256 of each decompressed original. Preserve JSON
property order, query section order and row order: the production fence hashes
their JSON serialization. No catalog rows or function bodies were rewritten.

The recorded `inspection` is the old implementation's result, including its
unsupported baseDigest that still contained N78. Tests replay `database` and
`rows` through the current inspector. The independently captured `partitions`
and `digests` describe base, B2 and N78 separately. Removing whole captured
partitions tests historical compatibility; those projections are not separate
live database captures. All four N78 digests are
`ebb4eb31cb35209de3785b867c41c17093032eaf2eccc7ebd3912f56f0b3f515`.

## YiDa stack additions (`stack-additions.json`)

The four captures predate the YiDa stack. Its migrations add D21 (six triggers
on fenced tables, two trigger functions and the `subject_authorization_versions`
table) and the Y6 generated-layout guard function. A database the current fence
supports carries both, so the unit suite replays each capture with these rows
added.

`stack-additions.json` holds exactly those catalog rows and the profile of the
D21 version table. They were read with the production queries on PostgreSQL
14.24 (C collation and ctype, UTF8, public schema CREATE revoked from PUBLIC)
after the full migrations of the stack synced with main `0ae272b52`. Property
order and row order are as returned. The two digests are the constants pinned in
`src/admin/authorization-operation-fence.ts` (`D21_CATALOG_ADDITIONS` and
`YIDA_LAYOUT_CATALOG_ADDITIONS`). The real-database matrix checks the same
constants on PostgreSQL 14 to 17, which is why one measurement serves all four
captures; the rows are not a separate live capture of 15, 16 or 17.

## MO-A1a directory-sources addition (`directory-sources-addition.json`)

Migration `zzzz20261211120100_org_directory_sources` (ADR v5 B.0/B.2) adds to the two fenced directory
tables: five columns (`directory_integrations.source_live`; `directory_sync_runs.source_org_id`,
`source_provider`, `source_tenant_key`, `source_run_live`), three foreign keys to `org_directory_sources`
(`di_source_fk`, `di_source_live_fk`, `dsr_source_live_fk`), seven triggers and the seven `public` trigger
functions they call. Every other function of the slice lives in schema `mo`, outside the profile.

The file holds exactly those catalog rows in production section order (columns, constraints, triggers,
functions; the other sections are empty), read with the production queries on PostgreSQL 14.24 after the
full migrations (no exclusions, C collation and ctype, UTF8, public schema CREATE revoked from PUBLIC), the
way `scripts/ops/permission-authorization-operation-realdb.mjs` builds its databases. The same read on
PostgreSQL 16.15 returned byte-identical rows. Its digest is `DIRECTORY_SOURCES_CATALOG_ADDITIONS` in
`src/admin/authorization-operation-fence.ts`: absent is accepted (an image that runs before the
migration), present must match in full.

## MO-A2a organization-registry addition (`org-registry-addition.json`)

Migration `zzzz20261217100000_org_registry` (ADR v5 B.1) adds to the fenced `directory_integrations`: the foreign
key `di_org_fk` to `orgs`, the registration trigger `di_org_register`, and the `public` trigger function
`mo_org_autoregister` it calls (the same function registers memberships on the unfenced `user_orgs`). Every other
function of the slice lives in schema `mo`, outside the profile.

The file holds exactly those catalog rows in production section order (constraints, triggers, functions; the other
sections are empty), read with the production queries on PostgreSQL 14.24 after the full migrations (no exclusions,
C collation and ctype, UTF8, public schema CREATE revoked from PUBLIC), the way
`scripts/ops/permission-authorization-operation-realdb.mjs` builds its databases. Its digest is
`ORG_REGISTRY_CATALOG_ADDITIONS` in `src/admin/authorization-operation-fence.ts`: absent is accepted (an image that
runs before the migration), present must match in full. It is partitioned apart from the MO-A1a addition, so each
must match its own digest.

## MO-A1a case-fold repair (`directory-sources-case-fold-addition.json`)

Migration `zzzz20261223090000_org_directory_sources_case_fold` (attack round 4) keys a connection to its source by the
case-folded enterprise: it adds two generated columns to `directory_integrations` (`source_provider` = lower(provider),
`source_tenant_key` = lower(corp_id)), re-creates `di_source_fk` and `di_source_live_fk` on them, replaces the bodies
of `public.mo_di_triple_change`, `public.mo_dsr_pin_source` and `public.mo_dsr_source_fixed` (a run's connection is
fixed with its pin), and re-creates the `dsr_pin_source` trigger to fire on `UPDATE OF status` as well as on INSERT
(attack round 5: a run promoted to running by UPDATE is claimed too). `dsr_source_live_fk` is dropped and re-created
with the same definition; the other six triggers and four functions are unchanged. The file holds the resulting addition rows (seven
columns, three foreign keys, seven triggers, seven functions), read the same way as above on PostgreSQL 14.24. Its digest
is the second member of `DIRECTORY_SOURCES_CATALOG_ADDITIONS`; the fence accepts either shape, so an image of either side of
the repair runs against a database on either side, and rejects a half-applied one.

## Member-group organization addition (`member-group-org-addition.json`)

Migration `zzzz20261226150000_org_member_groups` adds to the fenced `platform_member_groups`: the column `org_id`, its
foreign key `pmg_org_fk` to `orgs`, the index `idx_platform_member_groups_org_name`, three triggers and the three
`public` trigger functions they call. The deployment-wide name index stays and belongs to the original profile.

The file holds exactly those nine catalog rows in production section order (columns, constraints, indexes, triggers,
functions; the other sections are empty), read with the production queries on PostgreSQL 14.24 after the full migrations
(no exclusions, C collation and ctype, UTF8, public schema CREATE revoked from PUBLIC). Its digest is
`MEMBER_GROUP_ORG_CATALOG_ADDITIONS` in `src/admin/authorization-operation-fence.ts`: absent is accepted (an image that
runs before the migration), present must match in full. The attribute number of the column is in the file and not in the
digest: a migration that was taken back and run again gives the column another number.

