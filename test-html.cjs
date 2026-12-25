const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');
const {htmlSource,htmlTextField,pagePatch}=runInNewContext(
  readFileSync('src/lesson.js','utf8')+'\n'+readFileSync('src/html-edit.js','utf8')+
  '\n;({htmlSource,htmlTextField,pagePatch})',
  {vhbHTML:require('parse5'),TextEncoder,TextDecoder,atob,b64:data=>Buffer.from(data).toString('base64')}
);
function edit(source,edits) {
  const m=htmlSource(source);
  const changes=new Map(edits.map(([key,text])=>
    [htmlTextField(m,key,m.slots.get(key).original),{text}]));
  return pagePatch(source,m,changes);
}
test('HTML5 text ranges keep other occurrences, comments, entities, scripts and attributes intact',()=>{
  const s='\ufeff<!doctype HTML>\r\n<style>.a{color:red}</style><body>\r\n'+
    '<!--Same--><H1 title="Same">Same</H1><P>Same <a href="a>b"><b>Same</b></a> &amp; end</P>'+
    '<script>const x="Same";</script></body>';
  const changed=edit(s,[['body/p:0/a:0/b:0/#0','שלום & <img onerror=bad()>'],['body/h1:0/#0','тест']]);
  assert.equal(changed,s.replace('>Same</H1>','>тест</H1>').replace('<b>Same</b>','<b>שלום &amp; &lt;img onerror=bad()&gt;</b>'));
  assert.equal(pagePatch(s,htmlSource(s),new Map()),s);
});
test('fragments, omitted table tags, empty paragraphs, line endings and repeated edits',()=>{
  const s='<p></p><pre>\r\n  a\r\n  b</pre><table><tr><td>A<td>B</table>';
  const result=edit(s,[['body/p:0/#0','Я'],['body/pre:0/#0','  y\n  b'],
    ['body/table:0/tbody:0/tr:0/td:1/#0','C']]);
  assert.equal(result,s.replace('<p></p>','<p>Я</p>').replace('  a','  y').replace('>B<','>C<'));
  assert.equal(edit(result,[['body/p:0/#0','']]),result.replace('Я',''));
  assert.equal(edit('',[['body/#0','Hello']]),'Hello');
});
test('metadata stays inert, coexists with direct editing, and is removable by restoring original label',()=>{
  const source='<h3>Start</h3><div></div><script>draw()</script>';
  const key='body/div:0/#0',old='First',newText='</script><h1> & --> שלום';
  const m=htmlSource(source);
  const live=htmlTextField(m,key,old);
  assert.equal(live.kind,'live');
  const edited=pagePatch(source,m,new Map([[live,{text:newText}]]));
  assert.equal(edited.slice(0,source.length),source);
  assert.match(edited.slice(source.length),/^<!--vhb-live-v1:[a-zA-Z0-9+/=]+-->$/);
  const next=edit(edited,[['body/h3:0/#0','One']]);
  const again=htmlSource(next);
  assert.equal(again.overlays.length,1);
  assert.equal(again.overlays[0][2],newText);
  assert.equal(pagePatch(next,again,new Map([[htmlTextField(again,key,newText),{text:old}]])),source.replace('Start','One'));
});
test('ambiguous offsets, script content and invalid characters are rejected',()=>{
  const s='<p>Hello</p><script>func()</script><template>Hi</template>';
  const m=htmlSource(s);
  assert.equal(m.slots.size,1);
  const field=htmlTextField(m,'body/p:0/#0','Hello');
  assert.throws(()=>pagePatch(s,m,new Map([[{...field,start:0},{text:'no'}]])));
  assert.throws(()=>pagePatch(s,m,new Map([[field,{text:'\0'}]])));
});
