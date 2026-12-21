import {AppError} from './store.mjs';

const setting='employee.quota_notice_template';
const fields=['balance','next_reset','models','reasoning','recommendation'];
const defaultText=[
  'Harbor 额度提醒','7 天限额剩余 {balance}','下次重置 {next_reset}',
  '模型权限 {models}','推理等级 {reasoning}','推荐配置 {recommendation}'
].join('\n');
export async function quotaNoticeTemplate(store){
  const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',setting);
  return row?JSON.parse(row.value):{version:0,text:defaultText};
}
export async function saveQuotaNoticeTemplate(store,payload){
  const {text,expected_version}=payload??{};
  if(typeof text!=='string'||!text.trim()||text.length>1600||text.split('\n').length>20||
    !Number.isSafeInteger(expected_version)||expected_version<0||Object.keys(payload).length!==2)
    throw new AppError(400,'提醒模板需填写有效的文本和版本');
  const literals=text.replace(/\{(balance|next_reset|models|reasoning|recommendation)\}/g,'');
  if(/[{}\x00-\x08\x0b-\x1f\x7f]/.test(literals)||!text.includes('{balance}')||!text.includes('{next_reset}'))
    throw new AppError(400,'请保留余额和下次重置字段，仅使用列出的占位符');
  const value={version:expected_version+1,text};
  const saved=await store.get(`INSERT INTO harbor.gateway_settings(name,value)
    SELECT $1,$2 WHERE $3::bigint=0 OR EXISTS(SELECT 1 FROM harbor.gateway_settings WHERE name=$1)
    ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value
    WHERE (harbor.gateway_settings.value::jsonb->>'version')::bigint=$3 RETURNING name`,setting,JSON.stringify(value),expected_version);
  if(!saved)throw new AppError(409,'模板已变化，请重新打开');
  return value;
}
export function renderQuotaNotice(template,rule,profiles){
  const money=value=>'$'+Number(value).toFixed(2);
  const models=profiles.filter(profile=>profile.visibility!=='hide'&&typeof profile.slug==='string');
  const levels=profile=>(profile.supported_reasoning_levels??[]).map(level=>level.effort).filter(level=>typeof level==='string'&&level.length);
  const label=value=>value[0].toUpperCase()+value.slice(1);
  const reasoningGroups=new Map();
  for(const profile of models){
    const reasoning=[...new Set(levels(profile))].map(label).join(' · ');
    const group=reasoningGroups.get(reasoning)??[];
    group.push(profile.slug);
    reasoningGroups.set(reasoning,group);
  }
  const reasoning=reasoningGroups.size===1?[...reasoningGroups.keys()][0]:
    [...reasoningGroups].filter(([efforts])=>efforts).map(([efforts,slugs])=>slugs.join('、')+' '+efforts).join('；');
  const preferred=models.find(profile=>profile.slug==='gpt-6.2-sol'&&levels(profile).includes('medium'));
  const recommended=preferred??models.find(profile=>levels(profile).includes(profile.default_reasoning_level));
  const remaining=Number(rule.remaining_usd);
  const remainingText=remaining>0&&remaining<0.01?'不足 $0.01':money(remaining);
  const values={
    balance:remainingText+' / '+money(rule.limit_usd),
    next_reset:new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(rule.next_reset_at)+'（北京时间）',
    models:models.map(profile=>profile.slug).join(' · '),
    reasoning,
    recommendation:recommended?recommended.slug+' · '+label(preferred?'medium':recommended.default_reasoning_level):''
  };
  return template.text.split('\n').filter(line=>
    line.includes('{balance}')||line.includes('{next_reset}')||
    fields.every(field=>!line.includes('{'+field+'}')||values[field]))
    .map(line=>line.replace(/\{(\w+)\}/g,(_,field)=>values[field]||'暂无数据')).join('\n');
}

export function employeeQuotaNotice(template,limit,profiles){
  return {version:template.version,notices:limit.enabled?limit.usage.filter(rule=>rule.hours===168).map(rule=>({
    scope:rule.scope,model:rule.model,next_reset_at:rule.next_reset_at,previous_reset_at:rule.previous_reset_at??null,remaining_usd:rule.remaining_usd,limit_usd:rule.limit_usd,
    text:renderQuotaNotice(template,rule,rule.model?profiles.filter(profile=>profile.slug===rule.effective_model):profiles)
  })):[]};
}
