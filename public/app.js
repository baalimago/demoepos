// The reader. It draws everything from GET /api/story; all story text goes in with textContent.
import { placeLetters, tailOf, toFrame } from './layout.js';
import { weather } from './fx.js';
import { makeAtlas } from './atlas.js';
import { makeIndex } from './glossary.js';
import { makeDock } from './dock.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};

// ---- sound -----------------------------------------------------------------------------------
// The story's theme, looped quietly, only for readers who ask for it. The clip is not made to
// loop, so two copies overlap by a few seconds and fade across each other at the seam.
const sound = { on: localStorage.getItem('sound') === 'on', src: null, ctx: null, gain: null, buffer: null, timer: 0, playing: [] };
const FADE = 3, LEVEL = 0.3;
function soundLabel() {
  const button = $('sound');
  button.hidden = !sound.src;
  button.textContent = sound.on ? 'Sound on' : 'Sound off';
  button.setAttribute('aria-pressed', String(sound.on));
}
function stopSound() {
  clearTimeout(sound.timer);
  for (const node of sound.playing) { try { node.stop(); } catch {} }
  sound.playing = [];
}
function playLoop() {
  const { ctx, buffer } = sound;
  if (!sound.on || !buffer || ctx.state !== 'running') return;
  const fade = Math.min(FADE, buffer.duration / 4);
  const source = ctx.createBufferSource(), envelope = ctx.createGain(), at = ctx.currentTime;
  source.buffer = buffer;
  envelope.gain.setValueAtTime(0, at);
  envelope.gain.linearRampToValueAtTime(1, at + fade);
  envelope.gain.setValueAtTime(1, at + buffer.duration - fade);
  envelope.gain.linearRampToValueAtTime(0, at + buffer.duration);
  source.connect(envelope).connect(sound.gain);
  source.start(at);
  sound.playing = [...sound.playing.slice(-1), source];
  sound.timer = setTimeout(playLoop, (buffer.duration - fade) * 1000);
}
async function startSound() {
  if (!sound.on || !sound.src) return;
  try {
    if (!sound.ctx) {
      sound.ctx = new (window.AudioContext || window.webkitAudioContext)();
      sound.gain = sound.ctx.createGain();
      sound.gain.gain.value = LEVEL;
      sound.gain.connect(sound.ctx.destination);
    }
    if (sound.ctx.state !== 'running') await sound.ctx.resume();
    if (sound.loaded !== sound.src) {
      const wanted = sound.src;
      const bytes = await (await fetch(wanted)).arrayBuffer();
      const buffer = await sound.ctx.decodeAudioData(bytes);
      if (wanted !== sound.src) return;
      sound.buffer = buffer; sound.loaded = wanted;
      stopSound();
    }
    if (!sound.playing.length) playLoop();
  } catch { /* a browser that will not play it stays silent */ }
}
function setTheme(src) {
  if (src === sound.src) return;
  sound.src = src || null;
  if (!sound.src) stopSound();
  soundLabel();
  if (sound.ctx) startSound(); // the theme changed while playing
}
$('sound').addEventListener('click', () => {
  sound.on = !sound.on;
  localStorage.setItem('sound', sound.on ? 'on' : 'off');
  soundLabel();
  if (sound.on) startSound(); else stopSound();
});
// A returning reader who chose sound: browsers only let it start after a first tap or key.
for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => { if (sound.on && !sound.playing.length) startSound(); }, { passive: true });
document.addEventListener('visibilitychange', () => { if (sound.ctx) (document.hidden ? sound.ctx.suspend() : sound.on && sound.ctx.resume()); });

// ---- the reader's account --------------------------------------------------------------------
// Optional. Signed in, a reader has one voting identity everywhere, can star chapters, see how
// their votes went and comment on an open poll.
let me = { user: null, providers: {}, votes: [], story: null };
let shop = null; // how votes work here and this reader's balance (GET /api/support)
const post = async (path, body) => {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(json.error || 'That did not work.');
  return json;
};
function setMe(next) {
  me = next;
  $('account').textContent = me.user ? me.user.name : 'Sign in';
  document.querySelectorAll('.star').forEach(paintStar); // the chapter on screen is drawn once, so its star is updated in place
  if (!me.user) $('votes-badge').hidden = true;
  loadShop(); // the balance belongs to whoever is signed in
  if (view) render();
}
// A failed answer (a deploy in progress, a dropped connection) is not "signed out": try again.
async function loadMe(attempt = 0) {
  try {
    const response = await fetch('/api/me', { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    setMe(await response.json());
  } catch { if (attempt < 5) setTimeout(() => loadMe(attempt + 1), 2000 * (attempt + 1)); }
}
let registering = false;
function signinMode(register) {
  registering = register;
  $('mode-login').setAttribute('aria-selected', String(!register));
  $('mode-register').setAttribute('aria-selected', String(register));
  $('name-row').hidden = !register;
  $('acc-name').required = register;
  $('acc-password').autocomplete = register ? 'new-password' : 'current-password';
  $('signin-go').textContent = register ? 'Create my account' : 'Sign in';
  $('signin-error').textContent = '';
}
function openSignin(why) {
  const box = $('signin-providers');
  const links = Object.entries(me.providers || {}).filter(([, ready]) => ready).map(([name]) => {
    const link = el('a', `provider ${name}`, `Continue with ${{ google: 'Google', github: 'GitHub' }[name]}`);
    link.href = `/auth/${name}`;
    return link;
  });
  box.replaceChildren(...(links.length ? links : [el('p', 'sheet-note', 'Sign-in with Google and GitHub is coming. For now, register with an email.')]));
  signinMode(false);
  if (why) $('signin-error').textContent = why;
  $('signin').showModal();
}
function openMine() {
  const body = $('mine-body');
  const parts = [el('p', 'sheet-lead', `Signed in as ${me.user.name}${me.user.email ? ` (${me.user.email})` : ''}.`)];
  parts.push(el('h3', '', 'Your votes in this story'));
  if (me.votes.length) {
    const list = el('ol', 'my-votes');
    for (const vote of me.votes) {
      const row = el('li', vote.won === true ? 'won' : vote.won === false ? 'lost' : '');
      const link = el('a', '', `Chapter ${vote.chapter}`);
      link.href = `/chapter/${vote.chapter}`;
      row.append(link, el('span', 'about', vote.about), el('span', 'label', vote.label), el('em', 'how', vote.open ? 'poll open' : vote.won ? 'it happened' : 'outvoted'));
      list.append(row);
    }
    const settled = me.votes.filter(vote => vote.won != null);
    parts.push(list);
    if (settled.length) parts.push(el('p', 'sheet-note', `The story went your way ${settled.filter(vote => vote.won).length} of ${settled.length} times.`));
  } else parts.push(el('p', 'sheet-note', 'No votes yet. Your votes will be listed here with how each one went.'));
  parts.push(el('h3', '', 'Favourite chapters'));
  if (me.user.favorites.length) {
    const list = el('ul', 'my-favs');
    for (const item of [...me.user.favorites].reverse()) {
      const row = el('li');
      if (item.story === me.story) { const link = el('a', '', `Chapter ${item.n}: ${item.title}`); link.href = `/chapter/${item.n}`; row.append(link); }
      else row.append(el('span', '', `${item.storyTitle}, chapter ${item.n}: ${item.title}`));
      list.append(row);
    }
    parts.push(list);
  } else parts.push(el('p', 'sheet-note', 'Press the star beside a chapter title to keep it here.'));
  if (me.user.role === 'admin') { const desk = el('a', 'sheet-go', "Open the director's desk"); desk.href = '/admin'; parts.push(desk); }
  const out = el('button', 'sheet-go quiet', 'Sign out');
  out.type = 'button';
  out.onclick = async () => { try { setMe(await post('/api/account/logout', {})); } catch {} $('mine').close(); load(); };
  parts.push(out);
  body.replaceChildren(...parts);
  $('mine').showModal();
}
$('account').addEventListener('click', () => (me.user ? openMine() : openSignin()));
$('mode-login').addEventListener('click', () => signinMode(false));
$('mode-register').addEventListener('click', () => signinMode(true));
$('signin-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('signin-error').textContent = '';
  try {
    await post(registering ? '/api/account/register' : '/api/account/login', { email: $('acc-email').value, password: $('acc-password').value, name: $('acc-name').value });
    location.reload(); // a page load after sign-in lets the browser offer to save the password
  } catch (error) { $('signin-error').textContent = error.message; }
});
function paintStar(star) {
  star.hidden = !me.user; // favourites belong to an account
  const on = isFav(Number(star.dataset.n));
  star.classList.toggle('on', on);
  star.textContent = on ? '★' : '☆';
  star.setAttribute('aria-pressed', String(on));
  star.setAttribute('aria-label', on ? 'Remove this chapter from your favourites' : 'Add this chapter to your favourites');
}
const isFav = n => Boolean(me.user?.favorites.some(item => item.story === me.story && item.n === n));
async function toggleFav(n) {
  if (!me.user) return openSignin('Sign in to keep favourite chapters.');
  try { setMe(await post('/api/favorite', { chapter: n, on: !isFav(n) })); } catch {}
}

// What readers said for and against the alternatives of one chapter's poll. `open`: the poll
// is still running, so a signed-in reader can add to it.
function drawComments(chapter, ballot) {
  const box = el('section', 'talk');
  const comments = chapter.comments || [];
  box.append(el('h3', '', comments.length ? `The argument (${comments.length})` : 'The argument'));
  if (!comments.length) box.append(el('p', 'talk-none', ballot ? 'Nobody has argued a case yet. Why should your alternative win?' : 'Nobody argued a case on this poll.'));
  const list = el('ul', 'talk-list');
  for (const item of comments) {
    const row = el('li');
    const head = el('p', 'talk-who');
    head.append(el('b', '', item.name), el('span', '', item.label ? ` for “${item.label}”` : ''));
    if (me.user?.id === item.by) {
      const remove = el('button', 'talk-remove', 'remove');
      remove.type = 'button';
      remove.onclick = async () => { try { const next = await post('/api/comment/remove', { chapter: chapter.n, id: item.id }); delete $('chapter').dataset.n; apply(next); } catch {} };
      head.append(remove);
    }
    row.append(head, el('p', 'talk-text', item.text));
    list.append(row);
  }
  if (comments.length) box.append(list);
  if (!ballot) return box;
  if (!me.user) {
    const ask = el('button', 'talk-signin', 'Sign in to argue your case');
    ask.type = 'button';
    ask.onclick = () => openSignin();
    box.append(ask);
    return box;
  }
  const form = el('form', 'talk-form');
  const pick = el('select');
  pick.setAttribute('aria-label', 'The alternative you are arguing for');
  pick.append(new Option('In general', ''));
  if (ballot.questions) ballot.questions.forEach((question, at) => question.options.forEach((option, index) => pick.append(new Option(`${question.title}: ${option.label}`, `${at}:${index}`))));
  else ballot.options.forEach((option, index) => pick.append(new Option(option.label, `0:${index}`)));
  const words = el('textarea');
  words.maxLength = 400; words.rows = 2; words.required = true; words.placeholder = 'Make your case in a sentence or two.';
  words.setAttribute('aria-label', 'Your comment');
  const note = el('p', 'talk-note');
  const send = el('button', '', 'Post');
  send.type = 'submit';
  form.append(pick, words, send, note);
  form.onsubmit = async event => {
    event.preventDefault();
    const [question, option] = pick.value ? pick.value.split(':').map(Number) : [null, null];
    try { const next = await post('/api/comment', { chapter: chapter.n, question, option, text: words.value }); talkDraft = ''; apply(next); } catch (error) { note.textContent = error.message; }
  };
  words.value = talkDraft;
  words.oninput = () => { talkDraft = words.value; };
  box.append(form);
  return box;
}
let talkDraft = ''; // a comment being typed survives the page's periodic redraw

let view = null;        // last /api/story answer
let worldMap = null;    // the map beside the story (atlas.js), made once the page is set up
let bookIndex = null;   // the index of obscure things (glossary.js)
let dock = null;        // keeps the map and index buttons off the lettering (dock.js)
const indexUsed = new WeakMap(); // per drawn chapter: entries already linked on an earlier page
// A link to /chapter/3 opens on chapter 3; the plain address follows the newest chapter.
const linked = () => Number(/^\/chapter\/(\d+)\/?$/.exec(location.pathname)?.[1] || 0);
let shown = linked();   // chapter number on screen
let follow = !shown;    // jump to the newest chapter when one arrives
let clockSkew = 0;      // server time minus browser time
let busy = false;

const FORTUNE = d20 => d20 === 1 ? 'Fortune was cruel' : d20 <= 7 ? 'Fortune was unkind' : d20 <= 14 ? 'Fortune was even-handed' : d20 <= 19 ? 'Fortune was kind' : 'Fortune smiled';
const OUTCOME = d20 => d20 === 1 ? 'Disaster' : d20 <= 7 ? 'Failure' : d20 <= 14 ? 'Success, at a cost' : d20 <= 19 ? 'Clean success' : 'Triumph';

// Tells the server a chapter was opened, once per chapter per visit and only if the reader
// stays on it for two seconds, so the desk can hold cost against readership.
const viewed = new Set();
function countView(n) {
  if (archive || viewed.has(n)) return;
  setTimeout(() => {
    if (viewed.has(n) || $('chapter').dataset.n !== String(n) || document.hidden) return;
    viewed.add(n);
    fetch('/api/view', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter: n }), keepalive: true }).catch(() => {});
  }, 2000);
}

// /archive/<id> shows a story that was reset: read-only, no ballot.
const archive = /^\/archive\/(archive-\d{14})\/?$/.exec(location.pathname)?.[1] || null;

async function load() {
  try {
    const response = await fetch(archive ? `/api/archive/${archive}` : '/api/story', { cache: 'no-store' });
    apply(await response.json());
  } catch { /* keep what is on screen; the next poll tries again */ }
}

function apply(next) {
  const before = view?.chapters.length || 0;
  view = next;
  clockSkew = Date.parse(next.time) - Date.now();
  const count = next.chapters.length;
  if (count && !shown && archive) {
    // An archived story is finished: it opens at its beginning, never at its last chapter
    // (Lorentz 2026-12-19), and nothing new arrives to follow.
    shown = 1;
    follow = false;
  } else if (count && !shown && !archive) {
    // Arriving without a chapter in the address: a new reader starts at chapter 1; a returning
    // one continues where they stopped, or at the first chapter that came out since.
    const note = readNote(next.story.key);
    shown = note ? Math.min(count, note.at === note.of && count > note.of ? note.at + 1 : note.at) : 1;
    follow = shown === count;
  } else if (count && (follow || !shown || shown > count || count > before && shown === before)) shown = count;
  // A new chapter came out while the reader sat on the page (often just after voting, at the
  // foot of the old chapter): it starts at its top, on its first panel, and the address follows
  // (Lorentz 2026-12-14). The jump is instant so no page further down counts as reached.
  // A reader who opened the newest chapter by its address follows the story too.
  if (!before && count && shown === count && !archive) follow = true;
  const arrived = before > 0 && count > before && shown === count && !archive;
  if (arrived && linked() && linked() !== count) history.replaceState(null, '', `/chapter/${count}`);
  if (count && !archive) writeNote(next.story.key, shown, count);
  render();
  if (arrived) scrollTo({ top: 0, behavior: 'instant' });
}

function render() {
  if (!bookIndex) bookIndex = makeIndex({ getView: () => view, getShown: () => shown });
  drawView();
  if (!worldMap) worldMap = makeAtlas({ getView: () => view, getShown: () => shown });
  worldMap.tick();
  bookIndex.tick();
  if (!dock) dock = makeDock();
  dock.tick();
}
function drawView() {
  const { story, chapters, ballot, generating, genesis } = view;
  setTheme(story?.audio?.src || null);
  if (story) {
    const titled = chapters.find(item => item.n === shown);
    document.title = titled && location.pathname !== '/' ? `${story.title}, chapter ${titled.n}: ${titled.title}` : `${story.title} · Demoepos`;
    $('title').textContent = story.title;
    $('tagline').textContent = story.tagline;
    // The pre-story (backstory, or the concept when a story has none). Some stories saved the
    // word "None" for an empty backstory, so that counts as none.
    const real = text => typeof text === 'string' && !/^\s*(none|null|n\/a)?\s*$/i.test(text) ? text : '';
    const prologue = view.pitch ? '' : real(story.backstory) || real(story.concept); // the pitch shows it in full below
    // While a chapter is on the page the story comes first: everything about the story folds away.
    const reading = Boolean(chapters.length) && !view.pitch && !genesis;
    // Before any chapter it sits on the cover; once reading, it opens chapter 1 above the page,
    // so a reader starting the story learns the world first (Lorentz 2026-12-19).
    $('backstory').hidden = !prologue || reading;
    $('backstory').textContent = prologue;
    $('prologue').hidden = !prologue || !reading || shown !== 1;
    $('prologue-text').textContent = prologue;
    if ($('about').dataset.reading !== String(reading)) { $('about').dataset.reading = String(reading); $('about').open = !reading; }
    $('about').classList.toggle('folded', reading);
    // ...and the comic is the first thing on the page: the story's name rides in the top bar
    // and the cover (title, tagline, about) moves below the chapter.
    document.body.classList.toggle('reading', reading);
    document.querySelector('.strap').textContent = reading ? story.title : 'A comic you steer';
    $('goal').hidden = !story.objective;
    if (story.objective) $('goal').replaceChildren(el('b', '', 'The goal'), el('span', '', story.objective));
    $('crew').hidden = Boolean(view.pitch) || !story.cast?.some(member => member.sheet); // the pitch shows its own casting
    if (!$('crew').hidden && $('crew').dataset.for !== JSON.stringify(story.cast)) { $('crew').dataset.for = JSON.stringify(story.cast); $('crew-cards').replaceChildren(...story.cast.map(crewCard)); }
    $('premise').hidden = !story.premise?.length || chapters.length > 1 && shown > 1;
    if (story.premise?.length) $('premise').replaceChildren(...story.premise.map(item => { const li = el('li'); li.append(el('small', '', item.title), el('span', '', item.label)); return li; }));
    $('founded').hidden = !story.founding;
    if (story.founding && $('founded').dataset.for !== story.title) {
      $('founded').dataset.for = story.title;
      $('founded-cards').replaceChildren(...questionCards(story.founding.map(question => ({ ...question, myVote: null })), true));
    }
    $('from-archive').hidden = !archive;
    $('issue').textContent = view.pitch ? `The pitch · number ${view.pitch.n} of at most ${view.pitch.maxPitches}` : genesis ? 'A new story is being founded' : archive ? `From the archive · ${chapters.length} chapter${chapters.length === 1 ? '' : 's'}` : chapters.length
      ? `Chapter ${chapters.length}${story.totalChapters ? ` of ${story.totalChapters}` : ''}${story.status === 'ended' ? ' · complete' : ''}`
      : 'Issue #1 is on the press';
  }
  $('cover').classList.toggle('small', chapters.length > 0);

  // Pager
  const pager = $('pager');
  pager.hidden = chapters.length < 2;
  const dots = $('dots');
  const furthest = archive ? chapters.length : readNote(story.key)?.read || shown;
  dots.replaceChildren(...chapters.map(chapter => {
    const item = el('li');
    const button = el('button', `${chapter.n === shown ? 'on' : ''}${chapter.n > furthest ? ' unread' : ''}`.trim(), String(chapter.n));
    button.type = 'button';
    button.setAttribute('aria-label', `Chapter ${chapter.n}: ${chapter.title}`);
    if (chapter.n === shown) button.setAttribute('aria-current', 'true');
    button.onclick = () => go(chapter.n);
    item.append(button);
    return item;
  }));
  $('prev').disabled = shown <= 1;
  $('next').disabled = shown >= chapters.length;

  // Chapter
  const chapter = chapters.find(item => item.n === shown);
  const article = $('chapter');
  article.hidden = !chapter;
  if (chapter && article.dataset.n !== String(chapter.n)) {
    article.dataset.n = String(chapter.n);
    countView(chapter.n);
    article.replaceChildren(...drawChapter(chapter));
    article.querySelectorAll('.panel').forEach(letter);
    startReveal();
    article.querySelectorAll('.die').forEach(die => rollWatch.observe(die));
  }
  readBar();

  const newest = shown === chapters.length;
  const founding = $('genesis');
  founding.hidden = !genesis;
  if (genesis) drawGenesis(founding, genesis);
  const pitchBox = $('pitch');
  pitchBox.hidden = !view.pitch || view.pitch.rebuilding;
  if (!pitchBox.hidden) drawPitch(pitchBox, view.pitch, story);
  const press = $('press');
  press.hidden = !(generating && newest);
  if (!press.hidden) drawPress(press, view.progress, genesis ? 'The votes are counted. The world is being built from them; then chapter one is written and painted. It takes a few minutes.' : chapters.length
    ? 'The votes are in. The next chapter is being written and painted, usually within a few minutes.'
    : 'The first chapter is being written and painted. It usually takes a few minutes.', chapters.length + 1);


  const box = $('ballot');
  if (archive && newest) { box.hidden = false; const back = el('a', 'jump', 'This story is in the archive. Go to the one running now'); back.href = '/'; box.replaceChildren(back); }
  else if (ballot && newest) {
    box.hidden = false;
    // Someone is typing a comment: leave the ballot alone until they are done.
    if (!(box.contains(document.activeElement) && document.activeElement.matches('textarea, select'))) { drawBallot(box, ballot); box.append(drawComments(chapters.find(item => item.n === ballot.chapter), ballot)); }
  }
  else if (story?.status === 'ended' && newest) { box.hidden = false; box.replaceChildren(el('h2', 'end', 'The End'), el('p', 'hint', 'Thank you for steering.')); }
  else if (story?.status === 'paused' && newest) { box.hidden = false; box.replaceChildren(el('p', 'hint', 'The story is paused while the engine is looked at.')); }
  else { box.hidden = true; }
  syncEnd();
  // The end of a chapter that is not the newest: straight on to the next one, as in any reader.
  const onward = $('onward');
  onward.hidden = newest || !chapters.length;
  if (!onward.hidden && onward.dataset.n !== `${shown}/${chapters.length}/${Boolean(ballot)}`) {
    onward.dataset.n = `${shown}/${chapters.length}/${Boolean(ballot)}`;
    const following = chapters.find(item => item.n === shown + 1);
    const forth = el('button', 'next-chapter');
    forth.type = 'button';
    forth.append(el('small', '', 'Next chapter'), el('span', '', `${following.n}. ${following.title}`));
    forth.onclick = () => go(shown + 1);
    onward.replaceChildren(forth);
    if (shown + 1 < chapters.length) {
      const jump = el('button', 'jump quiet', ballot ? `Skip to the latest (chapter ${chapters.length}) and vote` : `Skip to the latest (chapter ${chapters.length})`);
      jump.type = 'button';
      jump.onclick = () => go(chapters.length);
      onward.append(jump);
    }
  }
}

// The reader's own place in each story, kept in this browser: the chapter they were on, how
// many chapters existed then, and the furthest one they opened.
const noteKey = key => `place:${key}`;
function readNote(key) { try { const note = JSON.parse(localStorage.getItem(noteKey(key))); return note && Number.isInteger(note.at) ? note : null; } catch { return null; } }
function writeNote(key, at, of) { try { const old = readNote(key); localStorage.setItem(noteKey(key), JSON.stringify({ at, of, read: Math.max(at, old?.read || 0) })); } catch {} }

function go(n, push = true) {
  shown = n;
  follow = n === view.chapters.length;
  if (!archive) writeNote(view.story.key, n, view.chapters.length);
  if (push && !archive && linked() !== n) history.pushState(null, '', `/chapter/${n}`);
  render();
  // To the top of the new chapter at once: a smooth glide from the foot of the old one would
  // pass every page of the new one and mark them all reached.
  scrollTo({ top: 0, behavior: 'instant' });
}

let behindOpen = (() => { try { return localStorage.getItem('behind') === '1'; } catch { return false; } })();
// One effect from the library over one picture, aimed at the spot it comes from
// and blown the way the picture check saw.
// Weather that belongs to the place, not to the moment: it keeps falling in a panel whose own
// effect is a spark, a glare or a jolt (Lorentz, 2026-12-11: no snow in chapter 4's middle panel,
// whose effect was the sparks from Trundle's hatch).
const AIR = ['snow', 'rain', 'sand', 'ash', 'fog', 'dust'];
const ambientOf = panels => { const kinds = panels.map(panel => panel.fx?.kind).filter(kind => AIR.includes(kind)); return kinds.sort((a, b) => kinds.filter(k => k === b).length - kinds.filter(k => k === a).length)[0] || null; };
function addFx(figure, art, fx, keep = null, ground = null, ledges = null, ambient = null) {
  art.querySelectorAll('.fx').forEach(old => old.remove());
  figure.classList.remove('hit-shake', 'hit-flash');
  // The glow of the picture's lights, and weather and particles, are drawn live on a canvas (fx.js);
  // strong light and impact stay in the style sheet.
  const drawn = weather(art, fx, art.querySelector('img'), keep, ground, ledges);
  if (ambient && fx?.kind && !AIR.includes(fx.kind) && fx.kind !== 'frost' && fx.kind !== 'wet') weather(art, { kind: ambient, at: null, wind: fx.wind || null }, art.querySelector('img'), keep, ground, ledges, { extra: true });
  if (drawn || !fx?.kind) return;
  const layer = el('i', `fx fx-${fx.kind}${fx.at ? ' spot' : ''}${fx.wind ? ` wind-${fx.wind}` : ''}`);
  if (fx.at) { layer.style.setProperty('--x', `${fx.at[0] * 100}%`); layer.style.setProperty('--y', `${fx.at[1] * 100}%`); }
  art.append(layer);
  if (fx.kind === 'shake' || fx.kind === 'flash') figure.classList.add(`hit-${fx.kind}`);
}

function drawChapter(chapter) {
  const parts = [];
  const head = el('header', 'chapter-head');
  const star = el('button', 'star');
  star.type = 'button';
  star.dataset.n = String(chapter.n);
  paintStar(star);
  star.onclick = () => toggleFav(chapter.n);
  const title = el('h2', '', chapter.title);
  title.append(star);
  head.append(el('p', 'kicker', `Chapter ${chapter.n}`), title);
  parts.push(head);
  // The vote, the dice and the bookkeeping give away what the chapter is about to show, so
  // they wait behind a fold under the panels for whoever is curious.
  const behind = [];
  if (chapter.chosen) {
    const verdict = el('div', 'verdict');
    const die = el('div', 'die');
    die.dataset.roll = String(chapter.chosen.d20);
    die.setAttribute('role', 'img');
    die.setAttribute('aria-label', `The twenty-sided die rolled ${chapter.chosen.d20}`);
    die.innerHTML = '<svg viewBox="0 0 100 100" aria-hidden="true"><polygon points="50,3 91,26 91,74 50,97 9,74 9,26"/><polygon class="facet" points="50,19 83,73 17,73"/><path d="M50 3V19M50 19 91 26M50 19 9 26M83 73 91 26M83 73 91 74M83 73 50 97M17 73 9 26M17 73 9 74M17 73 50 97"/></svg>';
    die.append(el('span', 'pips', String(chapter.chosen.d20)), el('small', '', 'd20'));
    const words = el('div', 'verdict-words');
    words.append(
      el('p', 'verdict-label', { director: "Director's call", narrator: 'No votes came in, so the narrator chose' }[chapter.chosen.by] || 'The readers chose'),
    );
    if (chapter.chosen.picks) {
      words.firstChild.textContent = { director: "Director's call: what happens next", narrator: 'No votes came in, so chance decided what happens next' }[chapter.chosen.by] || 'The readers decided what happens next';
      const picks = el('ul', 'verdict-picks');
      for (const pick of chapter.chosen.picks) picks.append(el('li', '', pick.label));
      words.append(picks, el('p', 'verdict-meta', `rolled ${chapter.chosen.d20} · ${FORTUNE(chapter.chosen.d20)}`));
    } else words.append(
      el('p', 'verdict-choice', chapter.chosen.label),
      el('p', 'verdict-meta', `${chapter.chosen.by === 'readers' ? `${chapter.chosen.votes} of ${chapter.chosen.total} vote${chapter.chosen.total === 1 ? '' : 's'} · ` : ''}rolled ${chapter.chosen.d20} · ${OUTCOME(chapter.chosen.d20)}`),
    );
    verdict.append(die, words);
    behind.push(verdict);
  }

  // Each panel is a picture with its lettering on it, like a printed comic: the caption in a
  // corner, the speech bubbles beside their speakers. letter() puts them there once the panel
  // is on the page and its size is known.
  const strip = el('div', `panels lay-${chapter.layout || 'wide-top'}`);
  const beside = chapter.layout === 'tall-left' || chapter.layout === 'tall-right'; // strips at half the page's width
  const ambient = ambientOf(chapter.panels) || (AIR.includes(chapter.panels.find(panel => panel.air)?.air) ? chapter.panels.find(panel => panel.air).air : null);
  if (chapter.panels.some(panel => panel.page)) strip.classList.add('book');
  chapter.panels.forEach((panel, index) => {
    if (panel.page) { strip.append(drawPage(chapter, panel, index)); return; }
    const shape = panel.shape || (index === 0 ? 'wide' : 'tall');
    const figure = el('figure', `panel ${shape}${shape === 'wide' && beside ? ' half' : ''}`);
    const frame = el('div', 'frame');
    if (panel.image) {
      const img = el('img');
      if (panel.image.srcset) {
        img.srcset = panel.image.srcset;
        img.sizes = shape === 'wide' && !beside ? '(max-width: 1000px) 100vw, 950px' : '(max-width: 620px) 100vw, 500px';
      }
      if (panel.image.w) { img.width = panel.image.w; img.height = panel.image.h; }
      img.src = panel.image.src;
      img.alt = `Chapter ${chapter.n}, panel ${index + 1}`;
      img.loading = index === 0 ? 'eager' : 'lazy';
      img.decoding = 'async';
      if (!panel.image.w) img.addEventListener('load', () => letter(figure), { once: true });
      // The picture sits in its own clipped box so it can drift and carry weather without
      // moving the lettering, which may hang over the frame's edge.
      const art = el('div', `art drift-${index % 3}`);
      figure.classList.add(`energy-${panel.energy || 'calm'}`);
      figure.addEventListener('click', event => { if (figure.classList.contains('later')) { event.stopPropagation(); stepPanel(1); } }, true);
      art.append(img);
      if (!calm) addFx(figure, art, panel.fx, panel.keep, panel.ground, panel.ledges, ambient);
      frame.append(art);
      if (director) {
        // The director picks the moving effect per panel while arranging; saved for all readers.
        // Sparks, embers and fireflies also take a colour, and "Aim" sets where the effect comes
        // from (first click on the picture) and, for sparks, the way they burst (second click).
        const tools = el('div', 'fx-pick');
        const pick = el('select');
        pick.setAttribute('aria-label', 'Effect on this panel');
        for (const name of ['none', 'rain', 'snow', 'sand', 'fog', 'dust', 'ash', 'frost', 'wet', 'dark', 'sparks', 'embers', 'fireflies', 'glare', 'flicker', 'shake', 'flash']) { const option = el('option', '', name === 'none' ? 'no effect' : name); option.value = name; option.selected = name === (panel.fx?.kind || 'none'); pick.append(option); }
        const tint = el('input'); tint.type = 'color'; tint.value = panel.fx?.color || '#ffb050'; tint.title = 'Colour of the sparks, embers or fireflies';
        const aim = el('button', '', 'Aim'); aim.type = 'button'; aim.title = 'Click where the effect comes from, then (sparks) where it flies';
        const coloured = () => ['sparks', 'embers', 'fireflies'].includes(pick.value);
        const show = () => { tint.hidden = !coloured(); aim.hidden = pick.value === 'none'; };
        const save = async (extra = {}) => {
          const body = { chapter: chapter.n, panel: index, effect: pick.value, ...(coloured() && (tint.dataset.set || panel.fx?.color) ? { color: tint.value } : {}), ...extra };
          const response = await fetch('/api/admin/effect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
          if (!response.ok) return;
          const fx = pick.value === 'none' ? null : { kind: pick.value, at: body.at || panel.fx?.at || null, wind: panel.fx?.wind || null, ...(body.color ? { color: body.color } : {}), ...(pick.value === 'sparks' && (body.to || panel.fx?.to) ? { to: body.to || panel.fx.to } : {}) };
          panel.fx = fx; void figure.offsetWidth; addFx(figure, art, panel.fx, panel.keep, panel.ground, panel.ledges, ambient);
        };
        pick.onchange = () => { show(); save(); };
        tint.onchange = () => { tint.dataset.set = '1'; save(); };
        aim.onclick = event => {
          event.stopPropagation(); aim.textContent = 'Click the source';
          const spots = [], where = click => { const box = art.getBoundingClientRect(); return [(click.clientX - box.left) / box.width, (click.clientY - box.top) / box.height].map(v => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000); };
          const take = click => {
            click.stopPropagation(); click.preventDefault(); spots.push(where(click));
            if (pick.value === 'sparks' && spots.length === 1) { aim.textContent = 'Click where they fly'; return; }
            art.removeEventListener('click', take, true); aim.textContent = 'Aim';
            save({ at: spots[0], ...(spots[1] ? { to: spots[1] } : {}) });
          };
          art.addEventListener('click', take, true);
        };
        tools.append(pick, tint, aim); show();
        frame.append(tools);
      }
    } else {
      frame.classList.add('blank');
      if (panel.placeholder) { frame.classList.add('to-paint'); frame.append(el('p', 'placeholder', panel.placeholder)); }
    }
    figure.append(frame);
    figure.panel = panel;
    resizeWatch.observe(frame);
    // The picture first, then the words: lettering pops in, in reading order, once the panel is
    // on screen. A click on the picture hides the lettering to show the whole drawing.
    if (calm) figure.classList.add('seen'); else seenWatch.observe(figure);
    frame.title = 'Click to see the picture without the text';
    frame.onclick = () => { if (!arranging) frame.classList.toggle('peek'); };
    strip.append(figure);
  });
  parts.push(strip);
  if (chapter.conditions?.when || chapter.conditions?.weather) behind.push(el('p', 'conditions', [chapter.conditions.when, chapter.conditions.weather].filter(Boolean).join(' · ')));
  if (chapter.consequences?.length) {
    const marks = el('section', 'marks');
    marks.append(el('h3', '', 'What this changed, for good'));
    const list = el('ul');
    for (const item of chapter.consequences) list.append(el('li', '', item));
    marks.append(list);
    behind.push(marks);
  }
  if (chapter.poll) behind.push(drawResult(chapter));
  if (behind.length) {
    const fold = el('details', 'behind');
    fold.open = behindOpen;
    fold.ontoggle = () => { behindOpen = fold.open; try { localStorage.setItem('behind', fold.open ? '1' : ''); } catch {} };
    fold.append(el('summary', '', 'Behind this chapter: the vote, the dice and what changed'), ...behind);
    parts.push(fold);
  }
  if (chapter.poll && chapter.comments?.length) parts.push(drawComments(chapter, null));
  if (chapter.artLate) parts.push(el('p', 'late', 'The art for this chapter is late, so the story runs over the previous picture.'));
  return parts;
}

// A page of a picture-book chapter (novel mode): a passage of the story, its dialogue, and now
// and then a picture. Two pictures a chapter keep a chapter within its budget. The page steps in
// like a panel; it has no lettering on a picture, so letter() leaves it alone.
// A box of running water: the same picture inside the box, rippled by an SVG filter (made once).
function waterLayer(src, box) {
  if (!document.getElementById('ripple')) {
    const holder = document.createElement('div');
    holder.innerHTML = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><filter id="ripple" x="-5%" y="-5%" width="110%" height="110%"><feTurbulence type="fractalNoise" baseFrequency="0.006 0.045" numOctaves="2" seed="4"><animate attributeName="baseFrequency" dur="6s" values="0.006 0.045;0.008 0.06;0.006 0.045" repeatCount="indefinite"/></feTurbulence><feDisplacementMap in="SourceGraphic" scale="6"/></filter></svg>';
    document.body.append(holder.firstChild);
  }
  const [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0;
  const layer = el('div', 'wl'), water = el('div', 'water');
  Object.assign(water.style, {
    left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`,
    backgroundImage: `url("${src}")`, backgroundSize: `${100 / w}% ${100 / h}%`,
    backgroundPosition: `${w < 1 ? (x0 / (1 - w)) * 100 : 0}% ${h < 1 ? (y0 / (1 - h)) * 100 : 0}%`,
  });
  layer.append(water);
  return layer;
}
// Where a talk page's bubbles go. The director's spots win; otherwise each bubble sits above its
// speaker's face (or beside it), clear of every face the picture check found, its tail pointing
// at the speaker. Positions are fractions of the frame, so they hold at any width.
function placeSays(page, force = false) {
  const frame = page.querySelector('.page-art'), panel = page.panel;
  if (!frame || !panel?.lines) return;
  const W = frame.clientWidth, H = frame.clientHeight;
  if (!W || !H) return;
  // Bubbles are placed once per picture size and then stay put. Placing them again on every
  // reply (while the parallax had moved the painting) made a fading bubble jump onto another
  // face (Lorentz 2026-12-14).
  const img = frame.querySelector('img'), f = frame.getBoundingClientRect();
  const key = `${W}x${H}:${img?.naturalWidth || 0}:${document.documentElement.clientWidth}`;
  if (!force && page.dataset.placedFor === key) return;
  page.dataset.placedFor = key;
  // Face boxes are fractions of the painting, which is drawn larger than the frame (cover, plus
  // the parallax depth), so map them through where the painting sits in the layout, ignoring
  // the parallax's moving offset.
  let ox = 0, oy = 0, pw = W, ph = H;
  if (img?.naturalWidth) {
    const box = img.parentElement?.classList.contains('depth') ? img.parentElement : img;
    const dw = box.offsetWidth || W, dh = box.offsetHeight || H, top = box === img ? 0 : box.offsetTop;
    const s = Math.max(dw / img.naturalWidth, dh / img.naturalHeight);
    pw = img.naturalWidth * s; ph = img.naturalHeight * s;
    ox = (dw - pw) / 2; oy = top + (dh - ph) / 2;
  }
  // The picture check's boxes are tight and often stop at the brow, so each one is grown to the
  // whole head: hair above, ears at the sides, the chin below.
  const faces = (panel.faces || []).map(face => {
    const [a, b, c, d] = face.box, fw = (c - a) * pw, fh = (d - b) * ph;
    return { name: String(face.name || '').toLowerCase(), x0: ox + a * pw - fw * 0.2, y0: oy + b * ph - fh * 0.45, x1: ox + c * pw + fw * 0.2, y1: oy + d * ph + fh * 0.1 };
  });
  const first = name => String(name || '').toLowerCase().split(/\s+/)[0];
  const faceOf = line => faces.find(face => first(line.speaker) && face.name.includes(first(line.speaker)))
    || (line.side === 'left' ? [...faces].sort((a, b) => a.x0 - b.x0)[0] : line.side === 'right' ? [...faces].sort((a, b) => b.x1 - a.x1)[0] : null) || null;
  // Details the picture check said the reader must see (hands, the object of the moment): spared where possible.
  const details = (panel.details || []).map(detail => ({ x: ox + detail.box[0] * pw, y: oy + detail.box[1] * ph, w: (detail.box[2] - detail.box[0]) * pw, h: (detail.box[3] - detail.box[1]) * ph }));
  // The index's markers on the picture (glossary.js draws them at the mark's middle, label to the
  // right, or to the left past 62% of the width): a bubble never covers one (Lorentz 2026-12-19).
  const pins = (panel.marks || []).filter(mark => Array.isArray(mark.box)).map(mark => {
    const cx = ox + (mark.box[0] + mark.box[2]) / 2 * pw, cy = oy + (mark.box[1] + mark.box[3]) / 2 * ph;
    const long = String(mark.term || '').length * 7 + 46, flip = cx / W > 0.62;
    return { x0: flip ? cx + 11 - long : cx - 9, y0: cy - 13, x1: flip ? cx + 11 : cx - 9 + long, y1: cy + 13 };
  });
  const pad = Math.min(W, H) * 0.03, diag = Math.hypot(W, H);
  const hits = (x, y, w, h) => faces.some(face => x < face.x1 + pad && x + w > face.x0 - pad && y < face.y1 + pad && y + h > face.y0 - pad)
    || pins.some(pin => x < pin.x1 + 6 && x + w > pin.x0 - 6 && y < pin.y1 + 6 && y + h > pin.y0 - 6);
  const area = (r, q) => Math.max(0, Math.min(r.x + r.w, q.x + q.w) - Math.max(r.x, q.x)) * Math.max(0, Math.min(r.y + r.h, q.y + q.h) - Math.max(r.y, q.y));
  const crossesFace = (from, to, own) => faces.some(face => face !== own && Array.from({ length: 19 }, (_, i) => (i + 1) / 20).some(t => {
    const px = from.x + (to.x - from.x) * t, py = from.y + (to.y - from.y) * t;
    return px > face.x0 && px < face.x1 && py > face.y0 && py < face.y1;
  }));
  // A bubble may pop out over the picture's left or right edge, as in print (Lorentz 2026-12-14:
  // "outside of the image on the x-axis... popping out"), as far as the window leaves room, and
  // never more than about half of it. On a phone the picture fills the width, so there is none.
  const page0 = document.documentElement.clientWidth || innerWidth;
  const roomL = Math.max(0, f.left - 10), roomR = Math.max(0, page0 - f.right - 10);
  // No bubble ever covers a face (Lorentz 2026-12-14). When nothing in or beside the picture is
  // clear, the bubble goes just under the picture, its tail pointing up at the speaker.
  let below = 0;
  page.querySelectorAll('.say').forEach((say, n) => {
    say.style.maxWidth = '';
    const line = panel.lines[n], face = faceOf(line);
    let w = say.offsetWidth, h = say.offsetHeight;
    let x, y;
    const spot = panel.placed?.[n];
    if (spot) { x = spot[0] * W; y = spot[1] * H; }
    else {
      // Where the speaker is: their face, or their side of the picture near the top.
      const goal = face ? { x: (face.x0 + face.x1) / 2, y: face.y0 } : { x: line.side === 'right' ? W * 0.8 : line.side === 'left' ? W * 0.2 : W / 2, y: H * 0.1 };
      let best = null;
      // The bubble's usual shape, then wider and flatter ones, which fit in a strip of sky above heads.
      for (const [shape, wide] of [['', 0], ['55%', 0.25], ['75%', 0.5]]) {
      say.style.maxWidth = shape;
      w = say.offsetWidth; h = say.offsetHeight;
      const outL = Math.min(roomL, w * 0.6), outR = Math.min(roomR, w * 0.6);
      const x0 = -outL, x1 = W - w + outR, y0 = H * 0.02, y1 = H * 0.98 - h;
      const spots = [];
      if (x1 >= x0 && y1 >= y0) {
        for (let i = 0; i < 17; i += 1) for (let j = 0; j < 15; j += 1) spots.push([x0 + (x1 - x0) * i / 16, y0 + (y1 - y0) * j / 14]);
        if (face) {
          const cx = (face.x0 + face.x1) / 2, gap = H * 0.035;
          for (const [tx, ty] of [[cx - w / 2, face.y0 - h - gap], [face.x0 - w * 0.85, face.y0 - h - gap], [face.x1 - w * 0.15, face.y0 - h - gap], [face.x0 - w - gap, face.y0 - h * 0.3], [face.x1 + gap, face.y0 - h * 0.3]]) {
            spots.push([Math.max(x0, Math.min(x1, tx)), Math.max(y0, Math.min(y1, ty))]);
          }
        }
      }
      for (const [tx, ty] of spots) {
        if (hits(tx, ty, w, h)) continue;
        const rect = { x: tx, y: ty, w, h }, mid = { x: tx + w / 2, y: ty + h / 2 };
        let cost = Math.hypot(Math.max(0, tx - goal.x, goal.x - (tx + w)), Math.max(0, ty - goal.y, goal.y - (ty + h))) / diag * 4;
        if (face && mid.y > face.y0) cost += 1.6;                     // above the speaker's head, not beside the chin
        if (face && crossesFace(mid, goal, face)) cost += 1.5;        // the tail would cross someone else's face
        // Key details stay visible: covering any of one costs more than every other preference.
        for (const detail of details) { const a = area(rect, detail); if (a > 0) cost += 6 + a / (w * h) * 3; }
        cost += (Math.max(0, -tx) + Math.max(0, tx + w - W)) / w * 0.15; // popping out is fine, staying in a little better
        cost += wide;                                                    // the usual shape reads best
        if (!best || cost < best.cost) best = { cost, x: tx, y: ty, w, h, shape };
      }
      }
      if (best) { say.style.maxWidth = best.shape; w = best.w; h = best.h; } else { say.style.maxWidth = ''; w = say.offsetWidth; h = say.offsetHeight; }
      // A bubble that would hide an eighth of the picture (a phone) reads better under it.
      const inPicture = best ? (Math.min(best.x + w, W) - Math.max(best.x, 0)) * h : 0;
      if (best && inPicture <= W * H * 0.12) ({ x, y } = best);
      else {
        x = Math.max(W * 0.015, Math.min(W * 0.985 - w, goal.x - w / 2)); y = H + Math.max(14, H * 0.03);
        below = Math.max(below, y - H + h);
      }
    }
    say.classList.add('placed');
    say.classList.toggle('outside', y >= H);
    say.style.left = `${(x / W) * 100}%`; say.style.top = `${(y / H) * 100}%`;
    // The tail points at the speaker's face (down from above it, up from below it), or under the
    // bubble's middle with no face.
    const target = face ? (face.x0 + face.x1) / 2 - x : w / 2;
    say.style.setProperty('--tx', `${Math.max(14, Math.min(w - 26, target - 6))}px`);
    say.classList.toggle('tail-up', y >= H || (Boolean(face) && y > face.y1));
  });
  // Room under the picture for bubbles that went outside it, so they never sit on the text.
  const stage = page.querySelector('.talk-stage');
  if (stage) stage.style.paddingBottom = below ? `${Math.ceil(below + 8)}px` : '';
}
addEventListener('resize', () => document.querySelectorAll('.panel.page.talky').forEach(placeSays));
// The director drags a talk bubble to where it reads best; saved for all readers.
function dragSay(page, frame, say, n) {
  say.onpointerdown = down => {
    if (!arranging) return;
    down.preventDefault(); down.stopPropagation();
    say.setPointerCapture(down.pointerId);
    const W = frame.clientWidth, H = frame.clientHeight, startX = down.clientX, startY = down.clientY, left = say.offsetLeft, top = say.offsetTop;
    say.onpointermove = move => {
      say.style.left = `${Math.max(0, Math.min(W - say.offsetWidth, left + move.clientX - startX)) / W * 100}%`;
      say.style.top = `${Math.max(0, Math.min(H - say.offsetHeight, top + move.clientY - startY)) / H * 100}%`;
    };
    say.onpointerup = async () => {
      say.onpointermove = null; say.onpointerup = null;
      const spots = [...page.querySelectorAll('.say')].map(item => [Number((item.offsetLeft / W).toFixed(4)), Number((item.offsetTop / H).toFixed(4))]);
      page.panel.placed = spots;
      placeSays(page, true);
      await saveLetters(figures().indexOf(page), spots, document.querySelector('.arrange-bar span'));
    };
  };
}
function drawPage(chapter, panel, index) {
  const page = el('figure', 'panel wide page');
  page.panel = panel;
  if (panel.image || panel.placeholder) {
    const frame = el('div', `frame page-art${panel.shape === 'tall' ? ' tall-art' : ''}`);
    if (panel.image) {
      const img = el('img');
      if (panel.image.srcset) { img.srcset = panel.image.srcset; img.sizes = '(max-width: 1000px) 100vw, 950px'; }
      img.src = panel.image.src; img.alt = `Chapter ${chapter.n}, picture on page ${index + 1}`; img.loading = index === 0 ? 'eager' : 'lazy';
      // The comic's immersion on a book page (Lorentz 2026-12-13): the picture drifts, its lights
      // glow, weather and particles move over it, and running water shimmers.
      const art = el('div', `art drift-${index % 3}`);
      page.classList.add(`energy-${panel.energy || 'calm'}`);
      // The picture sits a little taller than its frame and moves slower than the page as it
      // scrolls by (parallax), with its running water moving with it.
      const depth = el('div', 'depth');
      depth.append(img);
      art.append(depth);
      if (!calm) {
        if (panel.water) depth.append(waterLayer(panel.image.src, panel.water));
        addFx(page, art, panel.fx, null, panel.ground, panel.ledges, null);
      }
      frame.append(art);
    } else {
      frame.classList.add('blank', 'to-paint');
      frame.append(el('p', 'placeholder', panel.placeholder));
    }
    // A talk page: the exchange appears in the picture as speech bubbles, one reply per step
    // (Lorentz 2026-12-13: step through the dialogue with the right arrow as they speak).
    if (panel.talk && panel.lines?.length) {
      const talk = el('div', 'talk');
      panel.lines.forEach((line, n) => {
        const say = el('p', `say ${line.side === 'left' || line.side === 'right' ? line.side : 'centre'}`, line.text);
        say.title = line.speaker;
        talk.append(say);
      });
      frame.append(talk);
      page.classList.add('talky');
      // Each bubble goes by its speaker's face without covering any face, unless the director placed it.
      requestAnimationFrame(() => placeSays(page));
      frame.querySelector('img')?.addEventListener('load', () => placeSays(page), { once: true });
      talk.querySelectorAll('.say').forEach((say, n) => dragSay(page, frame, say, n));
      // Scrolling plays the talk: the picture pins while this room scrolls under it, a line per step.
      page.style.setProperty('--lines', String(panel.lines.length));
      // A click on the picture plays the conversation again, a line at a time.
      frame.addEventListener('click', event => { if (page.classList.contains('later')) return; event.stopPropagation(); if (bookMode()) { bookStep(1); return; } const at = Number(page.dataset.say ?? 0), n = panel.lines.length; setTalk(page, at >= n ? 0 : at + 1); stepBar(); });
    }
    // A talk page pins its picture only while its room scrolls by: both sit in one stage, so the
    // picture lets go before the words come up (they never slide under it).
    if (panel.talk && panel.lines?.length) { const stage = el('div', 'talk-stage'); stage.append(frame, el('div', 'talk-room')); page.append(stage); }
    else page.append(frame);
  }
  const words = el('div', 'page-words');
  for (const para of String(panel.caption || '').split(/\n\s*\n|\n/)) if (para.trim()) words.append(el('p', 'page-text', para.trim()));
  for (const line of panel.talk && (panel.image || panel.placeholder) ? [] : panel.lines || []) {
    // Set as a line of a book, not a comic bubble (Lorentz 2026-12-13: "speech bubbles with no image?").
    const said = el('p', 'page-text page-line');
    said.append(el('span', 'page-speaker', line.speaker), document.createTextNode(`\u201c${String(line.text).replace(/^["\u201c]+|["\u201d]+$/g, '')}\u201d`));
    words.append(said);
  }
  // A talk page reads in time order: what leads up to the talk, the picture with the talk, then what follows.
  const stage = page.querySelector('.talk-stage');
  if (stage) {
    page.insertBefore(words, stage);
    words.classList.add('before');
    if (panel.after) {
      const after = el('div', 'page-words after');
      for (const para of String(panel.after).split(/\n\s*\n|\n/)) if (para.trim()) after.append(el('p', 'page-text', para.trim()));
      page.append(after);
    }
  } else page.append(words);
  if (!indexUsed.has(chapter)) indexUsed.set(chapter, new Set());
  bookIndex?.decorate(page, chapter, panel, indexUsed.get(chapter));
  if (calm) page.classList.add('seen'); else pageWatch.observe(page);
  return page;
}

// ---- lettering ---------------------------------------------------------------------------
// Reading order inside a panel is top-left to bottom-right, and layout.js keeps to it. When a
// panel is too small for its words (a phone), or a face would be covered, the caption becomes
// a strip above the picture and the lines go below it, still in order.

const SVG = 'http://www.w3.org/2000/svg';
const firstName = name => String(name || '').trim().split(/\s+/)[0].toLowerCase();

function letter(figure) {
  const panel = figure.panel, frame = figure.querySelector('.frame');
  if (!panel || !frame || figure.classList.contains('page')) return; // book pages letter themselves (placeSays)
  figure.querySelectorAll('.lettering').forEach(node => node.remove());
  const W = frame.clientWidth, H = frame.clientHeight;
  figure.dataset.w = String(W);
  const wide = figure.classList.contains('wide') && !(figure.classList.contains('half') && W < 620);
  // A landscape panel at half the page's width is small: smaller type, so the picture stays visible.
  const half = figure.classList.contains('wide') && !wide;
  const size = Math.max(11.5, Math.min(wide ? 16 : half ? 13.5 : 15.5, W * (wide ? 0.0165 : half ? 0.0215 : 0.031)));
  frame.style.setProperty('--fs', `${size.toFixed(1)}px`);

  const img = frame.querySelector('img');
  const natural = [img?.naturalWidth || panel.image?.w || 0, img?.naturalHeight || panel.image?.h || 0];
  const keep = panel.keep && panel.image && W > 0 && (natural[0] || panel.image.w)
    ? panel.keep.map(subject => ({ kind: subject.kind, name: subject.name, ...toFrame(subject.box, W, H, natural[0], natural[1]) }))
    : null;
  const faceOf = speaker => keep?.find(subject => subject.kind === 'face' && firstName(subject.name) === firstName(speaker) && firstName(speaker)) || null;

  // Build everything inside the frame first, hidden, to learn how large each piece is.
  const pieces = [];
  if (panel.caption) pieces.push({ kind: 'caption', node: el('p', 'caption lettering', panel.caption), face: null });
  for (const line of panel.lines) {
    const face = faceOf(line.speaker);
    const node = el('p', 'bubble lettering');
    if (line.speaker && !face) node.append(el('b', '', line.speaker)); // no tail to say who speaks, so name them
    node.append(el('span', '', line.text));
    pieces.push({ kind: 'bubble', node, face, line });
  }
  if (!pieces.length) return;
  for (const piece of pieces) { piece.node.style.visibility = 'hidden'; frame.append(piece.node); }
  for (const piece of pieces) { piece.w = piece.node.offsetWidth; piece.h = piece.node.offsetHeight; }

  const caption = pieces.filter(piece => piece.kind === 'caption'), bubbles = pieces.filter(piece => piece.kind === 'bubble');
  const tryPlace = inside => (keep ? placeLetters({ W, H, keep, items: inside, pad: Math.round(size * 0.75), spill: Math.round(size * 1.6) }) : null);
  // In order of preference: everything in the picture; the caption as a strip above it;
  // the lines below it; both outside.
  let inside = [], spots = null;
  // The director placed this panel's lettering by hand: fractions of the frame, one per piece.
  const fixed = Array.isArray(panel.placed) && panel.placed.length === pieces.length && panel.placed.every(Boolean);
  if (fixed || arranging) {
    const auto = fixed ? null : tryPlace(pieces);
    inside = pieces;
    spots = pieces.map((piece, index) => (fixed
      ? { x: Math.round(panel.placed[index][0] * W), y: Math.round(panel.placed[index][1] * H) }
      : auto?.[index] || { x: Math.round(size), y: Math.round(size + index * (H - size * 2) / pieces.length) }));
  }
  if (!spots) for (const attempt of [pieces, bubbles, caption]) {
    if (!attempt.length || attempt.length === pieces.length && attempt !== pieces) continue;
    spots = tryPlace(attempt);
    if (spots) { inside = attempt; break; }
  }

  const under = document.createElementNS(SVG, 'svg'), over = document.createElementNS(SVG, 'svg');
  for (const svg of [under, over]) { svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('aria-hidden', 'true'); }
  under.setAttribute('class', 'tails under lettering'); over.setAttribute('class', 'tails over lettering');
  inside.forEach((piece, index) => {
    const { x, y } = spots[index];
    Object.assign(piece.node.style, { left: `${x}px`, top: `${y}px`, visibility: '' });
    piece.node.classList.add('in');
    piece.node.style.setProperty('--i', String(index)); // pops in after the ones read before it
    if (arranging) dragLetter(figure, frame, pieces, piece);
    const points = piece.face && tailOf({ x, y, w: piece.w, h: piece.h }, piece.face, size * 0.5);
    if (points) for (const svg of [under, over]) {
      const tail = document.createElementNS(SVG, 'polygon');
      tail.setAttribute('points', points.map(point => point.join(',')).join(' '));
      tail.style.setProperty('--i', String(index));
      svg.append(tail);
    }
  });
  if (under.childNodes.length) { frame.append(under, over); }

  // Whatever did not go in: the caption as a strip on top, the lines in a column underneath.
  const outside = pieces.filter(piece => !inside.includes(piece));
  const below = el('figcaption', 'letters lettering');
  for (const piece of outside) {
    piece.node.remove();
    piece.node.style.visibility = '';
    if (piece.kind === 'caption') { piece.node.classList.add('strip'); figure.prepend(piece.node); }
    else {
      if (piece.line.speaker && !piece.node.querySelector('b')) piece.node.prepend(el('b', '', piece.line.speaker));
      below.append(piece.node);
    }
  }
  if (below.children.length) figure.append(below);
}

// Panels change size with the window; letter them again when their width really changed.
const resizeWatch = new ResizeObserver(entries => {
  for (const entry of entries) {
    const figure = entry.target.closest('.panel');
    if (figure && figure.dataset.w !== String(entry.target.clientWidth)) letter(figure);
  }
});
document.fonts?.ready.then(() => document.querySelectorAll('.panel').forEach(letter));

// ---- the dice ----------------------------------------------------------------------------
// When the verdict scrolls into view the d20 tumbles through numbers and lands on the roll.
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const rollWatch = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    rollWatch.unobserve(entry.target);
    roll(entry.target);
  }
}, { threshold: 0.9 });

// A chapter opens on its first panel; the rest are hidden and come in one by one, in reading
// order, on Space, a click where the next one will appear, or the button. A chapter that was
// read to its end before opens whole.
const figures = () => [...document.querySelectorAll('#chapter .panel')];
const readKey = () => `read:${view?.story.key}`;
function readChapters() { try { const list = JSON.parse(localStorage.getItem(readKey())); return Array.isArray(list) ? list : []; } catch { return []; } }
function setNow(figure) { for (const other of figures()) other.classList.toggle('now', other === figure); worldMap?.tick(); bookIndex?.tick(); }
// Speech bubbles of a talk page that are still to come, and those already said.
const nowFigure = () => figures().find(figure => figure.classList.contains('now')) || null;
// A talk page plays its conversation one line at a time, each line fading out as the next comes,
// with only the picture showing; its words appear when the talk is over (Lorentz 2026-12-13:
// what is said is transient). figure.dataset.say: the line showing, or the line count when done.
const talkCount = figure => (figure ? figure.querySelectorAll('.say').length : 0);
const talkAt = figure => Number(figure?.dataset.say ?? talkCount(figure));
function setTalk(figure, at) {
  const n = talkCount(figure);
  if (!n) return;
  figure.dataset.say = String(Math.max(-1, Math.min(n, at)));
  figure.querySelectorAll('.say').forEach((say, i) => say.classList.toggle('on', i === Number(figure.dataset.say)));
  figure.classList.toggle('talk-pending', Number(figure.dataset.say) < n);
}
const talkAhead = figure => talkCount(figure) > 0 && talkAt(figure) < talkCount(figure);
const talkBehind = figure => talkCount(figure) > 0 && talkAt(figure) > 0;

// ---- how far into the chapter (Lorentz 2026-12-19) ---------------------------------------
// The thin bar at the top fills as the reader scrolls toward the end of the chapter: empty with
// the first picture in view, full when the last page's foot reaches the bottom of the window.
var readTick = 0; // var: render() can run before this line is reached
function readBar() {
  readTick = 0;
  const bar = $('progress'), article = $('chapter'), all = article && !article.hidden ? [...article.querySelectorAll('.panel')] : [];
  bar.hidden = !all.length;
  if (!all.length) return;
  const first = all[0].getBoundingClientRect(), last = all[all.length - 1].getBoundingClientRect();
  const start = Math.max(0, first.top + scrollY - innerHeight * 0.25), end = last.bottom + scrollY - innerHeight;
  const part = end <= start ? (scrollY >= end ? 1 : 0) : Math.min(1, Math.max(0, (scrollY - start) / (end - start)));
  bar.firstChild.style.transform = `scaleX(${part.toFixed(4)})`;
  bar.setAttribute('aria-valuenow', String(Math.round(part * 100)));
}
const queueReadBar = () => { if (!readTick) readTick = requestAnimationFrame(readBar); };
addEventListener('scroll', queueReadBar, { passive: true });
addEventListener('resize', queueReadBar);
// Pictures load and panels open after the first draw, and each changes the chapter's length.
if ('ResizeObserver' in window) new ResizeObserver(queueReadBar).observe($('chapter'));

// ---- scroll reading (picture-book chapters) -------------------------------------------------
// Lorentz 2026-12-13: scrolling and the arrow keys are the same step, and things reveal as you
// scroll, with a parallax depth. Every page is on the page from the start; each fades in as it
// comes into view, its picture drifts slower than the words, and a talk page pins its picture
// while its lines play one per step. The page nearest the middle is .now, and every change of
// page or line is announced as a 'reader:step' event (the world map follows it).
const bookMode = () => Boolean($('chapter') && !$('chapter').hidden && $('chapter').querySelector('.panels.book'));
const PIN_TOP = 0.12, LINE_STEP = 0.42; // the pinned picture's top, and the scroll per line, as parts of the window height
let bookTick = 0, lastStep = '';
function bookScroll() {
  bookTick = 0;
  if (!bookMode()) return;
  const all = figures(), mid = innerHeight / 2, step = innerHeight * LINE_STEP;
  let nearest = null, best = Infinity;
  for (const figure of all) {
    const box = figure.getBoundingClientRect();
    // A page stays hidden until the reader reaches it (its top passes the middle of the window),
    // so the next picture is never seen below the words being read (Lorentz 2026-12-13).
    if ((calm || box.top < innerHeight * 0.5) && !figure.classList.contains('reached')) {
      figure.classList.add('reached');
      if (figure === all[all.length - 1]) markRead();
    }
    if (box.bottom < -innerHeight || box.top > innerHeight * 2) continue;
    // Parallax: the picture lags the page by a few percent of its height.
    const depth = figure.querySelector('.depth'), frame = figure.querySelector('.page-art');
    if (depth && frame && !calm) {
      const f = frame.getBoundingClientRect(), off = (f.top + f.height / 2 - mid) / innerHeight;
      depth.style.transform = `translate3d(0, ${(-off * f.height * 0.09).toFixed(1)}px, 0)`;
    }
    const room = figure.querySelector('.talk-room');
    if (room && frame) {
      const passed = innerHeight * PIN_TOP + frame.offsetHeight - room.getBoundingClientRect().top;
      const at = passed < -step * 0.35 ? -1 : Math.floor(Math.max(0, passed) / step);
      if (String(at) !== figure.dataset.say) { setTalk(figure, at); placeSays(figure); }
    }
    const distance = Math.abs(Math.max(box.top, Math.min(mid, box.bottom)) - mid);
    if (box.top < innerHeight && box.bottom > 0 && distance < best) { best = distance; nearest = figure; }
  }
  if (nearest && !nearest.classList.contains('now')) setNow(nearest);
  const key = `${shown}:${all.indexOf(nearest)}:${nearest?.dataset.say ?? ''}`;
  if (nearest && key !== lastStep) {
    lastStep = key;
    document.dispatchEvent(new CustomEvent('reader:step', { detail: { chapter: shown, page: all.indexOf(nearest), line: nearest.dataset.say == null ? null : Number(nearest.dataset.say) } }));
  }
}
addEventListener('scroll', () => { if (!bookTick) bookTick = requestAnimationFrame(bookScroll); }, { passive: true });
addEventListener('resize', () => { if (!bookTick) bookTick = requestAnimationFrame(bookScroll); });
// The scroll positions of every step: each page's top, each line of a talk, and the words after it.
function bookStops() {
  const stops = [], step = innerHeight * LINE_STEP, top = y => Math.max(0, Math.round(y + scrollY));
  for (const figure of figures()) {
    const box = figure.getBoundingClientRect();
    stops.push(top(box.top - innerHeight * 0.08));
    const room = figure.querySelector('.talk-room'), frame = figure.querySelector('.page-art');
    if (room && frame) {
      const start = room.getBoundingClientRect().top - innerHeight * PIN_TOP - frame.offsetHeight;
      for (let k = 0; k <= talkCount(figure); k += 1) stops.push(top(start + k * step + 2));
      const words = figure.querySelector('.page-words.after');
      if (words) stops.push(top(words.getBoundingClientRect().top - innerHeight * 0.3));
    } else {
      // A page taller than the window gets a second stop at its words.
      const words = figure.querySelector('.page-words');
      if (words && box.height > innerHeight * 0.9 && frame) stops.push(top(words.getBoundingClientRect().top - innerHeight * 0.25));
    }
  }
  // Stops closer than a tenth of the window are one step.
  return stops.sort((a, b) => a - b).filter((stop, i, list) => i === 0 || stop - list[i - 1] > innerHeight * 0.1);
}
function bookStep(by) {
  const stops = bookStops(), y = scrollY;
  const target = by > 0 ? stops.find(stop => stop > y + 40) : [...stops].reverse().find(stop => stop < y - 40);
  if (target != null) { scrollTo({ top: target, behavior: calm ? 'auto' : 'smooth' }); return; }
  if (by > 0) {
    const after = [$('onward'), $('ballot')].find(node => node && !node.hidden);
    if (after && after.getBoundingClientRect().top > innerHeight * 0.6) after.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
    else if (view && shown < view.chapters.length) go(shown + 1);
  } else if (shown > 1) go(shown - 1);
}
const setSays = (figure, all) => setTalk(figure, all ? talkCount(figure) : 0);
function stepBar() {
  let bar = $('step');
  if (!bar) {
    bar = el('div', 'step-bar'); bar.id = 'step';
    const next = el('button', 'step-next', 'Next panel'); next.type = 'button'; next.onclick = () => stepPanel(1);
    const all = el('button', 'step-all', 'Show all'); all.type = 'button'; all.onclick = () => revealAll();
    const again = el('button', 'step-all step-replay', 'Replay panel by panel'); again.type = 'button'; again.onclick = () => replayChapter();
    bar.append(next, all, again); document.body.append(bar);
  }
  const all = figures(), waiting = all.some(figure => figure.classList.contains('later')) || talkAhead(nowFigure());
  bar.hidden = arranging || !$('chapter') || $('chapter').hidden || all.length < 2 || bookMode();
  bar.querySelector('.step-next').hidden = !waiting;
  bar.querySelector('.step-all:not(.step-replay)').hidden = !waiting;
  bar.querySelector('.step-replay').hidden = waiting;
}
// Back to the first panel of this chapter, to read it one panel at a time again.
function replayChapter() {
  try { localStorage.setItem(readKey(), JSON.stringify(readChapters().filter(n => n !== shown))); } catch {}
  const all = figures();
  all.forEach((figure, index) => { figure.classList.toggle('later', index > 0); setSays(figure, false); });
  setNow(all[0] || null);
  syncEnd();
  stepBar();
  $('chapter').scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
}
function startReveal() {
  if (bookMode()) {
    for (const figure of figures()) { figure.classList.remove('later'); setTalk(figure, -1); }
    syncEnd();
    stepBar();
    requestAnimationFrame(bookScroll);
    return;
  }
  const all = figures(), whole = arranging || archive || readChapters().includes(shown);
  all.forEach((figure, index) => { figure.classList.toggle('later', !whole && index > 0); setSays(figure, whole); });
  setNow(whole ? null : all[0] || null);
  syncEnd();
  stepBar();
}
function revealAll({ says = true } = {}) {
  const all = figures();
  for (const figure of all) { figure.classList.remove('later'); if (says) setSays(figure, true); }
  setNow(null);
  if (all.length) markRead();
  stepBar();
}
function markRead() {
  if (view && !archive) { try { localStorage.setItem(readKey(), JSON.stringify([...new Set([...readChapters(), shown])])); } catch {} }
  syncEnd();
}
// The poll under a chapter says what may happen next, so it stays out of sight until the reader
// has reached the chapter's end (Lorentz 2026-12-14: a tab left open showed the new chapter's
// poll before its first panel was read).
function syncEnd() {
  const article = $('chapter');
  const done = archive || !article || article.hidden || !figures().length || readChapters().includes(shown)
    || (bookMode() ? figures().at(-1).classList.contains('reached') : !figures().some(figure => figure.classList.contains('later')));
  $('app').classList.toggle('unfinished', !done);
}
// The full-screen moment: a short flash, and the panel's sound word across the page.
function bigMoment(figure) {
  if (calm) return;
  const panel = figure.panel || {};
  const loud = panel.sfx || panel.fx?.kind === 'flash' || panel.fx?.kind === 'shake';
  if (!loud) return;
  const veil = el('div', 'screen-flash');
  if (panel.sfx) veil.append(el('b', 'whapow', panel.sfx));
  document.body.append(veil);
  setTimeout(() => veil.remove(), 1300);
}
function stepPanel(by) {
  const current = nowFigure();
  if (by > 0 && talkAhead(current)) { setTalk(current, talkAt(current) + 1); stepBar(); return; }
  if (by < 0 && talkBehind(current)) { setTalk(current, talkAt(current) - 1); stepBar(); return; }
  const all = figures(), count = all.filter(figure => !figure.classList.contains('later')).length;
  if (by > 0 && count < all.length) {
    const next = all[count];
    next.classList.remove('later');
    setTalk(next, 0);
    setNow(next);
    bigMoment(next);
    if (count + 1 === all.length) revealAll({ says: false }), setNow(next);
    stepBar();
    const box = next.getBoundingClientRect();
    if (box.top < 0 || box.bottom > innerHeight) next.scrollIntoView({ block: box.height > innerHeight ? 'start' : 'center', behavior: calm ? 'auto' : 'smooth' });
    return;
  }
  if (by < 0) { if (count > 1 && all[count - 1].classList.contains('now')) { all[count - 1].classList.add('later'); setNow(all[count - 2]); stepBar(); const box = all[count - 2].getBoundingClientRect(); if (box.top < 0 || box.bottom > innerHeight) all[count - 2].scrollIntoView({ block: box.height > innerHeight ? 'start' : 'center', behavior: calm ? 'auto' : 'smooth' }); } return; }
  // Past the last panel: on to what follows the chapter, then to the next chapter.
  const after = [$('onward'), $('ballot')].find(node => node && !node.hidden);
  if (after && after.getBoundingClientRect().top > innerHeight * 0.6) after.scrollIntoView({ block: 'center', behavior: calm ? 'auto' : 'smooth' });
  else if (view && shown < view.chapters.length) go(shown + 1);
}

// Book pages can be taller than the window (a talk page's scroll room), so they count as seen early.
const pageWatch = new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) { pageWatch.unobserve(entry.target); entry.target.classList.add('seen'); }
}, { threshold: 0, rootMargin: '0px 0px -12% 0px' });
const seenWatch = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    seenWatch.unobserve(entry.target);
    entry.target.classList.add('seen');
  }
}, { threshold: 0.4 });

function roll(die) {
  const pips = die.querySelector('.pips'), result = die.dataset.roll;
  const verdict = die.closest('.verdict');
  if (calm) return;
  verdict.classList.add('rolling');
  die.classList.add('tumble');
  const started = performance.now();
  (function spin() {
    const passed = performance.now() - started;
    if (passed >= 1100 || !die.isConnected) {
      pips.textContent = result;
      die.classList.remove('tumble');
      die.classList.add('landed');
      verdict.classList.remove('rolling');
      return;
    }
    pips.textContent = String(1 + Math.floor(Math.random() * 20));
    setTimeout(spin, 55 + passed / 9); // slows down as it settles
  })();
}

function remaining(closesAt) {
  const s = Math.max(0, Math.round((Date.parse(closesAt) - (Date.now() + clockSkew)) / 1000));
  if (s <= 0) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m}:${String(sec).padStart(2, '0')}`;
}
const timerText = (closesAt, what = 'Poll') => { const left = remaining(closesAt); return left ? `${what} closes in ${left}` : 'Counting the votes'; };

function drawBallot(box, ballot) {
  if (ballot.questions) return drawAsks(box, ballot);
  const voted = ballot.myVote != null;
  const head = el('div', 'ballot-head');
  head.append(el('h2', '', ballot.dilemma || 'What happens next?'));
  const timer = el('p', 'timer');
  timer.id = 'timer';
  timer.dataset.closes = ballot.closesAt;
  timer.textContent = timerText(ballot.closesAt);
  head.append(timer);

  const list = el('div', 'options');
  ballot.options.forEach((option, index) => {
    const button = el('button', `option${ballot.myVote === index ? ' mine' : ''}`);
    button.type = 'button';
    button.disabled = busy;
    button.setAttribute('aria-pressed', String(ballot.myVote === index));
    const share = ballot.total ? Math.round((option.votes / ballot.total) * 100) : 0;
    const label = el('span', 'label', option.label);
    if (ballot.myVote === index) label.append(el('em', 'tag yours', 'Your vote'));
    superTag(label, option);
    button.append(el('span', 'letter', 'ABCD'[index]), label, el('span', 'detail', option.detail));
    if (voted) {
      const bar = el('span', 'bar');
      bar.style.setProperty('--share', `${share}%`);
      button.append(bar, el('span', 'count', `${share}% · ${option.votes}`));
    }
    button.onclick = () => castVote(ballot.chapter, index, option.label);
    list.append(button);
    const extra = ballot.myVote === index ? extraControl(ballot.chapter, null, index, option) : null;
    if (extra) list.append(extra);
  });

  const hint = el('p', 'hint', voted
    ? 'Your vote is in. You can change it until the poll closes. Then a d20 decides how well the winning plan goes.'
    : ballot.extended
      ? 'No votes yet, so the poll stays open. The story moves as soon as someone votes and the timer runs out.'
      : 'Pick one. The winning plan is rolled against a d20, and the next chapter is written from the result.');
  box.replaceChildren(head, list, hint);
}

const askOpen = { chapter: 0, at: 0 }; // which topic of the open poll is showing
// Three small questions about what happens next. Every winner happens in the next chapter.
function drawAsks(box, ballot) {
  const head = el('div', 'ballot-head');
  head.append(el('h2', '', 'What happens next?'));
  const timer = el('p', 'timer');
  timer.id = 'timer';
  timer.dataset.closes = ballot.closesAt;
  timer.textContent = timerText(ballot.closesAt);
  head.append(timer);
  const answered = ballot.questions.filter(question => question.myVote != null).length;
  // One row of topics; only the chosen topic shows its alternatives. A tick marks an answered one.
  if (askOpen.chapter !== ballot.chapter) { askOpen.chapter = ballot.chapter; askOpen.at = 0; }
  const at = Math.min(askOpen.at, ballot.questions.length - 1);
  const tabs = el('div', 'ask-tabs');
  tabs.setAttribute('role', 'tablist');
  ballot.questions.forEach((question, index) => {
    const tab = el('button', `ask-tab${index === at ? ' on' : ''}${question.myVote != null ? ' done' : ''}`, question.title);
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(index === at));
    if (question.myVote != null) tab.append(el('span', 'tick', ' ✓'));
    tab.onclick = () => { askOpen.at = index; render(); };
    tabs.append(tab);
  });
  const cards = el('div', 'questions one');
  cards.append(tabs, ...questionCards([ballot.questions[at]], false, false, (question, index, option) => {
    if (index == null) return question.myVote === option.index ? extraControl(ballot.chapter, question.id, option.index, option.option) : null; // the strip under your own pick
    // After a first answer, move on to the next topic that still has none.
    const next = ballot.questions.findIndex((item, i) => i !== at && item.myVote == null);
    if (question.myVote == null && next >= 0) askOpen.at = next;
    castVote(ballot.chapter, index, option.label, null, null, question.id);
  }));
  const hint = el('p', 'hint', answered
    ? `You answered ${answered} of ${ballot.questions.length}. You can change an answer until the poll closes. The winner of each question happens in the next chapter, and a d20 decides how kindly.`
    : ballot.extended
      ? 'No votes yet, so the poll stays open. The story moves as soon as someone votes and the timer runs out.'
      : 'Pick a topic and choose. Answer one, two or all three. The winner of each question happens in the next chapter, and a d20 decides how kindly.');
  box.replaceChildren(head, cards, hint);
}

// ---- extra votes ----------------------------------------------------------------------------
// Every account has a balance of extra votes, earned by taking part. The balance sits beside the
// account button. The option you voted for gets one strip under it to back it with some (only
// that one: the server refuses the others). Added votes count
// like any others, and an option says how many of its votes were added, never by whom. Nothing
// here sells or asks for anything: how it works (and buying) is on /support. `shop` is what
// GET /api/support says.
const votesText = count => `${count} vote${count === 1 ? '' : 's'}`;
function loadShop() {
  return fetch('/api/support', { cache: 'no-store' }).then(response => (response.ok ? response.json() : null)).then(next => {
    if (!next) return;
    shop = next;
    drawBalance();
    if (view) render();
  }).catch(() => {});
}
// The balance in the masthead. When it has grown since this browser last saw it, the gain pops up beside it.
function drawBalance() {
  const badge = $('votes-badge'), balance = shop?.mine?.balance;
  badge.hidden = !(me.user && shop?.votes && balance != null);
  if (badge.hidden) return;
  badge.replaceChildren(ballotBox(), el('span', '', String(balance)));
  badge.title = `${votesText(balance)} you can add to the option you voted for. How it works`;
  badge.setAttribute('aria-label', `${votesText(balance)} to add. How extra votes work`);
  const key = `votes:${me.user.id}`;
  let before = null;
  try { before = localStorage.getItem(key); localStorage.setItem(key, String(balance)); } catch {}
  if (before != null && balance > Number(before)) bling(balance - Number(before));
}
// A small ballot box with a tick: the icon for extra votes, in the badge and on the strip.
function ballotBox() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'ballot-box');
  svg.innerHTML = '<path d="M3 12h18v9H3z" fill="currentColor"/><path d="M7 3h10v9H7z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9.5 7.5l2 2 3.5-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 15h8" stroke="var(--slot, #0b1622)" stroke-width="2"/>';
  return svg;
}
function bling(gained) {
  const badge = $('votes-badge');
  const pop = el('span', 'bling', `+${gained}`);
  pop.setAttribute('role', 'status');
  pop.setAttribute('aria-label', `You got ${votesText(gained)} more`);
  badge.append(pop);
  badge.classList.remove('gained'); void badge.offsetWidth; badge.classList.add('gained');
  setTimeout(() => { pop.remove(); badge.classList.remove('gained'); }, 2600);
}
const superNote = option => (option.superVotes ? ` (${option.superVotes} added)` : '');
function superTag(label, option) {
  if (!option.superVotes) return;
  const tag = el('em', 'tag super', `+${option.superVotes} added`);
  tag.title = `${votesText(option.superVotes)} here were added by readers from their extra votes${option.supers ? `, in ${option.supers} go${option.supers === 1 ? '' : 'es'}` : ''}. Nobody sees by whom.`;
  label.append(tag);
}
// The strip under your own pick: one big plus. Every press adds a vote at once (the number pops,
// a little "+1" flies up, the balance in the masthead counts down) and can be pressed as fast as
// you like (Lorentz, 2026-12-11: "spammable"). Presses are gathered and sent together once the
// reader pauses, so tapping fast never runs into the request limit. Spent votes are not returned.
const extraPending = new Map(); // key -> { count, timer, sending }
function extraControl(chapter, question, index, option) {
  const balance = shop?.mine?.balance ?? 0;
  const key = `${chapter}:${question ?? ''}:${index}`;
  const pending = extraPending.get(key);
  if (!me.user || !shop?.votes || option.gone || (!balance && !pending)) return null;
  const row = el('div', 'extra');
  const tally = el('output', 'extra-tally', pending?.count ? `+${pending.count}` : '');
  tally.setAttribute('aria-live', 'polite');
  const plus = el('button', 'extra-plus', '+');
  plus.type = 'button';
  plus.disabled = balance <= 0;
  plus.setAttribute('aria-label', `Add one extra vote to “${option.label}”`);
  plus.onclick = () => {
    const left = shop?.mine?.balance ?? 0;
    if (left <= 0) return;
    const entry = extraPending.get(key) || { count: 0, timer: 0, sending: 0 };
    entry.count += 1;
    extraPending.set(key, entry);
    shop.mine = { ...shop.mine, balance: left - 1 };
    showBalance();
    tally.textContent = `+${entry.count}`;
    tally.classList.remove('bump'); void tally.offsetWidth; tally.classList.add('bump');
    plus.classList.remove('hit'); void plus.offsetWidth; plus.classList.add('hit');
    const fly = el('span', 'extra-fly', '+1');
    fly.style.setProperty('--dx', `${Math.round(Math.random() * 36 - 18)}px`);
    fly.setAttribute('aria-hidden', 'true');
    row.append(fly);
    setTimeout(() => fly.remove(), 900);
    if (left - 1 <= 0) plus.disabled = true;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => sendExtra(key, chapter, question, index, option), 700);
  };
  row.append(ballotBox(), el('span', 'extra-label', 'Back it with extra votes'), tally, plus);
  return row;
}
async function sendExtra(key, chapter, question, index, option) {
  const entry = extraPending.get(key);
  if (!entry || !entry.count || entry.sending) return;
  const votes = entry.count;
  entry.sending = votes;
  try {
    const response = await fetch('/api/votes/spend', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter, option: index, label: option.label, votes, ...(question == null ? {} : { question }) }) });
    const answer = await response.json().catch(() => ({}));
    entry.count -= votes; entry.sending = 0;
    if (response.ok) {
      // Presses made while this was on its way stay counted against the balance.
      shop.mine = { ...shop.mine, balance: answer.balance - entry.count };
      if (!entry.count) extraPending.delete(key);
      showBalance();
      apply(answer.story);
    } else { extraPending.delete(key); await loadShop(); await load(); }
  } catch { extraPending.delete(key); entry.sending = 0; await loadShop(); }
  if (extraPending.get(key)?.count) sendExtra(key, chapter, question, index, option);
}
// The masthead number, changed in place while pressing (drawBalance would treat a refund as a gain).
function showBalance() {
  const badge = $('votes-badge'), balance = shop?.mine?.balance ?? 0;
  const number = badge.querySelector('span:not(.bling)');
  if (number) number.textContent = String(balance);
  badge.title = `${votesText(balance)} you can add to the option you voted for. How it works`;
  try { localStorage.setItem(`votes:${me.user.id}`, String(balance)); } catch {}
}

async function castVote(chapter, option, label, genesis, pitch, question) {
  if (busy) return;
  busy = true;
  try {
    const response = await fetch('/api/vote', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pitch ? { pitch } : genesis ? { genesis, option, label } : question != null ? { chapter, question, option, label } : { chapter, option, label }),
    });
    if (response.ok) apply(await response.json()); else await load();
  } catch { /* the next poll shows the truth */ }
  busy = false;
  render();
}

// ---- the founding vote -------------------------------------------------------------------
// Before a story exists, readers vote on what it will be. One card per question; an answer
// can be changed until the vote closes.
function drawGenesis(box, genesis) {
  // Someone is typing an idea of their own: leave the ballot as it is until they are done.
  if ([...box.querySelectorAll('.suggest input')].some(input => input.value.trim() || input === document.activeElement)) return;
  const head = el('div', 'ballot-head');
  head.append(el('h2', '', genesis.closed ? 'The readers have spoken' : 'Found the next story'));
  if (!genesis.closed) {
    const timer = el('p', 'timer');
    timer.id = 'timer';
    timer.dataset.closes = genesis.closesAt;
    timer.dataset.what = 'Vote';
    timer.textContent = timerText(genesis.closesAt, 'Vote');
    head.append(timer);
  }
  if (genesis.writing) { box.replaceChildren(head, el('p', 'hint lead', 'A new story is about to be founded. The choices for this vote are being written right now; they will be here in a minute.')); return; }
  const answered = genesis.questions.filter(question => question.myVote != null).length;
  const intro = el('p', 'hint lead', genesis.closed
    ? 'These choices are now the law of the new story: its age, its world, its heroes and what they are after.'
    : `The next story does not exist yet. Answer as many of the ${genesis.questions.length} questions as you like, or add an idea of your own to any of them; the winners decide its age, its world, its look, its heroes and their goal.${answered ? ` You have answered ${answered} of ${genesis.questions.length}.` : ''}`);
  const cards = el('div', 'questions');
  cards.append(...questionCards(genesis.questions, genesis.closed, true));
  const foot = el('p', 'hint', genesis.closed ? '' : genesis.extended && !genesis.voters
    ? 'No votes yet, so the vote stays open. The story is built as soon as someone has voted and the timer runs out.'
    : 'Ties, and questions nobody answers, are settled by chance. When the timer runs out the world is built and chapter one follows.');
  box.replaceChildren(head, intro, cards, foot);
}

// One card per founding question. Closed: the winner is marked and every count shows.
function questionCards(questions, closed, live = false, cast = null) {
  return questions.map(question => {
    const card = el('section', 'question');
    const title = el('h3');
    title.append(el('small', '', question.title), el('span', '', question.prompt));
    card.append(title);
    const voted = question.myVote != null || closed;
    const list = el('div', 'options');
    question.options.forEach((option, index) => {
      if (option.gone) return; // taken off the ballot; its place is kept so the others' numbers hold
      const won = closed && question.winner === index;
      const button = el('button', `option slim${question.myVote === index ? ' mine' : ''}${won ? ' won' : ''}`);
      button.type = 'button';
      button.disabled = busy || closed;
      button.setAttribute('aria-pressed', String(question.myVote === index));
      const share = question.total ? Math.round((option.votes / question.total) * 100) : 0;
      const label = el('span', 'label', option.label);
      if (question.myVote === index) label.append(el('em', 'tag yours', 'Your vote'));
      if (won) label.append(el('em', 'tag winner', 'Winner'));
      if (option.reader) label.append(el('em', 'tag idea', 'A reader\'s idea'));
      superTag(label, option);
      button.append(label);
      if (option.detail) button.append(el('span', 'detail', option.detail));
      if (voted) {
        const bar = el('span', 'bar');
        bar.style.setProperty('--share', `${share}%`);
        button.append(bar, el('span', 'count', won && question.by === 'chance' ? 'chosen by chance' : won && question.by === 'default' ? 'by default' : `${share}% · ${option.votes}`));
      }
      button.onclick = () => (cast ? cast(question, index, option) : castVote(null, index, option.label, question.id));
      list.append(button);
      const extra = cast && !closed ? cast(question, null, { index, option }) : null;
      if (extra) list.append(extra);
    });
    card.append(list);
    if (live && !closed) card.append(suggestBox(question));
    return card;
  });
}

// "Add your own": a reader's idea for this question. It shows for everyone once the director
// has let it through.
function suggestBox(question) {
  const wrap = el('div', 'suggest');
  for (const label of question.pending || []) wrap.append(el('p', 'waiting', `Your idea “${label}” is waiting for the director's nod.`));
  if (!question.canSuggest) return wrap;
  const fold = el('details');
  fold.append(el('summary', '', question.id === 'character' ? 'Describe a character you want' : 'Add your own'));
  const name = el('input'), detail = el('input'), send = el('button', 'send', 'Suggest it'), note = el('p', 'suggest-note');
  name.maxLength = 60; detail.maxLength = 160;
  name.placeholder = question.id === 'character' ? 'Who? For example: a one-eyed ship\'s cat' : question.id === 'style' ? 'A style, for example: woodcut print' : 'Your option, in a few words';
  detail.placeholder = question.id === 'style' ? 'How it looks: line, colour, mood' : 'One line that sells it';
  name.setAttribute('aria-label', `Your own answer to: ${question.prompt}`);
  detail.setAttribute('aria-label', 'One line describing it');
  send.type = 'button';
  send.onclick = async () => {
    if (name.value.trim().length < 3) { note.textContent = 'Give it a name of at least 3 characters.'; return; }
    send.disabled = true;
    try {
      const response = await fetch('/api/suggest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ genesis: question.id, label: name.value, detail: detail.value }) });
      const body = await response.json();
      if (!response.ok) { note.textContent = body.error || 'That did not work.'; send.disabled = false; return; }
      name.value = ''; detail.value = '';
      apply(body);
    } catch { note.textContent = 'That did not work. Try again.'; send.disabled = false; }
  };
  fold.append(name, detail, send, note, el('p', 'suggest-note', 'Others can vote for it once the director has approved it.'));
  wrap.append(fold);
  return wrap;
}

// ---- the pitch -----------------------------------------------------------------------------
// The world-builder's story is an offer. Readers run with it or roll again; rolling again
// needs a bigger majority every time.
function drawPitch(box, pitch, story) {
  const head = el('div', 'ballot-head');
  head.append(el('h2', '', pitch.last ? 'The final pitch' : `Pitch ${pitch.n}: run with it, or roll again?`));
  const timer = el('p', 'timer');
  timer.id = 'timer';
  timer.dataset.closes = pitch.closesAt;
  timer.dataset.what = 'Vote';
  timer.textContent = timerText(pitch.closesAt, 'Vote');
  head.append(timer);
  const parts = [head];
  parts.push(el('p', 'hint lead', pitch.casting?.length ? 'This is the story built from the founding vote. Read the idea, pick who should play each part, then keep the story or ask for a different one from the same choices.' : 'This is the story built from the founding vote: its title, backstory and goal are above, and this is its cast. Keep it, or ask for a different story from the same choices.'));
  if (pitch.concept || pitch.backstory) {
    const idea = el('div', 'idea');
    idea.append(el('h3', '', 'The idea'), el('p', '', pitch.concept || pitch.backstory));
    if (pitch.concept && pitch.backstory) idea.append(el('h3', '', 'Before chapter one'), el('p', '', pitch.backstory));
    if (pitch.unnamed) idea.append(el('p', 'hint', 'The heroes have no names here yet: you pick who plays each part below.'));
    if (pitch.world?.length) { const list = el('ul'); list.append(...pitch.world.map(line => el('li', '', line))); idea.append(el('h3', '', 'The world'), list); }
    parts.push(idea);
  }
  if (pitch.casting?.length) parts.push(...castingParts(pitch));
  else if (pitch.sheet) {
    const img = el('img', 'sheet');
    img.src = pitch.sheet; img.alt = 'The cast, as the painter will draw them'; img.loading = 'lazy';
    parts.push(img);
  }
  if (!pitch.casting?.length && story.cast?.length) {
    const cast = el('ul', 'cast');
    cast.append(...story.cast.map(crewCard));
    parts.push(cast);
  }
  const share = pitch.total ? Math.round((pitch.roll / pitch.total) * 100) : 0;
  const list = el('div', 'options two');
  const choice = (key, letter, label, detail, votes) => {
    const button = el('button', `option${pitch.myVote === key ? ' mine' : ''}`);
    button.type = 'button';
    button.disabled = busy || (key === 'reroll' && pitch.last);
    const name = el('span', 'label', label);
    if (pitch.myVote === key) name.append(el('em', 'tag yours', 'Your vote'));
    button.append(el('span', 'letter', letter), name, el('span', 'detail', detail));
    if (pitch.myVote) button.append(el('span', 'count', `${votes} vote${votes === 1 ? '' : 's'}`));
    button.onclick = () => castVote(null, null, null, null, key);
    return button;
  };
  list.append(
    choice('proceed', '✓', 'Run with it', 'This is the story. Chapter one gets written and painted.', pitch.keep),
    choice('reroll', '↻', 'Roll again', pitch.last ? 'Not this time: this is the last pitch.' : 'Same choices, a different story: new world, new heroes, new goal.', pitch.roll),
  );
  parts.push(list);
  if (!pitch.last) {
    const need = Math.round(pitch.needs * 100);
    const meter = el('div', 'pressure');
    const fill = el('span', 'fill'), line = el('span', 'line');
    fill.style.width = `${share}%`; line.style.left = `${need}%`;
    meter.append(fill, line);
    meter.setAttribute('role', 'img');
    meter.setAttribute('aria-label', `${share}% want to roll again; more than ${need}% is needed`);
    parts.push(meter, el('p', 'hint', `Rolling again needs more than ${need}% of the votes this time${pitch.myVote ? ` (now ${share}%)` : ''}. The bar rises with every roll, and pitch ${pitch.maxPitches} is final, so the story always starts. No votes means run with it.`));
  } else {
    parts.push(el('p', 'hint', 'The readers rolled as often as they could. This one runs when the timer ends.'));
  }
  if (pitch.history.length) parts.push(el('p', 'hint', `Turned down so far: ${pitch.history.filter(item => item.decision === 'reroll').map(item => `“${item.title}” (${item.roll} to ${item.keep}${item.by === 'director' ? ', by the director' : ''})`).join(', ')}.`));
  box.replaceChildren(...parts);
}

// How a chapter's poll went: every option with its count, the winner marked.
function drawResult(chapter) {
  const { poll } = chapter;
  const next = view.chapters.find(item => item.n === chapter.n + 1)?.chosen || null;
  const box = el('section', 'result');
  box.append(el('h3', '', 'How the vote went'));
  if (poll.questions) {
    for (const question of poll.questions) {
      box.append(el('h4', 'tally-about', question.about));
      const rows = el('ol', 'tally');
      question.options.forEach((option, index) => {
        const won = question.winner === index;
        const row = el('li', won ? 'won' : '');
        const share = question.total ? Math.round((option.votes / question.total) * 100) : 0;
        const bar = el('span', 'bar');
        bar.style.setProperty('--share', `${share}%`);
        row.append(bar, el('span', 'label', option.label), el('span', 'count', `${won ? 'Happened · ' : ''}${option.votes} vote${option.votes === 1 ? '' : 's'}${superNote(option)}`));
        rows.append(row);
      });
      box.append(rows);
    }
    const said = poll.by === 'director' ? (next && !next.picks ? `The director stepped in with a storyline of their own: “${next.label}”.` : 'The director made at least one of these calls.')
      : poll.by === 'narrator' ? 'Nobody voted, so chance decided.'
      : `${poll.total} reader${poll.total === 1 ? '' : 's'} voted.${poll.tieBroken ? ' A tie was settled by chance.' : ''}`;
    box.append(el('p', 'result-note', `${said}${next ? ` Then the d20 came up ${next.d20}.` : ''}`));
    return box;
  }
  const list = el('ol', 'tally');
  poll.options.forEach((option, index) => {
    const won = poll.winner === index;
    const row = el('li', won ? 'won' : '');
    const share = poll.total ? Math.round((option.votes / poll.total) * 100) : 0;
    const bar = el('span', 'bar');
    bar.style.setProperty('--share', `${share}%`);
    row.append(bar, el('span', 'letter', 'ABCD'[index]), el('span', 'label', option.label), el('span', 'count', `${won ? 'Won · ' : ''}${option.votes} vote${option.votes === 1 ? '' : 's'}${superNote(option)}${poll.total ? ` · ${share}%` : ''}`));
    list.append(row);
  });
  box.append(list);
  const note = poll.by === 'director' ? (poll.winner == null && next ? `The director stepped in with a plan of their own: “${next.label}”.` : 'The director made the call.')
    : poll.by === 'narrator' ? 'Nobody voted, so the narrator picked.'
    : poll.tieBroken ? 'It was a tie, settled by chance.' : (bought => `${poll.total - bought} reader${poll.total - bought === 1 ? '' : 's'} voted${bought ? `, and readers added ${bought} votes from their balance` : ''}.`)(poll.options.reduce((sum, option) => sum + (option.superVotes || 0), 0));
  box.append(el('p', 'result-note', `${note}${next ? ` Then the d20 came up ${next.d20}.` : ''}`));
  return box;
}

// ---- on the press --------------------------------------------------------------------------
// While a chapter (or a whole world) is being made, show which step the work is at: a strip
// of small panels, one per step, and inside the painting step one pip per picture.
const PANEL_WORD = { waiting: 'waiting', painting: 'being painted', checking: 'being checked', repainting: 'being painted again', done: 'done' };

function drawPress(box, progress, fallback, n) {
  const head = el('header', 'press-head');
  const making = progress?.what === 'pitch' ? 'The pitch is being made' : progress?.what === 'founding' ? 'The new story is being made' : `Chapter ${progress?.chapter || n} is on the press`;
  head.append(el('span', 'stamp', 'In the making'), el('h2', '', making));
  if (progress) {
    const clock = el('p', 'elapsed');
    clock.id = 'elapsed';
    clock.dataset.since = progress.startedAt;
    clock.textContent = elapsedText(progress.startedAt);
    head.append(clock);
  }
  if (!progress) {
    const line = el('div', 'press-line');
    line.append(el('div', 'spinner'), el('p', '', fallback));
    box.replaceChildren(head, line);
    return;
  }
  const strip = el('ol', 'steps');
  progress.steps.forEach((step, index) => {
    const item = el('li', `step ${step.state}`);
    item.append(el('span', 'num', step.state === 'done' ? '✓' : String(index + 1)), el('span', 'what', step.label));
    if (step.id === 'paint' && progress.panels) {
      const pips = el('span', 'pips');
      progress.panels.forEach((state, i) => {
        const pip = el('i', `pip ${i === 0 ? 'wide' : 'tall'} ${state}`);
        pip.title = `Panel ${i + 1}: ${PANEL_WORD[state] || state}`;
        pips.append(pip);
      });
      item.append(pips);
    }
    if (step.state === 'doing') item.setAttribute('aria-current', 'step');
    strip.append(item);
  });
  const doing = progress.steps.find(step => step.state === 'doing');
  let now = doing ? `${doing.label}…` : 'Nearly there…';
  if (doing?.id === 'paint' && progress.panels) {
    const busyOnes = progress.panels.map((state, i) => (state !== 'done' && state !== 'waiting' ? `panel ${i + 1} is ${PANEL_WORD[state]}` : null)).filter(Boolean);
    const done = progress.panels.filter(state => state === 'done').length;
    now = `${done} of ${progress.panels.length} panels done${busyOnes.length ? `; ${busyOnes.join(', ')}` : ''}.`;
  }
  box.replaceChildren(head, strip, el('p', 'press-now', now));
}
const elapsedText = since => {
  const s = Math.max(0, Math.round((Date.now() + clockSkew - Date.parse(since)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// Stories that were reset stay readable; list them under the page.
async function loadShelf() {
  try {
    const { stories } = await (await fetch('/api/archive', { cache: 'no-store' })).json();
    const shown = stories.filter(story => story.id !== archive);
    $('shelf').hidden = !shown.length;
    $('shelf-list').replaceChildren(...shown.map(story => {
      const li = el('li'), link = el('a', '', story.title);
      link.href = `/archive/${story.id}`;
      li.append(link, el('span', '', ` · ${story.chapters} chapter${story.chapters === 1 ? '' : 's'}${story.archivedAt ? ` · archived ${new Date(story.archivedAt).toLocaleDateString()}` : ''}`));
      return li;
    }));
  } catch { /* the shelf is optional */ }
}

// ---- engine room -------------------------------------------------------------------------

const field = key => document.querySelector(`[data-k="${key}"]`);
const set = (key, text, cls) => { const node = field(key); node.textContent = text; node.className = cls || ''; };
const ago = iso => {
  const s = Math.round((Date.now() + clockSkew - Date.parse(iso)) / 1000);
  return s < 90 ? `${Math.max(0, s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

async function refreshStatus() {
  try {
    const status = await (await fetch('/api/status', { cache: 'no-store' })).json();
    set('server', `up, v${status.version}`, 'ok');
    const tick = status.lastTick;
    set('tick', tick ? `${ago(tick.at)} (#${tick.count})` : 'none yet', tick ? 'ok' : 'warn');
    set('key', status.openrouter.keyConfigured ? 'configured' : 'not set', status.openrouter.keyConfigured ? 'ok' : 'warn');
    const engine = status.engine;
    if (engine) {
      const state = engine.status === 'running' ? `chapter ${engine.chapter}, ${engine.chapterState === 'open' ? 'poll open' : engine.chapterState}` : engine.status;
      set('story', engine.lastError && engine.chapterState !== 'open' ? `${state} (last error: ${engine.lastError})` : state, engine.status === 'paused' ? 'bad' : 'ok');
      set('spend', `$${Number(engine.spendUsd || 0).toFixed(2)}`);
    } else {
      set('story', 'not started', 'warn');
    }
  } catch {
    set('server', 'unreachable', 'bad');
  }
}

addEventListener('popstate', () => { if (view?.chapters.length) go(Math.min(linked() || view.chapters.length, view.chapters.length), false); });
$('prev').onclick = () => go(Math.max(1, shown - 1));
$('next').onclick = () => go(Math.min(view.chapters.length, shown + 1));
document.addEventListener('keydown', event => {
  if (!view) return;
  if (event.target.closest('input, textarea, select, dialog[open]') || event.ctrlKey || event.metaKey || event.altKey) return;
  // The keys online comic and manga readers share: arrows or A/D to turn, Home/End for the
  // ends, F for full screen. Space and the up/down arrows scroll, as the browser does anyway.
  const last = view.chapters.length, key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (bookMode() && !arranging && ['ArrowLeft', 'ArrowRight', 'a', 'd', ' ', 's', 'j', 'w', 'k'].includes(key)) {
    event.preventDefault();
    bookStep(key === 'ArrowLeft' || key === 'a' || key === 'w' || key === 'k' || (key === ' ' && event.shiftKey) ? -1 : 1);
    return;
  }
  // Left and right step through the panels (pages) first, and turn the chapter only at its ends
  // (Lorentz 2026-12-13: the left arrow should move back a panel).
  if (key === 'ArrowLeft' || key === 'a') {
    const all = figures(), count = all.filter(figure => !figure.classList.contains('later')).length;
    if (!arranging && ((count > 1 && all[count - 1].classList.contains('now')) || talkBehind(nowFigure()))) { event.preventDefault(); stepPanel(-1); }
    else if (shown > 1) go(shown - 1);
  } else if (key === 'ArrowRight' || key === 'd') {
    if (!arranging && (figures().some(figure => figure.classList.contains('later')) || talkAhead(nowFigure()))) { event.preventDefault(); stepPanel(1); }
    else if (shown < last) go(shown + 1);
  }
  else if (key === 'Home' && last && shown !== 1) { event.preventDefault(); go(1); }
  else if (key === 'End' && last && shown !== last) { event.preventDefault(); go(last); }
  else if (key === 'r' && !arranging && figures().length > 1) replayChapter();
  else if (key === 'f') { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => {}); }
  else if (key === ' ' || key === 's' || key === 'j') { event.preventDefault(); stepPanel(event.shiftKey ? -1 : 1); }
  else if (key === 'w' || key === 'k') { event.preventDefault(); stepPanel(-1); }
  else if (key === '?') $('keys').open = !$('keys').open;
});
// A sideways swipe turns the chapter on a touch screen.
{
  let from = null;
  addEventListener('touchstart', event => { from = event.touches.length === 1 && !event.target.closest('.lettering, ol, dialog, textarea, select') ? { x: event.touches[0].clientX, y: event.touches[0].clientY, t: Date.now() } : null; }, { passive: true });
  addEventListener('touchend', event => {
    if (!from || !view?.chapters.length || arranging) return;
    const dx = event.changedTouches[0].clientX - from.x, dy = event.changedTouches[0].clientY - from.y;
    if (Math.abs(dx) > 90 && Math.abs(dy) < 50 && Date.now() - from.t < 600) { if (dx < 0 && shown < view.chapters.length) go(shown + 1); else if (dx > 0 && shown > 1) go(shown - 1); }
    from = null;
  }, { passive: true });
}

setInterval(() => {
  const timer = $('timer');
  if (timer) timer.textContent = timerText(timer.dataset.closes, timer.dataset.what);
  const elapsed = $('elapsed');
  if (elapsed) elapsed.textContent = elapsedText(elapsed.dataset.since);
}, 1000);

async function loop() {
  await load();
  const due = view?.ballot && Date.parse(view.ballot.closesAt) - (Date.now() + clockSkew) < 20_000;
  setTimeout(loop, view?.generating || due ? 5000 : 15_000);
}
loop();
loadShelf();
refreshStatus();
setInterval(refreshStatus, 30_000);

loadMe();
{ const why = new URLSearchParams(location.search).get('signin'); if (why) { history.replaceState(null, '', location.pathname); loadMe().then(() => openSignin(why)); } }

// One hero's card: who they are and, when the story has them, the numbers of their sheet.
const ABILITY_NAMES = [['strength', 'Strength'], ['agility', 'Agility'], ['endurance', 'Endurance'], ['wits', 'Wits'], ['charm', 'Charm'], ['nerve', 'Nerve']];
function crewCard(member) {
  const li = el('li');
  li.append(el('b', '', member.name));
  const sheet = member.sheet;
  if (sheet) li.append(el('small', 'kind', [sheet.kind, sheet.age && `${sheet.age} years`].filter(Boolean).join(', ')));
  li.append(el('span', '', member.nature));
  if (!sheet) return li;
  const scores = el('dl', 'scores');
  for (const [key, label] of ABILITY_NAMES) {
    const value = sheet.abilities?.[key] ?? 10;
    const row = el('div', value >= 14 ? 'high' : value <= 8 ? 'low' : '');
    row.append(el('dt', '', label), el('dd', '', String(value)));
    scores.append(row);
  }
  li.append(scores);
  const line = (label, words) => { if (!words) return; const p = el('p', 'sheet-line'); p.append(el('b', '', label), document.createTextNode(` ${words}`)); li.append(p); };
  line('Skills', sheet.skills?.map(skill => `${skill.name} (${skill.level})`).join(', '));
  line('Weak spots', sheet.weaknesses?.join('; '));
  line('Carries', sheet.gear?.join(', '));
  return li;
}

// The pitch's casting: for each part, the candidates side by side (as painted, left to right)
// and a card each to pick from. The pick only counts if the pitch is kept.
const PLACES = ['Left', 'Middle', 'Right'];
function castingParts(pitch) {
  const out = [];
  pitch.casting.forEach((slot, part) => {
    const box = el('section', 'casting');
    box.append(el('h3', '', pitch.casting.length === 1 ? 'Who plays the hero?' : slot.role === 'lead' && pitch.casting.filter(item => item.role === 'lead').length === 1 ? 'Who plays the lead?' : `Who plays part ${part + 1}?`));
    if (slot.image) { const img = el('img', 'lineup'); img.src = slot.image; img.alt = `The candidates for this part, from left to right: ${slot.candidates.map(candidate => candidate.name).join(', ')}`; img.loading = 'lazy'; box.append(img); }
    const list = el('ul', 'cast picks');
    slot.candidates.forEach((candidate, index) => {
      const li = crewCard(candidate);
      if (slot.image && slot.candidates.length <= PLACES.length) li.prepend(el('small', 'place', slot.candidates.length === 2 ? ['Left', 'Right'][index] : PLACES[index]));
      const mine = slot.myVote === index;
      if (mine) li.classList.add('mine');
      const button = el('button', 'pick', mine ? 'Your pick' : `Pick ${candidate.name.split(' ')[0]}`);
      button.type = 'button'; button.disabled = busy; button.setAttribute('aria-pressed', String(mine));
      button.onclick = () => pickHero(part, index, candidate.name);
      li.append(button);
      if (slot.myVote != null) li.append(el('small', 'votes', `${candidate.votes} vote${candidate.votes === 1 ? '' : 's'}`));
      list.append(li);
    });
    box.append(list);
    out.push(box);
  });
  out.push(el('p', 'hint', 'Whoever has the most picks plays the part; with no picks, the first one does. The picks only count if this story is kept.'));
  return out;
}
async function pickHero(part, option, label) {
  if (busy) return;
  busy = true;
  try {
    const response = await fetch('/api/vote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hero: part, option, label }) });
    if (response.ok) apply(await response.json()); else await load();
  } catch { /* the next poll shows the truth */ }
  busy = false;
  render();
}

// ---- the director arranges the lettering ------------------------------------------------------
// Signed in at the desk, the director can drag any caption or bubble of a chapter to where it
// reads best (also over a panel's edge). Positions are kept per panel as fractions of the frame.
let arranging = false, director = false;
fetch('/api/admin/whoami', { cache: 'no-store' }).then(response => { if (response.ok) { director = true; document.body.classList.add('director'); arrangeBar(); $('chapter').dataset.n = ''; if (view) render(); } }).catch(() => {});
function arrangeBar() {
  const bar = el('div', 'arrange-bar');
  const toggle = el('button', '', 'Arrange lettering');
  toggle.type = 'button';
  const reset = el('button', '', 'Back to automatic');
  reset.type = 'button'; reset.hidden = true;
  const note = el('span', '', '');
  toggle.onclick = () => {
    arranging = !arranging;
    document.body.classList.toggle('arranging', arranging);
    toggle.textContent = arranging ? 'Done arranging' : 'Arrange lettering';
    reset.hidden = !arranging;
    note.textContent = arranging ? 'Drag a caption or bubble, or pick an effect in a panel\'s corner. Every change is saved for all readers.' : '';
    document.querySelectorAll('.panel').forEach(figure => { figure.classList.add('seen'); if (figure.classList.contains('talky')) placeSays(figure); else letter(figure); });
    if (arranging) { figures().forEach(figure => figure.classList.remove('later')); setNow(null); } stepBar();
  };
  reset.onclick = async () => {
    const figures = [...document.querySelectorAll('#chapter .panel')];
    for (const [index, figure] of figures.entries()) { if (figure.panel.placed) { figure.panel.placed = null; await saveLetters(index, null, note); } }
    figures.forEach(figure => (figure.classList.contains('talky') ? placeSays(figure) : letter(figure)));
  };
  bar.append(toggle, reset, note);
  document.body.append(bar);
}
async function saveLetters(panel, spots, note) {
  const n = Number(document.querySelector('#chapter .star')?.dataset.n);
  try {
    const response = await fetch('/api/admin/letters', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter: n, panel, spots }) });
    if (note) note.textContent = response.ok ? 'Saved.' : `Not saved (${response.status}).`;
  } catch { if (note) note.textContent = 'Not saved: the server did not answer.'; }
}
function dragLetter(figure, frame, pieces, piece) {
  const node = piece.node;
  node.onpointerdown = down => {
    if (!arranging) return;
    down.preventDefault(); down.stopPropagation();
    node.setPointerCapture(down.pointerId);
    const startX = down.clientX, startY = down.clientY, left = node.offsetLeft, top = node.offsetTop;
    const W = frame.clientWidth, H = frame.clientHeight;
    frame.querySelectorAll('.tails').forEach(svg => { svg.style.visibility = 'hidden'; });
    node.onpointermove = move => {
      // Keep at least a third of the piece on the picture.
      const x = Math.max(-piece.w * 0.66, Math.min(W - piece.w * 0.34, left + move.clientX - startX));
      const y = Math.max(-piece.h * 0.66, Math.min(H - piece.h * 0.34, top + move.clientY - startY));
      node.style.left = `${x}px`; node.style.top = `${y}px`;
    };
    node.onpointerup = async () => {
      node.onpointermove = null; node.onpointerup = null;
      const spots = pieces.map(item => [Number((item.node.offsetLeft / W).toFixed(4)), Number((item.node.offsetTop / H).toFixed(4))]);
      figure.panel.placed = spots;
      const index = [...figure.parentNode.children].indexOf(figure);
      letter(figure);
      await saveLetters(index, spots, document.querySelector('.arrange-bar span'));
    };
  };
}
