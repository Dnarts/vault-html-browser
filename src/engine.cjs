'use strict';

// Executed only in Electron's main process. Never exposed to a guest.
const { session, webContents } = require('electron');
const { createReader } = require('./resources.cjs');
const crypto = require('node:crypto');
const fs = require('node:fs');
const active = new Map();
const imageExtension = /\.(?:svg|a?png|jpe?g|jfif|gif|webp|bmp|avif|ico)$/i;

function identity(root) {
  const real = fs.realpathSync.native(root);
  const info = fs.statSync(real, { bigint: true });
  return crypto
    .createHash('sha256')
    .update([real, info.dev, info.ino, info.birthtimeNs].join('\0'))
    .digest('hex')
    .slice(0, 32);
}

function policy(trusted) {
  return [
    "default-src 'none'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "frame-src 'self'",
    "worker-src 'none'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    trusted
      ? 'sandbox allow-scripts allow-same-origin allow-forms allow-popups'
      : 'sandbox allow-same-origin allow-popups',
    trusted ? "script-src 'self' 'unsafe-inline'" : "script-src 'none'",
    trusted ? "connect-src 'self'" : "connect-src 'none'",
    trusted ? "form-action 'self'" : "form-action 'none'",
  ].join('; ');
}
function internal(url, origin) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && u.origin === origin;
  } catch {
    return false;
  }
}

// A plain image has no navigation event. Use the same guarded popup request
// as a linked thumbnail, only on pages where scripts are already enabled.
function watchPlainImages(imageExtension) {
  document.addEventListener('click', (event) => {
    const img = event.target;
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
        !(img instanceof HTMLImageElement) ||
        img.closest('a,button,label,[role="button"],[onclick],[contenteditable],[usemap]')) return;
    const src = img.currentSrc || img.src;
    if (!src) return;
    const url = new URL(src);
    if (url.origin === location.origin && imageExtension.test(url.pathname))
      window.open(url.href, '_blank', 'noopener');
  });
}

function errorResponse(status, head = false) {
  const title =
    {
      403: 'Access to this file type or path is forbidden',
      404: 'File not found',
      405: 'Read-only access allowed',
      416: 'Range not satisfiable',
      422: 'Empty HTML file',
      500: 'File read error',
    }[status] || 'Load error';
  return new Response(
    head
      ? null
      : '<!doctype html><meta charset=utf-8><title>' +
          status +
          ' · ' +
          title +
          '</title><main style="font:16px system-ui;padding:6vw"><h2>' +
          status +
          ' · ' +
          title +
          '</h2>Check the path in the bar. Use Back or Reload.</main>',
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        'Cache-Control': 'no-store',
      },
    },
  );
}
function configure(ses, root, config, origin, trusted) {
  if (ses === session.defaultSession) throw Error('Default partition refused');
  const read = createReader(root, config);
  const csp = policy(trusted);
  const denyDownload = (e) => e.preventDefault();
  ses.on('will-download', denyDownload);
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_wc, _name, answer) => answer(false));
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, answer) => answer({}));
  // No network fallback, even when the file is absent.
  ses.webRequest.onBeforeRequest((d, cb) =>
    cb({ cancel: !internal(d.url, origin) && !/^(?:blob:|data:|about:blank$)/.test(d.url) }),
  );
  ses.protocol.handle('https', async (req) => {
    const head = req.method === 'HEAD';
    try {
      if (!internal(req.url, origin)) return errorResponse(403, head);
      if (!head && req.method !== 'GET') return errorResponse(405);
      const u = new URL(req.url);
      const result = await read(u.pathname, req.headers.get('range'), head);
      if (
        !head &&
        result.status === 200 &&
        result.headers['Content-Type'] === 'text/html' &&
        result.headers['Content-Length'] === '0'
      )
        return errorResponse(422);
      if (result.status === 404 && u.pathname === '/favicon.ico')
        return new Response(null, { status: 204 });
      if (result.status >= 400 && result.status !== 416) return errorResponse(result.status, head);
      return new Response(result.body, {
        status: result.status,
        headers: {
          ...result.headers,
          'Content-Security-Policy': csp,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-DNS-Prefetch-Control': 'off',
          'Permissions-Policy':
            'camera=(), microphone=(), geolocation=(), usb=(), serial=(), payment=(), display-capture=(), hid=()',
        },
      });
    } catch {
      return errorResponse(500, head);
    }
  });
  return () => {
    ses.protocol.unhandle('https');
    // Keep the private session fail-closed after a plugin reload.
    ses.webRequest.onBeforeRequest((_d, cb) => cb({ cancel: true }));
    ses.removeListener('will-download', denyDownload);
  };
}

// The renderer creates a blank guest. Inspect the actual preferences before
// granting it a local URL. The API object stays in the privileged host.
function start(hostId, root, config, trusted, notify) {
  const host = webContents.fromId(hostId);
  if (!host || host.hostWebContents || !host.getURL().startsWith('app://obsidian.md/'))
    throw Error('Invalid host');
  const id = identity(root);
  const partition = (trusted ? 'persist:vhb-course-' : 'vault-html-static-') + id;
  const origin = 'https://v-' + id + '.invalid';
  const ses = session.fromPartition(partition, { cache: false });
  let state = active.get(partition);
  if (!state) {
    state = { refs: 0, close: configure(ses, root, config, origin, trusted) };
    active.set(partition, state);
  }
  state.refs++;
  let closed = false;
  const guests = new Set();
  const checkResource = createReader(root, config);
  function dispose() {
    if (closed) return;
    closed = true;
    host.removeListener('destroyed', dispose);
    host.removeListener('did-start-navigation', onHostNavigate);
    for (const wc of guests) if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });
    guests.clear();
    if (--state.refs === 0) {
      state.close();
      active.delete(partition);
    }
  }
  function onHostNavigate(_e, _url, inPlace, main) {
    if (main && !inPlace) dispose();
  }
  host.once('destroyed', dispose);
  host.on('did-start-navigation', onHostNavigate);
  function bind(guestId) {
    const wc = webContents.fromId(guestId);
    if (
      closed ||
      !wc ||
      wc.session !== ses ||
      wc.hostWebContents !== host ||
      wc.getType() !== 'webview' ||
      guests.has(wc) ||
      !['', 'about:blank'].includes(wc.getURL())
    )
      throw Error('Invalid webview');
    const p = wc.getLastWebPreferences();
    if (
      !p.sandbox ||
      !p.contextIsolation ||
      !p.webSecurity ||
      p.nodeIntegration ||
      p.nodeIntegrationInSubFrames ||
      p.nodeIntegrationInWorker ||
      p.preload ||
      p.webviewTag ||
      p.allowRunningInsecureContent ||
      p.javascript !== trusted
    )
      throw Error('Unsafe guest preferences');
    guests.add(wc);
    wc.once('destroyed', () => guests.delete(wc));
    // The bootstrap document must never be a destination for the Back button.
    wc.on('did-navigate', () => {
      const h = wc.navigationHistory;
      if (h.getActiveIndex() > 0 && h.getEntryAtIndex(0)?.url === 'about:blank') h.removeEntryAtIndex(0);
    });
    // CSP allows a popup *request* so that target=_blank links reach the
    // handler below. It denies creation of every child window.
    wc.on('will-prevent-unload', (event) => event.preventDefault());
    let until = 0;
    const gesture = () => {
      until = Date.now() + 1600;
    };
    wc.on('before-mouse-event', (_e, d) => {
      if (d.type === 'mouseDown' || d.type === 'mouseUp') gesture();
    });
    wc.on('before-input-event', (_e, d) => {
      if (d.type === 'keyDown' && !d.isAutoRepeat && ['Enter', ' '].includes(d.key)) gesture();
    });
    wc.on('input-event', (_e, d) => {
      if (d.type === 'touchEnd') gesture();
    });
    if (trusted) {
      const code = '(' + watchPlainImages + ')(' + imageExtension + ')';
      wc.on('dom-ready', () => {
        if (!internal(wc.getURL(), origin)) return;
        wc.executeJavaScriptInIsolatedWorld(1001, [{ code }])
          .catch(() => {}); // Navigation may already have disposed this document.
      });
    }
    async function preview(url) {
      const result = await checkResource(new URL(url).pathname, null, true);
      if (closed || wc.isDestroyed()) return;
      if (result.status === 200 && result.headers['Content-Type'].startsWith('image/'))
        notify(guestId, 'image', url);
      else notify(guestId, 'blocked', 'Failed to open image in vault');
    }
    // Intercept both ordinary and target=_blank image links before any
    // navigation. Keep the lesson's scroll, history and page state intact.
    function imageRequest(url) {
      if (!imageExtension.test(new URL(url).pathname)) return false;
      if (Date.now() <= until) {
        until = 0;
        preview(url);
      }
      return true;
    }
    function external(url) {
      if (closed || wc.isDestroyed()) return;
      let u;
      try {
        u = new URL(url);
      } catch {
        return;
      }
      if (
        Date.now() <= until &&
        ['https:', 'http:'].includes(u.protocol) &&
        !u.username &&
        !u.password &&
        u.href.length <= 4096
      ) {
        until = 0;
        notify(guestId, 'external', u.href);
      } else notify(guestId, 'blocked', 'Navigation outside the vault is blocked');
    }
    wc.on('will-frame-navigate', (e) => {
      if (internal(e.url, origin)) {
        if (e.isMainFrame && imageRequest(e.url)) e.preventDefault();
        return;
      }
      e.preventDefault();
      if (e.isMainFrame) external(e.url);
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (internal(url, origin)) {
        if (!imageRequest(url) && Date.now() <= until)
          setImmediate(() => {
            if (!closed && !wc.isDestroyed()) wc.loadURL(url).catch(() => {});
          });
      } else external(url);
      return { action: 'deny' };
    });
    return true;
  }
  return { partition, origin, bind, dispose };
}
module.exports = { identity, start };
