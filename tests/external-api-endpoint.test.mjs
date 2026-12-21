import test from 'node:test';
import assert from 'node:assert/strict';
import {externalApiEndpoint} from '../external-api-endpoint.mjs';
import {createResponsesTransport} from '../responses.mjs';

test('external API preserves path prefixes and rejects credential-bearing URLs',()=>{
  assert.equal(externalApiEndpoint('https://example.org'),'https://example.org/v1');
  assert.equal(externalApiEndpoint('https://example.org/tenant/v1/'),'https://example.org/tenant/v1');
  for (const url of ['','http://example.org','https://key@example.org','https://example.org/?token=sample','https://example.org/v1/responses']) assert.throws(()=>externalApiEndpoint(url));
});

test('catalog requests use the endpoint of the credential account and refuse redirects',async()=>{
  const calls=[];
  const client=createResponsesTransport({apiKeyMode:true,credentials:async(_,id)=>({token:'sample-'+id,...(id==='external'?{baseUrl:'https://relay.example/tenant/v1'}:{})}),fetchImpl:async(url,options)=>{
    calls.push([url,options.headers.Authorization,options.redirect]);
    return new Response(JSON.stringify({data:[{id:'sample-model'}]}));
  }});
  for(const home of ['external','official']) await client.models({home});
  assert.deepEqual(calls,[['https://relay.example/tenant/v1/models','Bearer sample-external','error'],['https://api.openai.com/v1/models','Bearer sample-official','error']]);
});
