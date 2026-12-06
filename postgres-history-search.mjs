import {AppError} from './store.mjs';

const integrity=()=>new AppError(503,'归档搜索分块完整性校验失败','history_archive_integrity');

// Hot metadata supplies the only authorised candidates. The cold database
// receives opaque search terms and the exact source identities and ordinals.
export async function hydrateHistorySearchParts(transfer,kind,rows,terms){
  const cold=rows.filter(row=>row.archive_digest);
  if(!cold.length)return rows;
  const id=row=>kind==='recording'?row.id:row.object_id;
  const matches=await transfer.searchParts(kind,cold.map(row=>({
    id:id(row),digest:row.archive_digest,ordinal:row.ordinal
  })),terms);
  let index=0;
  let currentId,currentDocuments;
  return rows.map(row=>{
    if(!row.archive_digest)return row;
    if(!matches[index++])return {...row,searchMiss:true};
    const key=id(row);
    return {...row,archivedPayload:()=>{
      if(currentId!==key){currentId=key;currentDocuments=loadDocuments(transfer,kind,key);}
      return currentDocuments;
    }};
  });
}

async function loadDocuments(transfer,kind,id){
  const payload=await transfer.read(kind,id);
  let data;
  try{data=JSON.parse(payload?.toString('utf8'));}catch{throw integrity();}
  if(data?.version!==1||!Array.isArray(data.documents))throw integrity();
  return data.documents;
}

export async function historySearchCipher(row){
  if(!row.archivedPayload)return row.payload_cipher;
  const doc=(await row.archivedPayload())[row.ordinal-1],belongs=row.object_id!==undefined
    ?doc?.object_id===row.object_id:doc?.request_id===row.id;
  if(!belongs||doc.ordinal!==row.ordinal||
    typeof doc.payload_cipher!=='string'||!/^\\x(?:[a-f0-9]{2})+$/.test(doc.payload_cipher))throw integrity();
  return Buffer.from(doc.payload_cipher.slice(2),'hex');
}
