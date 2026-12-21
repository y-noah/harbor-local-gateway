import {readFile} from 'node:fs/promises';
import {verifyCompanyPoolSchema} from './postgres-company-pool-schema.mjs';
import {createHash} from 'node:crypto';
import {createDepartmentScopeIssuer,companyPoolDepartmentId} from './department-access.mjs';
import {companyAccountCustody,companyAccountCustodySetting} from './postgres-company-account-custody.mjs';
import {createPostgresCompanyPoolAccountGrants,installCustodyGrantCheck} from './postgres-company-pool-account-grants.mjs';
import {createPostgresCompanyPoolPolicy} from './postgres-company-pool-policy.mjs';
import {decorateApiAccountScope} from './postgres-api-account-scope.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {PostgresStore} from './postgres-store.mjs';
import {pathToFileURL} from 'node:url';

const refuse=reason=>{throw Error('company_custody_'+reason);};
const journalSetting='operator.company-account-custody';
const dedicatedSetting='routing.dedicated-api-key';
const digestOf=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const direct=action=>action();
const lockTables=store=>store.query('LOCK TABLE harbor.accounts,harbor.departments,harbor.department_settings,harbor.gateway_settings,harbor.company_pool_account_grants,harbor.account_reset_credit_bindings,harbor.account_reset_credit_operations,harbor.session_handoffs,harbor.sessions,harbor.requests IN SHARE ROW EXCLUSIVE MODE NOWAIT');
const requestHead=async store=>(await store.get('SELECT COALESCE(MAX(query_sequence),0)::text head FROM harbor.requests')).head;
const bindingState=async(store,ids)=>(await store.get(`SELECT encode(sha256(convert_to(COALESCE(string_agg(
    jsonb_build_array(id,account_id,route_version,company_pool_grant_version,department_id,enabled)::text,',' ORDER BY id),''),'UTF8')),'hex') digest
  FROM harbor.sessions WHERE account_id=ANY($1::text[])`,ids)).digest;
const policyRows=(store,ids)=>store.all("SELECT department_id,name,value,version FROM harbor.department_settings WHERE name='routing.company-pool-policy' AND department_id=ANY($1::text[]) ORDER BY department_id",ids);
const identifier=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(value);

// Policy changes precede adoption and use the ordinary management endpoint, so the
// existing complete seven-day model/cost-source checks run before 100% company.
export async function transitionCompanyCustody(store,{privateDepartment,privateApi,privateKey,expectedDigest,stage=false,supervisedRelease},{withMaintenance=direct}={}){
  if(supervisedRelease!==undefined&&(!stage||!/^[a-f0-9]{64}$/.test(supervisedRelease))||!identifier(privateDepartment)||!identifier(privateApi)||!identifier(privateKey)||privateDepartment===companyPoolDepartmentId||
    expectedDigest!==undefined&&!/^[0-9a-f]{64}$/.test(expectedDigest))refuse('arguments');
  const apply=expectedDigest!==undefined;
  return store.transaction(async()=>{
    if(apply){
      if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)refuse('active_gateway');
      await lockPostgresRouting(store);
      await withMaintenance(()=>lockTables(store));
    }
    if(await store.get("SELECT 1 FROM harbor.gateway_settings WHERE name='operator.company-native-accounts'"))refuse('ownership_already_converted');
    if(await store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',companyAccountCustodySetting))refuse('already_configured');
    const rows=await store.all(`SELECT a.id,a.kind,a.auth_mode,a.department_id,a.enabled,a.state,a.route_epoch,
      a.quota_identity_epoch,a.route_block,a.api_weight,d.enabled department_enabled,b.subject_ref,
      g.version,g.enabled granted,g.identity_epoch grant_epoch FROM harbor.accounts a
      JOIN harbor.departments d ON d.id=a.department_id
      LEFT JOIN harbor.account_reset_credit_bindings b ON b.account_id=a.id AND b.identity_epoch=a.quota_identity_epoch
      LEFT JOIN harbor.company_pool_account_grants g ON g.account_id=a.id
      WHERE a.removed_at IS NULL AND a.department_id<>$1 ORDER BY a.id`,companyPoolDepartmentId);
    if(rows.some(row=>!row.enabled||!row.department_enabled||row.kind!=='codex'||
      !['ready','degraded'].includes(row.state)||row.route_block!==null))refuse('unavailable_account');
    const privateRow=rows.find(row=>row.id===privateApi&&row.department_id===privateDepartment&&row.auth_mode==='openai_api');
    if(!privateRow)refuse('private_api');
    const configuration=await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='api_account_scope'",privateDepartment);
    const [api]=decorateApiAccountScope([privateRow],{configuration:configuration?.value});
    if(api.api_usage_scope!=='explicit_api'||api.api_scope_weight<=0)refuse('private_api_scope');
    const key=await store.get(`SELECT k.id,k.member_id,k.consumption_policy_version,k.model_policy_version,k.access_version,
        k.allowed_models,k.expires,m.access_version member_version FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id AND m.department_id=k.department_id
      WHERE k.id=$1 AND k.department_id=$2 AND k.enabled=1 AND k.removed_at IS NULL AND (k.expires IS NULL OR k.expires>$3)
        AND k.consumption_policy='api_only' AND m.enabled=1 AND m.removed_at IS NULL`,privateKey,privateDepartment,Date.now());
    if(!key)refuse('private_key');
    const dedicated=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',privateDepartment,dedicatedSetting);
    const dedicatedValue={key_id:privateKey,account_id:privateApi};
    if(dedicated&&(Object.keys(dedicated.value).length!==2||dedicated.value.key_id!==privateKey||dedicated.value.account_id!==privateApi))refuse('private_binding_conflict');
    const subscriptions=rows.filter(row=>row!==privateRow);
    if(!subscriptions.length||subscriptions.some(row=>row.auth_mode!=='subscription'||!row.subject_ref))refuse('subscription_identity');
    const groups=new Map();
    for(const row of subscriptions){
      const selected=groups.get(row.subject_ref);
      const active=row.granted&&row.grant_epoch===row.quota_identity_epoch;
      if(!selected||active&&!selected.active)groups.set(row.subject_ref,{id:row.id,active});
    }
    const manifest={version:1,accounts:subscriptions.map(row=>{
      const primary=groups.get(row.subject_ref).id;
      return {id:row.id,department_id:row.department_id,primary_id:primary,allocate:row.id===primary,subject_ref:row.subject_ref};
    })};
    companyAccountCustody(manifest,rows);
    const policy=createPostgresCompanyPoolPolicy(store),policies=[];
    for(const row of await store.all('SELECT id FROM harbor.departments WHERE enabled AND id<>$1 ORDER BY id',companyPoolDepartmentId)){
      policies.push({id:row.id,...await policy.read(row.id)});
    }
    const ready=policies.every(p=>!p.legacy&&(p.company===100&&p.department===0));
    const digest=createHash('sha256').update(JSON.stringify({rows,policies,manifest,key,dedicated,apiVersion:api.api_scope_version,apiWeight:api.api_scope_weight})).digest('hex');
    const ids=subscriptions.map(row=>row.id);
    const counts=await store.get(`SELECT
      (SELECT count(*)::int FROM harbor.sessions WHERE enabled=1 AND account_id=ANY($1::text[]) AND company_pool_grant_version IS NULL) bindings,
      EXISTS(SELECT 1 FROM harbor.requests WHERE status IN ('queued','running')) active,
      EXISTS(SELECT 1 FROM harbor.session_handoffs WHERE status='waiting' AND (source_account_id=ANY($1::text[]) OR target_account_id=ANY($1::text[]))) handoffs,
      EXISTS(SELECT 1 FROM harbor.account_reset_credit_operations WHERE status='pending' AND account_id=ANY($1::text[])) resets,
      EXISTS(SELECT 1 FROM harbor.sessions s LEFT JOIN harbor.company_pool_account_grants g ON g.account_id=s.account_id
        JOIN harbor.accounts a ON a.id=s.account_id WHERE s.enabled=1 AND s.account_id=ANY($1::text[]) AND s.company_pool_grant_version IS NOT NULL
        AND (g.version IS DISTINCT FROM s.company_pool_grant_version OR g.enabled IS DISTINCT FROM true OR g.identity_epoch IS DISTINCT FROM a.quota_identity_epoch)) stale`,ids);
    const preview={digest,ready,accounts:manifest.accounts.map(({subject_ref,...row})=>row),privateApi,privateDepartment,privateKey,policies,counts};
    if(stage){
      if(apply||counts.active||counts.resets||counts.handoffs)refuse('pending_activity');
      // The operator holds the public entrance before recording this snapshot.
      // The management API can still perform its normal model coverage checks.
      const oldPolicies=await policyRows(store,policies.map(row=>row.id));
      const journal={state:'staged',...(supervisedRelease?{supervisedRelease}:{}),privateDepartment,privateApi,privateKey,oldDedicated:dedicated??null,ids,head:await requestHead(store),originalBindings:await bindingState(store,ids),oldPolicies,policies};
      await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',journalSetting,JSON.stringify(journal));
      return {...preview,staged:true};
    }
    if(!apply)return preview;
    if(expectedDigest!==digest||!ready)refuse('preview_changed_or_policy_not_ready');
    if(counts.active||counts.handoffs||counts.resets||counts.stale)refuse('pending_activity');
    const cutover=await store.get("SELECT value::jsonb->>'companyId' id FROM harbor.gateway_settings WHERE name='auth.company-credential-cutover'");
    if(!cutover?.id)refuse('company_identity');
    const actor=createDepartmentScopeIssuer().superAdmin({credentialId:cutover.id,credentialVersion:0});
    const marker=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1 FOR UPDATE',journalSetting);
    if(!marker)refuse('missing_stage');
    const journal=JSON.parse(marker.value);
    if(journal.state!=='staged'||journal.privateDepartment!==privateDepartment||journal.privateApi!==privateApi||journal.privateKey!==privateKey||
      digestOf(journal.ids)!==digestOf(ids)||journal.head!==await requestHead(store)||journal.originalBindings!==await bindingState(store,ids))refuse('stage_changed');
    if(journal.policies.length!==policies.length||policies.some((row,i)=>{
      const prior=journal.policies[i];
      return prior.id!==row.id||row.version!==prior.version+Number(row.legacy!==prior.legacy||row.company!==prior.company);
    }))refuse('policies_changed');
    if(!dedicated)await store.run('INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,$2,$3,1)',privateDepartment,dedicatedSetting,JSON.stringify(dedicatedValue));
    journal.nextDedicated=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',privateDepartment,dedicatedSetting);
    journal.nextPolicies=await policyRows(store,policies.map(row=>row.id));
    journal.oldGrants=await store.all('SELECT * FROM harbor.company_pool_account_grants WHERE account_id=ANY($1::text[]) ORDER BY account_id',ids);
    journal.hadGuard=!!await store.get("SELECT 1 FROM harbor.gateway_settings WHERE name='schema.company-account-custody-grant'");
    await installCustodyGrantCheck(store,withMaintenance);
    const grants=createPostgresCompanyPoolAccountGrants(store);
    for(const row of subscriptions)await grants.update(actor,row.id,{enabled:true,expected_version:row.version??0});
    const changedBindings=await store.all(`UPDATE harbor.sessions s SET company_pool_grant_version=g.version
      FROM harbor.company_pool_account_grants g WHERE s.account_id=g.account_id AND g.enabled
      AND s.enabled=1 AND s.company_pool_grant_version IS NULL AND s.account_id=ANY($1::text[]) RETURNING s.id,s.route_version,s.account_id,s.company_pool_grant_version`,ids);
    if(changedBindings.length!==counts.bindings)refuse('bindings_changed');
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',companyAccountCustodySetting,JSON.stringify(manifest));
    Object.assign(journal,{state:'applied',changedBindings,appliedBindings:await bindingState(store,ids),manifestDigest:digestOf(manifest),
      grants:await store.all('SELECT * FROM harbor.company_pool_account_grants WHERE account_id=ANY($1::text[]) ORDER BY account_id',ids)});
    await store.run('UPDATE harbor.gateway_settings SET value=$2 WHERE name=$1',journalSetting,JSON.stringify(journal));
    return {...preview,applied:true,updatedBindings:changedBindings.length,manifestDigest:journal.manifestDigest};
  },{level:'REPEATABLE READ',readOnly:!apply&&!stage});
}
// Rollback changes only the versioned trigger definition; both versions can
// interpret persisted grants, sessions, and completed request attribution.
export async function switchCustodyGrantContract(store,mode,{expectedDigest},{withMaintenance=direct}={}){
  if(!['legacy','custody'].includes(mode)||!/^[a-f0-9]{64}$/.test(expectedDigest))refuse('arguments');
  return store.transaction(async()=>{
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)refuse('active_gateway');
    await lockPostgresRouting(store);
    if(!await verifyCompanyPoolSchema(store))refuse('missing_grants');
    const manifest=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1 FOR SHARE',companyAccountCustodySetting);
    if(!manifest||createHash('sha256').update(manifest.value).digest('hex')!==expectedDigest)refuse('manifest_changed');
    if(await store.get("SELECT 1 FROM harbor.requests WHERE status IN ('queued','running') LIMIT 1"))refuse('pending_activity');
    if(mode==='custody')await installCustodyGrantCheck(store,withMaintenance);
    else{
      const original=await readFile(new URL('./migrations/company-pool-account-grants.sql',import.meta.url),'utf8');
      const first=original.indexOf('CREATE FUNCTION harbor.verify_company_pool_account_grant()'),last=original.indexOf('$$;',first);
      if(first<0||last<0)refuse('missing_grants');
      await withMaintenance(()=>store.query(original.slice(first,last+3).replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION')));
      await store.run("DELETE FROM harbor.gateway_settings WHERE name='schema.company-account-custody-grant'");
    }
    if(!await verifyCompanyPoolSchema(store))refuse('invalid_contract');
    return {guard:mode};
  });
}
// Full rollback is valid only before live traffic resumes. Refuse an unsafe
// reversal when a new request, grant or binding would lose its attribution.
export async function rollbackCompanyCustody(store,{withMaintenance=direct}={}){
  return store.transaction(async()=>{
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)refuse('active_gateway');
    await lockPostgresRouting(store);await withMaintenance(()=>lockTables(store));
    const saved=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',journalSetting);
    if(!saved)refuse('missing_stage');
    const journal=JSON.parse(saved.value);
    if(journal.head!==await requestHead(store)||await store.get("SELECT 1 FROM harbor.requests WHERE status IN ('queued','running') LIMIT 1"))refuse('post_stage_traffic');
    const pending=await store.get(`SELECT EXISTS(SELECT 1 FROM harbor.account_reset_credit_operations WHERE status='pending'
      AND account_id=ANY($1::text[])) resets, EXISTS(SELECT 1 FROM harbor.session_handoffs WHERE status='waiting'
      AND (source_account_id=ANY($1::text[]) OR target_account_id=ANY($1::text[]))) handoffs`,journal.ids);
    if(pending.resets||pending.handoffs)refuse('pending_activity');
    const bindingDigest=journal.state==='applied'?journal.appliedBindings:journal.originalBindings;
    if(bindingDigest!==await bindingState(store,journal.ids))refuse('bindings_changed');
    const departments=journal.policies.map(row=>row.id);
    const current=await policyRows(store,departments);
    if(journal.state==='applied'){
      if(journal.nextDedicated){
        const row=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',journal.privateDepartment,dedicatedSetting);
        if(!row||digestOf(row)!==digestOf(journal.nextDedicated))refuse('private_binding_changed');
        if(!journal.oldDedicated)await withMaintenance(()=>store.run('DELETE FROM harbor.department_settings WHERE department_id=$1 AND name=$2',journal.privateDepartment,dedicatedSetting));
      }
      if(digestOf(current)!==digestOf(journal.nextPolicies))refuse('policies_changed');
      const grants=await store.all('SELECT * FROM harbor.company_pool_account_grants WHERE account_id=ANY($1::text[]) ORDER BY account_id',journal.ids);
      if(digestOf(grants)!==digestOf(journal.grants))refuse('grants_changed');
      if(!journal.hadGuard)await switchCustodyGrantContract(store,'legacy',{expectedDigest:journal.manifestDigest},{withMaintenance});
      const restored=await store.run(`UPDATE harbor.sessions s SET company_pool_grant_version=NULL
        FROM jsonb_to_recordset($1::jsonb) b(id text,account_id text,route_version bigint,company_pool_grant_version bigint)
        WHERE s.id=b.id AND s.route_version=b.route_version AND s.account_id=b.account_id
          AND s.company_pool_grant_version=b.company_pool_grant_version`,JSON.stringify(journal.changedBindings));
      if(restored.changes!==journal.changedBindings.length)refuse('bindings_changed');
      for(const row of grants){
        const old=journal.oldGrants.find(previous=>previous.account_id===row.account_id);
        if(!old)await withMaintenance(()=>store.run('DELETE FROM harbor.company_pool_account_grants WHERE account_id=$1',row.account_id));
        else if(digestOf(row)!==digestOf(old))await store.run('UPDATE harbor.company_pool_account_grants SET enabled=$2,version=$3,identity_epoch=$4,updated_at=$5 WHERE account_id=$1',row.account_id,old.enabled,old.version,old.identity_epoch,old.updated_at);
      }
      await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',companyAccountCustodySetting);
    }else if(journal.state==='staged'){
      // A partially completed batch can only have made one versioned policy
      // change per department after the snapshot was sealed.
      for(const row of current){
        const old=journal.policies.find(entry=>entry.id===row.department_id);
        if(!old||row.version<old.version||row.version>old.version+1)refuse('policies_changed');
        if(row.version===old.version+1&&(row.value.legacy!==false||(!journal.privateKey&&row.department_id===journal.privateDepartment?
          !(row.value.company>0&&row.value.department>0):row.value.company!==100)))refuse('policies_changed');
      }
    }else refuse('invalid_stage');
    for(const id of departments){
      const old=journal.oldPolicies.find(row=>row.department_id===id);
      if(!old)await withMaintenance(()=>store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",id));
      else await store.run(`INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,$2,$3,$4)
        ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value,version=EXCLUDED.version`,id,old.name,JSON.stringify(old.value),old.version);
    }
    await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',journalSetting);
    return {restored:true};
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [mode,privateDepartment,privateApi,privateKey,expectedDigest,...extra]=process.argv.slice(2);
  const switching=['--legacy-guard','--custody-guard'].includes(mode);
  const valid=mode==='--rollback'&&privateDepartment===undefined||switching&&privateApi===undefined&&privateKey===undefined&&expectedDigest===undefined||['--stage','--preview'].includes(mode)&&expectedDigest===undefined||mode==='--apply'&&expectedDigest!==undefined;
  if(!valid||extra.length||!process.env.HARBOR_DATABASE_URL){console.error('用法：--preview 部门ID 私有API账号ID 专用员工KeyID 或 --apply 部门ID 私有API账号ID 专用员工KeyID 核验摘要');process.exitCode=1;}
  else{
    const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1});
    try{console.log(JSON.stringify(mode==='--rollback'?await rollbackCompanyCustody(store):switching?await switchCustodyGrantContract(store,mode==='--legacy-guard'?'legacy':'custody',{expectedDigest:privateDepartment}):await transitionCompanyCustody(store,{privateDepartment,privateApi,privateKey,expectedDigest,stage:mode==='--stage'})));}catch(error){console.error(error.code??(/^company_custody_/.test(error.message)?error.message:'company_custody_failed'));process.exitCode=1;}finally{await store.close();}
  }
}
