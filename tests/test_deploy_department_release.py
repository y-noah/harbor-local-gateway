import importlib.util,unittest,types
from pathlib import Path
from unittest.mock import Mock,patch
spec=importlib.util.spec_from_file_location('department_release',Path(__file__).parents[1]/'ci/postgres-department-release.py');release=importlib.util.module_from_spec(spec);spec.loader.exec_module(release)

class DepartmentReleaseTests(unittest.TestCase):
 def test_timeout_reads_only_the_original_successfully_exited_plan(self):
  cid='a'*64;image='sha256:'+'b'*64;name='harbor-department-release-synthetic'
  row={'Id':cid,'Name':'/'+name,'Image':image,'Config':{'Labels':{'com.harbor.maintenance':name}},'Path':'node','Args':['/app/postgres-department-release.mjs','plan'],'State':{'Status':'exited','Running':False,'Pid':0,'ExitCode':0,'OOMKilled':False,'FinishedAt':'2026-11-23T10:00:00Z'}}
  api={'inspect_container':lambda _:row}
  receipt=types.SimpleNamespace(returncode=0,stdout=b'{"action":"plan"}',stderr=b'')
  with patch.object(release.subprocess,'run',return_value=receipt) as run:
   self.assertIs(release.completed_plan_output(api,cid,name,image),receipt)
   run.assert_called_once_with(['/usr/bin/docker','logs',cid],capture_output=True,timeout=5)
   run.reset_mock()
   for field,value in [('Id','c'*64),('Image','other'),('Name','/other'),('Args',['/app/postgres-department-release.mjs','install']),('State',{**row['State'],'Running':True}),('State',{**row['State'],'ExitCode':1}),('State',{**row['State'],'OOMKilled':True})]:
    with self.subTest(field=field),patch.dict(row,{field:value}):self.assertIsNone(release.completed_plan_output(api,cid,name,image))
   run.assert_not_called()
  for bad in [types.SimpleNamespace(returncode=0,stdout=b'x'*131073,stderr=b''),types.SimpleNamespace(returncode=0,stdout=b'{}',stderr=b'error')]:
   with patch.object(release.subprocess,'run',return_value=bad):self.assertIsNone(release.completed_plan_output(api,cid,name,image))
 def test_install_budget_defaults_and_explicit_boundaries(self):
  self.assertEqual(release.install_timeout_seconds({}),75)
  for value in [75,180,300]:self.assertEqual(release.install_timeout_seconds({'postgres_department_install_timeout_seconds':value}),value)
  for value in [None,False,True,74,301,75.0,'300',{},[]]:
   with self.subTest(value=value):
    with self.assertRaisesRegex(RuntimeError,'install_budget_configuration'):release.install_timeout_seconds({'postgres_department_install_timeout_seconds':value})
  with self.assertRaisesRegex(RuntimeError,'install_budget_configuration'):release.install_timeout_seconds(None)
 def test_invalid_root_budget_fails_in_constructor_before_image_or_transport(self):
  entry=types.SimpleNamespace(private_json=Mock(return_value={'postgres_department_install_timeout_seconds':'300'}));inspect=Mock()
  proof={'department_isolation_contract':release.CONTRACT,'department_isolation_installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False}
  with patch.object(release.transport,'owner_transport') as transport:
   with self.assertRaisesRegex(RuntimeError,'install_budget_configuration'):
    release.DepartmentRelease(api={'inspect_image':inspect},entry=entry,ticket={'activateDepartmentIsolation':True,'postgres_department_install_timeout_seconds':300},active={},gateway={},worker={},image='synthetic',proof=proof,record={},path=None,source_proofs=[proof,proof])
  entry.private_json.assert_called_once_with(Path('/etc/harbor-gateway-deploy.json'));inspect.assert_not_called();transport.assert_not_called()
 def test_plan_with_lost_attach_ack_uses_same_receipt_without_a_second_start(self):
  value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id='sha256:'+'b'*64
  value.connection={};value.record={};value.save=Mock();name='harbor-department-release-synthetic';cid='a'*64
  row={'Id':cid,'Name':'/'+name,'Path':'node','Args':['/app/postgres-department-release.mjs','plan'],'Image':value.image_id,'Config':{'User':'node','Labels':{'com.harbor.maintenance':name}},'HostConfig':{'ReadonlyRootfs':True,'NetworkMode':'host'},'Mounts':[],'State':{'Running':False,'Pid':0,'Status':'created'}}
  operations=[];available=[True]
  value.api={'inspect_image':lambda _: {'Id':value.image_id},'inspect_container':lambda _:row if available[0] else None}
  def command(args,**kwargs):
   operations.append(args[1])
   if args[1]=='create':return types.SimpleNamespace(returncode=0,stdout=cid.encode())
   if args[1]=='start':
    row['State'].update(Status='exited',OOMKilled=False,ExitCode=0,FinishedAt='2026-11-23T10:00:00Z')
    raise release.subprocess.TimeoutExpired('synthetic lost acknowledgement',75)
   if args[1]=='logs':return types.SimpleNamespace(returncode=0,stdout=b'{"action":"plan","verified":true}',stderr=b'')
   if args[1]=='rm':available[0]=False;return types.SimpleNamespace(returncode=0)
   self.fail('unexpected subprocess')
  with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
   self.assertEqual(value.command('plan',{}),{'action':'plan','verified':True})
  self.assertEqual(operations,['create','start','logs','rm'])
  self.assertTrue(value.record['departmentIsolation']['maintenance']['processExitConfirmed'])
 def test_only_install_uses_protected_long_budget(self):
  for action,expected in [('install',300),('status',75),('plan',75)]:
   value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id='sha256:'+'b'*64;value.connection={};value.record={};value.save=Mock();value.install_timeout_seconds=300;cid='a'*64;observed=[]
   row={'Id':cid,'Image':value.image_id,'Config':{'Labels':{'com.harbor.maintenance':'harbor-department-release-synthetic'},'User':'node'},'HostConfig':{'ReadonlyRootfs':True,'NetworkMode':'host'},'Mounts':[],'State':{'Running':False,'Pid':0,'Status':'exited'}}
   inspections=iter([row,row,None]);value.api={'inspect_image':lambda _: {'Id':value.image_id},'inspect_container':lambda _:next(inspections),'postgres_preflight_timeout_seconds':180}
   def command(args,**kwargs):
    if args[1]=='create':self.assertEqual(kwargs['timeout'],180);return types.SimpleNamespace(returncode=0,stdout=cid.encode(),stderr=b'')
    if args[1]=='start':observed.append(kwargs['timeout']);return types.SimpleNamespace(returncode=0,stdout=__import__('json').dumps({'action':action}).encode(),stderr=b'')
    return types.SimpleNamespace(returncode=0,stdout=b'',stderr=b'')
   with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):self.assertEqual(value.command(action,{}),{'action':action})
   self.assertEqual(observed,[expected]);self.assertFalse(value.maintenance_unconfirmed)

 def prepared(self,activate=False,installed=False):
  value=object.__new__(release.DepartmentRelease);value.activate=activate;value.plan={'binding':{'synthetic':True},'installed':installed};value.source_contracts=[release.CONTRACT]*2;value.source_quota_contracts=[release.QUOTA_CONTRACT]*2;value.quota_supported=True;value.record={'departmentIsolation':{}};value.api={'NAME':'harbor','inspect_container':lambda name:None};value.check_active=Mock();value.check_sources=Mock();value.save=Mock();value.uncertain=False;value.install_attempted=True;value.receipt=None;value.command=Mock(return_value={'contract':release.CONTRACT,'installed':installed,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':installed});return value
 def test_native_conversion_records_current_receipt_before_returning(self):
  value=self.prepared(installed=True);value.native_digest='a'*64
  value.record['companyNativeOwnership']={'state':'planned','digest':value.native_digest}
  applied={'action':'native-apply','state':'converted','digest':value.native_digest}
  status={'action':'native-status','state':'converted','digest':value.native_digest}
  value.command=Mock(side_effect=[applied,status])
  value.convert_native_accounts()
  self.assertFalse(value.uncertain)
  self.assertTrue(value.native_install_attempted)
  self.assertEqual(value.record['companyNativeOwnership']['state'],'converted')
  self.assertEqual([call.args[0] for call in value.command.call_args_list],['native-apply','native-status'])
  self.assertTrue(all(call.args[1]['expectedDigest']==value.native_digest for call in value.command.call_args_list))

 def test_native_conversion_unknown_status_remains_gated(self):
  for maintenance_running in [False,True]:
   value=self.prepared(installed=True);value.native_digest='a'*64;value.maintenance_unconfirmed=maintenance_running
   value.record['companyNativeOwnership']={'state':'planned','digest':value.native_digest}
   value.command=Mock(side_effect=[RuntimeError('apply result lost'),RuntimeError('proof unavailable')])
   with self.assertRaises(RuntimeError):value.convert_native_accounts()
   self.assertTrue(value.uncertain)
   self.assertEqual(value.record['companyNativeOwnership']['state'],'planned')
   self.assertEqual(value.command.call_count,1 if maintenance_running else 2)

 def test_native_conversion_lost_ack_recognizes_committed_result_for_compatible_recovery(self):
  value=self.prepared(installed=True);value.native_digest='a'*64
  value.record['companyNativeOwnership']={'state':'planned','digest':value.native_digest}
  value.command=Mock(side_effect=[RuntimeError('apply result lost'),{'state':'converted','digest':value.native_digest}])
  with self.assertRaisesRegex(RuntimeError,'apply result lost'):value.convert_native_accounts()
  self.assertFalse(value.uncertain)
  self.assertEqual(value.record['companyNativeOwnership']['state'],'converted')

 def test_command_nonzero_reports_only_validated_stderr_code_and_still_cleans_container(self):
  cases=[(b'{"ok":false,"code":"42501"}','_42501'),(b'{"ok":false,"code":"department_release_runtime_not_drained"}','_department_release_runtime_not_drained'),(b'raw SQL and credentials',''),(b'{"ok":false,"code":"permission denied: SELECT secret"}',''),(b'{"ok":true,"code":"42501"}',''),(b'{"ok":false,"code":"42501","sql":"secret"}',''),(b'{"ok":false,"code":123}',''),(b'\xff','')]
  for stderr,suffix in cases:
   with self.subTest(stderr=stderr):
    value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id='sha256:'+'b'*64;value.connection={};value.record={};value.save=Mock();removed=[];cid='a'*64
    row={'Id':cid,'Image':value.image_id,'Config':{'Labels':{'com.harbor.maintenance':'harbor-department-release-synthetic'},'User':'node'},'HostConfig':{'ReadonlyRootfs':True,'NetworkMode':'host'},'Mounts':[],'State':{'Running':False,'Pid':0,'Status':'exited'}}
    value.api={'inspect_image':lambda image:{'Id':value.image_id},'inspect_container':lambda name:None if removed else row}
    def command(args,**kwargs):
     if args[1]=='create':return types.SimpleNamespace(returncode=0,stdout=(cid+'\n').encode())
     if args[1]=='start':return types.SimpleNamespace(returncode=1,stdout=b'',stderr=stderr)
     self.assertEqual(args[1], 'rm');self.assertNotIn('--force',args);removed.append(args[-1]);return types.SimpleNamespace(returncode=0)
    with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
     with self.assertRaises(RuntimeError) as failure:value.command('install',{})
    self.assertEqual(str(failure.exception),'department_release_maintenance_install_failed'+suffix);self.assertEqual(removed,[cid])
    self.assertEqual(value.record['departmentIsolation']['maintenance'].get('sqlstate'),'42501' if suffix=='_42501' else None)
 def test_install_attach_timeout_confirms_exit_before_removing_task(self):
  value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id='sha256:'+'b'*64;value.connection={};value.record={};value.save=Mock();cid='a'*64;removed=[];operations=[]
  row={'Id':cid,'Image':value.image_id,'Config':{'Labels':{'com.harbor.maintenance':'harbor-department-release-synthetic'},'User':'node'},'HostConfig':{'ReadonlyRootfs':True,'NetworkMode':'host'},'Mounts':[],'State':{'Running':True,'Pid':123,'Status':'running'}}
  value.api={'inspect_image':lambda image:{'Id':value.image_id},'inspect_container':lambda name:None if removed else row}
  def command(args,**kwargs):
   operations.append(args[1])
   if args[1]=='create':return types.SimpleNamespace(returncode=0,stdout=(cid+'\n').encode())
   if args[1]=='start':raise release.subprocess.TimeoutExpired('synthetic attach',75)
   if args[1]=='kill':self.assertEqual(args[2:],["--signal=SIGTERM",cid]);return types.SimpleNamespace(returncode=0)
   if args[1]=='wait':row['State']={'Running':False,'Pid':0,'Status':'exited'};return types.SimpleNamespace(returncode=0)
   self.assertEqual(args[1:3],['rm',cid]);self.assertFalse(row['State']['Running']);removed.append(cid);return types.SimpleNamespace(returncode=0)
  with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
   with self.assertRaises(release.subprocess.TimeoutExpired):value.command('install',{})
  self.assertEqual(operations,['create','start','kill','wait','rm']);self.assertFalse(value.maintenance_unconfirmed);self.assertTrue(value.record['departmentIsolation']['maintenance']['processExitConfirmed'])
  self.assertEqual(value.record['departmentIsolation']['maintenance']['timeoutStage'],'container-execution')
  self.assertEqual(value.record['departmentIsolation']['maintenance']['timeoutSeconds'],75)
 def test_audit_failure_cannot_skip_confirmed_task_cleanup(self):
  for attach_timeout in (False,True):
   for failed_write in (1,2):
    with self.subTest(attach_timeout=attach_timeout,failed_write=failed_write):
     value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.connection={};value.record={}
     row=self.unstarted();cid=row['Id'];value.image_id=row['Image'];operations=[];removed=[]
     value.api={'inspect_image':lambda _: {'Id':value.image_id},'inspect_container':lambda _:None if removed else row}
     audit=OSError('synthetic audit write failed')
     value.save=Mock(side_effect=[audit,None] if failed_write==1 else [None,audit])
     def command(args,**kwargs):
      op=args[1];operations.append(op)
      if op=='create':return types.SimpleNamespace(returncode=0,stdout=cid.encode(),stderr=b'')
      if op=='start':
       if attach_timeout:
        row['State']={'Running':True,'Pid':321,'Status':'running'}
        raise release.subprocess.TimeoutExpired('synthetic attach',75)
       row['State']={'Running':False,'Pid':0,'Status':'exited'}
       return types.SimpleNamespace(returncode=0,stdout=b'{"action":"plan"}',stderr=b'')
      if op=='wait':row['State']={'Running':False,'Pid':0,'Status':'exited'}
      if op=='rm':self.assertEqual(row['State']['Status'],'exited');removed.append(cid)
      return types.SimpleNamespace(returncode=0)
     with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
      with self.assertRaises(release.subprocess.TimeoutExpired if attach_timeout else RuntimeError) as failure:value.command('plan',{})
     self.assertIs(failure.exception.__cause__,audit)
     self.assertEqual(operations,['create','start']+(['kill','wait'] if attach_timeout else [])+['rm'])
     self.assertEqual(value.save.call_count,2);self.assertFalse(value.maintenance_unconfirmed)
 def test_exit_wait_failure_preserves_task_and_blocks_new_status_process(self):
  value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id='sha256:'+'b'*64;value.connection={};value.record={};value.save=Mock();cid='a'*64;operations=[]
  row={'Id':cid,'Image':value.image_id,'Config':{'Labels':{'com.harbor.maintenance':'harbor-department-release-synthetic'},'User':'node'},'HostConfig':{'ReadonlyRootfs':True,'NetworkMode':'host'},'Mounts':[],'State':{'Running':True,'Pid':123,'Status':'running'}}
  value.api={'inspect_image':lambda image:{'Id':value.image_id},'inspect_container':lambda name:row}
  def command(args,**kwargs):
   operations.append(args[1])
   if args[1]=='create':return types.SimpleNamespace(returncode=0,stdout=(cid+'\n').encode())
   if args[1] in ['start','wait']:raise release.subprocess.TimeoutExpired('synthetic '+args[1],kwargs['timeout'])
   self.assertEqual(args[1],'kill');return types.SimpleNamespace(returncode=0)
  with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
   with self.assertRaises(release.subprocess.TimeoutExpired):value.command('install',{})
   with self.assertRaisesRegex(RuntimeError,'maintenance_process_unconfirmed'):value.confirmed_status()
  self.assertEqual(operations,['create','start','kill','wait']);self.assertTrue(value.maintenance_unconfirmed);self.assertFalse(value.record['departmentIsolation']['maintenance']['processExitConfirmed'])
 def unstarted(self):
  image='sha256:'+'b'*64
  return {'Id':'a'*64,'Name':'/harbor-department-release-synthetic','Image':image,'Config':{'Image':image,'Labels':{'com.harbor.maintenance':'harbor-department-release-synthetic'},'User':'node','Entrypoint':['node'],'Cmd':['/app/postgres-department-release.mjs','plan']},'HostConfig':{'ReadonlyRootfs':True,'NetworkMode':'host','CapDrop':['ALL'],'SecurityOpt':['no-new-privileges'],'PidsLimit':64,'Memory':536870912,'NanoCpus':500000000,'Tmpfs':{'/tmp':'rw,noexec,nosuid,size=16m'}},'Mounts':[],'State':{'Running':False,'Pid':0,'Status':'created','StartedAt':'0001-01-01T00:00:00Z'}}
 def test_create_ack_timeout_resumes_exact_unstarted_task_or_cleans_before_start_failure(self):
  for before_start_failure in [False,True]:
   with self.subTest(before_start_failure=before_start_failure):
    row=self.unstarted();cid=row['Id'];value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id=row['Image'];value.connection={'oversized':'x'*131072} if before_start_failure else {};value.record={};value.save=Mock();operations=[];removed=[]
    value.api={'inspect_image':lambda _: {'Id':value.image_id},'inspect_container':lambda _:None if removed else row}
    def command(args,**kwargs):
     operations.append(args[1])
     if args[1]=='create':raise release.subprocess.TimeoutExpired('synthetic create',30)
     if args[1]=='start':
      self.assertEqual(args[-1],cid);self.assertEqual(kwargs['timeout'],75);row['State']={'Running':False,'Pid':0,'Status':'exited'};return types.SimpleNamespace(returncode=0,stdout=b'{"action":"plan"}',stderr=b'')
     self.assertEqual(args[1:],['rm',cid]);removed.append(cid);return types.SimpleNamespace(returncode=0)
    with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
     if before_start_failure:
      with self.assertRaisesRegex(RuntimeError,'maintenance_input_budget'):value.command('plan',{})
     else:self.assertEqual(value.command('plan',{}),{'action':'plan'})
    self.assertEqual(operations,['create','rm'] if before_start_failure else ['create','start','rm']);self.assertFalse(value.maintenance_unconfirmed);self.assertTrue(value.record['departmentIsolation']['maintenance']['processExitConfirmed'])
 def test_create_ack_timeout_preserves_absent_changed_or_started_task(self):
  import copy
  baseline=self.unstarted()
  cases=[None]
  for path,replacement in [(('Id',),'invalid'),(('Name',),'/other'),(('Image',),'sha256:'+'c'*64),(('Config','Image'),'other'),(('Config','Labels','com.harbor.maintenance'),'other'),(('Config','Cmd'),['/app/postgres-department-release.mjs','install']),(('Config','Entrypoint'),['other']),(('Config','User'),'root'),(('HostConfig','ReadonlyRootfs'),False),(('HostConfig','NetworkMode'),'other'),(('HostConfig','CapDrop'),[]),(('HostConfig','SecurityOpt'),[]),(('HostConfig','PidsLimit'),0),(('HostConfig','Memory'),0),(('HostConfig','NanoCpus'),0),(('HostConfig','Tmpfs'),{}),(('Mounts',),[{'Type':'bind','Destination':'/tmp'}]),(('State','StartedAt'),'2026-11-17T00:00:00Z'),(('State','OOMKilled'),True),(('State',),{'Running':True,'Pid':123,'Status':'running'}),(('State',),{'Running':False,'Pid':0,'Status':'exited'})]:
   row=copy.deepcopy(baseline);target=row
   for key in path[:-1]:target=target[key]
   target[path[-1]]=replacement;cases.append(row)
  for row in cases:
   with self.subTest(row=row):
    value=object.__new__(release.DepartmentRelease);value.image='synthetic';value.image_id=baseline['Image'];value.record={};value.save=Mock();operations=[]
    value.api={'inspect_image':lambda _: {'Id':value.image_id},'inspect_container':lambda _:row}
    def command(args,**kwargs):
     operations.append(args[1]);self.assertEqual(args[1],'create');raise release.subprocess.TimeoutExpired('synthetic create',30)
    with patch.object(release.uuid,'uuid4',return_value=types.SimpleNamespace(hex='synthetic')),patch.object(release.subprocess,'run',side_effect=command):
     with self.assertRaises((RuntimeError,release.subprocess.TimeoutExpired)):value.command('plan',{})
     with self.assertRaisesRegex(RuntimeError,'maintenance_process_unconfirmed'):value.confirmed_status()
    self.assertEqual(operations,['create']);self.assertTrue(value.maintenance_unconfirmed)
 def test_unconfirmed_process_never_starts_outcome_query(self):
  value=self.prepared(activate=True);value.maintenance_unconfirmed=True
  with self.assertRaisesRegex(RuntimeError,'maintenance_process_unconfirmed'):value.confirmed_status()
  value.command.assert_not_called()
 def test_install_lost_transport_waits_only_for_known_transaction_lock_then_checks_marker(self):
  value=self.prepared(activate=True);busy=RuntimeError('department_release_maintenance_status_failed_55P03');busy.maintenance_code='55P03'
  absent={'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False}
  value.command.side_effect=[absent,TimeoutError(),busy,absent]
  with patch.object(release.time,'sleep') as sleep:
   with self.assertRaises(TimeoutError):value.install()
  self.assertEqual([c.args[0] for c in value.command.call_args_list],['status','install','status','status']);sleep.assert_called_once_with(0.5);self.assertFalse(value.uncertain);self.assertTrue(value.record['departmentIsolation']['transactionEndConfirmed']);self.assertEqual(value.record['departmentIsolation']['state'],'not-installed')
 def test_install_transaction_lock_timeout_keeps_unknown_and_blocks_source_rollback(self):
  value=self.prepared(activate=True);busy=RuntimeError('busy');busy.maintenance_code='55P03';absent={'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False}
  value.command.side_effect=[absent,TimeoutError(),busy]
  with patch.object(release.time,'monotonic',side_effect=[0,76]):
   with self.assertRaisesRegex(RuntimeError,'transaction_end_unconfirmed'):value.install()
  self.assertTrue(value.uncertain)
  with self.assertRaisesRegex(RuntimeError,'install_outcome_unknown'):value.rollback_guard()
 def test_explicit_activation_rejects_old_sources_before_owner_access(self):
  for installed,activate in [(False,True),(True,False)]:
   with patch.object(release.transport,'owner_transport') as transport:
    with self.assertRaisesRegex(RuntimeError,'bridge_release_required'):
     release.DepartmentRelease(api={},entry=None,ticket={'activateDepartmentIsolation':activate},active={},gateway={},worker={},image='synthetic',proof={'department_isolation_contract':release.CONTRACT,'department_isolation_installed':installed},record={},path=None,source_proofs=[{},{}])
    transport.assert_not_called()
 def test_nonboolean_activation_rejected(self):
  with self.assertRaisesRegex(RuntimeError,'activation_flag'):
   release.DepartmentRelease(api={},entry=None,ticket={'activateDepartmentIsolation':'true'},active={},gateway={},worker={},image='synthetic',proof={'department_isolation_contract':release.CONTRACT,'department_isolation_installed':False},record={},path=None,source_proofs=[{},{}])
 def test_bridge_default_does_not_install(self):
  value=self.prepared();value.install();self.assertEqual([call.args[0] for call in value.command.call_args_list],['status']);self.assertEqual(value.record['departmentIsolation']['state'],'bridge-only');value.check_sources.assert_called_with(stopped=True)
 def test_installed_upgrade_only_verifies(self):
  value=self.prepared(installed=True);value.install();self.assertEqual([call.args[0] for call in value.command.call_args_list],['status']);self.assertEqual(value.record['departmentIsolation']['state'],'verified')
 def test_activation_after_stops_and_before_candidate(self):
  value=self.prepared(activate=True);value.command.side_effect=[{'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False},{'contract':release.CONTRACT,'installed':True,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':True}];value.install();self.assertEqual([call.args[0] for call in value.command.call_args_list],['status','install']);self.assertTrue(value.receipt['installed']);self.assertFalse(value.uncertain)
  value=self.prepared(activate=True);value.api['inspect_container']=lambda name:{'id':'candidate'}
  with self.assertRaisesRegex(RuntimeError,'candidate_started_before_install'):value.install()
  value.command.assert_not_called()
 def test_unknown_commit_never_permits_blind_rollback(self):
  value=self.prepared(activate=True);value.command.side_effect=[{'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False},TimeoutError(),TimeoutError()]
  with self.assertRaises(TimeoutError):value.install()
  self.assertTrue(value.uncertain)
 def test_lost_ack_recovers_installed_marker_and_preserves_failure(self):
  value=self.prepared(activate=True);value.command.side_effect=[{'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False},TimeoutError(),{'contract':release.CONTRACT,'installed':True,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':True}]
  with self.assertRaises(TimeoutError):value.install()
  self.assertFalse(value.uncertain);self.assertTrue(value.receipt['installed'])
 def test_rollback_never_removes_marker_and_blocks_unsupported_source(self):
  value=self.prepared(installed=True);value.rollback_guard();self.assertEqual([call.args[0] for call in value.command.call_args_list],['status']);self.assertEqual(value.record['departmentIsolation']['rollback'],'compatible-source')
  value=self.prepared(installed=True);value.source_contracts=[None,release.CONTRACT]
  with self.assertRaisesRegex(RuntimeError,'rollback_source_unsupported'):value.rollback_guard()
 def test_partial_source_rename_before_install_can_restore_without_ddl(self):
  value=self.prepared();value.install_attempted=False
  row=lambda name:{'Id':name*64,'Image':'synthetic','Config':{},'HostConfig':{},'State':{'Running':False,'Status':'exited','Pid':0,'FinishedAt':'synthetic'}}
  gateway,worker=row('a'),row('b');value.sources=[release.transport.generation(gateway),release.transport.generation(worker)]
  state={'harbor-previous':gateway,'harbor-worker':worker};value.api['inspect_container']=state.get;value.rollback_guard()
  self.assertEqual([call.args[0] for call in value.command.call_args_list],['status']);value.check_sources.assert_not_called()
  state['harbor']={'Id':'c'*64,'Image':'candidate','Config':{},'HostConfig':{}}
  with self.assertRaisesRegex(RuntimeError,'source_generation_changed'):value.rollback_guard()
 def test_unknown_outcome_blocks_rollback_guard(self):
  value=self.prepared();value.uncertain=True
  with self.assertRaisesRegex(RuntimeError,'install_outcome_unknown'):value.rollback_guard()
  value.command.assert_not_called()
 def test_marker_drift_blocks_activation(self):
  value=self.prepared(activate=True);value.command.return_value={'contract':release.CONTRACT,'installed':True,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':True}
  with self.assertRaisesRegex(RuntimeError,'marker_state_changed'):value.install()
  self.assertEqual([call.args[0] for call in value.command.call_args_list],['status'])


 def test_installed_quota_with_legacy_source_blocks_rollback_even_before_department_activation(self):
  value=self.prepared();value.source_quota_contracts=[None,release.QUOTA_CONTRACT];value.command.return_value={'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':True}
  with self.assertRaisesRegex(RuntimeError,'quota_rollback_source_unsupported'):value.rollback_guard()
 def test_partial_install_cannot_claim_department_complete_without_quota(self):
  value=self.prepared(activate=True);value.command.side_effect=[{'contract':release.CONTRACT,'installed':False,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False},{'contract':release.CONTRACT,'installed':True,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False},{'contract':release.CONTRACT,'installed':True,'quota_subject_contract':release.QUOTA_CONTRACT,'quota_subject_installed':False}]
  with self.assertRaisesRegex(RuntimeError,'quota_required_for_department'):value.install()
  self.assertTrue(value.uncertain)

if __name__=='__main__':unittest.main()
