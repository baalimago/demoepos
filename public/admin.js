// The director's desk. One state object from /api/admin/state, redrawn when it changes.
// All story text is set with textContent or input values, never as HTML.
import { createPipeline } from './pipeline.js';
import { createLevels } from './levels.js';
import { createBench } from './bench.js';
import { drawMap } from './atlas.js';
import { createStats } from './stats.js';
const $ = id => document.getElementById(id);
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child);
  return node;
}

let S = null;          // last state
let signature = '';    // what is on screen
let dirty = false;     // the director has unsaved typing; do not redraw under them
let skew = 0;
let confirmRestart = false;
let pick = 'leading';  // the "call it now" choice
// The Costs and Models tabs: the full ledger and OpenRouter's model list, fetched when a tab is opened.
const C = { report: null, loading: false, error: '', open: new Set(), at: 0, story: 'all', page: {}, sort: {} };
const M = { view: null, loading: false, error: '' };
const sum = (list, pick = entry => entry.costUsd || 0) => list.reduce((total, item) => total + pick(item), 0);
const tokens = value => (value == null ? '' : value >= 10000 ? `${Math.round(value / 1000)}k` : value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
// Money that bought nothing readers see: failed calls that were still charged, pictures thrown
// away, scripts sent back or written again.
const unused = entry => (!entry.ok && entry.costUsd) || entry.kept === false;

async function api(path, body) {
  const response = await fetch(`/api/admin/${path}`, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await response.json().catch(() => ({}));
  // Signed out, or signed in with an account that has no desk access: the sign-in form.
  if ((response.status === 401 || (response.status === 403 && path === 'state')) && path !== 'login') { showLogin(); throw new Error('signed out'); }
  if (!response.ok) throw new Error(json.error || `Request failed (${response.status})`);
  return json;
}

function toast(message, bad = false) {
  const box = $('toast');
  box.textContent = message;
  box.className = `toast${bad ? ' bad' : ''}`;
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { box.hidden = true; }, bad ? 7000 : 3000);
}

// Runs an admin action, then redraws from the state it returns.
async function act(path, body, done) {
  document.body.classList.add('busy');
  try {
    const next = await api(path, body || {});
    dirty = false;
    if (next.story !== undefined) apply(next, true);
    if (done) toast(done);
    document.body.classList.remove('busy');
    return true;
  } catch (error) {
    if (error.message !== 'signed out') toast(error.message, true);
  }
  document.body.classList.remove('busy');
  return false;
}

function showLogin() {
  $('desk').hidden = true; $('who').hidden = true; $('login').hidden = false;
  ($('user').value ? $('key') : $('user')).focus();
}
$('show-key').addEventListener('change', event => { $('key').type = event.target.checked ? 'text' : 'password'; });

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('login-error').textContent = '';
  try {
    await api('login', { name: $('user').value, key: $('key').value });
    // A page load after a successful sign-in is what tells the browser's password manager to
    // offer to save the username and password.
    location.replace('/admin');
  } catch (error) {
    $('login-error').textContent = error.message;
    $('key').setAttribute('aria-invalid', 'true');
    $('key').focus();
    $('key').select();
  }
});

async function refresh(force = false) {
  try { apply(await api('state'), force); } catch { /* signed out, or offline: keep the screen */ }
}

function apply(next, force) {
  S = next;
  skew = Date.parse(next.time) - Date.now();
  const { time, ...rest } = next;
  const sig = JSON.stringify(rest);
  const typing = dirty || /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
  if (!force && (sig === signature || typing)) return;
  signature = sig;
  draw();
}

const left = closesAt => {
  const s = Math.round((Date.parse(closesAt) - (Date.now() + skew)) / 1000);
  if (s <= 0) return 'due, waiting for the next tick';
  const hrs = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return hrs ? `${hrs} h ${String(m).padStart(2, '0')} min` : `${m}:${String(sec).padStart(2, '0')}`;
};
const when = iso => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const field = (label, control, hint) => h('label', { class: 'field' }, h('span', {}, label), control, hint && h('small', {}, hint));
const mark = () => { dirty = true; };
// Typing in the Direction card and the poll's own-storyline fields is kept here, so it survives
// redraws, tab changes and actions on the poll beside it until it is saved or used.
const drafts = {};
function keep(key, node, prop = 'value') {
  if (key in drafts) node[prop] = drafts[key];
  node.addEventListener(prop === 'checked' ? 'change' : 'input', () => { drafts[key] = node[prop]; if (key.startsWith('dir-')) $('dir-unsaved')?.removeAttribute('hidden'); });
  return node;
}
const forget = prefix => { for (const key of Object.keys(drafts)) if (key.startsWith(prefix)) delete drafts[key]; };

const pipeline = createPipeline({ h, api, act, toast, usd: (value, digits) => usd(value, digits), when: iso => when(iso), isOpen: () => view() === 'pipeline/runs' && !$('desk').hidden && pipeline.root.isConnected, openModels: role => go('pipeline', 'models', `model-${role}`) });
const levels = createLevels({ h, act, mark });
const bench = createBench({ h, act, usd: (value, digits) => usd(value, digits), when: iso => when(iso) });
const overview = createStats({ h, api });
window.addEventListener('desk-redraw', () => draw());
window.addEventListener('desk-refresh', () => refresh(true));

// Five tabs. Three of them hold a few views each, picked with the row of pills under the tabs.
// The address keeps the place (#story/levels), and the old one-word addresses still land right.
// Overview comes first: how popular it is, before the detail (Lorentz, 2026-12-19).
const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'now', label: 'Now' },
  { id: 'story', label: 'Story', subs: [['bible', 'Story bible'], ['map', 'Map'], ['chapters', 'Chapters'], ['levels', 'Levels']] },
  { id: 'pipeline', label: 'Pipeline', subs: [['runs', 'Runs'], ['models', 'Models'], ['bench', 'Benchmark']] },
  { id: 'costs', label: 'Costs' },
  { id: 'admin', label: 'Admin', subs: [['people', 'People'], ['engine', 'Engine room']] },
];
const OLD_PLACES = { map: 'story/map', direction: 'now', chapters: 'story/chapters', levels: 'story/levels', models: 'pipeline/models', people: 'admin/people', engine: 'admin/engine' };
let tab = 'overview';
const sub = Object.fromEntries(TABS.filter(item => item.subs).map(item => [item.id, item.subs[0][0]]));
function readPlace() {
  const raw = location.hash.slice(1);
  const [first, second] = (OLD_PLACES[raw] || raw).split('/');
  const found = TABS.find(item => item.id === first);
  tab = found ? found.id : 'overview';
  if (found?.subs) sub[tab] = found.subs.some(([id]) => id === second) ? second : found.subs[0][0];
  // An old or unknown address is rewritten to the place it opened, so bookmarks heal.
  if (raw && raw !== view()) history.replaceState(null, '', `#${view()}`);
}
const view = () => (sub[tab] ? `${tab}/${sub[tab]}` : tab);
// Moves to a tab (and one of its views), asking first if there is unsaved typing. `focus` is the
// id of a field to bring into view once it is drawn.
readPlace();
let pendingFocus = { id: '', until: 0 };
function go(id, subId, focus) {
  if (dirty && !window.confirm('You have unsaved edits here. Leave them?')) return;
  dirty = false;
  tab = id;
  sub[id] = subId || sub[id];
  if (location.hash !== `#${view()}`) history.pushState(null, '', `#${view()}`);
  pendingFocus = { id: focus || '', until: Date.now() + 5000 };
  draw();
  window.scrollTo({ top: 0 });
}
// A field asked for by a jump (e.g. "Change this model") is brought into view once it exists:
// its view may still be loading, so every redraw in the next few seconds (as its data lands)
// brings the field back; the first one that finds the data loaded is the last.
function focusPending() {
  const field = Date.now() < pendingFocus.until && pendingFocus.id && $(pendingFocus.id);
  if (!field) return;
  if (!M.loading && !C.loading) pendingFocus = { id: '', until: 0 };
  requestAnimationFrame(() => {
    field.scrollIntoView({ block: 'center' });
    field.focus({ preventScroll: true });
    const row = field.closest('.model-row');
    if (row) { row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash'); }
  });
}
// Back, Forward, a typed address or a bookmark: the same unsaved-edits check as a click.
let shown = location.hash;
function followAddress() {
  if (location.hash === shown) return;
  if (dirty && !window.confirm('You have unsaved edits here. Leave them?')) { history.pushState(null, '', shown); return; }
  dirty = false;
  readPlace();
  if (S) { draw(); window.scrollTo({ top: 0 }); }
}
window.addEventListener('popstate', followAddress);
window.addEventListener('hashchange', followAddress);

function draw() {
  $('login').hidden = true;
  const desk = $('desk');
  desk.hidden = false;
  $('who').hidden = false;
  $('who').replaceChildren(`Signed in as ${S.admin} `, h('button', { class: 'link', type: 'button', onclick: async () => { await api('logout', {}).catch(() => {}); showLogin(); } }, 'Sign out'));
  if (!S.story) {
    desk.replaceChildren(h('section', { class: 'card' }, h('h2', {}, 'No story yet'), h('p', {}, 'The story starts on the next cron tick, or as soon as someone opens the reader page.')));
    return;
  }
  const story = S.story;
  const current = S.chapters.find(chapter => chapter.n === story.current) || null;
  // One thing at a time: the status stays on top, and tabs choose what is below it.
  const waiting = (S.genesis?.suggestions || []).filter(item => item.state === 'pending').length;
  const badges = { now: current?.state === 'review' ? 'draft' : waiting ? String(waiting) : '', 'admin/people': S.boxNew ? String(S.boxNew) : '', 'admin/engine': story.error ? '!' : '' };
  // A tab shows the badge of its views, an engine error before anything else.
  const badgeOf = id => badges[id] || (TABS.find(item => item.id === id)?.subs || []).map(([subId]) => badges[`${id}/${subId}`]).sort((a, b) => (b === '!') - (a === '!')).find(Boolean) || '';
  // The Pipeline runs draw themselves and keep their place (an open prompt, a scroll position), so
  // while they are on screen a change of state only renews the status on top.
  if (view() === 'pipeline/runs' && pipeline.root.isConnected && desk.firstElementChild?.classList.contains('summary')) { desk.firstElementChild.replaceWith(summary(story, current)); return; }
  const body = {
    overview: () => overview.show(),
    now: () => [h('div', { class: 'columns' }, h('div', {}, stage(story, current)), h('div', {}, direction(story)))],
    'story/bible': () => [h('div', { class: 'duo' }, bible(story) || h('section', { class: 'card' }, h('h2', {}, 'The story'), h('p', { class: 'muted' }, 'This story was not founded by a vote, so it has no written premise here.'), artStyle(story)), h('section', { class: 'card' }, h('h2', {}, 'Sound'), soundtrack(story)))],
    'story/map': () => mapView(),
    'story/chapters': () => [chapterList() || h('section', { class: 'card' }, h('h2', {}, 'Chapters and votes'), h('p', { class: 'muted' }, 'Finished chapters and how their votes went will be listed here.'))],
    'story/levels': () => levels.show(S),
    'pipeline/runs': () => [pipeline.show()],
    'pipeline/models': () => [modelsCard()],
    'pipeline/bench': () => bench.show(),
    costs: () => [costs(story), ...costPage()],
    'admin/people': () => people(),
    'admin/engine': () => { const [engine, reset] = engineRoom(story); return [h('div', { class: 'duo' }, engine, h('div', {}, adminsCard(), reset))]; },
  }[view()]();
  const here = TABS.find(item => item.id === tab);
  desk.replaceChildren(
    summary(story, current),
    // Plain links: each place has its own address, so open-in-new-tab and Back work as on any page.
    h('nav', { class: 'tabs', 'aria-label': 'Sections of the desk' },
      h('div', { class: 'tab-row' }, TABS.map(item => h('a', {
        class: item.id === tab ? 'tab on' : 'tab', href: `#${item.subs ? `${item.id}/${sub[item.id]}` : item.id}`, 'aria-current': item.id === tab ? 'page' : null,
        onclick: event => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return; event.preventDefault(); go(item.id); $('desk').querySelector('.tab.on')?.focus(); },
      }, item.label, badgeOf(item.id) ? h('span', { class: `badge${badgeOf(item.id) === '!' ? ' alarm' : ''}`, 'aria-label': badgeOf(item.id) === '!' ? 'engine error' : `${badgeOf(item.id)} waiting` }, badgeOf(item.id)) : null))),
      here.subs ? h('nav', { class: 'sub-row', 'aria-label': `${here.label} views` }, here.subs.map(([subId, label]) => h('a', {
        class: subId === sub[tab] ? 'sub on' : 'sub', href: `#${tab}/${subId}`, 'aria-current': subId === sub[tab] ? 'page' : null,
        onclick: event => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return; event.preventDefault(); go(tab, subId); $('desk').querySelector('.sub.on')?.focus(); },
      }, label, badges[`${tab}/${subId}`] ? h('span', { class: `badge${badges[`${tab}/${subId}`] === '!' ? ' alarm' : ''}` }, badges[`${tab}/${subId}`]) : null))) : null),
    h('section', { class: 'tab-body', id: 'desk-panel', 'aria-label': here.subs ? `${here.label}: ${Object.fromEntries(here.subs)[sub[tab]]}` : here.label }, body),
  );
  shown = location.hash;
  document.documentElement.style.setProperty('--tabs-h', `${desk.querySelector('.tabs').offsetHeight}px`);
  focusPending();
}

function genesisCard(story, genesis) {
  const left = Math.max(0, Math.round((Date.parse(genesis.closesAt) - (Date.now() + skew)) / 60000));
  return h('section', { class: 'card' },
    h('h2', {}, genesis.closed ? 'The founding vote is closed' : 'Founding vote'),
    h('p', { class: 'muted' }, genesis.closed
      ? (S.jobRunning ? 'The world is being built from the winners; chapter 1 follows.' : story.status === 'paused' ? 'Building the world failed and the story is paused. Resume it under Admin, Engine room to try again.' : 'Waiting for the next tick to build the world.')
      : `${genesis.voters} reader${genesis.voters === 1 ? ' has' : 's have'} voted. ${genesis.voters ? `It closes in about ${left} min` : 'With no votes it stays open'}${genesis.extended ? ` (extended ${genesis.extended} time${genesis.extended === 1 ? '' : 's'})` : ''}. Ties and unanswered questions are settled by chance.`),
    story.error && h('p', { class: 'alert' }, story.error),
    h('div', { class: 'founding-grid' }, genesis.questions.map(question => {
      const best = Math.max(...question.options.map(option => option.votes));
      return h('div', { class: 'founding-q' },
        h('h3', {}, h('small', {}, question.title), question.prompt),
        h('ul', {}, question.options.map((option, index) => h('li', { class: (genesis.closed ? question.winner === index : best > 0 && option.votes === best) ? 'lead' : '' },
          h('span', {}, option.label), h('b', {}, genesis.closed && question.winner === index && question.by === 'chance' ? 'by chance' : genesis.closed && question.winner === index && question.by === 'default' ? 'default' : String(option.votes))))));
    })),
    !genesis.closed && suggestionList(genesis),
    !genesis.closed && h('div', { class: 'row-actions' },
      h('button', { class: 'primary', type: 'button', onclick: () => act('genesis/close', {}, 'Vote closed. The world is being built.') }, 'Close the vote and build the world now')),
    !genesis.closed && h('p', { class: 'muted' }, 'Anything you write under "Standing direction" before it closes goes to the world-builder as your note.'),
  );
}

// Readers' own ideas waiting for a yes or no, and the ones already on the ballot.
function suggestionList(genesis) {
  const titleOf = id => genesis.questions.find(question => question.id === id)?.title || id;
  const waiting = genesis.suggestions.filter(item => item.state === 'pending');
  const live = genesis.suggestions.filter(item => item.state === 'approved');
  if (!waiting.length && !live.length) return h('p', { class: 'muted' }, 'No reader has suggested an option of their own yet. Suggestions appear here for your approval before anyone else sees them.');
  const row = (item, buttons) => h('li', {}, h('div', {}, h('small', {}, titleOf(item.question)), h('b', {}, item.label), item.detail && h('span', {}, item.detail)), h('div', { class: 'row-actions' }, buttons));
  return h('div', { class: 'ideas' },
    waiting.length ? h('h3', {}, `Readers' ideas waiting for you (${waiting.length})`) : null,
    waiting.length ? h('ul', {}, waiting.map(item => row(item, [
      h('button', { class: 'primary', type: 'button', onclick: () => act('suggestion/approve', { id: item.id }, 'On the ballot.') }, 'Approve'),
      h('button', { type: 'button', onclick: () => act('suggestion/reject', { id: item.id }, 'Rejected.') }, 'Reject')]))) : null,
    live.length ? h('h3', {}, 'Readers\' ideas on the ballot') : null,
    live.length ? h('ul', {}, live.map(item => row(item, [h('button', { type: 'button', onclick: () => act('suggestion/reject', { id: item.id }, 'Taken off the ballot.') }, 'Take off')]))) : null);
}

// The pitch: what the world-builder made, the vote on it, and the director's override.
function pitchCard(story, pitch) {
  const left = Math.max(0, Math.round((Date.parse(pitch.closesAt) - (Date.now() + skew)) / 60000));
  const share = pitch.total ? Math.round((pitch.roll / pitch.total) * 100) : 0;
  return h('section', { class: 'card' },
    h('h2', {}, pitch.rebuilding ? `Pitch ${pitch.n + 1} is being made` : `Pitch ${pitch.n} of at most ${pitch.maxPitches}`),
    story.error && h('p', { class: 'alert' }, story.error),
    pitch.rebuilding
      ? h('p', { class: 'muted' }, S.jobRunning ? 'The world-builder is writing a different story from the same choices, and the cast is being painted.' : 'Waiting for the next tick to build it.')
      : [
        h('p', {}, h('b', {}, `${story.title}. `), story.tagline),
        pitch.sheet && h('img', { class: 'art', src: pitch.sheet, alt: 'The cast sheet for this pitch' }),
        pitch.casting?.length ? h('ul', { class: 'looks' }, pitch.casting.map((slot, part) => h('li', {}, h('b', {}, `Part ${part + 1} (${slot.role}): `), slot.candidates.map(candidate => `${candidate.name} ${candidate.votes}`).join(' · '), slot.image && h('img', { class: 'art', src: slot.image, alt: `Candidates for part ${part + 1}, left to right` })))) : null,
        h('p', {}, `Run with it: ${pitch.keep}. Roll again: ${pitch.roll} (${share}%). `, pitch.last ? 'This is the last pitch, so it runs whatever the vote.' : `Rolling again needs more than ${Math.round(pitch.needs * 100)}%. `, `The vote closes in about ${left} min; no votes means run with it.`),
        h('div', { class: 'row-actions' },
          h('button', { class: 'primary', type: 'button', onclick: () => act('pitch/proceed', {}, 'Running with it. Chapter 1 is being made.') }, 'Run with it now'),
          !pitch.last && h('button', { type: 'button', onclick: () => act('pitch/reroll', {}, 'Rolling a new pitch.') }, 'Roll again now'),
          h('button', { type: 'button', onclick: () => act('pitch/count', {}, 'Counted.') }, 'Count the votes now')),
      ],
    pitch.history.length ? h('ul', { class: 'looks' }, pitch.history.map(item => h('li', {}, h('b', {}, `Pitch ${item.n}: `), `${item.title}. ${item.decision === 'reroll' ? 'Rolled again' : 'Accepted'} (${item.roll} to roll, ${item.keep} to keep; decided by ${item.by}).`))) : null,
  );
}

// What the founding vote produced: the story's goal, rules and cast.
// The art style, editable. Saving a new one repaints the cast sheet before the next picture.
function artStyle(story) {
  if (!story.look) return null;
  const look = h('textarea', { rows: 4, maxLength: 700, oninput: mark }, story.look);
  return h('details', {}, h('summary', {}, 'Art style'),
    field('What the painter is told about the style', look, 'Changing it applies from the next picture on. The cast sheet is painted again in the new style first. Use Repaint to redo the newest chapter.'),
    h('button', { type: 'button', onclick: () => act('dials', { look: look.value }, 'Art style saved.') }, 'Save art style'));
}

// The story's looping background music: made once, played only for readers who switch it on.
function soundtrack(story) {
  const note = h('input', { type: 'text', maxLength: 300, value: story.soundNote || '', placeholder: 'Optional: how it should sound, e.g. lone fiddle and creaking timber, slow' });
  return h('div', {},
    story.audio
      ? [h('audio', { controls: true, loop: true, preload: 'none', src: story.audio.src }), h('p', { class: 'muted' }, `Made ${when(story.audio.at)} by ${story.audio.model || S.models.music}, ${Math.round(story.audio.bytes / 1024)} KB. Readers hear it only after pressing "Sound" on the page.`)]
      : h('p', { class: 'muted' }, 'This story has no soundtrack yet. One short instrumental loop costs about $0.04.'),
    story.audioError && h('p', { class: 'alert' }, `The last attempt failed: ${story.audioError}`),
    field('Direction for the composer', note),
    h('div', { class: 'row-actions' },
      h('button', { type: 'button', onclick: () => act('soundtrack', { note: note.value }, 'Composing. It takes about a minute.') }, story.audio ? 'Compose it again' : 'Compose the soundtrack'),
      story.audio && h('button', { type: 'button', onclick: () => act('soundtrack/remove', {}, 'Soundtrack removed.') }, 'Remove it')));
}

function bible(story) {
  if (!story.objective && !story.rules?.length && !story.world?.length && !story.cast?.length) return null;
  return h('section', { class: 'card' },
    h('h2', {}, 'The story'),
    story.backstory && h('p', {}, h('b', {}, 'Backstory: '), story.backstory),
    artStyle(story),
    story.state && h('details', {}, h('summary', {}, 'State of the world'), h('ul', { class: 'looks' }, [['When', story.state.when], ['Weather', story.state.weather], ['Place', story.state.place], ['Supplies', story.state.supplies], ['Unseen forces', story.state.forces], ...(story.state.people || []).map(person => [person.name, person.condition])].filter(row => row[1]).map(row => h('li', {}, h('b', {}, `${row[0]}: `), row[1])))),
    story.objective && h('p', {}, h('b', {}, 'Objective: '), story.objective),
    story.stakes && h('p', {}, h('b', {}, 'If they fail: '), story.stakes),
    story.opposition && h('p', {}, h('b', {}, 'In their way: '), story.opposition),
    story.world?.length ? h('details', {}, h('summary', {}, `The world (${story.world.length})`), h('ul', { class: 'looks' }, story.world.map(line => h('li', {}, line)))) : null,
    story.rules?.length ? h('details', {}, h('summary', {}, `Rules of the world (${story.rules.length})`), h('ul', { class: 'looks' }, story.rules.map(rule => h('li', {}, rule)))) : null,
    story.cast?.length || story.people?.length ? h('details', {}, h('summary', {}, `Cast (${(story.cast || []).length + (story.people || []).length}: ${(story.cast || []).length} main, ${(story.people || []).length} side)`),
      h('h3', {}, 'Main characters'),
      h('ul', { class: 'looks' }, (story.cast || []).map(member => h('li', {}, h('b', {}, `${member.name}: `), `${member.nature} ${member.look}`, member.sheet && h('div', { class: 'muted' }, sheetWords(member.sheet))))), sheetsForm(story),
      story.people?.length ? h('h3', {}, 'Side characters') : null,
      story.people?.length ? h('p', { class: 'muted' }, 'Fixed by their first drawing: the cut-out goes to the painter every time they appear again, and the look goes to the writer and the page cut.') : null,
      story.people?.length ? h('ul', { class: 'people' }, story.people.map(person => h('li', {},
        person.portrait ? h('img', { src: person.portrait, alt: `${person.name} as first drawn`, loading: 'lazy' }) : h('span', { class: 'no-portrait' }, 'not drawn yet'),
        h('div', {}, h('b', {}, person.name), person.firstDrawn ? h('small', { class: 'muted' }, ` first drawn in chapter ${person.firstDrawn}`) : null, h('div', { class: 'muted' }, person.look))))) : null) : null,
    story.premise?.length ? h('details', {}, h('summary', {}, 'What the readers chose'), h('ul', { class: 'looks' }, story.premise.map(item => h('li', {}, h('b', {}, `${item.title}: `), item.label, item.by === 'chance' ? ' (by chance)' : item.by === 'default' ? ' (default)' : '')))) : null,
  );
}

function summary(story, current) {
  const state = story.status === 'running' && current
    ? { open: 'Poll open', generating: 'Generating', review: 'Draft waiting for you', closed: 'Closed' }[current.state]
    : { pitch: S.pitch?.rebuilding ? 'Rolling a new pitch' : `Pitch ${S.pitch?.n || ''} vote`, genesis: S.genesis?.closed ? 'Building the world' : 'Founding vote', setup: 'Setting up', paused: 'Paused', ended: 'Ended', running: 'Running' }[story.status];
  const tone = story.status === 'paused' ? 'bad' : current?.state === 'review' ? 'warn' : 'ok';
  return h('section', { class: 'summary' },
    h('div', {}, h('p', { class: 'kicker' }, 'Now directing'), h('h1', {}, story.title)),
    h('dl', { class: 'stats' },
      h('div', {}, h('dt', {}, 'State'), h('dd', { class: tone }, state, S.jobRunning && h('span', { class: 'dot', title: 'A generation job is running' }))),
      h('div', {}, h('dt', {}, 'Chapter'), h('dd', {}, story.totalChapters ? `${story.current} of ${story.totalChapters}` : `${story.current}`, !story.totalChapters && h('small', {}, ' · open-ended'))),
      h('div', {}, h('dt', {}, 'Votes in this poll'), h('dd', {}, current?.state === 'open' ? String(current.total) : '–')),
      h('div', {}, h('dt', {}, 'Spent this month'), h('dd', {}, usd(S.costs.monthUsd))),
    ),
    story.error && h('p', { class: 'alert' }, story.error),
  );
}

// ---- the stage: whatever the current chapter needs from the director ----------------------

function stage(story, current) {
  if (S.pitch && (story.status === 'pitch' || story.resumeTo === 'pitch')) return pitchCard(story, S.pitch);
  if (S.genesis && !story.current && (story.status === 'genesis' || story.resumeTo === 'genesis')) return genesisCard(story, S.genesis);
  if (story.status === 'setup') return h('section', { class: 'card' }, h('h2', {}, 'Setting up'), h('p', {}, 'Painting the character model sheet and writing chapter 1.'));
  if (!current) return null;
  if (current.state === 'open') return pollCard(story, current);
  if (current.state === 'review') return draftCard(story, current);
  if (current.state === 'generating') {
    return h('section', { class: 'card' },
      h('h2', {}, `Chapter ${current.n} is being made`),
      current.chosen && h('p', {}, `From: “${current.chosen.label}” (${decided(current.chosen)}, d20 = ${current.chosen.d20}).`),
      h('p', { class: 'muted' }, S.jobRunning ? 'A job is writing and painting it now.' : story.status === 'paused' ? 'The story is paused. Resume it under Admin, Engine room to try again.' : 'Waiting for the next tick to pick it up.'),
      errorList(current),
    );
  }
  return h('section', { class: 'card' }, h('h2', {}, 'The story has ended'), h('p', {}, 'Restart it under Admin, Engine room to run it again.'));
}

const decided = chosen => ({ readers: `readers, ${chosen.votes} of ${chosen.total}`, director: 'director\'s call', narrator: 'no votes, narrator\'s pick' }[chosen.by || 'readers']);

function errorList(chapter) {
  if (!chapter.errors?.length) return null;
  return h('details', { class: 'errors' }, h('summary', {}, `${chapter.errors.length} error${chapter.errors.length === 1 ? '' : 's'} on the way`),
    h('ul', {}, chapter.errors.map(error => h('li', {}, `${error.step}: ${error.error}`))));
}

function pollCard(story, chapter) {
  if (chapter.script.questions?.length) return asksCard(story, chapter);
  const options = chapter.script.options;
  const best = Math.max(0, ...chapter.counts);
  const rows = options.map((option, index) => {
    const votes = chapter.counts[index] || 0;
    const share = chapter.total ? Math.round((votes / chapter.total) * 100) : 0;
    const row = h('div', { class: `vote-row${votes && votes === best ? ' lead' : ''}` },
      h('span', { class: 'letter' }, 'ABCD'[index]),
      h('div', { class: 'vote-text' }, h('strong', {}, option.label), h('span', {}, option.detail),
        h('div', { class: 'meter' }, h('i', { style: `width:${share}%` }))),
      h('span', { class: 'vote-count' }, `${votes}`, h('small', {}, ` · ${share}%`)),
      votes === 0 && h('button', { class: 'link', type: 'button', onclick: () => row.replaceWith(optionForm(index, option)) }, 'Edit'),
    );
    return row;
  });

  const custom = h('div', { class: 'custom', hidden: pick !== 'custom' },
    field('What the heroes do', keep('poll-label', h('input', { id: 'c-label', maxLength: 90, placeholder: 'Sink the skiff and swim for the bell tower' }))),
    field('What it risks or could win (optional)', keep('poll-detail', h('input', { id: 'c-detail', maxLength: 240 }))),
  );
  const choice = (value, label) => h('label', { class: 'radio' },
    h('input', { type: 'radio', name: 'pick', value, checked: pick === value, onchange: () => { pick = value; custom.hidden = value !== 'custom'; } }), h('span', {}, label));
  const note = keep('poll-note', h('textarea', { id: 'g-note', rows: 2, maxLength: 1000, placeholder: 'Optional note to the narrator for this chapter only' }));

  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, `Live poll · chapter ${chapter.n}`),
      h('p', { class: 'timer', id: 'timer', 'data-closes': chapter.closesAt }, `Closes in ${left(chapter.closesAt)}`)),
    h('p', { class: 'muted' }, `“${chapter.script.title}” · ${chapter.total} vote${chapter.total === 1 ? '' : 's'}${chapter.extended ? ` · extended ${chapter.extended}× for lack of votes` : ''}`),
    h('div', { class: 'votes' }, rows),
    options.length < 4 && h('details', { class: 'add' }, h('summary', {}, 'Add an option to this poll'), optionForm(options.length, { label: '', detail: '' })),
    h('h3', {}, 'Call it now'),
    h('p', { class: 'muted' }, `Closes the poll at once and starts chapter ${chapter.n + 1}. Readers see a director's call marked as such.`),
    !chapter.total && pick === 'leading' && (pick = '0') && null,
    h('div', { class: 'picks' },
      chapter.total ? choice('leading', 'Go with the leading vote') : h('p', { class: 'muted' }, 'Nobody has voted yet, so no chapter is written on its own. To call it anyway, pick an option or write your own storyline.'),
      options.map((option, index) => choice(String(index), `${'ABCD'[index]}: ${option.label}`)),
      choice('custom', 'My own storyline'),
    ),
    custom, field('Note for the narrator', note),
    h('div', { class: 'row-actions' }, h('button', { class: 'primary', type: 'button', onclick: () => {
      const body = { note: note.value };
      if (pick === 'custom') body.custom = { label: $('c-label').value, detail: $('c-detail').value };
      else if (pick !== 'leading') body.option = Number(pick);
      act('generate', body, `Chapter ${chapter.n + 1} is being generated.`).then(ok => { if (ok) { pick = 'leading'; forget('poll-'); } });
    } }, `Close the poll and generate chapter ${chapter.n + 1}`),
      h('button', { type: 'button', onclick: () => act('repaint', {}, 'Repainting all three panels.') }, 'Repaint this chapter\'s art'),
      !chapter.total && h('button', { type: 'button', onclick: () => act('chapter/rewrite', {}, 'Writing and painting it again.') }, 'Rewrite this chapter (no votes yet)')),
  );
}

// An open poll in the three-question style: counts per alternative, and the director's picks.
function asksCard(story, chapter) {
  const asks = chapter.script.questions;
  const picks = asks.map(() => null); // null: go with the readers (or chance)
  const custom = h('div', { class: 'custom' }, field('Or your own storyline instead of all three', keep('poll-label', h('input', { id: 'c-label', maxLength: 90, placeholder: 'What happens next, in a sentence' }))), field('Detail (optional)', keep('poll-detail', h('input', { id: 'c-detail', maxLength: 240 }))));
  const note = keep('poll-note', h('textarea', { rows: 2, maxLength: 1000, placeholder: 'Optional note for the narrator of the next chapter.' }));
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, `Open poll · chapter ${chapter.n}`), h('p', { class: 'chip' }, `${chapter.total} reader${chapter.total === 1 ? '' : 's'} voted · closes ${when(chapter.closesAt)}`)),
    asks.map((ask, at) => {
      const counts = chapter.askCounts?.[at] || [];
      const best = Math.max(0, ...counts);
      const select = h('select', { 'aria-label': `Your call for: ${ask.about}`, onchange: event => { picks[at] = event.target.value === '' ? null : Number(event.target.value); } },
        h('option', { value: '' }, 'Go with the readers'), ask.options.map((option, index) => h('option', { value: String(index) }, option.label)));
      return h('fieldset', {}, h('legend', {}, ask.about),
        h('ul', { class: 'looks' }, ask.options.map((option, index) => h('li', { class: best > 0 && counts[index] === best ? 'lead' : '' }, h('b', {}, `${counts[index] || 0} · `), option.label,
          !counts[index] && h('button', { class: 'link', type: 'button', onclick: () => { const wording = window.prompt('New wording for this alternative (one short sentence):', option.label); if (wording) act('option', { question: at, index, label: wording }, 'Alternative saved.'); } }, ' edit')))),
        select);
    }),
    commentList(chapter),
    custom, field('Note for the narrator', note),
    h('div', { class: 'row-actions' }, h('button', { class: 'primary', type: 'button', onclick: () => {
      const body = { note: note.value };
      if ($('c-label').value.trim()) body.custom = { label: $('c-label').value, detail: $('c-detail').value };
      else body.picks = picks;
      act('generate', body, `Chapter ${chapter.n + 1} is being generated.`).then(ok => ok && forget('poll-'));
    } }, `Close the poll and generate chapter ${chapter.n + 1}`),
      h('button', { type: 'button', onclick: () => act('repaint', {}, 'Repainting all three panels.') }, 'Repaint this chapter\'s art'),
      !chapter.total && h('button', { type: 'button', onclick: () => act('chapter/rewrite', {}, 'Writing and painting it again.') }, 'Rewrite this chapter (no votes yet)')),
  );
}

// What the judge of realism decided before this chapter was written.
function judged(chapter) {
  const plan = chapter.plan;
  if (!plan) return null;
  return h('details', {}, h('summary', {}, `The judge chose course ${plan.pick} of ${plan.courses.length}`),
    h('ol', {}, plan.courses.map((course, index) => h('li', { class: index + 1 === plan.pick ? 'lead' : 'muted' }, course))),
    plan.why && h('p', {}, h('b', {}, 'Why: '), plan.why),
    plan.fixes.length ? h('p', {}, h('b', {}, 'Corrections: '), plan.fixes.join(' ')) : null);
}

// Readers' comments on a poll, with a remove button each.
function commentList(chapter) {
  const comments = chapter.comments || [];
  if (!comments.length) return null;
  return h('details', {}, h('summary', {}, `Readers' comments (${comments.length})`),
    h('ul', { class: 'looks' }, comments.map(item => h('li', {}, h('b', {}, `${item.name}${item.label ? ` for “${item.label}”` : ''}: `), item.text,
      h('button', { class: 'link', type: 'button', onclick: () => act('comment/remove', { chapter: chapter.n, id: item.id }, 'Comment removed.') }, ' remove')))));
}

function optionForm(index, option) {
  const label = h('input', { value: option.label, maxLength: 90, placeholder: 'Imperative, at most 8 words', oninput: mark });
  const detail = h('input', { value: option.detail, maxLength: 240, placeholder: 'One sentence on what it risks or could win', oninput: mark });
  return h('form', { class: 'option-form', onsubmit: event => { event.preventDefault(); act('option', { index, label: label.value, detail: detail.value }, 'Option saved.'); } },
    field('Option', label), field('Detail', detail),
    h('div', { class: 'row-actions' }, h('button', { class: 'primary', type: 'submit' }, 'Save option'),
      h('button', { type: 'button', onclick: () => { dirty = false; draw(); } }, 'Cancel')),
  );
}

// What the check of a panel's picture found, in a line.
function lookNote(look) {
  if (!look) return 'The picture has not been checked.';
  if (look.failed) return 'The check of this picture failed, so its lettering stays outside the picture.';
  const again = look.paints > 1 ? ` Painted ${look.paints} times.` : '';
  if (look.anatomy?.length) return `Anatomy still looks off: ${look.anatomy.join('; ')}.${again} Repaint to try again.`;
  return `Anatomy check passed${look.faces.length ? `; faces found: ${[...new Set(look.faces)].join(', ')}` : ''}.${again}`;
}

function draftCard(story, chapter) {
  const script = chapter.script;
  const title = h('input', { value: script.title, maxLength: 80, oninput: mark });
  const panels = script.panels.map((panel, index) => {
    const caption = h('textarea', { rows: 2, maxLength: 320, oninput: mark }, panel.caption);
    const picture = h('textarea', { rows: 3, maxLength: 500, oninput: mark }, panel.picture);
    const lines = [0, 1, 2].map(i => ({
      speaker: h('input', { value: panel.lines[i]?.speaker || '', maxLength: 40, placeholder: 'Speaker', 'aria-label': `Panel ${index + 1}, line ${i + 1}, speaker`, oninput: mark }),
      text: h('input', { value: panel.lines[i]?.text || '', maxLength: 220, placeholder: 'Line (leave empty to drop it)', 'aria-label': `Panel ${index + 1}, line ${i + 1}`, oninput: mark }),
    }));
    return { caption, picture, lines, node: h('fieldset', { class: index === 0 ? 'panel-edit wide' : 'panel-edit' }, h('legend', {}, `Panel ${index + 1} · ${index === 0 ? 'wide establishing shot' : 'closer shot'}`),
      chapter.images[index] ? h('img', { class: 'art', src: chapter.images[index], alt: `Draft art for panel ${index + 1}`, loading: 'lazy' }) : h('p', { class: 'alert' }, 'No picture was painted for this panel.'),
      h('div', {}, field('Caption', caption, lookNote(chapter.looks?.[index])),
        lines.map(line => h('div', { class: 'line' }, line.speaker, line.text)),
        field('Picture, for the painter', picture, 'Used when you repaint.'))) };
  });
  const options = script.options.map((option, index) => ({
    label: h('input', { value: option.label, maxLength: 90, 'aria-label': `Option ${index + 1}`, oninput: mark }),
    detail: h('input', { value: option.detail, maxLength: 240, 'aria-label': `Option ${index + 1} detail`, oninput: mark }),
  }));
  const asks = (script.questions || []).map((ask, at) => ({
    about: h('input', { value: ask.about, maxLength: 40, 'aria-label': `Question ${at + 1}, about`, oninput: mark }),
    options: ask.options.map((option, index) => h('input', { value: option.label, maxLength: 140, 'aria-label': `Question ${at + 1}, alternative ${index + 1}`, oninput: mark })),
  }));
  const collect = () => ({
    ...(asks.length ? { questions: asks.map(ask => ({ about: ask.about.value, options: ask.options.map(option => option.value) })) } : {}),
    title: title.value,
    panels: panels.map(panel => ({ picture: panel.picture.value, caption: panel.caption.value, lines: panel.lines.map(line => ({ speaker: line.speaker.value, text: line.text.value })).filter(line => line.text.trim()) })),
    options: options.map(option => ({ label: option.label.value, detail: option.detail.value })),
  });
  const note = h('textarea', { rows: 2, maxLength: 1000, placeholder: 'What should change? For example: less talk, end on the creature surfacing.', oninput: mark });
  const save = () => act('draft/save', { script: collect() }, 'Draft saved.');

  return h('section', { class: 'card draft' },
    h('div', { class: 'card-head' }, h('h2', {}, `Draft · chapter ${chapter.n}`), h('p', { class: 'chip warn' }, 'Not visible to readers')),
    chapter.chosen && h('p', { class: 'muted' }, `Follows “${chapter.chosen.label}” (${decided(chapter.chosen)}), d20 = ${chapter.chosen.d20}: ${chapter.chosen.outcome}.`),
    chapter.artLate && h('p', { class: 'alert' }, 'The painter failed, so this is the previous chapter\'s art. Repaint before publishing if you can.'),
    judged(chapter),
    field('Title', title),
    panels.map(panel => panel.node),
    asks.length ? h('fieldset', {}, h('legend', {}, 'What readers will vote on: three questions, each winner happens'), asks.map(ask => h('div', { class: 'line opt' }, ask.about, ask.options))) : null,
    options.length ? h('fieldset', {}, h('legend', {}, 'Ballot options'), options.map(option => h('div', { class: 'line opt' }, option.label, option.detail))) : null,
    h('div', { class: 'row-actions' },
      h('button', { class: 'primary', type: 'button', onclick: async () => { if (dirty) await save(); await act('draft/publish', {}, 'Published. The poll is open.'); } }, 'Approve and publish'),
      h('button', { type: 'button', onclick: save }, 'Save edits'),
      h('button', { type: 'button', onclick: async () => { if (dirty) await save(); await act('repaint', {}, 'Repainting all three panels.'); } }, 'Repaint art'),
    ),
    h('h3', {}, 'Or send it back'),
    note,
    h('div', { class: 'row-actions' }, h('button', { type: 'button', onclick: () => act('draft/rewrite', { note: note.value }, 'Writing it again.') }, 'Rewrite the whole chapter')),
    errorList(chapter),
  );
}

// ---- right column -------------------------------------------------------------------------

function direction(story) {
  const review = h('input', { type: 'checkbox', checked: story.review });
  const minutes = h('input', { type: 'number', min: 1, max: 10080, step: 1, value: story.pollMinutes });
  const style = h('select', { onchange: mark }, h('option', { value: 'questions', selected: story.pollStyle === 'questions' }, 'Three short questions'), h('option', { value: 'decision', selected: story.pollStyle === 'decision' }, 'One decision for the heroes'));
  const pipeline = h('select', { onchange: mark }, h('option', { value: 'v3', selected: story.pipeline !== 'full' && story.pipeline !== 'lean' }, 'Studio (v3): sets, continuity ledger, chief check'), h('option', { value: 'lean', selected: story.pipeline === 'lean' }, 'Lean (v2)'), h('option', { value: 'full', selected: story.pipeline === 'full' }, 'Full chain of checks (v1)'));
  const genre = h('select', { onchange: mark }, h('option', { value: '', selected: !story.genre }, 'None (older stories)'), ...(story.genres || []).map(item => h('option', { value: item.id, selected: story.genre === item.id }, `${item.label}: ${item.detail}`)));
  const length = h('input', { type: 'number', min: 1, max: 10000, step: 1, value: story.totalChapters || '', placeholder: 'open-ended' });
  const standing = h('textarea', { rows: 5, maxLength: 2000, placeholder: 'Where the story should head over the coming chapters. For example: build toward the lantern being a beacon for a drowned fleet; Odo betrays the Tidewardens by chapter 8.' }, story.direction);
  const next = h('textarea', { rows: 3, maxLength: 1000, placeholder: 'A one-off beat for the next chapter. For example: a storm hits mid-scene.' }, story.nextNote);
  [[review, 'checked'], [minutes], [style], [pipeline], [length], [standing], [next], [genre]].forEach(([node, prop], at) => keep(`dir-${at}`, node, prop));
  const unsaved = Object.keys(drafts).some(key => key.startsWith('dir-'));
  return h('section', { class: 'card' },
    h('h2', {}, 'Direction'),
    h('label', { class: 'switch' }, review, h('span', {}, h('strong', {}, 'Hold each new chapter for my approval'), h('small', {}, 'You review, edit and publish the draft. Readers wait meanwhile.'))),
    field('Upcoming storyline', standing, 'The narrator follows this in every chapter from now on. Readers never see it.'),
    field('Note for the next chapter only', next, 'Cleared once that chapter is published.'),
    h('h3', {}, 'How the next chapters are made'),
    field('Genre', genre, 'What kind of story this is. The course and the narrator follow its playbook (what a chapter is made of, what a big moment is, what to avoid). Applies from the next chapter that is written.'),
    field('What readers vote on', style, 'Three short questions about what happens next, or one decision for the heroes with a few plans. Applies from the next chapter that is written.'),
    field('Pipeline version', pipeline, 'Lean: one editor, a cheap picture check, at most one edit per panel. Full: every check of v1. Applies from the next chapter that is written.'),
    field('Poll length in minutes', minutes, 'Applies from the next poll. 1440 is one chapter a day.'),
    field('Story length in chapters', length, 'Leave empty for an open-ended story. With a number, the narrator steers toward a finale in that chapter.'),
    h('div', { class: 'row-actions' }, h('button', { class: 'primary', type: 'button',
      onclick: () => act('dials', { review: review.checked, direction: standing.value, nextNote: next.value, pollMinutes: Number(minutes.value), pollStyle: style.value, pipeline: pipeline.value, genre: genre.value, chapters: length.value.trim() ? Number(length.value) : null }, 'Direction saved.').then(ok => { if (ok) { forget('dir-'); draw(); } }) }, 'Save direction'),
      h('span', { class: 'chip warn', id: 'dir-unsaved', hidden: !unsaved }, 'Unsaved changes')),
    story.facts.length ? h('details', {}, h('summary', {}, `Canon so far (${story.facts.length} facts)`), h('ul', { class: 'user-facts' }, story.facts.map(fact => h('li', {}, fact)))) : null,
  );
}

const usd = (value, digits = 2) => (value == null ? 'not reported' : `$${Number(value).toFixed(digits)}`);

// Spend, straight from the ledger of OpenRouter calls. Nothing here is estimated.
function costs(story) {
  const c = S.costs;
  return h('section', { class: 'card' },
    h('h2', {}, 'Costs'),
    h('p', { class: 'muted' }, `Each figure is the cost OpenRouter reported for a call, recorded when the call returned. All time: ${usd(c.byStep.text || 0)} text, ${usd(c.byStep.art || 0)} art, ${usd(c.byStep.vision || 0)} vision.`),
    h('div', { class: 'cost-top' },
      h('div', {}, h('span', {}, 'This month'), h('strong', {}, usd(c.monthUsd, 2))),
      h('div', {}, h('span', {}, 'This story'), h('strong', {}, usd(c.storyUsd, 2))),
      h('div', {}, h('span', {}, 'All time'), h('strong', {}, usd(c.totalUsd, 2))),
    ),
    c.unreportedCalls ? h('p', { class: 'alert' }, `${c.unreportedCalls} successful call${c.unreportedCalls === 1 ? '' : 's'} came back without a cost from OpenRouter, so the total is too low by that much.`) : null,
    c.beforeLedgerUsd ? h('p', { class: 'muted' }, `Includes ${usd(c.beforeLedgerUsd, 4)} from before per-call tracking started.`) : null,
    h('p', { class: 'muted' }, 'There is no spending limit in the app: the cap is set on OpenRouter.'),
  );
}

// ---- People: who the users are, what they wrote, and what to do about it -----------------------
// This tab has its own data, fetched when it is opened and after each action.
const can = permission => (S.permissions || []).includes(permission);
const P = { support: null, box: null, boxCounts: null, boxStatus: '', users: null, counts: null, search: '', status: '', open: null, comments: null, error: '', confirm: '', loading: false };
async function loadPeople() {
  if (!can('iam.view')) return;
  P.loading = true;
  try {
    const query = new URLSearchParams({ search: P.search, status: P.status, limit: '100' });
    const [list, feed, box] = await Promise.all([api(`users?${query}`), can('comment.moderate') ? api('comments') : { comments: [] }, api(`box?status=${P.boxStatus}`)]);
    P.support = await api('support').catch(() => null);
    Object.assign(P, { users: list.users, counts: list.counts, comments: feed.comments, box: box.suggestions, boxCounts: box.counts, error: '' });
  } catch (error) { P.error = error.message; }
  P.loading = false;
  if (view() === 'admin/people') draw();
}
async function openUser(id) {
  try { P.open = (await api(`user?id=${encodeURIComponent(id)}`)).user; P.confirm = ''; } catch (error) { toast(error.message, true); }
  draw();
}
// One moderation action, then everything on the tab is read again.
async function moderateUser(path, body, done) {
  document.body.classList.add('busy');
  try {
    const answer = await api(path, body);
    const gone = answer.changed?.removed;
    toast(gone ? `${done} ${gone.comments} comment${gone.comments === 1 ? '' : 's'} and ${gone.suggestions} suggestion${gone.suggestions === 1 ? '' : 's'} removed.` : done);
    if (answer.changed?.deleted) P.open = null;
    else if (P.open) P.open = (await api(`user?id=${encodeURIComponent(P.open.id)}`)).user;
    P.confirm = '';
    await loadPeople();
  } catch (error) { if (error.message !== 'signed out') toast(error.message, true); }
  document.body.classList.remove('busy');
  draw();
}
const roleChips = roles => (roles || []).filter(id => id !== 'reader').map(id => h('span', { class: 'chip ok' }, id));
const statusChip = user => (user.status === 'disabled' ? h('span', { class: 'chip bad' }, 'banned') : null);

function people() {
  if (!can('iam.view')) return [h('section', { class: 'card' }, h('h2', {}, 'People'), h('p', { class: 'muted' }, 'Your role does not include seeing users.'))];
  if (!P.users && !P.loading && !P.error) loadPeople();
  // The account list and an open account take the full width; the smaller cards pair up.
  const wide = node => { node?.classList.add('span'); return node; };
  return [h('div', { class: 'duo' }, P.open ? wide(userCard(P.open)) : null, boxCard(), supportCard(), wide(usersCard()), can('comment.moderate') ? wide(commentsCard()) : null)];
}

function usersCard() {
  const search = h('input', { type: 'search', value: P.search, placeholder: 'Search by name, username or email', 'aria-label': 'Search users', onkeydown: event => { if (event.key === 'Enter') { P.search = event.target.value; loadPeople(); } } });
  const status = h('select', { 'aria-label': 'Which users', onchange: event => { P.status = event.target.value; loadPeople(); } },
    [['', 'Everyone'], ['active', 'Active'], ['disabled', 'Banned']].map(([value, label]) => h('option', { value, selected: P.status === value }, label)));
  const c = P.counts;
  return h('section', { class: 'card' },
    h('h2', {}, 'People'),
    c && h('p', { class: 'muted' }, `${c.total} account${c.total === 1 ? '' : 's'}, ${c.newThisWeek} new this week, ${c.banned} banned.`),
    h('div', { class: 'row' }, search, status, h('button', { type: 'button', onclick: () => { P.search = search.value; loadPeople(); } }, 'Search')),
    P.error && h('p', { class: 'alert' }, P.error),
    !P.users ? h('p', { class: 'muted' }, 'Loading…') : !P.users.length ? h('p', { class: 'muted' }, 'Nobody matches.') :
      h('div', { class: 'people-wrap' }, h('table', { class: 'people' },
        h('thead', {}, h('tr', {}, ['Name', 'Email', 'Signs in with', 'Joined', 'Last sign-in', ''].map(label => h('th', { scope: 'col' }, label)))),
        h('tbody', {}, P.users.map(user => h('tr', { class: P.open?.id === user.id ? 'on' : '' },
          h('td', {}, h('button', { class: 'link', type: 'button', onclick: () => openUser(user.id) }, user.name), user.username ? h('small', {}, ` @${user.username}`) : null, ' ', roleChips(user.roles), statusChip(user)),
          h('td', {}, user.email || '', user.email && !user.emailVerified ? h('small', { title: 'Nobody has proven this address belongs to them' }, ' unverified') : null),
          h('td', {}, [...(user.providers || []), user.email || user.username ? 'password' : null].filter(Boolean).join(', ')),
          h('td', {}, when(user.createdAt)),
          h('td', {}, user.lastLoginAt ? when(user.lastLoginAt) : 'never'),
          h('td', {}, h('button', { type: 'button', onclick: () => openUser(user.id) }, 'Open'))))))),
    P.users?.length === 100 && h('p', { class: 'muted' }, 'Showing the newest 100. Search to narrow it down.'));
}

function userCard(user) {
  const banned = user.status === 'disabled';
  const reason = h('input', { type: 'text', maxLength: 300, placeholder: 'Reason (kept in the record, not shown to them)', 'aria-label': 'Reason for the ban' });
  const sweep = h('input', { type: 'checkbox', checked: true });
  const confirming = P.confirm === user.id;
  const fact = (label, value) => h('div', { class: 'fact' }, h('span', {}, label), h('b', {}, value));
  return h('section', { class: 'card user' },
    h('div', { class: 'card-head' },
      h('h2', {}, user.name, ' ', roleChips(user.roles), statusChip(user)),
      h('button', { class: 'link', type: 'button', onclick: () => { P.open = null; draw(); } }, 'Close')),
    banned && h('p', { class: 'alert' }, `Banned ${when(user.statusChangedAt)}${user.statusChangedBy ? ` by ${user.statusChangedBy}` : ''}${user.statusReason ? `: ${user.statusReason}` : '.'}`),
    h('div', { class: 'user-facts' },
      fact('Username', user.username ? `@${user.username}` : 'none'),
      fact('Email', user.email ? `${user.email}${user.emailVerified ? '' : ' (unverified)'}` : 'none'),
      fact('Signs in with', [...(user.providers || []), user.hasPassword ? 'password' : null].filter(Boolean).join(', ') || 'nothing'),
      fact('Joined', when(user.createdAt)),
      fact('Last sign-in', user.lastLoginAt ? when(user.lastLoginAt) : 'never'),
      fact('Signed in on', `${user.sessionList.length} device${user.sessionList.length === 1 ? '' : 's'}`),
      fact('Votes on this story', String(user.votes.length)),
      fact('Favourites', String(user.favorites))),
    user.seeded && h('p', { class: 'muted' }, 'This user comes from auth.json: their password and desk role are set there.'),

    h('h3', {}, `Comments (${user.comments.length})`),
    user.comments.length ? h('ul', { class: 'calls' }, user.comments.map(item => h('li', {},
      h('span', {}, item.text), ' ',
      can('comment.moderate') && h('button', { class: 'link', type: 'button', onclick: async () => { try { await api('comment/remove', { chapter: item.chapter, id: item.id }); toast('Comment removed.'); } catch (error) { toast(error.message, true); } await openUser(user.id); loadPeople(); } }, 'Remove'),
      h('small', {}, `Chapter ${item.chapter}${item.label ? ` · for "${item.label}"` : ''} · ${when(item.at)}`)))) : h('p', { class: 'muted' }, 'None on this story.'),
    user.suggestions.length ? [h('h3', {}, `Suggestions for the founding vote (${user.suggestions.length})`),
      h('ul', { class: 'calls' }, user.suggestions.map(item => h('li', {}, h('span', {}, `${item.label}${item.detail ? `: ${item.detail}` : ''} `), h('span', { class: `chip ${item.state === 'rejected' ? 'bad' : 'ok'}` }, item.state), h('small', {}, `${item.question} · ${when(item.at)}`))))] : null,
    user.votes.length ? h('details', {}, h('summary', {}, `How they voted (${user.votes.length})`),
      h('ul', { class: 'calls' }, user.votes.map(vote => h('li', {}, h('span', {}, vote.label), h('small', {}, `Chapter ${vote.chapter} · ${vote.about}`))))) : null,
    h('details', {}, h('summary', {}, `Devices (${user.sessionList.length})`),
      user.sessionList.length ? h('ul', { class: 'calls' }, user.sessionList.map(session => h('li', {}, h('span', {}, session.device || 'Unknown browser'), h('small', {}, `Signed in ${when(session.createdAt)} with ${session.method} · last seen ${when(session.lastSeenAt)}`)))) : h('p', { class: 'muted' }, 'Not signed in anywhere.')),
    h('details', {}, h('summary', {}, `Record (${user.history.length})`),
      h('ul', { class: 'calls' }, user.history.map(entry => h('li', {}, h('span', {}, entry.action), h('small', {}, `${when(entry.at)}${entry.actor && entry.actor !== user.name ? ` · by ${entry.actor}` : ''}${entry.detail?.reason ? ` · ${entry.detail.reason}` : ''}${entry.detail?.role ? ` · ${entry.detail.role}` : ''}`))))),

    can('user.ban') && [
      h('h3', {}, 'Moderation'),
      banned
        ? h('div', { class: 'row-actions' }, h('button', { type: 'button', onclick: () => moderateUser('users/unban', { user: user.id }, `${user.name} can sign in again.`) }, 'Lift the ban'))
        : [h('div', { class: 'row' }, reason, h('button', { class: 'danger', type: 'button', onclick: () => moderateUser('users/ban', { user: user.id, reason: reason.value, removeContent: sweep.checked }, `${user.name} is banned and signed out.`) }, 'Ban')),
          h('label', { class: 'check' }, sweep, ' Also remove their comments and suggestions'),
          h('p', { class: 'muted' }, 'A ban signs them out everywhere and refuses every sign-in. Their email stays taken, so they cannot register it again. It can be lifted.')],
      h('div', { class: 'row-actions' },
        h('button', { type: 'button', onclick: () => moderateUser('users/signout', { user: user.id }, `${user.name} is signed out everywhere.`) }, 'Sign out everywhere'),
        h('button', { type: 'button', onclick: () => moderateUser('users/content/remove', { user: user.id }, 'Done.') }, 'Remove all they wrote'),
        can('user.delete') && h('button', { class: 'danger', type: 'button', onclick: () => {
          if (!confirming) { P.confirm = user.id; draw(); setTimeout(() => { if (P.confirm === user.id) { P.confirm = ''; draw(); } }, 6000); return; }
          moderateUser('users/delete', { user: user.id }, `${user.name}'s account is deleted.`);
        } }, confirming ? 'Click again to delete for good' : 'Delete account')),
      can('user.delete') && h('p', { class: 'muted' }, 'Deleting removes the account, its sign-ins, favourites and everything they wrote. It cannot be undone, and the email becomes free to register again. Their votes stay counted.')]);
}

// The suggestion box: what readers wrote to the makers from the corner of the reader page.
async function boxAct(path, body, done) {
  try { const answer = await api(path, body); Object.assign(P, { box: answer.suggestions, boxCounts: answer.counts }); if (P.boxStatus) await loadPeople(); toast(done(answer)); S.boxNew = answer.counts.new; }
  catch (error) { if (error.message !== 'signed out') toast(error.message, true); }
  draw();
}
function boxCard() {
  const list = P.box || [], c = P.boxCounts, edit = can('suggestion.moderate');
  const filter = h('select', { 'aria-label': 'Which suggestions', onchange: event => { P.boxStatus = event.target.value; loadPeople(); } },
    [['', 'All'], ['new', 'New'], ['read', 'Read'], ['done', 'Done']].map(([value, label]) => h('option', { value, selected: P.boxStatus === value }, label)));
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Suggestion box'), filter),
    h('p', { class: 'muted' }, c ? `${c.total} from readers, ${c.new} new. Anyone can write one from the corner of the reader page; each network address gets a few an hour.` : 'Loading…'),
    !list.length ? (c ? h('p', { class: 'muted' }, 'Nothing here.') : null) :
      h('ul', { class: 'calls box' }, list.map(item => h('li', { class: item.status === 'new' ? 'fresh' : '' },
        h('p', { class: 'box-body' }, item.body),
        h('small', {}, `${when(item.at)}${item.page ? ` · on ${item.page}` : ''} · `, item.user ? h('button', { class: 'link', type: 'button', onclick: () => openUser(item.user) }, item.name) : 'not signed in',
          item.address ? [' · from ', h('button', { class: 'link', type: 'button', title: 'What else came from this address', onclick: () => { overview.focus(item.address); go('overview', null, 'stats-people'); } }, item.address)] : '',
          item.fromSameAddress > 1 ? ` · ${item.fromSameAddress} from this network address` : '', ' ', h('span', { class: `chip ${item.status === 'new' ? 'bad' : 'ok'}` }, item.status)),
        edit && h('div', { class: 'box-actions' },
          item.status !== 'read' && h('button', { class: 'link', type: 'button', onclick: () => boxAct('box/status', { id: item.id, status: 'read' }, () => 'Marked as read.') }, 'Mark read'),
          item.status !== 'done' && h('button', { class: 'link', type: 'button', onclick: () => boxAct('box/status', { id: item.id, status: 'done' }, () => 'Marked as done.') }, 'Done'),
          h('button', { class: 'link', type: 'button', onclick: () => boxAct('box/remove', { id: item.id }, () => 'Removed.') }, 'Remove'),
          item.fromSameAddress > 1 && h('button', { class: 'link', type: 'button', onclick: () => boxAct('box/remove', { id: item.id, sameAddress: true }, answer => `Removed ${answer.removed} from that address.`) }, `Remove all ${item.fromSameAddress} from this address`))))));
}

// Votes as a currency: whether Stripe is set up, what each month brought in, the votes in circulation, every payment.
function supportCard() {
  const V = P.support;
  if (!V) return null;
  const st = V.status, cash = item => `${item.amount.toFixed(2)} ${item.currency.toUpperCase()}`;
  const setup = !st.keyConfigured ? 'Buying is not switched on: set the Wasmer secret STRIPE_SECRET_KEY (and STRIPE_WEBHOOK_SECRET for the endpoint /api/stripe/webhook). Earning and adding votes work without it.'
    : `${st.testMode ? 'Stripe test key: no real money moves.' : 'Stripe live key.'} ${st.webhookSecret ? 'Webhook secret set.' : 'No webhook secret: a payment is confirmed only when the buyer returns to the site.'} ${st.votesPerUnit} votes for 1 ${st.currency.toUpperCase()}.`;
  const words = { bought: 'bought', won: 'earned by winning', idea: 'earned with an approved idea', spent: 'added to polls', returned: 'returned', refunded: 'taken back after a refund', grant: 'granted' };
  return h('section', { class: 'card' },
    h('h2', {}, 'Votes'),
    h('p', { class: 'muted' }, setup),
    st.lastError && h('p', { class: 'muted' }, `Last Stripe error (${when(st.lastError.at)}): ${st.lastError.error}`),
    h('p', {}, `${V.held.votes} votes are held by ${V.held.accounts} account${V.held.accounts === 1 ? '' : 's'}.`, V.ledger.length ? ` So far: ${V.ledger.map(row => `${Math.abs(row.votes)} ${words[row.reason] || row.reason}`).join(', ')}.` : ''),
    V.months.length ? h('p', {}, V.months.map(month => `${month.month}: ${cash(month)} from ${month.packs}${month.livemode ? '' : ' (test)'}`).join(' · ')) : null,
    !V.payments.length ? h('p', { class: 'muted' }, 'No payments yet.') :
      h('ul', { class: 'calls box' }, V.payments.map(item => h('li', {},
        h('p', { class: 'box-body' }, `${cash(item)} for ${item.votes ?? 0} votes `, h('span', { class: `chip ${item.status === 'paid' ? 'ok' : 'bad'}` }, item.status), item.livemode ? '' : ' test'),
        h('small', {}, `${when(item.paidAt || item.at)}${item.country ? ` · ${item.country}` : ''} · `, item.user ? h('button', { class: 'link', type: 'button', onclick: () => openUser(item.user) }, item.userName) : 'account deleted')))));
}

function commentsCard() {
  const list = P.comments || [];
  return h('section', { class: 'card' },
    h('h2', {}, 'Latest comments'),
    !list.length ? h('p', { class: 'muted' }, 'No comments on this story yet.') :
      h('ul', { class: 'calls' }, list.slice(0, 40).map(item => h('li', {},
        item.user ? h('button', { class: 'link', type: 'button', onclick: () => openUser(item.user) }, item.name) : h('b', {}, `${item.name} (account deleted)`), item.banned ? [' ', h('span', { class: 'chip bad' }, 'banned')] : null, ': ',
        h('span', {}, item.text), ' ',
        h('button', { class: 'link', type: 'button', onclick: async () => { try { await api('comment/remove', { chapter: item.chapter, id: item.id }); toast('Comment removed.'); } catch (error) { toast(error.message, true); } if (P.open) await openUser(P.open.id); loadPeople(); } }, 'Remove'),
        h('small', {}, `Chapter ${item.chapter}${item.label ? ` · for "${item.label}"` : ''} · ${when(item.at)}`)))));
}

// Who may use the desk. Everyone is one kind of user; a role decides what they may do. Only an
// owner (permission iam.manage) sees the controls.
const ROLE_NOTES = { moderator: 'removes comments, handles suggestions', admin: 'everything on the desk', owner: 'everything, and decides who has which role' };
function adminsCard() {
  const manage = (S.permissions || []).includes('iam.manage');
  const who = h('input', { type: 'text', placeholder: 'email or username of an account', 'aria-label': 'Email or username of the account', autocomplete: 'off' });
  const role = h('select', { 'aria-label': 'Role' }, Object.keys(ROLE_NOTES).map(id => h('option', { value: id, selected: id === 'admin' }, `${id}: ${ROLE_NOTES[id]}`)));
  const change = on => act('users/role', { user: who.value, role: role.value, on }, on ? `That account now has the ${role.value} role.` : `That account no longer has the ${role.value} role.`);
  return h('section', { class: 'card' },
    h('h2', {}, 'Who can use the desk'),
    h('p', { class: 'muted' }, 'People sign in once, on the reader page or here, and their roles decide what they may do. A change holds from their next click.'),
    (S.admins || []).length ? h('ul', { class: 'looks' }, S.admins.map(user => h('li', {}, h('b', {}, `${user.username || user.name} `), `${user.email || ''} `, (user.roles || []).filter(id => id !== 'reader').map(id => h('span', { class: 'chip ok' }, id))))) : h('p', { class: 'muted' }, 'Nobody yet.'),
    manage ? h('div', { class: 'row' }, who, role,
      h('button', { type: 'button', onclick: () => change(true) }, 'Give role'),
      h('button', { type: 'button', onclick: () => change(false) }, 'Take role away')) : h('p', { class: 'muted' }, 'Only an owner can change roles.'));
}
function engineRoom(story) {
  const paused = story.status === 'paused';
  const mode = h('select', { 'aria-label': 'How the new story starts', onchange: mark }, h('option', { value: 'genesis' }, 'A founding vote by the readers'), h('option', { value: 'seed' }, 'The built-in story, The Salt Lantern'));
  const minutes = h('input', { type: 'number', min: 1, max: 10080, step: 1, value: Math.max(60, story.pollMinutes), 'aria-label': 'Founding vote length in minutes', oninput: mark });
  const restart = h('button', { class: confirmRestart ? 'danger' : '', type: 'button', onclick: () => {
    if (!confirmRestart) { confirmRestart = { mode: mode.value, minutes: Number(minutes.value) }; draw(); setTimeout(() => { if (confirmRestart) { confirmRestart = false; draw(); } }, 6000); return; }
    const chosen = confirmRestart;
    confirmRestart = false;
    act('restart', chosen, chosen.mode === 'seed' ? 'Story archived. The Salt Lantern starts again.' : 'Story archived. The founding vote is open.');
  } }, confirmRestart ? 'Click again to archive this story and start the new one' : 'Reset: archive this story and start a new one');
  const reset = h('section', { class: 'card' },
    h('h2', {}, 'Start a new story'),
    field('It starts with', mode),
    field('Founding vote length in minutes', minutes, 'With no votes the vote stays open. You can close it from here at any time.'),
    restart,
    S.archive?.length ? h('div', { class: 'archive-list' },
      h('h3', {}, 'Archive'),
      h('p', { class: 'muted' }, 'Readers see only the stories marked shown. Hidden ones stay here, with their costs and runs, and open from these links for the desk only.'),
      h('ul', {}, ...S.archive.map(old => h('li', { class: old.hidden ? 'hidden-story' : '' },
        h('a', { href: `/archive/${old.id}`, target: '_blank' }, `${old.title} (${old.chapters})`),
        ' ',
        h('button', { type: 'button', class: 'small', onclick: () => act('archive/show', { id: old.id, shown: Boolean(old.hidden) }, old.hidden ? `${old.title} is on the public shelf again.` : `${old.title} is hidden from readers.`) },
          old.hidden ? 'Hidden · show to readers' : 'Shown · hide from readers'))))) : null);
  // The engine card and the reset card: placed side by side by the Admin tab.
  return [h('section', { class: 'card' },
    h('h2', {}, 'Engine room'),
    h('div', { class: 'row-actions' },
      story.status !== 'ended' && h('button', { type: 'button', onclick: () => act(paused ? 'resume' : 'pause', {}, paused ? 'Resumed.' : 'Paused. Polls stay open but nothing is generated.') }, paused ? 'Resume the story' : 'Pause the story'),
      h('button', { type: 'button', onclick: () => act('relayout', {}, 'Checking the newest chapter\'s pictures again: faces for the bubbles, and anatomy.') }, 'Check the art again')),
    (() => {
      const newest = S.chapters.at(-1);
      return newest?.looks?.length ? h('ul', { class: 'looks' }, newest.looks.map((look, index) => h('li', {}, h('b', {}, `Panel ${index + 1}: `), lookNote(look)))) : null;
    })(),
    h('dl', { class: 'facts-list' },
      h('div', {}, h('dt', {}, 'Models'), h('dd', {}, h('button', { class: 'link', type: 'button', onclick: () => go('pipeline', 'models') }, 'See and change them under Pipeline, Models'))),
      h('div', {}, h('dt', {}, 'Last cron tick'), h('dd', {}, S.lastTick ? `${when(S.lastTick.at)} (#${S.lastTick.count})` : 'none yet')),
      h('div', {}, h('dt', {}, 'Started'), h('dd', {}, when(story.createdAt))),
    ),
    story.sheet && h('details', {}, h('summary', {}, 'Character model sheet'), h('img', { class: 'art', src: story.sheet, alt: 'Character model sheet', loading: 'lazy' })),
    h('h3', {}, 'Recent jobs'),
    S.jobs.length ? h('ul', { class: 'jobs' }, S.jobs.map(job => h('li', {},
      h('span', { class: `chip ${job.status === 'done' ? 'ok' : job.status === 'running' ? 'warn' : 'bad'}` }, job.status),
      ` ${job.kind}${job.input?.chapter ? ` ${job.input.chapter}` : ''} · ${when(job.startedAt)}`,
      job.error && h('small', {}, job.error)))) : h('p', { class: 'muted' }, 'None yet.'),
  ), reset];
}

function chapterList() {
  const done = S.chapters.filter(chapter => chapter.script && chapter.n !== S.story.current || chapter.state === 'closed').reverse();
  if (!done.length) return null;
  return h('section', { class: 'card' },
    h('h2', {}, 'Chapters and votes'),
    done.map(chapter => h('details', { class: 'past' },
      h('summary', {}, h('strong', {}, `${chapter.n}. ${chapter.script.title}`),
        h('span', { class: 'muted' }, (chapter.script.options.length || chapter.script.questions?.length) ? ` · ${chapter.total} vote${chapter.total === 1 ? '' : 's'}` : ' · final chapter')),
      h('div', { class: 'past-body' },
        chapter.images[0] && h('img', { class: 'art', src: chapter.images[0], alt: '', loading: 'lazy' }),
        h('div', {},
          chapter.chosen && h('p', {}, `Came from “${chapter.chosen.label}” (${decided(chapter.chosen)}), d20 = ${chapter.chosen.d20}.`),
          chapter.script.options.length ? h('ol', { class: 'tally' }, chapter.script.options.map((option, index) => h('li', { class: chapter.winner === index ? 'won' : '' },
            h('span', {}, option.label), h('b', {}, String(chapter.counts[index] || 0))))) : null,
          chapter.winner == null && chapter.state === 'closed' && chapter.script.options.length ? h('p', { class: 'muted' }, 'Closed by a director\'s own storyline.') : null,
          h('p', { class: 'muted' }, chapter.script.recap),
          errorList(chapter),
        ),
      ))),
  );
}

setInterval(() => {
  const timer = $('timer');
  if (timer) timer.textContent = `Closes in ${left(timer.dataset.closes)}`;
}, 1000);

async function loop() {
  if ($('login').hidden) await refresh();
  setTimeout(loop, S?.jobRunning ? 4000 : 10_000);
}
// A first request that fails for any reason but "signed out" (a deploy in progress, a dropped
// connection) is tried again; only a real 401 brings up the sign-in form (api() does that).
for (let attempt = 0; !S && $('login').hidden && attempt < 15; attempt += 1) {
  await refresh(true);
  if (!S && $('login').hidden) {
    $('desk').hidden = false;
    $('desk').replaceChildren(h('section', { class: 'card' }, h('h2', {}, 'Connecting'), h('p', { class: 'muted' }, 'The server did not answer. It may be restarting after an update. Trying again; you are still signed in.')));
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}
if (!S) showLogin();
loop();

// A hero's sheet in one line, and the form that writes sheets for a story that has none.
function sheetWords(sheet) {
  return [`${sheet.kind}${sheet.age ? `, ${sheet.age}` : ''}`, Object.entries(sheet.abilities || {}).map(([key, value]) => `${key} ${value}`).join(', '), sheet.skills?.length && `skills: ${sheet.skills.map(skill => `${skill.name} (${skill.level})`).join(', ')}`, sheet.weaknesses?.length && `weak spots: ${sheet.weaknesses.join('; ')}`, sheet.gear?.length && `carries: ${sheet.gear.join(', ')}`].filter(Boolean).join(' | ');
}
function sheetsForm(story) {
  const note = h('input', { type: 'text', id: 'sheets-note', placeholder: 'Optional note, e.g. Maren is a woman', 'aria-label': 'Note for the character sheets' });
  const has = story.cast.some(member => member.sheet);
  return h('div', { class: 'row' }, note,
    h('button', { type: 'button', onclick: () => act('cast/sheets', { note: note.value }, 'Writing the sheets and painting the cast again. It takes about a minute.') }, has ? 'Write the sheets again' : 'Write character sheets'),
    h('p', { class: 'muted' }, 'New stories get their sheets when they are built. This writes them for the story that is running: looks are rewritten to match and the cast picture is painted again (about $0.10). Earlier chapters keep their art.'));
}


// ---- Map: the whole world map as the writer has it, also the places no reader has reached yet ----
const A = { view: null, loading: false, error: '', at: 0 };
async function loadAtlas(force = false) {
  if (A.loading || (!force && A.view && Date.now() - A.at < 20_000)) return;
  A.loading = true;
  try { A.view = await api('atlas'); A.error = ''; A.at = Date.now(); } catch (error) { A.error = error.message; }
  A.loading = false;
  if (view() === 'story/map') draw();
}
function mapView() {
  if (!A.view && !A.error) { loadAtlas(); return [h('section', { class: 'card' }, h('h2', {}, 'Map'), h('p', { class: 'muted' }, 'Loading the map…'))]; }
  if (A.error) return [h('section', { class: 'card' }, h('h2', {}, 'Map'), h('p', { class: 'muted' }, `The map did not load: ${A.error}`), h('button', { type: 'button', onclick: () => { A.error = ''; loadAtlas(true); } }, 'Try again'))];
  loadAtlas();
  const atlas = A.view.atlas;
  if (!atlas?.maps?.length) return [h('section', { class: 'card' }, h('h2', {}, 'Map'), h('p', { class: 'muted' }, 'This story has no map yet. Maps are drawn for stories written prose first, after each chapter.'))];
  const all = { n: Infinity, page: Infinity };
  const seen = item => item.n != null && item.n > 0;
  const where = item => (seen(item) ? `chapter ${item.n}, page ${(item.page || 0) + 1}` : 'not in the story yet');
  return [h('p', { class: 'muted' }, 'Every place on the map, also the ones readers have not reached yet. Readers see the land from the start and a place only once a page shows it.'),
    h('div', { class: 'duo' }, atlas.maps.map(map => {
      const places = atlas.places.filter(place => place.map === map.id);
      return h('section', { class: 'card' },
        h('h2', {}, map.id === 'region' ? map.name || 'The region' : atlas.places.find(place => place.id === map.id)?.name || map.name),
        h('p', { class: 'muted' }, `${map.km < 1.5 ? `${Math.round(map.km * 1000)} m` : `${map.km} km`} across${atlas.art?.[map.id] ? ', painted' : ', not painted yet'}`),
        h('div', { class: 'atlas-box' }, drawMap(atlas, map.id, all)),
        places.length ? h('details', {}, h('summary', {}, `Places (${places.length})`), h('ul', { class: 'looks' }, places.map(place => h('li', {}, h('b', {}, `${place.name || place.kind}: `), `${place.kind}${place.note ? `, ${place.note}` : ''}`, h('span', { class: 'muted' }, ` · ${where(place)}`))))) : null);
    }))];
}

// ---- Costs in detail, and Models: both read /api/admin/costs, fetched when the tab is opened ----
async function loadCosts(force = false) {
  if (C.loading || (!force && C.report && Date.now() - C.at < 20_000)) return;
  C.loading = true;
  try { C.report = await api('costs'); C.error = ''; C.at = Date.now(); } catch (error) { C.error = error.message; }
  C.loading = false;
  if (tab === 'costs' || view() === 'pipeline/models') draw();
}
async function loadModels(fresh = false) {
  if (M.loading) return;
  M.loading = true;
  try { M.view = await api(fresh ? 'models?fresh=1' : 'models'); M.error = ''; } catch (error) { M.error = error.message; }
  M.loading = false;
  if (view() === 'pipeline/models') draw();
}
const barValue = (row, key) => (key === 'label' ? String(row.label) : key === 'each' ? (row.calls ? row.usd / row.calls : null) : row[key]);
function bars(rows, total, head = ['', 'Calls', 'Each', 'Total', 'Share', ''], id = null) {
  const top = Math.max(...rows.map(row => row.usd), 0.000001);
  const keys = [['label', 'text'], ['calls'], ['each'], ['usd'], [total ? 'usd' : null], [null]];
  return h('table', { class: 'cost-table bars' },
    id ? sortHead(id, head.map((label, i) => [label || i === 0 ? keys[i][0] : null, label || (i === 0 ? 'Name' : ''), keys[i][1]])) : h('thead', {}, h('tr', {}, head.map(label => h('th', {}, label)))),
    h('tbody', {}, rows.map(row => h('tr', {},
      h('td', {}, row.label, row.note ? h('small', {}, row.note) : null),
      h('td', {}, String(row.calls)), h('td', {}, usd(row.calls ? row.usd / row.calls : 0, 3)), h('td', {}, h('b', {}, usd(row.usd, 2))),
      h('td', {}, total ? `${Math.round(100 * row.usd / total)}%` : ''),
      h('td', { class: 'bar' }, h('i', { class: row.kind || '', style: `width:${Math.max(1, Math.round(100 * row.usd / top))}%` }))))));
}
function callRow(entry, stages, jobs, previous) {
  const stage = stages.find(item => item.id === entry.step);
  const run = entry.job && entry.job !== previous?.job ? jobs[entry.job] : null;
  const state = !entry.ok ? h('span', { class: 'chip bad' }, 'failed')
    : entry.kept === false ? h('span', { class: 'chip warn' }, 'not used')
      : entry.kept === true ? h('span', { class: 'chip ok' }, 'used') : null;
  return [
    run !== null && entry.job !== previous?.job && entry.job ? h('tr', { class: 'run' }, h('td', { colSpan: 8 },
      `Run started ${when(run?.startedAt || entry.at)}${run?.rewrite ? ', a rewrite asked for on the desk' : run?.by === 'director' ? ', started from the desk' : ''}${run?.status === 'lost' ? '. This run stopped before it finished (a deploy or a restart); the next run picked up what was saved.' : run?.status === 'error' ? '. This run failed.' : ''}`)) : null,
    h('tr', { class: unused(entry) ? 'waste' : '' },
      h('td', {}, new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })),
      h('td', {}, stage?.label || entry.step, entry.panel ? h('small', {}, `panel ${entry.panel}${entry.round > 1 ? `, attempt ${entry.round}` : ''}${entry.plain ? ', plain prompt' : entry.refs != null ? `, ${entry.refs} reference${entry.refs === 1 ? '' : 's'}` : ''}`) : entry.round > 1 ? h('small', {}, `round ${entry.round}`) : null),
      h('td', {}, entry.thumb ? h('a', { href: entry.thumb, target: '_blank' }, h('img', { class: 'thumb', src: entry.thumb, alt: `Panel ${entry.panel || ''}`, loading: 'lazy', onerror: event => { event.target.closest('a').remove(); } })) : null),
      h('td', {}, entry.model || entry.requestedModel || '', entry.requestedModel && entry.model && entry.requestedModel !== entry.model ? h('small', {}, `asked for ${entry.requestedModel}`) : null),
      h('td', {}, entry.promptTokens != null ? `${tokens(entry.promptTokens)} in, ${tokens(entry.completionTokens)} out` : ''),
      h('td', {}, `${(entry.ms / 1000).toFixed(0)} s`),
      h('td', {}, h('b', {}, entry.costUsd == null ? (entry.ok ? 'not reported' : '') : usd(entry.costUsd, 4))),
      h('td', { class: 'what' }, state, entry.error ? h('small', { class: 'bad' }, entry.error) : null, entry.lost ? h('small', {}, entry.lost) : null,
        entry.flaws?.length ? h('small', {}, `Mistakes found: ${entry.flaws.join(' ')}`) : null, entry.why && entry.ok ? h('small', {}, `Sent back because: ${entry.why}`) : null)),
  ];
}
// One page of a long list, and the buttons to move through it. `id` names the list.
function paged(id, items, size) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const at = Math.min(C.page[id] || 0, pages - 1);
  const go = to => () => { C.page[id] = to; draw(); };
  return { items: items.slice(at * size, (at + 1) * size), nav: pages > 1 ? h('div', { class: 'pager' },
    h('button', { type: 'button', disabled: at === 0, onclick: go(at - 1) }, 'Previous'),
    h('span', {}, `Page ${at + 1} of ${pages}, ${items.length} rows`),
    h('button', { type: 'button', disabled: at >= pages - 1, onclick: go(at + 1) }, 'Next')) : null };
}
// Sortable cost tables: a click on a column header sorts by it (numbers biggest first, words A to Z),
// a second click turns the order round, a third goes back to the table's own order. `id` names the table.
function sortHead(id, cols) {
  const now = C.sort[id];
  return h('thead', {}, h('tr', {}, cols.map(([key, label]) => {
    if (!key) return h('th', {}, label);
    const on = now?.key === key;
    const flip = () => {
      const first = cols.find(col => col[0] === key)[2] === 'text' ? 'asc' : 'desc';
      C.sort[id] = !on ? { key, dir: first } : now.dir === first ? { key, dir: first === 'asc' ? 'desc' : 'asc' } : undefined;
      for (const page of Object.keys(C.page)) if (page === id || page.startsWith(`${id}:`)) C.page[page] = 0;
      draw();
    };
    return h('th', { 'aria-sort': on ? (now.dir === 'asc' ? 'ascending' : 'descending') : null },
      h('button', { class: 'link sort', type: 'button', title: 'Sort by this column', onclick: flip }, label, h('span', { 'aria-hidden': 'true' }, on ? (now.dir === 'asc' ? ' ↑' : ' ↓') : '')));
  })));
}
// Rows in the order chosen with sortHead; `value` gives a row's value for a column. Empty values go last.
function sortRows(id, rows, value) {
  const now = C.sort[id];
  if (!now) return rows;
  const sign = now.dir === 'asc' ? 1 : -1;
  return rows.map((row, index) => ({ row, index, v: value(row, now.key) })).sort((a, b) => {
    const blankA = a.v == null || a.v === '', blankB = b.v == null || b.v === '';
    if (blankA || blankB) return blankA - blankB || a.index - b.index;
    const diff = typeof a.v === 'string' ? a.v.localeCompare(b.v, undefined, { numeric: true }) : a.v - b.v;
    return sign * diff || a.index - b.index;
  }).map(item => item.row);
}
function costPage() {
  if (!C.report && !C.loading && !C.error) loadCosts();
  if (!C.report) return [h('section', { class: 'card' }, h('h2', {}, 'Every call'), h('p', { class: C.error ? 'alert' : 'muted' }, C.error || 'Loading the ledger.'))];
  const { stages, jobs } = C.report;
  const stories = C.report.stories || [];
  if (C.story !== 'all' && !stories.some(story => story.key === C.story)) C.story = 'all';
  const shown = C.story === 'all' ? stories : stories.filter(story => story.key === C.story);
  const several = shown.length > 1;
  const entries = C.story === 'all' ? C.report.entries : C.report.entries.filter(entry => entry.storyKey === C.story);
  // Chapters of every story on show, the newest first; a chapter is told apart by story and number.
  const chapters = shown.flatMap(story => story.chapters.map(chapter => ({ ...chapter, story })));
  const inChapter = (entry, chapter) => entry.chapter === chapter.n && entry.storyKey === chapter.story.key;
  const picker = h('select', { id: 'cost-story', 'aria-label': 'Which story', onchange: event => { C.story = event.target.value; C.page = {}; C.open.clear(); draw(); } },
    h('option', { value: 'all', selected: C.story === 'all' }, `All stories, ${usd(sum(C.report.entries), 2)}`),
    stories.map(story => h('option', { value: story.key, selected: C.story === story.key }, `${story.title}${story.current ? ' (running)' : story.startedAt ? `, started ${new Date(story.startedAt).toLocaleDateString([], { dateStyle: 'medium' })}` : ''}, ${usd(sum(C.report.entries.filter(entry => entry.storyKey === story.key)), 2)}`)));
  const total = sum(entries);
  const wasted = entries.filter(unused);
  const failed = entries.filter(entry => !entry.ok);
  const perChapter = chapters.map(chapter => ({ chapter, calls: entries.filter(entry => inChapter(entry, chapter)) })).filter(row => row.calls.length);
  const last = perChapter.slice(-5);
  const kindOf = step => stages.find(stage => stage.id === step)?.kind || 'other';
  const stageRows = stages.map(stage => { const calls = entries.filter(entry => entry.step === stage.id); return { label: stage.label, kind: stage.kind, calls: calls.length, usd: sum(calls) }; }).filter(row => row.calls);
  const modelRows = [...new Set(entries.map(entry => entry.model || entry.requestedModel || 'unknown'))].map(model => {
    const calls = entries.filter(entry => (entry.model || entry.requestedModel || 'unknown') === model);
    return { label: model, calls: calls.length, usd: sum(calls), note: calls.some(entry => entry.promptTokens != null) ? `${tokens(sum(calls, entry => entry.promptTokens || 0))} tokens in, ${tokens(sum(calls, entry => entry.completionTokens || 0))} out` : '' };
  }).sort((a, b) => b.usd - a.usd);
  const viewsTotal = sum(chapters, chapter => chapter.views);
  const callValue = (entry, key) => ({
    at: String(entry.at), stage: stages.find(item => item.id === entry.step)?.label || entry.step, model: entry.model || entry.requestedModel || '',
    tokens: entry.promptTokens != null ? (entry.promptTokens || 0) + (entry.completionTokens || 0) : null, ms: entry.ms, cost: entry.costUsd,
    state: !entry.ok ? 'failed' : entry.kept === false ? 'not used' : entry.kept === true ? 'used' : '',
  })[key];
  const head = [['chapter', 'Chapter', 'text'], ['calls', 'Calls'], ['text', 'Text'], ['art', 'Pictures'], ['vision', 'Checks'], ['unused', 'Not used'], ['total', 'Total'], ['views', 'Views'], ['readers', 'Readers'], ['perView', 'Per view']];
  const setups = shown.map(story => ({ chapter: null, story, calls: entries.filter(entry => entry.chapter == null && entry.storyKey === story.key) }));
  const chapterValue = ({ chapter, story, calls }, key) => {
    if (key === 'chapter') return chapter ? `${several ? `${story.title} ` : ''}${String(chapter.n).padStart(4, '0')}` : `${several ? `${story.title} ` : ''}0000`;
    if (key === 'calls') return calls.length;
    if (key === 'unused') return sum(calls.filter(unused));
    if (key === 'total') return sum(calls);
    if (['text', 'art', 'vision'].includes(key)) return sum(calls.filter(entry => kindOf(entry.step) === key));
    if (!chapter) return null;
    if (key === 'perView') return chapter.views ? sum(calls) / chapter.views : null;
    return chapter[key];
  };
  const byTime = [...perChapter.map(row => ({ ...row, story: row.chapter.story })), ...setups].filter(row => row.calls.length).sort((a, b) => String(b.calls.at(-1).at).localeCompare(String(a.calls.at(-1).at)));
  const listed = paged('chapters', sortRows('chapters', byTime, chapterValue), 10);
  const chapterRows = listed.items.map(({ chapter, story, calls }) => {
    const key = `${story.key}:${chapter ? chapter.n : 'setup'}`;
    const callPage = paged(`calls:${key}`, sortRows('calls', calls, callValue), 25);
    const open = C.open.has(key);
    const cost = sum(calls), by = kind => sum(calls.filter(entry => kindOf(entry.step) === kind));
    return [
      h('tr', { class: `chapter-row${open ? ' open' : ''}`, tabIndex: 0, role: 'button', 'aria-expanded': String(open),
        onclick: () => { open ? C.open.delete(key) : C.open.add(key); draw(); }, onkeydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.target.click(); } } },
        h('td', {}, chapter ? `${chapter.n}. ${chapter.title || 'not written yet'}` : story.key === 'other' ? 'Founding votes and pitches that were dropped' : 'Setup: world, cast, sheets, music', several ? h('small', {}, story.title) : null),
        h('td', {}, String(calls.length)), h('td', {}, usd(by('text'), 3)), h('td', {}, usd(by('art'), 3)), h('td', {}, usd(by('vision'), 3)),
        h('td', { class: sum(calls.filter(unused)) ? 'bad' : '' }, usd(sum(calls.filter(unused)), 3)), h('td', {}, h('b', {}, usd(cost, 3))),
        h('td', {}, chapter ? String(chapter.views) : ''), h('td', {}, chapter ? String(chapter.readers) : ''), h('td', {}, chapter?.views ? usd(cost / chapter.views, 3) : '')),
      open ? h('tr', { class: 'calls-row' }, h('td', { colSpan: head.length }, h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table call-table' },
        sortHead('calls', [['at', 'Time'], ['stage', 'Stage', 'text'], [null, 'Picture'], ['model', 'Model', 'text'], ['tokens', 'Tokens'], ['ms', 'Took'], ['cost', 'Cost'], ['state', 'What became of it', 'text']]),
        // Run headings only make sense in time order, so a sorted list leaves them out.
        h('tbody', {}, callPage.items.map((entry, index) => callRow(entry, stages, jobs, C.sort.calls ? entry : callPage.items[index - 1])))), callPage.nav))) : null,
    ];
  });
  const ranked = perChapter.filter(row => row.chapter.views).map(row => ({ ...row, cost: sum(row.calls) })).sort((a, b) => a.cost / a.chapter.views - b.cost / b.chapter.views);
  return [
    h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Where the money goes'), h('button', { class: 'link', type: 'button', onclick: () => loadCosts(true) }, C.loading ? 'Loading' : 'Refresh')),
      h('div', { class: 'row' }, picker),
      h('p', { class: 'muted' }, entries.length ? `${entries.length} calls. Every figure is what OpenRouter charged for that call.` : 'No calls have been made for this story yet. Choose another story, or all of them, above.'),
      h('div', { class: 'cost-top four' },
        h('div', {}, h('span', {}, 'A chapter costs'), h('strong', {}, last.length ? usd(sum(last.flatMap(row => row.calls)) / last.length, 2) : 'no chapter yet'), h('small', {}, last.length ? `average of the last ${last.length}` : '')),
        h('div', {}, h('span', {}, 'Paid, not used'), h('strong', {}, usd(sum(wasted), 2)), h('small', {}, total ? `${Math.round(100 * sum(wasted) / total)}% of the story's spend, ${wasted.length} calls` : '')),
        h('div', {}, h('span', {}, 'Failed calls'), h('strong', {}, String(failed.length)), h('small', {}, failed.length ? `${usd(sum(failed), 3)} charged for them` : 'none')),
        h('div', {}, h('span', {}, 'Per view'), h('strong', {}, viewsTotal ? usd(total / viewsTotal, 3) : 'no views yet'), h('small', {}, `${viewsTotal} chapter view${viewsTotal === 1 ? '' : 's'} counted`))),
      h('h3', {}, 'By stage of the pipeline'), h('div', { class: 'people-wrap' }, bars(sortRows('stages', stageRows, barValue), total, undefined, 'stages')),
      h('h3', {}, 'By model'), (() => { const page = paged('models', sortRows('models', modelRows, barValue), 10); return [h('div', { class: 'people-wrap' }, bars(page.items, total, undefined, 'models')), page.nav]; })()),
    h('section', { class: 'card' },
      h('h2', {}, 'Chapter by chapter'),
      h('p', { class: 'muted' }, 'Open a chapter to see every call it took, in order: the stage, the picture, the model, and whether readers ever saw the result. Views are counted from version 0.33.0 on; a reader opening a chapter again within half an hour is one view.'),
      h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table chapters-table' }, sortHead('chapters', head), h('tbody', {}, chapterRows))), listed.nav),
    ranked.length > 1 ? h('section', { class: 'card' },
      h('h2', {}, 'Cost against readership'),
      h('p', { class: 'muted' }, 'Chapters from the cheapest per view to the dearest. Open the dearest ones above to see what made them cost more.'),
      (() => { const page = paged('ranked', sortRows('ranked', ranked.map(row => ({ label: `${row.chapter.n}. ${row.chapter.title}`, calls: row.chapter.views, usd: row.cost, note: `${row.chapter.views} views, ${row.chapter.readers} readers, ${usd(row.cost / row.chapter.views, 3)} a view` })), barValue), 10); return [h('div', { class: 'people-wrap' }, bars(page.items, 0, ['', 'Views', 'Per view', 'Cost', '', ''], 'ranked')), page.nav]; })()) : null,
  ];
}

// Models: one model per job, chosen from OpenRouter's catalogue, used from the next call.
function modelsCard() {
  if (!M.view && !M.loading && !M.error) loadModels();
  if (!C.report && !C.loading && !C.error) loadCosts();
  const roles = (M.view?.modelRoles || S.modelRoles)?.list || [];
  const known = M.view?.catalogue || null;
  const quality = (M.view?.modelRoles || S.modelRoles)?.imageQuality || '';
  const entries = C.report?.entries || [];
  const chaptersDone = new Set(entries.filter(entry => entry.chapter != null).map(entry => `${entry.storyKey}:${entry.chapter}`)).size;
  const stepsOf = { text: ['write', 'genesis', 'cast', 'keep'], plan: ['plan'], level: ['level'], judge: ['judge'], check: ['check'], vision: ['look'], image: ['paint', 'repaint', 'sheet', 'model', 'plate'], music: ['music'] };
  const price = (role, id) => {
    const model = known?.[role.kind]?.find(item => item.id === id);
    if (!model) return known ? 'Not in OpenRouter\'s list.' : '';
    if (role.kind === 'image') return [model.references ? `Takes up to ${model.references} reference pictures.` : 'Takes no reference pictures, so faces and clothes will drift between panels.', model.formats?.includes('jpeg') ? 'Answers in JPEG.' : 'Answers in its own format (PNG is cropped and resized here).', 'Priced per picture: see the Costs tab after the first chapter.'].join(' ');
    return model.inUsd == null || (!model.inUsd && !model.outUsd) ? '' : `$${model.inUsd} in, $${model.outUsd} out per million tokens.`;
  };
  const inputs = {};
  const qualitySelect = h('select', { id: 'model-quality', onchange: mark }, ['low', 'medium', 'high'].map(value => h('option', { value, selected: value === quality }, value)));
  const rows = roles.map(role => {
    const input = h('input', { type: 'text', id: `model-${role.id}`, list: `models-${role.kind}`, maxLength: 120, value: role.chosen, placeholder: role.model, autocomplete: 'off', spellcheck: false, oninput: event => { mark(); hint.textContent = price(role, event.target.value.trim() || role.model); } });
    inputs[role.id] = input;
    const hint = h('small', {}, price(role, role.model));
    const calls = entries.filter(entry => stepsOf[role.id].includes(entry.step) && entry.chapter != null);
    const spent = sum(calls);
    return h('div', { class: 'model-row' },
      h('div', {}, h('strong', {}, role.label), h('span', { class: 'muted' }, role.does)),
      h('div', {}, h('label', { class: 'field' }, h('span', {}, role.chosen ? 'Chosen for this story' : role.from === 'default' ? 'Using the default' : 'Follows the narrator'), input, hint),
        role.id === 'image' ? h('label', { class: 'field' }, h('span', {}, 'Picture quality, for painters that have the setting'), qualitySelect) : null),
      h('div', { class: 'model-cost' }, role.id === 'music' ? h('span', { class: 'muted' }, 'about $0.04 a loop') : chaptersDone && calls.length ? [h('strong', {}, usd(spent / chaptersDone, 3)), h('span', { class: 'muted' }, `a chapter so far, ${+(calls.length / chaptersDone).toFixed(1)} call${calls.length === chaptersDone ? '' : 's'}`)] : h('span', { class: 'muted' }, 'no calls yet')));
  });
  const save = () => act('models', { models: { ...Object.fromEntries(Object.entries(inputs).map(([id, input]) => [id, input.value.trim()])), imageQuality: qualitySelect.value } }, 'Models saved. They are used from the next call.').then(() => loadModels());
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Models'), h('button', { class: 'link', type: 'button', onclick: () => loadModels(true) }, M.loading ? 'Loading' : 'Refresh from OpenRouter')),
    h('p', { class: 'muted' }, 'Each job in the pipeline has its own model. Type or pick an OpenRouter model id; leave a field empty to go back to what it shows in grey. A change applies from the very next call, also in the middle of a chapter, and stays when a new story starts.'),
    M.error ? h('p', { class: 'alert' }, M.error) : null,
    M.view && !known ? h('p', { class: 'alert' }, 'OpenRouter\'s model list could not be read just now, so ids are not checked: a mistyped id will only show up as a failed call.') : null,
    ['text', 'vision', 'image', 'music'].map(kind => h('datalist', { id: `models-${kind}` }, (known?.[kind] || []).map(model => h('option', { value: model.id }, model.inUsd != null && kind !== 'image' ? `${model.name}, $${model.inUsd} in, $${model.outUsd} out` : model.name)))),
    h('div', { class: 'model-rows' }, rows),
    h('div', { class: 'row-actions' }, h('button', { class: 'primary', type: 'button', onclick: save }, 'Save models')));
}
