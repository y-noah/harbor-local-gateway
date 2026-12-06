export const platformAccessSetting='platform.access';
export const managedPlatforms=Object.freeze([
  Object.freeze({id:'openai',name:'OpenAI'}),
  Object.freeze({id:'gemini',name:'Google Antigravity'})
]);
export const defaultPlatforms=Object.freeze(managedPlatforms.map(({id})=>id));
export const validPlatformAccess=list=>Array.isArray(list)&&new Set(list).size===list.length&&list.every(id=>defaultPlatforms.includes(id));
