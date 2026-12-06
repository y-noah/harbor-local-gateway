"""Actual flock contention without importing or transmitting any image."""
import contextlib,fcntl,importlib.util,os,signal,subprocess,sys,tempfile,time,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('stage_lock_wrapper',Path(__file__).parents[1]/'ci/deploy-wrapper.py');w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)

class ImageStageLockTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.path=Path(self.tmp.name)/'lock';self.path.touch(mode=0o600)
  original_lstat=Path.lstat;original_fstat=os.fstat
  def trusted(info):return SimpleNamespace(st_mode=info.st_mode,st_uid=0,st_nlink=info.st_nlink,st_dev=info.st_dev,st_ino=info.st_ino)
  def lstat(path,*args,**kwargs):
   info=trusted(original_lstat(path,*args,**kwargs))
   if path in self.path.parents:info.st_mode &= ~0o022
   return info
  self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
  self.stack.enter_context(patch.object(w,'IMAGE_STAGE_LOCK_PATH',self.path));self.stack.enter_context(patch.object(w,'IMAGE_STAGE_LOCK_WAIT_SECONDS',.4))
  self.stack.enter_context(patch.object(Path,'lstat',lstat));self.stack.enter_context(patch.object(os,'fstat',lambda fd:trusted(original_fstat(fd))))
 def holder(self):
  child=subprocess.Popen([sys.executable,'-c','import fcntl,sys;f=open(sys.argv[1],"r+");fcntl.flock(f,fcntl.LOCK_EX);print("ready",flush=True);sys.stdin.buffer.read(1)',str(self.path)],stdin=subprocess.PIPE,stdout=subprocess.PIPE)
  self.assertEqual(child.stdout.readline(),b'ready\n')
  def cleanup():
   if child.poll() is None:child.stdin.write(b'x');child.stdin.flush();child.wait(timeout=2)
   child.stdin.close();child.stdout.close()
  self.addCleanup(cleanup);return child
 def test_short_competing_process_releases_then_waiter_succeeds_once(self):
  child=self.holder();original_sleep=time.sleep;attempts=[]
  def release(seconds):
   attempts.append(seconds);child.stdin.write(b'x');child.stdin.flush()
   with patch.object(w.time,'sleep',original_sleep):child.wait(timeout=2)
   original_sleep(seconds)
  with patch.object(w.time,'sleep',release):
   with w.image_stage_lock():self.assertEqual(child.returncode,0)
  self.assertEqual(len(attempts),1)
 def test_timeout_keeps_owner_alive_and_does_not_enter_operation(self):
  child=self.holder();started=time.monotonic()
  with self.assertRaises(TimeoutError):
   with w.image_stage_lock():self.fail('operation ran without lock')
  self.assertGreaterEqual(time.monotonic()-started,.35);self.assertIsNone(child.poll())
 def test_changed_lock_inode_refuses_instead_of_locking_replacement(self):
  self.holder()
  def replace(seconds):self.path.unlink();self.path.touch(mode=0o600)
  with patch.object(w.time,'sleep',replace),self.assertRaisesRegex(ValueError,'identity changed'):
   with w.image_stage_lock():self.fail('replacement adopted')
 def test_interrupt_stops_wait_and_preserves_original_holder(self):
  child=self.holder()
  with patch.object(w.time,'sleep',side_effect=KeyboardInterrupt),self.assertRaises(KeyboardInterrupt):
   with w.image_stage_lock():self.fail('operation ran')
  self.assertIsNone(child.poll())
 def test_symlink_is_rejected_before_acquiring(self):
  self.path.unlink();self.path.symlink_to(self.path.parent/'target')
  with self.assertRaises(OSError):
   with w.image_stage_lock():self.fail('symlink followed')

if __name__=='__main__':unittest.main()
