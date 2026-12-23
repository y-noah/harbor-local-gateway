import {accountPlatform,externalProtocol} from './anthropic-messages.mjs';
import {externalApiEndpoint} from './external-api-endpoint.mjs';

const imageModel='gpt-image-2';
const imageOptions=new Set(['quality','size','background','output_format','output_compression','moderation']);
const imageFields=new Set(['model','prompt','images','n','stream','store',...imageOptions]);

// Call after validateCodexJson. Never project unknown fields or remote references
// onto a different API, and never split n images into n billable calls.
export function apiImageShape(payload){
  return payload?.model===imageModel&&typeof payload.prompt==='string'&&!!payload.prompt.trim()&&
    (payload.n===undefined||Number.isSafeInteger(payload.n)&&payload.n>0)&&
    (payload.store===undefined||payload.store===false)&&(payload.stream===undefined||payload.stream===false)&&
    Object.keys(payload).every(key=>imageFields.has(key));
}

export function imageApiPlan(account,payload){
  if(!apiImageShape(payload)||account?.auth_mode!=='openai_api'||accountPlatform(account)!=='openai'||
      externalProtocol(account)!=='responses')return null;
  try{
    const endpoint=externalApiEndpoint(account.external_api_base_url??'https://api.openai.com/v1');
    if(endpoint==='https://api.openai.com/v1')return {endpoint,mode:'native'};
    return externalImagesPlan(account,endpoint);
  }catch{return null;}
}

// Only external Keys use the provider catalog. A chat model in that catalog
// doesn't imply permission to use the Responses image_generation tool.
function externalImagesPlan(account,endpoint){
  const models=JSON.parse(account.platform_models??'[]');
  return Array.isArray(models)&&models.includes(imageModel)?{endpoint,mode:'native'}:null;
}

export function supportsResponsesImageAccount(account,payload){
  return !!imageApiPlan(account,payload);
}
