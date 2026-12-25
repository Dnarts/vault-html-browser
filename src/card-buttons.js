// Run in the viewer's isolated context. The only request a card can make is
// to open the host editor for its own numbered row. No write channel.
function installCardButtons(open) {
  const rows = document.querySelectorAll('main#lesson article.example');
  if (!rows.length) return;
  const style = document.createElement('style');
  style.textContent = [
    '@media(min-width:681px){.example.vhb-with-edit{grid-template-columns:38px minmax(0,1fr) 154px}}',
    '@media(max-width:680px){.vhb-with-edit .row-action{min-height:37px}}',
    '.example .vhb-card-edit{color:var(--blue);border-color:var(--line)}',
    '.example .vhb-card-edit:hover,.example .vhb-card-edit:focus-visible{background:var(--wash);border-color:var(--blue)}'
  ].join('');
  document.head.appendChild(style);
  for (const row of rows) {
    const id = row.id, actions = row.querySelector('.example-actions');
    const answer = actions?.querySelector('button.answer-button');
    if (!/^example-\d+$/.test(id) || !answer || !actions.querySelector('button.readings-button') ||
        actions.querySelector('.vhb-card-edit') || !row.querySelector('.translation') ||
        !row.querySelector('.sentence .token .word') || !row.querySelector('.token .reading')) continue;
    row.classList.add('vhb-with-edit');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row-action vhb-card-edit';
    button.textContent = 'E';
    button.title = 'Редактировать карточку ' + id.slice(8);
    button.setAttribute('aria-label', button.title);
    button.addEventListener('click', e => {
      if (!e.isTrusted || !row.isConnected || row.id !== id || !actions.contains(button)) return;
      e.preventDefault();
      e.stopPropagation();
      open(id, row.getBoundingClientRect().top);
    });
    answer.after(button);
  }
}
