\set ON_ERROR_STOP 1
begin;
set local session_replication_role=replica;
-- helper names live only in pg_temp
create function pg_temp.ev(ord int, inat text, outat text) returns jsonb language sql as $$
 select jsonb_build_object('schemaVersion',1,'sourceOrdinal',ord,
  'punches', (case when inat is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object('direction','check_in','occurredAt',inat)) end)
          || (case when outat is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object('direction','check_out','occurredAt',outat)) end),
  'fields', jsonb_build_object('userId',jsonb_build_object('present',true,'value','u'||ord),'workDate',jsonb_build_object('present',true,'value','2026-12-01'),
    'timezone',jsonb_build_object('present',false,'value',null),
    'firstInAt',jsonb_build_object('present',inat is not null,'value',inat),'lastOutAt',jsonb_build_object('present',outat is not null,'value',outat),
    'status',jsonb_build_object('present',false,'value',null),'isWorkday',jsonb_build_object('present',true,'value',true)),
  'metrics', jsonb_build_object('workMinutes',jsonb_build_object('present',true,'value',480),'lateMinutes',jsonb_build_object('present',false,'value',null),
    'earlyLeaveMinutes',jsonb_build_object('present',false,'value',null),'leaveMinutes',jsonb_build_object('present',false,'value',null),'overtimeMinutes',jsonb_build_object('present',true,'value',0)),
  'provenance', jsonb_build_object('transport','csv_text','sourceRef','row:'||ord,'artifactSha256',null,'normalizedCsvSha256',repeat('d',64),'convertedSheetName',null)) $$;
create function pg_temp.vec(ns uuid, root uuid, n int) returns jsonb language sql as $$
 select jsonb_agg(jsonb_build_object('ordinal',i,'semanticFingerprint',encode(sha256(convert_to(root||':'||i,'UTF8')),'hex'),
   'derivedOperationId', attendance_w4_uuidv5(ns, attendance_w4_item_name_bytes(root,i,encode(sha256(convert_to(root||':'||i,'UTF8')),'hex')))::text,
   'commandFingerprint',repeat('e',64)) order by i) from generate_series(0,n-1) i $$;
-- 5 import jobs with a vector, 2 integration jobs with a vector, 2 empty ones, 4 old ones without the contract
insert into attendance_import_jobs(id,org_id,batch_id,created_by,status,payload,w4_contract_version,w4_entrypoint,w4_batch_command_id,w4_source_kind,w4_source_ref,w4_actor_id,w4_actor_posture,
 w4_command_fingerprint,w4_accepted_write_posture,w4_item_count,w4_item_sequence_fingerprint,w4_item_set_fingerprint,w4_identity_proof_vector,w4_legacy_plan_digest,w4_distinct_target_count,w4_operational_branch,w4_legacy_input_fingerprint)
select md5('job'||j)::uuid,'crestore-org',md5('batch'||j)::uuid,'actor','completed','{}',1,k,md5('batch'||j)::uuid,k,'ref:'||j,'actor','delegated_import',repeat('1',64),'shadow',n,repeat('2',64),repeat('3',64),
 case when n=0 then '[]'::jsonb else pg_temp.vec(case k when 'import_batch' then '6f67fdaa-e2aa-48b3-b76c-c4aab9723173'::uuid else '46501375-c273-459f-a5af-f926859f6411'::uuid end, md5('batch'||j)::uuid, n) end,
 repeat('4',64),n,case when n=0 then 'operational_only_no_target' else 'strict_targeted' end,repeat('5',64)
from (values (1,'import_batch',1),(2,'import_batch',7),(3,'import_batch',250),(4,'import_batch',3),(5,'import_batch',5000),(6,'integration_batch',4),(7,'integration_batch',11),(8,'import_batch',0),(9,'integration_batch',0)) v(j,k,n);
insert into attendance_import_jobs(org_id,batch_id,created_by) select 'default',gen_random_uuid(),'old' from generate_series(1,4);
insert into attendance_import_legacy_execution_plans(job_id,org_id,batch_id,plan_version,plan_digest,chunk_vector_digest,source_kind,source_ref,created_by,actor_id,actor_posture,accepted_write_posture,identity_proof_vector_digest,
 command_fingerprint,legacy_input_fingerprint,operational_branch,legacy_row_source_kind,source_row_count,source_ordinal_digest,w4_item_count,w4_distinct_target_count,w4_item_sequence_fingerprint,w4_item_set_fingerprint,chunk_count,manifest)
select md5('job'||j)::uuid,'crestore-org',md5('batch'||j)::uuid,1,repeat('4',64),repeat('6',64),'import_batch','ref:'||j,'actor','actor','delegated_import','shadow',repeat('7',64),repeat('1',64),repeat('5',64),
 'strict_targeted','direct_rows',4,repeat('8',64),4,4,repeat('2',64),repeat('3',64),2,
 (select jsonb_object_agg(k,'x'::text) from unnest(array['schemaVersion','orgId','jobId','batchId','sourceKind','sourceRef','createdBy','actorId','actorPosture','tokenSubjectUserId','acceptedWritePosture','identityProofVectorDigest','commandFingerprint','legacyInputFingerprint','operationalBranch','legacyRowSourceKind','sourceRowCount','sourceOrdinalDigest','rawEvidenceDigest','w4ItemCount','w4DistinctTargetCount','w4ItemSequenceFingerprint','w4ItemSetFingerprint','legacySourceRowLimit','groupRevision','groupStateFingerprint','chunkVectorDigest','artifactCleanup']) k)
  || jsonb_build_object('batch', jsonb_build_object('kind','normal','itemReturnPolicy',jsonb_build_object('returnItems',false,'itemsLimit',null),'skippedSamplePolicy',jsonb_build_object('limit',50),
     'resultSlots',jsonb_build_object('groupCreated','ensure_group_returned_row_count','groupMembersAdded','ensure_member_inserted_row_count')))
from generate_series(1,5) j;
insert into attendance_import_legacy_execution_plan_chunks(job_id,chunk_index,first_source_ordinal,source_row_count,chunk_digest,chunk)
select md5('job'||j)::uuid,c,c*2,2,repeat('9',64), jsonb_build_object(
 'groupEffects', jsonb_build_array(
   jsonb_build_object('kind','ensure_group','groupId',md5('g'||j)::uuid,'normalizedName','g','displayName','G','code',null,'timezone','Asia/Shanghai','ruleSetId',md5('r')::uuid,'groupExistedAtPrepare',false),
   jsonb_build_object('kind','ensure_member','memberId',md5('m'||j)::uuid,'groupRef',md5('g'||j)::uuid,'userId','u1','membershipExistedAtPrepare',false,'sourceOrdinals',jsonb_build_array(c*2,c*2+1))),
 'recordWrites', jsonb_build_array(jsonb_build_object('resultSlots','{}'::jsonb,'ref','w')),
 'items', jsonb_build_array(
   jsonb_build_object('kind','apply','ordinal',c*2,'semanticOrdinal',c*2,'itemId',md5('i'||j||c)::uuid,'targetRef','t','previewSnapshot','{}'::jsonb,'recordWriteRef','w','rawEvidence',pg_temp.ev(c*2,'2026-12-01T01:00:00.000Z','2026-12-01T10:00:00.000Z')),
   jsonb_build_object('kind','skip','ordinal',c*2+1,'semanticOrdinal',null,'itemId',md5('k'||j||c)::uuid,'resolvedUserId',null,'resolvedWorkDate',null,'reasonCode','validation','warnings','[]'::jsonb,'previewSnapshot','{}'::jsonb,'rawEvidence',pg_temp.ev(c*2+1,null,null))))
from generate_series(1,5) j, generate_series(0,1) c;
insert into attendance_import_legacy_terminal_responses(job_id,org_id,response_variant,response_digest,response)
select md5('job'||j)::uuid,'crestore-org','first_execution',repeat('a',64), jsonb_build_object('__jobType','commit','idempotencyKey',null,'__importEngine','bulk','recordUpsertStrategy','staging','itemsInsertStrategy','unnest',
 'summary',jsonb_build_object('chunkConfig','{}'::jsonb,'elapsedMs',12,'failedRows',0,'processedRows',4,'skippedCount',2,'skippedRows',jsonb_build_array(1))) from generate_series(1,3) j;
-- operations: import items, integration items, scheduled and a direct one
insert into attendance_result_operations(org_id,entrypoint,operation_id,batch_command_id,input_ordinal,identity_source_kind,source_root_id,proof_semantic_fingerprint,source_ref,actor_id,actor_posture,capability,subject_scope,command_fingerprint,accepted_write_posture,state,normalized_business_input_snapshot,response_snapshot)
select 'crestore-org',e,attendance_w4_uuidv5(ns,attendance_w4_item_name_bytes(r,n,repeat('a',64))),r,n,ik,r,repeat('a',64),'i:'||n,'actor','delegated_import','import','{}',repeat('c',64),'shadow','completed','{}','{}'
from (values ('import_batch','import_item','6f67fdaa-e2aa-48b3-b76c-c4aab9723173'::uuid,md5('batch2')::uuid),('integration_batch','integration_item','46501375-c273-459f-a5af-f926859f6411'::uuid,md5('batch7')::uuid)) v(e,ik,ns,r), generate_series(0,6) n;
insert into attendance_result_operations(org_id,entrypoint,operation_id,identity_source_kind,source_root_id,proof_user_id,proof_work_date,source_ref,actor_id,actor_posture,capability,subject_scope,command_fingerprint,accepted_write_posture,state)
select 'crestore-org','scheduled',attendance_w4_uuidv5('e4363171-f53f-47d7-a074-607ef3fad391',attendance_w4_scheduled_name_bytes(md5('run')::uuid,md5('u'||n)::uuid,d)),'scheduled',md5('run')::uuid,md5('u'||n)::uuid,d,'s','cron','scheduler','scheduled','{}',repeat('c',64),'shadow','claimed'
from generate_series(0,3) n, (values (date '2026-12-01'),(date '0987-01-02')) x(d);
insert into attendance_result_operations(org_id,entrypoint,operation_id,identity_source_kind,source_ref,actor_id,actor_posture,capability,subject_scope,command_fingerprint,accepted_write_posture,state)
values ('crestore-org','live_punch',md5('direct')::uuid,'direct_live_punch','p','a','self','punch','{}',repeat('c',64),'shadow','claimed');
insert into attendance_scheduled_run_targets(org_id,run_id,work_date,ordinal,user_id,target_kind,operation_id)
select 'crestore-org',md5('run')::uuid,'2026-12-01',n,md5('u'||n)::uuid,'generate',attendance_w4_uuidv5('e4363171-f53f-47d7-a074-607ef3fad391',attendance_w4_scheduled_name_bytes(md5('run')::uuid,md5('u'||n)::uuid,'2026-12-01')) from generate_series(0,3) n;
insert into attendance_scheduled_run_targets(org_id,run_id,work_date,ordinal,user_id,target_kind,review_reason_code)
select 'crestore-org',md5('run')::uuid,'2026-12-01',n,md5('u'||n)::uuid,'review','INVALID_INPUT' from generate_series(4,5) n;
insert into attendance_scheduled_runs(run_id,org_id,entrypoint,initiator,work_date,generation,accepted_write_posture,target_set_fingerprint,expected_user_count,review_count)
values (md5('run')::uuid,'crestore-org','scheduled','cron','2026-12-01',1,'shadow',repeat('a',64),6,2);
insert into attendance_result_operation_batches(org_id,entrypoint,batch_command_id,identity_source_kind,source_root_id,source_ref,actor_id,actor_posture,capability,subject_scope,accepted_write_posture,command_fingerprint,item_count,item_sequence_fingerprint,item_set_fingerprint,state,response_snapshot)
select 'crestore-org',e,r,e,r,'b','actor','delegated_import','import','{}','shadow',repeat('b',64),7,repeat('b',64),repeat('b',64),'completed','{"order":[],"byId":{}}' from (values ('import_batch',md5('batch2')::uuid),('integration_batch',md5('batch7')::uuid)) v(e,r);
commit;
