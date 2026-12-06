-- Install each marked statement in autocommit mode. This is an explicit
-- online performance operation, never an application-startup migration.
DO $check$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass('harbor.request_unassigned_usage_cover'))
  AND NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am a ON a.oid=c.relam
   WHERE c.oid=to_regclass('harbor.request_unassigned_usage_cover') AND i.indrelid='harbor.requests'::regclass
    AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
    AND i.indnkeyatts=2 AND i.indnatts=4 AND pg_get_expr(i.indpred,i.indrelid)='(account_id IS NULL)' AND i.indexprs IS NULL
    AND a.amname='btree' AND i.indoption[0]=0 AND i.indoption[1]=0
    AND ARRAY(SELECT pg_get_indexdef(c.oid,p.ordinal,true) FROM generate_series(1,i.indnatts) p(ordinal) ORDER BY p.ordinal)
      =ARRAY['usage_at','department_id','id','price_version']::text[])
 THEN RAISE EXCEPTION 'harbor_unassigned_usage_index_conflict'; END IF;
END $check$;
-- statement-boundary
CREATE INDEX CONCURRENTLY IF NOT EXISTS request_unassigned_usage_cover ON harbor.requests(usage_at,department_id) INCLUDE(id,price_version) WHERE account_id IS NULL;
-- statement-boundary
DO $check$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am a ON a.oid=c.relam
   WHERE c.oid=to_regclass('harbor.request_unassigned_usage_cover') AND i.indrelid='harbor.requests'::regclass
    AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
    AND i.indnkeyatts=2 AND i.indnatts=4 AND pg_get_expr(i.indpred,i.indrelid)='(account_id IS NULL)' AND i.indexprs IS NULL
    AND a.amname='btree' AND i.indoption[0]=0 AND i.indoption[1]=0
    AND ARRAY(SELECT pg_get_indexdef(c.oid,p.ordinal,true) FROM generate_series(1,i.indnatts) p(ordinal) ORDER BY p.ordinal)
      =ARRAY['usage_at','department_id','id','price_version']::text[])
 THEN RAISE EXCEPTION 'harbor_unassigned_usage_index_unavailable'; END IF;
END $check$;
