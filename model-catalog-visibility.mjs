export const departmentSelectableModels=Object.freeze([
 'gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol',
 'gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-5.6-luna',
]);
export function departmentAllowsModel(policy,model){
 if(!policy?.enabled||typeof model!=='string')return true;
 const id=model.toLowerCase();
 return !policy.controlled.includes(id)||policy.models.includes(id);
}

export function isListedModel(model){
 const series=/^(?:chat)?gpt-(\d+)(?:\.(\d+))?(?=[.-]|$)/i.exec(model);
 if(series){const major=Number(series[1]),minor=Number(series[2]??0);return major>5||major===5&&minor>6;}
 return !/^gpt-4o(?:-|$)|^chatgpt-4o(?:-|$)|^o[1-4](?:-|$)/i.test(model);
}
