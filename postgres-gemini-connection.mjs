export async function markGeminiLoginRequired(store,account,error){
  if(error?.code!=='gemini_subscription_login_required')return;
  let checked=null;
  try{checked=JSON.parse(account.quota_json)?.google_connection_check??null;}catch{}
  // A refresh or a new authorization can finish while a request is in flight.
  await store.run(`UPDATE harbor.accounts SET state='offline',last_error=$1
    WHERE id=$2 AND kind='gemini' AND auth_mode='platform' AND state='ready'
      AND enabled=1 AND removed_at IS NULL AND route_epoch=$3
      AND (quota_json::jsonb->>'google_connection_check') IS NOT DISTINCT FROM $4`,
    'Google 订阅授权已失效，请重新登录',account.id,account.route_epoch,checked);
}
