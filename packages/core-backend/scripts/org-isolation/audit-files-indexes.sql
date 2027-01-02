-- Run with psql in autocommit after the column migration, one run at a time. It can run again after any interruption:
-- what stands is left alone, and an index that a build left unusable is built again. Only a run that ends without an
-- error has done all of it.
\set ON_ERROR_STOP on
SET statement_timeout = 0;
SET lock_timeout = '5s';

ALTER TABLE audit_logs VALIDATE CONSTRAINT audit_logs_org_shape;
ALTER TABLE audit_logs_archive VALIDATE CONSTRAINT audit_logs_archive_org_shape;
ALTER TABLE operation_audit_logs VALIDATE CONSTRAINT operation_audit_logs_org_shape;
ALTER TABLE files VALIDATE CONSTRAINT files_org_id_fkey;

-- A concurrent build stops no reader and no writer, but it waits for every transaction that was open before it. A time
-- limit would end it halfway and leave an index that exists and is never used.
SET lock_timeout = 0;
SELECT format('DROP INDEX CONCURRENTLY %s', x.indexrelid::regclass)
  FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
 WHERE NOT x.indisvalid AND c.relkind = 'i' AND c.relname = t.relname || '_org_time_idx'
   AND (x.indexrelid IN (to_regclass('operation_audit_logs_org_time_idx'), to_regclass('files_org_time_idx'))
     OR x.indrelid IN (SELECT relid FROM pg_partition_tree('audit_logs')))
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS operation_audit_logs_org_time_idx
  ON operation_audit_logs (org_attribution, org_id, occurred_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS files_org_time_idx
  ON files (org_id, created_at DESC) WHERE deleted_at IS NULL;

-- PostgreSQL builds no index concurrently on a partitioned table. The parent gets an empty one, which every later
-- partition copies. Each partition that is there gets its own, which is then attached. The parent and the attaching
-- hold up writers while they wait, so they give up after the time limit.
SELECT CASE WHEN p.isleaf THEN 'SET lock_timeout = 0' ELSE 'SET lock_timeout = ''5s''' END,
       CASE WHEN p.isleaf
         THEN format('CREATE INDEX CONCURRENTLY IF NOT EXISTS %I ON %s (org_attribution, org_id, created_at DESC)',
                     c.relname || '_org_time_idx', p.relid)
         ELSE format('CREATE INDEX IF NOT EXISTS %I ON ONLY %s (org_attribution, org_id, created_at DESC)',
                     c.relname || '_org_time_idx', p.relid)
       END,
       'SET lock_timeout = ''5s''',
       CASE WHEN p.isleaf
         THEN format('ALTER INDEX audit_logs_org_time_idx ATTACH PARTITION %I', c.relname || '_org_time_idx')
       END
  FROM pg_partition_tree('audit_logs') p JOIN pg_class c ON c.oid = p.relid
 WHERE NOT EXISTS (SELECT 1 FROM pg_inherits i JOIN pg_index x ON x.indexrelid = i.inhrelid
                    WHERE i.inhparent = to_regclass('audit_logs_org_time_idx') AND x.indrelid = p.relid)
 ORDER BY p.level, c.relname
\gexec

-- The index of the partitioned table is valid once every partition has a valid one.
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_index WHERE indisvalid AND indexrelid IN (
        to_regclass('operation_audit_logs_org_time_idx'), to_regclass('files_org_time_idx'), to_regclass('audit_logs_org_time_idx'))) <> 3 THEN
    RAISE EXCEPTION 'an index is missing or cannot be used: run this script again';
  END IF;
END $$;
