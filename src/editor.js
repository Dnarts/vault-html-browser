/* LESSON_POSITION */

const editorStyle = [
  'html{scroll-behavior:auto;overflow-anchor:none}',
  '.example{grid-template-columns:clamp(24px,4vw,38px) minmax(0,1fr)}',
  '.example-actions,.controls,.intro .help,.intro .eyebrow a{display:none}',
  '.toolbar-inner{min-height:50px;padding-block:6px}',
  '.toolbar .level-nav a{min-width:34px;height:34px;cursor:pointer}',
  '.vhb-hint{font:500 12px/1.4 var(--font-mono);color:var(--mid)}',
  '.example:focus-within{box-shadow:inset 3px 0 var(--accent)}',
  '.example:has(.vhb-changed) .example-index{color:var(--accent);font-weight:700}',
  '.sentence{gap:10px 7px}.token{max-width:100%;gap:3px;cursor:default}',
  '.example [contenteditable]{cursor:text;pointer-events:auto;user-select:text;-webkit-user-select:text;',
  'white-space:pre-wrap;overflow-wrap:anywhere;min-inline-size:1.4em;max-inline-size:100%;',
  'border-radius:3px;padding-inline:4px;outline-offset:1px;caret-color:var(--accent)}',
  '.example .word,.example .reading{display:block;min-height:1.35em;text-align:center}',
  '.example .translation{min-height:1.64em}',
  '.example [contenteditable]:hover{background:var(--surface)}',
  '.example [contenteditable]:focus{outline:2px solid var(--blue);background:var(--wash)}',
  '.example [contenteditable].vhb-changed{box-shadow:inset 0 -2px var(--accent)}',
  '.example [contenteditable][aria-invalid=true]{outline:2px solid var(--red)}',
  '.vhb-one .example{grid-template-columns:38px minmax(0,1fr) 154px}',
  '.vhb-one .example-actions{display:flex;justify-content:flex-end}',
  '.vhb-one .vhb-current{box-shadow:inset 3px 0 var(--accent);background:var(--paper)}',
  '.vhb-one .vhb-current [contenteditable]:not(:focus):not(.vhb-changed){background:var(--bg)}',
  '.vhb-one .vhb-current .vhb-accept{background:var(--blue);border-color:var(--blue);color:var(--paper)}',
  '.vhb-one .vhb-current .row-action{font-size:19px}',
  '.vhb-one .vhb-passive .translation,.vhb-one .vhb-passive .word{cursor:default;pointer-events:none}',
  '.vhb-one .vhb-passive .sentence{gap:.38em .24em}.vhb-one .vhb-passive .token{gap:0}',
  '@media(max-width:680px){.vhb-one .example{grid-template-columns:24px minmax(0,1fr) 44px}.vhb-one .row-action{min-height:37px}}',
  '@media(max-width:365px){.vhb-one .example{grid-template-columns:20px minmax(0,1fr) 40px}}',
  '@media(max-width:500px){.vhb-hint{font-size:11px;max-width:54%}.sentence{gap:9px 4px}}'
].join('');

// Build a non-scriptable editing surface. No guest DOM, handles, events or
// navigation URLs are imported. Only host-created controls can commit changes.
function renderLesson(model, doc, position, cardId, extra) {
  const {tree, editable} = model;
  const chosen = cardId ? tree.getElementById(cardId) : null;
  if (cardId && (!chosen?.matches('#lesson article.example') || tree.querySelectorAll('#' + cardId).length !== 1))
    throw Error('Карточка не найдена. Обновите урок.');
  if (chosen) {
    for (const el of editable.keys()) if (el.closest('article.example') !== chosen) editable.delete(el);
    if (!editable.size) throw Error('Карточка не содержит полей.');
  }
  const inputs = new Map();
  const allowed = new Set('main article section nav header footer h1 h2 h3 div span p a em strong button'.split(' '));
  const labels = {translation:'Русский перевод',word:'Иврит',reading:'Транскрипция'};
  function copy(parent, src) {
    if (src.nodeType === 3) {
      if (extra && src.data.trim() && !src.parentElement.closest('.example,.toolbar,.help,.eyebrow a')) {
        const key=htmlNodeKey(src);
        const slot=extra.slots.get(key);
        if (slot?.original===src.data) {
          const field=htmlTextField(extra,key,src.data);
          const target=src.parentElement.childNodes.length===1?parent:doc.createElement('span');
          target.textContent=src.data;
          enableHtmlText(target,field,inputs);
          if (target!==parent) parent.appendChild(target);
          return;
        }
      }
      return parent.appendChild(doc.createTextNode(src.data));
    }
    if (!allowed.has(src.localName) || src.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;
    const action = src.matches('button.row-action');
    const dest = doc.createElement(!action && src.localName === 'button' ? 'div' : src.localName);
    if (action) dest.disabled = true;
    for (const a of ['id','class','dir','lang']) {
      if (src.hasAttribute(a)) dest.setAttribute(a,src.getAttribute(a));
    }
    if (src.classList.contains('token')) dest.setAttribute('aria-pressed','true');
    if (src.matches('.level-nav a')) {
      const id = (src.getAttribute('href') || '').slice(1);
      dest.tabIndex = 0;
      dest.setAttribute('role','button');
      dest.addEventListener('click', () => doc.getElementById(id)?.scrollIntoView());
      dest.addEventListener('keydown', e => { if (e.key === 'Enter') dest.click(); });
    }
    const field = editable.get(src);
    if (field) {
      dest.contentEditable = 'true';
      dest.setAttribute('role','textbox');
      dest.setAttribute('aria-label',labels[field.kind] + ' · ' + src.closest('article').getAttribute('aria-label'));
      dest.setAttribute('autocapitalize','off');
      dest.setAttribute('autocorrect','off');
      dest.spellcheck = false;
      inputs.set(dest, field);
    }
    for (const child of src.childNodes) copy(dest, child);
    parent.appendChild(dest);
  }
  doc.documentElement.dataset.theme = position.dark ? 'dark' : 'light';
  doc.documentElement.lang = 'ru';
  doc.body.classList.toggle('reverse-mode',position.reverse);
  const style = doc.createElement('style');
  style.textContent = [...tree.head.querySelectorAll('style')].map(el => el.textContent).join('\n') + '\n' + editorStyle;
  doc.head.appendChild(style);
  for (const child of tree.body.childNodes) copy(doc.body, child);
  if ([...inputs.values()].filter(f=>f.kind!=='text').length !== editable.size) throw Error('Не все поля доступны для редактирования.');
  if (extra) style.textContent += '\n' + htmlEditorStyle;
  if (chosen) {
    doc.body.classList.add('vhb-one');
    const open = new Set(position.answers), shown = new Set(position.readings);
    for (const row of doc.querySelectorAll('#lesson article.example')) {
      const active = row.id === cardId;
      row.classList.add(active ? 'vhb-current' : 'vhb-passive');
      const actions = row.querySelector('.example-actions');
      if (active) {
        actions.replaceChildren();
        continue;
      }
      const answer = open.has(row.id);
      row.querySelector('.sentence').hidden = position.reverse && !answer;
      row.querySelector('.translation').hidden = !position.reverse && !answer;
      for (const token of row.querySelectorAll('.token'))
        token.setAttribute('aria-pressed',String(shown.has(token.querySelector('.reading').id)));
      actions.querySelector('.answer-button').textContent = position.reverse ? 'HE' : 'RU';
      const edit = doc.createElement('button');
      edit.disabled = true;
      edit.className = 'row-action';
      edit.textContent = 'E';
      actions.appendChild(edit);
    }
  }
  const hint = doc.createElement('span');
  hint.className = 'vhb-hint';
  hint.textContent = chosen ? 'Редактирование карточки ' + cardId.slice(8) : 'Нажмите на перевод, слово или транскрипцию';
  doc.querySelector('.toolbar-inner')?.appendChild(hint);
  if (!position.reverse)
    for (const sentence of doc.querySelectorAll('.sentence')) sentence.parentElement.prepend(sentence);
  return inputs;
}

function validLessonPosition(pos) {
  if (!pos || !Number.isFinite(pos.top) || !Number.isFinite(pos.y) ||
      !Array.isArray(pos.answers) || !Array.isArray(pos.readings)) return null;
  const card = id => typeof id === 'string' && /^example-\d+$/.test(id);
  return {
    id:card(pos.id) ? pos.id : '', top:pos.top, y:pos.y,
    dark:pos.dark === true, reverse:pos.reverse !== false, generic:pos.generic===true,
    answers:pos.answers.filter(card).slice(0,1000),
    readings:pos.readings.filter(id => typeof id === 'string' && /^reading-\d+-\d+$/.test(id)).slice(0,10000)
  };
}

class LessonEditor {
  constructor(view) {
    this.view = view;
    const button = (text, title, action) => {
      const b = view.bar.createEl('button',{cls:'vhb-edit',text,attr:{type:'button',title}});
      b.addEventListener('click',action);
      return b;
    };
    this.edit = button('Edit','Редактировать текст страницы',() => this.open());
    this.cancel = button('Отмена','Выйти без сохранения (Esc)',() => this.discard());
    this.save = button('Save','Сохранить изменения (⌘S / Ctrl+S)',() => this.commit());
    this.save.addClass('mod-cta');
    this.status = view.bar.createEl('span',{cls:'vhb-edit-status',attr:{role:'status'}});
    view.bar.insertBefore(this.status, view.trustButton || view.js);
    this.update();
  }

  update() {
    const s = this.session;
    this.edit.hidden = !!s;
    this.cancel.hidden = this.save.hidden = !s;
    this.save.disabled = !s?.inputs || !!s.busy;
    this.cancel.disabled = !!s?.busy;
    const label = s?.changes.size ? 'Save · ' + s.changes.size : 'Save';
    if (this.save.textContent !== label) this.save.setText(label);
    this.view.bar.toggleClass('vhb-editing',!!s);
    (this.view.trustButton || this.view.js).disabled = !!s;
  }

  async position() {
    const v = this.view;
    let pos;
    if (v.guest) {
      pos = await v.runLessonCode('(' + lessonPosition + ')()').catch(() => null);
    } else if (v.port) {
      pos = await new Promise(resolve => {
        this.receivePosition = resolve;
        v.port.postMessage({kind:'lessonPosition'});
        setTimeout(() => resolve(null),450);
      });
      this.receivePosition = null;
    }
    return validLessonPosition(pos) || {y:v.plugin.scrollPositions[v.file?.path]?.y || 0,
      id:'',top:0,reverse:true,dark:false,answers:[],readings:[]};
  }

  openCard(cardId, top) {
    if (typeof cardId !== 'string' || !/^example-\d{1,8}$/.test(cardId) || !Number.isFinite(top)) return;
    return this.open(cardId,top);
  }

  async snapshot() {
    const v=this.view;
    if (v.guest && v.plugin.trusted)
      return v.runLessonCode('(' + htmlSnapshot + ')()').catch(()=>null);
    if (!v.port || !v.scriptPage?.active) return null;
    const result=await new Promise(resolve=>{
      this.receiveTree=resolve;
      v.port.postMessage({kind:'htmlSnapshot'});
      setTimeout(()=>resolve(null),1500);
    });
    this.receiveTree=null;
    return result;
  }

  async open(cardId = '', top = 0) {
    const v = this.view, file = v.file, page = v.guest || v.frame;
    if (this.session || !page || !html(file) || (v.guest ? !v.ready : !v.port)) return;
    if (v.guest) {
      v.sync();
      const u = new URL(page.getURL());
      if (file !== v.file || u.origin !== v.plugin.session.origin ||
          decodeURIComponent(u.pathname.slice(1)).normalize('NFC') !== file.path.normalize('NFC')) return;
    }
    const s = this.session = {file, path:file.path, page, cardId, changes:new Map()};
    this.status.setText('');
    this.update();
    try {
      cleanPage(s.path);
      const [source, pos] = await Promise.all([v.app.vault.read(file),this.position()]);
      if (this.session !== s) return;
      if (file !== v.file || file.path !== s.path) return this.close();
      if (source.includes('\0') || source.includes('\uFFFD')) {
        try {
          const bytes=await v.app.vault.readBinary(file);
          if (source.includes('\0') || new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)!==source) throw Error();
        } catch { throw Error('Нужен HTML в кодировке UTF-8. Исходный файл оставлен без изменений.'); }
      }
      s.source = source;
      s.pos = pos;
      const doc = v.contentEl.ownerDocument;
      let model;
      if (cardId) model=lessonModel(source,doc);
      else if (source.includes('id="lesson"') && source.includes('class="example"') && source.includes('class="reading"')) {
        try { model=lessonModel(source,doc); } catch { /* An unrelated page can use the same class names. */ }
      }
      if (!cardId) s.model=htmlSource(source);
      s.generic=!model;
      pos.generic=s.generic;
      const live=s.generic && (/<script\b|(?:\s)on\w+\s*=/i.test(source) || s.model.overlays.length) ? await this.snapshot() : null;
      if (this.session!==s) return;
      const frame = s.frame = doc.createElement('iframe');
      frame.className = 'vhb-lesson-editor';
      frame.title = cardId ? 'Редактирование карточки' : 'Редактирование текста страницы';
      frame.setAttribute('sandbox','allow-same-origin');
      const loaded = new Promise(resolve => frame.addEventListener('load',resolve,{once:true}));
      frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:"></head><body></body></html>';
      v.contentEl.appendChild(frame);
      await loaded;
      if (this.session !== s) return;
      const inner = frame.contentDocument;
      s.inputs = s.generic ? await renderHtmlPage(v,s,inner,live) : renderLesson(model,inner,pos,cardId,s.model);
      if (this.session!==s) return;
      if (!s.inputs.size) {
        this.close();
        new Notice('На странице нет текста для правки. Если содержимое создаёт JavaScript, проверьте режим JS.');
        return;
      }
      if (s.generic) {
        pos.id='';
        if ([...s.inputs.values()].some(field=>field.kind==='live')) {
          s.hint='Текст, созданный скриптами, помечен пунктиром. Его правки видны только в Vault HTML Browser.';
          v.report(s.hint);
        }
      }
      this.listen(s,inner);
      page.classList.add('vhb-under-editor');
      frame.classList.add('is-ready');
      const row = inner.getElementById(cardId || pos.id);
      if (cardId) {
        const actions = row.querySelector('.example-actions');
        const add = (symbol, name, title, fn) => {
          const b = inner.createElement('button');
          b.type = 'button';
          b.textContent = symbol;
          b.className = 'row-action ' + name;
          b.title = title;
          b.setAttribute('aria-label',title);
          b.addEventListener('click', e => {
            if (e.isTrusted && this.session === s && !s.busy) fn();
          });
          actions.appendChild(b);
        };
        add('×','vhb-discard','Отменить правки',() => this.discard());
        add('✓','vhb-accept','Сохранить карточку',() => this.commit());
        pos.id = cardId;
        pos.top = Math.max(62,Math.min(top,frame.clientHeight-row.offsetHeight-18));
      }
      frame.contentWindow.scrollTo(0, row ? row.getBoundingClientRect().top - pos.top : pos.y);
      if (cardId) row.querySelector('.translation').focus({preventScroll:true});
      this.recover(s);
      this.update();
    } catch (error) {
      if (this.session === s) {
        this.close();
        new Notice(error.message || 'Не удалось открыть редактор.');
      }
    }
  }

  listen(s,doc) {
    const change = el => {
      const field = s.inputs.get(el);
      if (!field || this.session !== s) return;
      if (s.error) { this.view.report(s.hint); s.error = false; }
      const value = htmlEditValue(el,field);
      const dirty = value.text !== field.initial.text;
      if (dirty) s.changes.set(field,value);
      else s.changes.delete(field);
      el.classList.toggle('vhb-changed',dirty);
      el.setAttribute('aria-invalid', String(field.kind!=='text' && !value.text.trim()));
      this.update();
    };
    s.change = change;
    doc.addEventListener('input', e => change(e.target));
    doc.addEventListener('compositionend', e => change(e.target));
    doc.addEventListener('beforeinput', e => {
      if (s.busy || /^(insertFromDrop|format)/.test(e.inputType) ||
          (/^(insertParagraph|insertLineBreak)/.test(e.inputType) && !e.target.closest('pre'))) e.preventDefault();
    });
    doc.addEventListener('paste', e => {
      e.preventDefault();
      if (s.busy || !s.inputs.has(doc.activeElement)) return;
      const raw = e.clipboardData?.getData('text/plain');
      const text = doc.activeElement.closest('pre') ? raw : raw?.replace(/[\r\n\t]+/g,' ');
      if (text) doc.execCommand('insertText',false,text);
    });
    for (const event of ['dragstart','drop']) doc.addEventListener(event,e => e.preventDefault());
    doc.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && (e.code === 'KeyS' || e.key.toLowerCase() === 's')) {
        e.preventDefault();
        this.commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.discard();
      } else if (e.key === 'Enter' && s.inputs.has(e.target) && !e.target.closest('pre')) {
        e.preventDefault();
        e.target.blur();
      }
    });
  }

  // Keep interrupted edits locally in memory. Reattach only to the same
  // unmodified TFile, never replay on disk or after an external change.
  recover(s) {
    const drafts = this.view.plugin.lessonDrafts;
    const fileDrafts = drafts?.get(s.file);
    const draft = fileDrafts?.get(s.cardId);
    if (!draft) return;
    if (draft.source !== s.source) {
      new Notice('Файл изменился. Предыдущий черновик не применён.');
      return;
    }
    let first;
    for (const [el,field] of s.inputs) {
      const value = draft.data.get(field.start);
      if (!value) continue;
      el.replaceChildren();
      for (const [text, bold] of value.runs || [[value.text,false]]) {
        if (!bold) el.append(text);
        else {
          const node = el.ownerDocument.createElement(field.kind === 'word' ? 'strong' : 'em');
          node.textContent = text;
          el.append(node);
        }
      }
      s.change(el);
      first ??= el;
    }
    first?.scrollIntoView({block:'center'});
    fileDrafts.delete(s.cardId);
    new Notice('Восстановлен черновик. Нажмите Save, чтобы записать его в файл.');
  }

  interrupt() {
    const s = this.session;
    if (!s) return;
    if (s.changes.size && !s.busy) {
      const drafts = this.view.plugin.lessonDrafts ??= new WeakMap();
      const fileDrafts = drafts.get(s.file) || new Map();
      fileDrafts.set(s.cardId,{source:s.source,data:new Map([...s.changes].map(([f,v]) => [f.start,v]))});
      drafts.set(s.file,fileDrafts);
      const target = s.cardId ? 'E у карточки ' + s.cardId.slice(8) : 'Edit';
      new Notice('Правки ещё не записаны. До перезапуска Obsidian откройте файл и нажмите ' + target + '.');
    }
    this.close();
  }

  discard() {
    const s = this.session, v = this.view;
    if (!s || s.busy || v.plugin.prompt) return;
    if (!s.changes.size) return this.close();
    v.plugin.prompt = new Consent(v.app,'Отменить правки?',[
      'Несохранённые изменения исчезнут. Исходный HTML останется без изменений.'
    ],'Отменить правки',() => { if (s === this.session) this.close(); },
    () => v.plugin.prompt = null,'Продолжить редактирование');
    v.plugin.prompt.open();
  }

  close() {
    const s = this.session;
    if (!s) return;
    this.session = null;
    if (s.error || s.hint) this.view.report();
    s.frame?.remove();
    s.page.classList.remove('vhb-under-editor');
    this.update();
  }

  async commit() {
    const s = this.session, v = this.view;
    if (!s?.inputs || s.busy) return;
    if (s.inputs.has(s.frame.contentDocument.activeElement)) s.change(s.frame.contentDocument.activeElement);
    if (!s.changes.size) return this.close();
    if (v.file !== s.file || (v.guest || v.frame) !== s.page) return this.interrupt();
    s.busy = true;
    this.update();
    try {
      const invalid = [...s.inputs.keys()].find(el=>el.getAttribute('aria-invalid')==='true');
      if (invalid) {
        invalid.focus();
        throw Error('Заполните пустое поле перед сохранением.');
      }
      const updated = s.generic ? pagePatch(s.source,s.model,s.changes) : lessonPatch(s.source,s.changes);
      const doc = s.frame.contentDocument;
      if (s.generic) s.pos.y=s.frame.contentWindow.scrollY;
      else {
        const edge = doc.querySelector('.toolbar')?.getBoundingClientRect().bottom || 0;
        const rows = [...doc.querySelectorAll('article.example')];
        const row = s.cardId ? doc.getElementById(s.cardId)
          : rows.find(el => el.getBoundingClientRect().top >= edge - 2) || rows.at(-1);
        if (row) {
          s.pos.id = row.id;
          s.pos.top = Math.max(78, row.getBoundingClientRect().top);
        }
        for (const [el,field] of s.inputs) {
          if (!s.changes.has(field) || field.kind==='text') continue;
          const card = el.closest('article').id;
          if (!s.pos.answers.includes(card)) s.pos.answers.push(card);
          if (field.kind === 'reading' && !s.pos.readings.includes(el.id)) s.pos.readings.push(el.id);
        }
      }
      await writeLesson(v.app.vault,s.file,s.path,s.source,updated);
    } catch (error) {
      s.busy = false;
      this.update();
      if (this.session !== s) return new Notice('Не сохранено. ' + error.message,8500);
      s.error = true;
      v.report('Не сохранено. ' + error.message,true);
      return;
    }
    if (this.session !== s) return;
    this.close();
    clearTimeout(this.statusTimer);
    this.status.setText('Сохранено · ' + s.changes.size);
    this.statusTimer = setTimeout(() => this.status.setText(''),3000);
    v.lessonReturn = {file:s.file,pos:validLessonPosition(s.pos)};
    if (v.guest) v.guest.reloadIgnoringCache();
    else v.render();
  }
}
