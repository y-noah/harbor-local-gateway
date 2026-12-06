"""Preview forced-entry/composition boundary; no Docker or real database."""
import importlib.util
import json
import re
from pathlib import Path
from types import SimpleNamespace
import subprocess
import tempfile
import unittest
from unittest.mock import Mock
ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('preview',ROOT/'ci/deploy-preview-wrapper.py');preview=importlib.util.module_from_spec(spec);spec.loader.exec_module(preview)
REVISION='35bd9294e3fce129761a5a5923f3713c6d52916d'
MANIFEST='sha256:dd2539b1003c798c534a2da695d109033b983ed3b63dbe04adaa522cffefe84b'
CONFIG={'origin':'http://preview.invalid:18094','device_origin':'https://preview.invalid:18095','postgres_network':preview.PG_NETWORK,'purpose':'isolated-preview','storage_engine':'postgres','port':18094,'device_tls_port':18095,'image_prefix':'registry.invalid/preview/gateway','approved_revision':REVISION,'approved_manifest_digest':MANIFEST,'approved_config_digest':'sha256:'+'1'*64,**{key:'2'*64 for key in ['postgres_module_sha256','source_digest','schema_digest','database_digest','device_ca_digest']}}
IMAGE=CONFIG['image_prefix']+':'+REVISION
class PreviewTests(unittest.TestCase):
 def composition(self,occupied=False,preflight_failure=False,start_failure=False,existing=None,proof_overrides=None,stop_failure=False):
  calls=[];state={} if existing is None else existing;proof={**{key:CONFIG[key] for key in ['source_digest','schema_digest','database_digest','device_ca_digest']},'revision':REVISION};events=[]
  def docker(*args,**kwargs):
   calls.append(args)
   if args[0]=='rm':
    for key,row in list(state.items()):
     if row['Id']==args[1]:del state[key]
   if args[:2]==('run','-d'):

    target=args[args.index('--name')+1]
    if start_failure and target.endswith('-worker'):raise RuntimeError('synthetic failed start')
    state[target]={'Id':'new-'+target,'Image':MANIFEST,'Config':{'Image':IMAGE,'Labels':{'com.aistrong.project':preview.NAME,'com.harbor.preview':'isolated'}},'State':{'Running':True,'Health':{'Status':'healthy'}}}
   return SimpleNamespace(stdout='',returncode=0)
  def verify_image(actual,approval,image):
   events.append('inspect')
   if actual['Id'] not in approval.values():raise ValueError('wrong image')
  def preflight(api,image,common):
   events.append('preflight')
   if preflight_failure:raise ValueError('preflight failed')
   return {**proof,**(proof_overrides or {}).get(image,{})}
  def stop(api,target,row,role,rows):
   events.append('stop:'+target)
   if stop_failure and role=='worker':raise RuntimeError('unconfirmed worker shutdown')
   state[target]={**row,'State':{**row['State'],'Running':False,'Status':'exited','ExitCode':0}}
  pg=SimpleNamespace(verify_candidate_image=verify_image,configuration=lambda config,stack,*,isolated_preview:(['--mount','type=bind,src='+stack+'/secrets/postgres-report.key,dst=/run/secrets/postgres-report.key,readonly'],{k:{'memory_mib':1024,'cpus':1,'pids':256} for k in ['gateway','worker']}),image_proof=preflight,verify_started_composition=Mock(),shutdown_configuration=lambda value:{'gateway_drain_ms':300000,'cleanup_grace_ms':30000,'worker_stop_ms':30000},SHUTDOWN_CONTRACT='postgres-shutdown-v1',stop_confirmed=Mock(side_effect=stop),container_shutdown=Mock(return_value={}),rollback_environment_matches=Mock(return_value=True))
  api={'STACK':preview.STACK,'NAME':preview.NAME,'inspect_image':lambda image:{'Id':MANIFEST if image==IMAGE else 'sha256:'+'3'*64},'inspect_container':state.get,'docker':docker,'run':lambda *args:SimpleNamespace(stdout='occupied' if occupied else '')}
  return pg,api,calls,state,events
 def test_fixed_scope_request_rejects_extra_fields_source_tag_and_production_ports(self):
  self.assertEqual(preview.validate({'action':'deploy','image':IMAGE},CONFIG),IMAGE)
  for request in [{'action':'stop','image':IMAGE},{'action':'deploy','image':IMAGE,'port':8092},{'action':'deploy','image':IMAGE+'x'},{'action':'deploy','image':'other.invalid/gateway:'+REVISION}]:
   with self.assertRaises(ValueError):preview.validate(request,CONFIG)
  for key,value in [('port',8092),('device_tls_port',8093),('purpose','production'),('device_origin','https://preview.invalid:8093'),('device_origin','https://production.invalid:18095'),('postgres_network',None),('postgres_network','host'),('postgres_network','production-postgres'),('approved_manifest_digest','invalid')]:
   with self.assertRaises(ValueError):preview.validate({'action':'deploy','image':IMAGE},{**CONFIG,key:value})
 def test_first_install_only_starts_preview_fixed_ports_and_mounts_after_real_preflight(self):
  pg,api,calls,state,events=self.composition();result=preview.deploy(IMAGE,CONFIG,pg,api)
  self.assertTrue(result['previewDeployed']);self.assertFalse(result['productionMigrationVerified']);self.assertFalse(result['productionActivationIssued']);self.assertEqual(events,['inspect','inspect','preflight','inspect']);self.assertEqual(set(state),{preview.NAME,preview.NAME+'-worker'})
  self.assertFalse(any(row[0] in ('pull','load','stop','rm','rename','start') for row in calls))
  for row in calls:
   self.assertEqual(row[row.index('--name')+1] in (preview.NAME,preview.NAME+'-worker'),True)
   for index,value in enumerate(row[:-1]):
    if value=='--mount':self.assertTrue(row[index+1].startswith('type=bind,src='+preview.STACK+'/'))
   self.assertNotIn('8092:8092',row);self.assertNotIn('8093:8093',row)
  self.assertIn('18094:18094',calls[0]);self.assertIn('18095:18095',calls[0]);pg.verify_started_composition.assert_called_once()
 def test_occupied_ports_and_wrong_image_refuse_before_preflight_or_start(self):
  for occupied in [False,True]:
   pg,api,calls,state,events=self.composition(occupied=occupied)
   if not occupied:api['inspect_image']=lambda image:{'Id':'sha256:'+'3'*64}
   with self.assertRaises(ValueError):preview.deploy(IMAGE,CONFIG,pg,api)
   self.assertEqual(calls,[]);self.assertNotIn('preflight',events)
 def test_original_service_or_unapproved_mounts_never_receive_stop_or_remove(self):
  row={'Id':'original','Image':MANIFEST,'Config':{'Image':IMAGE,'Labels':{'com.aistrong.project':'harbor-local-gateway'}},'State':{'Running':True}}
  for changed in [row,{**row,'Config':{'Image':IMAGE,'Labels':{'com.aistrong.project':preview.NAME,'com.harbor.preview':'isolated'}},'Mounts':[{'Type':'bind','Destination':'/app/data','Source':'/opt/product-development/harbor-local-gateway/data'}]}]:
   pg,api,calls,state,events=self.composition(existing={preview.NAME:changed})
   with self.assertRaises(ValueError):preview.deploy(IMAGE,CONFIG,pg,api)
   pg.stop_confirmed.assert_not_called();self.assertEqual(calls,[])
 def test_preflight_failure_changes_no_preview_and_failed_worker_keeps_isolated_gateway(self):
  pg,api,calls,state,events=self.composition(preflight_failure=True)
  with self.assertRaises(ValueError):preview.deploy(IMAGE,CONFIG,pg,api)
  self.assertEqual(calls,[])
  pg,api,calls,state,events=self.composition(start_failure=True)
  with self.assertRaises(RuntimeError):preview.deploy(IMAGE,CONFIG,pg,api)
  self.assertIn(preview.NAME,state);self.assertFalse(any(row[0] in ('stop','rm','start','rename') for row in calls))
 def existing_pair(self,image=IMAGE,manifest=MANIFEST):
  result={}
  for target in (preview.NAME,preview.NAME+'-worker'):
   result[target]={'Id':'old-'+target,'Name':'/'+target,'Image':manifest,'Config':{'Image':image,'User':'1000:1000','Env':list(preview.GATEWAY_ENV) if target==preview.NAME else [],'Labels':{'com.aistrong.project':preview.NAME,'com.harbor.preview':'isolated'}},'HostConfig':{'NetworkMode':preview.PG_NETWORK,'CapDrop':['ALL'],'SecurityOpt':['no-new-privileges'],'PortBindings':{key:[{'HostIp':'','HostPort':port}] for key,port in {'18094/tcp':'18094','18095/tcp':'18095'}.items()} if target==preview.NAME else {}},'Mounts':[{'Type':'bind','Source':source,'Destination':dest,'RW':rw} for dest,source,rw in [('/app/data',preview.STACK+'/pg-data',True),('/app/runtime',preview.STACK+'/runtime',True),('/run/secrets/postgres-report.key',preview.STACK+'/secrets/postgres-report.key',False)]],'State':{'Running':True,'Status':'running','Health':{'Status':'healthy'}}}
  return result
 def upgrade(self,**kwargs):
  previous={'revision':'a'*40,'manifest_digest':'sha256:'+'3'*64,'config_digest':'sha256:'+'4'*64,**{key:CONFIG[key] for key in preview.PROOF_KEYS}};previous['source_digest']='5'*64
  config={**CONFIG,'previous_preview_release':previous};old_image=config['image_prefix']+':'+previous['revision'];pair=self.existing_pair(old_image,previous['manifest_digest'])
  pg,api,calls,state,events=self.composition(existing=pair,proof_overrides={old_image:{**{key:previous[key] for key in preview.PROOF_KEYS},'revision':previous['revision']}},**kwargs)
  return config,pg,api,calls,state,events
 def test_release_is_approved_only_by_root_configuration_and_compatibility_is_exact(self):
  new={**CONFIG,'approved_revision':'b'*40,'approved_manifest_digest':'sha256:'+'6'*64};image=new['image_prefix']+':'+new['approved_revision']
  self.assertEqual(preview.validate({'action':'deploy','image':image},new),image)
  with self.assertRaises(ValueError):preview.validate({'action':'deploy','image':IMAGE},new)
  config,*_=self.upgrade()
  for key,value in [('schema_digest','6'*64),('database_digest','7'*64),('device_ca_digest','8'*64),('revision','invalid'),('config_digest','invalid')]:
   with self.subTest(key=key),self.assertRaises(ValueError):preview.validate({'action':'deploy','image':IMAGE},{**config,'previous_preview_release':{**config['previous_preview_release'],key:value}})
 def test_approved_upgrade_proves_both_releases_before_any_stop_then_removes_only_preview(self):
  config,pg,api,calls,state,events=self.upgrade();result=preview.deploy(IMAGE,config,pg,api)
  self.assertFalse(result['resumed']);self.assertEqual(events.count('preflight'),2);self.assertLess(max(i for i,event in enumerate(events) if event=='preflight'),min(i for i,event in enumerate(events) if event.startswith('stop:')))
  self.assertEqual([call for call in calls if call[0]=='rm'],[('rm','old-'+preview.NAME),('rm','old-'+preview.NAME+'-worker')]);self.assertEqual({row['Config']['Image'] for row in state.values()},{IMAGE})
  self.assertFalse(any(call[0] in ('pull','load','start','rename') for call in calls));pg.verify_started_composition.assert_called_once()
 def test_unknown_partial_mixed_or_modified_old_preview_is_retained_without_stopping(self):
  for change in ['unapproved','partial','mixed','extra_mount','changed_secret','ports','environment','shutdown']:
   config,pg,api,calls,state,events=self.upgrade()
   if change=='unapproved':config.pop('previous_preview_release')
   elif change=='partial':state.pop(preview.NAME+'-worker')
   elif change=='mixed':state[preview.NAME+'-worker']=self.existing_pair()[preview.NAME+'-worker']
   elif change=='extra_mount':state[preview.NAME]['Mounts'].append({'Type':'bind','Source':preview.STACK+'/other','Destination':'/extra','RW':True})
   elif change=='changed_secret':state[preview.NAME]['Mounts'][-1]['Source']=preview.STACK+'/other.key'
   elif change=='ports':state[preview.NAME]['HostConfig']['PortBindings']['18094/tcp'][0]['HostPort']='8092'
   elif change=='environment':pg.rollback_environment_matches.return_value=False
   elif change=='shutdown':pg.container_shutdown.side_effect=ValueError('old shutdown contract invalid')
   with self.subTest(change=change),self.assertRaises(ValueError):preview.deploy(IMAGE,config,pg,api)
   self.assertEqual(calls,[]);pg.stop_confirmed.assert_not_called()
 def test_gateway_listen_environment_changed_missing_or_duplicate_refuses_before_stop(self):
  for key,correct,wrong in [('HARBOR_PORT','18094','8092'),('HARBOR_LISTEN_HOST','0.0.0.0','127.0.0.1')]:
   for mode in ['changed','missing','duplicate']:
    config,pg,api,calls,state,events=self.upgrade();values=state[preview.NAME]['Config']['Env'];values.remove(key+'='+correct)
    if mode=='changed':values.append(key+'='+wrong)
    elif mode=='duplicate':values.extend([key+'='+correct,key+'='+correct])
    with self.subTest(key=key,mode=mode),self.assertRaises(ValueError):preview.deploy(IMAGE,config,pg,api)
    self.assertEqual(calls,[]);pg.stop_confirmed.assert_not_called()
 def test_old_or_new_preflight_mismatch_cannot_stop_and_failed_shutdown_cannot_remove(self):
  for which in ['old','new']:
   config,pg,api,calls,state,events=self.upgrade();original=pg.image_proof
   def proof(api,image,common):return {**original(api,image,common),**({'source_digest':'9'*64} if (image==IMAGE)==(which=='new') else {})}
   pg.image_proof=proof
   with self.assertRaises(ValueError):preview.deploy(IMAGE,config,pg,api)
   self.assertEqual(calls,[]);pg.stop_confirmed.assert_not_called()
  config,pg,api,calls,state,events=self.upgrade(stop_failure=True)
  with self.assertRaises(RuntimeError):preview.deploy(IMAGE,config,pg,api)
  self.assertEqual(calls,[]);self.assertEqual(len(state),2)
 def test_changed_identity_after_confirmed_stops_prevents_all_removal(self):
  config,pg,api,calls,state,events=self.upgrade();original=pg.stop_confirmed.side_effect
  def stop(api,target,row,role,rows):
   original(api,target,row,role,rows)
   if role=='worker':state[target]={**state[target],'Id':'different-container'}
  pg.stop_confirmed.side_effect=stop
  with self.assertRaises(ValueError):preview.deploy(IMAGE,config,pg,api)
  self.assertEqual(calls,[]);self.assertEqual(len(state),2)
 def test_upgrade_worker_start_failure_preserves_new_gateway_without_rollback(self):
  config,pg,api,calls,state,events=self.upgrade(start_failure=True)
  with self.assertRaises(RuntimeError):preview.deploy(IMAGE,config,pg,api)
  self.assertEqual(set(state),{preview.NAME});self.assertEqual(state[preview.NAME]['Config']['Image'],IMAGE);self.assertEqual(sum(call[0]=='run' for call in calls),2)
  self.assertFalse(any(call[0] in ('pull','load','start','rename') for call in calls))
 def test_only_complete_current_approved_healthy_pair_is_reused(self):
  pg,api,calls,state,events=self.composition(existing=self.existing_pair());result=preview.deploy(IMAGE,CONFIG,pg,api)
  self.assertTrue(result['resumed']);self.assertEqual(calls,[]);pg.stop_confirmed.assert_not_called()
 def test_ci_entry_is_manual_independent_and_uses_dedicated_ssh_identity(self):
  text=re.split(r'\n(?=[^\s#])',(ROOT/'.gitlab-ci.yml').read_text().split('\ndeploy_gateway_preview_testing:\n',1)[1],maxsplit=1)[0]
  for expected in ['resource_group: harbor-scale-preview','when: manual','PREVIEW_DEPLOY_KEY_B64','bash ci/deploy-preview.sh']:self.assertIn(expected,text)
  rules=text.split('  rules:\n',1)[1].split('  before_script:\n',1)[0]
  self.assertIn("if: '$CI_COMMIT_BRANCH && $CI_COMMIT_BRANCH != $CI_DEFAULT_BRANCH'",rules)
  self.assertIn('job: verify_postgres_candidate',text)
  self.assertNotIn('PREVIEW_DEPLOY_KEY_B64',rules)
  self.assertIn('name: harbor-preview',text)
  self.assertIn('    - when: never',rules)
  self.assertNotIn('GATEWAY_DEPLOY_KEY_B64',text);script=(ROOT/'ci/deploy-preview.sh').read_text();self.assertIn('harbor_preview_deploy@',script);self.assertIn('StrictHostKeyChecking=yes',script);self.assertNotIn('harbor_deploy@',script)
  with tempfile.TemporaryDirectory() as directory:
   executable=Path(directory)/'ssh';trace=Path(directory)/'request';executable.write_text('#!/bin/sh\ncat > "$TRACE"\n');executable.chmod(0o700)
   for revision in [REVISION,'a92144251f90665466a9b37f31cac01b94164653']:
    image=CONFIG['image_prefix']+':'+revision
    with self.subTest(revision=revision):
     result=subprocess.run(['/bin/bash',str(ROOT/'ci/deploy-preview.sh')],env={'PATH':directory+':/usr/bin:/bin','TRACE':str(trace),'SERVICE_ORIGIN':'http://production.invalid:8092','PREVIEW_DEPLOY_HOST':'preview.invalid','PREVIEW_DEPLOY_IMAGE':image},capture_output=True,timeout=5);self.assertEqual(result.returncode,0);self.assertEqual(json.loads(trace.read_text()),{'action':'deploy','image':image});trace.unlink()
 def test_production_host_jobs_are_default_branch_only(self):
  ci=(ROOT/'.gitlab-ci.yml').read_text()
  guard="    - if: '$CI_COMMIT_BRANCH == null || $CI_COMMIT_BRANCH != $CI_DEFAULT_BRANCH'\n      when: never"
  for name in ('deploy_gateway_testing','deploy_gateway_static_testing','deploy_gateway_entry_installed_testing','prepare_gateway_image_testing','prepare_postgres_tools_image_testing'):
   with self.subTest(job=name):
    job=ci.split('\n'+name+':',1)[1].split('  rules:\n',1)[1]
    self.assertTrue(job.startswith(guard))
 def test_preview_deploy_refuses_production_host_before_ssh(self):
  with tempfile.TemporaryDirectory() as directory:
   ssh=Path(directory)/'ssh';trace=Path(directory)/'request'
   ssh.write_text('#!/bin/sh\ncat > "$TRACE"\n');ssh.chmod(0o700)
   result=subprocess.run(['/bin/bash',str(ROOT/'ci/deploy-preview.sh')],env={'PATH':directory+':/usr/bin:/bin','TRACE':str(trace),'SERVICE_ORIGIN':'http://PRODUCTION.invalid.:8092','PREVIEW_DEPLOY_HOST':'production.invalid','PREVIEW_DEPLOY_IMAGE':IMAGE},capture_output=True,timeout=5)
   self.assertNotEqual(result.returncode,0)
   self.assertIn(b'production host',result.stderr)
   self.assertFalse(trace.exists())
 def test_same_host_preview_requires_explicit_separate_origin(self):
  with tempfile.TemporaryDirectory() as directory:
   ssh=Path(directory)/'ssh';trace=Path(directory)/'request'
   ssh.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$TRACE.args"\ncat > "$TRACE"\n');ssh.chmod(0o700)
   env={'PATH':directory+':/usr/bin:/bin','TRACE':str(trace),'SERVICE_ORIGIN':'http://production.invalid:8092',
        'PREVIEW_DEPLOY_HOST':'production.invalid','PREVIEW_DEPLOY_IMAGE':IMAGE}
   cmd=['/bin/bash',str(ROOT/'ci/deploy-preview.sh')]
   for origin,production_port in [
    ('http://production.invalid:8092',8092),('http://production.invalid:18095',8092),
    ('http://other.invalid:18094',8092),('http://production.invalid:18094/a',8092),
    ('http://production.invalid:18094',18094),('http://production.invalid:18094',18095)
   ]:
    with self.subTest(origin=origin,production_port=production_port):
     run=subprocess.run(cmd,env={**env,'PREVIEW_DEPLOY_ORIGIN':origin,'SERVICE_ORIGIN':f'http://production.invalid:{production_port}'},capture_output=True,timeout=5)
     self.assertNotEqual(run.returncode,0)
     self.assertFalse(trace.exists())
   run=subprocess.run(cmd,env={**env,'PREVIEW_DEPLOY_ORIGIN':'http://production.invalid:18094'},capture_output=True,timeout=5)
   self.assertEqual(run.returncode,0,run.stderr)
   self.assertEqual(json.loads(trace.read_text()),{'action':'deploy','image':IMAGE})
   args=Path(str(trace)+'.args').read_text().splitlines()
   self.assertIn('StrictHostKeyChecking=yes',args)
   self.assertEqual(args[-1],'harbor_preview_deploy@production.invalid')
 def test_preview_requires_non_default_branch_and_exact_revision(self):
  with tempfile.TemporaryDirectory() as directory:
   ssh=Path(directory)/'ssh';trace=Path(directory)/'request'
   ssh.write_text('#!/bin/sh\ncat > "$TRACE"\n');ssh.chmod(0o700)
   env={'PATH':directory+':/usr/bin:/bin','TRACE':str(trace),'SERVICE_ORIGIN':'http://production.invalid:8092',
        'PREVIEW_DEPLOY_HOST':'preview.invalid','PREVIEW_DEPLOY_IMAGE':IMAGE,'CI':'true','CI_DEFAULT_BRANCH':'main','CI_COMMIT_BRANCH':'feature/preview','CI_COMMIT_SHA':'b'*40}
   cmd=['/bin/bash',str(ROOT/'ci/deploy-preview.sh')]
   self.assertNotEqual(subprocess.run(cmd,env=env,capture_output=True,timeout=5).returncode,0)
   self.assertFalse(trace.exists())
   env['CI_COMMIT_SHA']=REVISION
   for branch in ('main',''):
    with self.subTest(branch=branch):
     env['CI_COMMIT_BRANCH']=branch
     self.assertNotEqual(subprocess.run(cmd,env=env,capture_output=True,timeout=5).returncode,0)
     self.assertFalse(trace.exists())
   env['CI_COMMIT_BRANCH']='feature/preview'
   self.assertEqual(subprocess.run(cmd,env=env,capture_output=True,timeout=5).returncode,0)
   self.assertEqual(json.loads(trace.read_text())['image'],IMAGE)
 def test_ci_entry_rejects_short_tags_json_and_command_characters_before_ssh(self):
  with tempfile.TemporaryDirectory() as directory:
   executable=Path(directory)/'ssh';trace=Path(directory)/'request';escaped=Path(directory)/'escaped';executable.write_text('#!/bin/sh\ncat > "$TRACE"\n');executable.chmod(0o700)
   invalid=[CONFIG['image_prefix']+':latest',CONFIG['image_prefix']+':'+'a'*39,IMAGE+'a',CONFIG['image_prefix']+'":'+REVISION,IMAGE+'\n{}',IMAGE+';touch '+str(escaped),CONFIG['image_prefix']+':$(touch '+str(escaped)+')'+REVISION,CONFIG['image_prefix']+'\\:'+REVISION]
   for image in invalid:
    with self.subTest(image=image):
     result=subprocess.run(['/bin/bash',str(ROOT/'ci/deploy-preview.sh')],env={'PATH':directory+':/usr/bin:/bin','TRACE':str(trace),'SERVICE_ORIGIN':'http://production.invalid:8092','PREVIEW_DEPLOY_HOST':'preview.invalid','PREVIEW_DEPLOY_IMAGE':image},capture_output=True,timeout=5);self.assertNotEqual(result.returncode,0);self.assertFalse(trace.exists());self.assertFalse(escaped.exists())
