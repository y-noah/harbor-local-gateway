-- Install each marked statement in autocommit mode. This is an explicit
-- online performance operation, never an application-startup migration.
DO $check$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_class WHERE oid=to_regclass('harbor.request_unpriced_repair'))
  AND NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am a ON a.oid=c.relam
   WHERE c.oid=to_regclass('harbor.request_unpriced_repair') AND i.indrelid='harbor.request_prices'::regclass
    AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
    AND i.indnkeyatts=1 AND i.indnatts=1 AND pg_get_expr(i.indpred,i.indrelid)='(state = ''unpriced''::text)' AND i.indexprs IS NULL
    AND a.amname='btree' AND i.indoption[0]=0
    AND ARRAY(SELECT pg_get_indexdef(c.oid,p.ordinal,true) FROM generate_series(1,i.indnatts) p(ordinal) ORDER BY p.ordinal)
      =ARRAY['request_id']::text[])
 THEN RAISE EXCEPTION 'harbor_unpriced_repair_index_conflict'; END IF;
END $check$;
-- statement-boundary
CREATE INDEX CONCURRENTLY IF NOT EXISTS request_unpriced_repair ON harbor.request_prices(request_id) WHERE state='unpriced';
-- statement-boundary
DO $check$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am a ON a.oid=c.relam
   WHERE c.oid=to_regclass('harbor.request_unpriced_repair') AND i.indrelid='harbor.request_prices'::regclass
    AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
    AND i.indnkeyatts=1 AND i.indnatts=1 AND pg_get_expr(i.indpred,i.indrelid)='(state = ''unpriced''::text)' AND i.indexprs IS NULL
    AND a.amname='btree' AND i.indoption[0]=0
    AND ARRAY(SELECT pg_get_indexdef(c.oid,p.ordinal,true) FROM generate_series(1,i.indnatts) p(ordinal) ORDER BY p.ordinal)
      =ARRAY['request_id']::text[])
 THEN RAISE EXCEPTION 'harbor_unpriced_repair_index_unavailable'; END IF;
END $check$;
