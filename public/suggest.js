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

// ---- the sheet travels: out of the slot and up to the middle of the page, and back again -------
// Going in, the sheet is folded in thirds like a letter (top third down, bottom third up over
// it), and the folded note flies down into the slot. Coming out is the same film backwards: a
// folded note rises from the slot and unfolds into the page you write on.
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof dialog.animate !== 'function';
const REST = 'rotate(-0.6deg)';
const FOLDED = { top: 'translateZ(1px) rotateX(-180deg)', bottom: 'translateZ(2px) rotateX(180deg)' };
const FLAT = { top: 'translateZ(1px) rotateX(0deg)', bottom: 'translateZ(2px) rotateX(0deg)' };

// A stand-in for the sheet made of three strips, each showing its third of the page, so the
// outer two can turn on their hinges. The real page is hidden while the stand-in is up.
let fold = null;
function buildFold(folded) {
  fold?.root.remove();
  const height = dialog.offsetHeight;
  const strip = (name, index) => {
    const copy = el('div', { className: 'sheet note fold-copy' });
    for (const child of dialog.children) if (!child.classList.contains('fold')) copy.append(child.cloneNode(true));
    copy.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    const words = copy.querySelector('textarea');
    if (words) { words.value = text.value; words.className = 'fold-words'; words.tabIndex = -1; words.style.height = `${text.offsetHeight}px`; }
    copy.style.height = `${height}px`;
    copy.style.top = `${-index * (height / 3)}px`;
    return el('div', { className: `fold-part fold-${name}` }, el('div', { className: 'fold-face' }, copy), el('div', { className: 'fold-back' }));
  };
  const parts = { top: strip('top', 0), middle: strip('middle', 1), bottom: strip('bottom', 2) };
  const root = el('div', { className: 'fold', ariaHidden: 'true', inert: true }, parts.middle, parts.top, parts.bottom);
  parts.top.style.transform = (folded ? FOLDED : FLAT).top;
  parts.bottom.style.transform = (folded ? FOLDED : FLAT).bottom;
  dialog.append(root);
  dialog.classList.add('folding');
  return (fold = { root, ...parts });
}
function dropFold() { fold?.root.remove(); fold = null; dialog.classList.remove('folding'); }
// Turns one outer third on its hinge, to folded or to flat.
const turn = (part, name, toFolded, delay) => part.animate([{ transform: (toFolded ? FLAT : FOLDED)[name] }, { transform: (toFolded ? FOLDED : FLAT)[name] }], { duration: 300, delay, easing: 'cubic-bezier(.45, 0, .3, 1)', fill: 'both' }).finished;

// The folded note's road between the middle of the page and the slot in the box's lid.
function road() {
  const sheet = dialog.getBoundingClientRect(), box = button.getBoundingClientRect();
  const dx = box.left + box.width * 0.5 - (sheet.left + sheet.width / 2);
  const dy = box.top + box.height * 0.34 - (sheet.top + sheet.height / 2);
  const tiny = Math.max(0.03, (box.width * 0.3) / sheet.width);
  return [
    { offset: 0, transform: `translate(0, 0) scale(1) ${REST}`, opacity: 1 },
    { offset: 0.22, transform: `translate(${dx * 0.1}px, ${dy * 0.05 - 34}px) scale(0.86) rotate(4deg)`, opacity: 1 },
    { offset: 0.6, transform: `translate(${dx * 0.62}px, ${dy * 0.5 - 60}px) scale(0.32) rotate(-10deg)`, opacity: 1 },
    { offset: 0.93, transform: `translate(${dx}px, ${dy - box.height * 0.2}px) scale(${tiny}) rotate(0deg)`, opacity: 1 },
    { offset: 1, transform: `translate(${dx}px, ${dy + 4}px) scale(${tiny}, ${tiny * 0.5}) rotate(0deg)`, opacity: 0 },
  ];
}
let moving = null, busy = false;
async function open() {
  if (dialog.open || busy) return;
  error.textContent = '';
  button.classList.remove('dropping');
  button.classList.add('out'); // the note in the slot slides up: it is the sheet you are about to get
  dialog.classList.remove('leaving');
  dialog.showModal();
  if (calm()) { text.focus(); return; }
  busy = true;
  const parts = buildFold(true);
  const frames = road().reverse().map(frame => ({ ...frame, offset: 1 - frame.offset }));
  moving = dialog.animate(frames, { duration: 520, easing: 'cubic-bezier(.2, .6, .3, 1)' });
  await Promise.race([moving.finished.catch(() => {}), new Promise(resolve => setTimeout(resolve, 900))]);
  // Whatever happens to the animation (a hidden tab, an interrupted frame), the real page comes back.
  await Promise.race([Promise.all([turn(parts.bottom, 'bottom', false, 0), turn(parts.top, 'top', false, 150)]).catch(() => {}), new Promise(resolve => setTimeout(resolve, 900))]);
  dropFold();
  busy = false;
  text.focus();
}
// sent: the note stays in the box, which gulps and says thanks. Otherwise the blank sheet goes
// back to waiting in the slot.
async function shut(sent = false) {
  if (!dialog.open || busy) return;
  if (!calm()) {
    busy = true;
    const parts = buildFold(false);
    await Promise.all([turn(parts.top, 'top', true, 0), turn(parts.bottom, 'bottom', true, 170)]).catch(() => {});
    dialog.classList.add('leaving'); // the dimmed backdrop clears while the note travels
    moving = dialog.animate(road(), { duration: 500, easing: 'cubic-bezier(.45, 0, .8, .5)', fill: 'forwards' });
    await moving.finished.catch(() => {});
  }
  dialog.close();
  dialog.classList.remove('leaving');
  moving?.cancel();
  dropFold();
  busy = false;
  if (sent) dropNote(); else button.classList.remove('out');
}
button.addEventListener('click', open);
// Every way out takes the same road back: the ×, Escape, a click on the dimmed page.
close.addEventListener('submit', event => { event.preventDefault(); shut(); });
dialog.addEventListener('cancel', event => { event.preventDefault(); shut(); });
dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) shut(); } });
// The note is in: the box gives a little jump and says thanks, then a fresh sheet peeks out.
function dropNote() {
  button.classList.remove('dropping'); void button.offsetWidth; // start the animation afresh
  button.classList.add('dropping');
  setTimeout(() => button.classList.remove('dropping', 'out'), 3000);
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
    await shut(true); // the note flies off with its words still on it
    text.value = ''; count.textContent = '0 / 1000';
  } catch (problem) { error.textContent = problem.message; }
  send.disabled = false;
});
