import {homedir,hostname} from 'node:os';
import {join} from 'node:path';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const norm=s=>s.trim().normalize('NFKC').toLowerCase();
const label=s=>s.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,160);
export async function directory(device,options={}) {
  const host=options.host??hostname();
  if(typeof device!=='string'||norm(device)!==norm(host))throw Error('Only the current computer is indexed.');
  const home=options.home??(process.env.CODEX_HOME||join(homedir(),'.codex'));
  const cache=options.cache??join(homedir(),'.dsh-dot-bridge','desktop-threads.json');
  const rows=new Map();
  let syncedAt=null;
  const archived=new Set();
  function add(id,title,updatedAt,source){
    if(typeof id!=='string'||!uuid.test(id)||typeof title!=='string'||!label(title)||rows.has(id))return;
    const name=label(title);
    const selection=createHash('sha256').update(JSON.stringify([host,id,name])).digest('hex').slice(0,16);
    const ms=Number(updatedAt)*1000;
    rows.set(id,{id,name,selection,source,updated:new Date(Number.isFinite(ms)&&Math.abs(ms)<8e15?ms:0).toISOString()});
  }
  let db;
  try {
    const file=readdirSync(home).filter(x=>/^state_\d+\.sqlite$/.test(x))
      .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0];
    const {DatabaseSync}=await import('node:sqlite');
    db=new DatabaseSync(join(home,file),{readOnly:true});
    const columns=db.prepare('pragma table_info(threads)').all().map(x=>x.name);
    const name=columns.includes('name')?"NULLIF(trim(name),''),":'';
    const parent=columns.includes('attached_thread_parent_id')?'AND attached_thread_parent_id IS NULL':'';
    const sql="SELECT id, coalesce("+name+"substr(title,1,160),'') AS display,updated_at FROM threads WHERE archived=0 AND source IN ('vscode','cli','desktop','app') "+parent;
    for(const r of db.prepare(sql).all())add(r.id,r.display,r.updated_at,'local');
  }catch{throw Error('Cannot read local Codex thread index. Check CODEX_HOME and Node SQLite support.');}
  finally{db?.close();}
  try{
    const snapshot=JSON.parse(readFileSync(cache,'utf8'));
    if(norm(snapshot.device)===norm(host)){
      syncedAt=snapshot.syncedAt??null;
      for(const id of snapshot.archived??[])archived.add(id);
      for(const r of snapshot.threads)if(!archived.has(r.id))add(r.id,r.title,r.updatedAt,'desktop-cache');
    }
  }catch(e){if(e.code!=='ENOENT')throw Error('Invalid desktop thread cache.');}
  for(const team of options.teams??[]){
    if(team.state==='closed')continue;
    for(const [alias,b] of Object.entries(team.bindings??{})){
      if(b.environment!=='local'||typeof b.device!=='string'||norm(b.device)!==norm(host))continue;
      const id=team.agents?.[alias];
      if(archived.has(id))continue;
      const ref=team.team+'/'+alias;
      add(id,ref,Date.parse(team.updatedAt)/1000,'relay');
      if(rows.has(id))rows.get(id).binding=ref;
    }
  }
  const result=[...rows.values()].sort((a,b)=>b.updated.localeCompare(a.updated)||a.selection.localeCompare(b.selection));
  Object.defineProperty(result,'syncedAt',{value:syncedAt});
  return result;
}

export function threadPage(rows,{query='',offset=0,limit=20}={}){
  if(typeof query!=='string'||!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>50)
    throw Error('Use offset >= 0 and limit 1–50.');
  const matches=rows.filter(x=>norm(x.name).includes(norm(query))||norm(x.binding??'').includes(norm(query)));
  const threads=matches.slice(offset,offset+limit).map(({id,...visible})=>visible);
  return {total:matches.length,threads,nextOffset:offset+limit<matches.length?offset+limit:null};
}

export function selectThread(rows,{thread_name,selection}){
  if((thread_name!==undefined&&(typeof thread_name!=='string'||!norm(thread_name)))||
    (selection!==undefined&&(typeof selection!=='string'||!/^[0-9a-f]{16}$/.test(selection)))||
    (thread_name===undefined&&selection===undefined))throw Error('Specify an exact thread_name or selection.');
  const found=rows.filter(x=>(thread_name===undefined||norm(x.name)===norm(thread_name)||norm(x.binding??'')===norm(thread_name))&&
    (selection===undefined||selection===x.selection));
  if(found.length!==1)throw Error(found.length?'Ambiguous name. Use dot_threads and ask which selection to bind.':'No exact match. Refresh dot_threads before attaching.');
  return found[0].id;
}
