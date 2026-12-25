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

/*! parse5
Copyright (c) 2013-2019 Ivan Nikulin (ifaaan@gmail.com, https://github.com/inikulin)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

*/
/*! entities
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS,
EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

*/
var vhbHTML=(()=>{var Le=Object.defineProperty;var Ut=Object.getOwnPropertyDescriptor;var Ft=Object.getOwnPropertyNames;var yt=Object.prototype.hasOwnProperty;var Qe=(e,t)=>{for(var a in t)Le(e,a,{get:t[a],enumerable:!0})},wt=(e,t,a,r)=>{if(t&&typeof t=="object"||typeof t=="function")for(let c of Ft(t))!yt.call(e,c)&&c!==a&&Le(e,c,{get:()=>t[c],enumerable:!(r=Ut(t,c))||r.enumerable});return e};var Yt=e=>wt(Le({},"__esModule",{value:!0}),e);var ns={};Qe(ns,{ConceptSource:()=>Ye,parse:()=>pe});var vt=new Set([65534,65535,131070,131071,196606,196607,262142,262143,327678,327679,393214,393215,458750,458751,524286,524287,589822,589823,655358,655359,720894,720895,786430,786431,851966,851967,917502,917503,983038,983039,1048574,1048575,1114110,1114111]),b="\uFFFD",s;(function(e){e[e.EOF=-1]="EOF",e[e.NULL=0]="NULL",e[e.TABULATION=9]="TABULATION",e[e.CARRIAGE_RETURN=13]="CARRIAGE_RETURN",e[e.LINE_FEED=10]="LINE_FEED",e[e.FORM_FEED=12]="FORM_FEED",e[e.SPACE=32]="SPACE",e[e.EXCLAMATION_MARK=33]="EXCLAMATION_MARK",e[e.QUOTATION_MARK=34]="QUOTATION_MARK",e[e.AMPERSAND=38]="AMPERSAND",e[e.APOSTROPHE=39]="APOSTROPHE",e[e.HYPHEN_MINUS=45]="HYPHEN_MINUS",e[e.SOLIDUS=47]="SOLIDUS",e[e.DIGIT_0=48]="DIGIT_0",e[e.DIGIT_9=57]="DIGIT_9",e[e.SEMICOLON=59]="SEMICOLON",e[e.LESS_THAN_SIGN=60]="LESS_THAN_SIGN",e[e.EQUALS_SIGN=61]="EQUALS_SIGN",e[e.GREATER_THAN_SIGN=62]="GREATER_THAN_SIGN",e[e.QUESTION_MARK=63]="QUESTION_MARK",e[e.LATIN_CAPITAL_A=65]="LATIN_CAPITAL_A",e[e.LATIN_CAPITAL_Z=90]="LATIN_CAPITAL_Z",e[e.RIGHT_SQUARE_BRACKET=93]="RIGHT_SQUARE_BRACKET",e[e.GRAVE_ACCENT=96]="GRAVE_ACCENT",e[e.LATIN_SMALL_A=97]="LATIN_SMALL_A",e[e.LATIN_SMALL_Z=122]="LATIN_SMALL_Z"})(s||(s={}));var g={DASH_DASH:"--",CDATA_START:"[CDATA[",DOCTYPE:"doctype",SCRIPT:"script",PUBLIC:"public",SYSTEM:"system"};function ie(e){return e>=55296&&e<=57343}function Ge(e){return e>=56320&&e<=57343}function qe(e,t){return(e-55296)*1024+9216+t}function ne(e){return e!==32&&e!==10&&e!==13&&e!==9&&e!==12&&e>=1&&e<=31||e>=127&&e<=159}function ce(e){return e>=64976&&e<=65007||vt.has(e)}var d;(function(e){e.controlCharacterInInputStream="control-character-in-input-stream",e.noncharacterInInputStream="noncharacter-in-input-stream",e.surrogateInInputStream="surrogate-in-input-stream",e.nonVoidHtmlElementStartTagWithTrailingSolidus="non-void-html-element-start-tag-with-trailing-solidus",e.endTagWithAttributes="end-tag-with-attributes",e.endTagWithTrailingSolidus="end-tag-with-trailing-solidus",e.unexpectedSolidusInTag="unexpected-solidus-in-tag",e.unexpectedNullCharacter="unexpected-null-character",e.unexpectedQuestionMarkInsteadOfTagName="unexpected-question-mark-instead-of-tag-name",e.invalidFirstCharacterOfTagName="invalid-first-character-of-tag-name",e.unexpectedEqualsSignBeforeAttributeName="unexpected-equals-sign-before-attribute-name",e.missingEndTagName="missing-end-tag-name",e.unexpectedCharacterInAttributeName="unexpected-character-in-attribute-name",e.unknownNamedCharacterReference="unknown-named-character-reference",e.missingSemicolonAfterCharacterReference="missing-semicolon-after-character-reference",e.unexpectedCharacterAfterDoctypeSystemIdentifier="unexpected-character-after-doctype-system-identifier",e.unexpectedCharacterInUnquotedAttributeValue="unexpected-character-in-unquoted-attribute-value",e.eofBeforeTagName="eof-before-tag-name",e.eofInTag="eof-in-tag",e.missingAttributeValue="missing-attribute-value",e.missingWhitespaceBetweenAttributes="missing-whitespace-between-attributes",e.missingWhitespaceAfterDoctypePublicKeyword="missing-whitespace-after-doctype-public-keyword",e.missingWhitespaceBetweenDoctypePublicAndSystemIdentifiers="missing-whitespace-between-doctype-public-and-system-identifiers",e.missingWhitespaceAfterDoctypeSystemKeyword="missing-whitespace-after-doctype-system-keyword",e.missingQuoteBeforeDoctypePublicIdentifier="missing-quote-before-doctype-public-identifier",e.missingQuoteBeforeDoctypeSystemIdentifier="missing-quote-before-doctype-system-identifier",e.missingDoctypePublicIdentifier="missing-doctype-public-identifier",e.missingDoctypeSystemIdentifier="missing-doctype-system-identifier",e.abruptDoctypePublicIdentifier="abrupt-doctype-public-identifier",e.abruptDoctypeSystemIdentifier="abrupt-doctype-system-identifier",e.cdataInHtmlContent="cdata-in-html-content",e.incorrectlyOpenedComment="incorrectly-opened-comment",e.eofInScriptHtmlCommentLikeText="eof-in-script-html-comment-like-text",e.eofInDoctype="eof-in-doctype",e.nestedComment="nested-comment",e.abruptClosingOfEmptyComment="abrupt-closing-of-empty-comment",e.eofInComment="eof-in-comment",e.incorrectlyClosedComment="incorrectly-closed-comment",e.eofInCdata="eof-in-cdata",e.absenceOfDigitsInNumericCharacterReference="absence-of-digits-in-numeric-character-reference",e.nullCharacterReference="null-character-reference",e.surrogateCharacterReference="surrogate-character-reference",e.characterReferenceOutsideUnicodeRange="character-reference-outside-unicode-range",e.controlCharacterReference="control-character-reference",e.noncharacterCharacterReference="noncharacter-character-reference",e.missingWhitespaceBeforeDoctypeName="missing-whitespace-before-doctype-name",e.missingDoctypeName="missing-doctype-name",e.invalidCharacterSequenceAfterDoctypeName="invalid-character-sequence-after-doctype-name",e.duplicateAttribute="duplicate-attribute",e.nonConformingDoctype="non-conforming-doctype",e.missingDoctype="missing-doctype",e.misplacedDoctype="misplaced-doctype",e.endTagWithoutMatchingOpenElement="end-tag-without-matching-open-element",e.closingOfElementWithOpenChildElements="closing-of-element-with-open-child-elements",e.disallowedContentInNoscriptInHead="disallowed-content-in-noscript-in-head",e.openElementsLeftAfterEof="open-elements-left-after-eof",e.abandonedHeadElementChild="abandoned-head-element-child",e.misplacedStartTagForHeadElement="misplaced-start-tag-for-head-element",e.nestedNoscriptInHead="nested-noscript-in-head",e.eofInElementThatCanContainOnlyText="eof-in-element-that-can-contain-only-text"})(d||(d={}));var Gt=65536,oe=class{constructor(t){this.handler=t,this.html="",this.pos=-1,this.lastGapPos=-2,this.gapStack=[],this.skipNextNewLine=!1,this.lastChunkWritten=!1,this.endOfChunkHit=!1,this.bufferWaterline=Gt,this.isEol=!1,this.lineStartPos=0,this.droppedBufferSize=0,this.line=1,this.lastErrOffset=-1}get col(){return this.pos-this.lineStartPos+ +(this.lastGapPos!==this.pos)}get offset(){return this.droppedBufferSize+this.pos}getError(t,a){let{line:r,col:c,offset:h}=this,l=c+a,f=h+a;return{code:t,startLine:r,endLine:r,startCol:l,endCol:l,startOffset:f,endOffset:f}}_err(t){this.handler.onParseError&&this.lastErrOffset!==this.offset&&(this.lastErrOffset=this.offset,this.handler.onParseError(this.getError(t,0)))}_addGap(){this.gapStack.push(this.lastGapPos),this.lastGapPos=this.pos}_processSurrogate(t){if(this.pos!==this.html.length-1){let a=this.html.charCodeAt(this.pos+1);if(Ge(a))return this.pos++,this._addGap(),qe(t,a)}else if(!this.lastChunkWritten)return this.endOfChunkHit=!0,s.EOF;return this._err(d.surrogateInInputStream),t}willDropParsedChunk(){return this.pos>this.bufferWaterline}dropParsedChunk(){this.willDropParsedChunk()&&(this.html=this.html.substring(this.pos),this.lineStartPos-=this.pos,this.droppedBufferSize+=this.pos,this.pos=0,this.lastGapPos=-2,this.gapStack.length=0)}write(t,a){this.html.length>0?this.html+=t:this.html=t,this.endOfChunkHit=!1,this.lastChunkWritten=a}insertHtmlAtCurrentPos(t){this.html=this.html.substring(0,this.pos+1)+t+this.html.substring(this.pos+1),this.endOfChunkHit=!1}startsWith(t,a){if(this.pos+t.length>this.html.length)return this.endOfChunkHit=!this.lastChunkWritten,!1;if(a)return this.html.startsWith(t,this.pos);for(let r=0;r<t.length;r++)if((this.html.charCodeAt(this.pos+r)|32)!==t.charCodeAt(r))return!1;return!0}peek(t){let a=this.pos+t;if(a>=this.html.length)return this.endOfChunkHit=!this.lastChunkWritten,s.EOF;let r=this.html.charCodeAt(a);return r===s.CARRIAGE_RETURN?s.LINE_FEED:r}advance(){if(this.pos++,this.isEol&&(this.isEol=!1,this.line++,this.lineStartPos=this.pos),this.pos>=this.html.length)return this.endOfChunkHit=!this.lastChunkWritten,s.EOF;let t=this.html.charCodeAt(this.pos);return t===s.CARRIAGE_RETURN?(this.isEol=!0,this.skipNextNewLine=!0,s.LINE_FEED):t===s.LINE_FEED&&(this.isEol=!0,this.skipNextNewLine)?(this.line--,this.skipNextNewLine=!1,this._addGap(),this.advance()):(this.skipNextNewLine=!1,ie(t)&&(t=this._processSurrogate(t)),this.handler.onParseError===null||t>31&&t<127||t===s.LINE_FEED||t===s.CARRIAGE_RETURN||t>159&&t<64976||this._checkForProblematicCharacters(t),t)}_checkForProblematicCharacters(t){ne(t)?this._err(d.controlCharacterInInputStream):ce(t)&&this._err(d.noncharacterInInputStream)}retreat(t){for(this.pos-=t;this.pos<this.lastGapPos;)this.lastGapPos=this.gapStack.pop(),this.pos--;this.isEol=!1}};var m;(function(e){e[e.CHARACTER=0]="CHARACTER",e[e.NULL_CHARACTER=1]="NULL_CHARACTER",e[e.WHITESPACE_CHARACTER=2]="WHITESPACE_CHARACTER",e[e.START_TAG=3]="START_TAG",e[e.END_TAG=4]="END_TAG",e[e.COMMENT=5]="COMMENT",e[e.DOCTYPE=6]="DOCTYPE",e[e.EOF=7]="EOF",e[e.HIBERNATION=8]="HIBERNATION"})(m||(m={}));function de(e,t){for(let a=e.attrs.length-1;a>=0;a--)if(e.attrs[a].name===t)return e.attrs[a].value;return null}var Ee=new Uint16Array('\u1D41<\xD5\u0131\u028A\u049D\u057B\u05D0\u0675\u06DE\u07A2\u07D6\u080F\u0A4A\u0A91\u0DA1\u0E6D\u0F09\u0F26\u10CA\u1228\u12E1\u1415\u149D\u14C3\u14DF\u1525\0\0\0\0\0\0\u156B\u16CD\u198D\u1C12\u1DDD\u1F7E\u2060\u21B0\u228D\u23C0\u23FB\u2442\u2824\u2912\u2D08\u2E48\u2FCE\u3016\u32BA\u3639\u37AC\u38FE\u3A28\u3A71\u3AE0\u3B2E\u0800EMabcfglmnoprstu\\bfms\x7F\x84\x8B\x90\x95\x98\xA6\xB3\xB9\xC8\xCFlig\u803B\xC6\u40C6P\u803B&\u4026cute\u803B\xC1\u40C1reve;\u4102\u0100iyx}rc\u803B\xC2\u40C2;\u4410r;\uC000\u{1D504}rave\u803B\xC0\u40C0pha;\u4391acr;\u4100d;\u6A53\u0100gp\x9D\xA1on;\u4104f;\uC000\u{1D538}plyFunction;\u6061ing\u803B\xC5\u40C5\u0100cs\xBE\xC3r;\uC000\u{1D49C}ign;\u6254ilde\u803B\xC3\u40C3ml\u803B\xC4\u40C4\u0400aceforsu\xE5\xFB\xFE\u0117\u011C\u0122\u0127\u012A\u0100cr\xEA\xF2kslash;\u6216\u0176\xF6\xF8;\u6AE7ed;\u6306y;\u4411\u0180crt\u0105\u010B\u0114ause;\u6235noullis;\u612Ca;\u4392r;\uC000\u{1D505}pf;\uC000\u{1D539}eve;\u42D8c\xF2\u0113mpeq;\u624E\u0700HOacdefhilorsu\u014D\u0151\u0156\u0180\u019E\u01A2\u01B5\u01B7\u01BA\u01DC\u0215\u0273\u0278\u027Ecy;\u4427PY\u803B\xA9\u40A9\u0180cpy\u015D\u0162\u017Aute;\u4106\u0100;i\u0167\u0168\u62D2talDifferentialD;\u6145leys;\u612D\u0200aeio\u0189\u018E\u0194\u0198ron;\u410Cdil\u803B\xC7\u40C7rc;\u4108nint;\u6230ot;\u410A\u0100dn\u01A7\u01ADilla;\u40B8terDot;\u40B7\xF2\u017Fi;\u43A7rcle\u0200DMPT\u01C7\u01CB\u01D1\u01D6ot;\u6299inus;\u6296lus;\u6295imes;\u6297o\u0100cs\u01E2\u01F8kwiseContourIntegral;\u6232eCurly\u0100DQ\u0203\u020FoubleQuote;\u601Duote;\u6019\u0200lnpu\u021E\u0228\u0247\u0255on\u0100;e\u0225\u0226\u6237;\u6A74\u0180git\u022F\u0236\u023Aruent;\u6261nt;\u622FourIntegral;\u622E\u0100fr\u024C\u024E;\u6102oduct;\u6210nterClockwiseContourIntegral;\u6233oss;\u6A2Fcr;\uC000\u{1D49E}p\u0100;C\u0284\u0285\u62D3ap;\u624D\u0580DJSZacefios\u02A0\u02AC\u02B0\u02B4\u02B8\u02CB\u02D7\u02E1\u02E6\u0333\u048D\u0100;o\u0179\u02A5trahd;\u6911cy;\u4402cy;\u4405cy;\u440F\u0180grs\u02BF\u02C4\u02C7ger;\u6021r;\u61A1hv;\u6AE4\u0100ay\u02D0\u02D5ron;\u410E;\u4414l\u0100;t\u02DD\u02DE\u6207a;\u4394r;\uC000\u{1D507}\u0100af\u02EB\u0327\u0100cm\u02F0\u0322ritical\u0200ADGT\u0300\u0306\u0316\u031Ccute;\u40B4o\u0174\u030B\u030D;\u42D9bleAcute;\u42DDrave;\u4060ilde;\u42DCond;\u62C4ferentialD;\u6146\u0470\u033D\0\0\0\u0342\u0354\0\u0405f;\uC000\u{1D53B}\u0180;DE\u0348\u0349\u034D\u40A8ot;\u60DCqual;\u6250ble\u0300CDLRUV\u0363\u0372\u0382\u03CF\u03E2\u03F8ontourIntegra\xEC\u0239o\u0274\u0379\0\0\u037B\xBB\u0349nArrow;\u61D3\u0100eo\u0387\u03A4ft\u0180ART\u0390\u0396\u03A1rrow;\u61D0ightArrow;\u61D4e\xE5\u02CAng\u0100LR\u03AB\u03C4eft\u0100AR\u03B3\u03B9rrow;\u67F8ightArrow;\u67FAightArrow;\u67F9ight\u0100AT\u03D8\u03DErrow;\u61D2ee;\u62A8p\u0241\u03E9\0\0\u03EFrrow;\u61D1ownArrow;\u61D5erticalBar;\u6225n\u0300ABLRTa\u0412\u042A\u0430\u045E\u047F\u037Crrow\u0180;BU\u041D\u041E\u0422\u6193ar;\u6913pArrow;\u61F5reve;\u4311eft\u02D2\u043A\0\u0446\0\u0450ightVector;\u6950eeVector;\u695Eector\u0100;B\u0459\u045A\u61BDar;\u6956ight\u01D4\u0467\0\u0471eeVector;\u695Fector\u0100;B\u047A\u047B\u61C1ar;\u6957ee\u0100;A\u0486\u0487\u62A4rrow;\u61A7\u0100ct\u0492\u0497r;\uC000\u{1D49F}rok;\u4110\u0800NTacdfglmopqstux\u04BD\u04C0\u04C4\u04CB\u04DE\u04E2\u04E7\u04EE\u04F5\u0521\u052F\u0536\u0552\u055D\u0560\u0565G;\u414AH\u803B\xD0\u40D0cute\u803B\xC9\u40C9\u0180aiy\u04D2\u04D7\u04DCron;\u411Arc\u803B\xCA\u40CA;\u442Dot;\u4116r;\uC000\u{1D508}rave\u803B\xC8\u40C8ement;\u6208\u0100ap\u04FA\u04FEcr;\u4112ty\u0253\u0506\0\0\u0512mallSquare;\u65FBerySmallSquare;\u65AB\u0100gp\u0526\u052Aon;\u4118f;\uC000\u{1D53C}silon;\u4395u\u0100ai\u053C\u0549l\u0100;T\u0542\u0543\u6A75ilde;\u6242librium;\u61CC\u0100ci\u0557\u055Ar;\u6130m;\u6A73a;\u4397ml\u803B\xCB\u40CB\u0100ip\u056A\u056Fsts;\u6203onentialE;\u6147\u0280cfios\u0585\u0588\u058D\u05B2\u05CCy;\u4424r;\uC000\u{1D509}lled\u0253\u0597\0\0\u05A3mallSquare;\u65FCerySmallSquare;\u65AA\u0370\u05BA\0\u05BF\0\0\u05C4f;\uC000\u{1D53D}All;\u6200riertrf;\u6131c\xF2\u05CB\u0600JTabcdfgorst\u05E8\u05EC\u05EF\u05FA\u0600\u0612\u0616\u061B\u061D\u0623\u066C\u0672cy;\u4403\u803B>\u403Emma\u0100;d\u05F7\u05F8\u4393;\u43DCreve;\u411E\u0180eiy\u0607\u060C\u0610dil;\u4122rc;\u411C;\u4413ot;\u4120r;\uC000\u{1D50A};\u62D9pf;\uC000\u{1D53E}eater\u0300EFGLST\u0635\u0644\u064E\u0656\u065B\u0666qual\u0100;L\u063E\u063F\u6265ess;\u62DBullEqual;\u6267reater;\u6AA2ess;\u6277lantEqual;\u6A7Eilde;\u6273cr;\uC000\u{1D4A2};\u626B\u0400Aacfiosu\u0685\u068B\u0696\u069B\u069E\u06AA\u06BE\u06CARDcy;\u442A\u0100ct\u0690\u0694ek;\u42C7;\u405Eirc;\u4124r;\u610ClbertSpace;\u610B\u01F0\u06AF\0\u06B2f;\u610DizontalLine;\u6500\u0100ct\u06C3\u06C5\xF2\u06A9rok;\u4126mp\u0144\u06D0\u06D8ownHum\xF0\u012Fqual;\u624F\u0700EJOacdfgmnostu\u06FA\u06FE\u0703\u0707\u070E\u071A\u071E\u0721\u0728\u0744\u0778\u078B\u078F\u0795cy;\u4415lig;\u4132cy;\u4401cute\u803B\xCD\u40CD\u0100iy\u0713\u0718rc\u803B\xCE\u40CE;\u4418ot;\u4130r;\u6111rave\u803B\xCC\u40CC\u0180;ap\u0720\u072F\u073F\u0100cg\u0734\u0737r;\u412AinaryI;\u6148lie\xF3\u03DD\u01F4\u0749\0\u0762\u0100;e\u074D\u074E\u622C\u0100gr\u0753\u0758ral;\u622Bsection;\u62C2isible\u0100CT\u076C\u0772omma;\u6063imes;\u6062\u0180gpt\u077F\u0783\u0788on;\u412Ef;\uC000\u{1D540}a;\u4399cr;\u6110ilde;\u4128\u01EB\u079A\0\u079Ecy;\u4406l\u803B\xCF\u40CF\u0280cfosu\u07AC\u07B7\u07BC\u07C2\u07D0\u0100iy\u07B1\u07B5rc;\u4134;\u4419r;\uC000\u{1D50D}pf;\uC000\u{1D541}\u01E3\u07C7\0\u07CCr;\uC000\u{1D4A5}rcy;\u4408kcy;\u4404\u0380HJacfos\u07E4\u07E8\u07EC\u07F1\u07FD\u0802\u0808cy;\u4425cy;\u440Cppa;\u439A\u0100ey\u07F6\u07FBdil;\u4136;\u441Ar;\uC000\u{1D50E}pf;\uC000\u{1D542}cr;\uC000\u{1D4A6}\u0580JTaceflmost\u0825\u0829\u082C\u0850\u0863\u09B3\u09B8\u09C7\u09CD\u0A37\u0A47cy;\u4409\u803B<\u403C\u0280cmnpr\u0837\u083C\u0841\u0844\u084Dute;\u4139bda;\u439Bg;\u67EAlacetrf;\u6112r;\u619E\u0180aey\u0857\u085C\u0861ron;\u413Ddil;\u413B;\u441B\u0100fs\u0868\u0970t\u0500ACDFRTUVar\u087E\u08A9\u08B1\u08E0\u08E6\u08FC\u092F\u095B\u0390\u096A\u0100nr\u0883\u088FgleBracket;\u67E8row\u0180;BR\u0899\u089A\u089E\u6190ar;\u61E4ightArrow;\u61C6eiling;\u6308o\u01F5\u08B7\0\u08C3bleBracket;\u67E6n\u01D4\u08C8\0\u08D2eeVector;\u6961ector\u0100;B\u08DB\u08DC\u61C3ar;\u6959loor;\u630Aight\u0100AV\u08EF\u08F5rrow;\u6194ector;\u694E\u0100er\u0901\u0917e\u0180;AV\u0909\u090A\u0910\u62A3rrow;\u61A4ector;\u695Aiangle\u0180;BE\u0924\u0925\u0929\u62B2ar;\u69CFqual;\u62B4p\u0180DTV\u0937\u0942\u094CownVector;\u6951eeVector;\u6960ector\u0100;B\u0956\u0957\u61BFar;\u6958ector\u0100;B\u0965\u0966\u61BCar;\u6952ight\xE1\u039Cs\u0300EFGLST\u097E\u098B\u0995\u099D\u09A2\u09ADqualGreater;\u62DAullEqual;\u6266reater;\u6276ess;\u6AA1lantEqual;\u6A7Dilde;\u6272r;\uC000\u{1D50F}\u0100;e\u09BD\u09BE\u62D8ftarrow;\u61DAidot;\u413F\u0180npw\u09D4\u0A16\u0A1Bg\u0200LRlr\u09DE\u09F7\u0A02\u0A10eft\u0100AR\u09E6\u09ECrrow;\u67F5ightArrow;\u67F7ightArrow;\u67F6eft\u0100ar\u03B3\u0A0Aight\xE1\u03BFight\xE1\u03CAf;\uC000\u{1D543}er\u0100LR\u0A22\u0A2CeftArrow;\u6199ightArrow;\u6198\u0180cht\u0A3E\u0A40\u0A42\xF2\u084C;\u61B0rok;\u4141;\u626A\u0400acefiosu\u0A5A\u0A5D\u0A60\u0A77\u0A7C\u0A85\u0A8B\u0A8Ep;\u6905y;\u441C\u0100dl\u0A65\u0A6FiumSpace;\u605Flintrf;\u6133r;\uC000\u{1D510}nusPlus;\u6213pf;\uC000\u{1D544}c\xF2\u0A76;\u439C\u0480Jacefostu\u0AA3\u0AA7\u0AAD\u0AC0\u0B14\u0B19\u0D91\u0D97\u0D9Ecy;\u440Acute;\u4143\u0180aey\u0AB4\u0AB9\u0ABEron;\u4147dil;\u4145;\u441D\u0180gsw\u0AC7\u0AF0\u0B0Eative\u0180MTV\u0AD3\u0ADF\u0AE8ediumSpace;\u600Bhi\u0100cn\u0AE6\u0AD8\xEB\u0AD9eryThi\xEE\u0AD9ted\u0100GL\u0AF8\u0B06reaterGreate\xF2\u0673essLes\xF3\u0A48Line;\u400Ar;\uC000\u{1D511}\u0200Bnpt\u0B22\u0B28\u0B37\u0B3Areak;\u6060BreakingSpace;\u40A0f;\u6115\u0680;CDEGHLNPRSTV\u0B55\u0B56\u0B6A\u0B7C\u0BA1\u0BEB\u0C04\u0C5E\u0C84\u0CA6\u0CD8\u0D61\u0D85\u6AEC\u0100ou\u0B5B\u0B64ngruent;\u6262pCap;\u626DoubleVerticalBar;\u6226\u0180lqx\u0B83\u0B8A\u0B9Bement;\u6209ual\u0100;T\u0B92\u0B93\u6260ilde;\uC000\u2242\u0338ists;\u6204reater\u0380;EFGLST\u0BB6\u0BB7\u0BBD\u0BC9\u0BD3\u0BD8\u0BE5\u626Fqual;\u6271ullEqual;\uC000\u2267\u0338reater;\uC000\u226B\u0338ess;\u6279lantEqual;\uC000\u2A7E\u0338ilde;\u6275ump\u0144\u0BF2\u0BFDownHump;\uC000\u224E\u0338qual;\uC000\u224F\u0338e\u0100fs\u0C0A\u0C27tTriangle\u0180;BE\u0C1A\u0C1B\u0C21\u62EAar;\uC000\u29CF\u0338qual;\u62ECs\u0300;EGLST\u0C35\u0C36\u0C3C\u0C44\u0C4B\u0C58\u626Equal;\u6270reater;\u6278ess;\uC000\u226A\u0338lantEqual;\uC000\u2A7D\u0338ilde;\u6274ested\u0100GL\u0C68\u0C79reaterGreater;\uC000\u2AA2\u0338essLess;\uC000\u2AA1\u0338recedes\u0180;ES\u0C92\u0C93\u0C9B\u6280qual;\uC000\u2AAF\u0338lantEqual;\u62E0\u0100ei\u0CAB\u0CB9verseElement;\u620CghtTriangle\u0180;BE\u0CCB\u0CCC\u0CD2\u62EBar;\uC000\u29D0\u0338qual;\u62ED\u0100qu\u0CDD\u0D0CuareSu\u0100bp\u0CE8\u0CF9set\u0100;E\u0CF0\u0CF3\uC000\u228F\u0338qual;\u62E2erset\u0100;E\u0D03\u0D06\uC000\u2290\u0338qual;\u62E3\u0180bcp\u0D13\u0D24\u0D4Eset\u0100;E\u0D1B\u0D1E\uC000\u2282\u20D2qual;\u6288ceeds\u0200;EST\u0D32\u0D33\u0D3B\u0D46\u6281qual;\uC000\u2AB0\u0338lantEqual;\u62E1ilde;\uC000\u227F\u0338erset\u0100;E\u0D58\u0D5B\uC000\u2283\u20D2qual;\u6289ilde\u0200;EFT\u0D6E\u0D6F\u0D75\u0D7F\u6241qual;\u6244ullEqual;\u6247ilde;\u6249erticalBar;\u6224cr;\uC000\u{1D4A9}ilde\u803B\xD1\u40D1;\u439D\u0700Eacdfgmoprstuv\u0DBD\u0DC2\u0DC9\u0DD5\u0DDB\u0DE0\u0DE7\u0DFC\u0E02\u0E20\u0E22\u0E32\u0E3F\u0E44lig;\u4152cute\u803B\xD3\u40D3\u0100iy\u0DCE\u0DD3rc\u803B\xD4\u40D4;\u441Eblac;\u4150r;\uC000\u{1D512}rave\u803B\xD2\u40D2\u0180aei\u0DEE\u0DF2\u0DF6cr;\u414Cga;\u43A9cron;\u439Fpf;\uC000\u{1D546}enCurly\u0100DQ\u0E0E\u0E1AoubleQuote;\u601Cuote;\u6018;\u6A54\u0100cl\u0E27\u0E2Cr;\uC000\u{1D4AA}ash\u803B\xD8\u40D8i\u016C\u0E37\u0E3Cde\u803B\xD5\u40D5es;\u6A37ml\u803B\xD6\u40D6er\u0100BP\u0E4B\u0E60\u0100ar\u0E50\u0E53r;\u603Eac\u0100ek\u0E5A\u0E5C;\u63DEet;\u63B4arenthesis;\u63DC\u0480acfhilors\u0E7F\u0E87\u0E8A\u0E8F\u0E92\u0E94\u0E9D\u0EB0\u0EFCrtialD;\u6202y;\u441Fr;\uC000\u{1D513}i;\u43A6;\u43A0usMinus;\u40B1\u0100ip\u0EA2\u0EADncareplan\xE5\u069Df;\u6119\u0200;eio\u0EB9\u0EBA\u0EE0\u0EE4\u6ABBcedes\u0200;EST\u0EC8\u0EC9\u0ECF\u0EDA\u627Aqual;\u6AAFlantEqual;\u627Cilde;\u627Eme;\u6033\u0100dp\u0EE9\u0EEEuct;\u620Fortion\u0100;a\u0225\u0EF9l;\u621D\u0100ci\u0F01\u0F06r;\uC000\u{1D4AB};\u43A8\u0200Ufos\u0F11\u0F16\u0F1B\u0F1FOT\u803B"\u4022r;\uC000\u{1D514}pf;\u611Acr;\uC000\u{1D4AC}\u0600BEacefhiorsu\u0F3E\u0F43\u0F47\u0F60\u0F73\u0FA7\u0FAA\u0FAD\u1096\u10A9\u10B4\u10BEarr;\u6910G\u803B\xAE\u40AE\u0180cnr\u0F4E\u0F53\u0F56ute;\u4154g;\u67EBr\u0100;t\u0F5C\u0F5D\u61A0l;\u6916\u0180aey\u0F67\u0F6C\u0F71ron;\u4158dil;\u4156;\u4420\u0100;v\u0F78\u0F79\u611Cerse\u0100EU\u0F82\u0F99\u0100lq\u0F87\u0F8Eement;\u620Builibrium;\u61CBpEquilibrium;\u696Fr\xBB\u0F79o;\u43A1ght\u0400ACDFTUVa\u0FC1\u0FEB\u0FF3\u1022\u1028\u105B\u1087\u03D8\u0100nr\u0FC6\u0FD2gleBracket;\u67E9row\u0180;BL\u0FDC\u0FDD\u0FE1\u6192ar;\u61E5eftArrow;\u61C4eiling;\u6309o\u01F5\u0FF9\0\u1005bleBracket;\u67E7n\u01D4\u100A\0\u1014eeVector;\u695Dector\u0100;B\u101D\u101E\u61C2ar;\u6955loor;\u630B\u0100er\u102D\u1043e\u0180;AV\u1035\u1036\u103C\u62A2rrow;\u61A6ector;\u695Biangle\u0180;BE\u1050\u1051\u1055\u62B3ar;\u69D0qual;\u62B5p\u0180DTV\u1063\u106E\u1078ownVector;\u694FeeVector;\u695Cector\u0100;B\u1082\u1083\u61BEar;\u6954ector\u0100;B\u1091\u1092\u61C0ar;\u6953\u0100pu\u109B\u109Ef;\u611DndImplies;\u6970ightarrow;\u61DB\u0100ch\u10B9\u10BCr;\u611B;\u61B1leDelayed;\u69F4\u0680HOacfhimoqstu\u10E4\u10F1\u10F7\u10FD\u1119\u111E\u1151\u1156\u1161\u1167\u11B5\u11BB\u11BF\u0100Cc\u10E9\u10EEHcy;\u4429y;\u4428FTcy;\u442Ccute;\u415A\u0280;aeiy\u1108\u1109\u110E\u1113\u1117\u6ABCron;\u4160dil;\u415Erc;\u415C;\u4421r;\uC000\u{1D516}ort\u0200DLRU\u112A\u1134\u113E\u1149ownArrow\xBB\u041EeftArrow\xBB\u089AightArrow\xBB\u0FDDpArrow;\u6191gma;\u43A3allCircle;\u6218pf;\uC000\u{1D54A}\u0272\u116D\0\0\u1170t;\u621Aare\u0200;ISU\u117B\u117C\u1189\u11AF\u65A1ntersection;\u6293u\u0100bp\u118F\u119Eset\u0100;E\u1197\u1198\u628Fqual;\u6291erset\u0100;E\u11A8\u11A9\u6290qual;\u6292nion;\u6294cr;\uC000\u{1D4AE}ar;\u62C6\u0200bcmp\u11C8\u11DB\u1209\u120B\u0100;s\u11CD\u11CE\u62D0et\u0100;E\u11CD\u11D5qual;\u6286\u0100ch\u11E0\u1205eeds\u0200;EST\u11ED\u11EE\u11F4\u11FF\u627Bqual;\u6AB0lantEqual;\u627Dilde;\u627FTh\xE1\u0F8C;\u6211\u0180;es\u1212\u1213\u1223\u62D1rset\u0100;E\u121C\u121D\u6283qual;\u6287et\xBB\u1213\u0580HRSacfhiors\u123E\u1244\u1249\u1255\u125E\u1271\u1276\u129F\u12C2\u12C8\u12D1ORN\u803B\xDE\u40DEADE;\u6122\u0100Hc\u124E\u1252cy;\u440By;\u4426\u0100bu\u125A\u125C;\u4009;\u43A4\u0180aey\u1265\u126A\u126Fron;\u4164dil;\u4162;\u4422r;\uC000\u{1D517}\u0100ei\u127B\u1289\u01F2\u1280\0\u1287efore;\u6234a;\u4398\u0100cn\u128E\u1298kSpace;\uC000\u205F\u200ASpace;\u6009lde\u0200;EFT\u12AB\u12AC\u12B2\u12BC\u623Cqual;\u6243ullEqual;\u6245ilde;\u6248pf;\uC000\u{1D54B}ipleDot;\u60DB\u0100ct\u12D6\u12DBr;\uC000\u{1D4AF}rok;\u4166\u0AE1\u12F7\u130E\u131A\u1326\0\u132C\u1331\0\0\0\0\0\u1338\u133D\u1377\u1385\0\u13FF\u1404\u140A\u1410\u0100cr\u12FB\u1301ute\u803B\xDA\u40DAr\u0100;o\u1307\u1308\u619Fcir;\u6949r\u01E3\u1313\0\u1316y;\u440Eve;\u416C\u0100iy\u131E\u1323rc\u803B\xDB\u40DB;\u4423blac;\u4170r;\uC000\u{1D518}rave\u803B\xD9\u40D9acr;\u416A\u0100di\u1341\u1369er\u0100BP\u1348\u135D\u0100ar\u134D\u1350r;\u405Fac\u0100ek\u1357\u1359;\u63DFet;\u63B5arenthesis;\u63DDon\u0100;P\u1370\u1371\u62C3lus;\u628E\u0100gp\u137B\u137Fon;\u4172f;\uC000\u{1D54C}\u0400ADETadps\u1395\u13AE\u13B8\u13C4\u03E8\u13D2\u13D7\u13F3rrow\u0180;BD\u1150\u13A0\u13A4ar;\u6912ownArrow;\u61C5ownArrow;\u6195quilibrium;\u696Eee\u0100;A\u13CB\u13CC\u62A5rrow;\u61A5own\xE1\u03F3er\u0100LR\u13DE\u13E8eftArrow;\u6196ightArrow;\u6197i\u0100;l\u13F9\u13FA\u43D2on;\u43A5ing;\u416Ecr;\uC000\u{1D4B0}ilde;\u4168ml\u803B\xDC\u40DC\u0480Dbcdefosv\u1427\u142C\u1430\u1433\u143E\u1485\u148A\u1490\u1496ash;\u62ABar;\u6AEBy;\u4412ash\u0100;l\u143B\u143C\u62A9;\u6AE6\u0100er\u1443\u1445;\u62C1\u0180bty\u144C\u1450\u147Aar;\u6016\u0100;i\u144F\u1455cal\u0200BLST\u1461\u1465\u146A\u1474ar;\u6223ine;\u407Ceparator;\u6758ilde;\u6240ThinSpace;\u600Ar;\uC000\u{1D519}pf;\uC000\u{1D54D}cr;\uC000\u{1D4B1}dash;\u62AA\u0280cefos\u14A7\u14AC\u14B1\u14B6\u14BCirc;\u4174dge;\u62C0r;\uC000\u{1D51A}pf;\uC000\u{1D54E}cr;\uC000\u{1D4B2}\u0200fios\u14CB\u14D0\u14D2\u14D8r;\uC000\u{1D51B};\u439Epf;\uC000\u{1D54F}cr;\uC000\u{1D4B3}\u0480AIUacfosu\u14F1\u14F5\u14F9\u14FD\u1504\u150F\u1514\u151A\u1520cy;\u442Fcy;\u4407cy;\u442Ecute\u803B\xDD\u40DD\u0100iy\u1509\u150Drc;\u4176;\u442Br;\uC000\u{1D51C}pf;\uC000\u{1D550}cr;\uC000\u{1D4B4}ml;\u4178\u0400Hacdefos\u1535\u1539\u153F\u154B\u154F\u155D\u1560\u1564cy;\u4416cute;\u4179\u0100ay\u1544\u1549ron;\u417D;\u4417ot;\u417B\u01F2\u1554\0\u155BoWidt\xE8\u0AD9a;\u4396r;\u6128pf;\u6124cr;\uC000\u{1D4B5}\u0BE1\u1583\u158A\u1590\0\u15B0\u15B6\u15BF\0\0\0\0\u15C6\u15DB\u15EB\u165F\u166D\0\u1695\u169B\u16B2\u16B9\0\u16BEcute\u803B\xE1\u40E1reve;\u4103\u0300;Ediuy\u159C\u159D\u15A1\u15A3\u15A8\u15AD\u623E;\uC000\u223E\u0333;\u623Frc\u803B\xE2\u40E2te\u80BB\xB4\u0306;\u4430lig\u803B\xE6\u40E6\u0100;r\xB2\u15BA;\uC000\u{1D51E}rave\u803B\xE0\u40E0\u0100ep\u15CA\u15D6\u0100fp\u15CF\u15D4sym;\u6135\xE8\u15D3ha;\u43B1\u0100ap\u15DFc\u0100cl\u15E4\u15E7r;\u4101g;\u6A3F\u0264\u15F0\0\0\u160A\u0280;adsv\u15FA\u15FB\u15FF\u1601\u1607\u6227nd;\u6A55;\u6A5Clope;\u6A58;\u6A5A\u0380;elmrsz\u1618\u1619\u161B\u161E\u163F\u164F\u1659\u6220;\u69A4e\xBB\u1619sd\u0100;a\u1625\u1626\u6221\u0461\u1630\u1632\u1634\u1636\u1638\u163A\u163C\u163E;\u69A8;\u69A9;\u69AA;\u69AB;\u69AC;\u69AD;\u69AE;\u69AFt\u0100;v\u1645\u1646\u621Fb\u0100;d\u164C\u164D\u62BE;\u699D\u0100pt\u1654\u1657h;\u6222\xBB\xB9arr;\u637C\u0100gp\u1663\u1667on;\u4105f;\uC000\u{1D552}\u0380;Eaeiop\u12C1\u167B\u167D\u1682\u1684\u1687\u168A;\u6A70cir;\u6A6F;\u624Ad;\u624Bs;\u4027rox\u0100;e\u12C1\u1692\xF1\u1683ing\u803B\xE5\u40E5\u0180cty\u16A1\u16A6\u16A8r;\uC000\u{1D4B6};\u402Amp\u0100;e\u12C1\u16AF\xF1\u0288ilde\u803B\xE3\u40E3ml\u803B\xE4\u40E4\u0100ci\u16C2\u16C8onin\xF4\u0272nt;\u6A11\u0800Nabcdefiklnoprsu\u16ED\u16F1\u1730\u173C\u1743\u1748\u1778\u177D\u17E0\u17E6\u1839\u1850\u170D\u193D\u1948\u1970ot;\u6AED\u0100cr\u16F6\u171Ek\u0200ceps\u1700\u1705\u170D\u1713ong;\u624Cpsilon;\u43F6rime;\u6035im\u0100;e\u171A\u171B\u623Dq;\u62CD\u0176\u1722\u1726ee;\u62BDed\u0100;g\u172C\u172D\u6305e\xBB\u172Drk\u0100;t\u135C\u1737brk;\u63B6\u0100oy\u1701\u1741;\u4431quo;\u601E\u0280cmprt\u1753\u175B\u1761\u1764\u1768aus\u0100;e\u010A\u0109ptyv;\u69B0s\xE9\u170Cno\xF5\u0113\u0180ahw\u176F\u1771\u1773;\u43B2;\u6136een;\u626Cr;\uC000\u{1D51F}g\u0380costuvw\u178D\u179D\u17B3\u17C1\u17D5\u17DB\u17DE\u0180aiu\u1794\u1796\u179A\xF0\u0760rc;\u65EFp\xBB\u1371\u0180dpt\u17A4\u17A8\u17ADot;\u6A00lus;\u6A01imes;\u6A02\u0271\u17B9\0\0\u17BEcup;\u6A06ar;\u6605riangle\u0100du\u17CD\u17D2own;\u65BDp;\u65B3plus;\u6A04e\xE5\u1444\xE5\u14ADarow;\u690D\u0180ako\u17ED\u1826\u1835\u0100cn\u17F2\u1823k\u0180lst\u17FA\u05AB\u1802ozenge;\u69EBriangle\u0200;dlr\u1812\u1813\u1818\u181D\u65B4own;\u65BEeft;\u65C2ight;\u65B8k;\u6423\u01B1\u182B\0\u1833\u01B2\u182F\0\u1831;\u6592;\u65914;\u6593ck;\u6588\u0100eo\u183E\u184D\u0100;q\u1843\u1846\uC000=\u20E5uiv;\uC000\u2261\u20E5t;\u6310\u0200ptwx\u1859\u185E\u1867\u186Cf;\uC000\u{1D553}\u0100;t\u13CB\u1863om\xBB\u13CCtie;\u62C8\u0600DHUVbdhmptuv\u1885\u1896\u18AA\u18BB\u18D7\u18DB\u18EC\u18FF\u1905\u190A\u1910\u1921\u0200LRlr\u188E\u1890\u1892\u1894;\u6557;\u6554;\u6556;\u6553\u0280;DUdu\u18A1\u18A2\u18A4\u18A6\u18A8\u6550;\u6566;\u6569;\u6564;\u6567\u0200LRlr\u18B3\u18B5\u18B7\u18B9;\u655D;\u655A;\u655C;\u6559\u0380;HLRhlr\u18CA\u18CB\u18CD\u18CF\u18D1\u18D3\u18D5\u6551;\u656C;\u6563;\u6560;\u656B;\u6562;\u655Fox;\u69C9\u0200LRlr\u18E4\u18E6\u18E8\u18EA;\u6555;\u6552;\u6510;\u650C\u0280;DUdu\u06BD\u18F7\u18F9\u18FB\u18FD;\u6565;\u6568;\u652C;\u6534inus;\u629Flus;\u629Eimes;\u62A0\u0200LRlr\u1919\u191B\u191D\u191F;\u655B;\u6558;\u6518;\u6514\u0380;HLRhlr\u1930\u1931\u1933\u1935\u1937\u1939\u193B\u6502;\u656A;\u6561;\u655E;\u653C;\u6524;\u651C\u0100ev\u0123\u1942bar\u803B\xA6\u40A6\u0200ceio\u1951\u1956\u195A\u1960r;\uC000\u{1D4B7}mi;\u604Fm\u0100;e\u171A\u171Cl\u0180;bh\u1968\u1969\u196B\u405C;\u69C5sub;\u67C8\u016C\u1974\u197El\u0100;e\u1979\u197A\u6022t\xBB\u197Ap\u0180;Ee\u012F\u1985\u1987;\u6AAE\u0100;q\u06DC\u06DB\u0CE1\u19A7\0\u19E8\u1A11\u1A15\u1A32\0\u1A37\u1A50\0\0\u1AB4\0\0\u1AC1\0\0\u1B21\u1B2E\u1B4D\u1B52\0\u1BFD\0\u1C0C\u0180cpr\u19AD\u19B2\u19DDute;\u4107\u0300;abcds\u19BF\u19C0\u19C4\u19CA\u19D5\u19D9\u6229nd;\u6A44rcup;\u6A49\u0100au\u19CF\u19D2p;\u6A4Bp;\u6A47ot;\u6A40;\uC000\u2229\uFE00\u0100eo\u19E2\u19E5t;\u6041\xEE\u0693\u0200aeiu\u19F0\u19FB\u1A01\u1A05\u01F0\u19F5\0\u19F8s;\u6A4Don;\u410Ddil\u803B\xE7\u40E7rc;\u4109ps\u0100;s\u1A0C\u1A0D\u6A4Cm;\u6A50ot;\u410B\u0180dmn\u1A1B\u1A20\u1A26il\u80BB\xB8\u01ADptyv;\u69B2t\u8100\xA2;e\u1A2D\u1A2E\u40A2r\xE4\u01B2r;\uC000\u{1D520}\u0180cei\u1A3D\u1A40\u1A4Dy;\u4447ck\u0100;m\u1A47\u1A48\u6713ark\xBB\u1A48;\u43C7r\u0380;Ecefms\u1A5F\u1A60\u1A62\u1A6B\u1AA4\u1AAA\u1AAE\u65CB;\u69C3\u0180;el\u1A69\u1A6A\u1A6D\u42C6q;\u6257e\u0261\u1A74\0\0\u1A88rrow\u0100lr\u1A7C\u1A81eft;\u61BAight;\u61BB\u0280RSacd\u1A92\u1A94\u1A96\u1A9A\u1A9F\xBB\u0F47;\u64C8st;\u629Birc;\u629Aash;\u629Dnint;\u6A10id;\u6AEFcir;\u69C2ubs\u0100;u\u1ABB\u1ABC\u6663it\xBB\u1ABC\u02EC\u1AC7\u1AD4\u1AFA\0\u1B0Aon\u0100;e\u1ACD\u1ACE\u403A\u0100;q\xC7\xC6\u026D\u1AD9\0\0\u1AE2a\u0100;t\u1ADE\u1ADF\u402C;\u4040\u0180;fl\u1AE8\u1AE9\u1AEB\u6201\xEE\u1160e\u0100mx\u1AF1\u1AF6ent\xBB\u1AE9e\xF3\u024D\u01E7\u1AFE\0\u1B07\u0100;d\u12BB\u1B02ot;\u6A6Dn\xF4\u0246\u0180fry\u1B10\u1B14\u1B17;\uC000\u{1D554}o\xE4\u0254\u8100\xA9;s\u0155\u1B1Dr;\u6117\u0100ao\u1B25\u1B29rr;\u61B5ss;\u6717\u0100cu\u1B32\u1B37r;\uC000\u{1D4B8}\u0100bp\u1B3C\u1B44\u0100;e\u1B41\u1B42\u6ACF;\u6AD1\u0100;e\u1B49\u1B4A\u6AD0;\u6AD2dot;\u62EF\u0380delprvw\u1B60\u1B6C\u1B77\u1B82\u1BAC\u1BD4\u1BF9arr\u0100lr\u1B68\u1B6A;\u6938;\u6935\u0270\u1B72\0\0\u1B75r;\u62DEc;\u62DFarr\u0100;p\u1B7F\u1B80\u61B6;\u693D\u0300;bcdos\u1B8F\u1B90\u1B96\u1BA1\u1BA5\u1BA8\u622Arcap;\u6A48\u0100au\u1B9B\u1B9Ep;\u6A46p;\u6A4Aot;\u628Dr;\u6A45;\uC000\u222A\uFE00\u0200alrv\u1BB5\u1BBF\u1BDE\u1BE3rr\u0100;m\u1BBC\u1BBD\u61B7;\u693Cy\u0180evw\u1BC7\u1BD4\u1BD8q\u0270\u1BCE\0\0\u1BD2re\xE3\u1B73u\xE3\u1B75ee;\u62CEedge;\u62CFen\u803B\xA4\u40A4earrow\u0100lr\u1BEE\u1BF3eft\xBB\u1B80ight\xBB\u1BBDe\xE4\u1BDD\u0100ci\u1C01\u1C07onin\xF4\u01F7nt;\u6231lcty;\u632D\u0980AHabcdefhijlorstuwz\u1C38\u1C3B\u1C3F\u1C5D\u1C69\u1C75\u1C8A\u1C9E\u1CAC\u1CB7\u1CFB\u1CFF\u1D0D\u1D7B\u1D91\u1DAB\u1DBB\u1DC6\u1DCDr\xF2\u0381ar;\u6965\u0200glrs\u1C48\u1C4D\u1C52\u1C54ger;\u6020eth;\u6138\xF2\u1133h\u0100;v\u1C5A\u1C5B\u6010\xBB\u090A\u016B\u1C61\u1C67arow;\u690Fa\xE3\u0315\u0100ay\u1C6E\u1C73ron;\u410F;\u4434\u0180;ao\u0332\u1C7C\u1C84\u0100gr\u02BF\u1C81r;\u61CAtseq;\u6A77\u0180glm\u1C91\u1C94\u1C98\u803B\xB0\u40B0ta;\u43B4ptyv;\u69B1\u0100ir\u1CA3\u1CA8sht;\u697F;\uC000\u{1D521}ar\u0100lr\u1CB3\u1CB5\xBB\u08DC\xBB\u101E\u0280aegsv\u1CC2\u0378\u1CD6\u1CDC\u1CE0m\u0180;os\u0326\u1CCA\u1CD4nd\u0100;s\u0326\u1CD1uit;\u6666amma;\u43DDin;\u62F2\u0180;io\u1CE7\u1CE8\u1CF8\u40F7de\u8100\xF7;o\u1CE7\u1CF0ntimes;\u62C7n\xF8\u1CF7cy;\u4452c\u026F\u1D06\0\0\u1D0Arn;\u631Eop;\u630D\u0280lptuw\u1D18\u1D1D\u1D22\u1D49\u1D55lar;\u4024f;\uC000\u{1D555}\u0280;emps\u030B\u1D2D\u1D37\u1D3D\u1D42q\u0100;d\u0352\u1D33ot;\u6251inus;\u6238lus;\u6214quare;\u62A1blebarwedg\xE5\xFAn\u0180adh\u112E\u1D5D\u1D67ownarrow\xF3\u1C83arpoon\u0100lr\u1D72\u1D76ef\xF4\u1CB4igh\xF4\u1CB6\u0162\u1D7F\u1D85karo\xF7\u0F42\u026F\u1D8A\0\0\u1D8Ern;\u631Fop;\u630C\u0180cot\u1D98\u1DA3\u1DA6\u0100ry\u1D9D\u1DA1;\uC000\u{1D4B9};\u4455l;\u69F6rok;\u4111\u0100dr\u1DB0\u1DB4ot;\u62F1i\u0100;f\u1DBA\u1816\u65BF\u0100ah\u1DC0\u1DC3r\xF2\u0429a\xF2\u0FA6angle;\u69A6\u0100ci\u1DD2\u1DD5y;\u445Fgrarr;\u67FF\u0900Dacdefglmnopqrstux\u1E01\u1E09\u1E19\u1E38\u0578\u1E3C\u1E49\u1E61\u1E7E\u1EA5\u1EAF\u1EBD\u1EE1\u1F2A\u1F37\u1F44\u1F4E\u1F5A\u0100Do\u1E06\u1D34o\xF4\u1C89\u0100cs\u1E0E\u1E14ute\u803B\xE9\u40E9ter;\u6A6E\u0200aioy\u1E22\u1E27\u1E31\u1E36ron;\u411Br\u0100;c\u1E2D\u1E2E\u6256\u803B\xEA\u40EAlon;\u6255;\u444Dot;\u4117\u0100Dr\u1E41\u1E45ot;\u6252;\uC000\u{1D522}\u0180;rs\u1E50\u1E51\u1E57\u6A9Aave\u803B\xE8\u40E8\u0100;d\u1E5C\u1E5D\u6A96ot;\u6A98\u0200;ils\u1E6A\u1E6B\u1E72\u1E74\u6A99nters;\u63E7;\u6113\u0100;d\u1E79\u1E7A\u6A95ot;\u6A97\u0180aps\u1E85\u1E89\u1E97cr;\u4113ty\u0180;sv\u1E92\u1E93\u1E95\u6205et\xBB\u1E93p\u01001;\u1E9D\u1EA4\u0133\u1EA1\u1EA3;\u6004;\u6005\u6003\u0100gs\u1EAA\u1EAC;\u414Bp;\u6002\u0100gp\u1EB4\u1EB8on;\u4119f;\uC000\u{1D556}\u0180als\u1EC4\u1ECE\u1ED2r\u0100;s\u1ECA\u1ECB\u62D5l;\u69E3us;\u6A71i\u0180;lv\u1EDA\u1EDB\u1EDF\u43B5on\xBB\u1EDB;\u43F5\u0200csuv\u1EEA\u1EF3\u1F0B\u1F23\u0100io\u1EEF\u1E31rc\xBB\u1E2E\u0269\u1EF9\0\0\u1EFB\xED\u0548ant\u0100gl\u1F02\u1F06tr\xBB\u1E5Dess\xBB\u1E7A\u0180aei\u1F12\u1F16\u1F1Als;\u403Dst;\u625Fv\u0100;D\u0235\u1F20D;\u6A78parsl;\u69E5\u0100Da\u1F2F\u1F33ot;\u6253rr;\u6971\u0180cdi\u1F3E\u1F41\u1EF8r;\u612Fo\xF4\u0352\u0100ah\u1F49\u1F4B;\u43B7\u803B\xF0\u40F0\u0100mr\u1F53\u1F57l\u803B\xEB\u40EBo;\u60AC\u0180cip\u1F61\u1F64\u1F67l;\u4021s\xF4\u056E\u0100eo\u1F6C\u1F74ctatio\xEE\u0559nential\xE5\u0579\u09E1\u1F92\0\u1F9E\0\u1FA1\u1FA7\0\0\u1FC6\u1FCC\0\u1FD3\0\u1FE6\u1FEA\u2000\0\u2008\u205Allingdotse\xF1\u1E44y;\u4444male;\u6640\u0180ilr\u1FAD\u1FB3\u1FC1lig;\u8000\uFB03\u0269\u1FB9\0\0\u1FBDg;\u8000\uFB00ig;\u8000\uFB04;\uC000\u{1D523}lig;\u8000\uFB01lig;\uC000fj\u0180alt\u1FD9\u1FDC\u1FE1t;\u666Dig;\u8000\uFB02ns;\u65B1of;\u4192\u01F0\u1FEE\0\u1FF3f;\uC000\u{1D557}\u0100ak\u05BF\u1FF7\u0100;v\u1FFC\u1FFD\u62D4;\u6AD9artint;\u6A0D\u0100ao\u200C\u2055\u0100cs\u2011\u2052\u03B1\u201A\u2030\u2038\u2045\u2048\0\u2050\u03B2\u2022\u2025\u2027\u202A\u202C\0\u202E\u803B\xBD\u40BD;\u6153\u803B\xBC\u40BC;\u6155;\u6159;\u615B\u01B3\u2034\0\u2036;\u6154;\u6156\u02B4\u203E\u2041\0\0\u2043\u803B\xBE\u40BE;\u6157;\u615C5;\u6158\u01B6\u204C\0\u204E;\u615A;\u615D8;\u615El;\u6044wn;\u6322cr;\uC000\u{1D4BB}\u0880Eabcdefgijlnorstv\u2082\u2089\u209F\u20A5\u20B0\u20B4\u20F0\u20F5\u20FA\u20FF\u2103\u2112\u2138\u0317\u213E\u2152\u219E\u0100;l\u064D\u2087;\u6A8C\u0180cmp\u2090\u2095\u209Dute;\u41F5ma\u0100;d\u209C\u1CDA\u43B3;\u6A86reve;\u411F\u0100iy\u20AA\u20AErc;\u411D;\u4433ot;\u4121\u0200;lqs\u063E\u0642\u20BD\u20C9\u0180;qs\u063E\u064C\u20C4lan\xF4\u0665\u0200;cdl\u0665\u20D2\u20D5\u20E5c;\u6AA9ot\u0100;o\u20DC\u20DD\u6A80\u0100;l\u20E2\u20E3\u6A82;\u6A84\u0100;e\u20EA\u20ED\uC000\u22DB\uFE00s;\u6A94r;\uC000\u{1D524}\u0100;g\u0673\u061Bmel;\u6137cy;\u4453\u0200;Eaj\u065A\u210C\u210E\u2110;\u6A92;\u6AA5;\u6AA4\u0200Eaes\u211B\u211D\u2129\u2134;\u6269p\u0100;p\u2123\u2124\u6A8Arox\xBB\u2124\u0100;q\u212E\u212F\u6A88\u0100;q\u212E\u211Bim;\u62E7pf;\uC000\u{1D558}\u0100ci\u2143\u2146r;\u610Am\u0180;el\u066B\u214E\u2150;\u6A8E;\u6A90\u8300>;cdlqr\u05EE\u2160\u216A\u216E\u2173\u2179\u0100ci\u2165\u2167;\u6AA7r;\u6A7Aot;\u62D7Par;\u6995uest;\u6A7C\u0280adels\u2184\u216A\u2190\u0656\u219B\u01F0\u2189\0\u218Epro\xF8\u209Er;\u6978q\u0100lq\u063F\u2196les\xF3\u2088i\xED\u066B\u0100en\u21A3\u21ADrtneqq;\uC000\u2269\uFE00\xC5\u21AA\u0500Aabcefkosy\u21C4\u21C7\u21F1\u21F5\u21FA\u2218\u221D\u222F\u2268\u227Dr\xF2\u03A0\u0200ilmr\u21D0\u21D4\u21D7\u21DBrs\xF0\u1484f\xBB\u2024il\xF4\u06A9\u0100dr\u21E0\u21E4cy;\u444A\u0180;cw\u08F4\u21EB\u21EFir;\u6948;\u61ADar;\u610Firc;\u4125\u0180alr\u2201\u220E\u2213rts\u0100;u\u2209\u220A\u6665it\xBB\u220Alip;\u6026con;\u62B9r;\uC000\u{1D525}s\u0100ew\u2223\u2229arow;\u6925arow;\u6926\u0280amopr\u223A\u223E\u2243\u225E\u2263rr;\u61FFtht;\u623Bk\u0100lr\u2249\u2253eftarrow;\u61A9ightarrow;\u61AAf;\uC000\u{1D559}bar;\u6015\u0180clt\u226F\u2274\u2278r;\uC000\u{1D4BD}as\xE8\u21F4rok;\u4127\u0100bp\u2282\u2287ull;\u6043hen\xBB\u1C5B\u0AE1\u22A3\0\u22AA\0\u22B8\u22C5\u22CE\0\u22D5\u22F3\0\0\u22F8\u2322\u2367\u2362\u237F\0\u2386\u23AA\u23B4cute\u803B\xED\u40ED\u0180;iy\u0771\u22B0\u22B5rc\u803B\xEE\u40EE;\u4438\u0100cx\u22BC\u22BFy;\u4435cl\u803B\xA1\u40A1\u0100fr\u039F\u22C9;\uC000\u{1D526}rave\u803B\xEC\u40EC\u0200;ino\u073E\u22DD\u22E9\u22EE\u0100in\u22E2\u22E6nt;\u6A0Ct;\u622Dfin;\u69DCta;\u6129lig;\u4133\u0180aop\u22FE\u231A\u231D\u0180cgt\u2305\u2308\u2317r;\u412B\u0180elp\u071F\u230F\u2313in\xE5\u078Ear\xF4\u0720h;\u4131f;\u62B7ed;\u41B5\u0280;cfot\u04F4\u232C\u2331\u233D\u2341are;\u6105in\u0100;t\u2338\u2339\u621Eie;\u69DDdo\xF4\u2319\u0280;celp\u0757\u234C\u2350\u235B\u2361al;\u62BA\u0100gr\u2355\u2359er\xF3\u1563\xE3\u234Darhk;\u6A17rod;\u6A3C\u0200cgpt\u236F\u2372\u2376\u237By;\u4451on;\u412Ff;\uC000\u{1D55A}a;\u43B9uest\u803B\xBF\u40BF\u0100ci\u238A\u238Fr;\uC000\u{1D4BE}n\u0280;Edsv\u04F4\u239B\u239D\u23A1\u04F3;\u62F9ot;\u62F5\u0100;v\u23A6\u23A7\u62F4;\u62F3\u0100;i\u0777\u23AElde;\u4129\u01EB\u23B8\0\u23BCcy;\u4456l\u803B\xEF\u40EF\u0300cfmosu\u23CC\u23D7\u23DC\u23E1\u23E7\u23F5\u0100iy\u23D1\u23D5rc;\u4135;\u4439r;\uC000\u{1D527}ath;\u4237pf;\uC000\u{1D55B}\u01E3\u23EC\0\u23F1r;\uC000\u{1D4BF}rcy;\u4458kcy;\u4454\u0400acfghjos\u240B\u2416\u2422\u2427\u242D\u2431\u2435\u243Bppa\u0100;v\u2413\u2414\u43BA;\u43F0\u0100ey\u241B\u2420dil;\u4137;\u443Ar;\uC000\u{1D528}reen;\u4138cy;\u4445cy;\u445Cpf;\uC000\u{1D55C}cr;\uC000\u{1D4C0}\u0B80ABEHabcdefghjlmnoprstuv\u2470\u2481\u2486\u248D\u2491\u250E\u253D\u255A\u2580\u264E\u265E\u2665\u2679\u267D\u269A\u26B2\u26D8\u275D\u2768\u278B\u27C0\u2801\u2812\u0180art\u2477\u247A\u247Cr\xF2\u09C6\xF2\u0395ail;\u691Barr;\u690E\u0100;g\u0994\u248B;\u6A8Bar;\u6962\u0963\u24A5\0\u24AA\0\u24B1\0\0\0\0\0\u24B5\u24BA\0\u24C6\u24C8\u24CD\0\u24F9ute;\u413Amptyv;\u69B4ra\xEE\u084Cbda;\u43BBg\u0180;dl\u088E\u24C1\u24C3;\u6991\xE5\u088E;\u6A85uo\u803B\xAB\u40ABr\u0400;bfhlpst\u0899\u24DE\u24E6\u24E9\u24EB\u24EE\u24F1\u24F5\u0100;f\u089D\u24E3s;\u691Fs;\u691D\xEB\u2252p;\u61ABl;\u6939im;\u6973l;\u61A2\u0180;ae\u24FF\u2500\u2504\u6AABil;\u6919\u0100;s\u2509\u250A\u6AAD;\uC000\u2AAD\uFE00\u0180abr\u2515\u2519\u251Drr;\u690Crk;\u6772\u0100ak\u2522\u252Cc\u0100ek\u2528\u252A;\u407B;\u405B\u0100es\u2531\u2533;\u698Bl\u0100du\u2539\u253B;\u698F;\u698D\u0200aeuy\u2546\u254B\u2556\u2558ron;\u413E\u0100di\u2550\u2554il;\u413C\xEC\u08B0\xE2\u2529;\u443B\u0200cqrs\u2563\u2566\u256D\u257Da;\u6936uo\u0100;r\u0E19\u1746\u0100du\u2572\u2577har;\u6967shar;\u694Bh;\u61B2\u0280;fgqs\u258B\u258C\u0989\u25F3\u25FF\u6264t\u0280ahlrt\u2598\u25A4\u25B7\u25C2\u25E8rrow\u0100;t\u0899\u25A1a\xE9\u24F6arpoon\u0100du\u25AF\u25B4own\xBB\u045Ap\xBB\u0966eftarrows;\u61C7ight\u0180ahs\u25CD\u25D6\u25DErrow\u0100;s\u08F4\u08A7arpoon\xF3\u0F98quigarro\xF7\u21F0hreetimes;\u62CB\u0180;qs\u258B\u0993\u25FAlan\xF4\u09AC\u0280;cdgs\u09AC\u260A\u260D\u261D\u2628c;\u6AA8ot\u0100;o\u2614\u2615\u6A7F\u0100;r\u261A\u261B\u6A81;\u6A83\u0100;e\u2622\u2625\uC000\u22DA\uFE00s;\u6A93\u0280adegs\u2633\u2639\u263D\u2649\u264Bppro\xF8\u24C6ot;\u62D6q\u0100gq\u2643\u2645\xF4\u0989gt\xF2\u248C\xF4\u099Bi\xED\u09B2\u0180ilr\u2655\u08E1\u265Asht;\u697C;\uC000\u{1D529}\u0100;E\u099C\u2663;\u6A91\u0161\u2669\u2676r\u0100du\u25B2\u266E\u0100;l\u0965\u2673;\u696Alk;\u6584cy;\u4459\u0280;acht\u0A48\u2688\u268B\u2691\u2696r\xF2\u25C1orne\xF2\u1D08ard;\u696Bri;\u65FA\u0100io\u269F\u26A4dot;\u4140ust\u0100;a\u26AC\u26AD\u63B0che\xBB\u26AD\u0200Eaes\u26BB\u26BD\u26C9\u26D4;\u6268p\u0100;p\u26C3\u26C4\u6A89rox\xBB\u26C4\u0100;q\u26CE\u26CF\u6A87\u0100;q\u26CE\u26BBim;\u62E6\u0400abnoptwz\u26E9\u26F4\u26F7\u271A\u272F\u2741\u2747\u2750\u0100nr\u26EE\u26F1g;\u67ECr;\u61FDr\xEB\u08C1g\u0180lmr\u26FF\u270D\u2714eft\u0100ar\u09E6\u2707ight\xE1\u09F2apsto;\u67FCight\xE1\u09FDparrow\u0100lr\u2725\u2729ef\xF4\u24EDight;\u61AC\u0180afl\u2736\u2739\u273Dr;\u6985;\uC000\u{1D55D}us;\u6A2Dimes;\u6A34\u0161\u274B\u274Fst;\u6217\xE1\u134E\u0180;ef\u2757\u2758\u1800\u65CAnge\xBB\u2758ar\u0100;l\u2764\u2765\u4028t;\u6993\u0280achmt\u2773\u2776\u277C\u2785\u2787r\xF2\u08A8orne\xF2\u1D8Car\u0100;d\u0F98\u2783;\u696D;\u600Eri;\u62BF\u0300achiqt\u2798\u279D\u0A40\u27A2\u27AE\u27BBquo;\u6039r;\uC000\u{1D4C1}m\u0180;eg\u09B2\u27AA\u27AC;\u6A8D;\u6A8F\u0100bu\u252A\u27B3o\u0100;r\u0E1F\u27B9;\u601Arok;\u4142\u8400<;cdhilqr\u082B\u27D2\u2639\u27DC\u27E0\u27E5\u27EA\u27F0\u0100ci\u27D7\u27D9;\u6AA6r;\u6A79re\xE5\u25F2mes;\u62C9arr;\u6976uest;\u6A7B\u0100Pi\u27F5\u27F9ar;\u6996\u0180;ef\u2800\u092D\u181B\u65C3r\u0100du\u2807\u280Dshar;\u694Ahar;\u6966\u0100en\u2817\u2821rtneqq;\uC000\u2268\uFE00\xC5\u281E\u0700Dacdefhilnopsu\u2840\u2845\u2882\u288E\u2893\u28A0\u28A5\u28A8\u28DA\u28E2\u28E4\u0A83\u28F3\u2902Dot;\u623A\u0200clpr\u284E\u2852\u2863\u287Dr\u803B\xAF\u40AF\u0100et\u2857\u2859;\u6642\u0100;e\u285E\u285F\u6720se\xBB\u285F\u0100;s\u103B\u2868to\u0200;dlu\u103B\u2873\u2877\u287Bow\xEE\u048Cef\xF4\u090F\xF0\u13D1ker;\u65AE\u0100oy\u2887\u288Cmma;\u6A29;\u443Cash;\u6014asuredangle\xBB\u1626r;\uC000\u{1D52A}o;\u6127\u0180cdn\u28AF\u28B4\u28C9ro\u803B\xB5\u40B5\u0200;acd\u1464\u28BD\u28C0\u28C4s\xF4\u16A7ir;\u6AF0ot\u80BB\xB7\u01B5us\u0180;bd\u28D2\u1903\u28D3\u6212\u0100;u\u1D3C\u28D8;\u6A2A\u0163\u28DE\u28E1p;\u6ADB\xF2\u2212\xF0\u0A81\u0100dp\u28E9\u28EEels;\u62A7f;\uC000\u{1D55E}\u0100ct\u28F8\u28FDr;\uC000\u{1D4C2}pos\xBB\u159D\u0180;lm\u2909\u290A\u290D\u43BCtimap;\u62B8\u0C00GLRVabcdefghijlmoprstuvw\u2942\u2953\u297E\u2989\u2998\u29DA\u29E9\u2A15\u2A1A\u2A58\u2A5D\u2A83\u2A95\u2AA4\u2AA8\u2B04\u2B07\u2B44\u2B7F\u2BAE\u2C34\u2C67\u2C7C\u2CE9\u0100gt\u2947\u294B;\uC000\u22D9\u0338\u0100;v\u2950\u0BCF\uC000\u226B\u20D2\u0180elt\u295A\u2972\u2976ft\u0100ar\u2961\u2967rrow;\u61CDightarrow;\u61CE;\uC000\u22D8\u0338\u0100;v\u297B\u0C47\uC000\u226A\u20D2ightarrow;\u61CF\u0100Dd\u298E\u2993ash;\u62AFash;\u62AE\u0280bcnpt\u29A3\u29A7\u29AC\u29B1\u29CCla\xBB\u02DEute;\u4144g;\uC000\u2220\u20D2\u0280;Eiop\u0D84\u29BC\u29C0\u29C5\u29C8;\uC000\u2A70\u0338d;\uC000\u224B\u0338s;\u4149ro\xF8\u0D84ur\u0100;a\u29D3\u29D4\u666El\u0100;s\u29D3\u0B38\u01F3\u29DF\0\u29E3p\u80BB\xA0\u0B37mp\u0100;e\u0BF9\u0C00\u0280aeouy\u29F4\u29FE\u2A03\u2A10\u2A13\u01F0\u29F9\0\u29FB;\u6A43on;\u4148dil;\u4146ng\u0100;d\u0D7E\u2A0Aot;\uC000\u2A6D\u0338p;\u6A42;\u443Dash;\u6013\u0380;Aadqsx\u0B92\u2A29\u2A2D\u2A3B\u2A41\u2A45\u2A50rr;\u61D7r\u0100hr\u2A33\u2A36k;\u6924\u0100;o\u13F2\u13F0ot;\uC000\u2250\u0338ui\xF6\u0B63\u0100ei\u2A4A\u2A4Ear;\u6928\xED\u0B98ist\u0100;s\u0BA0\u0B9Fr;\uC000\u{1D52B}\u0200Eest\u0BC5\u2A66\u2A79\u2A7C\u0180;qs\u0BBC\u2A6D\u0BE1\u0180;qs\u0BBC\u0BC5\u2A74lan\xF4\u0BE2i\xED\u0BEA\u0100;r\u0BB6\u2A81\xBB\u0BB7\u0180Aap\u2A8A\u2A8D\u2A91r\xF2\u2971rr;\u61AEar;\u6AF2\u0180;sv\u0F8D\u2A9C\u0F8C\u0100;d\u2AA1\u2AA2\u62FC;\u62FAcy;\u445A\u0380AEadest\u2AB7\u2ABA\u2ABE\u2AC2\u2AC5\u2AF6\u2AF9r\xF2\u2966;\uC000\u2266\u0338rr;\u619Ar;\u6025\u0200;fqs\u0C3B\u2ACE\u2AE3\u2AEFt\u0100ar\u2AD4\u2AD9rro\xF7\u2AC1ightarro\xF7\u2A90\u0180;qs\u0C3B\u2ABA\u2AEAlan\xF4\u0C55\u0100;s\u0C55\u2AF4\xBB\u0C36i\xED\u0C5D\u0100;r\u0C35\u2AFEi\u0100;e\u0C1A\u0C25i\xE4\u0D90\u0100pt\u2B0C\u2B11f;\uC000\u{1D55F}\u8180\xAC;in\u2B19\u2B1A\u2B36\u40ACn\u0200;Edv\u0B89\u2B24\u2B28\u2B2E;\uC000\u22F9\u0338ot;\uC000\u22F5\u0338\u01E1\u0B89\u2B33\u2B35;\u62F7;\u62F6i\u0100;v\u0CB8\u2B3C\u01E1\u0CB8\u2B41\u2B43;\u62FE;\u62FD\u0180aor\u2B4B\u2B63\u2B69r\u0200;ast\u0B7B\u2B55\u2B5A\u2B5Flle\xEC\u0B7Bl;\uC000\u2AFD\u20E5;\uC000\u2202\u0338lint;\u6A14\u0180;ce\u0C92\u2B70\u2B73u\xE5\u0CA5\u0100;c\u0C98\u2B78\u0100;e\u0C92\u2B7D\xF1\u0C98\u0200Aait\u2B88\u2B8B\u2B9D\u2BA7r\xF2\u2988rr\u0180;cw\u2B94\u2B95\u2B99\u619B;\uC000\u2933\u0338;\uC000\u219D\u0338ghtarrow\xBB\u2B95ri\u0100;e\u0CCB\u0CD6\u0380chimpqu\u2BBD\u2BCD\u2BD9\u2B04\u0B78\u2BE4\u2BEF\u0200;cer\u0D32\u2BC6\u0D37\u2BC9u\xE5\u0D45;\uC000\u{1D4C3}ort\u026D\u2B05\0\0\u2BD6ar\xE1\u2B56m\u0100;e\u0D6E\u2BDF\u0100;q\u0D74\u0D73su\u0100bp\u2BEB\u2BED\xE5\u0CF8\xE5\u0D0B\u0180bcp\u2BF6\u2C11\u2C19\u0200;Ees\u2BFF\u2C00\u0D22\u2C04\u6284;\uC000\u2AC5\u0338et\u0100;e\u0D1B\u2C0Bq\u0100;q\u0D23\u2C00c\u0100;e\u0D32\u2C17\xF1\u0D38\u0200;Ees\u2C22\u2C23\u0D5F\u2C27\u6285;\uC000\u2AC6\u0338et\u0100;e\u0D58\u2C2Eq\u0100;q\u0D60\u2C23\u0200gilr\u2C3D\u2C3F\u2C45\u2C47\xEC\u0BD7lde\u803B\xF1\u40F1\xE7\u0C43iangle\u0100lr\u2C52\u2C5Ceft\u0100;e\u0C1A\u2C5A\xF1\u0C26ight\u0100;e\u0CCB\u2C65\xF1\u0CD7\u0100;m\u2C6C\u2C6D\u43BD\u0180;es\u2C74\u2C75\u2C79\u4023ro;\u6116p;\u6007\u0480DHadgilrs\u2C8F\u2C94\u2C99\u2C9E\u2CA3\u2CB0\u2CB6\u2CD3\u2CE3ash;\u62ADarr;\u6904p;\uC000\u224D\u20D2ash;\u62AC\u0100et\u2CA8\u2CAC;\uC000\u2265\u20D2;\uC000>\u20D2nfin;\u69DE\u0180Aet\u2CBD\u2CC1\u2CC5rr;\u6902;\uC000\u2264\u20D2\u0100;r\u2CCA\u2CCD\uC000<\u20D2ie;\uC000\u22B4\u20D2\u0100At\u2CD8\u2CDCrr;\u6903rie;\uC000\u22B5\u20D2im;\uC000\u223C\u20D2\u0180Aan\u2CF0\u2CF4\u2D02rr;\u61D6r\u0100hr\u2CFA\u2CFDk;\u6923\u0100;o\u13E7\u13E5ear;\u6927\u1253\u1A95\0\0\0\0\0\0\0\0\0\0\0\0\0\u2D2D\0\u2D38\u2D48\u2D60\u2D65\u2D72\u2D84\u1B07\0\0\u2D8D\u2DAB\0\u2DC8\u2DCE\0\u2DDC\u2E19\u2E2B\u2E3E\u2E43\u0100cs\u2D31\u1A97ute\u803B\xF3\u40F3\u0100iy\u2D3C\u2D45r\u0100;c\u1A9E\u2D42\u803B\xF4\u40F4;\u443E\u0280abios\u1AA0\u2D52\u2D57\u01C8\u2D5Alac;\u4151v;\u6A38old;\u69BClig;\u4153\u0100cr\u2D69\u2D6Dir;\u69BF;\uC000\u{1D52C}\u036F\u2D79\0\0\u2D7C\0\u2D82n;\u42DBave\u803B\xF2\u40F2;\u69C1\u0100bm\u2D88\u0DF4ar;\u69B5\u0200acit\u2D95\u2D98\u2DA5\u2DA8r\xF2\u1A80\u0100ir\u2D9D\u2DA0r;\u69BEoss;\u69BBn\xE5\u0E52;\u69C0\u0180aei\u2DB1\u2DB5\u2DB9cr;\u414Dga;\u43C9\u0180cdn\u2DC0\u2DC5\u01CDron;\u43BF;\u69B6pf;\uC000\u{1D560}\u0180ael\u2DD4\u2DD7\u01D2r;\u69B7rp;\u69B9\u0380;adiosv\u2DEA\u2DEB\u2DEE\u2E08\u2E0D\u2E10\u2E16\u6228r\xF2\u1A86\u0200;efm\u2DF7\u2DF8\u2E02\u2E05\u6A5Dr\u0100;o\u2DFE\u2DFF\u6134f\xBB\u2DFF\u803B\xAA\u40AA\u803B\xBA\u40BAgof;\u62B6r;\u6A56lope;\u6A57;\u6A5B\u0180clo\u2E1F\u2E21\u2E27\xF2\u2E01ash\u803B\xF8\u40F8l;\u6298i\u016C\u2E2F\u2E34de\u803B\xF5\u40F5es\u0100;a\u01DB\u2E3As;\u6A36ml\u803B\xF6\u40F6bar;\u633D\u0AE1\u2E5E\0\u2E7D\0\u2E80\u2E9D\0\u2EA2\u2EB9\0\0\u2ECB\u0E9C\0\u2F13\0\0\u2F2B\u2FBC\0\u2FC8r\u0200;ast\u0403\u2E67\u2E72\u0E85\u8100\xB6;l\u2E6D\u2E6E\u40B6le\xEC\u0403\u0269\u2E78\0\0\u2E7Bm;\u6AF3;\u6AFDy;\u443Fr\u0280cimpt\u2E8B\u2E8F\u2E93\u1865\u2E97nt;\u4025od;\u402Eil;\u6030enk;\u6031r;\uC000\u{1D52D}\u0180imo\u2EA8\u2EB0\u2EB4\u0100;v\u2EAD\u2EAE\u43C6;\u43D5ma\xF4\u0A76ne;\u660E\u0180;tv\u2EBF\u2EC0\u2EC8\u43C0chfork\xBB\u1FFD;\u43D6\u0100au\u2ECF\u2EDFn\u0100ck\u2ED5\u2EDDk\u0100;h\u21F4\u2EDB;\u610E\xF6\u21F4s\u0480;abcdemst\u2EF3\u2EF4\u1908\u2EF9\u2EFD\u2F04\u2F06\u2F0A\u2F0E\u402Bcir;\u6A23ir;\u6A22\u0100ou\u1D40\u2F02;\u6A25;\u6A72n\u80BB\xB1\u0E9Dim;\u6A26wo;\u6A27\u0180ipu\u2F19\u2F20\u2F25ntint;\u6A15f;\uC000\u{1D561}nd\u803B\xA3\u40A3\u0500;Eaceinosu\u0EC8\u2F3F\u2F41\u2F44\u2F47\u2F81\u2F89\u2F92\u2F7E\u2FB6;\u6AB3p;\u6AB7u\xE5\u0ED9\u0100;c\u0ECE\u2F4C\u0300;acens\u0EC8\u2F59\u2F5F\u2F66\u2F68\u2F7Eppro\xF8\u2F43urlye\xF1\u0ED9\xF1\u0ECE\u0180aes\u2F6F\u2F76\u2F7Approx;\u6AB9qq;\u6AB5im;\u62E8i\xED\u0EDFme\u0100;s\u2F88\u0EAE\u6032\u0180Eas\u2F78\u2F90\u2F7A\xF0\u2F75\u0180dfp\u0EEC\u2F99\u2FAF\u0180als\u2FA0\u2FA5\u2FAAlar;\u632Eine;\u6312urf;\u6313\u0100;t\u0EFB\u2FB4\xEF\u0EFBrel;\u62B0\u0100ci\u2FC0\u2FC5r;\uC000\u{1D4C5};\u43C8ncsp;\u6008\u0300fiopsu\u2FDA\u22E2\u2FDF\u2FE5\u2FEB\u2FF1r;\uC000\u{1D52E}pf;\uC000\u{1D562}rime;\u6057cr;\uC000\u{1D4C6}\u0180aeo\u2FF8\u3009\u3013t\u0100ei\u2FFE\u3005rnion\xF3\u06B0nt;\u6A16st\u0100;e\u3010\u3011\u403F\xF1\u1F19\xF4\u0F14\u0A80ABHabcdefhilmnoprstux\u3040\u3051\u3055\u3059\u30E0\u310E\u312B\u3147\u3162\u3172\u318E\u3206\u3215\u3224\u3229\u3258\u326E\u3272\u3290\u32B0\u32B7\u0180art\u3047\u304A\u304Cr\xF2\u10B3\xF2\u03DDail;\u691Car\xF2\u1C65ar;\u6964\u0380cdenqrt\u3068\u3075\u3078\u307F\u308F\u3094\u30CC\u0100eu\u306D\u3071;\uC000\u223D\u0331te;\u4155i\xE3\u116Emptyv;\u69B3g\u0200;del\u0FD1\u3089\u308B\u308D;\u6992;\u69A5\xE5\u0FD1uo\u803B\xBB\u40BBr\u0580;abcfhlpstw\u0FDC\u30AC\u30AF\u30B7\u30B9\u30BC\u30BE\u30C0\u30C3\u30C7\u30CAp;\u6975\u0100;f\u0FE0\u30B4s;\u6920;\u6933s;\u691E\xEB\u225D\xF0\u272El;\u6945im;\u6974l;\u61A3;\u619D\u0100ai\u30D1\u30D5il;\u691Ao\u0100;n\u30DB\u30DC\u6236al\xF3\u0F1E\u0180abr\u30E7\u30EA\u30EEr\xF2\u17E5rk;\u6773\u0100ak\u30F3\u30FDc\u0100ek\u30F9\u30FB;\u407D;\u405D\u0100es\u3102\u3104;\u698Cl\u0100du\u310A\u310C;\u698E;\u6990\u0200aeuy\u3117\u311C\u3127\u3129ron;\u4159\u0100di\u3121\u3125il;\u4157\xEC\u0FF2\xE2\u30FA;\u4440\u0200clqs\u3134\u3137\u313D\u3144a;\u6937dhar;\u6969uo\u0100;r\u020E\u020Dh;\u61B3\u0180acg\u314E\u315F\u0F44l\u0200;ips\u0F78\u3158\u315B\u109Cn\xE5\u10BBar\xF4\u0FA9t;\u65AD\u0180ilr\u3169\u1023\u316Esht;\u697D;\uC000\u{1D52F}\u0100ao\u3177\u3186r\u0100du\u317D\u317F\xBB\u047B\u0100;l\u1091\u3184;\u696C\u0100;v\u318B\u318C\u43C1;\u43F1\u0180gns\u3195\u31F9\u31FCht\u0300ahlrst\u31A4\u31B0\u31C2\u31D8\u31E4\u31EErrow\u0100;t\u0FDC\u31ADa\xE9\u30C8arpoon\u0100du\u31BB\u31BFow\xEE\u317Ep\xBB\u1092eft\u0100ah\u31CA\u31D0rrow\xF3\u0FEAarpoon\xF3\u0551ightarrows;\u61C9quigarro\xF7\u30CBhreetimes;\u62CCg;\u42DAingdotse\xF1\u1F32\u0180ahm\u320D\u3210\u3213r\xF2\u0FEAa\xF2\u0551;\u600Foust\u0100;a\u321E\u321F\u63B1che\xBB\u321Fmid;\u6AEE\u0200abpt\u3232\u323D\u3240\u3252\u0100nr\u3237\u323Ag;\u67EDr;\u61FEr\xEB\u1003\u0180afl\u3247\u324A\u324Er;\u6986;\uC000\u{1D563}us;\u6A2Eimes;\u6A35\u0100ap\u325D\u3267r\u0100;g\u3263\u3264\u4029t;\u6994olint;\u6A12ar\xF2\u31E3\u0200achq\u327B\u3280\u10BC\u3285quo;\u603Ar;\uC000\u{1D4C7}\u0100bu\u30FB\u328Ao\u0100;r\u0214\u0213\u0180hir\u3297\u329B\u32A0re\xE5\u31F8mes;\u62CAi\u0200;efl\u32AA\u1059\u1821\u32AB\u65B9tri;\u69CEluhar;\u6968;\u611E\u0D61\u32D5\u32DB\u32DF\u332C\u3338\u3371\0\u337A\u33A4\0\0\u33EC\u33F0\0\u3428\u3448\u345A\u34AD\u34B1\u34CA\u34F1\0\u3616\0\0\u3633cute;\u415Bqu\xEF\u27BA\u0500;Eaceinpsy\u11ED\u32F3\u32F5\u32FF\u3302\u330B\u330F\u331F\u3326\u3329;\u6AB4\u01F0\u32FA\0\u32FC;\u6AB8on;\u4161u\xE5\u11FE\u0100;d\u11F3\u3307il;\u415Frc;\u415D\u0180Eas\u3316\u3318\u331B;\u6AB6p;\u6ABAim;\u62E9olint;\u6A13i\xED\u1204;\u4441ot\u0180;be\u3334\u1D47\u3335\u62C5;\u6A66\u0380Aacmstx\u3346\u334A\u3357\u335B\u335E\u3363\u336Drr;\u61D8r\u0100hr\u3350\u3352\xEB\u2228\u0100;o\u0A36\u0A34t\u803B\xA7\u40A7i;\u403Bwar;\u6929m\u0100in\u3369\xF0nu\xF3\xF1t;\u6736r\u0100;o\u3376\u2055\uC000\u{1D530}\u0200acoy\u3382\u3386\u3391\u33A0rp;\u666F\u0100hy\u338B\u338Fcy;\u4449;\u4448rt\u026D\u3399\0\0\u339Ci\xE4\u1464ara\xEC\u2E6F\u803B\xAD\u40AD\u0100gm\u33A8\u33B4ma\u0180;fv\u33B1\u33B2\u33B2\u43C3;\u43C2\u0400;deglnpr\u12AB\u33C5\u33C9\u33CE\u33D6\u33DE\u33E1\u33E6ot;\u6A6A\u0100;q\u12B1\u12B0\u0100;E\u33D3\u33D4\u6A9E;\u6AA0\u0100;E\u33DB\u33DC\u6A9D;\u6A9Fe;\u6246lus;\u6A24arr;\u6972ar\xF2\u113D\u0200aeit\u33F8\u3408\u340F\u3417\u0100ls\u33FD\u3404lsetm\xE9\u336Ahp;\u6A33parsl;\u69E4\u0100dl\u1463\u3414e;\u6323\u0100;e\u341C\u341D\u6AAA\u0100;s\u3422\u3423\u6AAC;\uC000\u2AAC\uFE00\u0180flp\u342E\u3433\u3442tcy;\u444C\u0100;b\u3438\u3439\u402F\u0100;a\u343E\u343F\u69C4r;\u633Ff;\uC000\u{1D564}a\u0100dr\u344D\u0402es\u0100;u\u3454\u3455\u6660it\xBB\u3455\u0180csu\u3460\u3479\u349F\u0100au\u3465\u346Fp\u0100;s\u1188\u346B;\uC000\u2293\uFE00p\u0100;s\u11B4\u3475;\uC000\u2294\uFE00u\u0100bp\u347F\u348F\u0180;es\u1197\u119C\u3486et\u0100;e\u1197\u348D\xF1\u119D\u0180;es\u11A8\u11AD\u3496et\u0100;e\u11A8\u349D\xF1\u11AE\u0180;af\u117B\u34A6\u05B0r\u0165\u34AB\u05B1\xBB\u117Car\xF2\u1148\u0200cemt\u34B9\u34BE\u34C2\u34C5r;\uC000\u{1D4C8}tm\xEE\xF1i\xEC\u3415ar\xE6\u11BE\u0100ar\u34CE\u34D5r\u0100;f\u34D4\u17BF\u6606\u0100an\u34DA\u34EDight\u0100ep\u34E3\u34EApsilo\xEE\u1EE0h\xE9\u2EAFs\xBB\u2852\u0280bcmnp\u34FB\u355E\u1209\u358B\u358E\u0480;Edemnprs\u350E\u350F\u3511\u3515\u351E\u3523\u352C\u3531\u3536\u6282;\u6AC5ot;\u6ABD\u0100;d\u11DA\u351Aot;\u6AC3ult;\u6AC1\u0100Ee\u3528\u352A;\u6ACB;\u628Alus;\u6ABFarr;\u6979\u0180eiu\u353D\u3552\u3555t\u0180;en\u350E\u3545\u354Bq\u0100;q\u11DA\u350Feq\u0100;q\u352B\u3528m;\u6AC7\u0100bp\u355A\u355C;\u6AD5;\u6AD3c\u0300;acens\u11ED\u356C\u3572\u3579\u357B\u3326ppro\xF8\u32FAurlye\xF1\u11FE\xF1\u11F3\u0180aes\u3582\u3588\u331Bppro\xF8\u331Aq\xF1\u3317g;\u666A\u0680123;Edehlmnps\u35A9\u35AC\u35AF\u121C\u35B2\u35B4\u35C0\u35C9\u35D5\u35DA\u35DF\u35E8\u35ED\u803B\xB9\u40B9\u803B\xB2\u40B2\u803B\xB3\u40B3;\u6AC6\u0100os\u35B9\u35BCt;\u6ABEub;\u6AD8\u0100;d\u1222\u35C5ot;\u6AC4s\u0100ou\u35CF\u35D2l;\u67C9b;\u6AD7arr;\u697Bult;\u6AC2\u0100Ee\u35E4\u35E6;\u6ACC;\u628Blus;\u6AC0\u0180eiu\u35F4\u3609\u360Ct\u0180;en\u121C\u35FC\u3602q\u0100;q\u1222\u35B2eq\u0100;q\u35E7\u35E4m;\u6AC8\u0100bp\u3611\u3613;\u6AD4;\u6AD6\u0180Aan\u361C\u3620\u362Drr;\u61D9r\u0100hr\u3626\u3628\xEB\u222E\u0100;o\u0A2B\u0A29war;\u692Alig\u803B\xDF\u40DF\u0BE1\u3651\u365D\u3660\u12CE\u3673\u3679\0\u367E\u36C2\0\0\0\0\0\u36DB\u3703\0\u3709\u376C\0\0\0\u3787\u0272\u3656\0\0\u365Bget;\u6316;\u43C4r\xEB\u0E5F\u0180aey\u3666\u366B\u3670ron;\u4165dil;\u4163;\u4442lrec;\u6315r;\uC000\u{1D531}\u0200eiko\u3686\u369D\u36B5\u36BC\u01F2\u368B\0\u3691e\u01004f\u1284\u1281a\u0180;sv\u3698\u3699\u369B\u43B8ym;\u43D1\u0100cn\u36A2\u36B2k\u0100as\u36A8\u36AEppro\xF8\u12C1im\xBB\u12ACs\xF0\u129E\u0100as\u36BA\u36AE\xF0\u12C1rn\u803B\xFE\u40FE\u01EC\u031F\u36C6\u22E7es\u8180\xD7;bd\u36CF\u36D0\u36D8\u40D7\u0100;a\u190F\u36D5r;\u6A31;\u6A30\u0180eps\u36E1\u36E3\u3700\xE1\u2A4D\u0200;bcf\u0486\u36EC\u36F0\u36F4ot;\u6336ir;\u6AF1\u0100;o\u36F9\u36FC\uC000\u{1D565}rk;\u6ADA\xE1\u3362rime;\u6034\u0180aip\u370F\u3712\u3764d\xE5\u1248\u0380adempst\u3721\u374D\u3740\u3751\u3757\u375C\u375Fngle\u0280;dlqr\u3730\u3731\u3736\u3740\u3742\u65B5own\xBB\u1DBBeft\u0100;e\u2800\u373E\xF1\u092E;\u625Cight\u0100;e\u32AA\u374B\xF1\u105Aot;\u65ECinus;\u6A3Alus;\u6A39b;\u69CDime;\u6A3Bezium;\u63E2\u0180cht\u3772\u377D\u3781\u0100ry\u3777\u377B;\uC000\u{1D4C9};\u4446cy;\u445Brok;\u4167\u0100io\u378B\u378Ex\xF4\u1777head\u0100lr\u3797\u37A0eftarro\xF7\u084Fightarrow\xBB\u0F5D\u0900AHabcdfghlmoprstuw\u37D0\u37D3\u37D7\u37E4\u37F0\u37FC\u380E\u381C\u3823\u3834\u3851\u385D\u386B\u38A9\u38CC\u38D2\u38EA\u38F6r\xF2\u03EDar;\u6963\u0100cr\u37DC\u37E2ute\u803B\xFA\u40FA\xF2\u1150r\u01E3\u37EA\0\u37EDy;\u445Eve;\u416D\u0100iy\u37F5\u37FArc\u803B\xFB\u40FB;\u4443\u0180abh\u3803\u3806\u380Br\xF2\u13ADlac;\u4171a\xF2\u13C3\u0100ir\u3813\u3818sht;\u697E;\uC000\u{1D532}rave\u803B\xF9\u40F9\u0161\u3827\u3831r\u0100lr\u382C\u382E\xBB\u0957\xBB\u1083lk;\u6580\u0100ct\u3839\u384D\u026F\u383F\0\0\u384Arn\u0100;e\u3845\u3846\u631Cr\xBB\u3846op;\u630Fri;\u65F8\u0100al\u3856\u385Acr;\u416B\u80BB\xA8\u0349\u0100gp\u3862\u3866on;\u4173f;\uC000\u{1D566}\u0300adhlsu\u114B\u3878\u387D\u1372\u3891\u38A0own\xE1\u13B3arpoon\u0100lr\u3888\u388Cef\xF4\u382Digh\xF4\u382Fi\u0180;hl\u3899\u389A\u389C\u43C5\xBB\u13FAon\xBB\u389Aparrows;\u61C8\u0180cit\u38B0\u38C4\u38C8\u026F\u38B6\0\0\u38C1rn\u0100;e\u38BC\u38BD\u631Dr\xBB\u38BDop;\u630Eng;\u416Fri;\u65F9cr;\uC000\u{1D4CA}\u0180dir\u38D9\u38DD\u38E2ot;\u62F0lde;\u4169i\u0100;f\u3730\u38E8\xBB\u1813\u0100am\u38EF\u38F2r\xF2\u38A8l\u803B\xFC\u40FCangle;\u69A7\u0780ABDacdeflnoprsz\u391C\u391F\u3929\u392D\u39B5\u39B8\u39BD\u39DF\u39E4\u39E8\u39F3\u39F9\u39FD\u3A01\u3A20r\xF2\u03F7ar\u0100;v\u3926\u3927\u6AE8;\u6AE9as\xE8\u03E1\u0100nr\u3932\u3937grt;\u699C\u0380eknprst\u34E3\u3946\u394B\u3952\u395D\u3964\u3996app\xE1\u2415othin\xE7\u1E96\u0180hir\u34EB\u2EC8\u3959op\xF4\u2FB5\u0100;h\u13B7\u3962\xEF\u318D\u0100iu\u3969\u396Dgm\xE1\u33B3\u0100bp\u3972\u3984setneq\u0100;q\u397D\u3980\uC000\u228A\uFE00;\uC000\u2ACB\uFE00setneq\u0100;q\u398F\u3992\uC000\u228B\uFE00;\uC000\u2ACC\uFE00\u0100hr\u399B\u399Fet\xE1\u369Ciangle\u0100lr\u39AA\u39AFeft\xBB\u0925ight\xBB\u1051y;\u4432ash\xBB\u1036\u0180elr\u39C4\u39D2\u39D7\u0180;be\u2DEA\u39CB\u39CFar;\u62BBq;\u625Alip;\u62EE\u0100bt\u39DC\u1468a\xF2\u1469r;\uC000\u{1D533}tr\xE9\u39AEsu\u0100bp\u39EF\u39F1\xBB\u0D1C\xBB\u0D59pf;\uC000\u{1D567}ro\xF0\u0EFBtr\xE9\u39B4\u0100cu\u3A06\u3A0Br;\uC000\u{1D4CB}\u0100bp\u3A10\u3A18n\u0100Ee\u3980\u3A16\xBB\u397En\u0100Ee\u3992\u3A1E\xBB\u3990igzag;\u699A\u0380cefoprs\u3A36\u3A3B\u3A56\u3A5B\u3A54\u3A61\u3A6Airc;\u4175\u0100di\u3A40\u3A51\u0100bg\u3A45\u3A49ar;\u6A5Fe\u0100;q\u15FA\u3A4F;\u6259erp;\u6118r;\uC000\u{1D534}pf;\uC000\u{1D568}\u0100;e\u1479\u3A66at\xE8\u1479cr;\uC000\u{1D4CC}\u0AE3\u178E\u3A87\0\u3A8B\0\u3A90\u3A9B\0\0\u3A9D\u3AA8\u3AAB\u3AAF\0\0\u3AC3\u3ACE\0\u3AD8\u17DC\u17DFtr\xE9\u17D1r;\uC000\u{1D535}\u0100Aa\u3A94\u3A97r\xF2\u03C3r\xF2\u09F6;\u43BE\u0100Aa\u3AA1\u3AA4r\xF2\u03B8r\xF2\u09EBa\xF0\u2713is;\u62FB\u0180dpt\u17A4\u3AB5\u3ABE\u0100fl\u3ABA\u17A9;\uC000\u{1D569}im\xE5\u17B2\u0100Aa\u3AC7\u3ACAr\xF2\u03CEr\xF2\u0A01\u0100cq\u3AD2\u17B8r;\uC000\u{1D4CD}\u0100pt\u17D6\u3ADCr\xE9\u17D4\u0400acefiosu\u3AF0\u3AFD\u3B08\u3B0C\u3B11\u3B15\u3B1B\u3B21c\u0100uy\u3AF6\u3AFBte\u803B\xFD\u40FD;\u444F\u0100iy\u3B02\u3B06rc;\u4177;\u444Bn\u803B\xA5\u40A5r;\uC000\u{1D536}cy;\u4457pf;\uC000\u{1D56A}cr;\uC000\u{1D4CE}\u0100cm\u3B26\u3B29y;\u444El\u803B\xFF\u40FF\u0500acdefhiosw\u3B42\u3B48\u3B54\u3B58\u3B64\u3B69\u3B6D\u3B74\u3B7A\u3B80cute;\u417A\u0100ay\u3B4D\u3B52ron;\u417E;\u4437ot;\u417C\u0100et\u3B5D\u3B61tr\xE6\u155Fa;\u43B6r;\uC000\u{1D537}cy;\u4436grarr;\u61DDpf;\uC000\u{1D56B}cr;\uC000\u{1D4CF}\u0100jn\u3B85\u3B87;\u600Dj;\u600C'.split("").map(e=>e.charCodeAt(0)));var ge,Wt=new Map([[0,65533],[128,8364],[130,8218],[131,402],[132,8222],[133,8230],[134,8224],[135,8225],[136,710],[137,8240],[138,352],[139,8249],[140,338],[142,381],[145,8216],[146,8217],[147,8220],[148,8221],[149,8226],[150,8211],[151,8212],[152,732],[153,8482],[154,353],[155,8250],[156,339],[158,382],[159,376]]),We=(ge=String.fromCodePoint)!==null&&ge!==void 0?ge:function(e){let t="";return e>65535&&(e-=65536,t+=String.fromCharCode(e>>>10&1023|55296),e=56320|e&1023),t+=String.fromCharCode(e),t};function Re(e){var t;return e>=55296&&e<=57343||e>1114111?65533:(t=Wt.get(e))!==null&&t!==void 0?t:e}var O;(function(e){e[e.NUM=35]="NUM",e[e.SEMI=59]="SEMI",e[e.EQUALS=61]="EQUALS",e[e.ZERO=48]="ZERO",e[e.NINE=57]="NINE",e[e.LOWER_A=97]="LOWER_A",e[e.LOWER_F=102]="LOWER_F",e[e.LOWER_X=120]="LOWER_X",e[e.LOWER_Z=122]="LOWER_Z",e[e.UPPER_A=65]="UPPER_A",e[e.UPPER_F=70]="UPPER_F",e[e.UPPER_Z=90]="UPPER_Z"})(O||(O={}));var Kt=32,F;(function(e){e[e.VALUE_LENGTH=49152]="VALUE_LENGTH",e[e.BRANCH_LENGTH=16256]="BRANCH_LENGTH",e[e.JUMP_TABLE=127]="JUMP_TABLE"})(F||(F={}));function De(e){return e>=O.ZERO&&e<=O.NINE}function Vt(e){return e>=O.UPPER_A&&e<=O.UPPER_F||e>=O.LOWER_A&&e<=O.LOWER_F}function zt(e){return e>=O.UPPER_A&&e<=O.UPPER_Z||e>=O.LOWER_A&&e<=O.LOWER_Z||De(e)}function jt(e){return e===O.EQUALS||zt(e)}var C;(function(e){e[e.EntityStart=0]="EntityStart",e[e.NumericStart=1]="NumericStart",e[e.NumericDecimal=2]="NumericDecimal",e[e.NumericHex=3]="NumericHex",e[e.NamedEntity=4]="NamedEntity"})(C||(C={}));var H;(function(e){e[e.Legacy=0]="Legacy",e[e.Strict=1]="Strict",e[e.Attribute=2]="Attribute"})(H||(H={}));var Te=class{constructor(t,a,r){this.decodeTree=t,this.emitCodePoint=a,this.errors=r,this.state=C.EntityStart,this.consumed=1,this.result=0,this.treeIndex=0,this.excess=1,this.decodeMode=H.Strict}startEntity(t){this.decodeMode=t,this.state=C.EntityStart,this.result=0,this.treeIndex=0,this.excess=1,this.consumed=1}write(t,a){switch(this.state){case C.EntityStart:return t.charCodeAt(a)===O.NUM?(this.state=C.NumericStart,this.consumed+=1,this.stateNumericStart(t,a+1)):(this.state=C.NamedEntity,this.stateNamedEntity(t,a));case C.NumericStart:return this.stateNumericStart(t,a);case C.NumericDecimal:return this.stateNumericDecimal(t,a);case C.NumericHex:return this.stateNumericHex(t,a);case C.NamedEntity:return this.stateNamedEntity(t,a)}}stateNumericStart(t,a){return a>=t.length?-1:(t.charCodeAt(a)|Kt)===O.LOWER_X?(this.state=C.NumericHex,this.consumed+=1,this.stateNumericHex(t,a+1)):(this.state=C.NumericDecimal,this.stateNumericDecimal(t,a))}addToNumericResult(t,a,r,c){if(a!==r){let h=r-a;this.result=this.result*Math.pow(c,h)+Number.parseInt(t.substr(a,h),c),this.consumed+=h}}stateNumericHex(t,a){let r=a;for(;a<t.length;){let c=t.charCodeAt(a);if(De(c)||Vt(c))a+=1;else return this.addToNumericResult(t,r,a,16),this.emitNumericEntity(c,3)}return this.addToNumericResult(t,r,a,16),-1}stateNumericDecimal(t,a){let r=a;for(;a<t.length;){let c=t.charCodeAt(a);if(De(c))a+=1;else return this.addToNumericResult(t,r,a,10),this.emitNumericEntity(c,2)}return this.addToNumericResult(t,r,a,10),-1}emitNumericEntity(t,a){var r;if(this.consumed<=a)return(r=this.errors)===null||r===void 0||r.absenceOfDigitsInNumericCharacterReference(this.consumed),0;if(t===O.SEMI)this.consumed+=1;else if(this.decodeMode===H.Strict)return 0;return this.emitCodePoint(Re(this.result),this.consumed),this.errors&&(t!==O.SEMI&&this.errors.missingSemicolonAfterCharacterReference(),this.errors.validateNumericCharacterReference(this.result)),this.consumed}stateNamedEntity(t,a){let{decodeTree:r}=this,c=r[this.treeIndex],h=(c&F.VALUE_LENGTH)>>14;for(;a<t.length;a++,this.excess++){let l=t.charCodeAt(a);if(this.treeIndex=Jt(r,c,this.treeIndex+Math.max(1,h),l),this.treeIndex<0)return this.result===0||this.decodeMode===H.Attribute&&(h===0||jt(l))?0:this.emitNotTerminatedNamedEntity();if(c=r[this.treeIndex],h=(c&F.VALUE_LENGTH)>>14,h!==0){if(l===O.SEMI)return this.emitNamedEntityData(this.treeIndex,h,this.consumed+this.excess);this.decodeMode!==H.Strict&&(this.result=this.treeIndex,this.consumed+=this.excess,this.excess=0)}}return-1}emitNotTerminatedNamedEntity(){var t;let{result:a,decodeTree:r}=this,c=(r[a]&F.VALUE_LENGTH)>>14;return this.emitNamedEntityData(a,c,this.consumed),(t=this.errors)===null||t===void 0||t.missingSemicolonAfterCharacterReference(),this.consumed}emitNamedEntityData(t,a,r){let{decodeTree:c}=this;return this.emitCodePoint(a===1?c[t]&~F.VALUE_LENGTH:c[t+1],r),a===3&&this.emitCodePoint(c[t+2],r),r}end(){var t;switch(this.state){case C.NamedEntity:return this.result!==0&&(this.decodeMode!==H.Attribute||this.result===this.treeIndex)?this.emitNotTerminatedNamedEntity():0;case C.NumericDecimal:return this.emitNumericEntity(0,2);case C.NumericHex:return this.emitNumericEntity(0,3);case C.NumericStart:return(t=this.errors)===null||t===void 0||t.absenceOfDigitsInNumericCharacterReference(this.consumed),0;case C.EntityStart:return 0}}};function Jt(e,t,a,r){let c=(t&F.BRANCH_LENGTH)>>7,h=t&F.JUMP_TABLE;if(c===0)return h!==0&&r===h?a:-1;if(h){let _=r-h;return _<0||_>=c?-1:e[a+_]-1}let l=a,f=l+c-1;for(;l<=f;){let _=l+f>>>1,I=e[_];if(I<r)l=_+1;else if(I>r)f=_-1;else return e[_+c]}return-1}var E;(function(e){e.HTML="http://www.w3.org/1999/xhtml",e.MATHML="http://www.w3.org/1998/Math/MathML",e.SVG="http://www.w3.org/2000/svg",e.XLINK="http://www.w3.org/1999/xlink",e.XML="http://www.w3.org/XML/1998/namespace",e.XMLNS="http://www.w3.org/2000/xmlns/"})(E||(E={}));var U;(function(e){e.TYPE="type",e.ACTION="action",e.ENCODING="encoding",e.PROMPT="prompt",e.NAME="name",e.COLOR="color",e.FACE="face",e.SIZE="size"})(U||(U={}));var R;(function(e){e.NO_QUIRKS="no-quirks",e.QUIRKS="quirks",e.LIMITED_QUIRKS="limited-quirks"})(R||(R={}));var o;(function(e){e.A="a",e.ADDRESS="address",e.ANNOTATION_XML="annotation-xml",e.APPLET="applet",e.AREA="area",e.ARTICLE="article",e.ASIDE="aside",e.B="b",e.BASE="base",e.BASEFONT="basefont",e.BGSOUND="bgsound",e.BIG="big",e.BLOCKQUOTE="blockquote",e.BODY="body",e.BR="br",e.BUTTON="button",e.CAPTION="caption",e.CENTER="center",e.CODE="code",e.COL="col",e.COLGROUP="colgroup",e.DD="dd",e.DESC="desc",e.DETAILS="details",e.DIALOG="dialog",e.DIR="dir",e.DIV="div",e.DL="dl",e.DT="dt",e.EM="em",e.EMBED="embed",e.FIELDSET="fieldset",e.FIGCAPTION="figcaption",e.FIGURE="figure",e.FONT="font",e.FOOTER="footer",e.FOREIGN_OBJECT="foreignObject",e.FORM="form",e.FRAME="frame",e.FRAMESET="frameset",e.H1="h1",e.H2="h2",e.H3="h3",e.H4="h4",e.H5="h5",e.H6="h6",e.HEAD="head",e.HEADER="header",e.HGROUP="hgroup",e.HR="hr",e.HTML="html",e.I="i",e.IMG="img",e.IMAGE="image",e.INPUT="input",e.IFRAME="iframe",e.KEYGEN="keygen",e.LABEL="label",e.LI="li",e.LINK="link",e.LISTING="listing",e.MAIN="main",e.MALIGNMARK="malignmark",e.MARQUEE="marquee",e.MATH="math",e.MENU="menu",e.META="meta",e.MGLYPH="mglyph",e.MI="mi",e.MO="mo",e.MN="mn",e.MS="ms",e.MTEXT="mtext",e.NAV="nav",e.NOBR="nobr",e.NOFRAMES="noframes",e.NOEMBED="noembed",e.NOSCRIPT="noscript",e.OBJECT="object",e.OL="ol",e.OPTGROUP="optgroup",e.OPTION="option",e.P="p",e.PARAM="param",e.PLAINTEXT="plaintext",e.PRE="pre",e.RB="rb",e.RP="rp",e.RT="rt",e.RTC="rtc",e.RUBY="ruby",e.S="s",e.SCRIPT="script",e.SEARCH="search",e.SECTION="section",e.SELECT="select",e.SOURCE="source",e.SMALL="small",e.SPAN="span",e.STRIKE="strike",e.STRONG="strong",e.STYLE="style",e.SUB="sub",e.SUMMARY="summary",e.SUP="sup",e.TABLE="table",e.TBODY="tbody",e.TEMPLATE="template",e.TEXTAREA="textarea",e.TFOOT="tfoot",e.TD="td",e.TH="th",e.THEAD="thead",e.TITLE="title",e.TR="tr",e.TRACK="track",e.TT="tt",e.U="u",e.UL="ul",e.SVG="svg",e.VAR="var",e.WBR="wbr",e.XMP="xmp"})(o||(o={}));var u;(function(e){e[e.UNKNOWN=0]="UNKNOWN",e[e.A=1]="A",e[e.ADDRESS=2]="ADDRESS",e[e.ANNOTATION_XML=3]="ANNOTATION_XML",e[e.APPLET=4]="APPLET",e[e.AREA=5]="AREA",e[e.ARTICLE=6]="ARTICLE",e[e.ASIDE=7]="ASIDE",e[e.B=8]="B",e[e.BASE=9]="BASE",e[e.BASEFONT=10]="BASEFONT",e[e.BGSOUND=11]="BGSOUND",e[e.BIG=12]="BIG",e[e.BLOCKQUOTE=13]="BLOCKQUOTE",e[e.BODY=14]="BODY",e[e.BR=15]="BR",e[e.BUTTON=16]="BUTTON",e[e.CAPTION=17]="CAPTION",e[e.CENTER=18]="CENTER",e[e.CODE=19]="CODE",e[e.COL=20]="COL",e[e.COLGROUP=21]="COLGROUP",e[e.DD=22]="DD",e[e.DESC=23]="DESC",e[e.DETAILS=24]="DETAILS",e[e.DIALOG=25]="DIALOG",e[e.DIR=26]="DIR",e[e.DIV=27]="DIV",e[e.DL=28]="DL",e[e.DT=29]="DT",e[e.EM=30]="EM",e[e.EMBED=31]="EMBED",e[e.FIELDSET=32]="FIELDSET",e[e.FIGCAPTION=33]="FIGCAPTION",e[e.FIGURE=34]="FIGURE",e[e.FONT=35]="FONT",e[e.FOOTER=36]="FOOTER",e[e.FOREIGN_OBJECT=37]="FOREIGN_OBJECT",e[e.FORM=38]="FORM",e[e.FRAME=39]="FRAME",e[e.FRAMESET=40]="FRAMESET",e[e.H1=41]="H1",e[e.H2=42]="H2",e[e.H3=43]="H3",e[e.H4=44]="H4",e[e.H5=45]="H5",e[e.H6=46]="H6",e[e.HEAD=47]="HEAD",e[e.HEADER=48]="HEADER",e[e.HGROUP=49]="HGROUP",e[e.HR=50]="HR",e[e.HTML=51]="HTML",e[e.I=52]="I",e[e.IMG=53]="IMG",e[e.IMAGE=54]="IMAGE",e[e.INPUT=55]="INPUT",e[e.IFRAME=56]="IFRAME",e[e.KEYGEN=57]="KEYGEN",e[e.LABEL=58]="LABEL",e[e.LI=59]="LI",e[e.LINK=60]="LINK",e[e.LISTING=61]="LISTING",e[e.MAIN=62]="MAIN",e[e.MALIGNMARK=63]="MALIGNMARK",e[e.MARQUEE=64]="MARQUEE",e[e.MATH=65]="MATH",e[e.MENU=66]="MENU",e[e.META=67]="META",e[e.MGLYPH=68]="MGLYPH",e[e.MI=69]="MI",e[e.MO=70]="MO",e[e.MN=71]="MN",e[e.MS=72]="MS",e[e.MTEXT=73]="MTEXT",e[e.NAV=74]="NAV",e[e.NOBR=75]="NOBR",e[e.NOFRAMES=76]="NOFRAMES",e[e.NOEMBED=77]="NOEMBED",e[e.NOSCRIPT=78]="NOSCRIPT",e[e.OBJECT=79]="OBJECT",e[e.OL=80]="OL",e[e.OPTGROUP=81]="OPTGROUP",e[e.OPTION=82]="OPTION",e[e.P=83]="P",e[e.PARAM=84]="PARAM",e[e.PLAINTEXT=85]="PLAINTEXT",e[e.PRE=86]="PRE",e[e.RB=87]="RB",e[e.RP=88]="RP",e[e.RT=89]="RT",e[e.RTC=90]="RTC",e[e.RUBY=91]="RUBY",e[e.S=92]="S",e[e.SCRIPT=93]="SCRIPT",e[e.SEARCH=94]="SEARCH",e[e.SECTION=95]="SECTION",e[e.SELECT=96]="SELECT",e[e.SOURCE=97]="SOURCE",e[e.SMALL=98]="SMALL",e[e.SPAN=99]="SPAN",e[e.STRIKE=100]="STRIKE",e[e.STRONG=101]="STRONG",e[e.STYLE=102]="STYLE",e[e.SUB=103]="SUB",e[e.SUMMARY=104]="SUMMARY",e[e.SUP=105]="SUP",e[e.TABLE=106]="TABLE",e[e.TBODY=107]="TBODY",e[e.TEMPLATE=108]="TEMPLATE",e[e.TEXTAREA=109]="TEXTAREA",e[e.TFOOT=110]="TFOOT",e[e.TD=111]="TD",e[e.TH=112]="TH",e[e.THEAD=113]="THEAD",e[e.TITLE=114]="TITLE",e[e.TR=115]="TR",e[e.TRACK=116]="TRACK",e[e.TT=117]="TT",e[e.U=118]="U",e[e.UL=119]="UL",e[e.SVG=120]="SVG",e[e.VAR=121]="VAR",e[e.WBR=122]="WBR",e[e.XMP=123]="XMP"})(u||(u={}));var $t=new Map([[o.A,u.A],[o.ADDRESS,u.ADDRESS],[o.ANNOTATION_XML,u.ANNOTATION_XML],[o.APPLET,u.APPLET],[o.AREA,u.AREA],[o.ARTICLE,u.ARTICLE],[o.ASIDE,u.ASIDE],[o.B,u.B],[o.BASE,u.BASE],[o.BASEFONT,u.BASEFONT],[o.BGSOUND,u.BGSOUND],[o.BIG,u.BIG],[o.BLOCKQUOTE,u.BLOCKQUOTE],[o.BODY,u.BODY],[o.BR,u.BR],[o.BUTTON,u.BUTTON],[o.CAPTION,u.CAPTION],[o.CENTER,u.CENTER],[o.CODE,u.CODE],[o.COL,u.COL],[o.COLGROUP,u.COLGROUP],[o.DD,u.DD],[o.DESC,u.DESC],[o.DETAILS,u.DETAILS],[o.DIALOG,u.DIALOG],[o.DIR,u.DIR],[o.DIV,u.DIV],[o.DL,u.DL],[o.DT,u.DT],[o.EM,u.EM],[o.EMBED,u.EMBED],[o.FIELDSET,u.FIELDSET],[o.FIGCAPTION,u.FIGCAPTION],[o.FIGURE,u.FIGURE],[o.FONT,u.FONT],[o.FOOTER,u.FOOTER],[o.FOREIGN_OBJECT,u.FOREIGN_OBJECT],[o.FORM,u.FORM],[o.FRAME,u.FRAME],[o.FRAMESET,u.FRAMESET],[o.H1,u.H1],[o.H2,u.H2],[o.H3,u.H3],[o.H4,u.H4],[o.H5,u.H5],[o.H6,u.H6],[o.HEAD,u.HEAD],[o.HEADER,u.HEADER],[o.HGROUP,u.HGROUP],[o.HR,u.HR],[o.HTML,u.HTML],[o.I,u.I],[o.IMG,u.IMG],[o.IMAGE,u.IMAGE],[o.INPUT,u.INPUT],[o.IFRAME,u.IFRAME],[o.KEYGEN,u.KEYGEN],[o.LABEL,u.LABEL],[o.LI,u.LI],[o.LINK,u.LINK],[o.LISTING,u.LISTING],[o.MAIN,u.MAIN],[o.MALIGNMARK,u.MALIGNMARK],[o.MARQUEE,u.MARQUEE],[o.MATH,u.MATH],[o.MENU,u.MENU],[o.META,u.META],[o.MGLYPH,u.MGLYPH],[o.MI,u.MI],[o.MO,u.MO],[o.MN,u.MN],[o.MS,u.MS],[o.MTEXT,u.MTEXT],[o.NAV,u.NAV],[o.NOBR,u.NOBR],[o.NOFRAMES,u.NOFRAMES],[o.NOEMBED,u.NOEMBED],[o.NOSCRIPT,u.NOSCRIPT],[o.OBJECT,u.OBJECT],[o.OL,u.OL],[o.OPTGROUP,u.OPTGROUP],[o.OPTION,u.OPTION],[o.P,u.P],[o.PARAM,u.PARAM],[o.PLAINTEXT,u.PLAINTEXT],[o.PRE,u.PRE],[o.RB,u.RB],[o.RP,u.RP],[o.RT,u.RT],[o.RTC,u.RTC],[o.RUBY,u.RUBY],[o.S,u.S],[o.SCRIPT,u.SCRIPT],[o.SEARCH,u.SEARCH],[o.SECTION,u.SECTION],[o.SELECT,u.SELECT],[o.SOURCE,u.SOURCE],[o.SMALL,u.SMALL],[o.SPAN,u.SPAN],[o.STRIKE,u.STRIKE],[o.STRONG,u.STRONG],[o.STYLE,u.STYLE],[o.SUB,u.SUB],[o.SUMMARY,u.SUMMARY],[o.SUP,u.SUP],[o.TABLE,u.TABLE],[o.TBODY,u.TBODY],[o.TEMPLATE,u.TEMPLATE],[o.TEXTAREA,u.TEXTAREA],[o.TFOOT,u.TFOOT],[o.TD,u.TD],[o.TH,u.TH],[o.THEAD,u.THEAD],[o.TITLE,u.TITLE],[o.TR,u.TR],[o.TRACK,u.TRACK],[o.TT,u.TT],[o.U,u.U],[o.UL,u.UL],[o.SVG,u.SVG],[o.VAR,u.VAR],[o.WBR,u.WBR],[o.XMP,u.XMP]]);function Y(e){var t;return(t=$t.get(e))!==null&&t!==void 0?t:u.UNKNOWN}var T=u,Xe={[E.HTML]:new Set([T.ADDRESS,T.APPLET,T.AREA,T.ARTICLE,T.ASIDE,T.BASE,T.BASEFONT,T.BGSOUND,T.BLOCKQUOTE,T.BODY,T.BR,T.BUTTON,T.CAPTION,T.CENTER,T.COL,T.COLGROUP,T.DD,T.DETAILS,T.DIR,T.DIV,T.DL,T.DT,T.EMBED,T.FIELDSET,T.FIGCAPTION,T.FIGURE,T.FOOTER,T.FORM,T.FRAME,T.FRAMESET,T.H1,T.H2,T.H3,T.H4,T.H5,T.H6,T.HEAD,T.HEADER,T.HGROUP,T.HR,T.HTML,T.IFRAME,T.IMG,T.INPUT,T.LI,T.LINK,T.LISTING,T.MAIN,T.MARQUEE,T.MENU,T.META,T.NAV,T.NOEMBED,T.NOFRAMES,T.NOSCRIPT,T.OBJECT,T.OL,T.P,T.PARAM,T.PLAINTEXT,T.PRE,T.SCRIPT,T.SECTION,T.SELECT,T.SOURCE,T.STYLE,T.SUMMARY,T.TABLE,T.TBODY,T.TD,T.TEMPLATE,T.TEXTAREA,T.TFOOT,T.TH,T.THEAD,T.TITLE,T.TR,T.TRACK,T.UL,T.WBR,T.XMP]),[E.MATHML]:new Set([T.MI,T.MO,T.MN,T.MS,T.MTEXT,T.ANNOTATION_XML]),[E.SVG]:new Set([T.TITLE,T.FOREIGN_OBJECT,T.DESC]),[E.XLINK]:new Set,[E.XML]:new Set,[E.XMLNS]:new Set},X=new Set([T.H1,T.H2,T.H3,T.H4,T.H5,T.H6]),Ss=new Set([o.STYLE,o.SCRIPT,o.XMP,o.IFRAME,o.NOEMBED,o.NOFRAMES,o.PLAINTEXT]);var i;(function(e){e[e.DATA=0]="DATA",e[e.RCDATA=1]="RCDATA",e[e.RAWTEXT=2]="RAWTEXT",e[e.SCRIPT_DATA=3]="SCRIPT_DATA",e[e.PLAINTEXT=4]="PLAINTEXT",e[e.TAG_OPEN=5]="TAG_OPEN",e[e.END_TAG_OPEN=6]="END_TAG_OPEN",e[e.TAG_NAME=7]="TAG_NAME",e[e.RCDATA_LESS_THAN_SIGN=8]="RCDATA_LESS_THAN_SIGN",e[e.RCDATA_END_TAG_OPEN=9]="RCDATA_END_TAG_OPEN",e[e.RCDATA_END_TAG_NAME=10]="RCDATA_END_TAG_NAME",e[e.RAWTEXT_LESS_THAN_SIGN=11]="RAWTEXT_LESS_THAN_SIGN",e[e.RAWTEXT_END_TAG_OPEN=12]="RAWTEXT_END_TAG_OPEN",e[e.RAWTEXT_END_TAG_NAME=13]="RAWTEXT_END_TAG_NAME",e[e.SCRIPT_DATA_LESS_THAN_SIGN=14]="SCRIPT_DATA_LESS_THAN_SIGN",e[e.SCRIPT_DATA_END_TAG_OPEN=15]="SCRIPT_DATA_END_TAG_OPEN",e[e.SCRIPT_DATA_END_TAG_NAME=16]="SCRIPT_DATA_END_TAG_NAME",e[e.SCRIPT_DATA_ESCAPE_START=17]="SCRIPT_DATA_ESCAPE_START",e[e.SCRIPT_DATA_ESCAPE_START_DASH=18]="SCRIPT_DATA_ESCAPE_START_DASH",e[e.SCRIPT_DATA_ESCAPED=19]="SCRIPT_DATA_ESCAPED",e[e.SCRIPT_DATA_ESCAPED_DASH=20]="SCRIPT_DATA_ESCAPED_DASH",e[e.SCRIPT_DATA_ESCAPED_DASH_DASH=21]="SCRIPT_DATA_ESCAPED_DASH_DASH",e[e.SCRIPT_DATA_ESCAPED_LESS_THAN_SIGN=22]="SCRIPT_DATA_ESCAPED_LESS_THAN_SIGN",e[e.SCRIPT_DATA_ESCAPED_END_TAG_OPEN=23]="SCRIPT_DATA_ESCAPED_END_TAG_OPEN",e[e.SCRIPT_DATA_ESCAPED_END_TAG_NAME=24]="SCRIPT_DATA_ESCAPED_END_TAG_NAME",e[e.SCRIPT_DATA_DOUBLE_ESCAPE_START=25]="SCRIPT_DATA_DOUBLE_ESCAPE_START",e[e.SCRIPT_DATA_DOUBLE_ESCAPED=26]="SCRIPT_DATA_DOUBLE_ESCAPED",e[e.SCRIPT_DATA_DOUBLE_ESCAPED_DASH=27]="SCRIPT_DATA_DOUBLE_ESCAPED_DASH",e[e.SCRIPT_DATA_DOUBLE_ESCAPED_DASH_DASH=28]="SCRIPT_DATA_DOUBLE_ESCAPED_DASH_DASH",e[e.SCRIPT_DATA_DOUBLE_ESCAPED_LESS_THAN_SIGN=29]="SCRIPT_DATA_DOUBLE_ESCAPED_LESS_THAN_SIGN",e[e.SCRIPT_DATA_DOUBLE_ESCAPE_END=30]="SCRIPT_DATA_DOUBLE_ESCAPE_END",e[e.BEFORE_ATTRIBUTE_NAME=31]="BEFORE_ATTRIBUTE_NAME",e[e.ATTRIBUTE_NAME=32]="ATTRIBUTE_NAME",e[e.AFTER_ATTRIBUTE_NAME=33]="AFTER_ATTRIBUTE_NAME",e[e.BEFORE_ATTRIBUTE_VALUE=34]="BEFORE_ATTRIBUTE_VALUE",e[e.ATTRIBUTE_VALUE_DOUBLE_QUOTED=35]="ATTRIBUTE_VALUE_DOUBLE_QUOTED",e[e.ATTRIBUTE_VALUE_SINGLE_QUOTED=36]="ATTRIBUTE_VALUE_SINGLE_QUOTED",e[e.ATTRIBUTE_VALUE_UNQUOTED=37]="ATTRIBUTE_VALUE_UNQUOTED",e[e.AFTER_ATTRIBUTE_VALUE_QUOTED=38]="AFTER_ATTRIBUTE_VALUE_QUOTED",e[e.SELF_CLOSING_START_TAG=39]="SELF_CLOSING_START_TAG",e[e.BOGUS_COMMENT=40]="BOGUS_COMMENT",e[e.MARKUP_DECLARATION_OPEN=41]="MARKUP_DECLARATION_OPEN",e[e.COMMENT_START=42]="COMMENT_START",e[e.COMMENT_START_DASH=43]="COMMENT_START_DASH",e[e.COMMENT=44]="COMMENT",e[e.COMMENT_LESS_THAN_SIGN=45]="COMMENT_LESS_THAN_SIGN",e[e.COMMENT_LESS_THAN_SIGN_BANG=46]="COMMENT_LESS_THAN_SIGN_BANG",e[e.COMMENT_LESS_THAN_SIGN_BANG_DASH=47]="COMMENT_LESS_THAN_SIGN_BANG_DASH",e[e.COMMENT_LESS_THAN_SIGN_BANG_DASH_DASH=48]="COMMENT_LESS_THAN_SIGN_BANG_DASH_DASH",e[e.COMMENT_END_DASH=49]="COMMENT_END_DASH",e[e.COMMENT_END=50]="COMMENT_END",e[e.COMMENT_END_BANG=51]="COMMENT_END_BANG",e[e.DOCTYPE=52]="DOCTYPE",e[e.BEFORE_DOCTYPE_NAME=53]="BEFORE_DOCTYPE_NAME",e[e.DOCTYPE_NAME=54]="DOCTYPE_NAME",e[e.AFTER_DOCTYPE_NAME=55]="AFTER_DOCTYPE_NAME",e[e.AFTER_DOCTYPE_PUBLIC_KEYWORD=56]="AFTER_DOCTYPE_PUBLIC_KEYWORD",e[e.BEFORE_DOCTYPE_PUBLIC_IDENTIFIER=57]="BEFORE_DOCTYPE_PUBLIC_IDENTIFIER",e[e.DOCTYPE_PUBLIC_IDENTIFIER_DOUBLE_QUOTED=58]="DOCTYPE_PUBLIC_IDENTIFIER_DOUBLE_QUOTED",e[e.DOCTYPE_PUBLIC_IDENTIFIER_SINGLE_QUOTED=59]="DOCTYPE_PUBLIC_IDENTIFIER_SINGLE_QUOTED",e[e.AFTER_DOCTYPE_PUBLIC_IDENTIFIER=60]="AFTER_DOCTYPE_PUBLIC_IDENTIFIER",e[e.BETWEEN_DOCTYPE_PUBLIC_AND_SYSTEM_IDENTIFIERS=61]="BETWEEN_DOCTYPE_PUBLIC_AND_SYSTEM_IDENTIFIERS",e[e.AFTER_DOCTYPE_SYSTEM_KEYWORD=62]="AFTER_DOCTYPE_SYSTEM_KEYWORD",e[e.BEFORE_DOCTYPE_SYSTEM_IDENTIFIER=63]="BEFORE_DOCTYPE_SYSTEM_IDENTIFIER",e[e.DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED=64]="DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED",e[e.DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED=65]="DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED",e[e.AFTER_DOCTYPE_SYSTEM_IDENTIFIER=66]="AFTER_DOCTYPE_SYSTEM_IDENTIFIER",e[e.BOGUS_DOCTYPE=67]="BOGUS_DOCTYPE",e[e.CDATA_SECTION=68]="CDATA_SECTION",e[e.CDATA_SECTION_BRACKET=69]="CDATA_SECTION_BRACKET",e[e.CDATA_SECTION_END=70]="CDATA_SECTION_END",e[e.CHARACTER_REFERENCE=71]="CHARACTER_REFERENCE",e[e.AMBIGUOUS_AMPERSAND=72]="AMBIGUOUS_AMPERSAND"})(i||(i={}));var S={DATA:i.DATA,RCDATA:i.RCDATA,RAWTEXT:i.RAWTEXT,SCRIPT_DATA:i.SCRIPT_DATA,PLAINTEXT:i.PLAINTEXT,CDATA_SECTION:i.CDATA_SECTION};function eu(e){return e>=s.DIGIT_0&&e<=s.DIGIT_9}function K(e){return e>=s.LATIN_CAPITAL_A&&e<=s.LATIN_CAPITAL_Z}function tu(e){return e>=s.LATIN_SMALL_A&&e<=s.LATIN_SMALL_Z}function y(e){return tu(e)||K(e)}function Ke(e){return y(e)||eu(e)}function he(e){return e+32}function ze(e){return e===s.SPACE||e===s.LINE_FEED||e===s.TABULATION||e===s.FORM_FEED}function Ve(e){return ze(e)||e===s.SOLIDUS||e===s.GREATER_THAN_SIGN}function uu(e){return e===s.NULL?d.nullCharacterReference:e>1114111?d.characterReferenceOutsideUnicodeRange:ie(e)?d.surrogateCharacterReference:ce(e)?d.noncharacterCharacterReference:ne(e)||e===s.CARRIAGE_RETURN?d.controlCharacterReference:null}var V=class{constructor(t,a){this.options=t,this.handler=a,this.paused=!1,this.inLoop=!1,this.inForeignNode=!1,this.lastStartTagName="",this.active=!1,this.state=i.DATA,this.returnState=i.DATA,this.entityStartPos=0,this.consumedAfterSnapshot=-1,this.currentCharacterToken=null,this.currentToken=null,this.currentAttr={name:"",value:""},this.preprocessor=new oe(a),this.currentLocation=this.getCurrentLocation(-1),this.entityDecoder=new Te(Ee,(r,c)=>{this.preprocessor.pos=this.entityStartPos+c-1,this._flushCodePointConsumedAsCharacterReference(r)},a.onParseError?{missingSemicolonAfterCharacterReference:()=>{this._err(d.missingSemicolonAfterCharacterReference,1)},absenceOfDigitsInNumericCharacterReference:r=>{this._err(d.absenceOfDigitsInNumericCharacterReference,this.entityStartPos-this.preprocessor.pos+r)},validateNumericCharacterReference:r=>{let c=uu(r);c&&this._err(c,1)}}:void 0)}_err(t,a=0){var r,c;(c=(r=this.handler).onParseError)===null||c===void 0||c.call(r,this.preprocessor.getError(t,a))}getCurrentLocation(t){return this.options.sourceCodeLocationInfo?{startLine:this.preprocessor.line,startCol:this.preprocessor.col-t,startOffset:this.preprocessor.offset-t,endLine:-1,endCol:-1,endOffset:-1}:null}_runParsingLoop(){if(!this.inLoop){for(this.inLoop=!0;this.active&&!this.paused;){this.consumedAfterSnapshot=0;let t=this._consume();this._ensureHibernation()||this._callState(t)}this.inLoop=!1}}pause(){this.paused=!0}resume(t){if(!this.paused)throw new Error("Parser was already resumed");this.paused=!1,!this.inLoop&&(this._runParsingLoop(),this.paused||t?.())}write(t,a,r){this.active=!0,this.preprocessor.write(t,a),this._runParsingLoop(),this.paused||r?.()}insertHtmlAtCurrentPos(t){this.active=!0,this.preprocessor.insertHtmlAtCurrentPos(t),this._runParsingLoop()}_ensureHibernation(){return this.preprocessor.endOfChunkHit?(this.preprocessor.retreat(this.consumedAfterSnapshot),this.consumedAfterSnapshot=0,this.active=!1,!0):!1}_consume(){return this.consumedAfterSnapshot++,this.preprocessor.advance()}_advanceBy(t){this.consumedAfterSnapshot+=t;for(let a=0;a<t;a++)this.preprocessor.advance()}_consumeSequenceIfMatch(t,a){return this.preprocessor.startsWith(t,a)?(this._advanceBy(t.length-1),!0):!1}_createStartTagToken(){this.currentToken={type:m.START_TAG,tagName:"",tagID:u.UNKNOWN,selfClosing:!1,ackSelfClosing:!1,attrs:[],location:this.getCurrentLocation(1)}}_createEndTagToken(){this.currentToken={type:m.END_TAG,tagName:"",tagID:u.UNKNOWN,selfClosing:!1,ackSelfClosing:!1,attrs:[],location:this.getCurrentLocation(2)}}_createCommentToken(t){this.currentToken={type:m.COMMENT,data:"",location:this.getCurrentLocation(t)}}_createDoctypeToken(t){this.currentToken={type:m.DOCTYPE,name:t,forceQuirks:!1,publicId:null,systemId:null,location:this.currentLocation}}_createCharacterToken(t,a){this.currentCharacterToken={type:t,chars:a,location:this.currentLocation}}_createAttr(t){this.currentAttr={name:t,value:""},this.currentLocation=this.getCurrentLocation(0)}_leaveAttrName(){var t,a;let r=this.currentToken;if(de(r,this.currentAttr.name)===null){if(r.attrs.push(this.currentAttr),r.location&&this.currentLocation){let c=(t=(a=r.location).attrs)!==null&&t!==void 0?t:a.attrs=Object.create(null);c[this.currentAttr.name]=this.currentLocation,this._leaveAttrValue()}}else this._err(d.duplicateAttribute)}_leaveAttrValue(){this.currentLocation&&(this.currentLocation.endLine=this.preprocessor.line,this.currentLocation.endCol=this.preprocessor.col,this.currentLocation.endOffset=this.preprocessor.offset)}prepareToken(t){this._emitCurrentCharacterToken(t.location),this.currentToken=null,t.location&&(t.location.endLine=this.preprocessor.line,t.location.endCol=this.preprocessor.col+1,t.location.endOffset=this.preprocessor.offset+1),this.currentLocation=this.getCurrentLocation(-1)}emitCurrentTagToken(){let t=this.currentToken;this.prepareToken(t),t.tagID=Y(t.tagName),t.type===m.START_TAG?(this.lastStartTagName=t.tagName,this.handler.onStartTag(t)):(t.attrs.length>0&&this._err(d.endTagWithAttributes),t.selfClosing&&this._err(d.endTagWithTrailingSolidus),this.handler.onEndTag(t)),this.preprocessor.dropParsedChunk()}emitCurrentComment(t){this.prepareToken(t),this.handler.onComment(t),this.preprocessor.dropParsedChunk()}emitCurrentDoctype(t){this.prepareToken(t),this.handler.onDoctype(t),this.preprocessor.dropParsedChunk()}_emitCurrentCharacterToken(t){if(this.currentCharacterToken){switch(t&&this.currentCharacterToken.location&&(this.currentCharacterToken.location.endLine=t.startLine,this.currentCharacterToken.location.endCol=t.startCol,this.currentCharacterToken.location.endOffset=t.startOffset),this.currentCharacterToken.type){case m.CHARACTER:{this.handler.onCharacter(this.currentCharacterToken);break}case m.NULL_CHARACTER:{this.handler.onNullCharacter(this.currentCharacterToken);break}case m.WHITESPACE_CHARACTER:{this.handler.onWhitespaceCharacter(this.currentCharacterToken);break}}this.currentCharacterToken=null}}_emitEOFToken(){let t=this.getCurrentLocation(0);t&&(t.endLine=t.startLine,t.endCol=t.startCol,t.endOffset=t.startOffset),this._emitCurrentCharacterToken(t),this.handler.onEof({type:m.EOF,location:t}),this.active=!1}_appendCharToCurrentCharacterToken(t,a){if(this.currentCharacterToken)if(this.currentCharacterToken.type===t){this.currentCharacterToken.chars+=a;return}else this.currentLocation=this.getCurrentLocation(0),this._emitCurrentCharacterToken(this.currentLocation),this.preprocessor.dropParsedChunk();this._createCharacterToken(t,a)}_emitCodePoint(t){let a=ze(t)?m.WHITESPACE_CHARACTER:t===s.NULL?m.NULL_CHARACTER:m.CHARACTER;this._appendCharToCurrentCharacterToken(a,String.fromCodePoint(t))}_emitChars(t){this._appendCharToCurrentCharacterToken(m.CHARACTER,t)}_startCharacterReference(){this.returnState=this.state,this.state=i.CHARACTER_REFERENCE,this.entityStartPos=this.preprocessor.pos,this.entityDecoder.startEntity(this._isCharacterReferenceInAttribute()?H.Attribute:H.Legacy)}_isCharacterReferenceInAttribute(){return this.returnState===i.ATTRIBUTE_VALUE_DOUBLE_QUOTED||this.returnState===i.ATTRIBUTE_VALUE_SINGLE_QUOTED||this.returnState===i.ATTRIBUTE_VALUE_UNQUOTED}_flushCodePointConsumedAsCharacterReference(t){this._isCharacterReferenceInAttribute()?this.currentAttr.value+=String.fromCodePoint(t):this._emitCodePoint(t)}_callState(t){switch(this.state){case i.DATA:{this._stateData(t);break}case i.RCDATA:{this._stateRcdata(t);break}case i.RAWTEXT:{this._stateRawtext(t);break}case i.SCRIPT_DATA:{this._stateScriptData(t);break}case i.PLAINTEXT:{this._statePlaintext(t);break}case i.TAG_OPEN:{this._stateTagOpen(t);break}case i.END_TAG_OPEN:{this._stateEndTagOpen(t);break}case i.TAG_NAME:{this._stateTagName(t);break}case i.RCDATA_LESS_THAN_SIGN:{this._stateRcdataLessThanSign(t);break}case i.RCDATA_END_TAG_OPEN:{this._stateRcdataEndTagOpen(t);break}case i.RCDATA_END_TAG_NAME:{this._stateRcdataEndTagName(t);break}case i.RAWTEXT_LESS_THAN_SIGN:{this._stateRawtextLessThanSign(t);break}case i.RAWTEXT_END_TAG_OPEN:{this._stateRawtextEndTagOpen(t);break}case i.RAWTEXT_END_TAG_NAME:{this._stateRawtextEndTagName(t);break}case i.SCRIPT_DATA_LESS_THAN_SIGN:{this._stateScriptDataLessThanSign(t);break}case i.SCRIPT_DATA_END_TAG_OPEN:{this._stateScriptDataEndTagOpen(t);break}case i.SCRIPT_DATA_END_TAG_NAME:{this._stateScriptDataEndTagName(t);break}case i.SCRIPT_DATA_ESCAPE_START:{this._stateScriptDataEscapeStart(t);break}case i.SCRIPT_DATA_ESCAPE_START_DASH:{this._stateScriptDataEscapeStartDash(t);break}case i.SCRIPT_DATA_ESCAPED:{this._stateScriptDataEscaped(t);break}case i.SCRIPT_DATA_ESCAPED_DASH:{this._stateScriptDataEscapedDash(t);break}case i.SCRIPT_DATA_ESCAPED_DASH_DASH:{this._stateScriptDataEscapedDashDash(t);break}case i.SCRIPT_DATA_ESCAPED_LESS_THAN_SIGN:{this._stateScriptDataEscapedLessThanSign(t);break}case i.SCRIPT_DATA_ESCAPED_END_TAG_OPEN:{this._stateScriptDataEscapedEndTagOpen(t);break}case i.SCRIPT_DATA_ESCAPED_END_TAG_NAME:{this._stateScriptDataEscapedEndTagName(t);break}case i.SCRIPT_DATA_DOUBLE_ESCAPE_START:{this._stateScriptDataDoubleEscapeStart(t);break}case i.SCRIPT_DATA_DOUBLE_ESCAPED:{this._stateScriptDataDoubleEscaped(t);break}case i.SCRIPT_DATA_DOUBLE_ESCAPED_DASH:{this._stateScriptDataDoubleEscapedDash(t);break}case i.SCRIPT_DATA_DOUBLE_ESCAPED_DASH_DASH:{this._stateScriptDataDoubleEscapedDashDash(t);break}case i.SCRIPT_DATA_DOUBLE_ESCAPED_LESS_THAN_SIGN:{this._stateScriptDataDoubleEscapedLessThanSign(t);break}case i.SCRIPT_DATA_DOUBLE_ESCAPE_END:{this._stateScriptDataDoubleEscapeEnd(t);break}case i.BEFORE_ATTRIBUTE_NAME:{this._stateBeforeAttributeName(t);break}case i.ATTRIBUTE_NAME:{this._stateAttributeName(t);break}case i.AFTER_ATTRIBUTE_NAME:{this._stateAfterAttributeName(t);break}case i.BEFORE_ATTRIBUTE_VALUE:{this._stateBeforeAttributeValue(t);break}case i.ATTRIBUTE_VALUE_DOUBLE_QUOTED:{this._stateAttributeValueDoubleQuoted(t);break}case i.ATTRIBUTE_VALUE_SINGLE_QUOTED:{this._stateAttributeValueSingleQuoted(t);break}case i.ATTRIBUTE_VALUE_UNQUOTED:{this._stateAttributeValueUnquoted(t);break}case i.AFTER_ATTRIBUTE_VALUE_QUOTED:{this._stateAfterAttributeValueQuoted(t);break}case i.SELF_CLOSING_START_TAG:{this._stateSelfClosingStartTag(t);break}case i.BOGUS_COMMENT:{this._stateBogusComment(t);break}case i.MARKUP_DECLARATION_OPEN:{this._stateMarkupDeclarationOpen(t);break}case i.COMMENT_START:{this._stateCommentStart(t);break}case i.COMMENT_START_DASH:{this._stateCommentStartDash(t);break}case i.COMMENT:{this._stateComment(t);break}case i.COMMENT_LESS_THAN_SIGN:{this._stateCommentLessThanSign(t);break}case i.COMMENT_LESS_THAN_SIGN_BANG:{this._stateCommentLessThanSignBang(t);break}case i.COMMENT_LESS_THAN_SIGN_BANG_DASH:{this._stateCommentLessThanSignBangDash(t);break}case i.COMMENT_LESS_THAN_SIGN_BANG_DASH_DASH:{this._stateCommentLessThanSignBangDashDash(t);break}case i.COMMENT_END_DASH:{this._stateCommentEndDash(t);break}case i.COMMENT_END:{this._stateCommentEnd(t);break}case i.COMMENT_END_BANG:{this._stateCommentEndBang(t);break}case i.DOCTYPE:{this._stateDoctype(t);break}case i.BEFORE_DOCTYPE_NAME:{this._stateBeforeDoctypeName(t);break}case i.DOCTYPE_NAME:{this._stateDoctypeName(t);break}case i.AFTER_DOCTYPE_NAME:{this._stateAfterDoctypeName(t);break}case i.AFTER_DOCTYPE_PUBLIC_KEYWORD:{this._stateAfterDoctypePublicKeyword(t);break}case i.BEFORE_DOCTYPE_PUBLIC_IDENTIFIER:{this._stateBeforeDoctypePublicIdentifier(t);break}case i.DOCTYPE_PUBLIC_IDENTIFIER_DOUBLE_QUOTED:{this._stateDoctypePublicIdentifierDoubleQuoted(t);break}case i.DOCTYPE_PUBLIC_IDENTIFIER_SINGLE_QUOTED:{this._stateDoctypePublicIdentifierSingleQuoted(t);break}case i.AFTER_DOCTYPE_PUBLIC_IDENTIFIER:{this._stateAfterDoctypePublicIdentifier(t);break}case i.BETWEEN_DOCTYPE_PUBLIC_AND_SYSTEM_IDENTIFIERS:{this._stateBetweenDoctypePublicAndSystemIdentifiers(t);break}case i.AFTER_DOCTYPE_SYSTEM_KEYWORD:{this._stateAfterDoctypeSystemKeyword(t);break}case i.BEFORE_DOCTYPE_SYSTEM_IDENTIFIER:{this._stateBeforeDoctypeSystemIdentifier(t);break}case i.DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED:{this._stateDoctypeSystemIdentifierDoubleQuoted(t);break}case i.DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED:{this._stateDoctypeSystemIdentifierSingleQuoted(t);break}case i.AFTER_DOCTYPE_SYSTEM_IDENTIFIER:{this._stateAfterDoctypeSystemIdentifier(t);break}case i.BOGUS_DOCTYPE:{this._stateBogusDoctype(t);break}case i.CDATA_SECTION:{this._stateCdataSection(t);break}case i.CDATA_SECTION_BRACKET:{this._stateCdataSectionBracket(t);break}case i.CDATA_SECTION_END:{this._stateCdataSectionEnd(t);break}case i.CHARACTER_REFERENCE:{this._stateCharacterReference();break}case i.AMBIGUOUS_AMPERSAND:{this._stateAmbiguousAmpersand(t);break}default:throw new Error("Unknown state")}}_stateData(t){switch(t){case s.LESS_THAN_SIGN:{this.state=i.TAG_OPEN;break}case s.AMPERSAND:{this._startCharacterReference();break}case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitCodePoint(t);break}case s.EOF:{this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateRcdata(t){switch(t){case s.AMPERSAND:{this._startCharacterReference();break}case s.LESS_THAN_SIGN:{this.state=i.RCDATA_LESS_THAN_SIGN;break}case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitChars(b);break}case s.EOF:{this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateRawtext(t){switch(t){case s.LESS_THAN_SIGN:{this.state=i.RAWTEXT_LESS_THAN_SIGN;break}case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitChars(b);break}case s.EOF:{this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateScriptData(t){switch(t){case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_LESS_THAN_SIGN;break}case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitChars(b);break}case s.EOF:{this._emitEOFToken();break}default:this._emitCodePoint(t)}}_statePlaintext(t){switch(t){case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitChars(b);break}case s.EOF:{this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateTagOpen(t){if(y(t))this._createStartTagToken(),this.state=i.TAG_NAME,this._stateTagName(t);else switch(t){case s.EXCLAMATION_MARK:{this.state=i.MARKUP_DECLARATION_OPEN;break}case s.SOLIDUS:{this.state=i.END_TAG_OPEN;break}case s.QUESTION_MARK:{this._err(d.unexpectedQuestionMarkInsteadOfTagName),this._createCommentToken(1),this.state=i.BOGUS_COMMENT,this._stateBogusComment(t);break}case s.EOF:{this._err(d.eofBeforeTagName),this._emitChars("<"),this._emitEOFToken();break}default:this._err(d.invalidFirstCharacterOfTagName),this._emitChars("<"),this.state=i.DATA,this._stateData(t)}}_stateEndTagOpen(t){if(y(t))this._createEndTagToken(),this.state=i.TAG_NAME,this._stateTagName(t);else switch(t){case s.GREATER_THAN_SIGN:{this._err(d.missingEndTagName),this.state=i.DATA;break}case s.EOF:{this._err(d.eofBeforeTagName),this._emitChars("</"),this._emitEOFToken();break}default:this._err(d.invalidFirstCharacterOfTagName),this._createCommentToken(2),this.state=i.BOGUS_COMMENT,this._stateBogusComment(t)}}_stateTagName(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this.state=i.BEFORE_ATTRIBUTE_NAME;break}case s.SOLIDUS:{this.state=i.SELF_CLOSING_START_TAG;break}case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentTagToken();break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.tagName+=b;break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:a.tagName+=String.fromCodePoint(K(t)?he(t):t)}}_stateRcdataLessThanSign(t){t===s.SOLIDUS?this.state=i.RCDATA_END_TAG_OPEN:(this._emitChars("<"),this.state=i.RCDATA,this._stateRcdata(t))}_stateRcdataEndTagOpen(t){y(t)?(this.state=i.RCDATA_END_TAG_NAME,this._stateRcdataEndTagName(t)):(this._emitChars("</"),this.state=i.RCDATA,this._stateRcdata(t))}handleSpecialEndTag(t){if(!this.preprocessor.startsWith(this.lastStartTagName,!1))return!this._ensureHibernation();this._createEndTagToken();let a=this.currentToken;switch(a.tagName=this.lastStartTagName,this.preprocessor.peek(this.lastStartTagName.length)){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:return this._advanceBy(this.lastStartTagName.length),this.state=i.BEFORE_ATTRIBUTE_NAME,!1;case s.SOLIDUS:return this._advanceBy(this.lastStartTagName.length),this.state=i.SELF_CLOSING_START_TAG,!1;case s.GREATER_THAN_SIGN:return this._advanceBy(this.lastStartTagName.length),this.emitCurrentTagToken(),this.state=i.DATA,!1;default:return!this._ensureHibernation()}}_stateRcdataEndTagName(t){this.handleSpecialEndTag(t)&&(this._emitChars("</"),this.state=i.RCDATA,this._stateRcdata(t))}_stateRawtextLessThanSign(t){t===s.SOLIDUS?this.state=i.RAWTEXT_END_TAG_OPEN:(this._emitChars("<"),this.state=i.RAWTEXT,this._stateRawtext(t))}_stateRawtextEndTagOpen(t){y(t)?(this.state=i.RAWTEXT_END_TAG_NAME,this._stateRawtextEndTagName(t)):(this._emitChars("</"),this.state=i.RAWTEXT,this._stateRawtext(t))}_stateRawtextEndTagName(t){this.handleSpecialEndTag(t)&&(this._emitChars("</"),this.state=i.RAWTEXT,this._stateRawtext(t))}_stateScriptDataLessThanSign(t){switch(t){case s.SOLIDUS:{this.state=i.SCRIPT_DATA_END_TAG_OPEN;break}case s.EXCLAMATION_MARK:{this.state=i.SCRIPT_DATA_ESCAPE_START,this._emitChars("<!");break}default:this._emitChars("<"),this.state=i.SCRIPT_DATA,this._stateScriptData(t)}}_stateScriptDataEndTagOpen(t){y(t)?(this.state=i.SCRIPT_DATA_END_TAG_NAME,this._stateScriptDataEndTagName(t)):(this._emitChars("</"),this.state=i.SCRIPT_DATA,this._stateScriptData(t))}_stateScriptDataEndTagName(t){this.handleSpecialEndTag(t)&&(this._emitChars("</"),this.state=i.SCRIPT_DATA,this._stateScriptData(t))}_stateScriptDataEscapeStart(t){t===s.HYPHEN_MINUS?(this.state=i.SCRIPT_DATA_ESCAPE_START_DASH,this._emitChars("-")):(this.state=i.SCRIPT_DATA,this._stateScriptData(t))}_stateScriptDataEscapeStartDash(t){t===s.HYPHEN_MINUS?(this.state=i.SCRIPT_DATA_ESCAPED_DASH_DASH,this._emitChars("-")):(this.state=i.SCRIPT_DATA,this._stateScriptData(t))}_stateScriptDataEscaped(t){switch(t){case s.HYPHEN_MINUS:{this.state=i.SCRIPT_DATA_ESCAPED_DASH,this._emitChars("-");break}case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_ESCAPED_LESS_THAN_SIGN;break}case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitChars(b);break}case s.EOF:{this._err(d.eofInScriptHtmlCommentLikeText),this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateScriptDataEscapedDash(t){switch(t){case s.HYPHEN_MINUS:{this.state=i.SCRIPT_DATA_ESCAPED_DASH_DASH,this._emitChars("-");break}case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_ESCAPED_LESS_THAN_SIGN;break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.state=i.SCRIPT_DATA_ESCAPED,this._emitChars(b);break}case s.EOF:{this._err(d.eofInScriptHtmlCommentLikeText),this._emitEOFToken();break}default:this.state=i.SCRIPT_DATA_ESCAPED,this._emitCodePoint(t)}}_stateScriptDataEscapedDashDash(t){switch(t){case s.HYPHEN_MINUS:{this._emitChars("-");break}case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_ESCAPED_LESS_THAN_SIGN;break}case s.GREATER_THAN_SIGN:{this.state=i.SCRIPT_DATA,this._emitChars(">");break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.state=i.SCRIPT_DATA_ESCAPED,this._emitChars(b);break}case s.EOF:{this._err(d.eofInScriptHtmlCommentLikeText),this._emitEOFToken();break}default:this.state=i.SCRIPT_DATA_ESCAPED,this._emitCodePoint(t)}}_stateScriptDataEscapedLessThanSign(t){t===s.SOLIDUS?this.state=i.SCRIPT_DATA_ESCAPED_END_TAG_OPEN:y(t)?(this._emitChars("<"),this.state=i.SCRIPT_DATA_DOUBLE_ESCAPE_START,this._stateScriptDataDoubleEscapeStart(t)):(this._emitChars("<"),this.state=i.SCRIPT_DATA_ESCAPED,this._stateScriptDataEscaped(t))}_stateScriptDataEscapedEndTagOpen(t){y(t)?(this.state=i.SCRIPT_DATA_ESCAPED_END_TAG_NAME,this._stateScriptDataEscapedEndTagName(t)):(this._emitChars("</"),this.state=i.SCRIPT_DATA_ESCAPED,this._stateScriptDataEscaped(t))}_stateScriptDataEscapedEndTagName(t){this.handleSpecialEndTag(t)&&(this._emitChars("</"),this.state=i.SCRIPT_DATA_ESCAPED,this._stateScriptDataEscaped(t))}_stateScriptDataDoubleEscapeStart(t){if(this.preprocessor.startsWith(g.SCRIPT,!1)&&Ve(this.preprocessor.peek(g.SCRIPT.length))){this._emitCodePoint(t);for(let a=0;a<g.SCRIPT.length;a++)this._emitCodePoint(this._consume());this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED}else this._ensureHibernation()||(this.state=i.SCRIPT_DATA_ESCAPED,this._stateScriptDataEscaped(t))}_stateScriptDataDoubleEscaped(t){switch(t){case s.HYPHEN_MINUS:{this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED_DASH,this._emitChars("-");break}case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED_LESS_THAN_SIGN,this._emitChars("<");break}case s.NULL:{this._err(d.unexpectedNullCharacter),this._emitChars(b);break}case s.EOF:{this._err(d.eofInScriptHtmlCommentLikeText),this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateScriptDataDoubleEscapedDash(t){switch(t){case s.HYPHEN_MINUS:{this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED_DASH_DASH,this._emitChars("-");break}case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED_LESS_THAN_SIGN,this._emitChars("<");break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED,this._emitChars(b);break}case s.EOF:{this._err(d.eofInScriptHtmlCommentLikeText),this._emitEOFToken();break}default:this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED,this._emitCodePoint(t)}}_stateScriptDataDoubleEscapedDashDash(t){switch(t){case s.HYPHEN_MINUS:{this._emitChars("-");break}case s.LESS_THAN_SIGN:{this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED_LESS_THAN_SIGN,this._emitChars("<");break}case s.GREATER_THAN_SIGN:{this.state=i.SCRIPT_DATA,this._emitChars(">");break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED,this._emitChars(b);break}case s.EOF:{this._err(d.eofInScriptHtmlCommentLikeText),this._emitEOFToken();break}default:this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED,this._emitCodePoint(t)}}_stateScriptDataDoubleEscapedLessThanSign(t){t===s.SOLIDUS?(this.state=i.SCRIPT_DATA_DOUBLE_ESCAPE_END,this._emitChars("/")):(this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED,this._stateScriptDataDoubleEscaped(t))}_stateScriptDataDoubleEscapeEnd(t){if(this.preprocessor.startsWith(g.SCRIPT,!1)&&Ve(this.preprocessor.peek(g.SCRIPT.length))){this._emitCodePoint(t);for(let a=0;a<g.SCRIPT.length;a++)this._emitCodePoint(this._consume());this.state=i.SCRIPT_DATA_ESCAPED}else this._ensureHibernation()||(this.state=i.SCRIPT_DATA_DOUBLE_ESCAPED,this._stateScriptDataDoubleEscaped(t))}_stateBeforeAttributeName(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.SOLIDUS:case s.GREATER_THAN_SIGN:case s.EOF:{this.state=i.AFTER_ATTRIBUTE_NAME,this._stateAfterAttributeName(t);break}case s.EQUALS_SIGN:{this._err(d.unexpectedEqualsSignBeforeAttributeName),this._createAttr("="),this.state=i.ATTRIBUTE_NAME;break}default:this._createAttr(""),this.state=i.ATTRIBUTE_NAME,this._stateAttributeName(t)}}_stateAttributeName(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:case s.SOLIDUS:case s.GREATER_THAN_SIGN:case s.EOF:{this._leaveAttrName(),this.state=i.AFTER_ATTRIBUTE_NAME,this._stateAfterAttributeName(t);break}case s.EQUALS_SIGN:{this._leaveAttrName(),this.state=i.BEFORE_ATTRIBUTE_VALUE;break}case s.QUOTATION_MARK:case s.APOSTROPHE:case s.LESS_THAN_SIGN:{this._err(d.unexpectedCharacterInAttributeName),this.currentAttr.name+=String.fromCodePoint(t);break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.currentAttr.name+=b;break}default:this.currentAttr.name+=String.fromCodePoint(K(t)?he(t):t)}}_stateAfterAttributeName(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.SOLIDUS:{this.state=i.SELF_CLOSING_START_TAG;break}case s.EQUALS_SIGN:{this.state=i.BEFORE_ATTRIBUTE_VALUE;break}case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentTagToken();break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:this._createAttr(""),this.state=i.ATTRIBUTE_NAME,this._stateAttributeName(t)}}_stateBeforeAttributeValue(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.QUOTATION_MARK:{this.state=i.ATTRIBUTE_VALUE_DOUBLE_QUOTED;break}case s.APOSTROPHE:{this.state=i.ATTRIBUTE_VALUE_SINGLE_QUOTED;break}case s.GREATER_THAN_SIGN:{this._err(d.missingAttributeValue),this.state=i.DATA,this.emitCurrentTagToken();break}default:this.state=i.ATTRIBUTE_VALUE_UNQUOTED,this._stateAttributeValueUnquoted(t)}}_stateAttributeValueDoubleQuoted(t){switch(t){case s.QUOTATION_MARK:{this.state=i.AFTER_ATTRIBUTE_VALUE_QUOTED;break}case s.AMPERSAND:{this._startCharacterReference();break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.currentAttr.value+=b;break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:this.currentAttr.value+=String.fromCodePoint(t)}}_stateAttributeValueSingleQuoted(t){switch(t){case s.APOSTROPHE:{this.state=i.AFTER_ATTRIBUTE_VALUE_QUOTED;break}case s.AMPERSAND:{this._startCharacterReference();break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.currentAttr.value+=b;break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:this.currentAttr.value+=String.fromCodePoint(t)}}_stateAttributeValueUnquoted(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this._leaveAttrValue(),this.state=i.BEFORE_ATTRIBUTE_NAME;break}case s.AMPERSAND:{this._startCharacterReference();break}case s.GREATER_THAN_SIGN:{this._leaveAttrValue(),this.state=i.DATA,this.emitCurrentTagToken();break}case s.NULL:{this._err(d.unexpectedNullCharacter),this.currentAttr.value+=b;break}case s.QUOTATION_MARK:case s.APOSTROPHE:case s.LESS_THAN_SIGN:case s.EQUALS_SIGN:case s.GRAVE_ACCENT:{this._err(d.unexpectedCharacterInUnquotedAttributeValue),this.currentAttr.value+=String.fromCodePoint(t);break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:this.currentAttr.value+=String.fromCodePoint(t)}}_stateAfterAttributeValueQuoted(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this._leaveAttrValue(),this.state=i.BEFORE_ATTRIBUTE_NAME;break}case s.SOLIDUS:{this._leaveAttrValue(),this.state=i.SELF_CLOSING_START_TAG;break}case s.GREATER_THAN_SIGN:{this._leaveAttrValue(),this.state=i.DATA,this.emitCurrentTagToken();break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:this._err(d.missingWhitespaceBetweenAttributes),this.state=i.BEFORE_ATTRIBUTE_NAME,this._stateBeforeAttributeName(t)}}_stateSelfClosingStartTag(t){switch(t){case s.GREATER_THAN_SIGN:{let a=this.currentToken;a.selfClosing=!0,this.state=i.DATA,this.emitCurrentTagToken();break}case s.EOF:{this._err(d.eofInTag),this._emitEOFToken();break}default:this._err(d.unexpectedSolidusInTag),this.state=i.BEFORE_ATTRIBUTE_NAME,this._stateBeforeAttributeName(t)}}_stateBogusComment(t){let a=this.currentToken;switch(t){case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentComment(a);break}case s.EOF:{this.emitCurrentComment(a),this._emitEOFToken();break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.data+=b;break}default:a.data+=String.fromCodePoint(t)}}_stateMarkupDeclarationOpen(t){this._consumeSequenceIfMatch(g.DASH_DASH,!0)?(this._createCommentToken(g.DASH_DASH.length+1),this.state=i.COMMENT_START):this._consumeSequenceIfMatch(g.DOCTYPE,!1)?(this.currentLocation=this.getCurrentLocation(g.DOCTYPE.length+1),this.state=i.DOCTYPE):this._consumeSequenceIfMatch(g.CDATA_START,!0)?this.inForeignNode?this.state=i.CDATA_SECTION:(this._err(d.cdataInHtmlContent),this._createCommentToken(g.CDATA_START.length+1),this.currentToken.data="[CDATA[",this.state=i.BOGUS_COMMENT):this._ensureHibernation()||(this._err(d.incorrectlyOpenedComment),this._createCommentToken(2),this.state=i.BOGUS_COMMENT,this._stateBogusComment(t))}_stateCommentStart(t){switch(t){case s.HYPHEN_MINUS:{this.state=i.COMMENT_START_DASH;break}case s.GREATER_THAN_SIGN:{this._err(d.abruptClosingOfEmptyComment),this.state=i.DATA;let a=this.currentToken;this.emitCurrentComment(a);break}default:this.state=i.COMMENT,this._stateComment(t)}}_stateCommentStartDash(t){let a=this.currentToken;switch(t){case s.HYPHEN_MINUS:{this.state=i.COMMENT_END;break}case s.GREATER_THAN_SIGN:{this._err(d.abruptClosingOfEmptyComment),this.state=i.DATA,this.emitCurrentComment(a);break}case s.EOF:{this._err(d.eofInComment),this.emitCurrentComment(a),this._emitEOFToken();break}default:a.data+="-",this.state=i.COMMENT,this._stateComment(t)}}_stateComment(t){let a=this.currentToken;switch(t){case s.HYPHEN_MINUS:{this.state=i.COMMENT_END_DASH;break}case s.LESS_THAN_SIGN:{a.data+="<",this.state=i.COMMENT_LESS_THAN_SIGN;break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.data+=b;break}case s.EOF:{this._err(d.eofInComment),this.emitCurrentComment(a),this._emitEOFToken();break}default:a.data+=String.fromCodePoint(t)}}_stateCommentLessThanSign(t){let a=this.currentToken;switch(t){case s.EXCLAMATION_MARK:{a.data+="!",this.state=i.COMMENT_LESS_THAN_SIGN_BANG;break}case s.LESS_THAN_SIGN:{a.data+="<";break}default:this.state=i.COMMENT,this._stateComment(t)}}_stateCommentLessThanSignBang(t){t===s.HYPHEN_MINUS?this.state=i.COMMENT_LESS_THAN_SIGN_BANG_DASH:(this.state=i.COMMENT,this._stateComment(t))}_stateCommentLessThanSignBangDash(t){t===s.HYPHEN_MINUS?this.state=i.COMMENT_LESS_THAN_SIGN_BANG_DASH_DASH:(this.state=i.COMMENT_END_DASH,this._stateCommentEndDash(t))}_stateCommentLessThanSignBangDashDash(t){t!==s.GREATER_THAN_SIGN&&t!==s.EOF&&this._err(d.nestedComment),this.state=i.COMMENT_END,this._stateCommentEnd(t)}_stateCommentEndDash(t){let a=this.currentToken;switch(t){case s.HYPHEN_MINUS:{this.state=i.COMMENT_END;break}case s.EOF:{this._err(d.eofInComment),this.emitCurrentComment(a),this._emitEOFToken();break}default:a.data+="-",this.state=i.COMMENT,this._stateComment(t)}}_stateCommentEnd(t){let a=this.currentToken;switch(t){case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentComment(a);break}case s.EXCLAMATION_MARK:{this.state=i.COMMENT_END_BANG;break}case s.HYPHEN_MINUS:{a.data+="-";break}case s.EOF:{this._err(d.eofInComment),this.emitCurrentComment(a),this._emitEOFToken();break}default:a.data+="--",this.state=i.COMMENT,this._stateComment(t)}}_stateCommentEndBang(t){let a=this.currentToken;switch(t){case s.HYPHEN_MINUS:{a.data+="--!",this.state=i.COMMENT_END_DASH;break}case s.GREATER_THAN_SIGN:{this._err(d.incorrectlyClosedComment),this.state=i.DATA,this.emitCurrentComment(a);break}case s.EOF:{this._err(d.eofInComment),this.emitCurrentComment(a),this._emitEOFToken();break}default:a.data+="--!",this.state=i.COMMENT,this._stateComment(t)}}_stateDoctype(t){switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this.state=i.BEFORE_DOCTYPE_NAME;break}case s.GREATER_THAN_SIGN:{this.state=i.BEFORE_DOCTYPE_NAME,this._stateBeforeDoctypeName(t);break}case s.EOF:{this._err(d.eofInDoctype),this._createDoctypeToken(null);let a=this.currentToken;a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingWhitespaceBeforeDoctypeName),this.state=i.BEFORE_DOCTYPE_NAME,this._stateBeforeDoctypeName(t)}}_stateBeforeDoctypeName(t){if(K(t))this._createDoctypeToken(String.fromCharCode(he(t))),this.state=i.DOCTYPE_NAME;else switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.NULL:{this._err(d.unexpectedNullCharacter),this._createDoctypeToken(b),this.state=i.DOCTYPE_NAME;break}case s.GREATER_THAN_SIGN:{this._err(d.missingDoctypeName),this._createDoctypeToken(null);let a=this.currentToken;a.forceQuirks=!0,this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.EOF:{this._err(d.eofInDoctype),this._createDoctypeToken(null);let a=this.currentToken;a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._createDoctypeToken(String.fromCodePoint(t)),this.state=i.DOCTYPE_NAME}}_stateDoctypeName(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this.state=i.AFTER_DOCTYPE_NAME;break}case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.name+=b;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:a.name+=String.fromCodePoint(K(t)?he(t):t)}}_stateAfterDoctypeName(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._consumeSequenceIfMatch(g.PUBLIC,!1)?this.state=i.AFTER_DOCTYPE_PUBLIC_KEYWORD:this._consumeSequenceIfMatch(g.SYSTEM,!1)?this.state=i.AFTER_DOCTYPE_SYSTEM_KEYWORD:this._ensureHibernation()||(this._err(d.invalidCharacterSequenceAfterDoctypeName),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t))}}_stateAfterDoctypePublicKeyword(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this.state=i.BEFORE_DOCTYPE_PUBLIC_IDENTIFIER;break}case s.QUOTATION_MARK:{this._err(d.missingWhitespaceAfterDoctypePublicKeyword),a.publicId="",this.state=i.DOCTYPE_PUBLIC_IDENTIFIER_DOUBLE_QUOTED;break}case s.APOSTROPHE:{this._err(d.missingWhitespaceAfterDoctypePublicKeyword),a.publicId="",this.state=i.DOCTYPE_PUBLIC_IDENTIFIER_SINGLE_QUOTED;break}case s.GREATER_THAN_SIGN:{this._err(d.missingDoctypePublicIdentifier),a.forceQuirks=!0,this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingQuoteBeforeDoctypePublicIdentifier),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateBeforeDoctypePublicIdentifier(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.QUOTATION_MARK:{a.publicId="",this.state=i.DOCTYPE_PUBLIC_IDENTIFIER_DOUBLE_QUOTED;break}case s.APOSTROPHE:{a.publicId="",this.state=i.DOCTYPE_PUBLIC_IDENTIFIER_SINGLE_QUOTED;break}case s.GREATER_THAN_SIGN:{this._err(d.missingDoctypePublicIdentifier),a.forceQuirks=!0,this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingQuoteBeforeDoctypePublicIdentifier),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateDoctypePublicIdentifierDoubleQuoted(t){let a=this.currentToken;switch(t){case s.QUOTATION_MARK:{this.state=i.AFTER_DOCTYPE_PUBLIC_IDENTIFIER;break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.publicId+=b;break}case s.GREATER_THAN_SIGN:{this._err(d.abruptDoctypePublicIdentifier),a.forceQuirks=!0,this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:a.publicId+=String.fromCodePoint(t)}}_stateDoctypePublicIdentifierSingleQuoted(t){let a=this.currentToken;switch(t){case s.APOSTROPHE:{this.state=i.AFTER_DOCTYPE_PUBLIC_IDENTIFIER;break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.publicId+=b;break}case s.GREATER_THAN_SIGN:{this._err(d.abruptDoctypePublicIdentifier),a.forceQuirks=!0,this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:a.publicId+=String.fromCodePoint(t)}}_stateAfterDoctypePublicIdentifier(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this.state=i.BETWEEN_DOCTYPE_PUBLIC_AND_SYSTEM_IDENTIFIERS;break}case s.GREATER_THAN_SIGN:{this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.QUOTATION_MARK:{this._err(d.missingWhitespaceBetweenDoctypePublicAndSystemIdentifiers),a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED;break}case s.APOSTROPHE:{this._err(d.missingWhitespaceBetweenDoctypePublicAndSystemIdentifiers),a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingQuoteBeforeDoctypeSystemIdentifier),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateBetweenDoctypePublicAndSystemIdentifiers(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.GREATER_THAN_SIGN:{this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.QUOTATION_MARK:{a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED;break}case s.APOSTROPHE:{a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingQuoteBeforeDoctypeSystemIdentifier),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateAfterDoctypeSystemKeyword(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:{this.state=i.BEFORE_DOCTYPE_SYSTEM_IDENTIFIER;break}case s.QUOTATION_MARK:{this._err(d.missingWhitespaceAfterDoctypeSystemKeyword),a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED;break}case s.APOSTROPHE:{this._err(d.missingWhitespaceAfterDoctypeSystemKeyword),a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED;break}case s.GREATER_THAN_SIGN:{this._err(d.missingDoctypeSystemIdentifier),a.forceQuirks=!0,this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingQuoteBeforeDoctypeSystemIdentifier),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateBeforeDoctypeSystemIdentifier(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.QUOTATION_MARK:{a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_DOUBLE_QUOTED;break}case s.APOSTROPHE:{a.systemId="",this.state=i.DOCTYPE_SYSTEM_IDENTIFIER_SINGLE_QUOTED;break}case s.GREATER_THAN_SIGN:{this._err(d.missingDoctypeSystemIdentifier),a.forceQuirks=!0,this.state=i.DATA,this.emitCurrentDoctype(a);break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.missingQuoteBeforeDoctypeSystemIdentifier),a.forceQuirks=!0,this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateDoctypeSystemIdentifierDoubleQuoted(t){let a=this.currentToken;switch(t){case s.QUOTATION_MARK:{this.state=i.AFTER_DOCTYPE_SYSTEM_IDENTIFIER;break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.systemId+=b;break}case s.GREATER_THAN_SIGN:{this._err(d.abruptDoctypeSystemIdentifier),a.forceQuirks=!0,this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:a.systemId+=String.fromCodePoint(t)}}_stateDoctypeSystemIdentifierSingleQuoted(t){let a=this.currentToken;switch(t){case s.APOSTROPHE:{this.state=i.AFTER_DOCTYPE_SYSTEM_IDENTIFIER;break}case s.NULL:{this._err(d.unexpectedNullCharacter),a.systemId+=b;break}case s.GREATER_THAN_SIGN:{this._err(d.abruptDoctypeSystemIdentifier),a.forceQuirks=!0,this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:a.systemId+=String.fromCodePoint(t)}}_stateAfterDoctypeSystemIdentifier(t){let a=this.currentToken;switch(t){case s.SPACE:case s.LINE_FEED:case s.TABULATION:case s.FORM_FEED:break;case s.GREATER_THAN_SIGN:{this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.EOF:{this._err(d.eofInDoctype),a.forceQuirks=!0,this.emitCurrentDoctype(a),this._emitEOFToken();break}default:this._err(d.unexpectedCharacterAfterDoctypeSystemIdentifier),this.state=i.BOGUS_DOCTYPE,this._stateBogusDoctype(t)}}_stateBogusDoctype(t){let a=this.currentToken;switch(t){case s.GREATER_THAN_SIGN:{this.emitCurrentDoctype(a),this.state=i.DATA;break}case s.NULL:{this._err(d.unexpectedNullCharacter);break}case s.EOF:{this.emitCurrentDoctype(a),this._emitEOFToken();break}default:}}_stateCdataSection(t){switch(t){case s.RIGHT_SQUARE_BRACKET:{this.state=i.CDATA_SECTION_BRACKET;break}case s.EOF:{this._err(d.eofInCdata),this._emitEOFToken();break}default:this._emitCodePoint(t)}}_stateCdataSectionBracket(t){t===s.RIGHT_SQUARE_BRACKET?this.state=i.CDATA_SECTION_END:(this._emitChars("]"),this.state=i.CDATA_SECTION,this._stateCdataSection(t))}_stateCdataSectionEnd(t){switch(t){case s.GREATER_THAN_SIGN:{this.state=i.DATA;break}case s.RIGHT_SQUARE_BRACKET:{this._emitChars("]");break}default:this._emitChars("]]"),this.state=i.CDATA_SECTION,this._stateCdataSection(t)}}_stateCharacterReference(){let t=this.entityDecoder.write(this.preprocessor.html,this.preprocessor.pos);if(t<0)if(this.preprocessor.lastChunkWritten)t=this.entityDecoder.end();else{this.active=!1,this.preprocessor.pos=this.preprocessor.html.length-1,this.consumedAfterSnapshot=0,this.preprocessor.endOfChunkHit=!0;return}t===0?(this.preprocessor.pos=this.entityStartPos,this._flushCodePointConsumedAsCharacterReference(s.AMPERSAND),this.state=!this._isCharacterReferenceInAttribute()&&Ke(this.preprocessor.peek(1))?i.AMBIGUOUS_AMPERSAND:this.returnState):this.state=this.returnState}_stateAmbiguousAmpersand(t){Ke(t)?this._flushCodePointConsumedAsCharacterReference(t):(t===s.SEMICOLON&&this._err(d.unknownNamedCharacterReference),this.state=this.returnState,this._callState(t))}};var Ze=new Set([u.DD,u.DT,u.LI,u.OPTGROUP,u.OPTION,u.P,u.RB,u.RP,u.RT,u.RTC]),je=new Set([...Ze,u.CAPTION,u.COLGROUP,u.TBODY,u.TD,u.TFOOT,u.TH,u.THEAD,u.TR]),le=new Set([u.APPLET,u.CAPTION,u.HTML,u.MARQUEE,u.OBJECT,u.TABLE,u.TD,u.TEMPLATE,u.TH]),au=new Set([...le,u.OL,u.UL]),su=new Set([...le,u.BUTTON]),Je=new Set([u.ANNOTATION_XML,u.MI,u.MN,u.MO,u.MS,u.MTEXT]),$e=new Set([u.DESC,u.FOREIGN_OBJECT,u.TITLE]),ru=new Set([u.TR,u.TEMPLATE,u.HTML]),iu=new Set([u.TBODY,u.TFOOT,u.THEAD,u.TEMPLATE,u.HTML]),nu=new Set([u.TABLE,u.TEMPLATE,u.HTML]),cu=new Set([u.TD,u.TH]),fe=class{get currentTmplContentOrNode(){return this._isInTemplate()?this.treeAdapter.getTemplateContent(this.current):this.current}constructor(t,a,r){this.treeAdapter=a,this.handler=r,this.items=[],this.tagIDs=[],this.stackTop=-1,this.tmplCount=0,this.currentTagId=u.UNKNOWN,this.current=t}_indexOf(t){return this.items.lastIndexOf(t,this.stackTop)}_isInTemplate(){return this.currentTagId===u.TEMPLATE&&this.treeAdapter.getNamespaceURI(this.current)===E.HTML}_updateCurrentElement(){this.current=this.items[this.stackTop],this.currentTagId=this.tagIDs[this.stackTop]}push(t,a){this.stackTop++,this.items[this.stackTop]=t,this.current=t,this.tagIDs[this.stackTop]=a,this.currentTagId=a,this._isInTemplate()&&this.tmplCount++,this.handler.onItemPush(t,a,!0)}pop(){let t=this.current;this.tmplCount>0&&this._isInTemplate()&&this.tmplCount--,this.stackTop--,this._updateCurrentElement(),this.handler.onItemPop(t,!0)}replace(t,a){let r=this._indexOf(t);this.items[r]=a,r===this.stackTop&&(this.current=a)}insertAfter(t,a,r){let c=this._indexOf(t)+1;this.items.splice(c,0,a),this.tagIDs.splice(c,0,r),this.stackTop++,c===this.stackTop&&this._updateCurrentElement(),this.current&&this.currentTagId!==void 0&&this.handler.onItemPush(this.current,this.currentTagId,c===this.stackTop)}popUntilTagNamePopped(t){let a=this.stackTop+1;do a=this.tagIDs.lastIndexOf(t,a-1);while(a>0&&this.treeAdapter.getNamespaceURI(this.items[a])!==E.HTML);this.shortenToLength(Math.max(a,0))}shortenToLength(t){for(;this.stackTop>=t;){let a=this.current;this.tmplCount>0&&this._isInTemplate()&&(this.tmplCount-=1),this.stackTop--,this._updateCurrentElement(),this.handler.onItemPop(a,this.stackTop<t)}}popUntilElementPopped(t){let a=this._indexOf(t);this.shortenToLength(Math.max(a,0))}popUntilPopped(t,a){let r=this._indexOfTagNames(t,a);this.shortenToLength(Math.max(r,0))}popUntilNumberedHeaderPopped(){this.popUntilPopped(X,E.HTML)}popUntilTableCellPopped(){this.popUntilPopped(cu,E.HTML)}popAllUpToHtmlElement(){this.tmplCount=0,this.shortenToLength(1)}_indexOfTagNames(t,a){for(let r=this.stackTop;r>=0;r--)if(t.has(this.tagIDs[r])&&this.treeAdapter.getNamespaceURI(this.items[r])===a)return r;return-1}clearBackTo(t,a){let r=this._indexOfTagNames(t,a);this.shortenToLength(r+1)}clearBackToTableContext(){this.clearBackTo(nu,E.HTML)}clearBackToTableBodyContext(){this.clearBackTo(iu,E.HTML)}clearBackToTableRowContext(){this.clearBackTo(ru,E.HTML)}remove(t){let a=this._indexOf(t);a>=0&&(a===this.stackTop?this.pop():(this.items.splice(a,1),this.tagIDs.splice(a,1),this.stackTop--,this._updateCurrentElement(),this.handler.onItemPop(t,!1)))}tryPeekProperlyNestedBodyElement(){return this.stackTop>=1&&this.tagIDs[1]===u.BODY?this.items[1]:null}contains(t){return this._indexOf(t)>-1}getCommonAncestor(t){let a=this._indexOf(t)-1;return a>=0?this.items[a]:null}isRootHtmlElementCurrent(){return this.stackTop===0&&this.tagIDs[0]===u.HTML}hasInDynamicScope(t,a){for(let r=this.stackTop;r>=0;r--){let c=this.tagIDs[r];switch(this.treeAdapter.getNamespaceURI(this.items[r])){case E.HTML:{if(c===t)return!0;if(a.has(c))return!1;break}case E.SVG:{if($e.has(c))return!1;break}case E.MATHML:{if(Je.has(c))return!1;break}}}return!0}hasInScope(t){return this.hasInDynamicScope(t,le)}hasInListItemScope(t){return this.hasInDynamicScope(t,au)}hasInButtonScope(t){return this.hasInDynamicScope(t,su)}hasNumberedHeaderInScope(){for(let t=this.stackTop;t>=0;t--){let a=this.tagIDs[t];switch(this.treeAdapter.getNamespaceURI(this.items[t])){case E.HTML:{if(X.has(a))return!0;if(le.has(a))return!1;break}case E.SVG:{if($e.has(a))return!1;break}case E.MATHML:{if(Je.has(a))return!1;break}}}return!0}hasInTableScope(t){for(let a=this.stackTop;a>=0;a--)if(this.treeAdapter.getNamespaceURI(this.items[a])===E.HTML)switch(this.tagIDs[a]){case t:return!0;case u.TABLE:case u.HTML:return!1}return!0}hasTableBodyContextInTableScope(){for(let t=this.stackTop;t>=0;t--)if(this.treeAdapter.getNamespaceURI(this.items[t])===E.HTML)switch(this.tagIDs[t]){case u.TBODY:case u.THEAD:case u.TFOOT:return!0;case u.TABLE:case u.HTML:return!1}return!0}hasInSelectScope(t){for(let a=this.stackTop;a>=0;a--)if(this.treeAdapter.getNamespaceURI(this.items[a])===E.HTML)switch(this.tagIDs[a]){case t:return!0;case u.OPTION:case u.OPTGROUP:break;default:return!1}return!0}generateImpliedEndTags(){for(;this.currentTagId!==void 0&&Ze.has(this.currentTagId);)this.pop()}generateImpliedEndTagsThoroughly(){for(;this.currentTagId!==void 0&&je.has(this.currentTagId);)this.pop()}generateImpliedEndTagsWithExclusion(t){for(;this.currentTagId!==void 0&&this.currentTagId!==t&&je.has(this.currentTagId);)this.pop()}};var x;(function(e){e[e.Marker=0]="Marker",e[e.Element=1]="Element"})(x||(x={}));var et={type:x.Marker},me=class{constructor(t){this.treeAdapter=t,this.entries=[],this.bookmark=null}_getNoahArkConditionCandidates(t,a){let r=[],c=a.length,h=this.treeAdapter.getTagName(t),l=this.treeAdapter.getNamespaceURI(t);for(let f=0;f<this.entries.length;f++){let _=this.entries[f];if(_.type===x.Marker)break;let{element:I}=_;if(this.treeAdapter.getTagName(I)===h&&this.treeAdapter.getNamespaceURI(I)===l){let P=this.treeAdapter.getAttrList(I);P.length===c&&r.push({idx:f,attrs:P})}}return r}_ensureNoahArkCondition(t){if(this.entries.length<3)return;let a=this.treeAdapter.getAttrList(t),r=this._getNoahArkConditionCandidates(t,a);if(r.length<3)return;let c=new Map(a.map(l=>[l.name,l.value])),h=0;for(let l=0;l<r.length;l++){let f=r[l];f.attrs.every(_=>c.get(_.name)===_.value)&&(h+=1,h>=3&&this.entries.splice(f.idx,1))}}insertMarker(){this.entries.unshift(et)}pushElement(t,a){this._ensureNoahArkCondition(t),this.entries.unshift({type:x.Element,element:t,token:a})}insertElementAfterBookmark(t,a){let r=this.entries.indexOf(this.bookmark);this.entries.splice(r,0,{type:x.Element,element:t,token:a})}removeEntry(t){let a=this.entries.indexOf(t);a!==-1&&this.entries.splice(a,1)}clearToLastMarker(){let t=this.entries.indexOf(et);t===-1?this.entries.length=0:this.entries.splice(0,t+1)}getElementEntryInScopeWithTagName(t){let a=this.entries.find(r=>r.type===x.Marker||this.treeAdapter.getTagName(r.element)===t);return a&&a.type===x.Element?a:null}getElementEntry(t){return this.entries.find(a=>a.type===x.Element&&a.element===t)}};var B={createDocument(){return{nodeName:"#document",mode:R.NO_QUIRKS,childNodes:[]}},createDocumentFragment(){return{nodeName:"#document-fragment",childNodes:[]}},createElement(e,t,a){return{nodeName:e,tagName:e,attrs:a,namespaceURI:t,childNodes:[],parentNode:null}},createCommentNode(e){return{nodeName:"#comment",data:e,parentNode:null}},createTextNode(e){return{nodeName:"#text",value:e,parentNode:null}},appendChild(e,t){e.childNodes.push(t),t.parentNode=e},insertBefore(e,t,a){let r=e.childNodes.indexOf(a);e.childNodes.splice(r,0,t),t.parentNode=e},setTemplateContent(e,t){e.content=t},getTemplateContent(e){return e.content},setDocumentType(e,t,a,r){let c=e.childNodes.find(h=>h.nodeName==="#documentType");if(c)c.name=t,c.publicId=a,c.systemId=r;else{let h={nodeName:"#documentType",name:t,publicId:a,systemId:r,parentNode:null};B.appendChild(e,h)}},setDocumentMode(e,t){e.mode=t},getDocumentMode(e){return e.mode},detachNode(e){if(e.parentNode){let t=e.parentNode.childNodes.indexOf(e);e.parentNode.childNodes.splice(t,1),e.parentNode=null}},insertText(e,t){if(e.childNodes.length>0){let a=e.childNodes[e.childNodes.length-1];if(B.isTextNode(a)){a.value+=t;return}}B.appendChild(e,B.createTextNode(t))},insertTextBefore(e,t,a){let r=e.childNodes[e.childNodes.indexOf(a)-1];r&&B.isTextNode(r)?r.value+=t:B.insertBefore(e,B.createTextNode(t),a)},adoptAttributes(e,t){let a=new Set(e.attrs.map(r=>r.name));for(let r=0;r<t.length;r++)a.has(t[r].name)||e.attrs.push(t[r])},getFirstChild(e){return e.childNodes[0]},getChildNodes(e){return e.childNodes},getParentNode(e){return e.parentNode},getAttrList(e){return e.attrs},getTagName(e){return e.tagName},getNamespaceURI(e){return e.namespaceURI},getTextNodeContent(e){return e.value},getCommentNodeContent(e){return e.data},getDocumentTypeNodeName(e){return e.name},getDocumentTypeNodePublicId(e){return e.publicId},getDocumentTypeNodeSystemId(e){return e.systemId},isTextNode(e){return e.nodeName==="#text"},isCommentNode(e){return e.nodeName==="#comment"},isDocumentTypeNode(e){return e.nodeName==="#documentType"},isElementNode(e){return Object.prototype.hasOwnProperty.call(e,"tagName")},setNodeSourceCodeLocation(e,t){e.sourceCodeLocation=t},getNodeSourceCodeLocation(e){return e.sourceCodeLocation},updateNodeSourceCodeLocation(e,t){e.sourceCodeLocation={...e.sourceCodeLocation,...t}}};var ut="html",ou="about:legacy-compat",du="http://www.ibm.com/data/dtd/v11/ibmxhtml1-transitional.dtd",at=["+//silmaril//dtd html pro v0r11 19970101//","-//as//dtd html 3.0 aswedit + extensions//","-//advasoft ltd//dtd html 3.0 aswedit + extensions//","-//ietf//dtd html 2.0 level 1//","-//ietf//dtd html 2.0 level 2//","-//ietf//dtd html 2.0 strict level 1//","-//ietf//dtd html 2.0 strict level 2//","-//ietf//dtd html 2.0 strict//","-//ietf//dtd html 2.0//","-//ietf//dtd html 2.1e//","-//ietf//dtd html 3.0//","-//ietf//dtd html 3.2 final//","-//ietf//dtd html 3.2//","-//ietf//dtd html 3//","-//ietf//dtd html level 0//","-//ietf//dtd html level 1//","-//ietf//dtd html level 2//","-//ietf//dtd html level 3//","-//ietf//dtd html strict level 0//","-//ietf//dtd html strict level 1//","-//ietf//dtd html strict level 2//","-//ietf//dtd html strict level 3//","-//ietf//dtd html strict//","-//ietf//dtd html//","-//metrius//dtd metrius presentational//","-//microsoft//dtd internet explorer 2.0 html strict//","-//microsoft//dtd internet explorer 2.0 html//","-//microsoft//dtd internet explorer 2.0 tables//","-//microsoft//dtd internet explorer 3.0 html strict//","-//microsoft//dtd internet explorer 3.0 html//","-//microsoft//dtd internet explorer 3.0 tables//","-//netscape comm. corp.//dtd html//","-//netscape comm. corp.//dtd strict html//","-//o'reilly and associates//dtd html 2.0//","-//o'reilly and associates//dtd html extended 1.0//","-//o'reilly and associates//dtd html extended relaxed 1.0//","-//sq//dtd html 2.0 hotmetal + extensions//","-//softquad software//dtd hotmetal pro 6.0::19990601::extensions to html 4.0//","-//softquad//dtd hotmetal pro 4.0::19971010::extensions to html 4.0//","-//spyglass//dtd html 2.0 extended//","-//sun microsystems corp.//dtd hotjava html//","-//sun microsystems corp.//dtd hotjava strict html//","-//w3c//dtd html 3 1995-03-24//","-//w3c//dtd html 3.2 draft//","-//w3c//dtd html 3.2 final//","-//w3c//dtd html 3.2//","-//w3c//dtd html 3.2s draft//","-//w3c//dtd html 4.0 frameset//","-//w3c//dtd html 4.0 transitional//","-//w3c//dtd html experimental 19960712//","-//w3c//dtd html experimental 970421//","-//w3c//dtd w3 html//","-//w3o//dtd w3 html 3.0//","-//webtechs//dtd mozilla html 2.0//","-//webtechs//dtd mozilla html//"],Eu=[...at,"-//w3c//dtd html 4.01 frameset//","-//w3c//dtd html 4.01 transitional//"],Tu=new Set(["-//w3o//dtd w3 html strict 3.0//en//","-/w3c/dtd html 4.0 transitional/en","html"]),st=["-//w3c//dtd xhtml 1.0 frameset//","-//w3c//dtd xhtml 1.0 transitional//"],hu=[...st,"-//w3c//dtd html 4.01 frameset//","-//w3c//dtd html 4.01 transitional//"];function tt(e,t){return t.some(a=>e.startsWith(a))}function rt(e){return e.name===ut&&e.publicId===null&&(e.systemId===null||e.systemId===ou)}function it(e){if(e.name!==ut)return R.QUIRKS;let{systemId:t}=e;if(t&&t.toLowerCase()===du)return R.QUIRKS;let{publicId:a}=e;if(a!==null){if(a=a.toLowerCase(),Tu.has(a))return R.QUIRKS;let r=t===null?Eu:at;if(tt(a,r))return R.QUIRKS;if(r=t===null?st:hu,tt(a,r))return R.LIMITED_QUIRKS}return R.NO_QUIRKS}var nt={TEXT_HTML:"text/html",APPLICATION_XML:"application/xhtml+xml"},fu="definitionurl",mu="definitionURL",_u=new Map(["attributeName","attributeType","baseFrequency","baseProfile","calcMode","clipPathUnits","diffuseConstant","edgeMode","filterUnits","glyphRef","gradientTransform","gradientUnits","kernelMatrix","kernelUnitLength","keyPoints","keySplines","keyTimes","lengthAdjust","limitingConeAngle","markerHeight","markerUnits","markerWidth","maskContentUnits","maskUnits","numOctaves","pathLength","patternContentUnits","patternTransform","patternUnits","pointsAtX","pointsAtY","pointsAtZ","preserveAlpha","preserveAspectRatio","primitiveUnits","refX","refY","repeatCount","repeatDur","requiredExtensions","requiredFeatures","specularConstant","specularExponent","spreadMethod","startOffset","stdDeviation","stitchTiles","surfaceScale","systemLanguage","tableValues","targetX","targetY","textLength","viewBox","viewTarget","xChannelSelector","yChannelSelector","zoomAndPan"].map(e=>[e.toLowerCase(),e])),bu=new Map([["xlink:actuate",{prefix:"xlink",name:"actuate",namespace:E.XLINK}],["xlink:arcrole",{prefix:"xlink",name:"arcrole",namespace:E.XLINK}],["xlink:href",{prefix:"xlink",name:"href",namespace:E.XLINK}],["xlink:role",{prefix:"xlink",name:"role",namespace:E.XLINK}],["xlink:show",{prefix:"xlink",name:"show",namespace:E.XLINK}],["xlink:title",{prefix:"xlink",name:"title",namespace:E.XLINK}],["xlink:type",{prefix:"xlink",name:"type",namespace:E.XLINK}],["xml:lang",{prefix:"xml",name:"lang",namespace:E.XML}],["xml:space",{prefix:"xml",name:"space",namespace:E.XML}],["xmlns",{prefix:"",name:"xmlns",namespace:E.XMLNS}],["xmlns:xlink",{prefix:"xmlns",name:"xlink",namespace:E.XMLNS}]]),Au=new Map(["altGlyph","altGlyphDef","altGlyphItem","animateColor","animateMotion","animateTransform","clipPath","feBlend","feColorMatrix","feComponentTransfer","feComposite","feConvolveMatrix","feDiffuseLighting","feDisplacementMap","feDistantLight","feFlood","feFuncA","feFuncB","feFuncG","feFuncR","feGaussianBlur","feImage","feMerge","feMergeNode","feMorphology","feOffset","fePointLight","feSpecularLighting","feSpotLight","feTile","feTurbulence","foreignObject","glyphRef","linearGradient","radialGradient","textPath"].map(e=>[e.toLowerCase(),e])),Nu=new Set([u.B,u.BIG,u.BLOCKQUOTE,u.BODY,u.BR,u.CENTER,u.CODE,u.DD,u.DIV,u.DL,u.DT,u.EM,u.EMBED,u.H1,u.H2,u.H3,u.H4,u.H5,u.H6,u.HEAD,u.HR,u.I,u.IMG,u.LI,u.LISTING,u.MENU,u.META,u.NOBR,u.OL,u.P,u.PRE,u.RUBY,u.S,u.SMALL,u.SPAN,u.STRONG,u.STRIKE,u.SUB,u.SUP,u.TABLE,u.TT,u.U,u.UL,u.VAR]);function ct(e){let t=e.tagID;return t===u.FONT&&e.attrs.some(({name:r})=>r===U.COLOR||r===U.SIZE||r===U.FACE)||Nu.has(t)}function Pe(e){for(let t=0;t<e.attrs.length;t++)if(e.attrs[t].name===fu){e.attrs[t].name=mu;break}}function Me(e){for(let t=0;t<e.attrs.length;t++){let a=_u.get(e.attrs[t].name);a!=null&&(e.attrs[t].name=a)}}function _e(e){for(let t=0;t<e.attrs.length;t++){let a=bu.get(e.attrs[t].name);a&&(e.attrs[t].prefix=a.prefix,e.attrs[t].name=a.name,e.attrs[t].namespace=a.namespace)}}function ot(e){let t=Au.get(e.tagName);t!=null&&(e.tagName=t,e.tagID=Y(e.tagName))}function Iu(e,t){return t===E.MATHML&&(e===u.MI||e===u.MO||e===u.MN||e===u.MS||e===u.MTEXT)}function Cu(e,t,a){if(t===E.MATHML&&e===u.ANNOTATION_XML){for(let r=0;r<a.length;r++)if(a[r].name===U.ENCODING){let c=a[r].value.toLowerCase();return c===nt.TEXT_HTML||c===nt.APPLICATION_XML}}return t===E.SVG&&(e===u.FOREIGN_OBJECT||e===u.DESC||e===u.TITLE)}function dt(e,t,a,r){return(!r||r===E.HTML)&&Cu(e,t,a)||(!r||r===E.MATHML)&&Iu(e,t)}var Ou="hidden",Su=8,pu=3,n;(function(e){e[e.INITIAL=0]="INITIAL",e[e.BEFORE_HTML=1]="BEFORE_HTML",e[e.BEFORE_HEAD=2]="BEFORE_HEAD",e[e.IN_HEAD=3]="IN_HEAD",e[e.IN_HEAD_NO_SCRIPT=4]="IN_HEAD_NO_SCRIPT",e[e.AFTER_HEAD=5]="AFTER_HEAD",e[e.IN_BODY=6]="IN_BODY",e[e.TEXT=7]="TEXT",e[e.IN_TABLE=8]="IN_TABLE",e[e.IN_TABLE_TEXT=9]="IN_TABLE_TEXT",e[e.IN_CAPTION=10]="IN_CAPTION",e[e.IN_COLUMN_GROUP=11]="IN_COLUMN_GROUP",e[e.IN_TABLE_BODY=12]="IN_TABLE_BODY",e[e.IN_ROW=13]="IN_ROW",e[e.IN_CELL=14]="IN_CELL",e[e.IN_SELECT=15]="IN_SELECT",e[e.IN_SELECT_IN_TABLE=16]="IN_SELECT_IN_TABLE",e[e.IN_TEMPLATE=17]="IN_TEMPLATE",e[e.AFTER_BODY=18]="AFTER_BODY",e[e.IN_FRAMESET=19]="IN_FRAMESET",e[e.AFTER_FRAMESET=20]="AFTER_FRAMESET",e[e.AFTER_AFTER_BODY=21]="AFTER_AFTER_BODY",e[e.AFTER_AFTER_FRAMESET=22]="AFTER_AFTER_FRAMESET"})(n||(n={}));var Lu={startLine:-1,startCol:-1,startOffset:-1,endLine:-1,endCol:-1,endOffset:-1},ft=new Set([u.TABLE,u.TBODY,u.TFOOT,u.THEAD,u.TR]),Tt={scriptingEnabled:!0,sourceCodeLocationInfo:!1,treeAdapter:B,onParseError:null},ue=class{constructor(t,a,r=null,c=null){this.fragmentContext=r,this.scriptHandler=c,this.currentToken=null,this.stopped=!1,this.insertionMode=n.INITIAL,this.originalInsertionMode=n.INITIAL,this.headElement=null,this.formElement=null,this.currentNotInHTML=!1,this.tmplInsertionModeStack=[],this.pendingCharacterTokens=[],this.hasNonWhitespacePendingCharacterToken=!1,this.framesetOk=!0,this.skipNextNewLine=!1,this.fosterParentingEnabled=!1,this.options={...Tt,...t},this.treeAdapter=this.options.treeAdapter,this.onParseError=this.options.onParseError,this.onParseError&&(this.options.sourceCodeLocationInfo=!0),this.document=a??this.treeAdapter.createDocument(),this.tokenizer=new V(this.options,this),this.activeFormattingElements=new me(this.treeAdapter),this.fragmentContextID=r?Y(this.treeAdapter.getTagName(r)):u.UNKNOWN,this._setContextModes(r??this.document,this.fragmentContextID),this.openElements=new fe(this.document,this.treeAdapter,this)}static parse(t,a){let r=new this(a);return r.tokenizer.write(t,!0),r.document}static getFragmentParser(t,a){let r={...Tt,...a};t??(t=r.treeAdapter.createElement(o.TEMPLATE,E.HTML,[]));let c=r.treeAdapter.createElement("documentmock",E.HTML,[]),h=new this(r,c,t);return h.fragmentContextID===u.TEMPLATE&&h.tmplInsertionModeStack.unshift(n.IN_TEMPLATE),h._initTokenizerForFragmentParsing(),h._insertFakeRootElement(),h._resetInsertionMode(),h._findFormInFragmentContext(),h}getFragment(){let t=this.treeAdapter.getFirstChild(this.document),a=this.treeAdapter.createDocumentFragment();return this._adoptNodes(t,a),a}_err(t,a,r){var c;if(!this.onParseError)return;let h=(c=t.location)!==null&&c!==void 0?c:Lu,l={code:a,startLine:h.startLine,startCol:h.startCol,startOffset:h.startOffset,endLine:r?h.startLine:h.endLine,endCol:r?h.startCol:h.endCol,endOffset:r?h.startOffset:h.endOffset};this.onParseError(l)}onItemPush(t,a,r){var c,h;(h=(c=this.treeAdapter).onItemPush)===null||h===void 0||h.call(c,t),r&&this.openElements.stackTop>0&&this._setContextModes(t,a)}onItemPop(t,a){var r,c;if(this.options.sourceCodeLocationInfo&&this._setEndLocation(t,this.currentToken),(c=(r=this.treeAdapter).onItemPop)===null||c===void 0||c.call(r,t,this.openElements.current),a){let h,l;this.openElements.stackTop===0&&this.fragmentContext?(h=this.fragmentContext,l=this.fragmentContextID):{current:h,currentTagId:l}=this.openElements,this._setContextModes(h,l)}}_setContextModes(t,a){let r=t===this.document||t&&this.treeAdapter.getNamespaceURI(t)===E.HTML;this.currentNotInHTML=!r,this.tokenizer.inForeignNode=!r&&t!==void 0&&a!==void 0&&!this._isIntegrationPoint(a,t)}_switchToTextParsing(t,a){this._insertElement(t,E.HTML),this.tokenizer.state=a,this.originalInsertionMode=this.insertionMode,this.insertionMode=n.TEXT}switchToPlaintextParsing(){this.insertionMode=n.TEXT,this.originalInsertionMode=n.IN_BODY,this.tokenizer.state=S.PLAINTEXT}_getAdjustedCurrentElement(){return this.openElements.stackTop===0&&this.fragmentContext?this.fragmentContext:this.openElements.current}_findFormInFragmentContext(){let t=this.fragmentContext;for(;t;){if(this.treeAdapter.getTagName(t)===o.FORM){this.formElement=t;break}t=this.treeAdapter.getParentNode(t)}}_initTokenizerForFragmentParsing(){if(!(!this.fragmentContext||this.treeAdapter.getNamespaceURI(this.fragmentContext)!==E.HTML))switch(this.fragmentContextID){case u.TITLE:case u.TEXTAREA:{this.tokenizer.state=S.RCDATA;break}case u.STYLE:case u.XMP:case u.IFRAME:case u.NOEMBED:case u.NOFRAMES:case u.NOSCRIPT:{this.tokenizer.state=S.RAWTEXT;break}case u.SCRIPT:{this.tokenizer.state=S.SCRIPT_DATA;break}case u.PLAINTEXT:{this.tokenizer.state=S.PLAINTEXT;break}default:}}_setDocumentType(t){let a=t.name||"",r=t.publicId||"",c=t.systemId||"";if(this.treeAdapter.setDocumentType(this.document,a,r,c),t.location){let l=this.treeAdapter.getChildNodes(this.document).find(f=>this.treeAdapter.isDocumentTypeNode(f));l&&this.treeAdapter.setNodeSourceCodeLocation(l,t.location)}}_attachElementToTree(t,a){if(this.options.sourceCodeLocationInfo){let r=a&&{...a,startTag:a};this.treeAdapter.setNodeSourceCodeLocation(t,r)}if(this._shouldFosterParentOnInsertion())this._fosterParentElement(t);else{let r=this.openElements.currentTmplContentOrNode;this.treeAdapter.appendChild(r??this.document,t)}}_appendElement(t,a){let r=this.treeAdapter.createElement(t.tagName,a,t.attrs);this._attachElementToTree(r,t.location)}_insertElement(t,a){let r=this.treeAdapter.createElement(t.tagName,a,t.attrs);this._attachElementToTree(r,t.location),this.openElements.push(r,t.tagID)}_insertFakeElement(t,a){let r=this.treeAdapter.createElement(t,E.HTML,[]);this._attachElementToTree(r,null),this.openElements.push(r,a)}_insertTemplate(t){let a=this.treeAdapter.createElement(t.tagName,E.HTML,t.attrs),r=this.treeAdapter.createDocumentFragment();this.treeAdapter.setTemplateContent(a,r),this._attachElementToTree(a,t.location),this.openElements.push(a,t.tagID),this.options.sourceCodeLocationInfo&&this.treeAdapter.setNodeSourceCodeLocation(r,null)}_insertFakeRootElement(){let t=this.treeAdapter.createElement(o.HTML,E.HTML,[]);this.options.sourceCodeLocationInfo&&this.treeAdapter.setNodeSourceCodeLocation(t,null),this.treeAdapter.appendChild(this.openElements.current,t),this.openElements.push(t,u.HTML)}_appendCommentNode(t,a){let r=this.treeAdapter.createCommentNode(t.data);this.treeAdapter.appendChild(a,r),this.options.sourceCodeLocationInfo&&this.treeAdapter.setNodeSourceCodeLocation(r,t.location)}_insertCharacters(t){let a,r;if(this._shouldFosterParentOnInsertion()?({parent:a,beforeElement:r}=this._findFosterParentingLocation(),r?this.treeAdapter.insertTextBefore(a,t.chars,r):this.treeAdapter.insertText(a,t.chars)):(a=this.openElements.currentTmplContentOrNode,this.treeAdapter.insertText(a,t.chars)),!t.location)return;let c=this.treeAdapter.getChildNodes(a),h=r?c.lastIndexOf(r):c.length,l=c[h-1];if(this.treeAdapter.getNodeSourceCodeLocation(l)){let{endLine:_,endCol:I,endOffset:P}=t.location;this.treeAdapter.updateNodeSourceCodeLocation(l,{endLine:_,endCol:I,endOffset:P})}else this.options.sourceCodeLocationInfo&&this.treeAdapter.setNodeSourceCodeLocation(l,t.location)}_adoptNodes(t,a){for(let r=this.treeAdapter.getFirstChild(t);r;r=this.treeAdapter.getFirstChild(t))this.treeAdapter.detachNode(r),this.treeAdapter.appendChild(a,r)}_setEndLocation(t,a){if(this.treeAdapter.getNodeSourceCodeLocation(t)&&a.location){let r=a.location,c=this.treeAdapter.getTagName(t),h=a.type===m.END_TAG&&c===a.tagName?{endTag:{...r},endLine:r.endLine,endCol:r.endCol,endOffset:r.endOffset}:{endLine:r.startLine,endCol:r.startCol,endOffset:r.startOffset};this.treeAdapter.updateNodeSourceCodeLocation(t,h)}}shouldProcessStartTagTokenInForeignContent(t){if(!this.currentNotInHTML)return!1;let a,r;return this.openElements.stackTop===0&&this.fragmentContext?(a=this.fragmentContext,r=this.fragmentContextID):{current:a,currentTagId:r}=this.openElements,t.tagID===u.SVG&&this.treeAdapter.getTagName(a)===o.ANNOTATION_XML&&this.treeAdapter.getNamespaceURI(a)===E.MATHML?!1:this.tokenizer.inForeignNode||(t.tagID===u.MGLYPH||t.tagID===u.MALIGNMARK)&&r!==void 0&&!this._isIntegrationPoint(r,a,E.HTML)}_processToken(t){switch(t.type){case m.CHARACTER:{this.onCharacter(t);break}case m.NULL_CHARACTER:{this.onNullCharacter(t);break}case m.COMMENT:{this.onComment(t);break}case m.DOCTYPE:{this.onDoctype(t);break}case m.START_TAG:{this._processStartTag(t);break}case m.END_TAG:{this.onEndTag(t);break}case m.EOF:{this.onEof(t);break}case m.WHITESPACE_CHARACTER:{this.onWhitespaceCharacter(t);break}}}_isIntegrationPoint(t,a,r){let c=this.treeAdapter.getNamespaceURI(a),h=this.treeAdapter.getAttrList(a);return dt(t,c,h,r)}_reconstructActiveFormattingElements(){let t=this.activeFormattingElements.entries.length;if(t){let a=this.activeFormattingElements.entries.findIndex(c=>c.type===x.Marker||this.openElements.contains(c.element)),r=a===-1?t-1:a-1;for(let c=r;c>=0;c--){let h=this.activeFormattingElements.entries[c];this._insertElement(h.token,this.treeAdapter.getNamespaceURI(h.element)),h.element=this.openElements.current}}}_closeTableCell(){this.openElements.generateImpliedEndTags(),this.openElements.popUntilTableCellPopped(),this.activeFormattingElements.clearToLastMarker(),this.insertionMode=n.IN_ROW}_closePElement(){this.openElements.generateImpliedEndTagsWithExclusion(u.P),this.openElements.popUntilTagNamePopped(u.P)}_resetInsertionMode(){for(let t=this.openElements.stackTop;t>=0;t--)switch(t===0&&this.fragmentContext?this.fragmentContextID:this.openElements.tagIDs[t]){case u.TR:{this.insertionMode=n.IN_ROW;return}case u.TBODY:case u.THEAD:case u.TFOOT:{this.insertionMode=n.IN_TABLE_BODY;return}case u.CAPTION:{this.insertionMode=n.IN_CAPTION;return}case u.COLGROUP:{this.insertionMode=n.IN_COLUMN_GROUP;return}case u.TABLE:{this.insertionMode=n.IN_TABLE;return}case u.BODY:{this.insertionMode=n.IN_BODY;return}case u.FRAMESET:{this.insertionMode=n.IN_FRAMESET;return}case u.SELECT:{this._resetInsertionModeForSelect(t);return}case u.TEMPLATE:{this.insertionMode=this.tmplInsertionModeStack[0];return}case u.HTML:{this.insertionMode=this.headElement?n.AFTER_HEAD:n.BEFORE_HEAD;return}case u.TD:case u.TH:{if(t>0){this.insertionMode=n.IN_CELL;return}break}case u.HEAD:{if(t>0){this.insertionMode=n.IN_HEAD;return}break}}this.insertionMode=n.IN_BODY}_resetInsertionModeForSelect(t){if(t>0)for(let a=t-1;a>0;a--){let r=this.openElements.tagIDs[a];if(r===u.TEMPLATE)break;if(r===u.TABLE){this.insertionMode=n.IN_SELECT_IN_TABLE;return}}this.insertionMode=n.IN_SELECT}_isElementCausesFosterParenting(t){return ft.has(t)}_shouldFosterParentOnInsertion(){return this.fosterParentingEnabled&&this.openElements.currentTagId!==void 0&&this._isElementCausesFosterParenting(this.openElements.currentTagId)}_findFosterParentingLocation(){for(let t=this.openElements.stackTop;t>=0;t--){let a=this.openElements.items[t];switch(this.openElements.tagIDs[t]){case u.TEMPLATE:{if(this.treeAdapter.getNamespaceURI(a)===E.HTML)return{parent:this.treeAdapter.getTemplateContent(a),beforeElement:null};break}case u.TABLE:{let r=this.treeAdapter.getParentNode(a);return r?{parent:r,beforeElement:a}:{parent:this.openElements.items[t-1],beforeElement:null}}default:}}return{parent:this.openElements.items[0],beforeElement:null}}_fosterParentElement(t){let a=this._findFosterParentingLocation();a.beforeElement?this.treeAdapter.insertBefore(a.parent,t,a.beforeElement):this.treeAdapter.appendChild(a.parent,t)}_isSpecialElement(t,a){let r=this.treeAdapter.getNamespaceURI(t);return Xe[r].has(a)}onCharacter(t){if(this.skipNextNewLine=!1,this.tokenizer.inForeignNode){us(this,t);return}switch(this.insertionMode){case n.INITIAL:{z(this,t);break}case n.BEFORE_HTML:{J(this,t);break}case n.BEFORE_HEAD:{$(this,t);break}case n.IN_HEAD:{Z(this,t);break}case n.IN_HEAD_NO_SCRIPT:{ee(this,t);break}case n.AFTER_HEAD:{te(this,t);break}case n.IN_BODY:case n.IN_CAPTION:case n.IN_CELL:case n.IN_TEMPLATE:{_t(this,t);break}case n.TEXT:case n.IN_SELECT:case n.IN_SELECT_IN_TABLE:{this._insertCharacters(t);break}case n.IN_TABLE:case n.IN_TABLE_BODY:case n.IN_ROW:{xe(this,t);break}case n.IN_TABLE_TEXT:{Ot(this,t);break}case n.IN_COLUMN_GROUP:{Ae(this,t);break}case n.AFTER_BODY:{Ne(this,t);break}case n.AFTER_AFTER_BODY:{be(this,t);break}default:}}onNullCharacter(t){if(this.skipNextNewLine=!1,this.tokenizer.inForeignNode){ts(this,t);return}switch(this.insertionMode){case n.INITIAL:{z(this,t);break}case n.BEFORE_HTML:{J(this,t);break}case n.BEFORE_HEAD:{$(this,t);break}case n.IN_HEAD:{Z(this,t);break}case n.IN_HEAD_NO_SCRIPT:{ee(this,t);break}case n.AFTER_HEAD:{te(this,t);break}case n.TEXT:{this._insertCharacters(t);break}case n.IN_TABLE:case n.IN_TABLE_BODY:case n.IN_ROW:{xe(this,t);break}case n.IN_COLUMN_GROUP:{Ae(this,t);break}case n.AFTER_BODY:{Ne(this,t);break}case n.AFTER_AFTER_BODY:{be(this,t);break}default:}}onComment(t){if(this.skipNextNewLine=!1,this.currentNotInHTML){Be(this,t);return}switch(this.insertionMode){case n.INITIAL:case n.BEFORE_HTML:case n.BEFORE_HEAD:case n.IN_HEAD:case n.IN_HEAD_NO_SCRIPT:case n.AFTER_HEAD:case n.IN_BODY:case n.IN_TABLE:case n.IN_CAPTION:case n.IN_COLUMN_GROUP:case n.IN_TABLE_BODY:case n.IN_ROW:case n.IN_CELL:case n.IN_SELECT:case n.IN_SELECT_IN_TABLE:case n.IN_TEMPLATE:case n.IN_FRAMESET:case n.AFTER_FRAMESET:{Be(this,t);break}case n.IN_TABLE_TEXT:{j(this,t);break}case n.AFTER_BODY:{Bu(this,t);break}case n.AFTER_AFTER_BODY:case n.AFTER_AFTER_FRAMESET:{ku(this,t);break}default:}}onDoctype(t){switch(this.skipNextNewLine=!1,this.insertionMode){case n.INITIAL:{Hu(this,t);break}case n.BEFORE_HEAD:case n.IN_HEAD:case n.IN_HEAD_NO_SCRIPT:case n.AFTER_HEAD:{this._err(t,d.misplacedDoctype);break}case n.IN_TABLE_TEXT:{j(this,t);break}default:}}onStartTag(t){this.skipNextNewLine=!1,this.currentToken=t,this._processStartTag(t),t.selfClosing&&!t.ackSelfClosing&&this._err(t,d.nonVoidHtmlElementStartTagWithTrailingSolidus)}_processStartTag(t){this.shouldProcessStartTagTokenInForeignContent(t)?as(this,t):this._startTagOutsideForeignContent(t)}_startTagOutsideForeignContent(t){switch(this.insertionMode){case n.INITIAL:{z(this,t);break}case n.BEFORE_HTML:{Uu(this,t);break}case n.BEFORE_HEAD:{yu(this,t);break}case n.IN_HEAD:{k(this,t);break}case n.IN_HEAD_NO_SCRIPT:{vu(this,t);break}case n.AFTER_HEAD:{Gu(this,t);break}case n.IN_BODY:{p(this,t);break}case n.IN_TABLE:{W(this,t);break}case n.IN_TABLE_TEXT:{j(this,t);break}case n.IN_CAPTION:{wa(this,t);break}case n.IN_COLUMN_GROUP:{Fe(this,t);break}case n.IN_TABLE_BODY:{Oe(this,t);break}case n.IN_ROW:{Se(this,t);break}case n.IN_CELL:{Qa(this,t);break}case n.IN_SELECT:{Lt(this,t);break}case n.IN_SELECT_IN_TABLE:{qa(this,t);break}case n.IN_TEMPLATE:{Xa(this,t);break}case n.AFTER_BODY:{Va(this,t);break}case n.IN_FRAMESET:{za(this,t);break}case n.AFTER_FRAMESET:{Ja(this,t);break}case n.AFTER_AFTER_BODY:{Za(this,t);break}case n.AFTER_AFTER_FRAMESET:{es(this,t);break}default:}}onEndTag(t){this.skipNextNewLine=!1,this.currentToken=t,this.currentNotInHTML?ss(this,t):this._endTagOutsideForeignContent(t)}_endTagOutsideForeignContent(t){switch(this.insertionMode){case n.INITIAL:{z(this,t);break}case n.BEFORE_HTML:{Fu(this,t);break}case n.BEFORE_HEAD:{wu(this,t);break}case n.IN_HEAD:{Yu(this,t);break}case n.IN_HEAD_NO_SCRIPT:{Qu(this,t);break}case n.AFTER_HEAD:{qu(this,t);break}case n.IN_BODY:{Ce(this,t);break}case n.TEXT:{Da(this,t);break}case n.IN_TABLE:{ae(this,t);break}case n.IN_TABLE_TEXT:{j(this,t);break}case n.IN_CAPTION:{Ya(this,t);break}case n.IN_COLUMN_GROUP:{va(this,t);break}case n.IN_TABLE_BODY:{ke(this,t);break}case n.IN_ROW:{pt(this,t);break}case n.IN_CELL:{Ga(this,t);break}case n.IN_SELECT:{gt(this,t);break}case n.IN_SELECT_IN_TABLE:{Wa(this,t);break}case n.IN_TEMPLATE:{Ka(this,t);break}case n.AFTER_BODY:{Dt(this,t);break}case n.IN_FRAMESET:{ja(this,t);break}case n.AFTER_FRAMESET:{$a(this,t);break}case n.AFTER_AFTER_BODY:{be(this,t);break}default:}}onEof(t){switch(this.insertionMode){case n.INITIAL:{z(this,t);break}case n.BEFORE_HTML:{J(this,t);break}case n.BEFORE_HEAD:{$(this,t);break}case n.IN_HEAD:{Z(this,t);break}case n.IN_HEAD_NO_SCRIPT:{ee(this,t);break}case n.AFTER_HEAD:{te(this,t);break}case n.IN_BODY:case n.IN_TABLE:case n.IN_CAPTION:case n.IN_COLUMN_GROUP:case n.IN_TABLE_BODY:case n.IN_ROW:case n.IN_CELL:case n.IN_SELECT:case n.IN_SELECT_IN_TABLE:{It(this,t);break}case n.TEXT:{Pa(this,t);break}case n.IN_TABLE_TEXT:{j(this,t);break}case n.IN_TEMPLATE:{Rt(this,t);break}case n.AFTER_BODY:case n.IN_FRAMESET:case n.AFTER_FRAMESET:case n.AFTER_AFTER_BODY:case n.AFTER_AFTER_FRAMESET:{Ue(this,t);break}default:}}onWhitespaceCharacter(t){if(this.skipNextNewLine&&(this.skipNextNewLine=!1,t.chars.charCodeAt(0)===s.LINE_FEED)){if(t.chars.length===1)return;t.chars=t.chars.substr(1)}if(this.tokenizer.inForeignNode){this._insertCharacters(t);return}switch(this.insertionMode){case n.IN_HEAD:case n.IN_HEAD_NO_SCRIPT:case n.AFTER_HEAD:case n.TEXT:case n.IN_COLUMN_GROUP:case n.IN_SELECT:case n.IN_SELECT_IN_TABLE:case n.IN_FRAMESET:case n.AFTER_FRAMESET:{this._insertCharacters(t);break}case n.IN_BODY:case n.IN_CAPTION:case n.IN_CELL:case n.IN_TEMPLATE:case n.AFTER_BODY:case n.AFTER_AFTER_BODY:case n.AFTER_AFTER_FRAMESET:{mt(this,t);break}case n.IN_TABLE:case n.IN_TABLE_BODY:case n.IN_ROW:{xe(this,t);break}case n.IN_TABLE_TEXT:{Ct(this,t);break}default:}}};function gu(e,t){let a=e.activeFormattingElements.getElementEntryInScopeWithTagName(t.tagName);return a?e.openElements.contains(a.element)?e.openElements.hasInScope(t.tagID)||(a=null):(e.activeFormattingElements.removeEntry(a),a=null):Nt(e,t),a}function Ru(e,t){let a=null,r=e.openElements.stackTop;for(;r>=0;r--){let c=e.openElements.items[r];if(c===t.element)break;e._isSpecialElement(c,e.openElements.tagIDs[r])&&(a=c)}return a||(e.openElements.shortenToLength(Math.max(r,0)),e.activeFormattingElements.removeEntry(t)),a}function Du(e,t,a){let r=t,c=e.openElements.getCommonAncestor(t);for(let h=0,l=c;l!==a;h++,l=c){c=e.openElements.getCommonAncestor(l);let f=e.activeFormattingElements.getElementEntry(l),_=f&&h>=pu;!f||_?(_&&e.activeFormattingElements.removeEntry(f),e.openElements.remove(l)):(l=Pu(e,f),r===t&&(e.activeFormattingElements.bookmark=f),e.treeAdapter.detachNode(r),e.treeAdapter.appendChild(l,r),r=l)}return r}function Pu(e,t){let a=e.treeAdapter.getNamespaceURI(t.element),r=e.treeAdapter.createElement(t.token.tagName,a,t.token.attrs);return e.openElements.replace(t.element,r),t.element=r,r}function Mu(e,t,a){let r=e.treeAdapter.getTagName(t),c=Y(r);if(e._isElementCausesFosterParenting(c))e._fosterParentElement(a);else{let h=e.treeAdapter.getNamespaceURI(t);c===u.TEMPLATE&&h===E.HTML&&(t=e.treeAdapter.getTemplateContent(t)),e.treeAdapter.appendChild(t,a)}}function xu(e,t,a){let r=e.treeAdapter.getNamespaceURI(a.element),{token:c}=a,h=e.treeAdapter.createElement(c.tagName,r,c.attrs);e._adoptNodes(t,h),e.treeAdapter.appendChild(t,h),e.activeFormattingElements.insertElementAfterBookmark(h,c),e.activeFormattingElements.removeEntry(a),e.openElements.remove(a.element),e.openElements.insertAfter(t,h,c.tagID)}function He(e,t){for(let a=0;a<Su;a++){let r=gu(e,t);if(!r)break;let c=Ru(e,r);if(!c)break;e.activeFormattingElements.bookmark=r;let h=Du(e,c,r.element),l=e.openElements.getCommonAncestor(r.element);e.treeAdapter.detachNode(h),l&&Mu(e,l,h),xu(e,c,r)}}function Be(e,t){e._appendCommentNode(t,e.openElements.currentTmplContentOrNode)}function Bu(e,t){e._appendCommentNode(t,e.openElements.items[0])}function ku(e,t){e._appendCommentNode(t,e.document)}function Ue(e,t){if(e.stopped=!0,t.location){let a=e.fragmentContext?0:2;for(let r=e.openElements.stackTop;r>=a;r--)e._setEndLocation(e.openElements.items[r],t);if(!e.fragmentContext&&e.openElements.stackTop>=0){let r=e.openElements.items[0],c=e.treeAdapter.getNodeSourceCodeLocation(r);if(c&&!c.endTag&&(e._setEndLocation(r,t),e.openElements.stackTop>=1)){let h=e.openElements.items[1],l=e.treeAdapter.getNodeSourceCodeLocation(h);l&&!l.endTag&&e._setEndLocation(h,t)}}}}function Hu(e,t){e._setDocumentType(t);let a=t.forceQuirks?R.QUIRKS:it(t);rt(t)||e._err(t,d.nonConformingDoctype),e.treeAdapter.setDocumentMode(e.document,a),e.insertionMode=n.BEFORE_HTML}function z(e,t){e._err(t,d.missingDoctype,!0),e.treeAdapter.setDocumentMode(e.document,R.QUIRKS),e.insertionMode=n.BEFORE_HTML,e._processToken(t)}function Uu(e,t){t.tagID===u.HTML?(e._insertElement(t,E.HTML),e.insertionMode=n.BEFORE_HEAD):J(e,t)}function Fu(e,t){let a=t.tagID;(a===u.HTML||a===u.HEAD||a===u.BODY||a===u.BR)&&J(e,t)}function J(e,t){e._insertFakeRootElement(),e.insertionMode=n.BEFORE_HEAD,e._processToken(t)}function yu(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.HEAD:{e._insertElement(t,E.HTML),e.headElement=e.openElements.current,e.insertionMode=n.IN_HEAD;break}default:$(e,t)}}function wu(e,t){let a=t.tagID;a===u.HEAD||a===u.BODY||a===u.HTML||a===u.BR?$(e,t):e._err(t,d.endTagWithoutMatchingOpenElement)}function $(e,t){e._insertFakeElement(o.HEAD,u.HEAD),e.headElement=e.openElements.current,e.insertionMode=n.IN_HEAD,e._processToken(t)}function k(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.BASE:case u.BASEFONT:case u.BGSOUND:case u.LINK:case u.META:{e._appendElement(t,E.HTML),t.ackSelfClosing=!0;break}case u.TITLE:{e._switchToTextParsing(t,S.RCDATA);break}case u.NOSCRIPT:{e.options.scriptingEnabled?e._switchToTextParsing(t,S.RAWTEXT):(e._insertElement(t,E.HTML),e.insertionMode=n.IN_HEAD_NO_SCRIPT);break}case u.NOFRAMES:case u.STYLE:{e._switchToTextParsing(t,S.RAWTEXT);break}case u.SCRIPT:{e._switchToTextParsing(t,S.SCRIPT_DATA);break}case u.TEMPLATE:{e._insertTemplate(t),e.activeFormattingElements.insertMarker(),e.framesetOk=!1,e.insertionMode=n.IN_TEMPLATE,e.tmplInsertionModeStack.unshift(n.IN_TEMPLATE);break}case u.HEAD:{e._err(t,d.misplacedStartTagForHeadElement);break}default:Z(e,t)}}function Yu(e,t){switch(t.tagID){case u.HEAD:{e.openElements.pop(),e.insertionMode=n.AFTER_HEAD;break}case u.BODY:case u.BR:case u.HTML:{Z(e,t);break}case u.TEMPLATE:{v(e,t);break}default:e._err(t,d.endTagWithoutMatchingOpenElement)}}function v(e,t){e.openElements.tmplCount>0?(e.openElements.generateImpliedEndTagsThoroughly(),e.openElements.currentTagId!==u.TEMPLATE&&e._err(t,d.closingOfElementWithOpenChildElements),e.openElements.popUntilTagNamePopped(u.TEMPLATE),e.activeFormattingElements.clearToLastMarker(),e.tmplInsertionModeStack.shift(),e._resetInsertionMode()):e._err(t,d.endTagWithoutMatchingOpenElement)}function Z(e,t){e.openElements.pop(),e.insertionMode=n.AFTER_HEAD,e._processToken(t)}function vu(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.BASEFONT:case u.BGSOUND:case u.HEAD:case u.LINK:case u.META:case u.NOFRAMES:case u.STYLE:{k(e,t);break}case u.NOSCRIPT:{e._err(t,d.nestedNoscriptInHead);break}default:ee(e,t)}}function Qu(e,t){switch(t.tagID){case u.NOSCRIPT:{e.openElements.pop(),e.insertionMode=n.IN_HEAD;break}case u.BR:{ee(e,t);break}default:e._err(t,d.endTagWithoutMatchingOpenElement)}}function ee(e,t){let a=t.type===m.EOF?d.openElementsLeftAfterEof:d.disallowedContentInNoscriptInHead;e._err(t,a),e.openElements.pop(),e.insertionMode=n.IN_HEAD,e._processToken(t)}function Gu(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.BODY:{e._insertElement(t,E.HTML),e.framesetOk=!1,e.insertionMode=n.IN_BODY;break}case u.FRAMESET:{e._insertElement(t,E.HTML),e.insertionMode=n.IN_FRAMESET;break}case u.BASE:case u.BASEFONT:case u.BGSOUND:case u.LINK:case u.META:case u.NOFRAMES:case u.SCRIPT:case u.STYLE:case u.TEMPLATE:case u.TITLE:{e._err(t,d.abandonedHeadElementChild),e.openElements.push(e.headElement,u.HEAD),k(e,t),e.openElements.remove(e.headElement);break}case u.HEAD:{e._err(t,d.misplacedStartTagForHeadElement);break}default:te(e,t)}}function qu(e,t){switch(t.tagID){case u.BODY:case u.HTML:case u.BR:{te(e,t);break}case u.TEMPLATE:{v(e,t);break}default:e._err(t,d.endTagWithoutMatchingOpenElement)}}function te(e,t){e._insertFakeElement(o.BODY,u.BODY),e.insertionMode=n.IN_BODY,Ie(e,t)}function Ie(e,t){switch(t.type){case m.CHARACTER:{_t(e,t);break}case m.WHITESPACE_CHARACTER:{mt(e,t);break}case m.COMMENT:{Be(e,t);break}case m.START_TAG:{p(e,t);break}case m.END_TAG:{Ce(e,t);break}case m.EOF:{It(e,t);break}default:}}function mt(e,t){e._reconstructActiveFormattingElements(),e._insertCharacters(t)}function _t(e,t){e._reconstructActiveFormattingElements(),e._insertCharacters(t),e.framesetOk=!1}function Wu(e,t){e.openElements.tmplCount===0&&e.treeAdapter.adoptAttributes(e.openElements.items[0],t.attrs)}function Xu(e,t){let a=e.openElements.tryPeekProperlyNestedBodyElement();a&&e.openElements.tmplCount===0&&(e.framesetOk=!1,e.treeAdapter.adoptAttributes(a,t.attrs))}function Ku(e,t){let a=e.openElements.tryPeekProperlyNestedBodyElement();e.framesetOk&&a&&(e.treeAdapter.detachNode(a),e.openElements.popAllUpToHtmlElement(),e._insertElement(t,E.HTML),e.insertionMode=n.IN_FRAMESET)}function Vu(e,t){e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._insertElement(t,E.HTML)}function zu(e,t){e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e.openElements.currentTagId!==void 0&&X.has(e.openElements.currentTagId)&&e.openElements.pop(),e._insertElement(t,E.HTML)}function ju(e,t){e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._insertElement(t,E.HTML),e.skipNextNewLine=!0,e.framesetOk=!1}function Ju(e,t){let a=e.openElements.tmplCount>0;(!e.formElement||a)&&(e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._insertElement(t,E.HTML),a||(e.formElement=e.openElements.current))}function $u(e,t){e.framesetOk=!1;let a=t.tagID;for(let r=e.openElements.stackTop;r>=0;r--){let c=e.openElements.tagIDs[r];if(a===u.LI&&c===u.LI||(a===u.DD||a===u.DT)&&(c===u.DD||c===u.DT)){e.openElements.generateImpliedEndTagsWithExclusion(c),e.openElements.popUntilTagNamePopped(c);break}if(c!==u.ADDRESS&&c!==u.DIV&&c!==u.P&&e._isSpecialElement(e.openElements.items[r],c))break}e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._insertElement(t,E.HTML)}function Zu(e,t){e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._insertElement(t,E.HTML),e.tokenizer.state=S.PLAINTEXT}function ea(e,t){e.openElements.hasInScope(u.BUTTON)&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilTagNamePopped(u.BUTTON)),e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML),e.framesetOk=!1}function ta(e,t){let a=e.activeFormattingElements.getElementEntryInScopeWithTagName(o.A);a&&(He(e,t),e.openElements.remove(a.element),e.activeFormattingElements.removeEntry(a)),e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML),e.activeFormattingElements.pushElement(e.openElements.current,t)}function ua(e,t){e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML),e.activeFormattingElements.pushElement(e.openElements.current,t)}function aa(e,t){e._reconstructActiveFormattingElements(),e.openElements.hasInScope(u.NOBR)&&(He(e,t),e._reconstructActiveFormattingElements()),e._insertElement(t,E.HTML),e.activeFormattingElements.pushElement(e.openElements.current,t)}function sa(e,t){e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML),e.activeFormattingElements.insertMarker(),e.framesetOk=!1}function ra(e,t){e.treeAdapter.getDocumentMode(e.document)!==R.QUIRKS&&e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._insertElement(t,E.HTML),e.framesetOk=!1,e.insertionMode=n.IN_TABLE}function bt(e,t){e._reconstructActiveFormattingElements(),e._appendElement(t,E.HTML),e.framesetOk=!1,t.ackSelfClosing=!0}function At(e){let t=de(e,U.TYPE);return t!=null&&t.toLowerCase()===Ou}function ia(e,t){e._reconstructActiveFormattingElements(),e._appendElement(t,E.HTML),At(t)||(e.framesetOk=!1),t.ackSelfClosing=!0}function na(e,t){e._appendElement(t,E.HTML),t.ackSelfClosing=!0}function ca(e,t){e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._appendElement(t,E.HTML),e.framesetOk=!1,t.ackSelfClosing=!0}function oa(e,t){t.tagName=o.IMG,t.tagID=u.IMG,bt(e,t)}function da(e,t){e._insertElement(t,E.HTML),e.skipNextNewLine=!0,e.tokenizer.state=S.RCDATA,e.originalInsertionMode=e.insertionMode,e.framesetOk=!1,e.insertionMode=n.TEXT}function Ea(e,t){e.openElements.hasInButtonScope(u.P)&&e._closePElement(),e._reconstructActiveFormattingElements(),e.framesetOk=!1,e._switchToTextParsing(t,S.RAWTEXT)}function Ta(e,t){e.framesetOk=!1,e._switchToTextParsing(t,S.RAWTEXT)}function ht(e,t){e._switchToTextParsing(t,S.RAWTEXT)}function ha(e,t){e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML),e.framesetOk=!1,e.insertionMode=e.insertionMode===n.IN_TABLE||e.insertionMode===n.IN_CAPTION||e.insertionMode===n.IN_TABLE_BODY||e.insertionMode===n.IN_ROW||e.insertionMode===n.IN_CELL?n.IN_SELECT_IN_TABLE:n.IN_SELECT}function la(e,t){e.openElements.currentTagId===u.OPTION&&e.openElements.pop(),e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML)}function fa(e,t){e.openElements.hasInScope(u.RUBY)&&e.openElements.generateImpliedEndTags(),e._insertElement(t,E.HTML)}function ma(e,t){e.openElements.hasInScope(u.RUBY)&&e.openElements.generateImpliedEndTagsWithExclusion(u.RTC),e._insertElement(t,E.HTML)}function _a(e,t){e._reconstructActiveFormattingElements(),Pe(t),_e(t),t.selfClosing?e._appendElement(t,E.MATHML):e._insertElement(t,E.MATHML),t.ackSelfClosing=!0}function ba(e,t){e._reconstructActiveFormattingElements(),Me(t),_e(t),t.selfClosing?e._appendElement(t,E.SVG):e._insertElement(t,E.SVG),t.ackSelfClosing=!0}function lt(e,t){e._reconstructActiveFormattingElements(),e._insertElement(t,E.HTML)}function p(e,t){switch(t.tagID){case u.I:case u.S:case u.B:case u.U:case u.EM:case u.TT:case u.BIG:case u.CODE:case u.FONT:case u.SMALL:case u.STRIKE:case u.STRONG:{ua(e,t);break}case u.A:{ta(e,t);break}case u.H1:case u.H2:case u.H3:case u.H4:case u.H5:case u.H6:{zu(e,t);break}case u.P:case u.DL:case u.OL:case u.UL:case u.DIV:case u.DIR:case u.NAV:case u.MAIN:case u.MENU:case u.ASIDE:case u.CENTER:case u.FIGURE:case u.FOOTER:case u.HEADER:case u.HGROUP:case u.DIALOG:case u.DETAILS:case u.ADDRESS:case u.ARTICLE:case u.SEARCH:case u.SECTION:case u.SUMMARY:case u.FIELDSET:case u.BLOCKQUOTE:case u.FIGCAPTION:{Vu(e,t);break}case u.LI:case u.DD:case u.DT:{$u(e,t);break}case u.BR:case u.IMG:case u.WBR:case u.AREA:case u.EMBED:case u.KEYGEN:{bt(e,t);break}case u.HR:{ca(e,t);break}case u.RB:case u.RTC:{fa(e,t);break}case u.RT:case u.RP:{ma(e,t);break}case u.PRE:case u.LISTING:{ju(e,t);break}case u.XMP:{Ea(e,t);break}case u.SVG:{ba(e,t);break}case u.HTML:{Wu(e,t);break}case u.BASE:case u.LINK:case u.META:case u.STYLE:case u.TITLE:case u.SCRIPT:case u.BGSOUND:case u.BASEFONT:case u.TEMPLATE:{k(e,t);break}case u.BODY:{Xu(e,t);break}case u.FORM:{Ju(e,t);break}case u.NOBR:{aa(e,t);break}case u.MATH:{_a(e,t);break}case u.TABLE:{ra(e,t);break}case u.INPUT:{ia(e,t);break}case u.PARAM:case u.TRACK:case u.SOURCE:{na(e,t);break}case u.IMAGE:{oa(e,t);break}case u.BUTTON:{ea(e,t);break}case u.APPLET:case u.OBJECT:case u.MARQUEE:{sa(e,t);break}case u.IFRAME:{Ta(e,t);break}case u.SELECT:{ha(e,t);break}case u.OPTION:case u.OPTGROUP:{la(e,t);break}case u.NOEMBED:case u.NOFRAMES:{ht(e,t);break}case u.FRAMESET:{Ku(e,t);break}case u.TEXTAREA:{da(e,t);break}case u.NOSCRIPT:{e.options.scriptingEnabled?ht(e,t):lt(e,t);break}case u.PLAINTEXT:{Zu(e,t);break}case u.COL:case u.TH:case u.TD:case u.TR:case u.HEAD:case u.FRAME:case u.TBODY:case u.TFOOT:case u.THEAD:case u.CAPTION:case u.COLGROUP:break;default:lt(e,t)}}function Aa(e,t){if(e.openElements.hasInScope(u.BODY)&&(e.insertionMode=n.AFTER_BODY,e.options.sourceCodeLocationInfo)){let a=e.openElements.tryPeekProperlyNestedBodyElement();a&&e._setEndLocation(a,t)}}function Na(e,t){e.openElements.hasInScope(u.BODY)&&(e.insertionMode=n.AFTER_BODY,Dt(e,t))}function Ia(e,t){let a=t.tagID;e.openElements.hasInScope(a)&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilTagNamePopped(a))}function Ca(e){let t=e.openElements.tmplCount>0,{formElement:a}=e;t||(e.formElement=null),(a||t)&&e.openElements.hasInScope(u.FORM)&&(e.openElements.generateImpliedEndTags(),t?e.openElements.popUntilTagNamePopped(u.FORM):a&&e.openElements.remove(a))}function Oa(e){e.openElements.hasInButtonScope(u.P)||e._insertFakeElement(o.P,u.P),e._closePElement()}function Sa(e){e.openElements.hasInListItemScope(u.LI)&&(e.openElements.generateImpliedEndTagsWithExclusion(u.LI),e.openElements.popUntilTagNamePopped(u.LI))}function pa(e,t){let a=t.tagID;e.openElements.hasInScope(a)&&(e.openElements.generateImpliedEndTagsWithExclusion(a),e.openElements.popUntilTagNamePopped(a))}function La(e){e.openElements.hasNumberedHeaderInScope()&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilNumberedHeaderPopped())}function ga(e,t){let a=t.tagID;e.openElements.hasInScope(a)&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilTagNamePopped(a),e.activeFormattingElements.clearToLastMarker())}function Ra(e){e._reconstructActiveFormattingElements(),e._insertFakeElement(o.BR,u.BR),e.openElements.pop(),e.framesetOk=!1}function Nt(e,t){let a=t.tagName,r=t.tagID;for(let c=e.openElements.stackTop;c>0;c--){let h=e.openElements.items[c],l=e.openElements.tagIDs[c];if(r===l&&(r!==u.UNKNOWN||e.treeAdapter.getTagName(h)===a)){e.openElements.generateImpliedEndTagsWithExclusion(r),e.openElements.stackTop>=c&&e.openElements.shortenToLength(c);break}if(e._isSpecialElement(h,l))break}}function Ce(e,t){switch(t.tagID){case u.A:case u.B:case u.I:case u.S:case u.U:case u.EM:case u.TT:case u.BIG:case u.CODE:case u.FONT:case u.NOBR:case u.SMALL:case u.STRIKE:case u.STRONG:{He(e,t);break}case u.P:{Oa(e);break}case u.DL:case u.UL:case u.OL:case u.DIR:case u.DIV:case u.NAV:case u.PRE:case u.MAIN:case u.MENU:case u.ASIDE:case u.BUTTON:case u.CENTER:case u.FIGURE:case u.FOOTER:case u.HEADER:case u.HGROUP:case u.DIALOG:case u.ADDRESS:case u.ARTICLE:case u.DETAILS:case u.SEARCH:case u.SECTION:case u.SUMMARY:case u.LISTING:case u.FIELDSET:case u.BLOCKQUOTE:case u.FIGCAPTION:{Ia(e,t);break}case u.LI:{Sa(e);break}case u.DD:case u.DT:{pa(e,t);break}case u.H1:case u.H2:case u.H3:case u.H4:case u.H5:case u.H6:{La(e);break}case u.BR:{Ra(e);break}case u.BODY:{Aa(e,t);break}case u.HTML:{Na(e,t);break}case u.FORM:{Ca(e);break}case u.APPLET:case u.OBJECT:case u.MARQUEE:{ga(e,t);break}case u.TEMPLATE:{v(e,t);break}default:Nt(e,t)}}function It(e,t){e.tmplInsertionModeStack.length>0?Rt(e,t):Ue(e,t)}function Da(e,t){var a;t.tagID===u.SCRIPT&&((a=e.scriptHandler)===null||a===void 0||a.call(e,e.openElements.current)),e.openElements.pop(),e.insertionMode=e.originalInsertionMode}function Pa(e,t){e._err(t,d.eofInElementThatCanContainOnlyText),e.openElements.pop(),e.insertionMode=e.originalInsertionMode,e.onEof(t)}function xe(e,t){if(e.openElements.currentTagId!==void 0&&ft.has(e.openElements.currentTagId))switch(e.pendingCharacterTokens.length=0,e.hasNonWhitespacePendingCharacterToken=!1,e.originalInsertionMode=e.insertionMode,e.insertionMode=n.IN_TABLE_TEXT,t.type){case m.CHARACTER:{Ot(e,t);break}case m.WHITESPACE_CHARACTER:{Ct(e,t);break}}else se(e,t)}function Ma(e,t){e.openElements.clearBackToTableContext(),e.activeFormattingElements.insertMarker(),e._insertElement(t,E.HTML),e.insertionMode=n.IN_CAPTION}function xa(e,t){e.openElements.clearBackToTableContext(),e._insertElement(t,E.HTML),e.insertionMode=n.IN_COLUMN_GROUP}function Ba(e,t){e.openElements.clearBackToTableContext(),e._insertFakeElement(o.COLGROUP,u.COLGROUP),e.insertionMode=n.IN_COLUMN_GROUP,Fe(e,t)}function ka(e,t){e.openElements.clearBackToTableContext(),e._insertElement(t,E.HTML),e.insertionMode=n.IN_TABLE_BODY}function Ha(e,t){e.openElements.clearBackToTableContext(),e._insertFakeElement(o.TBODY,u.TBODY),e.insertionMode=n.IN_TABLE_BODY,Oe(e,t)}function Ua(e,t){e.openElements.hasInTableScope(u.TABLE)&&(e.openElements.popUntilTagNamePopped(u.TABLE),e._resetInsertionMode(),e._processStartTag(t))}function Fa(e,t){At(t)?e._appendElement(t,E.HTML):se(e,t),t.ackSelfClosing=!0}function ya(e,t){!e.formElement&&e.openElements.tmplCount===0&&(e._insertElement(t,E.HTML),e.formElement=e.openElements.current,e.openElements.pop())}function W(e,t){switch(t.tagID){case u.TD:case u.TH:case u.TR:{Ha(e,t);break}case u.STYLE:case u.SCRIPT:case u.TEMPLATE:{k(e,t);break}case u.COL:{Ba(e,t);break}case u.FORM:{ya(e,t);break}case u.TABLE:{Ua(e,t);break}case u.TBODY:case u.TFOOT:case u.THEAD:{ka(e,t);break}case u.INPUT:{Fa(e,t);break}case u.CAPTION:{Ma(e,t);break}case u.COLGROUP:{xa(e,t);break}default:se(e,t)}}function ae(e,t){switch(t.tagID){case u.TABLE:{e.openElements.hasInTableScope(u.TABLE)&&(e.openElements.popUntilTagNamePopped(u.TABLE),e._resetInsertionMode());break}case u.TEMPLATE:{v(e,t);break}case u.BODY:case u.CAPTION:case u.COL:case u.COLGROUP:case u.HTML:case u.TBODY:case u.TD:case u.TFOOT:case u.TH:case u.THEAD:case u.TR:break;default:se(e,t)}}function se(e,t){let a=e.fosterParentingEnabled;e.fosterParentingEnabled=!0,Ie(e,t),e.fosterParentingEnabled=a}function Ct(e,t){e.pendingCharacterTokens.push(t)}function Ot(e,t){e.pendingCharacterTokens.push(t),e.hasNonWhitespacePendingCharacterToken=!0}function j(e,t){let a=0;if(e.hasNonWhitespacePendingCharacterToken)for(;a<e.pendingCharacterTokens.length;a++)se(e,e.pendingCharacterTokens[a]);else for(;a<e.pendingCharacterTokens.length;a++)e._insertCharacters(e.pendingCharacterTokens[a]);e.insertionMode=e.originalInsertionMode,e._processToken(t)}var St=new Set([u.CAPTION,u.COL,u.COLGROUP,u.TBODY,u.TD,u.TFOOT,u.TH,u.THEAD,u.TR]);function wa(e,t){let a=t.tagID;St.has(a)?e.openElements.hasInTableScope(u.CAPTION)&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilTagNamePopped(u.CAPTION),e.activeFormattingElements.clearToLastMarker(),e.insertionMode=n.IN_TABLE,W(e,t)):p(e,t)}function Ya(e,t){let a=t.tagID;switch(a){case u.CAPTION:case u.TABLE:{e.openElements.hasInTableScope(u.CAPTION)&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilTagNamePopped(u.CAPTION),e.activeFormattingElements.clearToLastMarker(),e.insertionMode=n.IN_TABLE,a===u.TABLE&&ae(e,t));break}case u.BODY:case u.COL:case u.COLGROUP:case u.HTML:case u.TBODY:case u.TD:case u.TFOOT:case u.TH:case u.THEAD:case u.TR:break;default:Ce(e,t)}}function Fe(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.COL:{e._appendElement(t,E.HTML),t.ackSelfClosing=!0;break}case u.TEMPLATE:{k(e,t);break}default:Ae(e,t)}}function va(e,t){switch(t.tagID){case u.COLGROUP:{e.openElements.currentTagId===u.COLGROUP&&(e.openElements.pop(),e.insertionMode=n.IN_TABLE);break}case u.TEMPLATE:{v(e,t);break}case u.COL:break;default:Ae(e,t)}}function Ae(e,t){e.openElements.currentTagId===u.COLGROUP&&(e.openElements.pop(),e.insertionMode=n.IN_TABLE,e._processToken(t))}function Oe(e,t){switch(t.tagID){case u.TR:{e.openElements.clearBackToTableBodyContext(),e._insertElement(t,E.HTML),e.insertionMode=n.IN_ROW;break}case u.TH:case u.TD:{e.openElements.clearBackToTableBodyContext(),e._insertFakeElement(o.TR,u.TR),e.insertionMode=n.IN_ROW,Se(e,t);break}case u.CAPTION:case u.COL:case u.COLGROUP:case u.TBODY:case u.TFOOT:case u.THEAD:{e.openElements.hasTableBodyContextInTableScope()&&(e.openElements.clearBackToTableBodyContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE,W(e,t));break}default:W(e,t)}}function ke(e,t){let a=t.tagID;switch(t.tagID){case u.TBODY:case u.TFOOT:case u.THEAD:{e.openElements.hasInTableScope(a)&&(e.openElements.clearBackToTableBodyContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE);break}case u.TABLE:{e.openElements.hasTableBodyContextInTableScope()&&(e.openElements.clearBackToTableBodyContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE,ae(e,t));break}case u.BODY:case u.CAPTION:case u.COL:case u.COLGROUP:case u.HTML:case u.TD:case u.TH:case u.TR:break;default:ae(e,t)}}function Se(e,t){switch(t.tagID){case u.TH:case u.TD:{e.openElements.clearBackToTableRowContext(),e._insertElement(t,E.HTML),e.insertionMode=n.IN_CELL,e.activeFormattingElements.insertMarker();break}case u.CAPTION:case u.COL:case u.COLGROUP:case u.TBODY:case u.TFOOT:case u.THEAD:case u.TR:{e.openElements.hasInTableScope(u.TR)&&(e.openElements.clearBackToTableRowContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE_BODY,Oe(e,t));break}default:W(e,t)}}function pt(e,t){switch(t.tagID){case u.TR:{e.openElements.hasInTableScope(u.TR)&&(e.openElements.clearBackToTableRowContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE_BODY);break}case u.TABLE:{e.openElements.hasInTableScope(u.TR)&&(e.openElements.clearBackToTableRowContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE_BODY,ke(e,t));break}case u.TBODY:case u.TFOOT:case u.THEAD:{(e.openElements.hasInTableScope(t.tagID)||e.openElements.hasInTableScope(u.TR))&&(e.openElements.clearBackToTableRowContext(),e.openElements.pop(),e.insertionMode=n.IN_TABLE_BODY,ke(e,t));break}case u.BODY:case u.CAPTION:case u.COL:case u.COLGROUP:case u.HTML:case u.TD:case u.TH:break;default:ae(e,t)}}function Qa(e,t){let a=t.tagID;St.has(a)?(e.openElements.hasInTableScope(u.TD)||e.openElements.hasInTableScope(u.TH))&&(e._closeTableCell(),Se(e,t)):p(e,t)}function Ga(e,t){let a=t.tagID;switch(a){case u.TD:case u.TH:{e.openElements.hasInTableScope(a)&&(e.openElements.generateImpliedEndTags(),e.openElements.popUntilTagNamePopped(a),e.activeFormattingElements.clearToLastMarker(),e.insertionMode=n.IN_ROW);break}case u.TABLE:case u.TBODY:case u.TFOOT:case u.THEAD:case u.TR:{e.openElements.hasInTableScope(a)&&(e._closeTableCell(),pt(e,t));break}case u.BODY:case u.CAPTION:case u.COL:case u.COLGROUP:case u.HTML:break;default:Ce(e,t)}}function Lt(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.OPTION:{e.openElements.currentTagId===u.OPTION&&e.openElements.pop(),e._insertElement(t,E.HTML);break}case u.OPTGROUP:{e.openElements.currentTagId===u.OPTION&&e.openElements.pop(),e.openElements.currentTagId===u.OPTGROUP&&e.openElements.pop(),e._insertElement(t,E.HTML);break}case u.HR:{e.openElements.currentTagId===u.OPTION&&e.openElements.pop(),e.openElements.currentTagId===u.OPTGROUP&&e.openElements.pop(),e._appendElement(t,E.HTML),t.ackSelfClosing=!0;break}case u.INPUT:case u.KEYGEN:case u.TEXTAREA:case u.SELECT:{e.openElements.hasInSelectScope(u.SELECT)&&(e.openElements.popUntilTagNamePopped(u.SELECT),e._resetInsertionMode(),t.tagID!==u.SELECT&&e._processStartTag(t));break}case u.SCRIPT:case u.TEMPLATE:{k(e,t);break}default:}}function gt(e,t){switch(t.tagID){case u.OPTGROUP:{e.openElements.stackTop>0&&e.openElements.currentTagId===u.OPTION&&e.openElements.tagIDs[e.openElements.stackTop-1]===u.OPTGROUP&&e.openElements.pop(),e.openElements.currentTagId===u.OPTGROUP&&e.openElements.pop();break}case u.OPTION:{e.openElements.currentTagId===u.OPTION&&e.openElements.pop();break}case u.SELECT:{e.openElements.hasInSelectScope(u.SELECT)&&(e.openElements.popUntilTagNamePopped(u.SELECT),e._resetInsertionMode());break}case u.TEMPLATE:{v(e,t);break}default:}}function qa(e,t){let a=t.tagID;a===u.CAPTION||a===u.TABLE||a===u.TBODY||a===u.TFOOT||a===u.THEAD||a===u.TR||a===u.TD||a===u.TH?(e.openElements.popUntilTagNamePopped(u.SELECT),e._resetInsertionMode(),e._processStartTag(t)):Lt(e,t)}function Wa(e,t){let a=t.tagID;a===u.CAPTION||a===u.TABLE||a===u.TBODY||a===u.TFOOT||a===u.THEAD||a===u.TR||a===u.TD||a===u.TH?e.openElements.hasInTableScope(a)&&(e.openElements.popUntilTagNamePopped(u.SELECT),e._resetInsertionMode(),e.onEndTag(t)):gt(e,t)}function Xa(e,t){switch(t.tagID){case u.BASE:case u.BASEFONT:case u.BGSOUND:case u.LINK:case u.META:case u.NOFRAMES:case u.SCRIPT:case u.STYLE:case u.TEMPLATE:case u.TITLE:{k(e,t);break}case u.CAPTION:case u.COLGROUP:case u.TBODY:case u.TFOOT:case u.THEAD:{e.tmplInsertionModeStack[0]=n.IN_TABLE,e.insertionMode=n.IN_TABLE,W(e,t);break}case u.COL:{e.tmplInsertionModeStack[0]=n.IN_COLUMN_GROUP,e.insertionMode=n.IN_COLUMN_GROUP,Fe(e,t);break}case u.TR:{e.tmplInsertionModeStack[0]=n.IN_TABLE_BODY,e.insertionMode=n.IN_TABLE_BODY,Oe(e,t);break}case u.TD:case u.TH:{e.tmplInsertionModeStack[0]=n.IN_ROW,e.insertionMode=n.IN_ROW,Se(e,t);break}default:e.tmplInsertionModeStack[0]=n.IN_BODY,e.insertionMode=n.IN_BODY,p(e,t)}}function Ka(e,t){t.tagID===u.TEMPLATE&&v(e,t)}function Rt(e,t){e.openElements.tmplCount>0?(e.openElements.popUntilTagNamePopped(u.TEMPLATE),e.activeFormattingElements.clearToLastMarker(),e.tmplInsertionModeStack.shift(),e._resetInsertionMode(),e.onEof(t)):Ue(e,t)}function Va(e,t){t.tagID===u.HTML?p(e,t):Ne(e,t)}function Dt(e,t){var a;if(t.tagID===u.HTML){if(e.fragmentContext||(e.insertionMode=n.AFTER_AFTER_BODY),e.options.sourceCodeLocationInfo&&e.openElements.tagIDs[0]===u.HTML){e._setEndLocation(e.openElements.items[0],t);let r=e.openElements.items[1];r&&!(!((a=e.treeAdapter.getNodeSourceCodeLocation(r))===null||a===void 0)&&a.endTag)&&e._setEndLocation(r,t)}}else Ne(e,t)}function Ne(e,t){e.insertionMode=n.IN_BODY,Ie(e,t)}function za(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.FRAMESET:{e._insertElement(t,E.HTML);break}case u.FRAME:{e._appendElement(t,E.HTML),t.ackSelfClosing=!0;break}case u.NOFRAMES:{k(e,t);break}default:}}function ja(e,t){t.tagID===u.FRAMESET&&!e.openElements.isRootHtmlElementCurrent()&&(e.openElements.pop(),!e.fragmentContext&&e.openElements.currentTagId!==u.FRAMESET&&(e.insertionMode=n.AFTER_FRAMESET))}function Ja(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.NOFRAMES:{k(e,t);break}default:}}function $a(e,t){t.tagID===u.HTML&&(e.insertionMode=n.AFTER_AFTER_FRAMESET)}function Za(e,t){t.tagID===u.HTML?p(e,t):be(e,t)}function be(e,t){e.insertionMode=n.IN_BODY,Ie(e,t)}function es(e,t){switch(t.tagID){case u.HTML:{p(e,t);break}case u.NOFRAMES:{k(e,t);break}default:}}function ts(e,t){t.chars=b,e._insertCharacters(t)}function us(e,t){e._insertCharacters(t),e.framesetOk=!1}function Pt(e){for(;e.treeAdapter.getNamespaceURI(e.openElements.current)!==E.HTML&&e.openElements.currentTagId!==void 0&&!e._isIntegrationPoint(e.openElements.currentTagId,e.openElements.current);)e.openElements.pop()}function as(e,t){if(ct(t))Pt(e),e._startTagOutsideForeignContent(t);else{let a=e._getAdjustedCurrentElement(),r=e.treeAdapter.getNamespaceURI(a);r===E.MATHML?Pe(t):r===E.SVG&&(ot(t),Me(t)),_e(t),t.selfClosing?e._appendElement(t,r):e._insertElement(t,r),t.ackSelfClosing=!0}}function ss(e,t){if(t.tagID===u.P||t.tagID===u.BR){Pt(e),e._endTagOutsideForeignContent(t);return}for(let a=e.openElements.stackTop;a>0;a--){let r=e.openElements.items[a];if(e.treeAdapter.getNamespaceURI(r)===E.HTML){e._endTagOutsideForeignContent(t);break}let c=e.treeAdapter.getTagName(r);if(c.toLowerCase()===t.tagName){t.tagName=c,e.openElements.shortenToLength(a);break}}}var Ks=String.prototype.codePointAt==null?(e,t)=>(e.charCodeAt(t)&64512)===55296?(e.charCodeAt(t)-55296)*1024+e.charCodeAt(t+1)-56320+65536:e.charCodeAt(t):(e,t)=>e.codePointAt(t);var tr=new Set([o.AREA,o.BASE,o.BASEFONT,o.BGSOUND,o.BR,o.COL,o.EMBED,o.FRAME,o.HR,o.IMG,o.INPUT,o.KEYGEN,o.LINK,o.META,o.PARAM,o.SOURCE,o.TRACK,o.WBR]);function pe(e,t){return ue.parse(e,t)}var Ye={};Qe(Ye,{erase:()=>rs,locate:()=>we,patch:()=>is});var ye=/^(?:div|article|section|aside|p|h[1-6]|li|blockquote|td|th|dt|dd|figcaption|figure|main|header|footer|address|details)$/,Mt="http://www.w3.org/1999/xhtml",D=(e,t)=>e.attrs?.find(a=>a.name===t)?.value??"",N=()=>{throw Error("Source and selection do not match")};function xt(e,t){if(e.nodeName==="#text")return t.pos<=t.from&&t.from<t.pos+e.value.length&&(t.first=e.parentNode),t.pos+=e.value.length,e.value;if(["style","script","noscript","template","button","input","select","textarea","canvas","svg"].includes(e.tagName))return"";let a=ye.test(e.tagName)||e.tagName==="br";a&&t.breaks.add(t.pos);let r=(e.childNodes??[]).map(c=>xt(c,t)).join("");return a&&t.breaks.add(t.pos),r}function we(e,t){(!t||!Number.isInteger(t.from)||t.from<0||!Array.isArray(t.path)||!t.path.length||t.path.length>100||typeof t.text!="string"||!t.preview&&!t.text.trim()||t.text.length>16e3||typeof t.context!="string"||t.context.length>12e4)&&N();let c=pe(e,{sourceCodeLocationInfo:!0}).childNodes.find(L=>L.tagName==="html")?.childNodes.find(L=>L.tagName==="body");for(let L of t.path){(!Array.isArray(L)||L.length!==4)&&N();let[M,q,Bt,kt]=L;(typeof M!="string"||!Number.isSafeInteger(q)||q<0)&&N(),c=c?.childNodes.filter(Ht=>Ht.tagName===M)[q],(!c||c.namespaceURI!==Mt||D(c,"id")!==Bt||D(c,"data-qap")!==kt)&&N()}let h={pos:0,breaks:new Set,from:t.from};(!ye.test(c.tagName)||!c.sourceCodeLocation?.startTag||xt(c,h)!==t.context||t.context.slice(t.from,t.from+t.text.length)!==t.text)&&N();let l=h.first||c;for(;l!==c&&!ye.test(l.tagName);)l=l.parentNode;let f=0;for(let L=l;L!==c;L=L.parentNode)++f>100&&N();(!l.sourceCodeLocation?.startTag||l.namespaceURI!==Mt)&&N();let _=L=>{let M=L.childNodes.filter(q=>q.tagName==="img"&&D(q,"data-vhb-concept")==="1");return M.length>1&&N(),M[0]},I=_(l),P=l!==c&&_(c),Q=P&&t.image&&D(P,"data-vhb-key")===t.image&&(t.preview||!I&&D(P,"data-vhb-from")===String(t.from)&&D(P,"data-vhb-to")===String(t.from+t.text.length)),A=Q?P:I;t.preview&&A&&Number(D(A,"data-vhb-up")||0)!==(Q?0:f)&&N(),A&&(!A.sourceCodeLocation?.startTag||!/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(D(A,"src")))&&N(),t.image!==(A?D(A,"data-vhb-key"):"")&&N(),A&&(!/^[a-f0-9]{32}$/.test(t.image)||t.preview&&(D(A,"data-vhb-from")!==String(t.from)||t.text!==t.context.slice(t.from,Number(D(A,"data-vhb-to")))))&&N();let re=l.sourceCodeLocation.startTag.endOffset;A&&A.sourceCodeLocation.startOffset<c.sourceCodeLocation.startTag.endOffset&&N();let G=[],w=0;for(let L of h.breaks){let M=L-t.from;M<=w||M>=t.text.length||/\s/.test(t.text[M-1]+t.text[M])||(G.push(t.text.slice(w,M)),w=M)}G.push(t.text.slice(w));let ve=G.join(`
`);return{start:re,up:f,occupied:!!(Q&&I),old:A&&A.sourceCodeLocation.startTag,src:A&&D(A,"src"),quote:A&&D(A,"data-vhb-quote"),input:ve.length<=16e3?ve:t.text}}function rs(e,t,a){let{old:r}=a;(!r||!t.preview)&&N();let c=e.slice(0,r.startOffset)+e.slice(r.endOffset);return!a.occupied&&we(c,{...t,image:""}).old&&N(),c}function is(e,t,a,r,c,h,l){/^[a-f0-9]{64}$/.test(l)||N(),/^[a-f0-9]{32}$/.test(h)||N(),(!Number.isInteger(c)||c<16||c>1024||!/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(r))&&N(),a.occupied&&N();let{old:f,up:_}=a,I=a.start-(f&&f.endOffset<=a.start?f.endOffset-f.startOffset:0),P=_?' data-vhb-up="'+_+'"':"",Q="display:block;max-width:100%;height:auto;grid-column:1 / -1;margin:0 0 0.6em;cursor:zoom-in",A='<img data-vhb-concept="1" data-vhb-key="'+h+'" data-vhb-quote="'+l+'" data-vhb-from="'+t.from+'" data-vhb-to="'+(t.from+t.text.length)+'"'+P+' alt="" width="'+c+'" height="'+c+'" style="'+Q+'" src="'+r+'">',re=f?e.slice(0,f.startOffset)+e.slice(f.endOffset):e,G=re.slice(0,I)+A+re.slice(I),w=we(G,{...t,image:h});return(w.old?.startOffset!==I||w.old?.endOffset!==I+A.length)&&N(),{result:G,style:Q,up:_}}return Yt(ns);})();

// Index only the data fields in interlinear cards. Source offsets are UTF-16,
// exactly like String.slice. Never serialize a browser's runtime document.
function lessonSource(source) {
  const fields = [];
  const unsupported = () => { throw Error('Edit доступен в уроках с карточками «русский — иврит — транскрипция».'); };
  if (/<[^<>]+\sdata-vhb-slot\b/i.test(source) || !source.includes('class="example"')) unsupported();
  // Add temporary markers to an inert copy. Only use matches which the HTML
  // parser identifies as the expected nodes under #lesson (not script text).
  const tags = /<(button|span)\b[^<>]*?\sclass="(translation|token|reading|word)"[^<>]*>/g;
  const marked = source.replace(tags, (tag, name, kind, at) => {
    const start = at + tag.length;
    const index = fields.length;
    if (kind === 'token') {
      const label = /\saria-label="([^"]*)"/.exec(tag);
      if (!label) unsupported();
      const from = at + label.index + ' aria-label="'.length;
      fields.push({ kind, start:from, end:from + label[1].length });
    } else {
      const end = source.indexOf('</' + name + '>', start);
      if (end < start || end - start > 16384) unsupported();
      const body = source.slice(start, end);
      const simple = kind === 'translation' ? body.replace(/<\/?em>/g,'')
        : kind === 'word' ? body.replace(/<\/?strong>/g,'') : body;
      if (simple.includes('<')) unsupported();
      fields.push({ kind, start, end });
    }
    return tag.slice(0, -1) + ' data-vhb-slot="' + index + '">';
  });
  return { fields, marked };
}

function lessonModel(source, doc) {
  const { fields, marked } = lessonSource(source);
  const tree = doc.implementation.createHTMLDocument('');
  tree.documentElement.innerHTML = marked.replace(/^\s*<!doctype[^>]*>/i, '');
  const cards = tree.querySelectorAll('main#lesson article.example');
  const editable = new Map();
  const seen = new Set();
  function check(ok) {
    if (!ok) throw Error('Не удалось однозначно сопоставить поля карточек с HTML. Файл не изменён.');
  }
  function bind(el, kind) {
    const key = el?.getAttribute('data-vhb-slot');
    const field = fields[key];
    check(field?.kind === kind && !seen.has(key));
    seen.add(key);
    if (kind !== 'token') {
      field.initial = lessonValue(el, kind);
      editable.set(el, field);
    }
    return field;
  }
  check(cards.length > 0);
  for (const card of cards) {
    bind(card.querySelector('.example-content > button.translation'), 'translation');
    const tokens = card.querySelectorAll('.example-content > .sentence > button.token');
    check(tokens.length > 0);
    for (const token of tokens) {
      const label = bind(token, 'token');
      bind(token.querySelector(':scope > span.reading'), 'reading');
      const word = bind(token.querySelector(':scope > span.word'), 'word');
      check(token.getAttribute('aria-label') === word.initial.text);
      word.label = label;
    }
  }
  check(seen.size === fields.length && tree.querySelectorAll('[data-vhb-slot]').length === fields.length);
  return { tree, editable };
}

const lessonEscape = text => text.replaceAll('&', '&amp;').replaceAll('<','&lt;')
  .replaceAll('>', '&gt;').replaceAll('"','&quot;').replaceAll("'",'&#x27;');

// Native editing preserves the emphasis around a corrected word. The only
// markup allowed back to disk is the field's own emphasis, with no attributes.
function lessonValue(el, kind) {
  const tag = kind === 'translation' ? 'em' : kind === 'word' ? 'strong' : '';
  const runs = [];
  function visit(node, bold) {
    if (node.nodeType === 3) {
      const value = node.data.replace(/[\r\n\t\u00a0]/g, ' ');
      if (!value) return;
      if (runs.length && runs.at(-1)[1] === bold) runs.at(-1)[0] += value;
      else runs.push([value, bold]);
    } else if (node.nodeType === 1) {
      for (const child of node.childNodes) visit(child, bold || node.localName === tag);
    }
  }
  visit(el, false);
  return { text:runs.map(r => r[0]).join(''), runs };
}

function lessonPatch(source, changes) {
  const edits = [];
  for (const [field, value] of changes) {
    if (field.kind==='text') {
      if (!value.text.trim() || value.text.includes('\0')) throw Error('Заполните текстовое поле.');
      edits.push([field,lessonEscape(value.text)]);
      continue;
    }
    const tag = field.kind === 'translation' ? 'em' : field.kind === 'word' ? 'strong' : '';
    const body = value.runs.map(([text, bold]) => {
      const inner = lessonEscape(text);
      return bold && tag ? '<' + tag + '>' + inner + '</' + tag + '>' : inner;
    }).join('');
    if (!value.text.trim() || value.text.includes('\0') || body.length > 16384)
      throw Error('Проверьте текст. Поле должно быть непустым и помещаться в карточку.');
    edits.push([field, body]);
    if (field.label) edits.push([field.label, lessonEscape(value.text)]);
  }
  let at = 0;
  const parts = [];
  for (const [{start,end}, text] of edits.sort((a,b) => a[0].start - b[0].start)) {
    if (start < at || end > source.length) throw Error('Пересечение полей. Сохранение остановлено.');
    parts.push(source.slice(at, start), text);
    at = end;
  }
  parts.push(source.slice(at));
  return parts.join('');
}

async function writeLesson(vault, file, path, original, updated) {
  const verify = () => {
    if (file.path !== path || vault.getAbstractFileByPath(path) !== file || !html(file))
      throw Error('Файл перемещён или удалён. Сохранение остановлено.');
  };
  verify();
  await vault.process(file, current => {
    verify();
    if (current !== original) throw Error('Файл изменился в другой вкладке или на диске. Скопируйте свои правки и откройте его заново.');
    return updated;
  });
}

// Return only display state. The guest never supplies a path or text to save.
function lessonPosition() {
  const edge = Math.max(0, document.querySelector('.toolbar')?.getBoundingClientRect().bottom || 0);
  const cards = [...document.querySelectorAll('#lesson article.example')];
  const row = window.scrollY > 0 && (cards.find(el => el.getBoundingClientRect().top >= edge - 2) || cards.at(-1));
  return {
    id: row ? row.id : '', top: row ? row.getBoundingClientRect().top : 0, y: window.scrollY,
    dark: document.documentElement.dataset.theme === 'dark',
    reverse: document.body.classList.contains('reverse-mode'),
    answers: [...document.querySelectorAll('.example .answer-button[aria-expanded="true"]')]
      .map(b => b.closest('.example').id),
    readings: [...document.querySelectorAll('.example .token[aria-pressed="true"] .reading')].map(b => b.id)
  };
}

function returnToLesson(pos, active) {
  if (pos?.generic) {
    window.scrollTo({top:pos.y,behavior:'instant'});
    return;
  }
  if (!pos || !document.getElementById('lesson')) return;
  if (active) {
    const press = node => { if (node?.matches('button[type="button"]')) node.click(); };
    if ((document.documentElement.dataset.theme === 'dark') !== pos.dark)
      press(document.getElementById('theme-toggle'));
    if (document.body.classList.contains('reverse-mode') !== pos.reverse)
      press(document.getElementById('reverse-toggle'));
    for (const id of pos.answers)
      press(document.getElementById(id)?.querySelector('.answer-button[aria-expanded="false"]'));
    for (const id of pos.readings)
      press(document.getElementById(id)?.closest('.token[aria-pressed="false"]'));
  }
  const card = document.getElementById(pos.id);
  const top = card ? card.getBoundingClientRect().top + window.scrollY - pos.top : pos.y;
  window.scrollTo({top:Math.max(0, top), behavior:'instant'});
}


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

const ConceptSource = vhbHTML.ConceptSource;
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

const frameTemplate = "<script data-options=\"OPTIONS\">(function startFrame(installInk, opts) {\n  'use strict';\n  document.currentScript.remove();\n  const channel=new MessageChannel(), port=channel.port1;\n  // Return only display state. The guest never supplies a path or text to save.\nfunction lessonPosition() {\n  const edge = Math.max(0, document.querySelector('.toolbar')?.getBoundingClientRect().bottom || 0);\n  const cards = [...document.querySelectorAll('#lesson article.example')];\n  const row = window.scrollY > 0 && (cards.find(el => el.getBoundingClientRect().top >= edge - 2) || cards.at(-1));\n  return {\n    id: row ? row.id : '', top: row ? row.getBoundingClientRect().top : 0, y: window.scrollY,\n    dark: document.documentElement.dataset.theme === 'dark',\n    reverse: document.body.classList.contains('reverse-mode'),\n    answers: [...document.querySelectorAll('.example .answer-button[aria-expanded=\"true\"]')]\n      .map(b => b.closest('.example').id),\n    readings: [...document.querySelectorAll('.example .token[aria-pressed=\"true\"] .reading')].map(b => b.id)\n  };\n}\n\nfunction returnToLesson(pos, active) {\n  if (pos?.generic) {\n    window.scrollTo({top:pos.y,behavior:'instant'});\n    return;\n  }\n  if (!pos || !document.getElementById('lesson')) return;\n  if (active) {\n    const press = node => { if (node?.matches('button[type=\"button\"]')) node.click(); };\n    if ((document.documentElement.dataset.theme === 'dark') !== pos.dark)\n      press(document.getElementById('theme-toggle'));\n    if (document.body.classList.contains('reverse-mode') !== pos.reverse)\n      press(document.getElementById('reverse-toggle'));\n    for (const id of pos.answers)\n      press(document.getElementById(id)?.querySelector('.answer-button[aria-expanded=\"false\"]'));\n    for (const id of pos.readings)\n      press(document.getElementById(id)?.closest('.token[aria-pressed=\"false\"]'));\n  }\n  const card = document.getElementById(pos.id);\n  const top = card ? card.getBoundingClientRect().top + window.scrollY - pos.top : pos.y;\n  window.scrollTo({top:Math.max(0, top), behavior:'instant'});\n}\n\n  // Run in the viewer's isolated context. The only request a card can make is\n// to open the host editor for its own numbered row. No write channel.\nfunction installCardButtons(open) {\n  const rows = document.querySelectorAll('main#lesson article.example');\n  if (!rows.length) return;\n  const style = document.createElement('style');\n  style.textContent = [\n    '@media(min-width:681px){.example.vhb-with-edit{grid-template-columns:38px minmax(0,1fr) 154px}}',\n    '@media(max-width:680px){.vhb-with-edit .row-action{min-height:37px}}',\n    '.example .vhb-card-edit{color:var(--blue);border-color:var(--line)}',\n    '.example .vhb-card-edit:hover,.example .vhb-card-edit:focus-visible{background:var(--wash);border-color:var(--blue)}'\n  ].join('');\n  document.head.appendChild(style);\n  for (const row of rows) {\n    const id = row.id, actions = row.querySelector('.example-actions');\n    const answer = actions?.querySelector('button.answer-button');\n    if (!/^example-\\d+$/.test(id) || !answer || !actions.querySelector('button.readings-button') ||\n        actions.querySelector('.vhb-card-edit') || !row.querySelector('.translation') ||\n        !row.querySelector('.sentence .token .word') || !row.querySelector('.token .reading')) continue;\n    row.classList.add('vhb-with-edit');\n    const button = document.createElement('button');\n    button.type = 'button';\n    button.className = 'row-action vhb-card-edit';\n    button.textContent = 'E';\n    button.title = 'Редактировать карточку ' + id.slice(8);\n    button.setAttribute('aria-label', button.title);\n    button.addEventListener('click', e => {\n      if (!e.isTrusted || !row.isConnected || row.id !== id || !actions.contains(button)) return;\n      e.preventDefault();\n      e.stopPropagation();\n      open(id, row.getBoundingClientRect().top);\n    });\n    answer.after(button);\n  }\n}\n\n// A read-only description of the rendered page, never a source of file\n// names, markup to write, byte offsets, or permission to save.\nfunction htmlSnapshot() {\n  function walk(el,depth) {\n    if (el.nodeType === 3) return el.data;\n    if (el.nodeType !== 1 || depth > 160 || el.hasAttribute('data-vhb-marker') ||\n        /^(script|noscript|style|template|iframe|object|embed|link|meta|base|noembed|noframes|xmp|plaintext)$/i.test(el.localName)) return null;\n    const a = [];\n    for (const attr of el.attributes) {\n      if (/^on|^(nonce|integrity|srcdoc|value|formaction|action|password)$/i.test(attr.name)) continue;\n      if (attr.value.length > 1024 * 1024 && attr.name !== 'src') continue;\n      a.push([attr.name,attr.value]);\n    }\n    const c = [];\n    for (const child of el.childNodes) {\n      const node = walk(child,depth+1);\n      if (node !== null) c.push(node);\n    }\n    return {t:el.localName,a,c};\n  }\n  if (!document.body) return null;\n  return {root:walk(document.body,0),\n    attrs:Array.from(document.documentElement.attributes, x=>[x.name,x.value])};\n}\n\n// Source-less labels (built by page scripts) have no HTML text range.\n// Match a specific text node AND its old value. Never touch attributes,\n// editable form controls, script, style, or any foreign document.\nfunction applyLiveText() {\n  if (!document.body) return;\n  const comments = document.createTreeWalker(document,128);\n  let node, encoded;\n  while ((node = comments.nextNode())) {\n    if (node.data.startsWith('vhb-live-v1:')) encoded = node.data.slice(12);\n  }\n  if (!encoded || encoded.length > 4000000) return;\n  let rows;\n  try { rows = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0)))); }\n  catch { return; }\n  if (!Array.isArray(rows) || !rows.length || rows.length > 5000) return;\n  const replacements = new Map();\n  for (const row of rows) {\n    if (!Array.isArray(row) || row.length !== 3 || row.some(x => typeof x !== 'string')) continue;\n    const [key,from,to] = row;\n    if (!key.startsWith('body/') || !from || from === to) continue;\n    if (!replacements.has(key)) replacements.set(key,new Map());\n    replacements.get(key).set(from,to);\n  }\n  if (!replacements.size) return;\n  const applied = new WeakMap();\n  function refresh() {\n    if (!document.body) return;\n    const targets = new Map();\n    // Traverse only the branches which contain a recorded replacement.\n    for (const [key,values] of replacements) {\n      let el = document.body;\n      const steps = key.split('/');\n      const n = Number(steps.pop().slice(1));\n      if (steps.length > 160) continue;\n      for (let i=1;el && i<steps.length;i++) {\n        const [name,index] = steps[i].split(':');\n        if (/^(script|style|template|noscript|textarea|iframe|object|embed|xmp|plaintext|noembed|noframes)$/i.test(name)) { el=null; break; }\n        if (!targets.has(el)) {\n          const byTag = new Map();\n          for (const child of el.children) {\n            if (child.hasAttribute('data-vhb-marker')) continue;\n            if (!byTag.has(child.localName)) byTag.set(child.localName,[]);\n            byTag.get(child.localName).push(child);\n          }\n          targets.set(el,byTag);\n        }\n        el = targets.get(el).get(name)?.[Number(index)];\n      }\n      if (!el || el.isContentEditable) continue;\n      const text = [...el.childNodes].filter(x=>x.nodeType===3)[n];\n      if (!text || applied.get(text) === text.data || !values.has(text.data)) continue;\n      const value = values.get(text.data);\n      applied.set(text,value);\n      text.data = value;\n    }\n  }\n  refresh();\n  let pending = false;\n  new MutationObserver(() => {\n    if (!pending) {\n      pending = true;\n      requestAnimationFrame(()=>{pending=false;refresh();});\n    }\n  }).observe(document.body,{childList:true,characterData:true,subtree:true});\n}\n\n  parent.postMessage({vhbToken:opts.token},'*',[channel.port2]);\n  let onConceptStatus;\n  const sendPrivate=port.postMessage.bind(port);\n  let seq=0,refresh,lastSavedPos=opts.scrollPos||null,suppressSaveUntil=0,wasCollapsed=false;\n  function restoreTo(s,allowCancel){\n    if(!s||!(s.y>0||s.ratio>0))return;\n    let manual=false;\n    suppressSaveUntil=Date.now()+650;\n    if(allowCancel){\n      const stop=()=>{manual=true;suppressSaveUntil=0;};\n      for(const ev of ['touchstart','wheel','pointerdown','keydown'])window.addEventListener(ev,stop,{passive:true,once:true});\n    }\n    const apply=()=>{\n      if(manual||(window.innerHeight||0)<50)return;\n      const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);\n      if(max<=0)return;\n      const target=(s.vw&&Math.abs((window.innerWidth||0)-s.vw)<120)?s.y:Math.round((s.ratio||0)*max);\n      if(target>0)window.scrollTo({top:target,behavior:'instant'});\n    };\n    apply();\n    requestAnimationFrame(apply);\n    setTimeout(apply,80);\n    setTimeout(apply,200);\n  }\n  const diagram=()=>document.querySelector('dialog#qdeck[open],dialog.qz-zoom[open]');\n  let insetStyle,basePadding;\n  const replies=new Map();\n  function request(method,arg) {\n    return new Promise((resolve,reject)=>{\n      const id=++seq;\n      replies.set(id,{resolve,reject});\n      sendPrivate({id,method,arg});\n    });\n  }\n  port.onmessage=e=>{\n    const {id,ok,result,kind}=e.data||{};\n    if(kind==='htmlSnapshot'){\n      port.postMessage({kind:'htmlSnapshot',tree:htmlSnapshot()});\n      return;\n    }\n    if(kind==='lessonPosition'){\n      port.postMessage({kind:'lessonPosition',pos:lessonPosition()});\n      return;\n    }\n    if(kind==='concept-availability'){onConceptStatus?.(e.data.enabled);return;}\n    if(kind==='refresh'){refresh?.();return}\n    if(kind==='closeDiagram'){diagram()?.close();return;}\n    if(kind==='viewportInset'){\n      const root=document.documentElement;\n      if(!insetStyle){\n        insetStyle=document.createElement('style');\n        basePadding=parseFloat(getComputedStyle(root).paddingTop)||0;\n      }\n      const top=e.data.top;\n      if(!top){insetStyle.remove();return;}\n      // Fixed diagram dialogs ignore the document padding. Keep their close buttons below both host bars.\n      const gap=top+6;\n      insetStyle.textContent='html{overflow-anchor:none!important;padding-top:'+(basePadding+top)+'px!important}'+\n        'html body dialog:is(#qdeck,.qz-zoom){box-sizing:border-box;top:'+gap+'px!important;bottom:6px!important;max-height:calc(100vh - '+(gap+6)+'px)!important;max-height:calc(100dvh - '+(gap+6)+'px)!important}'+\n        '#qdeck .qvnav{flex-wrap:wrap}#qdeck .qvnav button:last-child{flex-shrink:0}';\n      document.head.append(insetStyle);\n      return;\n    }\n    if(kind==='restoreScroll'){\n      const {scrollPos,hash,revealId}=e.data;\n      if(e.data.lesson){\n        returnToLesson(e.data.lesson,e.data.active);\n      }else if(!hash){\n        if(scrollPos)lastSavedPos=scrollPos;\n        restoreTo(lastSavedPos,true);\n      }\n      requestAnimationFrame(()=>requestAnimationFrame(()=>{\n        port.postMessage({kind:'restored',revealId});\n      }));\n      return;\n    }\n    const entry=replies.get(id);\n    if(!entry)return;\n    replies.delete(id);\n    if(ok)entry.resolve(result);else entry.reject(Error('No access to data'));\n  };\n  const fire=(method,arg)=>request(method,arg).catch(()=>{});\n  const page=new URL(opts.url);\n  // The sandbox is opaque. The only persistent state exposed here is this\n  // viewer's own data, separate from Obsidian, its vault and the Android APK.\n  for(const name of ['localStorage','sessionStorage']){\n    const store=new Map(Object.entries(opts.state));\n    const update=(k,v)=>{\n      k=String(k);v=v==null?null:String(v);\n      if(v===null)store.delete(k);else store.set(k,v);\n      if(name==='localStorage') fire('state',[k,v]);\n    };\n    const api={getItem:k=>store.get(String(k))??null,setItem:(k,v)=>update(k,String(v)),\n      removeItem:k=>update(k,null),clear:()=>[...store.keys()].forEach(k=>update(k,null)),\n      key:i=>[...store.keys()][i]??null,get length(){return store.size}};\n    try{Object.defineProperty(window,name,{value:api})}catch{}\n  }\n  let lastAudio='',currentAudio;\n  window.vhbPlayTrack=async (el,n,autoplay,start)=>{\n    const pending=currentAudio={};\n    try {\n      const data=await request('track',n);\n      if(currentAudio!==pending)return;\n      if(lastAudio)URL.revokeObjectURL(lastAudio);\n      lastAudio=URL.createObjectURL(new Blob([data],{type:'audio/mp4'}));\n      el.src=lastAudio;el.load();\n      if(autoplay)start();\n    }catch{if(currentAudio===pending)el.dispatchEvent(new Event('error'))}\n  };\n  window.vhbDictionary=name=>request('dictionary',name);\n  function jump(hash){\n    if(!hash)return;\n    let target;\n    try{target=document.getElementById(decodeURIComponent(hash.slice(1)))}catch{}\n    if(!target)return;\n    for(let e=target;e;e=e.parentElement)if(e.tagName==='DETAILS')e.open=true;\n    target.scrollIntoView({block:'start'});\n    try{history.replaceState(null,'',hash)}catch{}\n  }\n  function link(e){\n    if(!e.isTrusted||e.defaultPrevented||!(e.target instanceof Element))return;\n    const a=e.composedPath().find(el=>el instanceof HTMLAnchorElement&&el.hasAttribute('href'));\n    if(e.target.closest('img[data-vhb-concept]'))return;\n    const image=e.target.closest('img[data-vhb-img]');\n    if(image&&!image.closest('button')&&!getSelection()?.toString()){\n      e.preventDefault();fire('image',image.dataset.vhbImg);return;\n    }\n    if(!a)return;\n    const raw=a.getAttribute('href')||'';\n    if(a.hasAttribute('download')&&/^(blob:|data:)/i.test(raw)){\n      e.preventDefault();\n      const name=a.download;\n      fetch(raw).then(r=>r.arrayBuffer()).then(buf=>fire('download',{name,buf})).catch(()=>{});\n      return;\n    }\n    e.preventDefault();\n    try{\n      const dest=new URL(raw,page);\n      if(dest.origin===page.origin&&dest.pathname===page.pathname&&dest.hash){\n        jump(dest.hash);return;\n      }\n      fire('visit',dest.href);\n    }catch{}\n  }\n  document.addEventListener('click',link);\n  document.addEventListener('submit',e=>e.preventDefault(),true);\n  // In a mobile WebView a download often uses an unattached temporary link.\n  const click=HTMLAnchorElement.prototype.click;\n  HTMLAnchorElement.prototype.click=function(){\n    if(this.hasAttribute('download')&&/^(blob:|data:)/.test(this.href)){\n      const name=this.download;\n      fetch(this.href).then(r=>r.arrayBuffer()).then(buf=>fire('download',{name,buf})).catch(()=>{});\n      return;\n    }\n    return click.call(this);\n  };\n  document.addEventListener('DOMContentLoaded',()=>{\n    applyLiveText();\n    installCardButtons((card,top)=>port.postMessage({kind:'editCard',card,top}));\n    let diagramOpen=false;\n    const updateDiagram=()=>{\n      const open=!!diagram();\n      if(open===diagramOpen)return;\n      diagramOpen=open;\n      port.postMessage({kind:'diagram',open});\n    };\n    new MutationObserver(updateDiagram).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});\n    updateDiagram();\n    refresh=installInk({conceptStatus:fn=>onConceptStatus=fn,invoke:(_channel,verb,items)=>request(verb,items)});\n    if(page.hash){\n      requestAnimationFrame(()=>jump(page.hash));\n    }else if(lastSavedPos&&(lastSavedPos.y>0||lastSavedPos.ratio>0)){\n      restoreTo(lastSavedPos,true);\n      window.addEventListener('load',()=>restoreTo(lastSavedPos,true),{once:true});\n    }\n    const viewportScroll=start=>port.postMessage({kind:'viewportScroll',y:Math.max(0,window.scrollY),start});\n    window.addEventListener('touchstart',()=>viewportScroll(true),{capture:true,passive:true});\n    let scrollTimer=0;\n    const sendScroll=()=>{\n      if(Date.now()<suppressSaveUntil||document.hidden||(window.innerHeight||0)<50)return;\n      const y=Math.round(window.scrollY||document.documentElement.scrollTop||0);\n      const max=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);\n      if(max<=0)return;\n      const pos={y,ratio:Math.min(1,Math.max(0,y/max)),vw:Math.round(window.innerWidth||0)};\n      lastSavedPos=pos;\n      fire('scroll',pos);\n    };\n    window.addEventListener('scroll',()=>{\n      if(Date.now()<suppressSaveUntil||(window.innerHeight||0)<50)return;\n      viewportScroll(false);\n      clearTimeout(scrollTimer);\n      scrollTimer=setTimeout(sendScroll,220);\n    },{passive:true});\n    window.addEventListener('resize',()=>{\n      if((window.innerHeight||0)<50){wasCollapsed=true;}\n      else if(wasCollapsed){wasCollapsed=false;restoreTo(lastSavedPos,true);}\n    });\n    window.addEventListener('pagehide',sendScroll);\n    document.addEventListener('visibilitychange',()=>{if(document.hidden)sendScroll();});\n    fire('ready');\n  },{once:true});\n})(function installMobileInk(ipc) {\n  'use strict';\n  if (!document.body) return;\n  const native = !!(window.CSS?.highlights && typeof window.Highlight === 'function');\n  const key = 'vhb-marker';\n  const channel = 'vhb:highlights';\n  const excluded = 'script,style,noscript,template,svg,canvas,textarea,select,input,button,' +\n    '[contenteditable]:not([contenteditable=\"false\"]),[role=\"textbox\"],#qa-he-dictionary,[data-vhb-marker]';\n  const interactive = excluded+',a,summary,label,[role=\"button\"],[onclick]';\n  let marks = [], painted = [], ready = false, saving = false, operation;\n  let refreshPending = false, repaintTimer, tipTimer, selectionTimer;\n  const strikeKey = 'vhb-strike', noteKey = 'vhb-comment';\n  const style = document.createElement('style');\n  style.textContent = `\n    ::highlight(vhb-marker){background-color:rgba(242,201,76,.18);text-decoration-line:underline;text-decoration-color:#f2c94c;text-decoration-thickness:2px;text-underline-offset:2px}\n  `;\n  document.head.append(style);\n  const host = document.createElement('div');\n  host.setAttribute('data-vhb-marker','');\n  host.style.cssText = 'all:initial!important;display:none!important;position:fixed!important;z-index:2147483647!important;' +\n    'width:max-content!important;height:max-content!important;pointer-events:auto!important;user-select:none!important;' +\n    '-webkit-user-select:none!important;-webkit-tap-highlight-color:transparent!important;' +\n    'isolation:isolate!important;line-height:1!important;direction:ltr!important;';\n  const shadow = host.attachShadow({mode:'closed'});\n  shadow.innerHTML = `<style>\n    *{box-sizing:border-box;font:14px/1.4 system-ui,sans-serif}\n    [hidden]{display:none!important}\n    button{cursor:pointer;color:#fff;background:none;border:0;padding:0;touch-action:manipulation}\n    button:disabled{opacity:.5;cursor:default}\n    button:focus-visible{outline:2px solid #87caff;outline-offset:-2px}\n    button:active:not(:disabled){transform:scale(.95)}\n    .tools,.note,output{background:#17191d;color:#f8f9fb;box-shadow:0 4px 16px #0005,0 0 0 1px #84868a;border-radius:11px}\n    .tools{display:flex;gap:3px;align-items:center;justify-content:center;max-width:var(--vw);padding:3px}\n    .tools button{width:48px;height:48px;display:grid;place-items:center;border-radius:10px}\n    .tools button:hover{background:#3d4047}\n    svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8;pointer-events:none}\n    #yellow{color:#ffe36b}\n    #strike svg{background:#f0eee5;border-radius:6px;color:#000;padding:1px}\n    #comment{color:#91cdff}\n    #concept{color:#86e4be}\n    #concept svg[hidden],#concept[hidden]{display:none!important}\n    #concept.repeat{background:#86e4be1a}\n    #erase{color:#ffd6c7}\n    .note{width:min(360px,var(--vw));padding:12px;max-height:var(--vh);overflow:auto;overscroll-behavior:contain}\n    header,footer{display:flex;align-items:center;gap:8px}\n    header{margin-bottom:10px;color:#a7d5ff;font-weight:600}\n    header svg{width:18px;height:18px}\n    textarea{width:100%;min-height:48px;height:clamp(48px,calc(var(--vh) - 116px),136px);display:block;\n      padding:9px;border:1px solid #5b6372;resize:none;border-radius:7px;\n      background:#23272e;color:white;font-size:16px;user-select:text;-webkit-user-select:text}\n    textarea:focus{outline:1px solid #8dcbff}\n    textarea::placeholder{color:#adb6c3}\n    footer{flex-direction:column;align-items:stretch;margin-top:11px;gap:8px}\n    footer button{min-height:46px;background:#353941;border-radius:8px;padding:4px 12px;font-weight:500;white-space:nowrap}\n    footer button:hover{filter:brightness(1.2)}\n    .dels{display:flex;gap:8px;justify-content:flex-start}\n    .actions{display:flex;gap:8px;justify-content:flex-end}\n    #delete,#delete-comment{color:#ffb4ab;background:transparent;padding:4px 6px}\n    #save{background:#a3d7ff;color:#102033}\n    .error{color:#ffc4b3;margin-top:8px}\n    output{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);padding:10px 15px;\n      width:max-content;max-width:80vw;font:14px/1.4 system-ui;text-align:center}\n    </style>\n    <div class=\"tools\" role=\"group\" aria-label=\"Annotations\">\n      <button id=\"erase\" title=\"Remove annotation\" aria-label=\"Remove annotation\" hidden>\n        <svg viewBox=\"0 0 24 24\"><path d=\"M9 20H6l-4-4a2 2 0 0 1 0-3L13 2a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-9 9H9ZM7 8l10 10M12 20h10\"/></svg>\n      </button>\n      <button id=\"yellow\" title=\"Highlight\" aria-label=\"Highlight\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"m13 3 8 8-8 8-8-8zM5 11l-1 5 4 4 5-1M5 17l-3 3h6\"/><path d=\"M3 22h18\" stroke-width=\"2.6\"/></svg>\n      </button>\n      <button id=\"strike\" title=\"Strikethrough\" aria-label=\"Strikethrough\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M5 19 11 5h2l6 14M8 15h8\" stroke-width=\"1.6\"/><path d=\"M2 13Q9 10 14 11T22 9\" stroke-width=\"2.8\"/></svg>\n      </button>\n      <button id=\"comment\" title=\"Comment\" aria-label=\"Comment\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>\n      </button>\n      <button id=\"concept\" title=\"Создать иллюстрацию\" aria-label=\"Создать иллюстрацию\" hidden>\n        <svg class=\"create\" viewBox=\"0 0 24 24\"><path d=\"M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M16 6h6m-3-3v6M3 18l5-5 4 4 4-5 5 5\"/><circle cx=\"9\" cy=\"8\" r=\"1.6\"/></svg>\n        <svg class=\"again\" viewBox=\"0 0 24 24\" hidden><path d=\"M3 11a9 9 0 0 1 15-6l3 3M21 3v5h-5M21 13a9 9 0 0 1-15 6l-3-3m0 5v-5h5\"/></svg>\n      </button>\n    </div>\n    <section class=\"note\" role=\"dialog\" aria-label=\"Comment\" hidden>\n      <header><svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>Comment</header>\n      <textarea dir=\"auto\" maxlength=\"8000\" placeholder=\"Write a note…\" aria-label=\"Comment text\"></textarea>\n      <div class=\"error\" role=\"alert\" hidden></div>\n      <footer><div class=\"dels\"><button id=\"delete\">Delete Note</button><button id=\"delete-comment\">Delete Comment</button></div><div class=\"actions\"><button id=\"cancel\">Cancel</button><button id=\"save\" title=\"Save (Ctrl + Enter)\">Save</button></div></footer>\n    </section>\n    <output role=\"status\" hidden></output>`;\n  document.documentElement.append(host);\n  const $ = s=>shadow.querySelector(s);\n  const tools=$('.tools'), editor=$('.note'), text=$('textarea'), tip=$('output'), error=$('.error');\n  let layoutFrame=0, extraSpace;\n  function hide() {\n    clearTimeout(tipTimer);\n    clearTimeout(selectionTimer);\n    operation = null;\n    if (extraSpace) queueMicrotask(()=>{\n      if (!operation) {extraSpace?.remove();extraSpace=null;}\n    });\n    if (!editor.hidden) text.blur();\n    editor.hidden = true;\n    text.value='';\n    host.style.setProperty('display','none','important');\n    if (refreshPending) queueMicrotask(flushRefresh);\n  }\n  function message(value) {\n    if (!editor.hidden) {error.textContent=value;error.hidden=false;return;}\n    hide();\n    tools.hidden = true;\n    tip.hidden = false;\n    tip.textContent = value;\n    host.style.setProperty('display','contents','important');\n    tipTimer = setTimeout(hide, 4000);\n  }\n  // Use the last visual line, including all bidi fragments on that line.\n  // A cloned live Range survives WebView clearing its selection on a button tap.\n  function lastLine(range) {\n    const boxes=Array.from(range.getClientRects()).filter(r=>r.width>.3 && r.height>0);\n    if (!boxes.length) return null;\n    const bottom=boxes.reduce((b,r)=>Math.max(b,r.bottom),-Infinity);\n    const row=boxes.filter(r=>bottom-r.bottom<Math.min(8,r.height*.4));\n    const left=row.reduce((x,r)=>Math.min(x,r.left),Infinity);\n    const right=row.reduce((x,r)=>Math.max(x,r.right),-Infinity);\n    return {bottom,x:(left+right)/2};\n  }\n  function makeRoom(delta) {\n    const root=document.scrollingElement;\n    if (!root || delta<=0) return;\n    const remaining=root.scrollHeight-root.clientHeight-root.scrollTop;\n    if (remaining<delta) {\n      // The very last paragraph may need temporary space beyond the page.\n      if (!extraSpace) {\n        extraSpace=document.createElement('div');\n        extraSpace.setAttribute('aria-hidden','true');\n        extraSpace.style.cssText='all:initial!important;position:absolute!important;left:0!important;width:1px!important;pointer-events:none!important;';\n        document.documentElement.append(extraSpace);\n      }\n      extraSpace.style.setProperty('top',Math.ceil(root.scrollTop+root.clientHeight+delta)+'px','important');\n      extraSpace.style.setProperty('height','1px','important');\n    }\n    window.scrollBy({top:Math.ceil(delta),behavior:'instant'});\n  }\n  function place(allowScroll=false) {\n    if (!operation) return;\n    const vp = window.visualViewport;\n    const width = vp?.width || document.documentElement.clientWidth;\n    const height = vp?.height || innerHeight;\n    const margin = 8;\n    host.style.setProperty('--vw',Math.max(1,width-margin*2)+'px');\n    host.style.setProperty('--vh',Math.max(1,height-margin*2)+'px');\n    const {width:w,height:h}=host.getBoundingClientRect();\n    const x=vp?.offsetLeft||0, y=vp?.offsetTop||0;\n    let left=x+(width-w)/2, top=y+Math.max(margin,(height-h)/2);\n    if (editor.hidden) {\n      let line=lastLine(operation.range);\n      if (!line) return hide();\n      // Leave the system handles free and keep clear of Obsidian's floating bar.\n      const gap=operation.onlyErase?10:30;\n      const inset=height>=340?70:margin;\n      const need=line.bottom+gap+h+inset+margin-(y+height);\n      if (allowScroll && need>0 && line.bottom<=y+height+48) {\n        makeRoom(need);\n        line=lastLine(operation.range)||line;\n      }\n      left=Math.max(x+margin,Math.min(line.x-w/2,x+width-w-margin));\n      top=line.bottom+gap;\n      if (line.bottom<=y || top>=y+height) {\n        host.style.setProperty('visibility','hidden','important');\n        return;\n      }\n    }\n    host.style.setProperty('left',left+'px','important');\n    host.style.setProperty('top',top+'px','important');\n    host.style.setProperty('visibility','visible','important');\n  }\n    // Shared by the mobile frame and the isolated desktop preload.\n  const conceptButton=$('#concept');\n  let conceptEnabled=false, conceptPending=false, conceptSend;\n  const conceptSelector='div,article,section,aside,p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,dt,dd,figcaption,figure,main,header,footer,address,details';\n  const ownImage=block=>block?.querySelector(':scope > img[data-vhb-concept=\"1\"][data-vhb-key]');\n  function conceptAnchor(index,offset) {\n    return index.nodes.find(n=>n.offset+n.n.length>offset)?.n.parentElement.closest(conceptSelector);\n  }\n  function conceptScope(image) {\n    let block=image.parentElement;\n    const depth=Number(image.dataset.vhbUp || 0);\n    if(!Number.isInteger(depth) || depth<0 || depth>100) return null;\n    for(let i=0;i<depth;i++) block=block?.parentElement;\n    return block;\n  }\n  function conceptImage(block,anchor,from,to) {\n    const local=ownImage(anchor);\n    if (local || anchor===block) return local;\n    const legacy=ownImage(block);\n    return legacy && !legacy.dataset.vhbUp && Number(legacy.dataset.vhbFrom)===from &&\n      Number(legacy.dataset.vhbTo)===to ? legacy : null;\n  }\n  function conceptBlock(op,index) {\n    if (!op || op.onlyErase || !op.source || !Number.isInteger(op.start)) return null;\n    const first=index.nodes.find(n=>n.offset+n.n.length>op.start)?.n;\n    const last=index.nodes.find(n=>n.offset+n.n.length>=op.end)?.n;\n    if (!first || !last || !op.range.intersectsNode(first) || !op.range.intersectsNode(last)) return null;\n    let block=first.parentElement.closest(conceptSelector);\n    while(block && !block.contains(last)) block=block.parentElement?.closest(conceptSelector);\n    return block;\n  }\n  function conceptControls(op) {\n    conceptButton.hidden=!conceptEnabled || !op || !!op.onlyErase || !op.source;\n    if (conceptButton.hidden) return;\n    const index=indexText();\n    op.block=conceptBlock(op,index);\n    op.anchor=conceptAnchor(index,op.start);\n    const offset=index.nodes.find(({n})=>op.block?.contains(n))?.offset;\n    const again=!!op.block && !!conceptImage(op.block,op.anchor,op.start-offset,op.end-offset);\n    conceptButton.disabled=conceptPending;\n    conceptButton.querySelector('.create').toggleAttribute('hidden',again);\n    conceptButton.querySelector('.again').toggleAttribute('hidden',!again);\n    conceptButton.setAttribute('aria-label',conceptButton.title=again?'Создать заново':'Создать иллюстрацию');\n    conceptButton.classList.toggle('repeat',again);\n  }\n  function conceptStatus(enabled) {\n    conceptEnabled=enabled===true;\n    conceptControls(operation);\n    if (operation && editor.hidden) place();\n  }\n  if (ipc.conceptStatus) {\n    ipc.conceptStatus(conceptStatus);\n    conceptSend=spec=>ipc.invoke(channel,'concept',spec);\n  } else {\n    let token, counter=0;\n    const pending=new Map();\n    ipc.on('vhb:concept-availability',(_,enabled,session,canQuote)=>{\n      token=session;\n      conceptStatus(enabled);\n      quoteSend=canQuote===true ? text=>ipc.sendToHost('vhb:concept','quote',token,++counter,text) : null;\n      quoteControls(operation);\n      if (operation && editor.hidden) place();\n    });\n    ipc.on('vhb:concept-result',(_,session,id,result)=>{\n      if (session===token) {pending.get(id)?.(result);pending.delete(id);}\n    });\n    conceptSend=spec=>new Promise(resolve=>{\n      const id=++counter;\n      pending.set(id,resolve);\n      ipc.sendToHost('vhb:concept','render',token,id,spec);\n    });\n    ipc.sendToHost('vhb:concept','ready');\n  }\n  function conceptPath(block) {\n    const path=[];\n    for(let el=block;el!==document.body;el=el.parentElement){\n      if (!el?.parentElement || path.length>=100) throw Error('Outside page');\n      let idx=0;\n      for(let prev=el.previousElementSibling;prev;prev=prev.previousElementSibling)\n        if(prev.localName===el.localName) idx++;\n      path.unshift([el.localName,idx,el.id,el.getAttribute('data-qap')||'']);\n    }\n    return path;\n  }\n  async function conceptAction(op,clicked) {\n    if (!conceptEnabled || conceptPending) return;\n    const index=indexText();\n    const block=clicked ? conceptScope(clicked) : conceptBlock(op,index);\n    if (!block || (!clicked && (op.source!==index.text || block!==op.block)))\n      return message('Выделите текст внутри одного блока.');\n    const nodes=index.nodes.filter(({n})=>block.contains(n));\n    if (!nodes.length && !clicked) return;\n    const context=nodes.map(({n})=>n.data).join('');\n    const from=clicked ? Number(clicked.dataset.vhbFrom) : op.start-nodes[0].offset;\n    const to=clicked ? Number(clicked.dataset.vhbTo) : op.end-nodes[0].offset;\n    const first=conceptAnchor(index,(nodes[0]?.offset??0)+from);\n    const anchor=first && block.contains(first) ? first : block;\n    if (!clicked && anchor!==op.anchor) return message('Выделите текст заново.');\n    const image=clicked || conceptImage(block,anchor,from,to);\n    if (image && ownImage(image.parentElement)!==image) return;\n    const selection=context.slice(from,to);\n    if ((!clicked && !selection.trim()) || selection.length>16000 || (!clicked && selection!==op.source.slice(op.start,op.end)))\n      return message('Выберите фрагмент длиной до 16 000 символов.');\n    conceptPending=true;\n    conceptButton.disabled=true;\n    try {\n      const spec={text:selection,from,context,path:conceptPath(block),image:image?.dataset.vhbKey||'',preview:!!clicked};\n      const result=await conceptSend(spec);\n      if (!result || !block.isConnected || !block.contains(anchor) ||\n          (image && ownImage(image.parentElement)!==image)) return;\n      if (result.removed) image?.remove();\n      else {\n        let scope=anchor;\n        for(let i=0;i<result.up;i++) scope=scope?.parentElement;\n        if (scope!==block || (ownImage(anchor) && ownImage(anchor)!==image)) throw Error('Stale anchor');\n        const img=document.createElement('img');\n        if (result.up) img.dataset.vhbUp=String(result.up);\n        img.dataset.vhbConcept='1';\n        img.dataset.vhbKey=result.key;\n        img.dataset.vhbFrom=String(from);\n        img.dataset.vhbTo=String(to);\n        img.alt='';\n        img.width=img.height=result.size;\n        img.setAttribute('style',result.style);\n        img.src=result.src;\n        image?.remove();\n        anchor.prepend(img);\n      }\n      scheduleInk();\n    } catch {message('Не удалось обновить картинку. Перезагрузите страницу.');}\n    finally {\n      conceptPending=false;\n      conceptControls(operation);\n      if (operation && editor.hidden) place();\n    }\n  }\n  window.addEventListener('click',e=>{\n    if (!conceptEnabled || !e.isTrusted || !(e.target instanceof Element)) return;\n    const img=e.target.closest('img[data-vhb-concept=\"1\"][data-vhb-key]');\n    if (!img) return;\n    e.preventDefault();\n    e.stopImmediatePropagation();\n    if (!dirty()) hide();\n    void conceptAction(null,img);\n  },true);\n\n  function show(range, event, action) {\n    hide();\n    operation = {...action,range:range.cloneRange()};\n    const {visual,onlyErase,comment}=action;\n    $('#erase').hidden=!visual;\n    $('#yellow').hidden=onlyErase || !!(visual && !visual.kind);\n    $('#strike').hidden=onlyErase || visual?.kind==='strike';\n    $('#comment').hidden=!!onlyErase;\n    conceptControls(operation);\n    $('#comment').title=comment ? 'Open comment' : 'Add comment';\n    $('#comment').setAttribute('aria-label',$('#comment').title);\n    tip.hidden=true;\n    tools.hidden=false;\n    host.style.setProperty('display','block','important');\n    place(!action.comment || !event || !getSelection()?.isCollapsed);\n  }\n  function openComment() {\n    tools.hidden=true;\n    editor.hidden=false;\n    editor.scrollTop=0;\n    error.hidden=true;\n    text.value=operation.comment?.note || '';\n    const m=operation.comment;\n    $('#delete').hidden=!m || m.kind==='comment';\n    $('#delete-comment').hidden=!m?.note;\n    $('.dels').hidden=$('#delete').hidden && $('#delete-comment').hidden;\n    $('#save').disabled=!text.value.trim();\n    place();\n    getSelection()?.removeAllRanges();\n    text.focus({preventScroll:true});\n    text.setSelectionRange(text.value.length,text.value.length);\n  }\n  // UTF-16 offsets match native Range offsets. Short quotes on both sides\n  // resynchronise after preceding text changes and disambiguate repetitions.\n  function indexText() {\n    const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);\n    const nodes = [];\n    let text = '';\n    for (let n=walker.nextNode();n;n=walker.nextNode()) {\n      if (!n.length || n.parentElement?.closest(excluded)) continue;\n      nodes.push({n,offset:text.length});\n      text += n.data;\n    }\n    return {nodes,text};\n  }\n  function locate(mark,text) {\n    const {quote,start,prefix,suffix} = mark;\n    if (!quote) return -1;\n    if (text.startsWith(quote,start) && text.slice(Math.max(0,start-prefix.length),start)===prefix &&\n        text.slice(start+quote.length,start+quote.length+suffix.length)===suffix) return start;\n    let best=-1, score=-1, tied=false;\n    for (let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+1)) {\n      let left=0,right=0;\n      while (left<prefix.length && text[at-left-1]===prefix[prefix.length-left-1]) left++;\n      while (right<suffix.length && text[at+quote.length+right]===suffix[right]) right++;\n      if (left+right>score) {best=at;score=left+right;tied=false;}\n      else if (left+right===score) tied=true;\n    }\n    return tied ? -1 : best;\n  }\n\n  // Each line is drawn from live text rectangles. No markup or coordinates\n  // are saved in the lesson. The same id gives the same ink on every redraw.\n  const ink=document.createElement('div');\n  ink.setAttribute('data-vhb-ink','');\n  ink.setAttribute('aria-hidden','true');\n  ink.style.cssText='all:initial!important;position:fixed!important;inset:0!important;display:block!important;'+\n    'pointer-events:none!important;z-index:2147483645!important;overflow:hidden!important;contain:strict!important';\n  const surface=ink.attachShadow({mode:'closed'});\n  const ns='http://www.w3.org/2000/svg';\n  const sheet=document.createElementNS(ns,'svg');\n  sheet.setAttribute('width','100%');\n  sheet.setAttribute('height','100%');\n  sheet.style.cssText='display:block;pointer-events:none';\n  surface.append(sheet);\n  document.documentElement.append(ink);\n  let frame=0, inkMarks=[];\n  function scheduleInk() {\n    if (!frame && inkMarks.length) frame=requestAnimationFrame(drawInk);\n  }\n  function lineBoxes(parts) {\n    const boxes=[];\n    for (const piece of parts) {\n      if (!piece.startContainer.isConnected) continue;\n      for (const r of piece.getClientRects()) {\n        if (r.width<.3 || !r.height || r.bottom<=0 || r.top>=innerHeight || r.right<=0 || r.left>=innerWidth) continue;\n        const mid=r.top+r.height/2;\n        const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;\n        const above=document.elementFromPoint(x,Math.min(innerHeight-1,Math.max(0,mid)));\n        const parent=piece.startContainer.parentElement;\n        if (above && parent && !above.contains(parent) && !parent.contains(above)) continue;\n        boxes.push({x:r.left,end:r.right,y:mid,h:r.height});\n      }\n    }\n    // Visual order may be opposite to DOM order in bilingual paragraphs.\n    boxes.sort((a,b)=>a.y-b.y);\n    const rows=[];\n    for (const box of boxes) {\n      const row=rows[rows.length-1];\n      if (row && Math.abs(row[0].y-box.y)<Math.min(row[0].h,box.h)*.42) row.push(box);\n      else rows.push([box]);\n    }\n    const lines=[];\n    for (const row of rows) {\n      let last;\n      for (const box of row.sort((a,b)=>a.x-b.x)) {\n        if (last && box.x-last.end<Math.max(3,box.h*.3)) {\n          last.end=Math.max(last.end,box.end);\n          if (box.h>last.h) {last.h=box.h;last.y=box.y;}\n        } else {\n          last=box;\n          lines.push(box);\n        }\n      }\n    }\n    return lines;\n  }\n  function stroke({x,end,y,h}, id) {\n    let seed=parseInt(id.slice(0,8),16);\n    const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)-.5;\n    const weight=Math.min(5.6,Math.max(2.05,h*.135));\n    const length=end-x+2, count=Math.max(3,Math.ceil(length/9));\n    const upper=[], lower=[];\n    const phase=6*rnd(), tilt=rnd()*Math.min(.19*h,length*.05);\n    for (let i=0;i<=count;i++) {\n      const t=i/count;\n      const px=x-1+t*length;\n      const py=y+tilt*(t-.5)+weight*(.23*Math.sin(t*length/24+phase)+.28*rnd());\n      const radius=weight*(.53+.22*rnd()) * (i===0 || i===count ? .48 : 1);\n      upper.push(px.toFixed(1)+' '+(py-radius).toFixed(1));\n      lower.push(px.toFixed(1)+' '+(py+radius).toFixed(1));\n    }\n    return 'M'+upper.concat(lower.reverse()).join('L')+'Z';\n  }\n  function badge(box, color) {\n    const cx=Math.min(innerWidth-7,box.end+5), cy=Math.max(7,box.y-box.h*.32);\n    const g=document.createElementNS(ns,'g');\n    const c=document.createElementNS(ns,'circle');\n    c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r','4.5');\n    c.setAttribute('fill',color);c.setAttribute('stroke','#17191d');c.setAttribute('stroke-width','1.2');\n    const l=document.createElementNS(ns,'path');\n    l.setAttribute('d','M'+(cx-2)+' '+cy+'h4');\n    l.setAttribute('stroke','#17191d');l.setAttribute('stroke-width','1.2');l.setAttribute('stroke-linecap','round');\n    g.append(c,l);\n    return g;\n  }\n  function drawInk() {\n    frame=0;\n    const lines=document.createDocumentFragment();\n    for (const {mark,parts} of inkMarks) {\n      const boxes=lineBoxes(parts);\n      for (const box of boxes) {\n        const path=document.createElementNS(ns,mark.kind?'path':'rect');\n        if (!mark.kind && !native) {\n          // Older WebViews have no Custom Highlight API. Paint translucent\n          // rectangles over text, without splitting nodes or breaking anchors.\n          path.setAttribute('x',box.x);\n          path.setAttribute('y',box.y-box.h/2);\n          path.setAttribute('width',box.end-box.x);\n          path.setAttribute('height',box.h);\n          path.setAttribute('rx','2');\n          path.setAttribute('fill','#f2c94c');\n          path.setAttribute('fill-opacity','.18');\n          const bar=document.createElementNS(ns,'line');\n          const by=box.y+box.h/2;\n          bar.setAttribute('x1',box.x);\n          bar.setAttribute('x2',box.end);\n          bar.setAttribute('y1',by);\n          bar.setAttribute('y2',by);\n          bar.setAttribute('stroke','#f2c94c');\n          bar.setAttribute('stroke-width','2');\n          bar.setAttribute('stroke-linecap','round');\n          lines.append(path,bar);\n        } else if (mark.kind==='comment') {\n          path.setAttribute('d','M'+box.x+' '+(box.y+box.h*.47)+'H'+box.end);\n          path.setAttribute('stroke','#368ee5');\n          path.setAttribute('stroke-width','2.1');\n          path.setAttribute('stroke-dasharray','2 4');\n          path.setAttribute('stroke-linecap','round');\n          path.setAttribute('fill','none');\n          lines.append(path);\n        } else if (mark.kind==='strike') {\n          path.setAttribute('d',stroke(box,mark.id));\n          path.setAttribute('fill','#000');\n          // A hairline rim separates real black ink from a dark background.\n          path.setAttribute('stroke','rgba(255,255,246,.66)');\n          path.setAttribute('stroke-width','1.45');\n          path.setAttribute('stroke-linejoin','round');\n          path.setAttribute('paint-order','stroke fill');\n          lines.append(path);\n        }\n      }\n      if (mark.note && mark.kind!=='comment' && boxes.length) {\n        lines.append(badge(boxes[0],mark.kind==='strike'?'#368ee5':'#f2c94c'));\n      }\n    }\n    sheet.replaceChildren(lines);\n  }\n  function paint() {\n    painted=[];\n    const groups=new Map();\n    if (native) for (const name of [key,strikeKey,noteKey]) groups.set(name,new Highlight());\n    if (marks.length) {\n      const {nodes,text}=indexText();\n      for (const mark of marks) {\n        const start=locate(mark,text);\n        if (start<0) continue;\n        const end=start+mark.quote.length;\n        const first=nodes.findIndex(({n,offset})=>offset+n.length>start);\n        const last=nodes.findIndex(({n,offset})=>offset+n.length>=end);\n        if (first<0 || last<0) continue;\n        const range=document.createRange();\n        range.setStart(nodes[first].n,start-nodes[first].offset);\n        range.setEnd(nodes[last].n,end-nodes[last].offset);\n        const parts=[];\n        if (mark.kind || mark.note || !native) {\n          for (let i=first;i<=last;i++) {\n            const {n,offset}=nodes[i];\n            const r=document.createRange();\n            r.setStart(n,Math.max(0,start-offset));\n            r.setEnd(n,Math.min(n.length,end-offset));\n            parts.push(r);\n          }\n        }\n        if (native) groups.get(mark.kind==='comment'?noteKey:mark.kind==='strike'?strikeKey:key).add(range);\n        painted.push({mark,range,start,end,parts});\n      }\n    }\n    for (const [name,group] of groups) {\n      if (group.size) CSS.highlights.set(name,group);\n      else CSS.highlights.delete(name);\n    }\n    inkMarks=painted.filter(item=>item.parts.length);\n    if (!native) inkMarks.sort((a,b)=>Number(!!a.mark.kind)-Number(!!b.mark.kind));\n    if (inkMarks.length) scheduleInk();\n    else sheet.replaceChildren();\n  }\n  // Never replace the snapshot under a draft or a pending save. One reload\n  // after dismissal picks up all changes received from other views meanwhile.\n  function flushRefresh() {\n    if (refreshPending && !operation && !saving) refresh();\n  }\n  async function refresh() {\n    refreshPending=!!(operation || saving);\n    if (refreshPending) return false;\n    return sync();\n  }\n  async function sync(next) {\n    if (saving) return false;\n    saving=true;\n    try {\n      const result=await ipc.invoke(channel,next ? 'save':'load',next);\n      if (!result?.ok || !Array.isArray(result.marks)) throw Error('Storage unavailable');\n      marks=result.marks;\n      ready=true;\n      paint();\n      return true;\n    } catch {\n      message(next?'Failed to save annotation. Please try again.':'Failed to load annotations.');\n      return false;\n    } finally {\n      saving=false;\n      flushRefresh();\n    }\n  }\n  function uuid() {\n    // Sandboxed or non-HTTPS srcdoc frames may lack crypto.randomUUID().\n    const bytes=crypto.getRandomValues(new Uint8Array(16));\n    bytes[6]=(bytes[6] & 15) | 64;\n    bytes[8]=(bytes[8] & 63) | 128;\n    return Array.from(bytes,(b,i)=>([4,6,8,10].includes(i)?'-':'')+b.toString(16).padStart(2,'0')).join('');\n  }\n  function anchor(source,start,end) {\n    return {id:uuid(),start,quote:source.slice(start,end),\n      prefix:source.slice(Math.max(0,start-48),start),suffix:source.slice(end,end+48)};\n  }\n  function selected(event) {\n    if (!ready || saving || !editor.hidden || document.activeElement?.matches('textarea,input,[contenteditable=\"true\"]')) return;\n    const s=getSelection();\n    if (!s || s.isCollapsed || !s.rangeCount || !s.toString().trim()) return;\n    const range=s.getRangeAt(0);\n    const {nodes,text:source}=indexText();\n    let start,end;\n    for (const {n,offset} of nodes) {\n      if (!range.intersectsNode(n)) continue;\n      const lo=n===range.startContainer ? range.startOffset : 0;\n      const hi=n===range.endContainer ? range.endOffset : n.length;\n      if (hi<=lo) continue;\n      if (start===undefined) start=offset+lo;\n      end=offset+hi;\n    }\n    if (start===undefined) return;\n    while (start<end && /\\s/.test(source[start])) start++;\n    while (end>start && /\\s/.test(source[end-1])) end--;\n    if (end<=start) return;\n    if (end-start>65536) return message('Select a shorter text fragment.');\n    const inside=painted.filter(p=>p.start<=start && p.end>=end);\n    const visual=inside.find(p=>p.mark.kind!=='comment')?.mark;\n    const comment=inside.find(p=>p.mark.kind==='comment')?.mark;\n    show(range,event,{source,start,end,visual,comment});\n  }\n  // Preserve neighbouring text and independent comments when changing only\n  // a portion of a highlight. New ids keep edits compatible with stale tabs.\n  function visualEdit(op,tool) {\n    if (op.onlyErase) return marks.filter(m=>m.id!==op.visual.id);\n    const {source,start,end}=op;\n    const kept=[], replaced=new Set();\n    for (const p of painted) {\n      if (p.mark.kind==='comment' || p.end<=start || p.start>=end) continue;\n      replaced.add(p.mark.id);\n      for (const [a,b] of [[p.start,start],[end,p.end]]) {\n        if (a>=b || !source.slice(a,b).trim()) continue;\n        const fragment=anchor(source,a,b);\n        if (p.mark.kind) fragment.kind=p.mark.kind;\n        kept.push(fragment);\n      }\n    }\n    if (tool!=='erase') {\n      const addition=anchor(source,start,end);\n      if (tool==='strike') addition.kind='strike';\n      kept.push(addition);\n    }\n    return marks.filter(m=>!replaced.has(m.id)).concat(kept);\n  }\n  async function act(tool) {\n    const op=operation;\n    if (!op || saving) return;\n    if (tool==='cancel') {hide();return;}\n    if (tool==='concept') {await conceptAction(op);return;}\n    if (tool==='comment') {openComment();return;}\n    if (tool==='save' || tool==='delete' || tool==='delete-comment') {\n      const note=text.value.trim();\n      if (tool==='save' && !note) return;\n      if ((tool==='delete' || tool==='delete-comment') && !op.comment) return;\n      const next=marks.filter(m=>m.id!==op.comment?.id);\n      if (tool==='save') {\n        if (op.comment) {\n          const updated={id:uuid(),start:op.comment.start,quote:op.comment.quote,\n            prefix:op.comment.prefix,suffix:op.comment.suffix,note};\n          if (op.comment.kind) updated.kind=op.comment.kind;\n          next.push(updated);\n        } else {\n          const base=anchor(op.source,op.start,op.end);\n          next.push({...base,kind:'comment',note});\n        }\n      } else if (tool==='delete-comment' && op.comment.kind!=='comment') {\n        const stripped={id:uuid(),start:op.comment.start,quote:op.comment.quote,\n          prefix:op.comment.prefix,suffix:op.comment.suffix};\n        if (op.comment.kind) stripped.kind=op.comment.kind;\n        next.push(stripped);\n      }\n      text.readOnly=true;\n      const ok=await sync(next);\n      text.readOnly=false;\n      if (ok && operation===op) hide();\n      return;\n    }\n    if (!['erase','yellow','strike'].includes(tool) || tool==='erase' && !op.visual) return;\n    const next=visualEdit(op,tool);\n    const created=(tool==='yellow'||tool==='strike')?next.at(-1):null;\n    hide();\n    getSelection()?.removeAllRanges();\n    const ok=await sync(next);\n    if (ok && created) {\n      const entry=painted.find(p=>p.mark.id===created.id);\n      if (entry) {show(entry.range,null,{comment:entry.mark,visual:entry.mark});openComment();}\n    }\n  }\n  // Save only from trusted user actions, and keep comment text in the\n  // editor's value inside the closed shadow root, never as lesson HTML.\n  for (const type of ['pointerdown','mousedown','pointerup','mouseup','touchstart','touchend','dblclick','keyup','input','paste','copy','cut']) {\n    shadow.addEventListener(type,e=>{\n      e.stopPropagation();\n      if (type==='mousedown' && e.target.closest('button')) e.preventDefault();\n    });\n  }\n  shadow.addEventListener('click',e=>{\n    e.stopPropagation();\n    const b=e.target.closest('button');\n    if (b && e.isTrusted && !b.hidden && !b.disabled) {e.preventDefault();act(b.id);}\n  });\n  text.addEventListener('input',()=>{$('#save').disabled=!text.value.trim();});\n  shadow.addEventListener('keydown',e=>{\n    e.stopPropagation();\n    if (!e.isTrusted || saving) return;\n    if (e.key==='Escape') {e.preventDefault();hide();}\n    else if ((e.ctrlKey || e.metaKey) && e.key==='Enter' && !e.isComposing && !editor.hidden) {\n      e.preventDefault();act('save');\n    }\n  });\n  function dirty() {return !editor.hidden && text.value!==(operation?.comment?.note || '');}\n  window.addEventListener('pointerdown',e=>{\n    if (!e.isTrusted) return;\n    clearTimeout(selectionTimer);\n    if (e.target!==host && !dirty() && !saving) hide();\n  },true);\n  // Android changes the selection as its handles move, often without\n  // mouseup. Keep the last nonempty snapshot until the next outside tap:\n  // WebView may collapse the native selection before the toolbar click.\n  function queueSelection(e) {\n    if (!e.isTrusted || !editor.hidden || e.target.closest?.(excluded)) return;\n    clearTimeout(selectionTimer);\n    selectionTimer=setTimeout(selected,85);\n  }\n  document.addEventListener('selectionchange',queueSelection);\n  window.addEventListener('touchend',queueSelection,{capture:true,passive:true});\n  // Some WebViews deliver an ordinary tap for a stationary long press.\n  // Wait for release so native selection, its handles and scrolling win.\n  let hold;\n  const watch={capture:true,passive:true};\n  window.addEventListener('touchstart',e=>{\n    hold=null;\n    if (!e.isTrusted || !(e.target instanceof Element) || e.touches.length!==1 || !ready || saving || !editor.hidden ||\n        !getSelection()?.isCollapsed || e.target.closest?.(interactive) ||\n        getComputedStyle(e.target).userSelect==='none') return;\n    const {clientX:x,clientY:y}=e.touches[0];\n    hold={x,y,at:e.timeStamp};\n  },watch);\n  window.addEventListener('touchmove',e=>{\n    if (hold && (e.touches.length!==1 ||\n        Math.hypot(e.touches[0].clientX-hold.x,e.touches[0].clientY-hold.y)>10)) hold=null;\n  },watch);\n  for (const type of ['touchcancel','contextmenu','scroll']) {\n    window.addEventListener(type,()=>{hold=null;},watch);\n  }\n  window.addEventListener('touchend',e=>{\n    const press=hold;\n    hold=null;\n    const s=getSelection();\n    if (!press || !e.isTrusted || e.defaultPrevented || e.timeStamp-press.at<550 ||\n        !s?.isCollapsed || operation || !Intl.Segmenter) return;\n    const {x,y}=press;\n    const r=document.caretRangeFromPoint?.(x,y);\n    const n=r?.startContainer;\n    if (n?.nodeType!==Node.TEXT_NODE || !e.target.contains(n)) return;\n    const words=new Intl.Segmenter(undefined,{granularity:'word'}).segment(n.data);\n    let word=words.containing?.(r.startOffset);\n    if (!word?.isWordLike) word=words.containing?.(r.startOffset-1);\n    if (!word?.isWordLike) return;\n    r.setStart(n,word.index);\n    r.setEnd(n,word.index+word.segment.length);\n    if (!Array.from(r.getClientRects()).some(b=>x>=b.left && x<=b.right && y>=b.top && y<=b.bottom)) return;\n    if (e.cancelable) e.preventDefault();\n    s.removeAllRanges();\n    s.addRange(r);\n    selected();\n  },{capture:true,passive:false});\n  window.addEventListener('mouseup',e=>{\n    if (e.isTrusted && e.button===0 && !e.target.closest?.(excluded)) {\n      clearTimeout(selectionTimer);\n      selected(e);\n    }\n  },true);\n  window.addEventListener('click',e=>{\n    if (!e.isTrusted || saving || e.button!==0 || !editor.hidden || !getSelection()?.isCollapsed ||\n        e.detail!==1 || e.altKey || e.target.closest?.(interactive)) return;\n    const hits=painted.filter(p=>Array.from(p.range.getClientRects()).some(r=>\n      e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom));\n    const annotated=hits.find(p=>p.mark.kind==='comment' || p.mark.note);\n    if (annotated) {\n      e.stopImmediatePropagation();\n      show(annotated.range,e,{comment:annotated.mark,visual:annotated.mark});\n      openComment();\n      return;\n    }\n    if (e.target.closest?.('[lang|=\"he\"]') && document.getElementById('qa-he-dictionary')) return;\n    if (hits.length) {\n      e.stopImmediatePropagation();\n      show(hits[0].range,e,{comment:hits[0].mark,visual:hits[0].mark,onlyErase:true});\n      openComment();\n    }\n  },true);\n  window.addEventListener('keydown',e=>{if (e.isTrusted && !saving && e.target!==host && e.key==='Escape') hide();},true);\n  window.addEventListener('keyup',e=>{if (e.isTrusted && e.target!==host && (e.shiftKey || e.key==='Shift')) selected();},true);\n  function follow() {\n    scheduleInk();\n    if (operation && editor.hidden && !layoutFrame)\n      layoutFrame=requestAnimationFrame(()=>{layoutFrame=0;place()});\n  }\n  window.addEventListener('scroll',follow,true);\n  function reflow() {place(true);scheduleInk();}\n  window.addEventListener('resize',reflow);\n  window.visualViewport?.addEventListener('resize',reflow);\n  window.visualViewport?.addEventListener('scroll',follow);\n  if (window.ResizeObserver) new ResizeObserver(follow).observe(document.body);\n  document.fonts?.addEventListener('loadingdone',follow);\n  document.addEventListener('load',scheduleInk,true);\n  new MutationObserver(changes=>{\n    if (!marks.length || !ready || saving) return;\n    scheduleInk();\n    if (!changes.some(r=>r.type!=='attributes')) return;\n    clearTimeout(repaintTimer);\n    repaintTimer=setTimeout(paint,160);\n  }).observe(document.body,{subtree:true,childList:true,characterData:true,\n    attributes:true,attributeFilter:['class','style','hidden','open','dir']});\n  new MutationObserver(scheduleInk).observe(document.documentElement,{attributes:true});\n  window.addEventListener('pageshow',e=>{if(e.persisted) refresh();});\n  document.addEventListener('visibilitychange',()=>{if(!document.hidden) refresh();});\n  refresh();\n  return refresh;\n},JSON.parse(decodeURIComponent(document.currentScript.dataset.options)));\n</script>";
const frameHash = "8wLnlQwXxAu7mlW8hlhPBDIHa7ynkZ/2DNPJEvn0CPo=";

const embeddedModules = Object.freeze({"annotations-v2.cjs":"'use strict';\n\n// The top-level viewer session adds a private, document-scoped annotation store\n// to the existing browser and native image drag handlers.\nconst { session, webContents } = require('electron');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst crypto = require('node:crypto');\nconst browser = require('./png-drag.cjs');\nconst channel = 'vhb:highlights';\nconst partitions = new Map();\nconst directory = path.join(__dirname, 'highlights');\nconst limit = 4 * 1024 * 1024;\n\nfunction documentKey(href, origin) {\n  const u = new URL(href);\n  if (u.origin !== origin || u.username || u.password) throw Error('Wrong origin');\n  const name = decodeURIComponent(u.pathname).normalize('NFC');\n  if (name.endsWith('/')) return name + 'index.html';\n  if (!/\\.html?$/i.test(name)) throw Error('Not an HTML page');\n  return name;\n}\n\nfunction validate(items) {\n  if (!Array.isArray(items) || items.length > 5000) throw Error('Invalid annotations');\n  const ids = new Set();\n  return items.map(({id, start, quote, prefix, suffix, kind, note}) => {\n    if (typeof id !== 'string' || !/^[\\da-f-]{36}$/i.test(id) || ids.has(id) ||\n        !Number.isSafeInteger(start) || start < 0 || typeof quote !== 'string' ||\n        !quote.trim() || quote.length > 65536 || typeof prefix !== 'string' ||\n        prefix.length > 64 || typeof suffix !== 'string' || suffix.length > 64) {\n      throw Error('Invalid annotation');\n    }\n    ids.add(id);\n    // Old files have no kind. Keep their yellow highlights byte-compatible.\n    const base = {id, start, quote, prefix, suffix};\n    const hasNote = typeof note === 'string' && note.trim() && note.length <= 8000;\n    if (kind === undefined) {\n      if (note === undefined) return base;\n      if (hasNote) return {...base, note};\n      throw Error('Invalid annotation comment');\n    }\n    if (kind === 'strike') {\n      if (note === undefined) return {...base, kind};\n      if (hasNote) return {...base, kind, note};\n      throw Error('Invalid annotation comment');\n    }\n    if (kind === 'comment' && hasNote)\n      return {...base, kind, note};\n    throw Error('Invalid annotation type or comment');\n  });\n}\n\n// Immutable mark IDs. Each installation writes only its own additions and\n// explicit deletions. Absence from a partial Syncthing snapshot is not deletion.\nfunction inkState(key, stem, device, validate) {\n  if (!/^[a-f0-9]{32}$/.test(device)) throw Error('Invalid device');\n  const own = stem+'-'+device+'.json';\n  const legacy = stem+'.json';\n  const accepts = name => name===legacy ||\n    (name.startsWith(stem) && /^-[a-f0-9]{32}\\.json$/.test(name.slice(stem.length)));\n  const rows = new Map(), removed = new Set();\n  let local = [], deleted = new Set();\n  function ingest(name, text) {\n    if (!accepts(name) || text.length>4194304) throw Error('Invalid file');\n    const data = JSON.parse(text);\n    if (data.path!==key || data.version!==(name===legacy?1:2)) throw Error('Unexpected format');\n    const items = validate(data.marks);\n    if (name!==legacy) {\n      if (!Array.isArray(data.removed)) throw Error('Invalid deletions');\n      for (const id of data.removed) {\n        if (typeof id!=='string'||!/^[-a-f0-9]{36}$/i.test(id)) throw Error('Invalid ID');\n        removed.add(id);\n      }\n      if (name===own) { local=items; deleted=new Set(data.removed); }\n    }\n    for (const m of items) {\n      if (rows.has(m.id) && JSON.stringify(rows.get(m.id))!==JSON.stringify(m))\n        throw Error('Conflicting mark ID');\n      rows.set(m.id,m);\n    }\n  }\n  function visible() { return validate([...rows.values()].filter(m=>!removed.has(m.id))); }\n  function edit(seen, payload) {\n    const next=validate(payload), keep=new Set(next.map(m=>m.id));\n    for (const id of seen) if (!keep.has(id)) { deleted.add(id); removed.add(id); }\n    for (const m of next) if (!seen.has(m.id)) {\n      if (rows.has(m.id)||removed.has(m.id)) throw Error('Duplicate ID');\n      rows.set(m.id,m);\n      local.push(m);\n    }\n    visible();\n    return JSON.stringify({version:2,path:key,marks:local.filter(m=>!removed.has(m.id)),removed:[...deleted]});\n  }\n  return {own,accepts,ingest,visible,edit};\n}\n\nfunction read(key, device) {\n  const stem=crypto.createHash('sha256').update(key).digest('hex');\n  const state=inkState(key,stem,device,validate);\n  try {\n    if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid storage folder');\n  } catch (err) {\n    if (err.code==='ENOENT') return state;\n    throw err;\n  }\n  for (const name of fs.readdirSync(directory).filter(state.accepts).sort()) {\n    const file=path.join(directory,name), info=fs.lstatSync(file);\n    if (!info.isFile() || info.nlink!==1 || info.size>limit) throw Error('Invalid file');\n    state.ingest(name,fs.readFileSync(file,'utf8'));\n  }\n  return state;\n}\nfunction save(name, data) {\n  const file=path.join(directory,name);\n  if (Buffer.byteLength(data) > limit) throw Error('Annotations too large');\n  fs.mkdirSync(directory, {recursive:true, mode:0o700});\n  if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid storage folder');\n\n  const temp = file + '.' + crypto.randomUUID() + '.tmp';\n  try {\n    fs.writeFileSync(temp, data, {flag:'wx', mode:0o600, flush:true});\n    fs.renameSync(temp, file);\n  } finally {\n    try { fs.unlinkSync(temp); } catch {}\n  }\n}\n\n// Apply only this tab's changes. A stale tab must not erase marks made elsewhere.\nfunction handle(wc, origin, isClosed, notify, device) {\n  let previous, page;\n  wc.ipc.handle(channel, (event, action, payload) => {\n    try {\n      if (isClosed() || wc.isDestroyed() || !event.senderFrame ||\n          event.senderFrame !== wc.mainFrame) throw Error('Not the guest');\n      const key = documentKey(event.senderFrame.url, origin);\n      const state = read(key,device);\n      let marks = state.visible();\n      if (action === 'save' && previous && page === key) {\n        save(state.own,state.edit(previous,payload));\n        marks = state.visible();\n        try { notify(wc.id, 'marks', JSON.stringify({file:key.slice(1),marks})); } catch {}\n      } else if (action !== 'load') throw Error('Load before saving');\n      page = key;\n      previous = new Set(marks.map(m => m.id));\n      return {ok:true, marks};\n    } catch {\n      // Never replace an unreadable annotation file with an empty list.\n      return {ok:false};\n    }\n  });\n}\n\nfunction start(hostId, root, config, trusted, notify, device) {\n  const base = browser.start(hostId, root, config, trusted, notify);\n  const ses = session.fromPartition(base.partition);\n  const host = webContents.fromId(hostId);\n  let slot = partitions.get(ses);\n  if (!slot) {\n    try {\n      const filePath = path.join(__dirname, 'highlights-preload.cjs');\n      if (!fs.lstatSync(filePath).isFile()) throw Error('Invalid marker module');\n      const id = ses.registerPreloadScript({type:'frame', filePath, matches:[base.origin + '/*']});\n      slot = {id, references:0};\n      partitions.set(ses, slot);\n    } catch (error) {\n      base.dispose();\n      throw error;\n    }\n  }\n  slot.references++;\n  let closed = false;\n  function dispose() {\n    if (closed) return;\n    closed = true;\n    host.removeListener('destroyed', dispose);\n    host.removeListener('did-start-navigation', navigating);\n    if (--slot.references === 0) {\n      ses.unregisterPreloadScript(slot.id);\n      partitions.delete(ses);\n    }\n    base.dispose();\n  }\n  function navigating(_event, _url, inPlace, main) {\n    if (main && !inPlace) dispose();\n  }\n  host.once('destroyed', dispose);\n  host.on('did-start-navigation', navigating);\n  function bind(id) {\n    if (!base.bind(id)) return false;\n    const wc = webContents.fromId(id);\n    handle(wc, base.origin, () => closed, notify, device);\n    if (!trusted) {\n      // On Electron 43 static pages defer isolated preload callbacks until\n      // the first isolated task. Wake the plugin only, leaving page JS off.\n      wc.on('did-finish-load', () => {\n        if (closed || wc.isDestroyed() || !wc.getURL().startsWith(base.origin+'/')) return;\n        wc.executeJavaScriptInIsolatedWorld(1116, [{code:'void 0'}]).catch(()=>{});\n      });\n    }\n    return true;\n  }\n  return {...base, bind, dispose};\n}\n\nmodule.exports = {start, identity:browser.identity};\n","engine.cjs":"'use strict';\n\n// Executed only in Electron's main process. Never exposed to a guest.\nconst { session, webContents } = require('electron');\nconst { createReader } = require('./resources.cjs');\nconst crypto = require('node:crypto');\nconst fs = require('node:fs');\nconst active = new Map();\nconst imageExtension = /\\.(?:svg|a?png|jpe?g|jfif|gif|webp|bmp|avif|ico)$/i;\n\nfunction identity(root) {\n  const real = fs.realpathSync.native(root);\n  const info = fs.statSync(real, { bigint: true });\n  return crypto\n    .createHash('sha256')\n    .update([real, info.dev, info.ino, info.birthtimeNs].join('\\0'))\n    .digest('hex')\n    .slice(0, 32);\n}\n\nfunction policy(trusted) {\n  return [\n    \"default-src 'none'\",\n    \"base-uri 'self'\",\n    \"object-src 'none'\",\n    \"frame-ancestors 'self'\",\n    \"frame-src 'self'\",\n    \"worker-src 'none'\",\n    \"style-src 'self' 'unsafe-inline'\",\n    \"font-src 'self' data:\",\n    \"img-src 'self' data: blob:\",\n    \"media-src 'self' data: blob:\",\n    trusted\n      ? 'sandbox allow-scripts allow-same-origin allow-forms allow-popups'\n      : 'sandbox allow-same-origin allow-popups',\n    trusted ? \"script-src 'self' 'unsafe-inline'\" : \"script-src 'none'\",\n    trusted ? \"connect-src 'self'\" : \"connect-src 'none'\",\n    trusted ? \"form-action 'self'\" : \"form-action 'none'\",\n  ].join('; ');\n}\nfunction internal(url, origin) {\n  try {\n    const u = new URL(url);\n    return u.protocol === 'https:' && !u.username && !u.password && u.origin === origin;\n  } catch {\n    return false;\n  }\n}\n\n// A plain image has no navigation event. Use the same guarded popup request\n// as a linked thumbnail, only on pages where scripts are already enabled.\nfunction watchPlainImages(imageExtension) {\n  document.addEventListener('click', (event) => {\n    const img = event.target;\n    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||\n        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||\n        !(img instanceof HTMLImageElement) ||\n        img.closest('a,button,label,[role=\"button\"],[onclick],[contenteditable],[usemap]')) return;\n    const src = img.currentSrc || img.src;\n    if (!src) return;\n    const url = new URL(src);\n    if (url.origin === location.origin && imageExtension.test(url.pathname))\n      window.open(url.href, '_blank', 'noopener');\n  });\n}\n\nfunction errorResponse(status, head = false) {\n  const title =\n    {\n      403: 'Access to this file type or path is forbidden',\n      404: 'File not found',\n      405: 'Read-only access allowed',\n      416: 'Range not satisfiable',\n      422: 'Empty HTML file',\n      500: 'File read error',\n    }[status] || 'Load error';\n  return new Response(\n    head\n      ? null\n      : '<!doctype html><meta charset=utf-8><title>' +\n          status +\n          ' · ' +\n          title +\n          '</title><main style=\"font:16px system-ui;padding:6vw\"><h2>' +\n          status +\n          ' · ' +\n          title +\n          '</h2>Check the path in the bar. Use Back or Reload.</main>',\n    {\n      status,\n      headers: {\n        'Content-Type': 'text/html; charset=utf-8',\n        'X-Content-Type-Options': 'nosniff',\n        'Content-Security-Policy': \"sandbox; default-src 'none'; style-src 'unsafe-inline'\",\n        'Cache-Control': 'no-store',\n      },\n    },\n  );\n}\nfunction configure(ses, root, config, origin, trusted) {\n  if (ses === session.defaultSession) throw Error('Default partition refused');\n  const read = createReader(root, config);\n  const csp = policy(trusted);\n  const denyDownload = (e) => e.preventDefault();\n  ses.on('will-download', denyDownload);\n  ses.setPermissionCheckHandler(() => false);\n  ses.setPermissionRequestHandler((_wc, _name, answer) => answer(false));\n  ses.setDevicePermissionHandler(() => false);\n  ses.setDisplayMediaRequestHandler((_request, answer) => answer({}));\n  // No network fallback, even when the file is absent.\n  ses.webRequest.onBeforeRequest((d, cb) =>\n    cb({ cancel: !internal(d.url, origin) && !/^(?:blob:|data:|about:blank$)/.test(d.url) }),\n  );\n  ses.protocol.handle('https', async (req) => {\n    const head = req.method === 'HEAD';\n    try {\n      if (!internal(req.url, origin)) return errorResponse(403, head);\n      if (!head && req.method !== 'GET') return errorResponse(405);\n      const u = new URL(req.url);\n      const result = await read(u.pathname, req.headers.get('range'), head);\n      if (\n        !head &&\n        result.status === 200 &&\n        result.headers['Content-Type'] === 'text/html' &&\n        result.headers['Content-Length'] === '0'\n      )\n        return errorResponse(422);\n      if (result.status === 404 && u.pathname === '/favicon.ico')\n        return new Response(null, { status: 204 });\n      if (result.status >= 400 && result.status !== 416) return errorResponse(result.status, head);\n      return new Response(result.body, {\n        status: result.status,\n        headers: {\n          ...result.headers,\n          'Content-Security-Policy': csp,\n          'X-Content-Type-Options': 'nosniff',\n          'Cache-Control': 'no-store',\n          'Referrer-Policy': 'no-referrer',\n          'Cross-Origin-Resource-Policy': 'same-origin',\n          'X-DNS-Prefetch-Control': 'off',\n          'Permissions-Policy':\n            'camera=(), microphone=(), geolocation=(), usb=(), serial=(), payment=(), display-capture=(), hid=()',\n        },\n      });\n    } catch {\n      return errorResponse(500, head);\n    }\n  });\n  return () => {\n    ses.protocol.unhandle('https');\n    // Keep the private session fail-closed after a plugin reload.\n    ses.webRequest.onBeforeRequest((_d, cb) => cb({ cancel: true }));\n    ses.removeListener('will-download', denyDownload);\n  };\n}\n\n// The renderer creates a blank guest. Inspect the actual preferences before\n// granting it a local URL. The API object stays in the privileged host.\nfunction start(hostId, root, config, trusted, notify) {\n  const host = webContents.fromId(hostId);\n  if (!host || host.hostWebContents || !host.getURL().startsWith('app://obsidian.md/'))\n    throw Error('Invalid host');\n  const id = identity(root);\n  const partition = (trusted ? 'persist:vhb-course-' : 'vault-html-static-') + id;\n  const origin = 'https://v-' + id + '.invalid';\n  const ses = session.fromPartition(partition, { cache: false });\n  let state = active.get(partition);\n  if (!state) {\n    state = { refs: 0, close: configure(ses, root, config, origin, trusted) };\n    active.set(partition, state);\n  }\n  state.refs++;\n  let closed = false;\n  const guests = new Set();\n  const checkResource = createReader(root, config);\n  function dispose() {\n    if (closed) return;\n    closed = true;\n    host.removeListener('destroyed', dispose);\n    host.removeListener('did-start-navigation', onHostNavigate);\n    for (const wc of guests) if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });\n    guests.clear();\n    if (--state.refs === 0) {\n      state.close();\n      active.delete(partition);\n    }\n  }\n  function onHostNavigate(_e, _url, inPlace, main) {\n    if (main && !inPlace) dispose();\n  }\n  host.once('destroyed', dispose);\n  host.on('did-start-navigation', onHostNavigate);\n  function bind(guestId) {\n    const wc = webContents.fromId(guestId);\n    if (\n      closed ||\n      !wc ||\n      wc.session !== ses ||\n      wc.hostWebContents !== host ||\n      wc.getType() !== 'webview' ||\n      guests.has(wc) ||\n      !['', 'about:blank'].includes(wc.getURL())\n    )\n      throw Error('Invalid webview');\n    const p = wc.getLastWebPreferences();\n    if (\n      !p.sandbox ||\n      !p.contextIsolation ||\n      !p.webSecurity ||\n      p.nodeIntegration ||\n      p.nodeIntegrationInSubFrames ||\n      p.nodeIntegrationInWorker ||\n      p.preload ||\n      p.webviewTag ||\n      p.allowRunningInsecureContent ||\n      p.javascript !== trusted\n    )\n      throw Error('Unsafe guest preferences');\n    guests.add(wc);\n    wc.once('destroyed', () => guests.delete(wc));\n    // The bootstrap document must never be a destination for the Back button.\n    wc.on('did-navigate', () => {\n      const h = wc.navigationHistory;\n      if (h.getActiveIndex() > 0 && h.getEntryAtIndex(0)?.url === 'about:blank') h.removeEntryAtIndex(0);\n    });\n    // CSP allows a popup *request* so that target=_blank links reach the\n    // handler below. It denies creation of every child window.\n    wc.on('will-prevent-unload', (event) => event.preventDefault());\n    let until = 0;\n    const gesture = () => {\n      until = Date.now() + 1600;\n    };\n    wc.on('before-mouse-event', (_e, d) => {\n      if (d.type === 'mouseDown' || d.type === 'mouseUp') gesture();\n    });\n    wc.on('before-input-event', (_e, d) => {\n      if (d.type === 'keyDown' && !d.isAutoRepeat && ['Enter', ' '].includes(d.key)) gesture();\n    });\n    wc.on('input-event', (_e, d) => {\n      if (d.type === 'touchEnd') gesture();\n    });\n    if (trusted) {\n      const code = '(' + watchPlainImages + ')(' + imageExtension + ')';\n      wc.on('dom-ready', () => {\n        if (!internal(wc.getURL(), origin)) return;\n        wc.executeJavaScriptInIsolatedWorld(1001, [{ code }])\n          .catch(() => {}); // Navigation may already have disposed this document.\n      });\n    }\n    async function preview(url) {\n      const result = await checkResource(new URL(url).pathname, null, true);\n      if (closed || wc.isDestroyed()) return;\n      if (result.status === 200 && result.headers['Content-Type'].startsWith('image/'))\n        notify(guestId, 'image', url);\n      else notify(guestId, 'blocked', 'Failed to open image in vault');\n    }\n    // Intercept both ordinary and target=_blank image links before any\n    // navigation. Keep the lesson's scroll, history and page state intact.\n    function imageRequest(url) {\n      if (!imageExtension.test(new URL(url).pathname)) return false;\n      if (Date.now() <= until) {\n        until = 0;\n        preview(url);\n      }\n      return true;\n    }\n    function external(url) {\n      if (closed || wc.isDestroyed()) return;\n      let u;\n      try {\n        u = new URL(url);\n      } catch {\n        return;\n      }\n      if (\n        Date.now() <= until &&\n        ['https:', 'http:'].includes(u.protocol) &&\n        !u.username &&\n        !u.password &&\n        u.href.length <= 4096\n      ) {\n        until = 0;\n        notify(guestId, 'external', u.href);\n      } else notify(guestId, 'blocked', 'Navigation outside the vault is blocked');\n    }\n    wc.on('will-frame-navigate', (e) => {\n      if (internal(e.url, origin)) {\n        if (e.isMainFrame && imageRequest(e.url)) e.preventDefault();\n        return;\n      }\n      e.preventDefault();\n      if (e.isMainFrame) external(e.url);\n    });\n    wc.setWindowOpenHandler(({ url }) => {\n      if (internal(url, origin)) {\n        if (!imageRequest(url) && Date.now() <= until)\n          setImmediate(() => {\n            if (!closed && !wc.isDestroyed()) wc.loadURL(url).catch(() => {});\n          });\n      } else external(url);\n      return { action: 'deny' };\n    });\n    return true;\n  }\n  return { partition, origin, bind, dispose };\n}\nmodule.exports = { identity, start };\n","highlights-preload.cjs":"'use strict';\n\n// Isolated world, no bridge to page JS. Do not rewrite the document's text\n// nodes: the lesson, its links and the Hebrew dictionary use those nodes too.\nif (process.isMainFrame && /^https:\\/\\/v-[0-9a-f]{32}\\.invalid$/.test(location.origin) &&\n    /(?:\\.html?|\\/)$/i.test(location.pathname)) {\n  const { ipcRenderer } = require('electron');\n  window.addEventListener('wheel', (event) => {\n    if (!event.isTrusted) return;\n    if (event.ctrlKey) {\n      ipcRenderer.sendToHost('dnarts:pinch', event.deltaY);\n      return;\n    }\n    if (Math.abs(event.deltaX) >= 8 && Math.abs(event.deltaX) >= Math.abs(event.deltaY) * 2.6) {\n      let el = event.target instanceof Element ? event.target : null;\n      while (el && el !== document.body) {\n        if (el.scrollWidth > el.clientWidth + 4) {\n          const ox = getComputedStyle(el).overflowX;\n          if (ox === 'auto' || ox === 'scroll') return;\n        }\n        el = el.parentElement;\n      }\n      ipcRenderer.sendToHost('dnarts:hswipe', event.deltaX, event.deltaY);\n    }\n  }, { passive: true, capture: true });\n  // Run in the viewer's isolated context. The only request a card can make is\n// to open the host editor for its own numbered row. No write channel.\nfunction installCardButtons(open) {\n  const rows = document.querySelectorAll('main#lesson article.example');\n  if (!rows.length) return;\n  const style = document.createElement('style');\n  style.textContent = [\n    '@media(min-width:681px){.example.vhb-with-edit{grid-template-columns:38px minmax(0,1fr) 154px}}',\n    '@media(max-width:680px){.vhb-with-edit .row-action{min-height:37px}}',\n    '.example .vhb-card-edit{color:var(--blue);border-color:var(--line)}',\n    '.example .vhb-card-edit:hover,.example .vhb-card-edit:focus-visible{background:var(--wash);border-color:var(--blue)}'\n  ].join('');\n  document.head.appendChild(style);\n  for (const row of rows) {\n    const id = row.id, actions = row.querySelector('.example-actions');\n    const answer = actions?.querySelector('button.answer-button');\n    if (!/^example-\\d+$/.test(id) || !answer || !actions.querySelector('button.readings-button') ||\n        actions.querySelector('.vhb-card-edit') || !row.querySelector('.translation') ||\n        !row.querySelector('.sentence .token .word') || !row.querySelector('.token .reading')) continue;\n    row.classList.add('vhb-with-edit');\n    const button = document.createElement('button');\n    button.type = 'button';\n    button.className = 'row-action vhb-card-edit';\n    button.textContent = 'E';\n    button.title = 'Редактировать карточку ' + id.slice(8);\n    button.setAttribute('aria-label', button.title);\n    button.addEventListener('click', e => {\n      if (!e.isTrusted || !row.isConnected || row.id !== id || !actions.contains(button)) return;\n      e.preventDefault();\n      e.stopPropagation();\n      open(id, row.getBoundingClientRect().top);\n    });\n    answer.after(button);\n  }\n}\n\n// A read-only description of the rendered page, never a source of file\n// names, markup to write, byte offsets, or permission to save.\nfunction htmlSnapshot() {\n  function walk(el,depth) {\n    if (el.nodeType === 3) return el.data;\n    if (el.nodeType !== 1 || depth > 160 || el.hasAttribute('data-vhb-marker') ||\n        /^(script|noscript|style|template|iframe|object|embed|link|meta|base|noembed|noframes|xmp|plaintext)$/i.test(el.localName)) return null;\n    const a = [];\n    for (const attr of el.attributes) {\n      if (/^on|^(nonce|integrity|srcdoc|value|formaction|action|password)$/i.test(attr.name)) continue;\n      if (attr.value.length > 1024 * 1024 && attr.name !== 'src') continue;\n      a.push([attr.name,attr.value]);\n    }\n    const c = [];\n    for (const child of el.childNodes) {\n      const node = walk(child,depth+1);\n      if (node !== null) c.push(node);\n    }\n    return {t:el.localName,a,c};\n  }\n  if (!document.body) return null;\n  return {root:walk(document.body,0),\n    attrs:Array.from(document.documentElement.attributes, x=>[x.name,x.value])};\n}\n\n// Source-less labels (built by page scripts) have no HTML text range.\n// Match a specific text node AND its old value. Never touch attributes,\n// editable form controls, script, style, or any foreign document.\nfunction applyLiveText() {\n  if (!document.body) return;\n  const comments = document.createTreeWalker(document,128);\n  let node, encoded;\n  while ((node = comments.nextNode())) {\n    if (node.data.startsWith('vhb-live-v1:')) encoded = node.data.slice(12);\n  }\n  if (!encoded || encoded.length > 4000000) return;\n  let rows;\n  try { rows = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0)))); }\n  catch { return; }\n  if (!Array.isArray(rows) || !rows.length || rows.length > 5000) return;\n  const replacements = new Map();\n  for (const row of rows) {\n    if (!Array.isArray(row) || row.length !== 3 || row.some(x => typeof x !== 'string')) continue;\n    const [key,from,to] = row;\n    if (!key.startsWith('body/') || !from || from === to) continue;\n    if (!replacements.has(key)) replacements.set(key,new Map());\n    replacements.get(key).set(from,to);\n  }\n  if (!replacements.size) return;\n  const applied = new WeakMap();\n  function refresh() {\n    if (!document.body) return;\n    const targets = new Map();\n    // Traverse only the branches which contain a recorded replacement.\n    for (const [key,values] of replacements) {\n      let el = document.body;\n      const steps = key.split('/');\n      const n = Number(steps.pop().slice(1));\n      if (steps.length > 160) continue;\n      for (let i=1;el && i<steps.length;i++) {\n        const [name,index] = steps[i].split(':');\n        if (/^(script|style|template|noscript|textarea|iframe|object|embed|xmp|plaintext|noembed|noframes)$/i.test(name)) { el=null; break; }\n        if (!targets.has(el)) {\n          const byTag = new Map();\n          for (const child of el.children) {\n            if (child.hasAttribute('data-vhb-marker')) continue;\n            if (!byTag.has(child.localName)) byTag.set(child.localName,[]);\n            byTag.get(child.localName).push(child);\n          }\n          targets.set(el,byTag);\n        }\n        el = targets.get(el).get(name)?.[Number(index)];\n      }\n      if (!el || el.isContentEditable) continue;\n      const text = [...el.childNodes].filter(x=>x.nodeType===3)[n];\n      if (!text || applied.get(text) === text.data || !values.has(text.data)) continue;\n      const value = values.get(text.data);\n      applied.set(text,value);\n      text.data = value;\n    }\n  }\n  refresh();\n  let pending = false;\n  new MutationObserver(() => {\n    if (!pending) {\n      pending = true;\n      requestAnimationFrame(()=>{pending=false;refresh();});\n    }\n  }).observe(document.body,{childList:true,characterData:true,subtree:true});\n}\n\n  const init = () => {\n    applyLiveText();\n    installCardButtons((id, top) => ipcRenderer.sendToHost('vhb:edit-card', id, top));\n    installMarker(ipcRenderer);\n  };\n  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, {once:true});\n  else init();\n}\n\nfunction installMarker(ipc) {\n  if (!document.body || !CSS.highlights || !window.Highlight) return;\n  const key = 'vhb-marker';\n  const channel = 'vhb:highlights';\n  const excluded = 'script,style,noscript,template,svg,canvas,textarea,select,input,button,' +\n    '[contenteditable]:not([contenteditable=\"false\"]),[role=\"textbox\"],#qa-he-dictionary,[data-vhb-marker]';\n  let marks = [], painted = [], ready = false, saving = false, operation;\n  let restored = false, repaintTimer, tipTimer;\n  const strikeKey = 'vhb-strike', noteKey = 'vhb-comment';\n  const style = document.createElement('style');\n  style.textContent = `\n    ::highlight(vhb-marker){background-color:rgba(242,201,76,.18);text-decoration-line:underline;text-decoration-color:#f2c94c;text-decoration-thickness:2px;text-underline-offset:2px}\n  `;\n  document.head.append(style);\n  const host = document.createElement('div');\n  host.setAttribute('data-vhb-marker','');\n  host.style.cssText = 'all:initial!important;display:none!important;position:fixed!important;z-index:2147483647!important;' +\n    'width:max-content!important;height:max-content!important;pointer-events:auto!important;user-select:none!important;' +\n    'isolation:isolate!important;line-height:1!important;direction:ltr!important;';\n  const shadow = host.attachShadow({mode:'closed'});\n  shadow.innerHTML = `<style>\n    *{box-sizing:border-box;font:13px/1.4 system-ui,sans-serif}\n    [hidden]{display:none!important}\n    button{cursor:pointer;color:#fff;background:none;border:0;padding:0}\n    button:disabled{opacity:.5;cursor:default}\n    button:focus-visible{outline:2px solid #87caff;outline-offset:-2px}\n    button:active:not(:disabled){transform:scale(.95)}\n    .tools,.note,output{background:#17191d;color:#f8f9fb;box-shadow:0 4px 16px #0005,0 0 0 1px #84868a;border-radius:11px}\n    .tools{height:38px;display:flex;gap:3px;align-items:center}\n    .tools button{width:38px;height:38px;display:grid;place-items:center;border-radius:10px}\n    .tools button:hover{background:#3d4047}\n    svg{width:23px;height:23px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8;pointer-events:none}\n    #yellow{color:#ffe36b}\n    #strike svg{background:#f0eee5;border-radius:6px;color:#000;padding:1px}\n    #comment{color:#91cdff}\n    #concept{color:#86e4be}\n    #ask{color:#c49573;font:650 24px/1 system-ui,sans-serif}\n    .tools button{max-width:calc((100vw - 26px)/6)}\n    #concept svg[hidden],#concept[hidden]{display:none!important}\n    #concept.repeat{background:#86e4be1a}\n    #erase{color:#ffd6c7}\n    .note{width:min(315px,calc(100vw - 12px));padding:13px;max-height:calc(100vh - 12px);overflow:auto}\n    header,footer{display:flex;align-items:center;gap:8px}\n    header{margin-bottom:10px;color:#a7d5ff;font-weight:600}\n    header svg{width:18px;height:18px}\n    textarea{width:100%;min-height:58px;height:min(112px,33vh);max-height:48vh;display:block;\n      padding:9px;border:1px solid #5b6372;resize:vertical;border-radius:7px;\n      background:#23272e;color:white;font-size:15px;user-select:text}\n    textarea:focus{outline:1px solid #8dcbff}\n    textarea::placeholder{color:#adb6c3}\n    footer{flex-direction:column;align-items:stretch;margin-top:11px;gap:8px}\n    footer button{min-height:30px;background:#353941;border-radius:6px;padding:4px 10px;font-weight:500;white-space:nowrap}\n    footer button:hover{filter:brightness(1.2)}\n    .dels{display:flex;gap:8px;justify-content:flex-start}\n    .actions{display:flex;gap:6px;justify-content:flex-end}\n    #delete,#delete-comment{color:#ffb4ab;background:transparent;padding:4px 6px}\n    #save{background:#a3d7ff;color:#102033}\n    .error{color:#ffc4b3;margin-top:8px}\n    output{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);padding:10px 15px;\n      width:max-content;max-width:80vw;font:14px/1.4 system-ui;text-align:center}\n    </style>\n    <div class=\"tools\" role=\"group\" aria-label=\"Annotations\">\n      <button id=\"erase\" title=\"Remove annotation\" aria-label=\"Remove annotation\" hidden>\n        <svg viewBox=\"0 0 24 24\"><path d=\"M9 20H6l-4-4a2 2 0 0 1 0-3L13 2a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-9 9H9ZM7 8l10 10M12 20h10\"/></svg>\n      </button>\n      <button id=\"yellow\" title=\"Highlight\" aria-label=\"Highlight\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"m13 3 8 8-8 8-8-8zM5 11l-1 5 4 4 5-1M5 17l-3 3h6\"/><path d=\"M3 22h18\" stroke-width=\"2.6\"/></svg>\n      </button>\n      <button id=\"strike\" title=\"Strikethrough\" aria-label=\"Strikethrough\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M5 19 11 5h2l6 14M8 15h8\" stroke-width=\"1.6\"/><path d=\"M2 13Q9 10 14 11T22 9\" stroke-width=\"2.8\"/></svg>\n      </button>\n      <button id=\"comment\" title=\"Comment\" aria-label=\"Comment\">\n        <svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>\n      </button>\n      <button id=\"concept\" title=\"Создать иллюстрацию\" aria-label=\"Создать иллюстрацию\" hidden>\n        <svg class=\"create\" viewBox=\"0 0 24 24\"><path d=\"M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M16 6h6m-3-3v6M3 18l5-5 4 4 4-5 5 5\"/><circle cx=\"9\" cy=\"8\" r=\"1.6\"/></svg>\n        <svg class=\"again\" viewBox=\"0 0 24 24\" hidden><path d=\"M3 11a9 9 0 0 1 15-6l3 3M21 3v5h-5M21 13a9 9 0 0 1-15 6l-3-3m0 5v-5h5\"/></svg>\n      </button>\n      <button id=\"ask\" title=\"Спросить о выделенном тексте в Agent Client\" aria-label=\"Добавить выделенный текст в черновик Agent Client\" hidden>?</button>\n    </div>\n    <section class=\"note\" role=\"dialog\" aria-label=\"Comment\" hidden>\n      <header><svg viewBox=\"0 0 24 24\"><path d=\"M7 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-5 4zM7 9h10m-10 4h7\"/></svg>Comment</header>\n      <textarea dir=\"auto\" maxlength=\"8000\" placeholder=\"Write a note…\" aria-label=\"Comment text\"></textarea>\n      <div class=\"error\" role=\"alert\" hidden></div>\n      <footer><div class=\"dels\"><button id=\"delete\">Delete Note</button><button id=\"delete-comment\">Delete Comment</button></div><div class=\"actions\"><button id=\"cancel\">Cancel</button><button id=\"save\" title=\"Save (⌘ + Enter)\">Save</button></div></footer>\n    </section>\n    <output role=\"status\" hidden></output>`;\n  document.documentElement.append(host);\n  const $ = s=>shadow.querySelector(s);\n  const tools=$('.tools'), editor=$('.note'), text=$('textarea'), tip=$('output'), error=$('.error');\n  function hide() {\n    clearTimeout(tipTimer);\n    operation = null;\n    editor.hidden = true;\n    text.value='';\n    host.style.setProperty('display','none','important');\n  }\n  function message(value) {\n    if (!editor.hidden) {error.textContent=value;error.hidden=false;return;}\n    hide();\n    tools.hidden = true;\n    tip.hidden = false;\n    tip.textContent = value;\n    host.style.setProperty('display','contents','important');\n    tipTimer = setTimeout(hide, 4000);\n  }\n  function place() {\n    if (!operation) return;\n    const {range,x,y} = operation;\n    const rects = [...range.getClientRects()].filter(r=>r.width && r.height);\n    const distance = r=>Math.abs((r.top+r.bottom)/2-y);\n    const line = rects.length ? rects.reduce((a,b)=>distance(a)<=distance(b) ? a : b) : range.getBoundingClientRect();\n    const width = document.documentElement.clientWidth;\n    const gap = 8, margin = 5;\n    const {width:w,height:h}=host.getBoundingClientRect();\n    let left = x-w/2, top = line.top-gap-h;\n    if (top<margin && editor.hidden) {\n      const mid = (line.top+line.bottom)/2;\n      const row = rects.filter(r=>r.top<=mid && r.bottom>=mid);\n      const right = Math.max(line.right,...row.map(r=>r.right))+gap;\n      const before = Math.min(line.left,...row.map(r=>r.left))-gap-w;\n      if (right+w+margin<=width && (before<margin || right-x<x-before-w)) left=right;\n      else if (before>=margin) left=before;\n      else left=x<width/2 ? x+gap : x-gap-w;\n    } else if (top<margin) top=line.bottom+gap;\n    const clamp = (p, bound, size) => Math.max(margin,Math.min(bound-size-margin,p));\n    host.style.setProperty('left',clamp(left,width,w)+'px','important');\n    host.style.setProperty('top',clamp(top,innerHeight,h)+'px','important');\n  }\n  // The lesson has no access to this button or the host channel.\n  const askButton=$('#ask');\n  askButton.remove();\n  let quoteSend=null;\n  function quoteControls(op) {\n    if (!quoteSend) {\n      askButton.remove();\n      return;\n    }\n    if (!askButton.parentNode) $('#concept').after(askButton);\n    askButton.hidden=!op?.selectedText || !!op.onlyErase;\n  }\n    // Shared by the mobile frame and the isolated desktop preload.\n  const conceptButton=$('#concept');\n  let conceptEnabled=false, conceptPending=false, conceptSend;\n  const conceptSelector='div,article,section,aside,p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,dt,dd,figcaption,figure,main,header,footer,address,details';\n  const ownImage=block=>block?.querySelector(':scope > img[data-vhb-concept=\"1\"][data-vhb-key]');\n  function conceptAnchor(index,offset) {\n    return index.nodes.find(n=>n.offset+n.n.length>offset)?.n.parentElement.closest(conceptSelector);\n  }\n  function conceptScope(image) {\n    let block=image.parentElement;\n    const depth=Number(image.dataset.vhbUp || 0);\n    if(!Number.isInteger(depth) || depth<0 || depth>100) return null;\n    for(let i=0;i<depth;i++) block=block?.parentElement;\n    return block;\n  }\n  function conceptImage(block,anchor,from,to) {\n    const local=ownImage(anchor);\n    if (local || anchor===block) return local;\n    const legacy=ownImage(block);\n    return legacy && !legacy.dataset.vhbUp && Number(legacy.dataset.vhbFrom)===from &&\n      Number(legacy.dataset.vhbTo)===to ? legacy : null;\n  }\n  function conceptBlock(op,index) {\n    if (!op || op.onlyErase || !op.source || !Number.isInteger(op.start)) return null;\n    const first=index.nodes.find(n=>n.offset+n.n.length>op.start)?.n;\n    const last=index.nodes.find(n=>n.offset+n.n.length>=op.end)?.n;\n    if (!first || !last || !op.range.intersectsNode(first) || !op.range.intersectsNode(last)) return null;\n    let block=first.parentElement.closest(conceptSelector);\n    while(block && !block.contains(last)) block=block.parentElement?.closest(conceptSelector);\n    return block;\n  }\n  function conceptControls(op) {\n    conceptButton.hidden=!conceptEnabled || !op || !!op.onlyErase || !op.source;\n    if (conceptButton.hidden) return;\n    const index=indexText();\n    op.block=conceptBlock(op,index);\n    op.anchor=conceptAnchor(index,op.start);\n    const offset=index.nodes.find(({n})=>op.block?.contains(n))?.offset;\n    const again=!!op.block && !!conceptImage(op.block,op.anchor,op.start-offset,op.end-offset);\n    conceptButton.disabled=conceptPending;\n    conceptButton.querySelector('.create').toggleAttribute('hidden',again);\n    conceptButton.querySelector('.again').toggleAttribute('hidden',!again);\n    conceptButton.setAttribute('aria-label',conceptButton.title=again?'Создать заново':'Создать иллюстрацию');\n    conceptButton.classList.toggle('repeat',again);\n  }\n  function conceptStatus(enabled) {\n    conceptEnabled=enabled===true;\n    conceptControls(operation);\n    if (operation && editor.hidden) place();\n  }\n  if (ipc.conceptStatus) {\n    ipc.conceptStatus(conceptStatus);\n    conceptSend=spec=>ipc.invoke(channel,'concept',spec);\n  } else {\n    let token, counter=0;\n    const pending=new Map();\n    ipc.on('vhb:concept-availability',(_,enabled,session,canQuote)=>{\n      token=session;\n      conceptStatus(enabled);\n      quoteSend=canQuote===true ? text=>ipc.sendToHost('vhb:concept','quote',token,++counter,text) : null;\n      quoteControls(operation);\n      if (operation && editor.hidden) place();\n    });\n    ipc.on('vhb:concept-result',(_,session,id,result)=>{\n      if (session===token) {pending.get(id)?.(result);pending.delete(id);}\n    });\n    conceptSend=spec=>new Promise(resolve=>{\n      const id=++counter;\n      pending.set(id,resolve);\n      ipc.sendToHost('vhb:concept','render',token,id,spec);\n    });\n    ipc.sendToHost('vhb:concept','ready');\n  }\n  function conceptPath(block) {\n    const path=[];\n    for(let el=block;el!==document.body;el=el.parentElement){\n      if (!el?.parentElement || path.length>=100) throw Error('Outside page');\n      let idx=0;\n      for(let prev=el.previousElementSibling;prev;prev=prev.previousElementSibling)\n        if(prev.localName===el.localName) idx++;\n      path.unshift([el.localName,idx,el.id,el.getAttribute('data-qap')||'']);\n    }\n    return path;\n  }\n  async function conceptAction(op,clicked) {\n    if (!conceptEnabled || conceptPending) return;\n    const index=indexText();\n    const block=clicked ? conceptScope(clicked) : conceptBlock(op,index);\n    if (!block || (!clicked && (op.source!==index.text || block!==op.block)))\n      return message('Выделите текст внутри одного блока.');\n    const nodes=index.nodes.filter(({n})=>block.contains(n));\n    if (!nodes.length && !clicked) return;\n    const context=nodes.map(({n})=>n.data).join('');\n    const from=clicked ? Number(clicked.dataset.vhbFrom) : op.start-nodes[0].offset;\n    const to=clicked ? Number(clicked.dataset.vhbTo) : op.end-nodes[0].offset;\n    const first=conceptAnchor(index,(nodes[0]?.offset??0)+from);\n    const anchor=first && block.contains(first) ? first : block;\n    if (!clicked && anchor!==op.anchor) return message('Выделите текст заново.');\n    const image=clicked || conceptImage(block,anchor,from,to);\n    if (image && ownImage(image.parentElement)!==image) return;\n    const selection=context.slice(from,to);\n    if ((!clicked && !selection.trim()) || selection.length>16000 || (!clicked && selection!==op.source.slice(op.start,op.end)))\n      return message('Выберите фрагмент длиной до 16 000 символов.');\n    conceptPending=true;\n    conceptButton.disabled=true;\n    try {\n      const spec={text:selection,from,context,path:conceptPath(block),image:image?.dataset.vhbKey||'',preview:!!clicked};\n      const result=await conceptSend(spec);\n      if (!result || !block.isConnected || !block.contains(anchor) ||\n          (image && ownImage(image.parentElement)!==image)) return;\n      if (result.removed) image?.remove();\n      else {\n        let scope=anchor;\n        for(let i=0;i<result.up;i++) scope=scope?.parentElement;\n        if (scope!==block || (ownImage(anchor) && ownImage(anchor)!==image)) throw Error('Stale anchor');\n        const img=document.createElement('img');\n        if (result.up) img.dataset.vhbUp=String(result.up);\n        img.dataset.vhbConcept='1';\n        img.dataset.vhbKey=result.key;\n        img.dataset.vhbFrom=String(from);\n        img.dataset.vhbTo=String(to);\n        img.alt='';\n        img.width=img.height=result.size;\n        img.setAttribute('style',result.style);\n        img.src=result.src;\n        image?.remove();\n        anchor.prepend(img);\n      }\n      scheduleInk();\n    } catch {message('Не удалось обновить картинку. Перезагрузите страницу.');}\n    finally {\n      conceptPending=false;\n      conceptControls(operation);\n      if (operation && editor.hidden) place();\n    }\n  }\n  window.addEventListener('click',e=>{\n    if (!conceptEnabled || !e.isTrusted || !(e.target instanceof Element)) return;\n    const img=e.target.closest('img[data-vhb-concept=\"1\"][data-vhb-key]');\n    if (!img) return;\n    e.preventDefault();\n    e.stopImmediatePropagation();\n    if (!dirty()) hide();\n    void conceptAction(null,img);\n  },true);\n\n  function show(range, event, action) {\n    hide();\n    const rect=range.getClientRects()[0] || range.getBoundingClientRect();\n    operation = {...action,range:range.cloneRange(),x:event?.clientX ?? (rect.left+rect.right)/2,\n      y:event?.clientY ?? (rect.top+rect.bottom)/2};\n    const {visual,onlyErase,comment}=action;\n    $('#erase').hidden=!visual;\n    $('#yellow').hidden=onlyErase || !!(visual && !visual.kind);\n    $('#strike').hidden=onlyErase || visual?.kind==='strike';\n    $('#comment').hidden=!!onlyErase;\n    conceptControls(operation);\n    quoteControls(operation);\n    $('#comment').title=comment ? 'Open comment' : 'Add comment';\n    tip.hidden=true;\n    tools.hidden=false;\n    host.style.setProperty('display','block','important');\n    place();\n  }\n  function openComment() {\n    tools.hidden=true;\n    editor.hidden=false;\n    error.hidden=true;\n    text.value=operation.comment?.note || '';\n    const m=operation.comment;\n    $('#delete').hidden=!m || m.kind==='comment';\n    $('#delete-comment').hidden=!m?.note;\n    $('.dels').hidden=$('#delete').hidden && $('#delete-comment').hidden;\n    $('#save').disabled=!text.value.trim();\n    place();\n    getSelection()?.removeAllRanges();\n    text.focus({preventScroll:true});\n    text.setSelectionRange(text.value.length,text.value.length);\n  }\n  // UTF-16 offsets match native Range offsets. Short quotes on both sides\n  // resynchronise after preceding text changes and disambiguate repetitions.\n  function indexText() {\n    const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);\n    const nodes = [];\n    let text = '';\n    for (let n=walker.nextNode();n;n=walker.nextNode()) {\n      if (!n.length || n.parentElement?.closest(excluded)) continue;\n      nodes.push({n,offset:text.length});\n      text += n.data;\n    }\n    return {nodes,text};\n  }\n  function locate(mark,text) {\n    const {quote,start,prefix,suffix} = mark;\n    if (text.startsWith(quote,start) && text.slice(Math.max(0,start-prefix.length),start)===prefix &&\n        text.slice(start+quote.length,start+quote.length+suffix.length)===suffix) return start;\n    let best=-1, score=-1, tied=false;\n    for (let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+1)) {\n      let left=0,right=0;\n      while (left<prefix.length && text[at-left-1]===prefix[prefix.length-left-1]) left++;\n      while (right<suffix.length && text[at+quote.length+right]===suffix[right]) right++;\n      if (left+right>score) {best=at;score=left+right;tied=false;}\n      else if (left+right===score) tied=true;\n    }\n    return tied ? -1 : best;\n  }\n\n  // Each line is drawn from live text rectangles. No markup or coordinates\n  // are saved in the lesson. The same id gives the same ink on every redraw.\n  const ink=document.createElement('div');\n  ink.setAttribute('data-vhb-ink','');\n  ink.setAttribute('aria-hidden','true');\n  ink.style.cssText='all:initial!important;position:fixed!important;inset:0!important;display:block!important;'+\n    'pointer-events:none!important;z-index:2147483645!important;overflow:hidden!important;contain:strict!important';\n  const surface=ink.attachShadow({mode:'closed'});\n  const ns='http://www.w3.org/2000/svg';\n  const sheet=document.createElementNS(ns,'svg');\n  sheet.setAttribute('width','100%');\n  sheet.setAttribute('height','100%');\n  sheet.style.cssText='display:block;pointer-events:none';\n  surface.append(sheet);\n  document.documentElement.append(ink);\n  let frame=0, inkMarks=[];\n  function scheduleInk() {\n    if (!frame && inkMarks.length) frame=requestAnimationFrame(drawInk);\n  }\n  function lineBoxes(parts) {\n    const boxes=[];\n    for (const piece of parts) {\n      if (!piece.startContainer.isConnected) continue;\n      for (const r of piece.getClientRects()) {\n        if (r.width<.3 || !r.height || r.bottom<=0 || r.top>=innerHeight || r.right<=0 || r.left>=innerWidth) continue;\n        const mid=r.top+r.height/2;\n        const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;\n        const above=document.elementFromPoint(x,Math.min(innerHeight-1,Math.max(0,mid)));\n        const parent=piece.startContainer.parentElement;\n        if (above && parent && !above.contains(parent) && !parent.contains(above)) continue;\n        boxes.push({x:r.left,end:r.right,y:mid,h:r.height});\n      }\n    }\n    // Visual order may be opposite to DOM order in bilingual paragraphs.\n    boxes.sort((a,b)=>a.y-b.y);\n    const rows=[];\n    for (const box of boxes) {\n      const row=rows.at(-1);\n      if (row && Math.abs(row[0].y-box.y)<Math.min(row[0].h,box.h)*.42) row.push(box);\n      else rows.push([box]);\n    }\n    const lines=[];\n    for (const row of rows) {\n      let last;\n      for (const box of row.sort((a,b)=>a.x-b.x)) {\n        if (last && box.x-last.end<Math.max(3,box.h*.3)) {\n          last.end=Math.max(last.end,box.end);\n          if (box.h>last.h) {last.h=box.h;last.y=box.y;}\n        } else {\n          last=box;\n          lines.push(box);\n        }\n      }\n    }\n    return lines;\n  }\n  function stroke({x,end,y,h}, id) {\n    let seed=parseInt(id.slice(0,8),16);\n    const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)-.5;\n    const weight=Math.min(5.6,Math.max(2.05,h*.135));\n    const length=end-x+2, count=Math.max(3,Math.ceil(length/9));\n    const upper=[], lower=[];\n    const phase=6*rnd(), tilt=rnd()*Math.min(.19*h,length*.05);\n    for (let i=0;i<=count;i++) {\n      const t=i/count;\n      const px=x-1+t*length;\n      const py=y+tilt*(t-.5)+weight*(.23*Math.sin(t*length/24+phase)+.28*rnd());\n      const radius=weight*(.53+.22*rnd()) * (i===0 || i===count ? .48 : 1);\n      upper.push(px.toFixed(1)+' '+(py-radius).toFixed(1));\n      lower.push(px.toFixed(1)+' '+(py+radius).toFixed(1));\n    }\n    return 'M'+upper.concat(lower.reverse()).join('L')+'Z';\n  }\n  function badge(box, color) {\n    const cx=Math.min(innerWidth-7,box.end+5), cy=Math.max(7,box.y-box.h*.32);\n    const g=document.createElementNS(ns,'g');\n    const c=document.createElementNS(ns,'circle');\n    c.setAttribute('cx',cx);c.setAttribute('cy',cy);c.setAttribute('r','4.5');\n    c.setAttribute('fill',color);c.setAttribute('stroke','#17191d');c.setAttribute('stroke-width','1.2');\n    const l=document.createElementNS(ns,'path');\n    l.setAttribute('d','M'+(cx-2)+' '+cy+'h4');\n    l.setAttribute('stroke','#17191d');l.setAttribute('stroke-width','1.2');l.setAttribute('stroke-linecap','round');\n    g.append(c,l);\n    return g;\n  }\n  function drawInk() {\n    frame=0;\n    const lines=document.createDocumentFragment();\n    for (const {mark,parts} of inkMarks) {\n      const boxes=lineBoxes(parts);\n      for (const box of boxes) {\n        if (mark.kind==='comment') {\n          const path=document.createElementNS(ns,'path');\n          path.setAttribute('d','M'+box.x+' '+(box.y+box.h*.47)+'H'+box.end);\n          path.setAttribute('stroke','#368ee5');\n          path.setAttribute('stroke-width','2.1');\n          path.setAttribute('stroke-dasharray','2 4');\n          path.setAttribute('stroke-linecap','round');\n          path.setAttribute('fill','none');\n          lines.append(path);\n        } else if (mark.kind==='strike') {\n          const path=document.createElementNS(ns,'path');\n          path.setAttribute('d',stroke(box,mark.id));\n          path.setAttribute('fill','#000');\n          // A hairline rim separates real black ink from a dark background.\n          path.setAttribute('stroke','rgba(255,255,246,.66)');\n          path.setAttribute('stroke-width','1.45');\n          path.setAttribute('stroke-linejoin','round');\n          path.setAttribute('paint-order','stroke fill');\n          lines.append(path);\n        }\n      }\n      if (mark.note && mark.kind!=='comment' && boxes.length) {\n        lines.append(badge(boxes[0],mark.kind==='strike'?'#368ee5':'#f2c94c'));\n      }\n    }\n    sheet.replaceChildren(lines);\n  }\n  function paint() {\n    painted=[];\n    const groups=new Map([[key,new Highlight()],[strikeKey,new Highlight()],[noteKey,new Highlight()]]);\n    if (marks.length) {\n      const {nodes,text}=indexText();\n      for (const mark of marks) {\n        const start=locate(mark,text);\n        if (start<0) continue;\n        const end=start+mark.quote.length;\n        const first=nodes.findIndex(({n,offset})=>offset+n.length>start);\n        const last=nodes.findIndex(({n,offset})=>offset+n.length>=end);\n        if (first<0 || last<0) continue;\n        const range=document.createRange();\n        range.setStart(nodes[first].n,start-nodes[first].offset);\n        range.setEnd(nodes[last].n,end-nodes[last].offset);\n        const parts=[];\n        if (mark.kind || mark.note) {\n          for (let i=first;i<=last;i++) {\n            const {n,offset}=nodes[i];\n            const r=document.createRange();\n            r.setStart(n,Math.max(0,start-offset));\n            r.setEnd(n,Math.min(n.length,end-offset));\n            parts.push(r);\n          }\n        }\n        groups.get(mark.kind==='comment'?noteKey:mark.kind==='strike'?strikeKey:key).add(range);\n        painted.push({mark,range,start,end,parts});\n      }\n    }\n    for (const [name,group] of groups) {\n      if (group.size) CSS.highlights.set(name,group);\n      else CSS.highlights.delete(name);\n    }\n    inkMarks=painted.filter(item=>item.parts.length);\n    if (inkMarks.length) scheduleInk();\n    else sheet.replaceChildren();\n  }\n  async function sync(next) {\n    if (saving) return false;\n    saving=true;\n    try {\n      const result=await ipc.invoke(channel,next ? 'save':'load',next);\n      if (!result?.ok) throw Error('Storage unavailable');\n      if (!next && ready && JSON.stringify(marks)===JSON.stringify(result.marks)) return true;\n      marks=result.marks;\n      ready=true;\n      paint();\n      return true;\n    } catch {\n      message(next?'Failed to save annotation. Please try again.':'Failed to load annotations.');\n      return false;\n    } finally {\n      saving=false;\n    }\n  }\n  function anchor(source,start,end) {\n    return {id:crypto.randomUUID(),start,quote:source.slice(start,end),\n      prefix:source.slice(Math.max(0,start-48),start),suffix:source.slice(end,end+48)};\n  }\n  function selected(event) {\n    if (!ready || saving || !editor.hidden || document.activeElement?.closest('textarea,input,[contenteditable=\"true\"]')) return;\n    const s=getSelection();\n    if (!s || s.isCollapsed || !s.rangeCount || !s.toString().trim()) return;\n    const range=s.getRangeAt(0);\n    const {nodes,text:source}=indexText();\n    let start,end;\n    for (const {n,offset} of nodes) {\n      if (!range.intersectsNode(n)) continue;\n      const lo=n===range.startContainer ? range.startOffset : 0;\n      const hi=n===range.endContainer ? range.endOffset : n.length;\n      if (hi<=lo) continue;\n      start ??= offset+lo;\n      end=offset+hi;\n    }\n    if (start===undefined) return;\n    while (start<end && /\\s/.test(source[start])) start++;\n    while (end>start && /\\s/.test(source[end-1])) end--;\n    if (end<=start) return;\n    if (end-start>65536) return message('Select a shorter text fragment.');\n    const inside=painted.filter(p=>p.start<=start && p.end>=end);\n    const visual=inside.find(p=>p.mark.kind!=='comment')?.mark;\n    const comment=inside.find(p=>p.mark.kind==='comment')?.mark;\n    const selectedText=s.toString().trim();\n    show(range,event,{source,start,end,visual,comment,selectedText});\n  }\n  // Preserve neighbouring text and independent comments when changing only\n  // a portion of a highlight. New ids keep edits compatible with stale tabs.\n  function visualEdit(op,tool) {\n    if (op.onlyErase) return marks.filter(m=>m.id!==op.visual.id);\n    const {source,start,end}=op;\n    const kept=[], replaced=new Set();\n    for (const p of painted) {\n      if (p.mark.kind==='comment' || p.end<=start || p.start>=end) continue;\n      replaced.add(p.mark.id);\n      for (const [a,b] of [[p.start,start],[end,p.end]]) {\n        if (a>=b || !source.slice(a,b).trim()) continue;\n        const fragment=anchor(source,a,b);\n        if (p.mark.kind) fragment.kind=p.mark.kind;\n        kept.push(fragment);\n      }\n    }\n    if (tool!=='erase') {\n      const addition=anchor(source,start,end);\n      if (tool==='strike') addition.kind='strike';\n      kept.push(addition);\n    }\n    return marks.filter(m=>!replaced.has(m.id)).concat(kept);\n  }\n  async function act(tool) {\n    const op=operation;\n    if (!op || saving) return;\n    if (tool==='cancel') {hide();return;}\n    if (tool==='ask') {\n      if (!quoteSend || !op.selectedText || op.onlyErase) return;\n      if (op.selectedText.length>65536) return message('Выделите фрагмент покороче.');\n      quoteSend(op.selectedText);\n      hide();\n      return;\n    }\n    if (tool==='concept') {await conceptAction(op);return;}\n    if (tool==='comment') {openComment();return;}\n    if (tool==='save' || tool==='delete' || tool==='delete-comment') {\n      const note=text.value.trim();\n      if (tool==='save' && !note) return;\n      if ((tool==='delete' || tool==='delete-comment') && !op.comment) return;\n      const next=marks.filter(m=>m.id!==op.comment?.id);\n      if (tool==='save') {\n        if (op.comment) {\n          const updated={id:crypto.randomUUID(),start:op.comment.start,quote:op.comment.quote,\n            prefix:op.comment.prefix,suffix:op.comment.suffix,note};\n          if (op.comment.kind) updated.kind=op.comment.kind;\n          next.push(updated);\n        } else {\n          const base=anchor(op.source,op.start,op.end);\n          next.push({...base,kind:'comment',note});\n        }\n      } else if (tool==='delete-comment' && op.comment.kind!=='comment') {\n        const stripped={id:crypto.randomUUID(),start:op.comment.start,quote:op.comment.quote,\n          prefix:op.comment.prefix,suffix:op.comment.suffix};\n        if (op.comment.kind) stripped.kind=op.comment.kind;\n        next.push(stripped);\n      }\n      text.readOnly=true;\n      const ok=await sync(next);\n      text.readOnly=false;\n      if (ok && operation===op) hide();\n      return;\n    }\n    if (!['erase','yellow','strike'].includes(tool)) return;\n    const next=visualEdit(op,tool);\n    const created=(tool==='yellow'||tool==='strike')?next.at(-1):null;\n    hide();\n    getSelection()?.removeAllRanges();\n    const ok=await sync(next);\n    if (ok && created) {\n      const entry=painted.find(p=>p.mark.id===created.id);\n      if (entry) {show(entry.range,null,{comment:entry.mark,visual:entry.mark});openComment();}\n    }\n  }\n  // The closed shadow root keeps comments out of the lesson's markup.\n  for (const type of ['pointerdown','mousedown','pointerup','mouseup','dblclick','keyup','input','paste','copy','cut']) {\n    shadow.addEventListener(type,e=>{\n      e.stopPropagation();\n      if (type==='mousedown' && e.target.closest('button')) e.preventDefault();\n    });\n  }\n  shadow.addEventListener('click',e=>{\n    e.stopPropagation();\n    const b=e.target.closest('button');\n    if (b && e.isTrusted && !b.disabled && !b.hidden) {e.preventDefault();act(b.id);}\n  });\n  text.addEventListener('input',()=>{$('#save').disabled=!text.value.trim();});\n  shadow.addEventListener('keydown',e=>{\n    e.stopPropagation();\n    if (e.key==='Escape') {e.preventDefault();hide();}\n    else if ((e.ctrlKey || e.metaKey) && e.key==='Enter' && !e.isComposing && !editor.hidden) {\n      e.preventDefault();act('save');\n    }\n  });\n  function dirty() {return !editor.hidden && text.value!==(operation?.comment?.note || '');}\n  window.addEventListener('pointerdown',e=>{\n    if (e.target!==host && !dirty()) hide();\n  },true);\n  window.addEventListener('mouseup',e=>{\n    if (e.isTrusted && e.button===0 && !e.target.closest?.(excluded)) selected(e);\n  },true);\n  window.addEventListener('click',e=>{\n    if (!e.isTrusted || e.button!==0 || !editor.hidden || !getSelection()?.isCollapsed ||\n        e.detail!==1 || e.altKey || e.target.closest?.(excluded+',a,summary,label,[role=\"button\"],[onclick]')) return;\n    const hits=painted.filter(p=>Array.from(p.range.getClientRects()).some(r=>\n      e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom));\n    const annotated=hits.find(p=>p.mark.kind==='comment' || p.mark.note);\n    if (annotated) {\n      e.stopImmediatePropagation();\n      show(annotated.range,e,{comment:annotated.mark,visual:annotated.mark});\n      openComment();\n      return;\n    }\n    if (e.target.closest?.('[lang|=\"he\"]') && document.getElementById('qa-he-dictionary')) return;\n    if (hits.length) {\n      e.stopImmediatePropagation();\n      show(hits[0].range,e,{comment:hits[0].mark,visual:hits[0].mark,onlyErase:true});\n      openComment();\n    }\n  },true);\n  window.addEventListener('keydown',e=>{if (e.target!==host && e.key==='Escape') hide();},true);\n  window.addEventListener('keyup',e=>{if (e.target!==host && (e.shiftKey || e.key==='Shift')) selected();},true);\n  window.addEventListener('scroll',()=>{\n    if (operation && editor.hidden) hide();\n    scheduleInk();\n  },true);\n  window.addEventListener('resize',()=>{\n    if (editor.hidden) hide(); else place();\n    scheduleInk();\n  });\n  new ResizeObserver(scheduleInk).observe(document.body);\n  document.fonts?.addEventListener('loadingdone',scheduleInk);\n  document.addEventListener('load',scheduleInk,true);\n  new MutationObserver(changes=>{\n    if (!marks.length || !ready || saving) return;\n    scheduleInk();\n    if (!changes.some(r=>r.type!=='attributes')) return;\n    clearTimeout(repaintTimer);\n    repaintTimer=setTimeout(paint,160);\n  }).observe(document.body,{subtree:true,childList:true,characterData:true,\n    attributes:true,attributeFilter:['class','style','hidden','open','dir']});\n  new MutationObserver(scheduleInk).observe(document.documentElement,{attributes:true});\n  window.addEventListener('pageshow',e=>{if(e.persisted) sync();});\n  window.addEventListener('focus',()=>{if(restored && !operation) sync();});\n  // A peer may have updated this lesson while its tab stayed in front.\n  setInterval(()=>{\n    if(restored && !operation && !saving && !document.hidden &&\n        getSelection()?.isCollapsed !== false) sync();\n  },5000);\n  sync().then(()=>{restored=true;});\n}\n","png-drag.cjs":"'use strict';\n\n// Electron main process. Extend the existing guarded session without exposing\n// IPC, host paths or a Node bridge to the lesson's scripts.\nconst { session, webContents, nativeImage } = require('electron');\nconst fs = require('node:fs');\nconst os = require('node:os');\nconst path = require('node:path');\nconst engine = require('./engine.cjs');\nconst { createReader } = require('./resources.cjs');\nconst preloads = new Map();\nconst exportsByPath = new Map();\nconst channel = 'vhb:png-drag';\n\nfunction addPreload(ses, origin) {\n  let slot = preloads.get(ses);\n  if (!slot) {\n    const filePath = path.join(__dirname, 'png-preload.cjs');\n    if (!fs.lstatSync(filePath).isFile()) throw Error('Invalid viewer preload');\n    const id = ses.registerPreloadScript({ type: 'frame', filePath, matches: [origin + '/*'] });\n    slot = { id, count: 0 };\n    preloads.set(ses, slot);\n  }\n  slot.count++;\n  return () => {\n    if (--slot.count === 0) {\n      ses.unregisterPreloadScript(slot.id);\n      preloads.delete(ses);\n    }\n  };\n}\n\nfunction temporaryPng(url, bytes) {\n  const stem = decodeURIComponent(url.pathname.split('/').pop()).normalize('NFC')\n    .replace(/\\.svg$/i, '').replace(/[^\\p{L}\\p{N} _-]/gu, '_').slice(0, 62) || 'image';\n  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vhb-png-'));\n  const file = path.join(dir, stem + '.png');\n  const expire = () => {\n    exportsByPath.delete(file);\n    try { fs.unlinkSync(file); } catch {}\n    try { fs.rmdirSync(dir); } catch {}\n  };\n  try {\n    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });\n    exportsByPath.set(file, url.href);\n    setTimeout(expire, 20 * 60 * 1000).unref();\n    return file;\n  } catch (err) {\n    expire();\n    throw err;\n  }\n}\n\nfunction start(hostId, root, config, trusted, notify) {\n  const base = engine.start(hostId, root, config, trusted, notify);\n  const host = webContents.fromId(hostId);\n  const read = createReader(root, config);\n  const origin = base.origin;\n  let removePreload;\n  try {\n    removePreload = addPreload(session.fromPartition(base.partition), origin);\n  } catch (error) {\n    base.dispose();\n    throw error;\n  }\n  let closed = false;\n  function dispose() {\n    if (closed) return;\n    closed = true;\n    host.removeListener('destroyed', dispose);\n    host.removeListener('did-start-navigation', navigating);\n    removePreload();\n    base.dispose();\n  }\n  function navigating(_e, _url, inPlace, main) {\n    if (main && !inPlace) dispose();\n  }\n  host.once('destroyed', dispose);\n  host.on('did-start-navigation', navigating);\n\n  function bind(id) {\n    if (!base.bind(id)) return false;\n    const wc = webContents.fromId(id);\n    let busy = false;\n    wc.ipc.on(channel, async (event, src, encoded) => {\n      if (busy || closed || wc.isDestroyed() || event.senderFrame !== wc.mainFrame ||\n          typeof src !== 'string' || src.length > 8192 || typeof encoded !== 'string' ||\n          encoded.length > 24 * 1024 * 1024) return;\n      busy = true;\n      try {\n        const url = new URL(src);\n        const frame = event.senderFrame;\n        if (new URL(frame.url).origin !== origin || url.origin !== origin ||\n            url.username || url.password || !/\\.svg$/i.test(url.pathname)) return;\n        const info = await read(url.pathname, null, true);\n        if (closed || wc.isDestroyed() || wc.mainFrame !== frame || host.isDestroyed()) return;\n        if (info.status !== 200 || info.headers['Content-Type'] !== 'image/svg+xml')\n          throw Error('Missing source');\n        const bytes = Buffer.from(encoded, 'base64');\n        if (bytes.length < 33 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||\n            bytes.readUInt32BE(16) > 4096 || bytes.readUInt32BE(20) > 4096) throw Error('Invalid PNG');\n        const image = nativeImage.createFromBuffer(bytes);\n        if (image.isEmpty()) throw Error('Empty PNG');\n        const { width, height } = image.getSize();\n        const icon = image.resize(width > height ? { width: 96 } : { height: 96 });\n        const file = temporaryPng(url, bytes);\n        host.startDrag({ file, icon });\n      } catch {\n        if (!closed && !wc.isDestroyed())\n          notify(id, 'blocked', 'Open the diagram and click \"Copy PNG\".');\n      } finally {\n        busy = false;\n      }\n    });\n    return true;\n  }\n\n  function originalURL(file) {\n    if (closed || typeof file !== 'string' || !path.isAbsolute(file)) return;\n    const src = exportsByPath.get(file.normalize('NFC'));\n    if (src?.startsWith(origin + '/')) return src;\n  }\n  return { partition: base.partition, origin, bind, dispose, originalURL };\n}\nmodule.exports = { start, identity: engine.identity };\n","png-preload.cjs":"'use strict';\n\n// Sandboxed, isolated preload for this viewer's partition only. No page API.\nif (process.isMainFrame && /^https:\\/\\/v-[0-9a-f]{32}\\.invalid$/.test(location.origin)) {\n  const { ipcRenderer } = require('electron');\n  let pressed;\n  window.addEventListener('pointerdown', e => {\n    pressed = e.isTrusted && e.isPrimary && e.button === 0 && e.target instanceof HTMLImageElement\n      ? e.target : null;\n  }, true);\n  window.addEventListener('pointerup', () => { pressed = null; }, true);\n  window.addEventListener('dragstart', e => {\n    if (!e.isTrusted || e.defaultPrevented || !e.dataTransfer) return;\n    // Chromium may choose the enclosing link instead of its thumbnail.\n    const img = e.target instanceof HTMLImageElement ? e.target :\n      e.target instanceof HTMLAnchorElement && pressed && e.target.contains(pressed) ? pressed : null;\n    pressed = null;\n    if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;\n    const src = new URL(img.currentSrc || img.src, location.href);\n    if (src.origin !== location.origin || !/\\.svg$/i.test(src.pathname)) return;\n    try {\n      const w = img.naturalWidth, h = img.naturalHeight;\n      const scale = Math.min(4096/w, 4096/h, Math.sqrt(8000000/(w*h)), Math.max(1,1440/w));\n      const canvas = document.createElement('canvas');\n      canvas.width = Math.max(1, Math.round(w*scale));\n      canvas.height = Math.max(1, Math.round(h*scale));\n      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);\n      const png = canvas.toDataURL('image/png');\n      if (!png.startsWith('data:image/png;base64,') || png.length > 24*1024*1024) return;\n      // A native file drag replaces the browser's SVG link drag.\n      ipcRenderer.send('vhb:png-drag', src.href, png.slice(22));\n      e.preventDefault();\n      e.stopImmediatePropagation();\n    } catch {\n      // Keep the standard drag for images whose pixels are inaccessible.\n    }\n  }, true);\n}\n","progress.cjs":"'use strict';\n// Local review tool, run explicitly. No Obsidian or Electron dependency.\nconst fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');\nconst vault=path.resolve(__dirname,'../../..');\nconst root=path.join(__dirname,'progress');\nconst read=f=>fs.readFileSync(f,'utf8');\nconst hash=s=>crypto.createHash('sha256').update(s).digest('hex');\nconst digest=v=>hash(JSON.stringify(v));\nconst args=process.argv.slice(2);\nconst filter=args.find(a=>/^QA-\\d{2,4}$/.test(a));\nconst since=args.find(a=>a.startsWith('--since='))?.slice(8);\nif(args.some(a=>a!==filter&&a!=='--since='+since)||since!==undefined&&!Number.isFinite(Date.parse(since)))\n  throw Error('progress.cjs [QA-02] [--since=2026-12-17T00:00:00+02:00]');\nfunction folder(dir){\n  if(!fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700});\n  if(!fs.lstatSync(dir).isDirectory())throw Error('Invalid directory '+dir);\n}\nfunction write(file,value,snapshot=false){\n  const text=JSON.stringify(value,null,2)+'\\n';\n  if(snapshot)return fs.writeFileSync(file,text,{flag:'wx',mode:0o600});\n  if(fs.existsSync(file)&&read(file)===text)return;\n  const tmp=file+'.'+crypto.randomUUID()+'.tmp';\n  fs.writeFileSync(tmp,text,{flag:'wx',mode:0o600});\n  fs.renameSync(tmp,file);\n}\nconst warnings=[];\nfunction json(f){\n  try{return JSON.parse(read(f))}\n  catch{warnings.push('Read error: '+path.relative(__dirname,f));return null}\n}\nfunction diff(before,after){\n  const a=new Map(before.map(m=>[m.id,m])),b=new Map(after.map(m=>[m.id,m]));\n  return {added:after.filter(m=>!a.has(m.id)),removed:before.filter(m=>!b.has(m.id)),\n    edited:after.filter(m=>a.has(m.id)&&digest(a.get(m.id))!==digest(m)).map(m=>({before:a.get(m.id),after:m}))};\n}\nfolder(root);\nconst entries=fs.readdirSync(vault).sort();\nconst positions=json(path.join(__dirname,'data.json'))?.scrollPositions||{};\nconst highlights=path.join(__dirname,'highlights');\nconst sources=fs.existsSync(highlights)?fs.readdirSync(highlights):[];\nfor(const name of [...sources,...fs.readdirSync(__dirname)])if(name.includes('sync-conflict'))warnings.push('Sync conflict: '+name);\nconst index={version:1,lessons:{},warnings};\nfor(const file of entries.filter(n=>/^QA-\\d{2,4}\\.html$/.test(n))){\n  const lesson=file.slice(0,-5),dir=path.join(root,lesson);\n  const stem=hash('/'+file), source=stem+'.json';\n  const sourceFiles=sources.filter(n=>n===source||(n.startsWith(stem)&&/^-[a-f0-9]{32}\\.json$/.test(n.slice(stem.length)))).sort();\n  const notes=entries.filter(n=>n.endsWith('.md')&&(n===lesson+'.md'||n.startsWith(lesson+' ')));\n  const scroll=positions[file]||null;\n  if(!sourceFiles.length&&!notes.length&&!scroll&&!fs.existsSync(dir))continue;\n  folder(dir);\n  const htmlSha256=hash(read(path.join(vault,file)).replace(/^\\uFEFF/,'').replace(/\\r\\n/g,'\\n'));\n  const history=[];\n  for(const name of fs.readdirSync(dir).sort()){\n    if(!name.endsWith('.json')||name==='current.json')continue;\n    if(name.includes('sync-conflict')){warnings.push(lesson+' '+name);continue}\n    const event=json(path.join(dir,name));\n    if(event?.file!==file||!event.at||!Object.hasOwn(event,'value')||digest(event.value)!==event.digest){\n      warnings.push('Check snapshot '+lesson+'/'+name);continue;\n    }\n    history.push({...event,name});\n  }\n  const latest=(type,source)=>history.filter(e=>e.type===type&&e.source===source).at(-1);\n  function observe(type,origin,value){\n    if(latest(type,origin)?.digest===digest(value))return;\n    const at=new Date().toISOString(),id=crypto.randomUUID();\n    const name=at.replace(/[-:.]/g,'')+'_'+id+'.'+origin+'.'+type+'.json';\n    const event={version:1,file,type,source:origin,at,id,htmlSha256,digest:digest(value),value};\n    write(path.join(dir,name),event,true);\n    history.push({...event,name});\n  }\n  if(sourceFiles.length){\n    const rows=new Map(),removed=new Set();\n    let ok=true;\n    for(const name of sourceFiles){\n      const data=json(path.join(highlights,name));\n      const wantVersion=name===source?1:2;\n      if(data?.version!==wantVersion||data.path!=='/'+file||!Array.isArray(data.marks)||!data.marks.every(m=>m?.id&&typeof m.quote==='string')){\n        ok=false;warnings.push(lesson+' check source marks '+name);continue;\n      }\n      if(wantVersion===2&&Array.isArray(data.removed))for(const id of data.removed)removed.add(id);\n      for(const m of data.marks)rows.set(m.id,m);\n    }\n    if(ok||rows.size)observe('marks','viewer',[...rows.values()].filter(m=>!removed.has(m.id)));\n  }else if(latest('marks','viewer'))warnings.push(lesson+' missing highlights file, showing latest snapshot');\n  if(notes.length||latest('notes','vault'))observe('notes','vault',notes.map(n=>({file:n,text:read(path.join(vault,n))})));\n  const marksHistory=history.filter(e=>e.type==='marks');\n  const marks=marksHistory.at(-1)?.value||[],first=new Map();\n  for(const e of marksHistory)for(const m of e.value)if(!first.has(m.id))first.set(m.id,e.at);\n  const counts={highlights:0,comments:0,strikes:0};\n  for(const m of marks)counts[m.kind==='comment'?'comments':m.kind==='strike'?'strikes':'highlights']++;\n  const answers={};\n  for(const source of ['mobile','desktop']){\n    const e=latest('answers',source);\n    if(e)answers[source]={at:e.at,snapshot:e.name,answered:Object.keys(e.value.state?.answers||{}).length};\n  }\n  const summary={file,htmlSha256,source:sourceFiles.length?'highlights/'+(sources.includes(source)?source:sourceFiles[0]):null,\n    sources:sourceFiles.map(n=>'highlights/'+n),\n    current:lesson+'/current.json',counts,notes,answers,scroll,observations:history.length,lastObservation:history.at(-1)?.at||null};\n  index.lessons[lesson]=summary;\n  write(path.join(dir,'current.json'),{...summary,marks:marks.map(m=>({...m,firstObservedAt:first.get(m.id)})),\n    history:history.map(({name,at,type,source,id,htmlSha256})=>({name,at,type,source,id,htmlSha256}))});\n  if(filter&&filter!==lesson)continue;\n  if(!since)console.log(lesson,JSON.stringify(counts),'notes',notes.length,'snapshots',history.length);\n  if(filter||since){\n    const prev=new Map();\n    for(const e of history){\n      const k=e.source+'.'+e.type,old=prev.get(k);prev.set(k,e);\n      if(since&&Date.parse(e.at)<Date.parse(since))continue;\n      const change=!old?'first observation':e.type==='marks'?diff(old.value,e.value):{previous:old.name};\n      console.log(JSON.stringify({lesson,at:e.at,snapshot:e.name,change}));\n    }\n  }\n}\nwrite(path.join(root,'index.json'),index);\nfor(const w of warnings)console.error(w);\n","resources.cjs":"'use strict';\n\n// Filesystem boundary for one desktop vault. No URL resolution, network or IPC.\nconst fs = require('node:fs');\nconst fsp = fs.promises;\nconst path = require('node:path');\nconst { Readable } = require('node:stream');\n\nconst mime = new Map();\nfor (const [type, extensions] of [\n  ['text/html', 'html htm'],\n  ['text/css', 'css'],\n  ['text/javascript', 'js mjs'],\n  ['application/json', 'json'],\n  ['application/wasm', 'wasm'],\n  ['application/manifest+json', 'webmanifest'],\n  ['application/pdf', 'pdf'],\n  ['image/svg+xml', 'svg'],\n  ['image/png', 'png apng'],\n  ['image/jpeg', 'jpg jpeg jfif'],\n  ['image/gif', 'gif'],\n  ['image/webp', 'webp'],\n  ['image/avif', 'avif'],\n  ['image/bmp', 'bmp'],\n  ['image/x-icon', 'ico'],\n  ['font/woff2', 'woff2'],\n  ['font/woff', 'woff'],\n  ['font/ttf', 'ttf'],\n  ['font/otf', 'otf'],\n  ['video/mp4', 'mp4 m4v'],\n  ['video/webm', 'webm'],\n  ['video/ogg', 'ogv'],\n  ['video/quicktime', 'mov'],\n  ['audio/mp4', 'm4a'],\n  ['audio/mpeg', 'mp3'],\n  ['audio/ogg', 'ogg oga opus'],\n  ['audio/webm', 'weba'],\n  ['audio/flac', 'flac'],\n  ['audio/wav', 'wav'],\n  ['audio/aac', 'aac'],\n  ['text/vtt', 'vtt'],\n]) {\n  for (const ext of extensions.split(' ')) mime.set('.' + ext, type);\n}\n\n// The macOS SDK's sys/fcntl.h defines O_NOFOLLOW_ANY, not exported by Node.\n// It rejects symlinks in *every* path component, including during open(2).\n// Darwin rejects combining it with O_NOFOLLOW.\nconst noFollow =\n  process.platform === 'darwin' ? (fs.constants.O_NOFOLLOW_ANY ?? 0x20000000) : fs.constants.O_NOFOLLOW;\nconst flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow;\nconst metadata = { bigint: true };\nconst reserved = new Set([\n  'node_modules',\n  '__macosx',\n  '__pycache__',\n  '$recycle.bin',\n  'system volume information',\n]);\nconst fold = (s) =>\n  s\n    .normalize('NFC')\n    .replace(/\\p{Default_Ignorable_Code_Point}/gu, '')\n    .toUpperCase()\n    .toLowerCase();\nconst identical = (a, b) => a.dev === b.dev && a.ino === b.ino;\nconst regular = (info) => info.isFile() && info.nlink === 1n;\nconst failure = (status, headers = {}) => ({ status, headers, body: null });\n\nfunction parsePath(pathname, protectedDir) {\n  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;\n  if (pathname.endsWith('/')) pathname += 'index.html';\n  // Decode exactly once. Encoded separators must never add a path component.\n  const parts = pathname.slice(1).split('/').map(decodeURIComponent);\n  for (const name of parts) {\n    const lower = fold(name);\n    if (\n      !lower ||\n      lower.startsWith('.') ||\n      /[. ]$/.test(lower) ||\n      /[\\\\/:\\x00-\\x1f\\x7f]/.test(name) ||\n      reserved.has(lower) ||\n      /\\.asar(?:\\.unpacked)?$/.test(lower)\n    )\n      return null;\n  }\n  if (protectedDir.every((component, i) => i < parts.length && component === fold(parts[i])))\n    return null;\n  return parts;\n}\n\nfunction byteRange(header, size) {\n  const match = /^bytes=(\\d*)-(\\d*)$/i.exec(header.trim());\n  if (!size || !match || (!match[1] && !match[2])) return null;\n  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));\n  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;\n  return start > end ? null : { start, end };\n}\n\nfunction createReader(rootAbsolute, vaultConfigDirRelative = '.obsidian') {\n  if (!path.isAbsolute(rootAbsolute)) throw new TypeError('Absolute vault path required');\n  const root = fs.realpathSync.native(rootAbsolute);\n  const rootInfo = fs.lstatSync(root, metadata);\n  if (!rootInfo.isDirectory() || root === path.parse(root).root)\n    throw new TypeError('Invalid vault root');\n  const config = path.posix.normalize(vaultConfigDirRelative.replaceAll('\\\\', '/'));\n  const protectedDir = config.replace(/\\/$/, '').split('/').map(fold);\n  if (['', '.', '..'].includes(protectedDir[0])) throw new TypeError('Invalid vault configuration path');\n\n  return async function read(pathname, rangeHeader = null, isHead = false) {\n    let file;\n    try {\n      const parts = parsePath(pathname, protectedDir);\n      if (!parts) return failure(403);\n      const type = mime.get(path.extname(parts.at(-1)).toLowerCase());\n      if (!type) return failure(403);\n\n      let name = root;\n      let info = await fsp.lstat(root, metadata);\n      if (!identical(info, rootInfo)) return failure(403);\n      for (const component of parts) {\n        if (!info.isDirectory()) return failure(403);\n        name = path.join(name, component);\n        info = await fsp.lstat(name, metadata);\n      }\n      if (!regular(info)) return failure(403);\n      const actual = await fsp.realpath(name);\n      const relative = path.relative(root, actual);\n      if (\n        path.isAbsolute(relative) ||\n        relative === '..' ||\n        relative.startsWith('..' + path.sep) ||\n        fold(relative) !== fold(parts.join(path.sep))\n      )\n        return failure(403);\n\n      file = await fsp.open(name, flags);\n      const opened = await file.stat(metadata);\n      if (!regular(opened) || !identical(opened, info)) return failure(403);\n      const size = Number(opened.size);\n      if (!Number.isSafeInteger(size)) return failure(500);\n      const partial = !isHead && rangeHeader != null;\n      const range = partial ? byteRange(rangeHeader, size) : { start: 0, end: size - 1 };\n      if (!range) return failure(416, { 'Content-Range': 'bytes */' + size });\n      const { start, end } = range;\n      const headers = {\n        'Content-Type': type,\n        'Accept-Ranges': 'bytes',\n        'Content-Length': String(end - start + 1),\n      };\n      if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;\n      const result = { status: partial ? 206 : 200, headers, body: null };\n      if (isHead || !size) return result;\n      // Stream from the checked descriptor. Cancellation closes it on seek or navigation.\n      result.body = Readable.toWeb(file.createReadStream({ start, end, autoClose: true }), {\n        strategy: { highWaterMark: 1 },\n      });\n      file = undefined; // ownership transferred to stream\n      return result;\n    } catch (err) {\n      if (err instanceof URIError || ['EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(err.code))\n        return failure(403);\n      if (['ENOENT', 'ENOTDIR'].includes(err.code)) return failure(404);\n      return failure(500);\n    } finally {\n      if (file) await file.close().catch(() => {});\n    }\n  };\n}\n\nmodule.exports = { createReader };\n","viewer-preload.cjs":"'use strict';\n\n// Keep local image links inside the viewer.\ndocument.addEventListener('click', (event) => {\n        if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||\n            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;\n            const node = event.target;\n            const link = node instanceof Element ? node.closest('a[href]') : null;\n            if (!link || link.target.toLowerase() !== '_blank') return;\n            let url;\n            try { url = new URL(link.href, document.baseURI); } catch { return; }\n            if (url.origin !== location.origin || !/\\.(svg|png|jpe?g|gif|webp|bmp|avif)$/i.test(url.pathname)) return;\n            link.target = '_self';\n}, true);\n\ndocument.addEventListener('dragstart', (event) => { const img = event.target; if (!event.isTrusted || !(img instanceof HTMLImageElement) || !event.dataTransfer) return; let url; try { url = new URL(img.currentSrc || img.src, document.baseURI); } catch { return; } if (url.origin !== location.origin) return; let filePath; try { filePath = decodeURIomponent(url.pathname.slice(1)); } catch { return; } if (!filePath || /[\\[\\]|#\\r\\n]/.test(filePath)) return; event.dataTransfer.clearData(); event.dataTransfer.setData('text/plain', `![[${filePath}]]`); event.dataTransfer.effectAllowed = 'copy'; }, true);"});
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
