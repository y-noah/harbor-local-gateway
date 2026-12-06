const evidence = new WeakMap();
export const executionIdentity = row => evidence.get(row);

// Both the account and its verified peers come from one PostgreSQL statement.
// Strip the internal aliases before handing an account to any adapter.
export async function readExecutionAccount(store, id, {ready=false, dispatch=false}={}) {
  const fields=dispatch?'id,kind,auth_mode,enabled,state,removed_at,route_epoch,route_block,quota_json':'a.*';
  const condition=ready?" AND enabled=1 AND removed_at IS NULL AND state IN ('ready','degraded')":"";
  const lock=dispatch?' FOR UPDATE OF a':' FOR SHARE OF a';
  const verified=store.verifiedExecutionAccounts;
  const projection=verified?`, a.quota_identity_epoch AS execution_epoch,
    CASE WHEN a.kind='codex' AND a.auth_mode='subscription' THEN (
      SELECT jsonb_build_object('ref', b.subject_ref, 'peers', (
        SELECT jsonb_object_agg(p.account_id, p.identity_epoch::text)
        FROM harbor.account_reset_credit_bindings p
        JOIN harbor.accounts pa ON pa.id=p.account_id AND pa.quota_identity_epoch=p.identity_epoch
        WHERE p.subject_ref=b.subject_ref AND pa.kind='codex' AND pa.auth_mode='subscription'))
      FROM harbor.account_reset_credit_bindings b
      WHERE b.account_id=a.id AND b.identity_epoch=a.quota_identity_epoch
    ) END AS execution_proof`:'';
  const row=await store.get('SELECT '+fields+projection+' FROM harbor.accounts a WHERE a.id=$1'+condition+lock,id);
  if(row&&verified){
    evidence.set(row,{epoch:String(row.execution_epoch),proof:row.execution_proof});
    delete row.execution_epoch;
    delete row.execution_proof;
  }
  return row;
}
