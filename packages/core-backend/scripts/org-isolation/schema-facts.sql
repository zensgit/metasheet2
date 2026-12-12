-- Schema facts for the MO-S2b reference manifests: public tables, every column, every foreign key, as one JSON
-- document. Run with psql against a database migrated with all migrations (no exclusions).
\pset format unaligned
\pset tuples_only on
SELECT json_build_object(
 'tables', (SELECT json_agg(json_build_object('table', c.relname, 'kind', c.relkind) ORDER BY c.relname)
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relispartition),
 'columns', (SELECT json_agg(json_build_object('table', c.relname, 'column', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'notnull', a.attnotnull) ORDER BY c.relname, a.attnum)
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
           WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relispartition),
 'fks', (SELECT json_agg(json_build_object('table', s.relname, 'name', k.conname, 'columns', (SELECT json_agg(a.attname ORDER BY x.n) FROM unnest(k.conkey) WITH ORDINALITY x(attnum,n) JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=x.attnum), 'target', t.relname, 'targetColumns', (SELECT json_agg(a.attname ORDER BY x.n) FROM unnest(k.confkey) WITH ORDINALITY x(attnum,n) JOIN pg_attribute a ON a.attrelid=k.confrelid AND a.attnum=x.attnum)) ORDER BY s.relname, k.conname)
            FROM pg_constraint k JOIN pg_class s ON s.oid=k.conrelid JOIN pg_namespace n ON n.oid=s.relnamespace JOIN pg_class t ON t.oid=k.confrelid
           WHERE k.contype='f' AND n.nspname='public')
);
