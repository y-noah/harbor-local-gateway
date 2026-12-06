import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {certificateFixture,clientKey} from './device-fixture.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {passwordHash} from '../auth.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {createPostgresRecordingJobs} from '../postgres-recording-jobs.mjs';
import {createRecordingStorageMonitor,recordingStorageConfiguration} from '../postgres-recording-storage.mjs';
import {createCandidateMtlsTestBridge} from '../ci/postgres-mtls-test-bridge.mjs';
import {qualifyCandidateExtraUsage} from '../ci/postgres-extra-qualification.mjs';
import {candidateCliConfiguration,qualifyCandidateCli} from '../ci/postgres-cli-qualification.mjs';
import {candidateFailureDiagnostic} from '../ci/postgres-candidate-check.mjs';
import {candidateCondition,qualifyCandidateWorkerRecordings,verifyCandidateBodyExport} from '../ci/postgres-recording-qualification.mjs';
test('candidate failure diagnostics expose fixed phases and scalar assertions without messages or credentials',()=>{
 const secret='synthetic-secret-token';
 const error=new assert.AssertionError({actual:200,expected:202,message:'Authorization Bearer '+secret});
 error.stderr='private subprocess output '+secret;
 error.stack='AssertionError: '+secret+'\n    at sensitive (/tmp/'+secret+'.mjs:1:2)\n    at qualify (/app/ci/postgres-department-qualification.mjs:17:9)';
 const diagnostic=candidateFailureDiagnostic(error,'departments');
 assert.deepEqual(diagnostic,{event:'harbor_candidate_failure',phase:'departments',name:'AssertionError',code:'ERR_ASSERTION',actual:200,expected:202,source:'/app/ci/postgres-department-qualification.mjs:17:9'});
 assert.ok(!JSON.stringify(diagnostic).includes(secret));
 error.actual={token:secret};error.expected=secret;error.name=secret;error.code=secret;error.stack='Error: '+secret+'\n    at /app/'+secret+'.mjs:1:2';
 assert.deepEqual(candidateFailureDiagnostic(error,secret),{event:'harbor_candidate_failure',phase:'unknown',name:'Error'});
 error.name='AssertionError';error.actual=false;error.expected=true;error.code='ERR_ASSERTION';
 assert.deepEqual(candidateFailureDiagnostic(error,'preflight'),{event:'harbor_candidate_failure',phase:'preflight',name:'AssertionError',code:'ERR_ASSERTION',actual:false,expected:true});
});
const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB,binary=process.env.HARBOR_CANDIDATE_CODEX_BINARY;
test('candidate CLI redirects the actual example provider and remote catalog to its private bridge and retains local-token headers',async()=>{
  const example=await readFile(new URL('../clients/harbor.example.toml',import.meta.url),'utf8'),origin='http://127.0.0.1:46731',config=candidateCliConfiguration(example,origin);
  for(const [key,path] of [['base_url','/v1'],['model_catalog_url','/v1/codex/models']]){
    const values=[...config.matchAll(new RegExp('^'+key+' = "([^"\\n]+)"$','gm'))];
    assert.equal(values.length,1);const endpoint=new URL(values[0][1]);assert.equal(endpoint.origin,origin);assert.equal(endpoint.pathname,path);
  }
  assert.match(config,/\[model_providers\.harbor\.env_http_headers\]\n"X-Harbor-Local-Token" = "HARBOR_DEVICE_LOCAL_TOKEN"/);
  assert.match(config,/\[features\]\ncode_mode = true\n/);
  assert.match(config,/^env_key = "HARBOR_API_KEY"$/m);assert.match(config,/^wire_api = "responses"$/m);assert.match(config,/^model_provider = "harbor"$/m);
  for(const key of ['base_url','model_catalog_url'])assert.throws(()=>candidateCliConfiguration(example.replace(new RegExp('^'+key+' = .*\\n','m'),''),origin),/both provider endpoints/);
});
async function freePort(){const server=net.createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;}
test('CI-only Node mTLS bridge validates its local token and strips it before the real TLS listener',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-ci-mtls-unit-'));let ca,server,bridge;const seen=[];
  try{ca=await certificateFixture(directory);const client=await clientKey(directory,'bridge-client'),issued=await ca.issuer.issue({csr:client.csr,deviceId:randomUUID(),generation:1}),localToken=randomBytes(32).toString('base64url');server=https.createServer({key:ca.key,cert:ca.cert,ca:ca.ca,requestCert:true,rejectUnauthorized:true},(req,res)=>{seen.push({authorized:req.client.authorized,headers:req.headers,url:req.url});req.resume();res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='https://127.0.0.1:'+server.address().port;bridge=await createCandidateMtlsTestBridge({origin,ca:ca.ca,cert:issued.certificate,key:client.key,localToken,hardware:'a'.repeat(64),installation:'b'.repeat(64)});
    for(const headers of [{},{'x-harbor-local-token':'wrong'},{'x-harbor-local-token':localToken,origin:bridge.origin}])assert.equal((await fetch(bridge.origin+'/api/me',{headers})).status,403);assert.equal(seen.length,0);const response=await fetch(bridge.origin+'/v1/codex/models?client_version=0.160.1',{headers:{'x-harbor-local-token':localToken,'x-harbor-device-id':'forged','x-harbor-hardware':'forged',authorization:'Bearer synthetic-member-key'}});assert.equal(response.status,200);await response.text();assert.equal(seen.length,1);assert.equal(seen[0].authorized,true);assert.equal(seen[0].headers['x-harbor-local-token'],undefined);assert.equal(seen[0].headers['x-harbor-device-id'],undefined);assert.equal(seen[0].headers['x-harbor-hardware'],'a'.repeat(64));assert.equal(seen[0].headers['x-harbor-installation'],'b'.repeat(64));assert.equal(seen[0].url,'/v1/codex/models?client_version=0.160.1');assert.equal(bridge.status().scope,'node-private-ci-mtls-not-windows-cng');assert.equal((await fetch(bridge.origin+'/api/admin/state',{headers:{'x-harbor-local-token':localToken}})).status,403);assert.equal(seen.length,1);
  }finally{await bridge?.close();if(server)await new Promise(resolve=>server.close(resolve));await ca?.issuer.close();await rm(directory,{recursive:true,force:true});}
});
test('candidate recording qualification refuses fake or inline workers before reading any recording',async()=>{
  let reads=0;await assert.rejects(qualifyCandidateWorkerRecordings({workerChild:{pid:process.pid,spawnargs:['postgres-worker.mjs']},store:{get:()=>{reads++;}},backend:{},expected:{requestIds:[]}}),/actual independent Worker/);assert.equal(reads,0);await assert.rejects(qualifyCandidateCli({version:'0.166.0'}),/0.160.1/);
});
test('R72 complete metadata and global text cannot conceal one missing or expired exported body',()=>{
  const ids=Array.from({length:6},(_,index)=>'synthetic-request-'+index),expected={requestIds:ids,memberId:'synthetic-member',deviceId:'synthetic-device',expectedUserText:'synthetic current user',expectedAssistantText:'synthetic final assistant'},rows=ids.map(id=>({id,price_state:'priced',price_version:'synthetic-price',total_atoms:'0'})),sourceCounts=new Map(ids.map(id=>[id,1])),lines=[];
  for(const [index,id] of ids.entries()){lines.push({kind:'request',request_id:id,member_id:expected.memberId,device_id:expected.deviceId,device_generation:1,metering_status:'priced',price_version:'synthetic-price',reference_usd:'0.00'},{kind:'recording_state',request_id:id,state:'complete',reason:null},{kind:'recording_event',request_id:id,sequence:1,event_kind:index===0?'user':'assistant',content:{text:index===0?expected.expectedUserText:index===5?expected.expectedAssistantText:'synthetic middle body'}});}
  const text=items=>items.map(row=>JSON.stringify(row)).join('\n')+'\n';assert.equal(verifyCandidateBodyExport({text:text(lines),rows,expected,sourceCounts}).requestRows,6);assert.throws(()=>verifyCandidateBodyExport({text:text(lines.filter(row=>!(row.request_id===ids[3]&&row.kind==='recording_event'))),rows,expected,sourceCounts}),/source events/);assert.throws(()=>verifyCandidateBodyExport({text:text(lines.map(row=>row.request_id===ids[3]&&row.kind==='recording_state'?{...row,state:'expired'}:row)),rows,expected,sourceCounts}),/recording_state/);
});
test('fixed official CLI 0.160.1 uses approved device mTLS for multiple image tools, then actual Worker exports its nonempty bodies',{
  skip:!binDirectory||!binary?'需明确私有PG18及官方0.160.1路径；candidate Docker入口本身强制执行，不以此跳过替代':false,timeout:180000
},async()=>{
  const root=await mkdtemp(join(tmpdir(),'harbor-ci-cli-qualification-'));let lab,admin,store,ca,monitor,monitorStore,worker,ended;const name='harbor_candidate_'+randomUUID().replaceAll('-','');
  try{lab=await createPrivatePostgres({binDirectory,libraryDirectory});admin=new PostgresStore({connection:lab.connection});await admin.query('CREATE DATABASE '+name);store=new PostgresStore({connection:{...lab.connection,database:name}});await store.migrate();await store.initializePricing();const data=join(root,'data'),runtime=join(root,'runtime'),device=join(root,'device');for(const path of [data,runtime,device])await mkdir(path,{mode:0o700});const recordingKey=randomBytes(32);await writeFile(join(data,'recording-encryption.key'),recordingKey,{mode:0o600});await writeFile(join(data,'key-encryption.key'),randomBytes(32),{mode:0o600});await writeFile(join(data,'settings.json'),JSON.stringify({port:43127,codexBinary:binary,adminPasswordHash:passwordHash('synthetic-candidate-admin')}),{mode:0o600});ca=await certificateFixture(device);const location=await admin.get("SELECT current_setting('data_directory') data,current_setting('unix_socket_directories') socket,current_setting('port')::int port"),url=new URL('postgresql://localhost/'+name);url.username=lab.connection.user;url.password=lab.connection.password;url.port=String(location.port);url.searchParams.set('host',location.socket);const tlsPort=await freePort();const env={...process.env,CI:'false',HARBOR_CANDIDATE_TEST:'1',HARBOR_DATABASE_URL:url.href,HARBOR_DATA_DIR:data,HARBOR_RUNTIME_DIR:runtime,HARBOR_LISTEN_HOST:'127.0.0.1',HARBOR_RECORDING_STORAGE_MODE:'local',HARBOR_RECORDING_PG_DATA_DIR:location.data,HARBOR_RECORDING_STORAGE_MIN_FREE_BYTES:'0',HARBOR_RECORDING_STORAGE_MIN_FREE_RATIO:'0',HARBOR_DEVICE_TLS_ENABLED:'1',HARBOR_DEVICE_TLS_PORT:String(tlsPort),HARBOR_DEVICE_TLS_KEY_FILE:join(device,'server-key.pem'),HARBOR_DEVICE_TLS_CERT_FILE:join(device,'server.pem'),HARBOR_DEVICE_CA_CERT_FILE:join(device,'ca.pem'),HARBOR_DEVICE_CA_KEY_FILE:join(device,'ca-key.pem')};delete env.HARBOR_PORT;delete env.HARBOR_PUBLIC_ORIGINS;
    const extra=await qualifyCandidateExtraUsage({env,directory:root});assert.equal(extra.candidate_extra_default_off_three_channels,true);assert.equal(extra.extra_off_negative_requests,6);
    const {recordingProof,...cli}=await qualifyCandidateCli({env,directory:root,version:'0.160.1',binary});assert.equal(cli.actual_codex_0160_over_device_mtls,true);assert.equal(cli.bridge_local_token_not_forwarded,true);assert.equal(cli.missing_certificate_forged_header_and_http_denied,true);assert.equal(recordingProof.requestIds.length,6);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_exports')).n,0,'no empty pre-CLI export may count as proof');
    const rowsBefore=await store.all('SELECT id,input,output,member_id,key_id,device_id FROM harbor.requests WHERE member_id=$1 ORDER BY id',recordingProof.memberId);let stdout='',stderr='';worker=spawn(process.execPath,[fileURLToPath(new URL('../postgres-worker.mjs',import.meta.url))],{env,stdio:['ignore','pipe','pipe']});worker.stdout.on('data',chunk=>{stdout+=chunk;});worker.stderr.on('data',chunk=>{stderr+=chunk;});ended=new Promise(resolve=>worker.once('close',(code,signal)=>resolve({code,signal})));await candidateCondition(()=>stdout.includes('Harbor PostgreSQL worker ready'),'actual private Worker did not start');monitorStore=new PostgresStore({connectionString:env.HARBOR_DATABASE_URL,poolSize:1});monitor=createRecordingStorageMonitor(monitorStore,{...recordingStorageConfiguration({},env),appPaths:[data,join(data,'recording-spool')]});await monitor.refresh();const backend=createPostgresRecordingJobs(store,{recordingKey,jobs:createPostgresJobs(store),storagePolicy:monitor.policy,devices:true});await assert.rejects(qualifyCandidateWorkerRecordings({store,backend,workerChild:worker,expected:{...recordingProof,requestIds:[]}}),/nonempty actual CLI/);const proof=await qualifyCandidateWorkerRecordings({store,backend,workerChild:worker,expected:recordingProof,recordingKey});assert.equal(proof.independent_worker_completed_nonempty_body_export,true);assert.equal(proof.body_export_request_rows,6);assert.equal(proof.actual_cli_tool_source_document_export_verified,true);assert.equal(proof.tool_calls_verified,2);assert.equal(proof.tool_results_verified,2);assert.ok(proof.body_export_event_rows>=6);assert.equal(proof.textless_control_request_rows,0);assert.deepEqual(await store.all('SELECT id,input,output,member_id,key_id,device_id FROM harbor.requests WHERE member_id=$1 ORDER BY id',recordingProof.memberId),rowsBefore,'index/export must not change model metering or ownership');worker.kill('SIGTERM');assert.deepEqual(await ended,{code:0,signal:null});assert.equal(stderr,'');
  }finally{if(worker&&worker.exitCode===null&&worker.signalCode===null)worker.kill('SIGKILL');await ended;await monitor?.close();await monitorStore?.close();await ca?.issuer.close();await store?.close();if(admin){await admin.query('DROP DATABASE IF EXISTS '+name);await admin.close();}await lab?.close();await rm(root,{recursive:true,force:true});}
});
