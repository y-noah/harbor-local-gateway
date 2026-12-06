import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,request,wait,integration} from './device-fixture.mjs';

test('device TLS enrollment proves key possession, requires approval and rejects copied Key and forged headers',integration,async t=>fixture(t,async({store,devices,first,second,origin,plainOrigin,anon,enroll,approve,call})=>{
  assert.equal((await call(first.secret)).status,200);await assert.rejects(devices.policy(first.memberId,{mode:'enforced',expected_version:0}),{code:'device_not_verified'});
  const pending=await enroll(first.memberId,'合成受保护设备');assert.equal((await request(origin,'/api/device/enroll/register',{agent:anon,body:pending.payload})).status,403);const client=await approve(pending);
  const result=await call(first.secret,client);assert.equal(result.status,200);assert.match(result.raw.toString(),/response.completed/);const row=await store.get('SELECT device_id,device_name,device_auth_state,device_generation FROM harbor.requests WHERE device_id IS NOT NULL');assert.equal(row.device_id,pending.registration.device_id);assert.equal(row.device_name,'合成受保护设备');assert.equal(row.device_auth_state,'authenticated');assert.equal(row.device_generation,1);
  await devices.policy(first.memberId,{mode:'enforced',expected_version:0});assert.equal((await call(first.secret)).status,403);assert.equal((await request(plainOrigin,'/v1/responses',{headers:{authorization:'Bearer '+first.secret,'x-harbor-device-id':pending.registration.device_id,'ssl-client-verify':'SUCCESS'}})).status,403);assert.equal((await call(second.secret,client)).status,403);assert.equal((await call(first.secret,client)).status,200);
  const listed=await devices.list(new URLSearchParams({member_id:first.memberId}));assert.equal(listed.rows.length,1);assert.equal(listed.rows[0].fingerprint,pending.payload.fingerprint);for(const hidden of [pending.invitation.token,pending.registration.enrollment_token,'BEGIN CERTIFICATE','BEGIN PRIVATE KEY','enrollment_digest'])assert.ok(!JSON.stringify(listed).includes(hidden),hidden);
  await devices.saveKeyPolicy(first.keyId,{device_ids:[],expected_version:0});assert.equal((await call(first.secret,client)).status,403);await devices.saveKeyPolicy(first.keyId,{device_ids:null,expected_version:1});assert.equal((await call(first.secret,client)).status,200);
}));

test('setup device metadata persists for compatible requests and cannot authorize a restricted Key',integration,async t=>fixture(t,async({store,devices,first,plainOrigin,enroll,approve,call})=>{
 const digest='1'.repeat(32),header={'x-harbor-setup-device':'wsl:'+digest};
 const report=value=>request(plainOrigin,'/v1/responses',{headers:{authorization:'Bearer '+first.secret,'x-harbor-setup-device':value}});
 assert.equal((await report(header['x-harbor-setup-device'])).status,200);
 const row=await store.get("SELECT device_id,device_name,device_system,device_auth_state FROM harbor.requests WHERE device_name IS NOT NULL");
 assert.deepEqual(row,{device_id:null,device_name:'Harbor 客户端 '+digest,device_system:'WSL',device_auth_state:'compatible_unverified'});
 assert.equal((await report('bad-format')).status,200);
 assert.equal((await store.get("SELECT count(*) n FROM harbor.requests WHERE device_name IS NOT NULL")).n,1);
 const approved=await enroll(first.memberId,'合成正式设备'),client=await approve(approved);
 assert.equal((await call(first.secret,client,{headers:header})).status,200);
 assert.equal((await store.get("SELECT device_name FROM harbor.requests WHERE device_id=$1",approved.registration.device_id)).device_name,'合成正式设备');
 await devices.policy(first.memberId,{mode:'enforced',expected_version:0});
 assert.equal((await report(header['x-harbor-setup-device'])).status,403);
}));

test('device revocation is rechecked on reused TLS and queued dispatch while already dispatched streams finish',integration,async t=>fixture(t,async({store,devices,first,enroll,approve,call,setDispatchGate,setUpstreamGate,counters})=>{
  const enrollment=await enroll(first.memberId,'合成撤销设备'),client=await approve(enrollment);await call(first.secret,client);await devices.policy(first.memberId,{mode:'enforced',expected_version:0});let device=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',enrollment.registration.device_id);
  let release;setDispatchGate(new Promise(resolve=>{release=resolve;}));const before=(await store.get('SELECT COUNT(*) n FROM harbor.requests')).n,pending=call(first.secret,client);await wait(async()=> (await store.get('SELECT COUNT(*) n FROM harbor.requests')).n>before);await devices.update(device.id,{enabled:false,expected_version:device.version});release();assert.equal((await pending).status,403);assert.equal(counters().dispatched,1);setDispatchGate(null);
  device=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',device.id);await devices.update(device.id,{enabled:true,expected_version:device.version});let upstreamRelease;setUpstreamGate(new Promise(resolve=>{upstreamRelease=resolve;}));const active=call(first.secret,client);await wait(()=>counters().entered===2);device=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',device.id);await devices.update(device.id,{enabled:false,expected_version:device.version});upstreamRelease();const done=await active;assert.equal(done.status,200);assert.match(done.raw.toString(),/response.completed/);assert.equal((await call(first.secret,client)).status,403);setUpstreamGate(null);
}));

test('hardware change requires review and unavailable fingerprints need explicit credentials-only approval',integration,async t=>fixture(t,async({store,devices,first,enroll,approve,call})=>{
  const enrollment=await enroll(first.memberId,'合成指纹设备'),client=await approve(enrollment);await call(first.secret,client);await devices.policy(first.memberId,{mode:'enforced',expected_version:0});assert.equal((await call(first.secret,client,{headers:{'x-harbor-hardware':'a'.repeat(64)}})).status,403);assert.equal((await store.get('SELECT state FROM harbor.employee_devices WHERE id=$1',enrollment.registration.device_id)).state,'needs_review');
  const unknown=await enroll(first.memberId,'合成降级设备',{fingerprint:false});await assert.rejects(devices.approve(unknown.registration.device_id,{expected_version:0,credentials_only:false}),{code:'device_hardware_unverified'});const fallback=await approve(unknown,{credentialsOnly:true});const directory=await devices.list(new URLSearchParams({member_id:first.memberId}));assert.equal(directory.rows.find(row=>row.id===unknown.registration.device_id).fingerprint,null);const result=await call(first.secret,fallback);assert.equal(result.status,200);assert.equal((await store.get('SELECT device_auth_state FROM harbor.requests WHERE device_id=$1',unknown.registration.device_id)).device_auth_state,'unverified_hardware');
}));

test('device renewal preserves ID and history, revokes old generation, and replacement never revives old credentials',integration,async t=>fixture(t,async({store,devices,first,origin,anon,enroll,approve,call})=>{
  const {sign}=await import('node:crypto'),{deviceEnrollmentMessage}=await import('../device-proof.mjs');
  const original=await enroll(first.memberId,'合成续期设备'),oldClient=await approve(original);await call(first.secret,oldClient);await devices.policy(first.memberId,{mode:'enforced',expected_version:0});
  const invitation=await devices.invite({member_id:first.memberId,renews_device_id:original.registration.device_id}),challenge=await devices.challenge({invitation:invitation.token});
  const payload={...original.payload,invitation:invitation.token,challenge:challenge.challenge,nonce:challenge.nonce,scope:challenge.scope};payload.signature=sign('sha256',Buffer.from(deviceEnrollmentMessage(payload)),original.key).toString('base64');
  const renewed=await devices.register(payload);assert.equal(renewed.device_id,original.registration.device_id);assert.equal(renewed.state,'renewal_pending');assert.equal((await call(first.secret,oldClient)).status,200);
  let row=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',renewed.device_id);await devices.approve(row.id,{expected_version:row.version,credentials_only:false});assert.equal((await call(first.secret,oldClient)).status,403);
  const replacement=await enroll(first.memberId,'合成换机设备',{replaces:row.id});await approve(replacement);row=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',row.id);assert.equal(row.state,'replaced');
  const historical=await store.all('SELECT device_id,device_name,device_generation FROM harbor.requests WHERE status=\'ok\'');assert.equal(historical.length,2);assert.ok(historical.every(item=>item.device_id===row.id&&item.device_name==='合成续期设备'&&item.device_generation===1));
  const {createPostgresDeviceAccess}=await import('../postgres-device-access.mjs');const unconfigured=createPostgresDeviceAccess(store);assert.equal(unconfigured.status().issuerConfigured,false);await assert.rejects(unconfigured.register({...payload,invitation:(await devices.invite({member_id:first.memberId})).token}),{code:'device_invitation_invalid'});
  assert.equal((await call(first.secret)).status,403);
}));

test('hardware review keeps the installed certificate and late approval reopens bounded delivery',integration,async t=>fixture(t,async({store,devices,first,enroll,approve,call})=>{
  const original=await enroll(first.memberId,'合成复核恢复设备'),client=await approve(original);await call(first.secret,client);await devices.policy(first.memberId,{mode:'enforced',expected_version:0});
  await store.run('UPDATE harbor.employee_devices SET enrollment_expires=$1 WHERE id=$2',Date.now()-1,original.registration.device_id);const fingerprint='a'.repeat(64);assert.equal((await call(first.secret,client,{headers:{'x-harbor-hardware':fingerprint}})).status,403);let row=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',original.registration.device_id);await devices.approve(row.id,{expected_version:row.version,credentials_only:false});row=await store.get('SELECT * FROM harbor.employee_devices WHERE id=$1',row.id);assert.equal(row.credential_generation,1);assert.equal((await call(first.secret,client,{headers:{'x-harbor-hardware':fingerprint}})).status,200);
  const late=await enroll(first.memberId,'合成延迟批准设备');await store.run('UPDATE harbor.employee_devices SET enrollment_expires=$1 WHERE id=$2',Date.now()-1,late.registration.device_id);await devices.approve(late.registration.device_id,{expected_version:0,credentials_only:false});const status=await devices.enrollmentStatus({enrollment_token:late.registration.enrollment_token});assert.ok(status.certificate);assert.equal(status.state,'approved');
}));

test('lost renewal delivery can be cancelled without revoking current credentials',integration,async t=>fixture(t,async({store,devices,first,enroll,approve,call})=>{
  const {sign}=await import('node:crypto'),{deviceEnrollmentMessage}=await import('../device-proof.mjs');const original=await enroll(first.memberId,'合成续期丢包恢复'),client=await approve(original);await call(first.secret,client);
  const invitation=await devices.invite({member_id:first.memberId,renews_device_id:original.registration.device_id}),challenge=await devices.challenge({invitation:invitation.token}),payload={...original.payload,invitation:invitation.token,challenge:challenge.challenge,nonce:challenge.nonce,scope:challenge.scope};payload.signature=sign('sha256',Buffer.from(deviceEnrollmentMessage(payload)),original.key).toString('base64');const renewal=await devices.register(payload),row=await store.get('SELECT version FROM harbor.employee_devices WHERE id=$1',renewal.device_id);
  const cancelled=(await devices.handle('/api/admin/devices/'+renewal.device_id+'/cancel-renewal','POST',{expected_version:row.version})).value;assert.equal(cancelled.pending_renewal,false);assert.equal(cancelled.credential_generation,1);assert.equal((await call(first.secret,client)).status,200);await assert.rejects(devices.enrollmentStatus({enrollment_token:renewal.enrollment_token}),{code:'device_enrollment_invalid'});await assert.doesNotReject(devices.invite({member_id:first.memberId,renews_device_id:renewal.device_id}));
}));

test('device TLS shutdown can escalate a pending graceful drain to force without hanging',integration,async t=>fixture(t,async({store,first,call,closeTls,setUpstreamGate,counters})=>{
  let release;setUpstreamGate(new Promise(resolve=>{release=resolve;}));const pending=call(first.secret).then(value=>({value}),error=>({error}));await wait(()=>counters().entered===1);
  try{const graceful=closeTls();await closeTls({force:true});await graceful;assert.ok((await pending).error);}finally{release();setUpstreamGate(null);await wait(async()=> (await store.get('SELECT COUNT(*) n FROM harbor.requests WHERE ended IS NULL')).n===0);}
}));

test('legacy stable TEXT employee and Key IDs retain compatible and enforced device access',integration,async t=>fixture(t,async({store,devices,first,enroll,approve,call})=>{
  const memberId='legacy-member',keyId='platform-other';await store.run("INSERT INTO harbor.members SELECT (jsonb_populate_record(NULL::harbor.members,to_jsonb(m)||jsonb_build_object('id',$1::text))).* FROM harbor.members m WHERE id=$2",memberId,first.memberId);await store.run('UPDATE harbor.keys SET id=$1,member_id=$2 WHERE id=$3',keyId,memberId,first.keyId);
  assert.equal((await call(first.secret)).status,200);const policy=await devices.handle('/api/admin/members/'+memberId+'/device-policy','GET');assert.equal(policy.value.mode,'compatible');assert.ok((await devices.invite({member_id:memberId,allowed_key_ids:[keyId]})).token);const enrollment=await enroll(memberId,'合成旧ID设备'),client=await approve(enrollment);assert.equal((await call(first.secret,client)).status,200);await devices.handle('/api/admin/members/'+memberId+'/device-policy','PATCH',{mode:'enforced',expected_version:0});assert.equal((await call(first.secret)).status,403);assert.equal((await call(first.secret,client)).status,200);
  const listed=await devices.list(new URLSearchParams({member_id:memberId,key_id:keyId}));assert.equal(listed.rows.length,1);assert.equal(listed.rows[0].member_id,memberId);assert.equal((await devices.handle('/api/admin/keys/'+keyId+'/devices','PATCH',{device_ids:[enrollment.registration.device_id],expected_version:0})).status,200);
  await assert.rejects(devices.invite({member_id:'bad/id'}),{status:400});await assert.rejects(devices.invite({member_id:'x'.repeat(81)}),{status:400});assert.equal(await devices.handle('/api/admin/devices/'+memberId,'PATCH',{name:'不应匹配',expected_version:0}),null);
}));

for(const deviceState of ['approved','revoked','reissued'])test('first authenticated gateway request replays device verification under '+deviceState,integration,async t=>fixture(t,async({root,ca,store,database,encryptionKey,devices,first,enroll,approve})=>{
  const {createPostgresGateway}=await import('../postgres-gateway.mjs');
  const {createResponsesTransport}=await import('../responses.mjs');
  const {passwordHash}=await import('../auth.mjs');
  const {join}=await import('node:path');
  const enrollment=await enroll(first.memberId,'合成延后计量设备'),client=await approve(enrollment);
  const device=enrollment.registration.device_id;
  const verified=async()=>(await store.get('SELECT verified_request_at FROM harbor.employee_devices WHERE id=$1',device)).verified_request_at;
  const transport=createResponsesTransport({credentials:async()=>({token:'synthetic',accountId:'synthetic'}),version:async()=>'fixture',fetchImpl:async()=>new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'fixture',model:'gpt-6.1-sol',output:[],usage:{input_tokens:12,output_tokens:4}}})+'\n\n',{headers:{'content-type':'text/event-stream'}})});
  await store.run("INSERT INTO harbor.accounts(id,name,home,state,token_budget) VALUES('fixture-device','fixture','fixture-home','ready',1000000)");
  const {mkdir,writeFile}=await import('node:fs/promises');
  const dataDir=join(root,'gateway');await mkdir(dataDir,{mode:0o700});await writeFile(join(dataDir,'key-encryption.key'),encryptionKey,{mode:0o600});
  const app=await createPostgresGateway({database,env:{},dataDir,runtimeDir:join(root,'runtime'),devices:{tls:ca,issuer:ca.issuer},responsesTransport:transport,config:{port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash('synthetic')},recording:{enabled:false}});
  const finish=app.store.finish;
  try{
    const address=await app.deviceTls.listen();
    app.store.finish=async()=>{throw Error('fixture transient settlement outage');};
    const send=()=>request('https://127.0.0.1:'+address.port,'/v1/responses',{agent:client.agent,headers:{authorization:'Bearer '+first.secret,...client.headers},body:{model:'gpt-6.1-sol',input:'首次设备验证',stream:false}});
    const response=await send();
    assert.equal(response.status,200,JSON.stringify(response.value));assert.equal(response.headers['x-harbor-usage'],'pending');
    assert.equal(await verified(),null);
    assert.ok(app.meteringRecovery.status().files>0);
    if(deviceState==='revoked'){
      const {version}=await store.get('SELECT version FROM harbor.employee_devices WHERE id=$1',device);
      await devices.update(device,{enabled:false,expected_version:version});
    }
    if(deviceState==='reissued')await store.run('UPDATE harbor.employee_devices SET credential_generation=credential_generation+1 WHERE id=$1',device);
    app.store.finish=finish;
    await app.meteringRecovery.flush();
    const row=await store.get('SELECT id,ended,status,device_id,device_auth_state FROM harbor.requests WHERE id=$1',response.headers['x-harbor-request']);
    assert.equal(row.status,'ok');assert.equal(row.device_id,device);assert.equal(row.device_auth_state,'authenticated');
    const expected=deviceState==='approved'?row.ended:null;
    assert.equal(await verified(),expected);
    if(deviceState==='approved'){
      await devices.policy(first.memberId,{mode:'enforced',expected_version:0});
      const followup=await send();assert.equal(followup.status,200);assert.notEqual(followup.headers['x-harbor-usage'],'pending');
    }
    else await assert.rejects(devices.policy(first.memberId,{mode:'enforced',expected_version:0}),{code:'device_not_verified'});
    await app.store.finish(row.id,{status:'ok',input:12,output:4});
    assert.equal(await verified(),expected);
  }finally{app.store.finish=finish;await app.close();}
}));
