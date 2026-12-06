import {companyPoolDepartmentId} from './department-access.mjs';

// Two current logins for the same verified subscription share one weight.
export function companyWeightGroups(accounts){
  const members=new Map(accounts.map(account=>[account.id,account.company_account_group??account.id]));
  function rank(account){
    if(account.removed_at!=null)return 6;
    if(!account.enabled)return 5;
    const ready=['ready','degraded'].includes(account.state)&&(!account.route_block||account.route_block==='quota_exhausted');
    return (ready?0:2)+Number(account.department_id!==companyPoolDepartmentId);
  }
  function preferred(subset){
    const representatives=new Map();
    for(const account of subset){
      const group=members.get(account.id),prior=representatives.get(group);
      if(!prior||rank(account)<rank(prior)||rank(account)===rank(prior)&&account.id<prior.id)representatives.set(group,account);
    }
    return representatives;
  }
  return {members,representatives:preferred(accounts),preferred};
}

export function companySubscriptionDistribution(accounts,distribution,classifications,{modelSupported,discoverModels}={}){
  const groups=companyWeightGroups(accounts);
  const manual=distribution.configuration.mode==='manual';
  const configured=new Map(),weightsByAccount=distribution.configuration.weights;
  if(manual)for(const account of accounts){
    if(account.removed_at!=null||!Object.hasOwn(weightsByAccount,account.id))continue;
    const group=groups.members.get(account.id),primary=groups.representatives.get(group);
    if(account.id===primary.id||!configured.has(group))configured.set(group,weightsByAccount[account.id]);
  }
  const configuredWeight=account=>configured.get(groups.members.get(account.id));
  const paused=new Set(accounts.filter(account=>account.auth_mode!=='openai_api'&&manual&&configuredWeight(account)===0)
    .map(account=>account.id));
  const ready=accounts.filter(a=>!paused.has(a.id)&&a.enabled&&!a.removed_at&&['ready','degraded'].includes(a.state)&&
    (!a.route_block||a.route_block==='quota_exhausted')&&(!modelSupported||modelSupported(a)));
  const admitted=new Set(distribution.eligible.map(row=>row.id));
  const ordinary=ready.filter(a=>admitted.has(a.id)&&['package','package_compatibility'].includes(classifications.get(a.id)?.mode));
  const extra=ready.filter(a=>classifications.get(a.id)?.mode==='auto_extra');
  const manualMixedExtra=manual&&ordinary.length>0&&!discoverModels;
  const subscriptions=ordinary.length&&!discoverModels
    ?[...ordinary,...(manualMixedExtra?extra.filter(account=>configuredWeight(account)>0):[])]
    :[...ordinary,...extra];
  // Catalog discovery precedes model support checks. Probe each authorized
  // credential so a model offered only by an alternate login is discoverable.
  const chosen=discoverModels?new Map(subscriptions.map(a=>[a.id,a])):groups.preferred(subscriptions);
  const apis=ready.filter(a=>a.auth_mode==='openai_api'&&admitted.has(a.id)&&a.api_weight>0&&!a.route_block);
  const eligible=[...chosen.values(),...apis];
  const score=a=>{
    if(discoverModels||!ordinary.length)return 1;
    if(manual)return configuredWeight(a)??0;
    return distribution.system.weights.get(a.id)??1;
  };
  const total=[...chosen.values()].reduce((sum,a)=>sum+score(a),0);
  const apiTotal=apis.reduce((sum,a)=>sum+a.api_weight,0),subscriptionShare=Math.max(0,100-apiTotal);
  const weights=new Map(accounts.map(a=>[a.id,0]));
  for(const a of chosen.values())weights.set(a.id,subscriptionShare*(total?score(a)/total:1/chosen.size));
  for(const a of apis)weights.set(a.id,chosen.size?a.api_weight:100*a.api_weight/apiTotal);
  const sourceRows=new Map(distribution.accounts.map(a=>[a.id,a]));
  const displayGroups=new Map();
  for(const a of accounts){
    const primary=groups.representatives.get(groups.members.get(a.id));
    if(!displayGroups.has(primary.id))displayGroups.set(primary.id,[]);
    displayGroups.get(primary.id).push(a.id);
  }
  const display=Array.from(groups.representatives,([group,primary])=>{
    const source=chosen.get(group)??primary;
    const original=sourceRows.get(primary.id);
    return {...original,id:primary.id,name:primary.name,effective:weights.get(source.id),automatic:manual?original.automatic:weights.get(source.id)};
  });
  const mode=apis.length?'api_mixed':manual?'manual':'auto';
  return {...distribution,mode,subscriptionMode:manual?'manual':'auto',eligible,weights,displayGroups,pausedSubscriptions:paused,manualMixedExtra,accounts:display};
}
