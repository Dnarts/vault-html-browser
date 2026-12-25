// A read-only description of the rendered page, never a source of file
// names, markup to write, byte offsets, or permission to save.
function htmlSnapshot() {
  function walk(el,depth) {
    if (el.nodeType === 3) return el.data;
    if (el.nodeType !== 1 || depth > 160 || el.hasAttribute('data-vhb-marker') ||
        /^(script|noscript|style|template|iframe|object|embed|link|meta|base|noembed|noframes|xmp|plaintext)$/i.test(el.localName)) return null;
    const a = [];
    for (const attr of el.attributes) {
      if (/^on|^(nonce|integrity|srcdoc|value|formaction|action|password)$/i.test(attr.name)) continue;
      if (attr.value.length > 1024 * 1024 && attr.name !== 'src') continue;
      a.push([attr.name,attr.value]);
    }
    const c = [];
    for (const child of el.childNodes) {
      const node = walk(child,depth+1);
      if (node !== null) c.push(node);
    }
    return {t:el.localName,a,c};
  }
  if (!document.body) return null;
  return {root:walk(document.body,0),
    attrs:Array.from(document.documentElement.attributes, x=>[x.name,x.value])};
}

// Source-less labels (built by page scripts) have no HTML text range.
// Match a specific text node AND its old value. Never touch attributes,
// editable form controls, script, style, or any foreign document.
function applyLiveText() {
  if (!document.body) return;
  const comments = document.createTreeWalker(document,128);
  let node, encoded;
  while ((node = comments.nextNode())) {
    if (node.data.startsWith('vhb-live-v1:')) encoded = node.data.slice(12);
  }
  if (!encoded || encoded.length > 4000000) return;
  let rows;
  try { rows = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0)))); }
  catch { return; }
  if (!Array.isArray(rows) || !rows.length || rows.length > 5000) return;
  const replacements = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3 || row.some(x => typeof x !== 'string')) continue;
    const [key,from,to] = row;
    if (!key.startsWith('body/') || !from || from === to) continue;
    if (!replacements.has(key)) replacements.set(key,new Map());
    replacements.get(key).set(from,to);
  }
  if (!replacements.size) return;
  const applied = new WeakMap();
  function refresh() {
    if (!document.body) return;
    const targets = new Map();
    // Traverse only the branches which contain a recorded replacement.
    for (const [key,values] of replacements) {
      let el = document.body;
      const steps = key.split('/');
      const n = Number(steps.pop().slice(1));
      if (steps.length > 160) continue;
      for (let i=1;el && i<steps.length;i++) {
        const [name,index] = steps[i].split(':');
        if (/^(script|style|template|noscript|textarea|iframe|object|embed|xmp|plaintext|noembed|noframes)$/i.test(name)) { el=null; break; }
        if (!targets.has(el)) {
          const byTag = new Map();
          for (const child of el.children) {
            if (child.hasAttribute('data-vhb-marker')) continue;
            if (!byTag.has(child.localName)) byTag.set(child.localName,[]);
            byTag.get(child.localName).push(child);
          }
          targets.set(el,byTag);
        }
        el = targets.get(el).get(name)?.[Number(index)];
      }
      if (!el || el.isContentEditable) continue;
      const text = [...el.childNodes].filter(x=>x.nodeType===3)[n];
      if (!text || applied.get(text) === text.data || !values.has(text.data)) continue;
      const value = values.get(text.data);
      applied.set(text,value);
      text.data = value;
    }
  }
  refresh();
  let pending = false;
  new MutationObserver(() => {
    if (!pending) {
      pending = true;
      requestAnimationFrame(()=>{pending=false;refresh();});
    }
  }).observe(document.body,{childList:true,characterData:true,subtree:true});
}
