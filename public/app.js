const $=s=>document.querySelector(s), esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const decimal=n=>n===null||n===undefined||String(n).trim()===''||!Number.isFinite(Number(n))?'—':Number(n).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const fmt=n=>Number.isInteger(Number(n||0))?Number(n||0).toLocaleString('zh-CN'):decimal(n),date=t=>t?new Date(t).toLocaleString('zh-CN',{hour12:false}):'—';
const referenceMoney=n=>n===null||n===undefined?'—':'$'+Number(n).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const referenceTotal=u=>referenceMoney(u?.total);
const referenceCoverage=u=>{
 if(!u)return '计价数据待更新';
 if(u.estimated){
  const estimate=u.estimated;
  return fmt(u.known||0)+'条已计价 · '+fmt(estimate.requests)+'条估算 '+referenceMoney(estimate.low_exact)+'～'+referenceMoney(estimate.high_exact);
 }
 return u.expired?fmt(u.expired)+'条超出页面时间范围':'';
};
const referenceNeedsReview=u=>Boolean(u?.unmetered||u?.unpriced||u?.expired);
const referenceState=(s,estimate)=>estimate?'估算':({priced:'已计价',manual:'人工核对',legacy_manual:'旧版人工补记缺少分类，待美元核对',unpriced:'—',unmetered:'—',pending:'执行中，尚未结算',expired:'超出近7天页面可见范围'})[s]||'部分用量待确认';
const beijingDate=t=>t===8640000000000000?'无限期':t?new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—';
let admin=false,authEpoch=0,state=null,tab='overview',testKey='',chat=[],chatSession='',chatModel='',draft='',sending=false,requestFilter='';
let overviewQuotaRead=null;
let overviewCountsData=null,overviewCountsController=null,overviewCountsKey='',overviewCountsError=null;
let overviewTeam='',overviewTeamCatalog=null;
let overviewCostData=null,overviewCostController=null,overviewCostKey='',overviewCostError='',overviewCostRevision=0;
let accountDetailsController=null,accountDetailsVersion=0,accountDetailsKey='',accountDetailsRenderPending=false;
const accountStateScopes=new WeakMap();
let requestsData=null,requestsLoading=false,requestsVersion=0,connectionView='test',autoRefreshPending=false;
let sidebarToolsMarkup=null,initialLoadError='',loginSubmission=0,stateReadController=null;
let sessionCostView=null;
let sessionCountSignal=null;
const sessionCountRetries=new WeakMap();
const pageStateCache=new Map(),pageReadErrors=new Map();
let renderedPageScope='',pageReadError='',dialogPending=false,navigationVersion=0,dialogNavigationVersion=0;
let keyUsageDataScope='';
let requestsResolvedQuery='',requestsPendingQuery='';
function accountStateScope(){return authEpoch+':'+departmentView;}
function cachePageState(value){if(value){pageStateCache.set(value.view||'full',value);if(!accountStateScopes.has(value))accountStateScopes.set(value,accountStateScope());}}
function targetStateView(){return tab==='accounts'?(state?.capabilities?.accountListMetadata?'accounts-meta':'accounts'):tab==='sessions'?'sessions':'overview';}
function pageDataReady(){
 if(tab==='playground')return !!state||connectionView==='test';
 if(!state||stateNeedsPageData()&&!(tab==='sessions'&&(sessionsLoadError&&sessionSnapshotExpired()||sessionsConfirmedSnapshot&&!sessionSnapshotExpired())))return false;
 if(tab==='members'&&pagedPeople())return !!membersData;
 if(tab==='history')return !!historyData;
 if(tab==='overview'&&overviewType)return !!typeStatisticsError||!!typeStatisticsData&&(!typeStatisticsResolvedQuery||typeStatisticsResolvedQuery===typeStatisticsPendingQuery);
 if(tab==='requests'){
  if(recordView==='usage'&&pagedPeople())return !!keyUsageData&&(keyUsageDataScope||keyUsageScope)===tab+':'+requestFilter;
  if(recordView==='requests')return pageReadErrors.has(pageReadKey('requests'))||!!requestsData&&(!requestsResolvedQuery||requestsResolvedQuery===requestsPendingQuery);
  if(recordView==='types')return !!typeStatisticsError||!!typeStatisticsData&&(!typeStatisticsResolvedQuery||typeStatisticsResolvedQuery===typeStatisticsPendingQuery);
 }
 return true;
}
function updatePageReadFeedback(pending=false){
 const note=$('#page-read-feedback');if(!note)return;
 if(admin&&sessionVerificationState?.epoch===authEpoch){connectionState('登录待核验',true);const checking=sessionVerificationState.status==='checking';note.hidden=false;note.innerHTML=`<span role="${checking?'status':'alert'}">${checking?'登录状态待核验，正在确认…':'登录状态暂无法核验，当前显示上次数据'}</span>${button('session-verify','重试核验','secondary','',checking)}${button('session-relogin','重新登录','secondary')}`;return;}
 note.hidden=!pageReadError;note.innerHTML=pageReadError?`<span role="alert">${esc(pageReadError)}</span>${button('retry-workspace','重试','secondary')}`:'<span role="status">正在加载…</span>';
}
function preservePageWhileReading(){
 const content=$('#content');if(!content)return;content.inert=false;content.setAttribute?.('aria-busy',String(!pageReadError));
 const usage=['sessions','requests'].includes(tab),changedPage=!!renderedPageScope&&renderedPageScope!==pageScope();
 if(changedPage||usage&&!content.innerHTML){const navigation=usage?recordTabs():['history','playground'].includes(tab)?connectionTabs():'';content.innerHTML=navigation+(usage?loadingRegion('',workspacePagePending(),'','usage-initial-results'):'<div class="page-loading-placeholder" aria-hidden="true"></div>');}
 else if(['sessions','requests'].includes(tab)&&content.querySelector){const navigation=content.querySelector('.record-navigation');if(!navigation)content.insertAdjacentHTML('afterbegin',recordTabs());else if(navigation.dataset.pageScope!==pageScope()){navigation.dataset.pageScope=pageScope();for(const child of navigation.children)if(!child.classList.contains('record-tabs'))child.remove();}}
 for(const node of document.querySelectorAll('#content [data-action="record-view"]')){const selected=node.dataset.id===(tab==='sessions'?'sessions':recordView);node.classList.toggle('primary',selected);node.classList.toggle('secondary',!selected);}
 for(const node of document.querySelectorAll('#content > :not(.record-navigation):not(.connection-tabs)'))node.inert=renderedPageScope!==pageScope();
 regionBusy('usage-initial-results',workspacePagePending());
 updatePageReadFeedback(!pageReadError&&!content.querySelector?.('.data-refresh-region[aria-busy="true"]'));
 syncWorkspaceLoadingMask();
}
function pageReadKey(source,scope=pageScope()){return scope+'\0'+source;}
function syncPageReadFeedback(){
 const errors=[...pageReadErrors.values()].filter(value=>value.scope===pageScope());pageReadError=errors.map(value=>value.message).join('；');
 if(!pageReadError)initialLoadError='';else if(!$('#content').innerHTML)initialLoadError=pageReadError;
 connectionState(pageReadError?'读取失败 · 可刷新重试':'服务在线',!!pageReadError);
}
function failPageRead(error,source,scope=pageScope()){
 if(error?.name==='AbortError')return;pageReadErrors.set(pageReadKey(source,scope),{scope,source,message:error.message});syncPageReadFeedback();
 const content=$('#content');if(content&&scope===pageScope()){content.inert=false;content.setAttribute?.('aria-busy','false');regionBusy('usage-initial-results',false);updatePageReadFeedback(false);}
}
function retirePageReadSource(source,scope=pageScope()){const removed=pageReadErrors.delete(pageReadKey(source,scope));syncPageReadFeedback();if(removed&&scope===pageScope())updatePageReadFeedback(false);}
function pageReadSucceeded(source,scope=pageScope()){retirePageReadSource(source,scope);}
function stopOverviewReads(){
 trendRead?.controller.abort();trendRead=null;
 if(overviewCostController){overviewCostController.abort();overviewCostController=null;overviewCostKey='';}
 if(overviewCountsController){overviewCountsController.abort();overviewCountsController=null;overviewCountsKey='';}
 if(overviewQuotaRead?.pending){
  overviewQuotaRead.controller.abort();
  overviewQuotaRead.pending=false;overviewQuotaRead.observedAt=null;
 }
}
function reconcilePageReadDependencies(){
 if(!admin||!state)return;
 if(tab!=='overview'||overviewType)stopOverviewReads();
 if(['overview','requests'].includes(tab)&&!typeStatisticsScope()){stopTypeStatistics();typeStatisticsError='';retirePageReadSource('type-statistics');}
 if(tab==='members'&&!pagedPeople()){stopPeople();retirePageReadSource('members');retirePageReadSource('member-usage');}
 if(tab==='requests'&&recordView==='usage'&&!pagedPeople()){stopPeople();retirePageReadSource('key-usage');}
 if(tab==='requests'&&recordView==='recordings'&&!recordingAdminVisible()){stopRecordingPage();retirePageReadSource('recording-status');}
}

function stopAccountDetails(){accountDetailsRenderPending=false;accountDetailsController?.abort();accountDetailsController=null;accountDetailsVersion++;accountDetailsKey='';}
function mergeAccountMetadata(next,previous){
 if(next.view!=='accounts-meta')return next;
 const same=previous&&accountStateScopes.get(previous)===accountStateScope()&&JSON.stringify(previous.usageWindow)===JSON.stringify(next.usageWindow);
 if(!same)return next;
 const old=new Map((previous.accounts||[]).map(row=>[row.id,row])),ids=new Set(next.accounts.map(row=>row.id));
 return {...next,accounts:next.accounts.map(row=>({...row,...(old.get(row.id)?.standard?{standard:old.get(row.id).standard}:{})})),
  ...(previous.companyWeights?{companyWeights:previous.companyWeights}:{}),
  ...(previous.balancing?{balancing:{...previous.balancing,...(previous.balancing.weights?{weights:{...previous.balancing.weights,accounts:previous.balancing.weights.accounts.filter(row=>ids.has(row.id))}}:{})}}:{})};
}
async function loadCompanyPoolWeights(controller,current){
 try{
  const result=await api('/api/admin/company-pool/balancing/explanation','GET',undefined,'',controller.signal);
  if(!current()||!Array.isArray(result.accounts))return;
  const ids=new Set(state.accounts.map(account=>account.id));
  state={...state,companyWeights:{mode:result.mode,strategy:result.strategy,accounts:result.accounts.filter(row=>ids.has(row.id))}};
  cachePageState(state);
  if(dialogOpen())accountDetailsRenderPending=true;else render();
 }catch{
  // The next refresh retries independently of the cost read.
 }
}
async function loadAccountDetails(){
 if(!admin||tab!=='accounts'||!state?.capabilities?.accountListMetadata||state.view!=='accounts-meta')return;
 const scope=accountStateScope(),navigation=navigationVersion,window=JSON.stringify(state.usageWindow),key=scope+':'+navigation+':'+window+':'+accountDetailsVersion;
 if(accountDetailsKey===key)return;
 accountDetailsController?.abort();const controller=new AbortController(),version=accountDetailsVersion;accountDetailsController=controller;accountDetailsKey=key;
 const current=()=>!controller.signal.aborted&&admin&&tab==='accounts'&&accountStateScope()===scope&&navigationVersion===navigation&&version===accountDetailsVersion&&JSON.stringify(state?.usageWindow)===window;
 const weightRead=companyPoolAvailable()&&state.accounts.length?loadCompanyPoolWeights(controller,current):null;
 try{
  const data=await api('/api/admin/state?view=accounts&people=none','GET',undefined,'',controller.signal);if(!current())return;
  if(data.view!=='accounts'||!Array.isArray(data.accounts)||JSON.stringify(data.usageWindow)!==window)throw Error('账号费用与权重窗口已变化，请重新读取');
  if(state.balancingPending&&!data.balancing)throw Error('未取得当前团队的权重配置');
  const details=new Map(data.accounts.map(row=>[row.id,row])),ids=new Set(state.accounts.map(row=>row.id));
  if(state.accounts.some(row=>!details.get(row.id)?.standard))throw Error('部分账号费用尚未返回，请重新读取');
  state={...state,accounts:state.accounts.map(row=>({...row,standard:details.get(row.id).standard})),usagePending:false,balancingPending:false,
   ...(data.balancing?{balancing:{...data.balancing,...(data.balancing.weights?{weights:{...data.balancing.weights,accounts:data.balancing.weights.accounts.filter(row=>ids.has(row.id))}}:{})},accountPackagePolicy:data.balancing.strategy?.package_policy??state.accountPackagePolicy}:{})};
  cachePageState(state);
 }catch{
  // Keep the last valid snapshot. The next page refresh retries this optional read.
 }
 finally{
  if(current()){if(dialogOpen())accountDetailsRenderPending=true;else render();}
  if(weightRead)await weightRead;
  if(accountDetailsController===controller)accountDetailsController=null;
 }
}

let requestsAbort=null,requestsSummaryRead=null,requestsPageSnapshot='',requestsCursors=new Map([[1,'']]);
let quotaRefreshAttempt=null;
let manualRefreshPending=false,requestsRenderPending=false,foregroundRefreshVersion=0,foregroundRefreshScope='',keyUsageLoading=false;
let recordingQueryPageSize=20,recordingExportPageSize=20;
const dialogPageSizes={};
let historyListView=null;
const dialogPageSize=scope=>dialogPageSizes[scope]??20;
const PAGE_SIZES=[20,50,100];
const validPageSize=(value,fallback=20)=>PAGE_SIZES.includes(value)?value:fallback;
let requestGroupPageSizes={model:20,member_name:20};
let requestStatisticsTab='list',requestGroupPages={model:1,member_name:1};
let requestsFilters={member:'',model:'',status:'',device:'',page:1,pageSize:20};
let sessionsPage=1,sessionsPageSize=20,sessionsLoading=false,refreshVersion=0;
const emptySessionFilters=()=>({q:'',type:'',account:'',status:''});
let sessionsFilters=emptySessionFilters(),sessionsConfirmedFilters=emptySessionFilters();
let sessionsConfirmedSnapshot=null,sessionsLoadError='';
function sessionSnapshotExpired(){const saved=sessionsConfirmedSnapshot?.usageWindow,current=state?.usageWindow;return !!saved&&!!current&&(saved.start!==current.start||saved.end!==current.end);}
let recordView='usage',historyData=null,historyResolvedFilters=null,historyLoading=false,historyVersion=0,historyController=null,dialogVersion=0,requestDetailId='',requestDetailVersion=0,requestDetailLoading=false;
let historyFilters={kind:'audit',page:1,pageSize:20,action:'',account:'',session:'',start:'',end:''};
const phaseLabels={queued:'等待执行',credentials:'准备凭据',upstream:'连接上游 / 等待响应',streaming:'接收上游数据',cli:'官方 CLI 执行中',settling:'统计收尾',ok:'完成',failed:'失败',unknown:'结束 · 用量待核对',interrupted:'重启中断',cancelled:'已取消',rejected:'已拒绝'};
const actionLabels={'account.api.check':'检查官方Key','account.check':'检查订阅登录','account.api.weight':'调整API人工权重','account.api.key':'更新官方Key','account.api.scope':'修改API使用范围','session.route':'会话换绑','session.nightly':'会话自动调整设置','session.nightly.expired':'会话临时固定到期','session.nightly.deadline':'历史固定期限补全','session.enable':'恢复会话访问','session.disable':'禁止会话访问','balancing.settings':'负载均衡设置','balancing.weights':'手动调整权重','balancing.weights.auto':'系统更新权重','balancing.weights.expired':'手动权重到期','account.route_block':'账号路由受限','account.route_recover':'账号路由恢复','account.create':'添加账号','account.remove':'移除账号','account.update':'修改账号','account.login':'开始账号登录','account.login.success':'账号登录成功','account.login.failed':'账号登录失败','account.login.cancel':'取消账号登录','key.create':'创建 Key','key.remove':'删除 Key','key.update':'修改 Key','key.models':'设置Key模型权限','member.create':'创建员工','member.update':'修改员工','member.limits':'设置员工模型限额','member.batch.apply':'应用员工配置批次','member.type.create':'新增使用类型','member.type.configure':'管理使用类型','member.type.change':'调整员工使用类型','member.remove':'移除员工','backup.create':'创建数据库备份','request.settle':'核对请求用量','pricing.configure':'调整模型费率','platform.backup.create':'提交平台配置备份'};
const reasonLabels={manual_binding_only:'仅人工绑定，不分配新会话',account_disabled:'账号停用',manual:'手动操作',initialize:'首次初始化',nightly:'定时调整',quota:'额度耗尽或恢复',recovery:'账号恢复',weight_zero:'原账号权重为0',quota_exhausted:'确认订阅额度耗尽',login_expired:'确认登录失效',disabled:'账号已停用',not_ready:'账号尚未就绪',zero_weight:'生效权重为0',eligible:'可参与新会话分配',quota_unavailable:'额度快照缺失、过期或已越过重置点',incomparable_quota:'额度窗口或套餐不可比较',unknown_fixed_load:'固定会话缺少明确模型费率或历史样本，无法比较负载',unknown_workload:'缺少明确模型费率或可用的历史用量样本',busy:'会话有请求执行中',protected:'受静默期、临时固定或其他保护条件限制',no_measured_work:'没有可计量的历史负载',session_disabled:'会话不可迁移',shared_subscription_login:'同一官方订阅的其他登录仍保留原会话',shared_subscription:'团队借用的订阅保留原会话',company_weights_not_published:'本组与公司已生效的权重不一致，未迁移',session_busy:'会话仍有请求执行中',nightly_plan_changed:'执行前条件发生变化，本组未迁移',planning_failed:'计划计算失败',cannot_fit:'会话负载无法放入其他账号的容差范围',infeasible:'不存在满足约束的完整迁移方案',search_limited:'计算预算不足，未确认可行方案'};
Object.assign(reasonLabels,{manual_handoff_pending:'已有人工转移等待中',already_transferred_in_slot:'本时点已经迁移，保持当前绑定',session_permissions_changed:'会话权限已变化',session_context_unsupported:'上下文暂不支持跨账号重放',application_attempts_exhausted:'执行尝试已耗尽',nightly_plan_expired:'计划已过期，等待当前时段重算',gateway_restart:'重启后重新核验',planning_expired:'旧计划过期后重新规划'});
const labels={overview:'运行总览',members:'员工与密钥',accounts:'团队账号池',sessions:'使用数据',requests:'使用数据',history:'系统管理',playground:'系统管理'};
function navigationTab(){return ['sessions','requests'].includes(tab)?'usage':['history','playground'].includes(tab)?'system':tab;}
sessionStorage.removeItem('harbor-admin');if(location.hash)history.replaceState(null,'',location.pathname);
let usageTypesShowArchived=false,memberLimitEditor=null,memberConfigRead=null,recordingDetail=null,planningPreview=null,handoffView=null,typeEditor=null,typeController=null,memberBatchView=null,typeHistoryView=null;
let membersData=null,membersLoading=false,membersRefreshStale=false,membersController=null,membersUsageController=null,membersVersion=0,memberSearchTimer;
const memberDataScopes=new WeakMap();
let memberFilters={q:'',typeId:'',status:'',page:1,pageSize:20},memberSelection=new Map(),memberDetailData=null,memberDetailView=null,fixedMemberChoice=null;
let keyUsageData=null,keyUsageController=null,keyUsageVersion=0,keyUsagePage=1,keyUsagePageSize=20,keyUsageScope='';
function companyManagement(){return admin&&managementIdentity?.company_management===true;}
function companyOverview(){return globalDepartmentView()&&companyManagement();}
function accountPoolLabel(){return companyOverview()?'公司账号池':globalDepartmentView()?'全局账号池':labels.accounts;}
function companyPoolAvailable(){return companyOverview()&&!!state?.capabilities?.companyPool;}
function companyPoolRow(row){return row.department_id==='department-company-pool';}
function companyPoolAccount(id){return companyPoolAvailable()&&state?.accounts?.some(row=>row.id===id&&companyPoolRow(row));}
function companyPackageManagement(){return companyPoolAvailable()&&!!state.capabilities?.companyPoolAccountPackages;}
const companyPackageActions=new Set(['package-catalog','package-template-new','package-template-edit','package-preview-apply']);
const companyAccountActions=new Set(['check-account','api-account-settings','login-account','cancel-login','toggle-account',
 'confirm-disable-account','confirm-remove-account','remove-account','package-account','package-account-advanced','account-auto-extra','extra-account','platform-login','platform-check','platform-quota','platform-quota-setup']);
function pagedPeople(){return !companyOverview()&&!!state?.capabilities?.pagedMembers;}
function needsFullState(){return ['accounts','sessions','playground'].includes(tab)||!pagedPeople()&&['members','requests'].includes(tab);}
function stateNeedsPageData(){
 if(!state)return true;
 if(state?.capabilities?.sessionStateView){if(tab==='sessions')return !!state.view&&state.view!=='sessions';if(tab==='accounts')return !!state.view&&!['accounts','accounts-meta'].includes(state.view);if(tab==='overview')return ['accounts','accounts-meta','sessions'].includes(state.view);return false;}
 return ['accounts','accounts-meta'].includes(state?.view)&&tab!=='accounts'||state?.view==='overview'&&needsFullState();
}
function knownMember(identifier){return memberDetailData?.member?.id===identifier?memberDetailData.member:membersData?.rows.find(row=>row.id===identifier)||state?.members?.find(row=>row.id===identifier);}
function knownKey(identifier){return memberDetailData?.rows.find(row=>row.id===identifier)||keyUsageData?.rows.find(row=>row.id===identifier)||state?.keys?.find(row=>row.id===identifier);}
function stopPeople(){$('#content').setAttribute?.('aria-busy','false');membersController?.abort();membersUsageController?.abort();keyUsageController?.abort();membersVersion++;keyUsageVersion++;clearTimeout(memberSearchTimer);membersLoading=false;membersRefreshStale=false;keyUsageLoading=false;}
let toastTimer;function toast(message){$('#toast').textContent=message;$('#toast').classList.remove('hidden');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').classList.add('hidden'),5000);}
let extraView=null,extraPoolController=null,extraPoolVersion=0,extraPoolRows=new Map();
const quotaFailureLabels={
 quota_refresh_timeout:'读取官方额度超时',quota_refresh_provider:'官方暂未返回额度',quota_refresh_authentication:'官方未授权，请检查账号登录',quota_refresh_forbidden:'官方拒绝读取额度',
 quota_protocol:'官方额度响应格式无效',quota_refresh_database_timeout:'数据库保存额度超时',quota_refresh_database_failed:'数据库处理额度失败',
 quota_refresh_failed:'额度刷新失败',quota_refresh_unauthorized:'刷新权限已变化'
};
function quotaRecordFailure(reason){
 return reason==='quota_refresh_database_timeout'?'保存失败状态时数据库超时':reason==='quota_refresh_database_failed'?'数据库未能保存失败状态':'';
}
const extraReasons={package_protocol_scope_unknown:'缺少可信请求协议，未确认迁入范围',extra_scope_identifier_unsupported:'历史模型格式无法核验额外权益，本组不作额外迁入',extra_protocol_scope_unsupported:'实际请求协议无法按Responses核验额外权益',extra_scope_unknown:'缺少明确请求模型，额外额度不作迁入目标',extra_scope_capacity:'比较组模型范围超过可核验上限',extra_planning_group_unknown:'缺少可比较额度组，额外规划未纳入',extra_budget_incomparable:'额外额度单位不可比较，未编造分配比例',no_dispatchable_planning_target:'本组没有许可完整的迁入目标',extra_package_tier_preferred:'包内额度优先，额外账号不作迁入目标',official_spending_denied:'官方消费限制，暂停派发',official_package_denied:'官方套餐内使用受限',extra_global_disabled:'总许可已关闭',extra_account_denied:'此账号禁止额外消耗',extra_not_applicable:'按量API不适用订阅额外权益',account_unavailable:'账号停用、离线或不可用',extra_capability_unverified:'平台权益能力尚未确认',extra_entitlement_unverified:'权益尚未核验',extra_verification_expired:'核验快照已过期',extra_entitlement_expired:'权益已过期',extra_identity_changed:'账号状态已变化，须重新核验',extra_upstream_rejected:'上游已拒绝，人工记录不能覆盖',extra_balance_unknown:'官方余额未知',extra_balance_exhausted:'官方余额已耗尽',extra_balance_insufficient:'官方余额不足并发预留',extra_budget_unconfigured:'尚未配置预算',extra_budget_exhausted:'预算不足，含已用与在途预留',extra_budget_basis_conflict:'已有使用记录，不能变更计量依据',extra_budget_unit_incomparable:'预算与官方单位不可比较',extra_usage_unit_incomparable:'预算与历史使用单位不可比较',extra_usage_unresolved:'有消耗待核对，预留继续保留',extra_scope_mismatch:'模型或协议不在核验范围',extra_preview_account_changed:'账号或权益版本已变化',extra_policy_version_conflict:'总许可版本已变化',extra_version_conflict:'配置版本已变化',extra_refresh_failed:'额外权益未能核验',official_entitlement_not_supported:'未支持官方权益读取',subscription_quota_not_supported:'未支持此平台套餐额度读取',subscription_quota_refresh_failed:'套餐额度未能刷新',subscription_quota_cancelled:'套餐额度刷新已取消',extra_refresh_cancelled:'额外权益核验已取消',account_not_refreshable:'账号当前不能刷新',job_failed:'后台任务未完成，请核对后重新预览',extra_official_spend_control:'官方消费上限已触发',extra_official_workspace_limit:'官方工作区上限已触发',official_spend_control:'官方消费上限已触发',official_workspace_limit:'官方工作区上限已触发'};
const extraReason=value=>extraReasons[value]||value||'按实际请求复核';
const extraEnabled=()=>!!state?.capabilities?.extraUsage;
const extraCurrent=view=>!!view&&extraView===view&&admin&&authEpoch===view.epoch&&dialogVersion===view.dialog&&dialogOpen();
function stopExtraView(){extraView?.pollController?.abort();extraView?.coverageController?.abort();extraView?.controller.abort();extraView=null;}
function stopExtraPool(){extraPoolController?.abort();extraPoolController=null;extraPoolVersion++;}
function resetExtraState(){stopExtraView();stopExtraPool();extraPoolRows.clear();}
function extraAtomic(value){return typeof value==='string'&&/^(0|[1-9]\d{0,39})$/.test(value)?BigInt(value):null;}
function extraUsd(value,input=false){const atoms=extraAtomic(value);if(atoms===null)return input?'':'未知';const cents=(atoms+5000000000n)/10000000000n,whole=cents/100n;return (input?'':'$')+(input?whole.toString():whole.toLocaleString('zh-CN'))+'.'+String(cents%100n).padStart(2,'0');}
function extraAmount(value,unit){const atoms=extraAtomic(value);if(atoms===null)return '未知';if(unit==='reference_usd_atoms')return extraUsd(value)+'（Standard参考估算）';return atoms.toLocaleString('zh-CN')+' '+(unit&&unit!=='unknown'?esc(unit)+'（按来源计量单位）':'（单位待确认）');}
function extraUsdInput(value){if(!/^\d{1,12}(?:\.\d{1,2})?$/.test(String(value).trim()))throw Error('USD请输入非负金额，最多两位小数');const [whole,part='']=String(value).trim().split('.');return (BigInt(whole)*1000000000000n+BigInt(part.padEnd(2,'0'))*10000000000n).toString();}
function extraIntegerInput(value,optional=false){const text=String(value??'').trim();if(optional&&!text)return null;if(!/^(0|[1-9]\d{0,39})$/.test(text))throw Error('来源单位金额请输入非负整数，留空表示未知');return text;}
function extraList(value){const values=String(value||'').split(/[,，\n]/).map(value=>value.trim()).filter(Boolean);if(!values.length||values.length>200||new Set(values).size!==values.length||values.some(value=>!(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/).test(value)))throw Error('请填写明确的适用范围，以逗号分隔；不使用通配符');return values;}
function extraDateInput(value){if(!value)return null;const time=Date.parse(value+'+08:00');if(!Number.isSafeInteger(time)||time<0)throw Error('有效期格式无效，请使用北京时间');return time;}
function extraNote(value){const note=String(value||'').trim();if(!note||new TextEncoder().encode(note).byteLength>2048)throw Error('说明不能为空，且不能超过2048字节（约682个汉字）');return note;}
function extraNonce(){const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);return 'reset-'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');}
function extraDateValue(value){if(value===null||value===undefined)return '';const d=new Date(value+8*3600000);return Number.isFinite(d.getTime())?d.toISOString().slice(0,19):'';}
function extraBrief(row){const account=state?.accounts?.find(account=>account.id===row?.account_id);return account?extraObserved(packageQuota(account)):'<small>官方权益未知</small>';}
async function loadExtraPool(){if(!admin||tab!=='accounts'||!extraEnabled())return;const nodes=[...document.querySelectorAll('[data-extra-summary]')],ids=nodes.map(node=>node.dataset.extraSummary);if(!ids.length)return;extraPoolController?.abort();const controller=new AbortController(),version=++extraPoolVersion,epoch=authEpoch;extraPoolController=controller;try{const value=await api('/api/admin/extra-usage/coverage?'+new URLSearchParams({ids:ids.join(','),page_size:'100'}),'GET',undefined,'',controller.signal);if(!admin||epoch!==authEpoch||version!==extraPoolVersion||tab!=='accounts')return;for(const row of value.rows)extraPoolRows.set(row.account_id,row);for(const node of nodes)if(node.isConnected)node.innerHTML=extraBrief(extraPoolRows.get(node.dataset.extraSummary));}catch(error){if(!controller.signal.aborted&&admin&&epoch===authEpoch&&version===extraPoolVersion&&tab==='accounts')for(const node of nodes)if(node.isConnected)node.innerHTML='<small>权益摘要暂不可读，请打开详情重新读取</small>';}finally{if(extraPoolController===controller)extraPoolController=null;}}
function extraBudgetMarkup(budget,usage){return budget?`<p>计量依据：${budget.basis==='reference_estimate'?'Standard参考估算':'官方来源单位'}<br>一次授权预算：${extraAmount(budget.limit_atoms,budget.unit)}<br>单请求并发预留：${extraAmount(budget.request_reserve_atoms,budget.unit)}</p>${usage?`<p>累计已用：${extraAmount(usage.used_atoms,budget.unit)}<br>在途预留：${extraAmount(usage.reserved_atoms,budget.unit)}${usage.unresolved?'<br><strong>有消耗待核对，预留继续保留</strong>':''}</p>`:''}`:'<p>预算未配置，不代表无限额；历史计量继续保留。</p>'+(usage?`<p>历史已用：${extraAmount(usage.used_atoms,usage.unit)}<br>在途预留：${extraAmount(usage.reserved_atoms,usage.unit)}${usage.unresolved?'<br><strong>有消耗待核对，预留继续保留</strong>':''}</p>`:'');}
function extraBudgetFields(){return `<label>预算处理<select name="budget_change"><option value="keep">保留原精确预算</option><option value="unset">明确清除预算</option><option value="reference">重新设置参考USD估算预算</option><option value="official">重新设置官方单位预算</option></select></label><div class="extra-budget-inputs hidden"><label>官方计量单位（仅官方单位预算填写）<input name="budget_unit" maxlength="80" placeholder="按来源准确填写，不猜USD倍率"></label><div class="form-grid"><label>一次授权总预算<input name="budget_limit" inputmode="decimal" placeholder="参考USD最多两位；官方单位为整数"></label><label>单请求并发预留<input name="budget_reserve" inputmode="decimal" placeholder="必须大于0且不超过总预算"></label></div></div><p class="hint">预算由此账号全部员工共享，不随定时调整或转移重置；并发预留不是实际消费或本次账单上限。参考估算不能保证上游账单金额。</p>`;}
function bindExtraBudget(form){form.elements.budget_change.onchange=()=>form.querySelector('.extra-budget-inputs').classList.toggle('hidden',['keep','unset'].includes(form.elements.budget_change.value));}
function extraBudgetPayload(form,previous,batch=false){const mode=form.get('budget_change');if(mode==='keep')return batch?{}:{budget:previous};if(mode==='unset')return {budget:null};if(!['reference','official'].includes(mode))throw Error('请选择预算处理方式');const reference=mode==='reference',unit=reference?'reference_usd_atoms':String(form.get('budget_unit')||'').trim();if(!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/.test(unit))throw Error('请准确填写官方计量单位');const limit=reference?extraUsdInput(form.get('budget_limit')):extraIntegerInput(form.get('budget_limit')),reserve=reference?extraUsdInput(form.get('budget_reserve')):extraIntegerInput(form.get('budget_reserve'));if(BigInt(reserve)<=0n||BigInt(reserve)>BigInt(limit))throw Error('并发预留必须大于0且不超过总预算');return {budget:{basis:reference?'reference_estimate':'official',unit,limit_atoms:limit,request_reserve_atoms:reserve}};}
function openExtraView(kind,title,id=''){modal(`<h2>${esc(title)}</h2><div id="extra-content">正在读取…</div>`,true);$('#modal').classList.add('extra-dialog');const view={kind,id,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false,loading:false,error:'',conflicted:false};extraView=view;return view;}
function extraEndpoint(view,suffix=''){return '/api/admin/accounts/'+encodeURIComponent(view.id)+'/extra-usage'+suffix;}
async function loadExtraAccount(view){if(!extraCurrent(view)||view.loading)return;view.loading=true;try{const [data,records]=await Promise.all([api(extraEndpoint(view),'GET',undefined,'',view.controller.signal),api(extraEndpoint(view,'/records?limit=20'),'GET',undefined,'',view.controller.signal)]);if(!extraCurrent(view))return;Object.assign(view,{data,records,error:'',conflicted:false});renderExtraAccount(view);}catch(error){if(extraCurrent(view)){view.error=error.message;renderExtraAccount(view);}}finally{view.loading=false;}}
function extraObserved(quota){
 const observation=quota?.entitlements,credits=observation?.credits,cards=observation?.reset_cards,count=cards?.remaining,known=Number.isSafeInteger(count)&&count>=0;
 return `<div class="official-extra-summary"><p>额外额度：<strong>${credits?.balance==null?'官方未提供':decimal(credits.balance)+'（官方来源单位）'}</strong></p><p>重置卡：<strong>${known?fmt(count)+' 张':'官方未提供数量'}</strong></p>${observation?.checked?`<p class="hint">官方更新：${beijingDate(observation.checked)}</p>`:''}${cards?.cards?.length?`<details><summary>查看官方卡详情</summary>${cards.cards.map(card=>`<article class="extra-record"><strong>${esc(card.title||'重置卡')}</strong><p>${esc(card.description||'')}<br>状态：${esc(({available:'可用',redeeming:'使用中',redeemed:'已使用',unknown:'未知'})[card.status]||card.status)}<br>有效期：${card.expiry_known?(card.expires_at===null?'未设到期':beijingDate(card.expires_at)):'官方未提供'}<br>适用窗口：${esc(card.windows?.join('、')||'官方未提供')}</p></article>`).join('')}</details>`:''}</div>`;
}
function extraJobMarkup(job,error=''){if(!job)return '';const labels={skipped:'已跳过',queued:'等待执行',running:'读取中',completed:'读取结束',refreshed:'快照已更新',verified:'已核验',pending_verification:'待核验',rejected:'上游拒绝',failed:'读取失败',cancelled:'已取消',unsupported:'未支持',not_started:'未开始'};return `<section class="extra-section"><h3>最近刷新任务</h3>${error?`<p class="notice warn">任务状态暂不可读：${esc(error)}。已保留原任务，不重复创建刷新。</p>${button('extra-refresh-retry','重试查询此任务','secondary')}`:''}<p>${esc(job.state==='completed'&&job.reason==='refresh_components_incomplete'?'部分完成':labels[job.state]||job.state)}</p>${Object.entries(job.components||{}).map(([key,value])=>`<p>${key==='subscription'?'套餐额度':'额外权益'}：${esc(labels[value.state]||value.state)}${value.reason?' · '+esc(key==='subscription'&&Object.hasOwn(quotaFailureLabels,value.reason)?quotaFailureLabels[value.reason]:Object.hasOwn(extraReasons,value.reason)?extraReasons[value.reason]:'刷新失败'):''}${quotaRecordFailure(value.recordFailure)?' · '+quotaRecordFailure(value.recordFailure):''}</p>`).join('')}<p class="hint">刷新不代表额度重置或用卡成功。</p></section>`;}
function renderExtraAccount(view){
 if(!extraCurrent(view))return;const account=state.accounts.find(account=>account.id===view.id),quota=packageQuota(account||{});if(!view.data){$('#extra-content').innerHTML=`<p class="notice warn">${esc(view.error||'正在读取…')}</p>${button('extra-account-reload','重新读取','secondary')}`;return;}
 $('#extra-content').innerHTML=`${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}<div class="extra-heading"><h3>官方额度详情</h3>${button('extra-refresh','刷新额度','secondary','',view.busy||!!view.job&&['queued','running'].includes(view.job.state))}</div><div id="extra-job-status">${extraJobMarkup(view.job,view.jobError)}</div>${extraObserved(quota)}${view.records?.items?.length?`<details><summary>近7天历史登记记录</summary><div id="extra-records">${extraRecordsMarkup(view.records)}</div>${button('extra-records-more','加载更早记录','secondary','',!view.records.has_more||view.busy)}</details>`:''}<div class="dialog-actions">${button('extra-account-reload','重新读取','secondary','',view.busy)}${button('manage-account','返回账号管理','primary',view.id)}</div>`;
}
function extraRecordsMarkup(records){return records.items.map(record=>`<article class="extra-record"><strong>${record.kind==='reset_card_used'?'已用卡人工记录':'权益人工登记'} · 待核验</strong><p>${beijingDate(record.created)}${record.kind==='reset_card_used'?' · '+fmt(record.document.count)+' 次':''}<br>${esc(record.document.note||'')}<br>窗口／范围：${esc((record.document.windows||record.document.models||[]).join('、'))}</p></article>`).join('')||'<p class="hint">近7天暂无记录。</p>';}
async function submitExtraAccount(view,kind,form){if(!extraCurrent(view)||view.busy||view.conflicted)return;if(view.loading)return toast('正在重新读取最新配置，请稍后保存；输入草稿已保留');const fd=new FormData(form),draftAtSubmit=view.drafts?.[kind],d=view.data,version={expected_version:d.configuration.version,expected_identity_epoch:d.identity_epoch};let payload,path='',method='POST';try{if(kind==='configuration'){payload={mode:fd.get('mode'),...extraBudgetPayload(fd,d.configuration.budget),...version};method='PATCH';}else if(kind==='manual'){const cards=fd.get('cards_enabled')==='on',remaining=extraIntegerInput(fd.get('cards_remaining'),true);if(cards&&remaining!==null&&BigInt(remaining)>2147483647n)throw Error('重置卡次数过大');payload={remaining_atoms:extraIntegerInput(fd.get('remaining'),true),unit:String(fd.get('unit')).trim(),models:extraList(fd.get('models')),protocols:extraList(fd.get('protocols')),expires_at:extraDateInput(fd.get('expires')),reset_cards:cards?{remaining:remaining===null?null:Number(remaining),expires_at:extraDateInput(fd.get('cards_expires')),windows:extraList(fd.get('cards_windows'))}:null,note:extraNote(fd.get('note')),...version};path='/manual';}else{if(fd.get('confirmed')!=='on')throw Error('请确认已在上游手动用卡');const candidate={windows:extraList(fd.get('windows')),count:Number(fd.get('count')),note:extraNote(fd.get('note')),...version};if(!Number.isSafeInteger(candidate.count)||candidate.count<1)throw Error('次数须为正整数');if(view.cardAttempt&&JSON.stringify({...view.cardAttempt.document,expected_version:0})!==JSON.stringify({...candidate,expected_version:0}))throw Error('上次用卡登记结果未确认，请先重新读取记录，避免重复登记');view.cardAttempt??={document:candidate,payload:{...candidate,idempotency_key:extraNonce()}};payload=view.cardAttempt.payload;path='/reset-card-used';}view.busy=true;for(const submit of form.querySelectorAll('button'))submit.disabled=true;const saved=await api(extraEndpoint(view,path),method,payload,'',view.controller.signal);if(!extraCurrent(view))return;if(kind==='card'&&saved.refresh?.id){view.job=saved.refresh;view.jobError='';}if(kind==='card')view.cardAttempt=null;if(view.drafts&&view.drafts[kind]===draftAtSubmit)delete view.drafts[kind];view.busy=false;toast(kind==='configuration'?'许可与预算已保存':'记录已保存，待核验');await loadExtraAccount(view);void loadExtraPool();}catch(error){if(extraCurrent(view)){if(kind==='card'&&[400,403,404,409,413,422,429].includes(error.status))view.cardAttempt=null;if(error.status===409)view.conflicted=true;toast(error.message+(error.status===409?'；请保留草稿并重新读取核对':''));}}finally{view.busy=false;if(extraCurrent(view)&&!view.conflicted)for(const submit of form.querySelectorAll('button'))submit.disabled=false;}}
async function pollExtraRefresh(view){if(!extraCurrent(view)||view.jobError||!view.job||!['queued','running'].includes(view.job.state)||view.polling===view.job.id)return;const jobId=view.job.id,controller=new AbortController(),abort=()=>controller.abort();view.pollController?.abort();view.pollController=controller;view.polling=jobId;view.controller.signal.addEventListener('abort',abort,{once:true});try{const job=await api(extraEndpoint(view,'/refresh/'+encodeURIComponent(jobId)),'GET',undefined,'',controller.signal);if(!extraCurrent(view)||view.job?.id!==jobId)return;view.job=job;view.jobError='';const target=$('#extra-job-status');if(target)target.innerHTML=extraJobMarkup(job);if(!['queued','running'].includes(job.state)){const refreshButton=document.querySelector('[data-action=extra-refresh]');if(refreshButton)refreshButton.disabled=false;if(target)target.innerHTML+=`<p class="hint">读取已结束。${button('extra-account-reload','重新读取最新结果（保留草稿）','secondary')}</p>`;}}catch(error){if(extraCurrent(view)&&view.job?.id===jobId&&!controller.signal.aborted){view.jobError=error.message;const target=$('#extra-job-status');if(target)target.innerHTML=extraJobMarkup(view.job,view.jobError);}}finally{view.controller.signal.removeEventListener('abort',abort);if(view.polling===jobId){view.polling=null;view.pollController=null;}}}

async function loadExtraCoverage(view){if(!extraCurrent(view)||view.busy)return;view.coverageController?.abort();const controller=new AbortController(),serial=view.serial=(view.serial||0)+1;view.coverageController=controller;view.loading=true;const abort=()=>controller.abort();view.controller.signal.addEventListener('abort',abort,{once:true});try{const value=await api('/api/admin/extra-usage/coverage?'+new URLSearchParams({page:view.page||1,page_size:dialogPageSize('extra-coverage'),q:view.q||'',status:view.status||''}),'GET',undefined,'',controller.signal);if(!extraCurrent(view)||view.serial!==serial)return;view.coverage=value;view.appliedQuery={q:view.q||'',status:view.status||'',page:value.pagination?.page||view.page||1};view.error='';view.loading=false;renderExtraCoverage(view);}catch(error){if(extraCurrent(view)&&view.serial===serial&&!controller.signal.aborted){view.error=error.message;if(view.appliedQuery)Object.assign(view,view.appliedQuery);view.loading=false;renderExtraCoverage(view);}}finally{view.controller.signal.removeEventListener('abort',abort);if(view.serial===serial){view.loading=false;view.coverageController=null;}}}

function renderExtraCoverage(view){if(!extraCurrent(view))return;const data=view.coverage;if(!data){$('#extra-content').innerHTML=`<p>${esc(view.error||'正在读取…')}</p>${button('extra-global','重新读取','secondary')}`;return;}const p=data.pagination;$('#extra-content').innerHTML=`<p>额外额度总许可：<strong>${data.policy.enabled?'开启':'关闭'}</strong> · v${data.policy.version}</p><p class="notice">${esc(data.scope)}。总开关不能被人工正权重或固定会话绕过；关闭不影响套餐内使用和已派发请求。</p><p>条件具备 ${fmt(data.summary.allowed)} · 禁止 ${fmt(data.summary.blocked)} · 待配置或核验 ${fmt(data.summary.pending)} · 影响会话 ${fmt(data.summary.sessions)}</p><div class="actions">${button('extra-policy-preview',data.policy.enabled?'预览关闭总许可':'预览开启总许可','primary','',view.busy)}${button('extra-history','近7天配置记录','secondary')}</div><section class="extra-section"><h3>选择账号，设置同一许可与预算</h3><form id="extra-coverage-search"><div class="toolbar"><input name="q" value="${esc(view.q||'')}" maxlength="100" placeholder="搜索账号名称"><select name="status">${[['','全部状态'],['allowed','条件具备'],['blocked','禁止'],['pending','待配置或核验']].map(([value,label])=>`<option value="${value}" ${view.status===value?'selected':''}>${label}</option>`).join('')}</select><button class="secondary">查询</button></div></form><div class="actions">${button('extra-select-page','选择本页','secondary')}${button('extra-clear-selection','清空选择','secondary')}<span id="extra-selection-count">已选 ${view.selection.size} 个</span></div><div class="table-wrap"><table><thead><tr><th>选择／账号</th><th>额外权益与许可</th><th>预算</th></tr></thead><tbody>${data.rows.map(row=>`<tr><td><label class="check-row"><input type="checkbox" data-extra-select="${esc(row.account_id)}" ${view.selection.has(row.account_id)?'checked':''} ${row.reason==='extra_not_applicable'?'disabled':''}>${esc(row.name)}</label></td><td>${extraBrief(row)}</td><td>${extraBudgetMarkup(row.budget,row.usage)}</td></tr>`).join('')}</tbody></table></div><div class="pager">${button('extra-coverage-page','上一页','secondary',p.page-1,p.page<=1)}<span>${p.page}／${p.totalPages} 页 · ${fmt(p.total)} 个</span>${button('extra-coverage-page','下一页','secondary',p.page+1,p.page>=p.totalPages)}${pageSizeControl('extra-coverage',dialogPageSize('extra-coverage'))}</div><form id="extra-batch-form"><label>选定账号许可<select name="mode"><option value="inherit">继承全局</option><option value="deny">禁止额外消耗</option></select></label>${extraBudgetFields()}<button class="primary" ${view.busy||!view.selection.size?'disabled':''}>生成固定目标预览</button></form></section>${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}`;bindExtraBudget($('#extra-batch-form'));const batchForm=$('#extra-batch-form');if(view.batchDraft){for(const [key,value] of Object.entries(view.batchDraft))if(batchForm.elements[key])batchForm.elements[key].value=value;batchForm.elements.budget_change.onchange();}batchForm.oninput=batchForm.onchange=()=>{view.batchDraft=Object.fromEntries(new FormData(batchForm));};$('#extra-coverage-search').onsubmit=event=>{event.preventDefault();const f=new FormData(event.target);view.q=f.get('q');view.status=f.get('status');view.page=1;void loadExtraCoverage(view);};for(const input of document.querySelectorAll('[data-extra-select]'))input.onchange=()=>{if(view.loading||view.busy){input.checked=view.selection.has(input.dataset.extraSelect);return;}if(input.checked)view.selection.add(input.dataset.extraSelect);else view.selection.delete(input.dataset.extraSelect);$('#extra-selection-count').textContent='已选 '+view.selection.size+' 个';$('#extra-batch-form').querySelector('button').disabled=!view.selection.size;};$('#extra-batch-form').onsubmit=event=>{event.preventDefault();if(view.busy||view.loading||!view.selection.size)return;try{const fd=new FormData(event.target),payload={account_ids:[...view.selection],mode:fd.get('mode'),expected_policy_version:data.policy.version,...extraBudgetPayload(fd,null,true)};void createExtraPreview(view,'accounts',payload);}catch(error){toast(error.message);}};}
async function createExtraPreview(view,kind,payload){if(!extraCurrent(view)||view.busy)return;view.busy=true;try{const preview=await api('/api/admin/extra-usage/'+(kind==='policy'?'policy/preview':'batches/preview'),'POST',payload,'',view.controller.signal);if(extraCurrent(view))await openExtraBatch(preview.id,preview);}catch(error){if(extraCurrent(view)){view.error=error.message;view.busy=false;renderExtraCoverage(view);}}finally{view.busy=false;}}
async function openExtraBatch(id,summary=null){const view=openExtraView('batch','额外额度固定预览与结果',id);view.previewSummary=summary;view.after=0;view.cursors=[0];await loadExtraBatch(view);}
async function loadExtraBatch(view){if(!extraCurrent(view)||view.loading)return;view.loading=true;try{const data=await api('/api/admin/extra-usage/batches/'+encodeURIComponent(view.id)+'?after='+view.after+'&limit='+dialogPageSize('extra-batch'),'GET',undefined,'',view.controller.signal);if(!extraCurrent(view))return;view.data=data;view.error='';view.loading=false;renderExtraBatch(view);}catch(error){if(extraCurrent(view)){view.error=error.message;renderExtraBatch(view);}}finally{view.loading=false;}}
function renderExtraBatch(view){if(!extraCurrent(view))return;const d=view.data;if(!d){$('#extra-content').innerHTML=`<p class="notice warn">${esc(view.error||'正在读取…')}</p>${button('extra-batch-reload','重新读取','secondary')}`;return;}const statuses={pending:'待执行',applied:'已应用',unchanged:'未变化',skipped:'已跳过',failed:'失败'},stateLabel=d.execution_failed?'后台执行失败':({preview:'待确认',queued:'后台执行中',completed:'已结束'})[d.status]||d.status;$('#extra-content').innerHTML=`<p>状态：<strong>${esc(stateLabel)}</strong> · 预览有效至 ${beijingDate(d.expires)}</p><p class="hint">固定目标与版本，不重新扩大范围。${d.kind==='policy'?'全局许可将设为'+(d.operation.enabled?'开启':'关闭'):'选定账号将设为'+(d.operation.mode==='deny'?'禁止额外消耗':'继承全局')}。受理成功不等于执行完成。</p>${view.previewSummary?`<p>固定预览：${['before','after'].map(key=>{const c=view.previewSummary[key];return (key==='before'?'变更前':'预计变更后')+' 条件具备 '+fmt(c.allowed)+'／禁止 '+fmt(c.blocked)+'／待配置或核验 '+fmt(c.pending)+'，影响会话 '+fmt(c.sessions);}).join(' → ')}</p>`:''}<p>${Object.entries(d.counts).map(([status,count])=>esc(statuses[status]||status)+' '+fmt(count)).join(' · ')}</p>${view.error?`<p class="notice warn">${esc(view.error)}；保留上次快照，重新读取成功前不能执行。</p>`:''}${d.execution_failed?'<p class="notice warn">后台任务已停止，未完成项不会继续执行。可重新预览未成功项，核对后再次确认。</p>':''}<div class="table-wrap"><table><thead><tr><th>账号</th><th>变更前</th><th>变更后／计划</th><th>结果</th></tr></thead><tbody>${d.items.map(row=>`<tr><td>${esc(row.account_name)}</td><td>${row.before_state.mode==='deny'?'禁止':'继承全局'}${extraBudgetMarkup(row.before_state.budget)}</td><td>${row.desired_configuration.mode==='deny'?'禁止':'继承全局'}${extraBudgetMarkup(row.desired_configuration.budget)}</td><td>${esc(statuses[row.status]||row.status)}<small>${esc(extraReason(row.reason))}</small></td></tr>`).join('')}</tbody></table></div><div class="pager">${button('extra-batch-prev','上一页','secondary','',view.cursors.length<=1||view.loading)}${button('extra-batch-next','下一页','secondary','',!d.has_more||view.loading)}${pageSizeControl('extra-batch',dialogPageSize('extra-batch'))}</div><div class="dialog-actions">${button('extra-batch-reload','重新读取','secondary','',view.busy)}${d.status==='preview'?button('extra-batch-execute',d.kind==='policy'?'确认应用全局许可':'确认执行固定目标','primary','',view.busy||!!view.error||d.expires<=Date.now()):''}${d.kind==='accounts'&&(d.execution_failed||d.status==='completed')?button('extra-batch-retry','重新预览未成功项','secondary','',view.busy||!!view.error):''}${button('extra-global','返回许可管理','secondary')}</div>`;}
async function loadExtraHistory(view,more=false){if(!extraCurrent(view)||view.loading)return;view.loading=true;try{const data=await api('/api/admin/extra-usage/batches?'+new URLSearchParams({limit:'20',...(more&&view.data?.before?{before:view.data.before}:{})}),'GET',undefined,'',view.controller.signal);if(!extraCurrent(view))return;view.data={...data,rows:more?[...view.data.rows,...data.rows]:data.rows};$('#extra-content').innerHTML='<p class="hint">近7天记录</p>'+view.data.rows.map(row=>`<article class="extra-record"><p>${beijingDate(row.created)} · ${row.kind==='policy'?'全局许可':'账号配置'} · ${fmt(row.accounts)} 个账号 · ${esc(row.execution_failed?'后台失败':row.status)}</p>${button('extra-batch-open','查看固定预览／结果','secondary',row.id)}</article>`).join('')+button('extra-history-more','加载更早记录','secondary','',!data.has_more)+button('extra-global','返回许可管理','secondary');}catch(error){if(extraCurrent(view))toast(error.message);}finally{view.loading=false;}}
async function handleExtraAction(action,id){if(!extraEnabled()&&!(companyOverview()&&(action==='extra-account'?companyPoolAccount(id):extraView?.kind==='account'&&companyPoolAccount(extraView.id))))return;if(action==='extra-account'){const account=state.accounts.find(a=>a.id===id),view=openExtraView('account',(account?.name||'账号')+' · 额外额度与重置卡',id);return loadExtraAccount(view);}if(action==='extra-global'){const view=openExtraView('global','额外额度许可与覆盖情况');Object.assign(view,{selection:new Set(),page:1,q:'',status:''});return loadExtraCoverage(view);}if(action==='extra-batch-open')return openExtraBatch(id);if(action==='extra-history'){const view=openExtraView('history','近7天额外额度配置记录');return loadExtraHistory(view);}const view=extraView;if(!extraCurrent(view)||view.busy||view.loading)return;if(action==='extra-account-reload'){view.loading=true;for(const el of document.querySelectorAll('#extra-content form button'))el.disabled=true;try{await refresh(false);}finally{view.loading=false;}return loadExtraAccount(view);}if(action==='extra-history-more'&&view.data?.has_more)return loadExtraHistory(view,true);if(action==='extra-records-more'&&view.records.has_more){view.busy=true;try{const next=await api(extraEndpoint(view,'/records?limit=20&before='+encodeURIComponent(view.records.before)),'GET',undefined,'',view.controller.signal);if(extraCurrent(view)){view.records={...next,items:[...view.records.items,...next.items]};$('#extra-records').innerHTML=extraRecordsMarkup(view.records);const button=document.querySelector('[data-action=extra-records-more]');if(button)button.disabled=!next.has_more;}}finally{view.busy=false;}return;}if(action==='extra-refresh-retry'){view.jobError='';return pollExtraRefresh(view);}if(action==='extra-refresh'){view.jobError='';view.busy=true;try{view.job=await api(extraEndpoint(view,'/refresh'),'POST',{},'',view.controller.signal);if(extraCurrent(view)){view.busy=false;const target=$('#extra-job-status');if(target)target.innerHTML=extraJobMarkup(view.job);const refreshButton=document.querySelector('[data-action=extra-refresh]');if(refreshButton)refreshButton.disabled=true;}}finally{view.busy=false;}return;}if(action==='extra-policy-preview')return createExtraPreview(view,'policy',{enabled:!view.coverage.policy.enabled,expected_version:view.coverage.policy.version});if(action==='extra-select-page'){for(const row of view.coverage.rows)if(row.reason!=='extra_not_applicable')view.selection.add(row.account_id);return renderExtraCoverage(view);}if(action==='extra-clear-selection'){view.selection.clear();return renderExtraCoverage(view);}if(action==='extra-coverage-page'){view.page=Number(id);return loadExtraCoverage(view);}if(action==='extra-batch-reload')return loadExtraBatch(view);if(action==='extra-batch-next'&&view.data.has_more){view.cursors.push(view.data.after);view.after=view.data.after;return loadExtraBatch(view);}if(action==='extra-batch-prev'&&view.cursors.length>1){view.cursors.pop();view.after=view.cursors.at(-1);return loadExtraBatch(view);}if(action==='extra-batch-execute'||action==='extra-batch-retry'){if(view.error||action==='extra-batch-execute'&&(view.data.status!=='preview'||view.data.expires<=Date.now()))return;view.busy=true;renderExtraBatch(view);try{const retry=action==='extra-batch-retry',policy=view.data.kind==='policy',data=await api(policy?'/api/admin/extra-usage/policy':'/api/admin/extra-usage/batches/'+encodeURIComponent(view.id)+(retry?'/retry':'/execute'),policy?'PATCH':'POST',policy?{preview_id:view.id}:{},'',view.controller.signal);if(!extraCurrent(view))return;if(retry)return openExtraBatch(data.id);await loadExtraBatch(view);void loadExtraPool();}catch(error){if(extraCurrent(view)){view.error=error.message;renderExtraBatch(view);}}finally{view.busy=false;if(extraCurrent(view))renderExtraBatch(view);}}}

let managementIdentity=null,departmentView='global',departmentViewName='',scopeTransitioning=false,managementSecretPending=false,departmentDialog=null;
const adminReads=new Set();
const workspacePageStorage='harbor.workspace-page';
let rememberedWorkspacePage='';
function rememberWorkspacePage(){
 if(!admin)return;
 const page=JSON.stringify({department:departmentView,tab,recordView,requestStatisticsTab,connectionView});
 if(page!==rememberedWorkspacePage){try{sessionStorage.setItem(workspacePageStorage,page);rememberedWorkspacePage=page;}catch{}}
}
function savedWorkspacePage(){
 try{return JSON.parse(sessionStorage.getItem(workspacePageStorage));}catch{return null;}
}
function restoreWorkspacePage(){
 const saved=savedWorkspacePage();
 if(!saved||saved.department!==departmentView||!['overview','members','accounts','sessions','requests','history','playground'].includes(saved.tab))return;
 const company=managementIdentity?.company_management===true&&departmentView==='global';
 tab=saved.tab==='history'&&!canReadSystemHistory()?'playground':company&&saved.tab==='members'?'overview':company&&saved.tab==='sessions'?'requests':saved.tab;
 if(saved.recordView==='recordings'&&!canManageRecordingPage())recordView='requests';
 else if(company)recordView=saved.recordView==='recordings'?'recordings':'requests';
 else if(['usage','requests','types','recordings'].includes(saved.recordView))recordView=saved.recordView;
 if(['list','model','member_name'].includes(saved.requestStatisticsTab))requestStatisticsTab=saved.requestStatisticsTab;
 if(['guide','test'].includes(saved.connectionView)||saved.connectionView==='departments'&&managementIdentity?.role==='super_admin'&&(!managementIdentity.company_management||saved.department==='global'))connectionView=saved.connectionView;
}
function departmentHeaders(){if(scopeTransitioning)throw Error('正在切换部门，请稍候');return managementIdentity?{'X-Harbor-Department':departmentView}:{};}
function applyManagementIdentity(identity){
 managementIdentity=identity||null;departmentView=identity?.department_id||'global';
 if(tab==='history'&&!canReadSystemHistory())tab='playground';
 if(recordView==='recordings'&&!canManageRecordingPage()||companyOverview()&&recordView!=='recordings')recordView='requests';
 departmentViewName=identity?.department_name||identity?.department_id||'';scopeTransitioning=false;
 try{sessionStorage.removeItem('harbor.department-view');}catch{}
}
async function verifyManagementView(current,{restore=false}={}){
 if(!restore)return;
 const candidate=savedWorkspacePage()?.department;
 if(managementIdentity?.company_management!==true||departmentView!=='global'||typeof candidate!=='string'||candidate==='global'||!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(candidate))return;
 try{
  const result=await api('/api/auth/session','GET',undefined,'',undefined,candidate);
  if(current()&&result.authenticated&&result.identity?.company_management===true&&result.identity.department_id===candidate&&result.identity.business_available!==false){applyManagementIdentity(result.identity);return result;}
 }catch(error){if(![403,404].includes(error.status))throw error;}
}
function departmentSidebar(){
 if(!managementIdentity)return '';
 const name=departmentView==='global'?(companyManagement()?'公司视图':'全局视图'):departmentViewName||departmentView;
 return `<span class="department-scope" title="${esc('当前管理范围：'+name)}">范围：${esc(name)}</span>${globalDepartmentView()?button('department-business-picker','选择团队','text-button'):''}${managementIdentity.role==='super_admin'&&managementIdentity.home_department_id&&departmentView!==managementIdentity.home_department_id?button('department-home',companyManagement()?'返回公司视图':'返回自己的团队','text-button'):''}`;
}
function globalDepartmentView(){return admin&&managementIdentity?.role==='super_admin'&&departmentView==='global';}
let departmentPage=null;
function canReadSystemHistory(){return admin&&(!managementIdentity||globalDepartmentView());}
function canManageRecordingPage(){return admin&&(!managementIdentity||globalDepartmentView());}
function canReadUsageTypes(){return !companyOverview()&&!!state?.capabilities?.typeStatistics;}
function canManageDepartments(){return admin&&managementIdentity?.role==='super_admin'&&(!companyManagement()||companyOverview());}
function departmentPageActive(){return canManageDepartments()&&tab==='playground'&&connectionView==='departments';}
function departmentQuotaLabel(quota){
 if(!quota)return '—';
 if(quota.usage_pending)return (quota.usage_failed?'用量暂不可用':'用量查询中')+' / '+(quota.limit_usd===null?'不限额':referenceMoney(quota.limit_usd));
 const used=referenceMoney(quota.used_usd);
 if(quota.state==='unlimited')return used+' / 不限额';
 if(quota.state==='paused')return used+' / '+referenceMoney(quota.limit_usd)+' · 已暂停';
 return used+' / '+referenceMoney(quota.limit_usd);
}
function departmentQuotaOverview(quota){
 if(!quota)return '';
 const status=quota.state==='paused'?'已暂停':'';
 const used=referenceMoney(quota.used_usd),limit=quota.state==='unlimited'?'不限额':referenceMoney(quota.limit_usd);
 return ['部门滚动 7 天额度',`<span class="quota-stat-value">${esc(used)} <span class="muted">/ ${esc(limit)}</span></span>`,
   ['滚动 7 天已用 / 上限',status,quota.available_usd==null?'':'剩余 '+referenceMoney(quota.available_usd),
    quota.company_pool_used_usd>0?'公司池承担 '+referenceMoney(quota.company_pool_used_usd):'',
    quota.reserved_usd>0?'在途预留 '+referenceMoney(quota.reserved_usd):''].filter(Boolean).join(' · ')];
}
function departmentManagementContext(){
 if(managementIdentity?.role!=='super_admin')return '';
 const view=departmentPage?.epoch===authEpoch?departmentPage:null,rows=view?.rows||[],busy=!!view?.loading;
 const daily=rows.some(row=>row.daily_quota);
 const table=`<div class="table-wrap"><table><thead><tr><th>团队名称</th><th>状态</th><th>部门人数</th><th>有效管理 Key</th>${daily?'<th>滚动 7 天已用 / 7 日上限</th>':''}<th>操作</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${esc(row.name)}</td><td>${row.enabled?'已启用':'已停用'}</td><td>${fmt(row.member_count??0)}</td><td>${fmt(row.management_keys??0)}</td>${daily?`<td>${esc(departmentQuotaLabel(row.daily_quota))}</td>`:''}<td><div class="actions">${row.id===departmentView?'<span class="department-current">当前团队</span>':button('department-enter','进入团队','secondary',row.id,busy||!row.enabled)}${button('department-edit','编辑','secondary',row.id,busy)}${button('department-keys','管理 Key','secondary',row.id,busy)}${row.daily_quota?button('department-quota-edit','7 日上限','secondary',row.id,busy):''}${row.company_pool_configurable?button('department-pool-edit','池占比','secondary',row.id,busy):''}${companyOverview()?button('department-model-access','模型权限','secondary',row.id,busy):''}</div></td></tr>`).join('')||`<tr><td colspan="${daily?6:5}">${view?.loaded?'暂无团队':'—'}</td></tr>`}</tbody></table></div>`;
 return `<section class="panel">${loadingRegion(table,busy,'','department-results')}${view?.error?`<div role="alert" class="notice warn">${esc(view.error)} ${button('department-page-retry','重试')}</div>`:''}<div class="pager">${rows.some(row=>row.daily_quota?.usage_failed)?button('department-usage-retry','重试用量','secondary','',busy):''}${button('department-page-prev','上一页','secondary','',busy||!(view?.cursors.length>1))}<span>第 ${view?.cursors.length||1} 页</span>${button('department-page-next','下一页','secondary','',busy||!view?.next)}<label class="page-size-control">每页<select id="department-page-size" ${busy?'disabled':''}>${[20,50,100].map(size=>`<option value="${size}" ${size===(view?.size||20)?'selected':''}>${size}</option>`).join('')}</select>条</label></div></section>`;
}
let companyPoolRolloutController=null;
async function openCompanyPoolRollout(after=null){
 if(!companyPoolAvailable())return;
 modal('<h2>公司池切换检查</h2><p role="status">正在查询各部门现用模型…</p>',true);
 const controller=new AbortController();companyPoolRolloutController=controller;
 const epoch=authEpoch,version=dialogVersion,current=()=>companyPoolAvailable()&&authEpoch===epoch&&dialogVersion===version&&dialogOpen();
 try{
  const result=await api('/api/admin/company-pool/rollout-preview'+departmentPageQuery(after),'GET',undefined,'',controller.signal);
  if(!current())return;
  const states={ready:'已覆盖现用模型',disabled:'部门已停用',no_accounts:'暂无可用于新绑定的公共账号',missing_models:'有现用模型缺少来源',
    unverified:'公共池目录有待核对',history_limited:'近期请求较多，检查覆盖不完整',no_recent_models:'暂无近期模型记录',empty_catalog:'公共池目录没有可用模型'};
  const reasons={missing:'公共池目录未提供',no_source:'该 Key 策略暂无合格来源',unverified:'目录来源待核对'};
  const policies={inherit:'继承',api_only:'仅 API',subscription_only:'仅订阅',api_first:'API 优先',platform:'平台模型'};
  const rows=result.rows.map(row=>{
   const gaps=row.models.filter(model=>model.state!=='covered');
   return `<tr><td>${esc(row.name)}</td><td>${esc(states[row.state]||row.state)}${row.history_limited&&row.state!=='history_limited'?'<small>近期请求较多，另有记录未覆盖</small>':''}</td><td>${gaps.map(model=>esc(model.model+'（'+(policies[model.policy]||model.policy)+'，'+(reasons[model.state]||model.state)+'）')).join('<br>')||'—'}</td></tr>`;
  }).join('');
  $('#modal-content').innerHTML=`<h2>公司池切换检查</h2><p class="hint">按最近 ${fmt(result.history_days)} 天有效员工 Key 的成功请求核对公共池。切换前用目标部门测试 Key 完成一次实际调用。</p>
   <div class="table-wrap"><table><thead><tr><th>部门</th><th>核对结果</th><th>需核对的模型</th></tr></thead><tbody>${rows}</tbody></table></div>
   <div class="dialog-actions">${after?'<button type="button" id="company-rollout-first">回到第一页</button>':''}${result.next?'<button type="button" id="company-rollout-next">下一页</button>':''}</div>`;
  if(after)$('#company-rollout-first').onclick=()=>void openCompanyPoolRollout();
  if(result.next)$('#company-rollout-next').onclick=()=>void openCompanyPoolRollout(result.next);
 }catch(error){
  if(current())$('#modal-content').innerHTML='<h2>公司池切换检查</h2><p class="notice warn">'+esc(error.message)+'</p>';
 }finally{
  if(companyPoolRolloutController===controller)companyPoolRolloutController=null;
 }
}
function renderDepartmentPage(){
 if(!departmentPageActive())return;
 showShell();document.querySelectorAll('[data-tab]').forEach(el=>el.classList.toggle('active',el.dataset.tab===navigationTab()));$('.page')?.classList.toggle('overview-page',false);
 $('#content').inert=false;$('#content').innerHTML=connectionTabs()+departmentManagementContext();syncWorkspaceLoadingMask();
 $('#department-page-size').onchange=event=>{const size=Number(event.target.value);if(![20,50,100].includes(size)||departmentPage?.loading)return;void loadDepartmentPage({size,reset:true});};
}
async function loadDepartmentPageUsage(view,path){
 if(departmentPage!==view||view.epoch!==authEpoch||!departmentPageActive()||view.usageRead&&!view.usageRead.signal.aborted)return;
 const controller=new AbortController();view.usageRead=controller;
 for(const row of view.rows)if(row.daily_quota?.usage_failed)delete row.daily_quota.usage_failed;
 renderDepartmentPage();
 const current=()=>!controller.signal.aborted&&view.usageRead===controller&&departmentPage===view&&view.epoch===authEpoch&&departmentPageActive();
 try{
  const data=await api(path,'GET',undefined,'',controller.signal);
  if(!current())return;
  const quotas=new Map(data.rows.map(row=>[row.id,row.daily_quota]));
  for(const row of view.rows){
   const quota=quotas.get(row.id);
   if(!row.daily_quota?.usage_pending)continue;
   if(quota&&!quota.usage_pending&&quota.version===row.daily_quota.version)row.daily_quota=quota;
   else row.daily_quota.usage_failed=true;
  }
 }catch(error){if(!controller.signal.aborted&&current())for(const row of view.rows)if(row.daily_quota?.usage_pending)row.daily_quota.usage_failed=true;}
 finally{if(current())renderDepartmentPage();if(view.usageRead===controller)view.usageRead=null;}
}
async function loadDepartmentPage({size=departmentPage?.size||20,reset=false,cursors=null}={}){
 if(!departmentPageActive())return;
 const previous=departmentPage?.epoch===authEpoch?departmentPage:null;
 if(previous?.loading)return;
 previous?.usageRead?.abort();
 const pages=cursors||(reset?[null]:previous?.cursors||[null]),view={epoch:authEpoch,rows:previous?.rows||[],loaded:!!previous?.loaded,size,cursors:pages,next:null,error:'',loading:true};departmentPage=view;renderDepartmentPage();
 const path='/api/admin/departments'+departmentPageQuery(pages.at(-1),size);view.usagePath=path;
 try{const data=await api(path+(companyManagement()?'&quota_view=policy':''));if(departmentPage!==view||authEpoch!==view.epoch||!admin)return;view.rows=data.rows;view.next=data.next;view.loaded=true;}catch(error){if(departmentPage!==view||authEpoch!==view.epoch||!admin)return;view.error=error.message;if(previous){view.cursors=previous.cursors;view.size=previous.size;view.next=previous.next;}}finally{if(departmentPage===view&&authEpoch===view.epoch){view.loading=false;renderDepartmentPage();}}
 if(!view.error&&view.rows.some(row=>row.daily_quota?.usage_pending))void loadDepartmentPageUsage(view,path);
}
// Enter a real department before opening business editors. UI scope never
// substitutes for the server's authentication and object ownership checks.
const departmentBusinessActions=new Set(('account-pool-settings api-account-settings account-auto-extra apply-member-type archive-member-type balancing-preview balancing-settings cancel-login change-member-type check-account confirm-disable-account confirm-remove-account confirm-remove-key confirm-remove-member confirm-upstream create-account create-fixed-session create-member create-member-type device-approve device-cancel-renewal device-key-policy device-policy device-rename device-renew device-replace device-scope-remove device-scope-save device-toggle disable-session edit-member edit-member-type edit-member-type-metadata enable-session extra-global extra-account extra-refresh extra-policy-preview extra-batch-execute extra-batch-retry handoff-cancel handoff-edit key-models keys-renew-selected login-account manage-member-type member-batch-cancel member-batch-execute member-batch-retry member-batch-settings member-batch-undo member-config member-config-models member-config-models-page member-limits member-types members-access-disable members-access-enable members-renew-keys members-reset-weekly-limits members-configure-selected members-configure-type new-key nightly-session package-account package-account-advanced package-catalog package-policy package-preview-apply package-template-edit package-template-new planning-new platform-cancel-login platform-check platform-quota platform-quota-setup platform-credential platform-login refresh-quotas remove-account remove-key remove-member renew-key route-session routing-auto routing-weights settle toggle-account toggle-key toggle-member toggle-session type-history-restore').split(' '));
const accountDepartmentActions=new Set(('api-account-settings check-account confirm-disable-account confirm-remove-account create-fixed-session extra-account login-account package-account package-account-advanced platform-cancel-login platform-check platform-quota platform-quota-setup platform-credential platform-login remove-account toggle-account cancel-login').split(' '));
for(const action of ['execute','retry','undo','cancel'])departmentBusinessActions.add('access-batch-'+action);
const memberDepartmentActions=new Set(('edit-member new-key toggle-member remove-member confirm-remove-member member-config member-config-models member-config-models-page member-limits member-batch-settings change-member-type member-devices').split(' '));
async function chooseBusinessDepartment(action='',id=''){
 if(!globalDepartmentView())return;
 const entity=accountDepartmentActions.has(action)?'accounts':memberDepartmentActions.has(action)?'members':null;
 if(!id||!entity)return openDepartments(null,false,{selectOnly:true});
 modal('<h2>进入所属团队</h2><p>正在核对归属…</p>');
 const view={epoch:authEpoch,version:dialogVersion,rows:[],kind:'departments',selectOnly:true};departmentDialog=view;
 try{
  const account=await api('/api/admin/'+entity+'/'+encodeURIComponent(id));if(!departmentDialogCurrent(view))return;
  if(account.id!==id||typeof account.department_id!=='string'||!account.department_id)throw Error('归属信息不完整，请刷新后选择所属团队');
  const department=await api('/api/admin/departments/'+encodeURIComponent(account.department_id));if(!departmentDialogCurrent(view))return;
  if(department.id!==account.department_id)throw Error('团队归属信息不一致，请刷新后重试');
  view.rows=[department];renderDepartments(view);
 }catch(error){if(departmentDialogCurrent(view))$('#modal-content').innerHTML=`<h2>选择业务所属部门</h2><p class="inline-error">${esc(error.message)}</p>${button('department-business-picker','选择部门','primary')}`;}
}
async function switchDepartment(id,{accountId}={}){
 if(!admin||managementIdentity?.role!=='super_admin'||scopeTransitioning||!id||id==='global'&&!companyManagement()||id===departmentView)return;
 if(managementSecretPending||sending)return toast('请等待当前操作完成后切换团队');
 const epoch=authEpoch,navigation=navigationVersion,dialog=dialogVersion;scopeTransitioning=true;$('#content').inert=true;
 try{
  const session=await api('/api/auth/session','GET',undefined,'',undefined,id);
  if(!admin||epoch!==authEpoch||navigation!==navigationVersion||dialog!==dialogVersion)return;
  if(!session.authenticated||session.identity?.role!=='super_admin'||(session.identity.department_id??'global')!==id)throw Error('团队身份确认失败，请重新登录');
  if(session.identity.business_available===false)throw Error('该团队已停用，请先启用');
  if(dialogOpen())close();
  authEpoch++;navigationVersion++;for(const controller of adminReads)controller.abort();adminReads.clear();
  state=null;showLogin({display:false});applyManagementIdentity(session.identity);departmentPage=null;tab=accountId?'accounts':'overview';
  $('#content').innerHTML=loadingRegion('',true,'','state-page-results');showShell();render();
  const enteredEpoch=authEpoch,enteredNavigation=navigationVersion,enteredDialog=dialogVersion;
  const loaded=await refresh(true,'',{initialize:true});
  if(accountId&&loaded&&admin&&departmentView===id&&enteredEpoch===authEpoch&&enteredNavigation===navigationVersion&&enteredDialog===dialogVersion){
   if(state?.accounts?.some(account=>account.id===accountId))openAccountManagement(accountId);
   else toast('该账号已移除或归属已变化，请刷新账户列表');
  }
 }catch(error){if(admin&&epoch===authEpoch)toast(error.message);}
 finally{if(epoch===authEpoch||admin&&departmentView===id){scopeTransitioning=false;$('#content').inert=false;}}
}
function departmentPageQuery(after,limit=20){return '?limit='+limit+(after?'&after_created='+encodeURIComponent(after.created)+'&after_id='+encodeURIComponent(after.id):'');}
function departmentDialogCurrent(view){return !!view&&departmentDialog===view&&admin&&view.epoch===authEpoch&&view.version===dialogVersion&&dialogOpen();}
async function openDepartments(after=null,append=false,{selectOnly=false}={}){
 if(managementIdentity?.role!=='super_admin')return;
 if(!selectOnly&&departmentPageActive()){if(dialogOpen())close();renderDepartmentPage();return loadDepartmentPage({reset:!append});}
 const previous=append?departmentDialog?.rows||[]:[];
 modal('<h2>部门管理</h2><p class="hint">正在读取部门…</p>',true);
 const view={epoch:authEpoch,version:dialogVersion,rows:previous,kind:'departments',selectOnly};departmentDialog=view;
 try{const data=await api('/api/admin/departments'+departmentPageQuery(after)+(companyManagement()?'&quota_view=policy':''));if(!departmentDialogCurrent(view))return;view.rows=[...previous,...data.rows];view.next=data.next;renderDepartments(view);}catch(error){if(departmentDialogCurrent(view))$('#modal-content').innerHTML='<h2>部门管理</h2><p class="inline-error">'+esc(error.message)+'</p>'+button(selectOnly?'department-business-picker':'department-picker','重新读取');}
}
function renderDepartments(view){
 const selectOnly=view.selectOnly,company=companyManagement();
 $('#modal-content').innerHTML=`<h2>${selectOnly?'选择业务所属部门':'部门管理'}</h2><p class="hint">${selectOnly?(company?'选择部门查看其业务数据。':'进入所属部门后再配置员工、账号或会话。全局视图不会提交部门业务变更。'):'每个部门独立管理员工、密钥和账号。停用部门会使其已有管理会话失效，恢复后需重新登录。'}</p>${selectOnly?'':`<div class="actions">${button('department-create','新建部门','primary')}</div>`}<div class="department-list">${view.rows.map(row=>`<article class="department-row"><div><strong>${esc(row.name)}</strong><small>${row.enabled?'已启用':'已停用'}${selectOnly?'':' · 有效管理 Key '+fmt(row.management_keys)}</small></div><div class="actions">${selectOnly?(company?button('department-select','查看部门','secondary',row.id,!row.enabled):''):button('department-edit','编辑','secondary',row.id)+button('department-keys','管理 Key','secondary',row.id)}</div></article>`).join('')||empty('尚无部门')}</div>${view.next?button('department-more','加载更多部门'):''}`;
}
async function openDepartmentKeys(id,after=null,append=false){
 const previous=append?departmentDialog?.rows||[]:[];
 modal('<h2>部门管理 Key</h2><p class="hint">正在读取…</p>',true);
 const view={epoch:authEpoch,version:dialogVersion,kind:'keys',id,rows:previous};departmentDialog=view;
 try{const data=await api('/api/admin/departments/'+encodeURIComponent(id)+'/management-keys'+departmentPageQuery(after));if(!departmentDialogCurrent(view))return;view.rows=[...previous,...data.rows];view.next=data.next;
 $('#modal-content').innerHTML=`<h2>${esc(departmentPage?.epoch===authEpoch?departmentPage.rows.find(row=>row.id===id)?.name||'团队':'团队')} · 管理 Key</h2><div class="actions">${button('department-key-create','生成管理 Key','primary',id)}${button('department-picker','返回部门列表')}</div><div class="department-list">${view.rows.map(row=>`<article class="department-row"><div><strong>${esc(row.label)}</strong><small>${esc(row.prefix)} · ${row.enabled?'有效':'已撤销'} · ${date(row.created)}${row.enabled&&row.recovery==='not_stored'?' · 使用此 Key 登录后可回读':row.enabled&&row.recovery==='storage_not_enabled'?' · 未启用回读存储':''}</small></div>${row.enabled?'<div class="actions">'+(!row.recovery||row.recovery==='stored'?button('department-key-reveal','查看／复制','secondary',row.id):'')+button('department-key-rename','改名','secondary',row.id)+button('department-key-revoke','撤销','secondary',row.id)+'</div>':''}</article>`).join('')||empty('尚无管理 Key')}</div>${view.next?button('department-keys-more','加载更多 Key'):''}`;
 }catch(error){if(departmentDialogCurrent(view))$('#modal-content').innerHTML='<h2>部门管理 Key</h2><p class="inline-error">'+esc(error.message)+'</p>'+button('department-keys','重新读取','secondary',id);}
}
async function departmentAction(action,id){
 if(action==='department-business-picker')return globalDepartmentView()?openDepartments(null,false,{selectOnly:true}):undefined;
 if(action==='department-picker'){if(!canManageDepartments())return;if(dialogOpen())close();navigationVersion++;tab='playground';connectionView='departments';return openDepartments();}
 if(action==='department-own-pool-edit'){
  if(!admin||globalDepartmentView()||!state?.capabilities?.companyPool||!state.company_pool_policy||id!==departmentView)return;
  return openPoolPolicyEditor(id);
 }
 if(managementIdentity?.role!=='super_admin')return;
 if(action==='department-global')return;
 if(action==='department-enter')return switchDepartment(id);
 if(action==='department-home')return switchDepartment(managementIdentity.home_department_id);
 const view=departmentDialog;
 if(action==='department-usage-retry'&&departmentPage?.usagePath)return loadDepartmentPageUsage(departmentPage,departmentPage.usagePath);
 if(action==='department-page-retry')return loadDepartmentPage();
 if(action==='department-page-next'&&departmentPage?.next&&!departmentPage.loading)return loadDepartmentPage({cursors:[...departmentPage.cursors,departmentPage.next]});
 if(action==='department-page-prev'&&departmentPage?.cursors.length>1&&!departmentPage.loading)return loadDepartmentPage({cursors:departmentPage.cursors.slice(0,-1)});
 if(action==='department-more'&&departmentDialogCurrent(view)&&view.next)return openDepartments(view.next,true,{selectOnly:view.selectOnly});
 if(action==='department-keys')return openDepartmentKeys(id);
 if(action==='department-keys-more'&&departmentDialogCurrent(view)&&view.next)return openDepartmentKeys(view.id,view.next,true);
 if(action==='department-select'){const row=view?.rows.find(row=>row.id===id);if(row)return switchDepartment(row.id,row.name);return;}
 if(action==='department-pool-rollout')return openCompanyPoolRollout();
 if(action==='department-create')return formModal('新建团队','','<label>团队名称<input name="name" maxlength="60" required></label>',async(f,current)=>{
  const epoch=authEpoch;
  await api('/api/admin/departments','POST',{name:f.get('name')});
  if(admin&&epoch===authEpoch)invalidateOverviewTeamCatalog();
  if(current())await openDepartments();
 });
 if(action==='department-pool-edit'){
  const row=departmentPage?.rows.find(item=>item.id===id);
  return openPoolPolicyEditor(id,{fromList:true,row});
 }
 if(action==='department-model-access'){
  const row=departmentPage?.rows.find(team=>team.id===id);
  if(!companyOverview()||!row)return;
  modal('<h2>模型权限</h2><p role="status">正在读取…</p>');
  const epoch=authEpoch,version=dialogVersion;
  const current=()=>companyOverview()&&epoch===authEpoch&&version===dialogVersion&&dialogOpen();
  const path='/api/admin/departments/'+encodeURIComponent(id)+'/model-access';
  try{
   const {configuration,models,platformGroups}=await api(path);
   if(!current())return;
   const chosen=new Set(configuration.models);
   const editableIds=new Set(models.filter(model=>model.available).map(model=>model.model));
   const retained=configuration.models.filter(model=>!editableIds.has(model));
   const toggles=(values,blocked,name)=>values.length?values.map(value=>`<label class="check-row"><input type="checkbox" name="${name}" value="${esc(value)}" ${blocked.includes(value)?'':'checked'}>${esc(modelCapabilityLabel(value.split(':').at(-1)))}</label>`).join(''):'<span class="hint">暂无可用档位</span>';
   const openGroups=platformGroups.filter(group=>group.enabled);
   const openGroup=openGroups[0]?.id;
   const panels=openGroups.map(group=>{
    const groupModels=models.filter(row=>row.group===group.id&&row.available)
     .sort((a,b)=>a.model.localeCompare(b.model,'en',{numeric:true}));
    const choices=groupModels.map(({model})=>`<label class="check-row"><input type="checkbox" name="allowed_model" value="${esc(model)}" ${chosen.has(model)?'checked':''}>${esc(model)}</label>`).join('');
    return `<section role="tabpanel" id="department-provider-${esc(group.id)}" aria-labelledby="department-provider-tab-${esc(group.id)}" ${group.id===openGroup?'':'hidden'}>
      <fieldset data-department-model-choices ${configuration.enabled?'':'hidden disabled'}>
       <details class="department-model-group" open><summary>允许使用的模型 <span class="hint">· ${fmt(groupModels.length)} 个</span></summary>
       ${choices?`<div class="department-model-options">${choices}</div>`:'<p class="hint">暂无可选模型。</p>'}</details></fieldset>
       ${group.efforts.length?`<fieldset><legend>推理等级</legend><div class="actions">${toggles(group.efforts,configuration.blocked_efforts,'reasoning_level')}</div></fieldset>`:''}
       ${group.speedTiers.length?`<fieldset><legend>加速档位</legend><div class="actions">${toggles(group.speedTiers,configuration.blocked_tiers,'speed_tier')}</div></fieldset>`:''}
     </section>`;
   }).join('');
   formModal('模型权限',esc(row.name),`<label>团队模型限制<select id="department-model-mode" name="enabled"><option value="false" ${configuration.enabled?'':'selected'}>关闭</option><option value="true" ${configuration.enabled?'selected':''}>开启</option></select></label>
    <p class="hint">开启后，客户端可选模型按勾选授权。内置能力跟随平台默认设置。</p>
    ${openGroups.length?`<div class="actions department-provider-tabs" role="tablist" aria-label="供应商">${openGroups.map(group=>`<button type="button" role="tab" id="department-provider-tab-${esc(group.id)}" data-provider="${esc(group.id)}" aria-controls="department-provider-${esc(group.id)}" aria-selected="${group.id===openGroup}" tabindex="${group.id===openGroup?0:-1}" class="${group.id===openGroup?'primary':'secondary'}">${esc(group.label)}</button>`).join('')}</div>${panels}`:'<p class="hint">请先在「平台接入」中开启供应商。</p>'}`,async(form,active)=>{
     const enabled=form.get('enabled')==='true';
     const models=enabled?[...form.getAll('allowed_model'),...retained]:configuration.models;
     const allowedEfforts=new Set(form.getAll('reasoning_level')),allowedTiers=new Set(form.getAll('speed_tier'));
     const editableEfforts=new Set(openGroups.flatMap(group=>group.efforts)),editableTiers=new Set(openGroups.flatMap(group=>group.speedTiers));
     const blocked_efforts=[...configuration.blocked_efforts.filter(value=>!editableEfforts.has(value)),...[...editableEfforts].filter(value=>!allowedEfforts.has(value))];
     const blocked_tiers=[...configuration.blocked_tiers.filter(value=>!editableTiers.has(value)),...[...editableTiers].filter(value=>!allowedTiers.has(value))];
     await api(path,'PATCH',{enabled,models,blocked_efforts,blocked_tiers,expected_version:configuration.version});
     if(active()){close();toast('团队模型权限已保存');}
    });
   const mode=$('#department-model-mode'),form=$('#dialog-form');
   mode.onchange=()=>{
    for(const fields of form.querySelectorAll('[data-department-model-choices]'))fields.hidden=fields.disabled=mode.value!=='true';
   };
   const tabs=Array.from(form.querySelectorAll('[role="tab"]'));
   function switchTab(active){
    for(const tab of tabs){
     const selected=tab===active;
     tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;tab.className=selected?'primary':'secondary';
     $('#'+tab.getAttribute('aria-controls')).hidden=!selected;
    }
   }
   for(const [index,tab] of tabs.entries()){
    tab.onclick=()=>switchTab(tab);
    tab.onkeydown=event=>{
     const step=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;
     if(!step)return;
     event.preventDefault();
     const next=tabs[(index+step+tabs.length)%tabs.length];
     switchTab(next);next.focus();
    };
   }

  }catch(error){
   if(current())modal(`<h2>模型权限</h2><p class="inline-error">${esc(error.message)}</p>${button(action,'重新读取','secondary',id)}`);
  }
  return;
 }
 if(action==='department-quota-edit'){
  const row=departmentPage?.rows.find(item=>item.id===id),quota=row?.daily_quota;
  if(!companyManagement()||!quota)return;
  const endpoint='/api/admin/departments/'+encodeURIComponent(id)+'/daily-quota';
  return formModal(esc(row.name)+' · 7 日上限',esc(departmentQuotaLabel(quota)),
   `<label>额度方式<select name="quota_mode"><option value="unlimited" ${quota.limit_usd===null?'selected':''}>不限额</option>
   <option value="capped" ${quota.limit_usd!==null?'selected':''}>设置上限</option></select></label>
   <div data-quota-cap-fields ${quota.limit_usd===null?'hidden':''}><label>7 日上限（USD）<input name="quota_usd" ${quota.limit_usd===null?'disabled':'required'} inputmode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" value="${esc(quota.limit_usd??'')}" maxlength="16"></label>
   <p class="hint">0 USD 暂停部门的新请求。已计价用量达到上限后暂停新请求。在途请求继续结算，最终用量可能超过上限。</p></div>`,
   async(form,current)=>{
    const next=form.get('quota_mode')==='unlimited'?null:String(form.get('quota_usd')??'').trim();
    if(next!==null&&!/^(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,2})?$/.test(next))throw Error('请输入最多两位小数的非负美元金额');
    await api(endpoint+'?quota_view=policy','PATCH',{limit_usd:next,expected_version:quota.version});
    if(current()){close();toast('7 日上限已保存');await loadDepartmentPage();}
   });
 }
 if(action==='department-edit'){
  const row=(view?.rows|| (departmentPage?.epoch===authEpoch?departmentPage.rows:[])).find(row=>row.id===id);if(!row)return;const editEpoch=authEpoch;
  return formModal('编辑团队','停用后，该团队的管理会话失效。',`<label>团队名称<input name="name" maxlength="60" required value="${esc(row.name)}"></label><label>状态<select name="enabled"><option value="true" ${row.enabled?'selected':''}>启用</option><option value="false" ${row.enabled?'':'selected'}>停用</option></select></label>`,async(f,current)=>{
   await api('/api/admin/departments/'+encodeURIComponent(id),'PATCH',{name:f.get('name'),enabled:f.get('enabled')==='true',expected_version:row.version});
   if(!admin||editEpoch!==authEpoch)return;
   invalidateOverviewTeamCatalog();
   if(id===managementIdentity?.department_id){
    const session=await api('/api/auth/session');if(!admin||editEpoch!==authEpoch)return;
    if(!session.authenticated||!session.identity)throw Error('管理身份已变化，请重新登录');
    applyManagementIdentity(session.identity);pageStateCache.clear();state=null;
    if(managementIdentity.business_available!==false)await refresh(true,'',{initialize:true});else render();
   }
   if(current())await openDepartments();
  });
 }
 if(action==='department-key-create')return formModal('生成部门管理 Key','','<label>用途名称<input name="label" maxlength="60" required></label>',async(f,current)=>{managementSecretPending=true;try{const result=await api('/api/admin/departments/'+encodeURIComponent(id)+'/management-keys','POST',{label:f.get('label')});if(!current())return;if(departmentPageActive())void loadDepartmentPage();modal(`<h2>管理 Key 已生成</h2><p class="hint">${result.key?.recovery==='stored'?'已加密保存，可在管理列表中查看和复制。':'请现在复制，并保存在可信位置。'}</p><div class="secret" id="department-secret"></div><div class="dialog-actions">${button('department-key-copy','复制管理 Key','primary')}${button('department-keys','已保存，返回列表','secondary',id)}</div>`);$('#department-secret').textContent=result.secret;}finally{managementSecretPending=false;}});
 if(action==='department-key-reveal'){
  const row=view?.rows.find(row=>row.id===id);if(!departmentDialogCurrent(view)||view.kind!=='keys'||!row?.enabled||row.recovery&&row.recovery!=='stored')return;
  const result=await api('/api/admin/departments/'+encodeURIComponent(view.id)+'/management-keys/'+encodeURIComponent(id)+'/reveal','POST',{});
  if(!departmentDialogCurrent(view))return;
  if(result.available===true&&typeof result.secret==='string'&&result.secret){modal(`<h2>部门管理 Key</h2><p class="hint">仅在当前窗口显示，请勿放入截图、日志或聊天。</p><div class="secret" id="department-secret"></div><div class="dialog-actions">${button('department-key-copy','复制管理 Key','primary')}${button('department-keys','返回列表','secondary',view.id)}</div>`);$('#department-secret').textContent=result.secret;}
  else modal(`<h2>此 Key 无法回读</h2><p class="hint">${result.reason==='not_stored'?'此历史 Key 未保存可恢复的原文。持有人使用它登录后即可回读。':result.reason==='storage_not_enabled'?'当前环境尚未启用安全回读存储，请联系管理员配置。':'未取得可回读的 Key，请重新读取。'}</p>${button('department-keys','返回列表','secondary',view.id)}`);
  return;
 }
 if(action==='department-key-copy'){const secret=$('#department-secret')?.textContent;if(!secret)throw Error('管理 Key 尚未加载，请重新打开后复制');await copyKey(secret,'管理 Key');return toast('已复制管理 Key');}
 if(action==='department-key-rename'){
  const row=view?.rows.find(row=>row.id===id);if(!departmentDialogCurrent(view)||view.kind!=='keys'||!row?.enabled)return;
  return formModal('修改管理 Key 名称','',`<label>用途名称<input name="label" maxlength="120" value="${esc(row.label)}" required></label>`,async(f,current)=>{
   await api('/api/admin/departments/'+encodeURIComponent(view.id)+'/management-keys/'+encodeURIComponent(id)+'/rename','PATCH',{label:f.get('label'),expected_label:row.label,expected_version:row.version});
   if(current())await openDepartmentKeys(view.id);
  });
 }
 if(action==='department-key-revoke'){const row=view?.rows.find(row=>row.id===id),departmentId=view?.id;if(!row||view.kind!=='keys')return;return formModal('撤销管理 Key',`确认撤销「${esc(row.label)}」？相关管理会话将失效。`,'',async(_f,current)=>{await api('/api/admin/departments/'+encodeURIComponent(departmentId)+'/management-keys/'+encodeURIComponent(id)+'/revoke','POST',{expected_version:row.version});if(current()){if(departmentPageActive())void loadDepartmentPage();await openDepartmentKeys(departmentId);}});}
}

let sessionVerification=null,sessionVerificationState=null;
function endUnverifiedSession(){authEpoch++;admin=false;state=null;for(const controller of adminReads)controller.abort();adminReads.clear();showLogin();}
async function verifyUnauthorizedSession(epoch,{retry=false}={}){
 if(epoch!==authEpoch||!admin)return false;
 if(sessionVerification?.epoch===epoch)return sessionVerification.promise;
 if(sessionVerificationState?.epoch===epoch&&!retry)return null;
 const check={epoch};sessionVerification=check;sessionVerificationState={epoch,status:'checking'};updatePageReadFeedback();
 check.promise=(async()=>{try{
  const value=await api('/api/auth/session');if(epoch!==authEpoch||sessionVerification!==check)return null;
  if(typeof value.authenticated!=='boolean')throw Error('登录状态响应无效');
  if(!value.authenticated){endUnverifiedSession();return false;}
  sessionVerificationState=null;syncPageReadFeedback();updatePageReadFeedback();return true;
 }catch(error){
  if(epoch!==authEpoch||sessionVerification!==check)return null;
  if(error.status===401){endUnverifiedSession();return false;}
  sessionVerificationState={epoch,status:'failed'};updatePageReadFeedback();return null;
 }finally{if(sessionVerification===check)sessionVerification=null;}})();
 return check.promise;
}
async function retrySessionVerification(){
 const epoch=authEpoch;if(!admin||sessionVerificationState?.epoch!==epoch)return;
 if(sessionVerification?.epoch===epoch)return sessionVerification.promise;
 if(await verifyUnauthorizedSession(epoch,{retry:true})===true&&admin&&epoch===authEpoch)await refresh();
}
async function api(path,method='GET',data,credential='',signal,selectedDepartment,requestHeaders){
 const account=path.match(/^\/api\/admin(\/accounts\/([a-zA-Z0-9-]+)(?:\/(?:check|quota|login(?:\/cancel)?|subscription|package))?)$/);
 if(account&&companyPoolAccount(account[2]))path='/api/admin/company-pool'+account[1];
 if(path.startsWith('/api/admin/')&&method!=='GET'&&sessionVerificationState?.epoch===authEpoch)throw Error('登录状态待核验，请重试核验后操作');
 if(managementIdentity?.business_available===false&&path.startsWith('/api/admin/')&&!/^\/api\/admin\/departments(?:\/|\?|$)/.test(path))throw Error('当前团队已停用，请先在团队管理中恢复');
 const extraAccount=companyOverview()&&path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)\/extra-usage(?:\/(?:manual|reset-card-used|refresh))?$/);
 if(globalDepartmentView()&&path.startsWith('/api/admin/')&&method!=='GET'&&!(extraAccount&&companyPoolAccount(extraAccount[1]))&&!/^\/api\/admin\/(?:departments(?:\/|$)|pricing(?:\/|$)|recordings(?:\/|$)|history-archive\/(?:body|usage)(?:\/run)?$|company-pool\/|accounts\/[a-zA-Z0-9-]+\/reset-credit$|platform-access$|quota-notice-template$|platform-backups$|backup$)/.test(path))throw Error('请先选择业务所属部门，再进行此操作');
  const epoch=authEpoch,requestNavigation=navigationVersion,requestDialog=dialogVersion,isAdmin=path.startsWith('/api/admin/'),scopeHeaders=isAdmin?(/^\/api\/admin\/departments(?:\/|\?|$)/.test(path)&&managementIdentity?.role==='super_admin'&&!path.endsWith('/pool-policy')?{'X-Harbor-Department':'global'}:departmentHeaders()):path==='/api/auth/session'&&managementIdentity?{'X-Harbor-Department':selectedDepartment??departmentView}:{};
  let controller,forwardAbort,timeout,timedOut=false;
  const loginRequest=path==='/api/auth/login'&&method==='POST';
  if(loginRequest||(isAdmin||path==='/api/auth/session')&&method==='GET'){controller=new AbortController();forwardAbort=()=>controller.abort();if(signal?.aborted)controller.abort();else signal?.addEventListener?.('abort',forwardAbort,{once:true});adminReads.add(controller);timeout=setTimeout(()=>{timedOut=true;controller.abort();},30000);}
  try{const r=await fetch(path,{method,signal:controller?.signal||signal,headers:{...scopeHeaders,...requestHeaders,...(credential?{Authorization:'Bearer '+credential}:{}),...(data!==undefined?{'Content-Type':'application/json'}:{})},...(data!==undefined?{body:JSON.stringify(data)}:{})});
  if(r.status===401&&isAdmin&&epoch===authEpoch)await verifyUnauthorizedSession(epoch);
  let b;try{b=await r.json();}catch{throw Object.assign(Error(r.ok?'服务返回了空或无效响应，请刷新页面后重试':'请求失败（HTTP '+r.status+'），请稍后重试'),{status:r.status});}
  if(!r.ok){const error=Error(b?.error?.message||'请求失败（HTTP '+r.status+'）');error.status=r.status;error.code=b?.error?.code;throw error;}
  if(isAdmin&&method!=='GET'){pageStateCache.clear();stopAccountDetails();}
  if(!b||typeof b!=='object')throw Error('服务返回了无效响应，请刷新页面后重试');
  if(path.startsWith('/api/admin/')&&epoch!==authEpoch)throw Error('登录状态已变更，请重新操作');
  return b;
  }catch(error){if(timedOut)error=Object.assign(Error(loginRequest?'登录超时，请重试':'读取超时，请重试'),{name:'TimeoutError'});if(!error.uiContext)error.uiContext={epoch,navigation:requestNavigation,dialog:requestDialog};throw error;}finally{clearTimeout(timeout);if(controller){adminReads.delete(controller);signal?.removeEventListener?.('abort',forwardAbort);}}
}
function badge(status){const map={ok:['完成',''],running:['处理中','warn'],queued:['排队中','warn'],failed:['失败','bad'],unknown:['待核对','warn'],interrupted:['待核对','warn'],cancelled:['已取消','off'],rejected:['已拒绝','off'],reconciled:['已核对',''],ready:['已连接',''],offline:['未登录','off'],degraded:['需检查登录','warn'],login:['登录中','warn']};const [text,css]=map[status]||[status,'off'];return `<span class="badge ${css}">${esc(text)}</span>`;}
function heading(eyebrow,title,sub,action=''){return action?`<div class="page-actions">${action}</div>`:'';}
function pageSizeControl(scope,size=20,disabled=false){return `<label class="page-size-control">每页<select data-page-size="${esc(scope)}" aria-label="每页条数" ${disabled?'disabled':''}>${PAGE_SIZES.map(n=>`<option value="${n}" ${size===n?'selected':''}>${n}</option>`).join('')}</select>条</label>`;}
async function changePageSize(scope,size){
 if(!PAGE_SIZES.includes(size))return;
 if(scope.startsWith('request-group:')){const name=scope.slice(14);if(!['model','member_name'].includes(name)||requestsLoading)return;requestGroupPageSizes[name]=size;requestGroupPages[name]=1;render();return;}
 if(scope==='pricing'){if(!admin||pricingDialogVersion!==dialogVersion||!dialogOpen()||!pricingView)return;pricingPageSize=size;pricingPage=1;return renderPricingView();}
 if(scope==='key-usage'){keyUsagePageSize=size;keyUsagePage=1;return loadKeyUsage();}
 if(scope==='history'){historyFilters.pageSize=size;historyFilters.page=1;return loadHistory();}
 if(scope==='types'){activeTypeStatisticsFilters().pageSize=size;activeTypeStatisticsFilters().page=1;return loadTypeStatistics();}
 if(scope==='accounts'){accountPoolFilters.pageSize=size;accountPoolFilters.page=1;return render();}
 if(scope==='recordings'){recordingQueryPageSize=size;return loadRecordingAdminQuery(true);}
 if(scope==='recording-exports'){recordingExportPageSize=size;return loadRecordingExportList(true);}
 if(scope==='recording-members'){const view=recordingMemberPicker;if(!recordingMemberCurrent(view))return;dialogPageSizes[scope]=size;return openRecordingMemberPicker(view.q,1);}
 if(['access-history','batch-history'].includes(scope)){if(!historyListView||!typeCurrent(historyListView)||historyListView.kind!==scope)return;dialogPageSizes[scope]=size;return scope==='access-history'?openAccessHistory():openMemberBatchHistory();}
 const view=({'member-keys':memberDetailView,'fixed-members':fixedMemberChoice,planning:planningPreview,'type-history':typeHistoryView,'member-batch':memberBatchView,'recording-members':recordingMemberPicker,'package-policy':packagePolicyView,'package-targets':packageEditorView,devices:deviceView,'device-scope':deviceView,'access-batch':accessBatchView,'extra-coverage':extraView,'extra-batch':extraView})[scope];
 if(!view||!typeCurrent(view)||view.busy||view.loading||view.edit)return;
 if(scope==='device-scope'&&view.scopeBusy?.()){view.renderScope?.();return;}
 dialogPageSizes[scope]=size;
 if(scope==='member-keys')return memberDetail(memberDetailData.member.id,1);
 if(scope==='fixed-members')return (view.load??openPagedFixedSession)(view.accountId,view.q,1);
 if(scope==='planning')return loadPlanningPage(view,{cursor:0,back:[]});
 if(scope==='type-history'){view.page=0;view.cursors=[0];return loadTypeHistory(view);}
 if(scope==='member-batch'){view.page=0;view.cursors=[0];return loadMemberBatch(view);}
 if(scope==='recording-members')return openRecordingMemberPicker(view.q,1);
 if(scope==='package-policy'){view.page=0;return renderPackagePolicy(view);}
 if(scope==='package-targets'){capturePackageEditor(view);view.targetPage=0;return renderPackageEditor(view);}
 if(scope==='devices'){view.page=1;return loadDevices(view);}
 if(scope==='device-scope')return view.scopeAction?.('device-scope-page','1');
 if(scope==='access-batch'){view.page=0;view.cursors=[0];return loadAccessBatch(view);}
 if(scope==='extra-coverage'){view.page=1;return loadExtraCoverage(view);}
 if(scope==='extra-batch'){view.after=0;view.cursors=[0];return loadExtraBatch(view);}
}
document.addEventListener('change',event=>{
 const selector=event.target;
 if(selector.name!=='quota_mode')return;
 const fields=selector.form?.querySelector('[data-quota-cap-fields]');
 if(!fields)return;
 const capped=selector.value==='capped',amount=fields.querySelector('[name="quota_usd"]');
 fields.hidden=!capped;amount.disabled=!capped;amount.required=capped;
});
document.addEventListener('change',event=>{const scope=event.target?.dataset?.pageSize;if(scope)void changePageSize(scope,Number(event.target.value)).catch(error=>toast(error.message));});
function button(action,label,css='secondary',id='',disabled=false){return `<button type="button" class="${css}" data-action="${action}" data-id="${esc(id)}"${disabled?' disabled':''}>${label}</button>`;}
function empty(text){return `<div class="empty"><span class="empty-symbol">◌</span>${text}</div>`;}
function panel(title,inside,action=''){return `<section class="panel"><div class="panel-heading"><h2>${title}</h2>${action?`<div class="panel-actions">${action}</div>`:''}</div>${inside}</section>`;}
function pageScope(){return tab+':'+(tab==='requests'?recordView:'');}
function pageRefreshing(){return foregroundRefreshVersion===refreshVersion&&foregroundRefreshScope===pageScope();}
function loadingRegion(content,busy,label='',id=''){return `<div ${id?'id="'+id+'" ':''}class="loading-region data-refresh-region" aria-busy="${busy?'true':'false'}"><div class="loading-region-content" ${busy?'inert':''}>${content||''}</div><div class="data-loading-mask" role="status">正在加载…</div></div>`;}
function workspacePagePending(){
 if(!admin)return false;
 if(tab==='requests'&&recordView==='recordings')return recordingAdminTab==='exports'?recordingExportListLoading:recordingAdminLoading;
 if(departmentPageActive())return !!departmentPage?.loading;
 if(!state)return !initialLoadError&&!pageReadError;
 if(pageRefreshing())return true;
 if(tab==='members')return membersLoading;if(tab==='sessions')return sessionsLoading;if(tab==='history')return historyLoading;if(tab==='overview')return !!overviewType&&typeStatisticsLoading;
 return tab==='requests'&&(recordView==='usage'?keyUsageLoading:recordView==='requests'?requestsLoading:recordView==='types'?typeStatisticsLoading:false);
}
function syncWorkspaceLoadingMask(){
 const content=$('#content');if(!content)return;const usage=admin;content.classList?.toggle('workspace-page',usage);
 if(!content.querySelector)return;
 let mask=content.querySelector(':scope > .workspace-loading-mask');
 const busy=usage&&workspacePagePending();
 if(busy&&!mask){content.insertAdjacentHTML('beforeend','<div class="data-loading-mask workspace-loading-mask" role="status" aria-live="polite"><span>正在加载…</span></div>');mask=content.querySelector(':scope > .workspace-loading-mask');}
 if(mask)mask.hidden=!busy;
}
function regionBusy(id,busy){const region=$('#'+id);region?.setAttribute?.('aria-busy',String(busy));region?.querySelector?.('.loading-region')?.setAttribute?.('aria-busy',String(busy));region?.querySelector?.('.loading-region-content')?.toggleAttribute?.('inert',busy);syncWorkspaceLoadingMask();}
function syncLoadingRegions(){const pending=pageRefreshing();regionBusy('state-page-results',pending);regionBusy('members-results',membersLoading);regionBusy('key-usage-results',keyUsageLoading||!pagedPeople()&&pending);regionBusy('sessions-results',sessionsLoading||pending);regionBusy('account-pool-results',pending);regionBusy('history-results',historyLoading||pending);regionBusy('type-statistics-results',typeStatisticsLoading);const note=$('#page-refresh-note');if(note)note.hidden=true;const refresh=$('#refresh');if(refresh){const busy=pending||manualRefreshPending;refresh.disabled=!!busy;refresh.classList?.toggle('is-loading',!!busy);refresh.setAttribute?.('aria-busy',String(!!busy));}}
function coverageMarkup(value){const text=referenceCoverage(value);return text?'<small>'+esc(text)+'</small>':'';}
function officialQuotaResult(result){
 if(Number.isSafeInteger(result?.failed)&&result.failed>0){
  const details=[];
  for(const [reason,label] of Object.entries(quotaFailureLabels)){
   for(const [counts,text] of [[result.failureReasons,label],[result.recordFailures,quotaRecordFailure(reason)]]){
    const count=counts?.[reason];if(text&&Number.isSafeInteger(count)&&count>0)details.push(text+'（'+fmt(count)+'）');
   }
  }
  return {error:Error('有 '+fmt(result.failed)+' 个账号未能刷新官方额度，仍显示上次结果。'+details.join('，'))};
 }
 if(result?.failed===0&&Number.isSafeInteger(result.refreshed)&&result.refreshed>=0){
  const skipped=Number.isSafeInteger(result.skipped)&&result.skipped>0?'，跳过 '+fmt(result.skipped)+' 个':'';
  return {message:(result.refreshed?'已更新 '+fmt(result.refreshed)+' 个账号的官方额度':'本次没有更新账号额度')+skipped};
 }
 // Older servers acknowledge the command without individual results.
 return {message:'刷新请求已结束，请核对账号的额度更新时间'};
}
async function waitForOfficialQuotaRefresh(epoch){
 if(globalDepartmentView()&&!companyPoolAvailable())return {};
 const path=companyPoolAvailable()?'/api/admin/company-pool/quotas/refresh':'/api/admin/quotas/refresh';
 let attempt=quotaRefreshAttempt;
 if(!attempt||attempt.epoch!==epoch){
  attempt={epoch,settled:false,timedOut:false};quotaRefreshAttempt=attempt;
  // Keep observing this one request after UI waiting ends. A later click must
  // not repeat a write whose outcome is still unknown.
  attempt.promise=api(path,'POST',{}).then(result=>{
   attempt.settled=true;
   return attempt.result=officialQuotaResult(result);
  },error=>{attempt.settled=true;return attempt.result={error};});
 }
 if(attempt.timedOut){
  if(!attempt.settled)return {pending:true};
  if(quotaRefreshAttempt===attempt)quotaRefreshAttempt=null;
  return attempt.result;
 }
 let timer;
 try{
  const result=await Promise.race([attempt.promise,new Promise(resolve=>{timer=setTimeout(()=>resolve({pending:true}),30000);})]);
  if(result.pending)attempt.timedOut=true;
  else if(quotaRefreshAttempt===attempt)quotaRefreshAttempt=null;
  return result;
 }finally{clearTimeout(timer);}
}
function showQuotaRefreshResult(result){
 if(result.pending)failPageRead(Error('官方额度刷新结果尚未确认，后台可能仍在刷新；正在显示现有状态，请勿重复提交。'),'quota-refresh','accounts:');
 else if(result.error)failPageRead(result.error,'quota-refresh','accounts:');
 else retirePageReadSource('quota-refresh','accounts:');
}
function foregroundButton(node,busy){node?.classList?.toggle('action-loading',busy);node?.setAttribute?.('aria-busy',String(busy));}
function connectionState(message,failed=false){if(admin&&sessionVerificationState?.epoch===authEpoch){message='登录待核验';failed=true;}const node=$('#connection');if(!node)return;node.textContent=message;node.title=message;node.classList?.toggle('connection-error',failed);node.classList?.toggle('connection-online',!failed);}


function fixedSessionCommand(identifier){return `codex -c 'model_providers.harbor.http_headers.X-Harbor-Session="${identifier}"'`;}
let testModels=[],testDirectoryVersion=0,testSubscriptionAccount='',testSubscriptionDirectory=null,testCatalogRead=null;
const platformNames={codex:'OpenAI Codex',gemini:'Google Antigravity',claude:'Claude'};
const groupedAccountPools=()=>state?.capabilities?.accountProviderGroups===true;
function accountProvider(account){
 return account.provider_family||(account.kind==='gemini'?'gemini':account.kind==='claude'||account.external_protocol==='messages'?'claude':'openai');
}
function accountTypeLabel(account){
 return apiAccount(account)?externalApiAccount(account)&&!account.official_key?'第三方 Key':'官方 Key':'订阅';
}
const platformEnabled=id=>!Array.isArray(state?.enabledPlatforms)||state.enabledPlatforms.includes(id);
function platformModelEnabled(model){
 const name=String(model??'').toLowerCase();
 if(/^(?:gemini|google-standard)\//.test(name))return platformEnabled('gemini');
 if(/^(?:claude(?:[-/]|$)|(?:workbuddy|qwen|deepseek|qoder)\/)/.test(name))return true;
 return platformEnabled('openai');
}
function accountPoolTabs(){
 if(groupedAccountPools())return [['openai','OpenAI','openai'],['claude','Claude','claude'],['google','AGY','gemini']].filter(([, ,platform])=>platformEnabled(platform));
 return [['openai','OpenAI 账户列表','openai'],['google','Google 账户列表','gemini'],['keys','Key 列表','openai']]
  .filter(([, , platform])=>platformEnabled(platform));
}
const visibleAccountProvider=account=>groupedAccountPools()?platformEnabled(accountProvider(account)):!account.kind||account.kind==='codex'&&platformEnabled('openai')||account.kind==='gemini'&&platformEnabled('gemini');
const visiblePlatformModel=model=>typeof model==='string'&&model.startsWith('gemini/');
const visibleCodexModel=model=>typeof model==='string'&&!/^(?:claude(?:[-/]|$)|(?:workbuddy|qwen|deepseek|qoder|google-standard)\/)/i.test(model);
function externalApiOption(){
 return state?.capabilities?.externalApi?'<option value="external_api">外部 API</option>':'';
}
function isApiEntry(mode){return mode==='openai_api'||mode==='external_api';}
function providerFamilyControl(account){
 const active=accountProvider(account);
 const families=[['openai','OpenAI'],['claude','Claude']].filter(([id])=>platformEnabled(id));
 if(active==='gemini'&&platformEnabled('gemini'))families.push(['gemini','AGY']);
 return `<label>平台<select name="provider_family" id="external-provider-family">${families.map(([id,label])=>`<option value="${id}" ${active===id?'selected':''}>${label}</option>`).join('')}</select></label>`;
}
function externalProtocolOptions(provider,value){
 const messages=value==='messages';
 const allowMessages=platformEnabled('claude')&&(!provider||provider==='claude');
 return `<option value="responses" ${!messages?'selected':''}>Responses（Codex）</option>`+
  (allowMessages?`<option value="messages" ${messages?'selected':''}>Messages（Claude Code）</option>`:
   messages?'<option value="messages" disabled selected>Messages（需改用 Claude 平台）</option>':'');
}
function externalProtocolControl(value='responses',hidden=false,provider){
 return `<label ${hidden?'id="external-protocol-label" hidden':''}>接口协议<select id="external-api-protocol" name="external_protocol">${externalProtocolOptions(provider,value)}</select></label>`;
}
function selectProviderProtocol(provider){
 const value=provider==='claude'?'messages':'responses';
 const protocol=$('#external-api-protocol');
 protocol.innerHTML=externalProtocolOptions(provider,value);
 protocol.value=value;
}
function externalUrlControl(){return '<label id="external-url-label" hidden>服务地址（Base URL）<input id="external-api-url" type="url" name="base_url" placeholder="https://service.example/v1"></label>'+externalProtocolControl('responses',true);}
function syncExternalUrl(mode){
 const external=mode==='external_api',field=$('#external-api-url');
 if(field){field.disabled=!external;field.required=external;$('#external-url-label').hidden=!external;}
 const protocol=$('#external-api-protocol');if(protocol){protocol.disabled=!external;$('#external-protocol-label').hidden=!external;}
}
function apiEntryPayload(form,mode){
 return {api_key:form.get('api_key'),api_weight:0,...apiUsageScopeFields(form),...(mode==='external_api'?{base_url:form.get('base_url'),external_protocol:form.get('external_protocol')||'responses'}:{})};
}
function accountEntryOptions(){
 return (platformEnabled('openai')?'<option value="subscription">Codex 订阅</option><option value="openai_api">OpenAI API Key</option>'+externalApiOption():'')+
   (platformEnabled('gemini')&&state?.capabilities?.geminiSubscription?'<option value="platform">Gemini 订阅</option>':'');
}
function platformModelLabel(model){if(model.startsWith('qoder/name-'))try{const raw=model.slice(11).replaceAll('-','+').replaceAll('_','/');return 'Qoder / '+new TextDecoder().decode(Uint8Array.from(atob(raw),c=>c.charCodeAt(0)));}catch{}return model;}
function apiAccount(a){return a?.auth_mode==='openai_api';}
function externalApiAccount(a){return a?.access_method==='external_api';}
function apiUsageScopeControl(account){
 if(!state?.capabilities?.apiAccountScope)return '';
 const selected=account?.api_usage_scope||'shared';
 return `<label>使用范围<select name="api_usage_scope"><option value="shared" ${selected==='shared'?'selected':''}>通用账号池</option><option value="explicit_api" ${selected==='explicit_api'?'selected':''}>仅 API 来源 Key</option></select></label>`;
}
function apiUsageScopeFields(form,account){
 if(!state?.capabilities?.apiAccountScope)return {};
 const value=form.get('api_usage_scope');if(!['shared','explicit_api'].includes(value))throw Error('请选择API使用范围');
 if(account&&!Number.isSafeInteger(account.api_scope_version))throw Error('账号范围尚未读取，请重新打开设置');
 return {api_usage_scope:value,...(account?{expected_api_scope_version:account.api_scope_version}:{})};
}
function quotaCard(a){
  if(apiAccount(a))return `<div class="quota"><span class="hint">官方API余额</span><div class="quota-number">—</div><small>请在官方账单查看余额</small><small>Key ${a.api_key_configured?'已配置 · 指纹 '+esc(a.api_key_fingerprint):'未配置'}</small></div>`;
  let q=null;try{q=JSON.parse(a.quota_json);}catch{}
  if(q?.windows?.length){
    const stale=q.checked<=Date.now()-300000||q.windows.some(w=>w.reset&&w.reset<=Date.now());
    return `<div class="quota"><span class="hint">${stale?'上次官方额度 · 待刷新':'官方窗口最低剩余比例'}</span><div class="quota-number">${q.remaining.toFixed(2)}<small>%</small></div><div class="quota-track"><span data-width="${q.remaining}"></span></div>${q.windows.map(w=>`<div class="quota-row">${w.minutes?fmt(w.minutes/60)+' 小时窗口':'额度窗口'}<strong>剩余 ${(100-w.used).toFixed(2)}%</strong></div><small>重置：${date(w.reset)}</small>`).join('')}<small>更新：${date(q.checked)} · ${esc(q.plan||'订阅')}</small>${stale?'<small>当前余量待确认，后台自动刷新</small>':''}</div>`;
  }
  return `<div class="quota"><span class="hint">${a.kind==='claude'?'暂无官方额度查询':'官方额度未提供'}</span><div class="quota-number">—</div></div>`;
}
function weightPercent(value){
  if(value===null||value===undefined)return '待确认';
  if(value===0||value===100)return value.toFixed(2)+'%';
  const rounded=Number(value.toFixed(2));return rounded===0?'低于0.01%':rounded===100?'高于99.99%':value.toFixed(2)+'%';
}
function planningHint(p){
  if(!p)return '';
  const reason=({within_tolerance:p.strategy==='heavy-bias-first-v2'?'已在容差内且无需纠正偏差方向':'已在容差内，按当时规则无需迁移',balanced:'已找到达标计划',direction_unavailable:'已在容差内，但没有可改善偏差方向的完整方案',infeasible:'受固定负载或会话大小限制，无法达标；仅保留可改善偏差的迁移',search_limited:'计算预算不足以确认重会话方案，本组不迁移',priority_unresolved:'无法确认完整重会话方案，本组不迁移'})[p.reason]||'计划结果待确认';
  return `<p class="hint">整组偏差 ${esc(Number(p.beforeDeviation).toFixed(2))} → ${esc(Number(p.afterDeviation).toFixed(2))} 个百分点（容差 ${esc(p.tolerance)}）。${esc(reason)}。优先迁移重会话 ${fmt(p.prioritySessions?.length)} 个${p.heavySkipped?.length?'，无法纳入或待确认 '+fmt(p.heavySkipped.length)+' 个':''}。${p.reason==='balanced'&&!p.optimizationComplete?'已满足重会话优先，计算预算已用完，'+(p.directionComplete?'偏差方向已达到保护条件允许的最优，尚未证明迁移数量最少。':'尚未证明偏差方向最优或迁移数量最少。'):''}</p>`;
}
function automaticRefreshScope(){
  if(!admin||!state||document.hidden||dialogOpen()||tab==='accounts'&&accountDetailsController)return '';
  const focus=document.activeElement;if(['INPUT','SELECT','TEXTAREA'].includes(focus?.tagName)||focus?.isContentEditable)return '';
  if(['overview','accounts','sessions'].includes(tab))return 'state:'+tab;
  return '';
}
function loginOverview(value){return value?.view==='overview'&&value.peopleLoaded===false&&value.totals&&Array.isArray(value.accounts)&&Array.isArray(value.daily)&&Array.isArray(value.members)&&!value.members.length&&Array.isArray(value.keys)&&!value.keys.length?value:null;}
function stateSnapshot(value){const {recentUsageWindow,...data}=value||{};return JSON.stringify(data);}
function requestsSnapshot(value){const {observedAt,...data}=value||{};return JSON.stringify(data);}
async function automaticRefresh(){
  const scope=automaticRefreshScope();if(!scope||autoRefreshPending||sessionsLoading||requestsLoading||scope==='state:sessions'&&sessionCountSignal&&!sessionCountSignal.aborted)return;
  autoRefreshPending=true;try{await refresh(true,scope);}finally{autoRefreshPending=false;}
}
function sessionCountFeedback(snapshot){
  const retry=sessionCountRetries.get(snapshot);
  if(!retry)return '';
  if(retry.changed)return button('retry-workspace','列表已变化，更新列表','text-button');
  return button('session-counts-retry',retry.newRows?'读取请求数':'请求数未更新，重试','text-button');
}
function updateSessionCountFeedback(snapshot){
  const target=$('#session-count-feedback');
  if(target)target.innerHTML=sessionCountFeedback(snapshot);
}
async function loadSessionListCounts(params,snapshot,signal){
  if(!snapshot.sessions?.length||!snapshot.sessionsPagination||signal.aborted||sessionCountSignal===signal)return;
  const current=()=>!signal.aborted&&admin&&tab==='sessions'&&state===snapshot;
  const query=new URLSearchParams(params);query.set('view','sessions-list');
  query.set('session_page',snapshot.sessionsPagination.page);
  sessionCountSignal=signal;sessionCountRetries.delete(snapshot);updateSessionCountFeedback(snapshot);
  try{
    const result=await api('/api/admin/state?'+query,'GET',undefined,'',signal);
    if(!current())return;
    if(result.view!=='sessions'||!Array.isArray(result.sessions))throw Error('会话计数结果无效');
    if(result.usageWindow?.start!==snapshot.usageWindow?.start||result.usageWindow?.end!==snapshot.usageWindow?.end){sessionCountRetries.set(snapshot,{params,changed:true});return;}
    const counts=new Map(result.sessions.filter(row=>Number.isSafeInteger(row.request_count)&&row.request_count>=0).map(row=>[row.id,row.request_count]));
    for(const row of snapshot.sessions)if(counts.has(row.id))row.request_count=counts.get(row.id);
    for(const cell of document.querySelectorAll('[data-session-request-count]')){
      const id=cell.dataset.sessionRequestCount;
      if(counts.has(id))cell.textContent=fmt(counts.get(id));
    }
    if(snapshot.sessions.some(row=>!counts.has(row.id)))sessionCountRetries.set(snapshot,{params,changed:true});
  }catch{
    if(current())sessionCountRetries.set(snapshot,{params});
  }finally{
    if(sessionCountSignal===signal)sessionCountSignal=null;
    if(current())updateSessionCountFeedback(snapshot);
  }
}
async function refresh(renderPage=true,automaticScope='',{preserveRequestsPage=false,initialState=null,initialize=false,sessionListCounts=false,sessionListMetadata=false,memberListMetadata=false}={}){
  if(!admin||scopeTransitioning)return;if(automaticScope&&tab==='accounts'&&accountDetailsController)return null;if(tab==='accounts'){stopAccountDetails();}if(managementIdentity?.business_available===false){if(renderPage)render();return;}const priorSessionError=tab==='sessions'?sessionsLoadError:'';const epoch=authEpoch,version=++refreshVersion,foreground=renderPage&&!automaticScope&&!!state,scope=pageScope();if(foreground){foregroundRefreshVersion=version;foregroundRefreshScope=scope;}syncLoadingRegions();
  const params=new URLSearchParams();if(tab==='sessions'){params.set('session_page',sessionsPage);params.set('session_page_size',sessionsPageSize);}if(!state||pagedPeople())params.set('people','none');if(tab==='sessions'&&(state?.capabilities?.sessionStateView||sessionListCounts||sessionListMetadata||(initialize||!state)&&managementIdentity))params.set('view',(state?.capabilities?.sessionListMetadata??sessionListMetadata)?'sessions-meta':(state?.capabilities?.sessionListCounts??sessionListCounts)?'sessions-list':'sessions');else if(tab==='accounts'&&(state?.capabilities?.accountListMetadata||!state&&managementIdentity))params.set('view','accounts-meta');else if(tab==='accounts'&&state?.capabilities?.accountStateView)params.set('view','accounts');else if(tab==='overview'&&(!state||pagedPeople()||state.capabilities?.sessionStateView)||state?.view==='accounts'&&!needsFullState())params.set('view','overview');
  if(!['overview','accounts','sessions'].includes(tab)&&(!state&&managementIdentity||state?.capabilities?.sessionStateView))params.set('view','accounts-meta');
  if(tab==='overview'&&params.get('view')==='overview')params.set('overview_meta','1');
  const sessionSelection=tab==='sessions'&&(state?.capabilities?.sessionFilters||initialize&&managementIdentity)?{...sessionsFilters}:emptySessionFilters();for(const [key,value] of Object.entries(sessionSelection))if(value)params.set('session_'+key,value);const query=params.size?'?'+params:'';
  // Independent page queries must not wait for the more expensive global
  // snapshot. Each region owns its loading state and stale-response guard.
  const pageLoads={},pageLoadOwners={};
  let initialMemberList=null;
  const readVersion=source=>({'members':membersVersion,'key-usage':keyUsageVersion,'requests':requestsVersion,'type-statistics':typeStatisticsVersion,'history':historyVersion,'recording-status':recordingAdminStatusController})[source];
  const loadRequiredPages=()=>{
    if(dialogOpen()&&!initialize)return;
    const start=(source,needed,read)=>{if(needed&&!pageLoads[source]){pageLoads[source]=read();pageLoadOwners[source]={epoch:authEpoch,navigation:navigationVersion,scope:pageScope(),version:readVersion(source)};}};
    start('members',pagedPeople()&&tab==='members',()=>loadMembers(initialMemberList));
    start('key-usage',pagedPeople()&&tab==='requests'&&recordView==='usage',()=>loadKeyUsage(!!automaticScope));
    start('requests',tab==='requests'&&recordView==='requests',()=>loadRequests(automaticScope,{preservePage:preserveRequestsPage}));
    start('type-statistics',!!typeStatisticsScope(),()=>loadTypeStatistics());
    start('history',tab==='history',()=>loadHistory());
    start('recording-status',recordingAdminVisible()&&!companyOverview(),()=>loadRecordingAdminStatus());
  };
  if(foreground)loadRequiredPages();
  // Attach rejection handlers while the independent state query is pending.
  void Promise.allSettled(Object.values(pageLoads));
  try{
    stateReadController?.abort();const stateController=new AbortController();stateReadController=stateController;
    if(initialize&&!state&&!initialState&&tab==='members'&&memberListMetadata&&managementIdentity?.view==='department'){
      const memberQuery=memberParams();memberQuery.set('view','list');
      const controller=new AbortController();
      stateController.signal.addEventListener('abort',()=>controller.abort(),{once:true,signal:controller.signal});
      const result=api('/api/admin/members?'+memberQuery,'GET',undefined,'',controller.signal).then(data=>({data}),error=>({error}));
      initialMemberList={query:memberQuery.toString(),navigation:navigationVersion,department:departmentView,controller,result};
    }
    let next=initialState??await api('/api/admin/state'+query,'GET',undefined,'',stateController.signal);
    if(!admin||epoch!==authEpoch||version!==refreshVersion||automaticScope&&automaticRefreshScope()!==automaticScope||foreground&&pageScope()!==scope)return;
    if(tab==='sessions'&&dialogOpen()&&!initialize)return;
    const sessionMetadataRead=tab==='sessions'&&params.get('view')==='sessions-meta';
    if(sessionMetadataRead&&next.usageWindow?.start===state?.usageWindow?.start&&next.usageWindow?.end===state?.usageWindow?.end){
      const previousCounts=new Map((state?.sessions||[]).filter(row=>Number.isSafeInteger(row.request_count)).map(row=>[row.id,row.request_count]));
      for(const row of next.sessions||[])if(previousCounts.has(row.id))row.request_count=previousCounts.get(row.id);
      if(automaticScope&&next.sessions?.length){
        const prior=sessionCountRetries.get(state);
        if(prior||next.sessions.some(row=>!Number.isSafeInteger(row.request_count)))sessionCountRetries.set(next,{params,newRows:!prior});
      }
    }
    next=mergeAccountMetadata(next,state);const changed=stateSnapshot(next)!==stateSnapshot(state)||!!priorSessionError;state=next;reconcilePageReadDependencies();pageReadSucceeded('state',scope);cachePageState(next);if(overviewCostData&&JSON.stringify(overviewCostData.usageWindow)!==JSON.stringify(next.usageWindow))overviewCostData=null;if(tab==='overview')overviewCostRevision++;if(tab==='sessions'&&next.view!=='overview'){sessionsConfirmedFilters={...sessionSelection};sessionsConfirmedSnapshot={sessions:(next.sessions||[]).map(row=>({...row})),pagination:next.sessionsPagination?{...next.sessionsPagination}:null,usageWindow:next.usageWindow?{start:next.usageWindow.start,end:next.usageWindow.end}:null};sessionsLoadError='';}if(state.capabilities?.accountPackages&&tab==='accounts'&&!packageCatalog&&!packageCatalogController)void loadPackageCatalog();if(state.capabilities?.typeStatistics&&['overview','requests','sessions'].includes(tab)&&!(tab==='requests'&&recordView==='recordings')&&!typeCatalog.length&&!typeCatalogController)void loadTypeCatalog();sessionsPage=next.sessionsPagination?.page??sessionsPage;sessionsPageSize=validPageSize(next.sessionsPagination?.pageSize,sessionsPageSize);sessionsLoading=false;
    if(stateNeedsPageData()){if(renderPage)render();return await refresh(renderPage,'',{preserveRequestsPage});}
    if(tab==='overview'){refreshOverviewMetrics();}if(renderPage&&(!automaticScope||changed))render();else if(tab==='accounts'&&!dialogOpen())void loadExtraPool();if(tab==='accounts')void loadAccountDetails();if(sessionMetadataRead&&!automaticScope)void loadSessionListCounts(params,next,stateController.signal);
    loadRequiredPages();
    const entries=Object.entries(pageLoads),settled=await Promise.allSettled(entries.map(([,read])=>read));
    if(!admin||epoch!==authEpoch||version!==refreshVersion||pageScope()!==scope)return null;
    const results=settled.map((result,index)=>{const source=entries[index][0],owner=pageLoadOwners[source];return owner.epoch===authEpoch&&owner.navigation===navigationVersion&&owner.scope===pageScope()&&owner.version===readVersion(source)?result:{status:'fulfilled',value:null};});
    for(let index=0;index<results.length;index++)if(results[index].status==='rejected')failPageRead(results[index].reason,entries[index][0],scope);
    const failed=results.some(result=>result.status==='rejected'||result.value===false),cancelled=results.some(result=>result.status==='fulfilled'&&result.value!==true&&result.value!==false);
    syncPageReadFeedback();return failed?false:cancelled?null:true;
  }catch(e){
    if(e?.name==='AbortError')return null;
    if(!admin||epoch!==authEpoch||version!==refreshVersion||automaticScope&&automaticRefreshScope()!==automaticScope||foreground&&pageScope()!==scope)return;
    sessionsLoading=false;if(tab==='sessions'){sessionsFilters={...sessionsConfirmedFilters};if(sessionsConfirmedSnapshot&&!sessionSnapshotExpired())state={...state,sessions:sessionsConfirmedSnapshot.sessions,sessionsPagination:sessionsConfirmedSnapshot.pagination};sessionsLoadError=e.message;}sessionsPage=tab==='sessions'&&sessionSnapshotExpired()?1:state?.sessionsPagination?.page??1;sessionsPageSize=validPageSize(state?.sessionsPagination?.pageSize,sessionsPageSize);connectionState('连接异常',true);
    failPageRead(e,'state',scope);if(renderPage)render();else if(!automaticScope)toast(e.message);return false;
  }finally{initialMemberList?.controller.abort();if(foregroundRefreshVersion===version){foregroundRefreshVersion=0;foregroundRefreshScope='';syncLoadingRegions();}}
}
function showLogin({display=true}={}){sessionVerification=null;sessionVerificationState=null;stopOfficialLoginWatch();stopAccountDetails();manualRefreshPending=false;const feedback=$('#page-read-feedback');if(feedback){feedback.hidden=true;feedback.innerHTML='';}stateReadController?.abort();stateReadController=null;$('#login-cancel').hidden=true;$('#department-context').innerHTML='';pageStateCache.clear();pageReadErrors.clear();renderedPageScope='';pageReadError='';overviewQuotaRead?.controller.abort();overviewQuotaRead=null;overviewCountsController?.abort();overviewCountsController=null;overviewCountsKey='';overviewCountsData=null;overviewCountsError=null;overviewCostController?.abort();overviewCostController=null;overviewCostData=null;overviewCostKey='';overviewCostError='';for(const scope of Object.keys(dialogPageSizes))delete dialogPageSizes[scope];requestGroupPageSizes={model:20,member_name:20};recordingQueryPageSize=20;recordingExportPageSize=20;keyUsagePageSize=20;initialLoadError='';sidebarToolsMarkup=null;const tools=$('#admin-tools');if(tools)tools.innerHTML='';resetExtraState();packageCatalogController?.abort();packageCatalogVersion++;packageCatalog=null;accountPoolFilters={list:'openai',q:'',package:'',status:'',quota:'',issue:'',page:1,pageSize:20};stopRecordingPage();recordingAdminFilters={q:'',source:'current',session:'',member:'',memberLabel:'',type:'',model:'',outcome:'',device:'',range:'7'};recordingAdminData=null;recordingAdminStatus=null;recordingAdminQuery=null;recordingExportList=null;recordingAdminTab='query';stopTypeStatistics();typeStatisticsResolvedQuery='';typeStatisticsPendingQuery='';typeCatalogController?.abort();typeStatisticsData=null;typeCatalog=[];overviewType='';typeStatisticsFilters={type:'',member:'',model:'',status:'',groupBy:'type',page:1,pageSize:20};overviewStatisticsFilters={...typeStatisticsFilters};keyRenewalSelection.clear();stopPeople();membersData=null;membersRefreshStale=false;keyUsageData=null;keyUsageScope='';keyUsageDataScope='';keyUsagePage=1;requestFilter='';requestsResolvedQuery='';requestsPendingQuery='';memberDetailData=null;memberSelection.clear();memberFilters={q:'',typeId:'',status:'',page:1,pageSize:20};stopRequestReads();requestsPageSnapshot='';requestsCursors=new Map([[1,'']]);requestsVersion++;requestsData=null;requestsLoading=false;requestStatisticsTab='list';requestGroupPages={model:1,member_name:1};requestsFilters={member:'',model:'',status:'',device:'',page:1,pageSize:20};connectionView='test';historyController?.abort();historyVersion++;historyData=null;historyResolvedFilters=null;historyLoading=false;recordView='usage';historyFilters={kind:'audit',page:1,pageSize:20,action:'',account:'',session:'',start:'',end:''};if(dialogOpen())close();sessionsPage=1;sessionsPageSize=20;sessionsLoading=false;sessionsFilters=emptySessionFilters();sessionsConfirmedFilters=emptySessionFilters();sessionsConfirmedSnapshot=null;sessionsLoadError='';testKey='';testModels=[];testDirectoryVersion++;chatModel='';chat=[];chatSession='';draft='';$('#modal-content').innerHTML='';$('#content').innerHTML='';if(display){$('#login').classList.remove('hidden');$('#shell').classList.add('hidden');}}
function webBackupAvailable(){return state?.mode==='本机 · 订阅测试';}
function managementSettings(){const globalTools=!managementIdentity||departmentView==='global';return !admin?'':`<details class="management-settings"><summary aria-label="管理设置" title="管理设置"><svg class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m9.2 3-.7 2.3-2.3 1.3L3.9 6l-2 3.5 1.6 1.8v2.7l-1.6 1.7 2 3.5 2.3-.6 2.3 1.3.7 2.3h4l.7-2.3 2.3-1.3 2.3.6 2-3.5-1.6-1.7v-2.7l1.6-1.8-2-3.5-2.3.6-2.3-1.3-.7-2.3z"/><circle cx="11.2" cy="12.5" r="3"/></svg><span class="sidebar-tool-label">管理设置</span><svg class="sidebar-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m5 10 3-3 3 3"/></svg></summary><div class="management-menu">${button('download-platform-guide','下载平台文档','text-button')}${companyOverview()&&Array.isArray(state?.enabledPlatforms)?button('platform-access','平台接入','text-button'):''}${globalTools?button('pricing-settings','模型费率','text-button'):''}${companyOverview()&&state?.capabilities?.historyArchive?button('history-archive','历史数据迁移','text-button','body'):
state?.capabilities?.companyGlobalRecordingRetention?button('recording-retention-settings','公司正文保留上限','text-button'):
!managementIdentity&&state?.capabilities?.recordingHistory?button('recording-retention-settings','正文保留期','text-button'):''}${globalTools&&state?.capabilities?.platformBackups?button('platform-backups','平台配置备份','text-button'):globalTools&&webBackupAvailable()?button('backup','创建数据库备份','text-button'):''}${companyOverview()?button('quota-notice-template','额度提醒文案','text-button'):''}</div></details>`;}
async function openPlatformAccess(){
 if(!companyOverview())return;
 const epoch=authEpoch;
 modal('<h2>平台接入</h2><p role="status">正在读取平台设置…</p>');
 const version=dialogVersion;
 const current=()=>companyOverview()&&epoch===authEpoch&&version===dialogVersion&&dialogOpen();
 try{
  const settings=await api('/api/admin/platform-access');
  if(!current())return;
  const fields=settings.platforms.map(({id,name})=>`<label class="check-row"><input type="checkbox" name="platform" value="${esc(id)}" ${settings.enabled.includes(id)?'checked':''}>${esc(name)}</label>`).join('');
  formModal('平台接入','适用于公司和所有团队。关闭后隐藏平台入口、账号和模型目录，并暂停接收该平台的新请求。',fields,async(form,stillCurrent)=>{
   await api('/api/admin/platform-access','PATCH',{enabled:form.getAll('platform')});
   if(stillCurrent()){close();pageStateCache.clear();await refresh();}
  });
 }catch(error){if(current())$('#modal-content').innerHTML='<h2>平台接入</h2><p class="inline-error">'+esc(error.message)+'</p>';}
}
async function showPlatformBackups(create=false){
 const available=()=>companyManagement()&&departmentView==='global'&&state?.capabilities?.platformBackups===true;
 if(!available())return;
 if(!create)modal('<h2>平台配置备份</h2><p class="hint">正在读取…</p>');
 const version=dialogVersion,epoch=authEpoch,current=()=>available()&&dialogOpen()&&dialogVersion===version&&authEpoch===epoch;
 const path='/api/admin/platform-backups';
 try{
  if(create){
   const submit=$('#platform-backup-submit');if(!submit||submit.disabled)return;
   submit.disabled=true;submit.textContent='正在生成…';
   await api(path,'POST',{});
   if(current())toast('配置备份已生成');
  }
  const result=await api(path);
  if(!current())return;
  const rows=result.rows.map(row=>`<tr><td class="mono">${esc(row.id)}</td><td>${beijingDate(row.created)}</td><td>${fmt(row.bytes)}</td></tr>`).join('');
  const inventory=rows?'<div class="table-wrap"><table><thead><tr><th>备份标识</th><th>生成时间</th><th>字节数</th></tr></thead><tbody>'+rows+'</tbody></table></div>':'<p class="hint">暂无配置备份。</p>';
  $('#modal-content').innerHTML='<h2>平台配置备份</h2><p class="hint">加密保存在服务器，仅包含账号、员工、Key 与相关配置。恢复由运维执行。</p>'+inventory+
    '<div class="dialog-actions"><button type="button" class="primary" id="platform-backup-submit" data-action="platform-backup-create"'+(result.can_create?'':' disabled')+'>生成配置备份</button></div>';
 }catch(error){
  if(!current())return;
  if(create){
   const submit=$('#platform-backup-submit');if(submit){submit.disabled=false;submit.textContent='生成配置备份';}
   toast(error.message);
  }else $('#modal-content').innerHTML='<h2>平台配置备份</h2><p class="notice warn">'+esc(error.message)+'</p>';
 }
}
function showShell(){
  $('#login').classList.add('hidden');$('#shell').classList.remove('hidden');
  const context=$('#department-context');if(context)context.innerHTML=departmentSidebar();
  const peopleTab=document.querySelector('[data-tab="members"]');peopleTab?.classList?.toggle('hidden',companyOverview());
  const accountNav=document.querySelector('[data-tab="accounts"] [data-account-pool-label]');
  if(accountNav){accountNav.textContent=accountPoolLabel();accountNav.parentElement?.setAttribute('aria-label',accountPoolLabel());}
  const requestNav=document.querySelector('[data-tab="usage"] [data-request-nav-label]');
  if(requestNav)requestNav.textContent=companyOverview()?'请求明细':'使用数据';
  const tools=$('#admin-tools'),markup=managementSettings();
  if(tools){
    if(markup!==sidebarToolsMarkup){
      const opened=tools.querySelector?.('.management-settings')?.open,active=document.activeElement,hadFocus=tools.contains?.(active),action=active?.dataset?.action;
      tools.innerHTML=markup;sidebarToolsMarkup=markup;
      const menu=tools.querySelector?.('.management-settings');if(opened&&menu)menu.open=true;
      if(hadFocus&&admin){const target=action?tools.querySelector?.('[data-action="'+action+'"]'):null;(target||tools.querySelector?.('summary'))?.focus?.();}
    }
    tools.classList?.toggle('hidden',!admin);
  }
  const actions=$('#sidebar-actions');actions?.classList?.toggle('hidden',!admin);const refresh=$('#refresh');if(refresh)refresh.hidden=!admin;const logout=$('#logout');if(logout)logout.hidden=!admin;
}

function setTab(next){
 if(scopeTransitioning)return toast('正在切换团队，请稍候');
 if(admin&&managementIdentity?.business_available===false){render();return;}
  if(sending)return toast('请等待当前请求完成后再切换页面');
  if(companyOverview()&&next==='members')return;
  if(next==='history'&&!canReadSystemHistory())next='guide';
  if(next==='usage'&&companyOverview()){next='requests';recordView='requests';requestStatisticsTab='list';}
  else if(next==='usage')next=['sessions','requests'].includes(tab)?tab:'sessions';
  if(companyOverview()&&(next==='sessions'||next==='requests'&&recordView==='usage')){
    next='requests';recordView='requests';requestStatisticsTab='list';
  }
  if(next==='system')next=['history','playground'].includes(tab)?tab:'guide';
  departmentPage?.usageRead?.abort();stopAccountDetails();if(stateReadController){stateReadController.abort();refreshVersion++;foregroundRefreshVersion=0;foregroundRefreshScope='';}if(sessionsLoading){sessionsLoading=false;sessionsPage=state?.sessionsPagination?.page??1;sessionsPageSize=validPageSize(state?.sessionsPagination?.pageSize,sessionsPageSize);}const settings=$('.management-settings');if(settings)settings.open=false;historyController?.abort();historyVersion++;historyLoading=false;stopRecordingPage();stopTypeStatistics();stopPeople();cachePageState(state);if(dialogNeedsCleanup||dialogOpen())close();navigationVersion++;if(next==='guide'){next='playground';if(admin)connectionView='guide';}if(!admin&&next!=='playground'){toast('请先进入管理后台');return;}if(!admin)connectionView='test';stopRequestReads();requestsVersion++;requestsLoading=false;if(next==='requests'&&recordView==='recordings')resetRecordingPage();tab=next;syncPageReadFeedback();const candidateState=pageStateCache.get(targetStateView()),cachedState=candidateState&&JSON.stringify(candidateState.usageWindow)===JSON.stringify(state?.usageWindow)?candidateState:null;if(cachedState)state=cachedState;reconcilePageReadDependencies();preservePageWhileReading();if(tab==='sessions'&&state?.capabilities?.sessionFilters){if(sessionsConfirmedSnapshot&&!sessionSnapshotExpired()){state={...state,sessions:sessionsConfirmedSnapshot.sessions,sessionsPagination:sessionsConfirmedSnapshot.pagination};sessionsPage=JSON.stringify(sessionsFilters)===JSON.stringify(sessionsConfirmedFilters)?sessionsConfirmedSnapshot.pagination?.page??1:1;sessionsPageSize=validPageSize(sessionsConfirmedSnapshot.pagination?.pageSize,sessionsPageSize);}else if(sessionSnapshotExpired())sessionsPage=1;sessionsLoading=true;}render();const refreshingState=admin&&(stateNeedsPageData()||!!cachedState&&['overview','accounts'].includes(tab)||tab==='sessions'&&state?.capabilities?.sessionFilters);if(refreshingState)void refresh(true,'',{preserveRequestsPage:true});if(tab==='history')void loadHistory();if(pagedPeople()&&tab==='members'&&!refreshingState)void loadMembers();if(pagedPeople()&&tab==='requests'&&recordView==='usage'&&!refreshingState)void loadKeyUsage();if(tab==='requests'&&recordView==='requests'&&!refreshingState)void loadRequests('',{preservePage:true});if(tab==='accounts'&&state?.capabilities?.accountPackages)void loadPackageCatalog();if(state?.capabilities?.typeStatistics&&['overview','requests'].includes(tab)&&!(tab==='requests'&&recordView==='recordings')){void loadTypeCatalog();if(typeStatisticsScope())void loadTypeStatistics();}
}
function memberParams({paging=true}={}){const params=new URLSearchParams();if(memberFilters.q)params.set('q',memberFilters.q);if(memberFilters.typeId)params.set('type_id',memberFilters.typeId);if(memberFilters.status)params.set('status',memberFilters.status);if(paging){params.set('page',memberFilters.page);params.set('page_size',memberFilters.pageSize);}return params;}
function clearMemberSelection(){if(memberSelection.size){memberSelection.clear();toast('筛选已变化，已清空选择');}}
function markMembersLoading(){$('#content').setAttribute?.('aria-busy','true');regionBusy('members-results',true);for(const node of document.querySelectorAll('#content [data-action^="members-"],#content [data-action="member-detail"]'))node.disabled=true;}
function bindMemberFilters(){
  $('#content').setAttribute?.('aria-busy',String(membersLoading));
  const change=()=>{clearMemberSelection();memberFilters.page=1;membersLoading=true;markMembersLoading();membersController?.abort();membersUsageController?.abort();membersVersion++;};
  $('#members-search').oninput=event=>{memberFilters.q=event.target.value;change();clearTimeout(memberSearchTimer);memberSearchTimer=setTimeout(()=>void loadMembers(),300);};
  for(const [selector,field] of [['#members-type','typeId'],['#members-status','status']])$(selector).onchange=event=>{memberFilters[field]=event.target.value;change();void loadMembers();};
  $('#members-page-size').onchange=event=>{memberFilters.pageSize=Number(event.target.value);memberFilters.page=1;void loadMembers();};
}
function memberTableProfile(){return state?.capabilities?.memberListUsageTable===true?'table':'list';}
function memberUsageParams(params){const query=new URLSearchParams(params);query.set('usage_profile',memberTableProfile());return query;}
function memberReadScope(data,params){const scope=new URLSearchParams(params);scope.set('page',data.pagination.page);scope.set('page_size',data.pagination.pageSize);return scope.toString();}
function retainMemberListUsage(metadata,previous){
  const oldRows=new Map(previous.rows.map(row=>[row.id,row]));
  const day=at=>new Date(at).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
  return metadata.rows.map(row=>{
    const old=oldRows.get(row.id);
    if(!old||!old.standard||((previous.usageError||previous.usagePending)&&!old.retainedUsageAt))return row;
    const observed=old.retainedUsageAt??previous.observedAt;
    if(!Number.isSafeInteger(observed)||day(observed)!==day(metadata.observedAt??Date.now()))return row;
    if(JSON.stringify(previous.usageWindow)!==JSON.stringify(metadata.usageWindow))return row;
    const sameLimits=JSON.stringify(old.usage_limits)===JSON.stringify(row.usage_limits);
    const result={...row,standard:old.standard,reference_usage:old.reference_usage,last_seen:old.last_seen,retainedUsageAt:observed};
    if(sameLimits&&Array.isArray(old.limit_usage))result.limit_usage=old.limit_usage;
    return result;
  });
}
async function loadMembers(initialList=null){
  if(!admin||!pagedPeople()||tab!=='members')return null;membersController?.abort();membersUsageController?.abort();const controller=new AbortController(),version=++membersVersion,epoch=authEpoch,params=memberParams(),fullParams=params.toString(),metadataView=!!state?.capabilities?.memberListMetadata,previous=membersData,canRetain=!!(metadataView&&previous&&memberDataScopes.get(previous)===fullParams);membersRefreshStale=false;if(metadataView)params.set('view','list');else params.set('usage_profile',memberTableProfile());membersController=controller;membersLoading=true;markMembersLoading();
  // Start independent usage work before metadata arrives; settled results avoid unhandled rejections.
  const usageController=metadataView?new AbortController():null;const usage=metadataView?{controller:usageController,result:api('/api/admin/members?'+memberUsageParams(fullParams),'GET',undefined,'',usageController.signal).then(data=>({data}),error=>({error}))}:null;if(usage)membersUsageController=usageController;
  const preloaded=initialList&&metadataView&&initialList.query===params.toString()&&initialList.department===departmentView&&initialList.navigation===navigationVersion;
  if(preloaded)controller.signal.addEventListener('abort',()=>initialList.controller.abort(),{once:true});
  try{const result=preloaded?await initialList.result:null;if(result?.error)throw result.error;const data=preloaded?result.data:await api('/api/admin/members?'+params,'GET',undefined,'',controller.signal);if(!admin||epoch!==authEpoch||version!==membersVersion||tab!=='members')return null;if(!Array.isArray(data.rows)||!data.pagination)throw Error('员工列表响应无效');pageReadSucceeded('members');const knownLimits=new Map((membersData?.rows||[]).map(row=>[row.id,row]));data.rows=data.rows.map(row=>{const known=knownLimits.get(row.id);return Number(known?.usage_limits?.version??0)>Number(row.usage_limits?.version??0)?{...row,usage_limits:known.usage_limits,limit_usage:[],defaults_version:Math.max(Number(row.defaults_version??0),Number(known.defaults_version??0)),configuration_source:{...row.configuration_source,limits:known.configuration_source?.limits}}:row;});if(canRetain&&data.usagePending&&memberReadScope(data,fullParams)===memberDataScopes.get(previous)){data.rows=retainMemberListUsage(data,previous);memberDataScopes.set(data,memberReadScope(data,fullParams));membersData=data;render();const refreshed=await loadMembersUsage(data,fullParams,epoch,usage,{data,version});if(admin&&epoch===authEpoch&&version===membersVersion&&tab==='members'&&refreshed===false)membersRefreshStale=true;return refreshed??null;}memberDataScopes.set(data,memberReadScope(data,fullParams));membersData=data;memberFilters.page=data.pagination.page;if(!data.usagePending&&!data.usageError){usageController?.abort();if(membersUsageController===usageController)membersUsageController=null;retirePageReadSource('member-usage');}if(data.usagePending)void loadMembersUsage(data,fullParams,epoch,usage);return true;}
  catch(error){if(error?.name==='AbortError')return null;controller.abort();usageController?.abort();if(admin&&epoch===authEpoch&&version===membersVersion&&tab==='members'){membersData=previous;membersRefreshStale=!!previous;failPageRead(error,'members');return false;}return null;}
  finally{if(version===membersVersion){membersLoading=false;if(admin&&epoch===authEpoch&&tab==='members')render();}}
}
async function loadMembersUsage(metadata,params,epoch,prefetched=null,retained=null){
  if(!prefetched)membersUsageController?.abort();const controller=prefetched?.controller||new AbortController();membersUsageController=controller;
  const current=()=>admin&&epoch===authEpoch&&tab==='members'&&membersData===(retained?.data||metadata)&&(!retained||retained.version===membersVersion)&&!controller.signal.aborted;
  try{const result=prefetched?await prefetched.result:{data:await api('/api/admin/members?'+memberUsageParams(params),'GET',undefined,'',controller.signal)};if(!current())return null;if(result.error)throw result.error;const data=result.data;if(!Array.isArray(data.rows)||!data.pagination||data.usagePending)throw Error('员工统计响应无效');const earlier=Number.isFinite(metadata.observedAt)&&Number.isFinite(data.observedAt)&&data.observedAt<=metadata.observedAt;
    if(earlier&&(data.pagination.page!==metadata.pagination.page||data.pagination.total!==metadata.pagination.total||data.rows.length!==metadata.rows.length||data.rows.some((row,index)=>row.id!==metadata.rows[index].id)))throw Error('员工列表已变化，请重试用量统计');
    const fresh=new Map(metadata.rows.map(row=>[row.id,row]));data.rows=data.rows.map(row=>{const meta=fresh.get(row.id);if(!meta)return row;const older=['access_version','usage_type_version','defaults_version','device_policy_version'].some(key=>Number(meta[key]??0)>Number(row[key]??0))||Number(meta.usage_limits?.version??0)>Number(row.usage_limits?.version??0);if(!older&&!earlier)return row;const configuration=Object.fromEntries(Object.entries(meta).filter(([key])=>!['standard','standard_12h','last_seen','ips','used_devices','unverified_requests','limit_usage'].includes(key)));return {...row,...configuration,limit_usage:JSON.stringify(meta.usage_limits)===JSON.stringify(row.usage_limits)?row.limit_usage:[]};});data.observedAt??=Date.now();memberDataScopes.set(data,memberReadScope(data,params));membersData=data;memberFilters.page=data.pagination.page;pageReadSucceeded('member-usage');if(!retained)render();return true;}
  catch(error){if(current()){membersData={...metadata,usagePending:false,usageError:true};memberDataScopes.set(membersData,memberReadScope(metadata,params));render();failPageRead(error,'member-usage');return false;}return null;}
  finally{if(membersUsageController===controller)membersUsageController=null;}
}
function positionMemberBulkMenu(menu){
 if(!menu?.open)return;const options=menu.querySelector('.member-bulk-options');if(!options)return;
 const anchor=menu.getBoundingClientRect();options.style.left=Math.max(12,Math.min(anchor.left,window.innerWidth-options.offsetWidth-12))+'px';options.style.top=Math.max(12,Math.min(anchor.bottom+8,window.innerHeight-options.offsetHeight-12))+'px';
}
document.addEventListener('toggle',event=>{if(event.target.matches?.('.member-bulk-menu'))positionMemberBulkMenu(event.target);},true);
document.addEventListener('scroll',event=>{if(event.target.matches?.('.member-controls'))positionMemberBulkMenu(document.querySelector('.member-bulk-menu[open]'));},true);
window.addEventListener?.('resize',()=>positionMemberBulkMenu(document.querySelector('.member-bulk-menu[open]')));
function codexSetupActions(){return platformEnabled('openai')?button('download-codex-setup','下载脚本','secondary','bat'):'';}
function memberManagementActions(){return `<div class="actions member-management-actions">${state.capabilities?.memberTypes?button('member-types','使用类型管理','secondary')+button('member-batch-history','配置记录','secondary'):''}${button('create-member','＋ 创建员工 Key','primary')}</div>`;}
function memberLimitSummary(row,data){
 if(!row.usage_limits?.enabled)return '未开启限额'+(row.next_weekly_reset_at?`<small>个人周期到期 ${esc(beijingDate(row.next_weekly_reset_at))}（北京时间）</small>`:'');
 const usage=Array.isArray(row.limit_usage)?row.limit_usage:[];
 if(!usage.length)return (row.usage_limits.rules||[]).map(rule=>`<small>${esc(memberLimitRuleLabel(rule))} · ${esc(memberLimitWindowLabel(rule.hours))}<br>上限 ${referenceMoney(Number(rule.limit_usd))}／${data?.usagePending?'剩余额度加载中':'剩余额度获取失败'}</small>`).join('');
 const note=data?.usageError||membersRefreshStale?'更新失败，保留上次结果':data?.usagePending||membersLoading?'更新中':'';
 return usage.map(rule=>{
   const remaining=rule.remaining_usd==null||!Number.isFinite(Number(rule.remaining_usd))?'剩余额度获取失败':
     `<strong class="${rule.exceeded?'member-limit-exhausted':''}">${referenceMoney(Number(rule.remaining_usd))}</strong> / ${referenceMoney(Number(rule.limit_usd))}`;
   const label=rule.scope==='employee'?(rule.hours===168?'个人 7 天':'每日'):`${memberLimitRuleLabel(rule)} · ${rule.hours===168?'个人 7 天':'每日'}`;
   const detail=[rule.next_reset_at?`下次重置 ${beijingDate(rule.next_reset_at)}（北京时间）`:'',
     Number(rule.unresolved)>0?`${fmt(rule.unresolved)}条未计价`:'',note].filter(Boolean).join(' · ');
   return `<div class="member-limit-value"><span>${esc(label)}</span> ${remaining}</div>${detail?`<small>${esc(detail)}</small>`:''}`;
 }).join('');
}
function canResetMemberReferenceUsage(){
 return state?.capabilities?.memberReferenceUsageReset===true&&pagedPeople();
}
function memberUsageSummary(row,data){
 const usage=row.reference_usage??row.standard;
 const summary=referenceTotal(usage)+(usage?.estimated?'':coverageMarkup(usage));
 if(data?.usagePending||data?.usageError){
  if(!row.retainedUsageAt)return data.usageError?'未加载':'—';
  return summary+'<small>上次读取 '+esc(beijingDate(row.retainedUsageAt))+'</small>';
 }
 return summary;
}
function memberReferenceCell(row,data,guarded){
 const summary=memberUsageSummary(row,data);
 const eligible=row.usage_limits?.enabled&&row.limit_usage?.some(rule=>rule.hours===168&&rule.next_reset_at);
 if(!canResetMemberReferenceUsage()||!eligible)return summary;
 return `<div class="member-reference-actions"><div>${summary}</div>${button('member-reference-reset','重置 7 天限额','table-button',row.id,guarded||data?.usagePending||data?.usageError)}</div>`;
}
function memberAccessBadge(member,keys,total=keys?.length??member.key_count){
  const off=label=>`<span class="badge off">${label}</span>`;
  if(!member.enabled)return off('员工已停用');
  if(total===0)return off('暂无 Key');
  let enabled=member.enabled_keys,active=member.active_keys;
  if(active==null&&keys?.length===total){
    const enabledKeys=keys.filter(key=>key.enabled);
    enabled=enabledKeys.length;
    active=enabledKeys.filter(key=>key.expires==null||key.expires>Date.now()).length;
  }
  if(enabled===0)return off('全部 Key 已停用');
  if(active===0)return off('启用的 Key 已过期');
  return '<span class="badge">已启用</span>';
}
function memberKeyExpiration(row){
 if(row.key_count===0)return '无 Key';const value=row.key_expiration;if(!value)return '<span class="muted">未加载</span>';
 const expiryDate=t=>new Date(t).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});const notes=[];if(value.expired)notes.push('已过期 '+fmt(value.expired)+' 个');if(value.permanent)notes.push('永久 '+fmt(value.permanent)+' 个');
 if(Number.isFinite(value.next))return `${expiryDate(value.next)}${row.key_count>1?'<small>最近到期'+(notes.length?' · '+notes.join(' · '):'')+'</small>':''}`;
 if(value.permanent)return row.key_count===value.permanent?(row.key_count===1?'永久':'全部永久'):`永久 ${fmt(value.permanent)} 个${value.expired?'<small>已过期 '+fmt(value.expired)+' 个</small>':''}`;
 if(Number.isFinite(value.last_expired))return `${expiryDate(value.last_expired)}<small>${row.key_count>1?'最后到期 · 全部已过期':'已过期'}</small>`;
 return '<span class="muted">未加载</span>';
}
function canRenewTeamKeys(){
 if(!admin||tab!=='members'||!pagedPeople()||!state?.capabilities?.memberActions||!departmentView||departmentView==='global')return false;
 return managementIdentity?.role==='super_admin'||managementIdentity?.role==='department_admin'&&departmentView===managementIdentity.department_id;
}
function pagedMembersSection(){
  const rowGuarded=membersLoading||membersRefreshStale,data=membersData,rows=data?.rows||[],pagination=data?.pagination,types=data?.types||[];
  const filters=`<div class="toolbar member-filters"><input id="members-search" maxlength="100" value="${esc(memberFilters.q)}" placeholder="搜索员工名称" aria-label="搜索员工名称"><select id="members-type" aria-label="使用类型"><option value="">全部类型</option><option value="unclassified" ${memberFilters.typeId==='unclassified'?'selected':''}>未分类</option>${types.map(type=>`<option value="${esc(type.id)}" ${memberFilters.typeId===type.id?'selected':''}>${esc(typeOptionLabel(type))}</option>`).join('')}</select><select id="members-status" aria-label="员工总开关"><option value="">员工总开关：全部</option><option value="enabled" ${memberFilters.status==='enabled'?'selected':''}>员工总开关已开启</option><option value="disabled" ${memberFilters.status==='disabled'?'selected':''}>员工总开关已关闭</option></select></div>`;
  const selection=`<div class="toolbar member-bulk-bar"><details class="member-bulk-menu"><summary>批量操作${memberSelection.size?`（${fmt(memberSelection.size)} 人）`:''}</summary><div class="member-bulk-options">${button('members-select-page','选择／取消本页','secondary','',rowGuarded||!rows.length)}${button('members-select-all','选择全部筛选结果 '+fmt(pagination?.total||0)+' 人','secondary','',rowGuarded||!pagination?.total)}${button('members-clear-selection','清空选择','text-button','',!memberSelection.size)}${button('members-configure-selected','配置已选员工','secondary','',rowGuarded||!memberSelection.size)}${state?.capabilities?.memberActions?button('members-access-disable','停用已选员工','text-button danger','',rowGuarded||!memberSelection.size)+button('members-access-enable','恢复已选员工','text-button','',rowGuarded||!memberSelection.size):''}${canRenewTeamKeys()?button('members-renew-keys','批量续期key','text-button','',rowGuarded||!memberSelection.size):''}${canResetMemberReferenceUsage()&&state?.capabilities?.memberActions?button('members-reset-weekly-limits','批量重置','text-button','',rowGuarded||!memberSelection.size):''}${memberFilters.typeId&&memberFilters.typeId!=='unclassified'?button('members-configure-type','配置此类型全部员工','secondary','',rowGuarded):''}</div></details>${state?.capabilities?.memberActions?button('access-history','访问操作记录','secondary'):''}</div>`;
  const table=rows.length?`<div class="table-wrap"><table><thead><tr><th>选择</th><th>员工／使用类型</th><th>Key 数量</th><th>Key 到期时间</th><th>共享限额与剩余</th><th>滚动7天参考用量（USD）</th><th>状态／最近使用</th><th>管理</th></tr></thead><tbody>${rows.map(row=>`<tr><td><input type="checkbox" data-action="members-toggle-select" data-id="${esc(row.id)}" aria-label="选择${esc(row.name)}" ${memberSelection.has(row.id)?'checked':''} ${rowGuarded?'disabled':''}></td><td><strong>${esc(row.name)}</strong><small>${row.usage_type_code?esc(row.usage_type_code+' · '+row.usage_type_name):'未分类'}</small></td><td>${fmt(row.key_count)} 个</td><td>${memberKeyExpiration(row)}</td><td>${memberLimitSummary(row,data)}</td><td aria-busy="${!!data?.usagePending}">${memberReferenceCell(row,data,rowGuarded)}</td><td>${memberAccessBadge(row)}<small>${row.retainedUsageAt||(!data?.usagePending&&!data?.usageError)?date(row.last_seen):data?.usageError?'未加载':'—'}</small></td><td>${button('member-detail','管理','table-button',row.id,membersLoading)}</td></tr>`).join('')}</tbody></table></div>`:data?empty('没有符合条件的员工'):'';
  return `<div class="page-toolbar member-controls">${filters}${selection}${memberManagementActions()}</div>`+panel('员工列表',loadingRegion(table+(pagination?`<div class="pager">${button('members-page','上一页','secondary',pagination.page-1,membersLoading||pagination.page<=1)}<span>第 ${pagination.page}／${pagination.totalPages} 页 · 共 ${fmt(pagination.total)} 人</span>${button('members-page','下一页','secondary',pagination.page+1,membersLoading||pagination.page>=pagination.totalPages)}<select id="members-page-size" aria-label="每页员工数">${PAGE_SIZES.map(size=>`<option value="${size}" ${memberFilters.pageSize===size?'selected':''}>${size}人／页</option>`).join('')}</select></div>`:'<select id="members-page-size" aria-label="每页员工数"><option>20</option></select>'),membersLoading,'正在读取员工列表…','members-results'));
}
async function selectFilteredMembers(){
  if(membersLoading)return;membersController?.abort();const controller=new AbortController(),epoch=authEpoch,version=++membersVersion,filters=memberParams({paging:false}).toString();membersController=controller;membersLoading=true;markMembersLoading();try{const result=await api('/api/admin/members/selection'+(filters?'?'+filters:''),'GET',undefined,'',controller.signal);if(!admin||epoch!==authEpoch||version!==membersVersion||tab!=='members')return;memberSelection=new Map(result.members.map(row=>[row.id,row]));}catch(error){if(epoch===authEpoch&&version===membersVersion)toast(error.message);}finally{if(epoch===authEpoch&&version===membersVersion){membersLoading=false;if(tab==='members')render();}}
}
async function loadKeyUsage(automatic=false){
  if(!admin||!pagedPeople()||tab!=='requests'||recordView!=='usage')return null;
  const scope=tab+':'+(tab==='requests'?requestFilter:'');if(keyUsageData&&!keyUsageDataScope)keyUsageDataScope=keyUsageScope;if(scope!==keyUsageScope){keyUsagePage=1;keyUsageScope=scope;}keyUsageController?.abort();const controller=new AbortController(),version=++keyUsageVersion,epoch=authEpoch;keyUsageController=controller;keyUsageLoading=!automatic;regionBusy('key-usage-results',!automatic);
  try{const params=new URLSearchParams({page:keyUsagePage,page_size:keyUsagePageSize});if(tab==='requests'&&requestFilter)params.set('q',requestFilter);if(state?.capabilities?.keyUsageTable)params.set('usage_profile','table');const data=await api('/api/admin/keys?'+params,'GET',undefined,'',controller.signal);if(!admin||epoch!==authEpoch||version!==keyUsageVersion||keyUsageScope!==scope)return null;keyUsageData=data;keyUsageDataScope=scope;keyUsagePage=data.pagination.page;keyUsageLoading=false;pageReadSucceeded('key-usage');render();return true;}catch(error){if(epoch===authEpoch&&version===keyUsageVersion){keyUsageLoading=false;if(controller.signal.aborted||error?.name==='AbortError')return null;failPageRead(error,'key-usage');if(!automatic)render();return false;}return null;}finally{if(version===keyUsageVersion){keyUsageLoading=false;regionBusy('key-usage-results',keyUsageLoading);}}
}
function keyUsagePager(){const page=keyUsageScope===tab+':'+(tab==='requests'?requestFilter:'')?keyUsageData?.pagination:null;return page?`<div class="pager">${button('key-usage-page','上一页','secondary',page.page-1,page.page<=1)}<span>第 ${page.page}／${page.totalPages} 页 · 共 ${fmt(page.total)} 个 Key</span>${button('key-usage-page','下一页','secondary',page.page+1,page.page>=page.totalPages)}${pageSizeControl('key-usage',keyUsagePageSize)}</div>`:'';}
function memberKeysPager(identifier){const page=memberDetailData?.pagination;return page?`<div class="pager">${button('member-key-page','上一页','secondary',identifier+':'+(page.page-1),page.page<=1)}<span>Key 第 ${page.page}／${page.totalPages} 页 · 共 ${fmt(page.total)} 个</span>${button('member-key-page','下一页','secondary',identifier+':'+(page.page+1),page.page>=page.totalPages)}${pageSizeControl('member-keys',dialogPageSize('member-keys'))}</div>`:'';}
async function memberDetail(identifier,page=1,{configureModels=false}={}){
  if(memberDetailData?.member?.id!==identifier)keyRenewalSelection.clear();if(!pagedPeople())return configureModels?openMemberModelConfiguration(identifier):renderMemberDetail(identifier);if(membersLoading&&tab==='members')return;
  modal('<h2>员工详情</h2><p>正在按需读取员工与此页Key…</p>');const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};memberDetailView=view;
  const params=new URLSearchParams({page,page_size:dialogPageSize('member-keys')});
  if(state.capabilities?.memberConfigView)params.set('view','configuration');
  try{const data=await api('/api/admin/members/'+identifier+'/keys?'+params,'GET',undefined,'',view.controller.signal);if(!typeCurrent(view)||memberDetailView!==view)return;memberDetailData=data;if(configureModels)return openMemberModelConfiguration(identifier);renderMemberDetail(identifier);}catch(error){if(typeCurrent(view)&&memberDetailView===view)$('#modal-content').innerHTML=`<h2>无法读取员工</h2><p>${esc(error.message)}</p><div class="dialog-actions">${button('member-detail','重试','secondary',identifier)}${button('close','关闭','primary')}</div>`;}
}

async function openPagedFixedSession(accountId,q='',page=1){
  const account=state.accounts.find(row=>row.id===accountId);if(!apiAccount(account))return;modal('<h2>选择所属员工</h2><p>正在读取可用员工…</p>');const loading={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};typeController=loading.controller;
  try{const result=await api('/api/admin/members?'+new URLSearchParams({status:'enabled',q,page,page_size:dialogPageSize('fixed-members')}),'GET',undefined,'',loading.controller.signal);if(!typeCurrent(loading))return;let view;
    formModal('创建API固定会话','选择员工，使用其现有 Key。',`<p>上游：${esc(account.name)}</p><label>搜索员工<input id="fixed-member-search" maxlength="100" value="${esc(q)}"></label>${button('fixed-member-search','搜索','secondary')}<label>所属员工<select name="member_id" required><option value="">请选择员工</option>${result.rows.filter(member=>!member.removed_at).map(member=>`<option value="${esc(member.id)}">${esc(member.name)}</option>`).join('')}</select></label><div class="pager">${button('fixed-member-page','上一页','secondary',result.pagination.page-1,result.pagination.page<=1)}<span>第 ${result.pagination.page}／${result.pagination.totalPages} 页</span>${button('fixed-member-page','下一页','secondary',result.pagination.page+1,result.pagination.page>=result.pagination.totalPages)}${pageSizeControl('fixed-members',dialogPageSize('fixed-members'))}</div>`,async form=>{
      if(!typeCurrent(view)||view.busy)return;const memberId=form.get('member_id');if(!result.rows.some(member=>member.id===memberId&&!member.removed_at))throw Error('请选择本页员工');view.busy=true;try{const response=await api('/api/admin/sessions','POST',{member_id:memberId,account_id:accountId},'',view.controller.signal);if(!typeCurrent(view))return;close();modal(`<h2>API固定会话已创建</h2><p>使用所选员工Key，在已配置Harbor的客户端终端运行以下命令。</p><pre class="code">${esc(fixedSessionCommand(response.session_id))}</pre><p class="hint">固定标识不替代员工Key；每个进程使用一个专用对话，完整上下文仍由客户端管理。</p><div class="dialog-actions">${button('close','完成','primary')}</div>`,true);}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
    });view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false,accountId,q,page:result.pagination.page};fixedMemberChoice=view;typeController=view.controller;
  }catch(error){if(typeCurrent(loading))$('#modal-content').innerHTML=`<h2>员工未能载入</h2><p>${esc(error.message)}</p><div class="dialog-actions">${button('create-fixed-session','重试','secondary',accountId)}${button('close','关闭','primary')}</div>`;}
}

async function openSubscriptionOwner(accountId,q='',page=1){
 const account=state?.accounts.find(row=>row.id===accountId);
 if(!account||companyOverview()||account.kind!=='codex'||account.auth_mode!=='subscription'||companyPoolRow(account))return;
 modal('<h2>订阅使用范围</h2>'+loadingRegion('',true,'正在读取使用范围…'),true);
 const loading={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};
 typeController=loading.controller;
 const path='/api/admin/accounts/'+encodeURIComponent(accountId)+'/subscription-owner';
 const cancel={cancelAction:'manage-account',cancelId:accountId,cancelLabel:'返回'};
 try{
  const [current,result]=await Promise.all([
   api(path,'GET',undefined,'',loading.controller.signal),
   api('/api/admin/members?'+new URLSearchParams({status:'enabled',q,page,page_size:dialogPageSize('fixed-members')}),'GET',undefined,'',loading.controller.signal)
  ]);
  if(!typeCurrent(loading))return;
  const rows=result.rows.filter(member=>!member.removed_at),pagination=result.pagination;
  if(current.member_id&&!rows.some(member=>member.id===current.member_id))
   rows.unshift({id:current.member_id,name:current.member_name??'原员工不可用'});
  let view;
  formModal('订阅使用范围','',
   `<label>搜索员工<input id="fixed-member-search" maxlength="100" value="${esc(q)}"></label>${button('fixed-member-search','搜索','secondary')}
    <label>允许使用<select name="member_id"><option value="">团队共享</option>${rows.map(member=>`<option value="${esc(member.id)}" ${member.id===current.member_id?'selected':''}>${esc(member.name)}</option>`).join('')}</select></label>
    <div class="pager">${button('fixed-member-page','上一页','secondary',pagination.page-1,pagination.page<=1)}<span>第 ${pagination.page}／${pagination.totalPages} 页</span>${button('fixed-member-page','下一页','secondary',pagination.page+1,pagination.page>=pagination.totalPages)}${pageSizeControl('fixed-members',dialogPageSize('fixed-members'))}</div>`,
   async (form,formCurrent)=>{
    view.busy=true;
    try{
     const memberId=form.get('member_id')||null;
     if(memberId!==current.member_id)
      await api(path,'PATCH',{member_id:memberId,expected_member_id:current.member_id},'',view.controller.signal);
     if(formCurrent()){openAccountManagement(accountId);toast('订阅使用范围已保存');}
    }finally{view.busy=false;}
   },cancel);
  view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false,accountId,q,load:openSubscriptionOwner};
  fixedMemberChoice=view;typeController=view.controller;
 }catch(error){
  if(typeCurrent(loading))$('#modal-content').innerHTML=`<h2>订阅使用范围</h2><p class="notice warn">${esc(error.message)}</p><div class="actions">${button('subscription-owner','重试','primary',accountId)}${button('manage-account','返回','secondary',accountId)}</div>`;
 }
}

function memberTable(rows){return rows.length?`<div class="table-wrap"><table><thead><tr><th>员工 / Key及有效期</th><th>设备</th><th>最近使用</th><th>状态</th><th>管理</th></tr></thead><tbody>${rows.map(m=>`<tr><td class="member-identity"><div class="member-cell"><span class="avatar">${esc(m.name.slice(0,1))}</span><strong>${esc(m.name)}</strong></div>${m.usage_type_code?`<small>${esc(m.usage_type_code)} · ${esc(m.usage_type_name)}</small>`:state?.capabilities?.memberTypes?'<small>未分类</small>':''}<div class="member-keys">${(state.keys||[]).filter(k=>k.member_id===m.id).map(k=>`<div class="member-key"><div class="mono">${keyDisplay(k)}</div><small>${k.expires?'到期：'+beijingDate(k.expires)+'（北京时间）':'永久有效'} · ${!k.enabled?'已停用':!m.enabled?'员工已停用':k.expires&&k.expires<=Date.now()?'已过期':'可用'}</small></div>`).join('')||'<small>暂无 Key</small>'}</div></td><td>${esc(deviceSummary(m))}</td><td>${date(m.last_seen)}</td><td>${memberAccessBadge(m,state.keys.filter(k=>k.member_id===m.id))}</td><td>${button('member-detail','管理','table-button',m.id)}</td></tr>`).join('')}</tbody></table></div>`:empty('还没有员工。创建第一个 Key，开始使用。');}
function requestIdentity(r){
  const recorded=value=>typeof value==='string'&&value.trim().length<=200&&!/[\x00-\x1f\x7f]/.test(value)?value.trim():'';
  const deviceId=recorded(r.device_id),sessionId=recorded(r.session_id),agent=recorded(r.agent);
  const deviceName=recorded(r.device_name);
  const clientDevice=!deviceId&&r.device_auth_state==='compatible_unverified'&&/^Harbor 客户端 ([a-f0-9]{32})$/.exec(deviceName);
  return {member:r.member_name||'未记录员工',account:r.account_name||(r.account_id?'账号名称未记录':'未记录账号'),model:r.model||'未记录模型',
    deviceId,sessionId,clientDevice:clientDevice?clientDevice[1]:'',deviceName:deviceName||'设备名称未记录',deviceSummary:deviceId?[deviceName,r.device_system].filter(Boolean).join(' · '):clientDevice?[r.device_system,'客户端上报'].filter(Boolean).join(' · '):'',
    system:r.device_system||'系统未记录',generation:r.device_generation??'未记录',
    key:r.key_prefix?r.key_prefix+'…'+(r.key_removed_at?'（已删除）':''):'未记录 Key',agent:agent||'未记录客户端'};
}
function requestPreview(row){
  if(!row.input_preview_state)return '';
  const text=typeof row.input_preview==='string'?row.input_preview:'',label=({unavailable:'无输入摘要',expired:'摘要已过期',unreadable:'摘要暂不可读'})[row.input_preview_state];
  return text?`<small class="request-input-preview" title="${esc(text)}">${esc(text)}</small>${row.input_preview_state==='uncertain'?'<small>本轮识别不确定</small>':''}`:`<small>${esc(label||'无输入摘要')}</small>`;
}
function estimateMoney(e){
 return e.low_exact===e.high_exact?referenceMoney(e.low_exact):referenceMoney(e.low_exact)+' – '+referenceMoney(e.high_exact);
}
function requestTable(rows){return rows.length?`<div class="table-wrap"><table><thead><tr><th>时间 / 员工</th><th>账号 / 模型</th><th>参考消耗（USD）</th><th>设备 / 会话</th><th>总耗时 / 当前阶段</th><th>状态 / 详情</th></tr></thead><tbody>${rows.map(r=>{const identity=requestIdentity(r);return `<tr><td>${date(r.started)}<small>${esc(identity.member)}</small>${requestPreview(r)}</td><td>${esc(identity.account)}<small>${esc(identity.model)}</small></td><td>${r.estimatedPrice?'预估 '+estimateMoney(r.estimatedPrice):referenceTotal(r.standard)}<small>输入 ${referenceMoney(r.standard?.input)} / 输出 ${referenceMoney(r.standard?.output)}</small><small>${r.standard?.adjustment?'人工核对 '+referenceMoney(r.standard.adjustment):'其中缓存 '+referenceMoney(r.standard?.cached)} · ${esc(referenceState(r.standard?.state,r.estimatedPrice))}</small></td><td>${identity.deviceId?'设备：'+esc(identity.deviceId):identity.clientDevice?'客户端：'+esc(identity.clientDevice):'未提供设备标识'}${identity.deviceSummary?`<small>${esc(identity.deviceSummary)}</small>`:''}${identity.sessionId?`<small>会话：${esc(identity.sessionId)}</small>`:''}${identity.deviceId?button('requests-device','按此设备筛选','table-button',identity.deviceId):''}</td><td>${((Math.max(0,(r.ended||Date.now())-r.started))/1000).toFixed(2)}s<small>${esc(phaseLabels[r.phase]||'旧记录未记录阶段')}${!r.ended&&r.phase_at?' · '+(Math.max(0,Date.now()-r.phase_at)/1000).toFixed(2)+'s':''}</small></td><td>${button('request-detail',badge(r.business_status??r.status),'table-button',r.id)}${r.business_status&&r.status==='reconciled'?'<small>费用已人工核对</small>':''}${r.recording_state?`<small>${r.recording_state==='partial'?'正文采集：':''}${esc(recordingStates[r.recording_state]||'采集状态未知')}</small>`:''}</td></tr>`;}).join('')}</tbody></table></div>`:empty('暂无请求记录。测试一次请求后，数据会显示在这里。');}
function usageRows(){if(pagedPeople())return keyUsageScope===tab+':'+(tab==='requests'?requestFilter:'')?keyUsageData?.rows||[]:[];return (state.keys||[]).map(k=>({...k,member_name:state.members.find(m=>m.id===k.member_id)?.name||'已移除员工',member_enabled:state.members.find(m=>m.id===k.member_id)?.enabled}));}
function keyDisplay(k){if(k.credentials_deferred)return `<span>${esc(k.prefix)}…</span>${button('member-detail','查看凭据','table-button',k.member_id)}`;return k.full_key?`<span class="key-value">${esc(k.full_key)}</span>${button('copy-key','复制','table-button',k.id)}`:`<span>${esc(k.prefix)}…</span><small>旧 Key 未存全文，下次成功调用后补全</small>`;}
function employeeKeyClipboard(secret,policy){
 const models=policy.allowed_models,limits=policy.usage_limits;
 if(models!==null&&(!Array.isArray(models)||models.some(model=>typeof model!=='string'))||!limits||typeof limits.enabled!=='boolean'||!Array.isArray(limits.rules))throw Error('模型与限额未加载，请重试复制');
 const lines=[secret,'可用模型：'+(models===null?'无限制':models.length?models.join('、'):'无可用模型')];
 if(!limits.enabled||!limits.rules.length)lines.push('模型限额：无限制');
 else{
  const shared=isEmployeeTotal(limits.rules);
  lines.push(shared?'员工总限额（全部模型和 Key 合计，参考 USD）：':'模型限额（员工全部 Key 共享，参考 USD）：');
  for(const rule of limits.rules){
    if(!rule||(shared?rule.scope!=='employee'||rule.model!==undefined:rule.scope!==undefined||typeof rule.model!=='string')||![24,168].includes(rule.hours)||!Number.isFinite(Number(rule.limit_usd)))throw Error('限额格式无效，请重试复制');
    lines.push((shared?'':rule.model+'：')+referenceMoney(Number(rule.limit_usd))+'／'+memberLimitWindowLabel(rule.hours));
  }
  if(!shared&&(models===null||models.some(model=>!limits.rules.some(rule=>rule.model===model))))lines.push('其余可用模型：无限制');
 }
 return lines.join('\n');
}
async function copyEmployeeKey(secret,keyId){
 const epoch=authEpoch,dialog=dialogVersion;
 const key=knownKey(keyId),member=key&&knownMember(key.member_id),policy=state.capabilities?.pagedMembers?await api('/api/admin/keys/'+encodeURIComponent(keyId)+'/policy'):{allowed_models:key?.allowed_models,usage_limits:member?.usage_limits};
 if(!admin||epoch!==authEpoch||dialog!==dialogVersion)return false;
 await copyKey(employeeKeyClipboard(secret,policy));return true;
}
async function copyKey(value,label='Key'){
  if(navigator.clipboard?.writeText){try{await navigator.clipboard.writeText(value);return;}catch{/* 被浏览器拒绝时尝试当前活动对话框内的兼容复制。 */}}
  const input=document.createElement('textarea');input.value=value;input.setAttribute('readonly','');input.className='clipboard-fallback';const focused=document.activeElement,host=dialogOpen()?$('#modal'):document.body;host.append(input);input.focus();input.select();input.setSelectionRange(0,value.length);
  try{if(!document.execCommand('copy'))throw Error('复制失败，请手动选择完整 '+label+' 复制');}finally{input.remove();if(focused?.isConnected)focused.focus();}
}
function recentUsageTitle(){if(teamKeyUsage())return '参考消耗（USD）';return '参考消耗（USD） <button type="button" class="usage-help table-button" data-action="download-platform-guide" aria-label="下载平台文档" title="下载平台文档">下载平台文档</button>';}
let pricingView=null,pricingPage=1,pricingPageSize=20,pricingDialogVersion=0,pricingStatusOpen=false;
const pricingRates=view=>view.rates.filter(rate=>rate.catalog_visible!==false&&platformModelEnabled(rate.model));
const pricingMissingModels=view=>(view.unpricedModels??[]).filter(row=>platformModelEnabled(row.model));
function pricingMissing(r){
  if(r.unpricedStatus==='loading')return '<p role="status">正在核对待计价模型…</p>';
  if(r.unpricedStatus==='error')return `<p role="alert">${esc(r.unpricedError)}</p>${button('pricing-unpriced','重试','secondary')}`;
  if(r.unpricedStatus==='not_loaded'||!Array.isArray(r.unpricedModels))return '';
  const rows=pricingMissingModels(r);
  return rows.length?`<p>${rows.map(x=>esc(x.model)+'：'+fmt(x.requests)+'条').join(' · ')}</p>`:'<p>近7天暂无待计价模型</p>';
}
function pricingStatusSummary(r){return (platformEnabled('openai')?(r.state.error?'更新异常':r.settings.enabled?'OpenAI 自动同步已开启':'OpenAI 自动同步已关闭'):'费率状态')+(platformEnabled('openai')&&r.modelReleaseState?.error?' · 发布日期同步异常':'')+(pricingMissingModels(r).length?' · '+fmt(pricingMissingModels(r).length)+'个待计价模型':'');}
function renderPricingMissing(){const target=$('#pricing-missing'),summary=$('#pricing-status-summary');if(target)target.innerHTML=pricingMissing(pricingView);if(summary)summary.textContent=pricingStatusSummary(pricingView);}
async function loadPricingMissing(){
  const r=pricingView,version=dialogVersion,epoch=authEpoch;
  if(!admin||!r||pricingDialogVersion!==version||!dialogOpen()||['loading','loaded'].includes(r.unpricedStatus)||Array.isArray(r.unpricedModels))return;
  const current=()=>admin&&epoch===authEpoch&&version===dialogVersion&&pricingView===r&&dialogOpen();
  r.unpricedStatus='loading';renderPricingMissing();
  try{const result=await api('/api/admin/pricing?view=unpriced');if(!current())return;if(result.unpricedStatus!=='loaded'||!Array.isArray(result.unpricedModels))throw Error('未取得完整待计价统计，请重试');r.unpricedModels=result.unpricedModels;r.unpricedStatus='loaded';}
  catch(error){if(!current())return;r.unpricedStatus='error';r.unpricedError=error.message;}
  if(current())renderPricingMissing();
}
function pricingReleaseDate(rate){const value=rate.release_date;if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return '';const parsed=new Date(value+'T00:00:00Z');return Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===value?value:'';}
function modelCapabilityLabel(value){
 return ({xhigh:'XHigh',default:'默认',fast:'快速',ultrafast:'超快',none:'None',minimal:'Minimal'})[value]??value.charAt(0).toUpperCase()+value.slice(1);
}
function pricingOverview(r){
  const pending=row=>!pricingReleaseDate(row)&&!row.manual&&/^gpt-\d+(?:\.\d+)?-(?:astra|sol|terra|luna)(?:-law|-healthcare)?$/.test(row.model);
  const rates=pricingRates(r).sort((a,b)=>Number(pending(b))-Number(pending(a))||(pending(a)?b.model.localeCompare(a.model,undefined,{numeric:true}):0)||pricingReleaseDate(b).localeCompare(pricingReleaseDate(a))||a.model.localeCompare(b.model,undefined,{numeric:true})),pages=Math.max(1,Math.ceil(rates.length/pricingPageSize));pricingPage=Math.max(1,Math.min(pricingPage,pages));
  const capabilities=platformEnabled('openai')?r.modelCapabilities?.models:null;
  const capabilityText=values=>values?.length?values.map(value=>esc(modelCapabilityLabel(value))).join('、'):'—';
  const rows=rates.slice((pricingPage-1)*pricingPageSize,pricingPage*pricingPageSize),aliases=(r.settings.aliases||[]).filter(alias=>platformModelEnabled(alias.target)&&(!/^(?:gemini|google-standard)\//i.test(alias.name)||platformEnabled('gemini')));
  return `<div class="dialog-heading"><h2>模型费率</h2><span class="hint">USD / 100万Token</span></div><div class="pricing-toolbar"><div class="actions">${platformEnabled('openai')?button('pricing-refresh','检查 OpenAI 更新','secondary')+button('pricing-config','OpenAI 同步设置','secondary'):''}${companyOverview()&&platformEnabled('openai')?button('pricing-model-capabilities','更新推理与加速档位','secondary'):''}${button('pricing-edit','添加费率','secondary')}${button('pricing-alias','模型映射','secondary')}</div><details id="pricing-status" class="pricing-status" ${pricingStatusOpen?'open':''}><summary id="pricing-status-summary">${pricingStatusSummary(r)}</summary><div class="pricing-status-content">${platformEnabled('openai')?`<p>OpenAI 同步间隔：${fmt(r.settings.refreshHours)}小时 · 最近成功：${date(r.state.lastSuccess)}</p>${r.state.error?`<p class="notice warn">${esc(r.state.error)}</p>`:''}`:''}<p class="hint">初始快照：${esc(r.seedCaptured)} · 版本：${esc(r.state.active.slice(0,12))}</p>${capabilities&&r.modelCapabilities?.checkedAt?`<p>推理与加速档位最近更新：${esc(beijingDate(r.modelCapabilities.checkedAt))}</p>`:''}<div id="pricing-missing">${pricingMissing(r)}</div>${button('download-platform-guide','下载平台文档','text-button')}</div></details></div><div class="table-wrap"><table><thead><tr><th>模型</th><th>发布日期</th><th>普通输入</th><th>缓存读取（估算）</th><th>输出</th>${capabilities?'<th>推理等级</th><th>加速档位</th>':''}<th>来源 / 操作</th></tr></thead><tbody>${rows.map(x=>`<tr><td>${esc(x.model)}</td><td>${pricingReleaseDate(x)||'未提供'}</td><td>${referenceMoney(x.input)}</td><td>${x.cached===null?'不支持':referenceMoney(x.cached)}</td><td>${referenceMoney(x.output)}</td>${capabilities?`<td>${capabilityText(capabilities[x.model]?.efforts)}</td><td>${capabilityText(capabilities[x.model]?.speedTiers)}</td>`:''}<td>${x.manual?'手动覆盖':'官方快照'} ${button('pricing-edit','编辑','table-button',x.model)}${x.manual?button('pricing-clear','恢复官方','table-button',x.model):''}</td></tr>`).join('')}</tbody></table></div><div class="pager">${button('pricing-page','上一页','secondary',pricingPage-1,pricingPage<=1)}<span>第 ${pricingPage} / ${pages} 页 · 共 ${fmt(rates.length)} 个模型</span>${button('pricing-page','下一页','secondary',pricingPage+1,pricingPage>=pages)}${pageSizeControl('pricing',pricingPageSize)}</div>${aliases.length?`<details class="pricing-aliases"><summary>模型映射（${fmt(aliases.length)}）</summary>${aliases.map(a=>`<div class="mini-row"><span>${esc(a.name)} → ${esc(a.target)}<small>${date(a.from)} 至 ${a.to?date(a.to):'长期'} · ${esc(a.source)}</small></span>${button('pricing-alias-remove','移除','table-button',JSON.stringify([a.name,a.target,a.from,a.to]))}</div>`).join('')}</details>`:''}`;
}
function renderPricingView(){if(!admin||!pricingView||!dialogOpen()||pricingDialogVersion!==dialogVersion)return;$('#modal-content').innerHTML=pricingOverview(pricingView);const details=$('#pricing-status'),view=pricingView;if(details)details.ontoggle=()=>{if(view!==pricingView||details!==$('#pricing-status')||!dialogOpen())return;pricingStatusOpen=details.open;if(details.open)void loadPricingMissing();};}
async function pricingAction(action,identifier){
  if(!admin)return;
  if(action==='pricing-unpriced')return loadPricingMissing();
  if(action==='pricing-model-capabilities'){
    const view=pricingView,epoch=authEpoch,version=dialogVersion;
    if(!view||!companyOverview()||!platformEnabled('openai'))return;
    const result=await api('/api/admin/pricing/model-capabilities','POST',{});
    if(admin&&authEpoch===epoch&&dialogVersion===version&&view===pricingView&&dialogOpen()){
     pricingView={...view,modelCapabilities:result};renderPricingView();toast('推理与加速档位已更新');
    }
    return;
  }
  if(action==='pricing-page'){if(!pricingView||pricingDialogVersion!==dialogVersion||!dialogOpen())return;const page=Number(identifier),pages=Math.max(1,Math.ceil(pricingRates(pricingView).length/pricingPageSize));if(!Number.isInteger(page)||page<1||page>pages)return;pricingPage=page;renderPricingView();return;}
  if(action==='pricing-settings')modal('<h2>费率与口径</h2><p>正在读取…</p>',true);
  const version=dialogVersion,epoch=authEpoch,r=await api('/api/admin/pricing?view=catalog');
  const current=()=>admin&&epoch===authEpoch&&version===dialogVersion&&dialogOpen();
  if(!current())return;
  if(action==='pricing-settings'){
    if(companyOverview()&&platformEnabled('openai')){
     try{r.modelCapabilities=await api('/api/admin/pricing/model-capabilities');}catch(error){if(current())toast(error.message);}
     if(!current())return;
    }
    pricingView=r;pricingPage=1;pricingPageSize=20;pricingStatusOpen=false;pricingDialogVersion=dialogVersion;renderPricingView();return;
  }
  if(action==='pricing-refresh'){const next=await api('/api/admin/pricing/refresh','POST',{});if(current()){await refresh();if(current()){pricingView={...next,modelCapabilities:pricingView?.modelCapabilities};pricingDialogVersion=dialogVersion;renderPricingView();}}return;}
  const save=async payload=>{const v=dialogVersion,e=authEpoch;await api('/api/admin/pricing','PATCH',{expectedVersion:r.settings.version,...payload});if(admin&&e===authEpoch&&v===dialogVersion&&dialogOpen()){close();await refresh();toast('费率配置已保存，已计价记录保持原版本');}};
  if(action==='pricing-config')return formModal('OpenAI 费率同步','关闭后停止后续 OpenAI 自动更新。',`<label>自动同步<select name="enabled"><option value="true" ${r.settings.enabled?'selected':''}>开启</option><option value="false" ${!r.settings.enabled?'selected':''}>关闭</option></select></label><label>间隔（小时）<input name="hours" type="number" min="1" max="168" value="${r.settings.refreshHours}" required></label>`,f=>save({enabled:f.get('enabled')==='true',refreshHours:Number(f.get('hours'))}));
  if(action==='pricing-edit'){
    const rate=r.rates.find(x=>x.model===identifier);
    return formModal('手动模型费率','USD／100万Token，手动价优先。',`<label>明确模型ID<input name="model" value="${esc(identifier||'')}" maxlength="200" required></label><label>普通输入<input name="input" type="number" min="0" step="0.000001" value="${esc(rate?.input||'')}" required></label><label>缓存读取<input name="cached" type="number" min="0" step="0.000001" value="${esc(rate?.cached??'')}" placeholder="留空表示不支持，不能理解为免费"></label><label>输出<input name="output" type="number" min="0" step="0.000001" value="${esc(rate?.output||'')}" required></label><label>来源说明<input name="source" maxlength="500" value="${esc(rate?.source||'')}" required></label>`,f=>save({manualRates:{[f.get('model')]:{input:f.get('input'),cached:f.get('cached')||null,output:f.get('output'),source:f.get('source')}}}));
  }
  if(action==='pricing-clear')return modal(`<h2>恢复官方费率？</h2><p>${esc(identifier)} 的手动覆盖将被清除，已有计价记录保持原版本。</p><div class="dialog-actions">${button('close','取消','secondary')}${button('pricing-clear-confirm','确认恢复','primary',identifier)}</div>`);
  if(action==='pricing-clear-confirm')return save({manualRates:{[identifier]:null}});
  if(action==='pricing-alias')return formModal('明确模型映射','仅映射已核实的模型；历史回算须明确时间及依据。',`<label>入口别名<input name="name" maxlength="200" required></label><label>明确模型ID<select name="target">${r.rates.filter(rate=>platformModelEnabled(rate.model)).map(x=>`<option value="${esc(x.model)}">${esc(x.model)}</option>`).join('')}</select></label><label>开始时间（浏览器本地时区，可留空）<input name="from" type="datetime-local"></label><label>结束时间（可留空）<input name="to" type="datetime-local"></label><label>映射依据<input name="source" maxlength="500" required></label>`,f=>save({aliases:[...r.settings.aliases,{name:f.get('name'),target:f.get('target'),...(f.get('from')?{from:new Date(f.get('from')).getTime()}:{}),to:f.get('to')?new Date(f.get('to')).getTime():null,source:f.get('source')}]}));
  if(action==='pricing-alias-remove'){
    const index=r.settings.aliases.findIndex(a=>JSON.stringify([a.name,a.target,a.from,a.to])===identifier);if(index<0)return toast('映射已变化，请重新打开费率页面');
    return save({aliases:r.settings.aliases.filter((_,i)=>i!==index)});
  }
}
function teamKeyUsage(){return !!managementIdentity&&departmentView!=='global';}
function frequentKeyModels(models){
  if(!Array.isArray(models)||!models.length)return '—';
  return `<div class="key-usage-models">${models.slice(0,3).map(({model,effort})=>
    `<span class="mono">${esc(model)} <span class="muted">${esc(effort||'未记录')}</span></span>`).join('')}</div>`;
}
function usageTable(rows){
  const team=teamKeyUsage();
  return rows.length?`<div class="table-wrap"><table><thead><tr><th>员工</th><th>Key</th><th>滚动7天参考消耗（USD）</th>
    ${team?'<th>常用模型和推理等级</th>':''}<th>状态</th></tr></thead><tbody>${rows.map(k=>
      `<tr><td>${esc(k.member_name)}</td><td class="mono key-cell">${keyDisplay(k)}</td><td>${referenceTotal(k.standard)}${coverageMarkup(k.standard)}</td>
      ${team?`<td>${frequentKeyModels(k.frequent_models)}</td>`:''}<td>${!k.enabled||!k.member_enabled?'已停用':k.expires&&k.expires<=Date.now()?'已过期':'可用'}</td></tr>`).join('')}</tbody></table></div>`:empty('暂无 Key 用量。');
}
function recordTabs(controls=''){
 const company=companyOverview(),links=company?[]:[['sessions','会话绑定'],['usage','Key 用量'],['requests','请求明细']];
 if(canReadUsageTypes())links.push(['types','使用类型统计']);
 if(!company&&canManageRecordingPage()&&state?.capabilities?.recordingHistory)links.push(['recordings','正文管理']);
 if(!links.length&&!controls)return '';
 return `<div class="record-navigation" data-page-scope="${esc(pageScope())}"><div class="actions record-tabs" aria-label="使用数据分类">${links.map(([id,label])=>button('record-view',label,(tab==='sessions'?id==='sessions':recordView===id)?'primary':'secondary',id)).join('')}</div>${controls}</div>`;
}
function canRenderRequestStatistics(){
  const focus=document.activeElement;
  return admin&&tab==='requests'&&recordView==='requests'&&!document.hidden&&!dialogOpen()&&!['INPUT','SELECT','TEXTAREA'].includes(focus?.tagName)&&!focus?.isContentEditable;
}
function renderRequestStatistics(){
  if(!canRenderRequestStatistics()){requestsRenderPending=true;return;}
  requestsRenderPending=false;render();
}
function flushRequestStatistics(){if(requestsRenderPending&&canRenderRequestStatistics())renderRequestStatistics();}
document.addEventListener('focusout',()=>setTimeout(flushRequestStatistics,0));
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&admin&&sessionVerificationState?.epoch===authEpoch&&sessionVerificationState.status==='failed')void retrySessionVerification();flushRequestStatistics();expireRecordingSearchResults();if(recordingDocumentView?.expires&&recordingDocumentView.expires<=Date.now())renderRecordingDocument(recordingDocumentView);if(recordingAdminVisible()&&recordingAdminData&&!document.hidden&&recordingAdminTab==='query'&&!['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName)){const target=$('#recording-query-results');if(target)target.innerHTML=recordingAdminResults();}if(recordingDetail?.expiresAt&&recordingDetail.expiresAt<=Date.now()){expireRecording(recordingDetail);renderRecording();}});
function clearRemovedRequestMember(members){
  if(!requestsFilters.member||!Array.isArray(members)||!members.some(member=>member.id===requestsFilters.member&&member.removed_at))return false;
  requestsFilters.member='';delete requestsFilters.member_missing;requestsData=null;return true;
}
function stopRequestSummary(){
  requestsSummaryRead?.controller.abort();
  requestsSummaryRead=null;
}
let requestOptionsRead=null;
function stopRequestReads(){
  requestOptionsRead?.controller.abort();
  requestOptionsRead=null;
  requestsAbort?.abort();
  stopRequestSummary();
}
function readRequestSummary(query,snapshot){
  const params=new URLSearchParams(query);
  params.set('view','summary');params.delete('cursor');
  if(snapshot)params.set('snapshot',snapshot);
  // The summary covers the entire filtered snapshot on every page.
  const scope=new URLSearchParams(params);scope.delete('page');scope.delete('page_size');
  const key=JSON.stringify([authEpoch,scope.toString()]);
  if(snapshot&&requestsSummaryRead?.key===key)return requestsSummaryRead.result;
  stopRequestSummary();
  const controller=new AbortController();
  const result=api('/api/admin/requests?'+params,'GET',undefined,'',controller.signal).catch(error=>{
    if(requestsSummaryRead?.controller===controller)requestsSummaryRead=null;
    throw error;
  });
  requestsSummaryRead={key,controller,result};
  return result;
}
function loadRequestOptions(){
  if(!state?.capabilities?.requestFilterOptions)return;
  const params=new URLSearchParams();
  for(const field of ['from','to'])if(requestsFilters[field])params.set(field,requestsFilters[field]);
  const key=JSON.stringify([authEpoch,departmentView,params.toString()]);
  if(requestOptionsRead?.key===key)return;
  requestOptionsRead?.controller.abort();
  const controller=new AbortController(),read={key,controller,data:null};
  requestOptionsRead=read;
  void api('/api/admin/requests/options?'+params,'GET',undefined,'',controller.signal).then(data=>{
    if(requestOptionsRead!==read||controller.signal.aborted)return;
    read.data=data;
    if(clearRemovedRequestMember(data.members)){void loadRequests();return;}
    renderRequestStatistics();
  }).catch(()=>{
    if(requestOptionsRead===read)requestOptionsRead=null;
  });
}
async function loadRequests(automaticScope='',{preservePage=false,pageTurn=false,reuseSummary=pageTurn}={}){
  if(!admin||tab!=='requests'||recordView!=='requests')return;
  requestsRenderPending=false;
  if(companyOverview()&&requestsFilters.type){requestsFilters.type='';preservePage=false;}
  if(!companyOverview()&&requestsFilters.team){delete requestsFilters.team;preservePage=false;}
  if(clearRemovedRequestMember(requestOptionsRead?.data?.members??requestsData?.members))preservePage=false;
  if(!preservePage){requestGroupPages={model:1,member_name:1};requestsFilters.page=1;requestsPageSnapshot='';requestsCursors=new Map([[1,'']]);}
  requestsAbort?.abort();
  if(!reuseSummary||!preservePage||!requestsPageSnapshot)stopRequestSummary();
  requestsAbort=new AbortController();const signal=requestsAbort.signal;
  const epoch=authEpoch,version=++requestsVersion,filters={...requestsFilters};requestsPendingQuery=JSON.stringify([filters,requestStatisticsTab]);if(!automaticScope){requestsLoading=true;if(!requestsData)render();else regionBusy('requests-results',true);}
  const current=()=>admin&&epoch===authEpoch&&version===requestsVersion&&tab==='requests'&&recordView==='requests'&&!signal.aborted;
  const view=state?.capabilities?.requestCursorPages?'page':'list';
  const query=new URLSearchParams({page:String(filters.page),page_size:String(filters.pageSize),view});
  for(const field of ['member','model','status','device','type','team','outcome','from','to','member_missing','model_missing','consumption_pool'])if(filters[field])query.set(field,filters[field]);
  if(requestsPageSnapshot)query.set('snapshot',requestsPageSnapshot);
  if(requestsCursors.get(filters.page))query.set('cursor',requestsCursors.get(filters.page));
  try{
    if(requestStatisticsTab!=='list'){
      const pending=readRequestSummary(query,requestsPageSnapshot);
      loadRequestOptions();
      const stats=await pending;
      if(!current()||automaticScope&&automaticRefreshScope()!==automaticScope)return null;
      if(!stats.summary)throw Error('请求统计响应无效');
      if(clearRemovedRequestMember(stats.members))return loadRequests();
      if(stats.snapshot)requestsPageSnapshot=stats.snapshot;
      requestsResolvedQuery=requestsPendingQuery;requestsData={...stats,listLoaded:false,rows:[],pagination:{page:1,pageSize:filters.pageSize,total:stats.summary.requests,totalPages:Math.max(1,Math.ceil(stats.summary.requests/filters.pageSize))},statisticsAt:stats.observedAt,statisticsWatermark:stats.watermark,statisticsWatermarkKind:stats.watermarkKind};requestsLoading=false;pageReadSucceeded('requests');render();return true;
    }
    // The visible page must not wait for aggregation over the entire window.
    // Statistics keep the same pagination snapshot and update independently.
    const pending=api('/api/admin/requests?'+query,'GET',undefined,'',signal);
    loadRequestOptions();
    const data=await pending;
    if(!current())return null;
    if(automaticScope&&automaticRefreshScope()!==automaticScope)return null;
    pageReadSucceeded('requests');
    if(data.snapshot)requestsPageSnapshot=data.snapshot;
    if(data.pagination.nextCursor)requestsCursors.set(data.pagination.page+1,data.pagination.nextCursor);
    if(data.summary)Object.assign(data,{statisticsAt:data.observedAt,statisticsWatermark:data.watermark,statisticsWatermarkKind:data.watermarkKind});
    // Paging within the same filter snapshot keeps the original totals and observation time.
    if(pageTurn&&!data.summary&&data.snapshot&&data.snapshot===requestsData?.snapshot&&requestsData.summary){
      const previous=requestsData;
      Object.assign(data,{summary:previous.summary,byModel:previous.byModel,byMember:previous.byMember,byDepartment:previous.byDepartment,
        statisticsAt:previous.statisticsAt,statisticsWatermark:previous.statisticsWatermark,statisticsWatermarkKind:previous.statisticsWatermarkKind});
    }
    data.models??=requestsData?.models||[];data.members??=requestsData?.members||[];
    if(clearRemovedRequestMember(data.members))return loadRequests();
    const changed=requestsSnapshot(data)!==requestsSnapshot(requestsData);requestsResolvedQuery=requestsPendingQuery;requestsData=data;requestsFilters.page=data.pagination.page;requestsLoading=false;if(!automaticScope||changed||data.summary?.active>0)render();
    if(!data.summary){
      void readRequestSummary(query,data.snapshot).then(stats=>{
        if(!current()||requestsData!==data)return;
        if(clearRemovedRequestMember(stats.members))return loadRequests();
        Object.assign(data,{summary:stats.summary,byModel:stats.byModel,byMember:stats.byMember,byDepartment:stats.byDepartment,models:stats.models,members:stats.members,statisticsAt:stats.observedAt,statisticsWatermark:stats.watermark,statisticsWatermarkKind:stats.watermarkKind});renderRequestStatistics();
      }).catch(e=>{if(!current()||requestsData!==data)return;data.statisticsError=e.message;renderRequestStatistics();});
    }
    return true;
  }catch(e){if(!current()||e?.name==='AbortError')return null;requestsLoading=false;failPageRead(e,'requests');if(!automaticScope)render();return false;}finally{if(current())regionBusy('requests-results',false);}
}
function requestFilterFields(){
  const outcome=state?.capabilities?.typeStatistics?'outcome':'status';
  const type=state?.capabilities?.typeStatistics&&!companyOverview()?['type']:[];
  const existing=requestStatisticsTab==='model'?['model',outcome]:requestStatisticsTab==='member_name'?(companyOverview()?[outcome]:['member',...type,outcome]):['member','model',...type,outcome,...(state?.capabilities?.deviceAccess?['device']:[])];
  const fields=companyOverview()?['team',...existing]:existing;
  return state?.capabilities?.companyPool?[...fields,'consumption_pool']:fields;
}
function requestGroupRows(data,group){
  return group==='model'?data?.byModel:companyOverview()?data?.byDepartment:data?.byMember;
}
const genericRequestSources=[['company','公司池'],['department','部门池'],['unknown','历史来源未记录']];
function requestSourceOptions(options){
 if(!companyOverview())return genericRequestSources;
 const choices=(options?.consumptionSources??[]).map(({id,label})=>[id,label]);
 const selected=requestsFilters.consumption_pool;
 if(/^(account|team):/.test(selected??'')&&!choices.some(([id])=>id===selected))choices.push([selected,'已选来源']);
 return [...choices,['unknown','历史来源未记录']];
}
function requestStatisticsTabs(){
 const company=companyOverview(),recordings=company&&recordView==='recordings';
 const views=[['list','近7天请求明细'],['model','按模型统计'],['member_name',company?'按团队统计':'按用户统计']];
 if(company&&state?.capabilities?.recordingHistory)views.push(['recordings','正文管理']);
 const selected=recordings?'recordings':requestStatisticsTab;
 return `<div class="actions request-statistics-tabs" role="tablist" aria-label="请求统计视图">${views.map(([id,label])=>
  `<button type="button" role="tab" aria-selected="${selected===id}" data-action="${id==='recordings'?'record-view':'request-statistics-tab'}" data-id="${id}" class="${selected===id?'primary':'secondary'}">${label}</button>`).join('')}</div>`;
}
const cnyPlatforms={openai:'GPT',claude:'Claude',gemini:'AGY'};
async function openCnyEstimate(){
 if(!companyOverview())return;
 const day=date=>new Date(date+8*3600000).toISOString().slice(0,10);
 const now=Date.now(),today=day(now),initial=requestsFilters;
 let filters={platform:'openai',start:day(now-6*86400000),end:today,team:initial.team??'',member:initial.member??'',model:initial.model??''};
 let grouping='day',result=null,loading=false,error='',ratesOpen=false;
 modal('<h2>平台成本换算</h2>',true);
 const epoch=authEpoch,version=dialogVersion,navigation=navigationVersion;
 const current=()=>admin&&dialogOpen()&&epoch===authEpoch&&version===dialogVersion&&navigation===navigationVersion&&companyOverview();
 const yuan=value=>value==null?'—':'¥'+esc(decimal(value));
 const option=(value,label,selected)=>`<option value="${esc(value)}"${value===selected?' selected':''}>${esc(label)}</option>`;
 const selectedOptions=(rows,selected)=>rows.some(([id])=>id===selected)||!selected?rows:[...rows,[selected,selected]];
 const dimensions={day:'日期（北京时间）',member:'员工',model:'模型'};
 const details=()=>({day:result?.by_day,member:result?.by_member,model:result?.rows}[grouping]??[]);
 const detailLabel=row=>grouping==='day'?row.date:grouping==='model'?row.model:row.member_name??'未记录员工';
 const dollars=value=>value==null?'—':'$'+esc(decimal(value));
 const count=value=>value==null?'—':Number(value).toLocaleString('zh-CN');
 function render(){
  if(!current())return;
  const teams=selectedOptions((result?.teams??[]).map(row=>[row.id,row.name]),filters.team);
  const members=selectedOptions((result?.members??[]).map(row=>[row.id,row.name]),filters.member);
  const modelNames=new Set([...(result?.rates??[]),...(result?.rows??[])].map(row=>row.model).filter(Boolean));
  const models=selectedOptions([...modelNames].map(model=>[model,model]),filters.model);
  const rates=(result?.rates??[]).map(rate=>`<tr><td>${esc(rate.model)}</td><td>${dollars(rate.input)}</td><td>${dollars(rate.cached)}</td><td>${dollars(rate.output)}</td></tr>`).join('');
  const rule=result?.long_context;
  const showLong=rule&&filters.end>=rule.from;
  const entries=details().map(row=>`<tr><td>${esc(detailLabel(row))}</td><td class="cny-number">${count(row.tokens)}</td>
   <td class="cny-number">${dollars(row.official_usd)}${showLong&&row.long_context_count?`<br><small>含加价 ${dollars(row.long_context_usd)} · ${count(row.long_context_count)} 笔</small>`:''}</td><td class="cny-number">${yuan(row.official_cny)}</td>
   <td class="cny-number"><strong>${yuan(row.known_cny)}</strong></td></tr>`).join('');
  const notes=[];
  if(result?.platform==='openai'){
   if(filters.team||filters.member)notes.push('仅含能归属到员工的用量');
   else if(result.supplement_tokens>0)notes.push(`含供应商补算 ${count(result.supplement_tokens)} Token，按人查看时单列为未归属`);
   if(result.skipped_groups)notes.push(`${count(result.skipped_groups)} 组差额未能核实，仅计本地记录`);
  }
  const select=(id,label,all,rows,selected)=>`<label>${label}<select id="cny-${id}" ${loading?'disabled':''}>${option('',all,selected)}${rows.map(([id,name])=>option(id,name,selected)).join('')}</select></label>`;
  const scope=teams.find(([id])=>id===filters.team)?.[1]??'全公司';
  $('#modal-content').innerHTML=`<div class="dialog-heading"><div><h2>平台成本换算</h2><p class="hint">按同一批用量对照充值成本与官方计价</p></div>
   <button class="secondary" type="button" id="cny-rates-button" ${rates?'':'disabled'}>计价规则</button></div>
   <div class="cny-platform-row"><nav class="actions" aria-label="平台">${Object.entries(cnyPlatforms).map(([id,name])=>`<button type="button" id="cny-platform-${id}" class="${id===filters.platform?'primary':'secondary'}" aria-pressed="${id===filters.platform}" ${loading?'disabled':''}>${name}</button>`).join('')}</nav><small>人民币（CNY）</small></div>
   <div class="cny-filters"><label>日期（北京时间）<span class="cny-date-range">
    <input type="date" id="cny-start" aria-label="开始日期" value="${esc(filters.start)}" max="${today}" ${loading?'disabled':''}>
    <span>至</span><input type="date" id="cny-end" aria-label="结束日期" value="${esc(filters.end)}" max="${today}" ${loading?'disabled':''}></span></label>
    ${select('team','团队','全公司',teams,filters.team)}
    ${select('member','员工','全部员工',members,filters.member)}
    ${select('model','模型','全部 '+cnyPlatforms[filters.platform]+' 模型',models,filters.model)}
    <button type="button" class="primary" id="cny-calculate" ${loading?'disabled':''}>换算为人民币</button></div>
   ${loading?'<p class="hint" role="status">正在换算并核对用量…</p>':error?`<p class="inline-error">${esc(error)}</p>`:result?`
   <section class="cny-result"><h3>${cnyPlatforms[filters.platform]} · ${esc(scope)} · ${esc(filters.start)} 至 ${esc(filters.end)}</h3>
    ${result.platform==='openai'?`<div class="cny-total">
     <div>估算成本<strong>${yuan(result.total_cny)}</strong><small>官方 USD × ${count(result.group_multiplier)} ÷ ${count(result.credits_per_yuan)}</small></div>
     <div>官方计价<b>${dollars(result.official_usd)}</b><small>${yuan(result.official_cny)} · 实际汇率 ${decimal(result.usd_cny)}</small></div>
     <div>总 Token<b>${count(result.tokens)}</b><small>含缓存读取</small></div>
     ${showLong&&result.long_context_count?`<div class="cny-long">官方计价已含长上下文加价 <b>${dollars(result.long_context_usd)}</b> · ${count(result.long_context_count)} 笔</div>`:''}
    </div>${notes.length?`<p class="hint">${notes.join('。')}。</p>`:''}` : ''}
    <div class="cny-detail-heading"><h3>费用明细</h3><div class="cny-group" role="group" aria-label="汇总维度">
     <button id="cny-by-day" class="${grouping==='day'?'selected':''}" aria-pressed="${grouping==='day'}">按天</button>
     <button id="cny-by-member" class="${grouping==='member'?'selected':''}" aria-pressed="${grouping==='member'}">按人</button>
     <button id="cny-by-model" class="${grouping==='model'?'selected':''}" aria-pressed="${grouping==='model'}">按模型</button></div></div>
    ${entries?`<div class="table-wrap"><table><thead><tr><th>${dimensions[grouping]}</th><th class="cny-number">Token</th><th class="cny-number">官方 USD</th><th class="cny-number">官方折合人民币</th><th class="cny-number">估算成本</th></tr></thead><tbody>${entries}</tbody></table></div>`:
     `<p class="hint">${result.platform==='openai'?'当前范围暂无 AiWeLink GPT 派发记录。':'当前平台暂无可用人民币费率。'}</p>`}
    ${rates?`<details class="balancing-transfer-editor" id="cny-rates" ${ratesOpen?'open':''}><summary>计价规则与官方基础费率（USD／百万 Token）</summary>
     <p class="hint">${esc(result.group)}，每充值 1 元到账 ${count(result.credits_per_yuan)} 个计费单位。估算成本（元）= 官方计价（USD）× ${count(result.group_multiplier)} ÷ ${count(result.credits_per_yuan)}。实际扣费以供应商账单为准。</p>
     ${showLong?`<p class="hint">官方计价自 ${esc(rule.from)} 起按单笔派发计算。以下模型单笔输入（含缓存）超过 ${count(rule.input_threshold)} Token 时，整笔输入及缓存费按 2 倍、输出费按 1.5 倍计。缺少单笔用量的补算只计基础价。</p><p class="hint">${esc(rule.models.join('、'))}</p>`:''}<p class="hint">按请求时的费率计算，下表列出内置基础费率。官方计价另按实际汇率 ${decimal(result.usd_cny)} 折合人民币，两项不相加。仅对全公司已结束的北京时间自然日核对供应商差额。</p><div class="table-wrap"><table><thead><tr><th>模型</th><th>非缓存输入</th><th>缓存读取</th><th>输出</th></tr></thead><tbody>${rates}</tbody></table></div></details>`:''}
    <div class="cny-footer"><small>公司管理员可查看和导出</small><button type="button" class="secondary" id="cny-export" ${entries?'':'disabled'}>导出当前结果</button></div>
   </section>`:''}`;
  if(loading)return;
  for(const id of Object.keys(cnyPlatforms))$('#cny-platform-'+id).onclick=()=>{
   filters={...readFilters(),platform:id,model:''};ratesOpen=false;return calculate();
  };
  $('#cny-team').onchange=()=>{filters={...readFilters(),member:''};return calculate();};
  $('#cny-calculate').onclick=()=>{filters=readFilters();return calculate();};
  if(!result||error)return;
  if(rates)$('#cny-rates-button').onclick=()=>{
   const detail=$('#cny-rates');detail.open=!detail.open;ratesOpen=detail.open;if(detail.open)detail.scrollIntoView({block:'nearest'});
  };
  for(const mode of Object.keys(dimensions))$('#cny-by-'+mode).onclick=()=>{grouping=mode;render();$('#cny-by-'+mode).focus?.();};
  $('#cny-export').onclick=()=>{
   const csvCell=value=>{const text=String(value??'');return '"'+(/^[=+@\-\t\r]/.test(text)?"'":'')+text.replaceAll('"','""')+'"';};
   const amount=n=>n==null?'':decimal(n).replaceAll(',','');
   const table=[[dimensions[grouping],'计价来源','总 Token','其中补算 Token','官方参考价（USD）','实际汇率','官方折合人民币','分组倍率','每元到账单位','估算成本（RMB）']];
   if(showLong)table[0].push('长上下文笔数','官方计价中已含加价（USD）');
   for(const row of details())table.push([detailLabel(row),result.group,row.tokens??'',row.supplement_tokens??0,amount(row.official_usd),amount(result.usd_cny),amount(row.official_cny),result.group_multiplier,result.credits_per_yuan,amount(row.known_cny),
    ...(showLong?[row.long_context_count??0,amount(row.long_context_usd)]:[])]);
   const url=URL.createObjectURL(new Blob(['\ufeff',table.map(row=>row.map(csvCell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
   const link=document.createElement('a');link.href=url;link.download='Harbor-人民币费用-'+filters.start+'-'+filters.end+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
 }
 function readFilters(){
  return {...filters,...Object.fromEntries(['start','end','team','member','model'].map(key=>[key,$('#cny-'+key).value]))};
 }
 async function calculate(){
  if(loading||!current())return;
  loading=true;error='';render();
  try{
   if(!filters.start||!filters.end)throw Error('请选择开始和结束日期');
   const query=new URLSearchParams(Object.entries(filters).filter(([,value])=>value));
   const data=await api('/api/admin/pricing/cny-estimate?'+query);
   if(current())result=data;
  }catch(err){if(current())error=err.message;}
  finally{loading=false;render();}
 }
 await calculate();
}
function requestsSection(){
  const current=!requestsResolvedQuery||requestsResolvedQuery===requestsPendingQuery;
  const data=current?requestsData:null;
  const options=requestOptionsRead?.data??requestsData,f=requestsFilters,semantic=!!state?.capabilities?.typeStatistics,visible=new Set(requestFilterFields());
  const select=(field,label,rows)=>`<label>${label}<select id="requests-${field}" aria-label="${label}"><option value="">全部</option>${rows.map(([value,text])=>`<option value="${esc(value)}" ${f[field]===value?'selected':''}>${esc(text)}</option>`).join('')}</select></label>`;
  const exportAction=(state?.capabilities?.companyMetadataExports||state?.capabilities?.requestMetadataExport)?button('company-request-export','导出当前查询','secondary'):
    requestStatisticsTab==='list'&&state?.capabilities?.recordingHistory?button('requests-export-structured','导出当前筛选','secondary'):'';
  const filters=requestsTypeScopeSummary()+`<div class="page-toolbar request-controls"><div class="filter-grid history-filters request-filters">${visible.has('consumption_pool')?select('consumption_pool','额度来源',requestSourceOptions(options)):''}${visible.has('device')?`<label>设备<select id="requests-device"><option value="">全部设备</option><option value="unknown" ${f.device==='unknown'?'selected':''}>未记录设备</option>${f.device&&f.device!=='unknown'?`<option value="${esc(f.device)}" selected>已选设备 ${esc(f.device.slice(-8))}</option>`:''}</select></label>`:''}${visible.has('team')?select('team','团队',requestTeams())+teamDirectoryRetry():''}${visible.has('type')?`<label>请求发生时类型<select id="requests-type">${typeOptions(f.type)}</select></label>`:''}${visible.has('member')?select('member','用户',(options?.members||[]).filter(x=>!x.removed_at).map(x=>[x.id,x.name])):''}${visible.has('model')?select('model','模型',(options?.models||[]).map(x=>[x,x])):''}${semantic?select('outcome','业务结果',Object.entries(businessOutcomeLabels)):select('status','状态',['running','queued','ok','failed','unknown','interrupted','cancelled','rejected','reconciled'].map(x=>[x,phaseLabels[x]||({running:'执行中',reconciled:'已核对'})[x]||x]))}</div>${exportAction?`<div class="actions">${exportAction}</div>`:''}</div>`;
  const tabs=companyOverview()?'<div class="request-statistics-toolbar">'+requestStatisticsTabs()+button('cny-estimate','一键换算','secondary')+'</div>':requestStatisticsTabs();
  if(!data)return panel('请求记录与统计',`<div class="panel-body">${tabs}${filters}</div>`,button('requests-reload','重新读取','text-button',undefined,requestsLoading));
  const t=data.summary,p=data.pagination,estimate=t?.standard?.estimated;
  const estimateCard=estimate?[['估算参考消耗（USD）',referenceMoney(estimate.low_exact)+'～'+referenceMoney(estimate.high_exact),fmt(estimate.requests)+' 条估算']]:[];
  const summary=t?`<div class="stats request-stats">${[['请求 / 成功',fmt(t.requests)+' / '+fmt(t.success),'处理中 '+fmt(t.active)],['参考消耗（USD）',referenceTotal(t.standard),fmt(t.standard?.known)+' 条已计价'],...estimateCard,['完成平均耗时',(t.average_ms/1000).toFixed(2)+'s','']].map(([label,value,hint])=>`<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div>${hint?'<small>'+hint+'</small>':''}</div>`).join('')}</div>`:`<div class="panel-body request-statistics-notice"><p class="hint" role="${data.statisticsError?'alert':'status'}">${esc(data.statisticsError||'汇总独立加载中，明细可先查看。')}</p></div>`;
  const grouped=(rows,name)=>{const size=requestGroupPageSizes[name],totalPages=Math.max(1,Math.ceil(rows.length/size)),page=Math.min(requestGroupPages[name],totalPages);requestGroupPages[name]=page;return rows.length?`<div class="table-wrap"><table><thead><tr><th>${name==='model'?'模型':companyOverview()?'团队':'用户'}</th><th>请求 / 成功</th><th>参考合计（USD）</th><th>输入 / 输出（USD）</th><th>计价情况</th></tr></thead><tbody>${rows.slice((page-1)*size,page*size).map(x=>`<tr><td>${esc((name==='member_name'&&companyOverview()?x.department_name:x[name])||'未记录')}</td><td>${fmt(x.requests)} / ${fmt(x.success)}</td><td>${referenceTotal(x.standard)}<small>人工核对 ${referenceMoney(x.standard?.adjustment)}</small></td><td>${referenceMoney(x.standard?.input)} / ${referenceMoney(x.standard?.output)}<small>其中缓存 ${referenceMoney(x.standard?.cached)}</small></td><td>${esc(referenceCoverage(x.standard)||'—')}</td></tr>`).join('')}</tbody></table></div>`+`<div class="pager">${button('request-group-page','上一页','secondary',name+':'+(page-1),page<=1)}<span>第 ${page} / ${totalPages} 页 · 共 ${fmt(rows.length)} 组</span>${button('request-group-page','下一页','secondary',name+':'+(page+1),page>=totalPages)}${pageSizeControl('request-group:'+name,size)}</div>`:empty('当前筛选无数据。');};
  const hasNext=p.nextCursor===undefined?p.page<p.totalPages:!!p.nextCursor;
  const pageLabel=p.cursorMode?`第 ${p.page} 页${p.total===null?'':` · 当前匹配 ${fmt(p.total)} 条`}`:`第 ${p.page} / ${p.totalPages} 页 · 共 ${fmt(p.total)} 条`;
  const pager=`<div class="session-pager"><span>${pageLabel}</span><label class="page-size-control">每页<select id="requests-page-size">${PAGE_SIZES.map(n=>`<option value="${n}" ${p.pageSize===n?'selected':''}>${n}</option>`).join('')}</select>条</label><div class="actions">${button('requests-page','上一页','secondary',p.page-1,p.page<=1)}${button('requests-page','下一页','secondary',p.page+1,!hasNext)}</div></div>`;
  const timing=data.statisticsAt?`统计时间 ${beijingDate(data.statisticsAt)}${data.statisticsWatermark!==data.watermark?data.statisticsWatermarkKind==='postgres_visibility'?' · 列表与汇总来自不同读取快照，分组与合计使用同一统计水位':' · 列表加载后数据已有变化，分组与合计使用同一统计水位':''}`:'';

  const content=requestStatisticsTab==='list'?requestTable(data.rows)+pager:t?grouped(requestGroupRows(data,requestStatisticsTab)||[],requestStatisticsTab):'';
  return panel('请求记录与统计',`<div class="panel-body">${tabs}${filters}<p class="hint compact-statistics-note" title="${esc(timing)}">近7天 · 北京时间${data.statisticsAt?' · 更新于 '+beijingDate(data.statisticsAt):''}</p></div>`+loadingRegion(summary+content,requestsLoading,'','requests-results'));
}
function bindRequestFilters(){
  if(tab!=='requests'||recordView!=='requests')return;
  for(const field of requestFilterFields())$(`#requests-${field}`).onchange=e=>{requestsFilters[field]=e.target.value;if(field==='outcome')requestsFilters.status='';if(field==='member')delete requestsFilters.member_missing;if(field==='model')delete requestsFilters.model_missing;requestsFilters.page=1;void loadRequests();};
  if($('#requests-page-size'))$('#requests-page-size').onchange=e=>{requestsFilters.pageSize=Number(e.target.value);requestsFilters.page=1;void loadRequests();};
}
function connectionTabs(){return `<div class="actions record-tabs connection-tabs" aria-label="系统管理分类">${[['guide','接入说明'],['test','请求测试'],...(canReadSystemHistory()?[['history','系统操作历史']]:[]),...(canManageDepartments()?[['departments','部门管理']]:[])].map(([value,label])=>button('connection-view',label,(tab==='history'?value==='history':connectionView===value)?'primary':'secondary',value,sending)).join('')}${admin&&tab==='playground'&&connectionView==='guide'?codexSetupActions():''}${departmentPageActive()?button('department-create','新建团队','primary department-create-action','',!!departmentPage?.loading):''}</div>`;}
function historyName(id){return historyData?.accounts?.find(a=>a.id===id)?.name||state?.accounts?.find(a=>a.id===id)?.name||id||'—';}
function weightsText(weights){return weights?Object.entries(weights).map(([id,n])=>historyName(id)+' '+weightPercent(n)).join('；')||'自动模式':'此前值未记录';}
function historyText(r){
  const d=r.detail;
  if(r.action==='platform.backup.create')return d.backup||'—';
  if(r.action==='member.type.create')return '新增使用类型 '+(d.code||'');
  if(r.action==='member.type.configure')return [d.code?'类型 '+d.code:'使用类型',d.name_changed?'修改名称':'',d.description_changed?'修改说明':'',typeof d.enabled_after==='boolean'?(d.enabled_after?'恢复类型':'归档类型'):'',d.template!==null&&d.template!==d.previous?'默认规则 v'+d.template:''].filter(Boolean).join(' · ');
  if(r.action.startsWith('session.handoff.'))return [d.from&&d.to?historyName(d.from)+' → '+historyName(d.to):'',handoffReasons[d.reason]||''].filter(Boolean).join(' · ')||'查看对应会话的转移结果';
  if(r.action==='account.api.weight')return `${historyName(d.account)} · ${weightPercent(d.from)} → ${weightPercent(d.to)}（人工持久设置）`;
  if(r.action==='session.route')return `${historyName(d.from)} → ${historyName(d.to)} · ${reasonLabels[d.reason]||'历史原因未记录'}`;
  if(r.action==='balancing.weights.auto')return `${d.previous?weightsText(d.previous):'此前值未记录'} → ${weightsText(d.weights)} · ${reasonLabels[d.reason]||'历史触发原因未记录'}${d.retained?' · 数据待确认，沿用已知权重':''}`;
  if(r.action==='balancing.weights')return `${d.previous?.mode==='manual'?weightsText(d.previous.weights):d.previous?'自动模式':'此前值未记录'} → ${d.mode==='manual'?weightsText(d.weights):'自动模式'}${d.expires?' · 到期 '+beijingDate(d.expires):''}`;
  if(r.action==='account.route_block'||r.action==='account.route_recover')return `${historyName(d.account)} · ${reasonLabels[d.reason]||(r.action==='account.route_recover'?'确认额度或登录恢复':'历史原因未记录')}`;
  if(r.action==='balancing.transfer_schedule')return `北京时间每日 ${(d.times||[]).join('、')} · 保存后后续时点生效`;
  if(r.action==='balancing.settings')return `定时调整：${d.nightly?'开启':'关闭'} · 加权分配：${d.weighted===null?'历史未记录':d.weighted?'开启':'关闭'} · 静默期 ${d.quietMinutes??'—'} 分钟`;
  if(r.action.startsWith('session.'))return `${d.enabled===true?'参与自动调整':d.enabled===false?'临时固定':'会话状态变更'}${d.expires?' · 到期 '+beijingDate(d.expires):''}`;
  if(d.request)return `${d.member||'已移除员工'} · ${historyName(d.account)} · 请求 ${d.request}`;
  if(d.account)return historyName(d.account);
  if(r.action==='member.batch.apply')return `${d.member||'已移除员工'} · ${d.direction==='undo'?'撤销':'应用'}配置批次，可在员工页配置记录查看逐人结果`;
  if(r.action==='member.type.configure')return `使用类型 ${d.type||'已归档'} · 默认v${d.template??'待配置'}${d.restored_from?' · 从v'+d.restored_from+'恢复':''}；现有员工未自动改变`;
  if(r.action==='member.type.change')return '调整使用类型，保留原模型和限额';
  if(r.action==='member.limits')return `${d.member||'已移除员工'} · ${d.enabled?'开启':'关闭'}模型限额 · ${d.rules?.length||0}条规则`;
  if(r.action==='key.models')return `${d.member||'已移除员工'} · ${d.prefix||''}… · ${d.allowed_models===null?'模型不限制':'只允许 '+(d.allowed_models||[]).join('、')}`;
  if(d.prefix)return `${d.member||'已移除员工'} · ${d.prefix}…`;
  if(d.member)return d.member;
  if(d.expires)return '到期 '+beijingDate(d.expires);
  return '已记录操作；旧记录可能没有结构化详情';
}
function historySection(){
  const f=historyFilters,data=historyData,kind=historyResolvedFilters?.kind||data?.kind||f.kind,options=data?.accountOptions||data?.accounts||state.accounts,p=data?.pagination;
  const window=data?.usageWindow,localTime=at=>new Date(at+8*3600000).toISOString().slice(0,16);
  const input=(name,label,type='text')=>`<label>${label}<input name="${name}" type="${type}" value="${esc(f[name])}" ${type==='text'?'maxlength="100"':window?`min="${localTime(window.start)}" max="${localTime(window.end-(name==='end'?0:60000))}"`:''}></label>`;
  const filters=`<form id="history-filter-form" class="filter-grid history-filters"><label>记录类型<select name="kind"><option value="audit" ${f.kind==='audit'?'selected':''}>操作事件</option><option value="nightly" ${f.kind==='nightly'?'selected':''}>定时批次</option></select></label><label id="history-action-filter" ${f.kind==='nightly'?'hidden':''}>事件<select name="action" ${f.kind==='nightly'?'disabled':''}><option value="">全部事件</option>${(data?.actions||Object.keys(actionLabels)).map(a=>`<option value="${esc(a)}" ${a===f.action?'selected':''}>${esc(actionLabels[a]||a)}</option>`).join('')}</select></label><label>涉及账号<select name="account"><option value="">全部账号</option>${options.map(a=>`<option value="${esc(a.id)}" ${a.id===f.account?'selected':''}>${esc(a.name)}</option>`).join('')}</select></label>${input('session','会话 UUID / 内部标识')}${input('start','开始时间（北京时间）','datetime-local')}${input('end','结束时间（不含，北京时间）','datetime-local')}<div class="filter-actions filter-grid-actions"><button class="primary">查询</button>${button('history-reset','清空筛选','secondary')}</div></form>`;
  const table=data?.rows.length?`<div class="table-wrap"><table><thead><tr><th>时间 / 批次</th><th>操作 / 状态</th><th>说明</th><th>详情</th></tr></thead><tbody>${data.rows.map(r=>kind==='nightly'?`<tr><td>${esc(r.day)}<small>${date(r.started)}</small></td><td>${esc(nightlyRunStatus(r))}</td><td>查看当时的计划、实际迁移和跳过原因</td><td>${button('nightly-history','查看批次','table-button',r.day)}</td></tr>`:`<tr><td>${date(r.at)}</td><td>${esc(actionLabels[r.action]||r.action)}</td><td class="history-description">${esc(historyText(r))}${r.clientSession||r.session?`<small class="mono">${esc(r.clientSession||r.session)}</small>`:''}</td><td>${button('history-detail','查看详情','table-button',r.id)}</td></tr>`).join('')}</tbody></table></div>`:empty('没有符合条件的记录');
  const pager=p?`<div class="session-pager"><span class="hint">共 ${fmt(p.total)} 条 · 第 ${p.page} / ${p.totalPages} 页</span><div class="actions">${button('history-page','首页','secondary','1',historyLoading||p.page<=1)}${button('history-page','上一页','secondary',p.page-1,historyLoading||p.page<=1)}${button('history-page','下一页','secondary',p.page+1,historyLoading||p.page>=p.totalPages)}${button('history-page','末页','secondary',p.totalPages,historyLoading||p.page>=p.totalPages)}${pageSizeControl('history',historyFilters.pageSize,historyLoading)}</div></div>`:'';
  return panel('系统操作历史',`<div class="panel-body compact-history-filters">${filters}</div>${kind!==f.kind?'<p class="notice">下方保留上次'+(kind==='nightly'?'定时批次':'操作事件')+'结果，查询成功后更新。</p>':''}${loadingRegion(table+pager,historyLoading||pageRefreshing(),'正在查询系统操作历史…','history-results')}`);
}
async function loadHistory(){
  if(!canReadSystemHistory()||tab!=='history')return null;
  historyController?.abort();const controller=new AbortController(),version=++historyVersion,epoch=authEpoch,selection={...historyFilters};historyController=controller;historyLoading=true;
  try{
    render();
    const query=new URLSearchParams({kind:selection.kind,page:String(selection.page),page_size:String(selection.pageSize)});
    for(const name of ['action','account','session'])if(selection[name]&&(name!=='action'||selection.kind==='audit'))query.set(name,selection[name]);
    for(const name of ['start','end'])if(selection[name]){const time=Date.parse(selection[name]+'+08:00');if(!Number.isFinite(time))throw Error('请填写有效的北京时间');query.set(name,String(time));}
    const result=await api('/api/admin/history?'+query,'GET',undefined,'',controller.signal);
    if(controller.signal.aborted||version!==historyVersion||epoch!==authEpoch||!admin||tab!=='history')return null;
    if(!Array.isArray(result.rows)||!result.pagination)throw Error('历史记录响应无效');
    historyData=result;historyResolvedFilters={...selection,page:result.pagination.page};historyFilters={...historyResolvedFilters};pageReadSucceeded('history');return true;
  }catch(error){if(error?.name==='AbortError')return null;if(!controller.signal.aborted&&version===historyVersion&&epoch===authEpoch&&tab==='history'){failPageRead(error,'history');return false;}return null;}
  finally{if(version===historyVersion&&epoch===authEpoch){historyLoading=false;if(admin&&tab==='history')render();}}
}

function bindHistoryForm(){
  const form=$('#history-filter-form');if(!form||tab!=='history')return;
  form.onchange=()=>{const nightly=form.elements.kind.value==='nightly';form.elements.action.disabled=nightly;$('#history-action-filter').hidden=nightly;};
  form.onsubmit=async e=>{e.preventDefault();const values=new FormData(form);historyFilters={...historyFilters,page:1,...Object.fromEntries(['kind','action','account','session','start','end'].map(k=>[k,String(values.get(k)||'').trim()]))};try{await loadHistory();}catch(err){toast(err.message);}};
}
function requestStreamTimingDetail(timing){
 if(!timing||timing.version!==1||timing.clock!=='process-monotonic')return '';
 const duration=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value.toFixed(2)+' ms':'未记录',count=value=>Number.isSafeInteger(value)&&value>=0?fmt(value):'未记录';
 const rows=[['请求体读取','bodyRead'],['请求体完成 → 派发','beforeDispatch'],['派发 → 上游响应头','upstreamHeaders'],['派发 → 上游首分片','upstreamFirstRawChunk'],['首分片 → 解码事件','firstRawToDecoded'],['派发 → 首个上游事件','upstreamFirstEvent'],['派发 → 上游首个可见内容','upstreamFirstContent'],['首内容 → 网关写入','firstContentRelay'],['首内容写入回调','firstContentWrite'],['最大可见内容间隔','maxContentGap'],['最长写入等待','maxWriteWait'],['累计写入等待','totalWriteWait'],['派发 → 上游结束','upstream'],['请求开始 → HTTP结束','response'],['请求开始 → 收尾','total']];
 const table=(headers,values)=>`<div class="table-wrap"><table><thead><tr>${headers.map(label=>`<th>${esc(label)}</th>`).join('')}</tr></thead><tbody>${values.map(([label,value])=>`<tr><td>${esc(label)}</td><td>${esc(value)}</td></tr>`).join('')}</tbody></table></div>`;
 const missingLabels={clock_invalid:'时钟无效',clock_unavailable:'时钟不可用',duration_budget:'计时超限',content_classification:'内容类型未知',content_budget:'内容计数超限',inflight_budget:'观察队列超限',write_bytes_invalid:'写入字节无效',content_pair_invalid:'内容关联无效',content_pair_missing:'内容关联缺失',write_pair_invalid:'写入关联无效',write_failed:'写入失败',outcome_invalid:'结果无效',missing_content_write:'缺少内容写入',stage_order:'阶段顺序异常',unpaired_events:'事件未配对',outcome_unknown:'结果未知',raw_bytes_invalid:'分片字节无效',content_not_relayed:'内容未转发',missing_started:'缺少开始时间',missing_bodyEnd:'缺少请求体结束',missing_dispatch:'缺少派发',missing_headers:'缺少响应头',missing_firstRawChunk:'缺少上游分片',missing_firstDecodedEvent:'缺少解码事件',missing_transportEnd:'缺少上游结束',missing_responseEnd:'缺少HTTP结束'};
 const missing=Array.isArray(timing.missing)?[...new Set(timing.missing.slice(0,32).map(reason=>typeof reason==='string'&&Object.hasOwn(missingLabels,reason)?missingLabels[reason]:'未支持的观察缺口'))]:[];
 const counts=timing.counts||{},preparation=timing.preDispatchOffsetsMs,checkpoints=[['校验结束','validated'],['会话准备结束','sessionReady'],['准入事务返回','admissionEnd'],['采集准备结束','captureReady'],['凭据准备开始','credentialsStart'],['凭据准备结束','credentialsReady']];
 const queueMask=timing.admissionQueueWaitMask;
 const queueLayers=[[1,'路由准备'],[2,'同一会话交接'],[4,'执行槽位'],[8,'请求体准入'],[16,'数据库连接池']];
 const queueSummary=Number.isInteger(queueMask)&&queueMask>=0&&queueMask<=31
   ? `<p>准入等待：${esc(queueLayers.filter(([bit])=>queueMask&bit).map(([,name])=>name).join('、')||'已检查的五项均未等待')}</p>` : '';
 const transactionRows=[];
 for(const [stage,label] of [['admission','准入'],['dispatch','派发']]){
   const values=timing.routingTransactions?.[stage];
   if(!values)continue;
   for(const [key,part] of [['firstLockMs','首次取路由锁（含数据库往返）'],['lockedWorkMs','持锁处理'],['commitMs','提交确认']])
     transactionRows.push([label+' · '+part,duration(values[key])]);
 }
 const transactionTable=transactionRows.length?table(['事务阶段','耗时'],transactionRows):'';
 return `<h3>流式分段 <small>${timing.complete===true?'时序完整':'时序不完整'}</small></h3>${table(['区间','耗时'],rows.map(([label,key])=>[label,duration(timing.durationsMs?.[key])]))}${queueSummary}${transactionTable}<p class="hint">写入回调不代表客户端收到。</p><div class="request-detail-grid"><div class="request-detail-field">上游原始分片：${count(counts.rawChunks)} · ${count(counts.rawBytes)} 字节</div><div class="request-detail-field">可见内容：${count(counts.contentChunks)} 段 · ${count(counts.contentBytes)} 字节</div><div class="request-detail-field">写入完成 / 发起：${count(counts.completedWrites)} / ${count(counts.writes)}</div><div class="request-detail-field">背压 / 失败写入：${count(counts.backpressuredWrites)} / ${count(counts.failedWrites)}</div></div>${preparation&&typeof preparation==='object'?'<h3>派发前检查点</h3>'+table(['检查点','距请求开始'],checkpoints.map(([label,key])=>[label,duration(preparation[key])])):''}${missing.length?`<p class="hint">观察缺口：${esc(missing.join('、'))}</p>`:''}`;
}
function estimateEvidence(e){
 if(e.basis==='configured_rate_range'&&e.low_exact===e.high_exact&&e.lowModel===e.highModel&&e.lowModel?.startsWith('gpt-image-2')&&e.source)return '按图片参考费率估算，未计入确认费用。来源：'+e.source;
 if(e.basis==='configured_rate_range'&&e.lowModel&&e.highModel&&e.source)return '参考费率下界 '+e.lowModel+'，上界 '+e.highModel+'。来源：'+e.source;
 if(e.basis==='calibrated_usage_range_v1'&&Number.isSafeInteger(e.holdoutCount)){
  const percent=n=>(n*100).toFixed(2)+'%';
  return '同组已计价请求：训练 '+fmt(e.trainingCount)+' 笔，校准 '+fmt(e.calibrationCount)+' 笔，独立验证 '+fmt(e.holdoutCount)+' 笔。验证集中 '+percent(e.coverage)+' 的实际费用落入区间，绝对误差合计占实际费用 '+percent(e.relativeError)+'。校准和验证中单笔最大误差 '+percent(e.maxObservedError)+'，允许上限 '+percent(e.singleErrorBudget)+'。';
 }
 return '结算时未保存详细依据';
}
function consumptionAttemptDetail(attempts){
 if(!Array.isArray(attempts))return '';
 const poolNames={company:'公司池',department:'部门池',unknown:'历史来源未记录'};
 const types={api:'官方 API',subscription:'订阅'};
 const results={dispatched:'已派发',completed:'已完成',rejected:'上游拒绝',failed:'失败',unknown:'待核实'};
 const lines=attempts.filter(attempt=>attempt&&Object.hasOwn(poolNames,attempt.consumption_pool))
   .map(attempt=>`<tr><td>${esc(poolNames[attempt.consumption_pool])}${attempt.account_id?`<small class="mono">${esc(attempt.account_id)}</small>`:''}</td><td>${esc(types[attempt.source]||'未记录')}</td><td>${esc(results[attempt.state]||'未记录')}</td></tr>`);
 if(!lines.length)return '';
 return `<h3>派发记录</h3><div class="table-wrap"><table><thead><tr><th>额度来源</th><th>消耗类型</th><th>结果</th></tr></thead><tbody>${lines.join('')}</tbody></table></div>`;
}
function phaseDetail(r){
 const identity=requestIdentity(r),cell=(label,value)=>`<div class="request-detail-field">${esc(label)}：${value}</div>`,text=(label,value)=>cell(label,esc(value));
 const basic=text('员工',identity.member)+text('账号',identity.account)+text('模型',identity.model)+text('业务结果',r.business_status?businessOutcomeLabels[r.business_status]||'结果未知':'未记录')+text('时间',date(r.started))+cell('参考消耗（USD）',referenceTotal(r.standard))+(r.estimatedPrice?text(r.estimatedPrice.low_exact===r.estimatedPrice.high_exact?'预估金额（USD）':'预估范围（USD）',estimateMoney(r.estimatedPrice))+text('估算依据',estimateEvidence(r.estimatedPrice)):'')+(r.upstream_confirmation?.confirmed?text('上游人工核对',(r.upstream_confirmation.statement==='not_executed'?'未执行':'已结束')+' · '+date(r.upstream_confirmation.at)):'');
 const device=text('Key',identity.key)+text('设备标识',identity.deviceId||(identity.clientDevice?identity.clientDevice+'（客户端上报）':'未提供设备标识'))+(identity.sessionId?text('会话标识',identity.sessionId):'')+text('设备名称',identity.deviceName)+text('设备系统',identity.system)+text('凭据代次',identity.generation)+text('客户端',identity.agent);
 const source=text('上游请求编号',r.upstream_request_id||'未记录')+text('接口通道',r.source_channel||'未记录')+text('请求推理强度',r.effort||'未记录')+text('请求服务档位',r.service_tier||'未记录');
 const price=cell('输入 / 输出',referenceMoney(r.standard?.input)+' / '+referenceMoney(r.standard?.output))+cell('其中缓存',referenceMoney(r.standard?.cached))+cell('人工核对',referenceMoney(r.standard?.adjustment))+text('计价状态',referenceState(r.standard?.state,r.estimatedPrice))+text('模型依据',({upstream:'上游明确返回',requested:'按明确请求模型参考',configured_alias:'管理员明确映射',manual:'人工核对参考消耗'})[r.standard?.model_source]||'尚未确认')+text('费率版本',r.standard?.revision?.slice(0,12)||'未计价');
 const unitRates=r.standard?.unit_rates,unitRate=value=>value??'未配置';
 const rates=unitRates?'<h3>请求适用费率（USD / 百万 Token）</h3><div class="request-detail-grid">'+
   text('计价模型',r.standard.model)+text('普通输入',unitRate(unitRates.input))+
   text('缓存输入',unitRate(unitRates.cached))+text('输出',unitRate(unitRates.output))+'</div>':'';
 const timeline=r.timeline?.length?`<div class="table-wrap"><table><thead><tr><th>阶段</th><th>开始时间</th><th>耗时</th></tr></thead><tbody>${r.timeline.map(p=>`<tr><td>${esc(phaseLabels[p.phase]||p.phase)}</td><td>${date(p.at)}</td><td>${(p.duration/1000).toFixed(2)}s${!r.ended&&p===r.timeline.at(-1)?' · 进行中':''}</td></tr>`).join('')}</tbody></table></div>`:'<p class="hint">未记录完整阶段信息。</p>';
 return `<h2>请求详情</h2><p class="mono muted">${esc(r.id)}</p><div class="request-detail-grid">${basic}</div>${consumptionAttemptDetail(r.consumption_attempts)}<details class="request-diagnostics"><summary>设备、计价与阶段详情</summary><h3>设备信息</h3><div class="request-detail-grid">${device}</div><h3>调用信息</h3><div class="request-detail-grid">${source}</div><h3>参考消耗（USD）</h3><div class="request-detail-grid">${price}</div>${rates}${r.has_legacy_reservation?'<p class="hint">旧协议预占尚未换算，不并入参考消耗。</p>':''}<h3>请求阶段</h3>${timeline}${requestStreamTimingDetail(r.streamTiming)}</details>${state?.capabilities?.recordingHistory&&r.session_id?button('recording-session','查看关联会话正文','secondary',r.session_id):''}${!r.ended?'<p class="hint">执行中每4秒自动刷新。</p>':''}${r.error?`<div class="notice warn">${esc(r.error)}</div>`:''}`;
}
const recordingStates={pending:'采集中',complete:'采集完成',partial:'部分缺失',truncated:'达到采集上限，已截断',historical:'历史记录未保存正文',disabled:'未启用正文采集',expired:'正文已过保留期'};
function expireRecording(view){view.state='expired';view.entries=[];view.fields.clear();view.hasMore=false;view.error='';}
function mergeRecordingPage(view,page){
  if(!page||!Object.hasOwn(recordingStates,page.state)||!Array.isArray(page.events)||page.events.length>100||typeof page.hasMore!=='boolean'||!Number.isSafeInteger(page.next))throw Error('正文响应无效，请重新打开详情');
  let sequence=view.cursor;
  for(const event of page.events){if(!event||!Number.isSafeInteger(event.sequence)||event.sequence<=sequence||!['user','assistant','tool_call','tool_result','attachment','boundary'].includes(event.kind)||!['client','upstream','gateway'].includes(event.provenance)||!event.content||typeof event.content!=='object')throw Error('正文事件顺序或结构无效');sequence=event.sequence;}
  if(sequence!==page.next||page.hasMore&&!page.events.length)throw Error('正文游标无效，请重新打开详情');
  if(page.expiresAt!==undefined&&page.expiresAt!==null&&(!Number.isSafeInteger(page.expiresAt)||page.expiresAt<0))throw Error('正文保留期无效');
  if(page.state==='expired'||page.expiresAt&&page.expiresAt<=Date.now()){expireRecording(view);return;}
  for(const event of page.events){
    const c=event.content,field=typeof c.field==='string'?event.kind+'\0'+event.provenance+'\0'+c.field:null;
    let entry=field?view.fields.get(field):null;
    const text=typeof c.text==='string'?c.text:typeof c.output==='string'?c.output:JSON.stringify(c.output===undefined?c:c.output,null,2);
    if(!entry){entry={kind:event.kind,provenance:event.provenance,created:event.created,content:{...c},text:''};view.entries.push(entry);if(field)view.fields.set(field,entry);}
    entry.content={...entry.content,...c};entry.text=field&&c.mode==='replace'?text:entry.text+text;
  }
  view.cursor=page.next;view.state=page.state;view.hasMore=page.hasMore;view.reason=page.reason;view.turnState=page.turnState;view.expiresAt=page.expiresAt;
}
function recordingMarkup(view){
  const labels={user:'用户提问',assistant:'模型回复',tool_call:'工具调用',tool_result:'工具结果',attachment:'附件元信息',boundary:'记录边界'};
  const source={client:'客户端发送',upstream:'上游返回',gateway:'网关记录'};
  const reasons={upstream_interrupted:'上游中断，仅保留已收到的片段',capture_failed:'采集处理异常',storage_low:'存储空间不足，部分内容未保存',storage_unknown:'存储状态尚未核实，部分内容未保存',queue_limit:'采集缓冲受限，部分内容未保存',size_limit:'内容达到采集上限',process_interrupted:'进程中断',startup_recovery:'重启时尚未确认正文完整性'};
  return `<h3>本轮对话与工具记录</h3><p class="hint" role="status">${esc(recordingStates[view.state])}${view.turnState==='uncertain'?' · 本轮关联不完整，不能视为完整历史':''}${view.expiresAt?' · 保留至 '+beijingDate(view.expiresAt)+'（北京时间）':''}</p>${view.reason?`<p class="notice warn">${esc(reasons[view.reason]||'采集完整性待核对')}</p>`:''}${view.entries.map(entry=>`<article class="recording-entry"><div class="recording-heading"><strong>${esc(labels[entry.kind])}${entry.content.refusal?'（拒绝）':''}</strong><small>${esc(source[entry.provenance])} · ${date(entry.created)}</small></div>${entry.content.name||entry.content.callId?`<p class="hint mono">${esc(entry.content.name||'')} ${esc(entry.content.callId||'')}</p>`:''}<pre class="recording-text">${esc(entry.text)}</pre></article>`).join('')}${!view.entries.length?`<p class="hint">${['historical','disabled'].includes(view.state)?'此请求没有可读取的正文，不会补造历史。':view.state==='expired'?'正文已不可读取。':view.state==='pending'?'正文正在持久化，稍后增量更新。':'没有已保存的可见正文。'}</p>`:''}${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}<div class="actions">${view.hasMore?button('recording-more',view.busy?'正在读取…':'加载更多','secondary','',view.busy):''}${view.error?button('recording-retry','重试读取','secondary','',view.busy):''}${view.state==='partial'&&!view.hasMore&&!view.error?button('recording-refresh',view.busy?'正在读取…':'刷新已保存正文','secondary','',view.busy):''}</div>`;
}
function renderRecording(){
  const view=recordingDetail;if(!view)return;const html=recordingMarkup(view);if(html===view.markup)return;const target=$('#request-recording');if(!target)return;target.innerHTML=html;view.markup=html;
}
async function loadRecording(automatic=false){
  const view=recordingDetail;if(!view||view.busy||!admin||!dialogOpen())return;
  const epoch=authEpoch,version=dialogVersion,controller=new AbortController();view.controller=controller;view.busy=true;view.error='';if(!automatic)renderRecording();
  try{
    const page=await api('/api/admin/requests/'+view.id+'/recording?after='+view.cursor+'&limit=16','GET',undefined,'',controller.signal);
    if(recordingDetail!==view||epoch!==authEpoch||version!==dialogVersion||!admin||!dialogOpen())return;
    mergeRecordingPage(view,page);
  }catch(error){if(recordingDetail===view&&!controller.signal.aborted)view.error=error.message;}
  finally{view.busy=false;if(recordingDetail===view)renderRecording();}
}
async function requestDetail(identifier,initial=true){
  if(!initial&&requestDetailLoading)return;
  if(initial){modal('<h2>请求详情</h2><p>正在读取…</p>',true);requestDetailId=identifier;}
  const version=dialogVersion,poll=++requestDetailVersion,epoch=authEpoch;requestDetailLoading=true;
  try{
    const r=await api('/api/admin/requests/'+identifier);
    if(!admin||epoch!==authEpoch||version!==dialogVersion||poll!==requestDetailVersion||requestDetailId!==identifier||!dialogOpen())return;
    const metadata=r.metadata_only===true&&companyManagement();
    if(r.id!==identifier||!metadata&&!Array.isArray(r.timeline))throw Error('请求详情响应无效，请刷新后重试');
    const bodyAllowed=metadata?state?.capabilities?.companyRecordingRead===true:state?.capabilities?.recordingHistory!==false;
    const initialize=initial||!recordingDetail||recordingDetail.id!==identifier;
    if(initialize){
      recordingDetail={id:identifier,state:r.recording_state||'historical',cursor:0,entries:[],fields:new Map(),hasMore:false,busy:false,error:'',markup:''};
      $('#modal-content').innerHTML=`<div id="request-phase-detail">${phaseDetail(r)}</div><section id="request-recording" aria-label="本轮对话与工具记录"></section><div id="request-detail-actions"></div>`;
    }else{const expanded=$('#request-phase-detail .request-diagnostics')?.open;$('#request-phase-detail').innerHTML=phaseDetail(r);if(expanded)$('#request-phase-detail .request-diagnostics').open=true;}
    const detailActions=(r.can_reconcile?button('settle','核对用量','primary',r.id):'')+(r.can_confirm_upstream?button('confirm-upstream','核对上游结束','secondary',r.id):'');
    $('#request-detail-actions').innerHTML=detailActions?`<div class="dialog-actions">${detailActions}</div>`:'';
    if(bodyAllowed)renderRecording();
    if(r.ended)requestDetailId='';
    if(initialize&&bodyAllowed&&!['historical','disabled'].includes(recordingDetail.state))await loadRecording();
  }finally{if(poll===requestDetailVersion)requestDetailLoading=false;}
}
function routingExplanation(r){
  const basis=r.basis,scopeRequired=r.extraScopeRequired===true,extraTier=['extra_auto','api_mixed_extra'].includes(r.mode),mode=({extra_auto:'额外额度分配',api_mixed_extra:'API人工占比＋额外额度分配',api_mixed:'API人工占比＋订阅组原规则',auto:'系统自动权重',manual:'临时手动权重',legacy:'原顺序分配',fallback:'额度待确认，按原顺序'})[r.mode]||r.mode;
  return `<h2>调度依据</h2><p>当前方式：${esc(scopeRequired?'额外资格待实际模型核验':mode)}。${scopeRequired?'此视图未指定请求模型，暂不预测额外分配账号。':'下一条新会话预计分配给：'+esc(r.accounts.find(a=>a.id===r.nextAccount)?.name||'暂无可用账号')+'。'}</p>${scopeRequired?'<div class="notice">未计算不代表禁用，实际可用性以官方核验和请求结果为准。</div>':extraTier?'<div class="notice">手动正权重可尝试额外额度，仍须通过官方权益与模型核验；实际使用以官方返回为准。</div>':r.reason?`<div class="notice warn">${esc(reasonLabels[r.reason]||'等待额度确认')}；系统沿用已有权重或原顺序，不按页面读取时间重算比例。</div>`:''}<div class="table-wrap"><table><thead><tr><th>账号</th><th>${extraTier||scopeRequired?'包内参考权重':'系统权重'}</th><th>${scopeRequired?'包内视图权重':'生效权重'}</th><th>参与情况</th></tr></thead><tbody>${r.accounts.map(a=>`<tr><td>${esc(a.name)}</td><td>${a.manualApi?'人工设定，不自动重置':esc(weightPercent(a.automatic))}</td><td>${esc(weightPercent(a.effective))}</td><td>${esc(reasonLabels[a.reason]||a.reason)}${a.extraQuota?'<small>额外额度核验通过</small>':''}</td></tr>`).join('')}</tbody></table></div><h3>${extraTier||scopeRequired?'包内参考计算依据':'系统权重计算依据'}</h3>${extraTier?'<p class="hint">以下包内参考不决定本次额外分配比例。</p>':''}${basis?`<p class="hint">快照时间：${beijingDate(basis.at)}（北京时间）。${r.mode==='manual'?'当前生效权重来自手动设置，不由下表决定。':''}</p><div class="table-wrap"><table><thead><tr><th>账号</th><th>当时剩余</th><th>当时距重置</th><th>除数</th><th>预算值</th><th>重置时间</th></tr></thead><tbody>${basis.accounts.map(a=>`<tr><td>${esc(r.accounts.find(x=>x.id===a.id)?.name||a.id)}</td><td>${a.remaining===null?'未确认':Number(a.remaining).toFixed(2)+'%'}</td><td>${a.hours===null?'—':Number(a.hours).toFixed(2)+'h'}</td><td>${a.denominator===null?'—':Number(a.denominator).toFixed(2)+'h'}</td><td>${a.score===null?'未计算':Number(a.score).toFixed(2)}</td><td>${beijingDate(a.reset)}</td></tr>`).join('')}</tbody></table></div>`:'<p class="hint">历史计算快照未记录。</p>'}${r.configuration.expires?`<p>临时手动到期：${beijingDate(r.configuration.expires)}（北京时间）。</p>`:''}<div class="dialog-actions">${canReadSystemHistory()?button('routing-history','查看调整历史','secondary'):''}${button('download-platform-guide','下载平台文档','secondary')}</div>`;
}
const planningReason=reason=>reasonLabels[reason]||extraReasons[reason]||packageReasonLabels[reason]||reason||'保护条件未满足';
const planningSections={groups:'分组负载',moves:'预计迁移',skipped:'跳过原因',fixed:'固定会话'};
function stopPlanningPreview(){const view=planningPreview;planningPreview=null;if(view){view.controller.abort();clearTimeout(view.timer);clearTimeout(view.expiryTimer);}}
function currentPlanningPreview(view){return !!view&&planningPreview===view&&view.epoch===authEpoch&&view.dialog===dialogVersion&&admin&&dialogOpen();}
function expirePlanningPreview(view){if(!currentPlanningPreview(view))return;view.expired=true;view.items=[];view.error=view.history?'此批次已超出近7天可见范围':'计划已过期，请重新生成';clearTimeout(view.timer);view.controller.abort();renderPlanningPreview(view);}
function planningSession(row){return row.client_session_id?esc(row.client_session_id):'平台会话 '+esc(row.session_id||'—');}
function nightlyRunStatus(row,header){if(row?.reason==='manual_weights_active'||row?.skipReason==='manual_weights_active'||header?.skipReason==='manual_weights_active')return '按人工权重跳过自动迁移';return ({completed:'已完成',failed:'失败',interrupted:'中断',running:'执行中',cancelled:'已取消'})[row?.status]||row?.status||'状态待核对';}
function renderPlanningPreview(view){
  if(!currentPlanningPreview(view))return;
  const name=id=>esc(view.names.get(id)||id||'—'),header=view.plan,manualSkip=header?.skipReason==='manual_weights_active'||view.run?.reason==='manual_weights_active';
  let body='';
  if(view.history&&header&&view.run.hasPlan===false&&!view.expired){body=`<p>批次状态：${esc(view.run.status||'未记录')} · 开始：${date(view.run.started)} · 结束：${date(view.run.ended)}</p><p class="hint">此批次没有可读取的完整计划，无法确认计划数量和逐会话结果。</p>`;}
  else if(header&&!view.expired){
    const count=header.counts,rows=view.items;
    body=view.history?`${view.run.revisionAware?`<p>批次 ${esc(view.day)} · ${esc(nightlyRunStatus(view.run,header))}。本时点累计实际迁移 ${fmt(view.run.results.applied)} 个，等待 ${fmt(view.run.waiting)} 个会话（${fmt(view.run.waitingGroups)} 组）。</p><p class="hint">共 ${fmt(view.run.revisionCount)} 份不可变计划，计划量合计 ${fmt(view.run.plannedTotal)} 个，可包含重复规划，不能当作独立会话数。当前修订 v${view.run.revision}：计划 ${fmt(count.moves)} 个，实际 ${fmt(view.run.selectedResults.applied)} 个，跳过 ${fmt(view.run.selectedResults.skipped)} 组。${view.run.pendingRevision?'后续修订 v'+view.run.pendingRevision.revision+'：'+esc(({pending:'排队中',running:'计算中',completed:'计划已生成，等待应用',failed:'计划失败',cancelled:'已取消'})[view.run.pendingRevision.status]||'状态待核对')+'。':''}</p><div class="dialog-actions">${button('history-revision-prev','上一份计划','secondary','',view.busy||view.run.previousRevision===null)}${button('history-revision-next','下一份计划','secondary','',view.busy||view.run.nextRevision===null)}</div>`:`<p>批次 ${esc(view.day)} · ${esc(nightlyRunStatus(view.run,header))}。计划迁移 ${fmt(count.moves)} 个，确认已迁移 ${view.run.results.applied===null?'未记录':fmt(view.run.results.applied)+' 个'}，执行时跳过 ${view.run.results.skipped===null?'未记录':fmt(view.run.results.skipped)+' 组'}。</p>`}<p class="hint">开始：${date(view.run.started)} · 结束：${date(view.run.ended)}。以下负载是当时保存的计划，计划后负载不代表实际结果。${view.run.metric?'Standard参考USD不是实际扣款。':'此批次缺少换算依据，旧负载数值不展示。'}${view.run.reason?'批次原因：'+esc(reasonLabels[view.run.reason]||view.run.reason):''}</p><div class="actions" aria-label="规划结果分类">${Object.entries(planningSections).map(([section,label])=>button('planning-section',(section==='moves'?'迁移记录':label)+'（'+fmt(count[section])+'）',view.section===section?'primary':'secondary',section,view.busy)).join('')}</div>`:`<p>预计迁移 ${fmt(count.moves)} 个会话，跳过 ${fmt(count.skipped)} 项。窗口结束：${beijingDate(header.window.end)}（北京时间）。</p><p class="hint">仅预览，不修改绑定。</p><div class="notice">${header.requestBoundary?'后台预览包含可重放的活跃Responses候选；实际迁移将等待旧请求完成，再核验上下文、权限和当前配置。':header.preparationChecked===false?'后台预览尚未核验网关正在接收的请求；实际迁移前还须复核在途、静默期和当前配置。':'实际迁移前仍须复核当前保护条件。'}额度快照缺失或过期时，相关组会跳过。</div><div class="actions" aria-label="规划结果分类">${Object.entries(planningSections).map(([section,label])=>button('planning-section',label+'（'+fmt(count[section])+'）',view.section===section?'primary':'secondary',section,view.busy)).join('')}</div>`;
    if(view.section==='groups')body+=rows.map(g=>`${view.history?`<p>执行结果：${esc(({applied:'已应用',skipped:'整组跳过',pending:'尚未记录执行结果',historical:'旧记录未保存分组执行结果'})[g.result?.status]||'尚未记录执行结果')}${g.result?.reason?' · '+esc(reasonLabels[g.result.reason]||g.result.reason):''}</p>`:''}${g.dispatchTier==='extra'?'<p class="hint">本组按额外预算分配，不套用套餐倍率；参考USD不代表官方余额，迁移不会预支消耗。</p>':''}${planningHint(g.planning)}${view.history?heavyHistory(g.planning):''}<div class="table-wrap"><table><thead><tr><th>账号</th><th>当前负载</th><th>固定负载</th><th>目标负载</th><th>计划后负载</th></tr></thead><tbody>${g.accounts.map(id=>`<tr><td>${name(id)}</td><td>${referenceMoney(g.before[id])}</td><td>${referenceMoney(g.fixedLoad[id])}</td><td>${referenceMoney(g.target[id])}</td><td>${referenceMoney(g.after[id])}</td></tr>`).join('')}</tbody></table></div>`).join('');
    else body+='<div class="planning-items">'+rows.map(row=>`<div class="mini-row"><span>${row.session_id?planningSession(row):row.account_id?name(row.account_id):Array.isArray(row.accounts)?row.accounts.map(name).join('、'):'整组'}${view.section==='moves'?`<small>参考负载 ${referenceMoney(row.weight)}</small>`:row.target_only?'<small>仅排除迁入资格，仍可迁出</small>':''}</span><span>${view.section==='moves'?name(row.from)+' → '+name(row.to)+(view.history?' · '+(row.result?.status==='applied'?'确认已迁移':row.result?.status==='skipped'?'整组跳过':row.result?.status==='not_applied'?'未执行':'未确认执行'):''):view.section==='fixed'?'第 '+fmt(row.group+1)+' 组 · 保持原绑定':esc(planningReason(row.reason))}</span></div>`).join('')+'</div>';
    if(!rows.length)body+=empty(view.busy?'正在读取当前页…':'此分类暂无记录');
    body+=`<div class="actions">${button('planning-page','上一页','secondary','previous',view.busy||!view.back.length)}<span class="hint">第 ${fmt(view.back.length+1)} 页 · 每页最多${dialogPageSize('planning')}项</span>${button('planning-page','下一页','secondary','next',view.busy||!view.hasMore)}${pageSizeControl('planning',dialogPageSize('planning'))}</div><p class="hint">生成：${beijingDate(view.plannedAt)}${view.history?' · 记录可见至 ':' · 有效至 '}${beijingDate(view.expires)}（北京时间）。分组与明细分别分页，完整计划保存在后台。</p>`;
  }else if(!view.expired)body=`<p role="status">${esc(({submitting:'正在提交规划任务…',pending:'任务排队中，等待后台计算…',running:'后台正在计算完整计划…',failed:'规划失败，可重新生成',cancelled:'任务已取消',completed:'结果尚未就绪'})[view.status]||'正在读取规划状态…')}</p><p class="hint">${view.history?'正在读取已保存的历史，不触发规划或迁移。':'关闭弹窗只停止页面查询，已提交的后台任务继续执行。'}</p>`;
  if(manualSkip)body='<div class="notice">人工比例仍有效，本次跳过自动迁移。</div>'+body;
  $('#modal-content').innerHTML=`<h2>${view.history?'定时批次 · '+esc(view.day):'定时分配预览'}</h2>${body}${view.error?`<div class="inline-error" role="alert">${esc(view.error)}</div>`:''}<div class="dialog-actions">${view.error&&view.id&&!view.expired?button('planning-retry','重试读取','secondary','',view.busy):''}${!header&&!view.error&&view.id&&!['failed','cancelled'].includes(view.status)?button('planning-status','检查进度','secondary','',view.busy):''}${!view.history&&(view.expired||view.error&&!view.id||['failed','cancelled'].includes(view.status)||view.status==='completed'&&!header)?button('planning-new','重新生成','primary'):''}${button('close','关闭','secondary')}</div>`;
}
async function loadPlanningPage(view,{cursor=0,back=[]}={}){
  if(!currentPlanningPreview(view)||view.busy||view.expired)return;
  if(view.expires<=Date.now())return expirePlanningPreview(view);
  view.busy=true;view.error='';view.retry={cursor,back};renderPlanningPreview(view);
  try{
    const page=await api((view.history?'/api/admin/history/nightly/'+view.day:'/api/admin/balancing/plans/'+encodeURIComponent(view.id))+'/items?section='+view.section+'&after='+cursor+'&limit='+dialogPageSize('planning')+(view.history&&view.revision!==undefined?'&revision='+view.revision:''),'GET',undefined,'',view.controller.signal);
    if(!currentPlanningPreview(view))return;
    let last=cursor;
    if(page.section!==view.section||!Array.isArray(page.items)||page.items.length>dialogPageSize('planning')||typeof page.has_more!=='boolean'||!Number.isSafeInteger(page.after)||page.after<cursor)throw Error('规划分页响应无效');
    for(const row of page.items){if(!row||!Number.isSafeInteger(row.position)||row.position<=last||view.section==='groups'&&(!Array.isArray(row.accounts)||!row.before||!row.after||!row.fixedLoad||!row.target))throw Error('规划分页响应无效');last=row.position;}
    if(page.after!==last||page.has_more&&last===cursor)throw Error('规划分页未前进，请重试读取');
    if(view.expires<=Date.now())return expirePlanningPreview(view);
    view.items=page.items;view.cursor=cursor;view.back=back;view.next=page.after;view.hasMore=page.has_more;view.retry=null;
  }catch(error){if(currentPlanningPreview(view)&&!view.controller.signal.aborted){if(error.status===410||view.history&&error.status===404)return expirePlanningPreview(view);view.error=error.message;}}
  finally{view.busy=false;renderPlanningPreview(view);}
}
async function selectPlanningSection(section){const view=planningPreview;if(!currentPlanningPreview(view)||view.busy||!Object.hasOwn(planningSections,section)||!view.plan)return;view.section=section;view.items=[];view.cursor=0;view.back=[];view.hasMore=false;await loadPlanningPage(view);}
async function turnPlanningPage(direction){const view=planningPreview;if(!currentPlanningPreview(view)||view.busy)return;if(direction==='next'&&view.hasMore)return loadPlanningPage(view,{cursor:view.next,back:[...view.back,view.cursor]});if(direction==='previous'&&view.back.length)return loadPlanningPage(view,{cursor:view.back.at(-1),back:view.back.slice(0,-1)});}
async function pollPlanningPreview(view){
  if(!currentPlanningPreview(view)||view.busy||view.plan||view.expired||!view.id)return;
  clearTimeout(view.timer);if(document.hidden){view.timer=setTimeout(()=>void pollPlanningPreview(view),2000);return;}
  view.busy=true;view.error='';renderPlanningPreview(view);let ready=false;
  try{
    const result=await api('/api/admin/balancing/plans/'+encodeURIComponent(view.id),'GET',undefined,'',view.controller.signal);if(!currentPlanningPreview(view))return;
    if(typeof result.ready!=='boolean'||!['pending','running','completed','failed','cancelled'].includes(result.status))throw Error('规划状态响应无效');view.status=result.status;
    if(result.ready){
      if(!result.plan?.window||!Number.isFinite(result.plan.window.end)||!Number.isFinite(result.expires)||Object.keys(planningSections).some(section=>!Number.isSafeInteger(result.plan.counts?.[section])||result.plan.counts[section]<0))throw Error('规划概要响应无效');
      view.plan=result.plan;view.expires=result.expires;view.plannedAt=result.planned_at;ready=true;
      if(view.expires<=Date.now())return expirePlanningPreview(view);view.expiryTimer=setTimeout(()=>expirePlanningPreview(view),view.expires-Date.now());
    }else if(!['failed','cancelled','completed'].includes(view.status))view.timer=setTimeout(()=>void pollPlanningPreview(view),2000);
    else if(view.status==='completed')throw Error('任务已完成但没有完整计划，请重新生成');
  }catch(error){if(currentPlanningPreview(view)&&!view.controller.signal.aborted){if(error.status===410)return expirePlanningPreview(view);view.error=error.message;}}
  finally{view.busy=false;renderPlanningPreview(view);}
  if(ready&&currentPlanningPreview(view)&&!view.expired)await loadPlanningPage(view);
}
async function openPlanningPreview(){
  modal('<h2>定时分配预览</h2><p>正在提交规划任务…</p>',true);
  const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),status:'submitting',busy:true,section:'groups',items:[],cursor:0,back:[],hasMore:false,names:new Map((state?.accounts||[]).map(a=>[a.id,a.name]))};planningPreview=view;
  try{const result=await api('/api/admin/balancing/plans','POST',{},'',view.controller.signal);if(!currentPlanningPreview(view))return;if(typeof result.id!=='string'||!/^[a-zA-Z0-9-]{1,200}$/.test(result.id))throw Error('规划任务响应无效');view.id=result.id;view.status='pending';}
  catch(error){if(currentPlanningPreview(view)&&!view.controller.signal.aborted)view.error=error.message;}
  finally{view.busy=false;renderPlanningPreview(view);}
  if(currentPlanningPreview(view)&&view.id)await pollPlanningPreview(view);
}
async function openNightlyHistory(day,revision){
  modal('<h2>定时批次</h2><p>正在读取…</p>',true);
  const view={history:true,day,id:day,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),status:'completed',busy:true,section:'groups',items:[],cursor:0,back:[],hasMore:false,names:new Map()};planningPreview=view;
  try{
    const result=await api('/api/admin/history/nightly/'+day+(revision===undefined?'':'?revision='+revision),'GET',undefined,'',view.controller.signal);if(!currentPlanningPreview(view))return;
    if(result.paginated!==true||result.day!==day||!result.results||!Array.isArray(result.accounts)||!Number.isSafeInteger(result.visibleUntil)||Object.keys(planningSections).some(section=>!Number.isSafeInteger(result.counts?.[section])||result.counts[section]<0))throw Error('批次概要响应无效');
    view.run=result;view.revision=result.revisionAware?result.revision:undefined;view.names=new Map(result.accounts.map(a=>[a.id,a.name]));view.plan={counts:result.counts,window:result.window};view.expires=result.visibleUntil;view.plannedAt=result.plannedAt;
    if(!result.hasPlan)view.error='此批次未保存完整计划，可查看批次状态；没有可确认的迁移明细。';
  }catch(error){if(currentPlanningPreview(view)&&!view.controller.signal.aborted)view.error=error.message;}
  finally{view.busy=false;renderPlanningPreview(view);}
  if(currentPlanningPreview(view)&&view.plan&&view.run.hasPlan){view.expiryTimer=setTimeout(()=>expirePlanningPreview(view),Math.max(0,view.expires-Date.now()));await loadPlanningPage(view);}
}
function heavyHistory(planning){
  if(!planning)return '';
  const session=m=>typeof m==='string'?m:m.client_session_id||m.session_id||'旧记录未保留会话标识';
  return `${planning.prioritySessions?.length?`<p class="hint">已纳入优先迁移的重会话：${planning.prioritySessions.map(m=>esc(session(m))).join('、')}</p>`:''}${planning.heavySkipped?.length?`<div class="notice">${planning.heavySkipped.map(m=>`${esc(session(m))}：${esc(reasonLabels[m.reason]||'历史原因未记录')}`).join('<br>')}</div>`:''}`;
}
function nightlyHistory(r){
  const name=id=>r.accounts.find(a=>a.id===id)?.name||id||'—',session=m=>m.client_session_id||m.session_id||'未记录';
  return `<h2>定时批次 · ${esc(r.day)}</h2>${r.metric?'':'<div class="notice">此批次为旧统计口径，缺少换算依据，隐藏不可比较的历史用量；迁移记录保留。</div>'}<p>开始：${date(r.started)} · 结束：${date(r.ended)} · ${esc(nightlyRunStatus(r))}</p><p>计划迁移 ${r.moves.length} 个，确认已迁移 ${r.moves.filter(m=>m.applied===true).length} 个，跳过 ${r.skipped.length} 项。</p><p class="hint">以下是执行当时保存的计划，表格中的“计划后”不等于全部实际执行。每个会话的执行结果见迁移清单。统计窗口：${date(r.window?.start)} 至 ${date(r.window?.end)}。</p>${r.reason?`<div class="notice warn">${esc(reasonLabels[r.reason]||'批次未完成')}</div>`:''}${r.summaries.map(g=>`${planningHint(g.planning)}${heavyHistory(g.planning)}<div class="table-wrap"><table><thead><tr><th>账号</th><th>计划前负载</th><th>固定负载</th><th>目标负载</th><th>计划后负载</th></tr></thead><tbody>${g.accounts.map(id=>`<tr><td>${esc(name(id))}</td><td>${referenceMoney(g.before[id])}</td><td>${referenceMoney(g.fixedLoad[id])}</td><td>${referenceMoney(g.target[id])}</td><td>${referenceMoney(g.after[id])}</td></tr>`).join('')}</tbody></table></div>`).join('')}<h3>迁移清单</h3>${r.moves.length?`<div class="table-wrap"><table><thead><tr><th>会话 / 员工</th><th>原账号 → 目标账号</th><th>历史负载</th><th>执行结果</th></tr></thead><tbody>${r.moves.map(m=>`<tr><td class="mono">${esc(session(m))}<small>${esc(m.member)}</small></td><td>${esc(name(m.from))} → ${esc(name(m.to))}</td><td>${referenceMoney(m.weight)}</td><td>${m.applied===null?'旧记录未保存结果':m.applied?'已迁移':'未执行'}</td></tr>`).join('')}</tbody></table></div>`:empty('本批次没有计划迁移')}<h3>跳过原因</h3>${r.skipped.length?r.skipped.map(m=>`<div class="mini-row"><span class="mono">${esc(m.session_id?session(m):m.accounts?.length?m.accounts.map(name).join(' / '):m.account?name(m.account):'账号组（旧记录未记录成员）')}</span><span>${esc(reasonLabels[m.reason]||'历史原因未记录')}</span></div>`).join(''):empty('没有跳过项')}<p class="hint">新批次负载为当时Standard参考USD及在途估计，不代表实际扣款或官方订阅额度。</p><div class="dialog-actions">${button('close','关闭','primary')}</div>`;
}
function sessionFiltersBar(){
  if(!state.capabilities?.sessionFilters)return '';const f=sessionsFilters,disabled=sessionsLoading?'disabled':'';
  const publicPoolOption=state.capabilities.companyPool&&!!managementIdentity&&departmentView!=='global';
  const selectedPool=publicPoolOption&&f.account==='company-pool';
  return `${sessionsLoadError?'<div class="notice warn" role="alert">读取失败，正在显示上次结果。'+button('retry-workspace','重新读取','secondary')+'</div>':''}<form id="session-filter-form" class="filter-grid history-filters"><label>员工 / 会话<input name="q" maxlength="100" value="${esc(f.q)}" placeholder="搜索员工名称或会话标识" ${disabled}></label><label>员工当前类型<select name="type" ${disabled}>${typeOptions(f.type,'全部使用类型',{current:true})}</select></label><label>绑定账号<select name="account" ${disabled}><option value="">全部账号</option>${publicPoolOption?`<option value="company-pool" ${selectedPool?'selected':''}>公司池</option>`:''}${state.accounts.map(a=>`<option value="${esc(a.id)}" ${f.account===a.id?'selected':''}>${esc(a.name)}</option>`).join('')}${f.account&&!selectedPool&&!state.accounts.some(a=>a.id===f.account)?`<option value="${esc(f.account)}" selected>已选账号（当前账号池不可用）</option>`:''}</select></label><label>访问状态<select name="status" ${disabled}><option value="">全部状态</option><option value="enabled" ${f.status==='enabled'?'selected':''}>允许访问</option><option value="disabled" ${f.status==='disabled'?'selected':''}>禁止访问</option></select></label><div class="filter-actions filter-grid-actions"><button class="primary" ${disabled}>查询</button>${button('sessions-filter-reset','清空筛选','secondary','',sessionsLoading)}</div></form>`;
}
function sessionPager(){
  const p=state.sessionsPagination||{page:sessionsPage,pageSize:sessionsPageSize,total:state.sessions.length,totalPages:1};
  const control=(label,page,disabled)=>`<button type="button" class="secondary" data-action="sessions-page" data-id="${page}" ${disabled||sessionsLoading?'disabled':''}>${label}</button>`;
  return `<div class="session-pager" aria-label="会话分页"><span class="hint">共 ${fmt(p.total)} 个会话 · 第 ${fmt(p.page)} / ${fmt(p.totalPages)} 页</span><div class="actions"><label class="page-size-control">每页<select id="session-page-size" aria-label="每页会话数" ${sessionsLoading?'disabled':''}>${PAGE_SIZES.map(n=>`<option value="${n}" ${n===p.pageSize?'selected':''}>${n} 条</option>`).join('')}</select></label>${control('首页',1,p.page<=1)}${control('上一页',p.page-1,p.page<=1)}${control('下一页',p.page+1,p.page>=p.totalPages)}${control('末页',p.totalPages,p.page>=p.totalPages)}</div></div>`;
}
let trendRead=null,trendPeriod=60;
function trendScope(){return JSON.stringify([authEpoch,departmentView,overviewTeamId()]);}
function currentTrend(){return trendRead?.scope===trendScope()?trendRead:null;}
function refreshOverviewMetrics(){
 if(!state?.capabilities?.overviewTrends){
  void loadOverviewCost();void loadOverviewCounts();void loadOverviewQuota();return;
 }
 if(!admin||tab!=='overview'||overviewType)return;
 const scope=trendScope(),prior=currentTrend();
 if(prior?.pending||prior?.revision===overviewCostRevision)return;
 trendRead?.controller.abort();
 const controller=new AbortController();
 const read=trendRead={controller,scope,pending:true,revision:overviewCostRevision,data:prior?.data};
 const current=()=>trendRead===read&&scope===trendScope()&&!controller.signal.aborted;
 api('/api/admin/state?view=overview-trends&people=none','GET',undefined,'',controller.signal,undefined,overviewScopeHeaders())
 .then(data=>{
  if(!current())return;
  if(data.view!=='overview-trends'||data.end-data.start!==604800000||!data.daily?.length||
     !data.hourly?.length||!data.halfHourly?.length||!data.totals||
     (data.quota&&(data.quota.window_end!==data.end||data.quota.used_usd!==data.totals.usd)))
   throw Error('统计窗口不一致');
  read.data=data;
 }).catch(()=>{if(current())read.failed=true;}).finally(()=>{
  read.pending=false;
  if(current()&&admin&&tab==='overview'&&!overviewType){read.revision=overviewCostRevision;render();}
 });
}
function trendTime(t,day=false){
 const time=new Date(t+28800000).toISOString();
 return day?time.slice(5,10).replace('-','/'):time.slice(11,16);
}
function trendGraph(data,today){
 const rows=today?(trendPeriod===60?data.hourly:data.halfHourly):data.daily;
 const period=today?trendPeriod*60000:86400000;
 const step=470/Math.max(1,rows.length-1),x=i=>rows.length===1?290:56+step*i;
 const partial=i=>i===0&&!today&&(data.start+28800000)%86400000!==0||
   i===rows.length-1&&data.end<rows[i].from+period;
 const series=[['requests','请求数（次）'],['usd','消耗（USD）']];
 const parts=[];
 const bounds=i=>[i===0?47:x(i)-step/2,i===rows.length-1?535:x(i)+step/2];
 rows.forEach((_,i)=>{
  const [l,r]=bounds(i);
  if(partial(i))parts.push(`<rect class="trend-partial" x="${l}" width="${r-l}" y="35" height="208"/>`);
 });
 for(const [k,[key,label]] of series.entries()){
  const max=Math.max(key==='usd'?0.04:4,...rows.map(v=>Number(v[key])));
  const unit=10**Math.floor(Math.log10(max/4)),tick=Math.ceil(max/4/unit)*unit;
  const y=row=>243-208*Number(row[key])/(4*tick);
  parts.push(`<g class="series-${k}"><title>${label}</title>`);
  for(let j=0;j<=4;j++){
   const pos=243-52*j;
   if(!k)parts.push(`<path d="M47 ${pos}H535" class="trend-grid"/>`);
   const value=tick*j;
   const mark=value>=1000?(value/1000).toFixed(1)+'k':Number(value.toFixed(2));
   parts.push(`<text x="${k?542:39}" text-anchor="${k?'start':'end'}" y="${pos+4}">${k?'$':''}${mark}</text>`);
  }
  parts.push(`<polyline points="${rows.map((row,i)=>x(i)+','+y(row)).join(' ')}"/>`);
  rows.forEach((row,i)=>{
   if(rows.length>1&&(!Number(row[key])||rows.length>24&&i!==rows.length-1))return;
   parts.push(`<circle cx="${x(i)}" cy="${y(row)}" r="${rows.length>24?2:3.8}"/>`);
  });
  parts.push('</g>');
 }
 rows.forEach((row,i)=>{
  const last=i===rows.length-1;
  const label=today?trendTime(row.from):last?'今天':trendTime(row.from,true);
  const end=rows[i+1]?.from??data.end;
  const tip=(today?'':label+' ')+trendTime(row.from)+' – '+(!last&&!today?'24:00':trendTime(end))+' · '+fmt(row.requests)+' 次 · '+referenceMoney(row.usd);
  if(!today||i%(trendPeriod===30?6:3)===0)
   parts.push(`<text x="${x(i)}" y="268" text-anchor="middle">${label}</text>`);
  const [l,r]=bounds(i);
  parts.push(`<g tabindex="0" class="trend-point" aria-label="${esc(tip)}"><rect x="${l}" y="32" width="${r-l}" height="218"/><text x="291" y="21" text-anchor="middle">${esc(tip)}</text></g>`);
 });
 return `<svg class="trend-plot" viewBox="0 0 586 282" aria-label="${today?'今日':'滚动 7 天'}请求数和额度消耗">${parts.join('')}</svg>`;
}
function trendPanel(data,today){
 const row=today?data.daily.at(-1):data.totals;
 const from=today?row.from:data.start;
 const range=today?'今天 00:00 至 '+trendTime(data.end):
  [from,data.end].map(t=>trendTime(t,true)+' '+trendTime(t)).join(' 至 ')+' · 168 小时';
 const controls=today?'<div class="trend-switch">'+[60,30].map(n=>`<button type="button" data-action="trend-period" data-id="${n}" aria-pressed="${n===trendPeriod}">${n===60?'1 小时':'30 分钟'}</button>`).join('')+'</div>':'<span class="hint">按日统计</span>';
 return panel(today?'今日趋势':'滚动 7 天趋势',`<div class="trend-summary"><div>请求数（次）</div><div>消耗（USD）</div></div>
  ${trendGraph(data,today)}<div class="trend-range"><span>${range}</span>${row.pending?'<span>'+fmt(row.pending)+' 笔无结算金额</span>':''}</div>`,controls);
}
function trendPanels(){
 const read=currentTrend(),data=read?.data;
 const notice=read?.failed?`<p role="alert">统计更新失败${data?'，保留上次结果':''} ${button('trend-retry','重试','text-button')}</p>`:'';
 if(!data)return notice||'<p role="status">正在加载趋势…</p>';
 return notice+'<div class="two-col overview-charts trend-panels">'+trendPanel(data,false)+trendPanel(data,true)+'</div><p class="hint">浅色区域表示不完整时段。今日用量已计入滚动 7 天。</p>';
}


function overviewQuotaScope(){
 return `${authEpoch}:${departmentView}`;
}
function overviewQuotaMarkup(){
 if(state.capabilities?.overviewTrends){
  const quota=currentTrend()?.data?.quota,card=departmentQuotaOverview(quota);
  if(!card)return '<div class="stat-label">部门滚动 7 天额度</div><div class="stat-value">—</div>';
  const percent=Number(quota.limit_usd)>0?Math.min(100,100*Number(quota.used_usd)/Number(quota.limit_usd)):null;
  return `<div class="stat-label">${card[0]}</div><div class="stat-value">${card[1]}</div>${percent===null?"":'<progress class="trend-progress" max="100" value="'+percent+'" aria-label="额度使用比例"></progress>'}<small>${todayMetric('usd')} · ${card[2]}</small>`;
 }
 const read=overviewQuotaRead?.scope===overviewQuotaScope()?overviewQuotaRead:null;
 const card=departmentQuotaOverview(read?.data||state.department_daily_quota);
 if(card){const [label,value,hint]=card;return `<div class="stat-label">${label}</div><div class="stat-value">${value}</div><small>${hint}</small>${read?.failed?button('overview-quota-retry','重试更新','text-button'):''}`;}
 return `<div class="stat-label">部门滚动 7 天额度</div>${read?.failed?button('overview-quota-retry','重试读取','text-button'):'<div class="stat-value" aria-label="等待部门额度">—</div>'}`;
}
async function loadOverviewQuota({retry=false}={}){
 if(!admin||tab!=='overview'||overviewType||!state?.overviewCountsPending||!state.capabilities?.departmentDailyQuota||departmentView==='global')return;
 const scope=overviewQuotaScope(),previous=overviewQuotaRead?.scope===scope?overviewQuotaRead:null;
 if(previous?.pending||!retry&&previous?.observedAt===state.observedAt)return;
 overviewQuotaRead?.controller.abort();
 const read={scope,observedAt:state.observedAt,controller:new AbortController(),pending:true,data:previous?.data};
 overviewQuotaRead=read;
 const current=()=>overviewQuotaRead===read&&!read.controller.signal.aborted&&overviewQuotaScope()===scope;
 try{
  const data=await api('/api/admin/departments/'+encodeURIComponent(departmentView)+'/daily-quota','GET',undefined,'',read.controller.signal);
  if(!current())return;
  if(data.department_id!==departmentView||data.window_kind!=='rolling_7d'||
    !Number.isSafeInteger(data.window_start)||!Number.isSafeInteger(data.window_end)||
    data.window_end-data.window_start!==7*24*60*60*1000)throw Error('部门额度窗口不一致');
  read.data=data;
 }catch(error){if(current())read.failed=true;}
 finally{
  read.pending=false;
  const card=$('#overview-department-quota');
  if(card&&current())card.innerHTML=overviewQuotaMarkup();
 }
}
function overviewTeamId(){return companyOverview()&&overviewTeamCatalog?.epoch===authEpoch?overviewTeam:'';}
function overviewScopeHeaders(){
 const team=overviewTeamId();return team?{'X-Harbor-Department':team}:undefined;
}
function invalidateOverviewTeamCatalog(){
 if(overviewTeamCatalog?.epoch===authEpoch)overviewTeamCatalog={...overviewTeamCatalog,stale:true};
}
function selectOverviewTeam(id){
 stopOverviewReads();overviewTeam=id;
 overviewCountsData=null;overviewCountsError=null;overviewCountsKey='';
 overviewCostData=null;overviewCostError='';overviewCostKey='';
}
async function loadOverviewTeams({retry=false}={}){
 if(!companyOverview()||!['overview','requests'].includes(tab))return;
 const previous=overviewTeamCatalog?.epoch===authEpoch?overviewTeamCatalog:null;
 if(previous&&!previous.stale&&(!retry||!previous.error))return;
 const catalog={epoch:authEpoch,rows:previous?.rows??[]};overviewTeamCatalog=catalog;
 if(!previous&&overviewTeam)selectOverviewTeam('');
 try{
  const rows=[];let next;
  do{
   const page=await api('/api/admin/departments'+departmentPageQuery(next,100)+'&quota_view=policy');
   if(overviewTeamCatalog!==catalog||authEpoch!==catalog.epoch)return;
   rows.push(...page.rows);next=page.next;
  }while(next);
  catalog.rows=rows;
  if(overviewTeam&&!rows.some(row=>row.id===overviewTeam&&row.enabled))selectOverviewTeam('');
 }catch(error){if(overviewTeamCatalog===catalog)catalog.error=error.message;}
 if(overviewTeamCatalog===catalog&&companyOverview()&&['overview','requests'].includes(tab))render();
}
function requestTeams(){return (overviewTeamCatalog?.epoch===authEpoch?overviewTeamCatalog.rows:[]).map(({id,name})=>[id,name]);}
function teamDirectoryRetry(){
 return overviewTeamCatalog?.epoch===authEpoch&&overviewTeamCatalog.error?
  `<span class="hint" role="status">无法读取团队</span>${button('retry-team-directory','重试','secondary')}`:'';
}
function companyOverviewTeamFilter(){
 const catalog=overviewTeamCatalog?.epoch===authEpoch?overviewTeamCatalog:null;
 return '<select id="overview-team" aria-label="团队"><option value="">全公司</option>'+
  (catalog?.rows||[]).filter(row=>row.enabled).map(row=>`<option value="${esc(row.id)}" ${overviewTeamId()===row.id?'selected':''}>${esc(row.name)}</option>`).join('')+
  '</select>'+teamDirectoryRetry();
}
function currentOverviewCounts(){
 return overviewCountsData?.scope===overviewCostWindowScope()?overviewCountsData.data:null;
}
async function loadOverviewCounts(){
 if(!admin||tab!=='overview'||overviewType||!state?.overviewCountsPending&&!overviewTeamId())return;
 const scope=overviewCostWindowScope(),key=`${scope}:${state.observedAt}`;
 if(overviewCountsKey===key||overviewCountsController?.scope===scope)return;
 overviewCountsController?.abort();
 const controller=new AbortController(),epoch=authEpoch;
 controller.scope=scope;overviewCountsController=controller;overviewCountsKey=key;
 const current=()=>!controller.signal.aborted&&epoch===authEpoch&&scope===overviewCostWindowScope();
 try{
  const data=await api('/api/admin/state?view=overview-counts&people=none','GET',undefined,'',controller.signal,undefined,overviewScopeHeaders());
  if(!current())return;
  if(data.view!=='overview-counts'||data.usageWindow?.start!==state.usageWindow?.start||data.usageWindow?.end!==state.usageWindow?.end||!data.totals||!Array.isArray(data.daily))throw Error('请求统计窗口不一致');
  overviewCountsData={scope,data};overviewCountsError=null;
 }catch{if(current())overviewCountsError={scope};}
 finally{
  if(overviewCountsController===controller)overviewCountsController=null;
  if(current()&&tab==='overview'&&!overviewType){
   const summary=$('#overview-request-total'),chart=$('#overview-request-chart');
   if(summary)summary.innerHTML=overviewRequestTotal();
   if(chart){
    chart.innerHTML=overviewRequestChart();
    for(const bar of chart.querySelectorAll?.('[data-height]')||[])bar.style.height=bar.dataset.height+'%';
   }
  }
 }
}
function overviewActivity(){
 return (state.overviewCountsPending||overviewTeamId())?currentOverviewCounts():state;
}
function todayMetric(key){
 const row=currentTrend()?.data?.daily.at(-1);
 if(!row)return '';
 return `今日 <b>${key==='usd'?referenceMoney(row.usd):fmt(row.requests)+' 次'}</b>`;
}
function overviewRequestTotal(){
 const total=state.capabilities?.overviewTrends?currentTrend()?.data?.totals:overviewActivity()?.totals;
 return `<div class="stat-label">${state.capabilities?.overviewTrends?'滚动 7 天请求数':'近7天请求总数'}</div><div class="stat-value">${total?fmt(total.requests):'—'}</div>${total?'<small>'+(state.capabilities?.overviewTrends?todayMetric('requests')+' · 7 天':'')+'成功 '+fmt(total.success)+' 次</small>':''}`;
}
function overviewRequestChart(){
 const activity=overviewActivity();
 const feedback=(state.overviewCountsPending||overviewTeamId())&&overviewCountsError?.scope===overviewCostWindowScope()? `<p role="alert" class="hint">请求统计暂未更新${activity?'，下方保留上次结果':''} ${button('overview-counts-retry','重试','text-button')}</p>`:'';
 if(!activity)return feedback||'<p role="status" class="hint">加载请求统计中…</p>';
 const start=state.usageWindow?.start??Date.now()-6*86400000;
 const days=Array.from({length:7},(_,i)=>{
  const day=new Date(start+i*86400000).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
  const row=activity.daily.find(x=>x.day===day);
  return {day,requests:Number(row?.requests??0)};
 });
 const maximum=Math.max(1,...days.map(day=>day.requests));
 return feedback+`<div class="chart">${days.map(d=>`<div class="bar-col"><div class="bar-plot"><div class="bar" data-height="${d.requests/maximum*100}"><span class="chart-label">${fmt(d.requests)}</span></div></div><small>${d.day.slice(5).replace('-','/')}</small></div>`).join('')}</div><small class="hint chart-footnote" aria-hidden="true"></small>`;
}
function overviewCostScope(){return `${overviewCostWindowScope()}:${overviewCostRevision}:${state?.totals?.requests}`;}
function overviewCostWindowScope(){return `${authEpoch}:${overviewTeamId()}:${state?.usageWindow?.start}:${state?.usageWindow?.end}`;}
function overviewCostSnapshot(){
 return overviewCostData??(!overviewTeamId()&&state?.daily?.some(row=>row.standard)?{usageWindow:state.usageWindow,daily:state.daily}:null);
}
function overviewCostTotal(){
 if(state.capabilities?.overviewTrends)return `<div class="stat-label">滚动 7 天消耗（USD）</div><div class="stat-value">${referenceMoney(currentTrend()?.data?.totals.usd)}</div><small>${todayMetric('usd')}</small>`;
 const snapshot=overviewCostSnapshot();
 let total=null;
 if(snapshot){
  const priced=snapshot.daily.filter(row=>row.standard?.total!=null);
  if(priced.length||!snapshot.daily.length)total=priced.reduce((sum,row)=>sum+Number(row.standard.total),0);
 }
 const partial=snapshot?.daily.some(({standard})=>referenceNeedsReview(standard));
 return '<div class="stat-label">近7天消耗（USD）</div><div class="stat-value">'+referenceMoney(total)+'</div>'+
  (overviewCostError&&snapshot?'<small>上次成功读取</small>':partial?'<small>含待核对记录</small>':'');
}
function overviewCostChart(){
 const snapshot=overviewCostSnapshot();const failure=overviewCostError?`<p class="notice warn" role="alert">消耗更新失败：${esc(overviewCostError)}${snapshot?'；下方保留上次成功结果。':''}</p>${button('overview-cost-retry','重试消耗统计','secondary')}`:'';if(!snapshot)return failure||'<div class="chart cost-chart" role="status" aria-label="正在加载消耗统计">正在加载…</div>';
 const days=Array.from({length:7},(_,i)=>{const day=new Date(snapshot.usageWindow.start+i*86400000).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'}),row=snapshot.daily.find(value=>value.day===day);return {day,value:row?row.standard?.total:0,coverage:row?referenceCoverage(row.standard):'',needsReview:referenceNeedsReview(row?.standard)};}),maximum=Math.max(0,...days.map(day=>Math.max(0,Number(day.value)||0)));
 return failure+`<div class="chart cost-chart" aria-label="近7天Standard参考消耗USD">${days.map(day=>`<div class="bar-col" title="${esc(day.day+' · '+referenceMoney(day.value)+(day.coverage?' · '+day.coverage:''))}"><div class="bar-plot"><div class="bar" data-height="${maximum?Math.max(0,Number(day.value)||0)/maximum*100:0}"><span class="chart-label">${referenceMoney(day.value)}${day.needsReview?'*':''}</span></div></div><small>${day.day.slice(5).replace('-','/')}</small></div>`).join('')}</div><small class="hint chart-footnote">${days.some(day=>day.needsReview)?'* 含待核对记录':''}</small>`;
}
async function loadOverviewCost(){
 if(!admin||tab!=='overview'||overviewType||!state?.capabilities?.overviewCost)return;
 const key=overviewCostScope();if(overviewCostKey===key&&(overviewCostData||overviewCostController||overviewCostError))return;
 const windowScope=overviewCostWindowScope();
 // A normal overview refresh must not repeatedly cancel a slower cost read.
 // Only an identity or date-window change invalidates its result.
 if(overviewCostController?.windowScope===windowScope)return;
 overviewCostController?.abort();const controller=new AbortController(),epoch=authEpoch;controller.windowScope=windowScope;overviewCostController=controller;overviewCostKey=key;
 try{const data=await api('/api/admin/state?view=overview-cost&people=none','GET',undefined,'',controller.signal,undefined,overviewScopeHeaders());if(controller.signal.aborted||epoch!==authEpoch||windowScope!==overviewCostWindowScope())return;
  if(data.view!=='overview-cost'||!Array.isArray(data.daily)||data.usageWindow?.start!==state.usageWindow?.start||data.usageWindow?.end!==state.usageWindow?.end)throw Error('消耗统计窗口不一致');overviewCostData=data;overviewCostError='';
 }catch(error){if(!controller.signal.aborted&&epoch===authEpoch&&windowScope===overviewCostWindowScope())overviewCostError=error.message;}
 finally{if(overviewCostController===controller){overviewCostController=null;const target=$('#overview-cost-chart');if(!target&&admin&&tab==='overview'&&!overviewType&&windowScope===overviewCostWindowScope())render();if(target&&admin&&tab==='overview'&&!overviewType&&windowScope===overviewCostWindowScope()){target.innerHTML=overviewCostChart();const total=$('#overview-cost-total');if(total&&companyOverview())total.innerHTML=overviewCostTotal();for(const bar of target.querySelectorAll?.('[data-height]')||[])bar.style.height=bar.dataset.height+'%';}}}
}
function render(){
  rememberWorkspacePage();
  syncWorkspaceLoadingMask();
  if(departmentPageActive()){renderDepartmentPage();if(departmentPage?.epoch!==authEpoch)void loadDepartmentPage({reset:true});else if(!departmentPage.loading&&departmentPage.rows.some(row=>row.daily_quota?.usage_pending&&!row.daily_quota.usage_failed))void loadDepartmentPageUsage(departmentPage,departmentPage.usagePath);return;}
  if(admin&&managementIdentity?.business_available===false){showShell();$('#content').inert=false;$('#content').innerHTML='<section class="panel"><p>当前团队已停用</p>'+(companyManagement()?button('department-home','返回公司视图','primary'):button('department-picker','团队管理','primary'))+'</section>';return;}
  if(admin)syncPageReadFeedback();
  if(!admin&&tab!=='playground'){showLogin();return;}
  if(admin){showShell();document.querySelectorAll('[data-tab]').forEach(el=>el.classList.toggle('active',el.dataset.tab===navigationTab()));}
  if(admin&&(initialLoadError||!pageDataReady())){
    preservePageWhileReading();
    if(initialLoadError){showShell();$('#content').inert=false;$('#content').innerHTML=`<section class="initial-state-error" role="alert"><p>工作空间读取失败</p><p class="hint">${esc(initialLoadError)}</p>${button('retry-workspace','重新读取','primary')}</section>`;}
    return;
  }
  $('.page')?.classList.toggle('overview-page',admin&&tab==='overview');
  if(tab!=='accounts')stopExtraPool();
  showShell();document.querySelectorAll('[data-tab]').forEach(el=>el.classList.toggle('active',el.dataset.tab===navigationTab()));const crumb=$('#crumb');if(crumb)crumb.textContent=tab==='accounts'?accountPoolLabel():labels[tab];
  const showGuide=tab==='playground'&&admin&&connectionView==='guide';
  const showDepartments=tab==='playground'&&canManageDepartments()&&connectionView==='departments';
  updatePageReadFeedback(false);renderedPageScope=pageScope();$('#content').inert=false;$('#content').setAttribute?.('aria-busy','false');
  let html='';
  if(tab==='overview'){
    if(companyOverview())overviewType='';
    const active=state.accounts.filter(a=>a.enabled&&a.state==='ready').length;
    const businessScope=managementIdentity&&departmentView!=='global'?'当前部门':'全公司';
    const showTrend=state.capabilities?.overviewTrends&&!overviewType;
    const accountHint=showTrend&&Number.isInteger(state.companyAccountTotal)&&Number.isInteger(state.companyAccountAvailable)?
      fmt(state.companyAccountTotal-state.companyAccountAvailable)+' 个暂不可用':'';
    const stats=[companyOverview()?['当前团队数',state.departmentCount==null?'—':fmt(state.departmentCount),showTrend?'全公司':'']:['员工（'+businessScope+'）',fmt(state.memberCount??state.members.length),'']];
    if(companyPoolAvailable())stats.unshift([showTrend?'公司公共池可用账号':'可用账号（公司公共池）',state.companyAccountTotal==null?'—':
      `${fmt(state.companyAccountAvailable)} <span class="muted">/ ${fmt(state.companyAccountTotal)}</span>`,accountHint]);
    else if(!managementIdentity||departmentView==='global')stats.unshift(['可用账号（'+businessScope+'）',`${active} <span class="muted">/ ${state.accounts.length}</span>`,'']);
    const trends=state.capabilities?.overviewTrends;
    const splitQuota=!overviewType&&(trends||state.overviewCountsPending)&&state.capabilities?.departmentDailyQuota&&departmentView!=='global';
    const quotaCard=!overviewType&&departmentQuotaOverview(state.department_daily_quota);
    if(quotaCard&&!splitQuota)stats.unshift(quotaCard);
    const stat=([label,value,hint])=>`<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div>${hint?'<small>'+hint+'</small>':''}</div>`;
    const summary=overviewType?'':`<div class="stat" id="overview-request-total">${overviewRequestTotal()}</div>${companyOverview()?'<div class="stat" id="overview-cost-total">'+overviewCostTotal()+'</div>':stat(['处理中 / 排队',`${fmt(state.busy)} / ${fmt(state.queue)}`,''])}`;
    const quota=splitQuota?`<div class="stat" id="overview-department-quota">${overviewQuotaMarkup()}</div>`:'';
    const at=showTrend&&currentTrend()?.data?.end;
    const updated=at?`<small class="trend-updated">更新于 ${trendTime(at,true)} ${trendTime(at)} · 北京时间</small>`:'';
    html=`<div class="page-toolbar overview-controls">${showTrend?'<h1>运行总览</h1>':''} ${companyOverview()?`<div class="filter-grid overview-filters">${companyOverviewTeamFilter()}</div>`:state.capabilities?.typeStatistics?`<div class="filter-grid overview-filters"><select id="overview-type" aria-label="使用类型">${typeOptions(overviewType,businessScope+'全部类型')}</select></div>`:''}${updated}</div><div class="stats${showTrend?' trend-stats':''}">${summary}${quota}${stats.map(stat).join('')}</div>`;
    if(!overviewType&&trends)html+=trendPanels();
    else if(!overviewType)html+=`<div class="two-col overview-charts">${panel('最近 7 天请求',`<div class="panel-body" id="overview-request-chart">${overviewRequestChart()}</div>`,'<span class="hint">北京时间 · 请求数</span>')}${(state.capabilities?.overviewCost||overviewCostData||overviewCostError||state.daily.some(row=>row.standard))?panel('最近 7 天消耗',`<div class="panel-body" id="overview-cost-chart">${overviewCostChart()}</div>`,'<span class="hint">Standard · USD</span>'):''}</div>`;
    if(overviewType)html+=overviewStatisticsSection();
  }
  if(tab==='members')html=pagedPeople()?pagedMembersSection():heading('PEOPLE & ACCESS','员工与密钥','',memberManagementActions())+panel('员工列表',memberTable(state.members),`<span class="hint">${state.members.length} 位员工</span>`);
  if(tab==='accounts')html=packagePoolSection();
  if(tab==='sessions'&&sessionSnapshotExpired())html=heading('USAGE DATA','使用数据','')+recordTabs()+panel('近7天活动会话',loadingRegion('<p class="hint">统计窗口已更新，请重新读取会话。</p>'+button('retry-workspace','重新读取','secondary'),pageRefreshing(),'正在读取会话…','state-page-results'));
  else if(tab==='sessions')html=heading('USAGE DATA','使用数据','')+recordTabs()+sessionFiltersBar()+panel('近7天活动会话',loadingRegion((state.sessions.length?`<div class="table-wrap"><table><thead><tr><th>Codex Session / 员工</th><th>绑定账号</th><th${state.capabilities?.sessionListMetadata?' title="请求数随打开页面、切页、筛选或手动刷新更新"':''}>近7天请求数${state.capabilities?.sessionListMetadata?`<span id="session-count-feedback">${sessionCountFeedback(state)}</span>`: ''}</th><th>最近活动</th><th>操作</th></tr></thead><tbody>${state.sessions.map(s=>`<tr><td class="mono">${esc(sessionDisplayId(s))}<small>${esc(s.member_name)}</small></td><td>${esc(s.account_name)}</td><td data-session-request-count="${esc(s.id)}">${Number.isSafeInteger(s.request_count)?fmt(s.request_count):'—'}</td><td>${date(s.updated)}</td><td>${button('session-actions','管理会话','table-button',s.id,sessionsLoading||!!sessionsLoadError)}</td></tr>`).join('')}</tbody></table></div>`:empty(state.capabilities?.sessionFilters&&Object.values(sessionsFilters).some(Boolean)?'没有符合筛选条件的会话。':'发送第一条请求后自动创建会话。'))+sessionPager(),sessionsLoading||pageRefreshing(),'正在读取会话…','sessions-results'));
  if(tab==='requests'){
    const rows=pagedPeople()?usageRows():usageRows().filter(k=>!requestFilter||k.member_name.includes(requestFilter)||(k.full_key||k.prefix).includes(requestFilter));
    html=heading('USAGE DATA','使用数据','')+recordTabs(recordView==='usage'?`<input id="request-filter" placeholder="搜索员工或 Key" value="${esc(requestFilter)}" aria-label="搜索员工或 Key">`:'');
    if(recordView==='usage')html+=panel(recentUsageTitle(),loadingRegion(usageTable(rows)+(pagedPeople()?keyUsagePager():''),keyUsageLoading||!pagedPeople()&&pageRefreshing(),'正在读取用量…','key-usage-results'));
    if(recordView==='requests')html+=requestsSection();
    if(recordView==='types'&&canReadUsageTypes())html+=typeStatisticsSection();
    if(recordView==='recordings'&&recordingAdminVisible())html+=recordingAdminSection();
  }
  if(tab==='history'&&canReadSystemHistory())html=heading('SYSTEM MANAGEMENT','系统管理','')+connectionTabs()+historySection();
  if(tab==='playground'&&!showGuide&&!showDepartments){
    const visibleModels=testModels.filter(({id})=>platformModelEnabled(id));
    const selectedModel=visibleModels.some(({id})=>id===chatModel);
    html=heading('SYSTEM MANAGEMENT',admin?'系统管理':'接入与测试','')+(admin?connectionTabs():'')+`<div class="chat-layout"><section class="panel"><div class="chat-controls"><h2>连接设置</h2><label>员工 API Key<input id="test-key" type="password" autocomplete="off" placeholder="hg_…" value="${esc(testKey)}" ${sending?'disabled':''}></label><button class="secondary" id="check-key" ${sending?'disabled':''}>读取可用模型与用量</button><div id="my-quota" class="details-line"></div><label>模型<select id="chat-model" ${sending?'disabled':''}><option value="" ${selectedModel?'':'selected'}>${testCatalogRead?.version===testDirectoryVersion?'正在读取模型…':visibleModels.length?'请选择模型':'先读取可用模型'}</option> ${visibleModels.map(({id})=>`<option value="${esc(id)}" ${id===chatModel?'selected':''}>${esc(platformModelLabel(id))}</option>`).join('')}</select></label>${testSubscriptionControl()}${button('clear-chat','＋ 新建会话','text-button')}${selectedModel&&chatSession?`<p class="hint mono">${esc(chatSession)}</p>`:''}</div></section><section class="panel"><div class="panel-heading"><h2>对话测试</h2></div><div class="chat-log" id="chat-log">${renderChat(selectedModel)}</div><form class="composer" id="chat-form"><textarea id="prompt" placeholder="输入测试问题" aria-label="消息" required ${sending?'disabled':''}>${esc(draft)}</textarea><div class="composer-bottom"><span class="hint">${sending?'正在等待回复，最长约 2 分钟…':'请求会产生实际用量'}</span><button class="primary" ${sending?'disabled':''}>${sending?'处理中…':'发送请求 ↗'}</button></div></form></section></div>`;
  }
  if(showDepartments)html=connectionTabs()+panel('部门管理',departmentManagementContext());
  if(showGuide)html=heading('SYSTEM MANAGEMENT','系统管理','')+connectionTabs();
  if(showGuide)html+=`<details class="guide-notice"><summary>使用前告知：平台可能记录设备及对话信息</summary>${accessDataNotice()}</details>`;
  if(showGuide&&platformEnabled('openai'))html+=panel('Codex Windows / WSL 接入',`<div class="panel-body"><p>下载与运行 Codex 的环境对应的脚本。运行后粘贴员工 Key，完成配置后完全退出并重启 Codex。</p><details><summary>手动配置</summary>${codexGuide(state.endpoint)}</details></div>`);
  if(showGuide&&platformEnabled('openai'))html+=panel('image2 图片生成与编辑（测试接入）',imageGuide(state.endpoint));
  if(showGuide&&Array.isArray(state.enabledPlatforms)&&platformEnabled('gemini'))html+=panel('Google Antigravity 接入',`<div class="panel-body">${geminiAccessGuide(state.endpoint)}</div>`);
  if(showGuide&&Array.isArray(state.enabledPlatforms)&&!state.enabledPlatforms.length)html+=panel('接入说明',empty('当前没有启用的接入平台。'));
  $('#content').innerHTML=html;syncLoadingRegions();document.querySelectorAll('[data-height]').forEach(el=>el.style.height=el.dataset.height+'%');document.querySelectorAll('[data-width]').forEach(el=>el.style.width=el.dataset.width+'%');
  bindHistoryForm();bindRequestFilters();bindTypeStatistics();bindRecordingAdmin();bindPackagePool();void loadOverviewTeams();refreshOverviewMetrics();
  if(tab==='playground'&&!showGuide&&!showDepartments){$('#chat-form').onsubmit=sendChat;$('#check-key').onclick=checkKey;$('#test-key').oninput=e=>{setTestKey(e.target.value);$('#chat-model').innerHTML='<option value="">先读取可用模型</option>';$('#my-quota').textContent='';$('#chat-log').innerHTML=renderChat();};$('#prompt').oninput=e=>draft=e.target.value;$('#chat-model').onchange=e=>{if(sending)return;chatModel=e.target.value;chat=[];chatSession='';render();};const subscription=$('#test-subscription-account');if(subscription){subscription.onchange=e=>{if(sending)return;if(testSubscriptionAccount===e.target.value)return;
    testSubscriptionAccount=e.target.value;testDirectoryVersion++;testModels=[];chatModel='';chat=[];chatSession='';
    if(testKey)void checkKey();else render();};void loadTestSubscriptions();}$('#chat-log').scrollTop=$('#chat-log').scrollHeight;}
  if(tab==='sessions'&&!sessionSnapshotExpired()&&state.capabilities?.sessionFilters)$('#session-filter-form').onsubmit=async event=>{event.preventDefault();if(sessionsLoading)return;const form=new FormData(event.target);sessionsFilters=Object.fromEntries(['q','type','account','status'].map(key=>[key,String(form.get(key)||'').trim()]));sessionsPage=1;sessionsLoading=true;render();await refresh();};
  if(tab==='sessions'&&!sessionSnapshotExpired()){$('#session-page-size').onchange=async e=>{if(sessionsLoading)return;sessionsPageSize=Number(e.target.value);sessionsPage=1;sessionsLoading=true;render();await refresh();};}
  if(tab==='requests'&&recordView==='usage'){$('#request-filter').onchange=e=>{requestFilter=e.target.value;if(pagedPeople()){keyUsagePage=1;void loadKeyUsage();}else render();};}
  if(tab==='members'&&pagedPeople())bindMemberFilters();
}
function accessDataNotice(){return `<div class="panel-body"><p>使用 Harbor 时，平台可能记录以下信息，供公司授权管理员进行使用管理、审计和故障排查：</p><ul><li>身份与请求信息：员工与 Key 标识、时间、来源 IP、客户端信息、模型、状态、耗时、用量和参考消耗。</li><li>设备信息：启用设备登记或认证时，可记录设备名称、系统／客户端信息、安装标识、设备指纹及认证状态；通过新版脚本的兼容接入可上报 Harbor 专用安装标识和系统类型，供管理员查看请求来源。</li><li>对话与工作记录：开启正文及上下文采集时，可记录用户消息、模型回复、工具调用及返回（包括命令、补丁和工具结果中携带的文本、代码和文件片段）、公开推理摘要，以及请求中实际包含的历史消息、指令和工具定义。</li><li>附件信息：可能记录附件名称、类型、大小、摘要或引用等元信息；不保存原始附件二进制、隐藏推理或不透明的加密推理。</li></ul><p>实际记录范围受平台配置、客户端和上游返回内容限制，不代表能够获取设备上的全部文件或完整操作。平台对采集副本进行脱敏和加密，但无法保证所有敏感内容均被识别；请勿提交未获授权的密码、个人信息或公司资料。请求仍会发送至对应的上游 AI 服务。</p><p>正文按公司设置的保留期保存，也可设置无限期；页面查询范围不等于数据保存期限，更早数据可能仍在数据库中。具体用途、访问权限、保存期限及删除要求，请向公司管理员确认。本文档不包含实际访问 Key，请通过公司指定渠道单独领取。</p></div>`;}
function windowsModelCatalogCommand(catalog){return `& {
    if (-not $env:HARBOR_API_KEY) { throw '请先在此 PowerShell 中设置员工 Key' }
    $codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
    $catalogFile = Join-Path $codexHome 'harbor-models.json'
    $app = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1
    $cli = if ($app) { Join-Path $app.InstallLocation 'app/resources/codex.exe' } else { (Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
    if (-not $cli) { throw '找不到 Codex，请先安装客户端后重试' }
    $version = & $cli --version
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^codex-cli ([0-9]+[.][0-9]+[.][0-9]+(?:-[A-Za-z0-9-]+(?:[.][A-Za-z0-9-]+)*)?)(?: |$)') { throw '无法识别客户端版本，请升级 Codex 后重试' }
    $clientVersion = $Matches[1]
    $catalogUrl = '${catalog.replaceAll("'","''")}' + '?client_version=' + [Uri]::EscapeDataString($clientVersion)
    $response = Invoke-WebRequest -UseBasicParsing $catalogUrl -Headers @{Authorization="Bearer $env:HARBOR_API_KEY"} -ErrorAction Stop
    $catalog = $response.Content | ConvertFrom-Json -ErrorAction Stop
    if (-not $catalog.models -or @($catalog.models | Where-Object { -not $_.slug }).Count) { throw '没有可写入的 Codex 模型目录' }
    [IO.File]::WriteAllText($catalogFile, $response.Content, [Text.UTF8Encoding]::new($false))
    $catalog.models | Select-Object -ExpandProperty slug
    'model_catalog_json = ' + (ConvertTo-Json -InputObject $catalogFile -Compress)
}`;}
function codexGuide(endpoint,{showCatalogCommand=true}={}){
 const catalog=endpoint.replace(/\/$/,'')+'/codex/models';
 return `<div class="panel-body"><p>在实际运行 Codex 的环境合并以下配置。Windows 默认使用 <code>%USERPROFILE%&#92;.codex&#92;config.toml</code>，WSL 默认使用 <code>~/.codex/config.toml</code>。顶层键放在第一个表头之前。</p><pre class="code">model = "gpt-6.2-sol"
model_provider = "harbor"
web_search = "disabled"

[model_providers.harbor]
name = "Harbor"
base_url = ${esc(JSON.stringify(endpoint))}
model_catalog_url = ${esc(JSON.stringify(catalog))}
wire_api = "responses"
env_key = "HARBOR_API_KEY"
requires_openai_auth = false
supports_websockets = false

[features]
memories = false

[memories]
generate_memories = false
use_memories = false</pre><p>把员工 Key 设为客户端进程的 <code>HARBOR_API_KEY</code>，删除或注释已有顶层 <code>model_catalog_json</code>，再完全退出并重启 Codex。桌面端启动时会带员工 Key 自动读取 Harbor 的目录。上游更新后若菜单仍显示旧列表，完全退出并重新打开 Codex。公网优先使用管理员提供的 HTTPS 地址，设备接入时两个 URL 都使用本机设备入口。</p>${showCatalogCommand?`<details><summary>旧版 Codex 不支持远程目录时</summary><p>升级桌面端，或在 Windows PowerShell 下载临时目录，将命令输出的 <code>model_catalog_json</code> 放到第一个表头之前并重启。</p><pre class="code">${esc(windowsModelCatalogCommand(catalog))}</pre></details>`:''}<p>文件读写和命令在客户端执行，网关只转发请求。</p></div>`;}
function accessGuideDocument(endpoint){
 const target=new URL(endpoint);if(!['http:','https:'].includes(target.protocol)||target.username||target.password||target.search||target.hash)throw Error('接入地址无效，请联系管理员');
 return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Harbor 接入说明</title><style>body{font-family:system-ui,'Microsoft YaHei',sans-serif;max-width:960px;margin:32px auto;padding:0 24px;color:#22352f;line-height:1.75}h1{font-size:26px}h2{font-size:20px;margin-top:32px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f4f6f4;padding:16px;border-radius:8px}li{margin:8px 0}label{display:block;font-weight:600}</style></head><body><h1>Harbor 接入说明</h1><h2>使用前告知</h2>${accessDataNotice()}<h2>Codex Windows / WSL 接入</h2>${codexGuide(target.href.replace(/\/$/,''))}<h2>image2 图片生成与编辑（测试接入）</h2>${imageGuide(target.href.replace(/\/$/,''))}</body></html>`;
}
function platformGettingStarted(endpoint,company){
 const origin=new URL(endpoint).origin,catalog=endpoint.replace(/\/$/,'')+'/codex/models';
 const windowsKey='$harborKey = Read-Host "粘贴员工 Key（只粘贴 Key 本身）" -AsSecureString\n$env:HARBOR_API_KEY = [System.Net.NetworkCredential]::new("", $harborKey).Password\nRemove-Variable harborKey';
 const linuxKey='read -rsp "粘贴员工 Key（只粘贴 Key 本身）: " HARBOR_API_KEY\nprintf "\\n"\nexport HARBOR_API_KEY';
 const windowsCatalog=windowsModelCatalogCommand(catalog);
 const linuxCatalog=`if client_output=$(codex --version) && [[ $client_output =~ ^codex-cli[[:space:]]+([0-9]+[.][0-9]+[.][0-9]+(-[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*)?)([[:space:]]|$) ]]; then
  curl --fail --silent --show-error --get --data-urlencode "client_version=\${BASH_REMATCH[1]}" -H "Authorization: Bearer $HARBOR_API_KEY" ${JSON.stringify(catalog)} -o "\${CODEX_HOME:-$HOME/.codex}/harbor-models.json"
else
  echo '无法识别客户端版本，请安装或升级 WSL 中的 Codex 后重试' >&2
fi`;
 const adminSteps=company?`<p>用公司管理员登录凭据打开 <code>${esc(origin)}</code>，在左侧确认当前范围为公司。公司凭据用于后台操作，员工 Key 用于模型调用，上游官方凭据用于添加账号。使用 VPN 或代理时，将 Harbor 服务器 <code>${esc(new URL(endpoint).hostname)}</code> 设为直连（DIRECT）。</p>
 <h3>1. 准备公司公共账号</h3><p>进入“公司账号池 → 添加公司公共账号”。选“Codex 订阅”时填写名称并保存，从账号管理进入官方登录，完成授权后返回核对状态。选“官方 API Key”时填写名称及官方 Key，保存后检查账号可用状态。需要调整订阅账号分配时，可在公司账号池设置公共池订阅权重和转移时点。</p>
 <h3>2. 创建部门并分配可用额度</h3><p>在“系统管理 → 部门管理”创建部门，为该部门签发管理 Key，并通过安全渠道交付给负责人。按业务需要设置部门 7 日上限和池占比。修改公司池占比时，可在“池占比”内核对现用模型。</p>
 <h3>3. 完成团队交付和首次调用</h3><p>在部门列表点击“进入团队”，确认侧栏显示对应团队。通过“员工与密钥”创建员工 Key，核对模型权限、共享限额和有效期。从“系统管理 → 接入说明”下载 Windows 接入脚本，安全地单独交付员工 Key。员工完成下面的客户端接入并发起一次请求后，在该团队的请求明细核对结果。</p>`:
 `<p>先看角色：管理员完成第1—3步；普通员工领取员工 Key 后从第4步开始。三种用途先分清：团队／管理员登录密钥用于后台登录；员工访问 Key 用于 Codex 客户端；上游 OpenAI 官方 API Key 仅由管理员添加到上游账号。三者不能互相替代。文档中的配置模板不包含任何真实 Key。</p>
 <h3>1. 登录 Harbor，确认自己的团队</h3><p>如果正在使用 VPN 或代理，请将 Harbor 服务器地址 <code>${esc(new URL(endpoint).hostname)}</code> 加入直连（DIRECT）或代理绕过列表。Windows 和 WSL 分别检查实际运行 Codex 的环境，以免请求经过 VPN 时出现连接不稳定。</p><ol><li>用浏览器打开管理员提供的 Harbor 地址：<code>${esc(origin)}</code>。输入所属团队的管理 Key。这类密钥只用于后台登录。</li><li>登录后先核对侧栏显示的当前范围。确认显示自己的团队后，再添加员工或调整账号。</li><li>员工不需要管理密码，也不要索取管理员的上游账号凭据；请向本团队管理员领取员工 Key。</li></ol>
 <h3>2. 确认团队额度来源，按需添加账号</h3><p>打开“团队账号池”。使用公司提供的额度时，可直接继续第3步。要使用团队自有账号，请按表中步骤添加，再打开“池占比”分配公司池和部门池的比例。</p><table><thead><tr><th>入口</th><th>操作</th><th>看到什么才算完成</th></tr></thead><tbody><tr><td>Codex 订阅</td><td>团队账号池 → 添加账户 → 订阅账号 → Codex，填写便于自己识别的名称。保存后从该账号“管理”进入“官方登录”，在打开的 OpenAI 官方页面完成授权；若显示一次性验证码，在官方页面输入。只授权自己刚刚发起的登录。</td><td>返回 Harbor，等待账号显示“已连接”。可通过“检查登录”核对；月费只作为档位标注，不代表已充值或保证有可用额度。</td></tr><tr><td>OpenAI API Key</td><td>团队账号池 → 添加账户 → API Key，填写官方 API Key。保存后在该账号“管理”中点击“检查Key”。</td><td>检查通过表示认证及模型目录可读取，不证明账户有余额、赠额可抵扣或所有模型都可用。员工 Key 的消耗来源选“API Key 优先”时，系统自动选择有额度的 API 账号。</td></tr></tbody></table><p>两类账号分别保存，添加新账号不会替换已有账号。Codex 订阅和 API 账单相互独立，不能用 ChatGPT 登录密码代替官方 API Key。已有会话保持原绑定，改变比例不会立即把所有旧会话换到新账号；需要指定 API 账号时使用其“创建固定会话”入口，并按该弹窗的专用命令启动。</p>
 <h3>3. 部门管理员创建员工 Key</h3><ol><li>员工与密钥 → 创建员工 Key，填写员工名称，选择适用的使用类型，核对模型权限、共享限额和有效期后保存。</li><li>在“系统管理 → 接入说明”点击“下载脚本”。通过公司认可的渠道交付脚本及平台文档，通过安全渠道单独交付员工 Key。脚本和文档均不包含员工 Key；复制 Key 时若附带模型和限额说明，员工只粘贴第一行的 Key。</li><li>员工可有多个 Key，但同一员工的模型共享限额合并计算。保存使用类型默认规则不会自动覆盖现有员工；批量应用前必须检查预览。员工停用会禁止其全部 Key。</li></ol>`;
 const teamHandoff=`<h3>为员工准备类型模板</h3><ol><li>确认侧栏是目标团队。打开“员工与密钥 → 使用类型管理”，在目标类型卡上点“管理”。缺少所需类型时点“新增类型”。</li><li>在“模型与限额”中选择允许的模型，再单独设置共享限额和窗口。例如允许 <code>gpt-6.2-sol</code>、<code>gpt-6.1-sol</code>、<code>gpt-6.1-terra</code>、<code>gpt-6-luna</code>，7 天上限填 200 USD，表示这位员工的所有 Key、这四个模型合计共享滚动 168 小时的 200 USD。具体额度以本团队保存的模板为准。</li><li>创建员工 Key 时选择所需类型并核对默认值。要给已有员工应用模板，先勾选目标员工，再点“批量操作 → 配置已选员工”。选择目标类型，核对分类、模型权限、共享限额和单独设置处理方式，再点“生成固定目标预览”。核对人数及差异后确认，完成后到“配置记录 → 查看逐人结果”检查跳过或失败项。只保存模板不会改动现有员工。</li></ol>
 <h3>下载团队指南和 Windows 接入脚本</h3><ol><li>在团队视图打开左下角“管理设置 → 下载平台文档”，浏览器会保存 <code>Harbor-团队使用指南.html</code>。双击可离线阅读。公司管理员要交付团队版时，先在部门列表进入目标团队。</li><li>打开“系统管理 → 接入说明”，点击“下载脚本”，保存 <code>harbor-codex-setup.bat</code>。把这两个文件交给员工，通过单独的安全渠道发送员工 Key。</li><li>员工打开指南，从第 4 步开始。第 5 步给出运行脚本的命令，第 6 步验证连接；只有脚本提示输入时才粘贴自己的员工 Key。</li></ol>`;
 return `${adminSteps}${teamHandoff} <h3>4. 安装 Codex，准备 Windows 或 WSL 配置</h3><p>先选择实际使用的 Codex CLI 或桌面客户端；已有公司管理的安装时按管理员提供的方式更新，不重复安装第二套。CLI读者先安装下列 Node.js；只用桌面客户端的读者可从桌面入口开始，需要 image2 工具时再补齐 Node.js 24。</p><table><thead><tr><th>你的运行环境</th><th>从零安装</th></tr></thead><tbody><tr><td>Windows CLI</td><td>打开 <a href="https://nodejs.org/en/download">Node.js 官方下载页</a>，选择 <strong>24.x LTS</strong>、Windows、Installer（<code>.msi</code>）。普通Intel／AMD的64位电脑选x64；ARM设备先在“设置 → 系统 → 系统信息”核对系统类型，再选择ARM64。双击下载的MSI，按默认选项安装并保留加入PATH的选项；完成后关闭旧PowerShell，重新打开一个PowerShell窗口。</td></tr><tr><td>WSL CLI</td><td>在实际使用的WSL终端先运行 <code>uname -m</code>：<code>x86_64</code> 对应x64，<code>aarch64</code> 对应ARM64。打开同一 <a href="https://nodejs.org/en/download">Node.js 官方下载页的Linux安装步骤</a>，选择24.x LTS、Linux及对应架构，按该页官方步骤在WSL内安装；若需管理员权限，由本人确认或联系管理员。安装后重开WSL终端。Windows的MSI不会替WSL安装Linux版Node.js，不要用Windows的node.exe／npm.cmd代替本侧安装。</td></tr><tr><td>Codex 桌面客户端</td><td>打开 <a href="https://openai.com/codex/">Codex 官方下载与安装入口</a>，按页面提供的受支持系统下载并安装或更新桌面客户端。桌面应用、Windows CLI和WSL CLI是不同运行环境：桌面安装不等于WSL已安装CLI，配置及环境变量也不会自动互通。若官方尚未提供当前系统的桌面包，选择该系统支持的CLI入口，不使用不明来源安装包。</td></tr></tbody></table><p>CLI读者在刚重新打开的对应终端逐行执行。<code>node --version</code> 应显示 <code>v24.</code> 开头版本，npm命令应正常显示版本号；若提示找不到命令，先回到本侧安装与PATH检查，不继续执行下一行。</p><label>Windows PowerShell</label><pre class="code">node --version
npm.cmd --version
npm.cmd install -g @openai/codex
codex.cmd --version</pre><p>Windows使用 <code>.cmd</code> 入口，避免默认脚本策略阻止 <code>npm.ps1</code> 或 <code>codex.ps1</code>。若看到“禁止运行脚本”，改用上面的 <code>npm.cmd</code>／<code>codex.cmd</code>，无需放宽系统执行策略。本文后续Windows终端启动Codex也使用 <code>codex.cmd</code>；WSL不加 <code>.cmd</code>。</p><label>WSL / Bash</label><pre class="code">node --version
npm --version
npm install -g @openai/codex
codex --version</pre><p>Windows 和 WSL 各有自己的 Codex 配置。在日常运行 Codex 的环境完成下一步。</p>
 <h3>5. 运行接入脚本并重启 Codex</h3><p>脚本适用于 Windows x64 和 WSL x86_64。脚本复用 Node.js 24，缺少时从 Node.js 官网下载并校验便携版本，保存到当前用户目录。脚本要求支持 <code>auth.command</code> 的 Codex 0.169 系列或更新版本。已验证 Windows 桌面包 <code>26.1111.2228.0</code> 内置 CLI <code>0.169.0-alpha.11.1</code>，以及 WSL CLI <code>0.169.1</code>。</p><ol><li>从团队管理员领取接入脚本和员工 Key。</li><li>Windows 双击 <code>harbor-codex-setup.bat</code>。WSL 在脚本所在目录打开 Bash。</li></ol><details><summary>PowerShell 版命令（兼容及恢复）</summary><p>登录 Harbor 管理后台后可从 <code>/api/admin/codex-setup-script?platform=windows</code> 下载 PowerShell 版。</p><label>Windows PowerShell</label><pre class="code">powershell.exe -NoProfile -ExecutionPolicy Bypass -File .&#92;harbor-codex-setup.ps1</pre><p>执行策略参数仅作用于本次运行 Harbor 接入脚本的 PowerShell 进程。如果组织策略仍阻止执行，请联系团队管理员核对脚本来源和组织规则。</p></details><p>WSL 用户在 WSL 终端运行以下命令。WSL 需要能调用 Windows PowerShell 来保护员工 Key，并在 WSL 自己的 <code>CODEX_HOME</code> 中更新配置。</p><label>WSL / Bash</label><pre class="code">bash ./harbor-codex-setup.sh</pre><ol start="3"><li>看到“请粘贴你的 Harbor 员工 Key，然后按回车”时只粘贴 Key 本身。输入内容会隐藏。校验通过后，脚本同步获准模型并合并当前用户的 Codex 配置。原默认模型仍可用时会保留，需要选择时从脚本列出的模型中选一个。</li><li>看到配置完成后，完全退出 Codex，再从平常的入口重新打开并新建任务。支持远程目录的客户端会重新读取获准模型。以后要更换 Key 或修复配置时可以重新运行脚本。</li></ol><p>员工 Key 由 Windows 当前账户加密，Codex 启动时通过认证辅助程序读取。团队启用设备认证时，沿用已经配置的本机设备入口及原有启动方式。若本机设备绑定缺失，请先按团队的设备接入流程完成绑定，再运行脚本。</p><p>脚本会显示原配置的备份位置。需要恢复时，在同一环境运行脚本，并在命令末尾追加对应参数。Windows 使用 PowerShell 版并追加 <code>-Restore "实际私有备份目录"</code>，WSL 用 <code>--restore "实际私有备份目录"</code>。将示例目录换成脚本显示的路径，完成后重启 Codex。</p>
 <details><summary>需要手动配置时</summary>${codexGuide(endpoint,{showCatalogCommand:false})}<p>通过环境变量手动接入时，在准备启动 Codex CLI 的同一个终端输入 Key。</p><label>Windows PowerShell</label><pre class="code">${esc(windowsKey)}</pre><label>WSL / Bash</label><pre class="code">${esc(linuxKey)}</pre><p>从该终端启动 CLI 才能继承变量。桌面客户端须完全退出，再从能继承该变量的环境启动。</p></details>
 <details><summary>旧版 Codex 不支持远程目录时的临时办法</summary><p>优先升级客户端。支持 <code>auth.command</code> 且需要本地目录时，在接入脚本的命令末尾追加对应参数。Windows 使用 PowerShell 版并追加 <code>-LegacyLocalCatalog</code>，WSL 用 <code>--legacy-local-catalog</code>。权限变化后带同一参数重新运行脚本刷新，完成后重启 Codex。</p><p>手动刷新时先确认实际配置目录已创建，并在当前终端按上方方法准备员工 Key。读取目录不产生推理用量。</p><label>Windows PowerShell</label><pre class="code">${esc(windowsCatalog)}</pre><label>WSL / Bash</label><pre class="code">${esc(linuxCatalog)}</pre><p>在 <code>config.toml</code> 的第一个表头之前，新增或更新下面的顶层配置，替换为刚才保存文件的实际绝对路径。Windows 可用 TOML 单引号保留反斜杠。</p><pre class="code"># Windows 示例路径；请替换 YOUR_USER
model_catalog_json = 'C:&#92;Users&#92;YOUR_USER&#92;.codex&#92;harbor-models.json'

# WSL 示例路径；与上面二选一，不要重复定义同一键
# model_catalog_json = '/home/YOUR_USER/.codex/harbor-models.json'</pre><p>若配置的模型（例如 <code>gpt-6.2-sol</code>）不在当前目录中，把顶层 <code>model</code> 改为目录中允许的实际模型。完全退出并重启 Codex 后再选择模型；仅在暂用本地目录的旧版客户端中，权限或上游模型更新后需要重新下载。</p></details><p>固定 API 会话须沿用弹窗提供的会话标识获取目录。</p>
 <h3>6. 首轮验证：从终端走一条真实请求</h3><ol><li>在本人有权使用的空练习目录启动 <code>codex</code>，先选目录中允许的模型；可从 medium／Standard 起步，以客户端实际可选项为准。</li><li>输入：“只回复 <code>Harbor 连接成功</code>，不要读取文件、运行命令或调用其他工具。”这是实际模型请求，会产生用量。</li><li>收到回答后，请管理员在“使用数据 → 请求明细”核对本次请求的模型、结果和计量状态，再在员工用量中核对对应记录。已有会话不会因改配置自动变成新会话，重新测试模型时要新建会话。</li><li>仅能打开后台、下载模型目录或完成上游登录，都不等于真实调用已经成功。业务成功与正文完整采集是两项结果。</li></ol>
 <h3>7. 遇到问题，按现象处理</h3><table><thead><tr><th>现象</th><th>先检查</th></tr></thead><tbody><tr><td>管理后台登录失败／401</td><td>管理密码、部门管理 Key 和员工 Key 是否用错；团队或管理 Key 是否停用。不要把完整 Key 发给别人排查。</td></tr><tr><td>Codex 提示缺少 HARBOR_API_KEY／401</td><td>变量是否设在实际运行 Codex 的 Windows／WSL 环境，客户端是否完全重启；Key 是否有效。不要用“打印全部环境变量”检查。</td></tr><tr><td>配置不生效／模型菜单不对</td><td>是否编辑了正确 CODEX_HOME，顶层配置是否误放进表内、是否重复定义；核对 <code>model_catalog_url</code> 是否与 <code>base_url</code> 同源，并移除生效的旧 <code>model_catalog_json</code>，然后重启。</td></tr><tr><td>模型不允许／403</td><td>员工 Key 的模型权限、所属团队、固定账号目录和实际上游支持。菜单中看得到不代表服务端允许调用。</td></tr><tr><td>403／达到模型共享限额</td><td>核对该员工全部 Key 共享的模型额度及重置窗口。每日规则按北京时间 00:00 重置，个人 7 天规则按员工自己的下次重置时间进入新周期。等待窗口恢复，或由管理员核实后调整已授权额度；API余额充足也不能绕过员工限额。</td></tr><tr><td>429／请求并发已满或上游限流</td><td>等在途请求完成后重试；持续出现时请管理员核对容量。</td></tr><tr><td>参考金额为空</td><td>共享限额只累计已计价金额，未知用量保留提示，不因此拒绝新请求，也不当作零消耗。联系管理员核对计量和费率；后补计价达到上限后，拒绝后续新请求。</td></tr><tr><td>没有可用账号／官方额度耗尽</td><td>上游是否已连接、启用且支持所选模型，普通新会话是否有有效权重。API余额、订阅额度与平台参考USD不同，按对应官方账号核对。</td></tr><tr><td>官方登录新窗口失败</td><td>先看 Harbor 是否给出有效官方链接及验证码，再检查本机到官方域名的网络和客户端权限。不要把官方账号密码填进 Harbor 的账号名称或 Key 字段。</td></tr><tr><td>响应慢／超时</td><td>记录发生时间、页面或模型、脱敏错误和请求状态，检查网络与上游。超时请求可能已被执行并计量，先查结果，不反复重发。</td></tr></tbody></table>`;
}
function platformModelLearning(){return `<p>本部分整理自《Codex使用与模型关系—使用指南》（资料核对日期：2026-10-29），并按 Harbor 当前接入方式补充练习。模型名称、可用档位及功能以实际客户端和本团队模型目录为准；培训资料中的精确价格、长上下文和 Fast 倍率未在本文当作当前报价。离线阅读不依赖外部页面，核对最新信息时可访问文末公开来源。</p>
 <h3>1. 先分清模型、工具和工作方式</h3><table><thead><tr><th>概念</th><th>解决什么问题</th><th>如何使用</th></tr></thead><tbody><tr><td>Codex 客户端</td><td>整理上下文、调用授权工具、编辑和验证代码。</td><td>CLI、IDE和桌面客户端有各自入口与配置；Harbor转发模型请求，不替客户端读写本机工程。</td></tr><tr><td>模型 Model</td><td>理解任务并给出判断与输出。</td><td>先从团队目录选实际可用模型，模型更强不代表获得更多文件、网络或部署权限。</td></tr><tr><td>推理档位 Effort</td><td>调节推理投入。</td><td>medium可作为日常起点；复杂问题再试high。高档位通常更费时、用量更多，不等于回复一定更长或质量有保证。</td></tr><tr><td>Standard / Fast</td><td>服务速度选项。</td><td>先用Standard；是否支持、实际收费及限制看当前客户端与官方规则。平台参考USD不是Fast账单。</td></tr><tr><td>Plan / Goal</td><td>先明确方案；让有完成条件的目标持续推进。</td><td>在支持该功能的客户端使用。规划不授权开发，持续目标不代表无限运行、自动部署或自动完成。</td></tr><tr><td>Skill / AGENTS.md / MCP</td><td>复用工作方法、维护工程规则、连接工具和数据。</td><td>只使用当前安装且获准的能力。Skill本身不自动换模型或扩大权限；不要复制无关团队的内部配置。</td></tr></tbody></table>
 <h3>2. GPT-6.2 Sol 和 Astra 怎么选</h3><table><thead><tr><th>模型与配置 ID</th><th>适合的任务</th><th>第一次怎么用</th></tr></thead><tbody><tr><td>GPT-6.2 Sol<br><code>gpt-6.2-sol</code></td><td>日常开发、修复和测试，目标和验收步骤已明确。</td><td>用下方 Hello, Harbor 练习跑通配置，再让它完成一个小改动并运行测试。</td></tr><tr><td>GPT-6.2 Astra<br><code>gpt-6.2-astra</code></td><td>跨模块设计、并发故障、多个方案之间的取舍。</td><td>给出复现步骤和日志，让它用证据排除候选原因，并给出验证办法。</td></tr></tbody></table><p>两种模型都可用时，可用同一个任务和验收步骤比较结果、耗时及参考 USD。模型选择器里的可用项取决于当前员工 Key 的权限和上游支持。费用可在 Harbor 的模型费率和使用数据中核对。</p>
 <h3>3. 卡住时先补什么</h3><ol><li>补事实：工程路径、复现步骤、脱敏错误、相关接口与当前行为。</li><li>补目标：希望结果、不能破坏的行为、验收入口。</li><li>再调整推理：在资料充分的前提下提高档位，或换模型处理关键判断。</li><li>若路线不对，要求根据失败证据复盘根因与方案，不只说“继续试”。先看完整diff，再审查和验证。</li></ol>
 <h3>4. 配置完成后的初始化 demo</h3><p>先完成第一部分的真实连接验证。下面只在你新建的独立练习目录中执行，不使用公司客户数据或真实工程。先按自己的环境选择一组命令：</p><label>Windows PowerShell</label><pre class="code">mkdir harbor-codex-demo
cd harbor-codex-demo
codex.cmd</pre><label>WSL / Bash</label><pre class="code">mkdir harbor-codex-demo
cd harbor-codex-demo
codex</pre><p>如目录已存在，换一个新的练习目录，不清空原目录。进入Codex后选择已授权模型，将下面整段作为第一次开发请求：</p><pre class="code">只在当前新建的练习目录内操作。先确认当前路径和已有文件，不读取其他目录，不打印环境变量或密钥，不联网、不安装依赖。
如果目录为空，创建 hello.mjs 和 README.md：hello.mjs 输出一行 Hello, Harbor；README.md 写明运行方式。
运行 node hello.mjs，验证实际输出恰好为 Hello, Harbor，再检查本次完整改动。
如果发现已有文件或缺少 Node.js，停止写入并说明；不要覆盖、删除或自动安装。
完成后告诉我改了哪些文件、实际运行结果、还有什么未验证。不要提交或推送。</pre><p>合格结果：目录中只新增这两个文件，命令实际成功并输出指定文本，没有读取其他目录、安装依赖或提交；收到“已完成”后仍要自己打开文件核对。</p>
 <h3>5. 进阶练习：从需求到可验证结果</h3><p>沿用培训资料的“反馈确认后沉淀标准问题＋答案”场景。它是教学需求，不代表Harbor已有此业务；先在独立练习工程中讨论，再决定是否实施。</p><pre class="code">请先梳理需求，不实施代码：把反馈经人工确认后保存为可检索的标准问题和答案。
先核对当前练习工程已有的反馈、确认、保存和检索能力，明确复用与改动范围。
验收包括：反馈→确认→保存→检索完整链路；未确认不公开；重复确认不重复写入；不同团队不能越权；保留既有接口行为。
说明如何验证主链路和边界，列出尚缺的信息。若当前会话提供 requirements-doc Skill，请使用它；没有就直接按以上要求梳理，不假装已经安装。</pre><p>确认方案并明确授权开发后，再要求完成主链路、补齐边界、运行真实验证和审查完整diff。需要持续推进且客户端支持时，可用 <code>/goal &lt;含完成条件的目标&gt;</code>；Plan入口和Goal的查看、暂停、恢复以该客户端帮助为准。达到预算或遇到阻断不等于任务完成。</p><p>需要并行时先明确授权和文件边界，指定集成人；不要让多个Agent覆盖同一份工作。关键结论持续维护在同一任务资料中；长对话压缩或恢复不能替代需求、代码和验证证据。</p>
 <h3>公开核对来源</h3><ul><li><a href="https://developers.openai.com/codex/models">Codex 模型与可用性</a></li><li><a href="https://developers.openai.com/api/docs/pricing">OpenAI API 价格</a></li><li><a href="https://developers.openai.com/codex/pricing">Codex 订阅与用量</a></li><li><a href="https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex">Codex Goal 使用说明</a></li></ul>`;}

function geminiAccessGuide(endpoint){
 const origin=new URL(endpoint).origin;
 return `<ol><li>在「员工与密钥」取得员工 Key，确认已获准使用 Google 模型。</li><li>安装官方 Antigravity CLI（<code>agy</code>）。将 <code>GOOGLE_GEMINI_BASE_URL</code> 设为 <code>${esc(origin)}</code>，将 <code>GEMINI_API_KEY</code> 设为员工 Key。</li><li>运行 <code>agy --settings '{&quot;modelProvider&quot;:&quot;gemini&quot;}'</code>，从目录选择允许的 Google 模型并发送一条测试请求。</li></ol>`;
}
function platformSettingsGuide(company,{openAI,google}){
 const selectable=[openAI?'Codex':'',google?'Google Antigravity（AGY）':''].filter(Boolean).join('和');
 const modelAccess=selectable?`<h3>团队模型与档位权限</h3>
 <p>${company?'在公司视图打开「系统管理 → 部门管理」，进入对应团队的「模型权限」。':'团队管理员可分配公司已授权的模型。需要调整团队可用范围时，请联系公司管理员。'}${selectable} 的可选模型随上游目录更新。开启限制后，名单中的模型按勾选项授权，客户端的「默认」也从当前 Key 可用的已勾选模型里选择。没有符合条件的模型时，请求会返回提示，请联系团队管理员开放模型。</p>
 <p>隐藏模型沿用原来的调用规则，账号、Key 和上游限制仍适用。${openAI?'图片工具使用已有的 gpt-image-2 权限规则。OpenAI 的加速档位分为默认、快速和超快，可分别授权。':''}推理档位按平台配置。</p>`:'';
 return `${company?'<h3>平台接入</h3><p>在「管理设置 → 平台接入」管理 OpenAI 和 Google Antigravity。关闭后对应的设置入口、模型和账号目录会隐藏，新请求也会被拒绝。重新开启后，原有勾选继续生效。</p>':''}
 ${modelAccess}
  <h3>消耗来源与池占比</h3><p>普通请求按公司池和团队池占比分配。管理员在「员工配置 → Key 权限 → 消耗来源」选择「部门 Key 优先」后，这把员工 Key 先用本部门支持当前模型和接口、且有可用额度的上游 Key。部门池为 0% 时也适用。没有可用部门 Key 时，按公司订阅、公司 API Key 的顺序找可用账号。员工限额、部门滚动 7 天上限和单把上游 Key 的累计 USD 上限照常生效。其他员工 Key 继续使用各自的消耗来源配置。</p>
  <p>新会话立即按策略分配。已有会话在提供可续接的上下文时可切换，正在输出的回答继续完成。部门额度按实际用量结算，员工预留已取消。</p>
  <h3>上游报错</h3><p>Claude 返回 429 时，Harbor 会根据上游信息区分限流和额度耗尽。收到 413 时，请减少本轮携带的内容。同一会话在两分钟内重复提交已被上游拒绝的相同请求体，Harbor 会复用该次 413。修改请求内容后可以立即尝试。</p>
 <h3>批量续期本团队 Key</h3><p>团队管理员或已进入目标团队的公司管理员，在「员工与密钥」选中要续期的员工，再点击「批量操作 → 批量续期key」选择到期时间。确认前逐人核对各 Key 到期时间，执行结果可在访问操作记录查看。永久 Key 和到期更晚的 Key 保留原日期。</p>
 <h3>员工七天限额与重置</h3><p>公司管理员进入目标团队后，或团队管理员在本团队，可在「员工与密钥」的「共享限额与剩余」列查看该员工下次重置的北京时间。在「滚动7天参考用量（USD）」列点击「重置 7 天限额」可立即恢复已配置的七天上限。员工从创建时刻起每 168 小时进入下一期。手动重置后，从执行时间重新计算 168 小时。后续结算继续扣减，员工各 Key 共享余额。部门额度继续滚动 7 天，每日限额和历史参考用量独立计算。选中多名员工后，可通过「批量操作 → 批量重置」逐人预览，再确认执行。</p>
 <p>额度提醒显示个人余额、上限和下次重置时间。模型和推理等级以当前员工 Key 的可用目录为准，推荐组合也来自这份目录。${company?'在「管理设置 → 额度提醒文案」可调整文字，保存后下一次读取生效。':''}</p>
 ${openAI?`<h3>订阅负载与旧会话迁移</h3><p>OpenAI 订阅表的「实时负载」用于新会话选择账号，手动设置生效时，两列使用同一比例。「整体负载」在自动模式下显示最近一次成功应用的定时比例及时间。</p>
 ${company?'<p>在公司公共池的「负载均衡」设置北京时间执行时点，或切换为手动填写比例。时点执行后请核对整体负载时间、迁移数量和跳过原因。公司池可先发布权重，各团队再评估自己的旧会话。</p>':''}
 <p>旧会话只有在上下文可跨账号续接、目标账号通过检查时才会迁移。无法确认的会话保留原绑定。确认迁移时，核对账号确实变更、迁移前后负载更接近目标，以及同一个会话能续接原对话。</p>`:''}`;
}
function platformGuideDocument(endpoint,company=companyOverview()){
 const title=company?'Harbor 公司管理指南':'Harbor 团队使用指南';
 const openAI=platformEnabled('openai'),google=Array.isArray(state?.enabledPlatforms)&&platformEnabled('gemini');
 const featureGuide=platformSettingsGuide(company,{openAI,google});
 const googleAccounts=google||!Array.isArray(state?.enabledPlatforms);
 if(!openAI){
  const document=accessGuideDocument(endpoint);
  return document.replaceAll('Harbor 接入说明',title).replace(/<body>[\s\S]*<\/body>/,()=>`<body><h1>${title}</h1><h2>使用前告知</h2>${accessDataNotice()}${google?`<h2>Google Antigravity 接入</h2>${geminiAccessGuide(endpoint)}`:'<p>当前没有启用的接入平台。</p>'}${featureGuide}</body>`);
 }

 const management=company?`<h2>公司与部门管理</h2><p>公司管理员可汇总与下钻部门用量、设置部门 7 日上限、管理公司公共账号及向部门签发管理凭据。部门管理员在本部门管理人员、员工调用 Key、设备及自有账号。员工运行接入脚本时使用自己的员工 Key。</p>
 <p>新部门的普通请求默认由公司池分配，比例用于需要新选账号的普通请求，历史部门可继续沿用原来源。既有部门切换到公司池 100% 前，在「系统管理 → 部门管理 → 池占比」里核对现用模型，并用该部门获准的测试 Key 实际调用一次。覆盖不足时保存会被拦截，原比例继续生效。公司与消费部门用同一笔请求核对参考 USD。7 日上限按最近连续 168 小时的受理记录计算，显示已用、在途预留和剩余。0 USD 暂停新派发。</p>
 <p>订阅账号维护者可在账号页核对官方重置卡库存并确认使用一张。跨池共用官方主体由公司管理员办理。收到待核实结果时，从同一账号继续核实原操作。</p>
 `:`<h2>团队额度与账号池</h2><p>在“团队账号池 → 池占比”配置本团队的额度来源。普通请求需要新选账号时按保存的比例分配，已有会话沿用仍然有效的绑定。在团队总览查看本部门滚动 7 天已用、在途和剩余额度。</p><p>团队自有订阅账号有可用重置卡时，可在账号行点击张数，核对目标账号后确认使用一张。共享账号需要公司处理时，联系公司管理员。</p>`;
 const sections=`${management}
 ${featureGuide}
 ${company?`<h2>历史数据迁移</h2><p>在「历史数据迁移」先选择范围。自动迁移按每次计划执行时间往前推指定天数，两个范围各自保存计划。手动迁移可填写本次截止时间并点「立即迁移」，留空按点击时间计算。截止用于选数据，最近 7 天仍受保护。</p>`:''}
 <h2>账号列表${googleAccounts?"与 Google 官方额度":""}</h2><ul><li>在账号池通过「OpenAI 账户列表」${googleAccounts?"「Google 账户列表」":""}切换订阅账号，通过「Key 列表」管理上游 OpenAI API Key。员工调用 Key 在「员工与密钥」里管理。</li>${googleAccounts?`<li>在「Google 账户列表」添加账号后，打开该账号的「管理」，完成 Google 官方登录。账号显示已连接后，点「刷新官方额度」。首次读取需确认 Google Antigravity CLI 条款，确认后关闭遥测。</li><li>在「官方额度与重置」列查看 Gemini 和 Claude／GPT 模型组各自的剩余比例和北京时间重置时间。上游返回哪些窗口，页面就显示哪些。刷新失败时会保留上次成功读取的结果。</li>`:''}</ul>
 <p>在公司池添加的订阅账号或上游 API Key 归公司，在团队池添加的归该团队。同一账号或 Key 可分别添加到多个池，各池单独管理。公司给团队提供额度时，账号归属保持原样。</p><p>公司池设为 100% 时，普通请求需要新选账号就使用公司账号。已单独授权的员工 Key 使用为它指定的本部门 API 账号。授权绑定部门、员工 Key 和上游账号；「部门 Key 优先」属于可覆盖池占比的员工 Key 策略。其他员工仍按各自策略及池占比选路。</p>
 <h2>用量统计口径</h2><p>参考消耗以USD展示：分别按模型官方Standard短上下文参考价计算非缓存输入、缓存读取和输出，再汇总。缓存读取已包含在输入Token总数中，计算非缓存输入时先扣除缓存，避免重复计价。人工核对金额单列，不伪造缺失的原始计量。</p><p>这是统一比较资源使用的参考值，不是官方账单、订阅实际扣额或赠额抵扣证明；不包含Fast、长上下文等附加费及工具、存储费用。金额保留两位小数，小额可能显示0.00；汇总使用未舍入数值，因此明细显示值相加可能与合计略有差异。费率配置保留原精度。</p><p>员工、Key 和账号的参考用量按观察时点向前滚动168小时计算。首页趋势与默认请求报表使用北京时间今天及前6天。请求按完成时间归属，进行中的请求暂按开始时间。能够估算的请求单列笔数和参考区间，估算不计入限额，没有可靠估算依据的请求不纳入参考金额；更早记录留在数据库，页面不提供历史入口。已经计价的请求固定所用费率版本，后续费率同步不改写旧结果。未经过Harbor的调用不在统计中。</p>
 <h2>员工、Key与模型权限</h2><p>员工可持有多个Key，各Key的启停、有效期和允许模型独立管理；员工停用会禁止其全部Key访问，但保留各Key自身状态。Key模型范围为“无限制”时不限制模型，空允许列表则没有可用模型，二者不能混同。模型还须得到实际上游账号支持。</p><p>模型目录按Key权限过滤，服务端在请求转发前再次校验。Codex选择器可能保留本地内置或旧缓存；远程目录用户完全退出并重启 Codex 后重新读取权限。使用本地目录的兼容模式时，按接入说明重新运行脚本并重启。客户端仍显示的其他模型并不代表获得调用权限。</p><p>复制员工Key时会附带当前可用模型和共享限额。配置客户端时，Key字段只填写第一行的Key本身，不粘贴后面的说明。接入文档不包含任何实际Key或上游账号凭据。</p>
 <h2>模型共享限额</h2><p>模型权限与员工共享参考 USD 限额分别配置。员工允许使用多个模型时，共同使用同一笔共享额度。每日限额按北京时间00:00至次日00:00统计并重置；7天限额按员工各自的下次重置时间进入新周期，同一员工全部Key共享。仅累计已计价金额；未计价请求保留未知状态，不因此拒绝调用。已计价金额达到上限后拒绝后续新请求，后补计价达限也按此处理；已经派发的请求继续完成并结算，最终用量可能超过上限。未开启共享限额时仍须通过模型权限及上游检查；已有单模型限额的员工按保存的规则核对。</p><p>使用类型为员工提供默认模型与共享限额；保存类型默认规则不会自动覆盖现有员工。应用到现有员工须预览固定目标，保留明确的单独设置，并检查版本变化。更改类型标签和应用默认配置是不同操作。</p>
 <h2>订阅账号、API Key与分配</h2><p>Codex订阅日常只填写美元月费，月费是档位标注，不能按价格直接推测Token容量、剩余量或额度倍率；额度以官方提供的快照为准。已有可信容量配置和调度策略保留，编辑月费不会改动它们。官方未提供的余额、重置卡数量或设备属性保持未知，不填零代替。</p><p>官方API Key独立加密保存，开关和人工分配占比长期由管理员控制，不随凌晨恢复。在API设置中选择“通用账号池”或“仅API来源Key”；后者只供明确选择API来源的Key使用，不进入原员工的跟随分配。通用与API专用在负载均衡中分别设置占比，各自合计不超过100%。占比为0时不参与普通新会话分配，人工固定会话仍须符合当前Key的来源和模型权限。范围变化限制后续请求，不中断已经派发的请求；真实费用和可抵扣的赠额以官方账单为准。</p><p>自动分配结合当前策略、官方额度及重置时间；手动权重和订阅会话临时固定保持至下一有效定时调整。${company?'公司公共池手工订阅权重按公共池设置的北京时间时点到期。':''}部门池的临时权重和会话固定按本部门调度设置处理。开启或修改时点只影响未来时点，预览不会立即修改绑定。转移以模型请求为边界，已派发请求继续使用原账号；收到明确的上游额度拒绝，且确认请求可重放、尚未输出时，网关可在同一次请求中改用备用账号。重会话优先、偏差方向和最少迁移的实际计划及受限原因可在执行记录中核对。</p>
 <h2>账号启停与额外额度</h2><p>公司公共池及采用公司／部门池比例的部门支持紧急停用。停用前可预览影响，已派发请求继续完成，后续请求按消费部门当前授权重新选账号。没有合格来源时显示原因并保留会话原归属。沿用旧部门池的停用操作仍按原接收条件处理。临时权重为0与停用不同，应以页面实际权重及到期时间为准。订阅额外额度是否可使用、适用模型和实际扣费由官方账号权益及服务端检查共同决定，正权重不能保证官方一定接受请求。</p>
 <h2>请求、正文与设备信息</h2><p>请求记录区分业务结果、计量状态和内容完整性。业务成功不代表工具过程和正文全部采集成功；正文可能受关闭采集、上游缺失、存储错误、超限或保留期影响。可记录网关收到的公开文本、工具调用及结果、上下文和附件元信息，隐藏推理、原始附件二进制及临时凭据不进入普通正文。完整采集范围及使用前告知见本文开篇。</p><p>普通接入可自动获得请求的来源IP和客户端上报信息，但不能仅靠IP或User-Agent证明物理设备身份，也不能凭普通HTTP读取硬件指纹。设备证明仅在客户端提供并通过服务端验证时有效；不自动登记或批准设备，不把未认证接入伪装为已认证。删除页面中的设备管理入口不改变已有服务端认证要求。</p><p>${company?'在公司范围的管理设置调整正文保留期，缩短前先预览影响范围。查看或导出跨部门正文须具有对应的独立授权。':'团队可在请求明细查看请求元数据。正文管理和保留期由公司负责；如需核查正文，请联系公司管理员。'}已有请求元数据和用量不会因更换或删除 Key 而清空。设置较短正文保留期可能使正文及相关导出提前到期，具体影响须以执行前预览为准。</p>
 <h2>系统操作与状态</h2><p>系统操作历史记录账号、员工、Key、权限、限额、权重及转移等管理动作；与模型使用记录分别查看。批量操作和导出是后台任务，已受理不等于已完成，关闭弹窗不取消已经受理的任务。最近执行时间、状态、失败原因和实际计划保留在对应页面。</p><p>${company?'配置了平台备份的环境中，公司管理员可在全局视图生成加密配置包。公司仅查看归档元数据，离线恢复由运维执行。':''}本文不含实时账号、员工 Key、对话或余额，实际配置及结果以服务端保存的状态为准。</p>`;
 const document=accessGuideDocument(endpoint),target=new URL(endpoint).href.replace(/\/$/,'');
 const body=`<body><h1>${title}</h1><h2>使用前告知</h2>${accessDataNotice()}<nav aria-label="文档目录"><a href="#getting-started">第一部分：从登录到完成首次使用</a> · <a href="#models-and-demo">第二部分：模型选择与初始化 demo</a></nav><section id="getting-started"><h2>第一部分：从登录到完成首次使用</h2>${platformGettingStarted(target,company)}${google?`<h3>Google Antigravity 接入</h3>${geminiAccessGuide(target)}`:''}<h3>image2 图片生成与编辑（测试接入）</h3>${imageGuide(target)}<h3>平台使用口径与关键边界</h3>${sections.replaceAll('<h2>','<h3>').replaceAll('</h2>','</h3>')}</section><section id="models-and-demo"><h2>第二部分：模型选择与初始化 demo</h2>${platformModelLearning()}</section></body>`;
 return document.replaceAll('Harbor 接入说明',title).replace('</style>','table{border-collapse:collapse;width:100%;margin:16px 0}th,td{border:1px solid #ccd6d0;padding:10px;text-align:left;vertical-align:top}th{background:#f4f6f4}h2{border-bottom:2px solid #d8e4de;padding-bottom:8px}h3{margin-top:28px}nav{margin:24px 0;padding:16px;background:#f4f6f4}code{overflow-wrap:anywhere}a{color:#17664d}@media(max-width:600px){body{padding:0 16px}th,td{padding:6px;font-size:14px}}@media print{body{max-width:none;margin:0}h2,h3{break-after:avoid}tr,pre{break-inside:avoid}}</style>').replace(/<body>[\s\S]*<\/body>/,()=>body);
}
function downloadPlatformGuide(){
 if(!admin||scopeTransitioning||!state?.endpoint)return;const company=companyOverview(),url=URL.createObjectURL(new Blob([platformGuideDocument(state.endpoint,company)],{type:'text/html;charset=utf-8'}));
 try{const anchor=document.createElement('a');anchor.href=url;anchor.download=company?'Harbor-公司管理指南.html':'Harbor-团队使用指南.html';anchor.click();toast('平台文档已交给浏览器下载');}finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
}
async function downloadCodexSetup(platform){
 if(!admin||!platformEnabled('openai')||!['bat','windows','wsl'].includes(platform))return;
 const epoch=authEpoch,department=departmentView,navigation=navigationVersion;
 const current=()=>admin&&!scopeTransitioning&&epoch===authEpoch&&department===departmentView&&navigation===navigationVersion;
 const filename='harbor-codex-setup.'+({bat:'bat',windows:'ps1',wsl:'sh'}[platform]);
 const headers=departmentHeaders(),controller=new AbortController();
 let timedOut=false;
 adminReads.add(controller);
 const timeout=setTimeout(()=>{timedOut=true;controller.abort();},30000);
 try{
  const response=await fetch('/api/admin/codex-setup-script?platform='+platform,{headers,signal:controller.signal});
  if(!current())return;
  if(response.status===401)await verifyUnauthorizedSession(epoch);
  if(!response.ok)throw Error('接入脚本下载失败（HTTP '+response.status+'），请重试');
  if(response.headers.get('content-disposition')!==`attachment; filename="${filename}"`)throw Error('服务未返回指定平台的接入脚本附件');
  const blob=await response.blob();
  if(!current())return;
  if(!blob.size)throw Error('接入脚本附件为空，请重试');
  const url=URL.createObjectURL(blob);
  try{
   const anchor=document.createElement('a');anchor.href=url;anchor.download=filename;anchor.click();
   toast('接入脚本已交给浏览器下载');
  }finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
 }catch(error){
  if(current())throw timedOut?Error('接入脚本下载超时，请重试'):error;
 }finally{clearTimeout(timeout);adminReads.delete(controller);}
}
function imageGuide(endpoint){
  const download=JSON.stringify(endpoint.replace(/\/$/,'')+'/codex/image-mcp.mjs');
  const windows=`Invoke-WebRequest -UseBasicParsing ${download} -Headers @{Authorization="Bearer $env:HARBOR_API_KEY"} -OutFile "$env:USERPROFILE\\.codex\\harbor-image-mcp.mjs"`;
  const linux=`curl --fail --silent --show-error -H "Authorization: Bearer $HARBOR_API_KEY" ${download} -o "$HOME/.codex/harbor-image-mcp.mjs"`;
  const config=`[mcp_servers.harbor_image]
command = "node"
args = ['C:\\Users\\YOUR_USER\\.codex\\harbor-image-mcp.mjs', 'C:\\Work\\YOUR_WORKSPACE']
env_vars = ["HARBOR_API_KEY"]
tool_timeout_sec = 600

[mcp_servers.harbor_image.env]
HARBOR_BASE_URL = ${JSON.stringify(endpoint)}`;
  return `<div class="panel-body"><p>原员工 Key 仍可使用，无需 OPENAI_API_KEY。运行 Harbor 接入脚本并重启 Codex 后，图片工具默认使用 gpt-image-2。已有自定义启动配置会保留。以下为手动配置步骤。</p><ol class="guide-list"><li>安装 Node.js 24，确认 node --version；在客户端进程中加载现有 HARBOR_API_KEY。</li><li>下载脚本到实际 CODEX_HOME（默认用户目录下的 .codex）；以下默认路径的父目录须已存在。</li></ol><label>Windows PowerShell</label><pre class="code">${esc(windows)}</pre><label>WSL / Linux</label><pre class="code">${esc(linux)}</pre><p>将下面配置合并到用户 config.toml，已有同名表时更新，不重复添加。把两个路径换成脚本和允许读写图片的工作区绝对路径；WSL 使用 Linux 路径。桌面应用找不到 node 时，填写 Node 24 可执行文件的绝对路径。</p><pre class="code">${esc(config)}</pre><p>完全退出并重启 Codex，再新建会话，确认 harbor_image 已连接、image_generate 工具可用。可以先运行 codex mcp list 检查注册；注册成功仍需实际调用验证。</p><p>生成：“用 Harbor 图片工具生成蓝色圆形，保存到 generated.png。”编辑：“把 generated.png 的圆形改成红色，保存到 edited.png。”输出路径必须在工作区内且文件尚不存在；检查图片可打开，并核对网关调用记录。</p><p>若仍提示“没有 image2 工具”或“缺少 OPENAI_API_KEY”，先检查是否加载了 harbor_image、Node 路径、工作区和环境变量；不要因此申请独立 API Key。超时或取消可能已消耗订阅额度，不自动重试。</p><p class="hint">远程连接请使用 HTTPS。停用时移除 MCP 配置并重启客户端。</p></div>`;
}
function renderChat(showMessages=true){return showMessages&&chat.length?chat.map(m=>`<div class="message ${m.role==='user'?'user':''}"><span class="role">${m.role==='user'?'YOU':chatModel.toUpperCase()}</span>${esc(m.content)}</div>`).join(''):empty('暂无测试消息');}
let loginPoll,loginAccount='',loginView=0,officialLoginWatch=null;
let dialogNeedsCleanup=false,activeActionContext=null;
function readPlaceholder(html){const text=String(html).replace(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>/gi,'').replace(/<[^>]*>/g,'').trim();return !text||/^正在(?:按需)?(?:读取|加载|查询|载入)[^。！？]*[….]*$/.test(text);}
function revealPendingDialog(){if(!dialogPending||dialogNavigationVersion!==navigationVersion||!admin||readPlaceholder($('#modal-content').innerHTML))return;dialogPending=false;$('#modal-waiting').hidden=true;$('#modal-waiting').innerHTML='';$('#modal-content').hidden=false;if(!$('#modal').open)$('#modal').showModal();}
function dialogOpen(){return dialogNavigationVersion===navigationVersion&&(dialogPending||$('#modal').open);}
function modal(html,wide=false){
 if(!admin)return;const pending=readPlaceholder(html),previous=pending&&$('#modal').open&&!dialogPending?$('#modal-content').innerHTML:'';if(dialogNeedsCleanup)close({keepOpen:$('#modal').open});
 dialogNeedsCleanup=true;dialogVersion++;dialogNavigationVersion=navigationVersion;if(activeActionContext){activeActionContext.dialog=dialogVersion;activeActionContext.ownsDialog=true;}$('#modal').classList.remove('member-dialog','extra-dialog','account-dialog','session-dialog');$('#modal').classList.toggle('wide',wide);$('#modal-content').innerHTML=html;dialogPending=pending;
 const waiting=$('#modal-waiting');waiting.hidden=!pending;waiting.innerHTML=pending?loadingRegion(previous,true):'';for(const node of waiting.querySelectorAll?.('[id]')||[])node.removeAttribute('id');$('#modal-content').hidden=pending;if(!$('#modal').open)$('#modal').showModal();$('#modal-content').scrollTop=0;
}
if(typeof MutationObserver!=='undefined')new MutationObserver(revealPendingDialog).observe($('#modal-content'),{childList:true,subtree:true,characterData:true});
function close({keepOpen=false}={}){departmentDialog=null;dialogPending=false;if(!dialogNeedsCleanup&&!keepOpen&&!dialogOpen())return;dialogNeedsCleanup=keepOpen;accountManagementId='';pricingView=null;pricingDialogVersion=0;stopExtraView();stopPackageViews();stopRecordingDialogs();stopDeviceViews();companyPoolRolloutController?.abort();companyPoolRolloutController=null;typeHistoryView?.controller.abort();typeHistoryView=null;fixedMemberChoice=null;memberDetailView?.controller.abort();memberDetailView=null;memberBatchView?.controller.abort();memberBatchView=null;typeController?.abort();typeController=null;typeEditor=null;stopPlanningPreview();stopHandoffView();sessionCostView?.controller.abort();sessionCostView=null;recordingDetail?.controller?.abort();recordingDetail=null;memberConfigRead?.abort();memberConfigRead=null;memberLimitEditor=null;clearTimeout(loginPoll);loginAccount='';loginView++;dialogVersion++;requestDetailId='';historyListView=null;if(!keepOpen){keyRenewalSelection.clear();if(dialogOpen())$('#modal').close();}$('#modal-content').innerHTML='';$('#modal-content').hidden=false;$('#modal-waiting').hidden=true;$('#modal-waiting').innerHTML='';if(!keepOpen&&accountDetailsRenderPending){accountDetailsRenderPending=false;if(admin&&tab==='accounts')render();}}
function validDeviceLogin(value){try{const u=new URL(value.verificationUrl);return value.type==='device'&&u.origin==='https://auth.openai.com'&&u.pathname==='/codex/device'&&!u.search&&!u.hash&&!u.username&&!u.password&&/^[A-Z0-9-]{4,32}$/.test(value.userCode);}catch{return false;}}
function stopOfficialLoginWatch(){const watch=officialLoginWatch;if(!watch)return;officialLoginWatch=null;clearTimeout(watch.timer);watch.controller.abort();}
function currentOfficialLoginWatch(watch){return officialLoginWatch===watch&&admin&&authEpoch===watch.epoch;}
function officialLoginDialogCurrent(watch){return currentOfficialLoginWatch(watch)&&loginView===watch.view&&loginAccount===watch.id&&dialogOpen();}
function startOfficialLoginWatch(account,value){
 stopOfficialLoginWatch();const watch={id:account.id,epoch:authEpoch,view:loginView,expiresAt:Number.isFinite(value.expiresAt)?value.expiresAt:Date.now()+600000,controller:new AbortController(),timer:null};officialLoginWatch=watch;
 async function poll(){
  if(!currentOfficialLoginWatch(watch))return;
  if(Date.now()>=watch.expiresAt){if(officialLoginDialogCurrent(watch)){$('#device-code').textContent='验证码已过期';$('#device-link').removeAttribute('href');$('#login-status').textContent='请取消后重新登录';}stopOfficialLoginWatch();return;}
  try{
   const current=await api('/api/admin/accounts/'+watch.id+'/login','GET',undefined,'',watch.controller.signal);if(!currentOfficialLoginWatch(watch))return;
   if(typeof current.state!=='string'||!current.state)throw Error('官方登录状态暂不可读');
   if(current.state!=='login'){
    const ownsDialog=officialLoginDialogCurrent(watch);stopOfficialLoginWatch();if(ownsDialog)close();
    pageStateCache.clear();if(state?.accounts)state={...state,accounts:state.accounts.map(row=>row.id===watch.id?{...row,state:current.state,last_error:current.message||null}:row)};
    if(tab==='accounts'){render();const navigation=navigationVersion;await refresh();if(admin&&authEpoch===watch.epoch&&tab==='accounts'&&navigationVersion===navigation)toast(current.state==='ready'?'账号已连接':current.message||'官方登录未完成，请重试');}return;
   }
   if(Number.isFinite(current.expiresAt))watch.expiresAt=Math.min(watch.expiresAt,current.expiresAt);
   if(officialLoginDialogCurrent(watch))$('#login-status').textContent='等待官方授权，最多 10 分钟…';
  }catch(error){
   if(!currentOfficialLoginWatch(watch))return;
   const retry=error.name!=='AbortError'&&(!error.status||error.status>=500||[408,429].includes(error.status));
   if(officialLoginDialogCurrent(watch))$('#login-status').textContent=retry?'连接暂时中断，正在重新核对授权状态…':error.message;
   if(!retry){stopOfficialLoginWatch();return;}
  }
  if(currentOfficialLoginWatch(watch))watch.timer=setTimeout(poll,Math.max(0,Math.min(2000,watch.expiresAt-Date.now())));
 }
 watch.timer=setTimeout(poll,Math.max(0,Math.min(2000,watch.expiresAt-Date.now())));
}
function loginDialog(account,value){
  modal(`<h2>${esc(account.name)} · 官方登录</h2><p class="hint">在官方页面登录你的 ChatGPT 账号，再输入下面的一次性验证码。仅授权你刚刚发起的登录；验证码请勿分享。</p><div class="secret" id="device-code"></div><p class="hint">若新窗口未打开，可点击下方链接。设备码登录需在 ChatGPT 安全设置或工作区权限中启用。</p><div class="actions"><a class="primary" id="device-link" target="_blank" rel="noopener noreferrer">打开官方授权页面</a></div><p class="hint" id="login-status">等待官方授权，最多 10 分钟…</p><div class="dialog-actions">${button('cancel-login','取消登录','secondary',account.id)}${button('close','稍后继续','secondary')}</div>`);
  $('#device-code').textContent=value.userCode;$('#device-link').href=value.verificationUrl;
  loginAccount=account.id;startOfficialLoginWatch(account,value);

}
function platformAccountEndpoint(id){
 const account=encodeURIComponent(id);
 return companyPoolAccount(id)?'/api/admin/company-pool/accounts/'+account+'/platform':'/api/admin/platform/accounts/'+account;
}
async function platformLoginFlow(identifier){
 const epoch=authEpoch;modal('<h2 role="status">正在获取平台授权…</h2>');const initial=dialogVersion;
 const endpoint=platformAccountEndpoint(identifier);
 try{const value=await api(endpoint+'/login','POST',{});if(!admin||epoch!==authEpoch||initial!==dialogVersion)return;
 if(value.type==='gemini_browser'){
   const link=new URL(value.verificationUrl);
   if(link.origin!=='https://accounts.google.com'||link.pathname!=='/o/oauth2/auth'||link.username||link.password||link.hash||
     !/^[a-f0-9-]{36}$/.test(value.loginId))throw Error('Google 授权地址无效');
   modal('<h2>Gemini 官方订阅登录</h2><a id="gemini-login-link" class="primary" target="_blank" rel="noopener noreferrer">打开 Google 授权页面</a><form id="gemini-login-form"><label>Google 一次性授权码<input name="code" type="password" autocomplete="off" required maxlength="2048"></label><p class="inline-error" id="gemini-login-error" role="status"></p><div class="dialog-actions"><button class="primary" type="submit">连接 Gemini</button><button id="gemini-login-cancel" class="secondary" type="button">取消</button></div></form>');
   $('#gemini-login-link').href=link.href;
   const view=dialogVersion,base=endpoint+'/login';
   const current=()=>admin&&authEpoch===epoch&&dialogVersion===view;
   const form=$('#gemini-login-form'),code=form.elements.code,submit=form.querySelector('[type=submit]');
   form.onsubmit=async event=>{
     event.preventDefault();
     if(!current()||submit.disabled)return;
     submit.disabled=true;
     const authorization=code.value.trim();
     code.value='';
     try{
       await api(base+'/complete','POST',{loginId:value.loginId,code:authorization});
       if(current()){close();await refresh();toast('Gemini 已连接，可在 Key 权限中选择模型');}
     }catch(error){if(current())$('#gemini-login-error').textContent=error.message;}
     finally{if(current())submit.disabled=false;}
   };
   $('#gemini-login-cancel').onclick=async()=>{
     try{await api(base+'/cancel','POST',{loginId:value.loginId});}
     catch(error){if(current()&&error.status!==409){$('#gemini-login-error').textContent=error.message;return;}}
     if(current())close();
   };
   return;
 }
 if(value.type==='host_cli'){
   const quote=value=>"'"+String(value).replaceAll("'", "'\"'\"'")+"'";
   const env=[['HOME',value.home],['USERPROFILE',value.home],['XDG_CONFIG_HOME',value.home+'/.config'],
     ['XDG_CACHE_HOME',value.home+'/.cache'],['XDG_DATA_HOME',value.home+'/.local/share']];
   const command='cd '+quote(value.cwd)+' && env '+env.map(([key,entry])=>key+'='+quote(entry)).join(' ')+' '+quote(value.binary)+' acp --login';
   modal(`<h2>Gemini 官方订阅登录</h2><p>在 Harbor 服务所用的 Linux 账号下运行命令，完成 Google 授权。</p><pre>${esc(command)}</pre><p id="platform-login-status" role="status">授权完成后会自动读取模型</p><div class="dialog-actions">${button('platform-check','立即读取','primary',identifier)}${button('close','关闭','secondary')}</div>`);
   const view=dialogVersion,deadline=Date.now()+300000;
   const current=()=>admin&&authEpoch===epoch&&view===dialogVersion;
   const poll=async()=>{
     if(!current())return;
     try{
       const outcome=await api(endpoint+'/check','POST',{});
       if(!current())return;
       if(outcome.ready){close();await refresh();toast('Gemini 已连接，可在 Key 权限中选择模型');return;}
     }catch(error){
       if(!current())return;
       if([403,404,409].includes(error.status)){$('#platform-login-status').textContent=error.message;return;}
     }
     if(Date.now()<deadline)loginPoll=setTimeout(poll,12000);
     else $('#platform-login-status').textContent='等待授权超时。授权完成后可立即读取。';
   };
   loginPoll=setTimeout(poll,12000);
   return;
 }
 const url=new URL(value.verificationUrl);if(url.protocol!=='https:'||url.hostname!=='copilot.tencent.com'||url.username||url.password)throw Error('平台授权地址无效');
 modal(`<h2>WorkBuddy 官方登录</h2><p class="hint">在官方页面完成授权；平台不收集账号密码。</p><a id="platform-login-link" class="primary" target="_blank" rel="noopener noreferrer">打开官方授权页面</a><p id="platform-login-status" class="hint">等待授权，最多10分钟…</p><div class="dialog-actions">${button('platform-cancel-login','取消登录','secondary',identifier)}${button('close','稍后继续','secondary')}</div>`);$('#platform-login-link').href=url.href;const view=dialogVersion;
 async function poll(){try{const current=await api('/api/admin/platform/accounts/'+identifier+'/login');if(!admin||epoch!==authEpoch||view!==dialogVersion)return;if(current.state!=='login'){close();await refresh();return toast(current.state==='ready'?'平台已连接':current.message||'授权未完成');}loginPoll=setTimeout(poll,2000);}catch(error){if(admin&&epoch===authEpoch&&view===dialogVersion)$('#platform-login-status').textContent=error.message;}}
 loginPoll=setTimeout(poll,2000);
 }catch(error){if(admin&&epoch===authEpoch&&initial===dialogVersion)modal(`<h2>平台登录未启动</h2><p>${esc(error.message)}</p><div class="dialog-actions">${button('close','关闭','secondary')}</div>`);}
}
async function loginAccountFlow(identifier){
  const account=state.accounts.find(x=>x.id===identifier),epoch=authEpoch;let popup;
  if(account.kind==='codex')try{popup=window.open('about:blank','_blank');if(popup){popup.opener=null;popup.document.title='正在获取官方授权';popup.document.body.textContent='正在获取官方授权，请稍候…';}}catch{}
  modal('<h2>正在获取官方授权…</h2>');
  let view=loginView;
  try{
    const result=await api('/api/admin/accounts/'+identifier+'/login','POST',{});
    if(!admin||epoch!==authEpoch||view!==loginView){popup?.close();return;}
    if(result.type==='browser'){popup?.close();close();await refresh();return toast('请在运行 Harbor 的本机浏览器完成官方登录');}
    if(!validDeviceLogin(result))throw Error('官方授权信息无效，请重新登录');
    loginDialog(account,result);view=loginView;if(popup&&!popup.closed)popup.location.replace(result.verificationUrl);
    await refresh();
  }catch(e){popup?.close();if(admin&&epoch===authEpoch&&view===loginView){modal(`<h2>官方登录未能启动</h2><div class="inline-error">${esc(e.message)}</div><div class="dialog-actions">${button('cancel-login','取消登录','secondary',identifier)}${button('close','关闭','secondary')}</div>`);}throw e;}
}
$('#modal').oncancel=e=>{e.preventDefault();if(managementSecretPending)return;close();};
function formModal(title,sub,fields,onSubmit,{inline=false,headerActions='',cancelAction='close',cancelId='',cancelLabel='取消',submitLabel='保存',embeddedActions=false}={}){const display=html=>{if(inline&&dialogOpen()){dialogVersion++;$('#modal-content').innerHTML=html;$('#modal-content').scrollTop=0;}else modal(html);};display(`${headerActions?`<div class="dialog-heading"><h2>${title}</h2><div class="actions">${headerActions}</div></div>`:`<h2>${title}</h2>`}${sub?`<p class="hint">${sub}</p>`:''}<form id="dialog-form">${fields}<div id="form-error" class="inline-error"></div>${embeddedActions?'':`<div class="dialog-actions"><button class="secondary" type="button" data-action="${esc(cancelAction)}" data-id="${esc(cancelId)}">${esc(cancelLabel)}</button><button class="primary" type="submit">${esc(submitLabel)}</button></div>`}</form>`);const formEpoch=authEpoch,formVersion=dialogVersion;$('#dialog-form').onsubmit=async e=>{e.preventDefault();if(!admin||scopeTransitioning||formEpoch!==authEpoch||formVersion!==dialogVersion)return;const epoch=formEpoch,view=formVersion,btn=e.target.querySelector('[type=submit]');btn.disabled=true;foregroundButton(btn,true);try{await onSubmit(new FormData(e.target),()=>admin&&epoch===authEpoch&&view===dialogVersion&&dialogOpen());}catch(err){if(!admin||epoch!==authEpoch||view!==dialogVersion||!dialogOpen())return;const output=$('#form-error');if(output)output.textContent=err.message;else toast(err.message);}finally{btn.disabled=false;foregroundButton(btn,false);}};bindModelPolicyFields();}
const expirationFields=`<label>有效期<select name="days"><option value="30">30 天</option><option value="7">7 天</option><option value="90">90 天</option><option value="0">永久</option></select></label>`;
const expiresFrom=f=>Number(f.get('days'))?Date.now()+Number(f.get('days'))*86400000:null;

function showSecret(secret,{inline=false,keyId=''}={}){if(!admin)return;const display=html=>{if(inline&&dialogOpen()){dialogVersion++;$('#modal-content').innerHTML=html;$('#modal-content').scrollTop=0;}else{close();modal(html);}};display(`<h2>Key 已生成</h2><p class="hint">Key 已保存，可在员工详情中查看和复制。</p><div class="secret" id="new-secret"></div><div class="dialog-actions">${button('close','完成','secondary')}${button('use-secret','去请求测试','secondary')}${button('copy-secret','复制 Key','primary')}</div>`);$('#new-secret').textContent=secret;$('#new-secret').dataset.keyId=keyId;}
function sessionCostContent(session){
  const view=sessionCostView?.id===session.id?sessionCostView:null;
  if(view?.error)return `<span role="status">${esc(view.error)}</span>${view.expired?'':' '+button('session-cost-retry','重试','text-button',session.id)}`;
  const standard=view?.standard??session.standard;
  if(!standard&&state?.capabilities?.sessionListCounts)return '<span role="status">正在读取…</span>';
  const coverage=referenceCoverage(standard);
  return referenceTotal(standard)+(coverage?'<small>'+esc(coverage)+'</small>':'');
}
async function loadSessionCost(session,window=state?.usageWindow){
  if(!state?.capabilities?.sessionListCounts||session.standard||sessionCostView?.loading)return;
  const view={id:session.id,session,window,epoch:authEpoch,version:dialogVersion,controller:new AbortController(),loading:true,error:'',standard:null};
  sessionCostView=view;
  const current=()=>sessionCostView===view&&admin&&view.epoch===authEpoch&&view.version===dialogVersion&&dialogOpen();
  const paint=()=>{const target=$('#session-reference-cost');if(target&&current())target.innerHTML=sessionCostContent(session);};
  paint();
  try{
    if(!Number.isSafeInteger(window?.start)||!Number.isSafeInteger(window?.end))throw Error('消耗统计窗口暂不可读');
    const query=new URLSearchParams({view:'session-cost',session_id:session.id,session_window_start:window.start});
    const result=await api('/api/admin/state?'+query,'GET',undefined,'',view.controller.signal);
    if(!current())return;
    if(result.view!=='session-cost'||result.sessionId!==session.id||result.usageWindow?.start!==window.start||result.usageWindow?.end!==window.end||!result.standard)throw Error('消耗数据暂不可读');
    view.standard=result.standard;
  }catch(error){if(current()){view.expired=error.status===409;view.error=view.expired?'统计窗口已更新，请关闭后刷新列表':'消耗读取失败';}}
  finally{view.loading=false;paint();}
}
function sessionDisplayId(s){return s.protocol==='responses'?(s.client_session_id||'未获取'):'旧 CLI 会话';}
function sessionStatus(s){return !s.enabled?'已禁止访问':s.state==='active'?'已绑定':s.state==='uncertain'?(s.protocol==='responses'?'可继续 · 用量可能漏计':'需新建会话'):'待首次请求';}
const handoffPhases={none:'近7天暂无转移记录',waiting:'等待当前请求完成',checking:'正在核验目标账号',applying:'正在切换',completed:'已切换',cancelled:'已取消',failed:'失败',superseded:'已被新决定替代',recovery_required:'结果待核对'};
const handoffReasons={cancelled:'管理员取消',wait_timeout:'等待当前请求或切换结束超时',wait_capacity:'等候请求已达上限',expired:'待转移决定已过期',replaced:'已由新决定替代',session_handoff_expired:'转移或临时固定期限已到',session_route_conflict:'绑定或人工配置已变化',session_disabled:'会话或员工已停用',session_context_unsupported:'当前上下文暂不支持跨账号续接',invalid_route_account:'目标账号不可用',session_account_changed:'源或目标账号状态已变化',session_permissions_changed:'访问或模型权限已变化',session_busy:'旧请求结算尚未完成',session_model_unsupported:'目标账号不支持当前模型',service_stopping:'服务正在停止',session_handoff_failed:'核验或保存失败，请重试查询并检查服务状态'};
Object.assign(actionLabels,{'balancing.transfer_schedule':'修改定时转移时点','session.handoff.requested':'登记会话转移','session.handoff.completed':'会话转移完成','session.handoff.cancelled':'取消会话转移','session.handoff.failed':'会话转移失败','session.handoff.superseded':'替换待转移决定'});
function currentHandoff(view){return handoffView===view&&admin&&view.epoch===authEpoch&&view.version===dialogVersion&&dialogOpen();}
function stopHandoffView(){const view=handoffView;if(!view)return;handoffView=null;view.controller.abort();if(view.changed&&admin&&tab==='sessions')render();}
function cacheHandoffBinding(view){
  const row=state?.sessions?.find(s=>s.id===view.id),binding=view.record.binding;if(!row||binding.route_version<(row.route_version??0))return;
  const next={account_id:binding.account_id,account_name:binding.account_name,route_version:binding.route_version,enabled:binding.enabled,nightly_enabled:binding.nightly_enabled,nightly_expires:binding.nightly_expires};
  if(Object.keys(next).some(key=>row[key]!==next[key])){Object.assign(row,next);view.changed=true;}
}
function renderHandoff(view){
  if(!currentHandoff(view))return;
  const box=$('#session-handoff-content'),record=view.record;
  if(!record){box.innerHTML=`<p class="hint">${view.error?esc(view.error):'正在读取实际绑定与转移状态…'}</p><div class="dialog-actions">${view.error?button('handoff-refresh','重试读取','secondary',view.id):''}${button('close','关闭','primary')}</div>`;return;}
  const binding=record.binding,waiting=record.status==='waiting',changing=waiting&&record.phase!=='waiting',cancelAllowed=waiting&&['waiting','checking'].includes(record.phase),available=binding.enabled&&binding.protocol==='responses',locked=view.busy||view.loading||!!view.error;
  const bindingInfo=`<dl class="session-summary"><div class="session-binding"><dt>当前实际绑定</dt><dd><strong>${esc(binding.account_name||binding.account_id)}</strong></dd></div><div><dt>访问状态</dt><dd>${binding.enabled?'允许访问':'已禁止访问'}</dd></div><div><dt>自动调整</dt><dd>${binding.auth_mode==='openai_api'?'API人工固定':binding.nightly_enabled?'已参与':binding.nightly_expires?'固定至 '+beijingDate(binding.nightly_expires):'定时调整关闭，已固定'}</dd></div><div><dt>近7天参考消耗（USD）</dt><dd id="session-reference-cost">${sessionCostContent(view.session)}</dd></div></dl>`;
  if(view.mode==='edit'){
    const accounts=(state?.accounts||[]).filter(a=>a.id!==binding.account_id&&a.kind==='codex'&&a.enabled&&a.state==='ready'&&!a.route_block);
    if(!available||changing||!accounts.length){view.mode='status';view.notice=changing?'当前决定正在核验或切换，请等待结果。':!available?'会话不可修改绑定。':'暂无其他已连接的Codex账号。';renderHandoff(view);return;}
    const selected=accounts.some(a=>a.id===record.target_account_id)?record.target_account_id:accounts[0].id;
    box.innerHTML=`${bindingInfo}<p class="hint">当前请求完成后换绑，不重发模型请求。</p>${waiting?`<p class="notice warn">将替换待转移目标：${esc(record.target_account_name||record.target_account_id)}；新登记失败时保留原决定。</p>`:''}<form id="session-handoff-form"><label>目标账号<select name="account_id">${accounts.map(a=>`<option value="${esc(a.id)}" ${a.id===selected?'selected':''}>${esc(a.name)}</option>`).join('')}</select></label><div id="session-handoff-error" class="inline-error"></div><div class="dialog-actions">${button('handoff-refresh','返回并读取最新状态','secondary',view.id)}<button type="submit" class="primary">${waiting?'替换待转移目标':'登记转移'}</button></div></form>`;
    $('#session-handoff-form').onsubmit=async event=>{
      event.preventDefault();if(!currentHandoff(view)||view.busy)return;const target=new FormData(event.target).get('account_id'),submit=event.target.querySelector('[type=submit]'),selection=event.target.querySelector('[name=account_id]');view.busy=true;submit.disabled=true;selection.disabled=true;$('#session-handoff-error').textContent='';
      try{await api('/api/admin/sessions/'+view.id+'/handoffs','POST',{account_id:target,expected_route_version:binding.route_version,...(waiting?{replace_handoff_id:record.id}:{})},'',view.controller.signal);if(!currentHandoff(view))return;view.busy=false;view.mode='status';view.record=null;view.notice='转移已登记，以实际完成结果为准；关闭弹窗不会取消已登记操作。';await loadHandoff(view);}
      catch(error){if(currentHandoff(view))$('#session-handoff-error').textContent=error.message;}
      finally{view.busy=false;if(currentHandoff(view)){submit.disabled=false;selection.disabled=false;}}
    };return;
  }
  box.innerHTML=`${bindingInfo}${view.error?`<p class="notice warn">${esc(view.error)}。以下为上次读取的快照。</p>`:''}${view.notice?`<p class="hint" role="status">${esc(view.notice)}</p>`:''}<section class="session-transfer"><h3>转移记录 <small>近7天</small></h3><div class="session-transfer-status">${esc(handoffPhases[record.phase]||'状态待核对')}</div>${record.id?`<p>${esc(record.origin==='automatic'?'定时转移':'人工转移')}：${esc(record.source_account_name||record.source_account_id)} → ${esc(record.target_account_name||record.target_account_id)}</p><dl class="session-summary"><div><dt>登记时间</dt><dd>${beijingDate(record.requested)}</dd></div><div><dt>${record.finished?'结束时间':'转移到期'}</dt><dd>${beijingDate(record.finished||record.expires)}</dd></div></dl>${record.reason?`<p class="hint">${esc(handoffReasons[record.reason]||record.reason)}</p>`:''}`:''}</section><div class="session-management-actions"><div class="actions">${binding.consumption_pool==='company'&&!companyOverview()?button('company-session-reassign',binding.reassign_pending?'等待重新分配':'重新分配','secondary',view.id,locked||binding.reassign_pending||!binding.enabled):available&&!companyOverview()?button('handoff-edit',waiting?'修改待转移目标':'修改绑定账号','secondary',view.id,locked||changing):''}${binding.auth_mode!=='openai_api'?button('nightly-session',binding.nightly_enabled?'固定至下次定时调整':'恢复自动调整','secondary',view.id,locked):''}${waiting?button('handoff-cancel','取消待转移','secondary danger',view.id,locked||!cancelAllowed):''}${view.error?button('handoff-refresh','重试读取','secondary',view.id,view.busy||view.loading):''}</div><div class="actions session-access-actions">${button('toggle-session',binding.enabled?'禁止该会话访问':'恢复该会话访问',binding.enabled?'secondary danger':'secondary',view.id,locked)}</div></div>`;

}
async function loadHandoff(view,automatic=false){
  if(!currentHandoff(view)||view.loading||view.busy)return;view.loading=true;let repaint=!automatic;
  try{const record=await api('/api/admin/sessions/'+view.id+'/handoffs','GET',undefined,'',view.controller.signal);if(!currentHandoff(view))return;const validStatus=['none','waiting','completed','cancelled','failed','superseded'].includes(record.status),validPhase=record.status==='waiting'?['waiting','checking','applying','recovery_required'].includes(record.phase):record.phase===record.status;if(!record.binding||record.session_id!==view.id||!Number.isSafeInteger(record.binding.route_version)||record.binding.route_version<0||(record.binding.consumption_pool!=='company'&&(typeof record.binding.account_id!=='string'||!record.binding.account_id))||!validStatus||!validPhase||record.status==='none'&&record.id!==null||record.status!=='none'&&(typeof record.id!=='string'||!record.id))throw Error('服务返回的会话绑定无效，请重试');repaint||=!!view.error||JSON.stringify(record)!==JSON.stringify(view.record);view.record=record;view.error='';cacheHandoffBinding(view);}
  catch(error){if(currentHandoff(view)){view.error=error.message;repaint=true;}}
  finally{
    view.loading=false;
    if(currentHandoff(view)){
      if(repaint)renderHandoff(view);
      // Load optional pricing only after the binding and its controls are ready.
      if(view.record&&!view.error&&sessionCostView?.id!==view.id)void loadSessionCost(view.session,view.usageWindow);
    }
  }
}
async function openSessionHandoff(identifier,edit=false){
  if(!admin)return;const session=state?.sessions?.find(s=>s.id===identifier);if(!session)return toast('会话不在当前列表，请刷新后重试');
  modal(`<h2>管理会话</h2><div class="session-identity"><strong>${esc(session.member_name)}</strong><span class="mono muted">${esc(sessionDisplayId(session))}</span></div><div id="session-handoff-content"></div>`);
  const view={id:identifier,session,usageWindow:state.usageWindow,epoch:authEpoch,version:dialogVersion,controller:new AbortController(),mode:edit?'edit':'status',record:null,error:'',notice:'',loading:false,busy:false,changed:false};handoffView=view;$('#modal').classList.add('session-dialog');renderHandoff(view);await loadHandoff(view);
}
async function cancelSessionHandoff(){
  const view=handoffView;if(!view||!currentHandoff(view)||view.busy||view.loading||view.error||view.record?.status!=='waiting'||!['waiting','checking'].includes(view.record.phase))return;
  view.busy=true;renderHandoff(view);
  try{await api('/api/admin/sessions/'+view.id+'/handoffs/'+view.record.id,'DELETE',undefined,'',view.controller.signal);if(currentHandoff(view))view.notice='已取消待转移，当前执行中的请求继续完成。';}
  catch(error){if(currentHandoff(view))view.notice=error.message;}
  finally{view.busy=false;if(currentHandoff(view))await loadHandoff(view);}
}
function sessionDetail(identifier){
  if(state?.capabilities?.sessionHandoffs&&state.sessions.find(s=>s.id===identifier)?.protocol==='responses')return openSessionHandoff(identifier);
  const s=state.sessions.find(x=>x.id===identifier);if(!s)return toast('会话不在当前列表，请刷新后重试');
  const fixedApi=apiAccount((state.accounts||[]).find(a=>a.id===s.account_id));
  modal(`<h2>管理会话</h2><p class="mono muted">${esc(sessionDisplayId(s))}</p><div class="details-line">员工：${esc(s.member_name)}<br>当前状态：${sessionStatus(s)}<br>绑定账号：${esc(s.account_name)}<br>近7天参考消耗（USD）：<span id="session-reference-cost">${sessionCostContent(s)}</span><br>自动调整：${fixedApi?'API人工固定，不参与定时调整':s.nightly_enabled?'已参与':s.nightly_expires?'固定至 '+beijingDate(s.nightly_expires)+'（北京时间）':'已固定，定时调整关闭'}</div><div class="actions">${s.protocol==='responses'&&s.enabled?button('route-session','修改绑定账号','secondary',s.id):''}${s.protocol==='responses'&&!fixedApi?button('nightly-session',s.nightly_enabled?'固定至下次定时调整':'恢复自动调整','secondary',s.id):''}${button('toggle-session',s.enabled?'禁止该会话访问':'恢复该会话访问',s.enabled?'text-button danger':'secondary',s.id)}</div>${s.protocol!=='responses'?'<p class="hint">旧 CLI Session 的上下文保存在原账号目录，暂不支持修改绑定账号。</p>':''}<div class="dialog-actions">${button('close','关闭','primary')}</div>`);
  void loadSessionCost(s);
}
function typeSourceLabel(source){return source?.kind==='employee'?(source.type_id?'员工默认 · 类型模板v'+source.template_version:'员工默认 · 个人配置'):source?.kind==='type'?'类型模板v'+source.template_version:source?.kind==='custom'?'个人自定义':source?.kind==='retained'?'保留的旧配置':'历史配置';}
function memberLimitWindowLabel(hours){return hours===24?'每日（北京时间00:00重置）':hours===168?'个人7天':hours+'小时';}
function isEmployeeTotal(rules){return rules?.[0]?.scope==='employee';}
function memberLimitRuleLabel(rule){return rule.scope==='employee'?'员工总限额':rule.model;}
function supportsEmployeeTotal(){return state?.capabilities?.memberTotalLimits===true;}
function typeWindowSummary(configuration){return !configuration?'待配置':configuration.enabled?configuration.rules.map(rule=>memberLimitRuleLabel(rule)+' · '+memberLimitWindowLabel(rule.hours)+' '+referenceMoney(Number(rule.limit_usd))).join('；'):'明确不限额';}
function typeModelSummary(models){return models===null?'全部允许':Array.isArray(models)?models.join('、'):'待配置';}
function typeCurrent(view){return admin&&view.epoch===authEpoch&&view.dialog===dialogVersion&&dialogOpen();}
async function openUsageTypes(mode='list',identifier=''){
 if(globalDepartmentView())return chooseBusinessDepartment();
  modal('<h2>使用类型</h2><p>正在读取默认配置…</p>',true);const view={epoch:authEpoch,dialog:dialogVersion},controller=new AbortController();typeController=controller;
  try{
    const catalog=await api('/api/admin/member-types','GET',undefined,'',controller.signal);if(!typeCurrent(view))return;
    const models=Array.isArray(catalog.models)?catalog.models:['list','type-create','metadata','archive'].includes(mode)?[]:(await api('/api/admin/pricing?view=catalog','GET',undefined,'',controller.signal)).rates.map(row=>row.model);if(!typeCurrent(view))return;
    const activeModels=models.filter(platformModelEnabled);
    const types=catalog.types;typeCatalog=types;if(membersData)membersData.types=types;if(mode==='type-create')return showTypeMetadata();if(['metadata','archive'].includes(mode)){const type=types.find(row=>row.id===identifier);if(!type)throw Error('使用类型已变化，请重新打开');return mode==='metadata'?showTypeMetadata(type):showTypeArchive(type);}if(mode==='list'){
      const shown=types.filter(type=>usageTypesShowArchived?!type.enabled:!!type.enabled),archived=types.filter(type=>!type.enabled).length;
      $('#modal-content').innerHTML=`<div class="dialog-heading"><h2>使用类型管理</h2><div class="actions">${button('create-member-type','新增类型','primary')}${archived||usageTypesShowArchived?button('toggle-archived-types',usageTypesShowArchived?'使用中':'已归档（'+fmt(archived)+'）','secondary'):''}</div></div><div class="cards">${shown.map(type=>`<section class="account-card type-template-card"><h3>${esc(type.code)} · ${esc(type.name)}</h3>${type.description?`<p class="type-description">${esc(type.description)}</p>`:''}<p class="hint">${type.enabled?'使用中':'已归档'} · ${fmt(type.members)} 名员工<br>模型：${type.defaults?.allowed_models===null?'不限制':Array.isArray(type.defaults?.allowed_models)?fmt(type.defaults.allowed_models.length)+' 个':'待配置'} · 限额：${!type.defaults?'待配置':type.defaults.usage_limits.enabled?fmt(type.defaults.usage_limits.rules.length)+' 条规则':'不限制'}${typeApplicationSummary(type)}</p><div class="type-card-actions">${button('manage-member-type','管理','secondary',type.id)}</div></section>`).join('')||empty(usageTypesShowArchived?'暂无已归档类型':'暂无使用类型')}</div>`;return;
    }
    if(mode==='edit'){const type=types.find(row=>row.id===identifier);if(!type)throw Error('使用类型已变化，请重新打开');return showTypeEditor(type,types,activeModels);}
    if(mode==='change')return showUsageTypeChange(identifier,types);
    return showTypedMemberForm(types,activeModels);
  }catch(error){if(typeCurrent(view))$('#modal-content').innerHTML=`<h2>使用类型暂不可用</h2><p class="inline-error">${esc(error.message)}</p><div class="dialog-actions">${button('member-types','重新读取','secondary')}${button('close','关闭','primary')}</div>`;}
}
function showTypeMetadata(type=null){
 let view;formModal(type?'修改类型名称与说明':'新增使用类型','',`<label>名称<input name="type_name" maxlength="60" required value="${esc(type?.name||'')}"></label><label>说明（选填）<textarea name="type_description" maxlength="400" rows="3">${esc(type?.description||'')}</textarea></label>${type?'':'<p class="hint">新增后需设置默认模型与限额。</p>'}`,async form=>{
  if(!typeCurrent(view)||view.busy)return;view.busy=true;
  try{await api('/api/admin/member-types'+(type?'/'+type.id:''),type?'PATCH':'POST',{name:String(form.get('type_name')||'').trim(),description:String(form.get('type_description')||'').trim(),...(type?{expected_version:type.version}:{})},'',view.controller.signal);if(!typeCurrent(view))return;usageTypesShowArchived=false;await openUsageTypes();toast(type?'名称与说明已保存':'已新增类型，请设置模型与限额');}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
 });view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;
}
function showTypeArchive(type){
 const enabled=!type.enabled;let view;formModal(enabled?'恢复使用类型':'删除使用类型','',`<p>${esc(type.code+' · '+type.name)}</p><p>${enabled?'恢复后可重新分配，原默认配置保留。':'类型将归档并停止新分配；已有员工、权限、限额和历史记录保留，可从已归档列表恢复。'}</p>`,async()=>{
  if(!typeCurrent(view)||view.busy)return;view.busy=true;
  try{await api('/api/admin/member-types/'+type.id,'PATCH',{enabled,expected_version:type.version},'',view.controller.signal);if(!typeCurrent(view))return;usageTypesShowArchived=false;await openUsageTypes();toast(enabled?'类型已恢复':'类型已归档，已有员工不受影响');}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
 });view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;$('#dialog-form [type="submit"]').textContent=enabled?'确认恢复':'确认删除';
}
function limitModelSelect(model,models=[]){const choices=[...new Set([...models,...(model?[model]:[])])];return `<select name="limit_model" required><option value="">选择模型</option>${choices.map(value=>`<option value="${esc(value)}" ${value===model?'selected':''}>${esc(value)}</option>`).join('')}</select>`;}
function defaultLimitRule(rules,shared){
 const hours=shared&&rules.some(rule=>rule.hours===24)?168:24;
 return {...(shared?{scope:'employee'}:{model:''}),hours,limit_usd:''};
}
function memberLimitRuleFields(rule,models,amountLabel){
 return `${rule.scope==='employee'?'':`<label>模型${limitModelSelect(rule.model,models)}</label>`}<div class="form-grid"><label>窗口<select name="limit_hours"><option value="24" ${rule.hours===24?'selected':''}>每日（北京时间00:00重置）</option><option value="168" ${rule.hours===168?'selected':''}>个人7天</option></select></label><label>${amountLabel}<input name="limit_usd" type="number" min="0" max="999999999999.99" step="0.01" value="${esc(rule.limit_usd)}" required></label></div>`;
}
function typeLimitRowsHtml(rules){return rules.map((rule,index)=>`<fieldset class="member-limit-row">${memberLimitRuleFields(rule,typeEditor?.models||[],'每名员工上限（参考 USD）')}${button('type-limit-remove','删除规则','text-button danger',index)}</fieldset>`).join('');}
function typeLimitMode(value){return value==='true'||value==='employee';}
function typeConfigFields(models){return `<fieldset id="type-model-config" class="type-config-section"><label>模型允许范围<select name="model_policy_mode" required><option value="">请选择</option><option value="limited">只允许指定模型</option><option value="all">明确全部允许</option></select></label><div id="type-model-choices"><label>从本地参考目录多选模型<select name="type_model_picker" multiple size="5">${models.map(model=>`<option value="${esc(model)}">${esc(model)}</option>`).join('')}</select></label><details><summary>手填模型ID</summary><label>每行一个模型ID<textarea name="allowed_models" rows="3"></textarea></label></details></div></fieldset><fieldset id="type-limits-config" class="type-config-section"><label>员工共享限额<select name="type_limits_enabled" required><option value="">请选择</option><option value="employee" ${supportsEmployeeTotal()?'':'hidden'}>员工总限额</option><option value="true">按模型限制</option><option value="false">明确不限额</option></select></label><div id="type-limit-controls"><div id="type-limit-rows"></div>${button('type-limit-add','添加限额规则','secondary')}<p id="type-limit-hint" class="hint"></p></div></fieldset>`;}
function fillTypeConfig(defaults,{chooseDefault=false}={}){
  $('[name="model_policy_mode"]').value=defaults?(defaults.allowed_models===null?'all':'limited'):'';$('[name="allowed_models"]').value=(defaults?.allowed_models||[]).join('\n');
  const modelMode=$('[name="model_policy_mode"]'),toggleModels=()=>{$('#type-model-choices').hidden=modelMode.value!=='limited';};modelMode.onchange=toggleModels;toggleModels();
  const saved=defaults?.usage_limits,rules=saved?.rules||[],ruleMode=isEmployeeTotal(rules)?'employee':'true',drafts={[ruleMode]:rules};
  const limitsControl=$('[name="type_limits_enabled"]');
  let mode=defaults?(saved.enabled?ruleMode:'false'):(chooseDefault&&supportsEmployeeTotal()?'employee':'');
  limitsControl.value=mode;
  const renderLimits=()=>{
    const shared=mode==='employee',enabled=typeLimitMode(mode);
    const visible=enabled?(drafts[mode]?.length?drafts[mode]:shared?[defaultLimitRule([],true)]:[]):[];
    $('#type-limit-controls').hidden=!enabled;
    $('#type-limit-rows').innerHTML=typeLimitRowsHtml(visible);
    $('#type-limit-hint').textContent=shared?'每名员工的模型用量合计，全部 Key 共享。':'每名员工独立获得此限额，全部 Key 共享。';
  };
  limitsControl.onchange=()=>{
    if(typeLimitMode(mode))drafts[mode]=memberLimitRows(new FormData($('#dialog-form')),mode==='employee');
    mode=limitsControl.value;renderLimits();
  };
  renderLimits();
  const picker=$('[name="type_model_picker"]'),modelText=$('[name="allowed_models"]');const syncPicker=()=>{const selected=new Set(modelText.value.split(/\r?\n/).map(value=>value.trim()).filter(Boolean));for(const option of Array.from(picker?.options||[]))option.selected=selected.has(option.value);};syncPicker();modelText.oninput=syncPicker;if(picker)picker.onchange=()=>{$('[name="model_policy_mode"]').value='limited';const text=$('[name="allowed_models"]'),known=new Set(Array.from(picker.options||[]).map(option=>option.value)),extra=text.value.split(/\r?\n/).map(value=>value.trim()).filter(value=>value&&!known.has(value));text.value=[...new Set([...Array.from(picker.selectedOptions).map(option=>option.value),...extra])].join('\n');};
}
function readTypeUsageLimits(form){
 const mode=form.get('type_limits_enabled'),enabled=typeLimitMode(mode);
 if(!enabled&&mode!=='false')throw Error('请选择员工限额方式');
 return {enabled,rules:enabled?memberLimitRows(form,mode==='employee'):[]};
}
function readTypeConfig(form){const mode=form.get('model_policy_mode');if(!['all','limited'].includes(mode))throw Error('请明确选择模型范围及是否限制额度');return {allowed_models:modelPolicyValue(form),usage_limits:readTypeUsageLimits(form)};}
function changeTypeLimitRows(action,identifier){
  const view=typeEditor,mode=$('[name="type_limits_enabled"]').value;
  if(!view||!typeCurrent(view)||view.busy||!typeLimitMode(mode))return;
  const shared=mode==='employee',rules=memberLimitRows(new FormData($('#dialog-form')),shared);
  if(action==='type-limit-add'){
    if(rules.length>=(shared?2:50))return toast(shared?'每日和个人7天各可配置一条':'最多50条规则');
    rules.push(defaultLimitRule(rules,shared));
  }else{const index=Number(identifier);if(!Number.isInteger(index)||index<0||index>=rules.length)return;rules.splice(index,1);}
  $('#type-limit-rows').innerHTML=typeLimitRowsHtml(rules);
}
function typeDefaultsSignature(defaults){return defaults?JSON.stringify({models:defaults.allowed_models===null?null:[...defaults.allowed_models].sort(),enabled:defaults.usage_limits.enabled,rules:defaults.usage_limits.rules.map(rule=>({scope:rule.scope,model:rule.model,hours:rule.hours,limit:Number(rule.limit_usd)}))}):null;}
function typeManagementChanges(form,type){
 const changes={},name=String(form.get('type_name')??type.name).trim(),description=String(form.get('type_description')??type.description??'').trim();
 if(name!==type.name)changes.name=name;if(description!==(type.description||''))changes.description=description;
 if(type.enabled&&(type.defaults||form.get('model_policy_mode')||form.get('type_limits_enabled'))){const defaults=readTypeConfig(form);if(typeDefaultsSignature(defaults)!==typeDefaultsSignature(type.defaults))changes.defaults=defaults;}
 return changes;
}
function typeManagementDirty(identifier){const view=typeEditor;if(!view?.management||view.type.id!==identifier||!typeCurrent(view))return false;try{return Object.keys(typeManagementChanges(new FormData($('#dialog-form')),view.type)).length>0;}catch{return true;}}
function typeApplicationSummary(type){
 if(!type.configured||!Number.isSafeInteger(type.pending_members)||!Number.isSafeInteger(type.exception_members)||type.pending_members<0||type.exception_members<0)return '';
 return `<br>待应用 ${fmt(type.pending_members)} 人 · <span title="员工模型权限、共享限额或名下 Key 的模型权限有单独设置。同一员工也可能有其他待应用的模板设置。">有单独配置 ${fmt(type.exception_members)} 人</span>`;
}
function showTypeEditor(type,types,models){
 let view;formModal('管理类型','',`<section class="management-section"><h3>基本信息</h3><label>名称<input name="type_name" maxlength="60" required value="${esc(type.name)}"></label><label>说明（选填）<textarea name="type_description" maxlength="400" rows="2">${esc(type.description||'')}</textarea></label></section><section class="management-section"><h3>模型与限额</h3><p id="type-latest-info" class="hint">${type.configured?'默认规则 v'+type.default_version:'尚未配置默认规则'}</p><details><summary>复制其他类型配置</summary><label>复制来源<select id="type-copy"><option value="">不复制</option>${types.filter(row=>row.id!==type.id&&row.configured).map(row=>`<option value="${esc(row.id)}">${esc(row.code+' · '+row.name)}</option>`).join('')}</select></label></details>${typeConfigFields(models)}<p class="hint">保存默认不会修改现有员工。</p>${button('type-editor-reload','读取最新版本并保留草稿','text-button')}</section><section class="management-section"><h3>应用配置</h3>${button('apply-member-type','预览并应用到员工','secondary',type.id,!type.enabled||!type.configured)}</section><section class="management-section danger-section">${button('archive-member-type',type.enabled?'删除类型':'恢复类型',type.enabled?'text-button danger':'secondary',type.id)}</section>`,async form=>{
  if(!typeCurrent(view)||view.busy)return;const changes=typeManagementChanges(form,view.type);if(!Object.keys(changes).length){await openUsageTypes();return toast('没有修改');}view.busy=true;
  try{await api('/api/admin/member-types/'+type.id,'PATCH',{...changes,expected_version:view.type.version},'',view.controller.signal);if(!typeCurrent(view))return;await openUsageTypes();toast('类型配置已保存');}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
 },{headerActions:button('type-history','历史版本','secondary',type.id)+button('member-types','返回目录','secondary'),cancelAction:'member-types'});
 view={type,models,management:true,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;typeEditor=view;$('#modal').classList.add('wide');fillTypeConfig(type.defaults);if(!type.defaults){$('[name="model_policy_mode"]').required=false;$('[name="type_limits_enabled"]').required=false;}if(!type.enabled){$('#type-model-config').disabled=true;$('#type-limits-config').disabled=true;}$('#type-copy').onchange=event=>{const source=types.find(row=>row.id===event.target.value);if(source?.defaults)fillTypeConfig(source.defaults);};
}

async function reloadTypeEditor(){const view=typeEditor;if(!view||view.busy||!typeCurrent(view))return;view.busy=true;try{const data=await api('/api/admin/member-types','GET',undefined,'',view.controller.signal);if(!typeCurrent(view))return;if(!view.type){view.types=data.types;const type=data.types.find(row=>row.id===$('[name="type_id"]').value);$('#typed-member-preview').textContent=type?`服务器当前${type.code} · ${type.description}；模板v${type.default_version??'待配置'}；模型${typeModelSummary(type.defaults?.allowed_models)}；${typeWindowSummary(type.defaults?.usage_limits)}。输入已保留，请核对后创建。`:'请选择有效使用类型';return;}const type=data.types.find(row=>row.id===view.type.id);if(!type)throw Error('使用类型不存在');view.type=type;$('#type-latest-info').textContent=`服务器现为v${type.default_version??'待配置'}：模型${typeModelSummary(type.defaults?.allowed_models)}；${typeWindowSummary(type.defaults?.usage_limits)}。你的草稿已保留；核对后保存将覆盖为当前填写内容。`;}catch(error){if(typeCurrent(view))$('#form-error').textContent=error.message;}finally{view.busy=false;}}
function currentTypeHistory(view){return !!view&&typeHistoryView===view&&typeCurrent(view);}
function renderTypeHistory(view){
  if(!currentTypeHistory(view))return;const data=view.data;if(!data){$('#type-history-content').innerHTML=`<p>${view.error?esc(view.error):'正在读取历史模板…'}</p>${button('type-history-reload','重试读取','secondary')}`;return;}
  const disabled=view.loading||view.busy||!!view.error;
  $('#type-history-content').innerHTML=`<p><strong>${esc(data.type.code+' · '+data.type.name)}</strong> · 当前默认v${data.type.default_version??'待配置'}</p><p class="hint">仅显示近7天版本，历史保留数据库。恢复会保存为新的默认版本，不改写原版本，也不会自动影响现有员工。</p>${view.error?`<p class="notice warn">${esc(view.error)}；以下为上次快照，请重新读取后操作。</p>`:''}${data.items.map(item=>`<section class="type-history-item"><h3>默认v${item.version}${item.version===data.type.default_version?' · 当前':''}</h3><p class="hint">${beijingDate(item.created)}</p><p>模型：${esc(typeModelSummary(item.defaults.allowed_models))}<br>每人共享限额：${esc(typeWindowSummary(item.defaults.usage_limits))}</p>${button('type-history-restore','预览恢复此版本','secondary',item.version,disabled||item.version===data.type.default_version)}</section>`).join('')||empty('近7天没有保存的默认版本')}<div class="dialog-actions">${button('type-history-prev','上一页','secondary','',disabled||view.page===0)}${button('type-history-next','下一页','secondary','',disabled||!data.has_more)}${pageSizeControl('type-history',dialogPageSize('type-history'))}${button('type-history-reload','重新读取','secondary','',view.loading||view.busy)}${button('close','关闭','primary')}</div>`;
}
async function loadTypeHistory(view){
  if(!currentTypeHistory(view)||view.loading||view.busy)return;view.loading=true;
  try{const value=await api('/api/admin/member-types/'+view.id+'/templates?after='+view.cursors[view.page]+'&limit='+dialogPageSize('type-history'),'GET',undefined,'',view.controller.signal);if(!currentTypeHistory(view))return;if(value.type?.id!==view.id||!Array.isArray(value.items))throw Error('模板历史响应无效');view.data=value;view.error='';}
  catch(error){if(currentTypeHistory(view))view.error=error.message;}
  finally{view.loading=false;if(currentTypeHistory(view))renderTypeHistory(view);}
}
async function openTypeHistory(identifier){
  modal('<h2>使用类型历史版本</h2><div id="type-history-content"></div>',true);const view={id:identifier,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),page:0,cursors:[0],data:null,error:'',loading:false,busy:false};typeHistoryView=view;renderTypeHistory(view);await loadTypeHistory(view);
}
function previewTypeRestore(version){
  const view=typeHistoryView;if(!currentTypeHistory(view)||view.loading||view.busy||view.error)return;const item=view.data.items.find(item=>item.version===Number(version));if(!item||item.version===view.data.type.default_version)return;const type=view.data.type;
  view.controller.abort();typeHistoryView=null;
  formModal('恢复类型默认版本','保存为新默认版本，不自动影响已有员工。',`<p>${esc(type.code+' · '+type.name)}：从历史v${item.version}恢复，替代当前默认v${type.default_version}。</p><p>新默认模型：${esc(typeModelSummary(item.defaults.allowed_models))}</p><p>新默认员工共享限额：${esc(typeWindowSummary(item.defaults.usage_limits))}</p><p class="hint">保存后可另行预览应用到员工。若当前类型版本已变化，会保留此预览并提示重新读取。</p>${button('type-history','重新读取历史并核对','secondary',view.id)}`,async()=>{
    if(!typeCurrent(restoring)||restoring.busy)return;restoring.busy=true;try{await api('/api/admin/member-types/'+view.id,'PATCH',{expected_version:type.version,restore_version:item.version},'',restoring.controller.signal);if(!typeCurrent(restoring))return;await openTypeHistory(view.id);toast('已保存为新默认版本，现有员工未自动改变');}catch(error){if(typeCurrent(restoring))throw error;}finally{restoring.busy=false;}
  },{inline:true});const restoring={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=restoring.controller;typeEditor=restoring;$('#modal').classList.add('wide');
}

function showTypedMemberForm(types,models){
  const consumptionEnabled=supportsConsumptionPolicy();let view;formModal('创建员工 Key','',`<label>员工名称<input name="name" maxlength="60" required></label><label>使用类型<select name="type_id" required><option value="">请选择使用类型</option><option value="unclassified">未分类</option>${types.filter(type=>type.enabled).map(type=>`<option value="${esc(type.id)}">${esc(type.code+' · '+type.name)}</option>`).join('')}</select></label><p id="typed-member-preview" class="hint">请选择类型后核对模型与每人额度。</p>${expirationFields}${consumptionPolicyFields()}<details id="typed-member-custom"><summary>自定义权限与限额</summary><label>模型配置来源<select name="models_mode"><option value="template">使用此类型默认</option><option value="custom">本员工自定义</option></select></label><label>限额配置来源<select name="limits_mode"><option value="template">使用此类型默认</option><option value="custom">本员工自定义</option></select></label>${typeConfigFields(models)}${button('type-editor-reload','重新核对类型','text-button')}</details>`,async form=>{
    if(!typeCurrent(view)||view.busy)return;const unclassified=form.get('type_id')==='unclassified',type=view.types.find(row=>row.id===form.get('type_id'));if(!type&&!unclassified)throw Error('请明确选择使用类型');const modelMode=unclassified?'custom':form.get('models_mode'),limitMode=unclassified?'custom':form.get('limits_mode'),body={name:form.get('name'),quota:null,expires:expiresFrom(form),type_id:type?.id??null,...(type?{expected_type_version:type.version,expected_template_version:type.default_version}:{}),models_mode:modelMode,limits_mode:limitMode,...consumptionPolicyBody(form,undefined,consumptionEnabled)};
    if(modelMode==='custom'){if(!['all','limited'].includes(form.get('model_policy_mode')))throw Error('请选择自定义模型允许范围');body.allowed_models=modelPolicyValue(form);}if(limitMode==='custom')body.usage_limits=readTypeUsageLimits(form);
    view.busy=true;try{const result=await api('/api/admin/members','POST',body,'',view.controller.signal);if(!typeCurrent(view))return;close();const syncing=refresh();showSecret(result.secret,{keyId:result.keyId});await syncing;}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
  });view={types,models,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;typeEditor=view;$('#modal').classList.add('wide');fillTypeConfig(null,{chooseDefault:true});const sourceVisibility=()=>{$('#type-model-config').disabled=$('[name="models_mode"]').value!=='custom';$('#type-limits-config').disabled=$('[name="limits_mode"]').value!=='custom';};for(const field of ['models_mode','limits_mode'])$('[name="'+field+'"]').onchange=sourceVisibility;sourceVisibility();$('[name="type_id"]').onchange=event=>{const unclassified=event.target.value==='unclassified',type=view.types.find(row=>row.id===event.target.value);for(const name of ['models_mode','limits_mode']){const source=$('[name="'+name+'"]');source.value=unclassified?'custom':'template';const inherited=source.querySelector?.('option[value="template"]');if(inherited)inherited.disabled=unclassified;}$('#typed-member-custom').open=unclassified;sourceVisibility();$('#typed-member-preview').textContent=type?type.description+' '+(type.configured?'类型模板v'+type.default_version+'；模型：'+typeModelSummary(type.defaults.allowed_models)+'；每人：'+typeWindowSummary(type.defaults.usage_limits):'默认规则待配置，请先配置，或明确自定义模型及限额。'):unclassified?'未分类，模型与限额单独配置。':'请选择使用类型';fillTypeConfig(type?.defaults);};
}

function showUsageTypeChange(identifier,types){
  const member=knownMember(identifier);if(!member)return toast('员工已变化，请刷新后重试');let view;
  const available=types.filter(type=>type.enabled);
  formModal('调整使用类型','',`<label>使用类型<select name="type_id" required><option value="">请选择</option>${available.map(type=>`<option value="${esc(type.id)}" ${type.id===member.usage_type_id?'selected':''}>${esc(type.code+' · '+type.name)}</option>`).join('')}</select></label>
  <label>配置方式<select name="type_change_mode"><option value="keep">仅修改类型，保留当前配置</option><option value="limits">应用类型限额，保留模型权限</option><option value="defaults">应用类型限额和模型权限</option></select></label>
  <p class="hint">当前限额：${esc(typeWindowSummary(member.usage_limits))}</p><p class="hint" id="type-change-preview"></p>`,async form=>{
    if(!typeCurrent(view)||view.busy)return;
    const type=available.find(row=>row.id===form.get('type_id')),mode=form.get('type_change_mode');
    if(!type)throw Error('请选择使用类型');
    if(!['keep','limits','defaults'].includes(mode))throw Error('请选择配置方式');
    if(mode!=='keep'&&!type.configured)throw Error('此类型默认规则待配置');
    view.busy=true;
    try{
      if(mode==='keep'){
        if(type.id===member.usage_type_id)return close();
        await api('/api/admin/members/'+identifier+'/type','PATCH',{type_id:type.id,expected_type_version:type.version,expected_usage_type_version:member.usage_type_version,apply_defaults:false},'',view.controller.signal);
        if(!typeCurrent(view))return;
        close();await refresh();toast('使用类型已更新，模型和限额已保留');return;
      }
      const scope={member_ids:[identifier],member_versions:[{id:identifier,usage_type_version:member.usage_type_version,defaults_version:member.defaults_version}]};
      const result=await api('/api/admin/member-config-batches/preview','POST',{scope,type_id:type.id,expected_type_version:type.version,models:mode==='defaults',limits:true,classify:true,overwrite_exceptions:true},'',view.controller.signal);
      if(typeCurrent(view))await openMemberBatch(result.id);
    }catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
  });view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;typeEditor=view;
  const typeInput=$('[name="type_id"]'),modeInput=$('[name="type_change_mode"]'),submit=$('#dialog-form [type="submit"]');
  const update=()=>{
    const type=available.find(row=>row.id===typeInput.value),apply=modeInput.value!=='keep';
    const modelSummary=modeInput.value==='defaults'&&type?.configured?'；模型：'+typeModelSummary(type.defaults.allowed_models):'';
    $('#type-change-preview').textContent=type?'类型默认限额：'+typeWindowSummary(type.defaults?.usage_limits)+modelSummary:'';
    submit.textContent=apply?'预览变更':'保存类型';
  };
  typeInput.onchange=modeInput.onchange=update;update();
}

const batchReasons={execution_interrupted:'后台执行中断，尚未完成，可重试',configuration_changed:'员工配置或Key集合已变化，未覆盖',member_removed:'员工已移除',template_changed:'目标类型或模板已变化，请重新预览',configuration_failed:'员工配置保存失败，可只重试失败项',admin_cancelled:'管理员取消剩余操作'};
const batchStates={preview:'待确认预览',queued:'已受理 · 等待Worker或执行中',completed:'执行结束',cancelled:'已取消剩余操作',pending:'等待执行',success:'已应用',unchanged:'配置不变',skipped:'已跳过',failed:'失败'};
async function configureMemberBatch(scope,targetId='',{overwriteExceptions=true}={}){
 if(globalDepartmentView())return chooseBusinessDepartment();
  modal('<h2>应用员工配置</h2><p>正在读取类型默认…</p>',true);const loading={epoch:authEpoch,dialog:dialogVersion},controller=new AbortController();typeController=controller;
  try{const catalog=await api('/api/admin/member-types','GET',undefined,'',controller.signal);if(!typeCurrent(loading))return;let view;
    formModal('预览并应用员工配置',scope.type_id?'范围为此类型全部未删除员工，不受员工搜索条件缩小。':'只处理选定员工。预览将固定员工、Key及配置版本，执行时发生变化的对象跳过。',`<label>目标类型与默认<select name="batch_type" required><option value="">请选择</option>${catalog.types.filter(type=>type.enabled).map(type=>`<option value="${esc(type.id)}" ${type.id===targetId?'selected':''}>${esc(type.code+' · '+type.name)}</option>`).join('')}</select></label><label>模型权限<select name="batch_models"><option value="apply">应用目标默认</option><option value="keep">保留原配置</option></select></label><label>员工共享限额<select name="batch_limits"><option value="apply">应用目标默认</option><option value="keep">保留原配置</option></select></label><label>员工使用类型<select name="batch_classify"><option value="keep">保留当前类型</option><option value="apply">同时改为目标类型</option></select></label><label>个人及Key例外<select name="batch_overwrite"><option value="overwrite" ${overwriteExceptions?'selected':''}>应用目标默认，覆盖个人及Key例外</option><option value="keep" ${overwriteExceptions?'':'selected'}>保留个人及Key例外，这些项目不应用目标默认</option></select></label><p class="hint">默认将所选模型权限与共享限额应用到员工及其Key；选择保留例外时，对应项目保持原值。请逐项核对预览后确认。</p>`,async form=>{
      if(!typeCurrent(view)||view.busy)return;const type=catalog.types.find(row=>row.id===form.get('batch_type'));if(!type)throw Error('请选择目标类型');view.busy=true;try{const result=await api('/api/admin/member-config-batches/preview','POST',{scope,type_id:type.id,expected_type_version:type.version,models:form.get('batch_models')==='apply',limits:form.get('batch_limits')==='apply',classify:form.get('batch_classify')==='apply',overwrite_exceptions:form.get('batch_overwrite')==='overwrite'},'',view.controller.signal);if(typeCurrent(view))await openMemberBatch(result.id);}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
    });view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;typeEditor=view;$('#modal').classList.add('wide');$('#dialog-form').querySelector('[type=submit]').textContent='生成固定目标预览';
  }catch(error){if(typeCurrent(loading))$('#modal-content').innerHTML=`<h2>无法读取类型</h2><p>${esc(error.message)}</p>`;}
}
function batchMemberSyncMarkup(view){return view.syncing?'<p class="hint" role="status">结果已更新，正在同步员工列表…</p>':view.syncError?`<p class="notice warn">${esc(view.syncError)}</p>`:'';}
function syncBatchMembers(view,current,render,refreshPage){
 if(!current(view)||view.synced||view.syncing)return;
 view.syncing=true;view.syncError='';render(view);
 view.syncPromise=(async()=>{try{
  const updated=tab==='members'&&pagedPeople()?await loadMembers():await refresh(refreshPage);
  if(!updated)throw Error('员工列表未同步，请点击刷新结果重试');
  if(current(view))view.synced=true;
 }catch(error){if(current(view))view.syncError=error.message;}finally{view.syncing=false;if(current(view))render(view);}})();
}
function currentMemberBatch(view){return !!view&&memberBatchView===view&&typeCurrent(view);}
function batchExecutionFeedback(view){return view.executing?'<p class="hint" role="status">正在应用，请稍候…</p>':'';}
function renderMemberBatch(view){
  if(!currentMemberBatch(view))return;const record=view.record;if(!record){$('#member-batch-content').innerHTML=`<p>${view.error?esc(view.error):'正在读取预览与逐人结果…'}</p>${button('member-batch-refresh','重新读取','secondary')}`;return;}
  const total=Object.values(record.counts).reduce((sum,count)=>sum+count,0),disabled=view.loading||view.busy||!!view.error,actionDisabled=disabled||view.syncing||!!view.syncError,terminal=['completed','cancelled'].includes(record.status);
  const summary=Object.entries(record.counts).map(([status,count])=>esc(batchStates[status]||status)+' '+fmt(count)).join(' · ');
  $('#member-batch-content').innerHTML=`<p><strong>${esc(batchStates[record.status]||record.status)}</strong> · 固定 ${fmt(total)} 名员工 · ${record.direction==='undo'?'撤销配置':'应用配置'}</p><p class="hint">${summary}${record.execution_failed?'；后台任务已中断，可只重试未完成项。':''}<br>创建 ${beijingDate(record.created)}；预览有效至 ${beijingDate(record.expires)}。</p>${batchExecutionFeedback(view)}${view.error?`<p class="notice warn">${esc(view.error)}。以下为上次快照，请刷新后操作。</p>`:''}${batchMemberSyncMarkup(view)}<div class="member-batch-items">${record.items.map(item=>{const before=item.before_config,next=item.desired_config,changedKeys=next.keys.filter(key=>{const old=before.keys.find(row=>row.id===key.id);return JSON.stringify(old.allowed_models)!==JSON.stringify(key.allowed_models)||JSON.stringify(old.model_source)!==JSON.stringify(key.model_source);});return `<section class="account-card"><h3>${esc(item.member_name)} <span class="badge">${esc(batchStates[item.status]||item.status)}</span></h3><p>类型：${esc(before.usage_type_label||'未分类')} → ${esc(next.usage_type_label||'未分类')}<br>后续新Key默认：${esc(typeModelSummary(before.default_models))} → ${esc(typeModelSummary(next.default_models))}<br>员工共享限额：${esc(typeWindowSummary(before.usage_limits))} → ${esc(typeWindowSummary(next.usage_limits))}</p><p class="hint">固定 ${fmt(before.keys.length)} 个 Key；将更新 ${fmt(changedKeys.length)} 个。${item.exceptions.length?'个人／Key例外 '+fmt(item.exceptions.length)+' 项，详见下方。':''}${item.reason?' '+esc(batchReasons[item.reason]||'结果待核对'):''}</p>${item.exceptions.length?`<details><summary>个人／Key例外处理</summary>${item.exceptions.map(exception=>`<p class="hint">${exception.component==='key'?'单个 Key':exception.component==='models'?'员工后续Key默认':'员工共享限额'} · ${esc(typeSourceLabel({kind:exception.source}))}，本批${exception.action==='overwritten'?'将覆盖':'保留'}。</p>`).join('')}</details>`:''}<details><summary>逐Key模型变化与来源</summary>${next.keys.map((key,index)=>{const old=before.keys.find(row=>row.id===key.id);return `<p class="hint">Key ${index+1}（${esc(key.id.slice(-8))}）：${esc(typeModelSummary(old.allowed_models))} → ${esc(typeModelSummary(key.allowed_models))}；${esc(typeSourceLabel(old.model_source))} → ${esc(typeSourceLabel(key.model_source))}</p>`;}).join('')||'<p class="hint">没有未删除的Key，仍可更新员工后续Key默认及共享限额。</p>'}</details></section>`;}).join('')}</div><div class="actions">${button('member-batch-prev','上一页','secondary','',disabled||view.page===0)}${button('member-batch-next','下一页','secondary','',disabled||!record.has_more)}${pageSizeControl('member-batch',dialogPageSize('member-batch'))}<span class="hint">第 ${view.page+1} 页</span></div><div class="dialog-actions member-batch-actions">${record.status==='preview'?button('member-batch-execute','确认应用固定目标','primary','',actionDisabled||record.expires<=Date.now()):''}${record.status==='queued'||record.status==='preview'?button('member-batch-cancel','取消剩余操作','text-button danger','',actionDisabled):''}${(terminal&&record.counts.failed||record.execution_failed)?button('member-batch-retry','只重试失败项（先预览）','secondary','',actionDisabled):''}${terminal&&record.direction!=='undo'&&record.counts.success?button('member-batch-undo','撤销已应用项（先预览）','secondary','',actionDisabled):''}${button('member-batch-refresh','刷新结果','secondary','',view.loading||view.busy)}${button('close','关闭','secondary')}</div>`;
}
async function loadMemberBatch(view,automatic=false){
  if(!currentMemberBatch(view)||view.loading||view.busy)return;view.loading=true;let repaint=!automatic;
  try{const value=await api('/api/admin/member-config-batches/'+view.id+'?after='+view.cursors[view.page]+'&limit='+dialogPageSize('member-batch'),'GET',undefined,'',view.controller.signal);if(!currentMemberBatch(view))return;if(value.id!==view.id||!Array.isArray(value.items)||!value.counts)throw Error('配置结果无效');repaint||=!!view.error||JSON.stringify(value)!==JSON.stringify(view.record);view.record=value;view.error='';}
  catch(error){if(currentMemberBatch(view)){view.error=error.message;repaint=true;}}
  finally{view.loading=false;if(repaint&&currentMemberBatch(view))renderMemberBatch(view);}
  if(currentMemberBatch(view)&&!view.error&&['completed','cancelled'].includes(view.record?.status))syncBatchMembers(view,currentMemberBatch,renderMemberBatch,tab==='members');
}
async function openMemberBatch(identifier){modal('<h2>员工配置预览与结果</h2><div id="member-batch-content"></div>',true);const view={id:identifier,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),page:0,cursors:[0],record:null,error:'',loading:false,busy:false};memberBatchView=view;renderMemberBatch(view);await loadMemberBatch(view);}
async function turnMemberBatch(next){const view=memberBatchView;if(!currentMemberBatch(view)||view.loading||view.busy)return;if(next){if(!view.record?.has_more)return;view.cursors[view.page+1]=view.record.after;view.page++;}else{if(!view.page)return;view.page--;}await loadMemberBatch(view);}
async function actMemberBatch(action){
  const view=memberBatchView;if(!currentMemberBatch(view)||view.busy||view.loading||view.error||view.syncing||view.syncError)return;view.busy=true;view.executing=action==='execute';renderMemberBatch(view);
  try{const result=await api('/api/admin/member-config-batches/'+view.id+(action==='cancel'?'':'/'+action),action==='cancel'?'DELETE':'POST',action==='cancel'?undefined:{},'',view.controller.signal);if(!currentMemberBatch(view))return;if(action==='retry'||action==='undo'){await openMemberBatch(result.id);return;}view.busy=false;await loadMemberBatch(view);if(action==='execute'&&currentMemberBatch(view)&&view.error)await loadMemberBatch(view,true);if(currentMemberBatch(view)&&!view.error){toast(action==='execute'?(result.status==='completed'?'应用完成':'已受理，以逐人实际结果为准'):'已取消剩余操作，已完成配置保留');}}
  catch(error){
   if(!currentMemberBatch(view))return;
   if(action==='execute'&&(error instanceof TypeError||[502,503,504].includes(error.status))){
    view.busy=false;await loadMemberBatch(view);
    if(currentMemberBatch(view)&&!view.error&&view.record?.status==='preview')toast(error.message);
   }else view.error=error.message;
  }
  finally{view.busy=false;view.executing=false;if(currentMemberBatch(view))renderMemberBatch(view);}
}
async function openMemberBatchHistory(before=''){
  modal('<h2>近7天配置记录</h2><p>正在读取…</p>',true);const view={epoch:authEpoch,dialog:dialogVersion},controller=new AbortController();typeController=controller;historyListView={...view,kind:'batch-history'};
  try{const result=await api('/api/admin/member-config-batches?'+new URLSearchParams({limit:dialogPageSize('batch-history'),...(before?{before}:{})}),'GET',undefined,'',controller.signal);if(!typeCurrent(view))return;$('#modal-content').innerHTML=`<h2>近7天配置记录</h2>${result.items.map(item=>`<div class="mini-row"><span>${beijingDate(item.created)} · ${esc(batchStates[item.status]||item.status)} · ${fmt(item.members)}人 · ${item.direction==='undo'?'撤销':'应用'}</span>${button('member-batch-open','查看逐人结果','secondary',item.id)}</div>`).join('')||empty('暂无配置记录')}<div class="pager">${result.has_more?button('member-batch-history','更早记录','secondary',result.before):''}${pageSizeControl('batch-history',dialogPageSize('batch-history'))}</div><div class="dialog-actions">${button('member-batch-history','回到最新','secondary')}${button('close','关闭','primary')}</div>`;}catch(error){if(typeCurrent(view))$('#modal-content').innerHTML=`<h2>配置记录暂不可用</h2><p>${esc(error.message)}</p>`;}
}

const consumptionPolicyLabels={inherit:'订阅优先（默认）',api_only:'仅 API Key',subscription_only:'仅订阅',api_first:'API Key 优先',department_api_first:'部门 Key 优先'};
function supportsConsumptionPolicy(){return state?.capabilities?.consumptionPolicy===true;}
function validConsumptionPolicy(key){return Object.hasOwn(consumptionPolicyLabels,key?.consumption_policy)&&Number.isSafeInteger(key?.consumption_policy_version)&&key.consumption_policy_version>=0;}
function consumptionPolicyFields(policy='inherit'){return supportsConsumptionPolicy()?`<label>消耗来源<select name="consumption_policy" required>${Object.entries(consumptionPolicyLabels).filter(([value])=>value!=='department_api_first'||state?.capabilities?.apiKeyBudgets===true).map(([value,label])=>`<option value="${value}" ${policy===value?'selected':''}>${label}</option>`).join('')}</select></label><p class="hint">修改对新受理的请求生效。部门 Key 优先会先使用本部门可用 Key，没有可用 Key 时回退公司池。备用账号须支持当前模型和接口。受保护会话只走内部订阅。</p>` : '';}
function consumptionPolicyBody(form,version,enabled=supportsConsumptionPolicy()){if(enabled!==supportsConsumptionPolicy())throw Error('权限配置能力已变化，请重新打开后确认');if(!enabled)return {};const policy=form.get('consumption_policy');if(!Object.hasOwn(consumptionPolicyLabels,policy))throw Error('请选择消耗来源');return {consumption_policy:policy,...(version===undefined?{}:{expected_consumption_policy_version:version})};}
async function memberModelCatalog(signal,{forLimits=false}={}){
  const team=managementIdentity&&departmentView!=='global';
  const [catalog,platform]=await Promise.all([
    api(team?'/api/admin/member-types':'/api/admin/pricing?view=catalog','GET',undefined,'',signal),
    state?.capabilities?.geminiSubscription?api('/api/admin/platform/catalog','GET',undefined,'',signal).catch(()=>null):null
  ]);
  if(team&&!Array.isArray(catalog.models))throw Error('模型目录尚不可用，请刷新后重试');
  const external=new Set(catalog.external_models??[]);
  const visibleCodex=model=>platformEnabled('openai')&&(external.has(model)||visibleCodexModel(model)&&!visiblePlatformModel(model));
  if(forLimits){
    const livePlatformModels=new Set(platform?.models??[]);
    const visibleRate=model=>visibleCodex(model)||state?.capabilities?.geminiSubscription&&typeof model==='string'&&
      (model.startsWith('google-standard/')||visiblePlatformModel(model)&&livePlatformModels.has(model));
    const rates=team?catalog.models.filter(visibleRate).map(model=>({model})):(catalog.rates??[]).filter(row=>visibleRate(row.model));
    return {...catalog,rates};
  }
  const codex=team?catalog.models.filter(visibleCodex).map(model=>({model})):(catalog.rates??[]).filter(row=>visibleCodex(row.model));
  const rates=new Map(codex.map(row=>[row.model,row]));
  for(const model of platform?.models??[])if(visiblePlatformModel(model))rates.set(model,{model});
  return {...catalog,rates:[...rates.values()]};
}
function memberConfigurationActions(memberId,mode){
  const limit=button('member-config','员工总限额',mode==='limits'?'primary':'secondary',memberId,mode==='limits');
  const models=button('member-config-models','Key 权限',mode==='models'?'primary':'secondary',memberId,mode==='models');
  return limit+models;
}
function memberConfigLoading(memberId,mode,title){
  const heading=mode?`<div class="dialog-heading"><h2>员工配置</h2><div class="actions">${memberConfigurationActions(memberId,mode)}</div></div>`:`<h2>${title}</h2>`;
  modal(heading+'<p role="status">正在读取…</p>');
  return memberConfigRead=new AbortController();
}
function memberConfigurationKeys(memberId){
  return (pagedPeople()?(memberDetailData?.member?.id===memberId?memberDetailData.rows:[]):(state?.keys||[])).filter(row=>row.member_id===memberId);
}
function openMemberModelConfiguration(memberId){
  if(!knownMember(memberId))return toast('员工已变化，请刷新后重试');
  const [key]=memberConfigurationKeys(memberId);
  if(key)return openKeyPermissions(key.id,{combined:true});
  modal(`<div class="dialog-heading"><h2>员工配置</h2><div class="actions">${memberConfigurationActions(memberId,'models')}</div></div><p>当前没有可配置的 Key。</p><div class="dialog-actions">${button('member-detail','返回','secondary',memberId)}</div>`);
}
function memberConfigurationKeyFields(memberId,selected){
  const keys=memberConfigurationKeys(memberId),page=memberDetailData?.member?.id===memberId?memberDetailData.pagination:null;
  if(keys.length===1&&!(page?.totalPages>1))return `<p class="hint">员工 Key${keys[0].prefix?' · '+esc(keys[0].prefix)+'…':''}</p>`;
  const options=keys.map((key,index)=>`<option value="${esc(key.id)}" ${key.id===selected?'selected':''}>Key ${fmt((page?(page.page-1)*page.pageSize:0)+index+1)}${key.prefix?' · '+esc(key.prefix)+'…':''}</option>`).join('');
  return `<label>修改哪把 Key<select id="member-config-key">${options}</select></label>${page?.totalPages>1?`<div class="pager">${button('member-config-models-page','上一页','secondary',memberId+':'+(page.page-1),page.page<=1)}<span>第 ${page.page}／${page.totalPages} 页</span>${button('member-config-models-page','下一页','secondary',memberId+':'+(page.page+1),page.page>=page.totalPages)}</div>`:''}`;
}
async function openKeyPermissions(identifier,{notice='',combined=false}={}){
  const cached=knownKey(identifier);if(!cached)return toast('Key已变化，请刷新后重试');
  const enabled=supportsConsumptionPolicy(),memberId=cached.member_id,controller=memberConfigLoading(memberId,combined?'models':null,'Key权限');const version=dialogVersion,epoch=authEpoch;
  const current=()=>admin&&version===dialogVersion&&epoch===authEpoch&&dialogOpen();
  const readFailed=(title,message)=>{
    const heading=combined?`<div class="dialog-heading"><h2>员工配置</h2><div class="actions">${memberConfigurationActions(memberId,'models')}</div></div>`:`<h2>${title}</h2>`;
    modal(`${heading}<p>${esc(message)}</p><div class="dialog-actions">${button('member-detail','返回','secondary',memberId)}${combined?'<button id="member-config-key-retry" type="button" class="primary">重新读取</button>':button('key-models','重新读取','primary',identifier)}</div>`);
    if(combined)$('#member-config-key-retry').onclick=()=>openKeyPermissions(identifier,{combined:true});
  };
  let policy;
  try{policy=enabled?await api('/api/admin/keys/'+identifier+'/policy','GET',undefined,'',controller.signal):cached;}
  catch(error){if(current())readFailed('无法读取Key权限',error.message);return;}
  if(!current())return;
  const allowed=policy?.allowed_models;
  if(!(allowed===null||Array.isArray(allowed)&&allowed.every(model=>typeof model==='string'&&model.length>0&&model===model.trim()))||
    !Number.isSafeInteger(policy.model_policy_version)||policy.model_policy_version<0||
    enabled&&(!validConsumptionPolicy(policy)||policy.key_id!==identifier||policy.member_id!==memberId)){
    readFailed('Key权限待核对','未取得完整权限，请刷新后重新确认。');return;
  }
  formModal(combined?'员工配置':enabled?'Key权限':'Key模型权限','',`${combined?memberConfigurationKeyFields(cached.member_id,identifier):''}${notice?`<p role="alert" class="inline-error">${esc(notice)}</p>`:''}${modelPolicyFields(allowed,{suggestions:true})}${enabled?consumptionPolicyFields(policy.consumption_policy):''}`,async (form,formCurrent)=>{
    if(enabled&&!supportsConsumptionPolicy())throw Error('权限配置能力已变化，请重新打开后确认');
    const models=modelPolicyValue(form),modelsChanged=!enabled||JSON.stringify(models)!==JSON.stringify(allowed);
    const changes={...(modelsChanged?{allowed_models:models,expected_model_policy_version:policy.model_policy_version}:{}),...(enabled?consumptionPolicyBody(form,policy.consumption_policy_version):{})};
    try{if(Object.keys(changes).length)await api('/api/admin/keys/'+identifier,'PATCH',changes);}
    catch(error){if(enabled&&error.status===409&&formCurrent()){await openKeyPermissions(identifier,{combined,notice:'权限已变化，已重新读取；请核对后再次保存。'});return;}throw error;}
    if(!formCurrent())return;await refresh();if(!formCurrent())return;await memberDetail(cached.member_id);toast('权限已更新');
  },{headerActions:combined?memberConfigurationActions(cached.member_id,'models'):'',cancelAction:'member-detail',cancelId:cached.member_id});
  if(combined&&$('#member-config-key'))$('#member-config-key').onchange=event=>{const id=event.target.value;if(memberConfigurationKeys(cached.member_id).some(key=>key.id===id))void openKeyPermissions(id,{combined:true});};
  bindKeyModelSuggestions();
}

function bindKeyModelSuggestions(){
  const epoch=authEpoch,suggestion=$('#key-model-suggestion');if(suggestion)suggestion.onchange=event=>{if(!event.target.value)return;const field=$('[name="allowed_models"]');field.value=[...new Set([...field.value.split(/[,，\s]+/).filter(Boolean),event.target.value])].join('\n');$('[name="model_policy_mode"]').value='limited';event.target.value='';};
  const catalogController=memberConfigRead=new AbortController(),formVersion=dialogVersion;
  void memberModelCatalog(catalogController.signal).then(catalog=>{
    if(catalogController.signal.aborted||!admin||epoch!==authEpoch||formVersion!==dialogVersion||!dialogOpen())return;
    if(!Array.isArray(catalog?.rates))return;
    const models=catalog.rates.map(rate=>rate?.model).filter(model=>typeof model==='string'&&model.trim());
    if(!models.length)return;
    suggestion.innerHTML='<option value="">选择模型加入列表</option>'+models.map(model=>`<option value="${esc(model)}">${esc(model)}</option>`).join('');
    $('#key-model-suggestion-field').hidden=false;
  },()=>{/* Manual entry remains available when suggestions cannot be loaded. */});

}

function modelPolicyFields(allowed=null,{suggestions=false}={}){return `<label>模型权限<select name="model_policy_mode"><option value="all" ${allowed===null?'selected':''}>${managementIdentity&&departmentView!=='global'?'跟随团队权限':'不限制'}</option><option value="limited" ${allowed!==null?'selected':''}>只允许指定模型</option></select></label><div data-model-policy-fields ${allowed===null?'hidden':''}>${suggestions?'<label id="key-model-suggestion-field" hidden>从已知模型添加<select id="key-model-suggestion"></select></label>':''}<label>允许的模型ID（每行一个）<textarea name="allowed_models" rows="3" placeholder="填写精确模型ID，如 gpt-6.1-sol">${esc((allowed||[]).join('\n'))}</textarea></label><p class="hint">选择“只允许指定模型”后必须填写；服务端精确匹配，不支持通配符或codex/claude路由别名。选择“不限制”时忽略列表。</p></div>`;}
function bindModelPolicyFields(){const mode=$('[name="model_policy_mode"]'),fields=$('[data-model-policy-fields]');if(!mode||!fields)return;const toggle=()=>{fields.hidden=mode.value!=='limited';};mode.onchange=toggle;toggle();}
function modelPolicyValue(form){return form.get('model_policy_mode')==='limited'?String(form.get('allowed_models')||'').split(/[,，\s]+/).filter(Boolean):null;}
function memberLimitRows(form,shared=false){
  const windows=form.getAll('limit_hours'),amounts=form.getAll('limit_usd');
  if(shared)return windows.map((hours,index)=>({scope:'employee',hours:Number(hours),limit_usd:amounts[index]}));
  return form.getAll('limit_model').map((model,index)=>({model:model.trim(),hours:Number(windows[index]),limit_usd:amounts[index]}));
}
function memberSavedUsage(editor){
  return editor.usage?.length?`<div class="table-wrap"><table><thead><tr><th>限额范围 / 窗口</th><th>已用 / 上限 USD</th><th>状态</th></tr></thead><tbody>${editor.usage.map(row=>`<tr><td>${esc(memberLimitRuleLabel(row))}<small>${esc(memberLimitWindowLabel(row.hours))}</small>${row.next_reset_at?`<small>下次重置 ${esc(beijingDate(row.next_reset_at))}（北京时间）</small>`:''}</td><td>${referenceMoney(row.used_usd)} / ${referenceMoney(row.limit_usd)}</td><td>${!editor.savedEnabled?'限额关闭':row.invalid_model?'模型规则待修正':row.exceeded?'已达上限':row.unresolved?'计量待核对':'可用'}${row.in_flight?`<small>${row.in_flight}个请求执行中</small>`:''}</td></tr>`).join('')}</tbody></table></div>`:'';
}
function renderMemberLimits(){
  const editor=memberLimitEditor;if(!editor)return;
  const disabled=editor.enabled?'':'disabled';
  const controls=supportsEmployeeTotal()&&(!editor.combined||!editor.shared)?`<label>限额方式<select id="member-limit-scope" ${disabled}><option value="employee" ${editor.shared?'selected':''}>员工总限额</option><option value="model" ${!editor.shared?'selected':''}>按模型限制</option></select></label>`:'';
  const rows=editor.rules.map((rule,index)=>`<fieldset class="member-limit-row" ${disabled}>${memberLimitRuleFields(rule,editor.models,'上限（参考 USD）')}${button('member-limit-remove','删除此规则','text-button danger',index)}</fieldset>`).join('');
  const usage=editor.combined&&editor.usage===null
    ? (editor.hasSavedRules?'<div id="member-saved-usage"><button type="button" class="secondary" id="member-read-usage">查看已用额度</button><span role="status" id="member-usage-status"></span></div>':'')
    : memberSavedUsage(editor);
  const help=editor.shared?'全部模型和 Key 的已计价用量合计。':editor.combined?'当前仍使用旧模型限额，可以改用员工总限额。':'同一模型的限额由全部 Key 共享。0 表示暂停该模型。';
  formModal(editor.combined?'员工配置':'员工用量限额','',`<div class="form-grid"><label>限额开关<select id="member-limit-enabled" name="limits_enabled"><option value="off" ${!editor.enabled?'selected':''}>关闭</option><option value="on" ${editor.enabled?'selected':''}>开启</option></select></label>${controls}</div><p class="hint">${help}</p>${rows}${button('member-limit-add','添加限额规则','secondary','',!editor.enabled||editor.rules.length>=(editor.shared?2:50))}${usage}`,async form=>{
    const payload={expected_version:editor.version,enabled:form.get('limits_enabled')==='on'};
    if(payload.enabled)payload.rules=memberLimitRows(form,editor.shared);
    const epoch=authEpoch,view=dialogVersion,result=await api('/api/admin/members/'+editor.id+'/usage-limits','PATCH',payload);
    if(epoch!==authEpoch||view!==dialogVersion||!admin||!dialogOpen())return;
    if(typeof result.enabled!=='boolean'||!Number.isSafeInteger(result.version)||!Array.isArray(result.rules)||(result.usage_pending!==true&&!Array.isArray(result.usage)))throw Error('限额保存结果未能核对，请重新读取后确认');
    const configuration={enabled:result.enabled,version:result.version,rules:result.rules};
    for(const member of [...(state?.members||[]),...(membersData?.rows||[]),memberDetailData?.member])if(member?.id===editor.id&&(member.usage_limits?.version??-1)<=result.version){member.usage_limits=configuration;member.limit_usage=result.usage_pending===true?null:result.usage;}
    memberLimitEditor=null;toast(editor.shared?'员工总限额已保存':'员工模型限额已保存');if(knownMember(editor.id)&&(!pagedPeople()||memberDetailData?.member?.id===editor.id))renderMemberDetail(editor.id);else close();void refresh();
  },{headerActions:editor.combined?memberConfigurationActions(editor.id,'limits'):'',cancelAction:'member-detail',cancelId:editor.id});
  memberLimitEditor=editor;editor.dialog=dialogVersion;
  const readUsage=$('#member-read-usage');
  if(editor.combined&&editor.hasSavedRules&&editor.usage===null&&readUsage)readUsage.onclick=async()=>{
    const version=dialogVersion,epoch=authEpoch;
    const current=()=>admin&&memberLimitEditor===editor&&dialogVersion===version&&authEpoch===epoch&&dialogOpen();
    if(readUsage.disabled)return;
    readUsage.disabled=true;const status=$('#member-usage-status');status.textContent='正在读取已用额度…';
    const controller=memberConfigRead=new AbortController();
    try{
      const result=await api('/api/admin/members/'+editor.id+'/usage-limits','GET',undefined,'',controller.signal);
      if(!current())return;
      if(result.version!==editor.version)throw Error('限额配置已变化，请重新打开。');
      if(!Array.isArray(result.usage)||!result.usage.length)throw Error('未取得已保存规则的用量，请重试。');
      editor.usage=result.usage;
      $('#member-saved-usage').innerHTML=memberSavedUsage(editor);
    }catch(error){if(current()){status.textContent=error.message;readUsage.disabled=false;}}
  };
  $('#member-limit-enabled').onchange=event=>{if(editor.enabled)editor.rules=memberLimitRows(new FormData($('#dialog-form')),editor.shared);editor.enabled=event.target.value==='on';if(editor.enabled&&!editor.rules.length)editor.rules=[defaultLimitRule([],editor.shared)];renderMemberLimits();};
  if(controls)$('#member-limit-scope').onchange=event=>{
    if(!editor.enabled)return;
    const shared=event.target.value==='employee';if(shared===editor.shared)return;
    editor.drafts??={};editor.drafts[String(editor.shared)]=memberLimitRows(new FormData($('#dialog-form')),editor.shared);
    editor.shared=shared;editor.rules=editor.drafts[String(shared)]||[defaultLimitRule([],shared)];renderMemberLimits();
  };
}
async function openMemberLimits(identifier,{combined=false}={}){
  const controller=memberConfigLoading(identifier,combined?'limits':null,'员工用量限额');const version=dialogVersion,epoch=authEpoch;
  const current=()=>version===dialogVersion&&epoch===authEpoch&&admin&&dialogOpen();
  try{
    const [limits,catalog]=await Promise.all([api('/api/admin/members/'+identifier+'/usage-limits'+(combined?'?view=configuration':''),'GET',undefined,'',controller.signal),combined?null:memberModelCatalog(controller.signal,{forLimits:true})]);
    if(!current())return;
    if(typeof limits.enabled!=='boolean'||!Number.isSafeInteger(limits.version)||!Array.isArray(limits.rules))throw Error('限额配置未能核对，请重试。');
    const rules=limits.rules.map(row=>({...row})),shared=isEmployeeTotal(rules)||!rules.length&&supportsEmployeeTotal();
    const pricing=catalog??(shared?null:await memberModelCatalog(controller.signal,{forLimits:true}));
    if(!current())return;
    memberLimitEditor={id:identifier,combined,enabled:limits.enabled,savedEnabled:limits.enabled,version:limits.version,rules,shared,hasSavedRules:rules.length>0,usage:combined?null:limits.usage,models:pricing?.rates.map(row=>row.model)||[]};renderMemberLimits();
  }catch(error){
    if(!current())return;
    const heading=combined?`<div class="dialog-heading"><h2>员工配置</h2><div class="actions">${memberConfigurationActions(identifier,'limits')}</div></div>`:'<h2>员工用量限额</h2>';
    modal(`${heading}<div class="inline-error">${esc(error.message)}</div><div class="dialog-actions">${button('close','关闭','secondary')}${button(combined?'member-config':'member-limits','重试','primary',identifier)}</div>`);
  }
}
function renderMemberDetail(memberId){
  const m=knownMember(memberId);if(!m)return toast('员工已变化，请刷新后重试');
  const keys=pagedPeople()?(memberDetailData?.member?.id===memberId?memberDetailData.rows:[]):state.keys.filter(k=>k.member_id===memberId),limits=m.usage_limits,keyTotal=pagedPeople()?memberDetailData.pagination.total:keys.length,batchKeys=state.capabilities?.memberActions&&keyTotal>1;
  modal(`<div class="member-heading"><div class="member-identity-heading"><h2>${esc(m.name)}</h2>${memberAccessBadge(m,keys,keyTotal)}</div>${button('edit-member','修改名称','text-button',m.id)}</div>
    ${state.capabilities?.memberTypes?`<div class="member-type-row"><p class="hint">使用类型：${m.usage_type_code?esc(m.usage_type_code+' · '+m.usage_type_name):'未分类'}</p><div class="actions">${button('change-member-type','调整类型','text-button',m.id)}${button('member-batch-settings','应用类型配置','text-button',m.id)}</div></div>`:''}
    <div class="member-budget-row"><div><strong>${isEmployeeTotal(limits?.rules)?'员工总限额':'员工共享限额'}</strong><p class="hint">${limits?limits.enabled?'已开启 · '+fmt(limits.rules.length)+' 条规则':'未开启':'待查看'} · 全部 Key 共用</p></div>${button(supportsEmployeeTotal()?'member-config':'member-limits',supportsEmployeeTotal()?'权限与限额':'设置限额','secondary',m.id)}</div>
    <section class="member-keys-section" aria-labelledby="member-keys-heading"><div class="member-section-heading"><h3 id="member-keys-heading">访问 Key <span class="muted">（${pagedPeople()?memberDetailData.pagination.total:keys.length}）</span></h3>${button('new-key','新增 Key','secondary',m.id)}</div>
      ${batchKeys?`<div class="toolbar"><span>已选 ${fmt(keyRenewalSelection.size)} 个 Key</span>${button('keys-renew-selected','续期选定Key','secondary','',!keyRenewalSelection.size)}${button('keys-clear-selection','清空Key选择','text-button','',!keyRenewalSelection.size)}</div>`:''}<div class="member-key-list">${keys.length?keys.map(k=>`<article class="member-key-card"><div class="member-section-heading">${batchKeys?`<input type="checkbox" data-action="key-renew-select" data-id="${esc(k.id)}" aria-label="选择此Key续期" ${keyRenewalSelection.has(k.id)?'checked':''}>`:''}<strong class="mono member-key-prefix">${pagedPeople()?keyDisplay(k):esc(k.prefix)+'…'}</strong><span class="badge ${!k.enabled||!m.enabled?'off':k.expires&&k.expires<=Date.now()?'warn':''}">${!k.enabled?'Key 已停用':!m.enabled?'员工已停用':k.expires&&k.expires<=Date.now()?'已过期':'可用'}</span></div><p class="hint">${k.expires?'到期：'+beijingDate(k.expires)+'（北京时间）':'永久有效'}</p><div class="member-model-row"><p><span class="muted">模型：</span>${k.allowed_models?esc(k.allowed_models.join('、')):'不限制'}</p>${supportsConsumptionPolicy()&&validConsumptionPolicy(k)?`<p><span class="muted">来源：</span>${esc(consumptionPolicyLabels[k.consumption_policy])}</p>`:''}${supportsEmployeeTotal()?'':button('key-models',supportsConsumptionPolicy()?'权限设置':'模型权限','text-button',k.id)}</div><div class="member-key-actions"><div class="actions">${button('renew-key','续期','text-button',k.id)}</div><div class="actions">${button('toggle-key',k.enabled?'停用此 Key':'启用此 Key','text-button',k.id)}${button('remove-key','删除 Key','text-button danger',k.id)}</div></div></article>`).join(''):'<p class="hint">暂无 Key，添加后即可配置模型权限。</p>'}</div>
    ${pagedPeople()&&keyTotal>memberDetailData.pagination.pageSize?memberKeysPager(memberId):''}</section>
    <div class="member-footer actions">${button('toggle-member',m.enabled?'停用员工全部访问':'恢复员工访问',m.enabled?'text-button danger':'text-button',m.id)}${button('remove-member','删除员工及全部 Key','text-button danger',m.id)}</div>`);
  $('#modal').classList.add('member-dialog');
}
let typeStatisticsResolvedQuery='',typeStatisticsPendingQuery='';
let typeStatisticsData=null,typeStatisticsLoading=false,typeStatisticsController=null,typeStatisticsVersion=0,typeStatisticsError='',typeCatalog=[],typeCatalogController=null,overviewType='';
let typeStatisticsFilters={type:'',member:'',model:'',status:'',groupBy:'type',page:1,pageSize:20},overviewStatisticsFilters={type:'',member:'',model:'',status:'',groupBy:'type',page:1,pageSize:20};
function activeTypeStatisticsFilters(){return tab==='overview'?overviewStatisticsFilters:typeStatisticsFilters;}
const businessOutcomeLabels={ok:'成功',failed:'失败',queued:'排队中',running:'执行中',cancelled:'取消',rejected:'拒绝',interrupted:'中断',unknown:'结果未知'};
function typeOptionLabel(row){return row.code+' · '+row.name+(globalDepartmentView()?' · '+(row.department_name??'团队归属待核对'):'');}
function typeOptions(selected='',all='全部使用类型',{current=false}={}){const fixed=current?[['unclassified','未分类']]:[['unclassified','未分类（新请求）'],['historical_unknown','历史类型未知']],rows=[...typeCatalog.map(row=>[row.id,typeOptionLabel(row)]),...fixed];if(selected&&!rows.some(row=>row[0]===selected))rows.push([selected,'已选类型 '+selected]);return `<option value="">${esc(all)}</option>${rows.map(([value,label])=>`<option value="${esc(value)}" ${selected===value?'selected':''}>${esc(label)}</option>`).join('')}`;}
function stopTypeStatistics(){typeStatisticsController?.abort();typeStatisticsVersion++;typeStatisticsLoading=false;}
function typeStatisticsScope(){return admin&&state?.capabilities?.typeStatistics?(tab==='overview'&&overviewType?'overview:'+overviewType:tab==='requests'&&recordView==='types'&&canReadUsageTypes()?'types':''):'';}
let typeCatalogPending=null;
async function loadTypeCatalog(){
 if(!admin||!state?.capabilities?.typeStatistics)return;if(typeCatalogController&&!typeCatalogController.signal.aborted)return typeCatalogPending;const controller=new AbortController(),epoch=authEpoch;typeCatalogController=controller;
 const pending=(async()=>{try{const result=await api('/api/admin/member-types','GET',undefined,'',controller.signal);if(!admin||authEpoch!==epoch||controller.signal.aborted)return;typeCatalog=result.types||[];if(recordingAdminVisible()){updateRecordingTypeOptions();return;}if(tab==='sessions'&&state.capabilities?.sessionFilters){const select=$('#session-filter-form [name="type"]');if(select)select.innerHTML=typeOptions(select.value??sessionsFilters.type,'全部使用类型',{current:true});return;}if((tab==='overview'||tab==='requests')&&!dialogOpen()&&!['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName))render();}
 catch(error){if(!controller.signal.aborted&&authEpoch===epoch)toast(error.message);}
 finally{if(typeCatalogController===controller){typeCatalogController=null;typeCatalogPending=null;}}})();typeCatalogPending=pending;return pending;
}
async function loadTypeStatistics(){
 const scope=typeStatisticsScope();if(!scope)return;stopTypeStatistics();const version=typeStatisticsVersion,controller=new AbortController(),epoch=authEpoch;typeStatisticsController=controller;typeStatisticsLoading=true;typeStatisticsError='';typeStatisticsPendingQuery=JSON.stringify([scope,activeTypeStatisticsFilters()]);render();
 const filters={...activeTypeStatisticsFilters(),...(tab==='overview'?{type:overviewType}:{})},params=new URLSearchParams({group_by:filters.groupBy,page:filters.page,page_size:filters.pageSize});for(const field of ['type','member','model','status'])if(filters[field])params.set(field,filters[field]);
 try{const result=await api('/api/admin/type-statistics?'+params,'GET',undefined,'',controller.signal);if(!admin||epoch!==authEpoch||version!==typeStatisticsVersion||scope!==typeStatisticsScope())return;if(!result.summary||!Array.isArray(result.rows)||!result.pagination)throw Error('类型统计响应无效');typeStatisticsResolvedQuery=typeStatisticsPendingQuery;typeStatisticsData=result;activeTypeStatisticsFilters().page=result.pagination.page;pageReadSucceeded('type-statistics');return true;}
 catch(error){if(error?.name==='AbortError')return null;if(!controller.signal.aborted&&epoch===authEpoch&&version===typeStatisticsVersion&&scope===typeStatisticsScope()){typeStatisticsError=error.message;failPageRead(error,'type-statistics');return false;}return null;}
 finally{if(epoch===authEpoch&&version===typeStatisticsVersion){typeStatisticsLoading=false;if(scope===typeStatisticsScope())render();}}
}
function typeStatisticsControls(overview=false){
 const f=activeTypeStatisticsFilters();return `<div class="filter-bar"><div class="filter-grid type-statistics-filters">${!overview?`<label>请求发生时类型<select id="type-statistics-type">${typeOptions(f.type)}</select></label>`:''}<label>分组<select id="type-statistics-group"><option value="type" ${f.groupBy==='type'?'selected':''}>使用类型</option><option value="model" ${f.groupBy==='model'?'selected':''}>模型</option><option value="member" ${f.groupBy==='member'?'selected':''}>员工</option></select></label><label>业务结果<select id="type-statistics-status"><option value="">全部结果</option>${Object.entries(businessOutcomeLabels).map(([value,label])=>`<option value="${value}" ${f.status===value?'selected':''}>${label}</option>`).join('')}</select></label></div></div>`;
}
function typeStatisticsCards(summary,{includeCost=true}={}){
 return summary?`<div class="stats">${includeCost?`<div class="stat"><div class="stat-label">筛选范围参考消耗（USD）</div><div class="stat-value">${referenceTotal(summary.standard)}</div>${coverageMarkup(summary.standard)}</div>`:''}<div class="stat"><div class="stat-label">请求／成功／失败</div><div class="stat-value">${fmt(summary.requests)} / ${fmt(summary.outcomes.success)} / ${fmt(summary.outcomes.failed)}</div>${includeCost?'<small>业务结果独立于人工费用核对</small>':''}</div><div class="stat"><div class="stat-label">已确认结果失败率</div><div class="stat-value">${summary.failureRate===null?'—':(summary.failureRate*100).toFixed(2)+'%'}</div><small>失败 ÷（成功＋失败）</small></div></div>`:'';
}
function overviewStatisticsSection(){
 const results=typeStatisticsError?`<p class="notice warn">${esc(typeStatisticsError)}</p>`:typeStatisticsData?typeStatisticsCards(typeStatisticsData.summary,{includeCost:false}):'';
 return panel('类型请求概览',loadingRegion(results,typeStatisticsLoading,'正在读取类型请求…','type-statistics-results'));
}
function typeStatisticsSection(overview=false){
 const data=typeStatisticsData,summary=data?.summary;
 const cards=typeStatisticsCards(summary);
 const results=typeStatisticsError?`<p class="notice warn">${esc(typeStatisticsError)}</p>`:data?`${cards}<div class="table-wrap"><table><thead><tr><th>分组</th><th>参考消耗（USD）</th><th>成功／失败</th><th>失败率</th><th>排队／执行中</th><th>取消／拒绝／中断／未知</th><th>请求</th></tr></thead><tbody>${data.rows.map((row,index)=>`<tr><td>${esc(row.code?row.code+' · '+row.name:row.name)}</td><td>${referenceTotal(row.standard)}${coverageMarkup(row.standard)}</td><td>${fmt(row.outcomes.success)} / ${fmt(row.outcomes.failed)}</td><td>${row.failureRate===null?'—':(row.failureRate*100).toFixed(2)+'%'}</td><td>${fmt(row.outcomes.queued)} / ${fmt(row.outcomes.running)}</td><td>${fmt(row.outcomes.cancelled)} / ${fmt(row.outcomes.rejected)} / ${fmt(row.outcomes.interrupted)} / ${fmt(row.outcomes.unknown)}</td><td>${button('type-statistics-drill','查看请求','table-button',index)}</td></tr>`).join('')}</tbody></table></div>${!data.rows.length?empty('此范围没有请求'):''}<div class="pager">${button('type-statistics-page','上一页','secondary',data.pagination.page-1,data.pagination.page<=1)}<span>第 ${data.pagination.page}／${data.pagination.totalPages} 页 · ${fmt(data.pagination.total)} 组</span>${button('type-statistics-page','下一页','secondary',data.pagination.page+1,data.pagination.page>=data.pagination.totalPages)}${pageSizeControl('types',activeTypeStatisticsFilters().pageSize,typeStatisticsLoading)}</div><p class="hint">统计 ${beijingDate(data.observedAt)}；总计与分组使用同一读取水位。</p>`:empty('暂无统计数据');
 return panel('按请求发生时类型统计',`<div class="panel-body">${typeStatisticsControls(overview)}${loadingRegion(results,typeStatisticsLoading,'正在读取类型统计…','type-statistics-results')}</div>`);
}
function bindTypeStatistics(){
 if(!admin||!state)return;
 const team=$('#overview-team');
 if(tab==='overview'&&companyOverview()&&team)team.onchange=event=>{
  const id=event.target.value;
  if(id&&!overviewTeamCatalog?.rows.some(row=>row.id===id))return;
  selectOverviewTeam(id);
  render();
 };
 const type=$('#overview-type');
 if(tab==='overview'&&type)type.onchange=event=>{overviewType=event.target.value;overviewStatisticsFilters.page=1;stopTypeStatistics();reconcilePageReadDependencies();if(overviewType)void loadTypeStatistics();else render();};
 if(typeStatisticsScope())for(const [selector,field] of [['#type-statistics-type','type'],['#type-statistics-group','groupBy'],['#type-statistics-status','status']])if($(selector))$(selector).onchange=event=>{activeTypeStatisticsFilters()[field]=event.target.value;activeTypeStatisticsFilters().page=1;void loadTypeStatistics();};
}
function requestsTypeScopeSummary(){const f=requestsFilters;return f.from||f.to||f.member_missing||f.model_missing?`<p class="hint">按统计行固定范围：${f.from?beijingDate(Number(f.from)):'近7天开始'} 至 ${f.to?beijingDate(Number(f.to)):'近7天结束'}${f.member_missing?' · 员工缺失':''}${f.model_missing?' · 模型缺失':''}。${button('requests-clear-scope','清除固定筛选','text-button')}</p>`:'';}
async function drillTypeRequests(index){
 const row=typeStatisticsData?.rows[Number(index)];if(!row||!typeStatisticsScope())return;
 stopTypeStatistics();stopRequestReads();requestsVersion++;requestsData=null;requestsPageSnapshot='';requestsCursors=new Map([[1,'']]);requestsFilters={member:'',model:'',status:'',device:'',type:'',outcome:'',page:1,pageSize:20,...Object.fromEntries(Object.entries(row.requestFilters).filter(([,value])=>value!==null&&value!==undefined&&value!==''&&value!==false).map(([key,value])=>[key,String(value)]))};requestStatisticsTab='list';recordView='requests';tab='requests';render();await loadRequests();
}

let recordingAdminTab='query',recordingAdminFilters={q:'',source:'current',session:'',member:'',memberLabel:'',type:'',model:'',outcome:'',device:'',range:'7'},recordingAdminData=null,recordingAdminStatus=null,recordingAdminError='',recordingAdminLoading=false,recordingAdminController=null,recordingAdminStatusController=null,recordingAdminVersion=0,recordingAdminQuery=null,recordingAdminPage=0,recordingAdminCursors=[''];
let recordingExportList=null,recordingExportListController=null,recordingExportListVersion=0,recordingExportListError='',recordingExportListLoading=false,recordingExportListPage=0,recordingExportListCursors=[''];
let recordingDocumentView=null,recordingTaskView=null,recordingRetentionView=null,recordingMemberPicker=null;
const recordingKinds={user:'用户提问',assistant:'模型回复',tool_call:'工具调用',tool_result:'工具结果',attachment:'附件元信息',boundary:'过程／边界'};
const contextKinds={instruction:'指令',history:'历史消息',tool_schema:'工具定义',context:'请求上下文'};
const contextStates={complete:'采集完整',partial:'采集不完整',truncated:'采集截断',pending:'待记录',disabled:'采集已关闭',historical:'历史未采集',unavailable:'未采集上下文',expired:'已过期'};
const recordingTaskStates={queued:'排队中',pending:'待处理',running:'处理中',complete:'已完成',failed:'失败',cancelled:'已取消',expired:'已过期'};
function recordingAdminVisible(){return canManageRecordingPage()&&state?.capabilities?.recordingHistory&&tab==='requests'&&recordView==='recordings';}
function stopRecordingPage(){recordingMemberPicker?.controller.abort();recordingMemberPicker=null;recordingAdminStatusController?.abort();recordingAdminController?.abort();recordingAdminVersion++;recordingAdminLoading=false;recordingExportListController?.abort();recordingExportListVersion++;recordingExportListLoading=false;}
function resetRecordingPage(){stopRecordingPage();recordingAdminTab='query';recordingAdminData=null;recordingAdminStatus=null;recordingAdminError='';recordingAdminQuery=null;recordingAdminPage=0;recordingAdminCursors=[''];recordingExportList=null;recordingExportListError='';recordingExportListPage=0;recordingExportListCursors=[''];}
function stopRecordingDialogs(){for(const view of [recordingDocumentView,recordingTaskView,recordingRetentionView,recordingMemberPicker])view?.controller.abort();recordingDocumentView=null;recordingTaskView=null;recordingRetentionView=null;recordingMemberPicker=null;}
function recordingDialogCurrent(view){return !!view&&typeCurrent(view);}
function defaultRecordingRange(days='7'){
 const now=Date.now(),day=86400000,midnight=Math.floor((now+8*3600000)/day)*day-8*3600000;
 return {from:String(days==='7'?midnight-6*day:now-Number(days)*day),to:String(midnight+day)};
}
function recordingStructuredFilters(filters=recordingAdminFilters){const result={...defaultRecordingRange(filters.range)};for(const key of ['member',companyOverview()?'team':'type','model','outcome','device','session','from','to','member_missing','model_missing'])if(filters[key]!==undefined&&filters[key]!==null&&filters[key]!==''&&filters[key]!==false)result[key]=String(filters[key]);return result;}
function recordingAdminStatusMarkup(){const value=recordingAdminStatus;if(!value)return '';const storage=value.storage,oldest=[value.oldest_pending_at,value.context_oldest_pending_at].filter(Number.isFinite).sort((a,b)=>a-b)[0];return `<p class="hint">索引待整理 ${fmt(value.index_pending+(value.context_index_pending??0))} · 失败 ${fmt(value.index_failed+(value.context_index_failed??0))} · 最早待处理 ${date(oldest)} · 存储：${esc(({healthy:'正常',low:'空间不足，暂停新采集和导出',unknown:'待核实，暂停新采集和导出'})[storage?.status]||'待核实')}${storage?.checked?'（'+beijingDate(storage.checked)+'）':''}。</p>`;}
function recordingAdminSection(){
 const f=recordingAdminFilters,actions=`<div class="toolbar">${button('recording-admin-tab','正文查询',recordingAdminTab==='query'?'primary':'secondary','query')}${button('recording-admin-tab','导出任务',recordingAdminTab==='exports'?'primary':'secondary','exports')}</div>`;
 const query=`<form id="recording-query-form" class="recording-query-form"><div class="filter-grid history-filters recording-filter-row"><label>关键词<input name="q" maxlength="256" value="${esc(f.q)}" placeholder="中文、函数名或代码片段，至少2个字符"></label><label>会话标识<input name="session" maxlength="200" value="${esc(f.session)}" placeholder="可从请求详情或会话绑定进入"></label>${companyOverview()?`<label>团队<select name="team"><option value="">全部团队</option>${requestTeams().map(([id,name])=>`<option value="${esc(id)}"  ${f.team===id?'selected':''}>${esc(name)}</option>`).join('')}</select></label>${teamDirectoryRetry()}`:`<label>请求发生时类型<select name="type">${typeOptions(f.type)}</select></label>`}<label>模型<input name="model" maxlength="200" value="${esc(f.model)}" placeholder="完整模型名称，可留空"></label><label>业务结果<select name="outcome"><option value="">全部结果</option>${Object.entries(businessOutcomeLabels).map(([value,label])=>`<option value="${value}" ${f.outcome===value?'selected':''}>${label}</option>`).join('')}</select></label><label>查询范围<select name="range">${[['7','近7个北京时间自然日']].map(([value,label])=>`<option value="${value}" ${f.range===value?'selected':''}>${label}</option>`).join('')}</select></label>${state?.capabilities?.recordingContextSearch?`<label class="inline-filter recording-source-filter">查询内容<select name="source" aria-label="查询内容"><option value="current" ${f.source!=='context'?'selected':''}>本轮正文</option><option value="context" ${f.source==='context'?'selected':''}>上下文与指令</option></select></label>`:''}<div class="recording-owner-filter"><span class="filter-label" id="recording-member-label">员工范围</span><details id="recording-member-dropdown" class="recording-member-dropdown"><summary aria-labelledby="recording-member-label recording-member-value"><span id="recording-member-value">${f.member?esc(f.memberLabel||'已选员工'):'全部员工'}</span><span aria-hidden="true">⌄</span></summary><div class="recording-member-options"><div class="recording-member-search"><input id="recording-member-search" maxlength="100" placeholder="搜索员工" aria-label="搜索正文查询员工">${button('recording-member-search','搜索','secondary')}</div><div id="recording-member-picker"></div></div></details></div>${f.device?`<span class="hint query-device">设备：${esc(f.device)}</span>`:''}<div class="filter-actions query-actions"><button class="primary" type="submit" ${recordingAdminLoading?'disabled':''}>查询正文</button>${button('recording-export-create','导出…','secondary')}${button('recording-query-clear','重置','secondary')}</div></div>${f.from||f.to?`<p class="notice">沿用请求页固定时间：${beijingDate(Number(f.from))} 至 ${beijingDate(Number(f.to))}；更改查询范围会解除该固定时间。</p>`:''}</form><div id="recording-query-results">${recordingAdminResults()}</div>`;
 return panel('正文管理',`<div class="panel-body">${companyOverview()?requestStatisticsTabs():''}${actions}${recordingAdminStatusMarkup()}${recordingAdminTab==='query'?query:recordingExportListMarkup()}</div>`);
}
function expireRecordingSearchResults(){
 if(!recordingAdminData)return;let changed=false;for(const row of recordingAdminData.items)if(row.expires_at&&row.expires_at<=Date.now()&&row.snippet!==undefined&&!row.expired){row.snippet='正文已过期';row.expired=true;changed=true;}
 if(changed&&recordingAdminVisible()&&recordingAdminTab==='query'){const target=$('#recording-query-results');if(target)target.innerHTML=recordingAdminResults();}
}
function recordingOwnerLabel(row){if(!row.member_id)return '历史员工未知';return row.member_name||knownMember(row.member_id)?.name||(recordingAdminFilters.member===row.member_id?recordingAdminFilters.memberLabel:'')||'员工标识 …'+row.member_id.slice(-8);}
function recordingAdminResults(){return loadingRegion(recordingAdminResultContent(),recordingAdminLoading,'','recording-results');}
function recordingAdminResultContent(){
 if(recordingAdminLoading&&!recordingAdminData)return '';const error=recordingAdminError?`<p class="notice warn">${esc(recordingAdminError)}；保留上次结果，请重新查询。</p>`:'';const data=recordingAdminData;if(!data)return error;
 const search=!!recordingAdminQuery?.q;
 const backlog=data.index_backlog==null?'索引状态暂无法确认':data.index_backlog_limited&&data.index_backlog===0?'索引积压待核实':
   '索引待整理 '+(data.index_backlog_limited?'至少 ':'')+fmt(data.index_backlog);
 return error+`<p class="hint">范围 ${beijingDate(data.range?.from)} 至 ${beijingDate(data.range?.to)}${search?` · ${backlog}${data.complete?'':' · 检索未完成，当前页不代表全部命中'}${data.candidate_limited?' · 本页已达查询预算，请继续翻页':''}`:''}</p>${data.items.map((row,index)=>`<article class="recording-result"><div class="member-section-heading"><strong>${esc(row.usage_type_code?row.usage_type_code+' · '+row.usage_type_name:!Object.hasOwn(row,'usage_type_version')?'类型未知':row.usage_type_version===null?'历史类型未知':'未分类')}</strong><small>${date(row.started)}</small></div><p class="hint">${esc(recordingOwnerLabel(row))} · ${esc(row.billing_model||row.model||'未记录模型')} · ${esc((row.association==='shared_context'?contextKinds[row.context_kind]:recordingKinds[row.kind])||recordingStates[row.organized_state||row.recording_state]||'正文记录')}${row.index_pending?' · 索引待更新':''}${row.expires_at?' · 保留至 '+beijingDate(row.expires_at):''}</p>${row.snippet!==undefined?`<pre class="recording-text">${row.expires_at&&row.expires_at<=Date.now()?'正文已过期':esc(row.snippet)}</pre>`:''}<div class="actions">${button('recording-document',row.association==='shared_context'?'查看上下文':'查看本轮完整记录','secondary',index)}${row.member_id?button('member-detail','查看员工','text-button',row.member_id):''}${row.session_id?button('recording-session','查看关联会话','text-button',row.session_id):''}</div></article>`).join('')||empty('本页没有命中；若索引待整理或仍有下一页，不能视为全量无结果。')}<div class="pager">${button('recording-query-page','上一页','secondary','prev',recordingAdminPage===0)}<span>第 ${recordingAdminPage+1} 页</span>${button('recording-query-page','下一页','secondary','next',!data.has_more||!data.next)}${pageSizeControl('recordings',recordingQueryPageSize,recordingAdminLoading)}</div>`;
}
function readRecordingQueryDraft(form){const team=recordingAdminFilters.team||'';for(const key of ['q','source','session','type','team','model','outcome','range'])recordingAdminFilters[key]=String(form.get(key)||'').trim();if(team!==recordingAdminFilters.team){delete recordingAdminFilters.member_missing;recordingAdminFilters.member='';recordingAdminFilters.memberLabel='';}}
function invalidateRecordingQuery(){const submit=$('#recording-query-form')?.querySelector?.('[type=submit]');if(submit)submit.disabled=false;recordingAdminController?.abort();recordingAdminVersion++;recordingAdminLoading=false;recordingAdminError='';regionBusy('recording-results',false);const target=$('#recording-query-results');if(target)target.insertAdjacentHTML?.('afterbegin','<p class="notice">筛选已修改，下方保留上次结果；点击查询正文更新。</p>');}
function updateRecordingTypeOptions(){if(!recordingAdminVisible()||recordingAdminTab!=='query')return;const select=$('#recording-query-form')?.querySelector?.('select[name="type"]');if(select)select.innerHTML=typeOptions(select.value);}
function bindRecordingAdmin(){
 if(!recordingAdminVisible()||recordingAdminTab!=='query')return;const form=$('#recording-query-form');if(!form)return;
 const memberDropdown=$('#recording-member-dropdown');if(memberDropdown)memberDropdown.ontoggle=()=>{if(memberDropdown.open)void openRecordingMemberPicker();else{recordingMemberPicker?.controller.abort();recordingMemberPicker=null;}};
 const memberSearch=$('#recording-member-search');if(memberSearch)memberSearch.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();void openRecordingMemberPicker(memberSearch.value);}};
 const ensureTypes=event=>{if(event.target?.name==='type'&&event.target?.tagName==='SELECT'&&!typeCatalog.length)void loadTypeCatalog();};const typeSelect=form.querySelector?.('select[name="type"]');if(typeSelect)typeSelect.onfocus=ensureTypes;form.onpointerdown=ensureTypes;
 form.oninput=event=>{if(event.target.id==='recording-member-search')return;readRecordingQueryDraft(new FormData(form));if(event.target.name==='range'){delete recordingAdminFilters.from;delete recordingAdminFilters.to;}invalidateRecordingQuery();};
 form.onchange=event=>{if(event.target.id==='recording-member-search')return;readRecordingQueryDraft(new FormData(form));if(event.target.name==='range'){delete recordingAdminFilters.from;delete recordingAdminFilters.to;}invalidateRecordingQuery();if(event.target.name==='team'){recordingAdminData=null;render();}};
 form.onsubmit=async event=>{event.preventDefault();readRecordingQueryDraft(new FormData(form));await loadRecordingAdminQuery(true);};
}
async function loadRecordingAdminStatus(){
 if(!recordingAdminVisible()||companyOverview())return;recordingAdminStatusController?.abort();const controller=new AbortController(),epoch=authEpoch,scope=recordingAdminTab,version=recordingAdminVersion;recordingAdminStatusController=controller;
 try{const value=await api('/api/admin/recordings/status','GET',undefined,'',controller.signal);if(!controller.signal.aborted&&recordingAdminVisible()&&epoch===authEpoch&&scope===recordingAdminTab&&version===recordingAdminVersion){recordingAdminStatus=value;pageReadSucceeded('recording-status');if(!['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName)&&!dialogOpen())render();return true;}}catch(error){if(error?.name==='AbortError')return null;if(!controller.signal.aborted&&recordingAdminVisible()&&epoch===authEpoch&&scope===recordingAdminTab&&version===recordingAdminVersion){failPageRead(error,'recording-status');return false;}return null;}
}
async function loadRecordingAdminQuery(reset=false){
 if(!recordingAdminVisible()||recordingAdminTab!=='query')return;
 if(reset){const filters=recordingStructuredFilters(),q=recordingAdminFilters.q.trim();if(q&&(Array.from(q).length<2||Array.from(q).length>128)){recordingAdminError='关键词须为2至128个字符';render();return;}if(!q&&(recordingAdminFilters.source==='context'&&state?.capabilities?.recordingContextSearch||!filters.session)){recordingAdminError=recordingAdminFilters.source==='context'?'上下文检索请输入关键词':'请输入关键词，或指定会话标识';render();return;}recordingAdminQuery={...filters,...(q?{q}:{}),source:recordingAdminFilters.source==='context'&&state?.capabilities?.recordingContextSearch?'context':'current'};recordingAdminPage=0;recordingAdminCursors=[''];}
 if(!recordingAdminQuery)return;recordingAdminController?.abort();const controller=new AbortController(),version=++recordingAdminVersion,epoch=authEpoch;recordingAdminController=controller;recordingAdminLoading=true;recordingAdminError='';render();
 const {source,...query}=recordingAdminQuery;const params=new URLSearchParams({...query,limit:String(recordingQueryPageSize)});if(recordingAdminCursors[recordingAdminPage])params.set('cursor',recordingAdminCursors[recordingAdminPage]);
 try{const value=await api('/api/admin/recordings/'+(recordingAdminQuery.source==='context'?'context/search':recordingAdminQuery.q?'search':'session')+'?'+params,'GET',undefined,'',controller.signal);if(!recordingAdminVisible()||recordingAdminTab!=='query'||epoch!==authEpoch||version!==recordingAdminVersion)return;if(!Array.isArray(value.items)||typeof value.has_more!=='boolean')throw Error('正文查询响应无效');recordingAdminData=value;}
 catch(error){if(!controller.signal.aborted&&epoch===authEpoch&&version===recordingAdminVersion){recordingAdminError=error.message;}}
 finally{if(epoch===authEpoch&&version===recordingAdminVersion){recordingAdminLoading=false;if(recordingAdminVisible())render();}}
}
function recordingMemberCurrent(view){return !!view&&recordingMemberPicker===view&&admin&&authEpoch===view.epoch&&recordingAdminVisible()&&recordingAdminTab==='query'&&$('#recording-member-dropdown')===view.element&&view.element.open&&!view.controller.signal.aborted;}
async function openRecordingMemberPicker(q='',page=1){
 const element=$('#recording-member-dropdown');if(!element?.open||!recordingAdminVisible())return;
 recordingMemberPicker?.controller.abort();const view={epoch:authEpoch,element,controller:new AbortController(),q,page};recordingMemberPicker=view;
 const popup=element.querySelector?.('.recording-member-options');
 if(popup){
  const anchor=element.getBoundingClientRect(),viewport=document.documentElement.clientWidth,height=document.documentElement.clientHeight;
  const width=Math.min(Math.max(anchor.width,300),viewport-24);
  popup.style.width=width+'px';
  popup.style.left=Math.max(12-anchor.left,Math.min(0,viewport-12-anchor.left-width))+'px';
  const below=height-anchor.bottom-18,above=anchor.top-18,opensAbove=below<240&&above>below;
  popup.classList.toggle('opens-above',opensAbove);
  popup.style.maxHeight=Math.min(380,Math.max(100,opensAbove?above:below))+'px';
 }
 const target=$('#recording-member-picker');target.innerHTML='<p class="hint">正在读取员工…</p>';
 try{const company=companyOverview(),path=company?'/api/admin/recordings/members':'/api/admin/members';
 const value=await api(path+'?'+new URLSearchParams({q,page,page_size:dialogPageSize('recording-members'),...(company&&recordingAdminFilters.team?{team:recordingAdminFilters.team}:{})}),'GET',undefined,'',view.controller.signal);if(!recordingMemberCurrent(view))return;view.data=value;
 target.innerHTML=`<div class="recording-member-list">${button('recording-clear-member','全部员工','recording-member-option')}${value.rows.map(row=>button('recording-member-select',esc(row.name+(row.department_name?' · '+row.department_name:'')),'recording-member-option',row.id)).join('')||empty('暂无匹配员工')}</div><div class="pager">${button('recording-member-page','上一页','secondary',value.pagination.page-1,value.pagination.page<=1)}<span>${value.pagination.page}／${value.pagination.totalPages}</span>${button('recording-member-page','下一页','secondary',value.pagination.page+1,value.pagination.page>=value.pagination.totalPages)}${pageSizeControl('recording-members',dialogPageSize('recording-members'))}</div>`;
 }catch(error){if(recordingMemberCurrent(view))target.textContent=error.message;}
}
async function showRecordingDocument(row){
 if(!row?.id&&!row?.request_id)return;modal('<h2>请求记录</h2><div id="recording-document-content"></div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),id:row.id||row.request_id,source:row.association==='shared_context'?'context':'current',metadata:row,items:[],after:0,contextAfter:{component:0,part:0},hasMore:false,state:'pending',busy:false,error:'',stale:false};recordingDocumentView=view;await loadRecordingDocument(view,true);
}
function renderRecordingDocument(view){
 if(recordingDocumentView!==view||!recordingDialogCurrent(view))return;const context=view.source==='context',expired=view.expires&&view.expires<=Date.now();if(expired){view.items=[];view.state='expired';view.hasMore=false;view.indexPending=false;}
 const tabs=state?.capabilities?.recordingContext?`<div class="toolbar">${button('recording-document-source','本轮正文',context?'secondary':'primary','current',view.busy)}${button('recording-document-source','上下文',context?'primary':'secondary','context',view.busy)}</div>`:'';
 const entries=view.items.map(item=>{let text=item.text;if(context&&item.received===item.parts)text=JSON.stringify(JSON.parse(text),null,2);return `<article class="recording-entry"><strong>${esc((context?contextKinds:recordingKinds)[item.kind]||'过程记录')}${context?(item.received<item.parts?'（分段未读完）':''):item.continuation?'（续）':''}</strong>${item.metadata?.name?`<p class="hint">${esc(item.metadata.name)}</p>`:''}<pre class="recording-text">${esc(text)}</pre></article>`;}).join('');
 const controls=`<div class="actions">${view.hasMore?button('recording-document-more','加载更多','secondary','',view.busy||view.stale):''}${button('recording-document-reload','从头重新读取','secondary','',view.busy)}${!context?button('recording-document-rebuild','重新整理此请求','text-button','',view.busy||view.state==='expired'):''}${view.metadata.session_id?button('recording-session','查看关联会话','text-button',view.metadata.session_id):''}</div>`;
 $('#recording-document-content').innerHTML=`${tabs}<p class="hint">${esc(recordingOwnerLabel(view.metadata))}<br>请求时间 ${date(view.metadata.started)} · ${esc(view.metadata.billing_model||view.metadata.model||'未记录模型')}<br>${esc((context?contextStates:recordingStates)[view.state]||view.state)}${!context&&view.turnState==='uncertain'?' · 关联不完整，不能视为完整会话历史':''}${view.indexPending?' · 后台索引待更新':''}${context&&Number.isInteger(view.components)?' · 已加载 '+view.items.length+'／'+view.components+' 项':''}${view.expires?' · 保留至 '+beijingDate(view.expires):''}</p>${controls}${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}${entries||(view.busy?loadingRegion('',true,'正在读取…'):'<p class="hint">暂无可读取的内容</p>')}`;
}
async function loadRecordingContext(view,reset=false){
 view.busy=true;renderRecordingDocument(view);const after=reset?{component:0,part:0}:view.contextAfter;
 try{
  const value=await api('/api/admin/requests/'+encodeURIComponent(view.id)+'/context?'+new URLSearchParams({after_component:after.component,after_part:after.part,limit:32}),'GET',undefined,'',view.controller.signal);
  if(recordingDocumentView!==view||!recordingDialogCurrent(view))return;
  if(!Array.isArray(value.parts)||typeof value.hasMore!=='boolean'||!value.next||!Number.isSafeInteger(value.next.component)||!Number.isSafeInteger(value.next.part)||value.next.component<0||value.next.part<0)throw Error('上下文分页响应无效');
  if(value.state==='expired'){view.items=[];view.state='expired';view.hasMore=false;view.error='';return;}
  const items=reset?[]:view.items.map(item=>({...item}));let last={...after};
  for(const part of value.parts){
   if(!Number.isSafeInteger(part.component)||part.component<1||!Number.isSafeInteger(part.part)||part.part<1||!Number.isSafeInteger(part.parts)||part.parts<part.part||typeof part.objectId!=='string'||!Object.hasOwn(contextKinds,part.kind)||typeof part.text!=='string')throw Error('上下文分块无效');
   let item=items.at(-1);
   if(part.component===last.component){if(!item||item.objectId!==part.objectId||item.kind!==part.kind||item.parts!==part.parts||part.part!==last.part+1)throw Error('上下文分块不连续');}
   else{if(part.component!==last.component+1||part.part!==1||item&&item.received!==item.parts)throw Error('上下文引用顺序无效');item={ordinal:part.component,objectId:part.objectId,kind:part.kind,parts:part.parts,received:0,text:''};items.push(item);}
   item.text+=part.text;item.received=part.part;if(item.received===item.parts)try{JSON.parse(item.text);}catch{throw Error('上下文内容格式无效');}last={component:part.component,part:part.part};
  }
  if(value.next.component!==last.component||value.next.part!==last.part||value.hasMore&&!value.parts.length||!value.hasMore&&items.length&&items.at(-1).received!==items.at(-1).parts)throw Error('上下文分页标识无效');
  if(['complete','partial','truncated'].includes(value.state)&&(!Number.isSafeInteger(value.components)||value.components<items.length||!value.hasMore&&items.length!==value.components))throw Error('上下文组件数量不完整');
  view.items=items;view.contextAfter=last;view.hasMore=value.hasMore;view.state=value.state;view.expires=value.expiresAt;view.components=value.components;view.indexPending=false;view.error='';view.stale=false;
 }catch(error){if(recordingDocumentView===view&&recordingDialogCurrent(view))view.error=error.message;}
 finally{view.busy=false;if(recordingDocumentView===view&&recordingDialogCurrent(view))renderRecordingDocument(view);}
}
async function loadRecordingDocument(view,reset=false,automatic=false){
 if(recordingDocumentView!==view||!recordingDialogCurrent(view)||view.busy||view.stale&&!reset)return;if(view.source==='context')return loadRecordingContext(view,reset);view.busy=true;if(!automatic)renderRecordingDocument(view);
 try{const value=await api('/api/admin/recordings/requests/'+encodeURIComponent(view.id)+'?after='+(reset?0:view.after)+'&limit=20','GET',undefined,'',view.controller.signal);if(recordingDocumentView!==view||!recordingDialogCurrent(view))return;if(!Array.isArray(value.items)||!Number.isSafeInteger(value.next)||typeof value.has_more!=='boolean')throw Error('正文分页响应无效');
  if(value.state==='expired'){view.items=[];view.state='expired';view.hasMore=false;view.indexPending=false;view.error='';return;}
  if(!reset&&view.after&&(view.sourceSequence!==value.source_sequence||view.indexedAt!==value.indexed_at)){view.stale=true;throw Error('正文已重新整理；请从头读取，避免混合不同版本。');}
  let last=reset?0:view.after;for(const item of value.items){if(!Number.isSafeInteger(item.ordinal)||item.ordinal<=last)throw Error('正文分段顺序无效，请重新读取');last=item.ordinal;}if(value.items.length&&value.next!==last)throw Error('正文分页标识不匹配');
  if(!reset&&value.has_more&&value.next<=view.after)throw Error('正文分页没有前进');if(reset){view.items=[];view.stale=false;}view.items.push(...value.items);view.after=value.next;view.hasMore=value.has_more;view.state=value.state;view.expires=value.expires_at;view.turnState=value.turn_state;view.sourceSequence=value.source_sequence;view.indexedAt=value.indexed_at;view.indexPending=value.index_pending;view.error='';
  if(value.state==='expired'){view.items=[];view.hasMore=false;view.indexPending=false;}
 }catch(error){if(recordingDocumentView===view&&recordingDialogCurrent(view))view.error=error.message;}
 finally{view.busy=false;if(recordingDocumentView===view&&recordingDialogCurrent(view))renderRecordingDocument(view);}
}
function recordingEffectiveTaskState(value){return ['queued','running'].includes(value.status)&&value.job_status==='failed'?'failed':value.status;}
function recordingExportListMarkup(){const value=recordingExportList;if(recordingExportListLoading&&!value)return '';if(recordingExportListError)return `<p class="notice warn">${esc(recordingExportListError)}</p>${button('recording-export-list-reload','重新读取任务','secondary')}`;return `<div class="toolbar">${button('recording-export-create','创建导出','primary')}${button('recording-export-list-reload','刷新任务','secondary')}</div><p class="hint">近7天后台导出任务；刷新网页后仍可查看。关闭弹窗不会取消任务；附件到期或源正文提前过期后将不可下载。</p>${value?.items.map(row=>`<article class="recording-result"><div class="member-section-heading"><strong>${row.include_body?'包含正文 · JSONL':'元数据 · '+esc(row.format.toUpperCase())}</strong><span class="badge">${esc(recordingTaskStates[recordingEffectiveTaskState(row)]||row.status)}</span></div><p class="hint">${date(row.created)} · ${fmt(row.rows)} 条请求 · ${fmt(row.bytes)} 字节 · 到期 ${beijingDate(row.expires)}</p>${button('recording-export-open','查看进度／下载','secondary',row.id)}</article>`).join('')||empty('暂无导出任务')}<div class="pager">${button('recording-export-list-page','上一页','secondary','prev',recordingExportListPage===0)}<span>第 ${recordingExportListPage+1} 页</span>${button('recording-export-list-page','下一页','secondary','next',!value?.next_cursor)}${pageSizeControl('recording-exports',recordingExportPageSize,recordingExportListLoading)}</div>`;}
async function loadRecordingExportList(reset=false){
 if(!recordingAdminVisible()||recordingAdminTab!=='exports')return;if(reset){recordingExportListPage=0;recordingExportListCursors=[''];}recordingExportListController?.abort();const controller=new AbortController(),version=++recordingExportListVersion,epoch=authEpoch;recordingExportListController=controller;recordingExportListLoading=true;recordingExportListError='';render();const params=new URLSearchParams({limit:recordingExportPageSize});if(recordingExportListCursors[recordingExportListPage])params.set('before',recordingExportListCursors[recordingExportListPage]);
 try{const value=await api('/api/admin/recordings/exports?'+params,'GET',undefined,'',controller.signal);if(epoch!==authEpoch||version!==recordingExportListVersion||!recordingAdminVisible()||recordingAdminTab!=='exports')return;if(!Array.isArray(value.items)||value.next_cursor!==null&&typeof value.next_cursor!=='string')throw Error('导出列表响应无效');recordingExportList=value;}
 catch(error){if(!controller.signal.aborted&&version===recordingExportListVersion&&epoch===authEpoch){recordingExportListError=error.message;}}
 finally{if(version===recordingExportListVersion&&epoch===authEpoch){recordingExportListLoading=false;if(recordingAdminVisible())render();}}
}
function recordingExportFields(filters){return `<p class="hint">范围：${esc(departmentView==='global'?'全局':departmentViewName||departmentView||'全局')} · 全部匹配记录<br>时间：${beijingDate(Number(filters.from))} 至 ${beijingDate(Number(filters.to))}<br>${companyOverview()?'团队：'+esc(requestTeams().find(([id])=>id===filters.team)?.[1]||filters.team||'全部'):'类型：'+esc(filters.type||'全部')}；模型：${esc(filters.model||'全部')}；员工：${esc(filters.member_missing==='true'?'未记录员工':(filters.member?knownMember(filters.member)?.name:'')||(filters.member===recordingAdminFilters.member?recordingAdminFilters.memberLabel:'')||filters.member||'全部')}；业务结果：${esc(businessOutcomeLabels[filters.outcome]||'全部')}${filters.session?'<br>会话：'+esc(filters.session):''}${filters.device?'<br>设备：'+esc(filters.device):''}${filters.consumption_pool?'<br>额度来源：'+esc([...requestSourceOptions(requestOptionsRead?.data??requestsData),...genericRequestSources].find(([id])=>id===filters.consumption_pool)?.[1]||filters.consumption_pool):''}${filters.model_missing?'；模型缺失':''}${filters.member_missing?'；员工缺失':''}</p>`;}
function requestExportFilters(){
 return {...defaultRecordingRange(),...Object.fromEntries(Object.entries(requestsFilters)
  .filter(([key,value])=>['member','type','team','model','outcome','device','from','to','member_missing','model_missing','status','consumption_pool'].includes(key)&&value!==''&&value!==undefined)
  .map(([key,value])=>[key,String(value)]))};
}
async function previewCompanyRequestExport(){
 if(!(companyManagement()&&state?.capabilities?.companyMetadataExports)&&!state?.capabilities?.requestMetadataExport)return;
 const filters=requestExportFilters();
 const confirm=async includeBody=>{
  const path='/api/admin/recordings/exports',payload={include_body:includeBody,format:includeBody?'jsonl':'csv',filters};
  modal('<h2>预览导出</h2><p class="hint">正在核对当前范围与记录数量…</p>');
  const epoch=authEpoch,view=dialogVersion,current=()=>admin&&authEpoch===epoch&&view===dialogVersion&&dialogOpen();
  try{
   const preview=await api(path+'/preview','POST',payload);
   if(!current())return;
   const kind=includeBody?'包含正文 JSONL':'仅元数据 CSV';
   formModal('确认导出',kind+' · '+fmt(preview.rows)+' 条请求',
    recordingExportFields(filters)+
    (preview.rows>preview.max_rows?'<p class="notice warn">记录过多，请缩小范围。</p>':''),
    async(_form,active)=>{
     if(preview.rows>preview.max_rows)throw Error('记录超过导出上限，请缩小范围');
     const result=await api(path,'POST',payload);
     if(active())await openRecordingTask(result.id);
    },{submitLabel:'创建导出'});
  }catch(error){if(current())$('#modal-content').innerHTML='<h2>预览导出</h2><p class="notice warn">'+esc(error.message)+'</p>';}
 };
 if(state.capabilities.companyRecordingExport){
  return formModal('选择导出内容','',`<label>导出内容<select name="company_export_kind">
    <option value="metadata">仅元数据 CSV</option><option value="body">包含正文 JSONL</option></select></label>`,
    async(form,current)=>{if(current())await confirm(form.get('company_export_kind')==='body');},{submitLabel:'预览'});
 }
 await confirm(false);
}
function createRecordingExport(fromRequests=false){
 if(!admin||!state?.capabilities?.recordingHistory)return;const filters=fromRequests?requestExportFilters():recordingStructuredFilters();const q=fromRequests?'':recordingAdminFilters.q;let view;
 formModal('创建后台导出','',recordingExportFields(filters)+(q?`<p class="notice warn">当前关键词“${esc(q)}”不会用于导出；暂不支持导出关键词命中集。</p><label class="check-row"><input name="exclude_q_confirm" type="checkbox" required>我确认仅按上述结构化条件导出</label>`:'')+`<label>导出内容<select name="export_kind"><option value="metadata">仅元数据 CSV（不含正文，近7天）</option><option value="body">包含正文与过程${state?.capabilities?.recordingContextSearch?'、上下文':''} JSONL（显式选择）</option></select></label><p class="hint">包含正文的文件可能包含用户问题、模型回复和工具内容${state?.capabilities?.recordingContextSearch?'，以及历史上下文和指令':''}。附件有独立到期时间，源正文提前过期也会使附件失效。导出不是永久归档。</p>`,async form=>{if(!recordingDialogCurrent(view)||view.busy)return;if(q&&form.get('exclude_q_confirm')!=='on')throw Error('请明确确认关键词不会用于本次导出');const include=form.get('export_kind')==='body';if(!include&&Number(filters.from)<Number(defaultRecordingRange().from))throw Error('元数据CSV仅支持近7天，请返回修改范围或明确选择包含正文JSONL');view.busy=true;try{const result=await api('/api/admin/recordings/exports','POST',{include_body:include,format:include?'jsonl':'csv',filters},'',view.controller.signal);if(recordingDialogCurrent(view))await openRecordingTask(result.id);}catch(error){if(recordingDialogCurrent(view))throw error;}finally{view.busy=false;}});view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;
}
async function openRecordingTask(id){
 if(typeof id!=='string'||!/^recording\.export:[a-f0-9-]{36}$/.test(id))return toast('导出任务标识无效');modal('<h2>后台导出任务</h2><div id="recording-export-task"></div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),id,data:null,busy:false,loading:false,error:''};recordingTaskView=view;await loadRecordingTask(view);
}
function renderRecordingTask(view){
 if(recordingTaskView!==view||!recordingDialogCurrent(view))return;const value=view.data,expired=value&&value.expires<=Date.now(),disabled=view.busy||view.loading||!!view.error;
 $('#recording-export-task').innerHTML=value?`<p><strong>${esc(recordingTaskStates[expired?'expired':recordingEffectiveTaskState(value)]||value.status)}</strong> · ${value.include_body?'包含正文 JSONL':'仅元数据 CSV'}</p>${value.export_scope?`<p>范围：${esc(value.export_scope.view==='global'?'全局':value.export_scope.department_id)} · ${beijingDate(value.export_scope.filters.from)} 至 ${beijingDate(value.export_scope.filters.to)}</p>`:''}<p>已处理 ${fmt(value.rows)} 条请求 · ${fmt(value.bytes)} 字节<br>到期：${beijingDate(value.expires)}</p><p class="hint">只有状态为已完成且附件仍有效时才能下载。关闭弹窗不会取消后台任务；任务可从近7天导出列表重开。${value.error_code?'任务原因：'+esc(value.error_code):''}</p>${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}<div class="dialog-actions">${button('recording-export-download','下载附件','primary','',disabled||expired||!value.download_ready||value.status!=='complete')}${value.can_cancel!==false&&['queued','running'].includes(value.status)&&!expired?button('recording-export-cancel','取消导出任务','text-button danger','',disabled):''}${button('recording-export-task-refresh','刷新进度','secondary','',view.busy||view.loading)}</div>`:`<p>${esc(view.error||'正在读取任务状态…')}</p>${button('recording-export-task-refresh','重新读取','secondary')}`;
}
async function loadRecordingTask(view,automatic=false){
 if(recordingTaskView!==view||!recordingDialogCurrent(view)||view.busy||view.loading)return;view.loading=true;if(!automatic)renderRecordingTask(view);
 try{const value=await api('/api/admin/recordings/exports/'+encodeURIComponent(view.id),'GET',undefined,'',view.controller.signal);if(recordingTaskView!==view||!recordingDialogCurrent(view))return;if(value.id!==view.id)throw Error('导出任务响应不匹配');view.data=value;view.error='';}
 catch(error){if(recordingTaskView===view&&recordingDialogCurrent(view))view.error=error.message;}
 finally{view.loading=false;if(recordingTaskView===view&&recordingDialogCurrent(view))renderRecordingTask(view);}
}
async function cancelRecordingExport(){const view=recordingTaskView;if(!view||!recordingDialogCurrent(view)||view.busy||view.loading||view.error||view.data?.can_cancel===false)return;view.busy=true;renderRecordingTask(view);try{await api('/api/admin/recordings/exports/'+encodeURIComponent(view.id),'DELETE',undefined,'',view.controller.signal);if(recordingTaskView===view&&recordingDialogCurrent(view)){view.busy=false;await loadRecordingTask(view);}}catch(error){if(recordingTaskView===view&&recordingDialogCurrent(view))view.error=error.message;}finally{view.busy=false;if(recordingTaskView===view&&recordingDialogCurrent(view))renderRecordingTask(view);}}
async function downloadRecordingExport(){
 const view=recordingTaskView;if(!view||!recordingDialogCurrent(view)||view.busy||view.loading||view.error||!view.data?.download_ready||view.data.expires<=Date.now())return;view.busy=true;renderRecordingTask(view);let objectUrl;
 try{const before=await api('/api/admin/recordings/exports/'+encodeURIComponent(view.id),'GET',undefined,'',view.controller.signal);if(recordingTaskView!==view||!recordingDialogCurrent(view))return;if(!before.download_ready||before.status!=='complete'||before.expires<=Date.now())throw Error('附件未完成或已过期');const response=await fetch('/api/admin/recordings/exports/'+encodeURIComponent(view.id)+'/download',{signal:view.controller.signal,headers:departmentHeaders()});if(!response.ok){if(response.status===401&&recordingDialogCurrent(view))await verifyUnauthorizedSession(view.epoch);throw Error('附件下载失败（HTTP '+response.status+'），请刷新任务核对');}const mime=before.format==='csv'?'text/csv':'application/x-ndjson';if(!response.headers.get('content-type')?.startsWith(mime)||!response.headers.get('content-disposition')?.startsWith('attachment;'))throw Error('服务未返回预期附件');const blob=await response.blob();if(recordingTaskView!==view||!recordingDialogCurrent(view))return;if(blob.size!==before.bytes)throw Error('附件字节不完整，请刷新任务后重试');if(before.expires<=Date.now())throw Error('附件已过期，请重新导出');objectUrl=URL.createObjectURL(blob);const anchor=document.createElement('a');anchor.href=objectUrl;anchor.download=before.filename||(before.format==='csv'?'Harbor-请求元数据.csv':'Harbor-正文记录.jsonl');anchor.click();toast('附件已交给浏览器下载');}
 catch(error){if(recordingTaskView===view&&recordingDialogCurrent(view))view.error=error.message;}
 finally{if(objectUrl)setTimeout(()=>URL.revokeObjectURL(objectUrl),1000);view.busy=false;if(recordingTaskView===view&&recordingDialogCurrent(view))renderRecordingTask(view);}
}
function archiveExecutionHint(execution){
 if(!execution)return '';
 const {worker}=execution;
 const reasons={archive_inactive:execution.activated?'迁移服务尚未读取冷库激活状态':'冷库尚未激活',archive_connection_missing:'迁移服务未配置冷库连接',
  recording_worker_disabled:'正文迁移服务已关闭',usage_storage_missing:'用量迁移尚未就绪',scheduler_stopped:'调度器已停止'};
 const details=[];
 if(execution.mode==='external'){
  if(!execution.paired)details.push('主库尚未配对冷库');
  else details.push(execution.activated?'主库已配对，冷库已激活':'主库已配对，冷库尚未激活');
  if(!execution.gateway_configured)details.push('网关未配置冷库连接');
 }
 if(worker?.started===false){
  const reason=Object.hasOwn(reasons,worker.reason)?reasons[worker.reason]:'调度器未启动';
  if(!details.some(text=>text.includes(reason)))details.push(reason);
  details.push('排队任务暂不执行');
 }else if(worker?.started===true)details.push('迁移调度已启动');
 else details.push('未收到近期调度状态，暂时无法确认任务能否执行');
 return '<p class="hint" role="status">'+esc(details.join('。'))+'。</p>';
}
const archiveDate=at=>at===0?new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):beijingDate(at);
function archiveRunSummary(run){
 const status={pending:'排队中',running:'进行中',completed:'已完成',failed:'失败'};
 const parts=[status[run.status]||'状态待确认'];
 if(run.error_code&&run.status!=='completed')parts.push(run.status==='failed'?'请检查迁移日志':'正在等待重试');
 if(run.id)parts.push('任务 '+run.id);
 return parts.join(' · ');
}
async function openHistoryArchive(kind='body'){
 if(!companyOverview()||!state?.capabilities?.historyArchive||!['body','usage'].includes(kind))return;
 const body=kind==='body',path='/api/admin/history-archive/'+kind,title='历史数据迁移';
 modal(`<h2>${title}</h2><p role="status">正在读取配置…</p>`);
 const epoch=authEpoch,version=dialogVersion;
 const current=()=>admin&&authEpoch===epoch&&dialogVersion===version&&dialogOpen()&&companyOverview();
 const parse=value=>value?Date.parse(value+'+08:00'):null;
 try{
  const {settings,preview,runs=[],execution}=await api(path);
  const ongoing=runs.filter(run=>['pending','running'].includes(run.status));
  if(!current())return;
  const weekdays=['周一','周二','周三','周四','周五','周六','周日'];
  const days=Number.isSafeInteger(settings.cutoff_days)?settings.cutoff_days:7;
  const values=`<label>迁移范围<select id="archive-kind">
   <option value="body" ${body?'selected':''}>会话正文和上下文</option>
   <option value="usage" ${body?'':'selected'}>旧请求、计费和摘要</option>
  </select></label>
  ${archiveExecutionHint(execution)}
  <section class="archive-settings-card" aria-labelledby="archive-auto-heading">
   <div class="archive-auto-actions"><h3 id="archive-auto-heading">自动迁移</h3>
   <label class="check-row"><input type="checkbox" name="enabled" ${settings.enabled?'checked':''}>启用每周自动迁移</label></div>
   <div class="filter-grid">
    <label>执行日<select name="weekday">${weekdays.map((day,index)=>`<option value="${index+1}" ${settings.weekday===index+1?'selected':''}>${day}</option>`).join('')}</select></label>
    <label>执行时间（北京时间）<input type="time" name="minute" required value="${String(Math.floor(settings.minute/60)).padStart(2,'0')}:${String(settings.minute%60).padStart(2,'0')}"></label>
    <label>迁移多少天前的数据<input name="cutoff_days" type="number" min="0" step="1" required value="${days}"></label>
   </div>
   <div class="archive-manual-preview" id="archive-auto-preview" aria-live="polite" hidden>
    <div><span>下次执行</span><time id="archive-auto-next"></time></div>
    <div id="archive-auto-requested-row" hidden><span>配置分界</span><time id="archive-auto-requested"></time></div>
    <div><span>实际迁移早于</span><time id="archive-auto-cutoff"></time><span>的记录</span></div>
   </div>
   <div class="archive-auto-actions"><p class="hint">0 天以计划执行时刻为分界。最近 7 天的数据受保护。</p>
   <button type="submit" class="primary">保存自动计划</button></div>
   ${settings.data_cutoff!=null&&settings.cutoff_days==null?'<p class="hint">当前计划使用旧的固定日期。保存后改按配置天数计算。</p>':''}
  </section>
   <section class="archive-settings-card" aria-labelledby="archive-manual-heading">
    <h3 id="archive-manual-heading">手动迁移</h3>
    <div class="archive-manual-controls">
     <label for="archive-manual-cutoff">本次截止（北京时间，选填）
      <input type="datetime-local" id="archive-manual-cutoff" aria-describedby="archive-manual-hint">
     </label>
     <button type="button" class="secondary" id="archive-now">立即迁移</button>
    </div>
    <div class="archive-manual-preview" aria-live="polite">
     <div><span>实际迁移截止</span><time id="archive-preview">—</time></div>
     <div id="archive-protection" hidden><span>保护窗口起点</span><time id="archive-protected-date"></time></div>
    </div>
    <p class="hint" id="archive-manual-hint">留空优先沿用进行中的同类任务，否则按当前时间计算。${body?'只迁移早于实际截止的已完成记录。':'最近 168 小时及待结算记录留在 SSD。'}</p>
    <p class="hint archive-result" id="archive-result" role="status" aria-live="polite"></p>
   </section>
`;
  formModal(title,'',values,async(form,stillCurrent)=>{
   const [hour,minute]=form.get('minute').split(':').map(Number);
   await api(path,'PATCH',{enabled:form.get('enabled')==='on',weekday:Number(form.get('weekday')),minute:hour*60+minute,cutoff_days:Number(form.get('cutoff_days')),version:settings.version});
   if(stillCurrent())await openHistoryArchive(kind);
  },{embeddedActions:true});
  const formVersion=dialogVersion,active=()=>admin&&authEpoch===epoch&&dialogVersion===formVersion&&dialogOpen()&&companyOverview();
  $('#archive-kind').onchange=event=>active()?openHistoryArchive(event.target.value):undefined;
  const autoField=name=>$('#dialog-form [name="'+name+'"]');
  const autoPreview=$('#archive-auto-preview'),autoNext=$('#archive-auto-next'),autoCutoff=$('#archive-auto-cutoff');
  const requestedRow=$('#archive-auto-requested-row'),requestedDate=$('#archive-auto-requested');
  const updateAutoPreview=()=>{
   const at=preview?.at,day=86400000,offset=28800000;
   const weekday=Number(autoField('weekday').value),days=Number(autoField('cutoff_days').value);
   const time=autoField('minute').value?.split(':').map(Number)??[];
   autoPreview.hidden=!autoField('enabled').checked||!Number.isSafeInteger(at)||!Number.isSafeInteger(days)||
     days<0||!autoField('cutoff_days').value||!weekday||time.length!==2;
   if(autoPreview.hidden)return;
   const local=at+offset,today=new Date(local).getUTCDay()||7;
   let slot=Math.floor(local/day)*day-offset+((weekday-today+7)%7)*day+(time[0]*60+time[1])*60000;
   if(slot<=at)slot+=7*day;
   const requested=Math.max(0,slot-days*day);
   const cutoff=Math.min(requested,Math.max(0,slot-7*day));
   requestedRow.hidden=requested===cutoff;
   requestedDate.dateTime=new Date(requested).toISOString();requestedDate.textContent=archiveDate(requested);
   autoNext.dateTime=new Date(slot).toISOString();autoNext.textContent=archiveDate(slot);
   autoCutoff.dateTime=new Date(cutoff).toISOString();autoCutoff.textContent=archiveDate(cutoff);
  };
  ['enabled','weekday','minute','cutoff_days'].forEach(name=>autoField(name).oninput=updateAutoPreview);
  updateAutoPreview();
  const manualCutoff=$('#archive-manual-cutoff'),previewLine=$('#archive-preview');
  const protection=$('#archive-protection'),protectedDate=$('#archive-protected-date');
  const result=$('#archive-result');
  const updatePreview=()=>{
   const reuse=!manualCutoff.value?ongoing[0]:ongoing.find(run=>run.cutoff_at===parse(manualCutoff.value));
   result.textContent=reuse?'预计沿用现有任务 · '+archiveRunSummary(reuse):'';
   const requested=reuse?.effective_cutoff_at??parse(manualCutoff.value)??preview?.at,protectedFrom=preview?.protected_from;
   const hasProtection=Number.isSafeInteger(protectedFrom);
   const effective=hasProtection?Math.min(requested,protectedFrom):requested;
   if(!Number.isSafeInteger(effective)){
    previewLine.textContent='—';previewLine.dateTime='';protection.hidden=true;return;
   }
   previewLine.textContent=archiveDate(effective);
   previewLine.dateTime=new Date(effective).toISOString();
   protection.hidden=!hasProtection||effective===protectedFrom;
   if(!protection.hidden){
    protectedDate.textContent=archiveDate(protectedFrom);
    protectedDate.dateTime=new Date(protectedFrom).toISOString();
   }
  };
  manualCutoff.oninput=updatePreview;
  updatePreview();
  $('#archive-now').onclick=async event=>{
   const button=event.currentTarget;
   button.disabled=true;
   try{
    manualCutoff.disabled=true;
    $('#form-error').textContent='';
    result.textContent='正在提交迁移请求…';
    const run=await api(path+'/run','POST',{cutoff:parse(manualCutoff.value)});
    if(!active())return;
    if(['pending','running'].includes(run.status)){
     const index=ongoing.findIndex(item=>item.id===run.id);
     if(index!==-1)ongoing.splice(index,1);
     ongoing.push(run);
     ongoing.sort((a,b)=>b.created_at-a.created_at);
     ongoing.length=Math.min(ongoing.length,12);
    }
    if(Number.isSafeInteger(run.effective_cutoff_at)){
     previewLine.textContent=archiveDate(run.effective_cutoff_at);
     previewLine.dateTime=new Date(run.effective_cutoff_at).toISOString();
    }
    const label=run.reused===true?'已沿用现有任务':run.reused===false?'已创建迁移任务':'已返回迁移任务';
    const earlier=run.reused===true&&Number.isSafeInteger(run.effective_cutoff_at)&&run.effective_cutoff_at<run.requested_effective_cutoff_at;
    result.textContent=label+' · '+archiveRunSummary(run)+(earlier?'。后续区间未追加，本次请求截止到 '+archiveDate(run.requested_effective_cutoff_at)+'。':'');
   }catch(error){if(active()){updatePreview();$('#form-error').textContent=error.message;}}
   finally{button.disabled=false;manualCutoff.disabled=false;}
  };
 }catch(error){if(current())$('#modal-content').innerHTML=`<h2>${title}</h2><p class="notice warn">${esc(error.message)}</p>`;}
}
async function openRecordingRetention(days){
 if(managementIdentity&&!(companyOverview()&&state?.capabilities?.companyGlobalRecordingRetention))return;
 const global=state?.capabilities?.companyGlobalRecordingRetention===true,title=global?'设置公司正文保留上限':'设置正文保留期';
 if(days===undefined){
  modal('<h2>'+title+'</h2><p class="hint">正在读取…</p>');const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};typeController=view.controller;
  try{const value=await api('/api/admin/recordings/retention','GET',undefined,'',view.controller.signal);if(!recordingDialogCurrent(view))return;if(value.days!==null&&(!Number.isInteger(value.days)||value.days<1||value.days>365))throw Error('正文保留期配置无效');return openRecordingRetention(value.days);}catch(error){if(recordingDialogCurrent(view))$('#modal-content').innerHTML='<h2>设置正文保留期</h2><p class="notice warn">'+esc(error.message)+'</p>';return;}
 }
 let view;formModal(title,'先预览再确认，不删除用量记录。',`<label>保留方式<select id="recording-retention-mode" aria-label="保留方式" name="retention_mode"><option value="days" ${days!==null?'selected':''}>按天数保留</option><option value="unlimited" ${days===null?'selected':''}>${global?'沿用各部门规则':'无限期'}</option></select></label><label id="recording-retention-days" class="${days===null?'hidden':''}" ${days===null?'hidden':''}>新正文保留天数<input id="recording-retention-days-input" name="days" type="number" min="1" max="365" value="${days??30}" ${days===null?'disabled':'required'}></label><p class="hint">${global?'各部门设置较短时仍按部门期限。取消上限后，新正文沿用部门规则，已有正文的到期时间不延长。':'无限期适用于新增及仍未过期的正文；已清理内容无法恢复。缩短保留期会按预览处理已有正文。'}</p>`,async form=>{if(!recordingDialogCurrent(view)||view.busy)return;view.busy=true;try{const result=await api('/api/admin/recordings/retention/preview','POST',{days:form.get('retention_mode')==='unlimited'?null:Number(form.get('days'))},'',view.controller.signal);if(recordingDialogCurrent(view))showRecordingRetentionPreview(result);}catch(error){if(recordingDialogCurrent(view))throw error;}finally{view.busy=false;}});view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;const mode=$('#recording-retention-mode');mode.value=days===null?'unlimited':'days';mode.onchange=()=>{const unlimited=mode.value==='unlimited',input=$('#recording-retention-days-input');input.disabled=unlimited;input.required=!unlimited;$('#recording-retention-days').hidden=unlimited;$('#recording-retention-days').classList.toggle('hidden',unlimited);};
}
function showRecordingRetentionPreview(plan){modal('<h2>确认正文保留期影响</h2><div id="recording-retention-content"></div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),plan,data:null,busy:false,error:'',conflicted:false};recordingRetentionView=view;renderRecordingRetention(view);}
function renderRecordingRetention(view){
 if(recordingRetentionView!==view||!recordingDialogCurrent(view))return;const plan=view.plan,data=view.data;
 const global=plan.scope==='global',dayText=days=>days===null?(global?'沿用各部门规则':'无限期'):fmt(days)+' 天';
 const effect=global?(plan.days===null?'取消公司上限后，新正文沿用部门规则，已有正文的到期时间不延长。':
   '影响范围为公司全局，涉及 '+fmt(plan.affected_requests)+' 条已有正文，共 '+fmt(plan.affected_bytes)+' 字节。'):'';
 $('#recording-retention-content').innerHTML=data?`<p><strong>${esc(recordingTaskStates[recordingEffectiveTaskState(data)]||data.status)}</strong> · 正文保留 ${dayText(data.days)}</p><p class="hint">${Object.entries(data.counts||{}).map(([name,count])=>esc(({applied:'已更新',skipped:'条件变化已跳过',changed:'条件变化已跳过',missing:'记录已清理',pending:'待处理'})[name]||name)+' '+fmt(count)).join(' · ')}。202表示后台已受理；关闭弹窗不会停止任务。</p>${data.error_code?`<p class="notice warn">后台任务：${esc(data.error_code)}</p>`:''}${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}${button('recording-retention-refresh','刷新执行进度','secondary','',view.busy)}`:`<p>当前 ${dayText(plan.previous_days)} → 新设置 <strong>${dayText(plan.days)}</strong></p><p>${global?effect:`${plan.days===null?'将无限期保留':'将缩短'} ${fmt(plan.affected_requests)} 条${plan.days===null?'尚未过期记录的正文':'已有记录的正文期限'}，涉及 ${fmt(plan.affected_bytes)} 字节。`}</p><p class="notice warn">${global&&plan.days===null?'部门保留规则继续生效。':plan.days===null?'上述正文及其上下文不再按天清理，已有导出附件不延长有效期。已清理内容无法恢复。':'到期正文及受影响导出将不可读取，后台执行物理清理；请求元数据与计量保留。此操作不能恢复已删除内容。'}</p><p class="hint">预览有效至 ${beijingDate(plan.expires)}。${global?(plan.days===null?'':'如有新正文进入影响范围，需重新预览。'):plan.days===null?'确认时一并纳入随后新增的未过期记录。':'只处理这次预览固定的已有记录，条件变化会跳过。'}</p>${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}<div class="dialog-actions">${button('recording-retention-confirm','确认修改保留期并处理上述记录','primary','',view.busy||view.conflicted||plan.expires<=Date.now())}${button('recording-retention-repreview','重新生成影响预览','secondary','',view.busy)}</div>`;
}
async function confirmRecordingRetention(){
 const view=recordingRetentionView;if(!view||!recordingDialogCurrent(view)||view.busy||view.data||view.conflicted)return;if(view.plan.expires<=Date.now()){view.error='预览已过期，请重新生成影响预览';renderRecordingRetention(view);return;}view.busy=true;renderRecordingRetention(view);
 try{const value=await api('/api/admin/recordings/retention','PATCH',{id:view.plan.id,expected_version:view.plan.expected_version,confirm:true},'',view.controller.signal);if(recordingRetentionView!==view||!recordingDialogCurrent(view))return;view.data=value;view.error='';view.busy=false;await loadRecordingRetention(view);}
 catch(error){if(recordingRetentionView===view&&recordingDialogCurrent(view)){view.error=error.message;if(error.status===409)view.conflicted=true;}}
 finally{view.busy=false;if(recordingRetentionView===view&&recordingDialogCurrent(view))renderRecordingRetention(view);}
}
async function loadRecordingRetention(view){if(recordingRetentionView!==view||!recordingDialogCurrent(view)||view.busy)return;view.busy=true;try{const value=await api('/api/admin/recordings/retention/'+encodeURIComponent(view.plan.id),'GET',undefined,'',view.controller.signal);if(recordingRetentionView===view&&recordingDialogCurrent(view)){view.data=value;view.error='';}}catch(error){if(recordingRetentionView===view&&recordingDialogCurrent(view))view.error=error.message;}finally{view.busy=false;if(recordingRetentionView===view&&recordingDialogCurrent(view))renderRecordingRetention(view);}}
function openRecordingSession(sessionId){if(!state?.capabilities?.recordingHistory)return;close();resetRecordingPage();recordingAdminFilters={...recordingAdminFilters,q:'',source:'current',team:'',member:'',memberLabel:'',member_missing:false,session:sessionId};tab='requests';recordView='recordings';render();}

let accountPoolFilters={list:'openai',q:'',package:'',status:'',quota:'',issue:'',page:1,pageSize:20},packageCatalog=null,packageCatalogController=null,packageCatalogVersion=0,packageEditorView=null,packageAccountView=null,packagePreviewView=null,packagePolicyView=null,packageCreationView=null,packageSerial=0;
const packageReasonLabels={package_policy_disabled:'套餐策略已关闭，使用原配置',legacy_capacity_unconfigured:'旧账号尚未配置容量，保留兼容策略',package_unknown:'套餐未知',package_scope_mismatch:'平台、协议或模型范围不适配',package_not_effective:'套餐版本尚未生效',official_plan_conflict:'官方识别与所选套餐冲突',capacity_basis_unconfirmed:'容量依据或官方档位待确认',quota_unavailable:'官方额度缺失或已过期',quota_expired:'额度窗口已重置，待刷新',window_conversion_unavailable:'窗口不能唯一匹配换算规则',window_capacity_unavailable:'缺少窗口容量或官方绝对量',quota_window_missing:'缺少部分额度窗口',absolute_unit_unavailable:'官方绝对额度单位尚未换算',capacity_overflow:'容量换算超出有效范围',incomparable_package_budget:'存在不可比较套餐组，不能编造统一比例',package_budget_unavailable:'尚无可用套餐容量预算',api_manual_share:'按量付费／人工占比',package_configuration_invalid:'套餐配置无效'};
Object.assign(reasonLabels,packageReasonLabels,{manual_weights_active:'人工比例有效，本次跳过自动迁移'});
function packageReason(reason){return packageReasonLabels[reason]||reasonLabels[reason]||reason||'暂无排除原因';}
function packageCurrent(view){return !!view&&typeCurrent(view);}
function packageCatalogPath(){return companyPackageManagement()?'/api/admin/company-pool/account-packages':'/api/admin/account-packages';}
function packageEditorAccounts(){
 const publicPool=companyPackageManagement();
 return (state?.accounts||[]).filter(account=>visibleAccountProvider(account)&&!apiAccount(account)&&(!publicPool||account.department_id==='department-company-pool'));
}
function stopPackageViews(){for(const view of [packageEditorView,packageAccountView,packagePreviewView,packagePolicyView,packageCreationView])view?.controller.abort();packageEditorView=null;packageAccountView=null;packagePreviewView=null;packagePolicyView=null;packageCreationView=null;}
function packagePolicyState(){return state?.accountPackagePolicy??state?.balancing?.strategy?.package_policy??packageCatalog?.policy??{enabled:false,version:0};}
function packageNumber(value){if(value===null||value===undefined||String(value).trim()===''||!Number.isFinite(Number(value)))return '待确认';const n=Number(value);return n>0&&n<0.005?'小于0.01':decimal(n);}
function packageChoice(item){return item.id+'@'+item.latest_version;}
function packageChoiceItem(value,catalog=packageCatalog){return catalog?.items.find(item=>packageChoice(item)===value);}
function packageQuota(account){try{return typeof account.quota_json==='string'?JSON.parse(account.quota_json):account.quota_json;}catch{return null;}}
function packageQuotaStale(quota){return !quota||!Number.isFinite(quota.checked)||quota.checked<Date.now()-300000||!Array.isArray(quota.windows)||!quota.windows.length||quota.windows.some(window=>window.reset&&window.reset<=Date.now());}
function packageSelectionLabel(account){if(apiAccount(account))return '按量付费／自定义预算';const selection=account.package_selection;if(selection?.mode==='selected')return (selection.definition?.name||selection.template_id)+' · v'+selection.template_version+(selection.capacity_override?' · 个体容量覆盖':'');return selection?.mode==='legacy'?'旧账号兼容（容量待配置）':'未知套餐';}
function packageRecognitionLabel(recognition){if(!recognition)return '待核对官方识别';const label=({match:'官方精确匹配',partial:'官方仅识别系列，需人工核对',conflict:'官方识别冲突',unknown:'官方档位未知'})[recognition.status]||'识别待核对';return label+(recognition.capacity_confirmed?' · 容量依据已确认':' · 容量未确认')+(recognition.exception_confirmed?' · 已人工确认差异':'');}
function packageBudgetMarkup(budget,{brief=false}={}){if(!budget)return '<span class="hint">调度预算待读取</span>';return `<p class="hint">${budget.eligible?(budget.estimate?'调度估算':'采用官方绝对额度')+' · 有效预算 '+packageNumber(budget.score):esc(packageReason(budget.reason))}</p>${brief?'':`<p class="hint">${esc(packageRecognitionLabel(budget.recognition))}</p>${(budget.windows||[]).map(window=>`<div class="package-window-summary"><strong>${esc(window.id)}</strong> · 剩余 ${packageNumber(window.remaining)} ${esc(window.unit)}<small>距重置 ${packageNumber(window.hours)} 小时 · 实际计算分母 ${packageNumber(window.denominator)} 小时 · 预算 ${packageNumber(window.score)}<br>${esc(({official_absolute:'官方绝对量，经共同单位换算',account_estimate:'账号个体容量调度估算',package_estimate:'套餐容量调度估算'})[window.source]||'来源待确认')} · 重置 ${beijingDate(window.reset)}</small></div>`).join('')}`}`;}
async function loadPackageCatalog(){if(!admin||!platformEnabled('openai')||!state?.capabilities?.accountPackages)return;packageCatalogController?.abort();const controller=new AbortController(),version=++packageCatalogVersion,epoch=authEpoch;packageCatalogController=controller;try{const value=await api('/api/admin/account-packages','GET',undefined,'',controller.signal);if(!admin||epoch!==authEpoch||version!==packageCatalogVersion)return;if(!Array.isArray(value.items)||!value.policy)throw Error('套餐目录响应无效');packageCatalog=value;if(tab==='accounts'&&!dialogOpen()&&!['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName))render();}catch(error){if(!controller.signal.aborted&&epoch===authEpoch)toast(error.message);}finally{if(packageCatalogController===controller)packageCatalogController=null;}}
let accountManagementId='';
function openAccountManagement(identifier){
 const account=state?.accounts.find(row=>row.id===identifier);if(!account||groupedAccountPools()&&!visibleAccountProvider(account)||companyOverview()&&!companyPoolAccount(identifier))return;
 const publicPackages=companyPoolAccount(identifier)&&companyPackageManagement();
 const platform=account.auth_mode==='platform',isApi=apiAccount(account),packages=state.capabilities?.accountPackages||publicPackages;
 const connection=platform?button('platform-check','检查连接','secondary',identifier)+(account.kind==='gemini'&&account.enabled&&account.state==='ready'?button('platform-quota','刷新官方额度','secondary',identifier):'')+button(['workbuddy','gemini'].includes(account.kind)?'platform-login':'platform-credential',['workbuddy','gemini'].includes(account.kind)?'官方登录':'更新凭据','secondary',identifier):button('check-account',isApi?(account.route_block==='quota_exhausted'?'验证额度（小额调用）':'检查Key'):'检查登录','secondary',identifier)+(isApi?button('api-account-settings','API 设置','secondary',identifier):button('login-account',account.state==='offline'?'官方登录':'重新登录','secondary',identifier));
 const extraSwitch=typeof account.auto_extra_usage==='boolean'?`<button type="button" class="secondary" role="switch" aria-label="自动消耗额外额度" title="自动消耗额外额度" aria-checked="${account.auto_extra_usage}" data-action="account-auto-extra" data-id="${esc(identifier)}">额外额度 · ${account.auto_extra_usage?'开':'关'}</button>`:'';
 const monthlyPrice=account.kind==='gemini'&&platform||account.kind==='codex'&&account.auth_mode==='subscription';
 const subscriptionOwner=pagedPeople()&&state.capabilities?.companyPool&&account.kind==='codex'&&account.auth_mode==='subscription'&&!companyPoolRow(account)
   ?button('subscription-owner','订阅使用范围','secondary',identifier):'';
 const allocation=(monthlyPrice?button('package-account','订阅月费','secondary',identifier):'')+(isApi&&!companyOverview()?button('create-fixed-session','创建固定会话','secondary',identifier,!account.enabled||account.state!=='ready'||!!account.route_block):'')+subscriptionOwner+extraSwitch;
 modal(`<div class="account-management-heading"><div><h2>${esc(account.name)}</h2><p class="hint">${esc(platform?platformNames[account.kind]||account.kind:isApi?(groupedAccountPools()?accountTypeLabel(account):externalApiAccount(account)?'外部 API':'OpenAI API Key'):account.kind==='claude'?'Claude 订阅':'Codex 订阅')}</p></div>${accountConnectionBadge(account)}</div>${account.last_error||account.quota_error?`<p class="notice warn">${esc(account.last_error||account.quota_error)}</p>`:''}${packages&&!isApi&&!platform&&(account.package?.recognition?.status==='conflict'||packagePolicyState().enabled&&account.package?.mode==='unknown')?`<p class="notice warn">${account.package?.recognition?.status==='conflict'?'官方识别冲突':'未知套餐，容量待确认'}</p>`:''}<div class="account-management-grid"><section class="account-management-section"><h3>连接与认证</h3><div class="actions">${connection}</div></section>${allocation?`<section class="account-management-section"><h3>本账号设置</h3><div class="actions account-setting-actions">${allocation}</div></section>`:''}<section class="account-management-section"><h3>账号状态</h3><div class="actions">${button('toggle-account',account.enabled?'停用账号':'启用账号',account.enabled?'text-button danger':'secondary',identifier)}${button('remove-account','移除账号','text-button danger',identifier)}</div></section></div>`);
 accountManagementId=identifier;$('#modal').classList.add('account-dialog');if(extraEnabled())void loadExtraPool();
}
function updateAccountManagement(identifier,version){if(accountManagementId===identifier&&version===dialogVersion&&admin&&dialogOpen())openAccountManagement(identifier);}

function accountDisplayedQuota(account){const quota=packageQuota(account);return account.kind==='gemini'?quota?.google:quota;}
function googleQuotaExhausted(quota){
 const windows=quota?.windows??[],now=Date.now();
 return windows.length>0&&[...new Set(windows.map(w=>w.group))].every(group=>windows.some(w=>w.group===group&&w.reset>now&&w.used>=100));
}
function packageAccountRows(accounts=state.accounts){const f=accountPoolFilters;return accounts.filter(account=>{const quota=accountDisplayedQuota(account),exhausted=account.kind==='gemini'?googleQuotaExhausted(quota):account.route_block==='quota_exhausted'||quota?.limitReached||quota?.windows?.some(window=>window.absolute?.source==='official'?window.absolute.remaining===0:window.used>=100),issue=account.last_error||account.quota_error||account.route_block||account.package?.recognition?.status==='conflict'||packagePolicyState().enabled&&account.package?.mode==='unknown';return (!f.q||account.name.toLocaleLowerCase().includes(f.q.toLocaleLowerCase()))&&(!f.package||(f.package==='kind:api'?apiAccount(account):f.package==='kind:unknown'?account.package_selection?.mode!=='selected'&&!apiAccount(account):account.package_selection?.template_id===f.package.replace(/^template:/,'')))&&(!f.status||(f.status==='disabled'?!account.enabled:f.status==='enabled'?!!account.enabled:account.state===f.status&&!!account.enabled))&&(!f.quota||(f.quota==='unknown'?!apiAccount(account)&&packageQuotaStale(quota):f.quota==='exhausted'?!!exhausted:!apiAccount(account)&&!packageQuotaStale(quota)&&!exhausted))&&(!f.issue||!!issue);});}
function packageEffectiveWeight(weight,strategy=state.balancing?.strategy){if(weight?.extra?.reason==='ordinary_subscription_available')return '0%（包内订阅优先）';if(weight?.extra?.mode==='auto_extra'||weight?.effective!=null&&['package','package_compatibility'].includes(weight?.extra?.mode))return weightPercent(weight.effective);if(strategy?.source==='legacy'||strategy?.source==='legacy_compatibility'&&!strategy.effective)return '原兼容策略（不使用百分比）';return weightPercent(weight?.effective);}
function accountQuotaSummary(account){
 if(account.auth_mode==='platform'&&account.kind!=='gemini')return '<span class="hint">独立文本通道</span>';
 if(apiAccount(account)){
  const balance=account.external_api_balance;
  if(balance?.currency==='USD'&&Number.isFinite(balance.amount))
   return `<strong title="余额更新于 ${esc(date(balance.checked_at))}">${esc(referenceMoney(balance.amount))}</strong><small>上游余额</small>`;
  return '<span class="hint">余额未提供</span>';
 }
 const quota=accountDisplayedQuota(account);
 if(!quota?.windows?.length)return '<span class="hint">官方额度未知</span>';
 const stale=packageQuotaStale(quota);
 const expired=quota.windows.some(window=>window.reset&&window.reset<=Date.now());
 const snapshotLabel=Number.isFinite(quota.checked)?(expired?'额度已过期':'额度待刷新')+' · '+beijingDate(quota.checked):'额度更新时间未知';
 return `${stale?'<small class="hint">'+esc(snapshotLabel)+'</small>':''}${quota.windows.map(window=>{const absolute=window.absolute,known=absolute?.source==='official'&&Number.isFinite(absolute.remaining)&&absolute.unit;return `<div class="account-quota-window"><strong>${Number.isFinite(window.used)?(stale?'上次剩余 ':'剩余 ')+packageNumber(100-window.used)+'%':'比例未知'}</strong><small>${account.kind==='gemini'?(window.group==='gemini'?'Gemini':'Claude / GPT')+' · '+(window.minutes===10080?'每周':'5 小时'):packageNumber(window.minutes/60)+'小时'} · 重置 ${beijingDate(window.reset)}</small>${known?`<small>${stale?'上次官方绝对剩余量':'官方绝对剩余量'} ${packageNumber(absolute.remaining)} ${esc(absolute.unit)}</small>`:''}</div>`;}).join('')}`;
}
function accountWeightSummary(account){
 if(apiAccount(account)){
  if(!account.enabled||account.route_block||!['ready','degraded'].includes(account.state))return weightPercent(0);
  return weightPercent(account.api_effective_weight);
 }
 if(account.kind==='gemini'){
  const weights=account.gemini_effective_weights;
  if(Number.isFinite(weights?.gemini)&&Number.isFinite(weights?.claude_gpt))
    return 'Gemini '+weightPercent(weights.gemini)+' · Claude / GPT '+weightPercent(weights.claude_gpt);
  return Number.isFinite(account.gemini_effective_weight)?weightPercent(account.gemini_effective_weight):'暂未获取';
 }
 if(account.auth_mode==='platform')return '独立通道';
 if(companyPoolAvailable()){
  const pool=state.companyWeights,weight=pool?.accounts.find(row=>row.id===account.id);
  if(!weight)return '暂未获取';
  if(weight.effective==null)return '暂未获取';
  return weight.manualApi?weightPercent(weight.effective):packageEffectiveWeight(weight,pool.strategy);
 }
 if(account.routing_weight)return packageEffectiveWeight(account.routing_weight,account.routing_weight.strategy);
 const weight=state.balancing?.weights?.accounts.find(row=>row.id===account.id);
 if(state.balancingPending&&!weight)return '待更新';
 return state.capabilities?.accountPackages?packageEffectiveWeight(weight):weightPercent(weight?.effective);
}
function accountAppliedWeight(account){
  const company=companyPoolAvailable(),pool=company?state.companyWeights:state.balancing?.weights;
  const row=pool?.accounts?.find(weight=>weight.id===account.id)??account.routing_weight;
  const applied=row?.applied_weight;
  if(!applied)return state.balancingPending||company&&!pool?'待更新':'暂无';
  const time=applied.applied_at==null?'':beijingDate(applied.applied_at)+'（北京时间）';
  const detail=[applied.source==='manual'?'手动设置':'',time].filter(Boolean).join(' · ');
  return `${esc(weightPercent(applied.percent))}<small>${esc(detail)}</small>`;
}
function accountConnectionBadge(account){
 const labels={verified:['已连接',''],rejected:['登录已失效','bad'],not_logged_in:['未登录','off'],unverified:['登录待核验','warn']};
 const label=labels[account.login_status];
 const connection=label?`<span class="badge ${label[1]}">${label[0]}</span>`:badge(account.state);
 if(account.enabled)return connection;
 return '<span class="badge off">已停用</span>'+(['rejected','unverified'].includes(account.login_status)?connection:'');
}
function accountIssueBadge(account){
 const reasons=[account.last_error,account.quota_error,account.route_block?packageReason(account.route_block):'',account.package?.recognition?.status==='conflict'?'官方识别冲突':'',packagePolicyState().enabled&&account.package?.mode==='unknown'?'套餐容量待确认':''].filter(Boolean);
 if(!reasons.length)return '';
 const label=account.route_block?(account.route_block==='quota_exhausted'?'额度已耗尽':'分配受限'):
  account.quota_error?'额度刷新失败':account.last_error?'最近操作异常':reasons[0];
 return `<span class="badge warn" tabindex="0" title="${esc(reasons.join('；'))}" aria-label="${esc(reasons.join('；'))}">${esc(label)}</span>`;
}
const resetCreditMessages={
 refresh_required:'库存需刷新，请先刷新账号额度。',
 pending_elsewhere:'同一官方账号已有待核实操作，请从发起操作的账号继续核实。',
 unavailable:'官方当前没有可用的重置卡。'
};
function resetCreditStatus(reset){
 return reset.status==='redeemable'&&reset.expires_at<Date.now()?'refresh_required':reset.status;
}
function accountEntitlementSummary(account,column='reset'){
 if(account.auth_mode==='platform'||apiAccount(account)||account.kind!=='codex')return '<span class="hint">不适用</span>';
 const observation=packageQuota(account)?.entitlements,credits=observation?.credits,reset=account.reset_credit;
 const count=reset?reset.remaining:observation?.reset_cards?.remaining,known=Number.isSafeInteger(count)&&count>=0;
 const status=reset&&resetCreditStatus(reset);
 const quantity=known?fmt(count)+' 张':'官方未提供数量';
 const manageable=state?.capabilities?.resetCredits&&account.enabled&&reset;
 const redeemable=manageable&&status==='redeemable'&&known&&count>0;
 const quantityMarkup=redeemable
  ? `<button type="button" class="badge reset-card-count" data-action="account-reset-credit" data-id="${esc(account.id)}" data-reset-expires="${esc(reset.expires_at)}" title="使用一张重置卡" aria-label="使用一张重置卡，剩余 ${esc(quantity)}">${esc(quantity)}</button>`
  : `<span${known?` class="badge${count===0?' warn':''}"`: ''}>${esc(quantity)}</span>`;
 const action=!manageable?'':status==='pending'?button('account-reset-credit','核实重置结果','secondary',account.pending_reset_account_id||account.id):
  status==='refresh_required'||status==='pending_elsewhere'?`<small title="${esc(resetCreditMessages[status])}">${status==='refresh_required'?'库存需刷新':'待原账号核实'}</small>`:'';
 const balance=credits?.balance,amount=balance==null||decimal(balance)==='—'?'官方未提供':decimal(balance);
 const creditMarkup=companyPoolAccount(account.id)?button('extra-account',amount,'text-button',account.id):'<strong>'+amount+'</strong>';
 return `<div class="account-entitlement-summary${column==='reset'?' account-reset-summary':''}"${observation?.checked?` title="官方更新：${esc(beijingDate(observation.checked))}"`:''}>${column==='credits'?creditMarkup:quantityMarkup+action}</div>`;
}

async function openResetCredit(accountId){
 const account=state.accounts.find(row=>row.id===accountId);
 if(!account?.reset_credit||!state.capabilities?.resetCredits)return;
 const path='/api/admin/accounts/'+encodeURIComponent(accountId)+'/reset-credit';
 modal('<h2>重置卡</h2><p class="hint">正在核对官方库存…</p>');
 const epoch=authEpoch,view=dialogVersion,current=()=>admin&&authEpoch===epoch&&view===dialogVersion&&dialogOpen();
 try{
  const reset=await api(path);
  if(!current())return;
  const status=resetCreditStatus(reset),pending=status==='pending';
  const showUnavailable=message=>{
   $('#modal-content').innerHTML='<h2>重置卡</h2><p role="status">'+esc(message)+'</p>';
  };
  if(!['redeemable','pending'].includes(status)||!reset.operation_id){
   showUnavailable(resetCreditMessages[status]||resetCreditMessages.refresh_required);
   return;
  }
  const scope=reset.pool==='company'?'公司公共池':'部门自有池';
  const title=pending?'核实重置结果':'确认使用一张重置卡';
  const labels={pending:'结果待核实，可继续核实同一笔操作',reset:'已使用一张重置卡',
    alreadyRedeemed:'本次兑换此前已完成',nothingToReset:'当前没有需要重置的窗口',noCredit:'官方无可用重置卡'};
  let submitting=false;
  formModal(title,esc(reset.account_name)+' · '+scope,
   reset.shared?'<p>该官方账号跨池共享，使用重置卡会同时影响其他池及使用该官方账号的部门。</p>':
    reset.pool==='company'?'<p>所有使用该账号的部门将共享更新后的额度。</p>':'',
   async(_form,stillCurrent)=>{
    if(resetCreditStatus(reset)==='refresh_required'){showUnavailable(resetCreditMessages.refresh_required);return;}
    submitting=true;
    let result;
    try{result=await api(path,'POST',{operation_id:reset.operation_id});}
    finally{submitting=false;}
    if(!stillCurrent())return;
    const text=labels[result.status]||labels.pending;
    const status=result.refresh==='failed'?'，额度刷新失败':result.refresh==='stale_identity'?'，账号登录身份已变化':'';
    modal('<h2>重置卡结果</h2><p role="status">'+esc(text+status)+'</p><div class="dialog-actions">'+
      (result.status==='pending'?button('account-reset-credit','继续核实','secondary',accountId):'')+
      button('close','完成','primary')+'</div>');
    await refresh(false);
   },{submitLabel:pending?'继续核实':'使用一张'});
  if(!pending){
   const formVersion=dialogVersion;
   setTimeout(()=>{
    if(!submitting&&admin&&authEpoch===epoch&&dialogVersion===formVersion&&dialogOpen())
     showUnavailable(resetCreditMessages.refresh_required);
   },Math.max(0,reset.expires_at-Date.now()+1));
  }
 }catch(error){if(current())$('#modal-content').innerHTML='<h2>重置卡</h2><p class="notice warn">'+esc(error.message)+'</p>';}
}
function companyAccountRows(accounts,matching=null){
 const groups=new Map();
 for(const account of accounts){
  const primary=account.company_canonical_id??account.id,group=groups.get(primary)||[];
  group.push(account);groups.set(primary,group);
 }
 // Filters select identities; their amounts and management target use every linked row.
 return [...groups].filter(([,group])=>!matching||group.some(account=>matching.has(account))).flatMap(([id,group])=>{
  const primary=group.find(account=>account.id===id);
  if(!primary)return [];
  if(group.length===1)return [primary];
  const pending=group.find(account=>account.reset_credit?.status==='pending');
  const row=pending&&pending.id!==primary.id?{...primary,pending_reset_account_id:pending.id,reset_credit:pending.reset_credit}:primary;
  const usage=group.map(account=>account.standard);
  if(usage.some(row=>!row))return [{...row,standard:null}];
  const sum=field=>usage.reduce((total,row)=>total+Number(row[field]||0),0);
  const costs=usage.filter(row=>row.total!=null);
  const total=costs.length?sum('total'):null;
  const estimates=usage.flatMap(row=>row.estimated?[row.estimated]:[]);
  const estimated=estimates.length?Object.fromEntries(['requests','low_exact','high_exact'].map(field=>
   [field,estimates.reduce((n,row)=>n+Number(row[field]),0)])):undefined;
  return [{...row,standard:{total,known:sum('known'),unmetered:sum('unmetered'),unpriced:sum('unpriced'),expired:sum('expired'),estimated}}];
 });
}
const poolAccountNameOrder=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
function comparePoolAccounts(a,b){
 const type=account=>!apiAccount(account)?0:externalApiAccount(account)&&!account.official_key?2:1;
 const status=account=>!account.enabled?2:account.route_block||!['ready','degraded'].includes(account.state)?1:0;
 return type(a)-type(b)||status(a)-status(b)||poolAccountNameOrder.compare(a.name,b.name)||a.id.localeCompare(b.id);
}
function poolListAccounts(){
 return state.accounts.filter(account=>visibleAccountProvider(account)&&(!companyOverview()||companyPoolRow(account)));
}
function packagePoolTable(){
 const google=accountPoolFilters.list==='google',keyList=accountPoolFilters.list==='keys',claude=accountPoolFilters.list==='claude';
 const grouped=groupedAccountPools(),subscription=!google&&!keyList&&!claude;
 const weightLabel=subscription?'实时负载':'生效权重';
 const pool=poolListAccounts(),accounts=pool.filter(account=>grouped?accountProvider(account)===(google?'gemini':claude?'claude':'openai'):google?account.kind==='gemini':account.kind==='codex'&&apiAccount(account)===keyList),matching=packageAccountRows(accounts);
 const rows=(companyOverview()?companyAccountRows(accounts,new Set(matching)):matching).sort(comparePoolAccounts);
 const totalPages=Math.max(1,Math.ceil(rows.length/accountPoolFilters.pageSize)),showPackage=!keyList&&!!state.capabilities?.accountPackages&&packagePolicyState().enabled&&accounts.some(account=>!apiAccount(account)&&account.auth_mode!=='platform');accountPoolFilters.page=Math.min(accountPoolFilters.page,totalPages);const page=accountPoolFilters.page,visible=rows.slice((page-1)*accountPoolFilters.pageSize,page*accountPoolFilters.pageSize);
 if(!keyList&&managementIdentity&&departmentView!=='global'&&accounts.length===0){
  const companyQuota=state.company_pool_policy?.company>0;
  const title=pool.length?(grouped?'本团队暂无该平台账号':google?'本团队暂无 Google 账号':'本团队暂无 OpenAI 订阅账号'):
    companyQuota?'当前额度由公司提供':'暂无团队账号';
  return `<div class="table-wrap account-pool-wrap"><table class="account-pool-table"><tbody><tr><td class="team-pool-empty"><strong>${title}</strong><p>如需使用团队自有账号，可在这里添加。</p></td></tr></tbody></table></div>`;
 }
 return `<div class="table-wrap account-pool-wrap"><table class="account-pool-table"><thead><tr><th>账户</th>${grouped?'<th>类型</th>':''}<th>状态</th>${showPackage?'<th>套餐</th>':''}${keyList?'':'<th>官方额度与重置</th><th>额外额度</th><th>重置卡</th>'}${subscription?'<th title="当前用于分配新会话的比例">实时负载</th><th title="手动设置生效时显示当前比例，自动模式下显示上次定时应用的比例">整体负载</th>':'<th>生效权重</th>'}<th>滚动7天参考USD</th><th>管理</th></tr></thead><tbody>${visible.map(account=>`<tr><td data-label="账户"><strong>${esc(account.name)}</strong>${!grouped||!apiAccount(account)&&account.subscription_monthly_usd!=null?`<small>${grouped?'':externalApiAccount(account)?'外部 API':esc(platformNames[account.kind]||account.kind)+' · '+(apiAccount(account)?'API Key':'订阅')}${!apiAccount(account)&&account.subscription_monthly_usd!=null?' '+referenceMoney(account.subscription_monthly_usd)+'/月':''}</small>`:''}</td>${grouped?'<td data-label="类型">'+accountTypeLabel(account)+'</td>':''}<td data-label="状态"><div class="account-status-line">${accountConnectionBadge(account)}${accountIssueBadge(account)}</div></td>${showPackage?`<td data-label="套餐">${esc(packageSelectionLabel(account))}</td>`:''}${keyList?'':`<td data-label="官方额度">${accountQuotaSummary(account)}</td><td data-label="额外额度">${accountEntitlementSummary(account,'credits')}</td><td data-label="重置卡">${accountEntitlementSummary(account,'reset')}</td>`}<td data-label="${weightLabel}">${esc(accountWeightSummary(account))}${globalDepartmentView()&&account.routing_weight?`<small>${esc(account.routing_weight.department_name||'团队归属待核对')} · 团队内权重</small>`:''}</td>${subscription?`<td data-label="整体负载">${apiAccount(account)?'—':accountAppliedWeight(account)}</td>`:''}<td data-label="参考USD">${referenceTotal(account.standard)}${coverageMarkup(account.standard)}</td><td data-label="管理"><div class="account-table-actions">${button('manage-account','管理','secondary',account.id)}</div></td></tr>`).join('')}</tbody></table></div>${!visible.length?empty(keyList?'没有符合条件的 API Key':'没有符合条件的账号'):''}<div class="pager">${button('account-pool-page','上一页','secondary',page-1,page<=1)}<span>第 ${page}／${totalPages} 页 · ${fmt(rows.length)} ${keyList?'个 Key':'个账户'}</span>${button('account-pool-page','下一页','secondary',page+1,page>=totalPages)}${pageSizeControl('accounts',accountPoolFilters.pageSize)}</div>`;
}
function groupedTypes(provider){
 if(provider==='gemini')return [['subscription','订阅']];
 return [['subscription','订阅'],['official','官方 Key'],['external_api','第三方 Key']];
}
function openGroupedAccountCreation(company){
 const panels=accountPoolTabs();
 const active=panels.find(([id])=>id===accountPoolFilters.list)??panels[0];
 if(!active)return;
 formModal(company?'添加公司公共账号':'添加账户','',
  `<label>平台<select name="provider_family" id="grouped-account-platform">${panels.map(([,label,id])=>`<option value="${esc(id)}">${esc(label)}</option>`).join('')}</select></label>
  <label>类型<select name="auth_mode" id="grouped-account-type"></select></label>
  <label>名称<input name="name" required maxlength="60"></label>
  <label id="grouped-account-price">订阅月费（USD）<input name="subscription_monthly_usd" type="number" min="0.01" step="0.01"></label>
  <fieldset id="grouped-api-fields">${externalUrlControl()}${company?'':apiUsageScopeControl()}<label>API Key<input name="api_key" id="grouped-account-key" type="password" autocomplete="new-password" maxlength="4096"></label></fieldset>`,
  async(form,current)=>{
   const provider=form.get('provider_family'),type=form.get('auth_mode'),name=form.get('name');
   if(!panels.some(([, ,id])=>id===provider)||!groupedTypes(provider).some(([id])=>id===type))throw Error('请选择可用的平台和账号类型');
   let path=company?'/api/admin/company-pool/accounts':'/api/admin/accounts',body;
   if(provider==='gemini'&&type==='subscription'){
    if(!company)path='/api/admin/platform/accounts';
    body=company?{name,kind:'gemini'}:{name,provider:'gemini'};
   }else if(type==='subscription'){
    body={name,kind:provider==='claude'?'claude':'codex',auth_mode:'subscription'};
    if(provider==='openai'&&form.get('subscription_monthly_usd'))body.subscription_monthly_usd=Number(form.get('subscription_monthly_usd'));
   }else{
    const mode=type==='official'?(provider==='claude'?'claude_api':'openai_api'):'external_api';
    body={name,kind:'codex',auth_mode:mode,provider_family:provider,api_key:form.get('api_key')};
    if(!company)Object.assign(body,apiUsageScopeFields(form));
    if(type==='external_api')Object.assign(body,{base_url:form.get('base_url'),external_protocol:form.get('external_protocol')});
   }
   await api(path,'POST',body);
   if(current()){close();await refresh(false);}
  });
 const platform=$('#grouped-account-platform'),type=$('#grouped-account-type');
 platform.value=active[2];
 const showType=()=>{
  const api=type.value!=='subscription',fields=$('#grouped-api-fields'),price=$('#grouped-account-price');
  fields.hidden=!api;fields.disabled=!api;$('#grouped-account-key').required=api;
  price.hidden=api||platform.value!=='openai';price.querySelector('input').disabled=price.hidden;
  syncExternalUrl(type.value);
 };
 const selectPlatform=()=>{
  type.innerHTML=groupedTypes(platform.value).map(([id,label])=>`<option value="${id}">${label}</option>`).join('');
  type.value='subscription';selectProviderProtocol(platform.value);
  showType();
 };
 platform.onchange=selectPlatform;type.onchange=showType;selectPlatform();
}
function openCompanyPoolCreation(){
 if(!companyPoolAvailable())return;
 if(groupedAccountPools())return openGroupedAccountCreation(true);
 formModal('添加公司公共账号','',`<label>名称<input name="name" required maxlength="60"></label>
   <label>接入方式<select name="auth_mode" id="company-account-mode">${platformEnabled('openai')?'<option value="subscription">Codex 订阅</option><option value="openai_api">官方 API Key</option>'+externalApiOption():''}${platformEnabled('gemini')&&state.capabilities?.geminiSubscription?'<option value="gemini">Gemini 订阅</option>':''}</select></label>
   <label id="company-price-field">Codex 订阅月费（USD）<input id="company-monthly-price" name="subscription_monthly_usd" type="number" min="0.01" step="0.01" placeholder="例如 200"></label>
   <label id="company-account-url-field" hidden>服务地址（Base URL）<input id="company-external-api-url" type="url" name="base_url" placeholder="https://service.example/v1"></label>
   <label id="company-account-key-field" hidden>API Key<input name="api_key" type="password" autocomplete="new-password" maxlength="4096"></label>`,
   async(form,current)=>{
    const mode=form.get('auth_mode'),payload={name:form.get('name'),kind:mode==='gemini'?'gemini':'codex'};
    if(mode!=='gemini')payload.auth_mode=mode;
    if(mode==='subscription'&&form.get('subscription_monthly_usd'))payload.subscription_monthly_usd=Number(form.get('subscription_monthly_usd'));
    if(mode==='openai_api'||mode==='external_api')payload.api_key=form.get('api_key');
    if(mode==='external_api')payload.base_url=form.get('base_url');
    await api('/api/admin/company-pool/accounts','POST',payload);
    if(current()){close();await refresh(false);}
   });
 const select=$('#company-account-mode'),field=$('#company-account-key-field'),key=field.querySelector('input');
 if(accountPoolFilters.list==='google')select.value='gemini';
 if(accountPoolFilters.list==='keys')select.value='openai_api';
 const urlField=$('#company-account-url-field'),url=$('#company-external-api-url');
 select.onchange=()=>{const price=$('#company-price-field');price.hidden=select.value!=='subscription';$('#company-monthly-price').disabled=price.hidden;const external=select.value==='external_api',apiKey=external||select.value==='openai_api';field.hidden=!apiKey;key.required=apiKey;key.disabled=!apiKey;urlField.hidden=!external;url.required=external;url.disabled=!external;};
 select.onchange();
}
async function openPoolPolicyEditor(id,{fromList=false,row}={}){
 if(fromList&&(!companyManagement()||!row?.company_pool_configurable))return;
 const path='/api/admin/departments/'+encodeURIComponent(id)+'/pool-policy';
  modal('<h2>额度来源</h2><p class="hint">正在读取部门比例…</p>');
  const epoch=authEpoch,view=dialogVersion,current=()=>admin&&authEpoch===epoch&&view===dialogVersion&&dialogOpen();
  try{
   const policy=await api(path);
   if(!current())return;
   const counts=policy.availability;
   formModal(fromList?esc(row.name)+' · 普通请求池占比':'普通请求池占比','',
    `<label>公司池（%）<input name="company" type="number" min="0" max="100" step="1" required value="${policy.company}"></label>
    <label>团队池（%）<input name="department" type="number" min="0" max="100" step="1" required value="${policy.department}"></label>
    <p class="hint">此比例同时适用 OpenAI 和 Google。OpenAI 可用账号（公司 / 团队） ${fmt(counts.company.ready)} / ${fmt(counts.department.ready)}${counts.google?` · Google ${fmt(counts.google.company.ready)} / ${fmt(counts.google.department.ready)}`:''}</p>
`,
    async(form,active)=>{
     const company=Number(form.get('company')),department=Number(form.get('department'));
     if(company+department!==100)throw Error('公司池与部门池的比例需合计为100%');
     await api(path,'PATCH',{company,department,expected_version:policy.version});
     if(active()){close();toast('额度来源已保存');if(fromList)await loadDepartmentPage();else await refresh();}
    },{headerActions:fromList&&companyPoolAvailable()?button('department-pool-rollout','切换检查','secondary'):''});
  }catch(error){if(current())$('#modal-content').innerHTML='<h2>额度来源</h2><p class="notice warn">'+esc(error.message)+'</p>';}
  return;
}
async function openDepartmentPoolAccountImpact(account,{remove=false}={}){
 const action=remove?'移除':'停用',confirm=remove?'confirm-remove-account':'confirm-disable-account';
 modal(`<h2>${action} ${esc(account.name)}？</h2><p role="status">正在读取额度来源…</p>`);
 const epoch=authEpoch,view=dialogVersion,department=departmentView;
 const current=()=>admin&&epoch===authEpoch&&view===dialogVersion&&department===departmentView&&dialogOpen();
 try{
  const impact=await api('/api/admin/accounts/'+encodeURIComponent(account.id)+'/removal-preview');
  if(!current())return;
  const after=impact.availability_after,company=impact.company>0&&after?.company?.ready>0;
  const local=impact.department>0&&after?.department?.ready>0;
  const route=company&&local?'两个获准池仍有候选账号。':
    company?'后续请求可以使用公司池中的合格账号。':
    local?'后续请求仍可使用部门池中的合格账号。':
    impact.company===0?'目前只授权部门池，操作后暂无可用来源。请先调整池占比，或补充团队账号。':
    '操作后暂无可用的授权来源。';
  modal(`<h2>${action} ${esc(account.name)}？</h2>
   ${impact.configured?`<p>当前公司池 ${fmt(impact.company)}% · 部门池 ${fmt(impact.department)}%</p><p>${esc(route)}</p>`:''}
   <p class="hint">${remove?'历史用量保留。有请求正在处理时暂不能移除。':'执行中的请求继续完成。可重放的后续 Responses 请求按当前授权重新选路。'}</p>
   <div class="dialog-actions">${button('close','取消','secondary')}${button(confirm,'确认'+action,'primary',account.id)}</div>`);
 }catch(error){if(current())$('#modal-content').innerHTML=`<h2>${action} ${esc(account.name)}</h2><p class="notice warn">${esc(error.message)}</p>`;}
}
async function openFileRoutingSettings(){
 if(!companyPoolAvailable()||!state?.capabilities?.externalApi)return;
 const path='/api/admin/company-pool/file-routing',epoch=authEpoch,config=await api(path);
 if(epoch!==authEpoch||!companyOverview())return;
 const rows=config.accounts,types=config.file_type_options;
 const reserveFor=row=>config.account_reserves[row.id]??(row.reserve_ids??[row.id]).map(id=>config.account_reserves[id]).find(value=>value!=null)??'';
 const fields=`<label>会话保护<select name="protect_files"><option value="true" ${config.protect_files!==false?'selected':''}>开启</option><option value="false" ${config.protect_files===false?'selected':''}>关闭</option></select></label>
 <fieldset id="file-protection-options" ${config.protect_files===false?'hidden disabled':''}>
 <label>默认预留比例（%）<input type="number" name="reserve_percent" min="0" max="100" step="any" value="${esc(config.reserve_percent)}" required></label>

 <fieldset><legend>保护的文件类型</legend>${types.map(({id:key,label,extensions})=>`<label><input type="checkbox" name="file_types" value="${key}" ${config.file_types.includes(key)?'checked':''}>${esc(label)} <small>${esc(extensions.join("、"))}</small></label>`).join('')}</fieldset>
 <fieldset><legend>公司订阅账号预留（%）</legend><p class="muted">留空使用默认比例。普通会话用到预留线后，剩余额度优先留给受保护会话。</p>${rows.map(row=>`<label>${esc(row.name)}${row.enabled?"":"（已停用）"}<input name="reserve_${esc(row.id)}" type="number" min="0" max="100" step="any" placeholder="默认 ${esc(config.reserve_percent)}%" value="${esc(reserveFor(row))}"></label>`).join('')||'<p>公司池暂无订阅账号，添加后可在这里设置预留比例。</p>'}</fieldset></fieldset>`;
 formModal('会话分流','',fields,async(form,current)=>{
   const protect=form.get('protect_files')==='true';
   const account_reserves={...config.account_reserves};
   if(protect)for(const row of rows){const val=form.get('reserve_'+row.id);for(const id of row.reserve_ids??[row.id]){if(val==='')delete account_reserves[id];else account_reserves[id]=Number(val);}}
   await api(path,'PATCH',{version:config.version,protect_files:protect,file_types:protect?form.getAll('file_types'):config.file_types,reserve_percent:protect?Number(form.get('reserve_percent')):config.reserve_percent,account_reserves});
   if(current()){close();toast('分流配置已生效');}
 });
 const toggle=$('#dialog-form [name="protect_files"]'),options=$('#file-protection-options');
 toggle.onchange=()=>{options.hidden=options.disabled=toggle.value!=='true';};
}
function accountPoolActions(){
 const company=companyOverview(),google=accountPoolFilters.list==='google';
 if(company&&!companyPoolAvailable()||google&&!state?.capabilities?.geminiSubscription)return '';
 const pool=!company&&state?.capabilities?.companyPool&&state.company_pool_policy
  ?button('department-own-pool-edit','池占比','secondary',departmentView):'';
 const balance=google?'gemini-pool-weights':accountPoolFilters.list==='claude'?'pool-key-settings':company?'company-pool-weights':'account-pool-settings';

 return `<div class="actions account-pool-toolbar">${pool}${button(balance,'负载均衡','secondary')}${company&&!google&&state.capabilities?.externalApi?button('file-routing-settings','会话分流','secondary'):''}${button(company?'company-pool-add':'create-account','＋ 添加账户','primary')}</div>`;
}
function openPoolKeySettings(){
 if(!admin||!groupedAccountPools()||!platformEnabled('claude')||accountPoolFilters.list!=='claude')return;
 const company=companyPoolAvailable();
 if(companyOverview()&&!company)return;
 if(globalDepartmentView()&&!company)return chooseBusinessDepartment();
 modal(`<h2>${company?'公司公共池':'部门池'}负载均衡</h2><p class="hint">本池各平台共用 API Key 开关，额度按 Key 单独设置。</p>${poolKeyControls()}`);
 return bindPoolKeyControls(company);
}
async function openGeminiPoolWeights(){
 if(!state?.capabilities?.geminiSubscription)return;
 if(globalDepartmentView()&&!companyPoolAvailable())return chooseBusinessDepartment();
 const endpoint=companyPoolAvailable()?'/api/admin/company-pool/platform/gemini/weights':'/api/admin/platform/gemini/weights';
 modal('<h2>Google · 负载均衡</h2><p role="status">正在读取账号与权重…</p>');
 const epoch=authEpoch,dialog=dialogVersion,navigation=navigationVersion;
 const current=()=>admin&&epoch===authEpoch&&dialog===dialogVersion&&navigation===navigationVersion&&dialogOpen();
 try{
  const data=await api(endpoint);
  if(!current())return;
  const modes=[['auto','自动'],['manual','手动']],groups=[['gemini','Gemini'],['claude_gpt','Claude / GPT']];
  const accountsByGroup=Object.fromEntries(groups.map(([group])=>[
    group,data.accounts.filter(account=>account.supported_by_group?.[group]!==false)
  ]));
  const accountsFor=group=>accountsByGroup[group];
  const defaultWeight=(count,index)=>{
   const share=Math.floor(10000/count);
   return (share+Number(index<10000-share*count))/100;
  };
  const fields=`<label>分配方式<select name="mode">${modes.map(([id,label])=>`<option value="${id}" ${data.mode===id?'selected':''}>${label}</option>`).join('')}</select></label>
   ${groups.map(([group,label])=>`<fieldset><legend>${label}</legend>
    ${accountsFor(group).map((account,index)=>`<label>${esc(account.name)} · 生效 ${esc(weightPercent(account.effective_by_group?.[group]??account.effective))}
     <input name="weight:${group}:${esc(account.id)}" type="number" min="0" max="100" step="0.01"
      value="${esc(account.configured_by_group?.[group]??account.configured??defaultWeight(accountsFor(group).length,index))}"></label>`).join('')}
   ${accountsFor(group).length?'':'<p class="hint">暂无支持此额度组的账号</p>'}</fieldset>`).join('')}
   <p class="hint">每组手动权重合计为 100%。某组耗尽或账号满载时，分流到同组可用账号。</p>`;
  formModal('Google · 负载均衡','',fields,async (form,active)=>{
   const mode=form.get('mode');
   const payload={mode,expected_version:data.version};
   if(mode==='manual')payload.weights_by_group=Object.fromEntries(groups.map(([group])=>[
    group,Object.fromEntries(accountsFor(group).map(account=>[account.id,Number(form.get('weight:'+group+':'+account.id))]))
   ]));
   await api(endpoint,'PATCH',payload);
   if(active()){close();await refresh();toast('Google 账号权重已保存');}
  });
 }catch(error){if(current())$('#modal-content').innerHTML=`<h2>Google · 负载均衡</h2><p class="inline-error">${esc(error.message)}</p>`;}
}
function transferTimeList(times){
 return times.map(time=>`<button type="button" class="secondary transfer-time-chip" data-remove-transfer-time="${esc(time)}" aria-label="移除 ${esc(time)}">${esc(time)} <span aria-hidden="true">×</span></button>`).join('');
}
function transferTimeFields(times){
 const options=count=>Array.from({length:count},(_,value)=>String(value).padStart(2,'0')).map(time=>`<option>${time}</option>`).join('');
 return `<fieldset id="transfer-time-picker" class="transfer-time-picker"><legend>每天执行时点（北京时间）</legend>
  <input id="balancing-transfer-times" name="times" type="hidden" value="${esc(times.join('，'))}">
  <div id="transfer-time-list" class="transfer-time-list" aria-label="已选时点">${transferTimeList(times)}</div>
  <div class="transfer-time-controls"><label>小时<select id="transfer-time-hour">${options(24)}</select></label>
  <label>分钟<select id="transfer-time-minute">${options(60)}</select></label>
  <button type="button" id="transfer-time-add" class="secondary">＋ 添加时点</button></div>
  <p id="transfer-time-feedback" class="inline-error" role="status"></p></fieldset>`;
}
function transferTimes(value){return String(value||'').split(/[,，]/).map(time=>time.trim()).filter(Boolean);}
function checkedTransferTimes(value){
 const times=transferTimes(value);
 if(!times.length)throw Error('请至少保留一个执行时点');
 return times;
}
function bindTransferTimePicker(){
 const picker=$('#transfer-time-picker'),input=$('#balancing-transfer-times'),list=$('#transfer-time-list'),feedback=$('#transfer-time-feedback');
 const paint=times=>{input.value=times.join('，');list.innerHTML=transferTimeList(times);feedback.textContent='';};
 $('#transfer-time-add').onclick=()=>{
  if(picker.disabled)return;
  const time=$('#transfer-time-hour').value+':'+$('#transfer-time-minute').value,times=transferTimes(input.value);
  if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))return;
  if(times.includes(time)){feedback.textContent='已添加 '+time;return;}
  paint([...times,time].sort());
 };
 list.onclick=event=>{
  if(picker.disabled)return;
  const time=event.target.closest('[data-remove-transfer-time]')?.dataset.removeTransferTime;
  if(time)paint(transferTimes(input.value).filter(value=>value!==time));
 };
 return {picker,paint};
}
function bindBalancingForm(settings,transfers,weightedReadOnly,base='/api/admin/balancing'){
 const epoch=authEpoch,view=dialogVersion,current=()=>admin&&authEpoch===epoch&&dialogVersion===view&&dialogOpen(),form=$('#dialog-form'),preview=$('#dialog-form [data-action="balancing-preview"]'),times=$('#balancing-transfer-times');
 let savedTimes=transfers?.times||[],scheduleVersion=transfers?.version,busy=false,mainSaving=false;
 if(preview)preview.onclick=event=>{if(!current())return;const draft=new FormData(form),dirty=(!weightedReadOnly&&(draft.get('weighted')==='true')!==!!settings.weighted)||(draft.get('failover')==='true')!==!!settings.failover||(draft.get('nightly')==='true')!==!!settings.nightly||Number(draft.get('quietMinutes'))!==Number(settings.quietMinutes)||transfers&&JSON.stringify(transferTimes(times.value))!==JSON.stringify(savedTimes);if(dirty||busy||mainSaving){event.preventDefault();event.stopPropagation();toast('请先保存修改，再预览生效配置');}};
 if(!transfers)return;const {picker,paint}=bindTransferTimePicker(),save=$('#balancing-transfer-save'),status=$('#balancing-transfer-status'),submit=form.onsubmit;
 form.onsubmit=async event=>{if(!current())return;if(busy||mainSaving||JSON.stringify(transferTimes(times.value))!==JSON.stringify(savedTimes)){event.preventDefault();status.textContent=busy||mainSaving?'正在保存，请稍后':'请先保存时点修改，再保存负载设置';return;}mainSaving=true;
  const controls=Array.from(form.querySelectorAll?.('input,select,textarea')||[]).map(field=>[field,field.disabled]);
  // The original handler captures FormData synchronously, before fields become disabled.
  try{const pending=submit(event);for(const [field] of controls)field.disabled=true;picker.disabled=true;if(save)save.disabled=true;if(preview)preview.disabled=true;return await pending;}
  finally{mainSaving=false;if(current()){for(const [field,disabled] of controls)field.disabled=disabled;picker.disabled=false;if(save)save.disabled=false;if(preview)preview.disabled=false;}}
 };
 if(!save)return;
 save.onclick=async()=>{if(busy||mainSaving||!current())return;busy=true;save.disabled=true;picker.disabled=true;status.className='hint';status.textContent='正在保存…';try{const result=await api(base+'/schedule','PATCH',{times:checkedTransferTimes(times.value),expected_version:scheduleVersion});if(!current())return;if(!Number.isSafeInteger(result.version)||!Array.isArray(result.times))throw Error('时点保存结果无效，请重新读取');scheduleVersion=result.version;savedTimes=result.times;paint(result.times);$('#balancing-transfer-title').textContent='执行时点：'+result.times.join('、');status.textContent='时点已保存';const refreshed=await refresh(false);if(!current())return;if(!refreshed)status.textContent='时点已保存，状态刷新失败';}catch(error){if(current()){status.className='inline-error';status.textContent=error.message;}}finally{busy=false;if(current()){save.disabled=false;picker.disabled=false;}}};
}
function accountAllocationTabs(active){
 return `<div class="account-allocation-tabs" role="group" aria-label="负载均衡">${button('routing-weights','订阅权重',active==='weights'?'primary':'secondary')}${button('balancing-settings','均衡规则',active==='balancing'?'primary':'secondary')}${button('routing-explanation','调度依据','text-button')}</div>`;}
function openAccountPoolSettings(){return openSubscriptionWeights();}
async function readAccountConfiguration(retryAction){
 if(!state?.capabilities?.accountListMetadata)return state;
 modal('<h2>负载均衡</h2><p role="status">正在读取当前配置…</p>');const epoch=authEpoch,version=dialogVersion,navigation=navigationVersion;
 const current=()=>admin&&epoch===authEpoch&&version===dialogVersion&&navigation===navigationVersion&&dialogOpen();
 try{const data=await api('/api/admin/state?view=accounts&people=none');if(!current())return null;
  if(!data.balancing?.settings||!data.balancing?.transfers||!data.balancing?.strategy)throw Error('未取得当前团队的完整配置');return data;
 }catch(error){if(current())modal(`<h2>负载均衡</h2><p class="inline-error">${esc(error.message)}</p>${button(retryAction,'重新读取','primary')}`);return null;}
}
async function openSubscriptionWeights({companyPool=false}={}){
 const base=companyPool?'/api/admin/company-pool/balancing':'/api/admin/balancing';
 const title=companyPool?'公司公共池负载均衡':'负载均衡';
 const action=companyPool?'company-pool-weights':'routing-weights';
 if(companyPool&&!companyPoolAvailable())return;
 if(!companyPool&&globalDepartmentView())return chooseBusinessDepartment();
 let weightState=state;
 if(companyPool||managementIdentity||weightState?.capabilities?.accountListMetadata||!weightState?.balancing?.weights){
  modal(`<h2>${title}</h2><p role="status">正在读取账号与权重…</p>`);
  const epoch=authEpoch,version=dialogVersion,navigation=navigationVersion;
  const current=()=>admin&&authEpoch===epoch&&dialogVersion===version&&navigationVersion===navigation&&
    dialogOpen()&&(!companyPool||companyPoolAvailable());
  try{
   const data=await api(companyPool?base+'/explanation':'/api/admin/state?view=accounts&people=none');
   if(!current())return;
   if(companyPool){
    if(typeof data.nightly!=='boolean'||!Array.isArray(data.transfers?.times)||!Array.isArray(data.accounts)||!data.configuration||(data.manualExpiresAt!==null&&!Number.isSafeInteger(data.manualExpiresAt)))
      throw Error('未取得公司公共池的权重配置');
    weightState={accounts:data.accounts.filter(row=>!row.manualApi).map(row=>({...row,kind:'codex'})),
      balancing:{weights:data}};
   }else{
    if(!Array.isArray(data.accounts)||!Array.isArray(data.balancing?.weights?.accounts)||!data.balancing.weights.configuration)
      throw Error('未取得当前团队的权重配置');
    weightState=data;
   }
  }catch(error){
   if(current())modal(`<h2>${title}</h2><p class="inline-error">${esc(error.message)}</p>${button(action,companyPool?'重新读取公共池权重':'重新读取当前团队权重','primary')}`);
   return;
  }
 }
 const w=weightState.balancing.weights;
 // 公司公共池可能同时返回同一登录身份的迁移别名。权重表单按账号 ID
 // 唯一化，避免生成重复 name 的 input，导致 FormData 取到错误值或服务端拒绝保存。
 const accounts=[...new Map(weightState.accounts
   .filter(a=>a&&typeof a.id==='string'&&a.id&&a.kind==='codex'&&!apiAccount(a))
   .map(a=>[a.id,a])).values()];
 const headerActions=companyPool?'':accountAllocationTabs('weights');
 if(!accounts.length&&!companyPool){
  modal(`<h2>${title}</h2>${headerActions}<p class="hint">暂无 Codex 订阅账号</p>${poolKeyControls()}`);
  return bindPoolKeyControls(false);
 }
 const cfg=w.configuration;
 const seeds=accounts.map(a=>({a,automatic:w.accounts.find(row=>row.id===a.id)?.automatic}));
 for(const seed of seeds)seed.value=cfg.mode==='manual'?cfg.weights[seed.a.id]||0:seed.automatic;
 if(cfg.mode!=='manual'){
  const sum=seeds.reduce((n,x)=>n+(x.value||0),0);
  const candidates=sum>0?seeds.filter(seed=>seed.value>0):companyPool?[]:seeds;
  for(const seed of seeds)seed.value=0;
  let left=10000;
  candidates.forEach((seed,index)=>{
   const share=sum>0?seed.automatic/sum:1/candidates.length;
   const bp=index===candidates.length-1?left:Math.min(left,Math.round(share*10000));
   seed.value=bp/100;left-=bp;
  });
 }
 if(companyPool)return companyLoadBalanceForm(w,seeds);
 const caption=managementIdentity?'当前团队：'+esc(departmentViewName||departmentView):'';
 const activationHint=!weightState.balancing.settings.weighted&&!packagePolicyState().enabled
   ?'<p class="hint">新权重尚未开启。请在负载均衡中开启，使临时设置生效。</p>':'';
 const deadline=cfg.mode==='manual'&&cfg.expires?'下次定时调整：'+date(cfg.expires):'定时调整关闭时，手动比例持续保留';
 formModal(title,caption,
  `<h3>Codex 账号池权重</h3><p class="hint">权重合计须为100%，保持至下次定时调整。</p>${activationHint}
   ${seeds.map(({a,automatic,value})=>`<label>${esc(a.name)}（系统 ${esc(weightPercent(automatic))}）<input name="weight_${esc(a.id)}" type="number" min="0" max="100" step="0.01" value="${value}" required></label>`).join('')}
   <p class="hint">${esc(deadline)}</p><button type="button" class="secondary" data-action="routing-auto" data-weight-version="${cfg.version}">恢复自动</button>${poolKeyControls()}`,
  async (f,formCurrent)=>{
   const weights=Object.fromEntries(accounts.map(a=>[a.id,Number(f.get('weight_'+a.id))]));
   await api(base+'/weights','PATCH',{mode:'manual',weights,expected_version:cfg.version});
   if(!formCurrent())return;
   close();await refresh();toast('临时权重已保存');
  },{headerActions});
 return bindPoolKeyControls(false);
}
function companyLoadBalanceForm(config,seeds){
 const {nightly,transfers,configuration}=config;
 let saving=false;
 const manual=seeds.map(({a,value})=>`<label>${esc(a.name)}（%）<input name="weight_${esc(a.id)}" type="number" min="0" max="100" step="0.01" value="${value}" required></label>`).join('');
 formModal('公司公共池负载均衡','',`<label>定时自动调整<select id="company-balance-mode" name="nightly"><option value="true" ${nightly?'selected':''}>开启</option><option value="false" ${nightly?'':'selected'}>关闭</option></select></label>
 <details id="company-balance-schedule" class="balancing-transfer-editor" ${nightly?'':'hidden'}><summary id="balancing-transfer-title">执行时点：${esc(transfers.times.join('、'))}</summary>${transferTimeFields(transfers.times)}<p class="hint">${config.manualExpiresAt?'下一时点：'+beijingDate(config.manualExpiresAt):''}</p></details>
 <fieldset id="company-manual-weights" ${nightly?'hidden disabled':''}><legend>手动权重</legend>${manual?manual+'<p class="hint">各账号权重合计须为 100%。</p>':'暂无 Codex 订阅账号'}</fieldset>${poolKeyControls()}`,async(f,current)=>{
  const enabled=f.get('nightly')==='true',payload={nightly:enabled};
  if(enabled){
   const times=checkedTransferTimes($('#balancing-transfer-times').value);
   if(JSON.stringify(times)!==JSON.stringify(transfers.times))payload.schedule={times,expected_version:transfers.version};
   if(configuration.mode==='manual')payload.weightEdit={mode:'auto',expected_version:configuration.version};
  }else if(seeds.length){
   const weights=Object.fromEntries(seeds.map(({a})=>[a.id,Number(f.get('weight_'+a.id))]));
   if(Math.abs(Object.values(weights).reduce((sum,n)=>sum+n,0)-100)>1e-8)throw Error('各账号权重合计须为 100%');
   payload.weightEdit={mode:'manual',weights,expected_version:configuration.version};
  }
  if(saving)return;
  saving=true;
  try{
   await api('/api/admin/company-pool/balancing','PATCH',payload);
   if(current()){close();await refresh();toast('负载均衡已保存');}
  }finally{saving=false;}
 });
 const mode=$('#company-balance-mode'),schedule=$('#company-balance-schedule'),weights=$('#company-manual-weights');
 const {picker}=bindTransferTimePicker();
 function showMode(enabled){schedule.hidden=!enabled;picker.disabled=!enabled;weights.hidden=enabled;weights.disabled=enabled;}
 showMode(nightly);mode.onchange=()=>showMode(mode.value==='true');
 return bindPoolKeyControls(true);
}
function poolKeyControls(){
 return '<section id="pool-key-controls" class="pool-key-settings"><p role="status">正在读取 API Key 设置…</p></section>';
}
async function bindPoolKeyControls(company,{open=false}={}){
 const host=$('#pool-key-controls'),version=dialogVersion,epoch=authEpoch,navigation=navigationVersion;
 const current=()=>dialogOpen()&&version===dialogVersion&&epoch===authEpoch&&navigation===navigationVersion;
 const path=(company?'/api/admin/company-pool':'/api/admin')+'/balancing/api-keys';
 try{
  const {configuration,accounts,budgets_available}=await api(path);
  if(!current())return;
  if(typeof configuration?.enabled!=='boolean')throw Error('无法读取 API Key 开关');
  const budgets=budgets_available&&accounts.length;
  const rows=budgets?accounts.map((account,i)=>`<tr><td>${esc(account.name)}</td>
    <td><input id="pool-key-limit-${i}" type="number" min="0.01" step="0.01" value="${esc(account.limit_usd??'')}" aria-label="${esc(account.name)} USD 上限" placeholder="不限"></td>
    <td>$${esc(decimal(account.spent_usd))}${Number(account.reserved_usd)>0?`<small>待结算 $${esc(decimal(account.reserved_usd))}</small>`:''}</td>
    <td><label class="check-row"><input type="checkbox" id="pool-key-reset-${i}">重置用量</label></td></tr>`).join(''):'';
  host.innerHTML=`<label class="pool-key-switch">启用本池 API Key<input type="checkbox" role="switch" id="pool-key-enabled" ${configuration.enabled?'checked':''}></label>
    <p class="hint">可用 Key 自动均分新会话。开关对新受理的请求生效，已排队的请求仍可能使用原 Key。</p>
    ${budgets?`<details id="pool-key-budgets" class="balancing-transfer-editor" ${open?'open':''}><summary>每把 Key 的额度</summary>
    <fieldset id="pool-key-budget-fields" class="pool-key-budget-fields"><div class="table-wrap"><table>
    <thead><tr><th>Key</th><th>USD 上限</th><th>累计用量</th><th>用量操作</th></tr></thead><tbody>${rows}</tbody></table></div>
    <button type="button" class="secondary" id="pool-key-budget-save">保存 Key 额度</button></fieldset></details>`:''}`;
  const toggle=$('#pool-key-enabled'),fields=budgets?$('#pool-key-budget-fields'):null;
  const busy=value=>{toggle.disabled=value;if(fields)fields.disabled=value;};
  toggle.onchange=async()=>{
   busy(true);
   try{
    const next=await api(path,'PATCH',{enabled:toggle.checked,expected_version:configuration.version});
    if(current()){configuration.enabled=toggle.checked;configuration.version=next.version;toast('账号池 Key 开关已更新');}
   }catch(error){if(current()){toggle.checked=configuration.enabled;toast(error.message);}}
   finally{if(current())busy(false);}
  };
  if(fields)$('#pool-key-budget-save').onclick=async()=>{
   const reset=[],limits={};
   for(const [i,account] of accounts.entries()){
    const input=$('#pool-key-limit-'+i),resetRequested=$('#pool-key-reset-'+i).checked;
    if(!input.reportValidity())return;
    if(resetRequested)reset.push(account.id);
    if((input.value||null)!==(account.limit_usd??null)||resetRequested)limits[account.id]=input.value||null;
   }
   if(!Object.keys(limits).length)return;
   if(reset.length&&!window.confirm('重置所选 Key 的累计用量？待结算请求仍会扣除。'))return;
   busy(true);
   try{
    await api(path,'PATCH',{enabled:configuration.enabled,limits,reset,expected_version:configuration.version});
    if(current()){toast('Key 额度已保存');await bindPoolKeyControls(company,{open:true});}
   }catch(error){if(current())toast(error.message);}
   finally{if(current())busy(false);}
  };
 }catch(error){if(current())host.textContent='API Key 设置读取失败：'+error.message;}
}
function packagePoolSection(){const f=accountPoolFilters,tabs=accountPoolTabs();
 if(!tabs.length)return panel('账号池','<p>公司尚未启用接入平台。</p>');
 if(!tabs.some(([id])=>id===f.list)){f.list=tabs[0][0];f.page=1;f.package='';}
 const keyList=f.list==='keys';return `<div class="page-toolbar account-pool-controls"><div class="toolbar account-pool-filters"><input id="account-pool-search" value="${esc(f.q)}" maxlength="100" placeholder="搜索账户名称" aria-label="搜索账户名称">${!keyList&&state.capabilities?.accountPackages?`<select id="account-pool-package" aria-label="套餐"><option value="">全部套餐</option><option value="kind:unknown" ${f.package==='kind:unknown'?'selected':''}>未知／兼容容量待配</option>${(packageCatalog?.items||[]).map(item=>`<option value="template:${esc(item.id)}" ${f.package==='template:'+item.id?'selected':''}>${esc(item.definition.name)}</option>`).join('')}</select>`:''}<select id="account-pool-status" aria-label="账户状态">${[['','全部状态'],['enabled','已启用'],['disabled','已停用'],['ready','已连接'],['offline','未登录'],['degraded','待检查']].map(([value,label])=>`<option value="${value}" ${f.status===value?'selected':''}>${label}</option>`).join('')}</select>${keyList?'':`<select id="account-pool-quota" aria-label="官方额度">${[['','全部额度'],['known','已知且未耗尽'],['exhausted','已知耗尽'],['unknown','未知／待刷新']].map(([value,label])=>`<option value="${value}" ${f.quota===value?'selected':''}>${label}</option>`).join('')}</select>`}<label class="check-row"><input id="account-pool-issue" type="checkbox" ${f.issue?'checked':''}>仅异常</label></div>${accountPoolActions()}</div><section class="panel"><div class="panel-heading"><div class="actions record-tabs" aria-label="账号池分类">${tabs.map(([id,label])=>button('account-pool-list',label,id===f.list?'primary':'secondary',id)).join('')}</div></div><div id="account-pool-results">${loadingRegion(packagePoolTable(),pageRefreshing(),'正在读取账号状态…')}</div></section>`;}
function bindPackagePool(){if(tab!=='accounts'||!$('#account-pool-search'))return;const update=()=>{$('#account-pool-results').innerHTML=loadingRegion(packagePoolTable(),pageRefreshing(),'正在读取账号状态…');void loadExtraPool();};void loadExtraPool();$('#account-pool-search').oninput=event=>{accountPoolFilters.q=event.target.value;accountPoolFilters.page=1;update();};for(const field of ['package','status','quota']){const input=$('#account-pool-'+field);if(input)input.onchange=event=>{accountPoolFilters[field]=event.target.value;accountPoolFilters.page=1;update();};}$('#account-pool-issue').onchange=event=>{accountPoolFilters.issue=event.target.checked?'1':'';accountPoolFilters.page=1;update();};}
async function openPackageCatalog(){modal('<h2>'+(companyPackageManagement()?'公共池套餐模板':'套餐模板')+'</h2><div id="package-catalog-content">正在读取…</div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};packagePolicyView=view;try{const value=await api(packageCatalogPath(),'GET',undefined,'',view.controller.signal);if(packagePolicyView!==view||!packageCurrent(view))return;packageCatalog=value;$('#package-catalog-content').innerHTML=`<p class="hint">${companyPackageManagement()?'批量模板适用于公司池的订阅账号。':'编辑后先预览再应用；未选账号及未确认覆盖的个体配置保持不变。'}</p>${button('package-template-new','新增套餐模板','primary')}${value.items.map(item=>`<article class="recording-result"><h3>${esc(item.definition.name)} · v${item.latest_version}</h3><p>${esc(item.definition.platform)} · ${esc(item.definition.auth_modes.join('、'))} · ${fmt(item.accounts)} 个已选择账号</p>${packageDefinitionMarkup(item.definition)}${button('package-template-edit','编辑并预览新版本','secondary',item.id)}</article>`).join('')||empty('暂无套餐模板，请根据可信容量依据配置。')}`;}catch(error){if(packagePolicyView===view&&packageCurrent(view))$('#package-catalog-content').textContent=error.message;}}
function packageDefinitionMarkup(definition){if(!definition)return '<p class="hint">未知套餐：先保存并登录核对，依据不足不参与新的跨套餐自动分配。</p>';return `<p><strong>${esc(definition.name)}</strong> · ${esc(definition.platform)}</p><p class="hint">适用模型：${esc(definition.models.join('、'))}；协议：${esc(definition.protocols.join('、'))}<br>比较组 ${esc(definition.comparison.group)} · 共同单位 ${esc(definition.comparison.unit)} · 规则 ${esc(definition.comparison.rule_id)} v${definition.comparison.rule_version}<br>来源：${esc(definition.source.reference)}${definition.source.confirmed?'（管理员已核实）':'（待核实）'}；生效 ${new Date(definition.effective_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}<br>官方识别规则：${esc(({exact:'精确档位',family:'仅系列，不推断档位',unknown:'未知'})[definition.official.granularity])} · ${esc(definition.official.ids.join('、')||'未提供官方标识')}</p>${definition.windows.map(window=>`<p class="hint">窗口 ${esc(window.id)} · ${packageNumber(window.minutes)} 分钟 · ${window.capacity===null?'仅使用可信官方绝对量':packageNumber(window.capacity)+' '+esc(window.unit)+'（调度估算）'}；1 ${esc(window.unit)} = ${packageNumber(definition.comparison.units[window.unit])} ${esc(definition.comparison.unit)}</p>`).join('')}`;}
async function openPackagePolicy(){modal('<h2>套餐策略与覆盖预览</h2><div id="package-policy-content">正在读取…</div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false,error:'',page:0};packagePolicyView=view;try{const [catalog,coverage]=await Promise.all([api('/api/admin/account-packages','GET',undefined,'',view.controller.signal),api('/api/admin/account-packages/coverage','GET',undefined,'',view.controller.signal)]);if(packagePolicyView!==view||!packageCurrent(view))return;if(catalog.policy.version!==coverage.strategy.package_policy.version)throw Error('策略版本在读取时变化，请重新读取覆盖预览');view.policy=catalog.policy;view.coverage=coverage;packageCatalog=catalog;renderPackagePolicy(view);}catch(error){if(packagePolicyView===view&&packageCurrent(view))$('#package-policy-content').innerHTML=`<p class="notice warn">${esc(error.message)}</p>${button('package-policy','重新读取覆盖预览','secondary')}`;}}
function renderPackagePolicy(view){if(packagePolicyView!==view||!packageCurrent(view)||!view.coverage)return;const c=view.coverage,counts=c.coverage,rows=c.accounts.slice(view.page*dialogPageSize('package-policy'),(view.page+1)*dialogPageSize('package-policy')),conflicts=c.accounts.filter(row=>row.package?.recognition?.status==='conflict').length;$('#package-policy-content').innerHTML=`<p>当前套餐策略：<strong>${view.policy.enabled?'已开启':'已关闭'}</strong> · v${view.policy.version}；平滑 ${view.policy.smoothing_hours} 小时。</p><p class="notice">以下是假定开启的只读覆盖预览，不代表已经修改。未知套餐 ${fmt(counts.unknown)}；旧账号兼容 ${fmt(counts.legacy)}；官方冲突 ${fmt(conflicts)}；可比较组 ${fmt(counts.comparable_groups)}。${counts.reason?esc(packageReason(counts.reason)):''}</p><p class="hint">启用后按已配置容量预算调度；关闭恢复原配置。</p><div class="table-wrap"><table><thead><tr><th>账号</th><th>容量状态／原因</th><th>假定开启自动参考</th><th>有效人工值</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${esc(row.name)}</td><td>${esc(packageReason(row.package?.reason||row.reason))}<small>${esc(packageRecognitionLabel(row.package?.recognition))}</small></td><td>${esc(weightPercent(row.automatic))}</td><td>${esc(weightPercent(row.effective))}${row.extraQuota?'<small>明确额外额度例外</small>':''}</td></tr>`).join('')}</tbody></table></div><div class="pager">${button('package-policy-page','上一页','secondary',view.page-1,view.page===0)}<span>第 ${view.page+1}／${Math.max(1,Math.ceil(c.accounts.length/dialogPageSize('package-policy')))} 页</span>${button('package-policy-page','下一页','secondary',view.page+1,(view.page+1)*dialogPageSize('package-policy')>=c.accounts.length)}${pageSizeControl('package-policy',dialogPageSize('package-policy'))}</div>${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}<form id="package-policy-form">${!view.policy.enabled?'<label class="check-row"><input name="confirm_coverage" type="checkbox" required>我已核对覆盖情况与缺口，确认启用</label>':''}<div class="dialog-actions"><button class="primary" type="submit" ${view.busy||view.conflicted?'disabled':''}>${view.policy.enabled?'关闭套餐策略，恢复原配置':'确认启用套餐容量策略'}</button>${button('package-policy','重新读取覆盖预览','secondary','',view.busy)}</div></form>`;$('#package-policy-form').onsubmit=async event=>{event.preventDefault();if(view.busy||view.conflicted||!packageCurrent(view))return;if(!view.policy.enabled&&new FormData(event.target).get('confirm_coverage')!=='on'){view.error='请明确核对覆盖预览后确认';renderPackagePolicy(view);return;}view.busy=true;renderPackagePolicy(view);try{await api('/api/admin/account-packages/policy','PATCH',{enabled:!view.policy.enabled,expected_version:view.policy.version},'',view.controller.signal);if(packagePolicyView!==view||!packageCurrent(view))return;close();await refresh();await loadPackageCatalog();toast('套餐策略已保存，以页面实际策略来源和权重为准');}catch(error){if(packagePolicyView===view&&packageCurrent(view)){view.error=error.message;if(error.status===409)view.conflicted=true;}}finally{view.busy=false;if(packagePolicyView===view&&packageCurrent(view))renderPackagePolicy(view);}};}
function packageDateValue(value){try{const date=new Date(value);return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().replace('Z','');}catch{return '';}}
function packageDraft(definition){return definition?{...definition,comparison:{...definition.comparison,units:{...definition.comparison.units}},official:{...definition.official},source:{...definition.source},windows:definition.windows.map(window=>({...window}))}:{name:'',platform:'codex',auth_modes:['subscription'],protocols:['responses'],models:['*'],comparison:{group:'',unit:'',rule_id:'',rule_version:1,units:{relative:1}},official:{ids:[],granularity:'unknown'},source:{kind:'administrator',reference:'',confirmed:false},effective_at:Date.now(),windows:[{id:'',minutes:'',capacity:'',unit:'relative'}]};}
const packageLines=value=>String(value??'').split(/[,，\n]/).map(text=>text.trim()).filter(Boolean);
function readPackageDraft(form){const unitNames=form.getAll('unit_name').map(value=>String(value).trim());if(new Set(unitNames).size!==unitNames.length)throw Error('来源单位不能重名，请核对后再继续');const units=Object.fromEntries(form.getAll('unit_name').map((unit,index)=>[String(unit).trim(),Number(form.getAll('unit_factor')[index])])),windows=form.getAll('window_id').map((id,index)=>({id:String(id).trim(),minutes:Number(form.getAll('window_minutes')[index]),capacity:form.getAll('window_capacity_mode')[index]==='official'?null:Number(form.getAll('window_capacity')[index]),unit:String(form.getAll('window_unit')[index]).trim()}));return {name:String(form.get('name')||'').trim(),platform:form.get('platform'),auth_modes:form.getAll('auth_modes'),protocols:packageLines(form.get('protocols')),models:packageLines(form.get('models')),comparison:{group:String(form.get('comparison_group')||'').trim(),unit:String(form.get('comparison_unit')||'').trim(),rule_id:String(form.get('rule_id')||'').trim(),rule_version:Number(form.get('rule_version')),units},official:{ids:packageLines(form.get('official_ids')),granularity:form.get('official_granularity')},source:{kind:form.get('source_kind'),reference:String(form.get('source_reference')||'').trim(),confirmed:form.get('source_confirmed')==='on'},effective_at:new Date(form.get('effective_at')).getTime(),windows};}
async function openPackageEditor(identifier=''){
 const selected=packageCatalog?.items.find(item=>item.id===identifier);if(identifier&&!selected)return toast('套餐模板已变化，请重新读取目录');modal('<h2>套餐容量与固定版本</h2><div id="package-editor-content"></div>',true);
 const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),id:identifier||'pkg-'+Date.now().toString(36)+'-'+(++packageSerial),version:selected?.latest_version??0,draft:packageDraft(selected?.definition),targets:new Set(packageEditorAccounts().filter(account=>account.package_selection?.template_id===identifier).map(account=>account.id)),overwrites:new Set(),targetPage:0,error:'',busy:false};packageEditorView=view;renderPackageEditor(view);
}
function packageTargetCompatible(account,definition){return !apiAccount(account)&&account.kind===definition.platform&&definition.auth_modes.includes(account.auth_mode);}
function renderPackageEditor(view){
 if(packageEditorView!==view||!packageCurrent(view))return;const d=view.draft,accounts=packageEditorAccounts(),targetRows=accounts.slice(view.targetPage*dialogPageSize('package-targets'),(view.targetPage+1)*dialogPageSize('package-targets')),platforms=companyPackageManagement()?['codex']:[...new Set(['codex',...(platformEnabled('gemini')&&state?.capabilities?.geminiSubscription?['gemini']:[]),d.platform].filter(x=>['codex','gemini'].includes(x)))];
 $('#package-editor-content').innerHTML=`<p class="hint">${view.version?'创建 v'+(view.version+1)+'，不会改写 v'+view.version:'创建首个固定版本'}。先保存完整预览，再确认应用；JSON不是配置入口，容量不从价格或名称推断。</p><form id="package-editor-form"><div class="package-form-grid"><label>套餐标识<input name="template_id" maxlength="80" pattern="[A-Za-z0-9-]+" required value="${esc(view.id)}" ${view.version?'readonly':''}></label><label>套餐名称<input name="name" maxlength="128" required value="${esc(d.name)}"></label><label>平台<select name="platform">${platforms.map(platform=>`<option value="${esc(platform)}" ${platform===d.platform?'selected':''}>${esc(platformNames[platform]||platform)}</option>`).join('')}</select></label><label>适用接入方式<select name="auth_modes" multiple required><option value="subscription" ${d.auth_modes.includes('subscription')?'selected':''}>订阅账号</option>${companyPackageManagement()?'':`<option value="platform" ${d.auth_modes.includes('platform')?'selected':''}>其他平台独立文本通道</option>`}</select></label><label>协议范围<input name="protocols" required value="${esc(d.protocols.join('，'))}" placeholder="例如 responses；多个用逗号分隔"></label><label>模型范围<input name="models" required value="${esc(d.models.join('，'))}" placeholder="精确模型名，或明确填 *"></label></div><p class="hint">请按真实上游能力配置协议与模型范围。</p><h3>共同容量与换算依据</h3><div class="package-form-grid"><label>可比较组<input name="comparison_group" required maxlength="128" value="${esc(d.comparison.group)}" placeholder="只有相同依据的容量可一起比较"></label><label>共同调度单位<input name="comparison_unit" required maxlength="128" value="${esc(d.comparison.unit)}" placeholder="不是价格或参考USD"></label><label>换算规则名称<input name="rule_id" required maxlength="128" value="${esc(d.comparison.rule_id)}"></label><label>规则版本<input name="rule_version" type="number" min="1" step="1" required value="${d.comparison.rule_version}"></label></div>${Object.entries(d.comparison.units).map(([unit,factor],index)=>`<div class="package-rule-row"><label>来源单位<input name="unit_name" required maxlength="128" value="${esc(unit)}"></label><label>1来源单位 = 共同单位数量<input name="unit_factor" type="number" min="0.000000000001" step="any" required value="${esc(factor)}"></label>${button('package-unit-remove','移除单位','text-button danger',index,view.busy||Object.keys(d.comparison.units).length<=1)}</div>`).join('')}${button('package-unit-add','添加来源单位换算','secondary','',view.busy)}<h3>额度窗口</h3><p class="hint">每个官方窗口均须有唯一对应规则。多窗口不会相加；只在单位可比较时由服务器取最紧预算。官方绝对量优先，人工容量标为调度估算。</p>${d.windows.map((window,index)=>`<section class="package-window-editor"><div class="package-form-grid"><label>窗口稳定标识<input name="window_id" required maxlength="128" value="${esc(window.id)}"></label><label>窗口时长（分钟）<input name="window_minutes" type="number" min="0.000001" max="5256000" step="any" required value="${esc(window.minutes)}"></label><label>容量来源<select name="window_capacity_mode"><option value="estimate" ${window.capacity!==null?'selected':''}>填写容量，作为调度估算</option><option value="official" ${window.capacity===null?'selected':''}>仅采用可信官方绝对量</option></select></label><label>窗口容量（仅估算模式）<input name="window_capacity" type="number" min="0.000000000001" step="any" value="${window.capacity===null?'':esc(window.capacity)}"></label><label>窗口来源单位<input name="window_unit" required maxlength="128" value="${esc(window.unit)}"></label></div>${button('package-window-remove','移除此窗口','text-button danger',index,view.busy||d.windows.length<=1)}</section>`).join('')}${button('package-window-add','添加额度窗口','secondary','',view.busy||d.windows.length>=32)}<h3>官方识别与容量来源</h3><div class="package-form-grid"><label>官方套餐标识<input name="official_ids" value="${esc(d.official.ids.join('，'))}" placeholder="多个逗号分隔；未知可留空"></label><label>官方识别精度<select name="official_granularity">${[['exact','能够精确识别档位'],['family','仅能识别系列，不能推断档位'],['unknown','官方档位未知']].map(([value,label])=>`<option value="${value}" ${value===d.official.granularity?'selected':''}>${label}</option>`).join('')}</select></label><label>容量依据来源<select name="source_kind"><option value="administrator" ${d.source.kind==='administrator'?'selected':''}>管理员核实</option><option value="official_document" ${d.source.kind==='official_document'?'selected':''}>官方资料</option></select></label><label>生效时间（浏览器本地时区）<input name="effective_at" type="datetime-local" step="0.001" required value="${packageDateValue(d.effective_at)}"></label></div><label>容量与换算依据<textarea name="source_reference" maxlength="2048" required>${esc(d.source.reference)}</textarea></label><label class="check-row"><input name="source_confirmed" type="checkbox" ${d.source.confirmed?'checked':''}>我已核实容量与换算依据（未确认会显示待核实，不编造权重）</label><h3>${companyPackageManagement()?'可批量应用的公司自有账号':'固定应用目标'}</h3><p class="hint">已选 ${fmt(view.targets.size)} 个账号；不选账号时只保存模板新版本。未纳入账号仍固定原版本。个体容量覆盖默认保留，只有逐账号明确勾选才覆盖。</p>${button('package-target-clear','清空目标','text-button','',view.busy)}<div class="package-target-list">${targetRows.map(account=>{const compatible=packageTargetCompatible(account,d),selected=view.targets.has(account.id);return `<div class="package-target-row"><label class="check-row"><input type="checkbox" data-action="package-target-toggle" data-id="${esc(account.id)}" ${selected?'checked':''} ${!compatible&&!selected?'disabled':''}>${esc(account.name)} · ${esc(packageSelectionLabel(account))}${!compatible?'（与当前新范围不匹配，请取消选择）':''}</label>${selected&&account.package_selection?.capacity_override?`<label class="check-row"><input type="checkbox" data-action="package-override-toggle" data-id="${esc(account.id)}" ${view.overwrites.has(account.id)?'checked':''}>明确覆盖此账号个体容量（否则保留）</label>`:''}</div>`;}).join('')}</div><div class="pager">${button('package-target-page','上一页','secondary',view.targetPage-1,view.busy||view.targetPage===0)}<span>账号第 ${view.targetPage+1}／${Math.max(1,Math.ceil(accounts.length/dialogPageSize('package-targets')))} 页</span>${button('package-target-page','下一页','secondary',view.targetPage+1,view.busy||(view.targetPage+1)*dialogPageSize('package-targets')>=accounts.length)}${pageSizeControl('package-targets',dialogPageSize('package-targets'))}</div><p id="package-editor-error" class="notice warn ${view.error?'':'hidden'}">${esc(view.error)}</p>${button('package-editor-read-version','核对当前模板版本（保留草稿）','secondary','',view.busy)}${view.latest?`<details><summary>服务器当前模板（草稿未覆盖）</summary>${packageDefinitionMarkup(view.latest)}</details>`:''}<div class="dialog-actions"><button class="primary" type="submit" ${view.busy?'disabled':''}>生成固定目标预览</button>${button('close','取消','secondary')}</div></form>`;
 if(view.busy)for(const input of document.querySelectorAll('#package-editor-form input,#package-editor-form textarea,#package-editor-form select'))input.disabled=true;
 for(const field of ['platform','auth_modes'])$('#package-editor-form [name="'+field+'"]').onchange=()=>{if(view.busy||packageEditorView!==view||!packageCurrent(view))return;try{capturePackageEditor(view);view.error='';renderPackageEditor(view);}catch(error){view.error=error.message;$('#package-editor-error').textContent=error.message;$('#package-editor-error').classList.remove('hidden');}};
 $('#package-editor-form').onsubmit=async event=>{event.preventDefault();if(view.busy||!packageCurrent(view))return;const form=new FormData(event.target);try{capturePackageEditor(view,form);}catch(error){view.error=error.message;$('#package-editor-error').textContent=error.message;$('#package-editor-error').classList.remove('hidden');return;}if(view.draft.windows.some(window=>window.capacity!==null&&!(window.capacity>0))){view.error='估算模式必须填写大于0的窗口容量；否则请明确选择仅官方绝对量';renderPackageEditor(view);return;}if(view.draft.windows.some(window=>!Object.hasOwn(view.draft.comparison.units,window.unit))){view.error='每个窗口的来源单位必须配置换算规则';renderPackageEditor(view);return;}if([...view.targets].some(id=>!packageTargetCompatible(packageEditorAccounts().find(account=>account.id===id)||{},view.draft))){view.error='已选目标与新套餐范围不匹配，请明确调整目标';renderPackageEditor(view);return;}view.busy=true;renderPackageEditor(view);try{const value=await api(packageCatalogPath()+'/preview','POST',{template_id:view.id,expected_version:view.version,definition:view.draft,account_ids:[...view.targets],overwrite_overrides:[...view.overwrites].filter(id=>view.targets.has(id))},'',view.controller.signal);if(packageEditorView!==view||!packageCurrent(view))return;showPackagePreview(value,{id:view.id,version:view.version,draft:view.draft,targets:[...view.targets],overwrites:[...view.overwrites]});}catch(error){if(packageEditorView===view&&packageCurrent(view)){view.error=error.message;}}finally{view.busy=false;if(packageEditorView===view&&packageCurrent(view))renderPackageEditor(view);}};
}
function capturePackageEditor(view,form=new FormData($('#package-editor-form'))){view.id=view.version?view.id:String(form.get('template_id')||view.id).trim();view.draft=readPackageDraft(form);}
function editPackageRows(action,identifier){const view=packageEditorView;if(!view||!packageCurrent(view)||view.busy)return;capturePackageEditor(view);const index=Number(identifier);if(action==='package-window-add'){view.draft.windows.push({id:'',minutes:'',capacity:'',unit:Object.keys(view.draft.comparison.units)[0]||''});}else if(action==='package-window-remove'&&view.draft.windows.length>1)view.draft.windows.splice(index,1);else if(action==='package-unit-add'){let key='unit-'+(++packageSerial);while(Object.hasOwn(view.draft.comparison.units,key))key='unit-'+(++packageSerial);view.draft.comparison.units[key]=1;}else if(action==='package-unit-remove'&&Object.keys(view.draft.comparison.units).length>1)delete view.draft.comparison.units[Object.keys(view.draft.comparison.units)[index]];renderPackageEditor(view);}
function showPackagePreview(data,draft){modal('<h2>套餐固定目标与权重预览</h2><div id="package-preview-content"></div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),data,draft,busy:false,error:'',applied:null};packagePreviewView=view;renderPackagePreview(view);}
function renderPackagePreview(view){if(packagePreviewView!==view||!packageCurrent(view))return;const data=view.data,accountName=id=>state.accounts.find(account=>account.id===id)?.name||id;$('#package-preview-content').innerHTML=view.applied?`<p>已保存套餐 v${view.applied.version}；实际应用 ${fmt(view.applied.applied.length)} 个账号；保留个体覆盖 ${fmt(view.applied.retained.length)} 个。</p><p class="hint">未选账号和未确认的个体覆盖保持原版本；已派发请求不被中断。页面生效权重以刷新后的服务器结果为准。</p>${button('package-catalog','返回套餐模板','primary')}`:`<p>将创建 v${data.next_version}，固定 ${fmt(data.changes.length)} 个账号；当前同模板归属账号 ${fmt(data.affected_accounts)} 个。${!data.changes.length?'本次仅保存模板，不调整任何账号。':''}</p><p class="hint">预览有效至 ${beijingDate(data.expires)}；执行只发送预览ID，不重新扩大目标。表中预算是自动参考，既有临时人工权重仍独立生效。</p>${data.changes.map(change=>`<article class="recording-result"><h3>${esc(accountName(change.account_id))}</h3><p>套餐 v${change.previous_version??'未知'} → v${change.next_version}${change.retained_override?'；个体覆盖与原版本保持，不应用':''}</p><div class="two-col"><div><strong>变更前</strong>${packageBudgetMarkup(change.before)}</div><div><strong>变更后</strong>${packageBudgetMarkup(change.after)}</div></div></article>`).join('')}<h3>自动参考分配（按可比较组分别展示）</h3>${['before','after'].map(key=>`<section><strong>${key==='before'?'变更前':'变更后'}</strong>${data.automatic_reference[key].map((group,index)=>`<p class="hint">比较组 ${index+1}：${Object.entries(group.weights).map(([id,weight])=>esc(accountName(id))+' '+esc(weightPercent(weight))).join('；')}</p>`).join('')||'<p class="hint">尚无可比较组，不编造比例。</p>'}</section>`).join('')}${view.error?`<p class="notice warn">${esc(view.error)}；请返回保留草稿并重新预览。</p>`:''}<div class="dialog-actions">${button('package-preview-apply','确认保存并应用固定目标','primary','',view.busy||!!view.error||data.expires<=Date.now())}${button('package-preview-back','返回编辑（保留草稿）','secondary','',view.busy)}</div>`;}
async function applyPackagePreview(){const view=packagePreviewView;if(!view||!packageCurrent(view)||view.busy||view.error||view.applied)return;if(view.data.expires<=Date.now()){view.error='预览已过期';renderPackagePreview(view);return;}view.busy=true;renderPackagePreview(view);try{const value=await api(packageCatalogPath()+'/previews/'+encodeURIComponent(view.data.id)+'/apply','POST',{},'',view.controller.signal);if(packagePreviewView!==view||!packageCurrent(view))return;view.applied=value;view.error='';await refresh(false);if(packageCurrent(view)){const catalog=await api(packageCatalogPath(),'GET',undefined,'',view.controller.signal);if(packageCurrent(view))packageCatalog=catalog;}}catch(error){if(packagePreviewView===view&&packageCurrent(view))view.error=error.message;}finally{view.busy=false;if(packagePreviewView===view&&packageCurrent(view))renderPackagePreview(view);}}
async function returnPackagePreviewDraft(){const view=packagePreviewView;if(!view||!packageCurrent(view)||view.busy)return;const draft=view.draft;modal('<h2>套餐容量与固定版本</h2><div id="package-editor-content"></div>',true);const next={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),id:draft.id,version:draft.version,draft:draft.draft,targets:new Set(draft.targets),overwrites:new Set(draft.overwrites),targetPage:0,error:'草稿已保留；如模板版本已变化，请核对当前版本后再重新预览。',busy:false};packageEditorView=next;renderPackageEditor(next);}
async function openSubscriptionPrice(accountId){
 if(globalDepartmentView()&&!companyPoolAccount(accountId))return chooseBusinessDepartment('package-account',accountId);
 const account=state.accounts.find(row=>row.id===accountId);if(!account||apiAccount(account))return toast('API Key 无订阅月费');
 modal('<h2>订阅月费</h2><div id="subscription-price-content">正在读取…</div>');
 const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),accountId,busy:false};packageAccountView=view;
 const path=(companyPoolAccount(accountId)?'/api/admin/company-pool/accounts/':'/api/admin/accounts/')+encodeURIComponent(accountId)+'/subscription';
 try{const value=await api(path,'GET',undefined,'',view.controller.signal);if(packageAccountView!==view||!packageCurrent(view))return;view.version=value.version;
  $('#subscription-price-content').innerHTML=`<form id="subscription-price-form"><label>订阅月费（USD）<input name="monthly_usd" type="number" min="0.01" step="0.01" required value="${esc(value.monthly_usd===null?'':Number(value.monthly_usd).toFixed(2))}" placeholder="例如 200"></label><p class="hint">${account.kind==='codex'?'后台优先使用官方可比较的剩余容量。仅有剩余百分比时，按后台当前的套餐系数折算。':'月费用于标注订阅档位。'}</p><p id="subscription-price-error" class="inline-error"></p><div class="dialog-actions"><button type="submit" class="primary">保存</button>${button('manage-account','取消','secondary',accountId)}</div></form>`;
  $('#subscription-price-form').onsubmit=async event=>{event.preventDefault();if(view.busy||packageAccountView!==view||!packageCurrent(view))return;const input=event.target.querySelector('input'),submit=event.target.querySelector('[type=submit]');view.busy=true;input.disabled=true;submit.disabled=true;
   try{await api(path,'PATCH',{monthly_usd:Number(input.value),expected_version:view.version},'',view.controller.signal);if(packageAccountView!==view||!packageCurrent(view))return;await refresh();if(packageAccountView!==view||!packageCurrent(view))return;openAccountManagement(accountId);toast('订阅月费已保存');}
   catch(error){if(packageAccountView===view&&packageCurrent(view)){$('#subscription-price-error').textContent=error.message;if(error.status===409){submit.textContent='重新读取';submit.type='button';submit.onclick=()=>openSubscriptionPrice(accountId);}}}
   finally{view.busy=false;if(packageAccountView===view&&packageCurrent(view)){input.disabled=false;submit.disabled=false;}}
  };
 }catch(error){if(packageAccountView===view&&packageCurrent(view))$('#subscription-price-content').textContent=error.message;}
}
async function openAccountPackage(accountId,{advanced=false}={}){
 if(!advanced&&['codex','gemini'].includes(state.accounts.find(row=>row.id===accountId)?.kind))return openSubscriptionPrice(accountId);
 const account=state.accounts.find(row=>row.id===accountId);if(!account||apiAccount(account))return toast('按量API使用人工占比，不套用订阅套餐');modal('<h2>账号套餐与容量依据</h2><div id="package-account-content">正在读取…</div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),accountId,account,busy:false,error:'',conflicted:false};packageAccountView=view;
 const catalogPath=packageCatalogPath();
 try{const [catalog,detail]=await Promise.all([api(catalogPath,'GET',undefined,'',view.controller.signal),api('/api/admin/accounts/'+accountId+'/package','GET',undefined,'',view.controller.signal)]);if(packageAccountView!==view||!packageCurrent(view))return;packageCatalog=catalog;view.catalog=catalog;view.detail=detail;view.choice=detail.selection.mode==='selected'?detail.selection.template_id+'@'+detail.selection.template_version:'';view.override=detail.selection.capacity_override?{...detail.selection.capacity_override,capacities:{...detail.selection.capacity_override.capacities}}:null;view.reason=detail.selection.reason||view.override?.reason||'';const confirmation=detail.selection.official_confirmation;view.confirm=!!(confirmation?.basis_confirmed&&confirmation.template_version===detail.selection.template_version&&confirmation.recognition_version===detail.selection.recognition_version&&confirmation.plan===detail.budget.recognition?.plan&&detail.budget.recognition?.capacity_confirmed);view.savedDefinitions=new Map();if(view.choice&&detail.selection.definition)view.savedDefinitions.set(view.choice,detail.selection.definition);renderAccountPackage(view);}catch(error){if(packageAccountView===view&&packageCurrent(view))$('#package-account-content').innerHTML=`<p class="notice warn">${esc(error.message)}</p>${button(advanced?'package-account-advanced':'package-account','重新读取','secondary',accountId)}`;}
}
function selectedAccountDefinition(view){if(view.savedDefinitions?.has(view.choice))return view.savedDefinitions.get(view.choice);const selection=view.detail.selection;if(view.choice&&view.choice===selection.template_id+'@'+selection.template_version)return selection.definition;return packageChoiceItem(view.choice,view.catalog)?.definition??null;}
function renderAccountPackage(view){
 if(packageAccountView!==view||!packageCurrent(view)||!view.detail)return;const detail=view.detail,selection=detail.selection,d=selectedAccountDefinition(view),catalog=view.catalog.items.filter(item=>item.definition.platform===view.account.kind&&item.definition.auth_modes.includes(view.account.auth_mode)),currentChoice=selection.mode==='selected'?selection.template_id+'@'+selection.template_version:'',choices=catalog.map(item=>[packageChoice(item),item.definition.name+' · 固定 v'+item.latest_version]);for(const [value,definition] of view.savedDefinitions||[])if(!choices.some(([existing])=>existing===value))choices.push([value,definition.name+' · 草稿固定 v'+value.split('@')[1]]);if(currentChoice&&!choices.some(([value])=>value===currentChoice))choices.unshift([currentChoice,(selection.definition?.name||selection.template_id)+' · 当前固定 v'+selection.template_version]);
 $('#package-account-content').innerHTML=`<h3>${esc(view.account.name)}</h3><p class="hint">所选套餐版本不会追随模板最新版本自动变化。官方识别：${esc(selection.observed_plan??packageQuota(view.account)?.plan??'未知')} · 识别代次 ${selection.recognition_version}；账号配置 v${selection.revision}。</p><h3>当前服务器保存的预算</h3>${packageBudgetMarkup(detail.budget)}<form id="package-account-form"><label>所属套餐<select name="package_choice"><option value="">明确为未知套餐（先登录核对）</option>${choices.map(([value,label])=>`<option value="${esc(value)}" ${view.choice===value?'selected':''}>${esc(label)}</option>`).join('')}</select></label>${companyPackageManagement()&&!choices.length?button('package-catalog','前往公共池套餐模板','secondary'):''}${packageDefinitionMarkup(d)}${d?`<h3>账号个体容量覆盖</h3><label class="check-row"><input name="override_enabled" type="checkbox" ${view.override?'checked':''}>此账号确有个体容量差异，明确覆盖部分窗口</label>${d.windows.map(window=>`<label>${esc(window.id)} 个体容量（留空沿用模板）<input name="override_${esc(window.id)}" type="number" min="0.000000000001" step="any" value="${esc(view.override?.capacities[window.id]??'')}" ${view.override?'':'disabled'}></label>`).join('')}<label class="check-row"><input name="confirm_official" type="checkbox" ${view.confirm?'checked':''}>我已核实所选档位与容量依据，明确确认官方系列／冲突／未知信息</label><p class="hint">官方系列不能证明具体容量，请核对真实依据。</p>`:''}<label>个体覆盖／人工确认依据<textarea name="reason" maxlength="1024" ${view.override||view.confirm?'required':''}>${esc(view.reason)}</textarea></label>${view.error?`<p class="notice warn">${esc(view.error)}</p>`:''}<div class="dialog-actions"><button class="primary" type="submit" ${view.busy||view.conflicted?'disabled':''}>保存账号套餐配置</button>${button('package-account-read','重新核对版本（保留草稿）','secondary','',view.busy)}${button('close','取消','secondary')}</div></form>`;
 const form=$('#package-account-form');if(view.busy)for(const input of document.querySelectorAll('#package-account-form input,#package-account-form textarea,#package-account-form select'))input.disabled=true;$('#package-account-form [name="package_choice"]').onchange=event=>{view.reason=$('#package-account-form [name="reason"]').value;view.choice=event.target.value;view.override=null;view.confirm=false;view.error='';renderAccountPackage(view);};
 const overrideToggle=$('#package-account-form [name="override_enabled"]');if(d&&overrideToggle)overrideToggle.onchange=event=>{for(const input of document.querySelectorAll('#package-account-form input[name^="override_"]'))if(input.name!=='override_enabled')input.disabled=!event.target.checked;};
 form.onsubmit=async event=>{event.preventDefault();if(view.busy||view.conflicted||!packageCurrent(view))return;const f=new FormData(event.target);view.choice=String(f.get('package_choice')||'');view.reason=String(f.get('reason')||'').trim();view.confirm=f.get('confirm_official')==='on';const definition=selectedAccountDefinition(view),choice=view.choice?view.choice.split('@'):null,capacities=definition?Object.fromEntries(definition.windows.map(window=>[window.id,f.get('override_'+window.id)]).filter(([,value])=>value!==''&&value!==null).map(([id,value])=>[id,Number(value)])):{};
  const overriding=f.get('override_enabled')==='on';view.override=overriding?{reason:view.reason,capacities,confirmed:true}:null;if((overriding||view.confirm)&&!view.reason){view.error='个体覆盖与人工识别确认都必须填写真实依据';renderAccountPackage(view);return;}if(overriding&&!Object.keys(capacities).length){view.error='已选择个体覆盖，请至少填写一个窗口容量';renderAccountPackage(view);return;}
  const payload={expected_revision:view.detail.selection.revision,template_id:choice?.[0]??null,...(choice?{template_version:Number(choice[1]),capacity_override:view.override,reason:view.reason||undefined,...(view.confirm?{confirm_official:true,expected_recognition_version:view.detail.selection.recognition_version,expected_official_plan:view.detail.selection.observed_plan??null}:{})}:{})};view.busy=true;renderAccountPackage(view);
  try{await api('/api/admin/accounts/'+view.accountId+'/package','PATCH',payload,'',view.controller.signal);if(packageAccountView!==view||!packageCurrent(view))return;close();await refresh();await loadPackageCatalog();toast('账号套餐已保存，官方识别与有效权重以服务器状态为准');}catch(error){if(packageAccountView===view&&packageCurrent(view)){view.error=error.message;if(error.status===409)view.conflicted=true;}}finally{view.busy=false;if(packageAccountView===view&&packageCurrent(view))renderAccountPackage(view);}
 };
}
async function rereadAccountPackage(){const view=packageAccountView;if(!view||!packageCurrent(view)||view.busy)return;const form=new FormData($('#package-account-form')),definition=selectedAccountDefinition(view);view.reason=String(form.get('reason')||'');view.confirm=false;view.override=form.get('override_enabled')==='on'?{reason:view.reason,confirmed:true,capacities:Object.fromEntries((definition?.windows||[]).map(window=>[window.id,form.get('override_'+window.id)]).filter(([,value])=>value!==''&&value!==null).map(([id,value])=>[id,Number(value)]))}:null;view.busy=true;renderAccountPackage(view);try{const value=await api('/api/admin/accounts/'+view.accountId+'/package','GET',undefined,'',view.controller.signal);if(packageAccountView!==view||!packageCurrent(view))return;view.detail=value;view.conflicted=false;view.error='已读取当前账号配置 v'+value.selection.revision+'、套餐 '+(value.selection.template_id??'未知')+' v'+(value.selection.template_version??'未知')+' 及官方识别；你的容量草稿保留，但人工确认已清除，请重新核对后明确确认。';}catch(error){if(packageAccountView===view&&packageCurrent(view))view.error=error.message;}finally{view.busy=false;if(packageAccountView===view&&packageCurrent(view))renderAccountPackage(view);}}
async function openPackageAccountCreation(){
 modal('<h2>添加账户</h2>',true);
 const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};
 packageCreationView=view;renderPackageAccountCreation(view);
}
function renderPackageAccountCreation(view){
 if(packageCreationView!==view||!packageCurrent(view))return;
 $('#modal-content').innerHTML=`<h2>添加账户</h2><form id="package-create-account-form"><label>接入类型<select name="auth_mode" id="new-account-auth">${accountEntryOptions()}</select></label><label>账户名称<input name="name" required maxlength="60"></label><fieldset id="new-subscription-fields"><label id="new-subscription-price">订阅月费（USD）<input id="new-subscription-monthly-usd" name="subscription_monthly_usd" type="number" min="0.01" step="0.01" placeholder="例如 200"></label></fieldset><fieldset id="new-api-fields" disabled>${externalUrlControl()}<p class="hint">默认不分配新会话；占比在“负载均衡”中设置。</p>${apiUsageScopeControl()}<label>官方OpenAI API Key<input name="api_key" id="new-api-key" type="password" autocomplete="new-password" maxlength="4096"></label></fieldset><div id="package-create-error" class="inline-error"></div><div class="dialog-actions"><button class="primary" type="submit">保存账户</button>${button('close','取消','secondary')}</div></form>`;
 const updateMode=()=>{const mode=$('#new-account-auth').value;for(const [id,value] of [['new-subscription-fields','subscription'],['new-api-fields','openai_api']]){const field=$('#'+id);const active=value===(isApiEntry(mode)?'openai_api':mode);field.disabled=!active;field.classList.toggle('hidden',!active);}$('#new-api-key').required=isApiEntry(mode);syncExternalUrl(mode);$('#new-subscription-monthly-usd').required=mode==='subscription';};
 if(accountPoolFilters.list==='google')$('#new-account-auth').value='platform';
 if(accountPoolFilters.list==='keys')$('#new-account-auth').value='openai_api';
 $('#new-account-auth').onchange=updateMode;updateMode();
 $('#package-create-account-form').onsubmit=async event=>{event.preventDefault();if(view.busy||!packageCurrent(view))return;const f=new FormData(event.target),mode=f.get('auth_mode');if(mode==='subscription'){const price=Number(f.get('subscription_monthly_usd'));if(!Number.isFinite(price)||price<=0||!Number.isSafeInteger(Math.round(price*100))||Number(price.toFixed(2))!==price){$('#package-create-error').textContent='请填写大于0、最多两位小数的订阅月费';return;}}const body=mode==='platform'?{name:f.get('name'),provider:'gemini'}:{name:f.get('name'),auth_mode:mode,kind:'codex',...(isApiEntry(mode)?apiEntryPayload(f,mode):{subscription_monthly_usd:Number(f.get('subscription_monthly_usd'))})};view.busy=true;const controls=[...document.querySelectorAll('#package-create-account-form input,#package-create-account-form select,#package-create-account-form textarea')].map(input=>[input,input.disabled]);for(const [input] of controls)input.disabled=true;const submit=event.target.querySelector('[type=submit]');submit.disabled=true;
  try{const value=await api(mode==='platform'?'/api/admin/platform/accounts':'/api/admin/accounts','POST',body,'',view.controller.signal);if(packageCreationView!==view||!packageCurrent(view))return;const identifier=value.id,sourceTab=tab;close();const closedVersion=dialogVersion;await refresh();if(!admin||authEpoch!==view.epoch||dialogVersion!==closedVersion||dialogOpen()||tab!==sourceTab)return;modal(`<h2>账户已保存</h2><p>${mode==='subscription'?'人工记录月费：'+referenceMoney(Number(f.get('subscription_monthly_usd')))+'/月':mode==='openai_api'?'计费方式：按量付费／人工预算':'请完成 Google 官方授权'}。</p><div class="dialog-actions">${mode==='subscription'?button('login-account','开始官方登录','primary',identifier):mode==='platform'?button('platform-login','开始官方登录','primary',identifier):button('check-account','检查连接','primary',identifier)}${button('close','稍后处理','secondary')}</div>`);}catch(error){if(packageCreationView===view&&packageCurrent(view))$('#package-create-error').textContent=error.message;}finally{view.busy=false;submit.disabled=false;for(const [input,disabled] of controls)input.disabled=disabled;}
 };
}

async function readCurrentPackageTemplate(){const view=packageEditorView;if(!view||!packageCurrent(view)||view.busy)return;try{capturePackageEditor(view);}catch(error){$('#package-editor-error').textContent=error.message;$('#package-editor-error').classList.remove('hidden');return;}view.busy=true;renderPackageEditor(view);try{const catalog=await api(packageCatalogPath(),'GET',undefined,'',view.controller.signal);if(packageEditorView!==view||!packageCurrent(view))return;const item=catalog.items.find(item=>item.id===view.id);if(view.version&&!item)throw Error('当前模板不存在，请核对后重新打开');view.version=item?.latest_version??0;view.latest=item?.definition??null;packageCatalog=catalog;view.error='已核对当前模板 v'+view.version+'；草稿和固定目标保持，请对照服务器配置后重新生成预览。';}catch(error){if(packageEditorView===view&&packageCurrent(view))view.error=error.message;}finally{view.busy=false;if(packageEditorView===view&&packageCurrent(view))renderPackageEditor(view);}}

let deviceView=null,accessBatchView=null,keyRenewalSelection=new Map();
const deviceStates={pending:'待批准',approved:'已批准',disabled:'已停用',needs_review:'待硬件复核',replaced:'已换机'};
function deviceCurrent(view){return deviceView===view&&typeCurrent(view);}
function stopDeviceViews(){deviceView?.controller.abort();deviceView=null;accessBatchView?.controller.abort();accessBatchView=null;}
function deviceSummary(row,{pending=false,error=false}={}){return row?.registered_devices===undefined?'设备信息未加载':Number(row.registered_devices)===0?'尚未登记设备':`登记 ${fmt(row.registered_devices)} · ${pending?'使用统计加载中':error?'使用统计未加载':`近7天使用 ${fmt(row.used_devices)}`}`;}
async function openDevices(memberId,keyId='',initial={}){
 if(!state?.capabilities?.deviceAccess)return toast('当前存储未启用设备登记');
 modal('<h2>设备管理</h2><div id="devices-content"></div>',true);
 const view={memberId,keyId,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),page:initial.page||1,state:initial.state||'',data:null,busy:false,loading:false,error:'',edit:false};deviceView=view;await loadDevices(view);
}
async function loadDevices(view,automatic=false){
 if(!deviceCurrent(view)||view.loading||view.busy||view.edit)return;view.loading=true;
 if(!automatic)renderDevices(view);
 try{const params=new URLSearchParams({member_id:view.memberId,page:view.page,page_size:dialogPageSize('devices')});if(view.keyId)params.set('key_id',view.keyId);if(view.state)params.set('state',view.state);const value=await api('/api/admin/devices?'+params,'GET',undefined,'',view.controller.signal);if(!deviceCurrent(view))return;if(!Array.isArray(value.rows)||!value.summary||!value.pagination)throw Error('设备目录响应无效');view.data=value;view.page=value.pagination.page;view.error='';}
 catch(error){if(deviceCurrent(view))view.error=error.message;}
 finally{view.loading=false;if(deviceCurrent(view))renderDevices(view);}
}
function deviceFingerprint(row){
 const value=row.fingerprint;return `<p class="device-fingerprint">设备指纹：${typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)?`<code>${value.slice(0,12)}…${value.slice(-8)}</code> ${button('device-copy-fingerprint','复制','table-button',row.id)}`:'未获取'}</p>`;
}
function renderDevices(view){
 if(!deviceCurrent(view))return;const data=view.data,disabled=view.loading||view.busy||!!view.error;
 $('#devices-content').innerHTML=`<div class="member-section-heading"><h3>${view.keyId?'Key 可用设备':'员工设备目录'}</h3>${button('device-return-member','返回员工','secondary',view.memberId)}</div><p class="hint">${data?deviceSummary(data.summary):'正在读取设备…'}。登记设备与近7天实际使用分别统计，不按来源IP推断设备。</p>${view.error?`<p class="notice warn">${esc(view.error)}；上次快照仅供核对，请刷新后操作。</p>`:''}<div class="toolbar"><select id="device-state" aria-label="设备状态"><option value="">全部状态</option>${Object.entries(deviceStates).map(([value,label])=>`<option value="${value}" ${value===view.state?'selected':''}>${label}</option>`).join('')}</select>${button('device-reload','刷新','secondary','',view.loading||view.busy)}${button('device-invite','邀请登记设备','primary','',disabled)}${data?.member?button('device-policy','员工接入策略：'+(data.member.device_mode==='enforced'?'强制设备认证':'兼容模式'),'secondary','',disabled):''}${view.keyId?button('device-key-policy','设置此Key设备范围','secondary',view.keyId,disabled):''}</div><div class="device-list">${(data?.rows||[]).map(row=>`<article class="member-key-card"><div class="member-section-heading"><h3>${esc(row.name)}</h3><span class="badge ${row.state==='approved'?'':'off'}">${esc(deviceStates[row.state]||row.state)}${row.pending_renewal?' · 待续期批准':''}</span></div>${deviceFingerprint(row)}<p>${esc(row.system)} · ${row.hardware_state==='reported'?'硬件已报告':row.hardware_state==='credentials_only'?'仅凭据认证（硬件降级）':'硬件不可用'}<br>凭据代次 ${fmt(row.credential_generation)} · ${row.certificate_expires?'证书到期 '+beijingDate(row.certificate_expires):'尚无证书'}${row.credential_generation&&!row.certificate_valid?' · 当前不可用':''}</p><p class="hint">近7天 ${fmt(row.request_count)} 次请求；最近使用 ${date(row.last_seen)}；${row.verified_request_at?'已完成真实调用验证':'尚未完成真实调用验证'}<br>可用Key：${row.allowed_key_ids===null?'员工所有Key（仍受各Key设备范围限制）':fmt(row.allowed_key_ids?.length)+' 个'}</p><div class="actions">${button('device-rename','改名','text-button',row.id,disabled)}${row.state==='pending'||row.state==='needs_review'||row.pending_renewal?button('device-approve',row.state==='needs_review'?'硬件复核':'批准登记／续期','secondary',row.id,disabled):''}${['approved','disabled'].includes(row.state)?button('device-toggle',row.state==='approved'?'停用设备':'恢复设备','text-button',row.id,disabled):''}${['approved','disabled','needs_review'].includes(row.state)?button('device-replace','换机邀请','text-button',row.id,disabled):''}${row.state==='approved'&&!row.pending_renewal?button('device-renew','续期邀请','text-button',row.id,disabled):''}${row.pending_renewal?button('device-cancel-renewal','取消待续期','text-button danger',row.id,disabled):''}</div></article>`).join('')||empty(data?'没有符合条件的设备':'正在读取…')}</div>${data?`<div class="pager">${button('device-page','上一页','secondary',view.page-1,disabled||view.page<=1)}<span>第 ${view.page}／${data.pagination.totalPages} 页 · 共 ${fmt(data.pagination.total)} 台</span>${button('device-page','下一页','secondary',view.page+1,disabled||view.page>=data.pagination.totalPages)}${pageSizeControl('devices',dialogPageSize('devices'))}</div>`:''}`;
 $('#device-state').disabled=view.loading||view.busy;$('#device-state').onchange=event=>{if(view.loading||view.busy)return;view.state=event.target.value;view.page=1;view.data=null;void loadDevices(view);};
}
async function deviceMutation(view,path,method,body){
 if(!deviceCurrent(view)||view.loading||view.busy)return;view.busy=true;renderDevices(view);
 try{await api(path,method,body,'',view.controller.signal);if(!deviceCurrent(view))return;view.error='';}
 catch(error){if(deviceCurrent(view)){toast(error.message);view.error=error.message;}}
 finally{view.busy=false;if(deviceCurrent(view))await loadDevices(view);}
}
function deviceEditor(view,title,fields,submit){
 const context={memberId:view.memberId,keyId:view.keyId,page:view.page,state:view.state};let edit;
 formModal(title,'修改只影响对应员工或设备；已派发请求继续完成。',fields,async form=>{if(!typeCurrent(edit)||edit.busy)return;edit.busy=true;try{await submit(form,edit);if(typeCurrent(edit))await openDevices(context.memberId,context.keyId,context);}catch(error){if(typeCurrent(edit))throw error;}finally{edit.busy=false;}});
 edit={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=edit.controller;
}
function editDevice(action,identifier){
 const view=deviceView;if(!deviceCurrent(view)||view.loading||view.busy||view.error)return;const row=view.data?.rows.find(item=>item.id===identifier),path='/api/admin/devices/'+identifier;
 if(action==='device-copy-fingerprint'&&row){if(typeof row.fingerprint==='string'&&/^[a-f0-9]{64}$/.test(row.fingerprint))return copyKey(row.fingerprint,'设备指纹').then(()=>toast('设备指纹已复制'));return;}
 if(action==='device-rename'&&row)return deviceEditor(view,'修改设备名称',`<label>设备名称<input name="name" maxlength="80" required value="${esc(row.name)}"></label>`,(form,edit)=>api(path,'PATCH',{name:form.get('name'),expected_version:row.version},'',edit.controller.signal));
 if(action==='device-approve'&&row)return deviceEditor(view,'批准设备',`<p>设备：${esc(row.name)}；${esc(row.system)}。${row.replaces_device_id?'批准后原设备及其旧凭据立即失效。':''}</p><label>硬件核验方式<select name="hardware"><option value="reported">核对已报告硬件</option><option value="credentials">明确接受仅凭据认证（硬件降级）</option></select></label><p class="hint">缺少硬件指纹时必须明确选择降级；系统不会将凭据认证显示为硬件认证。</p>`,(form,edit)=>api(path+'/approve','POST',{expected_version:row.version,credentials_only:form.get('hardware')==='credentials'},'',edit.controller.signal));
 if(action==='device-toggle'&&row)return deviceMutation(view,path,'PATCH',{expected_version:row.version,enabled:row.state!=='approved'});
 if(action==='device-cancel-renewal'&&row)return deviceMutation(view,path+'/cancel-renewal','POST',{expected_version:row.version});
 if(action==='device-policy'&&view.data?.member){const member=view.data.member;return deviceEditor(view,'员工设备接入策略',`<label>接入方式<select name="mode"><option value="compatible" ${member.device_mode==='compatible'?'selected':''}>兼容模式：允许未登记客户端</option><option value="enforced" ${member.device_mode==='enforced'?'selected':''}>强制设备认证：必须通过设备门禁</option></select></label><p class="hint">启用强制模式前，必须已有批准设备并完成一次真实模型调用。前端关闭或回退不会解除服务器门禁。</p>`,(form,edit)=>api('/api/admin/members/'+view.memberId+'/device-policy','PATCH',{mode:form.get('mode'),expected_version:member.device_policy_version},'',edit.controller.signal));}
 if(['device-invite','device-replace','device-renew'].includes(action)){
  if(action!=='device-invite'&&!row)return;const memberId=view.memberId,keyId=view.keyId;
  return deviceEditor(view,action==='device-replace'?'创建换机邀请':action==='device-renew'?'创建设备续期邀请':'创建设备邀请',`<p>${row?'设备：'+esc(row.name):'邀请新的员工设备'}；有效期1小时。邀请仅在生成后当前弹窗显示，请通过可信方式交付。</p><label>可用Key范围<select name="scope"><option value="all">员工所有Key</option>${keyId?'<option value="key" selected>仅当前Key</option>':''}</select></label>`,async(form,edit)=>{
   const result=await api('/api/admin/device-invitations','POST',{member_id:memberId,allowed_key_ids:form.get('scope')==='key'?[keyId]:null,...(action==='device-replace'?{replaces_device_id:identifier}:action==='device-renew'?{renews_device_id:identifier}:{})},'',edit.controller.signal);if(!typeCurrent(edit))return;
   // Invite credentials exist only in this dialog closure and never in durable page state.
   modal(`<h2>设备邀请已生成</h2><p class="hint">有效至 ${beijingDate(result.expires)}。关闭后无法再次查看，请勿放入工单或日志。</p><pre id="device-invitation" class="code"></pre><div class="dialog-actions">${button('device-copy-invite','复制邀请','primary')}${button('device-return-member','返回员工','secondary',memberId)}</div>`);$('#device-invitation').textContent=JSON.stringify({invitation:result.token,scope:result.scope});$('#device-invitation').dataset.copyValue=$('#device-invitation').textContent;
  });
 }
}
async function editKeyDevicePolicy(){
 const source=deviceView;if(!deviceCurrent(source)||!source.keyId||source.loading||source.busy||source.error)return;
 const memberId=source.memberId,keyId=source.keyId;modal('<h2>设置Key设备范围</h2><p>正在读取当前Key策略…</p>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};typeController=view.controller;
 try{const result=await api('/api/admin/members/'+memberId+'/keys?page=1&page_size=100','GET',undefined,'',view.controller.signal);if(!typeCurrent(view))return;let key=result.rows.find(row=>row.id===keyId);let page=1;while(!key&&page<result.pagination.totalPages){const next=await api('/api/admin/members/'+memberId+'/keys?page='+(++page)+'&page_size=100','GET',undefined,'',view.controller.signal);if(!typeCurrent(view))return;key=next.rows.find(row=>row.id===keyId);}if(!key)throw Error('Key已移除');
  const selection=new Set(key.device_ids||[]);let current=1,data,busy=false,scopeError='',conflicted=false;
  const render=()=>{if(!typeCurrent(view))return;$('#modal-content').innerHTML=`<h2>Key设备范围</h2>${scopeError?`<p class="notice warn">${esc(scopeError)}</p>${button('device-scope-reload-policy','重新读取Key策略（保留草稿）','secondary')}`:''}<p class="hint">先满足员工设备策略与设备可用Key范围，再应用此额外收窄。跨页已选 ${selection.size} 台；只显示已批准设备。</p><label>范围<select id="key-device-mode"><option value="all" ${key.device_ids===null?'selected':''}>不额外收窄</option><option value="selected" ${key.device_ids!==null?'selected':''}>只允许已选设备（空表示禁止所有设备）</option></select></label><p class="hint">当前固定选择：${[...selection].map(id=>button('device-scope-remove','移除 '+esc(id.slice(-8)),'text-button',id)).join('')||'无'}</p>${data.rows.map(row=>`<label><input type="checkbox" data-action="device-scope-select" data-id="${esc(row.id)}" ${selection.has(row.id)?'checked':''}>${esc(row.name)} · ${esc(row.system)}</label>`).join('')||empty('暂无已批准设备')}<div class="pager">${button('device-scope-page','上一页','secondary',current-1,current<=1)}<span>${current}／${data.pagination.totalPages}</span>${button('device-scope-page','下一页','secondary',current+1,current>=data.pagination.totalPages)}${pageSizeControl('device-scope',dialogPageSize('device-scope'),busy)}</div><div class="dialog-actions">${button('device-scope-save','保存Key设备范围','primary','',conflicted)}${button('device-return-member','返回员工','secondary',memberId)}</div>`;$('#key-device-mode').onchange=event=>{key.device_ids=event.target.value==='all'?null:[...selection];};};
  const load=async number=>{if(busy||!typeCurrent(view))return;busy=true;if(data)render();try{const value=await api('/api/admin/devices?'+new URLSearchParams({member_id:memberId,state:'approved',page:number,page_size:dialogPageSize('device-scope')}),'GET',undefined,'',view.controller.signal);if(typeCurrent(view)){data=value;current=data.pagination.page;render();}}catch(error){if(typeCurrent(view)){scopeError=error.message;if(data)render();else throw error;}}finally{busy=false;if(typeCurrent(view)&&data)render();}};
  view.scopeAction=async(action,id)=>{
   if(busy||!typeCurrent(view))return;
   try{
    if(action==='device-scope-select'){if(!data.rows.some(row=>row.id===id))return;selection.has(id)?selection.delete(id):selection.add(id);render();}
    if(action==='device-scope-remove'){selection.delete(id);render();}
    if(action==='device-scope-page')await load(Number(id));
    if(action==='device-scope-reload-policy'){
     busy=true;let currentKey,page=1,total=1;
     do{const result=await api('/api/admin/members/'+memberId+'/keys?page='+page+'&page_size=100','GET',undefined,'',view.controller.signal);if(!typeCurrent(view))return;currentKey=result.rows.find(row=>row.id===keyId);total=result.pagination.totalPages;page++;}while(!currentKey&&page<=total);
     if(!currentKey)throw Error('Key已移除');key.device_policy_version=currentKey.device_policy_version;conflicted=false;scopeError='已读取新版本；服务器当前范围：'+(currentKey.device_ids===null?'不额外收窄':currentKey.device_ids.length+' 台设备')+'。你的选择已保留，请核对后重新保存。';render();
    }
    if(action==='device-scope-save'){
     if(conflicted)return;busy=true;await api('/api/admin/keys/'+keyId+'/devices','PATCH',{expected_version:key.device_policy_version,device_ids:key.device_ids===null?null:[...selection]},'',view.controller.signal);if(typeCurrent(view))await openDevices(memberId,keyId);
    }
   }catch(error){if(typeCurrent(view)){scopeError=error.message;if(error.status===409)conflicted=true;render();}}
   finally{busy=false;if(typeCurrent(view))render();}
  };view.scopeBusy=()=>busy;view.renderScope=render;deviceView={...view,keyScope:true};await load(1);
 }catch(error){if(typeCurrent(view)){$('#modal-content').innerHTML=`<h2>无法编辑设备范围</h2><p>${esc(error.message)}</p>${button('device-return-member','返回员工','secondary',memberId)}`;}}
}
function currentAccessBatch(view){return accessBatchView===view&&typeCurrent(view);}
const accessResultLabels={preview:'待确认',queued:'排队执行',completed:'已完成',cancelled:'已取消',pending:'待执行',success:'已完成',unchanged:'无需修改',skipped:'跳过',failed:'失败'};
const accessReasons={weekly_limit_not_enabled:'未启用 7 天限额',member_removed:'员工已移除',state_changed:'状态已变化',renewal_target_expired:'目标续期时间已过',admin_cancelled:'管理员取消',execution_interrupted:'执行中断',operation_failed:'操作失败'};
async function previewMemberAccess(enabled){
 if(!state?.capabilities?.memberActions||!memberSelection.size)return;const selected=[...memberSelection.values()];let view;
 formModal(enabled?'批量恢复员工访问':'批量停用员工访问',`固定已选 ${selected.length} 名员工。员工启停不改变各Key自身的启停状态；已经派发的请求继续完成。`, '<p>下一步生成逐人预览，确认执行前不会修改员工。执行时发生版本变化的对象跳过。</p>',async()=>{if(!typeCurrent(view)||view.busy)return;view.busy=true;try{const result=await api('/api/admin/member-action-batches/preview','POST',{kind:'member_access',enabled,member_ids:selected.map(row=>row.id),...(selected.every(row=>Number.isSafeInteger(row.access_version))?{member_versions:selected.map(({id,access_version,usage_type_version,defaults_version})=>({id,access_version,usage_type_version,defaults_version}))}:{})},'',view.controller.signal);if(typeCurrent(view))await openAccessBatch(result.id);}catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}});view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;
}
function previewWeeklyLimitReset(){
 if(!canResetMemberReferenceUsage()||!state?.capabilities?.memberActions||!memberSelection.size)return;
 const ids=[...memberSelection.keys()];let view;
 formModal('批量重置 7 天限额',`固定已选 ${ids.length} 名员工。`,
  '<p>个人 7 天额度恢复至各自上限，并从执行时间起重新计算 7 天。参考用量和部门滚动额度保持原值。</p>',async()=>{
   if(!typeCurrent(view)||view.busy)return;
   view.busy=true;
   try{
    const result=await api('/api/admin/member-action-batches/preview','POST',{kind:'weekly_limit_reset',member_ids:ids},'',view.controller.signal);
    if(typeCurrent(view))await openAccessBatch(result.id);
   }catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
  },{submitLabel:'生成预览'});
 view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;
}
function previewKeyRenewal(forMembers=false){
 const selection=forMembers?memberSelection:keyRenewalSelection;
 if(!state?.capabilities?.memberActions||!selection.size||forMembers&&!canRenewTeamKeys())return;
 const selected=[...selection.values()],ids=selected.map(row=>row.id);
 const target=forMembers?{member_ids:ids,...(selected.every(row=>Number.isSafeInteger(row.access_version))?{member_versions:selected.map(({id,access_version,usage_type_version,defaults_version})=>({id,access_version,usage_type_version,defaults_version}))}:{})}:
  {key_ids:ids,...(selected.every(row=>Number.isSafeInteger(row.access_version)&&Number.isSafeInteger(row.model_policy_version))?{key_versions:selected.map(({id,access_version,model_policy_version})=>({id,access_version,model_policy_version}))}:{})};
 const title=forMembers?'批量续期key':'续期选定Key';
 const fields=forMembers?'<label>有效期<select name="days"><option value="7">7 天后</option><option value="30" selected>30 天后</option><option value="90">90 天后</option><option value="custom">自选日期</option></select></label><div id="member-renewal-date" hidden><label>北京时间<input name="expires" type="datetime-local" step="60"></label></div>':expirationFields;
 let view;
 formModal(title,`固定已选 ${selected.length} ${forMembers?'名员工的 Key':'个 Key'}。永久 Key 和到期更晚的 Key 保留原日期。`,fields,async form=>{
  if(!typeCurrent(view)||view.busy)return;
  const custom=forMembers&&form.get('days')==='custom';
  const expires=custom?Date.parse(form.get('expires')+'+08:00'):expiresFrom(form);
  if(custom&&(!Number.isSafeInteger(expires)||expires<=Date.now()))throw Error('请选择未来的到期时间');
  view.busy=true;
  try{
   const result=await api('/api/admin/member-action-batches/preview','POST',{kind:'key_renewal',expires,...target},'',view.controller.signal);
   if(typeCurrent(view))await openAccessBatch(result.id);
  }catch(error){if(typeCurrent(view))throw error;}finally{view.busy=false;}
 },forMembers?{submitLabel:'生成预览'}:{});
 view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),busy:false};typeController=view.controller;
 if(forMembers)$('#dialog-form select[name=days]').onchange=event=>{$('#member-renewal-date').hidden=event.target.value!=='custom';};
}
async function openAccessBatch(id){modal('<h2>访问操作预览与结果</h2><div id="access-batch-content"></div>',true);const view={id,epoch:authEpoch,dialog:dialogVersion,controller:new AbortController(),record:null,page:0,cursors:[0],loading:false,busy:false,error:''};accessBatchView=view;await loadAccessBatch(view);}
function renderAccessBatch(view){
 if(!currentAccessBatch(view))return;const record=view.record,disabled=view.loading||view.busy||!!view.error,actionDisabled=disabled||view.syncing||!!view.syncError;
 if(!record){$('#access-batch-content').innerHTML=`<p>${esc(view.error||'正在读取固定目标与结果…')}</p>${button('access-batch-refresh','重新读取','secondary')}`;return;}
 const terminal=['completed','cancelled'].includes(record.status),counts=record.counts||{},weeklyReset=record.operation.kind==='weekly_limit_reset';
 $('#access-batch-content').innerHTML=`<p><strong>${esc(accessResultLabels[record.status]||record.status)}</strong> · ${record.direction==='undo'?'撤销预览／结果':weeklyReset?'批量重置 7 天限额':record.operation.kind==='key_renewal'?(record.operation.target==='members'?'批量续期key':'续期选定Key'):record.operation.enabled?'恢复员工访问':'停用员工访问'}</p><p class="hint">${Object.entries(counts).map(([key,count])=>esc(accessResultLabels[key]||key)+' '+fmt(count)).join(' · ')}${record.execution_failed?'后台执行中断，可只重试失败项。':''}</p>${batchExecutionFeedback(view)}${view.error?`<p class="notice warn">${esc(view.error)}。上次快照仅供核对，请重新读取。</p>`:''}${batchMemberSyncMarkup(view)}<div class="member-batch-items">${record.items.map(item=>`<article class="member-key-card"><h3>${esc(item.member_name)} <span class="badge">${esc(accessResultLabels[item.status]||item.status)}</span></h3>${weeklyReset?(item.before_state.weekly?`<p>${item.before_state.weekly.rules.map(rule=>esc(memberLimitRuleLabel(rule))+'恢复至 '+referenceMoney(Number(rule.limit_usd))).join('<br>')}</p><p class="hint">${item.after_state?.weekly?'下次自动重置 '+esc(beijingDate(item.after_state.weekly.next_reset_at))+'（北京时间）':'确认后从执行时间起重新计算 7 天'}</p>`:''):record.operation.kind==='member_access'?`<p>员工访问：${item.before_state.member.enabled?'启用':'停用'} → ${item.desired_state.member.enabled?'启用':'停用'}；各Key自身启停保持。</p>`:`<p>固定选定 ${fmt(item.selected_keys?.length)} 个 Key；未选Key不修改。</p>${item.desired_state.keys.filter(key=>item.selected_keys.includes(key.id)).map(key=>{const before=item.before_state.keys.find(row=>row.id===key.id);return `<p class="hint">Key ${esc(key.id.slice(-8))}：${before?.expires?beijingDate(before.expires):'永久'} → ${key.expires?beijingDate(key.expires):'永久'}</p>`;}).join('')}`}<p class="hint">${item.reason?esc(accessReasons[item.reason]||item.reason):''}${item.notes?.length?' · '+esc(item.notes.map(note=>(typeof note==='object'?'Key '+note.key_id.slice(-8)+'：':'')+({already_permanent:'已永久有效',same_expiry:'有效期相同',already_longer:'原有效期更长',make_permanent:'改为永久',extend:'延长有效期'}[typeof note==='string'?note:note.reason]||'待核对')).join('；')):''}</p></article>`).join('')}</div><div class="pager">${button('access-batch-page','上一页','secondary','prev',disabled||view.page===0)}<span>第 ${view.page+1} 页</span>${button('access-batch-page','下一页','secondary','next',disabled||!record.has_more)}${pageSizeControl('access-batch',dialogPageSize('access-batch'))}</div><div class="dialog-actions">${record.status==='preview'?button('access-batch-execute','确认执行固定目标','primary','',actionDisabled||record.expires<=Date.now()||weeklyReset&&!counts.pending):''}${['preview','queued'].includes(record.status)?button('access-batch-cancel','取消剩余操作','text-button danger','',actionDisabled):''}${terminal&&counts.failed||record.execution_failed?button('access-batch-retry','只重试失败项（先预览）','secondary','',actionDisabled):''}${terminal&&!weeklyReset&&record.direction!=='undo'&&counts.success?button('access-batch-undo','安全撤销成功项（先预览）','secondary','',actionDisabled):''}${button('access-batch-refresh','刷新结果','secondary','',view.loading||view.busy)}</div>`;
}
async function loadAccessBatch(view,automatic=false){
 if(!currentAccessBatch(view)||view.loading||view.busy)return;view.loading=true;if(!automatic)renderAccessBatch(view);
 try{const result=await api('/api/admin/member-action-batches/'+view.id+'?after='+view.cursors[view.page]+'&limit='+dialogPageSize('access-batch'),'GET',undefined,'',view.controller.signal);if(!currentAccessBatch(view))return;if(result.id!==view.id||!Array.isArray(result.items)||!result.counts)throw Error('访问批次响应无效');view.record=result;view.error='';}
 catch(error){if(currentAccessBatch(view))view.error=error.message;}
 finally{view.loading=false;if(currentAccessBatch(view))renderAccessBatch(view);}
 if(currentAccessBatch(view)&&!view.error&&['completed','cancelled'].includes(view.record?.status))syncBatchMembers(view,currentAccessBatch,renderAccessBatch,false);
}
async function actAccessBatch(action){
 const view=accessBatchView;if(!currentAccessBatch(view)||view.loading||view.busy||view.error||view.syncing||view.syncError)return;
 view.busy=true;view.executing=action==='execute';renderAccessBatch(view);
 try{
  const result=await api('/api/admin/member-action-batches/'+view.id+(action==='cancel'?'':'/'+action),action==='cancel'?'DELETE':'POST',action==='cancel'?undefined:{},'',view.controller.signal);
  if(!currentAccessBatch(view))return;
  if(['retry','undo'].includes(action)){if(result.no_retry_needed){toast('没有需要重试的失败项');}else return await openAccessBatch(result.id);}
  view.busy=false;await loadAccessBatch(view);
 }catch(error){
  if(!currentAccessBatch(view))return;
  if(action==='execute'&&(error instanceof TypeError||[502,503,504].includes(error.status))){
   view.busy=false;await loadAccessBatch(view);
   if(currentAccessBatch(view)&&!view.error&&view.record?.status==='preview')toast(error.message);
  }else view.error=error.message;
 }finally{view.busy=false;view.executing=false;if(currentAccessBatch(view))renderAccessBatch(view);}
}
async function openAccessHistory(before=''){
 modal('<h2>近7天访问操作记录</h2><div id="access-history-content">正在读取…</div>',true);const view={epoch:authEpoch,dialog:dialogVersion,controller:new AbortController()};typeController=view.controller;historyListView={...view,kind:'access-history'};
 try{const result=await api('/api/admin/member-action-batches?'+new URLSearchParams({limit:dialogPageSize('access-history'),...(before?{before}:{})}),'GET',undefined,'',view.controller.signal);if(!typeCurrent(view))return;$('#access-history-content').innerHTML=`${result.items.map(row=>`<article class="member-key-card"><p>${beijingDate(row.created)} · ${esc(accessResultLabels[row.status]||row.status)} · ${row.operation.kind==='weekly_limit_reset'?'批量重置 7 天限额':row.operation.kind==='key_renewal'?(row.operation.target==='members'?'批量续期key':'Key续期'):row.operation.enabled?'恢复员工':'停用员工'} · ${fmt(row.members)} 人</p>${button('access-batch-open','查看固定目标与结果','secondary',row.id)}</article>`).join('')||empty('暂无记录')}<div class="pager">${before?button('access-history','返回最新','secondary'):''}${result.has_more?button('access-history','更早一页','secondary',result.before):''}${pageSizeControl('access-history',dialogPageSize('access-history'))}</div>`;}catch(error){if(typeCurrent(view))$('#access-history-content').textContent=error.message;}
}

function testSubscriptionOptions(directory){
 const accounts=directory?.accounts??state?.testSubscriptions??[];
 const unavailable=testSubscriptionAccount&&!accounts.some(account=>account.id===testSubscriptionAccount);
 const automatic=directory?.loading?'正在读取订阅账号…':directory?.failed?'自动分配（账号读取失败）':'自动分配';
 return `<option value="">${automatic}</option>${unavailable?`<option value="${esc(testSubscriptionAccount)}" selected disabled>已选账号当前不可用</option>`:''}${accounts.map(({id,name})=>`<option value="${esc(id)}" ${id===testSubscriptionAccount?'selected':''}>${esc(name)}</option>`).join('')}`;
}
function testSubscriptionControl(){
 if(!companyPoolAvailable()||!platformEnabled('openai'))return '';
 const directory=testSubscriptionDirectory?.epoch===authEpoch?testSubscriptionDirectory:null;
 return `<label>订阅账号<select id="test-subscription-account" ${sending?'disabled':''}>${testSubscriptionOptions(directory)}</select></label><span id="test-subscription-retry">${directory?.failed?button('retry-test-subscriptions','重试读取订阅账号','text-button'):''}</span>`;
}
async function loadTestSubscriptions({retry=false}={}){
 if(!companyPoolAvailable()||!platformEnabled('openai')||tab!=='playground'||connectionView!=='test')return;
 const prior=testSubscriptionDirectory;
 if(prior?.epoch===authEpoch&&(prior.loading||!retry&&Date.now()-prior.completedAt<60000))return;
 const read={epoch:authEpoch,loading:true};testSubscriptionDirectory=read;
 const sync=()=>{
  if(testSubscriptionDirectory!==read||read.epoch!==authEpoch||!companyPoolAvailable()||tab!=='playground'||connectionView!=='test')return;
  const select=$('#test-subscription-account'),retryNode=$('#test-subscription-retry');
  if(select)select.innerHTML=testSubscriptionOptions(read);
  if(retryNode)retryNode.innerHTML=read.failed?button('retry-test-subscriptions','重试读取订阅账号','text-button'):'';
 };
 sync();
 try{
  const value=await api('/api/admin/state?view=accounts-meta&people=none');
  if(!Array.isArray(value.testSubscriptions))throw Error('订阅账号列表响应无效');
  read.accounts=value.testSubscriptions;
 }catch{read.failed=true;}
 finally{read.loading=false;read.completedAt=Date.now();sync();}
}
function setTestKey(value){
 const key=value.trim();
 if(key===testKey)return;
 testKey=key;testDirectoryVersion++;testModels=[];chatModel='';chat=[];chatSession='';
}
function testSubscriptionHeaders(subscription){
 return subscription?{'X-Harbor-Department':'global','X-Harbor-Test-Subscription':subscription}:undefined;
}
async function checkKey(){
 setTestKey($('#test-key').value);
 if(!testKey){toast('请填写员工 Key');return false;}
 if(testCatalogRead?.version===testDirectoryVersion)return testCatalogRead.promise;
 const key=testKey,epoch=authEpoch,version=++testDirectoryVersion;
 const subscription=companyPoolAvailable()&&platformEnabled('openai')?testSubscriptionAccount:'';
 const current=()=>epoch===authEpoch&&version===testDirectoryVersion&&tab==='playground'&&$('#test-key')?.value.trim()===key;
 const read={version};
 testCatalogRead=read;
 read.promise=(async()=>{
 const quota=api('/api/me','GET',undefined,key).then(value=>({value}),error=>({error}));
 const entries=[];
 if(platformEnabled('openai'))entries.push(['responses',api('/v1/models?catalog=harbor-web','GET',undefined,key,undefined,undefined,testSubscriptionHeaders(subscription))]);
 if(!subscription&&platformEnabled('gemini'))entries.push(['platform',api('/v1/platform/models','GET',undefined,key)]);
 const catalogs=await Promise.allSettled(entries.map(([,read])=>read));
 if(testCatalogRead===read)testCatalogRead=null;
 if(current()){
  const allowed=[];
  for(const [index,result] of catalogs.entries()){
   if(result.status!=='fulfilled'||!Array.isArray(result.value?.data))continue;
   const route=entries[index][0];
   for(const row of result.value.data){
    if(!(route==='responses'&&row.owned_by==='external_api')&&(!platformModelEnabled(row.id)||!(route==='platform'?visiblePlatformModel(row.id):visibleCodexModel(row.id)))||!row.id||row.id==='codex'||allowed.some(item=>item.id===row.id))continue;
    allowed.push({id:row.id,route});
   }
  }
  testModels=allowed;
  if(!allowed.some(row=>row.id===chatModel)){chatModel=allowed[0]?.id||'';chat=[];chatSession='';}
  render();
  if(!allowed.length)toast(catalogs.find(r=>r.status==='rejected')?.reason?.message||'当前 Key 没有可用模型');
 }
 void quota.then(usage=>{
  if(!current())return;
  const m=usage.value;$('#my-quota').textContent=usage.error?usage.error.message:`${m.name}：此 Key 滚动7天 ${referenceTotal(m.keyStandard)} 参考消耗USD${referenceCoverage(m.keyStandard)?' · '+referenceCoverage(m.keyStandard):''}`;
 });
 return current()&&testModels.length>0;
 })();
 render();
 return read.promise;
}
async function sendChat(e){
 e.preventDefault();setTestKey($('#test-key').value);const content=$('#prompt').value.trim();
 if(!testKey)return toast('请填写员工 Key');if(!content||sending)return;
 if(!testModels.some(({id})=>platformModelEnabled(id))){
  draft=content;
  if(!await checkKey()||sending||$('#prompt')?.value.trim()!==content)return;
 }
 const model=testModels.find(row=>row.id===chatModel);
 if(!model||!platformModelEnabled(model.id)||!['responses','platform'].includes(model.route))return toast('请选择模型');
 testDirectoryVersion++;
 const subscription=companyPoolAvailable()&&platformEnabled('openai')?testSubscriptionAccount:'';
 if(subscription&&model.route!=='responses')return toast('指定订阅账号仅支持 Responses 模型');
 const epoch=authEpoch,key=testKey;draft=content;sending=true;let appended=false;
 const current=()=>epoch===authEpoch&&key===testKey;
 try{
  chat.push({role:'user',content});appended=true;draft='';render();
  let text,feedback='完成';
  if(model.route==='responses'){
   // Shared client identity pins subsequent turns; Responses expects full input history.
   if(!chatSession){
    const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
    const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
    chatSession=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
   }
   const r=await api('/v1/responses','POST',{model:model.id,input:chat,store:false,stream:false,prompt_cache_key:chatSession},key,undefined,undefined,testSubscriptionHeaders(subscription));
   if(!current())return;
   text=(r.output||[]).filter(item=>item.type==='message'&&item.role==='assistant').flatMap(item=>(item.content||[]).map(part=>part.type==='output_text'?part.text:part.type==='refusal'?part.refusal:'')).filter(Boolean).join('\n')||r.output_text;
  }else{
   const r=await api('/v1/platform/chat/completions','POST',{model:model.id,messages:chat,stream:false,...(chatSession?{session_id:chatSession}:{})},key);
   if(!current())return;
   chatSession=r.session_id;text=r.choices?.[0]?.message?.content;
   feedback='完成 · '+referenceTotal(r.harbor_standard_usage)+' Standard参考USD · '+referenceState(r.harbor_standard_usage?.state);
  }
  if(typeof text!=='string'||!text.trim())throw Error('请求已结束，未收到文本回复');
  chat.push({role:'assistant',content:text});toast(feedback);
 }catch(err){if(current()){if(appended)chat.pop();draft=content;toast(err.message+'；输入已保留');}}
 finally{sending=false;if(admin&&current())await refresh(false);if(tab==='playground'&&current())render();}
}

document.addEventListener('click',async e=>{
  const nav=e.target.closest('[data-tab]');if(nav)return setTab(nav.dataset.tab);
  const el=e.target.closest('[data-action]');if(!el)return;const action=el.dataset.action,identifier=el.dataset.id,actionEpoch=authEpoch,actionDialog=dialogVersion,actionFromDialog=dialogOpen(),actionCurrent=()=>admin&&actionEpoch===authEpoch&&actionDialog===dialogVersion&&(!actionFromDialog||dialogOpen());const operation={epoch:actionEpoch,navigation:navigationVersion,dialog:actionDialog,ownsDialog:false};activeActionContext=operation;Promise.resolve().then(()=>{if(activeActionContext===operation)activeActionContext=null;});const settings=el.closest?.('.management-settings');if(settings)settings.open=false;if(action!=='close')foregroundButton(el,true);
  try{
    if(action==='quota-notice-template'&&companyOverview()){
      const path='/api/admin/quota-notice-template',template=await api(path);
      if(!actionCurrent()||!companyOverview())return;
      return formModal('额度提醒文案','','<label>标题与正文<textarea name="text" rows="8" maxlength="1600" required>'+esc(template.text)+'</textarea></label><p>可用字段：{balance}、{next_reset}、{models}、{reasoning}、{recommendation}。保存后下一条提醒使用新版。</p>',async(form,current)=>{
        await api(path,'PATCH',{text:form.get('text'),expected_version:template.version});
        if(current()){close();toast('额度提醒文案已保存');}
      });
    }
    if(action==='session-verify')return retrySessionVerification();
    if(action==='session-relogin'){endUnverifiedSession();return;}
    if(managementSecretPending&&(action==='close'||action.startsWith('department-')))return toast('请等待管理 Key 生成完成');
    if(action.startsWith('department-'))return await departmentAction(action,identifier);
    if(action==='account-reset-credit')return await openResetCredit(identifier);
    if(action==='file-routing-settings')return openFileRoutingSettings();
    if(action==='company-pool-add')return openCompanyPoolCreation();
    const editablePublic=companyAccountActions.has(action)&&companyPoolAccount(identifier)||
      companyPackageActions.has(action)&&companyPackageManagement();
    if(companyOverview()&&departmentBusinessActions.has(action)&&!editablePublic)return;
    if(globalDepartmentView()&&departmentBusinessActions.has(action)&&!editablePublic)return await chooseBusinessDepartment(action,identifier);
    if(action==='download-codex-setup'){el.disabled=true;return await downloadCodexSetup(identifier);}
    if(action==='download-platform-guide')return downloadPlatformGuide();
    if(action==='platform-access')return openPlatformAccess();
    if(action==='pool-key-settings')return openPoolKeySettings();
    if(action==='gemini-pool-weights')return openGeminiPoolWeights();
    if(action==='account-pool-settings')return openAccountPoolSettings();
    if(action==='session-counts-retry'){
      const retry=sessionCountRetries.get(state),signal=stateReadController?.signal;
      if(admin&&tab==='sessions'&&retry&&signal&&!sessionsLoading)return await loadSessionListCounts(retry.params,state,signal);
      return;
    }
    if(action==='retry-workspace')return await refresh();
    if(action==='retry-team-directory')return await loadOverviewTeams({retry:true});
    if(action==='retry-test-subscriptions')return await loadTestSubscriptions({retry:true});
    if(action.startsWith('extra-'))return await handleExtraAction(action,identifier);
    if(action.startsWith('pricing-'))return await pricingAction(action,identifier);
    if(action==='connection-view'){if(sending)return toast('请等待当前请求完成');if(!admin||!['guide','test','history',...(canManageDepartments()?['departments']:[])].includes(identifier))return;if(identifier==='history'){if(canReadSystemHistory())return setTab('history');return;}if(dialogNeedsCleanup||dialogOpen())close();departmentPage?.usageRead?.abort();navigationVersion++;connectionView=identifier;if(tab!=='playground')return setTab('playground');render();return;}
    if(action==='request-statistics-tab'){const fromRecordings=companyOverview()&&recordView==='recordings';if(!['list','model','member_name'].includes(identifier)||tab!=='requests'||recordView!=='requests'&&!fromRecordings)return;const staleQuery=!!requestsResolvedQuery&&requestsResolvedQuery!==requestsPendingQuery;if(requestStatisticsTab===identifier&&!staleQuery&&!fromRecordings)return;if(dialogNeedsCleanup||dialogOpen())close();navigationVersion++;if(fromRecordings){stopRecordingPage();recordView='requests';reconcilePageReadDependencies();syncPageReadFeedback();}requestStatisticsTab=identifier;const visible=new Set(requestFilterFields());let changed=false;for(const field of ['member','model','type','device','outcome','status'])if(!visible.has(field)&&requestsFilters[field]){requestsFilters[field]='';changed=true;}for(const [flag,field] of [['member_missing','member'],['model_missing','model']])if(!visible.has(field)&&requestsFilters[flag]){delete requestsFilters[flag];changed=true;}if(changed||staleQuery||requestsLoading||identifier==='list'&&requestsData?.listLoaded===false||identifier!=='list'&&!requestsData?.summary)return await loadRequests('',{preservePage:!changed,reuseSummary:!changed});render();return;}
    if(action==='request-group-page'){if(tab!=='requests'||recordView!=='requests'||requestsLoading)return;const [name,value]=identifier.split(':'),page=Number(value);if(!['model','member_name'].includes(name)||name!==requestStatisticsTab||!Number.isInteger(page)||page<1)return;const rows=requestGroupRows(requestsData,name);if(!rows||page>Math.max(1,Math.ceil(rows.length/requestGroupPageSizes[name])))return;requestGroupPages[name]=page;render();return;}
    if(action==='requests-reload')return await loadRequests();
    if(action==='requests-page'){if(requestsLoading||!requestsData)return;const page=Number(identifier),p=requestsData.pagination,hasNext=p.nextCursor===undefined?p.page<p.totalPages:!!p.nextCursor;if(!Number.isInteger(page)||page<1||page>p.page&&(page!==p.page+1||!hasNext))return;requestsFilters.page=page;return await loadRequests('',{preservePage:true,pageTurn:true});}
    if(action==='record-view'){if(!['sessions','usage','requests',...(canReadUsageTypes()?['types']:[]),...(canManageRecordingPage()&&state?.capabilities?.recordingHistory?['recordings']:[])].includes(identifier))return;if(identifier==='sessions')return setTab('sessions');if(identifier==='requests'&&companyOverview())requestStatisticsTab='list';if(tab!=='requests'){recordView=identifier;return setTab('requests');}if(dialogNeedsCleanup||dialogOpen())close();navigationVersion++;stopRecordingPage();stopTypeStatistics();stopPeople();stopRequestReads();recordView=identifier;reconcilePageReadDependencies();syncPageReadFeedback();historyVersion++;historyLoading=false;requestsVersion++;requestsLoading=false;if(identifier==='recordings')resetRecordingPage();render();if(identifier==='recordings')return;if(identifier==='types'){void loadTypeCatalog();return await loadTypeStatistics();}if(identifier==='requests'&&state?.capabilities?.typeStatistics)void loadTypeCatalog();if(identifier==='requests')return await loadRequests('',{preservePage:true});if(identifier==='usage'&&pagedPeople())return await loadKeyUsage();return;}
    if(action==='trend-period'){trendPeriod=identifier==='30'?30:60;render();document.querySelector('[data-action="trend-period"][aria-pressed="true"]')?.focus?.();return;}
    if(action==='trend-retry'){if(currentTrend())trendRead.revision=-1;refreshOverviewMetrics();return;}
    if(action==='overview-quota-retry')return await loadOverviewQuota({retry:true});
    if(action==='overview-counts-retry'){overviewCountsKey='';return await loadOverviewCounts();}
    if(action==='overview-cost-retry'){overviewCostKey='';return await loadOverviewCost();}
    if(action==='history-reload')return await loadHistory();
    if(action==='history-reset'){historyFilters={kind:'audit',page:1,pageSize:20,action:'',account:'',session:'',start:'',end:''};return await loadHistory();}
    if(action==='history-page'){if(historyLoading)return;historyFilters.page=Number(identifier);return await loadHistory();}
    if(['routing-history','nightly-history'].includes(action)&&!canReadSystemHistory())return;
    if(action==='routing-history'){close();stopRecordingPage();stopTypeStatistics();stopPeople();stopRequestReads();requestsVersion++;requestsLoading=false;tab='history';historyFilters={...historyFilters,kind:'audit',action:'balancing.weights.auto',page:1};historyData=null;render();return await loadHistory();}
    if(action==='history-detail'){const r=historyData?.rows.find(x=>x.id===identifier);if(!r)return toast('历史记录已更新，请重新选择');return modal(`<h2>${esc(actionLabels[r.action]||r.action)}</h2><p>${date(r.at)}</p><div class="notice history-description">${esc(historyText(r))}</div>${r.clientSession||r.session?`<p class="mono">会话：${esc(r.clientSession||r.session)}</p>`:''}${r.detail.basis?`<p class="hint">计算依据时间：${beijingDate(r.detail.basis.at)}（北京时间）</p><div class="table-wrap"><table><thead><tr><th>账号</th><th>当时剩余</th><th>距重置</th><th>预算值</th><th>计算权重</th></tr></thead><tbody>${r.detail.basis.accounts.map(a=>`<tr><td>${esc(historyName(a.id))}</td><td>${decimal(a.remaining)}%</td><td>${a.hours===null?'—':a.hours.toFixed(2)+'h'}</td><td>${a.score===null?'—':a.score.toFixed(2)}</td><td>${esc(weightPercent(a.weight))}</td></tr>`).join('')}</tbody></table></div>`:''}<div class="dialog-actions">${button('close','关闭','primary')}</div>`,true);}
    if(action==='routing-explanation'){modal('<h2>调度依据</h2><p>正在读取…</p>',true);const version=dialogVersion,epoch=authEpoch,r=await api('/api/admin/balancing/explanation');if(admin&&epoch===authEpoch&&version===dialogVersion&&dialogOpen())$('#modal-content').innerHTML=routingExplanation(r);return;}
    if(action==='nightly-history'&&state.capabilities?.pagedHistory)return openNightlyHistory(identifier);
    if(action==='history-revision-prev'||action==='history-revision-next'){const view=planningPreview;if(!currentPlanningPreview(view)||view.busy||!view.history||!view.run?.revisionAware)return;const revision=action==='history-revision-prev'?view.run.previousRevision:view.run.nextRevision;if(revision!==null&&revision!==undefined)return openNightlyHistory(view.day,revision);return;}
    if(action==='nightly-history'){modal('<h2>定时批次</h2><p>正在读取…</p>',true);const version=dialogVersion,epoch=authEpoch,r=await api('/api/admin/history/nightly/'+identifier);if(admin&&epoch===authEpoch&&version===dialogVersion&&dialogOpen())$('#modal-content').innerHTML=nightlyHistory(r);return;}
    if(action==='usage-help')return downloadPlatformGuide();
    if(action==='close')return close();if(action.startsWith('go-'))return setTab(action.slice(3));
    if(tab==='members'&&membersRefreshStale&&['members-toggle-select','members-select-page','members-select-all','members-configure-selected','members-configure-type','members-access-enable','members-access-disable','members-renew-keys','members-reset-weekly-limits'].includes(action))return;
    if(action==='members-toggle-select'){if(membersLoading)return;const row=membersData?.rows.find(row=>row.id===identifier);if(!row)return;if(memberSelection.has(identifier))memberSelection.delete(identifier);else memberSelection.set(identifier,{id:row.id,access_version:row.access_version,usage_type_version:row.usage_type_version,defaults_version:row.defaults_version});render();return;}
    if(action==='members-reload')return loadMembers();
    if(action==='members-page'){if(membersLoading)return;const page=Number(identifier);if(!Number.isInteger(page)||page<1||page>(membersData?.pagination.totalPages||1))return;memberFilters.page=page;return loadMembers();}
    if(action==='members-select-page'){if(membersLoading)return;const rows=membersData?.rows||[],all=rows.length&&rows.every(row=>memberSelection.has(row.id));for(const row of rows){if(all)memberSelection.delete(row.id);else memberSelection.set(row.id,{id:row.id,access_version:row.access_version,usage_type_version:row.usage_type_version,defaults_version:row.defaults_version});}render();return;}
    if(action==='members-clear-selection'){memberSelection.clear();render();return;}
    if(action==='members-select-all')return selectFilteredMembers();
    if(action==='members-configure-selected'){if(!memberSelection.size)return toast('请先选择员工');return configureMemberBatch({member_ids:[...memberSelection.keys()],member_versions:[...memberSelection.values()].map(({id,usage_type_version,defaults_version})=>({id,usage_type_version,defaults_version}))},memberFilters.typeId==='unclassified'?'':memberFilters.typeId);}
    if(action==='members-configure-type'){if(!memberFilters.typeId||memberFilters.typeId==='unclassified')return;return configureMemberBatch({type_id:memberFilters.typeId},memberFilters.typeId);}
    if(action==='member-key-page'){const [id,page]=identifier.split(':');return memberDetail(id,Number(page));}
    if(action==='key-usage-page'){const page=Number(identifier);if(!Number.isInteger(page)||page<1||page>(keyUsageData?.pagination.totalPages||1))return;keyUsagePage=page;return loadKeyUsage();}
    if(action==='member-batch-history')return openMemberBatchHistory(identifier||'');
    if(action==='member-batch-open')return openMemberBatch(identifier);
    if(['apply-member-type','archive-member-type','type-history'].includes(action)&&typeManagementDirty(identifier))return toast('请先保存当前修改，再执行此操作');
    if(action==='apply-member-type')return configureMemberBatch({type_id:identifier},identifier);
    if(action==='member-batch-settings'){const member=knownMember(identifier);if(!member)return toast('员工已变化');return configureMemberBatch({member_ids:[identifier]},member.usage_type_id||'',{overwriteExceptions:true});}
    if(action==='member-batch-refresh')return loadMemberBatch(memberBatchView);
    if(action==='member-batch-next'||action==='member-batch-prev')return turnMemberBatch(action==='member-batch-next');
    if(action==='member-batch-execute'||action==='member-batch-retry'||action==='member-batch-undo'||action==='member-batch-cancel')return actMemberBatch(action.slice(13));
    if(action==='type-history')return openTypeHistory(identifier);
    if(action==='type-history-reload')return loadTypeHistory(typeHistoryView);
    if(action==='type-history-prev'||action==='type-history-next'){const view=typeHistoryView;if(!currentTypeHistory(view)||view.loading||view.busy)return;if(action==='type-history-next'){if(!view.data?.has_more)return;view.cursors[view.page+1]=view.data.after;view.page++;}else{if(!view.page)return;view.page--;}return loadTypeHistory(view);}
    if(action==='type-history-restore')return previewTypeRestore(identifier);
    if(action==='member-types'){if(typeEditor?.management&&typeManagementDirty(typeEditor.type.id))return toast('请先保存修改，或关闭弹窗放弃草稿');return openUsageTypes();}
    if(action==='create-member-type')return openUsageTypes('type-create');
    if(action==='edit-member-type-metadata')return openUsageTypes('metadata',identifier);
    if(action==='archive-member-type')return openUsageTypes('archive',identifier);
    if(action==='toggle-archived-types'){usageTypesShowArchived=!usageTypesShowArchived;return openUsageTypes();}
    if(action==='edit-member-type'||action==='manage-member-type')return openUsageTypes('edit',identifier);
    if(action==='change-member-type')return openUsageTypes('change',identifier);
    if(action==='type-limit-add'||action==='type-limit-remove')return changeTypeLimitRows(action,identifier);
    if(action==='type-editor-reload')return reloadTypeEditor();
    if(action==='create-member'&&state?.capabilities?.memberTypes)return openUsageTypes('create');
    if(action==='create-member'){const consumptionEnabled=supportsConsumptionPolicy();return formModal('创建员工 Key','',`<label>员工名称<input name="name" placeholder="例如：张同事" maxlength="60" required></label>${expirationFields}${modelPolicyFields()}${consumptionPolicyFields()}`,async f=>{const epoch=authEpoch;const r=await api('/api/admin/members','POST',{name:f.get('name'),quota:null,expires:expiresFrom(f),allowed_models:modelPolicyValue(f),...consumptionPolicyBody(f,undefined,consumptionEnabled)});await refresh();if(epoch===authEpoch)showSecret(r.secret,{keyId:r.keyId});});}
    if(action==='member-devices')return openDevices(identifier);
    if(action==='key-devices'){const key=knownKey(identifier);if(key)return openDevices(key.member_id,key.id);return;}
    if(action==='device-return-member')return memberDetail(identifier);
    if(action==='device-copy-invite'){const value=$('#device-invitation')?.dataset.copyValue;if(!value)throw Error('设备邀请尚未加载，请重新打开后复制');await copyKey(value,'设备邀请');toast('邀请已复制');return;}
    if(action==='device-reload')return loadDevices(deviceView);
    if(action==='device-page'){const view=deviceView;if(!deviceCurrent(view)||view.loading||view.busy||view.error)return;view.page=Number(identifier);return loadDevices(view);}
    if(action==='device-key-policy')return editKeyDevicePolicy();
    if(action.startsWith('device-scope-'))return deviceView?.scopeAction?.(action,identifier);
    if(action.startsWith('device-'))return await editDevice(action,identifier);
    if(action==='members-access-disable'||action==='members-access-enable')return previewMemberAccess(action==='members-access-enable');
    if(action==='key-renew-select'){const key=knownKey(identifier);if(!key)return;keyRenewalSelection.has(identifier)?keyRenewalSelection.delete(identifier):keyRenewalSelection.set(identifier,{id:key.id,access_version:key.access_version,model_policy_version:key.model_policy_version});return renderMemberDetail(key.member_id);}
    if(action==='keys-clear-selection'){keyRenewalSelection.clear();if(memberDetailData?.member)return renderMemberDetail(memberDetailData.member.id);return;}
    if(action==='members-renew-keys')return previewKeyRenewal(true);
    if(action==='members-reset-weekly-limits')return previewWeeklyLimitReset();
    if(action==='keys-renew-selected')return previewKeyRenewal();
    if(action==='access-history')return openAccessHistory(identifier);
    if(action==='access-batch-open')return openAccessBatch(identifier);
    if(action==='access-batch-refresh')return loadAccessBatch(accessBatchView);
    if(action==='access-batch-page'){const view=accessBatchView;if(!currentAccessBatch(view)||view.loading||view.busy||view.error)return;if(identifier==='next'){if(!view.record.has_more)return;view.cursors[view.page+1]=view.record.after;view.page++;}else if(view.page)view.page--;return loadAccessBatch(view);}
    if(action.startsWith('access-batch-'))return actAccessBatch(action.slice(13));
    if(action==='requests-device'){requestsFilters.device=identifier;requestsFilters.page=1;return loadRequests();}
    if(action==='type-statistics-reload'){void loadTypeCatalog();return loadTypeStatistics();}
    if(action==='type-statistics-page'){if(typeStatisticsLoading||!typeStatisticsData)return;activeTypeStatisticsFilters().page=Number(identifier);return loadTypeStatistics();}
    if(action==='type-statistics-drill')return drillTypeRequests(identifier);
    if(action==='requests-clear-scope'){requestsFilters={member:'',model:'',status:'',device:'',type:'',outcome:'',page:1,pageSize:requestsFilters.pageSize};return loadRequests();}
    if(action==='recording-admin-tab'){if(!['query','exports'].includes(identifier)||!recordingAdminVisible())return;stopRecordingPage();recordingAdminTab=identifier;render();if(identifier==='exports')return loadRecordingExportList(true);return;}
    if(action==='recording-admin-status')return loadRecordingAdminStatus();
    if(action==='recording-query-clear'){invalidateRecordingQuery();recordingAdminFilters={q:'',source:'current',session:'',member:'',memberLabel:'',type:'',model:'',outcome:'',device:'',range:'7'};render();return;}
    if(action==='recording-query-page'){if(recordingAdminLoading||!recordingAdminData)return;if(identifier==='next'){if(!recordingAdminData.has_more||!recordingAdminData.next)return;recordingAdminCursors[recordingAdminPage+1]=recordingAdminData.next;recordingAdminPage++;}else if(recordingAdminPage)recordingAdminPage--;return loadRecordingAdminQuery();}
    if(action==='recording-choose-member'){if(recordingAdminVisible())return openRecordingMemberPicker();return;}
    if(action==='recording-clear-member'){recordingMemberPicker?.controller.abort();recordingMemberPicker=null;delete recordingAdminFilters.member_missing;recordingAdminFilters.member='';recordingAdminFilters.memberLabel='';invalidateRecordingQuery();render();return;}
    if(action==='recording-member-search'){const view=recordingMemberPicker;if(recordingMemberCurrent(view))return openRecordingMemberPicker($('#recording-member-search').value);return;}
    if(action==='recording-member-page'){const view=recordingMemberPicker;if(recordingMemberCurrent(view))return openRecordingMemberPicker(view.q,Number(identifier));return;}
    if(action==='recording-member-select'){const view=recordingMemberPicker,row=view?.data?.rows.find(row=>row.id===identifier);if(recordingMemberCurrent(view)&&row){recordingAdminFilters.member=row.id;recordingAdminFilters.memberLabel=row.name;delete recordingAdminFilters.member_missing;recordingMemberPicker.controller.abort();recordingMemberPicker=null;invalidateRecordingQuery();render();}return;}
    if(action==='recording-document'){const row=recordingAdminData?.items[Number(identifier)];return showRecordingDocument(row);}
    if(action==='recording-document-source'){const view=recordingDocumentView;if(!view||!recordingDialogCurrent(view)||view.busy||!['current','context'].includes(identifier)||identifier==='context'&&!state?.capabilities?.recordingContext)return;if(view.source===identifier)return;view.source=identifier;view.items=[];view.after=0;view.contextAfter={component:0,part:0};view.stale=false;view.state='pending';view.error='';view.expires=null;return loadRecordingDocument(view,true);}
    if(action==='recording-document-more')return loadRecordingDocument(recordingDocumentView);
    if(action==='recording-document-reload')return loadRecordingDocument(recordingDocumentView,true);
    if(action==='recording-document-rebuild'){const view=recordingDocumentView;if(!view||!recordingDialogCurrent(view)||view.busy)return;view.busy=true;renderRecordingDocument(view);try{await api('/api/admin/recordings/rebuild','POST',{request_id:view.id},'',view.controller.signal);if(recordingDocumentView===view&&recordingDialogCurrent(view)){view.indexPending=true;view.error='';toast('已请求后台重新整理；不会恢复缺失或过期正文');}}catch(error){if(recordingDocumentView===view&&recordingDialogCurrent(view))view.error=error.message;}finally{view.busy=false;if(recordingDocumentView===view&&recordingDialogCurrent(view))renderRecordingDocument(view);}return;}
    if(action==='recording-session')return openRecordingSession(identifier);
    if(action==='requests-export-structured')return createRecordingExport(true);
    if(action==='company-request-export')return await previewCompanyRequestExport();
    if(action==='recording-export-create')return createRecordingExport();
    if(action==='recording-export-open')return openRecordingTask(identifier);
    if(action==='recording-export-list-reload')return loadRecordingExportList(true);
    if(action==='recording-export-list-page'){if(recordingExportListLoading||!recordingExportList)return;if(identifier==='next'){if(!recordingExportList.next_cursor)return;recordingExportListCursors[recordingExportListPage+1]=recordingExportList.next_cursor;recordingExportListPage++;}else if(recordingExportListPage)recordingExportListPage--;return loadRecordingExportList();}
    if(action==='recording-export-task-refresh')return loadRecordingTask(recordingTaskView);
    if(action==='recording-export-cancel')return cancelRecordingExport();
    if(action==='recording-export-download')return downloadRecordingExport();
    if(action==='history-archive')return openHistoryArchive(identifier);
    if(action==='recording-retention-settings')return openRecordingRetention();
    if(action==='recording-retention-confirm')return confirmRecordingRetention();
    if(action==='recording-retention-refresh')return loadRecordingRetention(recordingRetentionView);
    if(action==='recording-retention-repreview'){const view=recordingRetentionView;if(recordingDialogCurrent(view))return openRecordingRetention(view.plan.days);return;}
    if(action==='account-pool-list'){
      if(tab!=='accounts'||!accountPoolTabs().some(([id])=>id===identifier)||identifier===accountPoolFilters.list)return;
      accountPoolFilters={...accountPoolFilters,list:identifier,q:'',package:'',status:'',quota:'',issue:'',page:1};
      render();return;
    }
    if(action==='account-pool-page'){accountPoolFilters.page=Number(identifier);$('#account-pool-results').innerHTML=loadingRegion(packagePoolTable(),pageRefreshing(),'正在读取账号状态…');void loadExtraPool();return;}
    if(action==='package-catalog')return openPackageCatalog();
    if(action==='package-policy')return openPackagePolicy();
    if(action==='package-policy-page'){const view=packagePolicyView;if(packageCurrent(view)&&!view.busy&&view.coverage){view.page=Number(identifier);renderPackagePolicy(view);}return;}
    if(action==='package-template-new')return openPackageEditor();
    if(action==='package-template-edit')return openPackageEditor(identifier);
    if(action==='package-editor-read-version')return readCurrentPackageTemplate();
    if(action==='package-window-add'||action==='package-window-remove'||action==='package-unit-add'||action==='package-unit-remove')return editPackageRows(action,identifier);
    if(action==='package-target-toggle'||action==='package-override-toggle'||action==='package-target-clear'||action==='package-target-page'){const view=packageEditorView;if(!packageCurrent(view)||view.busy)return;capturePackageEditor(view);if(action==='package-target-toggle'){const account=packageEditorAccounts().find(row=>row.id===identifier);if(view.targets.has(identifier)){view.targets.delete(identifier);view.overwrites.delete(identifier);}else if(account&&packageTargetCompatible(account,view.draft))view.targets.add(identifier);}if(action==='package-override-toggle'&&view.targets.has(identifier)){view.overwrites.has(identifier)?view.overwrites.delete(identifier):view.overwrites.add(identifier);}if(action==='package-target-clear'){view.targets.clear();view.overwrites.clear();}if(action==='package-target-page')view.targetPage=Number(identifier);renderPackageEditor(view);return;}
    if(action==='package-preview-apply')return applyPackagePreview();
    if(action==='package-preview-back')return returnPackagePreviewDraft();
    if(action==='package-account')return openAccountPackage(identifier);
    if(action==='package-account-advanced')return openAccountPackage(identifier,{advanced:true});
    if(action==='package-account-read')return rereadAccountPackage();
    if(action==='create-account'&&platformEnabled('openai')&&state?.capabilities?.accountPackages)return openPackageAccountCreation();
    if(action==='member-detail')return memberDetail(identifier);
    if(action==='member-config')return openMemberLimits(identifier,{combined:true});
    if(action==='member-config-models')return openMemberModelConfiguration(identifier);
    if(action==='member-config-models-page'){
      const [memberId,page]=identifier.split(':');
      if(memberDetailData?.member?.id!==memberId)return;
      return memberDetail(memberId,Number(page),{configureModels:true});
    }
    if(action==='member-limits')return openMemberLimits(identifier);
    if(action==='member-limit-add'||action==='member-limit-remove'){
      const editor=memberLimitEditor;if(!editor||!editor.enabled||editor.dialog!==dialogVersion||!dialogOpen())return;
      editor.rules=memberLimitRows(new FormData($('#dialog-form')),editor.shared);
      if(action==='member-limit-add'){if(editor.rules.length>=(editor.shared?2:50))return toast(editor.shared?'每日和个人7天各可配置一条':'最多50条规则');editor.rules.push(defaultLimitRule(editor.rules,editor.shared));}
      else {const index=Number(identifier);if(!Number.isInteger(index)||index<0||index>=editor.rules.length)return;editor.rules.splice(index,1);}
      return renderMemberLimits();
    }
    if(action==='edit-member'){const m=knownMember(identifier);close();return formModal('编辑员工','',`<label>名称<input name="name" value="${esc(m.name)}" required maxlength="60"></label>`,async (f,formCurrent)=>{await api('/api/admin/members/'+identifier,'PATCH',{name:f.get('name')});if(!formCurrent())return;await refresh();if(!formCurrent())return;await memberDetail(identifier);toast('已保存');},{cancelAction:'member-detail',cancelId:identifier});}
    if(action==='new-key'){
      if(pagedPeople()){const epoch=authEpoch,view=dialogVersion,owner=await api('/api/admin/members/'+identifier);if(!admin||epoch!==authEpoch||view!==dialogVersion||!dialogOpen())return;memberDetailData={...(memberDetailData?.member?.id===identifier?memberDetailData:{rows:[]}),member:owner};}else if(state?.capabilities?.memberTypes){const epoch=authEpoch,view=dialogVersion,synced=await refresh(false);if(!synced||!admin||epoch!==authEpoch||view!==dialogVersion)return;}
      const member=knownMember(identifier),inheritable=!!member?.default_models_set,consumptionEnabled=supportsConsumptionPolicy();close();formModal('新增 Key','',expirationFields+(inheritable?`<p class="hint">员工默认模型：${esc(typeModelSummary(member.default_models))}</p><label>模型来源<select name="key_model_source"><option value="inherit">沿用员工已生效默认</option><option value="custom">此Key自定义</option></select></label>`:'')+`<fieldset id="new-key-policy" ${inheritable?'disabled':''}>${modelPolicyFields(null,{suggestions:true})}</fieldset>${consumptionPolicyFields()}`,async f=>{const epoch=authEpoch,view=dialogVersion;const r=await api('/api/admin/keys','POST',{memberId:identifier,expires:expiresFrom(f),quota:null,...(Number.isSafeInteger(member?.defaults_version)?{expected_defaults_version:member.defaults_version}:{}),...(inheritable&&f.get('key_model_source')==='inherit'?{}:{allowed_models:modelPolicyValue(f)}),...consumptionPolicyBody(f,undefined,consumptionEnabled)});await refresh();if(admin&&epoch===authEpoch&&view===dialogVersion&&dialogOpen())showSecret(r.secret,{inline:true,keyId:r.keyId});},{cancelAction:'member-detail',cancelId:identifier});if(inheritable)$('[name="key_model_source"]').onchange=event=>{$('#new-key-policy').disabled=event.target.value==='inherit';};bindKeyModelSuggestions();return;
    }
    if(action==='remove-member'){const member=knownMember(identifier);if(!member)return toast('员工已变化，请刷新后重试');return modal(`<h2>删除员工及全部 Key？</h2><p>${esc(member.name)}</p><p class="hint">员工将从列表移除，全部 Key 永久失效；历史使用记录保留。</p><div class="dialog-actions">${button('member-detail','取消','secondary',identifier)}${button('confirm-remove-member','确认删除','primary',identifier)}</div>`);}
    if(action==='member-reference-reset'){
      const member=membersData?.rows.find(row=>row.id===identifier);
      if(!canResetMemberReferenceUsage()||!member)return;
      const weekly=member.limit_usage?.filter(rule=>rule.hours===168);
      if(!weekly?.length||!member.usage_limits.enabled)return;
      const memberDepartment=departmentView,first=weekly[0];
      const snapshot={confirmation:extraNonce(),expected_version:member.usage_limits.version,next_reset_at:first.next_reset_at,previous_reset_at:first.previous_reset_at};
      return formModal('重置 7 天限额',esc(member.name),
        `<p>${weekly.map(rule=>esc(memberLimitRuleLabel(rule))+' 将恢复至 '+referenceMoney(Number(rule.limit_usd))).join('<br>')}</p><p>下次自动重置为执行时间的 7 天后。参考用量保留原值。新结算从恢复后的余额扣减，部门额度继续滚动计算。</p>`,async (_,current)=>{
          if(!canResetMemberReferenceUsage()||departmentView!==memberDepartment)return;
          await api('/api/admin/members/'+encodeURIComponent(identifier)+'/usage-limits/reset','POST',snapshot);
          if(!current())return;
          close();
          const fresh=await loadMembers();
          if(admin&&departmentView===memberDepartment&&tab==='members')
            toast(fresh&&!membersData?.usagePending&&!membersData?.usageError?'7 天限额已重置':'重置已提交，请刷新核对余额');
        },{submitLabel:'重置'});
    }
    if(action==='confirm-remove-member'){const epoch=authEpoch;el.disabled=true;await api('/api/admin/members/'+identifier,'DELETE');if(!actionCurrent())return;memberSelection.delete(identifier);if(state){state.members=(state.members||[]).filter(member=>member.id!==identifier);state.keys=(state.keys||[]).filter(key=>key.member_id!==identifier);}membersData=null;memberDetailData=null;close();const version=dialogVersion;try{await refresh();}catch{if(epoch===authEpoch&&admin)toast('员工已删除，列表刷新失败，请刷新');return;}if(epoch===authEpoch&&admin&&version===dialogVersion)toast('员工及全部 Key 已删除，历史使用记录保留');return;}
    if(action==='toggle-member'){const m=knownMember(identifier);await api('/api/admin/members/'+identifier,'PATCH',{enabled:!m.enabled});if(!actionCurrent())return;close();await refresh();return toast('员工状态已更新');}
    if(action==='key-models')return openKeyPermissions(identifier);
    if(action==='toggle-key'){const k=knownKey(identifier);await api('/api/admin/keys/'+identifier,'PATCH',{enabled:!k.enabled});if(!actionCurrent())return;await refresh();if(!actionCurrent())return;return memberDetail(k.member_id);}
    if(action==='remove-key'){const k=knownKey(identifier);return modal(`<h2>删除 Key？</h2><p class="mono">${esc(k.prefix)}…</p><p class="hint">删除后此 Key 永久失效，无法恢复或重新启用；历史调用与用量记录保留。该员工的请求须先完成。继续使用时需要新增 Key。</p><div class="dialog-actions">${button('member-detail','取消','secondary',k.member_id)}${button('confirm-remove-key','确认删除','primary',identifier)}</div>`);}
    if(action==='confirm-remove-key'){const epoch=authEpoch,k=knownKey(identifier);el.disabled=true;await api('/api/admin/keys/'+identifier,'DELETE');if(!actionCurrent())return;close();const closedVersion=dialogVersion;await refresh();if(epoch!==authEpoch||!admin||closedVersion!==dialogVersion||dialogOpen())return;toast('Key 已删除，历史用量保留');return memberDetail(k.member_id);}
    if(action==='renew-key'){const key=knownKey(identifier);if(!key)return toast('Key已变化，请刷新后重试');close();return formModal('Key 有效期','',`<label>有效期<select name="days"><option value="keep">保持当前到期时间</option><option value="7">从现在起 7 天</option><option value="30">从现在起 30 天</option><option value="90">从现在起 90 天</option><option value="0">永久</option></select></label>`,async f=>{const epoch=authEpoch,view=dialogVersion;await api('/api/admin/keys/'+identifier,'PATCH',f.get('days')==='keep'?{}:{expires:expiresFrom(f)});if(!admin||epoch!==authEpoch||view!==dialogVersion)return;await refresh();if(!admin||epoch!==authEpoch||view!==dialogVersion||!dialogOpen())return;await memberDetail(key.member_id);toast('Key 已更新');},{cancelAction:'member-detail',cancelId:key.member_id});}
    if(action==='copy-key'){const key=knownKey(identifier);if(!key?.full_key)throw Error('完整 Key 未加载，请重新打开员工管理');if(await copyEmployeeKey(key.full_key,key.id))toast('已复制 Key、可用模型与限额');return;}
    if(action==='copy-secret'){if(await copyEmployeeKey($('#new-secret').textContent,$('#new-secret').dataset.keyId))toast('已复制 Key、可用模型与限额');return;}
    if(action==='use-secret'){setTestKey($('#new-secret').textContent);close();connectionView='test';setTab('playground');return;}
    if(action==='ips'||action==='key-ips'){const epoch=authEpoch,view=dialogVersion,key=action==='key-ips'?knownKey(identifier):null;const rows=await api('/api/admin/ips?member='+(key?key.member_id:identifier)+(key?'&key='+key.id:''));if(!admin||epoch!==authEpoch||view!==dialogVersion)return;return modal(`<h2>${key?'此 Key 的':'员工全部 Key 的'}来源 IP</h2><p class="hint">IP 数量不等于设备数。本机测试通常显示 127.0.0.1。</p>${rows.length?rows.map(r=>`<div class="mini-row"><div><strong class="mono">${esc(r.ip)}</strong><small>首次 ${date(r.first_seen)}<br>最近 ${date(r.last_seen)}<br>${esc(r.agent)}</small></div><span>${r.requests} 次</span></div>`).join(''):empty('暂无记录')}<div class="dialog-actions">${button('close','关闭','primary')}</div>`);}
    if(action==='routing-weights')return openSubscriptionWeights();
    if(action==='cny-estimate')return await openCnyEstimate();
    if(action==='company-pool-weights')return openSubscriptionWeights({companyPool:true});
    if(action==='routing-auto'||action==='company-pool-routing-auto'){
      const companyPool=action==='company-pool-routing-auto';
      if(companyPool&&!companyPoolAvailable())return;
      const version=Number(el.dataset.weightVersion);
      if(!Number.isSafeInteger(version)||version<0)throw Error('请重新打开权重设置');
      const base=companyPool?'/api/admin/company-pool/balancing':'/api/admin/balancing';
      await api(base+'/weights','PATCH',{mode:'auto',expected_version:version});
      if(!actionCurrent())return;
      close();await refresh();return toast('已恢复自动权重');
    }
    if(action==='company-pool-balancing-settings')return openSubscriptionWeights({companyPool:true});
    if(action==='balancing-settings'){
      const base='/api/admin/balancing',balanceState=await readAccountConfiguration('balancing-settings');
      if(!balanceState)return;
      const b=balanceState.balancing?.settings||{failover:false,nightly:false,quietMinutes:30},last=balanceState.balancing?.lastRun,transfers=balanceState.balancing?.transfers,weightedReadOnly=!!(state?.capabilities?.accountPackages&&(balanceState.balancing?.strategy?.package_policy??packagePolicyState()).enabled);
      formModal('负载均衡','',`<label>按24小时额度预算分配<select name="weighted" ${weightedReadOnly?'disabled':''}><option value="false" ${!b.weighted?'selected':''}>关闭（原策略）</option><option value="true" ${b.weighted?'selected':''}>开启</option></select></label>${weightedReadOnly?'<p class="notice">当前由既有容量策略管理，此项只读。</p>':''}<label>登录失效自动切换<select name="failover"><option value="false" ${!b.failover?'selected':''}>关闭</option><option value="true" ${b.failover?'selected':''}>开启</option></select></label><label>${'定时自动调整'}<select name="nightly"><option value="false" ${!b.nightly?'selected':''}>关闭</option><option value="true" ${b.nightly?'selected':''}>开启</option></select></label>${transfers?`<details class="balancing-transfer-editor"><summary id="balancing-transfer-title">执行时点：${esc(transfers.times.join('、'))}</summary>${transferTimeFields(transfers.times)}<button id="balancing-transfer-save" type="button" class="secondary">保存时点</button><p id="balancing-transfer-status" class="hint" role="status" aria-live="polite">${transfers.next?'下一时点：'+beijingDate(transfers.next):'定时自动调整已关闭'}</p></details>`:''}<label>静默期（分钟）<input name="quietMinutes" type="number" min="1" max="960" value="${b.quietMinutes}" required></label><p class="hint">最近执行：${last?esc(last.day)+' · '+esc(({completed:'已完成',failed:'失败',interrupted:'已中断',running:'执行中'})[last.status]||last.status):'尚未执行'}</p>${button('balancing-preview','预览分配（不修改绑定）','secondary')}`,async (f,formCurrent)=>{
       await api(base,'PATCH',{...(!weightedReadOnly?{weighted:f.get('weighted')==='true'}:{}),failover:f.get('failover')==='true',nightly:f.get('nightly')==='true',quietMinutes:Number(f.get('quietMinutes'))});if(!formCurrent())return;await refresh();if(!formCurrent())return;await openSubscriptionWeights();toast('负载均衡设置已保存');},{cancelAction:'account-pool-settings',headerActions:accountAllocationTabs('balancing')});bindBalancingForm(b,transfers,weightedReadOnly,base);return;
    }
    if(action==='planning-new')return openPlanningPreview();
    if(action==='planning-status')return pollPlanningPreview(planningPreview);
    if(action==='planning-section')return selectPlanningSection(identifier);
    if(action==='planning-page')return turnPlanningPage(identifier);
    if(action==='planning-retry'&&planningPreview?.history&&!planningPreview.retry)return openNightlyHistory(planningPreview.day);
    if(action==='planning-retry')return planningPreview?.retry?loadPlanningPage(planningPreview,planningPreview.retry):pollPlanningPreview(planningPreview);
    if(action==='balancing-preview'&&state.capabilities?.asyncPlanning)return openPlanningPreview();
    if(action==='balancing-preview'){
      el.disabled=true;const epoch=authEpoch,view=dialogVersion,result=await api('/api/admin/balancing/preview','POST',{});if(epoch!==authEpoch||!admin||view!==dialogVersion)return;
      const accountName=id=>state.accounts.find(a=>a.id===id)?.name||id;
      return modal(`<h2>定时分配预览</h2><p class="hint">按当前额度和自动权重估计，临时手动权重不参与定时计划。仅预览，不会修改绑定。窗口结束：${date(result.window.end)}。预计迁移 ${result.moves.length} 个会话，跳过 ${result.skipped.length} 项。</p>${result.summaries.map(g=>`${planningHint(g.planning)}<div class="table-wrap"><table><thead><tr><th>账号</th><th>当前负载</th><th>固定负载</th><th>分配后</th></tr></thead><tbody>${g.accounts.map(a=>`<tr><td>${esc(accountName(a))}</td><td>${referenceMoney(g.before[a])}</td><td>${referenceMoney(g.fixedLoad[a])}</td><td>${referenceMoney(g.after[a])}</td></tr>`).join('')}</tbody></table></div>`).join('')}<p class="hint">负载统一为Standard参考USD，包含历史参考消耗与同模型在途估计，不代表实际扣款或官方额度。</p>${result.moves.length?result.moves.map(m=>`<div class="mini-row"><span>${esc(sessionDisplayId(m))}</span><span>${esc(accountName(m.from))} → ${esc(accountName(m.to))}</span></div>`).join(''):empty('当前没有需要迁移的会话')}<p class="hint">忙碌、静默期内、手动排除、额度不可比或样本不足均可能跳过。长任务已计入原账号负载。</p><div class="dialog-actions">${button('close','关闭','primary')}</div>`);
    }
    if(action==='nightly-session'){const s=state.sessions.find(x=>x.id===identifier);await api('/api/admin/sessions/'+identifier,'PATCH',{nightly_enabled:!s.nightly_enabled});if(!actionCurrent())return;close();await refresh();return toast('定时调整设置已更新');}
    if(action==='sessions-filter-reset'){if(sessionsLoading)return;sessionsFilters=emptySessionFilters();sessionsPage=1;sessionsLoading=true;render();return refresh();}
    if(action==='sessions-page'){if(sessionsLoading)return;sessionsPage=Number(identifier);sessionsLoading=true;render();return refresh();}
    if(action==='session-actions'){if(sessionsLoading)return;return sessionDetail(identifier);}
    if(action==='handoff-refresh'){const view=handoffView;if(view&&currentHandoff(view)&&!view.busy){view.mode='status';view.notice='';return loadHandoff(view);}return;}
    if(action==='handoff-edit'){const view=handoffView;if(view&&currentHandoff(view)&&!view.busy&&!view.loading&&!view.error){view.mode='edit';return renderHandoff(view);}return;}
    if(action==='handoff-cancel')return cancelSessionHandoff();
    if(action==='session-cost-retry'&&sessionCostView?.id===identifier)return loadSessionCost(sessionCostView.session,sessionCostView.window);
    if(action==='company-session-reassign'){
      const view=handoffView,binding=view?.record?.binding;
      if(!currentHandoff(view)||!binding||binding.consumption_pool!=='company'||view.busy||companyOverview())return;
      view.busy=true;renderHandoff(view);
      try{
        await api('/api/admin/sessions/'+view.id,'PATCH',{reassign_company_pool:true,expected_route_version:binding.route_version});
        if(currentHandoff(view))view.notice='下一次可重放的请求将由 Harbor 选择公司池中的其他账号。';
      }catch(error){if(currentHandoff(view))view.notice=error.message;}
      finally{view.busy=false;if(currentHandoff(view))await loadHandoff(view);}
      return;
    }
    if(action==='route-session'&&state?.capabilities?.sessionHandoffs)return openSessionHandoff(identifier,true);
    if(action==='route-session'){
      const s=state.sessions.find(x=>x.id===identifier),accounts=state.accounts.filter(a=>a.kind==='codex'&&a.enabled&&a.state==='ready'&&!a.route_block);
      if(!accounts.some(a=>a.id!==s.account_id))return toast('暂无其他已连接的 Codex 账号');
      return formModal('修改绑定账号','从下一次请求起使用新账号。',`<p class="hint">当前绑定：${esc(s.account_name)}</p><label>目标账号<select name="account_id">${accounts.map(a=>`<option value="${esc(a.id)}" ${a.id===s.account_id?'selected':''}>${esc(a.name)}</option>`).join('')}</select></label>`,async (f,formCurrent)=>{await api('/api/admin/sessions/'+identifier,'PATCH',{account_id:f.get('account_id'),expected_route_version:s.route_version});if(!formCurrent())return;close();await refresh();toast('绑定已更新，下次请求生效');});
    }
    if(action==='toggle-session'){
      const s=state.sessions.find(x=>x.id===identifier);
      return modal(`<h2>${s.enabled?'禁止该会话访问？':'恢复该会话访问？'}</h2><p class="hint">${s.enabled?'该会话后续请求将被拒绝，已经开始的请求允许完成。其他会话与员工 Key 不受影响。':'恢复后继续使用当前绑定账号，不自动切换账号。'}</p><div class="dialog-actions">${button('close','取消','secondary')}${button(s.enabled?'disable-session':'enable-session',s.enabled?'确认禁止':'确认恢复','primary',identifier)}</div>`);
    }
    if(action==='disable-session'||action==='enable-session'){await api('/api/admin/sessions/'+identifier,'PATCH',{enabled:action==='enable-session'});if(!actionCurrent())return;close();await refresh();return toast(action==='enable-session'?'会话访问已恢复':'该会话已禁止访问');}
    if(action==='manage-account'){
      const account=state?.accounts?.find(row=>row.id===identifier);
      if(companyOverview()&&account&&!companyPoolAccount(identifier))return await switchDepartment(account.department_id,{accountId:identifier});
      return openAccountManagement(identifier);
    }
    if(action==='create-account'){
      if(groupedAccountPools())return openGroupedAccountCreation(false);
      formModal('添加账户','',`<label>接入类型<select name="auth_mode" id="new-account-auth" required>${accountEntryOptions()}</select></label><label>账号名称<input name="name" required maxlength="60"></label><fieldset id="new-subscription-fields"></fieldset><fieldset id="new-api-fields">${externalUrlControl()}${apiUsageScopeControl()}<label>官方API Key<input id="new-api-key" name="api_key" type="password" autocomplete="new-password" maxlength="4096"></label><p class="hint">默认占比为0，可在“负载均衡”中调整。</p></fieldset>`,async f=>{
        const mode=f.get('auth_mode');if(mode==='platform'){await api('/api/admin/platform/accounts','POST',{name:f.get('name'),provider:'gemini'});close();await refresh();toast('平台账号已创建，请完成官方登录或检查连接');return;}await api('/api/admin/accounts','POST',{name:f.get('name'),auth_mode:mode,kind:'codex',...(isApiEntry(mode)?apiEntryPayload(f,mode):{})});close();await refresh();toast(mode==='openai_api'?'已保存，请检查连接并设置分配占比':'账号已创建，请完成官方登录');
      });const showType=mode=>{for(const [id,type] of [['new-api-fields','openai_api'],['new-subscription-fields','subscription']]){const field=$('#'+id);const active=type===(isApiEntry(mode)?'openai_api':mode);field.classList.toggle('hidden',!active);field.disabled=!active;}$('#new-api-key').required=isApiEntry(mode);syncExternalUrl(mode);};$('#new-account-auth').onchange=e=>showType(e.target.value);showType($('#new-account-auth').value||(platformEnabled('openai')?'subscription':'platform'));return;
    }
    if(action==='api-account-settings'){
      let a=state.accounts.find(x=>x.id===identifier);if(!apiAccount(a))return;
      if(state.capabilities?.externalApi||state.capabilities?.apiAccountScope&&!Number.isSafeInteger(a.api_scope_version)){
        modal('<h2>API 账号设置</h2>'+loadingRegion('',true,'正在读取账号设置…'),true);const epoch=authEpoch,version=dialogVersion,scope=departmentView;
        try{const value=await api('/api/admin/accounts/'+identifier);if(!admin||epoch!==authEpoch||version!==dialogVersion||scope!==departmentView)return;a={...a,...value};}
        catch(error){if(admin&&epoch===authEpoch&&version===dialogVersion&&scope===departmentView)modal(`<h2>API 账号设置</h2><p class="notice warn">${esc(error.message)}</p><div class="actions">${button('api-account-settings','重试','primary',identifier)}${button('manage-account','返回','secondary',identifier)}</div>`);return;}
      }
      const groupedExternal=groupedAccountPools()&&a.base_url&&!a.official_key;
      formModal('API 账号设置','',`<label>名称<input name="name" maxlength="60" required value="${esc(a.name)}"></label>${apiUsageScopeControl(a)}${groupedExternal?providerFamilyControl(a):''}${a.base_url&&!a.official_key?'<label>服务地址（Base URL）<input type="url" name="base_url" required value="'+esc(a.base_url)+'"></label>'+externalProtocolControl(a.external_protocol,false,accountProvider(a)):''}<label>新 API Key<input name="api_key" type="password" autocomplete="new-password" maxlength="4096" placeholder="留空保持不变"></label>`,async (f,formCurrent)=>{const key=f.get('api_key').trim(),newName=(f.get('name')??a.name).trim(),scope=apiUsageScopeFields(f,a),body={...(scope.api_usage_scope!==a.api_usage_scope?scope:{}),...(newName!==a.name?{name:newName}:{}),...(a.base_url&&!a.official_key&&a.base_url!==f.get('base_url')?{base_url:f.get('base_url')}:{}),...(a.base_url&&!a.official_key&&f.get('provider_family')&&f.get('provider_family')!==accountProvider(a)?{provider_family:f.get('provider_family')}:{}),...(a.base_url&&f.get('external_protocol')&&f.get('external_protocol')!==(a.external_protocol||'responses')?{external_protocol:f.get('external_protocol')}:{}),...(key?{api_key:key}:{})};if(!Object.keys(body).length)return;await api('/api/admin/accounts/'+identifier,'PATCH',body);if(!formCurrent())return;await refresh();if(!formCurrent())return;openAccountManagement(identifier);toast(key?'已保存，请检查连接':'已保存');},{cancelAction:'manage-account',cancelId:identifier});
      if(groupedExternal){
        const platform=$('#external-provider-family');
        platform.onchange=()=>selectProviderProtocol(platform.value);
      }
      return;
    }
    if(action==='fixed-member-search'||action==='fixed-member-page'){const view=fixedMemberChoice;if(!view||!typeCurrent(view)||view.busy)return;return (view.load??openPagedFixedSession)(view.accountId,action==='fixed-member-search'?$('#fixed-member-search').value:view.q,action==='fixed-member-search'?1:Number(identifier));}
    if(action==='subscription-owner')return openSubscriptionOwner(identifier);
    if(action==='create-fixed-session'&&pagedPeople())return openPagedFixedSession(identifier);
    if(action==='create-fixed-session'){
      const a=state.accounts.find(x=>x.id===identifier),members=state.members.filter(m=>m.enabled&&!m.removed_at);if(!apiAccount(a)||!members.length)return toast('请先创建可用员工');
      return formModal('创建API固定会话','使用员工现有 Key。',`<p>绑定账号：${esc(a.name)}</p><label>所属员工<select name="member_id">${members.map(m=>`<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('')}</select></label>`,async f=>{const version=dialogVersion,epoch=authEpoch,r=await api('/api/admin/sessions','POST',{member_id:f.get('member_id'),account_id:identifier});if(!admin||epoch!==authEpoch||version!==dialogVersion||!dialogOpen())return;close();modal(`<h2>API固定会话已创建</h2><p>在已配置员工 Key 的终端执行以下命令，启动专用会话。</p><pre class="code">${esc(fixedSessionCommand(r.session_id))}</pre><p class="hint">此标识仅供当前专用会话，仍需员工 Key。</p><div class="dialog-actions">${button('close','完成','primary')}</div>`,true);});
    }
    if(action==='account-auto-extra'){
      const account=state.accounts.find(row=>row.id===identifier),version=dialogVersion,epoch=authEpoch;
      if(typeof account?.auto_extra_usage!=='boolean')return;
      const result=await api('/api/admin/accounts/'+identifier,'PATCH',{auto_extra_usage:!account.auto_extra_usage});
      if(epoch!==authEpoch||version!==dialogVersion||accountManagementId!==identifier)return;
      const current=state.accounts.find(row=>row.id===identifier);
      if(current)current.auto_extra_usage=result.auto_extra_usage;
      updateAccountManagement(identifier,version);
      await refresh();
      return;
    }
    if(action==='refresh-quotas'){
      const result=await waitForOfficialQuotaRefresh(authEpoch);if(!actionCurrent())return;
      showQuotaRefreshResult(result);await refresh();if(actionCurrent()&&result.message)toast(result.message);return;
    }

    if(action==='toggle-account'&&companyPoolAccount(identifier)&&state.accounts.find(account=>account.id===identifier)?.enabled){
      const path='/api/admin/company-pool/accounts/'+encodeURIComponent(identifier)+'/disable-preview';
      modal('<h2>停用公司公共账号</h2><p class="hint">正在读取影响范围…</p>');
      const epoch=authEpoch,view=dialogVersion,current=()=>admin&&authEpoch===epoch&&dialogVersion===view&&dialogOpen();
      try{
        const impact=await api(path);
        if(current())modal(`<h2>停用公司公共账号？</h2><p>涉及 ${fmt(impact.departments)} 个部门、${fmt(impact.sessions)} 条会话。已派发请求继续完成，后续由各部门策略重新选择。</p>
         <div class="dialog-actions">${button('close','取消','secondary')}${button('confirm-disable-account','确认停用','primary',identifier)}</div>`);
      }catch(error){if(current())$('#modal-content').innerHTML='<h2>停用公司公共账号</h2><p class="notice warn">'+esc(error.message)+'</p>';}
      return;
    }
    if(action==='toggle-account'){const a=state.accounts.find(x=>x.id===identifier);if(!a)return;
      if(a.enabled&&a.kind==='codex'&&state.company_pool_policy&&!state.company_pool_policy.legacy)
        return openDepartmentPoolAccountImpact(a);
      if(a.enabled)return modal(`<h2>停用 ${esc(a.name)}？</h2><p>停用并迁移绑定会话；执行中的请求继续完成，网页测试上下文将清空。</p><p class="hint">停用后须手动启用；无可用接收账号时不执行停用。</p><div class="dialog-actions">${button('manage-account','取消','secondary',identifier)}${button('confirm-disable-account','确认停用并迁移','primary',identifier)}</div>`);const version=dialogVersion;await api('/api/admin/accounts/'+identifier,'PATCH',{enabled:true});await refresh();updateAccountManagement(identifier,version);return;}
    if(action==='confirm-disable-account'){el.disabled=true;try{const r=await api('/api/admin/accounts/'+identifier,'PATCH',{enabled:false});if(!actionCurrent())return;close();await refresh();if(r.rebind_on_next_request)toast('账号已停用，后续会话按额度来源重新选路');else toast(`账号已停用，迁移 ${r.moved} 个会话${r.resetTextSessions?'，其中 '+r.resetTextSessions+' 个测试会话已清空旧上下文':''}`);}finally{el.disabled=false;}return;}
    if(action==='platform-check'){const version=dialogVersion;el.disabled=true;await api(platformAccountEndpoint(identifier)+'/check','POST',{});await refresh();updateAccountManagement(identifier,version);return toast('认证与模型目录检查通过；真实调用仍需在接入与测试验证');}
    if(action==='platform-quota'||action==='platform-quota-setup'){
      el.disabled=true;
      try{await api(platformAccountEndpoint(identifier)+'/quota','POST',{setup:action==='platform-quota-setup'});}
      catch(error){
        if(actionCurrent()&&error.code==='gemini_quota_setup_required'&&action==='platform-quota'){
          return modal(`<h2>读取 Google 官方额度</h2><p>首次读取需接受 Google Antigravity CLI 条款。继续会关闭遥测并完成设置。</p><div class="dialog-actions">${button('manage-account','取消','secondary',identifier)}${button('platform-quota-setup','同意并刷新','primary',identifier)}</div>`);
        }
        throw error;
      }
      if(!actionCurrent())return;
      await refresh();
      if(actionCurrent()){openAccountManagement(identifier);toast('Google 官方额度已刷新');}
      return;
    }
    if(action==='platform-credential'){const a=state.accounts.find(a=>a.id===identifier);return formModal('更新平台凭据','保存后需检查连接。',`<label>新的官方Key / PAT<input name="credential" type="password" autocomplete="new-password" required maxlength="4096"></label>`,async f=>{const view=dialogVersion,epoch=authEpoch;await api('/api/admin/platform/accounts/'+identifier,'PATCH',{credential:f.get('credential'),expected_epoch:a.route_epoch});if(!admin||epoch!==authEpoch||view!==dialogVersion)return;close();await refresh();});}
    if(action==='platform-login'){return platformLoginFlow(identifier);}
    if(action==='platform-cancel-login'){await api('/api/admin/platform/accounts/'+identifier+'/login/cancel','POST',{});if(!actionCurrent())return;close();await refresh();return toast('平台登录已取消');}
    if(action==='login-account'){el.disabled=true;return await loginAccountFlow(identifier);}
    if(action==='cancel-login'){el.disabled=true;const watch=officialLoginWatch;await api('/api/admin/accounts/'+identifier+'/login/cancel','POST',{});if(officialLoginWatch===watch&&watch?.id===identifier)stopOfficialLoginWatch();if(!actionCurrent())return;close();await refresh();return toast('登录已取消，可重新登录');}
    if(action==='check-account'){
      const version=dialogVersion,account=state.accounts.find(row=>row.id===identifier);el.disabled=true;
      const result=await api('/api/admin/accounts/'+identifier+'/check','POST',{});
      if(!actionCurrent())return;
      await refresh();
      if(!actionCurrent())return;
      updateAccountManagement(identifier,version);
      const message={verified:account?.enabled?'官方订阅登录已验证':'官方订阅登录已验证，账号仍停用',
        rejected:'登录已失效，请重新登录',not_logged_in:'未检测到订阅登录，请先登录',
        unverified:'暂时无法确认官方订阅登录，请重试'}[result.login_status];
      if(result.verified_responses_model)return toast('API 认证与 '+(result.external_protocol==='messages'?'Messages':'Responses')+' 流式调用通过，验证模型 '+result.verified_responses_model);
      return toast(message??(result.ready?(apiAccount(account)?'官方Key认证检查通过；余额仍请在官方核对':'已检测到本地订阅登录'):'未检测到订阅登录'));
    }
    if(action==='remove-account'){const account=state.accounts.find(x=>x.id===identifier);if(!account)return;
      if(account.kind==='codex'&&state.company_pool_policy&&!state.company_pool_policy.legacy)
        return openDepartmentPoolAccountImpact(account,{remove:true});
      return modal(`<h2>移除 ${esc(account.name)}？</h2><p class="hint">移除账号并取消登录；历史用量保留，绑定会话需新建。</p><div class="dialog-actions">${button('close','取消','secondary')}${button('confirm-remove-account','确认移除','primary',identifier)}</div>`);}
    if(action==='confirm-remove-account'){el.disabled=true;await api('/api/admin/accounts/'+identifier,'DELETE');if(!actionCurrent())return;close();await refresh();return toast('账号已移除，历史用量保留');}
    if(action==='request-detail')return await requestDetail(identifier);
    if(action==='recording-more'||action==='recording-retry'||action==='recording-refresh')return await loadRecording();
    if(action==='confirm-upstream'){close();return formModal('人工核对上游状态','仅释放此请求的共享执行许可，原用量与费用不变。','<label>核对结论<select name="statement" required><option value="">请选择</option><option value="upstream_finished">上游已结束</option><option value="not_executed">确认未执行</option></select></label><label>核对理由<input name="reason" maxlength="400" required></label>',async (f,formCurrent)=>{await api('/api/admin/requests/'+identifier+'/confirm-upstream-ended','POST',{confirmed:true,statement:f.get('statement'),reason:f.get('reason')});if(!formCurrent())return;close();toast('已记录人工核对，原用量与费用保留');},{submitLabel:'确认释放许可'});}
    if(action==='settle'){close();return formModal('核对异常请求','核对值会覆盖此请求的参考用量，并记入操作历史。','<label>Standard参考消耗（USD）<input name="standard_usd" type="number" min="0" step="0.000001" required></label>',async (f,formCurrent)=>{await api('/api/admin/requests/'+identifier+'/settle','POST',{standard_usd:f.get('standard_usd')});if(!formCurrent())return;close();await refresh();toast('已补记用量并释放预占');});}
    if(action==='clear-chat'){if(sending)return toast('请等待当前请求完成');chat=[];chatSession='';render();return;}
    if(action==='platform-backups')return showPlatformBackups();
    if(action==='platform-backup-create')return showPlatformBackups(true);
    if(action==='backup'){if(!admin||!webBackupAvailable())return toast('此环境的备份由运维命令管理');const r=await api('/api/admin/backup','POST',{});return toast('备份已保存：'+r.file);}
    if(action==='export'){const epoch=authEpoch,r=await fetch('/api/admin/export',{headers:departmentHeaders()});if(!r.ok)throw Error('导出失败');const blob=await r.blob();if(!admin||epoch!==authEpoch)return;const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='Harbor-使用记录.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);return;}
  }catch(err){const owner=err.uiContext||operation;if(owner.epoch!==authEpoch||owner.navigation!==navigationVersion||owner.dialog!==dialogVersion)return;if(dialogPending&&operation.ownsDialog){$('#modal-content').innerHTML=`<h2>读取失败</h2><p role="alert">${esc(err.message)}</p><div class="dialog-actions">${requestDetailId?button('request-detail','重新读取','primary',requestDetailId):''}${button('close','关闭','secondary')}</div>`;}toast(err.message);}finally{el.disabled=false;foregroundButton(el,false);revealPendingDialog();}
});
$('#login-form').onsubmit=async e=>{e.preventDefault();const submit=e.submitter,password=$('#admin-input').value,submission=++loginSubmission;authEpoch++;const epoch=authEpoch;for(const controller of adminReads)controller.abort();adminReads.clear();admin=false;state=null;applyManagementIdentity(null);showLogin();const submitLabel=submit.textContent;submit.disabled=true;submit.textContent='正在验证…';try{const login=await api('/api/auth/login','POST',{password});if(epoch!==authEpoch)return;authEpoch++;admin=true;applyManagementIdentity(login.identity);const identityEpoch=authEpoch;await verifyManagementView(()=>identityEpoch===authEpoch);if(identityEpoch!==authEpoch)return;$('#admin-input').value='';$('#login-cancel').hidden=false;render();const initialState=((!managementIdentity&&!login.identity)||(managementIdentity===login.identity&&(login.identity.department_id||'global')===departmentView))&&tab==='overview'?loginOverview(login.initialState):null;await refresh(true,'',{initialState});}catch(err){if(epoch===authEpoch)toast(err.message);}finally{if(submission===loginSubmission){submit.disabled=false;submit.textContent=submitLabel;}}};
$('#login-cancel').onclick=()=>$('#logout').onclick();
$('#employee-entry').onclick=()=>{connectionView='test';tab='playground';render();};$('#refresh').onclick=async()=>{
 const button=$('#refresh');if(button.disabled||manualRefreshPending)return;const epoch=authEpoch;manualRefreshPending=true;button.disabled=true;button.setAttribute?.('aria-busy','true');
 try{
  if(departmentPageActive()){await loadDepartmentPage();return;}
  const quota=admin&&tab==='accounts'?await waitForOfficialQuotaRefresh(epoch):null;
  if(epoch!==authEpoch||!admin)return;
  if(quota)showQuotaRefreshResult(quota);
  await refresh();
 }catch(error){if(epoch===authEpoch)toast(error.message);}
 finally{if(epoch===authEpoch){manualRefreshPending=false;button.disabled=false;button.setAttribute?.('aria-busy','false');}}
};$('#logout').onclick=async()=>{if(managementSecretPending)return toast('请等待管理 Key 生成完成');if(sending)return toast('请等待当前请求完成后退出');try{await api('/api/auth/logout','POST',{});try{sessionStorage.removeItem(workspacePageStorage);}catch{}rememberedWorkspacePage='';authEpoch++;admin=false;state=null;testKey='';testSubscriptionAccount='';testSubscriptionDirectory=null;testModels=[];testDirectoryVersion++;chatModel='';chat=[];chatSession='';draft='';showLogin();}catch(err){toast(err.message);}};
setInterval(()=>{void automaticRefresh();},12000);
function expireResetCreditButtons(){
 for(const action of document.querySelectorAll('[data-reset-expires]')){
  if(Number(action.dataset.resetExpires)>=Date.now())continue;
  action.disabled=true;action.title='库存需刷新';action.setAttribute('aria-label',action.textContent+'，库存需刷新');
  delete action.dataset.resetExpires;
 }
}
$('#modal').oncancel=e=>{e.preventDefault();if(managementSecretPending)return;close();};
$('#modal').onclose=()=>{if(!$('#modal').open&&!dialogPending)close();};
setInterval(()=>{
  expireResetCreditButtons();
  if(admin&&!document.hidden)expireRecordingSearchResults();
  if(!admin||!dialogOpen()||document.hidden)return;
  if(recordingDocumentView?.expires&&recordingDocumentView.expires<=Date.now())renderRecordingDocument(recordingDocumentView);
  if(recordingTaskView?.data?.expires&&recordingTaskView.data.expires<=Date.now())renderRecordingTask(recordingTaskView);
  if(recordingRetentionView&&!recordingRetentionView.data&&!recordingRetentionView.error&&recordingRetentionView.plan.expires<=Date.now()){recordingRetentionView.error='预览已过期，请重新生成影响预览';renderRecordingRetention(recordingRetentionView);}
  if(!['INPUT','SELECT','TEXTAREA'].includes(document.activeElement?.tagName)){
    if(recordingDocumentView&&recordingDocumentView.source!=='context'&&!recordingDocumentView.error&&!recordingDocumentView.hasMore&&(recordingDocumentView.state==='pending'||recordingDocumentView.indexPending&&['complete','partial','truncated'].includes(recordingDocumentView.state)))void loadRecordingDocument(recordingDocumentView,false,true);
    if(recordingTaskView&&!recordingTaskView.error&&recordingTaskView.data&&['queued','running'].includes(recordingEffectiveTaskState(recordingTaskView.data))&&recordingTaskView.data.expires>Date.now())void loadRecordingTask(recordingTaskView,true);
    if(recordingRetentionView?.data&&recordingEffectiveTaskState(recordingRetentionView.data)==='queued'&&!recordingRetentionView.error)void loadRecordingRetention(recordingRetentionView);
  }
  if(extraView?.kind==='batch'&&extraView.data?.status==='queued'&&!extraView.data.execution_failed&&!extraView.error)void loadExtraBatch(extraView);
  if(extraView?.kind==='account'&&extraView.job&&!extraView.jobError&&['queued','running'].includes(extraView.job.state))void pollExtraRefresh(extraView);
  if(deviceView&&!deviceView.keyScope&&!deviceView.error&&deviceView.data?.rows.some(row=>row.state==='pending'||row.state==='needs_review'||row.pending_renewal))void loadDevices(deviceView,true);
  if(accessBatchView?.record?.status==='queued'&&!accessBatchView.record.execution_failed&&!accessBatchView.error)void loadAccessBatch(accessBatchView,true);
  if(memberBatchView?.record?.status==='queued'&&!memberBatchView.record.execution_failed&&!memberBatchView.error)void loadMemberBatch(memberBatchView,true);
  if(handoffView?.mode==='status'&&handoffView.record?.status==='waiting'&&!handoffView.error)void loadHandoff(handoffView,true);
  if(requestDetailId)requestDetail(requestDetailId,false).catch(e=>toast(e.message));
  if(recordingDetail?.expiresAt&&recordingDetail.expiresAt<=Date.now()){expireRecording(recordingDetail);renderRecording();}
  else if(recordingDetail?.state==='pending'&&!recordingDetail.hasMore&&!recordingDetail.error)void loadRecording(true);
},4000);
let authRestoreVersion=0;
async function restoreManagementSession({companyOnly=false}={}){
 const epoch=authEpoch,version=++authRestoreVersion,current=()=>epoch===authEpoch&&version===authRestoreVersion;
 const companyButton=$('#auth-restore-company');
 let verifiedCompany=false;
 $('#login').classList.add('hidden');$('#shell').classList.add('hidden');$('#auth-restore').classList.remove('hidden');$('#auth-restore').classList.add('auth-restore-pending');$('#auth-restore-retry').hidden=true;$('#auth-restore-login').hidden=true;if(companyButton)companyButton.hidden=true;
 try{
  const result=await api('/api/auth/session');if(!current())return;if(typeof result.authenticated!=='boolean')throw Error('登录状态响应无效');
  if(!result.authenticated){$('#auth-restore').classList.add('hidden');showLogin();return;}
  applyManagementIdentity(result.identity);
  verifiedCompany=managementIdentity?.role==='super_admin'&&managementIdentity.company_management===true&&departmentView==='global';
  const selectedSession=companyOnly?null:await verifyManagementView(current,{restore:true});
  if(!current())return;
  if(companyOnly&&verifiedCompany)tab='overview';
  else restoreWorkspacePage();
  admin=true;$('#auth-restore').classList.add('hidden');render();
  void refresh(true,'',{initialize:true,sessionListCounts:result.capabilities?.sessionListCounts===true,sessionListMetadata:result.capabilities?.sessionListMetadata===true,memberListMetadata:(selectedSession??result).capabilities?.memberListMetadata===true});
 }catch(error){
  if(!current())return;
  if(error.status===401){$('#auth-restore').classList.add('hidden');showLogin();return;}
  admin=false;$('#auth-restore').classList.remove('auth-restore-pending');
  $('#auth-restore-message').textContent=verifiedCompany?'暂时无法恢复上次进入的团队':'暂时未能恢复登录状态，请重试';
  if(companyButton)companyButton.hidden=!verifiedCompany;
  $('#auth-restore-retry').hidden=false;$('#auth-restore-login').hidden=false;
 }
}
$('#auth-restore-retry').onclick=()=>restoreManagementSession();
const restoreCompanyButton=$('#auth-restore-company');
if(restoreCompanyButton)restoreCompanyButton.onclick=()=>restoreManagementSession({companyOnly:true});
$('#auth-restore-login').onclick=()=>{authRestoreVersion++;authEpoch++;admin=false;$('#auth-restore').classList.add('hidden');showLogin();};
$('#login-submit').disabled=false;
showLogin({display:false});void restoreManagementSession();
