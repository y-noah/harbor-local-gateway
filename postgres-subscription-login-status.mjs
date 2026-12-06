import {quotaFreshnessMs} from './balancing.mjs';

const prefix='account_subscription_login:';
const statusNames=new Set(['verified','rejected','not_logged_in','unverified']);
export const subscriptionLoginSetting=id=>prefix+id;
export const isCodexSubscription=account=>account.kind==='codex'&&account.auth_mode==='subscription';

export async function saveSubscriptionLoginStatus(store,account,status,checked){
  const value=JSON.stringify({status,checked,routeEpoch:account.route_epoch});
  await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
    ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,subscriptionLoginSetting(account.id),value);
}

export async function readSubscriptionLoginStatuses(store,accounts,at){
  const subscriptions=accounts.filter(isCodexSubscription);
  if(!subscriptions.length)return new Map();
  const rows=await store.all('SELECT name,value FROM harbor.gateway_settings WHERE name=ANY($1::text[])',
    subscriptions.map(account=>subscriptionLoginSetting(account.id)));
  const saved=new Map(rows.map(row=>[row.name,row.value]));
  return new Map(subscriptions.map(account=>{
    let verified,quota;
    try{verified=JSON.parse(saved.get(subscriptionLoginSetting(account.id)));}catch{}
    try{quota=typeof account.quota_json==='string'?JSON.parse(account.quota_json):account.quota_json;}catch{}
    if(account.state==='login')return [account.id,'login'];
    const checked=quota?.checked,fresh=Number.isFinite(checked)&&checked>=at-quotaFreshnessMs&&Array.isArray(quota?.windows)&&
      quota.windows.some(window=>Number.isFinite(window.reset)&&window.reset>at);
    if(verified?.routeEpoch===account.route_epoch&&statusNames.has(verified?.status)&&Number.isFinite(verified?.checked)&&
      (!fresh||checked<=verified.checked))return [account.id,
        verified.status==='verified'&&verified.checked<at-quotaFreshnessMs?'unverified':verified.status];
    if(account.route_block==='login_expired')return [account.id,'rejected'];
    if(account.state==='offline')return [account.id,'not_logged_in'];
    return [account.id,fresh?'verified':'unverified'];
  }));
}
