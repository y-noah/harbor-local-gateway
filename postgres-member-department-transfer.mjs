import {randomUUID} from 'node:crypto';
import {companyPoolDepartmentId} from './department-access.mjs';
import {installMemberDepartmentTransferSchema} from './postgres-company-pool-schema.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';

const identities={
  members:[],
  keys:['department_keys_member_fk'],
  sessions:['department_sessions_member_fk'],
  requests:['department_requests_member_fk','department_requests_key_member_fk','department_requests_session_member_fk']
};
const validId=value=>typeof value==='string'&&/^[A-Za-z0-9-]{1,100}$/.test(value);
const need=(condition,code)=>{if(!condition)throw Error(code);};

async function readRequestAccounting(store,ids,from,to){
  return store.get(`SELECT count(*)::int requests,
    count(*) FILTER(WHERE r.ended IS NULL OR r.status IN ('queued','running'))::int unfinished,
    count(*) FILTER(WHERE r.transfer_origin_department_id IS NOT NULL)::int transferred,
    count(*) FILTER(WHERE r.transfer_origin_department_id=$2)::int recorded_origin,
    count(*) FILTER(WHERE r.department_id<>$3)::int outside_target,
    count(*) FILTER(WHERE r.usage_type_id IS NOT NULL AND target.id IS NULL)::int missing_type,
    count(p.request_id)::int prices,
    encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_array(r.id,r.member_id,r.key_id,r.session_id,r.ended,r.price_version,r.account_id,
      COALESCE(r.account_pool_department_id,CASE WHEN r.account_id IS NOT NULL THEN r.department_id END),
      r.first_attempt_pool_department_id,r.company_pool_grant_version,to_jsonb(p))
      ORDER BY r.id COLLATE "C")::text,'[]'),'UTF8')),'hex') digest
    FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id
    LEFT JOIN harbor.member_types old ON old.id=r.usage_type_id
    LEFT JOIN harbor.member_types target ON target.department_id=$3 AND target.code=old.code
    WHERE r.id=ANY($1::text[])`,ids,from,to);
}

async function archiveRelations(store){
  const relations=await store.get(`SELECT to_regclass('harbor.history_archive_usage_requests') IS NOT NULL local_receipts,
    to_regclass('harbor.archive_usage_requests') IS NOT NULL local_requests,
    to_regclass('harbor.archive_request_prices') IS NOT NULL local_prices,
    to_regclass('harbor_history.locations') IS NOT NULL external`);
  const local=relations.local_receipts&&relations.local_requests&&relations.local_prices;
  need(local||!relations.local_receipts&&!relations.local_requests&&!relations.local_prices,'department_transfer_archive_schema_incomplete');
  return {local,external:relations.external};
}

async function readArchiveAccounting(store,{local,external},ids,from){
  let sameDatabase,independent;
  if(local){
    sameDatabase=await store.get(`SELECT count(a.request_id)::int requests,count(p.request_id)::int prices,
      COALESCE(sum(p.total_atoms),0)::text total_atoms,
      count(*) FILTER(WHERE a.request_id IS NULL OR cold.id IS NULL OR p.request_id IS NOT NULL AND hot_price.request_id IS NOT NULL
        OR cold.member_id IS DISTINCT FROM hot.member_id OR cold.key_id IS DISTINCT FROM hot.key_id
        OR cold.session_id IS DISTINCT FROM hot.session_id OR cold.account_id IS DISTINCT FROM hot.account_id
        OR cold.price_version IS DISTINCT FROM hot.price_version OR cold.ended IS DISTINCT FROM hot.ended
        OR a.usage_at IS DISTINCT FROM hot.usage_at OR cold.usage_at IS DISTINCT FROM hot.usage_at
        OR to_jsonb(cold) ? 'department_id' AND to_jsonb(cold)->>'department_id' IS DISTINCT FROM $2)::int inconsistent,
      encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_array(to_jsonb(a),to_jsonb(p),
        to_jsonb(cold)->'account_pool_department_id',to_jsonb(cold)->'first_attempt_pool_department_id',
        to_jsonb(cold)->'company_pool_grant_version') ORDER BY hot.id COLLATE "C")::text,'[]'),'UTF8')),'hex') digest
      FROM harbor.requests hot
      LEFT JOIN harbor.history_archive_usage_requests a ON a.request_id=hot.id
      LEFT JOIN harbor.archive_usage_requests cold ON cold.id=hot.id
      LEFT JOIN harbor.archive_request_prices p ON p.request_id=hot.id
      LEFT JOIN harbor.request_prices hot_price ON hot_price.request_id=hot.id
      WHERE hot.id=ANY($1::text[]) AND (a.request_id IS NOT NULL OR cold.id IS NOT NULL OR p.request_id IS NOT NULL)`,ids,from);
    need(!sameDatabase.inconsistent,'department_transfer_archive_integrity');
  }
  if(external){
    independent=await store.get(`SELECT count(*)::int requests,
      encode(sha256(convert_to(COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.source_id COLLATE "C")::text,'[]'),'UTF8')),'hex') digest
      FROM harbor_history.locations l WHERE l.kind='request' AND l.source_id=ANY($1::text[])`,ids);
    if(sameDatabase?.requests&&independent.requests){
      const duplicate=await store.get(`SELECT 1 FROM harbor.history_archive_usage_requests a JOIN harbor_history.locations l
        ON l.kind='request' AND l.source_id=a.request_id WHERE a.request_id=ANY($1::text[]) LIMIT 1`,ids);
      need(!duplicate,'department_transfer_archive_integrity');
    }
  }
  return {sameDatabase,independent};
}

export async function transferMemberDepartment(store,{from,to,members,requestLimit=10000}={}){
  need(validId(from)&&validId(to)&&from!==to&&![from,to].includes(companyPoolDepartmentId)&&Array.isArray(members)&&
    members.length>=1&&members.length<=10&&members.every(validId)&&new Set(members).size===members.length&&
    Number.isInteger(requestLimit)&&requestLimit>=1&&requestLimit<=10000,'department_transfer_input_invalid');
  return store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='30s'");
    await lockPostgresRouting(store);
    const operator=await store.get('SELECT rolsuper FROM pg_roles WHERE rolname=current_user');
    need(operator?.rolsuper,'department_transfer_operator_required');
    const departments=await store.all('SELECT id FROM harbor.departments WHERE id=ANY($1::text[]) AND enabled FOR SHARE',[from,to]);
    need(departments.length===2,'department_transfer_department_missing');
    const current=await store.all(`SELECT m.id,m.department_id,m.usage_type_id,target.id next_type
      FROM harbor.members m LEFT JOIN harbor.member_types old ON old.id=m.usage_type_id
      LEFT JOIN harbor.member_types target ON target.department_id=$2 AND target.code=old.code AND target.enabled=1
      WHERE m.id=ANY($1::text[]) AND m.enabled=1 AND m.removed_at IS NULL FOR UPDATE OF m`,members,to);
    need(current.length===members.length&&current.every(row=>row.department_id===from&&
      (row.usage_type_id===null||row.next_type)),'department_transfer_member_or_type_changed');
    // Freeze the request set against both archive writers. An external archive
    // may prepare a cold copy concurrently, but needs this row lock to record
    // its receipt or clear the hot request. Member locks also fence new FKs.
    const locked=await store.all(`SELECT id FROM harbor.requests
      WHERE member_id=ANY($1::text[]) ORDER BY id LIMIT $2 FOR UPDATE`,members,requestLimit+1);
    need(locked.length<=requestLimit,'department_transfer_requests_require_review');
    const requestIds=locked.map(row=>row.id);
    // Price projections can also be repaired directly while a request is locked.
    await store.all('SELECT request_id FROM harbor.request_prices WHERE request_id=ANY($1::text[]) ORDER BY request_id FOR UPDATE',requestIds);
    const pendingOwnerConflict=await store.get(`SELECT 1 FROM harbor.requests r LEFT JOIN harbor.accounts a ON a.id=r.account_id
      WHERE r.id=ANY($1::text[]) AND r.account_pool_department_id IS NULL AND r.account_id IS NOT NULL
        AND a.department_id IS DISTINCT FROM r.department_id LIMIT 1`,requestIds);
    need(!pendingOwnerConflict,'department_transfer_request_owner_unverified');
    const before=await readRequestAccounting(store,requestIds,from,to);
    need(!before.unfinished&&!before.transferred&&!before.missing_type,
      'department_transfer_requests_require_review');
    const archive=requestIds.length?await archiveRelations(store):{local:false,external:false};
    const coldBefore=await readArchiveAccounting(store,archive,requestIds,from);
    const incompatible=await store.get(`SELECT
      EXISTS(SELECT 1 FROM harbor.session_handoffs WHERE member_id=ANY($1::text[])) handoffs,
      EXISTS(SELECT 1 FROM harbor.department_daily_quota_holds q JOIN harbor.requests r ON r.id=q.request_id
        WHERE r.member_id=ANY($1::text[])) holds,
      EXISTS(SELECT 1 FROM harbor.sessions WHERE member_id=ANY($1::text[]) AND transfer_origin_department_id IS NOT NULL) transferred_sessions`,members);
    need(!incompatible.handoffs&&!incompatible.holds&&!incompatible.transferred_sessions,'department_transfer_dependencies_require_review');

    // Only the matching identity FKs and UPDATE guards need a temporary
    // transition. PostgreSQL holds those table locks until commit or rollback.
    for(const [table,constraints] of Object.entries(identities)){
      const clauses=constraints.map(name=>'ALTER CONSTRAINT '+name+' DEFERRABLE INITIALLY DEFERRED');
      clauses.push('DISABLE TRIGGER department_identity_immutable');
      await store.query('ALTER TABLE harbor.'+table+' '+clauses.join(', '));
    }
    // A pre-company request without a backfilled owner was funded by its
    // original department. Preserve that fact before changing consumer scope.
    await store.run(`UPDATE harbor.requests SET account_pool_department_id=department_id
      WHERE id=ANY($1::text[]) AND ended IS NOT NULL AND account_id IS NOT NULL AND account_pool_department_id IS NULL`,requestIds);
    const employee=await store.run(`UPDATE harbor.members m SET department_id=$2,
      usage_type_id=types.next_type,usage_type_version=usage_type_version+1,defaults_version=defaults_version+1,
      configuration_source=jsonb_build_object(
        'models',COALESCE(configuration_source->'models','{}'::jsonb)||'{"kind":"retained"}'::jsonb,
        'limits',COALESCE(configuration_source->'limits','{}'::jsonb)||'{"kind":"retained"}'::jsonb)
      FROM jsonb_to_recordset($3::jsonb) AS types(id text,next_type text)
      WHERE m.id=types.id AND m.department_id=$1`,from,to,JSON.stringify(current));
    const keys=await store.run('UPDATE harbor.keys SET department_id=$2 WHERE member_id=ANY($1::text[])',members,to);
    const sessions=await store.run(`UPDATE harbor.sessions SET department_id=$2,transfer_origin_department_id=$3
      WHERE member_id=ANY($1::text[])`,members,to,from);
    const requests=await store.run(`UPDATE harbor.requests r SET department_id=$2,transfer_origin_department_id=$3,
      usage_type_id=(SELECT target.id FROM harbor.member_types old JOIN harbor.member_types target
        ON target.department_id=$2 AND target.code=old.code WHERE old.id=r.usage_type_id)
      WHERE member_id=ANY($1::text[]) AND ended IS NOT NULL`,members,to,from);
    need(employee.changes===members.length&&requests.changes===before.requests,'department_transfer_write_count_changed');
    await store.query('SET CONSTRAINTS ALL IMMEDIATE');
    for(const [table,constraints] of Object.entries(identities)){
      const clauses=constraints.map(name=>'ALTER CONSTRAINT '+name+' NOT DEFERRABLE');
      clauses.push('ENABLE TRIGGER department_identity_immutable');
      await store.query('ALTER TABLE harbor.'+table+' '+clauses.join(', '));
    }
    const after=await readRequestAccounting(store,requestIds,from,to),coldAfter=await readArchiveAccounting(store,archive,requestIds,from);
    need(after.requests===before.requests&&!after.outside_target&&after.recorded_origin===after.requests&&
      after.prices===before.prices&&after.digest===before.digest,'department_transfer_accounting_changed');
    need(coldAfter.sameDatabase?.digest===coldBefore.sameDatabase?.digest&&
      coldAfter.independent?.digest===coldBefore.independent?.digest,'department_transfer_archive_changed');
    await store.query('SET CONSTRAINTS harbor.audit_scope_required DEFERRED');
    const at=Date.now();
    for(const member of members){
      const audit=randomUUID();
      await store.run(`INSERT INTO harbor.audit(id,at,action,detail)
        VALUES($1,$2,'member.department.transfer',$3)`,audit,at,JSON.stringify({from,to,member}));
      await store.run(`INSERT INTO harbor.audit_scopes(audit_id,department_id,scope_kind,scope_identity,actor_kind,actor_id,actor_version,subject_kind,subject_id)
        VALUES($1,$2,'department','department:'||$2,'super_admin','database:member-transfer',0,'member',$3)`,audit,to,member);
    }
    const {sameDatabase,independent}=coldAfter;
    const archives={
      ...(sameDatabase?.requests?{sameDatabase:{requests:sameDatabase.requests,prices:sameDatabase.prices,
        totalAtoms:sameDatabase.total_atoms,accountingVerified:true}}:{}),
      ...(independent?.requests?{external:{requests:independent.requests,receiptsPreserved:true,accountingVerified:false}}:{})
    };
    return {members:employee.changes,keys:keys.changes,sessions:sessions.changes,requests:requests.changes,
      prices:after.prices,accountingVerified:!independent?.requests,
      ...(Object.keys(archives).length?{hotAccountingVerified:true,archives}:{})};
  });
}

export {installMemberDepartmentTransferSchema};
