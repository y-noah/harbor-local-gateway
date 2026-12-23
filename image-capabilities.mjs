import {accountPlatform,externalProtocol} from './anthropic-messages.mjs';
import {externalApiEndpoint} from './external-api-endpoint.mjs';

const imageModel='gpt-image-2';
const hostModel='gpt-6.2-sol';
const toolOptions=new Set(['quality','size','background','output_format','output_compression','moderation']);
const imageFields=new Set(['model','prompt','images','n','stream','store',...toolOptions]);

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
    const models=JSON.parse(account.platform_models??'[]');
    if(!Array.isArray(models)||!models.includes(imageModel))return null;
    // Known compatibility bridge. Other Images-compatible services get
    // the original Images operation, without requiring a chat host model.
    const bridge=new URL(endpoint).origin==='https://api.aiwelink.cc'&&models.includes(hostModel)&&(payload.n??1)===1;
    return {endpoint,mode:bridge?'tool':'native'};
  }catch{return null;}
}

export function supportsResponsesImageAccount(account,payload){
  return !!imageApiPlan(account,payload);
}

export function imageToolPayload(payload){
  const params=Object.fromEntries(Object.entries(payload).filter(([key])=>toolOptions.has(key)));
  const input=payload.images?[{role:'user',content:[
    {type:'input_text',text:payload.prompt},
    ...payload.images.map(({image_url})=>({type:'input_image',image_url})),
  ]}]:payload.prompt;
  const tool={type:'image_generation',model:imageModel,...(payload.images?{action:'edit'}:{}),...params};
  return {model:hostModel,input,tools:[tool],tool_choice:{type:'image_generation'},store:false};
}
