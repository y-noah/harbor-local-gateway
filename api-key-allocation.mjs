import {routingAllocation} from './balancing.mjs';

const defaults=Object.freeze({enabled:false,weights:{},version:0});
// Legacy weights never participate in round robin. Preserve the empty field
// on the wire and in storage so previous versions can read the configuration.
export function apiKeyAllocationPolicy(saved){
 if(saved===undefined)return defaults;
 if(!saved||typeof saved.enabled!=='boolean'||!Number.isSafeInteger(saved.version)||saved.version<0)return null;
 return {enabled:saved.enabled,version:saved.version,weights:{}};
}

export function apiKeyAllocationWeights(policy,accounts){
 if(!policy.enabled||!accounts.length)return new Map();
 return new Map(accounts.map(account=>[account.id,100/accounts.length]));
}

export function selectApiKey(policy,distribution,candidates,previous){
 if(!policy.enabled||!candidates.length)return {};
 if(candidates.length===1)return {selected:candidates[0]};
 return routingAllocation({...distribution,eligible:candidates,weights:apiKeyAllocationWeights(policy,candidates),
  mode:'api_round_robin',configuration:{version:policy.version}},previous);
}
