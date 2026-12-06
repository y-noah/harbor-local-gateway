import copy,json,tempfile,unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock,patch
import test_postgres_runtime_upgrade as base
u=base.upgrade

class CandidateRecoveryTests(unittest.TestCase):
 def setUp(self):
  self.stack=ExitStack();self.addCleanup(self.stack.close);self.root=Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
  self.t=base.ticket();self.rid=self.t['deploymentId'];self.g=base.target(self.t);self.w=base.target(self.t,'worker')
  for row in [self.g,self.w]:row['State'].update(Status='running',ExitCode=0)
  self.record={'contract':u.CONTRACT,'ticket':self.t,'ticketDigest':u.digest(self.t),'phase':'stop-unknown','gate':{'owned':True}}
  self.data={str(self.root/self.rid/'release.json'):self.record,str(self.root/'ticket'):self.t,str(self.root/'active'):base.active(),str(self.root/'runners'/self.rid/'process.json'):{'deploymentId':self.rid,'pid':1234,'startTicks':'11'}}
  self.rows={base.NAME:self.g,base.NAME+'-worker':self.w}
  for key in ['containerId','workerId']:
   identifier=self.t['from'][key];self.rows[identifier]={'Id':identifier,'State':{'Running':False,'Status':'exited','ExitCode':0}}
  self.events=[]
  def read(p):return copy.deepcopy(self.data[str(p)])
  def save(p,value):self.events.append(('save',value.get('stage',value.get('phase'))));self.data[str(p)]=copy.deepcopy(value)
  self.control={'slot':'candidate','phase':'drained','epoch':7,'inflight':0}
  self.entry=SimpleNamespace(ACTIVE=self.root/'active',private_json=read,save_json=save,process_ticks=Mock(side_effect=ProcessLookupError),execute=Mock(return_value=json.dumps({'nftables':[{'table':{'name':u.GATE}}]})),entry_state=Mock(side_effect=lambda *a:self.control),prepare_active_network=Mock(),restore_active=Mock())
  def docker(*args,**kwargs):
   self.events.append(args)
   if args[0]=='kill':self.w['State'].update(Running=False,Status='exited',ExitCode=0)
   if args[0]=='start':
    row=next(r for r in [self.g,self.w] if r['Id']==args[1]);row['State'].update(Running=True,Status='running',Health={'Status':'healthy'})
   return SimpleNamespace(returncode=0,stdout='')
  self.api={'NAME':base.NAME,'inspect_container':lambda name:copy.deepcopy(self.rows.get(name)),'docker':docker}
  self.pg=SimpleNamespace(gateway_startup_timeout_seconds=base.pg.gateway_startup_timeout_seconds,shutdown_configuration=base.pg.shutdown_configuration,verify_started_composition=Mock())
  self.publish=Mock(side_effect=lambda *a:self.events.append(('publish',)))
  self.remove=Mock(side_effect=lambda *a:self.events.append(('remove-gate',)))
  for name,value in [('RELEASES',self.root),('TICKET',self.root/'ticket'),('private_json',read),('verify_installed_tools',Mock()),('check_storage',Mock()),('gate_snapshot',Mock(return_value={'owned':True})),('load',Mock(return_value=self.pg)),('publish',self.publish),('gate_remove',self.remove),('network_snapshot',Mock()),('finish_retired_cleanup',Mock(return_value={'state':'complete'}))]:self.stack.enter_context(patch.object(u,name,value))
 def recover(self,**kwargs):return u.recover_candidate(base.CONFIG,self.api,self.entry,self.rid,**kwargs)
 def test_ready_pair_revalidated_before_publication_and_gate_removal(self):
  result=self.recover();self.assertEqual(result['state'],'active');self.pg.verify_started_composition.assert_called_once();self.publish.assert_called_once();self.remove.assert_called_once()
  self.assertLess(self.events.index(('publish',)),self.events.index(('remove-gate',)));self.assertFalse(any(e[0] in ['kill','start'] for e in self.events))
 def test_custody_recovery_requires_exact_verified_generation_before_opening(self):
  department=base.module('test_custody_runtime','ci/postgres-department-release.py')
  self.t['companyAccountCustody']={'digest':'f'*64,'privateDepartment':'test-team','privateApi':'test-api','privateKey':'test-key','companyPercent':100}
  self.record['ticketDigest']=u.digest(self.t)
  for row in [self.g,self.w]:
   row['Config']['Labels']['com.harbor.activation-receipt']=u.digest(self.t)
   row['State']['StartedAt']='2026-11-21T01:00:00.123456789Z'
   # The containerd image store on the installed host reports the manifest ID.
   row['Image']=self.t['to']['manifestDigest']
  mixed=copy.deepcopy(self.w);mixed['Image']=self.t['to']['configDigest']
  with self.assertRaisesRegex(RuntimeError,'pair_image'):department.custody_generation(self.t,self.record,self.g,mixed)
  with self.assertRaisesRegex(RuntimeError,'candidate_generation'):department.custody_generation(self.t,self.record,self.g,{**self.w,'Image':'sha256:'+'9'*64})
  config_g={**self.g,'Image':self.t['to']['configDigest']};config_w={**self.w,'Image':self.t['to']['configDigest']}
  config_receipt=department.custody_generation(self.t,self.record,config_g,config_w)
  self.assertEqual(config_receipt['gateway']['image'],self.t['to']['configDigest'])
  path=self.root/self.rid/'release.json'
  with patch.object(u,'load',side_effect=lambda path,name:self.pg if name=='recovery_composition' else department),patch.object(department,'custody_http',return_value={'verified':True}) as http,patch.object(department,'custody_credentials',side_effect=FileNotFoundError) as password:
   for phase in ['holding','stop-unknown']:
    self.record['phase']=phase;self.record['companyAccountCustody']={'state':'preflight','digest':'f'*64}
    with self.subTest(phase=phase),self.assertRaisesRegex(RuntimeError,'install_unconfirmed'):self.recover()
   status=self.record['companyAccountCustody'];status.update(state='applied',httpPlan={'accounts':[],'policies':[]})
   with self.assertRaises(FileNotFoundError):self.recover()
   self.publish.assert_not_called();self.remove.assert_not_called();http.assert_not_called()
   password.side_effect=None;password.return_value={'password':'fixture','dedicatedToken':'test-only'}
   self.recover();http.assert_called_once();self.remove.assert_called_once()
   self.recover();http.assert_called_once()
   self.w['State']['StartedAt']='2026-11-21T01:00:01.234567890Z';password.side_effect=FileNotFoundError
   self.remove.reset_mock();self.publish.reset_mock()
   with self.assertRaises(FileNotFoundError):self.recover()
   self.publish.assert_not_called();self.remove.assert_not_called()
   self.data[str(path)].update(phase='committed',candidate={'containerId':self.g['Id']},workerId=self.w['Id'])
   active=self.data[str(self.root/'active')];active.update(image=self.t['to']['image'],approval=u.approval_binding(u.approval(self.t)),candidate={'containerId':self.g['Id'],'imageId':self.g['Image']})
   with self.assertRaises(FileNotFoundError):self.recover()
   self.entry.prepare_active_network.assert_not_called();self.remove.assert_not_called()
 def test_restart_waits_for_gateway_recovery_before_starting_worker(self):
  self.g['State'].update(Running=False,Status='exited',ExitCode=1,Health={'Status':'unhealthy'})
  def verify(*args,**kwargs):
   if kwargs.get('gateway_only'):self.assertFalse(self.w['State']['Running']);self.assertTrue(self.g['State']['Running']);self.events.append(('gateway-ready',))
   else:self.assertTrue(self.w['State']['Running'])
  self.pg.verify_started_composition.side_effect=verify
  self.recover(restart=True)
  self.assertLess(self.events.index(('kill','--signal=SIGTERM',self.w['Id'])),self.events.index(('start',self.g['Id'])))
  self.assertLess(self.events.index(('gateway-ready',)),self.events.index(('start',self.w['Id'])))
  self.assertFalse(any('SIGKILL' in str(e) or e[0]=='rm' for e in self.events))
 def test_live_or_unobservable_original_runner_cannot_be_restarted(self):
  for outcome in ['11',PermissionError('unknown')]:
   self.entry.process_ticks=Mock(side_effect=outcome) if isinstance(outcome,Exception) else Mock(return_value=outcome)
   with self.assertRaises((RuntimeError,PermissionError)):self.recover(restart=True)
   self.assertEqual(self.events,[])
 def test_foreign_candidate_and_changed_source_are_rejected_without_writes(self):
  for mutate in [lambda:self.g['Config']['Labels'].update({'com.harbor.activation-receipt':'0'*64}),lambda:self.rows[self.t['from']['containerId']]['State'].update(Running=True),lambda:self.data[str(self.root/'active')].update(image='foreign')]:
   backup=copy.deepcopy((self.g,self.rows,self.data));mutate()
   with self.assertRaises(RuntimeError):self.recover(restart=True)
   self.assertEqual(self.events,[]);self.g,self.rows,self.data=backup;self.g=self.rows[base.NAME];self.w=self.rows[base.NAME+'-worker']
 def test_missing_gate_before_publication_fails_closed(self):
  self.entry.execute.return_value=json.dumps({'nftables':[]})
  with self.assertRaisesRegex(RuntimeError,'gate is missing'):self.recover()
  self.assertEqual(self.events,[])
 def test_published_phase_cannot_republish_over_original_active(self):
  self.record['phase']='committed'
  with self.assertRaisesRegex(RuntimeError,'lost ACTIVE binding'):self.recover()
  self.assertEqual(self.events,[])
 def test_failed_readiness_never_changes_active_or_removes_gate(self):
  self.pg.verify_started_composition.side_effect=RuntimeError('not ready')
  with self.assertRaises(RuntimeError):self.recover()
  self.publish.assert_not_called();self.remove.assert_not_called();self.assertEqual(self.data[str(self.root/'active')],base.active())
 def test_completed_release_can_finish_without_restarting_or_republishing(self):
  active=self.data[str(self.root/'active')];active.update(image=self.t['to']['image'],approval=u.approval_binding(u.approval(self.t)),candidate={'containerId':self.g['Id'],'imageId':self.g['Image']})
  self.record.update(phase='complete',candidate={'containerId':self.g['Id']},workerId=self.w['Id']);self.control['phase']='active';self.entry.execute.return_value=json.dumps({'nftables':[]})
  self.recover();self.publish.assert_not_called();self.remove.assert_not_called();self.entry.restore_active.assert_called_once()
  with self.assertRaisesRegex(RuntimeError,'restart only allowed'):self.recover(restart=True)
 def test_worker_stop_timeout_never_force_kills_or_starts_gateway(self):
  self.api['docker']=Mock(return_value=SimpleNamespace(returncode=0,stdout=''));now=[0]
  with patch.object(u.time,'monotonic',side_effect=lambda:now[0]),patch.object(u.time,'sleep',side_effect=lambda n:now.__setitem__(0,now[0]+n)),self.assertRaisesRegex(RuntimeError,'stop unconfirmed'):self.recover(restart=True)
  self.api['docker'].assert_called_once_with('kill','--signal=SIGTERM',self.w['Id'],timeout=30);self.publish.assert_not_called();self.remove.assert_not_called()
 def test_unknown_start_result_keeps_gate_and_does_not_start_worker(self):
  self.g['State'].update(Running=False,Status='exited',ExitCode=1);original=self.api['docker']
  def start_timeout(*args,**kwargs):
   self.assertEqual(kwargs.get('timeout'),30)
   if args[0]=='start':raise u.subprocess.TimeoutExpired('docker start',30)
   return original(*args,**kwargs)
  self.api['docker']=start_timeout
  with self.assertRaises(u.subprocess.TimeoutExpired):self.recover(restart=True)
  self.publish.assert_not_called();self.remove.assert_not_called();self.assertFalse(self.w['State']['Running'])
 def test_inflight_old_admission_prevents_restart(self):
  self.control['inflight']=1
  with self.assertRaisesRegex(RuntimeError,'admission changed'):self.recover(restart=True)
  self.assertEqual(self.events,[])
 def test_saved_recovery_identity_cannot_be_reused_for_replacement_container(self):
  path=self.root/self.rid/'recovery.json';path.parent.mkdir();path.touch();self.data[str(path)]={'identity':{'version':1,'ticketDigest':u.digest(self.t),'gateway':'e'*64,'worker':self.w['Id']}}
  with self.assertRaisesRegex(RuntimeError,'container identity changed'):self.recover(restart=True)
  self.assertEqual(self.events,[])

if __name__=='__main__':unittest.main()
