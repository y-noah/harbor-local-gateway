import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {AppError,hash} from './store.mjs';
import {readConsumptionPolicy,consumptionSource,assertConsumptionSource,subscriptionFallbackDecision} from './consumption-policy.mjs';
import {createPostgresConsumptionPolicy,hasConsumptionApiRotation,verifyConsumptionPolicyAvailability} from './postgres-consumption-policy.mjs';
import {findPostgresResponseSession,lockPostgresRouting,createPostgresConsumptionRoutingScope} from './postgres-routing.mjs';

const fail=(code,message,status=409)=>{throw new AppError(status,message,code);};
// This adapter receives only the authenticated member and server-owned options.
// It chooses a route, never invokes a model or releases an execution lease.
export function createPostgresConsumptionRouting(store,{router,clock=Date.now,schemaAvailable}={}){
  if(typeof router?.resolve!=='function'||typeof router?.catalogCandidates!=='function'||schemaAvailable!==undefined&&typeof schemaAvailable!=='boolean'&&typeof schemaAvailable!=='function')throw new TypeError('consumption_routing_configuration');
  const access=createRoutingDepartments(store,{clock}),policies=createPostgresConsumptionPolicy(store,{clock}),tokens=new WeakMap(),used=new WeakSet();let availability;
  const available=async()=>{
    if(typeof schemaAvailable==='function'){const value=await schemaAvailable();if(typeof value!=='boolean')throw new TypeError('consumption_schema_availability_invalid');return value;}
    if(typeof schemaAvailable==='boolean')return schemaAvailable;
    availability??=verifyConsumptionPolicyAvailability(store).catch(error=>{availability=undefined;throw error;});return availability;
  };
  const transaction=()=>{if(!store.context.getStore())fail('database_transaction_required','来源路由必须位于请求受理事务',503);};
  async function read(member,{scope}={}){
    transaction();await access.resolve(scope,{member,write:true,employeeOnly:true});if(!member?.id||!member.key_id)fail('invalid_api_key','缺少已认证的Key身份',401);
    const schema=await available();
    if(!schema)return Object.freeze({...readConsumptionPolicy({}),schemaAvailable:false});
    return Object.freeze({...await policies.read(member.key_id,{memberId:member.id,lock:true}),schemaAvailable:true});
  }
  async function scoped(member,payload,headers,options,snapshot,{excludeRequestId=null,sourceOverride=null,expectedSession=null,expectedDedicated,exhaustedApi=new Set(),exhaustedCredentials=new Set(),requireRotationForApi=false}={}){
    const department=await access.resolve(options.scope,{member,write:true,employeeOnly:true});await lockPostgresRouting(store);
    const identity=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope:options.scope}),session=identity.session??(expectedSession&&!identity.fixed?await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses' FOR UPDATE",expectedSession.id,member.id):null);
    const view=await router.catalogCandidates({at:clock(),policy:snapshot.consumption_policy,model:payload.model,protocol:options.protocol??'responses',scope:options.scope,modelSupported:options.modelSupported});
    if(expectedDedicated&&(view.dedicated?.accountId!==expectedDedicated.accountId||
      view.dedicated.version!==expectedDedicated.version))
      fail('dedicated_api_binding_changed','专用 API Key 的账号或使用范围已变化');
    if(session)access.same(department,session);
    const usableApi=view.candidates.filter(item=>item.source==='api'&&!exhaustedApi.has(item.account.id)&&
      !exhaustedCredentials.has(item.account.api_secret_digest));
    for(const item of view.candidates)if(item.source==='api'&&exhaustedCredentials.has(item.account.api_secret_digest))exhaustedApi.add(item.account.id);
    if(requireRotationForApi&&usableApi.length)
      fail('consumption_api_rotation_pending','API Key 接续正在启用，请稍后重试',503);
    const api=view.sources.api;
    const exhausted=new Set([...api.quotaExhaustedIds,...exhaustedApi]);
    const apiEmpty=!api.accountIds.length||api.configuredIds.length>0&&api.configuredIds.every(id=>exhausted.has(id));
    const transferredBinding=!!session?.transfer_origin_department_id&&
      session.transfer_origin_department_id===session.account_pool_department_id&&
      session.transfer_origin_department_id!==department?.department_id;
    let source=sourceOverride;
    if(!source&&identity.fixed&&!transferredBinding){
      const bound=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL',session.account_id);
      if(!bound)fail('session_account_unavailable','会话绑定账号不可用',503);
      if(store.companyPoolPolicy&&department){
        if(!await store.companyPoolPolicy.owns(department,bound,session.company_pool_grant_version))fail('company_pool_fixed_scope_changed','固定会话的额度来源已停用，请重新选择');
      }else access.same(department,bound);
      source=assertConsumptionSource(snapshot.consumption_policy,bound);
    }
    if(!source){
      if(snapshot.consumption_policy==='api_only')source='api';
      else if(snapshot.consumption_policy==='subscription_only')source='subscription';
      else{
        if(usableApi.length)source='api';
        else{
          if(!apiEmpty)fail('consumption_api_unavailable','官方 API 账号暂时不可用，请稍后重试',503);
          source='subscription';
        }
      }
    }
    const automaticApi=source==='api'&&['api_only','api_first'].includes(snapshot.consumption_policy)&&!identity.fixed;
    const accountIds=new Set(automaticApi?usableApi.map(item=>item.account.id):view.sources[source].accountIds),bound=session&&await store.get('SELECT kind,auth_mode FROM harbor.accounts WHERE id=$1',session.account_id),changing=!!session&&(consumptionSource(bound)!==source||automaticApi&&!accountIds.has(session.account_id));
    if(changing&&identity.fixed&&!transferredBinding)fail('consumption_source_conflict','固定会话来源与当前Key配置冲突');
    const scope=createPostgresConsumptionRoutingScope({accountIds,source,rebind:changing,expectedSession:expectedSession??session,excludeRequestId,resumeSession:!!expectedSession,apiPolicy:snapshot.consumption_policy});
    const route=await router.resolve(member,payload,headers,{...options,consumptionScope:scope});assertConsumptionSource(snapshot.consumption_policy,route.account);
    if(consumptionSource(route.account)!==source)fail('consumption_source_conflict','返回账号不符合已选消耗来源');return {...route,dedicated:view.dedicated};
  }
  async function resolve(member,payload,headers={},options={}){
    const snapshot=await read(member,{scope:options.scope});
    const route=snapshot.consumption_policy==='inherit'?await router.resolve(member,payload,headers,options):await scoped(member,payload,headers,options,snapshot);
    const consumption=Object.freeze({...snapshot,consumption_source:consumptionSource(route.account),fallback:false});
    // Explicit API selection records the authenticated context for a safe retry.
    if(!snapshot.schemaAvailable||!(snapshot.consumption_policy==='api_first'||
      snapshot.consumption_policy==='api_only')||consumption.consumption_source!=='api'||
      (options.protocol??'responses')!=='responses')return {...route,consumption};
    const department=await access.resolve(options.scope,{member,write:true,employeeOnly:true});
    tokens.set(consumption,{memberId:member.id,keyId:member.key_id,sessionId:route.session.id,accountId:route.account.id,routeVersion:route.session.route_version,snapshot,account:Object.freeze({kind:route.account.kind,auth_mode:route.account.auth_mode}),payloadDigest:hash(JSON.stringify(payload)),protocol:options.protocol??'responses',departmentIdentity:access.identity(department),departmentScope:department,dedicated:route.dedicated});
    return {...route,consumption};
  }
  async function fallback({member,payload,headers={},options={},requestId,route,snapshot=route?.consumption,error,attempts,outputStarted,contextReplayable}={}){
    transaction();const department=await access.resolve(options.scope,{member,write:true,employeeOnly:true}),token=snapshot&&tokens.get(snapshot);
    if(!token||token.departmentIdentity!==access.identity(department)||department&&['credential_id','credential_version','member_id','member_version','department_version'].some(field=>token.departmentScope?.[field]!==department[field])||used.has(snapshot)||token.memberId!==member?.id||token.keyId!==member?.key_id||token.payloadDigest!==hash(JSON.stringify(payload))||token.protocol!==(options.protocol??'responses')||!token.snapshot.schemaAvailable)fail('consumption_fallback_conflict','备用来源缺少原受理身份');
    const apiRotation=hasConsumptionApiRotation(store);
    const decision=subscriptionFallbackDecision({policy:token.snapshot.consumption_policy,account:token.account,error,payload,attempts,outputStarted,contextReplayable,apiRotation});if(!decision.allowed)fail(decision.reason,'当前请求不满足安全备用条件');
    await lockPostgresRouting(store);
    const identity=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope:options.scope}),session=identity.session??await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses' FOR UPDATE",token.sessionId,member.id);
    if(session)access.same(department,session);
    if(identity.fixed)fail('consumption_source_conflict','固定会话不能自动改变消耗来源');
    if(!session||session.id!==token.sessionId||session.account_id!==token.accountId||session.route_version!==token.routeVersion)fail('session_route_conflict','会话绑定已变化');
    const request=await store.get('SELECT * FROM harbor.requests WHERE id=$1 AND member_id=$2 AND key_id=$3 FOR NO KEY UPDATE',requestId,member.id,member.key_id);
    if(request)access.same(department,request);
    const previous=request?.consumption_attempts,attempt=Array.isArray(previous)&&previous.at(-1);
    if(!request||!['queued','running'].includes(request.status)||request.session_id!==token.sessionId||request.account_id!==token.accountId||request.route_version!==token.routeVersion||request.consumption_policy!==token.snapshot.consumption_policy||request.consumption_policy_version!==token.snapshot.consumption_policy_version||request.consumption_fallback!==false||!Array.isArray(previous)||previous.length!==attempts+1||attempt.source!=='api'||attempt.account_id!==token.accountId||attempt.state!=='rejected'||attempt.usage_known!==true||attempt.error_code!=='upstream_quota_exhausted'||['input','output','cached'].some(field=>attempt[field]!==0)||request.handoff_input!=='replayable')fail('consumption_fallback_conflict','备用来源与原请求派发证据不一致');
    const exhaustedApi=new Set(previous.map(item=>item.account_id));
    const oldAccounts=apiRotation?await store.all("SELECT api_secret_digest FROM harbor.accounts WHERE id=ANY($1::text[]) AND auth_mode='openai_api' AND api_secret_digest IS NOT NULL",[...exhaustedApi]):[];
    const exhaustedCredentials=new Set(oldAccounts.map(row=>row.api_secret_digest));
    let next;
    try{next=await scoped(member,payload,headers,options,token.snapshot,{excludeRequestId:requestId,
      ...(!apiRotation?{sourceOverride:'subscription'}:{}),expectedSession:session,expectedDedicated:token.dedicated,
      exhaustedApi,exhaustedCredentials,requireRotationForApi:!apiRotation});
    }catch(nextError){
      if(token.snapshot.consumption_policy==='api_only'&&nextError.code==='no_account')throw error;
      throw nextError;
    }
    const source=consumptionSource(next.account);
    if(previous.some(item=>item.account_id===next.account.id))fail('consumption_fallback_conflict','本轮已确认该 API Key 额度不足');
    const consumption=Object.freeze({...token.snapshot,consumption_source:source,fallback:source==='subscription'});
    tokens.set(consumption,{...token,account:next.account,sessionId:next.session.id,accountId:next.account.id,
      routeVersion:next.session.route_version,dedicated:next.dedicated});
    used.add(snapshot);return {...next,consumption};
  }
  return {read,resolve,fallback,catalogCandidates:options=>router.catalogCandidates(options)};
}
