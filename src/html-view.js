// The editing frame has no scripts, navigation, live forms or network access.
// Only local images, fonts and styles are optionally read for the preview.
function htmlAssets(view, file) {
  const base=makeURL(virtualOrigin,file.path);
  const cache=new Map();
  const mime={...mimeFor,woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',otf:'font/otf'};
  let readLocal;
  if (!mobile && view.plugin.root) {
    const modulePath=path.join(view.plugin.root,view.plugin.manifest.dir,'resources.cjs');
    readLocal=require(modulePath).createReader(view.plugin.root,view.app.vault.configDir);
  }
  async function read(name) {
    if (readLocal) {
      const response=await readLocal('/'+name.split('/').map(encodeURIComponent).join('/'));
      if (response.status!==200 || !response.body) throw Error();
      const reader=response.body.getReader();
      const chunks=[];
      let length=0;
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        length+=value.length;
        if(length>24000000) { await reader.cancel(); throw Error(); }
        chunks.push(value);
      }
      const bytes=new Uint8Array(length);
      let i=0;
      for (const part of chunks) {bytes.set(part,i); i+=part.length;}
      return bytes;
    }
    return view.app.vault.adapter.readBinary(name);
  }
  async function asset(url,relative,css=false) {
    if (!css && /^data:(?:image\/(?:png|jpeg|gif|webp|svg\+xml|avif)|font\/[\w-]+)[;,]/i.test(relative)) return relative;
    if (!relative || relative[0]==='#') return '';
    try {
      const name=localFrom(url,relative);
      const ext=name.split('.').pop().toLowerCase();
      if (css ? ext!=='css' : !Object.hasOwn(mime,ext)) return '';
      if (!cache.has(name)) cache.set(name,read(name).then(bytes=>
        css?new TextDecoder().decode(bytes):'data:'+mime[ext]+';base64,'+b64(bytes)));
      return await cache.get(name);
    } catch { return ''; }
  }
  async function sheet(item) {
    const src=item.href ? await asset(base,item.href,true) : item.text;
    if (!src) return '';
    const url=item.href ? new URL(item.href,base).href : base;
    const pattern=/url\(\s*['"]?([^'")]+?)['"]?\s*\)/gi;
    const hits=new Map();
    for (const m of src.matchAll(pattern)) if (m[1][0]!=='#' && !m[1].startsWith('data:')) hits.set(m[1],'');
    await pool([...hits.keys()],async k=>hits.set(k,await asset(url,k)));
    return src.replace(pattern,(m,k)=>hits.has(k)?'url("'+hits.get(k)+'")':m);
  }
  return {image:src=>asset(base,src),sheet};
}

const htmlEditorStyle = [
  'html{scroll-behavior:auto!important;overflow-anchor:none}',
  'body [data-vhb-text]{cursor:text!important;pointer-events:auto!important;user-select:text!important;',
  '-webkit-user-select:text!important;caret-color:currentColor!important;outline-offset:2px!important}',
  '[data-vhb-text]:hover{outline:1px dashed #689dd4!important}',
  '[data-vhb-text="live"]{text-decoration:underline dotted #8495aa!important;text-underline-offset:3px}',
  '[data-vhb-text]:focus{outline:2px solid #499aef!important;border-radius:2px}',
  '[data-vhb-text].vhb-changed{box-shadow:inset 0 -2px #e78633!important}',
  '[data-vhb-text]:empty{min-inline-size:1em;min-block-size:1em;outline:1px dashed #8b9aaa}',
  'span[data-vhb-text]:empty{display:inline-block}',
  'body>span[data-vhb-text]:only-child:empty{display:block;min-height:2em;margin:12px}',
  'body [data-vhb-text][data-vhb-block]{white-space:pre-wrap!important;overflow-wrap:anywhere}',
  'a,button,summary,label{cursor:default}*{animation-play-state:paused!important;transition:none!important}'
].join('');

function htmlNodeKey(text) {
  const steps=['#'+[...text.parentNode.childNodes].filter(n=>n.nodeType===3).indexOf(text)];
  for (let n=text.parentElement;n && n.localName!=='body';n=n.parentElement) {
    const i=[...n.parentElement.children].filter(el=>el.localName===n.localName).indexOf(n);
    steps.push(n.localName+':'+i);
  }
  return 'body/'+steps.reverse().join('/');
}

function enableHtmlText(el,field,inputs) {
  el.setAttribute('contenteditable','plaintext-only');
  if (el.contentEditable!=='plaintext-only') el.contentEditable='true';
  el.setAttribute('data-vhb-text',field.kind);
  el.setAttribute('role','textbox');
  el.spellcheck=false;
  el.setAttribute('autocapitalize','off');
  el.setAttribute('autocorrect','off');
  if (el.closest('pre')) el.setAttribute('data-vhb-block','');
  if (field.kind==='live') el.title='Текст создаёт скрипт. Правка будет видна в Vault HTML Browser.';
  inputs.set(el,field);
}

async function renderHtmlPage(view,s,doc,live) {
  const model=s.model,assets=htmlAssets(view,s.file),inputs=new Map(),images=[];
  const page=live?.root?.t==='body'?live:model;
  const allowed=new Set(('main article section header footer nav aside address hgroup search div span p pre blockquote '+
    'h1 h2 h3 h4 h5 h6 ul ol li dl dt dd menu figure figcaption picture img br wbr hr a abbr b bdi bdo cite code '+
    'data dfn em i kbd mark q ruby rp rt s samp small strong sub sup time u var del ins table caption colgroup col '+
    'tbody thead tfoot tr td th details summary section label button fieldset legend input select optgroup option '+
    'progress meter output dialog center font tt big strike nobr video audio canvas').split(' '));
  const svg=new Set('svg g path rect line ellipse polygon polyline circle text tspan defs linearGradient radialGradient stop clipPath mask'.split(' '));
  const copyAttrs=(el,attrs)=>{
    for (const [name,value] of attrs) {
      if (typeof name!=='string' || typeof value!=='string' || name.startsWith('data-vhb-')) continue;
      if (!/^(?:id|class|lang|dir|hidden|open|role|style|align|title|width|height|alt|placeholder|start|reversed|colspan|rowspan|scope|size|border|cellpadding|cellspacing|color|face|type|datetime|checked|selected|aria-[\w-]+|data-[\w-]+|d|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|viewBox|preserveAspectRatio|points|offset|transform|stroke(?:-[a-z-]+)?|fill(?:-rule)?|opacity|text-anchor|font-size|stop-color)$/.test(name)) continue;
      if (name==='type' && (el.localName==='button'||(el.localName==='input'&&!/^(hidden|checkbox|radio|text|search|number|range|date)$/.test(value)))) continue;
      el.setAttribute(name,value);
    }
  };
  function build(node,el,key,depth) {
    if (depth>160) return;
    copyAttrs(el,node.a);
    const counts=new Map();
    const empty=!node.c.length && model.slots.get(key+'/#0')?.empty;
    let textIndex=0;
    for (const child of empty ? [''] : node.c) {
      if (typeof child==='string') {
        const k=key+'/#'+textIndex++;
        const field=(empty || child.trim()) && htmlTextField(model,k,child);
        if (!field || el.closest('select,svg,canvas,audio,video')) {
          el.appendChild(doc.createTextNode(child));
          continue;
        }
        let target=el;
        if (el===doc.body || node.c.length>1 || el.localName==='button' || el.localName==='summary') {
          target=doc.createElement('span');
          el.appendChild(target);
        }
        target.textContent=child;
        enableHtmlText(target,field,inputs);
      } else {
        const t=child.t;
        if (typeof t!=='string' || !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(t)) continue;
        const i=counts.get(t)||0;
        counts.set(t,i+1);
        if (/^(?:script|style|meta|base|link|iframe|embed|object|template|noscript|noembed|noframes|plaintext|xmp)$/i.test(t)) continue;
        const element=svg.has(t)?doc.createElementNS('http://www.w3.org/2000/svg',t):
          doc.createElement(allowed.has(t)?t:t==='form'?'div':'span');
        el.appendChild(element);
        build(child,element,key+'/'+t+':'+i,depth+1);
        if (t==='button') element.type='button';
        if (t==='select' || t==='input') element.disabled=true;
        if (t==='img') {
          const a=Object.fromEntries(child.a);
          const src=a['data-vhb-img']?'/'+a['data-vhb-img']:a.src;
          if (src) images.push([element,src]);
        }
      }
    }
  }
  copyAttrs(doc.documentElement,page.attrs);
  build(page.root,doc.body,'body',0);
  const styles=model.sheets.map(item=>{
    const el=doc.createElement('style');
    if (item.media) el.media=item.media;
    doc.head.appendChild(el);
    return [el,item];
  });
  await Promise.all([
    pool(styles,async ([el,item])=>{el.textContent=await assets.sheet(item);}),
    pool(images,async ([el,src])=>{const data=await assets.image(src); if(data) el.src=data;})
  ]);
  const style=doc.createElement('style');
  style.textContent=htmlEditorStyle;
  doc.head.appendChild(style);
  doc.addEventListener('click',e=>{
    if (e.target.closest('a,button,label') || (e.target.closest('summary') && e.target.closest('[data-vhb-text]')))
      e.preventDefault();
  },true);
  return inputs;
}
