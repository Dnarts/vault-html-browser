// An opt-in capability exists only during the other plugin's loaded lifetime.
function installConceptHost(plugin) {
  plugin.conceptJobs=new Set();
  const workspace=plugin.app.workspace;
  const refresh=()=>{
    let service=null;
    workspace.trigger('svg-concept:html-api-v1',api=>{
      if (api?.version===1 && typeof api.render==='function') service=api;
    });
    if (plugin.conceptApi!==service) plugin.conceptDialog?.close();
    plugin.conceptApi=service;
    plugin.agentQuote=null;
    if (!mobile) workspace.trigger('dnarts:agent-documents-api-v1',api=>{
      if (api?.version===1 && typeof api.quote==='function') plugin.agentQuote=api;
    });
    for (const view of plugin.views) signalConcept(view);
  };
  plugin.registerEvent(workspace.on('svg-concept:availability',refresh));
  plugin.registerEvent(workspace.on('dnarts:agent-documents-availability',refresh));
  refresh();
}
function signalConcept(view) {
  const enabled=!!(view.plugin.alive && view.plugin.conceptApi);
  try {
    view.port?.postMessage({kind:'concept-availability',enabled});
    if (view.guest && view.conceptToken)
      view.guest.send('vhb:concept-availability',enabled,view.conceptToken,!!view.plugin.agentQuote);
  } catch { /* A closing document has no live toolbar. */ }
}
async function renderConcept(view,spec,alive,page=null) {
  const {plugin,file}=view, api=plugin.conceptApi;
  if (!api || !html(file) || !alive() || !plugin.alive || view.lessonEditor?.session) return null;
  const path=file.path, vault=plugin.app.vault;
  if (plugin.conceptJobs.has(path)) {
    new Notice('В этом файле уже создаётся иллюстрация.');
    return null;
  }
  const current=()=>alive() && plugin.alive && plugin.conceptApi===api &&
    !view.lessonEditor?.session && view.file===file && file.path===path && vault.getAbstractFileByPath(path)===file;
  plugin.conceptJobs.add(path);
  try {
    cleanPage(path);
    const source=await vault.read(file);
    if (page && await hashString(source)!==page.digest) throw Error('Stale page');
    const location=ConceptSource.locate(source,spec);
    if (!current()) return null;
    const quote=await hashString(spec.text);
    if (!current()) return null;
    let action='again';
    if (spec.preview) {
      if (plugin.prompt || !location.src) return null;
      action=await new Promise(resolve=>{
        const modal=new ImagePreview(plugin.app,{name:'SVG Concept',extension:'webp',path},()=>{
          if (plugin.prompt===modal) plugin.prompt=null;
          if (plugin.conceptDialog===modal) plugin.conceptDialog=null;
          resolve(modal.choice);
        },{src:location.src,repeat:!location.occupied && location.quote===quote && !!spec.text.trim()});
        plugin.prompt=plugin.conceptDialog=modal;
        modal.open();
      });
      if (!action || !current()) return null;
      if (action==='again' && (location.occupied || location.quote!==quote || !spec.text.trim())) return null;
      if (await vault.read(file)!==source) throw Error('Source changed');
    }
    let next, reply;
    if (action==='delete') {
      next=ConceptSource.erase(source,spec,location);
      reply={removed:true};
    } else {
      if (!current()) return null;
      let result;
      try {result=await api.render(location.input)} catch {return null}
      if (!current()) return null;
      const {bytes,size}=result;
      const buf=new DataView(bytes);
      if (buf.byteLength>6000000 || buf.getUint32(0)!==0x52494646 || buf.getUint32(8)!==0x57454250) throw Error('Invalid WebP');
      const src='data:image/webp;base64,'+b64(bytes), key=newNonce();
      const edit=ConceptSource.patch(source,spec,location,src,size,key,quote);
      next=edit.result;
      reply={src,size,style:edit.style,key,up:edit.up};
    }
    const nextDigest=page ? await hashString(next) : null;
    if (!current()) return null;
    await vault.process(file,actual=>{
      if (!current() || actual!==source) throw Error('Source changed');
      return next;
    });
    // Carry a pre-existing local grant only across our exact, byte-checked edit.
    // The replacement is a host-generated static WebP tag or its deletion.
    // Never trust an arbitrary new file, an external edit or a revoked grant.
    if (page) {
      try {
        const granted=page.verified && (page.builtIn ? page.active :
          plugin.app.loadLocalStorage(page.trustKey)===page.digest);
        if (current() && granted) {
          plugin.app.saveLocalStorage(page.trustKey,nextDigest);
          if (plugin.app.loadLocalStorage(page.trustKey)!==nextDigest) throw Error();
          page.verified=true;
        }
      } catch {
        new Notice('HTML сохранён, но не удалось сохранить разрешение JavaScript на этом устройстве.');
      }
      page.builtIn=false;
      page.digest=nextDigest;
    }
    return reply;
  } catch {
    if (current()) new Notice('Картинка не сохранена. Проверьте доступ к файлу, обновите страницу и выделите текст внутри одного блока.',7000);
    return null;
  } finally {
    plugin.conceptJobs.delete(path);
  }
}

function registerDesktopConcept(view,w,on) {
  on('did-start-navigation',e=>{
    if (e.isMainFrame && !e.isInPlace) view.conceptToken=null;
  });
  on('ipc-message',async event=>{
    if (event.channel!=='vhb:concept' || w!==view.guest || !view.plugin.alive) return;
    const [kind,token,id,spec]=event.args;
    if (kind==='ready') {
      view.conceptToken=newNonce();
      signalConcept(view);
      return;
    }
    if (!token || view.conceptToken!==token || !Number.isSafeInteger(id)) return;
    const active=()=>{
      if (view.guest!==w || view.conceptToken!==token || !view.plugin.alive) return false;
      try {
        const url=new URL(w.getURL());
        const path=decodeURIComponent(url.pathname.slice(1)).normalize('NFC');
        return url.origin===view.plugin.session?.origin && view.file?.path.normalize('NFC')===
          (path.endsWith('/')?path+'index.html':path);
      } catch {return false}
    };
    if (kind==='quote') {
      if (active() && typeof spec==='string' && spec.trim() && spec.length<=65536)
        await view.plugin.agentQuote?.quote(view,spec);
      return;
    }
    if (kind!=='render') return;
    const result=await renderConcept(view,spec,active);
    if (active()) {
      try {w.send('vhb:concept-result',token,id,result)} catch {}
    }
  });
}
