// The desk's Pipeline tab: every generation run as a map of its steps, followed live while it
// is being made, with what each step was sent, what came back and what the code decided.
// Reads /api/admin/runs and /api/admin/run. All text is set as text, never as HTML.
// The tab keeps its own piece of the page and redraws only what changed, so an open prompt
// stays open (and scrolled where it was) while new steps arrive.

// Which column of the map a step belongs to. Columns appear in the order a run reaches them.
const GROUPS = [
  ['start', 'Start', ['tally']],
  ['world', 'World', ['genesis']],
  ['cast', 'Cast', ['cast', 'sheet']],
  ['plan', 'Plan', ['plan', 'judge', 'level']],
  ['write', 'Write', ['write', 'check', 'keep']],
  ['paint', 'Paint and check', ['model', 'plate', 'paint', 'repaint', 'look']],
  ['publish', 'Publish', ['publish']],
  ['music', 'Music', ['music']],
];
const groupOf = step => GROUPS.find(([, , steps]) => steps.includes(step)) || ['other', 'Other', []];
const GOOD = ['accepted', 'kept', 'clean', 'passed'];
const VERDICT = { accepted: 'accepted', kept: 'kept', clean: 'no mistakes', passed: 'passed', rejected: 'sent back', redo: 'asks for a redo', flawed: 'found mistakes', discarded: 'thrown away', unusable: 'unreadable' };
const STATUS = { running: 'Live', done: 'Finished', error: 'Failed', lost: 'Cut short', stopped: 'Stopped' };

const span = ms => (ms == null ? '' : ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s` : `${Math.floor(ms / 60_000)} min ${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')} s`);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// The jobs that have their own model under Pipeline, Models (server/models.mjs).
const ROLES = ['text', 'plan', 'level', 'judge', 'check', 'vision', 'image', 'music'];
const short = model => String(model || '').split('/').pop();

// Models sometimes wrap JSON in a code fence or add a sentence around it (as the server allows).
function parseLoose(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) { try { return JSON.parse(raw.slice(start, end + 1)); } catch {} }
  return undefined;
}

// Trace lines folded into steps: a call with its answer and the marks the code left on it, or a note.
function fold(events, steps = [], bySeq = new Map(), meta = { phases: [], ended: null, notes: 0 }) {
  for (const event of events) {
    if (event.t === 'call') {
      const step = { key: `c${event.seq}`, type: 'call', ...event, done: null, verdict: null, reason: null, file: null, src: null, audio: null, flaws: [] };
      bySeq.set(event.seq, step);
      steps.push(step);
    } else if (event.t === 'done') {
      const step = bySeq.get(event.seq);
      if (step) step.done = event;
    } else if (event.t === 'mark') {
      const step = bySeq.get(event.seq);
      if (!step) continue;
      for (const key of ['verdict', 'file', 'src', 'audio']) if (event[key] != null) step[key] = event[key];
      if (event.why != null) step.reason = event.why;
      if (event.flaws?.length) step.flaws = event.flaws;
    } else if (event.t === 'note') {
      meta.notes += 1;
      steps.push({ key: `n${meta.notes}`, type: 'note', ...event });
    } else if (event.t === 'phase') meta.phases.push(event);
    else if (event.t === 'end') meta.ended = event;
  }
  return { steps, bySeq, meta };
}

export function createPipeline({ h, api, act, toast, usd, when, isOpen, openModels }) {
  const R = {
    list: null, error: '', story: 'all', page: 0, sel: null, follow: false, step: null,
    runs: new Map(), // id -> { run, steps, bySeq, meta, next, loading }
    shown: '', // what the detail pane shows now, so it is only rebuilt when that changes
  };
  const listBox = h('aside', { class: 'pipe-runs', 'aria-label': 'Generation runs' });
  const headBox = h('div', { class: 'pipe-head' });
  const flowBox = h('div', { class: 'flow', role: 'list', 'aria-label': 'The steps of this run, in order' });
  const detailBox = h('div', { class: 'pipe-detail' });
  const root = h('div', { class: 'pipe' }, listBox, h('div', { class: 'pipe-main' }, h('section', { class: 'card pipe-card' }, headBox, flowBox), detailBox));

  // replaceChildren that skips what is not there.
  const put = (box, ...children) => box.replaceChildren(...children.flat(Infinity).filter(child => child != null && child !== false));
  const stageName = id => R.list?.stages.find(stage => stage.id === id)?.label || id;
  const stageKind = id => R.list?.stages.find(stage => stage.id === id)?.kind || 'code';
  const current = () => R.runs.get(R.sel) || null;
  // A picture's address. The run's id goes along, because a story folder is reused by the next story
  // and a browser would otherwise show its cached picture of the same name from the story before.
  const art = (run, file) => `${run.media}${file}?v=${run.id}`;
  const live = run => run?.status === 'running';

  function stateOf(step, run) {
    if (step.type === 'note') return 'note';
    if (!step.done) return live(run) ? 'running' : 'lost';
    if (!step.done.ok) return 'failed';
    if (step.verdict) return GOOD.includes(step.verdict) ? 'good' : 'warn';
    return 'ok';
  }
  function titleOf(step) {
    if (step.type === 'note') return step.title;
    const parts = [step.step === 'repaint' ? 'Painter, again' : stageName(step.step)];
    if (step.panel) parts.push(`panel ${step.panel}`);
    if (step.round > 1 && step.step !== 'repaint') parts.push(`try ${step.round}`);
    if (step.plain) parts.push('plain prompt');
    return parts.join(', ');
  }

  // ---- data ----------------------------------------------------------------------------------
  async function loadList() {
    try {
      R.list = await api('runs');
      R.error = '';
      const runs = R.list.runs;
      // Open on the run being made now, else the newest.
      if (!R.sel || !runs.some(run => run.id === R.sel)) { R.sel = (runs.find(live) || runs[0])?.id || null; R.follow = Boolean(runs.find(live)); }
    } catch (error) { if (error.message !== 'signed out') R.error = error.message; }
  }
  async function loadRun(id) {
    if (!id) return;
    const have = R.runs.get(id) || { run: null, steps: [], bySeq: new Map(), meta: { phases: [], ended: null, notes: 0 }, next: 0, loading: false };
    if (have.loading) return;
    // A finished run that is already here does not change.
    if (have.run && !live(have.run) && have.next) return;
    have.loading = true;
    R.runs.set(id, have);
    try {
      const got = await api(`run?id=${encodeURIComponent(id)}&after=${have.next}`);
      fold(got.events, have.steps, have.bySeq, have.meta);
      have.run = got.run;
      have.next = got.next;
      have.error = '';
    } catch (error) { if (error.message !== 'signed out') have.error = error.message; }
    have.loading = false;
  }
  async function refresh() {
    await loadList();
    await loadRun(R.sel);
    render();
  }
  function select(id) {
    R.sel = id; R.step = null; R.shown = '';
    R.follow = Boolean(live(R.list?.runs.find(run => run.id === id))); // a run being made is followed; a finished one opens on its first step
    render();
    loadRun(id).then(render);
  }

  // ---- the list of runs ------------------------------------------------------------------------
  function drawList() {
    const all = R.list?.runs || [];
    const titles = [...new Set(all.map(run => run.storyTitle))];
    if (R.story !== 'all' && !titles.includes(R.story)) R.story = 'all';
    const runs = R.story === 'all' ? all : all.filter(run => run.storyTitle === R.story);
    const size = 12, pages = Math.max(1, Math.ceil(runs.length / size));
    R.page = Math.min(R.page, pages - 1);
    const chooser = h('select', { 'aria-label': 'Which story', onchange: event => { R.story = event.target.value; R.page = 0; drawList(); } },
      h('option', { value: 'all', selected: R.story === 'all' }, `All stories (${count(all.length, 'run')})`),
      titles.map(title => h('option', { value: title, selected: R.story === title }, title)));
    put(listBox,
      h('h2', {}, 'Runs'),
      titles.length > 1 ? chooser : null,
      R.error ? h('p', { class: 'alert' }, R.error) : null,
      !R.list ? h('p', { class: 'muted' }, 'Loading.') : !runs.length ? h('p', { class: 'muted' }, 'Nothing has been generated yet. The next run shows up here as it starts.') : null,
      h('ol', { class: 'run-list' }, runs.slice(R.page * size, R.page * size + size).map(run => h('li', {}, h('button', {
        type: 'button', class: `run ${run.status}${run.id === R.sel ? ' on' : ''}`, 'aria-current': run.id === R.sel ? 'true' : null, onclick: () => select(run.id),
      },
      h('span', { class: 'run-top' }, h('b', {}, run.label), h('span', { class: 'run-cost' }, usd(run.costUsd, 2))),
      h('span', { class: 'run-story' }, run.storyTitle),
      h('span', { class: 'run-meta' }, live(run) ? h('span', { class: 'live' }, 'Live') : `${STATUS[run.status] || run.status}`, ` · ${when(run.startedAt)} · ${count(run.calls, 'call')}${run.failed ? ` · ${run.failed} failed` : ''}`))))),
      pages > 1 ? h('div', { class: 'pager' },
        h('button', { type: 'button', disabled: R.page === 0, onclick: () => { R.page -= 1; drawList(); } }, 'Newer'),
        h('span', {}, `${R.page + 1} of ${pages}`),
        h('button', { type: 'button', disabled: R.page >= pages - 1, onclick: () => { R.page += 1; drawList(); } }, 'Older')) : null,
    );
  }

  // ---- the head of a run -------------------------------------------------------------------------
  function drawHead(data) {
    const run = data?.run;
    if (!run) {
      put(headBox, h('h2', {}, 'Pipeline'), h('p', { class: 'muted' }, R.sel ? (data?.error || 'Loading this run.') : 'Pick a run on the left. A run is one background job: a chapter, a repaint, a world being built.'));
      return;
    }
    const took = Date.parse(run.endedAt || run.lastAt || run.startedAt) - Date.parse(run.startedAt);
    const phase = data.meta.phases.at(-1);
    const index = R.step ? data.steps.findIndex(step => step.key === R.step) : -1;
    put(headBox,
      h('div', { class: 'card-head' },
        h('h2', {}, run.label, live(run) ? h('span', { class: 'dot', title: 'Being made now' }) : null),
        h('span', { class: `chip ${run.status === 'done' ? 'ok' : live(run) ? 'warn' : 'bad'}` }, STATUS[run.status] || run.status)),
      h('p', { class: 'muted' }, `${run.storyTitle} · started ${when(run.startedAt)} by ${run.by === 'director' ? 'the director' : 'the clock'}${run.input?.note ? ` · note: ${run.input.note}` : ''}`),
      h('dl', { class: 'cost-top four' },
        h('div', {}, h('span', {}, live(run) ? 'Running for' : 'Took'), h('strong', live(run) ? { 'data-since': run.startedAt } : {}, live(run) ? '' : span(took))),
        h('div', {}, h('span', {}, 'Model calls'), h('strong', {}, String(run.calls)), run.failed ? h('small', { class: 'bad' }, `${run.failed} failed`) : null),
        h('div', {}, h('span', {}, 'Cost'), h('strong', {}, usd(run.costUsd, 3))),
        h('div', {}, h('span', {}, live(run) ? 'Now' : 'Ended'), h('strong', {}, live(run) ? (phase?.label || 'Starting') : when(run.endedAt)))),
      run.error ? h('p', { class: 'alert' }, run.error) : null,
      run.recorded === false ? h('p', { class: 'pipe-old' }, 'This run was made before the pipeline was recorded. Its steps, costs and pictures come from the cost ledger; the prompts and replies were not kept. Every run from now on is recorded in full.') : null,
      h('div', { class: 'pipe-stepper' },
        h('button', { type: 'button', disabled: index <= 0, onclick: () => move(-1), 'aria-label': 'Previous step' }, '← Previous'),
        h('span', { class: 'muted' }, data.steps.length ? (index >= 0 ? `Step ${index + 1} of ${data.steps.length}` : `${count(data.steps.length, 'step')}`) : 'No steps yet'),
        h('button', { type: 'button', disabled: index < 0 || index >= data.steps.length - 1, onclick: () => move(1), 'aria-label': 'Next step' }, 'Next →'),
        live(run) ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: R.follow, onchange: event => { R.follow = event.target.checked; if (R.follow) render(); } }), 'Follow the newest step') : null,
        h('span', { class: 'muted keys' }, 'Arrow keys step through.')),
    );
  }

  // ---- the map -----------------------------------------------------------------------------------
  function nodeOf(step, data) {
    const state = stateOf(step, data.run);
    const picture = step.src || (step.file ? art(data.run, step.file) : null);
    const kind = step.type === 'note' ? 'code' : stageKind(step.step);
    const sub = step.type === 'note' ? 'decided in code'
      : state === 'running' ? null
        : [span(step.done?.ms), step.done?.costUsd != null ? usd(step.done.costUsd, 3) : null].filter(Boolean).join(' · ');
    const badge = state === 'running' ? 'working' : state === 'failed' ? 'failed' : state === 'lost' ? 'no answer' : step.verdict ? VERDICT[step.verdict] || step.verdict : null;
    return h('button', {
      type: 'button', role: 'listitem', class: `node ${kind} ${state}${picture ? ' has-art' : ''}${step.key === R.step ? ' on' : ''}`, 'data-key': step.key, 'aria-current': step.key === R.step ? 'step' : null,
      onclick: () => { R.follow = false; pick(step.key); },
    },
    picture ? h('img', { class: 'node-art', src: picture, alt: '', loading: 'lazy', onerror: event => event.target.remove() }) : null,
    h('span', { class: 'node-title' }, titleOf(step)),
    state === 'running' ? h('span', { class: 'node-sub', 'data-since': step.at }, '') : sub ? h('span', { class: 'node-sub' }, sub) : null,
    badge ? h('span', { class: `node-badge ${state}` }, badge) : null);
  }
  function drawFlow(data) {
    if (!data?.run) { flowBox.replaceChildren(); return; }
    const columns = [];
    for (const step of data.steps) {
      const group = groupOf(step.step);
      if (!columns.length || columns.at(-1).id !== group[0]) columns.push({ id: group[0], label: group[1], steps: [] });
      columns.at(-1).steps.push(step);
    }
    const left = flowBox.scrollLeft;
    const parts = [];
    columns.forEach((column, index) => {
      if (index) parts.push(h('span', { class: 'flow-arrow', 'aria-hidden': 'true' }, '›'));
      let body;
      if (column.id === 'paint') {
        // One lane per panel: paint, check, and again when the check found a mistake.
        const lanes = new Map();
        for (const step of column.steps) { const key = step.panel || 0; if (!lanes.has(key)) lanes.set(key, []); lanes.get(key).push(step); }
        body = [...lanes].sort((a, b) => a[0] - b[0]).map(([panel, steps]) => h('div', { class: 'lane' },
          h('span', { class: 'lane-name' }, panel ? `Panel ${panel}` : 'For all panels'),
          h('div', { class: 'lane-steps' }, steps.flatMap((step, at) => [at ? h('span', { class: 'lane-arrow', 'aria-hidden': 'true' }, '›') : null, nodeOf(step, data)]))));
      } else body = column.steps.map(step => nodeOf(step, data));
      parts.push(h('section', { class: `flow-col ${column.id}` }, h('h3', {}, column.label), body));
    });
    if (live(data.run)) parts.push(h('span', { class: 'flow-arrow', 'aria-hidden': 'true' }, '›'), h('section', { class: 'flow-col next' }, h('h3', {}, 'Next'), h('p', { class: 'muted' }, 'Still being made. New steps appear here by themselves.')));
    if (!data.steps.length) parts.push(h('p', { class: 'muted' }, live(data.run) ? 'The job has started; its first step will show in a moment.' : 'This run made no model call.'));
    flowBox.replaceChildren(...parts);
    flowBox.scrollLeft = left;
  }

  // ---- one step in detail --------------------------------------------------------------------------
  // Any JSON value as readable text. A list of records (panels, courses, people) becomes a stack of
  // cards titled by their number or name; short facts sit together on one line, long text gets its
  // own labelled paragraph, problems stand out, and empty fields are named once at the end instead of
  // each taking a row.
  const label = key => String(key).replace(/_/g, ' ');
  const isEmpty = value => value == null || value === '' || (Array.isArray(value) && !value.length) || (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length);
  // A fact fits on a chip: a number, yes/no, or a word or two. A sentence is text, even a short one.
  const isWord = item => typeof item === 'number' || typeof item === 'boolean' || (typeof item === 'string' && item.length <= 28 && item.trim().split(/\s+/).length <= 3 && !/[.!?]$/.test(item.trim()));
  const isShort = value => isWord(value) || (Array.isArray(value) && value.every(isWord) && value.join(', ').length <= 40);
  const TROUBLE = /^(problems?|flaws?|issues?|errors?|mistakes?|warnings?|objections?|complaints?)$/i;
  const NAMES = ['n', 'panel', 'number', 'index', 'id', 'name', 'title', 'label', 'who'];
  const one = key => { const word = label(key); return /ies$/.test(word) ? word.replace(/ies$/, 'y') : /(ss|us)$/.test(word) ? word : word.replace(/s$/, ''); };
  const cap = word => word.charAt(0).toUpperCase() + word.slice(1);
  // The title of one record in a list: "Panel 1", "Course: Hide in the barn", or "Panel 2 of 3".
  function cardTitle(item, parentKey, at) {
    const noun = parentKey ? cap(one(parentKey)) : 'Item';
    const key = NAMES.find(name => item[name] != null && item[name] !== '' && typeof item[name] !== 'object' && String(item[name]).length <= 60);
    if (key == null) return { title: `${noun} ${at + 1}`, skip: null };
    const value = String(item[key]);
    return { title: /^\d+$/.test(value) ? `${noun} ${value}` : `${noun} ${at + 1}: ${value}`, skip: key };
  }
  function prettyObject(value, skip = null) {
    const entries = Object.entries(value).filter(([key]) => key !== skip);
    const empty = entries.filter(([, item]) => isEmpty(item)).map(([key]) => label(key));
    const full = entries.filter(([, item]) => !isEmpty(item));
    const facts = full.filter(([key, item]) => isShort(item) && !TROUBLE.test(key));
    const rest = full.filter(entry => !facts.includes(entry));
    return h('div', { class: 'pj' },
      facts.length ? h('dl', { class: 'pj-facts' }, facts.map(([key, item]) => h('div', {}, h('dt', {}, label(key)), h('dd', {}, Array.isArray(item) ? item.join(', ') : String(item))))) : null,
      rest.map(([key, item]) => h('section', { class: `pj-field${TROUBLE.test(key) ? ' trouble' : ''}` },
        h('h5', {}, label(key), Array.isArray(item) && item.length > 1 ? h('small', {}, ` ${item.length}`) : null),
        pretty(item, key))),
      empty.length ? h('p', { class: 'pj-empty' }, `Empty: ${empty.join(', ')}`) : null);
  }
  function pretty(value, parentKey = null) {
    if (isEmpty(value)) return h('span', { class: 'nil' }, 'none');
    if (typeof value !== 'object') return h('p', { class: 'pj-text' }, String(value));
    if (Array.isArray(value)) {
      if (value.every(item => item == null || typeof item !== 'object')) {
        if (value.join(', ').length < 70 && !TROUBLE.test(parentKey || '')) return h('p', { class: 'pj-text' }, value.join(', '));
        return h('ul', { class: 'pj-list' }, value.map(item => h('li', {}, String(item ?? ''))));
      }
      return h('div', { class: 'pj-cards' }, value.map((item, at) => {
        if (item == null || typeof item !== 'object' || Array.isArray(item)) return h('div', { class: 'pj-card' }, pretty(item));
        const { title, skip } = cardTitle(item, parentKey, at);
        return h('article', { class: 'pj-card' }, h('h6', {}, title), prettyObject(item, skip));
      }));
    }
    return prettyObject(value);
  }
  const copy = words => h('button', { class: 'link', type: 'button', onclick: () => navigator.clipboard?.writeText(words).then(() => toast('Copied.'), () => toast('Could not copy.', true)) }, 'Copy');
  // A long text that opens and closes. Which ones are open is remembered per step.
  const opened = new Map();
  function fold_(id, label, words, open) {
    const key = `${R.step}:${id}`;
    const isOpen_ = opened.has(key) ? opened.get(key) : open;
    return h('details', { class: 'words', open: isOpen_, ontoggle: event => opened.set(key, event.target.open) },
      h('summary', {}, label, h('small', {}, ` ${words.length.toLocaleString()} characters`)),
      h('div', { class: 'words-tools' }, copy(words)),
      h('pre', {}, words));
  }
  function pictures(list, data) {
    return h('div', { class: 'refs' }, list.map(item => h('figure', {},
      item.file ? h('img', { src: art(data.run, item.file), alt: item.what, loading: 'lazy', onerror: event => event.target.replaceWith(h('p', { class: 'muted gone' }, 'This picture was thrown away later.')) }) : null,
      h('figcaption', {}, item.what))));
  }

  function changeIt(step, data) {
    const run = data.run;
    if (!run.chapterState || run.chapter == null) return null; // an archived story, or nothing to change
    const busy = R.list?.jobRunning;
    const group = groupOf(step.step)[0];
    // After an action the run it started is opened and followed.
    const go = async (path, body, done) => {
      await act(path, body, done);
      await loadList();
      const fresh = R.list?.runs.find(live);
      if (fresh && fresh.id !== R.sel) select(fresh.id); else render();
    };
    if (group === 'paint' && ['review', 'open', 'closed'].includes(run.chapterState)) {
      const note = h('input', { type: 'text', maxLength: 400, placeholder: step.panel ? 'Optional: what should change, e.g. the creature is twice as tall as Tomas' : 'Optional note to the painter', 'aria-label': 'Note to the painter' });
      return h('section', { class: 'change' }, h('h3', {}, 'Change it'),
        h('p', { class: 'muted' }, step.panel ? `Paint panel ${step.panel} of chapter ${run.chapter} again from the same script. Your note goes to the painter ahead of everything else. The new picture is checked like any other, and the old one stays if the painter fails. About $0.05 to $0.10.` : `Paint the pictures of chapter ${run.chapter} again from the same script.`),
        h('div', { class: 'row' }, note,
          step.panel ? h('button', { type: 'button', class: 'primary', disabled: busy, onclick: () => go('repaint', { chapter: run.chapter, panel: step.panel, note: note.value }, `Painting panel ${step.panel} again.`) }, `Paint panel ${step.panel} again`) : null,
          h('button', { type: 'button', disabled: busy, onclick: () => go('repaint', { chapter: run.chapter, note: note.value }, 'Painting every panel again.') }, 'Paint all panels again')),
        busy ? h('p', { class: 'muted' }, 'A job is running. This opens up when it has finished.') : null);
    }
    if (['start', 'plan', 'write'].includes(group) && run.newest && ['review', 'open'].includes(run.chapterState)) {
      const note = h('textarea', { rows: 3, maxLength: 1000, placeholder: 'What should be different, in your own words. The narrator works it in and never mentions it.', 'aria-label': 'Note to the narrator' });
      // The judge's choice can be overruled: the other courses are one click away.
      const courses = step.step === 'judge' || step.step === 'plan' ? (() => {
        const plan = data.steps.find(item => item.step === 'plan' && item.done?.ok);
        const judge = data.steps.find(item => item.step === 'judge' && item.done?.ok);
        const list = (parseLoose(plan?.done?.response?.text)?.courses || []).map(item => String(item?.summary ?? item));
        const picked = Number(parseLoose(judge?.done?.response?.text)?.pick);
        return list.length ? h('div', { class: 'courses' }, list.map((course, index) => h('button', { type: 'button', class: index + 1 === picked ? 'course picked' : 'course', disabled: index + 1 === picked,
          onclick: () => { note.value = `Follow this course instead of the one the judge chose: ${course}`; note.focus(); } },
        h('b', {}, `Course ${index + 1}${index + 1 === picked ? ', the judge\'s pick' : ''}`), h('span', {}, course)))) : null;
      })() : null;
      const draft = run.chapterState === 'review';
      return h('section', { class: 'change' }, h('h3', {}, 'Change it'),
        h('p', { class: 'muted' }, `Write chapter ${run.chapter} again with a note from you. The whole chapter is made again (plan, script, pictures), about the cost of this run.${draft ? ' The draft on the desk is replaced.' : run.hasVotes ? ' Readers have already voted on it: their votes on this chapter are thrown away.' : ' Nobody has voted on it yet.'}`),
        courses ? h('p', { class: 'muted' }, 'To overrule the judge, pick another course: it is put into your note.') : null, courses,
        note,
        h('div', { class: 'row-actions' }, h('button', { type: 'button', class: 'primary', disabled: busy, onclick: () => {
          if (!draft && run.hasVotes && !window.confirm('Readers have already voted on this chapter. Rewrite it and throw their votes away?')) return;
          go(draft ? 'draft/rewrite' : 'chapter/rewrite', { note: note.value, force: run.hasVotes }, `Writing chapter ${run.chapter} again.`);
        } }, `Write chapter ${run.chapter} again`)),
        busy ? h('p', { class: 'muted' }, 'A job is running. This opens up when it has finished.') : null);
    }
    return null;
  }

  function drawDetail(data) {
    const step = data?.steps.find(item => item.key === R.step);
    if (!step) { if (R.shown) { detailBox.replaceChildren(); R.shown = ''; } return; }
    const state = stateOf(step, data.run);
    // Rebuilt only when this step, or what may be done about it, has changed.
    const sig = JSON.stringify([data.run.id, step.key, state, step.verdict, step.reason, step.file, step.src, step.flaws, data.run.chapterState, data.run.hasVotes, R.list?.jobRunning, step.done?.at]);
    if (sig === R.shown) return;
    R.shown = sig;
    const index = data.steps.indexOf(step);
    const head = h('div', { class: 'card-head' },
      h('h2', {}, titleOf(step)),
      h('span', { class: 'muted' }, `Step ${index + 1} of ${data.steps.length} · ${new Date(step.at).toLocaleTimeString()}`));

    if (step.type === 'note') {
      detailBox.replaceChildren(h('section', { class: 'card step-card' }, head,
        h('p', { class: 'kind-line' }, h('span', { class: 'chip' }, 'Code'), ' No model was asked. This was decided by the program.'),
        h('p', {}, step.text),
        step.data ? pretty(step.data) : null,
        changeIt(step, data)));
      return;
    }
    const done = step.done, request = step.request, reply = done?.response;
    const parsed = reply?.text != null ? parseLoose(reply.text) : undefined;
    const picture = step.src || (step.file ? art(data.run, step.file) : null);
    const settings = request?.settings ? Object.entries(request.settings).map(([key, value]) => `${key.replace(/_/g, ' ')}: ${Array.isArray(value) ? value.join(', ') : value}`).join(' · ') : '';
    const facts = h('dl', { class: 'cost-top four' },
      h('div', {}, h('span', {}, 'Model'), h('strong', {}, short(done?.model || step.model)), done?.model && step.model && done.model !== step.model ? h('small', {}, `asked for ${short(step.model)}`) : null,
        openModels && ROLES.includes(step.role) ? h('button', { class: 'link small', type: 'button', onclick: () => openModels(step.role) }, 'Change this model') : null),
      h('div', {}, h('span', {}, 'Time'), h('strong', state === 'running' ? { 'data-since': step.at } : {}, state === 'running' ? '' : done ? span(done.ms) : 'no answer')),
      h('div', {}, h('span', {}, 'Cost'), h('strong', {}, done ? usd(done.costUsd, 4) : ''), done?.promptTokens != null ? h('small', {}, `${done.promptTokens.toLocaleString()} tokens in, ${(done.completionTokens ?? 0).toLocaleString()} out`) : null),
      h('div', {}, h('span', {}, 'Job'), h('strong', {}, { text: 'Writing', plan: 'Planning', judge: 'Judging', check: 'Checking text', vision: 'Checking a picture', image: 'Painting', music: 'Composing' }[step.role] || step.role || 'Model call')));
    const verdict = state === 'running' ? h('p', { class: 'verdict-line running' }, h('b', {}, 'Working.'), ' The model has been asked and has not answered yet.')
      : state === 'lost' ? h('p', { class: 'verdict-line warn' }, h('b', {}, 'No answer.'), ' The job stopped while this call was out, usually because the server was replaced by a deploy.')
        : state === 'failed' ? h('p', { class: 'verdict-line bad' }, h('b', {}, 'The call failed.'), ` ${done.error || ''}`)
          : step.verdict || step.reason ? h('p', { class: `verdict-line ${GOOD.includes(step.verdict) ? 'good' : 'warn'}` }, h('b', {}, `What the code made of it: ${VERDICT[step.verdict] || step.verdict || 'noted'}.`), ` ${step.reason || ''}`)
            : null;
    const sent = h('div', { class: 'io' }, h('h3', {}, 'Sent to the model'),
      !request ? h('p', { class: 'muted' }, 'Not recorded for this run.') : [
        step.why ? h('p', { class: 'muted' }, `Why this call was made again: ${step.why}`) : null,
        request.pictures?.length ? [h('h4', {}, `Pictures sent along (${request.pictures.length})`), pictures(request.pictures, data)] : null,
        request.left_out ? h('p', { class: 'muted' }, `Left out: ${request.left_out}.`) : null,
        request.system ? fold_('system', 'The standing instructions (system prompt)', request.system, false) : null,
        request.user ? fold_('user', 'This call\'s brief (user prompt)', request.user, true) : null,
        request.prompt ? fold_('prompt', 'The prompt', request.prompt, true) : null,
        settings ? h('p', { class: 'muted settings' }, settings) : null,
      ]);
    const back = h('div', { class: 'io' }, h('h3', {}, 'Came back'),
      state === 'running' ? h('p', { class: 'muted' }, 'Nothing yet.') : null,
      picture ? h('a', { href: picture, target: '_blank', rel: 'noopener' }, h('img', { class: 'art', src: picture, alt: `The picture this step painted${step.panel ? ` for panel ${step.panel}` : ''}`, onerror: event => event.target.replaceWith(h('p', { class: 'muted gone' }, 'This picture is no longer on file.')) })) : null,
      step.audio ? h('audio', { controls: true, src: art(data.run, step.audio) }) : null,
      step.flaws.length ? [h('h4', {}, 'Mistakes the picture check named'), h('ul', { class: 'facts' }, step.flaws.map(flaw => h('li', {}, flaw)))] : null,
      reply?.reasoning ? fold_('reasoning', 'The model\'s thinking', String(reply.reasoning), false) : null,
      parsed !== undefined ? [h('h4', {}, 'The reply, read as data'), pretty(parsed)] : null,
      reply?.text != null ? fold_('raw', parsed !== undefined ? 'The reply exactly as sent' : 'The reply (not valid JSON)', String(reply.text), parsed === undefined) : null,
      reply?.finish && reply.finish !== 'stop' ? h('p', { class: 'muted' }, `The model stopped because: ${reply.finish}.`) : null,
      done && !picture && !step.audio && reply?.text == null && !done.error ? h('p', { class: 'muted' }, step.role === 'image' ? 'A picture came back, but it was not saved under a name this view knows.' : 'Not recorded for this run.') : null);
    detailBox.replaceChildren(h('section', { class: 'card step-card' }, head, facts, verdict, h('div', { class: 'io-grid' }, sent, back), changeIt(step, data)));
  }

  // ---- drawing and stepping ----------------------------------------------------------------------
  function pick(key) {
    const focused = flowBox.contains(document.activeElement);
    R.step = key;
    render();
    const node = flowBox.querySelector(`[data-key="${key}"]`);
    node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focused) node?.focus({ preventScroll: true });
  }
  function move(by) {
    const data = current();
    if (!data?.steps.length) return;
    const at = data.steps.findIndex(step => step.key === R.step);
    const next = data.steps[Math.min(data.steps.length - 1, Math.max(0, at + by))];
    R.follow = false;
    pick(next.key);
  }
  function render() {
    const data = current();
    if (data?.steps.length) {
      // Following a live run: stay on its newest step. Otherwise open on the first.
      if (R.follow) R.step = data.steps.at(-1).key;
      else if (!R.step || !data.steps.some(step => step.key === R.step)) R.step = data.steps[0].key;
    }
    drawn = seen();
    drawList();
    drawHead(data);
    drawFlow(data);
    drawDetail(data);
    tick();
    if (data && live(data.run) && R.follow) flowBox.querySelector('.node.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  // Clocks on anything still running.
  function tick() {
    for (const node of root.querySelectorAll('[data-since]')) node.textContent = span(Math.max(0, Date.now() - Date.parse(node.dataset.since)));
  }
  setInterval(() => { if (isOpen()) tick(); }, 1000);
  document.addEventListener('keydown', event => {
    if (!isOpen() || event.altKey || event.ctrlKey || event.metaKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1); }
    if (event.key === 'ArrowRight') { event.preventDefault(); move(1); }
  });

  // While the tab is open: a live run is read every 2 seconds, the list every 6 (or 20 when all is quiet).
  // The page is redrawn only when something on it changed, so a menu or a focused button is left alone.
  let lastList = 0, started = false, drawn = '';
  const seen = () => { const data = current(); return JSON.stringify([R.list?.runs.map(run => [run.id, run.status, run.calls, run.costUsd]), R.list?.jobRunning, R.error, R.sel, data?.next, data?.run?.status, data?.run?.chapterState, data?.error]); };
  async function loop() {
    if (isOpen()) {
      const data = current();
      const busy = live(data?.run) || R.list?.jobRunning;
      if (Date.now() - lastList > (busy ? 6000 : 20_000)) { lastList = Date.now(); await loadList(); }
      if (live(data?.run) || (R.sel && !R.runs.get(R.sel)?.run)) await loadRun(R.sel);
      if (isOpen() && seen() !== drawn) render();
    }
    setTimeout(loop, live(current()?.run) ? 2000 : 3000);
  }
  return {
    root,
    show() {
      if (!started) { started = true; lastList = Date.now(); refresh().then(loop); }
      else { lastList = 0; }
      return root;
    },
  };
}
