# scratch only: roles-4.py <name>, run at the root of the checkout: takes one check of the role catalogue, or the order of a new account, away
import sys
S = 'packages/core-backend/src/'
def edit(p, a, b, n=1):
    s = open(S + p).read(); assert s.count(a) == n, (a, s.count(a)); open(S + p, 'w').write(s.replace(a, b))
R, U, H = 'routes/roles.ts', 'routes/admin-users.ts', 'org/role-home-org.ts'
LOCKED = "await isRoleOfOthers((sql, params) => client.query(sql, params), orgId, id)"
C = {
    'list-all': lambda: edit(R, "const fenced = isMultiOrgStrict()\n", "const fenced = isMultiOrgStrict() && !await readsAsPlatformActorAuthority(pool, req.user?.id?.toString(), { requireLiveRbacAdmin: true })\n"),
    'list-as-member': lambda: edit(R, 'isAdminRole: fenced && await', 'isAdminRole: fenced && false && await'),
    'post-before': lambda: edit(R, 'if (!await isRoleIdOpen(onPool, orgId, id)) throw roleIdReserved()', 'if (pool === null && !await isRoleIdOpen(onPool, orgId, id)) throw roleIdReserved()'),
    'post-locked': lambda: edit(R, f'if ({LOCKED}) throw roleIdReserved()', ''),
    'put-before': lambda: edit(R, 'if (await isRoleOfOthers(onPool, orgId, id)) throw roleNotFound()', ''),
    'put-locked': lambda: edit(R, f'if (!lockedRow || {LOCKED}) throw roleNotFound()', 'if (!lockedRow) throw roleNotFound()'),
    'delete-before': lambda: edit(R, 'const others = await isRoleOfOthers(onPool, orgId, id)', 'const others = false'),
    'delete-locked': lambda: edit(R, f'if ({LOCKED}) return\n', ''),
    'made-id-free': lambda: edit(H, "return !MADE_ROLE_ID.test(roleId) || (await query('SELECT 1 FROM roles WHERE id = $1', [roleId])).rows.length > 0", 'return true'),
    'made-id-never': lambda: edit(H, "return !MADE_ROLE_ID.test(roleId) || (await query('SELECT 1 FROM roles WHERE id = $1', [roleId])).rows.length > 0", 'return !MADE_ROLE_ID.test(roleId)'),
    'others-in-compat': lambda: edit(H, "  if (!isMultiOrgStrict()) return false\n  return (await query('SELECT 1 FROM role_home_org", "  return (await query('SELECT 1 FROM role_home_org"),
    'admin-list': lambda: edit(U, "const ofOrg = isMultiOrgStrict() ? orgRoleCondition({ actingOrgId: actingOrgOf(req) ?? undefined, isAdminRole: true }, 'r.id', params) : ''", "const ofOrg = ''"),
    'members-list': lambda: edit('routes/admin-role-members.ts', "isMultiOrgStrict()\n        ? orgRoleCondition({ actingOrgId: actingOrgOf(req) ?? undefined, isAdminRole: true }, 'r.id', params) : ''", "''"),
    'birth-org-late': lambda: (edit(U, "if (orgId !== undefined && namedOrg && !await isNamedOrgOpen(namedOrg, orgId)) return sendNamedOrgNotFound(res)\n", "\n"),
                               edit(U, "if (!strict && !await isNamedOrgOpen(namedOrg)) return sendNamedOrgNotFound(res)", "if (!await isNamedOrgOpen(namedOrg, strict ? actingOrgId ?? undefined : undefined)) return sendNamedOrgNotFound(res)")),
    'birth-org-unasked': lambda: edit(U, "if (orgId !== undefined && namedOrg && !await isNamedOrgOpen(namedOrg, orgId)) return sendNamedOrgNotFound(res)\n", "\n"),
    'own-unlocked': lambda: edit('admin/admin-user-birth-command.ts', "  await tryOrgLock(tx, firstAdministratorLockKey(context.attendanceOrgId), own)", "  if (!own) await tryOrgLock(tx, firstAdministratorLockKey(context.attendanceOrgId), own)"),
    'own-alone': lambda: edit('admin/admin-user-birth-command.ts', "firstAdministratorLockKey(context.attendanceOrgId), own)", "firstAdministratorLockKey(context.attendanceOrgId))"),
    'elsewhere-shared': lambda: edit('admin/admin-user-birth-command.ts', "firstAdministratorLockKey(context.attendanceOrgId), own)", "firstAdministratorLockKey(context.attendanceOrgId), true)"),
}
for v in sys.argv[1:]: C[v]()
