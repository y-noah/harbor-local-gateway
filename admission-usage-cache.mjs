const hour=3600000,week=168*hour;
export function usageSnapshot(value){
  const [xmin,xmax,inProgress]=value.split(':');
  return {id:Symbol(),xmin:BigInt(xmin),xmax:BigInt(xmax),active:new Set(inProgress?inProgress.split(',').map(BigInt):[])};
}
function decimalAtoms(value){
  const [whole,fraction='']=value.split('.');
  return BigInt(whole)*1000000000000n+BigInt(fraction.padEnd(12,'0'));
}
// Settled usage is advisory between refreshes. Keep the last confirmed result
// while a separate read pool computes the next one. No request awaits that read.
export function createAdmissionUsageCache({clock=Date.now,refreshMs=5000,maxEntries=4096,concurrency=2}={}){
  const entries=new Map(),pending=new Map();
  const recent=new Map(),passiveOwners=new Set();
  let lostTrackedOwners=0,lostReceiptGroups=0;
  let running=0,failed=0,completed=0,closed=false;
  function pump(){
    while(!closed&&running<concurrency&&pending.size){
      const [key,read]=pending.entries().next().value;
      pending.delete(key);
      const entry=entries.get(key);
      if(!entry)continue;
      running++;const revision=entry.revision;
      Promise.resolve().then(read).then(value=>{
        entry.value=value;completed++;
      }).catch(()=>{failed++;}).finally(()=>{
        entry.next=revision===entry.revision?clock()+refreshMs:0;entry.busy=false;running--;pump();
      });
    }
  }
  function peek(key,read,revision){
    let entry=entries.get(key);
    if(!entry){
      if(closed)return undefined;
      if(entries.size>=maxEntries){
        const oldest=entries.keys().next().value;
        entries.delete(oldest);pending.delete(oldest);
      }
      entry={value:undefined,next:0,busy:false};
    }else entries.delete(key);
    if(entry.revision!==revision){entry.revision=revision;entry.next=0;}
    entries.set(key,entry);
    if(!closed&&!entry.busy&&clock()>=entry.next){
      entry.busy=true;pending.set(key,read);pump();
    }
    return entry.value;
  }
  function prime(key,value){
    if(closed)return;
    if(!entries.has(key)&&entries.size>=maxEntries){
      const oldest=entries.keys().next().value;
      entries.delete(oldest);pending.delete(oldest);
    }
    pending.delete(key);
    entries.set(key,{value,next:clock()+refreshMs,busy:false});
  }
  // The raw tail handles commits racing a reader's database snapshot. Older
  // receipts for a tracked owner are compacted by hour, model and snapshot side.
  // A partially expired or ambiguously visible group contributes no speculative USD.
  function ledger(key,track=false){
    let item=recent.get(key);
    if(!item){
      if(recent.size>=maxEntries){
        const inactive=passiveOwners.values().next().value;
        if(!inactive&&!track)return null;
        const victim=inactive??recent.keys().next().value;
        if(!inactive)lostTrackedOwners++;
        recent.delete(victim);passiveOwners.delete(victim);
      }
      item={rows:[],groups:new Map(),snapshot:null,tracked:false};
      recent.set(key,item);passiveOwners.add(key);
    }
    if(track){item.tracked=true;passiveOwners.delete(key);}
    return item;
  }
  function absent(group,snapshot){
    if(!snapshot||group.loXid===null)return false;
    return group.loXid>=snapshot.xmax||group.loXid===group.hiXid&&snapshot.active.has(group.loXid)
      ||group.snapshotId===snapshot.id&&group.absent;
  }
  function merge(group,row){
    group.first=Math.min(group.first,row.first);group.last=Math.max(group.last,row.last);
    group.amount+=row.amount;
    if(group.loXid===null||row.loXid===null){group.loXid=null;group.hiXid=null;return;}
    if(row.loXid<group.loXid)group.loXid=row.loXid;
    if(row.hiXid>group.hiXid)group.hiXid=row.hiXid;
  }
  function compact(item,row,now){
    if(row.last<now-week)return;
    const slot=Math.floor(row.first/hour),side=absent(row,item.snapshot),key=slot+':'+side;
    let group=item.groups.get(key);
    if(group&&side&&!absent(group,item.snapshot)){
      // Receipts already observed at the new snapshot must not absorb new commits.
      const pastKey=slot+':past',past=item.groups.get(pastKey);
      if(past){merge(past,group);past.absent=false;}else item.groups.set(pastKey,group);
      item.groups.delete(key);group=null;
    }
    if(group){merge(group,row);group.snapshotId=item.snapshot?.id;group.absent=side;}
    else item.groups.set(key,{...row,snapshotId:item.snapshot?.id,absent:side});
    // At most three groups per hour and 169 touched hours per rolling week.
    if(item.groups.size>512){
      const oldest=item.groups.keys().next().value;
      if(item.groups.get(oldest).last>=now-week)lostReceiptGroups++;
      item.groups.delete(oldest);
    }
  }
  function posted(receipt){
    if(closed||receipt.total===null||!/^\d+(?:\.\d{1,12})?$/.test(receipt.total))return;
    const amount=decimalAtoms(receipt.total);
    if(!amount)return;
    const now=clock(),xid=receipt.xid?BigInt(receipt.xid):null;
    const member='member:'+receipt.member,modelKey=member+'\0'+receipt.model;
    const targets=[[member,receipt.ended],['department:'+receipt.department,receipt.started]];
    if(recent.has(modelKey))targets.push([modelKey,receipt.ended]);
    for(const [key,at] of targets){
      const item=ledger(key);if(!item)continue;
      const row={first:at,last:at,model:receipt.model,amount,loXid:xid,hiXid:xid,expires:now+2*refreshMs};
      if(!item.tracked)item.rows=item.rows.filter(r=>r.expires>now);
      item.rows.push(row);
      if(item.rows.length>128){const old=item.rows.shift();if(item.tracked)compact(item,old,now);}
      recent.delete(key);recent.set(key,item);
    }
  }
  function postedTotal(key,start,end,model){
    let total=0n;const now=clock();
    for(const row of recent.get(key)?.rows??[]){
      if(row.expires>now&&row.first>=start&&row.last<=end&&(model===undefined||row.model===model))total+=row.amount;
    }
    return total;
  }
  function confirmedTotal(key,start,end,model,evidence,used=0n){
    if(closed)return 0n;
    const scope=model===undefined?key:key+'\0'+model;
    const seed=model!==undefined&&!recent.has(scope)?recent.get(key)?.rows.filter(row=>row.model===model):null;
    const item=ledger(scope,true);if(seed)item.rows=seed;

    const witness=evidence?.snapshot;
    if(witness)item.snapshot=witness;
    // An aggregate from yesterday or with now-expired history cannot enforce today's limit.
    let base=typeof used==='bigint'?used:decimalAtoms(used);
    let valid=!!witness&&end>=evidence.at;
    if(valid&&evidence.dayStart!==undefined)valid=start===evidence.dayStart;
    if(valid&&evidence.aging&&evidence.dayStart===undefined){
      const edge=evidence.aging;
      // With 33 rows, the last is a sentinel. Equal timestamps are safe: only
      // events strictly before the current inclusive lower bound are removed.
      if(edge.length===33&&start>edge.at(-1)[0]){
        // Only the hour containing the moving boundary can be ambiguous.
        // Retain all later confirmed hours even if the reader is offline.
        if(evidence.hours)base=evidence.hours.reduce((sum,[slot,amount])=>slot>=start?sum+BigInt(amount):sum,0n);
        else valid=false;
      }
      else for(const [at,amount,billedModel] of edge)if(at<start&&(model===undefined||model===billedModel))base-=BigInt(amount);
    }
    if(base<0n)base=0n;
    let local=0n,delta=0n;
    const count=row=>{
      if(row.first<start||row.last>end||model!==undefined&&row.model!==model)return;
      local+=row.amount;
      if(valid&&(row.first>evidence.at||absent(row,witness)))delta+=row.amount;
    };
    for(const row of item.rows)count(row);
    for(const [group,row] of item.groups){
      if(row.last<end-week)item.groups.delete(group);else count(row);
    }
    // A fresh projection is authoritative for receipts it already contains,
    // including operator pricing corrections. Never overlay those a second time.
    return valid?base+delta:local;
  }
  return {peek,prime,posted,postedTotal,confirmedTotal,close(){closed=true;recent.clear();passiveOwners.clear();pending.clear();entries.clear();},
    status:()=>({entries:entries.size,pending:pending.size,running,failed,completed,receiptOwners:recent.size,lostTrackedOwners,lostReceiptGroups})};
}
