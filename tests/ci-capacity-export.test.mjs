import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {createRequire,syncBuiltinESMExports} from 'node:module';
import {capacityExportContext,exportCapacityBusiness} from '../ci/export-capacity-business.mjs';
const digest=data=>'sha256:'+createHash('sha256').update(data).digest('hex'),commit='c'.repeat(40),layerType='application/vnd.oci.image.layer.v1.tar+gzip';
const base={HARBOR_CAPACITY_EXPORT:'1',CI:'true',CI_JOB_NAME:'export_capacity_business_oci',CI_PROJECT_ID:'101',CI_PIPELINE_ID:'77',CI_JOB_ID:'99',CI_COMMIT_SHA:commit,HARBOR_GATEWAY_PRODUCER_JOB_ID:'88',HARBOR_PROJECT:'harbor-local-gateway',CI_PROJECT_NAME:'gateway',CI_SERVER_URL:'http://registry.example:8850',CI_PROJECT_URL:'http://registry.example:8850/product-development/gateway',CI_API_V4_URL:'http://registry.example:8850/api/v4',HARBOR_REGISTRY_HOST:'registry.example:8850',CI_JOB_TOKEN:'synthetic-job',GATEWAY_REGISTRY_USERNAME:'synthetic-robot',GATEWAY_REGISTRY_PASSWORD:'synthetic-password'};
test('export is opt-in and binds same GitLab origin, exact job, artifact identity and explicit budgets',()=>{
 const result=capacityExportContext(base);assert.equal(result.packageVersion,'77-99');assert.equal(result.maxBytes,3*1024**3);assert.equal(result.timeoutMs,900000);
 for(const override of [{HARBOR_CAPACITY_EXPORT:undefined},{CI_JOB_NAME:'deploy_gateway_testing'},{CI_PIPELINE_ID:'77/other'},{CI_API_V4_URL:'https://external.invalid/api/v4'},{CI_SERVER_URL:'http://user:secret@registry.example:8850'},{CI_API_V4_URL:'http://registry.example:8850/api/v4?token=x'},{HARBOR_REGISTRY_HOST:'registry.example:8850/other'},{HARBOR_CAPACITY_EXPORT_MAX_BYTES:'0'},{HARBOR_CAPACITY_EXPORT_MAX_BYTES:String(9*1024**3)},{HARBOR_CAPACITY_EXPORT_TIMEOUT_MS:'999'}])assert.throws(()=>capacityExportContext({...base,...override}),/capacity_export_/);
 assert.equal(result.registryAuthMode,'strict');assert.equal(capacityExportContext({...base,HARBOR_CAPACITY_EXPORT_REGISTRY_AUTH_MODE:'registry-origin'}).registryAuthMode,'registry-origin');for(const value of ['','fallback','https://other.invalid'])assert.throws(()=>capacityExportContext({...base,HARBOR_CAPACITY_EXPORT_REGISTRY_AUTH_MODE:value}),/capacity_export_registry_auth_mode/);
});

async function fixture(t,options={}){
 const directory=await mkdtemp(join(tmpdir(),'harbor-ci-export-test-')),packages=new Map(),requests=[],blobs=new Map(),layer=Buffer.from('synthetic compressed layer bytes'),infrastructure=options.infrastructure===true,businessDigest=digest('same-pipeline-approved-business-image'),repositoryPath='harbor-local-gateway/gateway'+(infrastructure?'-pg-infra':''),packageName=infrastructure?'harbor-postgres-infrastructure-oci':'harbor-capacity-oci',jobName=infrastructure?'export_postgres_infrastructure_oci':'export_capacity_business_oci';
 let config,manifest,origin,layerStarted;const started=new Promise(resolve=>{layerStarted=resolve;});
 const server=createServer(async(req,res)=>{
  try{
   requests.push({path:req.url,authorization:req.headers.authorization,jobToken:req.headers['job-token']});
   if(req.url==='/api/v4/job'){assert.equal(req.headers['job-token'],'synthetic-job');assert.equal(req.headers.authorization,undefined);res.setHeader('content-type','application/json');res.end(JSON.stringify({id:options.wrongJob?100:99,name:options.wrongJobName?'wrong_job':jobName,pipeline:{id:77,project_id:101},commit:{id:commit}}));return;}
   if(req.url==='/trap'){res.writeHead(500).end();return;}
   if(req.url.startsWith('/service/token?')){
    assert.equal(req.headers.authorization,'Basic '+Buffer.from('synthetic-robot:synthetic-password').toString('base64'));assert.equal(req.headers['job-token'],undefined);
    if(options.tokenDenied){res.writeHead(401).end();return;}res.setHeader('content-type','application/json');res.end(JSON.stringify({token:'synthetic-bearer'}));return;
   }
   if(req.url.startsWith('/v2/'+repositoryPath+'/')){
    assert.equal(req.headers['job-token'],undefined);
    if(!req.headers.authorization){res.writeHead(401,{'www-authenticate':options.challenge?.(origin)??`Bearer realm="${options.externalRealm?'https://external.invalid':origin}/service/token",service="harbor-registry",scope="repository:${repositoryPath}:pull"`}).end();return;}
    assert.equal(req.headers.authorization,'Bearer synthetic-bearer');
    if(options.redirect){res.writeHead(307,{location:origin+'/trap'}).end();return;}
    const requested=req.url.split('/').at(-1),data=blobs.get(requested);if(!data){res.writeHead(404).end();return;}
    if(requested===digest(layer)&&options.hold){res.writeHead(200);res.write(data.subarray(0,1));layerStarted();return;}
    res.end(options.corrupt&&requested===digest(layer)?Buffer.from('wrong bytes'):data);return;
   }
   if(req.url.startsWith('/api/v4/projects/101/packages/generic/'+packageName+'/77-99/')&&req.method==='PUT'){
    assert.equal(req.headers['job-token'],'synthetic-job');assert.equal(req.headers.authorization,undefined);
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const data=Buffer.concat(chunks);assert.equal(data.length,Number(req.headers['content-length']));
    if(options.packageDenied){res.writeHead(403).end();return;}packages.set(req.url.split('/').at(-1),data);res.writeHead(201).end('{}');return;
   }
   res.writeHead(404).end();
  }catch(error){res.writeHead(500).end();server.fixtureError=error;}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
 const identity={os:'linux',architecture:'amd64',config:{Labels:infrastructure?{'com.harbor.infrastructure':'postgres18-report-v1','com.harbor.publisher-business-image':new URL(origin).host+'/harbor-local-gateway/gateway@'+businessDigest}:{'org.opencontainers.image.revision':options.wrongRevision?'d'.repeat(40):commit,'com.harbor.storage.postgres':'postgres-conversation-v2'}},rootfs:{type:'layers',diff_ids:[digest('synthetic uncompressed layer')]}};options.changeConfig?.(identity);config=Buffer.from(JSON.stringify(identity));
 manifest=Buffer.from(JSON.stringify({schemaVersion:2,mediaType:'application/vnd.docker.distribution.manifest.v2+json',config:{mediaType:'application/vnd.docker.container.image.v1+json',digest:digest(config),size:config.length},layers:[{mediaType:layerType,digest:digest(layer),size:options.overBudget?2*1024**2:layer.length}]}));
 blobs.set(digest(manifest),manifest);blobs.set(digest(config),config);blobs.set(digest(layer),layer);
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true,force:true});if(server.fixtureError)throw server.fixtureError;});
 const env={...base,...(infrastructure?{HARBOR_CAPACITY_EXPORT_KIND:'infrastructure',HARBOR_POSTGRES_INFRA_SMOKE:'1',CI_JOB_NAME:jobName,HARBOR_POSTGRES_INFRASTRUCTURE_PRODUCER_JOB_ID:'89'}:{}),CI_SERVER_URL:origin,CI_PROJECT_URL:origin+'/product-development/gateway',CI_API_V4_URL:origin+'/api/v4',HARBOR_REGISTRY_HOST:new URL(origin).host,...(options.overBudget?{HARBOR_CAPACITY_EXPORT_MAX_BYTES:String(1024**2)}:{})},root=join(directory,'.ci-image-digests','77');await mkdir(root,{recursive:true});
 const businessSource=`schema=1\nproject=101\npipeline=77\ncommit=${commit}\nrole=gateway\nrepository=${env.HARBOR_REGISTRY_HOST}/harbor-local-gateway/gateway\nproducer=88\ndigest=${infrastructure?businessDigest:digest(manifest)}\nparent=none\n`;await writeFile(join(root,'gateway-88.manifest'),businessSource);
 const producer=infrastructure?`schema=1\nproject=101\npipeline=77\ncommit=${commit}\nrole=postgres-infrastructure\nrepository=${env.HARBOR_REGISTRY_HOST}/harbor-local-gateway/gateway-pg-infra\nproducer=89\ndigest=${digest(manifest)}\nparent=${businessDigest}\n`:businessSource,sourceFile=join(root,infrastructure?'postgres-infrastructure-89.manifest':'gateway-88.manifest');if(infrastructure)await writeFile(sourceFile,producer);
 return {directory,env,packages,requests,manifest,config,layer,started,producer,businessSource,businessDigest,sourceFile,businessSourceFile:join(root,'gateway-88.manifest'),receipt:join(directory,infrastructure?'.ci-postgres-infrastructure-materials':'.ci-capacity-materials','77-99.json')};
}

test('real HTTP challenge/download/upload preserves exact image bytes and publishes completion last with separated credentials', {timeout:10000},async t=>{
 const f=await fixture(t),result=await exportCapacityBusiness({directory:f.directory,env:f.env}),receipt=JSON.parse(await readFile(result.path));
 assert.equal(receipt.businessDigest,digest(f.manifest));assert.equal(receipt.producer,'88');assert.equal(receipt.exportJob,'99');assert.equal(receipt.runtimeVerified,false);assert.equal(receipt.candidateVerified,false);
 for(const data of [f.manifest,f.config,f.layer])assert.deepEqual(f.packages.get(digest(data).slice(7)),data);
 assert.equal(JSON.parse(f.packages.get('index.json')).manifests[0].digest,digest(f.manifest));assert.equal(f.packages.get('ci-producer.manifest').toString(),f.producer);assert.equal([...f.packages.keys()].at(-1),'index.json');
 for(const row of receipt.files){const content=f.packages.get(row.name);assert.ok(content);assert.equal(content.length,row.size);assert.equal(digest(content).slice(7),row.sha256);}
 assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,1);
});

test('wrong authenticated job, revision, oversized image and wrong producer are rejected before any package publication', {timeout:10000},async t=>{
 for(const options of [{wrongJob:true},{wrongRevision:true},{overBudget:true},{}]){
  const f=await fixture(t,options);if(!Object.keys(options).length)await writeFile(f.sourceFile,f.producer.replace('pipeline=77','pipeline=78'));
  await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}));assert.equal(f.packages.size,0);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});

test('registry authentication refuses foreign realms, token denial and redirects without a credential-bearing fallback', {timeout:10000},async t=>{
 for(const options of [{externalRealm:true},{tokenDenied:true},{redirect:true}]){
  const f=await fixture(t,options);await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}));assert.equal(f.packages.size,0);assert.equal(f.requests.filter(row=>row.path==='/trap').length,0);
  assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,options.externalRealm?0:1);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});

test('authentication diagnostics identify only fixed checks without returning challenge contents or sending credentials',{timeout:10000},async t=>{
 const sensitive='synthetic-hidden-token',cases=[['realm_url',()=>`Bearer realm="invalid ${sensitive}"`],['realm_origin',()=>`Bearer realm="https://foreign.invalid/service/token?token=${sensitive}"`],['realm_path',origin=>`Bearer realm="${origin}/other/${sensitive}"`],['realm_parameters',origin=>`Bearer realm="${origin}/service/token?token=${sensitive}"`],['service',origin=>`Bearer realm="${origin}/service/token",service="invalid/${sensitive}"`],['scope',origin=>`Bearer realm="${origin}/service/token",service="harbor-registry",scope="repository:${sensitive}:pull,push"`]];
 for(const [authCheck,challenge] of cases){
  const f=await fixture(t,{challenge});await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}),error=>{assert.equal(error.message,'capacity_export_registry_auth_destination');assert.equal(error.authCheck,authCheck);assert.ok(!JSON.stringify(error).includes(sensitive));return true;});
  assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,0);assert.equal(f.packages.size,0);assert.ok(f.requests.every(row=>row.authorization===undefined));
 }
});

test('explicit registry-origin authentication keeps robot credentials at the configured registry despite an advertised alias',{timeout:10000},async t=>{
 let foreignRequests=0;const foreign=createServer((_req,res)=>{foreignRequests++;res.writeHead(500).end();});await new Promise(resolve=>foreign.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>foreign.close(resolve)));const alias='http://127.0.0.1:'+foreign.address().port;
 const f=await fixture(t,{challenge:()=>`Bearer realm="${alias}/service/token",service="harbor-registry",scope="repository:harbor-local-gateway/gateway:pull"`});
 await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}),error=>error.authCheck==='realm_origin');assert.equal(foreignRequests,0);
 const result=await exportCapacityBusiness({directory:f.directory,env:{...f.env,HARBOR_CAPACITY_EXPORT_REGISTRY_AUTH_MODE:'registry-origin'}});assert.equal(JSON.parse(await readFile(result.path)).businessDigest,digest(f.manifest));assert.equal(foreignRequests,0);assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,1);
 assert.ok(f.requests.filter(row=>row.authorization?.startsWith('Basic ')).every(row=>row.path.startsWith('/service/token?')));
});

test('registry-origin mode retains path, parameter, service, scope and protocol rejection without fallback',{timeout:10000},async t=>{
 for(const realm of ['http://alias.invalid/other','http://alias.invalid/service/token?token=synthetic','http://user:synthetic@alias.invalid/service/token','file:///service/token']){
  const f=await fixture(t,{challenge:()=>`Bearer realm="${realm}",service="harbor-registry",scope="repository:harbor-local-gateway/gateway:pull"`});await assert.rejects(exportCapacityBusiness({directory:f.directory,env:{...f.env,HARBOR_CAPACITY_EXPORT_REGISTRY_AUTH_MODE:'registry-origin'}}));assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,0);assert.equal(f.packages.size,0);
 }
 for(const field of ['service="invalid/service"','service="harbor-registry",scope="repository:other:pull,push"']){
  const f=await fixture(t,{challenge:()=>`Bearer realm="http://alias.invalid/service/token",${field}`});await assert.rejects(exportCapacityBusiness({directory:f.directory,env:{...f.env,HARBOR_CAPACITY_EXPORT_REGISTRY_AUTH_MODE:'registry-origin'}}));assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,0);
 }
});

test('corrupt layer and package denial leave no completion receipt or OCI index', {timeout:10000},async t=>{
 for(const options of [{corrupt:true},{packageDenied:true}]){
  const f=await fixture(t,options);await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}));assert.equal(f.packages.has('index.json'),false);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});

test('cancellation and total deadline stop an unfinished real download and never publish completion', {timeout:10000},async t=>{
 for(const deadline of [false,true]){
  const f=await fixture(t,{hold:true}),controller=new AbortController(),outcome=exportCapacityBusiness({directory:f.directory,env:{...f.env,...(deadline?{HARBOR_CAPACITY_EXPORT_TIMEOUT_MS:'1000'}:{})},signal:controller.signal});
  const checked=assert.rejects(outcome);await f.started;if(!deadline)controller.abort();await checked;assert.equal(f.packages.has('index.json'),false);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});

test('symlinked producer manifest is not read and disabled export does not access the network', {timeout:10000},async t=>{
 const f=await fixture(t);await writeFile(join(f.directory,'other'),f.producer);await rm(f.sourceFile);await symlink(join(f.directory,'other'),f.sourceFile);
 await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}));await assert.rejects(exportCapacityBusiness({directory:f.directory,env:{...f.env,HARBOR_CAPACITY_EXPORT:'0'}}));assert.equal(f.requests.length,0);assert.equal(f.packages.size,0);
});

test('cancellation after upload at completion mkdir, file write and prior cleanup never returns success or leaves a completion file', {timeout:10000,concurrency:false},async t=>{
 const fs=createRequire(import.meta.url)('node:fs/promises');
 for(const phase of ['mkdir','write','cleanup']){
  const f=await fixture(t),controller=new AbortController(),original={mkdir:fs.mkdir,open:fs.open,rm:fs.rm};let injected=false;
  if(phase==='mkdir')fs.mkdir=async(...args)=>{const result=await original.mkdir(...args);if(args[0]===join(f.directory,'.ci-capacity-materials')){injected=true;controller.abort();}return result;};
  if(phase==='cleanup')fs.rm=async(...args)=>{const result=await original.rm(...args);if(basename(String(args[0])).startsWith('harbor-ci-oci-export-')&&args[1]?.recursive===true){injected=true;controller.abort();}return result;};
  if(phase==='write')fs.open=async(...args)=>{const handle=await original.open(...args);if(args[0]===f.receipt){const write=handle.writeFile.bind(handle);handle.writeFile=async(...values)=>{await write(...values);injected=true;controller.abort();};}return handle;};
  syncBuiltinESMExports();
  try{await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env,signal:controller.signal}));}
  finally{Object.assign(fs,original);syncBuiltinESMExports();}
  assert.equal(injected,true,phase);assert.equal(f.packages.has('index.json'),true,phase+': already published objects are retained');await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});

test('CI material export remains explicit manual opt-in and is outside mandatory deploy dependencies',async()=>{
 const source=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),job=source.split('\nexport_capacity_business_oci:\n')[1].split('\nimage_postgres_validation_service:')[0];
 assert.match(job,/HARBOR_CAPACITY_EXPORT == "1"/);assert.match(job,/when: manual/);assert.match(job,/when: never/);assert.match(job,/allow_failure: true/);assert.match(job,/job: image_gateway/);assert.match(job,/node ci\/export-capacity-business.mjs/);assert.doesNotMatch(source.split('\ndeploy_gateway_testing:')[1],/export_capacity_business_oci/);
});


test('infrastructure mode is an exact opt-in enum and cannot repurpose the business job or choose a repository',()=>{
 const env={...base,HARBOR_CAPACITY_EXPORT_KIND:'infrastructure',HARBOR_POSTGRES_INFRA_SMOKE:'1',CI_JOB_NAME:'export_postgres_infrastructure_oci',HARBOR_POSTGRES_INFRASTRUCTURE_PRODUCER_JOB_ID:'89'},context=capacityExportContext(env);
 assert.equal(context.packageName,'harbor-postgres-infrastructure-oci');assert.equal(context.repositoryPath,'harbor-local-gateway/gateway-pg-infra');assert.equal(context.repository,'registry.example:8850/harbor-local-gateway/gateway');
 for(const override of [{HARBOR_POSTGRES_INFRA_SMOKE:undefined},{HARBOR_CAPACITY_EXPORT_KIND:undefined},{HARBOR_CAPACITY_EXPORT_KIND:''},{HARBOR_CAPACITY_EXPORT_KIND:'other'},{CI_JOB_NAME:'export_capacity_business_oci'},{HARBOR_POSTGRES_INFRASTRUCTURE_PRODUCER_JOB_ID:undefined},{HARBOR_POSTGRES_INFRASTRUCTURE_PRODUCER_JOB_ID:'89/escape'}])assert.throws(()=>capacityExportContext({...env,...override}),/capacity_export_/);
 assert.throws(()=>capacityExportContext({...base,HARBOR_CAPACITY_EXPORT_KIND:'infrastructure'}),/capacity_export_/);
 assert.equal(capacityExportContext({...base,HARBOR_CAPACITY_EXPORT_KIND:'business'}).packageName,'harbor-capacity-oci');
});

test('real infrastructure HTTP export preserves digest-linked parent manifests and separate package receipt without requiring an absent infra revision label',{timeout:10000},async t=>{
 const f=await fixture(t,{infrastructure:true}),result=await exportCapacityBusiness({directory:f.directory,env:f.env}),receipt=JSON.parse(await readFile(result.path));
 assert.equal(receipt.schema,'harbor-postgres-infrastructure-ci-material-v1');assert.equal(receipt.scope,'postgres-infrastructure-image-materials-only');assert.equal(receipt.producer,'89');assert.equal(receipt.businessProducer,'88');assert.equal(receipt.businessDigest,f.businessDigest);assert.equal(receipt.infrastructureDigest,digest(f.manifest));assert.equal(receipt.packageName,'harbor-postgres-infrastructure-oci');assert.equal(receipt.commit,commit);assert.equal(receipt.runtimeVerified,false);assert.equal(receipt.candidateVerified,false);
 assert.equal(JSON.parse(f.config).config.Labels['org.opencontainers.image.revision'],undefined);assert.equal(f.packages.get('ci-producer.manifest').toString(),f.producer);assert.equal(f.packages.get('ci-business-producer.manifest').toString(),f.businessSource);assert.equal([...f.packages.keys()].at(-1),'index.json');assert.equal(JSON.parse(f.packages.get('index.json')).manifests[0].digest,digest(f.manifest));
 for(const row of receipt.files){const bytes=f.packages.get(row.name);assert.equal(bytes.length,row.size);assert.equal(digest(bytes).slice(7),row.sha256);}
 assert.ok(f.requests.filter(row=>row.path.startsWith('/v2/')).every(row=>row.path.startsWith('/v2/harbor-local-gateway/gateway-pg-infra/')));assert.equal(f.requests.filter(row=>row.path.startsWith('/service/token?')).length,1);
});

test('infrastructure requires both same-pipeline exact producer manifests and the actual parent before any HTTP publication',{timeout:10000},async t=>{
 for(const phase of ['missing-business','missing-infra','wrong-business-commit','wrong-infra-pipeline','wrong-infra-producer','wrong-parent','wrong-repository','symlink-business','symlink-infra']){
  const f=await fixture(t,{infrastructure:true});
  if(phase==='missing-business')await rm(f.businessSourceFile);
  else if(phase==='missing-infra')await rm(f.sourceFile);
  else if(phase==='wrong-business-commit')await writeFile(f.businessSourceFile,f.businessSource.replace(commit,'d'.repeat(40)));
  else if(phase==='wrong-infra-pipeline')await writeFile(f.sourceFile,f.producer.replace('pipeline=77','pipeline=78'));
  else if(phase==='wrong-infra-producer')await writeFile(f.sourceFile,f.producer.replace('producer=89','producer=90'));
  else if(phase==='wrong-parent')await writeFile(f.sourceFile,f.producer.replace('parent='+f.businessDigest,'parent='+digest('other-business')));
  else if(phase==='wrong-repository')await writeFile(f.sourceFile,f.producer.replace('gateway-pg-infra','other-infra'));
  else{const path=phase==='symlink-business'?f.businessSourceFile:f.sourceFile,other=join(f.directory,'other-manifest');await writeFile(other,phase==='symlink-business'?f.businessSource:f.producer);await rm(path);await symlink(other,path);}
  await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}));assert.equal(f.requests.length,0);assert.equal(f.packages.size,0);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});

test('infrastructure rejects wrong authenticated job, contract, publisher parent, CI-only platform and rootfs before package writes',{timeout:10000},async t=>{
 for(const changeConfig of [v=>{v.config.Labels['com.harbor.infrastructure']='other';},v=>{v.config.Labels['com.harbor.publisher-business-image']='other@'+digest('wrong');},v=>{v.config.Labels['com.harbor.ci-validation-only']='true';},v=>{v.os='windows';},v=>{v.architecture='386';},v=>{v.rootfs.type='other';},v=>{v.rootfs.diff_ids=[];},v=>{v.rootfs.diff_ids=['bad'];}]){
  const f=await fixture(t,{infrastructure:true,changeConfig});await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}),/capacity_export_image_identity/);assert.equal(f.packages.size,0);
 }
 const f=await fixture(t,{infrastructure:true,wrongJobName:true});await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}),/capacity_export_job_identity/);assert.equal(f.packages.size,0);
});

test('infrastructure retains credential-destination, layer integrity, streaming budget, upload denial and cancellation boundaries',{timeout:10000},async t=>{
 for(const options of [{externalRealm:true},{tokenDenied:true},{redirect:true},{corrupt:true},{overBudget:true},{packageDenied:true}]){
  const f=await fixture(t,{infrastructure:true,...options});await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}));assert.equal(f.packages.has('index.json'),false);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});assert.equal(f.requests.filter(row=>row.path==='/trap').length,0);
 }
 const f=await fixture(t,{infrastructure:true,hold:true}),controller=new AbortController(),pending=exportCapacityBusiness({directory:f.directory,env:f.env,signal:controller.signal}),checked=assert.rejects(pending);await f.started;controller.abort();await checked;assert.equal(f.packages.has('index.json'),false);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
});

test('infrastructure CI export is independently manual and consumes both successful producers without entering deploy dependencies',async()=>{
 const source=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),job=source.split('\nexport_postgres_infrastructure_oci:\n')[1].split('\nprepare_postgres_infrastructure_smoke:')[0];assert.match(job,/HARBOR_POSTGRES_INFRA_SMOKE == "1"/);assert.match(job,/HARBOR_CAPACITY_EXPORT_KIND: infrastructure/);assert.match(job,/when: manual/);assert.match(job,/when: never/);assert.match(job,/allow_failure: true/);assert.match(job,/job: image_gateway\n      artifacts: true/);assert.match(job,/job: image_postgres_infrastructure\n      artifacts: true/);assert.match(job,/node ci\/export-capacity-business.mjs/);assert.match(job,/\.ci-postgres-infrastructure-materials/);assert.doesNotMatch(source.split('\ndeploy_gateway_testing:')[1],/export_postgres_infrastructure_oci/);
});

test('infrastructure registry-origin mode requests only the configured token origin and exact infra pull scope',{timeout:10000},async t=>{
 let foreignRequests=0;const foreign=createServer((_req,res)=>{foreignRequests++;res.writeHead(500).end();});await new Promise(resolve=>foreign.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>foreign.close(resolve)));const alias='http://127.0.0.1:'+foreign.address().port;
 const f=await fixture(t,{infrastructure:true,challenge:()=>`Bearer realm="${alias}/service/token",service="harbor-registry",scope="repository:harbor-local-gateway/gateway-pg-infra:pull"`});
 await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env}),error=>error.authCheck==='realm_origin');assert.equal(foreignRequests,0);
 const result=await exportCapacityBusiness({directory:f.directory,env:{...f.env,HARBOR_CAPACITY_EXPORT_REGISTRY_AUTH_MODE:'registry-origin'}});assert.equal(JSON.parse(await readFile(result.path)).infrastructureDigest,digest(f.manifest));assert.equal(foreignRequests,0);
 const calls=f.requests.filter(row=>row.path.startsWith('/service/token?'));assert.equal(calls.length,1);assert.equal(new URL(calls[0].path,'http://configured.invalid').searchParams.get('scope'),'repository:harbor-local-gateway/gateway-pg-infra:pull');assert.ok(f.requests.filter(row=>row.authorization?.startsWith('Basic ')).every(row=>row.path.startsWith('/service/token?')));
});

test('infrastructure completion cancellation preserves already uploaded objects but removes its independent receipt',{timeout:10000,concurrency:false},async t=>{
 const fs=createRequire(import.meta.url)('node:fs/promises');
 for(const phase of ['mkdir','write','cleanup']){
  const f=await fixture(t,{infrastructure:true}),controller=new AbortController(),original={mkdir:fs.mkdir,open:fs.open,rm:fs.rm};let injected=false;
  if(phase==='mkdir')fs.mkdir=async(...args)=>{const result=await original.mkdir(...args);if(args[0]===join(f.directory,'.ci-postgres-infrastructure-materials')){injected=true;controller.abort();}return result;};
  if(phase==='cleanup')fs.rm=async(...args)=>{const result=await original.rm(...args);if(basename(String(args[0])).startsWith('harbor-ci-oci-export-')&&args[1]?.recursive===true){injected=true;controller.abort();}return result;};
  if(phase==='write')fs.open=async(...args)=>{const handle=await original.open(...args);if(args[0]===f.receipt){const write=handle.writeFile.bind(handle);handle.writeFile=async(...values)=>{await write(...values);injected=true;controller.abort();};}return handle;};syncBuiltinESMExports();
  try{await assert.rejects(exportCapacityBusiness({directory:f.directory,env:f.env,signal:controller.signal}));}finally{Object.assign(fs,original);syncBuiltinESMExports();}
  assert.equal(injected,true);assert.equal(f.packages.has('index.json'),true);await assert.rejects(readFile(f.receipt),{code:'ENOENT'});
 }
});
