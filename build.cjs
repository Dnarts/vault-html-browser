const fs = require('node:fs');
const read = name => fs.readFileSync('src/' + name, 'utf8');
const bundled = require('esbuild').buildSync({
  stdin:{contents:"export {parse} from 'parse5'; export * as ConceptSource from './src/concept-source.mjs'",resolveDir:process.cwd()},
  bundle:true, platform:'browser', format:'iife', globalName:'vhbHTML', target:'es2022',
  write:false, minify:true, legalComments:'inline'
}).outputFiles[0].text;
const licenses = ['parse5','entities'].map(name =>
  '/*! ' + name + '\n' + fs.readFileSync('node_modules/' + name + '/LICENSE','utf8') + '\n*/\n').join('');
let source = read('plugin.js').replace('/* INK */',()=>read('ink.js')).replace('/* DEVICE_STATE */', () => read('device.js'));
source = source.replace('/* LESSON_EDITOR */', () => licenses + bundled + '\n' +
  [read('lesson.js'),read('editor.js'),read('html-edit.js'),read('html-view.js'),read('html-live.js')].join('\n'))
  .replace('/* LESSON_POSITION */', () => read('lesson-position.js'));
source = source.replace('/* CONCEPT_HOST */', () =>
  'const ConceptSource = vhbHTML.ConceptSource;\n' + read('concept-host.js'));
const withCards = code => code.replace('/* CONCEPT_UI */', () => read('concept-ui.js')).replace('/* CARD_BUTTONS */', () => read('card-buttons.js') + '\n' + read('html-live.js'));
const frame = withCards(read('frame.js')).replace('/* LESSON_POSITION */', () => read('lesson-position.js'));
if (/<\/script/i.test(frame)) throw Error('Unsafe inline frame source');
const hash = require('node:crypto').createHash('sha256').update(frame).digest('base64');
const modules = Object.fromEntries(["annotations.cjs", "engine.cjs", "highlights-preload.cjs", "png-drag.cjs", "png-preload.cjs", "progress.cjs", "resources.cjs", "viewer-preload.cjs"].map(name => [name==='annotations.cjs'?'annotations-v2.cjs':name, withCards(read(name)).replace('/* INK */',()=>read('ink.js'))]));
source = source.replace('null /* FRAME_TEMPLATE */', () => JSON.stringify('<script data-options="OPTIONS">' + frame + '</script>'))
  .replace('null /* FRAME_HASH */', () => JSON.stringify(hash))
  .replace('null /* DESKTOP_MODULES */', () => JSON.stringify(modules));
fs.writeFileSync('main.js', source);
