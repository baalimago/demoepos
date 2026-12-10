// The suggestion box: a little wooden box with a slot that stays in the corner of every page.
// Clicking it hands you a sheet of note paper; sending folds the note and drops it in the slot. No account needed. Everything typed goes in with .value and textContent, never as HTML.
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };

const text = el('textarea', { id: 'box-text', name: 'text', rows: 5, maxLength: 1000, required: true, placeholder: 'I wish the comic would…' });
// Hidden from people (and from screen readers); only bots fill it in.
const trap = el('input', { name: 'website', tabIndex: -1, autocomplete: 'off' });
const count = el('small', { className: 'box-count', textContent: '0 / 1000' });
const error = el('p', { className: 'sheet-error', role: 'alert' });
const send = el('button', { className: 'sheet-go', type: 'submit', textContent: 'Fold it and drop it in' });
const form = el('form', { className: 'sheet-form' },
  el('label', { htmlFor: 'box-text', className: 'box-dear', textContent: 'Dear makers,' }), text,
  el('div', { className: 'box-trap', ariaHidden: 'true' }, el('label', { textContent: 'Leave this empty ' }, trap)),
  count, error, send);
const close = el('form', { method: 'dialog', className: 'sheet-close' }, el('button', { ariaLabel: 'Close', textContent: '×' }));
const dialog = el('dialog', { id: 'box', className: 'sheet note' }, close,
  el('h2', { id: 'box-title', textContent: 'A note for the box' }),
  el('p', { className: 'sheet-lead', textContent: 'An idea, something confusing, something broken: write it down. No account needed, and only the makers read it.' }),
  form);
dialog.setAttribute('aria-labelledby', 'box-title');

// The box itself, drawn: a lid with a slot, a note sticking out of it, a label on the front.
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs, ...children) => { const node = document.createElementNS(NS, tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); node.append(...children); return node; };
const art = svg('svg', { viewBox: '0 0 96 92', width: '96', height: '92', 'aria-hidden': 'true', focusable: 'false' },
  svg('ellipse', { class: 'box-shadow', cx: '50', cy: '86', rx: '38', ry: '5' }),
  // the lid, with its slot
  svg('path', { class: 'box-lid', d: 'M10 40 20 28h56l10 12z' }),
  svg('rect', { class: 'box-slot', x: '30', y: '32', width: '36', height: '5', rx: '2.5' }),
  // the note waiting in the slot (it bobs), and the one that drops in after sending; both are
  // cut off at the slot, so paper goes into it and not behind the box
  svg('clipPath', { id: 'box-above-slot' }, svg('rect', { x: '-40', y: '-80', width: '176', height: '114.5' })),
  svg('g', { 'clip-path': 'url(#box-above-slot)' },
    svg('g', { class: 'box-note' }, svg('rect', { x: '34', y: '8', width: '28', height: '40', rx: '1.5' }), svg('path', { d: 'M39 15h18M39 21h18M39 27h12' })),
    svg('g', { class: 'box-drop' }, svg('rect', { x: '35', y: '-34', width: '26', height: '22', rx: '1.5' }), svg('path', { d: 'M35 -23h26' }))),
  // the front, a plaque and a small padlock
  svg('rect', { class: 'box-front', x: '10', y: '40', width: '76', height: '42', rx: '2' }),
  svg('path', { class: 'box-grain', d: 'M14 52h20M62 74h20M14 77h10' }),
  svg('rect', { class: 'box-plaque', x: '19', y: '48', width: '58', height: '18', rx: '1.5' }),
  svg('text', { class: 'box-label', x: '48', y: '61', 'text-anchor': 'middle' }, 'IDEAS?'),
  svg('path', { class: 'box-lock-loop', d: 'M44 73v-3a4 4 0 0 1 8 0v3' }),
  svg('rect', { class: 'box-lock', x: '42', y: '72', width: '12', height: '8', rx: '1.5' }));
const bubble = el('span', { className: 'box-bubble', textContent: 'Got it. Thanks!' });
bubble.setAttribute('role', 'status');
const button = el('button', { type: 'button', className: 'box-button', title: 'Suggestion box: drop us a note' }, art, bubble);
button.setAttribute('aria-label', 'Suggestion box: drop us a note');
button.setAttribute('aria-haspopup', 'dialog');
document.body.append(button, dialog);

button.addEventListener('click', () => { error.textContent = ''; dialog.showModal(); text.focus(); });
// The note goes into the slot, the box gives a little jump and says thanks.
function dropNote() {
  button.classList.remove('dropping'); void button.offsetWidth; // start the animation afresh
  button.classList.add('dropping');
  setTimeout(() => button.classList.remove('dropping'), 3200);
}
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
    dialog.close();
    dropNote();
  } catch (problem) { error.textContent = problem.message; }
  send.disabled = false;
});
