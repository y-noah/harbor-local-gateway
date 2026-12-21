import {readOutputJson} from './output-budget.mjs';

const refreshInterval=60000,maximumAge=180000;

async function fetchUsdBalance(credential,fetchImpl){
  const url=new URL(credential.baseUrl);
  if(url.protocol!=='https:'||url.username||url.password||!/(^|\/)v1\/?$/.test(url.pathname))return null;
  const response=await fetchImpl(url.origin+url.pathname.replace(/\/$/,'')+'/usage',{
    headers:{authorization:'Bearer '+credential.token,accept:'application/json'},
    redirect:'error',signal:AbortSignal.timeout(6000)
  });
  if(!response.ok){await response.body?.cancel();return null;}
  const usage=await readOutputJson(response,{maxBytes:2097152});
  if(usage?.unit!=='USD'||usage.isValid===false||typeof usage.balance!=='number'||!Number.isFinite(usage.balance))return null;
  return usage.balance;
}

export function createExternalApiBalances({listAccounts,readCredential,fetchImpl=fetch,clock=Date.now}){
  const entries=new Map();
  let inFlight;
  async function fetchAccount(account){
    const prior=entries.get(account.id);
    if(prior?.epoch===account.route_epoch&&clock()-prior.attemptedAt<refreshInterval)return;
    let amount;
    try{amount=await fetchUsdBalance(await readCredential(account.id),fetchImpl);}catch{}
    const attemptedAt=clock();
    const balance=amount==null
      ?prior?.epoch===account.route_epoch?prior.balance:null
      :{currency:'USD',amount,checked_at:attemptedAt};
    entries.set(account.id,{epoch:account.route_epoch,attemptedAt,balance});
  }
  async function refreshAll(){
    const accounts=await listAccounts();
    const ids=new Set(accounts.map(account=>account.id));
    for(const id of entries.keys())if(!ids.has(id))entries.delete(id);
    for(let index=0;index<accounts.length;index+=4)await Promise.all(accounts.slice(index,index+4).map(fetchAccount));
  }
  return {
    refresh(){return inFlight??=(refreshAll().finally(()=>{inFlight=null;}));},
    read(id,epoch){
      const entry=entries.get(id);
      return entry?.epoch===epoch&&entry.balance&&clock()-entry.balance.checked_at<=maximumAge?entry.balance:null;
    }
  };
}
