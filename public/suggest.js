// The suggestion box: a small button that stays in the corner of every page and opens a short
// form. No account needed. Everything typed goes in with .value and textContent, never as HTML.
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };

const text = el('textarea', { id: 'box-text', name: 'text', rows: 5, maxLength: 1000, required: true, placeholder: 'An idea, something confusing, something broken…' });
// Hidden from people (and from screen readers); only bots fill it in.
const trap = el('input', { name: 'website', tabIndex: -1, autocomplete: 'off' });
const count = el('small', { className: 'box-count', textContent: '0 / 1000' });
const error = el('p', { className: 'sheet-error', role: 'alert' });
const send = el('button', { className: 'sheet-go', type: 'submit', textContent: 'Send' });
const form = el('form', { className: 'sheet-form' },
  el('label', { htmlFor: 'box-text', textContent: 'Your suggestion' }), text,
  el('div', { className: 'box-trap', ariaHidden: 'true' }, el('label', { textContent: 'Leave this empty ' }, trap)),
  count, error, send);
const thanks = el('p', { className: 'sheet-lead box-thanks', hidden: true, textContent: 'Thank you. It is on the director\'s desk now.' });
const close = el('form', { method: 'dialog', className: 'sheet-close' }, el('button', { ariaLabel: 'Close', textContent: '×' }));
const dialog = el('dialog', { id: 'box', className: 'sheet' }, close,
  el('h2', { id: 'box-title', textContent: 'Suggestion box' }),
  el('p', { className: 'sheet-lead', textContent: 'Tell the makers what would make this comic better. No account needed, and it is not shown to other readers.' }),
  form, thanks);
dialog.setAttribute('aria-labelledby', 'box-title');
const button = el('button', { type: 'button', className: 'box-button', textContent: 'Suggest' });
button.setAttribute('aria-haspopup', 'dialog');
document.body.append(button, dialog);

button.addEventListener('click', () => { form.hidden = false; thanks.hidden = true; error.textContent = ''; dialog.showModal(); text.focus(); });
text.addEventListener('input', () => { count.textContent = `${text.value.length} / 1000`; });
// Typing here must not turn pages or trigger the reader's other keys.
dialog.addEventListener('keydown', event => { if (event.key !== 'Escape') event.stopPropagation(); });
form.addEventListener('submit', async event => {
  event.preventDefault();
  error.textContent = '';
  send.disabled = true;
  try {
    const response = await fetch('/api/suggestion', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text.value, page: location.pathname, website: trap.value }) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json.error || 'That did not work. Try again in a moment.');
    text.value = ''; count.textContent = '0 / 1000';
    form.hidden = true; thanks.hidden = false;
    setTimeout(() => { if (!thanks.hidden) dialog.close(); }, 2500);
  } catch (problem) { error.textContent = problem.message; }
  send.disabled = false;
});
