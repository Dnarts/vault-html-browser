'use strict';
// Local review tool, run explicitly. No Obsidian or Electron dependency.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const vault=path.resolve(__dirname,'../../..');
const root=path.join(__dirname,'progress');
const read=f=>fs.readFileSync(f,'utf8');
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const digest=v=>hash(JSON.stringify(v));
const args=process.argv.slice(2);
const filter=args.find(a=>/^QA-\d{2,4}$/.test(a));
const since=args.find(a=>a.startsWith('--since='))?.slice(8);
if(args.some(a=>a!==filter&&a!=='--since='+since)||since!==undefined&&!Number.isFinite(Date.parse(since)))
  throw Error('progress.cjs [QA-02] [--since=2026-12-17T00:00:00+02:00]');
function folder(dir){
  if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});
  if(!fs.lstatSync(dir).isDirectory())throw Error('Invalid directory '+dir);
}
function write(file,value,snapshot=false){
  const text=JSON.stringify(value,null,2)+'\n';
  if(snapshot)return fs.writeFileSync(file,text,{flag:'wx',mode:0o600});
  if(fs.existsSync(file)&&read(file)===text)return;
  const tmp=file+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600});
  fs.renameSync(tmp,file);
}
const warnings=[];
function json(f){
  try{return JSON.parse(read(f))}
  catch{warnings.push('Read error: '+path.relative(__dirname,f));return null}
}
function diff(before,after){
  const a=new Map(before.map(m=>[m.id,m])),b=new Map(after.map(m=>[m.id,m]));
  return {added:after.filter(m=>!a.has(m.id)),removed:before.filter(m=>!b.has(m.id)),
    edited:after.filter(m=>a.has(m.id)&&digest(a.get(m.id))!==digest(m)).map(m=>({before:a.get(m.id),after:m}))};
}
folder(root);
const entries=fs.readdirSync(vault).sort();
const positions=json(path.join(__dirname,'data.json'))?.scrollPositions||{};
const highlights=path.join(__dirname,'highlights');
const sources=fs.existsSync(highlights)?fs.readdirSync(highlights):[];
for(const name of [...sources,...fs.readdirSync(__dirname)])if(name.includes('sync-conflict'))warnings.push('Sync conflict: '+name);
const index={version:1,lessons:{},warnings};
for(const file of entries.filter(n=>/^QA-\d{2,4}\.html$/.test(n))){
  const lesson=file.slice(0,-5),dir=path.join(root,lesson);
  const stem=hash('/'+file), source=stem+'.json';
  const sourceFiles=sources.filter(n=>n===source||(n.startsWith(stem)&&/^-[a-f0-9]{32}\.json$/.test(n.slice(stem.length)))).sort();
  const notes=entries.filter(n=>n.endsWith('.md')&&(n===lesson+'.md'||n.startsWith(lesson+' ')));
  const scroll=positions[file]||null;
  if(!sourceFiles.length&&!notes.length&&!scroll&&!fs.existsSync(dir))continue;
  folder(dir);
  const htmlSha256=hash(read(path.join(vault,file)).replace(/^\uFEFF/,'').replace(/\r\n/g,'\n'));
  const history=[];
  for(const name of fs.readdirSync(dir).sort()){
    if(!name.endsWith('.json')||name==='current.json')continue;
    if(name.includes('sync-conflict')){warnings.push(lesson+' '+name);continue}
    const event=json(path.join(dir,name));
    if(event?.file!==file||!event.at||!Object.hasOwn(event,'value')||digest(event.value)!==event.digest){
      warnings.push('Check snapshot '+lesson+'/'+name);continue;
    }
    history.push({...event,name});
  }
  const latest=(type,source)=>history.filter(e=>e.type===type&&e.source===source).at(-1);
  function observe(type,origin,value){
    if(latest(type,origin)?.digest===digest(value))return;
    const at=new Date().toISOString(),id=crypto.randomUUID();
    const name=at.replace(/[-:.]/g,'')+'_'+id+'.'+origin+'.'+type+'.json';
    const event={version:1,file,type,source:origin,at,id,htmlSha256,digest:digest(value),value};
    write(path.join(dir,name),event,true);
    history.push({...event,name});
  }
  if(sourceFiles.length){
    const rows=new Map(),removed=new Set();
    let ok=true;
    for(const name of sourceFiles){
      const data=json(path.join(highlights,name));
      const wantVersion=name===source?1:2;
      if(data?.version!==wantVersion||data.path!=='/'+file||!Array.isArray(data.marks)||!data.marks.every(m=>m?.id&&typeof m.quote==='string')){
        ok=false;warnings.push(lesson+' check source marks '+name);continue;
      }
      if(wantVersion===2&&Array.isArray(data.removed))for(const id of data.removed)removed.add(id);
      for(const m of data.marks)rows.set(m.id,m);
    }
    if(ok||rows.size)observe('marks','viewer',[...rows.values()].filter(m=>!removed.has(m.id)));
  }else if(latest('marks','viewer'))warnings.push(lesson+' missing highlights file, showing latest snapshot');
  if(notes.length||latest('notes','vault'))observe('notes','vault',notes.map(n=>({file:n,text:read(path.join(vault,n))})));
  const marksHistory=history.filter(e=>e.type==='marks');
  const marks=marksHistory.at(-1)?.value||[],first=new Map();
  for(const e of marksHistory)for(const m of e.value)if(!first.has(m.id))first.set(m.id,e.at);
  const counts={highlights:0,comments:0,strikes:0};
  for(const m of marks)counts[m.kind==='comment'?'comments':m.kind==='strike'?'strikes':'highlights']++;
  const answers={};
  for(const source of ['mobile','desktop']){
    const e=latest('answers',source);
    if(e)answers[source]={at:e.at,snapshot:e.name,answered:Object.keys(e.value.state?.answers||{}).length};
  }
  const summary={file,htmlSha256,source:sourceFiles.length?'highlights/'+(sources.includes(source)?source:sourceFiles[0]):null,
    sources:sourceFiles.map(n=>'highlights/'+n),
    current:lesson+'/current.json',counts,notes,answers,scroll,observations:history.length,lastObservation:history.at(-1)?.at||null};
  index.lessons[lesson]=summary;
  write(path.join(dir,'current.json'),{...summary,marks:marks.map(m=>({...m,firstObservedAt:first.get(m.id)})),
    history:history.map(({name,at,type,source,id,htmlSha256})=>({name,at,type,source,id,htmlSha256}))});
  if(filter&&filter!==lesson)continue;
  if(!since)console.log(lesson,JSON.stringify(counts),'notes',notes.length,'snapshots',history.length);
  if(filter||since){
    const prev=new Map();
    for(const e of history){
      const k=e.source+'.'+e.type,old=prev.get(k);prev.set(k,e);
      if(since&&Date.parse(e.at)<Date.parse(since))continue;
      const change=!old?'first observation':e.type==='marks'?diff(old.value,e.value):{previous:old.name};
      console.log(JSON.stringify({lesson,at:e.at,snapshot:e.name,change}));
    }
  }
}
write(path.join(root,'index.json'),index);
for(const w of warnings)console.error(w);
