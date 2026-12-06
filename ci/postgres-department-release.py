"""Two-stage department activation in the authenticated same-database publisher.

The bridge release leaves the marker absent. A later explicit activation needs
both stopped source images and the candidate to support the same contract.
No rollback ever removes department data or restores an unsupported source.
"""
from pathlib import Path
import copy,importlib.util,json,re,selectors,subprocess,time,uuid

_spec=importlib.util.spec_from_file_location('department_release_cascade_transport',Path(__file__).with_name('postgres-usage-cascade.py'))
transport=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(transport)
CONTRACT='harbor-department-isolation-v1'
QUOTA_CONTRACT='quota-subject-coordination-v1'

def need(ok,code):
    if not ok:raise RuntimeError('department_release_'+code)

def contract(proof):
    need(isinstance(proof,dict),'proof_required')
    value=proof.get('department_isolation_contract')
    need(value in [None,CONTRACT],'contract_unknown')
    return value

def install_timeout_seconds(config):
    need(isinstance(config,dict),'install_budget_configuration')
    value=config.get('postgres_department_install_timeout_seconds',75)
    need(type(value) is int and 75<=value<=300,'install_budget_configuration')
    return value

def completed_plan_output(api,cid,name,image_id):
    # A timed-out attach can lose a finished read-only plan's stdout. Recover
    # only its own exited container, then use the normal plan validation.
    row=transport.inspect_maintenance(api,cid,deadline=time.monotonic()+5)
    if not row or row.get('Id')!=cid or row.get('Image')!=image_id or row.get('Name')!='/'+name:return None
    if row.get('Config',{}).get('Labels',{}).get('com.harbor.maintenance')!=name:return None
    if row.get('Path')!='node' or row.get('Args')!=['/app/postgres-department-release.mjs','plan']:return None
    state=row.get('State',{})
    if state.get('Status')!='exited' or state.get('Running') is not False or state.get('Pid')!=0 or state.get('ExitCode')!=0:return None
    if state.get('OOMKilled') is not False or state.get('Error') or not state.get('FinishedAt') or state['FinishedAt'].startswith('0001-'):return None
    result=subprocess.run(['/usr/bin/docker','logs',cid],capture_output=True,timeout=5)
    if result.returncode!=0 or result.stderr or not 0<len(result.stdout)<=131072:return None
    return result

def unstarted_task(row,name,image_id,action):
    return transport.unstarted_maintenance_task(row,name,image_id,'/app/postgres-department-release.mjs',action,need)

CUSTODY_HTTP=r'''const chunks=[];
for await(const chunk of process.stdin)chunks.push(chunk);
const input=JSON.parse(Buffer.concat(chunks));
const base='http://127.0.0.1:'+Number(process.env.HARBOR_PORT||8092);
let cookie;
const fail=()=>{throw Error('custody_gateway_check_failed');};
async function subscriptionCoverage(){
 const {PostgresStore}=await import('/app/postgres-store.mjs');
 const {createPostgresRouter}=await import('/app/postgres-routing.mjs');
 const {createPostgresClientCatalog}=await import('/app/postgres-client-catalog.mjs');
 const {createPostgresCompanyPoolPolicy}=await import('/app/postgres-company-pool-policy.mjs');
 const {createPostgresCompanyPoolAccountGrants}=await import('/app/postgres-company-pool-account-grants.mjs');
 const {createResponsesTransport,accountCredentials}=await import('/app/responses.mjs');
 const {readFile}=await import('node:fs/promises'),{join}=await import('node:path');
 const {codexBinary}=JSON.parse(await readFile(join(process.env.HARBOR_DATA_DIR,'settings.json'),'utf8'));
 const source=JSON.parse(await readFile('/app/third-party/codex-models/source.json','utf8'));
 const versions=new Set([source.version]);
 if(source.provider!=='openai')fail();
 for(const row of Object.values(source.supplemental??{})){
  const version=/^https:\/\/github\.com\/openai\/codex\/blob\/rust-v(\d+\.\d+\.\d+)\/codex-rs\/models-manager\/models\.json$/.exec(row.url)?.[1];
  if(!version)fail();versions.add(version);
 }
 if(versions.size>8||[...versions].some(version=>!/^\d+\.\d+\.\d+$/.test(version)))fail();
 const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1});
 let service;
 try{
  store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store);
  store.companyPoolAccountGrants=createPostgresCompanyPoolAccountGrants(store);
  const router=createPostgresRouter(store);
  const transport=createResponsesTransport({credentials:(binary,home)=>accountCredentials(binary,home,{refresh:async()=>fail()})});
  service=createPostgresClientCatalog(store,{codexBinary,sourceAccounts:opts=>router.catalogCandidates(opts),deviceAccess:{authorize:fail},
    transportForAccount:account=>{if(account.auth_mode!=='subscription')fail();return {async models(opts){
     const result=new Map();
     for(const clientVersion of versions)for(const model of await transport.models({...opts,clientVersion})){
      if(!result.has(model.slug))result.set(model.slug,model);
     }
     return [...result.values()];
    }};}});
  const {facts,assertCurrent}=await service.companyPoolCoverage(['inherit','subscription_only']);
  await assertCurrent();
  return [...facts].flatMap(([policy,fact])=>[...fact.models].map(model=>[policy,model]));
 }finally{try{await service?.close();}finally{await store.close();}}
}
async function dedicatedModels(){
 const {PostgresStore}=await import('/app/postgres-store.mjs');
 const {hash}=await import('/app/store.mjs');
 if(typeof input.dedicatedToken!=='string'||!input.dedicatedToken)fail();
 const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1});
 try{
  const row=await store.get("SELECT 1 FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id AND m.department_id=k.department_id WHERE k.id=$1 AND k.department_id=$2 AND k.digest=$3 AND k.consumption_policy='api_only' AND k.enabled=1 AND k.removed_at IS NULL AND m.enabled=1 AND m.removed_at IS NULL",input.privateKey,input.privateDepartment,hash(input.dedicatedToken));
  if(!row)fail();
 }finally{await store.close();}
 const r=await fetch(base+'/v1/models',{redirect:'error',headers:{authorization:'Bearer '+input.dedicatedToken},signal:AbortSignal.timeout(20000)});
 if(r.status!==200)fail();
 const catalog=await r.json(),status=catalog.catalog_status,support=status?.source_support;
 if(status?.complete!==true||status.sources?.total!==1||support?.api?.successful!==1||support?.subscription?.total!==0)fail();
 const models=catalog.models.filter(model=>model.consumption_sources?.length===1&&model.consumption_sources[0]==='api').map(model=>model.slug);
 if(!models.length||models.length>10000)fail();
 return models;
}
async function request(path,{method='GET',body,scope='global'}={}){
 const r=await fetch(base+path,{redirect:'error',method,signal:AbortSignal.timeout(12000),
  headers:{'content-type':'application/json','X-Harbor-Department':scope,...(cookie?{cookie}:{})},
  ...(body===undefined?{}:{body:JSON.stringify(body)})});
 if(r.status!==200)fail();
 if(path==='/api/auth/login'){
  const values=r.headers.getSetCookie();if(values.length!==1)fail();
  cookie=values[0].split(';')[0];if(!cookie||cookie.includes('\n'))fail();
 }
 return r.json();
}
try{
 const login=await request('/api/auth/login',{method:'POST',body:{password:input.password,includeOverview:false}});
 if(!login.identity?.company_management||login.identity.role!=='super_admin')fail();
 if(input.mode==='coverage'){
  const models=new Map(),ids=[];
  let from=0,cursor='',pages=0;
  for(;;){
   const page=await request('/api/admin/company-pool/rollout-preview?limit=20'+cursor);
   if(!Array.isArray(page.rows)||page.rows.length>20||!Number.isSafeInteger(page.at))fail();
   from=from?Math.min(from,page.at):page.at;
   for(const team of page.rows){
    if(team.state==='disabled')continue;
    ids.push(team.id);
    for(const row of team.models??[])if(row.state==='covered')models.set(JSON.stringify([row.policy,row.model]),[row.policy,row.model]);
   }
   if(!page.next)break;
   if(page.rows.length!==20||++pages>50||!Number.isSafeInteger(page.next.created)||typeof page.next.id!=='string')fail();
   cursor='&after_created='+encodeURIComponent(page.next.created)+'&after_id='+encodeURIComponent(page.next.id);
  }
  if(JSON.stringify(ids.sort())!==JSON.stringify(input.plan.policies.map(p=>p.id).sort()))fail();
  const old=await request('/api/admin/departments/'+encodeURIComponent(input.privateDepartment)+'/pool-policy',{scope:input.privateDepartment});
  if(!old.legacy&&old.company!==0)fail();
  for(const pair of await subscriptionCoverage())models.set(JSON.stringify(pair),pair);
  process.stdout.write(JSON.stringify({at:from,models:[...models.values()],dedicatedModels:await dedicatedModels()})+'\n');
 }else{
  for(const p of input.plan.policies){
   const path='/api/admin/departments/'+encodeURIComponent(p.id)+'/pool-policy';
   const current=await request(path,{scope:p.id});
   const company=100;
   if(current.legacy||current.company!==company||current.department!==100-company)fail();
   const state=await request('/api/admin/state?view=accounts-meta&people=none',{scope:p.id});
   const ids=state.accounts.map(a=>a.id);
   if(ids.length!==(p.id===input.privateDepartment?1:0)||ids.length&&ids[0]!==input.privateApi)fail();
  }
  const state=await request('/api/admin/state?view=accounts-meta&people=none');
  const ids=new Set(state.accounts.map(a=>a.id));
  if(!ids.has(input.privateApi)||input.plan.accounts.some(a=>!ids.has(a.id)))fail();
  const dedicated=new Set(await dedicatedModels());
  if(!input.plan.dedicatedModels?.length||input.plan.dedicatedModels.some(model=>!dedicated.has(model)))fail();
  process.stdout.write('{"verified":true}\n');
 }
}catch{process.exitCode=1;}
finally{if(cookie)try{await request('/api/auth/logout',{method:'POST',body:{}});}catch{process.exitCode=1;}}
'''

def custody_credentials(entry,ticket,ticket_digest,*,discard=False):
    path=Path('/run/harbor-company-custody')/(ticket['deploymentId']+'.json')
    secret=entry.private_json(path)
    need(type(secret) is dict and set(secret)=={'ticketDigest','password','dedicatedToken'} and secret['ticketDigest']==ticket_digest and all(isinstance(secret[k],str) and 1<=len(secret[k])<=1024 for k in ['password','dedicatedToken']),'custody_ephemeral_authentication')
    if discard:path.unlink()
    return {key:secret[key] for key in ['password','dedicatedToken']}

def custody_http(instance,payload):
    mode=payload['mode']
    need(re.fullmatch('[0-9a-f]{64}',instance) and mode in ['coverage','verify'],'custody_http_target')
    result=subprocess.run(['/usr/bin/docker','exec','-i',instance,'node','--input-type=module','-e',CUSTODY_HTTP],input=json.dumps(payload).encode(),capture_output=True,timeout=65)
    need(result.returncode==0 and len(result.stdout)<=65536,'custody_http_'+mode)
    return json.loads(result.stdout)

def custody_generation(ticket,record,gateway,worker):
    binding={'deploymentId':ticket['deploymentId'],'ticketDigest':record['ticketDigest'],'planDigest':ticket['companyAccountCustody']['digest']}
    for role,row in [('gateway',gateway),('worker',worker)]:
        state=row.get('State',{});labels=row.get('Config',{}).get('Labels',{})
        need(re.fullmatch('[0-9a-f]{64}',row.get('Id','')) and row.get('Image') in (ticket['to']['configDigest'],ticket['to']['manifestDigest']) and labels.get('com.harbor.activation-deployment-id')==binding['deploymentId'] and labels.get('com.harbor.activation-receipt')==binding['ticketDigest'] and state.get('Running') is True and isinstance(state.get('StartedAt'),str) and bool(state['StartedAt']),'custody_candidate_generation')
        binding[role]={'id':row['Id'],'image':row['Image'],'startedAt':state['StartedAt']}
    need(binding['gateway']['image']==binding['worker']['image'],'custody_candidate_pair_image')
    return binding

def custody_accept(entry,ticket,record,path,gateway,worker,credentials=None):
    if 'companyAccountCustody' not in ticket:return
    binding=custody_generation(ticket,record,gateway,worker)
    status=record.get('companyAccountCustody',{})
    need(status.get('state') in ['applied','verified'] and status.get('digest')==binding['planDigest'],'custody_install_unconfirmed')
    if status['state']=='verified' and status.get('receipt')==binding:return
    if credentials is None:credentials=custody_credentials(entry,ticket,record['ticketDigest'])
    plan=status['httpPlan']
    need(custody_http(gateway['Id'],{**credentials,'plan':plan,'mode':'verify',**ticket['companyAccountCustody']})=={'verified':True},'custody_candidate_http')
    status.update(state='verified',receipt=binding)
    entry.save_json(path/'release.json',record)

class DepartmentRelease(transport.UsageCascadeRelease):
    def __init__(self,*,api,entry,ticket,active,gateway,worker,image,proof,record,path,source_proofs):
        need(contract(proof)==CONTRACT,'candidate_contract')
        activate=ticket.get('activateDepartmentIsolation',False);need(type(activate) is bool,'activation_flag')
        need(type(proof.get('department_isolation_installed')) is bool,'candidate_marker_state')
        need(isinstance(source_proofs,(list,tuple)) and len(source_proofs)==2,'source_proofs')
        self.source_contracts=[contract(p) for p in source_proofs]
        quota=proof.get('quota_subject_contract');need(quota in [None,QUOTA_CONTRACT],'quota_contract_unknown')
        self.source_quota_contracts=[p.get('quota_subject_contract') for p in source_proofs]
        need(all(p in [None,QUOTA_CONTRACT] for p in self.source_quota_contracts),'source_quota_contract_unknown')
        self.quota_supported=quota==QUOTA_CONTRACT
        if self.quota_supported:need(type(proof.get('quota_subject_installed')) is bool,'quota_marker_state')
        if activate or proof.get('quota_subject_installed',False):need(self.quota_supported and all(p==QUOTA_CONTRACT for p in self.source_quota_contracts),'quota_bridge_release_required')
        if activate or proof['department_isolation_installed']:need(all(p==CONTRACT for p in self.source_contracts),'bridge_release_required')
        self.install_timeout_seconds=install_timeout_seconds(entry.private_json(Path('/etc/harbor-gateway-deploy.json')))
        self.activate=activate;self.api=api;self.entry=entry;self.ticket=copy.deepcopy(ticket);self.active=copy.deepcopy(active);self.sources=[transport.generation(gateway),transport.generation(worker)];self.image=image;self.image_id=api['inspect_image'](image)['Id'];self.record=record;self.path=path;self.receipt=None;self.plan=None;self.uncertain=False;self.install_attempted=False
        need(self.image_id in [ticket['to']['configDigest'],ticket['to']['manifestDigest']],'candidate_image')
        self.connection,self.manifest=transport.owner_transport(entry,ticket,gateway)
        process=None
        def plan_input():
            nonlocal process
            self.check_active();self.check_sources(stopped=False)
            process=subprocess.Popen(['/usr/bin/docker','exec','--interactive',gateway['Id'],'node','--input-type=module','--eval',transport.RUNTIME_WITNESS],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout,selectors.EVENT_READ);need(selector.select(15),'runtime_witness_timeout');raw=process.stdout.readline(4097);need(len(raw)<=4096 and raw.endswith(b'\n'),'runtime_witness_budget');witness=json.loads(raw)
            expected={key:self.manifest[key] for key in ['owner','runtime','runtimeOid','databaseOid']}
            return {'expected':expected,'runtimeWitness':witness}
        try:
            self.check_active();self.check_sources(stopped=False)
            self.plan=self.command('plan',plan_input)
            need(self.plan.get('contract')==CONTRACT and self.plan.get('installed') is proof['department_isolation_installed'],'marker_state_changed')
            if self.quota_supported:need(self.plan.get('quota_subject_contract')==QUOTA_CONTRACT and self.plan.get('quota_subject_installed') is proof['quota_subject_installed'],'quota_marker_state_changed')
            self.check_sources(stopped=False);self.check_active()
        finally:
            if process is not None:
                if process.stdin:process.stdin.close()
                try:process.wait(timeout=5)
                except subprocess.TimeoutExpired:process.kill();process.wait(timeout=5)
                if process.stdout:process.stdout.close()
                if process.stderr:process.stderr.close()
        self.record['departmentIsolation']={'plan':self.plan,'activate':activate,'state':'planned'};self.save()
        self.custody=ticket.get('companyAccountCustody')
        self.native_digest=ticket.get('companyNativeOwnershipDigest') if proof.get('company_native_ownership_state')=='legacy' else None
        self.native_install_attempted=False
        if self.native_digest is not None:
            need(not activate and self.custody is None and all(
                pair.get('company_native_ownership_state')=='legacy' and pair.get('company_native_ownership_legacy_runtime') is True
                for pair in source_proofs),'native_recovery_requires_compatible_source')
            preview=self.native_command('native-plan')
            need(preview.get('digest')==self.native_digest,'native_plan_changed')
            self.record['companyNativeOwnership']={'state':'planned','digest':self.native_digest};self.save()
        self.custody_install_attempted=False
        if self.custody is not None:
            need(activate is False and type(self.custody) is dict and set(self.custody)=={'privateDepartment','privateApi','privateKey','companyPercent','digest'},'custody_ticket')
            for key in ['privateDepartment','privateApi','privateKey']:need(isinstance(self.custody[key],str) and re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9-]{0,99}',self.custody[key]),'custody_identifier')
            need(type(self.custody['companyPercent']) is int and self.custody['companyPercent']==100 and isinstance(self.custody['digest'],str) and re.fullmatch('[0-9a-f]{64}',self.custody['digest']),'custody_plan')
            self.custody_evidence=None
            self.custody_plan=self.custody_command('custody-preflight')
            need(self.custody_plan.get('digest')==self.custody['digest'],'custody_plan_changed')
            self.custody_credentials=custody_credentials(entry,ticket,record['ticketDigest'])
            self.custody_evidence=custody_http(gateway['Id'],{**self.custody_credentials,'plan':self.custody_plan,'mode':'coverage',**self.custody})
            self.custody_evidence['sources']=self.custody_plan['sources']
            need(self.custody_command('custody-check').get('checked') is True,'custody_coverage')
            http_plan={key:[{'id':row['id']} for row in self.custody_plan[key]] for key in ['accounts','policies']}
            http_plan['dedicatedModels']=self.custody_evidence['dedicatedModels']
            self.record['companyAccountCustody']={'state':'preflight','digest':self.custody['digest'],'httpPlan':http_plan};self.save()

    def native_command(self,action):
        need(isinstance(self.native_digest,str) and re.fullmatch('[a-f0-9]{64}',self.native_digest),'native_receipt')
        return self.command(action,{'binding':self.plan['binding'],'expectedDigest':self.native_digest})

    def native_status(self):
        result=self.native_command('native-status')
        state=result.get('state')
        need(state in ['legacy','converted'] and result.get('digest')==(self.native_digest if state=='converted' else None),'native_status_unknown')
        return state

    def convert_native_accounts(self):
        self.native_install_attempted=True
        self.uncertain=True
        try:
            result=self.native_command('native-apply')
            need(result.get('state')=='converted' and result.get('digest')==self.native_digest,'native_apply_unconfirmed')
            need(self.native_status()=='converted','native_receipt_unconfirmed')
        except Exception:
            if not getattr(self,'maintenance_unconfirmed',False):
                state=self.native_status()
                self.record['companyNativeOwnership']['state']=state;self.save()
                self.uncertain=False
            raise
        self.record['companyNativeOwnership']['state']='converted';self.save()
        self.uncertain=False

    def custody_command(self,action):
        return self.command(action,{'binding':self.plan['binding'],**self.custody,'release':self.record['ticketDigest'],'evidence':self.custody_evidence})

    def verify_custody(self,gateway,worker):
        need(self.custody_install_attempted,'custody_apply_missing')
        custody_accept(self.entry,self.ticket,self.record,self.path,gateway,worker,self.custody_credentials)

    def command(self,action,cascade):
        need(not getattr(self,'maintenance_unconfirmed',False),'maintenance_process_unconfirmed')
        name='harbor-department-release-'+uuid.uuid4().hex;cid=None;payload=b'';start_attempted=False;primary_result=None;primary_error=None
        stage='image-inspection'
        try:
            need(self.api['inspect_image'](self.image).get('Id')==self.image_id,'candidate_image_changed')
            args=['/usr/bin/docker','create','--name',name,'--label','com.harbor.maintenance='+name,'--network','host','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','64','--memory','512m','--cpus','0.5','--no-healthcheck','--tmpfs','/tmp:rw,noexec,nosuid,size=16m','--interactive','--entrypoint','node',self.image_id,'/app/postgres-department-release.mjs',action]
            self.maintenance_unconfirmed=True
            stage='container-create'
            cid,reconciled=transport.create_maintenance_task(self.api,args,name,self.image_id,'/app/postgres-department-release.mjs',action,need)
            stage='container-inspection'
            row=transport.inspect_maintenance(self.api,cid);need(row and row['Id']==cid and row['Image']==self.image_id and row.get('Config',{}).get('Labels',{}).get('com.harbor.maintenance')==name and row['HostConfig'].get('ReadonlyRootfs') is True and row['HostConfig'].get('NetworkMode')=='host' and row.get('Config',{}).get('User')=='node' and all(m.get('Type')=='tmpfs' and m.get('Destination')=='/tmp' for m in row.get('Mounts',[])),'maintenance_container_changed')
            if reconciled:need(unstarted_task(row,name,self.image_id,action)==cid,'maintenance_container_changed')
            self.maintenance_unconfirmed=True
            stage='input-preparation'
            if callable(cascade):cascade=cascade()
            payload=json.dumps({'connection':self.connection,'cascade':cascade}).encode();need(len(payload)<=131072,'maintenance_input_budget')
            budget=getattr(self,'install_timeout_seconds',75) if action=='install' else 75
            if action=='native-apply':budget=max(105,getattr(self,'install_timeout_seconds',75))
            stage='container-execution'
            start_attempted=True
            try:result=subprocess.run(['/usr/bin/docker','start','--attach','--interactive',cid],input=payload,capture_output=True,timeout=budget)
            except subprocess.TimeoutExpired:
                if action!='plan':raise
                try:result=completed_plan_output(self.api,cid,name,self.image_id)
                except (OSError,RuntimeError,subprocess.SubprocessError):result=None
                if result is None:raise
            need(len(result.stdout)<=131072 and len(result.stderr)<=16384,'maintenance_output_budget')
            if result.returncode!=0:
                code=None
                try:
                    error=json.loads(result.stderr)
                    if isinstance(error,dict) and set(error)=={'ok','code'} and error['ok'] is False and isinstance(error['code'],str) and re.fullmatch('[A-Za-z0-9_]{1,80}',error['code']):code=error['code']
                except (ValueError,UnicodeError):pass
                error=RuntimeError('department_release_maintenance_'+action.replace('-','_')+'_failed'+('_'+code if code else ''));error.maintenance_code=code;raise error
            value=json.loads(result.stdout);need(isinstance(value,dict) and value.get('action')==action,'maintenance_result');primary_result=value;return value
        except BaseException as error:
            primary_error=error;raise
        finally:
            payload=b''
            audit_error=None
            def save_diagnostic():
                nonlocal audit_error
                try:self.save()
                except Exception as error:
                    if audit_error is None:audit_error=error
            try:
                row=transport.inspect_maintenance(self.api,name)
                if row is not None or cid is not None:
                    self.maintenance_unconfirmed=True
                    if cid is None:
                        # A create timeout loses the acknowledgement, not necessarily
                        # the container. Discover only this exact unstarted task;
                        # never start it or infer that the maintenance plan ran.
                        cid=unstarted_task(row,name,self.image_id,action)
                    diagnostic={'action':action,'containerId':cid,'processExitConfirmed':False}
                    if isinstance(primary_error,subprocess.TimeoutExpired):
                        diagnostic['timeoutStage']=stage
                        diagnostic['timeoutSeconds']=primary_error.timeout
                    code=getattr(primary_error,'maintenance_code',None)
                    if isinstance(code,str) and re.fullmatch('[0-9A-Z]{5}',code):
                        diagnostic['sqlstate']=code
                    self.record.setdefault('departmentIsolation',{})['maintenance']=diagnostic;save_diagnostic()
                    def owned(value):
                        need(value is not None and value['Id']==cid and value['Image']==self.image_id and value.get('Config',{}).get('Labels',{}).get('com.harbor.maintenance')==name,'maintenance_cleanup_identity')
                        return value['State']
                    state=owned(row)
                    if not start_attempted:
                        need(state.get('Running') is False and state.get('Pid')==0 and state.get('Status')=='created' and not any(state.get(k) for k in ['Paused','Restarting','Dead']),'maintenance_creation_unconfirmed')
                    if state.get('Running') is True:
                        # Cancel only this authenticated task. Docker CLI loss does
                        # not prove that the container or its PG transaction exited.
                        subprocess.run(['/usr/bin/docker','kill','--signal=SIGTERM',cid],capture_output=True,timeout=30)
                        waited=subprocess.run(['/usr/bin/docker','wait',cid],capture_output=True,timeout=30)
                        need(waited.returncode==0,'maintenance_exit_unconfirmed');state=owned(transport.inspect_maintenance(self.api,cid))
                    need(state.get('Running') is False and state.get('Pid')==0 and state.get('Status')==('exited' if start_attempted else 'created') and not any(state.get(k) for k in ['Paused','Restarting','Dead']),'maintenance_exit_unconfirmed')
                    diagnostic['processExitConfirmed']=True;save_diagnostic()
                    done=subprocess.run(['/usr/bin/docker','rm',cid],capture_output=True,timeout=30);need(done.returncode==0 and transport.inspect_maintenance(self.api,name) is None,'maintenance_cleanup_failed')
                    self.maintenance_unconfirmed=False
            except BaseException as cleanup_error:
                if audit_error is not None:cleanup_error.maintenance_audit_error=audit_error
                transport.maintenance_cleanup_failure(primary_error,primary_result,cleanup_error,'department_release')
            if audit_error is not None:
                if primary_error is not None:raise primary_error from audit_error
                raise RuntimeError('department_release_maintenance_audit_failed') from audit_error

    def confirmed_status(self):
        # status holds the same transaction advisory lock as install. A success
        # proves the previous install transaction released its lock and reports
        # its actual committed marker; container exit alone cannot prove this.
        need(not getattr(self,'maintenance_unconfirmed',False),'maintenance_process_unconfirmed')
        deadline=time.monotonic()+75
        while True:
            try:
                result=self.status()
                self.record.setdefault('departmentIsolation',{})['transactionEndConfirmed']=True;self.save();return result
            except RuntimeError as error:
                if getattr(error,'maintenance_code',None)!='55P03':raise
                if time.monotonic()>=deadline:raise RuntimeError('department_release_transaction_end_unconfirmed') from None
                time.sleep(0.5)

    def status(self):
        result=self.command('status',{'binding':self.plan['binding']})
        need(result.get('contract')==CONTRACT and type(result.get('installed')) is bool,'status_unknown')
        if self.quota_supported:need(result.get('quota_subject_contract')==QUOTA_CONTRACT and type(result.get('quota_subject_installed')) is bool,'quota_status_unknown')
        if result.get('installed'):need(result.get('quota_subject_installed') is True,'quota_required_for_department')
        return result

    def install(self):
        self.check_active();self.check_sources(stopped=True)
        for suffix in ['','-worker']:need(self.api['inspect_container'](self.api['NAME']+suffix) is None,'candidate_started_before_install')
        self.install_attempted=True
        if getattr(self,'custody',None) is not None:
            self.custody_install_attempted=True
            receipt=self.custody_command('custody-apply')
            need(receipt.get('applied') is True,'custody_apply')
            self.record['companyAccountCustody']['state']='applied';self.save()
        state=self.status();need(state['installed'] is self.plan['installed'],'marker_state_changed')
        if state['installed'] or not self.activate:
            if getattr(self,'native_digest',None) is not None:
                self.convert_native_accounts();self.check_sources(stopped=True);self.check_active()
            self.record['departmentIsolation']['state']='verified' if state['installed'] else 'bridge-only';self.save();return
        need(all(value==CONTRACT for value in self.source_contracts),'bridge_release_required')
        self.uncertain=True
        try:
            result=self.command('install',{'binding':self.plan['binding'],'activate':True})
            need(result.get('contract')==CONTRACT and result.get('installed') is True,'install_unconfirmed')
            need(result.get('quota_subject_contract')==QUOTA_CONTRACT and result.get('quota_subject_installed') is True,'quota_install_unconfirmed')
            self.receipt=result;self.uncertain=False
        except Exception:
            status=self.confirmed_status();self.uncertain=False
            if status['installed']:self.receipt=status
            self.record['departmentIsolation'].update(state='installed' if self.receipt else 'not-installed',receipt=self.receipt);self.save();raise
        self.record['departmentIsolation'].update(state='installed',receipt=self.receipt);self.save();self.check_sources(stopped=True);self.check_active()

    def rollback_guard(self):
        self.check_active();need(not self.uncertain,'install_outcome_unknown')
        if self.install_attempted:
            self.check_sources(stopped=True)
            for suffix in ['','-worker']:need(self.api['inspect_container'](self.api['NAME']+suffix) is None,'candidate_still_present')
        else:
            # stop/rename may fail partway, before this extension is entered.
            # Accept only the saved source generations, wherever rename left them.
            for suffix,expected in zip(['','-worker'],self.sources):
                name=self.api['NAME']+suffix;rows=[row for row in [self.api['inspect_container'](name),self.api['inspect_container'](name+'-previous')] if row is not None]
                need(len(rows)==1 and transport.generation(rows[0])==expected,'source_generation_changed')
                state=rows[0].get('State',{});need(type(state.get('Running')) is bool and not any(state.get(key) for key in ['Paused','Restarting','Dead','OOMKilled']),'source_state_unknown')
                if not state['Running']:need(state.get('Status')=='exited' and state.get('Pid')==0 and bool(state.get('FinishedAt')),'source_stop_unconfirmed')
        if getattr(self,'native_install_attempted',False):
            state=self.native_status()
            self.record['companyNativeOwnership']['state']=state;self.save()
        if getattr(self,'custody_install_attempted',False):
            receipt=self.custody_command('custody-undo')
            need(receipt.get('restored') is True,'custody_rollback')
            self.record['companyAccountCustody']['state']='rolled-back';self.save()
        status=self.status()
        if status['installed']:need(all(value==CONTRACT for value in self.source_contracts),'rollback_source_unsupported')
        if status.get('quota_subject_installed'):need(all(value==QUOTA_CONTRACT for value in self.source_quota_contracts),'quota_rollback_source_unsupported')
        self.record['departmentIsolation']['rollback']='compatible-source' if status['installed'] else 'legacy-source';self.save()
