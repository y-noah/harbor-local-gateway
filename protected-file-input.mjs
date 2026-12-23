import {defaultFileTypes,fileTypeCatalog} from './file-type-catalog.mjs';
// Classify the outbound Responses input before routing. Only reason codes leave this module.
const attachmentTypes = new Set(['input_image','image_url','input_file','computer_screenshot']);
const toolCalls = new Set(['function_call','custom_tool_call','shell_call','local_shell_call']);
const toolResults = new Set(['function_call_output','custom_tool_call_output','shell_call_output','computer_call_output']);
const fileReasons=new Set(['attachment','file_reference','tool_file_reference']);
export const isProvenFileReason=reason=>fileReasons.has(reason);

function mentionedFile(text,documentPath) {
  if (typeof text !== 'string') return false;
  const start = /^# Files mentioned by the user:[ \t]*\r?$/im.exec(text);
  if (!start) return false;
  const section = text.slice(start.index + start[0].length).split(/^## My request:[ \t]*\r?$/im, 1)[0];
  return section.split(/\r?\n/).some(line => /^##\s+/.test(line) && documentPath.test(line));
}

function toolReferencesFile(args, documentPath) {
  // Function arguments arrive as JSON text; inspect decoded command strings.
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return documentPath.test(args); }
  }
  const pending = [args];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string' && documentPath.test(value)) return true;
    if (value && typeof value === 'object') {
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return false;
}

function hasAttachment(value,fileTypes,documentPath,mimes) {
  const pending = [value];
  while (pending.length) {
    const part = pending.pop();
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'input_file') {
      const mime=typeof part.file_data==='string'?/^data:([^;,]+)/i.exec(part.file_data)?.[1]?.toLowerCase():undefined;
      if (mime && (mimes.has(mime) || (mimes.has('image/*') && mime.startsWith('image/')))) return true;
      if (typeof part.filename !== 'string' || documentPath.test(part.filename)) return true;
    } else if (fileTypes.includes('image') && attachmentTypes.has(part.type)) return true;
    if (Array.isArray(part)) {
      for (const child of part) pending.push(child);
    } else {
      for (const key of ['content','output']) if (part[key]) pending.push(part[key]);
    }
  }
  return false;
}

export function protectedFileReason(payload,fileTypes=defaultFileTypes) {
  const selected=fileTypeCatalog.filter(type=>fileTypes.includes(type.id));
  const extensions=selected.flatMap(type=>type.extensions);
  const boundary=/(?=$|[\s"'<>),;\]}`])/.source;
  const documentPath=new RegExp('\\.(?:'+(extensions.join('|')||'(?!)')+')'+boundary,'i');
  const mimes=new Set(selected.flatMap(type=>type.mimes));
  // Images carry materials outside Responses input. An image output alone
  // says nothing about whether the user supplied a protected file.
  if (Array.isArray(payload?.images) && payload.images.length && fileTypes.includes('image')) return 'attachment';
  if (mentionedFile(payload?.prompt,documentPath)) return 'file_reference';
  const input = payload?.input;
  if (typeof input === 'string') return mentionedFile(input,documentPath) ? 'file_reference' : null;
  for (const item of Array.isArray(input) ? input : []) {
    if (hasAttachment(item,fileTypes,documentPath,mimes)) return 'attachment';
    if (item?.role === 'user') {
      const parts = Array.isArray(item.content) ? item.content : [item.content];
      if (parts.some(part => mentionedFile(typeof part === 'string' ? part : part?.text,documentPath))) return 'file_reference';
    }
    if (toolCalls.has(item?.type)) {
      const args = item.arguments ?? item.action ?? item.input;
      if (toolReferencesFile(args, documentPath)) return 'tool_file_reference';
    }
    if (toolResults.has(item?.type) && typeof item.output === 'string' && mentionedFile(item.output,documentPath)) return 'file_reference';
  }
  return null;
}
