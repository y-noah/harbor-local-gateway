import copy,importlib.util,json,os,stat,tempfile,unittest,subprocess
from contextlib import nullcontext,contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock,patch,MagicMock
ROOT=Path(__file__).parents[1]
def module(name,path):
 spec=importlib.util.spec_from_file_location(name,ROOT/path);value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
upgrade=module('upgrade','ci/postgres-upgrade-deploy.py')
wrapper=module('upgrade_wrapper','ci/deploy-wrapper.py')
pg=module('upgrade_pg','ci/postgres-deploy.py')
controller=module('upgrade_controller','ci/gateway-entry-controller.py')
IMAGE='registry.test/harbor/harbor-local-gateway:'+40*'a'
OLD='registry.test/harbor/harbor-local-gateway:'+40*'b'
NAME='harbor-local-gateway'
MATERIALS='/opt/product-development/harbor-local-gateway/local-assurance/00000000-0000-0000-0000-000000000001'
CONFIG={'image_prefix':IMAGE.rsplit(':',1)[0],'port':8092,'storage_engine':'postgres','local_assurance_release':True,'entry_installed_release':True,'postgres_network':'owned-pg-net','device_tls_port':8093}
def active():
 return {'version':1,'image':OLD,'approval':{'contract':'harbor-local-assurance-deploy-v1','deploymentId':'00000000-0000-0000-0000-000000000001','receiptDigest':'e'*64,'configDigest':'sha256:'+'b'*64,'manifestDigest':'sha256:'+'f'*64,'revision':'b'*40,'sourceFence':{'scope':'docker-systemd'}},'candidate':{'containerId':'a'*64,'imageId':'sha256:'+'b'*64,'address':'192.0.2.2','port':8092},'mounts':[{'source':MATERIALS+'/pg-data','destination':'/app/data','readWrite':True},{'source':MATERIALS+'/runtime','destination':'/app/runtime','readWrite':True}],'configDigest':'2'*64,'storageMarkerPath':MATERIALS+'/postgres-storage.json','storageMarkerDigest':upgrade.digest({'contract':'postgres-conversation-v2','database_digest':'3'*64}),'networkSnapshot':{}}
def ticket():
 a=active();return {'version':1,'contract':upgrade.CONTRACT,'approved':True,'deploymentId':'00000000-0000-0000-0000-000000000002','hostToolsRevision':'9'*40,'to':{'image':IMAGE,'revision':'a'*40,'manifestDigest':'sha256:'+'c'*64,'configDigest':'sha256:'+'a'*64},'from':{'image':OLD,'imageId':'sha256:'+'b'*64,'containerId':'a'*64,'workerId':'b'*64,'activeIdentityDigest':upgrade.digest(upgrade.active_identity(a))},'materialsDirectory':MATERIALS,'database':{'name':'harbor_owned','oid':'123','cluster':'123456'},'databaseDigest':'3'*64,'schemaDigest':'4'*64,'deviceCaDigest':'5'*64,'storageMarkerDigest':a['storageMarkerDigest'],'network':{'name':'owned-pg-net','id':'6'*64,'bridge':'br-owned','bridgeIfindex':123,'bridgeMac':'02:00:00:00:00:01','infrastructureContainerIds':['1'*64]}}
def target(t,role='gateway'):
 authorization=upgrade.approval(t)
 return {'Id':('c' if role=='gateway' else 'd')*64,'Image':t['to']['configDigest'],'Config':{'Image':IMAGE,'Cmd':['node','/app/postgres-'+role+'.mjs'],'Labels':{'com.aistrong.project':NAME,'com.harbor.activation-deployment-id':t['deploymentId'],'com.harbor.activation-receipt':authorization['receiptDigest']}},'State':{'Running':True,'Health':{'Status':'healthy'}},'Mounts':[{'Source':MATERIALS+'/pg-data','Destination':'/app/data','RW':True},{'Source':MATERIALS+'/runtime','Destination':'/app/runtime','RW':True}],'NetworkSettings':{'Networks':{'owned-pg-net':{'NetworkID':'6'*64,'IPAddress':'192.0.2.3'}}}}

class RuntimeUpgradeTests(unittest.TestCase):
 def test_invalid_root_preflight_budget_rejects_before_source_or_entry_operations(self):
  for value in [None,True,False,29,301,30.0,'300',{},[]]:
   entry=Mock()
   with self.subTest(value=value),patch.object(upgrade,'load',return_value=pg),self.assertRaises(ValueError):upgrade.run_upgrade(IMAGE,{**CONFIG,'postgres_preflight_timeout_seconds':value},{},ticket(),entry)
   entry.active_record.assert_not_called();entry.entry_state.assert_not_called()
 def test_both_maintenance_transports_receive_validated_preflight_context(self):
  with tempfile.TemporaryDirectory() as directory:
   t=ticket();old=active();entry=Mock();entry.active_record.return_value=(old,{},Mock());entry.STATE=Path(directory)/'state.json';entry.entry_state.return_value={'slot':'candidate','phase':'active'};entry.private_json.side_effect=lambda path: {'phase':'activated','candidate':old['candidate'],'activeRuntimeConfig':{'bridge':{'address':'192.0.2.1'}}} if path==entry.STATE else old
   proof={'database_digest':t['databaseDigest'],'schema_digest':t['schemaDigest'],'device_ca_digest':t['deviceCaDigest'],'usage_rollup_cascade_contract':'v1','department_isolation_contract':upgrade.DEPARTMENT_CONTRACT,'department_isolation_installed':False}
   composition=Mock();composition.preflight_timeout_seconds.side_effect=pg.preflight_timeout_seconds;composition.configuration.return_value=([],{});composition.image_proof.return_value=proof
   composition.ShutdownUnconfirmed=pg.ShutdownUnconfirmed;composition.SourcePreflightRejected=pg.SourcePreflightRejected
   cascade=SimpleNamespace(UsageCascadeRelease=Mock(return_value=object()));department=SimpleNamespace(DepartmentRelease=Mock(side_effect=RuntimeError('stop_before_drain')))
   def load(path,name):
    if Path(path).name=='postgres-usage-cascade.py':return cascade
    if Path(path).name=='postgres-department-release.py':return department
    return composition
   api={'NAME':NAME,'STACK':'original_global_stack','inspect_container':Mock(),'inspect_image':Mock(),'postgres_preflight_timeout_seconds':999}
   with patch.object(upgrade,'RELEASES',Path(directory)/'releases'),patch.object(upgrade,'load',side_effect=load),patch.object(upgrade,'verify_source'),patch.object(upgrade,'check_storage'),patch.object(upgrade,'consumption_upgrade_guard'),patch.object(upgrade,'department_upgrade_guard',return_value=[proof,proof]),patch.object(upgrade,'qualify_backup',return_value=None),patch.object(upgrade,'verify_installed_tools'),patch.object(upgrade,'network_snapshot'),self.assertRaisesRegex(RuntimeError,'stop_before_drain'):
    upgrade.run_upgrade(IMAGE,{**CONFIG,'postgres_preflight_timeout_seconds':180},api,t,entry)
   context=cascade.UsageCascadeRelease.call_args.kwargs['api'];self.assertIs(context,department.DepartmentRelease.call_args.kwargs['api']);self.assertIsNot(context,api)
   self.assertEqual(context['postgres_preflight_timeout_seconds'],180);self.assertEqual(context['STACK'],t['materialsDirectory']);self.assertEqual(api['postgres_preflight_timeout_seconds'],999)
   self.assertIs(context['inspect_container'],api['inspect_container']);self.assertNotIn('maintenance_container_inspection',api)
   with patch.object(upgrade.time,'monotonic',return_value=100):context['maintenance_container_inspection']('owned-maintenance')
   composition.container_inspection.assert_called_once_with(context,'owned-maintenance',[],retry_deadline=280)
   self.assertFalse(any(call.args and call.args[0] in ['hold','drain'] for call in entry.entry_state.call_args_list));composition.deploy.assert_not_called()
 def test_source_preflight_failure_happens_before_entry_hold_or_composition(self):
  t=ticket();entry=Mock();entry.active_record.return_value=(active(),{},Mock());composition=Mock();composition.preflight_timeout_seconds.side_effect=pg.preflight_timeout_seconds;composition.configuration.return_value=([],{});composition.image_proof.return_value={'database_digest':t['databaseDigest'],'schema_digest':t['schemaDigest'],'device_ca_digest':t['deviceCaDigest'],'consumption_policy_contract':'v1'};composition.prepare_source_image_preflights.side_effect=pg.ShutdownUnconfirmed('source proof failed')
  with patch.object(upgrade,'load',return_value=composition),patch.object(upgrade,'verify_source'),patch.object(upgrade,'check_storage'),self.assertRaises(pg.ShutdownUnconfirmed):upgrade.run_upgrade(IMAGE,CONFIG,{'NAME':NAME,'inspect_container':Mock(),'inspect_image':Mock()},t,entry)
  entry.entry_state.assert_not_called();composition.deploy.assert_not_called()
 def test_host_guard_failure_precedes_image_probe_and_release_or_entry_changes(self):
  with tempfile.TemporaryDirectory() as directory:
   t=ticket();entry=Mock();entry.active_record.return_value=(active(),{},Mock());composition=Mock();composition.preflight_timeout_seconds.side_effect=pg.preflight_timeout_seconds;composition.storage_restart_policy.side_effect=RuntimeError('host_approved_tools_refresh_required')
   with patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'load',return_value=composition),patch.object(upgrade,'verify_source'),patch.object(upgrade,'check_storage'),self.assertRaisesRegex(RuntimeError,'refresh_required'):
    upgrade.run_upgrade(IMAGE,{**CONFIG,'postgres_storage_startup_guard':True},{'NAME':NAME,'inspect_container':Mock()},t,entry)
   composition.image_proof.assert_not_called();composition.deploy.assert_not_called();entry.entry_state.assert_not_called();entry.EntryDeployment.enter_probe_worker.assert_not_called();entry.save_json.assert_not_called();self.assertEqual(list(Path(directory).iterdir()),[])
 def test_upgrade_runner_retains_private_success_and_failure_evidence(self):
  for fail in [False,True]:
   with self.subTest(fail=fail),tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
    def save(path,value):path.write_text(json.dumps(value));path.chmod(0o600)
    entry=SimpleNamespace(save_json=save,private_json=lambda p:json.loads(p.read_text()),process_ticks=lambda pid:'synthetic')
    def operation():
     if fail:raise RuntimeError('synthetic failure')
     return {'completed':True,'sessionLeader':os.getsid(0)==os.getpid()}
    if fail:
     with self.assertRaisesRegex(RuntimeError,'inspect private runner log'):upgrade.supervised_upgrade(entry,ticket(),operation)
    else:self.assertEqual(upgrade.supervised_upgrade(entry,ticket(),operation),{'completed':True,'sessionLeader':True})
    run=Path(directory)/'runners'/ticket()['deploymentId'];self.assertEqual(stat.S_IMODE((run/'runner.log').stat().st_mode),0o600)
    self.assertEqual(json.loads((run/'result.json').read_text())['ok'],not fail)
    if fail:self.assertIn('synthetic failure',(run/'runner.log').read_text())
    with self.assertRaises(FileExistsError):upgrade.supervised_upgrade(entry,ticket(),operation)

 def test_observer_death_does_not_release_lock_or_kill_upgrade_child(self):
  import subprocess,time,fcntl,signal
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory)
   script="""import os,json,time,fcntl,importlib.util
from pathlib import Path
from types import SimpleNamespace
root=Path(ROOT_VALUE)
spec=importlib.util.spec_from_file_location('u',MODULE_VALUE);u=importlib.util.module_from_spec(spec);spec.loader.exec_module(u);u.RELEASES=root
lock=os.open(root/'deploy.lock',os.O_CREAT|os.O_RDWR,0o600);fcntl.flock(lock,fcntl.LOCK_EX)
def save(path,value):path.write_text(json.dumps(value));path.chmod(0o600)
e=SimpleNamespace(save_json=save,private_json=lambda p:json.loads(p.read_text()),process_ticks=lambda pid:'synthetic')
def operation():
 (root/'started').write_text(str(os.getpid()))
 end=time.monotonic()+5
 while not (root/'release').exists() and time.monotonic()<end:time.sleep(.01)
 return {'complete':True}
u.supervised_upgrade(e,{'deploymentId':'owned-test'},operation)
""".replace('ROOT_VALUE',repr(directory)).replace('MODULE_VALUE',repr(str(ROOT/'ci/postgres-upgrade-deploy.py')))
   observer=subprocess.Popen(['python3','-c',script],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
   def wait_for(path):
    deadline=time.monotonic()+5
    while not path.exists() and time.monotonic()<deadline:time.sleep(.01)
    self.assertTrue(path.exists())
   try:
    wait_for(root/'started');observer.terminate();observer.wait(timeout=3)
    fd=os.open(root/'deploy.lock',os.O_RDWR)
    try:
     with self.assertRaises(BlockingIOError):fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
     (root/'release').touch();result=root/'runners'/'owned-test'/'result.json';wait_for(result)
     self.assertTrue(json.loads(result.read_text())['ok'])
     deadline=time.monotonic()+3
     while True:
      try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB);break
      except BlockingIOError:
       if time.monotonic()>deadline:raise
       time.sleep(.01)
    finally:os.close(fd)
   finally:
    (root/'release').touch()
    if observer.poll() is None:observer.terminate();observer.wait(timeout=3)

 def test_ticket_binds_same_database_materials_network_source_and_ci_target(self):
  t=ticket();self.assertIs(upgrade.validate_ticket(t,IMAGE,CONFIG),t)
  mutations=[lambda x:x.update(approved=False),lambda x:x['to'].update(image=OLD),lambda x:x['to'].update(configDigest='latest'),lambda x:x.update(materialsDirectory='/tmp/untrusted'),lambda x:x['database'].update(oid='unknown'),lambda x:x['network'].update(name='bridge'),lambda x:x['from'].update(containerId='unknown'),lambda x:x.update(hostToolsRevision='main')]
  for mutation in mutations:
   bad=copy.deepcopy(t);mutation(bad)
   with self.subTest(ticket=bad),self.assertRaises(RuntimeError):upgrade.validate_ticket(bad,IMAGE,CONFIG)
  with self.assertRaises(RuntimeError):upgrade.validate_ticket(t,IMAGE,{**CONFIG,'entry_installed_release':False})
 def test_host_tools_admission_checks_revision_and_actual_bytes_independent_of_business_image(self):
  import hashlib
  t=ticket();content={path:('synthetic '+path).encode() for path in upgrade.HOST_FILES}
  manifest={'version':1,'contract':'harbor-postgres-runtime-tools-v1','revision':t['hostToolsRevision'],'files':{path:hashlib.sha256(raw).hexdigest() for path,raw in content.items()}}
  with patch.object(upgrade,'private_json',return_value=manifest),patch.object(upgrade,'trusted_code_bytes',side_effect=content.__getitem__):
   self.assertEqual(upgrade.verify_installed_tools(t),manifest)
   with self.assertRaisesRegex(RuntimeError,'revision differs'):upgrade.verify_installed_tools({**t,'hostToolsRevision':'8'*40})
   replaced=dict(content);replaced[upgrade.HOST_FILES[2]]=b'replaced controller'
   with patch.object(upgrade,'trusted_code_bytes',side_effect=replaced.__getitem__),self.assertRaisesRegex(RuntimeError,'bytes differ'):upgrade.verify_installed_tools(t)
   changed={**t,'hostToolsRevision':'7'*40};new_manifest={**manifest,'revision':'7'*40};new_content={**content,upgrade.HOST_FILES[-1]:b'root hotfix'};new_manifest['files']={path:hashlib.sha256(raw).hexdigest() for path,raw in new_content.items()}
   with patch.object(upgrade,'private_json',return_value=new_manifest),patch.object(upgrade,'trusted_code_bytes',side_effect=new_content.__getitem__):self.assertEqual(upgrade.verify_installed_tools(changed)['revision'],'7'*40)
   self.assertEqual(changed['to'],t['to'],'host update must not require rebuilding the frozen business image')

 def test_from_active_identity_excludes_only_runtime_ip_and_network_snapshot(self):
  first=active();second=copy.deepcopy(first);second['candidate']['address']='192.0.2.9';second['networkSnapshot']={'changedRuntime':True}
  self.assertEqual(upgrade.active_identity(first),upgrade.active_identity(second))
  second['candidate']['containerId']='f'*64;self.assertNotEqual(upgrade.active_identity(first),upgrade.active_identity(second))
 def test_storage_check_uses_identity_only_never_migration_or_revoke(self):
  t=ticket();marker={'contract':'postgres-conversation-v2','database_digest':t['databaseDigest']};legacy=Mock();legacy.helper.return_value={'identityAndDataVerified':True,'database':t['database'],'materialsDirectory':MATERIALS,'connectionEnvFile':MATERIALS+'/secrets/postgres.env'}
  with patch.object(upgrade,'load',return_value=legacy),patch.object(upgrade,'private_json',return_value=marker):upgrade.check_storage(t)
  legacy.helper.assert_called_once_with('check',180)
  legacy.helper.return_value['database']={**t['database'],'oid':'999'}
  with patch.object(upgrade,'load',return_value=legacy),patch.object(upgrade,'private_json',return_value=marker),self.assertRaises(RuntimeError):upgrade.check_storage(t)
 def test_new_composition_must_be_owned_same_materials_and_network(self):
  t=ticket();gateway,worker=target(t),target(t,'worker');upgrade.verify_target(t,gateway,worker)
  mutations=[lambda x:x.update(Id=t['from']['containerId']),lambda x:x['Config']['Labels'].update({'com.harbor.activation-receipt':'x'*64}),lambda x:x['Mounts'][0].update(Source='/other/pg-data'),lambda x:x['NetworkSettings']['Networks']['owned-pg-net'].update(NetworkID='9'*64),lambda x:x['Config'].update(Cmd=['node','/app/server.mjs'])]
  for mutation in mutations:
   bad=copy.deepcopy(gateway);mutation(bad)
   with self.assertRaises(RuntimeError):upgrade.verify_target(t,bad,worker)
 def test_previous_sqlite_is_only_renamed_when_exactly_stopped_and_approved(self):
  t=ticket();t['sqliteRetirement']={'containerId':'7'*64,'imageId':'sha256:'+'8'*64};old={'Id':'7'*64,'Image':'sha256:'+'8'*64,'Config':{'Cmd':['node','server.mjs'],'Labels':{'com.aistrong.project':NAME}},'State':{'Running':False,'Pid':0,'Status':'exited'},'HostConfig':{'RestartPolicy':{'Name':'no'}}};state={NAME+'-previous':old};calls=[]
  def docker(*args,**kwargs):
   if args[:2]==('container','inspect'):
    row=inspect(args[2]);return SimpleNamespace(returncode=0 if row else 1,stdout=json.dumps([row]) if row else '')
   if args[:2]==('container','ls'):return SimpleNamespace(returncode=0,stdout='')
   calls.append(args);self.assertEqual(args[0],'rename');row=state.pop(NAME+'-previous');state[args[2]]=row
  api={'NAME':NAME,'inspect_container':state.get,'docker':docker};name=upgrade.retire_sqlite(api,t);self.assertEqual(state[name]['Id'],old['Id']);self.assertEqual(len(calls),1)
  for field,value in [('Running',True),('Pid',123),('OOMKilled',True)]:
   bad=copy.deepcopy(old);bad['State'][field]=value
   with patch.dict(api,{'inspect_container':lambda _:bad,'docker':Mock()}),self.assertRaises(RuntimeError):upgrade.retire_sqlite(api,t)
  self.assertTrue(all(call[0] not in ['start','rm','stop'] for call in calls))
 def test_wrapper_existing_active_selects_upgrade_and_never_first_migration(self):
  helper=Mock();helper.deploy.return_value={'sameDatabase':True}
  with patch.object(wrapper.os.path,'lexists',return_value=True),patch.object(wrapper.Path,'lstat',return_value=Mock(st_uid=0,st_mode=stat.S_IFREG|0o600)),patch.object(wrapper.importlib.util,'spec_from_file_location',return_value=Mock(loader=Mock())) as spec,patch.object(wrapper.importlib.util,'module_from_spec',return_value=helper):
   self.assertEqual(wrapper.deploy_entry_postgres(IMAGE,CONFIG),{'sameDatabase':True});self.assertEqual(str(spec.call_args.args[1]),'/usr/local/lib/harbor/postgres-upgrade-deploy.py')
 def test_one_time_release_directory_prevents_second_dispatch_before_hold(self):
  t=ticket();entry=Mock();entry.active_record.return_value=(active(),{},Mock());proof={'database_digest':t['databaseDigest'],'schema_digest':t['schemaDigest'],'device_ca_digest':t['deviceCaDigest'],'consumption_policy_contract':'v1'};composition=Mock();composition.ShutdownUnconfirmed=pg.ShutdownUnconfirmed;composition.SourcePreflightRejected=pg.SourcePreflightRejected;composition.configuration.return_value=([],{});composition.image_proof.return_value=proof
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'private_json',return_value=t),patch.object(upgrade,'load',side_effect=[entry,composition]),patch.object(upgrade,'verify_source'),patch.object(upgrade,'check_storage'),patch.object(upgrade,'network_snapshot'),patch.object(upgrade,'controller_lock',return_value=nullcontext()),patch.object(upgrade,'supervised_upgrade',side_effect=lambda entry,ticket,operation,**kwargs:operation()),patch.object(upgrade,'verify_installed_tools'):
   (Path(directory)/t['deploymentId']).mkdir()
   with self.assertRaises(FileExistsError):upgrade.deploy(IMAGE,CONFIG,None,{'NAME':NAME,'ENTRY_HELPER':'fixed','inspect_container':Mock(),'inspect_image':Mock()})
   entry.entry_state.assert_not_called()
 def test_real_composition_code_retains_previous_until_commit_and_rolls_back_only_pg(self):
  boundary=module('existing_pg_boundary','tests/test_deploy_postgres.py')
  for fail in [False,True]:
   case=boundary.PostgreSQLDeploymentTests()
   try:
    with self.subTest(failure=fail),tempfile.TemporaryDirectory() as directory,patch.object(boundary.pg,'secure'):
     case.prepare(directory);api,calls,state=case.api(directory,fail=fail);original=api['activation']
     def activation(action,image):return {**original(action,image),'contract':upgrade.CONTRACT}
     api.update(runtime_upgrade=True,retain_previous=True,activation=activation)
     if fail:
      with self.assertRaises(boundary.subprocess.CalledProcessError):boundary.pg.deploy(boundary.IMAGE,boundary.CONFIG,None,api)
      for name in [NAME,NAME+'-worker']:
       self.assertTrue(state[name]['State']['Running']);self.assertEqual(state[name]['Config']['Image'],boundary.OLD);self.assertIn('postgres-',state[name]['Config']['Cmd'][-1])
     else:
      boundary.pg.deploy(boundary.IMAGE,boundary.CONFIG,None,api)
      for name in [NAME,NAME+'-worker']:
       self.assertIn(name+'-previous',state);self.assertFalse(state[name+'-previous']['State']['Running']);self.assertNotIn(('rm',name+'-previous'),calls)
     self.assertFalse(any('sqlite' in str(call) for call in calls))
   finally:case.doCleanups()

 def test_next_start_uses_current_upgrade_candidate_not_sqlite_or_original_image(self):
  t=ticket();authorization=upgrade.approval(t);a={**active(),'image':IMAGE,'approval':upgrade.approval_binding(authorization),'candidate':{'containerId':'c'*64}}
  record={'contract':upgrade.CONTRACT,'ticket':t,'ticketDigest':upgrade.digest(t),'phase':'committed','candidate':a['candidate']};entry=Mock();entry.private_json.return_value=a
  with patch.object(upgrade,'load',return_value=entry),patch.object(upgrade,'record_for',return_value=record),patch.object(upgrade,'check_storage') as check,patch.object(upgrade,'verify_installed_tools',side_effect=AssertionError('active startup must not re-apply deploy ticket tool version')):
   status=upgrade.active_authorization(IMAGE);self.assertEqual(status['state'],'active');check.assert_called_once_with(t)
   with self.assertRaises(RuntimeError):upgrade.active_authorization(OLD)
  with patch.object(controller,'ACTIVE',Mock(exists=lambda:True)),patch.object(controller,'private_json',return_value=a),patch.object(controller,'runtime_upgrade_module',return_value=Mock(active_authorization=lambda image:status)),patch.object(controller,'verify_source',side_effect=AssertionError('must not inspect SQLite')):
   self.assertEqual(controller.read_active_authorization(IMAGE),status)
 def test_upgrade_gate_only_blocks_new_connections_and_cleans_exact_snapshot(self):
  entry=Mock();entry.execute.return_value=json.dumps({'nftables':[]});snapshot={'owned':True}
  with patch.object(upgrade,'gate_snapshot',return_value=snapshot):
   self.assertEqual(upgrade.gate_install(entry,ticket(),CONFIG),snapshot);script=entry.execute.call_args.kwargs['body'];self.assertEqual(script.count('ct state new'),2);self.assertNotIn('systemctl',script);upgrade.gate_remove(entry,snapshot)
  with patch.object(upgrade,'gate_snapshot',return_value={'unknown':True}),self.assertRaises(RuntimeError):upgrade.gate_remove(entry,snapshot)
 def test_orchestration_success_pg_rollback_and_unknown_shutdown_keep_sqlite_untouched(self):
  for outcome in ['usage-plan-failed','department-plan-failed','usage-plan-unknown','department-plan-unknown','success','busy-source','busy-source-default','idle-timeout','hold-race','bad-inflight','bad-inflight-unhealthy','drain-nonzero','drain-timeout','drain-timeout-unhealthy','pg-rollback','preflight-rejected','preflight-rejected-stale-worker','preflight-rejected-core-unready','preflight-rejected-source-changed','preflight-rejected-source-stopped','preflight-rejected-network-changed','unknown-stop','unknown-stop-healthy','commit-unknown','host-guard-changed']:
   with self.subTest(outcome=outcome),tempfile.TemporaryDirectory() as directory:
    t=ticket();old=active();old_gateway=target(t);old_gateway.update(Id=t['from']['containerId'],Image=t['from']['imageId']);old_gateway['Config'].update(Image=OLD);old_worker=copy.deepcopy(old_gateway);old_worker['Id']=t['from']['workerId'];old_worker['Config']['Cmd']=['node','/app/postgres-worker.mjs'];rows={NAME:old_gateway,NAME+'-worker':old_worker};docker_calls=[]
    entry=Mock();entry.ACTIVE=Path(directory)/'active.json';entry.STATE=Path(directory)/'controller.json';entry.CANDIDATE_PROFILE=Path(directory)/'candidate.json';entry.ENTRY_CONFIG=Path(directory)/'entry.json';data={str(entry.ACTIVE):old,str(entry.STATE):{'phase':'activated','candidate':old['candidate'],'activeRuntimeConfig':{'bridge':{'address':'192.0.2.1'}}},str(entry.CANDIDATE_PROFILE):{'socketPath':'/run/harbor-entry/candidate.sock'},str(entry.ENTRY_CONFIG):{'drainTimeoutMs':500}};entry.active_record.return_value=(copy.deepcopy(old),{},old_gateway);entry.private_json.side_effect=lambda p:copy.deepcopy(data[str(p)]);entry.save_json.side_effect=lambda p,v:data.__setitem__(str(p),copy.deepcopy(v));entry.fingerprint=upgrade.digest
    control={'slot':'candidate','phase':'active','inflight':9 if outcome in ['busy-source','busy-source-default','idle-timeout'] else -1 if outcome.startswith('bad-inflight') else 0,'epoch':0}
    if outcome in ('busy-source','idle-timeout','hold-race','bad-inflight','bad-inflight-unhealthy'):
     t['waitForEntryIdle']=True
    hold_attempts=0
    active_observations=0
    def entry_state(command=None,epoch=None,slot=None,**kwargs):
     nonlocal hold_attempts,active_observations
     if command:
      self.assertEqual(epoch,control['epoch']);control['epoch']+=1
      if command=='hold':
       self.assertEqual(control['phase'],'active');control['phase']='holding'
       hold_attempts+=1
       if outcome=='hold-race' and hold_attempts==1:control['inflight']=1
      elif command=='drain':
       self.assertEqual(control['phase'],'holding')
       if outcome.startswith('drain-timeout'):raise RuntimeError('entry drain timeout')
       control['phase']='drained';control['inflight']=1 if outcome=='drain-nonzero' else 0
      elif command=='resume':
       self.assertIn(control['phase'],['holding','drained'])
       if outcome.startswith('preflight-rejected'):remove_gate.assert_called_once()
       control['phase']='active'
       if outcome=='hold-race':control['inflight']=0
      elif command=='activate':self.assertEqual(control['phase'],'drained');control['phase']='active';self.assertEqual(slot,'candidate')
     elif control['phase']=='active' and outcome=='busy-source':
      active_observations+=1
      if active_observations>=2:control['inflight']=0
     elif control['phase']=='holding' and control['inflight']>0:control['inflight']=0
     return dict(control)
    entry.entry_state.side_effect=entry_state
    def wait_idle():
     self.assertEqual(control['phase'],'active')
     self.assertFalse(any(c.args and c.args[0] in ['hold','drain'] for c in entry.entry_state.call_args_list))
     if outcome=='idle-timeout':raise RuntimeError('entry_idle_timeout')
     if outcome.startswith('bad-inflight'):raise RuntimeError('entry_idle_count')
     control['inflight']=0
     return dict(control)
    entry.wait_entry_idle.side_effect=wait_idle
    entry.candidate_slot_ready.return_value=not outcome.endswith('unhealthy')
    if outcome=='commit-unknown':entry.restore_active.side_effect=RuntimeError('publication outcome unknown')
    composition=Mock();composition.preflight_timeout_seconds.side_effect=pg.preflight_timeout_seconds;composition.ShutdownUnconfirmed=pg.ShutdownUnconfirmed;composition.SourcePreflightRejected=pg.SourcePreflightRejected;composition.configuration.return_value=([],{});composition.image_proof.return_value={'database_digest':t['databaseDigest'],'schema_digest':t['schemaDigest'],'device_ca_digest':t['deviceCaDigest'],'consumption_policy_contract':'v1'}
    if outcome.startswith('usage-plan-'):composition.image_proof.return_value['usage_rollup_cascade_contract']='v1'
    if outcome.startswith('department-plan-'):composition.image_proof.return_value.update(department_isolation_contract=upgrade.DEPARTMENT_CONTRACT,department_isolation_installed=False)
    def load(path,label):
     if Path(path).name=='postgres-usage-cascade.py':return SimpleNamespace(UsageCascadeRelease=Mock(side_effect=(pg.ShutdownUnconfirmed if outcome.endswith('unknown') else RuntimeError)('synthetic usage plan failed')))
     if Path(path).name=='postgres-department-release.py':return SimpleNamespace(DepartmentRelease=Mock(side_effect=(pg.ShutdownUnconfirmed if outcome.endswith('unknown') else RuntimeError)('synthetic department plan failed')))
     return composition
    if outcome=='host-guard-changed':composition.storage_restart_policy.side_effect=['no',RuntimeError('host supervisor changed during probes')]
    def deploy(*args):
     self.assertEqual(control['phase'],'drained');self.assertEqual(control['inflight'],0)
     self.assertEqual(args[-1]['postgres_preflight_timeout_seconds'],300)
     if outcome.startswith('preflight-rejected'):
      if outcome=='preflight-rejected-stale-worker':old_worker['State']['Health']['Status']='unhealthy'
      if outcome=='preflight-rejected-source-changed':old_gateway['Id']='9'*64
      if outcome=='preflight-rejected-source-stopped':old_worker['State']['Running']=False
      raise pg.SourcePreflightRejected('source report expired before stop')
     if outcome=='pg-rollback':raise RuntimeError('candidate failed and old PG pair restored')
     if outcome=='unknown-stop':old_gateway['State']['Running']=False;raise pg.ShutdownUnconfirmed('unknown shutdown')
     if outcome=='unknown-stop-healthy':raise pg.ShutdownUnconfirmed('stop timed out but daemon may stop late')
     old_gateway['State']['Running']=False;old_worker['State']['Running']=False
     rows[NAME+'-previous']=rows.pop(NAME);rows[NAME+'-worker-previous']=rows.pop(NAME+'-worker');rows[NAME]=target(t);rows[NAME+'-worker']=target(t,'worker');return {'activation':{'state':'active'}}
    if outcome=='preflight-rejected-network-changed':entry.verify_resources.side_effect=RuntimeError('approved network changed')
    composition.deploy.side_effect=deploy
    if outcome.startswith('preflight-rejected'):composition.verify_started_composition.side_effect=RuntimeError('the same expired report cannot satisfy fresh Worker proof')
    def docker(*args,**kwargs):
     if args[:2]==('container','inspect'):
      row=next((row for row in rows.values() if row['Id']==args[2]),None);return SimpleNamespace(returncode=0 if row else 1,stdout=json.dumps([row]) if row else '')
     if args[:2]==('container','ls'):return SimpleNamespace(returncode=0,stdout='')
     docker_calls.append(args);self.assertEqual(args[0],'rm');key=next(k for k,v in rows.items() if v['Id']==args[1]);rows.pop(key)
    api={'NAME':NAME,'inspect_container':lambda name:rows.get(name) or next((row for row in rows.values() if row['Id']==name),None),'inspect_image':Mock(),'docker':docker,'postgres_preflight_timeout_seconds':999};config={**CONFIG,'postgres_preflight_timeout_seconds':300}
    with patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'load',side_effect=load),patch.object(upgrade,'department_upgrade_guard',return_value=[]),patch.object(upgrade,'check_storage'),patch.object(upgrade,'network_snapshot',return_value={'candidateNetworkIdentity':{'id':'6'*64}}),patch.object(upgrade,'gate_install',return_value={'owned':True}) as install_gate,patch.object(upgrade,'gate_remove') as remove_gate,patch.object(upgrade,'probe',return_value=503 if outcome=='preflight-rejected-core-unready' else 200) as core_probe,patch.object(upgrade,'verify_installed_tools'):
     if outcome in ['success','busy-source','busy-source-default','hold-race']:
      result=upgrade.run_upgrade(IMAGE,config,api,t,entry);self.assertEqual(result['contract'],upgrade.CONTRACT);self.assertEqual(data[str(entry.ACTIVE)]['candidate']['containerId'],'c'*64);self.assertEqual(control['phase'],'active');self.assertEqual(len(docker_calls),2);self.assertEqual(result['cleanup']['state'],'complete');remove_gate.assert_called_once()
     else:
      with self.assertRaisesRegex(RuntimeError,'entry drain failed' if outcome=='drain-nonzero' else ''):upgrade.run_upgrade(IMAGE,config,api,t,entry)
      if outcome=='pg-rollback':entry.refresh_active.assert_called_once();remove_gate.assert_called_once();self.assertEqual(data[str(entry.ACTIVE)]['candidate']['containerId'],t['from']['containerId'])
      elif outcome in ['preflight-rejected','preflight-rejected-stale-worker']:
       entry.refresh_active.assert_not_called();remove_gate.assert_called_once();self.assertEqual(control['phase'],'active');self.assertEqual(data[str(upgrade.release_path(t['deploymentId'])/'release.json')]['errorCategory'],'source_preflight_rejected')
      else:entry.refresh_active.assert_not_called();remove_gate.assert_not_called()
      if outcome in ['usage-plan-failed','department-plan-failed','usage-plan-unknown','department-plan-unknown']:
       self.assertEqual(control['phase'],'active');composition.deploy.assert_not_called();install_gate.assert_not_called();self.assertEqual(docker_calls,[])
       self.assertFalse(any(c.args and c.args[0] in ['hold','drain'] for c in entry.entry_state.call_args_list))
       release=data[str(upgrade.release_path(t['deploymentId'])/'release.json')];self.assertEqual(release['phase'],'rolled-back-pg');self.assertEqual(release['errorCategory'],'before_composition')
       self.assertEqual(rows[NAME]['Id'],t['from']['containerId']);self.assertEqual(rows[NAME+'-worker']['Id'],t['from']['workerId']);self.assertTrue(rows[NAME]['State']['Running']);self.assertTrue(rows[NAME+'-worker']['State']['Running'])
      if outcome=='host-guard-changed':
       self.assertEqual(composition.storage_restart_policy.call_count,2);install_gate.assert_not_called();composition.deploy.assert_not_called();self.assertEqual(control['phase'],'active');entry.EntryDeployment.enter_probe_worker.assert_not_called();self.assertNotIn(str(upgrade.release_path(t['deploymentId'])/'release.json'),data);self.assertFalse(any(c.args and c.args[0] in ['hold','drain'] for c in entry.entry_state.call_args_list))
      if outcome.startswith('preflight-rejected'):
       composition.verify_started_composition.assert_not_called()
       if outcome in ['preflight-rejected-core-unready','preflight-rejected-source-changed','preflight-rejected-source-stopped','preflight-rejected-network-changed']:self.assertEqual(control['phase'],'drained')
       else:core_probe.assert_called_once();self.assertEqual(rows[NAME]['Id'],t['from']['containerId']);self.assertTrue(rows[NAME]['State']['Running'])
      if outcome.startswith('drain-'):
       install_gate.assert_not_called();composition.deploy.assert_not_called();composition.verify_started_composition.assert_not_called();entry.refresh_active.assert_not_called();remove_gate.assert_not_called()
       self.assertEqual(control['phase'],'holding' if outcome.endswith('unhealthy') else 'active')
       self.assertEqual(data[str(entry.ACTIVE)]['candidate']['containerId'],t['from']['containerId'])
       entry.candidate_slot_ready.assert_called_once_with('192.0.2.1',8092)
      if outcome=='idle-timeout':
       install_gate.assert_not_called();composition.deploy.assert_not_called();composition.verify_started_composition.assert_not_called();entry.refresh_active.assert_not_called();remove_gate.assert_not_called()
       self.assertEqual(control['phase'],'active');self.assertFalse(any(c.args and c.args[0]=='drain' for c in entry.entry_state.call_args_list))
       self.assertFalse(any(c.args and c.args[0]=='hold' for c in entry.entry_state.call_args_list))
       self.assertEqual(rows[NAME]['Id'],t['from']['containerId']);self.assertTrue(rows[NAME]['State']['Running']);self.assertTrue(rows[NAME+'-worker']['State']['Running'])
      if outcome.startswith('bad-inflight'):
       install_gate.assert_not_called();composition.deploy.assert_not_called();composition.verify_started_composition.assert_not_called();entry.refresh_active.assert_not_called();remove_gate.assert_not_called()
       self.assertEqual(control['phase'],'active');self.assertFalse(any(call.args and call.args[0]=='hold' for call in entry.entry_state.call_args_list));self.assertFalse(any(call.args and call.args[0]=='drain' for call in entry.entry_state.call_args_list))
       self.assertEqual(data[str(entry.ACTIVE)]['candidate']['containerId'],t['from']['containerId'])
      if outcome=='unknown-stop-healthy':self.assertTrue(old_gateway['State']['Running']);self.assertTrue(old_worker['State']['Running']);composition.verify_started_composition.assert_not_called();self.assertEqual(data[str(upgrade.release_path(t['deploymentId'])/'release.json')]['phase'],'stop-unknown')
      if outcome=='commit-unknown':self.assertEqual(data[str(entry.ACTIVE)]['candidate']['containerId'],'c'*64)
     entry.wait_entry_idle.assert_not_called()
     self.assertEqual(composition.image_proof.call_args.args[0]['postgres_preflight_timeout_seconds'],300)
     self.assertTrue(all(call[0]=='rm' and len(call)==2 for call in docker_calls));self.assertFalse(any('sqlite' in str(call) for call in docker_calls))

 def test_publish_commits_real_candidate_then_rebuilds_current_network_and_activates(self):
  t=ticket();gateway,worker=target(t),target(t,'worker');record={'ticket':t};saved={};entry=Mock();entry.CANDIDATE_PROFILE=Path('/synthetic/profile');entry.ACTIVE=Path('/synthetic/active');entry.private_json.return_value={'socketPath':'/run/harbor-entry/candidate.sock'};entry.fingerprint=upgrade.digest;entry.save_json.side_effect=lambda p,v:saved.__setitem__(str(p),copy.deepcopy(v));entry.entry_state.side_effect=[{'slot':'candidate','phase':'drained','inflight':0,'epoch':10},{'slot':'candidate','phase':'active'}]
  with patch.object(upgrade,'network_snapshot',return_value={'candidateNetworkIdentity':{'id':'6'*64}}),patch.object(upgrade,'check_storage'):upgrade.publish(entry,t,record,gateway,worker,active())
  self.assertEqual(saved[str(entry.ACTIVE)]['candidate']['containerId'],gateway['Id']);self.assertEqual(saved[str(entry.ACTIVE)]['approval']['contract'],upgrade.CONTRACT);self.assertEqual(record['phase'],'committed');entry.entry_state.assert_any_call('activate',10,'candidate');entry.prepare_active_network.assert_called_once();entry.restore_active.assert_called_once()


class RetiredServiceCleanupTests(unittest.TestCase):
 def fixture(self,directory):
  t=ticket();rows={};calls=[]
  for index,(name,field,role) in enumerate([(NAME,'containerId','gateway'),(NAME+'-worker','workerId','worker')]):
   row=target(t,role);row.update(Id=t['from'][field],Image=t['from']['imageId']);row['State']['Running']=False;rows[name+'-previous']=row
  entry=Mock();entry.save_json.side_effect=lambda path,value:Path(path).write_text(json.dumps(value));entry.private_json.side_effect=lambda path:json.loads(Path(path).read_text())
  def inspect(name):return rows.get(name) or next((row for row in rows.values() if row['Id']==name),None)
  def docker(*args,**kwargs):
   if args[:2]==('container','inspect'):
    row=inspect(args[2]);return SimpleNamespace(returncode=0 if row else 1,stdout=json.dumps([row]) if row else '')
   if args[:2]==('container','ls'):return SimpleNamespace(returncode=0,stdout='')
   calls.append(args);key=next(name for name,row in rows.items() if row['Id']==args[1])
   if args[0]=='rename':rows[args[2]]=rows.pop(key)
   else:self.assertEqual(args[0],'rm');self.assertEqual(len(args),2);rows.pop(key)
  api={'NAME':NAME,'inspect_container':inspect,'docker':docker};record={'contract':upgrade.CONTRACT,'ticket':t,'ticketDigest':upgrade.digest(t),'phase':'committed'};entry.ACTIVE=Path(directory)/'active.json';entry.save_json(entry.ACTIVE,{'candidate':{'containerId':'c'*64},'networkSnapshot':{'candidateNetworkContainerIds':['c'*64,'d'*64]}});(Path(directory)/t['deploymentId']).mkdir(exist_ok=True)
  return rows,calls,entry,api,record
 def test_default_removes_exact_stopped_pair_without_volumes_or_images(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);rows['unrelated']=target(ticket());rows['unrelated']['Id']='f'*64
   value=upgrade.finish_retired_cleanup({},api,entry,record,Path(directory)/record['ticket']['deploymentId']);self.assertEqual(value['state'],'complete');self.assertEqual(set(rows),{'unrelated'});self.assertEqual(calls,[('rm','a'*64),('rm','b'*64)]);self.assertEqual(entry.private_json(Path(directory)/'retired-services.json')['pairs'],[])
 def test_partial_deletion_failure_is_pending_and_retry_only_removes_remaining_member(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);original=api['docker']
   def fail(*args,**kwargs):
    if args[0]=='rm' and args[1]=='b'*64:raise RuntimeError('synthetic unavailable')
    return original(*args,**kwargs)
   api['docker']=fail;result=upgrade.finish_retired_cleanup({},api,entry,record,Path(directory)/record['ticket']['deploymentId']);self.assertEqual(result['state'],'pending');self.assertEqual(record['phase'],'complete');self.assertEqual(set(rows),{NAME+'-worker-previous'});self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),1)
   api['docker']=original;self.assertEqual(upgrade.retired_cleanup({},api,entry)['state'],'complete');self.assertEqual(calls,[('rm','a'*64),('rm','b'*64)]);self.assertFalse(rows)
 def test_cleanup_timeout_retains_intent_without_blocking_published_release(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);original=api['docker']
   def timeout(*args,**kwargs):
    if args[0]=='rm':
     self.assertEqual(kwargs.get('timeout'),30);raise subprocess.TimeoutExpired('docker rm',30)
    return original(*args,**kwargs)
   api['docker']=timeout;result=upgrade.finish_retired_cleanup({},api,entry,record,Path(directory)/record['ticket']['deploymentId'])
   self.assertEqual(result['state'],'pending');self.assertEqual(record['phase'],'complete');self.assertEqual(len(rows),2)
   self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),1)
 def test_foreign_running_active_and_changed_identity_refuse_entire_pair(self):
  mutations=[lambda rows:rows[NAME+'-previous']['State'].update(Running=True),lambda rows:rows[NAME+'-previous']['Config']['Labels'].update({'com.aistrong.project':'other'}),lambda rows:rows[NAME+'-previous'].update(Image='sha256:'+'9'*64),lambda rows:rows.update({NAME:rows[NAME+'-previous']}),lambda rows:rows[NAME+'-worker-previous']['Config'].update(Cmd=['other'])]
  for mutation in mutations:
   with self.subTest(mutation=mutation),tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
    rows,calls,entry,api,record=self.fixture(directory);mutation(rows);result=upgrade.finish_retired_cleanup({},api,entry,record,Path(directory)/record['ticket']['deploymentId']);self.assertEqual(result['state'],'pending');self.assertEqual(calls,[])
 def test_intent_write_failure_never_deletes_and_reports_pending(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);entry.save_json.side_effect=OSError('synthetic disk full');result=upgrade.finish_retired_cleanup({},api,entry,record,Path(directory)/record['ticket']['deploymentId']);self.assertEqual(result['state'],'pending');self.assertEqual(result['errorCategory'],'retired_service_cleanup_record_failed');self.assertEqual(calls,[])
 def test_unqualified_backup_and_bad_policy_reject_before_any_deployment_effect(self):
  for value in [1,True,False,None,-1,2,'0',0.0]:
   with self.subTest(value=value),patch.object(upgrade,'load') as loader,self.assertRaises(RuntimeError):upgrade.run_upgrade(IMAGE,{**CONFIG,'postgres_retained_service_pairs':value},{},ticket(),Mock())
   loader.assert_not_called()

 def test_process_interruption_keeps_intent_and_retry_updates_original_release(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);path=Path(directory)/record['ticket']['deploymentId'];path.mkdir(exist_ok=True);original=api['docker']
   def interrupt(*args,**kwargs):
    value=original(*args,**kwargs)
    if args[0]=='rm':raise KeyboardInterrupt()
    return value
   api['docker']=interrupt
   with self.assertRaises(KeyboardInterrupt):upgrade.finish_retired_cleanup({},api,entry,record,path)
   self.assertEqual(entry.private_json(path/'release.json')['cleanup']['state'],'pending');self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),1)
   api['docker']=original;self.assertEqual(upgrade.retired_cleanup({},api,entry)['state'],'complete');self.assertEqual(entry.private_json(path/'release.json')['cleanup']['state'],'complete');self.assertFalse(rows)

 def test_first_ledger_write_failure_recovers_from_committed_pending_release(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);save=entry.save_json.side_effect
   def fail(path,value):
    if Path(path).name=='retired-services.json':raise OSError('ledger unavailable')
    save(path,value)
   entry.save_json.side_effect=fail;path=Path(directory)/record['ticket']['deploymentId'];self.assertEqual(upgrade.finish_retired_cleanup({},api,entry,record,path)['state'],'pending');self.assertEqual(calls,[])
   entry.save_json.side_effect=save;self.assertEqual(upgrade.retired_cleanup({},api,entry)['state'],'complete');self.assertFalse(rows);self.assertEqual(entry.private_json(path/'release.json')['cleanup']['state'],'complete')
 def test_failed_inspect_with_matching_full_id_keeps_pending(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);original=api['docker'];queries=[]
   def fail(*args,**kwargs):
    if args[:2]==('container','inspect'):return SimpleNamespace(returncode=1,stdout='')
    if args[:2]==('container','ls'):queries.append(args);return SimpleNamespace(returncode=0,stdout='a'*64+'\n')
    return original(*args,**kwargs)
   api['docker']=fail;self.assertEqual(upgrade.finish_retired_cleanup({},api,entry,record,Path(directory)/record['ticket']['deploymentId'])['state'],'pending');self.assertEqual(calls,[]);self.assertTrue(all('--no-trunc' in args and 'id='+'a'*64 in args for args in queries));self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),1)
 def test_deploy_rejects_unqualified_policy_before_supervisor_or_ticket_access(self):
  for value in [None,True,2,'0']:
   with self.subTest(value=value),patch.object(upgrade,'private_json') as read,patch.object(upgrade,'supervised_upgrade') as supervise,patch.object(upgrade,'load') as loader,self.assertRaises(RuntimeError):upgrade.deploy(IMAGE,{**CONFIG,'postgres_retained_service_pairs':value},None,{})
   read.assert_not_called();supervise.assert_not_called();loader.assert_not_called()
 def test_rollback_record_and_active_reference_prevent_cleanup_before_rm(self):
  for reason in ['rollback','ticket','active_gateway','active_worker']:
   with self.subTest(reason=reason),tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
    rows,calls,entry,api,record=self.fixture(directory);path=Path(directory)/record['ticket']['deploymentId'];record['phase']='complete';record['cleanup']={'state':'pending'};pair=upgrade.retired_pair(record,api);entry.save_json(Path(directory)/'retired-services.json',{'version':1,'pairs':[pair]})
    if reason=='rollback':record['phase']='rolled-back-pg'
    if reason=='ticket':record['ticket']['from']['workerId']='f'*64
    if reason=='active_gateway':entry.save_json(entry.ACTIVE,{'candidate':{'containerId':'a'*64}})
    if reason=='active_worker':entry.save_json(entry.ACTIVE,{'candidate':{'containerId':'c'*64},'networkSnapshot':{'candidateNetworkContainerIds':['b'*64]}})
    entry.save_json(path/'release.json',record)
    if reason in ['rollback','ticket']:
     with self.assertRaises(RuntimeError):upgrade.retired_cleanup({},api,entry)
    else:self.assertEqual(upgrade.retired_cleanup({},api,entry)['state'],'pending')
    self.assertEqual(calls,[])

 def test_both_release_writes_failed_recovery_refuses_before_claiming_complete(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)):
   rows,calls,entry,api,record=self.fixture(directory);path=Path(directory)/record['ticket']['deploymentId'];save=entry.save_json.side_effect;save(path/'release.json',record)
   entry.save_json.side_effect=OSError('persistent disk failure');self.assertEqual(upgrade.finish_retired_cleanup({},api,entry,record,path)['errorCategory'],'retired_service_cleanup_record_failed');entry.save_json.side_effect=save
   with self.assertRaisesRegex(RuntimeError,'retired_cleanup_commit_confirmation_required'):upgrade.retired_cleanup({},api,entry)
   self.assertEqual(calls,[]);self.assertEqual(entry.private_json(path/'release.json')['phase'],'committed')
   # An operator-confirmed completion retries the same exact record and pair.
   self.assertEqual(upgrade.finish_retired_cleanup({},api,entry,record,path)['state'],'complete');self.assertFalse(rows)


class RetainedBackupTests(unittest.TestCase):
 fixture=RetiredServiceCleanupTests.fixture
 def backup(self,directory,entry,record):
  snapshot={'contract':upgrade.BACKUP_CONTRACT,'image':OLD,'configDigest':record['ticket']['from']['imageId'],'manifestDigest':'sha256:'+'f'*64,'configuration':upgrade.backup_configuration(CONFIG),'active':active(),'sameDatabase':True}
  path=Path(directory)/record['ticket']['deploymentId'];path.mkdir(exist_ok=True);entry.save_json(path/'backup.json',snapshot);record['backupDigest']=upgrade.digest(snapshot);return snapshot
 def test_qualified_pair_retained_then_rotates_as_pair_and_default_zero_cleans(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'verify_retention_qualification',return_value={'verified':'synthetic'}):
   rows,calls,entry,api,record=self.fixture(directory);self.backup(directory,entry,record);config={**CONFIG,'postgres_retained_service_pairs':1}
   first=upgrade.finish_retired_cleanup(config,api,entry,record,Path(directory)/record['ticket']['deploymentId']);self.assertEqual(first['retainedPairs'],1);self.assertEqual(len(rows),2);self.assertTrue(all('-retired-pg-' in name for name in rows));self.assertTrue(all(call[0]=='rename' for call in calls))
   next_record=copy.deepcopy(record);next_record['ticket']['deploymentId']='00000000-0000-0000-0000-000000000003';next_record['ticket']['from'].update(containerId='e'*64,workerId='f'*64);next_record['ticketDigest']=upgrade.digest(next_record['ticket']);self.backup(directory,entry,next_record)
   for name,identifier,role in [(NAME,'e'*64,'gateway'),(NAME+'-worker','f'*64,'worker')]:
    row=target(ticket(),role);row.update(Id=identifier,Image='sha256:'+'b'*64);row['State']['Running']=False;rows[name+'-previous']=row
   result=upgrade.finish_retired_cleanup(config,api,entry,next_record,Path(directory)/next_record['ticket']['deploymentId']);self.assertEqual(result['state'],'complete');self.assertEqual(result['retainedPairs'],1);self.assertEqual({row['Id'] for row in rows.values()},{'e'*64,'f'*64});self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),1)
   self.assertEqual(upgrade.retired_cleanup(CONFIG,api,entry)['state'],'complete');self.assertFalse(rows)
 def test_new_backup_retirement_failure_preserves_old_pair(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'verify_retention_qualification',return_value={}):
   rows,calls,entry,api,record=self.fixture(directory);self.backup(directory,entry,record);config={**CONFIG,'postgres_retained_service_pairs':1};upgrade.finish_retired_cleanup(config,api,entry,record,Path(directory)/record['ticket']['deploymentId']);calls.clear();original=api['docker']
   next_record=copy.deepcopy(record);next_record['ticket']['deploymentId']='00000000-0000-0000-0000-000000000003';next_record['ticket']['from'].update(containerId='e'*64,workerId='f'*64);next_record['ticketDigest']=upgrade.digest(next_record['ticket']);self.backup(directory,entry,next_record)
   for name,identifier,role in [(NAME,'e'*64,'gateway'),(NAME+'-worker','f'*64,'worker')]:
    row=target(ticket(),role);row.update(Id=identifier,Image='sha256:'+'b'*64);row['State']['Running']=False;rows[name+'-previous']=row
   def fail(*args,**kwargs):
    if args[0]=='rename':raise RuntimeError('synthetic rename failure')
    return original(*args,**kwargs)
   api['docker']=fail;result=upgrade.finish_retired_cleanup(config,api,entry,next_record,Path(directory)/next_record['ticket']['deploymentId']);self.assertEqual(result['state'],'pending');self.assertEqual(len(rows),4);self.assertFalse(any(call[0]=='rm' for call in calls));self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),2)
   api['docker']=original;self.assertEqual(upgrade.retired_cleanup(config,api,entry)['state'],'complete');self.assertEqual({row['Id'] for row in rows.values()},{'e'*64,'f'*64})
 def test_fresh_backup_contract_mismatch_refuses_qualification(self):
  t=ticket();proof={'contract':'synthetic','schema_digest':'4'*64,'database_digest':'3'*64,'device_ca_digest':'5'*64,'consumption_policy_contract':'v1'};composition=Mock();composition.SHUTDOWN_ENV={};composition.container_shutdown.return_value={};composition.rollback_environment_matches.return_value=True;api={'source_image_preflight':Mock(return_value=proof),'inspect_image':Mock(return_value={'Id':t['from']['imageId']})}
  with patch.object(upgrade,'verify_retention_qualification',return_value={}):
   value=upgrade.qualify_backup(composition,api,{**CONFIG,'postgres_retained_service_pairs':1},t,active(),{}, {},[],proof);self.assertEqual(len(value['sourceProofs']),2)
   for key in ['schema_digest','database_digest','device_ca_digest','consumption_policy_contract']:
    with self.subTest(key=key),self.assertRaises(RuntimeError):upgrade.qualify_backup(composition,api,CONFIG,t,active(),{},{},[],{**proof,key:'changed'})
   composition.rollback_environment_matches.return_value=False
   with self.assertRaises(RuntimeError):upgrade.qualify_backup(composition,api,CONFIG,t,active(),{},{},[],proof)
 def test_optional_input_diagnostics_qualification_uses_real_env_and_only_exempts_its_exact_contract(self):
  proof={'contract':pg.CONTRACT,'schema_digest':'4'*64,'database_digest':'3'*64,'device_ca_digest':'5'*64,'consumption_policy_contract':'v1','department_isolation_contract':upgrade.DEPARTMENT_CONTRACT,'quota_subject_contract':upgrade.QUOTA_SUBJECT_CONTRACT}
  for enabled in [False,True]:
   for source_has,target_has in [(False,False),(False,True),(True,False),(True,True)]:
    with self.subTest(enabled=enabled,source=source_has,target=target_has),tempfile.TemporaryDirectory() as directory:
     materials=Path(directory);(materials/'secrets').mkdir();env=materials/'secrets/postgres.env';env.write_text('HARBOR_DATABASE_URL=synthetic-connection\nHARBOR_RECORDING_STORAGE_MODE=report\n'+('HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\n' if enabled else ''))
     t=ticket();t['materialsDirectory']=directory;source={**proof,**({'input_shape_diagnostics_contract':'v1'} if source_has else {})};target_proof={**proof,**({'input_shape_diagnostics_contract':'v1'} if target_has else {})};row={'Config':{'Env':env.read_text().splitlines()}};common=['--env-file',str(env)];api={'source_image_preflight':Mock(return_value=source),'inspect_image':Mock(return_value={'Id':t['from']['imageId']})}
     report={'contract':upgrade.BACKUP_CONTRACT,'hostToolsRevision':t['hostToolsRevision'],'evidenceDigest':'a'*64,'checks':{key:True for key in ['pair_rotation','reverse_publication','entry_rebind','restore_failure_preserves_source','ordinary_cleanup']}}
     with patch.object(upgrade,'private_json',return_value=report),patch.object(pg,'container_shutdown',return_value={}):
      if enabled and not (source_has and target_has):
       with self.assertRaisesRegex(RuntimeError,'enabled input diagnostics'):upgrade.qualify_backup(pg,api,{**CONFIG,'postgres_retained_service_pairs':1},t,active(),row,row,common,target_proof)
      else:
       result=upgrade.qualify_backup(pg,api,{**CONFIG,'postgres_retained_service_pairs':1},t,active(),row,row,common,target_proof);self.assertEqual(len(result['sourceProofs']),2);self.assertEqual(api['source_image_preflight'].call_count,2)
       for key in ['schema_digest','database_digest','device_ca_digest','consumption_policy_contract','department_isolation_contract','quota_subject_contract','future_recording_contract']:
        with self.subTest(contract=key),self.assertRaisesRegex(RuntimeError,'contracts are incompatible'):upgrade.qualify_backup(pg,api,{**CONFIG,'postgres_retained_service_pairs':1},t,active(),row,row,common,{**target_proof,key:'changed'})
       with self.assertRaisesRegex(RuntimeError,'input diagnostics contract invalid'):upgrade.qualify_backup(pg,api,{**CONFIG,'postgres_retained_service_pairs':1},t,active(),row,row,common,{**target_proof,'input_shape_diagnostics_contract':'future'})
 def test_reverse_ticket_is_built_from_retained_binding_and_current_source(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'verify_retention_qualification',return_value={}),patch.object(upgrade,'check_storage'),patch.object(upgrade,'network_snapshot'):
   rows,calls,entry,api,record=self.fixture(directory);self.backup(directory,entry,record);config={**CONFIG,'postgres_retained_service_pairs':1};upgrade.finish_retired_cleanup(config,api,entry,record,Path(directory)/record['ticket']['deploymentId']);t=ticket();t['companyAccountCustody']={'digest':'e'*64};current={**active(),'image':IMAGE,'approval':upgrade.approval_binding(upgrade.approval(t)),'candidate':{'containerId':'c'*64,'imageId':t['to']['configDigest'],'port':8092},'networkSnapshot':{'candidateNetworkContainerIds':['c'*64,'d'*64]}};entry.save_json(entry.ACTIVE,current);rows[NAME]=target(t);rows[NAME+'-worker']=target(t,'worker');api['inspect_image']=Mock(return_value={'Id':t['from']['imageId']})
   with patch.object(upgrade,'private_json',return_value=t):reverse=upgrade.retained_restore_ticket(config,api,entry,t['deploymentId'])
   self.assertNotIn('companyAccountCustody',reverse)
   # Exercise the actual retained reverse ticket through fresh backup qualification.
   with tempfile.TemporaryDirectory() as material_dir:
    root=Path(material_dir);(root/'secrets').mkdir();env=root/'secrets/postgres.env';env.write_text('HARBOR_DATABASE_URL=synthetic-connection\nHARBOR_RECORDING_STORAGE_MODE=report\n');reverse['materialsDirectory']=material_dir
    for row in [rows[NAME],rows[NAME+'-worker']]:row['Config']['Env']=env.read_text().splitlines()
    base={'contract':pg.CONTRACT,'schema_digest':t['schemaDigest'],'database_digest':t['databaseDigest'],'device_ca_digest':t['deviceCaDigest'],'consumption_policy_contract':'v1'}
    qualified={**api,'source_image_preflight':Mock(return_value={**base,'input_shape_diagnostics_contract':'v1'}),'inspect_image':Mock(return_value={'Id':reverse['from']['imageId']})}
    with patch.object(pg,'container_shutdown',return_value={}):
     restored=upgrade.qualify_backup(pg,qualified,config,reverse,current,rows[NAME],rows[NAME+'-worker'],['--env-file',str(env)],base)
    self.assertEqual(restored['image'],IMAGE);self.assertEqual(qualified['source_image_preflight'].call_count,2)
    reverse['materialsDirectory']=t['materialsDirectory']
   self.assertEqual(reverse['from']['containerId'],'c'*64);self.assertEqual(reverse['from']['workerId'],'d'*64);self.assertEqual(reverse['to']['image'],OLD);self.assertEqual(reverse['to']['configDigest'],'sha256:'+'b'*64);self.assertNotEqual(reverse['deploymentId'],t['deploymentId']);self.assertEqual(reverse['hostToolsRevision'],t['hostToolsRevision']);self.assertEqual(reverse['restoreBackupRelease'],t['deploymentId'])
   with patch.object(upgrade,'private_json',return_value=reverse):retry=upgrade.retained_restore_ticket(config,api,entry,t['deploymentId'])
   self.assertNotEqual(retry['deploymentId'],reverse['deploymentId'])
   with patch.object(upgrade,'private_json',return_value=t),self.assertRaises(RuntimeError):upgrade.retained_restore_ticket({**config,'port':9999},api,entry,t['deploymentId'])

 def test_restore_command_releases_controller_before_deploy_and_uses_installed_wrapper(self):
  held={'controller':0};entry=Mock();fake=SimpleNamespace(CONFIG='/etc/harbor-gateway-deploy.json');t=ticket();t['restoreBackupRelease']=t['deploymentId']
  @contextmanager
  def controlled(_entry):
   self.assertEqual(held['controller'],0);held['controller']=1
   try:yield
   finally:held['controller']=0
  def plan(*args):self.assertEqual(held['controller'],1);return t
  def deployment(config,image,archive,action,fd):self.assertEqual(held['controller'],0);self.assertEqual(config,CONFIG);self.assertEqual(action,'deploy-entry-postgres');self.assertEqual(fd,123);return {'state':'active','sameDatabase':True}
  fake.storage_deployment=Mock(side_effect=deployment)
  handle=MagicMock();handle.__enter__.return_value.fileno.return_value=123
  with patch.object(upgrade.os,'geteuid',return_value=0),patch.object(upgrade,'load',side_effect=[fake,entry]) as load,patch.object(upgrade,'private_json',return_value=CONFIG),patch.object(upgrade,'controller_lock',side_effect=controlled),patch.object(upgrade,'retained_restore_ticket',side_effect=plan),patch.object(upgrade,'verify_installed_tools') as verify,patch.object(upgrade,'deploy') as deploy,patch('builtins.open',return_value=handle),patch.object(upgrade.fcntl,'flock') as flock,patch('builtins.print'):
   upgrade.retained_command(['restore-retained','--expected-release',t['deploymentId']])
   self.assertEqual(str(load.call_args_list[0].args[0]),upgrade.HOST_FILES[0]);self.assertEqual(flock.call_count,1);verify.assert_called_once_with(t);entry.save_json.assert_called_once_with(upgrade.TICKET,t);deploy.assert_not_called();fake.storage_deployment.assert_called_once()
 def test_qualification_requires_explicit_real_recovery_evidence_and_current_tools(self):
  checks={name:True for name in ['pair_rotation','reverse_publication','entry_rebind','restore_failure_preserves_source','ordinary_cleanup']};report={'contract':upgrade.BACKUP_CONTRACT,'hostToolsRevision':'9'*40,'evidenceDigest':'a'*64,'checks':checks};config={**CONFIG,'postgres_retained_service_pairs':1}
  with patch.object(upgrade,'private_json',return_value=report):self.assertEqual(upgrade.verify_retention_qualification(config,ticket()),report)
  for bad in [{**report,'checks':{**checks,'reverse_publication':False}},{**report,'evidenceDigest':''},{**report,'hostToolsRevision':'8'*40}]:
   with patch.object(upgrade,'private_json',return_value=bad),self.assertRaises(RuntimeError):upgrade.verify_retention_qualification(config,ticket())
  with patch.object(upgrade,'private_json',side_effect=FileNotFoundError),self.assertRaisesRegex(RuntimeError,'backup_pair_restore_unqualified'):upgrade.verify_retention_qualification(config,ticket())

 def test_ordinary_failed_preflight_keeps_previously_qualified_backup(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(upgrade,'RELEASES',Path(directory)),patch.object(upgrade,'verify_retention_qualification',return_value={}):
   rows,calls,entry,api,record=self.fixture(directory);self.backup(directory,entry,record);upgrade.finish_retired_cleanup({**CONFIG,'postgres_retained_service_pairs':1},api,entry,record,Path(directory)/record['ticket']['deploymentId']);calls.clear();rows[NAME]=target(ticket());rows[NAME+'-worker']=target(ticket(),'worker');entry.active_record.return_value=(entry.private_json(entry.ACTIVE),{},rows[NAME]);api['inspect_image']=Mock();composition=Mock();composition.preflight_timeout_seconds.return_value=30;composition.configuration.return_value=([],{});composition.image_proof.side_effect=RuntimeError('synthetic candidate preflight failed')
   with patch.object(upgrade,'load',return_value=composition),patch.object(upgrade,'verify_source'),patch.object(upgrade,'check_storage'),self.assertRaisesRegex(RuntimeError,'candidate preflight failed'):upgrade.run_upgrade(IMAGE,CONFIG,api,ticket(),entry)
   self.assertFalse(any(call[0]=='rm' for call in calls));self.assertEqual(len(entry.private_json(Path(directory)/'retired-services.json')['pairs']),1);self.assertTrue(any(row['Id']=='a'*64 for row in rows.values()));self.assertTrue(any(row['Id']=='b'*64 for row in rows.values()));self.assertTrue(rows[NAME]['State']['Running']);entry.entry_state.assert_not_called()
 def test_storage_guard_lifecycle_receives_unchanged_config_on_restore_success_and_failure(self):
  config={**CONFIG,'postgres_retained_service_pairs':1,'postgres_storage_startup_guard':True}
  for fails in [False,True]:
   with self.subTest(fails=fails):
    helper=Mock();helper.deployment_begin.return_value='synthetic-planned';helper.deployment_finish.return_value={'released':True}
    def service(image,actual,archive):
     self.assertEqual(actual,config);self.assertEqual(image,OLD);self.assertIsNone(archive)
     if fails:raise RuntimeError('synthetic restore failed')
     return {'state':'active'}
    with patch.object(wrapper,'storage_operation_helper',return_value=helper),patch.object(wrapper,'deploy_entry_postgres',side_effect=service):
     if fails:
      with self.assertRaisesRegex(RuntimeError,'restore failed'):wrapper.storage_deployment(config,OLD,None,'deploy-entry-postgres',123)
     else:self.assertEqual(wrapper.storage_deployment(config,OLD,None,'deploy-entry-postgres',123)['state'],'active')
    helper.deployment_begin.assert_called_once_with(config,OLD,123);helper.deployment_finish.assert_called_once_with(config,'synthetic-planned',not fails,123)

if __name__=='__main__':unittest.main()

class RuntimeDiagnosticMaterialEnvironmentTests(unittest.TestCase):
 def test_check_storage_reaches_standalone_helper_without_rewriting_connection_witness(self):
  local=module('diagnostic_local_helper','ci/local-assurance-deploy.py')
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);(root/'secrets').mkdir();env=root/'secrets/postgres.env';base='HARBOR_DATABASE_URL=postgresql://synthetic@database.test/owned\nHARBOR_RECORDING_STORAGE_MODE=report\n';witness=upgrade.hashlib.sha256(base.encode()).hexdigest();t=ticket();t['materialsDirectory']=directory
   marker={'contract':'postgres-conversation-v2','database_digest':t['databaseDigest']};t['storageMarkerDigest']=upgrade.digest(marker)
   facts={'contract':'harbor-local-assurance-migration-v1','releaseId':local.RELEASE,'offhostVerified':False,'deploymentAllowed':False,'identityAndDataVerified':True,'database':t['database'],'materialsDirectory':directory,'connectionEnvFile':str(env)}
   program="import {verifyConnectionEnvironment} from "+json.dumps((ROOT/'ci/local-assurance-migrate.mjs').as_uri())+";import {readFileSync} from 'node:fs';const input=JSON.parse(process.argv[1]);verifyConnectionEnvironment(readFileSync(input.path,'utf8'),input.digest);console.log(JSON.stringify(input.facts));"
   calls=[];run=subprocess.run
   def invoke(args,**options):
    self.assertEqual(args,['/opt/harbor-storage-tools/node/bin/node','/usr/local/lib/harbor/local-assurance-migrate.mjs','check']);self.assertEqual(options['timeout'],180);calls.append('check')
    return run([os.environ.get('HARBOR_TEST_NODE_BINARY','node'),'--input-type=module','-e',program,json.dumps({'path':str(env),'digest':witness,'facts':facts})],capture_output=True,timeout=5)
   bridge=SimpleNamespace(run=invoke,TimeoutExpired=subprocess.TimeoutExpired)
   with patch.object(upgrade,'load',return_value=local),patch.object(local,'legacy_tools_mode',return_value=True,create=True),patch.object(local,'subprocess',bridge),patch.object(upgrade,'private_json',return_value=marker):
    for addition in ['', 'HARBOR_RECORDING_INPUT_DIAGNOSTICS=0\n', 'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\nHARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_GROUPS=1\n']:
     env.write_text(base+addition);self.assertEqual(upgrade.check_storage(t)['connectionEnvFile'],str(env));self.assertEqual(upgrade.hashlib.sha256(base.encode()).hexdigest(),witness)
    for content in [base.replace('database.test','other.test'),base.replace('MODE=report','MODE=local'),base+'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\nOTHER=1\n',base+'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\nHARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_GROUPS=0\n']:
     env.write_text(content)
     with self.assertRaises(local.LocalHelperExited) as failure:upgrade.check_storage(t)
     self.assertEqual(failure.exception.deployment_diagnostic,{
      'phase':'source_validation','code':'preflight_source_storage_proof_failed'
     })
    env.write_text(base);facts['connectionEnvFile']='/opt/product-development/harbor-local-gateway/secrets/postgres.env'
    with self.assertRaisesRegex(RuntimeError,'same database and runtime materials'):upgrade.check_storage(t)
   self.assertEqual(len(calls),8)

class DiagnosticImmediateOuterRecoveryTests(unittest.TestCase):
 def test_actual_composition_failure_flows_through_outer_source_auth_storage_and_entry_recovery(self):
  base=module('diagnostic_composition_fixture','tests/test_deploy_postgres.py');base.pg=pg
  for requested in ['off','removed','budget']:
   for failure in ['run','ready']:
    with self.subTest(requested=requested,failure=failure),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
     path=base.PostgreSQLDeploymentTests.prepare(self,directory);base.PostgreSQLDeploymentTests.source_materials(self,directory);env=path/'secrets/postgres.env';core=env.read_text();context='HARBOR_RECORDING_CONTEXT_ENABLED=1\n';env.write_text(core+context+'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\n')
     api,calls,rows=base.PostgreSQLDeploymentTests.api(self,directory,fail=failure=='run');api['proofs'][base.IMAGE]['input_shape_diagnostics_contract']='v1';api['proofs'][base.OLD]['input_shape_diagnostics_contract']='v1';api['proofs'][base.OLD]['consumption_policy_contract']='v1';api['proofs'][base.IMAGE]['consumption_policy_contract']='v1'
     env.write_text(core+context+{'off':'HARBOR_RECORDING_INPUT_DIAGNOSTICS=0\n','removed':'','budget':'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\nHARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_REQUESTS=1\n'}[requested])
     t=ticket();old=active();old['image']=base.OLD;old['mounts']=[{**item,'source':directory+('/pg-data' if item['destination']=='/app/data' else '/runtime')} for item in old['mounts']]
     t.update(materialsDirectory=directory,databaseDigest=base.PROOF['database_digest'],schemaDigest=base.PROOF['schema_digest'],deviceCaDigest=base.PROOF['device_ca_digest']);marker={'contract':pg.CONTRACT,'database_digest':t['databaseDigest']};t['storageMarkerDigest']=old['storageMarkerDigest']=upgrade.digest(marker)
     t['from'].update(image=base.OLD,activeIdentityDigest=upgrade.digest(upgrade.active_identity(old)));t['to']['image']=base.IMAGE
     for name,identifier in [(NAME,t['from']['containerId']),(NAME+'-worker',t['from']['workerId'])]:rows[name]['Id']=identifier
     originals={name:copy.deepcopy(rows[name]) for name in [NAME,NAME+'-worker']}
     entry=Mock();entry.ACTIVE=path/'active.json';entry.STATE=path/'entry-state.json';entry.ENTRY_CONFIG=path/'entry-config.json';entry.CANDIDATE_PROFILE=path/'candidate-profile.json'
     data={str(entry.ACTIVE):old,str(entry.STATE):{'phase':'activated','candidate':old['candidate'],'activeRuntimeConfig':{'bridge':{'address':'192.0.2.1'}}},str(entry.ENTRY_CONFIG):{'drainTimeoutMs':1000},str(entry.CANDIDATE_PROFILE):{'socketPath':'/run/harbor-entry/candidate.sock'}}
     entry.private_json.side_effect=lambda name:copy.deepcopy(data[str(name)]);entry.save_json.side_effect=lambda name,value:data.__setitem__(str(name),copy.deepcopy(value));entry.active_record.side_effect=lambda:(copy.deepcopy(data[str(entry.ACTIVE)]),{},rows[NAME])
     control={'slot':'candidate','phase':'active','epoch':0,'inflight':0}
     def state(command=None,epoch=None,slot=None,**options):
      if command:
       self.assertEqual(epoch,control['epoch']);control['epoch']+=1;control['phase']={'hold':'holding','drain':'drained','resume':'active'}[command]
      return dict(control)
     entry.entry_state.side_effect=state;entry.fingerprint=upgrade.digest
     config={**base.CONFIG,**CONFIG,'image_prefix':base.IMAGE.rsplit(':',1)[0],'origin':'http://gateway.test:8092','device_origin':'https://gateway.test:8093'}
     real_verify=pg.verify_started_composition;checked=[];probes=[];storage_calls=[];local=module('diagnostic_r5_local','ci/local-assurance-deploy.py');real_run=subprocess.run
     facts={'contract':'harbor-local-assurance-migration-v1','releaseId':local.RELEASE,'offhostVerified':False,'deploymentAllowed':False,'identityAndDataVerified':True,'database':t['database'],'materialsDirectory':directory,'connectionEnvFile':str(env)}
     program="import {verifyConnectionEnvironment} from "+json.dumps((ROOT/'ci/local-assurance-migrate.mjs').as_uri())+";import {readFileSync} from 'node:fs';const v=JSON.parse(process.argv[1]);verifyConnectionEnvironment(readFileSync(v.path,'utf8'),v.digest);console.log(JSON.stringify(v.facts));"
     def helper_run(args,**options):
      self.assertEqual(args[-1],'check');storage_calls.append('check')
      return real_run([os.environ.get('HARBOR_TEST_NODE_BINARY','node'),'--input-type=module','-e',program,json.dumps({'path':str(env),'digest':upgrade.hashlib.sha256(core.encode()).hexdigest(),'facts':facts})],capture_output=True,timeout=5)
     bridge=SimpleNamespace(run=helper_run,TimeoutExpired=subprocess.TimeoutExpired)
     def load(name,label):return local if Path(name)==upgrade.LOCAL else pg
     def probe(entry_arg,ticket_arg,row,port,target,headers=None):
      probes.append((row['Config']['Image'],target,bool(headers)))
      if headers:return 403
      if target=='/api/admin/state':return 401
      if failure=='ready' and row['Config']['Image']==base.IMAGE and target=='/ready':return 503
      return 200
     def verify(*args,**kwargs):
      checked.append(args[1])
      if args[1]==base.IMAGE:
       # Exercise the actual readiness timeout branch, then use real checks for
       # the restored source. This controls only the timeout being tested.
       clock=[0]
       def expire(_seconds):clock[0]=901
       with patch.object(pg.time,'monotonic',side_effect=lambda:clock[0]),patch.object(pg.time,'sleep',side_effect=expire):return real_verify(*args,**kwargs)
      return real_verify(*args,**kwargs)
     def refresh():
      self.assertEqual(control['phase'],'drained');upgrade.verify_source(t,data[str(entry.ACTIVE)],rows[NAME],rows[NAME+'-worker']);upgrade.check_storage(t)
      self.assertIn((base.OLD,'/api/admin/state',False),probes);self.assertIn((base.OLD,'/health',True),probes);control['phase']='active'
     entry.refresh_active.side_effect=refresh
     def remove_gate(*args):self.assertEqual(control['phase'],'active')
     with patch.object(upgrade,'RELEASES',path/'releases'),patch.object(upgrade,'load',side_effect=load),patch.object(local,'legacy_tools_mode',return_value=True,create=True),patch.object(local,'subprocess',bridge),patch.object(upgrade,'private_json',side_effect=lambda name:t if Path(name)==upgrade.TICKET else marker),patch.object(upgrade,'network_snapshot',return_value={'candidateNetworkIdentity':{'id':'6'*64}}),patch.object(upgrade,'gate_install',return_value={'owned':True}),patch.object(upgrade,'gate_remove',side_effect=remove_gate) as remove,patch.object(upgrade,'verify_installed_tools'),patch.object(upgrade,'probe',side_effect=probe),patch.object(pg,'verify_started_composition',side_effect=verify):
      with self.assertRaises((RuntimeError,subprocess.CalledProcessError)) as failed:upgrade.run_upgrade(base.IMAGE,config,api,t,entry)
     self.assertEqual(control['phase'],'active');self.assertTrue(any(call[0]=='start' for call in calls),str(failed.exception));self.assertEqual(remove.call_count,1,str(failed.exception));entry.refresh_active.assert_called_once();self.assertEqual(storage_calls,['check','check','check']);self.assertIn(base.OLD,checked)
     for name,original in originals.items():
      self.assertEqual(rows[name]['Id'],original['Id']);self.assertEqual(rows[name]['Config']['Env'],original['Config']['Env']);self.assertTrue(rows[name]['State']['Running']);self.assertIn(('start',name),calls)
     record=data[str(path/'releases'/t['deploymentId']/'release.json')];self.assertEqual(record['phase'],'rolled-back-pg');self.assertEqual(record['inputDiagnosticsRollback'],{'requestedConfigurationApplied':False,'originalSettingsRestored':True,'memoryCountersAndTtlRestarted':True})
