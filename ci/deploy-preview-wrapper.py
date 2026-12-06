#!/usr/bin/python3
"""专用 preview forced SSH 入口；不提供生产迁移或 activation 权限。"""
import fcntl
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

NAME='harbor-scale-preview'
STACK='/opt/product-development/harbor-scale-preview'
CONFIG='/etc/harbor-scale-preview-deploy.json'
PG_MODULE='/opt/harbor-scale-preview/tools/postgres-deploy.py'
PG_NETWORK='harbor-scale-preview-pg'
GATEWAY_ENV=('HARBOR_LISTEN_HOST=0.0.0.0','HARBOR_PORT=18094')
ENV={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','TZ':'Asia/Shanghai'}

def secure(path,mode=None,directory=False):
    path=Path(path);info=path.lstat()
    if info.st_uid!=0 or stat.S_ISLNK(info.st_mode) or (not stat.S_ISDIR(info.st_mode) if directory else not stat.S_ISREG(info.st_mode)) or (info.st_mode&0o022 if mode is None else stat.S_IMODE(info.st_mode)!=mode):raise ValueError('Preview root control is invalid')

def protected_file(path,mode=None):
    for parent in reversed(Path(path).parents):secure(parent,directory=True)
    secure(path,mode)

def load_postgres(config):
    protected_file(PG_MODULE,0o644)
    if hashlib.sha256(Path(PG_MODULE).read_bytes()).hexdigest()!=config['postgres_module_sha256']:raise ValueError('Preview helper digest mismatch')
    spec=importlib.util.spec_from_file_location('preview_postgres',PG_MODULE);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module

PROOF_KEYS=('source_digest','schema_digest','database_digest','device_ca_digest')
RELEASE_KEYS={'revision','manifest_digest','config_digest',*PROOF_KEYS}

def approved_release(config,previous=False):
    if previous:
        release=config.get('previous_preview_release')
        if release is None:return None
        if not isinstance(release,dict) or set(release)!=RELEASE_KEYS:raise ValueError('Previous preview approval is invalid')
        release=dict(release)
    else:
        release={key:config.get('approved_'+key) for key in ('revision','manifest_digest','config_digest')}
        release.update({key:config.get(key) for key in PROOF_KEYS})
    for key in RELEASE_KEYS:
        pattern=r'[a-f0-9]{40}' if key=='revision' else r'sha256:[a-f0-9]{64}' if key in ('manifest_digest','config_digest') else r'[a-f0-9]{64}'
        if not isinstance(release[key],str) or not re.fullmatch(pattern,release[key]):raise ValueError('Preview release identity missing')
    return release

def approval_for(release):return {'configDigest':release['config_digest'],'manifestDigest':release['manifest_digest']}
def release_image(config,release):return config['image_prefix']+':'+release['revision']

def validate(payload,config):
    if not isinstance(payload,dict) or set(payload)!={'action','image'} or payload['action']!='deploy':raise ValueError('Only a preview deployment request is allowed')
    if config.get('purpose')!='isolated-preview' or config.get('port')!=18094 or config.get('device_tls_port')!=18095 or config.get('storage_engine')!='postgres':raise ValueError('Preview scope mismatch')
    release=approved_release(config);previous=approved_release(config,True)
    if previous and (previous['revision']==release['revision'] or any(previous[key]!=release[key] for key in ('schema_digest','database_digest','device_ca_digest'))):raise ValueError('Previous preview is not compatible with the approved release')
    origin=urlsplit(config.get('origin',''))
    if origin.scheme!='http' or not origin.hostname or origin.port!=18094 or origin.path or origin.query or origin.fragment or origin.username or origin.password:raise ValueError('Preview HTTP origin must use the independent port')
    device=urlsplit(config.get('device_origin',''))
    if device.scheme!='https' or device.hostname!=origin.hostname or device.port!=18095 or device.path or device.query or device.fragment or device.username or device.password:raise ValueError('Preview device origin must use the independent port on the same host')
    if config.get('postgres_network')!=PG_NETWORK:raise ValueError('Preview PostgreSQL network must be independent')
    prefix=config.get('image_prefix');image=payload['image']
    if not isinstance(prefix,str) or not re.fullmatch(r'[a-zA-Z0-9.:-]+/[a-zA-Z0-9_.:/-]+',prefix) or not isinstance(image,str) or image!=release_image(config,release):raise ValueError('Only the root-approved preview image is allowed')
    if not isinstance(config.get('postgres_module_sha256'),str) or not re.fullmatch(r'[a-f0-9]{64}',config['postgres_module_sha256']):raise ValueError('Preview helper identity missing')
    return image

def run(*args,check=True,timeout=30):return subprocess.run(args,check=check,capture_output=True,text=True,timeout=timeout,env=ENV)
def docker(*args,check=True,timeout=30):return run('/usr/bin/docker',*args,check=check,timeout=timeout)
def inspect_container(name):
    # Never interpret a daemon/inspect error as an absent container.
    rows=docker('container','ls','--all','--filter','name=^/'+name+'$','--format','{{.ID}}').stdout.splitlines()
    if not rows:return None
    if len(rows)!=1:raise ValueError('Preview container lookup ambiguous')
    values=json.loads(docker('container','inspect',name).stdout)
    if len(values)!=1 or values[0].get('Name')!='/'+name:raise ValueError('Preview container name mismatch')
    return values[0]
def inspect_image(image):
    values=json.loads(docker('image','inspect',image).stdout)
    if len(values)!=1:raise ValueError('Preview image lookup ambiguous')
    return values[0]
def http_code(port,path,headers=None):
    try:
        with urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:'+str(port)+path,headers=headers or {}),timeout=5) as response:return response.status
    except urllib.error.HTTPError as error:return error.code
    except (OSError,urllib.error.URLError):return 0

def owned(row,image,approval):
    labels=(row or {}).get('Config',{}).get('Labels',{})
    return bool(row and row.get('Image') in (approval['configDigest'],approval['manifestDigest']) and row.get('Config',{}).get('Image')==image and labels.get('com.aistrong.project')==NAME and labels.get('com.harbor.preview')=='isolated')

def expected_mounts(common,stack):
    result={}
    for index,arg in enumerate(common):
        if arg!='--mount':continue
        values=dict(part.split('=',1) for part in common[index+1].split(',') if '=' in part)
        if values.get('type')!='bind' or not values.get('src','').startswith(stack+'/') or not values.get('dst') or values['dst'] in result:raise ValueError('Preview mount configuration changed')
        result[values['dst']]=(values['src'],'readonly' not in common[index+1].split(','))
    result.update({'/app/data':(stack+'/pg-data',True),'/app/runtime':(stack+'/runtime',True)})
    return result

def verify_member(row,target,image,approval,common,config,pg,api):
    if not owned(row,image,approval) or row.get('Name')!='/'+target:raise ValueError('Existing container is not this preview release')
    mounts=row.get('Mounts',[]);actual={m.get('Destination'):(m.get('Source'),m.get('RW')) for m in mounts if m.get('Type')=='bind'}
    if len(actual)!=len(mounts) or actual!=expected_mounts(common,api['STACK']):raise ValueError('Existing preview mounts differ')
    role='gateway' if target==api['NAME'] else 'worker';runtime=row.get('Config',{});host=row.get('HostConfig',{})
    if runtime.get('User')!='1000:1000' or host.get('NetworkMode')!=(config.get('postgres_network') or 'default') or host.get('Privileged') or host.get('PidMode') or host.get('IpcMode')=='host' or host.get('CapDrop')!=['ALL'] or host.get('SecurityOpt') not in (['no-new-privileges'],['no-new-privileges:true']):raise ValueError('Existing preview isolation differs')
    ports=host.get('PortBindings') or {};expected={'18094/tcp':'18094','18095/tcp':'18095'} if role=='gateway' else {}
    if set(ports)!=set(expected) or any(not isinstance(entries,list) or not entries or any(item.get('HostPort')!=expected[key] or item.get('HostIp','') not in ('','0.0.0.0','::') for item in entries) for key,entries in ports.items()):raise ValueError('Existing preview ports differ')
    values=runtime.get('Env',[])
    expected_env=[common[index+1] for index,arg in enumerate(common) if arg=='--env']
    if role=='gateway':expected_env+=list(GATEWAY_ENV)
    for value in expected_env:
        key=value.split('=',1)[0]+'='
        if [item for item in values if item.startswith(key)]!=[value]:raise ValueError('Existing preview environment differs')
    if not pg.rollback_environment_matches(row,api['STACK']):raise ValueError('Existing preview database environment differs')
    # Validate both members before stopping either, including the actual old image.
    if pg.container_shutdown(api,row,role) is None:raise ValueError('Existing preview shutdown contract missing')

def verify_release_proof(pg,api,image,common,release):
    approval=approval_for(release);pg.verify_candidate_image(api['inspect_image'](image),approval,image)
    proof=pg.image_proof(api,image,common)
    if any(proof.get(key)!=release[key] for key in PROOF_KEYS) or proof.get('revision')!=release['revision']:raise ValueError('Preview real preflight binding mismatch')
    pg.verify_candidate_image(api['inspect_image'](image),approval,image)

def deploy(image,config,pg,api):
    # No production deploy(), activation(), source fence, image pull or load.
    validate({'action':'deploy','image':image},config)
    name=api['NAME'];stack=api['STACK']
    if name!=NAME or stack!=STACK:raise ValueError('Preview composition scope changed')
    release=approved_release(config);previous=approved_release(config,True);approval=approval_for(release)
    pg.verify_candidate_image(api['inspect_image'](image),approval,image)
    common,budgets=pg.configuration(config,stack,isolated_preview=True);common+=['--label','com.harbor.preview=isolated']
    current={target:api['inspect_container'](target) for target in (name,name+'-worker')}
    existing=[row for row in current.values() if row]
    old=bool(existing and not all(owned(row,image,approval) for row in existing))
    current_release=previous if old else release
    if old and (not previous or len(existing)!=2):raise ValueError('Previous preview release is not fully approved')
    current_image=release_image(config,current_release);current_approval=approval_for(current_release)
    for target,row in current.items():
        if row:verify_member(row,target,current_image,current_approval,common,config,pg,api)
    if api['inspect_container'](name+'-postgres-check'):raise ValueError('Retained preview preflight requires administrator inspection')
    for port in (18094,18095):
        bindings=(current[name] or {}).get('HostConfig',{}).get('PortBindings',{}) or {}
        owns=any(item.get('HostPort')==str(port) for entries in bindings.values() for item in (entries or []))
        if not owns and api['run']('/usr/bin/ss','-lntH','sport = :'+str(port)).stdout.strip():raise ValueError('Preview port is occupied')
    if old:verify_release_proof(pg,api,current_image,common,current_release)
    verify_release_proof(pg,api,image,common,release)
    if not old and len(existing)==2 and all(row.get('State',{}).get('Running') and row['State'].get('Health',{}).get('Status')=='healthy' for row in existing):
        pg.verify_started_composition(api,image,config,int(time.time()*1000),approval)
        return {'previewDeployed':True,'resumed':True,'productionMigrationVerified':False,'productionActivationIssued':False}
    for target,row in current.items():
        if not row:continue
        state=row.get('State',{});never_started=state.get('Running') is False and state.get('Status')=='created' and state.get('StartedAt')=='0001-01-01T00:00:00Z' and not any(state.get(k) for k in ('Paused','Restarting','Dead','OOMKilled'))
        if not never_started:pg.stop_confirmed(api,target,row,'gateway' if target==name else 'worker',[])
    for target,row in current.items():
        if not row:continue
        fresh=api['inspect_container'](target)
        verify_member(fresh,target,current_image,current_approval,common,config,pg,api)
        if fresh['Id']!=row['Id'] or fresh.get('State',{}).get('Running') is not False:raise ValueError('Preview changed after stop; retained')
    for row in current.values():
        if row:api['docker']('rm',row['Id'])
    started=int(time.time()*1000)
    for target,kind,entry in [(name,'gateway','postgres-gateway.mjs'),(name+'-worker','worker','postgres-worker.mjs')]:
        budget=budgets[kind];shutdown=pg.shutdown_configuration(config.get('postgres_shutdown'));stop_ms=shutdown['gateway_drain_ms']+shutdown['cleanup_grace_ms'] if kind=='gateway' else shutdown['worker_stop_ms']
        args=['run','-d','--entrypoint','','--stop-signal','SIGTERM','--name',target,'--label','com.aistrong.project='+name,'--label','com.harbor.shutdown-contract='+pg.SHUTDOWN_CONTRACT,'--label','com.harbor.shutdown-role='+kind,'--stop-timeout',str((stop_ms+999)//1000),'--restart','unless-stopped','--memory',str(budget['memory_mib'])+'m','--cpus',str(budget['cpus']),'--pids-limit',str(budget['pids']),*common,'--mount','type=bind,src='+stack+'/pg-data,dst=/app/data','--mount','type=bind,src='+stack+'/runtime,dst=/app/runtime']
        if kind=='gateway':args+=[part for value in GATEWAY_ENV for part in ('--env',value)]+['--publish','18094:18094','--publish','18095:18095']
        else:args+=['--health-cmd','node /app/ci/postgres-preflight.mjs --worker-health','--health-interval','15s','--health-timeout','5s','--health-start-period','30s']
        api['docker'](*args,image,'node','/app/'+entry)
    # Any failure deliberately retains only this independent preview composition.
    pg.verify_started_composition(api,image,config,started,approval)
    return {'previewDeployed':True,'resumed':False,'productionMigrationVerified':False,'productionActivationIssued':False}

def main():
    os.umask(0o077)
    if os.getuid()!=0:raise ValueError('Root preview entry required')
    data=sys.stdin.buffer.read(4097)
    if len(data)>4096:raise ValueError('Preview request too large')
    protected_file(CONFIG,0o600);config=json.loads(Path(CONFIG).read_text());image=validate(json.loads(data),config);pg=load_postgres(config)
    # Independent lock; no production lock or resource group is acquired.
    with open('/run/harbor-scale-preview-deploy.lock','w') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        print(json.dumps(deploy(image,config,pg,globals()),sort_keys=True))
if __name__=='__main__':
    try:main()
    except Exception as error:
        print('Preview preparation/deployment failed; isolated materials retained ('+type(error).__name__+')',file=sys.stderr);sys.exit(1)
