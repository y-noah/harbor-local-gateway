const groups={'GEMINI MODELS':'gemini','CLAUDE AND GPT MODELS':'claude_gpt'};
const periods={'Weekly Limit Remaining':10080,'Five Hour Limit Remaining':300};
const tokens=/GEMINI MODELS|CLAUDE AND GPT MODELS|Weekly Limit Remaining|Five Hour Limit Remaining|(?<![\d.])(?<percent>\d{1,3}(?:\.\d{1,2})?)%|Refreshes in (?<duration>\d+[dhm](?:[ \t]+\d+[dhm])*)/g;
const units={d:1440,h:60,m:1};

export function geminiTerminalText(raw){
  return raw.replace(/\x1b\[[0-9;?<>:= ]*[A-Za-z~]/g,'').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g,'');
}

export function parseGeminiQuotaPanel(raw,checked){
  const screen=geminiTerminalText(raw);
  const title=screen.lastIndexOf('Models & Quota');
  const end=screen.indexOf('Within each group',title);
  if(title<0||end<0||!Number.isSafeInteger(checked)||checked<0)return null;
  const windows=[];
  let group,minutes,remaining;
  for(const marker of screen.slice(title,end).matchAll(tokens)){
    const value=marker[0];
    if(Object.hasOwn(groups,value)){
      if(minutes!==undefined||group&&!windows.some(w=>w.group===group))return null;
      group=groups[value];
    }else if(Object.hasOwn(periods,value)){
      if(minutes!==undefined||!group)return null;
      minutes=periods[value];
    }else if(marker.groups.percent!==undefined){
      if(minutes===undefined||remaining!==undefined)return null;
      remaining=Number(marker.groups.percent);
    }else{
      if(remaining===undefined||remaining>100||windows.some(w=>w.group===group&&w.minutes===minutes))return null;
      const parts=[...marker.groups.duration.matchAll(/(\d+)([dhm])/g)];
      if(new Set(parts.map(x=>x[2])).size!==parts.length)return null;
      const delay=parts.reduce((sum,x)=>sum+Number(x[1])*units[x[2]],0);
      if(!Number.isSafeInteger(delay)||delay>minutes)return null;
      windows.push({group,minutes,used:Math.round((100-remaining)*100)/100,reset:checked+delay*60000});
      minutes=remaining=undefined;
    }
  }
  return windows.length&&minutes===undefined&&windows.some(w=>w.group===group)?{checked,windows}:null;
}
