export const departmentSelectableModels=Object.freeze([
 'gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol',
 'gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-5.6-luna',
]);
// Verified picker additions retain the existing per-key continuity check.
export const codexPickerModels=Object.freeze([...departmentSelectableModels,'gpt-6.3-astra']);
export const specializedCodexModel=id=>typeof id==='string'&&/^gpt-\d+(?:\.\d+)?-[a-z0-9]+-(?:healthcare|law)$/i.test(id);
export function departmentAllowsModel(policy,model){
 if(!policy?.enabled||typeof model!=='string')return true;
 const id=model.toLowerCase();
 return !policy.controlled.some(value=>value.toLowerCase()===id)||policy.models.some(value=>value.toLowerCase()===id);
}

export function isListedModel(model){
 const series=/^(?:chat)?gpt-(\d+)(?:\.(\d+))?(?=[.-]|$)/i.exec(model);
 if(series){const major=Number(series[1]),minor=Number(series[2]??0);return major>5||major===5&&minor>6;}
 return !/^gpt-4o(?:-|$)|^chatgpt-4o(?:-|$)|^o[1-4](?:-|$)/i.test(model);
}

// A successful image-only listing is not evidence that chat credentials were revoked.
export const imageOnlyCatalog=models=>Array.isArray(models)&&models.length>0&&
 models.every(m=>/^gpt-image-[a-z0-9._-]+$/i.test(m?.slug));
export function savedChatModels(value){
 let ids;
 try{ids=Array.isArray(value)?value:JSON.parse(value);}catch{return [];}
 if(!Array.isArray(ids))return [];
 return [...new Set(ids.filter(id=>typeof id==='string'&&/^gpt-[0-9][a-z0-9._-]{0,194}$/i.test(id)&&
  !/(?:^|[-.])(?:image|audio|tts|transcribe|realtime|embedding|search)(?:[-.]|$)/i.test(id)))];
}
