-- one line per table: name, rows, digest of the content
select format('select %L, count(*), md5(coalesce(string_agg(md5(t::text), '''' order by md5(t::text)), '''')) from %I.%I t', table_schema || '.' || table_name, table_schema, table_name)
  from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema') and table_type = 'BASE TABLE' order by table_schema, table_name \gexec
