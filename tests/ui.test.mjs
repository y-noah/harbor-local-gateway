import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const snapshot=()=>({totals:{tokens:0,requests:0,success:0,reserved:0},accounts:[],members:[],daily:[],requests:[],busy:0,queue:0});
const accountMetadataSnapshot=()=>({...snapshot(),view:'accounts-meta',usageWindow:{start:1000,end:2000},capabilities:{accountListMetadata:true,accountStateView:true,sessionStateView:true},accounts:[{id:'account-one',name:'合成账号最新名称',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',route_epoch:3,quota_json:JSON.stringify({windows:[{minutes:10080,used:20,reset:3000}]})}],usagePending:true,balancingPending:true,accountPackagePolicy:{enabled:false,version:4}});
const accountDetailSnapshot=metadata=>({...metadata,view:'accounts',accounts:metadata.accounts.map(row=>({...row,standard:{total:42.5,requests:2,unmetered:0,unpriced:0}})),balancing:{settings:{weighted:true,failover:true,nightly:true,quietMinutes:5},transfers:{times:['12:00'],version:2,next:3000},strategy:{source:'hourly_percentage',package_policy:metadata.accountPackagePolicy},weights:{mode:'auto',configuration:{mode:'auto',version:2,weights:{}},accounts:metadata.accounts.map(row=>({id:row.id,effective:100,automatic:100}))}}});
const response=(body,status=200)=>({ok:status<400,status,json:async()=>body});
async function ui(fetcher,{restore=false}={}){
  const nodes=new Map(),handlers=new Map(),downloads=[],popups=[],timers=[],copied=[],intervals=[];
  const node=id=>{if(!nodes.has(id))nodes.set(id,{dataset:{},classList:{values:new Set(),add(v){this.values.add(v);},remove(v){this.values.delete(v);},toggle(){}},value:'',textContent:'',innerHTML:'',insertAdjacentHTML(_position,html){this.innerHTML=html+this.innerHTML;},open:false,close(){this.open=false;},showModal(){this.open=true;}});return nodes.get(id);};
  class BrowserURL extends URL{static createObjectURL(){return 'blob:test-only';}static revokeObjectURL(){}}
  const context=vm.createContext({Blob,AbortController,URLSearchParams,crypto:globalThis.crypto,navigator:{clipboard:{writeText:async value=>copied.push(value)}},document:{querySelector:node,querySelectorAll:()=>[],addEventListener(type,handler){handlers.set(type,handler);},createElement(){return {click(){downloads.push(this.download);}};},activeElement:{tagName:'BODY'}},URL:BrowserURL,window:{open(){const popup={closed:false,close(){this.closed=true;},location:{replace(url){popup.url=url;}}};popups.push(popup);return popup;}},sessionStorage:{removeItem(){}},location:{hash:''},setInterval(fn,delay){intervals.push({fn,delay});},setTimeout(fn,delay){const timer={fn,delay,active:true};timers.push(timer);return timer;},clearTimeout(timer){if(timer)timer.active=false;},fetch:async(path,options)=>path==='/api/auth/session'&&!restore?response({authenticated:false}):fetcher(path,options),console});
  vm.runInContext(source,context);await new Promise(setImmediate);
  return {node,downloads,popups,timers,copied,intervals,event:type=>handlers.get(type)?.(),click:(action,id='',dataset={})=>handlers.get('click')({target:{closest:selector=>selector==='[data-action]'?{dataset:{action,id,...dataset}}:null}}),run:code=>vm.runInContext(code,context)};
}

test('公司视图能管理平台，团队仅使用已开启的平台',async()=>{
  const value={...snapshot(),enabledPlatforms:['gemini'],capabilities:{companyPool:true,geminiSubscription:true}};
  const page=await ui(()=>response(value));
  page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+JSON.stringify(value));
  assert.match(page.run('managementSettings()'),/平台接入/);
  assert.doesNotMatch(page.run('packagePoolSection()'),/OpenAI 账户列表|Key 列表/);
  assert.match(page.run('packagePoolSection()'),/Google 账户列表/);
  assert.doesNotMatch(page.run('accountEntryOptions()'),/Codex 订阅|OpenAI API Key/);
  page.run("managementIdentity={role:'department_admin',department_id:'team'};departmentView='team'");
  assert.doesNotMatch(page.run('managementSettings()'),/平台接入/);
  assert.equal(page.run("platformModelEnabled('gemini/example')"),true);
  assert.equal(page.run("platformModelEnabled('gpt-6.1-sol')"),false);
  page.run("state.enabledPlatforms=[];state.capabilities.geminiSubscription=false");
  assert.match(page.run('packagePoolSection()'),/公司尚未启用接入平台/);
});
test('模型费率只显示接入已开启的平台',async()=>{
 const value={...snapshot(),enabledPlatforms:['gemini'],capabilities:{geminiSubscription:true}};
 const page=await ui(()=>response(value));
 const rate=model=>({model,input:'1',output:'2'});
 const rates={rates:['gpt-6.2-sol','gemini/current','google-standard/current','deepseek/historical'].map(rate),
  state:{active:'version',lastSuccess:0},settings:{enabled:true,refreshHours:24,aliases:[]},
  unpricedModels:[{model:'gpt-6.2-sol',requests:2},{model:'gemini/missing',requests:3}]};
 page.run('admin=true;state='+JSON.stringify(value)+';pricingView='+JSON.stringify(rates)+
  ';pricingDialogVersion=dialogVersion;document.querySelector("#modal").open=true');
 let html=page.run('pricingOverview(pricingView)');
 assert.doesNotMatch(html,/gpt-6\.2-sol|检查 OpenAI 更新/);
 assert.match(html,/gemini\/current/);
 assert.match(html,/google-standard\/current/);
 assert.match(html,/deepseek\/historical/);
 assert.match(html,/gemini\/missing：3条/);
 assert.doesNotMatch(html,/显示停用平台费率|gpt-6\.2-sol：2条/);
 assert.doesNotMatch(page.run("accountEntryOptions()"),/OpenAI/);
 assert.match(page.run("accountEntryOptions()"),/Gemini/);
 page.run("state.enabledPlatforms=['openai']");
 html=page.run('pricingOverview(pricingView)');
 assert.match(html,/gpt-6\.2-sol/);
 assert.doesNotMatch(html,/gemini\/current|google-standard\/current/);
 assert.doesNotMatch(page.run("accountEntryOptions()"),/Gemini/);
});
test('接入文档按平台开关提供客户端步骤',async()=>{
 const page=await ui(()=>response({}));
 page.run("state={enabledPlatforms:['gemini']}");
 const guide=()=>page.run("platformGuideDocument('https://example.test/v1',true)");
 assert.match(guide(),/GOOGLE_GEMINI_BASE_URL/);
 assert.doesNotMatch(guide(),/harbor-codex-setup|npm install -g @openai/);
 page.run("state.enabledPlatforms=['openai','gemini']");
 assert.match(guide(),/GOOGLE_GEMINI_BASE_URL/);
 assert.match(guide(),/harbor-codex-setup/);
 page.run("state.enabledPlatforms=[]");
 assert.match(guide(),/当前没有启用的接入平台/);
});
test('公司侧栏直达请求明细，不显示重复入口',async()=>{
  const value={...snapshot(),sessions:[],keys:[],capabilities:{companyMetadataExports:true,companyPool:true,typeStatistics:true}};
  const page=await ui(()=>response(value));
  page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+JSON.stringify(value)+";tab='overview';setTab('usage')");
  assert.equal(page.run('tab'),'requests');
  assert.equal(page.run('recordTabs()'),'');
  assert.doesNotMatch(page.run('recordTabs()'),/会话绑定/);
  await page.click('request-statistics-tab','member_name');
  assert.equal(page.run('requestStatisticsTab'),'member_name');
  page.run("setTab('usage')");
  assert.equal(page.run('recordView'),'requests');
  assert.equal(page.run('requestStatisticsTab'),'list');
  const html=page.run('requestsSection()');
  assert.match(html,/近7天请求明细/);
  await page.click('request-statistics-tab','member_name');
  await page.click('request-statistics-tab','list');
  assert.equal(page.run('requestStatisticsTab'),'list');
  assert.match(html,/按模型统计/);
  assert.match(html,/按团队统计/);
  assert.doesNotMatch(html,/按用户统计/);
  assert.match(html,/class="page-toolbar request-controls">.*?id="requests-outcome".*?<\/select><\/label><\/div><div class="actions"><button[^>]*data-action="company-request-export"/);
  assert.equal(html.split('data-action="company-request-export"').length,2);
  page.run("managementIdentity={role:'department_admin',department_id:'team'};departmentView='team'");
  assert.match(page.run('recordTabs()'),/会话绑定/);
  assert.match(page.run('requestsSection()'),/近7天请求明细/);
  assert.match(page.run('requestsSection()'),/按用户统计/);
  assert.doesNotMatch(page.run('requestsSection()'),/按团队统计/);
});

test('公司归并后的账号行可直接核实原领取重置卡的账号',async()=>{
 const page=await ui(()=>response({}));
 page.run("admin=true;state={capabilities:{resetCredits:true}}");
 const html=page.run("accountEntitlementSummary({id:'primary',kind:'codex',auth_mode:'subscription',enabled:true,pending_reset_account_id:'original',reset_credit:{status:'pending',remaining:1}})");
 assert.match(html,/data-action="account-reset-credit"[^>]*data-id="original"[^>]*>核实重置结果/);
 assert.doesNotMatch(html,/data-id="primary"/);
});

test('公司自有订阅可打开额外额度，旧托管字段不能开放团队账号入口',async()=>{
 const calls=[],page=await ui((path,options)=>{calls.push([path,options.method]);return response(path.includes('/records')?{items:[],has_more:false}:{configuration:{mode:'inherit',budget:null}});});
 const value={...packageSnapshot(),capabilities:{companyPool:true,extraUsage:false}};
 value.accounts[0].department_id='department-company-pool';
 page.run("admin=true;managementIdentity={company_management:true,role:'super_admin'};departmentView='global';state="+JSON.stringify(value));
 assert.match(page.run("accountEntitlementSummary(state.accounts[0],'credits')"),/data-action="extra-account"/);
 await page.click('extra-account',value.accounts[0].id);
 assert.deepEqual(calls.map(([path])=>path),['/api/admin/accounts/'+value.accounts[0].id+'/extra-usage','/api/admin/accounts/'+value.accounts[0].id+'/extra-usage/records?limit=20']);
 page.run("Object.assign(state.accounts[0],{department_id:'department-team',pool_department_id:'department-company-pool',company_managed:true});");
 assert.doesNotMatch(page.run("accountEntitlementSummary(state.accounts[0],'credits')"),/data-action="extra-account"/);
 await page.click('extra-account',value.accounts[0].id);
 assert.equal(calls.length,2);
});

const handoffSnapshot=()=>({...snapshot(),capabilities:{sessionHandoffs:true},keys:[],sessions:[{id:'session',client_session_id:'synthetic-client',protocol:'responses',member_name:'合成员工',account_id:'a',account_name:'合成账号A',route_version:0,enabled:1,nightly_enabled:1,state:'active',standard:{total:1.25}}],accounts:[{id:'a',name:'合成账号A',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'},{id:'b',name:'合成账号B',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'},{id:'c',name:'合成账号C',kind:'codex',auth_mode:'openai_api',enabled:1,state:'ready'}]});
const handoffRecord=(patch={})=>({id:'handoff-one',session_id:'session',status:'waiting',phase:'waiting',origin:'manual',source_account_id:'a',source_account_name:'合成账号A',target_account_id:'b',target_account_name:'合成账号B',requested:1,expires:1000000,reason:null,binding:{account_id:'a',account_name:'合成账号A',route_version:0,protocol:'responses',enabled:1,auth_mode:'subscription',nightly_enabled:1,nightly_expires:null},...patch});
const prepareHandoff=page=>page.run('admin=true;state='+JSON.stringify(handoffSnapshot())+';tab="sessions";render();');
const handoffPoll=async page=>{page.intervals.find(timer=>timer.delay===4000).fn();await new Promise(setImmediate);};

const batchRecord=(patch={})=>({id:'synthetic-batch',created:Date.now(),expires:Date.now()+3600000,status:'preview',direction:'apply',counts:{pending:1},items:[{ordinal:1,member_id:'synthetic-member',member_name:'合成批次员工',before_config:{usage_type_id:'usage-a',default_models:['gpt-6.1-sol'],usage_limits:{enabled:false,rules:[]},keys:[]},desired_config:{usage_type_id:'usage-b',default_models:['gpt-6-astra'],usage_limits:{enabled:false,rules:[]},keys:[]},exceptions:[],status:'pending'}],after:1,has_more:false,...patch});
test('configuration batch late reads cannot replace another dialog or restart polling after close',async()=>{
  let release,reads=0;const page=await ui(()=>{reads++;return new Promise(resolve=>{release=()=>resolve(response(batchRecord({status:'queued'})));});});page.run('admin=true;state='+JSON.stringify(snapshot()));const pending=page.click('member-batch-open','synthetic-batch');await new Promise(setImmediate);await page.click('close');page.run('modal("another dialog")');release();await pending;await handoffPoll(page);assert.equal(reads,1);assert.equal(page.node('#modal-content').innerHTML,'another dialog');assert.equal(page.run('memberBatchView'),null);
});
test('configuration batch polling runs only for its visible queued result and retries submit only the fixed batch',async()=>{
  let reads=0,writes=[];const page=await ui((path,options)=>{if(options.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return response({id:'synthetic-batch',status:'queued'});}reads++;return response(batchRecord({status:reads===1?'preview':'queued'}));});page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('member-batch-open','synthetic-batch');await handoffPoll(page);assert.equal(reads,1);await page.click('member-batch-execute');assert.deepEqual(writes,[{path:'/api/admin/member-config-batches/synthetic-batch/execute',body:{}}]);const afterSubmit=reads;await handoffPoll(page);assert.equal(reads,afterSubmit+1);await page.click('close');await handoffPoll(page);assert.equal(reads,afterSubmit+1);
});
test('configuration batch refresh errors preserve old preview and disable executing until a fresh read succeeds',async()=>{
  let reads=0,writes=0;const page=await ui((_path,options)=>{if(options.method==='POST'){writes++;return response({});}return ++reads===1?response(batchRecord()):response({error:{message:'synthetic query failed'}},503);});page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('member-batch-open','synthetic-batch');await page.click('member-batch-refresh');assert.match(page.node('#member-batch-content').innerHTML,/上次快照/);assert.match(page.node('#member-batch-content').innerHTML,/data-action="member-batch-execute"[^>]+disabled/);await page.click('member-batch-execute');assert.equal(writes,0);
});

test('配置执行收到502时仅回读固定批次，并同步实际完成结果',async()=>{
 let submitted=0,reads=0;
 const page=await ui((path,options)=>{
  if(path.startsWith('/api/admin/state'))return response(snapshot());
  if(options.method==='POST'){submitted++;return response({error:{message:'synthetic gateway response lost'}},502);}
  reads++;return response(reads===1?batchRecord():batchRecord({status:'completed',counts:{success:1}}));
 });
 page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('member-batch-open','synthetic-batch');
 await page.click('member-batch-execute');await page.run('memberBatchView.syncPromise');
 assert.equal(submitted,1);assert.equal(reads,2);assert.equal(page.run('memberBatchView.record.status'),'completed');
 assert.doesNotMatch(page.node('#member-batch-content').innerHTML,/gateway response lost/);
});

test('配置批次完成时弹窗保持开启并同步员工列表的实际限额',async()=>{
 const requests=[],base=memberPage(),next=memberPage();
 next.rows[0].usage_limits={enabled:true,rules:[{model:'gpt-6.2-sol',hours:168,limit_usd:'400.00'}],version:2};
 const page=await ui(path=>{
   requests.push(path);
   if(path.startsWith('/api/admin/members?'))return response(next);
   return response(batchRecord({status:'completed',counts:{success:1}}));
 });
 const state=pagedSnapshot();state.capabilities.memberListMetadata=true;
 page.run('admin=true;state='+JSON.stringify(state)+';tab="members";membersData='+JSON.stringify(base));
 await page.click('member-batch-open','synthetic-batch');await page.run('memberBatchView.syncPromise');
 assert.equal(page.node('#modal').open,true);
 assert.equal(page.run('membersData.rows[0].usage_limits.enabled'),true);
 assert.ok(requests.some(path=>path.startsWith('/api/admin/members?')&&path.includes('view=list')));
 assert.ok(!requests.some(path=>path.startsWith('/api/admin/state')));
});

test('刷新恢复保存的工作区页面，仅在会话核验且团队一致时使用',async()=>{
 const page=await ui(()=>response({}));
 page.run('globalThis.savedPage=null;sessionStorage.getItem=()=>savedPage;sessionStorage.setItem=(_key,value)=>savedPage=value;admin=true;departmentView="department-synthetic";tab="requests";recordView="requests";requestStatisticsTab="model";rememberWorkspacePage();');
 page.run('tab="overview";recordView="usage";requestStatisticsTab="list";departmentView="other-team";restoreWorkspacePage()');
 assert.equal(page.run('tab'),'overview');
 page.run('departmentView="department-synthetic";restoreWorkspacePage()');
 assert.equal(page.run('tab'),'requests');assert.equal(page.run('recordView'),'requests');assert.equal(page.run('requestStatisticsTab'),'model');
});

test('公司进入团队后刷新员工页使用轻状态，总览超时不会挡住员工列表',async()=>{
 const identity={role:'super_admin',company_management:true,department_id:'synthetic-team',home_department_id:'global'};
 const state={...pagedSnapshot(),view:'accounts-meta',capabilities:{...pagedSnapshot().capabilities,sessionStateView:true}};
 let authenticate=false;
 const paths=[],page=await ui((path,options)=>{
  if(path==='/api/auth/session')return response(authenticate?{authenticated:true,identity:options.headers['X-Harbor-Department']?identity:{...identity,department_id:null,view:'global'}}:{authenticated:false});
  paths.push({path,department:options.headers['X-Harbor-Department']});
  if(path.includes('view=overview'))return response({error:{message:'总览超时'}},503);
  if(path.includes('view=accounts-meta'))return response(state);
  if(path.startsWith('/api/admin/members'))return response(memberPage());
  throw Error(path);
 },{restore:true});
 page.run('sessionStorage.getItem=()=>'+JSON.stringify(JSON.stringify({department:'synthetic-team',tab:'members'})));
 authenticate=true;
 await page.run('restoreManagementSession()');await new Promise(setImmediate);
 assert.equal(page.run('departmentView'),'synthetic-team');
 assert.ok(paths.length>=2&&paths.every(call=>call.department==='synthetic-team'));
 assert.equal(paths.filter(call=>call.path.includes('view=accounts-meta')).length,1);
 assert.ok(paths.some(call=>call.path.startsWith('/api/admin/members')));
 assert.ok(paths.every(call=>!call.path.includes('view=overview')));
 assert.match(page.node('#content').innerHTML,/员工列表/);
});

test('还原员工页按服务端能力并发列表和轻状态，旧网关串行，两端均只取一次',{timeout:3000},async()=>{
 for(const supported of [false,true]){
  const identity={role:'department_admin',view:'department',department_id:'synthetic-team'};
  const state={...pagedSnapshot(),view:'accounts-meta',capabilities:{...pagedSnapshot().capabilities,sessionStateView:true,memberListMetadata:true,memberListUsageTable:true}};
  const paths=[];let authenticate=false,releaseState;
  const page=await ui((path,options)=>{
    if(path==='/api/auth/session')return response(authenticate?{authenticated:true,identity,capabilities:{memberListMetadata:supported}}:{authenticated:false});
    paths.push(path);assert.equal(options.headers['X-Harbor-Department'],identity.department_id);
    if(path.startsWith('/api/admin/state'))return new Promise(resolve=>{releaseState=()=>resolve(response(state));});
    return response(memberPage());
  },{restore:true});
  page.run('sessionStorage.getItem=()=>'+JSON.stringify(JSON.stringify({department:'synthetic-team',tab:'members'})));
  authenticate=true;await page.run('restoreManagementSession()');await new Promise(setImmediate);
  const lists=()=>paths.filter(path=>path.startsWith('/api/admin/members?')&&path.includes('view=list'));
  assert.equal(lists().length,supported?1:0);
  assert.equal(page.run('membersData'),null);
  releaseState();await new Promise(setImmediate);
  assert.equal(lists().length,1);assert.equal(paths.filter(path=>path.startsWith('/api/admin/state')).length,1);
  assert.match(page.node('#content').innerHTML,/员工列表/);
  assert.equal(page.run('membersData.rows.length'),1);
 }
});

test('初次员工列表的并行读取在离开部门页时取消，迟到响应不填回',{timeout:3000},async()=>{
 let releaseState,releaseList,listSignal;
 const page=await ui((path,options)=>{
  if(path.startsWith('/api/admin/state'))return new Promise(resolve=>releaseState=()=>resolve(response({...pagedSnapshot(),view:'accounts-meta'})));
  if(path.startsWith('/api/admin/members')){listSignal=options.signal;return new Promise(resolve=>releaseList=()=>resolve(response(memberPage())));}
  return response({});
 });
 page.run("admin=true;managementIdentity={role:'department_admin',view:'department',department_id:'team-a'};departmentView='team-a';state=null;tab='members'");
 const pending=page.run("refresh(true,'',{initialize:true,memberListMetadata:true})");await new Promise(setImmediate);
 assert.equal(listSignal.aborted,false);
 await page.node('#logout').onclick();assert.equal(listSignal.aborted,true);
 releaseList();releaseState();await pending;assert.equal(page.run('membersData'),null);
 assert.doesNotMatch(page.node('#content').innerHTML,/合成分页员工/);
});
test('上次团队核验失败时可显式进入公司视图并重新验证身份',async()=>{
 const identity={role:'super_admin',company_management:true,department_id:null,home_department_id:'global'};
 const requests=[];let authenticate=false;
 const page=await ui((path,options)=>{
  requests.push([path,options.headers['X-Harbor-Department']]);
  if(path==='/api/auth/session'){
   if(options.headers['X-Harbor-Department']==='synthetic-team')return response({error:{message:'团队读取失败'}},503);
   return response(authenticate?{authenticated:true,identity}:{authenticated:false});
  }
  return response({...snapshot(),view:'overview',peopleLoaded:false});
 },{restore:true});
 page.run('sessionStorage.getItem=()=>'+JSON.stringify(JSON.stringify({department:'synthetic-team',tab:'members'})));
 authenticate=true;
 await page.run('restoreManagementSession()');
 assert.equal(page.run('admin'),false);
 assert.equal(page.node('#auth-restore-company').hidden,false);
 assert.match(page.node('#auth-restore-message').textContent,/暂时无法恢复上次进入的团队/);
 assert.equal(requests.filter(([path])=>path.startsWith('/api/admin/')).length,0);
 const retryStart=requests.length;
 await page.node('#auth-restore-company').onclick();
 await new Promise(setImmediate);
 assert.equal(page.run('departmentView'),'global');
 assert.equal(page.run('tab'),'overview');
 assert.equal(page.run('admin'),true);
 assert.equal(requests[retryStart][0],'/api/auth/session');
 assert.ok(requests.slice(retryStart).every(([,scope])=>scope!=='synthetic-team'));
});

test('团队身份核验期间点击其他页面或刷新不会丢弃切换',async()=>{
 const base={role:'super_admin',company_management:true,department_id:null,home_department_id:'global'};
 const reads=[];let finishScope;
 const page=await ui((path,options)=>{
  reads.push([path,options.headers['X-Harbor-Department']]);
  if(path==='/api/auth/session'&&!options.headers['X-Harbor-Department'])return response({authenticated:false});
  if(path==='/api/auth/session')return new Promise(resolve=>{finishScope=()=>resolve(response({authenticated:true,identity:{...base,department_id:'synthetic-team'}}));});
  return response({...snapshot(),view:'overview',peopleLoaded:false});
 },{restore:true});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),view:'overview',peopleLoaded:false})+';applyManagementIdentity('+JSON.stringify(base)+');tab="overview"');
 const switching=page.run('switchDepartment("synthetic-team")');
 page.run('setTab("accounts")');
 await page.node('#refresh').onclick();
 assert.equal(page.run('tab'),'overview');
 assert.equal(reads.filter(([path])=>path.startsWith('/api/admin/')).length,0);
 finishScope();await switching;
 assert.equal(page.run('departmentView'),'synthetic-team');
 assert.equal(page.run('scopeTransitioning'),false);
 assert.ok(reads.some(([path,scope])=>path.includes('view=overview')&&scope==='synthetic-team'));
});

test('管理登录请求超时后可再次提交',async()=>{
 let loginOptions;
 const page=await ui((path,options)=>{
  assert.equal(path,'/api/auth/login');loginOptions=options;
  return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));
 });
 const submit={disabled:false,textContent:'进入管理后台'};
 const login=page.node('#login-form').onsubmit({preventDefault(){},submitter:submit});
 assert.equal(submit.disabled,true);
 assert.equal(loginOptions.signal.aborted,false);
 page.timers.findLast(timer=>timer.active&&timer.delay===30000).fn();
 await login;
 assert.equal(loginOptions.signal.aborted,true);
 assert.equal(submit.disabled,false);
 assert.equal(submit.textContent,'进入管理后台');
 assert.match(page.node('#toast').textContent,/登录超时/);
});

test('刷新会话页时用已认证的能力直接读取轻量会话，兼容旧网关',async()=>{
 for(const supported of [true,false]){
  let authenticate=false;
  const paths=[],identity={role:'super_admin',department_id:'department-default',home_department_id:'department-default'};
  const state={...handoffSnapshot(),view:'sessions',capabilities:{sessionStateView:true,sessionListCounts:supported}};
  const page=await ui(path=>{
   if(path==='/api/auth/session')return response(authenticate?{authenticated:true,identity,...(supported?{capabilities:{sessionListCounts:true}}:{})}:{authenticated:false});
   paths.push(path);return response(state);
  },{restore:true});
  page.run('sessionStorage.getItem=()=>'+JSON.stringify(JSON.stringify({department:'department-default',tab:'sessions',recordView:'usage',requestStatisticsTab:'list'})));
  authenticate=true;
  await page.run('restoreManagementSession()');await new Promise(setImmediate);
  assert.equal(page.run('tab'),'sessions');
  assert.equal(paths.length,1);
  assert.equal(new URL(paths[0],'http://test').searchParams.get('view'),supported?'sessions-list':'sessions');
 }
});

test('R41 completed batch refreshes employee defaults and new Key rechecks them without sending unlimited',async()=>{
  let reads=0,stateReads=0,sent;const old={...snapshot(),capabilities:{memberTypes:true},members:[{id:'member',name:'旧员工',default_models_set:0,defaults_version:0}],keys:[]},updated={...old,members:[{...old.members[0],usage_type_id:'usage-a',usage_type_code:'A',usage_type_name:'复杂研发',default_models_set:1,defaults_version:3,default_models:['gpt-6-astra']}]};
  const page=await ui((path,options)=>{if(path.startsWith('/api/admin/state')){stateReads++;return response(updated);}if(path==='/api/admin/keys'){sent=JSON.parse(options.body);return response({secret:'synthetic-new-key'});}if(options.method==='POST')return response({id:'synthetic-batch',status:'queued'});return response(batchRecord({status:++reads===1?'preview':reads===2?'queued':'completed'}));});page.run('admin=true;state='+JSON.stringify(old)+';tab="members";');await page.click('member-batch-open','synthetic-batch');await page.click('member-batch-execute');await handoffPoll(page);await page.run('memberBatchView.syncPromise');assert.equal(page.run('state.members[0].default_models_set'),1);await page.click('close');await page.click('new-key','member');assert.ok(stateReads>=2);assert.match(page.node('#modal-content').innerHTML,/沿用员工已生效默认/);page.run('globalThis.FormData=class{get(key){return {days:"0",key_model_source:"inherit"}[key];}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(Object.hasOwn(sent,'allowed_models'),false);assert.equal(sent.expected_defaults_version,3);
});

test('R44 failed terminal employee refresh remains unsynced and manual result refresh retries authoritative state',async()=>{
  let stateReads=0;const old={...snapshot(),capabilities:{memberTypes:true},members:[{id:'member',name:'旧缓存员工',default_models_set:0,defaults_version:0}],keys:[]},updated={...old,members:[{...old.members[0],default_models_set:1,defaults_version:3,default_models:['gpt-6-astra']}]};const page=await ui(path=>path.startsWith('/api/admin/state')?(++stateReads===1?response({error:{message:'temporary unavailable'}},503):response(updated)):response(batchRecord({status:'completed',counts:{success:1}})));page.run('admin=true;state='+JSON.stringify(old)+';tab="members";');await page.click('member-batch-open','synthetic-batch');await page.run('memberBatchView.syncPromise');assert.notEqual(page.run('memberBatchView.synced'),true);assert.match(page.node('#member-batch-content').innerHTML,/未同步/);assert.equal(page.run('state.members[0].defaults_version'),0);await page.click('member-batch-refresh');await page.run('memberBatchView.syncPromise');assert.equal(stateReads,2);assert.equal(page.run('memberBatchView.synced'),true);assert.equal(page.run('memberBatchView.error'),'');assert.equal(page.run('state.members[0].defaults_version'),3);
});
test('R44 new Key does not use stale employee defaults when its authoritative pre-read fails',async()=>{
  const page=await ui(()=>response({error:{message:'temporary unavailable'}},503)),old={...snapshot(),capabilities:{memberTypes:true},members:[{id:'member',name:'旧缓存员工',default_models_set:0,defaults_version:0}],keys:[]};page.run('admin=true;state='+JSON.stringify(old)+';tab="members";modal("original employee detail")');await page.click('new-key','member');assert.equal(page.node('#modal-content').innerHTML,'original employee detail');assert.match(page.node('#toast').textContent,/temporary unavailable/);
});

const pagedSnapshot=()=>({...snapshot(),capabilities:{memberTypes:true,pagedMembers:true},memberCount:2,keys:[],sessions:[]});
const memberPage=(id='member-one',patch={})=>({rows:[{id,name:'合成分页员工',enabled:1,created:1,usage_type_id:'usage-a',usage_type_code:'A',usage_type_name:'复杂研发',usage_type_version:1,default_models:null,default_models_set:1,defaults_version:2,configuration_source:{models:{kind:'type',type_id:'usage-a',template_version:1},limits:{kind:'type',type_id:'usage-a',template_version:1}},usage_limits:{enabled:false,rules:[],version:1},limit_usage:[],key_count:1,key_exceptions:0}],types:[{id:'usage-a',code:'A',name:'复杂研发',description:'复杂研发任务',enabled:1}],pagination:{page:1,pageSize:25,total:2,totalPages:2},...patch});
test('员工元数据先可操作，用量独立加载且批量选择不丢失迟到统计',async()=>{
  let release;const page=await ui(path=>path.includes('/selection')?response({members:[{id:'member-one',usage_type_version:1,defaults_version:2}]}):path.includes('view=list')?response(memberPage('member-one',{usagePending:true})):new Promise(resolve=>{release=()=>{const data=memberPage();data.rows[0].standard={total:'123.45'};data.rows[0].standard_12h={total:'12.34'};resolve(response(data));};}));
  const state=pagedSnapshot();state.capabilities.memberListMetadata=true;page.run('admin=true;state='+JSON.stringify(state)+';tab="members";');assert.equal(await page.run('loadMembers()'),true);assert.equal(page.run('membersLoading'),false);assert.match(page.node('#content').innerHTML,/aria-busy="true">—/);assert.doesNotMatch(page.node('#content').innerHTML,/正在统计/);assert.doesNotMatch(page.node('#content').innerHTML,/data-action="member-detail"[^>]+disabled/);assert.doesNotMatch(page.node('#content').innerHTML,/近7天 \$0\.00/);
  await page.click('members-select-all');assert.equal(page.run('memberSelection.has("member-one")'),true);release();await new Promise(setImmediate);assert.match(page.node('#content').innerHTML,/123\.45/);assert.equal(page.run('memberSelection.has("member-one")'),true);
});
test('员工用量迟到响应不能覆盖新筛选或离开后的页面',async()=>{
  const pending=[];const page=await ui((path,options)=>path.includes('view=list')?response(memberPage(path.includes('q=changed')?'member-new':'member-one',{usagePending:true})):new Promise(resolve=>pending.push({signal:options.signal,resolve})));const state=pagedSnapshot();state.capabilities.memberListMetadata=true;page.run('admin=true;state='+JSON.stringify(state)+';tab="members";');await page.run('loadMembers()');page.node('#members-search').oninput({target:{value:'changed'}});assert.equal(pending[0].signal.aborted,true);await page.run('loadMembers()');pending[0].resolve(response(memberPage('member-old')));await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].id'),'member-new');page.run('setTab("accounts")');assert.equal(pending[1].signal.aborted,true);pending[1].resolve(response(memberPage('member-late')));await new Promise(setImmediate);assert.equal(page.run('tab'),'accounts');assert.equal(page.run('membersData.rows[0].id'),'member-new');
});
test('员工统计失败保留管理功能并显示未加载而非零用量',async()=>{
  const page=await ui(path=>path.includes('view=list')?response(memberPage('member-one',{usagePending:true})):response({error:{message:'synthetic statistics unavailable'}},503));const state=pagedSnapshot();state.capabilities.memberListMetadata=true;page.run('admin=true;state='+JSON.stringify(state)+';tab="members";');await page.run('loadMembers()');await new Promise(setImmediate);assert.equal(page.run('membersData.usageError'),true);assert.match(page.node('#content').innerHTML,/未加载/);assert.doesNotMatch(page.node('#content').innerHTML,/data-action="member-detail"[^>]+disabled/);assert.doesNotMatch(page.node('#content').innerHTML,/近7天 \$0\.00/);
});
test('paged employee late list cannot overwrite a different tab and selection is by stable ID across pages',async()=>{
  let release;const page=await ui(path=>path.includes('page=2')?new Promise(resolve=>{release=()=>resolve(response(memberPage('member-two',{pagination:{page:2,pageSize:25,total:2,totalPages:2}})));}):response(memberPage()));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab="members";');await page.run('loadMembers()');await page.click('members-toggle-select','member-one');assert.equal(page.run('memberSelection.size'),1);const pending=page.click('members-page','2');await new Promise(setImmediate);page.run('setTab("accounts")');release();await pending;assert.equal(page.run('tab'),'accounts');assert.equal(page.run('membersData.rows[0].id'),'member-one');assert.equal(page.run('memberSelection.has("member-one")'),true);
});
test('paged employee search clears selections and all-filter selection cannot apply after filter changes',async()=>{
  let release;const page=await ui(path=>path.includes('/selection')?new Promise(resolve=>{release=()=>resolve(response({members:[{id:'member-one',usage_type_version:1,defaults_version:2}]}));}):response(memberPage()));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab="members";');await page.run('loadMembers()');await page.click('members-toggle-select','member-one');const pending=page.click('members-select-all');await new Promise(setImmediate);page.node('#members-search').oninput({target:{value:'changed'}});assert.equal(page.run('memberSelection.size'),0);release();await pending;assert.equal(page.run('memberSelection.size'),0);assert.equal(page.run('memberFilters.page'),1);
});
test('paged member detail late credentials cannot replace another dialog',async()=>{
  let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response({member:memberPage().rows[0],rows:[],pagination:{page:1,pageSize:25,total:0,totalPages:1}}));}));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab="members";');const pending=page.click('member-detail','member-one');await new Promise(setImmediate);await page.click('close');page.run('modal("another dialog")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another dialog');
});
test('员工管理使用配置视图，兼容仅提供原详情接口的网关',async()=>{
  for(const supported of [true,false]){
    const paths=[],state=pagedSnapshot();state.capabilities.memberConfigView=supported;
    const member=memberPage().rows[0];member.usage_limits={enabled:true,version:3,rules:[{model:'gpt-6.2-sol',hours:168,limit_usd:'250.00'}]};
    const page=await ui(path=>{paths.push(path);return response({member,rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}});});
    page.run('admin=true;state='+JSON.stringify(state)+';tab="members";');await page.click('member-detail','member-one');
    assert.deepEqual(paths,['/api/admin/members/member-one/keys?page=1&page_size=20'+(supported?'&view=configuration':'')]);
    assert.match(page.node('#modal-content').innerHTML,/已开启 · 1 条规则/);
  }
});
test('总览只读紧凑状态，进入使用数据后才分页读取Key用量',async()=>{
  const paths=[],state={...pagedSnapshot(),accounts:[],daily:[],requests:[],busy:0,queue:0,totals:{requests:0,success:0}};const page=await ui(path=>{paths.push(path);return response(path.startsWith('/api/admin/state')?state:{rows:[],pagination:{page:1,pageSize:25,total:0,totalPages:1}});});page.run('admin=true;state='+JSON.stringify(state)+';tab="overview";');assert.equal(await page.run('refresh()'),true);assert.ok(paths.includes('/api/admin/state?people=none&view=overview&overview_meta=1'));assert.ok(!paths.some(path=>path.startsWith('/api/admin/keys?')));assert.deepEqual(page.run('state.keys'),[]);page.run('setTab("usage")');await new Promise(setImmediate);assert.equal(page.run('tab'),'sessions');assert.ok(!paths.some(path=>path.startsWith('/api/admin/keys?')));await page.click('record-view','usage');await new Promise(setImmediate);assert.ok(paths.some(path=>path.startsWith('/api/admin/keys?')));assert.equal(page.run('tab'),'requests');
});

test('轻总览切到会话页立即补全状态，迟到响应不能覆盖其他页面',async()=>{
  const paths=[],pending=[];const compact={...pagedSnapshot(),view:'overview',accounts:[],daily:[],requests:[],sessions:[],totals:{requests:0,success:0}};
  const full={...compact};delete full.view;
  const page=await ui(path=>{paths.push(path);return new Promise(resolve=>pending.push(()=>resolve(response(path.includes('view=overview')?compact:full))));});
  page.run('admin=true;state='+JSON.stringify(compact)+';tab="overview";render();globalThis.previousContent=document.querySelector("#content").innerHTML;setTab("sessions");');
  assert.ok(paths.some(path=>path.startsWith('/api/admin/state?')&&!path.includes('view=overview')));
  assert.notEqual(page.node('#content').innerHTML,page.run('previousContent'));assert.match(page.node('#content').innerHTML,/usage-initial-results/);assert.doesNotMatch(page.node('#content').innerHTML,/overview-controls/);
  page.run('setTab("overview")');pending.shift()();pending.shift()();await new Promise(setImmediate);
  assert.equal(page.run('state.view'),'overview');
  page.run('setTab("sessions")');pending.shift()();await new Promise(setImmediate);
  assert.equal(page.run('state.view'),undefined);assert.doesNotMatch(page.node('#content').innerHTML,/正在读取页面数据/);
});

test('首屏轻状态到达前切页立即独立读取当前页，失败后可重试',async()=>{
  const compact={...pagedSnapshot(),view:'overview',accounts:[],daily:[],requests:[],sessions:[],totals:{requests:0,success:0}},full={...pagedSnapshot(),accounts:[],daily:[],requests:[],totals:{requests:0,success:0}};
  let release,reads=0;
  const page=await ui(path=>{if(!path.startsWith('/api/admin/state'))return response({});reads++;if(reads===1)return new Promise(resolve=>release=()=>resolve(response(compact)));return reads===2?response({error:{message:'合成临时失败'}},503):response(full);});
  page.run('admin=true;state=null;tab="overview";');const first=page.run('refresh()');page.run('setTab("sessions")');assert.equal(reads,2);release();await first;await new Promise(setImmediate);
  assert.equal(reads,2);assert.match(page.node('#page-read-feedback').innerHTML,/合成临时失败/);assert.match(page.node('#page-read-feedback').innerHTML,/重试/);assert.equal(page.run('pageRefreshing()'),false);
  await page.click('retry-workspace');assert.equal(reads,3);assert.equal(page.run('state.view'),undefined);assert.match(page.node('#content').innerHTML,/近7天活动会话/);
});

test('轻总览进入独立分页请求页不补读全局状态或重置当前页',async()=>{
  const paths=[],compact={...pagedSnapshot(),view:'overview',accounts:[],daily:[],requests:[],sessions:[],totals:{requests:0,success:0}};
  const page=await ui(path=>{paths.push(path);return response({rows:[],snapshot:'preserved',pagination:{page:2,pageSize:25,total:30,totalPages:2}});});
  page.run('admin=true;state='+JSON.stringify(compact)+';tab="overview";recordView="requests";requestsFilters.page=2;requestsPageSnapshot="preserved";requestsCursors.set(2,"cursor");setTab("requests");');await new Promise(setImmediate);
  assert.ok(paths.some(path=>path.includes('/api/admin/requests?')&&path.includes('page=2')));assert.ok(!paths.some(path=>path.startsWith('/api/admin/state')));
});

test('会话筛选提交后从第一页读取，分页和返回页面保留条件',async()=>{
 const paths=[],base={...handoffSnapshot(),capabilities:{sessionFilters:true},sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}};
 const page=await ui(path=>{paths.push(path);return response(base);});page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";sessionsPage=5;render();globalThis.FormData=class{get(key){return {q:" 合成员工 ",type:"usage-a",account:"a",status:"enabled"}[key];}};');
 await page.node('#session-filter-form').onsubmit({preventDefault(){},target:{}});const params=new URL(paths[0],'http://test').searchParams;
 assert.equal(params.get('session_q'),'合成员工');assert.equal(params.get('session_type'),'usage-a');assert.equal(params.get('session_account'),'a');assert.equal(params.get('session_status'),'enabled');assert.equal(page.run('sessionsPage'),1);
 await page.click('sessions-page','2');assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('session_q'),'合成员工');assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('session_page'),'2');
 page.run('setTab("overview");setTab("sessions")');await new Promise(setImmediate);assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('session_type'),'usage-a');assert.equal(page.run('sessionsLoading'),false);
 assert.doesNotMatch(page.node('#content').innerHTML,/历史类型未知|未分类（新请求）/);
 await page.click('sessions-filter-reset');assert.equal(new URL(paths.at(-1),'http://test').searchParams.has('session_q'),false);
});
test('会话筛选失败恢复已展示范围，离开后迟到结果不能改写条件和数据',async()=>{
 let fail=false,release;const base={...handoffSnapshot(),capabilities:{sessionFilters:true},sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}};
 const page=await ui(()=>fail?response({error:{message:'合成筛选失败'}},503):new Promise(resolve=>release=()=>resolve(response(base))));page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";sessionsFilters={q:"old",type:"",account:"",status:""};sessionsConfirmedFilters={...sessionsFilters};render();globalThis.FormData=class{get(key){return key==="q"?"new":"";}};');
 fail=true;await page.node('#session-filter-form').onsubmit({preventDefault(){},target:{}});assert.equal(page.run('sessionsFilters.q'),'old');assert.equal(page.run('sessionsLoading'),false);assert.match(page.node('#page-read-feedback').innerHTML,/合成筛选失败/);assert.equal(page.node('#toast').textContent,'');
 fail=false;const pending=page.node('#session-filter-form').onsubmit({preventDefault(){},target:{}});page.run('setTab("overview")');release();await pending;assert.equal(page.run('sessionsConfirmedFilters.q'),'old');assert.equal(page.run('state.sessions[0].id'),'session');
});
test('会话筛选成功后账号页刷新，再返回失败仍恢复会话原条件页码和行集合',async()=>{
 const paths=[],filtered={...handoffSnapshot(),capabilities:{sessionFilters:true},sessionsPagination:{page:2,pageSize:25,total:26,totalPages:2}},unfiltered={...filtered,sessions:[{...filtered.sessions[0],id:'another-session'}],sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}};let reads=0;
 const page=await ui(path=>{paths.push(path);reads++;return reads===1?response(filtered):reads===2?response(unfiltered):response({error:{message:'合成返回失败'}},503);});page.run('admin=true;state='+JSON.stringify(filtered)+';tab="sessions";sessionsPage=2;sessionsFilters={q:"Alice",type:"",account:"",status:""};');await page.run('refresh()');page.run('setTab("accounts")');await page.run('refresh()');assert.equal(page.run('state.sessions[0].id'),'another-session');page.run('setTab("sessions")');await new Promise(setImmediate);
 assert.equal(page.run('sessionsFilters.q'),'Alice');assert.equal(page.run('sessionsPage'),2);assert.equal(page.run('state.sessions[0].id'),'session');assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('session_page'),'2');assert.match(page.node('#content').innerHTML,/读取失败，正在显示上次结果/);assert.match(page.node('#content').innerHTML,/data-action="session-actions"[^>]+disabled/);
});
test('会话自动刷新失败显示旧结果提示，相同数据恢复也解除错误和禁用',async()=>{
 let fail=false;const base={...handoffSnapshot(),capabilities:{sessionFilters:true},sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}};const page=await ui(()=>fail?response({error:{message:'合成自动失败'}},503):response(base));page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";');await page.run('refresh()');fail=true;await page.run('automaticRefresh()');assert.match(page.node('#content').innerHTML,/读取失败，正在显示上次结果/);assert.match(page.node('#content').innerHTML,/data-action="session-actions"[^>]+disabled/);fail=false;await page.run('automaticRefresh()');assert.doesNotMatch(page.node('#content').innerHTML,/读取失败，正在显示上次结果/);assert.doesNotMatch(page.node('#content').innerHTML,/data-action="session-actions"[^>]+disabled/);
});
test('会话快照可在轻总览刷新后恢复展示，保留其他页面需要完整状态的标记',async()=>{
 const base={...handoffSnapshot(),capabilities:{sessionFilters:true,pagedMembers:true},sessionsPagination:{page:2,pageSize:25,total:26,totalPages:2}},compact={...base,view:'overview',sessions:[]};delete compact.sessionsPagination;let reads=0;
 const page=await ui(()=>++reads===1?response(base):reads===2?response(compact):response({error:{message:'合成返回失败'}},503));page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";sessionsPage=2;sessionsFilters={q:"Alice",type:"",account:"",status:""};');await page.run('refresh()');page.run('setTab("overview")');await page.run('refresh()');page.run('setTab("sessions")');await new Promise(setImmediate);
 assert.equal(page.run('state.view'),'overview');assert.equal(page.run('sessionsFilters.q'),'Alice');assert.equal(page.run('sessionsPage'),2);assert.match(page.node('#content').innerHTML,/id="session-filter-form"/);assert.match(page.node('#content').innerHTML,/读取失败，正在显示上次结果/);assert.doesNotMatch(page.node('#content').innerHTML,/id="state-page-results"/);page.run('tab="accounts";render()');assert.doesNotMatch(page.node('#content').innerHTML,/synthetic-client/);assert.match(page.node('#content').innerHTML,/page-loading-placeholder/);assert.doesNotMatch(page.node('#content').innerHTML,/正在读取/);
});
test('已筛选账号从账号池移除后选项仍保留，避免界面误显示为全部账号',async()=>{
 const base={...handoffSnapshot(),capabilities:{sessionFilters:true},accounts:[],sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}};const page=await ui(()=>response(base));page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";sessionsFilters={q:"",type:"",account:"removed-account",status:""};');await page.run('refresh()');assert.match(page.node('#content').innerHTML,/value="removed-account" selected>已选账号/);assert.equal(page.run('sessionsConfirmedFilters.account'),'removed-account');
});
test('已知自然日窗口更新后会话查询失败不展示旧窗缓存，重试仍保留筛选',async()=>{
 for(const viaOverview of [true,false])for(const recovery of ['manual','automatic']){
  const base={...handoffSnapshot(),capabilities:{sessionFilters:true,pagedMembers:true},usageWindow:{start:100,end:200},sessionsPagination:{page:2,pageSize:25,total:26,totalPages:2}};base.sessions[0].updated=150;
  const current={...base,usageWindow:{start:200,end:300},sessions:[{...base.sessions[0],id:'new-window-session',client_session_id:'new-window-client',updated:250}],sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}},observed=viaOverview?{...current,view:'overview',sessions:[]}:{...current,sessionsPagination:{page:2,pageSize:25,total:26,totalPages:2}};let reads=0;
  const paths=[],page=await ui(path=>{paths.push(path);return response(++reads===1?base:reads===2?observed:reads===3?{error:{message:'合成跨日失败'}}:current,reads===3?503:200);});page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";sessionsPage=2;sessionsFilters={q:"合成",type:"",account:"",status:""};');await page.run('refresh()');page.run('setTab('+JSON.stringify(viaOverview?'overview':'accounts')+')');await page.run('refresh()');page.run('setTab("sessions")');await new Promise(setImmediate);
  assert.equal(page.run('sessionsFilters.q'),'合成');assert.equal(page.run('sessionsPage'),1);assert.match(page.node('#content').innerHTML,/统计窗口已更新/);assert.doesNotMatch(page.node('#content').innerHTML,/synthetic-client|new-window-client/);assert.equal(page.run('pageRefreshing()'),false);
  if(recovery==='manual')await page.click('retry-workspace');else await page.run('automaticRefresh()');assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('session_page')??'1','1');assert.match(page.node('#content').innerHTML,/new-window-client/);assert.doesNotMatch(page.node('#content').innerHTML,/synthetic-client|统计窗口已更新/);assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('session_q'),'合成');
 }
});
test('跨日会话查询失败仍可通过使用数据导航打开独立请求页',async()=>{
 const base={...handoffSnapshot(),capabilities:{sessionFilters:true,pagedMembers:true},usageWindow:{start:100,end:200},sessionsPagination:{page:1,pageSize:25,total:1,totalPages:1}},compact={...base,view:'overview',usageWindow:{start:200,end:300},sessions:[]};let reads=0,requests=0;
 const page=await ui(path=>{if(path.startsWith('/api/admin/requests')){requests++;return response({rows:[],summary:{requests:0,success:0,active:0,average_ms:0,standard:{}},pagination:{page:1,pageSize:25,total:0,totalPages:1},models:[],members:[],byModel:[],byMember:[]});}return ++reads===1?response(base):reads===2?response(compact):response({error:{message:'合成跨日失败'}},503);});page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";');await page.run('refresh()');page.run('setTab("overview")');await page.run('refresh()');page.run('setTab("sessions")');await new Promise(setImmediate);assert.match(page.node('#content').innerHTML,/data-action="record-view" data-id="requests"/);assert.doesNotMatch(page.node('#content').innerHTML,/synthetic-client/);await page.click('record-view','requests');await new Promise(setImmediate);assert.equal(page.run('tab'),'requests');assert.ok(requests>0);assert.match(page.node('#content').innerHTML,/近7天请求明细/);
});
test('会话类型目录迟到只更新选项，保留未提交搜索内容和当前类型',async()=>{
 let release;const base={...handoffSnapshot(),capabilities:{sessionFilters:true,typeStatistics:true}};const page=await ui(()=>new Promise(resolve=>release=()=>resolve(response({types:[{id:'usage-a',code:'A',name:'复杂研发'}]}))));page.run('admin=true;state='+JSON.stringify(base)+';tab="sessions";render();');
 page.node('#session-filter-form [name="type"]').value='unclassified';page.node('#session-filter-form [name="q"]').value='draft';const before=page.node('#content').innerHTML;const pending=page.run('loadTypeCatalog()');release();await pending;
 assert.equal(page.node('#content').innerHTML,before);assert.equal(page.node('#session-filter-form [name="q"]').value,'draft');assert.match(page.node('#session-filter-form [name="type"]').innerHTML,/usage-a/);assert.match(page.node('#session-filter-form [name="type"]').innerHTML,/value="unclassified" selected/);assert.doesNotMatch(page.node('#session-filter-form [name="type"]').innerHTML,/historical_unknown/);
});

const deferredKeyUsage=name=>({id:'synthetic-key-'+name,member_id:'member-'+name,member_name:name,member_enabled:1,prefix:'hg_test_'+name,enabled:1,expires:null,credentials_deferred:true});
test('R45 changing a paged usage filter retains confirmed content until its new scope is ready',async()=>{
  let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response({rows:[deferredKeyUsage('Bob')],pagination:{page:1,pageSize:25,total:1,totalPages:1}}));}));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab="requests";recordView="usage";keyUsageScope="requests:";keyUsageData='+JSON.stringify({rows:[deferredKeyUsage('Alice')],pagination:{page:1,pageSize:25,total:1,totalPages:1}})+';render();');assert.match(page.node('#content').innerHTML,/Alice/);page.node('#request-filter').onchange({target:{value:'bob'}});await new Promise(setImmediate);assert.match(page.node('#content').innerHTML,/Alice/);assert.doesNotMatch(page.node('#content').innerHTML,/Bob|正在读取/);release();await new Promise(setImmediate);assert.match(page.node('#content').innerHTML,/Bob/);
});
test('R46 paged key usage displays the server page for case-insensitive and trimmed searches',async()=>{
  const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab="requests";recordView="usage";requestFilter=" alice ";keyUsageScope="requests: alice ";keyUsageData='+JSON.stringify({rows:[deferredKeyUsage('Alice')],pagination:{page:1,pageSize:25,total:1,totalPages:1}})+';render();');assert.match(page.node('#content').innerHTML,/Alice/);assert.match(page.node('#content').innerHTML,/共 1 个 Key/);
});

const typeHistory=()=>({type:{id:'usage-a',code:'A',name:'复杂研发',version:2,default_version:2},items:[{version:1,created:1,defaults:{allowed_models:['gpt-6.1-sol'],usage_limits:{enabled:false,rules:[]}}}],after:1,has_more:false});
test('type template history late reads cannot replace another dialog',async()=>{
  let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response(typeHistory()));}));page.run('admin=true;state='+JSON.stringify(snapshot()));const pending=page.click('type-history','usage-a');await new Promise(setImmediate);await page.click('close');page.run('modal("another form")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another form');
});
test('template restore submits only the frozen version and keeps conflict preview for rereading',async()=>{
  let sent;const page=await ui((path,options)=>{if(options.method==='PATCH'){sent=JSON.parse(options.body);return response({error:{message:'使用类型配置已变化'}},409);}return response(typeHistory());});page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('type-history','usage-a');await page.click('type-history-restore','1');page.run('globalThis.FormData=class{}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.deepEqual(sent,{expected_version:2,restore_version:1});assert.match(page.node('#form-error').textContent,/已变化/);assert.match(page.node('#modal-content').innerHTML,/重新读取历史并核对/);
});

test('type restore late conflict cannot write an error into another dialog',async()=>{
  let release;const page=await ui((path,options)=>options.method==='PATCH'?new Promise(resolve=>{release=()=>resolve(response({error:{message:'stale version'}},409));}):response(typeHistory()));page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('type-history','usage-a');await page.click('type-history-restore','1');page.run('globalThis.FormData=class{}');const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);await page.click('close');page.run('modal("another form")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another form');assert.equal(page.node('#form-error').textContent,'');
});

const typeCatalog=()=>({types:[{id:'usage-a',code:'A',name:'复杂研发',description:'适合复杂研发任务',enabled:1,version:0,default_version:null,configured:false,defaults:null,members:0}]});
test('usage type late reads cannot replace another dialog after closing',async()=>{
  let release;const page=await ui(path=>path==='/api/admin/member-types'?new Promise(resolve=>{release=()=>resolve(response(typeCatalog()));}):response({rates:[{model:'gpt-6.1-sol'}]}));page.run('admin=true;state='+JSON.stringify(snapshot()));const pending=page.click('member-types');await new Promise(setImmediate);await page.click('close');page.run('modal("another form")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another form');assert.equal(page.run('typeController'),null);
});
test('unconfigured type editor requires explicit models and limits and ignores stale save errors',async()=>{
  let release;const page=await ui((path,options)=>options.method==='PATCH'?new Promise(resolve=>{release=()=>resolve(response({error:{message:'stale type version'}},409));}):response(path==='/api/admin/member-types'?typeCatalog():{rates:[{model:'gpt-6.1-sol'}]}));page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('edit-member-type','usage-a');assert.equal(page.node('[name="model_policy_mode"]').value,'');assert.equal(page.node('[name="type_limits_enabled"]').value,'');page.run('globalThis.FormData=class{get(key){return {model_policy_mode:"limited",allowed_models:"gpt-6.1-sol",type_limits_enabled:"false"}[key];}getAll(){return [];}}');const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);await page.click('close');page.run('modal("another form")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another form');assert.equal(page.node('#form-error').textContent??'','');
});
test('new Key using an employee applied default omits a permission override instead of sending unlimited',async()=>{
  let sent;const state={...snapshot(),members:[{id:'member',name:'合成员工',default_models_set:1,default_models:['gpt-6.1-sol'],defaults_version:2}],keys:[]};const page=await ui((path,options)=>{if(options.method==='POST'){sent=JSON.parse(options.body);return response({secret:'synthetic-key'});}return response(state);});page.run('admin=true;state='+JSON.stringify(state));await page.click('new-key','member');assert.match(page.node('#modal-content').innerHTML,/沿用员工已生效默认/);page.run('globalThis.FormData=class{get(key){return {key_model_source:"inherit",days:"0"}[key];}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(sent.memberId,'member');assert.equal(Object.hasOwn(sent,'allowed_models'),false);
});

test('scheduled transfer settings show actual configured times without inventing a legacy 02:00 schedule',async()=>{
  for(const enabled of [false,true]){
    const page=await ui(()=>response({})),state={...snapshot(),balancing:{settings:{nightly:enabled,quietMinutes:30},transfers:{times:['02:00','10:00','13:00','16:00','20:00'],version:2,next:Date.parse('2026-11-03T13:00:00+08:00')}}};page.run('admin=true;state='+JSON.stringify(state));await page.click('balancing-settings');assert.match(page.node('#modal-content').innerHTML,/02:00、10:00、13:00、16:00、20:00/);assert.match(page.node('#modal-content').innerHTML,/下一时点/);assert.match(page.node('#modal-content').innerHTML,/最近执行/);assert.match(page.node('#modal-content').innerHTML,/id="balancing-transfer-save"/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-action="transfer-schedule"/);assert.match(page.node('#modal-content').innerHTML,/北京时间/);assert.match(page.node('#modal-content').innerHTML,enabled?/<option value="true" selected>开启/:/<option value="false" selected>关闭/);
  }
  const legacy=await ui(()=>response({}));legacy.run('admin=true;state='+JSON.stringify({...snapshot(),balancing:{settings:{nightly:false,quietMinutes:30}}}));await legacy.click('balancing-settings');assert.doesNotMatch(legacy.node('#modal-content').innerHTML,/data-action="transfer-schedule"/);assert.match(legacy.node('#modal-content').innerHTML,/定时自动调整/);assert.doesNotMatch(legacy.node('#modal-content').innerHTML,/每日 02:00/);
});

test('团队负载均衡弹窗保存规范时点，关闭后忽略迟到保存结果',async()=>{
  let release,sent;
  const page=await ui((path,options)=>{
    sent={path,body:JSON.parse(options.body)};
    return new Promise(resolve=>{release=()=>resolve(response({times:['02:00','13:00','20:00'],version:3}));});
  });
  page.run('admin=true;state='+JSON.stringify({...snapshot(),balancing:{
    settings:{nightly:false},transfers:{times:['02:00','10:00'],version:2,next:1},
  }}));
  await page.click('balancing-settings');
  page.node('#balancing-transfer-times').value=' 02:00， 13:00,20:00 ';
  const pending=page.node('#balancing-transfer-save').onclick();
  assert.deepEqual(sent,{path:'/api/admin/balancing/schedule',body:{times:['02:00','13:00','20:00'],expected_version:2}});
  await page.click('close');
  page.run('modal("另一个设置弹窗")');
  release();
  await pending;
  assert.equal(page.node('#modal-content').innerHTML,'另一个设置弹窗');
  assert.equal(page.node('#modal').open,true);
});

test('manual handoff polls only its visible pending dialog and displays actual binding separately from historical completion',async()=>{
  let reads=0;const paths=[];const page=await ui((path,options)=>{paths.push([path,options.method]);return response(++reads<3?handoffRecord():handoffRecord({status:'completed',phase:'completed',finished:2,applied_route_version:1,binding:{...handoffRecord().binding,account_id:'c',account_name:'合成账号C',route_version:2,auth_mode:'openai_api',nightly_enabled:0}}));});prepareHandoff(page);
  await page.click('session-actions','session');assert.match(page.node('#session-handoff-content').innerHTML,/等待当前请求完成/);assert.match(page.node('#session-handoff-content').innerHTML,/禁止该会话访问/);assert.match(page.node('#session-handoff-content').innerHTML,/固定至下次定时调整/);assert.match(page.node('#session-handoff-content').innerHTML,/\$1\.25/);const original=page.node('#session-handoff-content').innerHTML;
  page.run('document.hidden=true');await handoffPoll(page);assert.equal(reads,1);page.run('document.hidden=false');await handoffPoll(page);assert.equal(reads,2);assert.equal(page.node('#session-handoff-content').innerHTML,original);
  await handoffPoll(page);assert.equal(reads,3);assert.match(page.node('#session-handoff-content').innerHTML,/当前实际绑定<\/dt><dd><strong>合成账号C/);assert.match(page.node('#session-handoff-content').innerHTML,/合成账号A → 合成账号B/);assert.match(page.node('#session-handoff-content').innerHTML,/已切换/);assert.doesNotMatch(page.node('#session-handoff-content').innerHTML,/data-action="nightly-session"/);await handoffPoll(page);assert.equal(reads,3);
  await page.click('close');assert.equal(page.run('handoffView'),null);assert.match(page.node('#content').innerHTML,/合成账号C/);assert.equal(paths.length,3);assert.ok(paths.every(([path])=>path==='/api/admin/sessions/session/handoffs'));
});

test('manual handoff supports an empty history and retains old CLI and SQLite controls',async()=>{
  let reads=0;const page=await ui(()=>{reads++;return response(handoffRecord({id:null,status:'none',phase:'none'}));});prepareHandoff(page);await page.click('session-actions','session');assert.match(page.node('#session-handoff-content').innerHTML,/近7天暂无转移记录/);await handoffPoll(page);assert.equal(reads,1);await page.click('handoff-edit','session');assert.match(page.node('#session-handoff-content').innerHTML,/登记转移/);assert.doesNotMatch(page.node('#session-handoff-content').innerHTML,/<option value="a"/);assert.match(page.node('#session-handoff-content').innerHTML,/<option value="b" selected/);await handoffPoll(page);assert.equal(reads,1);await page.click('close');
  page.run('state.sessions[0].protocol="chat"');await page.click('session-actions','session');assert.match(page.node('#modal-content').innerHTML,/旧 CLI Session/);assert.match(page.node('#modal-content').innerHTML,/禁止该会话访问/);assert.equal(reads,1);await page.click('close');page.run('state.sessions[0].protocol="responses";state.capabilities={}');await page.click('session-actions','session');assert.match(page.node('#modal-content').innerHTML,/修改绑定账号/);assert.equal(reads,1);
});

test('manual handoff late reads cannot modify a closed, replaced, logged-out or natively closed dialog',async()=>{
  for(const exit of ['close','replace','logout','native','tab']){
    let release,signal;const page=await ui((_path,options)=>(signal=options.signal,new Promise(resolve=>{release=()=>resolve(response(handoffRecord()));})));prepareHandoff(page);const pending=page.click('session-actions','session');await new Promise(setImmediate);
    if(exit==='close')await page.click('close');else if(exit==='replace')page.run('modal("replacement dialog")');else if(exit==='logout')page.run('admin=false;authEpoch++;showLogin()');else if(exit==='native'){page.node('#modal').open=false;page.node('#modal').onclose();}else page.run('setTab("overview")');assert.equal(signal.aborted,true);release();await pending;assert.equal(page.run('handoffView'),null);assert.equal(page.node('#modal-content').innerHTML,exit==='replace'?'replacement dialog':'');
  }
});

test('manual handoff submits only the confirmed target/version, preserves edits on error and never declares success from acceptance',async()=>{
  const calls=[];let fail=true;const page=await ui((path,options)=>{calls.push([path,options]);if(options.method==='POST')return fail?response({error:{message:'绑定已变化，请重新核对'}},409):response({handoff_id:'handoff-two',status:'waiting'},202);return response(handoffRecord());});prepareHandoff(page);page.run('globalThis.FormData=class{get(){return "c";}}');await page.click('session-actions','session');await page.click('handoff-edit');const form=page.node('#session-handoff-form'),submit={disabled:false},selection={disabled:false},event={preventDefault(){},target:{querySelector:s=>s==='[type=submit]'?submit:selection}};
  await form.onsubmit(event);assert.equal(page.node('#session-handoff-error').textContent,'绑定已变化，请重新核对');assert.equal(page.run('handoffView.mode'),'edit');assert.equal(selection.disabled,false);await handoffPoll(page);assert.equal(calls.length,2);assert.deepEqual(JSON.parse(calls[1][1].body),{account_id:'c',expected_route_version:0,replace_handoff_id:'handoff-one'});
  fail=false;await form.onsubmit(event);assert.equal(page.run('handoffView.mode'),'status');assert.match(page.node('#session-handoff-content').innerHTML,/转移已登记/);assert.match(page.node('#session-handoff-content').innerHTML,/等待当前请求完成/);assert.match(page.node('#session-handoff-content').innerHTML,/当前实际绑定<\/dt><dd><strong>合成账号A/);assert.doesNotMatch(page.node('#session-handoff-content').innerHTML,/<strong>已切换/);assert.equal(page.run('state.sessions[0].account_id'),'a');assert.equal(calls.filter(([,options])=>options.method==='POST').length,2);
});

test('manual handoff cancellation reads back actual state, stops after failure and retry recovers without broad refresh',async()=>{
  let reads=0,cancels=0,broken=false;const page=await ui((_path,options)=>{if(options.method==='DELETE'){cancels++;return response(handoffRecord({status:'cancelled',phase:'cancelled',reason:'cancelled'}));}reads++;return broken?response({error:{message:'合成查询失败'}},503):response(handoffRecord(cancels?{status:'cancelled',phase:'cancelled',reason:'cancelled'}:{}));});prepareHandoff(page);await page.click('session-actions','session');broken=true;await handoffPoll(page);assert.match(page.node('#session-handoff-content').innerHTML,/上次读取的快照/);assert.match(page.node('#session-handoff-content').innerHTML,/data-action="handoff-cancel"[^>]+disabled/);await handoffPoll(page);assert.equal(reads,2);await page.click('handoff-cancel');assert.equal(cancels,0);broken=false;await page.click('handoff-refresh');await page.click('handoff-cancel');assert.equal(cancels,1);assert.match(page.node('#session-handoff-content').innerHTML,/已取消待转移/);assert.match(page.node('#session-handoff-content').innerHTML,/当前实际绑定<\/dt><dd><strong>合成账号A/);await handoffPoll(page);assert.equal(reads,4);
});

test('manual handoff stale writes cannot close or paint another form and invalid server state cannot enable actions',async()=>{
  let release;const page=await ui((_path,options)=>options.method==='POST'?new Promise(resolve=>{release=()=>resolve(response({handoff_id:'late',status:'waiting'},202));}):response(handoffRecord()));prepareHandoff(page);page.run('globalThis.FormData=class{get(){return "b";}}');await page.click('route-session','session');const pending=page.node('#session-handoff-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);await page.click('close');page.run('modal("another form")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another form');assert.equal(page.run('handoffView'),null);
  const invalid=await ui(()=>response(handoffRecord({session_id:'other',status:'untrusted'})));prepareHandoff(invalid);await invalid.click('session-actions','session');assert.match(invalid.node('#session-handoff-content').innerHTML,/绑定无效/);assert.doesNotMatch(invalid.node('#session-handoff-content').innerHTML,/data-action="handoff-edit"/);
});

test('manual handoff permits cancellation during target verification and disables it once the binding transaction starts',async()=>{
  for(const phase of ['checking','applying']){
    let cancelled=0;const page=await ui((_path,options)=>{if(options.method==='DELETE'){cancelled++;return response(handoffRecord({status:'cancelled',phase:'cancelled'}));}return response(handoffRecord(cancelled?{status:'cancelled',phase:'cancelled'}:{phase}));});prepareHandoff(page);await page.click('session-actions','session');assert.match(page.node('#session-handoff-content').innerHTML,phase==='checking'?/正在核验目标账号/:/正在切换/);assert.match(page.node('#session-handoff-content').innerHTML,/data-action="handoff-edit"[^>]+disabled/);if(phase==='applying')assert.match(page.node('#session-handoff-content').innerHTML,/data-action="handoff-cancel"[^>]+disabled/);else assert.doesNotMatch(page.node('#session-handoff-content').innerHTML,/data-action="handoff-cancel"[^>]+disabled/);await page.click('handoff-cancel');assert.equal(cancelled,phase==='checking'?1:0);
  }
});

test('recording details merge fields across pages, escape text and stop polling completed or backlogged content',async()=>{
  let reads=0;
  const event=(sequence,kind,content)=>({sequence,kind,provenance:kind==='user'?'client':'upstream',created:1,content});
  const page=await ui(path=>{
    if(path==='/api/admin/requests/r')return response({id:'r',ended:1,timeline:[],recording_state:'pending'});
    reads++;
    return response(reads===1?{state:'pending',turnState:'uncertain',events:[event(1,'user',{field:'u',mode:'append',text:'<img src=x onerror=alert(1)>'}),event(2,'assistant',{field:'a',mode:'append',text:'初始片段'})],next:2,hasMore:true}:
      {state:'complete',events:[event(3,'assistant',{field:'a',mode:'replace',text:'完整回复'}),event(4,'tool_call',{field:'tool',mode:'append',name:'read_file',callId:'fixture-call',text:'{"path":"fixture.txt"}'})],next:4,hasMore:false});
  });
  page.run('admin=true;');await page.click('request-detail','r');let html=page.node('#request-recording').innerHTML;
  assert.match(html,/&lt;img/);assert.doesNotMatch(html,/<img/);assert.match(html,/本轮关联不完整/);
  page.intervals.find(x=>x.delay===4000).fn();await new Promise(setImmediate);assert.equal(reads,1,'backlog requires explicit load-more');
  await page.click('recording-more');html=page.node('#request-recording').innerHTML;assert.match(html,/完整回复/);assert.doesNotMatch(html,/初始片段/);assert.match(html,/read_file/);assert.equal(page.run('recordingDetail.entries.length'),3);
  page.intervals.find(x=>x.delay===4000).fn();await new Promise(setImmediate);assert.equal(reads,2,'completed recordings do not poll');
  await page.click('close');assert.equal(page.run('recordingDetail'),null);
});

test('late recording reads cannot restore a closed dialog and recorded expiry clears displayed content',async()=>{
  let release,signal;
  const page=await ui((path,options)=>path==='/api/admin/requests/r'?response({id:'r',ended:1,timeline:[],recording_state:'complete'}):new Promise(resolve=>{signal=options.signal;release=()=>resolve(response({state:'complete',events:[{sequence:1,kind:'assistant',provenance:'upstream',content:{text:'late synthetic body'}}],next:1,hasMore:false}));}));
  page.run('admin=true;');const pending=page.click('request-detail','r');await new Promise(setImmediate);await page.click('close');assert.equal(signal.aborted,true);release();await pending;assert.equal(page.run('recordingDetail'),null);assert.equal(page.node('#modal-content').innerHTML,'');
  const expiry=await ui(path=>response(path==='/api/admin/requests/r'?{id:'r',ended:1,timeline:[],recording_state:'complete'}:{state:'complete',expiresAt:1500,events:[{sequence:1,kind:'assistant',provenance:'upstream',content:{text:'synthetic retained body'}}],next:1,hasMore:false}));
  expiry.run('admin=true;Date.now=()=>1000;');await expiry.click('request-detail','r');assert.match(expiry.node('#request-recording').innerHTML,/synthetic retained body/);
  expiry.run('Date.now=()=>2000;');expiry.intervals.find(x=>x.delay===4000).fn();assert.doesNotMatch(expiry.node('#request-recording').innerHTML,/synthetic retained body/);assert.match(expiry.node('#request-recording').innerHTML,/正文已过保留期/);assert.equal(expiry.run('recordingDetail.fields.size'),0);
});

test('recording retries validate the complete page before appending and historical details never query the recording endpoint',async()=>{
  let reads=0;const page=await ui(path=>path==='/api/admin/requests/old'?response({id:'old',ended:1,timeline:[]}):path==='/api/admin/requests/r'?response({id:'r',ended:1,timeline:[],recording_state:'partial'}):(reads++,response({state:'partial',events:[{sequence:1,kind:'user',provenance:'client',content:{text:'must not partially append'}},{sequence:1,kind:'assistant',provenance:'upstream',content:{text:'duplicate'}}],next:1,hasMore:false})));
  page.run('admin=true;');await page.click('request-detail','old');assert.equal(reads,0);assert.match(page.node('#request-recording').innerHTML,/历史记录未保存正文/);
  await page.click('request-detail','r');assert.equal(page.run('recordingDetail.entries.length'),0);assert.match(page.node('#request-recording').innerHTML,/正文事件顺序或结构无效/);await page.click('recording-retry');assert.equal(page.run('recordingDetail.entries.length'),0);assert.equal(reads,2);
});

test('slow initial request metadata is not replaced by a premature polling render',async()=>{
  let release,reads=0;const page=await ui(path=>{assert.equal(path,'/api/admin/requests/r');reads++;return new Promise(resolve=>{release=()=>resolve(response({id:'r',ended:1,timeline:[]}));});});
  page.run('admin=true;');const pending=page.click('request-detail','r');page.intervals.find(x=>x.delay===4000).fn();await new Promise(setImmediate);assert.equal(reads,1);release();await pending;assert.match(page.node('#modal-content').innerHTML,/request-phase-detail/);assert.equal(page.run('requestDetailLoading'),false);
});

test('request detail polling can initialize the view after the first metadata read fails',async()=>{
  let reads=0;const page=await ui(()=>++reads===1?response({error:{message:'synthetic outage'}},503):response({id:'r',ended:1,timeline:[]}));
  page.run('admin=true;');await page.click('request-detail','r');assert.equal(page.run('requestDetailLoading'),false);page.intervals.find(x=>x.delay===4000).fn();await new Promise(setImmediate);assert.match(page.node('#modal-content').innerHTML,/request-recording/);assert.equal(page.run('recordingDetail.state'),'historical');
});

test('R22 partial recordings can manually load a recovered prefix without polling or duplicate append',async()=>{
  let reads=0;const page=await ui(path=>path==='/api/admin/requests/r'?response({id:'r',ended:1,timeline:[],recording_state:'partial'}):response(++reads===2?{state:'partial',reason:'queue_limit',events:[{sequence:1,kind:'user',provenance:'client',content:{field:'u',mode:'append',text:'recovered synthetic prefix'}}],next:1,hasMore:false}:{state:'partial',reason:'queue_limit',events:[],next:reads===1?0:1,hasMore:false}));
  page.run('admin=true;');await page.click('request-detail','r');assert.match(page.node('#request-recording').innerHTML,/刷新已保存正文/);
  page.intervals.find(x=>x.delay===4000).fn();await new Promise(setImmediate);assert.equal(reads,1,'partial does not automatically poll');
  await page.click('recording-refresh');assert.match(page.node('#request-recording').innerHTML,/recovered synthetic prefix/);assert.match(page.node('#request-recording').innerHTML,/部分缺失/);
  await page.click('recording-refresh');assert.equal(page.run('recordingDetail.entries.length'),1);assert.equal(page.run('recordingDetail.entries[0].text'),'recovered synthetic prefix');
});

test('PostgreSQL read snapshot differences do not claim that request data necessarily changed',async()=>{
  const page=await ui(()=>response({ok:true}));page.run("requestsData={rows:[],summary:{requests:0,success:0,active:0,average_ms:0,standard:{}},pagination:{page:1,pageSize:25,total:0,totalPages:1,nextCursor:null},statisticsAt:1000,watermark:'list',statisticsWatermark:'summary',statisticsWatermarkKind:'postgres_visibility'};");
  let html=page.run('requestsSection()');assert.match(html,/列表与汇总来自不同读取快照/);assert.doesNotMatch(html,/数据已有变化/);
  page.run('requestsData.statisticsWatermarkKind=undefined;');html=page.run('requestsSection()');assert.match(html,/列表加载后数据已有变化/);
});

test('late admin refresh cannot reopen the console after logout',async()=>{
  let release;
  const page=await ui(path=>path==='/api/admin/state'?new Promise(resolve=>release=()=>resolve(response(snapshot()))):response({ok:true}));
  page.run('admin=true;state={};');
  const pending=page.run('refresh()');
  await page.node('#logout').onclick();
  assert.equal(page.node('#shell').classList.values.has('hidden'),true);
  release();await pending;
  assert.equal(page.node('#shell').classList.values.has('hidden'),true);
  assert.equal(page.run('state'),null);
});

test('employee list pairs every full Key with its expiry and copy action below the name',async()=>{
 const page=await ui(()=>response({ok:true}));
 page.run("admin=true;tab='members';state={..."+JSON.stringify(snapshot())+",members:[{id:'m',name:'员工<&>',enabled:1,usage_limits:{enabled:false,rules:[]}}],keys:[{id:'k1',member_id:'m',full_key:'synthetic-key-one',expires:1,enabled:1},{id:'k2',member_id:'m',full_key:'synthetic-key-two',expires:null,enabled:1,allowed_models:null}]};render();");
 const html=page.node('#content').innerHTML;assert.match(html,/员工&lt;&amp;&gt;/);assert.ok(html.indexOf('员工&lt;&amp;&gt;')<html.indexOf('synthetic-key-one'));
 assert.match(html,/synthetic-key-one/);assert.match(html,/synthetic-key-two/);assert.match(html,/已过期/);assert.match(html,/永久有效/);
 await page.click('copy-key','k2');assert.deepEqual(page.copied,['synthetic-key-two\n可用模型：无限制\n模型限额：无限制']);
});

test('late routing explanation cannot overwrite a dialog opened after closing it',async()=>{
 let release;const page=await ui(()=>new Promise(r=>release=()=>r(response({mode:'auto',accounts:[],configuration:{},basis:null}))));
 page.run('admin=true;');const pending=page.click('routing-explanation');await page.click('close');page.run("modal('<h2>另一个窗口</h2>')");release();await pending;
 assert.equal(page.node('#modal-content').innerHTML,'<h2>另一个窗口</h2>');
});

test('closing a request phase dialog prevents late polling results from restoring it',async()=>{
 let release;const page=await ui(()=>new Promise(r=>release=()=>r(response({id:'r',timeline:[]}))));
 page.run('admin=true;');const pending=page.click('request-detail','r');await page.click('close');release();await pending;
 assert.equal(page.node('#modal').open,false);assert.equal(page.node('#modal-content').innerHTML,'');assert.equal(page.run('requestDetailId'),'');
});

test('nightly history names skipped account groups and preserves heavy-session exclusion reasons',async()=>{
 const page=await ui(()=>response({ok:true}));
 const result={day:'2026-10-27',status:'completed',accounts:[{id:'a',name:'测试组A'},{id:'b',name:'测试组B'},{id:'c',name:'测试组C'}],moves:[],skipped:[{accounts:['a','b'],reason:'incomparable_quota'},{accounts:['c'],reason:'unknown_fixed_load'}],summaries:[{accounts:[],planning:{reason:'infeasible',prioritySessions:[{session_id:'heavy-one'}],heavySkipped:[{session_id:'heavy-two',reason:'cannot_fit'}]}}]};
 const html=page.run('nightlyHistory('+JSON.stringify(result)+')');assert.match(html,/测试组A \/ 测试组B/);assert.match(html,/测试组C/);assert.match(html,/额度窗口或套餐不可比较/);assert.match(html,/固定会话缺少明确模型费率或历史样本/);assert.match(html,/heavy-one/);assert.match(html,/heavy-two/);assert.match(html,/会话负载无法放入其他账号的容差范围/);
});

test('logout clears history cache and a pending history page cannot restore private data',async()=>{
 let release;const page=await ui(path=>path.startsWith('/api/admin/history')?new Promise(r=>release=()=>r(response({accounts:[],rows:[{id:'private-history'}],pagination:{page:1,pageSize:25,total:1,totalPages:1}}))):response({ok:true}));
 page.run('admin=true;state='+JSON.stringify({...snapshot(),keys:[]})+";tab='requests';");
 const pending=page.run('tab="history";loadHistory()');await page.node('#logout').onclick();release();await pending;
 assert.equal(page.run('historyData'),null);assert.equal(page.node('#content').innerHTML,'');assert.equal(page.run('recordView'),'usage');
});
test('系统操作历史归入系统管理，离开页面使迟到历史失效且不归入使用数据',async()=>{
 let release;const paths=[],page=await ui(path=>{paths.push(path);return new Promise(resolve=>release=()=>resolve(response({accounts:[],rows:[],pagination:{page:1,total:0,totalPages:1}})));});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),keys:[]})+';tab="history";');
 page.run('tab="overview";render();tab="history"');const previous=page.node('#content').innerHTML;const pending=page.run('loadHistory()');assert.equal(page.run('historyLoading'),true);assert.notEqual(page.node('#content').innerHTML,previous);assert.match(page.node('#content').innerHTML,/connection-tabs/);assert.doesNotMatch(page.node('#content').innerHTML,/overview-controls/);assert.doesNotMatch(previous,/正在读取/);assert.ok(!page.run('recordTabs()').includes('data-id="history"'));
 page.run('setTab("accounts")');release();await pending;
 assert.equal(page.run('historyData'),null);assert.equal(page.run('historyLoading'),false);assert.equal(paths.length,1);assert.ok(paths[0].startsWith('/api/admin/history?'));
});
test('公司池切换检查显示缺少来源的部门与模型',async()=>{
 const page=await ui(path=>{
  assert.equal(path,'/api/admin/company-pool/rollout-preview?limit=20');
  return response({history_days:7,rows:[{id:'department',name:'合成部门',state:'missing_models',
    models:[{model:'missing-model',policy:'api_only',state:'no_source'},{model:'covered-model',policy:'inherit',state:'covered'}]}]});
 });
 page.run('admin=true;managementIdentity={company_management:true,role:"super_admin"};departmentView="global";state={capabilities:{companyPool:true}}');
 page.run("tab='playground';connectionView='departments'");
 assert.doesNotMatch(page.run('connectionTabs()'),/department-pool-rollout|公司池切换检查/);
 assert.match(page.run('connectionTabs()'),/部门管理/);
 const policy={company:100,department:0,availability:{company:{ready:1},department:{ready:0}}};
 page.run('const realRolloutApi=api;api=(path,...args)=>path.endsWith("/pool-policy")?Promise.resolve('+JSON.stringify(policy)+'):realRolloutApi(path,...args)');
 await page.run('openPoolPolicyEditor("department",{fromList:true,row:{name:"合成部门",company_pool_configurable:true}})');
 assert.match(page.node('#modal-content').innerHTML,/data-action="department-pool-rollout"[^>]*>切换检查/);
 await page.run('openCompanyPoolRollout()');
 const html=page.node('#modal-content').innerHTML;
 assert.match(html,/合成部门/);assert.match(html,/missing-model（仅 API，该 Key 策略暂无合格来源）/);
 assert.doesNotMatch(html,/covered-model/);
});
test('部门额度卡接收独立的滚动七天窗口',async()=>{
 const windowEnd=Date.UTC(2026,10,21,3),windowStart=windowEnd-7*24*60*60*1000;
 const page=await ui(path=>{
  assert.equal(path,'/api/admin/departments/team-a/daily-quota');
  return response({department_id:'team-a',window_kind:'rolling_7d',window_start:windowStart,window_end:windowEnd,
   resets_at:null,state:'active',used_usd:12.34,limit_usd:50,available_usd:37.66,reserved_usd:0});
 });
 page.run('admin=true;tab="overview";departmentView="team-a";state='+JSON.stringify({
  observedAt:windowEnd,overviewCountsPending:true,usageWindow:{end:windowEnd+1000},capabilities:{departmentDailyQuota:true},
 }));
 await page.run('loadOverviewQuota()');
 const card=page.run('overviewQuotaMarkup()');
 assert.match(card,/部门滚动 7 天额度/);
 assert.match(card,/\$12\.34.*\$50\.00/);
 assert.doesNotMatch(card,/重试/);
});
test('部门额度列表和总览保留金额与暂停状态，不提示历史请求正在结算',async()=>{
 const page=await ui(()=>response({}));
 for(const state of ['pending','active','paused']){
  const quota=JSON.stringify({state,used_usd:8,limit_usd:state==='paused'?0:50,available_usd:null});
  for(const output of [page.run('departmentQuotaLabel('+quota+')'),page.run('departmentQuotaOverview('+quota+').join(" ")')]){
   assert.match(output,/\$8\.00/);
   assert.match(output,state==='paused'?/\$0\.00/:/\$50\.00/);
   assert.equal(output.includes('已暂停'),state==='paused');
   assert.doesNotMatch(output,/后台结算中|额度内可继续请求/);
  }
 }
});

test('侧栏管理设置集中入口并按实际环境提供备份，员工不见管理操作',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);return response({});});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),mode:'PostgreSQL · 开发验证',capabilities:{recordingHistory:true}}));
 const pg=page.run('managementSettings()');assert.match(pg,/下载平台文档/);assert.match(pg,/模型费率/);assert.match(pg,/正文保留期/);assert.doesNotMatch(pg,/备份由运维命令管理/);assert.ok(!pg.includes('data-action="backup"'));
 await page.click('backup');assert.deepEqual(paths,[]);
 page.run('state.mode="本机 · 订阅测试"');assert.match(page.run('managementSettings()'),/data-action="backup"/);
 page.run('admin=false');assert.equal(page.run('managementSettings()'),'');
});
test('公司全局配置备份只显示归档标识和受控生成入口',async()=>{
 const paths=[],page=await ui((path,options)=>{
  paths.push([path,options.method]);return response({rows:[{id:'backup-123',created:1760000000000,bytes:2048}],can_create:true});
 });
 page.run('admin=true;managementIdentity={company_management:true,role:"super_admin"};departmentView="global";state={capabilities:{platformBackups:true}}');
 assert.match(page.run('managementSettings()'),/平台配置备份/);
 await page.run('showPlatformBackups()');
 assert.match(page.node('#modal-content').innerHTML,/backup-123/);
 assert.match(page.node('#modal-content').innerHTML,/生成配置备份/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/下载|删除/);
 await page.run('showPlatformBackups(true)');
 assert.deepEqual(paths,[['/api/admin/platform-backups','GET'],['/api/admin/platform-backups','POST'],['/api/admin/platform-backups','GET']]);
 page.run('departmentView="department"');
 assert.doesNotMatch(page.run('managementSettings()'),/平台配置备份/);
 await page.run('showPlatformBackups()');
 assert.equal(paths.length,3);
});
test('手动刷新只显示侧栏反馈，切页和失败会解除，后台刷新不罩页面',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>release=()=>resolve(response({...snapshot(),busy:9}))));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="accounts";render();');
 const pending=page.run('refresh()');assert.equal(page.run('pageRefreshing()'),true);assert.equal(page.node('#refresh').disabled,true);assert.equal(page.node('#page-refresh-note').hidden,true);
 page.run('setTab("members")');assert.equal(page.run('pageRefreshing()'),false);assert.equal(page.node('#refresh').disabled,false);release();await pending;assert.equal(page.run('state.busy'),0);assert.equal(page.run('foregroundRefreshVersion'),0);
 const failed=await ui(()=>response({error:{message:'合成刷新失败'}},503));failed.run('admin=true;state='+JSON.stringify(snapshot())+';tab="accounts";render();');await failed.run('refresh()');assert.equal(failed.run('pageRefreshing()'),false);assert.equal(failed.node('#refresh').disabled,false);assert.match(failed.node('#page-read-feedback').innerHTML,/合成刷新失败/);assert.equal(failed.node('#toast').textContent,'');
 let finish;const background=await ui(()=>new Promise(resolve=>finish=()=>resolve(response(snapshot()))));background.run('admin=true;state='+JSON.stringify(snapshot())+';tab="accounts";render();');const updating=background.run('automaticRefresh()');assert.equal(background.run('pageRefreshing()'),false);assert.equal(background.node('#refresh').disabled,false);finish();await updating;
});

test('expired admin session closes modal and allows password entry',async()=>{
  const page=await ui(()=>response({error:{message:'expired'}},401));
  page.run('admin=true;state={};');page.node('#modal').open=true;
  await assert.rejects(page.run("api('/api/admin/members','POST',{})"),/expired/);
  assert.equal(page.node('#modal').open,false);
  assert.equal(page.node('#login').classList.values.has('hidden'),false);
  assert.equal(page.node('#shell').classList.values.has('hidden'),true);
  assert.equal(page.run('admin'),false);
});

test('stale unauthorized response cannot revoke a newer login',async()=>{
  let release;
  const page=await ui(()=>new Promise(resolve=>release=()=>resolve(response({error:{message:'old expired session'}},401))));
  page.run('admin=true;state={};');
  const pending=page.run("api('/api/admin/state')");
  page.run('authEpoch++;admin=true;state={newLogin:true};showShell();');
  release();await assert.rejects(pending,/old expired session/);
  assert.equal(page.run('admin'),true);
  assert.equal(page.run('state.newLogin'),true);
  assert.equal(page.node('#shell').classList.values.has('hidden'),false);
});

test('late successful admin response cannot reveal a generated key after logout',async()=>{
  let release;
  const page=await ui(path=>path==='/api/admin/keys'?new Promise(resolve=>release=()=>resolve(response({secret:'test-only-generated-key'}))):response({ok:true}));
  page.run('admin=true;state={};');
  const pending=page.run("api('/api/admin/keys','POST',{}).then(r=>showSecret(r.secret))");
  await page.node('#logout').onclick();
  release();await assert.rejects(pending,/登录状态已变更/);
  assert.equal(page.node('#modal').open,false);
  assert.equal(page.node('#modal-content').innerHTML,'');
  assert.equal(page.node('#shell').classList.values.has('hidden'),true);
});

test('expired admin session removes employee key, conversation and private markup',async()=>{
  const page=await ui(()=>response({error:{message:'expired'}},401));
  page.run("admin=true;state={};testKey='test-only-key';chat=[{role:'user',content:'private prompt'}];chatSession='session';draft='private draft';");
  page.node('#content').innerHTML='private stats';page.node('#modal-content').innerHTML='private key';
  await assert.rejects(page.run("api('/api/admin/state')"),/expired/);
  assert.equal(page.run('testKey+chatSession+draft'),'');
  assert.equal(page.run('chat.length'),0);
  assert.equal(page.node('#content').innerHTML,'');
  assert.equal(page.node('#modal-content').innerHTML,'');
  page.run("showSecret('late-key')");
  assert.equal(page.node('#modal').open,false);
});

test('pending chat completion cannot reopen a session-expired screen or restore its conversation',async()=>{
  let release;
  const page=await ui(path=>path==='/api/me'?response({id:'employee'}):path==='/v1/responses'?new Promise(resolve=>release=()=>resolve(response({output_text:'private reply'}))):response({error:{message:'expired'}},401));
  page.run("admin=true;tab='playground';state={};setTestKey('test-only-key');testModels=[{id:'test-model',route:'responses'}];chatModel='test-model';");
  page.node('#test-key').value='test-only-key';page.node('#prompt').value='private prompt';
  const pending=page.run('sendChat({preventDefault(){}})');await new Promise(setImmediate);
  await assert.rejects(page.run("api('/api/admin/state')"),/expired/);
  release();await pending;
  assert.equal(page.run('chat.length'),0);
  assert.equal(page.run('chatSession+testKey+draft'),'');
  assert.equal(page.run('sending'),false);
  assert.equal(page.node('#shell').classList.values.has('hidden'),true);
});

test('请求测试按员工 Key 目录选择真实模型并用同一客户端会话重放完整对话',async()=>{
 const calls=[],posts=[],page=await ui((path,options)=>{
  calls.push(path);assert.equal(options.headers.Authorization,'Bearer test-key');
  if(path==='/api/me')return response({name:'测试员工'});
  if(path==='/v1/platform/models')return response({error:{message:'仅支持 Responses'}},409);
  if(path==='/v1/models?catalog=harbor-web')return response({data:[{id:'codex'},{id:'gpt-test'}]});
  assert.equal(path,'/v1/responses');posts.push(JSON.parse(options.body));
  if(posts.length===3)return response({error:{message:'额度不足'}},429);
  return response({output:[{type:'reasoning',summary:[]},{type:'message',role:'assistant',content:[{type:'output_text',text:'收到'}]}]});
 });
 page.run("tab='playground'");page.node('#test-key').value='test-key';await page.run('checkKey()');
 assert.equal(page.run('testModels.map(row=>row.id).join()'),'gpt-test');
 for(const prompt of ['第一轮','第二轮','第三轮']){
  page.node('#prompt').value=prompt;await page.run('sendChat({preventDefault(){}})');
 }
 assert.equal(posts.length,3);assert.deepEqual(posts.map(p=>p.input.length),[1,3,5]);
 assert.ok(posts.every(p=>p.prompt_cache_key===posts[0].prompt_cache_key&&p.model==='gpt-test'&&p.stream===false&&!p.store));
 assert.match(posts[0].prompt_cache_key,/^[a-f0-9-]{36}$/);assert.equal(posts[1].input[1].content,'收到');
 assert.equal(page.run('chat.length'),4);assert.equal(page.run('draft'),'第三轮');
 page.run("setTestKey('replacement')");assert.equal(page.run('chat.length+testModels.length'),0);assert.equal(page.run('chatSession'),'');
});
test('Gemini 请求测试使用平台接口，后续请求保留完整对话和平台会话',async()=>{
 const writes=[];
 const page=await ui((path,options)=>{
  if(path==='/api/me')return response({name:'员工'});
  if(path==='/v1/models?catalog=harbor-web')return response({error:{message:'Codex 目录暂不可用'}},503);
  if(path==='/v1/platform/models')return response({data:[{id:'qoder/project'},{id:'gemini/gemini-4-neon'}]});
  assert.equal(path,'/v1/platform/chat/completions');
  writes.push(JSON.parse(options.body));
  return response({choices:[{message:{content:'平台回复'}}],session_id:'platform-session'});
 });
 page.run("tab='playground'");
 page.node('#test-key').value='platform-key';
 await page.run('checkKey()');
 assert.deepEqual(Array.from(page.run('testModels.map(row=>row.id)')),['gemini/gemini-4-neon']);
 for(const prompt of ['第一轮','第二轮']){
  page.node('#prompt').value=prompt;
  await page.run('sendChat({preventDefault(){}})');
 }
 assert.deepEqual(writes,[
  {model:'gemini/gemini-4-neon',stream:false,messages:[{role:'user',content:'第一轮'}]},
  {model:'gemini/gemini-4-neon',stream:false,session_id:'platform-session',messages:[
   {role:'user',content:'第一轮'},{role:'assistant',content:'平台回复'},{role:'user',content:'第二轮'},
  ]},
 ]);
 assert.equal(page.run('chat.at(-1).content'),'平台回复');
 assert.equal(page.run('chatSession'),'platform-session');
});
test('quota lookup for a replaced key does not display the prior employee data',async()=>{
  let release;
  const page=await ui(path=>path!=='/api/me'?response({data:[]}):new Promise(resolve=>release=()=>resolve(response({name:'Previous employee',used:1,quota:null,keyUsed:1,keyQuota:null,reserved:0}))));
  page.run("tab='playground';");page.node('#test-key').value='old-test-key';
  const pending=page.run('checkKey()');
  page.node('#test-key').value='new-test-key';
  release();await pending;
  assert.equal(page.node('#my-quota').textContent,'');
});

test('closing the generated key dialog removes the plaintext key markup',async()=>{
  const page=await ui(()=>response({ok:true}));
  page.run("admin=true;modal('test-only-private-key');close();");
  assert.equal(page.node('#modal').open,false);
  assert.equal(page.node('#modal-content').innerHTML,'');
});

test('Escape dismisses the key dialog and clears its private content',async()=>{
  const page=await ui(()=>response({ok:true}));let prevented=false;
  page.run("admin=true;modal('test-only-private-key');");
  page.node('#modal').oncancel({preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.equal(page.node('#modal').open,false);
  assert.equal(page.node('#modal-content').innerHTML,'');
});

test('CSV export does not download private statistics after logout',async()=>{
  let release;
  const page=await ui(path=>path==='/api/admin/export'?{ok:true,blob:()=>new Promise(resolve=>release=()=>resolve({}))}:response({ok:true}));
  page.run('admin=true;state={};');
  const pending=page.click('export');await new Promise(setImmediate);
  await page.node('#logout').onclick();
  release();await pending;
  assert.deepEqual(page.downloads,[]);
  assert.equal(page.node('#toast').textContent,'');
});

test('login shows a usable official link and code and opens the browser from the click',async()=>{
  const calls=[];const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/state'?{...snapshot(),accounts:[{id:'one',name:'Test',kind:'codex',state:'login',token_budget:null}]}:{type:'device',verificationUrl:'https://auth.openai.com/codex/device',userCode:'TEST-ONLY',expiresAt:Date.now()+600000});});
  page.run("admin=true;state={accounts:[{id:'one',name:'Test',kind:'codex'}]};tab='accounts';");
  await page.click('login-account','one');assert.equal(page.node('#modal').open,true);assert.equal(page.node('#device-code').textContent,'TEST-ONLY');assert.equal(page.node('#device-link').href,'https://auth.openai.com/codex/device');assert.equal(page.popups[0].url,'https://auth.openai.com/codex/device');assert.equal(page.popups[0].opener,null);
  assert.equal(calls[0][0],'/api/admin/accounts/one/login');assert.ok(page.timers.some(x=>x.delay===2000&&x.active));
  page.run('close()');assert.ok(page.timers.some(x=>x.delay===2000&&x.active));assert.equal(page.node('#modal-content').innerHTML,'');page.run('stopOfficialLoginWatch()');
});
test('login failures close the blank popup and show the actual failure instead of a success toast',async()=>{
  const page=await ui(()=>response({error:{message:'设备授权不可用'}},502));page.run("admin=true;state={accounts:[{id:'one',name:'Test',kind:'codex'}]};");
  await page.click('login-account','one');assert.equal(page.popups[0].closed,true);assert.match(page.node('#modal-content').innerHTML,/设备授权不可用/);assert.ok(!page.node('#modal-content').innerHTML.includes('已启动'));
});
test('empty login responses show a usable HTTP error without exposing the JSON parser exception',async()=>{
  const page=await ui(()=>({ok:false,status:502,json:async()=>{throw SyntaxError('Unexpected end of JSON input');}}));
  page.run("admin=true;state={accounts:[{id:'one',name:'Test',kind:'codex'}]};");
  await page.click('login-account','one');
  assert.equal(page.popups[0].closed,true);
  assert.match(page.node('#modal-content').innerHTML,/HTTP 502/);
  assert.ok(!page.node('#modal-content').innerHTML.includes('Unexpected end'));
});
test('empty unauthorized responses still clear private data and return to password entry',async()=>{
  const page=await ui(()=>({ok:false,status:401,json:async()=>{throw SyntaxError('Unexpected end of JSON input');}}));
  page.run("admin=true;state={};testKey='private-test-key';modal('private-data');");
  await assert.rejects(page.run("api('/api/admin/state')"),/HTTP 401/);
  assert.equal(page.run('admin'),false);assert.equal(page.run('state'),null);
  assert.equal(page.run('testKey'),'');assert.equal(page.node('#modal-content').innerHTML,'');
});
test('remove requires confirmation and sends an authenticated DELETE without removing history locally',async()=>{
  const calls=[];const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/state'?snapshot():{ok:true});});
  page.run("admin=true;state={accounts:[{id:'one',name:'Test',kind:'codex'}]};");await page.click('remove-account','one');assert.equal(calls.length,0);assert.match(page.node('#modal-content').innerHTML,/历史用量/);
  await page.click('confirm-remove-account','one');assert.equal(calls[0][0],'/api/admin/accounts/one');assert.equal(calls[0][1].method,'DELETE');assert.equal(page.node('#modal').open,false);assert.match(page.node('#toast').textContent,/已移除/);
});
test('a login response arriving after logout cannot open the official page or reveal the code',async()=>{
  let release;const page=await ui(path=>path.endsWith('/login')?new Promise(resolve=>release=()=>resolve(response({type:'device',verificationUrl:'https://auth.openai.com/codex/device',userCode:'TEST-ONLY'}))):response({ok:true}));
  page.run("admin=true;state={accounts:[{id:'one',name:'Test',kind:'codex'}]};");const pending=page.click('login-account','one');await new Promise(setImmediate);await page.node('#logout').onclick();release();await pending;
  assert.equal(page.popups[0].closed,true);assert.equal(page.popups[0].url,undefined);assert.equal(page.node('#modal').open,false);assert.equal(page.node('#modal-content').innerHTML,'');
});
test('Key deletion requires confirmation, cancellation is safe and history remains visible',async()=>{
 const calls=[],data={...snapshot(),keys:[],members:[{id:'member',name:'Fixture',used:70,quota:null,reserved:0}]};
 const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/state'?data:path==='/api/admin/requests/request'?{id:'request',key_prefix:'fixture',key_removed_at:1,started:1,ended:2,timeline:[]}:{ok:true});});
 page.run("admin=true;state={keys:[{id:'key',member_id:'member',prefix:'fixture'}]};");
 await page.click('remove-key','key');assert.equal(calls.length,0);assert.match(page.node('#modal-content').innerHTML,/无法恢复/);await page.click('close');assert.equal(calls.length,0);
 await page.click('remove-key','key');await page.click('confirm-remove-key','key');assert.equal(calls[0][0],'/api/admin/keys/key');assert.equal(calls[0][1].method,'DELETE');assert.match(page.node('#toast').textContent,/已删除/);assert.ok(!page.node('#modal-content').innerHTML.includes('data-action="remove-key"'));
 page.run("state.requests=[{id:'request',key_id:'key',key_prefix:'fixture',key_removed_at:1,started:1,input:60,output:10,reserved:0}];");await page.click('request-detail','request');assert.match(page.node('#modal-content').innerHTML,/fixture…（已删除）/);
});
test('a late Key deletion response after logout cannot reopen employee details',async()=>{
 let release;const page=await ui(path=>path==='/api/admin/keys/key'?new Promise(r=>release=()=>r(response({ok:true}))):response(snapshot()));
 page.run("admin=true;state={keys:[{id:'key',member_id:'member'}]};");const pending=page.click('confirm-remove-key','key');await new Promise(setImmediate);await page.node('#logout').onclick();release();await pending;assert.equal(page.node('#modal').open,false);assert.equal(page.run('state'),null);
});

test('usage displays full Keys and reference USD without raw Token statistics',async()=>{
 const page=await ui(()=>response(snapshot()));page.run(`admin=true;state={members:[{id:'m',name:'Fixture',enabled:1}],keys:[{id:'k',member_id:'m',prefix:'hg_fixture',full_key:'hg_fixture_complete_only',standard:{total:0.000001,unmetered:0,unpriced:0},standard_12h:{total:0},enabled:1}]};`);
 const html=page.run('usageTable(usageRows())');assert.match(html,/hg_fixture_complete_only/);assert.match(html,/copy-key/);assert.match(html,/滚动7天参考消耗（USD）/);assert.match(html,/\$0\.00</);assert.doesNotMatch(html,/亿 Token/);
 assert.equal(page.run('referenceMoney(3.3)'), '$3.30');assert.equal(page.run('referenceMoney(null)'), '—');assert.equal(page.run('referenceMoney(0.00000001)'), '$0.00');assert.equal(page.run('referenceMoney(1.005)'), '$1.01');assert.equal(page.run('referenceMoney(1234.567)'), '$1,234.57');
 assert.match(page.run("keyDisplay({prefix:'old'})"),/下次成功调用后补全/);
});
test('stale official quotas remain visible with their age instead of disappearing',async()=>{
 const page=await ui(()=>response(snapshot()));
 const html=page.run(`quotaCard({quota_json:JSON.stringify({remaining:42,checked:Date.now()-600000,windows:[{used:58,minutes:300,reset:Date.now()-1000}]})})`);
 assert.match(html,/42/);assert.match(html,/上次官方额度/);assert.match(html,/待刷新/);assert.match(html,/当前余量待确认/);
});
test('session table exposes only routing metadata and hides normal binding status',async()=>{
 const page=await ui(()=>response(snapshot()));page.run(`admin=true;tab='sessions';state={sessions:[{id:'s',client_session_id:'01234567-89ab-7cde-8fab-0123456789ab',title:'<img src=x onerror=alert(1)>',enabled:1,protocol:'responses',upstream_thread:'forwarded-fixture',request_count:2,state:'active'}]};render();`);
 const html=page.node('#content').innerHTML;
 assert.match(html,/<th>Codex Session \/ 员工<\/th><th>绑定账号<\/th><th>近7天请求数<\/th><th>最近活动<\/th><th>操作<\/th>/);
 assert.match(html,/<td class="mono">01234567-89ab-7cde-8fab-0123456789ab<small>/);assert.ok(!html.includes('onerror'));assert.ok(!html.includes('会话名称'));assert.ok(!html.includes('forwarded-fixture'));assert.ok(!html.includes('已绑定'));assert.match(html,/管理会话/);
 await page.click('session-actions','s');assert.match(page.node('#modal-content').innerHTML,/<p class="mono muted">01234567-89ab-7cde-8fab-0123456789ab<\/p>/);assert.ok(!page.node('#modal-content').innerHTML.includes('onerror'));assert.ok(!page.node('#modal-content').innerHTML.includes('修改会话名称'));assert.match(page.node('#modal-content').innerHTML,/修改绑定账号/);assert.match(page.node('#modal-content').innerHTML,/禁止该会话访问/);
 page.run(`state.sessions[0].enabled=0;render();`);assert.doesNotMatch(page.node('#content').innerHTML,/已禁止访问/);await page.click('session-actions','s');assert.match(page.node('#modal-content').innerHTML,/已禁止访问/);
 await page.click('session-actions','s');assert.match(page.node('#modal-content').innerHTML,/恢复该会话访问/);assert.ok(!page.node('#modal-content').innerHTML.includes('修改绑定账号'));
});

test('missing client Session is explicit and never falls back to internal routing identifiers',async()=>{
 const page=await ui(()=>response(snapshot()));
 assert.equal(page.run("sessionDisplayId({id:'internal',upstream_thread:'upstream',protocol:'responses'})"),'未获取');
 assert.equal(page.run("sessionDisplayId({id:'internal',upstream_id:'upstream',protocol:'chat'})"),'旧 CLI 会话');
});

test('positive automatic weights are never displayed as zero or one hundred after rounding',async()=>{
 const page=await ui(()=>response(snapshot()));
 assert.equal(page.run('weightPercent(0.000001)'),'低于0.01%');assert.equal(page.run('weightPercent(99.999999)'),'高于99.99%');
 assert.equal(page.run('weightPercent(0)'),'0.00%');assert.equal(page.run('weightPercent(100)'),'100.00%');
});
test('temporary weight editor uses server version and offers explicit automatic restore',async()=>{
 const calls=[],data={...snapshot(),accounts:[{id:'a',name:'Account A',kind:'codex',enabled:1,state:'ready'},{id:'b',name:'Account B',kind:'codex',enabled:1,state:'ready'}],balancing:{settings:{weighted:true},weights:{mode:'manual',configuration:{mode:'manual',weights:{a:100,b:0},expires:1800000000000,version:7},accounts:[{id:'a',automatic:68.965,effective:100},{id:'b',automatic:31.035,effective:0}]}}};
 const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/state'?data:{ok:true});});
 page.run('admin=true;state='+JSON.stringify(data)+';');await page.click('routing-weights');
 const html=page.node('#modal-content').innerHTML;assert.match(html,/value="100"/);assert.match(html,/value="0"/);assert.match(html,/下次定时调整/);assert.match(html,/权重合计须为100%/);assert.doesNotMatch(html,/每天北京时间02:00恢复自动|0权重不参与兜底|重复额度查询不会覆盖/);
 assert.match(html,/data-weight-version="7"/);await page.click('routing-auto','',{weightVersion:'7'});const saved=calls.find(([p])=>p==='/api/admin/balancing/weights');assert.deepEqual(JSON.parse(saved[1].body),{mode:'auto',expected_version:7});
});

test('Key参考消耗明细只展示滚动7天窗口，总览仅保留汇总',async()=>{
 const page=await ui(()=>response(snapshot()));
 page.run(`admin=true;state={...${JSON.stringify(snapshot())},keys:[{id:'key',member_id:'member',prefix:'hg_fixture',standard:{total:2,unmetered:12,unpriced:1},standard_12h:{total:0.3,unmetered:0,unpriced:0},enabled:1}],members:[{id:'member',name:'Fixture',enabled:1}],sessions:[]};tab='overview';render();`);
 assert.doesNotMatch(page.node('#content').innerHTML,/近12小时参考消耗（USD）|hg_fixture|最近用量/);page.run("tab='requests';recordView='usage';render();");
 assert.match(page.node('#content').innerHTML,/下载平台文档/);assert.match(page.node('#content').innerHTML,/aria-label="下载平台文档"/);
 assert.match(page.node('#content').innerHTML,/滚动7天参考消耗（USD）/);assert.match(page.node('#content').innerHTML,/\$2\.00/);assert.doesNotMatch(page.node('#content').innerHTML,/近12小时参考消耗|\$0\.30/);assert.doesNotMatch(page.node('#content').innerHTML,/近7天未计量请求/);
 assert.equal(page.node('#modal').open,false);await page.click('download-platform-guide');assert.equal(page.node('#modal').open,false);
 page.run("tab='requests';render();");assert.match(page.node('#content').innerHTML,/下载平台文档/);
});
test('uncertain Responses warning appears only in session management, with temporary deadline',async()=>{
 const page=await ui(()=>response(snapshot()));
 page.run(`admin=true;state={...${JSON.stringify(snapshot())},sessions:[{id:'session',protocol:'responses',enabled:1,state:'uncertain',nightly_enabled:0,nightly_expires:Date.now()+1000,member_name:'Fixture',account_name:'Fixture account'}]};tab='sessions';render();`);
 assert.doesNotMatch(page.node('#content').innerHTML,/可继续 · 用量可能漏计/);await page.click('session-actions','session');
 assert.match(page.node('#modal-content').innerHTML,/可继续 · 用量可能漏计/);assert.match(page.node('#modal-content').innerHTML,/固定至/);assert.match(page.node('#modal-content').innerHTML,/北京时间/);assert.match(page.node('#modal-content').innerHTML,/恢复自动调整/);
 page.run("state.sessions[0].enabled=0;render();");assert.doesNotMatch(page.node('#content').innerHTML,/已禁止访问/);await page.click('session-actions','session');assert.match(page.node('#modal-content').innerHTML,/已禁止访问/);
});

test('every session action cell contains only the management button, including disabled and legacy sessions',async()=>{
 const page=await ui(()=>response(snapshot())),sessions=[['active','responses',1],['uncertain','responses',1],['uncertain','chat',1],['active','responses',0],['new','responses',1]].map(([state,protocol,enabled],i)=>({id:'s'+i,state,protocol,enabled,member_name:'Fixture',account_name:'Fixture'}));
 page.run(`admin=true;state={...${JSON.stringify(snapshot())},sessions:${JSON.stringify(sessions)}};tab='sessions';render();`);
 const cells=[...page.node('#content').innerHTML.matchAll(/<td>((?:(?!<\/td>).)*)<\/td><\/tr>/g)].map(m=>m[1]);assert.equal(cells.length,5);
 for(const cell of cells)assert.match(cell,/^<button[^>]*data-action="session-actions"[^>]*>管理会话<\/button>$/);
 assert.doesNotMatch(page.node('#content').innerHTML,/最多100个/);
});
test('session pagination preserves pages on refresh and rejects late results from an earlier page',async()=>{
 const base={...snapshot(),sessions:[],sessionsPagination:{page:1,pageSize:25,total:130,totalPages:6}},pending=[],paths=[];
 const page=await ui(path=>{paths.push(path);return new Promise(resolve=>pending.push(resolve));});
 page.run(`admin=true;state=${JSON.stringify(base)};tab='sessions';render();`);
 const older=page.run('refresh()'),next=page.click('sessions-page','2');assert.match(paths.at(-1),/session_page=2/);assert.equal(page.run('sessionsLoading'),true);
 const size=paths.length;await page.click('sessions-page','3');assert.equal(paths.length,size,'paging is disabled during load');
 pending[1](response({...base,sessionsPagination:{...base.sessionsPagination,page:2}}));await next;pending[0](response(base));await older;
 assert.equal(page.run('state.sessionsPagination.page'),2);assert.equal(page.run('sessionsPage'),2);assert.equal(page.run('sessionsLoading'),false);
 const refreshed=page.run('refresh()');assert.match(paths.at(-1),/session_page=2/);pending[2](response({...base,sessionsPagination:{...base.sessionsPagination,page:2}}));await refreshed;
 const changed=page.node('#session-page-size').onchange({target:{value:'100'}});assert.match(paths.at(-1),/session_page=1&session_page_size=100/);pending[3](response({...base,sessionsPagination:{page:1,pageSize:100,total:130,totalPages:2}}));await changed;
 assert.equal(page.run('sessionsPageSize'),100);assert.equal(page.run('sessionsPage'),1);
});
test('failed page changes retain the last confirmed page and unlock pagination',async()=>{
 const page=await ui(()=>response({error:{message:'synthetic network failure'}},503));
 page.run(`admin=true;state={...${JSON.stringify(snapshot())},sessions:[],sessionsPagination:{page:2,pageSize:25,total:130,totalPages:6}};sessionsPage=2;tab='sessions';render();`);
 await page.click('sessions-page','3');assert.equal(page.run('sessionsPage'),2);assert.equal(page.run('state.sessionsPagination.page'),2);assert.equal(page.run('sessionsLoading'),false);assert.match(page.node('#page-read-feedback').innerHTML,/synthetic network failure/);assert.equal(page.node('#toast').textContent,'');
});

test('pending pagination disables old row management and in-flight refresh preserves an open session dialog',async()=>{
 const pending=[],calls=[],s={id:'old-session',enabled:1,protocol:'responses',state:'active',member_name:'Fixture',account_name:'Fixture',nightly_enabled:1},base={...snapshot(),sessions:[s],sessionsPagination:{page:1,pageSize:25,total:50,totalPages:2}};
 const page=await ui((path,options)=>{calls.push([path,options]);if(path.startsWith('/api/admin/state'))return new Promise(resolve=>pending.push(resolve));return response({ok:true});});
 page.run(`admin=true;state=${JSON.stringify(base)};tab='sessions';render();`);
 const next=page.click('sessions-page','2');assert.match(page.node('#content').innerHTML,/data-action="session-actions" data-id="old-session" disabled/);await page.click('session-actions','old-session');assert.equal(page.node('#modal').open,false);
 pending[0](response({...base,sessions:[{...s,id:'new-session'}],sessionsPagination:{...base.sessionsPagination,page:2}}));await next;assert.equal(page.run('sessionsLoading'),false);
 await page.click('session-actions','new-session');const refresh=page.run('refresh()');pending[1](response({...base,sessions:[],sessionsPagination:{...base.sessionsPagination,page:1}}));await refresh;
 assert.equal(page.run('state.sessions[0].id'),'new-session');assert.equal(page.run('sessionsPage'),2);assert.match(page.node('#modal-content').innerHTML,/禁止该会话访问/);
 await page.click('toggle-session','new-session');assert.match(page.node('#modal-content').innerHTML,/禁止该会话访问？/);await page.click('close');
 const afterClose=page.run('refresh()');pending[2](response({...base,sessions:[],sessionsPagination:{...base.sessionsPagination,page:1}}));await afterClose;assert.equal(page.run('sessionsPage'),1);
});
test('balancing preview renders identifiers supplied by the preview even outside the current page',async()=>{
 const client='00000000-0000-4000-8000-000000000777';
 const page=await ui(()=>response({window:{end:Date.now()},summaries:[],skipped:[],moves:[{session_id:'not-on-page',from:'a',to:'b',protocol:'responses',client_session_id:client},{session_id:'missing',from:'a',to:'b',protocol:'responses',client_session_id:null}]}));
 page.run(`admin=true;state={...${JSON.stringify(snapshot())},sessions:[]};`);await page.click('balancing-preview');assert.match(page.node('#modal-content').innerHTML,new RegExp(client));assert.match(page.node('#modal-content').innerHTML,/未获取/);
});

test('request list combines filters with complete totals and discards stale or logged-out responses',async()=>{
 const result={summary:{requests:251,success:250,input:100,output:20,cached:5,unmetered:1,active:0,average_ms:1000},pagination:{page:1,pageSize:25,total:251,totalPages:11},rows:[],models:['alpha','beta'],members:[{id:'m1',name:'同名'},{id:'m2',name:'同名'}],byModel:[],byMember:[]};
 const pending=[];const page=await ui((path)=>path.startsWith('/api/admin/requests?')?new Promise(r=>pending.push({path,release:body=>r(response(body))})):response({ok:true}));
 page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';");
 const first=page.run('loadRequests()');assert.match(page.node('#content').innerHTML,/usage-initial-results/);assert.equal(page.node('#page-read-feedback').hidden,true);pending[0].release(result);await first;assert.match(page.node('#content').innerHTML,/251/);
 const older=page.run("requestsFilters.model='alpha';loadRequests()");const newer=page.run("requestsFilters.member='m1';loadRequests()");assert.match(pending[2].path,/member=m1&model=alpha/);pending[2].release({...result,summary:{...result.summary,requests:4}});await newer;pending[1].release(result);await older;assert.equal(page.run('requestsData.summary.requests'),4);
 const last=page.run('loadRequests()');await page.node('#logout').onclick();pending[3].release(result);await last;assert.equal(page.run('requestsData'),null);assert.equal(page.node('#content').innerHTML,'');
});
test('combined connection view preserves drafts and prevents employee access to admin instructions',async()=>{
 const page=await ui(()=>response({ok:true}));page.run('admin=true;state='+JSON.stringify({...snapshot(),endpoint:'http://localhost/v1'})+";tab='playground';draft='待发送';render();");
 assert.doesNotMatch(page.node('#content').innerHTML,/<h1>/);assert.match(page.node('#content').innerHTML,/aria-label="系统管理分类"/);await page.click('connection-view','guide');assert.match(page.node('#content').innerHTML,/Codex Windows/);assert.equal(page.run('draft'),'待发送');await page.click('connection-view','test');assert.match(page.node('#content').innerHTML,/待发送/);
 page.run('sending=true');await page.click('connection-view','guide');assert.equal(page.run('connectionView'),'test');page.run('sending=false;admin=false');await page.click('connection-view','guide');assert.equal(page.run('connectionView'),'test');assert.ok(!page.node('#content').innerHTML.includes('data-action="backup"'));
});
test('侧栏按使用数据与系统管理归类，保留内部页面的真实刷新范围',async()=>{
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8'),navigation=html.match(/<nav>([\s\S]*?)<\/nav>/)[1];
 assert.match(navigation,/data-tab="usage"[^>]*>[\s\S]*?使用数据/);assert.match(navigation,/data-tab="system"[^>]*>[\s\S]*?系统管理/);
 assert.doesNotMatch(navigation,/data-tab="(?:sessions|requests|history|playground)"/);
 const page=await ui(()=>response({...snapshot(),sessions:[],endpoint:'http://localhost/v1'}));page.run('admin=true;state='+JSON.stringify({...snapshot(),sessions:[],endpoint:'http://localhost/v1'})+';tab="overview";setTab("system")');
 assert.equal(page.run('tab'),'playground');assert.equal(page.run('connectionView'),'guide');assert.equal(page.run('navigationTab()'),'system');assert.equal(page.run('automaticRefreshScope()'),'');
 await page.click('connection-view','test');page.run('setTab("system")');assert.equal(page.run('connectionView'),'test','组内导航保留手动选择');
 page.run('setTab("usage")');assert.equal(page.run('tab'),'sessions');assert.equal(page.run('navigationTab()'),'usage');assert.equal(page.run('automaticRefreshScope()'),'state:sessions');
 await page.click('record-view','usage');assert.equal(page.run('tab'),'requests');page.run('setTab("usage")');assert.equal(page.run('tab'),'requests','组内导航保留手动子页');
 page.run('setTab("overview");setTab("history")');assert.equal(page.run('tab'),'history','显式历史入口保持');page.run('setTab("overview");setTab("requests")');assert.equal(page.run('tab'),'requests','显式Key用量入口保持');page.run('setTab("overview");setTab("guide")');assert.equal(page.run('connectionView'),'guide','显式接入说明入口保持');
});
test('系统管理组内切换保留请求草稿，迟到历史不覆盖接入页，发送中不清理当前页面',async()=>{
 let release;const page=await ui(path=>path.startsWith('/api/admin/history?')?new Promise(resolve=>release=()=>resolve(response({rows:[],accounts:[],pagination:{page:1,total:0,totalPages:1}}))):response({}));
 page.run('admin=true;state='+JSON.stringify({...snapshot(),endpoint:'http://localhost/v1'})+';tab="playground";draft="保留草稿";testKey="hg_synthetic_preview";chatSession="synthetic-session";render();');
 await page.click('connection-view','history');assert.equal(page.run('tab'),'history');assert.equal(page.run('historyLoading'),true);assert.equal(page.run('navigationTab()'),'system');
 await page.click('connection-view','guide');release();await new Promise(setImmediate);
 assert.equal(page.run('tab'),'playground');assert.equal(page.run('connectionView'),'guide');assert.equal(page.run('historyData'),null);assert.equal(page.run('draft'),'保留草稿');assert.equal(page.run('chatSession'),'synthetic-session');assert.equal(page.run('testKey'),'hg_synthetic_preview');
 assert.match(page.node('#content').innerHTML,/Codex Windows/);await page.click('connection-view','test');assert.match(page.node('#content').innerHTML,/保留草稿/);
 page.run('modal("保留弹窗");sending=true;historyController=new AbortController();setTab("usage")');assert.equal(page.run('tab'),'playground');assert.equal(page.node('#modal').open,true);assert.equal(page.run('historyController.signal.aborted'),false);
 await page.click('connection-view','history');assert.equal(page.run('tab'),'playground');
});
test('使用数据组内切换会话与正文不默认读取正文，迟到请求不能覆盖会话列表',async()=>{
 let release;const paths=[],state={...snapshot(),sessions:[],capabilities:{recordingHistory:true}},page=await ui(path=>{paths.push(path);return new Promise(resolve=>release=()=>resolve(response({rows:[],models:[],members:[],pagination:{page:1,total:0,totalPages:1}})));});
 page.run('admin=true;state='+JSON.stringify(state)+';tab="sessions";render();');await page.click('record-view','recordings');assert.equal(page.run('tab'),'requests');assert.equal(page.run('recordView'),'recordings');assert.deepEqual(paths,[]);
 const pending=page.click('record-view','requests');await new Promise(setImmediate);assert.equal(paths.length,1);assert.ok(paths[0].startsWith('/api/admin/requests?'));
 await page.click('record-view','sessions');release();await pending;assert.equal(page.run('tab'),'sessions');assert.equal(page.run('requestsData'),null);assert.match(page.node('#content').innerHTML,/近7天活动会话/);assert.ok(!paths.some(path=>path.includes('/recordings/')));
});
test('离开使用数据后迟到Key用量不进入总览，总览也不会主动读Key明细',async()=>{
 let release;const paths=[],page=await ui(path=>{paths.push(path);return new Promise(resolve=>release=()=>resolve(response({rows:[deferredKeyUsage('late')],pagination:{page:1,total:1,totalPages:1}})));});
 page.run('admin=true;state='+JSON.stringify({...pagedSnapshot(),sessions:[]})+';tab="requests";recordView="usage";keyUsageScope="requests:";');const pending=page.run('loadKeyUsage()');page.run('setTab("overview")');release();await pending;
 assert.equal(page.run('keyUsageData'),null);assert.doesNotMatch(page.node('#content').innerHTML,/hg_test_late|key-usage-results|近12小时参考消耗/);assert.equal(await page.run('loadKeyUsage()'),null);assert.equal(paths.length,1);
});
test('account disable asks for confirmation then shows full migration result',async()=>{
 const calls=[];const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/state'?{...snapshot(),accounts:[{id:'a',name:'A',kind:'codex',enabled:0}]}:{ok:true,moved:8,resetTextSessions:2});});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),accounts:[{id:'a',name:'A',enabled:1}]})+";tab='accounts';");await page.click('toggle-account','a');assert.equal(calls.length,0);assert.match(page.node('#modal-content').innerHTML,/停用后须手动启用/);await page.click('confirm-disable-account','a');assert.equal(JSON.parse(calls[0][1].body).enabled,false);assert.match(page.node('#toast').textContent,/迁移 8 个会话/);
});

test('a fixed API session created after its dialog closes cannot replace a newer dialog',async()=>{
 let release;const page=await ui(path=>path==='/api/admin/sessions'?new Promise(r=>release=()=>r(response({session_id:'synthetic-fixed-session',header:'X-Harbor-Session'}))):response({ok:true}));
 page.run('admin=true;state='+JSON.stringify({...snapshot(),members:[{id:'m',name:'Fixture',enabled:1}],accounts:[{id:'a',name:'API',auth_mode:'openai_api',enabled:1,state:'ready'}]})+";globalThis.FormData=class{get(){return 'm';}};");
 await page.click('create-fixed-session','a');const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await page.click('close');page.run("modal('<h2>new dialog</h2>')");release();await pending;assert.equal(page.node('#modal-content').innerHTML,'<h2>new dialog</h2>');
});

test('automatic refresh is limited to live views and the unfiltered first request page',async()=>{
 const calls=[];const page=await ui(path=>{calls.push(path);return response(snapshot());});page.run('admin=true;state='+JSON.stringify(snapshot())+';');
 for(const tab of ['members','playground']){page.run('tab='+JSON.stringify(tab));await page.run('automaticRefresh()');}
 page.run("tab='history'");await page.run('automaticRefresh()');page.run("tab='requests';recordView='usage'");await page.run('automaticRefresh()');
 page.run("tab='requests';recordView='requests';requestsFilters.page=2;");await page.run('automaticRefresh()');page.run("requestsFilters.page=1;requestsFilters.model='gpt-fixture'");await page.run('automaticRefresh()');assert.deepEqual(calls,[]);
 for(const tab of ['overview','accounts','sessions']){page.run('tab='+JSON.stringify(tab));await page.run('automaticRefresh()');}assert.equal(calls.length,3);assert.ok(calls.every(x=>new URL(x,'http://localhost').pathname==='/api/admin/state'));assert.equal(new URL(calls.at(-1),'http://localhost').searchParams.get('session_page_size'),'20');
 page.run("tab='overview';document.hidden=true");await page.run('automaticRefresh()');page.run("document.hidden=false;document.activeElement.tagName='TEXTAREA'");await page.run('automaticRefresh()');page.run("document.activeElement.tagName='BODY'");page.node('#modal').open=true;await page.run('automaticRefresh()');assert.equal(calls.length,3);
});
test('a late automatic response cannot refresh a static page reached after the request began',async()=>{
 let release;const page=await ui(()=>new Promise(r=>release=()=>r(response({...snapshot(),busy:42}))));page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='overview';");const pending=page.run('automaticRefresh()');page.run("tab='members';render()");const before=page.node('#content').innerHTML;release();await pending;assert.equal(page.node('#content').innerHTML,before);assert.equal(page.run('state.busy'),0);assert.equal(page.run('autoRefreshPending'),false);
});
test('request detail stays unchanged on timer ticks and reloads only on explicit refresh',async()=>{
 const result={observedAt:1,summary:{requests:1,success:1,active:0,average_ms:1000},pagination:{page:1,pageSize:25,total:1,totalPages:1},rows:[],models:[],members:[],byModel:[],byMember:[]},calls=[];
 const page=await ui(path=>{calls.push(path);return response(result);});page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';requestsData="+JSON.stringify(result)+";render()");const before=page.node('#content').innerHTML;await page.run('automaticRefresh()');assert.equal(calls.length,0);assert.equal(page.node('#content').innerHTML,before);await page.click('requests-reload');assert.ok(calls[0].startsWith('/api/admin/requests?'));assert.ok(!calls.includes('/api/admin/state'));
});

test('manual request refresh recovers after an outage without accepting late responses',async()=>{
 const data={summary:{active:0},pagination:{page:1,pageSize:25,total:0,totalPages:1},rows:[],models:[],members:[],byModel:[],byMember:[]};
 let failing=true,release;
 const page=await ui(()=>release===null?new Promise(r=>release=()=>r(response(data))):failing?response({error:{message:'synthetic outage'}},502):response(data));
 page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';requestsData="+JSON.stringify(data));
 await page.run('loadRequests()');assert.equal(page.run('requestsData.rows.length'),0);assert.match(page.node('#page-read-feedback').innerHTML,/synthetic outage/);assert.equal(page.node('#toast').textContent,'');assert.match(page.node('#connection').textContent,/可刷新重试/);
 failing=false;await page.run('loadRequests()');assert.equal(page.node('#connection').textContent,'服务在线');
 failing=true;await page.run('loadRequests()');failing=false;await page.run('loadRequests()');assert.equal(page.node('#connection').textContent,'服务在线');
 release=null;const pending=page.run('loadRequests()');page.run("tab='members';render()");page.node('#connection').textContent='new-page-status';release();await pending;
 assert.equal(page.node('#connection').textContent,'new-page-status');
});

test('account entry separates subscription and Key types and preserves independent repeated additions',async()=>{
 const created=[],page=await ui((path,options)=>{if(path==='/api/admin/accounts')created.push(JSON.parse(options.body));return response(path==='/api/admin/state'?snapshot():{id:'account-'+created.length});});
 page.run('admin=true;state='+JSON.stringify(snapshot())+';globalThis.FormData=class{get(k){return formValues[k]??null;}};');
 page.run("tab='accounts';render();");assert.equal((page.node('#content').innerHTML.match(/＋ 添加账户/g)||[]).length,1);assert.doesNotMatch(page.node('#content').innerHTML,/create-api-account|添加一个独立账号|添加订阅账号|添加API Key/);
 const submit=()=>page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 for(const name of ['API A','API B']){
  await page.click('create-account');page.node('#new-account-auth').onchange({target:{value:'openai_api'}});assert.match(page.node('#modal-content').innerHTML,/接入类型/);assert.equal(page.node('#new-api-fields').disabled,false);assert.equal(page.node('#new-subscription-fields').disabled,true);assert.equal(page.node('#new-api-key').required,true);
  page.run('globalThis.formValues='+JSON.stringify({auth_mode:'openai_api',kind:'claude',name,api_key:'synthetic-'+name,api_weight:'0'}));await submit();
 }
 assert.equal(created.length,2);assert.notEqual(created[0].name,created[1].name);assert.ok(created.every(a=>a.auth_mode==='openai_api'&&a.kind==='codex'&&a.api_weight===0));
 await page.click('create-account');page.node('#new-account-auth').onchange({target:{value:'subscription'}});assert.equal(page.node('#new-api-fields').disabled,true);assert.equal(page.node('#new-subscription-fields').disabled,false);assert.equal(page.node('#new-api-key').required,false);
 page.run('formValues='+JSON.stringify({auth_mode:'subscription',kind:'claude',name:'Subscription C',api_key:'must-not-submit',api_weight:'80'}));await submit();assert.deepEqual(created[2],{name:'Subscription C',auth_mode:'subscription',kind:'codex'});
 await page.click('create-account');assert.equal(page.node('#new-api-fields').disabled,true);assert.equal(page.node('#new-subscription-fields').disabled,false);
});

const pricingState=()=>({seedCaptured:'2026-10-29',settings:{enabled:true,refreshHours:24,version:0,manualRates:{},aliases:[]},state:{active:'a'.repeat(64)},unpricedModels:[{model:'new-model',requests:2}],rates:[{model:'gpt-6.1-sol',input:'2',cached:'0.1',output:'10',manual:false}]});
test('late fee settings cannot replace a newer dialog and the settings view identifies missing prices without raw usage',async()=>{
 let release;const page=await ui(()=>new Promise(r=>release=()=>r(response(pricingState()))));page.run('admin=true;');const pending=page.click('pricing-settings');await page.click('close');page.run("modal('<h2>other</h2>')");release();await pending;assert.equal(page.node('#modal-content').innerHTML,'<h2>other</h2>');
 const html=page.run('pricingOverview('+JSON.stringify(pricingState())+')');assert.match(html,/new-model：2条/);assert.match(html,/<details[^>]*class="pricing-status"[^>]*><summary[^>]*>OpenAI 自动同步已开启 · 1个待计价模型/);assert.doesNotMatch(html,/<details class="pricing-status" open/);assert.match(html,/USD \/ 100万Token/);assert.doesNotMatch(html,/亿 Token/);assert.match(html,/\$2\.00/);assert.match(html,/\$0\.10/);
});
test('fee alias removal identifies the exact mapping even after the server has reordered the list',async()=>{
 const a={name:'alias-a',target:'gpt-6.1-sol',from:1,to:null,source:'fixture A'},b={name:'alias-b',target:'gpt-6.1-sol',from:1,to:null,source:'fixture B'},calls=[];
 const state=pricingState();state.settings.aliases=[b,a];state.settings.version=1;
 const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/pricing?view=catalog'?state:snapshot());});page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='accounts';modal('<h2>pricing</h2>')");
 await page.click('pricing-alias-remove',JSON.stringify([a.name,a.target,a.from,a.to]));const sent=calls.find(([p,o])=>p==='/api/admin/pricing'&&o.method==='PATCH');assert.deepEqual(JSON.parse(sent[1].body),{expectedVersion:1,aliases:[b]});
});
test('every rendered reference amount comes from Standard data rather than legacy counters',async()=>{
 const page=await ui(()=>response(snapshot()));page.run('admin=true;state='+JSON.stringify({...snapshot(),members:[{id:'m',name:'Fixture',enabled:1}],keys:[{id:'k',member_id:'m',enabled:1,prefix:'synthetic',used:999999999999,used_12h:999999999999,standard:{total:null,unpriced:3},standard_12h:{total:9.99}},{id:'k2',member_id:'m',enabled:1,prefix:'synthetic2',standard:{total:0.58}}]})+";tab='requests';recordView='usage';render();");
 const html=page.node('#content').innerHTML;assert.doesNotMatch(html,/缺费率|未计量/);assert.match(html,/\$0\.58/);assert.doesNotMatch(html,/999999999999|亿 Token|\$9\.99/);assert.match(html,/—/);
});
test('session management shows its own reference amount and coverage without borrowing account totals',async()=>{
 const page=await ui(()=>response({ok:true}));
 const sessions=[{id:'a',standard:{total:0.58}},{id:'b',standard:{total:3.3}},{id:'c',standard:{total:null,unpriced:1}}].map(s=>({...s,protocol:'responses',client_session_id:s.id,member_name:'Fixture',account_name:'Account',account_id:'account',enabled:1,nightly_enabled:1}));
 page.run('admin=true;state='+JSON.stringify({sessions,accounts:[{id:'account',standard:{total:3.88}}]})+';');
 page.run("sessionDetail('a')");assert.match(page.node('#modal-content').innerHTML,/\$0\.58/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/\$3\.88/);
 page.run("sessionDetail('b')");assert.match(page.node('#modal-content').innerHTML,/\$3\.30/);
 page.run("sessionDetail('c')");assert.doesNotMatch(page.node('#modal-content').innerHTML,/缺费率|未计量/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/\$0\.00/);
});

test('Key model selection preserves exact names, saved versions and ignores stale async dialogs',async()=>{
 const calls=[],state={...snapshot(),keys:[{id:'k',member_id:'m',allowed_models:['sol'],model_policy_version:7}]};
 const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/pricing?view=catalog'?pricingState():state);});
 page.run('admin=true;state='+JSON.stringify(state)+';globalThis.FormData=class{get(k){return formValues[k]??null;}};');
 await page.click('key-models','k');assert.match(page.node('#modal-content').innerHTML,/只允许指定模型/);assert.match(page.node('#modal-content').innerHTML,/gpt-6.1-sol/);
 page.node('[name="allowed_models"]').value='sol';page.node('#key-model-suggestion').onchange({target:{value:'gpt-6.1-sol'}});assert.equal(page.node('[name="allowed_models"]').value,'sol\ngpt-6.1-sol');assert.equal(page.node('[name="model_policy_mode"]').value,'limited');
 page.run('globalThis.formValues={model_policy_mode:"limited",allowed_models:"sol, astra"};');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 const sent=calls.find(([p,o])=>p==='/api/admin/keys/k'&&o.method==='PATCH');assert.deepEqual(JSON.parse(sent[1].body),{allowed_models:['sol','astra'],expected_model_policy_version:7});
 let release;const delayed=await ui(()=>new Promise(r=>release=()=>r(response(pricingState()))));delayed.run('admin=true;state='+JSON.stringify(state));const pending=delayed.click('key-models','k');await delayed.click('close');delayed.run("modal('<h2>new dialog</h2>')");release();await pending;assert.equal(delayed.node('#modal-content').innerHTML,'<h2>new dialog</h2>');
});

test('已保存的Key权限优先显示，迟到或失败的模型建议不覆盖草稿及其他Key',async()=>{
 const keys=['a','b'].map(id=>({id,member_id:'m',model_policy_version:3,allowed_models:['cached']}));
 const state={...snapshot(),keys,capabilities:{consumptionPolicy:true}},pending=[];
 const page=await ui((path,options)=>{
   if(path.includes('/pricing?'))return new Promise(resolve=>pending.push({resolve,signal:options.signal}));
   const key=keys.find(key=>path==='/api/admin/keys/'+key.id+'/policy');
   assert.ok(key);
   return response({...key,key_id:key.id,allowed_models:['saved-'+key.id],consumption_policy:'api_only',consumption_policy_version:4});
 });
 page.run('admin=true;state='+JSON.stringify(state));
 await page.click('key-models','a');
 assert.match(page.node('#modal-content').innerHTML,/saved-a/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/cached/);
 await page.click('key-models','b');
 assert.equal(pending[0].signal.aborted,true);
 const textarea=page.node('[name="allowed_models"]'),suggestions=page.node('#key-model-suggestion');
 const version=page.run('dialogVersion');
 textarea.value='manual-model';
 pending[1].resolve(response({rates:[{model:'new-suggestion'}]}));await new Promise(setImmediate);
 assert.match(suggestions.innerHTML,/new-suggestion/);
 pending[0].resolve(response({rates:[{model:'stale-suggestion'}]}));await new Promise(setImmediate);
 assert.doesNotMatch(suggestions.innerHTML,/stale-suggestion/);
 assert.equal(textarea.value,'manual-model');assert.equal(page.run('dialogVersion'),version);
 await page.click('key-models','a');textarea.value='another-model';
 pending[2].resolve(response({error:{message:'catalog unavailable'}},503));await new Promise(setImmediate);
 assert.match(page.node('#modal-content').innerHTML,/saved-a/);
 assert.equal(textarea.value,'another-model');assert.equal(typeof page.node('#dialog-form').onsubmit,'function');
});

test('member model limits use an employee-scoped endpoint, retain disabled rules and guard stale dialogs',async()=>{
 const limits={enabled:false,version:2,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'20.00'}],usage:[]},calls=[];
 const page=await ui((path,options)=>{calls.push([path,options]);return response(path==='/api/admin/pricing?view=catalog'?pricingState():path.endsWith('usage-limits')?limits:snapshot());});
 page.run('admin=true;globalThis.FormData=class{get(k){return values[k]??null;}getAll(k){return values[k]||[];}};');await page.click('member-limits','member-id');assert.match(page.node('#modal-content').innerHTML,/北京时间00:00重置/);assert.match(page.node('#modal-content').innerHTML,/20.00/);
 page.node('#member-limit-enabled').onchange({target:{value:'on'}});assert.equal(page.run('memberLimitEditor.enabled'),true);
 page.run('globalThis.values={limits_enabled:"on",limit_model:["gpt-6.1-sol"],limit_hours:["168"],limit_usd:["30.00"]};');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 const saved=calls.find(([p,o])=>p==='/api/admin/members/member-id/usage-limits'&&o.method==='PATCH');assert.deepEqual(JSON.parse(saved[1].body),{expected_version:2,enabled:true,rules:[{model:'gpt-6.1-sol',hours:168,limit_usd:'30.00'}]});
 let release;const delayed=await ui(path=>path==='/api/admin/pricing?view=catalog'?response(pricingState()):new Promise(r=>release=()=>r(response(limits))));delayed.run('admin=true;');const pending=delayed.click('member-limits','member-id');await delayed.click('close');delayed.run("modal('<h2>other</h2>')");release();await pending;assert.equal(delayed.node('#modal-content').innerHTML,'<h2>other</h2>');
});
test('员工状态区分总停用、无 Key、全部停用和跨页可用',async()=>{
 const page=await ui();
 const badge=(member,keys,total)=>page.run('memberAccessBadge('+[member,keys,total].map(value=>JSON.stringify(value)).join(',')+')');
 assert.match(badge({enabled:0},[{enabled:1}],1),/员工已停用/);
 assert.match(badge({enabled:1},[],0),/暂无 Key/);
 assert.match(badge({enabled:1},[{enabled:0}],1),/全部 Key 已停用/);
 assert.match(badge({enabled:1},[{enabled:1,expires:0}],1),/已过期/);
 assert.match(badge({enabled:1,enabled_keys:1,active_keys:1},[{enabled:0}],2),/已启用/);
 assert.match(badge({enabled:1,enabled_keys:0,active_keys:0},[],2),/全部 Key 已停用/);
});
test('员工管理只有一个权限与限额入口，单独保存所选 Key 和员工总限额',async()=>{
 const state=pagedSnapshot(),member=memberPage().rows[0],writes=[],reads=[];
 state.capabilities.memberTotalLimits=true;
 const limits={enabled:true,version:4,rules:[{scope:'employee',hours:168,limit_usd:'200.00'}],usage:[]};
 const rows=['a','b'].map(id=>({id,member_id:member.id,prefix:'synthetic-'+id,enabled:1,allowed_models:null,model_policy_version:3}));
 const detail={member,rows,pagination:{page:1,pageSize:20,total:2,totalPages:1}};
 const page=await ui((path,options)=>{
  if(options.method==='PATCH'){
   const data=JSON.parse(options.body);writes.push([path,data]);
   return response(path.endsWith('/usage-limits')?{...data,version:5,usage_pending:true}:{});
  }
  reads.push(path);
  if(path.endsWith('/usage-limits?view=configuration'))return response({...limits,usage:undefined,usage_pending:true});
  if(path.endsWith('/usage-limits'))return response({...limits,usage:[{...limits.rules[0],used_usd:'17.25',unresolved:0,exceeded:false}]});
  if(path.includes('/keys?'))return response(detail);
  if(path.includes('/pricing?'))return response(pricingState());
  return response(state);
 });
 page.run('admin=true;state='+JSON.stringify(state)+';memberDetailData='+JSON.stringify(detail)+';renderMemberDetail('+JSON.stringify(member.id)+')');
 assert.match(page.node('#modal-content').innerHTML,/data-action="member-config"[^>]*>权限与限额/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-action="key-models"|设置限额/);
 await page.click('member-config',member.id);
 assert.deepEqual(reads,['/api/admin/members/'+member.id+'/usage-limits?view=configuration']);
 const formVersion=page.run('dialogVersion');
 await page.node('#member-read-usage').onclick();
 assert.match(page.node('#member-saved-usage').innerHTML,/17.25/);
 assert.equal(page.run('dialogVersion'),formVersion);
 assert.deepEqual(reads.slice(1),['/api/admin/members/'+member.id+'/usage-limits']);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="limit_model"|限额方式/);
 await page.click('member-config-models',member.id);
 assert.match(page.node('#modal-content').innerHTML,/id="member-config-key"/);
 page.node('#member-config-key').onchange({target:{value:'b'}});
 await new Promise(setImmediate);
 assert.match(page.node('#modal-content').innerHTML,/value="b" selected/);
 useSyntheticForm(page,{model_policy_mode:'limited',allowed_models:'gpt-6.2-sol'});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes,[['/api/admin/keys/b',{allowed_models:['gpt-6.2-sol'],expected_model_policy_version:3}]]);
 await page.click('member-config',member.id);
 useSyntheticForm(page,{limits_enabled:'on',limit_hours:['168'],limit_usd:['240.00']});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes[1],['/api/admin/members/'+member.id+'/usage-limits',{expected_version:4,enabled:true,rules:[{scope:'employee',hours:168,limit_usd:'240.00'}]}]);
});

test('员工配置读取期间可切换 Key 页，迟到的限额配置和用量不会覆盖当前页',async()=>{
 const state=pagedSnapshot(),member=memberPage().rows[0],key={id:'key-a',member_id:member.id,allowed_models:null,model_policy_version:4};
 state.capabilities.memberTotalLimits=true;
 const detail={member,rows:[key],pagination:{page:1,pageSize:20,total:1,totalPages:1}};
 const limits={enabled:true,version:4,rules:[{scope:'employee',hours:168,limit_usd:'200.00'}]};
 const pending=[];
 const page=await ui((path,options)=>{
  if(path.includes('/usage-limits'))return new Promise(resolve=>pending.push({resolve,signal:options.signal}));
  if(path.includes('/pricing?'))return response(pricingState());
  throw Error('意外请求 '+path);
 });
 page.run('admin=true;state='+JSON.stringify(state)+';memberDetailData='+JSON.stringify(detail));
 const first=page.click('member-config',member.id);
 assert.match(page.node('#modal-content').innerHTML,/data-action="member-config-models"/);
 await page.click('member-config-models',member.id);
 assert.equal(pending[0].signal.aborted,true);
 pending[0].resolve(response(limits));await first;
 assert.match(page.node('#modal-content').innerHTML,/员工 Key/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/id="member-config-key"/);
 const reopened=page.click('member-config',member.id);pending[1].resolve(response(limits));await reopened;
 const reading=page.node('#member-read-usage').onclick();await page.click('member-config-models',member.id);
 assert.equal(pending[2].signal.aborted,true);
 pending[2].resolve(response({...limits,usage:[{...limits.rules[0],used_usd:'81.25'}]}));await reading;
 assert.match(page.node('#modal-content').innerHTML,/员工 Key/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/id="member-config-key"/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/81.25/);
});
test('员工总限额默认合计全部模型和Key，按独立窗口保存',async()=>{
 const limits={enabled:false,version:2,rules:[],usage:[]},calls=[];
 const page=await ui((path,options)=>{
  if(path.endsWith('usage-limits')){
   if(options.method==='PATCH'){const request=JSON.parse(options.body);calls.push(request);return response({...request,version:3,usage_pending:true});}
   return response(limits);
  }
  return response(pricingState());
 });
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{memberTotalLimits:true}})+';');
 await page.click('member-limits','member-id');
 page.node('#member-limit-enabled').onchange({target:{value:'on'}});
 assert.match(page.node('#modal-content').innerHTML,/value="employee" selected/);
 assert.match(page.node('#modal-content').innerHTML,/全部模型和 Key 的已计价用量合计/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="limit_model"/);
 useSyntheticForm(page,{limits_enabled:'on',limit_hours:['24'],limit_usd:['250.00']});
 await page.click('member-limit-add');
 assert.match(page.node('#modal-content').innerHTML,/value="168" selected/);
 useSyntheticForm(page,{limits_enabled:'on',limit_hours:['24','168'],limit_usd:['250.00','500.00']});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(calls,[{expected_version:2,enabled:true,rules:[{scope:'employee',hours:24,limit_usd:'250.00'},{scope:'employee',hours:168,limit_usd:'500.00'}]}]);
});
test('旧按模型规则打开时保留，显式切换总额使用独立草稿',async()=>{
 const limits={enabled:true,version:5,rules:[{model:'gpt-6.2-sol',hours:168,limit_usd:'250.00'}],usage:[]};
 const page=await ui(path=>response(path.endsWith('usage-limits')?limits:pricingState()));
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{memberTotalLimits:true}})+';');
 await page.click('member-limits','member-id');
 assert.match(page.node('#modal-content').innerHTML,/value="model" selected/);
 useSyntheticForm(page,{limit_model:['gpt-6.2-sol'],limit_hours:['168'],limit_usd:['275.00']});
 page.node('#member-limit-scope').onchange({target:{value:'employee'}});
 assert.match(page.node('#modal-content').innerHTML,/value="employee" selected/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/275\.00|name="limit_model"/);
 useSyntheticForm(page,{limit_hours:['24'],limit_usd:['200.00']});
 page.node('#member-limit-scope').onchange({target:{value:'model'}});
 assert.match(page.node('#modal-content').innerHTML,/gpt-6\.2-sol.*selected/);
 assert.match(page.node('#modal-content').innerHTML,/value="275.00"/);
});
test('R2 member limit loading shows retry/close for network and HTTP errors and ignores late failures',async()=>{
 for(const network of [true,false]){
  const page=await ui(()=>{if(network)throw Error('synthetic offline');return response({error:{message:'synthetic unavailable'}},503);});page.run('admin=true;');await page.click('member-limits','member-id');const html=page.node('#modal-content').innerHTML;assert.match(html,/synthetic/);assert.match(html,/重试/);assert.match(html,/关闭/);assert.doesNotMatch(html,/正在读取/);
 }
 let reject;const page=await ui(path=>path==='/api/admin/pricing?view=catalog'?response(pricingState()):new Promise((_,r)=>reject=r));page.run('admin=true;');const pending=page.click('member-limits','member-id');await page.click('close');page.run("modal('<h2>new dialog</h2>')");reject(Error('late failure'));await pending;assert.equal(page.node('#modal-content').innerHTML,'<h2>new dialog</h2>');
});


test('支持完整页的服务仍优先读取明细并兼容已有汇总响应',async()=>{
 const calls=[],data={snapshot:'stable',watermark:'same-read',watermarkKind:'postgres_visibility',observedAt:1234,pagination:{page:2,pageSize:20,total:41,totalPages:3,nextCursor:'next'},rows:[],summary:{requests:41,success:40,active:0,average_ms:1,standard:{total:2}},byModel:[],byMember:[],models:['synthetic-model'],members:[]};
 const page=await ui(path=>{calls.push(new URL(path,'http://localhost'));return response(data);});page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestPageSummary:true}})+";tab='requests';recordView='requests';requestsFilters.page=2;requestsFilters.pageSize=20;requestsPageSnapshot='stable';requestsCursors=new Map([[2,'previous']]);");
 await page.run("loadRequests('',{preservePage:true})");await new Promise(setImmediate);
 assert.equal(calls.length,1);assert.equal(calls[0].searchParams.get('view'),'list');assert.equal(calls[0].searchParams.get('snapshot'),'stable');assert.equal(calls[0].searchParams.get('cursor'),'previous');assert.equal(page.run('requestsFilters.page'),2);assert.equal(page.run('requestsCursors.get(3)'),'next');assert.equal(page.run('requestsData.statisticsAt'),1234);assert.equal(page.run('requestsData.statisticsWatermark'),'same-read');assert.equal(page.run('requestsData.statisticsWatermarkKind'),'postgres_visibility');assert.match(page.node('#content').innerHTML,/title="统计时间/);assert.doesNotMatch(page.node('#content').innerHTML,/不同读取快照|汇总独立加载中/);
});

test('完整页服务的模型统计仍直接读取summary而不加载明细',async()=>{
 const calls=[],page=await ui(path=>{calls.push(new URL(path,'http://localhost'));return response({snapshot:'stats',observedAt:1,summary:{requests:0,success:0,active:0,average_ms:0,standard:{}},byModel:[],byMember:[],models:[],members:[]});});page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestPageSummary:true}})+";tab='requests';recordView='requests';requestStatisticsTab='model';");await page.run('loadRequests()');assert.equal(calls.length,1);assert.equal(calls[0].searchParams.get('view'),'summary');assert.equal(page.run('requestsData.listLoaded'),false);
});

test('完整页能力不阻塞明细，慢汇总独立完成并沿用列表快照',async()=>{
 const calls=[];let releaseSummary;const page=await ui(path=>{const query=new URL(path,'http://localhost').searchParams;calls.push(query);if(query.get('view')==='list')return response({snapshot:'stable-list',watermark:1,pagination:{page:1,pageSize:20,total:3,totalPages:1},rows:[{id:'visible-row',started:1,status:'ok',model:'visible-model'}]});assert.equal(query.get('view'),'summary');return new Promise(resolve=>releaseSummary=()=>resolve(response({summary:{requests:3,success:3,active:0,average_ms:1,standard:{}},byModel:[],byMember:[],models:[],members:[],observedAt:2,watermark:1})));});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestPageSummary:true}})+";tab='requests';recordView='requests';");await page.run('loadRequests()');
 assert.deepEqual(calls.map(q=>q.get('view')),['list','summary']);assert.equal(calls[1].get('snapshot'),'stable-list');assert.equal(page.run('requestsLoading'),false);assert.match(page.node('#content').innerHTML,/visible-model/);assert.match(page.node('#content').innerHTML,/共 3 条/);assert.match(page.node('#content').innerHTML,/汇总独立加载中/);
 releaseSummary();await new Promise(setImmediate);assert.equal(page.run('requestsData.summary.requests'),3);assert.equal(page.run('requestsData.rows[0].id'),'visible-row');assert.equal(page.run('requestsPageSnapshot'),'stable-list');assert.equal(calls.length,2);
});

test('同一快照翻页沿用已取得的汇总和统计时间，主动刷新重新汇总',async()=>{
 const calls=[];let generation=0;
 const page=await ui(path=>{
  const query=new URL(path,'http://localhost').searchParams,view=query.get('view');calls.push(view);
  if(view==='summary')return response({summary:{requests:25,active:0,success:25,average_ms:1,standard:{}},byModel:[],byMember:[],models:[],members:[],observedAt:generation,watermark:'stats'});
  const snapshot=query.get('snapshot')||'snapshot-'+(++generation);
  return response({snapshot,watermark:'page',pagination:{page:Number(query.get('page')),pageSize:20,total:null,cursorMode:true,nextCursor:'next'},rows:[]});
 });
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestCursorPages:true}})+";tab='requests';recordView='requests';");
 await page.run('loadRequests()');await new Promise(setImmediate);
 await page.click('requests-page','2');await new Promise(setImmediate);
 assert.deepEqual(calls,['page','summary','page']);assert.equal(page.run('requestsData.statisticsAt'),1);
 assert.equal(page.run('requestsData.statisticsWatermark'),'stats');assert.equal(page.run('requestsData.summary.requests'),25);
 await page.run('loadRequests()');await new Promise(setImmediate);
 assert.deepEqual(calls,['page','summary','page','page','summary']);assert.equal(page.run('requestsData.statisticsAt'),2);
});

test('同一快照快速翻页并切换统计视图时只执行一次在途汇总',async()=>{
 const views=[],pending=[];
 const page=await ui((path,options)=>{
  const params=new URL(path,'http://localhost').searchParams,view=params.get('view');views.push(view);
  if(view==='summary')return new Promise(resolve=>pending.push({signal:options.signal,resolve}));
  return response({snapshot:'stable',pagination:{page:Number(params.get('page')),pageSize:20,total:null,cursorMode:true,nextCursor:'next'},rows:[]});
 });
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestCursorPages:true}})+";tab='requests';recordView='requests';");
 await page.run('loadRequests()');
 await page.click('requests-page','2');
 const switchTab=page.click('request-statistics-tab','model');
 assert.deepEqual(views,['page','summary','page']);assert.equal(pending[0].signal.aborted,false);
 pending[0].resolve(response({snapshot:'stable',summary:{requests:25,active:0,success:25,average_ms:1,standard:{}},byModel:[],byMember:[],models:[],members:[]}));
 await switchTab;assert.equal(page.run('requestsData.summary.requests'),25);
 const refresh=page.run("loadRequests('',{preservePage:true})");
 assert.deepEqual(views,['page','summary','page','summary']);
 pending[1].resolve(response({snapshot:'stable',summary:{requests:26,active:0,success:26,average_ms:1,standard:{}},byModel:[],byMember:[],models:[],members:[]}));
 await refresh;assert.equal(page.run('requestsData.summary.requests'),26);
});

test('游标首屏在汇总超时时保留明细和下一页',async()=>{
 const calls=[];
 const page=await ui(path=>{
  const query=new URL(path,'http://localhost').searchParams;calls.push(query);
  if(query.get('view')==='summary')return response({error:{message:'合成汇总超时'}},503);
  const next=query.get('cursor')==='next';
  return response({snapshot:'stable',pagination:{page:next?2:1,pageSize:20,total:null,totalPages:null,cursorMode:true,nextCursor:next?null:'next'},rows:[{id:next?'second':'first',started:1,status:'ok',model:next?'第二页模型':'首屏模型'}]});
 });
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestCursorPages:true}})+";tab='requests';recordView='requests';");
 await page.run('loadRequests()');await new Promise(setImmediate);
 assert.match(page.node('#content').innerHTML,/首屏模型/);
 assert.doesNotMatch(page.node('#content').innerHTML,/当前匹配 0 条/);
 await page.click('requests-page','2');
 assert.match(page.node('#content').innerHTML,/第二页模型/);
 assert.deepEqual(calls.map(q=>q.get('view')),['page','summary','page','summary']);
 assert.equal(calls[2].get('cursor'),'next');assert.ok(calls.slice(1).every(q=>q.get('snapshot')==='stable'));
});

test('公司请求明细在汇总超时时保留模型和用户选项且不发送类型筛选',async()=>{
 const calls=[];
 const page=await ui(path=>{
  const url=new URL(path,'http://localhost');calls.push(url);
  if(url.pathname.endsWith('/options'))return response({models:['gpt-6.2-sol'],members:[{id:'member-a',name:'合成员工甲'},{id:'old',name:'已移除员工乙',removed_at:1}]});
  if(url.searchParams.get('view')==='summary')return response({error:{message:'合成汇总超时'}},503);
  return response({snapshot:'stable',pagination:{page:1,pageSize:20,cursorMode:true},rows:[]});
 });
 page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+JSON.stringify({...snapshot(),capabilities:{companyPool:true,typeStatistics:true,requestCursorPages:true,requestFilterOptions:true}})+";tab='requests';recordView='requests';requestsFilters.type='removed-filter';");
 await page.run('loadRequests()');await new Promise(setImmediate);
 const html=page.node('#content').innerHTML;
 assert.doesNotMatch(html,/请求发生时类型|已移除员工乙/);
 assert.match(html,/<option value="gpt-6.2-sol"/);
 assert.match(html,/<option value="member-a"[^>]*>合成员工甲/);
 assert.ok(calls.every(url=>!url.searchParams.has('type')));
 await page.click('request-statistics-tab','model');
 const failedStats=page.node('#content').innerHTML;
 assert.match(failedStats,/aria-selected="true" data-action="request-statistics-tab" data-id="model"/);
 assert.doesNotMatch(failedStats,/aria-selected="true" data-action="request-statistics-tab" data-id="list"/);
 assert.match(failedStats,/data-action="requests-reload"/);
 await page.click('request-statistics-tab','list');
 assert.match(page.node('#content').innerHTML,/aria-selected="true" data-action="request-statistics-tab" data-id="list"/);

});

test('完整页的权限筛选或网络错误不盲目降级',async()=>{
 for(const status of [400,401,403,null]){
  const calls=[],page=await ui(path=>{calls.push(path);if(status===null)throw TypeError('synthetic network failure');return response({error:{message:'synthetic denied'}},status);});page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestPageSummary:true}})+";tab='requests';recordView='requests';");await page.run('loadRequests()');assert.equal(calls.length,1,String(status));assert.equal(page.run('requestsData'),null);
 }
});

test('旧完整页的迟到服务端错误不能触发降级或覆盖新筛选',async()=>{
 const pending=[],page=await ui((path,options)=>new Promise(resolve=>pending.push({path,signal:options.signal,resolve})));page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{requestPageSummary:true}})+";tab='requests';recordView='requests';");const first=page.run('loadRequests()'),second=page.run("requestsFilters.model='changed';loadRequests()");assert.equal(pending[0].signal.aborted,true);pending[1].resolve(response({snapshot:'new',watermark:1,pagination:{page:1,pageSize:20,total:1,totalPages:1},rows:[],summary:{requests:1,success:1,active:0,average_ms:1,standard:{}},byModel:[],byMember:[],models:['changed'],members:[]}));await second;pending[0].resolve(response({error:{message:'synthetic old failure'}},503));await first;assert.equal(pending.length,2);assert.equal(page.run('requestsData.snapshot'),'new');assert.equal(page.run('requestsData.summary.requests'),1);
});

test('request metadata renders before statistics and a stale summary cannot overwrite a new filter',async()=>{
 const pending=[];const page=await ui((path,options)=>new Promise(resolve=>pending.push({path,signal:options.signal,release:body=>resolve(response(body))})));
 page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';");
 const list={snapshot:'stable',watermark:1,observedAt:1,pagination:{page:1,pageSize:25,total:3,totalPages:1},rows:[]};
 const first=page.run('loadRequests()');pending[0].release(list);await first;
 assert.match(pending[0].path,/view=list/);assert.match(pending[1].path,/view=summary/);assert.match(page.node('#content').innerHTML,/汇总独立加载中/);assert.match(page.node('#content').innerHTML,/共 3 条/);
 const second=page.run("requestsFilters.model='changed';loadRequests()");assert.equal(pending[1].signal.aborted,true);
 pending[1].release({watermark:1,observedAt:1,summary:{requests:999,success:999,active:0,average_ms:1},byModel:[],byMember:[],members:[],models:[]});
 pending[2].release({...list,watermark:2,pagination:{...list.pagination,total:1}});await second;await new Promise(setImmediate);assert.ok(!page.node('#content').innerHTML.includes('999'));
 pending[3].release({watermark:3,observedAt:2,summary:{requests:1,success:1,active:0,average_ms:1,standard:{total:2}},byModel:[],byMember:[],members:[],models:['changed']});await new Promise(setImmediate);
 assert.match(page.node('#content').innerHTML,/统计时间/);assert.match(page.node('#content').innerHTML,/同一统计水位/);assert.equal(page.run('requestsData.summary.requests'),1);
});

test('R1 cursor navigation uses nextCursor after the matching count shrinks',async()=>{
 const calls=[],result={summary:{requests:75,active:0,average_ms:1},pagination:{page:4,pageSize:25,total:75,totalPages:3,nextCursor:null,cursorMode:true},rows:[],models:[],members:[],byModel:[],byMember:[]};
 const page=await ui(path=>{calls.push(path);return response(result);});page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';requestsFilters.page=3;requestsPageSnapshot='bound';requestsCursors=new Map([[4,'next']]);requestsData="+JSON.stringify({...result,pagination:{...result.pagination,page:3,nextCursor:'next'}})+";render();");
 assert.match(page.node('#content').innerHTML,/data-action="requests-page" data-id="4">/);await page.click('requests-page','4');assert.match(calls[0],/page=4/);assert.match(calls[0],/cursor=next/);assert.equal(page.run('requestsFilters.page'),4);
});

test('R2 explicit refresh discards a deep or invalid snapshot and recovers on the first page',async()=>{
 const calls=[];let fail=false;const result={summary:{requests:3,active:0,average_ms:1},pagination:{page:1,pageSize:25,total:3,totalPages:1,nextCursor:null},rows:[],models:[],members:[],byModel:[],byMember:[]};
 const page=await ui(path=>{calls.push(path);return fail?response({error:{message:'snapshot expired'}},400):response(result);});page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';requestsFilters.page=2;requestsPageSnapshot='expired';requestsCursors=new Map([[2,'old']]);");
 fail=true;await page.run("loadRequests('',{preservePage:true})");assert.match(calls[0],/snapshot=expired/);assert.equal(page.run('requestsData'),null);
 fail=false;await page.click('requests-reload');assert.match(calls[1],/page=1&/);assert.ok(!calls[1].includes('snapshot='));assert.ok(!calls[1].includes('cursor='));assert.equal(page.run('requestsData.pagination.page'),1);
});

test('R3 delayed statistics defer success and failure rendering while editing or hidden',async()=>{
 for(const protect of ['edit','hidden'])for(const fail of [false,true]){
  const pending=[],page=await ui(path=>new Promise(resolve=>pending.push({path,release:(body,status=200)=>resolve(response(body,status))})));
  page.run('admin=true;state='+JSON.stringify(snapshot())+";tab='requests';recordView='requests';");const load=page.run("loadRequests()");
  pending[0].release({snapshot:'stable',watermark:1,pagination:{page:1,pageSize:25,total:3,totalPages:1},rows:[]});await load;
  const before=page.node('#content').innerHTML;page.run(protect==='edit'?"document.activeElement={tagName:'SELECT'}":"document.hidden=true");
  pending[1].release(fail?{error:{message:'暂不可用'}}:{watermark:1,observedAt:2,summary:{requests:3,success:3,active:0,average_ms:1,standard:{total:2}},byModel:[],byMember:[],members:[],models:[]},fail?503:200);await new Promise(setImmediate);
  assert.equal(page.node('#content').innerHTML,before);assert.equal(page.run('requestsRenderPending'),true);
  page.run("document.activeElement={tagName:'BODY'};document.hidden=false;flushRequestStatistics()");assert.equal(page.run('requestsRenderPending'),false);assert.match(page.node('#content').innerHTML,fail?/暂不可用/:/统计时间/);
 }
});

const planView=(extra={})=>({id:'plan-one',status:'completed',ready:true,planned_at:Date.now(),expires:Date.now()+60000,plan:{window:{end:Date.now()},counts:{groups:1,moves:2,skipped:1,fixed:1},preparationChecked:false},...extra});
const planGroup={position:1,accounts:['a','b'],before:{a:2,b:0},after:{a:1,b:1},target:{a:1,b:1},fixedLoad:{a:0,b:0}};
function preparePlanning(page){page.run(`admin=true;state={...${JSON.stringify(snapshot())},capabilities:{asyncPlanning:true},sessions:[],accounts:[{id:'a',name:'账号A'},{id:'b',name:'<img src=x>'}]};`);}
test('async preview pages one section at a time, preserves navigation and shows off-page client identifiers safely',async()=>{
  const calls=[];const page=await ui((path,options)=>{calls.push([path,options]);if(path==='/api/admin/balancing/plans')return response({id:'plan-one'});if(path.endsWith('plan-one'))return response(planView());const q=new URL('http://local'+path).searchParams,section=q.get('section'),after=Number(q.get('after'));return response({section,items:section==='groups'?[planGroup]:section==='moves'?[{position:after+1,session_id:'internal',client_session_id:after?'client-two':'<script>client-one</script>',from:'a',to:'b',weight:1}]:section==='fixed'?[{position:1,session_id:'fixed-id',client_session_id:null,group:0}]:[{position:1,reason:'busy',session_id:'busy-id'}],after:after+1,has_more:section==='moves'&&!after});});preparePlanning(page);
  await page.click('balancing-preview');assert.match(page.node('#modal-content').innerHTML,/后台预览尚未核验/);assert.match(page.node('#modal-content').innerHTML,/&lt;img src=x&gt;/);assert.equal(calls.filter(([p])=>p.includes('/items')).length,1);
  await page.click('planning-section','moves');assert.match(page.node('#modal-content').innerHTML,/&lt;script&gt;client-one&lt;\/script&gt;/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/<script>/);
  await page.click('planning-page','next');assert.match(page.node('#modal-content').innerHTML,/client-two/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/client-one/);assert.equal(page.run('planningPreview.back.length'),1);
  await page.click('planning-page','previous');assert.match(page.node('#modal-content').innerHTML,/client-one/);assert.equal(page.run('planningPreview.back.length'),0);
  await page.click('planning-section','fixed');assert.match(page.node('#modal-content').innerHTML,/平台会话 fixed-id/);await page.click('planning-section','skipped');assert.match(page.node('#modal-content').innerHTML,/会话有请求执行中/);
  assert.equal(calls.filter(([p,o])=>p==='/api/admin/balancing/plans'&&o.method==='POST').length,1);assert.ok(calls.every(([p])=>!p.includes('/balancing/preview')));
});

test('async preview polls only unfinished visible dialogs and stops after completion or close',async()=>{
  let reads=0;const page=await ui(path=>path.endsWith('/plans')?response({id:'plan-one'}):path.endsWith('plan-one')?response(++reads===1?planView({ready:false,status:'pending',plan:undefined}):planView()):response({section:'groups',items:[],after:0,has_more:false}));preparePlanning(page);await page.click('balancing-preview');assert.equal(reads,1);
  page.run('document.hidden=true');let timer=page.timers.find(t=>t.active&&t.delay===2000);await timer.fn();assert.equal(reads,1);
  page.run('document.hidden=false');timer=page.timers.filter(t=>t.active&&t.delay===2000).at(-1);await timer.fn();await new Promise(setImmediate);assert.equal(reads,2);assert.equal(page.timers.filter(t=>t.active&&t.delay===2000).length,0);
  await page.click('close');assert.equal(page.run('planningPreview'),null);assert.equal(page.timers.filter(t=>t.active&&t.delay>=2000).length,0);
});

test('async preview ignores delayed responses after close, replacement, logout, native close and tab switch',async()=>{
  for(const exit of ['close','replace','logout','native','tab']){
    let release,signal;const page=await ui((path,options)=>path.endsWith('/plans')?(signal=options.signal,new Promise(resolve=>{release=resolve;})):response({}));preparePlanning(page);const pending=page.click('balancing-preview');await new Promise(setImmediate);assert.equal(page.node('#modal').open,true);
    if(exit==='close')await page.click('close');else if(exit==='replace')page.run('modal("replacement dialog")');else if(exit==='logout')page.run('admin=false;authEpoch++;showLogin()');else if(exit==='native'){page.node('#modal').open=false;page.node('#modal').onclose();}else page.run('setTab("overview")');
    assert.equal(signal.aborted,true);release(response({id:'plan-one'}));await pending;assert.equal(page.run('planningPreview'),null);assert.equal(page.node('#modal').open,exit==='replace');assert.equal(page.node('#modal-content').innerHTML,exit==='replace'?'replacement dialog':'');
  }
});

test('async preview retries reads without creating another task and rejects nonadvancing pages',async()=>{
  let posts=0,statusReads=0,pages=0;const page=await ui(path=>path.endsWith('/plans')?(posts++,response({id:'plan-one'})):path.endsWith('plan-one')?(++statusReads===1?response({error:{message:'暂时无法查询'}},503):response(planView())):++pages===1?response({section:'groups',items:[planGroup],after:0,has_more:true}):response({section:'groups',items:[planGroup],after:1,has_more:false}));preparePlanning(page);await page.click('balancing-preview');assert.match(page.node('#modal-content').innerHTML,/暂时无法查询/);assert.equal(page.timers.filter(t=>t.active&&t.delay===2000).length,0);
  await page.click('planning-retry');assert.match(page.node('#modal-content').innerHTML,/规划分页/);assert.equal(page.run('planningPreview.items.length'),0);await page.click('planning-retry');assert.equal(page.run('planningPreview.items.length'),1);assert.equal(posts,1);
});

test('async preview clears expired results and can explicitly resubmit after a failed submission',async()=>{
  let posts=0;const page=await ui(path=>path.endsWith('/plans')?(++posts===1?response({error:{message:'提交失败'}},503):response({id:'plan-one'})):path.endsWith('plan-one')?response(planView()):response({section:'groups',items:[planGroup],after:1,has_more:false}));preparePlanning(page);await page.click('balancing-preview');assert.match(page.node('#modal-content').innerHTML,/重新生成/);assert.equal(page.run('planningPreview.id'),undefined);
  await page.click('planning-new');assert.equal(page.run('planningPreview.items.length'),1);const expiry=page.timers.find(t=>t.active&&t.delay>10000);expiry.fn();assert.match(page.node('#modal-content').innerHTML,/计划已过期/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/账号A/);assert.equal(page.run('planningPreview.items.length'),0);assert.equal(page.run('planningPreview.controller.signal.aborted'),true);
});

test('async preview displays terminal failures without polling and discards delayed status or page results',async()=>{
  for(const status of ['failed','cancelled']){const page=await ui(path=>path.endsWith('/plans')?response({id:'plan-one'}):response(planView({status,ready:false,plan:undefined})));preparePlanning(page);await page.click('balancing-preview');assert.match(page.node('#modal-content').innerHTML,/重新生成/);assert.equal(page.timers.filter(t=>t.active&&t.delay===2000).length,0);}
  for(const phase of ['status','page']){let release,signal;const page=await ui((path,options)=>{if(path.endsWith('/plans'))return response({id:'plan-one'});if(phase==='page'&&path.endsWith('plan-one'))return response(planView());signal=options.signal;return new Promise(resolve=>{release=resolve;});});preparePlanning(page);const pending=page.click('balancing-preview');await new Promise(setImmediate);assert.ok(release);page.run('modal("new dialog")');assert.equal(signal.aborted,true);release(response(phase==='status'?planView():{section:'groups',items:[planGroup],after:1,has_more:false}));await pending;assert.equal(page.node('#modal-content').innerHTML,'new dialog');assert.equal(page.run('planningPreview'),null);}
});

test('async preview handles server expiration as a terminal state rather than retrying the stale page',async()=>{
  let reads=0;const page=await ui(path=>path.endsWith('/plans')?response({id:'plan-one'}):path.endsWith('plan-one')?response(planView()):++reads===1?response({section:'groups',items:[planGroup],after:1,has_more:true}):response({error:{message:'规划已过期'}},410));preparePlanning(page);await page.click('balancing-preview');assert.equal(page.run('planningPreview.items.length'),1);await page.click('planning-page','next');assert.match(page.node('#modal-content').innerHTML,/计划已过期/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/账号A/);assert.equal(page.run('planningPreview.expired'),true);assert.equal(page.timers.filter(t=>t.active&&t.delay===2000).length,0);
});

test('PostgreSQL nightly history distinguishes actual results, pages without preview submissions and clears on close',async()=>{
 const paths=[],until=Date.now()+86400000,header={day:'2026-11-03',status:'failed',started:1,ended:2,paginated:true,hasPlan:true,visibleUntil:until,plannedAt:1,window:{start:0,end:1},counts:{groups:1,moves:2,skipped:0,fixed:0},results:{applied:1,skipped:0},accounts:[{id:'a',name:'合成账号A'},{id:'b',name:'合成账号B'}]},group={position:1,accounts:['a','b'],before:{a:2,b:0},after:{a:1,b:1},target:{a:1,b:1},fixedLoad:{a:0,b:0},result:{status:'applied',moved:1}};
 const page=await ui(path=>{paths.push(path);if(!path.includes('/items?'))return response(header);const query=new URL('http://localhost'+path).searchParams,section=query.get('section'),after=Number(query.get('after'));return response(section==='groups'?{section,items:[group],after:1,has_more:false}:{section,items:[{position:after+1,session_id:'session-'+after,client_session_id:'client-'+after,from:'a',to:'b',weight:1,result:{status:after?'skipped':'applied'}}],after:after+1,has_more:after===0});});
 page.run('admin=true;state={capabilities:{pagedHistory:true}};');await page.click('nightly-history','2026-11-03');assert.match(page.node('#modal-content').innerHTML,/确认已迁移 1 个/);assert.match(page.node('#modal-content').innerHTML,/执行结果：已应用/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/仅预览，不修改绑定/);
 await page.click('planning-section','moves');assert.match(page.node('#modal-content').innerHTML,/client-0/);assert.match(page.node('#modal-content').innerHTML,/确认已迁移/);await page.click('planning-page','next');assert.match(page.node('#modal-content').innerHTML,/client-1/);assert.match(page.node('#modal-content').innerHTML,/整组跳过/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/client-0/);assert.ok(paths.every(path=>path.startsWith('/api/admin/history/nightly/')));
 await page.click('close');assert.equal(page.run('planningPreview'),null);assert.equal(page.node('#modal-content').innerHTML,'');
});

test('PostgreSQL nightly history retries a failed header via history and ignores a late response after close',async()=>{
 let calls=0,release;const paths=[];const page=await ui(path=>{paths.push(path);if(++calls===1)return response({error:{message:'合成读取失败'}},503);return new Promise(resolve=>{release=()=>resolve(response({day:'2026-11-03',paginated:true,hasPlan:false,visibleUntil:Date.now()+86400000,counts:{groups:0,moves:0,skipped:0,fixed:0},results:{applied:0,skipped:0},accounts:[]}));});});
 page.run('admin=true;state={capabilities:{pagedHistory:true}};');await page.click('nightly-history','2026-11-03');assert.match(page.node('#modal-content').innerHTML,/合成读取失败/);const pending=page.click('planning-retry');await new Promise(setImmediate);await page.click('close');release();await pending;assert.equal(page.run('planningPreview'),null);assert.equal(page.node('#modal-content').innerHTML,'');assert.ok(paths.every(path=>path.startsWith('/api/admin/history/nightly/')));
});

test('PostgreSQL nightly records without a saved plan do not pretend that planned or applied counts are zero',async()=>{
 const page=await ui(()=>response({day:'2026-11-03',status:'failed',paginated:true,hasPlan:false,visibleUntil:Date.now()+86400000,counts:{groups:0,moves:0,skipped:0,fixed:0},results:{applied:null,skipped:null},accounts:[]}));page.run('admin=true;state={capabilities:{pagedHistory:true}};');await page.click('nightly-history','2026-11-03');const html=page.node('#modal-content').innerHTML;assert.match(html,/无法确认计划数量和逐会话结果/);assert.doesNotMatch(html,/计划迁移 0|确认已迁移 0|data-action="planning-section"/);
});

const revisionHistoryHeader=revision=>({day:'2026-11-03',status:'failed',started:1,ended:2,paginated:true,hasPlan:true,visibleUntil:Date.now()+86400000,plannedAt:1,window:{start:0,end:1},counts:{groups:1,moves:revision===0?3:5,skipped:0,fixed:0},results:{applied:3,skipped:0},selectedResults:{applied:revision===0?2:1,skipped:0},accounts:[],revisionAware:true,revision,latestRevision:2,revisionCount:2,plannedTotal:8,previousRevision:revision===0?null:0,nextRevision:revision===0?2:null,waiting:0,waitingGroups:0,pendingRevision:{revision:3,status:'failed',reason:null}});
test('revision history separates slot actual totals from repeated plan counts and uses actual adjacent revisions',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);const query=new URL('http://localhost'+path).searchParams,revision=Number(query.get('revision')??2);return response(path.includes('/items?')?{section:'groups',items:[],after:0,has_more:false}:revisionHistoryHeader(revision));});page.run('admin=true;state={capabilities:{pagedHistory:true}};');await page.click('nightly-history','2026-11-03');assert.match(page.node('#modal-content').innerHTML,/累计实际迁移 3 个/);assert.match(page.node('#modal-content').innerHTML,/不能当作独立会话数/);assert.match(page.node('#modal-content').innerHTML,/当前修订 v2：计划 5 个，实际 1 个/);assert.match(page.node('#modal-content').innerHTML,/修订 v3：计划失败/);
 await page.click('history-revision-prev');assert.match(page.node('#modal-content').innerHTML,/当前修订 v0：计划 3 个，实际 2 个/);assert.ok(paths.some(path=>path.endsWith('?revision=0')));assert.ok(paths.some(path=>path.includes('/items?')&&path.endsWith('&revision=0')));await page.click('history-revision-next');assert.match(page.node('#modal-content').innerHTML,/当前修订 v2/);assert.ok(!paths.some(path=>path.endsWith('?revision=1')));
});
test('revision history ignores a previous-plan response after the dialog is replaced',async()=>{
 let release;const page=await ui(path=>{const query=new URL('http://localhost'+path).searchParams;if(query.get('revision')==='0'&&!path.includes('/items?'))return new Promise(resolve=>{release=()=>resolve(response(revisionHistoryHeader(0)));});return response(path.includes('/items?')?{section:'groups',items:[],after:0,has_more:false}:revisionHistoryHeader(2));});page.run('admin=true;state={capabilities:{pagedHistory:true}};');await page.click('nightly-history','2026-11-03');const pending=page.click('history-revision-prev');await new Promise(setImmediate);await page.click('close');page.run('modal("another form")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'another form');
});

test('request-boundary preview explains active candidates without promising a static quiet-period exclusion',async()=>{
 const header=planView();header.plan.requestBoundary=true;const page=await ui(path=>path.endsWith('/plans')?response({id:'plan-one'}):path.includes('/items?')?response({section:'groups',items:[],after:0,has_more:false}):response(header));preparePlanning(page);await page.click('balancing-preview');assert.match(page.node('#modal-content').innerHTML,/定时分配预览/);assert.match(page.node('#modal-content').innerHTML,/等待旧请求完成/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/静默期和当前配置/);
});

const deviceDirectory=(patch={})=>({rows:[{id:'11111111-1111-1111-1111-111111111111',member_id:'member-one',name:'合成工作站',system:'Windows / WSL',state:'pending',version:3,hardware_state:'unavailable',allowed_key_ids:null,credential_generation:0,request_count:0}],summary:{registered_devices:29,used_devices:7,unverified_requests:3},member:{id:'member-one',device_mode:'compatible',device_policy_version:2},pagination:{page:1,pageSize:25,total:29,totalPages:2},...patch});
const deviceSnapshot=()=>({...pagedSnapshot(),capabilities:{...pagedSnapshot().capabilities,deviceAccess:true,memberActions:true}});
test('设备页面按服务端全量summary显示且迟到响应不能污染其他弹窗',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response(deviceDirectory()));}));page.run('admin=true;state='+JSON.stringify(deviceSnapshot())+';tab="members";');const pending=page.click('member-devices','member-one');await new Promise(setImmediate);await page.click('close');page.run('modal("另一个弹窗")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'另一个弹窗');assert.equal(page.run('deviceView'),null);
});
test('设备只在可见待审批目录轮询，编辑关闭切页隐藏后不再自动读取',async()=>{
 let reads=0;const page=await ui(()=>{reads++;return response(deviceDirectory());});page.run('admin=true;state='+JSON.stringify(deviceSnapshot())+';tab="members";');await page.click('member-devices','member-one');assert.match(page.node('#devices-content').innerHTML,/登记 29 · 近7天使用 7/);assert.doesNotMatch(page.node('#devices-content').innerHTML,/未认证请求/);await handoffPoll(page);assert.equal(reads,2);page.run('document.hidden=true');await handoffPoll(page);assert.equal(reads,2);page.run('document.hidden=false');await page.click('device-rename','11111111-1111-1111-1111-111111111111');await handoffPoll(page);assert.equal(reads,2);assert.match(page.node('#modal-content').innerHTML,/修改设备名称/);await page.click('close');await handoffPoll(page);assert.equal(reads,2);await page.click('member-devices','member-one');page.run('setTab("accounts")');assert.equal(page.run('deviceView'),null);
});
test('设备启停使用读取版本，409后不隐瞒冲突并读取新目录',async()=>{
 const writes=[];let reads=0;const row={...deviceDirectory().rows[0],state:'approved',hardware_state:'reported',version:7};const page=await ui((path,options)=>{if(options.method==='PATCH'){writes.push(JSON.parse(options.body));return response({error:{message:'设备已变化'}},409);}reads++;return response(deviceDirectory({rows:[row]}));});page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.click('member-devices','member-one');await page.click('device-toggle',row.id);assert.deepEqual(writes,[{expected_version:7,enabled:false}]);assert.equal(reads,2);assert.match(page.node('#toast').textContent,/设备已变化/);
});
const accessBatchRecord=(patch={})=>({id:'access-one',status:'preview',expires:Date.now()+3600000,created:Date.now(),direction:'apply',operation:{kind:'member_access',enabled:false},counts:{pending:1},items:[{ordinal:1,member_id:'member-one',member_name:'合成访问员工',selected_keys:[],before_state:{member:{enabled:1},keys:[]},desired_state:{member:{enabled:0},keys:[]},status:'pending',notes:[]}],after:1,has_more:false,...patch});
test('访问批次只提交固定批次ID，202后继续显示排队且关闭不再轮询',async()=>{
 let reads=0;const writes=[];const page=await ui((path,options)=>{if(options.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return response({status:'queued',id:'access-one'});}reads++;return response(accessBatchRecord({status:reads===1?'preview':'queued'}));});page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.click('access-batch-open','access-one');await handoffPoll(page);assert.equal(reads,1);await page.click('access-batch-execute');assert.deepEqual(writes,[{path:'/api/admin/member-action-batches/access-one/execute',body:{}}]);assert.equal(page.run('accessBatchView.record.status'),'queued');await handoffPoll(page);assert.equal(reads,3);await page.click('close');await handoffPoll(page);assert.equal(reads,3);
});
test('访问批次刷新失败禁用执行，迟到结果不能污染新弹窗',async()=>{
 let reads=0,writes=0;const page=await ui((_path,options)=>{if(options.method==='POST'){writes++;return response({});}return ++reads===1?response(accessBatchRecord()):response({error:{message:'合成查询失败'}},503);});page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.click('access-batch-open','access-one');await page.click('access-batch-refresh');await page.click('access-batch-execute');assert.equal(writes,0);assert.match(page.node('#access-batch-content').innerHTML,/上次快照/);let release;const other=await ui(()=>new Promise(resolve=>{release=()=>resolve(response(accessBatchRecord()));}));other.run('admin=true;state='+JSON.stringify(deviceSnapshot()));const pending=other.click('access-batch-open','access-one');await new Promise(setImmediate);await other.click('close');other.run('modal("其他内容")');release();await pending;assert.equal(other.node('#modal-content').innerHTML,'其他内容');
});
test('请求设备列与详情只读当时快照，不将来源IP推断为设备',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));const html=page.run('requestTable([{id:"request",started:1,ended:2,ip:"sensitive-network",device_name:"当时设备",device_system:"合成系统",device_auth_state:"authenticated",device_id:"11111111-1111-1111-1111-111111111111",standard:{}}])');assert.match(html,/当时设备/);assert.match(html,/11111111-1111-1111-1111-111111111111/);assert.doesNotMatch(html,/设备已认证|设备认证/);assert.ok(!html.includes('sensitive-network'));const unknown=page.run('phaseDetail({id:"r",ip:"sensitive-network",timeline:[]})');assert.match(unknown,/—/);assert.ok(!unknown.includes('sensitive-network'));
});
test('请求身份直接显示已有设备标识，缺失时不推断设备或展示认证提示',async()=>{
 const page=await ui(()=>response({}));
 for(const [row,expected] of [[{status:'rejected',device_auth_state:'compatible_unverified'},['未记录账号','未提供设备标识']],[{},['未记录账号','未提供设备标识']],[{account_id:'account',device_id:'registered-device',device_auth_state:'authenticated'},['账号名称未记录','registered-device']],[{device_id:'registered-compatible',device_auth_state:'compatible_unverified'},['未记录账号','registered-compatible']],[{device_id:'credentials-device',device_auth_state:'unverified_hardware'},['未记录账号','credentials-device']],[{device_id:'   '},['未记录账号','未提供设备标识']]]){
  page.run('globalThis.record='+JSON.stringify({id:'request',started:1,ended:2,standard:{},ip:'never-display-network',...row}));
  const list=page.run('requestTable([record])'),detail=page.run('phaseDetail(record)');
  for(const value of expected){assert.ok(list.includes(value));assert.ok(detail.includes(value));}
  for(const html of [list,detail])assert.doesNotMatch(html,/未认证设备|兼容模式未认证|仅凭据认证|设备已认证|设备认证/);
  if(row.device_id?.trim())assert.match(list,/data-action="requests-device"/);else assert.doesNotMatch(list,/data-action="requests-device"/);
  assert.ok(!list.includes('<small> ·'));assert.ok(!detail.includes('Key：—…'));assert.ok(!list.includes('never-display-network'));assert.ok(!detail.includes('never-display-network'));
  assert.match(detail,/Key：未记录 Key/);assert.match(detail,/客户端：未记录客户端/);
 }
 const compatible=page.run('phaseDetail({device_auth_state:"compatible_unverified"})');assert.match(compatible,/设备系统：系统未记录/);assert.match(compatible,/设备标识：未提供设备标识/);assert.match(compatible,/凭据代次：未记录/);
});
test('请求详情以原始精度显示固定版本计价模型与单位费率',async()=>{
 const page=await ui(()=>response({}));
 const standard={model:'historical-model',revision:'historical-version',unit_rates:{input:'0.000001',cached:null,output:'0'}};
 const html=page.run('phaseDetail('+JSON.stringify({standard})+')');
 assert.match(html,/USD \/ 百万 Token/);assert.match(html,/计价模型：historical-model/);
 assert.match(html,/普通输入：0\.000001/);assert.match(html,/缓存输入：未配置/);assert.match(html,/输出：0</);
 assert.doesNotMatch(page.run('phaseDetail({standard:{}})'),/请求适用费率/);
});
test('请求明细区分客户端上报与已认证设备',async()=>{
 const digest='1'.repeat(32),page=await ui(()=>response({}));
 page.run('globalThis.record='+JSON.stringify({id:'request',started:1,ended:2,standard:{},device_id:null,device_name:'Harbor 客户端 '+digest,device_system:'WSL',device_auth_state:'compatible_unverified'}));
 const list=page.run('requestTable([record])'),detail=page.run('phaseDetail(record)');
 assert.match(list,new RegExp('客户端：'+digest));assert.match(list,/WSL · 客户端上报/);
 assert.match(detail,new RegExp(digest+'（客户端上报）'));assert.doesNotMatch(list,/未提供设备标识|data-action="requests-device"/);
});

test('请求列表分别展示设备标识与会话标识，仅真实设备可筛选',async()=>{
 const page=await ui(()=>response({}));
 for(const row of [
  {device_id:'device-one',session_id:'conversation-a',agent:'synthetic-client'},
  {device_id:'device-one',session_id:'conversation-b',agent:'synthetic-client'},
  {session_id:'conversation-a',agent:'synthetic-client'}, {agent:'synthetic-client'},
  {device_id:{value:'fake'},session_id:'conversation-a'}, {device_id:'x'.repeat(201),session_id:'conversation-a'},
  {device_id:'bad\nvalue',session_id:['invalid'],agent:'synthetic-client'},
  {session_id:'conversation<script>'},{device_id:null,session_id:null,agent:{}},
 ]){
  page.run('globalThis.record='+JSON.stringify({id:'request',started:1,ended:2,standard:{},recording_state:'partial',...row}));
  const list=page.run('requestTable([record])'),detail=page.run('phaseDetail(record)');
  if(row.device_id==='device-one'){
   assert.match(list,/设备：device-one/);assert.match(detail,/设备标识：device-one/);assert.match(list,/data-action="requests-device"/);
  }else{
   assert.match(list,/未提供设备标识/);assert.match(detail,/设备标识：未提供设备标识/);assert.doesNotMatch(list,/data-action="requests-device"/);
  }
  if(typeof row.session_id==='string'){const id=row.session_id.replaceAll('<','&lt;').replaceAll('>','&gt;');assert.ok(list.includes('会话：'+id));assert.ok(detail.includes('会话标识：'+id));}
  assert.doesNotMatch(list,/设备：conversation|synthetic-client|<script>/);assert.doesNotMatch(detail,/<script>/);
  assert.match(list,/正文采集：部分缺失/);
 }
});
test('请求汇总错误在三个页签均只显示一次并复用筛选区内边距',async()=>{
 const page=await ui(()=>response({}));
 page.run('state='+JSON.stringify(snapshot())+';requestsData={summary:null,rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1},statisticsError:"合成管理查询执行超时"};');
 for(const tab of ['list','model','member_name']){
  const html=page.run('requestStatisticsTab='+JSON.stringify(tab)+';requestsSection()');
  assert.equal(html.split('合成管理查询执行超时').length,2);
  assert.match(html,/<div class="panel-body request-statistics-notice"><p class="hint" role="alert">合成管理查询执行超时/);
 }
});
test('请求身份保留已有历史字段和零代次，全部文本继续转义',async()=>{
 const page=await ui(()=>response({}));page.run('globalThis.record='+JSON.stringify({id:'request',started:1,ended:2,member_name:'员工<one>',account_name:'账号<one>',model:'模型<one>',device_id:'device<one>',device_name:'设备<one>',device_system:'系统<one>',device_auth_state:'authenticated',device_generation:0,key_prefix:'key<one>',key_removed_at:1,agent:'客户端<one>',standard:{}}));
 const list=page.run('requestTable([record])'),detail=page.run('phaseDetail(record)');
 for(const value of ['员工','账号','模型','设备','系统','device']){assert.ok(list.includes(value+'&lt;one&gt;'));assert.ok(detail.includes(value+'&lt;one&gt;'));}
 assert.match(detail,/凭据代次：0/);assert.match(detail,/key&lt;one&gt;…（已删除）/);assert.match(detail,/客户端&lt;one&gt;/);assert.ok(!detail.includes('<one>'));assert.ok(!list.includes('<one>'));
});
test('Key设备范围409保留跨页选择，读取新版本前禁止重发，翻页失败显示原因',async()=>{
 const id='11111111-1111-1111-1111-111111111111',old='22222222-2222-2222-2222-222222222222';let keyReads=0,deviceReads=0;const writes=[];
 const page=await ui((path,options)=>{if(options.method==='PATCH'){writes.push(JSON.parse(options.body));return response({error:{message:'Key设备策略已变化'}},409);}if(path.includes('/keys?'))return response({rows:[{id:'key-one',device_ids:[old],device_policy_version:++keyReads===1?2:5}],pagination:{page:1,totalPages:1}});if(++deviceReads===3)return response({error:{message:'设备分页暂不可用'}},503);return response(deviceDirectory({rows:[{...deviceDirectory().rows[0],state:'approved'}]}));});
 page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.run('openDevices("member-one","key-one")');await page.click('device-key-policy');assert.match(page.node('#modal-content').innerHTML,/移除 22222222/);await page.click('device-scope-remove',old);await page.click('device-scope-select',id);await page.click('device-scope-save');assert.equal(writes.length,1);assert.equal(writes[0].expected_version,2);assert.deepEqual(writes[0].device_ids,[id]);assert.match(page.node('#modal-content').innerHTML,/Key设备策略已变化/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-page-size="device-scope"[^>]*disabled/);await page.click('device-scope-save');assert.equal(writes.length,1);await page.click('device-scope-reload-policy');assert.match(page.node('#modal-content').innerHTML,/你的选择已保留/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-page-size="device-scope"[^>]*disabled/);await page.click('device-scope-save');assert.equal(writes[1].expected_version,5);assert.deepEqual(writes[1].device_ids,[id]);await page.click('device-scope-page','2');assert.match(page.node('#modal-content').innerHTML,/设备分页暂不可用/);
});
test('Key设备范围关闭后迟到保存失败不写入新弹窗',async()=>{
 let release;const page=await ui((path,options)=>options.method==='PATCH'?new Promise(resolve=>{release=()=>resolve(response({error:{message:'过时冲突'}},409));}):path.includes('/keys?')?response({rows:[{id:'key-one',device_ids:null,device_policy_version:2}],pagination:{totalPages:1}}):response(deviceDirectory({rows:[]})));page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.run('openDevices("member-one","key-one")');await page.click('device-key-policy');const pending=page.click('device-scope-save');await new Promise(setImmediate);await page.click('close');page.run('modal("新的内容")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'新的内容');
});
test('员工新访问版本不泄漏给原批量配置预览的严格版本契约',async()=>{
 const page=await ui(()=>response({types:[]}));page.run('admin=true;state='+JSON.stringify(deviceSnapshot())+';memberSelection=new Map([["member-one",{id:"member-one",access_version:9,usage_type_version:3,defaults_version:4}]]);globalThis.capturedScope=null;configureMemberBatch=async scope=>{capturedScope=scope;};');await page.click('members-configure-selected');assert.deepEqual(JSON.parse(page.run('JSON.stringify(capturedScope.member_versions)')),[{id:'member-one',usage_type_version:3,defaults_version:4}]);
});
test('设备改名保存后保留原目录页与筛选，编辑不被轮询覆盖',async()=>{
 const queries=[];const id='11111111-1111-1111-1111-111111111111';let patches=0;const page=await ui((path,options)=>{if(options.method==='PATCH'){patches++;return response({});}queries.push(path);return response(deviceDirectory({pagination:{page:2,pageSize:25,total:27,totalPages:2}}));});page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.run('openDevices("member-one","",{page:2,state:"pending"})');await page.click('device-rename',id);page.run('globalThis.FormData=class{get(){return "保留页设备";}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(patches,1);assert.ok(queries.every(path=>path.includes('page=2')&&path.includes('state=pending')));assert.equal(page.run('deviceView.page'),2);
});

const typeStatisticsFixture=(patch={})=>({summary:{requests:3,standard:{total:6.15},outcomes:{success:1,failed:1,queued:0,running:0,cancelled:0,rejected:1,interrupted:0,unknown:0},failureRate:0.5},rows:[{id:'type:usage-a',type:'usage-a',name:'复杂研发',code:'A',standard:{total:6.15},outcomes:{success:1,failed:1,queued:0,running:0,cancelled:0,rejected:1,interrupted:0,unknown:0},failureRate:0.5,requestFilters:{type:'usage-a',member:'',model:'',outcome:'failed',from:1000,to:2000,member_missing:false,model_missing:false}}],pagination:{page:1,pageSize:25,total:1,totalPages:1},observedAt:1500,...patch});
const typeSnapshot=()=>({...snapshot(),keys:[],sessions:[],capabilities:{typeStatistics:true}});
test('类型统计显示精确参考USD与业务失败率，未知和未分类分开，不把人工核对当结果',async()=>{
 const page=await ui(path=>response(path.includes('member-types')?{types:[{id:'usage-a',code:'A',name:'复杂研发'}]}:typeStatisticsFixture()));page.run('admin=true;state='+JSON.stringify(typeSnapshot())+';tab="requests";recordView="types";');await page.run('loadTypeStatistics()');const html=page.node('#content').innerHTML;assert.match(html,/\$6\.15/);assert.match(html,/50\.00%/);assert.match(html,/历史类型未知/);assert.match(html,/未分类（新请求）/);assert.match(html,/业务结果独立于人工费用核对/);assert.ok(!html.includes('原始Token'));assert.ok(!html.includes('已核对</option>'));
});
test('类型统计迟到响应不能污染不同页签，筛选变化取消旧读取',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response(typeStatisticsFixture()));}));page.run('admin=true;state='+JSON.stringify(typeSnapshot())+';tab="requests";recordView="types";');const pending=page.run('loadTypeStatistics()');await new Promise(setImmediate);page.run('setTab("accounts")');release();await pending;assert.equal(page.run('typeStatisticsData'),null);assert.equal(page.run('tab'),'accounts');assert.ok(!page.node('#content').innerHTML.includes('50.00%'));
});
test('类型分组下钻使用服务器完整requestFilters并重置分页快照，缺失身份标记不丢失',async()=>{
 const paths=[];const page=await ui(path=>{paths.push(path);return response({rows:[],pagination:{page:1,pageSize:25,total:0,totalPages:1},summary:{requests:0,success:0,standard:{},average_ms:0},models:[],members:[],byModel:[],byMember:[]});});const data=typeStatisticsFixture();data.rows[0].requestFilters={...data.rows[0].requestFilters,model_missing:true};page.run('admin=true;state='+JSON.stringify(typeSnapshot())+';tab="requests";recordView="types";typeStatisticsData='+JSON.stringify(data)+';requestStatisticsTab="model";requestsPageSnapshot="old";requestsCursors=new Map([[1,"old-cursor"]]);');await page.click('type-statistics-drill','0');const url=new URL(paths[0],'http://localhost');assert.equal(url.searchParams.get('type'),'usage-a');assert.equal(url.searchParams.get('outcome'),'failed');assert.equal(url.searchParams.get('from'),'1000');assert.equal(url.searchParams.get('to'),'2000');assert.equal(url.searchParams.get('model_missing'),'true');assert.equal(url.searchParams.has('snapshot'),false);assert.equal(url.searchParams.has('cursor'),false);assert.equal(url.searchParams.has('status'),false);assert.equal(page.run('recordView'),'requests');assert.equal(page.run('requestStatisticsTab'),'list');assert.match(page.node('#content').innerHTML,/清除固定筛选/);
});
test('总览选择类型后不再把全公司用量和日图展示为筛选结果，健康人数明确全公司',async()=>{
 const page=await ui(()=>response(typeStatisticsFixture()));page.run('admin=true;state='+JSON.stringify(typeSnapshot())+';tab="overview";overviewType="usage-a";typeStatisticsData='+JSON.stringify(typeStatisticsFixture())+';render();');const html=page.node('#content').innerHTML;assert.match(html,/可用账号（全公司）/);assert.match(html,/员工（全公司）/);assert.match(html,/类型请求概览/);assert.match(html,/请求／成功／失败/);assert.doesNotMatch(html,/参考消耗|USD|\$6\.15|<table|data-action="type-statistics-drill"|data-action="type-statistics-page"/);assert.ok(!html.includes('最近 7 天请求'));assert.ok(!html.includes('近12小时参考消耗'));
});
test('总览与使用类型页的业务结果筛选独立保存，互不改变统计范围',async()=>{
 const paths=[];const page=await ui(path=>{paths.push(path);return response(typeStatisticsFixture());});page.run('admin=true;state='+JSON.stringify(typeSnapshot())+';tab="requests";recordView="types";typeStatisticsFilters.status="failed";');await page.run('loadTypeStatistics()');page.run('tab="overview";overviewType="usage-a";');await page.run('loadTypeStatistics()');assert.equal(new URL(paths[0],'http://localhost').searchParams.get('status'),'failed');assert.equal(new URL(paths[1],'http://localhost').searchParams.has('status'),false);assert.equal(page.run('typeStatisticsFilters.status'),'failed');
});
test('费用人工核对后的请求仍显示原业务失败，核对状态只单独说明',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(typeSnapshot()));const html=page.run('requestTable([{id:"r",started:1,ended:2,status:"reconciled",business_status:"failed",standard:{}}])');assert.match(html,/>失败<\/span>/);assert.match(html,/费用已人工核对/);assert.ok(!html.includes('>已核对</span>'));
});

const recordingAdminSnapshot=()=>({...typeSnapshot(),capabilities:{...typeSnapshot().capabilities,recordingHistory:true}});
const recordingSearchPage=(patch={})=>({items:[{id:'recording-one',started:Date.now()-1000,model:'gpt-6.1-sol',usage_type_version:1,usage_type_code:'A',usage_type_name:'复杂研发',kind:'user',snippet:'合成中文问题 <img src=x onerror=alert(1)>',session_id:'session-one',expires_at:Date.now()+3600000}],next:null,has_more:false,index_backlog:0,complete:true,range:{from:Date.now()-86400000,to:Date.now()},...patch});
const recordingDocumentPage=(patch={})=>({state:'complete',turn_state:'known',source_sequence:2,indexed_at:100,index_pending:false,expires_at:Date.now()+3600000,items:[{ordinal:1,kind:'user',text:'<script>不得执行()</script>',metadata:{},continuation:false}],next:1,has_more:false,...patch});
const exportTask=(patch={})=>({id:'recording.export:11111111-1111-1111-1111-111111111111',status:'queued',job_status:'queued',rows:0,bytes:0,chunks:0,created:Date.now(),expires:Date.now()+3600000,include_body:false,format:'csv',limits:{rows:1000,bytes:1048576},download_ready:false,...patch});
const prepareRecordingAdmin=page=>page.run('admin=true;state='+JSON.stringify(recordingAdminSnapshot())+';tab="requests";recordView="recordings";');
test('正文管理默认只显示条件，进入和返回不读取正文状态目录或旧导出任务',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);return response(path.includes('/status')?{index_pending:0,index_failed:0,storage:{status:'healthy'}}:path.includes('/exports')?{items:[],next_cursor:null}:recordingSearchPage());});
 prepareRecordingAdmin(page);page.run('recordView="usage";recordingAdminFilters.q="保留查询草稿";recordingAdminTab="exports";recordingAdminData='+JSON.stringify(recordingSearchPage())+';recordingAdminStatus={index_pending:7};recordingExportList={items:[],next_cursor:null};');
 await page.click('record-view','recordings');await new Promise(setImmediate);
 assert.deepEqual(calls,[]);assert.equal(page.run('recordingAdminData'),null);assert.equal(page.run('recordingAdminStatus'),null);assert.equal(page.run('recordingAdminQuery'),null);assert.equal(page.run('recordingExportList'),null);assert.equal(page.run('recordingAdminTab'),'query');assert.equal(page.run('recordingAdminFilters.q'),'保留查询草稿');
 assert.ok(!page.node('#content').innerHTML.includes('合成中文问题'));assert.ok(!page.node('#content').innerHTML.includes('后台状态待读取'));
 for(const timer of page.intervals)timer.fn();await new Promise(setImmediate);assert.deepEqual(calls,[]);
 await page.click('recording-admin-status');assert.deepEqual(calls,['/api/admin/recordings/status']);
 await page.run('loadRecordingAdminQuery(true)');assert.ok(calls[1].startsWith('/api/admin/recordings/search?'));
 await page.click('recording-admin-tab','exports');assert.ok(calls[2].startsWith('/api/admin/recordings/exports?'));
 page.run('setTab("accounts");setTab("requests")');await new Promise(setImmediate);assert.equal(calls.length,3);assert.equal(page.run('recordingAdminData'),null);assert.equal(page.run('recordingAdminStatus'),null);assert.equal(page.run('recordingExportList'),null);assert.equal(page.run('recordingAdminTab'),'query');
});
test('会话正文入口只带入条件，查询仍由管理员主动发起',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);return response(recordingSearchPage());});prepareRecordingAdmin(page);
 await page.run('openRecordingSession("session-explicit")');assert.deepEqual(paths,[]);assert.equal(page.run('recordingAdminFilters.session'),'session-explicit');assert.equal(page.run('recordingAdminData'),null);
 await page.run('loadRecordingAdminQuery(true)');assert.equal(paths.length,1);assert.ok(paths[0].startsWith('/api/admin/recordings/session?'));assert.equal(new URL(paths[0],'http://localhost').searchParams.get('session'),'session-explicit');
});
test('正文查询固定时间和游标，字面中文代码正确编码且片段始终转义',async()=>{
 const paths=[];const page=await ui(path=>{paths.push(path);return response(recordingSearchPage({has_more:paths.length===1,next:paths.length===1?'opaque-next':null}));});prepareRecordingAdmin(page);page.run('recordingAdminFilters.q="中文 createInvoice()";');await page.run('loadRecordingAdminQuery(true)');assert.match(page.node('#content').innerHTML,/&lt;img src=x onerror=alert\(1\)&gt;/);assert.ok(!page.node('#content').innerHTML.includes('<img src=x'));await page.click('recording-query-page','next');const first=new URL(paths[0],'http://localhost'),next=new URL(paths[1],'http://localhost');assert.equal(first.searchParams.get('q'),'中文 createInvoice()');assert.equal(first.searchParams.get('from'),next.searchParams.get('from'));assert.equal(next.searchParams.get('cursor'),'opaque-next');
});
test('修改正文筛选会使在途查询失效，切页后迟到响应不显示正文',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response(recordingSearchPage()));}));prepareRecordingAdmin(page);page.run('recordingAdminFilters.q="原问题";');const pending=page.run('loadRecordingAdminQuery(true)');await new Promise(setImmediate);page.run('recordingAdminFilters.q="新问题";invalidateRecordingQuery();');release();await pending;assert.equal(page.run('recordingAdminData'),null);assert.match(page.node('#recording-query-results').innerHTML,/筛选已修改/);
});
test('正文详情按需加载并转义，整理版本变化拒绝混页，过期立即清空已有正文',async()=>{
 let reads=0;const page=await ui(()=>response(++reads===1?recordingDocumentPage({has_more:true}):reads===2?recordingDocumentPage({source_sequence:3,indexed_at:200,next:2}):recordingDocumentPage({state:'expired',items:[],has_more:false,next:1,source_sequence:undefined,indexed_at:undefined})));prepareRecordingAdmin(page);await page.run('showRecordingDocument({id:"recording-one",started:1})');assert.match(page.node('#recording-document-content').innerHTML,/&lt;script&gt;/);await page.click('recording-document-more');assert.match(page.node('#recording-document-content').innerHTML,/避免混合不同版本/);assert.equal(page.run('recordingDocumentView.items.length'),1);await page.click('recording-document-reload');assert.equal(page.run('recordingDocumentView.items.length'),0);assert.equal(page.run('recordingDocumentView.state'),'expired');
});
test('正文详情关闭后迟到内容不会进入新的弹窗',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response(recordingDocumentPage()));}));prepareRecordingAdmin(page);const pending=page.run('showRecordingDocument({id:"recording-one"})');await new Promise(setImmediate);await page.click('close');page.run('modal("新弹窗内容")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'新弹窗内容');assert.equal(page.run('recordingDocumentView'),null);
});
test('后台导出默认无正文CSV，关键词必须明确排除，提交202后仍显示排队',async()=>{
 const writes=[];const page=await ui((path,options)=>{if(options.method==='POST'){writes.push(JSON.parse(options.body));return response(exportTask());}return response(exportTask());});prepareRecordingAdmin(page);page.run('recordingAdminFilters.q="需要单独确认的关键词";');await page.click('recording-export-create');assert.match(page.node('#modal-content').innerHTML,/不会用于导出/);page.run('globalThis.FormData=class{get(key){return {export_kind:"metadata",exclude_q_confirm:"on"}[key]||null;}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(writes.length,1);assert.equal(writes[0].include_body,false);assert.equal(writes[0].format,'csv');assert.equal(Object.hasOwn(writes[0].filters,'q'),false);assert.match(page.node('#recording-export-task').innerHTML,/排队中/);assert.match(page.node('#recording-export-task').innerHTML,/data-action="recording-export-download"[^>]+disabled/);
});
test('正文导出必须显式选择JSONL，结构化筛选不随页面后续编辑变化',async()=>{
 let body;const page=await ui((path,options)=>options.method==='POST'?(body=JSON.parse(options.body),response(exportTask({include_body:true,format:'jsonl'}))):response(exportTask({include_body:true,format:'jsonl'})));prepareRecordingAdmin(page);page.run('recordingAdminFilters.type="usage-a";');await page.click('recording-export-create');page.run('recordingAdminFilters.type="usage-b";globalThis.FormData=class{get(key){return key==="export_kind"?"body":null;}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(body.include_body,true);assert.equal(body.format,'jsonl');assert.equal(body.filters.type,'usage-a');
});
test('请求列表导出的预览、CSV 和正文 JSONL 保留同一额度来源',async()=>{
 const writes=[];
 const page=await ui((path,options)=>{
  if(options.method==='POST')writes.push(JSON.parse(options.body));
  return response(exportTask());
 });
 prepareRecordingAdmin(page);
 for(const [kind,format] of [['metadata','csv'],['body','jsonl']]){
  page.run('requestsFilters.consumption_pool="company"');
  await page.click('requests-export-structured');
  assert.match(page.node('#modal-content').innerHTML,/额度来源：公司池/);
  page.run('requestsFilters.consumption_pool="department";globalThis.FormData=class{get(key){return key==="export_kind"?'+JSON.stringify(kind)+':null;}}');
  await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
  assert.equal(writes.at(-1).format,format);
  assert.equal(writes.at(-1).include_body,kind==='body');
  assert.equal(writes.at(-1).filters.consumption_pool,'company');
 }
 assert.deepEqual(writes[0].filters,writes[1].filters);
});
test('导出任务只在可见处理中轮询，后台失败和关闭后停止',async()=>{
 let reads=0;const page=await ui(()=>response(exportTask({job_status:++reads>=3?'failed':'queued'})));prepareRecordingAdmin(page);await page.run('openRecordingTask('+JSON.stringify(exportTask().id)+')');await handoffPoll(page);assert.equal(reads,2);page.run('document.hidden=true');await handoffPoll(page);assert.equal(reads,2);page.run('document.hidden=false');await handoffPoll(page);assert.equal(reads,3);assert.match(page.node('#recording-export-task').innerHTML,/失败/);await handoffPoll(page);assert.equal(reads,3);await page.click('close');await handoffPoll(page);assert.equal(reads,3);
});
test('导出任务列表使用服务端不透明游标分页，切换页面后迟到列表不污染',async()=>{
 const paths=[];const page=await ui(path=>{paths.push(path);return response({items:[exportTask()],next_cursor:paths.length===1?'server-opaque':null});});prepareRecordingAdmin(page);await page.click('recording-admin-tab','exports');await page.click('recording-export-list-page','next');assert.equal(new URL(paths[1],'http://localhost').searchParams.get('before'),'server-opaque');assert.match(page.node('#content').innerHTML,/刷新网页后仍可查看/);let release;const other=await ui(()=>new Promise(resolve=>{release=()=>resolve(response({items:[exportTask()],next_cursor:null}));}));prepareRecordingAdmin(other);const pending=other.click('recording-admin-tab','exports');await new Promise(setImmediate);other.run('setTab("accounts")');release();await pending;assert.equal(other.run('recordingExportList'),null);
});
test('正文保留期可选择无限期，停用天数字段并显示正确的预览和任务状态',async()=>{
 let sent;const plan={id:'22222222-2222-2222-2222-222222222222',days:null,previous_days:30,expected_version:0,expires:Date.now()+300000,affected_requests:2,affected_bytes:1234};
 const page=await ui((_path,options)=>{if(options.method==='GET')return response({days:30,version:0});sent=JSON.parse(options.body);return response(plan);});prepareRecordingAdmin(page);await page.run('openRecordingRetention()');
 assert.match(page.node('#modal-content').innerHTML,/无限期/);page.node('#recording-retention-mode').value='unlimited';page.node('#recording-retention-mode').onchange();assert.equal(page.node('#recording-retention-days-input').disabled,true);assert.equal(page.node('#recording-retention-days').hidden,true);
 page.run('globalThis.FormData=class{get(key){return key==="retention_mode"?"unlimited":null;}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.deepEqual(sent,{days:null});assert.match(page.node('#recording-retention-content').innerHTML,/无限期保留 2 条尚未过期/);assert.ok(!page.node('#recording-retention-content').innerHTML.includes('新设置 <strong>0'));
 page.run('recordingRetentionView.data={status:"complete",days:null,counts:{applied:2}};renderRecordingRetention(recordingRetentionView);');assert.match(page.node('#recording-retention-content').innerHTML,/正文保留 无限期/);assert.equal(page.run('beijingDate(8640000000000000)'),'无限期');
});

test('团队管理凭据看不到正文管理及保留期并能导出请求元数据，公司进入团队后也隐藏正文管理',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);return response({});});prepareRecordingAdmin(page);
 page.run("managementIdentity={role:'department_admin',department_id:'team'};departmentView='team';state.capabilities.recordingHistory=false;state.capabilities.requestMetadataExport=true;");
 assert.doesNotMatch(page.run('managementSettings()+recordTabs()'),/正文管理|正文保留/);
 assert.match(page.run('requestsSection()'),/导出当前查询/);
 await page.run('openRecordingRetention()');assert.deepEqual(calls,[]);
 page.run("managementIdentity={role:'super_admin',company_management:true};state.capabilities.recordingHistory=true;delete state.capabilities.requestMetadataExport;");
 assert.doesNotMatch(page.run('recordTabs()'),/正文管理/);
 assert.doesNotMatch(page.run('managementSettings()'),/正文保留/);
 await page.run('openRecordingRetention()');assert.deepEqual(calls,[]);
});
test('公司全局保留预览显示影响范围，取消上限沿用部门期限',async()=>{
 const page=await ui(()=>response({}));prepareRecordingAdmin(page);
 page.run('state.capabilities.companyGlobalRecordingRetention=true');
 assert.match(page.run('managementSettings()'),/公司正文保留上限/);
 const plan={scope:'global',id:'preview',previous_days:14,days:7,affected_requests:2,affected_bytes:100,expires:Date.now()+60000};
 page.run('showRecordingRetentionPreview('+JSON.stringify(plan)+')');
 assert.match(page.node('#recording-retention-content').innerHTML,/公司全局，涉及 2 条已有正文/);
 page.run('showRecordingRetentionPreview('+JSON.stringify({...plan,days:null,affected_requests:0})+')');
 const html=page.node('#recording-retention-content').innerHTML;
 assert.match(html,/沿用各部门规则/);assert.doesNotMatch(html,/无限期/);
});
test('正文保留期必须先预览，确认只提交固定plan版本，409后禁止重复确认',async()=>{
 const plan={id:'22222222-2222-2222-2222-222222222222',days:7,previous_days:30,expected_version:4,expires:Date.now()+300000,affected_requests:3,affected_bytes:1234},writes=[];const page=await ui((_path,options)=>{writes.push(JSON.parse(options.body));return response({error:{message:'保留期配置已变化'}},409);});prepareRecordingAdmin(page);page.run('showRecordingRetentionPreview('+JSON.stringify(plan)+')');assert.equal(writes.length,0);assert.match(page.node('#recording-retention-content').innerHTML,/3 条/);await page.click('recording-retention-confirm');assert.deepEqual(writes,[{id:plan.id,expected_version:4,confirm:true}]);assert.match(page.node('#recording-retention-content').innerHTML,/保留期配置已变化/);await page.click('recording-retention-confirm');assert.equal(writes.length,1);assert.match(page.node('#recording-retention-content').innerHTML,/重新生成影响预览/);
});
test('附件只有真实类型与完整字节才交给浏览器，下载错误不会生成伪文件',async()=>{
 const task=exportTask({status:'complete',job_status:'completed',bytes:12,download_ready:true});let corrupt=true;const page=await ui(path=>path.endsWith('/download')?{ok:true,status:200,headers:{get(name){return name==='content-type'?'text/csv; charset=utf-8':'attachment; filename="test.csv"';}},blob:async()=>({size:corrupt?3:12})}:response(task));prepareRecordingAdmin(page);await page.run('openRecordingTask('+JSON.stringify(task.id)+')');await page.click('recording-export-download');assert.equal(page.downloads.length,0);assert.match(page.node('#recording-export-task').innerHTML,/附件字节不完整/);corrupt=false;await page.click('recording-export-task-refresh');await page.click('recording-export-download');assert.deepEqual(page.downloads,['Harbor-请求元数据.csv']);
});
test('可见搜索片段在到期后本地移除正文，不等待全局刷新或重新查询',async()=>{
 const page=await ui(()=>response({}));prepareRecordingAdmin(page);page.run('recordingAdminData='+JSON.stringify(recordingSearchPage({items:[{id:'old',snippet:'到期应清除的敏感正文',expires_at:Date.now()-1}]}))+';recordingAdminQuery={q:"正文"};expireRecordingSearchResults();');assert.equal(page.run('recordingAdminData.items[0].snippet'),'正文已过期');assert.ok(!page.node('#recording-query-results').innerHTML.includes('敏感正文'));
});
test('关闭下载弹窗后迟到的附件不会触发浏览器下载',async()=>{
 const task=exportTask({status:'complete',job_status:'completed',bytes:12,download_ready:true});let release;const page=await ui(path=>path.endsWith('/download')?{ok:true,status:200,headers:{get(name){return name==='content-type'?'text/csv':'attachment; filename="test.csv"';}},blob:()=>new Promise(resolve=>{release=()=>resolve({size:12});})}:response(task));prepareRecordingAdmin(page);await page.run('openRecordingTask('+JSON.stringify(task.id)+')');const pending=page.click('recording-export-download');await new Promise(setImmediate);await page.click('close');page.run('modal("其他弹窗")');release();await pending;assert.equal(page.downloads.length,0);assert.equal(page.node('#modal-content').innerHTML,'其他弹窗');
});
test('公司从其他团队的请求打开会话正文时不带旧团队筛选',async()=>{
 const page=await ui(()=>response({}));prepareRecordingAdmin(page);
 page.run("managementIdentity={role:'super_admin',company_management:true};departmentView='global';Object.assign(recordingAdminFilters,{team:'team-a',member:'employee-a',memberLabel:'团队 A 员工',member_missing:true});");
 assert.equal(page.run('recordingStructuredFilters().team'),'team-a');
 assert.equal(page.run('recordingStructuredFilters().member'),'employee-a');
 await page.click('recording-session','team-b-session');
 const filters=page.run('recordingStructuredFilters()');
 assert.equal(filters.session,'team-b-session');
 for(const key of ['team','member','member_missing'])assert.equal(Object.hasOwn(filters,key),false);
 assert.equal(page.run('recordingAdminFilters.memberLabel'),'');
});
test('请求页导出员工筛选不会错误显示正文查询中另一个员工名称',async()=>{
 const page=await ui(()=>response({}));prepareRecordingAdmin(page);page.run('recordingAdminFilters.member="member-a";recordingAdminFilters.memberLabel="另一个员工";requestsFilters.member="member-b";');await page.click('requests-export-structured');assert.match(page.node('#modal-content').innerHTML,/member-b/);assert.ok(!page.node('#modal-content').innerHTML.includes('另一个员工'));
});
test('在途正文查询被编辑取消后立即恢复提交按钮，旧返回不阻挡新查询',async()=>{
 let release,reads=0;const page=await ui(()=>++reads===1?new Promise(resolve=>{release=()=>resolve(response(recordingSearchPage()));}):response(recordingSearchPage()));prepareRecordingAdmin(page);page.run('recordingAdminFilters.q="旧问题";');const pending=page.run('loadRecordingAdminQuery(true)');await new Promise(setImmediate);const submit={disabled:true};page.node('#recording-query-form').querySelector=()=>submit;page.run('recordingAdminFilters.q="新问题";invalidateRecordingQuery();');assert.equal(submit.disabled,false);release();await pending;assert.equal(page.run('recordingAdminData'),null);await page.run('loadRecordingAdminQuery(true)');assert.equal(reads,2);assert.equal(page.run('recordingAdminQuery.q'),'新问题');
});
test('正文多页展开完毕后轮询只读当前游标，保留已有内容且版本变化仍拒绝混合',async()=>{
 const paths=[];const page=await ui(path=>{paths.push(path);return response(paths.length===1?recordingDocumentPage({items:[{ordinal:1,kind:'user',text:'第一页'}],next:1,has_more:true,state:'pending',index_pending:true}):paths.length===2?recordingDocumentPage({items:[{ordinal:2,kind:'assistant',text:'第二页'}],next:2,state:'pending',index_pending:true}):paths.length===3?recordingDocumentPage({items:[],next:2,state:'pending',index_pending:true}):recordingDocumentPage({items:[{ordinal:3,kind:'tool_result',text:'新整理版本不能混入'}],next:3,source_sequence:9,indexed_at:200,state:'pending',index_pending:true}));});prepareRecordingAdmin(page);await page.run('showRecordingDocument({id:"recording-one"})');await page.click('recording-document-more');await handoffPoll(page);assert.match(paths[2],/after=2&/);assert.equal(page.run('recordingDocumentView.items.length'),2);assert.match(page.node('#recording-document-content').innerHTML,/第二页/);await handoffPoll(page);assert.match(paths[3],/after=2&/);assert.equal(page.run('recordingDocumentView.items.length'),2);assert.match(page.node('#recording-document-content').innerHTML,/避免混合不同版本/);assert.ok(!page.node('#recording-document-content').innerHTML.includes('新整理版本不能混入'));
});
test('保留期预览到期后明确提示重新预览，后台耗尽失败不继续伪装处理中',async()=>{
 let reads=0;const page=await ui(()=>{reads++;return response({});});prepareRecordingAdmin(page);page.run('showRecordingRetentionPreview({id:"22222222-2222-2222-2222-222222222222",days:7,previous_days:30,expected_version:1,affected_requests:2,affected_bytes:10,expires:Date.now()-1})');await page.click('recording-retention-confirm');assert.equal(reads,0);assert.match(page.node('#recording-retention-content').innerHTML,/预览已过期/);page.run('recordingRetentionView.data={status:"queued",job_status:"failed",error_code:"synthetic_job_exhausted",days:7,counts:{pending:2}};recordingRetentionView.error="";renderRecordingRetention(recordingRetentionView);');assert.match(page.node('#recording-retention-content').innerHTML,/失败/);await handoffPoll(page);assert.equal(reads,0);
});
test('正文结果保留员工归属，可按需查看，缺姓名不按正文推断身份',async()=>{
 const page=await ui(()=>response({}));prepareRecordingAdmin(page);page.run('recordingAdminData='+JSON.stringify(recordingSearchPage({items:[{id:'r',member_id:'owner-one',snippet:'某个用户名字只是正文',usage_type_version:1}]}))+';recordingAdminQuery={q:"正文"};render();');const html=page.node('#content').innerHTML;assert.match(html,/员工标识 …wner-one/);assert.match(html,/data-action="member-detail" data-id="owner-one"/);assert.match(html,/查看员工/);assert.equal(page.run('recordingOwnerLabel({member_id:"owner-one"})'),'员工标识 …wner-one');
});

const packageDefinitionFixture=(patch={})=>({name:'合成容量套餐',platform:'codex',auth_modes:['subscription'],protocols:['responses'],models:['*'],comparison:{group:'synthetic-capacity',unit:'relative',rule_id:'synthetic-rule',rule_version:1,units:{relative:1}},official:{ids:['synthetic-plan'],granularity:'exact'},source:{kind:'administrator',reference:'合成容量依据',confirmed:true},effective_at:0,windows:[{id:'short',minutes:300,capacity:100,unit:'relative'}],...patch});
const packageCatalogFixture=(patch={})=>({items:[{id:'pkg-one',latest_version:1,definition:packageDefinitionFixture(),accounts:2}],policy:{enabled:false,smoothing_hours:24,version:2},...patch});
const packageBudgetFixture=(patch={})=>({id:'account-a',mode:'capacity',eligible:true,score:2,estimate:true,reason:null,recognition:{plan:'synthetic-plan',status:'match',capacity_confirmed:true},windows:[{id:'short',minutes:300,remaining:50,unit:'relative',hours:5,denominator:24,score:2,source:'package_estimate',reset:Date.now()+3600000}],...patch});
const packageSelectionFixture=(patch={})=>({mode:'selected',revision:3,recognition_version:4,observed_plan:'synthetic-plan',template_id:'pkg-one',template_version:1,definition:packageDefinitionFixture(),capacity_override:null,...patch});
const packageSnapshot=()=>({...recordingAdminSnapshot(),capabilities:{accountPackages:true},accounts:[{id:'account-a',name:'合成小容量账户',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',package_selection:packageSelectionFixture(),package:packageBudgetFixture(),quota_json:JSON.stringify({checked:Date.now(),plan:'synthetic-plan',windows:[{minutes:300,used:50,reset:Date.now()+3600000}]})}],balancing:{strategy:{configured:false,effective:true,source:'package_capacity',package_policy:{enabled:true,smoothing_hours:24,version:2}},settings:{weighted:false,nightly:false,failover:false,quietMinutes:30},weights:{mode:'capacity',configuration:{mode:'auto',weights:{},expires:null,version:1},accounts:[{id:'account-a',automatic:20,effective:20,configured:null,package:packageBudgetFixture()}]}}});
const packageFormValues=(patch={})=>({template_id:'pkg-one',name:'合成容量套餐',platform:'codex',auth_modes:['subscription'],protocols:'responses',models:'*',comparison_group:'synthetic-capacity',comparison_unit:'relative',rule_id:'synthetic-rule',rule_version:'1',unit_name:['relative'],unit_factor:['1'],window_id:['short'],window_minutes:['300'],window_capacity_mode:['estimate'],window_capacity:['100'],window_unit:['relative'],official_ids:'synthetic-plan',official_granularity:'exact',source_kind:'administrator',source_reference:'合成容量依据',source_confirmed:'on',effective_at:'2026-11-03T00:00:00',...patch});
function useSyntheticForm(page,values){page.run('globalThis.FormData=class{constructor(){}get(key){const values='+JSON.stringify(values)+';const value=values[key];return Array.isArray(value)?value[0]??null:value??null;}getAll(key){const values='+JSON.stringify(values)+';const value=values[key];return value===undefined?[]:Array.isArray(value)?value:[value];}}');}
const packagePreviewFixture=(patch={})=>({id:'package-preview-one',next_version:2,expires:Date.now()+3600000,changes:[],automatic_reference:{before:[],after:[]},affected_accounts:2,...patch});
test('账号池显示关键额度，管理弹窗只保留必要信息和功能入口',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';tab="accounts";packageCatalog='+JSON.stringify(packageCatalogFixture())+';render();');const html=page.node('#content').innerHTML;
 assert.match(html,/剩余 50\.00%/);assert.match(html,/data-label="实时负载">20\.00%/);assert.match(html,/<th>套餐<\/th>/);assert.doesNotMatch(html,/自动参考|人工配置|调度估算|官方窗口快照|套餐策略已开启/);
 await page.click('manage-account','account-a');const detail=page.node('#modal-content').innerHTML;assert.doesNotMatch(detail,/官方窗口快照|自动参考|人工配置|最终生效|实际计算分母/);assert.match(detail,/data-action="package-account"/);assert.doesNotMatch(detail,/data-action="routing-weights"|合成容量套餐/);
});
test('账号池套餐筛选命名空间不会把名为api的真实模板当成按量API',async()=>{
 const page=await ui(()=>response({})),state=packageSnapshot();state.accounts[0].package_selection.template_id='api';state.accounts.push({id:'api-key',name:'按量测试',kind:'codex',auth_mode:'openai_api',enabled:1,state:'ready',api_weight:10});page.run('admin=true;state='+JSON.stringify(state)+';accountPoolFilters.package="template:api";');assert.equal(page.run('packageAccountRows().length'),1);assert.equal(page.run('packageAccountRows()[0].id'),'account-a');page.run('accountPoolFilters.package="kind:api"');assert.equal(page.run('packageAccountRows()[0].id'),'api-key');
});
test('套餐模板普通表单生成多窗口与换算规则，版本和固定目标保持明确，个体覆盖默认不覆盖',async()=>{
 let body;const page=await ui((path,options)=>options.method==='POST'?(body=JSON.parse(options.body),response(packagePreviewFixture())):response(packageCatalogFixture()));page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';packageCatalog='+JSON.stringify(packageCatalogFixture()));await page.click('package-template-edit','pkg-one');useSyntheticForm(page,packageFormValues({unit_name:['relative','tokens'],unit_factor:['1','0.5'],window_id:['short','week'],window_minutes:['300','10080'],window_capacity_mode:['estimate','official'],window_capacity:['100',''],window_unit:['relative','tokens']}));await page.node('#package-editor-form').onsubmit({preventDefault(){},target:{}});assert.equal(body.expected_version,1);assert.deepEqual(body.account_ids,['account-a']);assert.deepEqual(body.overwrite_overrides,[]);assert.equal(body.definition.windows.length,2);assert.equal(body.definition.windows[1].capacity,null);assert.equal(body.definition.comparison.units.tokens,0.5);assert.match(page.node('#package-preview-content').innerHTML,/固定 0 个账号/);
});
test('重复来源单位不能被静默覆盖，错误保留表单输入而不是提交',async()=>{
 let writes=0;const page=await ui(()=>{writes++;return response({});});page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';packageCatalog='+JSON.stringify(packageCatalogFixture()));await page.click('package-template-edit','pkg-one');useSyntheticForm(page,packageFormValues({unit_name:['relative','relative'],unit_factor:['1','4']}));await page.node('#package-editor-form').onsubmit({preventDefault(){},target:{}});assert.equal(writes,0);assert.match(page.node('#package-editor-error').textContent,/来源单位不能重名/);
});
test('套餐预览确认仅提交固定ID和空对象，关闭后的迟到应用不污染新弹窗',async()=>{
 let release,writes=[];const page=await ui((path,options)=>{writes.push({path,body:JSON.parse(options.body)});return new Promise(resolve=>{release=()=>resolve(response({status:'applied',version:2,applied:[],retained:[]}));});});page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';showPackagePreview('+JSON.stringify(packagePreviewFixture())+',{id:"pkg-one",version:1,draft:'+JSON.stringify(packageDefinitionFixture())+',targets:[],overwrites:[]})');const pending=page.click('package-preview-apply');await new Promise(setImmediate);await page.click('close');page.run('modal("其他弹窗")');release();await pending;assert.deepEqual(writes,[{path:'/api/admin/account-packages/previews/package-preview-one/apply',body:{}}]);assert.equal(page.node('#modal-content').innerHTML,'其他弹窗');
});
test('套餐覆盖预览列缺口后才允许明确开启，使用真实policy版本，409禁止重复提交',async()=>{
 const writes=[],coverage={strategy:{package_policy:{enabled:true,version:2}},coverage:{unknown:1,legacy:1,comparable_groups:2,reason:'incomparable_package_budget'},accounts:[{id:'account-a',name:'合成账户',automatic:null,effective:null,package:packageBudgetFixture({reason:'official_plan_conflict',recognition:{status:'conflict',capacity_confirmed:false}})}]};const page=await ui((path,options)=>{if(options.method==='PATCH'){writes.push(JSON.parse(options.body));return response({error:{message:'套餐策略版本已变化'}},409);}return response(path.endsWith('/coverage')?coverage:packageCatalogFixture());});page.run('admin=true;state='+JSON.stringify(packageSnapshot()));await page.click('package-policy');assert.match(page.node('#package-policy-content').innerHTML,/未知套餐 1/);assert.match(page.node('#package-policy-content').innerHTML,/可比较组 2/);assert.match(page.node('#package-policy-content').innerHTML,/官方冲突 1/);useSyntheticForm(page,{confirm_coverage:'on'});await page.node('#package-policy-form').onsubmit({preventDefault(){},target:{}});assert.deepEqual(writes,[{enabled:true,expected_version:2}]);await page.node('#package-policy-form').onsubmit({preventDefault(){},target:{}});assert.equal(writes.length,1);assert.match(page.node('#package-policy-content').innerHTML,/套餐策略版本已变化/);
});
test('账号人工容量确认绑定当前识别代次和官方标识，不按family猜档位',async()=>{
 let sent;const detail={account_id:'account-a',selection:packageSelectionFixture(),budget:packageBudgetFixture({recognition:{plan:'synthetic-plan',status:'partial',capacity_confirmed:false}}),policy:{enabled:true,version:2}};const page=await ui((path,options)=>options.method==='PATCH'?(sent=JSON.parse(options.body),response({error:{message:'官方识别已变化'}},409)):response(path.endsWith('/package')?detail:packageCatalogFixture()));page.run('admin=true;state='+JSON.stringify(packageSnapshot()));await page.click('package-account-advanced','account-a');assert.match(page.node('#package-account-content').innerHTML,/不能证明具体容量/);useSyntheticForm(page,{package_choice:'pkg-one@1',confirm_official:'on',reason:'已人工核对真实档位与容量'});await page.node('#package-account-form').onsubmit({preventDefault(){},target:{}});assert.equal(sent.expected_revision,3);assert.equal(sent.expected_recognition_version,4);assert.equal(sent.expected_official_plan,'synthetic-plan');assert.equal(sent.confirm_official,true);assert.equal(sent.capacity_override,null);assert.match(page.node('#package-account-content').innerHTML,/官方识别已变化/);assert.match(page.node('#package-account-content').innerHTML,/type="submit" disabled/);
});
test('套餐开启时负载设置不能把disabled的旧weighted误保存成false',async()=>{
 let sent;const state=packageSnapshot();state.balancing.settings.weighted=true;const page=await ui((path,options)=>options.method==='PATCH'?(sent=JSON.parse(options.body),response({})):response(state));page.run('admin=true;state='+JSON.stringify(state));await page.click('balancing-settings');assert.match(page.node('#modal-content').innerHTML,/select name="weighted" disabled/);assert.match(page.node('#modal-content').innerHTML,/当前由既有容量策略管理，此项只读/);useSyntheticForm(page,{failover:'false',nightly:'false',quietMinutes:'30'});await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(Object.hasOwn(sent,'weighted'),false);
});
test('添加按量API不发送订阅字段，Codex只填写月费且不猜测容量',async()=>{
 const writes=[];const snapshot=packageSnapshot(),page=await ui((path,options)=>{if(options.method==='POST'){writes.push(JSON.parse(options.body));return response({id:'new-account'});}return response(path.includes('account-packages')?packageCatalogFixture():snapshot);});page.run('admin=true;state='+JSON.stringify(snapshot)+';tab="accounts";');await page.click('create-account');useSyntheticForm(page,{auth_mode:'openai_api',name:'合成API账户',api_key:'sk-proj-synthetic-test-only',api_weight:'12',package_choice:'pkg-one@1'});await page.node('#package-create-account-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(writes[0].auth_mode,'openai_api');assert.equal(writes[0].api_weight,0);assert.equal(Object.hasOwn(writes[0],'package'),false);await page.click('close');await page.click('create-account');useSyntheticForm(page,{auth_mode:'subscription',kind:'codex',name:'未知合成订阅',subscription_monthly_usd:'200',package_choice:''});await page.node('#package-create-account-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(Object.hasOwn(writes[1],'package'),false);assert.equal(writes[1].subscription_monthly_usd,200);assert.equal(Object.hasOwn(writes[0],'subscription_monthly_usd'),false);assert.match(page.node('#modal-content').innerHTML,/\$200\.00\/月/);
});
test('创建账号无需模板；保存后的刷新不能替换用户新打开的弹窗',async()=>{
 const page=await ui(()=>{throw Error('创建账号无需读取套餐模板');});page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';tab="accounts";');await page.click('create-account');assert.match(page.node('#modal-content').innerHTML,/订阅月费/);
 let releaseState;const other=await ui((path,options)=>options.method==='POST'?response({id:'new-account'}):path.includes('account-packages')?response(packageCatalogFixture()):new Promise(resolve=>{releaseState=()=>resolve(response(packageSnapshot()));}));other.run('admin=true;state='+JSON.stringify(packageSnapshot())+';tab="accounts";');await other.click('create-account');useSyntheticForm(other,{auth_mode:'subscription',kind:'codex',name:'合成订阅',subscription_monthly_usd:'200',package_choice:''});const submit=other.node('#package-create-account-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);other.run('modal("刷新期间打开的其他弹窗")');releaseState();await submit;assert.equal(other.node('#modal-content').innerHTML,'刷新期间打开的其他弹窗');
});
test('公司公共池空目录可发布首个套餐，模板候选仅包括公共账号',async()=>{
 const value=packageSnapshot(),path='/api/admin/company-pool/account-packages',calls=[];
 value.capabilities={companyPool:true,companyPoolAccountPackages:true,accountPackages:false};
 value.accounts=[{...value.accounts[0],department_id:'department-company-pool',package_selection:{mode:'unknown'}},
  {...value.accounts[0],id:'private-account',name:'部门私有账号',department_id:'dept-private'},
  {...value.accounts[0],id:'managed-account',name:'带旧字段的团队账号',department_id:'dept-private',company_managed:true,pool_department_id:'department-company-pool'}];
 let published=false;
 const catalog=()=>published?packageCatalogFixture():packageCatalogFixture({items:[]});
 const page=await ui((url,options)=>{
  const body=options.body?JSON.parse(options.body):undefined;
  calls.push({url,method:options.method,body});
  if(url===path)return response(catalog());
  if(url===path+'/preview')return response(packagePreviewFixture({next_version:1,affected_accounts:0}),201);
  if(url===path+'/previews/package-preview-one/apply'){
   published=true;
   return response({status:'applied',version:1,applied:[],retained:[]});
  }
  if(url==='/api/admin/company-pool/accounts/account-a/package')return response({
   selection:packageSelectionFixture({mode:'unknown',template_id:null,template_version:null}),budget:packageBudgetFixture()});
  return response(value);
 });
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";tab="accounts";state='+JSON.stringify(value));
 assert.doesNotMatch(page.run('accountPoolActions()'),/公共池套餐模板/);
 await page.click('package-account-advanced','account-a');
 assert.match(page.node('#package-account-content').innerHTML,/前往公共池套餐模板/);
 const beforePrivate=calls.length;
 await page.click('package-account-advanced','managed-account');
 assert.equal(calls.length,beforePrivate);
 await page.click('package-catalog');
 assert.doesNotMatch(page.node('#package-catalog-content').innerHTML,/托管/);
 assert.match(page.node('#package-catalog-content').innerHTML,/暂无套餐模板/);
 await page.click('package-template-new');
 assert.match(page.node('#package-editor-content').innerHTML,/合成小容量账户/);
 assert.doesNotMatch(page.node('#package-editor-content').innerHTML,/部门私有账号|带旧字段的团队账号/);
 useSyntheticForm(page,packageFormValues());
 await page.node('#package-editor-form').onsubmit({preventDefault(){},target:{}});
 assert.deepEqual(calls.find(call=>call.url===path+'/preview').body.account_ids,[]);
 assert.match(page.node('#package-preview-content').innerHTML,/本次仅保存模板/);
 await page.click('package-preview-apply');
 assert.match(page.node('#package-preview-content').innerHTML,/已保存套餐 v1/);
 await page.click('package-account-advanced','account-a');
 assert.match(page.node('#package-account-content').innerHTML,/value="pkg-one@1"/);
 assert.equal(calls.filter(call=>call.method==='POST').length,2);
 assert.ok(calls.every(call=>!call.url.startsWith('/api/admin/account-packages')));
});
test('套餐模板409后显式读新版本保留容量草稿，再预览才用新版本',async()=>{
 const writes=[];let reads=0;const page=await ui((path,options)=>{if(options.method==='POST'){writes.push(JSON.parse(options.body));return writes.length===1?response({error:{message:'模板版本已变化'}},409):response(packagePreviewFixture());}reads++;return response(packageCatalogFixture({items:[{id:'pkg-one',latest_version:4,definition:packageDefinitionFixture({name:'服务器已更新模板'}),accounts:1}]}));});page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';packageCatalog='+JSON.stringify(packageCatalogFixture()));await page.click('package-template-edit','pkg-one');useSyntheticForm(page,packageFormValues({window_capacity:['150']}));await page.node('#package-editor-form').onsubmit({preventDefault(){},target:{}});assert.match(page.node('#package-editor-content').innerHTML,/模板版本已变化/);await page.click('package-editor-read-version');assert.equal(page.run('packageEditorView.version'),4);assert.equal(page.run('packageEditorView.draft.windows[0].capacity'),150);assert.match(page.node('#package-editor-content').innerHTML,/服务器已更新模板/);await page.node('#package-editor-form').onsubmit({preventDefault(){},target:{}});assert.equal(writes[1].expected_version,4);assert.equal(writes[1].definition.windows[0].capacity,150);assert.equal(reads,1);
});
test('订阅状态展示官方核验结论且与启停分开',async()=>{
 const page=await ui(()=>response({}));
 const html=(status,enabled=1)=>page.run('accountConnectionBadge('+JSON.stringify({state:'ready',enabled,login_status:status})+')');
 assert.match(html('verified'),/已连接/);
 assert.match(html('unverified'),/登录待核验/);
 assert.match(html('not_logged_in'),/未登录/);
 assert.match(html('rejected'),/登录已失效/);
 assert.doesNotMatch(html('rejected'),/已连接/);
 assert.match(html('rejected',0),/已停用.*登录已失效/);
});
test('官方绝对额度与百分比分别展示，零额度与过期快照不被隐藏或冒充容量估算',async()=>{
 const page=await ui(()=>response({})),snapshot=packageSnapshot();snapshot.accounts[0].quota_json=JSON.stringify({checked:Date.now()-600000,plan:'synthetic-plan',windows:[{minutes:300,reset:Date.now()-1,absolute:{source:'official',remaining:0,unit:'official-unit'}}]});page.run('admin=true;state='+JSON.stringify(snapshot)+';tab="accounts";render();');let html=page.node('#content').innerHTML;assert.match(html,/官方绝对剩余量 0\.00 official-unit/);assert.match(html,/比例未知/);assert.match(html,/额度已过期/);assert.match(html,/上次官方绝对剩余量/);snapshot.accounts[0].quota_json=JSON.stringify({checked:Date.now(),windows:[{minutes:300,used:40,reset:Date.now()+3600000,absolute:{source:'official',remaining:123,unit:'official-unit'}}]});page.run('state='+JSON.stringify(snapshot)+';render();');html=page.node('#content').innerHTML;assert.match(html,/剩余 60\.00%/);assert.match(html,/官方绝对剩余量 123\.00 official-unit/);assert.doesNotMatch(html,/调度估算/);await page.click('manage-account','account-a');assert.doesNotMatch(page.node('#modal-content').innerHTML,/调度估算/);assert.match(page.run('packageBudgetMarkup(state.balancing.weights.accounts[0].package)'),/调度估算/);
});
test('临时人工比例有效的定时批次明确显示跳过，不编造02时到期或平衡成功',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(packageSnapshot())+';modal("预览");const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),history:false,section:"skipped",items:[{reason:"manual_weights_active"}],plan:{skipReason:"manual_weights_active",counts:{moves:0,skipped:1,groups:0,fixed:0},window:{end:Date.now()},requestBoundary:true},names:new Map(),back:[],hasMore:false,expires:Date.now()+3600000,plannedAt:Date.now()};planningPreview=view;renderPlanningPreview(view);');const html=page.node('#modal-content').innerHTML;assert.match(html,/本次跳过自动迁移/);assert.doesNotMatch(html,/北京时间02:00|02时到期/);assert.ok(!html.includes('data-action="planning-new"'));assert.equal(page.run('nightlyRunStatus({status:"interrupted",reason:"manual_weights_active"})'),'按人工权重跳过自动迁移');
});
test('只读weighted以打开表单时状态固定，迟到刷新关闭套餐后提交仍不写weighted',async()=>{
 let sent;const original=packageSnapshot();original.balancing.settings.weighted=true;const refreshed=packageSnapshot();refreshed.balancing.strategy.package_policy.enabled=false;refreshed.balancing.settings.weighted=false;const page=await ui((path,options)=>options.method==='PATCH'?(sent=JSON.parse(options.body),response({})):response(refreshed));page.run('admin=true;state='+JSON.stringify(original));await page.click('balancing-settings');assert.match(page.node('#modal-content').innerHTML,/select name="weighted" disabled/);page.run('state='+JSON.stringify(refreshed));useSyntheticForm(page,{failover:'true',nightly:'false',quietMinutes:'30'});await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(Object.hasOwn(sent,'weighted'),false);assert.equal(sent.failover,true);
});
test('关闭套餐且原预算开关关闭时标原兼容策略，不把无百分比的旧调度误报成缺失额度',async()=>{
 const snapshot=packageSnapshot();snapshot.balancing.strategy={source:'legacy',effective:false,configured:false,package_policy:{enabled:false,version:3}};const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot)+';tab="accounts";render();');assert.match(page.node('#content').innerHTML,/原兼容策略（不使用百分比）/);assert.doesNotMatch(page.node('#content').innerHTML,/<th>套餐<\/th>/);assert.ok(!page.node('#content').innerHTML.includes('旧 weighted'));
});
test('R57 同一套餐弹窗切换平台与接入方式立即更新目标，保留完整草稿和显式选择',async()=>{
 let sent;const snapshot=packageSnapshot();snapshot.capabilities.geminiSubscription=true;snapshot.accounts.push({id:'gemini-one',name:'合成 Gemini 账号',kind:'gemini',auth_mode:'platform',enabled:1,state:'ready'});const page=await ui((path,options)=>options.method==='POST'?(sent=JSON.parse(options.body),response(packagePreviewFixture())):response(packageCatalogFixture()));page.run('admin=true;state='+JSON.stringify(snapshot)+';packageCatalog='+JSON.stringify(packageCatalogFixture()));await page.click('package-template-edit','pkg-one');
 const target=()=>page.node('#package-editor-content').innerHTML.match(/<input[^>]+data-action="package-target-toggle"[^>]+data-id="gemini-one"[^>]*>/)?.[0];assert.match(target(),/disabled/);
 useSyntheticForm(page,packageFormValues({platform:'gemini',auth_modes:['platform'],name:'未保存的完整草稿',window_capacity:['175'],source_reference:'切换前已填写的依据'}));await page.node('#package-editor-form [name="platform"]').onchange();assert.ok(!target().includes('disabled'));assert.equal(page.run('packageEditorView.draft.name'),'未保存的完整草稿');assert.equal(page.run('packageEditorView.draft.windows[0].capacity'),175);assert.equal(page.run('packageEditorView.draft.source.reference'),'切换前已填写的依据');assert.equal(page.run('packageEditorView.targets.has("account-a")'),true,'不兼容的原目标须由用户明确取消');
 await page.click('package-target-toggle','account-a');await page.click('package-target-toggle','gemini-one');
 useSyntheticForm(page,packageFormValues({platform:'gemini',auth_modes:['subscription'],name:'未保存的完整草稿',window_capacity:['175']}));await page.node('#package-editor-form [name="auth_modes"]').onchange();assert.ok(!target().includes('disabled'),'已选不兼容目标仍可取消');assert.match(page.node('#package-editor-content').innerHTML,/与当前新范围不匹配，请取消选择/);assert.equal(page.run('packageEditorView.targets.has("gemini-one")'),true);
 useSyntheticForm(page,packageFormValues({platform:'gemini',auth_modes:['platform'],name:'未保存的完整草稿',window_capacity:['175']}));await page.node('#package-editor-form [name="auth_modes"]').onchange();await page.node('#package-editor-form').onsubmit({preventDefault(){},target:{}});assert.deepEqual(sent.account_ids,['gemini-one']);assert.equal(sent.definition.platform,'gemini');assert.deepEqual(sent.definition.auth_modes,['platform']);assert.equal(sent.definition.windows[0].capacity,175);
});

const managedAccounts=()=>[{id:'sub',name:'合成订阅账号',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'},{id:'api-one',name:'合成API Key一',kind:'codex',auth_mode:'openai_api',enabled:1,state:'ready',api_weight:10},{id:'api-two',name:'合成API Key二',kind:'codex',auth_mode:'openai_api',enabled:0,state:'ready',api_weight:0},{id:'platform',name:'合成 Gemini 账号',kind:'gemini',auth_mode:'platform',enabled:1,state:'ready',subscription_monthly_usd:21.99,gemini_effective_weight:35}];
for(const packages of [false,true])for(const extra of [false,true])test(`账号列表仅保留管理入口，套餐${packages}与权益${extra}组合不丢操作`,async()=>{
 const page=await ui(()=>response({})),data={...packageSnapshot(),accounts:managedAccounts(),capabilities:{accountPackages:packages,extraUsage:extra}};page.run('admin=true;state='+JSON.stringify(data)+';tab="accounts";render();');const accountList=page.node('#content').innerHTML;
 await page.click('account-pool-list','google');const googleList=page.node('#content').innerHTML;
 assert.match(accountList,/OpenAI 账户列表/);assert.match(googleList,/Google 账户列表/);
 assert.doesNotMatch(accountList,/全部接入方式|account-pool-platform/);
 await page.click('account-pool-list','keys');
 const keyList=page.node('#content').innerHTML;
 assert.match(keyList,/合成API Key一/);assert.doesNotMatch(keyList,/合成订阅账号/);
 assert.doesNotMatch(accountList+googleList,/<small>公司公共池<\/small>/);
 assert.match(googleList,/Google Antigravity · 订阅 \$21\.99\/月/);assert.match(googleList,/35\.00%/);
 assert.doesNotMatch(accountList,/\$21\.99\/月/);
 for(const account of data.accounts){
  const target='data-action="manage-account" data-id="'+account.id+'"';
  assert.equal(accountList.includes(target),account.kind==='codex'&&account.auth_mode!=='openai_api');
  assert.equal(googleList.includes(target),account.kind==='gemini');
 }
 const list=accountList+googleList+keyList;assert.equal((list.match(/data-action="manage-account"/g)||[]).length,4);
 for(const action of ['check-account','api-account-settings','create-fixed-session','platform-check','toggle-account','remove-account','package-account','extra-account'])assert.ok(!list.includes(`data-action="${action}"`),action+' leaked to list');
 for(const account of data.accounts){await page.click('manage-account',account.id);const html=page.node('#modal-content').innerHTML;assert.ok(html.includes(account.name));assert.match(html,/连接与认证/);assert.match(html,/账号状态/);assert.ok(html.includes('data-action="toggle-account"'));assert.ok(html.includes('data-action="remove-account"'));assert.equal(html.includes('data-action="extra-account"'),false);assert.equal(html.includes('data-action="package-account"'),account.auth_mode!=='openai_api');assert.equal(html.includes('data-action="api-account-settings"'),account.auth_mode==='openai_api');assert.equal(html.includes('data-action="create-fixed-session"'),account.auth_mode==='openai_api');if(account.id==='api-two')assert.match(html,/data-action="create-fixed-session"[^>]*disabled/);if(account.auth_mode==='platform'){assert.match(html,/data-action="platform-check"/);assert.match(html,/data-action="platform-login"/);assert.doesNotMatch(html,/data-action="platform-credential"/);}assert.equal(page.run('accountManagementId'),account.id);await page.click('close');assert.equal(page.run('accountManagementId'),'');}
});
test('账号管理复用原停用与移除确认，不因打开管理而写入',async()=>{
 const writes=[],page=await ui((path,options)=>{writes.push({path,method:options.method});return response({});});page.run('admin=true;state='+JSON.stringify({...snapshot(),accounts:managedAccounts()})+';');await page.click('manage-account','api-one');assert.equal(writes.length,0);await page.click('toggle-account','api-one');assert.match(page.node('#modal-content').innerHTML,/停用并迁移绑定会话/);assert.match(page.node('#modal-content').innerHTML,/data-action="confirm-disable-account"/);assert.equal(writes.length,0);await page.click('manage-account','api-one');await page.click('remove-account','api-one');assert.match(page.node('#modal-content').innerHTML,/历史用量保留/);assert.match(page.node('#modal-content').innerHTML,/data-action="confirm-remove-account"/);assert.equal(writes.length,0);
});
test('检查Key后只更新仍在查看的账号管理，迟到检查不覆盖其他弹窗',async()=>{
 let release;const data={...snapshot(),accounts:managedAccounts()},page=await ui((path,options)=>path.endsWith('/check')?new Promise(resolve=>{release=()=>resolve(response({ready:true}));}):response(data));page.run('admin=true;state='+JSON.stringify(data)+';');await page.click('manage-account','api-one');const checking=page.click('check-account','api-one');await new Promise(setImmediate);await page.click('manage-account','api-two');release();await checking;assert.match(page.node('#modal-content').innerHTML,/合成API Key二/);assert.equal(page.run('accountManagementId'),'api-two');
});

// Foreground cancellation and automatic paged reads exercise separate lifecycles.
test('会话翻页读取中离开并返回会释放遮罩，旧响应不覆盖新查询',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>release=()=>resolve(response({...snapshot(),sessions:[],busy:9}))));page.run('admin=true;state='+JSON.stringify({...snapshot(),sessions:[]})+';tab="sessions";sessionsLoading=true;sessionsPage=2;render();');const pending=page.run('refresh()');page.run('setTab("accounts");setTab("sessions")');assert.equal(page.run('sessionsLoading'),false);assert.equal(page.run('pageRefreshing()'),false);assert.equal(page.run('sessionsPage'),1);release();await pending;assert.equal(page.run('state.busy'),0);assert.equal(page.run('sessionsLoading'),false);
 const next=page.run('refresh()');assert.equal(page.run('pageRefreshing()'),true);release();await next;assert.equal(page.run('state.busy'),9);assert.equal(page.run('pageRefreshing()'),false);
});
test('使用数据Key后台读取不启用前景遮罩，手动读取仍反馈',async()=>{
 let release;const value=pagedSnapshot(),result={rows:[],pagination:{page:1,pageSize:25,total:0,totalPages:1}};const page=await ui(path=>path.startsWith('/api/admin/keys?')?new Promise(resolve=>release=()=>resolve(response(result))):response(value));page.run('admin=true;state='+JSON.stringify(value)+';tab="requests";recordView="usage";keyUsageScope="requests:";render();');const pending=page.run('loadKeyUsage(true)');await new Promise(setImmediate);assert.equal(page.run('keyUsageLoading'),false);assert.equal(page.run('pageRefreshing()'),false);assert.ok(!page.node('#content').innerHTML.includes('aria-busy="true"'));release();await pending;
 const manual=page.run('loadKeyUsage()');assert.equal(page.run('keyUsageLoading'),true);release();await manual;assert.equal(page.run('keyUsageLoading'),false);
});

test('正文类型筛选按需加载目录，同一在途去重并原位更新且失败可重试',async()=>{
 const paths=[];let release,fail=true;const page=await ui(path=>{paths.push(path);return new Promise(resolve=>release=()=>resolve(fail?response({error:{message:'目录暂时失败'}},503):response({types:[{id:'type-a',code:'A',name:'研发'}]})));});prepareRecordingAdmin(page);const select={value:'historical_unknown',innerHTML:''};page.node('#recording-query-form').querySelector=()=>select;page.run('bindRecordingAdmin()');const form=page.node('#recording-query-form'),event={target:{name:'type',tagName:'SELECT'}};assert.deepEqual(paths,[]);select.onfocus(event);form.onpointerdown(event);assert.deepEqual(paths,['/api/admin/member-types']);release();await new Promise(setImmediate);assert.equal(page.run('typeCatalogController'),null);fail=false;form.onpointerdown(event);select.onfocus(event);assert.equal(paths.length,2);release();await new Promise(setImmediate);assert.match(select.innerHTML,/A · 研发/);assert.match(select.innerHTML,/value="historical_unknown" selected/);assert.equal(select.value,'historical_unknown');assert.equal(page.run('recordingAdminData'),null);assert.equal(page.run('recordingAdminStatus'),null);assert.ok(paths.every(path=>path==='/api/admin/member-types'));
});
test('概览已在途类型目录进入正文后只更新筛选，不自动读取正文或覆盖草稿',async()=>{
 let release;const paths=[],page=await ui(path=>{paths.push(path);return new Promise(resolve=>release=()=>resolve(response({types:[{id:'type-a',code:'A',name:'研发'}]})));});prepareRecordingAdmin(page);page.run('tab="overview"');const pending=page.run('loadTypeCatalog()');page.run('tab="requests";recordView="recordings";recordingAdminFilters.q="保留草稿";');const select={value:'type-a',innerHTML:''};page.node('#recording-query-form').querySelector=()=>select;page.run('bindRecordingAdmin()');select.onfocus({target:{name:'type',tagName:'SELECT'}});assert.equal(paths.length,1);release();await pending;assert.match(select.innerHTML,/A · 研发/);assert.equal(page.run('recordingAdminFilters.q'),'保留草稿');assert.deepEqual(paths,['/api/admin/member-types']);
});

test('运行总览保留运行状态与请求趋势，并以USD图替换上游连接',async()=>{
 const data={...snapshot(),usageWindow:{start:Date.UTC(2026,10,1)},daily:[{day:'2026-11-01',requests:7,standard:{total:123.45}}]};
 const page=await ui(()=>response(data));page.run('admin=true;state='+JSON.stringify(data)+';tab="overview";render();');
 const html=page.node('#content').innerHTML;assert.match(html,/最近 7 天请求/);assert.match(html,/处理中 \/ 排队/);assert.match(html,/<span class="chart-label">7<\/span>/);assert.match(html,/最近 7 天消耗|Standard · USD/);assert.doesNotMatch(html,/上游连接/);
});


test('总览宽屏布局仅作用于管理员总览，切页与员工入口恢复默认宽度',async()=>{
 const page=await ui(()=>response(snapshot())),classes=new Map();page.node('.page').classList.toggle=(name,value)=>classes.set(name,value);page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="overview";render()');assert.equal(classes.get('overview-page'),true);page.run('tab="accounts";render()');assert.equal(classes.get('overview-page'),false);page.run('admin=false;tab="playground";render()');assert.equal(classes.get('overview-page'),false);
});
test('页头和接入测试移除多余说明',async()=>{
 const page=await ui(()=>response(snapshot()));const title=page.run('heading("INTERNAL LABEL","标题","")');assert.equal(title,'');assert.equal(page.run('heading("","标题","说明","<button>操作</button>")'),'<div class="page-actions"><button>操作</button></div>');page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="playground";render()');const html=page.node('#content').innerHTML;assert.doesNotMatch(html,/用员工 Key 验证鉴权、订阅调用与额度统计|使用员工 Key 从 Windows、WSL 或其他机器连接网关/);assert.doesNotMatch(html,/不执行代码或访问工作文件|本页会保留当前对话/);
});

test('员工独立读取不等待全局状态，已完成列表不被全局刷新遮罩锁住',async()=>{
 const paths=[];let release;const base=pagedSnapshot();
 const page=await ui(path=>{paths.push(path);if(path.startsWith('/api/admin/state'))return new Promise(resolve=>{release=()=>resolve(response(base));});return response(memberPage());});
 page.run('admin=true;state='+JSON.stringify(base)+';tab="members";');
 const pending=page.run('refresh()');await new Promise(setImmediate);
 assert.ok(paths.some(path=>path.startsWith('/api/admin/members?')));assert.ok(release);
 assert.equal(page.run('membersData.rows.length'),1);assert.equal(page.run('membersLoading'),false);assert.equal(page.run('pageRefreshing()'),true);
 assert.doesNotMatch(page.node('#content').innerHTML, /id="members-results" class="loading-region" aria-busy="true"/);
 release();assert.equal(await pending,true);assert.equal(paths.filter(path=>path.startsWith('/api/admin/members?')).length,1);
});

test('请求明细与汇总先于慢全局状态完成且不重复读取',async()=>{
 const paths=[];let release;const base={...pagedSnapshot(),capabilities:{pagedMembers:true}};
 const page=await ui(path=>{paths.push(path);if(path.startsWith('/api/admin/state'))return new Promise(resolve=>{release=()=>resolve(response(base));});if(path.includes('view=summary'))return response({summary:{requests:0,success:0,active:0,average_ms:0,standard:{}},byModel:[],byMember:[],models:[],members:[]});return response({rows:[],snapshot:'synthetic',pagination:{page:1,pageSize:25,total:0,totalPages:1}});});
 page.run('admin=true;state='+JSON.stringify(base)+';tab="requests";recordView="requests";');
 const pending=page.run('refresh()');await new Promise(setImmediate);
 assert.equal(page.run('requestsLoading'),false);assert.equal(page.run('requestsData.summary.requests'),0);assert.ok(release);
 release();assert.equal(await pending,true);assert.equal(paths.filter(path=>path.includes('view=list')).length,1);assert.equal(paths.filter(path=>path.includes('view=summary')).length,1);
});


test('鉴权成功立即进入工作空间并显示等待反馈，不滞留取消登录卡',async()=>{
 let release;const page=await ui(path=>path==='/api/auth/login'?response({ok:true}):new Promise(resolve=>release=resolve));page.node('#admin-input').value='synthetic';const submit={disabled:false};const pending=page.node('#login-form').onsubmit({preventDefault(){},submitter:submit});await new Promise(setImmediate);
 assert.equal(page.run('admin'),true);assert.equal(page.node('#shell').classList.values.has('hidden'),false);assert.equal(page.node('#login').classList.values.has('hidden'),true);assert.equal(page.run('state'),null);assert.equal(page.node('#content').innerHTML,'');assert.equal(page.node('#page-read-feedback').hidden,true);assert.equal(page.run('workspacePagePending()'),true);assert.equal(page.node('#admin-input').value,'');
 release(response(snapshot()));await pending;assert.equal(submit.disabled,false);assert.match(page.node('#content').innerHTML,/最近 7 天请求/);assert.equal(page.run('tab'),'overview');
});
test('登录成功附带总览时直接使用同份数据，避免重复状态请求',async()=>{
 const initialState={...snapshot(),keys:[],sessions:[],audit:[],view:'overview',peopleLoaded:false,capabilities:{pagedMembers:true}},calls=[];
 const page=await ui((path,options)=>{calls.push({path,body:options?.body});if(path==='/api/auth/login')return response({ok:true,initialState});throw Error('不应重复请求首屏状态');});
 page.node('#admin-input').value='synthetic';await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
 assert.equal(calls.length,1);assert.deepEqual(JSON.parse(calls[0].body),{password:'synthetic'});assert.equal(page.run('admin'),true);assert.equal(page.run('state.view'),'overview');assert.match(page.node('#content').innerHTML,/最近 7 天请求/);
});
test('登录附带不完整或非总览数据时仍按原接口读取，迟到响应不能恢复已退出身份',async()=>{
 for(const initialState of [{view:'overview'},{...snapshot(),view:'accounts',peopleLoaded:false}]){
  const calls=[],page=await ui(path=>{calls.push(path);return response(path==='/api/auth/login'?{ok:true,initialState}:snapshot());});
  await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});assert.equal(calls.filter(path=>path.startsWith('/api/admin/state')).length,1);assert.equal(page.run('admin'),true);
 }
 let release;const page=await ui(()=>new Promise(resolve=>release=resolve));const pending=page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
 page.run('authEpoch++;state=null;showLogin();');release(response({ok:true,initialState:{...snapshot(),view:'overview',peopleLoaded:false}}));await pending;assert.equal(page.run('admin'),false);assert.equal(page.run('state'),null);
});
test('首屏state失败保留shell，明确提示失败并通过原入口重试',async()=>{
 let attempts=0;const page=await ui(path=>path==='/api/auth/login'?response({ok:true}):++attempts===1?response({error:{message:'合成读取失败'}},503):response(snapshot()));await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
 assert.equal(page.run('admin'),true);assert.equal(page.node('#login').classList.values.has('hidden'),true);assert.match(page.node('#content').innerHTML,/工作空间读取失败/);assert.match(page.node('#content').innerHTML,/合成读取失败/);assert.equal(page.run('state'),null);await page.click('retry-workspace');assert.match(page.node('#content').innerHTML,/最近 7 天请求/);assert.equal(page.run('tab'),'overview');assert.equal(attempts,2);
});
test('首屏state的401仍退回登录，迟到登录结果不能覆盖新的认证epoch',async()=>{
 const page=await ui(path=>response(path==='/api/auth/login'?{ok:true}:{error:{message:'请重新登录'}},path==='/api/auth/login'?200:401));await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});assert.equal(page.run('admin'),false);assert.equal(page.node('#shell').classList.values.has('hidden'),true);assert.equal(page.run('state'),null);
 let release;const late=await ui(()=>new Promise(resolve=>release=resolve));const pending=late.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});late.run('authEpoch++;showLogin();');release(response({ok:true}));await pending;assert.equal(late.run('admin'),false);assert.equal(late.node('#shell').classList.values.has('hidden'),true);
});
test('首屏读取中切页保持当前页面，退出后迟到state不能重显shell',async()=>{
 const reads=[];const page=await ui((path,options)=>path==='/api/auth/login'||path==='/api/auth/logout'?response({ok:true}):new Promise(resolve=>reads.push({resolve,signal:options.signal})));const pending=page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});await new Promise(setImmediate);page.run('setTab("accounts")');assert.equal(reads.length,2);assert.equal(reads[0].signal.aborted,true);reads[1].resolve(response(snapshot()));await new Promise(setImmediate);reads[0].resolve(response({...snapshot(),accounts:[{id:'stale-account'}]}));await pending;assert.match(page.node('#content').innerHTML,/账户列表/);assert.equal(page.run('tab'),'accounts');assert.equal(page.run('state.accounts.length'),0);assert.doesNotMatch(page.node('#content').innerHTML,/最近 7 天请求/);
 page.run('state=null');const stale=page.run('refresh()');await page.node('#logout').onclick();reads.at(-1).resolve(response(snapshot()));await stale;assert.equal(page.run('admin'),false);assert.equal(page.run('state'),null);assert.equal(page.node('#shell').classList.values.has('hidden'),true);
});
test('账号异常使用可聚焦摘要，完整错误保留且不再展示重复权益入口',async()=>{
 const value=packageSnapshot();value.capabilities.extraUsage=true;value.balancing.strategy.package_policy.enabled=false;value.accounts[0].last_error='合成错误详情';value.accounts[0].route_block='quota_exhausted';const page=await ui(()=>response({rows:[]}));page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";render()');const html=page.node('#content').innerHTML;assert.match(html,/tabindex="0" title="合成错误详情/);assert.match(html,/>额度已耗尽<\/span>/);assert.doesNotMatch(html,/<th>套餐<\/th>|class="error-line"|自动参考/);await page.click('manage-account','account-a');assert.match(page.node('#modal-content').innerHTML,/合成错误详情/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-action="extra-account"/);
});


test('额度或账号异常直接显示原因，成功刷新后清除提示',async()=>{
 const value=packageSnapshot(),page=await ui(()=>response({}));
 value.balancing.strategy.package_policy.enabled=false;
 page.run('admin=true;state='+JSON.stringify(value));
 for(const [field,label] of [['quota_error','额度刷新失败'],['last_error','最近操作异常']]){
  page.run('state.accounts[0].'+field+"='合成错误'");
  assert.match(page.run('accountIssueBadge(state.accounts[0])'),new RegExp('>'+label+'<'));
  page.run('state.accounts[0].'+field+'=null');
 }
 assert.equal(page.run('accountIssueBadge(state.accounts[0])'),'');
});

test('自动刷新恢复相同数据后清除独立错误提示且保留原页面',async()=>{
 let failed=true;const value=snapshot(),page=await ui(()=>failed?response({error:{message:'合成恢复错误'}},503):response(value));
 page.run('admin=true;state='+JSON.stringify(value)+';tab="overview";render()');
 await page.run('refresh()');assert.equal(page.node('#page-read-feedback').hidden,false);assert.match(page.node('#page-read-feedback').innerHTML,/合成恢复错误/);
 const html=page.node('#content').innerHTML;failed=false;await page.run('refresh(true,"state:overview")');
 assert.equal(page.node('#page-read-feedback').hidden,true);assert.doesNotMatch(page.node('#page-read-feedback').innerHTML,/合成恢复错误|retry-workspace/);assert.equal(page.node('#content').innerHTML,html);assert.equal(page.run('pageReadError'),'');
});
test('首屏持续503时定时刷新保留错误及手动重试，连续失败后仍能成功恢复',async()=>{
 let attempts=0;const page=await ui(path=>path==='/api/auth/login'?response({ok:true}):++attempts<3?response({error:{message:'合成持续503'}},503):response(snapshot()));await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});
 const tick=page.intervals.find(timer=>timer.delay===12000);assert.ok(tick);for(let i=0;i<2;i++){tick.fn();await new Promise(setImmediate);assert.match(page.node('#content').innerHTML,/data-action="retry-workspace"/);assert.doesNotMatch(page.node('#content').innerHTML,/aria-busy="true"/);}assert.equal(attempts,1);
 await page.click('retry-workspace');assert.equal(attempts,2);assert.match(page.node('#content').innerHTML,/data-action="retry-workspace"/);tick.fn();await new Promise(setImmediate);assert.equal(attempts,2);await page.click('retry-workspace');assert.equal(attempts,3);assert.match(page.node('#content').innerHTML,/最近 7 天请求/);assert.equal(page.run('tab'),'overview');
});
test('慢state期间可退出并重新登录，旧登录finally不能解除新鉴权的禁用状态',async()=>{
 let releaseOldState,releaseNewAuth,logins=0,states=0;const page=await ui(path=>{if(path==='/api/auth/login')return ++logins===1?response({ok:true}):new Promise(resolve=>releaseNewAuth=resolve);if(path==='/api/auth/logout')return response({ok:true});return ++states===1?new Promise(resolve=>releaseOldState=resolve):response(snapshot());});const submit={disabled:false};const event=()=>({preventDefault(){},submitter:submit});const first=page.node('#login-form').onsubmit(event());await new Promise(setImmediate);assert.equal(submit.disabled,true);await page.node('#login-cancel').onclick();
 const second=page.node('#login-form').onsubmit(event());assert.equal(submit.disabled,true);releaseOldState(response(snapshot()));await first;assert.equal(submit.disabled,true);assert.equal(page.run('admin'),false);releaseNewAuth(response({ok:true}));await second;assert.equal(submit.disabled,false);assert.equal(page.run('admin'),true);assert.match(page.node('#content').innerHTML,/最近 7 天请求/);assert.equal(page.run('tab'),'overview');
});


test('官方识别冲突仅取预算状态，无其他错误时列表异常摘要与筛选一致且管理明细保留',async()=>{
 for(const enabled of [true,false]){const value=packageSnapshot();value.balancing.strategy.package_policy.enabled=enabled;value.accounts[0].package={...packageBudgetFixture(),recognition:{status:'conflict',capacity_confirmed:false}};value.balancing.weights.accounts[0].package=value.accounts[0].package;const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";accountPoolFilters.issue="1";render()');assert.equal(page.run('packageAccountRows().length'),1);const html=page.node('#content').innerHTML;assert.match(html,/title="官方识别冲突"/);assert.match(html,/>官方识别冲突<\/span>/);await page.click('manage-account','account-a');assert.match(page.node('#modal-content').innerHTML,/官方识别冲突/);}
});
test('未知套餐异常在开启策略时保留摘要，关闭策略后不新增未知套餐异常',async()=>{
 const value=packageSnapshot();value.accounts[0].package={mode:'unknown',eligible:false,reason:'unknown_package'};value.accounts[0].package_selection={mode:'unknown'};value.balancing.weights.accounts[0].package=value.accounts[0].package;const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";accountPoolFilters.issue="1";render()');assert.equal(page.run('packageAccountRows().length'),1);assert.match(page.node('#content').innerHTML,/title="套餐容量待确认"/);await page.click('manage-account','account-a');assert.match(page.node('#modal-content').innerHTML,/未知套餐/);page.run('close();state.balancing.strategy.package_policy.enabled=false;render()');assert.equal(page.run('packageAccountRows().length'),0);assert.doesNotMatch(page.run('accountIssueBadge(state.accounts[0])'),/需检查/);
});

test('单账号只管理本账号，全池权重从全局入口直接配置',async()=>{
 const page=await ui(()=>response({})),value=packageSnapshot();value.capabilities.extraUsage=true;page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";render()');const list=page.node('#content').innerHTML;assert.doesNotMatch(list,/策略与设置|<details class="account-pool-settings"|data-action="extra-global"|data-action="routing-weights"/);assert.match(list,/data-action="account-pool-settings"[^>]*>负载均衡/);await page.click('manage-account','account-a');const management=page.node('#modal-content').innerHTML;assert.doesNotMatch(management,/data-action="routing-weights"/);assert.match(management,/data-action="package-account"/);assert.doesNotMatch(management,/额外额度与重置卡/);assert.doesNotMatch(management,/账号池全局设置|全局负载均衡/);await page.click("account-pool-settings");assert.match(page.node("#modal-content").innerHTML,/负载均衡/);assert.match(page.node("#modal-content").innerHTML,/Codex 账号池权重|均衡规则/);assert.doesNotMatch(management,/额外额度许可|权益与预算/);
});
test('重置卡列表和确认框使用服务端状态，跨池需说明影响范围',async()=>{
 let status='refresh_required',posts=0;
 const state=packageSnapshot();state.capabilities.resetCredits=true;
 const expires_at=Date.now()+60000;
 state.accounts[0].reset_credit={remaining:1,expires_at,status,shared:true};
 const page=await ui((_path,options)=>{
  if(options.method==='POST')posts++;
  return response({account_name:'合成私有账号',pool:'department',shared:true,remaining:1,expires_at,status,
    operation_id:status==='refresh_required'?null:'synthetic-id'});
 });
 page.run('admin=true;state='+JSON.stringify(state));
 assert.match(page.run('accountEntitlementSummary(state.accounts[0])'),/库存需刷新/);
 assert.doesNotMatch(page.run('accountEntitlementSummary(state.accounts[0])'),/使用一张/);
 await page.run('openResetCredit("account-a")');
 assert.match(page.node('#modal-content').innerHTML,/库存需刷新/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/type="submit"/);
 status='redeemable';
 page.run("state.accounts[0].reset_credit.status='redeemable'");
 const quantity=page.run("accountEntitlementSummary(state.accounts[0],'reset')");
 assert.match(quantity,/class="badge reset-card-count"[^>]*data-action="account-reset-credit"[^>]*>1 张<\/button>/);
 assert.equal((quantity.match(/>1 张</g)||[]).length,1);
 assert.doesNotMatch(quantity,/>使用一张<\/button>/);
 page.run("state.accounts[0].reset_credit.remaining=0;state.accounts[0].reset_credit.status='unavailable'");
 const empty=page.run("accountEntitlementSummary(state.accounts[0],'reset')");
 assert.match(empty,/<span class="badge warn">0 张<\/span>/);assert.doesNotMatch(empty,/<button/);
 await page.run('openResetCredit("account-a")');
 assert.match(page.node('#modal-content').innerHTML,/部门自有池/);
 assert.match(page.node('#modal-content').innerHTML,/跨池共享.*其他池/);
 assert.match(page.node('#modal-content').innerHTML,/type="submit">使用一张/);
 status='pending';
 await page.run('openResetCredit("account-a")');
 assert.match(page.node('#modal-content').innerHTML,/type="submit">继续核实/);
 assert.equal(posts,0);
});
test('重置卡只显示官方真实数量，不采用人工库存、卡详情长度或未知值推断',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(packageSnapshot()));assert.match(page.run('extraObserved({entitlements:{reset_cards:{remaining:0,cards:[{title:"合成卡",status:"redeemed"}]}}})'),/0 张/);assert.match(page.run('extraObserved({entitlements:{reset_cards:{remaining:3}}})'),/3 张/);const unknown=page.run('extraObserved({entitlements:{reset_cards:{remaining:null,cards:[{title:"合成卡",status:"available"}]}}})');assert.match(unknown,/官方未提供数量/);assert.doesNotMatch(unknown,/1 张|data-action=".*(?:redeem|reset-card)/);assert.doesNotMatch(unknown,/暂无直接兑换接口/);
});
test('额度详情仅展示与刷新官方观测，不读取全局许可或覆盖率、不提供预算与人工登记',async()=>{
 const calls=[],page=await ui((path,options)=>{calls.push({path,method:options.method});return response(path.includes('/records')?{items:[],has_more:false}:{snapshot:{reset_cards:{remaining:999}},manual_record:{reset_cards:{remaining:777}},configuration:{mode:'deny',budget:{limit_atoms:'1'}}});}),value=packageSnapshot();value.capabilities.extraUsage=true;value.accounts[0].quota_json=JSON.stringify({entitlements:{checked:Date.now(),reset_cards:{remaining:4},credits:{balance:'25'}}});page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts"');await page.click('extra-account','account-a');const html=page.node('#extra-content').innerHTML;assert.match(html,/4 张/);assert.match(html,/25\.00（官方来源单位）/);assert.doesNotMatch(html,/直接设置正权重/);assert.match(html,/data-action="extra-refresh"/);assert.doesNotMatch(html,/999|777|extra-config-form|extra-manual-form|extra-card-form|全局许可|一次授权预算|保存许可|人工登记权益/);assert.equal(calls.length,2);assert.ok(calls.every(call=>call.method==='GET'&&call.path.startsWith('/api/admin/accounts/account-a/extra-usage')));
});


test('单账号不显示全池权重，混合账号池全局订阅权重只包含Codex',async()=>{
 const page=await ui(()=>response({})),value=packageSnapshot();value.accounts.push({...value.accounts[0],id:'claude-a',name:'合成Claude',kind:'claude'});page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts"');await page.click('manage-account','claude-a');assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-action="routing-weights"/);await page.click('manage-account','account-a');assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-action="routing-weights"/);await page.click('account-pool-settings');assert.match(page.node('#modal-content').innerHTML,/Codex 账号池权重/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/合成Claude/);page.run('state.accounts=state.accounts.filter(a=>a.kind==="claude")');await page.click('manage-account','claude-a');assert.doesNotMatch(page.node('#modal-content').innerHTML,/data-action="routing-weights"/);
});


test('公司池列表独立读取订阅与 API 的实际路由权重，拒收过期作用域响应',async()=>{
 const metadata=accountMetadataSnapshot();metadata.capabilities.companyPool=true;
 metadata.accounts.push({...metadata.accounts[0],id:'key-two',auth_mode:'openai_api',api_weight:100,api_effective_weight:50});
 const weights=[],fees=[];
 const page=await ui((path,options)=>{
  assert.equal(options.headers['X-Harbor-Department'],'global');
  if(path==='/api/admin/company-pool/balancing/explanation')return new Promise(resolve=>weights.push(resolve));
  if(path==='/api/admin/state?view=accounts&people=none')return new Promise(resolve=>fees.push(resolve));
  throw Error('unexpected '+path);
 });
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify(metadata)+';tab="accounts"');
 const read=page.run('loadAccountDetails()');
 const renderWeights=()=>page.run('state.accounts.map(accountWeightSummary).join(",")');
 assert.equal(renderWeights(),'暂未获取,50.00%');
 weights.shift()(response({mode:'api_mixed',accounts:[{id:metadata.accounts[0].id,effective:0},{id:'key-two',manualApi:true,effective:12.5}]}));
 await new Promise(setImmediate);assert.equal(renderWeights(),'0.00%,50.00%');
 fees.shift()(response({error:{message:'synthetic timeout'}},503));await read;
 page.run('stopAccountDetails()');const retry=page.run('loadAccountDetails()');
 weights.shift()(response({error:{message:'synthetic timeout'}},503));
 fees.shift()(response(accountDetailSnapshot(metadata)));await retry;
 assert.equal(renderWeights(),'0.00%,50.00%');
 page.run('stopAccountDetails()');const stale=page.run('loadAccountDetails()');page.run('departmentView="department-other"');
 weights.shift()(response({accounts:[{id:'key-two',effective:77}]}));fees.shift()(response(accountDetailSnapshot(metadata)));await stale;
 assert.equal(page.run('state.companyWeights.accounts[1].effective'),12.5);
});

test('一键换算沿用团队和模型筛选并限制公司视图',async()=>{
 const path='/api/admin/pricing/cny-estimate',calls=[];
 const value={...snapshot(),capabilities:{companyPool:true}};
 const data={long_context:{from:'2026-12-11',input_threshold:272000,models:['gpt-6.2-sol']},long_context_count:2,long_context_usd:13.24,platform:'openai',group:'AiWeLink 标准 2×',total_cny:'3.648',tokens:4000000,official_usd:'36.48',official_cny:243.6864,usd_cny:6.68,group_multiplier:2,credits_per_yuan:20,supplement_tokens:0,teams:[{id:'team',name:'合成团队'}],members:[{id:'person',name:'合成员工'}],by_day:[{date:'2026-12-11',known_cny:'3.644',pending:1},{date:'2026-12-10',known_cny:'0.004',pending:0}],by_member:[{member_name:'合成员工',known_cny:'3.648',pending:1}],rates:[{model:'gpt-6.2-sol',input:'2.00',cached:'0.10',output:'10.00'}],
  rows:[{model:'gpt-6.2-sol',known_cny:'3.648',long_context_count:2,long_context_usd:13.24,priced:1,pending:1}]};
 const page=await ui(url=>{if(url.startsWith(path)){calls.push(url);return response(data);}return response(value);});
 page.run('admin=true;managementIdentity={role:"department_admin",department_id:"team"};departmentView="team";state='+JSON.stringify(value));
 await page.click('cny-estimate');assert.deepEqual(calls,[]);
 page.run('managementIdentity={role:"super_admin",company_management:true};departmentView="global";requestsFilters={team:"team",model:"gpt-6.2-sol"}');
 await page.click('cny-estimate');
 assert.match(page.node('#modal-content').innerHTML,/平台成本换算[\s\S]*估算成本[\s\S]*¥3\.65/);
 assert.match(page.node('#modal-content').innerHTML,/¥3\.64[\s\S]*¥0\.00/);
 assert.match(page.node('#modal-content').innerHTML,/class="cny-total"[\s\S]*估算成本[\s\S]*官方 USD × 2 ÷ 20[\s\S]*官方计价[\s\S]*\$36\.48[\s\S]*¥243\.69 · 实际汇率 6\.68[\s\S]*总 Token[\s\S]*4,000,000/);
 assert.match(page.node('#modal-content').innerHTML,/仅含能归属到员工的用量/);
 assert.match(page.node('#modal-content').innerHTML,/每充值 1 元到账 20 个计费单位/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/第三方汇率|价目表估算/);
 page.node('#cny-start').value='2026-12-11';page.node('#cny-end').value='2026-12-11';
 await page.node('#cny-calculate').onclick();
 assert.match(page.node('#modal-content').innerHTML,/官方计价已含长上下文加价 <b>\$13\.24<\/b> · 2 笔/);
 assert.match(page.node('#modal-content').innerHTML,/272,000 Token/);
 await page.node('#cny-by-model').onclick();
 assert.match(page.node('#modal-content').innerHTML,/费用明细[\s\S]*gpt-6\.2-sol[\s\S]*¥3\.65/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/待核对/);
 const query=new URL(calls[0],'http://example.test').searchParams;
 assert.equal(query.get('team'),'team');assert.equal(query.get('model'),'gpt-6.2-sol');
 assert.match(query.get('start'),/^\d{4}-\d{2}-\d{2}$/);
 await page.node('#cny-by-member').onclick();
 assert.match(page.node('#modal-content').innerHTML,/费用明细[\s\S]*合成员工[\s\S]*¥3\.65/);
 assert.equal(calls.length,2);
 page.run('requestsData=null;requestsResolvedQuery="";requestsPendingQuery=""');
 const toolbar=page.run('requestsSection()');
 assert.match(toolbar,/class="request-statistics-toolbar"[\s\S]*data-action="cny-estimate"[^>]*>一键换算<\/button><\/div>/);

});

test('Claude 在公司池和部门池都能进入共用的负载均衡设置，按池保存开关和额度',async()=>{
 for(const company of [false,true])for(const enabled of [['claude'],['claude','gemini'],['claude','openai']]){
  const value=accountDetailSnapshot(accountMetadataSnapshot()),calls=[];
  Object.assign(value,{enabledPlatforms:enabled,capabilities:{...value.capabilities,companyPool:true,accountProviderGroups:true,externalApi:true,geminiSubscription:enabled.includes('gemini')}});
  Object.assign(value.accounts[0],{name:'ExampleClaude',auth_mode:'openai_api',provider_family:'claude',access_method:'external_api',department_id:company?'department-company-pool':'team'});
  const path=(company?'/api/admin/company-pool':'/api/admin')+'/balancing/api-keys';
  const page=await ui((url,opt)=>{
   if(!url.endsWith('/balancing/api-keys'))return response(value);
   calls.push([url,opt.method,opt.body&&JSON.parse(opt.body)]);
   if(opt.method==='PATCH')return response({version:8});
   return response({configuration:{enabled:false,version:7},budgets_available:true,accounts:[{id:'c',name:'ExampleClaude',spent_usd:'0',reserved_usd:'0'}]});
  });
  page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";accountPoolFilters.list="claude";'+(company?"managementIdentity={role:'super_admin',company_management:true};departmentView='global';":"managementIdentity={role:'department_admin',department_id:'team'};departmentView='team';"));
  const html=page.run('packagePoolSection()');
  assert.match(html,/ExampleClaude/);
  assert.match(html,/data-action="pool-key-settings"[^>]*>负载均衡/);
  assert.doesNotMatch(html,/API Key 分流/);
  await page.click('pool-key-settings');
  assert.match(page.node('#pool-key-controls').innerHTML,/ExampleClaude/);
  const toggle=page.node('#pool-key-enabled');toggle.checked=true;await toggle.onchange();
  const limit=page.node('#pool-key-limit-0');limit.value='25';limit.reportValidity=()=>true;
  await page.node('#pool-key-budget-save').onclick();
  assert.deepEqual(calls.map(row=>row[0]),[path,path,path,path]);
  assert.deepEqual(calls[1].slice(1),['PATCH',{enabled:true,expected_version:7}]);
  assert.deepEqual(calls[2][2],{enabled:true,limits:{c:'25'},reset:[],expected_version:8});
  page.run("state.enabledPlatforms=['openai'];packagePoolSection()");
  await page.click('pool-key-settings');
  assert.equal(calls.length,4);
 }
});

test('公司池负载均衡直接切换 Key 并保留 USD 上限',async()=>{
 const value={...snapshot(),capabilities:{companyPool:true,accountProviderGroups:true}},writes=[];
 const base='/api/admin/company-pool/balancing',path=base+'/api-keys';
 const data={configuration:{enabled:false,weights:{},version:3},budgets_available:true,
  accounts:[{id:'key-one',name:'合成公司 Key',enabled:1,state:'ready',limit_usd:null,spent_usd:'0',reserved_usd:'0'}]};
 const page=await ui((url,opt)=>{
  if(url===base+'/explanation')return response({nightly:true,transfers:{times:['10:00'],version:1},manualExpiresAt:null,configuration:{mode:'auto',version:1,weights:{}},accounts:[]});
  if(url===path&&opt.method==='PATCH'){writes.push(JSON.parse(opt.body));return response({version:4});}
  return response(url===path?data:value);
 });
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify(value)+';tab="accounts";');
 assert.doesNotMatch(page.run('accountPoolActions()'),/API Key 分流/);
 await page.click('company-pool-weights');
 assert.match(page.node('#pool-key-controls').innerHTML,/对新受理的请求生效，已排队的请求仍可能使用原 Key/);
 const toggle=page.node('#pool-key-enabled');toggle.checked=true;await toggle.onchange();
 assert.deepEqual(writes[0],{enabled:true,expected_version:3});
 assert.match(page.node('#pool-key-controls').innerHTML,/<details[\s\S]+每把 Key 的额度/);
 assert.doesNotMatch(page.node('#pool-key-controls').innerHTML,/分流比例/);
 const limit=page.node('#pool-key-limit-0');limit.value='100';limit.reportValidity=()=>true;
 await page.node('#pool-key-budget-save').onclick();
 assert.deepEqual(writes[1],{enabled:true,limits:{'key-one':'100'},reset:[],expected_version:4});
});

test('公司池负载均衡在同页切换自动时点与手动权重，一次保存当前模式',async()=>{
 const value={...snapshot(),capabilities:{companyPool:true}},writes=[];
 const base='/api/admin/company-pool/balancing';
 let config={nightly:true,transfers:{times:['10:00'],version:3},manualExpiresAt:null,
  configuration:{mode:'auto',version:4,weights:{}},accounts:[{id:'a',name:'公司 A',automatic:80},{id:'b',name:'公司 B',automatic:20},{id:'api',name:'API',manualApi:true}]};
 const page=await ui((path,opt)=>{
  if(path===base+'/explanation')return response(config);
  if(path===base&&opt.method==='PATCH'){writes.push(JSON.parse(opt.body));return response({});}
  return response(value);
 });
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify(value)+';tab="accounts";');
 assert.match(page.run('accountPoolActions()'),/>负载均衡</);
 const open=()=>page.click('company-pool-weights');
 const submit=async(fields)=>{useSyntheticForm(page,fields);await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});};
 await open();
 const html=page.node('#modal-content').innerHTML;
 assert.doesNotMatch(html,/订阅权重|均衡规则|保存时点|weight_api/);
 assert.equal((html.match(/type="submit"/g)||[]).length,1);
 const mode=page.node('#company-balance-mode'),manual=page.node('#company-manual-weights');
 assert.equal(manual.disabled,true);
 mode.value='false';mode.onchange();
 assert.equal(manual.hidden,false);assert.equal(manual.disabled,false);
 assert.equal(page.node('#company-balance-schedule').hidden,true);
 await submit({nightly:'false',weight_a:'10',weight_b:'20'});assert.equal(writes.length,0);
 await submit({nightly:'false',weight_a:'25',weight_b:'75'});
 assert.deepEqual(writes.pop(),{nightly:false,weightEdit:{mode:'manual',weights:{a:25,b:75},expected_version:4}});
 config={...config,nightly:false,configuration:{mode:'manual',weights:{a:25,b:75},version:5}};
 await open();assert.equal(manual.hidden,false);
 mode.value='true';mode.onchange();
 page.node('#balancing-transfer-times').value='10:00，15:00';
 await submit({nightly:'true'});
 assert.deepEqual(writes.pop(),{nightly:true,schedule:{times:['10:00','15:00'],expected_version:3},weightEdit:{mode:'auto',expected_version:5}});
 page.run('departmentView="department-test"');assert.doesNotMatch(page.run('accountPoolActions()'),/company-pool-weights/);
});

test('最后一个自有账号停用和移除前显示已授权额度来源',async()=>{
 const value={...snapshot(),company_pool_policy:{legacy:false},accounts:[
  {id:'last-private',name:'最后一个自有账号',kind:'codex',enabled:1},
 ],keys:[],sessions:[]},calls=[];
 let shared=false;
 const page=await ui((path,options)=>{
  calls.push({path,method:options.method});
  if(path.endsWith('/removal-preview'))return response({configured:true,company:shared?50:0,department:shared?50:100,
   availability_after:{company:{ready:1},department:{ready:0}}});
  return response(value);
 });
 page.run('admin=true;managementIdentity={role:"department_admin"};departmentView="department-test";state='+JSON.stringify(value)+';tab="accounts";');
 await page.click('toggle-account','last-private');
 let dialog=page.node('#modal-content').innerHTML;
 assert.match(dialog,/公司池 0% · 部门池 100%/);
 assert.match(dialog,/请先调整池占比/);
 assert.match(dialog,/确认停用/);
 shared=true;
 await page.click('remove-account','last-private');
 dialog=page.node('#modal-content').innerHTML;
 assert.match(dialog,/公司池 50% · 部门池 50%/);
 assert.match(dialog,/后续请求可以使用公司池中的合格账号/);
 assert.match(dialog,/确认移除/);
 assert.deepEqual(calls.map(({path,method})=>[path,method]),Array(2).fill(['/api/admin/accounts/last-private/removal-preview','GET']));
});

test('返回请求明细保留筛选页码与快照，主动刷新重新开始',async()=>{
 const paths=[];
 const page=await ui(path=>{const q=new URL(path,'http://localhost').searchParams;paths.push(q);return response({rows:[],snapshot:q.get('snapshot')||'fresh',pagination:{page:Number(q.get('page')),pageSize:50,total:150,totalPages:3,nextCursor:'next'},summary:{requests:0,success:0,standard:{},average_ms:0},models:[],members:[],byModel:[],byMember:[]});});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),sessions:[],keys:[]})+';tab="accounts";recordView="requests";requestsFilters={member:"member-one",model:"model-one",status:"success",device:"",page:2,pageSize:50};requestsPageSnapshot="fixed";requestsCursors=new Map([[1,""],[2,"page-two"]]);setTab("requests");');await new Promise(setImmediate);
 for(const [key,value] of Object.entries({page:'2',page_size:'50',member:'member-one',model:'model-one',status:'success',snapshot:'fixed',cursor:'page-two'}))assert.equal(paths.at(-1).get(key),value);
 await page.click('record-view','usage');await page.click('record-view','requests');assert.equal(paths.at(-1).get('page'),'2');assert.equal(paths.at(-1).get('snapshot'),'fixed');assert.equal(paths.at(-1).get('cursor'),'page-two');
 await page.click('requests-reload');assert.equal(paths.at(-1).get('page'),'1');assert.equal(paths.at(-1).has('snapshot'),false);assert.equal(paths.at(-1).has('cursor'),false);assert.equal(paths.at(-1).get('member'),'member-one');
});


test('请求详情区分请求参数与费用口径，列表不另行读取正文',async()=>{
 let reads=0;const page=await ui(()=>{reads++;return response({});});const row={id:'metadata',started:1,ended:2,status:'ok',source_channel:'responses',effort:'high',service_tier:'auto',upstream_request_id:'req_synthetic',recording_state:'partial'};
 const detail=page.run('phaseDetail('+JSON.stringify(row)+')');assert.match(detail,/上游请求编号：req_synthetic/);assert.match(detail,/接口通道：responses/);assert.match(detail,/请求推理强度：high/);assert.match(detail,/请求服务档位：auto/);assert.doesNotMatch(detail,/实际.*档位/);
 const trace=page.run('phaseDetail('+JSON.stringify({...row,consumption_attempts:[
  {consumption_pool:'department',source:'api',state:'rejected'},
  {consumption_pool:'company',source:'subscription',state:'completed',account_id:'<company-id>'},
 ]})+')');
 assert.match(trace,/派发记录/);
 assert.match(trace,/部门池<\/td><td>官方 API<\/td><td>上游拒绝/);
 assert.match(trace,/公司池<small class="mono">&lt;company-id&gt;<\/small><\/td><td>订阅<\/td><td>已完成/);
 assert.match(page.run('requestTable('+JSON.stringify([row])+')'),/部分缺失/);assert.equal(reads,0);
 for(const [state,label] of Object.entries({complete:'采集完成',pending:'采集中',disabled:'未启用正文采集',historical:'历史记录未保存正文',expired:'正文已过保留期',truncated:'已截断'}))assert.ok(page.run('requestTable('+JSON.stringify([{...row,recording_state:state}])+')').includes(label));
 const old=page.run('phaseDetail({id:"old",started:1})');assert.match(old,/上游请求编号：未记录/);assert.match(old,/请求推理强度：未记录/);assert.match(old,/请求服务档位：未记录/);
 const escaped=page.run('phaseDetail('+JSON.stringify({...row,effort:'<high>',service_tier:'<tier>',source_channel:'<channel>'})+')');assert.match(escaped,/&lt;high&gt;/);assert.match(escaped,/&lt;tier&gt;/);assert.match(escaped,/&lt;channel&gt;/);
});

test('请求列表展示已返回的输入摘要并转义，缺失和过期不伪造正文',async()=>{
 let reads=0;const page=await ui(()=>{reads++;return response({});});
 const row={id:'preview',started:1,ended:2,status:'ok',input_preview:'<img src=x onerror="bad()">输入',input_preview_state:'uncertain'};
 const html=page.run('requestTable('+JSON.stringify([row])+')');assert.match(html,/request-input-preview/);assert.match(html,/&lt;img/);assert.doesNotMatch(html,/<img/);assert.match(html,/本轮识别不确定/);assert.equal(reads,0);
 for(const [state,label] of Object.entries({unavailable:'无输入摘要',expired:'摘要已过期',unreadable:'摘要暂不可读'}))assert.ok(page.run('requestPreview('+JSON.stringify({...row,input_preview:null,input_preview_state:state})+')').includes(label));
 assert.equal(page.run('requestPreview({})'),'');assert.equal(reads,0);
});

test('账号专用视图保留账号与精确费用，切页重新取对应状态而不显示虚假总览',async()=>{
 const paths=[],pending=[];
 const base={...pagedSnapshot(),view:'overview',capabilities:{pagedMembers:true,accountStateView:true},accounts:[],daily:[],totals:{requests:17,success:16}};
 const account={id:'synthetic-account',name:'合成轻视图账号',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',standard:{state:'priced',total:12.34,total_exact:'12.34',requests:3,known:3,unpriced:0,unmetered:0}};
 const accounts={view:'accounts',peopleLoaded:false,accounts:[account],capabilities:base.capabilities,usageWindow:{start:1,end:2},balancing:{settings:{},weights:{accounts:[]}}};
 const page=await ui(path=>{paths.push(path);if(path.startsWith('/api/admin/state'))return new Promise(resolve=>pending.push(()=>resolve(response(path.includes('view=accounts')?accounts:base))));return response({});});
 page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";render();globalThis.previousContent=document.querySelector("#content").innerHTML;setTab("accounts")');
 assert.ok(paths.includes('/api/admin/state?people=none&view=accounts'));
 assert.notEqual(page.node('#content').innerHTML,page.run('previousContent'));assert.match(page.node('#content').innerHTML,/page-loading-placeholder/);assert.doesNotMatch(page.node('#content').innerHTML,/overview-controls|loading-mask/);
 pending.shift()();await new Promise(setImmediate);
 assert.equal(page.run('state.view'),'accounts');assert.match(page.node('#content').innerHTML,/合成轻视图账号/);assert.match(page.node('#content').innerHTML,/\$12\.34/);
 assert.equal(page.run('Object.hasOwn(state,"totals")'),false);
 page.run('setTab("overview")');assert.ok(paths.at(-1).includes('view=overview'));assert.doesNotMatch(page.node('#content').innerHTML,/合成轻视图账号/);assert.match(page.node('#content').innerHTML,/page-loading-placeholder/);
 pending.shift()();await new Promise(setImmediate);assert.equal(page.run('state.view'),'overview');assert.match(page.node('#content').innerHTML,/17/);
});

test('账号视图迟到响应不能覆盖切回后的总览，刷新失败保留已有账号金额',async()=>{
 const capability={pagedMembers:true,accountStateView:true},base={...pagedSnapshot(),view:'overview',capabilities:capability,accounts:[],daily:[],totals:{requests:17,success:16}};
 const accountView={view:'accounts',accounts:[{id:'synthetic-account',name:'合成保留账号',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',standard:{total:12.34}}],capabilities:capability,balancing:{weights:{accounts:[]}}};
 let release,fail=false;const paths=[];const page=await ui(path=>{paths.push(path);if(!path.startsWith('/api/admin/state'))return response({});if(fail)return response({error:{message:'合成暂时不可用'}},503);return new Promise(resolve=>{const finish=()=>resolve(response(path.includes('view=accounts')?accountView:base));if(path.includes('view=accounts'))release=finish;else finish();});});
 page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";render();globalThis.previousContent=document.querySelector("#content").innerHTML;setTab("accounts")');page.run('setTab("overview")');release();await new Promise(setImmediate);assert.equal(page.run('state.view'),'overview');assert.doesNotMatch(page.node('#content').innerHTML,/合成保留账号/);
 page.run('state='+JSON.stringify(accountView)+';tab="accounts";render()');fail=true;await page.run('refresh()');assert.equal(page.run('state.accounts[0].standard.total'),12.34);assert.match(page.node('#content').innerHTML,/\$12\.34/);assert.match(page.node('#page-read-feedback').innerHTML,/合成暂时不可用/);assert.equal(page.node('#toast').textContent,'');
});

test('旧后端无账号视图能力时仍请求原完整状态',async()=>{
 const paths=[],base={...pagedSnapshot(),accounts:[],daily:[]},page=await ui(path=>{paths.push(path);return response(base);});page.run('admin=true;state='+JSON.stringify(base)+';tab="accounts"');await page.run('refresh()');assert.ok(paths.some(path=>path.startsWith('/api/admin/state?people=none')));assert.ok(!paths.some(path=>path.includes('view=accounts')));
});

test('账号轻视图返回请求第2页保留snapshot和cursor，主动刷新才清分页',async()=>{
 const paths=[],capabilities={pagedMembers:true,accountStateView:true},light={...pagedSnapshot(),view:'overview',capabilities,accounts:[],daily:[],totals:{requests:0,success:0}};
 const page=await ui(path=>{if(path.startsWith('/api/admin/state'))return response(light);const q=new URL(path,'http://localhost').searchParams;paths.push(q);return response({rows:[],snapshot:q.get('snapshot')||'fresh',pagination:{page:Number(q.get('page')),pageSize:50,total:150,totalPages:3,nextCursor:'next'},summary:{requests:0,success:0,standard:{},average_ms:0},models:[],members:[],byModel:[],byMember:[]});});
 page.run('admin=true;state='+JSON.stringify({view:'accounts',accounts:[],capabilities})+';tab="accounts";recordView="requests";requestsFilters={member:"member-one",model:"model-one",status:"success",device:"",page:2,pageSize:50};requestsPageSnapshot="fixed";requestsCursors=new Map([[1,""],[2,"page-two"]]);setTab("requests");');await new Promise(setImmediate);
 assert.equal(page.run('state.view'),'overview');
 for(const q of paths)for(const [key,value] of Object.entries({page:'2',page_size:'50',member:'member-one',model:'model-one',status:'success',snapshot:'fixed',cursor:'page-two'}))assert.equal(q.get(key),value);
 assert.ok(paths.length>0);
 await page.run('refresh()');assert.equal(paths.at(-1).get('page'),'1');assert.equal(paths.at(-1).has('snapshot'),false);assert.equal(paths.at(-1).has('cursor'),false);
});

const enableContextUi=page=>page.run('state.capabilities.recordingContext=true;state.capabilities.recordingContextSearch=true;');
const contextPage=(patch={})=>({state:'complete',components:1,expiresAt:Date.now()+3600000,parts:[{component:1,part:1,parts:1,objectId:'synthetic-context',kind:'history',text:JSON.stringify({text:'<img src=x onerror=alert(1)>上下文'})}],next:{component:1,part:1},hasMore:false,...patch});
test('上下文入口由能力声明控制，默认不读取，查询不发送前端source字段',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);return response(recordingSearchPage({items:[{request_id:'request-context',object_id:'object',association:'shared_context',context_kind:'history',snippet:'上下文命中',expires_at:Date.now()+10000}]}));});prepareRecordingAdmin(page);page.run('render()');assert.ok(!page.node('#content').innerHTML.includes('name="source"'));enableContextUi(page);page.run('render()');assert.ok(page.node('#content').innerHTML.includes('上下文与指令'));assert.deepEqual(paths,[]);
 page.run('recordingAdminFilters.source="context";recordingAdminFilters.q="上下文";');await page.run('loadRecordingAdminQuery(true)');assert.ok(paths[0].startsWith('/api/admin/recordings/context/search?'));assert.equal(new URL(paths[0],'http://localhost').searchParams.has('source'),false);assert.match(page.node('#content').innerHTML,/查看上下文/);
 page.run('openRecordingSession("session-from-context")');assert.equal(page.run('recordingAdminFilters.source'),'current');assert.equal(paths.length,1);
});
test('上下文分块分页可按顺序拼接并转义，自动刷新不读取上下文',async()=>{
 const text=JSON.stringify({text:'中文<script>不得执行</script>'}),calls=[],page=await ui(path=>{calls.push(path);return response(calls.length===1?contextPage({parts:[{component:1,part:1,parts:2,objectId:'o',kind:'history',text:text.slice(0,10)}],next:{component:1,part:1},hasMore:true}):contextPage({parts:[{component:1,part:2,parts:2,objectId:'o',kind:'history',text:text.slice(10)}],next:{component:1,part:2}}));});prepareRecordingAdmin(page);enableContextUi(page);
 await page.run('showRecordingDocument({request_id:"request-context",association:"shared_context",started:1})');assert.match(page.node('#recording-document-content').innerHTML,/分段未读完/);await page.click('recording-document-more');assert.equal(page.run('recordingDocumentView.items.length'),1);assert.match(page.node('#recording-document-content').innerHTML,/&lt;script&gt;/);assert.ok(!page.node('#recording-document-content').innerHTML.includes('<script>'));assert.equal(new URL(calls[1],'http://localhost').searchParams.get('after_part'),'1');
 for(const timer of page.intervals)timer.fn();await new Promise(setImmediate);assert.equal(calls.length,2);
});
test('上下文页异常不污染已加载前缀，关闭弹窗后迟到结果不写回',async()=>{
 const prefix='{"text":"前缀',page=await ui(()=>response(contextPage({parts:[{component:1,part:1,parts:2,objectId:'o',kind:'history',text:prefix}],hasMore:true})));prepareRecordingAdmin(page);enableContextUi(page);await page.run('showRecordingDocument({request_id:"context-request",association:"shared_context"})');await page.click('recording-document-more');assert.equal(page.run('recordingDocumentView.items[0].text'),prefix);assert.match(page.node('#recording-document-content').innerHTML,/不连续/);
 let release;const late=await ui(()=>new Promise(resolve=>release=()=>resolve(response(contextPage()))));prepareRecordingAdmin(late);enableContextUi(late);const pending=late.run('showRecordingDocument({request_id:"late",association:"shared_context"})');await new Promise(setImmediate);await late.click('close');release();await pending;assert.equal(late.run('recordingDocumentView'),null);
});
test('本轮与上下文按需切换，过期后立即清除内容且不自动重读',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);return response(path.includes('/context?')?contextPage():recordingDocumentPage());});prepareRecordingAdmin(page);enableContextUi(page);await page.run('showRecordingDocument({id:"request-one"})');assert.equal(calls.length,1);assert.ok(!calls[0].includes('/context?'));await page.click('recording-document-source','context');assert.equal(calls.length,2);assert.match(calls[1],/\/requests\/request-one\/context\?/);assert.match(page.node('#recording-document-content').innerHTML,/历史消息/);
 page.run('recordingDocumentView.expires=Date.now()-1;renderRecordingDocument(recordingDocumentView)');assert.equal(page.run('recordingDocumentView.items.length'),0);assert.match(page.node('#recording-document-content').innerHTML,/已过期/);assert.ok(!page.node('#recording-document-content').innerHTML.includes('onerror'));
 await page.click('recording-document-source','current');assert.equal(calls.length,3);assert.ok(!calls[2].includes('/context?'));
});
test('上下文组件数量缺失不能显示为已完整加载，空关键词不发起请求',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);return response(contextPage({components:2}));});prepareRecordingAdmin(page);enableContextUi(page);page.run('recordingAdminFilters.source="context";recordingAdminFilters.session="session";');await page.run('loadRecordingAdminQuery(true)');assert.deepEqual(paths,[]);assert.match(page.node('#content').innerHTML,/上下文检索请输入关键词/);
 await page.run('showRecordingDocument({request_id:"request",association:"shared_context"})');assert.equal(page.run('recordingDocumentView.items.length'),0);assert.match(page.node('#recording-document-content').innerHTML,/组件数量不完整/);assert.ok(!page.node('#recording-document-content').innerHTML.includes('已加载 1／2'));
});


test('账号列表直接显示官方额外额度及重置卡，零值和未知不互相混淆',async()=>{
 const page=await ui(()=>response({})),value=packageSnapshot();value.accounts[0].quota_json=JSON.stringify({entitlements:{checked:Date.now(),credits:{balance:'25'},reset_cards:{remaining:4}}});page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";render()');const list=page.node('#content').innerHTML;assert.match(list,/<th>账户<\/th><th>状态<\/th>.*<th>额外额度<\/th><th>重置卡<\/th>/);assert.match(list,/data-label="额外额度"><div[^>]*><strong>25\.00<\/strong>/);assert.match(list,/data-label="重置卡"><div[^>]*><span class="badge">4 张<\/span>/);await page.click('manage-account','account-a');assert.doesNotMatch(page.node('#modal-content').innerHTML,/重置卡 4 张|额外额度 <strong>|额度与调度明细/);
 for(const [quota,expected] of [[{credits:{balance:'0'},reset_cards:{remaining:0}},/>0 张</],[{reset_cards:{remaining:null,cards:[{status:'available'}]}},/官方未提供数量/]]){page.run('state.accounts[0].quota_json='+JSON.stringify(JSON.stringify({entitlements:quota})));const summary=page.run('accountEntitlementSummary(state.accounts[0])');assert.match(summary,expected);if(quota.credits)assert.match(page.run(`accountEntitlementSummary(state.accounts[0],'credits')`),/<strong>0\.00<\/strong>/);else assert.doesNotMatch(summary,/1 张/);}
 page.run('state.accounts[0].auth_mode="openai_api"');assert.match(page.run('accountEntitlementSummary(state.accounts[0])'),/不适用/);
});


test('重置结果未知时不沿用过期的官方库存快照',async()=>{
 const page=await ui(()=>response({})),value=packageSnapshot();
 value.capabilities.resetCredits=true;
 const account=value.accounts[0];
 account.quota_json=JSON.stringify({entitlements:{reset_cards:{remaining:1}}});
 page.run('admin=true;state='+JSON.stringify(value));
 for(const status of ['refresh_required','pending']){
  page.run('state.accounts[0].reset_credit='+JSON.stringify({remaining:null,status}));
  const summary=page.run('accountEntitlementSummary(state.accounts[0],"reset")');
  assert.match(summary,/官方未提供数量/);
  assert.doesNotMatch(summary,/1 张|使用一张/);
  assert.match(summary,status==='pending'?/核实重置结果/:/库存需刷新/);
 }
});

test('账号额外额度及小数指标统一保留两位且不改原始值',async()=>{
 const page=await ui(()=>response({}));
 for(const [value,expected] of [['36283.3138285000','36,283.31'],['0','0.00'],['25','25.00'],['1.999','2.00']]){
  const quota={entitlements:{credits:{balance:value},reset_cards:{remaining:2}}};
  page.run('globalThis.decimalQuota='+JSON.stringify(quota));
  assert.ok(page.run('accountEntitlementSummary({kind:"codex",quota_json:JSON.stringify(decimalQuota)},"credits")').includes(expected));
  assert.ok(page.run('extraObserved(decimalQuota)').includes(expected));
  assert.equal(page.run('decimalQuota.entitlements.credits.balance'),value);
 }
 assert.equal(page.run('decimal(null)'),'—');assert.equal(page.run('decimal("not-a-number")'),'—');
 assert.equal(page.run('packageNumber(12.345678)'),'12.35');assert.equal(page.run('packageNumber(0.0000001)'),'小于0.01');
 assert.equal(page.run('fmt(12.345678)'),'12.35');assert.equal(page.run('fmt(2)'),'2');assert.equal(page.run('weightPercent(12.3)'),'12.30%');
});


test('设备目录展示硬件指纹缩写并复制原始完整摘要，未知不伪造',async()=>{
 const fingerprint='1234567890abcdef'.repeat(4),directory=deviceDirectory();directory.rows[0].fingerprint=fingerprint;const page=await ui(()=>response(directory));page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.run('openDevices("member-one")');const html=page.node('#devices-content').innerHTML;assert.match(html,/设备指纹/);assert.ok(html.includes('1234567890ab…90abcdef'));assert.ok(!html.includes(fingerprint));await page.click('device-copy-fingerprint',directory.rows[0].id);assert.equal(page.copied.at(-1),fingerprint);
 for(const value of [null,undefined,'not-a-hardware-fingerprint','<img src=x>']){page.run('deviceView.data.rows[0].fingerprint='+JSON.stringify(value)+';renderDevices(deviceView)');const unknown=page.node('#devices-content').innerHTML;assert.match(unknown,/设备指纹：未获取/);assert.doesNotMatch(unknown,/data-action="device-copy-fingerprint"|<img/);}
});


test('请求明细各页均不定时刷新，手动刷新仍从真实列表读取',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);return response({rows:[],members:[],models:[],summary:{requests:0,success:0,active:0,average_ms:0},pagination:{page:1,pageSize:25,total:0,totalPages:1},byModel:[],byMember:[]});});page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests"');
 for(const current of [1,2]){page.run('requestsFilters.page='+current);assert.equal(page.run('automaticRefreshScope()'),'');await page.run('automaticRefresh()');}assert.equal(calls.length,0);
 await page.click('requests-reload');assert.ok(calls.some(path=>path.includes('/api/admin/requests?')&&path.includes('view=list')));
 for(const tab of ['overview','accounts','sessions']){page.run('tab='+JSON.stringify(tab));assert.equal(page.run('automaticRefreshScope()'),'state:'+tab);}
});


test('设备指纹复制在剪贴板与兼容方式均失败时提示错误并清理临时输入',async()=>{
 const directory=deviceDirectory();directory.rows[0].fingerprint='a'.repeat(64);const page=await ui(()=>response(directory));page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.run('openDevices("member-one")');
 page.run('navigator.clipboard.writeText=async()=>{throw Error("clipboard-denied")};document.createElement=()=>({setAttribute(){},focus(){},select(){},setSelectionRange(){},remove(){globalThis.copyInputRemoved=true}});document.querySelector("#modal").append=()=>{};document.execCommand=()=>false');
 await page.click('device-copy-fingerprint',directory.rows[0].id);assert.match(page.node('#toast').textContent,/复制失败.*设备指纹/);assert.equal(page.run('copyInputRemoved'),true);
});


test('请求明细与模型用户分组为同级Tab，分组独立分页且沿用完整后端消耗排序',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);return response({});}),groups=Array.from({length:53},(_,i)=>({model:'model-'+String(i).padStart(2,'0'),member_id:'member-'+i,member_name:'user-'+String(i).padStart(2,'0'),requests:100-i,success:100-i,standard:{total:String(100-i)}}));
 const data={rows:[],summary:{requests:100,success:100,active:0,average_ms:1000,standard:{total:'200'}},pagination:{page:1,pageSize:20,total:100,totalPages:5},byModel:groups,byMember:groups,models:[],members:[]};page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";requestsData='+JSON.stringify(data)+';render()');
 assert.equal((page.node('#content').innerHTML.match(/role="tab"/g)||[]).length,3);assert.doesNotMatch(page.node('#content').innerHTML,/<td>model-00/);
 await page.click('request-statistics-tab','model');let html=page.node('#content').innerHTML;assert.match(html,/<td>model-00<\/td>/);assert.match(html,/<td>model-19<\/td>/);assert.doesNotMatch(html,/<td>model-20<\/td>|<td>user-00/);assert.match(html,/第 1 \/ 3 页/);
 await page.click('request-group-page','model:2');html=page.node('#content').innerHTML;assert.match(html,/<td>model-20<\/td>/);assert.doesNotMatch(html,/<td>model-00<\/td>/);
 await page.click('request-statistics-tab','member_name');assert.match(page.node('#content').innerHTML,/<td>user-00<\/td>/);await page.click('request-statistics-tab','model');assert.match(page.node('#content').innerHTML,/第 2 \/ 3 页/);
 page.run('document.activeElement.tagName="SELECT"');await page.run('changePageSize("request-group:model",50)');html=page.node('#content').innerHTML;assert.match(html,/<td>model-49<\/td>/);assert.doesNotMatch(html,/<td>model-50<\/td>/);assert.match(html,/第 1 \/ 2 页/);assert.equal(calls.length,0);
 await page.click('request-group-page','model:999');assert.equal(page.run('requestGroupPages.model'),1);await page.run('changePageSize("request-group:model",25)');assert.equal(page.run('requestGroupPageSizes.model'),50);
});

test('接入文档只含两类接入及采集告知，不带当前Key或测试正文，拒绝带凭据的地址',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify({...snapshot(),endpoint:'https://example.test/v1',keys:[{full_key:'synthetic-secret-key'}]})+';testKey="synthetic-test-key";chat=[{content:"synthetic-private-text"}];');
 const html=page.run('accessGuideDocument(state.endpoint)');assert.ok(html.indexOf('使用前告知')<html.indexOf('<h2>Codex Windows'));for(const label of ['设备指纹','来源 IP','工具调用','上下文','历史消息','附件','保留期','无限期','上游 AI 服务','Codex Windows / WSL 接入','image2 图片生成与编辑（测试接入）'])assert.ok(html.includes(label),label);
 assert.doesNotMatch(html,/synthetic-secret-key|synthetic-test-key|synthetic-private-text|<script|纯文本聊天配置|请求示例|保持同一个会话/);assert.match(html,/default-src 'none'/);assert.throws(()=>page.run('accessGuideDocument("https://secret@example.test/v1")'));assert.throws(()=>page.run('accessGuideDocument("https://example.test/v1?key=secret")'));
 page.run('tab="playground";connectionView="guide";render()');assert.doesNotMatch(page.node('#content').innerHTML,/<h1>|data-action="download-access-guide"|纯文本聊天配置|请求示例|保持同一个会话/);
});

test('Windows 接入脚本仅在系统接入说明展示',async()=>{
 const requests=[],page=await ui((path,options)=>{
  requests.push({path,headers:options.headers});
  const extension=path.endsWith('=bat')?'bat':'ps1';
  return {ok:true,headers:new Headers({'Content-Disposition':`attachment; filename="harbor-codex-setup.${extension}"`}),blob:async()=>new Blob(['# sample setup'])};
 });
 page.run('admin=true;state='+JSON.stringify({...snapshot(),endpoint:'https://example.test/v1'})+';managementIdentity={role:"department_admin"};departmentView="synthetic-team";tab="playground";connectionView="guide";render();');
 const windows=/data-action="download-codex-setup" data-id="bat">下载脚本<\/button>/;
 const wsl=/data-action="download-codex-setup" data-id="wsl"/;
 assert.match(page.node('#content').innerHTML,windows);
 assert.doesNotMatch(page.node('#content').innerHTML,wsl);
 page.run('tab="members";render()');
 assert.doesNotMatch(page.node('#content').innerHTML,windows);
 assert.doesNotMatch(page.node('#content').innerHTML,wsl);
 page.run('tab="playground";connectionView="guide";render()');
 await page.click('download-codex-setup','bat');
 assert.deepEqual(page.downloads,['harbor-codex-setup.bat']);
 assert.deepEqual(requests.map(({path})=>path),['/api/admin/codex-setup-script?platform=bat']);
 assert.ok(requests.every(({headers})=>Object.keys(headers).join()==='X-Harbor-Department'&&headers['X-Harbor-Department']==='synthetic-team'));
 assert.equal(page.node('#modal').open,false);
});

test('接入脚本拒绝下载登录页面和空附件，团队切换后丢弃迟到附件',async()=>{
 let value,resolveBlob;
 const page=await ui(()=>value);
 page.run('admin=true;state='+JSON.stringify(snapshot())+';departmentView="synthetic-team";');
 value={ok:true,headers:new Headers({'Content-Type':'text/html'}),blob:async()=>new Blob(['<html>fake-login</html>'])};
 await page.click('download-codex-setup','windows');assert.match(page.node('#toast').textContent,/未返回指定平台的接入脚本附件/);
 value={ok:true,headers:new Headers({'Content-Disposition':'attachment; filename="harbor-codex-setup.sh"'}),blob:async()=>new Blob()};
 await page.click('download-codex-setup','windows');assert.match(page.node('#toast').textContent,/未返回指定平台的接入脚本附件/);
 await page.click('download-codex-setup','wsl');assert.match(page.node('#toast').textContent,/附件为空/);assert.deepEqual(page.downloads,[]);
 value={...value,blob:()=>new Promise(resolve=>{resolveBlob=resolve;})};
 const pending=page.click('download-codex-setup','wsl');await new Promise(setImmediate);assert.equal(typeof resolveBlob,'function');
 page.run('departmentView="other-team"');resolveBlob(new Blob(['# late setup']));await pending;assert.deepEqual(page.downloads,[]);
});

test('下载接入脚本遇到401时重新核验会话',async()=>{
 let activeSession=true;const calls=[];
 const page=await ui(path=>{
  calls.push(path);
  return path==='/api/auth/session'?response({authenticated:activeSession}):response({},401);
 },{restore:true});
 page.run('admin=true;state='+JSON.stringify(snapshot())+';');calls.length=0;
 await page.click('download-codex-setup','windows');assert.equal(page.run('admin'),true);assert.match(page.node('#toast').textContent,/下载失败（HTTP 401）/);
 activeSession=false;
 await page.click('download-codex-setup','wsl');assert.equal(page.run('admin'),false);
 assert.deepEqual(calls,['/api/admin/codex-setup-script?platform=windows','/api/auth/session','/api/admin/codex-setup-script?platform=wsl','/api/auth/session']);
 assert.deepEqual(page.downloads,[]);
});

test('删除重复刷新按钮，正文默认不查询，历史与正文手动刷新只读取对应状态',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);if(path.startsWith('/api/admin/history'))return response({rows:[],accounts:[],actions:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}});if(path.includes('recordings/status'))return response({storage:{status:'healthy'},index_pending:0,index_failed:0});return response({...snapshot(),capabilities:{recordingHistory:true,typeStatistics:true}});});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{recordingHistory:true,typeStatistics:true}})+';tab="requests";recordView="recordings";render()');assert.equal(calls.length,0);assert.doesNotMatch(page.node('#content').innerHTML,/刷新后台状态|查询说明/);await page.run('refresh()');assert.ok(calls.some(path=>path.includes('recordings/status')));assert.ok(!calls.some(path=>/recordings\/(search|session|context)/.test(path)));
 page.run('tab="history";render()');assert.doesNotMatch(page.node('#content').innerHTML,/刷新历史/);await page.run('refresh()');assert.ok(calls.some(path=>path.startsWith('/api/admin/history?')&&path.includes('page_size=20')));
 assert.doesNotMatch(page.run('typeStatisticsControls()'),/刷新统计/);
});

test('非会话完整状态中的旧25条默认值不会覆盖首次会话查询的20条设置',async()=>{
 const paths=[],base={...pagedSnapshot(),view:'full',sessions:[],capabilities:{pagedMembers:true,sessionFilters:true},sessionsPagination:{page:1,pageSize:25,total:0,totalPages:1}};
 const page=await ui(path=>{paths.push(path);const size=Number(new URL(path,'http://localhost').searchParams.get('session_page_size'))||25;return response({...base,sessionsPagination:{...base.sessionsPagination,pageSize:size}});});page.run('admin=true;state='+JSON.stringify(base)+';tab="playground";');await page.run('refresh()');assert.equal(page.run('sessionsPageSize'),20);page.run('setTab("sessions")');await new Promise(setImmediate);assert.equal(new URL(paths.find(path=>path.includes('session_page=')),'http://localhost').searchParams.get('session_page_size'),'20');assert.equal(page.run('state.sessionsPagination.pageSize'),20);
});

test('设备范围慢分页时禁用条数切换，完成后切换从第一页读取并保留选择',async()=>{
 let release,deviceReads=0;const paths=[],id='11111111-1111-1111-111111111111';const page=await ui(path=>{paths.push(path);if(path.includes('/keys?'))return response({rows:[{id:'key-one',device_ids:[id],device_policy_version:2}],pagination:{totalPages:1}});deviceReads++;const value=deviceDirectory({rows:[{...deviceDirectory().rows[0],state:'approved'}],pagination:{page:deviceReads===3?2:1,pageSize:20,total:80,totalPages:4}});return deviceReads===3?new Promise(resolve=>release=()=>resolve(response(value))):response(value);});page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.run('openDevices("member-one","key-one")');await page.click('device-key-policy');const pending=page.click('device-scope-page','2');await new Promise(setImmediate);assert.match(page.node('#modal-content').innerHTML,/data-page-size="device-scope"[^>]*disabled/);await page.run('changePageSize("device-scope",50)');assert.equal(page.run('dialogPageSize("device-scope")'),20);release();await pending;await page.run('changePageSize("device-scope",50)');const query=new URL(paths.at(-1),'http://localhost').searchParams;assert.equal(query.get('page'),'1');assert.equal(query.get('page_size'),'50');assert.match(page.node('#modal-content').innerHTML,/移除 11111111/);
});

test('访问与配置历史支持20／50／100并在改变条数时丢弃旧游标',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);return response({items:[],has_more:true,before:'synthetic-old-cursor'});});page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));
 for(const [open,scope] of [['openAccessHistory','access-history'],['openMemberBatchHistory','batch-history']]){await page.run(open+'("synthetic-old-cursor")');for(const size of [20,50,100]){await page.run('changePageSize('+JSON.stringify(scope)+','+size+')');const query=new URL(paths.at(-1),'http://localhost').searchParams;assert.equal(query.get('limit'),String(size));assert.equal(query.has('before'),false);assert.match(page.node(scope==='access-history'?'#access-history-content':'#modal-content').innerHTML,new RegExp('data-page-size="'+scope+'"'));}}
});

test('侧栏刷新官方额度时不被定时重绘解除禁用且不会重复提交',async()=>{
 let release;const paths=[],page=await ui(path=>{paths.push(path);return path==='/api/admin/quotas/refresh'?new Promise(resolve=>release=()=>resolve(response({}))):response(snapshot());});page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="accounts"');const pending=page.node('#refresh').onclick();await new Promise(setImmediate);page.run('syncLoadingRegions()');assert.equal(page.node('#refresh').disabled,true);await page.node('#refresh').onclick();assert.equal(paths.filter(path=>path==='/api/admin/quotas/refresh').length,1);release();await pending;assert.equal(page.node('#refresh').disabled,false);assert.equal(page.run('manualRefreshPending'),false);
});

test('类型管理提供新增改名与归档恢复，归档不混入使用中列表且目录无需读取费率',async()=>{
 const active={id:'usage-a',code:'A',name:'使用中类型',description:'原说明',enabled:1,version:2,default_version:1,configured:true,members:3,defaults:{allowed_models:null,usage_limits:{enabled:false,rules:[]}}},archived={...active,id:'usage-b',code:'B',name:'归档类型',enabled:0,version:5};const paths=[],writes=[];
 const page=await ui((path,options)=>{paths.push(path);if(options.method==='PATCH'){const body=JSON.parse(options.body);writes.push({path,body});Object.assign(archived,{enabled:body.enabled?1:0,version:6});return response(archived);}return response({types:[active,archived]});});page.run('admin=true;state='+JSON.stringify(typeSnapshot()));await page.click('member-types');let html=page.node('#modal-content').innerHTML;assert.match(html,/data-action="create-member-type"/);assert.match(html,/使用中类型/);assert.doesNotMatch(html,/<h3>B · 归档类型/);assert.match(html,/已归档（1）/);assert.ok(paths.every(path=>path==='/api/admin/member-types'));
 await page.click('toggle-archived-types');html=page.node('#modal-content').innerHTML;assert.match(html,/<h3>B · 归档类型/);assert.doesNotMatch(html,/<h3>A · 使用中类型/);await page.click('archive-member-type','usage-b');assert.match(page.node('#modal-content').innerHTML,/恢复使用类型/);page.run('globalThis.FormData=class{get(){return null}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});assert.deepEqual(writes,[{path:'/api/admin/member-types/usage-b',body:{enabled:true,expected_version:5}}]);
});

test('新增类型只提交名称说明，改名不提交或覆盖默认模型与限额',async()=>{
 const type={id:'usage-a',code:'A',name:'原名称',description:'原说明',enabled:1,version:7,configured:true,default_version:2,defaults:{allowed_models:['gpt-6.1-sol'],usage_limits:{enabled:false,rules:[]}}},writes=[];
 const page=await ui((path,options)=>{if(['POST','PATCH'].includes(options.method)){writes.push({path,method:options.method,body:JSON.parse(options.body)});return response({id:'new-type'});}return response({types:[type]});});page.run('admin=true;state='+JSON.stringify(typeSnapshot()));await page.click('create-member-type');assert.match(page.node('#modal-content').innerHTML,/新增使用类型/);page.run('globalThis.FormData=class{get(key){return {type_name:"  新类型  ",type_description:""}[key]}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});assert.deepEqual(writes[0],{path:'/api/admin/member-types',method:'POST',body:{name:'新类型',description:''}});
 await page.click('edit-member-type-metadata','usage-a');page.run('globalThis.FormData=class{get(key){return {type_name:"新名称",type_description:"新说明"}[key]}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});assert.deepEqual(writes[1],{path:'/api/admin/member-types/usage-a',method:'PATCH',body:{name:'新名称',description:'新说明',expected_version:7}});
});

test('调整员工类型可以预览应用当前类型限额，并保留模型权限',async()=>{
 const member=memberPage().rows[0],writes=[];
 const c={id:'usage-c',code:'C',name:'按方案开发',enabled:1,version:3,configured:true,defaults:{allowed_models:['gpt-6.1-sol'],usage_limits:{enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'100'}]}}};
 const page=await ui((path,options)=>{
   if(options.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return response({id:'synthetic-batch'});}
   return response(batchRecord());
 });
 page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';membersData='+JSON.stringify(memberPage())+';membersData.rows[0].usage_type_id="usage-c"');
 page.run('showUsageTypeChange('+JSON.stringify(member.id)+','+JSON.stringify([c])+')');
 assert.match(page.node('#modal-content').innerHTML,/应用类型限额，保留模型权限/);
 page.node('[name="type_id"]').value=c.id;
 page.node('[name="type_change_mode"]').value='limits';
 page.node('[name="type_change_mode"]').onchange();
 assert.match(page.node('#type-change-preview').textContent,/gpt-6\.1-sol.*\$100\.00/);
 page.run('globalThis.FormData=class{get(key){return {type_id:"usage-c",type_change_mode:"limits"}[key];}}');
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes,[{path:'/api/admin/member-config-batches/preview',body:{scope:{member_ids:[member.id],member_versions:[{id:member.id,usage_type_version:member.usage_type_version,defaults_version:member.defaults_version}]},type_id:c.id,expected_type_version:c.version,models:false,limits:true,classify:true,overwrite_exceptions:true}}]);
 assert.match(page.node('#member-batch-content').innerHTML,/data-action="member-batch-execute"/);
});

test('类型名称和归档保存的迟到结果不关闭新弹窗或覆盖其错误',async()=>{
 const type={id:'usage-a',code:'A',name:'原名称',description:'说明',enabled:1,version:2,default_version:null,configured:false};
 for(const action of ['edit-member-type-metadata','archive-member-type'])for(const failed of [false,true]){let release;const page=await ui((path,options)=>options.method==='PATCH'?new Promise(resolve=>release=()=>resolve(failed?response({error:{message:'旧表单冲突'}},409):response({}))):response({types:[type]}));page.run('admin=true;state='+JSON.stringify(typeSnapshot()));await page.click(action,'usage-a');page.run('globalThis.FormData=class{get(key){return key==="type_name"?"新名称":""}}');const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});await new Promise(setImmediate);await page.click('close');page.run('modal("新的弹窗");document.querySelector("#form-error").textContent="新表单错误"');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'新的弹窗');assert.equal(page.node('#form-error').textContent,'新表单错误');}
});


test('自定义类型名称说明在模型与限额编辑器中按纯文本显示',async()=>{
 const type={id:'usage-a',code:'A',name:'<b>研发</b>',description:'<i>说明</i>',enabled:1,version:1,default_version:null,configured:false,defaults:null};const page=await ui(path=>response(path==='/api/admin/pricing?view=catalog'?{rates:[]}:{types:[type]}));page.run('admin=true;state='+JSON.stringify(typeSnapshot()));await page.click('edit-member-type','usage-a');const html=page.node('#modal-content').innerHTML;assert.match(html,/&lt;b&gt;研发&lt;\/b&gt;/);assert.match(html,/&lt;i&gt;说明&lt;\/i&gt;/);assert.doesNotMatch(html,/<b>研发<\/b>|<i>说明<\/i>/);
});

test('员工到期列显示北京时间，混合Key注明最近到期、永久和已过期而不混为同一期限',async()=>{
 const page=await ui(()=>response({})),next=Date.UTC(2030,0,1),past=Date.UTC(2020,0,1);
 const mixed=page.run('memberKeyExpiration('+JSON.stringify({key_count:4,key_expiration:{next,last_expired:past,permanent:1,expired:1}})+')');assert.match(mixed,/2030\/1\/1.*08:00/);assert.match(mixed,/最近到期/);assert.match(mixed,/永久 1 个/);assert.match(mixed,/已过期 1 个/);
 assert.equal(page.run('memberKeyExpiration({key_count:1,key_expiration:{next:null,last_expired:null,permanent:1,expired:0}})'),'永久');assert.equal(page.run('memberKeyExpiration({key_count:2,key_expiration:{next:null,last_expired:null,permanent:2,expired:0}})'),'全部永久');assert.equal(page.run('memberKeyExpiration({key_count:0})'),'无 Key');assert.match(page.run('memberKeyExpiration({key_count:1})'),/未加载/);
 const epoch=page.run('memberKeyExpiration({key_count:1,key_expiration:{next:null,last_expired:0,permanent:0,expired:1}})');assert.match(epoch,/1970\/1\/1.*08:00/);assert.match(epoch,/已过期/);
 const data=memberPage();data.rows[0].key_expiration={next,last_expired:null,permanent:0,expired:0};page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';membersData='+JSON.stringify(data));const html=page.run('pagedMembersSection()');assert.match(html,/<th>Key 数量<\/th><th>Key 到期时间<\/th>/);assert.match(html,/2030\/1\/1.*08:00/);
});

test('创建员工和新增类型各自打开正确表单，不复用同一个创建模式',async()=>{
 const type={id:'usage-a',code:'A',name:'合成类型',description:'',enabled:1,configured:true,version:1,default_version:1,defaults:{allowed_models:null,usage_limits:{enabled:false,rules:[]}}};
 const page=await ui(path=>response(path==='/api/admin/pricing?view=catalog'?{rates:[]}:{types:[type]}));page.run('admin=true;state='+JSON.stringify(pagedSnapshot()));
 await page.click('create-member');assert.match(page.node('#modal-content').innerHTML,/<h2>创建员工 Key<\/h2>/);assert.match(page.node('#modal-content').innerHTML,/name="type_id"/);assert.match(page.node('#modal-content').innerHTML,/<details id="typed-member-custom"><summary>自定义权限与限额<\/summary>/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="type_name"/);
 await page.click('close');await page.click('create-member-type');assert.match(page.node('#modal-content').innerHTML,/<h2>新增使用类型<\/h2>/);assert.match(page.node('#modal-content').innerHTML,/name="type_name"/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="type_id"/);
 await page.click('close');await page.click('create-member');assert.match(page.node('#modal-content').innerHTML,/<h2>创建员工 Key<\/h2>/);
});

test('员工管理单Key不重复设备与批量信息，总览不提供创建Key入口',async()=>{
 const page=await ui(()=>response({})),state=pagedSnapshot(),member={...memberPage().rows[0],device_mode:'compatible',registered_devices:0},key={id:'key-one',member_id:member.id,prefix:'synthetic-prefix',enabled:1,expires:null,allowed_models:null};state.capabilities.memberActions=true;state.capabilities.deviceAccess=true;state.capabilities.typeStatistics=true;
 page.run('admin=true;state='+JSON.stringify(state)+';memberDetailData='+JSON.stringify({member,rows:[key],pagination:{page:1,pageSize:20,total:1,totalPages:1}})+';renderMemberDetail('+JSON.stringify(member.id)+')');let html=page.node('#modal-content').innerHTML;
 assert.doesNotMatch(html,/管理员工设备|尚未登记设备|未认证请求|keys-renew-selected|key-renew-select|member-key-page/);assert.match(html,/data-action="toggle-key"/);assert.match(html,/data-action="remove-key"/);assert.match(html,/data-action="key-models"/);assert.match(html,/data-action="renew-key"/);
 page.run('memberDetailData.pagination.total=2;renderMemberDetail('+JSON.stringify(member.id)+')');assert.match(page.node('#modal-content').innerHTML,/data-action="keys-renew-selected"/);
 page.run('tab="overview";render()');assert.doesNotMatch(page.node('#content').innerHTML,/data-action="create-member"/);
});

test('复制Key附加当前模型与共享限额，无限制不列举，设备指纹复制保持原样',async()=>{
 const page=await ui(()=>response({})),policy={allowed_models:['gpt-6.1-sol'],usage_limits:{enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'20'}]}};
 assert.equal(page.run('employeeKeyClipboard("synthetic",'+JSON.stringify(policy)+')'),'synthetic\n可用模型：gpt-6.1-sol\n模型限额（员工全部 Key 共享，参考 USD）：\ngpt-6.1-sol：$20.00／每日（北京时间00:00重置）');
 policy.allowed_models=null;policy.usage_limits.rules[0].hours=168;const text=page.run('employeeKeyClipboard("synthetic",'+JSON.stringify(policy)+')');assert.match(text,/可用模型：无限制/);assert.match(text,/个人7天/);assert.match(text,/其余可用模型：无限制/);
 policy.allowed_models=[];policy.usage_limits.enabled=false;assert.match(page.run('employeeKeyClipboard("synthetic",'+JSON.stringify(policy)+')'),/无可用模型/);
 assert.throws(()=>page.run('employeeKeyClipboard("synthetic",{allowed_models:null})'),/未加载/);
});
test('员工总限额在类型配置、员工列表和复制信息中独立于模型权限',async()=>{
 const page=await ui(()=>response({})),rule={scope:'employee',hours:24,limit_usd:'250.00'};
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{memberTotalLimits:true}})+';fillTypeConfig(null,{chooseDefault:true});');
 assert.equal(page.node('[name="type_limits_enabled"]').value,'employee');
 assert.doesNotMatch(page.node('#type-limit-rows').innerHTML,/name="limit_model"/);
 page.run('globalThis.sharedTypeForm={get(key){return {model_policy_mode:"limited",allowed_models:"gpt-6.2-sol\\ngpt-6.2-astra",type_limits_enabled:"employee"}[key]},getAll(key){return {limit_hours:["24"],limit_usd:["250.00"]}[key]||[]}};');
 const defaults=JSON.parse(page.run('JSON.stringify(readTypeConfig(sharedTypeForm))'));
 assert.deepEqual(defaults,{allowed_models:['gpt-6.2-sol','gpt-6.2-astra'],usage_limits:{enabled:true,rules:[rule]}});
 const copy=page.run('employeeKeyClipboard("synthetic",'+JSON.stringify(defaults)+')');
 assert.match(copy,/可用模型：gpt-6\.2-sol、gpt-6\.2-astra\n员工总限额（全部模型和 Key 合计，参考 USD）：\n\$250\.00/);
 assert.doesNotMatch(copy,/其余可用模型/);
 const member={usage_limits:defaults.usage_limits,limit_usage:[{...rule,remaining_usd:'125.00'}]};
 assert.match(page.run('memberLimitSummary('+JSON.stringify(member)+',{})'),/每日.*\$125\.00<\/strong> \/ \$250\.00/);
});

test('员工参考用量有无估算均只显示金额，保留读取状态',async()=>{
 const page=await ui(()=>response({})),standard={known:1,total:12,unmetered:1,unpriced:1,estimated:{requests:1,low_exact:'6',high_exact:'12'}};
 const html=page.run('memberUsageSummary({standard:'+JSON.stringify(standard)+'},{})');
 assert.equal(html,'$12.00');
 assert.equal(html,page.run('memberUsageSummary({standard:{total:12}},{})'));
 const retained=page.run('memberUsageSummary({reference_usage:'+JSON.stringify(standard)+',retainedUsageAt:1780000000000},{usagePending:true})');
 assert.match(retained,/^\$12\.00<small>上次读取 /);
 assert.doesNotMatch(retained,/条已计价|条估算/);
});
test('员工参考用量统一显示滚动7天合计，不随限额的周期、模型和启用状态切换',async()=>{
 const page=await ui(()=>response({})),data=memberPage();
 const rule={scope:'employee',hours:24,limit_usd:'200.00'};
 Object.assign(data.rows[0],{usage_limits:{enabled:true,rules:[rule],version:1},
   limit_usage:[{...rule,used_usd:'20.00',remaining_usd:'180.00',unresolved:5}],standard:{total:'110.00'}});
 page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';membersData='+JSON.stringify(data));
 const html=page.run('pagedMembersSection()');
 assert.match(html,/滚动7天参考用量（USD）/);
 assert.match(html,/\$180\.00<\/strong> \/ \$200\.00/);
 for(const rules of [[rule],[{hours:168,model:'synthetic',used_usd:'99.00'}],[]]){
  page.run('membersData.rows[0].limit_usage='+JSON.stringify(rules));
  assert.equal(page.run('memberUsageSummary(membersData.rows[0],{})'),'$110.00');
 }
 page.run('membersData.rows[0].usage_limits.enabled=false');
 assert.equal(page.run('memberUsageSummary(membersData.rows[0],{})'),'$110.00');
 assert.equal(page.run('memberUsageSummary(membersData.rows[0],{usagePending:true})'),'—');
});

test('复制读取最新Key权限，失败或关闭弹窗后不写入错误的剪贴板内容',async()=>{
 let release;const page=await ui(path=>{assert.equal(path,'/api/admin/keys/key-one/policy');return new Promise(resolve=>release=()=>resolve(response({allowed_models:['gpt-6.1-sol'],usage_limits:{enabled:false,rules:[]}})));});const state=pagedSnapshot();state.keys=[{id:'key-one',full_key:'synthetic-secret',member_id:'member-one'}];page.run('admin=true;state='+JSON.stringify(state)+';modal("管理员工")');
 const pending=page.click('copy-key','key-one');await new Promise(setImmediate);await page.click('close');release();await pending;assert.deepEqual(page.copied,[]);
 page.run('modal("管理员工")');const current=page.click('copy-key','key-one');await new Promise(setImmediate);release();await current;assert.deepEqual(page.copied,['synthetic-secret\n可用模型：gpt-6.1-sol\n模型限额：无限制']);
});

test('原生关闭也失效旧请求并清空二级状态，重新打开不会被迟到Key表单覆盖',async()=>{
 let release;const member=memberPage().rows[0],page=await ui(()=>new Promise(resolve=>release=()=>resolve(response(member))));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';modal("原员工管理");accountManagementId="old";keyRenewalSelection.set("old",{});historyListView={kind:"access-history"};');
 const before=page.run('dialogVersion'),pending=page.click('new-key',member.id);await new Promise(setImmediate);page.node('#modal').open=false;page.node('#modal').onclose();assert.ok(page.run('dialogVersion')>before);assert.equal(page.run('accountManagementId'),'');assert.equal(page.run('historyListView'),null);assert.equal(page.run('keyRenewalSelection.size'),0);
 page.run('modal("重新打开的管理入口")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'重新打开的管理入口');
});

test('创建员工成功后刷新尚未返回时原生close事件不丢失新Key结果',async()=>{
 let release;const catalog=typeCatalog();Object.assign(catalog.types[0],{version:1,default_version:1,configured:true,defaults:{allowed_models:null,usage_limits:{enabled:false,rules:[]}}});const state=pagedSnapshot(),page=await ui((path,options)=>{if(path==='/api/admin/members'&&options.method==='POST')return response({memberId:'member-created',keyId:'key-created',secret:'synthetic-created'});if(path==='/api/admin/member-types')return response(catalog);if(path==='/api/admin/pricing?view=catalog')return response({rates:[]});if(path.startsWith('/api/admin/state'))return new Promise(resolve=>release=()=>resolve(response(state)));return response(state);});page.run('admin=true;state='+JSON.stringify(state)+';tab="overview"');await page.click('create-member');useSyntheticForm(page,{name:'合成关闭时序',type_id:'usage-a',days:'0',models_mode:'template',limits_mode:'template'});const submitted=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});await new Promise(setImmediate);assert.equal(typeof release,'function');assert.equal(page.node('#modal').open,true);assert.equal(page.node('#new-secret').textContent,'synthetic-created');const version=page.run('dialogVersion');page.node('#modal').onclose();assert.equal(page.run('dialogVersion'),version);release();await submitted;assert.match(page.node('#modal-content').innerHTML,/Key 已生成/);assert.equal(page.node('#new-secret').textContent,'synthetic-created');page.node('#modal').onclose();assert.equal(page.node('#modal').open,true);
});

test('弹窗内视图复用同一个原生窗口，关闭后重新打开才再次调用showModal',async()=>{
 const page=await ui(()=>response({}));let opened=0;const native=page.node('#modal');native.showModal=()=>{opened++;native.open=true;};page.run('admin=true;modal("管理");modal("编辑");modal("确认")');assert.equal(opened,1);assert.equal(native.open,true);await page.click('close');assert.equal(native.open,false);page.run('modal("管理")');assert.equal(opened,2);
});

test('原生关闭事件到达前重开同一入口也清空旧批量选择，内部切换保留选择',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;modal("同一员工");keyRenewalSelection.set("old-key",{});modal("续期表单")');assert.equal(page.run('keyRenewalSelection.size'),1);page.node('#modal').open=false;page.run('modal("同一员工")');assert.equal(page.run('keyRenewalSelection.size'),0);page.node('#modal').onclose();assert.equal(page.node('#modal-content').innerHTML,'同一员工');assert.equal(page.node('#modal').open,true);
});

test('关闭或更换弹窗后迟到IP查询和旧分配预览不能重新打开旧视图',async()=>{
 for(const action of ['ips','balancing-preview']){let release;const page=await ui(()=>new Promise(resolve=>release=()=>resolve(response([]))));page.run('admin=true;state='+JSON.stringify(snapshot())+';modal("管理")');const pending=page.click(action,'member-one');await new Promise(setImmediate);await page.click('close');page.run('modal("新管理")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'新管理');}
});

test('关闭管理弹窗后迟到的启停删除操作不能关闭或重开其他弹窗',async()=>{
 for(const [action,id] of [['toggle-member','member-one'],['toggle-key','key-one'],['confirm-remove-key','key-one'],['confirm-disable-account','api-one'],['confirm-remove-account','api-one'],['disable-session','session-one'],['nightly-session','session-one'],['cancel-login','api-one']]){
  let release;const state={...snapshot(),accounts:managedAccounts(),members:[{id:'member-one',name:'合成迟到员工',enabled:1}],keys:[{id:'key-one',member_id:'member-one',prefix:'synthetic',enabled:1}],sessions:[{id:'session-one',nightly_enabled:1}]},page=await ui((path,options)=>['PATCH','DELETE','POST'].includes(options.method)?new Promise(resolve=>release=()=>resolve(response({ok:true,moved:0}))):response(state));page.run('admin=true;state='+JSON.stringify(state)+';modal("原管理")');const pending=page.click(action,id);await new Promise(setImmediate);await page.click('close');page.run('modal("新管理")');release();await pending;assert.equal(page.node('#modal').open,true,action);assert.equal(page.node('#modal-content').innerHTML,'新管理',action);
 }
});

test('关闭编辑表单后迟到的名称模型和负载设置保存不关闭新弹窗',async()=>{
 for(const [action,id] of [['edit-member','member-one'],['key-models','key-one'],['balancing-settings','']]){
  let release;const state={...snapshot(),accounts:[],members:[{id:'member-one',name:'合成保存员工',enabled:1}],keys:[{id:'key-one',member_id:'member-one',prefix:'synthetic',enabled:1,allowed_models:null,model_policy_version:0}],balancing:{settings:{weighted:false,failover:false,nightly:false,quietMinutes:30}}},page=await ui((path,options)=>options.method==='PATCH'?new Promise(resolve=>release=()=>resolve(response({ok:true}))):response(path==='/api/admin/pricing?view=catalog'?{rates:[]}:state));page.run('admin=true;state='+JSON.stringify(state)+';modal("原管理")');await page.click(action,id);useSyntheticForm(page,{name:'更新名称',model_policy_mode:'all',weighted:'false',failover:'false',nightly:'false',quietMinutes:'30'});const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});await new Promise(setImmediate);await page.click('close');page.run('modal("另一个编辑")');release();await pending;assert.equal(page.node('#modal').open,true,action);assert.equal(page.node('#modal-content').innerHTML,'另一个编辑',action);
 }
});

test('用户筛选排除已移除员工，停用员工可选且历史请求和统计保留原名',async()=>{
 const members=[{id:'active-member',name:'在用员工',enabled:1,removed_at:null},{id:'disabled-member',name:'停用员工',enabled:0,removed_at:null},{id:'removed-member',name:'已移除测试员工',enabled:1,removed_at:123}];
 const data={rows:[{id:'historical-request',started:1,ended:2,status:'ok',member_id:'removed-member',member_name:'已移除测试员工',standard:{}}],pagination:{page:1,pageSize:20,total:1,totalPages:1},summary:{requests:1,success:1,active:0,average_ms:1,standard:{}},byModel:[],byMember:[{member_id:'removed-member',member_name:'已移除测试员工',requests:1,success:1,standard:{}}],models:[],members};
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot())+';requestsData='+JSON.stringify(data));
 for(const view of ['list','member_name']){
  page.run('requestStatisticsTab='+JSON.stringify(view));const html=page.run('requestsSection()'),options=html.match(/<select id="requests-member"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.match(options,/value="active-member"/);assert.match(options,/value="disabled-member"/);assert.doesNotMatch(options,/removed-member|已移除/);assert.match(html,/已移除测试员工/);
 }
 assert.deepEqual(JSON.parse(page.run('JSON.stringify(requestsData)')),data);
});

test('分页和完整页创建固定会话的员工下拉均不提供已移除员工',async()=>{
 const members=[{id:'active-member',name:'在用员工',enabled:1,removed_at:null},{id:'removed-member',name:'已移除测试员工',enabled:1,removed_at:123}];
 for(const paged of [false,true]){
  const page=await ui(()=>response({rows:members,pagination:{page:1,pageSize:20,total:2,totalPages:1}}));const state={...(paged?pagedSnapshot():snapshot()),accounts:[{id:'api-account',name:'合成API账号',auth_mode:'openai_api'}],members,keys:[]};
  page.run('admin=true;state='+JSON.stringify(state));await page.click('create-fixed-session','api-account');const html=page.node('#modal-content').innerHTML;
  assert.match(html,/value="active-member"/);assert.doesNotMatch(html,/removed-member|已移除测试员工/);assert.deepEqual(JSON.parse(page.run('JSON.stringify(state.members)')),members);
 }
});

test('确认已选用户移除后重查全部第一页，缺失用户不推断为移除',async()=>{
 for(const view of ['list','member_name'])for(const source of ['cached','response','missing']){
  const calls=[],member={id:'chosen-member',name:'原员工名',removed_at:123},data={rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1},summary:{requests:0,success:0,active:0,average_ms:0,standard:{}},byModel:[],byMember:[],models:[],members:source==='missing'?[]:[member]};
  const page=await ui(path=>{calls.push(new URL(path,'http://localhost').searchParams);return response(data);});
  page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";requestStatisticsTab='+JSON.stringify(view)+';requestsFilters.member="chosen-member";requestsFilters.member_missing="1";requestsFilters.page=3;requestsPageSnapshot="old-snapshot";requestsCursors.set(3,"old-cursor");requestsData='+JSON.stringify(source==='cached'?data:null));
  await page.run('loadRequests("",{preservePage:true})');
  if(source==='missing'){assert.equal(page.run('requestsFilters.member'),'chosen-member');assert.equal(calls.length,1);assert.equal(calls[0].get('member'),'chosen-member');}
  else{assert.equal(page.run('requestsFilters.member'),'');assert.equal(page.run('requestsFilters.member_missing'),undefined);assert.equal(calls.length,source==='cached'?1:2);const final=calls.at(-1);assert.equal(final.get('member'),null);assert.equal(final.get('member_missing'),null);assert.equal(final.get('page'),'1');assert.equal(final.get('snapshot'),null);assert.equal(final.get('cursor'),null);}
 }
});

test('明细的后台汇总确认用户移除时重载全部，旧姓名数据不改写',async()=>{
 const calls=[],removed={id:'chosen-member',name:'历史员工名',removed_at:123};let summaries=0;
 const page=await ui(path=>{const query=new URL(path,'http://localhost').searchParams;calls.push(query);return response(query.get('view')==='summary'?{summary:{requests:1,success:1,active:0,average_ms:1,standard:{}},byModel:[],byMember:[{member_name:'历史员工名',requests:1,standard:{}}],members:summaries++===0?[removed]:[],models:[]}:{rows:[],snapshot:'list-snapshot',pagination:{page:1,pageSize:20,total:0,totalPages:1}});});
 page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";requestsFilters.member="chosen-member"');await page.run('loadRequests()');await new Promise(setImmediate);await new Promise(setImmediate);
 assert.equal(page.run('requestsFilters.member'),'');assert.equal(calls.filter(query=>query.get('view')==='list').length,2);assert.equal(calls.filter(query=>query.get('view')==='list').at(-1).get('member'),null);assert.equal(removed.name,'历史员工名');
});

test('统计Tab仅显示相应筛选，切换时清除不可见条件并重新查询',async()=>{
 const paths=[],data={rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1},byModel:[],byMember:[],models:['gpt-6.1-sol'],members:[{id:'member-one',name:'合成员工'}],summary:{requests:0,success:0,active:0,average_ms:0,standard:{total:0}}},page=await ui(path=>{paths.push(path);return response(data);}),state=pagedSnapshot();state.capabilities.typeStatistics=true;state.capabilities.deviceAccess=true;
 page.run('admin=true;state='+JSON.stringify(state)+';tab="requests";recordView="requests";requestsData='+JSON.stringify(data)+';requestsFilters={member:"member-one",model:"gpt-6.1-sol",type:"usage-a",device:"unknown",outcome:"ok",page:1,pageSize:20};');await page.click('request-statistics-tab','model');const model=page.run('requestsSection()');assert.match(model,/id="requests-model"/);assert.doesNotMatch(model,/id="requests-(member|type|device)"/);assert.ok(paths.length>0);const query=new URL(paths[0],'http://synthetic.invalid').searchParams;assert.equal(query.get('model'),'gpt-6.1-sol');assert.equal(query.has('member'),false);assert.equal(query.has('type'),false);assert.equal(query.has('device'),false);
 await page.click('request-statistics-tab','member_name');const user=page.run('requestsSection()');assert.match(user,/id="requests-member"/);assert.match(user,/id="requests-type"/);assert.doesNotMatch(user,/id="requests-(model|device)"/);assert.equal(page.run('requestsFilters.model'),'');await page.click('request-statistics-tab','list');assert.match(page.run('requestsSection()'),/id="requests-device"/);
});

test('下载指南说明账号列表和相对日期迁移',async()=>{
 const page=await ui(()=>response({}));
 const company=page.run("platformGuideDocument('http://127.0.0.1:8092',true)");
 const team=page.run("platformGuideDocument('http://127.0.0.1:8092',false)");
 for(const guide of [company,team]){
   assert.match(guide,/OpenAI 账户列表.*Google 账户列表.*Key 列表/);
   assert.match(guide,/刷新官方额度/);
 }
 assert.match(company,/自动迁移按每次计划执行时间往前推指定天数/);
 assert.doesNotMatch(team,/自动迁移按每次计划执行时间往前推指定天数/);
 for(const guide of [company,team]){
   assert.match(guide,/可选模型随上游目录更新/);
   assert.match(guide,/默认、快速和超快/);
   assert.match(guide,/共享限额与剩余.*重置 7 天限额/);
   assert.match(guide,/实时负载.*整体负载/);
 }
 page.run('state={enabledPlatforms:["gemini"]}');
 for(const role of [true,false]){
   const guide=page.run("platformGuideDocument('http://127.0.0.1:8092',"+role+")");
   assert.match(guide,/Google Antigravity（AGY） 的可选模型随上游目录更新/);
   assert.match(guide,/共享限额与剩余.*重置 7 天限额/);
   assert.doesNotMatch(guide,/gpt-image-2|加速档位|订阅负载与旧会话迁移/);
 }
 page.run('state={enabledPlatforms:["openai"]}');
 const openai=page.run("platformGuideDocument('http://127.0.0.1:8092',false)");
 assert.doesNotMatch(openai,/Google Antigravity 接入|Google 账户列表/);
});
test('平台文档从统计口径下载，规则说明移出设置且文档不包含实际Key',async()=>{
 const page=await ui(()=>response({})),state={...snapshot(),endpoint:'http://example.test/v1',keys:[{full_key:'hg_synthetic_do_not_export_actual_key'}],balancing:{settings:{quietMinutes:30},lastRun:{day:'2026-11-11-1300',status:'completed'}}};page.run('admin=true;state='+JSON.stringify(state));await page.click('download-platform-guide');assert.equal(page.node('#modal').open,false);assert.equal(page.downloads.at(-1),'Harbor-团队使用指南.html');const doc=page.run('platformGuideDocument(state.endpoint)');assert.ok(doc.indexOf('使用前告知')<doc.indexOf('用量统计口径'));for(const text of ['模型共享限额','北京时间00:00','员工全部Key共享','已经计价','物理设备身份','模型权限'])assert.ok(doc.includes(text),text);assert.ok(!doc.includes(state.keys[0].full_key));assert.doesNotMatch(doc,/<script/);
 await page.click('balancing-settings');const html=page.node('#modal-content').innerHTML;assert.match(html,/最近执行：2026-11-11-1300 · 已完成/);assert.doesNotMatch(html,/自动参考权重在每日|统计过去16小时活跃会话|重会话，再优先/);
 assert.match(doc,/VPN 或代理.*<code>example\.test<\/code>.*直连（DIRECT）或代理绕过列表/);
});


test('员工用量与元数据同时开始，先到的用量只在匹配元数据后显示',async()=>{
 const pending=[];const page=await ui((path,options)=>new Promise(resolve=>pending.push({path,signal:options.signal,release:body=>resolve(response(body))})));const state=pagedSnapshot();state.capabilities.memberListMetadata=true;page.run('admin=true;state='+JSON.stringify(state)+';tab="members";');const loading=page.run('loadMembers()');
 assert.equal(pending.length,2);const metadata=pending.find(item=>item.path.includes('view=list')),usage=pending.find(item=>!item.path.includes('view=list'));const full=memberPage();full.rows[0].standard={total:'42.50'};usage.release(full);await new Promise(setImmediate);assert.equal(page.run('membersData'),null);metadata.release(memberPage('member-one',{usagePending:true}));assert.equal(await loading,true);await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].standard.total'),'42.50');assert.match(page.node('#content').innerHTML,/42\.50/);
});

test('并发员工用量响应不能恢复较早快照里的已移除员工和旧名称',async()=>{
 for(const phase of ['membership','rename']){
  const pending=[];const page=await ui(path=>new Promise(resolve=>pending.push({path,send:value=>resolve(response(value))})));
  const state=pagedSnapshot();state.capabilities.memberListMetadata=true;
  page.run('admin=true;state='+JSON.stringify(state)+';tab="members"');
  const list=page.run('loadMembers()');const newer=memberPage('current',{usagePending:true,observedAt:200}),older=memberPage(phase==='membership'?'removed':'current',{observedAt:100});
  newer.rows[0].name='新名称';older.rows[0].name='旧名称';older.rows[0].standard={total:'3.45'};
  pending.find(row=>row.path.includes('view=list')).send(newer);await list;
  pending.find(row=>!row.path.includes('view=list')).send(older);await new Promise(setImmediate);
  assert.equal(page.run('membersData.rows[0].id'),'current');assert.equal(page.run('membersData.rows[0].name'),'新名称');
  if(phase==='membership')assert.equal(page.run('membersData.usageError'),true);
  else assert.equal(page.run('membersData.rows[0].standard.total'),'3.45');
 }
});

test('员工元数据失败会取消并行统计，迟到统计不能填回失败页面',async()=>{
 let finishUsage,usageSignal;const page=await ui((path,options)=>path.includes('view=list')?response({error:{message:'合成列表失败'}},503):new Promise(resolve=>{usageSignal=options.signal;finishUsage=()=>resolve(response(memberPage()));}));const state=pagedSnapshot();state.capabilities.memberListMetadata=true;page.run('admin=true;state='+JSON.stringify(state)+';tab="members";');assert.equal(await page.run('loadMembers()'),false);assert.equal(usageSignal.aborted,true);finishUsage();await new Promise(setImmediate);assert.equal(page.run('membersData'),null);
});

test('类型管理合并信息和限额，只提交语义变化并保留手填模型',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;');const picker=page.node('[name="type_model_picker"]'),text=page.node('[name="allowed_models"]');picker.options=[{value:'model-a',selected:false},{value:'model-b',selected:false}];Object.defineProperty(picker,'selectedOptions',{get(){return this.options.filter(option=>option.selected);}});const defaults={allowed_models:['model-a','custom-model'],usage_limits:{enabled:true,rules:[{model:'model-a',hours:24,limit_usd:'20.00'}]}};page.run('fillTypeConfig('+JSON.stringify(defaults)+')');assert.equal(picker.options[0].selected,true);assert.equal(picker.options[1].selected,false);picker.options[0].selected=false;picker.options[1].selected=true;picker.onchange();assert.equal(text.value,'model-b\ncustom-model');text.value='model-a\ncustom-model';text.oninput();assert.equal(picker.options[0].selected,true);assert.equal(picker.options[1].selected,false);
 page.run('globalThis.typeFixture='+JSON.stringify({name:'合成类型',description:'原说明',enabled:1,defaults})+';globalThis.formFixture={get(key){return {type_name:"合成类型",type_description:"原说明",model_policy_mode:"limited",allowed_models:"custom-model\\nmodel-a",type_limits_enabled:"true"}[key]},getAll(key){return {limit_model:["model-a"],limit_hours:["24"],limit_usd:["20"]}[key]||[]}};');assert.equal(page.run('Object.keys(typeManagementChanges(formFixture,typeFixture)).length'),0);
});


test('支持轻量会话视图时只读取会话分页，独立接入页不等待全量状态',async()=>{
 const paths=[],compact={...pagedSnapshot(),endpoint:'http://example.test/v1',view:'overview',capabilities:{...pagedSnapshot().capabilities,sessionStateView:true},accounts:[],sessions:[]};const page=await ui(path=>{paths.push(path);return response({...compact,view:'sessions',sessionsPagination:{page:1,pageSize:20,total:0,totalPages:1}});});page.run('admin=true;state='+JSON.stringify(compact)+';tab="overview";render();globalThis.previousContent=document.querySelector("#content").innerHTML;setTab("sessions");');await new Promise(setImmediate);assert.equal(paths.filter(path=>path.startsWith('/api/admin/state')).length,1);assert.match(paths[0],/view=sessions/);assert.equal(page.run('state.view'),'sessions');const before=paths.length;page.run('setTab("guide")');await new Promise(setImmediate);assert.equal(page.run('tab'),'playground');assert.equal(page.run('stateNeedsPageData()'),false);assert.equal(paths.length,before);
});

test('轻量会话视图切回总览必须补读总览而不能把缺少聚合当零',async()=>{
 const paths=[],compact={...pagedSnapshot(),view:'sessions',capabilities:{...pagedSnapshot().capabilities,sessionStateView:true},accounts:[],sessions:[]};delete compact.totals;const page=await ui(path=>{paths.push(path);return response({...compact,view:'overview',totals:{requests:7,success:6}});});page.run('admin=true;state='+JSON.stringify(compact)+';tab="sessions";setTab("overview");');await new Promise(setImmediate);assert.ok(paths.some(path=>path.includes('view=overview')));assert.equal(page.run('state.totals.requests'),7);
});

test('按模型和按用户统计各自显示本组估算笔数和区间',async()=>{
 const page=await ui(()=>response({}));const standard={total:12,known:1,unpriced:2,unmetered:0,estimated:{requests:1,low_exact:'6',high_exact:'12'}};
 const stats={summary:{requests:4,success:4,average_ms:0,standard:{total:30}},byModel:[{model:'m',requests:3,standard}],byMember:[{member_name:'u',requests:3,standard}],models:[],members:[],rows:[],pagination:{page:1,pageSize:20}};
 page.run('admin=true;state='+JSON.stringify(snapshot())+';requestsData='+JSON.stringify(stats));
 for(const tab of ['model','member_name']){
  const html=page.run('requestStatisticsTab='+JSON.stringify(tab)+';requestsSection()');
  assert.match(html,/<th>计价情况<\/th>/);
  assert.match(html,/<td>1条已计价 · 1条估算 \$6\.00～\$12\.00<\/td>/);
 }
});

test('冷切模型统计直接读取汇总，不被慢列表阻塞，返回明细才补同快照列表',async()=>{
 const paths=[],stats={snapshot:'synthetic-shared-snapshot',observedAt:100,watermark:1,summary:{requests:3,success:3,active:0,average_ms:100,standard:{total:9}},byModel:[{model:'model-a',requests:3,success:3,standard:{total:9}}],byMember:[],models:['model-a'],members:[]};const page=await ui(path=>{paths.push(path);return response(path.includes('view=summary')?stats:{snapshot:stats.snapshot,pagination:{page:1,pageSize:20,total:3,totalPages:1},rows:[],summary:stats.summary});});page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";');await page.click('request-statistics-tab','model');assert.equal(paths.length,1);assert.match(paths[0],/view=summary/);assert.equal(page.run('requestsLoading'),false);assert.match(page.node('#content').innerHTML,/model-a/);assert.equal(page.run('requestsData.listLoaded'),false);await page.click('request-statistics-tab','list');assert.equal(paths.length,2);assert.match(paths[1],/view=list/);assert.match(paths[1],/snapshot=synthetic-shared-snapshot/);assert.notEqual(page.run('requestsData.listLoaded'),false);
});

test('离开统计Tab后迟到汇总不能覆盖新筛选结果',async()=>{
 const pending=[];const page=await ui((path,options)=>new Promise(resolve=>pending.push({path,signal:options.signal,release:body=>resolve(response(body))})));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";requestStatisticsTab="model";');const first=page.run('loadRequests()');assert.match(pending[0].path,/view=summary/);const second=page.run('requestsFilters.model="new-model";loadRequests()');assert.equal(pending[0].signal.aborted,true);pending[1].release({observedAt:200,summary:{requests:2,standard:{total:2}},byModel:[],byMember:[]});await second;pending[0].release({observedAt:100,summary:{requests:999,standard:{total:999}},byModel:[],byMember:[]});await first;assert.equal(page.run('requestsData.summary.requests'),2);
});


test('统计未返回就切回明细会取消统计并读取真实列表',async()=>{
 const pending=[],page=await ui((path,options)=>new Promise(resolve=>pending.push({path,signal:options.signal,release:body=>resolve(response(body))})));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";');const summary=page.click('request-statistics-tab','model');assert.match(pending[0].path,/view=summary/);const list=page.click('request-statistics-tab','list');assert.equal(pending[0].signal.aborted,true);assert.match(pending[1].path,/view=list/);pending[1].release({rows:[{id:'actual-request',started:1,status:'ok',model:'actual-model'}],pagination:{page:1,pageSize:20,total:1,totalPages:1},summary:{requests:1,standard:{total:1}}});await list;pending[0].release({summary:{requests:999,standard:{total:999}},byModel:[],byMember:[]});await summary;assert.equal(page.run('requestsData.rows[0].id'),'actual-request');assert.equal(page.run('requestsData.summary.requests'),1);
});

test('未配置类型只改名称不强制填写默认规则，返回目录保护草稿',async()=>{
 const type={id:'type-unconfigured',name:'未配置类型',description:'',enabled:1,version:1,configured:false,defaults:null};const page=await ui(()=>response({types:[type]}));page.run('admin=true;state='+JSON.stringify(typeSnapshot())+';showTypeEditor('+JSON.stringify(type)+',[],[])');assert.equal(page.node('[name="model_policy_mode"]').required,false);assert.equal(page.node('[name="type_limits_enabled"]').required,false);page.run('globalThis.FormData=class{get(key){return {type_name:"只改名称",type_description:"",model_policy_mode:"",type_limits_enabled:""}[key]??null}}');assert.equal(page.run('typeManagementDirty("type-unconfigured")'),true);const html=page.node('#modal-content').innerHTML;await page.click('member-types');assert.equal(page.node('#modal-content').innerHTML,html);assert.equal(page.run('typeEditor.type.id'),'type-unconfigured');assert.deepEqual(JSON.parse(page.run('JSON.stringify(typeManagementChanges(new FormData(),typeEditor.type))')),{name:'只改名称'});
});


test('轻量刷新后请求测试的模型选项与实际选中值一致',async()=>{
 const compact={...pagedSnapshot(),view:'overview',capabilities:{...pagedSnapshot().capabilities,sessionStateView:true},accounts:[{id:'platform-account',kind:'qwen',auth_mode:'platform',enabled:1,state:'ready',platform_models:'["synthetic-model"]'}]};const page=await ui(()=>response(compact));page.run('admin=true;state='+JSON.stringify(compact)+';tab="playground";connectionView="test";testModels=[{id:"qwen/synthetic-model",route:"platform"}];chatModel="qwen/synthetic-model";render();');assert.match(page.node('#content').innerHTML,/value="qwen\/synthetic-model" selected/);await page.run('refresh(false)');page.run('render()');assert.match(page.node('#content').innerHTML,/value="qwen\/synthetic-model" selected/);assert.equal(page.run('chatModel'),'qwen/synthetic-model');
});


test('员工与Key二级编辑取消返回所属员工管理而非退出弹窗',async()=>{
 for(const action of ['edit-member','key-models','renew-key','new-key']){
  const state={...snapshot(),members:[{id:'member-one',name:'合成上下文员工',enabled:1,usage_limits:{enabled:false,rules:[]}}],keys:[{id:'key-one',member_id:'member-one',prefix:'synthetic',enabled:1,allowed_models:null,model_policy_version:1}]};const page=await ui(path=>response(path==='/api/admin/pricing?view=catalog'?{rates:[]}:state));page.run('admin=true;state='+JSON.stringify(state)+';tab="members";renderMemberDetail("member-one")');await page.click(action,['edit-member','new-key'].includes(action)?'member-one':'key-one');assert.match(page.node('#modal-content').innerHTML,/data-action="member-detail" data-id="member-one">取消/);await page.click('member-detail','member-one');assert.equal(page.node('#modal').open,true,action);assert.match(page.node('#modal-content').innerHTML,/合成上下文员工/);assert.match(page.node('#modal-content').innerHTML,/访问 Key/);
 }
});

test('模型无限制时隐藏无效输入，切回指定模型保留草稿',async()=>{
 const page=await ui(()=>response({}));page.run('formModal("模型", "", modelPolicyFields(null,["model-a"]),async()=>{})');const mode=page.node('[name="model_policy_mode"]'),fields=page.node('[data-model-policy-fields]'),text=page.node('[name="allowed_models"]');mode.value='all';mode.onchange();assert.equal(fields.hidden,true);text.value='custom-model';mode.value='limited';mode.onchange();assert.equal(fields.hidden,false);mode.value='all';mode.onchange();mode.value='limited';mode.onchange();assert.equal(text.value,'custom-model');
});


test('执行时点原地保存保留负载草稿，后续保存沿用新版本',async()=>{
 const state={...snapshot(),balancing:{settings:{weighted:true,nightly:true,failover:true,quietMinutes:30},transfers:{times:['02:00'],version:2,next:1}}},writes=[];const page=await ui((path,options)=>{if(path==='/api/admin/balancing/schedule'){const body=JSON.parse(options.body);writes.push(body);return response({times:body.times,version:body.expected_version+1});}return response(state);});page.run('admin=true;state='+JSON.stringify(state));await page.click('balancing-settings');page.node('[name="quietMinutes"]').value='123';page.node('[name="nightly"]').value='false';const add=(hour,minute)=>{
   page.node('#transfer-time-hour').value=hour;
   page.node('#transfer-time-minute').value=minute;
   page.node('#transfer-time-add').onclick();
 };
 const remove=time=>page.node('#transfer-time-list').onclick({target:{closest:()=>({dataset:{removeTransferTime:time}})}});
 remove('02:00');
 await page.node('#balancing-transfer-save').onclick();
 assert.match(page.node('#balancing-transfer-status').textContent,/至少保留一个/);
 assert.equal(writes.length,0);
 add('13','00');
 add('09','30');
 add('02','00');
 add('09','30');
 assert.equal(page.node('#balancing-transfer-times').value,'02:00，09:30，13:00');
 assert.match(page.node('#transfer-time-feedback').textContent,/已添加 09:30/);
 remove('09:30');
 const dialog=page.run('dialogVersion');await page.node('#balancing-transfer-save').onclick();assert.equal(page.run('dialogVersion'),dialog);assert.equal(page.node('[name="quietMinutes"]').value,'123');assert.equal(page.node('[name="nightly"]').value,'false');assert.deepEqual(writes[0],{times:['02:00','13:00'],expected_version:2});page.node('#balancing-transfer-times').value='02:00，16:00';await page.node('#balancing-transfer-save').onclick();assert.equal(writes[1].expected_version,3);
});

test('未保存的负载草稿不被预览丢弃，时点迟到保存不能回写新弹窗',async()=>{
 let release;const state={...snapshot(),balancing:{settings:{weighted:true,failover:true,nightly:true,quietMinutes:30},transfers:{times:['02:00'],version:2,next:1}}},page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response({times:['02:00','13:00'],version:3}));}));page.run('admin=true;state='+JSON.stringify(state)+';globalThis.FormData=class{get(key){return {weighted:"true",failover:"true",nightly:"false",quietMinutes:"123"}[key]}}');await page.click('balancing-settings');page.node('#balancing-transfer-times').value='02:00';let prevented=false,stopped=false;page.node('#dialog-form [data-action="balancing-preview"]').onclick({preventDefault(){prevented=true},stopPropagation(){stopped=true}});assert.equal(prevented,true);assert.equal(stopped,true);page.node('#balancing-transfer-times').value='02:00，13:00';const pending=page.node('#balancing-transfer-save').onclick();await page.click('close');page.run('modal("新的配置页")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'新的配置页');
});

test('使用数据导航不混入搜索，定时批次隐藏事件条件，详情诊断折叠并保留计价与设备字段',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="usage";render();');assert.doesNotMatch(page.run('recordTabs()'),/id="request-filter"/);assert.match(page.node('#content').innerHTML,/record-tabs[\s\S]*<\/div><input id="request-filter"[^>]*><\/div>/);assert.doesNotMatch(page.node('#content').innerHTML,/key-usage-controls/);page.run('historyFilters.kind="nightly";historyData={rows:[],accounts:[],pagination:{page:1,total:0,totalPages:1}}');assert.match(page.run('historySection()'),/id="history-action-filter" hidden/);const detail=page.run('phaseDetail({id:"synthetic-detail",started:1,ended:2,effort:"high",service_tier:"standard",timeline:[],standard:{total:1.23}})');assert.match(detail,/request-detail-grid/);assert.match(detail,/<details class="request-diagnostics">/);assert.doesNotMatch(detail,/<details[^>]*open/);for(const label of ['设备系统','凭据代次','请求服务档位','费率版本','计价状态'])assert.ok(detail.includes(label));
});


test('底部保存和Enter提交都不丢弃时点草稿，成功保存返回全局设置',async()=>{
 const writes=[],state={...snapshot(),balancing:{settings:{weighted:true,failover:true,nightly:true,quietMinutes:30},transfers:{times:['02:00'],version:2,next:1}}},page=await ui((path,options)=>{if(options.method==='PATCH')writes.push({path,body:JSON.parse(options.body)});return response(state)});page.run('admin=true;state='+JSON.stringify(state));await page.click('balancing-settings');page.node('#balancing-transfer-times').value='02:00，13:00';page.run('globalThis.FormData=class{get(key){return {weighted:"true",failover:"true",nightly:"false",quietMinutes:"123"}[key]}}');const version=page.run('dialogVersion');
 for(const trigger of ['button','Enter']){let prevented=false;await page.node('#dialog-form').onsubmit({preventDefault(){prevented=true},target:{querySelector(){return {disabled:false}}}});assert.equal(prevented,true,trigger);assert.equal(writes.length,0);assert.equal(page.run('dialogVersion'),version);assert.equal(page.node('#balancing-transfer-times').value,'02:00，13:00');}
 page.node('#balancing-transfer-times').value='02:00';await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});assert.equal(writes.length,1);assert.equal(writes[0].path,'/api/admin/balancing');assert.equal(writes[0].body.quietMinutes,123);assert.equal(page.node('#modal').open,true);assert.match(page.node('#modal-content').innerHTML,/负载均衡/);
});


test('主设置保存期间锁定时点与编辑控件，失败后按原状态恢复',async()=>{
 let release;const writes=[],state={...snapshot(),balancing:{settings:{weighted:true,failover:true,nightly:true,quietMinutes:30},transfers:{times:['02:00'],version:2,next:1}}};const page=await ui((path,options)=>{if(options.method==='PATCH'){writes.push(path);return new Promise(resolve=>release=()=>resolve(response({error:{message:'合成主保存失败'}},503)));}return response(state)});page.run('admin=true;state='+JSON.stringify(state)+';globalThis.FormData=class{get(key){return {weighted:"true",failover:"true",nightly:"true",quietMinutes:"123"}[key]}}');await page.click('balancing-settings');const editable={disabled:false},readonly={disabled:true};page.node('#dialog-form').querySelectorAll=()=>[editable,readonly];page.node('#balancing-transfer-times').value='02:00';const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false}}}});assert.equal(editable.disabled,true);assert.equal(readonly.disabled,true);assert.equal(page.node('#transfer-time-picker').disabled,true);assert.equal(page.node('#balancing-transfer-save').disabled,true);await page.node('#balancing-transfer-save').onclick();assert.deepEqual(writes,['/api/admin/balancing']);release();await pending;assert.equal(page.node('#modal').open,true);assert.equal(editable.disabled,false);assert.equal(readonly.disabled,true);assert.equal(page.node('#transfer-time-picker').disabled,false);assert.equal(page.node('#balancing-transfer-save').disabled,false);assert.match(page.node('#form-error').textContent,/合成主保存失败/);
});

test('API 使用范围带独立版本，留空凭据保留原 Key',async()=>{
 const writes=[],value={...snapshot(),capabilities:{...snapshot().capabilities,apiAccountScope:true},keys:[],sessions:[],accounts:managedAccounts().map(row=>row.auth_mode==='openai_api'?{...row,api_usage_scope:'explicit_api',api_scope_version:3}:row)},page=await ui((path,options)=>{if(path==='/api/admin/balancing/api-keys')return response({configuration:{enabled:true,weights:{},version:0},accounts:value.accounts.map(row=>({...row,limit_usd:null}))});if(options.method==='PATCH'){writes.push({path,body:JSON.parse(options.body)});return response({});}return response(value);});page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";');
 await page.click('api-account-settings','api-one');assert.match(page.node('#modal-content').innerHTML,/name="api_usage_scope"/);assert.match(page.node('#modal-content').innerHTML,/<option value="explicit_api" selected/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="api_weight"/);
 useSyntheticForm(page,{api_key:'',api_usage_scope:'shared'});await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.deepEqual(writes[0],{path:'/api/admin/accounts/api-one',body:{api_usage_scope:'shared',expected_api_scope_version:3}});
 assert.deepEqual(JSON.parse(page.run('JSON.stringify(apiUsageScopeFields({get:()=>"explicit_api"}))')),{api_usage_scope:'explicit_api'});
 assert.throws(()=>page.run('apiUsageScopeFields({get:()=>"forged"})'),/请选择API使用范围/);
 page.run('state.capabilities.apiAccountScope=false');assert.equal(page.run('apiUsageScopeControl()'),'');assert.deepEqual(JSON.parse(page.run('JSON.stringify(apiUsageScopeFields({get:()=>"explicit_api"}))')),{});
});

test('API 设置仅保存凭据，关闭后的迟到保存不重开弹窗',async()=>{
 const writes=[],value={...snapshot(),keys:[],sessions:[],accounts:managedAccounts()},page=await ui((path,options)=>{if(options.method==='PATCH'){writes.push({path,body:JSON.parse(options.body)});return response({});}return response(value);});page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";');
 await page.click('manage-account','api-one');assert.match(page.node('#modal-content').innerHTML,/API 设置/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/人工占比|routing-weights|api-weights/);
 await page.click('api-account-settings','api-one');assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="api_weight"/);useSyntheticForm(page,{api_key:'sk-proj-synthetic-new-key'});await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.deepEqual(writes[0],{path:'/api/admin/accounts/api-one',body:{api_key:'sk-proj-synthetic-new-key'}});
 let release;const delayed=await ui((path,options)=>options.method==='PATCH'?new Promise(resolve=>release=()=>resolve(response({}))):response(value));delayed.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";');await delayed.click('api-account-settings','api-one');useSyntheticForm(delayed,{api_key:'sk-proj-synthetic-delayed'});const pending=delayed.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);await delayed.click('close');delayed.run('modal("新的弹窗")');release();await pending;assert.equal(delayed.node('#modal-content').innerHTML,'新的弹窗');
});

test('两种API创建入口都不显示占比且忽略旧表单占比值，默认创建为0',async()=>{
 for(const capabilities of [{},{accountPackages:true}]){const value={...snapshot(),capabilities,keys:[],sessions:[]},writes=[],page=await ui((path,options)=>{if(options.method==='POST'){writes.push(JSON.parse(options.body));return response({id:'new-synthetic'});}return response(path.includes('account-packages')?packageCatalogFixture():value);});page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts"');await page.click('create-account');assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="api_weight"/);useSyntheticForm(page,{auth_mode:'openai_api',name:'合成API',api_key:'sk-proj-synthetic-create',api_weight:'50'});const form=page.node(capabilities.accountPackages?'#package-create-account-form':'#dialog-form');await form.onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.equal(writes[0].api_weight,0);}
});


test('session management groups actual state and removes duplicate refresh and snapshot explanations',async()=>{
 const page=await ui(()=>response(handoffRecord({id:null,status:'none',phase:'none'})));prepareHandoff(page);await page.click('session-actions','session');const html=page.node('#session-handoff-content').innerHTML;
 assert.match(html,/class="session-summary"/);assert.match(html,/class="session-transfer"/);assert.match(html,/session-management-actions/);assert.doesNotMatch(html,/会话状态（列表快照）|仅等待中的转移状态|data-action="handoff-refresh"/);assert.ok(page.node('#modal').classList.values.has('session-dialog'));
});
test('employee page has no duplicate refresh button and usage search shares navigation',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify({...snapshot(),keys:[]})+';tab="members";render();');assert.doesNotMatch(page.node('#content').innerHTML,/data-action="members-reload"/);
 page.run('tab="requests";recordView="usage";render()');assert.match(page.node('#content').innerHTML,/record-tabs[\s\S]*<\/div><input id="request-filter"[^>]*><\/div>/);
 page.run('recordView="types";typeStatisticsData={summary:{requests:0,outcomes:{success:0,failed:0},failureRate:null},groups:[],rows:[],pagination:{page:1,total:0,totalPages:1}};render()');assert.doesNotMatch(page.node('#content').innerHTML,/id="request-filter"/);
});


test('data pages retain existing rows with local loading feedback and busy protection',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot()));
 for(const tab of ['members','accounts','sessions','requests']){page.run('tab='+JSON.stringify(tab));const html=page.run('loadingRegion("saved rows",true,"正在读取", "test-results")');assert.match(html,/data-refresh-region/);assert.match(html,/aria-busy="true"/);assert.match(html,/inert/);assert.match(html,/saved rows/);assert.match(html,/data-loading-mask/);}
 page.run('tab="overview"');assert.match(page.run('loadingRegion("",true)'),/data-loading-mask/);
});


test('pricing uses release dates descending, unknown dates last and consistent local pagination without refetching',async()=>{
 let reads=0;const data=pricingState();data.rates=Array.from({length:55},(_,i)=>({model:'fixture-'+i,input:'1',cached:null,output:'2',release_date:i===54?'2026-11-12':i===53?'2026-11-11':i===52?'2026-02-31':null}));
 const page=await ui(()=>{reads++;return response(data);});page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('pricing-settings');let html=page.node('#modal-content').innerHTML;assert.ok(html.indexOf('<td>fixture-54</td>')<html.indexOf('<td>fixture-53</td>'));assert.equal((html.match(/<tr><td>/g)||[]).length,20);assert.match(html,/未提供/);assert.match(html,/第 1 \/ 3 页/);assert.equal(reads,1);
 await page.click('pricing-page','2');assert.match(page.node('#modal-content').innerHTML,/第 2 \/ 3 页/);assert.equal(reads,1);
 await page.run('changePageSize("pricing",50)');assert.equal((page.node('#modal-content').innerHTML.match(/<tr><td>/g)||[]).length,50);assert.match(page.node('#modal-content').innerHTML,/第 1 \/ 2 页/);assert.equal(reads,1);
 await page.run('changePageSize("pricing",100)');assert.equal((page.node('#modal-content').innerHTML.match(/<tr><td>/g)||[]).length,55);assert.equal(reads,1);await page.click('close');await page.click('pricing-page','1');assert.equal(page.node('#modal-content').innerHTML,'');assert.equal(page.run('pricingView'),null);
});

test('费率先显示轻目录，展开才读取待计价统计且保持分页',async()=>{
 const data={...pricingState(),unpricedModels:null,unpricedStatus:'not_loaded'},calls=[];let release;
 data.rates=Array.from({length:25},(_,i)=>({model:'synthetic-'+i,input:'1',cached:null,output:'2'}));
 const page=await ui(path=>{calls.push(path);return path.endsWith('view=catalog')?response(data):new Promise(resolve=>release=()=>resolve(response({unpricedStatus:'loaded',unpricedModels:[{model:'synthetic-missing',requests:3}]})));});
 page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('pricing-settings');
 assert.deepEqual(calls,['/api/admin/pricing?view=catalog']);assert.match(page.node('#modal-content').innerHTML,/synthetic-0/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/暂无待计价|0个待计价/);
 await page.click('pricing-page','2');page.node('#pricing-status').open=true;page.node('#pricing-status').ontoggle();await new Promise(setImmediate);
 assert.equal(calls.length,2);assert.match(page.node('#pricing-missing').innerHTML,/正在核对待计价/);assert.match(page.node('#modal-content').innerHTML,/第 2 \/ 2 页/);
 page.node('#pricing-status').ontoggle();assert.equal(calls.length,2);release();await new Promise(setImmediate);
 assert.match(page.node('#pricing-missing').innerHTML,/synthetic-missing：3条/);assert.match(page.node('#modal-content').innerHTML,/第 2 \/ 2 页/);assert.equal(page.run('pricingStatusOpen'),true);
});
test('费率缺费率统计失败可重试，关闭后迟到结果不覆盖新弹窗',async()=>{
 const data={...pricingState(),unpricedModels:null,unpricedStatus:'not_loaded'};let release,reads=0;
 const page=await ui(path=>path.endsWith('view=catalog')?response(data):++reads===1?response({error:{message:'合成统计失败'}},503):new Promise(resolve=>release=()=>resolve(response({unpricedStatus:'loaded',unpricedModels:[]}))));
 page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('pricing-settings');page.node('#pricing-status').open=true;page.node('#pricing-status').ontoggle();await new Promise(setImmediate);
 assert.match(page.node('#pricing-missing').innerHTML,/合成统计失败/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/暂无待计价/);
 const pending=page.click('pricing-unpriced');await new Promise(setImmediate);assert.equal(reads,2);await page.click('close');page.run('modal("new dialog")');release();await pending;assert.equal(page.node('#modal-content').innerHTML,'new dialog');
});
test('refresh preserves request DOM and updates busy protection in place',async()=>{
 let release;const data={summary:{requests:1,success:1,active:0,average_ms:1,standard:{}},pagination:{page:1,pageSize:20,total:1,totalPages:1},rows:[{id:'preserved-row',started:1,ended:2,status:'ok'}],models:[],members:[],byModel:[],byMember:[]};
 const page=await ui(()=>new Promise(resolve=>{release=()=>resolve(response({...data,summary:{...data.summary,requests:2}}));}));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";requestsData='+JSON.stringify(data)+';render()');
 const html=page.node('#content').innerHTML,states=[],inert=[];page.node('#requests-results').setAttribute=(name,value)=>states.push([name,value]);page.node('#requests-results').querySelector=selector=>selector==='.loading-region-content'?{toggleAttribute:(name,value)=>inert.push([name,value])}:null;
 const pending=page.run('loadRequests()');assert.equal(page.node('#content').innerHTML,html);assert.deepEqual(states.at(-1),['aria-busy','true']);assert.deepEqual(inert.at(-1),['inert',true]);release();await pending;assert.deepEqual(states.at(-1),['aria-busy','false']);assert.deepEqual(inert.at(-1),['inert',false]);assert.equal(page.run('requestsData.summary.requests'),2);assert.match(page.node('#content').innerHTML,/data-loading-mask/);
});

const memberRefreshPage=(id='member-one',total='42.50',patch={})=>{const value=memberPage(id,{pagination:{page:1,pageSize:20,total:2,totalPages:2},...patch});value.rows[0].standard={total};value.rows[0].standard_12h={total:'4.25'};value.rows[0].access_version=1;return value;};
async function memberRefreshFixture(){let pendingMode=false;const pending=[];const page=await ui((path,options)=>pendingMode?new Promise(resolve=>pending.push({path,signal:options.signal,release:(body,status=200)=>resolve(response(body,status))})):response(path.includes('view=list')?memberRefreshPage('member-one','42.50',{usagePending:true}):memberRefreshPage()));const state=pagedSnapshot();state.capabilities.memberListMetadata=true;page.run('admin=true;state='+JSON.stringify(state)+';tab="members";memberFilters.pageSize=20;');await page.run('loadMembers()');await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].standard.total'),'42.50');pendingMode=true;return {page,pending};}
const memberRefreshPair=pending=>({meta:pending.find(x=>x.path.includes('view=list')),usage:pending.find(x=>!x.path.includes('view=list'))});

test('同页刷新元数据先到时原金额保持且旧行不可操作，完整用量后一起更新',async()=>{
 const {page,pending}=await memberRefreshFixture();const work=page.run('loadMembers()'),{meta,usage}=memberRefreshPair(pending),metadata=memberRefreshPage('member-one','0',{usagePending:true});metadata.rows[0].enabled=0;metadata.rows[0].access_version=2;meta.release(metadata);await new Promise(setImmediate);
 assert.equal(page.run('membersData.rows[0].standard?.total'),'42.50');assert.equal(page.run('membersLoading'),true);assert.doesNotMatch(page.run('pagedMembersSection()'),/正在统计/);assert.match(page.run('pagedMembersSection()'),/data-action="member-detail"[^>]*disabled/);await page.click('members-toggle-select','member-one');assert.equal(page.run('memberSelection.size'),0);
 const latest=memberRefreshPage('member-one','43.75');latest.rows[0].enabled=0;latest.rows[0].access_version=2;usage.release(latest);assert.equal(await work,true);assert.equal(page.run('membersData.rows[0].standard.total'),'43.75');assert.equal(page.run('membersData.rows[0].enabled'),0);assert.equal(page.run('membersLoading'),false);
});

test('用量失败释放真实busy但保护旧行，统一刷新可重试成功',async()=>{
 const {page,pending}=await memberRefreshFixture();const work=page.run('loadMembers()');memberRefreshPair(pending).meta.release(memberRefreshPage('member-one','0',{usagePending:true}));await new Promise(setImmediate);memberRefreshPair(pending).usage.release({error:{message:'合成统计失败'}},503);assert.equal(await work,false);assert.equal(page.run('membersLoading'),false);assert.equal(page.run('membersRefreshStale'),true);assert.equal(page.run('membersData.rows[0].standard.total'),'42.50');assert.doesNotMatch(page.run('pagedMembersSection()'),/data-action="member-detail"[^>]*disabled/);await page.click('members-toggle-select','member-one');assert.equal(page.run('memberSelection.size'),0);
 const next=page.run('loadMembers()'),fresh=memberRefreshPair(pending.slice(2));fresh.meta.release(memberRefreshPage('member-one','0',{usagePending:true}));fresh.usage.release(memberRefreshPage('member-one','50.00'));assert.equal(await next,true);assert.equal(page.run('membersLoading'),false);assert.equal(page.run('membersRefreshStale'),false);assert.equal(page.run('membersData.rows[0].standard.total'),'50.00');
});

test('员工用量暂时失败时显示上次真实余额、费用和最近使用，重试仍保留原采集时间',async()=>{
 const {page,pending}=await memberRefreshFixture(),at=Date.UTC(2026,10,20,1),rule={scope:'employee',hours:168,limit_usd:'400.00'};
 const config={enabled:true,version:1,rules:[rule]};
 page.run('membersData.observedAt='+at+';Object.assign(membersData.rows[0],'+JSON.stringify({usage_limits:config,last_seen:at-30000,limit_usage:[{...rule,remaining_usd:'357.50'}]})+')');
 for(let index=0;index<2;index++){
  const job=page.run('loadMembers()'),pair=memberRefreshPair(pending.slice(index*2));
  const meta=memberRefreshPage('member-one','0',{observedAt:at+(index+1)*1000,usagePending:true});
  meta.rows[0].usage_limits=config;meta.rows[0].key_expiration={permanent:1};pair.meta.release(meta);await new Promise(setImmediate);
  assert.match(page.run('pagedMembersSection()'),/\$357\.50<\/strong>/);
  assert.match(page.run('memberUsageSummary(membersData.rows[0],membersData)'),/\$42\.50.*上次读取/);
  pair.usage.release({error:{message:'统计执行超时'}},503);assert.equal(await job,false);
  assert.equal(page.run('membersData.rows[0].retainedUsageAt'),at);
  const html=page.run('pagedMembersSection()');
  assert.match(html,/\$357\.50<\/strong>/);assert.match(html,/\$42\.50/);assert.ok(html.includes(page.run('date('+String(at-30000)+')')));
  assert.doesNotMatch(html,/剩余额度获取失败|>未加载</);
 }
 const next=page.run('loadMembers()'),pair=memberRefreshPair(pending.slice(4)),metadata=memberRefreshPage('member-one','0',{observedAt:at+86400000,usagePending:true});
 metadata.rows[0].usage_limits=config;pair.meta.release(metadata);await new Promise(setImmediate);
 assert.doesNotMatch(page.run('pagedMembersSection()'),/357\.50|42\.50/);
 const fresh=memberRefreshPage('member-one','47.50',{observedAt:at+86400001});fresh.rows[0].usage_limits=config;fresh.rows[0].limit_usage=[{...rule,remaining_usd:'352.50'}];
 pair.usage.release(fresh);await next;assert.match(page.run('pagedMembersSection()'),/\$352\.50<\/strong>/);assert.doesNotMatch(page.run('pagedMembersSection()'),/上次读取/);
});

test('换筛选不把旧scope金额当新结果，旧用量迟到不覆盖新页',async()=>{
 const {page,pending}=await memberRefreshFixture();const old=page.run('loadMembers()');memberRefreshPair(pending).meta.release(memberRefreshPage('member-one','0',{usagePending:true}));await new Promise(setImmediate);page.node('#members-search').oninput({target:{value:'new-filter'}});const next=page.run('loadMembers()'),fresh=memberRefreshPair(pending.slice(2));fresh.meta.release(memberRefreshPage('member-new','0',{usagePending:true}));await next;await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].id'),'member-new');assert.equal(page.run('membersData.rows[0].standard?.total'),'0');assert.match(page.run('pagedMembersSection()'),/aria-busy="true">—/);assert.doesNotMatch(page.run('pagedMembersSection()'),/999\.99|42\.50/);
 memberRefreshPair(pending).usage.release(memberRefreshPage('member-old','999.99'));await old;assert.equal(page.run('membersData.rows[0].id'),'member-new');fresh.usage.release(memberRefreshPage('member-new','25.00'));await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].standard.total'),'25.00');
});

test('换页不复用旧页scope，metadata失败保持旧值并可通过分页重新读取',async()=>{
 const {page,pending}=await memberRefreshFixture();const work=page.run('loadMembers()');memberRefreshPair(pending).meta.release({error:{message:'合成元数据失败'}},503);assert.equal(await work,false);memberRefreshPair(pending).usage.release(memberRefreshPage('member-one','999.00'));await new Promise(setImmediate);assert.equal(page.run('membersLoading'),false);assert.equal(page.run('membersRefreshStale'),true);assert.equal(page.run('membersData.rows[0].standard.total'),'42.50');
 const next=page.click('members-page','2'),fresh=memberRefreshPair(pending.slice(2)),metadata=memberRefreshPage('member-two','0',{usagePending:true,pagination:{page:2,pageSize:20,total:21,totalPages:2}});fresh.meta.release(metadata);await next;await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].id'),'member-two');assert.equal(page.run('membersData.usagePending'),true);fresh.usage.release(memberRefreshPage('member-two','13.00',{pagination:{page:2,pageSize:20,total:21,totalPages:2}}));await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].standard.total'),'13.00');
});

test('离开页面后被忽略取消的并行用量不回填',async()=>{
 const {page,pending}=await memberRefreshFixture();const work=page.run('loadMembers()');memberRefreshPair(pending).meta.release(memberRefreshPage('member-one','0',{usagePending:true}));await new Promise(setImmediate);page.run('setTab("accounts")');assert.equal(memberRefreshPair(pending).usage.signal.aborted,true);memberRefreshPair(pending).usage.release(memberRefreshPage('member-late','999.00'));await work;assert.equal(page.run('tab'),'accounts');assert.equal(page.run('membersData.rows[0].id'),'member-one');assert.equal(page.run('membersData.rows[0].standard.total'),'42.50');
});


test('同scope刷新后详情独立读取最新权限，不因统计失败被禁用',async()=>{
 const {page,pending}=await memberRefreshFixture();const work=page.run('loadMembers()');memberRefreshPair(pending).meta.release(memberRefreshPage('member-one','0',{usagePending:true}));await new Promise(setImmediate);memberRefreshPair(pending).usage.release({error:{message:'合成统计失败'}},503);await work;
 const detail=page.click('member-detail','member-one');assert.match(pending[2].path,/\/api\/admin\/members\/member-one\/keys\?/);const latest=memberRefreshPage().rows[0];latest.enabled=0;pending[2].release({member:latest,rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}});await detail;assert.equal(page.run('memberDetailData.member.enabled'),0);assert.equal(page.node('#modal').open,true);await page.click('close');
});

test('实际响应页码被clamp时不把原页完整数据套到新页',async()=>{
 const {page,pending}=await memberRefreshFixture();page.run('memberFilters.page=2;');const pageTwo=page.run('loadMembers()');const full=memberRefreshPage('member-two','21.00',{pagination:{page:2,pageSize:20,total:21,totalPages:2}});memberRefreshPair(pending).meta.release({...full,usagePending:true});memberRefreshPair(pending).usage.release(full);await pageTwo;await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].id'),'member-two');
 const next=page.run('loadMembers()'),fresh=memberRefreshPair(pending.slice(2));fresh.meta.release(memberRefreshPage('member-one','0',{usagePending:true,pagination:{page:1,pageSize:20,total:1,totalPages:1}}));await next;await new Promise(setImmediate);assert.equal(page.run('memberFilters.page'),1);assert.equal(page.run('membersData.rows[0].id'),'member-one');assert.equal(page.run('membersData.usagePending'),true);fresh.usage.release(memberRefreshPage('member-one','12.00',{pagination:{page:1,pageSize:20,total:1,totalPages:1}}));await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].standard.total'),'12.00');
});

test('设备摘要仅展示登记和使用数量，不将IP或认证计数当作设备标识',async()=>{
 const page=await ui(()=>response({}));
 assert.equal(page.run('deviceSummary({registered_devices:0,ips:5,unverified_requests:9})'),'尚未登记设备');
 assert.equal(page.run('deviceSummary({registered_devices:3,used_devices:2,unverified_requests:9})'),'登记 3 · 近7天使用 2');
 assert.match(page.run('deviceSummary({registered_devices:3},{pending:true})'),/使用统计加载中/);
 assert.match(page.run('deviceSummary({registered_devices:3},{error:true})'),/使用统计未加载/);
 assert.equal(page.run('deviceSummary({})'),'设备信息未加载');
});


test('首页USD趋势独立读取并保留两位小数和未知覆盖，不读取上游凭据',async()=>{
 const start=Date.UTC(2026,10,6,16),data={...snapshot(),usageWindow:{start,end:start+7*86400000},capabilities:{overviewCost:true}};
 const paths=[],page=await ui(path=>{paths.push(path);return response({view:'overview-cost',usageWindow:data.usageWindow,daily:[{day:'2026-11-07',standard:{total:12.345,unmetered:1}}]});});
 page.run('admin=true;state='+JSON.stringify(data)+';tab="overview";render();');await new Promise(setImmediate);
 assert.deepEqual(paths,['/api/admin/state?view=overview-cost&people=none']);const chart=page.node('#overview-cost-chart').innerHTML;
 assert.match(chart,/\$12\.35/);assert.match(chart,/含待核对记录/);assert.equal((chart.match(/class="bar-col"/g)||[]).length,7);assert.doesNotMatch(page.node('#content').innerHTML,/上游连接/);
});

test('正文员工筛选展开才读员工，使用行内分页且员工名称转义',async()=>{
 const paths=[],page=await ui(path=>{paths.push(path);return response({rows:[{id:'employee-a',name:'<img src=x>'}],pagination:{page:1,totalPages:1}});});prepareRecordingAdmin(page);
 page.run('render();');assert.equal(paths.length,0);assert.match(page.node('#content').innerHTML,/recording-member-dropdown/);assert.doesNotMatch(page.node('#content').innerHTML,/选择员工/);
 page.node('#recording-member-dropdown').open=true;await page.run('openRecordingMemberPicker()');assert.equal(paths.length,1);assert.match(page.node('#recording-member-picker').innerHTML,/&lt;img src=x&gt;/);assert.equal(page.node('#modal').open,false);
 await page.click('recording-member-select','employee-a');assert.equal(page.run('recordingAdminFilters.member'),'employee-a');assert.equal(page.run('recordingAdminFilters.memberLabel'),'<img src=x>');assert.equal(page.node('#modal').open,false);
});


test('总览刷新在请求数不变时重新读取结算及人工核对金额，柱高重绘单位一致',async()=>{
 const start=Date.UTC(2026,10,6,16),data={...snapshot(),usageWindow:{start,end:start+7*86400000},capabilities:{overviewCost:true}};let reads=0;
 const page=await ui(path=>path.includes('view=overview-cost')?response({view:'overview-cost',usageWindow:data.usageWindow,daily:[{day:'2026-11-07',standard:{total:++reads===1?null:reads===2?2:3,unmetered:reads===1?1:0}}]}):response(data));
 page.run('admin=true;state='+JSON.stringify(data)+';tab="overview";render();');await new Promise(setImmediate);assert.equal(reads,1);assert.match(page.node('#overview-cost-chart').innerHTML,/含待核对记录/);
 await page.run('refresh()');await new Promise(setImmediate);assert.equal(reads,2);assert.match(page.node('#overview-cost-chart').innerHTML,/\$2\.00/);
 await page.run('refresh(true,"state:overview")');await new Promise(setImmediate);assert.equal(reads,3);assert.match(page.node('#overview-cost-chart').innerHTML,/\$3\.00/);
 assert.match(source,/bar\.style\.height=bar\.dataset\.height\+'%'/);assert.doesNotMatch(source,/bar\.style\.height=bar\.dataset\.height\+'px'/);
});


test('创建未分类员工使用明确自定义规则，模型目录不读取全局费率配置',async()=>{
 let sent;const calls=[],catalog={types:[],models:['gpt-6.1-sol','gpt-6.1-luna']},page=await ui((path,options)=>{calls.push(path);if(path==='/api/admin/members'&&options.method==='POST'){sent=JSON.parse(options.body);return response({error:{message:'合成保留表单'}},409);}return response(catalog);});
 page.run('admin=true;state='+JSON.stringify(pagedSnapshot()));await page.click('create-member');assert.match(page.node('#modal-content').innerHTML,/<option value="unclassified">未分类<\/option>/);page.node('[name="type_id"]').value='unclassified';page.node('[name="type_id"]').onchange({target:{value:'unclassified'}});assert.equal(page.node('[name="models_mode"]').value,'custom');assert.equal(page.node('[name="limits_mode"]').value,'custom');assert.equal(page.node('#typed-member-custom').open,true);assert.equal(page.node('#type-model-config').disabled,false);
 page.run('globalThis.FormData=class{get(key){return {name:"未分类合成员工",type_id:"unclassified",days:"0",models_mode:"custom",limits_mode:"custom",model_policy_mode:"limited",allowed_models:"gpt-6.1-sol",type_limits_enabled:"true"}[key]??null;}getAll(key){return {limit_model:["gpt-6.1-sol"],limit_hours:["24"],limit_usd:["20"]}[key]||[];}}');await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.equal(sent.type_id,null);assert.equal(Object.hasOwn(sent,'expected_type_version'),false);assert.deepEqual(sent.allowed_models,['gpt-6.1-sol']);assert.deepEqual(sent.usage_limits,{enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'20'}]});assert.equal(calls.includes('/api/admin/pricing'),false);
});
test('类型限额使用模型下拉并保留现值，删除类型只显示一个入口',async()=>{
 const page=await ui(()=>response({})),type={id:'type-one',code:'A',name:'合成类型',enabled:1,version:1,configured:true,default_version:1,defaults:{allowed_models:null,usage_limits:{enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'20'}]}}};page.run('admin=true;showTypeEditor('+JSON.stringify(type)+',[],["gpt-6.1-sol","gpt-6.1-luna"])');const html=page.run('typeLimitRowsHtml(typeEditor.type.defaults.usage_limits.rules)');assert.match(html,/<select name="limit_model" required>/);assert.match(html,/<option value="gpt-6.1-sol" selected>/);assert.match(html,/value="gpt-6.1-luna"/);assert.doesNotMatch(html,/<input name="limit_model"/);assert.equal((page.node('#modal-content').innerHTML.match(/删除类型/g)||[]).length,1);
});

test('删除员工需确认，成功移除员工与Key缓存并清除批量选择',async()=>{
 const member={id:'delete-member',name:'合成删除员工',enabled:1,usage_limits:{enabled:false,rules:[]}},key={id:'delete-key',member_id:member.id,prefix:'synthetic',enabled:1},before={...snapshot(),members:[member],keys:[key]},writes=[];
 const page=await ui((path,options)=>{if(options.method==='DELETE'){writes.push(path);return response({ok:true});}return response({...snapshot(),keys:[]});});page.run('admin=true;state='+JSON.stringify(before)+';memberSelection.set("delete-member",{id:"delete-member"});renderMemberDetail("delete-member")');assert.match(page.node('#modal-content').innerHTML,/data-action="remove-member"/);
 await page.click('remove-member',member.id);assert.equal(writes.length,0);assert.match(page.node('#modal-content').innerHTML,/历史使用记录保留/);await page.click('confirm-remove-member',member.id);assert.deepEqual(writes,['/api/admin/members/'+member.id]);assert.equal(page.run('memberSelection.has("delete-member")'),false);assert.equal(page.run('state.members.length'),0);assert.equal(page.run('state.keys.length'),0);assert.equal(page.node('#modal').open,false);
});
test('员工有在途请求删除失败时保留员工与确认界面',async()=>{
 const member={id:'busy-member',name:'合成在途员工',enabled:1},page=await ui(()=>response({error:{message:'该员工仍有请求正在处理'}},409));page.run('admin=true;state='+JSON.stringify({...snapshot(),members:[member],keys:[]}));await page.click('remove-member',member.id);await page.click('confirm-remove-member',member.id);assert.equal(page.run('state.members.length'),1);assert.equal(page.node('#modal').open,true);assert.match(page.node('#modal-content').innerHTML,/确认删除/);assert.match(page.node('#toast').textContent,/仍有请求/);
});

test('显式应用类型默认覆盖个人及Key例外，保留例外须明确选择，所有入口仅生成预览',async()=>{
 for(const mode of ['single','selected','type','preserve']){
  const writes=[],page=await ui((path,options)=>{
   if(options.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return response({id:'synthetic-batch'});}
   return response(path==='/api/admin/member-types'?typeCatalog():batchRecord());
  });
  page.node('#dialog-form').querySelector=()=>({textContent:''});
  page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{memberTypes:true},members:[{id:'synthetic-member',usage_type_id:'usage-a'}]}));
  if(mode==='single')await page.click('member-batch-settings','synthetic-member');
  else if(mode==='type')await page.click('apply-member-type','usage-a');
  else await page.run('configureMemberBatch({member_ids:["synthetic-member"]},"usage-a")');
  const html=page.node('#modal-content').innerHTML;
  assert.match(html,/<option value="overwrite" selected>应用目标默认/);
  assert.match(html,/保留个人及Key例外，这些项目不应用目标默认/);
  assert.equal(writes.length,0);
  useSyntheticForm(page,{batch_type:'usage-a',batch_models:'apply',batch_limits:'apply',batch_classify:'keep',batch_overwrite:mode==='preserve'?'keep':'overwrite'});
  await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
  assert.equal(writes.length,1);assert.equal(writes[0].path,'/api/admin/member-config-batches/preview');
  assert.equal(writes[0].body.overwrite_exceptions,mode!=='preserve');assert.equal(writes[0].body.models,true);assert.equal(writes[0].body.limits,true);assert.equal(writes[0].body.classify,false);
  assert.deepEqual(writes[0].body.scope,mode==='type'?{type_id:'usage-a'}:{member_ids:['synthetic-member']});
 }
});


test('新应用默认不重算已保存的保留例外预览，读取旧快照不提交执行',async()=>{
 const old=batchRecord({operation:{overwrite_exceptions:false,models:true,limits:true}}),before=old.items[0].before_config;
 before.keys=[{id:'synthetic-key',allowed_models:null,model_source:{kind:'legacy'}}];
 old.items[0].desired_config=structuredClone(before);old.items[0].exceptions=[{component:'models',source:'retained',action:'preserved'},{component:'limits',source:'legacy',action:'preserved'},{component:'key',key_id:'synthetic-key',source:'legacy',action:'preserved'}];
 const calls=[],page=await ui((path,options)=>{calls.push({path,method:options.method});return response(old);});page.run('admin=true;state='+JSON.stringify(snapshot()));await page.click('member-batch-open','synthetic-batch');
 assert.equal(calls.length,1);assert.equal(calls[0].method,'GET');
 const html=page.node('#member-batch-content').innerHTML;assert.match(html,/员工共享限额：明确不限额 → 明确不限额/);assert.match(html,/固定 1 个 Key；将更新 0 个/);assert.match(html,/个人／Key例外 3 项/);
 assert.equal(page.run('memberBatchView.record.operation.overwrite_exceptions'),false);assert.equal(JSON.parse(page.run('JSON.stringify(memberBatchView.record.items[0].desired_config)')).keys[0].model_source.kind,'legacy');
});


test('新登录立即隔离持久Cookie恢复，另一部门首屏失败和后续切页不展示旧身份',async()=>{
 for(const timing of ['before-login','after-login']){
  let releaseRestored,releaseLogin,releaseNew;const identityA={role:'department_admin',department_id:'department-a',department_name:'合成A'},identityB={role:'department_admin',department_id:'department-b',department_name:'合成B'},old={...snapshot(),members:[{id:'private-a',name:'A专属敏感员工'}],keys:[],totals:{requests:731,success:1}};let stateReads=0;
  const page=await ui(path=>{if(path==='/api/auth/session')return response({authenticated:true,identity:identityA});if(path==='/api/auth/login')return new Promise(resolve=>releaseLogin=()=>resolve(response({ok:true,identity:identityB})));if(path.startsWith('/api/admin/state')){stateReads++;return new Promise(resolve=>{if(stateReads===1)releaseRestored=()=>resolve(response(old));else releaseNew=()=>resolve(response({error:{message:'B首屏合成失败'}},503));});}return response({});},{restore:true});
  assert.ok(releaseRestored);if(timing==='before-login'){releaseRestored();await new Promise(setImmediate);assert.match(page.node('#content').innerHTML,/731/);}
  page.node('#admin-input').value='synthetic-b';const pending=page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});assert.equal(page.run('state'),null);assert.equal(page.run('pageStateCache.size'),0);assert.equal(page.node('#content').innerHTML,'');assert.equal(page.node('#modal-content').innerHTML,'');
  if(timing==='after-login'){releaseRestored();await new Promise(setImmediate);assert.equal(page.run('state'),null);assert.equal(page.node('#content').innerHTML,'');}
  releaseLogin();await new Promise(setImmediate);assert.equal(page.run('departmentView'),'department-b');assert.equal(page.run('state'),null);assert.equal(page.run('pageStateCache.size'),0);releaseNew();await pending;assert.match(page.node('#content').innerHTML,/B首屏合成失败/);assert.doesNotMatch(page.node('#content').innerHTML,/731|A专属/);
  page.run('setTab("members")');await new Promise(setImmediate);assert.equal(page.run('state'),null);assert.equal(page.run('pageStateCache.size'),0);assert.doesNotMatch(page.node('#content').innerHTML,/731|A专属/);
 }
});

test('冷预读员工详情离页取消，返回后迟到Key不能恢复旧弹窗',async()=>{
 let release,signal;const page=await ui((path,options)=>path.includes('/keys?')?new Promise(resolve=>{signal=options.signal;release=()=>resolve(response({member:memberPage().rows[0],rows:[{id:'private-key',full_key:'synthetic-private-key'}],pagination:{page:1,pageSize:20,total:1,totalPages:1}}));}):response(memberPage()));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab="members";');await page.run('loadMembers()');const pending=page.click('member-detail','member-one');await new Promise(setImmediate);assert.equal(page.run('dialogPending'),true);assert.equal(page.node('#modal').open,true);page.run('setTab("overview")');assert.equal(signal.aborted,true);assert.equal(page.run('memberDetailView'),null);assert.equal(page.run('dialogPending'),false);page.run('setTab("members")');release();await pending;assert.equal(page.node('#modal').open,false);assert.doesNotMatch(page.node('#modal-content').innerHTML,/synthetic-private-key/);assert.equal(page.run('memberDetailData'),null);
});

test('state成功而必要请求或历史失败时保留失败状态，重试列表成功才恢复在线',async()=>{
 for(const view of ['requests','history'])for(const cold of [false,true]){
  let failing=true;const base={...snapshot(),keys:[]},request={summary:{requests:19,active:0},rows:[],models:[],members:[],byModel:[],byMember:[],pagination:{page:1,pageSize:20,total:19,totalPages:1}},history={accounts:[],rows:[],pagination:{page:1,pageSize:20,total:17,totalPages:1}},page=await ui(path=>path.startsWith('/api/admin/state')?response(base):failing?response({error:{message:'合成必要列表失败'}},503):response(view==='history'?history:request));
  page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";render();tab='+JSON.stringify(view)+';recordView="requests";');if(!cold)page.run(view==='history'?'historyData='+JSON.stringify(history)+';render()':'requestsData='+JSON.stringify(request)+';render()');const before=page.node('#content').innerHTML;
  await page.run('refresh()');assert.match(page.run('pageReadError'),/合成必要列表失败/);assert.match(page.node('#connection').textContent,/失败|异常/);if(!cold)assert.equal(page.node('#content').innerHTML.replace(/aria-busy="(?:true|false)"|\binert\b/g,''),before.replace(/aria-busy="(?:true|false)"|\binert\b/g,''));else{assert.doesNotMatch(page.node('#content').innerHTML,/overview-controls/);assert.match(page.node('#page-read-feedback').innerHTML,/重试/);}assert.doesNotMatch(page.node('#content').innerHTML,/正在读取/);failing=false;assert.equal(await page.run('refresh()'),true);assert.equal(page.run('pageReadError'),'');assert.equal(page.node('#connection').textContent,'服务在线');assert.match(page.node('#content').innerHTML,view==='history'?/系统操作历史/:/19/);
 }
});

test('费用刷新失败保留旧图并显示陈旧提示和局部重试，成功才清除错误',async()=>{
 let failing=true,reads=0;const base={...snapshot(),capabilities:{overviewCost:true},usageWindow:{start:Date.UTC(2026,10,1),end:Date.UTC(2026,10,8)}},cost={view:'overview-cost',usageWindow:base.usageWindow,daily:[{day:'2026-11-01',standard:{total:'42.50'}}]};const page=await ui(path=>{assert.match(path,/view=overview-cost/);reads++;return failing?response({error:{message:'合成费用503'}},503):response({...cost,daily:[{day:'2026-11-01',standard:{total:'57.25'}}]});});page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";overviewCostData='+JSON.stringify(cost)+';');await page.run('loadOverviewCost()');let html=page.run('overviewCostChart()');assert.match(html,/42.50/);assert.match(html,/合成费用503/);assert.match(html,/保留上次成功结果/);assert.match(html,/overview-cost-retry/);failing=false;await page.click('overview-cost-retry');html=page.run('overviewCostChart()');assert.equal(reads,2);assert.match(html,/57.25/);assert.doesNotMatch(html,/合成费用503|保留上次成功结果/);assert.equal(page.run('overviewCostError'),'');
});


test('同页系统二级页和请求统计页切换也取消隐藏预读弹窗',async()=>{
 for(const target of ['connection-view','request-statistics-tab']){
  let release,signal;const page=await ui((path,options)=>path.includes('/members/')?new Promise(resolve=>{signal=options.signal;release=()=>resolve(response({member:memberPage().rows[0],rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}}));}):response({summary:{requests:0},rows:[],models:[],members:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}}));page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';tab='+JSON.stringify(target==='connection-view'?'playground':'requests')+';recordView="requests";');const pending=page.click('member-detail','member-one');await new Promise(setImmediate);assert.equal(page.run('dialogPending'),true);await page.click(target,target==='connection-view'?'guide':'model');assert.equal(signal.aborted,true);assert.equal(page.run('dialogPending'),false);release();await pending;assert.equal(page.node('#modal').open,false);assert.equal(page.run('memberDetailView'),null);
 }
});


test('历史类型双向切换以已确认类型解释旧行，失败保留原结果且重试完成原子替换',async()=>{
 const audit={accounts:[],rows:[{id:1,at:1,action:'account.check',detail:{account:'synthetic-account'}}],pagination:{page:1,pageSize:20,total:1,totalPages:1}},nightly={accounts:[],rows:[{day:'2026-11-14',started:1,status:'completed'}],pagination:{page:1,pageSize:20,total:1,totalPages:1}};
 for(const initial of ['nightly','audit']){
  let release,failing=false,delay=false;const reads=[],page=await ui(path=>{reads.push(path);const kind=new URL(path,'http://synthetic').searchParams.get('kind'),data=kind==='nightly'?nightly:audit;return delay?new Promise(resolve=>release=()=>resolve(failing?response({error:{message:'合成历史类型失败'}},503):response(data))):response(data);});page.run('admin=true;state='+JSON.stringify({...snapshot(),keys:[]})+';tab="history";historyFilters.kind='+JSON.stringify(initial));assert.equal(await page.run('loadHistory()'),true);const next=initial==='nightly'?'audit':'nightly';delay=true;failing=true;page.run('historyFilters.kind='+JSON.stringify(next));const pending=page.run('loadHistory()');assert.equal(reads.length,2);assert.equal(page.run('historyResolvedFilters.kind'),initial);assert.match(page.node('#content').innerHTML,initial==='nightly'?/查看批次/:/account.check|检查订阅登录/);assert.doesNotMatch(page.node('#content').innerHTML,/正在查询历史/);release();assert.equal(await pending,false);assert.equal(page.run('historyResolvedFilters.kind'),initial);assert.equal(page.run('historyLoading'),false);failing=false;const retry=page.run('loadHistory()');release();assert.equal(await retry,true);assert.equal(page.run('historyResolvedFilters.kind'),next);assert.match(page.node('#content').innerHTML,next==='nightly'?/查看批次/:/account.check|检查订阅登录/);
 }
});

test('统一刷新state失败与历史成功的两种完成顺序均保留失败直到整轮重试成功',async()=>{
 for(const order of ['state-first','history-first']){
  let releaseState,releaseHistory,failing=true;const base={...snapshot(),keys:[]},history={accounts:[],rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}},page=await ui(path=>failing?new Promise(resolve=>{if(path.startsWith('/api/admin/state'))releaseState=()=>resolve(response({error:{message:'synthetic state outage'}},503));else releaseHistory=()=>resolve(response(history));}):response(path.startsWith('/api/admin/state')?base:history));page.run('admin=true;state='+JSON.stringify(base)+';tab="history";historyData='+JSON.stringify(history)+';render()');const pending=page.run('refresh()');assert.ok(releaseState);assert.ok(releaseHistory);if(order==='state-first'){releaseState();await pending;assert.match(page.run('pageReadError'),/state outage/);releaseHistory();}else{releaseHistory();await new Promise(setImmediate);releaseState();await pending;}await new Promise(setImmediate);assert.match(page.run('pageReadError'),/state outage/);assert.match(page.node('#connection').textContent,/失败|异常/);assert.equal(page.run('historyLoading'),false);failing=false;assert.equal(await page.run('refresh()'),true);assert.equal(page.run('pageReadError'),'');assert.equal(page.node('#connection').textContent,'服务在线');
 }
});

test('旧冷弹窗读取失败不能覆盖离页后或同页新预读弹窗，当前失败仍可见',async()=>{
 for(const leave of [false,true]){
  let oldRelease,newRelease;const page=await ui(path=>new Promise(resolve=>{if(path.includes('balancing/explanation'))oldRelease=()=>resolve(response({error:{message:'旧调度读取503'}},503));else if(path.includes('pricing'))newRelease=()=>resolve(response({error:{message:'当前费率读取503'}},503));else resolve(response(snapshot()));}));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="accounts";render()');const old=page.click('routing-explanation');await new Promise(setImmediate);if(leave)page.run('setTab("overview")');const current=page.click('pricing-settings');await new Promise(setImmediate);const markup=page.node('#modal-content').innerHTML;oldRelease();await old;assert.equal(page.node('#modal-content').innerHTML,markup);assert.equal(page.run('dialogPending'),true);assert.equal(page.node('#modal').open,true);assert.doesNotMatch(page.node('#toast').textContent,/旧调度读取503/);newRelease();await current;assert.match(page.node('#modal-content').innerHTML,/当前费率读取503/);assert.equal(page.node('#modal').open,true);
 }
});


test('state与历史双失败独立保留，两种顺序下局部成功只核销自己的错误',async()=>{
 for(const order of ['state-first','history-first']){
  let releaseState,releaseHistory,mode='both-fail';const base={...snapshot(),keys:[]},history={accounts:[],rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}},page=await ui(path=>mode==='both-fail'?new Promise(resolve=>{if(path.startsWith('/api/admin/state'))releaseState=()=>resolve(response({error:{message:'state-source-failure'}},503));else releaseHistory=()=>resolve(response({error:{message:'history-source-failure'}},503));}):response(path.startsWith('/api/admin/state')?base:history));page.run('admin=true;state='+JSON.stringify(base)+';tab="history";historyData='+JSON.stringify(history)+';render()');const refresh=page.run('refresh()');if(order==='state-first'){releaseState();await refresh;releaseHistory();}else{releaseHistory();await new Promise(setImmediate);releaseState();await refresh;}await new Promise(setImmediate);assert.match(page.run('pageReadError'),/state-source-failure/);assert.match(page.run('pageReadError'),/history-source-failure/);assert.equal(page.run('pageReadErrors.size'),2);mode='success';assert.equal(await page.run('loadHistory()'),true);assert.match(page.run('pageReadError'),/state-source-failure/);assert.doesNotMatch(page.run('pageReadError'),/history-source-failure/);assert.equal(page.run('pageReadErrors.size'),1);assert.equal(await page.run('refresh()'),true);assert.equal(page.run('pageReadErrors.size'),0);assert.equal(page.node('#connection').textContent,'服务在线');
 }
});

test('统一刷新历史被新筛选取代后无提交权，新请求成功失败或待定均不被旧取消覆盖',async()=>{
 for(const terminal of ['success','failure','pending']){
  const history={accounts:[],rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}},base={...snapshot(),keys:[]};let releaseState;const reads=[],page=await ui((path,options)=>path.startsWith('/api/admin/state')?new Promise(resolve=>releaseState=()=>resolve(response(base))):new Promise(resolve=>reads.push({signal:options.signal,release:result=>resolve(result)})));page.run('admin=true;state='+JSON.stringify(base)+';tab="history";historyData='+JSON.stringify(history)+';failPageRead(Error("previous-history-failure"),"history");render()');const old=page.run('refresh()');assert.equal(reads.length,1);page.run('historyFilters.action="member.create"');const newer=page.run('loadHistory()');assert.equal(reads[0].signal.aborted,true);assert.equal(reads.length,2);if(terminal==='success')reads[1].release(response(history));if(terminal==='failure')reads[1].release(response({error:{message:'new-filter-failure'}},503));if(terminal!=='pending')await newer;releaseState();reads[0].release(response({error:{message:'obsolete-history-failure'}},503));assert.equal(await old,null);await new Promise(setImmediate);assert.doesNotMatch(page.run('pageReadError'),/obsolete-history|历史记录读取失败/);if(terminal==='success'){assert.equal(page.run('pageReadError'),'');assert.equal(page.node('#connection').textContent,'服务在线');}else{assert.match(page.run('pageReadError'),terminal==='failure'?/new-filter-failure/:/previous-history-failure/);assert.match(page.node('#connection').textContent,/失败/);}if(terminal==='pending'){assert.equal(page.run('historyLoading'),true);reads[1].release(response(history));await newer;assert.equal(page.run('pageReadError'),'');}
 }
});

test('所有读取责任者只清自身错误，其他必要来源仍保持失败，身份变化清整map',async()=>{
 const requests={summary:{requests:0,active:0},rows:[],models:[],members:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}},history={accounts:[],rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}};
 const cases=[
  ['members','tab="members"','loadMembers()',memberPage()],
  ['member-usage','tab="members";membersData='+JSON.stringify(memberPage('member-one',{usagePending:true})),'loadMembersUsage(membersData,"",authEpoch)',memberPage()],
  ['key-usage','tab="requests";recordView="usage"','loadKeyUsage()', {rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}}],
  ['requests','tab="requests";recordView="requests"','loadRequests()',requests],
  ['history','tab="history"','loadHistory()',history],
  ['type-statistics','tab="requests";recordView="types"','loadTypeStatistics()',typeStatisticsFixture()],
  ['recording-status','tab="requests";recordView="recordings"','loadRecordingAdminStatus()', {index_pending:0}],
 ];
 for(const [source,setup,read,data] of cases){
  let failing=true;const base={...pagedSnapshot(),capabilities:{...pagedSnapshot().capabilities,typeStatistics:true,recordingHistory:true}},page=await ui(()=>failing?response({error:{message:'owned-'+source}},503):response(data));page.run('admin=true;state='+JSON.stringify(base)+';'+setup+';failPageRead(Error("unrelated-state-error"),"state")');assert.equal(await page.run(read),false,source);assert.ok(page.run('pageReadErrors.has(pageReadKey('+JSON.stringify(source)+'))'),source);failing=false;assert.equal(await page.run(read),true,source);assert.equal(page.run('pageReadErrors.has(pageReadKey('+JSON.stringify(source)+'))'),false,source);assert.match(page.run('pageReadError'),/unrelated-state-error/,source);assert.doesNotMatch(page.run('pageReadError'),new RegExp('owned-'+source),source);assert.match(page.node('#connection').textContent,/失败/,source);page.run('pageReadSucceeded("state")');assert.equal(page.run('pageReadError'),'');assert.equal(page.node('#connection').textContent,'服务在线');page.run('authEpoch++;admin=false;state=null;showLogin()');assert.equal(page.run('pageReadErrors.size'),0,source);
 }
});

test('页面错误按目标scope展示，导航state成功不清其他页面错误',async()=>{
 const page=await ui(()=>response(snapshot()));page.run('admin=true;state='+JSON.stringify({...snapshot(),keys:[]})+';tab="history";failPageRead(Error("history-page-state-error"),"state");tab="accounts";syncPageReadFeedback();');assert.equal(page.run('pageReadError'),'');await page.run('refresh()');assert.equal(page.run('pageReadErrors.size'),1);page.run('tab="history";syncPageReadFeedback()');assert.match(page.run('pageReadError'),/history-page-state-error/);
});


test('总览取消类型筛选注销已退出统计错误，保留state错误且迟到旧统计不得重新登记',async()=>{
 let pending=false,release;const base={...snapshot(),capabilities:{typeStatistics:true}},page=await ui(path=>path.startsWith('/api/admin/type-statistics')?(pending?new Promise(resolve=>release=()=>resolve(response({error:{message:'obsolete-type-failure'}},503))):response({error:{message:'old-type-failure'}},503)):response(base));page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";render();overviewType="usage-a";');assert.equal(await page.run('loadTypeStatistics()'),false);page.run('failPageRead(Error("valid-state-error"),"state")');pending=true;const old=page.run('loadTypeStatistics()');page.node('#overview-type').onchange({target:{value:''}});assert.equal(page.run('pageReadErrors.has(pageReadKey("type-statistics"))'),false);assert.match(page.run('pageReadError'),/valid-state-error/);release();await old;assert.equal(page.run('pageReadErrors.has(pageReadKey("type-statistics"))'),false);assert.doesNotMatch(page.run('pageReadError'),/type-failure/);assert.equal(await page.run('refresh()'),true);assert.equal(page.run('pageReadError'),'');assert.equal(page.node('#connection').textContent,'服务在线');
});

test('新员工查询接受无需独立用量的空结果后注销用量错误，迟到旧用量不回填错误',async()=>{
 let metadata=true,usagePending=false,releaseUsage;const base={...pagedSnapshot(),capabilities:{...pagedSnapshot().capabilities,memberListMetadata:true}},page=await ui(path=>path.includes('view=list')?response(metadata?memberPage('member-one',{usagePending:true}):memberPage('',{rows:[],usagePending:false,pagination:{page:1,pageSize:20,total:0,totalPages:1}})):(usagePending?new Promise(resolve=>releaseUsage=()=>resolve(response({error:{message:'obsolete-usage-failure'}},503))):response({error:{message:'previous-usage-failure'}},503)));page.run('admin=true;state='+JSON.stringify(base)+';tab="members";');await page.run('loadMembers()');await new Promise(setImmediate);assert.equal(page.run('pageReadErrors.has(pageReadKey("member-usage"))'),true);usagePending=true;await page.run('loadMembers()');page.run('failPageRead(Error("valid-state-error"),"state");memberFilters.q="empty";');metadata=false;usagePending=false;assert.equal(await page.run('loadMembers()'),true);assert.equal(page.run('membersData.rows.length'),0);assert.equal(page.run('pageReadErrors.has(pageReadKey("member-usage"))'),false);assert.match(page.run('pageReadError'),/valid-state-error/);releaseUsage();await new Promise(setImmediate);assert.doesNotMatch(page.run('pageReadError'),/usage-failure/);assert.equal(page.run('pageReadErrors.size'),1);
});

test('新状态撤销Key用量或正文状态独立依赖时只注销退出来源并取消迟到请求',async()=>{
 for(const source of ['key-usage','recording-status']){
  let release,signal;const base={...pagedSnapshot(),capabilities:{...pagedSnapshot().capabilities,recordingHistory:true}},page=await ui((_path,options)=>new Promise(resolve=>{signal=options.signal;release=()=>resolve(response({error:{message:'obsolete-'+source}},503));}));page.run('admin=true;state='+JSON.stringify(base)+';tab="requests";recordView='+JSON.stringify(source==='key-usage'?'usage':'recordings')+';failPageRead(Error("previous-dependent-error"),'+JSON.stringify(source)+');failPageRead(Error("valid-state-error"),"state");');const old=page.run(source==='key-usage'?'loadKeyUsage()':'loadRecordingAdminStatus()');page.run('state={...state,capabilities:{...state.capabilities,pagedMembers:false,recordingHistory:false}};reconcilePageReadDependencies()');assert.equal(signal.aborted,true);assert.equal(page.run('pageReadErrors.has(pageReadKey('+JSON.stringify(source)+'))'),false);assert.match(page.run('pageReadError'),/valid-state-error/);release();await old;assert.equal(page.run('pageReadErrors.size'),1);assert.doesNotMatch(page.run('pageReadError'),/obsolete-|previous-dependent-error/);
 }
});


test('导航采用现有完整状态时注销已退出Key或正文状态来源，不清有效state错误或发额外请求',async()=>{
 for(const [source,view] of [['key-usage','usage'],['recording-status','recordings']]){
  let reads=0;const page=await ui(()=>{reads++;return response({});}),base={...snapshot(),keys:[],sessions:[],capabilities:{pagedMembers:false,recordingHistory:false}};
  page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";recordView='+JSON.stringify(view)+';render();failPageRead(Error("retired-dependent-error"),'+JSON.stringify(source)+','+JSON.stringify('requests:'+view)+');failPageRead(Error("valid-state-error"),"state",'+JSON.stringify('requests:'+view)+');setTab("requests")');await new Promise(setImmediate);
  assert.equal(reads,0,source);assert.equal(page.run('pageReadErrors.has(pageReadKey('+JSON.stringify(source)+'))'),false,source);assert.match(page.run('pageReadError'),/valid-state-error/,source);assert.doesNotMatch(page.run('pageReadError'),/retired-dependent-error/,source);
 }
});

test('同页切到非分页Key用量时注销已退出来源，保留有效state错误且不发送独立查询',async()=>{
 let reads=0;const page=await ui(()=>{reads++;return response({});}),base={...snapshot(),keys:[],sessions:[],capabilities:{pagedMembers:false}};
 page.run('admin=true;state='+JSON.stringify(base)+';tab="requests";recordView="requests";failPageRead(Error("retired-key-usage"),"key-usage","requests:usage");failPageRead(Error("valid-state-error"),"state","requests:usage")');await page.click('record-view','usage');
 assert.equal(reads,0);assert.equal(page.run('pageReadErrors.has(pageReadKey("key-usage"))'),false);assert.match(page.run('pageReadError'),/valid-state-error/);assert.doesNotMatch(page.run('pageReadError'),/retired-key-usage/);
});

test('功能401核验管理会话后保留有效登录，权限和网络错误不登出',async()=>{
 for(const status of [401,403,503]){
  let checks=0;const page=await ui(path=>path==='/api/auth/session'?response({authenticated:++checks>1}):response({error:{message:'合成功能错误'}},status),{restore:true});
  page.run('admin=true;state={preserved:true};');await assert.rejects(page.run("api('/api/admin/example')"),/合成功能错误/);
  assert.equal(page.run('admin'),true);assert.equal(page.run('state.preserved'),true);assert.equal(checks,status===401?2:1);
 }
});
test('会话核验网络失败不登出，迟到的失效核验不能撤销新登录',async()=>{
 let checks=0,release;const page=await ui(path=>path==='/api/auth/session'?++checks===1?response({authenticated:false}):new Promise(resolve=>release=()=>resolve(response({authenticated:false}))):response({error:{message:'expired'}},401),{restore:true});page.run('admin=true;state={};');const pending=page.run("api('/api/admin/example')");await new Promise(setImmediate);page.run('authEpoch++;state={newLogin:true};');release();await assert.rejects(pending,/expired/);assert.equal(page.run('admin'),true);assert.equal(page.run('state.newLogin'),true);
 let count=0;const failed=await ui(path=>{if(path==='/api/auth/session'){if(++count===1)return response({authenticated:false});throw Error('network');}return response({error:{message:'expired'}},401);},{restore:true});failed.run('admin=true;state={};');await assert.rejects(failed.run("api('/api/admin/example')"),/expired/);assert.equal(failed.run('admin'),true);
});
test('并发功能401只核验一次，503保留待核验提示和旧数据且不自动重复请求',async()=>{
 let checks=0,release;const page=await ui(path=>path==='/api/auth/session'?++checks===1?response({authenticated:false}):new Promise(resolve=>release=()=>resolve(response({error:{message:'temporary'}},503))):response({error:{message:'denied'}},401),{restore:true});page.run('admin=true;state={preserved:true};');
 const requests=[page.run("api('/api/admin/one')"),page.run("api('/api/admin/two')")],settled=Promise.all(requests.map(request=>assert.rejects(request,/denied/)));await new Promise(setImmediate);assert.equal(checks,2);assert.match(page.node('#page-read-feedback').innerHTML,/登录状态待核验/);release();await settled;
 assert.equal(page.run('admin'),true);assert.equal(page.run('state.preserved'),true);assert.equal(page.run('sessionVerificationState.status'),'failed');assert.match(page.node('#page-read-feedback').innerHTML,/上次数据.*重试核验.*重新登录/);assert.equal(page.node('#page-read-feedback').hidden,false);
 await assert.rejects(page.run("api('/api/admin/three')"),/denied/);assert.equal(checks,2);await assert.rejects(page.run("api('/api/admin/one','PATCH',{})"),/登录状态待核验/);
});
test('待核验重试合并且成功只刷新一次，闲置恢复仅重试已有失败状态',async()=>{
 let checks=0,release;const page=await ui(path=>path==='/api/auth/session'?++checks===1?response({authenticated:false}):checks===2?response({error:{message:'temporary'}},503):new Promise(resolve=>release=()=>resolve(response({authenticated:true}))):response({error:{message:'denied'}},401),{restore:true});page.run('admin=true;state={preserved:true};globalThis.refreshes=0;refresh=async()=>{refreshes++;return true};');page.event('visibilitychange');assert.equal(checks,1);
 await assert.rejects(page.run("api('/api/admin/one')"),/denied/);page.run('document.hidden=true');page.event('visibilitychange');assert.equal(checks,2);page.run('document.hidden=false');page.event('visibilitychange');const duplicate=page.run('retrySessionVerification()');await new Promise(setImmediate);assert.equal(checks,3);release();await duplicate;await new Promise(setImmediate);assert.equal(page.run('refreshes'),1);assert.equal(page.run('sessionVerificationState'),null);assert.equal(page.node('#page-read-feedback').hidden,true);page.event('visibilitychange');assert.equal(checks,3);
});
test('会话复查超时明确待核验，服务端确认失效才退出',async()=>{
 let checks=0;const page=await ui((path,options)=>path==='/api/auth/session'?++checks===1?response({authenticated:false}):checks===2?new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Object.assign(Error('aborted'),{name:'AbortError'})))):response({error:{message:'expired'}},401):response({error:{message:'denied'}},401),{restore:true});page.run('admin=true;state={preserved:true};');const request=page.run("api('/api/admin/one')"),rejected=assert.rejects(request,/denied/);await new Promise(setImmediate);const timers=page.timers.filter(timer=>timer.delay===30000&&timer.active);timers.at(-1).fn();await rejected;
 assert.equal(page.run('admin'),true);assert.match(page.node('#page-read-feedback').innerHTML,/暂无法核验/);await page.click('session-verify');assert.equal(page.run('admin'),false);assert.equal(page.run('state'),null);assert.equal(page.node('#login').classList.values.has('hidden'),false);
});
test('重新登录选择后旧核验503或失效响应不能覆盖新身份',async()=>{
 for(const result of ['503','false']){let checks=0,release;const page=await ui(path=>path==='/api/auth/session'?++checks===1?response({authenticated:false}):new Promise(resolve=>release=()=>resolve(result==='503'?response({error:{message:'temporary'}},503):response({authenticated:false}))):response({error:{message:'denied'}},401),{restore:true});page.run('admin=true;state={old:true};');const request=page.run("api('/api/admin/one')"),rejected=assert.rejects(request,/denied/);await new Promise(setImmediate);await page.click('session-relogin');page.run('authEpoch++;admin=true;state={newLogin:true};');release();await rejected;assert.equal(page.run('admin'),true);assert.equal(page.run('state.newLogin'),true);assert.equal(page.run('sessionVerificationState'),null);assert.equal(page.node('#page-read-feedback').hidden,true);}
});
test('管理读取超时保留会话并给出可重试错误，写请求不添加读取超时',async()=>{
 const page=await ui((_path,options)=>new Promise((_resolve,reject)=>options.signal?.addEventListener('abort',()=>reject(Object.assign(Error('aborted'),{name:'AbortError'})))));page.run('admin=true;state={};');const pending=page.run("api('/api/admin/example')");const assertion=assert.rejects(pending,/读取超时/);page.timers.find(timer=>timer.delay===30000&&timer.active).fn();await assertion;assert.equal(page.run('admin'),true);
});
test('切换页面读取时不禁用整个内容容器，失败提供独立重试入口',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot())+';renderedPageScope="overview:";tab="requests";recordView="requests";preservePageWhileReading();');assert.equal(page.node('#content').inert,false);assert.match(page.node('#page-read-feedback').innerHTML,/正在加载/);page.run('failPageRead(Error("合成超时"),"requests")');assert.match(page.node('#page-read-feedback').innerHTML,/重试/);
});

test('公司管理员仅能通过公共账号管理弹窗读改订阅及自动额外额度',async()=>{
 const calls=[];
 const stateValue={...snapshot(),view:'accounts-meta',capabilities:{companyPool:true,companyPoolAccountPackages:true,accountPackages:false},accounts:[
  {id:'public',name:'公共订阅',department_id:'department-company-pool',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',auto_extra_usage:false},
  {id:'private',name:'部门订阅',department_id:'dept-a',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'}]};
 const page=await ui((path,options)=>{
  calls.push({path,method:options.method,payload:options.body?JSON.parse(options.body):undefined});
  if(path.endsWith('/subscription'))return response({monthly_usd:80,version:1});
  if(path==='/api/admin/company-pool/accounts/public'&&options.method==='PATCH'){
   stateValue.accounts[0].auto_extra_usage=true;
   return response({auto_extra_usage:true});
  }
  return response(stateValue);
 });
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";tab="accounts";state='+JSON.stringify(stateValue));
 await page.click('manage-account','private');
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/订阅月费|自动消耗额外额度/);
 await page.click('package-account','private');
 assert.equal(calls.length,0);
 await page.click('manage-account','public');
 assert.match(page.node('#modal-content').innerHTML,/订阅月费/);
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/套餐设置/);
 assert.match(page.node('#modal-content').innerHTML,/account-setting-actions[^>]*>.*订阅月费.*aria-checked="false"[^>]*>额外额度 · 关/);
 await page.click('account-auto-extra','public');
 assert.deepEqual(calls.find(call=>call.method==='PATCH'),{path:'/api/admin/company-pool/accounts/public',method:'PATCH',payload:{auto_extra_usage:true}});
 assert.match(page.node('#modal-content').innerHTML,/aria-checked="true"[^>]*>额外额度 · 开/);
 await page.click('package-account','public');
 assert.match(page.node('#subscription-price-content').innerHTML,/value="80.00"/);
 assert.ok(calls.some(call=>call.path==='/api/admin/company-pool/accounts/public/subscription'&&call.method==='GET'));
});
test('账号列表展示已保存月费，额度共享范围只在账号管理显示',async()=>{
 const page=await ui(()=>response({}));const base={...snapshot(),capabilities:{accountPackages:true},accounts:[{id:'a',name:'合成订阅',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',subscription_monthly_usd:200}]};page.run('admin=true;state='+JSON.stringify(base)+';tab="accounts";render()');assert.match(page.node('#content').innerHTML,/订阅 \$200\.00\/月/);assert.doesNotMatch(page.node('#content').innerHTML,/额度共享范围|供应方额度/);page.run('openAccountManagement("a")');assert.doesNotMatch(page.node('#modal-content').innerHTML,/额度共享范围|普通计量桶/);
});

test('首次进入使用数据立即提供分类导航，请求明细不等待会话查询且隔离迟到回包',async()=>{
 let releaseSession,sessionSignal;const reads=[];
 const light={...snapshot(),view:'overview',keys:[],sessions:[],capabilities:{pagedMembers:true,sessionStateView:true,sessionFilters:true}};
 const rows={summary:{requests:1,success:1,active:0,average_ms:1,standard:{}},pagination:{page:1,pageSize:20,total:1,totalPages:1},rows:[{id:'target-request',started:1,ended:2,status:'ok'}],models:[],members:[],byModel:[],byMember:[]};
 const page=await ui((path,options)=>{reads.push(path);if(path.startsWith('/api/admin/state')){sessionSignal=options.signal;return new Promise(resolve=>releaseSession=()=>resolve(response({...light,view:'sessions',sessions:[{id:'late-session'}]})));}return response(rows);});
 page.run('admin=true;state='+JSON.stringify(light)+';tab="overview";render()');
 const content=page.node('#content');let navigation=null;content.querySelector=selector=>selector==='.record-navigation'?navigation:null;const insert=content.insertAdjacentHTML.bind(content);content.insertAdjacentHTML=(position,html)=>{insert(position,html);navigation={dataset:{pageScope:'sessions:'},children:[]};};
 page.run('setTab("usage")');assert.match(content.innerHTML,/data-action="record-view"[^>]+data-id="requests"/);assert.equal(content.inert,false);assert.equal(page.run('tab'),'sessions');assert.equal(reads.length,1);
 page.run('pageReadErrors.set(pageReadKey("state","sessions:"),{scope:"sessions:",source:"state",message:"旧会话错误"})');
 await page.click('record-view','requests');await new Promise(setImmediate);assert.equal(sessionSignal.aborted,true);assert.ok(reads.some(path=>path.startsWith('/api/admin/requests')));assert.ok(!reads.some(path=>path.startsWith('/api/admin/keys')));assert.equal(page.run('recordView'),'requests');assert.equal(page.run('requestsData.rows[0].id'),'target-request');assert.equal(page.run('pageReadError'),'');
 releaseSession();await new Promise(setImmediate);assert.equal(page.run('tab'),'requests');assert.equal(page.run('state.view'),'overview');assert.match(content.innerHTML,/target-request/);assert.doesNotMatch(content.innerHTML,/late-session/);
});

test('员工列表按服务端能力选择轻量用量查询，元数据和缓存筛选范围保持原口径',async()=>{
 for(const metadata of [false,true])for(const profile of ['table','list']){
  const paths=[],page=await ui(path=>{paths.push(path);return response(memberPage('member-one',path.includes('view=list')?{usagePending:true}:{}));});
  const base=pagedSnapshot();base.capabilities.memberListMetadata=metadata;if(profile==='table')base.capabilities.memberListUsageTable=true;page.run('admin=true;state='+JSON.stringify(base)+';tab="members";memberFilters.q="synthetic";');await page.run('loadMembers()');await new Promise(setImmediate);
  const queries=paths.filter(path=>path.startsWith('/api/admin/members?')).map(path=>new URL(path,'http://test').searchParams);
  assert.equal(queries.filter(p=>p.get('view')==='list').length,metadata?1:0);assert.ok(queries.filter(p=>!p.has('view')).every(p=>p.get('usage_profile')===profile));assert.ok(queries.filter(p=>p.has('view')).every(p=>!p.has('usage_profile')));assert.ok(queries.every(p=>p.get('q')==='synthetic'));
  assert.equal(page.run('memberDataScopes.get(membersData).includes("usage_profile")'),false);
  if(metadata){await page.run('loadMembersUsage(membersData,memberParams().toString(),authEpoch)');assert.equal(new URL(paths.at(-1),'http://test').searchParams.get('usage_profile'),profile);}
 }
});

test('跨工作区待加载立即移除旧账号表，仅保留新页导航和一处加载反馈，失败不恢复旧表',async()=>{
 const page=await ui(()=>response({})),base={...snapshot(),view:'accounts',capabilities:{sessionStateView:true},accounts:[{id:'old-account',name:'旧账号标识',kind:'codex',enabled:1,state:'ready'}]};page.run('admin=true;state='+JSON.stringify(base)+';tab="accounts";render()');assert.match(page.node('#content').innerHTML,/account-pool-results|旧账号标识/);
 page.run('tab="sessions";render()');assert.doesNotMatch(page.node('#content').innerHTML,/account-pool-results|旧账号标识|account-pool-filters/);assert.match(page.node('#content').innerHTML,/data-action="record-view"/);assert.match(page.node('#content').innerHTML,/usage-initial-results/);assert.equal(page.node('#page-read-feedback').hidden,true);assert.equal(page.node('#content').inert,false);
 page.run('failPageRead(Error("合成会话读取失败"),"state");render()');assert.doesNotMatch(page.node('#content').innerHTML,/account-pool-results|旧账号标识/);assert.match(page.node('#page-read-feedback').innerHTML,/合成会话读取失败|重试/);assert.match(page.node('#content').innerHTML,/data-action="record-view"/);
});
test('同页面等待仍保留旧表，已有局部遮罩时不重复显示顶部加载提示',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="accounts";renderedPageScope="accounts:";');page.node('#content').innerHTML='<div id="account-pool-results" class="data-refresh-region" aria-busy="true">保留旧账号表</div>';page.node('#content').querySelector=selector=>selector==='.data-refresh-region[aria-busy="true"]'?{}:null;
 page.run('preservePageWhileReading()');assert.match(page.node('#content').innerHTML,/保留旧账号表/);assert.equal(page.node('#page-read-feedback').hidden,true);page.run('failPageRead(Error("合成读取失败"),"state")');assert.equal(page.node('#page-read-feedback').hidden,false);assert.match(page.node('#page-read-feedback').innerHTML,/合成读取失败|重试/);
});

test('平台离线指南分两部分覆盖按角色上手与模型demo，不带内部资料或运行私密数据',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state={endpoint:"https://gateway.example.test/v1",accounts:[{api_key:"sk-synthetic-private-upstream"}],keys:[{full_key:"hg_synthetic_private_employee"}]};');const html=page.run('platformGuideDocument(state.endpoint)');
 for(const text of ['第一部分：从登录到完成首次使用','第二部分：模型选择与初始化 demo','管理员完成第1—3步','普通员工领取员工 Key 后从第4步开始','团队／管理员登录密钥','员工访问 Key','上游 OpenAI 官方 API Key','Codex 订阅','检查Key','API Key 优先','Windows PowerShell','WSL / Bash','model_catalog_json','Harbor 连接成功','Hello, Harbor','GPT-6.2 Sol','GPT-6.2 Astra','2026-10-29','反馈→确认→保存→检索','模型共享限额','image2 图片生成与编辑'])assert.ok(html.includes(text),text);
 assert.match(html,/npm\.cmd --version[\s\S]*npm\.cmd install -g @openai\/codex[\s\S]*codex\.cmd --version/);assert.ok(html.includes('无需放宽系统执行策略'));assert.match(html,/cd harbor-codex-demo\ncodex\.cmd/);
 for(const text of ['Node.js 官方下载页','24.x LTS','.msi','重新打开一个PowerShell','uname -m','x86_64','aarch64','Linux安装步骤','Codex 官方下载与安装入口','桌面安装不等于WSL已安装CLI','npm --version'])assert.ok(html.includes(text),text);
 assert.match(html,/model_catalog_url = &quot;https:\/\/gateway\.example\.test\/v1\/codex\/models&quot;/);assert.match(html,/删除或注释已有顶层 <code>model_catalog_json<\/code>/);assert.match(html,/<details><summary>旧版 Codex 不支持远程目录时的临时办法<\/summary>[\s\S]*ConvertFrom-Json -ErrorAction Stop[\s\S]*WriteAllText[\s\S]*ExpandProperty slug/);
 assert.match(html,/Get-AppxPackage -Name OpenAI.Codex[\s\S]*client_version=[\s\S]*EscapeDataString/);
 assert.match(html,/client_output=\$\(codex --version\)[\s\S]*--data-urlencode &quot;client_version=\$\{BASH_REMATCH\[1\]\}/);
 assert.match(html,/下载脚本.*单独交付员工 Key/);
 assert.match(html,/powershell\.exe -NoProfile -ExecutionPolicy Bypass -File \.&#92;harbor-codex-setup\.ps1[\s\S]*仅作用于本次运行 Harbor 接入脚本的 PowerShell 进程[\s\S]*bash \.\/harbor-codex-setup\.sh[\s\S]*输入内容会隐藏[\s\S]*完全退出 Codex[\s\S]*重新读取获准模型/);
 assert.match(html,/WSL 需要能调用 Windows PowerShell.*CODEX_HOME/);
 assert.match(html,/Windows 桌面包 <code>26\.1111\.2228\.0<\/code>.*0\.169\.0-alpha\.11\.1.*WSL CLI <code>0\.169\.1<\/code>/);
 assert.match(html,/团队账号池 → 池占比/);
 for(const company of [true,false]){const guide=page.run('platformGuideDocument(state.endpoint,'+company+')');assert.match(guide,/公司池设为 100% 时，普通请求需要新选账号就使用公司账号/);assert.match(guide,/授权绑定部门、员工 Key 和上游账号/);for(const label of ["管理设置 → 下载平台文档","Harbor-团队使用指南.html","系统管理 → 接入说明","harbor-codex-setup.ps1","使用类型管理","配置已选员工","生成固定目标预览","查看逐人结果"])assert.ok(guide.includes(label),label);assert.match(guide,/gpt-6\.2-sol/);assert.match(guide,/gpt-6\.2-astra/);assert.doesNotMatch(guide,/五种模型怎样选|GPT-6\.1 Terra/);}
 assert.match(html,/团队自有订阅账号有可用重置卡时/);
 assert.doesNotMatch(html,/公司池切换检查|公共池订阅权重|在全局视图生成加密配置包|部门可设正文保留期/);
 assert.match(html,/Windows 使用 PowerShell 版并追加 <code>-Restore "实际私有备份目录"<\/code>，WSL 用 <code>--restore "实际私有备份目录"<\/code>/);
 assert.match(html,/Windows 使用 PowerShell 版并追加 <code>-LegacyLocalCatalog<\/code>，WSL 用 <code>--legacy-local-catalog<\/code>.*同一参数重新运行脚本刷新/);
 assert.ok(html.indexOf('使用前告知')<html.indexOf('第一部分：从登录到完成首次使用'));assert.ok(html.indexOf('第一部分：从登录到完成首次使用')<html.indexOf('第二部分：模型选择与初始化 demo'));
 assert.match(html,/<td>403／达到模型共享限额<\/td><td>[^<]*重置窗口/);assert.match(html,/<td>参考金额为空<\/td><td>[^<]*只累计已计价金额[^<]*不因此拒绝新请求/);assert.doesNotMatch(html,/409／剩余额度暂不可算/);
 assert.match(html,/default-src 'none'/);assert.doesNotMatch(html,/<script|<iframe|<img|<link|gitlab|resources\/company|sk-synthetic-private-upstream|hg_synthetic_private_employee|173\.208|sichuang/i);assert.doesNotMatch(html,/<(?:form|input|button)\b/);assert.match(html,/C:&#92;Users&#92;YOUR_USER&#92;\.codex&#92;harbor-models\.json/);
 for(const link of html.matchAll(/href="([^"]+)"/g))assert.ok(link[1].startsWith('#')||link[1].startsWith('https://developers.openai.com/')||link[1]==='https://nodejs.org/en/download'||link[1]==='https://openai.com/codex/',link[1]);
 await page.click('download-platform-guide');assert.equal(page.downloads.at(-1),'Harbor-团队使用指南.html');assert.equal(page.node('#modal').open,false);
 assert.throws(()=>page.run('platformGuideDocument("https://user:private@gateway.example.test/v1")'));assert.throws(()=>page.run('platformGuideDocument("https://gateway.example.test/v1?key=private")'));
});

test('平台文档按当前管理范围下载，公司进入团队后下载团队指南',async()=>{
 const page=await ui(()=>response({}));page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};state={endpoint:'https://gateway.example.test/v1'}");
 for(const [scope,company] of [['global',true],['team-a',false]]){
   page.run('departmentView='+JSON.stringify(scope));
   const html=page.run('platformGuideDocument(state.endpoint)');
   assert.match(html,company?/<title>Harbor 公司管理指南<\/title>/:/<title>Harbor 团队使用指南<\/title>/);
   assert.doesNotMatch(html,/后台继续结算，额度内可继续请求/);
   if(company){
     assert.match(html,/公司账号池 → 添加公司公共账号/);
     assert.match(html,/部门管理 → 池占比.*覆盖不足时保存会被拦截/);
     assert.match(html,/7 日上限按最近连续 168 小时/);
     assert.match(html,/公司管理员可在全局视图生成加密配置包.*离线恢复由运维执行/);
     assert.match(html,/公司范围的管理设置调整正文保留期/);
   }else{
     assert.match(html,/团队账号池 → 添加账户/);
     assert.doesNotMatch(html,/生成加密配置包|添加公司公共账号|公司池切换检查/);
   }
   for(const common of ['使用前告知','Windows PowerShell','WSL / Bash','image2 图片生成与编辑','Hello, Harbor','直连（DIRECT）'])assert.ok(html.includes(common),common);
   await page.click('download-platform-guide');
   assert.equal(page.downloads.at(-1),company?'Harbor-公司管理指南.html':'Harbor-团队使用指南.html');
 }
});

test('已有页面错误banner的查询不再重复全局toast，操作通知仍保留',async()=>{
 const cases=[['state','tab="accounts";','refresh()'],['members','tab="members";','loadMembers()'],['key-usage','tab="requests";recordView="usage";','loadKeyUsage()'],['requests','tab="requests";recordView="requests";','loadRequests()'],['history','tab="history";','loadHistory()'],['type-statistics','tab="requests";recordView="types";','loadTypeStatistics()'],['recording-status','tab="requests";recordView="recordings";','loadRecordingAdminStatus()']];
 for(const [source,setup,read] of cases){
  const page=await ui(()=>response({error:{message:'page-read-'+source}},504)),base={...pagedSnapshot(),endpoint:'http://synthetic.invalid',capabilities:{...pagedSnapshot().capabilities,typeStatistics:true,recordingHistory:true}};
  page.run('admin=true;state='+JSON.stringify(base)+';'+setup);assert.equal(await page.run(read),false,source);assert.match(page.node('#page-read-feedback').innerHTML,new RegExp('page-read-'+source));assert.match(page.node('#page-read-feedback').innerHTML,/data-action="retry-workspace"/);assert.equal(page.node('#toast').textContent,'',source);
  page.run('toast("操作已保存")');assert.equal(page.node('#toast').textContent,'操作已保存');page.run('setTab("overview")');assert.equal(page.node('#toast').textContent,'操作已保存',source);
 }
});

test('离页后的迟到查询失败不会弹全局toast或覆盖当前页错误反馈',async()=>{
 for(const [source,setup,read] of [['state','tab="accounts";','refresh()'],['members','tab="members";','loadMembers()'],['key-usage','tab="requests";recordView="usage";','loadKeyUsage()'],['requests','tab="requests";recordView="requests";','loadRequests()'],['history','tab="history";','loadHistory()'],['type-statistics','tab="requests";recordView="types";','loadTypeStatistics()'],['recording-status','tab="requests";recordView="recordings";','loadRecordingAdminStatus()']]){
  let release,first=true;const base={...pagedSnapshot(),endpoint:'http://synthetic.invalid',capabilities:{...pagedSnapshot().capabilities,typeStatistics:true,recordingHistory:true}},page=await ui(()=>{if(first){first=false;return new Promise(resolve=>release=()=>resolve(response({error:{message:'late-page-read-'+source}},504)));}return response(base);});
  page.run('admin=true;state='+JSON.stringify(base)+';'+setup+';toast("操作已保存")');const pending=page.run(read);assert.ok(release,source);page.run('setTab("overview")');release();await pending;await new Promise(setImmediate);assert.equal(page.run('tab'),'overview');assert.equal(page.run('pageReadError'),'',source);assert.doesNotMatch(page.node('#page-read-feedback').innerHTML,/late-page-read/);assert.equal(page.node('#toast').textContent,'操作已保存',source);
 }
});

test('统计查询失败后切换或重选统计Tab会重读而不是被旧汇总锁住',async()=>{
 for(const target of ['model','member_name']){
  let fail=false;const paths=[],data={rows:[],pagination:{page:1,pageSize:20,total:0,totalPages:1},summary:{requests:0,standard:{}},byModel:[],byMember:[],models:[],members:[]};
  const page=await ui(path=>{paths.push(path);return fail?response({error:{message:'synthetic statistics failure'}},504):response(data);});
  page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="requests";recordView="requests";');await page.run('loadRequests()');fail=true;await page.click('request-statistics-tab','model');
  page.run('requestsFilters.model="changed-model";');await page.run('loadRequests()');assert.equal(page.run('pageDataReady()'),true);
  assert.match(page.node('#content').innerHTML,/data-action="requests-reload"/);
  assert.match(page.node('#page-read-feedback').innerHTML,/synthetic statistics failure/);
  fail=false;const before=paths.length;await page.click('request-statistics-tab',target);assert.equal(paths.length,before+1);assert.match(paths.at(-1),/view=summary/);assert.equal(page.run('pageDataReady()'),true);assert.equal(page.run('requestStatisticsTab'),target);assert.equal(page.run('pageReadError'),'');assert.match(page.node('#content').innerHTML,new RegExp('aria-selected="true" data-action="request-statistics-tab" data-id="'+target+'"'));
 }
});

test('首页普通刷新不会取消同一身份与时间窗口的慢消耗查询',async()=>{
 const pending=[],base={...snapshot(),capabilities:{overviewCost:true},usageWindow:{start:Date.UTC(2026,10,1),end:Date.UTC(2026,10,8)}};
 const page=await ui((path,options)=>new Promise(resolve=>pending.push({path,signal:options.signal,resolve})));
 page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";render();');
 assert.match(page.node('#content').innerHTML,/id="overview-cost-chart"/);assert.match(page.node('#content').innerHTML,/正在加载消耗统计/);
 page.run('overviewCostRevision++;state.totals.requests++;void loadOverviewCost();');
 assert.equal(pending.length,1);assert.equal(pending[0].signal.aborted,false);
 pending[0].resolve(response({view:'overview-cost',usageWindow:base.usageWindow,daily:[{day:'2026-11-01',standard:{total:12}}]}));await new Promise(setImmediate);
 assert.match(page.node('#overview-cost-chart').innerHTML,/\$12\.00/);assert.equal(page.run('overviewCostController'),null);
});

test('首页消耗窗口或登录身份变化仍取消旧查询且不接受迟到结果',async()=>{
 for(const change of ['state.usageWindow={start:Date.UTC(2026,10,2),end:Date.UTC(2026,10,9)}','authEpoch++']){
  const pending=[],base={...snapshot(),capabilities:{overviewCost:true},usageWindow:{start:Date.UTC(2026,10,1),end:Date.UTC(2026,10,8)}};
  const page=await ui((path,options)=>new Promise(resolve=>pending.push({signal:options.signal,resolve})));
  page.run('admin=true;state='+JSON.stringify(base)+';tab="overview";');const old=page.run('loadOverviewCost()');page.run(change);const current=page.run('loadOverviewCost()');
  assert.equal(pending[0].signal.aborted,true);assert.equal(pending.length,2);
  pending[0].resolve(response({view:'overview-cost',usageWindow:base.usageWindow,daily:[{day:'2026-11-01',standard:{total:999}}]}));await old;assert.equal(page.run('overviewCostData'),null);
  const window=page.run('state.usageWindow');pending[1].resolve(response({view:'overview-cost',usageWindow:window,daily:[]}));await current;assert.equal(page.run('overviewCostData.daily.length'),0);
 }
});

test('账号先显示元数据，慢费用不阻塞管理且不取消或重复自动刷新',async()=>{
 const metadata=accountMetadataSnapshot(),pending=[],reads=[];metadata.capabilities.typeStatistics=true;const page=await ui((path,options)=>{reads.push(path);if(path.includes('view=accounts-meta'))return response(metadata);if(path.includes('view=accounts&'))return new Promise(resolve=>pending.push({resolve,signal:options.signal}));return response({...snapshot(),view:'overview',capabilities:metadata.capabilities,usageWindow:metadata.usageWindow});});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),view:'overview',capabilities:metadata.capabilities,usageWindow:metadata.usageWindow})+';tab="accounts";');
 assert.equal(await page.run('refresh()'),true);assert.equal(pending.length,1);assert.equal(page.run('stateNeedsPageData()'),false);assert.match(page.node('#content').innerHTML,/合成账号最新名称/);assert.doesNotMatch(page.node('#content').innerHTML,/费用与权重更新中/);assert.doesNotMatch(page.node('#content').innerHTML,/\$0\.00/);
 await page.click('manage-account','account-one');assert.match(page.node('#modal-content').innerHTML,/合成账号最新名称/);await page.click('close');
 await page.run('automaticRefresh()');await page.run('automaticRefresh()');assert.equal(reads.length,2);assert.equal(pending[0].signal.aborted,false);
 const details=accountDetailSnapshot(metadata);details.accounts[0].name='旧名称不得覆盖';details.accounts[0].quota_json='旧快照';details.accounts.push({...details.accounts[0],id:'removed-account'});
 pending[0].resolve(response(details));await new Promise(setImmediate);assert.equal(page.run('state.accounts.length'),1);assert.equal(page.run('state.accounts[0].name'),'合成账号最新名称');assert.equal(page.run('state.accounts[0].quota_json'),metadata.accounts[0].quota_json);assert.equal(page.run('state.accounts[0].standard.total'),42.5);assert.equal(page.run('state.usagePending'),false);assert.equal(page.run('state.balancingPending'),false);assert.match(page.node('#content').innerHTML,/\$42\.50/);
});

test('旧服务账号页沿用完整读取，不请求不存在的元数据视图',async()=>{
 const metadata=accountMetadataSnapshot(),full=accountDetailSnapshot(metadata);delete full.capabilities.accountListMetadata;const calls=[],page=await ui(path=>{calls.push(path);return response(full);});page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:full.capabilities})+';tab="accounts";');await page.run('refresh()');assert.equal(calls.length,1);assert.match(calls[0],/view=accounts(?:&|$)/);assert.doesNotMatch(calls[0],/accounts-meta/);assert.equal(page.run('state.accounts[0].standard.total'),42.5);
});

test('账号费用失败保留账号且不记零，普通刷新可恢复',async()=>{
 const metadata=accountMetadataSnapshot(),pending=[];const page=await ui(path=>path.includes('accounts-meta')?response(metadata):new Promise(resolve=>pending.push(resolve)));page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:metadata.capabilities})+';tab="accounts";');await page.run('refresh()');pending[0](response({error:{message:'合成费用读取失败'}},503));await new Promise(setImmediate);
 assert.equal(page.run('state.accounts.length'),1);assert.equal(page.run('Object.hasOwn(state.accounts[0],"standard")'),false);assert.doesNotMatch(page.node('#content').innerHTML,/合成费用读取失败|保留上次费用|account-details-retry/);assert.doesNotMatch(page.node('#content').innerHTML,/\$0\.00/);
 await page.run('refresh()');assert.equal(pending.length,2);pending[1](response(accountDetailSnapshot(metadata)));await new Promise(setImmediate);assert.equal(page.run('state.accounts[0].standard.total'),42.5);
});

test('账号元数据只保留同身份同窗口旧费用，读取失败后保留表格',async()=>{
 for(const change of ['same','identity','window']){
  const metadata=accountMetadataSnapshot(),full=accountDetailSnapshot(metadata);let release;const page=await ui(path=>path.includes('accounts-meta')?response(change==='window'?{...metadata,usageWindow:{start:2000,end:3000}}:metadata):new Promise(resolve=>release=resolve));
  page.run('admin=true;state='+JSON.stringify(full)+';tab="accounts";cachePageState(state);'+(change==='identity'?'authEpoch++;':''));await page.run('refresh()');assert.equal(page.run('state.accounts[0].standard?.total'),change==='same'?42.5:undefined);assert.doesNotMatch(page.node('#content').innerHTML,/费用与权重更新中/);if(change==='same')assert.match(page.node('#content').innerHTML,/\$42\.50/);
  release(response({error:{message:'合成终止读取'}},503));await new Promise(setImmediate);assert.doesNotMatch(page.node('#content').innerHTML,/合成终止读取|保留上次费用|account-details-retry/);if(change==='same')assert.match(page.node('#content').innerHTML,/\$42\.50/);page.run('stopAccountDetails()');
 }
});

test('账号旧费用响应在切页、换身份或更新元数据后均不能覆盖当前状态',async()=>{
 for(const change of ['navigation','identity','metadata']){
  let metadata=accountMetadataSnapshot();const pending=[],page=await ui((path,options)=>path.includes('accounts-meta')?response(metadata):path.includes('view=accounts&')?new Promise(resolve=>pending.push({resolve,signal:options.signal})):response({...snapshot(),view:'overview',capabilities:metadata.capabilities,usageWindow:metadata.usageWindow}));page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:metadata.capabilities})+';tab="accounts";');await page.run('refresh()');
  if(change==='navigation')page.run('setTab("overview")');
  if(change==='identity')page.run('authEpoch++;showLogin();admin=true;state='+JSON.stringify({...snapshot(),view:'overview',capabilities:metadata.capabilities,usageWindow:metadata.usageWindow})+';tab="overview";');
  if(change==='metadata'){metadata={...metadata,accounts:[{...metadata.accounts[0],id:'account-new',name:'替换后的账号'}]};await page.run('refresh()');assert.equal(pending.length,2);}
  assert.equal(pending[0].signal.aborted,true);pending[0].resolve(response(accountDetailSnapshot(accountMetadataSnapshot())));await new Promise(setImmediate);
  if(change==='metadata'){assert.equal(page.run('state.accounts[0].id'),'account-new');assert.equal(page.run('state.accounts[0].standard'),undefined);pending[1].resolve(response(accountDetailSnapshot(metadata)));await new Promise(setImmediate);assert.equal(page.run('state.accounts[0].id'),'account-new');}else{assert.equal(page.run('tab'),'overview');assert.equal(page.run('state.accounts.length'),0);}
 }
});

test('账号配置编辑重新核验完整配置，不能把元数据缺字段保存为关闭',async()=>{
 for(const failure of [false,true]){
  const metadata=accountMetadataSnapshot(),pending=[],page=await ui(path=>{assert.match(path,/view=accounts&people=none/);return new Promise(resolve=>pending.push(resolve));});page.run('admin=true;state='+JSON.stringify(metadata)+';tab="accounts";');const work=page.click('balancing-settings');assert.equal(pending.length,1);assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="nightly"/);
  pending[0](failure?response({error:{message:'配置未取得'}},503):response(accountDetailSnapshot(metadata)));await work;
  if(failure){assert.match(page.node('#modal-content').innerHTML,/配置未取得/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/name="nightly"|<form/);}else{assert.match(page.node('#modal-content').innerHTML,/<option value="true" selected>开启<\/option>/);assert.match(page.node('#modal-content').innerHTML,/name="quietMinutes"[^>]*value="5"/);}
 }
});

test('账号写操作取消旧费用响应，不能回写已变更账号状态',async()=>{
 const metadata=accountMetadataSnapshot(),pending=[];const page=await ui((path,options)=>options.method==='PATCH'?response({ok:true}):path.includes('accounts-meta')?response(metadata):new Promise(resolve=>pending.push({resolve,signal:options.signal})));page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:metadata.capabilities})+';tab="accounts";');await page.run('refresh()');await page.run('api("/api/admin/accounts/account-one","PATCH",{enabled:false})');assert.equal(pending[0].signal.aborted,true);pending[0].resolve(response(accountDetailSnapshot(metadata)));await new Promise(setImmediate);assert.equal(page.run('state.accounts[0].standard'),undefined);assert.equal(page.run('accountDetailsController'),null);
});

test('账号元数据套餐策略优先于旧均衡缓存且缓存不能改绑登录身份',async()=>{
 const metadata=accountMetadataSnapshot(),full=accountDetailSnapshot(metadata);const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(full)+';cachePageState(state);authEpoch++;cachePageState(state);globalThis.next='+JSON.stringify({...metadata,accountPackagePolicy:{enabled:true,version:9}})+';state=mergeAccountMetadata(next,state);');assert.equal(page.run('state.accounts[0].standard'),undefined);page.run('state.balancing='+JSON.stringify(full.balancing));assert.equal(page.run('packagePolicyState().enabled'),true);assert.equal(page.run('packagePolicyState().version'),9);
});


test('正文显式查询有局部等待反馈，首屏不查询，失败保留已有结果',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>release=resolve));prepareRecordingAdmin(page);page.run('render()');assert.equal(release,undefined);assert.match(page.node('#content').innerHTML,/id="recording-results"[^>]*aria-busy="false"/);
 page.run('recordingAdminFilters.q="合成"');const pending=page.run('loadRecordingAdminQuery(true)');assert.match(page.node('#content').innerHTML,/id="recording-results"[^>]*aria-busy="true"/);assert.match(page.node('#content').innerHTML,/data-loading-mask" role="status">正在加载/);
 release(response(recordingSearchPage()));await pending;assert.match(page.node('#content').innerHTML,/合成中文问题/);const retry=page.run('loadRecordingAdminQuery(true)');assert.match(page.node('#content').innerHTML,/合成中文问题/);assert.match(page.node('#content').innerHTML,/id="recording-results"[^>]*aria-busy="true"/);release(response({error:{message:'合成正文暂时失败'}},503));await retry;assert.match(page.node('#content').innerHTML,/合成正文暂时失败/);assert.match(page.node('#content').innerHTML,/合成中文问题/);assert.match(page.node('#content').innerHTML,/id="recording-results"[^>]*aria-busy="false"/);
});

test('修改正文筛选取消在途查询，同时解除结果遮罩与旧结果禁用',async()=>{
 let release,reads=0;const page=await ui(()=>{reads++;return new Promise(resolve=>release=resolve);});prepareRecordingAdmin(page);page.run('recordingAdminData='+JSON.stringify(recordingSearchPage())+';recordingAdminFilters.q="旧问题"');const work=page.run('loadRecordingAdminQuery(true)');let busy='true',inert=true;page.node('#recording-results').setAttribute=(name,value)=>{if(name==='aria-busy')busy=value;};page.node('#recording-results').querySelector=()=>({toggleAttribute(name,value){if(name==='inert')inert=value;}});page.run('recordingAdminFilters.q="新问题";invalidateRecordingQuery()');assert.equal(busy,'false');assert.equal(inert,false);assert.equal(reads,1);assert.equal(page.run('recordingAdminLoading'),false);release(response(recordingSearchPage({items:[]})));await work;assert.equal(page.run('recordingAdminData.items.length'),1);
});


test('账号详情在管理弹窗内完成，关闭后成功补绘金额、失败保留表格',async()=>{
 for(const failure of [false,true]){
  const metadata=accountMetadataSnapshot();let release;const page=await ui(path=>path.includes('accounts-meta')?response(metadata):new Promise(resolve=>release=resolve));page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:metadata.capabilities})+';tab="accounts";');await page.run('refresh()');await page.click('manage-account','account-one');const modal=page.node('#modal-content').innerHTML;release(failure?response({error:{message:'弹窗期间费用失败'}},503):response(accountDetailSnapshot(metadata)));await new Promise(setImmediate);assert.equal(page.node('#modal-content').innerHTML,modal);assert.equal(page.run('accountDetailsRenderPending'),true);await page.click('close');assert.equal(page.run('accountDetailsRenderPending'),false);if(failure){assert.doesNotMatch(page.node('#content').innerHTML,/弹窗期间费用失败|保留上次费用|account-details-retry/);assert.match(page.node('#content').innerHTML,/合成账号最新名称/);}else{assert.match(page.node('#content').innerHTML,/\$42\.50/);assert.doesNotMatch(page.node('#content').innerHTML,/费用与权重更新中/);}
 }
});


test('慢弹窗保留上次内容并局部遮罩，冷打开也有等待反馈且关闭清理',async()=>{
 const page=await ui(()=>response(snapshot()));page.run('admin=true;');
 page.run('modal("<h2>已有配置</h2><p>旧配置值</p>");modal("<h2>下一步</h2><p>正在读取…</p>")');
 assert.equal(page.node('#modal').open,true);assert.equal(page.node('#modal-content').hidden,true);assert.equal(page.node('#modal-waiting').hidden,false);assert.match(page.node('#modal-waiting').innerHTML,/旧配置值/);assert.match(page.node('#modal-waiting').innerHTML,/inert/);assert.match(page.node('#modal-waiting').innerHTML,/正在加载/);
 page.node('#modal-content').innerHTML='<h2>读取完成</h2><p>新配置值</p>';page.run('revealPendingDialog()');assert.equal(page.node('#modal-content').hidden,false);assert.equal(page.node('#modal-waiting').hidden,true);assert.equal(page.node('#modal-waiting').innerHTML,'');
 await page.click('close');page.run('modal("<h2>冷打开</h2><p>正在读取…</p>")');assert.equal(page.node('#modal').open,true);assert.match(page.node('#modal-waiting').innerHTML,/正在加载/);await page.click('close');assert.equal(page.run('dialogPending'),false);assert.equal(page.node('#modal').open,false);assert.equal(page.node('#modal-waiting').innerHTML,'');
});

for(const kind of ['member','access'])test('批次真实结果先显示，慢员工同步独立失败重试且不重复写入：'+kind,async()=>{
 const isMember=kind==='member',viewName=isMember?'memberBatchView':'accessBatchView',open=isMember?'member-batch-open':'access-batch-open',reload=isMember?'member-batch-refresh':'access-batch-refresh',id=isMember?'synthetic-batch':'access-one',record=isMember?batchRecord({status:'completed',counts:{success:1}}):accessBatchRecord({status:'completed',counts:{success:1}});let release,reads=0,writes=0;
 const page=await ui((path,options)=>{if(options.method!=='GET')writes++;if(path.startsWith('/api/admin/members?')){reads++;return new Promise(resolve=>release=(status=200)=>resolve(response(status===200?memberPage():{error:{message:'合成员工同步失败'}},status)));}return response(record);});page.run('admin=true;state='+JSON.stringify(deviceSnapshot())+';tab="members";');
 const opened=page.click(open,id);await new Promise(setImmediate);const content=()=>page.node(isMember?'#member-batch-content':'#access-batch-content').innerHTML;assert.match(content(),isMember?/执行结束/:/已完成/);assert.match(content(),/正在同步员工列表/);assert.equal(page.run(viewName+'.loading'),false);assert.equal(reads,1);await page.click(reload);assert.equal(reads,1);release(503);await opened;await page.run(viewName+'.syncPromise');assert.match(content(),/员工列表未同步/);assert.doesNotMatch(content(),/上次快照/);assert.equal(page.run(viewName+'.error'),'');
 await page.click(reload);assert.equal(reads,2);release();await page.run(viewName+'.syncPromise');assert.equal(page.run(viewName+'.synced'),true);assert.equal(page.run(viewName+'.syncError'),'');assert.equal(writes,0);
});
for(const kind of ['member','access'])test('关闭批次后迟到员工同步不会覆盖新弹窗：'+kind,async()=>{
 const isMember=kind==='member',viewName=isMember?'memberBatchView':'accessBatchView';let release;const page=await ui(path=>path.startsWith('/api/admin/state')?new Promise(resolve=>release=()=>resolve(response(deviceSnapshot()))):response(isMember?batchRecord({status:'completed',counts:{success:1}}):accessBatchRecord({status:'completed',counts:{success:1}})));page.run('admin=true;state='+JSON.stringify(deviceSnapshot()));await page.click(isMember?'member-batch-open':'access-batch-open',isMember?'synthetic-batch':'access-one');const syncing=page.run(viewName+'.syncPromise');await page.click('close');page.run('modal("<p>新弹窗内容</p>")');release();await syncing;assert.equal(page.node('#modal-content').innerHTML,'<p>新弹窗内容</p>');assert.equal(page.run(viewName),null);
});

for(const action of ['department-key-copy','device-copy-invite'])test('管理Key与设备邀请复制兼容缺失剪贴板、权限拒绝与兼容失败：'+action,async()=>{
 for(const mode of ['missing','denied','failed','empty']){
  const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot())+';managementIdentity={role:"super_admin"};modal("<p>合成凭据</p>")');const source=action==='department-key-copy'?page.node('#department-secret'):page.node('#device-invitation');if(action==='department-key-copy')source.textContent=mode==='empty'?'':'synthetic-copy-only';else source.dataset.copyValue=mode==='empty'?'':'synthetic-copy-only';
  page.run('globalThis.copyFallbacks=0;globalThis.copyRemoved=0;navigator.clipboard='+ (mode==='denied'?'{writeText:async()=>{throw Error("denied-private")}}':'undefined')+';document.createElement=()=>({setAttribute(){},focus(){},select(){},setSelectionRange(){},remove(){copyRemoved++}});document.querySelector("#modal").append=()=>{};document.execCommand='+ (mode==='unsupported'?'undefined':mode==='throws'?'()=>{copyFallbacks++;throw Error("private-browser-error")}':'()=>{copyFallbacks++;return '+(mode==='failed'?'false':'true')+'}')+';');
  await page.click(action);const message=page.node('#toast').textContent;if(['failed','throws','unsupported'].includes(mode)){assert.match(message,/复制失败.*手动选择/);assert.doesNotMatch(message,/已复制|private-browser-error/);}else if(mode==='empty'){assert.match(message,/尚未加载/);assert.equal(page.run('copyFallbacks'),0);}else assert.match(message,/已复制/);assert.equal(page.run('copyRemoved'),mode==='empty'?0:1);assert.equal(action==='department-key-copy'?source.textContent:source.dataset.copyValue,mode==='empty'?'':'synthetic-copy-only');
 }
});

test('创建员工成功后立即展示Key，不等待员工列表同步且保留真实Key标识',async()=>{
 let writes=0;const page=await ui((path,options)=>{if(path==='/api/admin/members'&&options.method==='POST'){writes++;return response({secret:'synthetic-created-secret',keyId:'synthetic-created-key'});}return response({types:[],models:['gpt-6.1-sol']});});
 page.run('admin=true;state='+JSON.stringify(pagedSnapshot())+';globalThis.refreshStarted=false;refresh=()=>{globalThis.refreshStarted=!dialogOpen();return new Promise(resolve=>globalThis.finishRefresh=resolve);};');
 await page.click('create-member');page.run('globalThis.FormData=class{get(key){return {name:"合成新员工",type_id:"unclassified",days:"0",model_policy_mode:"all",type_limits_enabled:"false"}[key]??null;}getAll(){return [];}}');
 const submit=page.node('#dialog-form').onsubmit,event={preventDefault(){},target:{querySelector(){return {disabled:false};}}},pending=submit(event);await new Promise(setImmediate);
 assert.equal(page.run('refreshStarted'),true);assert.equal(page.node('#new-secret').textContent,'synthetic-created-secret');assert.equal(page.node('#new-secret').dataset.keyId,'synthetic-created-key');assert.match(page.node('#modal-content').innerHTML,/Key 已生成/);
 await submit(event);assert.equal(writes,1);await page.click('close');page.run('modal("other dialog");finishRefresh(false)');await pending;assert.equal(page.node('#modal-content').innerHTML,'other dialog');
});

test('创建员工请求返回前关闭或切换身份不会泄露迟到Key或重新打开弹窗',async()=>{
 for(const change of ['close();modal("other dialog")','authEpoch++;admin=false;close()']){
  let release,writes=0;const page=await ui((path,options)=>path==='/api/admin/members'&&options.method==='POST'?(writes++,new Promise(resolve=>release=()=>resolve(response({secret:'synthetic-late',keyId:'synthetic-late-key'})))):response({types:[],models:[]}));page.run('admin=true;state='+JSON.stringify(pagedSnapshot()));await page.click('create-member');useSyntheticForm(page,{name:'合成迟到',type_id:'unclassified',days:'0',model_policy_mode:'all',type_limits_enabled:'false'});const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);page.run(change);release();await pending;assert.equal(writes,1);assert.equal(page.node('#new-secret').textContent,'');assert.doesNotMatch(page.node('#modal-content').innerHTML,/Key 已生成/);
 }
});

test('新Key列表未同步时分页模式读取真实Key权限，旧模式明确未加载并在同步后复制',async()=>{
 for(const paged of [true,false]){
  const calls=[],policy={allowed_models:['gpt-6.1-sol'],usage_limits:{enabled:false,rules:[]}},page=await ui(path=>{calls.push(path);assert.equal(path,'/api/admin/keys/synthetic-new-id/policy');return response(policy);});const data={...snapshot(),keys:[],capabilities:{pagedMembers:paged}};page.run('admin=true;state='+JSON.stringify(data)+';showSecret("synthetic-new-secret",{keyId:"synthetic-new-id"})');await page.click('copy-secret');
  if(paged){assert.equal(calls.length,1);assert.match(page.copied[0],/synthetic-new-secret\n可用模型：gpt-6.1-sol/);}else{assert.equal(calls.length,0);assert.equal(page.copied.length,0);assert.match(page.node('#toast').textContent,/未加载/);page.run('state.keys=[{id:"synthetic-new-id",member_id:"synthetic-member",allowed_models:["gpt-6.1-sol"]}];state.members=[{id:"synthetic-member",usage_limits:{enabled:false,rules:[]}}]');await page.click('copy-secret');assert.match(page.copied[0],/synthetic-new-secret\n可用模型：gpt-6.1-sol/);}
 }
});

test('部门页新建入口并入分类栏，当前团队为状态且分页控件统一间距',async()=>{
 const page=await ui(()=>response({}));page.run('admin=true;state='+JSON.stringify(snapshot())+';managementIdentity={role:"super_admin"};departmentView="team-current";tab="playground";connectionView="departments";departmentPage={epoch:authEpoch,rows:[{id:"team-current",name:"当前合成团队",enabled:true,member_count:12},{id:"team-other",name:"其他合成团队",enabled:true,member_count:0}],cursors:[null],loaded:true,size:20};');
 const navigation=page.run('connectionTabs()'),table=page.run('departmentManagementContext()');assert.ok(table.includes('<th>部门人数</th>'));assert.ok(table.includes('当前合成团队</td><td>已启用</td><td>12</td>'));assert.ok(table.includes('其他合成团队</td><td>已启用</td><td>0</td>'));assert.equal((navigation.match(/data-action="department-create"/g)||[]).length,1);assert.doesNotMatch(table,/data-action="department-create"/);assert.match(table,/<span class="department-current">当前团队<\/span>/);assert.doesNotMatch(table,/data-action="department-enter" data-id="team-current"/);assert.match(table,/data-action="department-enter" data-id="team-other"/);assert.match(table,/<label class="page-size-control">每页<select id="department-page-size"/);
});

test('使用数据共享一个主内容遮罩，仅实际读取时显示，正文默认不查询',async()=>{
 const page=await ui(()=>response({}));let mask=null,added=0;const content=page.node('#content');content.querySelector=selector=>selector===':scope > .workspace-loading-mask'?mask:null;content.insertAdjacentHTML=()=>{added++;mask={hidden:false};};content.innerHTML='保留已有结果';page.run('admin=true;state='+JSON.stringify(snapshot())+';tab="sessions";sessionsLoading=true;syncWorkspaceLoadingMask()');assert.equal(mask.hidden,false);assert.equal(added,1);assert.equal(content.innerHTML,'保留已有结果');page.run('syncWorkspaceLoadingMask()');assert.equal(added,1);
 for(const [setup,clear] of [['sessionsLoading=true','sessionsLoading=false'],['tab="requests";recordView="usage";keyUsageLoading=true','keyUsageLoading=false'],['recordView="requests";requestsLoading=true','requestsLoading=false'],['recordView="types";typeStatisticsLoading=true','typeStatisticsLoading=false'],['recordView="recordings";recordingAdminLoading=true','recordingAdminLoading=false'],['recordingAdminTab="exports";recordingExportListLoading=true','recordingExportListLoading=false']]){page.run(setup+';syncWorkspaceLoadingMask()');assert.equal(mask.hidden,false,setup);page.run(clear+';syncWorkspaceLoadingMask()');assert.equal(mask.hidden,true,clear);}
 page.run('recordingAdminTab="query";recordingAdminLoading=false;foregroundRefreshVersion=refreshVersion;foregroundRefreshScope=pageScope();syncWorkspaceLoadingMask()');assert.equal(mask.hidden,true);page.run('foregroundRefreshVersion=0;foregroundRefreshScope="";tab="accounts";syncWorkspaceLoadingMask()');assert.equal(mask.hidden,true);assert.equal(added,1);
});

test('首页员工账号和系统读取统一主内容遮罩，错误仅显示重试且不显示顶部加载条',async()=>{
 const page=await ui(()=>response({}));let mask=null,added=0;const content=page.node('#content');content.querySelector=selector=>selector===':scope > .workspace-loading-mask'?mask:null;content.insertAdjacentHTML=()=>{added++;mask={hidden:false};};
 page.run('admin=true;state=null;tab="overview";render()');assert.equal(mask.hidden,false);assert.equal(page.node('#page-read-feedback').hidden,true);page.run('failPageRead(Error("合成首屏失败"),"state");render()');assert.equal(mask.hidden,true);assert.match(page.node('#page-read-feedback').innerHTML,/合成首屏失败|重试/);
 page.run('pageReadErrors.clear();pageReadError="";initialLoadError="";state='+JSON.stringify(snapshot())+';renderedPageScope=pageScope();');content.innerHTML='保留成功数据';
 for(const [setup,clear] of [['tab="overview";foregroundRefreshVersion=refreshVersion;foregroundRefreshScope=pageScope()','foregroundRefreshScope=""'],['tab="members";membersLoading=true','membersLoading=false'],['tab="accounts";foregroundRefreshVersion=refreshVersion;foregroundRefreshScope=pageScope()','foregroundRefreshScope=""'],['tab="history";historyLoading=true','historyLoading=false'],['tab="playground";connectionView="departments";managementIdentity={role:"super_admin"};departmentPage={loading:true}','departmentPage.loading=false']]){page.run(setup+';syncWorkspaceLoadingMask()');assert.equal(mask.hidden,false,setup);assert.equal(content.innerHTML,'保留成功数据');page.run(clear+';syncWorkspaceLoadingMask()');assert.equal(mask.hidden,true,clear);}
 assert.equal(added,1);page.run('admin=false;syncWorkspaceLoadingMask()');assert.equal(mask.hidden,true);
});

const officialLoginFixture=page=>{page.node('#device-link').removeAttribute=function(name){delete this[name];};return page.run('admin=true;state='+JSON.stringify({...snapshot(),accounts:[{id:'synthetic-account',name:'合成订阅',kind:'codex',state:'login'}]})+';tab="accounts";loginDialog(state.accounts[0],{userCode:"TEST-ONLY",verificationUrl:"https://auth.openai.com/codex/device",expiresAt:Date.now()+600000})');};
const pollOfficial=page=>{const timer=page.run('officialLoginWatch.timer');timer.active=false;return timer.fn();};
test('关闭官方登录弹窗后继续核对，成功立即更新账号且不关闭后来打开的弹窗',async()=>{
 let reads=0;const page=await ui(path=>{assert.equal(path,'/api/admin/accounts/synthetic-account/login');reads++;return response({state:'ready'});});officialLoginFixture(page);page.run('globalThis.synced=0;refresh=async()=>{synced++;return true};close();modal("另一个管理弹窗")');await pollOfficial(page);assert.equal(reads,1);assert.equal(page.run('state.accounts[0].state'),'ready');assert.equal(page.run('synced'),1);assert.equal(page.run('officialLoginWatch'),null);assert.equal(page.node('#modal-content').innerHTML,'另一个管理弹窗');
});
test('官方登录瞬时错误保留验证码并在官方截止内继续，明确拒绝和过期停止',async()=>{
 for(const status of [503,429,403]){let reads=0;const page=await ui(()=>{reads++;return response({error:{message:'合成读取错误'}},status);});officialLoginFixture(page);await pollOfficial(page);assert.equal(page.node('#device-code').textContent,'TEST-ONLY');if(status===403){assert.equal(page.run('officialLoginWatch'),null);continue;}assert.match(page.node('#login-status').textContent,/重新核对/);assert.ok(page.run('officialLoginWatch'));page.run('officialLoginWatch.expiresAt=Date.now()-1');await pollOfficial(page);assert.equal(reads,1);assert.equal(page.run('officialLoginWatch'),null);assert.equal(page.node('#device-code').textContent,'验证码已过期');}
});
test('官方登录取消或身份变化丢弃在途结果，切页成功不导航或刷新其他页面',async()=>{
 for(const action of ['cancel','identity','navigation']){let release,posts=0;const page=await ui((path,options)=>{if(options.method==='POST'){posts++;return response({ok:true});}return new Promise(resolve=>release=()=>resolve(response({state:'ready'})));});officialLoginFixture(page);page.run('globalThis.synced=0;refresh=async()=>{synced++;return true}');const pending=pollOfficial(page);await new Promise(setImmediate);if(action==='cancel')await page.click('cancel-login','synthetic-account');else if(action==='identity')page.run('authEpoch++;admin=false;state=null;showLogin()');else page.run('tab="overview";navigationVersion++;close();modal("其他页面弹窗")');const before=page.run('synced');release();await pending;assert.equal(page.run('synced'),before);assert.equal(page.run('officialLoginWatch'),null);if(action==='navigation'){assert.equal(page.run('tab'),'overview');assert.equal(page.node('#modal-content').innerHTML,'其他页面弹窗');assert.equal(page.run('state.accounts[0].state'),'ready');}else assert.notEqual(page.run('state?.accounts[0].state'),'ready');assert.equal(posts,action==='cancel'?1:0);}
});

test('第二个官方登录启动失败或取消失败不丢失原授权观察',async()=>{
 for(const action of ['start','cancel']){let reads=0;const page=await ui((path,options)=>options.method==='POST'?response({error:{message:'合成写入失败'}},action==='start'?409:503):(reads++,response({state:'ready'})));officialLoginFixture(page);page.run('globalThis.previousWatch=officialLoginWatch;refresh=async()=>true;state.accounts.push({id:"second",name:"合成第二账号",kind:"codex",state:"offline"})');if(action==='start')await page.click('login-account','second');else await page.click('cancel-login','synthetic-account');assert.equal(page.run('officialLoginWatch===previousWatch'),true);await pollOfficial(page);assert.equal(reads,1);assert.equal(page.run('state.accounts[0].state'),'ready');assert.equal(page.run('officialLoginWatch'),null);}
});


test('新限额元数据不被失败用量回退，剩余额度保持未知并可重试恢复',async()=>{
 const {page,pending}=await memberRefreshFixture();page.run('membersData.rows[0].usage_limits={enabled:false,rules:[],version:1};');
 const work=page.run('loadMembers()'),pair=memberRefreshPair(pending),metadata=memberRefreshPage('member-one','0',{usagePending:true});metadata.rows[0].usage_limits={enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'50.00'}],version:2};pair.meta.release(metadata);await new Promise(setImmediate);
 assert.equal(page.run('membersData.rows[0].usage_limits.version'),2);assert.match(page.run('memberLimitSummary(membersData.rows[0],membersData)'),/50.00/);assert.doesNotMatch(page.run('memberLimitSummary(membersData.rows[0],membersData)'),/未开启限额|剩余 \$0/);
 pair.usage.release({error:{message:'合成统计失败'}},503);assert.equal(await work,false);assert.equal(page.run('membersData.rows[0].usage_limits.enabled'),true);assert.match(page.run('memberLimitSummary(membersData.rows[0],membersData)'),/50.00.*剩余额度获取失败/);
 const retry=page.run('loadMembers()'),next=memberRefreshPair(pending.slice(2));next.meta.release(metadata);const complete=structuredClone(metadata);delete complete.usagePending;complete.rows[0].limit_usage=[{model:'gpt-6.1-sol',hours:24,limit_usd:'50.00',remaining_usd:'45.00'}];next.usage.release(complete);await retry;await new Promise(setImmediate);assert.match(page.run('memberLimitSummary(membersData.rows[0],membersData)'),/\$45\.00<\/strong>/);
});
test('旧配置用量迟到不覆盖新元数据限额或套用旧剩余',async()=>{
 const {page,pending}=await memberRefreshFixture();page.run('membersData.rows[0].usage_limits={enabled:true,rules:[{model:"gpt-6.1-sol",hours:24,limit_usd:"100.00"}],version:1};membersData.rows[0].limit_usage=[{model:"gpt-6.1-sol",hours:24,limit_usd:"100.00",remaining_usd:"90.00"}];');
 const work=page.run('loadMembers()'),pair=memberRefreshPair(pending),meta=memberRefreshPage('member-one','0',{usagePending:true});meta.rows[0].usage_limits={enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'50.00'}],version:2};pair.meta.release(meta);await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].limit_usage?.length??0'),0);
 const old=memberRefreshPage();old.rows[0].usage_limits={enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'100.00'}],version:1};old.rows[0].limit_usage=[{model:'gpt-6.1-sol',hours:24,limit_usd:'100.00',remaining_usd:'90.00'}];pair.usage.release(old);await work;assert.equal(page.run('membersData.rows[0].usage_limits.version'),2);assert.match(page.run('memberLimitSummary(membersData.rows[0],membersData)'),/50.00/);assert.doesNotMatch(page.run('memberLimitSummary(membersData.rows[0],membersData)'),/90.00|100.00/);
});

test('未计价仅显示数量且兼容旧接口未知剩余，不伪造余额或阻断',async()=>{
 const page=await ui(()=>response({}));page.run('globalThis.limitRow={usage_limits:{enabled:true,rules:[{model:"gpt-6.1-sol",hours:24,limit_usd:"50.00"}]},limit_usage:[{model:"gpt-6.1-sol",hours:24,limit_usd:"50.00",remaining_usd:null,unresolved:2}]};');
 assert.match(page.run('memberLimitSummary(limitRow,{})'),/剩余额度获取失败.*2条未计价/);assert.doesNotMatch(page.run('memberLimitSummary(limitRow,{})'),/请求受限|剩余 \$0/);page.run('limitRow.limit_usage[0].remaining_usd="40.00"');assert.match(page.run('memberLimitSummary(limitRow,{})'),/\$40\.00<\/strong>.*2条未计价/);
});

test('关闭员工限额成功立即使用保存回执，不等待统计刷新且旧详情不保留开启状态',async()=>{
 const previous={enabled:true,version:2,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'50'}]},saved={...previous,enabled:false,version:3,usage_pending:true};let payload;const page=await ui((path,options)=>{if(options.method==='PATCH'){payload=JSON.parse(options.body);return response(saved);}return response(path.includes('pricing')?pricingState():{...previous,usage:[]});});page.run('admin=true;state='+JSON.stringify({...snapshot(),members:[{id:'member-id',name:'合成限额',usage_limits:previous}],keys:[]})+';globalThis.refreshPending=false;refresh=()=>{refreshPending=true;return new Promise(resolve=>globalThis.finishRefresh=resolve)};');await page.click('member-limits','member-id');page.run('globalThis.FormData=class{get(name){return name==="limits_enabled"?"off":null;}getAll(){return [];}}');page.node('#member-limit-enabled').onchange({target:{value:'off'}});await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});assert.deepEqual(payload,{expected_version:2,enabled:false});assert.equal(page.run('state.members[0].usage_limits.enabled'),false);assert.equal(page.run('state.members[0].usage_limits.version'),3);assert.equal(page.run('state.members[0].limit_usage'),null);assert.equal(page.node('#toast').textContent,'员工模型限额已保存');assert.match(page.node('#modal-content').innerHTML,/未开启/);assert.equal(page.run('refreshPending'),true);page.run('finishRefresh(false)');await new Promise(setImmediate);assert.equal(page.run('state.members[0].usage_limits.enabled'),false);
});

test('限额保存迟到不覆盖新弹窗或新身份，较新配置不被旧回执回退',async()=>{
 for(const action of ['close','identity','newer']){let release;const previous={enabled:true,version:2,rules:[]},page=await ui((_path,options)=>options.method==='PATCH'?new Promise(resolve=>release=()=>resolve(response({enabled:false,version:3,rules:[],usage:[]}))):response({rates:[],...previous,usage:[]}));page.run('admin=true;state='+JSON.stringify({...snapshot(),members:[{id:'member-id',name:'合成限额',usage_limits:previous}],keys:[]})+';refresh=async()=>false;');await page.click('member-limits','member-id');useSyntheticForm(page,{limits_enabled:'off'});const pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});await new Promise(setImmediate);if(action==='close')page.run('close();modal("新弹窗")');if(action==='identity')page.run('authEpoch++;admin=false;state=null;showLogin()');if(action==='newer')page.run('state.members[0].usage_limits={enabled:true,version:4,rules:[]}');release();await pending;if(action==='close'){assert.equal(page.node('#modal-content').innerHTML,'新弹窗');assert.equal(page.run('state.members[0].usage_limits.version'),2);}if(action==='identity')assert.equal(page.run('state'),null);if(action==='newer')assert.equal(page.run('state.members[0].usage_limits.version'),4);}
});

test('分页员工保存限额立即同步列表和详情，统计待查不伪造零用量',async()=>{
 const previous={enabled:true,version:2,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'50.00'}]},member={id:'member-id',name:'合成分页员工',enabled:1,usage_limits:previous};const paths=[];
 const page=await ui((path,options)=>{paths.push(path);return response(options.method==='PATCH'?{...previous,enabled:false,version:3,usage_pending:true}:path.includes('pricing')?pricingState():{...previous,usage:[]});});
 page.run('admin=true;state='+JSON.stringify({...snapshot(),capabilities:{pagedMembers:true},members:[]})+';membersData='+JSON.stringify({rows:[member]})+';memberDetailData='+JSON.stringify({member,rows:[],pagination:{total:0,pageSize:20}})+';refresh=()=>new Promise(()=>{});');await page.click('member-limits','member-id');useSyntheticForm(page,{limits_enabled:'off'});await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.equal(page.run('membersData.rows[0].usage_limits.enabled'),false);assert.equal(page.run('memberDetailData.member.usage_limits.version'),3);assert.equal(page.run('membersData.rows[0].limit_usage'),null);assert.equal(page.run('memberDetailData.member.limit_usage'),null);assert.match(page.node('#modal-content').innerHTML,/未开启/);assert.equal(paths.some(path=>path==='/api/admin/members/member-id'),false);
});

test('保存成功的新限额不被此前发出的元数据和用量响应降级',async()=>{
 const {page,pending}=await memberRefreshFixture(),work=page.run('loadMembers()'),pair=memberRefreshPair(pending);
 page.run('membersData.rows[0].usage_limits={enabled:false,rules:[],version:3};membersData.rows[0].defaults_version=8;');
 const stale=memberRefreshPage('member-one','0',{usagePending:true});stale.rows[0].usage_limits={enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'50.00'}],version:2};pair.meta.release(stale);await new Promise(setImmediate);assert.equal(page.run('membersData.rows[0].usage_limits.enabled'),false);
 const usage=structuredClone(stale);delete usage.usagePending;pair.usage.release(usage);await work;assert.equal(page.run('membersData.rows[0].usage_limits.version'),3);assert.equal(page.run('membersData.rows[0].usage_limits.enabled'),false);
});


test('刷新会话恢复临时失败保留重试状态而非显示登录表单',async()=>{
 const page=await ui(()=>response({error:{message:'synthetic unavailable'}},503),{restore:true});assert.equal(page.run('admin'),false);assert.equal(page.node('#login').classList.values.has('hidden'),true);assert.match(page.node('#auth-restore-message').textContent,/未能恢复登录状态/);
});

test('会话恢复失败可重试成功，仅服务器确认后显示后台',async()=>{
 let calls=0;const page=await ui(path=>path==='/api/auth/session'?++calls===1?response({error:{message:'temporary'}},500):response({authenticated:true}):response(snapshot()),{restore:true});assert.equal(page.run('admin'),false);await page.node('#auth-restore-retry').onclick();assert.equal(page.run('admin'),true);assert.equal(page.node('#auth-restore').classList.values.has('hidden'),true);assert.equal(page.node('#login').classList.values.has('hidden'),true);
});
test('会话恢复仅明确未认证或401显示登录，网络失败不作未认证',async()=>{
 for(const result of ['false','401','network']){const page=await ui(()=>result==='network'?Promise.reject(Error('network')):response(result==='false'?{authenticated:false}:{error:{message:'expired'}},result==='401'?401:200),{restore:true});assert.equal(page.run('admin'),false);assert.equal(page.node('#login').classList.values.has('hidden'),result==='network');}
});
test('恢复中的迟到成功不覆盖用户重新登录选择',async()=>{
 let release;const page=await ui(()=>new Promise(resolve=>release=()=>resolve(response({authenticated:true}))),{restore:true});assert.equal(page.node('#login').classList.values.has('hidden'),true);page.node('#auth-restore-login').onclick();release();await new Promise(setImmediate);assert.equal(page.run('admin'),false);assert.equal(page.node('#login').classList.values.has('hidden'),false);
});
test('登录HTML初始禁止原生提交且不使用GET携带密码',()=>{
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');assert.match(html,/<form id="login-form"[^>]*method="post"/);assert.match(html,/<button id="login-submit"[^>]*disabled/);assert.match(html,/<div id="login" class="login-wrap hidden"/);
});

test('会话恢复超时呈现可重试错误，不显示登录或授权后台',async()=>{
 const page=await ui((_path,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Object.assign(Error('aborted'),{name:'AbortError'})))),{restore:true});const timeout=page.timers.find(timer=>timer.delay===30000&&timer.active);assert.ok(timeout);timeout.fn();await new Promise(setImmediate);assert.equal(page.run('admin'),false);assert.equal(page.node('#login').classList.values.has('hidden'),true);assert.match(page.node('#auth-restore-message').textContent,/未能恢复登录状态/);assert.equal(page.node('#auth-restore-retry').hidden,false);
});

test('首次概览未完成时切到账号池立即读取轻量元数据并拒绝旧页迟到结果',async()=>{
 const metadata=accountMetadataSnapshot(),calls=[];let release;const page=await ui((path,options)=>{calls.push({path,signal:options.signal});if(path.includes('view=overview'))return new Promise(resolve=>release=resolve);return response(path.includes('accounts-meta')?metadata:accountDetailSnapshot(metadata));});
 page.run('admin=true;state=null;applyManagementIdentity({role:"super_admin",department_id:"synthetic-team"});tab="overview";');const initial=page.run('refresh()');await new Promise(setImmediate);page.run('setTab("accounts")');await new Promise(setImmediate);
 assert.equal(calls[0].signal.aborted,true);assert.ok(calls.some(call=>call.path.includes('view=accounts-meta')));assert.ok(calls.every(call=>new URL(call.path,'http://local').searchParams.has('view')));assert.equal(page.run('state.accounts[0].id'),'account-one');
 release(response({...snapshot(),view:'overview',accounts:[{id:'stale',name:'旧概览'}]}));await initial;assert.equal(page.run('state.accounts[0].id'),'account-one');assert.match(page.node('#content').innerHTML,/合成账号最新名称/);
});
test('无首屏状态的现代身份直接进入账号池或会话始终显式限定视图',async()=>{
 for(const [tab,view] of [['accounts','accounts-meta'],['sessions','sessions']]){const calls=[],page=await ui(path=>{calls.push(path);return response({error:{message:'合成元数据暂不可读'}},503);});page.run('admin=true;state=null;applyManagementIdentity({role:"department_admin",department_id:"synthetic-team"});tab='+JSON.stringify(tab));await page.run('refresh()');assert.equal(calls.length,1);assert.equal(new URL(calls[0],'http://local').searchParams.get('view'),view);assert.equal(page.run('state'),null);assert.match(page.node('#content').innerHTML,/合成元数据暂不可读|读取失败|重试/);}
});
test('超管本团队登录复用同一身份返回的初始概览，不重复等待统计',async()=>{
 const identity={role:'super_admin',department_id:'synthetic-home',home_department_id:'synthetic-home'},initialState={...snapshot(),keys:[],sessions:[],audit:[],view:'overview',peopleLoaded:false,capabilities:{pagedMembers:true}},calls=[];
 const page=await ui(path=>{calls.push(path);if(path==='/api/auth/login')return response({ok:true,identity,initialState});throw Error('不应重复读取初始概览');});await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});assert.deepEqual(calls,['/api/auth/login']);assert.equal(page.run('departmentView'),'synthetic-home');assert.equal(page.run('state.view'),'overview');
});
test('没有部门身份的旧后端仍按既有协议读取账号，不假造能力',async()=>{
 const calls=[],page=await ui(path=>{calls.push(path);return response(snapshot());});page.run('admin=true;state=null;tab="accounts";');await page.run('refresh()');assert.equal(calls.length,1);assert.equal(new URL(calls[0],'http://local').searchParams.has('view'),false);assert.equal(page.run('state.capabilities'),undefined);
});
test('登录返回概览与当前团队不一致时重新读取，不复用其他团队数据',async()=>{
 const identity={role:'super_admin',department_id:'synthetic-a'},initialState={...snapshot(),keys:[],sessions:[],audit:[],view:'overview',peopleLoaded:false,accounts:[{id:'private-a'}]},calls=[];
 const page=await ui(path=>{calls.push(path);return response(path==='/api/auth/login'?{ok:true,identity,initialState}:{...snapshot(),view:'overview',peopleLoaded:false,accounts:[]});});page.run('verifyManagementView=async()=>{departmentView="synthetic-b";}');await page.node('#login-form').onsubmit({preventDefault(){},submitter:{disabled:false}});assert.equal(calls.length,2);assert.equal(page.run('state.accounts.length'),0);assert.equal(page.run('departmentView'),'synthetic-b');
});

test('会话绑定先显示元数据，计数超时保持会话可操作，重试仅填充当前页',async()=>{
 const base=handoffSnapshot(),snapshot={...base,view:'sessions',usageWindow:{start:1000,end:Date.now()+86400000},
   sessionsPagination:{page:1,pageSize:20,total:1,totalPages:1},
   capabilities:{sessionStateView:true,sessionListCounts:true,sessionListMetadata:true}};
 const pending=[];let metadataReads=0;
 const page=await ui((path,{signal})=>{
  if(new URL(path,'http://test').searchParams.get('view')==='sessions-list')return new Promise(resolve=>pending.push({signal,resolve}));
  metadataReads++;return response(structuredClone(snapshot));
 });
 page.run('admin=true;tab="sessions";state='+JSON.stringify(snapshot));
 assert.equal(await page.run('refresh()'),true);
 assert.equal(pending.length,1);
 await page.run('automaticRefresh()');
 assert.equal(metadataReads,1);
 assert.match(page.node('#content').innerHTML,/合成账号A.*data-session-request-count="session">—/s);
 assert.doesNotMatch(page.node('#content').innerHTML,/data-action="session-actions"[^>]*disabled/);
 pending[0].resolve(response({error:{message:'合成计数查询超时'}},503));
 await new Promise(setImmediate);
 assert.equal(page.run('sessionsLoadError'),'');
 assert.equal(await page.run('refresh()'),true);
 assert.equal(await page.run('refresh()'),true);
 assert.equal(pending[1].signal.aborted,true);
 pending[1].resolve(response({...snapshot,sessions:[{id:'session',request_count:999}]}));
 pending[2].resolve(response({...snapshot,sessions:[{id:'session',request_count:0},{id:'different-page',request_count:23}]}));
 await new Promise(setImmediate);
 assert.equal(page.run('state.sessions[0].request_count'),0);
 assert.equal(page.run('state.sessions.length'),1);
 await page.run('automaticRefresh()');
 assert.equal(metadataReads,4);
 assert.equal(pending.length,3);
 assert.equal(page.run('state.sessions[0].request_count'),0);
 snapshot.usageWindow={start:2000,end:snapshot.usageWindow.end+86400000};
 await page.run('automaticRefresh()');
 assert.equal(pending.length,3);
 assert.equal(page.run('state.sessions[0].request_count'),undefined);
});

test('会话列表在新能力下只读取请求数，金额按弹窗读取并取消迟到响应',async()=>{
 const state={...handoffSnapshot(),view:'sessions',usageWindow:{start:1000,end:2000},capabilities:{sessionStateView:true,sessionListCounts:true},sessions:handoffSnapshot().sessions.map(({standard,...row})=>row)};
 const paths=[],pending=[];
 const page=await ui((path,options)=>{
   paths.push(path);
   if(!path.includes('view=session-cost'))return response(state);
   return new Promise(resolve=>pending.push({signal:options.signal,resolve}));
 });
 page.run('admin=true;state='+JSON.stringify(state)+';tab="sessions";render()');
 await page.run('refresh()');
 assert.ok(paths.some(path=>path.includes('view=sessions-list')));
 assert.equal(pending.length,0);
 page.run('sessionDetail("session")');
 assert.equal(pending.length,1);
 assert.match(paths.at(-1),/view=session-cost&session_id=session&session_window_start=1000/);
 page.run('close()');
 assert.equal(pending[0].signal.aborted,true);
 page.run('sessionDetail("session")');
 pending[0].resolve(response({view:'session-cost',sessionId:'session',usageWindow:{start:1000,end:2000},standard:{total:999}}));
 pending[1].resolve(response({view:'session-cost',sessionId:'session',usageWindow:{start:2000,end:3000},standard:{total:500}}));
 await new Promise(setImmediate);
 assert.match(page.node('#session-reference-cost').innerHTML,/消耗读取失败/);
 assert.doesNotMatch(page.node('#session-reference-cost').innerHTML,/500/);
 page.run('state.usageWindow={start:2000,end:3000}');
 const retry=page.click('session-cost-retry','session');
 assert.match(paths.at(-1),/session_window_start=1000/);
 pending[2].resolve(response({view:'session-cost',sessionId:'session',usageWindow:{start:1000,end:2000},standard:{total:12.5}}));
 await retry;
 await new Promise(setImmediate);
 assert.match(page.node('#session-reference-cost').innerHTML,/\$12\.50/);
 assert.doesNotMatch(page.node('#session-reference-cost').innerHTML,/999/);
});

test('会话弹窗先取得可操作的真实绑定，再开始查询参考金额',async()=>{
 const base=handoffSnapshot(),state={...base,usageWindow:{start:1000,end:2000},capabilities:{...base.capabilities,sessionListCounts:true},sessions:base.sessions.map(({standard,...row})=>row)};
 const pending=[];
 const page=await ui(path=>new Promise(resolve=>pending.push({path,resolve})));
 page.run('admin=true;state='+JSON.stringify(state)+';tab="sessions";');
 const opening=page.run('openSessionHandoff("session")');
 assert.deepEqual(pending.map(({path})=>path),['/api/admin/sessions/session/handoffs']);
 pending[0].resolve(response({status:'none',phase:'none',id:null,session_id:'session',binding:{account_id:'account',route_version:0,enabled:true,protocol:'responses'}}));
 await opening;
 assert.match(page.node('#session-handoff-content').innerHTML,/修改绑定账号|禁止访问/);
 assert.match(pending[1].path,/view=session-cost&session_id=session/);
 pending[1].resolve(response({view:'session-cost',sessionId:'session',usageWindow:{start:1000,end:2000},standard:{total:1}}));
 await new Promise(setImmediate);
});

test('请求详情显示结算时的估算依据并转义配置来源',async()=>{
 const page=await ui(()=>response({})),render=estimate=>page.run('phaseDetail('+JSON.stringify({id:'s',estimatedPrice:estimate,timeline:[],started:1,ended:2})+')');
 const range={low_exact:'1',high_exact:'2'},configured=render({...range,basis:'configured_rate_range',lowModel:'lo',highModel:'hi',source:'<img src=x>'});
 const image=render({basis:'configured_rate_range',low_exact:'0.01278',high_exact:'0.01278',lowModel:'gpt-image-2',highModel:'gpt-image-2',source:'fixture'});
 assert.match(image,/预估金额/);assert.match(image,/图片参考费率/);assert.doesNotMatch(image,/预估范围|下界/);
 assert.match(configured,/下界 lo，上界 hi/);assert.match(configured,/来源：&lt;img src=x&gt;/);assert.doesNotMatch(configured,/<img src=x>/);
 assert.match(render({...range,basis:'calibrated_usage_range_v1',trainingCount:12,calibrationCount:10,holdoutCount:8,coverage:.875,relativeError:.02,maxObservedError:.05,singleErrorBudget:.07}),/独立验证 8 笔。验证集中 87.50%/);
 assert.match(render({...range,basis:'configured_rate_range'}),/结算时未保存详细依据/);
 assert.doesNotMatch(render(null),/估算依据|预估范围/);
});

test('退出后重新登录或切换团队会清空上一范围的员工或Key搜索',async()=>{
 const page=await ui(()=>response({}));page.run("requestFilter='合成部门A搜索词';keyUsagePage=3;keyUsageScope='requests:旧';showLogin({display:false})");
 assert.equal(page.run('requestFilter'),'');assert.equal(page.run('keyUsagePage'),1);assert.equal(page.run('keyUsageScope'),'');
});
test('公司选择团队临时失败，重试保留当前页并继续选择',async()=>{
 let count=0;const page=await ui(()=>++count===1?response({error:{message:'合成失败'}},503):response({rows:[{id:'a',name:'合成部门',enabled:true}],next:null}));
 page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';tab='overview';state={capabilities:{}}");
 await page.run("departmentAction('department-business-picker')");const html=page.node('#modal-content').innerHTML;
 const retry=html.match(/data-action="([^"]+)"[^>]*>重新读取/)[1];await page.run('departmentAction('+JSON.stringify(retry)+')');
 assert.equal(page.run('tab'),'overview');assert.match(page.node('#modal-content').innerHTML,/选择业务所属部门/);
});

test('切到系统管理取消总览卡片，返回可重读，迟到失败保留已有结果',async()=>{
 const base={...snapshot(),endpoint:"http://synthetic.invalid",overviewCountsPending:true,observedAt:7,capabilities:{overviewCost:true,departmentDailyQuota:true},usageWindow:{start:1,end:8}};
 const pending=[];
 const page=await ui((path,options)=>{
  if(path.includes('overview-cost')||path.includes('overview-counts')||path.endsWith('/daily-quota'))return new Promise(resolve=>pending.push({path,signal:options.signal,resolve}));
  return response(base);
 });
 page.run('admin=true;tab="overview";departmentView="team-a";state='+JSON.stringify(base)+';');
 const read=()=>page.run('Promise.all([loadOverviewCost(),loadOverviewCounts(),loadOverviewQuota()])');
 const first=read();assert.equal(pending.length,3);
 const values=[{view:'overview-cost',daily:[],usageWindow:base.usageWindow},{view:'overview-counts',daily:[],totals:{requests:4},usageWindow:base.usageWindow},{department_id:'team-a',window_kind:'rolling_7d',window_start:0,window_end:604800000,used_usd:4}];
 pending.forEach((r,i)=>r.resolve(response(values[i])));await first;
 page.run('state.observedAt++;overviewCostRevision++;');const second=read();
 const stale=pending.slice(3);assert.equal(stale.length,3);page.run('setTab("system")');
 assert.ok(stale.every(r=>r.signal.aborted));
 page.run('setTab("overview")');const fresh=pending.slice(6);
 assert.equal(fresh.length,3);assert.ok(fresh.every(r=>!r.signal.aborted));
 stale.forEach(r=>r.resolve(response({error:{message:'迟到失败'}},503)));await second;
 assert.equal(page.run('overviewCostError'), '');assert.equal(page.run('overviewCountsError'),null);
 assert.equal(page.run('currentOverviewCounts().totals.requests'),4);
 assert.equal(page.run('overviewQuotaRead.data.used_usd'),4);assert.equal(page.run('overviewQuotaRead.pending'),true);
 fresh.forEach((r,i)=>r.resolve(response(values[i])));await new Promise(setImmediate);
 assert.equal(page.run('overviewQuotaRead.pending'),false);assert.equal(page.run('overviewQuotaRead.failed'),undefined);
});

test('会话计数503只重试当前计数，保留旧值并忽略切页后迟到的结果',async()=>{
 const base={...snapshot(),view:'sessions',sessions:[{id:'s',request_count:4}],sessionsPagination:{page:1,pageSize:20,total:1,totalPages:1},usageWindow:{start:1,end:8},capabilities:{sessionListMetadata:true}};
 const pending=[];const page=await ui((path,options)=>new Promise(resolve=>pending.push({path,resolve,signal:options.signal})));
 page.run('admin=true;tab="sessions";state='+JSON.stringify(base)+';stateReadController=new AbortController();');
 const run=()=>page.run('loadSessionListCounts(new URLSearchParams("view=sessions-meta&session_q=synthetic"),state,stateReadController.signal)');
 const first=run();pending[0].resolve(response({error:{message:'超时'}},503));await first;
 assert.equal(page.run('state.sessions[0].request_count'),4);assert.match(page.node('#session-count-feedback').innerHTML,/请求数未更新，重试/);
 const second=page.click('session-counts-retry');await page.click('session-counts-retry');assert.equal(pending.length,2);assert.match(pending[1].path,/view=sessions-list/);assert.match(pending[1].path,/session_q=synthetic/);
 pending[1].resolve(response({...base,sessions:[{id:'s',request_count:8}]}));await second;
 assert.equal(page.run('state.sessions[0].request_count'),8);assert.equal(page.node('#session-count-feedback').innerHTML,'');
 const mismatch=run();pending[2].resolve(response({...base,sessions:[{id:'new',request_count:12}]}));await mismatch;assert.match(page.node('#session-count-feedback').innerHTML,/列表已变化/);
 const late=run();page.run('stateReadController.abort();tab="accounts";');pending[3].resolve(response({...base,sessions:[{id:'s',request_count:999}]}));await late;
 assert.equal(page.run('state.sessions[0].request_count'),8);assert.equal(page.run('sessionCountRetries.has(state)'),false);
});


test('公司管理视图可以指定公共订阅账号，团队管理员看不到账号选择器',async()=>{
 const page=await ui(()=>response({}));
 const base={...snapshot(),capabilities:{companyPool:true},testSubscriptions:[{id:'company-sub',name:'合成公司订阅'}],accounts:[
  {id:'company-sub',name:'合成公司订阅',department_id:'department-company-pool',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'},
  {id:'team-sub',name:'合成团队订阅',department_id:'department-default',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'},
  {id:'company-api',name:'合成官方 API',department_id:'department-company-pool',kind:'codex',auth_mode:'openai_api',enabled:1,state:'ready'}
 ]};
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify(base));
 const selector=page.run('testSubscriptionControl()');
 assert.match(selector,/company-sub/);
 assert.doesNotMatch(selector,/team-sub|company-api/);
 page.run('managementIdentity={role:"department_admin",company_management:false};departmentView="department-default"');
 assert.equal(page.run('testSubscriptionControl()'),'');
});

test('隐藏各管理范围不需要的统计、正文和操作历史入口',async()=>{
 const page=await ui(()=>response({}));
 page.run("admin=true;state="+JSON.stringify({...snapshot(),capabilities:{typeStatistics:true,recordingHistory:true}})+";tab='requests';recordView='types';applyManagementIdentity({role:'super_admin',company_management:true})");
 assert.equal(page.run('recordView'),'requests');
 assert.doesNotMatch(page.run('recordTabs()'),/使用类型统计/);
 assert.match(page.run('requestStatisticsTabs()+connectionTabs()'),/正文管理.*系统操作历史/);
 await page.click('record-view','types');
 assert.equal(page.run('recordView'),'requests');
 page.run("tab='history';recordView='recordings';applyManagementIdentity({role:'super_admin',company_management:true,department_id:'team'})");
 assert.equal(page.run('tab'),'playground');
 assert.equal(page.run('recordView'),'requests');
 assert.match(page.run('recordTabs()'),/使用类型统计/);
 assert.doesNotMatch(page.run('recordTabs()+connectionTabs()'),/正文管理|系统操作历史/);
});


test('请求汇总只在有参考区间时显示估算，不将历史未知计为费用',async()=>{
 const page=await ui(()=>response({}));
 const standard={total:12,known:1,unmetered:3302,unpriced:3};
 const summary={requests:3306,success:4,active:0,average_ms:80,standard};
 page.run("admin=true;state="+JSON.stringify(snapshot())+";requestsData="+JSON.stringify({summary,rows:[],pagination:{page:1,totalPages:1,pageSize:20,total:0}}));
 assert.doesNotMatch(page.run('requestsSection()'),/未计量|缺费率|估算参考消耗/);
 page.run("requestsData.summary.standard.estimated={requests:3,low_exact:'0.12',high_exact:'0.18'}");
 const html=page.run('requestsSection()');
 assert.match(html,/估算参考消耗.*\$0\.12～\$0\.18.*3 条估算/);
 assert.match(html,/\$12\.00/);
});


test('请求测试页从公司公共池独立加载订阅选项，不依赖当前页的账号数据',async()=>{
 const calls=[],available={id:'public-sub',name:'合成公共订阅',department_id:'department-company-pool',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready'};
 const page=await ui((path,options)=>{calls.push([path,options.headers['X-Harbor-Department']]);return response({testSubscriptions:[{id:available.id,name:available.name}]});});
 page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+JSON.stringify({...snapshot(),capabilities:{companyPool:true}})+";tab='playground';connectionView='test';render();");
 const account=page.node('#test-subscription-account');
 await new Promise(setImmediate);
 assert.match(account.innerHTML,/public-sub/);
 assert.deepEqual(calls,[['/api/admin/state?view=accounts-meta&people=none','global']]);
 page.run('render()');
 await new Promise(setImmediate);
 assert.equal(calls.length,1);
});


test('公司额度来源按具体账号和团队显示，团队视图保留既有选项',async()=>{
 const page=await ui(()=>response({}));
 page.run("admin=true;state="+JSON.stringify({...snapshot(),capabilities:{companyPool:true}})+";managementIdentity={role:'super_admin',company_management:true};departmentView='global';requestOptionsRead={data:{consumptionSources:[{id:'account:sub',label:'订阅 · 合成账号'},{id:'account:api',label:'API Key · 合成凭据名'},{id:'team:dev',label:'团队 · 研发'}]}}");
 const html=page.run('requestsSection()');
 assert.match(html,/订阅 · 合成账号|API Key · 合成凭据名|团队 · 研发/);
 assert.doesNotMatch(html,/value="company"|value="department"/);
 page.run("departmentView='dev'");
 const team=page.run('requestsSection()');
 assert.match(team,/value="company".*value="department"/);
 assert.doesNotMatch(team,/value="account:sub"|value="team:dev"/);
});


test('公司和团队订阅信息同一行，类型卡解释单独配置的含义',async()=>{
 const base={...snapshot(),capabilities:{companyPool:true},accounts:[{id:'sub',name:'合成订阅',department_id:'department-company-pool',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',subscription_monthly_usd:200}]};
 const page=await ui(()=>response(base));
 page.run("admin=true;state="+JSON.stringify(base)+";managementIdentity={role:'super_admin',company_management:true};departmentView='global';tab='accounts';render();");
 for(const identity of ['global','department-default']){
  page.run('departmentView='+JSON.stringify(identity)+';render();');
  const markup=page.node('#content').innerHTML;
  assert.match(markup,/<small>OpenAI Codex · 订阅 \$200\.00\/月<\/small>/i);
  assert.doesNotMatch(markup,/<small>订阅 \$200\.00\/月/);
 }
 const summary=page.run('typeApplicationSummary({configured:true,pending_members:1,exception_members:2})');
 assert.match(summary,/待应用 1 人.*有单独配置 2 人/);
 assert.match(summary,/模型权限、共享限额或名下 Key/);
 assert.doesNotMatch(summary,/个人例外/);
});

test('公司历史迁移提供北京时间周计划与立即迁移，团队没有该入口',async()=>{
 const protectedFrom=Date.parse('2026-11-20T18:07:00+08:00');
 const calls=[],data={settings:{enabled:true,weekday:5,minute:18*60+7,data_cutoff:null,cutoff_days:10,version:4},runs:[],next:Date.parse('2026-11-27T18:07:00+08:00')};
 const page=await ui((path,opts)=>{calls.push([path,opts.method,opts.body]);return response({...data,preview:{at:data.next,protected_from:path.includes('/usage')?protectedFrom:null}});});
 page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+JSON.stringify({...snapshot(),capabilities:{historyArchive:true}}));
 assert.match(page.run('managementSettings()'),/历史数据迁移/);
 await page.run("openHistoryArchive('body')");
 const html=page.node('#modal-content').innerHTML;
 assert.match(html,/周五/);
 assert.match(html,/18:07/);
 assert.match(html,/name="cutoff_days" type="number" min="0" step="1" required value="10"/);
 assert.match(html,/id="archive-kind"/);
 assert.match(html,/archive-settings-card[^>]+archive-auto-heading/);
 assert.match(html,/archive-settings-card[^>]+archive-manual-heading/);
 assert.doesNotMatch(html,/最近任务|计划迁移截止/);
 assert.match(html,/立即迁移/);
 page.node('#archive-manual-cutoff').value='2026-11-20T18:00';
 await page.node('#archive-now').onclick({currentTarget:page.node('#archive-now')});
 assert.deepEqual(calls.find(([path])=>path.endsWith('/run')),['/api/admin/history-archive/body/run','POST',JSON.stringify({cutoff:Date.parse('2026-11-20T18:00:00+08:00')})]);
 await page.run("openHistoryArchive('usage')");
 page.node('#archive-manual-cutoff').value='2026-11-26T18:00';
 page.node('#archive-manual-cutoff').oninput();
 const constrained=page.run('beijingDate('+protectedFrom+')');
 assert.equal(page.node('#archive-preview').textContent,constrained);
 assert.equal(page.node('#archive-protection').hidden,true);
 const earlier=Date.parse('2026-11-19T18:00:00+08:00');
 page.node('#archive-manual-cutoff').value='2026-11-19T18:00';
 page.node('#archive-manual-cutoff').oninput();
 assert.match(page.node('#archive-preview').textContent,new RegExp(page.run('beijingDate('+earlier+')')));
 assert.equal(page.node('#archive-protection').hidden,false);
 assert.equal(page.node('#archive-protected-date').textContent,constrained);
 page.run("managementIdentity={role:'department_admin'};departmentView='dept-a'");
 assert.doesNotMatch(page.run('managementSettings()'),/历史数据迁移/);
});

test('手动迁移按服务器回执区分沿用与新建，保留未保存的计划和实际截止',async()=>{
 const day=86400000,at=Date.parse('2026-12-20T18:07:00+08:00'),old=at-8*day;
 const prior={id:'first-run',created_at:at-day,cutoff_at:old,effective_cutoff_at:old,status:'running'};
 const data={settings:{enabled:false,weekday:5,minute:30,version:1},runs:[prior],preview:{at,protected_from:at-7*day},
  execution:{mode:'external',activated:true,paired:true,gateway_configured:true,worker:{started:false,reason:'archive_connection_missing'}}};
 let reject=false;
 const page=await ui((path,opts)=>{
  if(!path.endsWith('/run'))return response(data);
  if(reject)return response({error:{message:'暂时无法创建'}},503);
  const {cutoff}=JSON.parse(opts.body);
  return response(cutoff===null?{...prior,reused:true,requested_effective_cutoff_at:at-7*day}:
   {...prior,id:'new-run',created_at:at,cutoff_at:cutoff,effective_cutoff_at:cutoff,status:'pending',reused:false,requested_effective_cutoff_at:cutoff});
 });
 page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+JSON.stringify({...snapshot(),capabilities:{historyArchive:true}}));
 await page.run("openHistoryArchive('body')");
 assert.match(page.node('#modal-content').innerHTML,/主库已配对，冷库已激活。迁移服务未配置冷库连接。排队任务暂不执行/);
 assert.match(page.run('archiveDate(0)'),/1970/);
 const result=page.node('#archive-result'),cut=page.node('#archive-manual-cutoff'),button=page.node('#archive-now');
 const save=()=>button.onclick({currentTarget:button});
 assert.match(result.textContent,/预计沿用现有任务.*first-run/);
 assert.equal(page.node('#archive-preview').textContent,page.run('beijingDate('+old+')'));
 const plan=page.node('#dialog-form [name="cutoff_days"]');plan.value='21';
 await save();assert.match(result.textContent,/已沿用现有任务.*first-run.*后续区间未追加/);
 assert.ok(result.textContent.includes(page.run('beijingDate('+(at-7*day)+')')));
 assert.equal(plan.value,'21');assert.equal(page.node('#archive-preview').dateTime,new Date(old).toISOString());
 cut.value='2026-12-01T08:00';cut.oninput();assert.equal(result.textContent,'');
 reject=true;await save();assert.equal(page.node('#form-error').textContent,'暂时无法创建');
 assert.equal(cut.disabled,false);assert.equal(button.disabled,false);
 reject=false;await save();assert.match(result.textContent,/已创建迁移任务.*排队中.*new-run/);
 assert.equal(page.node('#form-error').textContent,'');
 cut.value='';cut.oninput();assert.match(result.textContent,/预计沿用现有任务.*new-run/);
 assert.match(page.run("archiveExecutionHint({mode:'external',paired:true,activated:true,gateway_configured:true,worker:{started:false,reason:'archive_inactive'}})"),/冷库已激活。迁移服务尚未读取冷库激活状态/);
 assert.match(page.run("archiveExecutionHint({mode:'legacy',worker:{started:null}})"),/未收到近期调度状态/);
 assert.match(page.run("archiveExecutionHint({mode:'legacy',worker:{started:true}})"),/迁移调度已启动/);
});

test('选择测试订阅后自动读取其模型，发送与模型目录使用同一账号',async()=>{
 const catalogs=[],posts=[];
 const page=await ui((path,options)=>{
  const selected=options.headers['X-Harbor-Test-Subscription'];
  if(path.startsWith('/api/admin/state'))return response({...snapshot(),capabilities:{companyPool:true},
    testSubscriptions:[{id:'picked',name:'合成订阅'},{id:'second',name:'第二个合成订阅'}]});
  if(path==='/api/me')return response({name:'合成员工',keyStandard:{}});
  if(path==='/v1/models?catalog=harbor-web'){
   catalogs.push(selected);
   return response({data:[{id:selected==='picked'?'picked-model':'second-model'}]});
  }
  assert.equal(path,'/v1/responses');posts.push({selected,body:JSON.parse(options.body)});
  return response({output_text:'通过'});
 });
 page.run("admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';state="+
   JSON.stringify({...snapshot(),capabilities:{companyPool:true}})+";tab='playground';connectionView='test';render();");
 const account=page.node('#test-subscription-account'),input=page.node('#test-key');
 input.value='synthetic-key';input.oninput({target:input});
 account.onchange({target:{value:'picked'}});
 await new Promise(setImmediate);
 assert.equal(page.run('chatModel'),'picked-model');
 account.onchange({target:{value:'second'}});
 await new Promise(setImmediate);
 assert.equal(page.run('chatModel'),'second-model');
 page.node('#prompt').value='发送一条真实形式的测试消息';
 await page.run('sendChat({preventDefault(){}})');
 assert.deepEqual(catalogs,['picked','second']);
 assert.equal(posts.length,1);
 assert.equal(posts[0].selected,'second');
 assert.equal(posts[0].body.model,'second-model');
});

test('尚未读取模型时直接发送会先加载目录并保留输入',async()=>{
 const calls=[];
 const page=await ui((path,options)=>{
  calls.push(path);
  if(path==='/api/me')return response({name:'合成员工'});
  if(path==='/v1/models?catalog=harbor-web')return response({data:[{id:'selected-model'}]});
  if(path==='/v1/platform/models')return response({data:[]});
  assert.equal(path,'/v1/responses');
  assert.equal(JSON.parse(options.body).input[0].content,'未读取时发送');
  return response({output_text:'通过'});
 });
 page.run("tab='playground';connectionView='test';render()");
 page.node('#test-key').value='synthetic-key';
 page.node('#prompt').value='未读取时发送';
 await page.run('sendChat({preventDefault(){}})');
 assert.deepEqual(calls,['/api/me','/v1/models?catalog=harbor-web','/v1/platform/models','/v1/responses']);
});

test('请求测试仅加载已接入的平台目录，切换后隐藏缓存的模型',async()=>{
 const calls=[];
 const page=await ui(path=>{
  calls.push(path);
  if(path==='/api/me')return response({name:'合成员工'});
  assert.equal(path,'/v1/platform/models');
  return response({data:[{id:'gemini/active'}]});
 });
 page.run("state={enabledPlatforms:['gemini']};tab='playground';connectionView='test';render()");
 page.node('#test-key').value='synthetic-key';
 await page.run('checkKey()');
 assert.deepEqual(calls,['/api/me','/v1/platform/models']);
 assert.match(page.node('#content').innerHTML,/value="gemini\/active"/);
 page.run("state.enabledPlatforms=['openai'];render()");
 assert.doesNotMatch(page.node('#content').innerHTML,/gemini\/active/);
});
test('company overview lists team names and selects the team scope for both overview reads',async()=>{
 const page=await ui(()=>response({}));
 page.run(`admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';
   overviewTeamCatalog={epoch:authEpoch,rows:[{id:'team-one',name:'产品开发部',enabled:true},{id:'team-two',name:'解决方案部',enabled:true},{id:'team-off',name:'已停用团队',enabled:false}]};
   overviewTeam='team-two'`);
 const html=page.run('companyOverviewTeamFilter()');
 assert.match(html,/全公司/);
 assert.match(html,/产品开发部/);
 assert.doesNotMatch(html,/已停用团队/);
 assert.match(html,/value="team-two" selected>解决方案部/);
 assert.doesNotMatch(html,/使用类型|团队归属待核对/);
 assert.equal(page.run("overviewScopeHeaders()['X-Harbor-Department']"),'team-two');
 page.run("departmentView='team-one'");
 assert.equal(page.run('overviewScopeHeaders()'),undefined);
});

test('company overview keeps the selected team and last successful options on refresh failure',async()=>{
 let fail=true;
 const page=await ui(path=>{
   assert.match(path, /api\/admin\/departments/);
   return fail?response({error:{message:'temporary failure'}},503):
     response({rows:[{id:'team-one',name:'产品开发部',enabled:true}],next:null});
 });
 page.run(`admin=true;managementIdentity={role:'super_admin',company_management:true};departmentView='global';tab='overview';
   render=()=>{};overviewTeamCatalog={epoch:authEpoch,rows:[{id:'team-two',name:'解决方案部',enabled:true}]};
   overviewTeam='team-two';invalidateOverviewTeamCatalog()`);
 await page.run('loadOverviewTeams()');
 assert.match(page.run('companyOverviewTeamFilter()'),/value="team-two" selected>解决方案部/);
 assert.match(page.run('companyOverviewTeamFilter()'),/无法读取团队/);
 assert.equal(page.run("overviewScopeHeaders()['X-Harbor-Department']"),'team-two');
 fail=false;
 await page.run('loadOverviewTeams({retry:true})');
 assert.match(page.run('companyOverviewTeamFilter()'),/产品开发部/);
 assert.doesNotMatch(page.run('companyOverviewTeamFilter()'),/解决方案部|无法读取团队/);
 assert.equal(page.run('overviewScopeHeaders()'),undefined);
});
test('Google limits use canonical pricing IDs and Key suggestions use provider IDs',async()=>{
 const page=await ui(path=>path.includes('/member-types')?response({models:['gpt-6.2-sol','google-standard/claude-sonnet-4-6','gemini/gemini-custom','gemini/stale-model']}):
   response({models:['gemini/claude-sonnet-4-6','gemini/gemini-custom']}));
 page.run(`admin=true;managementIdentity={role:'department_admin'};departmentView='team-one';state={capabilities:{geminiSubscription:true}};`);
 const limits=await page.run('memberModelCatalog(undefined,{forLimits:true})');
 const keys=await page.run('memberModelCatalog()');
 assert.equal(JSON.stringify(limits.rates.map(row=>row.model)),JSON.stringify(['gpt-6.2-sol','google-standard/claude-sonnet-4-6','gemini/gemini-custom']));
 assert.equal(JSON.stringify(keys.rates.map(row=>row.model)),JSON.stringify(['gpt-6.2-sol','gemini/claude-sonnet-4-6','gemini/gemini-custom']));
});
test('company request details expose the recording page while team navigation stays hidden',async()=>{
 const page=await ui(()=>response({}));prepareRecordingAdmin(page);
 page.run("managementIdentity={role:'super_admin',company_management:true};departmentView='global';tab='requests';recordView='requests';state.capabilities.recordingHistory=true;");
 assert.doesNotMatch(page.run('recordTabs()'),/正文管理/);
 assert.match(page.run('requestsSection()'),/近7天请求明细[\s\S]*按模型统计[\s\S]*按团队统计[\s\S]*正文管理/);
 await page.click('record-view','recordings');
 assert.equal(page.run('recordView'),'recordings');
 assert.match(page.run('recordingAdminSection()'),/aria-selected="true" data-action="record-view" data-id="recordings"/);
 assert.doesNotMatch(page.run('recordingAdminSection()'),/近30天|近90天|近180天/);
 assert.equal(await page.run('loadRecordingAdminStatus()'),undefined);
 page.run(`recordingAdminQuery={q:'synthetic'};recordingAdminData={items:[],index_backlog:null,index_backlog_limited:true,complete:false}`);
 assert.match(page.run('recordingAdminResultContent()'),/索引状态暂无法确认/);
 await page.click('request-statistics-tab','model');
 assert.equal(page.run('recordView'),'requests');
 assert.equal(page.run('requestStatisticsTab'),'model');
 page.run("departmentView='team-one'");
 assert.doesNotMatch(page.run('requestStatisticsTabs()'),/正文管理/);
});

test('团队 Key 用量显示前三个模型和推理等级并移除标题的下载入口',async()=>{
 const page=await ui(()=>response(snapshot()));
 const row={id:'key',member_name:'合成员工',prefix:'hg_synthetic',standard:{total:1},enabled:1,member_enabled:1,
  frequent_models:[{model:'gpt-6.1-sol',effort:'low'},{model:'gpt-6.2-sol',effort:'high'},
    {model:'<model>',effort:null},{model:'hidden-fourth',effort:'high'}]};
 page.run("admin=true;managementIdentity={role:'department_admin',department_id:'team'};departmentView='team'");
 assert.doesNotMatch(page.run('recentUsageTitle()'),/下载平台文档/);
 const team=page.run('usageTable('+JSON.stringify([row])+')');
 assert.match(team,/常用模型和推理等级/);
 assert.match(team,/gpt-6\.1-sol[^]*low[^]*gpt-6\.2-sol[^]*high[^]*&lt;model&gt;[^]*未记录/);
 assert.doesNotMatch(team,/<model>|hidden-fourth/);
 page.run("managementIdentity={role:'super_admin',company_management:true};departmentView='global'");
 assert.doesNotMatch(page.run('usageTable('+JSON.stringify([row])+')'),/常用模型和推理等级|gpt-6\.1-sol/);
});

test('OpenAI subscription rows show separate live and applied weights, including zero and missing history',async()=>{
  const page=await ui(()=>response({}));
  const data=accountDetailSnapshot(accountMetadataSnapshot());
  data.balancingPending=false;
  data.accounts.push({...data.accounts[0],id:'account-two',name:'合成账号B'});
  data.balancing.weights.accounts=[
    {id:'account-one',effective:70,applied_weight:{percent:0,applied_at:1780000000000}},
    {id:'account-two',effective:30}
  ];
  page.run('state='+JSON.stringify(data));
  const subscription=page.run('packagePoolTable()');
  assert.match(subscription,/>实时负载<\/th><th[^>]*>整体负载<\/th>/);
  assert.match(subscription,/data-label="实时负载">70\.00%<\/td><td data-label="整体负载">0\.00%<small>[^<]*北京时间/);
  assert.match(subscription,/data-label="实时负载">30\.00%<\/td><td data-label="整体负载">暂无<\/td>/);
  page.run("accountPoolFilters.list='keys'");
  assert.doesNotMatch(page.run('packagePoolTable()'),/实时负载/);
  page.run("accountPoolFilters.list='google'");
  assert.doesNotMatch(page.run('packagePoolTable()'),/实时负载/);
});

test('公司管理员在全局设置保存提醒文案，团队菜单隐藏该入口',async()=>{
 const path='/api/admin/quota-notice-template',writes=[];
 const page=await ui((url,options)=>{
  assert.equal(url,path);
  if(options.method==='PATCH')writes.push(JSON.parse(options.body));
  return response({version:1,text:'余额 {balance} 到期 {next_reset}'});
 });
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify(pagedSnapshot()));
 assert.match(page.run('managementSettings()'),/额度提醒文案/);
 await page.click('quota-notice-template');
 assert.match(page.node('#modal-content').innerHTML,/到期/);
 useSyntheticForm(page,{text:'余额 {balance} 到期 {next_reset}'});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes,[{text:'余额 {balance} 到期 {next_reset}',expected_version:1}]);
 page.run('managementIdentity={role:"department_admin"};departmentView="team"');
 assert.doesNotMatch(page.run('managementSettings()'),/额度提醒文案/);
});

test('团队管理员选中员工后按访问操作流程批量续期',async()=>{
 const writes=[],value=pagedSnapshot(),endpoint='/api/admin/member-action-batches',batch='12345678-1234-1234-1234-123456789abc';
 value.capabilities.memberActions=true;
 let executed=false;
 const page=await ui((path,options)=>{
  if(options.method==='GET'&&path.startsWith(endpoint))return response({id:batch,status:executed?'completed':'preview',operation:{kind:'key_renewal',target:'members'},items:[],counts:{pending:2},expires:Date.now()+30000});
  if(options.method==='GET')return response({rows:[],types:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}});
  writes.push([path,JSON.parse(options.body)]);
  executed=path.endsWith('/execute');
  return response({id:batch,status:executed?'completed':'preview'});
 });
 page.run('admin=true;tab="members";departmentView="team";managementIdentity={role:"department_admin",department_id:"team"};state='+JSON.stringify(value));
 assert.match(page.run('pagedMembersSection()'),/data-action="members-renew-keys"[^>]*disabled[^>]*>批量续期key/);
 page.run('memberSelection=new Map([["a",{id:"a"}],["b",{id:"b"}]])');
 assert.doesNotMatch(page.run('pagedMembersSection()'),/data-action="members-renew-keys"[^>]*disabled/);
 await page.click('members-renew-keys');
 assert.match(page.node('#modal-content').innerHTML,/固定已选 2 名员工/);
 useSyntheticForm(page,{days:'custom',expires:'2090-01-03T19:38'});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.match(page.node('#access-batch-content').innerHTML,/确认执行固定目标/);
 await page.click('access-batch-execute');
 const expires=Date.parse('2090-01-03T19:38+08:00');
 assert.deepEqual(writes,[[endpoint+'/preview',{kind:'key_renewal',expires,member_ids:['a','b']}],[endpoint+'/'+batch+'/execute',{}]]);
 assert.match(page.node('#access-batch-content').innerHTML,/已完成/);
 page.run('managementIdentity={role:"super_admin",company_management:true};');
 assert.match(page.run('pagedMembersSection()'),/data-action="members-renew-keys"[^>]*>批量续期key/);
 page.run('departmentView="global"');
 assert.doesNotMatch(page.run('pagedMembersSection()'),/members-renew-keys/);
});

test('批量重置固定选中员工并展示资格和逐人重置日期',async()=>{
 const value=pagedSnapshot(),writes=[],endpoint='/api/admin/member-action-batches',batch='12345678-1234-1234-1234-123456789abc';
 value.capabilities.memberActions=true;value.capabilities.memberReferenceUsageReset=true;
 let executed=false;
 const items=[{member_name:'员工甲',status:'pending',before_state:{weekly:{next_reset_at:Date.parse('2026-12-08T18:00:00+08:00'),rules:[{scope:'employee',limit_usd:'400'}]}},notes:[]},
  {member_name:'员工乙',status:'skipped',reason:'weekly_limit_not_enabled',before_state:{weekly:null},notes:[]}];
 const page=await ui((path,options)=>{
  if(options.method==='GET'&&path.startsWith(endpoint))return response({id:batch,status:executed?'completed':'preview',direction:'apply',operation:{kind:'weekly_limit_reset'},items:executed?[{...items[0],status:'success',after_state:{weekly:{next_reset_at:Date.parse('2026-12-15T18:00:00+08:00')}}},items[1]]:items,counts:executed?{success:1,skipped:1}:{pending:1,skipped:1},expires:Date.now()+30000});
  if(options.method==='GET')return response({rows:[],types:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}});
  writes.push([path,JSON.parse(options.body)]);
  executed=path.endsWith('/execute');
  return response({id:batch,status:executed?'completed':'preview'});
 });
 page.run('admin=true;tab="members";departmentView="team";managementIdentity={role:"department_admin",department_id:"team"};state='+JSON.stringify(value));
 assert.match(page.run('pagedMembersSection()'),/data-action="members-reset-weekly-limits"[^>]*disabled[^>]*>批量重置/);
 page.run('memberSelection=new Map([["a",{id:"a"}],["b",{id:"b"}]])');
 await page.click('members-reset-weekly-limits');
 assert.match(page.node('#modal-content').innerHTML,/固定已选 2 名员工/);
 useSyntheticForm(page,{});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.match(page.node('#access-batch-content').innerHTML,/恢复至 \$400\.00/);
 assert.match(page.node('#access-batch-content').innerHTML,/从执行时间起重新计算 7 天/);
 assert.match(page.node('#access-batch-content').innerHTML,/未启用 7 天限额/);
 await page.click('access-batch-execute');
 assert.match(page.node('#access-batch-content').innerHTML,/下次自动重置.*2026\/12\/15/);
 assert.deepEqual(writes,[[endpoint+'/preview',{kind:'weekly_limit_reset',member_ids:['a','b']}],[endpoint+'/'+batch+'/execute',{}]]);
 assert.doesNotMatch(page.node('#access-batch-content').innerHTML,/access-batch-undo/);
});

test('有权限的公司和团队管理员从参考用量列重置指定员工',async()=>{
 const calls=[],id='b87730fd-3862-4a76-b658-236d79fe96cc',value=pagedSnapshot();
 const data={rows:[{id,name:'合成员工',key_count:0,enabled:1,usage_limits:{enabled:true,version:1},limit_usage:[{scope:'employee',hours:168,limit_usd:'400',remaining_usd:'390',next_reset_at:1000000,previous_reset_at:null}],standard:{total:12.34}}],types:[],pagination:{page:1,pageSize:20,total:1,totalPages:1}};
 const page=await ui((path,options)=>{
  calls.push({path,method:options.method});
  return response(options.method==='POST'?{reset_at:100}:{...data,rows:data.rows.map(row=>({...row,limit_usage:[{...row.limit_usage[0],remaining_usd:'400'}]}))});
 });
 page.run('admin=true;tab="members";departmentView="synthetic";state='+JSON.stringify(value)+';membersData='+JSON.stringify(data)+';');
 assert.doesNotMatch(page.run('pagedMembersSection()'),/member-reference-reset/);
 page.run('state.capabilities.memberReferenceUsageReset=true;managementIdentity={role:"super_admin",company_management:true}');
 const row=page.run('pagedMembersSection()');
 assert.match(row,/下次重置[^<]*<\/small><\/td>/);
 assert.match(row,/<td aria-busy="false"><div class="member-reference-actions"><div>\$12\.34<\/div><button[^>]*data-action="member-reference-reset"/);
 page.run('managementIdentity={role:"department_admin"}');
 assert.match(page.run('pagedMembersSection()'),/data-action="member-reference-reset"/);
 await page.click('member-reference-reset',id);
 assert.equal(calls.length,0);
 assert.match(page.node('#modal-content').innerHTML,/重置 7 天限额/);
 useSyntheticForm(page,{});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.equal(calls[0].path,'/api/admin/members/'+id+'/usage-limits/reset');
 assert.equal(calls[0].method,'POST');
 assert.match(page.run('pagedMembersSection()'),/\$400\.00<\/strong> \/ \$400\.00/);
});

test('部门管理在同一弹窗设置模型、推理等级和 Fast',async()=>{
 let googleEnabled=false;
 const writes=[],endpoint='/api/admin/departments/test-team/model-access';
 const page=await ui((path,options)=>{
  assert.equal(path,endpoint);
  if(options.method==='PATCH'){writes.push(JSON.parse(options.body));return response({});}
  return response({configuration:{enabled:true,models:['gemini/test','gpt-6.1-sol'],blocked_efforts:['gemini:high'],blocked_tiers:[],version:2},
   models:[{model:'gpt-6.2-sol',group:'openai',available:true},{model:'gpt-6.10-test',group:'openai',available:true},{model:'gpt-6.2-astra',group:'openai',available:true},{model:'gpt-6.1-sol',group:'openai',available:true},{model:'gemini/test',group:'gemini',available:googleEnabled}],platformGroups:[{id:'openai',label:'OpenAI',enabled:true,efforts:['low','medium','high','xhigh','max','ultra'],speedTiers:['default','fast','ultrafast']},{id:'gemini',label:'Google Antigravity',enabled:googleEnabled,efforts:['gemini:high'],speedTiers:[]}]});
 });
 page.run('admin=true;state='+JSON.stringify(snapshot())+';managementIdentity={role:"super_admin",company_management:true};departmentView="global";departmentPage={epoch:authEpoch,cursors:[null],rows:[{id:"test-team",name:"合成团队"}]};');
 assert.match(page.run('departmentManagementContext()'),/data-action="department-model-access"/);
 await page.click('department-model-access','test-team');
 const html=page.node('#modal-content').innerHTML;
 assert.match(html,/合成团队/);assert.match(html,/Ultra/);assert.match(html,/默认.*快速.*超快/);
 assert.doesNotMatch(html,/Google Antigravity|department-provider-gemini|搜索模型/);
 assert.match(html,/gpt-6\.1-sol.*gpt-6\.2-astra.*gpt-6\.2-sol.*gpt-6\.10-test/);
 assert.match(html,/<details[^>]+class="department-model-group"/);
 assert.doesNotMatch(html,/value="gemini\/test"/);
 page.run('globalThis.FormData=class{get(){return "true";}getAll(name){return name==="allowed_model"?["gpt-6.1-sol"]:name==="reasoning_level"?["low","medium"]:name==="speed_tier"?["default"]:[];}}');
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes,[{enabled:true,models:['gpt-6.1-sol','gemini/test'],blocked_efforts:['gemini:high','high','xhigh','max','ultra'],blocked_tiers:['fast','ultrafast'],expected_version:2}]);
 googleEnabled=true;
 await page.click('department-model-access','test-team');
 assert.match(page.node('#modal-content').innerHTML,/role="tab"[^>]*>Google Antigravity/);
 assert.match(page.node('#modal-content').innerHTML,/value="gemini\/test" checked/);
});

test('external account uses its connection method as the account label',async()=>{
 const page=await ui(()=>response({}));
 const data=accountDetailSnapshot(accountMetadataSnapshot());
 Object.assign(data.accounts[0],{auth_mode:'openai_api',access_method:'external_api'});
 page.run('admin=true;state='+JSON.stringify(data)+";accountPoolFilters.list='keys';");
 assert.match(page.run('packagePoolTable()'),/<small>外部 API<\/small>/);
 page.run("openAccountManagement('account-one')");
 assert.match(page.node('#modal-content').innerHTML,/<p class="hint">外部 API<\/p>/);
});


test('platform account tabs show each account once with its configured access type',async()=>{
 const page=await ui(()=>response({})),data=accountDetailSnapshot(accountMetadataSnapshot());
 data.capabilities.accountProviderGroups=true;
 data.enabledPlatforms=['openai','claude','gemini'];
 const base=data.accounts[0];
 data.accounts=[{...base,name:'OpenAI 来源甲'},
  {...base,id:'official',name:'OpenAI 来源乙',auth_mode:'openai_api'},
  {...base,id:'claude-api',name:'Claude 来源甲',provider_family:'claude',access_method:'external_api',auth_mode:'openai_api'},
  {...base,id:'agy',name:'AGY 来源甲',kind:'gemini',auth_mode:'platform'}];
 page.run('state='+JSON.stringify(data)+";accountPoolFilters.list='openai';");
 const openai=page.run('packagePoolTable()');
 assert.match(openai,/<th>类型<\/th>/);assert.match(openai,/官方 Key/);
 assert.match(openai,/OpenAI 来源甲/);assert.doesNotMatch(openai,/Claude 来源甲/);
 page.run("accountPoolFilters.list='claude'");
 assert.match(page.run('packagePoolTable()'),/Claude 来源甲[^]*第三方 Key/);
 page.run("state.enabledPlatforms=['openai'];");
 assert.deepEqual(JSON.parse(page.run('JSON.stringify(accountPoolTabs().map(([id])=>id))')),['openai']);
 assert.doesNotMatch(page.run('packagePoolTable()'),/Claude 来源甲/);
});

test('在 API 账号设置里单独改名不提交凭据或使用范围',async()=>{
 const writes=[];
 const value={...snapshot(),capabilities:{...snapshot().capabilities,apiAccountScope:true},keys:[],sessions:[],
  accounts:managedAccounts().map(row=>row.auth_mode==='openai_api'?{...row,api_usage_scope:'shared',api_scope_version:4}:row)};
 const page=await ui((path,options)=>{
  if(options.method==='PATCH'){writes.push({path,body:JSON.parse(options.body)});return response({});}
  return response(value);
 });
 page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";');
 await page.click('api-account-settings','api-one');
 assert.match(page.node('#modal-content').innerHTML,/<input name="name" maxlength="60" required value=/);
 useSyntheticForm(page,{name:' API 备用账号 ',api_key:'',api_usage_scope:'shared'});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes,[{path:'/api/admin/accounts/api-one',body:{name:'API 备用账号'}}]);
});

test('API 实时负载忽略历史权重，耗尽时即使旧值为100也显示零',async()=>{
 const page=await ui(()=>response({}));
 const weight=row=>page.run('accountWeightSummary('+JSON.stringify({auth_mode:'openai_api',enabled:1,state:'ready',api_weight:100,...row})+')');
 assert.equal(weight({route_block:'quota_exhausted',api_effective_weight:100}),'0.00%');
 assert.equal(weight({api_effective_weight:50}),'50.00%');
 assert.equal(weight({}),'待确认');
});

test('新系列未取得发布日期仍可在费率首页编辑，并提示日期同步异常',async()=>{
 const data=pricingState();
 data.modelReleaseState={error:'unavailable'};
 data.rates=[...Array.from({length:24},(_,i)=>({model:'fixture-'+i,release_date:'2026-11-11'})),{model:'gpt-6.3-astra'}].map(r=>({...r,input:'1',cached:null,output:'2'}));
 const page=await ui(()=>response(data));
 page.run('admin=true;state='+JSON.stringify(snapshot()));
 await page.click('pricing-settings');
 const html=page.node('#modal-content').innerHTML;
 assert.match(html,/发布日期同步异常/);
 assert.match(html,/<td>gpt-6\.3-astra<\/td>/);
});

test('第三方账号新增和编辑按平台展示协议，旧错配可修正，保留 Claude Responses',async()=>{
 const account={id:'api-one',name:'测试 API',kind:'codex',auth_mode:'openai_api',provider_family:'openai',
  access_method:'external_api',base_url:'https://synthetic.example/v1',external_protocol:'messages'};
 const value={...snapshot(),capabilities:{accountProviderGroups:true,externalApi:true},enabledPlatforms:['openai','claude'],accounts:[account]};
 const writes=[];
 const page=await ui((path,options)=>{
  if(options.method==='PATCH')writes.push(JSON.parse(options.body));
  return response(path==='/api/admin/accounts/api-one'?account:value);
 });
 page.run('admin=true;state='+JSON.stringify(value)+';tab="accounts";');
 const provider=page.node('#grouped-account-platform'),protocol=page.node('#external-api-protocol');
 page.node('#grouped-account-price').querySelector=()=>({});
 for(const company of [true,false]){
  page.run('openGroupedAccountCreation('+company+')');
  assert.equal(protocol.value,'responses');
  assert.doesNotMatch(protocol.innerHTML,/messages/);
  provider.value='claude';provider.onchange();
  assert.equal(protocol.value,'messages');
  assert.match(protocol.innerHTML,/responses/);
  provider.value='openai';provider.onchange();
  assert.doesNotMatch(protocol.innerHTML,/messages/);
 }
 await page.click('api-account-settings','api-one');
 assert.match(page.node('#modal-content').innerHTML,/需改用 Claude/);
 const edit=page.node('#external-provider-family');
 edit.value='claude';edit.onchange();
 assert.match(protocol.innerHTML,/messages/);
 assert.equal(protocol.value,'messages');
 edit.value='openai';edit.onchange();
 assert.equal(protocol.value,'responses');
 assert.doesNotMatch(protocol.innerHTML,/messages/);
 edit.value='claude';edit.onchange();
 useSyntheticForm(page,{name:account.name,provider_family:edit.value,external_protocol:protocol.value,base_url:account.base_url,api_key:''});
 await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {disabled:false};}}});
 assert.deepEqual(writes,[{provider_family:'claude'}]);
 account.provider_family='claude';account.external_protocol='responses';
 await page.click('api-account-settings','api-one');
 assert.match(page.node('#modal-content').innerHTML,/value="responses" selected/);
 page.run("state.enabledPlatforms=['openai']");
 assert.doesNotMatch(page.run('externalUrlControl()'),/messages/);
});
