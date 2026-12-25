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
