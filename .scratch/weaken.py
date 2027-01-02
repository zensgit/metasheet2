"""weaken.py <name>|--list|--check|--file <name>: takes one check of the slice out of the product code (run at the root of the
checkout). --check: every change still finds its place, nothing is written. --file: the cases a change is held against."""
import sys
S='packages/core-backend/src/'
AU,AB,RB,PL,RC,SR=S+'routes/admin-users.ts',S+'routes/admin-user-batch.ts',S+'routes/admin-user-recycle.ts',S+'admin/user-batch-plan.ts',S+'admin/user-recycle.ts',S+'auth/session-revocation.ts'
PM,OP,EX=S+'routes/permissions.ts',S+'admin/authorization-operation-service.ts',S+'admin/authorization-exception-compat.ts'
CMD={k:S+'admin/platform-'+v+'-command.ts' for k,v in {'admission':'namespace-admission','several':'namespace-admission-bulk','assign':'role-assign','unassign':'role-unassign'}.items()}
PRE=" || (await keepOwnAccounts(query, orgId, [userId])).length === 0"
IN="        await assertOwnAccounts(client.query, orgId, [userId])\n"
ORG="isMultiOrgStrict() ? requireActingOrg(req, res) : undefined"
def route(head): return lambda t:(t.index(head), (t+'\n  r.').index('\n  r.', t.index(head)+10))
def fn(head, end='\n}\n'): return lambda t:(t.index(head), t.index(end, t.index(head)))
R={k:route(v) for k,v in {
 'status':"  r.patch('/api/admin/users/:userId/status'", 'reset':"  r.post('/api/admin/users/:userId/reset-password'",
 'end-all':"  r.post('/api/admin/users/:userId/revoke-sessions'", 'read':"  r.get('/api/admin/users/:userId/sessions'",
 'end-one':"  r.post('/api/admin/users/:userId/sessions/:sessionId/revoke'"}.items()}
N={k:route(v) for k,v in {
 'profile':"  r.patch('/api/admin/users/:userId/profile'", 'admission':"  r.patch('/api/admin/users/:userId/namespaces/:namespace/admission'",
 'several':"  r.post('/api/admin/users/namespaces/:namespace/admission/bulk'", 'assign':"  r.post('/api/admin/users/:userId/roles/assign'",
 'unassign':"  r.post('/api/admin/users/:userId/roles/unassign'", 'revocations':"  r.get('/api/admin/session-revocations'"}.items()}
Q={k:fn("  r."+m+"('"+p+"'",'\n  })\n') for k,m,p in [('grant','post','/api/permissions/grant'),('revoke','post','/api/permissions/revoke'),('revoke-old','post','/api/permissions/legacy/revoke'),
 ('template','post','/api/admin/permission-templates/apply'),('rights','get','/api/permissions/user/:userId'),('check','post','/api/permissions/check')]}
PURGE,RESCRUB=[fn("  router.post('/api/admin/users/recycle/"+k+"'",'\n  })\n') for k in ('purge','rescrub')]
ALL=lambda t:(0,len(t))
BORN=route("  r.post('/api/admin/users', authenticate")
B1,BN,RD=S+'admin/admin-user-birth-command.ts',S+'admin/admin-user-batch-birth-command.ts',S+'org/readiness.ts'
HB=fn('export async function handleAdminUserBatchCreate')
HERE="    await assertOwnAccounts(tx.query, input.orgId, "
H={k:fn('export async function handleAdminUserBatch'+v) for k,v in {'batch-update':'Update','batch-status':'Disable','batch-delete':'Delete'}.items()}
# name -> (file, part of it, old, new, which occurrence)
M={
 'status-before-wait':(AU,R['status'],IN,'',0), 'status-locked':(AU,R['status'],IN,'',1),
 'reset-before-wait':(AU,R['reset'],PRE,'',0), 'reset-locked':(AU,R['reset'],IN,'',0),
 'end-all-before-wait':(AU,R['end-all'],PRE,'',0), 'end-all-locked':(AU,R['end-all'],"        actingOrgId: orgId,\n",'',0),
 'read':(AU,R['read'],PRE,'',0),
 'end-one-before-wait':(AU,R['end-one'],PRE,'',0), 'end-one-locked':(AU,R['end-one'],"          await assertOwnAccounts(client.query, orgId, [userId])\n",'',0),
 'batch-status-plan':(AB,fn('async function applyStatus'),'await loadOwnUsers(orgId, ids.map((id) => id.trim()).filter(Boolean))','await loadKnownUsers(ids.map((id) => id.trim()).filter(Boolean), [])',0),
 'batch-status-locked':(AB,fn('async function setActive'),"    await assertOwnAccounts(client.query, orgId, [userId])\n",'',0),
 'batch-update-plan':(AB,H['batch-update'],'await loadOwnUsers(orgId, ids, emails)','await loadKnownUsers(ids, emails)',0),
 'batch-update-locked':(AB,fn('async function applyUpdate'),"      await assertOwnAccounts(client.query, orgId, [row.userId])\n",'',0),
 'batch-update-watermark-locked':(AB,fn('async function applyUpdate'),", actingOrgId: orgId }","  }",0),
 'batch-update-says-who':(AB,H['batch-update'],"?? unknownItem(rawItems[row.index], row.index)","?? { index: row.index, ok: false, email: row.email, userId: row.userId, code: 'USER_NOT_FOUND', message: '找不到该用户' }",0),
 'batch-delete-plan':(AB,H['batch-delete'],'await loadOwnUsers(orgId, ids.map((id) => id.trim()).filter(Boolean))','await loadKnownUsers(ids.map((id) => id.trim()).filter(Boolean), [])',0),
 'move-locked':(RC,fn('export async function applyRecycleMove'),"  await refuseOutsideOrg(client, input)\n",'',0),
 'move-refusal-audited':(RC,fn('export async function moveUsersToRecycleBin'),"        results.push(item(row.index, row.userId, null, false, 'USER_NOT_FOUND', '找不到该用户'))\n","        results.push(item(row.index, row.userId, null, false, 'USER_NOT_FOUND', '找不到该用户'))\n        await auditRecycle(input.actorId, 'user', 'delete', row.userId, { outcome: 'USER_NOT_FOUND' })\n",0),
 'restore-before-wait':(RC,fn('export async function applyRecycleRestore'),"  await refuseOutsideOrg(client, input)\n",'',0),
 'restore-locked':(RC,fn('export async function applyRecycleRestore'),"  await refuseOutsideOrg(client, input)\n",'',1),
 'refusal-as-failure':(SR,fn('export async function sessionWatermarkOutcome'),"    if (error instanceof GrantTargetOutsideOrgError) throw error\n",'',0),
 # --- the second batch
 'profile-before-wait':(AU,N['profile'],PRE,'',0), 'profile-locked':(AU,N['profile'],"          await assertOwnAccounts(client.query, orgId, [userId])\n",'',0),
 'profile-without-lock':(AU,N['profile'],"if (hasMobile || orgId !== undefined) {","if (hasMobile) {",0),
 'admission-before-wait':(AU,N['admission'],PRE,'',0), 'assign-before-wait':(AU,N['assign'],PRE,'',0), 'unassign-before-wait':(AU,N['unassign'],PRE,'',0),
 'several-before-wait':(AU,N['several'],"await keepOwnAccounts(query, orgId, existingResult.rows.map((row) => row.id).filter(Boolean))","existingResult.rows.map((row) => row.id).filter(Boolean)",0),
 'several-refusal-in-other-words':(AU,N['several'],"if (error instanceof GrantTargetOutsideOrgError) {","if (error instanceof GrantTargetOutsideOrgError && !orgId) {",0),
 'admission-locked':(CMD['admission'],ALL,HERE+"[userId])\n",'',0), 'several-locked':(CMD['several'],ALL,HERE+"requestedTargets)\n",'',0),
 'assign-locked':(CMD['assign'],ALL,HERE+"[context.userId])\n",'',0), 'unassign-locked':(CMD['unassign'],ALL,HERE+"[context.userId])\n",'',0),
 'revocations-of-everybody':(AU,N['revocations'],"        where.push(ownAccountSql('target', `$${values.length}::text`))\n",'',0),
 'revocations-by-strangers':(AU,N['revocations'],"        actorOfOrg = ` AND ${ownAccountSql('actor', `$${values.length}::text`)}`\n",'',0),
 'purge-before-wait':(RC,fn('export async function applyRecyclePurge'),"  await refuseOutsideOrg(client, input)\n",'',0),
 'purge-locked':(RC,fn('export async function applyRecyclePurge'),"  await refuseOutsideOrg(client, input)\n",'',1),
 'purge-by-request':(RB,PURGE,", actingOrgId: orgId",'',0), 'rescrub-by-request':(RB,RESCRUB,", actingOrgId: orgId",'',0),
 'rescrub-before-wait':(RC,fn('export async function applyRecycleRescrub'),"  await refuseOutsideOrg(client, input)\n",'',0),
 'rescrub-locked':(RC,fn('export async function applyRecycleRescrub'),"  await refuseOutsideOrg(client, input)\n",'',1),
 'rescrub-refusal-without-receipt':(RC,fn('export async function rescrubPurgedUsers'),"return transaction((client) => nobodyToRescrub(client, named))","return item(row.index, row.userId, null, false, 'USER_NOT_FOUND', '找不到该用户')",0),
 'codes-before-wait':(PM,fn('async function refuseOutsideOrg'),"  await assertOwnAccounts(onPool, orgId, [userId])",'',0),
 'codes-who-may-ask-first':(PM,fn('async function refuseOutsideOrg'),"  if (!await readsAsPlatformActorAuthority({ query: onPool }, actorId, { requireLiveRbacAdmin: true })) throw new PlatformActorAuthorityLost()\n",'',0),
 'codes-locked':(EX,ALL,HERE+"[userId])\n",'',0),
 'codes-refusal-in-other-words':(PM,fn('function sendExceptionWriteError'),"  if (error instanceof GrantTargetOutsideOrgError) return sendExceptionWriteError(res, new AccessGraphUserUnavailableError('NOT_FOUND'))\n",'',0),
 'rights-of-everybody':(PM,Q['rights'],"        await assertOwnAccounts(onPool, orgId, [userId])\n",'',0),
 'check-of-everybody':(PM,Q['check'],"known && await userHasPermission","await userHasPermission",0),
 'operation-decision':(OP,ALL,"if (delegated || isPlatformActor(snapshot, actorId)) {","if (delegated) {",0),
 'operation-before-locks':(OP,ALL,"      await assertOwnAccounts(read, orgId, [actual.targetUserId])\n",'',0),
 'operation-who-may-ask-first':(OP,ALL,"      await readActorOnly(read, actorId)\n",'',0),
 **{'no-org-'+k:(AU,v,ORG,'undefined as string | undefined | null',0) for k,v in N.items()},
 **{'no-org-'+k:(PM,v,ORG,'undefined as string | undefined | null',0) for k,v in Q.items() if k!='check'},
 'no-org-check':(PM,Q['check'],"requireActingOrg(req, res) : undefined","('' as string | null) : undefined",0),
 'no-org-purge':(RB,PURGE,ORG,'undefined as string | undefined | null',0), 'no-org-rescrub':(RB,RESCRUB,ORG,'undefined as string | undefined | null',0),
 **{'no-org-'+k:(AU,v,ORG,'undefined as string | undefined | null',0) for k,v in R.items()},
 **{'no-org-'+k:(AB,v,ORG,'undefined as string | undefined | null',0) for k,v in H.items()},
 'no-org-restore':(RB,fn("  router.post('/api/admin/users/recycle/restore'",'\n  })\n'),ORG,'undefined as string | undefined | null',0),
}
# --- the third batch: a new account is at home from the start
THIRD={
 'born-alone-nowhere':(AU,BORN," || strict","",0),
 'born-alone-steered':(AU,BORN,"strict || readAttendanceSessionOrgEnforceFlagV1()","readAttendanceSessionOrgEnforceFlagV1()",0),
 'born-alone-by-the-command':(B1,ALL,"  if (!(input.attendanceOrgId && input.actingOrgId) && isMultiOrgStrict()) invalid('birth_home_org')\n","",0),
 'born-alone-role-of-others':(B1,ALL,"        homeOrgId: context.attendanceOrgId ?? undefined,\n","",0),
 'born-elsewhere-refused-as-conflict':(AU,BORN,"(cleanAttendanceGroupId || cleanDefaultShiftId) && attendanceOrgId !==","attendanceOrgId !==",0),
 'born-elsewhere-audited-here':(AU,BORN,"const madeElsewhere = strict && attendanceOrgId !== actingOrgId","const madeElsewhere = false",0),
 'born-here-audited-elsewhere':(AU,BORN,"const madeElsewhere = strict && attendanceOrgId !== actingOrgId","const madeElsewhere = strict",0),
 'born-in-batch-no-org':(AB,HB,ORG,'undefined as string | undefined | null',0),
 'born-in-batch-by-the-command':(BN,ALL,"  if (!orgId && isMultiOrgStrict()) invalidContext()\n","",0),
 'born-in-batch-nowhere':(BN,ALL,"    if (context.orgId) {\n","    if (context.orgId && context.orgId === '') {\n",0),
 'born-in-batch-role-before-home':(BN,ALL,"        homeOrgId: context.orgId,\n","",0),
 'born-in-batch-other-words':(AB,fn('async function createOne'),"orgId && code === 'ROLE_NOT_FOUND' ? '角色不存在' : '创建失败'","'创建失败'",0),
 'counted-not-by-account-row':(RD,ALL,"u.role = 'admin'\n     OR ","",0),
 'counted-not-by-every-role':(RD,ALL,"EXISTS (SELECT 1 FROM user_roles held WHERE held.user_id = u.id) OR ","",0),
 'counted-by-role-only':(RD,ALL," OR mo.mo_user_holds_grants(u.id)","",0),
 'counted-when-purged':(RD,ALL,"u.purged_at IS NULL AND ","",0),
 'counted-with-a-home':(RD,ALL," AND NOT EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = u.id))\n  SELECT",")\n  SELECT",0),
}
M.update(THIRD)
# --- the fourth batch: another organization is named for its first administrator only
OA,OM=S+'org/org-administrators.ts',S+'org/org-membership.ts'
ASK="  if (await hasAdministratorInUse((sql, params) => tx.query(sql, params), context.attendanceOrgId)) throw new OrgAdministersItselfError()\n"
KEY="  await tryOrgLock(tx, firstAdministratorLockKey(context.attendanceOrgId))\n"
FOURTH={
 'elsewhere-before-wait':(AU,BORN," || administersItself","",0),
 'elsewhere-locked':(B1,ALL,"    await admitOtherOrg(tx, context)\n","",0),
 'elsewhere-without-lock':(B1,ALL,KEY,"",0),
 'elsewhere-asked-before-the-lock':(B1,ALL,KEY+ASK,ASK+KEY,0),
 'elsewhere-refusal-in-other-words':(AU,BORN,"      if (error instanceof OrgAdministersItselfError) return sendNamedOrgNotFound(res)\n","",0),
 'elsewhere-without-saying-who-acts':(B1,ALL,"!(input.attendanceOrgId && input.actingOrgId)","!input.attendanceOrgId",0),
 'own-closed-by-the-route':(AU,BORN,"strict && named !== actingOrgId && await","strict && await",0),
 'own-closed-by-the-command':(B1,ALL," || context.attendanceOrgId === context.actingOrgId","",0),
 'compatible-closed-by-the-route':(AU,BORN,"strict && named !== actingOrgId && await","named !== actingOrgId && await",0),
 'compatible-closed-by-the-command':(AU,BORN,"strict ? actingOrgOf(req) : null","actingOrgOf(req)",0),
 'audited-by-the-platform-only':(AU,BORN,"[null, attendanceOrgId]","[null]",0),
 'audited-by-the-organization-only':(AU,BORN,"[null, attendanceOrgId]","[attendanceOrgId]",0),
 'audited-without-who-acted':(AU,BORN,"{ orgId: attendanceOrgId, actingOrgId }","{ orgId: attendanceOrgId }",0),
 'in-use-not-by-account-row':(OA,ALL,"(u.role = 'admin'\n       OR ","(",0),
 'in-use-not-by-codes-of-the-row':(OA,ALL,"       OR to_jsonb(u.permissions) ?| ARRAY['*:*', 'admin:all']\n","",0),
 'in-use-not-by-assigned-role':(OA,ALL,"       OR EXISTS (SELECT 1 FROM user_roles held WHERE held.user_id = u.id AND held.role_id = 'admin')\n","",0),
 'in-use-not-by-given-code':(OA,ALL,"       OR EXISTS (SELECT 1 FROM user_permissions held WHERE held.user_id = u.id AND held.permission_code IN ('*:*', 'admin:all'))\n","",0),
 'in-use-not-by-code-of-a-role':(OA,ALL,"\n       OR EXISTS (SELECT 1 FROM user_roles held JOIN role_permissions gives ON gives.role_id = held.role_id\n                   WHERE held.user_id = u.id AND gives.permission_code IN ('*:*', 'admin:all')))",")",0),
 'in-use-by-anybody':(OA,ALL,"       AND ${ADMITTED} LIMIT 1","       LIMIT 1",0),
 'in-use-anywhere':(OA,ALL,"uo.org_id = $1 AND","$1::text IS NOT NULL AND",0),
 'in-use-outside-the-home':(OA,ALL," AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}","",0),
 'in-use-at-home-only':(OA,ALL,"${membershipAtHomeSql('uo.user_id', 'uo.org_id')}","EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = uo.user_id AND h.org_id = uo.org_id)",0),
 'in-use-after-leaving':(OM,ALL,"WHERE uo.is_active = true AND u.is_active = true\n       AND (to_jsonb","WHERE u.is_active = true\n       AND (to_jsonb",0),
 'in-use-when-switched-off':(OM,ALL,"WHERE uo.is_active = true AND u.is_active = true\n       AND (to_jsonb","WHERE uo.is_active = true\n       AND (to_jsonb",0),
 'in-use-when-deleted':(OM,ALL,"AND (to_jsonb(u) ->> 'deleted_at') IS NULL AND (to_jsonb(u) ->> 'purged_at') IS NULL\n","\n",0),
 'in-use-while-waiting':(OM,ALL,"       AND u.activation_status = 'activated'\n","",0),
}
M.update(FOURTH)
if sys.argv[1]=='--fourth': print('\n'.join(FOURTH)); sys.exit()
if sys.argv[1]=='--third': print('\n'.join(THIRD)); sys.exit()
if sys.argv[1]=='--list': print('\n'.join(M)); sys.exit()
if sys.argv[1]=='--file': print('tests/integration/'+('org-grant-writers' if sys.argv[2].startswith('operation-') else 'admin-account-own-org')+'.db.test.ts'); sys.exit()
def weakened(name):
    path,part,old,new,nth=M[name]
    t=open(path).read(); a,z=part(t); b=t[a:z]; i=-1
    for _ in range(nth+1):
        i=b.index(old,i+1)
    return path,t[:a]+b[:i]+new+b[i+len(old):]+t[z:]
if sys.argv[1]=='--check':
    bad=0
    for name in M:
        try: weakened(name)
        except ValueError: bad+=1; print('NO PLACE FOR',name)
    print(len(M),'changes,',bad,'without a place'); sys.exit(bad>0)
path,t=weakened(sys.argv[1])
open(path,'w').write(t)
