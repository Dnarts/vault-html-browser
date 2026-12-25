// Use the HTML5 parser's UTF-16 offsets, never a global search for a string.
// A repeated word in a footer or in an inline script must stay untouched.
function htmlSource(source) {
  const parsed = vhbHTML.parse(source,{sourceCodeLocationInfo:true});
  const html = parsed.childNodes.find(n=>n.tagName==='html');
  const body = html?.childNodes.find(n=>n.tagName==='body');
  if (!body) throw Error('В этом документе нет текстовой страницы.');
  const slots = new Map(), sheets = [];
  const special = /^(script|noscript|style|template|iframe|object|embed|link|meta|base|noembed|noframes|xmp|plaintext)$/i;
  const attrs = n => n.attrs.map(a=>[a.name,a.value]);
  const metadata = /<!--vhb-live-v1:([A-Za-z0-9+/=]+)-->$/.exec(source);
  let overlays = [], end = source.length;
  if (metadata) {
    try {
      overlays = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(metadata[1]),c=>c.charCodeAt(0))));
      if (!Array.isArray(overlays) || overlays.some(r=>!Array.isArray(r) || r.length!==3 ||
          r.some(v=>typeof v!=='string'))) throw Error();
      end = metadata.index;
    } catch { throw Error('Невозможно прочитать сохранённые правки динамического текста.'); }
  }
  function saveStyle(node) {
    const a = Object.fromEntries(attrs(node));
    if (node.tagName === 'style') sheets.push({text:node.childNodes.map(n=>n.value || '').join(''),media:a.media});
    if (node.tagName === 'link' && a.href && a.rel?.toLowerCase().split(/\s+/).includes('stylesheet'))
      sheets.push({href:a.href,media:a.media});
  }
  for (const n of html.childNodes.find(n=>n.tagName==='head')?.childNodes || []) if (n.tagName) saveStyle(n);
  function walk(node,key,depth) {
    const a = attrs(node);
    const c = [], counts = new Map();
    let textIndex = 0;
    if (depth > 160) return {t:node.tagName,a,c};
    for (const n of node.childNodes || []) {
      if (n.nodeName === '#text') {
        const k = key + '/#' + textIndex++;
        const loc = n.sourceCodeLocation;
        if (loc && loc.endOffset <= end) {
          let start=loc.startOffset;
          const finish=loc.endOffset;
          // HTML ignores the first line break after these start tags. Some
          // parser tokens include that break in their range and some do not.
          if (/^(pre|listing|textarea)$/.test(node.tagName) && start===node.sourceCodeLocation?.startTag?.endOffset)
            start += source.slice(start,start+2).match(/^(?:\r\n?|\n)/)?.[0].length || 0;
          const raw=source.slice(start,finish);
          // In malformed tables HTML5 foster parenting can merge text from
          // several discontinuous source ranges. Never replace intervening tags.
          if (!raw.includes('<') || raw.replace(/\r\n?/g,'\n') === n.value)
            slots.set(k,{start,end:finish,original:n.value});
        }
        c.push(n.value);
      } else if (n.tagName) {
        if (special.test(n.tagName)) { saveStyle(n); continue; }
        const i = counts.get(n.tagName) || 0;
        counts.set(n.tagName,i+1);
        c.push(walk(n,key+'/'+n.tagName+':'+i,depth+1));
      }
    }
    if (!c.length && !node.childNodes.length && /^(body|p|h[1-6]|li|td|th|figcaption|blockquote|caption|dt|dd|label|summary|div|span|a|button)$/.test(node.tagName)) {
      const loc=node.sourceCodeLocation;
      if (loc?.startTag && loc.endTag && loc.startTag.endOffset===loc.endTag.startOffset)
        slots.set(key+'/#0',{start:loc.startTag.endOffset,end:loc.startTag.endOffset,original:'',empty:true});
    }
    return {t:node.tagName,a,c};
  }
  const root = walk(body,'body',0);
  if (!source.length) slots.set('body/#0',{start:0,end:0,original:'',empty:true});
  return {root,attrs:attrs(html),slots,sheets,overlays,end};
}

function htmlTextField(model,key,text) {
  const slot = model.slots.get(key);
  if (slot?.original === text) return {kind:'text',key,...slot,initial:{text}};
  if (!text.trim()) return null;
  const previous = model.overlays.find(([k,,to])=>k===key && to===text);
  return {kind:'live',key,start:key,from:previous?.[1] ?? text,initial:{text}};
}

function htmlEditValue(el,field) {
  if (field.kind !== 'text' && field.kind !== 'live') return lessonValue(el,field.kind);
  // plain-text editing produces line feeds in Chromium and BRs in WebKit.
  let text = '';
  function collect(n) {
    if (n.nodeType === 3) text += n.data;
    else if (n.localName === 'br') text += '\n';
    else {
      if ((n.localName==='div' || n.localName==='p') && text && !text.endsWith('\n')) text+='\n';
      for (const child of n.childNodes) collect(child);
    }
  }
  collect(el);
  if (el.childNodes.length === 1 && el.firstChild?.localName === 'br') text='';
  return {text};
}

function pagePatch(source,model,changes) {
  const overlays = model.overlays.map(r=>r.slice());
  const edits = [];
  let dynamic = false;
  for (const [field,{text}] of changes) {
    if (typeof text !== 'string' || text.includes('\0') || text.isWellFormed?.() === false)
      throw Error('Недопустимый символ в тексте.');
    if (field.kind === 'live') {
      dynamic = true;
      const at = overlays.findIndex(([key,from])=>key===field.key && from===field.from);
      if (at!==-1) overlays.splice(at,1);
      if (text!==field.from) overlays.push([field.key,field.from,text]);
      continue;
    }
    if (field.kind !== 'text') throw Error('Неизвестное поле.');
    const slot=model.slots.get(field.key);
    if (!slot || slot.start!==field.start || slot.end!==field.end || slot.original!==field.initial.text)
      throw Error('Положение текста изменилось. Откройте документ заново.');
    // Keep unchanged indentation, original entity spelling and CRLF at the edges.
    const raw=source.slice(slot.start,slot.end);
    const prefix=raw.match(/^[ \t\r\n]*/)[0], suffix=raw.match(/[ \t\r\n]*$/)[0];
    const before=prefix.replace(/\r\n?/g,'\n'), after=suffix.replace(/\r\n?/g,'\n');
    const keepEdges=before.length+after.length<=text.length && text.startsWith(before) && text.endsWith(after);
    const content=keepEdges?text.slice(before.length,text.length-after.length):text;
    const escaped=lessonEscape(content).replace(/\r\n?|\n/g,raw.includes('\r\n')?'\r\n':'\n');
    edits.push([slot,keepEdges?prefix+escaped+suffix:escaped,text]);
  }
  let at=0;
  const parts=[];
  const expected=new Map();
  let offset=0;
  for (const [{start,end},value,text] of edits.sort((a,b)=>a[0].start-b[0].start)) {
    if (start<at || end>model.end) throw Error('Пересечение полей. Сохранение остановлено.');
    if (text) expected.set(start+offset,text.replace(/\r\n?/g,'\n'));
    offset+=value.length-(end-start);
    parts.push(source.slice(at,start),value);
    at=end;
  }
  parts.push(source.slice(at,dynamic?model.end:source.length));
  if (dynamic && overlays.length) {
    const encoded=b64(new TextEncoder().encode(JSON.stringify(overlays)));
    if (encoded.length>4000000 || overlays.length>5000) throw Error('Слишком много правок динамического текста.');
    parts.push('<!--vhb-live-v1:'+encoded+'-->');
  }
  const result=parts.join('');
  // Reject edge cases such as a new character completing an unfinished tag.
  const verify=htmlSource(result);
  for (const field of verify.slots.values())
    if (expected.get(field.start)===field.original) expected.delete(field.start);
  if (expected.size) throw Error('Браузер меняет границы этого фрагмента. Исходный файл оставлен без изменений.');
  return result;
}
