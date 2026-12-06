import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import stat
import tempfile
import unittest
from unittest.mock import Mock,patch
ROOT=Path(__file__).parents[1]
spec=importlib.util.spec_from_file_location('pg_guard',ROOT/'ci/postgres-deploy.py');pg=importlib.util.module_from_spec(spec);spec.loader.exec_module(pg)
spec=importlib.util.spec_from_file_location('wrapper',ROOT/'ci/deploy-wrapper.py');wrapper=importlib.util.module_from_spec(spec);spec.loader.exec_module(wrapper)
IMAGE='registry.test/harbor/gateway:'+40*'a';OLD='registry.test/harbor/gateway:'+40*'b';NAME='harbor-local-gateway';CONFIG={'storage_engine':'postgres','port':43127,'origin':'http://gateway.test:43127','device_tls_port':43128,'device_origin':'https://gateway.test:43128'}
PROOF={'revision':40*'a','contract':pg.CONTRACT,'extra_usage_dispatch_contract':pg.EXTRA_USAGE_DISPATCH_CONTRACT,'schema_digest':64*'c','database_digest':64*'d','source_digest':64*'e','storage_verified':True,'credentials_verified':True,'device_tls_verified':True,'device_ca_digest':64*'1','shutdown':{'contract':pg.SHUTDOWN_CONTRACT,**pg.SHUTDOWN_DEFAULTS}}
PROOF['context_capture_guard_contract']='v1'
class PostgreSQLDeploymentTests(unittest.TestCase):
 def test_native_ownership_image_proof_binds_runtime_capability_and_conversion_digest(self):
  common=[name+'='+str(pg.SHUTDOWN_DEFAULTS[key]) for key,name in pg.SHUTDOWN_ENV.items()]
  fields={'company_native_ownership_contract':'v1','company_native_ownership_legacy_runtime':False,
   'company_native_ownership_state':'converted','company_native_ownership_digest':'a'*64}
  strict={**PROOF,**fields}
  self.assertEqual(pg.validate_image_proof(strict,IMAGE,common),strict)
  bridge={**strict,'company_native_ownership_legacy_runtime':True,'company_custody_contract':'v1',
   'company_custody_installed':True,'company_native_ownership_state':'legacy','company_native_ownership_digest':None}
  self.assertEqual(pg.validate_image_proof(bridge,IMAGE,common),bridge)
  for malformed in [
   {**strict,'company_custody_installed':False},
   {**strict,'company_native_ownership_digest':None},
   {**strict,'company_native_ownership_legacy_runtime':'false'},
   {**bridge,'company_custody_installed':False},
   {**bridge,'company_native_ownership_digest':'a'*64},
  ]:
   with self.assertRaisesRegex(ValueError,'native company ownership proof is invalid'):
    pg.validate_image_proof(malformed,IMAGE,common)

 def test_initial_entry_binds_only_after_tls_recovery_and_both_members_exist(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);context=Mock();api['entry_deployment']=context;tls=[]
   def device(stack,config,path,headers=None):
    tls.append((path,headers));return 403 if headers else 401 if path=='/api/admin/state' else 200
   def bind(row):
    self.assertTrue(state[NAME+'-worker']['State']['Running']);self.assertEqual(row['Id'],state[NAME]['Id'])
    self.assertEqual(tls[:3],[('/ready',None),('/api/admin/state',None),('/health',{'Host':'untrusted.invalid'})])
   context.bind_candidate.side_effect=bind
   with patch.object(pg,'device_http_code',side_effect=device):pg.deploy(IMAGE,CONFIG,None,api)
   context.bind_candidate.assert_called_once()
 def test_tls_recovery_authentication_failure_does_not_create_worker_or_bind_entry(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);context=Mock();api['entry_deployment']=context
   with patch.object(pg,'device_http_code',return_value=200),self.assertRaisesRegex(RuntimeError,'authentication'):pg.deploy(IMAGE,CONFIG,None,api)
   context.bind_candidate.assert_not_called();self.assertFalse(any(call[0]=='run' and '/app/postgres-worker.mjs' in call for call in calls))
 def test_worker_is_not_started_until_gateway_recovery_and_authentication_finish(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);verify=pg.verify_started_composition;phases=[]
   def check(*args,**kwargs):
    phases.append(kwargs.get('gateway_only',False))
    if kwargs.get('gateway_only'):
     self.assertNotIn(NAME+'-worker',state);self.assertIn(NAME+'-worker-previous',state)
     self.assertFalse(any(call[0]=='run' and '/app/postgres-worker.mjs' in call for call in calls))
    else:self.assertTrue(state[NAME+'-worker']['State']['Running'])
    return verify(*args,**kwargs)
   with patch.object(pg,'verify_started_composition',side_effect=check):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertEqual(phases,[True,False]);self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_preflight_names_are_unique_and_do_not_touch_previous_runs(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);old_name=NAME+'-postgres-check';state[old_name]={'Id':'stale-preflight','State':{'Status':'removing'}};inspections=[];original=api['inspect_container']
   def inspect(name):inspections.append(name);return original(name)
   api['inspect_container']=inspect
   pg.image_proof(api,IMAGE,common);pg.image_proof(api,IMAGE,common)
   names=[args[args.index('--name')+1] for args in calls if args[0]=='run']
   self.assertEqual(len(set(names)),2)
   for name in names:self.assertRegex(name,'^'+NAME+'-postgres-check-[a-f0-9]{32}$')
   self.assertNotIn(old_name,inspections);self.assertEqual(state[old_name]['Id'],'stale-preflight');self.assertEqual(len([args for args in calls if args[0]=='rm']),2)
 def test_preflight_cleanup_requires_exact_name_image_project_and_nonce(self):
  for variant in ['owned','name','image-id','image-reference','project','nonce','preflight']:
   with self.subTest(variant=variant),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);original=api['docker'];names=[]
    def docker(*args,**kwargs):
     if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:
      name=args[args.index('--name')+1];names.append(name);labels=dict(args[i+1].split('=',1) for i,value in enumerate(args[:-1]) if value=='--label');row={'Name':'/'+name,'Image':state[IMAGE]['Id'],'Config':{'Image':IMAGE,'Labels':labels},'State':{'Running':False,'Status':'exited','ExitCode':0}}
      if variant=='name':row['Name']='/another-preflight'
      elif variant=='image-id':row['Image']='sha256:'+'0'*64
      elif variant=='image-reference':row['Config']['Image']=OLD
      elif variant=='project':labels['com.aistrong.project']='another-service'
      elif variant=='nonce':labels['com.harbor.preflight-nonce']='0'*32
      elif variant=='preflight':labels['com.harbor.preflight']='false'
      state[name]=row
     return original(*args,**kwargs)
    api['docker']=docker
    if variant=='owned':pg.image_proof(api,IMAGE,common)
    else:
     with self.assertRaises(pg.ShutdownUnconfirmed):pg.image_proof(api,IMAGE,common)
    removals=[args for args in calls if args[0]=='rm'];self.assertEqual(removals,[('rm',names[0])] if variant=='owned' else [])
 def test_completed_probe_cleanup_timeout_keeps_valid_proof_and_retains_identity(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);original=api['docker']
   def docker(*args,**kwargs):
    if args[0]=='rm':
     self.assertNotIn('-f',args);raise subprocess.TimeoutExpired('cleanup',10)
    return original(*args,**kwargs)
   api['docker']=docker;self.assertEqual(pg.image_proof(api,IMAGE,common),PROOF)
   probes=[v for k,v in state.items() if k.startswith(NAME+'-postgres-check-')]
   self.assertEqual(len(probes),1);self.assertFalse(probes[0]['State']['Running']);self.assertNotIn('--rm',calls[0])
 def test_successful_output_without_confirmed_exit_is_rejected(self):
  for status in [{'Running':True,'Status':'running','ExitCode':0},{'Running':False,'Status':'exited','ExitCode':1},{'Running':False,'Status':'removing','ExitCode':0}]:
   with self.subTest(status=status),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);original=api['docker']
    def docker(*args,**kwargs):
     result=original(*args,**kwargs)
     if args[0]=='run':state[args[args.index('--name')+1]]['State']=status
     return result
    api['docker']=docker
    with self.assertRaises(pg.ShutdownUnconfirmed):pg.image_proof(api,IMAGE,common)
 def test_preflight_nonce_collision_never_runs_or_removes_existing_container(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'),patch.object(pg.secrets,'token_hex',return_value='0'*32):
   self.prepare(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);state[NAME+'-postgres-check-'+'0'*32]={'Id':'existing'}
   with self.assertRaises(pg.ShutdownUnconfirmed):pg.image_proof(api,IMAGE,common)
   self.assertEqual(calls,[])
 def test_preflight_budget_defaults_and_rejects_invalid_values_before_docker(self):
  self.assertEqual(pg.preflight_timeout_seconds(),30)
  for value in [30,180,300]:self.assertEqual(pg.preflight_timeout_seconds(value),value)
  for value in [None,True,False,29,301,30.0,'300',{},[]]:
   with self.subTest(value=value),self.assertRaises(ValueError):pg.preflight_timeout_seconds(value)
   api={'postgres_preflight_timeout_seconds':value,'docker':Mock(),'inspect_image':Mock()}
   with self.assertRaises(ValueError):pg.image_proof_content(api,IMAGE,[])
   api['docker'].assert_not_called();api['inspect_image'].assert_not_called()
 def test_preflight_budget_covers_candidate_and_both_old_source_proofs(self):
  for budget in [None,180,300]:
   with self.subTest(budget=budget),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);original=api['docker'];timeouts=[]
    def docker(*args,**kwargs):
     if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:timeouts.append(kwargs['timeout'])
     return original(*args,**kwargs)
    api['docker']=docker
    if budget is not None:api['postgres_preflight_timeout_seconds']=budget
    result=pg.deploy(IMAGE,CONFIG,None,api)
    self.assertEqual(timeouts,[30 if budget is None else budget]*3)
    self.assertEqual(result['shutdown_contract'],pg.SHUTDOWN_CONTRACT)
 def source_materials(self,directory):
  root=Path(directory)
  for name in ['secrets/postgres-report.key','secrets/postgres-ca.crt','secrets/device/server.key','secrets/device/server.pem','secrets/device/ca.key','secrets/device/ca.pem','pg-data/key-encryption.key','pg-data/recording-encryption.key']:
   path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(b'synthetic-material');path.chmod(0o600)
 def test_source_checks_are_prepared_once_before_hold_and_consumed_without_probes(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);self.source_materials(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory)
   verified=pg.prepare_source_image_preflights(api,[(state[NAME],'gateway'),(state[NAME+'-worker'],'worker')],common)
   self.assertEqual(len([c for c in calls if c[0]=='run' and '/app/ci/postgres-preflight.mjs' in c]),1)
   first=verified(state[NAME],common);first['shutdown']['gateway_drain_ms']=1
   self.assertEqual(verified(state[NAME+'-worker'],common)['shutdown']['gateway_drain_ms'],pg.SHUTDOWN_DEFAULTS['gateway_drain_ms'])
   api['source_image_preflight']=verified;result=pg.deploy(IMAGE,CONFIG,None,api)
   self.assertEqual(result['shutdown_contract'],pg.SHUTDOWN_CONTRACT)
   probes=[c for c in calls if c[0]=='run' and '/app/ci/postgres-preflight.mjs' in c]
   self.assertEqual(len(probes),2,'one old image proof before hold and the ordinary candidate proof')
 def test_prepared_source_rejects_container_image_arguments_and_material_drift_before_stop(self):
  for change in ['container','image','arguments','tag','material','mode','symlink','new-client-material']:
   with self.subTest(change=change),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);self.source_materials(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory)
    verified=pg.prepare_source_image_preflights(api,[(state[NAME],'gateway'),(state[NAME+'-worker'],'worker')],common)
    row=json.loads(json.dumps(state[NAME]));requested=list(common)
    if change=='container':row['Id']='replacement'
    elif change=='image':row['Image']='sha256:'+'0'*64
    elif change=='arguments':requested.append('HARBOR_GATEWAY_DRAIN_TIMEOUT_MS=1')
    elif change=='tag':state[OLD]['Id']='sha256:'+'0'*64
    elif change=='material':(Path(directory)/'secrets/postgres.env').write_text('changed')
    elif change=='mode':(Path(directory)/'pg-data/settings.json').chmod(0o644)
    elif change=='symlink':
     path=Path(directory)/'pg-data/key-encryption.key';path.rename(path.with_suffix('.old'));path.symlink_to(path.with_suffix('.old'))
    else:(Path(directory)/'secrets/postgres-client.crt').write_text('new')
    with self.assertRaises(pg.SourcePreflightRejected):verified(row,requested)
    self.assertFalse(any(c[0] in ['stop','rename','start'] for c in calls))
 def test_fifo_source_material_rejects_without_waiting_for_a_writer(self):
  with tempfile.TemporaryDirectory() as directory:
   self.prepare(directory);self.source_materials(directory);path=Path(directory)/'pg-data/settings.json';path.unlink();os.mkfifo(path,0o600)
   script="import importlib.util,sys; s=importlib.util.spec_from_file_location('pg',sys.argv[1]); p=importlib.util.module_from_spec(s); s.loader.exec_module(p)\ntry:p.source_preflight_material_identity(sys.argv[2])\nexcept p.ShutdownUnconfirmed:sys.exit(0)\nraise SystemExit(1)"
   result=subprocess.run(['python3','-c',script,str(ROOT/'ci/postgres-deploy.py'),directory],capture_output=True,timeout=3)
   self.assertEqual(result.returncode,0)
 def test_prepared_source_still_checks_dynamic_facts_before_stopping(self):
  for failure in ['expired-report','low-space','changed-schema','timeout']:
   with self.subTest(failure=failure),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);self.source_materials(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory)
    verified=pg.prepare_source_image_preflights(api,[(state[NAME],'gateway'),(state[NAME+'-worker'],'worker')],common);original=api['docker'];executions=[]
    def docker(*args,**kwargs):
     if args[0]=='exec':
      executions.append(args)
      if failure=='changed-schema':return Mock(stdout=json.dumps({**api['proofs'][OLD],'schema_digest':'0'*64}),returncode=0)
      if failure=='timeout':raise subprocess.TimeoutExpired('source-check',kwargs['timeout'])
      raise subprocess.CalledProcessError(1,['source-check'])
     return original(*args,**kwargs)
    api.update(docker=docker,source_image_preflight=verified)
    with self.assertRaises(pg.SourcePreflightRejected):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertTrue(executions);self.assertFalse(any(c[0] in ['stop','rename','start'] for c in calls))
    self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_runtime_probe_has_its_own_deadline_when_the_host_docker_observer_cannot_cancel_it(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'),patch.object(pg,'preflight_timeout_seconds',return_value=.2):
   self.prepare(directory);self.source_materials(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory)
   fixture=Path(directory)/'pending-preflight.mjs';fixture.write_text('export async function postgresPreflight(){await new Promise(()=>{setInterval(()=>{},1000);});}')
   def docker(*args,**kwargs):
    self.assertEqual(args[0],'exec');program=args[args.index('-e')+1].replace('/app/ci/postgres-preflight.mjs',fixture.as_uri())
    return subprocess.run([os.environ.get('HARBOR_TEST_NODE','node'),'--input-type=module','-e',program,args[-1]],capture_output=True,text=True,check=True,timeout=kwargs['timeout']+1)
   api['docker']=docker
   with self.assertRaises(pg.ShutdownUnconfirmed) as caught:pg.running_source_image_proof(api,state[NAME],common)
   self.assertIsInstance(caught.exception.__cause__,subprocess.CalledProcessError);self.assertEqual(caught.exception.__cause__.returncode,1);self.assertIn('Source runtime preflight timed out',caught.exception.__cause__.stderr)
 def test_runtime_probe_uses_current_policy_without_exposing_connection(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);self.source_materials(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory)
   state[NAME]['Config']['Env'].append('HARBOR_RECORDING_STORAGE_MIN_FREE_BYTES=1')
   value=pg.running_source_image_proof(api,state[NAME],common);self.assertEqual(value['storage_verified'],True)
   executed=next(c for c in calls if c[0]=='exec');overrides=json.loads(executed[-1]);self.assertIsNone(overrides['HARBOR_RECORDING_STORAGE_MIN_FREE_BYTES']);self.assertNotIn('HARBOR_DATABASE_URL',overrides);self.assertNotIn('postgresql://',str(executed))
 def test_independent_archive_connection_requires_verified_tls_and_stays_out_of_argv(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);env=path/'secrets/postgres.env';base=env.read_text()
   sidecar=path/pg.ARCHIVE_CONNECTION_FILE
   key=pg.ARCHIVE_CONNECTION_KEY
   archive='postgresql://cold:synthetic-secret@cold.test/history?sslmode=verify-full&sslrootcert=/run/secrets/postgres-ca.crt'
   env.write_text(base+key+'='+archive+'\n')
   with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   env.write_text(base)
   for invalid in [archive.replace('verify-full','require'),archive.replace('/run/secrets/postgres-ca.crt','/tmp/ca.crt'),archive+'&sslmode=',archive+'&host=/tmp']:
    sidecar.write_text(key+'='+invalid+'\n')
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   for invalid in [key+'='+archive, key+'='+archive+'\nHARBOR_DATABASE_URL=override\n',key+'='+archive+'\n'+key+'='+archive+'\n']:
    sidecar.write_text(invalid)
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   sidecar.write_text(key+'='+archive+'\n')
   api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);row=state[NAME]
   self.assertEqual(env.read_text(),base)
   self.assertEqual([common[i+1] for i,arg in enumerate(common) if arg=='--env-file'],[str(env),str(sidecar)])
   self.assertNotIn('synthetic-secret',str(common))
   self.source_materials(directory)
   self.assertIn(pg.ARCHIVE_CONNECTION_FILE,{item[0] for item in pg.source_preflight_material_identity(directory)})
   row['Config']['Env']=[entry for entry in row['Config']['Env'] if not entry.startswith(key+'=')]
   self.assertFalse(pg.context_environment_matches(row,directory))
   with patch.object(pg,'image_proof',return_value=PROOF) as fallback:
    self.assertEqual(pg.running_source_image_proof(api,row,common),PROOF)
    fallback.assert_called_once_with(api,row['Config']['Image'],common)
   row['Config']['Env'].append(key+'='+archive)
   self.assertTrue(pg.context_environment_matches(row,directory))
   pg.running_source_image_proof(api,row,common)
   command=next(args for args in calls if args[0]=='exec')
   self.assertTrue(set(pg.DATABASE_URL_ENV).isdisjoint(json.loads(command[-1])))
   self.assertNotIn('synthetic-secret',str(command))
   sidecar.write_text(key+'='+archive.replace('synthetic-secret','synthetic-new-secret')+'\n')
   self.assertFalse(pg.context_environment_matches(row,directory))
   sidecar.unlink()
   self.assertFalse(pg.context_environment_matches(row,directory))
   sidecar.symlink_to(env)
   with self.assertRaises(OSError):pg.configuration(CONFIG,directory)

 def test_source_preparation_failure_does_not_modify_running_composition(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);self.source_materials(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);state[OLD]['Id']='sha256:'+'0'*64
   with self.assertRaises(pg.ShutdownUnconfirmed):pg.prepare_source_image_preflights(api,[(state[NAME],'gateway')],common)
   self.assertFalse(any(c[0] in ['stop','rename','start'] for c in calls))
 def test_configured_preflight_timeout_keeps_unknown_proof_fail_closed(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);original=api['docker']
   def docker(*args,**kwargs):
    if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:raise subprocess.TimeoutExpired('preflight',kwargs['timeout'])
    return original(*args,**kwargs)
   api.update(docker=docker,postgres_preflight_timeout_seconds=300)
   with self.assertRaises(pg.ShutdownUnconfirmed) as caught:pg.deploy(IMAGE,CONFIG,None,api)
   self.assertIsInstance(caught.exception.__cause__,subprocess.TimeoutExpired);self.assertEqual(caught.exception.__cause__.timeout,300)
   self.assertFalse(any(call[0] in ('stop','rename','rm','start') for call in calls))
 def test_secure_material_checks_real_permissions_owner_type_and_symlink(self):
  with tempfile.TemporaryDirectory() as directory:
   path=Path(directory)/'key';path.write_bytes(b'test');path.chmod(0o600);pg.secure(path,os.getuid(),0o600)
   for mode in [0o644,0o666,0o400]:
    path.chmod(mode)
    with self.assertRaises(ValueError):pg.secure(path,os.getuid(),0o600)
   path.chmod(0o600);link=Path(directory)/'link';link.symlink_to(path)
   with self.assertRaises(ValueError):pg.secure(link,os.getuid(),0o600)
   with self.assertRaises(ValueError):pg.secure(path,os.getuid()+1,0o600)
 def prepare(self,directory):
  path=Path(directory);(path/'secrets').mkdir();(path/'secrets/postgres.env').write_text('HARBOR_DATABASE_URL=postgresql://synthetic:synthetic@database.test/harbor?sslmode=verify-full&sslrootcert=/run/secrets/postgres-ca.crt\nHARBOR_RECORDING_STORAGE_MODE=report\n')
  (path/'pg-data').mkdir();settings=path/'pg-data/settings.json';settings.write_text(json.dumps({'synthetic':'preserved'}));settings.chmod(0o600)
  return path
 def test_context_capture_flag_is_optional_fixed_and_does_not_change_default(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);original=(path/'secrets/postgres.env').read_text();baseline=pg.configuration(CONFIG,directory)
   for flag in ['0','1']:
    (path/'secrets/postgres.env').write_text(original+'HARBOR_RECORDING_CONTEXT_ENABLED='+flag+'\n')
    self.assertEqual(pg.configuration(CONFIG,directory),baseline)
   for flag in ['true','01','-1','1 ', '']:
    (path/'secrets/postgres.env').write_text(original+'HARBOR_RECORDING_CONTEXT_ENABLED='+flag+'\n')
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   (path/'secrets/postgres.env').write_text(original+'HARBOR_RECORDING_CONTEXT_ENABLED=0\nHARBOR_RECORDING_CONTEXT_ENABLED=1\n')
   with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
 def test_diagnostic_environment_accepts_only_fixed_flag_and_bounded_budgets(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);env=path/'secrets/postgres.env';base=env.read_text();baseline=pg.configuration(CONFIG,directory)
   self.assertEqual(pg.input_diagnostics_configuration({})[pg.INPUT_DIAGNOSTICS_FLAG],'0')
   self.assertEqual(pg.input_diagnostics_configuration({'HARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_REQUESTS':'0'*5000+'1'})['HARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_REQUESTS'],1)
   for key,values in [(pg.INPUT_DIAGNOSTICS_FLAG,['0','1'])]+[(key,['1',str(maximum)]) for key,(_,maximum) in pg.INPUT_DIAGNOSTICS_BUDGETS.items()]:
    for value in values:
     env.write_text(base+key+'='+value+'\n');self.assertEqual(pg.configuration(CONFIG,directory),baseline)
   for key in pg.INPUT_DIAGNOSTICS_ENV:
    values=['','true','-1','1.5',' 1','1 ','١']+(['01','2'] if key==pg.INPUT_DIAGNOSTICS_FLAG else ['0',str(pg.INPUT_DIAGNOSTICS_BUDGETS[key][1]+1)])
    for value in values:
     with self.subTest(key=key,value=value):
      env.write_text(base+key+'='+value+'\n')
      with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
    env.write_text(base+key+'=1\n'+key+'=1\n')
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   for key in ['HARBOR_RECORDING_INPUT_DIAGNOSTICS_EXTRA','NODE_OPTIONS','HARBOR_DATA_DIR']:
    env.write_text(base+key+'=1\n')
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
 def test_source_preflight_clears_removed_diagnostic_variables_without_credentials_in_argv(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);common,_=pg.configuration(CONFIG,directory);row=state[NAME]
   row['Config']['Env'] += [key+'=1' for key in pg.INPUT_DIAGNOSTICS_ENV]
   pg.running_source_image_proof(api,row,common)
   command=next(args for args in calls if args[0]=='exec' and '--input-type=module' in args);overrides=json.loads(command[-1])
   self.assertTrue(all(overrides[key] is None for key in pg.INPUT_DIAGNOSTICS_ENV));self.assertNotIn('HARBOR_DATABASE_URL',overrides);self.assertNotIn('synthetic:synthetic',str(command))
 def test_diagnostic_resume_and_rollback_follow_immutable_container_environment(self):
  with tempfile.TemporaryDirectory() as directory:
   path=self.prepare(directory);env=path/'secrets/postgres.env';base=env.read_text();off={'Config':{'Env':base.splitlines()}}
   self.assertTrue(pg.input_diagnostics_environment_matches(off,directory))
   self.assertTrue(pg.rollback_environment_matches(off,directory))
   env.write_text(base+pg.INPUT_DIAGNOSTICS_FLAG+'=1\n');on={'Config':{'Env':env.read_text().splitlines()}}
   self.assertFalse(pg.input_diagnostics_environment_matches(off,directory));self.assertTrue(pg.input_diagnostics_environment_matches(on,directory));self.assertTrue(pg.rollback_environment_matches(off,directory));self.assertTrue(pg.rollback_environment_matches(on,directory))
   env.write_text(base+pg.INPUT_DIAGNOSTICS_FLAG+'=1\nHARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_REQUESTS=1\n')
   self.assertFalse(pg.input_diagnostics_environment_matches(on,directory));self.assertFalse(pg.rollback_environment_matches(on,directory))
   env.write_text(base);self.assertFalse(pg.rollback_environment_matches(on,directory));self.assertFalse(pg.input_diagnostics_environment_matches(on,directory))
   for values in [[pg.INPUT_DIAGNOSTICS_FLAG+'=1']*2,['HARBOR_RECORDING_INPUT_DIAGNOSTICS_TTL_MS=0']]:
    self.assertFalse(pg.input_diagnostics_environment_matches({'Config':{'Env':values}},directory))
 def test_enabled_diagnostics_requires_candidate_contract_before_stopping_source(self):
  for supported in [False,True]:
   with self.subTest(supported=supported),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    path=self.prepare(directory);api,calls,state=self.api(directory);env=path/'secrets/postgres.env';env.write_text(env.read_text()+pg.INPUT_DIAGNOSTICS_FLAG+'=1\n')
    if supported:api['proofs'][IMAGE]['input_shape_diagnostics_contract']='v1'
    if supported:pg.deploy(IMAGE,CONFIG,None,api)
    else:
     with self.assertRaisesRegex(ValueError,'diagnostics contract'):pg.deploy(IMAGE,CONFIG,None,api)
     self.assertFalse(any(args[0] in ['stop','rename','start'] for args in calls));self.assertNotIn('consume',api['activation_calls'])
 def test_confirmed_candidate_failure_restores_original_legal_diagnostics_only_for_immediate_rollback(self):
  for requested in ['off','removed','budget']:
   for failure in ['run','ready']:
    with self.subTest(requested=requested,failure=failure),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
     path=self.prepare(directory);env=path/'secrets/postgres.env';base=env.read_text()+'HARBOR_RECORDING_CONTEXT_ENABLED=1\n';env.write_text(base+'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\n');api,calls,state=self.api(directory,fail=failure=='run');api['proofs'][IMAGE]['input_shape_diagnostics_contract']='v1';api['proofs'][OLD]['input_shape_diagnostics_contract']='v1';original={name:copy.deepcopy(state[name]) for name in [NAME,NAME+'-worker']}
     env.write_text(base+{'off':'HARBOR_RECORDING_INPUT_DIAGNOSTICS=0\n','removed':'','budget':'HARBOR_RECORDING_INPUT_DIAGNOSTICS=1\nHARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_REQUESTS=1\n'}[requested])
     verify=pg.verify_started_composition
     def check(*args,**kwargs):
      if args[1]==IMAGE:raise RuntimeError('synthetic candidate readiness failure')
      return verify(*args,**kwargs)
     with patch.object(pg,'verify_started_composition',side_effect=check),self.assertRaises((RuntimeError,subprocess.CalledProcessError)):pg.deploy(IMAGE,CONFIG,None,api)
     for name,row in original.items():
      self.assertEqual(state[name]['Id'],row['Id']);self.assertEqual(state[name]['Config']['Env'],row['Config']['Env']);self.assertTrue(state[name]['State']['Running']);self.assertIn(('start',name),calls)
      self.assertFalse(pg.rollback_environment_matches(state[name],directory));self.assertTrue(pg.rollback_environment_matches(state[name],directory,restore_original_diagnostics=True));self.assertFalse(pg.context_environment_matches(state[name],directory))
     self.assertEqual(api['input_diagnostics_restart'],{'requestedConfigurationApplied':False,'originalSettingsRestored':True,'memoryCountersAndTtlRestarted':True})
 def test_illegal_old_diagnostics_are_refused_before_stop_even_in_immediate_recovery_mode(self):
  for value in ['HARBOR_RECORDING_INPUT_DIAGNOSTICS=true','HARBOR_RECORDING_INPUT_DIAGNOSTICS_MAX_GROUPS=0']:
   with self.subTest(value=value),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);state[NAME]['Config']['Env'].append(value)
    self.assertFalse(pg.rollback_environment_matches(state[NAME],directory,restore_original_diagnostics=True))
    with self.assertRaises(pg.SourcePreflightRejected):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertFalse(any(args[0] in ['stop','rename','start'] for args in calls));self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_resumed_diagnostics_cannot_bypass_candidate_capability_check(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);api,calls,state=self.api(directory);pg.deploy(IMAGE,CONFIG,None,api)
   env=path/'secrets/postgres.env';env.write_text(env.read_text()+pg.INPUT_DIAGNOSTICS_FLAG+'=1\n')
   for target in [NAME,NAME+'-worker']:state[target]['Config']['Env'].append(pg.INPUT_DIAGNOSTICS_FLAG+'=1')
   calls.clear();api['activation_calls'].clear()
   with self.assertRaisesRegex(ValueError,'diagnostics contract'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertFalse(any(args[0] in ['stop','rename','start'] for args in calls));self.assertNotIn('consume',api['activation_calls'])
 def test_fixed_environment_and_resources_do_not_accept_process_mount_or_tls_overrides(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);common,budgets=pg.configuration(CONFIG,directory)
   self.assertEqual(budgets['gateway'],{'cpus':3,'memory_mib':6144,'pids':256});self.assertEqual(budgets['worker'],{'cpus':1,'memory_mib':2048,'pids':256})
   self.assertIn('HARBOR_RECORDING_ENABLED=1',common);self.assertIn('HARBOR_RECORDING_WORKER_ENABLED=1',common)
   original=(path/'secrets/postgres.env').read_text()
   for addition in ['NODE_OPTIONS=--inspect=0.0.0.0','HARBOR_DATA_DIR=/etc','HARBOR_RECORDING_ENABLED=0','HARBOR_DATABASE_URL=duplicate']:
    (path/'secrets/postgres.env').write_text(original+addition+'\n')
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   for value in [original.replace('verify-full','disable'),original.replace('/run/secrets/postgres-ca.crt','/etc/other'),original.replace('MODE=report','MODE=local')]:
    (path/'secrets/postgres.env').write_text(value)
    with self.assertRaises(ValueError):pg.configuration(CONFIG,directory)
   (path/'secrets/postgres.env').write_text(original)
   for resources in [{'other':{}},{'gateway':{'cpus':True,'memory_mib':6144,'pids':256}},{'worker':{'cpus':1,'memory_mib':1,'pids':256}}]:
    with self.assertRaises(ValueError):pg.configuration({**CONFIG,'postgres_resources':resources},directory)
 def api(self,directory,old=True,compatible=True,fail=False,auth=True):
  tls=patch.object(pg,'device_http_code',side_effect=lambda stack,config,path,headers=None:403 if headers else 401 if path=='/api/admin/state' else 200);tls.start();self.addCleanup(tls.stop)
  calls=[];proofs={IMAGE:dict(PROOF),OLD:{**PROOF,'revision':40*'b','schema_digest':64*('c' if compatible else 'f')}}
  remembered={};original_configuration=pg.configuration
  def remember_configuration(config,stack):
   value=original_configuration(config,stack);remembered['common']=value[0];return value
  configuration_patch=patch.object(pg,'configuration',side_effect=remember_configuration);configuration_patch.start();self.addCleanup(configuration_patch.stop)
  labels=lambda image:{'com.harbor.storage.postgres':pg.CONTRACT,'com.harbor.postgres-preflight':'v1','com.harbor.extra-usage-dispatch':pg.EXTRA_USAGE_DISPATCH_CONTRACT,'org.opencontainers.image.revision':image.rsplit(':',1)[-1]}
  image_id=lambda image:'sha256:'+image.rsplit(':',1)[-1][0]*64
  state={image:{'Id':image_id(image),'Config':{'Labels':labels(image)}} for image in [IMAGE,OLD]}
  def container(image,role='gateway'):return {'Id':'container-'+role+'-'+image_id(image),'Image':image_id(image),'Config':{'Image':image,'Cmd':['node','/app/postgres-'+role+'.mjs'],'Entrypoint':[],'Env':[name+'='+str(pg.SHUTDOWN_DEFAULTS[key]) for key,name in pg.SHUTDOWN_ENV.items()]+(Path(directory)/'secrets/postgres.env').read_text().splitlines(),'Labels':{'com.aistrong.project':NAME,'com.harbor.shutdown-contract':pg.SHUTDOWN_CONTRACT,'com.harbor.shutdown-role':role}},'State':{'Running':True,'Status':'running','ExitCode':0,'OOMKilled':False,'Health':{'Status':'healthy'}},'HostConfig':{'PortBindings':{'43127/tcp':[{'HostPort':'43127'}]}}}
  if old:state.update({NAME:container(OLD),NAME+'-worker':container(OLD,'worker')})
  def docker(*args,**kwargs):
   calls.append(args)
   if args[0]=='exec' and '--input-type=module' in args:
    row=next(row for row in state.values() if row.get('Id')==args[1]);return Mock(stdout=json.dumps(proofs[row['Config']['Image']]),returncode=0)
   if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:
    image=args[args.index('node')-1];name=args[args.index('--name')+1]
    if name not in state:state[name]={'Name':'/'+name,'Image':state[image]['Id'],'Config':{'Image':image,'Labels':dict(args[i+1].split('=',1) for i,v in enumerate(args[:-1]) if v=='--label')},'State':{'Running':False,'Status':'exited','ExitCode':0}}
    return Mock(stdout=json.dumps(proofs[image]),returncode=0)
   if args[0]=='run':
    target=args[args.index('--name')+1]
    if fail and target==NAME+'-worker':raise subprocess.CalledProcessError(1,['docker'])
    state[target]=container(IMAGE,'worker' if target.endswith('-worker') else 'gateway')
    state[target]['Config']['Entrypoint']=[] if args[args.index('--entrypoint')+1]=='' else [args[args.index('--entrypoint')+1]]
    state[target]['Config']['StopSignal']=args[args.index('--stop-signal')+1]
    state[target]['Config']['Env']=(Path(directory)/'secrets/postgres.env').read_text().splitlines()+[args[i+1] for i,value in enumerate(args[:-1]) if value=='--env']
    state[target]['Config']['Labels'].update(dict(args[i+1].split('=',1) for i,value in enumerate(args[:-1]) if value=='--label'))
   if args[0]=='stop':state[args[-1]]['State'].update(Running=False,Status='exited')
   if args[0]=='rename':state[args[2]]=state.pop(args[1])
   if args[0]=='rm':
    target=next((name for name,value in state.items() if value.get('Id')==args[-1]),args[-1]);state.pop(target,None)
   if args[0]=='start':state[args[1]]['State']['Running']=True
   return Mock(stdout='',returncode=0)
  api={'proofs':proofs,'STACK':directory,'NAME':NAME,'docker':docker,'inspect':state.get,'inspect_container':state.get,'inspect_image':state.get,'run':lambda *args:Mock(stdout=''),'validate_archive':Mock(),'subprocess':subprocess,'http_code':lambda port,path,headers=None:403 if headers else (401 if path=='/api/admin/state' and auth else 200)}
  authorization={'state':'pending'}
  # Component boundary only: production activation is the fixed root Node
  # consumer. Here preserve the real Python image/shutdown proof assertions.
  def activation(action,image):
   api.setdefault('activation_calls',[]).append(action);metadata={'contract':'harbor-storage-activation-deploy-v1','deploymentId':'00000000-0000-4000-8000-000000000001','receiptDigest':'9'*64,'configDigest':image_id(IMAGE),'manifestDigest':'sha256:'+'8'*64,'revision':'a'*40}
   if action=='check':
    source=state.get(NAME)
    if source and source.get('Config',{}).get('Cmd') in (['node','server.mjs'],['node','/app/server.mjs']):authorization['sourceFence']={'sourceContainerId':source['Id'],'sourceImageId':source['Image']}
   if action=='consume':authorization['state']='active'
   if action=='revoke':authorization['state']='failed'
   result={**metadata,**authorization}
   if action=='preflight':result['proof']=pg.image_proof(api,image,remembered['common'])
   return result
  api['activation']=activation
  return api,calls,state
 def test_deploy_keeps_active_history_archive_source_when_candidate_lacks_reader(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory)
   api['proofs'][OLD].update(history_archive_contract='independent-v1',history_archive_active=True)
   with self.assertRaisesRegex(ValueError,'Candidate cannot read active independent history archives'):
    pg.deploy(IMAGE,CONFIG,None,api)
   self.assertNotIn('consume',api['activation_calls'])
   self.assertFalse(any(args[0] in ['stop','rename','start'] for args in calls))
   self.assertTrue(state[NAME]['State']['Running'])
   self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_pair_runs_fixed_commands_and_persists_pg_marker_after_real_image_preflight(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);pg.deploy(IMAGE,CONFIG,None,api)
   runs=[args for args in calls if args[0]=='run' and '-d' in args];self.assertEqual(len(runs),2)
   self.assertTrue(any(args[-1]=='/app/postgres-gateway.mjs' for args in runs));self.assertTrue(any(args[-1]=='/app/postgres-worker.mjs' for args in runs))
   self.assertTrue(all(args[args.index('--user')+1]=='1000:1000' for args in runs));self.assertTrue(all('--env-file' in args for args in runs));self.assertTrue(any('43128:43128' in args for args in runs));self.assertTrue(all('HARBOR_DEVICE_TLS_ENABLED=1' in args for args in runs))
   self.assertEqual(json.loads((Path(directory)/'postgres-storage.json').read_text()),{'contract':pg.CONTRACT,'database_digest':64*'d'})
   self.assertNotIn(NAME+'-previous',state);self.assertNotIn(NAME+'-worker-previous',state)
   self.assertTrue(any(args[:3]==('exec',NAME+'-worker','node') and '--progress-since' in args for args in calls))
 def test_failure_rolls_back_both_only_when_previous_image_passes_schema_and_identity_preflight(self):
  for compatible in [True,False]:
   with self.subTest(compatible=compatible),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory,compatible=compatible,fail=True)
    with self.assertRaises(subprocess.CalledProcessError):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertEqual(('start',NAME) in calls,compatible);self.assertEqual(('start',NAME+'-worker') in calls,compatible)
    self.assertEqual(state[NAME]['Config']['Image'],OLD);self.assertTrue((Path(directory)/'postgres-storage.json').exists())
 def test_resumed_pair_requires_context_setting_to_match_without_stopping_members(self):
  for old_flag,new_flag,member in [('1','0',NAME),('1',None,NAME+'-worker'),(None,'1',NAME),('0',None,NAME),(None,'0',NAME),('1','1',NAME)]:
   with self.subTest(old=old_flag,new=new_flag,member=member),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    path=self.prepare(directory);api,calls,state=self.api(directory)
    pg.deploy(IMAGE,CONFIG,None,api)
    env=path/'secrets/postgres.env';base=env.read_text()
    if old_flag is not None:
     for target in ([NAME,NAME+'-worker'] if old_flag==new_flag else [member]):state[target]['Config']['Env'].append('HARBOR_RECORDING_CONTEXT_ENABLED='+old_flag)
    env.write_text(base+('' if new_flag is None else 'HARBOR_RECORDING_CONTEXT_ENABLED='+new_flag+'\n'))
    calls.clear();api['activation_calls'].clear()
    if (old_flag or '0')!=(new_flag or '0'):
     with self.assertRaisesRegex(pg.ShutdownUnconfirmed,'context configuration changed'):pg.deploy(IMAGE,CONFIG,None,api)
     self.assertNotIn('consume',api['activation_calls']);self.assertNotIn('revoke',api['activation_calls'])
    else:self.assertTrue(pg.deploy(IMAGE,CONFIG,None,api)['activation']['resumed'])
    self.assertFalse(any(args[0] in ('stop','rename','start') or args[0]=='run' and '-d' in args for args in calls))
    self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_context_environment_rejects_ambiguous_or_invalid_container_values(self):
  with tempfile.TemporaryDirectory() as directory:
   self.prepare(directory)
   for values in [['1','1'],['0','1'],['true'],['']]:
    with self.subTest(values=values):
     self.assertFalse(pg.context_environment_matches({'Config':{'Env':['HARBOR_RECORDING_CONTEXT_ENABLED='+value for value in values]}},directory))
 def test_context_disable_failure_restores_both_original_members_with_durable_veto(self):
  for requested in ['0',None]:
   with self.subTest(requested=requested),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    path=self.prepare(directory);api,calls,state=self.api(directory,fail=True)
    identities={name:state[name]['Id'] for name in [NAME,NAME+'-worker']}
    for name in identities:state[name]['Config']['Env'].append('HARBOR_RECORDING_CONTEXT_ENABLED=1')
    env=path/'secrets/postgres.env'
    if requested is not None:env.write_text(env.read_text()+'HARBOR_RECORDING_CONTEXT_ENABLED='+requested+'\n')
    with self.assertRaises(subprocess.CalledProcessError):pg.deploy(IMAGE,CONFIG,None,api)
    settings=json.loads((path/'pg-data/settings.json').read_text());self.assertEqual(settings,{'synthetic':'preserved','recordingContextAllowed':False})
    for name,identity in identities.items():
     self.assertEqual(state[name]['Id'],identity);self.assertTrue(state[name]['State']['Running']);self.assertIn(('start',name),calls)
     self.assertIn('HARBOR_RECORDING_CONTEXT_ENABLED=1',state[name]['Config']['Env'])
     self.assertTrue(pg.rollback_environment_matches(state[name],directory,guard_supported=True))
     self.assertFalse(pg.rollback_environment_matches(state[name],directory))
 def test_context_enable_failure_can_restore_previously_disabled_members(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);api,calls,state=self.api(directory,fail=True);env=path/'secrets/postgres.env';env.write_text(env.read_text()+'HARBOR_RECORDING_CONTEXT_ENABLED=1\n')
   pg.context_capture_guard(directory,False)
   with self.assertRaises(subprocess.CalledProcessError):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertFalse(pg.context_capture_guard(directory))
   self.assertTrue(all(state[name]['State']['Running'] for name in (NAME,NAME+'-worker')))
   self.assertIn(('start',NAME),calls);self.assertIn(('start',NAME+'-worker'),calls)
 def test_context_disable_then_failed_enable_preserves_the_original_veto_and_pair(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);api,calls,state=self.api(directory,fail=True);env=path/'secrets/postgres.env';base=env.read_text()
   identities={name:state[name]['Id'] for name in (NAME,NAME+'-worker')}
   for name in identities:state[name]['Config']['Env'].append('HARBOR_RECORDING_CONTEXT_ENABLED=1')
   for requested in ['0','1']:
    env.write_text(base+'HARBOR_RECORDING_CONTEXT_ENABLED='+requested+'\n')
    with self.assertRaises(subprocess.CalledProcessError):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertFalse(pg.context_capture_guard(directory))
    for name,identity in identities.items():self.assertEqual(state[name]['Id'],identity);self.assertTrue(state[name]['State']['Running'])
 def test_failed_enable_before_stop_restores_a_previously_closed_veto(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   path=self.prepare(directory);api,calls,state=self.api(directory);env=path/'secrets/postgres.env';env.write_text(env.read_text()+'HARBOR_RECORDING_CONTEXT_ENABLED=1\n');pg.context_capture_guard(directory,False)
   original=api['activation']
   def activation(action,image):
    if action=='consume':raise RuntimeError('synthetic consume failure')
    return original(action,image)
   api['activation']=activation
   with self.assertRaisesRegex(RuntimeError,'synthetic consume failure'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertFalse(pg.context_capture_guard(directory));self.assertFalse(any(call[0] in ('stop','rename','start') for call in calls));self.assertTrue(state[NAME]['State']['Running'])
 def test_context_guard_failure_or_unsupported_source_does_not_stop_current_pair(self):
  for failure in ['source-contract','candidate-contract','guard-write']:
   with self.subTest(failure=failure),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    path=self.prepare(directory);api,calls,state=self.api(directory)
    if failure=='candidate-contract':
     api['proofs'][IMAGE].pop('context_capture_guard_contract');env=path/'secrets/postgres.env';env.write_text(env.read_text()+'HARBOR_RECORDING_CONTEXT_ENABLED=1\n')
    else:
     for name in (NAME,NAME+'-worker'):state[name]['Config']['Env'].append('HARBOR_RECORDING_CONTEXT_ENABLED=1')
     if failure=='source-contract':api['proofs'][OLD].pop('context_capture_guard_contract')
    with patch.object(pg.os,'replace',side_effect=OSError('synthetic write failure')) if failure=='guard-write' else patch.object(pg.time,'sleep'):
     with self.assertRaises((ValueError,OSError)):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertFalse(any(call[0] in ('stop','rename','start') for call in calls));self.assertNotIn('consume',api.get('activation_calls',[]))
    self.assertTrue(all(state[name]['State']['Running'] for name in (NAME,NAME+'-worker')))
    self.assertFalse(list((path/'pg-data').glob('.context-capture-*')))
 def test_authentication_failure_removes_candidate_pair_and_preserves_data(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory,auth=False)
   with self.assertRaisesRegex(RuntimeError,'authentication'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertIn(('rm','container-gateway-sha256:'+64*'a'),calls);self.assertIn(('rm','container-worker-sha256:'+64*'a'),calls);self.assertFalse(any(call[:2]==('rm','-f') for call in calls));self.assertIn(('start',NAME),calls)
 def test_pg_marker_rejects_legacy_before_any_docker_command_even_when_symlink_is_broken(self):
  for broken in [False,True]:
   with tempfile.TemporaryDirectory() as directory,patch.object(wrapper,'STACK',directory),patch.object(wrapper,'docker') as docker:
    marker=Path(directory)/'postgres-storage.json'
    if broken:marker.symlink_to(Path(directory)/'missing')
    else:marker.write_text('{}')
    with self.assertRaisesRegex(ValueError,'marker'):wrapper.deploy(IMAGE,{'port':43127,'origin':'http://gateway.test'})
    docker.assert_not_called()
 def test_failed_candidate_preflight_never_stops_existing_pair(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);state[IMAGE]['Config']['Labels']={}
   with self.assertRaisesRegex(pg.ShutdownUnconfirmed,'capability'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertFalse(any(args[0]=='stop' for args in calls))
 def test_extra_dispatch_label_is_required_even_when_database_schema_and_identity_match(self):
  for contract in [None,'v0',True]:
   with self.subTest(contract=contract),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory)
    if contract is None:state[IMAGE]['Config']['Labels'].pop('com.harbor.extra-usage-dispatch')
    else:state[IMAGE]['Config']['Labels']['com.harbor.extra-usage-dispatch']=contract
    with self.assertRaisesRegex(pg.ShutdownUnconfirmed,'capability'):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertEqual(calls,[]);self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_extra_dispatch_runtime_proof_is_required_before_marker_or_stop(self):
  for contract in [None,'v0',True]:
   with self.subTest(contract=contract),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);original=api['docker']
    def docker(*args,**kwargs):
     result=original(*args,**kwargs)
     if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:
      proof=json.loads(result.stdout)
      if contract is None:proof.pop('extra_usage_dispatch_contract')
      else:proof['extra_usage_dispatch_contract']=contract
      result.stdout=json.dumps(proof)
     return result
    api['docker']=docker
    with self.assertRaisesRegex(pg.ShutdownUnconfirmed,'proof'):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertFalse((Path(directory)/'postgres-storage.json').exists());self.assertFalse(any(args[0]=='stop' for args in calls));self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_failed_deployment_cannot_restart_an_old_image_without_extra_dispatch_control(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory,fail=True)
   state[OLD]['Config']['Labels'].pop('com.harbor.extra-usage-dispatch')
   with self.assertRaisesRegex(pg.ShutdownUnconfirmed,'proof'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertNotIn(('start',NAME),calls);self.assertNotIn(('start',NAME+'-worker'),calls)
   self.assertFalse(any(call[0]=='stop' for call in calls));self.assertTrue(state[NAME]['State']['Running'])
 def test_R62_missing_or_failed_credential_verification_rejects_before_marker_and_stop(self):
  for verification in [None,False]:
   with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);original=api['docker']
    def docker(*args,**kwargs):
     result=original(*args,**kwargs)
     if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:
      proof=json.loads(result.stdout)
      if verification is None:proof.pop('credentials_verified',None)
      else:proof['credentials_verified']=verification
      result.stdout=json.dumps(proof)
     return result
    api['docker']=docker
    with self.assertRaisesRegex(pg.ShutdownUnconfirmed,'proof'):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertFalse((Path(directory)/'postgres-storage.json').exists());self.assertFalse(any(args[0]=='stop' for args in calls));self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
 def test_marker_database_change_and_foreign_worker_fail_closed(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);(Path(directory)/'postgres-storage.json').write_text(json.dumps({'contract':pg.CONTRACT,'database_digest':64*'f'}))
   with self.assertRaisesRegex(ValueError,'identity'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertFalse(any(args[0]=='stop' for args in calls));state[NAME+'-worker']['Config']['Labels']={'com.aistrong.project':'other'}
   with self.assertRaisesRegex(ValueError,'owned'):pg.deploy(IMAGE,CONFIG,None,api)
 def test_ci_validation_image_and_missing_storage_proof_are_never_service_candidates(self):
  for variant in ['ci-image','missing-report']:
   with self.subTest(variant=variant),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory)
    if variant=='ci-image':state[IMAGE]['Config']['Labels']['com.harbor.ci-validation-only']='true'
    else:
     original=api['docker']
     def docker(*args,**kwargs):
      result=original(*args,**kwargs)
      if args[0]=='run' and '/app/ci/postgres-preflight.mjs' in args:result.stdout=json.dumps({**PROOF,'storage_verified':False})
      return result
     api['docker']=docker
    with self.assertRaises(pg.ShutdownUnconfirmed):pg.deploy(IMAGE,CONFIG,None,api)
    self.assertFalse(any(args[0]=='stop' for args in calls))
 def test_first_pg_failure_keeps_the_marker_without_restarting_a_legacy_service(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory,old=False,fail=True)
   with self.assertRaises(subprocess.CalledProcessError):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertTrue((Path(directory)/'postgres-storage.json').exists());self.assertNotIn(NAME,state)
   self.assertFalse(any(args[0]=='start' for args in calls))
 def test_missing_device_material_endpoint_and_occupied_device_port_reject_before_service_stop(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory)
   for changed in [{**CONFIG,'device_tls_port':None},{**CONFIG,'device_origin':'http://gateway.test:43128'},{**CONFIG,'device_tls_port':43127}]:
    with self.assertRaises(ValueError):pg.configuration(changed,directory)
   api,calls,state=self.api(directory);api['run']=lambda *args:Mock(stdout='LISTEN' if args[-1]=='sport = :43128' else '')
   with self.assertRaisesRegex(ValueError,'occupied'):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertFalse(any(args[0]=='stop' for args in calls))
 def test_G2_partial_stop_and_rename_failures_restore_each_compatible_old_member(self):
  for fault in ['stop-worker','rename-gateway']:
   with self.subTest(fault=fault),tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
    self.prepare(directory);api,calls,state=self.api(directory);original=api['docker'];failed=False
    def docker(*args,**kwargs):
     nonlocal failed
     matches=fault=='stop-worker' and args[:2]==('stop','-t') and args[-1]==NAME+'-worker' or fault=='rename-gateway' and args[:2]==('rename',NAME)
     if matches and not failed:
      failed=True;calls.append(args);raise subprocess.CalledProcessError(1,['docker'])
     return original(*args,**kwargs)
    api['docker']=docker
    with self.assertRaises(pg.ShutdownUnconfirmed if fault=='stop-worker' else subprocess.CalledProcessError):pg.deploy(IMAGE,CONFIG,None,api)
    if fault=='stop-worker':
     self.assertIn(NAME+'-previous',state);self.assertTrue(state[NAME+'-worker']['State']['Running']);self.assertFalse(any(call[0]=='start' for call in calls))
    else:
     self.assertTrue(state[NAME]['State']['Running']);self.assertTrue(state[NAME+'-worker']['State']['Running'])
     self.assertEqual(state[NAME]['Config']['Image'],OLD);self.assertIn(('start',NAME),calls)
 def test_G3_directory_fsync_failure_preserves_marker_and_never_stops_or_starts_service(self):
  with tempfile.TemporaryDirectory() as directory,patch.object(pg,'secure'):
   self.prepare(directory);api,calls,state=self.api(directory);original=os.fsync
   def fsync(fd):
    if stat.S_ISDIR(os.fstat(fd).st_mode):raise OSError('synthetic directory sync failure')
    return original(fd)
   with patch.object(pg.os,'fsync',side_effect=fsync),self.assertRaises(OSError):pg.deploy(IMAGE,CONFIG,None,api)
   self.assertTrue((Path(directory)/'postgres-storage.json').exists());self.assertFalse(any(args[0]=='stop' for args in calls));self.assertFalse(any(args[0]=='run' and '-d' in args for args in calls))
if __name__=='__main__':unittest.main()

class LocalMigrationMaterialHandoffTests(unittest.TestCase):
 def test_secrets_parent_must_remain_root_private_while_app_children_use_runtime_uid(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory)
   for relative in ['secrets/device','pg-data/recording-spool','runtime']:(root/relative).mkdir(parents=True,mode=0o700)
   for p in root.rglob('*'):
    if p.is_dir():p.chmod(0o700)
   for relative in ['secrets/postgres.env','secrets/postgres-report.key','secrets/postgres-ca.crt','secrets/device/server.key','secrets/device/ca.key','secrets/device/server.pem','secrets/device/ca.pem','pg-data/key-encryption.key','pg-data/recording-encryption.key','pg-data/settings.json']:
    p=root/relative;p.write_text('synthetic');p.chmod(0o644 if p.suffix in ['.crt','.pem'] else 0o600)
   (root/'secrets/postgres.env').write_text('HARBOR_DATABASE_URL=postgresql://synthetic:synthetic@database.test/harbor?sslmode=verify-full&sslrootcert=/run/secrets/postgres-ca.crt\nHARBOR_RECORDING_STORAGE_MODE=report\n')
   original=Path.lstat;secrets_uid=0
   def metadata(path,*args,**kw):
    result=original(path,*args,**kw);uid=0
    if path==root/'secrets':uid=secrets_uid
    elif path==root/'runtime' or path==root/'pg-data' or root/'pg-data' in path.parents or path==root/'secrets/device' or root/'secrets/device' in path.parents or path==root/'secrets/postgres-report.key':uid=1000
    mode=result.st_mode & ~0o022 if path in root.parents else result.st_mode
    return os.stat_result((mode,result.st_ino,result.st_dev,result.st_nlink,uid,result.st_gid,result.st_size,result.st_atime,result.st_mtime,result.st_ctime))
   with patch.object(Path,'lstat',metadata):
    common,_=pg.configuration(CONFIG,directory);self.assertIn('--env-file',common)
    secrets_uid=1000
    with self.assertRaisesRegex(ValueError,'ownership'):pg.configuration(CONFIG,directory)
