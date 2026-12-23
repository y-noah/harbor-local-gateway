import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,usageWindow} from '../store.mjs';
import {parseOfficialPrices,quoteReference,pricingPublication,estimatedPriceRange,publicUsage,exactUsd,referenceMetric} from '../pricing.mjs';
import {requestsReader,requestObservation} from '../observability.mjs';
import {modelReleaseSource} from '../model-release-dates.mjs';
import seed from '../pricing-data.mjs';
const official=readFileSync(new URL('./fixtures/pricing-standard.md',import.meta.url),'utf8');
const completed=(model,input,output=0,cached=0)=>({model,input,output,cached,started:Date.now(),ended:Date.now(),status:'ok',usage_unknown:0});
function fixture(t,options={}){
 const store=new Store(':memory:',{pricingOptions:{fetchImpl:async()=>new Response(official),...options}});t.after(()=>store.close());
 const m=store.createMember('Fixture',null,null),employee=store.authenticate(m.secret);
 const add=(model,input,output=0,cached=0,extra={})=>{const id=store.observe(employee,'synthetic','fixture',model);store.finish(id,{input,output,cached,...extra});return id;};
 return {store,add,employee};
}
test('滚动参考用量按毫秒取两端，首页与每日用量按自然日独立统计',t=>{
 const {store,add,employee}=fixture(t),at=Date.parse('2026-11-03T12:00:00+08:00'),week=7*86400000;
 for(const [offset,input] of [[-week,1000000],[-week+1,2000000],[0,4000000],[1,8000000]]){
  const id=add('gpt-6.1-sol',input);store.run('UPDATE requests SET started=?,ended=? WHERE id=?',at+offset-1,at+offset,id);
 }
 const snapshot=store.snapshot(at),amount=snapshot.members[0].standard;
 assert.equal(amount.requests,2);assert.equal(amount.total_exact,'12');
 assert.deepEqual(snapshot.keys[0].standard,amount);
 assert.deepEqual(store.pricing.inWindow('member_id',employee.id,at),amount);
 assert.deepEqual(store.pricing.inWindow('key_id',employee.key_id,at),amount);
 assert.equal(snapshot.totals.standard.total_exact,'24');assert.equal(snapshot.daily[0].standard.total_exact,'24');
});
test('official Standard parsing keeps distinct cached rates and never substitutes Batch pricing',()=>{
 const rates=parseOfficialPrices(official);assert.equal(Object.keys(rates).length,37);assert.deepEqual(rates['gpt-6.1-sol'],{input:'2.00',cached:'0.10',output:'10.00'});assert.equal(rates['gpt-6-astra'].input,'10.00');
 const book={rates,aliases:[]};assert.equal(publicUsage(quoteReference(completed('gpt-6.1-sol',1000000,10000,800000),book)).total_exact,'0.58');assert.equal(publicUsage(quoteReference(completed('gpt-6-astra',1000000,10000,800000),book)).total_exact,'3.3');
 const future='| gpt-future | $6.00 | $30.00 | $0.30 | $7.50 | $15.00 | $12.00 | $45.00 | $0.60 | $15.00 | $30.00 |\n';assert.equal(parseOfficialPrices(official.replace('| gpt-6-astra |',future+'| gpt-6-astra |'))['gpt-future'].input,'6.00');
 assert.throws(()=>parseOfficialPrices(official.replace('Short context cached input','changed cache schema')),/字段已变化/);
});
test('missing usage, unavailable cache price and unknown aliases are not priced as zero',()=>{
 for(const model of ['codex-auto-review','constructor','toString','new-unpriced-model'])assert.equal(quoteReference(completed(model,100)).state,'unpriced');
 assert.equal(quoteReference({...completed('gpt-6.1-sol',0),usage_unknown:1}).state,'unmetered');assert.equal(quoteReference(completed('gpt-5.5-pro',100,1,1)).state,'unpriced');
 assert.equal(quoteReference(completed('gpt-6.1-sol',0)).totalAtoms,0n);assert.equal(quoteReference(completed('gpt-6.1-sol',1,0,2)).state,'unmetered');
});
test('official specialized context rows retain Standard short prices without long-context collisions',()=>{
 const text=readFileSync(new URL('./fixtures/pricing-specialized-context.md',import.meta.url),'utf8'),rates=parseOfficialPrices(text);
 assert.deepEqual(rates['gpt-6-cyber'],{input:'20.00',cached:'2.00',output:'100.00'});
 assert.deepEqual(rates['gpt-6-rosalind'],{input:'15.00',cached:'1.50',output:'75.00'});
 assert.deepEqual(rates['gpt-6.1-sol'],{input:'2.00',cached:'0.10',output:'10.00'});
 const longOnly=text.split('\n').filter(line=>!line.includes('gpt-6-cyber (short context)')).join('\n');
 assert.equal(Object.hasOwn(parseOfficialPrices(longOnly),'gpt-6-cyber'),false);
 const lines=text.split('\n'),short=lines.findIndex(line=>line.includes('gpt-6-cyber (short context)')),long=lines.findIndex(line=>line.includes('gpt-6-cyber (long context)'));
 [lines[short],lines[long]]=[lines[long],lines[short]];assert.deepEqual(parseOfficialPrices(lines.join('\n')),rates);
 const duplicate=lines.find(line=>line.includes('gpt-6-cyber (short context)'));
 lines.splice(long+1,0,duplicate.replace('$20.00','$21.00'));assert.throws(()=>parseOfficialPrices(lines.join('\n')),/冲突/);
});
test('specialized Standard text models are discovered without ingesting Fast, training or mixed-modality prices',()=>{
 const text=official+'\nStandard\n### Grouped Pricing Table data\n| Category | Model | Input | Output | Cached input |\n| --- | --- | --- | --- | --- |\n| Codex | gpt-5.3-codex | $1.75 | $14.00 | $0.175 |\n\nFast\n### Grouped Pricing Table data\n| Category | Model | Input | Output | Cached input |\n| --- | --- | --- | --- | --- |\n| Codex | gpt-5.3-codex | $3.50 | $28.00 | $0.35 |\n\nStandard\n| Model | Training | Input | Output | Cached input |\n| --- | --- | --- | --- | --- |\n| gpt-5.3-codex | $1 | $99 | $99 | $99 |\n\n| Model | Modality | Input | Output | Cached input |\n| --- | --- | --- | --- | --- |\n| mixed-image | Image | $8 | $30 | $2 |\n';
 const parsed=parseOfficialPrices(text);assert.deepEqual(parsed['gpt-5.3-codex'],{input:'1.75',cached:'0.175',output:'14.00'});assert.ok(!Object.hasOwn(parsed,'mixed-image'));assert.equal(Object.keys(parsed).length,38);
});
test('unlabelled sections cannot inherit Standard tier or the previous table columns',()=>{
 const text=official+'\n### Standard pricing data\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| synthetic-standard | $2.00 | $10.00 | $0.10 |\n\n### Grouped Pricing Table data\n| Model configuration | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| synthetic-unqualified | $9 | $90 | $1 |\n\n### Grouped Pricing Table data\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| synthetic-stale-tier | $8 | $80 | $1 |\n\nStandard\n### Grouped Pricing Table data\n| Category | Model | Input | Output | Cached input |\n| --- | --- | --- | --- | --- |\n| Text | synthetic-explicit | $3 | $15 | $0.30 |\n';
 const parsed=parseOfficialPrices(text);assert.equal(parsed['synthetic-standard'].input,'2.00');assert.equal(parsed['synthetic-explicit'].input,'3');
 assert.ok(!Object.hasOwn(parsed,'synthetic-unqualified'));assert.ok(!Object.hasOwn(parsed,'synthetic-stale-tier'));
 assert.throws(()=>parseOfficialPrices(text.replace('| synthetic-standard | $2.00 | $10.00 | $0.10 |','| synthetic-standard | $2.00 | $10.00 |')),/不完整/);
});
test('legal ATX heading levels and closing markers preserve the complete Standard model set',()=>{
 const expected=parseOfficialPrices(official);
 for(const level of [1,2,3,4,5,6])for(const closing of ['', ' ###']){
  const text=official.replace(/^### ((?:Standard|Batch|Fast|Ultrafast|Flex) pricing data)$/gm,(_,title)=>'#'.repeat(level)+' '+title+closing);
  assert.deepEqual(parseOfficialPrices(text),expected,level+closing);
  const extra='\nStandard\n#### Grouped Pricing Table data ####\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| synthetic-extra | $2 | $10 | $0.10 |\n';
  const parsed=parseOfficialPrices(text+extra);assert.equal(Object.keys(parsed).length,Object.keys(expected).length+1);for(const [name,rate] of Object.entries(expected))assert.deepEqual(parsed[name],rate);
  assert.throws(()=>parseOfficialPrices(text+extra.replace('synthetic-extra','gpt-6-astra')),/冲突/);
 }
});
test('price versions stay fixed across changes while unpriced data can be resolved by explicit dated mappings',t=>{
 const {store,add}=fixture(t);const prior=add('gpt-6.1-sol',1000000),unpriced=add('codex-auto-review',1000000),old=store.pricing.current();
 store.pricing.configure({expectedVersion:0,manualRates:{'gpt-6.1-sol':{input:'4',cached:'0.1',output:'10'}}});
 assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',prior)).total,2);assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',unpriced)).total,null);
 const newer=add('gpt-6.1-sol',1000000);assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',newer)).total,4);
 store.pricing.configure({expectedVersion:1,aliases:[{name:'codex-auto-review',target:'gpt-6.1-sol',from:0,to:null,source:'Synthetic explicit mapping evidence'}]});
 assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',unpriced)).total,4);assert.equal(store.pricing.backfill(),0);assert.equal(store.get('SELECT price_version FROM requests WHERE id=?',prior).price_version,old);
});
test('grouped request totals, key/account scopes and daily totals reconcile in reference USD with no raw statistics DTO',t=>{
 const {store,add,employee}=fixture(t);add('gpt-6.1-sol',1000000,10000,800000);add('gpt-6-astra',1000000,10000,800000);add('unknown-model',100,20);const snap=store.snapshot();
 assert.equal(snap.totals.standard.total_exact,'3.88');assert.equal(snap.totals.standard.unpriced,1);assert.equal(snap.totals.standard.state,'partial');assert.equal(snap.keys[0].standard.total_exact,'3.88');assert.equal(snap.members[0].standard.total_exact,'3.88');assert.equal(snap.daily[0].standard.total_exact,'3.88');
 assert.ok(!('tokens' in snap.totals));assert.ok(!('used' in snap.keys[0]));assert.ok(!('input' in snap.requests[0]));assert.ok(!('reserved' in snap.requests[0]));
 const result=requestsReader(store,{member:employee.id,model:'',status:'',page:1,pageSize:1});assert.equal(result.rows.length,1);assert.equal(result.summary.standard.total_exact,'3.88');assert.equal(result.byModel.reduce((n,r)=>n+(r.standard.total||0),0),3.88);assert.equal(result.byMember[0].standard.total_exact,'3.88');
 const filtered=requestsReader(store,{member:'',model:'gpt-6-astra',status:'',page:1,pageSize:25});assert.equal(filtered.summary.standard.total_exact,'3.3');assert.equal(filtered.summary.requests,1);
});
test('a response model is authoritative and a manual amount does not invent raw usage or add it twice',t=>{
 const {store,add}=fixture(t);const a=add('codex-auto-review',1000000,0,0,{actualModel:'gpt-6-astra'});assert.equal(requestObservation(store,a).standard.total,10);assert.equal(requestObservation(store,a).model,'gpt-6-astra');
 const manual=add('unknown',0,0,0,{usageKnown:false,status:'unknown'});store.run("UPDATE requests SET manual_cost_atoms='250000000000',status='reconciled' WHERE id=?",manual);
 const row=store.get('SELECT * FROM requests WHERE id=?',manual);assert.equal(row.input,0);assert.equal(row.usage_unknown,1);assert.equal(store.pricing.usage(row).adjustment,0.25);assert.equal(store.snapshot().totals.standard.total_exact,'10.25');
});
test('automatic source failure retains the prior version, successful refresh adds new models and respects manual overrides',async t=>{
 let text=official,failed=true,calls=0;const {store,add}=fixture(t,{fetchImpl:async url=>{if(url===modelReleaseSource)return new Response('synthetic unavailable release metadata',{status:503});calls++;return failed?new Response('<html>challenge</html>',{status:403}):new Response(text);}});const before=store.pricing.current();await store.pricing.refresh({force:true});assert.equal(store.pricing.current(),before);assert.match(store.pricing.status().state.error,/上次有效/);
 store.pricing.configure({expectedVersion:0,manualRates:{'gpt-6-astra':{input:'12',cached:'1',output:'50',source:'manual fixture'}}});const unknown=add('gpt-future',1000000);assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',unknown)).total,null);
 text=official.replace('| gpt-6-astra |','| gpt-future | $6.00 | $30.00 | $0.30 | $7.50 | $15.00 | $12.00 | $45.00 | $0.60 | $15.00 | $30.00 |\n| gpt-6-astra |');failed=false;await store.pricing.refresh({force:true});assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',unknown)).total,6);assert.equal(store.pricing.status().rates.find(r=>r.model==='gpt-6-astra').input,'12');assert.equal(calls,2);
 const stable=store.pricing.current();await store.pricing.refresh({force:true});assert.equal(store.pricing.current(),stable);
});
test('restart retains immutable prices and expired history does not reappear as zero reference consumption',t=>{
 const root=mkdtempSync(join(tmpdir(),'harbor-pricing-'));t.after(()=>rmSync(root,{recursive:true,force:true}));let store=new Store(join(root,'db.sqlite'));const member=store.createMember('fixture',null,null),id=store.observe(store.authenticate(member.secret),'synthetic','fixture','gpt-6.1-sol');store.finish(id,{input:1000000});const rev=store.get('SELECT price_version FROM requests WHERE id=?',id).price_version;store.close();store=new Store(join(root,'db.sqlite'));t.after(()=>store.close());assert.equal(store.get('SELECT price_version FROM requests WHERE id=?',id).price_version,rev);assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',id)).total,2);
 const at=Date.now()+8*86400000;store.pruneUsage(at);assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',id),at).state,'expired');assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',id),at).total,null);
});
test('integer price arithmetic preserves tiny values and aggregates beyond JavaScript integer precision',()=>{
 const value=quoteReference(completed('gpt-6-luna',1,0,1));assert.equal(exactUsd(value.totalAtoms),'0.00000001');const large=quoteReference(completed('gpt-6-astra',1000000000000,10000000000,800000000000));assert.ok(large.totalAtoms>BigInt(Number.MAX_SAFE_INTEGER));assert.equal(exactUsd(large.totalAtoms*3000n),'9900000000');
});
test('fee publication and unresolved-history backfill roll back together when persistence fails',t=>{
 const {store,add}=fixture(t),id=add('unresolved-fixture',100),before=store.pricing.current(),versions=store.get('SELECT COUNT(*) n FROM pricing_versions').n,run=store.run;
 store.run=function(sql,...args){if(sql.startsWith('UPDATE requests SET price_version=')&&sql.includes('AND price_version=?'))throw Error('synthetic persistence failure');return run.call(this,sql,...args);};
 try{assert.throws(()=>store.pricing.configure({expectedVersion:0,manualRates:{'unresolved-fixture':{input:'2',cached:'0.1',output:'10'}}}),/synthetic persistence/);}finally{store.run=run;}
 assert.equal(store.pricing.current(),before);assert.equal(store.pricing.status().settings.version,0);assert.equal(store.get('SELECT COUNT(*) n FROM pricing_versions').n,versions);assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',id)).total,null);assert.ok(!store.pricing.status().rates.some(r=>r.model==='unresolved-fixture'));
});
test('a missing rate supplied while a request runs is applied on completion even with sync disabled',t=>{
 const {store,employee}=fixture(t),future=store.observe(employee,'synthetic','fixture','new-model'),known=store.observe(employee,'synthetic','fixture','gpt-6.1-sol'),old=store.pricing.current();
 store.run("UPDATE requests SET status='running' WHERE id IN (?,?)",future,known);
 store.pricing.configure({expectedVersion:0,enabled:false,manualRates:{'new-model':{input:'6',cached:'0.3',output:'30'},'gpt-6.1-sol':{input:'4',cached:'0.1',output:'10'}}});
 const current=store.pricing.current();assert.notEqual(current,old);assert.equal(store.get('SELECT price_version FROM requests WHERE id=?',future).price_version,old);
 store.finish(future,{input:1000000,output:10000,cached:800000});store.finish(known,{input:1000000});
 assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',future)).total_exact,'1.74');assert.equal(store.get('SELECT price_version FROM requests WHERE id=?',future).price_version,current);
 assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',known)).total_exact,'2');assert.equal(store.get('SELECT price_version FROM requests WHERE id=?',known).price_version,old);
});
test('legacy aggregate-token settlements remain unknown across upgrade and old-writer rollback until USD reconciliation',t=>{
 const root=mkdtempSync(join(tmpdir(),'harbor-legacy-price-')),file=join(root,'db.sqlite');t.after(()=>rmSync(root,{recursive:true,force:true}));let store=new Store(file);
 const member=store.createMember('Fixture',null,null),id=store.observe(store.authenticate(member.secret),'synthetic','fixture','gpt-6.1-sol');store.finish(id,{usageKnown:false,status:'unknown'});
 // The old writer stores a whole manual token count as input; it is not a trustworthy input/output breakdown.
 store.run("UPDATE requests SET status='reconciled',usage_unknown=0,input=1000000,price_version=NULL WHERE id=?",id);store.close();store=new Store(file);
 assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',id)).state,'legacy_manual');assert.equal(store.snapshot().totals.standard.total,null);assert.equal(store.snapshot().totals.standard.unmetered,1);
 const rollback=store.observe(store.authenticate(member.secret),'synthetic','fixture','gpt-6.1-sol');store.finish(rollback,{usageKnown:false,status:'unknown'});store.close();
 store=new Store(file);store.run("UPDATE requests SET status='reconciled',usage_unknown=0,input=2000000 WHERE id=?",rollback);store.close();store=new Store(file);t.after(()=>store.close());
 assert.equal(store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',rollback)).state,'legacy_manual');assert.equal(store.snapshot().totals.standard.total,null);assert.equal(store.get('SELECT input FROM requests WHERE id=?',rollback).input,2000000);
});


test('遮住已有模型的缓存费率，仅已知缓存用量影响估算误差',()=>{
  const model='gpt-6.2-sol',rates=seed.rates;
  const masked={rates:{...rates,[model]:{...rates[model],cached:null}},
    estimateRanges:[{model,low:'gpt-6.1-terra',high:'gpt-6.1-sol'}]};
  for(const [input,cached,output] of [[1,1,0],[50000,1,20000],[1000000,1000000,0],[1000000,999999,50000]]){
    const row={model,input,cached,output,started:1,ended:2,status:'ok'};
    const truth=quoteReference(row,seed,'original');
    const observed=quoteReference(row,masked,'masked');
    const range=estimatedPriceRange(row,observed,masked);
    // Preserve input and output prices. Only the cached tokens have an unknown rate.
    assert.equal(observed.state,'unpriced');
    assert.equal(range.high_exact,exactUsd(truth.totalAtoms));
    assert.equal(range.low_exact,exactUsd(truth.totalAtoms-BigInt(cached)*50000n));
  }
  const uncached={model,input:1000000,cached:0,output:0,started:1,ended:2,status:'ok'};
  const quote=quoteReference(uncached,masked,'masked');
  assert.equal(quote.totalAtoms,quoteReference(uncached,seed).totalAtoms);
  assert.equal(estimatedPriceRange(uncached,quote,masked),null);
});

test('Gemini 3.1 Pro USD follows the official prompt threshold and pins previous books',()=>{
 const publication=pricingPublication({},{aliases:[],manualRates:{}});
 const book=JSON.parse(publication.json);
 const at=Date.UTC(2026,10,26),model='gemini/gemini-3.1-pro-preview-high';
 const request={billing_model:model,started:at,ended:at+1000,status:'ok',input:200000,cached:50000,output:10000};
 const priced=(row,bookForQuote=book)=>quoteReference(row,bookForQuote,publication.id,{includeUnitRates:true});
 const short=priced(request);
 assert.deepEqual(short.unitRates,{input:'2',cached:'0.20',output:'12'});
 assert.equal(exactUsd(short.totalAtoms),'0.43');
 const long=priced({...request,input:200001});
 assert.deepEqual(long.unitRates,{input:'4',cached:'0.40',output:'18'});
 assert.equal(exactUsd(long.totalAtoms),'0.800004');
 const tools=priced({...request,input:200001,billing_model:'gemini/gemini-3.1-pro-preview-customtools'});
 assert.equal(tools.totalAtoms,long.totalAtoms);
 const prior={...book,rates:{...book.rates}};
 delete prior.rates['google-standard/gemini-3.1-pro-preview-long'];
 assert.deepEqual(priced({...request,input:200001},prior).unitRates,short.unitRates);
 const override=pricingPublication({}, {aliases:[],manualRates:{[model]:{input:'5',cached:'6',output:'7'}}});
 assert.deepEqual(priced({...request,input:200001},JSON.parse(override.json)).unitRates,{input:'5',cached:'6',output:'7'});
});

test('Claude Haiku 5.5 uses the long-prompt rate after 100,000 input tokens including cache hits',async()=>{
 const {claudeReferenceRates}=await import('../claude-reference-prices.mjs');
 const book={rates:claudeReferenceRates};
 const row={model:'claude-haiku-5-5',started:1,ended:2,status:'ok',output:1,cached:60000};
 assert.equal(quoteReference({...row,input:100000},book).totalAtoms,4600500000n);
 assert.equal(quoteReference({...row,input:100001},book).totalAtoms,23003000000n);
});

test('image breakdown narrows estimates only for consistent uncached receipts',async()=>{
 const {imageUsageDetails}=await import('../request-metering-diagnostic.mjs');
 const row={model:'gpt-image-2',source_channel:'images/generations',ended:1,input:6,output:425,cached:0};
 const raw={total_tokens:431,input_tokens_details:{text_tokens:6,image_tokens:0,cached_tokens:0},output_tokens_details:{image_tokens:425,text_tokens:0,reasoning_tokens:0}};
 const estimate=(data,changes={})=>estimatedPriceRange({...row,...changes},{state:'unpriced',revision:'test'},{},imageUsageDetails(data,row));
 assert.equal(estimate(raw).low_exact,'0.01278');assert.equal(estimate(raw).high_exact,'0.01278');
 for(const data of [null,{...raw,total_tokens:430},{...raw,input_tokens_details:{text_tokens:5,image_tokens:0}},{...raw,output_tokens_details:{image_tokens:424}},{...raw,output_tokens_details:{image_tokens:425,reasoning_tokens:1}}]){
  assert.equal(estimate(data).high_exact,'0.012798');
 }
 assert.equal(estimate(raw,{cached:1}),null);
 assert.equal(estimate(raw,{usage_unknown:true}),null);
});
