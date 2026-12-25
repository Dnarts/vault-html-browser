const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {webcrypto}=require('node:crypto');
const source=readFileSync('main.js','utf8');
const code=source.slice(source.indexOf('const ConceptSource ='),source.indexOf('class VaultBrowser extends Plugin'));
const vhbHTML=Function(source.slice(source.indexOf('var vhbHTML='),source.indexOf('function lessonSource('))+';return vhbHTML')();
const notices=[];
const {lib,render,desktop}=Function('vhbHTML','crypto','Notice','html','cleanPage','hashString','newNonce','b64',code+
  ';return {lib:ConceptSource,render:renderConcept,desktop:registerDesktopConcept}')(
    vhbHTML,webcrypto,class{constructor(t){notices.push(t)}},()=>true,s=>s,digest,()=> 'e'.repeat(32),b=>Buffer.from(b).toString('base64'));
function digest(s){return require('node:crypto').createHash('sha256').update(s).digest('hex')}
const text='А & Б';
const head='<!doctype html>\r\n<html><head><script>const sample="<p>text</p>"</script></head><body>';
const original=head+'<div><p>А &amp; Б</p><p data-qap="p02"><b>А &amp; Б</b><img src="own.png"></p></div></body></html>';
const spec={text,context:text,path:[['div',0,'',''],['p',1,'','p02']],from:0,image:''};
const k='f'.repeat(32), url='data:image/webp;base64,ABC123==';
test('replace and erase exactly one owned tag, preserve every original byte',()=>{
  const patch=lib.patch(original,spec,lib.locate(original,spec),url,60,k,digest(text));
  const preview={...spec,image:k,preview:true};
  const loc=lib.locate(patch.result,preview);
  const second=lib.patch(patch.result,preview,loc,url,123,k,digest(text));
  assert.equal((second.result.match(/data-vhb-concept=/g)||[]).length,1);
  assert(second.result.includes('data-qap="p02"><img data-vhb-concept'));
  assert(second.result.includes('width="123"'));
  assert.equal(lib.erase(second.result,preview,lib.locate(second.result,preview)),original);
  assert.throws(()=>lib.locate(second.result,spec));
});
test('sibling, stale quote and dynamic content cannot fall back to a text search',()=>{
  for(const change of [{context:'new'}, {from:1}, {path:[['div',0,'',''],['p',0,'','p02']]}, {image:k}])
    assert.throws(()=>lib.locate(original,{...spec,...change}));
  assert.throws(()=>lib.patch(original,spec,lib.locate(original,spec),'javascript:test',100,k,digest(text)));
});
test('multiline selection keeps semantic line breaks',()=>{
  const input='<article><h2>Тест</h2><p>Что?</p><p lang="he">בדיקה</p></article>';
  const s={path:[['article',0,'','']],context:'ТестЧто?בדיקה',text:'ТестЧто?בדיקה',from:0,image:''};
  assert.equal(lib.locate(input,s).input,'Тест\nЧто?\nבדיקה');
});
function setup(trust=true){
  const state={value:original,grant:trust?digest(original):null,count:0,alive:true};
  const file={path:'QA-04.html'};
  const vault={getAbstractFileByPath:()=>file,read:async()=>state.value,process:async(f,fn)=>state.value=fn(state.value)};
  const plugin={app:{vault,loadLocalStorage:()=>state.grant,saveLocalStorage:(_,v)=>state.grant=v},
    alive:true,conceptJobs:new Set(),conceptApi:{render:async arg=>{
      assert.equal(arg,text);state.count++;
      state.hook?.();
      return {bytes:new TextEncoder().encode('RIFF0000WEBPfake').buffer,size:80};
    }}};
  const view={plugin,file};
  const page={verified:trust,active:trust,digest:digest(original),trustKey:'local'};
  return {view,page,state,plugin,go:()=>render(view,spec,()=>state.alive,page)};
}
test('same device keeps an existing grant across an image edit',async()=>{
  const {go,state}=setup();
  assert(await go());assert.equal(state.grant,digest(state.value));assert.notEqual(state.value,original);
});
test('approved built-in lesson keeps working after an illustration',async()=>{
  const {page,go,state}=setup();state.grant=null;page.builtIn=true;
  assert(await go());assert.equal(state.grant,digest(state.value));assert(!page.builtIn);
});
test('no grant is created for an untrusted or revoked page',async()=>{
  const a=setup(false);assert(await a.go());assert.equal(a.state.grant,null);
  const b=setup();b.state.hook=()=>b.state.grant=null;
  assert(await b.go());assert.equal(b.state.grant,null);
});
test('concurrent edit, navigation or disable cancels the write',async()=>{
  for (const name of ['edited','disabled','closed']){
    const {plugin,state,go}=setup();
    state.hook=()=>{if(name==='edited')state.value+='X';if(name==='disabled')plugin.conceptApi=null;if(name==='closed')state.alive=false};
    assert.equal(await go(),null);
    assert.equal(state.value,original+(name==='edited'?'X':''));
    assert.equal(state.grant,digest(original));
  }
});
test('desktop accepts only a matching tab and session',async()=>{
  const {view,plugin,state}=setup();plugin.session={origin:'https://test.invalid'};
  const handlers={},sent=[];
  const w=view.guest={getURL:()=>plugin.session.origin+'/QA-04.html',send:(...args)=>sent.push(args)};
  desktop(view,w,(k,v)=>handlers[k]=v);
  const emit=(...args)=>handlers['ipc-message']({channel:'vhb:concept',args});
  await emit('ready');const key=sent[0][2];
  await emit('render','wrong',1,spec);assert.equal(state.count,0);
  await emit('render',key,2,spec);assert.equal(state.count,1);
  assert.equal(sent.at(-1)[0],'vhb:concept-result');
  handlers['did-start-navigation']({isMainFrame:true,isInPlace:false});
  await emit('render',key,3,spec);assert.equal(state.count,1);
});

test('spanning selections attach to the first heading and retain their full quote',()=>{
  const input='<section><p>Older text</p><h3><span>Heading</span></h3><p>Body</p></section>';
  const selection={path:[['section',0,'','']],context:'Older textHeadingBody',text:'HeadingBody',from:10,image:''};
  const first=lib.locate(input,selection);
  assert.equal(first.input,'Heading\nBody');
  const added=lib.patch(input,selection,first,url,124,k,digest(selection.text));
  assert.equal(added.up,1);
  assert(added.result.includes('<h3><img data-vhb-concept'));
  const preview={...selection,image:k,preview:true};
  const reopened=lib.locate(added.result,preview);
  assert.equal(reopened.input,first.input);
  const again=lib.patch(added.result,preview,reopened,url,124,k,digest(selection.text));
  assert.equal(again.result,added.result);
  assert.equal(lib.erase(again.result,preview,lib.locate(again.result,preview)),input);
  assert.throws(()=>lib.locate(added.result.replace('data-vhb-up="1"','data-vhb-up="7"'),preview));
});
test('two spanning selections in the same section coexist and erase independently',()=>{
  const input='<section><p>One</p><p>Two</p><p>One</p><p>Two</p></section>';
  const first={path:[['section',0,'','']],context:'OneTwoOneTwo',text:'OneTwo',from:0,image:''};
  const second={...first,from:6};
  const add=(s,q,key)=>lib.patch(s,q,lib.locate(s,q),url,124,key,digest(q.text)).result;
  const remove=(s,q,key)=>{const preview={...q,preview:true,image:key};return lib.erase(s,preview,lib.locate(s,preview))};
  const k2='a'.repeat(32);
  const one=add(input,first,k);
  const two=add(one,second,k2);
  assert.equal((two.match(/<p><img /g)||[]).length,2);
  assert.equal(remove(two,second,k2),one);
  assert.equal(remove(remove(two,first,k),second,k2),input);
});
test('old section-level images move without duplicating or dropping neighboring images',()=>{
  const input='<section><p>AAA</p><h3>BBB</h3><p>CCC</p></section>';
  const selection={path:[['section',0,'','']],context:'AAABBBCCC',text:'BBBCCC',from:3,image:''};
  const inserted=lib.patch(input,selection,lib.locate(input,selection),url,124,k,digest(selection.text));
  const tag=inserted.result.match(/<img [^>]*>/)[0].replace(' data-vhb-up="1"','');
  const legacy=input.replace('<section>','<section>'+tag);
  const preview={...selection,image:k,preview:true};
  const found=lib.locate(legacy,preview);
  assert.equal(lib.erase(legacy,preview,found),input);
  assert.equal(lib.patch(legacy,preview,found,url,124,k,digest(selection.text)).result,inserted.result);
  const heading={path:[...selection.path,['h3',0,'','']],context:'BBB',text:'BBB',from:0,image:''};
  const other=lib.patch(legacy,heading,lib.locate(legacy,heading),url,124,'d'.repeat(32),digest('BBB')).result;
  const conflict=lib.locate(other,preview);
  assert(conflict.occupied);
  assert.throws(()=>lib.patch(other,preview,conflict,url,124,k,digest(selection.text)));
  assert.equal(lib.erase(other,preview,conflict),other.replace(tag,''));
});
test('cross-cell selection is anchored in first cell, even across implied tbody',()=>{
  const table='<div><table><tr><td>א</td><td>ב</td></tr></table></div>';
  const sel={path:[['div',0,'','']],context:'אב',text:'אב',from:0,image:''};
  const patch=lib.patch(table,sel,lib.locate(table,sel),url,124,k,digest(sel.text));
  assert.equal(patch.up,4);
  assert(patch.result.includes('<td><img data-vhb-concept'));
});

test('a trusted selection has a separate destination, valid session and no render call',async()=>{
  const {view,plugin,state}=setup();plugin.session={origin:'https://test.invalid'};
  const handlers={},sent=[],quotes=[];
  plugin.agentQuote={quote:(v,s)=>{assert.equal(v,view);quotes.push(s)}};
  const w=view.guest={getURL:()=>plugin.session.origin+'/QA-04.html',send:(...args)=>sent.push(args)};
  desktop(view,w,(k,v)=>handlers[k]=v);
  const emit=(...args)=>handlers['ipc-message']({channel:'vhb:concept',args});
  await emit('ready');const key=sent[0][2];
  assert.equal(sent[0][3],true);
  await emit('quote','wrong',1,'stale');
  await emit('quote',key,2,'test');
  await emit('quote',key,3,'x'.repeat(65537));
  await emit('quote',key,4,'  ');
  handlers['did-start-navigation']({isMainFrame:true,isInPlace:false});
  await emit('quote',key,5,'after navigation');
  assert.deepEqual(quotes,['test']);assert.equal(state.count,0);
});
test('question button follows SVG in the isolated desktop toolbar',()=>{
  const preload=readFileSync('src/highlights-preload.cjs','utf8');
  const buttons=[...preload.split('<section class="note"')[0].matchAll(/<button id="(\w+)"/g)].map(x=>x[1]);
  assert.deepEqual(buttons.slice(-2),['concept','ask']);
  assert.match(preload,/<button id="ask"[^>]*hidden>\?<\/button>/);
});

test('question button detaches without Agent Client and returns after SVG when available',()=>{
  const preload=readFileSync('src/highlights-preload.cjs','utf8');
  const ui=preload.slice(preload.indexOf('const askButton='),preload.indexOf('/* CONCEPT_UI */'));
  const row=['concept','ask'];
  const ask={parentNode:row,remove(){if(this.parentNode)row.splice(row.indexOf('ask'),1);this.parentNode=null}};
  const svg={after(el){row.splice(row.indexOf('concept')+1,0,'ask');el.parentNode=row}};
  const show=Function('$',ui+';return (send,op)=>{quoteSend=send;quoteControls(op)}')(s=>s==='#ask'?ask:svg);
  const op={selectedText:'hello'};
  assert.deepEqual(row,['concept']);
  show(null,op);
  assert.deepEqual(row,['concept']);
  show(()=>{},op);show(()=>{},op);
  assert.deepEqual(row,['concept','ask']);
  assert.equal(ask.hidden,false);
  show(()=>{},{onlyErase:true});
  assert.equal(ask.hidden,true);
  show(null,op);
  assert.deepEqual(row,['concept']);
});
