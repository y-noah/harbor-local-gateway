// Google Gemini Developer API paid Standard text rates in USD per million tokens.
const source='https://aistudio.google.com/docs/pricing';
const novemberEnd=Date.parse('2026-12-01T00:00:00Z');
const decemberEnd=Date.parse('2027-01-01T00:00:00Z');
const bands={
  'gemini-4-neon':[['3','0.15','15']],
  'gemini-4-hydrogen':[['1.50','0.075','7.50']],
  'gemini-4-carbon':[['2','0.10','10',novemberEnd],['4','0.20','20']],
  'gemini-4-argon':[['2','0.10','10',novemberEnd],['4','0.20','20']],
  'gemini-3.8-flash':[['0.75','0.075','3.75',decemberEnd],['1.50','0.15','7.50']],
  'gemini-3.7-flash':[['0.75','0.075','3.75',decemberEnd],['1.50','0.15','7.50']],
  'gemini-3.6-flash':[['0.75','0.075','3.75',decemberEnd],['1.50','0.15','7.50']],
  'gemini-3.1-pro-preview':[['2','0.20','12']]
};

export const geminiLongPromptRate=Object.freeze({
  short:'google-standard/gemini-3.1-pro-preview',long:'google-standard/gemini-3.1-pro-preview-long',threshold:200000,
});
export const geminiReferenceRates={
  [geminiLongPromptRate.long]:{input:'4',cached:'0.40',output:'18',source:source+'#gemini-3.1-pro-preview'},
};
const geminiAliases=[];
for(const [model,periods] of Object.entries(bands)){
  const url=source+'#'+model;
  const names=model==='gemini-3.1-pro-preview'?[model,'gemini-3.1-pro','gemini-3.1-pro-preview-customtools']:[model];
  let from=0;
  for(const [input,cached,output,to=null] of periods){
    const target='google-standard/'+model+(to===null?'':'-before-'+new Date(to).toISOString().slice(0,10));
    geminiReferenceRates[target]={input,cached,output,source:url};
    for(const name of names)for(const effort of ['','-low','-medium','-high','-xhigh'])
      geminiAliases.push({name:'gemini/'+name+effort,target,from,to,source:url});
    from=to;
  }
}
// Partner models use the published standard API reference prices. The AGY
// subscription itself still follows its own quota and billing terms.
const claude='https://platform.claude.com/docs/en/models/';
const partners={
 'claude-sonnet-4-6':['3','0.30','15',claude+'sonnet-4-6/overview'],
 'claude-opus-4-6':['5','0.50','25','https://platform.claude.com/docs/en/about-claude/pricing'],
 'claude-sonnet-5-5':['2','0.10','10',claude+'sonnet-5-5/overview'],
 'claude-opus-5-5':['4','0.20','20',claude+'opus-5-5/overview'],
 // Google publishes a single input rate for GPT-OSS. Apply it to all input tokens.
 'gpt-oss-120b':['0.09','0.09','0.36','https://cloud.google.com/model-garden/partner-models/pricing']
};
for(const [model,[input,cached,output,url]] of Object.entries(partners)){
  const target='google-standard/'+model;
  geminiReferenceRates[target]={input,cached,output,source:url};
  const variants=model.startsWith('claude-')?['','-thinking']:['','-medium'];
  for(const variant of variants)geminiAliases.push({name:'gemini/'+model+variant,target,from:0,to:null,source:url});
}
Object.freeze(geminiReferenceRates);

// Existing administrator-defined aliases keep priority for the same name.
export function withGeminiReferenceAliases(aliases){
  const configured=new Set(aliases.map(item=>item.name));
  return [...aliases,...geminiAliases.filter(item=>!configured.has(item.name))];
}
