// Return only display state. The guest never supplies a path or text to save.
function lessonPosition() {
  const edge = Math.max(0, document.querySelector('.toolbar')?.getBoundingClientRect().bottom || 0);
  const cards = [...document.querySelectorAll('#lesson article.example')];
  const row = window.scrollY > 0 && (cards.find(el => el.getBoundingClientRect().top >= edge - 2) || cards.at(-1));
  return {
    id: row ? row.id : '', top: row ? row.getBoundingClientRect().top : 0, y: window.scrollY,
    dark: document.documentElement.dataset.theme === 'dark',
    reverse: document.body.classList.contains('reverse-mode'),
    answers: [...document.querySelectorAll('.example .answer-button[aria-expanded="true"]')]
      .map(b => b.closest('.example').id),
    readings: [...document.querySelectorAll('.example .token[aria-pressed="true"] .reading')].map(b => b.id)
  };
}

function returnToLesson(pos, active) {
  if (pos?.generic) {
    window.scrollTo({top:pos.y,behavior:'instant'});
    return;
  }
  if (!pos || !document.getElementById('lesson')) return;
  if (active) {
    const press = node => { if (node?.matches('button[type="button"]')) node.click(); };
    if ((document.documentElement.dataset.theme === 'dark') !== pos.dark)
      press(document.getElementById('theme-toggle'));
    if (document.body.classList.contains('reverse-mode') !== pos.reverse)
      press(document.getElementById('reverse-toggle'));
    for (const id of pos.answers)
      press(document.getElementById(id)?.querySelector('.answer-button[aria-expanded="false"]'));
    for (const id of pos.readings)
      press(document.getElementById(id)?.closest('.token[aria-pressed="false"]'));
  }
  const card = document.getElementById(pos.id);
  const top = card ? card.getBoundingClientRect().top + window.scrollY - pos.top : pos.y;
  window.scrollTo({top:Math.max(0, top), behavior:'instant'});
}
