import test from 'node:test';
import assert from 'node:assert/strict';
import {imageApiPlan} from '../image-capabilities.mjs';
import {createResponsesTransport,validateCodexJson} from '../responses.mjs';

const official={auth_mode:'openai_api'};
const provider={...official,external_api_base_url:'https://images.example/v1',platform_models:'["gpt-image-2"]'};
const bridge={...provider,external_api_base_url:'https://api.aiwelink.cc/v1',platform_models:'["gpt-image-2","gpt-6.2-sol"]'};
const payload={model:'gpt-image-2',prompt:'hello',images:[{image_url:'data:image/png;base64,eA=='}]};
const path='/images/edits';

test('image plan depends on protocol, catalog and shape, not a global host allowlist',()=>{
 assert.equal(imageApiPlan({auth_mode:'subscription'},payload),null);
 for(const account of [official,provider,bridge,{...bridge,platform_models:provider.platform_models}])
  assert.equal(imageApiPlan(account,payload).mode,'native');
 for(const account of [{...provider,platform_models:'broken'},{...provider,platform_models:'[]'},
   {...provider,platform_config:'{"external_protocol":"messages"}'},{...provider,platform_config:'{"provider_family":"gemini"}'},
   {...provider,external_api_base_url:'http://unsafe.example'}])
   assert.equal(imageApiPlan(account,payload),null);
 for(const extra of [{n:0},{n:1.5},{mask:{file_id:'private'}},{previous_request_id:'private'},{store:true},{stream:true}]){
   assert.equal(imageApiPlan(bridge,{...payload,...extra}),null);
 }
 for(const image of [{image_url:'https://example.test/a.png'},{file_id:'private'}]){
  assert.throws(()=>validateCodexJson({...payload,images:[image]},path),{code:'invalid_image_reference'});
 }
});

test('official and third-party Images pass native edits through once, preserving image metering',async()=>{
 for(const account of [official,provider,bridge]){
  const calls=[];
  const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl:account.external_api_base_url}),
    fetchImpl:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return Response.json({data:[{b64_json:'eA=='}],usage:{input_tokens:7,output_tokens:9}});}});
  const result=await transport.runJson({path,payload,imagePlan:imageApiPlan(account,payload)});
  assert.deepEqual(calls,[{url:(account.external_api_base_url??'https://api.openai.com/v1')+path,body:payload}]);
  assert.deepEqual([result.input,result.output,result.usageKnown],[7,9,true]);
 }
});

test('endpoint changes abort before dispatch, partial batches and upstream rejections never replay',async()=>{
 let calls=0,dispatched=0;
 const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl:provider.external_api_base_url}),
   fetchImpl:async()=>++calls===1?Response.json({data:[{b64_json:'eA=='}]}):Response.json({error:{code:'bad_route'}},{status:404})});
 const run=account=>transport.runJson({path,payload:{...payload,n:2},imagePlan:imageApiPlan(account,{...payload,n:2}),onDispatch:()=>dispatched++});
 await assert.rejects(run(bridge),{code:'upstream_configuration'});assert.equal(dispatched,0);
 await assert.rejects(run(provider),{code:'upstream_protocol'});assert.equal(calls,1);
 await assert.rejects(run(provider),{upstreamHttpStatus:404});assert.equal(calls,2);
});

test('subscription and AiWeLink keep separate origins and credentials on both image operations',async()=>{
 for(const apiKeyMode of [true,false]){
  const calls=[];
  const transport=createResponsesTransport({apiKeyMode,credentials:async()=>({token:'fixture',accountId:'subscription-id',baseUrl:bridge.external_api_base_url}),
   fetchImpl:async(url,options)=>{
    calls.push(url);
    assert.equal(options.headers['ChatGPT-Account-ID'],apiKeyMode?undefined:'subscription-id');
    return Response.json({data:[{b64_json:'eA=='}]});
   }});
  for(const [route,body] of [[path,payload],['/images/generations',{model:payload.model,prompt:'draw'}]]){
   const result=await transport.runJson({path:route,payload:body,imagePlan:apiKeyMode?imageApiPlan(bridge,body):null});
   assert.equal(result.usageKnown,false);
  }
  const base=apiKeyMode?bridge.external_api_base_url:'https://chatgpt.com/backend-api/codex';
  assert.deepEqual(calls,[base+path,base+'/images/generations']);
 }
});
