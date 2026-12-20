'use strict';

// One writer per installation. Obsidian's vault-local storage is not a synced file.
class DeviceState {
  constructor(plugin, field, defaults = {}) {
    this.app = plugin.app;
    this.io = this.app.vault.adapter;
    this.dir = plugin.manifest.dir || this.app.vault.configDir + '/plugins/' + plugin.manifest.id;
    this.key = plugin.manifest.id + '.device-state.v1';
    this.field = field;
    this.defaults = defaults;
    this.files = Object.create(null);
    this.settings = { ...defaults };
    this.best = new Map();
    this.own = new Map();
    this.queue = Promise.resolve();
    const cache = this.app.loadLocalStorage(this.key);
    this.device = /^[a-f0-9]{32}$/.test(cache?.id) ? cache.id :
      Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    this.output = this.dir + '/state-' + this.device + '.json';
    if (cache?.id === this.device && Array.isArray(cache.rows))
      for (const row of cache.rows) this.merge(row, true);
    this.cache();
  }

  cache() {
    // Keep unsent local edits across mobile suspension. Never overwrite a shared
    // fallback file if this device cannot persist its identity.
    try {
      this.app.saveLocalStorage(this.key, { id: this.device, rows: [...this.own.values()] });
    } catch (error) { this.warn(error); }
  }

  warn(error) {
    console.warn(this.field, error);
    if (!this.warned) {
      this.warned = true;
      new Notice('Could not sync reading state. Existing files have been kept.');
    }
  }

  valid(row) {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [key, at, value] = row;
    if (typeof key !== 'string' || !Number.isSafeInteger(at) || at < 0) return false;
    if (key === 'last') return typeof value === 'string';
    if (key.startsWith('s:')) {
      const name = key.slice(2);
      return Object.hasOwn(this.defaults, name) && typeof value === typeof this.defaults[name];
    }
    if (!key.startsWith('f:') || !key.slice(2) || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    return this.field === 'scrollPositions' ? Number.isFinite(value.y) :
      ['source', 'preview'].includes(value.mode);
  }

  merge(row, local) {
    if (!this.valid(row)) return;
    const [key, at, value] = row;
    // A deterministic tie-break also works for old conflict files with equal clocks.
    const wins = old => !old || at > old[1] ||
      (at === old[1] && JSON.stringify(value) > JSON.stringify(old[2]));
    if (local && wins(this.own.get(key))) this.own.set(key, row);
    if (!wins(this.best.get(key))) return;
    this.best.set(key, row);
    if (key === 'last') this.last = value;
    else if (key.startsWith('s:')) this.settings[key.slice(2)] = value;
    else {
      const pos = { ...value, at };
      if (this.field === 'scrollPositions') {
        pos.y = Math.max(0, Math.round(value.y));
        pos.ratio = Number.isFinite(value.ratio) ? Math.min(1, Math.max(0, value.ratio)) : 0;
        pos.vw = Number.isFinite(value.vw) ? Math.round(value.vw) : 0;
      }
      this.files[key.slice(2)] = pos;
    }
  }

  edit(key, value) {
    const at = Math.max(Date.now(), (this.best.get(key)?.[1] || 0) + 1);
    this.merge([key, at, value], true);
    this.cache();
    return at;
  }

  legacy(data, modified) {
    for (const [path, pos] of Object.entries(data[this.field] || {})) {
      this.merge(['f:' + path, pos?.at ?? 0, pos], true);
    }
    if (this.field !== 'savedFiles') return;
    // Pre-migration settings and last-tab paths had no individual timestamps.
    for (const k of Object.keys(this.defaults)) {
      if (Object.hasOwn(data, k)) this.merge(['s:' + k, modified, data[k]], true);
    }
    if (data.lastFilePath) this.merge(['last', modified, data.lastFilePath], true);
  }

  sync(write = false) {
    this.queue = this.queue.then(async () => {
      const { files } = await this.io.list(this.dir);
      let previous = null, writable = true;
      for (const path of files) {
        const name = path.split('/').pop();
        const match = /^(data|state-([a-f0-9]{32}))(?:[.]sync-conflict-[\w-]+)?[.]json$/.exec(name);
        if (!match) continue;
        try {
          const raw = await this.io.read(path);
          const data = JSON.parse(raw);
          if (match[1] === 'data') {
            const stat = await this.io.stat(path);
            this.legacy(data, Math.floor(stat?.mtime || 0));
          } else {
            if (data.version !== 1 || data.id !== match[2] || !Array.isArray(data.rows) ||
                !data.rows.every(row => this.valid(row))) throw Error('Invalid device state');
            for (const row of data.rows) this.merge(row, data.id === this.device);
            if (path === this.output) previous = raw;
          }
        } catch (error) {
          if (path === this.output) writable = false;
          this.warn(error);
        }
      }
      if (!write || !writable || !this.own.size) return;
      const rows = [...this.own.values()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
      const next = JSON.stringify({ version: 1, id: this.device, rows });
      this.cache();
      if (next === previous) return;
      if (previous === null && await this.io.exists(this.output)) return;
      await this.io.write(this.output, next);
    }).catch(error => this.warn(error));
    return this.queue;
  }
}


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
  constructor(app, title, details, action, accept, done = () => {}) {
    super(app);
    this.titleEl.setText(title);
    for (const line of details) this.contentEl.createEl('p', { text: line, cls: 'vhb-info' });
    this.done = done;
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText('Cancel').onClick(() => this.close()))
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
  constructor(app, file, done) {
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
    if(mobile){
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
    this.message = this.contentEl.createDiv({ cls: 'vhb-message', attr: { role: 'status' } });
    this.mount();
  }
  async onLoadFile(file) {
    this.tail = this.nextTail || '';
    this.file = file;
    this.goFile();
  }
  async onUnloadFile() {
    this.captureDesktopScroll();
  }
  async onClose() {
    this.captureDesktopScroll();
    this.plugin.views.delete(this);
    this.removeGuest();
  }
  removeGuest() {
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
    if (!w || !this.ready || !filePath || this.restoringScroll) return;
    if(this.plugin.trusted&&/^QA-\d{2,4}\.html$/.test(filePath)){
      const prefix='qa.lesson'+filePath.slice(3,-5)+'.v';
      w.executeJavaScript('Object.keys(localStorage).filter(k=>k.startsWith('+JSON.stringify(prefix)+')).map(k=>[k,localStorage.getItem(k)])')
        .then(rows=>{
          if(w!==this.guest||this.file?.path!==filePath)return;
          for(const [k,v] of rows)if(k.startsWith(prefix))this.plugin.progress.answers(k,v,'desktop');
        }).catch(()=>{});
    }
    w.executeJavaScript(
      '(()=>{const y=Math.round(window.scrollY||document.documentElement.scrollTop||0);const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);return {y,ratio:max>0?Math.min(1,Math.max(0,y/max)):0,vw:Math.round(window.innerWidth||0)}})()',
    )
      .then((pos) => {
        if (pos && typeof pos.y === 'number' && this.file?.path === filePath) {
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
  async restoreDesktopScroll() {
    const w = this.guest;
    const filePath = this.file?.path;
    if (!w || !this.ready || !filePath || (this.tail && this.tail.includes('#'))) return;
    const saved = await this.plugin.getScrollPosition(filePath);
    if (!saved || (saved.y <= 0 && saved.ratio <= 0) || w !== this.guest || this.file?.path !== filePath) return;
    this.restoringScroll = true;
    const applyCode =
      '(()=>{const s=' +
      JSON.stringify({ y: saved.y, ratio: saved.ratio, vw: saved.vw }) +
      ';const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);const target=(s.vw&&Math.abs((window.innerWidth||0)-s.vw)<120)?s.y:Math.round((s.ratio||0)*max);if(target>0)window.scrollTo(0,target);})()';
    w.executeJavaScript(applyCode).catch(() => {});
    setTimeout(() => {
      if (w === this.guest && this.file?.path === filePath) {
        w.executeJavaScript(applyCode).catch(() => {});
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
    w.className = 'vhb-page';
    w.setAttribute('partition', session.partition);
    // Forward target=_blank requests to our deny-only main process handler.
    // Bind that handler on about:blank, before the first page can run.
    w.setAttribute('allowpopups', '');
    w.setAttribute(
      'webpreferences',
      'sandbox=yes,contextIsolation=yes,webSecurity=yes,nodeIntegration=no,disableDialogs=yes,javascript=' +
        (trusted ? 'yes' : 'no'),
    );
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

class VaultBrowser extends Plugin {
  async onload() {
    this.views = new Set();
    this.alive = true;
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
    const dir = path.resolve(this.root, this.manifest.dir);
    ensureEmbeddedModules(dir);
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
// Immutable mark IDs. Each installation writes only its own additions and
// explicit deletions. Absence from a partial Syncthing snapshot is not deletion.
function inkState(key, stem, device, validate) {
  if (!/^[a-f0-9]{32}$/.test(device)) throw Error('Invalid device');
  const own = stem+'-'+device+'.json';
  const legacy = stem+'.json';
  const accepts = name => name===legacy ||
    (name.startsWith(stem) && /^-[a-f0-9]{32}\.json$/.test(name.slice(stem.length)));
  const rows = new Map(), removed = new Set();
  let local = [], deleted = new Set();
  function ingest(name, text) {
    if (!accepts(name) || text.length>4194304) throw Error('Invalid file');
    const data = JSON.parse(text);
    if (data.path!==key || data.version!==(name===legacy?1:2)) throw Error('Unexpected format');
    const items = validate(data.marks);
    if (name!==legacy) {
      if (!Array.isArray(data.removed)) throw Error('Invalid deletions');
      for (const id of data.removed) {
        if (typeof id!=='string'||!/^[-a-f0-9]{36}$/i.test(id)) throw Error('Invalid ID');
        removed.add(id);
      }
      if (name===own) { local=items; deleted=new Set(data.removed); }
    }
    for (const m of items) {
      if (rows.has(m.id) && JSON.stringify(rows.get(m.id))!==JSON.stringify(m))
        throw Error('Conflicting mark ID');
      rows.set(m.id,m);
    }
  }
  function visible() { return validate([...rows.values()].filter(m=>!removed.has(m.id))); }
  function edit(seen, payload) {
    const next=validate(payload), keep=new Set(next.map(m=>m.id));
    for (const id of seen) if (!keep.has(id)) { deleted.add(id); removed.add(id); }
    for (const m of next) if (!seen.has(m.id)) {
      if (rows.has(m.id)||removed.has(m.id)) throw Error('Duplicate ID');
      rows.set(m.id,m);
      local.push(m);
    }
    visible();
    return JSON.stringify({version:2,path:key,marks:local.filter(m=>!removed.has(m.id)),removed:[...deleted]});
  }
  return {own,accepts,ingest,visible,edit};
}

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
    this.js.disabled=true;
    this.js.addClass('vhb-js');
    this.msg=this.contentEl.createDiv({cls:'vhb-message',attr:{role:'status'}});
    this.report('Open an HTML file from the file list.');
  }
  report(s='',error=false){
    this.msg.setText(s);this.msg.toggleClass('is-error',error);this.msg.hidden=!s;
  }
  async onLoadFile(file){this.load(file,this.nextTail||'',!!this.stepping)}
  async onUnloadFile(){}
  async onClose(){this.plugin.views.delete(this);this.disposeFrame()}
  disposeFrame(){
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
    if(!file||!frame||!port)return;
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
    port.postMessage({kind:'restoreScroll',scrollPos,hash,revealId});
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
            else if(method==='ready'){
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

const frameTemplate = "<script data-options=\"OPTIONS\">(function startFrame(installInk, opts) {\n  'use strict';\n  document.currentScript.remove();\n  const channel=new MessageChannel(), port=channel.port1;\n  parent.postMessage({vhbToken:opts.token},'*',[channel.port2]);\n  let seq=0,refresh,lastSavedPos=opts.scrollPos||null,suppressSaveUntil=0,wasCollapsed=false;\n  function restoreTo(s,allowCancel){\n    if(!s||!(s.y>0||s.ratio>0))return;\n    let manual=false;\n    suppressSaveUntil=Date.now()+650;\n    if(allowCancel){\n      const stop=()=>{manual=true;suppressSaveUntil=0;};\n      for(const ev of ['touchstart','wheel','pointerdown','keydown'])window.addEventListener(ev,stop,{passive:true,once:true});\n    }\n    const apply=()=>{\n      if(manual||(window.innerHeight||0)<50)return;\n      const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);\n      if(max<=0)return;\n      const target=(s.vw&&Math.abs((window.innerWidth||0)-s.vw)<120)?s.y:Math.round((s.ratio||0)*max);\n      if(target>0)window.scrollTo({top:target,behavior:'instant'});\n    };\n    apply();\n    requestAnimationFrame(apply);\n    setTimeout(apply,80);\n    setTimeout(apply,200);\n  }\n  const diagram=()=>document.querySelector('dialog#qdeck[open],dialog.qz-zoom[open]');\n  let insetStyle,basePadding;\n  const replies=new Map();\n  function request(method,arg) {\n    return new Promise((resolve,reject)=>{\n      const id=++seq;\n      replies.set(id,{resolve,reject});\n      port.postMessage({id,method,arg});\n    });\n  }\n  port.onmessage=e=>{\n    const {id,ok,result,kind}=e.data||{};\n    if(kind==='refresh'){refresh?.();return}\n    if(kind==='closeDiagram'){diagram()?.close();return;}\n    if(kind==='viewportInset'){\n      const root=document.documentElement;\n      if(!insetStyle){\n        insetStyle=document.createElement('style');\n        basePadding=parseFloat(getComputedStyle(root).paddingTop)||0;\n      }\n      const top=e.data.top;\n      if(!top){insetStyle.remove();return;}\n      // Fixed diagram dialogs ignore the document padding. Keep their close buttons below both host bars.\n      const gap=top+6;\n      insetStyle.textContent='html{overflow-anchor:none!important;padding-top:'+(basePadding+top)+'px!important}'+\n        'html body dialog:is(#qdeck,.qz-zoom){box-sizing:border-box;top:'+gap+'px!important;bottom:6px!important;max-height:calc(100vh - '+(gap+6)+'px)!important;max-height:calc(100dvh - '+(gap+6)+'px)!important}'+\n        '#qdeck .qvnav{flex-wrap:wrap}#qdeck .qvnav button:last-child{flex-shrink:0}';\n      document.head.append(insetStyle);\n      return;\n    }\n    if(kind==='restoreScroll'){\n      const {scrollPos,hash,revealId}=e.data;\n      if(!hash){\n        if(scrollPos)lastSavedPos=scrollPos;\n        restoreTo(lastSavedPos,true);\n      }\n      requestAnimationFrame(()=>requestAnimationFrame(()=>{\n        port.postMessage({kind:'restored',revealId});\n      }));\n      return;\n    }\n    const entry=replies.get(id);\n    if(!entry)return;\n    replies.delete(id);\n    if(ok)entry.resolve(result);else entry.reject(Error('No access to data'));\n  };\n  const fire=(method,arg)=>request(method,arg).catch(()=>{});\n  const page=new URL(opts.url);\n  // The sandbox is opaque. The only persistent state exposed here is this\n  // viewer's own data, separate from Obsidian, its vault and the Android APK.\n  for(const name of ['localStorage','sessionStorage']){\n    const store=new Map(Object.entries(opts.state));\n    const update=(k,v)=>{\n      k=String(k);v=v==null?null:String(v);\n      if(v===null)store.delete(k);else store.set(k,v);\n      if(name==='localStorage') fire('state',[k,v]);\n    };\n    const api={getItem:k=>store.get(String(k))??null,setItem:(k,v)=>update(k,String(v)),\n      removeItem:k=>update(k,null),clear:()=>[...store.keys()].forEach(k=>update(k,null)),\n      key:i=>[...store.keys()][i]??null,get length(){return store.size}};\n    try{Object.defineProperty(window,name,{value:api})}catch{}\n  }\n  let lastAudio='',currentAudio;\n  window.vhbPlayTrack=async (el,n,autoplay,start)=>{\n    const pending=currentAudio={};\n    try {\n      const data=await request('track',n);\n      if(currentAudio!==pending)return;\n      if(lastAudio)URL.revokeObjectURL(lastAudio);\n      lastAudio=URL.createObjectURL(new Blob([data],{type:'audio/mp4'}));\n      el.src=lastAudio;el.load();\n      if(autoplay)start();\n    }catch{if(currentAudio===pending)el.dispatchEvent(new Event('error'))}\n  };\n  window.vhbDictionary=name=>request('dictionary',name);\n  function jump(hash){\n    if(!hash)return;\n    let target;\n    try{target=document.getElementById(decodeURIComponent(hash.slice(1)))}catch{}\n    if(!target)return;\n    for(let e=target;e;e=e.parentElement)if(e.tagName==='DETAILS')e.open=true;\n    target.scrollIntoView({block:'start'});\n    try{history.replaceState(null,'',hash)}catch{}\n  }\n  function link(e){\n    if(!e.isTrusted||e.defaultPrevented||!(e.target instanceof Element))return;\n    const a=e.composedPath().find(el=>el instanceof HTMLAnchorElement&&el.hasAttribute('href'));\n    const image=e.target.closest('img[data-vhb-img]');\n    if(image&&!image.closest('button')&&!getSelection()?.toString()){\n      e.preventDefault();fire('image',image.dataset.vhbImg);return;\n    }\n    if(!a)return;\n    const raw=a.getAttribute('href')||'';\n    if(a.hasAttribute('download')&&/^(blob:|data:)/i.test(raw)){\n      e.preventDefault();\n      const name=a.download;\n      fetch(raw).then(r=>r.arrayBuffer()).then(buf=>fire('download',{name,buf})).catch(()=>{});\n      return;\n    }\n    e.preventDefault();\n    try{\n      const dest=new URL(raw,page);\n      if(dest.origin===page.origin&&dest.pathname===page.pathname&&dest.hash){\n        jump(dest.hash);return;\n      }\n      fire('visit',dest.href);\n    }catch{}\n  }\n  document.addEventListener('click',link);\n  document.addEventListener('submit',e=>e.preventDefault(),true);\n  // In a mobile WebView a download often uses an unattached temporary link.\n  const click=HTMLAnchorElement.prototype.click;\n  HTMLAnchorElement.prototype.click=function(){\n    if(this.hasAttribute('download')&&/^(blob:|data:)/.test(this.href)){\n      const name=this.download;\n      fetch(this.href).then(r=>r.arrayBuffer()).then(buf=>fire('download',{name,buf})).catch(()=>{});\n      return;\n    }\n    return click.call(this);\n  };\n  document.addEventListener('DOMContentLoaded',()=>{\n    let diagramOpen=false;\n    const updateDiagram=()=>{\n      const open=!!diagram();\n      if(open===diagramOpen)return;\n      diagramOpen=open;\n      port.postMessage({kind:'diagram',open});\n    };\n    new MutationObserver(updateDiagram).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});\n    updateDiagram();\n    refresh=installInk({invoke:(_channel,verb,items)=>request(verb,items)});\n    if(page.hash){\n      requestAnimationFrame(()=>jump(page.hash));\n    }else if(lastSavedPos&&(lastSavedPos.y>0||lastSavedPos.ratio>0)){\n      restoreTo(lastSavedPos,true);\n      window.addEventListener('load',()=>restoreTo(lastSavedPos,true),{once:true});\n    }\n    const viewportScroll=start=>port.postMessage({kind:'viewportScroll',y:Math.max(0,window.scrollY),start});\n    window.addEventListener('touchstart',()=>viewportScroll(true),{capture:true,passive:true});\n    let scrollTimer=0;\n    const sendScroll=()=>{\n      if(Date.now()<suppressSaveUntil||document.hidden||(window.innerHeight||0)<50)return;\n      const y=Math.round(window.scrollY||document.documentElement.scrollTop||0);\n      const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);\n      if(max<=0)return;\n      const pos={y,ratio:Math.min(1,Math.max(0,y/max)),vw:Math.round(window.innerWidth||0)};\n      lastSavedPos=pos;\n      fire('scroll',pos);\n    };\n    window.addEventListener('scroll',()=>{\n      if(Date.now()<suppressSaveUntil||(window.innerHeight||0)<50)return;\n      viewportScroll(false);\n      clearTimeout(scrollTimer);\n      scrollTimer=setTimeout(sendScroll,220);\n    },{passive:true});\n    window.addEventListener('resize',()=>{\n      if((window.innerHeight||0)<50){wasCollapsed=true;}\n      else if(wasCollapsed){wasCollapsed=false;restoreTo(lastSavedPos,true);}\n    });\n    window.addEventListener('pagehide',sendScroll);\n    document.addEventListener('visibilitychange',()=>{if(document.hidden)sendScroll();});\n    fire('ready');\n  },{once:true});\n})(function installMobileInk(ipc) {\n  'use strict';\n  if (!document.body) return;\n  const native = !!(window.CSS?.highlights && typeof window.Highlight === 'function');\n  const key = 'vhb-marker';\n  const channel = 'vhb:highlights';\n  const excluded = 'script,style,noscript,template,svg,canvas,textarea,select,input,button,' +\n    '[contenteditable]:not([contenteditable=\"false\"]),[role=\"textbox\"],#qa-he-dictionary,[data-vhb-marker]';\n  const interactive = excluded+',a,summary,label,[role=\"button\"],[onclick]';\n  let marks = [], painted = [], ready = false, saving = false, operation;\n  let refreshPending = false, repaintTimer, tipTimer, selectionTimer;\n  const strikeKey = 'vhb-strike', noteKey = 'vhb-comment';\n  const style = document.createElement('style');\n  style.textContent = `\n    ::highlight(vhb-marker){background-color:rgba(242,201,76,.18);text-decoration-line:underline;text-decoration-color:#f2c94c;text-decoration-thickness:2px;text-underline-offset:2px}\n  `;\n  document.head.append(style);\n  const host = document.createElement('div');\n  host.setAttribute('data-vhb-marker','');\n  host.style.cssText = 'all:initial!important;display:none!important;position:fixed!important;z-index:2147483647!important;' +\n    'width:max-content!important;height:max-content!important;pointer-events:auto!important;user-select:none!important;' +\n    '-webkit-user-select:none!important;-webkit-tap-highlight-color:transparent!important;' +\n    'isolation:isolate!important;line-height:1!important;direction:ltr!important;';\n  const shadow = host.attachShadow({mode:'closed'});\n  shadow.innerHTML = `<style>\n    *{box-sizing:border-box;font:14px/1.4 system-ui,sans-serif}\n    [hidden]{display:none!important}\n    button{cursor:pointer;color:#fff;background:none;border:0;padding:0;touch-action:manipulation}\n    button:disabled{opacity:.5;cursor:default}\n    button:focus-visible{outline:2px solid #87caff;outline-offset:-2px}\n    button:active:not(:disabled){transform:scale(.95)}\n    .tools,.note,output{background:#17191d;color:#f8f9fb;box-shadow:0 4px 16px #0005,0 0 0 1px #84868a;border-radius:11px}\n    .tools{display:flex;gap:3px;align-items:center;justify-content:center;max-width:var(--vw);padding:3px}\n    .tools button{width:48px;height:48px;display:grid;place-items:center;border-radius:10px}\n    .tools button:hover{background:#3d4047}\n    svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8;pointer-events:none}\n    #yellow{color:#ffe36b}\n    #strike svg{background:#f0eee5;border-radius:6px;color:#000;padding:1px}\n    #comment{color:#91cdff}\n    #erase{color:#ffd6c7}\n    .note{width:min(360px,var(--vw));padding:12px;max-height:var(--vh);overflow:auto;overscroll-behavior:contain}\n    header,footer{display:flex;align-items:center;gap:8px}\n    header{margin-bottom:10px;color:#a7d5ff;font-weight:600}\n    header svg{width:18px;height:18px}\n    textarea{width:100%;min-height:48px;height:clamp(48px,calc(var(--vh) - 116px),136px);display:block;\n      padding:9px;border:1px solid #5b6372;resize:none;border-radius:7px;\n      background:#23272e;color:white;font-size:16px;user-select:text;-webkit-user-select:text}\n    textarea:focus{outline:1px solid #8dcbff}\n    textarea::placeholder{color:#adb6c3}\n    footer{flex-direction:column;align-items:stretch;margin-top:11px;gap:8px}\n    footer button{min-height:46px;background:#353941;border-radius:8px;padding:4px 12px;font-weight:500;white-space:nowrap}\n    footer button:hover{filter:brightness(1.2)}\n    .dels{display:flex;gap:8px;justify-content:flex-start}\n    .actions{display:flex;gap:8px;justify-content:flex-end}\n    #delete,#delete-comment{color:#ffb4ab;background:transparent;padding:4px 6px}\n    #save{background:#a3d7ff;color:#102033}\n    .error{color:#ffc4b3;margin-top:8px}\n    output{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);padding:10px 15px;\n      width:max-content;max-width:80vw;font:14px/1.4 system-ui;text-align:center}\n    </style>\n    <div class=\"tools\" role=\"group\" aria-label=\"Annotations\">\n      <button id=\"erase\" title=\"Remove annotation\" aria-label=\"Remove annotation\" hidden>\n        <svg viewBox=\"0 0 24 24\"><path d=\"M9 20H6l-4-4a2 2 0 0 1 0-3L13 2a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-9 9H9ZM7 8l10 10M12 20h10\"/></svg>\n      </button>\n      <button id=\"yellow\" title=\"Highlight\" aria-label=\"Highlight\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"m13 3 8 8-8 8-8-8zM5 11l-1 5 4 4 5-1M5 17l-3 3h6\"/><path d=\"M3 22h18\" stroke-width=\"2.6\"/></svg>\n      </button>\n      <button id=\"strike\" title=\"Strikethrough\" aria-label=\"Strikethrough\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M5 19 11 5h2l6 14M8 15h8\" stroke-width=\"1.6\"/><path d=\"M2 13Q9 10 14 11T22 9\" stroke-width=\"2.8\"/></svg>\n      </button>\n      <button id=\"comment\" title=\"Comment\" aria-label=\"Comment\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>\n      </button>\n    </div>\n    <section class=\"note\" role=\"dialog\" aria-label=\"Comment\" hidden>\n      <header><svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>Comment</header>\n      <textarea dir=\"auto\" maxlength=\"8000\" placeholder=\"Write a note…\" aria-label=\"Comment text\"></textarea>\n      <div class=\"error\" role=\"alert\" hidden></div>\n      <footer><div class=\"dels\"><button id=\"delete\">Delete Note</button><button id=\"delete-comment\">Delete Comment</button></div><div class=\"actions\"><button id=\"cancel\">Cancel</button><button id=\"save\" title=\"Save (Ctrl + Enter)\">Save</button></div></footer>\n    </section>\n    <output role=\"status\" hidden></output>`;\n  document.documentElement.append(host);\n  const $ = s=>shadow.querySelector(s);\n  const tools=$('.tools'), editor=$('.note'), text=$('textarea'), tip=$('output'), error=$('.error');\n  let layoutFrame=0, extraSpace;\n  function hide() {\n    clearTimeout(tipTimer);\n    clearTimeout(selectionTimer);\n    operation = null;\n    if (extraSpace) queueMicrotask(()=>{\n      if (!operation) {extraSpace?.remove();extraSpace=null;}\n    });\n    if (!editor.hidden) text.blur();\n    editor.hidden = true;\n    text.value='';\n    host.style.setProperty('display','none','important');\n    if (refreshPending) queueMicrotask(flushRefresh);\n  }\n  function message(value) {\n    if (!editor.hidden) {error.textContent=value;error.hidden=false;return;}\n    hide();\n    tools.hidden = true;\n    tip.hidden = false;\n    tip.textContent = value;\n    host.style.setProperty('display','contents','important');\n    tipTimer = setTimeout(hide, 4000);\n  }\n  // Use the last visual line, including all bidi fragments on that line.\n  // A cloned live Range survives WebView clearing its selection on a button tap.\n  function lastLine(range) {\n    const boxes=Array.from(range.getClientRects()).filter(r=>r.width>.3 && r.height>0);\n    if (!boxes.length) return null;\n    const bottom=boxes.reduce((b,r)=>Math.max(b,r.bottom),-Infinity);\n    const row=boxes.filter(r=>bottom-r.bottom<Math.min(8,r.height*.4));\n    const left=row.reduce((x,r)=>Math.min(x,r.left),Infinity);\n    const right=row.reduce((x,r)=>Math.max(x,r.right),-Infinity);\n    return {bottom,x:(left+right)/2};\n  }\n  function makeRoom(delta) {\n    const root=document.scrollingElement;\n    if (!root || delta<=0) return;\n    const remaining=root.scrollHeight-root.clientHeight-root.scrollTop;\n    if (remaining<delta) {\n      // The very last paragraph may need temporary space beyond the page.\n      if (!extraSpace) {\n        extraSpace=document.createElement('div');\n        extraSpace.setAttribute('aria-hidden','true');\n        extraSpace.style.cssText='all:initial!important;position:absolute!important;left:0!important;width:1px!important;pointer-events:none!important;';\n        document.documentElement.append(extraSpace);\n      }\n      extraSpace.style.setProperty('top',Math.ceil(root.scrollTop+root.clientHeight+delta)+'px','important');\n      extraSpace.style.setProperty('height','1px','important');\n    }\n    window.scrollBy({top:Math.ceil(delta),behavior:'instant'});\n  }\n  function place(allowScroll=false) {\n    if (!operation) return;\n    const vp = window.visualViewport;\n    const width = vp?.width || document.documentElement.clientWidth;\n    const height = vp?.height || innerHeight;\n    const margin = 8;\n    host.style.setProperty('--vw',Math.max(1,width-margin*2)+'px');\n    host.style.setProperty('--vh',Math.max(1,height-margin*2)+'px');\n    const {width:w,height:h}=host.getBoundingClientRect();\n    const x=vp?.offsetLeft||0, y=vp?.offsetTop||0;\n    let left=x+(width-w)/2, top=y+Math.max(margin,(height-h)/2);\n    if (editor.hidden) {\n      let line=lastLine(operation.range);\n      if (!line) return hide();\n      // Leave the system handles free and keep clear of Obsidian's floating bar.\n      const gap=operation.onlyErase?10:30;\n      const inset=height>=340?70:margin;\n      const need=line.bottom+gap+h+inset+margin-(y+height);\n      if (allowScroll && need>0 && line.bottom<=y+height+48) {\n        makeRoom(need);\n        line=lastLine(operation.range)||line;\n      }\n      left=Math.max(x+margin,Math.min(line.x-w/2,x+width-w-margin));\n      top=line.bottom+gap;\n      if (line.bottom<=y || top>=y+height) {\n        host.style.setProperty('visibility','hidden','important');\n        return;\n      }\n    }\n    host.style.setProperty('left',left+'px','important');\n    host.style.setProperty('top',top+'px','important');\n    host.style.setProperty('visibility','visible','important');\n  }\n  function show(range, event, action) {\n    hide();\n    operation = {...action,range:range.cloneRange()};\n    const {visual,onlyErase,comment}=action;\n    $('#erase').hidden=!visual;\n    $('#yellow').hidden=onlyErase || !!(visual && !visual.kind);\n    $('#strike').hidden=onlyErase || visual?.kind==='strike';\n    $('#comment').hidden=!!onlyErase;\n    $('#comment').title=comment ? 'Open comment' : 'Add comment';\n    $('#comment').setAttribute('aria-label',$('#comment').title);\n    tip.hidden=true;\n    tools.hidden=false;\n    host.style.setProperty('display','block','important');\n    place(!action.comment || !event || !getSelection()?.isCollapsed);\n  }\n  function openComment() {\n    tools.hidden=true;\n    editor.hidden=false;\n    editor.scrollTop=0;\n    error.hidden=true;\n    text.value=operation.comment?.note || '';\n    const m=operation.comment;\n    $('#delete').hidden=!m || m.kind==='comment';\n    $('#delete-comment').hidden=!m?.note;\n    $('.dels').hidden=$('#delete').hidden && $('#delete-comment').hidden;\n    $('#save').disabled=!text.value.trim();\n    place();\n    getSelection()?.removeAllRanges();\n    text.focus({preventScroll:true});\n    text.setSelectionRange(text.value.length,text.value.length);\n  }\n  // UTF-16 offsets match native Range offsets. Short quotes on both sides\n  // resynchronise after preceding text changes and disambiguate repetitions.\n  function indexText() {\n    const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);\n    const nodes = [];\n    let text = '';\n    for (let n=walker.nextNode();n;n=walker.nextNode()) {\n      if (!n.length || n.parentElement?.closest(excluded)) continue;\n      nodes.push({n,offset:text.length});\n      text += n.data;\n    }\n    return {nodes,text};\n  }\n  function locate(mark,text) {\n    const {quote,start,prefix,suffix} = mark;\n    if (!quote) return -1;\n    if (text.startsWith(quote,start) && text.slice(Math.max(0,start-prefix.length),start)===prefix &&\n        text.slice(start+quote.length,start+quote.length+suffix.length)===suffix) return start;\n    let best=-1, score=-1, tied=false;\n    for (let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+1)) {\n      let left=0,right=0;\n      while (left<prefix.length && text[at-left-1]===prefix[prefix.length-left-1]) left++;\n      while (right<suffix.length && text[at+quote.length+right]===suffix[right]) right++;\n      if (left+right>score) {best=at;score=left+right;tied=false;}\n      else if (left+right===score) tied=true;\n    }\n    return tied ? -1 : best;\n  }\n\n  // Each line is drawn from live text rectangles. No markup or coordinates\n  // are saved in the lesson. The same id gives the same ink on every redraw.\n  const ink=document.createElement('div');\n  ink.setAttribute('data-vhb-ink','');\n  ink.setAttribute('aria-hidden','true');\n  ink.style.cssText='all:initial!important;position:fixed!important;inset:0!important;display:block!important;'+\n    'pointer-events:none!important;z-index:2147483645!important;overflow:hidden!important;contain:strict!important';\n  const surface=ink.attachShadow({mode:'closed'});\n  const ns='http://www.w3.org/2000/svg';\n  const sheet=document.createElementNS(ns,'svg');\n  sheet.setAttribute('width','100%');\n  sheet.setAttribute('height','100%');\n  sheet.style.cssText='display:block;pointer-events:none';\n  surface.append(sheet);\n  document.documentElement.append(ink);\n  let frame=0, inkMarks=[];\n  function scheduleInk() {\n    if (!frame && inkMarks.length) frame=requestAnimationFrame(drawInk);\n  }\n  function lineBoxes(parts) {\n    const boxes=[];\n    for (const piece of parts) {\n      if (!piece.startContainer.isConnected) continue;\n      for (const r of piece.getClientRects()) {\n        if (r.width<.3 || !r.height || r.bottom<=0 || r.top>=innerHeight || r.right<=0 || r.left>=innerWidth) continue;\n        const mid=r.top+r.height/2;\n        const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;\n        const above=document.elementFromPoint(x,Math.min(innerHeight-1,Math.max(0,mid)));\n        const parent=piece.startContainer.parentElement;\n        if (above && parent && !above.contains(parent) && !parent.contains(above)) continue;\n        boxes.push({x:r.left,end:r.right,y:mid,h:r.height});\n      }\n    }\n    // Visual order may be opposite to DOM order in bilingual paragraphs.\n    boxes.sort((a,b)=>a.y-b.y);\n    const rows=[];\n    for (const box of boxes) {\n      const row=rows[rows.length-1];\n      if (row && Math.abs(row[0].y-box.y)<Math.min(row[0].h,box.h)*.42) row.push(box);\n      else rows.push([box]);\n    }\n    const lines=[];\n    for (const row of rows) {\n      let last;\n      for (const box of row.sort((a,b)=>a.x-b.x)) {\n        if (last && box.x-last.end<Math.max(3,box.h*.3)) {\n          last.end=Math.max(last.end,box.end);\n          if (box.h>last.h) {last.h=box.h;last.y=box.y;}\n        } else {\n          last=box;\n          lines.push(box);\n        }\n      }\n    }\n    return lines;\n  }\n  function stroke({x,end,y,h}, id) {\n    let seed=parseInt(id.slice(0,8),16);\n    const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)-.5;\n    const weight=Math.min(5.6,Math.max(2.05,h*.135));\n    const length=end-x+2, count=Math.max(3,Math.ceil(length/9));\n    const upper=[], lower=[];\n    const phase=6*rnd(), tilt=rnd()*Math.min(.19*h,length*.05);\n    for (let i=0;i<=count;i++) {\n      const t=i/count;\n      const px=x-1+t*length;\n      const py=y+tilt*(t-.5)+weight*(.23*Math.sin(t*length/24+phase)+.28*rnd());\n      const radius=weight*(.53+.22*rnd()) * (i===0 || i===count ? .48 : 1);\n      upper.push(px.toFixed(1)+' '+(py-radius).toFixed(1));\n      lower.push(px.toFixed(1)+' '+(py+radius).toFixed(1));\n    }\n    return 'M'+upper.concat(lower.reverse()).join('L')+'Z';\n  }\n  function badge(box, color) {\n    const cx=Math.min(innerWidth-7,box.end+5), cy=Math.max(7,box.y-box.h*.32);\n    const g=document.createElementNS(ns,'g');\n    const c=document.createElementNS(ns,'circle');\n    c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r','4.5');\n    c.setAttribute('fill',color);c.setAttribute('stroke','#17191d');c.setAttribute('stroke-width','1.2');\n    const l=document.createElementNS(ns,'path');\n    l.setAttribute('d','M'+(cx-2)+' '+cy+'h4');\n    l.setAttribute('stroke','#17191d');l.setAttribute('stroke-width','1.2');l.setAttribute('stroke-linecap','round');\n    g.append(c,l);\n    return g;\n  }\n  function drawInk() {\n    frame=0;\n    const lines=document.createDocumentFragment();\n    for (const {mark,parts} of inkMarks) {\n      const boxes=lineBoxes(parts);\n      for (const box of boxes) {\n        const path=document.createElementNS(ns,mark.kind?'path':'rect');\n        if (!mark.kind && !native) {\n          // Older WebViews have no Custom Highlight API. Paint translucent\n          // rectangles over text, without splitting nodes or breaking anchors.\n          path.setAttribute('x',box.x);\n          path.setAttribute('y',box.y-box.h/2);\n          path.setAttribute('width',box.end-box.x);\n          path.setAttribute('height',box.h);\n          path.setAttribute('rx','2');\n          path.setAttribute('fill','#f2c94c');\n          path.setAttribute('fill-opacity','.18');\n          const bar=document.createElementNS(ns,'line');\n          const by=box.y+box.h/2;\n          bar.setAttribute('x1',box.x);\n          bar.setAttribute('x2',box.end);\n          bar.setAttribute('y1',by);\n          bar.setAttribute('y2',by);\n          bar.setAttribute('stroke','#f2c94c');\n          bar.setAttribute('stroke-width','2');\n          bar.setAttribute('stroke-linecap','round');\n          lines.append(path,bar);\n        } else if (mark.kind==='comment') {\n          path.setAttribute('d','M'+box.x+' '+(box.y+box.h*.47)+'H'+box.end);\n          path.setAttribute('stroke','#368ee5');\n          path.setAttribute('stroke-width','2.1');\n          path.setAttribute('stroke-dasharray','2 4');\n          path.setAttribute('stroke-linecap','round');\n          path.setAttribute('fill','none');\n          lines.append(path);\n        } else if (mark.kind==='strike') {\n          path.setAttribute('d',stroke(box,mark.id));\n          path.setAttribute('fill','#000');\n          // A hairline rim separates real black ink from a dark background.\n          path.setAttribute('stroke','rgba(255,255,246,.66)');\n          path.setAttribute('stroke-width','1.45');\n          path.setAttribute('stroke-linejoin','round');\n          path.setAttribute('paint-order','stroke fill');\n          lines.append(path);\n        }\n      }\n      if (mark.note && mark.kind!=='comment' && boxes.length) {\n        lines.append(badge(boxes[0],mark.kind==='strike'?'#368ee5':'#f2c94c'));\n      }\n    }\n    sheet.replaceChildren(lines);\n  }\n  function paint() {\n    painted=[];\n    const groups=new Map();\n    if (native) for (const name of [key,strikeKey,noteKey]) groups.set(name,new Highlight());\n    if (marks.length) {\n      const {nodes,text}=indexText();\n      for (const mark of marks) {\n        const start=locate(mark,text);\n        if (start<0) continue;\n        const end=start+mark.quote.length;\n        const first=nodes.findIndex(({n,offset})=>offset+n.length>start);\n        const last=nodes.findIndex(({n,offset})=>offset+n.length>=end);\n        if (first<0 || last<0) continue;\n        const range=document.createRange();\n        range.setStart(nodes[first].n,start-nodes[first].offset);\n        range.setEnd(nodes[last].n,end-nodes[last].offset);\n        const parts=[];\n        if (mark.kind || mark.note || !native) {\n          for (let i=first;i<=last;i++) {\n            const {n,offset}=nodes[i];\n            const r=document.createRange();\n            r.setStart(n,Math.max(0,start-offset));\n            r.setEnd(n,Math.min(n.length,end-offset));\n            parts.push(r);\n          }\n        }\n        if (native) groups.get(mark.kind==='comment'?noteKey:mark.kind==='strike'?strikeKey:key).add(range);\n        painted.push({mark,range,start,end,parts});\n      }\n    }\n    for (const [name,group] of groups) {\n      if (group.size) CSS.highlights.set(name,group);\n      else CSS.highlights.delete(name);\n    }\n    inkMarks=painted.filter(item=>item.parts.length);\n    if (!native) inkMarks.sort((a,b)=>Number(!!a.mark.kind)-Number(!!b.mark.kind));\n    if (inkMarks.length) scheduleInk();\n    else sheet.replaceChildren();\n  }\n  // Never replace the snapshot under a draft or a pending save. One reload\n  // after dismissal picks up all changes received from other views meanwhile.\n  function flushRefresh() {\n    if (refreshPending && !operation && !saving) refresh();\n  }\n  async function refresh() {\n    refreshPending=!!(operation || saving);\n    if (refreshPending) return false;\n    return sync();\n  }\n  async function sync(next) {\n    if (saving) return false;\n    saving=true;\n    try {\n      const result=await ipc.invoke(channel,next ? 'save':'load',next);\n      if (!result?.ok || !Array.isArray(result.marks)) throw Error('Storage unavailable');\n      marks=result.marks;\n      ready=true;\n      paint();\n      return true;\n    } catch {\n      message(next?'Failed to save annotation. Please try again.':'Failed to load annotations.');\n      return false;\n    } finally {\n      saving=false;\n      flushRefresh();\n    }\n  }\n  function uuid() {\n    // Sandboxed or non-HTTPS srcdoc frames may lack crypto.randomUUID().\n    const bytes=crypto.getRandomValues(new Uint8Array(16));\n    bytes[6]=(bytes[6] & 15) | 64;\n    bytes[8]=(bytes[8] & 63) | 128;\n    return Array.from(bytes,(b,i)=>([4,6,8,10].includes(i)?'-':'')+b.toString(16).padStart(2,'0')).join('');\n  }\n  function anchor(source,start,end) {\n    return {id:uuid(),start,quote:source.slice(start,end),\n      prefix:source.slice(Math.max(0,start-48),start),suffix:source.slice(end,end+48)};\n  }\n  function selected(event) {\n    if (!ready || saving || !editor.hidden || document.activeElement?.matches('textarea,input,[contenteditable=\"true\"]')) return;\n    const s=getSelection();\n    if (!s || s.isCollapsed || !s.rangeCount || !s.toString().trim()) return;\n    const range=s.getRangeAt(0);\n    const {nodes,text:source}=indexText();\n    let start,end;\n    for (const {n,offset} of nodes) {\n      if (!range.intersectsNode(n)) continue;\n      const lo=n===range.startContainer ? range.startOffset : 0;\n      const hi=n===range.endContainer ? range.endOffset : n.length;\n      if (hi<=lo) continue;\n      if (start===undefined) start=offset+lo;\n      end=offset+hi;\n    }\n    if (start===undefined) return;\n    while (start<end && /\\s/.test(source[start])) start++;\n    while (end>start && /\\s/.test(source[end-1])) end--;\n    if (end<=start) return;\n    if (end-start>65536) return message('Select a shorter text fragment.');\n    const inside=painted.filter(p=>p.start<=start && p.end>=end);\n    const visual=inside.find(p=>p.mark.kind!=='comment')?.mark;\n    const comment=inside.find(p=>p.mark.kind==='comment')?.mark;\n    show(range,event,{source,start,end,visual,comment});\n  }\n  // Preserve neighbouring text and independent comments when changing only\n  // a portion of a highlight. New ids keep edits compatible with stale tabs.\n  function visualEdit(op,tool) {\n    if (op.onlyErase) return marks.filter(m=>m.id!==op.visual.id);\n    const {source,start,end}=op;\n    const kept=[], replaced=new Set();\n    for (const p of painted) {\n      if (p.mark.kind==='comment' || p.end<=start || p.start>=end) continue;\n      replaced.add(p.mark.id);\n      for (const [a,b] of [[p.start,start],[end,p.end]]) {\n        if (a>=b || !source.slice(a,b).trim()) continue;\n        const fragment=anchor(source,a,b);\n        if (p.mark.kind) fragment.kind=p.mark.kind;\n        kept.push(fragment);\n      }\n    }\n    if (tool!=='erase') {\n      const addition=anchor(source,start,end);\n      if (tool==='strike') addition.kind='strike';\n      kept.push(addition);\n    }\n    return marks.filter(m=>!replaced.has(m.id)).concat(kept);\n  }\n  async function act(tool) {\n    const op=operation;\n    if (!op || saving) return;\n    if (tool==='cancel') {hide();return;}\n    if (tool==='comment') {openComment();return;}\n    if (tool==='save' || tool==='delete' || tool==='delete-comment') {\n      const note=text.value.trim();\n      if (tool==='save' && !note) return;\n      if ((tool==='delete' || tool==='delete-comment') && !op.comment) return;\n      const next=marks.filter(m=>m.id!==op.comment?.id);\n      if (tool==='save') {\n        if (op.comment) {\n          const updated={id:uuid(),start:op.comment.start,quote:op.comment.quote,\n            prefix:op.comment.prefix,suffix:op.comment.suffix,note};\n          if (op.comment.kind) updated.kind=op.comment.kind;\n          next.push(updated);\n        } else {\n          const base=anchor(op.source,op.start,op.end);\n          next.push({...base,kind:'comment',note});\n        }\n      } else if (tool==='delete-comment' && op.comment.kind!=='comment') {\n        const stripped={id:uuid(),start:op.comment.start,quote:op.comment.quote,\n          prefix:op.comment.prefix,suffix:op.comment.suffix};\n        if (op.comment.kind) stripped.kind=op.comment.kind;\n        next.push(stripped);\n      }\n      text.readOnly=true;\n      const ok=await sync(next);\n      text.readOnly=false;\n      if (ok && operation===op) hide();\n      return;\n    }\n    if (!['erase','yellow','strike'].includes(tool) || tool==='erase' && !op.visual) return;\n    const next=visualEdit(op,tool);\n    const created=(tool==='yellow'||tool==='strike')?next.at(-1):null;\n    hide();\n    getSelection()?.removeAllRanges();\n    const ok=await sync(next);\n    if (ok && created) {\n      const entry=painted.find(p=>p.mark.id===created.id);\n      if (entry) {show(entry.range,null,{comment:entry.mark,visual:entry.mark});openComment();}\n    }\n  }\n  // Save only from trusted user actions, and keep comment text in the\n  // editor's value inside the closed shadow root, never as lesson HTML.\n  for (const type of ['pointerdown','mousedown','pointerup','mouseup','touchstart','touchend','dblclick','keyup','input','paste','copy','cut']) {\n    shadow.addEventListener(type,e=>{\n      e.stopPropagation();\n      if (type==='mousedown' && e.target.closest('button')) e.preventDefault();\n    });\n  }\n  shadow.addEventListener('click',e=>{\n    e.stopPropagation();\n    const b=e.target.closest('button');\n    if (b && e.isTrusted && !b.hidden && !b.disabled) {e.preventDefault();act(b.id);}\n  });\n  text.addEventListener('input',()=>{$('#save').disabled=!text.value.trim();});\n  shadow.addEventListener('keydown',e=>{\n    e.stopPropagation();\n    if (!e.isTrusted || saving) return;\n    if (e.key==='Escape') {e.preventDefault();hide();}\n    else if ((e.ctrlKey || e.metaKey) && e.key==='Enter' && !e.isComposing && !editor.hidden) {\n      e.preventDefault();act('save');\n    }\n  });\n  function dirty() {return !editor.hidden && text.value!==(operation?.comment?.note || '');}\n  window.addEventListener('pointerdown',e=>{\n    if (!e.isTrusted) return;\n    clearTimeout(selectionTimer);\n    if (e.target!==host && !dirty() && !saving) hide();\n  },true);\n  // Android changes the selection as its handles move, often without\n  // mouseup. Keep the last nonempty snapshot until the next outside tap:\n  // WebView may collapse the native selection before the toolbar click.\n  function queueSelection(e) {\n    if (!e.isTrusted || !editor.hidden || e.target.closest?.(excluded)) return;\n    clearTimeout(selectionTimer);\n    selectionTimer=setTimeout(selected,85);\n  }\n  document.addEventListener('selectionchange',queueSelection);\n  window.addEventListener('touchend',queueSelection,{capture:true,passive:true});\n  // Some WebViews deliver an ordinary tap for a stationary long press.\n  // Wait for release so native selection, its handles and scrolling win.\n  let hold;\n  const watch={capture:true,passive:true};\n  window.addEventListener('touchstart',e=>{\n    hold=null;\n    if (!e.isTrusted || !(e.target instanceof Element) || e.touches.length!==1 || !ready || saving || !editor.hidden ||\n        !getSelection()?.isCollapsed || e.target.closest?.(interactive) ||\n        getComputedStyle(e.target).userSelect==='none') return;\n    const {clientX:x,clientY:y}=e.touches[0];\n    hold={x,y,at:e.timeStamp};\n  },watch);\n  window.addEventListener('touchmove',e=>{\n    if (hold && (e.touches.length!==1 ||\n        Math.hypot(e.touches[0].clientX-hold.x,e.touches[0].clientY-hold.y)>10)) hold=null;\n  },watch);\n  for (const type of ['touchcancel','contextmenu','scroll']) {\n    window.addEventListener(type,()=>{hold=null;},watch);\n  }\n  window.addEventListener('touchend',e=>{\n    const press=hold;\n    hold=null;\n    const s=getSelection();\n    if (!press || !e.isTrusted || e.defaultPrevented || e.timeStamp-press.at<550 ||\n        !s?.isCollapsed || operation || !Intl.Segmenter) return;\n    const {x,y}=press;\n    const r=document.caretRangeFromPoint?.(x,y);\n    const n=r?.startContainer;\n    if (n?.nodeType!==Node.TEXT_NODE || !e.target.contains(n)) return;\n    const words=new Intl.Segmenter(undefined,{granularity:'word'}).segment(n.data);\n    let word=words.containing?.(r.startOffset);\n    if (!word?.isWordLike) word=words.containing?.(r.startOffset-1);\n    if (!word?.isWordLike) return;\n    r.setStart(n,word.index);\n    r.setEnd(n,word.index+word.segment.length);\n    if (!Array.from(r.getClientRects()).some(b=>x>=b.left && x<=b.right && y>=b.top && y<=b.bottom)) return;\n    if (e.cancelable) e.preventDefault();\n    s.removeAllRanges();\n    s.addRange(r);\n    selected();\n  },{capture:true,passive:false});\n  window.addEventListener('mouseup',e=>{\n    if (e.isTrusted && e.button===0 && !e.target.closest?.(excluded)) {\n      clearTimeout(selectionTimer);\n      selected(e);\n    }\n  },true);\n  window.addEventListener('click',e=>{\n    if (!e.isTrusted || saving || e.button!==0 || !editor.hidden || !getSelection()?.isCollapsed ||\n        e.detail!==1 || e.altKey || e.target.closest?.(interactive)) return;\n    const hits=painted.filter(p=>Array.from(p.range.getClientRects()).some(r=>\n      e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom));\n    const annotated=hits.find(p=>p.mark.kind==='comment' || p.mark.note);\n    if (annotated) {\n      e.stopImmediatePropagation();\n      show(annotated.range,e,{comment:annotated.mark,visual:annotated.mark});\n      openComment();\n      return;\n    }\n    if (e.target.closest?.('[lang|=\"he\"]') && document.getElementById('qa-he-dictionary')) return;\n    if (hits.length) {\n      e.stopImmediatePropagation();\n      show(hits[0].range,e,{comment:hits[0].mark,visual:hits[0].mark,onlyErase:true});\n      openComment();\n    }\n  },true);\n  window.addEventListener('keydown',e=>{if (e.isTrusted && !saving && e.target!==host && e.key==='Escape') hide();},true);\n  window.addEventListener('keyup',e=>{if (e.isTrusted && e.target!==host && (e.shiftKey || e.key==='Shift')) selected();},true);\n  function follow() {\n    scheduleInk();\n    if (operation && editor.hidden && !layoutFrame)\n      layoutFrame=requestAnimationFrame(()=>{layoutFrame=0;place()});\n  }\n  window.addEventListener('scroll',follow,true);\n  function reflow() {place(true);scheduleInk();}\n  window.addEventListener('resize',reflow);\n  window.visualViewport?.addEventListener('resize',reflow);\n  window.visualViewport?.addEventListener('scroll',follow);\n  if (window.ResizeObserver) new ResizeObserver(follow).observe(document.body);\n  document.fonts?.addEventListener('loadingdone',follow);\n  document.addEventListener('load',scheduleInk,true);\n  new MutationObserver(changes=>{\n    if (!marks.length || !ready || saving) return;\n    scheduleInk();\n    if (!changes.some(r=>r.type!=='attributes')) return;\n    clearTimeout(repaintTimer);\n    repaintTimer=setTimeout(paint,160);\n  }).observe(document.body,{subtree:true,childList:true,characterData:true,\n    attributes:true,attributeFilter:['class','style','hidden','open','dir']});\n  new MutationObserver(scheduleInk).observe(document.documentElement,{attributes:true});\n  window.addEventListener('pageshow',e=>{if(e.persisted) refresh();});\n  document.addEventListener('visibilitychange',()=>{if(!document.hidden) refresh();});\n  refresh();\n  return refresh;\n},JSON.parse(decodeURIComponent(document.currentScript.dataset.options)));\n</script>";
const frameHash = "4wnXenXxw+LDLpYu59sExF9sQfrJE3wlUWC1C+esWvo=";

const embeddedModules = Object.freeze({"annotations-v2.cjs":"'use strict';\n\n// The top-level viewer session adds a private, document-scoped annotation store\n// to the existing browser and native image drag handlers.\nconst { session, webContents } = require('electron');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst crypto = require('node:crypto');\nconst browser = require('./png-drag.cjs');\nconst channel = 'vhb:highlights';\nconst partitions = new Map();\nconst directory = path.join(__dirname, 'highlights');\nconst limit = 4 * 1024 * 1024;\n\nfunction documentKey(href, origin) {\n  const u = new URL(href);\n  if (u.origin !== origin || u.username || u.password) throw Error('Wrong origin');\n  const name = decodeURIComponent(u.pathname).normalize('NFC');\n  if (name.endsWith('/')) return name + 'index.html';\n  if (!/\\.html?$/i.test(name)) throw Error('Not an HTML page');\n  return name;\n}\n\nfunction validate(items) {\n  if (!Array.isArray(items) || items.length > 5000) throw Error('Invalid annotations');\n  const ids = new Set();\n  return items.map(({id, start, quote, prefix, suffix, kind, note}) => {\n    if (typeof id !== 'string' || !/^[\\da-f-]{36}$/i.test(id) || ids.has(id) ||\n        !Number.isSafeInteger(start) || start < 0 || typeof quote !== 'string' ||\n        !quote.trim() || quote.length > 65536 || typeof prefix !== 'string' ||\n        prefix.length > 64 || typeof suffix !== 'string' || suffix.length > 64) {\n      throw Error('Invalid annotation');\n    }\n    ids.add(id);\n    // Old files have no kind. Keep their yellow highlights byte-compatible.\n    const base = {id, start, quote, prefix, suffix};\n    const hasNote = typeof note === 'string' && note.trim() && note.length <= 8000;\n    if (kind === undefined) {\n      if (note === undefined) return base;\n      if (hasNote) return {...base, note};\n      throw Error('Invalid annotation comment');\n    }\n    if (kind === 'strike') {\n      if (note === undefined) return {...base, kind};\n      if (hasNote) return {...base, kind, note};\n      throw Error('Invalid annotation comment');\n    }\n    if (kind === 'comment' && hasNote)\n      return {...base, kind, note};\n    throw Error('Invalid annotation type or comment');\n  });\n}\n\n// Immutable mark IDs. Each installation writes only its own additions and\n// explicit deletions. Absence from a partial Syncthing snapshot is not deletion.\nfunction inkState(key, stem, device, validate) {\n  if (!/^[a-f0-9]{32}$/.test(device)) throw Error('Invalid device');\n  const own = stem+'-'+device+'.json';\n  const legacy = stem+'.json';\n  const accepts = name => name===legacy ||\n    (name.startsWith(stem) && /^-[a-f0-9]{32}\\.json$/.test(name.slice(stem.length)));\n  const rows = new Map(), removed = new Set();\n  let local = [], deleted = new Set();\n  function ingest(name, text) {\n    if (!accepts(name) || text.length>4194304) throw Error('Invalid file');\n    const data = JSON.parse(text);\n    if (data.path!==key || data.version!==(name===legacy?1:2)) throw Error('Unexpected format');\n    const items = validate(data.marks);\n    if (name!==legacy) {\n      if (!Array.isArray(data.removed)) throw Error('Invalid deletions');\n      for (const id of data.removed) {\n        if (typeof id!=='string'||!/^[-a-f0-9]{36}$/i.test(id)) throw Error('Invalid ID');\n        removed.add(id);\n      }\n      if (name===own) { local=items; deleted=new Set(data.removed); }\n    }\n    for (const m of items) {\n      if (rows.has(m.id) && JSON.stringify(rows.get(m.id))!==JSON.stringify(m))\n        throw Error('Conflicting mark ID');\n      rows.set(m.id,m);\n    }\n  }\n  function visible() { return validate([...rows.values()].filter(m=>!removed.has(m.id))); }\n  function edit(seen, payload) {\n    const next=validate(payload), keep=new Set(next.map(m=>m.id));\n    for (const id of seen) if (!keep.has(id)) { deleted.add(id); removed.add(id); }\n    for (const m of next) if (!seen.has(m.id)) {\n      if (rows.has(m.id)||removed.has(m.id)) throw Error('Duplicate ID');\n      rows.set(m.id,m);\n      local.push(m);\n    }\n    visible();\n    return JSON.stringify({version:2,path:key,marks:local.filter(m=>!removed.has(m.id)),removed:[...deleted]});\n  }\n  return {own,accepts,ingest,visible,edit};\n}\n\nfunction read(key, device) {\n  const stem=crypto.createHash('sha256').update(key).digest('hex');\n  const state=inkState(key,stem,device,validate);\n  try {\n    if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid storage folder');\n  } catch (err) {\n    if (err.code==='ENOENT') return state;\n    throw err;\n  }\n  for (const name of fs.readdirSync(directory).filter(state.accepts).sort()) {\n    const file=path.join(directory,name), info=fs.lstatSync(file);\n    if (!info.isFile() || info.nlink!==1 || info.size>limit) throw Error('Invalid file');\n    state.ingest(name,fs.readFileSync(file,'utf8'));\n  }\n  return state;\n}\nfunction save(name, data) {\n  const file=path.join(directory,name);\n  if (Buffer.byteLength(data) > limit) throw Error('Annotations too large');\n  fs.mkdirSync(directory, {recursive:true, mode:0o700});\n  if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid storage folder');\n\n  const temp = file + '.' + crypto.randomUUID() + '.tmp';\n  try {\n    fs.writeFileSync(temp, data, {flag:'wx', mode:0o600, flush:true});\n    fs.renameSync(temp, file);\n  } finally {\n    try { fs.unlinkSync(temp); } catch {}\n  }\n}\n\n// Apply only this tab's changes. A stale tab must not erase marks made elsewhere.\nfunction handle(wc, origin, isClosed, notify, device) {\n  let previous, page;\n  wc.ipc.handle(channel, (event, action, payload) => {\n    try {\n      if (isClosed() || wc.isDestroyed() || !event.senderFrame ||\n          event.senderFrame !== wc.mainFrame) throw Error('Not the guest');\n      const key = documentKey(event.senderFrame.url, origin);\n      const state = read(key,device);\n      let marks = state.visible();\n      if (action === 'save' && previous && page === key) {\n        save(state.own,state.edit(previous,payload));\n        marks = state.visible();\n        try { notify(wc.id, 'marks', JSON.stringify({file:key.slice(1),marks})); } catch {}\n      } else if (action !== 'load') throw Error('Load before saving');\n      page = key;\n      previous = new Set(marks.map(m => m.id));\n      return {ok:true, marks};\n    } catch {\n      // Never replace an unreadable annotation file with an empty list.\n      return {ok:false};\n    }\n  });\n}\n\nfunction start(hostId, root, config, trusted, notify, device) {\n  const base = browser.start(hostId, root, config, trusted, notify);\n  const ses = session.fromPartition(base.partition);\n  const host = webContents.fromId(hostId);\n  let slot = partitions.get(ses);\n  if (!slot) {\n    try {\n      const filePath = path.join(__dirname, 'highlights-preload.cjs');\n      if (!fs.lstatSync(filePath).isFile()) throw Error('Invalid marker module');\n      const id = ses.registerPreloadScript({type:'frame', filePath, matches:[base.origin + '/*']});\n      slot = {id, references:0};\n      partitions.set(ses, slot);\n    } catch (error) {\n      base.dispose();\n      throw error;\n    }\n  }\n  slot.references++;\n  let closed = false;\n  function dispose() {\n    if (closed) return;\n    closed = true;\n    host.removeListener('destroyed', dispose);\n    host.removeListener('did-start-navigation', navigating);\n    if (--slot.references === 0) {\n      ses.unregisterPreloadScript(slot.id);\n      partitions.delete(ses);\n    }\n    base.dispose();\n  }\n  function navigating(_event, _url, inPlace, main) {\n    if (main && !inPlace) dispose();\n  }\n  host.once('destroyed', dispose);\n  host.on('did-start-navigation', navigating);\n  function bind(id) {\n    if (!base.bind(id)) return false;\n    const wc = webContents.fromId(id);\n    handle(wc, base.origin, () => closed, notify, device);\n    if (!trusted) {\n      // On Electron 43 static pages defer isolated preload callbacks until\n      // the first isolated task. Wake the plugin only, leaving page JS off.\n      wc.on('did-finish-load', () => {\n        if (closed || wc.isDestroyed() || !wc.getURL().startsWith(base.origin+'/')) return;\n        wc.executeJavaScriptInIsolatedWorld(1116, [{code:'void 0'}]).catch(()=>{});\n      });\n    }\n    return true;\n  }\n  return {...base, bind, dispose};\n}\n\nmodule.exports = {start, identity:browser.identity};\n","engine.cjs":"'use strict';\n\n// Executed only in Electron's main process. Never exposed to a guest.\nconst { session, webContents } = require('electron');\nconst { createReader } = require('./resources.cjs');\nconst crypto = require('node:crypto');\nconst fs = require('node:fs');\nconst active = new Map();\nconst imageExtension = /\\.(?:svg|a?png|jpe?g|jfif|gif|webp|bmp|avif|ico)$/i;\n\nfunction identity(root) {\n  const real = fs.realpathSync.native(root);\n  const info = fs.statSync(real, { bigint: true });\n  return crypto\n    .createHash('sha256')\n    .update([real, info.dev, info.ino, info.birthtimeNs].join('\\0'))\n    .digest('hex')\n    .slice(0, 32);\n}\n\nfunction policy(trusted) {\n  return [\n    \"default-src 'none'\",\n    \"base-uri 'self'\",\n    \"object-src 'none'\",\n    \"frame-ancestors 'self'\",\n    \"frame-src 'self'\",\n    \"worker-src 'none'\",\n    \"style-src 'self' 'unsafe-inline'\",\n    \"font-src 'self' data:\",\n    \"img-src 'self' data: blob:\",\n    \"media-src 'self' data: blob:\",\n    trusted\n      ? 'sandbox allow-scripts allow-same-origin allow-forms allow-popups'\n      : 'sandbox allow-same-origin allow-popups',\n    trusted ? \"script-src 'self' 'unsafe-inline'\" : \"script-src 'none'\",\n    trusted ? \"connect-src 'self'\" : \"connect-src 'none'\",\n    trusted ? \"form-action 'self'\" : \"form-action 'none'\",\n  ].join('; ');\n}\nfunction internal(url, origin) {\n  try {\n    const u = new URL(url);\n    return u.protocol === 'https:' && !u.username && !u.password && u.origin === origin;\n  } catch {\n    return false;\n  }\n}\n\n// A plain image has no navigation event. Use the same guarded popup request\n// as a linked thumbnail, only on pages where scripts are already enabled.\nfunction watchPlainImages(imageExtension) {\n  document.addEventListener('click', (event) => {\n    const img = event.target;\n    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||\n        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||\n        !(img instanceof HTMLImageElement) ||\n        img.closest('a,button,label,[role=\"button\"],[onclick],[contenteditable],[usemap]')) return;\n    const src = img.currentSrc || img.src;\n    if (!src) return;\n    const url = new URL(src);\n    if (url.origin === location.origin && imageExtension.test(url.pathname))\n      window.open(url.href, '_blank', 'noopener');\n  });\n}\n\nfunction errorResponse(status, head = false) {\n  const title =\n    {\n      403: 'Access to this file type or path is forbidden',\n      404: 'File not found',\n      405: 'Read-only access allowed',\n      416: 'Range not satisfiable',\n      422: 'Empty HTML file',\n      500: 'File read error',\n    }[status] || 'Load error';\n  return new Response(\n    head\n      ? null\n      : '<!doctype html><meta charset=utf-8><title>' +\n          status +\n          ' · ' +\n          title +\n          '</title><main style=\"font:16px system-ui;padding:6vw\"><h2>' +\n          status +\n          ' · ' +\n          title +\n          '</h2>Check the path in the bar. Use Back or Reload.</main>',\n    {\n      status,\n      headers: {\n        'Content-Type': 'text/html; charset=utf-8',\n        'X-Content-Type-Options': 'nosniff',\n        'Content-Security-Policy': \"sandbox; default-src 'none'; style-src 'unsafe-inline'\",\n        'Cache-Control': 'no-store',\n      },\n    },\n  );\n}\nfunction configure(ses, root, config, origin, trusted) {\n  if (ses === session.defaultSession) throw Error('Default partition refused');\n  const read = createReader(root, config);\n  const csp = policy(trusted);\n  const denyDownload = (e) => e.preventDefault();\n  ses.on('will-download', denyDownload);\n  ses.setPermissionCheckHandler(() => false);\n  ses.setPermissionRequestHandler((_wc, _name, answer) => answer(false));\n  ses.setDevicePermissionHandler(() => false);\n  ses.setDisplayMediaRequestHandler((_request, answer) => answer({}));\n  // No network fallback, even when the file is absent.\n  ses.webRequest.onBeforeRequest((d, cb) =>\n    cb({ cancel: !internal(d.url, origin) && !/^(?:blob:|data:|about:blank$)/.test(d.url) }),\n  );\n  ses.protocol.handle('https', async (req) => {\n    const head = req.method === 'HEAD';\n    try {\n      if (!internal(req.url, origin)) return errorResponse(403, head);\n      if (!head && req.method !== 'GET') return errorResponse(405);\n      const u = new URL(req.url);\n      const result = await read(u.pathname, req.headers.get('range'), head);\n      if (\n        !head &&\n        result.status === 200 &&\n        result.headers['Content-Type'] === 'text/html' &&\n        result.headers['Content-Length'] === '0'\n      )\n        return errorResponse(422);\n      if (result.status === 404 && u.pathname === '/favicon.ico')\n        return new Response(null, { status: 204 });\n      if (result.status >= 400 && result.status !== 416) return errorResponse(result.status, head);\n      return new Response(result.body, {\n        status: result.status,\n        headers: {\n          ...result.headers,\n          'Content-Security-Policy': csp,\n          'X-Content-Type-Options': 'nosniff',\n          'Cache-Control': 'no-store',\n          'Referrer-Policy': 'no-referrer',\n          'Cross-Origin-Resource-Policy': 'same-origin',\n          'X-DNS-Prefetch-Control': 'off',\n          'Permissions-Policy':\n            'camera=(), microphone=(), geolocation=(), usb=(), serial=(), payment=(), display-capture=(), hid=()',\n        },\n      });\n    } catch {\n      return errorResponse(500, head);\n    }\n  });\n  return () => {\n    ses.protocol.unhandle('https');\n    // Keep the private session fail-closed after a plugin reload.\n    ses.webRequest.onBeforeRequest((_d, cb) => cb({ cancel: true }));\n    ses.removeListener('will-download', denyDownload);\n  };\n}\n\n// The renderer creates a blank guest. Inspect the actual preferences before\n// granting it a local URL. The API object stays in the privileged host.\nfunction start(hostId, root, config, trusted, notify) {\n  const host = webContents.fromId(hostId);\n  if (!host || host.hostWebContents || !host.getURL().startsWith('app://obsidian.md/'))\n    throw Error('Invalid host');\n  const id = identity(root);\n  const partition = (trusted ? 'persist:vhb-course-' : 'vault-html-static-') + id;\n  const origin = 'https://v-' + id + '.invalid';\n  const ses = session.fromPartition(partition, { cache: false });\n  let state = active.get(partition);\n  if (!state) {\n    state = { refs: 0, close: configure(ses, root, config, origin, trusted) };\n    active.set(partition, state);\n  }\n  state.refs++;\n  let closed = false;\n  const guests = new Set();\n  const checkResource = createReader(root, config);\n  function dispose() {\n    if (closed) return;\n    closed = true;\n    host.removeListener('destroyed', dispose);\n    host.removeListener('did-start-navigation', onHostNavigate);\n    for (const wc of guests) if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });\n    guests.clear();\n    if (--state.refs === 0) {\n      state.close();\n      active.delete(partition);\n    }\n  }\n  function onHostNavigate(_e, _url, inPlace, main) {\n    if (main && !inPlace) dispose();\n  }\n  host.once('destroyed', dispose);\n  host.on('did-start-navigation', onHostNavigate);\n  function bind(guestId) {\n    const wc = webContents.fromId(guestId);\n    if (\n      closed ||\n      !wc ||\n      wc.session !== ses ||\n      wc.hostWebContents !== host ||\n      wc.getType() !== 'webview' ||\n      guests.has(wc) ||\n      !['', 'about:blank'].includes(wc.getURL())\n    )\n      throw Error('Invalid webview');\n    const p = wc.getLastWebPreferences();\n    if (\n      !p.sandbox ||\n      !p.contextIsolation ||\n      !p.webSecurity ||\n      p.nodeIntegration ||\n      p.nodeIntegrationInSubFrames ||\n      p.nodeIntegrationInWorker ||\n      p.preload ||\n      p.webviewTag ||\n      p.allowRunningInsecureContent ||\n      p.javascript !== trusted\n    )\n      throw Error('Unsafe guest preferences');\n    guests.add(wc);\n    wc.once('destroyed', () => guests.delete(wc));\n    // The bootstrap document must never be a destination for the Back button.\n    wc.on('did-navigate', () => {\n      const h = wc.navigationHistory;\n      if (h.getActiveIndex() > 0 && h.getEntryAtIndex(0)?.url === 'about:blank') h.removeEntryAtIndex(0);\n    });\n    // CSP allows a popup *request* so that target=_blank links reach the\n    // handler below. It denies creation of every child window.\n    wc.on('will-prevent-unload', (event) => event.preventDefault());\n    let until = 0;\n    const gesture = () => {\n      until = Date.now() + 1600;\n    };\n    wc.on('before-mouse-event', (_e, d) => {\n      if (d.type === 'mouseDown' || d.type === 'mouseUp') gesture();\n    });\n    wc.on('before-input-event', (_e, d) => {\n      if (d.type === 'keyDown' && !d.isAutoRepeat && ['Enter', ' '].includes(d.key)) gesture();\n    });\n    wc.on('input-event', (_e, d) => {\n      if (d.type === 'touchEnd') gesture();\n    });\n    if (trusted) {\n      const code = '(' + watchPlainImages + ')(' + imageExtension + ')';\n      wc.on('dom-ready', () => {\n        if (!internal(wc.getURL(), origin)) return;\n        wc.executeJavaScriptInIsolatedWorld(1001, [{ code }])\n          .catch(() => {}); // Navigation may already have disposed this document.\n      });\n    }\n    async function preview(url) {\n      const result = await checkResource(new URL(url).pathname, null, true);\n      if (closed || wc.isDestroyed()) return;\n      if (result.status === 200 && result.headers['Content-Type'].startsWith('image/'))\n        notify(guestId, 'image', url);\n      else notify(guestId, 'blocked', 'Failed to open image in vault');\n    }\n    // Intercept both ordinary and target=_blank image links before any\n    // navigation. Keep the lesson's scroll, history and page state intact.\n    function imageRequest(url) {\n      if (!imageExtension.test(new URL(url).pathname)) return false;\n      if (Date.now() <= until) {\n        until = 0;\n        preview(url);\n      }\n      return true;\n    }\n    function external(url) {\n      if (closed || wc.isDestroyed()) return;\n      let u;\n      try {\n        u = new URL(url);\n      } catch {\n        return;\n      }\n      if (\n        Date.now() <= until &&\n        ['https:', 'http:'].includes(u.protocol) &&\n        !u.username &&\n        !u.password &&\n        u.href.length <= 4096\n      ) {\n        until = 0;\n        notify(guestId, 'external', u.href);\n      } else notify(guestId, 'blocked', 'Navigation outside the vault is blocked');\n    }\n    wc.on('will-frame-navigate', (e) => {\n      if (internal(e.url, origin)) {\n        if (e.isMainFrame && imageRequest(e.url)) e.preventDefault();\n        return;\n      }\n      e.preventDefault();\n      if (e.isMainFrame) external(e.url);\n    });\n    wc.setWindowOpenHandler(({ url }) => {\n      if (internal(url, origin)) {\n        if (!imageRequest(url) && Date.now() <= until)\n          setImmediate(() => {\n            if (!closed && !wc.isDestroyed()) wc.loadURL(url).catch(() => {});\n          });\n      } else external(url);\n      return { action: 'deny' };\n    });\n    return true;\n  }\n  return { partition, origin, bind, dispose };\n}\nmodule.exports = { identity, start };\n","highlights-preload.cjs":"'use strict';\n\n// Isolated world, no bridge to page JS. Do not rewrite the document's text\n// nodes: the lesson, its links and the Hebrew dictionary use those nodes too.\nif (process.isMainFrame && /^https:\\/\\/v-[0-9a-f]{32}\\.invalid$/.test(location.origin) &&\n    /(?:\\.html?|\\/)$/i.test(location.pathname)) {\n  const { ipcRenderer } = require('electron');\n  window.addEventListener('wheel', (event) => {\n    if (!event.isTrusted) return;\n    if (event.ctrlKey) {\n      ipcRenderer.sendToHost('dnarts:pinch', event.deltaY);\n      return;\n    }\n    if (Math.abs(event.deltaX) >= 8 && Math.abs(event.deltaX) >= Math.abs(event.deltaY) * 2.6) {\n      let el = event.target instanceof Element ? event.target : null;\n      while (el && el !== document.body) {\n        if (el.scrollWidth > el.clientWidth + 4) {\n          const ox = getComputedStyle(el).overflowX;\n          if (ox === 'auto' || ox === 'scroll') return;\n        }\n        el = el.parentElement;\n      }\n      ipcRenderer.sendToHost('dnarts:hswipe', event.deltaX, event.deltaY);\n    }\n  }, { passive: true, capture: true });\n  const init = () => installMarker(ipcRenderer);\n  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, {once:true});\n  else init();\n}\n\nfunction installMarker(ipc) {\n  if (!document.body || !CSS.highlights || !window.Highlight) return;\n  const key = 'vhb-marker';\n  const channel = 'vhb:highlights';\n  const excluded = 'script,style,noscript,template,svg,canvas,textarea,select,input,button,' +\n    '[contenteditable]:not([contenteditable=\"false\"]),[role=\"textbox\"],#qa-he-dictionary,[data-vhb-marker]';\n  let marks = [], painted = [], ready = false, saving = false, operation;\n  let restored = false, repaintTimer, tipTimer;\n  const strikeKey = 'vhb-strike', noteKey = 'vhb-comment';\n  const style = document.createElement('style');\n  style.textContent = `\n    ::highlight(vhb-marker){background-color:rgba(242,201,76,.18);text-decoration-line:underline;text-decoration-color:#f2c94c;text-decoration-thickness:2px;text-underline-offset:2px}\n  `;\n  document.head.append(style);\n  const host = document.createElement('div');\n  host.setAttribute('data-vhb-marker','');\n  host.style.cssText = 'all:initial!important;display:none!important;position:fixed!important;z-index:2147483647!important;' +\n    'width:max-content!important;height:max-content!important;pointer-events:auto!important;user-select:none!important;' +\n    'isolation:isolate!important;line-height:1!important;direction:ltr!important;';\n  const shadow = host.attachShadow({mode:'closed'});\n  shadow.innerHTML = `<style>\n    *{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}\n    [hidden]{display:none!important}\n    button{cursor:pointer;color:#fff;background:none;border:0;padding:0}\n    button:disabled{opacity:.5;cursor:default}\n    button:focus-visible{outline:2px solid #87caff;outline-offset:-2px}\n    button:active:not(:disabled){transform:scale(.95)}\n    .tools,.note,output{background:#17191d;color:#f8f9fb;box-shadow:0 4px 16px #0005,0 0 0 1px #84868a;border-radius:11px}\n    .tools{height:38px;display:flex;gap:3px;align-items:center}\n    .tools button{width:38px;height:38px;display:grid;place-items:center;border-radius:10px}\n    .tools button:hover{background:#3d4047}\n    svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8;pointer-events:none}\n    #yellow{color:#ffe36b}\n    #strike svg{background:#f0eee5;border-radius:6px;color:#000;padding:1px}\n    #comment{color:#91cdff}\n    #erase{color:#ffd6c7}\n    .note{width:min(315px,calc(100vw - 12px));padding:13px;max-height:calc(100vh - 12px);overflow:auto}\n    header,footer{display:flex;align-items:center;gap:8px}\n    header{margin-bottom:10px;color:#a7d5ff;font-weight:600}\n    header svg{width:18px;height:18px}\n    textarea{width:100%;min-height:58px;height:min(112px,33vh);max-height:48vh;display:block;\n      padding:9px;border:1px solid #5b6372;resize:vertical;border-radius:7px;\n      background:#23272e;color:white;font-size:15px;user-select:text}\n    textarea:focus{outline:1px solid #8dcbff}\n    textarea::placeholder{color:#adb6c3}\n    footer{flex-direction:column;align-items:stretch;margin-top:11px;gap:8px}\n    footer button{min-height:30px;background:#353941;border-radius:6px;padding:4px 10px;font-weight:500;white-space:nowrap}\n    footer button:hover{filter:brightness(1.2)}\n    .dels{display:flex;gap:8px;justify-content:flex-start}\n    .actions{display:flex;gap:6px;justify-content:flex-end}\n    #delete,#delete-comment{color:#ffb4ab;background:transparent;padding:4px 6px}\n    #save{background:#a3d7ff;color:#102033}\n    .error{color:#ffc4b3;margin-top:8px}\n    output{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);padding:10px 15px;\n      width:max-content;max-width:80vw;font:14px/1.4 system-ui;text-align:center}\n    </style>\n    <div class=\"tools\" role=\"group\" aria-label=\"Annotations\">\n      <button id=\"erase\" title=\"Remove annotation\" aria-label=\"Remove annotation\" hidden>\n        <svg viewBox=\"0 0 24 24\"><path d=\"M9 20H6l-4-4a2 2 0 0 1 0-3L13 2a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-9 9H9ZM7 8l10 10M12 20h10\"/></svg>\n      </button>\n      <button id=\"yellow\" title=\"Highlight\" aria-label=\"Highlight\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"m13 3 8 8-8 8-8-8zM5 11l-1 5 4 4 5-1M5 17l-3 3h6\"/><path d=\"M3 22h18\" stroke-width=\"2.6\"/></svg>\n      </button>\n      <button id=\"strike\" title=\"Strikethrough\" aria-label=\"Strikethrough\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M5 19 11 5h2l6 14M8 15h8\" stroke-width=\"1.6\"/><path d=\"M2 13Q9 10 14 11T22 9\" stroke-width=\"2.8\"/></svg>\n      </button>\n      <button id=\"comment\" title=\"Comment\" aria-label=\"Comment\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>\n      </button>\n    </div>\n    <section class=\"note\" role=\"dialog\" aria-label=\"Comment\" hidden>\n      <header><svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>Comment</header>\n      <textarea dir=\"auto\" maxlength=\"8000\" placeholder=\"Write a note…\" aria-label=\"Comment text\"></textarea>\n      <div class=\"error\" role=\"alert\" hidden></div>\n      <footer><div class=\"dels\"><button id=\"delete\">Delete Note</button><button id=\"delete-comment\">Delete Comment</button></div><div class=\"actions\"><button id=\"cancel\">Cancel</button><button id=\"save\" title=\"Save (⌘ + Enter)\">Save</button></div></footer>\n    </section>\n    <output role=\"status\" hidden></output>`;\n  document.documentElement.append(host);\n  const $ = s=>shadow.querySelector(s);\n  const tools=$('.tools'), editor=$('.note'), text=$('textarea'), tip=$('output'), error=$('.error');\n  function hide() {\n    clearTimeout(tipTimer);\n    operation = null;\n    editor.hidden = true;\n    text.value='';\n    host.style.setProperty('display','none','important');\n  }\n  function message(value) {\n    if (!editor.hidden) {error.textContent=value;error.hidden=false;return;}\n    hide();\n    tools.hidden = true;\n    tip.hidden = false;\n    tip.textContent = value;\n    host.style.setProperty('display','contents','important');\n    tipTimer = setTimeout(hide, 4000);\n  }\n  function place() {\n    if (!operation) return;\n    const {range,x,y} = operation;\n    const rects = [...range.getClientRects()].filter(r=>r.width && r.height);\n    const distance = r=>Math.abs((r.top+r.bottom)/2-y);\n    const line = rects.length ? rects.reduce((a,b)=>distance(a)<=distance(b) ? a : b) : range.getBoundingClientRect();\n    const width = document.documentElement.clientWidth;\n    const gap = 8, margin = 5;\n    const {width:w,height:h}=host.getBoundingClientRect();\n    let left = x-w/2, top = line.top-gap-h;\n    if (top<margin && editor.hidden) {\n      const mid = (line.top+line.bottom)/2;\n      const row = rects.filter(r=>r.top<=mid && r.bottom>=mid);\n      const right = Math.max(line.right,...row.map(r=>r.right))+gap;\n      const before = Math.min(line.left,...row.map(r=>r.left))-gap-w;\n      if (right+w+margin<=width && (before<margin || right-x<x-before-w)) left=right;\n      else if (before>=margin) left=before;\n      else left=x<width/2 ? x+gap : x-gap-w;\n    } else if (top<margin) top=line.bottom+gap;\n    const clamp = (p, bound, size) => Math.max(margin,Math.min(bound-size-margin,p));\n    host.style.setProperty('left',clamp(left,width,w)+'px','important');\n    host.style.setProperty('top',clamp(top,innerHeight,h)+'px','important');\n  }\n  function show(range, event, action) {\n    hide();\n    const rect=range.getClientRects()[0] || range.getBoundingClientRect();\n    operation = {...action,range:range.cloneRange(),x:event?.clientX ?? (rect.left+rect.right)/2,\n      y:event?.clientY ?? (rect.top+rect.bottom)/2};\n    const {visual,onlyErase,comment}=action;\n    $('#erase').hidden=!visual;\n    $('#yellow').hidden=onlyErase || !!(visual && !visual.kind);\n    $('#strike').hidden=onlyErase || visual?.kind==='strike';\n    $('#comment').hidden=!!onlyErase;\n    $('#comment').title=comment ? 'Open comment' : 'Add comment';\n    tip.hidden=true;\n    tools.hidden=false;\n    host.style.setProperty('display','block','important');\n    place();\n  }\n  function openComment() {\n    tools.hidden=true;\n    editor.hidden=false;\n    error.hidden=true;\n    text.value=operation.comment?.note || '';\n    const m=operation.comment;\n    $('#delete').hidden=!m || m.kind==='comment';\n    $('#delete-comment').hidden=!m?.note;\n    $('.dels').hidden=$('#delete').hidden && $('#delete-comment').hidden;\n    $('#save').disabled=!text.value.trim();\n    place();\n    getSelection()?.removeAllRanges();\n    text.focus({preventScroll:true});\n    text.setSelectionRange(text.value.length,text.value.length);\n  }\n  // UTF-16 offsets match native Range offsets. Short quotes on both sides\n  // resynchronise after preceding text changes and disambiguate repetitions.\n  function indexText() {\n    const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);\n    const nodes = [];\n    let text = '';\n    for (let n=walker.nextNode();n;n=walker.nextNode()) {\n      if (!n.length || n.parentElement?.closest(excluded)) continue;\n      nodes.push({n,offset:text.length});\n      text += n.data;\n    }\n    return {nodes,text};\n  }\n  function locate(mark,text) {\n    const {quote,start,prefix,suffix} = mark;\n    if (text.startsWith(quote,start) && text.slice(Math.max(0,start-prefix.length),start)===prefix &&\n        text.slice(start+quote.length,start+quote.length+suffix.length)===suffix) return start;\n    let best=-1, score=-1, tied=false;\n    for (let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+1)) {\n      let left=0,right=0;\n      while (left<prefix.length && text[at-left-1]===prefix[prefix.length-left-1]) left++;\n      while (right<suffix.length && text[at+quote.length+right]===suffix[right]) right++;\n      if (left+right>score) {best=at;score=left+right;tied=false;}\n      else if (left+right===score) tied=true;\n    }\n    return tied ? -1 : best;\n  }\n\n  // Each line is drawn from live text rectangles. No markup or coordinates\n  // are saved in the lesson. The same id gives the same ink on every redraw.\n  const ink=document.createElement('div');\n  ink.setAttribute('data-vhb-ink','');\n  ink.setAttribute('aria-hidden','true');\n  ink.style.cssText='all:initial!important;position:fixed!important;inset:0!important;display:block!important;'+\n    'pointer-events:none!important;z-index:2147483645!important;overflow:hidden!important;contain:strict!important';\n  const surface=ink.attachShadow({mode:'closed'});\n  const ns='http://www.w3.org/2000/svg';\n  const sheet=document.createElementNS(ns,'svg');\n  sheet.setAttribute('width','100%');\n  sheet.setAttribute('height','100%');\n  sheet.style.cssText='display:block;pointer-events:none';\n  surface.append(sheet);\n  document.documentElement.append(ink);\n  let frame=0, inkMarks=[];\n  function scheduleInk() {\n    if (!frame && inkMarks.length) frame=requestAnimationFrame(drawInk);\n  }\n  function lineBoxes(parts) {\n    const boxes=[];\n    for (const piece of parts) {\n      if (!piece.startContainer.isConnected) continue;\n      for (const r of piece.getClientRects()) {\n        if (r.width<.3 || !r.height || r.bottom<=0 || r.top>=innerHeight || r.right<=0 || r.left>=innerWidth) continue;\n        const mid=r.top+r.height/2;\n        const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;\n        const above=document.elementFromPoint(x,Math.min(innerHeight-1,Math.max(0,mid)));\n        const parent=piece.startContainer.parentElement;\n        if (above && parent && !above.contains(parent) && !parent.contains(above)) continue;\n        boxes.push({x:r.left,end:r.right,y:mid,h:r.height});\n      }\n    }\n    // Visual order may be opposite to DOM order in bilingual paragraphs.\n    boxes.sort((a,b)=>a.y-b.y);\n    const rows=[];\n    for (const box of boxes) {\n      const row=rows.at(-1);\n      if (row && Math.abs(row[0].y-box.y)<Math.min(row[0].h,box.h)*.42) row.push(box);\n      else rows.push([box]);\n    }\n    const lines=[];\n    for (const row of rows) {\n      let last;\n      for (const box of row.sort((a,b)=>a.x-b.x)) {\n        if (last && box.x-last.end<Math.max(3,box.h*.3)) {\n          last.end=Math.max(last.end,box.end);\n          if (box.h>last.h) {last.h=box.h;last.y=box.y;}\n        } else {\n          last=box;\n          lines.push(box);\n        }\n      }\n    }\n    return lines;\n  }\n  function stroke({x,end,y,h}, id) {\n    let seed=parseInt(id.slice(0,8),16);\n    const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)-.5;\n    const weight=Math.min(5.6,Math.max(2.05,h*.135));\n    const length=end-x+2, count=Math.max(3,Math.ceil(length/9));\n    const upper=[], lower=[];\n    const phase=6*rnd(), tilt=rnd()*Math.min(.19*h,length*.05);\n    for (let i=0;i<=count;i++) {\n      const t=i/count;\n      const px=x-1+t*length;\n      const py=y+tilt*(t-.5)+weight*(.23*Math.sin(t*length/24+phase)+.28*rnd());\n      const radius=weight*(.53+.22*rnd()) * (i===0 || i===count ? .48 : 1);\n      upper.push(px.toFixed(1)+' '+(py-radius).toFixed(1));\n      lower.push(px.toFixed(1)+' '+(py+radius).toFixed(1));\n    }\n    return 'M'+upper.concat(lower.reverse()).join('L')+'Z';\n  }\n  function badge(box, color) {\n    const cx=Math.min(innerWidth-7,box.end+5), cy=Math.max(7,box.y-box.h*.32);\n    const g=document.createElementNS(ns,'g');\n    const c=document.createElementNS(ns,'circle');\n    c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r','4.5');\n    c.setAttribute('fill',color);c.setAttribute('stroke','#17191d');c.setAttribute('stroke-width','1.2');\n    const l=document.createElementNS(ns,'path');\n    l.setAttribute('d','M'+(cx-2)+' '+cy+'h4');\n    l.setAttribute('stroke','#17191d');l.setAttribute('stroke-width','1.2');l.setAttribute('stroke-linecap','round');\n    g.append(c,l);\n    return g;\n  }\n  function drawInk() {\n    frame=0;\n    const lines=document.createDocumentFragment();\n    for (const {mark,parts} of inkMarks) {\n      const boxes=lineBoxes(parts);\n      for (const box of boxes) {\n        if (mark.kind==='comment') {\n          const path=document.createElementNS(ns,'path');\n          path.setAttribute('d','M'+box.x+' '+(box.y+box.h*.47)+'H'+box.end);\n          path.setAttribute('stroke','#368ee5');\n          path.setAttribute('stroke-width','2.1');\n          path.setAttribute('stroke-dasharray','2 4');\n          path.setAttribute('stroke-linecap','round');\n          path.setAttribute('fill','none');\n          lines.append(path);\n        } else if (mark.kind==='strike') {\n          const path=document.createElementNS(ns,'path');\n          path.setAttribute('d',stroke(box,mark.id));\n          path.setAttribute('fill','#000');\n          // A hairline rim separates real black ink from a dark background.\n          path.setAttribute('stroke','rgba(255,255,246,.66)');\n          path.setAttribute('stroke-width','1.45');\n          path.setAttribute('stroke-linejoin','round');\n          path.setAttribute('paint-order','stroke fill');\n          lines.append(path);\n        }\n      }\n      if (mark.note && mark.kind!=='comment' && boxes.length) {\n        lines.append(badge(boxes[0],mark.kind==='strike'?'#368ee5':'#f2c94c'));\n      }\n    }\n    sheet.replaceChildren(lines);\n  }\n  function paint() {\n    painted=[];\n    const groups=new Map([[key,new Highlight()],[strikeKey,new Highlight()],[noteKey,new Highlight()]]);\n    if (marks.length) {\n      const {nodes,text}=indexText();\n      for (const mark of marks) {\n        const start=locate(mark,text);\n        if (start<0) continue;\n        const end=start+mark.quote.length;\n        const first=nodes.findIndex(({n,offset})=>offset+n.length>start);\n        const last=nodes.findIndex(({n,offset})=>offset+n.length>=end);\n        if (first<0 || last<0) continue;\n        const range=document.createRange();\n        range.setStart(nodes[first].n,start-nodes[first].offset);\n        range.setEnd(nodes[last].n,end-nodes[last].offset);\n        const parts=[];\n        if (mark.kind || mark.note) {\n          for (let i=first;i<=last;i++) {\n            const {n,offset}=nodes[i];\n            const r=document.createRange();\n            r.setStart(n,Math.max(0,start-offset));\n            r.setEnd(n,Math.min(n.length,end-offset));\n            parts.push(r);\n          }\n        }\n        groups.get(mark.kind==='comment'?noteKey:mark.kind==='strike'?strikeKey:key).add(range);\n        painted.push({mark,range,start,end,parts});\n      }\n    }\n    for (const [name,group] of groups) {\n      if (group.size) CSS.highlights.set(name,group);\n      else CSS.highlights.delete(name);\n    }\n    inkMarks=painted.filter(item=>item.parts.length);\n    if (inkMarks.length) scheduleInk();\n    else sheet.replaceChildren();\n  }\n  async function sync(next) {\n    if (saving) return false;\n    saving=true;\n    try {\n      const result=await ipc.invoke(channel,next ? 'save':'load',next);\n      if (!result?.ok) throw Error('Storage unavailable');\n      if (!next && ready && JSON.stringify(marks)===JSON.stringify(result.marks)) return true;\n      marks=result.marks;\n      ready=true;\n      paint();\n      return true;\n    } catch {\n      message(next?'Failed to save annotation. Please try again.':'Failed to load annotations.');\n      return false;\n    } finally {\n      saving=false;\n    }\n  }\n  function anchor(source,start,end) {\n    return {id:crypto.randomUUID(),start,quote:source.slice(start,end),\n      prefix:source.slice(Math.max(0,start-48),start),suffix:source.slice(end,end+48)};\n  }\n  function selected(event) {\n    if (!ready || saving || !editor.hidden || document.activeElement?.closest('textarea,input,[contenteditable=\"true\"]')) return;\n    const s=getSelection();\n    if (!s || s.isCollapsed || !s.rangeCount || !s.toString().trim()) return;\n    const range=s.getRangeAt(0);\n    const {nodes,text:source}=indexText();\n    let start,end;\n    for (const {n,offset} of nodes) {\n      if (!range.intersectsNode(n)) continue;\n      const lo=n===range.startContainer ? range.startOffset : 0;\n      const hi=n===range.endContainer ? range.endOffset : n.length;\n      if (hi<=lo) continue;\n      start ??= offset+lo;\n      end=offset+hi;\n    }\n    if (start===undefined) return;\n    while (start<end && /\\s/.test(source[start])) start++;\n    while (end>start && /\\s/.test(source[end-1])) end--;\n    if (end<=start) return;\n    if (end-start>65536) return message('Select a shorter text fragment.');\n    const inside=painted.filter(p=>p.start<=start && p.end>=end);\n    const visual=inside.find(p=>p.mark.kind!=='comment')?.mark;\n    const comment=inside.find(p=>p.mark.kind==='comment')?.mark;\n    show(range,event,{source,start,end,visual,comment});\n  }\n  // Preserve neighbouring text and independent comments when changing only\n  // a portion of a highlight. New ids keep edits compatible with stale tabs.\n  function visualEdit(op,tool) {\n    if (op.onlyErase) return marks.filter(m=>m.id!==op.visual.id);\n    const {source,start,end}=op;\n    const kept=[], replaced=new Set();\n    for (const p of painted) {\n      if (p.mark.kind==='comment' || p.end<=start || p.start>=end) continue;\n      replaced.add(p.mark.id);\n      for (const [a,b] of [[p.start,start],[end,p.end]]) {\n        if (a>=b || !source.slice(a,b).trim()) continue;\n        const fragment=anchor(source,a,b);\n        if (p.mark.kind) fragment.kind=p.mark.kind;\n        kept.push(fragment);\n      }\n    }\n    if (tool!=='erase') {\n      const addition=anchor(source,start,end);\n      if (tool==='strike') addition.kind='strike';\n      kept.push(addition);\n    }\n    return marks.filter(m=>!replaced.has(m.id)).concat(kept);\n  }\n  async function act(tool) {\n    const op=operation;\n    if (!op || saving) return;\n    if (tool==='cancel') {hide();return;}\n    if (tool==='comment') {openComment();return;}\n    if (tool==='save' || tool==='delete' || tool==='delete-comment') {\n      const note=text.value.trim();\n      if (tool==='save' && !note) return;\n      if ((tool==='delete' || tool==='delete-comment') && !op.comment) return;\n      const next=marks.filter(m=>m.id!==op.comment?.id);\n      if (tool==='save') {\n        if (op.comment) {\n          const updated={id:crypto.randomUUID(),start:op.comment.start,quote:op.comment.quote,\n            prefix:op.comment.prefix,suffix:op.comment.suffix,note};\n          if (op.comment.kind) updated.kind=op.comment.kind;\n          next.push(updated);\n        } else {\n          const base=anchor(op.source,op.start,op.end);\n          next.push({...base,kind:'comment',note});\n        }\n      } else if (tool==='delete-comment' && op.comment.kind!=='comment') {\n        const stripped={id:crypto.randomUUID(),start:op.comment.start,quote:op.comment.quote,\n          prefix:op.comment.prefix,suffix:op.comment.suffix};\n        if (op.comment.kind) stripped.kind=op.comment.kind;\n        next.push(stripped);\n      }\n      text.readOnly=true;\n      const ok=await sync(next);\n      text.readOnly=false;\n      if (ok && operation===op) hide();\n      return;\n    }\n    if (!['erase','yellow','strike'].includes(tool)) return;\n    const next=visualEdit(op,tool);\n    const created=(tool==='yellow'||tool==='strike')?next.at(-1):null;\n    hide();\n    getSelection()?.removeAllRanges();\n    const ok=await sync(next);\n    if (ok && created) {\n      const entry=painted.find(p=>p.mark.id===created.id);\n      if (entry) {show(entry.range,null,{comment:entry.mark,visual:entry.mark});openComment();}\n    }\n  }\n  // The closed shadow root keeps comments out of the lesson's markup.\n  for (const type of ['pointerdown','mousedown','pointerup','mouseup','dblclick','keyup','input','paste','copy','cut']) {\n    shadow.addEventListener(type,e=>{\n      e.stopPropagation();\n      if (type==='mousedown' && e.target.closest('button')) e.preventDefault();\n    });\n  }\n  shadow.addEventListener('click',e=>{\n    e.stopPropagation();\n    const b=e.target.closest('button');\n    if (b && e.isTrusted) {e.preventDefault();act(b.id);}\n  });\n  text.addEventListener('input',()=>{$('#save').disabled=!text.value.trim();});\n  shadow.addEventListener('keydown',e=>{\n    e.stopPropagation();\n    if (e.key==='Escape') {e.preventDefault();hide();}\n    else if ((e.ctrlKey || e.metaKey) && e.key==='Enter' && !e.isComposing && !editor.hidden) {\n      e.preventDefault();act('save');\n    }\n  });\n  function dirty() {return !editor.hidden && text.value!==(operation?.comment?.note || '');}\n  window.addEventListener('pointerdown',e=>{\n    if (e.target!==host && !dirty()) hide();\n  },true);\n  window.addEventListener('mouseup',e=>{\n    if (e.isTrusted && e.button===0 && !e.target.closest?.(excluded)) selected(e);\n  },true);\n  window.addEventListener('click',e=>{\n    if (!e.isTrusted || e.button!==0 || !editor.hidden || !getSelection()?.isCollapsed ||\n        e.detail!==1 || e.altKey || e.target.closest?.(excluded+',a,summary,label,[role=\"button\"],[onclick]')) return;\n    const hits=painted.filter(p=>Array.from(p.range.getClientRects()).some(r=>\n      e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom));\n    const annotated=hits.find(p=>p.mark.kind==='comment' || p.mark.note);\n    if (annotated) {\n      e.stopImmediatePropagation();\n      show(annotated.range,e,{comment:annotated.mark,visual:annotated.mark});\n      openComment();\n      return;\n    }\n    if (e.target.closest?.('[lang|=\"he\"]') && document.getElementById('qa-he-dictionary')) return;\n    if (hits.length) {\n      e.stopImmediatePropagation();\n      show(hits[0].range,e,{comment:hits[0].mark,visual:hits[0].mark,onlyErase:true});\n      openComment();\n    }\n  },true);\n  window.addEventListener('keydown',e=>{if (e.target!==host && e.key==='Escape') hide();},true);\n  window.addEventListener('keyup',e=>{if (e.target!==host && (e.shiftKey || e.key==='Shift')) selected();},true);\n  window.addEventListener('scroll',()=>{\n    if (operation && editor.hidden) hide();\n    scheduleInk();\n  },true);\n  window.addEventListener('resize',()=>{\n    if (editor.hidden) hide(); else place();\n    scheduleInk();\n  });\n  new ResizeObserver(scheduleInk).observe(document.body);\n  document.fonts?.addEventListener('loadingdone',scheduleInk);\n  document.addEventListener('load',scheduleInk,true);\n  new MutationObserver(changes=>{\n    if (!marks.length || !ready || saving) return;\n    scheduleInk();\n    if (!changes.some(r=>r.type!=='attributes')) return;\n    clearTimeout(repaintTimer);\n    repaintTimer=setTimeout(paint,160);\n  }).observe(document.body,{subtree:true,childList:true,characterData:true,\n    attributes:true,attributeFilter:['class','style','hidden','open','dir']});\n  new MutationObserver(scheduleInk).observe(document.documentElement,{attributes:true});\n  window.addEventListener('pageshow',e=>{if(e.persisted) sync();});\n  window.addEventListener('focus',()=>{if(restored && !operation) sync();});\n  // A peer may have updated this lesson while its tab stayed in front.\n  setInterval(()=>{\n    if(restored && !operation && !saving && !document.hidden &&\n        getSelection()?.isCollapsed !== false) sync();\n  },5000);\n  sync().then(()=>{restored=true;});\n}\n","png-drag.cjs":"'use strict';\n\n// Electron main process. Extend the existing guarded session without exposing\n// IPC, host paths or a Node bridge to the lesson's scripts.\nconst { session, webContents, nativeImage } = require('electron');\nconst fs = require('node:fs');\nconst os = require('node:os');\nconst path = require('node:path');\nconst engine = require('./engine.cjs');\nconst { createReader } = require('./resources.cjs');\nconst preloads = new Map();\nconst exportsByPath = new Map();\nconst channel = 'vhb:png-drag';\n\nfunction addPreload(ses, origin) {\n  let slot = preloads.get(ses);\n  if (!slot) {\n    const filePath = path.join(__dirname, 'png-preload.cjs');\n    if (!fs.lstatSync(filePath).isFile()) throw Error('Invalid viewer preload');\n    const id = ses.registerPreloadScript({ type: 'frame', filePath, matches: [origin + '/*'] });\n    slot = { id, count: 0 };\n    preloads.set(ses, slot);\n  }\n  slot.count++;\n  return () => {\n    if (--slot.count === 0) {\n      ses.unregisterPreloadScript(slot.id);\n      preloads.delete(ses);\n    }\n  };\n}\n\nfunction temporaryPng(url, bytes) {\n  const stem = decodeURIComponent(url.pathname.split('/').pop()).normalize('NFC')\n    .replace(/\\.svg$/i, '').replace(/[^\\p{L}\\p{N} _-]/gu, '_').slice(0, 62) || 'image';\n  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vhb-png-'));\n  const file = path.join(dir, stem + '.png');\n  const expire = () => {\n    exportsByPath.delete(file);\n    try { fs.unlinkSync(file); } catch {}\n    try { fs.rmdirSync(dir); } catch {}\n  };\n  try {\n    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });\n    exportsByPath.set(file, url.href);\n    setTimeout(expire, 20 * 60 * 1000).unref();\n    return file;\n  } catch (err) {\n    expire();\n    throw err;\n  }\n}\n\nfunction start(hostId, root, config, trusted, notify) {\n  const base = engine.start(hostId, root, config, trusted, notify);\n  const host = webContents.fromId(hostId);\n  const read = createReader(root, config);\n  const origin = base.origin;\n  let removePreload;\n  try {\n    removePreload = addPreload(session.fromPartition(base.partition), origin);\n  } catch (error) {\n    base.dispose();\n    throw error;\n  }\n  let closed = false;\n  function dispose() {\n    if (closed) return;\n    closed = true;\n    host.removeListener('destroyed', dispose);\n    host.removeListener('did-start-navigation', navigating);\n    removePreload();\n    base.dispose();\n  }\n  function navigating(_e, _url, inPlace, main) {\n    if (main && !inPlace) dispose();\n  }\n  host.once('destroyed', dispose);\n  host.on('did-start-navigation', navigating);\n\n  function bind(id) {\n    if (!base.bind(id)) return false;\n    const wc = webContents.fromId(id);\n    let busy = false;\n    wc.ipc.on(channel, async (event, src, encoded) => {\n      if (busy || closed || wc.isDestroyed() || event.senderFrame !== wc.mainFrame ||\n          typeof src !== 'string' || src.length > 8192 || typeof encoded !== 'string' ||\n          encoded.length > 24 * 1024 * 1024) return;\n      busy = true;\n      try {\n        const url = new URL(src);\n        const frame = event.senderFrame;\n        if (new URL(frame.url).origin !== origin || url.origin !== origin ||\n            url.username || url.password || !/\\.svg$/i.test(url.pathname)) return;\n        const info = await read(url.pathname, null, true);\n        if (closed || wc.isDestroyed() || wc.mainFrame !== frame || host.isDestroyed()) return;\n        if (info.status !== 200 || info.headers['Content-Type'] !== 'image/svg+xml')\n          throw Error('Missing source');\n        const bytes = Buffer.from(encoded, 'base64');\n        if (bytes.length < 33 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||\n            bytes.readUInt32BE(16) > 4096 || bytes.readUInt32BE(20) > 4096) throw Error('Invalid PNG');\n        const image = nativeImage.createFromBuffer(bytes);\n        if (image.isEmpty()) throw Error('Empty PNG');\n        const { width, height } = image.getSize();\n        const icon = image.resize(width > height ? { width: 96 } : { height: 96 });\n        const file = temporaryPng(url, bytes);\n        host.startDrag({ file, icon });\n      } catch {\n        if (!closed && !wc.isDestroyed())\n          notify(id, 'blocked', 'Open the diagram and click \"Copy PNG\".');\n      } finally {\n        busy = false;\n      }\n    });\n    return true;\n  }\n\n  function originalURL(file) {\n    if (closed || typeof file !== 'string' || !path.isAbsolute(file)) return;\n    const src = exportsByPath.get(file.normalize('NFC'));\n    if (src?.startsWith(origin + '/')) return src;\n  }\n  return { partition: base.partition, origin, bind, dispose, originalURL };\n}\nmodule.exports = { start, identity: engine.identity };\n","png-preload.cjs":"'use strict';\n\n// Sandboxed, isolated preload for this viewer's partition only. No page API.\nif (process.isMainFrame && /^https:\\/\\/v-[0-9a-f]{32}\\.invalid$/.test(location.origin)) {\n  const { ipcRenderer } = require('electron');\n  let pressed;\n  window.addEventListener('pointerdown', e => {\n    pressed = e.isTrusted && e.isPrimary && e.button === 0 && e.target instanceof HTMLImageElement\n      ? e.target : null;\n  }, true);\n  window.addEventListener('pointerup', () => { pressed = null; }, true);\n  window.addEventListener('dragstart', e => {\n    if (!e.isTrusted || e.defaultPrevented || !e.dataTransfer) return;\n    // Chromium may choose the enclosing link instead of its thumbnail.\n    const img = e.target instanceof HTMLImageElement ? e.target :\n      e.target instanceof HTMLAnchorElement && pressed && e.target.contains(pressed) ? pressed : null;\n    pressed = null;\n    if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;\n    const src = new URL(img.currentSrc || img.src, location.href);\n    if (src.origin !== location.origin || !/\\.svg$/i.test(src.pathname)) return;\n    try {\n      const w = img.naturalWidth, h = img.naturalHeight;\n      const scale = Math.min(4096/w, 4096/h, Math.sqrt(8000000/(w*h)), Math.max(1,1440/w));\n      const canvas = document.createElement('canvas');\n      canvas.width = Math.max(1, Math.round(w*scale));\n      canvas.height = Math.max(1, Math.round(h*scale));\n      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);\n      const png = canvas.toDataURL('image/png');\n      if (!png.startsWith('data:image/png;base64,') || png.length > 24*1024*1024) return;\n      // A native file drag replaces the browser's SVG link drag.\n      ipcRenderer.send('vhb:png-drag', src.href, png.slice(22));\n      e.preventDefault();\n      e.stopImmediatePropagation();\n    } catch {\n      // Keep the standard drag for images whose pixels are inaccessible.\n    }\n  }, true);\n}\n","progress.cjs":"'use strict';\n// Local review tool, run explicitly. No Obsidian or Electron dependency.\nconst fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');\nconst vault=path.resolve(__dirname,'../../..');\nconst root=path.join(__dirname,'progress');\nconst read=f=>fs.readFileSync(f,'utf8');\nconst hash=s=>crypto.createHash('sha256').update(s).digest('hex');\nconst digest=v=>hash(JSON.stringify(v));\nconst args=process.argv.slice(2);\nconst filter=args.find(a=>/^QA-\\d{2,4}$/.test(a));\nconst since=args.find(a=>a.startsWith('--since='))?.slice(8);\nif(args.some(a=>a!==filter&&a!=='--since='+since)||since!==undefined&&!Number.isFinite(Date.parse(since)))\n  throw Error('progress.cjs [QA-02] [--since=2026-12-17T00:00:00+02:00]');\nfunction folder(dir){\n  if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});\n  if(!fs.lstatSync(dir).isDirectory())throw Error('Invalid directory '+dir);\n}\nfunction write(file,value,snapshot=false){\n  const text=JSON.stringify(value,null,2)+'\\n';\n  if(snapshot)return fs.writeFileSync(file,text,{flag:'wx',mode:0o600});\n  if(fs.existsSync(file)&&read(file)===text)return;\n  const tmp=file+'.'+crypto.randomUUID()+'.tmp';\n  fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600});\n  fs.renameSync(tmp,file);\n}\nconst warnings=[];\nfunction json(f){\n  try{return JSON.parse(read(f))}\n  catch{warnings.push('Read error: '+path.relative(__dirname,f));return null}\n}\nfunction diff(before,after){\n  const a=new Map(before.map(m=>[m.id,m])),b=new Map(after.map(m=>[m.id,m]));\n  return {added:after.filter(m=>!a.has(m.id)),removed:before.filter(m=>!b.has(m.id)),\n    edited:after.filter(m=>a.has(m.id)&&digest(a.get(m.id))!==digest(m)).map(m=>({before:a.get(m.id),after:m}))};\n}\nfolder(root);\nconst entries=fs.readdirSync(vault).sort();\nconst positions=json(path.join(__dirname,'data.json'))?.scrollPositions||{};\nconst highlights=path.join(__dirname,'highlights');\nconst sources=fs.existsSync(highlights)?fs.readdirSync(highlights):[];\nfor(const name of [...sources,...fs.readdirSync(__dirname)])if(name.includes('sync-conflict'))warnings.push('Sync conflict: '+name);\nconst index={version:1,lessons:{},warnings};\nfor(const file of entries.filter(n=>/^QA-\\d{2,4}\\.html$/.test(n))){\n  const lesson=file.slice(0,-5),dir=path.join(root,lesson);\n  const stem=hash('/'+file), source=stem+'.json';\n  const sourceFiles=sources.filter(n=>n===source||(n.startsWith(stem)&&/^-[a-f0-9]{32}\\.json$/.test(n.slice(stem.length)))).sort();\n  const notes=entries.filter(n=>n.endsWith('.md')&&(n===lesson+'.md'||n.startsWith(lesson+' ')));\n  const scroll=positions[file]||null;\n  if(!sourceFiles.length&&!notes.length&&!scroll&&!fs.existsSync(dir))continue;\n  folder(dir);\n  const htmlSha256=hash(read(path.join(vault,file)).replace(/^\\uFEFF/,'').replace(/\\r\\n/g,'\\n'));\n  const history=[];\n  for(const name of fs.readdirSync(dir).sort()){\n    if(!name.endsWith('.json')||name==='current.json')continue;\n    if(name.includes('sync-conflict')){warnings.push(lesson+' '+name);continue}\n    const event=json(path.join(dir,name));\n    if(event?.file!==file||!event.at||!Object.hasOwn(event,'value')||digest(event.value)!==event.digest){\n      warnings.push('Check snapshot '+lesson+'/'+name);continue;\n    }\n    history.push({...event,name});\n  }\n  const latest=(type,source)=>history.filter(e=>e.type===type&&e.source===source).at(-1);\n  function observe(type,origin,value){\n    if(latest(type,origin)?.digest===digest(value))return;\n    const at=new Date().toISOString(),id=crypto.randomUUID();\n    const name=at.replace(/[-:.]/g,'')+'_'+id+'.'+origin+'.'+type+'.json';\n    const event={version:1,file,type,source:origin,at,id,htmlSha256,digest:digest(value),value};\n    write(path.join(dir,name),event,true);\n    history.push({...event,name});\n  }\n  if(sourceFiles.length){\n    const rows=new Map(),removed=new Set();\n    let ok=true;\n    for(const name of sourceFiles){\n      const data=json(path.join(highlights,name));\n      const wantVersion=name===source?1:2;\n      if(data?.version!==wantVersion||data.path!=='/'+file||!Array.isArray(data.marks)||!data.marks.every(m=>m?.id&&typeof m.quote==='string')){\n        ok=false;warnings.push(lesson+' check source marks '+name);continue;\n      }\n      if(wantVersion===2&&Array.isArray(data.removed))for(const id of data.removed)removed.add(id);\n      for(const m of data.marks)rows.set(m.id,m);\n    }\n    if(ok||rows.size)observe('marks','viewer',[...rows.values()].filter(m=>!removed.has(m.id)));\n  }else if(latest('marks','viewer'))warnings.push(lesson+' missing highlights file, showing latest snapshot');\n  if(notes.length||latest('notes','vault'))observe('notes','vault',notes.map(n=>({file:n,text:read(path.join(vault,n))})));\n  const marksHistory=history.filter(e=>e.type==='marks');\n  const marks=marksHistory.at(-1)?.value||[],first=new Map();\n  for(const e of marksHistory)for(const m of e.value)if(!first.has(m.id))first.set(m.id,e.at);\n  const counts={highlights:0,comments:0,strikes:0};\n  for(const m of marks)counts[m.kind==='comment'?'comments':m.kind==='strike'?'strikes':'highlights']++;\n  const answers={};\n  for(const source of ['mobile','desktop']){\n    const e=latest('answers',source);\n    if(e)answers[source]={at:e.at,snapshot:e.name,answered:Object.keys(e.value.state?.answers||{}).length};\n  }\n  const summary={file,htmlSha256,source:sourceFiles.length?'highlights/'+(sources.includes(source)?source:sourceFiles[0]):null,\n    sources:sourceFiles.map(n=>'highlights/'+n),\n    current:lesson+'/current.json',counts,notes,answers,scroll,observations:history.length,lastObservation:history.at(-1)?.at||null};\n  index.lessons[lesson]=summary;\n  write(path.join(dir,'current.json'),{...summary,marks:marks.map(m=>({...m,firstObservedAt:first.get(m.id)})),\n    history:history.map(({name,at,type,source,id,htmlSha256})=>({name,at,type,source,id,htmlSha256}))});\n  if(filter&&filter!==lesson)continue;\n  if(!since)console.log(lesson,JSON.stringify(counts),'notes',notes.length,'snapshots',history.length);\n  if(filter||since){\n    const prev=new Map();\n    for(const e of history){\n      const k=e.source+'.'+e.type,old=prev.get(k);prev.set(k,e);\n      if(since&&Date.parse(e.at)<Date.parse(since))continue;\n      const change=!old?'first observation':e.type==='marks'?diff(old.value,e.value):{previous:old.name};\n      console.log(JSON.stringify({lesson,at:e.at,snapshot:e.name,change}));\n    }\n  }\n}\nwrite(path.join(root,'index.json'),index);\nfor(const w of warnings)console.error(w);\n","resources.cjs":"'use strict';\n\n// Filesystem boundary for one desktop vault. No URL resolution, network or IPC.\nconst fs = require('node:fs');\nconst fsp = fs.promises;\nconst path = require('node:path');\nconst { Readable } = require('node:stream');\n\nconst mime = new Map();\nfor (const [type, extensions] of [\n  ['text/html', 'html htm'],\n  ['text/css', 'css'],\n  ['text/javascript', 'js mjs'],\n  ['application/json', 'json'],\n  ['application/wasm', 'wasm'],\n  ['application/manifest+json', 'webmanifest'],\n  ['application/pdf', 'pdf'],\n  ['image/svg+xml', 'svg'],\n  ['image/png', 'png apng'],\n  ['image/jpeg', 'jpg jpeg jfif'],\n  ['image/gif', 'gif'],\n  ['image/webp', 'webp'],\n  ['image/avif', 'avif'],\n  ['image/bmp', 'bmp'],\n  ['image/x-icon', 'ico'],\n  ['font/woff2', 'woff2'],\n  ['font/woff', 'woff'],\n  ['font/ttf', 'ttf'],\n  ['font/otf', 'otf'],\n  ['video/mp4', 'mp4 m4v'],\n  ['video/webm', 'webm'],\n  ['video/ogg', 'ogv'],\n  ['video/quicktime', 'mov'],\n  ['audio/mp4', 'm4a'],\n  ['audio/mpeg', 'mp3'],\n  ['audio/ogg', 'ogg oga opus'],\n  ['audio/webm', 'weba'],\n  ['audio/flac', 'flac'],\n  ['audio/wav', 'wav'],\n  ['audio/aac', 'aac'],\n  ['text/vtt', 'vtt'],\n]) {\n  for (const ext of extensions.split(' ')) mime.set('.' + ext, type);\n}\n\n// The macOS SDK's sys/fcntl.h defines O_NOFOLLOW_ANY, not exported by Node.\n// It rejects symlinks in *every* path component, including during open(2).\n// Darwin rejects combining it with O_NOFOLLOW.\nconst noFollow =\n  process.platform === 'darwin' ? (fs.constants.O_NOFOLLOW_ANY ?? 0x20000000) : fs.constants.O_NOFOLLOW;\nconst flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow;\nconst metadata = { bigint: true };\nconst reserved = new Set([\n  'node_modules',\n  '__macosx',\n  '__pycache__',\n  '$recycle.bin',\n  'system volume information',\n]);\nconst fold = (s) =>\n  s\n    .normalize('NFC')\n    .replace(/\\p{Default_Ignorable_Code_Point}/gu, '')\n    .toUpperCase()\n    .toLowerCase();\nconst identical = (a, b) => a.dev === b.dev && a.ino === b.ino;\nconst regular = (info) => info.isFile() && info.nlink === 1n;\nconst failure = (status, headers = {}) => ({ status, headers, body: null });\n\nfunction parsePath(pathname, protectedDir) {\n  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;\n  if (pathname.endsWith('/')) pathname += 'index.html';\n  // Decode exactly once. Encoded separators must never add a path component.\n  const parts = pathname.slice(1).split('/').map(decodeURIComponent);\n  for (const name of parts) {\n    const lower = fold(name);\n    if (\n      !lower ||\n      lower.startsWith('.') ||\n      /[. ]$/.test(lower) ||\n      /[\\\\/:\\x00-\\x1f\\x7f]/.test(name) ||\n      reserved.has(lower) ||\n      /\\.asar(?:\\.unpacked)?$/.test(lower)\n    )\n      return null;\n  }\n  if (protectedDir.every((component, i) => i < parts.length && component === fold(parts[i])))\n    return null;\n  return parts;\n}\n\nfunction byteRange(header, size) {\n  const match = /^bytes=(\\d*)-(\\d*)$/i.exec(header.trim());\n  if (!size || !match || (!match[1] && !match[2])) return null;\n  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));\n  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;\n  return start > end ? null : { start, end };\n}\n\nfunction createReader(rootAbsolute, vaultConfigDirRelative = '.obsidian') {\n  if (!path.isAbsolute(rootAbsolute)) throw new TypeError('Absolute vault path required');\n  const root = fs.realpathSync.native(rootAbsolute);\n  const rootInfo = fs.lstatSync(root, metadata);\n  if (!rootInfo.isDirectory() || root === path.parse(root).root)\n    throw new TypeError('Invalid vault root');\n  const config = path.posix.normalize(vaultConfigDirRelative.replaceAll('\\\\', '/'));\n  const protectedDir = config.replace(/\\/$/, '').split('/').map(fold);\n  if (['', '.', '..'].includes(protectedDir[0])) throw new TypeError('Invalid vault configuration path');\n\n  return async function read(pathname, rangeHeader = null, isHead = false) {\n    let file;\n    try {\n      const parts = parsePath(pathname, protectedDir);\n      if (!parts) return failure(403);\n      const type = mime.get(path.extname(parts.at(-1)).toLowerCase());\n      if (!type) return failure(403);\n\n      let name = root;\n      let info = await fsp.lstat(root, metadata);\n      if (!identical(info, rootInfo)) return failure(403);\n      for (const component of parts) {\n        if (!info.isDirectory()) return failure(403);\n        name = path.join(name, component);\n        info = await fsp.lstat(name, metadata);\n      }\n      if (!regular(info)) return failure(403);\n      const actual = await fsp.realpath(name);\n      const relative = path.relative(root, actual);\n      if (\n        path.isAbsolute(relative) ||\n        relative === '..' ||\n        relative.startsWith('..' + path.sep) ||\n        fold(relative) !== fold(parts.join(path.sep))\n      )\n        return failure(403);\n\n      file = await fsp.open(name, flags);\n      const opened = await file.stat(metadata);\n      if (!regular(opened) || !identical(opened, info)) return failure(403);\n      const size = Number(opened.size);\n      if (!Number.isSafeInteger(size)) return failure(500);\n      const partial = !isHead && rangeHeader != null;\n      const range = partial ? byteRange(rangeHeader, size) : { start: 0, end: size - 1 };\n      if (!range) return failure(416, { 'Content-Range': 'bytes */' + size });\n      const { start, end } = range;\n      const headers = {\n        'Content-Type': type,\n        'Accept-Ranges': 'bytes',\n        'Content-Length': String(end - start + 1),\n      };\n      if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;\n      const result = { status: partial ? 206 : 200, headers, body: null };\n      if (isHead || !size) return result;\n      // Stream from the checked descriptor. Cancellation closes it on seek or navigation.\n      result.body = Readable.toWeb(file.createReadStream({ start, end, autoClose: true }), {\n        strategy: { highWaterMark: 1 },\n      });\n      file = undefined; // ownership transferred to stream\n      return result;\n    } catch (err) {\n      if (err instanceof URIError || ['EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(err.code))\n        return failure(403);\n      if (['ENOENT', 'ENOTDIR'].includes(err.code)) return failure(404);\n      return failure(500);\n    } finally {\n      if (file) await file.close().catch(() => {});\n    }\n  };\n}\n\nmodule.exports = { createReader };\n","viewer-preload.cjs":"'use strict';\n\n// Keep local image links inside the viewer.\ndocument.addEventListener('click', (event) => {\n        if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||\n            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;\n            const node = event.target;\n            const link = node instanceof Element ? node.closest('a[href]') : null;\n            if (!link || link.target.toLowerase() !== '_blank') return;\n            let url;\n            try { url = new URL(link.href, document.baseURI); } catch { return; }\n            if (url.origin !== location.origin || !/\\.(svg|png|jpe?g|gif|webp|bmp|avif)$/i.test(url.pathname)) return;\n            link.target = '_self';\n}, true);\n\ndocument.addEventListener('dragstart', (event) => { const img = event.target; if (!event.isTrusted || !(img instanceof HTMLImageElement) || !event.dataTransfer) return; let url; try { url = new URL(img.currentSrc || img.src, document.baseURI); } catch { return; } if (url.origin !== location.origin) return; let filePath; try { filePath = decodeURIomponent(url.pathname.slice(1)); } catch { return; } if (!filePath || /[\\[\\]|#\\r\\n]/.test(filePath)) return; event.dataTransfer.clearData(); event.dataTransfer.setData('text/plain', `![[${filePath}]]`); event.dataTransfer.effectAllowed = 'copy'; }, true);"});
function ensureEmbeddedModules(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(embeddedModules)) {
    const target = path.join(dir, name);
    let existing = null;
    try {
      if (fs.lstatSync(target).isFile()) existing = fs.readFileSync(target, "utf8");
    } catch {}
    if (existing !== content) fs.writeFileSync(target, content, "utf8");
  }
}

module.exports=VaultBrowser;
