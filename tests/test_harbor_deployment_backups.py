"""Deployment backup coordination preserves source state across interrupted observers."""
import contextlib
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from test_harbor_pg_storage_supervision import Harness,h,core

ID='00000000-0000-0000-0000-000000000001'

class Tests(unittest.TestCase):
 def fixture(self):
  f=Harness();f.host.plan={'runId':'a'*32};f.host.config={'postgres_storage_startup_guard':True}
  f.host.reload_locked_state=lambda:None;f.host.entry.process_ticks=lambda pid: '42' if pid==os.getpid() else 'different'
  f.states={name:{'LoadState':'loaded','ActiveState':'active','SubState':'running','MainPID':'9','ControlGroup':'','InvocationID':'original','ExecMainStartTimestampMonotonic':'100','ExecMainExitTimestampMonotonic':'0'} for name in core.WRITERS}
  f.states[core.WRITERS[0]].pop('MainPID');f.states[core.WRITERS[1]]['ActiveState']='activating'
  f.host.state_unit=lambda name:copy.deepcopy(f.states[name])
  f.host.upgrade.digest=lambda v:hashlib.sha256(json.dumps(v,sort_keys=True).encode()).hexdigest()
  binding=f.host.upgrade.digest(f.host.upgrade.active_identity(f.active));ticket={'from':{'activeIdentityDigest':binding},'to':{'image':'next'}}
  f.host.upgrade.TICKET='TICKET';f.host.upgrade.private_json=lambda _:ticket;f.host.upgrade.validate_ticket=lambda v,*args:v;f.host.upgrade.approval=lambda _:{'deploymentId':ID};f.host.upgrade.approval_binding=lambda v:v
  f.commands=[]
  def command(args,**kwargs):
   f.commands.append(args);name=args[-1]
   if args[1]=='stop':f.states[name].update(ActiveState='inactive',SubState='dead',MainPID='0',InvocationID='',ExecMainExitTimestampMonotonic='150')
   else:f.states[name].update(ActiveState='active',SubState='running',MainPID='10',InvocationID='restored',Result='success',ExecMainStatus='0',ExecMainStartTimestampMonotonic='200',ExecMainExitTimestampMonotonic='0')
   return b''
  f.command=command
  f.host.verify_writer_restoration=h.Host.verify_writer_restoration.__get__(f.host)
  return f
 @contextlib.contextmanager
 def begun(self,f):
  @contextlib.contextmanager
  def locks(*args):yield
  with patch.object(h,'Host',return_value=f.host),patch.object(h,'locks',side_effect=locks),patch.object(h,'run',side_effect=f.command):
   yield h.deployment_begin(f.host.config,'next',4)
 def test_configuration_only_validates_inactive_producers_without_stopping_or_restarting_them(self):
  f=self.fixture();f.host.periodic_backups=False
  for row in f.states.values():row.update(ActiveState='inactive',MainPID='0')
  with self.begun(f) as nonce:
   self.assertNotIn('backupWriters',f.host.j['plannedOperation'])
   self.assertEqual(f.commands,[])
   self.assertTrue(f.host.reconcile_planned_operation(False)['released'])
   self.assertEqual(f.commands,[])
  active=self.fixture();active.host.periodic_backups=False
  with self.assertRaisesRegex(RuntimeError,'host_disabled_backup_writer_active'):
   with self.begun(active):self.fail('active producer was accepted')
  self.assertNotIn('plannedOperation',active.host.j)
  self.assertEqual(active.commands,[])

 def test_success_and_failure_restore_only_originally_running_units(self):
  for success in [True,False]:
   f=self.fixture();f.states[core.WRITERS[1]]['ActiveState']='inactive'
   with self.begun(f) as nonce:
    self.assertEqual(f.host.j['plannedOperation']['backupPhase'],'paused')
    self.assertTrue(h.deployment_finish(f.host.config,nonce,success,4)['released'])
   stopped=[x[-1] for x in f.commands if x[1]=='stop'];started=[x[-1] for x in f.commands if x[1]=='start']
   self.assertEqual(stopped,list(core.WRITERS));self.assertEqual(started,[core.WRITERS[2],core.WRITERS[0]])
   self.assertFalse(any(x in [h.PG,h.GW,h.WORKER] for x in stopped+started));self.assertNotIn('plannedOperation',f.host.j)
 def test_partial_stop_timeout_keeps_snapshot_then_recovers_without_replaying_deploy(self):
  f=self.fixture();original=copy.deepcopy(f.states);command=f.command
  def fail(args,**kwargs):
   if args[1]=='stop' and args[-1]==core.WRITERS[1]:raise subprocess.TimeoutExpired('systemctl',600)
   return command(args,**kwargs)
  f.command=fail
  with self.assertRaises(subprocess.TimeoutExpired):
   with self.begun(f):self.fail('cannot admit deployment before backups stop')
  self.assertEqual(f.host.j['plannedOperation']['backupWriters'],original);self.assertEqual(f.host.j['runtimeControl']['mode'],'planned')
  f.commands=[]
  with patch.object(h,'run',side_effect=command):self.assertTrue(f.host.reconcile_planned_operation(False)['released'])
  self.assertEqual([x[-1] for x in f.commands if x[1]=='start'],list(reversed(core.WRITERS)))
 def test_restore_ack_loss_does_not_restart_completed_full_backup(self):
  f=self.fixture()
  with self.begun(f):
   command=f.command
   def lost_ack(args,**kwargs):
    value=command(args,**kwargs)
    if args[1]=='start' and args[-1]==core.WRITERS[1]:
     f.states[core.WRITERS[1]].update(ActiveState='inactive',SubState='dead',MainPID='0',InvocationID='',ExecMainExitTimestampMonotonic='250')
     raise subprocess.TimeoutExpired('systemctl',60)
    return value
   with patch.object(h,'run',side_effect=lost_ack),self.assertRaises(subprocess.TimeoutExpired):f.host.restore_deployment_backups()
   operation=f.host.j['plannedOperation'];self.assertTrue(operation['backupRestore']['units'][core.WRITERS[1]]['requested'])
   f.commands=[];f.host.restore_deployment_backups()
   self.assertNotIn(core.WRITERS[1],[x[-1] for x in f.commands]);self.assertEqual(operation['backupPhase'],'restored')
   f.commands=[];f.host.restore_deployment_backups();self.assertEqual(f.commands,[])
 def test_failed_fresh_backup_is_not_restarted_forever(self):
  f=self.fixture()
  with self.begun(f):
   command=f.command
   def failed(args,**kwargs):
    value=command(args,**kwargs)
    if args[1]=='start' and args[-1]==core.WRITERS[1]:f.states[core.WRITERS[1]].update(ActiveState='failed',MainPID='0',InvocationID='',ExecMainExitTimestampMonotonic='250',Result='exit-code',ExecMainStatus='1')
    return value
   with patch.object(h,'run',side_effect=failed),self.assertRaisesRegex(RuntimeError,'host_writer_restore_failed'):f.host.restore_deployment_backups()
   f.commands=[]
   for _ in range(2):
    with self.assertRaisesRegex(RuntimeError,'host_writer_restore_failed'):f.host.restore_deployment_backups()
   self.assertNotIn(core.WRITERS[1],[x[-1] for x in f.commands]);self.assertEqual(f.host.j['runtimeControl']['mode'],'planned')
 def test_live_owner_or_live_registered_runner_prevents_automatic_reconcile(self):
  f=self.fixture()
  with self.begun(f):
   with self.assertRaisesRegex(RuntimeError,'host_deployment_owner_active'):f.host.runtime_step()
   operation=f.host.j['plannedOperation'];operation['owner']={'pid':999999,'ticks':'41'}
   with tempfile.TemporaryDirectory() as directory:
    f.host.upgrade.RELEASES=Path(directory);run=Path(directory)/'runners'/ID;run.mkdir(parents=True)
    (run/'request.json').write_text(json.dumps({'ticketDigest':operation['targetTicketDigest']}));(run/'process.json').write_text(json.dumps({'deploymentId':ID,'pid':os.getpid(),'startTicks':'42'}))
    active_reader=f.host.entry.private_json;f.host.entry.private_json=lambda p:active_reader(p) if p=='ACTIVE' else json.loads(p.read_text())
    with self.assertRaisesRegex(RuntimeError,'host_deployment_runner_active'):f.host.runtime_step()
    f.host.entry.process_ticks=lambda _: 'different';f.commands=[];self.assertTrue(f.host.runtime_step()['released'])
    self.assertEqual(f.host.j['runtimeControl']['mode'],'running')
 def test_dead_owner_is_not_enough_if_source_health_or_runner_binding_unknown(self):
  f=self.fixture()
  with self.begun(f):
   f.host.j['plannedOperation']['owner']={'pid':999999,'ticks':'41'}
   with tempfile.TemporaryDirectory() as directory:
    f.host.upgrade.RELEASES=Path(directory);f.host.verify_runtime_facts=lambda:(_ for _ in ()).throw(RuntimeError('unhealthy'));f.commands=[]
    with self.assertRaisesRegex(RuntimeError,'unhealthy'):f.host.runtime_step()
    self.assertEqual(f.commands,[]);self.assertEqual(f.host.j['runtimeControl']['mode'],'planned')
    run=Path(directory)/'runners'/ID;run.mkdir(parents=True)
    f.host.entry.private_json=lambda p:json.loads(p.read_text())
    with self.assertRaises(FileNotFoundError):f.host.runtime_step()
    self.assertEqual(f.commands,[])

 def test_actual_owner_process_must_exit_even_when_no_deployment_lock_is_held(self):
  f=self.fixture()
  with self.begun(f),tempfile.TemporaryDirectory() as directory:
   f.host.upgrade.RELEASES=Path(directory)
   process=subprocess.Popen([sys.executable,'-c','import sys;sys.stdin.buffer.read()'],stdin=subprocess.PIPE)
   def ticks(pid):return Path('/proc',str(pid),'stat').read_text().rsplit(')',1)[1].split()[19]
   try:
    f.host.entry.process_ticks=ticks;f.host.j['plannedOperation']['owner']={'pid':process.pid,'ticks':ticks(process.pid)}
    with self.assertRaisesRegex(RuntimeError,'host_deployment_owner_active'):f.host.require_finished_deployment_owner()
    process.stdin.close();process.wait(timeout=5);f.host.require_finished_deployment_owner()
   finally:
    if process.poll() is None:process.terminate();process.wait(timeout=5)
    if process.stdin and not process.stdin.closed:process.stdin.close()

 def test_unknown_backup_state_rejects_before_any_stop_or_plan(self):
  for state in ['deactivating','unknown']:
   f=self.fixture();f.states[core.WRITERS[1]]['ActiveState']=state
   with self.assertRaisesRegex(RuntimeError,'host_deployment_backup_state_unknown'):
    with self.begun(f):self.fail('unconfirmed writer state was admitted')
   self.assertEqual(f.commands,[]);self.assertNotIn('plannedOperation',f.host.j)

if __name__=='__main__':unittest.main()
