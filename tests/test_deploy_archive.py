import importlib.util
import io
import json
import os
import subprocess
from pathlib import Path
import tarfile
import tempfile
import unittest
import socket
import stat
import threading
import time
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
import test_deploy_postgres as base

ROOT=Path(__file__).parents[1]
spec=importlib.util.spec_from_file_location('prepare',ROOT/'ci'/'prepare-image-archive.py')
prepare=importlib.util.module_from_spec(spec);spec.loader.exec_module(prepare)
IMAGE='registry.test/gateway/harbor-local-gateway:'+'a'*40

class ArchivePreparationTests(unittest.TestCase):
    def source(self,path,image=IMAGE,layer='layer.tar',link_target=None):
        with tarfile.open(path,'w') as archive:
            files={'manifest.json':json.dumps([{'RepoTags':[image],'Config':'config.json','Layers':[layer]}]).encode(),
                   'config.json':b'{}',layer:b'layer','legacy/VERSION':b'1.0','legacy/json':b'{}'}
            for name,data in files.items():
                if name==layer and link_target is not None:continue
                member=tarfile.TarInfo(name);member.size=len(data);archive.addfile(member,io.BytesIO(data))
            link=tarfile.TarInfo(layer if link_target is not None else 'legacy/layer.tar')
            link.type=tarfile.SYMTYPE;link.linkname=link_target or '../layer.tar';archive.addfile(link)

    def test_skopeo_legacy_metadata_is_omitted_without_extracting_links(self):
        with tempfile.TemporaryDirectory() as directory:
            source,target=Path(directory)/'source.tar',Path(directory)/'prepared.tar'
            self.source(source);prepare.prepare(source,target,IMAGE)
            with tarfile.open(target) as archive:
                self.assertEqual(archive.getnames(),['manifest.json','config.json','layer.tar'])
                self.assertTrue(all(member.isfile() for member in archive))
            self.assertFalse((Path(directory)/'legacy').exists())

    def test_foreign_tag_traversal_and_referenced_symlink_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            source,target=Path(directory)/'source.tar',Path(directory)/'prepared.tar'
            for image,layer,link in [('registry.test/other:latest','layer.tar',None),(IMAGE,'../outside',None),(IMAGE,'layer.tar','/etc/shadow')]:
                self.source(source,image,layer,link)
                with self.subTest(image=image,layer=layer,link=link),self.assertRaises(ValueError):prepare.prepare(source,target,IMAGE)
                self.assertFalse(target.exists())
                self.assertEqual(sorted(p.name for p in Path(directory).iterdir()),['source.tar'])

class InstalledReleaseCiPreparationTests(unittest.TestCase):
 def test_final_ci_preparation_shell_cache_hit_miss_and_failure(self):
  text=(ROOT/'.gitlab-ci.yml').read_text();job=text.split('deploy_gateway_entry_installed_testing:',1)[1].split('\nprepare_gateway_image_testing:',1)[0]
  block=job.split('  before_script:\n    - |\n',1)[1].split('    - install -d',1)[0]
  script='\n'.join(line[6:] for line in block.splitlines())
  for mode in ['installed','cache','network','failure']:
   with self.subTest(mode=mode),tempfile.TemporaryDirectory() as directory:
    prefix='''set -e
command() { if [ "$1" = -v ] && { [ "$2" = bash ] || [ "$2" = ssh ]; }; then [ "$MODE" = installed ] || [ -e "$CI_PROJECT_DIR/installed" ]; else builtin command "$@"; fi; }
sed() { :; }
apk() { printf '%s\\n' "$*" >> "$CI_PROJECT_DIR/apk-calls"; case "$*" in *--no-network*) [ "$MODE" = cache ] || return 1;; *) [ "$MODE" != failure ] || return 1;; esac; touch "$CI_PROJECT_DIR/installed"; }
'''
    result=subprocess.run(['bash','-c',prefix+script],env={**os.environ,'CI_PROJECT_DIR':directory,'MODE':mode},text=True,capture_output=True,timeout=5)
    self.assertEqual(result.returncode==0,mode!='failure',result.stderr)
    if mode=='failure':self.assertNotIn('"state":"completed"',result.stdout)
    else:self.assertIn('"state":"completed"',result.stdout)
    calls=(Path(directory)/'apk-calls').read_text().splitlines() if (Path(directory)/'apk-calls').exists() else []
    self.assertEqual(len(calls),0 if mode=='installed' else 1 if mode=='cache' else 2)

w = base.wrapper


@contextmanager
def daemon(handler):
    with tempfile.TemporaryDirectory(prefix='harbor-inspect-') as directory:
        path = Path(directory) / 'docker.sock'
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(path));listener.listen(1);listener.settimeout(2)
        calls = []
        def serve():
            try:
                peer, _ = listener.accept()
                with peer:
                    peer.settimeout(2);request = b''
                    while b'\r\n\r\n' not in request and len(request) < 8192:
                        part = peer.recv(1024)
                        if not part:return
                        request += part
                    calls.append(request.split(b'\r\n',1)[0])
                    handler(peer)
            except (OSError, TimeoutError):pass
        worker = threading.Thread(target=serve, daemon=True);worker.start()
        def identity():
            info = path.lstat();return info.st_dev, info.st_ino, info.st_ctime_ns
        try:
            with patch.object(w,'DOCKER_INSPECT_SOCKET',path),patch.object(w,'docker_inspect_socket_identity',side_effect=identity),patch.object(w,'docker',side_effect=AssertionError('CLI must not be used')):
                yield calls
        finally:
            listener.close();worker.join(3)
            if worker.is_alive():raise AssertionError('synthetic daemon thread did not exit')


def reply(status,value,extra=b''):
    raw = json.dumps(value).encode()
    return lambda peer:peer.sendall(b'HTTP/1.1 '+str(status).encode()+b' Test\r\nContent-Type: application/json\r\nContent-Length: '+str(len(raw)).encode()+b'\r\n'+extra+b'\r\n'+raw)


class ContainerInspectionTests(unittest.TestCase):
    def test_unix_get_preserves_inspection_object_without_cli(self):
        row={'Id':'a'*64,'Name':'/harbor-local-gateway','Config':{'Image':'synthetic','Env':['SYNTHETIC_ONLY=1']},'State':{'Running':False,'Status':'exited','ExitCode':0},'Mounts':[]}
        with daemon(reply(200,row,b'Connection: close\r\n')) as calls:
            self.assertEqual(w.inspect_container('harbor-local-gateway'),row)
        self.assertEqual(calls,[b'GET /containers/harbor-local-gateway/json HTTP/1.1'])

    def test_only_exact_daemon_not_found_is_absence(self):
        for status,value,missing in [(404,{'message':'No such container: missing'},True),(404,{'message':'No such container: other'},False),(404,{'message':'page not found'},False),(403,{'message':'denied'},False),(500,{'message':'SYNTHETIC_PRIVATE'},False),(200,{'Id':'a','Config':{},'State':{'Running':'false'}},False)]:
            with self.subTest(status=status,value=value),daemon(reply(status,value)):
                if missing:self.assertIsNone(w.inspect_container('missing'))
                else:
                    with self.assertRaises(RuntimeError) as error:w.inspect_container('missing')
                    self.assertNotIn('SYNTHETIC_PRIVATE',str(error.exception))

    def test_explicit_http_rejection_with_stalled_body_is_not_retryable(self):
        release = threading.Event()
        def denied(peer):
            peer.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\nConnection: close\r\n\r\n')
            release.wait(1)
        with daemon(denied),patch.object(w,'DOCKER_INSPECT_TIMEOUT',.04):
            try:
                with self.assertRaises(RuntimeError) as error:w.inspect_container('synthetic')
                self.assertFalse(getattr(error.exception,'container_inspection_retryable',False))
            finally:release.set()

    def test_invalid_names_fail_before_connect(self):
        for name in ['../x','/name','x?all=1','x\r\nPOST /','',None,'a'*257]:
            with self.subTest(name=name),patch.object(w,'docker_inspect_socket_identity',side_effect=AssertionError('must not inspect socket')),self.assertRaises(ValueError):w.inspect_container(name)

    def test_response_size_and_socket_replacement_fail_closed(self):
        with daemon(reply(200,{'private':'x'*100})),patch.object(w,'DOCKER_INSPECT_MAX_BYTES',32),self.assertRaises(RuntimeError):w.inspect_container('synthetic')
        with daemon(reply(404,{'message':'No such container: synthetic'})),patch.object(w,'docker_inspect_socket_identity',side_effect=[(1,2,3),(1,4,5)]),self.assertRaises(RuntimeError):w.inspect_container('synthetic')

    def test_drip_body_with_connection_close_has_total_deadline(self):
        def drip(peer):
            peer.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n')
            for _ in range(30):
                peer.sendall(b' ');threading.Event().wait(.02)
        with daemon(drip),patch.object(w,'DOCKER_INSPECT_TIMEOUT',.08):
            started=time.monotonic()
            with self.assertRaises(RuntimeError) as error:w.inspect_container('synthetic')
            self.assertTrue(getattr(error.exception,'container_inspection_retryable',False))
            self.assertLess(time.monotonic()-started,.6)

    def test_drip_headers_have_total_deadline(self):
        def drip(peer):
            peer.sendall(b'HTTP/1.1 200 OK\r\nX-Synthetic: ')
            for _ in range(30):
                peer.sendall(b'x');threading.Event().wait(.02)
        with daemon(drip),patch.object(w,'DOCKER_INSPECT_TIMEOUT',.08):
            started=time.monotonic()
            with self.assertRaises(RuntimeError) as error:w.inspect_container('synthetic')
            self.assertTrue(getattr(error.exception,'container_inspection_retryable',False))
            self.assertLess(time.monotonic()-started,.6)

    def test_untrusted_socket_refused(self):
        parent=SimpleNamespace(lstat=lambda:SimpleNamespace(st_mode=stat.S_IFDIR|0o755,st_uid=0))
        good={'st_mode':stat.S_IFSOCK|0o660,'st_uid':0,'st_nlink':1,'st_dev':1,'st_ino':2,'st_ctime_ns':3}
        for changes in [{'st_uid':1000},{'st_mode':stat.S_IFSOCK|0o666},{'st_mode':stat.S_IFLNK|0o777},{'st_nlink':2}]:
            fake=SimpleNamespace(parents=[parent],lstat=lambda:SimpleNamespace(**{**good,**changes}))
            with patch.object(w,'DOCKER_INSPECT_SOCKET',fake),self.assertRaises(RuntimeError):w.docker_inspect_socket_identity()
        fake=SimpleNamespace(parents=[parent],lstat=lambda:SimpleNamespace(**good))
        with patch.object(w,'DOCKER_INSPECT_SOCKET',fake):self.assertEqual(w.docker_inspect_socket_identity(),(1,2,3))



if __name__=='__main__':unittest.main()
