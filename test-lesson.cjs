const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');
const {lessonSource, lessonPatch, writeLesson} = runInNewContext(
  readFileSync('src/lesson.js','utf8') + '\n;({lessonSource,lessonPatch,writeLesson})',
  {html: f => f.extension === 'html'}
);
const lesson = '\uFEFF<!doctype html>\r\n<article class="example">' +
  '<button class="translation"><em>Один</em>?</button>' +
  '<button aria-label="א" class="token"><span class="reading">а</span>' +
  '<span class="word" dir="rtl"><strong>א</strong></span></button>' +
  '</article>\r\n<script>const x = "Один"</script>\r\n';
const value = (...runs) => ({runs,text:runs.map(([s]) => s).join('')});

test('change only requested fields and corresponding accessible Hebrew label', () => {
  const {fields:[ru,label,reading,word]} = lessonSource(lesson);
  word.label = label;
  const edited = lessonPatch(lesson, new Map([
    [word,value(['שָׁלוֹם',true],['?'])],
    [reading,value(['шало́м'])],
    [ru,value(['При',true],['вет & "пока" <x>'])]
  ]));
  assert.equal(edited, lesson.replace('<em>Один</em>?','<em>При</em>вет &amp; &quot;пока&quot; &lt;x&gt;')
    .replace('aria-label="א"','aria-label="שָׁלוֹם?"').replace('>а<','>шало́м<')
    .replace('<strong>א</strong>','<strong>שָׁלוֹם</strong>?'));
  assert.equal(lessonPatch(lesson,new Map()),lesson);
  assert.equal(lessonSource(edited).fields.length,4);
});

test('reject missing labels, ambiguous markup, empty fields and oversized changes', () => {
  assert.throws(() => lessonSource(lesson.replace('aria-label','placeholder')));
  assert.throws(() => lessonSource(lesson.replace('Один','<a>two</a>')));
  assert.throws(() => lessonSource(lesson.replace('<article','<article data-vhb-slot="0"')));
  const {fields:[ru]} = lessonSource(lesson);
  for (const input of ['  ', '\0', 'x'.repeat(20000)])
    assert.throws(() => lessonPatch(lesson,new Map([[ru,value([input])]])));
});

test('save is bound to the original file object, path and exact bytes', async () => {
  const path = 'test.html', file = {path,extension:'html'};
  let current = lesson, loaded = file;
  const vault = {
    getAbstractFileByPath: () => loaded,
    process: async (f,edit) => { assert.equal(f,file); current = edit(current); }
  };
  const save = () => writeLesson(vault,file,path,lesson,'new');
  await save();
  assert.equal(current,'new');
  current = 'concurrent edit';
  await assert.rejects(save);
  assert.equal(current,'concurrent edit');
  current = lesson;
  loaded = {...file};
  await assert.rejects(save);
  loaded = file;
  file.path = 'moved.html';
  await assert.rejects(save);
  assert.equal(current,lesson);
});
