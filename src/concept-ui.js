  // Shared by the mobile frame and the isolated desktop preload.
  const conceptButton=$('#concept');
  let conceptEnabled=false, conceptPending=false, conceptSend;
  const conceptSelector='div,article,section,aside,p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,dt,dd,figcaption,figure,main,header,footer,address,details';
  const ownImage=block=>block?.querySelector(':scope > img[data-vhb-concept="1"][data-vhb-key]');
  function conceptAnchor(index,offset) {
    return index.nodes.find(n=>n.offset+n.n.length>offset)?.n.parentElement.closest(conceptSelector);
  }
  function conceptScope(image) {
    let block=image.parentElement;
    const depth=Number(image.dataset.vhbUp || 0);
    if(!Number.isInteger(depth) || depth<0 || depth>100) return null;
    for(let i=0;i<depth;i++) block=block?.parentElement;
    return block;
  }
  function conceptImage(block,anchor,from,to) {
    const local=ownImage(anchor);
    if (local || anchor===block) return local;
    const legacy=ownImage(block);
    return legacy && !legacy.dataset.vhbUp && Number(legacy.dataset.vhbFrom)===from &&
      Number(legacy.dataset.vhbTo)===to ? legacy : null;
  }
  function conceptBlock(op,index) {
    if (!op || op.onlyErase || !op.source || !Number.isInteger(op.start)) return null;
    const first=index.nodes.find(n=>n.offset+n.n.length>op.start)?.n;
    const last=index.nodes.find(n=>n.offset+n.n.length>=op.end)?.n;
    if (!first || !last || !op.range.intersectsNode(first) || !op.range.intersectsNode(last)) return null;
    let block=first.parentElement.closest(conceptSelector);
    while(block && !block.contains(last)) block=block.parentElement?.closest(conceptSelector);
    return block;
  }
  function conceptControls(op) {
    conceptButton.hidden=!conceptEnabled || !op || !!op.onlyErase || !op.source;
    if (conceptButton.hidden) return;
    const index=indexText();
    op.block=conceptBlock(op,index);
    op.anchor=conceptAnchor(index,op.start);
    const offset=index.nodes.find(({n})=>op.block?.contains(n))?.offset;
    const again=!!op.block && !!conceptImage(op.block,op.anchor,op.start-offset,op.end-offset);
    conceptButton.disabled=conceptPending;
    conceptButton.querySelector('.create').toggleAttribute('hidden',again);
    conceptButton.querySelector('.again').toggleAttribute('hidden',!again);
    conceptButton.setAttribute('aria-label',conceptButton.title=again?'Создать заново':'Создать иллюстрацию');
    conceptButton.classList.toggle('repeat',again);
  }
  function conceptStatus(enabled) {
    conceptEnabled=enabled===true;
    conceptControls(operation);
    if (operation && editor.hidden) place();
  }
  if (ipc.conceptStatus) {
    ipc.conceptStatus(conceptStatus);
    conceptSend=spec=>ipc.invoke(channel,'concept',spec);
  } else {
    let token, counter=0;
    const pending=new Map();
    ipc.on('vhb:concept-availability',(_,enabled,session,canQuote)=>{
      token=session;
      conceptStatus(enabled);
      quoteSend=canQuote===true ? text=>ipc.sendToHost('vhb:concept','quote',token,++counter,text) : null;
      quoteControls(operation);
      if (operation && editor.hidden) place();
    });
    ipc.on('vhb:concept-result',(_,session,id,result)=>{
      if (session===token) {pending.get(id)?.(result);pending.delete(id);}
    });
    conceptSend=spec=>new Promise(resolve=>{
      const id=++counter;
      pending.set(id,resolve);
      ipc.sendToHost('vhb:concept','render',token,id,spec);
    });
    ipc.sendToHost('vhb:concept','ready');
  }
  function conceptPath(block) {
    const path=[];
    for(let el=block;el!==document.body;el=el.parentElement){
      if (!el?.parentElement || path.length>=100) throw Error('Outside page');
      let idx=0;
      for(let prev=el.previousElementSibling;prev;prev=prev.previousElementSibling)
        if(prev.localName===el.localName) idx++;
      path.unshift([el.localName,idx,el.id,el.getAttribute('data-qap')||'']);
    }
    return path;
  }
  async function conceptAction(op,clicked) {
    if (!conceptEnabled || conceptPending) return;
    const index=indexText();
    const block=clicked ? conceptScope(clicked) : conceptBlock(op,index);
    if (!block || (!clicked && (op.source!==index.text || block!==op.block)))
      return message('Выделите текст внутри одного блока.');
    const nodes=index.nodes.filter(({n})=>block.contains(n));
    if (!nodes.length && !clicked) return;
    const context=nodes.map(({n})=>n.data).join('');
    const from=clicked ? Number(clicked.dataset.vhbFrom) : op.start-nodes[0].offset;
    const to=clicked ? Number(clicked.dataset.vhbTo) : op.end-nodes[0].offset;
    const first=conceptAnchor(index,(nodes[0]?.offset??0)+from);
    const anchor=first && block.contains(first) ? first : block;
    if (!clicked && anchor!==op.anchor) return message('Выделите текст заново.');
    const image=clicked || conceptImage(block,anchor,from,to);
    if (image && ownImage(image.parentElement)!==image) return;
    const selection=context.slice(from,to);
    if ((!clicked && !selection.trim()) || selection.length>16000 || (!clicked && selection!==op.source.slice(op.start,op.end)))
      return message('Выберите фрагмент длиной до 16 000 символов.');
    conceptPending=true;
    conceptButton.disabled=true;
    try {
      const spec={text:selection,from,context,path:conceptPath(block),image:image?.dataset.vhbKey||'',preview:!!clicked};
      const result=await conceptSend(spec);
      if (!result || !block.isConnected || !block.contains(anchor) ||
          (image && ownImage(image.parentElement)!==image)) return;
      if (result.removed) image?.remove();
      else {
        let scope=anchor;
        for(let i=0;i<result.up;i++) scope=scope?.parentElement;
        if (scope!==block || (ownImage(anchor) && ownImage(anchor)!==image)) throw Error('Stale anchor');
        const img=document.createElement('img');
        if (result.up) img.dataset.vhbUp=String(result.up);
        img.dataset.vhbConcept='1';
        img.dataset.vhbKey=result.key;
        img.dataset.vhbFrom=String(from);
        img.dataset.vhbTo=String(to);
        img.alt='';
        img.width=img.height=result.size;
        img.setAttribute('style',result.style);
        img.src=result.src;
        image?.remove();
        anchor.prepend(img);
      }
      scheduleInk();
    } catch {message('Не удалось обновить картинку. Перезагрузите страницу.');}
    finally {
      conceptPending=false;
      conceptControls(operation);
      if (operation && editor.hidden) place();
    }
  }
  window.addEventListener('click',e=>{
    if (!conceptEnabled || !e.isTrusted || !(e.target instanceof Element)) return;
    const img=e.target.closest('img[data-vhb-concept="1"][data-vhb-key]');
    if (!img) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!dirty()) hide();
    void conceptAction(null,img);
  },true);
