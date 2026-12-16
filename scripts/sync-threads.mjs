// A trusted desktop host supplies thread metadata, never conversation contents.
import {hostname,homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {mkdirSync,writeFileSync,readFileSync,renameSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function sync(input,dest,device=hostname()){
  const {active,archived,complete}=input;
  if(input.device!==device||complete!==true||!Array.isArray(active)||!Array.isArray(archived))
    throw Error('Require complete history for this device');
  const ids=new Set();
  const threads=active.map(({id,title,updatedAt})=>{
    if(!uuid.test(id)||typeof title!=='string'||!title.trim()||!Number.isSafeInteger(updatedAt)||updatedAt<0||ids.has(id))
      throw Error('Malformed or repeated record');
    ids.add(id);
    return {id,title:title.trim().slice(0,160),updatedAt};
  });
  if(archived.some(id=>!uuid.test(id)||ids.has(id)))throw Error('Invalid archive markers');
  let previous;
  try{previous=JSON.parse(readFileSync(dest,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
  if(previous && previous.device!==device)throw Error('Device changed');
  const blocked=new Set(archived);
  for(const id of previous?.archived??[])if(!ids.has(id))blocked.add(id);
  for(const {id} of previous?.threads??[]){
    if(!ids.has(id)&&!blocked.has(id))throw Error('Incomplete snapshot: missing prior thread without archive confirmation');
  }
  const next={device,syncedAt:new Date().toISOString(),threads,archived:[...blocked]};
  mkdirSync(dirname(dest),{recursive:true,mode:0o700});
  const tmp=dest+'.'+randomUUID()+'.tmp';
  try{
    writeFileSync(tmp,JSON.stringify(next),{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,dest);
  }catch(e){try{unlinkSync(tmp)}catch{}throw e}
  return {count:threads.length,archived:blocked.size,syncedAt:next.syncedAt};
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const input=JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/,''));
  const dest=process.argv[2]||join(homedir(),'.dsh-dot-bridge','desktop-threads.json');
  console.log(JSON.stringify(sync(input,dest)));
}
