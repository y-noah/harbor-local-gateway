"""Explicit retirement of roots recorded by the completed Harbor disk move."""
import argparse, contextlib, ctypes, hashlib, importlib.util, json, os, re, stat
from pathlib import Path, PurePosixPath

def need(ok, code):
    if not ok: raise RuntimeError('retirement_' + code)

def sha(value): return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':')).encode()).hexdigest()
def identity(info): return [info.st_dev,info.st_ino,info.st_uid,info.st_gid,info.st_mode]
def beneath(path, root): return path == root or root in path.parents
def decode(value): return re.sub(r'\\([0-7]{3})',lambda m:chr(int(m[1],8)),value)

def mounts(text):
    rows=[]
    for line in text.splitlines():
        fields=line.split();need(len(fields)>=10 and '-' in fields,'mount_observation_invalid')
        rows.append((fields[2],PurePosixPath(decode(fields[3])),PurePosixPath(decode(fields[4]))))
    need(rows,'mount_observation_empty');return rows

def physical(path, rows):
    path=PurePosixPath(path);matches=[row for row in rows if beneath(path,row[2])]
    need(matches,'path_mount_unknown');row=max(matches,key=lambda x:len(x[2].parts))
    return row[0],row[1]/path.relative_to(row[2])

def conflicts(candidate, rows, references=()):
    device,root=candidate
    # Whole-filesystem aliases are allowed; any direct/subtree bind is not.
    if any(dev==device and beneath(source,root) for dev,source,_ in rows):return True
    for path in references:
        dev,source=physical(path,rows)
        if dev==device and beneath(source,root):return True
    return False

def unused(path, owned_fds=()):
    candidate=physical(path,mounts(Path('/proc/self/mountinfo').read_text()))
    for process in Path('/proc').iterdir():
        if not process.name.isdigit():continue
        try:
            before=(process/'stat').read_text().rsplit(')',1)[1].split()[19]
            rows=mounts((process/'mountinfo').read_text());refs=[]
            links=[process/name for name in ['cwd','root','exe']]+list((process/'fd').iterdir())
            for link in links:
                if process.name==str(os.getpid()) and link.parent.name=='fd' and int(link.name) in owned_fds:continue
                try:value=os.readlink(link)
                except FileNotFoundError:continue
                if value.startswith('/'):refs.append(value.removesuffix(' (deleted)'))
            for line in (process/'maps').read_text().splitlines():
                fields=line.split(None,5)
                if len(fields)==6 and fields[5].startswith('/'):refs.append(decode(fields[5]).removesuffix(' (deleted)'))
            need(not conflicts(candidate,rows,refs),'root_in_use')
            need((process/'stat').read_text().rsplit(')',1)[1].split()[19]==before,'process_changed')
        except (FileNotFoundError,ProcessLookupError):
            need(not process.exists(),'process_observation_incomplete')
        except PermissionError:raise RuntimeError('retirement_process_observation_incomplete')

@contextlib.contextmanager
def parent_fd(path):
    path=Path(path);need(path.is_absolute() and str(path)==os.path.normpath(path),'path_invalid')
    fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY)
    try:
        for part in path.parent.parts[1:]:
            child=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd);os.close(fd);fd=child
            info=os.fstat(fd);need(info.st_uid==0 and not info.st_mode&0o022,'parent_untrusted')
        yield fd
    finally:os.close(fd)

def erase(parent,name,expected,device):
    info=os.stat(name,dir_fd=parent,follow_symlinks=False)
    need(identity(info)==expected and info.st_dev==device,'delete_identity_changed')
    need(stat.S_ISDIR(info.st_mode),'root_not_directory')
    fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
    try:
        need(identity(os.fstat(fd))==expected,'delete_identity_changed')
        for child in os.listdir(fd):
            entry=os.stat(child,dir_fd=fd,follow_symlinks=False)
            need(entry.st_dev==device,'nested_filesystem')
            if stat.S_ISDIR(entry.st_mode):erase(fd,child,identity(entry),device)
            else:
                need(stat.S_ISREG(entry.st_mode) or stat.S_ISLNK(entry.st_mode),'unexpected_file_type')
                need(identity(os.stat(child,dir_fd=fd,follow_symlinks=False))==identity(entry),'delete_identity_changed')
                os.unlink(child,dir_fd=fd)
        os.fsync(fd)
        need(identity(os.stat(name,dir_fd=parent,follow_symlinks=False))==expected,'delete_identity_changed')
        os.rmdir(name,dir_fd=parent);os.fsync(parent)
    finally:os.close(fd)

def isolate(fd, source, target):
    libc=ctypes.CDLL(None,use_errno=True);rename=getattr(libc,'renameat2',None)
    need(rename is not None,'atomic_rename_unavailable')
    rename.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
    if rename(fd,os.fsencode(source),fd,os.fsencode(target),1)!=0:
        error=ctypes.get_errno();raise OSError(error,os.strerror(error))

def retire(row,journal,save,check=unused):
    source=Path(row['path']);target=source.with_name('.harbor-retire-'+sha(row)[:24]);state=journal.get('state','planned')
    with parent_fd(source) as fd:
        need(identity(os.fstat(fd))==row['parent'],'parent_changed')
        def found(name):
            try:return identity(os.stat(name,dir_fd=fd,follow_symlinks=False))
            except FileNotFoundError:return None
        if state=='done':need(found(source.name) is None and found(target.name) is None,'retired_path_reappeared');return
        if state=='planned':
            need(found(source.name)==row['identity'] and found(target.name) is None,'source_changed')
            check(source,(fd,));journal['state']='rename-intent';save();state='rename-intent'
        if state=='rename-intent':
            if found(source.name) is not None:
                need(found(source.name)==row['identity'] and found(target.name) is None,'rename_changed')
                check(source,(fd,));isolate(fd,source.name,target.name);os.fsync(fd)
            need(found(source.name) is None and found(target.name)==row['identity'],'quarantine_changed')
            journal['state']='deleting';save();state='deleting'
        need(state=='deleting','journal_state_invalid')
        need(found(source.name) is None,'source_reappeared')
        if found(target.name) is not None:
            need(found(target.name)==row['identity'],'quarantine_changed');check(target,(fd,));erase(fd,target.name,row['identity'],row['identity'][0])
        journal['state']='done';save()

def load(name):
    path=Path(__file__).with_name(name+'.py');spec=importlib.util.spec_from_file_location(name,path);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m

def collect(h,host,m):
    host.reload_locked_state();j=host.j
    need(j.get('phase')=='complete' and j.get('oldDataRollbackForbidden') is True and j.get('targetBootAuthorized') is True and j.get('runtimeControl',{}).get('mode','running')=='running' and not j.get('plannedOperation'),'migration_not_complete')
    host.load_current_durable_active();host.data_mounts()
    rows=[]
    for label,entry in j.get('oldRoots',{}).items():
        need(label in ['db','archive'],'unknown_old_root')
        source=getattr(host.core,'SOURCE_'+label.upper())
        need(entry['path']==str(source.with_name('.harbor-pg-rollback-'+host.plan['runId']+'-'+label)) and entry['identity']==host.plan['sourceRoots'][label],'old_root_binding')
        rows.append({'path':entry['path'],'identity':entry['identity']})
    need(len(rows)==2,'old_roots_missing')
    # Host authenticates the immutable approval and the explicitly approved
    # runtime-tools upgrade. Do not call the old migration API after upgrades.
    selected=host.material_mover();need(selected is not None,'material_binding_missing')
    m,value,_=selected
    material=json.loads(h.private(m.STATE))
    need(material.get('phase')=='complete' and material.get('nonce')==value['nonce'] and material.get('approvalSha256')==host.plan['materialMove']['approvalSha256'],'material_binding')
    bypurpose={purpose:{**value['sourceRoots'][purpose],'target':str(m.g.ROOT/target)} for purpose,target in m.g.TARGETS.items()}
    for source in value['legacyMaterials']:
        path=Path(source['logical']);purpose='legacyMaterials-'+path.name
        need(purpose not in bypurpose,'duplicate_material_purpose')
        bypurpose[purpose]={**source,'target':str(m.g.ROOT/'release-materials'/path.name)}
    temporary={source['logical']:source for source in value['legacyTemporary']}
    for row in material['rows']:
        if row.get('phase')=='copied' and not row.get('oldRoot'):
            need(row.get('logical') in temporary and row.get('sourceId')==temporary[row['logical']]['sourceId'],'temporary_row_unknown')
            continue
        need(row['purpose'] in bypurpose,'material_row_unknown')
        need(row.get('phase')=='bound' and row.get('oldRoot'),'material_row_unknown')
        original=bypurpose[row['purpose']];logical=Path(row['logical'])
        need(original['sourceId'] is None or row['sourceId']==original['sourceId'],'material_source_changed')
        need(row['logical']==original['logical'] and row['target']==original['target'] and row['oldRoot']==str(logical.with_name('.harbor-material-rollback-'+value['nonce']+'-'+logical.name)),'material_path_binding')
        need(identity(Path(row['target']).stat())[:2]==row['targetId'] and identity(logical.stat())[:2]==row['targetId'],'material_target_changed')
        old=Path(row['oldRoot']);expected=row['sourceId']
        # UID/mode retained in the root-owned plan on the first invocation.
        rows.append({'path':str(old),'sourceId':expected})
    return rows,{'migration':sha(j),'material':sha(material),'active':host.upgrade.digest(host.upgrade.active_identity(host.active))}

def main():
    p=argparse.ArgumentParser();p.add_argument('action',choices=['plan','apply']);p.add_argument('--plan-sha256');args=p.parse_args();need(os.geteuid()==0,'root_required')
    h=load('harbor-pg-storage-host');m=load('harbor-material-move');host=h.Host();record=h.ROOT/'.retire-migrated-copies.json'
    with h.locks(host),h.archive_copy_lock():
        # Same material lock after deployment/controller locks; never acquire them twice.
        import fcntl
        lockfd=os.open('/run/harbor-material-move.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
        with os.fdopen(lockfd,'a') as lock:
            info=os.fstat(lock.fileno());need(stat.S_ISREG(info.st_mode) and info.st_uid==0 and stat.S_IMODE(info.st_mode)==0o600 and info.st_nlink==1,'material_lock_untrusted')
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            candidates,binding=collect(h,host,m)
            if args.action=='plan':
                need(not record.exists(),'existing_plan_requires_inspection')
                for row in candidates:
                    info=identity(Path(row['path']).lstat());need(stat.S_ISDIR(info[4]) and info[:2]==row.get('sourceId',info[:2]) and info==row.get('identity',info),'source_changed');row['identity']=info
                    with parent_fd(row['path']) as fd:row['parent']=identity(os.fstat(fd))
                    unused(row['path'])
                plan={'version':1,'binding':binding,'rows':candidates};journal={'plan':plan,'digest':sha(plan),'states':[{} for _ in candidates]};h.save(record,journal)
            else:
                journal=json.loads(h.private(record));plan=journal['plan'];need(args.plan_sha256==journal['digest']==sha(plan) and binding==plan['binding'],'plan_changed')
                need(len(journal['states'])==len(plan['rows']) and len({x['path'] for x in plan['rows']})==len(plan['rows']),'journal_invalid')
                need([{k:v for k,v in row.items() if k not in ['identity','parent']} for row in candidates]==[{k:v for k,v in row.items() if k not in ['identity','parent']} for row in plan['rows']],'candidates_changed')
                for row,state in zip(plan['rows'],journal['states']):retire(row,state,lambda:h.save(record,journal))
            print(json.dumps({'planSha256':journal['digest'],'roots':len(journal['plan']['rows']),'completed':sum(x.get('state')=='done' for x in journal['states'])}))

if __name__=='__main__':main()
