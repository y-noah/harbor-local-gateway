import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const response=body=>({ok:true,status:200,json:async()=>body});
async function ui(fetcher=()=>response({rows:[],next:null}),{session=null}={}){
 const nodes=new Map(),storage=new Map(),calls=[],events=new Map();let reloads=0;
 const node=id=>{if(!nodes.has(id))nodes.set(id,{dataset:{},value:'',innerHTML:'',textContent:'',classList:{add(){},remove(){},toggle(){}},open:false,close(){this.open=false;},showModal(){this.open=true;}});return nodes.get(id);};
 const context=vm.createContext({window:{},AbortController,URLSearchParams,URL,console,FormData:class{constructor(){}get(){return '合成名称';}},document:{querySelector:node,querySelectorAll:()=>[],addEventListener:(name,fn)=>events.set(name,fn),activeElement:{tagName:'BODY'}},navigator:{clipboard:{writeText:async()=>{}}},sessionStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},location:{hash:'',reload(){reloads++;}},setInterval(){},setTimeout(){},clearTimeout(){},fetch:async(path,options)=>{if(path==='/api/auth/session')return typeof session==='function'?session():response(session||{authenticated:false});calls.push({path,options});return fetcher(path,options);}});
 vm.runInContext(source,context);await new Promise(setImmediate);return {run:code=>vm.runInContext(code,context),node,calls,storage,reloads:()=>reloads,click:(action,id='')=>events.get('click')({target:{closest:selector=>selector==='[data-action]'?{dataset:{action,id}}:null}})};
}
const root="admin=true;applyManagementIdentity({role:'super_admin',view:'global',department_id:null});";
test('legacy uses no view header, department admin ignores stored selector and has no global controls',async()=>{
 const page=await ui();await page.run("api('/api/admin/state')");assert.equal(page.calls[0].options.headers['X-Harbor-Department'],undefined);
 page.storage.set('harbor.department-view',JSON.stringify({id:'other-department',name:'其他部门'}));page.run("admin=true;applyManagementIdentity({role:'department_admin',department_id:'department-a',department_name:'合成部门A'});showShell()");await page.run("api('/api/admin/state')");assert.equal(page.calls.at(-1).options.headers['X-Harbor-Department'],'department-a');assert.match(page.node('#department-context').innerHTML,/合成部门A/);assert.doesNotMatch(page.node('#department-context').innerHTML,/department-picker/);assert.doesNotMatch(page.run('managementSettings()'),/pricing-settings|data-action="backup"/);
});
test('普通管理员不能通过缓存或切换动作改变读取写入范围',async()=>{
 const page=await ui(()=>response({ok:true}));page.storage.set('harbor.department-view',JSON.stringify({id:'department-b'}));page.run("admin=true;applyManagementIdentity({role:'department_admin',department_id:'department-a',department_name:'团队A'});state={private:'same-team'}");
 await page.run("api('/api/admin/state')");page.run("switchDepartment('department-b','团队B')");await page.run("api('/api/admin/members','POST',{})");
 assert.ok(page.calls.every(call=>call.options.headers['X-Harbor-Department']==='department-a'));assert.equal(page.run('departmentView'),'department-a');assert.equal(page.run('state.private'),'same-team');assert.equal(page.reloads(),0);assert.equal(page.storage.has('harbor.department-view'),false);
});
test('旧身份创建的表单在身份纪元改变后不能提交',async()=>{
 const page=await ui();page.run(root+"globalThis.submitted=0;formModal('新建','', '',async()=>{submitted++})");const submit=page.node('#dialog-form').onsubmit;page.run('authEpoch++');await submit({preventDefault(){},target:{querySelector(){return {};}}});assert.equal(page.run('submitted'),0);
});
test('department and management key lists follow cursor pagination and revoke the selected version',async()=>{
 const page=await ui((path,options)=>{if(options.method==='POST')return response({});if(path.includes('management-keys'))return response({rows:[{id:'key-one',label:'合成Key',prefix:'hdm_sample',enabled:true,version:3,created:2}],next:{created:2,id:'key-one'}});return response({rows:[{id:path.includes('after_id')?'department-b':'department-a',name:'合成部门',enabled:true,version:2}],next:path.includes('after_id')?null:{created:1,id:'department-a'}});});page.run(root);await page.run('openDepartments()');await page.run("departmentAction('department-more','')");assert.match(page.calls.at(-1).path,/after_id=department-a/);assert.equal(page.run('departmentDialog.rows.length'),2);await page.run("openDepartmentKeys('department-b')");await page.run("departmentAction('department-keys-more','')");assert.match(page.calls.at(-1).path,/department-b\/management-keys.*after_id=key-one/);await page.run("departmentAction('department-key-revoke','key-one')");const submit=page.node('#dialog-form').onsubmit;await submit({preventDefault(){},target:{querySelector(){return {};}}});const write=page.calls.find(call=>call.options.method==='POST');assert.equal(write.path,'/api/admin/departments/department-b/management-keys/key-one/revoke');assert.deepEqual(JSON.parse(write.options.body),{expected_version:3});
});

test('超管不恢复缓存团队与名称，只采用服务端身份且无需额外部门查询',async()=>{
 const page=await ui();page.storage.set('harbor.department-view',JSON.stringify({id:'department-b',name:'缓存伪造名称'}));page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',department_name:'服务端团队A'})");await page.run('verifyManagementView()');assert.equal(page.run('departmentView'),'department-a');assert.equal(page.run('departmentViewName'),'服务端团队A');assert.equal(page.calls.length,0);assert.equal(page.storage.has('harbor.department-view'),false);
});
test('GET remains cancellable after headers arrive and before its JSON body completes',async()=>{
 let finish;const page=await ui(()=>({ok:true,status:200,json:()=>new Promise(resolve=>finish=resolve)}));page.run(root+"globalThis.reader=new AbortController()");const pending=page.run("api('/api/admin/wait','GET',undefined,'',reader.signal)");await new Promise(setImmediate);assert.equal(page.run('adminReads.size'),1);page.run('reader.abort()');assert.equal(page.calls[0].options.signal.aborted,true);finish({ok:true});await pending;assert.equal(page.run('adminReads.size'),0);
});

test('overview labels accurately distinguish a department from the global company view',async()=>{
 const page=await ui();page.run(root+"state={totals:{requests:0,success:0},accounts:[],members:[],daily:[],busy:0,queue:0,capabilities:{typeStatistics:true}};departmentView='department-a';departmentViewName='A';render()");assert.doesNotMatch(page.node('#content').innerHTML,/可用账号（当前部门）/);assert.match(page.node('#content').innerHTML,/员工（当前部门）/);assert.match(page.node('#content').innerHTML,/当前部门全部类型/);assert.doesNotMatch(page.node('#content').innerHTML,/全公司/);page.run("departmentView='global';render()");assert.match(page.node('#content').innerHTML,/全公司全部类型/);
});
test('公司总览按真实团队数及同一费用快照展示，团队仍显示员工和排队',async()=>{
 const page=await ui();
 page.run("admin=true;applyManagementIdentity({role:'super_admin',view:'global',department_id:null,company_management:true});state={usageWindow:{start:0,end:604800000},accounts:[],members:[],memberCount:16,departmentCount:3,daily:[],totals:{requests:0,success:0},capabilities:{overviewCost:true}};render()");
 let html=page.node('#content').innerHTML;
 assert.match(html,/当前团队数<\/div><div class="stat-value">3</);assert.match(html,/近7天消耗（USD）<\/div><div class="stat-value">—</);
 assert.doesNotMatch(html,/员工（全公司）|处理中 \/ 排队/);
 page.run("overviewCostData={usageWindow:state.usageWindow,daily:[{day:'1970-01-01',standard:{total:1.23}},{day:'1970-01-02',standard:{total:2.78,unpriced:1}}]};render()");
 assert.match(page.node('#content').innerHTML,/近7天消耗（USD）<\/div><div class="stat-value">\$4\.01<\/div><small>含待核对记录/);
 page.run("overviewCostData.daily=[]");assert.match(page.run('overviewCostTotal()'),/\$0\.00/);
 page.run("overviewCostData.daily=[{standard:{total:null,unpriced:1}}]");assert.match(page.run('overviewCostTotal()'),/—/);
 page.run("departmentView='department-a';render()");html=page.node('#content').innerHTML;
 assert.match(html,/员工（当前部门）<\/div><div class="stat-value">16</);assert.match(html,/处理中 \/ 排队/);assert.doesNotMatch(html,/当前团队数|overview-cost-total/);
});

test('侧栏只保留范围，部门管理分类仅超管可见且整块内容位于系统管理',async()=>{
 const page=await ui();page.run(root+"showShell()");assert.match(page.node('#department-context').innerHTML,/范围：全局视图/);assert.doesNotMatch(page.node('#department-context').innerHTML,/超级管理员|department-picker|业务操作/);
 assert.match(page.run('connectionTabs()'),/部门管理/);assert.match(page.run('departmentManagementContext()'),/<table>.*团队名称/);assert.doesNotMatch(page.run('departmentManagementContext()'),/department-picker/);
 page.run("applyManagementIdentity({role:'department_admin',department_id:'department-a',department_name:'合成团队A'})");assert.doesNotMatch(page.run('connectionTabs()'),/部门管理/);assert.equal(page.run('departmentManagementContext()'),'');
});
test('全局新建和员工批量配置在输入前选择团队，不提交预览或业务写请求',async()=>{
 for(const action of ['create-member','members-configure-selected','create-account','routing-weights','device-policy','package-policy','extra-global']){
  const page=await ui(()=>response({rows:[{id:'department-a',name:'合成A',enabled:true}],next:null}));page.run(root);
  await page.click(action,'synthetic');assert.match(page.node('#modal-content').innerHTML,/选择业务所属部门/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/<form|department-key-create|department-create/);assert.ok(page.calls.every(call=>call.options.method==='GET'));assert.equal(page.calls[0].path,'/api/admin/departments?limit=20');
 }
});
test('全局使用类型管理先选团队，不读取或呈现跨团队同码目录',async()=>{
 const page=await ui(()=>response({rows:[{id:'department-a',name:'合成A',enabled:true},{id:'department-b',name:'合成B',enabled:true}],next:null}));page.run(root);
 await page.click('member-types');assert.match(page.node('#modal-content').innerHTML,/选择业务所属部门/);assert.equal(page.calls.some(call=>call.path==='/api/admin/member-types'),false);
 await page.run("openUsageTypes('edit','type-a')");assert.equal(page.calls.some(call=>call.path==='/api/admin/member-types'),false);assert.doesNotMatch(page.node('#modal-content').innerHTML,/type-editor|保存默认/);
});
test('全局月费按单账号服务端归属定位，不猜默认部门，不读取月费或提交global写入',async()=>{
 const page=await ui(path=>response(path==='/api/admin/accounts/account-a'?{id:'account-a',department_id:'department-b'}:{id:'department-b',name:'服务端团队B',enabled:true}));page.run(root);
 await page.run("openSubscriptionPrice('account-a')");assert.deepEqual(page.calls.map(c=>c.path),['/api/admin/accounts/account-a','/api/admin/departments/department-b']);assert.match(page.node('#modal-content').innerHTML,/服务端团队B/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/subscription-price-form|department-default/);
 await page.run("departmentAction('department-select','department-b')");assert.equal(page.storage.has('harbor.department-view'),false);assert.equal(page.reloads(),0);assert.equal(page.run('departmentView'),'global');
});
test('全局归属缺失或迟到不打开业务表单，未选部门写在fetch前拒绝，全局系统操作保留',async()=>{
 const page=await ui(()=>response({id:'account-a'}));page.run(root);await page.run("openSubscriptionPrice('account-a')");assert.equal(page.calls.length,1);assert.match(page.node('#modal-content').innerHTML,/归属信息不完整/);
 await assert.rejects(page.run("api('/api/admin/member-config-batches/preview','POST',{})"),/先选择业务所属部门/);assert.equal(page.calls.length,1);
 await page.run("api('/api/admin/pricing','PATCH',{})");assert.equal(page.calls.at(-1).options.headers['X-Harbor-Department'],'global');
 page.run("departmentView='department-b'");await page.run("api('/api/admin/accounts/account-a/subscription','PATCH',{monthly_usd:200,expected_version:0})");assert.equal(page.calls.at(-1).options.headers['X-Harbor-Department'],'department-b');
});
test('员工分页与兼容列表在所有范围均不展示所属团队列或团队名称',async()=>{
 const page=await ui();page.run(root+"state={capabilities:{},keys:[]};globalThis.rows=[{id:'member-a',name:'合成员工',department_id:'department-a',department_name:'服务端团队A',enabled:1,key_count:0}];membersData={rows,types:[],pagination:{page:1,pageSize:20,total:1,totalPages:1}}");
 for(const scope of ['global','department-a']){
  page.run('departmentView='+JSON.stringify(scope));
  for(const markup of [page.run('memberTable(rows)'),page.run('pagedMembersSection()')]){assert.doesNotMatch(markup,/所属团队|服务端团队A|归属待核对/);assert.match(markup,/合成员工/);assert.equal((markup.match(/<th>/g)||[]).length,(markup.match(/<td(?:[ >])/g)||[]).length);}
 }
 assert.equal(page.calls.length,0);
});
test('全局同码类型筛选显示服务端团队，不按code合并不同类型，团队视图标签保持简洁',async()=>{
 const page=await ui();page.run(root+"typeCatalog=[{id:'type-a',code:'A',name:'研发',department_name:'真实团队甲'},{id:'type-b',code:'A',name:'研发',department_name:'真实团队乙'}]");
 const options=page.run("typeOptions('type-b')");assert.match(options,/value="type-a"[^>]*>A · 研发 · 真实团队甲/);assert.match(options,/value="type-b" selected>A · 研发 · 真实团队乙/);
 page.run("departmentView='department-a'");assert.doesNotMatch(page.run('typeOptions()'),/真实团队/);
});
test('剩余额度区分确定金额、计价缺失、首次加载与旧值更新，不把未知变为满额',async()=>{
 const page=await ui();page.run("globalThis.limitRow={usage_limits:{enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'100'}]},limit_usage:[{model:'gpt-6.1-sol',hours:24,limit_usd:'100',remaining_usd:'73.21',unresolved:0}]}");
 assert.match(page.run('memberLimitSummary(limitRow,{})'),/<strong[^>]*>\$73\.21<\/strong> \/ \$100\.00/);
 assert.match(page.run('memberLimitSummary(limitRow,{usagePending:true})'),/\$73\.21.*更新中/);
 assert.match(page.run('memberLimitSummary(limitRow,{usageError:true})'),/\$73\.21.*更新失败，保留上次结果/);
 page.run('limitRow.limit_usage[0].unresolved=2;limitRow.limit_usage[0].remaining_usd="100"');const partial=page.run('memberLimitSummary(limitRow,{})');assert.match(partial,/<strong[^>]*>\$100\.00<\/strong> \/ \$100\.00.*2条未计价/);assert.doesNotMatch(partial,/请求受限|暂不可算/);
 for(const missing of ['null','undefined']){page.run('limitRow.limit_usage[0].remaining_usd='+missing);const unknown=page.run('memberLimitSummary(limitRow,{})');assert.match(unknown,/剩余额度获取失败.*2条未计价/);assert.doesNotMatch(unknown,/<strong[^>]*>\$(?:100|0)\.00<\/strong>/);}
 page.run('limitRow.limit_usage=[]');assert.match(page.run('memberLimitSummary(limitRow,{usagePending:true})'),/剩余额度加载中/);assert.match(page.run('memberLimitSummary(limitRow,{usageError:true})'),/剩余额度获取失败/);
});
test('团队分配设置主动读取该团队权重，缺失时可重试而非要求无效的全局刷新',async()=>{
 const page=await ui(()=>response({error:{message:'合成权重读取失败'}},503));page.run(root+"departmentView='department-a';departmentViewName='团队A';state={accounts:[],capabilities:{}};");
 await page.run('openSubscriptionWeights()');assert.equal(page.calls.at(-1).path,'/api/admin/state?view=accounts&people=none');assert.equal(page.calls.at(-1).options.headers['X-Harbor-Department'],'department-a');assert.match(page.node('#modal-content').innerHTML,/重新读取当前团队权重/);assert.doesNotMatch(page.node('#modal-content').innerHTML,/请先刷新账号状态|账号池全局/);
});
test('全局账号按服务端所属团队权重展示，不跨团队归一化且兼容策略不伪造百分比',async()=>{
 const page=await ui();page.run(root+"state={capabilities:{accountPackages:true},accounts:[]};globalThis.account={id:'a',kind:'codex',routing_weight:{effective:75,department_id:'department-a',department_name:'团队甲',strategy:{source:'weighted'}}}");
 assert.equal(page.run('accountWeightSummary(account)'),'75.00%');
 page.run("account.routing_weight.strategy={source:'legacy'}");assert.match(page.run('accountWeightSummary(account)'),/不使用百分比/);
 page.run("account.routing_weight.strategy={source:'legacy_compatibility',effective:false}");assert.match(page.run('accountWeightSummary(account)'),/不使用百分比/);
 page.run("account.auth_mode='platform'");assert.equal(page.run('accountWeightSummary(account)'),'独立通道');
});
test('有效管理Key按原部门和Key回读，仅显示在当前弹窗且历史Key明确无法恢复',async()=>{
 let stored=true;const page=await ui(path=>response(path.endsWith('/reveal')?stored?{available:true,secret:'synthetic-secret'}:{available:false,reason:'not_stored'}:{rows:[{id:'key-a',enabled:true}],next:null}));page.run(root);
 await page.run("openDepartmentKeys('department-a')");assert.match(page.node('#modal-content').innerHTML,/department-key-reveal/);await page.run("departmentAction('department-key-reveal','key-a')");assert.equal(page.node('#department-secret').textContent,'synthetic-secret');assert.equal(page.calls.at(-1).path,'/api/admin/departments/department-a/management-keys/key-a/reveal');
 stored=false;await page.run("openDepartmentKeys('department-a')");await page.run("departmentAction('department-key-reveal','key-a')");assert.match(page.node('#modal-content').innerHTML,/历史 Key 未保存可恢复的原文/);
});

test('缺少副本的团队 Key 直接显示状态，只有已保存的 Key 提供回读',async()=>{
 for(const [recovery,hint] of [['not_stored','使用此 Key 登录后可回读'],['storage_not_enabled','未启用回读存储']]){
  const page=await ui(()=>response({rows:[{id:'key-a',label:'合成管理 Key',enabled:true,recovery}],next:null}));page.run(root);
  await page.run("openDepartmentKeys('department-a')");assert.ok(page.node('#modal-content').innerHTML.includes(hint));
  assert.doesNotMatch(page.node('#modal-content').innerHTML,/department-key-reveal/);
  await page.run("departmentAction('department-key-reveal','key-a')");assert.equal(page.calls.some(call=>call.path.endsWith('/reveal')),false);
 }
});

test('超管团队管理独立使用global范围，业务读写始终留在服务端本部门',async()=>{
 const page=await ui();page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',department_name:'团队A'})");
 await page.run("api('/api/admin/departments?limit=20')");await page.run("api('/api/admin/departments/department-b/management-keys/key-b/reveal','POST',{})");await page.run("api('/api/admin/state')");await page.run("api('/api/admin/members','POST',{})");assert.deepEqual(page.calls.map(call=>call.options.headers['X-Harbor-Department']),['global','global','department-a','department-a']);
});
test('默认团队停用仍保持超管会话与团队恢复入口，不循环读取业务数据',async()=>{
 const page=await ui();page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',department_name:'团队A',business_available:false});state=null;render()");
 assert.match(page.node('#content').innerHTML,/当前团队已停用/);assert.match(page.node('#content').innerHTML,/department-picker/);await page.run('refresh()');assert.equal(page.calls.length,0);assert.equal(page.run('admin'),true);
 await page.click('department-picker');assert.equal(page.calls.at(-1).options.headers['X-Harbor-Department'],'global');assert.match(page.node('#content').innerHTML,/<table>.*团队名称/);assert.equal(page.node('#modal').open,false);assert.equal(page.run('admin'),true);
});

test('停用团队导航与直接业务读取均在fetch前拒绝，团队恢复接口仍可用',async()=>{
 const page=await ui();page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',business_available:false});state=null");
 for(const next of ['overview','members','accounts','usage','system','history']){page.run('setTab('+JSON.stringify(next)+')');assert.match(page.node('#content').innerHTML,/当前团队已停用/);}
 for(const path of ['/api/admin/state','/api/admin/history','/api/admin/members'])await assert.rejects(page.run('api('+JSON.stringify(path)+')'),/当前团队已停用/);
 assert.equal(page.calls.length,0);await page.run("api('/api/admin/departments')");assert.equal(page.calls.length,1);assert.equal(page.calls[0].options.headers['X-Harbor-Department'],'global');assert.equal(page.run('admin'),true);
});
test('启用本团队后先重新读取真实业务state，关闭团队管理可恢复主页面',async()=>{
 const identity={role:'super_admin',department_id:'department-a',department_name:'团队A',business_available:true};
 const snapshot={totals:{tokens:0,requests:0,success:0,reserved:0},accounts:[],members:[],daily:[],busy:0,queue:0,capabilities:{}};
 const page=await ui((path,options)=>response(path.startsWith('/api/admin/state')?snapshot:path.startsWith('/api/admin/departments')&&options.method==='GET'?{rows:[{id:'department-a',name:'团队A',enabled:false,version:2}],next:null}:{}),{session:{authenticated:true,identity}});
 page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',department_name:'团队A',business_available:false});state=null");const initialCalls=page.calls.length;await page.run('openDepartments()');await page.run("departmentAction('department-edit','department-a')");page.run("globalThis.FormData=class{get(key){return key==='enabled'?'true':'团队A'}}");await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {};}}});
 assert.equal(page.run('state.totals.requests'),0);assert.equal(page.run('managementIdentity.business_available'),true);const reads=page.calls.slice(initialCalls).filter(call=>call.path.startsWith('/api/admin/state'));assert.equal(reads.length,1);assert.equal(reads[0].options.headers['X-Harbor-Department'],'department-a');page.run('close();render()');assert.doesNotMatch(page.node('#content').innerHTML,/当前团队已停用|工作空间读取失败/);assert.match(page.node('#content').innerHTML,/员工（当前部门）/);
});

const recoverySnapshot=tab=>({totals:{tokens:0,requests:0,success:0,reserved:0},accounts:[],members:[],keys:[],daily:[],busy:0,queue:0,capabilities:{pagedMembers:tab==='members',sessionStateView:true},view:tab==='sessions'?'sessions':'overview',sessions:[],sessionsPagination:{page:1,pageSize:20,total:0,totalPages:1},endpoint:'http://synthetic.invalid'});
for(const delayed of ['PATCH','session'])for(const aftermath of ['close','new-dialog','new-login'])for(const retainedTab of ['overview','sessions','members'])test(`本团队恢复生命周期：延迟${delayed}／${aftermath}／保留${retainedTab}`,async()=>{
 let release,started,activeSession=false;const entered=new Promise(resolve=>started=resolve),identity={role:'super_admin',department_id:'department-a',department_name:'团队A',business_available:true},snapshot=recoverySnapshot(retainedTab);
 const members={rows:[],types:[],pagination:{page:1,pageSize:20,total:0,totalPages:1}};
 const pause=body=>new Promise(resolve=>{release=()=>resolve(response(body));started();});
 const page=await ui((path,options)=>path.startsWith('/api/admin/state')?response(snapshot):path.startsWith('/api/admin/members')?response(members):options.method==='PATCH'&&delayed==='PATCH'?pause({}):response(options.method==='GET'?{rows:[{id:'department-a',name:'团队A',enabled:false,version:2}],next:null}:{}),{session:()=>!activeSession?response({authenticated:false}):delayed==='session'?pause({authenticated:true,identity}):response({authenticated:true,identity})});
 activeSession=true;page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',department_name:'团队A',business_available:false});state=null;tab="+JSON.stringify(retainedTab));await page.run('openDepartments()');await page.run("departmentAction('department-edit','department-a')");page.run("globalThis.FormData=class{get(key){return key==='enabled'?'true':'团队A'}}");const before=page.calls.length,pending=page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {};}}});await entered;
 page.run('close()');if(aftermath==='new-dialog')page.run('modal("后来弹窗")');if(aftermath==='new-login')page.run("authEpoch++;applyManagementIdentity({role:'super_admin',department_id:'department-b',business_available:true});state={marker:'new-login'}");release();await pending;await new Promise(setImmediate);
 if(aftermath==='new-login'){assert.equal(page.run('managementIdentity.department_id'),'department-b');assert.equal(page.run('state.marker'),'new-login');assert.equal(page.calls.slice(before).filter(call=>call.path.startsWith('/api/admin/state')).length,0);}
 else{assert.equal(page.run('managementIdentity.business_available'),true);assert.equal(page.run('state.view'),snapshot.view);assert.equal(page.run('pageDataReady()'),true);if(retainedTab==='members')assert.ok(page.calls.slice(before).some(call=>call.path.startsWith('/api/admin/members')));if(aftermath==='new-dialog')assert.equal(page.node('#modal-content').innerHTML,'后来弹窗');else assert.equal(page.node('#modal').open,false);}
});
test('公司部门配置先显示且用量读取失败仍可编辑上限',async()=>{
 let rejectUsage,attempts=0;
 const row={id:'test',name:'合成团队',enabled:true,daily_quota:{usage_pending:true,version:2,limit_usd:'100',state:'configured'}};
 const page=await ui(path=>path.includes('quota_view=policy')?response({rows:[row]}):++attempts===1?new Promise((_,reject)=>{rejectUsage=reject;}):response({rows:[{...row,daily_quota:{version:2,limit_usd:'100',used_usd:'7.50',state:'active'}}]}));
 page.run("admin=true;applyManagementIdentity({role:'super_admin',view:'global',company_management:true});tab='playground';connectionView='departments'");
 await page.run('loadDepartmentPage()');
 assert.match(page.node('#content').innerHTML,/用量查询中.*100\.00/);
 rejectUsage(Error('合成查询超时'));await new Promise(setImmediate);
 assert.match(page.node('#content').innerHTML,/用量暂不可用.*100\.00/);
 await page.run("departmentAction('department-quota-edit','test')");
 assert.match(page.node('#modal-content').innerHTML,/name="quota_usd"[^>]*value="100"/);
 await page.run("close();departmentAction('department-usage-retry','')");
 assert.match(page.node('#content').innerHTML,/7.50.*100.00/);
 assert.equal(page.calls.filter(call=>call.path.includes('quota_view=policy')).length,1);
});

test('会话页恢复首请求显式sessions视图并保留非空筛选，控件与筛选结果一致',async()=>{
 let enabled=false;const identity={role:'super_admin',department_id:'department-a',department_name:'团队A',business_available:true};const paths=[];
 const filtered={...recoverySnapshot('sessions'),capabilities:{sessionStateView:true,sessionFilters:true},sessions:[{id:'matched-session',protocol:'responses',client_session_id:'matched-filter-client',member_name:'筛选员工',account_name:'筛选账号',enabled:1,state:'active',updated:Date.now()}]};
 const page=await ui((path,options)=>{if(path.startsWith('/api/admin/state')){paths.push(path);const params=new URL(path,'http://test').searchParams;return response(params.get('view')==='sessions'&&params.get('session_q')==='精确查询'&&params.get('session_status')==='enabled'?filtered:{...recoverySnapshot('overview'),sessions:[{id:'unfiltered-session',client_session_id:'unfiltered-client'}]});}if(path.startsWith('/api/admin/member-types'))return response({types:[]});if(options.method==='PATCH'){enabled=true;return response({});}return response({rows:[{id:'department-a',name:'团队A',enabled:false,version:2}],next:null});},{session:()=>response(enabled?{authenticated:true,identity}:{authenticated:false})});
 page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'department-a',business_available:false});state=null;tab='sessions';sessionsFilters={q:'精确查询',type:'',account:'',status:'enabled'}");await page.run('openDepartments()');await page.run("departmentAction('department-edit','department-a')");page.run("globalThis.FormData=class{get(key){return key==='enabled'?'true':'团队A'}}");await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {};}}});page.run('close();render()');
 assert.equal(paths.length,1);const params=new URL(paths[0],'http://test').searchParams;assert.equal(params.get('view'),'sessions');assert.equal(params.get('session_q'),'精确查询');assert.equal(params.get('session_status'),'enabled');assert.equal(page.run('sessionsConfirmedFilters.q'),'精确查询');assert.equal(page.run('sessionsConfirmedFilters.status'),'enabled');assert.match(page.node('#content').innerHTML,/value="精确查询"/);assert.match(page.node('#content').innerHTML,/matched-filter-client/);assert.doesNotMatch(page.node('#content').innerHTML,/unfiltered-client/);assert.equal(page.run('pageDataReady()'),true);
});

 test('部门页直接载入表格，分页替换行且关闭编辑后页面数据保留',async()=>{
 const page=await ui(path=>response({rows:[{id:path.includes('after_id')?'b':'a',name:path.includes('after_id')?'合成乙':'合成甲',enabled:true,management_keys:2,version:1}],next:path.includes('after_id')?null:{created:1,id:'a'}}));
 page.run(root+"tab='playground';connectionView='departments';render()");await new Promise(setImmediate);
 assert.match(page.node('#content').innerHTML,/<table>.*合成甲/);assert.doesNotMatch(page.node('#content').innerHTML,/department-picker|每个部门独立/);assert.equal(page.node('#modal').open,false);
 await page.run("departmentAction('department-page-next','')");assert.match(page.calls.at(-1).path,/after_id=a/);assert.match(page.node('#content').innerHTML,/合成乙/);assert.doesNotMatch(page.node('#content').innerHTML,/合成甲/);
 await page.run("departmentAction('department-edit','b')");assert.match(page.node('#modal-content').innerHTML,/合成乙/);page.run('close();render()');assert.match(page.node('#content').innerHTML,/合成乙/);
 await page.run("loadDepartmentPage({size:50,reset:true})");assert.equal(page.calls.at(-1).path,'/api/admin/departments?limit=50');assert.equal(page.run('departmentPage.cursors.length'),1);
 });
 test('部门列表旧登录的迟到响应不展示给新身份，失败保留表格并提供重试',async()=>{
 let finish;const page=await ui(()=>new Promise(resolve=>finish=resolve));page.run(root+"tab='playground';connectionView='departments'");const pending=page.run('loadDepartmentPage()');page.run("authEpoch++;applyManagementIdentity({role:'department_admin',department_id:'other'});tab='overview'");finish(response({rows:[{id:'a',name:'旧身份内容'}],next:null}));await pending;assert.doesNotMatch(page.node('#content').innerHTML,/旧身份内容/);
 const failed=await ui(()=>{throw Error('合成读取失败')});failed.run(root+"tab='playground';connectionView='departments'");await failed.run('loadDepartmentPage()');assert.match(failed.node('#content').innerHTML,/<table>/);assert.match(failed.node('#content').innerHTML,/合成读取失败.*department-page-retry/);assert.equal(failed.run('departmentPage.loading'),false);
 });

test('团队页新建保存回表，管理Key生成和撤销同步主表计数',async()=>{
 let count=0,created=false;
 const page=await ui((path,options)=>{
  if(options.method==='POST'){
   if(path.endsWith('/management-keys')){count++;return response({secret:'synthetic-management-secret'});}
   if(path.endsWith('/revoke')){count--;return response({});}
   created=true;return response({});
  }
  if(path.includes('/management-keys'))return response({rows:[{id:'key-a',label:'合成用途',enabled:true,version:1}],next:null});
  return response({rows:[{id:'a',name:created?'新建合成团队':'合成团队',enabled:true,management_keys:count,version:1}],next:null});
 });
 page.run(root+"tab='playground';connectionView='departments'");await page.run('loadDepartmentPage()');
 await page.run("departmentAction('department-create','')");await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {};}}});
 assert.equal(page.node('#modal').open,false);assert.match(page.node('#content').innerHTML,/新建合成团队/);
 await page.run("openDepartmentKeys('a')");assert.match(page.node('#modal-content').innerHTML,/新建合成团队 · 管理 Key/);
 await page.run("departmentAction('department-key-create','a')");await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {};}}});await new Promise(setImmediate);
 assert.equal(page.run('departmentPage.rows[0].management_keys'),1);assert.match(page.node('#modal-content').innerHTML,/管理 Key 已生成/);
 await page.run("openDepartmentKeys('a')");await page.run("departmentAction('department-key-revoke','key-a')");await page.node('#dialog-form').onsubmit({preventDefault(){},target:{querySelector(){return {};}}});await new Promise(setImmediate);
 assert.equal(page.run('departmentPage.rows[0].management_keys'),0);assert.match(page.node('#modal-content').innerHTML,/新建合成团队 · 管理 Key/);
 });

test('超管进入团队采用可信回执、清空旧缓存并能返回自己的团队',async()=>{
 let target='b';const snapshot=recoverySnapshot('overview');
 const page=await ui(path=>response(path.startsWith('/api/admin/state')?snapshot:{rows:[],next:null}),{session:()=>response({authenticated:true,identity:{role:'super_admin',department_id:target,department_name:'服务端'+target,home_department_id:'a',business_available:true}})});
 page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'a',department_name:'团队A',home_department_id:'a'});state={private:'旧团队'};membersData={private:'旧员工'};requestsData={private:'旧请求'};pageStateCache.set('old',{private:1});memberFilters.q='旧搜索';globalThis.oldRead=new AbortController();adminReads.add(oldRead)");
 await page.run("switchDepartment('b')");assert.equal(page.run('departmentView'),'b');assert.equal(page.run('departmentViewName'),'服务端b');assert.equal(page.run('oldRead.signal.aborted'),true);assert.equal(page.run('membersData'),null);assert.equal(page.run('requestsData'),null);assert.equal(page.run('memberFilters.q'),'');assert.equal(page.run("pageStateCache.has('old')"),false);
 assert.match(page.run('departmentSidebar()'),/返回自己的团队/);assert.equal(page.calls.find(call=>call.path.startsWith('/api/admin/state')).options.headers['X-Harbor-Department'],'b');
 target='a';await page.run("departmentAction('department-home','')");assert.equal(page.run('departmentView'),'a');assert.doesNotMatch(page.run('departmentSidebar()'),/返回自己的团队/);
 });
test('团队切换拒绝停用和错配回执，旧登录迟到回执不改变新登录',async()=>{
 let value={role:'super_admin',department_id:'b',business_available:false},finish;
 const page=await ui(()=>response({}),{session:()=>new Promise(resolve=>finish=()=>resolve(response({authenticated:true,identity:value})))});
 page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'a'});state={private:'A'}");let pending=page.run("switchDepartment('b')");finish();await pending;assert.equal(page.run('departmentView'),'a');assert.equal(page.run('state.private'),'A');
 value={role:'super_admin',department_id:'c',business_available:true};pending=page.run("switchDepartment('b')");finish();await pending;assert.equal(page.run('departmentView'),'a');
 value={role:'super_admin',department_id:'b',business_available:true};pending=page.run("switchDepartment('b')");page.run("authEpoch++;applyManagementIdentity({role:'department_admin',department_id:'new'});state={private:'new'}");finish();await pending;assert.equal(page.run('departmentView'),'new');assert.equal(page.run('state.private'),'new');
 });

test('切换确认期间离开页面会丢弃迟到回执，不覆盖之后的导航',async()=>{
 let finish;const page=await ui(()=>response({}),{session:()=>new Promise(resolve=>finish=()=>resolve(response({authenticated:true,identity:{role:'super_admin',department_id:'b',business_available:true}})))});
 page.run("admin=true;applyManagementIdentity({role:'super_admin',department_id:'a'});state={private:'A'}");const pending=page.run("switchDepartment('b')");page.run("navigationVersion++;tab='accounts'");finish();await pending;assert.equal(page.run('departmentView'),'a');assert.equal(page.run('tab'),'accounts');assert.equal(page.run('scopeTransitioning'),false);
 });

for(const available of [true,false])test(`部门页面全局刷新只重读当前列表页，本团队可用=${available}`,async()=>{
 let revision=0;const page=await ui(path=>response({rows:[{id:'b',name:'合成'+(++revision),enabled:true,management_keys:0}],next:null}));
 page.run(root+"managementIdentity={...managementIdentity,business_available:"+available+"};tab='playground';connectionView='departments'");
 await page.run("loadDepartmentPage({cursors:[null,{created:1,id:'a'}],size:50})");const before=page.calls.length;await page.node('#refresh').onclick();
 assert.equal(page.calls.length,before+1);assert.equal(page.calls.at(-1).path,'/api/admin/departments?limit=50&after_created=1&after_id=a');assert.equal(page.calls.at(-1).options.headers['X-Harbor-Department'],'global');assert.match(page.node('#content').innerHTML,/合成2/);assert.equal(page.run('departmentPage.cursors.length'),2);assert.equal(page.node('#refresh').disabled,false);
 });

test('团队隐藏系统操作历史并拒绝恢复旧入口，公司可查看历史',async()=>{
 const page=await ui();
 page.run("admin=true;applyManagementIdentity({role:'department_admin',department_id:'department-a'});");
 assert.doesNotMatch(page.run('connectionTabs()'),/系统操作历史/);
 page.run("tab='history';rememberWorkspacePage();tab='overview';restoreWorkspacePage()");
 assert.equal(page.run('tab'),'playground');
 await page.click('connection-view','history');
 await page.click('routing-history');
 assert.ok(page.calls.every(call=>!call.path.startsWith('/api/admin/history')));
 page.run(root);
 assert.match(page.run('connectionTabs()'),/系统操作历史/);
});
test('空团队账号池按实际配置说明额度来源，公司列表不显示团队提示',async()=>{
 const page=await ui();
 page.run("admin=true;applyManagementIdentity({role:'department_admin',department_id:'department-a'});state={accounts:[],capabilities:{},company_pool_policy:{company:100,department:0}};");
 assert.match(page.run('packagePoolTable()'),/当前额度由公司提供/);
 page.run("state.accounts=[{id:'only-key',name:'专用 API',kind:'codex',auth_mode:'openai_api'}]");
 assert.match(page.run('packagePoolTable()'),/本团队暂无 OpenAI 订阅账号/);
 assert.doesNotMatch(page.run('packagePoolTable()'),/专用 API|当前额度由公司提供/);
 page.run("accountPoolFilters.list='keys'");assert.match(page.run('packagePoolTable()'),/专用 API/);
 page.run("accountPoolFilters.list='openai';state.accounts.push({id:'subscription',name:'本团队订阅',kind:'codex',auth_mode:'subscription'});accountPoolFilters.q='没有匹配'");
 assert.doesNotMatch(page.run('packagePoolTable()'),/暂无团队账号|当前额度由公司提供/);
 page.run("accountPoolFilters.q='';state.accounts=[];state.company_pool_policy.company=0");
 assert.match(page.run('packagePoolTable()'),/暂无团队账号/);
 page.run(root);
 assert.doesNotMatch(page.run('packagePoolTable()'),/暂无团队账号|当前额度由公司提供/);
});

test('公司账号表每个官方身份只有一个管理入口，仅列出当前池的订阅和 Key',async()=>{
 const company={role:'super_admin',department_id:null,company_management:true};
 const team={...company,department_id:'department-test',department_name:'合成团队'};
 const rows=[
  {id:'primary',company_canonical_id:'primary',name:'订阅',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',department_id:'department-company-pool',standard:{total:1.25,known:1}},
  {id:'peer',company_canonical_id:'primary',name:'关联订阅',kind:'codex',auth_mode:'subscription',enabled:1,state:'degraded',last_error:'synthetic',department_id:'department-company-pool',standard:{total:2.5,known:1,unmetered:1}},
  {id:'api-test',name:'合成 API',kind:'codex',auth_mode:'openai_api',enabled:1,state:'ready',department_id:team.department_id},
 ];
 rows.push({id:'foreign-stale',name:'带旧标记的团队订阅',kind:'codex',auth_mode:'subscription',
  department_id:team.department_id,pool_department_id:'department-company-pool',company_managed:true,
  company_canonical_id:'primary',standard:{total:99,known:1}});
 rows.push({id:'company-key',name:'公司自有 Key',kind:'codex',auth_mode:'openai_api',department_id:'department-company-pool'});
 const metadata={view:'accounts-meta',capabilities:{accountListMetadata:true,companyPool:true},accounts:rows};
 const page=await ui(()=>response({}));
 page.run('admin=true;applyManagementIdentity('+JSON.stringify(company)+');state='+JSON.stringify(metadata)+";tab='accounts'");
 const table=page.run('packagePoolTable()');
 assert.equal((table.match(/data-action="manage-account"/g)||[]).length,1);
 assert.match(table,/\$3\.75/);assert.doesNotMatch(table,/未计量|缺费率/);
 assert.doesNotMatch(table,/只读|共享到公司池|取消共享|关联配置/);
 assert.doesNotMatch(table,/合成 API|带旧标记的团队订阅|\$102\.75/);
 assert.equal(page.run("companyPoolAccount('foreign-stale')"),false);
 await page.click('manage-account','foreign-stale');
 assert.equal(page.node('#modal').open,false);
 for(const filter of [{q:'关联订阅'},{status:'degraded'},{issue:'1'},{q:'关联订阅',status:'degraded',issue:'1'}]){
  page.run('Object.assign(accountPoolFilters,'+JSON.stringify({q:'',status:'',issue:'',...filter})+')');
  const filtered=page.run('packagePoolTable()');
  assert.match(filtered,/data-action="manage-account"[^>]*data-id="primary"/);
  assert.doesNotMatch(filtered,/data-id="peer"|data-id="api-test"/);assert.match(filtered,/\$3\.75/);
 }
 page.run("accountPoolFilters.status='ready'");
 assert.doesNotMatch(page.run('packagePoolTable()'),/data-id="primary"/);
 page.run("accountPoolFilters.status='';accountPoolFilters.list='keys';accountPoolFilters.q='';accountPoolFilters.issue=''");
 const keys=page.run('packagePoolTable()');
 assert.match(keys,/公司自有 Key/);assert.doesNotMatch(keys,/合成 API|官方额度与重置|关联订阅/);
 page.run('applyManagementIdentity('+JSON.stringify(team)+');state='+JSON.stringify({...metadata,accounts:[rows[2]]})+";tab='accounts';accountPoolFilters.list='keys'");
 const teamKeys=page.run('packagePoolTable()');
 assert.match(teamKeys,/合成 API/);assert.doesNotMatch(teamKeys,/公司自有 Key/);
});

test('账号表分页前按类型、可用状态和自然名称分组排序',async()=>{
 const page=await ui(()=>response({}));
 const account=(id,name,fields={})=>({id,name,department_id:'department-company-pool',kind:'codex',auth_mode:'subscription',enabled:1,state:'ready',...fields});
 const external={auth_mode:'openai_api',access_method:'external_api'};
 const accounts=[
   account('key-ten','Key 10',external),
   account('subscription-off','A subscription',{enabled:0}),
   account('key-block','A Key',{...external,route_block:'quota_exhausted'}),
   account('key-two','Key 2',external),
   account('subscription-on','Z subscription'),
   account('key-official','B official',{auth_mode:'openai_api'}),
 ];
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify({accounts,capabilities:{companyPool:true,accountProviderGroups:true}}));
 page.run("accountPoolFilters.list='openai';accountPoolFilters.pageSize=3;accountPoolFilters.page=1");
 const visible=()=>[...page.run('packagePoolTable()').matchAll(/data-action="manage-account"[^>]*data-id="([^"]+)"/g)].map(m=>m[1]);
 assert.deepEqual(visible(),['subscription-on','subscription-off','key-official']);
 page.run('accountPoolFilters.page=2');
 assert.deepEqual(visible(),['key-two','key-ten','key-block']);
});

test('同一官方身份使用当前账号管理，待核实重置卡保持绑定原操作账号',async()=>{
 const page=await ui(()=>response({}));
 const snapshot=[{id:'old',company_canonical_id:'primary',reset_credit:{status:'pending'}},{id:'primary',company_canonical_id:'primary'}];
 const rows=JSON.parse(page.run('JSON.stringify(companyAccountRows('+JSON.stringify(snapshot)+'))'));
 assert.equal(rows.length,1);assert.equal(rows[0].id,'primary');assert.equal(rows[0].pending_reset_account_id,'old');
});

test('同一官方身份的列表和编辑器使用相同权重行，待核实重置操作仍绑定原账号',async()=>{
 const page=await ui(()=>response({}));
 const accounts=['z-pending','a-owner'].map(id=>({id,company_canonical_id:'a-owner',department_id:'department-company-pool',kind:'codex',auth_mode:'subscription',name:id==='a-owner'?'Noah':'alias@example.invalid',...(id==='z-pending'?{reset_credit:{status:'pending'}}:{})}));
 page.run('admin=true;managementIdentity={role:"super_admin",company_management:true};departmentView="global";state='+JSON.stringify({accounts,capabilities:{companyPool:true},companyWeights:{mode:'auto',accounts:[{id:'a-owner',account_ids:['a-owner','z-pending'],effective:100}]}}));
 const selected=JSON.parse(page.run('JSON.stringify(companyAccountRows(state.accounts))'));
 assert.equal(selected.length,1);assert.equal(selected[0].id,'a-owner');assert.equal(selected[0].name,'Noah');assert.equal(selected[0].pending_reset_account_id,'z-pending');
 assert.match(page.run('accountWeightSummary(companyAccountRows(state.accounts)[0])'),/^100(?:\.00)?%$/);
});

test('公司公共池启用 Gemini 后可创建并从公司范围发起官方登录',async()=>{
 const page=await ui(()=>response({type:'host_cli',home:'/synthetic',cwd:'/synthetic',binary:'/approved/agy'}));
 page.node('#company-account-key-field').querySelector=()=>({});
 const selector=page.node('#company-account-mode');
 page.run(root+"state={capabilities:{companyPool:true,geminiSubscription:false},accounts:[]};managementIdentity.company_management=true");
 page.run('openCompanyPoolCreation()');
 assert.doesNotMatch(page.node('#modal-content').innerHTML,/Gemini 订阅/);
 page.run("state.capabilities.geminiSubscription=true;openCompanyPoolCreation()");
 assert.match(page.node('#modal-content').innerHTML,/value="gemini">Gemini 订阅/);
 selector.value='gemini';selector.onchange();
 assert.equal(page.node('#company-account-key-field').hidden,true);
 page.run("state.accounts=[{id:'company-gemini',kind:'gemini',auth_mode:'platform',department_id:'department-company-pool',name:'合成 Gemini'}]");
 assert.doesNotMatch(page.run('packagePoolTable()'),/合成 Gemini/);
 page.run("tab='accounts'");await page.click('account-pool-list','google');
 assert.match(page.run('packagePoolTable()'),/合成 Gemini/);
 await page.click('platform-login','company-gemini');
 assert.equal(page.calls.at(-1).path,'/api/admin/company-pool/accounts/company-gemini/platform/login');
 assert.match(page.node('#modal-content').innerHTML,/Gemini 官方订阅登录/);
});

test('总览同一快照呈现两张双轴图，切换粒度不重查，读取失败可重试且不跨团队',async()=>{
 const start=Date.parse('2026-12-09T01:30:00+08:00'),end=start+604800000;
 const point={requests:6,usd:'0.63',pending:0,success:5,from:end-5400000};
 const data={view:'overview-trends',start,end,totals:{...point,requests:4857,usd:'499.06'},
  daily:[{...point,from:start},point],hourly:[point,{...point,from:end-1800000}],
  halfHourly:[point,{...point,from:end-3600000},{...point,from:end-1800000}],
  quota:{window_end:end,used_usd:'499.06',limit_usd:'800',available_usd:'300.94'}};
 let calls=0;
 const page=await ui(path=>{
  assert.match(path,/view=overview-trends/);
  return response(++calls===1?{}:data);
 });
 page.run("admin=true;applyManagementIdentity({role:'department_admin',department_id:'department-a',department_name:'A'});tab='overview';state={accounts:[],members:[],daily:[],overviewCountsPending:true,capabilities:{departmentDailyQuota:true,overviewCost:true,overviewTrends:true}};render()");
 await new Promise(setImmediate);
 assert.match(page.node('#content').innerHTML,/统计更新失败/);
 await page.click('trend-retry');await new Promise(setImmediate);
 const html=()=>page.node('#content').innerHTML;
 assert.equal((html().match(/class="trend-plot"/g)||[]).length,2);
 assert.match(html(),/4,857/);assert.match(html(),/剩余 \$300.94/);
 assert.match(html(),/今日趋势/);assert.match(html(),/今日 <b>\$0.63/);
 assert.match(html(),/今日 <b>6 次/);
 assert.match(html(),/trend-partial/);
 assert.match(html(),/更新于 12\/16 01:30/);
 assert.doesNotMatch(html(),/虚线|stroke-dasharray/);
 assert.doesNotMatch(html(),/NaN|undefined/);
 await page.click('trend-period','30');
 assert.match(html(),/data-id="30" aria-pressed="true"/);
 assert.equal((html().match(/class="trend-point"/g)||[]).length,5);
 assert.equal(calls,2);
 page.run("departmentView='department-b'");
 assert.equal(page.run('currentTrend()'),null);
});
