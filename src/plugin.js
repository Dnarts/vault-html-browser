'use strict';

/* DEVICE_STATE */

const {
  Plugin,
  FileView,
  PluginSettingTab,
  Modal,
  Notice,
  Setting,
  TFile,
  setIcon,
} = require('obsidian');
const {Platform} = require('obsidian');
const mobile = !!Platform?.isMobile;
let remote, shell, clipboard, nativeImage, webUtils, path, fs;
if (!mobile) {
  ({remote, shell, clipboard, nativeImage, webUtils} = require('electron'));
  path = require('node:path');
  fs = require('node:fs');
}

const TYPE = 'vault-html-browser-view';
const html = (file) => file instanceof TFile && /^html?$/i.test(file.extension);
const label = (url) => {
  try {
    return decodeURIComponent(url.pathname.slice(1)) + url.search + url.hash;
  } catch {
    return url.pathname.slice(1).slice(0, 300);
  }
};
function makeURL(origin, file, tail = '') {
  if (!file || file.split('/').some((p) => !p || /^\.{1,2}$/.test(p))) throw Error('Invalid path');
  const url = new URL(
    origin + '/' + file.split('/').map(encodeURIComponent).join('/') + (/^[?#]/.test(tail) ? tail : ''),
  );
  if (url.origin !== origin) throw Error('Invalid URL');
  return url.href;
}

// Obsidian strips guest preloads. Read Chromium's native drag payload at the
// destination, before Obsidian turns the guest's HTML into external Markdown.
function droppedImageURL(data, origin) {
  const markup = data.getData('text/html');
  const candidates = [];
  if (markup.includes(origin)) {
    // Parse in an inert template: never attach dropped markup or load its URLs.
    const template = document.createElement('template');
    template.innerHTML = markup;
    const images = template.content.querySelectorAll('img[src]');
    if (images.length > 1) return;
    // A linked thumbnail may have an unrelated href in text/uri-list.
    if (images.length) candidates.push(images[0].getAttribute('src'));
  }
  const uris = data.getData('text/uri-list').split(/\r?\n/).filter((s) => s && !s.startsWith('#'));
  if (uris.length > 1) return;
  candidates.push(uris[0], data.getData('text/plain'));
  for (const value of candidates) {
    if (!value || !value.trim().startsWith(origin + '/') || /[\r\n]/.test(value.trim())) continue;
    let url;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.origin === origin && /\.(?:svg|a?png|jpe?g|jfif|gif|webp|bmp|avif|ico)$/i.test(url.pathname))
      return url;
  }
}

function imagePath(url) {
  try {
    const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (parts.some((s) => !s || s.startsWith('.') || /[\\/:\x00-\x1f\x7f]/.test(s))) return;
    return parts.join('/').normalize('NFC');
  } catch {
    return; // Malformed percent escape.
  }
}

class Consent extends Modal {
  constructor(app, title, details, action, accept, done = () => {}, cancel = 'Cancel') {
    super(app);
    this.titleEl.setText(title);
    for (const line of details) this.contentEl.createEl('p', { text: line, cls: 'vhb-info' });
    this.done = done;
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(cancel).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(action)
          .setCta()
          .onClick(() => {
            this.close();
            accept();
          }),
      );
  }
  onClose() {
    this.done();
  }
}

class ImagePreview extends Modal {
  constructor(app, file, done, concept=null) {
    super(app);
    this.done = done;
    this.zoom = 1;
    this.x = this.y = 0;
    this.modalEl.addClass('vhb-preview');
    this.modalEl.setAttribute('aria-label', file.name);
    const bar = this.contentEl.createDiv({ cls: 'vhb-preview-bar' });
    bar.createEl('bdi', { text: file.name, attr: { dir: 'auto', title: file.path } });
    const controls = bar.createDiv({ cls: 'vhb-controls' });
    const button = (label, icon, action) => {
      const b = controls.createEl('button', {
        cls: 'clickable-icon', attr: { 'aria-label': label, title: label, type: 'button' },
      });
      if (icon) setIcon(b, icon);
      b.addEventListener('click', action);
      return b;
    };
    this.minus = button('Zoom out (−)', 'minus', () => this.scale(this.zoom / 1.25));
    this.percent = button('Fit to window (0)', null, () => this.fit());
    this.percent.addClass('vhb-percent');
    this.plus = button('Zoom in (+)', 'plus', () => this.scale(this.zoom * 1.25));
    button('Fit to window (0)', 'maximize', () => this.fit());
    if (concept) {
      this.modalEl.addClass('vhb-concept-preview');
      const again=button('Создать заново', 'refresh-cw', () => { this.choice='again'; this.close(); });
      again.addClass('vhb-again');
      if (!concept.repeat) {
        again.disabled=true;
        again.title='Текст изменился. Выделите новый фрагмент в документе.';
        again.setAttribute('aria-label',again.title);
      }
      button('Удалить иллюстрацию', 'trash-2', () => { this.choice='delete'; this.close(); }).addClass('vhb-remove');
    }
    if (file.extension.toLowerCase() === 'svg') {
      const copy = button(mobile ? 'Save PNG' : 'Copy PNG (⌘C)', 'copy', async () => {
        if (copy.disabled) return;
        copy.disabled = true;
        try {
          const image = await this.pngImage(app, file);
          if (!this.modalEl.isConnected) return;
          if (mobile) {
            const dir='PNG';
            if (!app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
            const out = dir+'/'+file.basename+'-'+Date.now()+'.png';
            await app.vault.createBinary(out, image);
            new Notice('Diagram saved to '+out);
            return;
          }
          clipboard.writeImage(image);
          new Notice('PNG copied. Paste it with ⌘V.', 2500);
        } catch {
          new Notice('Failed to copy diagram. Reopen it and try again.');
        } finally {
          copy.disabled = false;
        }
      });
      copy.addClass('vhb-copy-png');
      copy.createSpan({ text: mobile ? 'Save PNG' : 'Copy PNG' });
      this.scope.register(['Mod'], 'c', () => { copy.click(); return false; });
    }
    const stage = this.stage = this.contentEl.createDiv({ cls: 'vhb-stage' });
    const img = this.img = stage.createEl('img', { attr: { alt: file.name, draggable: 'false' } });
    img.addEventListener('load', () => this.fit());
    img.addEventListener('error', () => stage.setText('Failed to load image.'));
    if (concept) img.src=concept.src;
    else if(mobile){
      app.vault.readBinary(file).then(bytes=>{
        if(this.closed)return;
        this.objectURL=URL.createObjectURL(new Blob([bytes],{type:file.extension==='svg'?'image/svg+xml':'image/'+file.extension}));
        img.src=this.objectURL;
      }).catch(()=>stage.setText('Failed to open diagram.'));
    }else img.src = app.vault.getResourcePath(file);

    stage.addEventListener('click', (e) => {
      if (e.target === stage) this.close();
    });
    stage.addEventListener('wheel', (e) => {
      e.preventDefault();
      const dy = e.deltaY * (e.deltaMode ? 16 : 1);
      this.scale(this.zoom * Math.exp(-dy * (e.ctrlKey ? 0.012 : 0.0025)), e);
    }, { passive: false });
    img.addEventListener('dblclick', (e) =>
      this.zoom === 1 ? this.scale(2, e) : this.fit(),
    );
    img.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.preventDefault();
      img.setPointerCapture(e.pointerId);
      this.pan = { x: e.clientX - this.x, y: e.clientY - this.y };
    });
    img.addEventListener('pointermove', (e) => {
      if (!this.pan || !img.hasPointerCapture(e.pointerId)) return;
      this.x = e.clientX - this.pan.x;
      this.y = e.clientY - this.pan.y;
      this.draw();
    });
    img.addEventListener('lostpointercapture', () => { this.pan = null; });
    for (const [modifiers, key, action] of [
      [[], '=', () => this.plus.click()],
      [['Shift'], '+', () => this.plus.click()],
      [[], '-', () => this.minus.click()],
      [[], '0', () => this.fit()],
    ]) this.scope.register(modifiers, key, () => { action(); return false; });
  }
  onOpen() {
    this.observer = new ResizeObserver(() => this.draw());
    this.observer.observe(this.stage);
  }
  async pngImage(app, file) {
    // A same-origin Blob keeps canvas readable even when the preview uses app://.
    // Render the full diagram independently of pan, crop, and current zoom.
    const doc = this.modalEl.ownerDocument;
    const image = doc.createElement('img');
    const src = URL.createObjectURL(new Blob([await app.vault.readBinary(file)], { type: 'image/svg+xml' }));
    try {
      image.src = src;
      await image.decode();
      const w = image.naturalWidth, h = image.naturalHeight;
      if (!w || !h) throw Error('Empty diagram');
      const scale = Math.min(4096/w, 4096/h, Math.sqrt(8000000/(w*h)), Math.max(1,1440/w));
      const canvas = doc.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w*scale));
      canvas.height = Math.max(1, Math.round(h*scale));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      if (mobile) {
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
        if(!blob) throw Error('Empty image');
        return await blob.arrayBuffer();
      }
      const png = nativeImage.createFromDataURL(canvas.toDataURL('image/png'));
      if (png.isEmpty()) throw Error('Empty image');
      return png;
    } finally {
      URL.revokeObjectURL(src);
    }
  }
  fit() {
    this.x = this.y = 0;
    this.zoom = 1;
    this.draw();
  }
  scale(value, event) {
    const next = Math.max(0.2, Math.min(12, value));
    const ratio = next / this.zoom;
    const box = this.stage.getBoundingClientRect();
    // Keep the point under the pointer fixed as the image changes size.
    const x = event ? event.clientX - box.left - box.width / 2 : 0;
    const y = event ? event.clientY - box.top - box.height / 2 : 0;
    this.x = x + (this.x - x) * ratio;
    this.y = y + (this.y - y) * ratio;
    this.zoom = next;
    this.draw();
  }
  draw() {
    const { img, stage, zoom } = this;
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!img.naturalWidth || !img.naturalHeight || w <= 32 || h <= 32) return;
    const scale = Math.min((w - 32) / img.naturalWidth, (h - 32) / img.naturalHeight) * zoom;
    const width = img.naturalWidth * scale, height = img.naturalHeight * scale;
    const clamp = (n, excess) => Math.sign(n) * Math.min(Math.abs(n), Math.max(0, excess / 2));
    this.x = clamp(this.x, width - w);
    this.y = clamp(this.y, height - h);
    // Size the image itself so SVG text stays crisp at every zoom level.
    img.style.width = width + 'px';
    img.style.height = height + 'px';
    img.style.left = (w - width) / 2 + this.x + 'px';
    img.style.top = (h - height) / 2 + this.y + 'px';
    img.toggleClass('can-pan', width > w || height > h);
    this.percent.setText(Math.round(zoom * 100) + '%');
    this.minus.disabled = zoom <= 0.2;
    this.plus.disabled = zoom >= 12;
  }
  onClose() {
    this.closed=true;
    if(this.objectURL) URL.revokeObjectURL(this.objectURL);
    this.observer?.disconnect();
    this.done();
  }
}

class Preferences extends PluginSettingTab {
  display() {
    this.containerEl.empty();
    const plugin = this.plugin;
    new Setting(this.containerEl)
      .setName('JavaScript for entire vault')
      .setDesc(
        'Trust is stored only on this device. Changing it will reload open HTML tabs.',
      )
      .addToggle((toggle) =>
        toggle.setValue(plugin.trusted).onChange((value) => {
          toggle.setValue(plugin.trusted);
          plugin.askTrust(value, () => this.display());
        }),
      );
    this.containerEl.createEl('p', {
      text: 'When scripts are disabled, progress stays in a separate profile. Enable only for trusted files. Network resources are blocked.',
    });
  }
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }
}

/* LESSON_EDITOR */

class BrowserView extends FileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.tail = '';
  }
  getViewType() {
    return TYPE;
  }
  getIcon() {
    return 'file-code-2';
  }
  getDisplayText() {
    return this.file?.name || 'HTML';
  }
  canAcceptExtension(ext) {
    return /^html?$/i.test(ext);
  }
  getState() {
    return { ...super.getState(), tail: this.tail };
  }
  async setState(state, result) {
    this.nextTail = typeof state?.tail === 'string' ? state.tail : '';
    if (this.file && state.file === this.file.path && this.nextTail !== this.tail) {
      this.tail = this.nextTail;
      this.goFile();
    }
    await super.setState(state, result);
    this.nextTail = undefined;
  }
  async onOpen() {
    this.plugin.views.add(this);
    this.contentEl.empty();
    this.contentEl.addClass('vhb-view');
    this.bar = this.contentEl.createDiv('vhb-bar');
    const button = (title, icon, fn) => {
      const b = this.bar.createEl('button', {
        cls: 'clickable-icon',
        attr: { type: 'button', title, 'aria-label': title },
      });
      setIcon(b, icon);
      b.addEventListener('click', fn);
      return b;
    };
    this.back = button('Back', 'arrow-left', () => this.guest?.goBack());
    this.forward = button('Forward', 'arrow-right', () => this.guest?.goForward());
    this.reload = button('Reload', 'refresh-cw', () =>
      this.ready ? this.guest.reloadIgnoringCache() : this.mount(),
    );
    this.location = this.bar.createEl('bdi', { cls: 'vhb-path', attr: { dir: 'auto' } });
    this.trustButton = this.bar.createEl('button', { cls: 'vhb-js' });
    this.trustButton.addEventListener('click', () => this.plugin.askTrust(!this.plugin.trusted));
    this.lessonEditor = new LessonEditor(this);
    this.message = this.contentEl.createDiv({ cls: 'vhb-message', attr: { role: 'status' } });
    this.mount();
  }
  async onLoadFile(file) {
    this.tail = this.nextTail || '';
    this.file = file;
    this.goFile();
  }
  async onUnloadFile() {
    this.lessonEditor?.interrupt();
    this.captureDesktopScroll();
  }
  async onClose() {
    this.captureDesktopScroll();
    this.plugin.views.delete(this);
    this.removeGuest();
  }
  removeGuest() {
    this.lessonEditor?.interrupt();
    clearTimeout(this.timer);
    clearInterval(this.scrollPoll);
    this.scrollPoll = 0;
    this.restoringScroll = false;
    this.ready = false;
    const old = this.guest;
    this.guest = null;
    this.guestId = null;
    old?.remove();
  }
  captureDesktopScroll() {
    const w = this.guest;
    const filePath = this.file?.path;
    if (!w || !this.ready || !filePath || this.restoringScroll || this.lessonEditor?.session) return;
    if(this.plugin.trusted&&/^QA-\d{2,4}\.html$/.test(filePath)){
      const prefix='qa.lesson'+filePath.slice(3,-5)+'.v';
      w.executeJavaScript('Object.keys(localStorage).filter(k=>k.startsWith('+JSON.stringify(prefix)+')).map(k=>[k,localStorage.getItem(k)])')
        .then(rows=>{
          if(w!==this.guest||this.file?.path!==filePath)return;
          for(const [k,v] of rows)if(k.startsWith(prefix))this.plugin.progress.answers(k,v,'desktop');
        }).catch(()=>{});
    }
    this.runLessonCode(
      '(()=>{const y=Math.round(window.scrollY||document.documentElement.scrollTop||0);const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);return {y,ratio:max>0?Math.min(1,Math.max(0,y/max)):0,vw:Math.round(window.innerWidth||0)}})()',
    )
      .then((pos) => {
        if (w === this.guest && pos && typeof pos.y === 'number' && this.file?.path === filePath) {
          // A restored position uses different pixel coordinates on each screen.
          // Never treat a stationary background tab as another reading event.
          const old = this.observedScroll;
          this.observedScroll = { filePath, ...pos };
          if (old?.filePath === filePath && old.y === pos.y && old.vw === pos.vw) return;
          if (!this.containerEl.offsetWidth) return;
          const saved = this.plugin.scrollPositions[filePath];
          if (saved && saved.vw !== pos.vw && Math.abs(saved.ratio - pos.ratio) < 0.0001) return;
          this.plugin.saveScrollPosition(filePath, pos);
        }
      })
      .catch(() => {});
  }
  async runLessonCode(code) {
    // The page's main world cannot run even a scroll read with JS off.
    // Use the existing isolated viewer world, with no bridge to page scripts.
    if (!this.ready || !this.guest || this.guest.getWebContentsId() !== this.guestId) throw Error();
    const wc = remote.webContents.fromId(this.guestId);
    return wc.executeJavaScriptInIsolatedWorld(1116, [{code}]);
  }
  async restoreDesktopScroll() {
    const w = this.guest;
    const filePath = this.file?.path;
    const resume = this.lessonReturn;
    this.lessonReturn = null;
    if (w && resume && resume.file === this.file && resume.pos) {
      const data = JSON.stringify(resume.pos);
      const code = '(' + returnToLesson + ')(' + data + ',' + (this.plugin.trusted === true) + ')';
      try { await this.runLessonCode(code); return; } catch {}
    }
    if (!w || !this.ready || !filePath || (this.tail && this.tail.includes('#'))) return;
    const saved = await this.plugin.getScrollPosition(filePath);
    if (!saved || (saved.y <= 0 && saved.ratio <= 0) || w !== this.guest || this.file?.path !== filePath) return;
    this.restoringScroll = true;
    const applyCode =
      '(()=>{const s=' +
      JSON.stringify({ y: saved.y, ratio: saved.ratio, vw: saved.vw }) +
      ';const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);const target=(s.vw&&Math.abs((window.innerWidth||0)-s.vw)<120)?s.y:Math.round((s.ratio||0)*max);if(target>0)window.scrollTo(0,target);})()';
    this.runLessonCode(applyCode).catch(() => {});
    setTimeout(() => {
      if (w === this.guest && this.file?.path === filePath) {
        this.runLessonCode(applyCode).catch(() => {});
      }
      this.restoringScroll = false;
    }, 200);
  }
  report(text = '', error = false) {
    this.message.setText(text);
    this.message.toggleClass('is-error', error);
    this.message.hidden = !text;
  }
  fail(reason) {
    this.removeGuest();
    this.report(
      'Failed to open page. ' + reason + ' Click Reload to retry.',
      true,
    );
  }
  goFile() {
    if (!this.file || !this.ready) return;
    try {
      this.visit(makeURL(this.plugin.session.origin, this.file.path, this.tail));
    } catch (err) {
      this.fail(err.message);
    }
  }
  visit(url) {
    const w = this.guest;
    if (!w || w.getURL() === url) return;
    this.report('Loading…');
    w.loadURL(url).catch((e) => {
      if (w === this.guest && !String(e).includes('ERR_ABORTED'))
        this.report('Load error · ' + String(e.message).slice(0, 200), true);
    });
  }
  sync() {
    const w = this.guest;
    if (!w || !this.ready) return;
    this.back.disabled = !w.canGoBack();
    this.forward.disabled = !w.canGoForward();
    let url;
    try {
      url = new URL(w.getURL());
    } catch {
      return;
    }
    if (url.origin !== this.plugin.session.origin) return;
    this.location.setText(label(url));
    this.location.title = label(url);
    let name;
    try {
      name = decodeURIComponent(url.pathname.slice(1)).normalize('NFC');
    } catch {
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(name.endsWith('/') ? name + 'index.html' : name);
    if (html(file) && (file !== this.file || this.tail !== url.search + url.hash)) {
      this.file = file;
      this.tail = url.search + url.hash;
      this.leaf.updateHeader();
      this.app.workspace.requestSaveLayout();
    }
  }
  mount() {
    this.removeGuest();
    const { trusted, session } = this.plugin;
    this.trustButton.setText(trusted ? 'JS on' : 'JS off');
    this.trustButton.title = trusted
      ? 'Disable JavaScript for this vault'
      : 'Trust JavaScript in this vault';
    this.trustButton.toggleClass('is-trusted', trusted);
    this.back.disabled = this.forward.disabled = true;
    if (!session) return this.fail('No isolated session.');
    this.report('Starting browser…');
    const w = (this.guest = this.contentEl.ownerDocument.createElement('webview'));
    const on = (name, fn) =>
      w.addEventListener(name, (e) => {
        if (w === this.guest) fn(e);
      });
    registerDesktopConcept(this,w,on);
    w.className = 'vhb-page';
    w.setAttribute('partition', session.partition);
    // Forward target=_blank requests to our deny-only main process handler.
    // Bind that handler on about:blank, before the first page can run.
    w.setAttribute('allowpopups', '');
    w.setAttribute(
      'webpreferences',
      'sandbox=yes,contextIsolation=yes,webSecurity=yes,nodeIntegration=no,disableDialogs=yes,defaultEncoding=UTF-8,javascript=' +
        (trusted ? 'yes' : 'no'),
    );
    on('ipc-message', e => {
      if (e.channel === 'vhb:edit-card') this.lessonEditor.openCard(e.args[0],e.args[1]);
    });
    on('dom-ready', () => {
      clearTimeout(this.timer);
      try {
        const id = w.getWebContentsId();
        if (this.ready && id === this.guestId) return;
        const firstReady = !this.ready;
        this.guestId = id;
        if (!session.bind(this.guestId)) throw Error('Session rejected');
        this.ready = true;
        if (firstReady) {
          if (!this.file) this.report('Select an HTML file in the explorer.');
          this.goFile();
        }
      } catch (e) {
        this.fail('Failed to verify isolation. ' + e.message);
      }
    });
    on('did-start-navigation', (e) => {
      if (e.isMainFrame && !e.isInPlace && e.url !== 'about:blank') {
        this.lessonEditor?.interrupt();
        this.report('Loading…');
        clearTimeout(this.timer);
        this.timer = setTimeout(
          () => this.report('Loading took too long. Check the path or click Reload.', true),
          20000,
        );
      }
    });
    on('did-navigate', (e) => {
      if (e.url === 'about:blank') return;
      this.sync();
      this.report(
        e.httpResponseCode >= 400
          ? 'Error ' + e.httpResponseCode + ' · ' + this.location.textContent
          : '',
        e.httpResponseCode >= 400,
      );
    });
    on('did-navigate-in-page', (e) => {
      if (e.isMainFrame) this.sync();
    });
    on('did-stop-loading', () => {
      if (!this.ready || w.getURL() === 'about:blank') return;
      clearTimeout(this.timer);
      if (!this.message.hasClass('is-error')) this.report();
      this.sync();
      this.restoreDesktopScroll();
      clearInterval(this.scrollPoll);
      this.scrollPoll = setInterval(() => this.captureDesktopScroll(), 2000);
    });
    on('did-fail-load', (e) => {
      if (e.errorCode !== -3) {
        clearTimeout(this.timer);
        this.report(
          'Failed to load ' +
            (e.isMainFrame ? 'page' : 'frame') +
            ' · ' +
            e.errorDescription +
            ' (' +
            e.errorCode +
            ')',
          true,
        );
      }
    });
    on('render-process-gone', () => this.fail('Browser process exited.'));
    on('crashed', () => this.fail('Browser crashed.'));
    this.timer = setTimeout(() => {
      if (w === this.guest && !this.ready) this.fail('Webview failed to start.');
    }, 10000);
    w.src = 'about:blank';
    this.contentEl.append(w);
  }
}

// Append-only observations. Never replace the viewer's primary data with a snapshot.
class ProgressHistory {
  constructor(plugin) {
    this.plugin=plugin;
    this.io=plugin.app.vault.adapter;
    this.root=plugin.manifest.dir+'/progress';
    this.last=new Map();
    this.jobs=Promise.resolve();
  }
  record(file,type,value,source) {
    if(!/^QA-\d{2,4}\.html$/.test(file))return;
    const data=JSON.stringify(value);
    if(!data||data.length>4194304)return;
    const key=[file,type,source].join('/');
    // Queue even A → B → A while the B write is pending.
    const at=new Date(Math.max(Date.now(),(this.clock||0)+1)).toISOString();
    this.clock=Date.parse(at);
    this.jobs=this.jobs.then(async()=>{
      if(this.last.get(key)===data)return;
      const io=this.io, dir=this.root+'/'+file.slice(0,-5);
      for(const folder of [this.root,dir])if(!await io.exists(folder))await io.mkdir(folder);
      const digest=await hashString(data);
      if(!this.last.has(key)){
        const suffix='.'+source+'.'+type+'.json';
        const previous=(await io.list(dir)).files.filter(f=>!f.includes('sync-conflict')&&f.endsWith(suffix)).sort().pop();
        if(previous){
          let old;
          try{old=JSON.parse(await io.read(previous))}catch{}
          if(old?.file===file&&old.digest===digest&&JSON.stringify(old.value)===data){
            this.last.set(key,data);
            return;
          }
        }
      }
      const id=crypto.randomUUID();
      const name=at.replace(/[-:.]/g,'')+'_'+id+'.'+source+'.'+type+'.json';
      const htmlSha256=await hashString(normalized(await io.read(file)));
      const entry={version:1,file,type,source,at,id,htmlSha256,digest,value:JSON.parse(data)};
      await io.write(dir+'/'+name,JSON.stringify(entry,null,2)+'\n');
      this.last.set(key,data);
    }).catch(error=>{
      console.warn('Vault HTML Browser: progress',file,error);
      if(!this.warned){this.warned=true;new Notice('Failed to record history. Check the progress folder.')}
    });
    return this.jobs;
  }
  answers(key,raw,source){
    const match=/^qa\.lesson(\d{2,4})\.v\d+$/.exec(key);
    if(!match||!(raw===null||typeof raw==='string'&&raw.length<=2000000))return;
    let state=null;
    if(raw!==null){try{state=JSON.parse(raw)}catch{return}}
    return this.record('QA-'+match[1]+'.html','answers',{key,state},source);
  }
}

/* CONCEPT_HOST */
class VaultBrowser extends Plugin {
  async onload() {
    this.views = new Set();
    this.alive = true;
    installConceptHost(this);
    this.progress = new ProgressHistory(this);
    this.positions = new DeviceState(this, 'scrollPositions');
    this.scrollPositions = this.positions.files;
    this.scrollSaveTimer = 0;
    await this.positions.sync(true);
    if (mobile) return setupMobile(this);
    this.root = this.app.vault.adapter.getBasePath?.();
    if (!this.root || process.platform !== 'darwin' || !remote?.require || !this.manifest.dir) {
      new Notice('Vault HTML Browser requires Obsidian Desktop on macOS with Electron Remote.');
      return;
    }
    // Materialize packaged desktop modules if missing (e.g. when installed via Community Plugins).
    const dir = await ensureEmbeddedModules(this.app.vault, this.manifest.dir);
    if (!this.alive) return;
    const engineFile = path.join(dir, 'annotations-v2.cjs');
    this.engine = remote.require(engineFile);
    this.key = 'vault-html-browser-trust-v1-' + this.engine.identity(this.root);
    this.trusted = this.app.loadLocalStorage(this.key) === true;
    this.connect();
    this.registerEvent(
      this.app.workspace.on('editor-drop', (event, editor, view) => this.onDrop(event, editor, view)),
    );
    this.addSettingTab(new Preferences(this));
    this.registerView(TYPE, (leaf) => new BrowserView(leaf, this));
    try {
      this.registerExtensions(['html', 'htm'], TYPE);
    } catch {
      new Notice(
        'HTML extension is already registered. Disable the other HTML viewer and re-enable Vault HTML Browser. Context menu remains available.',
        12000,
      );
    }
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (html(file))
          menu.addItem((item) =>
            item
              .setTitle('Open in Vault HTML Browser')
              .setIcon('file-code-2')
              .onClick(() =>
                this.app.workspace
                  .getLeaf('tab')
                  .setViewState({ type: TYPE, state: { file: file.path }, active: true }),
              ),
          );
      }),
    );
  }
  onDrop(event, editor, view) {
    if (event.defaultPrevented || !this.session || !event.dataTransfer || !view?.file) return;
    const data = event.dataTransfer;
    let url;
    // A native file has no HTML payload. Only map PNGs emitted by this vault.
    if (data.files?.length === 1) {
      const file = data.files[0];
      const filename = webUtils?.getPathForFile?.(file) || file.path;
      const src = filename && this.session.originalURL(filename);
      if (src) url = new URL(src);
    }
    url ??= droppedImageURL(data, this.session.origin);
    if (!url) return;
    // Never let a recognized private image URL fall through as a public link.
    event.preventDefault();
    const name = imagePath(url);
    const file = name && this.app.vault.getAbstractFileByPath(name);
    if (!(file instanceof TFile)) {
      new Notice('Image not found in vault.');
      return;
    }
    const pos = editor.posAtMouse(event) ?? editor.getCursor();
    const embed = '!' + this.app.fileManager.generateMarkdownLink(file, view.file.path);
    editor.replaceRange(embed, pos);
    editor.setCursor({ line: pos.line, ch: pos.ch + embed.length });
    editor.focus();
  }
  connect() {
    this.session = this.engine.start(
      remote.getCurrentWebContents().id,
      this.root,
      this.app.vault.configDir,
      this.trusted,
      (id, kind, text) => this.onGuestMessage(id, kind, text),
      this.positions.device,
    );
  }
  onGuestMessage(id, kind, text) {
    const view = [...this.views].find((v) => v.guestId === id);
    if (!view || !this.alive) return;
    if (kind === 'marks') {
      const {file,marks}=JSON.parse(text);
      this.progress.record(file,'marks',marks,'viewer');
      return;
    }
    if (kind === 'image') {
      if (this.prompt) return;
      const url = new URL(text);
      if (url.origin !== this.session?.origin) return;
      const name = imagePath(url);
      const file = name && this.app.vault.getAbstractFileByPath(name);
      if (!(file instanceof TFile)) return new Notice('Image not found in vault.');
      this.prompt = new ImagePreview(this.app, file, () => (this.prompt = null));
      this.prompt.open();
      return;
    }
    if (kind !== 'external') return view.report(text, true);
    if (this.prompt) return;
    const u = new URL(text);
    if (
      !['https:', 'http:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.origin === this.session.origin
    )
      return;
    this.prompt = new Consent(
      this.app,
      'Open in browser?',
      [u.href],
      'Open',
      () => {
        if (this.alive && view.guestId === id)
          shell.openExternal(u.href).catch(() => view.report('Browser failed to open link.', true));
      },
      () => (this.prompt = null),
    );
    this.prompt.open();
  }
  askTrust(value, done = () => {}) {
    if (value === this.trusted || this.prompt) return;
    if (!value) return this.switchMode(false, done);
    this.prompt = new Consent(
      this.app,
      'Trust entire vault?',
      [
        this.root,
        'JavaScript will run in all current and future HTML files. They can read allowed vault resources including JSON. Do not enable for untrusted files.',
        'This choice is saved on this Mac. Open HTML pages will reload.',
      ],
      'Trust and enable',
      () => this.switchMode(true, done),
      () => (this.prompt = null),
    );
    this.prompt.open();
  }
  switchMode(value, done) {
    if (!this.alive) return;
    for (const view of this.views) view.removeGuest();
    this.session?.dispose();
    this.session = null;
    this.trusted = value;
    try {
      this.app.saveLocalStorage(this.key, value);
      this.connect();
    } catch (e) {
      this.trusted = false;
      this.app.saveLocalStorage(this.key, false);
      new Notice('Failed to start browser · ' + e.message);
    }
    for (const view of this.views) view.mount();
    done();
  }
  async loadScrollPositions() {
    await this.positions.sync();
    return this.scrollPositions;
  }
  async getScrollPosition(filePath) {
    if (!filePath) return null;
    await this.loadScrollPositions();
    return this.scrollPositions[filePath] || null;
  }
  saveScrollPosition(filePath, pos) {
    if (!filePath || !pos || typeof pos.y !== 'number' || !Number.isFinite(pos.y)) return;
    const y = Math.max(0, Math.round(pos.y));
    const ratio = typeof pos.ratio === 'number' && Number.isFinite(pos.ratio) ? Math.min(1, Math.max(0, pos.ratio)) : 0;
    const vw = typeof pos.vw === 'number' && Number.isFinite(pos.vw) ? Math.round(pos.vw) : 0;
    const prev = this.scrollPositions[filePath];
    if (prev && Math.abs(prev.y - y) < 8 && Math.abs((prev.ratio || 0) - ratio) < 0.005) return;
    this.positions.edit('f:' + filePath, { y, ratio, vw });
    clearTimeout(this.scrollSaveTimer);
    this.scrollSaveTimer = setTimeout(() => this.flushScrollPositions(), 400);
  }
  async flushScrollPositions() {
    clearTimeout(this.scrollSaveTimer);
    this.scrollSaveTimer = 0;
    await this.positions.sync(true);
  }
  onunload() {
    this.alive = false;
    this.conceptDialog?.close();
    this.flushScrollPositions();
    if (mobile) return closeMobile(this);
    this.prompt?.close();
    for (const view of this.views) view.removeGuest();
    this.app.workspace.detachLeavesOfType(TYPE);
    this.session?.dispose();
  }
}


const signedCourse = Object.freeze({"QA-01.html":"1cf94ec54ab37687aa623134cfd96abb16f172711931c406848f512f0a321184","QA-02.html":"6760e040c58dabc4880ef210900ea04b163ed5b26d0d89195210a6c201928e2b","QA-03.html":"e3c82f6b672fe824d9dcc6f653c5f203a667255fef70470c167a34ec3a121417","QA-04.html":"e52ca7d53f83b2a7e93ba643ac1a5286d09fda6d936279eede81282ebccc5f83","QA-05.html":"56634bd0587229decaa75554f68530530e5818e1374f7ced8b83ddd90de7ea5f","QA-06.html":"fa34feeadcf0244ed955e3110d64e96c5b8f2d46b483ca4e1228b02925e75ce6","QA-07.html":"bc77cf993639ca9106fcbc969aaf2365a1e6f9ff992b9be84d05fa313adf5a46","QA-08.html":"9a0956d7576ab1be5a9f0ffc0d30c88c75fc5d5007ac12c1046a0d2219481924","QA-09.html":"6b81c756cc392050a3c5174d56be5e6569fe7157888268ebcec6c1d78a3cdcf0","QA-10.html":"1032db4e433011f3167ad4d10282db23d3eb300598941f9513946baab6607106","QA-11.html":"91f27fd517b69330cdb68101ef496ff349b411b16bd7f2076e16a905f5d07fe4","QA-12.html":"b460cb6d6589ef4dfe22627cf0eb817a0f925e30998ed4197b5cdcdd15680ad3","QA-13.html":"d15ca01aa70f0b05d2c9d3fe395af2865257f56bfc7694e5e40f9727605ab453","QA-14.html":"e55c2510acce6b6041acb41fd755ef04d6a60879ba2a65fefc17ca14823fb8fb","QA-15.html":"dcb40c21c8bc5bb88a13a630e068c3630e807a49b47d0fff85c1655d6d91a4aa","QA-16.html":"e175e0874ac0e6550ce81ed06c868869022c42211a30c032f9c74d5ef412a407","QA-17.html":"6a53a7e616e6efbde71c26caed651d54b2a228c636aff15014da5b21eb3c11e2","QA-18.html":"0942526378877864d5e065c153879a2869fe7af98df0176ffa003e09b36f9579","QA-19.html":"23e2c2577e1e7600ebc265004fa81375497ff9dfdb4e3ad474e99f725c565394","QA-20.html":"ec9731cd4ee22204bbff7c61ad4dcb7d1eb434cec1a321de4a6e2d7146bb398f","QA-21.html":"a73fc7a6f136744a8b1ba429dca6dd2add9f6f2c6d7c5c6f6f84ae2c07f24311","QA-22.html":"38089edce03c8b2359af5d63f145fe3489e1fab412370ce2a6290fb161ef4aa1","QA-23.html":"1350b58a60ce965ba0641313db1168c0c72e7bcd205642ce728d9b2a39d7b994","QA-24.html":"0ecac125f1ffc13e081a08cb6512bbbbf2554315c619a134c51c7f659e49b102","QA-25.html":"bedf934a40ba9be0921490735430f2c4dd4da2652801fc51fcb0faaa754dbe42","QA-26.html":"4d47404aa86f4d63b2eef29e6b4bfcd54255ba52d30cee5219a1ee0d086de3c8","QA-27.html":"29ab9c9a8163675b4c06fc560335be6773c4d2b7a2cc3929e33c7dc75658c5b8","QA-28.html":"edd4c284e8ba9b28c9d849833cd7d689e22a8b275a1c6fa98a1db7a97a4676a4","QA-29.html":"5da4d2148043a52019e12af6a5945193d8b6c333527ed74ccc61ec81a6b4d474","QA-30.html":"4892de73abec8bb51c0325ca0826a0f6e8c3734d40df7d3f140fb65f6479be5d","QA-31.html":"acce449ef92380305948913e6675c0e8504ae1ed3abc3e58adf6f12c497d158a","QA-32.html":"31dd636fdf64785d4d24c672fc05de239bc5314896c546d6464a3a89fc586c6a","QA-33.html":"59c179d6a5bad043aea606f170476b39f777614bc162c51db4642a252bdfd8fc","QA-34.html":"014018440ca5a8f10be9f811fad51b11555958491f0fb19c08134f3b27850244","QA-35.html":"b9bbc4f83676fc38df951f46d2a40b3844b2118031e0708cc95293d05708b6c9","QA-36.html":"7e59250276cd129925b27cc0781d938b33f07985a43e3484cb849644a969bea9","QA-37.html":"356f748bf74d2da1b554a7473a460d89775ded14fc2046d3b4d98b258f8cca1a","QA-38.html":"dff539071f69c6d50ad301224974144938b4e513eb87bc86a934743fc74457b8","QA-39.html":"c5316d0010d4ae9d366c63ebe754aeede8650db1c670b20d58533a8b1b8774c4","QA-40.html":"217f9a1054b206ec23f000fd74888cbdd52814b7295865dd6e22f4d2dc3dd4d9","QA-41.html":"4c68eedbd8fbc06b7413554d6db9c433cd25307528157da3499f1361fa10b001","QA-42.html":"03db73218896a7d072393d7915ddedf290ce78d6ae82196b6ec854d3d392279c","QA-43.html":"9ea9c6f31aef740b9696971a0c78221c43196d4019db5ceeac4cd86dfd04463c","QA-44.html":"71c2fd4961a3b5520b25b6c8e520ce58b1b4b80ab28bcdeadfe8157697e986d1","QA-45.html":"c0d554cd306c45cc9bdc6236238530086e1b8e950c4a004f2f45a6901aad339b","QA-46.html":"615b0a6e71ef311c7e672ba6a4bb838c775b606fc288e96f92df60a0af942d85","QA-47.html":"14211ab85e09d44bb7bbbde30fcfc0d2aa473f8201320ba78ed4c70a0599e21b","QA-48.html":"070ce748cb0a7b71d1fddd5a56a1819668247ff8d6bfba5c8db08d81b2bd142b","QA-49.html":"4a5caa4f2e32fe55761bc5bd53efb97dfbaca1bfdb5e11a4b172bf7278d646bf","QA-50.html":"f290ddda7c61bca461654f85a6d97ecf7102b13dfbd4ded03dda1ac699734c99","QA-51.html":"7a122c3936bd4595f080e954679e4c05fc1cf6a7168f2f8a102b83772b9c1cb6","QA-52.html":"fa43092bd73d68353f669a8b74866ec4eddf68138cc5eabcd78666ba5d812bd8","QA-53.html":"f0b8d67c026fd1eb706da9bad0af99b3bc44882df4b50cbb251759e64ec2199b","QA-54.html":"2bde5cc6f1f2e1949f83df66f4e179dad67abfcb587e5949b2ed252ce01b6abc","QA-55.html":"6412cc70d9b24d9acb4431d444bdd624b3bbfd82d672ca0a2e6ad8257400d3c7","QA-56.html":"b5ee7a76b1c59478091175d5313588a7a600f10eaa854cfe28a65756c90d2e7f","QA-57.html":"ce73c28b7c8b378169ee590066d00655814012e0a0ee0299870767906a47bb6a","QA-58.html":"9381a8970233a7701be78a63be20eb29608fef737d1b5438f33b7e6aef8974ed","QA-59.html":"8473de873b331a70bb9aefe0e41c44722aafbf9d1e31aed7a160917684ebb302","QA-60.html":"90b598a7e33d9015406794791fb201b534de711c45f5a3b4fbd89d87508670f1","QA-61.html":"96852d112d011e272c16ccf86fcb72f03f4ed88089f8763ec24f4ce49abf1b1f","QA-62.html":"ca7654127e543df126f31bb3bd4b5608f3ff7baf9fb209e16ab22e075ef7e1e6","QA-63.html":"a03f3960437887d1f17e6d300d5a2dc170f102f93ce900600257d0c7b18b8f52","QA-64.html":"6f6214118d66000b38059bd27e8dc5e2bbbd33a0034d06ad2c4f4772378f86d0","QA-65.html":"f77c9df4dc00cd1438c5ca4817a3aa2b0d4f1b3fec1fa1a8ee9718270dc7aeb4","QA-66.html":"717ac0a4cdfdb6e05fdbba547f669104642cbd9be2827a568b1f550ad0793572","QA-67.html":"d26a257759df8af344e7117d1b97063c8e4a697283c8b45343d163bfe4cac3db","QA-68.html":"da8ca0ee3b1cf065d9e94f4d2f453e204b84a38bb4d10157f16ba33d3d9213f9","QA-69.html":"ee55e5e75c52e99db069a4f2417130d925d773346e4343f0ea3bece287804640","QA-70.html":"75eea6a71e21b6e73e3005fe33ddedc50462d39463e5c9e77292b18aed0fc4a4","QA-71.html":"91b36b82654c7d8e7833724d146eba8199433a8f0cce4ab91f2b59700bf139b8","QA-72.html":"cc327ba0d6d08d277a408a37bb62319e57f765a647507704ca6763ad6a19553f","QA-73.html":"cfaf1df9ca711fd2c0718592008c0b85a106f8f4820adcf529f1fec41e0fb023","QA-74.html":"e6b33d6e9366ac7031c2d763a91d0e52f99f563453aa26ef5cc483934c1b6534","QA-75.html":"12eae67b5c31403c168bab7d08fa84271055d575d5a11ba95011009ed76df1be","QA-76.html":"ba3097c01cfa89bc96c73d08b1df600ec7e28b7c554f27d3d4dc11f01db088b5","QA-77.html":"5b195f4eadb36b6d444670ed398e1fe5e45821e251cb091964a937fca98e21c6","QA-78.html":"dedcbd9ff66053573e96133deb89fd788c9ac1b2547585069609bb3c852e08b3","QA-79.html":"e5c1faa5467580f9db71e7c4999d1903f37ea3f72702ae6c701b265026ce3227","QA-80.html":"938fd348d0e134b6f542590faf3b8b49ad60835743c6cc6f9359662d52121bd4","QA-81.html":"bd06e527499db19c169098a223b3e2536552b0e4dafaaff28394cf425309df4b","QA-82.html":"2baf42ff83cf6f27fe80f3e8cde80c9771281cddcf34dd8aa6381b2f5e91f1c9","QA-83.html":"2225d8fae9ccbfb0d4a4891bd351a660dfcdf4247ce6ef76c1359839d08275fe","QA-84.html":"f289442f12f16b35fcd425bdabb1ecadaa3b2414e7185d5f0571fbec18532eca","QA-atlas.html":"6286345cec40e3485bb78aaa7a76375b41b78c979c452372eed4d7626775aa25","QA-films/QA-RU-HE/course.js":"b4f5971705a201956292bc34bdfbf37134e48b9a5fba58f274b99976317dc50e","QA-films/QA-RU-HE/index.html":"14752afc73d745a685cd3652a532514058125462d37d39893c131f174a787411","QA-films/QA-RU-HE/player.js":"c8a7d1894b643ac90ba57684b92c68ea98538a6ab0b720648d69878955c06d3d","QA-films/QA-RU-HE/three.js":"edd817657240f5cd08eab4819b708b0d2ff9889994ec3d07db2cd77d6f64a526","QA-visual-review.html":"18c2c6e27d319c43e3aac3b44808621af45e5d5c463d53615f380fb8828c2521","index.html":"dc453a0b230af07ecc1eaec36a8bac1b1f784d053ef54d3c3dfb790aac8f17c5","labs/qa61.js":"43aa7436d93add26f09f4b445a2aa65a58c5cc318813642f61b8e74f381b1ee7","labs/seat-17.html":"e580f516cf3432dda0c740da7fb526b58c31d96c92c5e2f3d8e9b8e51bb7103a","labs/storefront.html":"7b9b40e07ec36406c9d27476672dee1c85ce07ae27c39c6b47834a558e09042f","navigation/dictionary/inflate-fallback.js":"564880ef90015b4c30b7b4fdaa7d1e33394518d4178282a031c2035a5be3b5c6","navigation/he-dictionary-data.js":"770f9eaa395be8c19e9778a2736f453c03c99a88863304d854003f6dfa777339","navigation/he-dictionary-ui.js":"43d653584f87a5632aa553762bdb7460a877f06600615d73699b9d7e1a56e8ca","navigation/lessons.js":"d6ecf25105a49b187b227d4143faf0ff0653e7c10555f62191f217c7e4d5d415","navigation/swiss-controls.js":"78a86ac44d7694632c83b934bad63ea0ceaa7050c05d7ef71bace9682a621467","navigation/swiss-export.js":"c642b71dcbb4ee0e3e54fecef37c52a3e4b124ab4317f96967355fda4cde5bcc","navigation/ui-navigation.js":"9b4097c63051e37b738c08c2326af8089bfc042b3517358154e2276f41955da9"});

const virtualOrigin='https://qa.invalid';
const markJobs=new Map();
function safeLocal(value) {
  if(typeof value!=='string'||value.length>900||value.startsWith('/')||/[\x00-\x1f\\:\x7f]/.test(value))throw Error('Invalid path.');
  const name=value.normalize('NFC');
  if(name.split('/').some(p=>!p||p.startsWith('.')))throw Error('Internal path is forbidden.');
  return name;
}
function cleanPage(value) {
  const path=safeLocal(value);
  if(!/\.html?$/i.test(path))throw Error('Select an HTML file.');
  return path;
}
function localFrom(base,relative) {
  const url=new URL(relative,base);
  if(url.origin!==virtualOrigin||url.username||url.password)throw Error('Local files only.');
  return safeLocal(decodeURIComponent(url.pathname.slice(1)));
}
const normalized=s=>s.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
async function hashString(s) {
  const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf),n=>n.toString(16).padStart(2,'0')).join('');
}
function cleanAnnotations(items){
  if(!Array.isArray(items)||items.length>5000)throw Error('Invalid annotations.');
  const ids=new Set();
  return items.map(({id,start,quote,prefix,suffix,kind,note})=>{
    if(typeof id!=='string'||!/^[-a-f0-9]{36}$/i.test(id)||ids.has(id)||!Number.isSafeInteger(start)||start<0||
      typeof quote!=='string'||!quote.trim()||quote.length>65536||typeof prefix!=='string'||prefix.length>64||
      typeof suffix!=='string'||suffix.length>64)throw Error('Invalid anchor.');
    ids.add(id);
    const m={id,start,quote,prefix,suffix};
    const hasNote=typeof note==='string'&&note.trim()&&note.length<=8000;
    if(kind===undefined){if(note===undefined)return m;if(hasNote)return {...m,note};throw Error('Invalid comment.');}
    if(kind==='strike'){if(note===undefined)return {...m,kind};if(hasNote)return {...m,kind,note};throw Error('Invalid comment.');}
    if(kind==='comment'&&hasNote)return {...m,kind,note};
    throw Error('Invalid comment.');
  });
}
/* INK */
async function annotationStore(plugin,path) {
  const io=plugin.app.vault.adapter,key='/'+cleanPage(path);
  const folder=plugin.manifest.dir+'/highlights';
  const stem=await hashString(key), file=folder+'/'+stem;
  let seen;
  async function run(method,payload) {
    try{
      const state=inkState(key,stem,plugin.positions.device,cleanAnnotations);
      const exists=await io.exists(folder);
      if(exists){
        for(const entry of (await io.list(folder)).files.sort()){
          const name=entry.slice(folder.length+1);
          if(entry===folder+'/'+name && state.accepts(name))state.ingest(name,await io.read(entry));
        }
      }
      if(method==='save'){
        if(!seen)throw Error('Annotations not loaded yet.');
        const text=state.edit(seen,payload);
        if(new TextEncoder().encode(text).length>4194304)throw Error('Too much data.');
        if(!exists)await io.mkdir(folder);
        const target=folder+'/'+state.own;
        if(await io.exists(target)&&typeof io.process==='function')await io.process(target,()=>text);
        else await io.write(target,text);
      }else if(method!=='load')throw Error('Unknown action.');
      const marks=state.visible();
      if(method==='save'||marks.length)plugin.progress.record(path,'marks',marks,'viewer');
      seen=new Set(marks.map(m=>m.id));
      return {ok:true,marks};
    }catch{
      return {ok:false};
    }
  }
  return (method,payload)=>{
    const prev=markJobs.get(file)||Promise.resolve();
    const op=prev.then(()=>run(method,payload));
    markJobs.set(file,op);
    op.finally(()=>{if(markJobs.get(file)===op)markJobs.delete(file)});
    return op;
  };
}
async function pool(list,process,count=5) {
  let n=0;
  await Promise.all(Array.from({length:Math.min(list.length,count)},async()=>{
    while(n<list.length)await process(list[n++]);
  }));
}
function b64(bytes){
  let s='';const view=new Uint8Array(bytes);
  for(let i=0;i<view.length;i+=24576)s+=btoa(String.fromCharCode(...view.subarray(i,i+24576)));
  return s;
}
const mimeFor={svg:'image/svg+xml',png:'image/png',jpeg:'image/jpeg',jpg:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif'};
function mobileSource(plugin,path){
  const text=plugin.app.vault.adapter.read(path).then(normalized);
  return text;
}
async function librarySource(plugin,path) {
  if(!Object.hasOwn(signedCourse,path)&&!/^navigation\/[\w-]+\.css$/.test(path))return mobileSource(plugin,path);
  if(plugin.library.has(path))return plugin.library.get(path);
  const pending=mobileSource(plugin,path).then(async s=>{
    if(path.endsWith('.js')&&await hashString(s)!==signedCourse[path])throw Error('Modified script '+path);
    return s;
  });
  plugin.library.set(path,pending);
  try{return await pending}catch(e){plugin.library.delete(path);throw e}
}
function patchCourse(path,src,url) {
  const quote=JSON.stringify;
  const script=makeURL(virtualOrigin,path);
  if(path==='navigation/swiss-controls.js'){
    return src.replace('const embedded = window !== window.parent;', 'const embedded = false;')
      .replace('const here = new URL(location.href);','const here=new URL('+quote(url)+');');
  }
  if(path==='navigation/ui-navigation.js'){
    return src.replace('window.top !== window || ','')
      .replaceAll('document.currentScript.src',quote(script))
      .replaceAll('location.pathname',quote(new URL(url).pathname));
  }
  if(path==='navigation/he-dictionary-ui.js')return src.replace('if (window !== window.top)','if (false)');
  if(path==='navigation/he-dictionary-data.js'){
    return src.replace('document.currentScript.src',quote(script))
     .replace('function loadScript(name) {',"function loadScript(name) { if(name!=='inflate-fallback')return window.vhbDictionary(name);");
  }
  if(path==='QA-films/QA-RU-HE/player.js'){
    return src.replace('document.currentScript.src',quote(script))
      .replace('new URLSearchParams(location.search)','new URLSearchParams('+quote(new URL(url).search)+')')
      .replace('choose(location.hash.slice(1));\n}', 'choose('+quote(new URL(url).hash.slice(1))+');\n}')
      .replace('video.src=src;video.load();sync();icons();','window.vhbPlayTrack(video,n,autoplay,start);sync();icons();')
      .replace('if(autoplay)start();\n}', '\n}');
  }
  return src;
}
function newNonce(){
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
}
function injectCode(node,code,nonce){
  node.removeAttribute('src');node.removeAttribute('defer');node.removeAttribute('async');
  node.setAttribute('nonce',nonce);
  node.textContent=code.replace(/<\/script/gi,'<\\/script');
}
async function assemble(plugin,file,tail,token,scripts,alive){
  const path=cleanPage(file.path),url=makeURL(virtualOrigin,path,tail);
  const original=await plugin.app.vault.read(file);
  const raw=normalized(original);
  const digest=await hashString(original);
  const builtIn=Object.hasOwn(signedCourse,path)&&(raw===original?digest:await hashString(raw))===signedCourse[path];
  const trustKey='vhb-mobile-js-v1-'+await hashString(path);
  const verified=builtIn||plugin.app.loadLocalStorage?.(trustKey)===digest;
  const active=verified&&scripts;
  const nonce=newNonce(),read=plugin.app.vault.adapter;
  // Inert document. Never insert untrusted markup in the Obsidian window.
  const tree=document.implementation.createHTMLDocument('');
  tree.documentElement.innerHTML=raw.replace(/^\s*<!doctype[^>]*>/i,'');
  for(const el of tree.querySelectorAll('base,object,embed,iframe,meta[http-equiv],link:not([rel=stylesheet]),noscript'))el.remove();
  for(const el of tree.querySelectorAll('[srcset],[autofocus],[ping],[target]')){
    for(const a of ['srcset','autofocus','ping','target'])el.removeAttribute(a);
  }
  if(!verified){
    for(const el of tree.querySelectorAll('script,svg script,iframe,meta,form,video,audio,template'))el.remove();
    for(const el of tree.querySelectorAll('*')){
      for(const a of [...el.attributes])if(/^on|^srcdoc$|^nonce$/i.test(a.name))el.removeAttribute(a.name);
    }
  }
  const head=tree.head,body=tree.body;
  const css=[],defer=[],images=new Map();
  function want(src,base=url){
    if(!src||src.startsWith('#')||src.startsWith('data:'))return;
    try{
      const p=localFrom(base,src);
      if(!/\.(?:svg|png|jpg|jpeg|webp|avif|gif)$/i.test(p))return;
      if(!images.has(p))images.set(p,'');
      return p;
    }catch{}
  }
  for(const tag of tree.querySelectorAll('img')){
    const name=want(tag.getAttribute('src'));
    if(name){tag.dataset.vhbImg=name;tag.removeAttribute('src')}
    else if(!tag.getAttribute('src')?.startsWith('data:'))tag.removeAttribute('src');
  }
  const pattern=/url\(\s*['"]?([^"'()\s]+)['"]?\s*\)/g;
  const sheets=[...tree.querySelectorAll('link[rel=stylesheet],style')];
  await pool(sheets,async el=>{
    let style=el,base=url;
    if(el.tagName==='LINK'){
      let p;
      try{p=localFrom(url,el.getAttribute('href'))}catch{}
      if(!p||!p.endsWith('.css')){el.remove();return}
      base=makeURL(virtualOrigin,p);
      style=tree.createElement('style');
      if(el.id)style.id=el.id;
      style.textContent=await librarySource(plugin,p);
      el.replaceWith(style);
    }
    if(style.namespaceURI!=='http://www.w3.org/1999/xhtml')return;
    const text=style.textContent;
    const hits=new Map();
    for(const m of text.matchAll(pattern)){
      const p=want(m[1],base);
      if(p)hits.set(m[1],p);
    }
    if(hits.size||/<\/style/i.test(text))css.push({style,text,hits});
  });
  const executable=[];
  for(const el of tree.querySelectorAll('script')){
    if(['application/json','text/plain','application/ld+json'].includes(el.type))continue;
    if(!active){el.remove();continue}
    const src=el.getAttribute('src');
    if(src){
      let p;
      try { p=localFrom(url,src); } catch { el.remove(); continue; }
      if(!Object.hasOwn(signedCourse,p)||!p.endsWith('.js')){el.remove();continue}
      executable.push({el,p});
      if(el.defer)defer.push(el);
    }else{
      let code=el.textContent;
      if(path==='QA-17.html'&&code.includes('frame.src=\'labs/seat-17')){
        const seat=await mobileSource(plugin,'labs/seat-17.html');
        if(await hashString(seat)===signedCourse['labs/seat-17.html']){
          const seatDoc=seat.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*>/gi,'');
          code=code.replace(/frame\.src='labs\/seat-17[^;]*;/,()=> 'runs++;frame.srcdoc='+JSON.stringify(seatDoc)+';');
        }
      }
      injectCode(el,code,nonce);
    }
  }
  await pool(executable,async({el,p})=>injectCode(el,patchCourse(p,await librarySource(plugin,p),url),nonce),3);
  if(!alive())return;
  await pool([...images.keys()],async name=>{
    if(!alive())return;
    const mime=mimeFor[name.split('.').pop().toLowerCase()];
    try{
      const bytes=await read.readBinary(name);
      images.set(name,'data:'+mime+';base64,'+b64(bytes));
    }catch{}
  },6);
  if(!alive())return;
  for(const node of tree.querySelectorAll('img[data-vhb-img]')){
    const src=images.get(node.dataset.vhbImg);
    if(src)node.setAttribute('src',src);
  }
  for(const {style,text,hits} of css){
    style.textContent=text.replace(pattern,(all,k)=>hits.has(k)?'url("'+(images.get(hits.get(k))||'')+'")':all)
      .replace(/<\/style/gi,'<\\/style');
  }
  for(const el of defer)body.appendChild(el);
  const meta=tree.createElement('meta');
  meta.httpEquiv='Content-Security-Policy';
  meta.content="default-src 'none'; base-uri 'none'; script-src 'sha256-"+frameHash+"'"+(active?" 'nonce-"+nonce+"' 'wasm-unsafe-eval'":"")+"; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob: data:; connect-src blob: data:; worker-src blob:; frame-src 'self' about:; form-action 'none'; object-src 'none'";
  const scrollPos=await plugin.getScrollPosition(file.path);
  const opts={token,url,state:active?Object.fromEntries(plugin.state):{},scrollPos};
  // Only serialized data varies. The CSP hash pins the viewer code at build time.
  const viewer=frameTemplate.replace('OPTIONS',()=>encodeURIComponent(JSON.stringify(opts)));
  head.prepend(meta);
  const mobileStyle=tree.createElement('style');
  mobileStyle.textContent='body, main, p, li, .bi, [lang] { -webkit-user-select:text; user-select:text } button, input, select, .clickable-icon { touch-action:manipulation }';
  head.append(mobileStyle);
  const documentHTML='<!doctype html>'+tree.documentElement.outerHTML.replace(meta.outerHTML,match=>match+viewer);
  return {documentHTML,active,verified,builtIn,trustKey,digest,path,images:new Set(images.keys()),url};
}
async function mobileDictionary(plugin,name){
  if(typeof name!=='string'||!/^(?:catalog|(?:heads|forms|articles)-\d{4})$/.test(name))throw Error();
  const raw=(await mobileSource(plugin,'navigation/dictionary/'+name+'.js')).trim();
  const prefix='window.QAHebrewDictionary.register(';
  if(!raw.startsWith(prefix)||!raw.endsWith(');')||raw.length>3000000)throw Error();
  const values=JSON.parse('['+raw.slice(prefix.length,-2)+']');
  if(values.length!==2||values[0]!==name)throw Error();
  return values[1];
}
class MobileView extends FileView{
  constructor(leaf,plugin){
    super(leaf);
    this.plugin=plugin;
    this.tail='';
    this.serial=0;
    this.revealId=0;
    this.scripts=true;
    this.history=[];this.at=-1;
  }
  getViewType(){return TYPE}
  getIcon(){return 'file-code-2'}
  getDisplayText(){return this.file?.name||'HTML'}
  canAcceptExtension(ext){return /^html?$/i.test(ext)}
  getState(){return {...super.getState(),tail:this.tail}}
  async setState(state,result){
    this.nextTail=typeof state?.tail==='string'?state.tail:'';
    if(this.file&&state.file===this.file.path&&this.tail!==this.nextTail)this.load(this.file,this.nextTail);
    await super.setState(state,result);this.nextTail='';
  }
  async onOpen(){
    this.plugin.views.add(this);
    this.contentEl.empty();
    this.contentEl.addClass('vhb-view','vhb-mobile');
    this.bar=this.contentEl.createDiv('vhb-bar');
    const button=(title,icon,fn)=>{
      const b=this.bar.createEl('button',{cls:'clickable-icon',attr:{type:'button','aria-label':title,title}});
      if(icon)setIcon(b,icon);
      b.addEventListener('click',fn);return b;
    };
    this.back=button('Back','arrow-left',()=>this.go(-1));
    this.forward=button('Forward','arrow-right',()=>this.go(1));
    button('Reload page and annotations','refresh-cw',()=>this.render());
    this.name=this.bar.createEl('bdi',{cls:'vhb-path',attr:{dir:'auto'}});
    this.js=button('JavaScript',null,()=>this.toggleScripts());
    this.js.addClass('vhb-js');
    this.lessonEditor = new LessonEditor(this);
    this.js.disabled=true;
    this.msg=this.contentEl.createDiv({cls:'vhb-message',attr:{role:'status'}});
    this.report('Open an HTML file from the file list.');
  }
  report(s='',error=false){
    this.msg.setText(s);this.msg.toggleClass('is-error',error);this.msg.hidden=!s;
  }
  async onLoadFile(file){this.load(file,this.nextTail||'',!!this.stepping)}
  async onUnloadFile(){this.lessonEditor?.interrupt()}
  async onClose(){this.plugin.views.delete(this);this.disposeFrame()}
  disposeFrame(){
    this.lessonEditor?.interrupt();
    this.setDiagram(false);
    clearTimeout(this.revealTimer);
    this.revealId++;
    this.serial++;
    this.scriptPage=null;
    clearTimeout(this.timeout);
    this.unwatch?.();this.unwatch=null;
    this.port?.close();this.port=null;
    this.frame?.remove();this.frame=null;
  }
  setDiagram(open){
    this.diagramOpen=open;
    if(this.back)this.back.disabled=!open&&this.at<=0;
    this.syncDiagramBack();
  }
  syncDiagramBack(){
    // Android back (button or gesture) is dispatched to Obsidian's top modal.
    // The iframe owns the visible dialog. Only register its back action here.
    if(!this.diagramOpen||this.app.workspace.activeLeaf!==this.leaf){
      const previous=this.diagramBack;
      this.diagramBack=null;
      previous?.close();
      return;
    }
    if(this.diagramBack)return;
    const back=this.diagramBack=new Modal(this.app);
    back.canAnimate=()=>false;
    back.hasInitialInputFocus=false;
    back.shouldRestoreSelection=false;
    back.containerEl.style.setProperty('display','none','important');
    back.onClose=()=>{
      if(this.diagramBack!==back)return;
      this.diagramBack=null;
      this.port?.postMessage({kind:'closeDiagram'});
    };
    back.open();
  }
  go(n){
    if(n<0&&this.diagramOpen){
      this.port?.postMessage({kind:'closeDiagram'});
      return;
    }
    const state=this.history[this.at+n];
    if(!state)return;
    this.at+=n;this.navigate(state.file,state.tail,true);
  }
  async navigate(file,tail,back=false){
    if(this.file?.path===file.path||!this.leaf.setViewState)return this.load(file,tail,back);
    this.stepping=back;
    try{
      await this.leaf.setViewState({type:TYPE,active:true,state:{file:file.path,tail}});
    }catch{
      this.load(file,tail,back);
    }finally{this.stepping=false}
  }
  load(file,tail,back=false){
    if(!back){
      this.history.splice(this.at+1);
      this.history.push({file,tail});
      if(this.history.length>80)this.history.shift();
      this.at=this.history.length-1;
    }
    this.file=file;this.tail=tail;
    this.leaf.updateHeader?.();this.app.workspace.requestSaveLayout?.();
    this.render();
  }
  refresh(){this.port?.postMessage({kind:'refresh'})}
  reveal(id){
    if(id!==this.revealId)return;
    clearTimeout(this.revealTimer);
    this.frame?.classList.remove('vhb-restoring');
  }
  async restoreScroll(initial=false){
    const {frame,port,file}=this;
    if(!file||!frame||!port||this.lessonEditor?.session)return;
    const revealId=++this.revealId;
    frame.classList.add('vhb-restoring');
    clearTimeout(this.revealTimer);
    this.revealTimer=setTimeout(()=>this.reveal(revealId),800);
    const hash=this.tail.includes('#');
    const scrollPos=initial||hash?null:await this.plugin.getScrollPosition(file.path);
    // Let all active-leaf listeners finish before measuring the toolbar.
    await Promise.resolve();
    if(revealId!==this.revealId||frame!==this.frame)return;
    frame.dispatchEvent(new CustomEvent('vhb-viewport-scroll',{detail:{y:0,start:true}}));
    const resume=this.lessonReturn;
    this.lessonReturn=null;
    port.postMessage({kind:'restoreScroll',scrollPos,hash,revealId,
      lesson:resume?.file===file?resume.pos:null,active:this.scriptPage?.active===true});
  }
  toggleScripts(){
    const page=this.scriptPage;
    if(!page||!this.file||this.plugin.prompt||!this.plugin.alive)return;
    if(page.builtIn){
      this.scripts=!this.scripts;
      return this.render();
    }
    if(page.verified&&page.active){
      // Stop all frames with this permission, even if device storage fails.
      for(const view of this.plugin.views){
        if(view.scriptPage?.trustKey===page.trustKey&&!view.scriptPage.builtIn){
          view.scripts=false;
          view.render();
        }
      }
      try{this.app.saveLocalStorage(page.trustKey,null)}
      catch{new Notice('JavaScript stopped. Could not clear saved permission.')}
      return;
    }
    if(page.verified){
      this.scripts=true;
      return this.render();
    }
    const file=this.file;
    const current=()=>this.plugin.alive&&this.scriptPage===page&&this.file===file&&
      file.path.normalize('NFC')===page.path;
    this.plugin.prompt=new Consent(this.app,'Allow JavaScript for this file?',[
      page.path,
      'Only allow files you trust. Scripts can read and change lesson progress and interact with this page. External scripts remain restricted.',
      'This permission applies only to this version on this device. Tap JS on to revoke it.'
    ],'Trust this version',async()=>{
      if(!current())return;
      try{
        const digest=await hashString(await this.app.vault.read(file));
        if(!current())return;
        if(digest!==page.digest){
          new Notice('File changed. Review the new version first.');
          return this.render();
        }
        this.app.saveLocalStorage(page.trustKey,digest);
        if(this.app.loadLocalStorage(page.trustKey)!==digest)throw Error();
        this.scripts=true;
        return this.render();
      }catch{new Notice('Could not verify or remember this file. JavaScript remains off.')}
    },()=>this.plugin.prompt=null);
    this.plugin.prompt.open();
  }
  async render(){
    this.disposeFrame();
    this.js.disabled=true;
    const file=this.file;
    if(!file||!this.plugin.alive)return;
    const seq=this.serial,alive=()=>this.serial===seq&&this.plugin.alive;
    this.back.disabled=this.at<=0;this.forward.disabled=this.at+1>=this.history.length;
    this.name.setText(file.name);
    this.report('Opening '+file.name+'…');
    try{
      const token=newNonce();
      const [page,store]=await Promise.all([assemble(this.plugin,file,this.tail,token,this.scripts,alive),annotationStore(this.plugin,file.path)]);
      if(!alive())return;
      if(file.path.normalize('NFC')!==page.path)return this.render();
      // A different open tab may have revoked this grant while assets loaded.
      if(page.active&&!page.builtIn&&this.app.loadLocalStorage(page.trustKey)!==page.digest)
        return this.render();
      const doc=this.contentEl.ownerDocument,win=doc.defaultView;
      this.js.setText(page.active?'JS on':'JS off');
      this.scriptPage=page;
      this.js.disabled=false;
      this.js.title=page.builtIn?'Toggle JavaScript':page.active?'Revoke JavaScript permission':page.verified?'Enable approved JavaScript':'Review and allow JavaScript';
      this.js.setAttribute('aria-label',this.js.title);
      this.js.toggleClass('is-trusted',page.active);
      const frame=doc.createElement('iframe');
      this.frame=frame;
      frame.className='vhb-page vhb-restoring';frame.title=file.name;
      frame.setAttribute('sandbox','allow-scripts allow-downloads');
      frame.referrerPolicy='no-referrer';
      const connect=e=>{
        if(!alive()||e.source!==frame.contentWindow||e.origin!=='null'||e.data?.vhbToken!==token||!e.ports?.[0])return;
        this.unwatch?.();
        const port=this.port=e.ports[0];
        port.onmessage=async({data})=>{
          if(!alive())return;
          if(data?.kind==='htmlSnapshot'){this.lessonEditor.receiveTree?.(data.tree);return;}
          if(data?.kind==='lessonPosition'){this.lessonEditor.receivePosition?.(data.pos);return;}
          if(data?.kind==='editCard'){this.lessonEditor.openCard(data.card,data.top);return;}
          if(data?.kind==='diagram'&&page.active){this.setDiagram(data.open===true);return;}
          if(data?.kind==='restored'){this.reveal(data.revealId);return;}
          if(data?.kind==='viewportScroll'){
            if(Number.isFinite(data.y)&&data.y>=0)
              frame.dispatchEvent(new win.CustomEvent('vhb-viewport-scroll',{detail:{y:data.y,start:data.start===true}}));
            return;
          }
          if(!Number.isSafeInteger(data?.id))return;
          const {id,method,arg}=data;
          try{
            let result;
            if(method==='load'||method==='save')result=await store(method,arg);
            else if(method==='concept')result=await renderConcept(this,arg,alive,page);
            else if(method==='ready'){
              signalConcept(this);
              clearTimeout(this.timeout);this.report('');
              this.restoreScroll(true);
            }
            else if(method==='image'&&page.images.has(arg))this.image(arg);
            else if(method==='visit')this.visit(arg,page.url);
            else if(method==='scroll'&&arg&&typeof arg==='object'&&typeof arg.y==='number'&&Number.isFinite(arg.y)&&arg.y>=0)this.plugin.saveScrollPosition(file.path,arg);
            else if(page.active&&method==='state')this.plugin.saveMobileState(arg);
            else if(page.active&&method==='dictionary')result=await mobileDictionary(this.plugin,arg);
            else if(page.active&&method==='track'&&/^(?:0[1-9]|[1-7]\d|8[0-4])$/.test(arg))
              result=await this.app.vault.adapter.readBinary('QA-films/QA-RU-HE/audio/QA-'+arg+'.m4a');
            else if(page.active&&method==='download')this.confirmDownload(arg);
            else throw Error();
            if(alive())port.postMessage({id,ok:true,result},result instanceof ArrayBuffer?[result]:[]);
          }catch{if(alive())port.postMessage({id,ok:false})}
        };
      };
      win.addEventListener('message',connect);
      this.unwatch=()=>win.removeEventListener('message',connect);
      this.timeout=setTimeout(()=>{if(alive())this.report('Page did not respond. Tap Reload.',true)},25000);
      frame.srcdoc=page.documentHTML;
      this.contentEl.appendChild(frame);
    }catch(error){
      if(alive())this.report('Failed to open '+file.name+'. '+String(error.message||error).slice(0,155),true);
    }
  }
  confirmDownload({name,buf}){
    if(this.plugin.prompt||!(buf instanceof ArrayBuffer)||buf.byteLength>12000000||typeof name!=='string'||!name||
      name.length>160||/[\\/:\x00-\x1F]/.test(name)||name.startsWith('.')||!/[.](html?|json|md|txt|csv|py|sql|log|js|har|ya?ml|png|svg|zip)$/i.test(name))return;
    this.confirm('Save file?','Exports/'+name,'Save',async()=>{
      const vault=this.app.vault,folder='Exports';
      if(!vault.getAbstractFileByPath(folder))await vault.createFolder(folder);
      const file=folder+'/'+name;
      if(await vault.adapter.exists(file))return new Notice('A file with this name already exists.');
      await vault.createBinary(file,buf);
      new Notice('Saved to '+file);
    });
  }
  confirm(title,detail,button,action){
    if(this.plugin.prompt)return;
    this.plugin.prompt=new Consent(this.app,title,[detail],button,()=>{
      if(this.plugin.alive)Promise.resolve().then(action).catch(()=>new Notice('Action failed.'));
    },()=>this.plugin.prompt=null);
    this.plugin.prompt.open();
  }
  visit(raw,base){
    if(typeof raw!=='string'||raw.length>3500)return;
    const url=new URL(raw,base);
    if(!/^https?:$/.test(url.protocol)||url.username||url.password)return;
    if(url.origin!==virtualOrigin){
      this.confirm('Open in browser?',url.href,'Open',()=>window.open(url.href,'_blank','noopener,noreferrer'));return;
    }
    const name=localFrom(base,url.href);
    const f=this.app.vault.getAbstractFileByPath(name);
    if(!f)return new Notice('File not found in vault: '+name);
    if(html(f))this.navigate(f,url.search+url.hash);
    else if(mimeFor[f.extension?.toLowerCase()])this.image(name);
    else if(f.extension==='pdf'||f.extension==='md')this.app.workspace.getLeaf('tab').openFile(f);
    else if(name.startsWith('labs/'))this.app.vault.readBinary(f).then(buf=>this.confirmDownload({name:f.name,buf}));
  }
  image(name){
    const file=this.app.vault.getAbstractFileByPath(name);
    if(!file||this.plugin.prompt)return;
    const preview=this.plugin.prompt=new ImagePreview(this.app,file,()=>this.plugin.prompt=null);
    preview.open();
  }
}
function setupMobile(plugin){
  plugin.library=new Map();
  const app=plugin.app;
  const key='vault-html-browser-qa-v1';
  const valid=k=>typeof k==='string'&&/^qa[.][\w.-]{1,130}$/i.test(k);
  const state=app.loadLocalStorage(key)||{};
  plugin.state=new Map(Object.entries(state).filter(([k,v])=>valid(k)&&typeof v==='string'));
  for(const [k,v] of plugin.state)plugin.progress.answers(k,v,'mobile');
  plugin.saveMobileState=([k,v])=>{
    if(!valid(k)||!(v===null||typeof v==='string'&&v.length<=2000000))return;
    if(v===null)plugin.state.delete(k);else plugin.state.set(k,v);
    plugin.progress.answers(k,v,'mobile');
    if(!plugin.pending)plugin.pending=setTimeout(()=>plugin.flushState(),160);
  };
  plugin.flushState=()=>{
    clearTimeout(plugin.pending);plugin.pending=0;
    try{app.saveLocalStorage(key,Object.fromEntries(plugin.state))}
    catch{new Notice('Failed to save state on this device.')}
  };
  plugin.registerView(TYPE,leaf=>new MobileView(leaf,plugin));
  try{plugin.registerExtensions(['html','htm'],TYPE)}
  catch{new Notice('Another plugin already handles HTML. Use the file context menu.')}
  const open=file=>app.workspace.getLeaf('tab').setViewState({type:TYPE,state:{file:file.path},active:true});
  plugin.registerEvent(app.workspace.on('file-menu',(menu,file)=>{
    if(html(file))menu.addItem(item=>item.setTitle('Open in Vault HTML Browser').setIcon('file-code-2').onClick(()=>open(file)));
  }));
  plugin.addCommand({id:'open-qa-index',name:'Open HTML index',callback:()=>{
    const file=app.vault.getAbstractFileByPath('index.html');
    if(html(file))open(file);else new Notice('No index.html in vault root');
  }});
  const refresh=()=>{for(const v of plugin.views)v.refresh()};
  plugin.registerEvent(app.workspace.on('active-leaf-change',leaf=>{
    for(const v of plugin.views)if(v instanceof MobileView)v.syncDiagramBack();
    if(leaf?.view instanceof MobileView)leaf.view.restoreScroll();
  }));
  plugin.registerDomEvent(document,'visibilitychange',()=>{if(document.hidden){plugin.flushState();plugin.flushScrollPositions();}else refresh()});
  plugin.registerDomEvent(window,'focus',refresh);
  plugin.registerInterval(window.setInterval(()=>{if(!document.hidden)refresh()},5000));
}
function closeMobile(plugin){
  plugin.prompt?.close();
  for(const v of plugin.views)v.disposeFrame();
  if(plugin.pending)plugin.flushState();
  plugin.library?.clear();
  plugin.app.workspace.detachLeavesOfType(TYPE);
}

const frameTemplate = null /* FRAME_TEMPLATE */;
const frameHash = null /* FRAME_HASH */;

const embeddedModules = Object.freeze(null /* DESKTOP_MODULES */);
// File contents go through the vault adapter. Electron still needs native paths,
// link checks and atomic replacement of a previously installed helper on macOS.
async function ensureEmbeddedModules(vault, folder) {
  const io = vault.adapter;
  const parent = vault.configDir + '/plugins';
  if (!folder || path.posix.dirname(folder) !== parent ||
      folder.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\\')))
    throw Error('Invalid plugin directory');
  const dir = io.getFullPath(folder);
  if (!(await fs.promises.lstat(dir)).isDirectory()) throw Error('Invalid plugin directory');

  const regular = async file => {
    try {
      const stat = await fs.promises.lstat(io.getFullPath(file));
      if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid helper file');
      return stat;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  };
  const matches = async (file, bytes) => {
    const stat = await regular(file);
    if (stat?.size !== bytes.length) return false;
    const stored = new Uint8Array(await io.readBinary(file));
    return stored.length === bytes.length && bytes.every((value, i) => stored[i] === value);
  };

  for (const [name, content] of Object.entries(embeddedModules)) {
    if (!/^[a-z0-9-]+[.]cjs$/.test(name)) throw Error('Invalid helper name');
    const target = folder + '/' + name;
    const bytes = new TextEncoder().encode(content);
    if (await matches(target, bytes)) continue;
    const stage = target + '.' + crypto.randomUUID() + '.tmp';
    if (await regular(stage)) throw Error('Helper staging file already exists');
    try {
      await io.writeBinary(stage, bytes.buffer);
      if (!await matches(stage, bytes)) throw Error('Incomplete helper write');
      await fs.promises.rename(io.getFullPath(stage), io.getFullPath(target));
    } catch (err) {
      try { await io.remove(stage); } catch {}
      throw err;
    }
  }
  return dir;
}

module.exports=VaultBrowser;
