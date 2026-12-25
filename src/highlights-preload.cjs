'use strict';

// Isolated world, no bridge to page JS. Do not rewrite the document's text
// nodes: the lesson, its links and the Hebrew dictionary use those nodes too.
if (process.isMainFrame && /^https:\/\/v-[0-9a-f]{32}\.invalid$/.test(location.origin) &&
    /(?:\.html?|\/)$/i.test(location.pathname)) {
  const { ipcRenderer } = require('electron');
  window.addEventListener('wheel', (event) => {
    if (!event.isTrusted) return;
    if (event.ctrlKey) {
      ipcRenderer.sendToHost('dnarts:pinch', event.deltaY);
      return;
    }
    if (Math.abs(event.deltaX) >= 8 && Math.abs(event.deltaX) >= Math.abs(event.deltaY) * 2.6) {
      let el = event.target instanceof Element ? event.target : null;
      while (el && el !== document.body) {
        if (el.scrollWidth > el.clientWidth + 4) {
          const ox = getComputedStyle(el).overflowX;
          if (ox === 'auto' || ox === 'scroll') return;
        }
        el = el.parentElement;
      }
      ipcRenderer.sendToHost('dnarts:hswipe', event.deltaX, event.deltaY);
    }
  }, { passive: true, capture: true });
  /* CARD_BUTTONS */
  const init = () => {
    applyLiveText();
    installCardButtons((id, top) => ipcRenderer.sendToHost('vhb:edit-card', id, top));
    installMarker(ipcRenderer);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, {once:true});
  else init();
}

function installMarker(ipc) {
  if (!document.body || !CSS.highlights || !window.Highlight) return;
  const key = 'vhb-marker';
  const channel = 'vhb:highlights';
  const excluded = 'script,style,noscript,template,svg,canvas,textarea,select,input,button,' +
    '[contenteditable]:not([contenteditable="false"]),[role="textbox"],#qa-he-dictionary,[data-vhb-marker]';
  let marks = [], painted = [], ready = false, saving = false, operation;
  let restored = false, repaintTimer, tipTimer;
  const strikeKey = 'vhb-strike', noteKey = 'vhb-comment';
  const style = document.createElement('style');
  style.textContent = `
    ::highlight(vhb-marker){background-color:rgba(242,201,76,.18);text-decoration-line:underline;text-decoration-color:#f2c94c;text-decoration-thickness:2px;text-underline-offset:2px}
  `;
  document.head.append(style);
  const host = document.createElement('div');
  host.setAttribute('data-vhb-marker','');
  host.style.cssText = 'all:initial!important;display:none!important;position:fixed!important;z-index:2147483647!important;' +
    'width:max-content!important;height:max-content!important;pointer-events:auto!important;user-select:none!important;' +
    'isolation:isolate!important;line-height:1!important;direction:ltr!important;';
  const shadow = host.attachShadow({mode:'closed'});
  shadow.innerHTML = `<style>
    *{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}
    [hidden]{display:none!important}
    button{cursor:pointer;color:#fff;background:none;border:0;padding:0}
    button:disabled{opacity:.5;cursor:default}
    button:focus-visible{outline:2px solid #87caff;outline-offset:-2px}
    button:active:not(:disabled){transform:scale(.95)}
    .tools,.note,output{background:#17191d;color:#f8f9fb;box-shadow:0 4px 16px #0005,0 0 0 1px #84868a;border-radius:11px}
    .tools{height:38px;display:flex;gap:3px;align-items:center}
    .tools button{width:38px;height:38px;display:grid;place-items:center;border-radius:10px}
    .tools button:hover{background:#3d4047}
    svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8;pointer-events:none}
    #yellow{color:#ffe36b}
    #strike svg{background:#f0eee5;border-radius:6px;color:#000;padding:1px}
    #comment{color:#91cdff}
    #concept{color:#86e4be}
    #ask{color:#c49573;font:650 24px/1 system-ui,sans-serif}
    .tools button{max-width:calc((100vw - 26px)/6)}
    #concept svg[hidden],#concept[hidden]{display:none!important}
    #concept.repeat{background:#86e4be1a}
    #erase{color:#ffd6c7}
    .note{width:min(315px,calc(100vw - 12px));padding:13px;max-height:calc(100vh - 12px);overflow:auto}
    header,footer{display:flex;align-items:center;gap:8px}
    header{margin-bottom:10px;color:#a7d5ff;font-weight:600}
    header svg{width:18px;height:18px}
    textarea{width:100%;min-height:58px;height:min(112px,33vh);max-height:48vh;display:block;
      padding:9px;border:1px solid #5b6372;resize:vertical;border-radius:7px;
      background:#23272e;color:white;font-size:15px;user-select:text}
    textarea:focus{outline:1px solid #8dcbff}
    textarea::placeholder{color:#adb6c3}
    footer{flex-direction:column;align-items:stretch;margin-top:11px;gap:8px}
    footer button{min-height:30px;background:#353941;border-radius:6px;padding:4px 10px;font-weight:500;white-space:nowrap}
    footer button:hover{filter:brightness(1.2)}
    .dels{display:flex;gap:8px;justify-content:flex-start}
    .actions{display:flex;gap:6px;justify-content:flex-end}
    #delete,#delete-comment{color:#ffb4ab;background:transparent;padding:4px 6px}
    #save{background:#a3d7ff;color:#102033}
    .error{color:#ffc4b3;margin-top:8px}
    output{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);padding:10px 15px;
      width:max-content;max-width:80vw;font:14px/1.4 system-ui;text-align:center}
    </style>
    <div class="tools" role="group" aria-label="Annotations">
      <button id="erase" title="Remove annotation" aria-label="Remove annotation" hidden>
        <svg viewBox="0 0 24 24"><path d="M9 20H6l-4-4a2 2 0 0 1 0-3L13 2a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-9 9H9ZM7 8l10 10M12 20h10"/></svg>
      </button>
      <button id="yellow" title="Highlight" aria-label="Highlight">
        <svg viewBox="0 0 24 24"><path d="m13 3 8 8-8 8-8-8zM5 11l-1 5 4 4 5-1M5 17l-3 3h6"/><path d="M3 22h18" stroke-width="2.6"/></svg>
      </button>
      <button id="strike" title="Strikethrough" aria-label="Strikethrough">
        <svg viewBox="0 0 24 24"><path d="M5 19 11 5h2l6 14M8 15h8" stroke-width="1.6"/><path d="M2 13Q9 10 14 11T22 9" stroke-width="2.8"/></svg>
      </button>
      <button id="comment" title="Comment" aria-label="Comment">
        <svg viewBox="0 0 24 24"><path d="M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7"/></svg>
      </button>
      <button id="concept" title="Создать иллюстрацию" aria-label="Создать иллюстрацию" hidden>
        <svg class="create" viewBox="0 0 24 24"><path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M16 6h6m-3-3v6M3 18l5-5 4 4 4-5 5 5"/><circle cx="9" cy="8" r="1.6"/></svg>
        <svg class="again" viewBox="0 0 24 24" hidden><path d="M3 11a9 9 0 0 1 15-6l3 3M21 3v5h-5M21 13a9 9 0 0 1-15 6l-3-3m0 5v-5h5"/></svg>
      </button>
      <button id="ask" title="Спросить о выделенном тексте в Agent Client" aria-label="Добавить выделенный текст в черновик Agent Client" hidden>?</button>
    </div>
    <section class="note" role="dialog" aria-label="Comment" hidden>
      <header><svg viewBox="0 0 24 24"><path d="M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7"/></svg>Comment</header>
      <textarea dir="auto" maxlength="8000" placeholder="Write a note…" aria-label="Comment text"></textarea>
      <div class="error" role="alert" hidden></div>
      <footer><div class="dels"><button id="delete">Delete Note</button><button id="delete-comment">Delete Comment</button></div><div class="actions"><button id="cancel">Cancel</button><button id="save" title="Save (⌘ + Enter)">Save</button></div></footer>
    </section>
    <output role="status" hidden></output>`;
  document.documentElement.append(host);
  const $ = s=>shadow.querySelector(s);
  const tools=$('.tools'), editor=$('.note'), text=$('textarea'), tip=$('output'), error=$('.error');
  function hide() {
    clearTimeout(tipTimer);
    operation = null;
    editor.hidden = true;
    text.value='';
    host.style.setProperty('display','none','important');
  }
  function message(value) {
    if (!editor.hidden) {error.textContent=value;error.hidden=false;return;}
    hide();
    tools.hidden = true;
    tip.hidden = false;
    tip.textContent = value;
    host.style.setProperty('display','contents','important');
    tipTimer = setTimeout(hide, 4000);
  }
  function place() {
    if (!operation) return;
    const {range,x,y} = operation;
    const rects = [...range.getClientRects()].filter(r=>r.width && r.height);
    const distance = r=>Math.abs((r.top+r.bottom)/2-y);
    const line = rects.length ? rects.reduce((a,b)=>distance(a)<=distance(b) ? a : b) : range.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    const gap = 8, margin = 5;
    const {width:w,height:h}=host.getBoundingClientRect();
    let left = x-w/2, top = line.top-gap-h;
    if (top<margin && editor.hidden) {
      const mid = (line.top+line.bottom)/2;
      const row = rects.filter(r=>r.top<=mid && r.bottom>=mid);
      const right = Math.max(line.right,...row.map(r=>r.right))+gap;
      const before = Math.min(line.left,...row.map(r=>r.left))-gap-w;
      if (right+w+margin<=width && (before<margin || right-x<x-before-w)) left=right;
      else if (before>=margin) left=before;
      else left=x<width/2 ? x+gap : x-gap-w;
    } else if (top<margin) top=line.bottom+gap;
    const clamp = (p, bound, size) => Math.max(margin,Math.min(bound-size-margin,p));
    host.style.setProperty('left',clamp(left,width,w)+'px','important');
    host.style.setProperty('top',clamp(top,innerHeight,h)+'px','important');
  }
  // The lesson has no access to this button or the host channel.
  const askButton=$('#ask');
  askButton.remove();
  let quoteSend=null;
  function quoteControls(op) {
    if (!quoteSend) {
      askButton.remove();
      return;
    }
    if (!askButton.parentNode) $('#concept').after(askButton);
    askButton.hidden=!op?.selectedText || !!op.onlyErase;
  }
  /* CONCEPT_UI */
  function show(range, event, action) {
    hide();
    const rect=range.getClientRects()[0] || range.getBoundingClientRect();
    operation = {...action,range:range.cloneRange(),x:event?.clientX ?? (rect.left+rect.right)/2,
      y:event?.clientY ?? (rect.top+rect.bottom)/2};
    const {visual,onlyErase,comment}=action;
    $('#erase').hidden=!visual;
    $('#yellow').hidden=onlyErase || !!(visual && !visual.kind);
    $('#strike').hidden=onlyErase || visual?.kind==='strike';
    $('#comment').hidden=!!onlyErase;
    conceptControls(operation);
    quoteControls(operation);
    $('#comment').title=comment ? 'Open comment' : 'Add comment';
    tip.hidden=true;
    tools.hidden=false;
    host.style.setProperty('display','block','important');
    place();
  }
  function openComment() {
    tools.hidden=true;
    editor.hidden=false;
    error.hidden=true;
    text.value=operation.comment?.note || '';
    const m=operation.comment;
    $('#delete').hidden=!m || m.kind==='comment';
    $('#delete-comment').hidden=!m?.note;
    $('.dels').hidden=$('#delete').hidden && $('#delete-comment').hidden;
    $('#save').disabled=!text.value.trim();
    place();
    getSelection()?.removeAllRanges();
    text.focus({preventScroll:true});
    text.setSelectionRange(text.value.length,text.value.length);
  }
  // UTF-16 offsets match native Range offsets. Short quotes on both sides
  // resynchronise after preceding text changes and disambiguate repetitions.
  function indexText() {
    const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    const nodes = [];
    let text = '';
    for (let n=walker.nextNode();n;n=walker.nextNode()) {
      if (!n.length || n.parentElement?.closest(excluded)) continue;
      nodes.push({n,offset:text.length});
      text += n.data;
    }
    return {nodes,text};
  }
  function locate(mark,text) {
    const {quote,start,prefix,suffix} = mark;
    if (text.startsWith(quote,start) && text.slice(Math.max(0,start-prefix.length),start)===prefix &&
        text.slice(start+quote.length,start+quote.length+suffix.length)===suffix) return start;
    let best=-1, score=-1, tied=false;
    for (let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+1)) {
      let left=0,right=0;
      while (left<prefix.length && text[at-left-1]===prefix[prefix.length-left-1]) left++;
      while (right<suffix.length && text[at+quote.length+right]===suffix[right]) right++;
      if (left+right>score) {best=at;score=left+right;tied=false;}
      else if (left+right===score) tied=true;
    }
    return tied ? -1 : best;
  }

  // Each line is drawn from live text rectangles. No markup or coordinates
  // are saved in the lesson. The same id gives the same ink on every redraw.
  const ink=document.createElement('div');
  ink.setAttribute('data-vhb-ink','');
  ink.setAttribute('aria-hidden','true');
  ink.style.cssText='all:initial!important;position:fixed!important;inset:0!important;display:block!important;'+
    'pointer-events:none!important;z-index:2147483645!important;overflow:hidden!important;contain:strict!important';
  const surface=ink.attachShadow({mode:'closed'});
  const ns='http://www.w3.org/2000/svg';
  const sheet=document.createElementNS(ns,'svg');
  sheet.setAttribute('width','100%');
  sheet.setAttribute('height','100%');
  sheet.style.cssText='display:block;pointer-events:none';
  surface.append(sheet);
  document.documentElement.append(ink);
  let frame=0, inkMarks=[];
  function scheduleInk() {
    if (!frame && inkMarks.length) frame=requestAnimationFrame(drawInk);
  }
  function lineBoxes(parts) {
    const boxes=[];
    for (const piece of parts) {
      if (!piece.startContainer.isConnected) continue;
      for (const r of piece.getClientRects()) {
        if (r.width<.3 || !r.height || r.bottom<=0 || r.top>=innerHeight || r.right<=0 || r.left>=innerWidth) continue;
        const mid=r.top+r.height/2;
        const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;
        const above=document.elementFromPoint(x,Math.min(innerHeight-1,Math.max(0,mid)));
        const parent=piece.startContainer.parentElement;
        if (above && parent && !above.contains(parent) && !parent.contains(above)) continue;
        boxes.push({x:r.left,end:r.right,y:mid,h:r.height});
      }
    }
    // Visual order may be opposite to DOM order in bilingual paragraphs.
    boxes.sort((a,b)=>a.y-b.y);
    const rows=[];
    for (const box of boxes) {
      const row=rows.at(-1);
      if (row && Math.abs(row[0].y-box.y)<Math.min(row[0].h,box.h)*.42) row.push(box);
      else rows.push([box]);
    }
    const lines=[];
    for (const row of rows) {
      let last;
      for (const box of row.sort((a,b)=>a.x-b.x)) {
        if (last && box.x-last.end<Math.max(3,box.h*.3)) {
          last.end=Math.max(last.end,box.end);
          if (box.h>last.h) {last.h=box.h;last.y=box.y;}
        } else {
          last=box;
          lines.push(box);
        }
      }
    }
    return lines;
  }
  function stroke({x,end,y,h}, id) {
    let seed=parseInt(id.slice(0,8),16);
    const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)-.5;
    const weight=Math.min(5.6,Math.max(2.05,h*.135));
    const length=end-x+2, count=Math.max(3,Math.ceil(length/9));
    const upper=[], lower=[];
    const phase=6*rnd(), tilt=rnd()*Math.min(.19*h,length*.05);
    for (let i=0;i<=count;i++) {
      const t=i/count;
      const px=x-1+t*length;
      const py=y+tilt*(t-.5)+weight*(.23*Math.sin(t*length/24+phase)+.28*rnd());
      const radius=weight*(.53+.22*rnd()) * (i===0 || i===count ? .48 : 1);
      upper.push(px.toFixed(1)+' '+(py-radius).toFixed(1));
      lower.push(px.toFixed(1)+' '+(py+radius).toFixed(1));
    }
    return 'M'+upper.concat(lower.reverse()).join('L')+'Z';
  }
  function badge(box, color) {
    const cx=Math.min(innerWidth-7,box.end+5), cy=Math.max(7,box.y-box.h*.32);
    const g=document.createElementNS(ns,'g');
    const c=document.createElementNS(ns,'circle');
    c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r','4.5');
    c.setAttribute('fill',color);c.setAttribute('stroke','#17191d');c.setAttribute('stroke-width','1.2');
    const l=document.createElementNS(ns,'path');
    l.setAttribute('d','M'+(cx-2)+' '+cy+'h4');
    l.setAttribute('stroke','#17191d');l.setAttribute('stroke-width','1.2');l.setAttribute('stroke-linecap','round');
    g.append(c,l);
    return g;
  }
  function drawInk() {
    frame=0;
    const lines=document.createDocumentFragment();
    for (const {mark,parts} of inkMarks) {
      const boxes=lineBoxes(parts);
      for (const box of boxes) {
        if (mark.kind==='comment') {
          const path=document.createElementNS(ns,'path');
          path.setAttribute('d','M'+box.x+' '+(box.y+box.h*.47)+'H'+box.end);
          path.setAttribute('stroke','#368ee5');
          path.setAttribute('stroke-width','2.1');
          path.setAttribute('stroke-dasharray','2 4');
          path.setAttribute('stroke-linecap','round');
          path.setAttribute('fill','none');
          lines.append(path);
        } else if (mark.kind==='strike') {
          const path=document.createElementNS(ns,'path');
          path.setAttribute('d',stroke(box,mark.id));
          path.setAttribute('fill','#000');
          // A hairline rim separates real black ink from a dark background.
          path.setAttribute('stroke','rgba(255,255,246,.66)');
          path.setAttribute('stroke-width','1.45');
          path.setAttribute('stroke-linejoin','round');
          path.setAttribute('paint-order','stroke fill');
          lines.append(path);
        }
      }
      if (mark.note && mark.kind!=='comment' && boxes.length) {
        lines.append(badge(boxes[0],mark.kind==='strike'?'#368ee5':'#f2c94c'));
      }
    }
    sheet.replaceChildren(lines);
  }
  function paint() {
    painted=[];
    const groups=new Map([[key,new Highlight()],[strikeKey,new Highlight()],[noteKey,new Highlight()]]);
    if (marks.length) {
      const {nodes,text}=indexText();
      for (const mark of marks) {
        const start=locate(mark,text);
        if (start<0) continue;
        const end=start+mark.quote.length;
        const first=nodes.findIndex(({n,offset})=>offset+n.length>start);
        const last=nodes.findIndex(({n,offset})=>offset+n.length>=end);
        if (first<0 || last<0) continue;
        const range=document.createRange();
        range.setStart(nodes[first].n,start-nodes[first].offset);
        range.setEnd(nodes[last].n,end-nodes[last].offset);
        const parts=[];
        if (mark.kind || mark.note) {
          for (let i=first;i<=last;i++) {
            const {n,offset}=nodes[i];
            const r=document.createRange();
            r.setStart(n,Math.max(0,start-offset));
            r.setEnd(n,Math.min(n.length,end-offset));
            parts.push(r);
          }
        }
        groups.get(mark.kind==='comment'?noteKey:mark.kind==='strike'?strikeKey:key).add(range);
        painted.push({mark,range,start,end,parts});
      }
    }
    for (const [name,group] of groups) {
      if (group.size) CSS.highlights.set(name,group);
      else CSS.highlights.delete(name);
    }
    inkMarks=painted.filter(item=>item.parts.length);
    if (inkMarks.length) scheduleInk();
    else sheet.replaceChildren();
  }
  async function sync(next) {
    if (saving) return false;
    saving=true;
    try {
      const result=await ipc.invoke(channel,next ? 'save':'load',next);
      if (!result?.ok) throw Error('Storage unavailable');
      if (!next && ready && JSON.stringify(marks)===JSON.stringify(result.marks)) return true;
      marks=result.marks;
      ready=true;
      paint();
      return true;
    } catch {
      message(next?'Failed to save annotation. Please try again.':'Failed to load annotations.');
      return false;
    } finally {
      saving=false;
    }
  }
  function anchor(source,start,end) {
    return {id:crypto.randomUUID(),start,quote:source.slice(start,end),
      prefix:source.slice(Math.max(0,start-48),start),suffix:source.slice(end,end+48)};
  }
  function selected(event) {
    if (!ready || saving || !editor.hidden || document.activeElement?.closest('textarea,input,[contenteditable="true"]')) return;
    const s=getSelection();
    if (!s || s.isCollapsed || !s.rangeCount || !s.toString().trim()) return;
    const range=s.getRangeAt(0);
    const {nodes,text:source}=indexText();
    let start,end;
    for (const {n,offset} of nodes) {
      if (!range.intersectsNode(n)) continue;
      const lo=n===range.startContainer ? range.startOffset : 0;
      const hi=n===range.endContainer ? range.endOffset : n.length;
      if (hi<=lo) continue;
      start ??= offset+lo;
      end=offset+hi;
    }
    if (start===undefined) return;
    while (start<end && /\s/.test(source[start])) start++;
    while (end>start && /\s/.test(source[end-1])) end--;
    if (end<=start) return;
    if (end-start>65536) return message('Select a shorter text fragment.');
    const inside=painted.filter(p=>p.start<=start && p.end>=end);
    const visual=inside.find(p=>p.mark.kind!=='comment')?.mark;
    const comment=inside.find(p=>p.mark.kind==='comment')?.mark;
    const selectedText=s.toString().trim();
    show(range,event,{source,start,end,visual,comment,selectedText});
  }
  // Preserve neighbouring text and independent comments when changing only
  // a portion of a highlight. New ids keep edits compatible with stale tabs.
  function visualEdit(op,tool) {
    if (op.onlyErase) return marks.filter(m=>m.id!==op.visual.id);
    const {source,start,end}=op;
    const kept=[], replaced=new Set();
    for (const p of painted) {
      if (p.mark.kind==='comment' || p.end<=start || p.start>=end) continue;
      replaced.add(p.mark.id);
      for (const [a,b] of [[p.start,start],[end,p.end]]) {
        if (a>=b || !source.slice(a,b).trim()) continue;
        const fragment=anchor(source,a,b);
        if (p.mark.kind) fragment.kind=p.mark.kind;
        kept.push(fragment);
      }
    }
    if (tool!=='erase') {
      const addition=anchor(source,start,end);
      if (tool==='strike') addition.kind='strike';
      kept.push(addition);
    }
    return marks.filter(m=>!replaced.has(m.id)).concat(kept);
  }
  async function act(tool) {
    const op=operation;
    if (!op || saving) return;
    if (tool==='cancel') {hide();return;}
    if (tool==='ask') {
      if (!quoteSend || !op.selectedText || op.onlyErase) return;
      if (op.selectedText.length>65536) return message('Выделите фрагмент покороче.');
      quoteSend(op.selectedText);
      hide();
      return;
    }
    if (tool==='concept') {await conceptAction(op);return;}
    if (tool==='comment') {openComment();return;}
    if (tool==='save' || tool==='delete' || tool==='delete-comment') {
      const note=text.value.trim();
      if (tool==='save' && !note) return;
      if ((tool==='delete' || tool==='delete-comment') && !op.comment) return;
      const next=marks.filter(m=>m.id!==op.comment?.id);
      if (tool==='save') {
        if (op.comment) {
          const updated={id:crypto.randomUUID(),start:op.comment.start,quote:op.comment.quote,
            prefix:op.comment.prefix,suffix:op.comment.suffix,note};
          if (op.comment.kind) updated.kind=op.comment.kind;
          next.push(updated);
        } else {
          const base=anchor(op.source,op.start,op.end);
          next.push({...base,kind:'comment',note});
        }
      } else if (tool==='delete-comment' && op.comment.kind!=='comment') {
        const stripped={id:crypto.randomUUID(),start:op.comment.start,quote:op.comment.quote,
          prefix:op.comment.prefix,suffix:op.comment.suffix};
        if (op.comment.kind) stripped.kind=op.comment.kind;
        next.push(stripped);
      }
      text.readOnly=true;
      const ok=await sync(next);
      text.readOnly=false;
      if (ok && operation===op) hide();
      return;
    }
    if (!['erase','yellow','strike'].includes(tool)) return;
    const next=visualEdit(op,tool);
    const created=(tool==='yellow'||tool==='strike')?next.at(-1):null;
    hide();
    getSelection()?.removeAllRanges();
    const ok=await sync(next);
    if (ok && created) {
      const entry=painted.find(p=>p.mark.id===created.id);
      if (entry) {show(entry.range,null,{comment:entry.mark,visual:entry.mark});openComment();}
    }
  }
  // The closed shadow root keeps comments out of the lesson's markup.
  for (const type of ['pointerdown','mousedown','pointerup','mouseup','dblclick','keyup','input','paste','copy','cut']) {
    shadow.addEventListener(type,e=>{
      e.stopPropagation();
      if (type==='mousedown' && e.target.closest('button')) e.preventDefault();
    });
  }
  shadow.addEventListener('click',e=>{
    e.stopPropagation();
    const b=e.target.closest('button');
    if (b && e.isTrusted && !b.disabled && !b.hidden) {e.preventDefault();act(b.id);}
  });
  text.addEventListener('input',()=>{$('#save').disabled=!text.value.trim();});
  shadow.addEventListener('keydown',e=>{
    e.stopPropagation();
    if (e.key==='Escape') {e.preventDefault();hide();}
    else if ((e.ctrlKey || e.metaKey) && e.key==='Enter' && !e.isComposing && !editor.hidden) {
      e.preventDefault();act('save');
    }
  });
  function dirty() {return !editor.hidden && text.value!==(operation?.comment?.note || '');}
  window.addEventListener('pointerdown',e=>{
    if (e.target!==host && !dirty()) hide();
  },true);
  window.addEventListener('mouseup',e=>{
    if (e.isTrusted && e.button===0 && !e.target.closest?.(excluded)) selected(e);
  },true);
  window.addEventListener('click',e=>{
    if (!e.isTrusted || e.button!==0 || !editor.hidden || !getSelection()?.isCollapsed ||
        e.detail!==1 || e.altKey || e.target.closest?.(excluded+',a,summary,label,[role="button"],[onclick]')) return;
    const hits=painted.filter(p=>Array.from(p.range.getClientRects()).some(r=>
      e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom));
    const annotated=hits.find(p=>p.mark.kind==='comment' || p.mark.note);
    if (annotated) {
      e.stopImmediatePropagation();
      show(annotated.range,e,{comment:annotated.mark,visual:annotated.mark});
      openComment();
      return;
    }
    if (e.target.closest?.('[lang|="he"]') && document.getElementById('qa-he-dictionary')) return;
    if (hits.length) {
      e.stopImmediatePropagation();
      show(hits[0].range,e,{comment:hits[0].mark,visual:hits[0].mark,onlyErase:true});
      openComment();
    }
  },true);
  window.addEventListener('keydown',e=>{if (e.target!==host && e.key==='Escape') hide();},true);
  window.addEventListener('keyup',e=>{if (e.target!==host && (e.shiftKey || e.key==='Shift')) selected();},true);
  window.addEventListener('scroll',()=>{
    if (operation && editor.hidden) hide();
    scheduleInk();
  },true);
  window.addEventListener('resize',()=>{
    if (editor.hidden) hide(); else place();
    scheduleInk();
  });
  new ResizeObserver(scheduleInk).observe(document.body);
  document.fonts?.addEventListener('loadingdone',scheduleInk);
  document.addEventListener('load',scheduleInk,true);
  new MutationObserver(changes=>{
    if (!marks.length || !ready || saving) return;
    scheduleInk();
    if (!changes.some(r=>r.type!=='attributes')) return;
    clearTimeout(repaintTimer);
    repaintTimer=setTimeout(paint,160);
  }).observe(document.body,{subtree:true,childList:true,characterData:true,
    attributes:true,attributeFilter:['class','style','hidden','open','dir']});
  new MutationObserver(scheduleInk).observe(document.documentElement,{attributes:true});
  window.addEventListener('pageshow',e=>{if(e.persisted) sync();});
  window.addEventListener('focus',()=>{if(restored && !operation) sync();});
  // A peer may have updated this lesson while its tab stayed in front.
  setInterval(()=>{
    if(restored && !operation && !saving && !document.hidden &&
        getSelection()?.isCollapsed !== false) sync();
  },5000);
  sync().then(()=>{restored=true;});
}
