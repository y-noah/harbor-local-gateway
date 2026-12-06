"""Root-approved same-database PostgreSQL code upgrade; never migrates SQLite."""
from pathlib import Path
from types import SimpleNamespace
import copy,fcntl,hashlib,http.client,importlib.util,json,os,re,stat,time,traceback,uuid,sys,subprocess
from contextlib import contextmanager
CONTRACT='harbor-postgres-runtime-upgrade-v1'
TICKET=Path('/etc/harbor-postgres-runtime-upgrade.json')
TOOLS_MANIFEST=Path('/etc/harbor-postgres-runtime-tools.json')
HOST_FILES=('/usr/local/bin/harbor-gateway-deploy','/usr/local/lib/harbor/postgres-deploy.py','/usr/local/lib/harbor/gateway-entry-controller.py','/usr/local/lib/harbor/postgres-upgrade-deploy.py','/usr/local/lib/harbor/harbor-material-storage.py','/usr/local/lib/harbor/postgres-usage-cascade.py','/usr/local/lib/harbor/postgres-department-release.py')
RELEASES=Path('/var/lib/harbor-postgres-upgrades')
ENTRY=Path('/usr/local/lib/harbor/gateway-entry-controller.py')
LOCAL=Path('/usr/local/lib/harbor/local-assurance-deploy.py')
STACK=Path('/opt/product-development/harbor-local-gateway')
GATE='harbor_postgres_upgrade_gate'
BACKUP_QUALIFICATION=Path('/etc/harbor-retained-service-qualification.json')
BACKUP_CONTRACT='harbor-retained-service-restore-v1'
UUID=r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
DIGEST=r'sha256:[a-f0-9]{64}'

def need(ok,message):
 if not ok:raise RuntimeError('PostgreSQL runtime upgrade: '+message)

def digest(value):return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':')).encode()).hexdigest()

def private_json(path):
 path=Path(path)
 for parent in path.parents:
  info=parent.lstat();need(stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022,'untrusted configuration parent')
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
 with os.fdopen(fd,'rb') as f:
  info=os.fstat(f.fileno());need(stat.S_ISREG(info.st_mode) and info.st_uid==0 and stat.S_IMODE(info.st_mode)==0o600 and info.st_nlink==1 and info.st_size<=262144,'untrusted configuration')
  raw=f.read(262145)
 need(len(raw)<=262144,'configuration budget');return json.loads(raw)

def load(path,name):
 path=Path(path)
 for parent in [path,*path.parents]:
  info=parent.lstat();need((stat.S_ISREG(info.st_mode) if parent==path else stat.S_ISDIR(info.st_mode)) and info.st_uid==0 and not info.st_mode&0o022,'untrusted installed helper')
 spec=importlib.util.spec_from_file_location(name,path)
 if spec is None:
  from importlib import machinery
  spec=importlib.util.spec_from_loader(name,machinery.SourceFileLoader(name,str(path)))
 module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module

def trusted_code_bytes(path):
 path=Path(path)
 for parent in path.parents:
  info=parent.lstat();need(stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022,'untrusted host tool parent')
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 with os.fdopen(fd,'rb') as file:
  info=os.fstat(file.fileno());need(stat.S_ISREG(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022 and info.st_nlink==1 and info.st_size<=1048576,'untrusted host tool')
  raw=file.read(1048577);need(len(raw)<=1048576,'host tool budget');return raw

def verify_installed_tools(ticket):
 manifest=private_json(TOOLS_MANIFEST)
 need(isinstance(manifest,dict) and set(manifest)=={'version','contract','revision','files'} and type(manifest['version']) is int and manifest['version']==1 and manifest['contract']=='harbor-postgres-runtime-tools-v1','host installation manifest')
 need(manifest['revision']==ticket['hostToolsRevision'] and re.fullmatch('[a-f0-9]{40}',manifest['revision']),'installed host tools revision differs from approval')
 need(isinstance(manifest['files'],dict) and set(manifest['files'])==set(HOST_FILES) and all(isinstance(value,str) and re.fullmatch('[a-f0-9]{64}',value) for value in manifest['files'].values()),'fixed host installation files')
 for path,expected in manifest['files'].items():need(hashlib.sha256(trusted_code_bytes(path)).hexdigest()==expected,'installed host tool bytes differ from approval manifest')
 return manifest

def approval_binding(value):return {k:value.get(k) for k in ['contract','deploymentId','receiptDigest','configDigest','manifestDigest','revision','sourceFence']}

def active_identity(active):
 return {k:copy.deepcopy(active.get(k)) for k in ['version','image','approval','configDigest','mounts','storageMarkerDigest','storageMarkerPath']}|{'candidate':{k:active.get('candidate',{}).get(k) for k in ['containerId','imageId','port']}}

def validate_ticket(ticket,image,config):
 need(isinstance(ticket,dict) and ticket.get('version')==1 and ticket.get('contract')==CONTRACT and ticket.get('approved') is True,'one-time root approval required')
 need(type(ticket.get('interruptEntryClients',False)) is bool,'entry interruption approval must be boolean')
 need(type(ticket.get('waitForEntryIdle',False)) is bool,'entry idle preference must be boolean')
 need(type(ticket.get('activateDepartmentIsolation',False)) is bool,'department activation approval must be boolean')
 if 'companyNativeOwnershipDigest' in ticket:
  value=ticket['companyNativeOwnershipDigest']
  need(isinstance(value,str) and re.fullmatch('[a-f0-9]{64}',value) and 'companyAccountCustody' not in ticket,
       'native ownership conversion receipt approval')
 need(re.fullmatch(UUID,ticket.get('deploymentId','')) and re.fullmatch('[a-f0-9]{40}',ticket.get('hostToolsRevision','')),'release identity')
 target=ticket.get('to',{});source=ticket.get('from',{});network=ticket.get('network',{});database=ticket.get('database',{})
 need(config.get('port')==8092 and config.get('storage_engine')=='postgres' and config.get('local_assurance_release') is True and config.get('entry_installed_release') is True,'installed preserved PostgreSQL entry required')
 need(isinstance(image,str) and re.fullmatch(re.escape(config['image_prefix'])+':[a-f0-9]{40}',image) and target.get('image')==image and target.get('revision')==image.rsplit(':',1)[1] and all(re.fullmatch(DIGEST,target.get(k,'')) for k in ['manifestDigest','configDigest']),'approved target image')
 need(all(re.fullmatch('[a-f0-9]{64}',source.get(k,'')) for k in ['containerId','workerId','activeIdentityDigest']) and re.fullmatch(DIGEST,source.get('imageId','')) and isinstance(source.get('image'),str) and source['image']!=image,'approved PG source')
 materials=ticket.get('materialsDirectory','');need(re.fullmatch(re.escape(str(STACK))+r'/local-assurance/'+UUID,materials),'material scope')
 need(isinstance(database,dict) and set(database)=={'name','oid','cluster'} and re.fullmatch('[a-zA-Z_][a-zA-Z0-9_]{0,62}',database.get('name','')) and all(re.fullmatch('[0-9]{1,20}',database.get(k,'')) for k in ['oid','cluster']),'database identity')
 need(all(re.fullmatch('[a-f0-9]{64}',ticket.get(k,'')) for k in ['databaseDigest','schemaDigest','deviceCaDigest','storageMarkerDigest']),'material proof identity')
 need(network.get('name')==config.get('postgres_network') and isinstance(network.get('name'),str) and network['name']!='bridge' and re.fullmatch('[-a-zA-Z0-9_]{1,63}',network['name']) and re.fullmatch('[a-f0-9]{64}',network.get('id','')) and re.fullmatch('[a-zA-Z0-9_-]{1,15}',network.get('bridge','')) and type(network.get('bridgeIfindex')) is int and network['bridgeIfindex']>0 and re.fullmatch('(?:[a-f0-9]{2}:){5}[a-f0-9]{2}',network.get('bridgeMac','')) and isinstance(network.get('infrastructureContainerIds'),list) and network['infrastructureContainerIds'] and all(re.fullmatch('[a-f0-9]{64}',v) for v in network['infrastructureContainerIds']),'isolated network identity')
 return ticket

def release_path(identifier):
 need(isinstance(identifier,str) and re.fullmatch(UUID,identifier),'release identifier');return RELEASES/identifier

def approval(ticket):
 target=ticket['to'];return {'contract':CONTRACT,'deploymentId':ticket['deploymentId'],'receiptDigest':digest(ticket),'configDigest':target['configDigest'],'manifestDigest':target['manifestDigest'],'revision':target['revision'],'sourceFence':{'scope':'postgres-runtime-upgrade','sourceContainerId':ticket['from']['containerId'],'sourceImageId':ticket['from']['imageId'],'sameDatabase':True},'offhostVerified':False,'state':'pending'}

def record_for(authorization):
 need(authorization.get('contract')==CONTRACT,'upgrade authorization contract');record=private_json(release_path(authorization.get('deploymentId'))/'release.json');ticket=record['ticket']
 need(record.get('contract')==CONTRACT and record.get('ticketDigest')==digest(ticket) and approval_binding(authorization)==approval_binding(approval(ticket)),'durable upgrade binding');return record

def materials_directory(authorization):return record_for(authorization)['ticket']['materialsDirectory']

def check_storage(ticket):
 local=load(LOCAL,'upgrade_storage_identity')
 try:actual=local.helper('check',180)
 except Exception as error:
  if not isinstance(error,getattr(local,'LocalHelperExited',())):raise
  # A source material check can fail before the upgrade runner has a journal.
  # Preserve the stage without exposing the helper's stderr or connection data.
  error.deployment_code='preflight_source_storage_proof_failed'
  error.deployment_diagnostic={'phase':'source_validation','code':error.deployment_code}
  raise
 need(actual.get('identityAndDataVerified') is True and actual.get('database')==ticket['database'] and actual.get('materialsDirectory')==ticket['materialsDirectory'] and actual.get('connectionEnvFile')==ticket['materialsDirectory']+'/secrets/postgres.env','same database and runtime materials')
 marker=private_json(Path(ticket['materialsDirectory'])/'postgres-storage.json')
 need(marker=={'contract':'postgres-conversation-v2','database_digest':ticket['databaseDigest']} and digest(marker)==ticket['storageMarkerDigest'],'same database marker');return actual

def verify_candidate_network(row,authorization):
 network=record_for(authorization)['ticket']['network'];attachments=row.get('NetworkSettings',{}).get('Networks',{})
 need(set(attachments)=={network['name']} and attachments[network['name']].get('NetworkID')==network['id'],'candidate isolated network')

def active_authorization(image):
 entry=load(ENTRY,'upgrade_active_entry');active=entry.private_json(entry.ACTIVE);record=record_for(active.get('approval',{}));ticket=record['ticket']
 need(record.get('phase') in ['committing','committed','complete'] and record.get('candidate',{}).get('containerId')==active.get('candidate',{}).get('containerId') and image==ticket['to']['image'] and active.get('image')==image,'current durable PG release')
 check_storage(ticket);return {**approval(ticket),'state':'active'}

def verified_marker_path(image,active):
 record=record_for(active.get('approval',{}));ticket=record['ticket'];path=Path(ticket['materialsDirectory'])/'postgres-storage.json'
 need(image==ticket['to']['image'] and active.get('storageMarkerPath')==str(path) and digest(private_json(path))==ticket['storageMarkerDigest'],'active storage marker');return path

def verify_source(ticket,active,gateway,worker):
 source=ticket['from'];need(digest(active_identity(active))==source['activeIdentityDigest'] and active['image']==source['image'] and active['candidate']['containerId']==source['containerId'] and active['candidate']['imageId']==source['imageId'],'from ACTIVE changed')
 for row,identifier,role in [(gateway,source['containerId'],'gateway'),(worker,source['workerId'],'worker')]:
  need(row and row.get('Id')==identifier and row.get('Image')==source['imageId'] and row.get('Config',{}).get('Image')==source['image'] and row['Config'].get('Cmd')==['node','/app/postgres-'+role+'.mjs'] and row['Config'].get('Labels',{}).get('com.aistrong.project')=='harbor-local-gateway' and row.get('State',{}).get('Running') is True,'from PostgreSQL composition changed')
 expected=sorted([{'source':ticket['materialsDirectory']+'/'+name,'destination':destination,'readWrite':True} for name,destination in [('pg-data','/app/data'),('runtime','/app/runtime')]],key=lambda v:v['destination'])
 need(active.get('mounts')==expected and active.get('storageMarkerDigest')==ticket['storageMarkerDigest'],'from material binding')

def verify_target(ticket,gateway,worker,*,ready=True):
 target=approval(ticket)
 for row,role in [(gateway,'gateway'),(worker,'worker')]:
  config=(row or {}).get('Config',{});labels=config.get('Labels',{});state=(row or {}).get('State',{})
  runtime_ok=(state.get('Running') is True and state.get('Health',{}).get('Status')=='healthy') if ready else state.get('Status') in ['running','exited','created']
  need(row and re.fullmatch('[a-f0-9]{64}',row.get('Id','')) and row['Id'] not in [ticket['from']['containerId'],ticket['from']['workerId']] and row.get('Image') in [target['configDigest'],target['manifestDigest']] and config.get('Image')==ticket['to']['image'] and config.get('Cmd')==['node','/app/postgres-'+role+'.mjs'] and labels.get('com.aistrong.project')=='harbor-local-gateway' and labels.get('com.harbor.activation-deployment-id')==target['deploymentId'] and labels.get('com.harbor.activation-receipt')==target['receiptDigest'] and runtime_ok and not any(state.get(key) for key in ['Paused','Restarting','Dead','OOMKilled']),'new owned PostgreSQL composition')
  mounts={v.get('Destination'):(v.get('Source'),v.get('RW')) for v in row.get('Mounts',[]) if v.get('Destination') in ['/app/data','/app/runtime']}
  need(mounts=={'/app/data':(ticket['materialsDirectory']+'/pg-data',True),'/app/runtime':(ticket['materialsDirectory']+'/runtime',True)},'new PG material mounts')
  attachments=row.get('NetworkSettings',{}).get('Networks',{});need(set(attachments)=={ticket['network']['name']} and attachments[ticket['network']['name']].get('NetworkID')==ticket['network']['id'],'new PG network')
 need(gateway['Id']!=worker['Id'],'distinct PostgreSQL composition members')

def retire_sqlite(api,ticket):
 name=api['NAME'];row=api['inspect_container'](name+'-previous')
 if not row:return None
 source=ticket.get('sqliteRetirement',{});need(re.fullmatch('[a-f0-9]{64}',source.get('containerId','')) and re.fullmatch(DIGEST,source.get('imageId','')),'previous requires exact SQLite retirement approval')
 state=row.get('State',{});need(row.get('Id')==source['containerId'] and row.get('Image')==source['imageId'] and row.get('Config',{}).get('Cmd') in [['node','server.mjs'],['node','/app/server.mjs']] and row['Config'].get('Labels',{}).get('com.aistrong.project')==name and state.get('Running') is False and state.get('Pid',0)==0 and state.get('Status')=='exited' and not any(state.get(k) for k in ['Paused','Restarting','Dead','OOMKilled','Error']) and row.get('HostConfig',{}).get('RestartPolicy',{}).get('Name')=='no','previous is not the approved stopped SQLite')
 target=name+'-sqlite-retired-'+source['containerId'][:12];need(api['inspect_container'](target) is None,'retired SQLite name occupied');api['docker']('rename',row['Id'],target);retired=api['inspect_container'](target);need(retired and retired['Id']==row['Id'] and retired['State']['Running'] is False and api['inspect_container'](name+'-previous') is None,'SQLite retirement unknown');return target

def network_snapshot(ticket,entry,gateway,worker):
 expected=ticket['network'];rows=json.loads(entry.execute(['/usr/bin/docker','network','inspect',expected['name']]))
 need(len(rows)==1 and rows[0].get('Id')==expected['id'] and rows[0].get('Driver')=='bridge' and rows[0].get('Internal') is False and set(rows[0].get('Containers',{}))==set(expected['infrastructureContainerIds']+[gateway['Id'],worker['Id']]),'isolated network membership changed')
 links=json.loads(entry.execute(['/usr/sbin/ip','-j','link','show','dev',expected['bridge']]))
 need(len(links)==1 and links[0]['ifindex']==expected['bridgeIfindex'] and links[0]['address']==expected['bridgeMac'],'isolated bridge changed')
 ports=json.loads(entry.execute(['/usr/sbin/ip','-j','link','show','master',expected['bridge']]))
 return {'candidateNetworkIdentity':{'id':expected['id'],'name':expected['name'],'bridge':expected['bridge'],'ifindex':expected['bridgeIfindex'],'mac':expected['bridgeMac'],'ports':{v['ifname']:v['ifindex'] for v in ports}},'candidateNetworkContainerIds':list(rows[0]['Containers'])}

def gate_snapshot(entry):
 value=json.loads(entry.execute(['/usr/sbin/nft','--json','list','table','inet',GATE]))
 def stable(v):
  if isinstance(v,dict):return {k:stable(x) for k,x in v.items() if k not in ['handle','metainfo']}
  if isinstance(v,list):return [stable(x) for x in v if not isinstance(x,dict) or 'metainfo' not in x]
  return v
 return stable(value)

def gate_install(entry,ticket,config):
 port=config['device_tls_port'];need(type(port) is int and 1<=port<=65535 and port!=8092,'device endpoint')
 tables=json.loads(entry.execute(['/usr/sbin/nft','--json','list','tables']));need(not any(v.get('table',{}).get('name')==GATE for v in tables.get('nftables',[])),'upgrade gate already exists')
 entry.execute(['/usr/sbin/nft','-f','-'],body=f'add table inet {GATE}\nadd chain inet {GATE} ingress {{ type filter hook prerouting priority -110; policy accept; }}\nadd rule inet {GATE} ingress iifname != "lo" ct state new tcp dport {port} drop\nadd chain inet {GATE} backend {{ type filter hook forward priority -110; policy accept; }}\nadd rule inet {GATE} backend oifname "{ticket["network"]["bridge"]}" ct state new tcp dport 8092 drop\n')
 return gate_snapshot(entry)

def gate_remove(entry,snapshot):
 need(gate_snapshot(entry)==snapshot,'upgrade gate changed');entry.execute(['/usr/sbin/nft','delete','table','inet',GATE])

def probe(entry,ticket,row,port,path,headers=None):
 need(port==8092 and path in ['/health','/ready','/api/admin/state'],'probe scope')
 networks=row.get('NetworkSettings',{}).get('Networks',{});need(set(networks)=={ticket['network']['name']} and networks[ticket['network']['name']].get('NetworkID')==ticket['network']['id'],'probe network identity')
 identifier=row.get('Id');need(isinstance(identifier,str) and re.fullmatch('[a-f0-9]{64}',identifier),'probe container identity')
 need(headers is None or headers=={'Host':'untrusted.invalid'},'probe headers')
 # Host traffic can be redirected to the still-drained transparent entry.
 # Probe the exact inspected container's application without opening admission;
 # the public network is independently rebuilt and verified at publication.
 options={'hostname':'127.0.0.1','port':port,'path':path,'headers':{'Host':'127.0.0.1:8092',**(headers or {})}}
 script="const http=require('node:http');const timer=setTimeout(()=>process.exit(2),5000);const req=http.get(JSON.parse(process.argv[1]),res=>{console.log(res.statusCode);clearTimeout(timer);res.destroy();});req.on('error',()=>process.exit(2));"
 try:
  output=entry.execute(['/usr/bin/docker','exec',identifier,'node','-e',script,json.dumps(options,separators=(',',':'))],timeout=10).strip()
  return int(output) if re.fullmatch('[1-5][0-9]{2}',output) else 0
 except (OSError,RuntimeError,subprocess.TimeoutExpired):return 0

def retire_custody_auth(entry,ticket,record):
 if 'companyAccountCustody' in ticket:
  module=load(Path(__file__).with_name('postgres-department-release.py'),'custody_retire_auth')
  try:module.custody_credentials(entry,ticket,record['ticketDigest'],discard=True)
  except FileNotFoundError:pass

def require_custody_receipt(ticket,record,gateway,worker):
 if 'companyAccountCustody' not in ticket:return
 module=load(Path(__file__).with_name('postgres-department-release.py'),'custody_publish_guard')
 status=record.get('companyAccountCustody',{})
 need(status.get('state')=='verified' and status.get('receipt')==module.custody_generation(ticket,record,gateway,worker),'custody acceptance for exact candidate generation required')

def require_native_ownership_receipt(pg,api,ticket,record,gateway,worker,common):
 expected=ticket.get('companyNativeOwnershipDigest')
 if expected is None:return
 verify_target(ticket,gateway,worker)
 pair=[pg.running_source_image_proof(api,row,common) for row in (gateway,worker)]
 need(all(proof.get('database_digest')==ticket['databaseDigest'] and
          proof.get('company_native_ownership_state')=='converted' and
          proof.get('company_native_ownership_digest')==expected for proof in pair),
      'custody_native_conversion_receipt_mismatch')
 record['nativeOwnershipReceipt']={'digest':expected,'gateway':gateway['Id'],'worker':worker['Id']}

def publish(entry,ticket,record,gateway,worker,old_active):
 verify_target(ticket,gateway,worker)
 if 'companyNativeOwnershipDigest' in ticket:
  need(record.get('nativeOwnershipReceipt')=={'digest':ticket['companyNativeOwnershipDigest'],'gateway':gateway['Id'],'worker':worker['Id']},
       'fresh native ownership proof is required for exact candidate')
 require_custody_receipt(ticket,record,gateway,worker);check_storage(ticket);network=network_snapshot(ticket,entry,gateway,worker);target=approval(ticket);profile=entry.private_json(entry.CANDIDATE_PROFILE);profile.update(sourceAddress=gateway['NetworkSettings']['Networks'][ticket['network']['name']]['IPAddress'],sourcePort=8092)
 candidate={'containerId':gateway['Id'],'imageId':gateway['Image'],'address':profile['sourceAddress'],'port':8092}
 record.update(phase='committing',candidate=candidate,workerId=worker['Id']);entry.save_json(release_path(ticket['deploymentId'])/'release.json',record)
 active={**copy.deepcopy(old_active),'image':ticket['to']['image'],'approval':approval_binding(target),'candidate':candidate,'candidateProfileDigest':entry.fingerprint(profile),'storageMarkerPath':ticket['materialsDirectory']+'/postgres-storage.json','networkSnapshot':{**copy.deepcopy(old_active.get('networkSnapshot',{})),**network}}
 # From here a restart must select this candidate, never automatically undo the
 # durable decision after it could have accepted new writes.
 entry.save_json(entry.ACTIVE,active);entry.save_json(entry.CANDIDATE_PROFILE,profile);entry.prepare_active_network()
 control=entry.entry_state();need(control.get('slot')=='candidate' and control.get('phase')=='drained' and control.get('inflight')==0,'entry no longer drained')
 entry.entry_state('activate',control['epoch'],'candidate');entry.restore_active();record['phase']='committed';entry.save_json(release_path(ticket['deploymentId'])/'release.json',record)
 return active

@contextmanager
def controller_lock(entry):
 fd=os.open(entry.STATE.with_suffix('.lock'),os.O_RDWR|os.O_NOFOLLOW)
 try:
  info=os.fstat(fd);need(stat.S_ISREG(info.st_mode) and info.st_uid==0 and stat.S_IMODE(info.st_mode)==0o600 and info.st_nlink==1,'controller lock identity');fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB);yield
 finally:os.close(fd)

PROGRESS_PHASES={'prepare','source_validation','preflight_target','preflight_sources','preflight_create','preflight_execute','preflight_cleanup','preflight_backup','network_validation','runtime_guard','usage_plan','department_plan','switch_drain','switch_apply','switch_verify','cleanup','finished'}
_progress_sink=None
_current_phase='prepare'
_phase_started=time.monotonic()
def deployment_progress(phase,state='started'):
 global _current_phase,_phase_started
 need(phase in PROGRESS_PHASES and state in ['started','completed','failed','retained'],'invalid progress')
 if phase!=_current_phase or state=='started':_phase_started=time.monotonic()
 _current_phase=phase
 event={'event':'harbor_deployment_phase','phase':phase,'state':state,'startedMonotonic':_phase_started,'elapsedMs':max(0,int((time.monotonic()-_phase_started)*1000))}
 if _progress_sink:_progress_sink(event)
 else:print(json.dumps(event,sort_keys=True),file=sys.stderr,flush=True)

def startup_failure_observation(value):
 # Accept only fixed scalar diagnostics, never arbitrary exception attributes.
 stages={'initial','gateway_inspection','worker_inspection','progress','gateway_health_http','gateway_ready_http','device_ready_http','gateway_auth_http','gateway_host_http','device_auth_http','device_host_http'}
 number=lambda item:type(item) is int and 0<=item<=2**40
 if not isinstance(value,dict) or not {'contract','attempts','elapsedMs','stage','checks'}<=value.keys() or value.keys()-{'contract','attempts','elapsedMs','stage','checks','containers'}:return None
 if value['contract']!='harbor-startup-check-v1' or not number(value['attempts']) or not number(value['elapsedMs']) or not isinstance(value['stage'],str) or value['stage'] not in stages:return None
 checks=value['checks']
 if not isinstance(checks,dict) or checks.keys()-(stages-{'initial'}):return None
 for key,row in checks.items():
  extra='returncode' if key=='progress' else 'status' if key.endswith('_http') else None
  if not isinstance(row,dict) or set(row)!={'attempted','elapsedMs'}|({extra} if extra else set()) or type(row['attempted']) is not bool or not number(row['elapsedMs']):return None
  if extra and row[extra] is not None and not (type(row[extra]) is int and (-2**31<=row[extra]<=2**31-1 if extra=='returncode' else 100<=row[extra]<=599)):return None
 containers=value.get('containers',{})
 if not isinstance(containers,dict) or containers.keys()-{'gateway','worker'}:return None
 for row in containers.values():
  if not isinstance(row,dict) or set(row)!={'present','imageMatches','running','health'} or any(type(row[key]) is not bool for key in ['present','imageMatches','running']) or row['health'] not in ['starting','healthy','unhealthy','unknown']:return None
 return json.loads(json.dumps(value))

def deployment_failure(error):
 code=getattr(error,'deployment_code','deployment_failed')
 if not isinstance(code,str) or re.fullmatch('preflight_[a-z_]{1,64}',code) is None:code='deployment_failed'
 kind=type(error).__name__
 if kind not in ['ShutdownUnconfirmed','TimeoutExpired','RuntimeError','ValueError','OSError','FileNotFoundError','PermissionError','CalledProcessError','JSONDecodeError']:kind='OtherError'
 result={'phase':_current_phase,'code':code,'exceptionType':kind}
 if kind=='ShutdownUnconfirmed' and len(error.args)==1 and type(error.args[0]) is str:
  # Only fixed messages from stop_confirmed are safe outside the host. Wrapped
  # docker errors can include invocation details and must stay private.
  reason={
   'PostgreSQL shutdown ownership is not confirmed':'ownership',
   'Expected PostgreSQL shutdown contract is missing':'contract',
   'PostgreSQL stopped state inspection failed':'inspection',
   'PostgreSQL stop command failed; composition retained':'stop_command',
   'PostgreSQL shutdown is not confirmed; containers and materials retained':'stopped_state',
  }.get(error.args[0])
  if reason:result['shutdownReason']=reason
 observed=getattr(error,'preflight_observation',None)
 if isinstance(observed,dict) and observed.get('containerState') in ['unknown','created','running','exited'] and all(type(observed.get(key)) is int and 0<=observed[key]<=2**40 for key in ['stdoutBytes','stderrBytes']):result['preflight']=observed
 startup=startup_failure_observation(getattr(error,'startup_observation',None))
 if startup is not None:result['startup']=startup
 return result

def progress_snapshot(entry,path):
 # private_json rejects unlinked files. A legitimate atomic replacement can
 # unlink the inode between open and fstat; retry only a verified replacement.
 for _ in range(3):
  before=path.lstat()
  try:return entry.private_json(path)
  except (OSError,ValueError,RuntimeError):
   after=path.lstat()
   trusted=lambda row:stat.S_ISREG(row.st_mode) and row.st_uid==0 and stat.S_IMODE(row.st_mode)==0o600 and row.st_nlink==1
   if (before.st_dev,before.st_ino)==(after.st_dev,after.st_ino) or not trusted(before) or not trusted(after):raise
 return None

def supervised_upgrade(entry,ticket,operation,resume_source=None):
 # The child keeps both inherited deployment locks and its own session. An SSH
 # disconnect may stop the CI observer, but cannot abandon a held public entry.
 root=RELEASES/'runners';root.mkdir(mode=0o700,parents=True,exist_ok=True)
 run=root/ticket['deploymentId'];binding=resume_source(False) if resume_source else None
 preflights=root/(ticket['deploymentId']+'-preflights');retry_allowed=False
 if run.exists():
  # Old installations without a bound request remain manual recovery only.
  if resume_source is None:raise FileExistsError('upgrade runner already exists; inspect retained release')
  previous=entry.private_json(run/'request.json');result=entry.private_json(run/'result.json');process=entry.private_json(run/'process.json')
  need(previous=={'version':1,'ticketDigest':digest(ticket),'source':binding} and result.get('ok') is False,'upgrade retry is not a bound terminal failure')
  need(not release_path(ticket['deploymentId']).exists(),'durable release cannot be retried')
  pid=process.get('pid');ticks=process.get('startTicks');need(type(pid) is int and pid>1 and isinstance(ticks,str) and re.fullmatch('[0-9]{1,20}',ticks),'upgrade process identity is unknown')
  try:alive=entry.process_ticks(pid)==ticks
  except (FileNotFoundError,ProcessLookupError):alive=False
  need(not alive,'upgrade runner is still active')
  need(resume_source(True)==binding,'upgrade source changed before retry')
  archived=root/(ticket['deploymentId']+'-failed-'+uuid.uuid4().hex);os.rename(run,archived);retry_allowed=True
 run.mkdir(mode=0o700)
 if binding is not None:entry.save_json(run/'request.json',{'version':1,'ticketDigest':digest(ticket),'source':binding})
 entry._harbor_preflight_directory=preflights;entry._harbor_preflight_retry_allowed=retry_allowed
 out=os.open(run/'runner.log',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
 pid=os.fork()
 if pid==0:
  try:
   global _progress_sink
   _progress_sink=lambda event:entry.save_json(run/'progress.json',event)
   os.setsid();null=os.open('/dev/null',os.O_RDONLY)
   os.dup2(null,0);os.close(null);os.dup2(out,1);os.dup2(out,2);os.close(out)
   entry.save_json(run/'process.json',{'pid':os.getpid(),'startTicks':entry.process_ticks(os.getpid()),'deploymentId':ticket['deploymentId']})
   try:
    result=operation();deployment_progress('finished','completed');entry.save_json(run/'result.json',{'ok':True,'result':result});os._exit(0)
   except BaseException as error:
    traceback.print_exc();entry.save_json(run/'result.json',{'ok':False,'errorCategory':type(error).__name__,'diagnostic':deployment_failure(error)});os._exit(1)
  except BaseException:traceback.print_exc();os._exit(2)
 os.close(out)
 last=None;last_emit=0
 while True:
  try:
   child,status=os.waitpid(pid,os.WNOHANG)
   progress=run/'progress.json'
   if progress.exists():
    event=progress_snapshot(entry,progress)
    if event is not None and event.get('phase') in PROGRESS_PHASES and event.get('state') in ['started','completed','failed','retained'] and (event!=last or time.monotonic()-last_emit>=15):
     elapsed=max(0,int((time.monotonic()-event.get('startedMonotonic',time.monotonic()))*1000))
     print(json.dumps({'event':'harbor_deployment_phase','phase':event['phase'],'state':event['state'],'elapsedMs':elapsed},sort_keys=True),file=sys.stderr,flush=True);last=event;last_emit=time.monotonic()
   if child:break
   time.sleep(.25)
  except InterruptedError:continue
 need(os.WIFEXITED(status),'upgrade runner exited without a confirmed result; inspect retained release')
 result=entry.private_json(run/'result.json')
 if os.WEXITSTATUS(status)!=0 or result.get('ok') is not True:
  failure=RuntimeError('upgrade failed; inspect private runner log and retained release');failure.deployment_diagnostic=result.get('diagnostic');raise failure
 return result['result']

METADATA_FILES=(Path('/var/lib/containerd/io.containerd.metadata.v1.bolt/meta.db'),Path('/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/metadata.db'))
METADATA_MAX_BYTES=512*1024*1024

@contextmanager
def metadata_residency(config):
 enabled=config.get('postgres_metadata_residency',False)
 need(type(enabled) is bool,'metadata residency must be a root boolean')
 if not enabled:
  yield;return
 import ctypes,resource
 lib=ctypes.CDLL(None,use_errno=True)
 lib.mmap.restype=ctypes.c_void_p;lib.mmap.argtypes=[ctypes.c_void_p,ctypes.c_size_t,ctypes.c_int,ctypes.c_int,ctypes.c_int,ctypes.c_long]
 lib.mlock.argtypes=[ctypes.c_void_p,ctypes.c_size_t];lib.munmap.argtypes=[ctypes.c_void_p,ctypes.c_size_t]
 files=[];sizes=[];mappings=[];previous=resource.getrlimit(resource.RLIMIT_MEMLOCK);changed=False
 try:
  total=0
  for path in METADATA_FILES:
   for parent in path.parents:
    info=parent.lstat();need(stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022,'metadata parent is not root controlled')
   fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK);files.append(fd);info=os.fstat(fd)
   need(stat.S_ISREG(info.st_mode) and info.st_uid==0 and info.st_nlink==1 and not info.st_mode&0o022 and info.st_size>0,'metadata file is not root controlled')
   total+=info.st_size;need(total<=METADATA_MAX_BYTES,'metadata residency exceeds memory budget');sizes.append(info.st_size)
  resource.setrlimit(resource.RLIMIT_MEMLOCK,(METADATA_MAX_BYTES,METADATA_MAX_BYTES));changed=True
  for fd,size in zip(files,sizes):
   need(os.fstat(fd).st_size==size,'metadata size changed before mapping')
   # This is a read-only performance aid, never a database snapshot or proof.
   # Kernel releases all mappings on process exit, including abnormal exit.
   ptr=lib.mmap(None,size,1,1,fd,0)
   if ptr==ctypes.c_void_p(-1).value:raise OSError(ctypes.get_errno(),'metadata mapping failed')
   mappings.append((ptr,size))
   if lib.mlock(ptr,size)!=0:raise OSError(ctypes.get_errno(),'metadata residency failed')
  yield
 finally:
  for ptr,size in reversed(mappings):lib.munmap(ptr,size)
  for fd in reversed(files):os.close(fd)
  if changed:resource.setrlimit(resource.RLIMIT_MEMLOCK,previous)

def run_with_metadata_residency(image,config,api,ticket,entry):
 deployment_progress('prepare')
 with metadata_residency(config):
  deployment_progress('prepare','completed');return run_upgrade(image,config,api,ticket,entry)

def deploy(image,config,archive,api):
 verify_retention_qualification(config)
 need(archive is None,'installed CI image required');ticket=validate_ticket(private_json(TICKET),image,config);verify_installed_tools(ticket);entry=load(api['ENTRY_HELPER'],'runtime_upgrade_entry')
 def retry_source(retry):
  if retry:need(config.get('postgres_storage_startup_guard') is True and api.get('_PLANNED_OPERATION_ACTIVE') is True,'retry requires completed Host operation reconciliation')
  active=entry.private_json(entry.ACTIVE);gw=api['inspect_container'](api['NAME']);worker=api['inspect_container'](api['NAME']+'-worker');verify_source(ticket,active,gw,worker)
  control=entry.entry_state();need(control.get('slot')=='candidate' and control.get('phase')=='active','retry requires active original entry');check_storage(ticket)
  pg=load(Path(__file__).with_name('postgres-deploy.py'),'retry_materials')
  materials=pg.source_preflight_material_identity(ticket['materialsDirectory'])
  return {'activeDigest':digest(active_identity(active)),'gateway':generation_identity(gw),'worker':generation_identity(worker),'materialsDigest':hashlib.sha256(repr(materials).encode()).hexdigest()}
 with controller_lock(entry):return supervised_upgrade(entry,ticket,lambda:run_with_metadata_residency(image,config,api,ticket,entry),resume_source=retry_source)

def generation_identity(row):
 return {key:row.get(key) for key in ['Id','Image']}|{'started':row.get('State',{}).get('StartedAt')}

def interrupt_entry_clients(entry,ticket,api,active,deadline,held_epoch):
 # Root ticket approval authorizes dropping only this entry's TCP clients.
 # The private Unix control socket and listening socket stay open.
 import subprocess
 need(ticket.get('interruptEntryClients') is True,'entry interruption not approved')
 runtime=load(Path(__file__).with_name('entry-runtime.py'),'upgrade_entry_interrupt_identity')
 profile=entry.validate(entry.private_json(entry.PROFILE));process_config=entry.private_json(entry.ENTRY_CONFIG);port=process_config.get('listenPort')
 need(type(port) is int and 1024<=port<=65535 and port==profile['entryPort'] and port!=8092,'entry interrupt listener configuration')
 row=runtime.inspect_entry(entry);pid=row.get('State',{}).get('Pid')
 need(type(pid) is int and pid>1 and row['State'].get('Running') is True and not any(row['State'].get(k) for k in ['Paused','Restarting','Dead']),'entry interrupt process state')
 ticks=entry.process_ticks(pid);namespace=Path('/proc',str(pid),'ns/net').stat();host_namespace=Path('/proc/self/ns/net').stat()
 need((namespace.st_dev,namespace.st_ino)==(host_namespace.st_dev,host_namespace.st_ino),'entry interrupt host namespace')
 def identity():
  need(entry.socket_owner(Path(entry.CONTROL))==pid and entry.process_ticks(pid)==ticks and entry.process_cgroup(pid)==profile['entryCgroup'],'entry interrupt process changed')
  current=runtime.inspect_entry(entry)
  need(current['Id']==row['Id'] and current['State'].get('Pid')==pid and current['State'].get('Running') is True and not any(current['State'].get(k) for k in ['Paused','Restarting','Dead']),'entry interrupt container changed')
  ns=Path('/proc',str(pid),'ns/net').stat();need((ns.st_dev,ns.st_ino)==(namespace.st_dev,namespace.st_ino),'entry interrupt namespace changed')
 def command(kill=False,listening=False):
  remaining=deadline-time.monotonic();need(remaining>0,'entry drain timeout')
  args=['/usr/bin/nsenter','-t',str(pid),'-n','/usr/bin/ss','-H','-O','-n','-t','-e','-p']
  if kill:args.append('-K')
  args+=['state','listening' if listening else 'established','( sport = :'+str(port)+' )']
  # ss can return zero with a SOCK_DESTROY error on stderr. Never interpret
  # unsupported/partial destruction as success, and never log endpoint output.
  value=subprocess.run(args,stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=min(15,remaining),env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C'})
  need(value.returncode==0 and not value.stderr.strip() and len(value.stdout)<=1048576,'entry TCP destroy unsupported or unconfirmed' if kill else 'entry TCP inventory unavailable')
  return value.stdout.splitlines()
 for tool in ['/usr/bin/nsenter','/usr/bin/ss']:trusted_code_bytes(tool)
 identity()
 current_active=entry.private_json(entry.ACTIVE);verify_source(ticket,current_active,api['inspect_container'](api['NAME']),api['inspect_container'](api['NAME']+'-worker'))
 state=entry.private_json(entry.STATE);view=state.get('activeRuntimeConfig')
 need(state.get('phase')=='activated' and view and state.get('candidate')==active.get('candidate'),'entry interrupt active runtime changed')
 entry.verify_resources(state,view);network_snapshot(ticket,entry,api['inspect_container'](api['NAME']),api['inspect_container'](api['NAME']+'-worker'))
 def owned(lines):
  inodes=set()
  for fd in Path('/proc',str(pid),'fd').iterdir():
   try:target=os.readlink(fd)
   except FileNotFoundError:continue
   match=re.fullmatch(r'socket:\[([0-9]+)\]',target)
   if match:inodes.add(match[1])
  for line in lines:
   inode=re.findall(r'\bino:([0-9]+)\b',line);owners=re.findall(r'\bpid=([0-9]+),',line)
   need(len(inode)==1 and inode[0] in inodes and owners and set(owners)=={str(pid)},'entry TCP socket ownership unknown')
 listeners=command(listening=True);need(listeners,'entry TCP listener absent');owned(listeners)
 established=command();owned(established);identity()
 control=entry.entry_state(timeout=min(125,max(0.001,deadline-time.monotonic())))
 need(control.get('slot')=='candidate' and control.get('phase')=='holding' and control.get('epoch')==held_epoch,'entry interrupt hold changed')
 if not established:return {'tcpResetRequested':False,'observedClients':0}
 reported=command(kill=True);identity()
 return {'tcpResetRequested':True,'observedClients':len(established),'reportedSockets':len(reported)}

def drain_active_entry(entry,ticket=None,api=None,active=None,*,wait_until_idle=False):
 # An idle preference keeps admission open until a safe window.
 # Ordinary releases start draining immediately.
 config=entry.private_json(entry.ENTRY_CONFIG);budget=config.get('drainTimeoutMs',config.get('shutdownTimeoutMs'))
 need(type(budget) is int and 1<=budget<=2147483647,'entry drain budget')
 deadline=time.monotonic()+budget/1000
 def current(command=None,epoch=None):
  remaining=deadline-time.monotonic();need(remaining>0,'entry drain timeout')
  value=entry.entry_state(command,epoch,timeout=min(125,remaining))
  need(time.monotonic()<deadline,'entry drain timeout')
  return value
 interrupt=ticket is not None and ticket.get('interruptEntryClients') is True
 wait_until_idle=wait_until_idle and not interrupt
 while True:
  control=current()
  need(control.get('slot')=='candidate' and control.get('phase')=='active' and type(control.get('epoch')) is int and control['epoch']>=0,'current entry is not active PG')
  if wait_until_idle:
   count=control.get('inflight')
   need(type(count) is int and count>=0,'entry idle count')
   if count:
    time.sleep(min(0.1,max(0,deadline-time.monotonic())))
    continue
  epoch=control['epoch']+1
  control=current('hold',control['epoch'])
  need(control.get('phase')=='holding' and control.get('slot')=='candidate' and control.get('epoch')==epoch,'entry hold CAS')
  if interrupt:
   interrupt_entry_clients(entry,ticket,api,active,deadline,epoch)
   control=current()
  if not wait_until_idle or control.get('inflight')==0:
   break
  count=control.get('inflight')
  need(type(count) is int and count>0,'entry drain count')
  # A request can arrive between state and hold. Restore admission while it
  # runs and keep looking for an idle window within the same deadline.
  resumed=current('resume',epoch)
  need(resumed.get('phase')=='active' and resumed.get('slot')=='candidate' and resumed.get('epoch')==epoch+1,'entry resume CAS')
 while True:
  need(control.get('slot')=='candidate' and control.get('phase')=='holding' and control.get('epoch')==epoch,'held entry generation changed')
  count=control.get('inflight');need(type(count) is int and count>=0,'entry drain count')
  if count==0:break
  time.sleep(min(0.1,max(0,deadline-time.monotonic())))
  control=current()
 # Only issue drain once idle, so its long-running operation cannot lock the
 # control socket against a guarded resume while requests are still running.
 control=current('drain',epoch)
 need(control.get('slot')=='candidate' and control.get('phase')=='drained' and control.get('epoch')==epoch+1 and control.get('inflight')==0,'entry drain failed')
 return control

CONSUMPTION_POLICY_CONTRACT='v1'
SOURCE_CONSUMPTION_QUERY="""
WITH fields AS (
 SELECT a.attname,format_type(a.atttypid,a.atttypmod) kind,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) default_value
 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
 WHERE a.attrelid='harbor.keys'::regclass AND a.attname IN ('consumption_policy','consumption_policy_version') AND a.attnum>0 AND NOT a.attisdropped
), shape AS (
 SELECT count(*) total,count(*) FILTER(WHERE attnotnull AND (attname='consumption_policy' AND kind='text' AND default_value='''inherit''::text' OR attname='consumption_policy_version' AND kind='bigint' AND default_value='0')) valid FROM fields
), current_keys AS MATERIALIZED (SELECT to_jsonb(k) value FROM harbor.keys k WHERE k.removed_at IS NULL)
SELECT COALESCE(bool_or(value->>'consumption_policy' IN ('api_only','subscription_only','api_first')),false) explicit,
 (SELECT total NOT IN (0,2) OR total=2 AND valid<>2 FROM shape) OR COALESCE(bool_or(CASE
 WHEN NOT(value?'consumption_policy') AND NOT(value?'consumption_policy_version') THEN false
 WHEN jsonb_typeof(value->'consumption_policy') IS DISTINCT FROM 'string' OR jsonb_typeof(value->'consumption_policy_version') IS DISTINCT FROM 'number' THEN true
 WHEN value->>'consumption_policy' NOT IN ('inherit','api_only','subscription_only','api_first') THEN true
 WHEN value->>'consumption_policy_version' !~ '^(0|[1-9][0-9]*)$' THEN true
 ELSE (value->>'consumption_policy_version')::numeric>9007199254740991 END),false) invalid
FROM current_keys
"""

def consumption_contract(proof):
 need(type(proof) is dict,'consumption_policy_proof_unknown')
 if 'consumption_policy_contract' not in proof:return None
 need(type(proof['consumption_policy_contract']) is str and proof['consumption_policy_contract']==CONSUMPTION_POLICY_CONTRACT,'consumption_policy_contract_unknown')
 return CONSUMPTION_POLICY_CONTRACT

def source_consumption_snapshot(api,ticket,entry,instance):
 verify_source(ticket,entry.private_json(entry.ACTIVE),api['inspect_container'](api['NAME']),api['inspect_container'](api['NAME']+'-worker'))
 need(instance.get('Id')==ticket['from']['containerId'] and instance.get('Image')==ticket['from']['imageId'],'consumption_policy_source_identity_changed')
 timeout=int(api['postgres_preflight_timeout_seconds'])
 program="import {createHash} from 'node:crypto';import {createRecordingProbeStore} from '/app/postgres-recording-storage.mjs';import {recordingDatabaseIdentity} from '/app/postgres-storage-report.mjs';const store=createRecordingProbeStore({connectionString:process.env.HARBOR_DATABASE_URL});const deadline=setTimeout(()=>{console.error('Source consumption query timed out');process.exit(1);},"+str(timeout*1000)+");try{const value=await store.transaction(async()=>{const identity=await recordingDatabaseIdentity(store);const row=await store.get("+json.dumps(SOURCE_CONSUMPTION_QUERY)+");return {contract:'harbor-consumption-legacy-key-snapshot-v1',database_digest:createHash('sha256').update(identity.cluster+'\\0'+identity.database).digest('hex'),...row};},{level:'REPEATABLE READ',readOnly:true});console.log(JSON.stringify(value));}catch{console.error('Source consumption query unavailable');process.exitCode=1;}finally{clearTimeout(deadline);await store.close();}"
 try:
  result=api['docker']('exec',instance['Id'],'node','--input-type=module','-e',program,timeout=timeout)
  need(len(result.stdout)<=4096,'consumption_policy_query_budget');value=json.loads(result.stdout)
 except Exception as error:raise RuntimeError('PostgreSQL runtime upgrade: consumption_policy_query_unavailable') from error
 need(type(value) is dict and set(value)=={'contract','database_digest','explicit','invalid'} and value['contract']=='harbor-consumption-legacy-key-snapshot-v1' and value['database_digest']==ticket['databaseDigest'] and type(value['explicit']) is bool and type(value['invalid']) is bool,'consumption_policy_query_unknown')
 need(value['invalid'] is False,'consumption_policy_metadata_unknown')
 need(value['explicit'] is False,'consumption_policy_explicit_keys_require_v1_target')
 return value

def consumption_upgrade_guard(pg,api,ticket,entry,gateway,common,target_proof):
 if consumption_contract(target_proof)==CONSUMPTION_POLICY_CONTRACT:return
 original=api['source_image_preflight']
 def guarded(instance,requested):
  try:
   proof=original(instance,requested)
   # Holding 8092 does not freeze TLS keepalive/loopback management writes.
   # Refuse a contract downgrade independently of the current Key snapshot.
   need(consumption_contract(proof) is None,'consumption_policy_target_unsupported: 旧目标不支持来源策略，不能回退来源策略版本（全inherit也不例外）')
   if instance.get('Id')==ticket['from']['containerId']:source_consumption_snapshot(api,ticket,entry,instance)
   return proof
  except pg.SourcePreflightRejected:raise
  except Exception as error:raise pg.SourcePreflightRejected(str(error)) from error
 api['source_image_preflight']=guarded
 values=pg.container_shutdown(api,gateway,'gateway');need(type(values) is dict,'consumption_policy_source_shutdown_unknown')
 requested=[next((label+'='+str(values[key]) for key,label in pg.SHUTDOWN_ENV.items() if item.startswith(label+'=')),item) for item in common]
 guarded(gateway,requested)  # Reject before hold; the existing stop path repeats this proof.

def retained_service_pairs(config):
 value=config.get('postgres_retained_service_pairs',0)
 need(type(value) is int and value in (0,1),'postgres_retained_service_pairs must be 0 or 1')
 return value

def verify_retention_qualification(config,ticket=None):
 keep=retained_service_pairs(config)
 if not keep:return None
 try:report=private_json(BACKUP_QUALIFICATION)
 except Exception as error:raise RuntimeError('PostgreSQL runtime upgrade: backup_pair_restore_unqualified') from error
 checks=['pair_rotation','reverse_publication','entry_rebind','restore_failure_preserves_source','ordinary_cleanup']
 need(type(report) is dict and set(report)=={'contract','hostToolsRevision','evidenceDigest','checks'} and report['contract']==BACKUP_CONTRACT and re.fullmatch('[a-f0-9]{40}',report.get('hostToolsRevision','')) and re.fullmatch('[a-f0-9]{64}',report.get('evidenceDigest','')) and type(report['checks']) is dict and set(report['checks'])==set(checks) and all(report['checks'][name] is True for name in checks),'backup_pair_restore_unqualified')
 if ticket is not None:need(report['hostToolsRevision']==ticket['hostToolsRevision'],'backup qualification host revision changed')
 return report

def backup_configuration(config):
 # Operator configuration stays in a private snapshot, never in CLI output.
 return {key:copy.deepcopy(value) for key,value in config.items() if key!='postgres_retained_service_pairs'}

QUOTA_SUBJECT_CONTRACT='quota-subject-coordination-v1'
def quota_subject_contract(proof):
 need(type(proof) is dict,'quota_subject_proof_unknown')
 value=proof.get('quota_subject_contract')
 if value is None:
  need('quota_subject_installed' not in proof,'quota_subject_marker_without_contract');return None
 need(value==QUOTA_SUBJECT_CONTRACT and type(proof.get('quota_subject_installed')) is bool,'quota_subject_proof_invalid');return value

DEPARTMENT_CONTRACT='harbor-department-isolation-v1'
def department_contract(proof):
 need(type(proof) is dict,'department_proof_unknown')
 value=proof.get('department_isolation_contract')
 if value is None:
  need('department_isolation_installed' not in proof,'department_marker_without_contract');return None
 need(value==DEPARTMENT_CONTRACT and type(proof.get('department_isolation_installed')) is bool,'department_proof_invalid');return value

def department_upgrade_guard(pg,api,ticket,gateway,worker,common,target_proof):
 target=department_contract(target_proof);target_quota=quota_subject_contract(target_proof);activate=ticket.get('activateDepartmentIsolation',False)
 need(type(activate) is bool,'department_activation_flag')
 target_native=target_proof.get('company_native_ownership_state')
 target_digest=target_proof.get('company_native_ownership_digest')
 approved_digest=ticket.get('companyNativeOwnershipDigest')
 apply_native=target_native=='legacy' and approved_digest is not None
 if target_native=='legacy':
  need(target_proof.get('company_native_ownership_legacy_runtime') is True or apply_native,'custody_native_conversion_required')
 if apply_native:
  need(not activate and target==DEPARTMENT_CONTRACT and target_proof.get('department_isolation_installed') is True
       and target_proof.get('company_native_ownership_legacy_runtime') is False,'custody_native_conversion_target_unsupported')
 elif approved_digest is not None:
  need(target_native=='converted' and target_digest==approved_digest,'custody_native_conversion_receipt_mismatch')
 if 'companyAccountCustody' in ticket:
  need(not activate and target==DEPARTMENT_CONTRACT and target_quota==QUOTA_SUBJECT_CONTRACT and target_proof.get('department_isolation_installed') is True and target_proof.get('quota_subject_installed') is True and target_proof.get('company_custody_contract')=='v1' and target_proof.get('company_custody_installed') is False and target_proof.get('dedicated_api_key_contract')=='v1','custody_activation_target_unsupported')
 if activate:
  need(target==DEPARTMENT_CONTRACT,'department_activation_target_unsupported')
  need(target_quota==QUOTA_SUBJECT_CONTRACT,'quota_subject_activation_target_unsupported')
 original=api['source_image_preflight'];proofs=[]
 def guarded(instance,requested):
  proof=original(instance,requested);source=department_contract(proof);source_quota=quota_subject_contract(proof)
  if proof.get('company_management_enabled') is True:
   need(target_proof.get('company_management_enabled') is not False and
        (proof['company_management_legacy_compatible'] is True or target_proof.get('company_management_enabled') is True),
        'company_management_credentials_require_compatible_target')
  if proof.get('dedicated_api_key_installed',False):need(target_proof.get('dedicated_api_key_contract')=='v1' and target_proof.get('dedicated_api_key_installed') is True,'dedicated_api_key_installed_requires_compatible_target')
  if proof.get('company_custody_installed',False) and not apply_native:need(target_proof.get('company_custody_contract')=='v1' and target_proof.get('company_custody_installed') is True,'custody_installed_requires_compatible_target')
  source_native=proof.get('company_native_ownership_state')
  if apply_native:
   need(source_native=='legacy' and proof.get('company_native_ownership_legacy_runtime') is True,
        'custody_native_conversion_requires_bridge_source')
  if 'converted' in [target_native,source_native]:
   need(source_native==target_native=='converted' and target_digest==proof.get('company_native_ownership_digest'),
        'custody_conversion_requires_compatible_source_and_target')
  if proof.get('quota_subject_installed',False):need(target_quota==QUOTA_SUBJECT_CONTRACT,'quota_subject_installed_requires_compatible_target')
  if target_proof.get('quota_subject_installed',False) or activate:need(source_quota==QUOTA_SUBJECT_CONTRACT,'quota_subject_bridge_release_required')
  if proof.get('department_isolation_installed',False):need(target==DEPARTMENT_CONTRACT,'department_installed_requires_compatible_target')
  if activate:need(source==DEPARTMENT_CONTRACT,'department_bridge_release_required')
  return proof
 api['source_image_preflight']=guarded
 if target==DEPARTMENT_CONTRACT:
  for instance,role in [(gateway,'gateway'),(worker,'worker')]:
   values=pg.container_shutdown(api,instance,role)
   need(type(values) is dict,'department_source_shutdown_unknown')
   requested=[next((label+'='+str(values[key]) for key,label in pg.SHUTDOWN_ENV.items() if item.startswith(label+'=')),item) for item in common]
   proofs.append(guarded(instance,requested))
 return proofs

def backup_input_diagnostics_required(common,row):
 # These are the already validated fixed composition arguments, not request data.
 lines=list(row.get('Config',{}).get('Env',[]))
 for index,item in enumerate(common[:-1]):
  if item=='--env-file':lines.extend(Path(common[index+1]).read_text().splitlines())
  elif item=='--env':lines.append(common[index+1])
 return 'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1' in lines

def qualify_backup(pg,api,config,ticket,active,gateway,worker,common,target_proof):
 report=verify_retention_qualification(config,ticket)
 if report is None:return None
 proofs=[]
 for row,role in [(gateway,'gateway'),(worker,'worker')]:
  values=pg.container_shutdown(api,row,role)
  requested=[next((label+'='+str(values[key]) for key,label in pg.SHUTDOWN_ENV.items() if item.startswith(label+'=')),item) for item in common]
  source=api['source_image_preflight'](row,requested)
  diagnostic_key='input_shape_diagnostics_contract'
  need(all(value in (None,'v1') for value in [source.get(diagnostic_key),target_proof.get(diagnostic_key)]),'backup input diagnostics contract invalid')
  if backup_input_diagnostics_required(common,row):need(source.get(diagnostic_key)==target_proof.get(diagnostic_key)=='v1','backup enabled input diagnostics contract incompatible')
  # A read-only optional diagnostic capability is not a persisted data contract.
  # All other source/data/recording contracts retain the existing exact equality.
  contracts={key for key in source.keys()|target_proof.keys() if key.endswith('_contract') and key!=diagnostic_key}|{'contract','schema_digest','database_digest','device_ca_digest'}
  need(all(source.get(key)==target_proof.get(key) for key in contracts),'backup code/data/recording contracts are incompatible')
  need(pg.rollback_environment_matches(row,ticket['materialsDirectory'],source.get('context_capture_guard_contract')=='v1'),'backup original environment is incompatible')
  proofs.append(source)
 image=api['inspect_image'](ticket['from']['image']);need(image and image.get('Id')==ticket['from']['imageId'],'backup immutable image changed')
 prior=active.get('approval',{});need(prior.get('configDigest')==ticket['from']['imageId'] and re.fullmatch(DIGEST,prior.get('manifestDigest','')),'backup source image approval unavailable')
 return {'contract':BACKUP_CONTRACT,'qualificationDigest':digest(report),'hostToolsRevision':ticket['hostToolsRevision'],'image':ticket['from']['image'],'configDigest':ticket['from']['imageId'],'manifestDigest':prior['manifestDigest'],'configuration':backup_configuration(config),'active':copy.deepcopy(active),'sourceProofs':proofs,'sameDatabase':True}

def retired_container(api,identifier):
 result=api['docker']('container','inspect',identifier,check=False,timeout=10)
 if result.returncode==0:
  rows=json.loads(result.stdout);need(type(rows) is list and len(rows)==1 and type(rows[0]) is dict and rows[0].get('Id')==identifier,'retired container inspect invalid');return rows[0]
 inventory=api['docker']('container','ls','--all','--no-trunc','--filter','id='+identifier,'--format','{{.ID}}',check=False,timeout=10)
 need(inventory.returncode==0 and not inventory.stdout.strip(),'retired container absence unconfirmed')
 return None

def retired_pair(record,api):
 ticket=record.get('ticket',{});source=ticket.get('from',{})
 need(record.get('contract')==CONTRACT and record.get('phase')=='complete' and record.get('ticketDigest')==digest(ticket) and re.fullmatch(UUID,ticket.get('deploymentId','')),'retired release is not a completed publication')
 need(all(re.fullmatch('[a-f0-9]{64}',source.get(key,'')) for key in ['containerId','workerId']) and source['containerId']!=source['workerId'] and re.fullmatch(DIGEST,source.get('imageId','')),'retired source identity invalid')
 return {'release':ticket['deploymentId'],'members':[{'id':source[field],'image':source['imageId'],'previous':name+'-previous','retired':name+'-retired-pg-'+source[field][:12],'role':role} for name,field,role in [(api['NAME'],'containerId','gateway'),(api['NAME']+'-worker','workerId','worker')]]}

def retained_backup(entry,record,api):
 pair=retired_pair(record,api);snapshot=entry.private_json(release_path(pair['release'])/'backup.json')
 need(digest(snapshot)==record.get('backupDigest') and snapshot.get('contract')==BACKUP_CONTRACT and snapshot.get('sameDatabase') is True and snapshot.get('image')==record['ticket']['from']['image'] and snapshot.get('configDigest')==record['ticket']['from']['imageId'] and re.fullmatch(DIGEST,snapshot.get('manifestDigest','')) and type(snapshot.get('configuration')) is dict,'backup snapshot binding invalid')
 return snapshot

def retired_cleanup(config,api,entry,record=None,protect_retained=False):
 """Retry exact committed code pairs; never removes volumes or images."""
 need(type(protect_retained) is bool,'retention protection must be boolean')
 keep=retained_service_pairs(config) or protect_retained;verify_retention_qualification(config);ledger_path=RELEASES/'retired-services.json'
 ledger=entry.private_json(ledger_path) if ledger_path.exists() else {'version':1,'pairs':[]}
 need(type(ledger) is dict and set(ledger)=={'version','pairs'} and type(ledger['version']) is int and ledger['version']==1 and type(ledger['pairs']) is list,'retired service ledger invalid')
 records={}
 # A release is the fallback intent if the first ledger write was interrupted.
 for directory in RELEASES.iterdir():
  if not re.fullmatch(UUID,directory.name):continue
  candidate=directory/'release.json'
  if candidate.exists():
   saved=entry.private_json(candidate)
   if saved.get('phase')=='committed':
    # Both post-publication writes may have failed. Do not mistake the absence
    # of a pending flag for successful retirement; require explicit completion
    # recovery after checking the live entry, before another deployment holds it.
    source=saved.get('ticket',{}).get('from',{})
    for name,field in [(api['NAME']+'-previous','containerId'),(api['NAME']+'-worker-previous','workerId')]:
     row=api['inspect_container'](name)
     need(not row or row.get('Id')!=source.get(field),'retired_cleanup_commit_confirmation_required')
   if saved.get('cleanup',{}).get('state')=='pending':records[directory.name]=saved
 if record is not None:records[record['ticket']['deploymentId']]=record
 for release,saved in records.items():
  pair=retired_pair(saved,api);need(pair['release']==release,'retired release path differs')
  existing=next((item for item in ledger['pairs'] if item.get('release')==release),None)
  need(existing is None or existing==pair,'retired pair changed')
  if existing is None:ledger['pairs'].append(pair)
 for pair in ledger['pairs']:
  need(type(pair) is dict and re.fullmatch(UUID,pair.get('release','')),'retired pair invalid')
  saved=records.get(pair['release']) or entry.private_json(release_path(pair['release'])/'release.json')
  need(pair==retired_pair(saved,api),'retired ledger differs from completed release');records[pair['release']]=saved
 if ledger['pairs']:entry.save_json(ledger_path,ledger) # Intent precedes deletion.
 status={'state':'complete','retainedPairs':0,'pendingPairs':0,'sameDatabase':True}
 def locate(member):
  active=entry.private_json(entry.ACTIVE);active_ids={active.get('candidate',{}).get('containerId'),*active.get('networkSnapshot',{}).get('candidateNetworkContainerIds',[])}
  need(re.fullmatch('[a-f0-9]{64}',active.get('candidate',{}).get('containerId','')) and member['id'] not in active_ids,'active reference cannot be retired')
  need(all((api['inspect_container'](name) or {}).get('Id')!=member['id'] for name in [api['NAME'],api['NAME']+'-worker']),'active service cannot be retired')
  row=retired_container(api,member['id'])
  if row is None:return None
  need(row.get('Image')==member['image'] and row.get('State',{}).get('Running') is False and not any(row.get('State',{}).get(key) for key in ['Paused','Restarting','Dead']),'retired service identity or state changed')
  need(row.get('Config',{}).get('Labels',{}).get('com.aistrong.project')==api['NAME'] and row['Config'].get('Cmd')==['node','/app/postgres-'+member['role']+'.mjs'],'retired service ownership changed')
  matches=[name for name in [member['previous'],member['retired']] if (api['inspect_container'](name) or {}).get('Id')==member['id']]
  need(len(matches)==1,'retired service name changed');return matches[0]
 remaining=[]
 candidates=[pair for pair in ledger['pairs'] if records[pair['release']].get('backupDigest')]
 retained=candidates[-1] if keep and candidates else None
 if keep and record is not None:need(retained is not None and retained['release']==record['ticket']['deploymentId'],'new backup qualification missing')
 # Qualify the replacement before removing any previously recoverable pair.
 if retained is not None:retained_backup(entry,records[retained['release']],api)
 original_pairs=list(ledger['pairs'])
 ordered=([retained] if retained else [])+[pair for pair in ledger['pairs'] if pair is not retained]
 for pair in ordered:
  try:
   located=[locate(member) for member in pair['members']]
   if pair is retained:
    need(all(located),'backup service pair is incomplete')
    for member,name in zip(pair['members'],located):
     if name!=member['retired']:
      need(api['inspect_container'](member['retired']) is None,'backup retired name occupied');locate(member);api['docker']('rename',member['id'],member['retired'],timeout=30);need(locate(member)==member['retired'],'backup retirement rename unconfirmed')
    remaining.append(pair);status['retainedPairs']=1
    saved=records[pair['release']];saved['cleanup']={'state':'retained','retainedPairs':1,'pendingPairs':0,'sameDatabase':True};entry.save_json(release_path(pair['release'])/'release.json',saved)
    continue
   for member,name in zip(pair['members'],located):
    if name is not None:
     locate(member);api['docker']('rm',member['id'],timeout=30);need(retired_container(api,member['id']) is None,'retired deletion unconfirmed')
   saved=records[pair['release']];saved['cleanup']={'state':'complete','retainedPairs':0,'pendingPairs':0,'sameDatabase':True};entry.save_json(release_path(pair['release'])/'release.json',saved)
   ledger['pairs']=[item for item in ledger['pairs'] if item is not pair];entry.save_json(ledger_path,ledger)
  except Exception:
   if pair not in remaining:remaining.append(pair)
   status.update(state='pending',errorCategory='retired_service_cleanup_pending');status['pendingPairs']+=1
   if pair is retained:
    remaining.extend(item for item in ordered if item is not pair and item not in remaining);break
 ledger['pairs']=[pair for pair in original_pairs if pair in remaining];entry.save_json(ledger_path,ledger)
 return status

def finish_retired_cleanup(config,api,entry,record,path):
 # Publication is already durable. Cleanup failure must not roll back live code.
 record.update(phase='complete',cleanup={'state':'pending','errorCategory':'retired_service_cleanup_pending'})
 try:
  entry.save_json(path/'release.json',record)
  record['cleanup']=retired_cleanup(config,api,entry,record)
 except Exception:record['cleanup']={'state':'pending','errorCategory':'retired_service_cleanup_pending'}
 try:entry.save_json(path/'release.json',record)
 except Exception:record['cleanup']={'state':'pending','errorCategory':'retired_service_cleanup_record_failed'}
 return record['cleanup']

def run_upgrade(image,config,api,ticket,entry):
 deployment_progress('source_validation')
 verify_retention_qualification(config,ticket)
 pg=load(Path(__file__).with_name('postgres-deploy.py'),'runtime_upgrade_composition')
 pg.gateway_startup_timeout_seconds(config)
 preflight_timeout=pg.preflight_timeout_seconds(config.get('postgres_preflight_timeout_seconds',30))
 active,original,gateway=entry.active_record();worker=api['inspect_container'](api['NAME']+'-worker');verify_source(ticket,active,gateway,worker);check_storage(ticket)
 # The migrated instance supervisor must already recognize this Host tool
 # generation. Discover a missing refresh while the public entry is active.
 pg.storage_restart_policy(config)
 if RELEASES.exists():need(retired_cleanup(config,api,entry,protect_retained=True)['state']=='complete','retired_service_cleanup_pending: retry before starting another upgrade')
 pg_api={**api,'STACK':ticket['materialsDirectory'],'postgres_preflight_timeout_seconds':preflight_timeout,'deployment_progress':deployment_progress}
 # Only maintenance-object reads retry transient daemon observation failures.
 # Each read remains bounded by the existing validated preflight budget;
 # the underlying global/source inspector and all mutations stay unchanged.
 pg_api['maintenance_container_inspection']=lambda target,*,retry_deadline=None:pg.container_inspection(pg_api,target,[],retry_deadline=time.monotonic()+preflight_timeout if retry_deadline is None else retry_deadline)
 if isinstance(getattr(entry,'_harbor_preflight_directory',None),Path):pg_api.update(preflight_directory=str(entry._harbor_preflight_directory),preflight_read=entry.private_json,preflight_save=entry.save_json,preflight_retry_allowed=getattr(entry,'_harbor_preflight_retry_allowed',False) is True)
 common,_=pg.configuration(config,pg_api['STACK']);pg.verify_candidate_image(api['inspect_image'](image),approval(ticket),image);deployment_progress('preflight_target');proof=pg.image_proof(pg_api,image,common)
 need(all(proof[k]==ticket[v] for k,v in [('database_digest','databaseDigest'),('schema_digest','schemaDigest'),('device_ca_digest','deviceCaDigest')]),'new image changed database/schema/device identity')
 deployment_progress('preflight_sources');pg.container_shutdown(pg_api,gateway,'gateway');pg.container_shutdown(pg_api,worker,'worker')
 pg_api['source_image_preflight']=pg.prepare_source_image_preflights(pg_api,[(gateway,'gateway'),(worker,'worker')],common)
 consumption_upgrade_guard(pg,pg_api,ticket,entry,gateway,common,proof)
 department_sources=department_upgrade_guard(pg,pg_api,ticket,gateway,worker,common,proof)
 deployment_progress('preflight_backup');backup=qualify_backup(pg,pg_api,config,ticket,active,gateway,worker,common,proof)
 deployment_progress('network_validation')
 network_snapshot(ticket,entry,gateway,worker)
 # Image and backup probes can take minutes. Recheck the live guard before
 # creating release state, changing the probe bridge, or holding admission.
 deployment_progress('runtime_guard');pg.storage_restart_policy(config)
 RELEASES.mkdir(mode=0o700,exist_ok=True);path=release_path(ticket['deploymentId']);path.mkdir(mode=0o700);record={'contract':CONTRACT,'ticket':ticket,'ticketDigest':digest(ticket),'phase':'prepared','offhostVerified':False};entry.save_json(path/'release.json',record);entry.save_json(path/'active.before.json',active)
 if backup is not None:
  entry.save_json(path/'backup.json',backup);record['backupDigest']=digest(backup);entry.save_json(path/'release.json',record)
 context=SimpleNamespace(config=original,state=entry.private_json(entry.STATE));entry.EntryDeployment.enter_probe_worker(context);entry.EntryDeployment.allow_probe_worker(context)
 active=entry.private_json(entry.ACTIVE);record['fromActive']=active;entry.save_json(path/'release.json',record);gate=None;gate_attempted=False;commit_started=False
 target=approval(ticket);activation_state='pending'
 def activation(action,requested):
  nonlocal activation_state
  need(requested==image and digest(private_json(TICKET))==record['ticketDigest'],'one-time ticket changed')
  if action=='consume':activation_state='active'
  elif action=='revoke':activation_state='failed' # Same DB: never revoke the shared runtime role.
  elif action not in ['check','preflight','status']:raise ValueError('Unknown PG upgrade action')
  return {**target,'state':activation_state,**({'proof':proof} if action=='preflight' else {})}
 def http_code(port,path,headers=None):
  row=api['inspect_container'](api['NAME']);need(row and row['Config'].get('Image')==image and row.get('Image') in [target['configDigest'],target['manifestDigest']] and row['Config'].get('Labels',{}).get('com.harbor.activation-deployment-id')==target['deploymentId'] and row['Config']['Labels'].get('com.harbor.activation-receipt')==target['receiptDigest'],'probe candidate identity')
  return probe(entry,ticket,row,port,path,headers)
 verify_installed_tools(ticket)
 try:
  if proof.get('usage_rollup_cascade_contract') is not None:
   deployment_progress('usage_plan')
   cascade=load(Path(__file__).with_name('postgres-usage-cascade.py'),'runtime_upgrade_usage_cascade')
   pg_api['usage_cascade_release']=cascade.UsageCascadeRelease(api=pg_api,entry=entry,ticket=ticket,active=active,gateway=gateway,worker=worker,image=image,proof=proof,record=record,path=path)
  if department_contract(proof)==DEPARTMENT_CONTRACT:
   deployment_progress('department_plan')
   department=load(Path(__file__).with_name('postgres-department-release.py'),'runtime_upgrade_department')
   pg_api['department_release']=department.DepartmentRelease(api=pg_api,entry=entry,ticket=ticket,active=active,gateway=gateway,worker=worker,image=image,proof=proof,record=record,path=path,source_proofs=department_sources)
  deployment_progress('switch_drain')
  record['phase']='draining-entry';entry.save_json(path/'release.json',record)
  control=drain_active_entry(entry,ticket,api,active,wait_until_idle=ticket.get('waitForEntryIdle',False))
  gate_attempted=True;gate=gate_install(entry,ticket,config);record.update(phase='holding',gate=gate);entry.save_json(path/'release.json',record);record['retiredSqlite']=retire_sqlite(api,ticket);entry.save_json(path/'release.json',record)
  pg_api.update(runtime_upgrade=True,retain_previous=True,activation=activation,http_code=http_code)
  deployment_progress('switch_apply');result=pg.deploy(image,config,None,pg_api);new_gateway=api['inspect_container'](api['NAME']);new_worker=api['inspect_container'](api['NAME']+'-worker')
  deployment_progress('switch_verify')
  try:require_native_ownership_receipt(pg,pg_api,ticket,record,new_gateway,new_worker,common)
  except Exception as error:raise pg.ShutdownUnconfirmed('Candidate native ownership is unconfirmed; admission remains held') from error
  commit_started=True;publish(entry,ticket,record,new_gateway,new_worker,active);gate_remove(entry,gate);gate=None
  retire_custody_auth(entry,ticket,record)
  deployment_progress('cleanup');cleanup=finish_retired_cleanup(config,api,entry,record,path);deployment_progress('cleanup','completed')
  return {'contract':CONTRACT,'state':'active','sameDatabase':True,'offhostVerified':False,'composition':result,'cleanup':cleanup}
 except Exception as error:
  if isinstance(error,pg.ShutdownUnconfirmed) and record['phase']!='prepared':
   record.update(phase='stop-unknown',errorCategory='shutdown_unconfirmed');entry.save_json(path/'release.json',record);raise
  if not commit_started and not (gate_attempted and gate is None):
   old_gateway=api['inspect_container'](api['NAME']);old_worker=api['inspect_container'](api['NAME']+'-worker')
   verify_source(ticket,entry.private_json(entry.ACTIVE),old_gateway,old_worker)
   if not gate_attempted or isinstance(error,pg.SourcePreflightRejected):
    # Before gate installation or a source preflight rejection, no source
    # member was changed. Do not require the rejected recording-storage fact
    # again to restore the unchanged, core-ready composition.
    # Readiness must not depend on the held public admission path.
    # Check the exact unchanged PG pair via its private candidate bridge, then
    # release admission without rebuilding networking or replaying deployment.
    state=entry.private_json(entry.STATE);runtime=state.get('activeRuntimeConfig')
    need(state.get('phase')=='activated' and runtime and state.get('candidate')==active.get('candidate'),'unchanged entry runtime required')
    entry.verify_resources(state,runtime);network_snapshot(ticket,entry,old_gateway,old_worker)
    if gate_attempted:
     need(all(row.get('State',{}).get('Running') is True and not any(row['State'].get(k) for k in ['Paused','Restarting','Dead','OOMKilled']) for row in [old_gateway,old_worker]),'unchanged source is not running')
     need(probe(entry,ticket,old_gateway,8092,'/ready')==200,'unchanged candidate is not core-ready')
     gate_remove(entry,gate);gate=None
    else:need(entry.candidate_slot_ready(runtime['bridge']['address'],8092),'unchanged candidate is not ready')
    control=entry.entry_state();need(control.get('slot')=='candidate' and control.get('phase') in ['active','holding','drained'],'unchanged entry control required')
    if control['phase']!='active':entry.entry_state('resume',control['epoch'])
    record.update(phase='rolled-back-pg',errorCategory='source_preflight_rejected' if gate_attempted else 'before_composition');entry.save_json(path/'release.json',record);retire_custody_auth(entry,ticket,record)
    raise
   check_storage(ticket)
   old_approval=active['approval'];pg.verify_started_composition({**pg_api,'http_code':lambda port,p,headers=None:probe(entry,ticket,old_gateway,port,p,headers)},ticket['from']['image'],config,int(time.time()*1000),old_approval)
   # Restarted PG containers have new veths. Rebind only the exact approved
   # restored pair and infrastructure before the existing guarded rebuild.
   restored=entry.private_json(entry.ACTIVE);restored['networkSnapshot']={**restored.get('networkSnapshot',{}),**network_snapshot(ticket,entry,old_gateway,old_worker)};entry.save_json(entry.ACTIVE,restored)
   entry.refresh_active()
   if gate is not None:gate_remove(entry,gate)
   record['phase']='rolled-back-pg'
   diagnostic_restart=pg_api.get('input_diagnostics_restart')
   if diagnostic_restart is not None:record['inputDiagnosticsRollback']=copy.deepcopy(diagnostic_restart)
   entry.save_json(path/'release.json',record);retire_custody_auth(entry,ticket,record)
  raise


def retained_restore_ticket(config,api,entry,expected_release):
 """Build a new root ticket; never accepts image/source fields from a client."""
 import uuid
 active=entry.private_json(entry.ACTIVE);current=private_json(TICKET)
 verify_retention_qualification({**config,'postgres_retained_service_pairs':1},current)
 current_matches=active.get('approval',{}).get('deploymentId')==current.get('deploymentId') and approval_binding(active['approval'])==approval_binding(approval(current))
 retry=current.get('restoreBackupRelease')==expected_release and current.get('from',{}).get('activeIdentityDigest')==digest(active_identity(active))
 need(current_matches or retry,'another root deployment ticket is pending')
 ledger=entry.private_json(RELEASES/'retired-services.json');need(ledger.get('version')==1 and type(ledger.get('pairs')) is list and len(ledger['pairs'])==1,'exactly one retained service pair required')
 pair=ledger['pairs'][0];need(pair.get('release')==expected_release and re.fullmatch(UUID,expected_release),'retained release selection changed')
 record=entry.private_json(release_path(expected_release)/'release.json');need(pair==retired_pair(record,api),'retained release binding changed');snapshot=retained_backup(entry,record,api)
 need(backup_configuration(config)==snapshot['configuration'],'retained service configuration changed; requalification required')
 for member in pair['members']:
  row=retired_container(api,member['id']);need(row and row.get('Image')==member['image'] and row.get('State',{}).get('Running') is False and row.get('Config',{}).get('Cmd')==['node','/app/postgres-'+member['role']+'.mjs'] and row['Config'].get('Labels',{}).get('com.aistrong.project')==api['NAME'] and (api['inspect_container'](member['retired']) or {}).get('Id')==member['id'],'retained service pair changed')
  mounts={v.get('Destination'):(v.get('Source'),v.get('RW')) for v in row.get('Mounts',[]) if v.get('Destination') in ['/app/data','/app/runtime']}
  need(mounts=={'/app/data':(record['ticket']['materialsDirectory']+'/pg-data',True),'/app/runtime':(record['ticket']['materialsDirectory']+'/runtime',True)},'retained service materials changed')
 if retry:need(current.get('to',{}).get('image')==snapshot['image'] and current['to'].get('configDigest')==snapshot['configDigest'],'pending restore target differs')
 image=api['inspect_image'](snapshot['image']);need(image and image.get('Id')==snapshot['configDigest'],'retained image is missing or changed')
 gateway=api['inspect_container'](api['NAME']);worker=api['inspect_container'](api['NAME']+'-worker');need(gateway and worker and gateway['Id']==active.get('candidate',{}).get('containerId') and all(row.get('State',{}).get('Running') is True for row in [gateway,worker]),'current source pair is unavailable')
 ticket={key:copy.deepcopy(value) for key,value in current.items() if key not in ['deploymentId','from','to','restoreBackupRelease','companyAccountCustody']}
 ticket.update(deploymentId=str(uuid.uuid4()),restoreBackupRelease=expected_release,**{'from':{'image':active['image'],'imageId':gateway['Image'],'containerId':gateway['Id'],'workerId':worker['Id'],'activeIdentityDigest':digest(active_identity(active))},'to':{'image':snapshot['image'],'revision':snapshot['image'].rsplit(':',1)[1],'configDigest':snapshot['configDigest'],'manifestDigest':snapshot['manifestDigest']}})
 validate_ticket(ticket,snapshot['image'],config);verify_source(ticket,active,gateway,worker);check_storage(ticket);network_snapshot(ticket,entry,gateway,worker)
 return ticket

def recovery_facts(config,api,entry,expected_release):
 """Read exact durable identities under both deployment locks; never infer death."""
 need(isinstance(expected_release,str) and re.fullmatch(UUID,expected_release),'expected recovery release required')
 record=entry.private_json(release_path(expected_release)/'release.json');ticket=record.get('ticket',{})
 validate_ticket(ticket,ticket.get('to',{}).get('image'),config);verify_installed_tools(ticket)
 need(ticket.get('deploymentId')==expected_release and record.get('contract')==CONTRACT and record.get('ticketDigest')==digest(ticket) and private_json(TICKET)==ticket,'recovery ticket changed')
 process=entry.private_json(RELEASES/'runners'/expected_release/'process.json')
 need(process.get('deploymentId')==expected_release and type(process.get('pid')) is int and process['pid']>1 and isinstance(process.get('startTicks'),str) and re.fullmatch('[0-9]{1,20}',process['startTicks']),'recovery runner identity unknown')
 try:alive=entry.process_ticks(process['pid'])==process['startTicks']
 except (FileNotFoundError,ProcessLookupError):alive=False
 need(not alive,'original runner still active')
 need(record.get('phase') in ['holding','stop-unknown','committing','committed','complete'],'release is not recoverable in place')
 active=entry.private_json(entry.ACTIVE);gateway=api['inspect_container'](api['NAME']);worker=api['inspect_container'](api['NAME']+'-worker')
 verify_target(ticket,gateway,worker,ready=False)
 committed=approval_binding(active.get('approval',{}))==approval_binding(approval(ticket))
 if committed:need(active.get('image')==ticket['to']['image'] and active.get('candidate',{}).get('containerId')==gateway['Id'] and active['candidate'].get('imageId')==gateway['Image'] and record.get('candidate',{}).get('containerId')==gateway['Id'] and record.get('workerId')==worker['Id'],'committed recovery composition changed')
 else:
  need(record['phase'] not in ['committed','complete'],'published release lost ACTIVE binding')
  need(digest(active_identity(active))==ticket['from']['activeIdentityDigest'],'recovery original ACTIVE changed')
 for field in ['containerId','workerId']:
  old=api['inspect_container'](ticket['from'][field])
  need(old is None and committed or old is not None and old.get('Id')==ticket['from'][field] and old.get('State',{}).get('Running') is False and old['State'].get('Status')=='exited' and not any(old['State'].get(k) for k in ['Paused','Restarting','Dead']),'old source is not confirmed stopped')
 tables=json.loads(entry.execute(['/usr/sbin/nft','--json','list','tables']));gated=any(v.get('table',{}).get('name')==GATE for v in tables.get('nftables',[]))
 control=entry.entry_state()
 if gated:need(gate_snapshot(entry)==record.get('gate') and control.get('slot')=='candidate' and control.get('phase') in ['drained','active'] and (committed or control.get('phase')=='drained' and control.get('inflight')==0),'recovery admission changed')
 else:need(committed and record['phase'] in ['committed','complete'] and control.get('slot')=='candidate' and control.get('phase')=='active','recovery gate is missing')
 check_storage(ticket)
 return record,ticket,active,gateway,worker,committed,gated

def recover_candidate(config,api,entry,expected_release,*,restart=False):
 need(type(restart) is bool,'recovery restart must be explicit')
 record,ticket,active,gateway,worker,committed,gated=recovery_facts(config,api,entry,expected_release)
 path=release_path(expected_release);intent={'version':1,'ticketDigest':digest(ticket),'gateway':gateway['Id'],'worker':worker['Id']}
 journal=path/'recovery.json'
 if journal.exists():need(entry.private_json(journal).get('identity')==intent,'recovery container identity changed')
 def save(stage):entry.save_json(journal,{'identity':intent,'stage':stage,'at':int(time.time()*1000)})
 pg=load(Path(__file__).with_name('postgres-deploy.py'),'recovery_composition');pg.gateway_startup_timeout_seconds(config)
 def current():
  g=api['inspect_container'](api['NAME']);w=api['inspect_container'](api['NAME']+'-worker');verify_target(ticket,g,w,ready=False)
  need(g['Id']==intent['gateway'] and w['Id']==intent['worker'],'recovery generation changed');return g,w
 probe_api={**api,'STACK':ticket['materialsDirectory'],'http_code':lambda port,p,headers=None:probe(entry,ticket,current()[0],port,p,headers)}
 started=int(time.time()*1000)
 if restart:
  need(not committed and gated and entry.entry_state().get('phase')=='drained','restart only allowed before publication behind original gate')
  save('quiescing-worker')
  if worker['State'].get('Running'):
   # SIGTERM only: expiry retains evidence; recovery never escalates to SIGKILL.
   shutdown=pg.shutdown_configuration(config.get('postgres_shutdown'));api['docker']('kill','--signal=SIGTERM',worker['Id'],timeout=30)
   deadline=time.monotonic()+shutdown['worker_stop_ms']/1000
   while time.monotonic()<deadline:
    gateway,worker=current()
    if worker['State'].get('Running') is False:break
    time.sleep(.5)
   else:raise RuntimeError('worker stop unconfirmed; recovery retained')
   need(worker['State'].get('Status')=='exited' and worker['State'].get('ExitCode')==0,'worker cleanup was not graceful')
  else:need(worker['State'].get('Status')=='created' or worker['State'].get('Status')=='exited' and worker['State'].get('ExitCode')==0,'retained worker cleanup is unknown')
  save('recovering-gateway');gateway,worker=current()
  if not gateway['State'].get('Running'):api['docker']('start',gateway['Id'],timeout=30)
  pg.verify_started_composition(probe_api,ticket['to']['image'],config,started,approval(ticket),gateway_only=True)
  save('starting-worker');api['docker']('start',worker['Id'],timeout=30)
 else:
  verify_target(ticket,gateway,worker)
  # A live retained pair must still show current progress, not an old health bit.
  started-=90000
 save('verifying-composition');pg.verify_started_composition(probe_api,ticket['to']['image'],config,started,approval(ticket))
 record,ticket,active,gateway,worker,committed,gated=recovery_facts(config,api,entry,expected_release)
 if 'companyAccountCustody' in ticket and (gated or not committed):
  module=load(Path(__file__).with_name('postgres-department-release.py'),'custody_recovery_acceptance')
  module.custody_accept(entry,ticket,record,path,gateway,worker)
  gateway,worker=current();require_custody_receipt(ticket,record,gateway,worker)
 save('publishing')
 if not committed and 'companyNativeOwnershipDigest' in ticket:
  common,_=pg.configuration(config,ticket['materialsDirectory'])
  require_native_ownership_receipt(pg,probe_api,ticket,record,gateway,worker,common)
 if not committed:publish(entry,ticket,record,gateway,worker,active)
 else:
  network_snapshot(ticket,entry,gateway,worker)
  control=entry.entry_state()
  if control.get('phase')=='drained':
   entry.prepare_active_network();entry.entry_state('activate',control['epoch'],'candidate')
  entry.restore_active();record['phase']='committed';entry.save_json(path/'release.json',record)
 if gated:gate_remove(entry,record['gate'])
 retire_custody_auth(entry,ticket,record)
 cleanup=finish_retired_cleanup(config,api,entry,record,path);save('complete')
 return {'release':expected_release,'state':'active','recovered':True,'sameDatabase':True,'cleanup':cleanup}

def retained_command(argv):
 import argparse,sys
 parser=argparse.ArgumentParser(description='Harbor 同库保留版本管理；不恢复数据库快照')
 parser.add_argument('action',choices=['retained-status','restore-retained','recovery-status','recover-candidate']);parser.add_argument('--expected-release');parser.add_argument('--restart-candidate',action='store_true');args=parser.parse_args(argv)
 need(not args.restart_candidate or args.action=='recover-candidate','restart only belongs to candidate recovery')
 need(os.geteuid()==0,'retained service command requires root')
 wrapper=load(Path(HOST_FILES[0]),'retained_restore_wrapper');config=private_json(Path(wrapper.CONFIG));entry=load(ENTRY,'retained_restore_entry')
 # Match the normal wrapper lock order. deploy() takes the controller lock once.
 with open('/run/harbor-gateway-deploy.lock','a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
  if args.action in ['recovery-status','recover-candidate']:
   helper=wrapper.storage_operation_helper(config)
   if helper:
    host=helper.Host()
    with helper.locks(host,lock.fileno()):
     host.reload_locked_state()
     if host.j.get('plannedOperation'):need(host.j['plannedOperation'].get('targetTicketDigest')==digest(private_json(TICKET)),'recovery supervisor ticket changed')
   with controller_lock(entry):
    if args.action=='recovery-status':
     r,t,a,g,w,committed,gated=recovery_facts(config,vars(wrapper),entry,args.expected_release)
     result={'release':t['deploymentId'],'phase':r['phase'],'committed':committed,'gated':gated,'gateway':g['State'].get('Health',{}).get('Status','unknown'),'worker':w['State'].get('Health',{}).get('Status','unknown')}
    else:result=recover_candidate(config,vars(wrapper),entry,args.expected_release,restart=args.restart_candidate)
   if args.action=='recover-candidate':
    helper=wrapper.storage_operation_helper(config)
    if helper:
     host=helper.Host()
     with helper.locks(host,lock.fileno()):
      host.reload_locked_state()
      if host.j.get('plannedOperation'):
       need(host.j['plannedOperation'].get('targetTicketDigest')==digest(private_json(TICKET)),'recovery supervisor ticket changed');host.reconcile_planned_operation(True);result['hostOperation']='reconciled'
      else:result['hostOperation']='unchanged'
      result['supervisorMode']=host.j.get('runtimeControl',{}).get('mode','running')
  elif args.action=='retained-status':
   with controller_lock(entry):
    ledger=entry.private_json(RELEASES/'retired-services.json') if (RELEASES/'retired-services.json').exists() else {'pairs':[]}
    result={'sameDatabase':True,'databaseBackup':False,'pairs':[{'release':pair['release'],'members':len(pair['members'])} for pair in ledger['pairs']]}
  else:
   need(args.expected_release is not None,'expected retained release required')
   with controller_lock(entry):
    ticket=retained_restore_ticket(config,vars(wrapper),entry,args.expected_release);verify_installed_tools(ticket)
    # Fresh ordinary preflight revalidates schema/extensions/recording and both
    # directions before admission is held; the old proof is never reused.
    entry.save_json(TICKET,ticket)
   result=wrapper.storage_deployment(config,ticket['to']['image'],None,'deploy-entry-postgres',lock.fileno())
  print(json.dumps(result,sort_keys=True))

if __name__=='__main__':
 import sys
 retained_command(sys.argv[1:])
