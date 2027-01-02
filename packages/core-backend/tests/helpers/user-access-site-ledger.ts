/**
 * Ledger of every source file that locks or writes a `users` row, writes the session watermark,
 * writes another table of user authorization facts (membership, direct grants, admission, role
 * content and the rest of `USER_AUTHORIZATION_FACT_TABLES`) or calls a helper that does, or calls a
 * user lock helper, with the per-kind site counts that `user-access-site-scan.ts` finds.
 *
 * The guard requires the scan and this ledger to be equal in both directions, so a new or removed
 * site, or a new file, fails until it is registered here with its state.
 *
 * States:
 * - `module`: the lock module. `row-helper`: the shared row-lock helper.
 * - `declares`: at least one transaction of the file declares its users before any other lock; the
 *   note names what is and what is not declared.
 * - `module-entry`: the file enters through the row entries of the lock module.
 * - `inside-complete-set`: the file opens no transaction for its sites. They are reached only from
 *   a transaction, opened elsewhere, that declared its users as a complete set, and each of them
 *   asks first whether its user is in that set. The note names the caller.
 * - `writer-unverified`, `reader-unverified`: the file has no declaration of its own, and it has not
 *   been established that every transaction reaching its sites declares first. These are open work,
 *   not exclusions.
 * - `migration`, `ops-script`, `plugin`, `test-config`: outside the application transactions
 *   handled so far; none of them declares.
 *
 * This is a population ledger. It records where the sites are, not the lock order of each entry.
 */
import type { UserAccessSiteCounts } from './user-access-site-scan'

export type UserAccessProtocolState =
  | 'module' | 'row-helper' | 'declares' | 'module-entry' | 'inside-complete-set'
  | 'writer-unverified' | 'reader-unverified'
  | 'migration' | 'ops-script' | 'synthetic-disposable' | 'plugin' | 'test-config'

/**
 * `ops-script`: a script that takes its database from the environment. It is outside the protocol
 * and is not run against a database where the protocol is, or is about to be, in force.
 * `synthetic-disposable`: a script that can only reach a database it builds itself and throws away.
 * It is excluded by the source lines that make this so: every anchor must still be in the file.
 */
export type UserAccessLedgerEntry = Readonly<{ sites: UserAccessSiteCounts; state: UserAccessProtocolState; note?: string; anchors?: readonly string[] }>

export const USER_ACCESS_SITE_LEDGER: Readonly<Record<string, UserAccessLedgerEntry>> = Object.freeze({
  'packages/core-backend/migrations/054_create_users_table.sql': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/scripts/cleanup-attendance-test-users.mjs': { sites: { write: 1 }, state: 'ops-script' },
  'packages/core-backend/scripts/dingtalk-corp-backfill.ts': { sites: { rowLock: 1, factWrite: 1, declaration: 1 }, state: 'declares', note: 'declares every user of the reviewed plan exclusive before the identity maintenance lock, the table locks and the user rows' },
  'packages/core-backend/scripts/seed-rbac.ts': { sites: { write: 1, factWrite: 2 }, state: 'ops-script' },
  'packages/core-backend/scripts/verify-recovery-archive-server.mts': { sites: { write: 1 }, state: 'ops-script' },
  'packages/core-backend/scripts/verify-recovery-local-startup.mts': { sites: { write: 1 }, state: 'ops-script' },
  'packages/core-backend/scripts/verify-recovery-manual-checkpoint.mts': {
    sites: { write: 26 },
    state: 'synthetic-disposable',
    note: 'Runs only in test mode against a loopback server on a non-default port whose data directory it checks, and creates the database it writes to.',
    anchors: [
      "assert.equal(process.env.NODE_ENV, 'test', 'SYNTHETIC_TEST_MODE_REQUIRED')",
      "assert.equal(adminUrl.hostname, '127.0.0.1')",
      "assert.equal(adminUrl.username, 'tm_manual')",
      "assert.ok(Number(adminUrl.port) >= 1024 && !['5432', '5433', '5435'].includes(adminUrl.port))",
      "assert.equal(dirname(dirname(pgdata)), await realpath(tmpdir()))",
      "const database = `tm_manual_checkpoint_${randomUUID().replaceAll('-', '')}`",
      "assert.equal(await realpath((await admin.query('SHOW data_directory')).rows[0].data_directory), pgdata)",
      'await admin.query(`CREATE DATABASE "${database}"`)',
    ],
  },
  'packages/core-backend/scripts/verify-timemachine-browser.mts': { sites: { write: 2, factWrite: 1 }, state: 'ops-script' },
  'packages/core-backend/scripts/verify-timemachine-workbench.mts': { sites: { write: 2, factWrite: 1 }, state: 'ops-script' },
  'packages/core-backend/src/admin/admin-user-batch-birth-command.ts': { sites: { factWrite: 1, factHelper: 2 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/admin-user-birth-command.ts': { sites: { factWrite: 2, factHelper: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/attendance-role-commands.ts': { sites: { factHelper: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/attendance-role-target-read.ts': { sites: { rowLock: 2 }, state: 'reader-unverified' },
  'packages/core-backend/src/admin/authorization-exception-compat.ts': { sites: { factHelper: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/authorization-exception-write.ts': { sites: { factWrite: 2, factHelper: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/authorization-operation-service.ts': { sites: { factHelper: 6 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/delegated-scope-activation.ts': { sites: { factWrite: 2 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/delegated-scope-commands.ts': { sites: { factWrite: 8 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/legacy-admin-profile.ts': { sites: { write: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/legacy-permission-revoke.ts': { sites: { write: 2 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/platform-actor-authority.ts': { sites: { lockHelper: 2 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/platform-namespace-admission-bulk-command.ts': { sites: { factHelper: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/platform-namespace-admission-command.ts': { sites: { factHelper: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/platform-role-assign-command.ts': { sites: { factHelper: 2 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/platform-role-unassign-command.ts': { sites: { factHelper: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/role-delegation-namespace-admission-command.ts': { sites: { factHelper: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/admin/user-recycle.ts': { sites: { rowLock: 4, write: 4, factWrite: 5, factHelper: 2, lockHelper: 4, declaration: 4 }, state: 'declares', note: 'Declared: move to the recycle bin, restore, purge and rescrub, each as the first lock of its transaction.' },
  'packages/core-backend/src/attendance/attendance-business-trip-locks.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/attendance/attendance-multitable-cleaning-authority.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/attendance/attendance-timezone-legacy-repair.ts': { sites: { rowLock: 2 }, state: 'reader-unverified' },
  'packages/core-backend/src/attendance/w4c0-operation-registry.ts': { sites: { tableLock: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/attendance/w4c3a-legacy-plan-group-effects.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/attendance/w4c3a-legacy-plan-preconditions.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/attendance/w4c3b-central-approval-hooks.ts': { sites: { rowLock: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/auth/AuthService.ts': { sites: { rowLock: 2, write: 2, factWrite: 1, factHelper: 1, lockHelper: 1 }, state: 'module-entry', note: 'Session renewal enters through the single-user reader entry. The last sign-in time write is outside any declared transaction.' },
  'packages/core-backend/src/auth/admin-dingtalk-grants.ts': { sites: { factWrite: 1 }, state: 'writer-unverified', note: 'The external sign-in grant upsert receives a transaction from the administrator single or bulk grant switch, or the directory member grant. The helper has no declaration of its own.' },
  'packages/core-backend/src/auth/account-locale.ts': { sites: { lockHelper: 1 }, state: 'module-entry', note: 'A preference change locks its own account through the shared reader entry before writing the preference.' },
  'packages/core-backend/src/auth/admin-grant-browser-context.ts': { sites: { rowLock: 2 }, state: 'writer-unverified' },
  'packages/core-backend/src/auth/admin-grant-local-credential.ts': { sites: { rowLock: 2, write: 1, declaration: 1 }, state: 'declares', note: 'Declared: the required password change with provenance, after the settings of its transaction and before its first lock.' },
  'packages/core-backend/src/auth/admin-grant-target-ceremony.ts': { sites: { watermarkWrite: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/auth/dingtalk-identity-repair.ts': { sites: { tableLock: 1, rowLock: 1, write: 2, watermarkWrite: 1, factWrite: 3, declaration: 1 }, state: 'declares', note: 'Declared: the target and every acting administrator, in the one lock entry of the three repair writers: keys, then the identity maintenance lock, then the table fences, then the rows of the same users.' },
  'packages/core-backend/src/auth/dingtalk-legacy-resource-scope.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/auth/dingtalk-oauth.ts': { sites: { write: 1, factWrite: 8, lockHelper: 5, declaration: 6 }, state: 'declares', note: 'Declared: grant insert, identity upsert in its own transaction, provisioning of a new account under an id chosen before the transaction, openId enrichment, bind and unbind; each before its first lock.' },
  'packages/core-backend/src/auth/invite-accept-writes.ts': { sites: { write: 1, lockHelper: 1, declaration: 1 }, state: 'declares', note: 'Declared: invite acceptance.' },
  'packages/core-backend/src/auth/security-action-proof.ts': { sites: { rowLock: 1, lockHelper: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/auth/session-registry.ts': { sites: { rowLock: 1, factWrite: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/auth/session-revocation.ts': { sites: { watermarkWrite: 1, declaration: 1 }, state: 'declares', note: 'Declared: the watermark write, in a transaction of its own.' },
  'packages/core-backend/src/auth/strict-credential-chain.ts': { sites: { rowLock: 1, watermarkWrite: 1, factWrite: 1 }, state: 'writer-unverified', note: 'Opens no transaction of its own. Its row lock and its watermark writes ask first whether their users are in the set of a caller that declared a complete set; a caller that declared one user only is not held here.' },
  'packages/core-backend/src/auth/strict-dingtalk-entry.ts': { sites: { factWrite: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/auth/user-access-lock.ts': { sites: { rowLock: 1 }, state: 'module', note: 'The lock module: the only source of the gate and user key statements.' },
  'packages/core-backend/src/auth/user-activate.ts': { sites: { write: 1, factWrite: 2, lockHelper: 1, declaration: 1 }, state: 'declares', note: 'Declared: pending-user activation.' },
  'packages/core-backend/src/db/migrations/20250924190000_create_rbac_tables.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260114110000_create_user_orgs_table.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260117090000_add_attendance_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260208100000_create_roles_table.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260318110000_add_multitable_bases_and_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260320150000_add_spreadsheet_permissions_and_cell_versions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260320163000_add_comment_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260323133000_harden_user_external_identities.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260324143000_create_user_external_auth_grants.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260406113000_add_multitable_share_permission.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260411120000_create_user_namespace_admissions.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260418170000_allow_no_email_users_and_add_username.ts': { sites: { write: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260515130000_add_jump_action_to_approval_records.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260630090000_add_approvals_analytics_permission.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260702110000_add_approval_reassign_and_admin_scopes.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260721150000_backfill_user_orgs_from_directory_links.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260723140000_add_users_activation_status_and_local_password_set.ts': { sites: { write: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260723140000_create_attendance_calculation_group_memberships.ts': { sites: { rowLock: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260725130000_expand_directory_identity_corp_scope.ts': { sites: { factWrite: 3 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260823040000_recovery09_prepare_legacy_default_org.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260823050000_provision_zero_membership_active_users.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260823149900_recovery09_close_approval_org_gap.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260824121000_add_elearning_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260826140000_add_elearning_role_templates.ts': { sites: { factWrite: 3 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260830100000_add_stock_prep_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260830160000_add_multitable_manage_schema_permission.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260915121000_add_multitable_submit_approval_permission.ts': { sites: { factWrite: 5 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260920130000_add_approval_product_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260926120100_add_task_permissions.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20260927120000_update_stock_prep_admin_permission_description.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261008120000_add_stock_prep_pull_permission.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261009120000_update_stock_prep_admin_permission_description_project_sheets.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261010120000_add_approval_write_act_template_manage_permissions.ts': { sites: { factWrite: 2 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261010124500_seed_stock_prep_role_templates.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261012090000_rename_stock_prep_frontline_display_name.ts': { sites: { factWrite: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261012100000_create_attendance_timezone_policy.ts': { sites: { rowLock: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261031120000_add_users_recycle_bin.ts': { sites: { write: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261102150000_dingtalk_login_repairs.ts': { sites: { rowLock: 3 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261118090000_admin_grant_actor_inputs.ts': { sites: { rowLock: 1 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261209210000_attendance_roster_edit.ts': { sites: { factWrite: 4 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261223220000_org_home_organization.ts': { sites: { factWrite: 3 }, state: 'migration' },
  'packages/core-backend/src/db/migrations/zzzz20261228090000_add_yida_owner_permission.ts': { sites: { factWrite: 2 }, state: 'migration' },
  'packages/core-backend/src/directory/access-graph-mutex.ts': { sites: { rowLock: 1, write: 1, lockHelper: 1, declaration: 1 }, state: 'row-helper', note: 'Row locks and generation writes for callers that have declared the same users at their own entry.' },
  'packages/core-backend/src/directory/connection-disable.ts': { sites: { factWrite: 1 }, state: 'writer-unverified', note: 'Updates directory_integrations config, sync_enabled and updated_at under the source freeze lock.' },
  'packages/core-backend/src/directory/org-directory-sources.ts': { sites: { factWrite: 1 }, state: 'writer-unverified', note: 'MO-A1b discard: deletes the directory_integrations rows of one never-synced directory source, in the command transaction, after the connections, their runs and the source are locked and every referencing row is counted (none may exist). Touches no users row.' },
  'packages/core-backend/src/directory/controlled-handover.ts': { sites: { rowLock: 1, tableLock: 1, factWrite: 4, lockHelper: 1, declaration: 2 }, state: 'declares', note: 'Declared, as a complete set: apply and finish of a handover. The users linked to an account of either integration, and the operator, are read before the transaction, held against the capacity limit, declared after the settings of the transaction and before the identity maintenance lock, and asked for again before their rows are locked. Not declared: the preview, which locks nothing.' },
  'packages/core-backend/src/directory/deprovision-evidence-api.ts': { sites: { rowLock: 1, write: 3, factWrite: 4, lockHelper: 1, declaration: 2 }, state: 'declares', note: 'Declared: restore and compensation of a deprovision event. The owner of the event, which never changes, is read before the transaction and declared as its first lock.' },
  'packages/core-backend/src/directory/deprovision-ledger.ts': { sites: { rowLock: 1, write: 2, factWrite: 3 }, state: 'inside-complete-set', note: 'Reached only from the synchronization transaction of directory-sync.ts, through applyDirectoryDeprovisionCandidate. The candidate is asked for before its row is locked.' },
  'packages/core-backend/src/directory/directory-sync.ts': { sites: { rowLock: 1, write: 1, factWrite: 22, factHelper: 1, lockHelper: 4, declaration: 4 }, state: 'declares', note: 'Declared: bind (target and prior holder), admission of a new account (prior holder; the admitted user is created inside the transaction) and unbind (holder read before the transaction and checked again inside it). Declared as a complete set: the synchronization transaction. Its local users are read before the transaction, held against the capacity limit, and declared ahead of the source freeze lock; a transaction that meets a user outside the set is rolled back and the run is planned once more.' },
  'packages/core-backend/src/directory/local-directory-org.ts': { sites: { factWrite: 5, lockHelper: 2, declaration: 1 }, state: 'declares', note: 'Declared: creation of a local account (the user is given) and archive of one (the linked user is read before the transaction and checked again inside it), in the transaction wrapper, before the anchor work. The local account of a restored membership is written in the transaction of deprovision-evidence-api.ts, which declared the same user.' },
  'packages/core-backend/src/directory/local-member-profile.ts': { sites: { factWrite: 2, lockHelper: 1, declaration: 1 }, state: 'declares', note: 'The operator and target are declared before locking an existing integration or either user. Only a directory profile and its non-authoritative link are created.' },
  'packages/core-backend/src/directory/member-comparison.ts': { sites: { declaration: 1, lockHelper: 1, factHelper: 1 }, state: 'declares', note: 'Each selected grant declares and locks its current local holder before rechecking the directory binding and updating the grant. Creating a linked account delegates to single-member intake and normal directory admission.' },
  'packages/core-backend/src/directory/single-member-intake.ts': { sites: { factWrite: 1 }, state: 'writer-unverified', note: 'Upserts the selected directory_accounts row after checking existing bindings and identity ownership. The intake transaction has no user-access declaration.' },
  'packages/core-backend/src/integration/automation-live-authority.ts': {
    sites: { rowLock: 2 }, state: 'reader-unverified',
    note: 'YiDa activity reads share the same locked actor and platform-admin verdict. Display-name lookups do not lock users or authorize writes.',
  },
  'packages/core-backend/src/integration/automation-run-authority.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/integration/automation-synthetic-preview.ts': { sites: { rowLock: 2 }, state: 'reader-unverified' },
  'packages/core-backend/src/integrations/dingtalk/approval-card-config.ts': { sites: { factWrite: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/integrations/dingtalk/work-notification-settings.ts': { sites: { factWrite: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/multitable/api-token-service.ts': { sites: { lockHelper: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/multitable/batch-push-service.ts': {
    sites: { rowLock: 1 },
    state: 'reader-unverified',
    note: 'checkOwners takes a shared lock on active assignees in ID order during batch submission. It does not write user facts.',
  },
  'packages/core-backend/src/multitable/batch-workflow-links.ts': {
    sites: { rowLock: 1 },
    state: 'reader-unverified',
    note: 'During batch submission, assertPostTargets takes shared locks on active assignees and their organization memberships in user ID order. It does not write user facts.',
  },
  'packages/core-backend/src/rbac/authorization-input-lock.ts': { sites: { write: 1, lockHelper: 2, declaration: 1 }, state: 'declares', note: 'Declared: every transaction this module opens, ahead of the world lock: the targets of the plan exclusive, the users named only as witnesses shared. Not declared: a transaction it joins (its owner declares), and users added later in the same transaction through the token.' },
  'packages/core-backend/src/rbac/namespace-admission.ts': { sites: { factWrite: 3 }, state: 'writer-unverified' },
  // The version-row module of the other line. Its two
  // row locks are the admission holder reading the account it admits; it writes no user fact.
  'packages/core-backend/src/multitable/authz-version-protocol.ts': { sites: { rowLock: 2 }, state: 'reader-unverified' },
  // One more membership write, the member delete of an ordinary role that is deleted.
  'packages/core-backend/src/rbac/role-assignment.ts': { sites: { factWrite: 6 }, state: 'writer-unverified' },
  'packages/core-backend/src/org/home-org.ts': { sites: { factWrite: 2, lockHelper: 1, declaration: 1 }, state: 'declares', note: 'Declared: the move of a user\'s home organization (MO-A3a); the user is given and declared as the first lock of its transaction.' },
  'packages/core-backend/src/routes/admin-user-batch.ts': { sites: { write: 4, factHelper: 3, lockHelper: 2, declaration: 2 }, state: 'declares', note: 'Declared: batch update and batch status change, one user per transaction.' },
  'packages/core-backend/src/routes/admin-users.ts': { sites: { rowLock: 1, write: 3, factHelper: 7, lockHelper: 2, declaration: 8 }, state: 'declares', note: 'Declared: sending a new invitation (subject exclusive, sender shared, both locked only), single and bulk grant switch, status change (subject exclusive, operator shared), password reset, the end of one session in strict mode, the delegated role change (subject exclusive, operator shared) and the profile update that locks the user row. Not declared: the profile update of one statement, which locks no row first, and the transactions that lock the operator row and write no table of user facts: scope templates, delegation activation, member groups.' },
  'packages/core-backend/src/routes/attendance-admin.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/routes/attendance-roster.ts': { sites: { rowLock: 2, write: 1, declaration: 1 }, state: 'declares', note: 'Department edits declare the operator shared and the target exclusive before reading current permissions and membership.' },
  'packages/core-backend/src/routes/auth.ts': { sites: { rowLock: 1, write: 2, declaration: 2 }, state: 'declares', note: 'Declared: forced password change (exclusive) and the ordinary DingTalk session issue (shared, the account is only read). Not declared: the password sign-in session, registered by one statement of its own, and the last sign-in time write.' },
  'packages/core-backend/src/routes/elearning-assignment-results.ts': {
    sites: { rowLock: 1, declaration: 1 },
    state: 'declares',
    note: 'Results and onboarding declare the actor shared before locking the account, membership and session. Onboarding includes the profile subject or the planned batch owner and learners in that declaration.',
  },
  'packages/core-backend/src/routes/org-profile.ts': { sites: { rowLock: 1 }, state: 'reader-unverified', note: 'The profile update reads the acting user with FOR SHARE before updating the organization profile.' },
  'packages/core-backend/src/routes/roles.ts': { sites: { factWrite: 8, factHelper: 1, declaration: 3 }, state: 'declares', note: 'Declared, each as the first lock of its transaction: create and update (the operator, shared), delete (every member of the role, exclusive, and the operator, shared; the members are read before the transaction, held against the capacity limit together with the operator, and read again under the role row lock).' },
  'packages/core-backend/src/services/AttendanceCalculationGroupMembership.ts': { sites: { rowLock: 1 }, state: 'writer-unverified' },
  'packages/core-backend/src/services/PluginRbacProvisioningService.ts': { sites: { factWrite: 3 }, state: 'writer-unverified' },
  'packages/core-backend/src/services/approval-instance-readability.ts': { sites: { rowLock: 1 }, state: 'reader-unverified', note: 'Bound stock-preparation actions lock the active viewer and their project organization membership FOR SHARE while verifying access.' },
  'packages/core-backend/src/services/approval-record-link-txn-auth.ts': { sites: { rowLock: 2 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-active-member.ts': { sites: { rowLock: 1 }, state: 'reader-unverified', note: 'Gradebook, grade collaboration and daily report sync check the active account and organization membership with FOR SHARE.' },
  'packages/core-backend/src/services/elearning-admin-access.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-analytics-export.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-audience-resolver.ts': { sites: { rowLock: 2 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-batch-assignment.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-certificate-surface.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-credit-adjustment-postgres.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-direct-assignment.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-onboarding-certificates.ts': {
    sites: { declaration: 1 }, state: 'declares',
    note: 'Certificate issuance declares all plan owners and prospective graduates shared before owner checks and the locking graduate query.',
  },
  'packages/core-backend/src/services/elearning-onboarding-followup.ts': {
    sites: { declaration: 1 }, state: 'declares',
    note: 'Follow-ups declare the rule owner and planned learners shared before verifying the owner and rechecking the recipients with row locks.',
  },
  'packages/core-backend/src/services/elearning-onboarding-inbox.ts': {
    sites: { rowLock: 1 }, state: 'reader-unverified',
    note: 'The inbox helper locks active recipient accounts on the supplied assignment transaction. It does not declare users itself.',
  },
  'packages/core-backend/src/services/elearning-onboarding.ts': {
    sites: { declaration: 1 }, state: 'declares',
    note: 'The timer declares the owner and planned learners shared before running a batch. Manual runs and work type changes use the shared declaration in the results session reader.',
  },
  'packages/core-backend/src/services/elearning-question-practice-postgres.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/elearning-training-plan-assignment.ts': { sites: { rowLock: 1 }, state: 'reader-unverified' },
  'packages/core-backend/src/services/stock-prep-model-settings.ts': { sites: { rowLock: 1 }, state: 'reader-unverified', note: 'Model configuration changes verify the active administrator account, role grant and organization membership with FOR SHARE.' },
  'packages/core-backend/src/services/stock-preparation-members.ts': { sites: { factWrite: 5 }, state: 'writer-unverified' },
  'packages/core-backend/vitest.authorization-operation-realdb.config.ts': { sites: { write: 1 }, state: 'test-config', note: 'A build-time source transform used only by a real-database test configuration.' },
  'plugins/plugin-attendance/index.cjs': { sites: { rowLock: 7 }, state: 'plugin' },
  'plugins/plugin-attendance/lib/attendance-business-trip.cjs': { sites: { rowLock: 1 }, state: 'plugin' },
  'plugins/plugin-attendance/lib/attendance-timezone-policy-store.cjs': { sites: { rowLock: 1 }, state: 'plugin' },
  'scripts/attendance/acceptance/acp1b-browser-realdb-fixture.mts': { sites: { write: 1, factWrite: 5 }, state: 'ops-script' },
  'scripts/attendance/acceptance/acp1b-full-app-realdb-fixture.mts': { sites: { write: 3, factWrite: 7 }, state: 'ops-script' },
  'scripts/attendance/acceptance/acp1b-full-app-realdb.mts': { sites: { factWrite: 1 }, state: 'ops-script' },
  'scripts/ops/attendance-onprem-bootstrap-admin.sh': { sites: { write: 1, factWrite: 2 }, state: 'ops-script' },
  'scripts/ops/attendance-staging-window-runner-remote.sh': { sites: { write: 4, factWrite: 5 }, state: 'ops-script' },
  'scripts/ops/create-l1-battery-admin-on-staging.sh': { sites: { write: 1, factWrite: 3 }, state: 'ops-script' },
  'scripts/ops/dingtalk-lifecycle-staging-canary-remote.sh': { sites: { rowLock: 1, write: 2, watermarkWrite: 2, factWrite: 5 }, state: 'ops-script' },
  'scripts/ops/multitable-l1-battery.mjs': { sites: { write: 3, watermarkWrite: 1, factWrite: 17, factHelper: 1 }, state: 'ops-script' },
  'scripts/ops/multitable-onprem-bootstrap-admin.ps1': { sites: { write: 1, factWrite: 2 }, state: 'ops-script' },
  'scripts/ops/qian-cross-system-fixture.mjs': {
    sites: { rowLock: 1, write: 1, factWrite: 8 },
    state: 'ops-script',
    note: 'The runner supplies the loopback test database. The fixture seeds users and grants only in an empty database. The joined users query locks only the selected meta_records row.',
  },
  'scripts/ops/readonly-inventory-20260916/verify/fixture-legacy.sql': { sites: { write: 1, factWrite: 3 }, state: 'ops-script' },
  'scripts/ops/readonly-inventory-20260916/verify/fixture-modern.sql': { sites: { write: 1, factWrite: 3 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-ae4-result-edit-smoke.mjs': { sites: { write: 2, factWrite: 2 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-c5-delivery-smoke.ts': { sites: { write: 2, factWrite: 10 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-dispatch-d5-smoke.mjs': { sites: { write: 2, factWrite: 1 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-makeup-punch-mp6-smoke.mjs': { sites: { write: 2, factWrite: 2 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-manual-missed-punch-reminder-hmr5-smoke.mjs': { sites: { write: 2, factWrite: 4 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-overtime-bank-v18-smoke.mjs': { sites: { write: 2, factWrite: 2 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-report-digest-rd45-smoke.mjs': { sites: { write: 2, factWrite: 7 }, state: 'ops-script' },
  'scripts/ops/staging-attendance-report-sync-a2-smoke.mjs': { sites: { write: 2, factWrite: 2 }, state: 'ops-script' },
  'scripts/ops/staging-tasks-smoke.mjs': { sites: { write: 2, factWrite: 10 }, state: 'ops-script' },
  'scripts/ops/stock-prep-offline-users.mjs': { sites: { tableLock: 1, write: 1, factWrite: 3 }, state: 'ops-script', note: 'The offline installer seeds accounts and grants only after requiring an empty local database.' },
  'scripts/ops/stock-preparation-migrate-legacy-operator-role.mjs': { sites: { factWrite: 8 }, state: 'ops-script' },
})

/**
 * Sites that text discovery cannot attribute to the users relation: table locks whose list comes
 * from a constant, and statements whose table or columns come from a parameter. Each is pinned by
 * a line that must still be present in the file.
 */
export type UserAccessAnchoredSite = Readonly<{
  file: string
  anchor: string
  kind: 'table-lock-from-constant' | 'table-lock-in-migration' | 'dynamic-write' | 'dynamic-lock-excluded'
  note: string
}>

const CORE = 'packages/core-backend/src'

export const USER_ACCESS_ANCHORED_SITES: readonly UserAccessAnchoredSite[] = Object.freeze([
  { file: `${CORE}/admin/authorization-operation-fence.ts`, anchor: 'export const AUTHORIZATION_OPERATION_FENCE_LOCK_SQL = `LOCK TABLE ', kind: 'table-lock-from-constant', note: 'Exclusive table lock over a fixed table list that contains users.' },
  { file: `${CORE}/multitable/recovery-authorization-stability.ts`, anchor: '`LOCK TABLE ${RECOVERY_AUTHORITY_TABLES.join(', kind: 'table-lock-from-constant', note: 'Row-exclusive table lock over a fixed table list that contains users.' },
  { file: `${CORE}/db/migrations/zzzz20261118090000_admin_grant_actor_inputs.ts`, anchor: "LOCK TABLE ${qualified(schemaName, 'users')} IN ACCESS EXCLUSIVE MODE", kind: 'table-lock-in-migration', note: 'Schema change window.' },
  { file: `${CORE}/routes/admin-routes.ts`, anchor: 'let query = db.deleteFrom(table as any) as any;', kind: 'dynamic-write', note: 'The table comes from the request; the accepted list contains users.' },
  { file: `${CORE}/routes/admin-routes.ts`, anchor: 'let query = (db.updateTable(table as any) as any).set(updates);', kind: 'dynamic-write', note: 'The table and the columns come from the request; the accepted list contains users.' },
  { file: `${CORE}/data-adapters/PostgresAdapter.ts`, anchor: 'UPDATE ${this.sanitizeIdentifier(table)}', kind: 'dynamic-write', note: 'The table name is not restricted in source.' },
  { file: `${CORE}/db/migrations/_patterns.ts`, anchor: 'await (db.updateTable(tableName as any) as any)', kind: 'dynamic-write', note: 'The table name is not restricted in source.' },
  { file: 'plugins/plugin-integration-core/lib/db.cjs', anchor: 'name.startsWith(ALLOWED_PREFIX) &&', kind: 'dynamic-lock-excluded', note: 'The dynamic table name is accepted only with a fixed prefix, which users does not have.' },
])

/**
 * Session-level advisory locks. They are outside the transaction of any user declaration, so the
 * lock order admits them only ahead of everything else: a request that may wait is made on a
 * connection that has no open transaction and holds no lock, its wait is bounded, and it is
 * released exactly or the connection is discarded. A request that never waits is not constrained.
 *
 * `idle` and `bound` are lines of the file that show the first two conditions for its waiting
 * request; they must stay present. `runtime` names, for a waiting request, the cases that show a
 * condition while the code runs: `idle`, a connection inside a transaction is refused; `bound`, the
 * wait ends when its bound is reached; `released`, the lock is not held after either outcome;
 * `unknownOutcome`, after an outcome that is not known the connection is discarded. A condition no
 * case shows is left out and named in `notShown`. `ends` says what becomes of the connection after
 * an outcome that is not known: the module discards it itself, or the request is reachable only
 * from a command line entry, and every connection of that process ends with it.
 */
export type SessionLockSite = Readonly<{
  file: string
  waiting?: number
  trying?: number
  /** Present for a waiting site: the statement or assertion showing the connection is idle when the lock is requested. */
  idle?: string
  /** Present for a waiting site: the statement that bounds the wait. */
  bound?: string
  /** Present for a waiting site: the real-database cases, by file and title, that show each condition at run time. */
  runtime?: Readonly<{
    idle?: SessionLockCase
    bound?: SessionLockCase
    released?: SessionLockCase
    unknownOutcome?: SessionLockCase
    notShown?: string
    ends: SessionLockEnd
  }>
}>

export type SessionLockCase = Readonly<{ file: string; title: string }>
export type SessionLockEnd =
  | Readonly<{ how: 'discarded-by-the-module'; shows: string }>
  | Readonly<{ how: 'ends-with-the-process'; reachedThrough: string; onlyCallers: readonly string[]; shows: string }>

const TESTS = 'packages/core-backend/tests/integration'
const UNIT = 'packages/core-backend/tests/unit'

export const SESSION_LOCK_SITES: readonly SessionLockSite[] = Object.freeze([
  { file: 'plugins/plugin-integration-core/lib/stock-preparation-project-delete-activity.cjs', trying: 1 },
  { file: `${CORE}/attendance/coordination/settlement-coordination-statements.ts`, trying: 3 },
  {
    file: `${CORE}/attendance/w4c0-identity.ts`, waiting: 1, idle: 'await assertConnectionIsIdleV1(connection)', bound: `await connection.query("SELECT set_config('lock_timeout', $1, false)", [`,
    runtime: {
      idle: { file: `${TESTS}/attendance-w4c3a-rollout-control.db.test.ts`, title: 'rejects a transition called on a connection that already has an open transaction' },
      bound: { file: `${TESTS}/attendance-w4c5-rollout-transition-tool.db.test.ts`, title: "a concurrent transition in flight refuses with the boundary\\'s own bounded-wait busy code (real two-connection proof)" },
      released: { file: `${TESTS}/attendance-w4c3a-rollout-control.db.test.ts`, title: 'leaves zero session-level advisory locks held after a rejected transition (predicate failure)' },
      notShown: 'No case produces an outcome that is not known. The connection of the request belongs to the command line entry and ends with its process.',
      ends: { how: 'ends-with-the-process', reachedThrough: 'transitionAttendanceCalculationRolloutV1', onlyCallers: ['scripts/ops/attendance-w4c5-rollout-transition.ts'], shows: 'await poolManager.close()' },
    },
  },
  { file: `${CORE}/attendance/w4c0-operation-registry.ts`, trying: 1 },
  {
    file: `${CORE}/attendance/w7-context-source-transition.ts`, waiting: 1, idle: 'await assertConnectionIsIdleV1(connection)', bound: `await connection.query("SELECT set_config('lock_timeout', $1, false)", [`,
    runtime: {
      idle: { file: `${TESTS}/attendance-w7-3-context-source-transition.db.test.ts`, title: 'T-W13 the writer refuses a connection that is already inside a transaction' },
      bound: { file: `${TESTS}/attendance-w7-3-context-source-transition.db.test.ts`, title: 'a holder of the W7 key that never releases makes the writer give up with its busy code at the end of its bounded wait, and the connection is left as it was' },
      released: { file: `${TESTS}/attendance-w7-3-context-source-transition.db.test.ts`, title: 'T-W12 the session lock is held during the transition and RELEASED on both outcomes' },
      notShown: 'No case produces an outcome that is not known. The connection of the request belongs to the command line entry and ends with its process.',
      ends: { how: 'ends-with-the-process', reachedThrough: 'transitionAttendanceW7ContextSourceV1', onlyCallers: ['scripts/ops/attendance-w7-context-source-transition.ts'], shows: 'await poolManager.close()' },
    },
  },
  // The lock is the only statement of a transaction opened for it on a connection borrowed for the attempt.
  { file: `${CORE}/auth/security-action-attempt-admission.ts`, waiting: 1, idle: "await runQuery(owned, 'BEGIN')\n    began = true\n    await runQuery(owned, 'SELECT pg_catalog.pg_advisory_lock(", bound: "`SELECT pg_catalog.set_config('lock_timeout', $1, false), pg_catalog.set_config('statement_timeout', $2, false)`",
    runtime: {
      bound: { file: `${UNIT}/security-action-attempt-admission.test.ts`, title: 'treats a known lock timeout as unavailable without a comparison or a discard' },
      released: { file: `${TESTS}/security-action-attempt-admission.db.test.ts`, title: 'discards the owner when the product unlock returns native false' },
      notShown: 'idle: the module takes the connection and opens the transaction of the request itself, so no caller can hand it a connection inside one. bound: the case named is a unit case, the driver answer is given to it; no real-database case lets the wait run out.',
      unknownOutcome: { file: `${TESTS}/security-action-attempt-admission.db.test.ts`, title: 'withholds the acquisition COMMIT acknowledgement before the latch claim' },
      ends: { how: 'discarded-by-the-module', shows: "owned.client.release(new Error('discard'))" },
    },
  },
])
