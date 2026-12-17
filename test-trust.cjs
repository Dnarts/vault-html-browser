const {test}=require('node:test');
const assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');
const source=readFileSync('src/plugin.js','utf8');
const part=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
const {MobileView,hashString}=runInNewContext(
  part('async function hashString','function cleanAnnotations')+
  part('class MobileView extends','function setupMobile')+';({MobileView,hashString})',
  {crypto:webcrypto,TextEncoder,FileView:class{},Notice:class{},Consent:class{
    constructor(app,title,details,label,accept,done){this.accept=accept;this.cancel=done}
    open(){}
  }});
async function fixture(){
  const store=new Map(),plugin={alive:true,views:new Set()};
  const view=new MobileView({},plugin);
  plugin.views.add(view);
  view.file={path:'example.html'};
  view.app={vault:{read:async()=>view.contents},saveLocalStorage:(k,v)=>store.set(k,v),loadLocalStorage:k=>store.get(k)};
  view.contents='first';
  view.render=async()=>{
    const path=view.file.path,digest=await hashString(view.contents);
    const trustKey='vhb-mobile-js-v1-'+await hashString(path);
    const verified=store.get(trustKey)===digest;
    view.scriptPage={path,digest,trustKey,verified,active:verified&&view.scripts};
  };
  await view.render();
  const accept=async()=>{const dialog=plugin.prompt;dialog.cancel();await dialog.accept()};
  return {view,plugin,store,accept};
}
test('cancel, approve, reload, edit, move, revoke',async()=>{
  const {view,plugin,store,accept}=await fixture();
  view.toggleScripts();plugin.prompt.cancel();assert.equal(store.size,0);
  view.toggleScripts();await accept();await view.render();assert(view.scriptPage.active);
  view.contents='changed';await view.render();assert(!view.scriptPage.active);
  view.toggleScripts();await accept();assert(view.scriptPage.active);
  view.file.path='copy.html';await view.render();assert(!view.scriptPage.active);
  view.file.path='example.html';await view.render();view.toggleScripts();
  await view.render();assert(!view.scriptPage.verified);
});
test('no approval if bytes change during confirmation or user navigates',async()=>{
  const {view,store,accept}=await fixture();
  view.toggleScripts();view.contents='replacement';await accept();assert.equal(store.size,0);
  view.toggleScripts();view.file.path='other.html';await accept();assert.equal(store.size,0);
});
test('close during check, persistence failure and built-in toggle',async()=>{
  const {view,store,accept}=await fixture();
  view.toggleScripts();const result=accept();view.scriptPage=null;await result;assert.equal(store.size,0);
  await view.render();view.app.saveLocalStorage=()=>{throw Error('storage unavailable')};
  view.toggleScripts();await accept();assert(!view.scriptPage.active);
  view.scriptPage.builtIn=true;await view.toggleScripts();assert(!view.scripts);
});
