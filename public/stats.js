// The desk's Overview: how popular the app is, at a glance (Lorentz, 2026-12-19). Charts of
// votes, reads, comments and visitors per day, the stories side by side, every chapter, and
// what each network address did. Data from /api/admin/stats (server/stats.mjs).
export function createStats({ h, api }) {
  const when = iso => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
  const T = { data: null, loading: false, error: '', at: 0, days: 30, story: '', sort: 'readers', people: 'people', find: '' };
  const redraw = () => window.dispatchEvent(new Event('desk-redraw'));
  const n = value => Number(value || 0).toLocaleString();
  const day = iso => new Date(`${iso}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric' });

  async function load(force = false) {
    if (T.loading || (!force && T.data && Date.now() - T.at < 60_000 && T.data.days.length === T.days)) return;
    T.loading = true; T.error = '';
    try { T.data = await api(`stats?days=${T.days}`); T.at = Date.now(); }
    catch (error) { T.error = error.message; }
    finally { T.loading = false; redraw(); }
  }

  // A bar per day, one measure per chart (never two scales on one axis). Hovering a bar, or
  // focusing the chart and using the arrow keys, says the day and its number below the chart.
  function bars(title, rows, field, { note = '', from = null } = {}) {
    const W = 560, H = 150, left = 34, bottom = 20, top = 8;
    const values = rows.map(row => row[field] || 0);
    const max = Math.max(1, ...values);
    const step = Math.max(1, Math.ceil(max / 3));
    const ticks = [0, step, step * 2, step * 3];
    const scale = value => H - bottom - (value / (ticks.at(-1) || 1)) * (H - bottom - top);
    const slot = (W - left) / rows.length, width = Math.max(2, Math.min(18, slot - 2));
    const total = values.reduce((sum, value) => sum + value, 0);
    const readout = h('p', { class: 'chart-readout', 'aria-live': 'polite' }, `${n(total)} in ${rows.length} days`);
    const show = index => { readout.textContent = `${day(rows[index].day)}: ${n(values[index])}`; svg.querySelectorAll('.bar').forEach((bar, at) => bar.classList.toggle('hot', at === index)); };
    const ns = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs = {}, text) => { const node = document.createElementNS(ns, tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); if (text != null) node.textContent = text; return node; };
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': `${title}: ${n(total)} over ${rows.length} days, at most ${n(max)} in one day`, tabindex: '0' });
    for (const value of ticks) {
      svg.append(el('line', { x1: left, x2: W, y1: scale(value), y2: scale(value), class: value ? 'grid' : 'axis' }));
      svg.append(el('text', { x: left - 6, y: scale(value) + 4, class: 'tick', 'text-anchor': 'end' }, n(value)));
    }
    const labelEvery = Math.ceil(rows.length / 6);
    rows.forEach((row, index) => {
      const x = left + index * slot + (slot - width) / 2, value = values[index];
      const muted = from && row.day < from;
      if (value) svg.append(el('rect', { x, y: scale(value), width, height: Math.max(1, H - bottom - scale(value)), rx: Math.min(4, width / 2), class: `bar${muted ? ' before' : ''}` }));
      else svg.append(el('rect', { x, y: H - bottom - 1, width, height: 1, class: 'bar zero' }));
      const hit = el('rect', { x: left + index * slot, y: top, width: slot, height: H - bottom - top, class: 'hit' });
      hit.append(el('title', {}, `${day(row.day)}: ${n(value)}`));
      hit.addEventListener('pointerenter', () => show(index));
      svg.append(hit);
      if ((rows.length - 1 - index) % labelEvery === 0) svg.append(el('text', { x: left + index * slot + slot / 2, y: H - 5, class: 'tick', 'text-anchor': 'middle' }, day(row.day)));
    });
    let at = rows.length - 1;
    svg.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault(); at = Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowRight' ? 1 : -1))); show(at);
    });
    svg.addEventListener('pointerleave', () => { readout.textContent = `${n(total)} in ${rows.length} days`; svg.querySelectorAll('.bar.hot').forEach(bar => bar.classList.remove('hot')); });
    return h('figure', { class: 'chart-card' }, h('figcaption', {}, h('b', {}, title), note && h('small', {}, note)), svg, readout);
  }

  // A number with how it compares with the week before.
  function tile(label, rows, field) {
    const week = rows.slice(-7).reduce((sum, row) => sum + (row[field] || 0), 0);
    const before = rows.slice(-14, -7).reduce((sum, row) => sum + (row[field] || 0), 0);
    const change = before ? Math.round(((week - before) / before) * 100) : null;
    return h('div', { class: 'tile' }, h('dt', {}, label), h('dd', {}, n(week)),
      h('small', { class: change == null ? 'muted' : change >= 0 ? 'up' : 'down' }, change == null ? (week ? 'new this week' : 'none yet') : `${change >= 0 ? '▲' : '▼'} ${Math.abs(change)}% on the week before`));
  }

  function storiesCard(stories) {
    const head = ['Story', 'Chapters', 'Reads', 'Readers per chapter', 'Votes', 'Votes per chapter', 'Comments', 'Favourites', 'Voting networks'];
    return h('section', { class: 'card' }, h('h2', {}, 'Stories side by side'),
      h('p', { class: 'muted' }, 'Every story, running and archived, from its own files. "Readers" counts each reader once per chapter.'),
      h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
        h('thead', {}, h('tr', {}, head.map(label => h('th', {}, label)))),
        h('tbody', {}, stories.map(story => {
          const t = story.totals, per = value => (t.chapters ? (value / t.chapters).toFixed(1) : '0');
          return h('tr', { class: story.key === T.story ? 'on' : '' },
            h('td', {}, h('button', { class: 'link', type: 'button', onclick: () => { T.story = story.key; redraw(); } }, story.title), story.current ? h('span', { class: 'chip ok' }, 'running') : null),
            [t.chapters, t.reads, per(t.readers), t.votes, per(t.votes), t.comments, t.favourites, t.networks].map(value => h('td', { class: 'num' }, typeof value === 'number' ? n(value) : value)));
        })))));
  }

  function chaptersCard(stories) {
    const story = stories.find(item => item.key === T.story) || stories[0];
    if (!story) return null;
    const rows = story.chapters.filter(row => row.title || row.reads || row.votes);
    const cols = [['n', 'Chapter'], ['readers', 'Readers'], ['reads', 'Reads'], ['voters', 'Voters'], ['votes', 'Votes'], ['extra', 'Added votes'], ['comments', 'Comments'], ['favourites', 'Favourites']];
    const sorted = [...rows].sort((a, b) => (T.sort === 'n' ? a.n - b.n : (b[T.sort] || 0) - (a[T.sort] || 0) || a.n - b.n));
    const top = Math.max(1, ...rows.map(row => row[T.sort === 'n' ? 'readers' : T.sort] || 0));
    const best = (field, label) => { const row = [...rows].sort((a, b) => (b[field] || 0) - (a[field] || 0))[0]; return row && row[field] ? h('li', {}, h('small', {}, label), h('b', {}, `${row.n}. ${row.title || ''}`), h('span', {}, n(row[field]))) : null; };
    const picker = stories.length > 1 ? h('select', { 'aria-label': 'Which story', onchange: event => { T.story = event.target.value; redraw(); } }, stories.map(item => h('option', { value: item.key, selected: item.key === story.key }, item.title))) : null;
    return h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Chapters'), picker),
      h('ul', { class: 'best' }, best('readers', 'Most read'), best('voters', 'Most voted on'), best('favourites', 'Most kept as favourite'), best('comments', 'Most discussed')),
      !rows.length ? h('p', { class: 'muted' }, 'No chapter of this story has been read yet.') :
        h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
          h('thead', {}, h('tr', {}, cols.map(([key, label]) => h('th', { 'aria-sort': T.sort === key ? (key === 'n' ? 'ascending' : 'descending') : null },
            h('button', { class: 'link', type: 'button', onclick: () => { T.sort = key; redraw(); } }, label, T.sort === key ? ' ↓' : ''))))),
          h('tbody', {}, sorted.map(row => h('tr', {},
            h('td', {}, `${row.n}. ${row.title || '(not out)'}`),
            cols.slice(1).map(([key]) => h('td', { class: 'num' }, key === (T.sort === 'n' ? 'readers' : T.sort) ? h('span', { class: 'cell-bar', style: `--w:${Math.round(((row[key] || 0) / top) * 100)}%` }, n(row[key])) : n(row[key])))))))));
  }

  function peopleCard(data) {
    const all = data.people;
    const shown = all.filter(row => (T.people === 'all' || (!row.bot && !row.staff)) && (!T.find || row.address.includes(T.find.trim())));
    const head = ['Network address', 'Requests', 'Pages', 'Chapters read', 'Votes (logged)', 'Votes (all time)', 'Comments', 'Suggestions', 'Readers', 'First seen', 'Last seen'];
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Who to show' }, [['people', 'People'], ['all', 'With bots and the desk']].map(([value, label]) =>
      h('button', { type: 'button', class: T.people === value ? 'on' : '', 'aria-pressed': String(T.people === value), onclick: () => { T.people = value; redraw(); } }, label)));
    const find = h('input', { type: 'search', placeholder: 'Find an address', value: T.find, 'aria-label': 'Find a network address', oninput: event => { T.find = event.target.value; const at = event.target.selectionStart; redraw(); requestAnimationFrame(() => { const box = document.getElementById('stats-find'); if (box) { box.focus(); box.setSelectionRange(at, at); } }); }, id: 'stats-find' });
    return h('section', { class: 'card', id: 'stats-people' },
      h('div', { class: 'card-head' }, h('h2', {}, 'By network address'), seg),
      h('p', { class: 'muted' }, data.telemetry.since
        ? `Logged since ${when(data.telemetry.since)}. "Votes (all time)" also counts votes from before that, found through the hash the vote limit kept for the same network. "Readers" is how many browsers or accounts used that address.`
        : 'Nothing logged yet. Every page load, read, vote, comment and suggestion is logged with its network address from now on.'),
      h('div', { class: 'find' }, find),
      !shown.length ? h('p', { class: 'muted' }, all.length ? 'No address matches.' : 'No visitors logged yet.') :
        h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
          h('thead', {}, h('tr', {}, head.map(label => h('th', {}, label)))),
          h('tbody', {}, shown.map(row => h('tr', { title: row.agent || '' },
            h('td', {}, h('code', {}, row.address), row.bot ? h('span', { class: 'chip' }, 'bot') : null, row.staff ? h('span', { class: 'chip ok' }, 'desk') : null),
            [row.requests, row.pages, row.chaptersRead, row.votes, row.votesAllTime, row.comments, row.suggestions, row.readers].map(value => h('td', { class: 'num' }, n(value))),
            h('td', { class: 'nowrap' }, when(row.firstSeen)), h('td', { class: 'nowrap' }, when(row.lastSeen))))))),
      data.unknownNetworks.length ? h('details', { class: 'older' }, h('summary', {}, `Networks that voted before logging and have not been back (${data.unknownNetworks.length})`),
        h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
          h('thead', {}, h('tr', {}, ['Story', 'Network (hash)', 'Polls', 'Votes', 'Readers'].map(label => h('th', {}, label)))),
          h('tbody', {}, data.unknownNetworks.map(row => h('tr', {}, h('td', {}, row.story), h('td', {}, h('code', {}, row.network)), [row.polls, row.votes, row.readers].map(value => h('td', { class: 'num' }, n(value))))))))) : null);
  }

  function show() {
    load();
    const data = T.data;
    const range = h('div', { class: 'seg', role: 'group', 'aria-label': 'How many days' }, [14, 30, 90].map(value =>
      h('button', { type: 'button', class: T.days === value ? 'on' : '', 'aria-pressed': String(T.days === value), onclick: () => { T.days = value; load(true); redraw(); } }, `${value} days`)));
    const head = h('div', { class: 'card-head stats-head' }, h('h2', {}, 'How it is going'), h('div', { class: 'row-actions' }, range,
      h('button', { type: 'button', onclick: () => load(true) }, T.loading ? 'Loading…' : 'Refresh')));
    if (!data) return [h('section', { class: 'card' }, head, T.error ? h('p', { class: 'alert' }, T.error) : h('p', { class: 'muted' }, 'Counting…'))];
    if (!T.story) T.story = data.stories.find(item => item.current)?.key || data.stories[0]?.key || '';
    const rows = data.days, from = data.telemetry.since ? data.telemetry.since.slice(0, 10) : null;
    const logged = from ? `logged since ${day(from)}` : 'logged from now on';
    return [
      h('section', { class: 'card' }, head,
        T.error ? h('p', { class: 'alert' }, T.error) : null,
        h('dl', { class: 'tiles' }, tile('Visitors this week', rows, 'visitors'), tile('Chapter reads this week', rows, 'reads'), tile('Votes this week', rows, 'votes'), tile('Comments this week', rows, 'comments')),
        h('div', { class: 'charts' },
          bars('Votes per day', rows, 'votes', { note: rows.some(row => row.extra) ? `plus ${n(rows.reduce((sum, row) => sum + row.extra, 0))} added votes` : '' }),
          bars('Chapter reads per day', rows, 'reads', { note: 'each reader once per chapter, on the day of their latest read' }),
          bars('Comments per day', rows, 'comments'),
          bars('Visitors per day', rows, 'visitors', { note: `different network addresses, ${logged}` })),
        h('details', { class: 'older' }, h('summary', {}, 'The same numbers as a table'),
          h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
            h('thead', {}, h('tr', {}, ['Day', 'Visitors', 'Page loads', 'Chapter reads', 'Votes', 'Added votes', 'Comments'].map(label => h('th', {}, label)))),
            h('tbody', {}, [...rows].reverse().map(row => h('tr', {}, h('td', {}, day(row.day)), [row.visitors, row.pages, row.reads, row.votes, row.extra, row.comments].map(value => h('td', { class: 'num' }, n(value)))))))))),
      storiesCard(data.stories),
      chaptersCard(data.stories),
      peopleCard(data),
    ];
  }
  // Opens the address table on one address (from the suggestion box).
  function focus(address) { T.find = address || ''; T.people = 'all'; load(); }
  return { show, focus };
}
