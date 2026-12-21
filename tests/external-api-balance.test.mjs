import test from 'node:test';
import assert from 'node:assert/strict';
import {createExternalApiBalances} from '../external-api-balance.mjs';

test('verified external USD balances are cached by the account and credential revision',async()=>{
  let at=500000,epoch=1,requests=0,supported=true;
  const reader=createExternalApiBalances({
    clock:()=>at,
    listAccounts:async()=>[{id:'provider',route_epoch:epoch}],
    readCredential:async()=>({baseUrl:'https://provider.example/v1',token:'synthetic'}),
    fetchImpl:async(url,options)=>{
      requests++;
      assert.equal(url,'https://provider.example/v1/usage');
      assert.equal(options.headers.authorization,'Bearer synthetic');
      assert.equal(options.redirect,'error');
      return Response.json(supported?{balance:1600.976488,unit:'USD',isValid:true}:{balance:580,unit:'tokens'});
    }
  });
  assert.equal(reader.read('provider',epoch),null);
  await Promise.all([reader.refresh(),reader.refresh()]);
  assert.equal(requests,1);
  assert.deepEqual(reader.read('provider',epoch),{amount:1600.976488,currency:'USD',checked_at:500000});
  assert.equal(reader.read('other',epoch),null);
  at+=30000;
  await reader.refresh();
  assert.equal(requests,1);
  epoch++;
  supported=false;
  assert.equal(reader.read('provider',epoch),null);
  await reader.refresh();
  assert.equal(requests,2);
  assert.equal(reader.read('provider',epoch),null);
});

test('provider errors do not show zero and a last valid observation expires',async()=>{
  let at=0,configured=true,fetchCount=0;
  const reader=createExternalApiBalances({
    clock:()=>at,
    listAccounts:async()=>configured?[{id:'provider',route_epoch:1}]:[],
    readCredential:async()=>({baseUrl:'https://provider.example/v1/',token:'synthetic'}),
    fetchImpl:async()=>++fetchCount===1?Response.json({balance:0,unit:'USD'}):new Response(null,{status:503})
  });
  await reader.refresh();
  assert.equal(reader.read('provider',1).amount,0);
  at=60000;
  await reader.refresh();
  assert.equal(reader.read('provider',1).checked_at,0);
  at=180001;
  assert.equal(reader.read('provider',1),null);
  configured=false;
  await reader.refresh();
  assert.equal(reader.read('provider',1),null);
});
