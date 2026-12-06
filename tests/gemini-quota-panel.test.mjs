import assert from 'node:assert/strict';
import test from 'node:test';
import {geminiTerminalProbeReplies} from '../gemini-quota-terminal.mjs';
import {geminiTerminalText,parseGeminiQuotaPanel} from '../gemini-quota-panel.mjs';

const checked=Date.UTC(2026,10,27,7);
const gemini='Models & Quota\nGEMINI MODELS\nWeekly Limit Remaining\n79.76%\nRefreshes in 6d 17h 49m\n';
const partner='CLAUDE AND GPT MODELS\nWeekly Limit Remaining\n84.06%\nRefreshes in 6d 22h 20m\nFive Hour Limit Remaining\n84.06%\nRefreshes in 3h 20m\n';
const end='Within each group';
test('Preserve model groups and distinguish weekly and five-hour windows',()=>{
  const quota=parseGeminiQuotaPanel('\x1b[0m'+gemini+partner+end,checked);
  assert.deepEqual(quota.windows.map(({group,minutes,used,reset})=>[group,minutes,used,(reset-checked)/60000]),
    [['gemini',10080,20.24,9709],['claude_gpt',10080,15.94,9980],['claude_gpt',300,15.94,200]]);
  assert.equal(parseGeminiQuotaPanel(gemini+end,checked).windows.length,1);
});
test('Reject partial and ambiguous panels without replacing known quota',()=>{
  for(const panel of [
    gemini+partner,
    gemini+'CLAUDE AND GPT MODELS\n'+end,
    'Models & Quota\nGEMINI MODELS\n'+partner+end,
    gemini+partner.replace('Refreshes in 3h 20m','')+end,
    gemini.replace('79.76%','1000%')+end,
    gemini.replace('79.76%','101%')+end,
    gemini+partner.replace('3h 20m','3h 70h')+end,
    gemini.replace('79.76%','79.76% 80%')+end
  ])assert.equal(parseGeminiQuotaPanel(panel,checked),null);
});

test('OSC may end with BEL or ST without consuming subsequent quota text',()=>{
 for(const ending of ['\x07','\x1b\\'])
  assert.equal(geminiTerminalText('\x1b]title'+ending+'Models & Quota'),'Models & Quota');
});

test('terminal probes preserve order and repetitions across split bytes',()=>{
 const query='\x1b]11;?\x1b[6n\x1b[6n\x1b[0c';
 const expected=['\x1b]11;rgb:2020/2020/2020\x07','\x1b[1;1R','\x1b[1;1R','\x1b[?1;2c'];
 for(let split=0;split<=query.length;split++){
   const consume=geminiTerminalProbeReplies();
   assert.deepEqual([...consume(query.slice(0,split)),...consume(query.slice(split))],expected);
 }
});
