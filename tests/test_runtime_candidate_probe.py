import importlib.util,json,subprocess,threading,unittest
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
spec=importlib.util.spec_from_file_location('candidate_probe',Path(__file__).parents[1]/'ci/postgres-upgrade-deploy.py');upgrade=importlib.util.module_from_spec(spec);spec.loader.exec_module(upgrade)

class CandidateProbeTests(unittest.TestCase):
 def setUp(self):
  self.ticket={'network':{'name':'owned','id':'network-id'}}
  self.row={'Id':'a'*64,'NetworkSettings':{'Networks':{'owned':{'NetworkID':'network-id'}}}}
 def test_real_http_preserves_host_rejection_and_admin_authentication(self):
  class Handler(BaseHTTPRequestHandler):
   def do_GET(self):
    status=403 if self.headers.get('Host')=='untrusted.invalid' else 401 if self.path=='/api/admin/state' else 200
    self.send_response(status);self.end_headers()
   def log_message(self,*args):pass
  server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever);thread.start()
  calls=[]
  def execute(args,timeout):
   calls.append(args);self.assertEqual(args[:5],['/usr/bin/docker','exec','a'*64,'node','-e']);self.assertEqual(timeout,10)
   options=json.loads(args[-1]);self.assertEqual(options['port'],8092);self.assertEqual(options['hostname'],'127.0.0.1')
   options['port']=server.server_port
   return subprocess.run(['node','-e',args[-2],json.dumps(options)],capture_output=True,text=True,check=True,timeout=timeout).stdout
  try:
   entry=SimpleNamespace(execute=execute)
   self.assertEqual(upgrade.probe(entry,self.ticket,self.row,8092,'/ready'),200)
   self.assertEqual(upgrade.probe(entry,self.ticket,self.row,8092,'/api/admin/state'),401)
   self.assertEqual(upgrade.probe(entry,self.ticket,self.row,8092,'/health',{'Host':'untrusted.invalid'}),403)
   self.assertEqual(len(calls),3)
  finally:server.shutdown();thread.join();server.server_close()
 def test_rejects_unknown_identity_network_and_scope_before_execution(self):
  entry=SimpleNamespace(execute=Mock())
  for change in [{'Id':'not-an-id'},{'NetworkSettings':{'Networks':{}}}]:
   with self.subTest(change=change),self.assertRaises(RuntimeError):upgrade.probe(entry,self.ticket,{**self.row,**change},8092,'/ready')
  for port,path,headers in [(8093,'/ready',None),(8092,'/arbitrary',None),(8092,'/ready',{'Authorization':'private'})]:
   with self.assertRaises(RuntimeError):upgrade.probe(entry,self.ticket,self.row,port,path,headers)
  entry.execute.assert_not_called()
 def test_timeout_and_malformed_status_cannot_pass_readiness(self):
  for value in [subprocess.TimeoutExpired('docker',10),RuntimeError('execution failed'),'','200\nsecret','999']:
   execute=Mock(side_effect=value) if isinstance(value,Exception) else Mock(return_value=value)
   self.assertEqual(upgrade.probe(SimpleNamespace(execute=execute),self.ticket,self.row,8092,'/ready'),0)

if __name__=='__main__':unittest.main()
