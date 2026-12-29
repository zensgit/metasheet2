\t on
\a
SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(t::text, E''\n'' ORDER BY t::text COLLATE "C"), '''')) FROM public.%I t;', table_name, table_name) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1 \gexec
SELECT 'functions', md5(string_agg(p.oid::regprocedure::text || '|' || coalesce(array_to_string(p.proconfig, ','), '-') || '|' || pg_get_userbyid(p.proowner), ';' ORDER BY p.oid::regprocedure::text COLLATE "C")) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace;
SELECT 'constraints', count(*), md5(string_agg(conrelid::regclass::text || conname || pg_get_constraintdef(oid) || convalidated, ';' ORDER BY conrelid::regclass::text COLLATE "C", conname COLLATE "C")) FROM pg_constraint WHERE connamespace='public'::regnamespace;
SELECT 'indexes', count(*), md5(string_agg(indexdef, ';' ORDER BY indexdef COLLATE "C")) FROM pg_indexes WHERE schemaname='public';
SELECT 'triggers', count(*), md5(string_agg(pg_get_triggerdef(t.oid), ';' ORDER BY pg_get_triggerdef(t.oid) COLLATE "C")) FROM pg_trigger t JOIN pg_class k ON k.oid=t.tgrelid WHERE k.relnamespace='public'::regnamespace AND NOT t.tgisinternal;
SELECT 'sequences', count(*), md5(string_agg(sequencename || coalesce(last_value::text,'-'), ';' ORDER BY sequencename COLLATE "C")) FROM pg_sequences WHERE schemaname='public';
SELECT 'owner', pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database();
SELECT 'table owners', string_agg(DISTINCT tableowner, ',') FROM pg_tables WHERE schemaname='public';
SELECT 'database settings', count(*) FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase WHERE d.datname=current_database();
