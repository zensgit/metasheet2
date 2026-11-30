\ir _preamble.sql
\pset tuples_only on
\pset format unaligned

BEGIN READ ONLY;

SELECT format('D21_LEGACY_FK count=%s', count(*))
FROM pg_catalog.pg_constraint AS fk
JOIN pg_catalog.pg_attribute AS source
  ON source.attrelid = fk.conrelid
 AND fk.conkey = ARRAY[source.attnum]
JOIN pg_catalog.pg_attribute AS target
  ON target.attrelid = fk.confrelid
 AND fk.confkey = ARRAY[target.attnum]
WHERE fk.contype = 'f'
  AND fk.conrelid = 'public.user_roles'::regclass
  AND fk.confrelid = 'public.roles'::regclass
  AND source.attname = 'role_id'
  AND target.attname = 'id';

ROLLBACK;

SELECT 'D21_LEGACY_FK_RESULT status=complete';
