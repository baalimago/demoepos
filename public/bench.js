// Pipeline > Benchmark on the director's desk: a fixed, hand-written story painted by the live
// painting pipeline, then judged against fixed statements, so runs can be compared (server/bench.mjs).
export function createBench({ h, act, usd, when }) {
  let data = null, loading = false, error = '', chosen = null, timer = null;
  const picks = new Set([1, 2, 3, 4]);
  let painter = '';
  const redraw = () => window.dispatchEvent(new Event('desk-redraw'));
  async function load() {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch('/api/admin/bench', { cache: 'no-store' });
      const next = await response.json();
      if (!response.ok) throw new Error(next.error || `HTTP ${response.status}`);
      const grew = data && next.runs.length !== data.runs.length;
      data = next; error = '';
      if (grew) chosen = next.runs[0]?.id || null;
    } catch (failure) { error = failure.message; }
    loading = false;
    // While a job runs, look again every few seconds; stop once the run is on file.
    clearTimeout(timer);
    if (data?.running) timer = setTimeout(() => { if (document.querySelector('.bench-root')) load(); }, 5000);
    redraw();
  }

  const pct = (held, all) => (all ? `${Math.round((held / all) * 100)}%` : '–');
  const art = file => (file ? `${data.media}${file}` : null);

  function runCard() {
    const total = [...picks].length * 3;
    return h('section', { class: 'card' },
      h('h2', {}, 'Consistency benchmark'),
      h('p', {}, `“${data.story.title}”: ${data.story.tagline} Four short chapters, written and staged by hand, painted by the live painting pipeline (same painter, same checks, same edits) in a folder of its own. A judge then reads each chapter's pictures against fixed statements: what must stay the same from panel to panel, and what must change when the story says so.`),
      h('p', { class: 'muted' }, `Painter now: ${data.models.image}. Picture check: ${data.models.vision}. Nothing here touches the live story, but it does take the generation slot for a few minutes and counts toward the month's budget.`),
      h('div', { class: 'row', role: 'group', 'aria-label': 'Chapters to run' },
        data.story.chapters.map(chapter => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: picks.has(chapter.n), onchange: event => { if (event.target.checked) picks.add(chapter.n); else picks.delete(chapter.n); redraw(); } }), ` ${chapter.n}. ${chapter.title}`))),
      h('div', { class: 'row' },
        h('input', { type: 'text', placeholder: 'Try another painter (optional), e.g. openai/gpt-image-2', value: painter, 'aria-label': 'Painter for this run only', oninput: event => { painter = event.target.value.trim(); } }),
        h('button', { class: 'primary', type: 'button', disabled: !picks.size || data.running, onclick: () => act('bench', { chapters: [...picks].sort(), models: painter ? { image: painter } : {} }, 'Benchmark started. It takes a few minutes.').then(ok => { if (ok) { data.running = true; setTimeout(load, 3000); } }) }, data.running ? 'A job is running…' : `Run ${total} panels`)));
  }

  function runsCard() {
    if (!data.runs.length) return h('section', { class: 'card' }, h('h2', {}, 'Runs'), h('p', { class: 'muted' }, 'No run yet.'));
    return h('section', { class: 'card' }, h('h2', {}, 'Runs'),
      h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table' },
        h('thead', {}, h('tr', {}, ['When', 'Painter', 'Chapters', 'Statements held', 'Other breaks', 'Panels edited', 'Cost'].map(label => h('th', {}, label)))),
        h('tbody', {}, data.runs.map(run => h('tr', { class: run.id === (chosen || data.runs[0].id) ? 'on' : '', style: 'cursor:pointer', tabIndex: 0, onclick: () => { chosen = run.id; redraw(); }, onkeydown: event => { if (event.key === 'Enter') { chosen = run.id; redraw(); } } },
          h('td', {}, when(run.at)), h('td', {}, run.models?.painter || ''), h('td', {}, run.chapters.map(chapter => chapter.n).join(', ')),
          h('td', {}, h('b', {}, pct(run.score.held, run.score.statements)), ` ${run.score.held} of ${run.score.statements}`),
          h('td', {}, String(run.score.breaks)), h('td', {}, `${run.score.edited} of ${run.score.panels}`), h('td', {}, usd(run.costUsd, 3))))))));
  }

  function detail(run) {
    return run.chapters.map(chapter => h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, `Chapter ${chapter.n}: ${chapter.title}`), h('span', { class: chapter.results.every(one => one.shown) ? 'chip ok' : 'chip bad' }, `${chapter.results.filter(one => one.shown).length} of ${chapter.results.length} hold`)),
      chapter.judgeError ? h('p', { class: 'chip bad' }, `The judge failed: ${chapter.judgeError}`) : null,
      h('div', { class: 'bench-panels' }, chapter.panels.map((panel, index) => h('figure', {},
        panel.file ? h('a', { href: art(panel.file), target: '_blank', rel: 'noopener' }, h('img', { src: art(panel.file), alt: `Panel ${index + 1}: ${panel.picture}`, loading: 'lazy' })) : h('p', { class: 'muted' }, 'No picture.'),
        h('figcaption', {},
          h('p', {}, h('b', {}, `Panel ${index + 1} · ${panel.size}`), panel.paints > 1 ? h('span', { class: 'chip warn' }, ' edited') : null),
          panel.caption ? h('p', { class: 'muted' }, `Caption: ${panel.caption}`) : null,
          panel.lines?.length ? h('p', { class: 'muted' }, panel.lines.map(line => `${line.speaker}: “${line.text}”`).join(' ')) : null,
          h('ul', { class: 'bench-checks' }, chapter.results.filter(one => one.panel === index + 1).map(one => h('li', { class: one.shown ? 'ok' : 'bad' }, h('span', { 'aria-label': one.shown ? 'holds' : 'fails' }, one.shown ? '✓ ' : '✗ '), one.item, one.shown ? null : h('span', { class: 'muted' }, ` (${one.why})`)))),
          panel.misses?.length ? h('p', { class: 'muted' }, `The pipeline's own check still saw: ${panel.misses.join('; ')}`) : null,
          h('details', {}, h('summary', {}, 'What the painter was asked for'), h('p', {}, panel.picture)))))),
      h('ul', { class: 'bench-checks' }, chapter.results.filter(one => !one.panel).map(one => h('li', { class: one.shown ? 'ok' : 'bad' }, one.shown ? '✓ ' : '✗ ', one.item, one.shown ? null : h('span', { class: 'muted' }, ` (${one.why})`)))),
      chapter.breaks?.length ? [h('h3', {}, 'Other things the judge found'), h('ul', {}, chapter.breaks.map(item => h('li', {}, item)))] : null));
  }

  function storyCard() {
    return h('section', { class: 'card' }, h('h2', {}, 'The story, as written'),
      h('p', { class: 'muted' }, `Version ${data.story.version}. Cast: ${data.story.cast.map(c => `${c.name}, ${c.look}`).join(' ')}`),
      data.sheet ? h('img', { class: 'art', src: art(data.sheet), alt: 'The cast sheet every run paints from', loading: 'lazy', style: 'max-width:420px' }) : null,
      data.story.chapters.map(chapter => h('details', {}, h('summary', {}, `Chapter ${chapter.n}: ${chapter.title}`),
        h('p', {}, chapter.recap),
        h('ol', {}, chapter.panels.map(panel => h('li', {}, h('p', {}, panel.picture), panel.caption ? h('p', { class: 'muted' }, `Caption: ${panel.caption}`) : null, h('p', { class: 'muted' }, `Judged on: ${panel.truth.join('; ')}`)))),
        h('p', { class: 'muted' }, `Across the chapter: ${chapter.story.join('; ')}`))));
  }

  return {
    show() {
      if (!data && !loading) load();
      if (error && !data) return [h('section', { class: 'card bench-root' }, h('h2', {}, 'Consistency benchmark'), h('p', { class: 'chip bad' }, error))];
      if (!data) return [h('section', { class: 'card bench-root' }, h('h2', {}, 'Consistency benchmark'), h('p', { class: 'muted' }, 'Loading…'))];
      const run = data.runs.find(item => item.id === chosen) || data.runs[0];
      return [h('div', { class: 'bench-root' }, h('div', { class: 'duo' }, runCard(), runsCard()), run ? detail(run) : null, storyCard())];
    },
  };
}
