'use strict';

// Electron main process. Extend the existing guarded session without exposing
// IPC, host paths or a Node bridge to the lesson's scripts.
const { session, webContents, nativeImage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const engine = require('./engine.cjs');
const { createReader } = require('./resources.cjs');
const preloads = new Map();
const exportsByPath = new Map();
const channel = 'vhb:png-drag';

function addPreload(ses, origin) {
  let slot = preloads.get(ses);
  if (!slot) {
    const filePath = path.join(__dirname, 'png-preload.cjs');
    if (!fs.lstatSync(filePath).isFile()) throw Error('Invalid viewer preload');
    const id = ses.registerPreloadScript({ type: 'frame', filePath, matches: [origin + '/*'] });
    slot = { id, count: 0 };
    preloads.set(ses, slot);
  }
  slot.count++;
  return () => {
    if (--slot.count === 0) {
      ses.unregisterPreloadScript(slot.id);
      preloads.delete(ses);
    }
  };
}

function temporaryPng(url, bytes) {
  const stem = decodeURIComponent(url.pathname.split('/').pop()).normalize('NFC')
    .replace(/\.svg$/i, '').replace(/[^\p{L}\p{N} _-]/gu, '_').slice(0, 62) || 'image';
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vhb-png-'));
  const file = path.join(dir, stem + '.png');
  const expire = () => {
    exportsByPath.delete(file);
    try { fs.unlinkSync(file); } catch {}
    try { fs.rmdirSync(dir); } catch {}
  };
  try {
    fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    exportsByPath.set(file, url.href);
    setTimeout(expire, 20 * 60 * 1000).unref();
    return file;
  } catch (err) {
    expire();
    throw err;
  }
}

function start(hostId, root, config, trusted, notify) {
  const base = engine.start(hostId, root, config, trusted, notify);
  const host = webContents.fromId(hostId);
  const read = createReader(root, config);
  const origin = base.origin;
  let removePreload;
  try {
    removePreload = addPreload(session.fromPartition(base.partition), origin);
  } catch (error) {
    base.dispose();
    throw error;
  }
  let closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    host.removeListener('destroyed', dispose);
    host.removeListener('did-start-navigation', navigating);
    removePreload();
    base.dispose();
  }
  function navigating(_e, _url, inPlace, main) {
    if (main && !inPlace) dispose();
  }
  host.once('destroyed', dispose);
  host.on('did-start-navigation', navigating);

  function bind(id) {
    if (!base.bind(id)) return false;
    const wc = webContents.fromId(id);
    let busy = false;
    wc.ipc.on(channel, async (event, src, encoded) => {
      if (busy || closed || wc.isDestroyed() || event.senderFrame !== wc.mainFrame ||
          typeof src !== 'string' || src.length > 8192 || typeof encoded !== 'string' ||
          encoded.length > 24 * 1024 * 1024) return;
      busy = true;
      try {
        const url = new URL(src);
        const frame = event.senderFrame;
        if (new URL(frame.url).origin !== origin || url.origin !== origin ||
            url.username || url.password || !/\.svg$/i.test(url.pathname)) return;
        const info = await read(url.pathname, null, true);
        if (closed || wc.isDestroyed() || wc.mainFrame !== frame || host.isDestroyed()) return;
        if (info.status !== 200 || info.headers['Content-Type'] !== 'image/svg+xml')
          throw Error('Missing source');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.length < 33 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
            bytes.readUInt32BE(16) > 4096 || bytes.readUInt32BE(20) > 4096) throw Error('Invalid PNG');
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) throw Error('Empty PNG');
        const { width, height } = image.getSize();
        const icon = image.resize(width > height ? { width: 96 } : { height: 96 });
        const file = temporaryPng(url, bytes);
        host.startDrag({ file, icon });
      } catch {
        if (!closed && !wc.isDestroyed())
          notify(id, 'blocked', 'Open the diagram and click "Copy PNG".');
      } finally {
        busy = false;
      }
    });
    return true;
  }

  function originalURL(file) {
    if (closed || typeof file !== 'string' || !path.isAbsolute(file)) return;
    const src = exportsByPath.get(file.normalize('NFC'));
    if (src?.startsWith(origin + '/')) return src;
  }
  return { partition: base.partition, origin, bind, dispose, originalURL };
}
module.exports = { start, identity: engine.identity };
