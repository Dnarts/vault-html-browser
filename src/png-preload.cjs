'use strict';

// Sandboxed, isolated preload for this viewer's partition only. No page API.
if (process.isMainFrame && /^https:\/\/v-[0-9a-f]{32}\.invalid$/.test(location.origin)) {
  const { ipcRenderer } = require('electron');
  let pressed;
  window.addEventListener('pointerdown', e => {
    pressed = e.isTrusted && e.isPrimary && e.button === 0 && e.target instanceof HTMLImageElement
      ? e.target : null;
  }, true);
  window.addEventListener('pointerup', () => { pressed = null; }, true);
  window.addEventListener('dragstart', e => {
    if (!e.isTrusted || e.defaultPrevented || !e.dataTransfer) return;
    // Chromium may choose the enclosing link instead of its thumbnail.
    const img = e.target instanceof HTMLImageElement ? e.target :
      e.target instanceof HTMLAnchorElement && pressed && e.target.contains(pressed) ? pressed : null;
    pressed = null;
    if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;
    const src = new URL(img.currentSrc || img.src, location.href);
    if (src.origin !== location.origin || !/\.svg$/i.test(src.pathname)) return;
    try {
      const w = img.naturalWidth, h = img.naturalHeight;
      const scale = Math.min(4096/w, 4096/h, Math.sqrt(8000000/(w*h)), Math.max(1,1440/w));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w*scale));
      canvas.height = Math.max(1, Math.round(h*scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      const png = canvas.toDataURL('image/png');
      if (!png.startsWith('data:image/png;base64,') || png.length > 24*1024*1024) return;
      // A native file drag replaces the browser's SVG link drag.
      ipcRenderer.send('vhb:png-drag', src.href, png.slice(22));
      e.preventDefault();
      e.stopImmediatePropagation();
    } catch {
      // Keep the standard drag for images whose pixels are inaccessible.
    }
  }, true);
}
