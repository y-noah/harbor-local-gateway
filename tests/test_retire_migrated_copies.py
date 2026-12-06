import contextlib,copy,importlib.util,json,os,tempfile,unittest,sys,io
from types import SimpleNamespace as NS
from pathlib import Path,PurePosixPath
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('retire',Path(__file__).parents[1]/'ci/retire-migrated-copies.py');r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)

class RetirementTests(unittest.TestCase):
 def test_atomic_isolation_never_replaces_concurrent_empty_directory(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);(root/'source').mkdir();(root/'foreign').mkdir();fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY)
   try:
    with self.assertRaises(FileExistsError):r.isolate(fd,'source','foreign')
    self.assertTrue((root/'source').is_dir());self.assertTrue((root/'foreign').is_dir())
   finally:os.close(fd)
 def test_whole_fs_alias_maps_open_file_to_same_physical_root(self):
  rows=[('8:1',PurePosixPath('/'),PurePosixPath('/disk')),('8:1',PurePosixPath('/opt'),PurePosixPath('/opt'))]
  candidate=('8:1',PurePosixPath('/opt/project/old'))
  self.assertFalse(r.conflicts(candidate,rows))
  self.assertTrue(r.conflicts(candidate,rows,['/disk/opt/project/old/file']))
  self.assertTrue(r.conflicts(candidate,rows,['/opt/project/old/file']))
  self.assertFalse(r.conflicts(candidate,rows,['/opt/project/old-other/file']))
  self.assertTrue(r.conflicts(candidate,rows+[('8:1',PurePosixPath('/opt/project/old/sub'),PurePosixPath('/container/data'))]))
 def test_mount_decoding_and_unknown_reference_reject(self):
  rows=r.mounts('12 1 8:1 /opt /a\\040b rw - ext4 /dev/sda rw')
  self.assertEqual(r.physical('/a b/old',rows),('8:1',PurePosixPath('/opt/old')))
  with self.assertRaisesRegex(RuntimeError,'unknown'):r.physical('/elsewhere',rows)
 def exercise(self,fail_save=None,changed=False):
  with tempfile.TemporaryDirectory() as directory:
   base=Path(directory);source=base/'old';source.mkdir();(source/'file').write_text('data');(source/'child').mkdir();(source/'child'/'more').write_text('data')
   outside=base/'keep';outside.write_text('keep');(source/'link').symlink_to(outside)
   row={'path':str(source),'identity':r.identity(source.stat()),'parent':r.identity(base.stat())};journal={};calls=[]
   import contextlib
   @contextlib.contextmanager
   def parent(path):
    fd=os.open(base,os.O_RDONLY|os.O_DIRECTORY)
    try:yield fd
    finally:os.close(fd)
   def save():
    calls.append(journal.copy())
    if len(calls)==fail_save:raise RuntimeError('injected crash')
   with patch.object(r,'parent_fd',parent):
    if changed:
     source.rename(base/'original');source.mkdir()
     with self.assertRaisesRegex(RuntimeError,'source_changed'):r.retire(row,journal,save,lambda *a:None)
     self.assertTrue((base/'original/file').exists());return
    if fail_save:
     with self.assertRaisesRegex(RuntimeError,'injected'):r.retire(row,journal,save,lambda *a:None)
    r.retire(row,journal,lambda:None,lambda *a:None)
    self.assertEqual(journal['state'],'done');self.assertFalse(source.exists());self.assertEqual(outside.read_text(),'keep')
    r.retire(row,journal,lambda:None,lambda *a:None)
 def test_exact_tree_retired_symlink_target_preserved(self):self.exercise()
 def test_changed_source_rejected(self):self.exercise(changed=True)
 def test_resume_from_intent_and_deleting(self):
  for stage in [1,2]:
   with self.subTest(stage=stage):self.exercise(fail_save=stage)
 def test_foreign_device_and_identity_rejected_before_delete(self):
  with tempfile.TemporaryDirectory() as directory:
   base=Path(directory);child=base/'old';child.mkdir();fd=os.open(base,os.O_RDONLY|os.O_DIRECTORY)
   try:
    expected=r.identity(child.stat())
    with self.assertRaisesRegex(RuntimeError,'identity_changed'):r.erase(fd,'old',expected,expected[0]+1)
    self.assertTrue(child.exists())
   finally:os.close(fd)

class FullContractTests(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name);root=self.root
  self.plan={'runId':'synthetic','sourceRoots':{},'materialMove':{'approvalSha256':'approved'}}
  self.j={'phase':'complete','oldDataRollbackForbidden':True,'targetBootAuthorized':True,'runtimeControl':{'mode':'running'},'oldRoots':{}}
  core=NS()
  for label in ['db','archive']:
   logical=root/label;setattr(core,'SOURCE_'+label.upper(),logical)
   old=root/('.harbor-pg-rollback-synthetic-'+label);old.mkdir();(old/'data').write_text(label)
   ident=r.identity(old.stat());self.plan['sourceRoots'][label]=ident;self.j['oldRoots'][label]={'path':str(old),'identity':ident}
  self.material={'phase':'complete','nonce':'nonce','approvalSha256':'approved','rows':[]};self.approved=[]
  for index in range(7):
   logical=root/('logical'+str(index));target=root/('target'+str(index));target.mkdir();logical.symlink_to(target,target_is_directory=True)
   old=root/('.harbor-material-rollback-nonce-'+logical.name);old.mkdir();(old/'data').write_text('material')
   row={'purpose':'root'+str(index),'logical':str(logical),'target':str(target),'oldRoot':str(old),'sourceId':r.identity(old.stat())[:2],'targetId':r.identity(target.stat())[:2],'phase':'bound'}
   self.material['rows'].append(row);self.approved.append(dict(row))
  self.material['rows'].append({'purpose':'temporary','phase':'copied','logical':'/tmp/synthetic-release','sourceId':[1,2]})
  self.host=NS(plan=self.plan,j=self.j,core=core,active={'generation':1},reload_locked_state=lambda:None,load_current_durable_active=lambda:None,data_mounts=lambda:None,upgrade=NS(digest=r.sha,active_identity=lambda x:x))
  hostspec=importlib.util.spec_from_file_location('real_retire_host',Path(__file__).parents[1]/'ci/harbor-pg-storage-host.py');real=importlib.util.module_from_spec(hostspec);hostspec.loader.exec_module(real)
  self.real=real
  self.materialpath=root/'material.json';self.materialpath.write_text(json.dumps(self.material))
  # Use the real atomic save implementation and byte-returning reads.
  self.h=NS(ROOT=root,Host=lambda:self.host,private=lambda p:p.read_bytes(),save=real.save,locks=lambda h:contextlib.nullcontext(),archive_copy_lock=lambda:contextlib.nullcontext())
  self.m=NS(STATE=self.materialpath,g=NS(ROOT=root,TARGETS={row['purpose']:Path(row['target']).name for row in self.approved}))
  self.value={'nonce':'nonce','sourceRoots':{row['purpose']:{'logical':row['logical'],'sourceId':row['sourceId']} for row in self.approved},'legacyMaterials':[],'legacyTemporary':[{'logical':'/tmp/synthetic-release','sourceId':[1,2]}]}
  self.host.material_mover=lambda:(self.m,self.value,[])
 def invoke(self,*args):
  original_open=os.open
  @contextlib.contextmanager
  def parent(path):
   fd=original_open(Path(path).parent,os.O_RDONLY|os.O_DIRECTORY)
   try:yield fd
   finally:os.close(fd)
  def opened(path,*args,**kw):
   if path=='/run/harbor-material-move.lock':path=self.root/'lock'
   return original_open(path,*args,**kw)
  original_fstat=os.fstat
  def fstat(fd):
   info=original_fstat(fd)
   # Test-owned lock is equivalent to a root-owned deployed lock.
   if os.readlink('/proc/self/fd/'+str(fd))==str(self.root/'lock'):
    return NS(st_mode=info.st_mode,st_uid=0,st_nlink=info.st_nlink)
   return info
  with patch.object(r,'load',side_effect=lambda name:self.h if name=='harbor-pg-storage-host' else self.m),patch.object(r,'parent_fd',parent),patch.object(r,'unused',lambda *a:None),patch.object(os,'open',opened),patch.object(os,'fstat',fstat),patch.object(os,'geteuid',return_value=0),patch.object(sys,'argv',['retire',*args]),contextlib.redirect_stdout(io.StringIO()) as out:
   r.main()
  return json.loads(out.getvalue())
 def test_main_plan_apply_resumes_after_completed_subset(self):
  planned=self.invoke('plan');self.assertEqual(planned['roots'],9)
  original=r.retire;calls=[]
  def interrupted(*args,**kw):
   calls.append(True)
   if len(calls)==3:raise RuntimeError('interrupted')
   return original(*args,check=lambda *a:None,**kw)
  with patch.object(r,'retire',interrupted),self.assertRaisesRegex(RuntimeError,'interrupted'):self.invoke('apply','--plan-sha256',planned['planSha256'])
  with patch.object(r,'retire',lambda *a,**kw:original(*a,check=lambda *a:None,**kw)):
   done=self.invoke('apply','--plan-sha256',planned['planSha256']);self.assertEqual(done['completed'],9)
  self.assertEqual(self.j['phase'],'complete');self.assertTrue((self.root/'target0').exists())
 def test_main_rejects_wrong_digest_or_changed_supervisor_state(self):
  planned=self.invoke('plan')
  with self.assertRaisesRegex(RuntimeError,'plan_changed'):self.invoke('apply','--plan-sha256','wrong')
  self.j['observerRevision']=2
  with self.assertRaisesRegex(RuntimeError,'plan_changed'):self.invoke('apply','--plan-sha256',planned['planSha256'])
 def test_historical_guard_failure_is_not_bypassed(self):
  self.host.material_mover=lambda:(_ for _ in ()).throw(RuntimeError('installed_guard_changed'))
  with self.assertRaisesRegex(RuntimeError,'installed_guard_changed'):self.invoke('plan')
  self.assertFalse((self.root/'.retire-migrated-copies.json').exists())
 def test_real_host_runtime_tools_allows_only_explicit_guard_upgrade(self):
  h=self.real;root=self.root;moverpath=root/'mover.py';materialpath=root/'material.py';guard=root/'compose.py'
  for path in [moverpath,materialpath,guard]:path.write_bytes(b'current')
  digest=h.sha(b'current');approval=root/'approval.json';state=root/'state.json';config=root/'config.json'
  value={'nonce':'nonce','materialsDirectory':'materials','diskUuid':'disk','containers':{h.GW:'gw',h.WORKER:'worker'},'guards':{str(guard):h.sha(b'old')},'tools':{str(moverpath):digest,str(materialpath):digest}}
  raw=json.dumps(value).encode();approval.write_bytes(raw);approvalhash=h.sha(raw)
  durable={'phase':'complete','nonce':'nonce','approvalSha256':approvalhash}
  fake=NS(APPROVAL=approval,STATE=state,GUARD_FILES={str(guard):b'ignored'},guard_code=lambda path:path.read_bytes(),final_configuration=lambda value,durable:{'bound':True},g=NS(CONFIG=config,TARGETS={},private_json=lambda path,*args:durable if path==state else {'bound':True},guard=lambda *args,**kwargs:None))
  host=NS(plan={'materialMove':{'nonce':'nonce','approvalSha256':approvalhash},'toolSha256':{str(moverpath):digest,str(materialpath):digest},'materialsDirectory':'materials','targetFilesystemUuid':'disk','containers':{h.GW:{'id':'gw'},h.WORKER:{'id':'worker'}}},runtimeTools={str(guard):digest})
  with patch.object(h,'MATERIAL_MOVE',moverpath),patch.object(h,'MATERIAL',materialpath),patch.object(h,'MUTABLE_TOOLS',{str(guard)}),patch.object(h,'load',return_value=fake),patch.object(h,'private',lambda path:path.read_bytes()),patch.object(h,'code_bytes',lambda name:Path(name).read_bytes()):
   self.assertEqual(h.Host.material_mover(host),(fake,value,[]))
   host.runtimeTools={str(guard):h.sha(b'other')}
   with self.assertRaisesRegex(RuntimeError,'guard_changed'):h.Host.material_mover(host)
 def test_legacy_materials_are_included_and_temporary_never_deleted(self):
  row=self.material['rows'][0];oldpurpose=row['purpose'];logical=Path(row['logical']);target=self.root/'release-materials'/logical.name
  target.parent.mkdir();Path(row['target']).rename(target);logical.unlink();logical.symlink_to(target,target_is_directory=True)
  self.m.g.TARGETS.pop(oldpurpose);source=self.value['sourceRoots'].pop(oldpurpose);self.value['legacyMaterials'].append(source)
  row.update(purpose='legacyMaterials-'+logical.name,target=str(target));self.materialpath.write_text(json.dumps(self.material))
  rows,_=r.collect(self.h,self.host,self.m)
  self.assertEqual(len(rows),9);self.assertTrue(any(x['path']==row['oldRoot'] for x in rows));self.assertFalse(any(x['path'].startswith('/tmp/synthetic') for x in rows))
 def test_active_migration_and_changed_target_are_rejected(self):
  self.j['plannedOperation']={'nonce':'active'}
  with self.assertRaisesRegex(RuntimeError,'not_complete'):r.collect(self.h,self.host,self.m)
  self.j.pop('plannedOperation');self.material['rows'][0]['targetId']=[0,0];self.materialpath.write_text(json.dumps(self.material))
  with self.assertRaisesRegex(RuntimeError,'target_changed'):r.collect(self.h,self.host,self.m)

if __name__=='__main__':unittest.main()
