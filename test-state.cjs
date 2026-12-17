const assert = require('node:assert/strict');
const fs = require('node:fs');
const {runInNewContext} = require('node:vm');
const {webcrypto} = require('node:crypto');
const {test} = require('node:test');
const Device = runInNewContext(fs.readFileSync('src/device.js','utf8')+'\nDeviceState',
  {crypto:webcrypto,Notice:class{}, console:{warn(){}}});
const id = require('./manifest.json').id;
const html = id==='vault-html-browser';
const field = html?'scrollPositions':'savedFiles';
const defaults = html?{}:{edgeMargin:28,wrapAround:true};
const pos = y => html?{y,ratio:y/100,vw:400}:{mode:'source',cursor:{line:y,ch:0},scrollLine:y};
const value = x => html?x.y:x.cursor.line;
const legacy = (path,y,at) => JSON.stringify({[field]:{[path]:{...pos(y),at}},...defaults});
function setup(files, cache={}) {
  const io = {
    list:async()=>({files:Object.keys(files)}),stat:async()=>({mtime:100}),
    read:async p=>files[p],exists:async p=>p in files,
    write:async(p,b)=>{files[p]=b}
  };
  const app={loadLocalStorage:k=>cache[k],saveLocalStorage:(k,v)=>cache[k]=JSON.parse(JSON.stringify(v)),vault:{adapter:io}};
  return new Device({app,manifest:{id,dir:'plugin'}},field,defaults);
}
test('legacy, offline edits, conflicts and restart',async()=>{
  const base={'plugin/data.json':legacy('a',12,80),
    'plugin/data.sync-conflict-20260101-121212-ABC1234.json':legacy('a',5,90),
    'plugin/data.sync-conflict-20260101-131313-DEF1234.json':legacy('b',8,70)};
  const left={...base},right={...base},cache={};
  const a=setup(left,cache),b=setup(right);
  await Promise.all([a.sync(true),b.sync(true)]);
  assert.notEqual(a.output,b.output);
  assert.equal(value(a.files.a),5);
  assert.equal(value(a.files.b),8);
  a.edit('f:a',pos(2));
  b.edit('f:b',pos(3));
  if(!html){a.edit('s:edgeMargin',36);b.edit('s:wrapAround',false);b.edit('last','note.md')}
  await Promise.all([a.sync(true),b.sync(true)]);
  left[b.output]=right[b.output];right[a.output]=left[a.output];
  const snapshot={...left};
  await Promise.all([a.sync(true),b.sync(true)]);
  assert.deepEqual(left,snapshot);
  assert.deepEqual(right,snapshot);
  const c=setup(left,cache);
  assert.equal(c.output,a.output);
  await c.sync(true);
  for(const state of [a,b,c]){
    assert.equal(value(state.files.a),2);assert.equal(value(state.files.b),3);
    if(!html){assert.equal(state.settings.edgeMargin,36);assert.equal(state.settings.wrapAround,false);assert.equal(state.last,'note.md')}
  }
  const copy=b.output.replace('.json','.sync-conflict-20261218-002911-ABCDEF1.json');
  left[copy]=JSON.stringify({id:b.device,version:1,rows:[['f:a',Date.now()+5000,pos(1)]]});
  await c.sync(true);
  assert.equal(value(c.files.a),1);
  c.edit('f:a',pos(0));await c.sync(true);
  assert.equal(value(c.files.a),0);
  for(const k of Object.keys(base))assert.equal(left[k],base[k]);
  assert.equal(left[b.output],snapshot[b.output]);
});
test('serialized saves, unreadable own file and recovery from local cache',async()=>{
  const files={},cache={},a=setup(files,cache);
  a.edit('f:page',pos(1));const first=a.sync(true);
  a.edit('f:page',pos(2));await Promise.all([first,a.sync(true)]);
  assert.equal(value(JSON.parse(files[a.output]).rows[0][2]),2);
  files[a.output]='{';
  a.edit('f:page',pos(3));await a.sync(true);
  assert.equal(files[a.output],'{');
  const b=setup(files,cache);assert.equal(value(b.files.page),3);
  delete files[a.output];await b.sync(true);
  assert.equal(value(JSON.parse(files[b.output]).rows[0][2]),3);
});
test('both orders resolve ties identically without dropping long histories',async()=>{
  const files={'plugin/data.json':legacy('a',2,5),'plugin/data.sync-conflict-x.json':legacy('a',7,5)};
  const a=setup(files),b=setup(Object.fromEntries(Object.entries(files).reverse()));
  await Promise.all([a.sync(),b.sync()]);
  assert.equal(value(a.files.a),value(b.files.a));
  for(let i=0;i<310;i++)a.edit('f:p'+i,pos(i));
  await a.sync(true);
  assert.equal(Object.keys(a.files).length,311);
});
