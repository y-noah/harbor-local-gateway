import test from 'node:test';
import assert from 'node:assert/strict';
import {captureRequestContext,captureRequestContextAsync} from '../recording-request-context.mjs';
import {createRecordingInputDiagnostics} from '../recording-input-diagnostics.mjs';
const field='internal_chat_message_metadata_passthrough';
const privateField=value=>Object.defineProperty(value,field,{enumerable:true,get(){assert.fail('private metadata getter was read');}});
const text={type:'input_text',text:'safe fixture'};
test('known item private envelopes are intentionally omitted without ever reading their values',async()=>{
  const originals=[{type:'message',role:'user',content:[text]},{type:'agent_message',author:'user',recipient:'assistant',content:[text]},
    {type:'reasoning',summary:[]},{type:'function_call',name:'lookup',call_id:'test',arguments:'{}'},
    {type:'function_call_output',call_id:'test',output:'safe result'},{type:'custom_tool_call',name:'lookup',call_id:'custom',input:'test'},
    {type:'custom_tool_call_output',call_id:'custom',output:'safe result'}];
  for(const item of originals){
    const diagnostics=createRecordingInputDiagnostics({enabled:true}),clean=captureRequestContext({input:[item]});
    assert.equal(clean.state,'complete',item.type);
    const result=await captureRequestContextAsync({input:[privateField({...item})]},{onUnsupportedInputShape:diagnostics.beginRequest()});
    assert.deepEqual(result.components,clean.components);assert.equal(result.state,'complete',item.type);
    assert.deepEqual(diagnostics.status().groups,[{location:'excluded_private_metadata',slot:'item',protocol:item.type,field,count:1}]);diagnostics.close();
  }
});
test('unknown siblings, unsupported variants and misplaced private metadata stay partial; names and values do not reach diagnostics',()=>{
  const sentinel='NOT_A_PUBLIC_FIELD_OR_A_VALUE',diag=createRecordingInputDiagnostics({enabled:true});
  const cases=[
    {item:privateField({type:'message',role:'user',content:[text],[sentinel]:sentinel}),reason:'unsupported_field'},
    {item:{type:'message',role:'user',content:[privateField({...text})]},reason:'unsupported_field'},
    {item:privateField({type:'future_item',content:[text]}),reason:'unsupported_input'},
    {item:privateField({type:'item_reference',id:'synthetic'}),reason:'unsupported_field'}
  ];
  for(const {item,reason} of cases){
    const result=captureRequestContext({input:[item]},{onUnsupportedInputShape:diag.beginRequest()});
    assert.equal(result.state,'incomplete');assert.ok(result.reasons.includes(reason),JSON.stringify(result.reasons));
    assert.ok(!JSON.stringify(result.components).includes(sentinel));
  }
  const inherited=Object.create({location:'unsupported_field',slot:'item',protocol:'message',field:'other'});
  for(const name of ['secretA','secretB','secretC','secretD'])inherited[name]=sentinel;
  assert.equal(diag.beginRequest()(inherited),false);
  assert.ok(!JSON.stringify(diag.status()).includes(sentinel));
  assert.ok(diag.status().groups.some(g=>g.location==='unsupported_field'&&g.field==='other'));
});
