// The reader. It draws everything from GET /api/story; all story text goes in with textContent.
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};

let view = null;        // last /api/story answer
let shown = 0;          // chapter number on screen
let follow = true;      // jump to the newest chapter when one arrives
let clockSkew = 0;      // server time minus browser time
let busy = false;

const OUTCOME = d20 => d20 === 1 ? 'Disaster' : d20 <= 7 ? 'Failure' : d20 <= 14 ? 'Success, at a cost' : d20 <= 19 ? 'Clean success' : 'Triumph';

async function load() {
  try {
    const response = await fetch('/api/story', { cache: 'no-store' });
    apply(await response.json());
  } catch { /* keep what is on screen; the next poll tries again */ }
}

function apply(next) {
  const before = view?.chapters.length || 0;
  view = next;
  clockSkew = Date.parse(next.time) - Date.now();
  const count = next.chapters.length;
  if (count && (follow || !shown || count > before && shown === before)) shown = count;
  render();
}

function render() {
  const { story, chapters, ballot, generating } = view;
  if (story) {
    document.title = `${story.title} · Demoepos`;
    $('title').textContent = story.title;
    $('tagline').textContent = story.tagline;
    $('issue').textContent = chapters.length
      ? `Chapter ${chapters.length} of ${story.totalChapters}${story.status === 'ended' ? ' · complete' : ''}`
      : 'Issue #1 is on the press';
  }
  $('cover').classList.toggle('small', chapters.length > 0);

  // Pager
  const pager = $('pager');
  pager.hidden = chapters.length < 2;
  const dots = $('dots');
  dots.replaceChildren(...chapters.map(chapter => {
    const item = el('li');
    const button = el('button', chapter.n === shown ? 'on' : '', String(chapter.n));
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
    article.replaceChildren(...drawChapter(chapter));
  }

  const newest = shown === chapters.length;
  const press = $('press');
  press.hidden = !(generating && newest);
  $('press-text').textContent = chapters.length
    ? 'The votes are in. The next chapter is being written and painted, usually within a few minutes.'
    : 'The first chapter is being written and painted. It usually takes a few minutes.';

  const box = $('ballot');
  if (ballot && newest) { box.hidden = false; drawBallot(box, ballot); }
  else if (story?.status === 'ended' && newest) { box.hidden = false; box.replaceChildren(el('h2', 'end', 'The End'), el('p', 'hint', 'Thank you for steering.')); }
  else if (story?.status === 'paused' && newest) { box.hidden = false; box.replaceChildren(el('p', 'hint', 'The story is paused while the engine is looked at.')); }
  else if (!newest && chapters.length) {
    box.hidden = false;
    const jump = el('button', 'jump', ballot ? 'Go to the latest chapter and vote' : 'Go to the latest chapter');
    jump.type = 'button';
    jump.onclick = () => go(chapters.length);
    box.replaceChildren(jump);
  } else { box.hidden = true; }
}

function go(n) {
  shown = n;
  follow = n === view.chapters.length;
  render();
  $('chapter').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function drawChapter(chapter) {
  const parts = [];
  const head = el('header', 'chapter-head');
  head.append(el('p', 'kicker', `Chapter ${chapter.n}`), el('h2', '', chapter.title));
  parts.push(head);

  if (chapter.chosen) {
    const verdict = el('div', 'verdict');
    const die = el('div', 'die', String(chapter.chosen.d20));
    die.title = `d20: ${chapter.chosen.d20}`;
    const words = el('div', 'verdict-words');
    words.append(
      el('p', 'verdict-label', { director: "Director's call", narrator: 'No votes came in, so the narrator chose' }[chapter.chosen.by] || 'The readers chose'),
      el('p', 'verdict-choice', chapter.chosen.label),
      el('p', 'verdict-meta', `${chapter.chosen.by === 'readers' ? `${chapter.chosen.votes} of ${chapter.chosen.total} vote${chapter.chosen.total === 1 ? '' : 's'} · ` : ''}rolled ${chapter.chosen.d20} · ${OUTCOME(chapter.chosen.d20)}`),
    );
    verdict.append(die, words);
    parts.push(verdict);
  }

  // Each panel is one card, read top to bottom: the picture (with its caption on it when there
  // is a spot clear of faces), then the caption if it did not fit, then the lines in order.
  const strip = el('div', 'panels');
  chapter.panels.forEach((panel, index) => {
    const figure = el('figure', `panel ${index === 0 ? 'wide' : 'tall'}`);
    const frame = el('div', 'frame');
    if (panel.image) {
      const img = el('img');
      if (panel.image.srcset) {
        img.srcset = panel.image.srcset;
        img.sizes = index === 0 ? '(max-width: 1000px) 100vw, 950px' : '(max-width: 620px) 100vw, 470px';
      }
      if (panel.image.w) { img.width = panel.image.w; img.height = panel.image.h; }
      img.src = panel.image.src;
      img.alt = `Chapter ${chapter.n}, panel ${index + 1}`;
      img.loading = index === 0 ? 'eager' : 'lazy';
      img.decoding = 'async';
      frame.append(img);
    } else {
      frame.classList.add('blank');
    }
    const place = panel.place || 'below';
    const inside = panel.caption && place !== 'below' && panel.image;
    if (inside) frame.append(el('p', `caption ${place}`, panel.caption));
    figure.append(frame);
    const letters = el('figcaption', 'letters');
    if (panel.caption && !inside) letters.append(el('p', 'caption below', panel.caption));
    for (const line of panel.lines) {
      const bubble = el('p', 'bubble');
      if (line.speaker) bubble.append(el('b', '', line.speaker));
      bubble.append(el('span', '', line.text));
      letters.append(bubble);
    }
    if (letters.children.length) figure.append(letters);
    strip.append(figure);
  });
  parts.push(strip);
  if (chapter.artLate) parts.push(el('p', 'late', 'The art for this chapter is late, so the story runs over the previous picture.'));
  return parts;
}

function remaining(closesAt) {
  const s = Math.max(0, Math.round((Date.parse(closesAt) - (Date.now() + clockSkew)) / 1000));
  if (s <= 0) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m}:${String(sec).padStart(2, '0')}`;
}
const timerText = closesAt => { const left = remaining(closesAt); return left ? `Poll closes in ${left}` : 'Counting the votes'; };

function drawBallot(box, ballot) {
  const voted = ballot.myVote != null;
  const head = el('div', 'ballot-head');
  head.append(el('h2', '', 'What happens next?'));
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
    button.append(el('span', 'letter', 'ABCD'[index]), el('span', 'label', option.label), el('span', 'detail', option.detail));
    if (voted) {
      const bar = el('span', 'bar');
      bar.style.setProperty('--share', `${share}%`);
      button.append(bar, el('span', 'count', `${share}% · ${option.votes}`));
    }
    button.onclick = () => castVote(ballot.chapter, index, option.label);
    list.append(button);
  });

  const hint = el('p', 'hint', voted
    ? 'Your vote is in. You can change it until the poll closes. Then a d20 decides how well the winning plan goes.'
    : ballot.extended
      ? 'No votes yet, so the poll stays open. The story moves as soon as someone votes and the timer runs out.'
      : 'Pick one. The winning plan is rolled against a d20, and the next chapter is written from the result.');
  box.replaceChildren(head, list, hint);
}

async function castVote(chapter, option, label) {
  if (busy) return;
  busy = true;
  try {
    const response = await fetch('/api/vote', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chapter, option, label }),
    });
    if (response.ok) apply(await response.json()); else await load();
  } catch { /* the next poll shows the truth */ }
  busy = false;
  render();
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

$('prev').onclick = () => go(Math.max(1, shown - 1));
$('next').onclick = () => go(Math.min(view.chapters.length, shown + 1));
document.addEventListener('keydown', event => {
  if (!view || event.target.closest('button, a, summary')) return;
  if (event.key === 'ArrowLeft' && shown > 1) go(shown - 1);
  if (event.key === 'ArrowRight' && shown < view.chapters.length) go(shown + 1);
});

setInterval(() => {
  const timer = $('timer');
  if (timer) timer.textContent = timerText(timer.dataset.closes);
}, 1000);

async function loop() {
  await load();
  const due = view?.ballot && Date.parse(view.ballot.closesAt) - (Date.now() + clockSkew) < 20_000;
  setTimeout(loop, view?.generating || due ? 5000 : 15_000);
}
loop();
refreshStatus();
setInterval(refreshStatus, 30_000);
