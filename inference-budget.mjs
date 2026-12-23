import {checkAdmissionLayer} from './request-queue-observation.mjs';
import {AppError} from './store.mjs';

// Synchronous reservations can be made inside a short admission transaction.
// No database connection or model is held while waiting for another permit.
export const defaultInferenceConcurrency=200;

export function createInferenceBudget({maxConcurrent=defaultInferenceConcurrency,maxPerMember=Math.min(8,maxConcurrent),maxPerAccount=Math.min(24,maxConcurrent),maxCli=Math.min(4,maxConcurrent),maxCliPerMember=Math.min(2,maxCli,maxPerMember),maxCliPerAccount=Math.min(2,maxCli,maxPerAccount)}={}){
  if(![maxConcurrent,maxPerMember,maxPerAccount,maxCli,maxCliPerMember,maxCliPerAccount].every(value=>Number.isInteger(value)&&value>=1&&value<=4096)||maxPerMember>maxConcurrent||maxPerAccount>maxConcurrent||maxCli>maxConcurrent||maxCliPerMember>Math.min(maxCli,maxPerMember)||maxCliPerAccount>Math.min(maxCli,maxPerAccount))throw new AppError(503,'模型执行资源配置无效','inference_configuration');
  let windowPeak=0,windowAccountPeak=0,windowAccountRejections=0;
  let active=0,cliActive=0,rejected=0,peak=0,cliPeak=0;const members=new Map(),accounts=new Map(),listeners=new Set();
  const leases=new Set();
  function sharedSlots(proof, own){
    if(!proof)return 0;
    let count=0;
    for(const lease of leases){
      if(lease===own)continue;
      // Existing leases keep their verified identity across credential changes.
      // Previously unidentified peers count once their exact generation is proved.
      if(lease.ref===proof.ref || (!lease.ref && Object.hasOwn(proof.peers,lease.accountId) && proof.peers[lease.accountId]===lease.epoch))count++;
    }
    return count;
  }
  function accountOccupancy(accountId,identity){
    const local=accounts.get(accountId)?.active??0;
    return local>=maxPerAccount?local:Math.max(local,sharedSlots(identity?.proof));
  }
  function accountAvailable(accountId,identity){
    const occupancy=accountOccupancy(accountId,identity);
    windowAccountPeak=Math.max(windowAccountPeak,occupancy);
    return occupancy<maxPerAccount;
  }
  function recordAccountCapacityRejection(){rejected++;windowAccountRejections++;}
  function takeWindow(){
    const snapshot={active,peak:windowPeak,account_peak:windowAccountPeak,account_rejections:windowAccountRejections,max_active:maxConcurrent,max_per_account:maxPerAccount};
    windowPeak=active;
    windowAccountPeak=0;
    windowAccountRejections=0;
    for(const account of accounts.values())windowAccountPeak=Math.max(windowAccountPeak,account.active);
    const shared=new Map();
    for(const {ref} of leases){
      if(!ref)continue;
      const count=(shared.get(ref)||0)+1;
      shared.set(ref,count);
      windowAccountPeak=Math.max(windowAccountPeak,count);
    }
    return snapshot;
  }
  function acquire({memberId,accountId,identity,cli=false,requireIdle=false}){
    checkAdmissionLayer('execution');
    if([memberId,accountId].some(value=>typeof value!=='string'||!value||value.length>256)||typeof cli!=='boolean'||typeof requireIdle!=='boolean')throw new AppError(503,'模型执行资源归属无效','inference_configuration');
    const member=members.get(memberId)||{active:0,cli:0},account=accounts.get(accountId)||{active:0,cli:0};
    let occupancy;
    if(active>=maxConcurrent||member.active>=maxPerMember||(occupancy=accountOccupancy(accountId,identity))>=maxPerAccount||requireIdle&&account.active||cli&&(cliActive>=maxCli||member.cli>=maxCliPerMember||account.cli>=maxCliPerAccount)){
      if(occupancy>=maxPerAccount){windowAccountPeak=Math.max(windowAccountPeak,occupancy);recordAccountCapacityRejection();}
      else rejected++;
      return null;
    }
    members.set(memberId,member);accounts.set(accountId,account);active++;member.active++;account.active++;if(cli){cliActive++;member.cli++;account.cli++;}peak=Math.max(peak,active);cliPeak=Math.max(cliPeak,cliActive);let released=false;
    windowPeak=Math.max(windowPeak,active);
    windowAccountPeak=Math.max(windowAccountPeak,occupancy+1);
    const lease={accountId,epoch:identity?.epoch,ref:identity?.proof?.ref};
    leases.add(lease);
    const release=()=>{if(released)return;released=true;leases.delete(lease);active--;member.active--;account.active--;if(cli){cliActive--;member.cli--;account.cli--;}if(!member.active)members.delete(memberId);if(!account.active)accounts.delete(accountId);for(const listener of [...listeners])try{listener();}catch{}};
    release.verifyIdentity=current=>{
      if(released||lease.epoch!==current?.epoch||(lease.ref&&lease.ref!==current?.proof?.ref))throw new AppError(409,'账号身份已变化，请重新请求','session_route_conflict');
      const shared=sharedSlots(current?.proof,lease);
      if(shared>=maxPerAccount){windowAccountPeak=Math.max(windowAccountPeak,shared);recordAccountCapacityRejection();throw new AppError(429,'账号执行容量已满，请稍后重试','inference_capacity_busy');}
      if(current?.proof)windowAccountPeak=Math.max(windowAccountPeak,shared+1);
      lease.ref=current?.proof?.ref;
    };
    return release;
  }
  return {acquire,accountOccupancy,accountAvailable,takeWindow,cliAccountAvailable:accountId=>accountAvailable(accountId)&&(accounts.get(accountId)?.cli??0)<maxCliPerAccount,recordAccountCapacityRejection,mayHaveFullAccounts:()=>active>=maxPerAccount,onRelease:listener=>{listeners.add(listener);return ()=>listeners.delete(listener);},status:()=>({active,cliActive,peak,cliPeak,rejected,members:members.size,accounts:accounts.size,maxConcurrent,maxPerMember,maxPerAccount,maxCli,maxCliPerMember,maxCliPerAccount})};
}
