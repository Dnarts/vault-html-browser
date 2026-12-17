'use strict';

// The top-level viewer session adds a private, document-scoped annotation store
// to the existing browser and native image drag handlers.
const { session, webContents } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const browser = require('./png-drag.cjs');
const channel = 'vhb:highlights';
const partitions = new Map();
const directory = path.join(__dirname, 'highlights');
const limit = 4 * 1024 * 1024;

function documentKey(href, origin) {
  const u = new URL(href);
  if (u.origin !== origin || u.username || u.password) throw Error('Wrong origin');
  const name = decodeURIComponent(u.pathname).normalize('NFC');
  if (name.endsWith('/')) return name + 'index.html';
  if (!/\.html?$/i.test(name)) throw Error('Not an HTML page');
  return name;
}

function validate(items) {
  if (!Array.isArray(items) || items.length > 5000) throw Error('Invalid annotations');
  const ids = new Set();
  return items.map(({id, start, quote, prefix, suffix, kind, note}) => {
    if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || ids.has(id) ||
        !Number.isSafeInteger(start) || start < 0 || typeof quote !== 'string' ||
        !quote.trim() || quote.length > 65536 || typeof prefix !== 'string' ||
        prefix.length > 64 || typeof suffix !== 'string' || suffix.length > 64) {
      throw Error('Invalid annotation');
    }
    ids.add(id);
    // Old files have no kind. Keep their yellow highlights byte-compatible.
    const base = {id, start, quote, prefix, suffix};
    if (kind === undefined) return base;
    if (kind === 'strike') return {...base, kind};
    if (kind === 'comment' && typeof note === 'string' && note.trim() && note.length <= 8000)
      return {...base, kind, note};
    throw Error('Invalid annotation type or comment');
  });
}

function fileFor(key) {
  return path.join(directory, crypto.createHash('sha256').update(key).digest('hex') + '.json');
}
function read(key) {
  const file = fileFor(key);
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid storage folder');
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw Error('Invalid file');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.version !== 1 || data.path !== key) throw Error('Unexpected format');
    return validate(data.marks);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}
function save(key, marks) {
  const data = JSON.stringify({version:1, path:key, marks});
  if (Buffer.byteLength(data) > limit) throw Error('Annotations too large');
  fs.mkdirSync(directory, {recursive:true, mode:0o700});
  if (!fs.lstatSync(directory).isDirectory()) throw Error('Invalid storage folder');
  const file = fileFor(key);
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, data, {flag:'wx', mode:0o600, flush:true});
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

// Apply only this tab's changes. A stale tab must not erase marks made elsewhere.
function handle(wc, origin, isClosed, notify) {
  let previous, page;
  wc.ipc.handle(channel, (event, action, payload) => {
    try {
      if (isClosed() || wc.isDestroyed() || !event.senderFrame ||
          event.senderFrame !== wc.mainFrame) throw Error('Not the guest');
      const key = documentKey(event.senderFrame.url, origin);
      const current = read(key);
      let marks = current;
      if (action === 'save' && previous && page === key) {
        const next = validate(payload);
        const remaining = new Set(next.map(m => m.id));
        marks = validate([
          ...current.filter(m => !previous.has(m.id) || remaining.has(m.id)),
          ...next.filter(m => !previous.has(m.id))
        ]);
        save(key, marks);
        try { notify(wc.id, 'marks', JSON.stringify({file:key.slice(1),marks})); } catch {}
      } else if (action !== 'load') throw Error('Load before saving');
      page = key;
      previous = new Set(marks.map(m => m.id));
      return {ok:true, marks};
    } catch {
      // Never replace an unreadable annotation file with an empty list.
      return {ok:false};
    }
  });
}

function start(hostId, root, config, trusted, notify) {
  const base = browser.start(hostId, root, config, trusted, notify);
  const ses = session.fromPartition(base.partition);
  const host = webContents.fromId(hostId);
  let slot = partitions.get(ses);
  if (!slot) {
    try {
      const filePath = path.join(__dirname, 'highlights-preload.cjs');
      if (!fs.lstatSync(filePath).isFile()) throw Error('Invalid marker module');
      const id = ses.registerPreloadScript({type:'frame', filePath, matches:[base.origin + '/*']});
      slot = {id, references:0};
      partitions.set(ses, slot);
    } catch (error) {
      base.dispose();
      throw error;
    }
  }
  slot.references++;
  let closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    host.removeListener('destroyed', dispose);
    host.removeListener('did-start-navigation', navigating);
    if (--slot.references === 0) {
      ses.unregisterPreloadScript(slot.id);
      partitions.delete(ses);
    }
    base.dispose();
  }
  function navigating(_event, _url, inPlace, main) {
    if (main && !inPlace) dispose();
  }
  host.once('destroyed', dispose);
  host.on('did-start-navigation', navigating);
  function bind(id) {
    if (!base.bind(id)) return false;
    const wc = webContents.fromId(id);
    handle(wc, base.origin, () => closed, notify);
    if (!trusted) {
      // On Electron 43 static pages defer isolated preload callbacks until
      // the first isolated task. Wake the plugin only, leaving page JS off.
      wc.on('did-finish-load', () => {
        if (closed || wc.isDestroyed() || !wc.getURL().startsWith(base.origin+'/')) return;
        wc.executeJavaScriptInIsolatedWorld(1116, [{code:'void 0'}]).catch(()=>{});
      });
    }
    return true;
  }
  return {...base, bind, dispose};
}

module.exports = {start, identity:browser.identity};
