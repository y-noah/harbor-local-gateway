import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const thresholds=[5,10,20,30,40,60,80];
function atoms(value){
  const match=/^(\d+)(?:\.(\d{1,12}))?$/.exec(String(value));
  if(!match)return null;
  return BigInt(match[1]+(match[2]??'').padEnd(12,'0'));
}
export function remainingThreshold(rule){
  const remaining=atoms(rule.remaining_usd),limit=atoms(rule.limit_usd);
  if(remaining===null||limit===null||limit===0n)return null;
  return thresholds.find(p=>100n*remaining<=BigInt(p)*limit)??null;
}
function identity(origin,employee,rule){
  return createHash('sha256').update(JSON.stringify([origin,employee,rule.scope??null,rule.model??null,rule.next_reset_at,rule.previous_reset_at??null])).digest('hex');
}
export async function quotaWarning({db,origin,me,readNotices,now=Date.now()}){
  if(typeof me.id!=='string'||!me.usage_limits?.enabled)return '';
  db.exec('PRAGMA busy_timeout=1000;CREATE TABLE IF NOT EXISTS delivered(id TEXT PRIMARY KEY,band INTEGER NOT NULL,expires INTEGER NOT NULL)');
  db.prepare('DELETE FROM delivered WHERE expires<=?').run(now);
  const get=db.prepare('SELECT band FROM delivered WHERE id=?');
  const due=new Set();
  for(const rule of me.usage_limits.usage){
    if(rule.hours!==168||!(rule.next_reset_at>now))continue;
    const id=identity(origin,me.id,rule),band=remainingThreshold(rule);
    if(band!==null&&band<(get.get(id)?.band??101))due.add(id);
  }
  if(!due.size)return '';
  const {notices}=await readNotices();
  const mark=db.prepare('INSERT INTO delivered VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET band=excluded.band WHERE excluded.band<delivered.band');
  const messages=[];
  for(const notice of notices){
    const id=identity(origin,me.id,notice),band=remainingThreshold(notice);
    if(due.has(id)&&band!==null&&notice.next_reset_at>Date.now()&&typeof notice.text==='string'&&notice.text.trim()&&mark.run(id,band,notice.next_reset_at).changes)messages.push(notice.text);
  }
  return messages.join('\n\n');
}
async function main(){
  const dir=path.dirname(fileURLToPath(import.meta.url));
  const settings=JSON.parse(await readFile(path.join(dir,'quota-settings.json'),'utf8'));
  const url=new URL(settings.baseUrl),headers={...settings.headers};
  for(const [name,variable] of Object.entries(settings.envHeaders)){
    if(!process.env[variable])return;
    headers[name]=process.env[variable];
  }
  const key=execFileSync(settings.auth.command,settings.auth.args,{encoding:'utf8',windowsHide:true,timeout:5000,maxBuffer:16384,stdio:['ignore','pipe','ignore']}).trim();
  if(!key)return;
  headers.Authorization='Bearer '+key;
  const read=async endpoint=>{
    const r=await fetch(new URL(endpoint,url),{headers,redirect:'error',signal:AbortSignal.timeout(22000)});
    if(!r.ok)throw Error('notice unavailable');
    return r.json();
  };
  const me=await read('/api/me');
  const db=new DatabaseSync(path.join(dir,'..','quota-notices.sqlite'));
  try{
    const message=await quotaWarning({db,origin:settings.remoteBase,me,readNotices:()=>read('/v1/codex/quota-notice')});
    if(message)process.stdout.write(JSON.stringify({systemMessage:message})+'\n');
  }finally{db.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  process.stdin.resume(); // Discard the hook event locally, including any conversation content.
  main().catch(()=>{}); // Optional UI feedback must never interrupt a turn.
}
