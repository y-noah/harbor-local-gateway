import {id} from './store.mjs';

// Application-defined UUIDv8 tag for API verification. Preserve the UUID
// shape upstream. Harbor generates ordinary sessions with randomUUID (v4).
const tag='8a91';
const verificationId=new RegExp('^[0-9a-f]{8}-[0-9a-f]{4}-'+tag+'-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
export function apiVerificationSessionId(){
  const value=id();
  return value.slice(0,14)+tag+value.slice(18);
}
export async function isApiVerificationSession(store,session){
  // Only inspect a trusted DB session. Rebinding assigns a new upstream
  // thread. Removing an account bumps route_version without rebinding.
  if(!session||session.protocol!=='responses'||session.upstream_thread!=null)return false;
  if(verificationId.test(session.id))return true;
  // Old API verification sessions had nightly scheduling off indefinitely.
  // This only narrows the lookup. Confirm the exact creation event, whose
  // clock reading may differ from created, before the first admitted request.
  if(session.nightly_enabled!==0||session.nightly_expires!==null)return false;
  const detail=JSON.stringify({sessionId:session.id,from:null,to:session.account_id,reason:'manual'});
  return !!await store.get(`SELECT 1 FROM harbor.audit
    WHERE action='session.route' AND detail=$1 AND at>=$2
      AND at<=COALESCE((SELECT started FROM harbor.requests WHERE session_id=$3 ORDER BY started LIMIT 1),9223372036854775807)
    ORDER BY at,id LIMIT 1`,detail,session.created,session.id);
}
