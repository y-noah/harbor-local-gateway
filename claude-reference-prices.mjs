// Standard USD reference rates per million tokens.
// https://platform.claude.com/docs/en/about-claude/pricing
const rate=(input,cached,output)=>Object.freeze({input,cached,output});
const opus=rate('5.00','0.50','25.00');
const sonnet=rate('3.00','0.30','15.00');
const haiku45=rate('1.00','0.10','5.00');

export const claudeHaikuLongPromptRate=Object.freeze({
  short:'claude-haiku-5-5',
  long:'claude-haiku-5-5-long',
  threshold:100000
});

export const claudeReferenceRates=Object.freeze({
  'claude-fable-5':rate('10.00','1.00','50.00'),
  'claude-fable-5-1':rate('10.00','0.25','50.00'),
  'claude-fable-5-2':rate('8.00','0.20','40.00'),
  'claude-haiku-4-5':haiku45,
  'claude-haiku-4-5-20251001':haiku45,
  'claude-haiku-5-5':rate('0.10','0.01','0.50'),
  [claudeHaikuLongPromptRate.long]:rate('0.50','0.05','2.50'),
  'claude-opus-4-5-20251101':opus,
  'claude-opus-4-6':opus,
  'claude-opus-4-7':opus,
  'claude-opus-4-8':opus,
  'claude-opus-5':opus,
  'claude-opus-5-5':rate('4.00','0.20','20.00'),
  'claude-sonnet-4':sonnet,
  'claude-sonnet-4-5':sonnet,
  'claude-sonnet-4-5-20250929':sonnet,
  'claude-sonnet-4-6':sonnet,
  'claude-sonnet-5':rate('2.00','0.20','10.00'),
  'claude-sonnet-5-5':rate('2.00','0.10','10.00')
});
