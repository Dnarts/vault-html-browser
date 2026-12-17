'use strict';

// Filesystem boundary for one desktop vault. No URL resolution, network or IPC.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { Readable } = require('node:stream');

const mime = new Map();
for (const [type, extensions] of [
  ['text/html', 'html htm'],
  ['text/css', 'css'],
  ['text/javascript', 'js mjs'],
  ['application/json', 'json'],
  ['application/wasm', 'wasm'],
  ['application/manifest+json', 'webmanifest'],
  ['application/pdf', 'pdf'],
  ['image/svg+xml', 'svg'],
  ['image/png', 'png apng'],
  ['image/jpeg', 'jpg jpeg jfif'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif'],
  ['image/bmp', 'bmp'],
  ['image/x-icon', 'ico'],
  ['font/woff2', 'woff2'],
  ['font/woff', 'woff'],
  ['font/ttf', 'ttf'],
  ['font/otf', 'otf'],
  ['video/mp4', 'mp4 m4v'],
  ['video/webm', 'webm'],
  ['video/ogg', 'ogv'],
  ['video/quicktime', 'mov'],
  ['audio/mp4', 'm4a'],
  ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg oga opus'],
  ['audio/webm', 'weba'],
  ['audio/flac', 'flac'],
  ['audio/wav', 'wav'],
  ['audio/aac', 'aac'],
  ['text/vtt', 'vtt'],
]) {
  for (const ext of extensions.split(' ')) mime.set('.' + ext, type);
}

// The macOS SDK's sys/fcntl.h defines O_NOFOLLOW_ANY, not exported by Node.
// It rejects symlinks in *every* path component, including during open(2).
// Darwin rejects combining it with O_NOFOLLOW.
const noFollow =
  process.platform === 'darwin' ? (fs.constants.O_NOFOLLOW_ANY ?? 0x20000000) : fs.constants.O_NOFOLLOW;
const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow;
const metadata = { bigint: true };
const reserved = new Set([
  'node_modules',
  '__macosx',
  '__pycache__',
  '$recycle.bin',
  'system volume information',
]);
const fold = (s) =>
  s
    .normalize('NFC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .toUpperCase()
    .toLowerCase();
const identical = (a, b) => a.dev === b.dev && a.ino === b.ino;
const regular = (info) => info.isFile() && info.nlink === 1n;
const failure = (status, headers = {}) => ({ status, headers, body: null });

function parsePath(pathname, protectedDir) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  if (pathname.endsWith('/')) pathname += 'index.html';
  // Decode exactly once. Encoded separators must never add a path component.
  const parts = pathname.slice(1).split('/').map(decodeURIComponent);
  for (const name of parts) {
    const lower = fold(name);
    if (
      !lower ||
      lower.startsWith('.') ||
      /[. ]$/.test(lower) ||
      /[\\/:\x00-\x1f\x7f]/.test(name) ||
      reserved.has(lower) ||
      /\.asar(?:\.unpacked)?$/.test(lower)
    )
      return null;
  }
  if (protectedDir.every((component, i) => i < parts.length && component === fold(parts[i])))
    return null;
  return parts;
}

function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!size || !match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start > end ? null : { start, end };
}

function createReader(rootAbsolute, vaultConfigDirRelative = '.obsidian') {
  if (!path.isAbsolute(rootAbsolute)) throw new TypeError('Absolute vault path required');
  const root = fs.realpathSync.native(rootAbsolute);
  const rootInfo = fs.lstatSync(root, metadata);
  if (!rootInfo.isDirectory() || root === path.parse(root).root)
    throw new TypeError('Invalid vault root');
  const config = path.posix.normalize(vaultConfigDirRelative.replaceAll('\\', '/'));
  const protectedDir = config.replace(/\/$/, '').split('/').map(fold);
  if (['', '.', '..'].includes(protectedDir[0])) throw new TypeError('Invalid vault configuration path');

  return async function read(pathname, rangeHeader = null, isHead = false) {
    let file;
    try {
      const parts = parsePath(pathname, protectedDir);
      if (!parts) return failure(403);
      const type = mime.get(path.extname(parts.at(-1)).toLowerCase());
      if (!type) return failure(403);

      let name = root;
      let info = await fsp.lstat(root, metadata);
      if (!identical(info, rootInfo)) return failure(403);
      for (const component of parts) {
        if (!info.isDirectory()) return failure(403);
        name = path.join(name, component);
        info = await fsp.lstat(name, metadata);
      }
      if (!regular(info)) return failure(403);
      const actual = await fsp.realpath(name);
      const relative = path.relative(root, actual);
      if (
        path.isAbsolute(relative) ||
        relative === '..' ||
        relative.startsWith('..' + path.sep) ||
        fold(relative) !== fold(parts.join(path.sep))
      )
        return failure(403);

      file = await fsp.open(name, flags);
      const opened = await file.stat(metadata);
      if (!regular(opened) || !identical(opened, info)) return failure(403);
      const size = Number(opened.size);
      if (!Number.isSafeInteger(size)) return failure(500);
      const partial = !isHead && rangeHeader != null;
      const range = partial ? byteRange(rangeHeader, size) : { start: 0, end: size - 1 };
      if (!range) return failure(416, { 'Content-Range': 'bytes */' + size });
      const { start, end } = range;
      const headers = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
      };
      if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      const result = { status: partial ? 206 : 200, headers, body: null };
      if (isHead || !size) return result;
      // Stream from the checked descriptor. Cancellation closes it on seek or navigation.
      result.body = Readable.toWeb(file.createReadStream({ start, end, autoClose: true }), {
        strategy: { highWaterMark: 1 },
      });
      file = undefined; // ownership transferred to stream
      return result;
    } catch (err) {
      if (err instanceof URIError || ['EACCES', 'EPERM', 'ELOOP', 'ENAMETOOLONG'].includes(err.code))
        return failure(403);
      if (['ENOENT', 'ENOTDIR'].includes(err.code)) return failure(404);
      return failure(500);
    } finally {
      if (file) await file.close().catch(() => {});
    }
  };
}

module.exports = { createReader };
