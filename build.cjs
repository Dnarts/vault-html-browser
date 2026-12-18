const fs = require('node:fs');
const read = name => fs.readFileSync('src/' + name, 'utf8');
let source = read('plugin.js').replace('/* INK */',()=>read('ink.js')).replace('/* DEVICE_STATE */', () => read('device.js'));
const frame = read('frame.js');
if (/<\/script/i.test(frame)) throw Error('Unsafe inline frame source');
const hash = require('node:crypto').createHash('sha256').update(frame).digest('base64');
const modules = Object.fromEntries(["annotations.cjs", "engine.cjs", "highlights-preload.cjs", "png-drag.cjs", "png-preload.cjs", "progress.cjs", "resources.cjs", "viewer-preload.cjs"].map(name => [name==='annotations.cjs'?'annotations-v2.cjs':name, read(name).replace('/* INK */',()=>read('ink.js'))]));
source = source.replace('null /* FRAME_TEMPLATE */', () => JSON.stringify('<script data-options="OPTIONS">' + frame + '</script>'))
  .replace('null /* FRAME_HASH */', () => JSON.stringify(hash))
  .replace('null /* DESKTOP_MODULES */', () => JSON.stringify(modules));
fs.writeFileSync('main.js', source);
