export const platformAccessSetting='platform.access';
export const managedPlatforms=Object.freeze([
  Object.freeze({id:'openai',name:'OpenAI'}),
  Object.freeze({id:'gemini',name:'Google Antigravity'})
]);
export const defaultPlatforms=Object.freeze(managedPlatforms.map(({id})=>id));
// Persistence recognizes optional platforms even when this instance cannot serve them.
const knownPlatforms=Object.freeze([...managedPlatforms,Object.freeze({id:'claude',name:'Claude'})]);
export const availablePlatforms=claudeAvailable=>claudeAvailable?knownPlatforms:managedPlatforms;
export const validPlatformAccess=list=>Array.isArray(list)&&new Set(list).size===list.length&&
 list.every(id=>knownPlatforms.some(platform=>platform.id===id));
