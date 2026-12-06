import {createHash} from 'node:crypto';
import {consumptionPolicies} from './consumption-policy.mjs';
import {createDepartmentScopeIssuer} from './department-access.mjs';
import {createPostgresCompanyPoolPolicy} from './postgres-company-pool-policy.mjs';
import {createPostgresCompanyPoolAccountGrants} from './postgres-company-pool-account-grants.mjs';
import {createPostgresRouter} from './postgres-routing.mjs';
import {prepareCompanyPoolRollout} from './postgres-company-pool-rollout.mjs';
import {transitionCompanyCustody,rollbackCompanyCustody} from './postgres-company-custody-transition.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {loadCompanyAccountCustody} from './postgres-company-account-custody.mjs';
import {verifyConsumptionPolicyAvailability} from './postgres-consumption-policy.mjs';

const need=(ok,code)=>{if(!ok)throw Object.assign(Error(code),{code:'company_custody_'+code});};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const issuer=createDepartmentScopeIssuer();
const fingerprintPattern=/^[a-f0-9]{64}$/;
const proofLifetimeMs=5*60*1000;

async function companySources(store){
  const router=createPostgresRouter(store),scope=store.companyPoolPolicy.companyScope;
  const groups=[];
  for(const policy of consumptionPolicies){
    const view=await router.catalogCandidates({scope,policy,protocol:'responses'});
    groups.push([policy,view.candidates.filter(row=>policy!=='api_first'||row.source==='api').map(({account})=>
      [account.id,account.department_id,account.home,account.route_epoch,account.quota_identity_epoch,account.company_pool_grant_version??null,
       account.auth_mode,account.api_weight,account.state,account.route_block]).sort((a,b)=>a[0].localeCompare(b[0]))]);
  }
  return digest(groups);
}
function verifiedFacts(evidence,now){
  need(evidence&&Number.isSafeInteger(evidence.at)&&evidence.at<=now&&now-evidence.at<proofLifetimeMs&&
    Array.isArray(evidence.models)&&evidence.models.length>0&&evidence.models.length<=1024,'coverage_unavailable');
  const facts=new Map(consumptionPolicies.map(policy=>[policy,{models:new Set(),candidates:0,failed:0}]));
  for(const row of evidence.models){
    need(Array.isArray(row)&&row.length===2&&facts.has(row[0])&&typeof row[1]==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(row[1]),'coverage_invalid');
    facts.get(row[0]).models.add(row[1]);facts.get(row[0]).candidates=1;
  }
  return facts;
}
export async function custodyReleaseOperation(store,action,input,{clock=Date.now,withMaintenance}={}){
  need(fingerprintPattern.test(input.release),'release_identity');
  const journal=await store.get("SELECT value::jsonb->>'supervisedRelease' release FROM harbor.gateway_settings WHERE name='operator.company-account-custody'");
  if(action==='custody-undo'){
    if(!journal)return {action,restored:true};
    need(journal.release===input.release,'different_release');
    return {action,...await rollbackCompanyCustody(store,{withMaintenance})};
  }
  need(!journal,'already_staged');
  store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store);
  store.companyPoolAccountGrants=createPostgresCompanyPoolAccountGrants(store);
  store.companyAccountCustody=await loadCompanyAccountCustody(store);
  const options={privateDepartment:input.privateDepartment,privateApi:input.privateApi,privateKey:input.privateKey};
  const current=await transitionCompanyCustody(store,options);
  const sources=await companySources(store);
  const status={action,digest:current.digest,sources,policies:current.policies,accounts:current.accounts,bindings:current.counts.bindings};
  if(action==='custody-preflight')return status;
  need(action==='custody-check'||action==='custody-apply','action');
  need(fingerprintPattern.test(input.digest)&&input.digest===current.digest&&fingerprintPattern.test(input.evidence?.sources)&&sources===input.evidence.sources,'sources_changed');
  need(input.companyPercent===100,'company_policy');
  const privateModels=input.evidence?.dedicatedModels;
  need(Array.isArray(privateModels)&&privateModels.length>0&&privateModels.length<=10000&&privateModels.every(model=>typeof model==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(model)),'private_catalog_unavailable');
  const facts=verifiedFacts(input.evidence,clock());
  const coverage=async()=>({facts,assertCurrent:async()=>need(await companySources(store)===sources,'sources_changed')});
  const ready=await verifyConsumptionPolicyAvailability(store);
  const dedicatedRoute={department:input.privateDepartment,key:input.privateKey,account:input.privateApi,models:privateModels};
  const prepareRollout=async id=>prepareCompanyPoolRollout(store,{id,enabled:true},{clock,readCoverage:coverage,consumptionReady:ready,dedicatedRoute});
  if(action==='custody-check'){
    for(const row of current.policies){
      const verify=await prepareRollout(row.id);await verify();
    }
    return {...status,checked:true};
  }
  need((await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired,'gateway_running');
  await store.query("SET LOCAL transaction_timeout='45s'");
  await transitionCompanyCustody(store,{...options,stage:true,supervisedRelease:input.release});
  const cutover=await store.get("SELECT value::jsonb->>'companyId' id FROM harbor.gateway_settings WHERE name='auth.company-credential-cutover'");
  need(cutover?.id,'management_identity');
  const actor=issuer.superAdmin({credentialId:cutover.id,credentialVersion:0});
  for(const row of current.policies){
    // The normal update checks a changing ratio. Adoption also changes the
    // available accounts when the department already uses 100% company.
    if(row.company===100&&!row.legacy){const verify=await prepareRollout(row.id);await verify();}
    const company=100;
    await store.companyPoolPolicy.update(actor,row.id,{company,department:100-company,expected_version:row.version},{prepareRollout,revalidate:async()=>need(clock()-input.evidence.at<proofLifetimeMs,'coverage_expired')});
  }
  const final=await transitionCompanyCustody(store,options);
  const result=await transitionCompanyCustody(store,{...options,expectedDigest:final.digest},{withMaintenance});
  need(clock()-input.evidence.at<proofLifetimeMs,'coverage_expired');
  return {...status,applied:result.applied,bindings:result.updatedBindings};
}
