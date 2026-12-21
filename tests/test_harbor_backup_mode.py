"""Configuration-only intent must never revive periodic backup producers."""
import importlib.util
import copy
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('backup_mode_core',Path(__file__).resolve().parents[1]/'ci/harbor-pg-storage-coordinator.py')
core=importlib.util.module_from_spec(spec);spec.loader.exec_module(core)
spec=importlib.util.spec_from_file_location('backup_mode_host',Path(__file__).resolve().parents[1]/'ci/harbor-pg-storage-host.py')
host_module=importlib.util.module_from_spec(spec);spec.loader.exec_module(host_module)

class PolicyTests(unittest.TestCase):
 def test_default_and_explicit_periodic_preserve_existing_behavior(self):
  self.assertTrue(core.periodic_backups_enabled({}))
  self.assertTrue(core.periodic_backups_enabled({'postgres_backup_mode':'periodic'}))
 def test_configuration_only_does_not_accept_request_side_aliases(self):
  self.assertFalse(core.periodic_backups_enabled({'postgres_backup_mode':'configuration-only'}))
  self.assertTrue(core.periodic_backups_enabled({'backup_mode':'configuration-only','enabled':False}))
 def test_invalid_intent_is_not_silently_treated_as_disabled(self):
  for value in [None,False,True,0,1,[],{},'','off','configuration_only','PERIODIC']:
   with self.subTest(value=value),self.assertRaisesRegex(RuntimeError,'storage_backup_mode_invalid'):
    core.periodic_backups_enabled({'postgres_backup_mode':value})

class HostTests(unittest.TestCase):
 def fixture(self,mode):
  host=object.__new__(host_module.Host);host.core=core;host.periodic_backups=core.periodic_backups_enabled({'postgres_backup_mode':mode})
  states={name:{'LoadState':'loaded','ActiveState':'inactive','MainPID':'0','ControlGroup':''} for name in core.WRITERS}
  host.state_unit=lambda name:copy.deepcopy(states[name])
  return host,states
 def test_old_active_snapshots_cannot_restart_disabled_producers(self):
  host,states=self.fixture('configuration-only');original={name:{'ActiveState':'active'} for name in states};before=copy.deepcopy(original)
  with patch.object(host_module,'run',side_effect=AssertionError('no service mutation')):
   host.restore_writers(original,True);host.verify_writer_restoration(original)
  self.assertEqual(original,before)
 def test_disabled_mode_does_not_hide_live_or_unknown_producers(self):
  for change in [{'ActiveState':'active'},{'MainPID':'12'},{'LoadState':'not-found'},{'ActiveState':'activating'},{'ControlGroup':'../outside'}]:
   host,states=self.fixture('configuration-only');states[core.WRITERS[1]].update(change)
   with self.subTest(change=change),patch.object(host_module,'run',side_effect=AssertionError('no mutation')),self.assertRaises(RuntimeError):host.restore_writers({},True)
 def test_disabled_mode_detects_remaining_descendants(self):
  host,states=self.fixture('configuration-only');states[core.WRITERS[1]]['ControlGroup']='/synthetic'
  with tempfile.TemporaryDirectory() as directory:
   group=Path(directory);(group/'cgroup.events').write_text('populated 1\n')
   class CgroupRoot:
    def __truediv__(self,name):return group
   with patch.object(host_module,'Path',return_value=CgroupRoot()),self.assertRaisesRegex(RuntimeError,'host_disabled_backup_writer_active'):host.verify_writer_restoration({})
 def test_periodic_mode_preserves_original_restore_selection(self):
  host,_=self.fixture('periodic');original={name:{'ActiveState':'active' if i!=1 else 'inactive'} for i,name in enumerate(core.WRITERS)};commands=[]
  with patch.object(host_module,'run',side_effect=lambda args:commands.append(args)):host.restore_writers(original,True)
  self.assertEqual(commands,[['/usr/bin/systemctl','start','--no-block',core.WRITERS[2]],['/usr/bin/systemctl','start','--no-block',core.WRITERS[0]]])

if __name__=='__main__':unittest.main()
