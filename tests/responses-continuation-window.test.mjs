import test from 'node:test';
import assert from 'node:assert/strict';
import {createContinuationWindow,createStreamCheckpoint} from '../responses-continuation-window.mjs';

test('continuation stays in the original employee, Key, department and route and expires',t=>{
 let at=10;const cache=createContinuationWindow(()=>at);t.after(()=>cache.close());
 const member={id:'synthetic-user',key_id:'synthetic-key',department_id:'synthetic-team'};
 const session={id:'synthetic-chat',account_id:'A',route_version:1};
 const route={requestId:'last-request',session,account:{id:'A',auth_mode:'subscription'}};
 const message={type:'message',role:'assistant',content:'可见答复'};
 const input={input:[{type:'compaction',encrypted_content:'synthetic-private'},{role:'user',content:'继续'}]};
 cache.confirm(route,member,'可见问题',[message]);
 assert.equal(cache.read(session,member,input).requestId,route.requestId);
 assert.doesNotMatch(JSON.stringify(cache.read(session,member,input)),/synthetic-private/);
 for(const change of [{id:'B'},{key_id:'B'},{department_id:'B'}])assert.equal(cache.read(session,{...member,...change},input),null);
 for(const change of [{id:'B'},{account_id:'B'},{route_version:2}])assert.equal(cache.read({...session,...change},member,input),null);
 assert.equal(cache.read(session,member,{input:[{type:'item_reference',id:'remote-id'}]}),null);
 at+=3600001;assert.equal(cache.read(session,member,input),null);
 for(const value of ['Authorization: Bearer synthetic-secret-value-0123456789012345','x'.repeat(512*1024)]){
   cache.confirm(route,member,value,[message]);assert.equal(cache.read(session,member,input),null);
 }
});

test('overload preserves only a verified next binding without renewing or replacing the turn',t=>{
 let at=0;const cache=createContinuationWindow(()=>at);t.after(()=>cache.close());
 const member={id:'user',key_id:'key',department_id:'dept'};
 const first={id:'session',account_id:'A',route_version:2};
 const next={...first,account_id:'B',route_version:3,handoff_requires_replay:1};
 const payload={input:'continue'};
 cache.confirm({session:first,account:{id:'A',auth_mode:'subscription'},requestId:'completed'},member,'start',[{role:'assistant',content:'answer'}]);
 at+=3599000;
 const move=(session,overloadedHandoff=true,rememberedRequestId='completed')=>
   cache.confirmRejection({session,rememberedRequestId,requestId:'failure'},'failed',{overloadedHandoff});
 move(next,false);move(next,true,'stale');
 for(const change of [{id:'elsewhere'},{route_version:4},{route_version:2},{account_id:'A'},{handoff_requires_replay:0}])move({...next,...change});
 assert.equal(cache.read(next,member,payload),null);
 assert.equal(cache.read(first,member,payload).requestId,'completed');
 move(next);
 assert.equal(cache.read(first,member,payload),null);
 for(const key of Object.keys(member))assert.equal(cache.read(next,{...member,[key]:'other'},payload),null);
 const retry=cache.read(next,member,payload);
 assert.equal(retry.requestId,'failure');assert.equal(retry.pendingReplay,true);
 assert.deepEqual(retry.payload.input.map(x=>x.content),['start','answer','continue']);
 at+=1000;assert.equal(cache.read(next,member,payload),null);
});

test('stream checkpoint requires all observed items to finish within the byte budget',()=>{
 const done=(c,i,text)=>c.observe({type:'response.output_item.done',output_index:i,item:{type:'message',content:text}});
 const checkpoint=createStreamCheckpoint();
 done(checkpoint,1,'second');assert.equal(checkpoint.output(),null);
 done(checkpoint,0,'first');assert.deepEqual(checkpoint.output().map(item=>item.content),['first','second']);
 checkpoint.observe({type:'response.output_text.delta',output_index:2,delta:'partial'});assert.equal(checkpoint.output(),null);
 done(checkpoint,2,'x'.repeat(512*1024));assert.equal(checkpoint.output(),null);
});
