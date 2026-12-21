import test from 'node:test';
import assert from 'node:assert/strict';
import {protectedFileReason} from '../protected-file-input.mjs';

test('desktop file references are recognized before reading contents', () => {
  for (const ext of ['doc','DOCX','pdf','png']) {
    const text = '# Files mentioned by the user:\n\n## example.' + ext + ': C:/sample/example.' + ext + '\n\n## My request:\n继续';
    assert.equal(protectedFileReason({input:[{role:'user',content:[{type:'input_text',text}]}]}),'file_reference');
  }
  assert.equal(protectedFileReason({input:'PDF 怎么转 Word？'}),null);
  assert.equal(protectedFileReason({input:'# Files mentioned by the user:\n## rules.md: C:/rules.md\n## My request:\n## ask about sample.pdf'}),null);
});

test('screenshots and local document calls keep protection through replay', () => {
  assert.equal(protectedFileReason({input:[{role:'user',content:[{type:'input_image',image_url:'example'}]}]}),'attachment');
  assert.equal(protectedFileReason({input:[{type:'function_call',arguments:'{"cmd":"read example.docx"}'},{type:'function_call_output',output:'plain paragraph'},{role:'user',content:'继续'}]}),'tool_file_reference');
});

test('structured files with unknown references are protected, Markdown and ordinary prose stay ordinary',()=>{
 const input=part=>({input:[{role:'user',content:[part]}]});
 assert.equal(protectedFileReason(input({type:'input_file',file_id:'sample-id'})),'attachment');
 assert.equal(protectedFileReason(input({type:'input_file',filename:'public.md',file_data:'sample'})),null);
 assert.equal(protectedFileReason(input({type:'input_file',filename:'sample.txt',file_data:'data:application/pdf;base64,Zg=='})),'attachment');
 assert.equal(protectedFileReason(input({type:'input_text',text:'Can PDF become DOCX?'})),null);
});

test('missing tool calls alone are not evidence of file content',()=>{
 const result={type:'function_call_output',call_id:'read-result',output:'a paragraph'};
 assert.equal(protectedFileReason({input:[result]}),null);
 assert.equal(protectedFileReason({input:[{...result,output:'# Files mentioned by the user:\n## notes.pdf: C:/notes.pdf'}]}),'file_reference');
 assert.equal(protectedFileReason({input:[{type:'function_call',call_id:'read-result',arguments:'{"query":"hello"}'},result]}),null);
 assert.equal(protectedFileReason({input:'# Files mentioned by the user:\n## notes.pdf: C:/notes.pdf'},['word']),null);
});

test('configured file families are independent even with three selected',()=>{
 const types=['sheet','slides','archive'];
 const reference=ext=>({input:'# Files mentioned by the user:\n## example.'+ext+': /tmp/example.'+ext});
 for(const ext of ['xlsx','et','pptx','dps','7z'])assert.equal(protectedFileReason(reference(ext),types),'file_reference');
 for(const ext of ['pdf','docx','png','md'])assert.equal(protectedFileReason(reference(ext),types),null);
 for(const [family,ext] of [['text','txt'],['markdown','md']]){
   assert.equal(protectedFileReason(reference(ext)),null);
   assert.equal(protectedFileReason(reference(ext),[family]),'file_reference');
 }
 const mimeFile={input:[{role:'user',content:[{type:'input_file',filename:'blob',file_data:'data:text/csv;base64,QQ=='}]}]};
 assert.equal(protectedFileReason(mimeFile,types),'attachment');
 assert.equal(protectedFileReason(mimeFile,['pdf']),null);
});
