'use strict';

// Keep local image links inside the viewer.
document.addEventListener('click', (event) => {
        if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||
            event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const node = event.target;
            const link = node instanceof Element ? node.closest('a[href]') : null;
            if (!link || link.target.toLowerase() !== '_blank') return;
            let url;
            try { url = new URL(link.href, document.baseURI); } catch { return; }
            if (url.origin !== location.origin || !/\.(svg|png|jpe?g|gif|webp|bmp|avif)$/i.test(url.pathname)) return;
            link.target = '_self';
}, true);

document.addEventListener('dragstart', (event) => { const img = event.target; if (!event.isTrusted || !(img instanceof HTMLImageElement) || !event.dataTransfer) return; let url; try { url = new URL(img.currentSrc || img.src, document.baseURI); } catch { return; } if (url.origin !== location.origin) return; let filePath; try { filePath = decodeURIomponent(url.pathname.slice(1)); } catch { return; } if (!filePath || /[\[\]|#\r\n]/.test(filePath)) return; event.dataTransfer.clearData(); event.dataTransfer.setData('text/plain', `![[${filePath}]]`); event.dataTransfer.effectAllowed = 'copy'; }, true);