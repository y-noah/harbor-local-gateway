export const autoExtraSettingName=id=>'account_auto_extra:'+id;

export async function autoExtraAccounts(store,accounts){
 const eligible=accounts.filter(account=>account.kind==='codex'&&account.auth_mode==='subscription');
 if(!eligible.length)return new Set();
 const rows=await store.all('SELECT name FROM harbor.gateway_settings WHERE name=ANY($1::text[]) AND value=$2',eligible.map(account=>autoExtraSettingName(account.id)),'true');
 return new Set(rows.map(row=>row.name.slice('account_auto_extra:'.length)));
}
