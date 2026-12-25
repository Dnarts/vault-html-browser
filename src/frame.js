(function startFrame(installInk, opts) {
  'use strict';
  document.currentScript.remove();
  const channel=new MessageChannel(), port=channel.port1;
  /* LESSON_POSITION */
  /* CARD_BUTTONS */
  parent.postMessage({vhbToken:opts.token},'*',[channel.port2]);
  let onConceptStatus;
  const sendPrivate=port.postMessage.bind(port);
  let seq=0,refresh,lastSavedPos=opts.scrollPos||null,suppressSaveUntil=0,wasCollapsed=false;
  function restoreTo(s,allowCancel){
    if(!s||!(s.y>0||s.ratio>0))return;
    let manual=false;
    suppressSaveUntil=Date.now()+650;
    if(allowCancel){
      const stop=()=>{manual=true;suppressSaveUntil=0;};
      for(const ev of ['touchstart','wheel','pointerdown','keydown'])window.addEventListener(ev,stop,{passive:true,once:true});
    }
    const apply=()=>{
      if(manual||(window.innerHeight||0)<50)return;
      const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);
      if(max<=0)return;
      const target=(s.vw&&Math.abs((window.innerWidth||0)-s.vw)<120)?s.y:Math.round((s.ratio||0)*max);
      if(target>0)window.scrollTo({top:target,behavior:'instant'});
    };
    apply();
    requestAnimationFrame(apply);
    setTimeout(apply,80);
    setTimeout(apply,200);
  }
  const diagram=()=>document.querySelector('dialog#qdeck[open],dialog.qz-zoom[open]');
  let insetStyle,basePadding;
  const replies=new Map();
  function request(method,arg) {
    return new Promise((resolve,reject)=>{
      const id=++seq;
      replies.set(id,{resolve,reject});
      sendPrivate({id,method,arg});
    });
  }
  port.onmessage=e=>{
    const {id,ok,result,kind}=e.data||{};
    if(kind==='htmlSnapshot'){
      port.postMessage({kind:'htmlSnapshot',tree:htmlSnapshot()});
      return;
    }
    if(kind==='lessonPosition'){
      port.postMessage({kind:'lessonPosition',pos:lessonPosition()});
      return;
    }
    if(kind==='concept-availability'){onConceptStatus?.(e.data.enabled);return;}
    if(kind==='refresh'){refresh?.();return}
    if(kind==='closeDiagram'){diagram()?.close();return;}
    if(kind==='viewportInset'){
      const root=document.documentElement;
      if(!insetStyle){
        insetStyle=document.createElement('style');
        basePadding=parseFloat(getComputedStyle(root).paddingTop)||0;
      }
      const top=e.data.top;
      if(!top){insetStyle.remove();return;}
      // Fixed diagram dialogs ignore the document padding. Keep their close buttons below both host bars.
      const gap=top+6;
      insetStyle.textContent='html{overflow-anchor:none!important;padding-top:'+(basePadding+top)+'px!important}'+
        'html body dialog:is(#qdeck,.qz-zoom){box-sizing:border-box;top:'+gap+'px!important;bottom:6px!important;max-height:calc(100vh - '+(gap+6)+'px)!important;max-height:calc(100dvh - '+(gap+6)+'px)!important}'+
        '#qdeck .qvnav{flex-wrap:wrap}#qdeck .qvnav button:last-child{flex-shrink:0}';
      document.head.append(insetStyle);
      return;
    }
    if(kind==='restoreScroll'){
      const {scrollPos,hash,revealId}=e.data;
      if(e.data.lesson){
        returnToLesson(e.data.lesson,e.data.active);
      }else if(!hash){
        if(scrollPos)lastSavedPos=scrollPos;
        restoreTo(lastSavedPos,true);
      }
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        port.postMessage({kind:'restored',revealId});
      }));
      return;
    }
    const entry=replies.get(id);
    if(!entry)return;
    replies.delete(id);
    if(ok)entry.resolve(result);else entry.reject(Error('No access to data'));
  };
  const fire=(method,arg)=>request(method,arg).catch(()=>{});
  const page=new URL(opts.url);
  // The sandbox is opaque. The only persistent state exposed here is this
  // viewer's own data, separate from Obsidian, its vault and the Android APK.
  for(const name of ['localStorage','sessionStorage']){
    const store=new Map(Object.entries(opts.state));
    const update=(k,v)=>{
      k=String(k);v=v==null?null:String(v);
      if(v===null)store.delete(k);else store.set(k,v);
      if(name==='localStorage') fire('state',[k,v]);
    };
    const api={getItem:k=>store.get(String(k))??null,setItem:(k,v)=>update(k,String(v)),
      removeItem:k=>update(k,null),clear:()=>[...store.keys()].forEach(k=>update(k,null)),
      key:i=>[...store.keys()][i]??null,get length(){return store.size}};
    try{Object.defineProperty(window,name,{value:api})}catch{}
  }
  let lastAudio='',currentAudio;
  window.vhbPlayTrack=async (el,n,autoplay,start)=>{
    const pending=currentAudio={};
    try {
      const data=await request('track',n);
      if(currentAudio!==pending)return;
      if(lastAudio)URL.revokeObjectURL(lastAudio);
      lastAudio=URL.createObjectURL(new Blob([data],{type:'audio/mp4'}));
      el.src=lastAudio;el.load();
      if(autoplay)start();
    }catch{if(currentAudio===pending)el.dispatchEvent(new Event('error'))}
  };
  window.vhbDictionary=name=>request('dictionary',name);
  function jump(hash){
    if(!hash)return;
    let target;
    try{target=document.getElementById(decodeURIComponent(hash.slice(1)))}catch{}
    if(!target)return;
    for(let e=target;e;e=e.parentElement)if(e.tagName==='DETAILS')e.open=true;
    target.scrollIntoView({block:'start'});
    try{history.replaceState(null,'',hash)}catch{}
  }
  function link(e){
    if(!e.isTrusted||e.defaultPrevented||!(e.target instanceof Element))return;
    const a=e.composedPath().find(el=>el instanceof HTMLAnchorElement&&el.hasAttribute('href'));
    if(e.target.closest('img[data-vhb-concept]'))return;
    const image=e.target.closest('img[data-vhb-img]');
    if(image&&!image.closest('button')&&!getSelection()?.toString()){
      e.preventDefault();fire('image',image.dataset.vhbImg);return;
    }
    if(!a)return;
    const raw=a.getAttribute('href')||'';
    if(a.hasAttribute('download')&&/^(blob:|data:)/i.test(raw)){
      e.preventDefault();
      const name=a.download;
      fetch(raw).then(r=>r.arrayBuffer()).then(buf=>fire('download',{name,buf})).catch(()=>{});
      return;
    }
    e.preventDefault();
    try{
      const dest=new URL(raw,page);
      if(dest.origin===page.origin&&dest.pathname===page.pathname&&dest.hash){
        jump(dest.hash);return;
      }
      fire('visit',dest.href);
    }catch{}
  }
  document.addEventListener('click',link);
  document.addEventListener('submit',e=>e.preventDefault(),true);
  // In a mobile WebView a download often uses an unattached temporary link.
  const click=HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click=function(){
    if(this.hasAttribute('download')&&/^(blob:|data:)/.test(this.href)){
      const name=this.download;
      fetch(this.href).then(r=>r.arrayBuffer()).then(buf=>fire('download',{name,buf})).catch(()=>{});
      return;
    }
    return click.call(this);
  };
  document.addEventListener('DOMContentLoaded',()=>{
    applyLiveText();
    installCardButtons((card,top)=>port.postMessage({kind:'editCard',card,top}));
    let diagramOpen=false;
    const updateDiagram=()=>{
      const open=!!diagram();
      if(open===diagramOpen)return;
      diagramOpen=open;
      port.postMessage({kind:'diagram',open});
    };
    new MutationObserver(updateDiagram).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});
    updateDiagram();
    refresh=installInk({conceptStatus:fn=>onConceptStatus=fn,invoke:(_channel,verb,items)=>request(verb,items)});
    if(page.hash){
      requestAnimationFrame(()=>jump(page.hash));
    }else if(lastSavedPos&&(lastSavedPos.y>0||lastSavedPos.ratio>0)){
      restoreTo(lastSavedPos,true);
      window.addEventListener('load',()=>restoreTo(lastSavedPos,true),{once:true});
    }
    const viewportScroll=start=>port.postMessage({kind:'viewportScroll',y:Math.max(0,window.scrollY),start});
    window.addEventListener('touchstart',()=>viewportScroll(true),{capture:true,passive:true});
    let scrollTimer=0;
    const sendScroll=()=>{
      if(Date.now()<suppressSaveUntil||document.hidden||(window.innerHeight||0)<50)return;
      const y=Math.round(window.scrollY||document.documentElement.scrollTop||0);
      const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);
      if(max<=0)return;
      const pos={y,ratio:Math.min(1,Math.max(0,y/max)),vw:Math.round(window.innerWidth||0)};
      lastSavedPos=pos;
      fire('scroll',pos);
    };
    window.addEventListener('scroll',()=>{
      if(Date.now()<suppressSaveUntil||(window.innerHeight||0)<50)return;
      viewportScroll(false);
      clearTimeout(scrollTimer);
      scrollTimer=setTimeout(sendScroll,220);
    },{passive:true});
    window.addEventListener('resize',()=>{
      if((window.innerHeight||0)<50){wasCollapsed=true;}
      else if(wasCollapsed){wasCollapsed=false;restoreTo(lastSavedPos,true);}
    });
    window.addEventListener('pagehide',sendScroll);
    document.addEventListener('visibilitychange',()=>{if(document.hidden)sendScroll();});
    fire('ready');
  },{once:true});
})(function installMobileInk(ipc) {
  'use strict';
  if (!document.body) return;
  const native = !!(window.CSS?.highlights && typeof window.Highlight === 'function');
  const key = 'vhb-marker';
  const channel = 'vhb:highlights';
  const excluded = 'script,style,noscript,template,svg,canvas,textarea,select,input,button,' +
    '[contenteditable]:not([contenteditable="false"]),[role="textbox"],#qa-he-dictionary,[data-vhb-marker]';
  const interactive = excluded+',a,summary,label,[role="button"],[onclick]';
  let marks = [], painted = [], ready = false, saving = false, operation;
  let refreshPending = false, repaintTimer, tipTimer, selectionTimer;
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
    '-webkit-user-select:none!important;-webkit-tap-highlight-color:transparent!important;' +
    'isolation:isolate!important;line-height:1!important;direction:ltr!important;';
  const shadow = host.attachShadow({mode:'closed'});
  shadow.innerHTML = `<style>
    *{box-sizing:border-box;font:14px/1.4 system-ui,sans-serif}
    [hidden]{display:none!important}
    button{cursor:pointer;color:#fff;background:none;border:0;padding:0;touch-action:manipulation}
    button:disabled{opacity:.5;cursor:default}
    button:focus-visible{outline:2px solid #87caff;outline-offset:-2px}
    button:active:not(:disabled){transform:scale(.95)}
    .tools,.note,output{background:#17191d;color:#f8f9fb;box-shadow:0 4px 16px #0005,0 0 0 1px #84868a;border-radius:11px}
    .tools{display:flex;gap:3px;align-items:center;justify-content:center;max-width:var(--vw);padding:3px}
    .tools button{width:48px;height:48px;display:grid;place-items:center;border-radius:10px}
    .tools button:hover{background:#3d4047}
    svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8;pointer-events:none}
    #yellow{color:#ffe36b}
    #strike svg{background:#f0eee5;border-radius:6px;color:#000;padding:1px}
    #comment{color:#91cdff}
    #concept{color:#86e4be}
    #concept svg[hidden],#concept[hidden]{display:none!important}
    #concept.repeat{background:#86e4be1a}
    #erase{color:#ffd6c7}
    .note{width:min(360px,var(--vw));padding:12px;max-height:var(--vh);overflow:auto;overscroll-behavior:contain}
    header,footer{display:flex;align-items:center;gap:8px}
    header{margin-bottom:10px;color:#a7d5ff;font-weight:600}
    header svg{width:18px;height:18px}
    textarea{width:100%;min-height:48px;height:clamp(48px,calc(var(--vh) - 116px),136px);display:block;
      padding:9px;border:1px solid #5b6372;resize:none;border-radius:7px;
      background:#23272e;color:white;font-size:16px;user-select:text;-webkit-user-select:text}
    textarea:focus{outline:1px solid #8dcbff}
    textarea::placeholder{color:#adb6c3}
    footer{flex-direction:column;align-items:stretch;margin-top:11px;gap:8px}
    footer button{min-height:46px;background:#353941;border-radius:8px;padding:4px 12px;font-weight:500;white-space:nowrap}
    footer button:hover{filter:brightness(1.2)}
    .dels{display:flex;gap:8px;justify-content:flex-start}
    .actions{display:flex;gap:8px;justify-content:flex-end}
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
    </div>
    <section class="note" role="dialog" aria-label="Comment" hidden>
      <header><svg viewBox="0 0 24 24"><path d="M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7"/></svg>Comment</header>
      <textarea dir="auto" maxlength="8000" placeholder="Write a note…" aria-label="Comment text"></textarea>
      <div class="error" role="alert" hidden></div>
      <footer><div class="dels"><button id="delete">Delete Note</button><button id="delete-comment">Delete Comment</button></div><div class="actions"><button id="cancel">Cancel</button><button id="save" title="Save (Ctrl + Enter)">Save</button></div></footer>
    </section>
    <output role="status" hidden></output>`;
  document.documentElement.append(host);
  const $ = s=>shadow.querySelector(s);
  const tools=$('.tools'), editor=$('.note'), text=$('textarea'), tip=$('output'), error=$('.error');
  let layoutFrame=0, extraSpace;
  function hide() {
    clearTimeout(tipTimer);
    clearTimeout(selectionTimer);
    operation = null;
    if (extraSpace) queueMicrotask(()=>{
      if (!operation) {extraSpace?.remove();extraSpace=null;}
    });
    if (!editor.hidden) text.blur();
    editor.hidden = true;
    text.value='';
    host.style.setProperty('display','none','important');
    if (refreshPending) queueMicrotask(flushRefresh);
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
  // Use the last visual line, including all bidi fragments on that line.
  // A cloned live Range survives WebView clearing its selection on a button tap.
  function lastLine(range) {
    const boxes=Array.from(range.getClientRects()).filter(r=>r.width>.3 && r.height>0);
    if (!boxes.length) return null;
    const bottom=boxes.reduce((b,r)=>Math.max(b,r.bottom),-Infinity);
    const row=boxes.filter(r=>bottom-r.bottom<Math.min(8,r.height*.4));
    const left=row.reduce((x,r)=>Math.min(x,r.left),Infinity);
    const right=row.reduce((x,r)=>Math.max(x,r.right),-Infinity);
    return {bottom,x:(left+right)/2};
  }
  function makeRoom(delta) {
    const root=document.scrollingElement;
    if (!root || delta<=0) return;
    const remaining=root.scrollHeight-root.clientHeight-root.scrollTop;
    if (remaining<delta) {
      // The very last paragraph may need temporary space beyond the page.
      if (!extraSpace) {
        extraSpace=document.createElement('div');
        extraSpace.setAttribute('aria-hidden','true');
        extraSpace.style.cssText='all:initial!important;position:absolute!important;left:0!important;width:1px!important;pointer-events:none!important;';
        document.documentElement.append(extraSpace);
      }
      extraSpace.style.setProperty('top',Math.ceil(root.scrollTop+root.clientHeight+delta)+'px','important');
      extraSpace.style.setProperty('height','1px','important');
    }
    window.scrollBy({top:Math.ceil(delta),behavior:'instant'});
  }
  function place(allowScroll=false) {
    if (!operation) return;
    const vp = window.visualViewport;
    const width = vp?.width || document.documentElement.clientWidth;
    const height = vp?.height || innerHeight;
    const margin = 8;
    host.style.setProperty('--vw',Math.max(1,width-margin*2)+'px');
    host.style.setProperty('--vh',Math.max(1,height-margin*2)+'px');
    const {width:w,height:h}=host.getBoundingClientRect();
    const x=vp?.offsetLeft||0, y=vp?.offsetTop||0;
    let left=x+(width-w)/2, top=y+Math.max(margin,(height-h)/2);
    if (editor.hidden) {
      let line=lastLine(operation.range);
      if (!line) return hide();
      // Leave the system handles free and keep clear of Obsidian's floating bar.
      const gap=operation.onlyErase?10:30;
      const inset=height>=340?70:margin;
      const need=line.bottom+gap+h+inset+margin-(y+height);
      if (allowScroll && need>0 && line.bottom<=y+height+48) {
        makeRoom(need);
        line=lastLine(operation.range)||line;
      }
      left=Math.max(x+margin,Math.min(line.x-w/2,x+width-w-margin));
      top=line.bottom+gap;
      if (line.bottom<=y || top>=y+height) {
        host.style.setProperty('visibility','hidden','important');
        return;
      }
    }
    host.style.setProperty('left',left+'px','important');
    host.style.setProperty('top',top+'px','important');
    host.style.setProperty('visibility','visible','important');
  }
  /* CONCEPT_UI */
  function show(range, event, action) {
    hide();
    operation = {...action,range:range.cloneRange()};
    const {visual,onlyErase,comment}=action;
    $('#erase').hidden=!visual;
    $('#yellow').hidden=onlyErase || !!(visual && !visual.kind);
    $('#strike').hidden=onlyErase || visual?.kind==='strike';
    $('#comment').hidden=!!onlyErase;
    conceptControls(operation);
    $('#comment').title=comment ? 'Open comment' : 'Add comment';
    $('#comment').setAttribute('aria-label',$('#comment').title);
    tip.hidden=true;
    tools.hidden=false;
    host.style.setProperty('display','block','important');
    place(!action.comment || !event || !getSelection()?.isCollapsed);
  }
  function openComment() {
    tools.hidden=true;
    editor.hidden=false;
    editor.scrollTop=0;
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
    if (!quote) return -1;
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
      const row=rows[rows.length-1];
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
        const path=document.createElementNS(ns,mark.kind?'path':'rect');
        if (!mark.kind && !native) {
          // Older WebViews have no Custom Highlight API. Paint translucent
          // rectangles over text, without splitting nodes or breaking anchors.
          path.setAttribute('x',box.x);
          path.setAttribute('y',box.y-box.h/2);
          path.setAttribute('width',box.end-box.x);
          path.setAttribute('height',box.h);
          path.setAttribute('rx','2');
          path.setAttribute('fill','#f2c94c');
          path.setAttribute('fill-opacity','.18');
          const bar=document.createElementNS(ns,'line');
          const by=box.y+box.h/2;
          bar.setAttribute('x1',box.x);
          bar.setAttribute('x2',box.end);
          bar.setAttribute('y1',by);
          bar.setAttribute('y2',by);
          bar.setAttribute('stroke','#f2c94c');
          bar.setAttribute('stroke-width','2');
          bar.setAttribute('stroke-linecap','round');
          lines.append(path,bar);
        } else if (mark.kind==='comment') {
          path.setAttribute('d','M'+box.x+' '+(box.y+box.h*.47)+'H'+box.end);
          path.setAttribute('stroke','#368ee5');
          path.setAttribute('stroke-width','2.1');
          path.setAttribute('stroke-dasharray','2 4');
          path.setAttribute('stroke-linecap','round');
          path.setAttribute('fill','none');
          lines.append(path);
        } else if (mark.kind==='strike') {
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
    const groups=new Map();
    if (native) for (const name of [key,strikeKey,noteKey]) groups.set(name,new Highlight());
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
        if (mark.kind || mark.note || !native) {
          for (let i=first;i<=last;i++) {
            const {n,offset}=nodes[i];
            const r=document.createRange();
            r.setStart(n,Math.max(0,start-offset));
            r.setEnd(n,Math.min(n.length,end-offset));
            parts.push(r);
          }
        }
        if (native) groups.get(mark.kind==='comment'?noteKey:mark.kind==='strike'?strikeKey:key).add(range);
        painted.push({mark,range,start,end,parts});
      }
    }
    for (const [name,group] of groups) {
      if (group.size) CSS.highlights.set(name,group);
      else CSS.highlights.delete(name);
    }
    inkMarks=painted.filter(item=>item.parts.length);
    if (!native) inkMarks.sort((a,b)=>Number(!!a.mark.kind)-Number(!!b.mark.kind));
    if (inkMarks.length) scheduleInk();
    else sheet.replaceChildren();
  }
  // Never replace the snapshot under a draft or a pending save. One reload
  // after dismissal picks up all changes received from other views meanwhile.
  function flushRefresh() {
    if (refreshPending && !operation && !saving) refresh();
  }
  async function refresh() {
    refreshPending=!!(operation || saving);
    if (refreshPending) return false;
    return sync();
  }
  async function sync(next) {
    if (saving) return false;
    saving=true;
    try {
      const result=await ipc.invoke(channel,next ? 'save':'load',next);
      if (!result?.ok || !Array.isArray(result.marks)) throw Error('Storage unavailable');
      marks=result.marks;
      ready=true;
      paint();
      return true;
    } catch {
      message(next?'Failed to save annotation. Please try again.':'Failed to load annotations.');
      return false;
    } finally {
      saving=false;
      flushRefresh();
    }
  }
  function uuid() {
    // Sandboxed or non-HTTPS srcdoc frames may lack crypto.randomUUID().
    const bytes=crypto.getRandomValues(new Uint8Array(16));
    bytes[6]=(bytes[6] & 15) | 64;
    bytes[8]=(bytes[8] & 63) | 128;
    return Array.from(bytes,(b,i)=>([4,6,8,10].includes(i)?'-':'')+b.toString(16).padStart(2,'0')).join('');
  }
  function anchor(source,start,end) {
    return {id:uuid(),start,quote:source.slice(start,end),
      prefix:source.slice(Math.max(0,start-48),start),suffix:source.slice(end,end+48)};
  }
  function selected(event) {
    if (!ready || saving || !editor.hidden || document.activeElement?.matches('textarea,input,[contenteditable="true"]')) return;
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
      if (start===undefined) start=offset+lo;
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
    show(range,event,{source,start,end,visual,comment});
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
    if (tool==='concept') {await conceptAction(op);return;}
    if (tool==='comment') {openComment();return;}
    if (tool==='save' || tool==='delete' || tool==='delete-comment') {
      const note=text.value.trim();
      if (tool==='save' && !note) return;
      if ((tool==='delete' || tool==='delete-comment') && !op.comment) return;
      const next=marks.filter(m=>m.id!==op.comment?.id);
      if (tool==='save') {
        if (op.comment) {
          const updated={id:uuid(),start:op.comment.start,quote:op.comment.quote,
            prefix:op.comment.prefix,suffix:op.comment.suffix,note};
          if (op.comment.kind) updated.kind=op.comment.kind;
          next.push(updated);
        } else {
          const base=anchor(op.source,op.start,op.end);
          next.push({...base,kind:'comment',note});
        }
      } else if (tool==='delete-comment' && op.comment.kind!=='comment') {
        const stripped={id:uuid(),start:op.comment.start,quote:op.comment.quote,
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
    if (!['erase','yellow','strike'].includes(tool) || tool==='erase' && !op.visual) return;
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
  // Save only from trusted user actions, and keep comment text in the
  // editor's value inside the closed shadow root, never as lesson HTML.
  for (const type of ['pointerdown','mousedown','pointerup','mouseup','touchstart','touchend','dblclick','keyup','input','paste','copy','cut']) {
    shadow.addEventListener(type,e=>{
      e.stopPropagation();
      if (type==='mousedown' && e.target.closest('button')) e.preventDefault();
    });
  }
  shadow.addEventListener('click',e=>{
    e.stopPropagation();
    const b=e.target.closest('button');
    if (b && e.isTrusted && !b.hidden && !b.disabled) {e.preventDefault();act(b.id);}
  });
  text.addEventListener('input',()=>{$('#save').disabled=!text.value.trim();});
  shadow.addEventListener('keydown',e=>{
    e.stopPropagation();
    if (!e.isTrusted || saving) return;
    if (e.key==='Escape') {e.preventDefault();hide();}
    else if ((e.ctrlKey || e.metaKey) && e.key==='Enter' && !e.isComposing && !editor.hidden) {
      e.preventDefault();act('save');
    }
  });
  function dirty() {return !editor.hidden && text.value!==(operation?.comment?.note || '');}
  window.addEventListener('pointerdown',e=>{
    if (!e.isTrusted) return;
    clearTimeout(selectionTimer);
    if (e.target!==host && !dirty() && !saving) hide();
  },true);
  // Android changes the selection as its handles move, often without
  // mouseup. Keep the last nonempty snapshot until the next outside tap:
  // WebView may collapse the native selection before the toolbar click.
  function queueSelection(e) {
    if (!e.isTrusted || !editor.hidden || e.target.closest?.(excluded)) return;
    clearTimeout(selectionTimer);
    selectionTimer=setTimeout(selected,85);
  }
  document.addEventListener('selectionchange',queueSelection);
  window.addEventListener('touchend',queueSelection,{capture:true,passive:true});
  // Some WebViews deliver an ordinary tap for a stationary long press.
  // Wait for release so native selection, its handles and scrolling win.
  let hold;
  const watch={capture:true,passive:true};
  window.addEventListener('touchstart',e=>{
    hold=null;
    if (!e.isTrusted || !(e.target instanceof Element) || e.touches.length!==1 || !ready || saving || !editor.hidden ||
        !getSelection()?.isCollapsed || e.target.closest?.(interactive) ||
        getComputedStyle(e.target).userSelect==='none') return;
    const {clientX:x,clientY:y}=e.touches[0];
    hold={x,y,at:e.timeStamp};
  },watch);
  window.addEventListener('touchmove',e=>{
    if (hold && (e.touches.length!==1 ||
        Math.hypot(e.touches[0].clientX-hold.x,e.touches[0].clientY-hold.y)>10)) hold=null;
  },watch);
  for (const type of ['touchcancel','contextmenu','scroll']) {
    window.addEventListener(type,()=>{hold=null;},watch);
  }
  window.addEventListener('touchend',e=>{
    const press=hold;
    hold=null;
    const s=getSelection();
    if (!press || !e.isTrusted || e.defaultPrevented || e.timeStamp-press.at<550 ||
        !s?.isCollapsed || operation || !Intl.Segmenter) return;
    const {x,y}=press;
    const r=document.caretRangeFromPoint?.(x,y);
    const n=r?.startContainer;
    if (n?.nodeType!==Node.TEXT_NODE || !e.target.contains(n)) return;
    const words=new Intl.Segmenter(undefined,{granularity:'word'}).segment(n.data);
    let word=words.containing?.(r.startOffset);
    if (!word?.isWordLike) word=words.containing?.(r.startOffset-1);
    if (!word?.isWordLike) return;
    r.setStart(n,word.index);
    r.setEnd(n,word.index+word.segment.length);
    if (!Array.from(r.getClientRects()).some(b=>x>=b.left && x<=b.right && y>=b.top && y<=b.bottom)) return;
    if (e.cancelable) e.preventDefault();
    s.removeAllRanges();
    s.addRange(r);
    selected();
  },{capture:true,passive:false});
  window.addEventListener('mouseup',e=>{
    if (e.isTrusted && e.button===0 && !e.target.closest?.(excluded)) {
      clearTimeout(selectionTimer);
      selected(e);
    }
  },true);
  window.addEventListener('click',e=>{
    if (!e.isTrusted || saving || e.button!==0 || !editor.hidden || !getSelection()?.isCollapsed ||
        e.detail!==1 || e.altKey || e.target.closest?.(interactive)) return;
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
  window.addEventListener('keydown',e=>{if (e.isTrusted && !saving && e.target!==host && e.key==='Escape') hide();},true);
  window.addEventListener('keyup',e=>{if (e.isTrusted && e.target!==host && (e.shiftKey || e.key==='Shift')) selected();},true);
  function follow() {
    scheduleInk();
    if (operation && editor.hidden && !layoutFrame)
      layoutFrame=requestAnimationFrame(()=>{layoutFrame=0;place()});
  }
  window.addEventListener('scroll',follow,true);
  function reflow() {place(true);scheduleInk();}
  window.addEventListener('resize',reflow);
  window.visualViewport?.addEventListener('resize',reflow);
  window.visualViewport?.addEventListener('scroll',follow);
  if (window.ResizeObserver) new ResizeObserver(follow).observe(document.body);
  document.fonts?.addEventListener('loadingdone',follow);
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
  window.addEventListener('pageshow',e=>{if(e.persisted) refresh();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden) refresh();});
  refresh();
  return refresh;
},JSON.parse(decodeURIComponent(document.currentScript.dataset.options)));
