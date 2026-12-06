// A single part stays atomic. Bound each command by row count and the size of
// its variable-width encrypted data, including the per-term wire lengths.
const batchPayloadBytes=256*1024;
const byteaOid=17;
function binaryTerms(terms){
  // PostgreSQL array_recv: dimensions, null flag, element OID, dimension
  // length/lower bound, then length-prefixed binary bytea elements.
  const bytes=terms.reduce((size,term)=>size+4+term.length,20);
  const array=Buffer.allocUnsafe(bytes);
  array.writeInt32BE(1,0);
  array.writeInt32BE(0,4);
  array.writeInt32BE(byteaOid,8);
  array.writeInt32BE(terms.length,12);
  array.writeInt32BE(1,16);
  let offset=20;
  for(const term of terms){
    array.writeInt32BE(term.length,offset);
    term.copy(array,offset+4);
    offset+=4+term.length;
  }
  return array;
}
export async function insertRecordingParts(store,{target,parts,indexBatch,context=false,check}){
  const table=context?'recording_context_document_parts':'recording_document_parts';
  const columns=context?'object_id,ordinal,bytes,payload_cipher,search_terms':'request_id,ordinal,kind,field_id,bytes,payload_cipher,search_terms';
  let args=[target],rows=[],bytes=0;
  async function flush(){
    if(!rows.length)return;
    check();
    await store.run(`INSERT INTO harbor.${table}(${columns}) VALUES ${rows.join(',')}`,...args);
    args=[target];rows=[];bytes=0;
  }
  for(const part of parts){
    const terms=binaryTerms(part.terms);
    const size=part.cipher.length+terms.length+(context?0:Buffer.byteLength(part.kind)+Buffer.byteLength(part.field));
    if(rows.length>=indexBatch||bytes+size>batchPayloadBytes)await flush();
    const fields=context?[part.ordinal]:[part.ordinal,part.kind,part.field];
    fields.push(part.bytes,part.cipher,terms);
    const placeholders=fields.map(value=>'$'+args.push(value));
    rows.push('($1,'+placeholders.join(',')+')');
    bytes+=size;
  }
  await flush();
}
