-- 部署 iPaaS 首版、#7395（日期）、#7396（备料来源状态）之前的只读检查。
--
-- 用法：psql "$DATABASE_URL" -X -f scripts/ops/ipaas-predeploy-checks.sql
-- 整个文件在一个只读事务里，写不了任何东西；只连平台自己的库，不连外部系统。
-- 输出只有 id、类型、状态和字段名，没有连接地址、口令或业务数据；不要把它贴到公开的地方。
--
-- 还有一件事数据库答不了，要在「后端进程」所在的机器或容器里执行：
--   node -p "let n = 0; for (let t = Date.UTC(1900, 0, 1); t < Date.UTC(2100, 0, 1); t += 864e5) if (new Date(t).getTimezoneOffset() !== 0) n++; Intl.DateTimeFormat().resolvedOptions().timeZone + ' ' + n"
-- 最后一个数是 1900 到 2100 年间偏移不为 0 的天数。只有它是 0，#7395 才不改变任何现有数据，第 1、2 项才可以跳过。
-- 只看今天的偏移不够：伦敦冬天是 0，夏天的日期照样会变。

\encoding UTF8
\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo
\echo '1. PostgreSQL / MySQL 数据源，以及谁在用（没有行 = #7395 不影响现有数据）'
\echo '   used_by_stock_prep 为 t：看 INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON 里有没有 createTimeField，'
\echo '   且它对应 DATE 列。有的话，部署前先让进行中的备料拉取全部成功结束。'
\echo '   备料来源也可能只写在那个环境变量里而不在绑定表里，所以 f 不等于没用到，要对一下变量里的 externalSystemId。'
WITH systems AS (
  SELECT s.id, s.kind, s.status,
         -- to_jsonb：connection_id 列在较旧的库里还不存在
         COALESCE(to_jsonb(s) ->> 'connection_id', s.config ->> 'dataSourceId') AS data_source_id
    FROM integration_external_systems s
)
SELECT d.id AS data_source_id, d.type, s.id AS system_id, s.kind, s.status,
       EXISTS (SELECT 1 FROM integration_stock_prep_source_binding b WHERE b.external_system_id = s.id) AS used_by_stock_prep
  FROM data_sources d
  LEFT JOIN systems s ON s.data_source_id = d.id::text
 WHERE d.type IN ('postgres', 'postgresql', 'mysql')
   AND to_jsonb(d) ->> 'deleted_at' IS NULL
 ORDER BY d.id, s.id;

\echo
\echo '2. 从这些数据源读的同步，和它们的去重键字段'
\echo '   去重键里有任何一个字段来自 DATE 列：部署后边界上的行会再新增一次。先停这条同步，和负责人商量后再恢复。'
WITH systems AS (
  SELECT s.id, COALESCE(to_jsonb(s) ->> 'connection_id', s.config ->> 'dataSourceId') AS data_source_id
    FROM integration_external_systems s
)
SELECT p.id AS pipeline_id, p.status, p.mode, p.source_object, p.idempotency_key_fields
  FROM integration_pipelines p
  JOIN systems s ON s.id = p.source_system_id
  JOIN data_sources d ON d.id::text = s.data_source_id
 WHERE d.type IN ('postgres', 'postgresql', 'mysql')
 ORDER BY p.status, p.id;

\echo
\echo '3. 状态为 error 的连接（上次测试失败）'
\echo '   #7396 之后备料存档会读这些来源。逐个问负责人：本来该停用的，在工作台点「停用」；还在用的，重新测试一次。'
SELECT s.id AS system_id, s.tenant_id, s.workspace_id, s.kind, s.role, s.last_tested_at,
       EXISTS (SELECT 1 FROM integration_stock_prep_source_binding b WHERE b.external_system_id = s.id) AS used_by_stock_prep
  FROM integration_external_systems s
 WHERE s.status = 'error'
 ORDER BY s.last_tested_at NULLS FIRST, s.id;

\echo
\echo '4. 用旧写法（expression）存的定时规则'
\echo '   already_diverged 为 t：编辑器里显示的时间和实际运行的时间已经不同，先处理。'
\echo '   为 f：现在没问题，但在编辑器里改时间不会生效。没有行 = 这个老问题可以先不修。'
SELECT r.id AS rule_id, r.enabled,
       r.trigger_config ->> 'expression' AS runs_at,
       r.trigger_config ->> 'cron' AS editor_shows,
       (r.trigger_config ? 'cron' AND r.trigger_config ->> 'cron' IS DISTINCT FROM r.trigger_config ->> 'expression') AS already_diverged
  FROM automation_rules r
 WHERE r.trigger_type = 'schedule.cron'
   AND jsonb_typeof(r.trigger_config -> 'expression') = 'string'
 ORDER BY already_diverged DESC, r.enabled DESC, r.id;

ROLLBACK;
